/**
 * 渠道状态（阶段 2）：每个渠道一把状态 —— 活跃号、处理中、换号锁、冷却、轮换游标。
 *
 * 规则（架构师定的）：
 * - 渠道并发上限（默认 2），同渠道同时只用一个账号；
 * - 换号有互斥锁，换号完成后锁再保持 switchLockSec 秒；
 * - 换号优先去别的渠道，本渠道换号只在处理中清零时做；
 * - 账号冷却（429/额度）与渠道短退避（5xx）分开记。
 *
 * 持久化（2026-12-01 起）：冷却 / 渠道退避 / 429 升级计数 / 特性限制 / 模型排除 / 号×模型排除 /
 * 图片能力屏蔽 / 上下文上限八类惩罚状态写穿 Redis（statePersistence.js），重启恢复；判定仍走内存，写穿失败不影响转发。
 */
import { DEFAULTS } from './config.js';
import { familyKeyOf } from '../../shared/channelFamily.js';
import { ROUTING_DURATION_DEFAULTS } from '../../shared/failureDurations.js';

export function createChannelState(config, persistence = null) {
    const routing = config.routing ?? {};
    const channels = new Map();
    /**
     * 渠道族（2026-12-06 起，架构师定口径）：同一家上游被网关拆成多个 provider 条目
     * （如 raccoon / raccoon-plugin、trae / trae-cn）时归一族，共享本模块全部渠道级状态 ——
     * 同族同时只用一个活跃号，处理中 / 渠道冷却 / 换号锁 / 429 升级计数都按族记，防止
     * 「小浣熊活跃 + 小浣熊插件活跃」同时打同一家上游。实现收口在 stateOf：外部传真渠道 id，
     * 内部映射成族键取状态；族表由 index.js 在账号同步后 setFamilyMap 灌入（channelFamiliesOf 判族），
     * 没灌或空表时族键 = 渠道 id 本身，行为与改造前完全一致（判族未初始化不拦路）。
     */
    let familyMap = new Map();
    /** 账号特性限制：`provider\u0000accountId` → { tools: 截止时刻 }。只挡带该特性的请求，不封整号。 */
    const featureBlocks = new Map();
    /** 模型条目排除：`provider\u0000model` → 截止时刻。只挡这个渠道上的这个模型，不动同渠道其它模型。 */
    const modelExclusions = new Map();
    /**
     * 号 × 模型排除：`provider\u0000accountId\u0000model` → 截止时刻。
     * 用于「这个号没这个模型的权限」（如豆包工作 doubaowork_model_restricted）：
     * 号本身没坏，只是不给用这个模型 —— 同号其他模型照常、同渠道其他号照常。
     * 与「渠道 × 模型」排除（modelExclusions）是两回事，别混。
     */
    const accountModelExclusions = new Map();
    /**
     * 图片能力屏蔽：`provider\u0000model` → 截止时刻；model 为 '*' 表示整条渠道。
     * 只挡带图请求（失败学习来的：插件上传失败 / 上游明确说不支持图片），
     * 账号与渠道本身照常服务纯文本请求。
     */
    const visionBlocks = new Map();
    /**
     * 上下文上限：`provider\u0000model` → { tokens, until, reason, at }。
     * 失败学习来的「该条目实际装不下这么大的请求」：只跳过超过上限的请求，小请求照常用。
     */
    const contextCaps = new Map();
    /**
     * 上锁原因（管理台「锁与冷却」页直接展示）：
     *   cooldownMeta：`provider\u0000accountId` → { reason, at }
     *   featureMeta ：`provider\u0000accountId\u0000feature` → { reason, at }
     *   modelMeta   ：`provider\u0000model` → { reason, at }
     *   visionMeta  ：`provider\u0000model` → { reason, at }
     * 与到期时间分开存：锁的本体仍是纯时间戳，原因只是旁注，过期一起清。
     */
    const cooldownMeta = new Map();
    const featureMeta = new Map();
    const modelMeta = new Map();
    const visionMeta = new Map();
    /** 号 × 模型排除的原因（旁注）：`provider\u0000accountId\u0000model` → { reason, at } */
    const accountModelMeta = new Map();
    /**
     * 429 升级计数：渠道族键 → 最近 N 分钟内的撞车记录 `[{ at, accountId }]`。
     * 两个号以上一起撞才说明渠道结构性不够用（换号只是换个号撞同一堵墙）；
     * 单个号反复撞是它自己被限流，按上游给的恢复时间冷却即可。
     */
    const rateLimitStrikes = new Map();
    /**
     * 429 升级时族内「可服务号数」：渠道族键 → 最近一次调用传入的号数。
     * 账号门槛按「配置值」与「族内可服务号数」取小 —— 族里只剩 1 个能接单的号时，
     * 按 2 个号判永远升不了级。快照读它展示有效门槛，升级后随计数一起清掉。
     */
    const rateLimitPoolSizes = new Map();

    /** 特性限制表的键（渠道 + 账号）。 */
    function featureBlockKey(provider, accountId) {
        return `${provider}\u0000${accountId}`;
    }

    /**
     * 换号锁时长（毫秒）：每次用现读 —— 配置保存立即生效，不能在工厂函数里读死。
     * 兜底与 config.js 的 DEFAULTS 同源，别在这里另写一个魔法数（原来写死 20，与默认 180 差 9 倍）。
     * 注意 Number(null) === 0：null / 空串按「没配」处理，只有真正的数字（含 0）才照用。
     */
    function switchLockMs() {
        const raw = routing.switchLockSec;
        if (raw === null || raw === undefined || raw === '') {
            return DEFAULTS.routing.switchLockSec * 1000;
        }
        const seconds = Number(raw);
        if (!Number.isFinite(seconds) || seconds < 0) {
            return DEFAULTS.routing.switchLockSec * 1000;
        }
        return seconds * 1000;
    }

    /** 模型排除表的键（渠道 + 模型）。 */
    function modelExclusionKey(provider, model) {
        return `${provider}\u0000${model}`;
    }

    /** 号 × 模型排除表的键（渠道 + 账号 + 模型）。 */
    function accountModelExclusionKey(provider, accountId, model) {
        return `${provider}\u0000${accountId}\u0000${model}`;
    }

    /** 图片能力屏蔽表的键（渠道 + 模型；model 为 '*' 表示整条渠道）。 */
    function visionBlockKey(provider, model) {
        return `${provider}\u0000${model}`;
    }

    /** 上下文上限表的键（渠道 + 模型）。 */
    function contextCapKey(provider, model) {
        return `${provider}\u0000${model}`;
    }

    /**
     * 渠道状态取用：一律先归一到族键 —— 同族成员（raccoon 与 raccoon-plugin）落到同一把
     * 状态上，单活跃号 / 处理中 / 冷却 / 换号锁 / 游标全部按族共享。
     * state.provider 保留族键；页面展示用的真渠道 id 由调用方按账号 / 目录另行还原。
     */
    function familyKey(provider) {
        return familyKeyOf(provider, familyMap);
    }

    function stateOf(provider) {
        const key = familyKey(provider);
        let state = channels.get(key);
        if (!state) {
            state = {
                provider: key,
                activeAccountId: null,
                inFlight: 0,
                switching: false,
                switchLockUntil: 0,
                lastSwitchAt: 0,
                lastServedAt: 0,
                channelCooldownUntil: 0,
                channelCooldownReason: '',
                channelCooldownAt: 0,
                cooldowns: new Map(),
                cursor: 0
            };
            channels.set(key, state);
        }
        return state;
    }

    /** 灌族表（index.js 在账号同步后调用；families = channelFamiliesOf 的返回）。 */
    function setFamilyMap(families) {
        // 旧族表要留着：主渠道被删、族键从 raccoon 改成 raccoon-plugin 时，
        // 只有旧族表知道「哪些成员原属这一族」，据此把旧族键上的状态搬过去
        const previous = familyMap;
        familyMap = families instanceof Map ? families : new Map();
        rekeyChannelsToFamilies(previous);
    }

    /**
     * 族键改名：旧族键在新族表里既不是族键也不是任何族的成员（主渠道被删、只剩插件条目），
     * 它下面的状态得跟着搬到幸存成员的新族键 —— 否则活跃号 / 冷却全落在孤儿键上，
     * 幸存条目从头开始（多一次激活、已在冷却的号被重复撞），页面上还会多出幽灵渠道行。
     *
     * 判定口径：
     * - 旧族键还活着（仍是族键或成员）→ 不算改名，由常规 rekey 处理；
     * - 旧族成员里还活着的，它们的族键就是迁移目标；**目标必须唯一**（歧义不搬，宁可留孤儿）；
     * - 新族表为空（启动首轮还没同步出渠道）→ 不判定谁死了，什么都不搬，避免误清全部状态。
     *
     * @returns {Map<string,string>} 旧族键 → 新族键
     */
    function retiredFamilyRenames(previousFamilies) {
        const renames = new Map();
        if (!(previousFamilies instanceof Map) || previousFamilies.size === 0 || familyMap.size === 0) {
            return renames;
        }
        // 新族表下还活着的渠道（族键 + 全部成员）
        const live = new Set();
        for (const [key, members] of familyMap) {
            live.add(key);
            for (const member of members ?? []) {
                live.add(member);
            }
        }
        for (const [oldKey, members] of previousFamilies) {
            if (live.has(oldKey)) {
                continue;
            }
            const targets = new Set();
            for (const member of members ?? []) {
                if (!live.has(member)) {
                    continue; // 这个成员也一起没了
                }
                const fam = familyKey(member);
                if (fam && fam !== oldKey) {
                    targets.add(fam);
                }
            }
            if (targets.size === 1) {
                renames.set(oldKey, [...targets][0]);
            }
        }
        return renames;
    }

    /**
     * 裸渠道键状态并入族键：启动恢复早于首轮账号同步（族表还是空的），恢复出的
     * 活跃号 / 冷却落在裸渠道键上；族表灌入后 stateOf 全部落到族键，裸键就成了
     * 读不到的孤儿 —— 活跃号丢要重新激活、冷却丢会重复撞上游。族表每次变化时把
     * 旧键状态搬进族键后清掉，之后不再残留。
     *
     * 同一次调用里还处理「族键改名」（retiredFamilyRenames）：主渠道被删后族键换人，
     * 旧族键下的状态按改名表搬到新族键。
     */
    function rekeyChannelsToFamilies(previousFamilies = null) {
        const renames = retiredFamilyRenames(previousFamilies);
        /** 统一解析：先看族键改名表，再走当前族表（改名表优先，旧族键已不在当前族表里） */
        const resolve = (provider) => renames.get(provider) ?? familyKey(provider);
        for (const [key, state] of [...channels]) {
            const fam = resolve(key);
            if (fam === key) {
                continue;
            }
            const target = stateOf(fam);
            // 活跃号：族键还没有就接过来（两个键不会同时有活跃号 —— 族表刚变化）
            if (!target.activeAccountId && state.activeAccountId) {
                target.activeAccountId = state.activeAccountId;
            }
            // 账号冷却逐号取更晚，旁注表一并搬
            for (const [accountId, until] of state.cooldowns) {
                if (until > (target.cooldowns.get(accountId) ?? 0)) {
                    target.cooldowns.set(accountId, until);
                    const meta = cooldownMeta.get(`${key}\u0000${accountId}`);
                    if (meta) {
                        cooldownMeta.set(`${fam}\u0000${accountId}`, meta);
                    }
                }
                cooldownMeta.delete(`${key}\u0000${accountId}`);
            }
            // 渠道退避 / 换号锁取更晚；处理中累加（恢复期恒 0，运行期换表防御性合并）；游标取大
            if (state.channelCooldownUntil > target.channelCooldownUntil) {
                target.channelCooldownUntil = state.channelCooldownUntil;
                target.channelCooldownReason = state.channelCooldownReason;
                target.channelCooldownAt = state.channelCooldownAt;
            }
            if (state.switchLockUntil > target.switchLockUntil) {
                target.switchLockUntil = state.switchLockUntil;
            }
            target.inFlight += state.inFlight;
            target.cursor = Math.max(target.cursor, state.cursor);
            target.lastSwitchAt = Math.max(target.lastSwitchAt, state.lastSwitchAt);
            target.lastServedAt = Math.max(target.lastServedAt, state.lastServedAt);
            channels.delete(key);
        }
        // 429 升级计数与五张旁注表同样按族键重排（读侧全过 familyKey，旧键留着就是幽灵）
        const maxOf = (left, right) => Math.max(Number(left) || 0, Number(right) || 0);
        rekeyMap(rateLimitStrikes, (value, existing) => mergeStrikeHistory(value, existing), resolve);
        rekeyMap(rateLimitPoolSizes, (value, existing) => Math.max(Number(value) || 0, Number(existing) || 0), resolve);
        rekeyMap(cooldownMeta, null, resolve);
        rekeyMap(featureMeta, null, resolve);
        rekeyMap(modelMeta, null, resolve);
        rekeyMap(visionMeta, null, resolve);
        rekeyMap(accountModelMeta, null, resolve);
        rekeyMap(modelExclusions, maxOf, resolve);
        rekeyMap(accountModelExclusions, maxOf, resolve);
        rekeyMap(visionBlocks, maxOf, resolve);
        // 上下文上限：只收紧不放宽 —— 已有更严且未过期的保留更严那条
        rekeyMap(contextCaps, (value, existing) => (
            existing && existing.until > Date.now() && existing.tokens <= value.tokens ? existing : value
        ), resolve);
        rekeyMap(featureBlocks, (value, existing) => {
            const merged = { ...existing };
            for (const [feature, until] of Object.entries(value)) {
                merged[feature] = maxOf(merged[feature], until);
            }
            return merged;
        }, resolve);
    }

    /**
     * 键首段（provider）归一到族键并合并：`<provider>[\u0000<其余>]` → `<族键>[\u0000<其余>]`，
     * 同键已存在时按 mergeOf(旧值, 已有值) 合并（默认保留已有）；合并完旧键删除。
     *
     * @param {Function} [resolve] 首段归一函数（缺省 familyKey；族键改名时由调用方注入改名表）
     */
    function rekeyMap(map, mergeOf = null, resolve = familyKey) {
        for (const [key, value] of [...map]) {
            const cut = key.indexOf('\u0000');
            const head = cut < 0 ? key : key.slice(0, cut);
            const fam = resolve(head);
            if (fam === head) {
                continue;
            }
            const newKey = cut < 0 ? fam : `${fam}${key.slice(cut)}`;
            if (map.has(newKey)) {
                map.set(newKey, mergeOf ? mergeOf(value, map.get(newKey)) : map.get(newKey));
            } else {
                map.set(newKey, value);
            }
            map.delete(key);
        }
    }

    /** 当前生效的族表（只读视图，页面「渠道族」页与测试用）。 */
    function familyMapSnapshot() {
        return [...familyMap.entries()].map(([key, members]) => ({ key, members: [...members] }));
    }

    function accountCooldownUntil(provider, accountId) {
        return stateOf(provider).cooldowns.get(accountId) ?? 0;
    }

    /**
     * 给账号上冷却锁。
     *
     * 锁的作用域由 `routing.lockScope` 决定：
     * - `account`（默认，现状口径）：只锁这一个号；
     * - `channelEgress`：锁「同渠道 + 同出口」下的全部号 —— 上游按 IP 判风控，
     *   同一出口上的兄弟号一起歇；同渠道别的出口照常接单（换个 IP 再试上游可能就放行）。
     *
     * 出口归属由调用方经 `options.egress` / `options.siblings` 传入（proxy.js 的 egressScopeFor
     * 按账号清单现算）：channelState 不直接依赖账号清单结构（它只管状态），成员关系不缓存 ——
     * 账号改了代理配置，成员立刻跟着变。
     *
     * @param {string} reason 上锁原因（人话，管理台直接展示；空串 = 未知）
     * @param {number} now    上锁时刻（测试注入用）
     * @param {object} [options]
     * @param {string} [options.egress] 本账号的出口键（lockScope=channelEgress 时用）
     * @param {string[]} [options.siblings] 同渠道同出口的其它账号 id
     */
    function cooldownAccount(provider, accountId, seconds, reason = '', now = Date.now(), options = {}) {
        // 旁注表与 Redis 键都用族键：快照按 state.provider（族键）读，混写会对不上
        const key = familyKey(provider);
        const state = stateOf(key);
        const until = now + seconds * 1000;
        // 出口作用域：锁的号 = 本号 + 同出口的兄弟号（兄弟号由调用方现算）
        const egress = typeof options.egress === 'string' ? options.egress : '';
        const siblings = Array.isArray(options.siblings) ? options.siblings : [];
        const targets = new Set([accountId, ...siblings]);
        for (const target of targets) {
            const current = state.cooldowns.get(target) ?? 0;
            if (until > current) {
                state.cooldowns.set(target, until);
                cooldownMeta.set(`${key}\u0000${target}`, {
                    reason: typeof reason === 'string' ? reason : '',
                    at: now,
                    // 出口与被连带锁的兄弟号记进旁注：锁页能显示「同出口连带」
                    egress,
                    siblings: target === accountId ? [] : [accountId]
                });
                // 写穿 Redis（fire-and-forget）：重启后冷却不再归零
                persistence?.saveAccountCooldown(key, target, until, now, reason, egress);
            }
        }
    }

    /**
     * 把一条计数记录归一成 `{ at, accountId }`。
     * 兼容旧格式：改造前存的是纯时间戳（number），归一时账号记空串 —— 空账号不计入
     * 「不同账号数」，这类记录在窗口滑过之后自然消失，不用写迁移。
     */
    function strikeOf(entry) {
        if (Number.isFinite(entry)) {
            return { at: entry, accountId: '' };
        }
        if (!entry || typeof entry !== 'object') {
            return null;
        }
        const at = Number(entry.at);
        if (!Number.isFinite(at)) {
            return null;
        }
        return { at, accountId: typeof entry.accountId === 'string' ? entry.accountId : '' };
    }

    /**
     * 合并两组计数记录（族键重排 / Redis 恢复用）：
     * 按「时刻 + 账号」去重后按时刻升序，旧格式（纯时间戳）先归一。
     */
    function mergeStrikeHistory(left, right) {
        const merged = new Map();
        for (const entry of [...(left ?? []), ...(right ?? [])]) {
            const item = strikeOf(entry);
            if (!item) {
                continue;
            }
            merged.set(`${item.at}\u0000${item.accountId}`, item);
        }
        return [...merged.values()].sort((l, r) => l.at - r.at);
    }

    /**
     * 记一次 429（限流），顺手判要不要升级成「长时间锁号」。
     *
     * 口径：同一个渠道（族）在最近 rateLimitEscalateWindowSec 秒内累计撞满
     * rateLimitEscalateCount 次，**且涉及至少 rateLimitEscalateAccounts 个不同账号** → 升级。
     * 为什么要求多个号：单个号反复撞 429 只是它自己被限流，按上游给的恢复时间冷却即可，
     * 把它升级成锁整条渠道 30 分钟属于误判（Loomy / trae 实测：上游每次都说 1~2 分钟恢复）。
     * 多个号一起撞才是「这条渠道结构性不够用」——换号只是换个号撞同一堵墙。
     *
     * 兜底：同一个号在窗口内累计撞满 rateLimitEscalateSameAccountCount 次也升级
     * （单号渠道撞不停时仍要止损；配 0 = 关掉这条兜底）。
     *
     * 调用方拿到 escalated=true 就把当前号锁 rateLimitEscalateBlockSec 秒，并整条渠道退避。
     * 升级后计数清零，锁到期再撞满一次窗口仍然会再升级（坏渠道不会一直白试）。
     *
     * 账号门槛收敛：`accountPoolSize` 是族内此刻可服务的号数（调度器按本单可用号并集算），
     * 传了正数且小于配置的 rateLimitEscalateAccounts 时按它判 —— 族里只剩 1 个号能接单时，
     * 要求「≥2 个号同撞」永远满足不了，等于把升级规则关死；其余情况（没传 / 多号族）照旧。
     *
     * count <= 0 表示关掉整套升级，只返回普通计数（永远 escalated=false）。
     *
     * @param {string} provider 渠道 id（内部归一到族键）
     * @param {string} accountId 撞限流的账号 id（空串 = 旧调用方 / 未知账号，不计入账号数）
     * @param {number} now 撞车时刻（测试注入用）
     * @param {{accountPoolSize?: number}} [options] accountPoolSize = 族内可服务号数（缺省 0 = 不收敛门槛）
     * @returns {{ strikes: number, accounts: number, escalated: boolean, accountThreshold: number, accountPoolSize: number }} 窗口内第几次撞、涉及几个号、是否升级
     */
    function noteRateLimit(provider, accountId = '', now = Date.now(), options = {}) {
        const windowSec = Math.max(0, Number(routing.rateLimitEscalateWindowSec ?? ROUTING_DURATION_DEFAULTS.rateLimitEscalateWindowSec));
        const threshold = Math.max(0, Number(routing.rateLimitEscalateCount ?? DEFAULTS.routing.rateLimitEscalateCount));
        const accountThreshold = Math.max(0, Number(routing.rateLimitEscalateAccounts ?? DEFAULTS.routing.rateLimitEscalateAccounts));
        const sameAccountThreshold = Math.max(0, Number(routing.rateLimitEscalateSameAccountCount ?? DEFAULTS.routing.rateLimitEscalateSameAccountCount));
        const poolSize = Math.max(0, Math.floor(Number(options?.accountPoolSize) || 0));
        const account = typeof accountId === 'string' ? accountId : '';
        // 渠道级累计：同渠道不同账号合并计数；同族成员（raccoon / raccoon-plugin）合并到族上。
        // 本次记录无条件追加（不去重）：同一毫秒撞两次就是两次，旧口径也这么算。
        const key = familyKey(provider);
        // 记下族内可服务号数（快照展示有效门槛用）：只增不减，升级后清掉
        if (poolSize > 0) {
            rateLimitPoolSizes.set(key, poolSize);
        }
        const effectivePoolSize = rateLimitPoolSizes.get(key) ?? 0;
        const since = now - windowSec * 1000;
        const history = (rateLimitStrikes.get(key) ?? [])
            .map(strikeOf)
            .filter(item => item && item.at > since);
        history.push({ at: now, accountId: account });
        // 升级计数表只留「最近 N 分钟内还有人撞」的渠道，防止长期运行把 Map 撑大
        if (rateLimitStrikes.size > 500) {
            for (const [owner, list] of rateLimitStrikes) {
                const latest = list.length > 0 ? strikeOf(list[list.length - 1])?.at ?? 0 : 0;
                if (latest <= since) {
                    rateLimitStrikes.delete(owner);
                    rateLimitPoolSizes.delete(owner);
                }
            }
        }
        const accounts = countStrikeAccounts(history);
        // 有效账号门槛：族内可服务号数比配置门槛少时按实际号数判（1 个号的族不能卡在「≥2 个号」）
        const effectiveAccountThreshold = accountThreshold > 0 && effectivePoolSize > 0
            ? Math.min(accountThreshold, effectivePoolSize)
            : accountThreshold;
        // 两个条件各自独立判，任一命中就升级：
        // ① 撞够次数且涉及足够多的号（渠道级问题）；② 同一个号自己撞太多次（兜底止损）。
        // 整条规则的总开关是 rateLimitEscalateCount：配 0 = 整套关掉（兜底也不生效）。
        const enoughHits = history.length >= threshold;
        const enoughAccounts = effectiveAccountThreshold <= 0 || accounts >= effectiveAccountThreshold;
        const escalateByChannel = enoughHits && enoughAccounts;
        const escalateByAccount = sameAccountThreshold > 0
            && account !== ''
            && history.filter(item => item.accountId === account).length >= sameAccountThreshold;
        const escalate = threshold > 0 && (escalateByChannel || escalateByAccount);
        if (escalate) {
            // 升级成锁号后从头计数：锁到期再撞满一个窗口才会再升级。
            // Redis 键同步删：只删内存的话，锁号期间重启会把旧计数灌回来，
            // 锁一到期首次 429 就直接再升级（少撞了几次窗口）。
            // Redis 一律按族键存：同族成员写的是同一条 strike，删 / 恢复也按族对上。
            rateLimitStrikes.delete(key);
            rateLimitPoolSizes.delete(key);
            persistence?.deleteRateLimitStrikes?.(key);
        } else {
            rateLimitStrikes.set(key, history);
            // 写穿 Redis（fire-and-forget）：升级计数重启不丢，坏渠道不用重新撞满窗口
            const writeWindowSec = Math.max(1, Number(routing.rateLimitEscalateWindowSec ?? ROUTING_DURATION_DEFAULTS.rateLimitEscalateWindowSec));
            persistence?.saveRateLimitStrikes(key, history, writeWindowSec, now);
        }
        return {
            strikes: history.length,
            accounts,
            escalated: escalate,
            accountThreshold: effectiveAccountThreshold,
            accountPoolSize: effectivePoolSize
        };
    }

    /** 一组计数记录里有多少个不同账号（空账号是旧格式记录，不计入）。 */
    function countStrikeAccounts(history) {
        const accounts = new Set();
        for (const item of history) {
            if (item.accountId) {
                accounts.add(item.accountId);
            }
        }
        return accounts.size;
    }

    /** 某渠道最近 N 分钟内的 429 次数（管理台读数用，没有记录返回 0）。 */
    function rateLimitStrikesOf(provider, now = Date.now()) {
        const windowSec = Math.max(0, Number(routing.rateLimitEscalateWindowSec ?? ROUTING_DURATION_DEFAULTS.rateLimitEscalateWindowSec));
        const list = rateLimitStrikes.get(familyKey(provider)) ?? [];
        const since = now - windowSec * 1000;
        return list.filter(item => (strikeOf(item)?.at ?? 0) > since).length;
    }

    /**
     * 429 升级计数快照（锁与冷却页展示用）：列出最近 N 分钟内还在撞的渠道。
     * 只读不清理——清理只在 noteRateLimit 里做，读接口不碰写状态。
     * 计数按渠道累计，accountId 固定为 null（页面只显示条数与涉及几个号）。
     */
    function rateLimitStrikesSnapshot(now = Date.now()) {
        const windowSec = Math.max(0, Number(routing.rateLimitEscalateWindowSec ?? ROUTING_DURATION_DEFAULTS.rateLimitEscalateWindowSec));
        const threshold = Math.max(0, Number(routing.rateLimitEscalateCount ?? DEFAULTS.routing.rateLimitEscalateCount));
        const accountThreshold = Math.max(0, Number(routing.rateLimitEscalateAccounts ?? DEFAULTS.routing.rateLimitEscalateAccounts));
        const sameAccountThreshold = Math.max(0, Number(routing.rateLimitEscalateSameAccountCount ?? DEFAULTS.routing.rateLimitEscalateSameAccountCount));
        const since = now - windowSec * 1000;
        const list = [];
        for (const [provider, history] of rateLimitStrikes) {
            const hits = history
                .map(strikeOf)
                .filter(item => item && item.at > since);
            if (hits.length === 0) {
                continue;
            }
            const poolSize = rateLimitPoolSizes.get(provider) ?? 0;
            // 有效账号门槛：与 noteRateLimit 同一口径（族内可服务号数少于配置时按实际号数判）
            const effectiveAccountThreshold = accountThreshold > 0 && poolSize > 0
                ? Math.min(accountThreshold, poolSize)
                : accountThreshold;
            // 同号撞得最多的次数（页面展示「同号 X/6」兜底进度）
            const perAccount = new Map();
            for (const item of hits) {
                if (!item.accountId) {
                    continue;
                }
                perAccount.set(item.accountId, (perAccount.get(item.accountId) ?? 0) + 1);
            }
            const sameAccountStrikes = perAccount.size > 0 ? Math.max(...perAccount.values()) : 0;
            list.push({
                provider,
                accountId: null,
                strikes: hits.length,
                // 涉及几个不同账号：页面据此看出「还差几个号才够升级」
                accounts: countStrikeAccounts(hits),
                windowSec,
                threshold,
                accountThreshold: effectiveAccountThreshold,
                configuredAccountThreshold: accountThreshold,
                accountPoolSize: poolSize,
                sameAccountThreshold,
                sameAccountStrikes,
                lastAt: hits[hits.length - 1].at
            });
        }
        return list;
    }

    /**
     * 整条渠道退避。
     *
     * @param {string} reason 退避原因（人话，管理台直接展示）
     */
    function backoffChannel(provider, seconds, reason = '', now = Date.now()) {
        const key = familyKey(provider);
        const state = stateOf(key);
        const until = now + seconds * 1000;
        if (until > state.channelCooldownUntil) {
            state.channelCooldownUntil = until;
            state.channelCooldownReason = typeof reason === 'string' ? reason : '';
            state.channelCooldownAt = now;
            // 写穿 Redis（fire-and-forget）：渠道退避重启不丢（键按族存，同族共享一条退避）
            persistence?.saveChannelBackoff(key, until, now, reason);
        }
    }

    /**
     * 给账号打特性限制标记（feature：'tools'）。
     * 上游说「这个号只支持单轮 / 不支持工具调用」时用：整号照常用，只在带工具的请求里跳过它。
     */
    function blockFeature(provider, accountId, feature, seconds, reason = '', now = Date.now()) {
        // 键按族存：同一账号同一族内（trae 与 trae-cn 都有「L副」这类同名号）标记互通，
        // 一个条目被判「不支持工具」，同族其它条目的同身份号不再重复撞
        const key = featureBlockKey(familyKey(provider), accountId);
        let entry = featureBlocks.get(key);
        if (!entry) {
            entry = {};
            featureBlocks.set(key, entry);
        }
        const until = now + Math.max(0, Number(seconds) || 0) * 1000;
        if (until > (entry[feature] ?? 0)) {
            entry[feature] = until;
            featureMeta.set(`${key}\u0000${feature}`, {
                reason: typeof reason === 'string' ? reason : '',
                at: now
            });
            // 写穿 Redis（fire-and-forget）：特性限制重启不丢
            persistence?.saveFeatureBlock(familyKey(provider), accountId, feature, until, now, reason);
        }
    }

    /** 该账号在 feature 上是否仍被限制。 */
    function isFeatureBlocked(provider, accountId, feature, now = Date.now()) {
        const entry = featureBlocks.get(featureBlockKey(familyKey(provider), accountId));
        if (!entry) {
            return false;
        }
        return (entry[feature] ?? 0) > now;
    }

    /**
     * 排除某个「渠道 × 模型」条目。
     * 用于 route_empty 这类模型级问题：整条渠道退避会误伤同渠道的其它模型。
     */
    function excludeModel(provider, model, seconds, reason = '', now = Date.now()) {
        // 条目排除按族：同族同一模型条目（如 trae 与 trae-cn 各有 glm-5.3-flash）一起排除，
        // 一个条目 route_empty 换到同族另一条目再撞一次没有意义
        const key = modelExclusionKey(familyKey(provider), model);
        const until = now + Math.max(0, Number(seconds) || 0) * 1000;
        if (until > (modelExclusions.get(key) ?? 0)) {
            modelExclusions.set(key, until);
            modelMeta.set(key, {
                reason: typeof reason === 'string' ? reason : '',
                at: now
            });
            // 写穿 Redis（fire-and-forget）：模型条目排除重启不丢
            persistence?.saveModelExclusion(familyKey(provider), model, until, now, reason);
        }
    }

    /** 该「渠道 × 模型」条目是否还在排除期。 */
    function isModelExcluded(provider, model, now = Date.now()) {
        return (modelExclusions.get(modelExclusionKey(familyKey(provider), model)) ?? 0) > now;
    }

    /**
     * 排除某个「账号 × 模型」组合。
     * 用于「这个号没这个模型的权限」：号没坏，只挡它在这个模型上的服务，
     * 同号其他模型、同渠道其他号照常。
     */
    function excludeAccountModel(provider, accountId, model, seconds, reason = '', now = Date.now()) {
        // 号 × 模型排除按族：同族同身份号（同一手机号在 trae / trae-cn 各有一个条目）
        // 在同一模型上没权限，学一次就够，不重复撞
        const key = accountModelExclusionKey(familyKey(provider), accountId, model);
        const until = now + Math.max(0, Number(seconds) || 0) * 1000;
        if (until > (accountModelExclusions.get(key) ?? 0)) {
            accountModelExclusions.set(key, until);
            accountModelMeta.set(key, {
                reason: typeof reason === 'string' ? reason : '',
                at: now
            });
            // 写穿 Redis（fire-and-forget）：重启后这条排除不丢
            persistence?.saveAccountModelExclusion(familyKey(provider), accountId, model, until, now, reason);
        }
    }

    /** 该「账号 × 模型」组合是否还在排除期。 */
    function isAccountModelExcluded(provider, accountId, model, now = Date.now()) {
        return (accountModelExclusions.get(accountModelExclusionKey(familyKey(provider), accountId, model)) ?? 0) > now;
    }

    /**
     * 屏蔽某个「渠道 × 模型」的图片能力（model 传 '*' = 整条渠道）。
     * 用于失败学习：插件级传图失败（如豆包工作上传未确认）整条渠道都不能带图；
     * 上游明确说「不支持图片输入」这类只挡当前模型。只影响带图请求，不锁号、不退避渠道。
     */
    function blockVision(provider, model, seconds, reason = '', now = Date.now()) {
        // 图片屏蔽按族：同族同上游，一个条目传图失败，另一条目再撞没有意义
        const key = visionBlockKey(familyKey(provider), model);
        const until = now + Math.max(0, Number(seconds) || 0) * 1000;
        if (until > (visionBlocks.get(key) ?? 0)) {
            visionBlocks.set(key, until);
            visionMeta.set(key, {
                reason: typeof reason === 'string' ? reason : '',
                at: now
            });
            // 写穿 Redis（fire-and-forget）：图片屏蔽重启不丢
            persistence?.saveVisionBlock(familyKey(provider), model, until, now, reason);
        }
    }

    /** 该条目此刻是否不能接图片：模型级与渠道级（'*'）任一在生效都算。 */
    function isVisionBlocked(provider, model, now = Date.now()) {
        const key = familyKey(provider);
        return (visionBlocks.get(visionBlockKey(key, model)) ?? 0) > now
            || (visionBlocks.get(visionBlockKey(key, '*')) ?? 0) > now;
    }

    /**
     * 记一条「上下文上限」：该条目实测装不下更大的请求。
     * 只收紧不放宽 —— 已有更严且未过期的上限时，这次更大的失败不覆盖它。
     */
    function capContext(provider, model, tokens, seconds, reason = '', now = Date.now()) {
        const value = Math.round(Number(tokens));
        if (!Number.isFinite(value) || value <= 0) {
            return;
        }
        // 上下文上限按族：同族同上游，一个条目实测装不下，另一条目也不装得下
        const key = contextCapKey(familyKey(provider), model);
        const until = now + Math.max(0, Number(seconds) || 0) * 1000;
        const existing = contextCaps.get(key);
        if (existing && existing.until > now && existing.tokens <= value) {
            return;
        }
        contextCaps.set(key, {
            tokens: value,
            until,
            reason: typeof reason === 'string' ? reason : '',
            at: now
        });
        // 写穿 Redis（fire-and-forget）：上下文上限重启不丢
        persistence?.saveContextCap(familyKey(provider), model, value, until, now, reason);
    }

    /** 该条目当前生效的上下文上限；没有返回 null。 */
    function contextCapOf(provider, model, now = Date.now()) {
        const entry = contextCaps.get(contextCapKey(familyKey(provider), model));
        if (!entry || entry.until <= now) {
            return null;
        }
        return entry;
    }

    /** 本轮上下文是否超过该条目的实测上限（只对超限请求生效）。 */
    function isContextCapped(provider, model, contextTokens, now = Date.now()) {
        const entry = contextCapOf(provider, model, now);
        if (!entry) {
            return false;
        }
        return Number(contextTokens) > entry.tokens;
    }

    function isChannelCooling(provider, now = Date.now()) {
        return stateOf(provider).channelCooldownUntil > now;
    }

    function isSwitchLocked(provider, now = Date.now()) {
        return stateOf(provider).switchLockUntil > now;
    }

    function isSwitching(provider) {
        return stateOf(provider).switching;
    }

    /**
     * 账号此刻为什么不能用：返回原因码，null = 可用。
     *
     * 判定顺序与 isAccountUsable 完全一致（顺序敏感：先命中先算），
     * 只是把「能不能用」的布尔答案换成「卡在哪道门」的答案，换号审计要用。
     */
    function accountBlockReason(account, now = Date.now()) {
        if (!account) {
            return 'missing';
        }
        if (account.enabled === false) {
            return 'disabled';
        }
        if (account.hasCredentials === false) {
            return 'noCredentials';
        }
        if (account.needsRelogin === true) {
            return 'needsRelogin';
        }
        if (Number(account.expiresAt) > 0 && Number(account.expiresAt) <= now) {
            return 'expired';
        }
        if (Number(account.coolingUntil) > now) {
            return 'gatewayCooling';
        }
        if (accountCooldownUntil(account.provider, account.id) > now) {
            return 'localCooldown';
        }
        return null;
    }

    /**
     * 账号此刻能不能用：启用 / 有凭证 / 没要重登 / 没过期 / 没冷却（网关侧 + 本侧）。
     * account 为 registry 归一化后的账号对象。
     */
    function isAccountUsable(account, now = Date.now()) {
        return accountBlockReason(account, now) === null;
    }

    /**
     * 本侧冷却还剩多少秒（没在冷却返回 0）。写人话用：冷却 300 秒 → 「还剩 4 分 12 秒」。
     */
    function accountCooldownRemaining(provider, accountId, now = Date.now()) {
        const until = accountCooldownUntil(provider, accountId);
        if (until <= now) {
            return 0;
        }
        return Math.ceil((until - now) / 1000);
    }

    /** 渠道首次激活：不算换号，但也给锁，防止立刻又被切走。 */
    function activate(provider, accountId, now = Date.now()) {
        // 写穿键必须用族键：续期侧（refreshActiveAccounts）按 snapshot 的族键续，同族写裸渠道键
        // 会在 Redis 里并存两条 act / slock，重启恢复时谁后扫到谁赢，活跃号可能回退到旧号
        const key = familyKey(provider);
        const state = stateOf(key);
        state.activeAccountId = accountId;
        state.lastSwitchAt = now;
        state.switchLockUntil = now + switchLockMs();
        // 写穿 Redis（fire-and-forget）：活跃号与锁成对写，重启后渠道不回放「首次激活」
        persistence?.saveActiveAccount(key, accountId);
        persistence?.saveSwitchLock(key, state.switchLockUntil, now);
        return true;
    }

    /**
     * 稳定锁续期：用现有活跃号接请求时把锁往后补。
     *
     * 口径（架构师定）：稳定锁只在激活 / 换号 / 失败三个时刻写，普通请求不碰锁，
     * 于是锁自然过期后调度器立刻允许换号 —— 一个渠道只要还在正常接请求，就不该被换号。
     * 这里每次选中现有活跃号时看一眼剩余锁窗：不足 switchLockRefreshWithinSec（默认 5 分钟）
     * 就补到 switchLockRefreshToSec（默认 10 分钟，从本次请求时刻起算）。
     *
     * 只补不缩：剩余锁窗比目标还长时不动，不会被短锁覆盖。
     * switchLockRefreshWithinSec <= 0 视为关掉续期，退回老口径。
     *
     * @returns {boolean} 是否真的补了锁（页面 / 测试可据此判断）
     */
    function refreshSwitchLock(provider, now = Date.now()) {
        // 注意 Number(null) === 0：null / 空串按「没配」处理（与 switchLockMs 同口径），
        // 只有真正的数字（含显式 0）才照用 —— 否则库里存 null 会被当成「关掉续期」
        const rawWithin = routing.switchLockRefreshWithinSec;
        const rawTo = routing.switchLockRefreshToSec;
        const withinSec = rawWithin === null || rawWithin === undefined || rawWithin === ''
            ? DEFAULTS.routing.switchLockRefreshWithinSec
            : Number(rawWithin);
        const toSec = rawTo === null || rawTo === undefined || rawTo === ''
            ? DEFAULTS.routing.switchLockRefreshToSec
            : Number(rawTo);
        const withinMs = (Number.isFinite(withinSec) && withinSec >= 0
            ? withinSec
            : DEFAULTS.routing.switchLockRefreshWithinSec) * 1000;
        // 0 = 显式关掉续期
        if (withinMs <= 0) {
            return false;
        }
        const toMs = (Number.isFinite(toSec) && toSec > 0
            ? toSec
            : DEFAULTS.routing.switchLockRefreshToSec) * 1000;
        const key = familyKey(provider);
        const state = stateOf(key);
        // 没有活跃号就没有可续的锁：锁得挂在号上（与启动恢复同口径）
        if (!state.activeAccountId) {
            return false;
        }
        if (state.switchLockUntil - now > withinMs) {
            return false;
        }
        const until = now + toMs;
        if (until <= state.switchLockUntil) {
            return false;
        }
        state.switchLockUntil = until;
        // 写穿 Redis（fire-and-forget）：续期后重启不丢，TTL 跟着新窗口走
        persistence?.saveSwitchLock(key, until, now);
        return true;
    }

    /** 换号：要求处理中已清零且锁空闲；调用方先 beginSwitch 再 completeSwitch。
     *
     * @param {string} provider 渠道（复合键 / 族键均可）
     * @param {number} [now] 当前时刻
     * @param {{bypassLock?: boolean}} [options] bypassLock=true 时忽略换号锁：
     *        只给「活跃号因余额区间限制停选」这一种周期状态用，其它换号原因仍受锁约束
     */
    function beginSwitch(provider, now = Date.now(), options = {}) {
        const state = stateOf(provider);
        if (state.switching) {
            return false;
        }
        if (options.bypassLock !== true && state.switchLockUntil > now) {
            return false;
        }
        if (state.inFlight > 0) {
            return false;
        }
        state.switching = true;
        return true;
    }

    function completeSwitch(provider, accountId, now = Date.now()) {
        const key = familyKey(provider);
        const state = stateOf(key);
        state.activeAccountId = accountId;
        state.lastSwitchAt = now;
        state.switching = false;
        state.switchLockUntil = now + switchLockMs();
        // 写穿 Redis（fire-and-forget）：活跃号与锁成对写，重启后换号结果不丢
        persistence?.saveActiveAccount(key, accountId);
        persistence?.saveSwitchLock(key, state.switchLockUntil, now);
        return true;
    }

    function abortSwitch(provider) {
        stateOf(provider).switching = false;
    }

    /**
     * 独立给渠道加换号锁（与账号冷却无关）。
     *
     * 调用失败后使用：锁期内同渠道不再换号，请求只能换其他渠道。
     * 只取更晚的到期时间，不会被更短的锁覆盖。
     *
     * @param {number} seconds 锁多久（秒）
     * @param {string} reason 原因（人话，管理台展示）
     */
    function lockSwitch(provider, seconds, reason = '', now = Date.now()) {
        const value = Number(seconds);
        if (!Number.isFinite(value) || value <= 0) {
            return false;
        }
        const key = familyKey(provider);
        const state = stateOf(key);
        const until = now + value * 1000;
        if (until <= state.switchLockUntil) {
            return false;
        }
        state.switchLockUntil = until;
        // 写穿 Redis（fire-and-forget）：失败锁重启不丢（键按族存，同族共享一把锁）
        persistence?.saveSwitchLock(key, until, now);
        return true;
    }

    /** 处理中 +1（带渠道上限），抢不到返回 false，调用方重新选路。 */
    function tryAcquire(provider, max) {
        const state = stateOf(provider);
        if (state.inFlight >= max) {
            return false;
        }
        state.inFlight += 1;
        return true;
    }

    /**
     * 该渠道当前生效的「同时处理」上限：
     * 先按**族键**查 `routing.channelLimits`（按渠道单独配的覆盖表），没配就回落全局
     * `maxInFlightPerChannel`。调度选路的「并发满」判断与 proxy 抢位置都调这里，
     * 保证两处口径一致（漏一处会出现「选路放行、抢不到位置」的假并发）。
     *
     * @param {string} provider 真渠道 id 或复合键（内部按族归一）
     * @returns {number} 正整数上限
     */
    function maxInFlightOf(provider) {
        const key = familyKey(provider);
        const limits = routing.channelLimits;
        let limit = Number.NaN;
        if (limits && typeof limits === 'object' && !Array.isArray(limits)) {
            limit = Number(limits[key]);
        }
        if (Number.isFinite(limit) && limit >= 1) {
            return Math.floor(limit);
        }
        const fallback = Number(routing.maxInFlightPerChannel ?? DEFAULTS.routing.maxInFlightPerChannel);
        if (Number.isFinite(fallback) && fallback >= 1) {
            return Math.floor(fallback);
        }
        return DEFAULTS.routing.maxInFlightPerChannel;
    }

    /** 处理中 -1（下限 0），同时记录最近服务时刻（同分排序用）。 */
    function release(provider) {
        const state = stateOf(provider);
        state.inFlight = Math.max(0, state.inFlight - 1);
        state.lastServedAt = Date.now();
    }

    /** 轮换游标 +1，返回自增前的位置（渠道内账号轮换用）。 */
    function nextCursor(provider) {
        const state = stateOf(provider);
        return state.cursor++;
    }

    /** 只读游标位置（调度排名页展示「下一次从哪个号开始挑」用，不推进）。 */
    function peekCursor(provider) {
        return stateOf(provider).cursor;
    }

    function snapshot(now = Date.now()) {
        // 顺手清掉过期条目，四个表不会无限长
        for (const [key, until] of modelExclusions) {
            if (until <= now) {
                modelExclusions.delete(key);
                modelMeta.delete(key);
            }
        }
        for (const [key, until] of accountModelExclusions) {
            if (until <= now) {
                accountModelExclusions.delete(key);
                accountModelMeta.delete(key);
            }
        }
        for (const [key, until] of visionBlocks) {
            if (until <= now) {
                visionBlocks.delete(key);
                visionMeta.delete(key);
            }
        }
        for (const [key, entry] of contextCaps) {
            if (entry.until <= now) {
                contextCaps.delete(key);
            }
        }
        for (const [key, entry] of featureBlocks) {
            const active = Object.values(entry).some(until => until > now);
            if (!active) {
                featureBlocks.delete(key);
                for (const feature of Object.keys(entry)) {
                    featureMeta.delete(`${key}\u0000${feature}`);
                }
            }
        }
        return [...channels.values()].map(state => {
            // 账号冷却：过期条目连原因一起清
            for (const [accountId, until] of state.cooldowns) {
                if (until <= now) {
                    state.cooldowns.delete(accountId);
                    cooldownMeta.delete(`${state.provider}\u0000${accountId}`);
                }
            }
            return {
                provider: state.provider,
                activeAccountId: state.activeAccountId,
                inFlight: state.inFlight,
                switching: state.switching,
                switchLocked: state.switchLockUntil > now,
                switchLockUntil: state.switchLockUntil,
                lastSwitchAt: state.lastSwitchAt,
                lastServedAt: state.lastServedAt,
                channelCooling: state.channelCooldownUntil > now,
                channelCooldownUntil: state.channelCooldownUntil,
                channelCooldownReason: state.channelCooldownReason ?? '',
                channelCooldownAt: state.channelCooldownAt ?? 0,
                cooldowns: [...state.cooldowns.entries()]
                    .filter(([, until]) => until > now)
                    .map(([accountId, until]) => {
                        const meta = cooldownMeta.get(`${state.provider}\u0000${accountId}`);
                        return {
                            accountId,
                            until,
                            reason: meta?.reason ?? '',
                            at: meta?.at ?? 0,
                            // 出口级锁的旁注：哪个出口、被谁连带（页面用来标「同出口连带」）
                            egress: meta?.egress ?? '',
                            siblings: Array.isArray(meta?.siblings) ? meta.siblings : []
                        };
                    })
            };
        });
    }

    /** 特性限制与模型排除的当前快照（管理台展示用，只列还在生效的）。 */
    function restrictions(now = Date.now()) {
        const features = [];
        for (const [key, entry] of featureBlocks) {
            const [provider, accountId] = key.split('\u0000');
            for (const [feature, until] of Object.entries(entry)) {
                if (until > now) {
                    const meta = featureMeta.get(`${key}\u0000${feature}`);
                    features.push({ provider, accountId, feature, until, reason: meta?.reason ?? '', at: meta?.at ?? 0 });
                }
            }
        }
        const models = [];
        for (const [key, until] of modelExclusions) {
            if (until > now) {
                const [provider, model] = key.split('\u0000');
                const meta = modelMeta.get(key);
                models.push({ provider, model, until, reason: meta?.reason ?? '', at: meta?.at ?? 0 });
            }
        }
        // 号 × 模型排除（「这个号没这个模型的权限」）：provider + accountId + model 三元组
        const accountModels = [];
        for (const [key, until] of accountModelExclusions) {
            if (until > now) {
                const [provider, accountId, model] = key.split('\u0000');
                const meta = accountModelMeta.get(key);
                accountModels.push({ provider, accountId, model, until, reason: meta?.reason ?? '', at: meta?.at ?? 0 });
            }
        }
        const vision = [];
        for (const [key, until] of visionBlocks) {
            if (until > now) {
                const [provider, model] = key.split('\u0000');
                const meta = visionMeta.get(key);
                vision.push({ provider, model, until, reason: meta?.reason ?? '', at: meta?.at ?? 0 });
            }
        }
        const contextCapsList = [];
        for (const [key, entry] of contextCaps) {
            if (entry.until > now) {
                const [provider, model] = key.split('\u0000');
                contextCapsList.push({
                    provider,
                    model,
                    tokens: entry.tokens,
                    until: entry.until,
                    reason: entry.reason ?? '',
                    at: entry.at ?? 0
                });
            }
        }
        return { features, models, accountModels, vision, contextCaps: contextCapsList };
    }

    /**
     * 启动恢复：把 Redis 里捞回来的惩罚状态灌回内存（只收还没过期的）。
     * entries 每条 = { kind, parts, value }（parts 已解码），由 statePersistence.restore 解析搬运。
     * parts 里的 provider 是写入时的族键（写穿按族键拼 Redis 键）：恢复直接 stateOf(族键) 落位，
     * 旧版本写过的裸渠道键也在族表下归一（stateOf 幂等），无需迁移。
     * 活跃号与换号锁分两遍灌：先收号，锁只挂在内存里已恢复出号的渠道上。
     * options.accountExists(provider, accountId) 的 provider 也是族键；族键≠真渠道 id，
     * 校验交给「族内任一渠道有这个号」的宽松口径（调用方实现），缺省校验不受影响。
     * 账号清单还没同步完时调用方应回 true（未知 ≠ 已删），避免启动竞态误杀。
     * 返回实际灌回条数；重复条目按「取更晚的」合并，与冷却只延长不缩短同一口径。
     */
    function restoreFromPersistence(entries, now = Date.now(), options = {}) {
        const list = entries ?? [];
        const accountExists = typeof options.accountExists === 'function' ? options.accountExists : null;
        let restored = 0;
        /** 恢复值归一：兼容旧格式（纯数字 until）与新格式（{ until, reason }）。 */
        const untilOf = (value) => {
            if (typeof value === 'number' && Number.isFinite(value)) {
                return value;
            }
            if (value && typeof value === 'object' && Number.isFinite(value.until)) {
                return value.until;
            }
            return 0;
        };
        const reasonOf = (value) => (value && typeof value === 'object' && typeof value.reason === 'string' ? value.reason : '');
        /**
         * 第一遍只收活跃号：换号锁得挂在恢复出来的号上，锁先到没处挂。
         *
         * 同一族可能同时有多条 act 键：当前版本写穿只写族键（act:agent2api::raccoon），
         * 但历史版本写过裸族键（act:raccoon）与裸成员键（act:raccoon-plugin），线上实测
         * 这些旧键还在、且与族成员键记的是**不同的号**（raccoon 的号 vs raccoon-plugin 的号）。
         * 原来按 SCAN 顺序「后到者覆盖」，同一族的活跃号取决于扫描顺序 —— 每次重启可能不同，
         * 族内成员看到的活跃号也会跟着变（首轮请求白撞一次 / 多换一次号）。
         *
         * 改成确定性择优：族键条目（当前口径的唯一写入口）优先，其次按 provider、账号 id
         * 字典序定序 —— 不依赖 SCAN 顺序，重启结果可复现。
         */
        const activeCandidates = new Map();
        for (const entry of list) {
            if (entry.kind !== 'act') {
                continue;
            }
            const provider = entry.parts?.[0];
            const accountId = entry.value;
            if (!provider || typeof accountId !== 'string' || accountId === '') {
                continue;
            }
            if (accountExists && accountExists(provider, accountId) === false) {
                continue;
            }
            const fam = familyKey(provider);
            const rank = familyKey(provider) === provider ? 0 : 1;
            const current = activeCandidates.get(fam);
            if (!current) {
                activeCandidates.set(fam, { accountId, rank, provider });
                continue;
            }
            // 已有更好的候选（族键条目，或同权重下字典序更小的）就不被覆盖
            if (current.rank < rank) {
                continue;
            }
            if (current.rank === rank && (current.provider < provider
                || (current.provider === provider && current.accountId <= accountId))) {
                continue;
            }
            activeCandidates.set(fam, { accountId, rank, provider });
        }
        for (const [fam, picked] of activeCandidates) {
            const state = stateOf(fam);
            if (state.activeAccountId !== picked.accountId) {
                state.activeAccountId = picked.accountId;
                restored += 1;
            }
        }
        // 第二遍灌其余状态；换号锁只收「活跃号确实在内存里」的渠道。
        // parts 里的 provider 先归一到族键再拼键：新版写穿按族键存，改造前的旧裸渠道键
        // 也归到族上 —— 读路径（写函数 / 查询函数）全都过 familyKey，恢复必须同一口径。
        for (const entry of list) {
            const { kind, parts, value } = entry;
            if (kind === 'act') {
                continue;
            }
            const famProvider = familyKey(parts?.[0]);
            if (kind === 'cool') {
                // 账号冷却：parts = [provider, accountId]（按号锁）
                // 出口级锁是三段：[provider, egress, accountId] —— 恢复时连出口一起读，旁注能显示
                // 「同出口连带」，但冷却表本身还是按号记（每号一条），出口只作展示与恢复口径。
                const partsRow = parts;
                let provider = '';
                let accountId = '';
                let egress = '';
                if (partsRow.length >= 3) {
                    provider = partsRow[0];
                    egress = partsRow[1];
                    accountId = partsRow[2];
                } else {
                    provider = partsRow[0];
                    accountId = partsRow[1];
                }
                const until = untilOf(value);
                if (!provider || !accountId || until <= now) {
                    continue;
                }
                const state = stateOf(famProvider);
                if (until > (state.cooldowns.get(accountId) ?? 0)) {
                    state.cooldowns.set(accountId, until);
                    const prev = cooldownMeta.get(`${famProvider}\u0000${accountId}`) ?? {};
                    cooldownMeta.set(`${famProvider}\u0000${accountId}`, {
                        reason: reasonOf(value),
                        at: prev.at ?? 0,
                        egress: egress || prev.egress || '',
                        siblings: prev.siblings ?? []
                    });
                    restored += 1;
                }
            } else if (kind === 'chan') {
                // 渠道退避：parts = [provider]，value = until ms 或 { until, reason }
                const provider = famProvider;
                const until = untilOf(value);
                if (!provider || until <= now) {
                    continue;
                }
                const state = stateOf(provider);
                if (until > state.channelCooldownUntil) {
                    state.channelCooldownUntil = until;
                    state.channelCooldownReason = reasonOf(value);
                    state.channelCooldownAt = 0;
                    restored += 1;
                }
            } else if (kind === 'strike') {
                // 429 升级计数（渠道级）：parts = [provider]，value = 撞车记录列表。
                // 新格式 `[{ at, accountId }]`；旧格式（改造前）是纯毫秒时间戳数组，
                // 经 strikeOf 归一成 `{ at, accountId: '' }`（空账号不计入「不同账号数」）。
                // 更早的 parts = [provider, accountId] 是按号计的旧键，直接跳过（口径已改为按渠道）
                const [, accountId] = parts;
                if (!famProvider || accountId || !Array.isArray(value)) {
                    continue;
                }
                const windowSec = Math.max(0, Number(routing.rateLimitEscalateWindowSec ?? ROUTING_DURATION_DEFAULTS.rateLimitEscalateWindowSec));
                const since = now - windowSec * 1000;
                const history = value
                    .map(strikeOf)
                    .filter(item => item && item.at > since && item.at <= now);
                if (history.length === 0) {
                    continue;
                }
                const existing = rateLimitStrikes.get(famProvider) ?? [];
                rateLimitStrikes.set(famProvider, mergeStrikeHistory(existing, history));
                restored += 1;
            } else if (kind === 'feat') {
                // 特性限制：parts = [provider, accountId, feature]，value = until ms 或 { until, reason }
                const [, accountId, feature] = parts;
                const until = untilOf(value);
                if (!famProvider || !accountId || !feature || until <= now) {
                    continue;
                }
                const key = featureBlockKey(famProvider, accountId);
                const target = featureBlocks.get(key) ?? {};
                if (until > (target[feature] ?? 0)) {
                    target[feature] = until;
                    featureBlocks.set(key, target);
                    featureMeta.set(`${key}\u0000${feature}`, { reason: reasonOf(value), at: 0 });
                    restored += 1;
                }
            } else if (kind === 'mexcl') {
                // 模型条目排除：parts = [provider, model]，value = until ms 或 { until, reason }
                const [, model] = parts;
                const until = untilOf(value);
                if (!famProvider || !model || until <= now) {
                    continue;
                }
                const key = modelExclusionKey(famProvider, model);
                if (until > (modelExclusions.get(key) ?? 0)) {
                    modelExclusions.set(key, until);
                    modelMeta.set(key, { reason: reasonOf(value), at: 0 });
                    restored += 1;
                }
            } else if (kind === 'amexcl') {
                // 号 × 模型排除：parts = [provider, accountId, model]，value = until ms 或 { until, reason }
                const [, accountId, model] = parts;
                const until = untilOf(value);
                if (!famProvider || !accountId || !model || until <= now) {
                    continue;
                }
                const key = accountModelExclusionKey(famProvider, accountId, model);
                if (until > (accountModelExclusions.get(key) ?? 0)) {
                    accountModelExclusions.set(key, until);
                    accountModelMeta.set(key, { reason: reasonOf(value), at: 0 });
                    restored += 1;
                }
            } else if (kind === 'novis') {
                // 图片能力屏蔽：parts = [provider, model]（model 可能是 '*'），value = until ms 或 { until, reason }
                const [, model] = parts;
                const until = untilOf(value);
                if (!famProvider || !model || until <= now) {
                    continue;
                }
                const key = visionBlockKey(famProvider, model);
                if (until > (visionBlocks.get(key) ?? 0)) {
                    visionBlocks.set(key, until);
                    visionMeta.set(key, { reason: reasonOf(value), at: 0 });
                    restored += 1;
                }
            } else if (kind === 'ctxcap') {
                // 上下文上限：parts = [provider, model]，value = { until, reason, tokens }
                const [, model] = parts;
                const until = untilOf(value);
                const tokens = Math.round(Number(value?.tokens));
                if (!famProvider || !model || until <= now || !Number.isFinite(tokens) || tokens <= 0) {
                    continue;
                }
                const key = contextCapKey(famProvider, model);
                const existing = contextCaps.get(key);
                // 已有更严且未过期的上限时保留更严的那条
                if (!existing || existing.until <= now || tokens < existing.tokens) {
                    contextCaps.set(key, { tokens, until, reason: reasonOf(value), at: 0 });
                    restored += 1;
                }
            } else if (kind === 'slock') {
                // 换号锁：parts = [provider]，value = until ms；没有活跃号可挂就丢弃（锁本身没有意义）
                const provider = famProvider;
                const until = untilOf(value);
                if (!provider || until <= now) {
                    continue;
                }
                const state = stateOf(provider);
                if (!state.activeAccountId) {
                    continue;
                }
                if (until > state.switchLockUntil) {
                    state.switchLockUntil = until;
                    restored += 1;
                }
            }
        }
        return restored;
    }

    return {
        stateOf,
        familyKeyOf: familyKey,
        accountCooldownUntil,
        cooldownAccount,
        noteRateLimit,
        rateLimitStrikesOf,
        rateLimitStrikesSnapshot,
        backoffChannel,
        blockFeature,
        isFeatureBlocked,
        excludeModel,
        isModelExcluded,
        excludeAccountModel,
        isAccountModelExcluded,
        blockVision,
        isVisionBlocked,
        capContext,
        contextCapOf,
        isContextCapped,
        isChannelCooling,
        isSwitchLocked,
        isSwitching,
        accountBlockReason,
        accountCooldownRemaining,
        isAccountUsable,
        activate,
        beginSwitch,
        completeSwitch,
        abortSwitch,
        lockSwitch,
        refreshSwitchLock,
        tryAcquire,
        maxInFlightOf,
        release,
        nextCursor,
        peekCursor,
        snapshot,
        restrictions,
        restoreFromPersistence,
        setFamilyMap,
        familyMapSnapshot
    };
}