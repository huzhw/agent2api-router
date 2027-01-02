/**
 * 每日新增积分 / 签到所得积分的口径判据（纯函数，前后端共用）。
 *
 * ── 这个模块回答两个问题 ───────────────────────────────────────
 * ① 「这个号今天多了多少积分？」—— 余额涨了的那部分（含签到、赠送、充值）；
 * ② 「这次签到得了多少积分？」—— 签到回执里的具体金额。
 *
 * ── 两档口径 ─────────────────────────────────────────────────────
 * 主口径是余额曲线：把余额上涨的部分加起来（含签到、赠送、充值）。
 * 曲线为 0、但网关已结算的「当日已用」> 0 时，用结算值补位（`settled`）。
 * 两档在页面上按 `curve` / `settled` 标出，不混成一套说法。
 *
 * ── 余额读数从 usage 里提取（Router 自采）──────────────────────────
 * 网关只为 `available` / `totalLeft` 是数字的形状写余额采样；`available` 显式为 null 的
 * 插件渠道（小浣熊 / Trae CN / CodeArts / OfficeAce）数字只在 `quotaSources` / `windows` 里，
 * 网关一条采样都不写。`extractBalanceReading` 按同一把尺补上这类渠道的取数，
 * 由 Router 自采落库（判据在这里，前后端同一份）。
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

/** 非积分单位（小写比较）：百分比、货币、token、次数、时长 —— 这些数字不是余额积分。 */
const NON_CREDIT_UNITS = new Set([
    '%', 'percent', 'percentage',
    '$', 'usd', '¥', '￥', 'cny', 'rmb', '€', 'eur', '元', '美元',
    'token', 'tokens',
    '次', '次数', '条',
    'request', 'requests', 'req', 'reqs', 'call', 'calls',
    'time', 'times', '秒', 'sec', 'secs', 'second', 'seconds',
    '分钟', 'min', 'mins', 'minute', 'minutes',
    '小时', 'hr', 'hrs', 'hour', 'hours'
]);

/**
 * 单位是不是非积分单位（空单位不算，由调用方另判）。
 *
 * @param {unknown} rawUnit 单位原文
 * @returns {boolean} true = 非积分单位
 */
function isNonCreditUnit(rawUnit) {
    const unit = textOf(rawUnit).toLowerCase();
    if (!unit) {
        return false;
    }
    return NON_CREDIT_UNITS.has(unit);
}

/**
 * 从网关 usage JSON 提取一条余额读数（Router 自采用，纯函数）。
 *
 * 取值顺序：`totalLeft` → `available`（数字）→ 唯一有效 `quotaSources` → 唯一有效主窗口。
 * 网关自己预见 `available: null` 就整份放弃；这里不放弃，继续从 `quotaSources` / `windows`
 * 里找数字（小浣熊 / Trae CN / CodeArts / OfficeAce 的形状）。
 * 「有效」= 数字有限 + 单位非空且不是百分比 / 货币 / token / 次数 / 时长；
 * 多源（不是恰好一个）不猜、不相加，返回 null；读不出绝不拿 0 冒充。
 *
 * @param {unknown} usage 网关 `account_usage_records.usage` 解析后的对象
 * @returns {{remaining:number, unit:string}|null} 余额读数；读不出返回 null
 */
export function extractBalanceReading(usage) {
    if (!usage || typeof usage !== 'object') {
        return null;
    }
    // 不限量没有数字
    if (usage.unlimited === true) {
        return null;
    }
    const topUnit = textOf(usage.unit);
    if (topUnit && isNonCreditUnit(topUnit)) {
        return null;
    }
    // ① totalLeft（WorkBuddy 旧形状）
    const totalLeft = numberOrNull(usage.totalLeft);
    if (totalLeft !== null) {
        return { remaining: totalLeft, unit: topUnit || '积分' };
    }
    // ② available 数字（多数渠道）；显式 null 不阻断，继续往下找
    const available = numberOrNull(usage.available);
    if (available !== null) {
        return { remaining: available, unit: topUnit || '积分' };
    }
    // ③ quotaSources：恰好一个有效数字源才取（多源说明有多份额度，不猜不相加）
    const sources = [];
    for (const source of Array.isArray(usage.quotaSources) ? usage.quotaSources : []) {
        if (!source || typeof source !== 'object') {
            continue;
        }
        if (source.localOnly === true || source.localEstimate === true) {
            continue;
        }
        const remaining = numberOrNull(source.remaining);
        const unit = textOf(source.unit);
        if (remaining === null || !unit || isNonCreditUnit(unit)) {
            continue;
        }
        sources.push({ remaining, unit });
    }
    if (sources.length === 1) {
        return sources[0];
    }
    if (sources.length > 1) {
        return null;
    }
    // ④ windows：恰好一个「非 aside」的有效主窗口才取
    const windows = [];
    for (const win of Array.isArray(usage.windows) ? usage.windows : []) {
        if (!win || typeof win !== 'object' || win.aside === true) {
            continue;
        }
        const remaining = numberOrNull(win.remaining);
        const unit = textOf(win.unit);
        if (remaining === null || !unit || isNonCreditUnit(unit)) {
            continue;
        }
        windows.push({ remaining, unit });
    }
    if (windows.length === 1) {
        return windows[0];
    }
    return null;
}

/** Router 自采余额采样的心跳间隔：余额没变时最迟这么久补一条（保证每天有基准采样点）。 */
export const SAMPLE_HEARTBEAT_MS = 30 * 60 * 1000;

/**
 * 四舍五入到 4 位小数（与台账 DECIMAL(20,4) 精度一致，挡浮点噪声）。
 *
 * @param {number} value 数值
 * @returns {number} 4 位小数
 */
export function round4(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return 0;
    }
    return Math.round(num * 10000) / 10000;
}

/**
 * 一条候选采样要不要写进 `router_credit_sample`（纯函数）。
 *
 * 规则：采样时刻必须严格晚于已有采样；余额变了就写；没变时只有距上次采样
 * 满心跳间隔（SAMPLE_HEARTBEAT_MS）才写一条 —— 否则闲置号会每轮重复落同值行。
 *
 * @param {{ts:number, remaining:number}|null} prev 该号已存的最近一条采样
 * @param {{ts:number, remaining:number}} next 本轮读数（ts 用网关 last_success_at）
 * @returns {boolean} true = 写
 */
export function shouldStoreSample(prev, next) {
    const ts = Number(next?.ts);
    const remaining = numberOrNull(next?.remaining);
    if (!Number.isFinite(ts) || ts <= 0 || remaining === null) {
        return false;
    }
    if (!prev) {
        return true;
    }
    const prevTs = Number(prev?.ts);
    const prevRemaining = numberOrNull(prev?.remaining);
    if (!Number.isFinite(prevTs) || prevTs <= 0 || prevRemaining === null) {
        return true;
    }
    // 同一时刻或更早的读数已经处理过，不重复写
    if (ts <= prevTs) {
        return false;
    }
    if (round4(remaining) !== round4(prevRemaining)) {
        return true;
    }
    return ts - prevTs >= SAMPLE_HEARTBEAT_MS;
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
