import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { egressOf } from '../../shared/egress.js';

/**
 * 余额巡检（Router 接管「什么时候查余额」）。
 *
 * ── 为什么 Router 要自己排余额查询 ────────────────────────────────
 * 网关自己的自动余额查询按账号 `usageQuery.interval` 到点就查，同一批添加的号
 * 会在同一秒一起到期（2026-12-15 21:42:36 六个 AutoClaw 号同秒刷新后被上游判
 * 违规封禁）。Router 关掉网关的自动查询，改由自己按「渠道」排节拍。
 *
 * ── 一套逻辑：每个号一个「下次查询时刻」 ──────────────────────────
 * 全局只有一个调度口径 —— 每个号记两个时刻：`at`（上次查询**开始**时刻）与
 * `nextAt`（下次查询时刻）。每一拍挑**到期最久**的那一个号查掉。不再有渠道级
 * 游标、不再有「活跃号水位」，也没有两条并行的查询线；页面上的「活跃号 / 默认
 * 轮转」两套卡片只是同一份 nextAt 按档位分组的视图。
 *
 * ── 分组口径（groupBy）────────────────────────────────────────
 * 巡检按「组」排节拍：20 秒组锁、轮转周期、新号错开、积压重排都以组为单位。
 * 两档口径（`balancePatrol.groupBy`）：
 * - `family`（默认）：组 = 渠道族。同族共享一把 20 秒锁与一份轮转周期，
 *   与本模块改造前完全一致；
 * - `egress`：组 = 渠道族 + 出口代理（`族键@host:port`）。上游风控认的是
 *   「同一上游 + 同一出口 IP + 短时间多个号」，按出口拆组才把这个单位拆细：
 *   不同出口各拿一把锁、各自轮转，代价是组数变多、总查询量上升（当前 49 个号
 *   16 组 → 30 组）。
 *
 * 出口键取 `host:port` 而不是网关给的 label：label 是人在网关页起的名字，可改
 * 可重名，host:port 才是上游真正看到的那个 IP。直连归一成一桶，轮询出口
 * （每次换 IP，没有「当前出口」可读）单独一桶，代理解析失败也单独一桶。
 *
 * - 到期时刻：普通号 = 自己的 `nextAt`；活跃号（渠道当前在用、且上次查它之后
 *   又有新请求）= `min(nextAt, at + 活跃号最短间隔)` —— 它从长档被重新拉回短档；
 * - 查完排下一次：本次查的是活跃号 → 现在 + 活跃号间隔（短档）；否则 → 现在 +
 *   轮转间隔 × 该渠道轮转号数（长档，回到默认队列）；
 * - 活跃号短档到期后若没有新请求：不补查，直接降回长档（`lane` 从 active 改
 *   default），少打一次无意义的上游查询；
 * - 新号错开：同族第一次出现的号按网关顺序，第 i 个 = 现在 + i × 轮转间隔，
 *   一批新号不会同秒打上游；
 * - 忙渠道不挡其它号：此刻有在途请求也照查到期号。旧版按 `inFlight` 整族跳过，
 *   结果繁忙渠道的其它号永远轮不到、余额读数一直停在旧值；
 * - 水位记在查询开始时（`at` = 查询开始时刻）：查询期间到达的请求不会被吞，
 *   下一次仍判定成「有新流量」；
 * - 同族 20 秒渠道锁：短档与长档共用，任何两次查询至少隔 20 秒；
 * - 全局间隔：查询结束后抽一次并固定到到期，期间不重抽，避免不同渠道撞同一秒；
 * - 一次只发一个查询（串行）；查询成功按档位正常排下一次，查询失败进退避（`05-17`：
 *   至少 5 分钟起、随连续失败次数翻倍、封顶 60 分钟，成功一次即恢复；退避期间不拉前、不锁号）。
 *
 * ── 互斥（网关自动查询必须关掉）────────────────────────────────
 * 巡检开跑前校验：网关账号里只要还有号 `usageQuery` 没关（`enabled=true`，
 * 或整个 `usageQuery` 缺失 = 网关缺省 60 秒自动查），就先**自动补写一次**
 * `usageQuery.enabled=false`（批量接口 + 写后回读核对），成功继续本轮。
 * 只看启用号会漏 —— 网关心跳的到期集合本来就不看 `enabled`，禁用号开着
 * 自动查询照样每 60 秒被查一次，所以这里**覆盖全部账号**。
 * 写入失败（或一分钟内刚失败过）才暂停并记账，不再每拍硬写网关。
 * 保存配置时的硬校验仍在 index.js：启用巡检前要求全部关掉，避免刚打开就写一批。
 *
 * ── 边界 ──────────────────────────────────────────────────────
 * 只调网关现成的 HTTP 接口：读账号清单（GET /api/accounts）、单号查余额
 * （GET /api/accounts/usage?id=）、关自动查询（POST /api/accounts/batch 的 usageQuery 动作）。
 * 不写网关库、不改网关源码。手动查余额撞上 401 时网关内部仍会自动续期一次，
 * 这条链路绕不开（网关核心写死），但一次只查一个号、时刻错开，不再是同秒批量。
 *
 * 进度落 `server/data/balance-patrol.json`（每号 at / nextAt / lane + 渠道锁与最近结果），
 * 重启续跑。
 */

/** 调度 tick：15 秒看一次有没有到期的号；每 tick 最多发一个查询（全局串行） */
export const TICK_MS = 15 * 1000;
/**
 * 渠道锁：同一组内任意两次余额查询至少间隔 20 秒。
 * 即使手动「立即巡检」与定时 tick 前后脚撞上、或手动连点两次，也不允许 20 秒内换另一个号再查。
 * 组的粒度由 `balancePatrol.groupBy` 决定（egress = 渠道 + 出口，family = 渠道族）。
 */
export const CHANNEL_QUERY_LOCK_MS = 20 * 1000;
/**
 * 活跃号最短查询间隔（缺省 60 秒）。
 * 只在配置没给 `activeRangeSec` 时兜底；页面「活跃号间隔」改的就是它。
 */
export const ACTIVE_MIN_GAP_MS = 60 * 1000;
/** 「渠道真的在用」的判定窗口：近 5 分钟内接过请求、或此刻有在途请求；只用于认定活跃号 */
export const ACTIVE_WINDOW_MS = 5 * 60 * 1000;
/** 进度文件 */
const STATE_FILE = path.join(DATA_DIR, 'balance-patrol.json');
/** 网关账号清单缓存：tick 与页面轮询共用，避免把网关打爆 */
const ACCOUNTS_CACHE_TTL_MS = 30 * 1000;
/** 进度文件里每号结果最多保留多少条（只留最近，防越写越大） */
const ACCOUNTS_KEEP = 500;
/**
 * 自动补写失败后的重试间隔：写网关失败时不在每一拍（15 秒）反复重试，
 * 一分钟内直接按「仍开着」暂停，避免把网关写接口打热。
 */
const AUTO_CLOSE_RETRY_MS = 60 * 1000;
/** 查询失败退避下限（秒）：首次失败也要至少歇 5 分钟，不再按活跃档 60～90 秒连戳 */
export const BACKOFF_MIN_SEC = 5 * 60;
/** 查询失败退避上限（秒）：无论连续失败多少次，最长 60 分钟一定会再试一次 */
export const BACKOFF_MAX_SEC = 60 * 60;

/**
 * 从 book 里读连续失败次数（纯函数，非负整数）。
 * @param {object|null} book state.accounts[id]
 */
function failStreakOf(book) {
    const raw = book && Number(book.failStreak);
    if (Number.isFinite(raw) && raw >= 1) {
        return Math.floor(raw);
    }
    return 0;
}

/**
 * 失败退避间隔（秒）：取 `max(该档正常间隔, 5 分钟)` × `2^(连续失败次数-1)`，再封顶 60 分钟。
 * - 正常间隔本身比退避长（例如长档轮转 20 分钟）时不缩短原有间隔；
 * - 成功一次后调用方把 `failStreak` 归 0，下一次即按正常档位间隔排。
 *
 * @param {number} baseIntervalSec 该档位本次正常间隔（秒）
 * @param {number} failStreak 本次失败后的连续失败次数（从 1 起）
 * @returns {number} 退避后多少秒再查（秒）
 */
export function backoffIntervalSec(baseIntervalSec, failStreak) {
    const baseRaw = Number(baseIntervalSec);
    let base = 0;
    if (Number.isFinite(baseRaw) && baseRaw > 0) {
        base = baseRaw;
    }
    const floorSec = Math.max(base, BACKOFF_MIN_SEC);
    const streak = failStreakOf({ failStreak });
    let power = Math.pow(2, Math.max(0, streak - 1));
    if (streak > 6) {
        // 连错超过 6 次时 2^6=64 倍早已超过 60 分钟封顶，直接封顶防溢出
        power = 64;
    }
    const scaled = floorSec * power;
    return Math.min(BACKOFF_MAX_SEC, scaled);
}

/** 缺省值：与 config.js 的 DEFAULTS.routing.balancePatrol 同值，防调用方没给全 */
const DEFAULT_IDLE_RANGE = [900, 1500];
const DEFAULT_ACTIVE_RANGE = [60, 90];
const DEFAULT_GAP_RANGE = [15, 30];
const DEFAULT_TIMEOUT_SEC = 60;
/** 缺省分组口径：与 config.js 的 DEFAULTS.routing.balancePatrol.groupBy 同值 */
const DEFAULT_GROUP_BY = 'egress';

/**
 * 从区间里随机抽一个整数（含端点）。
 *
 * @param {[number, number]} range [min, max]
 * @param {() => number} [random] 随机源（测试注入）
 * @returns {number}
 */
export function pickRangeValue(range, random = Math.random) {
    let min = Math.max(0, Math.floor(Number(range?.[0]) || 0));
    let max = Math.max(0, Math.floor(Number(range?.[1]) || min));
    // 区间写反也兜住：下限不大于上限
    if (min > max) {
        const swapped = min;
        min = max;
        max = swapped;
    }
    return min + Math.floor(random() * (max - min + 1));
}

/**
 * 这个账号的「网关自动余额查询」是不是开着。
 * 语义与网关的 query_interval_of 一致：没配 usageQuery = 网关缺省 60 秒自动查（算开）；
 * 配了且 enabled===true 算开；其余（enabled=false 等）算关。
 *
 * @param {object} account 网关账号对象
 * @returns {boolean}
 */
export function autoQueryOn(account) {
    const q = account?.usageQuery;
    if (!q || typeof q !== 'object') {
        return true;
    }
    return q.enabled === true;
}

/**
 * 自定义渠道 id 判定（与网关 `is_custom_provider_id` 同一前缀口径）。
 * 自定义渠道不在插件注册表里，有没有余额查询看渠道记录的 `balanceScheme`。
 *
 * @param {string} provider 渠道 id
 * @returns {boolean}
 */
export function isCustomProviderId(provider) {
    return String(provider ?? '').trim().startsWith('custom-');
}

/**
 * 没有登记余额查询方案的自定义渠道：网关 `supports_usage` 为 false，自动查询
 * 心跳与批量关闭都会跳过它们（账号上 `usageQuery` 开着也不会真去查，批量关闭
 * 的补丁也会被网关跳过）。这类渠道不能算进互斥 offender，否则巡检永远被判
 * 「网关自动查询还开着」而暂停。
 *
 * 没拿到渠道清单、或清单里找不到该渠道记录时不判（保守：维持原来的互斥口径）。
 *
 * @param {object[]} accounts 网关账号清单
 * @param {object[]} customProviders 网关自定义渠道记录（GET /api/custom-providers）
 * @returns {Set<string>} provider id 集合
 */
export function unsupportedUsageProviders(accounts, customProviders) {
    const schemes = new Map();
    for (const item of Array.isArray(customProviders) ? customProviders : []) {
        const id = String(item?.id ?? '').trim();
        if (!id) {
            continue;
        }
        schemes.set(id, String(item?.balanceScheme ?? '').trim());
    }
    const unsupported = new Set();
    for (const account of Array.isArray(accounts) ? accounts : []) {
        const provider = String(account?.provider ?? '').trim();
        if (!isCustomProviderId(provider) || !schemes.has(provider)) {
            continue;
        }
        if (!schemes.get(provider)) {
            unsupported.add(provider);
        }
    }
    return unsupported;
}

/**
 * 取某组的生效区间：组键覆盖优先，其次渠道族键，最后全局。
 *
 * @param {object} settings balancePatrol 配置
 * @param {string|string[]} keys 候选键（按顺序查；egress 模式传 [组键, 族键]）
 * @param {'idle'|'active'} [kind] 档位：idle = 默认轮转，active = 活跃号
 * @returns {[number, number]}
 */
export function effectiveRange(settings, keys, kind = 'idle') {
    const candidates = Array.isArray(keys) ? keys : [keys];
    for (const key of candidates) {
        const override = settings?.providerRanges?.[String(key ?? '').toLowerCase()];
        if (Array.isArray(override?.[kind]) && override[kind].length >= 2) {
            return override[kind];
        }
    }
    if (kind === 'active') {
        return Array.isArray(settings?.activeRangeSec) && settings.activeRangeSec.length >= 2
            ? settings.activeRangeSec
            : DEFAULT_ACTIVE_RANGE;
    }
    return Array.isArray(settings?.idleRangeSec) && settings.idleRangeSec.length >= 2
        ? settings.idleRangeSec
        : DEFAULT_IDLE_RANGE;
}

/**
 * 该分组是否「不查余额」：任一候选键写了 `skip: true` 就跳过。
 * 键的查找顺序与 {@link effectiveRange} 一致（分组键优先，再回退渠道族键）：
 * 分组键写 skip 只跳那个分组（出口），渠道族键写 skip 跳整族（egress 模式下所有出口分组都跳过）。
 *
 * @param {object} settings balancePatrol 配置
 * @param {string|string[]} keys 候选键（按顺序查；egress 模式传 [组键, 族键]）
 * @returns {boolean}
 */
export function effectiveSkip(settings, keys) {
    const candidates = Array.isArray(keys) ? keys : [keys];
    for (const key of candidates) {
        const override = settings?.providerRanges?.[String(key ?? '').toLowerCase()];
        if (override?.skip === true) {
            return true;
        }
    }
    return false;
}

/**
 * 出口归一从 shared/egress.js 来（前后端同读），这里转出一次给既有调用方用。
 */
export { egressOf } from '../../shared/egress.js';

/**
 * 账号所属的分组键。
 *
 * - `family` 模式（默认）：就是渠道族键，与改造前完全一致；
 * - `egress` 模式：`族键@出口键`，不同出口各算一组（各自一把 20 秒锁、各自轮转）。
 *
 * @param {string} family 渠道族键
 * @param {object} account 网关原始账号
 * @param {'family'|'egress'} mode 分组口径
 * @returns {string}
 */
export function groupKeyOf(family, account, mode = DEFAULT_GROUP_BY) {
    if (mode !== 'egress') {
        return family;
    }
    return `${family}@${egressOf(account).key}`;
}

/**
 * 生效的分组口径：只有显式写 `'family'` 才按渠道族，其余（缺键 / 空 / 拼错）一律按
 * `DEFAULT_GROUP_BY`（当前 egress）。与 `normalizeBalancePatrol` 同一口径 —— 那边负责
 * 写库前归一，这里负责运行期兜底（配置没经过归一 / 老库漏键时也走同一档）。
 *
 * @param {object} settings balancePatrol 配置
 * @returns {'family'|'egress'}
 */
export function groupModeOf(settings) {
    return settings?.groupBy === 'family' ? 'family' : DEFAULT_GROUP_BY;
}

/** 账号展示名：与网关口径一致，displayName → name → uid → id。 */
function accountNameOf(account) {
    return String(account?.displayName ?? account?.name ?? account?.uid ?? account?.id ?? '');
}

/** 简单等待。 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 创建余额巡检。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（现读 config.routing.balancePatrol）
 * @param {object} options.client 网关客户端子集：accounts / customProviders / accountUsage / setAccountsUsageQuery
 * @param {Function} [options.familyKeyOf] 渠道族判定（传给 shared/channelFamily.js）
 * @param {Function} [options.activeAccountOf] 渠道当前活跃号（返回 activeAccountId，没有返回空）
 * @param {Function} [options.channelActivityOf] 渠道运行态（返回 { inFlight, lastServedAt }）
 * @param {Function} [options.logLine] 日志函数 (scope, message)
 * @param {() => number} [options.random] 随机源（测试注入）
 */
export function createBalancePatrol({
    config,
    client,
    familyKeyOf = (provider) => String(provider ?? ''),
    activeAccountOf = () => '',
    channelActivityOf = () => null,
    logLine = () => {},
    random = Math.random,
    /** 进度文件路径（测试注入临时路径用；缺省走 server/data/balance-patrol.json） */
    stateFile = STATE_FILE
}) {
    /**
     * 进度：
     * - accounts[id] = { at, ok, error, name, provider, nextAt, lane } —— 每个号唯一的
     *   「上次查询开始时刻 / 下次查询时刻 / 上次走的档位」；at=0 表示还没查过。
     * - channels[族键] = { lastAt, finishedAt, lastOk, lastError, lastQueryAccountId,
     *   lastQueryAccountName, lastLane } —— 渠道锁（20 秒）与最近一次查询摘要。
     */
    let state = { channels: {}, accounts: {} };
    let running = false;
    let timer = null;
    /** 网关账号清单缓存 */
    let accountsCache = { at: 0, accounts: [], error: '' };
    let cachePending = null;
    /** 没有余额查询方案的自定义渠道（随账号清单缓存刷新；巡检排期直接跳过；空 = 都按支持处理） */
    let unsupportedUsageProviderSet = new Set();
    /** 上次暂停原因（日志去重：同一原因只打一次） */
    let lastPauseLog = '';
    /** 上次自动关闭失败的时刻 / 原因（一分钟内不重复写网关） */
    let lastAutoCloseFailedAt = 0;
    let lastAutoCloseError = '';
    /** 启动首拍是否已经做过「积压重排」（进程内只做一次，避免重启后连环补查） */
    let bootRebalanced = false;
    /** 全局间隔到期时刻（毫秒）：每次查询后固定抽一次「下一次间隔」，到期前不再重抽 */
    let gapUntil = 0;
    let lastTickAt = 0;
    let lastError = '';
    let paused = false;
    let pauseReason = '';
    /** 手动「立即巡检」进度：active=true 时 running 也为 true */
    let manualRun = {
        active: false,
        total: 0,
        done: 0,
        current: '',
        stopped: '',
        startedAt: 0,
        finishedAt: 0
    };

    /** 当前配置（每次现读，保存即生效）。 */
    function settings() {
        return config.routing?.balancePatrol ?? {};
    }

    function enabled() {
        return settings().enabled === true;
    }

    /** 落盘：写失败只记日志，不影响巡检。 */
    function persist() {
        try {
            fs.mkdirSync(DATA_DIR, { recursive: true });
            const payload = JSON.stringify({
                channels: state.channels,
                accounts: state.accounts
            });
            const temp = `${stateFile}.tmp`;
            fs.writeFileSync(temp, payload);
            fs.renameSync(temp, stateFile);
        } catch (error) {
            logLine('balance-patrol', `巡检进度落盘失败（不影响执行）：${error.message}`);
        }
    }

    /**
     * 启动装载：每号的 at / nextAt 原样续跑。
     *
     * 旧版本进度文件里账号记录只有 `at`、没有 `nextAt`（渠道级 nextAt / 游标 /
     * activeCheckedServedAt 一并忽略）：这里按「上次查询时刻 + 一个轮转间隔」补
     * nextAt，没查过的留给调度第一拍按新号错开。
     */
    function loadState() {
        try {
            if (!fs.existsSync(stateFile)) {
                return;
            }
            const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            if (!parsed || typeof parsed !== 'object') {
                return;
            }
            state = {
                channels: parsed.channels && typeof parsed.channels === 'object' ? parsed.channels : {},
                accounts: parsed.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {}
            };
            const intervalSec = pickRangeValue(effectiveRange(settings(), '', 'idle'));
            for (const [id, book] of Object.entries(state.accounts)) {
                if (!book || typeof book !== 'object') {
                    delete state.accounts[id];
                    continue;
                }
                if (!Number(book.nextAt) && Number(book.at) > 0) {
                    book.nextAt = Number(book.at) + intervalSec * 1000;
                }
            }
        } catch (error) {
            logLine('balance-patrol', `巡检进度读取失败（按空进度开始）：${error.message}`);
        }
    }

    /**
     * 读网关账号清单（30 秒缓存 + 并发合并）。
     * 读失败时保留上一次成功读数并记 error，不抛给调用方。
     *
     * @param {boolean} [force] 跳过缓存（启用校验 / 手动巡检用）
     * @returns {Promise<{accounts: object[], error: string}>}
     */
    async function readAccounts(force = false) {
        if (!force && accountsCache.at > 0 && Date.now() - accountsCache.at < ACCOUNTS_CACHE_TTL_MS) {
            return { accounts: accountsCache.accounts, error: accountsCache.error };
        }
        if (!cachePending) {
            cachePending = (async () => {
                try {
                    const result = await client.accounts();
                    const accounts = Array.isArray(result?.accounts) ? result.accounts : [];
                    // 有自定义渠道账号时顺带读渠道记录：没登记余额查询方案的渠道
                    // 网关不会自动查，不能算进互斥 offender（读不到就按原口径保守处理）
                    let unsupportedProviders = new Set();
                    if (accounts.some(account => isCustomProviderId(account?.provider))
                        && typeof client.customProviders === 'function') {
                        try {
                            const customProviders = await client.customProviders();
                            unsupportedProviders = unsupportedUsageProviders(accounts, customProviders);
                        } catch {
                            unsupportedProviders = new Set();
                        }
                    }
                    unsupportedUsageProviderSet = unsupportedProviders;
                    accountsCache = {
                        at: Date.now(),
                        accounts,
                        error: ''
                    };
                } catch (error) {
                    accountsCache = {
                        ...accountsCache,
                        at: Date.now(),
                        error: String(error?.message ?? error)
                    };
                } finally {
                    cachePending = null;
                }
            })();
        }
        await cachePending;
        return { accounts: accountsCache.accounts, error: accountsCache.error };
    }

    /** 启用的账号清单（网关 enabled 缺省按启用）。 */
    function enabledAccounts(accounts) {
        return accounts.filter(account => account && account.id && account.enabled !== false);
    }

    /**
     * 互斥校验：仍开着网关自动查询的账号。
     *
     * **不按启用状态过滤**：网关心跳解析目标集合时本来就不看 `enabled`，禁用号
     * 只要 `usageQuery` 开着照样按自己的间隔查；只看启用号会让 Router 报
     * 「0 个号开着」，网关照查 —— 页面看着干净，上游却在挨打。
     *
     * **排除没有余额查询方案的渠道**：网关 `supports_usage` 为 false 的自定义渠道，
     * 心跳本来就不查、批量补丁也会跳过，不算互斥 offender。
     *
     * @param {object[]} accounts 网关账号清单（全部）
     * @returns {object[]}
     */
    function offendersOf(accounts) {
        return accounts.filter(account => account
            && account.id
            && !unsupportedUsageProviderSet.has(String(account.provider ?? '').trim())
            && autoQueryOn(account));
    }

    /**
     * 按「分组」分桶（组内保持网关账号顺序）。
     *
     * 分组口径由 `balancePatrol.groupBy` 决定：
     * - `family`（默认）：键 = 渠道族键，与改造前完全一致；
     * - `egress`：键 = `族键@出口键`，不同出口各算一组。
     * 每组带自己的元数据（族键、出口读数），调度与页面都从这里取，不再各处现算。
     *
     * @param {object[]} enabledList 启用的网关账号
     * @returns {Map<string, {key:string, family:string, egress:object, accounts:object[]}>}
     */
    function groupAccounts(enabledList) {
        const mode = groupModeOf(settings());
        const groups = new Map();
        for (const account of enabledList) {
            const family = familyKeyOf(String(account.provider ?? ''));
            const key = groupKeyOf(family, account, mode);
            if (!groups.has(key)) {
                groups.set(key, { key, family, egress: egressOf(account), accounts: [] });
            }
            groups.get(key).accounts.push(account);
        }
        return groups;
    }

    /**
     * 互斥不满足：暂停并记账（同一原因日志只打一次）。
     *
     * @param {object[]} offenders 仍开着的账号
     * @param {string} [detail] 自动关闭失败的原因（有就带进暂停文案）
     */
    function pauseFor(offenders, detail = '') {
        paused = true;
        pauseReason = detail
            ? `网关自动查询还开着（${offenders.length} 个号），自动关闭失败：${detail}`
            : `网关自动查询还开着（${offenders.length} 个号）`;
        if (lastPauseLog !== pauseReason) {
            lastPauseLog = pauseReason;
            logLine('balance-patrol', `巡检暂停：${pauseReason} —— 自动关闭网关自动查询`);
        }
        lastError = pauseReason;
        lastTickAt = Date.now();
    }

    /**
     * 自动关闭仍开着的网关自动查询（新号入库缺省就是开的）。
     *
     * 巡检开着就意味着余额查询归 Router；网关切到点自己查会把节拍打回
     * 「同秒批量」（2026-12-15 那次封号）。所以每拍发现 offender 先补写一次
     * `usageQuery.enabled=false`（批量接口 + 写后回读核对），成功继续本轮；
     * 写入失败才暂停，且失败后 {@link AUTO_CLOSE_RETRY_MS} 内不再重复写。
     *
     * @param {object[]} offenders 仍开着的账号（含禁用号）
     * @returns {Promise<{ok:boolean, changed:number, remaining:object[], error:string}>}
     */
    async function autoCloseOffenders(offenders) {
        const now = Date.now();
        if (lastAutoCloseError && now - lastAutoCloseFailedAt < AUTO_CLOSE_RETRY_MS) {
            return { ok: false, changed: 0, remaining: offenders, error: lastAutoCloseError };
        }
        try {
            await client.setAccountsUsageQuery(offenders.map(account => String(account.id)), { enabled: false });
        } catch (error) {
            lastAutoCloseFailedAt = now;
            lastAutoCloseError = String(error?.message ?? error);
            return { ok: false, changed: 0, remaining: offenders, error: lastAutoCloseError };
        }
        // 写后回读核对：全部关掉才算成功（顺手把缓存刷成最新清单）
        const after = await readAccounts(true);
        if (after.error) {
            lastAutoCloseFailedAt = now;
            lastAutoCloseError = after.error;
            return { ok: false, changed: 0, remaining: offenders, error: after.error };
        }
        const remaining = offendersOf(after.accounts);
        if (remaining.length > 0) {
            lastAutoCloseFailedAt = now;
            lastAutoCloseError = `仍有 ${remaining.length} 个号开着`;
            return { ok: false, changed: 0, remaining, error: lastAutoCloseError };
        }
        lastAutoCloseError = '';
        logLine('balance-patrol', `已自动关闭 ${offenders.length} 个号的网关自动查询（新号默认开启 / 被重新打开）`);
        return { ok: true, changed: offenders.length, remaining: [], error: '' };
    }

    /** 互斥满足：清掉暂停态。 */
    function clearPause() {
        paused = false;
        pauseReason = '';
        lastPauseLog = '';
    }

    /**
     * 该渠道（族）当前的活跃号 id：必须是启用账号清单里的号，否则按「没有活跃号」处理。
     *
     * @param {string} family 渠道族键
     * @param {object[]} list 该渠道的启用账号
     * @returns {string} 空串 = 没有活跃号
     */
    function activeAccountIdOf(family, list) {
        const raw = activeAccountOf(family);
        const id = raw == null ? '' : String(raw);
        if (!id) {
            return '';
        }
        return list.some(account => String(account.id) === id) ? id : '';
    }

    /**
     * 渠道此刻是否「真的在用」：有在途请求，或近 ACTIVE_WINDOW_MS 内接过请求。
     * 只用于认定活跃号；没在用的渠道没有活跃号，全部号走默认轮转。
     *
     * @param {string} family 渠道族键
     * @param {number} [now] 当前时刻
     * @returns {boolean}
     */
    function channelInUse(family, now = Date.now()) {
        const activity = channelActivityOf(family);
        const servedAt = Number(activity?.lastServedAt) || 0;
        return Number(activity?.inFlight) > 0 || (servedAt > 0 && now - servedAt <= ACTIVE_WINDOW_MS);
    }

    /**
     * 组锁到期时刻：同一组内任意两次查询至少隔 20 秒。
     * 键是分组键（family 模式 = 族键；egress 模式 = `族@出口`），所以两种模式下都成立。
     *
     * @param {string} groupKey 分组键
     */
    function channelLockUntil(groupKey) {
        const book = state.channels[groupKey] ?? {};
        const lockFrom = Number(book.finishedAt) || Number(book.lastAt) || 0;
        return lockFrom > 0 ? lockFrom + CHANNEL_QUERY_LOCK_MS : 0;
    }

    /**
     * 统一排期：给每个号算出「到期时刻」，并顺手处理两件一次性的事 ——
     * ① 新号按组错开首次到期（不会一批同秒打上游）；
     * ② 停机太久造成的积压重排（过期超过两个轮转间隔的号超过一个时，按过期程度
     *    重新错开），避免重启后同一组连环补查。
     *
     * 返回按到期时刻升序的候选数组，每项：
     * { groupKey, family, egress, account, id, at, nextAt, lane, dueAt, isActive, fresh,
     *   cycleCount, activeRange, idleRange }
     *
     * @param {object[]} enabledList 启用的网关账号
     * @param {boolean} [persistChanges] 有排期变化时是否落盘（status 传 true，保证页面读数稳定）
     * @returns {object[]}
     */
    function buildSchedule(enabledList, persistChanges = true) {
        const current = settings();
        const now = Date.now();
        const groups = groupAccounts(enabledList);
        const rows = [];
        let dirty = false;

        for (const [groupKey, group] of groups) {
            const { family, egress, accounts: list } = group;
            const activity = channelActivityOf(family);
            const servedAt = Number(activity?.lastServedAt) || 0;
            const inFlight = Number(activity?.inFlight) || 0;
            const inUse = channelInUse(family, now);
            // 活跃号是渠道级的：只有落在本组的那个号才算本组的活跃号
            const activeId = inUse ? activeAccountIdOf(family, list) : '';
            // 覆盖键先查分组键（egress 模式是 `族@出口`），再回退渠道族键
            const rangeKeys = groupKey === family ? [family] : [groupKey, family];
            const idleRange = effectiveRange(current, rangeKeys, 'idle');
            const activeRange = effectiveRange(current, rangeKeys, 'active');

            // 这个分组标了「不查余额」，或者整组都是没有余额查询方案的自定义渠道
            // （网关查余额必失败）：不排期、不推进进度、不碰已有记录（恢复后既有的下次时刻继续用）
            const skippedByConfig = effectiveSkip(current, rangeKeys);
            const skippedByUnsupported = !skippedByConfig && list.length > 0
                && list.every(account => unsupportedUsageProviderSet.has(String(account.provider ?? '').trim()));
            if (skippedByConfig || skippedByUnsupported) {
                for (const account of list) {
                    const id = String(account.id);
                    const book = state.accounts[id] ?? {};
                    const at = Number(book.at) || 0;
                    const nextAt = Number(book.nextAt) || 0;
                    const isActive = Boolean(activeId) && id === activeId;
                    const fresh = isActive && (servedAt > at || inFlight > 0);
                    rows.push({
                        groupKey,
                        family,
                        egress,
                        account,
                        id,
                        at,
                        nextAt,
                        lane: String(book.lane ?? ''),
                        dueAt: nextAt,
                        isActive,
                        fresh,
                        skipped: true,
                        skipReason: skippedByConfig ? 'config' : 'unsupported',
                        cycleCount: Math.max(1, list.length),
                        activeRange,
                        idleRange
                    });
                }
                continue;
            }

            const activeMinGapMs = (Number(activeRange[0]) || DEFAULT_ACTIVE_RANGE[0]) * 1000;
            const cycleCount = Math.max(1, list.filter(item => String(item.id) !== activeId).length);

            // ① 新号：同组按网关顺序错开（第一个立即到期，其余每个隔一个轮转间隔）
            const newcomers = list.filter(item => !Number(state.accounts[String(item.id)]?.nextAt));
            newcomers.forEach((account, rank) => {
                const id = String(account.id);
                const previous = state.accounts[id] ?? {};
                state.accounts[id] = {
                    ...previous,
                    at: Number(previous.at) || 0,
                    ok: previous.ok === undefined ? null : previous.ok,
                    error: String(previous.error ?? ''),
                    name: accountNameOf(account),
                    provider: String(account.provider ?? ''),
                    nextAt: now + rank * (Number(idleRange[0]) || 0) * 1000,
                    lane: String(previous.lane ?? ''),
                    failStreak: failStreakOf(previous)
                };
                dirty = true;
            });

            // ② 积压重排：启动首拍只要同组不止一个号过期就按间隔重新错开（停机 / 迁移后
            //    不会连环补查）；运行期只在最老那个号过期超过一个轮转间隔时才重排
            const overdueRows = list
                .filter(item => String(item.id) !== activeId)
                .map(item => ({ id: String(item.id), nextAt: Number(state.accounts[String(item.id)]?.nextAt) || 0 }))
                .filter(item => item.nextAt > 0 && item.nextAt <= now)
                .sort((left, right) => left.nextAt - right.nextAt);
            const needRebalance = overdueRows.length > 1
                && (!bootRebalanced || now - overdueRows[0].nextAt > idleRange[1] * 1000);
            if (needRebalance) {
                overdueRows.forEach((item, rank) => {
                    state.accounts[item.id].nextAt = now + rank * (Number(idleRange[0]) || 0) * 1000;
                });
                dirty = true;
            }

            // ③ 逐号算到期时刻
            for (const account of list) {
                const id = String(account.id);
                const book = state.accounts[id];
                const at = Number(book.at) || 0;
                let nextAt = Number(book.nextAt) || 0;
                let lane = String(book.lane ?? '');
                const isActive = Boolean(activeId) && id === activeId;
                const failStreak = failStreakOf(book);
                // 活跃号：上次查它之后又有新请求（at 记的是查询开始时刻，查询期间到达的也算）；
                // 有在途请求也算有新流量（release 前 lastServedAt 还没前进）
                const fresh = isActive && (servedAt > at || inFlight > 0);
                // 短档到期却没有新请求：不补查，直接降回长档（failStreak 保留到真正查成功才清）
                if (lane === 'active' && !fresh && nextAt <= now) {
                    nextAt = now + pickRangeValue(idleRange, random) * cycleCount * 1000;
                    state.accounts[id].nextAt = nextAt;
                    state.accounts[id].lane = 'default';
                    lane = 'default';
                    dirty = true;
                }
                // 活跃号且有新流量：长档的号被拉回短档（至少隔一个活跃号最短间隔）；
                // 但处于失败退避中（failStreak > 0）时不准拉前，必须等退避到 nextAt 才查
                let dueAt = nextAt;
                if (fresh && lane !== 'active' && failStreak === 0) {
                    dueAt = Math.min(nextAt, at + activeMinGapMs);
                }
                rows.push({
                    groupKey,
                    family,
                    egress,
                    account,
                    id,
                    at,
                    nextAt,
                    lane,
                    dueAt,
                    isActive,
                    fresh,
                    failStreak,
                    cycleCount,
                    activeRange,
                    idleRange
                });
            }
        }

        if (!bootRebalanced && groups.size > 0) {
            bootRebalanced = true;
        }
        if (dirty && persistChanges) {
            persist();
        }
        rows.sort((left, right) => (left.dueAt - right.dueAt)
            || left.groupKey.localeCompare(right.groupKey)
            || left.id.localeCompare(right.id));
        return rows;
    }

    /**
     * 查一个号并记账（调用方负责互斥校验与全局 gap 等待）。
     *
     * 查完排下一次：本次是活跃号 → 短档（活跃号间隔）；否则 → 长档
     * （轮转间隔 × 该组轮转号数）。`at` 记**查询开始**时刻，查询期间到达的
     * 请求下一次仍判定成「有新流量」。
     *
     * @param {object} candidate buildSchedule 返回的候选项
     * @param {object} current 当前配置
     * @returns {Promise<{queried:boolean, skipped:string}>}
     */
    async function queryAccount(candidate, current) {
        const { groupKey, family, account, id, isActive, cycleCount, activeRange, idleRange } = candidate;
        // 组锁：同一组 20 秒内只能查一个号（定时 / 手动共用）；
        // family 模式下组键就是族键，与改造前完全一致
        if (channelLockUntil(groupKey) > Date.now()) {
            lastTickAt = Date.now();
            return { queried: false, skipped: 'channel-lock' };
        }
        const timeoutMs = (Number(current.timeoutSec) || DEFAULT_TIMEOUT_SEC) * 1000;
        let queryOk = true;
        let queryError = '';
        const startedAt = Date.now();
        try {
            const result = await client.accountUsage(id, timeoutMs);
            if (!result) {
                queryOk = false;
                queryError = '网关没返回查询结果';
            } else if (result.error) {
                queryOk = false;
                queryError = String(result.error);
            }
        } catch (error) {
            queryOk = false;
            if (error && error.message) {
                queryError = String(error.message);
            } else {
                queryError = String(error);
            }
        }
        const finishedAt = Date.now();

        // 排下一次：成功按档位正常间隔；失败按 failStreak 翻倍退避（不锁号、不影响选路）
        const lane = isActive ? 'active' : 'default';
        let baseIntervalSec = pickRangeValue(idleRange, random) * cycleCount;
        if (lane === 'active') {
            baseIntervalSec = pickRangeValue(activeRange, random);
        }
        const prevFailStreak = failStreakOf(state.accounts[id]);
        let failStreak = 0;
        let nextIntervalSec = baseIntervalSec;
        if (!queryOk) {
            failStreak = prevFailStreak + 1;
            nextIntervalSec = backoffIntervalSec(baseIntervalSec, failStreak);
        }
        const nextAt = finishedAt + nextIntervalSec * 1000;
        state.accounts[id] = {
            at: startedAt,
            ok: queryOk,
            error: queryError,
            name: accountNameOf(account),
            provider: String(account.provider ?? ''),
            nextAt,
            lane,
            failStreak
        };
        // 每号结果只留最近 ACCOUNTS_KEEP 条（按最近查询时刻裁掉最旧的）
        const ids = Object.keys(state.accounts);
        if (ids.length > ACCOUNTS_KEEP) {
            ids.sort((left, right) => (Number(state.accounts[left]?.at) || 0) - (Number(state.accounts[right]?.at) || 0));
            for (const oldId of ids.slice(0, ids.length - ACCOUNTS_KEEP)) {
                delete state.accounts[oldId];
            }
        }
        state.channels[groupKey] = {
            ...(state.channels[groupKey] ?? {}),
            family,
            lastAt: startedAt,
            finishedAt,
            lastOk: queryOk,
            lastError: queryError,
            lastQueryAccountId: id,
            lastQueryAccountName: accountNameOf(account),
            lastLane: lane
        };
        // 全局间隔：查询结束后抽一次并固定到到期，期间不重抽
        const gapSec = pickRangeValue(
            Array.isArray(current.gapRangeSec) && current.gapRangeSec.length >= 2
                ? current.gapRangeSec
                : DEFAULT_GAP_RANGE,
            random
        );
        gapUntil = finishedAt + gapSec * 1000;
        persist();
        lastTickAt = Date.now();
        lastError = '';
        let laneText = '默认轮转';
        if (lane === 'active') {
            laneText = '活跃号（接单触发）';
        }
        let nextText = `${Math.round(nextIntervalSec / 60)} 分钟后下一次`;
        if (lane === 'active' && queryOk) {
            nextText = `${Math.round(nextIntervalSec)} 秒后下一次`;
        }
        let resultText = '成功';
        if (!queryOk) {
            resultText = `失败：${queryError}（余额查询失败不影响对话选路，连续第 ${failStreak} 次失败进入退避）`;
        } else if (prevFailStreak > 0) {
            resultText = `成功（连续失败 ${prevFailStreak} 次后已恢复，回到正常档位）`;
        }
        // 日志带组键：egress 模式下同一个渠道会按出口拆成几行，只看渠道分不清是哪个出口
        logLine('balance-patrol', `已查${laneText} ${accountNameOf(account)}（${groupKey}）${resultText}，${nextText}`);
        return { queried: true, skipped: '' };
    }

    /** 全局 gap：两次查询之间至少隔上一次抽到的那一个值（查询后固定，到期前不重抽）。 */
    function gapRemainingMs() {
        return Math.max(0, gapUntil - Date.now());
    }

    /**
     * 一轮调度：挑到期最久、且不在渠道锁窗内的那一个号查掉。
     * 互斥不满足（网关自动查询还开着）则本轮暂停、记账，不发任何查询。
     *
     * @returns {Promise<{queried:number, skipped:string}>}
     */
    async function tick() {
        if (!enabled()) {
            clearPause();
            return { queried: 0, skipped: 'disabled' };
        }
        if (running) {
            return { queried: 0, skipped: 'running' };
        }
        running = true;
        try {
            // 账号清单走 30 秒缓存：互斥被重新打开最多晚 30 秒发现，期间不会发第二条
            const { accounts, error } = await readAccounts(false);
            if (error) {
                lastError = `读网关账号清单失败：${error}`;
                return { queried: 0, skipped: 'accounts' };
            }
            const enabledList = enabledAccounts(accounts);

            // 互斥校验：网关切到点自己查就把节拍打回「同秒批量」。
            // 先自动补写一次关掉（新号入库缺省就是开的、禁用号也会被网关照查），
            // 写入成功继续本轮；写不掉才暂停。
            const offenders = offendersOf(accounts);
            if (offenders.length > 0) {
                const closed = await autoCloseOffenders(offenders);
                if (!closed.ok) {
                    pauseFor(closed.remaining.length > 0 ? closed.remaining : offenders, closed.error);
                    return { queried: 0, skipped: 'gateway-auto-on' };
                }
            }
            clearPause();

            // 标了「不查余额」的分组不参与定时巡检
            const rows = buildSchedule(enabledList, true).filter(row => !row.skipped);
            // 取排期之后的时刻：新号 nextAt = 排期时的 now，先取 now 再排期会让
            // 刚排好的新号因几毫秒差判成「还没到期」，首拍偶尔查不到东西
            const now = Date.now();
            if (rows.length === 0) {
                lastTickAt = now;
                return { queried: 0, skipped: 'idle' };
            }
            // 到期最久的先查；同组被 20 秒锁挡住的整组跳过，看下一个组
            let due = null;
            let firstDue = false;
            for (const row of rows) {
                if (row.dueAt > now) {
                    break;
                }
                firstDue = true;
                if (channelLockUntil(row.groupKey) > now) {
                    continue;
                }
                due = row;
                break;
            }
            if (!due) {
                lastTickAt = now;
                return { queried: 0, skipped: firstDue ? 'channel-lock' : 'idle' };
            }
            if (gapRemainingMs() > 0) {
                lastTickAt = now;
                return { queried: 0, skipped: 'gap' };
            }
            const result = await queryAccount(due, settings());
            return { queried: result.queried ? 1 : 0, skipped: result.skipped };
        } finally {
            running = false;
        }
    }

    /**
     * 手动「立即巡检」：逐渠道各查一个号（该渠道 nextAt 最小的），串行，渠道之间按 gap 等待。
     * 只回有没有开始；实际查询在后台跑，页面轮询状态看结果。
     *
     * @returns {{started:boolean, reason?:string}}
     */
    function runNow() {
        if (!enabled()) {
            return { started: false, reason: 'disabled' };
        }
        if (running) {
            return { started: false, reason: 'running' };
        }
        manualRun = {
            active: true,
            total: 0,
            done: 0,
            current: '',
            stopped: '',
            startedAt: Date.now(),
            finishedAt: 0
        };
        void (async () => {
            if (running) {
                manualRun.active = false;
                return;
            }
            running = true;
            try {
                // 互斥判定用最新账号清单（手动是一次性动作，值得现拉）
                const { accounts, error } = await readAccounts(true);
                if (error) {
                    lastError = `读网关账号清单失败：${error}`;
                    manualRun.stopped = 'accounts';
                    return;
                }
                const enabledList = enabledAccounts(accounts);
                // 互斥判定同定时巡检：先自动关掉仍开着的号（含禁用号），写不掉才停
                const offenders = offendersOf(accounts);
                if (offenders.length > 0) {
                    const closed = await autoCloseOffenders(offenders);
                    if (!closed.ok) {
                        pauseFor(closed.remaining.length > 0 ? closed.remaining : offenders, closed.error);
                        manualRun.stopped = 'gateway-auto-on';
                        return;
                    }
                }
                clearPause();
                // 标了「不查余额」的分组不占「立即巡检」名额
                const rows = buildSchedule(enabledList, true).filter(row => !row.skipped);
                const byGroup = new Map();
                for (const row of rows) {
                    if (!byGroup.has(row.groupKey)) {
                        byGroup.set(row.groupKey, row);
                    }
                }
                manualRun.total = byGroup.size;
                for (const [groupKey, candidate] of byGroup) {
                    // 中途被关掉就不再打后续渠道
                    if (!enabled()) {
                        manualRun.stopped = 'disabled';
                        break;
                    }
                    const wait = gapRemainingMs();
                    if (wait > 0) {
                        await sleep(wait);
                    }
                    if (!enabled()) {
                        manualRun.stopped = 'disabled';
                        break;
                    }
                    manualRun.current = groupKey;
                    // 该组 nextAt 最小的号；组锁没释放也照走（queryAccount 会跳过）
                    await queryAccount(candidate, settings());
                    manualRun.done += 1;
                }
            } finally {
                manualRun.current = '';
                manualRun.active = false;
                manualRun.finishedAt = Date.now();
                running = false;
            }
        })();
        return { started: true };
    }

    /**
     * 对外：读网关自动查询现状（页面与启用校验用）。
     * 覆盖**全部账号**（含已禁用号）：网关心跳不看 enabled，禁用号开着照样会被查。
     *
     * @returns {Promise<{ok:boolean, error:string, total:number, autoOn:object[]}>}
     */
    async function gatewayAutoState() {
        const { accounts, error } = await readAccounts(true);
        const autoOn = offendersOf(accounts).map(account => ({
            id: String(account.id),
            name: accountNameOf(account),
            provider: String(account.provider ?? ''),
            enabled: account.enabled !== false,
            interval: Number(account.usageQuery?.interval) || 0
        }));
        return { ok: !error, error, total: accounts.filter(account => account && account.id).length, autoOn };
    }

    /**
     * 一键关闭网关自动查询：批量写 usageQuery.enabled=false，写后回读核对。
     * 覆盖**全部账号**（含已禁用号 —— 网关心跳不看 enabled）。
     * 只改 usageQuery 这一个字段（网关会保留该号已存的 retries / timeoutSeconds）。
     *
     * @returns {Promise<{ok:boolean, changed:number, remaining:object[], error:string}>}
     */
    async function disableGatewayAutoQuery() {
        try {
            const fresh = await readAccounts(true);
            if (fresh.error) {
                return { ok: false, changed: 0, remaining: [], error: fresh.error };
            }
            const targets = offendersOf(fresh.accounts);
            if (targets.length === 0) {
                return { ok: true, changed: 0, remaining: [], error: '' };
            }
            await client.setAccountsUsageQuery(targets.map(account => String(account.id)), { enabled: false });
            // 写后回读核对：全部关掉才算成功
            const after = await readAccounts(true);
            const remaining = after.error ? [] : offendersOf(after.accounts).map(account => ({
                id: String(account.id),
                name: accountNameOf(account),
                provider: String(account.provider ?? '')
            }));
            const ok = !after.error && remaining.length === 0;
            if (ok) {
                logLine('balance-patrol', `已关闭网关自动余额查询：${targets.length} 个账号`);
            } else {
                logLine('balance-patrol', `关闭网关自动余额查询未完成：${after.error || `仍有 ${remaining.length} 个号开着`}`);
            }
            return { ok, changed: targets.length, remaining, error: after.error };
        } catch (error) {
            const message = String(error?.message ?? error);
            logLine('balance-patrol', `关闭网关自动余额查询失败：${message}`);
            return { ok: false, changed: 0, remaining: [], error: message };
        }
    }

    /**
     * 页面状态快照：配置 + 每组节拍 + 每号进度 + 网关自动查询现状。
     * 读网关账号清单走 30 秒缓存，不额外打网关；新号首次排期会落一次盘（保证读数稳定）。
     *
     * 分组口径跟配置走：`family` 模式每组 = 一个渠道族；`egress` 模式 = 族 + 出口。
     * 每行都带 `groupKey` / `family` / `egress`，页面按组渲染卡片与筛选。
     */
    async function status() {
        const current = settings();
        const { accounts, error } = await readAccounts(false);
        const enabledList = enabledAccounts(accounts);
        const rows = buildSchedule(enabledList, true);
        const now = Date.now();
        const byGroup = new Map();
        for (const row of rows) {
            if (!byGroup.has(row.groupKey)) {
                byGroup.set(row.groupKey, []);
            }
            byGroup.get(row.groupKey).push(row);
        }

        const channels = [];
        /** 各渠道当前活跃号 id（账号表打「活跃号」标记用） */
        const activeIds = new Set();
        let nextAt = 0;
        for (const [groupKey, list] of byGroup) {
            const book = state.channels[groupKey] ?? {};
            const family = list[0].family;
            const egress = list[0].egress;
            const activeRow = list.find(row => row.isActive) ?? null;
            const activeBook = activeRow ? state.accounts[activeRow.id] ?? null : null;
            const defaultRows = list.filter(row => !row.isActive);
            const defaultNext = defaultRows.slice().sort((left, right) => left.nextAt - right.nextAt)[0] ?? null;
            const idleRange = list[0].idleRange;
            const activeRange = list[0].activeRange;
            if (activeRow) {
                activeIds.add(activeRow.id);
            }
            channels.push({
                /** 分组键：family 模式 = 族键；egress 模式 = `族键@出口键` */
                groupKey,
                family,
                /** 出口读数：{ key, label, source, host, port, error }（family 模式只是该组首号的出口，仅供展示） */
                egress,
                /** 这一组是不是按出口拆出来的（页面据此显示出口徽标） */
                byEgress: groupKey !== family,
                /** 配置里标了「不查余额」的分组：不排期、不查询（页面放进「不查余额的分组」区） */
                skipped: Boolean(list[0].skipped),
                skipReason: list[0].skipped ? String(list[0].skipReason ?? 'config') : '',
                accountCount: list.length,
                idleRange,
                activeRange,
                /** 活跃号：谁、有没有待刷新的请求、下次可查、上次结果（账号级） */
                activeAccountId: activeRow ? activeRow.id : '',
                activeAccountName: activeRow ? accountNameOf(activeRow.account) : '',
                activeInFlight: activeRow ? Number(channelActivityOf(family)?.inFlight) || 0 : 0,
                activeTrafficPending: Boolean(activeRow?.fresh),
                activeRefreshAt: activeRow?.fresh ? activeRow.dueAt : 0,
                activeNextAt: activeRow ? activeRow.nextAt : 0,
                activeLastAt: activeBook ? Number(activeBook.at) || 0 : 0,
                activeLastOk: activeBook && activeBook.ok !== null && activeBook.ok !== undefined
                    ? activeBook.ok === true
                    : null,
                activeLastError: activeBook ? String(activeBook.error ?? '') : '',
                activeFailStreak: failStreakOf(activeBook),
                /** 默认轮转：除活跃号外 nextAt 最小的那个号 */
                defaultCount: defaultRows.length,
                nextAccountId: defaultNext ? defaultNext.id : '',
                nextAccountName: defaultNext ? accountNameOf(defaultNext.account) : '',
                nextAt: defaultNext ? defaultNext.nextAt : 0,
                range: idleRange,
                cycleRangeSec: defaultRows.length > 0
                    ? [idleRange[0] * defaultRows.length, idleRange[1] * defaultRows.length]
                    : [0, 0],
                /** 本组最近一次查询（不分档） */
                lastAt: Number(book.lastAt) || 0,
                lastAccountId: String(book.lastQueryAccountId ?? ''),
                lastAccountName: String(book.lastQueryAccountName ?? ''),
                lastLane: String(book.lastLane ?? ''),
                lastOk: book.lastOk === undefined || book.lastOk === null ? null : book.lastOk === true,
                lastError: String(book.lastError ?? '')
            });
            // 全局「下一次」：所有号里最早的生效到期时刻（不查余额的分组不算）
            for (const row of list) {
                if (row.skipped) {
                    continue;
                }
                if (nextAt === 0 || row.dueAt < nextAt) {
                    nextAt = row.dueAt;
                }
            }
        }
        channels.sort((left, right) => left.groupKey.localeCompare(right.groupKey));

        const offenders = offendersOf(accounts);
        /** 其中已禁用的号（网关心跳照样查它们，页面单独提示） */
        const disabledOffenders = offenders.filter(account => account.enabled === false).length;
        const rowOfId = new Map(rows.map(row => [row.id, row]));
        const accountsRows = enabledList.map(account => {
            const id = String(account.id);
            const row = rowOfId.get(id) ?? null;
            const book = state.accounts[id] ?? null;
            const family = row ? row.family : familyKeyOf(String(account.provider ?? ''));
            const egress = row ? row.egress : egressOf(account);
            return {
                id,
                name: accountNameOf(account),
                provider: String(account.provider ?? ''),
                family,
                /** 所属分组键（与 channels[].groupKey 对应） */
                groupKey: row ? row.groupKey : groupKeyOf(family, account, groupModeOf(current)),
                /** 这一组是不是按出口拆出来的（账号表出口标签只在这时显示） */
                byEgress: groupModeOf(current) === 'egress',
                /** 出口读数：账号表与筛选按它展示 */
                egress,
                active: activeIds.has(id),
                /** 所属分组在配置里标了「不查余额」：不排期、不查询（历史结果保留） */
                skipped: Boolean(row?.skipped),
                skipReason: row?.skipped ? String(row.skipReason ?? 'config') : '',
                autoQueryOn: autoQueryOn(account) && !unsupportedUsageProviderSet.has(String(account.provider ?? '').trim()),
                lane: String(book?.lane ?? ''),
                nextAt: row ? row.nextAt : 0,
                dueAt: row ? row.dueAt : 0,
                lastAt: Number(book?.at) || 0,
                lastOk: book && book.ok !== null && book.ok !== undefined ? book.ok === true : null,
                lastError: String(book?.error ?? ''),
                failStreak: failStreakOf(book)
            };
        }).sort((left, right) => left.groupKey.localeCompare(right.groupKey) || left.name.localeCompare(right.name));

        return {
            config: current,
            /** 分组口径（'family' / 'egress'），页面用来切换文案与筛选 */
            groupBy: groupModeOf(current),
            enabled: current.enabled === true,
            running,
            paused,
            pauseReason,
            gatewayOk: !error,
            gatewayError: error,
            gatewayAutoOn: offenders.length,
            gatewayAutoOnDisabled: disabledOffenders,
            lastTickAt,
            lastError,
            nextAt,
            /** 手动「立即巡检」进度：active / total / done / current / stopped / startedAt / finishedAt */
            runProgress: { ...manualRun },
            backoffMinSec: BACKOFF_MIN_SEC,
            backoffMaxSec: BACKOFF_MAX_SEC,
            channels,
            accounts: accountsRows
        };
    }

    /** 启动定时器（仅在服务启动时调一次）。 */
    function start() {
        loadState();
        if (timer) {
            return;
        }
        timer = setInterval(() => {
            tick().catch(error => logLine('balance-patrol', `巡检 tick 出错：${error?.message ?? error}`));
        }, TICK_MS);
        timer.unref();
    }

    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    return {
        start,
        stop,
        tick,
        runNow,
        status,
        gatewayAutoState,
        disableGatewayAutoQuery
    };
}
