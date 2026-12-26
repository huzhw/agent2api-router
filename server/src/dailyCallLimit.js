import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DEFAULTS } from './config.js';

/**
 * 单号日调用次数上限（Router 选号门卫闸）。
 *
 * ── 为什么不写进网关 limiterGroups ─────────────────────────────────
 * 按红线 `01-05`，Router 写网关 `limiterGroups` 只允许改「余额跳过组」的 `threshold`，
 * 不能增改 `requests` / `tokens` 条件组；而且网关本地的 token 计数未必反映上游真实消耗。
 * 所以这道闸完全放在 Router 自己手里：计数在内存累加、定期落本地文件，
 * 选号门卫只读内存快照做纯同步判断（守 `02-01` 调度器不做 IO、`07-11` 循环内不查库）。
 *
 * ── 规则口径 ─────────────────────────────────────────────────────
 * - 配置 `routing.dailyCallLimit`：`{ enabled, providers: { <渠道族键>: 每天最多次数 } }`；
 * - `enabled=false`（出厂默认）或某族没列 / 次数不为正整数 → 该族不限；
 * - 计数口径：**每一次真实出站尝试记 1 次**（`proxy.js` 发请求前调用 `record`）——
 *   上游风控和扣费看的是真实打过去的次数，重试也算真实请求；选路 / 探测不记；
 * - 达到上限 `count >= maxPerDay` → 门卫判不可路由，只跳过该号、不连坐渠道、
 *   不写冷却锁；到北京时间次日 00:00 计数显式清零后自动恢复（守 `07-03`）；
 * - 落盘：`server/data/daily-call-limit.json`（`{ date, counts }`）。热路径只改内存标脏，
 *   每 30 秒由定时器落一次盘；重启读取时只有 `date` 等于今天才恢复计数，跨天文件直接作废重计。
 */

export const DAILY_CALL_LIMIT_DEFAULTS = DEFAULTS.routing.dailyCallLimit;
/** 单族每天次数上限的合法区间（1～100000；0 不存进配置，去掉键就是不限） */
export const DAILY_CALL_LIMIT_MIN = 1;
export const DAILY_CALL_LIMIT_MAX = 100000;
export const DAILY_CALL_LIMIT_MAX_FAMILIES = 200;

const DEFAULT_STATE_FILE = path.join(DATA_DIR, 'daily-call-limit.json');
const DEFAULT_FLUSH_INTERVAL_MS = 30 * 1000;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 转字符串（null/undefined → 空串），不用短路兜底。 */
function textOf(value) {
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

/** 是否纯对象（非 null、非数组）。 */
function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    return true;
}

/** 北京时间当天日期串 YYYY-MM-DD（与服务器系统时区无关）。 */
export function beijingDateKey(nowMs) {
    return new Date(Number(nowMs) + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

/** 下一个北京时间 00:00 的时间戳（毫秒），供页面提示「何时恢复」。 */
export function nextBeijingDayStartMs(nowMs) {
    const shifted = new Date(Number(nowMs) + BEIJING_OFFSET_MS);
    const nextMidnightShifted = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() + 1, 0, 0, 0, 0);
    return nextMidnightShifted - BEIJING_OFFSET_MS;
}

/**
 * 配置读取归一（宽口径：读老库 / 脏值时不抛，非法条目剔除）。
 * @param {unknown} input routing.dailyCallLimit
 * @returns {{enabled: boolean, providers: Object<string, number>}}
 */
export function normalizeDailyCallLimit(input) {
    let source = {};
    if (isPlainObject(input)) {
        source = input;
    }
    let enabled = false;
    if (source.enabled === true) {
        enabled = true;
    }
    const providers = {};
    if (isPlainObject(source.providers)) {
        for (const [rawKey, rawValue] of Object.entries(source.providers)) {
            if (Object.keys(providers).length >= DAILY_CALL_LIMIT_MAX_FAMILIES) {
                break;
            }
            const key = textOf(rawKey).trim().toLowerCase();
            if (!key || key.length > 64) {
                continue;
            }
            const num = Number(rawValue);
            if (!Number.isInteger(num) || num < DAILY_CALL_LIMIT_MIN || num > DAILY_CALL_LIMIT_MAX) {
                continue;
            }
            providers[key] = num;
        }
    }
    return { enabled, providers };
}

/**
 * 页面保存入参严格校验（保存接口 400 用）：非法不静默丢弃，直接报中文原因。
 * @param {unknown} input
 * @returns {{ok: true, value: {enabled: boolean, providers: Object<string, number>}} | {ok: false, error: string}}
 */
export function validateDailyCallLimitInput(input) {
    if (!isPlainObject(input)) {
        return { ok: false, error: '单号日调用上限必须是对象 { enabled, providers }' };
    }
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
        return { ok: false, error: '单号日调用上限的「启用开关」必须是布尔值（开 / 关）' };
    }
    const providers = {};
    if (input.providers !== undefined) {
        if (!isPlainObject(input.providers)) {
            return { ok: false, error: '单号日调用上限的渠道名单必须是「渠道族 → 次数」的对象' };
        }
        const entries = Object.entries(input.providers);
        if (entries.length > DAILY_CALL_LIMIT_MAX_FAMILIES) {
            return { ok: false, error: `单号日调用上限最多配 ${DAILY_CALL_LIMIT_MAX_FAMILIES} 个渠道族` };
        }
        for (const [rawKey, rawValue] of entries) {
            const key = textOf(rawKey).trim().toLowerCase();
            if (!key || key.length > 64) {
                return { ok: false, error: `渠道族键「${textOf(rawKey)}」不合法（非空且不超过 64 字符）` };
            }
            const num = Number(rawValue);
            if (!Number.isInteger(num) || num < DAILY_CALL_LIMIT_MIN || num > DAILY_CALL_LIMIT_MAX) {
                return { ok: false, error: `渠道「${key}」的每日次数必须是 ${DAILY_CALL_LIMIT_MIN}～${DAILY_CALL_LIMIT_MAX} 的整数（不想限制就把该渠道移除）` };
            }
            providers[key] = num;
        }
    }
    let enabled = false;
    if (input.enabled === true) {
        enabled = true;
    }
    return { ok: true, value: { enabled, providers } };
}

/**
 * 纯函数判定某个号此刻是否触发日预算闸（不做任何 IO）。
 * @param {{enabled: boolean, providers: Object<string, number>}} settings 归一后的配置
 * @param {string} familyKey 渠道族键（小写）
 * @param {number} count 今天已计次数
 * @param {number} nowMs 当前时刻
 */
export function evaluateDailyCallLimit(settings, familyKey, count, nowMs) {
    let safeCount = 0;
    if (Number.isFinite(Number(count)) && Number(count) > 0) {
        safeCount = Math.floor(Number(count));
    }
    const fam = textOf(familyKey).trim().toLowerCase();
    let maxPerDay = 0;
    if (settings && isPlainObject(settings.providers) && Object.prototype.hasOwnProperty.call(settings.providers, fam)) {
        const configured = Number(settings.providers[fam]);
        if (Number.isInteger(configured) && configured >= DAILY_CALL_LIMIT_MIN) {
            maxPerDay = configured;
        }
    }
    let active = false;
    if (settings && settings.enabled === true && maxPerDay > 0) {
        active = true;
    }
    let blocked = false;
    if (active && safeCount >= maxPerDay) {
        blocked = true;
    }
    let remaining = null;
    let nextResetAt = 0;
    if (active) {
        remaining = maxPerDay - safeCount;
        if (remaining < 0) {
            remaining = 0;
        }
        nextResetAt = nextBeijingDayStartMs(nowMs);
    }
    return { active, blocked, maxPerDay, count: safeCount, remaining, nextResetAt };
}

/**
 * 创建单号日调用计数器与门卫求值器。
 *
 * @param {object} options
 * @param {object} options.config 全局 config（每次现读 `config.routing.dailyCallLimit`，保存即热生效）
 * @param {Function} options.familyKeyOf provider → 渠道族键
 * @param {Function} [options.logLine] 日志函数
 * @param {Function} [options.now] 时钟（测试注入）
 * @param {string} [options.stateFile] 进度文件路径（测试注入临时路径）
 * @param {number} [options.flushIntervalMs] 自动落盘间隔（测试传 0 关闭定时器手动 flush）
 */
export function createDailyCallLimit({
    config,
    familyKeyOf,
    logLine = () => {},
    now = () => Date.now(),
    stateFile = DEFAULT_STATE_FILE,
    flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS
} = {}) {
    let state = { date: beijingDateKey(now()), counts: {} };
    let dirty = false;
    let timer = null;
    let loaded = false;

    function familyOf(provider) {
        if (typeof familyKeyOf === 'function') {
            const key = textOf(familyKeyOf(textOf(provider))).trim().toLowerCase();
            if (key) {
                return key;
            }
        }
        return textOf(provider).trim().toLowerCase();
    }

    function settings() {
        let routing = {};
        if (config && config.routing) {
            routing = config.routing;
        }
        return normalizeDailyCallLimit(routing.dailyCallLimit);
    }

    /** 读进度文件：文件损坏或不是当天一律从当天空计数起步，不抛错。 */
    function load() {
        if (loaded) {
            return;
        }
        loaded = true;
        try {
            if (!fs.existsSync(stateFile)) {
                return;
            }
            const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            if (!isPlainObject(parsed) || typeof parsed.date !== 'string') {
                return;
            }
            const today = beijingDateKey(now());
            if (parsed.date !== today || !isPlainObject(parsed.counts)) {
                // 跨天文件：显式作废重计（守 `07-03`），下次 flush 覆盖落盘
                dirty = true;
                return;
            }
            const restored = {};
            for (const [id, value] of Object.entries(parsed.counts)) {
                const num = Number(value);
                if (Number.isInteger(num) && num >= 0) {
                    restored[id] = num;
                }
            }
            state = { date: today, counts: restored };
        } catch (error) {
            logLine('daily-limit', `日调用计数读取失败（从 0 计）：${textOf(error && error.message)}`);
        }
    }

    /** 跨天检查：北京时间换日后第一次访问时清零计数并立即落盘一次。 */
    function ensureToday() {
        load();
        const today = beijingDateKey(now());
        if (state.date !== today) {
            state = { date: today, counts: {} };
            dirty = true;
            flush();
        }
    }

    /** 原子写文件（先写临时文件再改名），只有 dirty 时才真写。 */
    function flush() {
        if (!dirty) {
            return false;
        }
        try {
            fs.mkdirSync(path.dirname(stateFile), { recursive: true });
            const tmp = `${stateFile}.tmp-${process.pid}`;
            fs.writeFileSync(tmp, JSON.stringify({ date: state.date, counts: state.counts }), 'utf8');
            fs.renameSync(tmp, stateFile);
            dirty = false;
            return true;
        } catch (error) {
            logLine('daily-limit', `日调用计数落盘失败（不影响选路）：${textOf(error && error.message)}`);
            return false;
        }
    }

    /** 定时器：30 秒批量落一次盘，热路径零磁盘 IO。 */
    function start() {
        load();
        if (flushIntervalMs <= 0 || timer) {
            return;
        }
        timer = setInterval(() => {
            flush();
        }, flushIntervalMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
    }

    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        flush();
    }

    /**
     * 记一次真实出站请求（由 proxy 发上游前调用）。纯内存累加，立即返回新计数。
     * @param {string} accountId 账号 id
     * @param {number} [delta] 默认 1
     */
    function record(accountId, delta = 1) {
        const id = textOf(accountId).trim();
        if (!id) {
            return 0;
        }
        ensureToday();
        let step = 1;
        if (Number.isFinite(Number(delta)) && Number(delta) > 0) {
            step = Math.floor(Number(delta));
        }
        const prevRaw = state.counts[id];
        let prev = 0;
        if (Number.isFinite(Number(prevRaw))) {
            prev = Number(prevRaw);
        }
        const next = prev + step;
        state.counts[id] = next;
        dirty = true;
        return next;
    }

    /**
     * 门卫 / 快照用的账号判定（纯内存读，不改状态、不做 IO）。
     * @param {object} account 含 id 与 provider 的账号对象
     */
    function evaluateFor(account) {
        ensureToday();
        const id = textOf(account && account.id);
        const fam = familyOf(account && account.provider);
        let count = 0;
        if (Object.prototype.hasOwnProperty.call(state.counts, id)) {
            count = Number(state.counts[id]);
        }
        return evaluateDailyCallLimit(settings(), fam, count, now());
    }

    /** 给管理台 / 排查接口看的当天计数快照。 */
    function status() {
        ensureToday();
        return {
            enabled: settings().enabled,
            providers: { ...settings().providers },
            date: state.date,
            counts: { ...state.counts },
            accountedAccounts: Object.keys(state.counts).length
        };
    }

    load();

    return { start, stop, flush, record, evaluateFor, status };
}
