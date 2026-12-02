import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expandHome, logLine } from './config.js';
import { beijingClock } from './checkinMakeup.js';

/**
 * 总览页「今日领取 / 今日消耗」读数（全部只读）。
 *
 * 数据源：网关自己的库 agent2api.db（readOnly，绝不写入）。
 * - checkin_records：今天每个号的签到结果。主轮（网关）与补签轮（Router）都落这张表，
 *   所以「今天领了多少」按这里的账号去重统计即可，不需要再看别处；
 * - requests：今天每条请求流水（与面板同一判据：在途 status=0 与测试 is_test=1 不算），
 *   按渠道聚合出「今天用了多少」。今日的实时数与面板「消耗小账」的今日段同源。
 *
 * 口径（页面悬浮里原样写给用户）：
 * - 「领」以成功号数为主；回执原文里带金额的（获得 100 积分 / 已领取 50 积分 / 今日积分 +300 /
 *   日常发放共 200 魔粒）按渠道原单位汇总；回执没写数量的渠道只计号数，不编额度，也不跨渠道相加
 *   —— 各家单位不一样（积分 / 魔粒 / 额度），加在一起没有意义；
 * - 「用」按本机自然日（与日报管家面板的 dayjs startOf('day') 同一把尺），金额用面板返回的汇率折算，
 *   保证渠道合计与消耗小账卡的今日数对得上；
 * - 读不到一律返回 null，页面写「—」，绝不拿 0 冒充。
 *
 * 纯函数 parseClaimAmount / summarizeCheckin / summarizeUsage / localDayRange 单独导出，
 * 便于测试覆盖回执文案与去重口径。
 */

/** 与面板 agent2apiLedger.js 同一判据：在途行与测试行不算生产调用 */
const PROD_COND = 'status != 0 AND is_test = 0';

/**
 * 签到回执里的额度识别规则（只认原文，不做单位换算）。
 * 现网见到的写法（2026-12-02 网关 checkin_records 实测）：
 *   「签到已确认，获得 100 积分」「已领取 50 积分」「今日积分 +300」「日常发放共 200 魔粒」。
 * 刻意不认「每日赠送积分已刷新（当前 5000）」这类：括号里是余额快照，不是今天领到的量。
 */
const CLAIM_PATTERNS = [
    { pattern: /(?:获得|已领取|领取)\s*(\d+(?:\.\d+)?)\s*(积分|魔粒|额度|点)/, unitGroup: 2 },
    { pattern: /今日积分\s*\+\s*(\d+(?:\.\d+)?)/, unitGroup: 0, unit: '积分' },
    { pattern: /(?:日常发放|发放)共\s*(\d+(?:\.\d+)?)\s*(魔粒)/, unitGroup: 2 }
];

/**
 * 从一条签到回执里解析「今天领到的额度」。
 * 认不出（回执没写数量）返回 null —— 调用方只计号数，不显示 0。
 *
 * @param {string} message 网关 checkin_records.message 原文
 * @returns {{amount:number, unit:string}|null}
 */
export function parseClaimAmount(message) {
    const text = String(message ?? '').trim();
    if (!text) {
        return null;
    }
    for (const rule of CLAIM_PATTERNS) {
        const match = rule.pattern.exec(text);
        if (!match) {
            continue;
        }
        const amount = Number(match[1]);
        if (!Number.isFinite(amount) || amount <= 0) {
            continue;
        }
        const unit = rule.unitGroup > 0 ? match[rule.unitGroup] : rule.unit;
        return { amount, unit: String(unit || '积分') };
    }
    return null;
}

/**
 * 把签到记录折成「今天领了多少」。
 *
 * 去重口径：同一个号今天可能有多行（失败重试、补签再打），只看 row_id 最大的那行
 * —— 那才是它今天的最终状态，避免把重试次数算成领取次数。
 *
 * @param {Array<{row_id:number, account_id:string, account_name:string, provider:string,
 *   outcome:string, ok:number|boolean, message:string}>} rows 已按 row_id 倒序排好的记录
 * @returns {{today:{accounts:number, ok:number, pending:number, failed:number},
 *   providers:Array<{provider:string, accounts:number, ok:number, pending:number,
 *   failed:number, amounts:Array<{unit:string, amount:number}>}>}}
 */
export function summarizeCheckin(rows) {
    const byAccount = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
        const accountId = String(row?.account_id ?? '');
        if (!accountId) {
            continue;
        }
        // rows 已按 row_id 倒序：第一次见到的就是该号今天的最后一条
        if (byAccount.has(accountId)) {
            continue;
        }
        byAccount.set(accountId, row);
    }

    const providers = new Map();
    const today = { accounts: 0, ok: 0, pending: 0, failed: 0 };
    for (const row of byAccount.values()) {
        const provider = String(row.provider ?? '');
        if (!provider) {
            continue;
        }
        const bucket = providers.get(provider) || {
            provider,
            accounts: 0,
            ok: 0,
            pending: 0,
            failed: 0,
            amounts: new Map()
        };
        bucket.accounts += 1;
        today.accounts += 1;

        if (Number(row.ok) === 1) {
            bucket.ok += 1;
            today.ok += 1;
            const claim = parseClaimAmount(row.message);
            if (claim) {
                const current = bucket.amounts.get(claim.unit) || 0;
                bucket.amounts.set(claim.unit, current + claim.amount);
            }
        } else if (String(row.outcome ?? '') === 'pending') {
            bucket.pending += 1;
            today.pending += 1;
        } else {
            bucket.failed += 1;
            today.failed += 1;
        }
        providers.set(provider, bucket);
    }

    const providerList = [...providers.values()]
        .map(item => ({
            provider: item.provider,
            accounts: item.accounts,
            ok: item.ok,
            pending: item.pending,
            failed: item.failed,
            // 单位不多（每家一两种），数组形式直接给页面排 chip
            amounts: [...item.amounts.entries()]
                .map(([unit, amount]) => ({ unit, amount: Math.round(amount * 100) / 100 }))
                .sort((left, right) => right.amount - left.amount)
        }))
        .sort((left, right) => right.ok - left.ok
            || right.accounts - left.accounts
            || left.provider.localeCompare(right.provider));

    return { today, providers: providerList };
}

/**
 * 把今天的请求流水（已按渠道聚合）折成读数，并按汇率折人民币。
 * costUsd 为 null（该渠道今天还没有可计价请求）时 costCny 也是 null，页面写「—」。
 *
 * @param {Array<{provider:string, requests:number, costUsd:number|null,
 *   totalTokens:number, promptTokens:number, cachedTokens:number, completionTokens:number}>} rows
 * @param {number} rate 美元兑人民币汇率（用面板返回的同一把尺）
 * @returns {{today:{requests:number, costUsd:number|null, costCny:number|null,
 *   totalTokens:number, promptTokens:number, cachedTokens:number, completionTokens:number},
 *   providers:Array<object>}}
 */
export function summarizeUsage(rows, rate) {
    const usdRate = Number(rate) > 0 ? Number(rate) : null;
    const toCny = (usd) => {
        if (usd === null || usd === undefined || !Number.isFinite(Number(usd))) {
            return null;
        }
        if (!usdRate) {
            return null;
        }
        return Math.round(Number(usd) * usdRate * 1e6) / 1e6;
    };
    const today = {
        requests: 0,
        costUsd: 0,
        costCny: 0,
        totalTokens: 0,
        promptTokens: 0,
        cachedTokens: 0,
        completionTokens: 0
    };
    const providers = [];
    for (const row of Array.isArray(rows) ? rows : []) {
        const provider = String(row?.provider ?? '');
        if (!provider) {
            continue;
        }
        const costUsd = row.costUsd === null || row.costUsd === undefined ? null : Number(row.costUsd);
        const item = {
            provider,
            requests: Number(row.requests) || 0,
            costUsd,
            costCny: toCny(costUsd),
            totalTokens: Number(row.totalTokens) || 0,
            promptTokens: Number(row.promptTokens) || 0,
            cachedTokens: Number(row.cachedTokens) || 0,
            completionTokens: Number(row.completionTokens) || 0
        };
        providers.push(item);
        today.requests += item.requests;
        today.costUsd += costUsd ?? 0;
        today.costCny += item.costCny ?? 0;
        today.totalTokens += item.totalTokens;
        today.promptTokens += item.promptTokens;
        today.cachedTokens += item.cachedTokens;
        today.completionTokens += item.completionTokens;
    }
    providers.sort((left, right) => right.requests - left.requests
        || left.provider.localeCompare(right.provider));
    // 一条计价请求都没有（或汇率读不到）时写 null，不把「没读到」画成 0
    if (providers.length === 0) {
        today.costUsd = null;
        today.costCny = null;
    } else {
        today.costUsd = Math.round(today.costUsd * 1e6) / 1e6;
        today.costCny = usdRate ? Math.round(today.costCny * 1e6) / 1e6 : null;
    }
    return { today, providers };
}

/**
 * 本机自然日的毫秒区间 [今天 00:00, 明天 00:00)。
 * 与面板 dayjs().startOf('day') 同一个时区口径（NSSM 服务跑在同一台机器上）。
 *
 * @param {number} [nowMs] 当前时刻（测试注入）
 * @returns {[number, number]}
 */
export function localDayRange(nowMs = Date.now()) {
    const start = new Date(Number(nowMs) || Date.now());
    start.setHours(0, 0, 0, 0);
    const startMs = start.getTime();
    return [startMs, startMs + 24 * 60 * 60 * 1000];
}

/**
 * 创建总览读数模块。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（读 gateway.dbFile）
 */
export function createOverviewBrief({ config }) {
    const dbFile = expandHome(config.gateway.dbFile);
    let db = null;
    let lastLoggedError = '';

    /** 关闭句柄：读失败后下次重新打开，避免一直用坏连接。 */
    function closeQuietly() {
        if (!db) {
            return;
        }
        try {
            db.close();
        } catch {
            // 关闭失败忽略
        }
        db = null;
    }

    function open() {
        if (db) {
            return db;
        }
        db = new DatabaseSync(dbFile, { readOnly: true });
        return db;
    }

    /** 统一只读入口：库不存在 / 读失败都返回 null，调用方写「—」。 */
    function read(run) {
        try {
            if (!fs.existsSync(dbFile)) {
                return null;
            }
            const result = run(open());
            lastLoggedError = '';
            return result;
        } catch (error) {
            closeQuietly();
            if (error.message !== lastLoggedError) {
                lastLoggedError = error.message;
                logLine('overview', `总览读数只读失败：${error.message}`);
            }
            return null;
        }
    }

    /** 网关缓存的上游汇率（kv.fxRateCache）；读不到返回 null。 */
    function gatewayRate() {
        const value = read(handle => handle.prepare(
            "SELECT value FROM kv WHERE key = 'fxRateCache'"
        ).get()?.value);
        if (!value) {
            return null;
        }
        try {
            const parsed = JSON.parse(String(value));
            const rate = Number(parsed?.rate);
            return Number.isFinite(rate) && rate > 0 ? rate : null;
        } catch {
            return null;
        }
    }

    /**
     * 今日读数快照。
     *
     * @param {number} rate 美元兑人民币汇率（优先用面板返回的；调用方决定）
     * @returns {{at:number, date:string, checkin:object|null, usage:object|null}}
     */
    function snapshot(rate) {
        const clock = beijingClock();
        // 签到记录用网关自己的 date 字段（它按本地日写），与补签名单同一口径
        const checkinRows = read(handle => handle.prepare(
            `SELECT row_id, account_id, account_name, provider, outcome, ok, message
               FROM checkin_records
              WHERE date = ?
              ORDER BY row_id DESC`
        ).all(clock.date));
        // 今日消耗按本机自然日（与面板 startOf('day') 一致）
        const [dayStart, dayEnd] = localDayRange();
        const usageRows = read(handle => handle.prepare(
            `SELECT provider,
                    COUNT(*) requests,
                    SUM(cost_usd) costUsd,
                    SUM(total_tokens) totalTokens,
                    SUM(prompt_tokens) promptTokens,
                    SUM(cache_read_tokens) cachedTokens,
                    SUM(completion_tokens) completionTokens
               FROM requests
              WHERE ts >= ? AND ts < ? AND ${PROD_COND}
              GROUP BY provider`
        ).all(dayStart, dayEnd));
        return {
            at: Date.now(),
            date: clock.date,
            checkin: checkinRows ? summarizeCheckin(checkinRows) : null,
            usage: usageRows ? summarizeUsage(usageRows, rate) : null
        };
    }

    return { snapshot, gatewayRate };
}
