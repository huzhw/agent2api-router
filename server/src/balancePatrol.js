import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

/**
 * 余额巡检（Router 接管「什么时候查余额」）。
 *
 * ── 为什么 Router 要自己排余额查询 ────────────────────────────────
 * 网关自己的自动余额查询按账号 `usageQuery.interval` 到点就查，同一批添加的号
 * 会在同一秒一起到期（2026-12-15 21:42:36 六个 AutoClaw 号同秒刷新后被上游判
 * 违规封禁）。Router 关掉网关的自动查询，改由自己按「渠道」排节拍：
 *
 * - 节拍按渠道族（同家上游的插件条目归一族）：同一渠道内一次只查一个号（队首轮转），
 *   同渠道相邻两次查询之间的间隔从区间里随机抽；每号真实周期 = 间隔 × 该渠道号数；
 * - 两条互不相干的逻辑：
 *   ① 活跃号：每个渠道当前被选中的单活跃号（channelState.activeAccountId）。
 *      **不排定时**：只有该渠道真的接到请求（请求结束、lastServedAt 前进）才触发它本人的余额查询；
 *      没有请求就不查（空闲号不占轮转队列、也不空转）。同一号有最小防抖间隔，避免每单都打上游；
 *   ② 默认轮转：其它账号按渠道队列轮转（channelState 判族），区间用 idleRangeSec
 *      （providerRanges[族键].idle 可覆盖）；活跃号正在接单时不跑默认队列，空闲后才轮到其它号；
 * - 同一渠道（族）20 秒渠道锁：活跃号线与默认队列共用一把锁，任何两次查询至少隔 20 秒；
 * - 全局两次查询之间再抽一次 `gapRangeSec` 的随机等待，避免不同渠道撞在同一秒；
 * - 一次只发一个查询（串行），失败记一笔、该渠道按区间顺延，不重打。
 *
 * ── 互斥（网关自动查询必须关掉）────────────────────────────────
 * 巡检开跑前校验：网关账号里只要还有启用的号 `usageQuery` 没关（`enabled=true`，
 * 或整个 `usageQuery` 缺失 = 网关缺省 60 秒自动查），本轮直接暂停并记账 ——
 * 不自动替你写网关（避免和人在网关界面的操作互相打架）。启用时的硬校验在
 * index.js 的保存接口里做，这里只做运行期的二次校验。
 *
 * ── 边界 ──────────────────────────────────────────────────────
 * 只调网关现成的 HTTP 接口：读账号清单（GET /api/accounts）、单号查余额
 * （GET /api/accounts/usage?id=）、关自动查询（POST /api/accounts/batch 的 usageQuery 动作）。
 * 不写网关库、不改网关源码。手动查余额撞上 401 时网关内部仍会自动续期一次，
 * 这条链路绕不开（网关核心写死），但一次只查一个号、时刻错开，不再是同秒批量。
 *
 * 进度落 `server/data/balance-patrol.json`（每渠道下次时刻 / 上次结果、每号上次结果），
 * 重启续跑。
 */

/** 调度 tick：15 秒看一次有没有到期的渠道；每 tick 最多发一个查询（全局串行） */
export const TICK_MS = 15 * 1000;
/**
 * 渠道锁：同一渠道（族）内任意两次余额查询至少间隔 20 秒。
 * 即使手动「立即巡检」与定时 tick 前后脚撞上、或手动连点两次，也不允许 20 秒内换另一个号再查。
 */
export const CHANNEL_QUERY_LOCK_MS = 20 * 1000;
/** 进度文件 */
const STATE_FILE = path.join(DATA_DIR, 'balance-patrol.json');
/** 网关账号清单缓存：tick 与页面轮询共用，避免把网关打爆 */
const ACCOUNTS_CACHE_TTL_MS = 30 * 1000;
/** 进度文件里每号结果最多保留多少条（只留最近，防越写越大） */
const ACCOUNTS_KEEP = 500;

/** 缺省值：与 config.js 的 DEFAULTS.routing.balancePatrol 同值，防调用方没给全 */
/** 活跃号查询的最小防抖：它由请求触发，但同一个渠道 60 秒内最多因请求触发一次，避免每单都打上游 */
export const ACTIVE_REFRESH_MIN_GAP_MS = 60 * 1000;
/** 「渠道真的在用」的判定窗口：近 5 分钟内接过请求、或此刻有在途请求；只用于认定活跃，不是查询间隔 */
export const ACTIVE_WINDOW_MS = 5 * 60 * 1000;
/** 默认轮转队列（非活跃号）区间 = idleRangeSec */
const DEFAULT_IDLE_RANGE = [1500, 2700];
const DEFAULT_GAP_RANGE = [5, 15];
const DEFAULT_TIMEOUT_SEC = 60;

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
 * 取队列里的下一个号：从 lastAccountId 的下一个开始（轮转），找不到就从第一个开始。
 * 队列顺序保持调用方传入的账号顺序（网关顺序，稳定）。
 *
 * @param {string[]} queue 账号 id 列表
 * @param {string} lastAccountId 上次查的账号 id
 * @returns {string|null}
 */
export function nextAccountId(queue, lastAccountId) {
    if (!Array.isArray(queue) || queue.length === 0) {
        return null;
    }
    const index = queue.indexOf(lastAccountId);
    if (index < 0) {
        return queue[0];
    }
    return queue[(index + 1) % queue.length];
}

/**
 * 取某渠道默认轮转（非活跃号）的生效区间：渠道覆盖优先，否则全局 idleRangeSec。
 *
 * @param {object} settings balancePatrol 配置
 * @param {string} familyKey 渠道族键
 * @returns {[number, number]}
 */
export function effectiveRange(settings, familyKey) {
    const override = settings?.providerRanges?.[String(familyKey ?? '').toLowerCase()];
    if (Array.isArray(override?.idle) && override.idle.length >= 2) {
        return override.idle;
    }
    return Array.isArray(settings?.idleRangeSec) && settings.idleRangeSec.length >= 2
        ? settings.idleRangeSec
        : DEFAULT_IDLE_RANGE;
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
 * @param {object} options.client 网关客户端子集：accounts / accountUsage / setAccountsUsageQuery
 * @param {Function} [options.familyKeyOf] 渠道族判定（传给 shared/channelFamily.js）
 * @param {Function} [options.activeAccountOf] 渠道当前活跃号（返回 activeAccountId，没有返回空）
 * @param {Function} [options.channelActivityOf] 渠道运行态（返回 { inFlight, lastServedAt }，用于判断「有没有接到请求」）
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
     * 进度：channels[族键] = {
     *   nextAt（默认轮转下次到期）/ lastAccountId（默认队列指针）,
     *   activeCheckedServedAt（活跃号上次查询时渠道的 lastServedAt）、
     *   lastQueryAccountId / lastQueryAccountName / lastLane（最近一次查询）,
     *   lastAt / finishedAt（渠道锁）/ lastOk / lastError,
     *   activeLastAt / activeLastOk / activeLastError（活跃号线最近结果）,
     *   defaultLastAt / defaultLastOk / defaultLastError（默认轮转线最近结果）
     * }；accounts[id] = { at, ok, error, name, provider }
     */
    let state = { channels: {}, accounts: {} };
    let running = false;
    let timer = null;
    /** 网关账号清单缓存 */
    let accountsCache = { at: 0, accounts: [], error: '' };
    let cachePending = null;
    /** 上次暂停原因（日志去重：同一原因只打一次） */
    let lastPauseLog = '';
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

    /** 启动装载：渠道/账号进度原样续跑（过期的 nextAt 自然会在下一 tick 跑）。 */
    function loadState() {
        try {
            if (!fs.existsSync(stateFile)) {
                return;
            }
            const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            if (parsed && typeof parsed === 'object') {
                state = {
                    channels: parsed.channels && typeof parsed.channels === 'object' ? parsed.channels : {},
                    accounts: parsed.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {}
                };
            }
        } catch (error) {
            logLine('balance-patrol', `巡检进度读取失败（按空进度开始）：${error.message}`);
        }
    }

    /**
     * 读网关账号清单（30 秒缓存 + 并发合并）。
     * 读失败时保留上一次成功读数并记 error，不抛给调用方。
     *
     * @param {boolean} [force] 跳过缓存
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
                    accountsCache = {
                        at: Date.now(),
                        accounts: Array.isArray(result?.accounts) ? result.accounts : [],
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

    /** 互斥校验：仍开着网关自动查询的启用账号。 */
    function offendersOf(accounts) {
        return enabledAccounts(accounts).filter(account => autoQueryOn(account));
    }

    /** 按渠道族分组（组内保持网关账号顺序）。 */
    function groupFamilies(enabledList) {
        const families = new Map();
        for (const account of enabledList) {
            const family = familyKeyOf(String(account.provider ?? ''));
            if (!families.has(family)) {
                families.set(family, []);
            }
            families.get(family).push(account);
        }
        return families;
    }

    /** 互斥不满足：暂停并记账（同一原因日志只打一次）。 */
    function pauseFor(offenders) {
        paused = true;
        pauseReason = `网关自动查询还开着（${offenders.length} 个号）`;
        if (lastPauseLog !== pauseReason) {
            lastPauseLog = pauseReason;
            logLine('balance-patrol', `巡检暂停：${pauseReason} —— 先关闭网关自动查询`);
        }
        lastError = pauseReason;
        lastTickAt = Date.now();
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
     * 只用于认定活跃号；没在用的渠道没有活跃号，全部账号走默认轮转。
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
     * 查一个渠道的一个号并记账（调用方负责互斥校验与 gap 等待）。
     *
     * lane = 'active'：查该渠道当前活跃号（独立节拍，不占默认轮转队列）；
     * lane = 'default'：默认轮转队列里的下一个号（跳过当前活跃号）。
     *
     * @param {string} family 渠道族键
     * @param {object[]} list 该渠道的启用账号（网关顺序）
     * @param {'active'|'default'} [lane] 哪条逻辑
     */
    async function queryFamily(family, list, lane = 'default') {
        const current = settings();
        // 渠道锁：同一渠道 20 秒内只能查一个号（两条线共用）；未到锁释放时刻直接把该线到期推后
        const book = state.channels[family] ?? {};
        const lockFrom = Number(book.finishedAt) || Number(book.lastAt) || 0;
        const lockUntil = lockFrom > 0 ? lockFrom + CHANNEL_QUERY_LOCK_MS : 0;
        const now = Date.now();
        if (lockUntil > now) {
            // 渠道锁没释放：默认轮转把到期推后；活跃号保持「待刷新」，下一拍再试
            if (lane === 'default') {
                state.channels[family] = {
                    ...book,
                    nextAt: Math.max(Number(book.nextAt) || 0, lockUntil)
                };
            }
            lastTickAt = now;
            return { queried: false, skipped: 'channel-lock' };
        }
        const activeId = lane === 'active'
            ? activeAccountIdOf(family, list)
            : (channelInUse(family, now) ? activeAccountIdOf(family, list) : '');
        let account = null;
        if (lane === 'active') {
            account = activeId ? list.find(item => String(item.id) === activeId) : null;
            if (!account) {
                return { queried: false, skipped: 'no-active' };
            }
        } else {
            // 默认队列排除当前活跃号：活跃号由独立节拍负责，不在这里占轮转位
            const queue = list.filter(item => String(item.id) !== activeId);
            const queueIds = queue.map(item => String(item.id));
            const nextId = nextAccountId(queueIds, String(book.lastAccountId ?? ''));
            account = nextId ? queue.find(item => String(item.id) === nextId) : null;
            if (!account) {
                return { queried: false, skipped: 'empty' };
            }
        }
        const timeoutMs = (Number(current.timeoutSec) || DEFAULT_TIMEOUT_SEC) * 1000;
        let queryOk = true;
        let queryError = '';
        const startedAt = Date.now();
        try {
            const result = await client.accountUsage(String(account.id), timeoutMs);
            if (!result) {
                queryOk = false;
                queryError = '网关没返回查询结果';
            } else if (result.error) {
                queryOk = false;
                queryError = String(result.error);
            }
        } catch (error) {
            queryOk = false;
            queryError = String(error?.message ?? error);
        }
        const finishedAt = Date.now();

        // 活跃号由请求触发，不排定时；默认轮转按 idleRangeSec 抽取下一次到期
        const intervalSec = lane === 'default'
            ? pickRangeValue(effectiveRange(current, family), random)
            : 0;
        const nextAt = lane === 'default' ? finishedAt + intervalSec * 1000 : 0;
        // 全局间隔：查询结束后抽一次并固定到到期，期间不重抽
        const gapSec = pickRangeValue(
            Array.isArray(current.gapRangeSec) && current.gapRangeSec.length >= 2
                ? current.gapRangeSec
                : DEFAULT_GAP_RANGE,
            random
        );
        gapUntil = finishedAt + gapSec * 1000;

        const nextBook = {
            ...book,
            lastQueryAccountId: String(account.id),
            lastQueryAccountName: accountNameOf(account),
            lastLane: lane,
            lastAt: startedAt,
            finishedAt,
            lastOk: queryOk,
            lastError: queryError
        };
        if (lane === 'active') {
            // 记下这次查询时渠道的「已服务」水位：之后只有新请求才会再次触发
            nextBook.activeCheckedServedAt = finishedAt;
            nextBook.activeLastAt = startedAt;
            nextBook.activeLastOk = queryOk;
            nextBook.activeLastError = queryError;
        } else {
            // 只有默认轮转推进轮转指针；活跃号线查询不移动它
            nextBook.lastAccountId = String(account.id);
            nextBook.nextAt = nextAt;
            nextBook.defaultLastAt = startedAt;
            nextBook.defaultLastOk = queryOk;
            nextBook.defaultLastError = queryError;
        }
        state.channels[family] = nextBook;
        // 每号结果：只留最近 ACCOUNTS_KEEP 条（按最近查询时刻裁掉最旧的）
        const accountsBook = state.accounts;
        accountsBook[String(account.id)] = {
            at: startedAt,
            ok: queryOk,
            error: queryError,
            name: accountNameOf(account),
            provider: String(account.provider ?? '')
        };
        const ids = Object.keys(accountsBook);
        if (ids.length > ACCOUNTS_KEEP) {
            ids.sort((left, right) => (Number(accountsBook[left]?.at) || 0) - (Number(accountsBook[right]?.at) || 0));
            for (const id of ids.slice(0, ids.length - ACCOUNTS_KEEP)) {
                delete accountsBook[id];
            }
        }
        persist();
        lastTickAt = Date.now();
        lastError = '';
        const laneText = lane === 'active' ? '活跃号（接单触发）' : '默认轮转';
        logLine('balance-patrol', `已查${laneText} ${accountNameOf(account)}（${family}）${queryOk ? '成功' : `失败：${queryError}`}${lane === 'default' ? `，${Math.round(intervalSec / 60)} 分钟后下一次` : ''}`);
        return { queried: true, skipped: '' };
    }

    /** 全局 gap：两次查询之间至少隔上一次抽到的那一个值（查询后固定，到期前不重抽）。 */
    function gapRemainingMs() {
        return Math.max(0, gapUntil - Date.now());
    }

    /**
     * 一轮调度：取到期渠道，查队首的下一个号，更新下次时刻。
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
            // 互斥判定必须用最新账号清单：缓存最多 30 秒，刚被重新打开的自动查询会被漏判
            const { accounts, error } = await readAccounts(true);
            if (error) {
                lastError = `读网关账号清单失败：${error}`;
                return { queried: 0, skipped: 'accounts' };
            }
            const enabledList = enabledAccounts(accounts);

            // 互斥校验：网关自动查询必须全部关掉，否则本轮不动（不替人写网关）
            const offenders = offendersOf(enabledList);
            if (offenders.length > 0) {
                pauseFor(offenders);
                return { queried: 0, skipped: 'gateway-auto-on' };
            }
            clearPause();

            const families = groupFamilies(enabledList);
            const now = Date.now();
            // 活跃号由「渠道接到请求」触发（不是定时器）；有请求待刷新时本渠道不跑默认队列
            const candidates = [];
            for (const [family, list] of families) {
                const book = state.channels[family] ?? {};
                const activity = channelActivityOf(family);
                const servedAt = Number(activity?.lastServedAt) || 0;
                const inFlight = Number(activity?.inFlight) || 0;
                // 只有「真的在用」的渠道才算有活跃号：近 5 分钟接过请求，或此刻有在途请求
                const activeId = channelInUse(family, now) ? activeAccountIdOf(family, list) : '';
                const trafficPending = Boolean(activeId) && servedAt > (Number(book.activeCheckedServedAt) || 0);
                if (trafficPending) {
                    const lastActiveAt = Number(book.activeLastAt) || 0;
                    // 防抖窗内先不查（渠道正在用）；窗外的下一条查询就是活跃号本人
                    if (now - lastActiveAt >= ACTIVE_REFRESH_MIN_GAP_MS) {
                        candidates.push({ family, list, lane: 'active', dueAt: 0 });
                    }
                    continue;
                }
                // 有在途请求也算「正在用」，这一拍不查其它号
                if (inFlight > 0) {
                    continue;
                }
                const defaultQueue = list.filter(account => String(account.id) !== activeId);
                if (defaultQueue.length > 0) {
                    const defaultDueAt = Number(book.nextAt) || 0;
                    if (defaultDueAt <= now) {
                        candidates.push({ family, list, lane: 'default', dueAt: defaultDueAt });
                    }
                }
            }
            if (candidates.length === 0) {
                lastTickAt = now;
                return { queried: 0, skipped: 'idle' };
            }
            // 最早到期的先查；同渠道两条线同时到期时先查活跃号
            candidates.sort((left, right) => (left.dueAt - right.dueAt)
                || left.family.localeCompare(right.family)
                || (left.lane === right.lane ? 0 : (left.lane === 'active' ? -1 : 1)));
            const due = candidates[0];
            // 全局 gap 没等够就先跳过，下一 tick 再看
            if (gapRemainingMs() > 0) {
                lastTickAt = now;
                return { queried: 0, skipped: 'gap' };
            }
            const result = await queryFamily(due.family, due.list, due.lane);
            return { queried: result.queried ? 1 : 0, skipped: result.skipped };
        } finally {
            running = false;
        }
    }

    /**
     * 手动「立即巡检」：逐渠道各查一个号（串行，渠道之间按 gap 等待）。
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
                // 互斥判定用最新账号清单（缓存最多 30 秒，可能漏掉刚被重开的自动查询）
                const { accounts, error } = await readAccounts(true);
                if (error) {
                    lastError = `读网关账号清单失败：${error}`;
                    manualRun.stopped = 'accounts';
                    return;
                }
                const enabledList = enabledAccounts(accounts);
                const offenders = offendersOf(enabledList);
                if (offenders.length > 0) {
                    pauseFor(offenders);
                    manualRun.stopped = 'gateway-auto-on';
                    return;
                }
                clearPause();
                const families = groupFamilies(enabledList);
                manualRun.total = families.size;
                for (const [family, list] of families) {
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
                    manualRun.current = family;
                    // 手动巡检每个渠道查一个号：有活跃号就查活跃号，没有就查默认队列下一个
                    const lane = activeAccountIdOf(family, list) ? 'active' : 'default';
                    await queryFamily(family, list, lane);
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
     *
     * @returns {Promise<{ok:boolean, error:string, total:number, autoOn:object[]}>}
     */
    async function gatewayAutoState() {
        const { accounts, error } = await readAccounts(true);
        const enabledList = enabledAccounts(accounts);
        const autoOn = enabledList.filter(account => autoQueryOn(account)).map(account => ({
            id: String(account.id),
            name: accountNameOf(account),
            provider: String(account.provider ?? ''),
            interval: Number(account.usageQuery?.interval) || 0
        }));
        return { ok: !error, error, total: enabledList.length, autoOn };
    }

    /**
     * 一键关闭网关自动查询：批量写 usageQuery.enabled=false，写后回读核对。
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
     * 页面状态快照：配置 + 每渠道进度 + 每号进度 + 网关自动查询现状。
     * 读网关账号清单走 30 秒缓存，不额外打网关。
     */
    async function status() {
        const current = settings();
        const { accounts, error } = await readAccounts(false);
        const enabledList = enabledAccounts(accounts);
        const families = groupFamilies(enabledList);
        const now = Date.now();
        const channels = [];
        /** 各渠道当前活跃号 id（账号表打「活跃号」标记用） */
        const activeIds = new Set();
        let nextAt = 0;
        for (const [family, list] of families) {
            const book = state.channels[family] ?? {};
            const activity = channelActivityOf(family);
            const servedAt = Number(activity?.lastServedAt) || 0;
            const inFlight = Number(activity?.inFlight) || 0;
            // 只有「真的在用」的渠道才算有活跃号：近 5 分钟接过请求，或此刻有在途请求
            const activeId = channelInUse(family, now) ? activeAccountIdOf(family, list) : '';
            if (activeId) {
                activeIds.add(activeId);
            }
            const activeAccount = activeId ? list.find(account => String(account.id) === activeId) : null;
            // 默认轮转队列：排除当前活跃号（空闲渠道没有活跃号，全部号都参与轮转）
            const defaultQueue = list.filter(account => String(account.id) !== activeId);
            const defaultIds = defaultQueue.map(account => String(account.id));
            const nextId = nextAccountId(defaultIds, String(book.lastAccountId ?? ''));
            const nextAccount = nextId ? defaultQueue.find(account => String(account.id) === nextId) : null;
            const defaultRange = effectiveRange(current, family);
            // 活跃号由请求触发：看渠道「已服务」水位有没有超过上次查询时的水位
            const activeCheckedServedAt = Number(book.activeCheckedServedAt) || 0;
            const activeTrafficPending = Boolean(activeAccount) && servedAt > activeCheckedServedAt;
            const activeRefreshAt = activeTrafficPending
                ? Math.max(now, (Number(book.activeLastAt) || 0) + ACTIVE_REFRESH_MIN_GAP_MS)
                : 0;
            // 最近一次查询（可能是活跃号线或默认轮转线）
            const lastId = String(book.lastQueryAccountId ?? book.lastAccountId ?? '');
            const lastAccount = lastId ? list.find(account => String(account.id) === lastId) : null;
            const lastAccountName = String(book.lastQueryAccountName ?? '')
                || (lastAccount ? accountNameOf(lastAccount) : String(state.accounts[lastId]?.name ?? lastId));
            const defaultNextAt = defaultQueue.length > 0 ? (Number(book.nextAt) || 0) : 0;
            channels.push({
                family,
                accountCount: list.length,
                /** 活跃号：谁、有没有待刷新的请求、上次查询结果 */
                activeAccountId: activeId,
                activeAccountName: activeAccount ? accountNameOf(activeAccount) : '',
                activeInFlight: Number(activity?.inFlight) || 0,
                activeTrafficPending,
                activeRefreshAt,
                activeLastAt: Number(book.activeLastAt) || 0,
                activeLastOk: book.activeLastOk === undefined ? null : book.activeLastOk === true,
                activeLastError: String(book.activeLastError ?? ''),
                /** 默认轮转队列（排除活跃号）：下一个轮到谁、下次到期、每号周期 */
                defaultCount: defaultQueue.length,
                nextAccountId: nextId,
                nextAccountName: nextAccount ? accountNameOf(nextAccount) : '',
                nextAt: defaultNextAt,
                /** 默认轮转线自己的最近一次结果（与活跃号线分开，页面上各显示各的） */
                defaultLastAt: Number(book.defaultLastAt) || 0,
                defaultLastOk: book.defaultLastOk === undefined ? null : book.defaultLastOk === true,
                defaultLastError: String(book.defaultLastError ?? ''),
                range: defaultRange,
                cycleRangeSec: defaultQueue.length > 0
                    ? [defaultRange[0] * defaultQueue.length, defaultRange[1] * defaultQueue.length]
                    : [0, 0],
                lastAt: Number(book.lastAt) || 0,
                lastAccountId: lastId,
                lastAccountName,
                lastLane: String(book.lastLane ?? ''),
                lastOk: book.lastOk === undefined ? null : book.lastOk === true,
                lastError: String(book.lastError ?? '')
            });
            // 全局「下一次」：活跃号有请求待刷新就按防抖后的时刻；否则看默认轮转；在途请求表示马上会触发
            let upcoming = null;
            if (activeTrafficPending) {
                upcoming = activeRefreshAt || now;
            } else if (Number(activity?.inFlight) > 0) {
                upcoming = now;
            } else if (defaultQueue.length > 0) {
                upcoming = defaultNextAt || now;
            }
            if (upcoming !== null && (nextAt === 0 || upcoming < nextAt)) {
                nextAt = upcoming;
            }
        }
        channels.sort((a, b) => a.family.localeCompare(b.family));

        const offenders = offendersOf(enabledList);
        const accountsRows = enabledList.map(account => {
            const book = state.accounts[String(account.id)] ?? null;
            return {
                id: String(account.id),
                name: accountNameOf(account),
                provider: String(account.provider ?? ''),
                family: familyKeyOf(String(account.provider ?? '')),
                active: activeIds.has(String(account.id)),
                autoQueryOn: autoQueryOn(account),
                lastAt: Number(book?.at) || 0,
                lastOk: book?.ok === undefined ? null : book.ok === true,
                lastError: String(book?.error ?? '')
            };
        }).sort((a, b) => a.family.localeCompare(b.family) || a.name.localeCompare(b.name));

        return {
            config: current,
            enabled: current.enabled === true,
            running,
            paused,
            pauseReason,
            gatewayOk: !error,
            gatewayError: error,
            gatewayAutoOn: offenders.length,
            lastTickAt,
            lastError,
            nextAt,
            /** 手动「立即巡检」进度：active / total / done / current / stopped / startedAt / finishedAt */
            runProgress: { ...manualRun },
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
