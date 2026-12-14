/**
 * 自定义额度口（通用能力）：按配置拉一个只读额度接口，解析成契约层的 usage / balance 形状。
 *
 * ── 为什么要有这一层 ────────────────────────────────────────────
 * 各接入的余额来源千奇百怪：有的自家有接口（DeepSeek /user/balance、OpenCode Go /v1/usage），
 * 有的得自己从别的口推（华为 DevEco 的 /stats/quota、面板的 /wbhub/v1/usage）。
 * 每家各写一套解析既是重复劳动，也是「同一个上游换个字段名就静默变成「—」」的坑。
 * 这一层把「打哪个口 + 上游哪个字段是什么」拆成两份声明式配置，解析逻辑只此一份。
 *
 * ── 配置（每家接入自己的 `params` 里）───────────────────────────
 * - `balanceUrl`：要打的只读额度口（绝对地址；相对地址按 `params.baseUrl` 拼）；
 * - `balanceMap`：**字段映射**，声明上游哪个路径是什么含义：
 *   {
 *     remaining: 'hourly.remaining',   // 剩余（必填；填不出就当「未查询」）
 *     total:     'hourly.total',       // 总量（可空）
 *     used:      'hourly.used',        // 已用（可空）
 *     unit:      'unit',               // 单位（可空，默认 params.balanceUnit）
 *     resetsAt:  'hourly.nextResetTime', // 重置时刻（可空）
 *     windows:   [                     // 多窗口（可空；一个上游多个额度窗口时用）
 *       { group: 'quota', window: 'Hourly', remaining: 'hourly.remaining', total: 'hourly.total' },
 *       { group: 'quota', window: 'Weekly', remaining: 'weekly.remaining', total: 'weekly.total' }
 *     ]
 *   }
 *   路径写法：点号分段（`hourly.remaining`）；数组下标用数字段（`data.0.remaining`）。
 *   配了 `windows` 就按窗口出多行读数；没配就把 remaining/total 当成单个窗口。
 *
 * ── 口径 ────────────────────────────────────────────────────────
 * - **读不到就是读不到**：请求失败 / 字段不存在 / remaining 不是数字，一律返回 null（= 未查询），
 *   绝不拿 0 冒充（0 是「额度用尽」，两者混起来会让零额度硬闸误杀渠道）。
 * - **单位照抄上游**：上游写 token 就显示 token，不擅自换算成「积分」。
 * - **TTL 缓存**：额度口常常慢（上游要现查），读数按 TTL 缓存，失败不缓存（下次立刻重试）。
 */
import { normalizeBalance } from '../../../shared/balanceView.js';

/** 默认取数超时（毫秒）：额度口慢，但也不能把选路卡住 */
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
/** 默认读数缓存时长（毫秒） */
const DEFAULT_TTL_MS = 60_000;

/**
 * 取非空字符串。
 *
 * @param {unknown} value 待转换值
 * @returns {string} 字符串
 */
function textOf(value) {
    if (typeof value === 'string') {
        return value.trim();
    }
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

/**
 * 数字归一：非有限数一律当「不知道」（null），不折成 0。
 *
 * @param {unknown} value 待转换值
 * @returns {number|null} 数字或 null
 */
function numberOrNull(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return null;
    }
    return number;
}

/**
 * 按点号路径取值：`hourly.remaining` → body.hourly.remaining；`data.0.x` 走数组下标。
 *
 * @param {unknown} source 根对象
 * @param {string} path 点号路径
 * @returns {unknown} 取到的值；路径不存在返回 undefined
 */
export function readPath(source, path) {
    const text = textOf(path);
    if (!text) {
        return undefined;
    }
    let current = source;
    for (const segment of text.split('.')) {
        if (current === null || current === undefined) {
            return undefined;
        }
        if (Array.isArray(current)) {
            const index = Number(segment);
            if (!Number.isInteger(index)) {
                return undefined;
            }
            current = current[index];
            continue;
        }
        if (typeof current !== 'object') {
            return undefined;
        }
        current = current[segment];
    }
    return current;
}

/**
 * 时间归一：数字（秒 / 毫秒）或字符串（RFC3339 / `2026-12-15 00:00:00`）→ 毫秒时间戳。
 *
 * @param {unknown} value 待转换值
 * @returns {number|null} 毫秒时间戳或 null
 */
export function toMillis(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            return null;
        }
        // 秒级时间戳（10 位）乘 1000；毫秒级（13 位）原样
        return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
    }
    const text = textOf(value);
    if (!text) {
        return null;
    }
    const numeric = Number(text);
    if (Number.isFinite(numeric)) {
        return toMillis(numeric);
    }
    // `2026-12-15 00:00:00` 这种空格分隔的写法 Safari / 部分引擎不认，补成 T
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? text.replace(' ', 'T') : text;
    const parsed = Date.parse(normalized);
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 把上游响应按映射解析成 usage / balance 形状。
 *
 * @param {object} body 上游响应体
 * @param {object} map 字段映射（见模块头）
 * @param {object} [options]
 * @param {string} [options.defaultUnit] 映射里没给单位时的默认单位
 * @returns {{usage: object|null, balance: object|null}} 两个都是 null 表示没解析出读数
 */
export function parseBalanceSource(body, map, { defaultUnit = '' } = {}) {
    const source = body && typeof body === 'object' ? body : {};
    const spec = map && typeof map === 'object' && !Array.isArray(map) ? map : {};

    const remaining = numberOrNull(readPath(source, spec.remaining));
    const total = numberOrNull(readPath(source, spec.total));
    const used = numberOrNull(readPath(source, spec.used));
    const unit = textOf(readPath(source, spec.unit)) || textOf(defaultUnit);
    const resetsAt = toMillis(readPath(source, spec.resetsAt));

    /** 窗口读数：映射里给了 windows 就逐个取；没配 windows 就不造窗口（前端会自动落到主读数那套口径） */
    const windows = [];
    const windowSpecs = Array.isArray(spec.windows) ? spec.windows : [];
    for (const item of windowSpecs) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const winRemaining = numberOrNull(readPath(source, item.remaining));
        const winTotal = numberOrNull(readPath(source, item.total));
        const winUsed = numberOrNull(readPath(source, item.used));
        // 窗口里一个数都读不到 → 这个窗口不存在（上游没开这个窗口），跳过
        if (winRemaining === null && winTotal === null && winUsed === null) {
            continue;
        }
        const winLimit = winTotal ?? winRemaining;
        const winRemainingValue = winRemaining ?? (winLimit !== null && winUsed !== null ? winLimit - winUsed : null);
        const row = {
            group: textOf(item.group),
            window: textOf(item.window) || textOf(item.label),
            remaining: winRemainingValue,
            limit: winLimit,
            used: winUsed,
            unit: textOf(item.unit) || unit
        };
        if (winRemainingValue !== null && winLimit !== null && winLimit > 0) {
            row.remainingPercent = (winRemainingValue / winLimit) * 100;
        }
        const winReset = toMillis(readPath(source, item.resetsAt));
        if (winReset !== null) {
            row.resetsAt = winReset;
        }
        windows.push(row);
    }

    /** 主读数：映射的 remaining 优先；没有就从窗口里取第一个 */
    let mainRemaining = remaining;
    let mainTotal = total;
    let mainUsed = used;
    if (mainRemaining === null && windows.length > 0) {
        mainRemaining = windows[0].remaining;
        mainTotal = windows[0].limit;
        mainUsed = windows[0].used;
    }
    // remaining 读不到但有「总量 + 已用」时按差值算剩余（上游只给这两个字段的口径）
    if (mainRemaining === null && mainTotal !== null && mainUsed !== null) {
        mainRemaining = mainTotal - mainUsed;
    }
    // 三个都读不到 → 上游没给额度（不是 0）
    if (mainRemaining === null && mainTotal === null && mainUsed === null) {
        return { usage: null, balance: null };
    }

    const usage = {
        unit: unit || '',
        available: mainRemaining,
        totalLeft: mainTotal,
        used: mainUsed,
        windows
    };
    if (resetsAt !== null) {
        usage.resetsAt = resetsAt;
    }

    // 构造后过形状归一（字段已全，只收紧类型、对齐 shared 口径）；deveco 等接入经此拿到余额
    const balance = normalizeBalance({
        remaining: mainRemaining,
        total: mainTotal,
        unlimited: false,
        unit: unit || '',
        source: 'snapshot',
        at: Date.now()
    });
    return { usage, balance };
}

/**
 * 创建一个「自定义额度口」读取器。
 *
 * @param {object} options
 * @param {object} options.config 运行配置（读 `routing.access.<接入id>.params`）
 * @param {string} options.accessId 接入 id
 * @param {Function} [options.logLine] 日志函数
 * @param {Function} [options.fetchImpl] fetch 实现（测试注入）
 * @returns {{read: Function, last: Function, settingsOf: Function, clearCache: Function}} 读取器
 */
export function createBalanceSource({ config, accessId, logLine = () => {}, fetchImpl = fetch } = {}) {
    /** 读数缓存：{ value, at }（失败不缓存） */
    let cache = null;
    /** 同一时刻的失败提示去重 */
    let lastError = '';

    /** 本接入的 params */
    function settingsOf() {
        const params = config?.routing?.access?.[accessId]?.params;
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
            return {};
        }
        return params;
    }

    /**
     * 读额度：返回契约层的 { usage, balance }，读不到两个都是 null。
     *
     * @param {boolean} [force] 忽略缓存强制重读
     * @returns {Promise<{usage: object|null, balance: object|null}>} 读数
     */
    async function read(force = false) {
        const settings = settingsOf();
        const url = textOf(settings.balanceUrl);
        if (!url) {
            return { usage: null, balance: null };
        }
        const ttl = numberOrNull(settings.balanceTtlSec) !== null
            ? numberOrNull(settings.balanceTtlSec) * 1000
            : DEFAULT_TTL_MS;
        const now = Date.now();
        if (!force && cache && now - cache.at < ttl) {
            return cache.value;
        }
        try {
            const headers = {};
            const auth = textOf(settings.balanceAuth);
            if (auth) {
                headers.authorization = `Bearer ${auth}`;
            }
            const response = await fetchImpl(url, {
                headers,
                signal: AbortSignal.timeout(numberOrNull(settings.balanceTimeoutMs) ?? DEFAULT_FETCH_TIMEOUT_MS)
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const body = await response.json();
            const parsed = parseBalanceSource(body, settings.balanceMap, {
                defaultUnit: textOf(settings.balanceUnit)
            });
            if (!parsed.balance) {
                // 上游答了但没给额度：不是错误，也不是 0 —— 如实当「未查询」
                const value = { usage: null, balance: null };
                cache = { value, at: now };
                return value;
            }
            const value = { usage: parsed.usage, balance: parsed.balance };
            cache = { value, at: now };
            lastError = '';
            return value;
        } catch (error) {
            const message = error?.message || String(error);
            if (message !== lastError) {
                lastError = message;
                logLine('balance', `接入 ${accessId} 额度读取失败：${message}`);
            }
            // 失败不缓存：下次立刻重试；失败期间一律当「未查询」
            return { usage: null, balance: null };
        }
    }

    /** 清缓存（配置热改后调用） */
    function clearCache() {
        cache = null;
    }

    /**
     * 取最近一次成功读到的读数（同步）。
     * 适配器的快照是同步函数，额度拉取是异步的 —— 快照这一轮用上一次读到的值。
     *
     * @returns {{usage: object|null, balance: object|null}} 读数
     */
    function last() {
        return cache?.value ?? { usage: null, balance: null };
    }

    return { read, last, settingsOf, clearCache };
}
