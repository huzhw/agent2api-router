import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DEFAULTS } from './config.js';

/**
 * 余额区间限制（迟滞开关）：把「积分攒到上限才放量、一直用到下限再停下攒分」
 * 做成 Router 侧的可持久状态，并把手数的门槛同步到网关的余额跳过限制器。
 *
 * ── 为什么要有它 ────────────────────────────────────────────────
 * 网关原来的余额跳过是「剩余 ≤ 阈值就跳过」的无状态判定：要么阈值定高、
 * 号刚攒一点就被继续派单很快又掉回去，要么定低、每天只能跑固定一点点。
 * 对「每天领一点、积分可累计」的渠道，更好的用法是迟滞：
 * - 攒分阶段（未放量）：余额没到上限 ceil 之前不选这个号，让它安心攒；
 * - 放量阶段（已放量）：一旦读数 ≥ ceil 就打上标记，之后一直可用，
 *   直到余额回落到下限 floor 才取消标记、重新攒分；
 * - 标记按账号持久化（server/data/balance-range.json），**不跨天清零**：
 *   同一天快用完时打上的标记跨天后继续有效，直到真的掉到 floor 以下。
 *
 * ── 两层配合 ───────────────────────────────────────────────────
 * ① Router 选路层（evaluate）：每次账号快照重建时按配置窗口读数评估迟滞状态，
 *    未放量的号给 blocked=true（registry 把它记成 limited / balanceRange），
 *    放量后只要高于 floor 就照常参与选路 —— 请求尽量留在同一个号上，缓存命中更高；
 * ② 网关层（calibrate）：把网关账号 limiterGroups 里「余额跳过」条件组的阈值
 *    校准成 floor，并顺手修正插件升级后过期的 sourceId（如 window:script-0 →
 *    window:script:Credits）。写法仍是整组带回、只改该组阈值与 sourceId，
 *    写后回读核对；逐号串行、不写网关库、不碰其它条件组。
 *    网关阈值只作兜底：Router 自己先按 floor 停选，网关在 ≤ floor 时也会跳过。
 *
 * ── 配置（routing.balanceRange）────────────────────────────────
 * - enabled：总开关，默认关；
 * - floor / ceil：新加渠道时的默认上下限；
 * - providers：{ <渠道族键>: { floor, ceil, window } }，只有列在这里的渠道参与。
 *   window = 额度窗口名（如 Credits），空串 = 自动取第一个非 aside、非百分比、
 *   不是 24 小时内重置的窗口。api 侧另给 providers 列表供页面加渠道。
 *
 * 只读网关快照读数（registry 的 usage）；读不到读数时不拦（没有证据不罚号）。
 */

/** 校准节拍：5 分钟看一次网关阈值有没有被人改回去或 sourceId 过期 */
export const TICK_MS = 5 * 60 * 1000;
/** 逐号写入间隔（毫秒） */
const WRITE_GAP_MS = 60;
/** 配置上限：渠道数 / 阈值上限 */
const MAX_PROVIDERS = 200;
const MAX_THRESHOLD = 10000000;
/** 单条渠道备注长度上限（页面备注列用） */
const MAX_NOTE_LENGTH = 200;
/** 状态文件最多留多少条最近校准结果 */
const MAX_ITEMS = 100;
/** 普通读数变化落盘的最小间隔（毫秒）：状态翻转时立刻落盘，其余节流 */
const SAVE_MIN_INTERVAL_MS = 10000;
/** 自动挑窗口时视为「短周期」的窗口时长上限（24 小时） */
const SHORT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 进度与迟滞标记文件（按账号 id 记，重启恢复） */
const STATE_FILE = path.join(DATA_DIR, 'balance-range.json');

/** 配置默认值（唯一真源在 config.js 的 DEFAULTS.routing.balanceRange）。 */
export const BALANCE_RANGE_DEFAULTS = DEFAULTS.routing.balanceRange;

/** 延时：逐号写入之间的间隔。 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** 数值归一：非有限 / 越界返回 null。 */
function cleanNumber(value, low, high, integer = false) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return null;
    }
    if (number < low || number > high) {
        return null;
    }
    if (integer) {
        return Math.round(number);
    }
    return Math.round(number * 100) / 100;
}

/**
 * 校验 / 归一化区间限制配置。
 *
 * 形状：{ enabled, floor, ceil, providers: { <渠道族键>: { floor, ceil, window } } }
 * - floor / ceil 不合法或先后颠倒时回落默认值；单条渠道的区间无效（ceil <= floor）
 *   直接丢弃，不偷偷改成别的数；
 * - window 为空串 = 自动挑窗口。
 */
export function normalizeBalanceRange(input) {
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const defaults = BALANCE_RANGE_DEFAULTS;
    const enabled = source.enabled === true;
    let floor = cleanNumber(source.floor, 0, MAX_THRESHOLD);
    let ceil = cleanNumber(source.ceil, 0, MAX_THRESHOLD);
    if (floor === null) {
        floor = defaults.floor;
    }
    if (ceil === null) {
        ceil = defaults.ceil;
    }
    if (ceil <= floor) {
        floor = defaults.floor;
        ceil = defaults.ceil;
    }
    const providers = {};
    const rawProviders = source.providers && typeof source.providers === 'object' && !Array.isArray(source.providers)
        ? source.providers
        : {};
    let count = 0;
    for (const [rawKey, rawRule] of Object.entries(rawProviders)) {
        if (count >= MAX_PROVIDERS) {
            break;
        }
        const provider = String(rawKey ?? '').trim();
        if (!provider || provider.length > 128) {
            continue;
        }
        if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
            continue;
        }
        const ruleFloorRaw = cleanNumber(rawRule.floor, 0, MAX_THRESHOLD);
        const ruleCeilRaw = cleanNumber(rawRule.ceil, 0, MAX_THRESHOLD);
        const ruleFloor = ruleFloorRaw === null ? floor : ruleFloorRaw;
        const ruleCeil = ruleCeilRaw === null ? ceil : ruleCeilRaw;
        if (ruleCeil <= ruleFloor) {
            continue;
        }
        let window = '';
        if (typeof rawRule.window === 'string') {
            window = rawRule.window.trim().slice(0, 64);
        }
        let note = '';
        if (typeof rawRule.note === 'string') {
            note = rawRule.note.trim().slice(0, MAX_NOTE_LENGTH);
        }
        providers[provider] = { floor: ruleFloor, ceil: ruleCeil, window, note };
        count += 1;
    }
    return { enabled, floor, ceil, providers };
}

/**
 * windows 里挑不到时回退读 quotaSources：trae / AutoClaw 这类渠道的额度读数
 * 只挂在 quotaSources 上（如「积分池」「账号主额度」），没有 windows。
 * 自动模式取第一条有数值的绝对额度（跳过百分比与无限额度），不累加多个来源。
 *
 * @param {object} usage registry 归一后的 usage 视图
 * @param {string} windowName 配置的窗口名（匹配 label 或 id，空串 = 第一条）
 * @returns {{remaining:number, window:string, unit:string}|null}
 */
function pickQuotaSourceReading(usage, windowName = '') {
    const sources = Array.isArray(usage.quotaSources) ? usage.quotaSources : [];
    const want = String(windowName ?? '').trim().toLowerCase();
    for (const source of sources) {
        if (!source || typeof source !== 'object' || source.unlimited === true) {
            continue;
        }
        const remaining = Number(source.remaining);
        if (!Number.isFinite(remaining)) {
            continue;
        }
        const label = String(source.label ?? '').trim().toLowerCase();
        const id = String(source.id ?? '').trim().toLowerCase();
        if (want && label !== want && id !== want) {
            continue;
        }
        const unit = String(source.unit ?? '').trim();
        if (!want && unit === '%') {
            continue;
        }
        let window = String(source.label ?? '').trim();
        if (!window) {
            window = String(source.id ?? '').trim();
        }
        return { remaining, window, unit };
    }
    return null;
}

/**
 * 从余额快照视图里挑出区间限制要看的窗口读数。
 *
 * 优先读 windows（按窗口名或自动挑非 aside / 非百分比 / 非 24 小时内重置的上限窗口）；
 * windows 里没有可用的，再回退读 quotaSources（trae / AutoClaw 只有这一份读数）。
 *
 * @param {object} usage registry 归一后的 usage 视图
 * @param {string} windowName 配置的窗口名（空串 = 自动挑）
 * @param {number} now 当前时刻（毫秒，自动挑窗口判短周期用）
 * @returns {{remaining:number, window:string, unit:string}|null}
 */
export function pickRangeReading(usage, windowName = '', now = Date.now()) {
    if (!usage || usage.error) {
        return null;
    }
    if (usage.unlimited === true) {
        return null;
    }
    const windows = Array.isArray(usage.windows) ? usage.windows : [];
    const want = String(windowName ?? '').trim().toLowerCase();
    if (want) {
        for (const row of windows) {
            if (!row || row.unlimited === true) {
                continue;
            }
            const win = String(row.window ?? '').trim().toLowerCase();
            const label = String(row.label ?? '').trim().toLowerCase();
            if (win !== want && label !== want) {
                continue;
            }
            const remaining = Number(row.remaining);
            if (!Number.isFinite(remaining)) {
                continue;
            }
            let window = String(row.window ?? '').trim();
            if (!window) {
                window = String(row.label ?? '').trim();
            }
            return { remaining, window, unit: String(row.unit ?? '') };
        }
        return pickQuotaSourceReading(usage, want);
    }
    for (const row of windows) {
        if (!row || row.aside === true || row.unlimited === true) {
            continue;
        }
        const unit = String(row.unit ?? '').trim();
        if (unit === '%') {
            continue;
        }
        const remaining = Number(row.remaining);
        if (!Number.isFinite(remaining)) {
            continue;
        }
        const resetsAt = Number(row.resetsAt);
        if (Number.isFinite(resetsAt) && resetsAt > now && resetsAt - now <= SHORT_WINDOW_MS) {
            continue;
        }
        let window = String(row.window ?? '').trim();
        if (!window) {
            window = String(row.label ?? '').trim();
        }
        return { remaining, window, unit };
    }
    return pickQuotaSourceReading(usage, '');
}

/**
 * 迟滞状态机（纯函数）：
 * - 未放量 + 读数 ≥ ceil → 放量（打上标记）；
 * - 已放量 + 读数 ≤ floor → 取消放量（重新攒分）；
 * - 其余保持原状态。
 *
 * @returns {{armed:boolean, changed:boolean, event:string}}
 */
export function nextRangeState(prevArmed, remaining, floor, ceil) {
    const armed = prevArmed === true;
    if (!armed && remaining >= ceil) {
        return { armed: true, changed: true, event: 'arm' };
    }
    if (armed && remaining <= floor) {
        return { armed: false, changed: true, event: 'disarm' };
    }
    return { armed, changed: false, event: '' };
}

/** 判断一个条件是不是「余额下限跳过」：metric=remaining、lt/lte、不限定模型。 */
export function isBalanceRemainingCondition(condition) {
    if (!condition || typeof condition !== 'object') {
        return false;
    }
    if (String(condition.metric ?? '') !== 'remaining') {
        return false;
    }
    const comparison = String(condition.comparison ?? '');
    if (comparison !== 'lt' && comparison !== 'lte') {
        return false;
    }
    const models = Array.isArray(condition.models) ? condition.models : [];
    return models.length === 0;
}

/**
 * 在一组 limiterGroups 里找「余额跳过」条件组。
 *
 * 只认单条件组（多条件组的 AND/OR 语义混着改会把整组误算）；配了窗口名时
 * 必须命中来源标签或 sourceId 后缀，避免改错成 Token / 其它窗口的规则。
 *
 * @param {Array} groups 网关账号原样的 limiterGroups
 * @param {string} windowName 配置的窗口名（空串 = 取第一个余额跳过组）
 * @returns {{groupIndex:number, conditionIndex:number}|null}
 */
export function findBalanceSkipGroup(groups, windowName = '') {
    if (!Array.isArray(groups)) {
        return null;
    }
    const want = String(windowName ?? '').trim().toLowerCase();
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
        const group = groups[groupIndex];
        if (!group || typeof group !== 'object') {
            continue;
        }
        if (String(group.action ?? '') !== 'skip') {
            continue;
        }
        const conditions = Array.isArray(group.conditions) ? group.conditions : [];
        if (conditions.length !== 1) {
            continue;
        }
        const condition = conditions[0];
        if (!isBalanceRemainingCondition(condition)) {
            continue;
        }
        if (!want) {
            return { groupIndex, conditionIndex: 0 };
        }
        const label = String(condition.source?.label ?? '').trim().toLowerCase();
        const sourceId = String(condition.sourceId ?? '').trim().toLowerCase();
        if (label === want) {
            return { groupIndex, conditionIndex: 0 };
        }
        if (sourceId === want || sourceId.endsWith(`:${want}`)) {
            return { groupIndex, conditionIndex: 0 };
        }
    }
    return null;
}

/**
 * 按当前额度快照的 quotaSources 找出条件下标（如 Credits）此刻对应的来源 id。
 * 只按标签精确匹配；找不到返回空串（不猜、不改 sourceId）。
 */
export function expectedSourceIdOf(usage, condition, windowName = '') {
    const sources = Array.isArray(usage?.quotaSources) ? usage.quotaSources : [];
    if (sources.length === 0) {
        return '';
    }
    const label = String(condition?.source?.label ?? windowName ?? '').trim().toLowerCase();
    if (!label) {
        return '';
    }
    for (const source of sources) {
        if (!source || typeof source !== 'object') {
            continue;
        }
        const sourceLabel = String(source.label ?? '').trim().toLowerCase();
        if (sourceLabel !== label) {
            continue;
        }
        const id = String(source.id ?? '').trim();
        if (id) {
            return id;
        }
    }
    return '';
}

/** 深拷贝条件组：写网关前只动副本，失败不影响原对象。 */
export function cloneGroups(groups) {
    return JSON.parse(JSON.stringify(Array.isArray(groups) ? groups : []));
}

/** 空的状态文件形状。 */
function emptyState() {
    return {
        updatedAt: 0,
        accounts: {},
        gateway: { lastAt: 0, lastOk: null, lastDetail: '', items: [] }
    };
}

/** 归一化状态文件里的单号条目（坏字段丢弃，按默认值补齐）。 */
function normalizeAccountEntry(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const armed = raw.armed === true;
    return {
        armed,
        armedAt: Number(raw.armedAt) || 0,
        disarmedAt: Number(raw.disarmedAt) || 0,
        floor: Number.isFinite(Number(raw.floor)) ? Number(raw.floor) : 0,
        ceil: Number.isFinite(Number(raw.ceil)) ? Number(raw.ceil) : 0,
        window: typeof raw.window === 'string' ? raw.window : '',
        lastRemaining: raw.lastRemaining === null || raw.lastRemaining === undefined
            ? null
            : (Number.isFinite(Number(raw.lastRemaining)) ? Number(raw.lastRemaining) : null),
        lastAt: Number(raw.lastAt) || 0,
        lastUnit: typeof raw.lastUnit === 'string' ? raw.lastUnit : '',
        gateway: raw.gateway && typeof raw.gateway === 'object' && !Array.isArray(raw.gateway)
            ? { ...raw.gateway }
            : null
    };
}

/**
 * 创建余额区间限制模块。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（现读 routing.balanceRange）
 * @param {object} options.client 网关客户端（accounts / usageSnapshot / updateAccountLimiterGroups）
 * @param {Function} [options.logLine] 日志
 * @param {string} [options.stateFile] 状态文件（测试注入）
 * @param {Function} [options.familyKeyOf] 渠道 id → 族键
 */
export function createBalanceRange({ config, client, logLine = () => {}, stateFile = STATE_FILE, familyKeyOf = null }) {
    let running = false;
    let timer = null;
    let bootTimer = null;
    let lastSaveAt = 0;
    let state = loadState();

    /** 渠道 id → 族键（配置与读数归属都按族算）。 */
    function fam(provider) {
        const id = String(provider ?? '');
        if (typeof familyKeyOf !== 'function') {
            return id;
        }
        return familyKeyOf(id) || id;
    }

    /** 读状态文件；坏文件按空处理（不因为一个坏文件把功能停掉）。 */
    function loadState() {
        try {
            const text = fs.readFileSync(stateFile, 'utf8');
            const parsed = JSON.parse(text);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return emptyState();
            }
            const accounts = {};
            if (parsed.accounts && typeof parsed.accounts === 'object' && !Array.isArray(parsed.accounts)) {
                for (const [id, raw] of Object.entries(parsed.accounts)) {
                    const entry = normalizeAccountEntry(raw);
                    if (id && entry) {
                        accounts[id] = entry;
                    }
                }
            }
            const gatewayRaw = parsed.gateway && typeof parsed.gateway === 'object' && !Array.isArray(parsed.gateway)
                ? parsed.gateway
                : {};
            return {
                updatedAt: Number(parsed.updatedAt) || 0,
                accounts,
                gateway: {
                    lastAt: Number(gatewayRaw.lastAt) || 0,
                    lastOk: gatewayRaw.lastOk === true ? true : (gatewayRaw.lastOk === false ? false : null),
                    lastDetail: typeof gatewayRaw.lastDetail === 'string' ? gatewayRaw.lastDetail : '',
                    items: Array.isArray(gatewayRaw.items) ? gatewayRaw.items.slice(-MAX_ITEMS) : []
                }
            };
        } catch {
            return emptyState();
        }
    }

    /** 写状态文件：先写临时文件再改名，避免进程中途挂掉留下半截 JSON。 */
    function saveState() {
        try {
            state.updatedAt = Date.now();
            const tmp = `${stateFile}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
            fs.renameSync(tmp, stateFile);
            lastSaveAt = Date.now();
        } catch (error) {
            logLine('range', `区间限制状态写入失败：${error.message}`);
        }
    }

    /** 读配置（每次现读，页面保存后立即生效）。 */
    function settings() {
        return normalizeBalanceRange(config.routing?.balanceRange);
    }

    /** 配置按族归并：族键 → { floor, ceil, window }（同族多条时第一条赢）。 */
    function rulesByFamily(conf) {
        const map = new Map();
        for (const [provider, rule] of Object.entries(conf?.providers ?? {})) {
            const key = fam(provider);
            if (!map.has(key)) {
                map.set(key, rule);
            }
        }
        return map;
    }

    /**
     * 估算一个账号此刻的区间判定（纯读，幂等副作用只落状态文件）。
     * 供 registry 的 withQuotaSignals 调用；未配置 / 关了 / 读不到读数时返回 null。
     *
     * @param {object} account registry 账号对象（含 id / provider）
     * @param {object|null} usage 余额快照视图
     * @param {number} [now]
     * @returns {object|null}
     */
    function evaluate(account, usage, now = Date.now()) {
        const id = String(account?.id ?? '');
        const provider = String(account?.provider ?? '');
        if (!id || !provider) {
            return null;
        }
        const conf = settings();
        if (!conf.enabled) {
            return null;
        }
        const rules = rulesByFamily(conf);
        const famKey = fam(provider);
        const rule = rules.get(famKey);
        if (!rule) {
            return null;
        }
        const reading = pickRangeReading(usage, rule.window, now);
        if (!reading) {
            return null;
        }
        let entry = state.accounts[id];
        if (!entry) {
            entry = normalizeAccountEntry({ armed: false, floor: rule.floor, ceil: rule.ceil, window: rule.window });
            state.accounts[id] = entry;
        }
        const transition = nextRangeState(entry.armed === true, reading.remaining, rule.floor, rule.ceil);
        let changed = false;
        let fieldsChanged = false;
        if (transition.changed) {
            entry.armed = transition.armed;
            if (transition.armed) {
                entry.armedAt = now;
            } else {
                entry.disarmedAt = now;
            }
            changed = true;
            fieldsChanged = true;
            logLine('range', `区间限制${transition.armed ? '放量' : '停选'}：${provider} ${account.name ?? id} 余额 ${reading.remaining}（区间 ${rule.floor}–${rule.ceil}）`);
        }
        if (entry.floor !== rule.floor || entry.ceil !== rule.ceil || entry.window !== rule.window) {
            entry.floor = rule.floor;
            entry.ceil = rule.ceil;
            entry.window = rule.window;
            fieldsChanged = true;
        }
        if (entry.lastRemaining !== reading.remaining) {
            entry.lastRemaining = reading.remaining;
            fieldsChanged = true;
        }
        if (entry.lastUnit !== reading.unit) {
            entry.lastUnit = reading.unit;
            fieldsChanged = true;
        }
        entry.lastAt = now;
        if (changed) {
            // 状态翻转必须立刻落盘：重启后不能把「已放量」误判回攒分
            saveState();
        } else if (fieldsChanged && now - lastSaveAt >= SAVE_MIN_INTERVAL_MS) {
            saveState();
        }
        return {
            enabled: true,
            provider: famKey,
            window: reading.window,
            remaining: reading.remaining,
            unit: reading.unit,
            floor: rule.floor,
            ceil: rule.ceil,
            note: rule.note || '',
            armed: transition.armed,
            blocked: !transition.armed
        };
    }

    /** 把一个号的网关校准结果并入状态（供页面展示阈值与来源 id）。 */
    function setAccountGateway(accountId, rule, gateway) {
        let entry = state.accounts[accountId];
        if (!entry) {
            entry = normalizeAccountEntry({ armed: false, floor: rule.floor, ceil: rule.ceil, window: rule.window });
            state.accounts[accountId] = entry;
        }
        entry.floor = rule.floor;
        entry.ceil = rule.ceil;
        entry.gateway = gateway;
    }

    /**
     * 校准网关阈值：读网关账号 → 对配置渠道的账号找余额跳过组 →
     * 阈值设成 floor、过期 sourceId 按当前 quotaSources 修正 → 整组写回、回读核对。
     * 逐号串行、写前先看是否已经一致（不制造无意义变更）。
     */
    async function calibrate(trigger = 'tick') {
        const conf = settings();
        if (!conf.enabled) {
            return { ok: false, reason: 'disabled', items: [] };
        }
        const rules = rulesByFamily(conf);
        if (rules.size === 0) {
            return { ok: false, reason: 'empty', items: [] };
        }
        if (running) {
            return { ok: false, reason: 'running', items: [] };
        }
        running = true;
        const startedAt = Date.now();
        const items = [];
        try {
            let gatewayAccounts = [];
            try {
                const payload = await client.accounts();
                gatewayAccounts = Array.isArray(payload?.accounts) ? payload.accounts : [];
            } catch (error) {
                const detail = `读网关账号失败：${error.message}`;
                state.gateway = { lastAt: Date.now(), lastOk: false, lastDetail: detail, items: [] };
                saveState();
                logLine('range', `区间限制校准失败：${detail}`);
                return { ok: false, reason: 'accounts_failed', error: error.message, items: [] };
            }
            // 额度快照只用来修 sourceId；读不到不影响阈值校准
            const usageById = new Map();
            if (typeof client.usageSnapshot === 'function') {
                try {
                    const snapshot = await client.usageSnapshot();
                    const results = Array.isArray(snapshot?.results) ? snapshot.results : [];
                    for (const result of results) {
                        const id = String(result?.id ?? '');
                        if (id) {
                            usageById.set(id, result.usage ?? null);
                        }
                    }
                } catch {
                    // 快照读不到：sourceId 照旧不修，阈值照常校准
                }
            }
            for (const account of gatewayAccounts) {
                const accountId = String(account?.id ?? '');
                if (!accountId) {
                    continue;
                }
                const provider = String(account?.provider ?? '');
                const famKey = fam(provider);
                const rule = rules.get(famKey);
                if (!rule) {
                    continue;
                }
                const groups = Array.isArray(account.limiterGroups) ? account.limiterGroups : [];
                const base = {
                    accountId,
                    provider,
                    name: String(account.displayName ?? account.name ?? accountId),
                    threshold: rule.floor
                };
                const found = findBalanceSkipGroup(groups, rule.window);
                if (!found) {
                    const message = rule.window
                        ? `没有匹配「${rule.window}」的余额跳过组`
                        : '没有余额跳过组';
                    items.push({ ...base, status: 'skipped', message });
                    continue;
                }
                const condition = groups[found.groupIndex].conditions[found.conditionIndex];
                const previousThreshold = Number(condition.threshold);
                const previousSourceId = String(condition.sourceId ?? '');
                const expectedId = expectedSourceIdOf(usageById.get(accountId), condition, rule.window);
                const sourceFixed = Boolean(expectedId) && expectedId !== previousSourceId;
                const thresholdChanged = !Number.isFinite(previousThreshold)
                    || Math.abs(previousThreshold - rule.floor) > 1e-9;
                if (!thresholdChanged && !sourceFixed) {
                    items.push({ ...base, status: 'unchanged', previousThreshold, previousSourceId, sourceFixed: false, message: '已经一致，未写' });
                    setAccountGateway(accountId, rule, {
                        ok: true,
                        threshold: previousThreshold,
                        sourceId: previousSourceId,
                        enabled: groups[found.groupIndex].enabled !== false,
                        at: Date.now(),
                        error: ''
                    });
                    continue;
                }
                try {
                    const nextGroups = cloneGroups(groups);
                    const nextCondition = nextGroups[found.groupIndex].conditions[found.conditionIndex];
                    nextCondition.threshold = rule.floor;
                    if (sourceFixed) {
                        nextCondition.sourceId = expectedId;
                        if (nextCondition.source && typeof nextCondition.source === 'object') {
                            nextCondition.source = { ...nextCondition.source, id: expectedId };
                        }
                    }
                    const result = await client.updateAccountLimiterGroups(accountId, nextGroups);
                    const writtenGroups = Array.isArray(result?.account?.limiterGroups)
                        ? result.account.limiterGroups
                        : null;
                    if (writtenGroups === null) {
                        throw new Error('写网关后没有回读到 limiterGroups');
                    }
                    const writtenFound = findBalanceSkipGroup(writtenGroups, rule.window);
                    if (!writtenFound) {
                        throw new Error('回读找不到余额跳过组');
                    }
                    const writtenCondition = writtenGroups[writtenFound.groupIndex].conditions[writtenFound.conditionIndex];
                    const writtenThreshold = Number(writtenCondition.threshold);
                    if (!Number.isFinite(writtenThreshold) || Math.abs(writtenThreshold - rule.floor) > 1e-9) {
                        throw new Error(`回读阈值不一致（期望 ${rule.floor}，实际 ${writtenCondition.threshold}）`);
                    }
                    const writtenSourceId = String(writtenCondition.sourceId ?? '');
                    if (sourceFixed && writtenSourceId !== expectedId) {
                        throw new Error(`回读来源 id 不一致（期望 ${expectedId}，实际 ${writtenSourceId}）`);
                    }
                    items.push({ ...base, status: 'done', previousThreshold, previousSourceId, sourceFixed, sourceId: writtenSourceId });
                    setAccountGateway(accountId, rule, {
                        ok: true,
                        threshold: writtenThreshold,
                        sourceId: writtenSourceId,
                        enabled: nextGroups[writtenFound.groupIndex].enabled !== false,
                        at: Date.now(),
                        error: ''
                    });
                } catch (error) {
                    items.push({ ...base, status: 'failed', previousThreshold, previousSourceId, sourceFixed, message: error.message });
                    setAccountGateway(accountId, rule, {
                        ok: false,
                        threshold: previousThreshold,
                        sourceId: previousSourceId,
                        enabled: groups[found.groupIndex].enabled !== false,
                        at: Date.now(),
                        error: error.message
                    });
                }
                await sleep(WRITE_GAP_MS);
            }
            const done = items.filter(item => item.status === 'done').length;
            const failed = items.filter(item => item.status === 'failed').length;
            const unchanged = items.filter(item => item.status === 'unchanged').length;
            const skipped = items.filter(item => item.status === 'skipped').length;
            let detail = `写入 ${done} / 已一致 ${unchanged} / 跳过 ${skipped} / 失败 ${failed}`;
            if (items.length === 0) {
                detail = '没有配置渠道下的账号';
            }
            state.gateway = {
                lastAt: Date.now(),
                lastOk: failed === 0,
                lastDetail: detail,
                items: items.slice(-MAX_ITEMS)
            };
            saveState();
            if (done > 0 || failed > 0 || trigger === 'manual' || trigger === 'save') {
                logLine('range', `区间限制校准（${trigger}）：${detail}，用时 ${Date.now() - startedAt}ms`);
            }
            return { ok: failed === 0, done, unchanged, skipped, failed, items };
        } finally {
            running = false;
        }
    }

    /**
     * 页面状态：配置 + 账号逐行区间状态 + 最近一次校准结果。
     *
     * @param {Array} accounts registry 账号清单（拿名字 / 余额 / 用量读数）
     */
    function status(accounts = []) {
        const conf = settings();
        const rules = rulesByFamily(conf);
        const rows = [];
        for (const account of Array.isArray(accounts) ? accounts : []) {
            const provider = String(account?.provider ?? '');
            const famKey = fam(provider);
            const rule = rules.get(famKey);
            if (!rule) {
                continue;
            }
            const id = String(account?.id ?? '');
            const entry = state.accounts[id] ?? null;
            const reading = pickRangeReading(account?.usage, rule.window, Date.now());
            let remaining = null;
            if (reading) {
                remaining = reading.remaining;
            } else if (entry && entry.lastRemaining !== null) {
                remaining = entry.lastRemaining;
            }
            let unit = '';
            if (reading) {
                unit = reading.unit;
            } else if (entry?.lastUnit) {
                unit = entry.lastUnit;
            } else if (account?.balance?.unit) {
                unit = String(account.balance.unit);
            }
            let windowName = '';
            if (reading) {
                windowName = reading.window;
            } else if (entry?.window) {
                windowName = entry.window;
            } else {
                windowName = rule.window || '';
            }
            const armed = entry?.armed === true;
            rows.push({
                accountId: id,
                name: account?.name ?? id,
                provider,
                providerLabel: account?.providerLabel ?? provider,
                family: famKey,
                window: windowName,
                unit,
                remaining,
                floor: rule.floor,
                ceil: rule.ceil,
                note: rule.note || '',
                armed,
                blocked: conf.enabled && !armed && remaining !== null,
                armedAt: entry?.armedAt ?? 0,
                disarmedAt: entry?.disarmedAt ?? 0,
                lastAt: entry?.lastAt ?? 0,
                gateway: entry?.gateway ?? null
            });
        }
        return {
            config: conf,
            updatedAt: state.updatedAt,
            gateway: state.gateway,
            rows
        };
    }

    /** 定时校准：启动 5 秒后先补一拍，之后每 TICK_MS 一拍。 */
    function start() {
        if (timer) {
            return;
        }
        bootTimer = setTimeout(() => {
            calibrate('boot').catch(error => logLine('range', `区间限制校准异常：${error?.message || error}`));
        }, 5000);
        bootTimer.unref();
        timer = setInterval(() => {
            calibrate('tick').catch(error => logLine('range', `区间限制校准异常：${error?.message || error}`));
        }, TICK_MS);
        timer.unref();
    }

    /** 停掉定时器（测试 / 退出用）。 */
    function stop() {
        if (bootTimer) {
            clearTimeout(bootTimer);
            bootTimer = null;
        }
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    return {
        evaluate,
        calibrate,
        status,
        settings,
        start,
        stop,
        stateSnapshot: () => JSON.parse(JSON.stringify(state))
    };
}
