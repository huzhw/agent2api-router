/**
 * 每日新增积分 / 签到所得积分的口径判据（纯函数，前后端共用）。
 *
 * ── 这个模块回答两个问题 ───────────────────────────────────────
 * ① 「这个号今天多了多少积分？」—— 余额涨了的那部分（含签到、赠送、充值）；
 * ② 「这次签到得了多少积分？」—— 签到回执里的具体金额。
 *
 * ── 为什么 ① 要分两档口径 ──────────────────────────────────────
 * 网关的 `account_credit_daily` 只在一天结束时才结算「当日已用」，
 * 所以：
 * - 已结算的日子：当日新增 =（今日末次余额 − 昨日末次余额）+ 当日已用 —— 精确；
 * - 当天（还没结算）：只有余额采样曲线，只能把「余额上涨的部分」加起来 —— 估算。
 * 两档在页面上必须分开标注（`exact` / `estimate`），估算档写「（估）」，
 * 不把两种口径混在同一张表里让人对不上账。
 *
 * ── 为什么主口径是「曲线」而不是「末次差 + 已用」────────────────────
 * 网关的「当日已用」（`account_credit_daily.credit_used`）只统计**消耗**，
 * 它不知道平台每天回满的赠送额度（每日赠送积分 / 每日刷新额度这类）。
 * 实测 2026-12 网关库 38 个「回执带金额」的号·天：
 *   - 曲线口径（余额上涨累计）命中 35 个；
 *   - 「末次差 + 已用」口径只命中 32 个。
 * 差的 3 个全是同一类渠道：余额每天被刷回固定值（modelscope 每天 250 魔粒），
 * 末次差算出来是 0，而当天实际到账 250 —— 「末次差 + 已用」把回满的额度算没了。
 *
 * 所以口径改成：**曲线为主，结算值为辅**。
 * - 曲线值（余额上涨累计）> 0 → 用曲线值（标 `curve`）；
 * - 曲线值 = 0 但结算值 > 0（当天确实涨过、只是后来被刷回）→ 用结算值（标 `settled`）；
 * - 两法都拿不到 → 读不到（页面写「—」），绝不拿 0 冒充。
 *
 * ── 补一档：跟 Trae 一致（`fixed`）──────────────────────────────
 * 网关不为 script 插件渠道（trae-cn）写余额采样，它的曲线永远是空的。
 * trae-cn 与 trae 同一套签到奖励，所以当天签到成功、且自己没有曲线数据时，
 * 当日新增直接取 trae 当天的值（标 `fixed`，不冒充实测曲线）；
 * 自己有数据时优先用自己的，不借。
 *
 * 曲线值的算法：跨夜上涨（今天首笔采样相对昨天末笔采样的上涨）+ 当天内所有相邻采样的上涨。
 * 前者补「夜里签到、早上第一笔采样才看到」那一笔，后者补「白天分多次到账」。
 *
 * ── 三条硬口径 ─────────────────────────────────────────────────
 * 1. **读不到就是读不到**：缺采样 / 缺结算一律返回 null（页面写「—」），
 *    绝不拿 0 冒充「今天没涨」。
 * 2. **单位不跨渠道相加**：积分 / credits / 魔粒各家单位不同，
 *    聚合时按单位分组，不折算、不合并。
 * 3. **负值不进页面**：算出来是负数（积分包过期、重置、口径错位）一律丢弃，
 *    返回 null，不让一个坏数污染整天的合计。
 */

/** 口径档位：曲线（余额上涨累计，主口径）/ 结算（网关已结算值，补曲线为 0 的场景）。 */
export const CREDIT_ADDED_CURVE = 'curve';
export const CREDIT_ADDED_SETTLED = 'settled';
/** 口径档位：跟 Trae 一致（trae-cn 不写余额采样，当天签到成功时直接取 Trae 当天的值）。 */
export const CREDIT_ADDED_FIXED = 'fixed';
/** 值转借的渠道：Trae CN · Magpie（网关 script 插件渠道，没有余额采样）。 */
export const TRAE_CN_PROVIDER = 'trae-cn';
/** 兼容旧名：曲线口径即「精确」的估算式。 */
export const CREDIT_ADDED_EXACT = CREDIT_ADDED_CURVE;
export const CREDIT_ADDED_ESTIMATE = CREDIT_ADDED_CURVE;

/**
 * 数值字段 → number 或 null（空串、非数字都算「不知道」，不落成 0）。
 *
 * @param {unknown} value 待转换值
 * @returns {number|null} 数字或 null
 */
function numberOrNull(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'string') {
        const text = value.trim();
        if (!text) {
            return null;
        }
        const number = Number(text);
        return Number.isFinite(number) ? number : null;
    }
    return null;
}

/**
 * 取非空字符串；非字符串一律折成空串。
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
 * 本地自然日（YYYY-MM-DD）。
 *
 * 口径与网关自己的 `beijing::today_key()` 对齐（同一台机器、同一时区）：
 * 网关的 `account_credit_daily.day` / `account_credit_snapshots` 的分组
 * 都按本地日切，跨天那一笔「隔夜到账」要算在第二天，不能算在昨天。
 *
 * @param {number} ts 毫秒时间戳
 * @returns {string} YYYY-MM-DD
 */
export function localDayKey(ts) {
    const date = new Date(Number(ts) || 0);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/**
 * 前一个本地日（YYYY-MM-DD）。
 *
 * @param {string} dayKey 今天的 YYYY-MM-DD
 * @returns {string} 昨天的 YYYY-MM-DD
 */
export function previousDayKey(dayKey) {
    const text = textOf(dayKey);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (!match) {
        return '';
    }
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    date.setDate(date.getDate() - 1);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/**
 * 把采样序列按本地日切成「日 → 该日采样列表」。
 *
 * @param {Array<{ts:number, remaining:number}>} samples 采样序列（按 ts 升序）
 * @returns {Map<string, Array<{ts:number, remaining:number}>>} 日 → 该日采样
 */
export function groupSamplesByDay(samples) {
    const grouped = new Map();
    for (const sample of Array.isArray(samples) ? samples : []) {
        const ts = Number(sample?.ts);
        const remaining = numberOrNull(sample?.remaining);
        if (!Number.isFinite(ts) || ts <= 0 || remaining === null) {
            continue;
        }
        const key = localDayKey(ts);
        const list = grouped.get(key) ?? [];
        list.push({ ts, remaining });
        grouped.set(key, list);
    }
    for (const list of grouped.values()) {
        list.sort((left, right) => left.ts - right.ts);
    }
    return grouped;
}

/**
 * 某天的末次采样读数。
 *
 * @param {Array<{ts:number, remaining:number}>} daySamples 某天的采样（按 ts 升序）
 * @returns {{ts:number, remaining:number}|null} 末次采样；没有采样返回 null
 */
export function lastSampleOf(daySamples) {
    const list = Array.isArray(daySamples) ? daySamples : [];
    if (list.length === 0) {
        return null;
    }
    return list[list.length - 1];
}

/**
 * 某天的首笔采样读数。
 *
 * @param {Array<{ts:number, remaining:number}>} daySamples 某天的采样（按 ts 升序）
 * @returns {{ts:number, remaining:number}|null} 首笔采样；没有采样返回 null
 */
export function firstSampleOf(daySamples) {
    const list = Array.isArray(daySamples) ? daySamples : [];
    if (list.length === 0) {
        return null;
    }
    return list[0];
}

/**
 * 某天的「余额正向增量」：采样序列里每一段上涨的部分累加。
 *
 * 跨夜那一笔不算在昨天 —— 隔夜到账属于新的一天。
 * 这里只算**同一天内**相邻两次采样的上涨，所以天然不含跨夜那笔。
 *
 * @param {Array<{ts:number, remaining:number}>} daySamples 某天的采样（按 ts 升序）
 * @returns {number} 正向增量合计（同日内）
 */
export function positiveRiseOf(daySamples) {
    const list = Array.isArray(daySamples) ? daySamples : [];
    let sum = 0;
    for (let index = 1; index < list.length; index += 1) {
        const diff = list[index].remaining - list[index - 1].remaining;
        if (diff > 0) {
            sum += diff;
        }
    }
    return sum;
}

/**
 * 隔夜到账：今天首笔采样相对昨天末次采样的上涨部分。
 *
 * 隔夜涨的余额（夜里签到、发放）属于今天 —— 今天的余额里已经有了，
 * 但今天的采样曲线里看不到（跨了两个采样点），所以要单独补这一笔。
 *
 * @param {Array<{ts:number, remaining:number}>} todaySamples 今天的采样
 * @param {Array<{ts:number, remaining:number}>} yesterdaySamples 昨天的采样
 * @returns {number} 隔夜上涨（没涨或缺数据返回 0）
 */
export function overnightRiseOf(todaySamples, yesterdaySamples) {
    const today = firstSampleOf(todaySamples);
    const yesterday = lastSampleOf(yesterdaySamples);
    if (!today || !yesterday) {
        return 0;
    }
    const diff = today.remaining - yesterday.remaining;
    if (diff <= 0) {
        return 0;
    }
    return diff;
}

/**
 * 异常值判据：算出来的新增不合理（负数）就当「算不出」。
 *
 * 刻意**不设**「相对余额倍数」上限：实测网关上存在「余额几乎清零后一次性到账
 * 几百积分」的正常场景（quwork 号 12-14：末次基准 0.14、当天到账 100，比值 714），
 * 按倍数砍会把这些真到账当成异常丢掉。只挡负数。
 *
 * @param {number} added 算出的当日新增
 * @returns {boolean} true = 异常，不能用
 */
export function isAbnormalAdded(added) {
    const value = Number(added);
    if (!Number.isFinite(value) || value < 0) {
        return true;
    }
    return false;
}

/**
 * 算某个号某一天的「当日新增积分」。
 *
 * 取值规则（口径见模块头，实测 38 个号·天对签到回执校验过）：
 * - 曲线值 > 0 → 用曲线值（档位 `curve`）；
 * - 曲线值 = 0 且结算值（当日已用）> 0 → 用结算值（档位 `settled`）——
 *   余额被刷回固定值（每日回满型渠道）时曲线看不到，但结算值记着；
 * - 拿不到任何一档 → 返回 null（页面写「—」）。
 *
 * @param {object} input 计算输入
 * @param {Map<string, Array<{ts:number, remaining:number}>>} input.samplesByDay 采样按日分组
 * @param {string} input.day 目标日 YYYY-MM-DD
 * @param {number|null} [input.used] 当日已用（网关 `account_credit_daily.credit_used`；null = 没结算）
 * @returns {{added:number, kind:string, balanceEnd:number|null, samples:number}|null}
 *          算不出返回 null（页面写「—」）
 */
export function computeDailyAdded({ samplesByDay, day, used = null }) {
    const dayKey = textOf(day);
    if (!dayKey) {
        return null;
    }
    const grouped = samplesByDay instanceof Map ? samplesByDay : new Map();
    const todaySamples = grouped.get(dayKey) ?? [];
    const last = lastSampleOf(todaySamples);
    if (!last) {
        return null;
    }
    const yesterdaySamples = grouped.get(previousDayKey(dayKey)) ?? [];
    const samples = todaySamples.length;

    // 曲线值：跨夜上涨 + 当天内所有相邻采样的上涨
    const curve = overnightRiseOf(todaySamples, yesterdaySamples) + positiveRiseOf(todaySamples);
    if (curve > 0) {
        return {
            added: Math.round(curve * 10000) / 10000,
            kind: CREDIT_ADDED_CURVE,
            balanceEnd: last.remaining,
            samples
        };
    }

    // 曲线为 0：可能是「真没涨」，也可能是「涨了但被刷回」（每日回满型渠道）。
    // 结算值（当日已用）> 0 时说明当天确实动过，用结算值；都为 0 才记 0。
    const usedValue = numberOrNull(used);
    if (usedValue !== null && usedValue > 0) {
        const settled = (last.remaining - (lastSampleOf(yesterdaySamples)?.remaining ?? last.remaining)) + usedValue;
        if (isAbnormalAdded(settled)) {
            return null;
        }
        return {
            added: Math.round(settled * 10000) / 10000,
            kind: CREDIT_ADDED_SETTLED,
            balanceEnd: last.remaining,
            samples
        };
    }

    // 曲线为 0、结算值也为 0 或读不到：
    //   · 昨天有采样 → 今天确实没涨（记 0，有据可依）；
    //   · 昨天没采样 → 不知道（可能隔夜涨了没采到）→ null，页面写「—」。
    if (!lastSampleOf(yesterdaySamples)) {
        return null;
    }
    return {
        added: 0,
        kind: CREDIT_ADDED_SETTLED,
        balanceEnd: last.remaining,
        samples
    };
}

/**
 * trae-cn 的「当日新增」跟 trae 一致：判定能不能借 trae 当天的值。
 *
 * 为什么要这一档：网关不为 script 插件渠道（trae-cn）写余额采样，
 * 它自己的曲线永远是空的；但它与 trae 同一套签到奖励，当天签到成功时，
 * 当日新增直接取 trae 当天的值（标 `fixed`，不冒充实测曲线）。
 * 自己有结果时优先用自己的，不借。
 *
 * @param {object} input 判定输入
 * @param {string} input.provider 账号所属渠道
 * @param {boolean} input.hasOwnResult 该号该天是否已有自测结果（curve / settled）
 * @param {boolean} input.checkinOk 当天签到是否成功（网关 checkin_records ok=1）
 * @param {number|null} input.sourceAdded trae 当天的当日新增（null = trae 那边也没有）
 * @returns {{added:number, kind:string}|null} 借到的值；不该借返回 null
 */
export function resolveBorrowedAdded({ provider, hasOwnResult, checkinOk, sourceAdded }) {
    if (provider !== TRAE_CN_PROVIDER) {
        return null;
    }
    if (hasOwnResult) {
        return null;
    }
    if (!checkinOk) {
        return null;
    }
    const value = numberOrNull(sourceAdded);
    if (value === null) {
        return null;
    }
    return {
        added: Math.round(value * 10000) / 10000,
        kind: CREDIT_ADDED_FIXED
    };
}

/**
 * 签到回执里的额度识别规则（只认原文，不做单位换算）。
 *
 * 现网见到的写法（2026-12 网关 checkin_records 实测）：
 *   「签到已确认，获得 100 积分」「已领取 50 积分」「今日积分 +300」
 *   「日常发放共 200 魔粒」「+50 积分」「每日签到有礼 +50」
 *   「已确认领取 250 魔粒（当前 496 魔粒）」
 *
 * 刻意**不认**这两类：
 * - 「每日赠送积分已刷新（当前 5000）」—— 括号里是余额快照，不是今天领到的量；
 * - 「官方确认今日登录积分已发放」—— 只说发了，没说发多少。
 */
const CLAIM_PATTERNS = [
    { pattern: /(?:获得|已领取|领取|发放|奖励)\s*(\d+(?:\.\d+)?)\s*(积分|魔粒|额度|点)/, unitGroup: 2 },
    { pattern: /\+\s*(\d+(?:\.\d+)?)\s*(积分|魔粒|额度|点)/, unitGroup: 2 },
    { pattern: /今日积分\s*\+\s*(\d+(?:\.\d+)?)/, unitGroup: 0, unit: '积分' },
    { pattern: /每日签到有礼\s*\+?\s*(\d+(?:\.\d+)?)/, unitGroup: 0, unit: '积分' },
    { pattern: /(?:日常发放|发放)共\s*(\d+(?:\.\d+)?)\s*(魔粒|积分)/, unitGroup: 2 }
];

/**
 * 从一条签到回执里解析「这次领到的额度」。
 *
 * 认不出（回执没写数量）返回 null —— 调用方只计号数，不显示 0。
 *
 * @param {string} message 签到回执原文
 * @returns {{amount:number, unit:string}|null} 额度；认不出返回 null
 */
export function parseClaimAmount(message) {
    const text = textOf(message);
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
 * 网关签到返回里的结构化「本次所得」与「连签天数」。
 *
 * 网关的 claim 形状：`{ success, alreadyCompleted, msg, outcome, credit, streak }`
 * —— `credit` 是本次领到的积分（插件协议 `CheckinReport.credit`），`streak` 是连签天数。
 * 插件没给就都是 null，调用方要按「读不到」处理（写「—」），不补 0。
 *
 * @param {object|null} claim 网关单号签到返回里的 claim 对象
 * @returns {{credit:number|null, streak:number|null, unit:string}} 归一结果
 */
export function normalizeClaimCredit(claim) {
    if (!claim || typeof claim !== 'object') {
        return { credit: null, streak: null, unit: '' };
    }
    const credit = numberOrNull(claim.credit);
    const streak = numberOrNull(claim.streak);
    return {
        credit: credit !== null && credit > 0 ? credit : null,
        streak: streak !== null && streak >= 0 ? Math.floor(streak) : null,
        unit: textOf(claim.creditUnit ?? claim.unit)
    };
}

/**
 * 逐日明细 → 按天 × 渠道汇总（单位不跨渠道相加）。
 *
 * @param {Array<{stat_date:string, provider:string, unit:string, added:number|null}>} rows 逐号逐日明细
 * @returns {Array<{stat_date:string, provider:string, units:Array<{unit:string, amount:number}>, accounts:number}>}
 *          按天 × 渠道，每格按单位分组
 */
export function summarizeByDayProvider(rows) {
    const cells = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
        const date = textOf(row?.stat_date);
        const provider = textOf(row?.provider);
        if (!date || !provider) {
            continue;
        }
        const added = numberOrNull(row?.added);
        if (added === null) {
            continue;
        }
        const key = `${date}|${provider}`;
        const cell = cells.get(key) ?? { stat_date: date, provider, units: new Map(), accounts: 0 };
        const unit = textOf(row?.unit) || '积分';
        cell.units.set(unit, (cell.units.get(unit) ?? 0) + added);
        cell.accounts += 1;
        cells.set(key, cell);
    }
    return [...cells.values()]
        .map(cell => ({
            stat_date: cell.stat_date,
            provider: cell.provider,
            accounts: cell.accounts,
            units: [...cell.units.entries()]
                .map(([unit, amount]) => ({ unit, amount: Math.round(amount * 10000) / 10000 }))
                .sort((left, right) => right.amount - left.amount)
        }))
        .sort((left, right) => (right.stat_date.localeCompare(left.stat_date)
            || left.provider.localeCompare(right.provider)));
}

/**
 * 逐日明细 → 按天汇总（单位不跨渠道相加）。
 *
 * @param {Array<{stat_date:string, provider:string, unit:string, added:number|null}>} rows 逐号逐日明细
 * @returns {Array<{stat_date:string, units:Array<{unit:string, amount:number}>, providers:number, accounts:number}>}
 */
export function summarizeByDay(rows) {
    const days = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
        const date = textOf(row?.stat_date);
        if (!date) {
            continue;
        }
        const added = numberOrNull(row?.added);
        if (added === null) {
            continue;
        }
        const day = days.get(date) ?? { stat_date: date, units: new Map(), providers: new Set(), accounts: 0 };
        const unit = textOf(row?.unit) || '积分';
        day.units.set(unit, (day.units.get(unit) ?? 0) + added);
        day.providers.add(textOf(row?.provider));
        day.accounts += 1;
        days.set(date, day);
    }
    return [...days.values()]
        .map(day => ({
            stat_date: day.stat_date,
            accounts: day.accounts,
            providers: day.providers.size,
            units: [...day.units.entries()]
                .map(([unit, amount]) => ({ unit, amount: Math.round(amount * 10000) / 10000 }))
                .sort((left, right) => right.amount - left.amount)
        }))
        .sort((left, right) => right.stat_date.localeCompare(left.stat_date));
}
