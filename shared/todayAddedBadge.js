import { parseClaimAmount } from './creditDaily.js';

/**
 * 「账号与余额」页「今日 +N」徽章的展示层兼容取值（纯函数，只供展示层调用）。
 *
 * 边界：只做「当前兼容点读不到就落下一个兼容点」的展示层回落，绝不改动
 * `shared/creditDaily.js` 里 `computeDailyAdded` 的余额曲线算法，也不回写台账。
 *
 * 兼容链顺序（上一档取到正数就不再往下走）：
 * 1. `ledgerRow.added`（台账当日新增：余额曲线 / 结算口径）—— 原主口径，文案与悬浮说明保持原样；
 * 2. `ledgerRow.checkin_credit`（台账签到所得）—— `added` 为 0 / null / 缺行时的兼容回落；
 * 3. `makeupItem`（每日签到今日所得，`/api/router/makeup/status` 的 `today.items` 项）—— 前两级无正值时，
 *    仅当 `makeupDate === todayDayKey` 且 `item.status === 'done'` 时，优先取 `item.credit`、
 *    取不到再用 `parseClaimAmount(item.message)` 兜底；通用所有渠道，覆盖无网关余额采样的号；
 * 4. `customEntry`（自定义签到今日结果）—— 仅当 `todayDone === true`、
 *    `lastResult.dayKey` 等于传入的北京当天 `todayDayKey`、`lastResult.credit` 为正数时采用；
 *    调用方须先按 `account.id === gatewayAccountId` 精确匹配好对应账号的项。
 * 四档都取不到正数时返回空 `text`（前端不画徽章，绝不拿 0 冒充）。
 */

/**
 * 取正有限数（大于 0 的有限数字）；null / 空串 / 非数字 / 0 / 负数一律返回 null。
 *
 * @param {*} value 原始值
 * @returns {number|null} 正有限数或 null
 */
function positiveNumberOrNull(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return null;
    }
    if (num <= 0) {
        return null;
    }
    return num;
}

/**
 * 北京当天日期键（YYYY-MM-DD，固定 Asia/Shanghai，不随浏览器本地时区漂移）。
 *
 * @param {number} ts 时间戳毫秒
 * @returns {string} YYYY-MM-DD
 */
export function beijingDayKey(ts) {
    const ms = Number(ts);
    let time = ms;
    if (!Number.isFinite(ms)) {
        time = Date.now();
    }
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date(time));
}

/**
 * 解析「今日 +N」徽章文案与悬浮说明。
 *
 * @param {object} input 输入
 * @param {object|null} [input.ledgerRow] 台账行（含 added / added_kind / checkin_credit / unit）
 * @param {object|null} [input.makeupItem] 每日签到今日项（含 status / credit / message）
 * @param {string} [input.makeupDate] 每日签到状态里的 today.date（YYYY-MM-DD）
 * @param {object|null} [input.customEntry] 自定义签到账号项（含 todayDone / lastResult）
 * @param {string} input.todayDayKey 北京当天日期键（YYYY-MM-DD）
 * @param {(n:number)=>string} [input.formatAmount] 数字格式化函数（默认 String）
 * @returns {{text:string, title:string, source:string}} 徽章文本 / 悬浮说明 / 来源档（added|checkin|makeup|custom|none）
 */
export function resolveTodayAddedBadge(input = {}) {
    let ledgerRow = null;
    if (input.ledgerRow && typeof input.ledgerRow === 'object') {
        ledgerRow = input.ledgerRow;
    }
    let makeupItem = null;
    if (input.makeupItem && typeof input.makeupItem === 'object') {
        makeupItem = input.makeupItem;
    }
    let makeupDate = '';
    if (typeof input.makeupDate === 'string') {
        makeupDate = input.makeupDate;
    }
    let customEntry = null;
    if (input.customEntry && typeof input.customEntry === 'object') {
        customEntry = input.customEntry;
    }
    let todayDayKey = '';
    if (typeof input.todayDayKey === 'string') {
        todayDayKey = input.todayDayKey;
    }
    let formatAmount = String;
    if (typeof input.formatAmount === 'function') {
        formatAmount = input.formatAmount;
    }

    // 单位缺省写「积分」，显式判空不用短路兜底
    let unit = '积分';
    if (ledgerRow) {
        if (ledgerRow.unit !== null && ledgerRow.unit !== undefined && String(ledgerRow.unit).trim() !== '') {
            unit = String(ledgerRow.unit);
        }
    }

    // 第一级：原主口径 added（余额曲线 / 结算），文案与悬浮说明与原展示完全一致
    let rawAdded = null;
    if (ledgerRow) {
        rawAdded = ledgerRow.added;
    }
    const added = positiveNumberOrNull(rawAdded);
    if (added !== null) {
        const lines = [];
        lines.push('今日新增 ' + formatAmount(added) + ' ' + unit);
        if (ledgerRow.checkin_credit !== null && ledgerRow.checkin_credit !== undefined) {
            lines.push('其中签到所得 ' + formatAmount(ledgerRow.checkin_credit) + ' ' + unit);
        }
        lines.push('口径：当日新增 = 余额涨的那部分，含签到 / 赠送 / 充值');
        if (ledgerRow.added_kind === 'fixed') {
            lines.push('Trae CN · Magpie 不写余额采样，当日新增跟 Trae 当天一致（值转借）');
        }
        return {
            text: '今日 +' + formatAmount(added) + ' ' + unit,
            title: lines.join('\n'),
            source: 'added'
        };
    }

    // 第二级：台账签到所得 checkin_credit（例如 MiniMax Code 白天 added=0 但签到所得有值）
    let rawCheckinCredit = null;
    if (ledgerRow) {
        rawCheckinCredit = ledgerRow.checkin_credit;
    }
    const checkinCredit = positiveNumberOrNull(rawCheckinCredit);
    if (checkinCredit !== null) {
        const lines = [];
        lines.push('当前显示：今日签到所得 ' + formatAmount(checkinCredit) + ' ' + unit);
        if (!ledgerRow || ledgerRow.added === null || ledgerRow.added === undefined) {
            lines.push('兼容原因：当日余额新增缺采样或算不出，回落显示签到所得');
        } else {
            lines.push('兼容原因：当日余额新增读数为 ' + formatAmount(ledgerRow.added) + ' ' + unit + '（未捕捉到上涨），回落显示签到所得');
        }
        lines.push('口径说明：签到所得不等于当日余额总新增（当日新增含签到 / 赠送 / 充值）');
        return {
            text: '今日 +' + formatAmount(checkinCredit) + ' ' + unit,
            title: lines.join('\n'),
            source: 'checkin'
        };
    }

    // 第三级：每日签到今日所得（通用所有渠道，覆盖无网关余额采样、台账无行的号）
    if (makeupItem && makeupItem.status === 'done' && makeupDate !== '' && makeupDate === todayDayKey) {
        const parsed = parseClaimAmount(makeupItem.message);
        let credit = positiveNumberOrNull(makeupItem.credit);
        let mUnit = unit;
        let valueSource = '';
        if (parsed && parsed.unit !== null && parsed.unit !== undefined && String(parsed.unit).trim() !== '') {
            mUnit = String(parsed.unit);
        }
        if (credit !== null) {
            valueSource = '签到回执结构化字段 credit';
        } else if (parsed) {
            const parsedAmount = positiveNumberOrNull(parsed.amount);
            if (parsedAmount !== null) {
                credit = parsedAmount;
                valueSource = '签到回执文案解析';
            }
        }
        if (credit !== null) {
            const lines = [];
            lines.push('当前显示：今日签到所得 ' + formatAmount(credit) + ' ' + mUnit);
            lines.push('来源：每日签到今日已签成（取自' + valueSource + '）');
            lines.push('兼容原因：该号在台账无当日新增或签到所得行（如无网关余额采样），回落显示今日签到所得');
            lines.push('口径说明：签到所得不等于当日余额总新增（当日新增含签到 / 赠送 / 充值）');
            return {
                text: '今日 +' + formatAmount(credit) + ' ' + mUnit,
                title: lines.join('\n'),
                source: 'makeup'
            };
        }
    }

    // 第四级：自定义签到今日结果（严格校验当天 dayKey 与成功状态，防拿昨天旧结果冒充今天）
    if (customEntry && customEntry.todayDone === true && customEntry.lastResult) {
        const lastResult = customEntry.lastResult;
        let resultDayKey = '';
        if (typeof lastResult.dayKey === 'string') {
            resultDayKey = lastResult.dayKey;
        }
        const customCredit = positiveNumberOrNull(lastResult.credit);
        if (todayDayKey !== '' && resultDayKey === todayDayKey && customCredit !== null) {
            const lines = [];
            lines.push('当前显示：自定义签到今日积分 ' + formatAmount(customCredit) + ' 积分');
            lines.push('来源：自定义签到（官方今日已领，积分读自今日账单；不进每日签到队列）');
            lines.push('兼容原因：该号在台账无可用余额曲线新增或签到所得，回落显示自定义签到结果');
            return {
                text: '今日 +' + formatAmount(customCredit) + ' 积分',
                title: lines.join('\n'),
                source: 'custom'
            };
        }
    }

    // 四档都没读到正值：不显示徽章，不拿 0 冒充
    return { text: '', title: '', source: 'none' };
}
