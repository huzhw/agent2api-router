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
 * - 两档区间：渠道有处理中请求、或近 activeWindowSec 秒内有请求 = 活跃，用 activeRangeSec；
 *   其余 = 空闲，用 idleRangeSec；`providerRanges[族键]` 可按渠道覆盖；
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
/** 进度文件 */
const STATE_FILE = path.join(DATA_DIR, 'balance-patrol.json');
/** 网关账号清单缓存：tick 与页面轮询共用，避免把网关打爆 */
const ACCOUNTS_CACHE_TTL_MS = 30 * 1000;
/** 进度文件里每号结果最多保留多少条（只留最近，防越写越大） */
const ACCOUNTS_KEEP = 500;

/** 缺省值：与 config.js 的 DEFAULTS.routing.balancePatrol 同值，防调用方没给全 */
const DEFAULT_ACTIVE_RANGE = [480, 720];
const DEFAULT_IDLE_RANGE = [1500, 2700];
const DEFAULT_GAP_RANGE = [5, 15];
const DEFAULT_ACTIVE_WINDOW_SEC = 300;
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
 * 渠道此刻是否活跃：有处理中请求，或最近 activeWindowSec 秒内有请求。
 *
 * @param {{inFlight?: number, lastServedAt?: number}} activity 渠道运行态（channelState.stateOf）
 * @param {number} now 当前时刻（毫秒）
 * @param {number} activeWindowSec 活跃窗口（秒）
 * @returns {boolean}
 */
export function isChannelActive(activity, now, activeWindowSec) {
    if (Number(activity?.inFlight) > 0) {
        return true;
    }
    const lastServedAt = Number(activity?.lastServedAt) || 0;
    return lastServedAt > 0 && now - lastServedAt <= activeWindowSec * 1000;
}

/**
 * 取某渠道生效的区间（渠道覆盖优先，否则全局档位）。
 *
 * @param {object} settings balancePatrol 配置
 * @param {string} familyKey 渠道族键
 * @param {boolean} active 是否活跃
 * @returns {[number, number]}
 */
export function effectiveRange(settings, familyKey, active) {
    const override = settings?.providerRanges?.[String(familyKey ?? '').toLowerCase()];
    if (active) {
        if (Array.isArray(override?.active) && override.active.length >= 2) {
            return override.active;
        }
        return Array.isArray(settings?.activeRangeSec) && settings.activeRangeSec.length >= 2
            ? settings.activeRangeSec
            : DEFAULT_ACTIVE_RANGE;
    }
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
 * @param {Function} [options.channelActivityOf] 渠道运行态（返回 { inFlight, lastServedAt }）
 * @param {Function} [options.logLine] 日志函数 (scope, message)
 * @param {() => number} [options.random] 随机源（测试注入）
 */
export function createBalancePatrol({
    config,
    client,
    familyKeyOf = (provider) => String(provider ?? ''),
    channelActivityOf = () => null,
    logLine = () => {},
    random = Math.random,
    /** 进度文件路径（测试注入临时路径用；缺省走 server/data/balance-patrol.json） */
    stateFile = STATE_FILE
}) {
    /** 进度：channels[族键] = { lastAccountId, nextAt, lastAt, lastOk, lastError }；accounts[id] = { at, ok, error, name, provider } */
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
     * 查一个渠道的下一个号并记账（调用方负责互斥校验与 gap 等待）。
     *
     * @param {string} family 渠道族键
     * @param {object[]} list 该渠道的启用账号（网关顺序）
     */
    async function queryFamily(family, list) {
        const current = settings();
        const queueIds = list.map(account => String(account.id));
        const lastAccountId = String(state.channels[family]?.lastAccountId ?? '');
        const nextId = nextAccountId(queueIds, lastAccountId);
        const account = nextId ? list.find(item => String(item.id) === nextId) : null;
        if (!account) {
            return { queried: false, skipped: 'empty' };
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

        // 下一次该渠道的到期时刻：看此刻活跃/空闲取区间，随机抽一个
        const activity = channelActivityOf(family);
        const active = isChannelActive(activity, finishedAt, Number(current.activeWindowSec) || DEFAULT_ACTIVE_WINDOW_SEC);
        const intervalSec = pickRangeValue(effectiveRange(current, family, active), random);
        const nextAt = finishedAt + intervalSec * 1000;
        // 全局间隔：查询结束后抽一次并固定到到期，期间不重抽
        const gapSec = pickRangeValue(
            Array.isArray(current.gapRangeSec) && current.gapRangeSec.length >= 2
                ? current.gapRangeSec
                : DEFAULT_GAP_RANGE,
            random
        );
        gapUntil = finishedAt + gapSec * 1000;

        state.channels[family] = {
            lastAccountId: String(account.id),
            lastAt: startedAt,
            lastOk: queryOk,
            lastError: queryError,
            nextAt
        };
        // 每号结果：只留最近 ACCOUNTS_KEEP 条（按写入顺序裁掉最旧的）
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
            // 按最近查询时刻排序后裁掉最旧的：Object.keys 是插入顺序，更新老键不会后移，
            // 不能按顺序砍（否则老号常驻、新号刚写入就被删）
            ids.sort((left, right) => (Number(accountsBook[left]?.at) || 0) - (Number(accountsBook[right]?.at) || 0));
            for (const id of ids.slice(0, ids.length - ACCOUNTS_KEEP)) {
                delete accountsBook[id];
            }
        }
        persist();
        lastTickAt = Date.now();
        lastError = '';
        logLine('balance-patrol', `已查 ${accountNameOf(account)}（${family}）${queryOk ? '成功' : `失败：${queryError}`}，该渠道 ${Math.round(intervalSec / 60)} 分钟后下一号`);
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
            // 找出到期渠道
            let due = null;
            for (const [family, list] of families) {
                const nextAt = Number(state.channels[family]?.nextAt) || 0;
                if (nextAt <= now) {
                    due = { family, list };
                    break;
                }
            }
            if (!due) {
                lastTickAt = now;
                return { queried: 0, skipped: 'idle' };
            }
            // 全局 gap 没等够就先跳过，下一 tick 再看
            if (gapRemainingMs() > 0) {
                lastTickAt = now;
                return { queried: 0, skipped: 'gap' };
            }
            const result = await queryFamily(due.family, due.list);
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
                    await queryFamily(family, list);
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
        const activeWindowSec = Number(current.activeWindowSec) || DEFAULT_ACTIVE_WINDOW_SEC;
        const channels = [];
        let nextAt = 0;
        for (const [family, list] of families) {
            const book = state.channels[family] ?? {};
            const queueIds = list.map(account => String(account.id));
            const nextId = nextAccountId(queueIds, String(book.lastAccountId ?? ''));
            const nextAccount = nextId ? list.find(account => String(account.id) === nextId) : null;
            const activity = channelActivityOf(family);
            const active = isChannelActive(activity, now, activeWindowSec);
            const range = effectiveRange(current, family, active);
            const lastId = String(book.lastAccountId ?? '');
            const lastAccount = lastId ? list.find(account => String(account.id) === lastId) : null;
            channels.push({
                family,
                accountCount: list.length,
                active,
                /** 活跃判定依据：在途请求数与最近服务时刻（页面解释「为什么算活跃」） */
                inFlight: Number(activity?.inFlight) || 0,
                lastServedAt: Number(activity?.lastServedAt) || 0,
                nextAccountId: nextId,
                nextAccountName: nextAccount ? accountNameOf(nextAccount) : '',
                nextAt: Number(book.nextAt) || 0,
                lastAt: Number(book.lastAt) || 0,
                lastAccountId: lastId,
                lastAccountName: lastAccount
                    ? accountNameOf(lastAccount)
                    : String(state.accounts[lastId]?.name ?? lastId),
                lastOk: book.lastOk === undefined ? null : book.lastOk === true,
                lastError: String(book.lastError ?? ''),
                range,
                /** 该渠道每号轮转周期 = 当前档位区间 × 号数（页面直接显示，别让人自己乘） */
                cycleRangeSec: [range[0] * list.length, range[1] * list.length]
            });
            const channelNext = Number(book.nextAt) || 0;
            if (channelNext > 0 && (nextAt === 0 || channelNext < nextAt)) {
                nextAt = channelNext;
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
