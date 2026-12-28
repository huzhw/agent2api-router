/**
 * WorkBuddy 的 DeepSeek V4.1 Flash 版本按发版日归类（2026-12-28 加，架构师定）。
 *
 * 网关给 workbuddy 渠道回的上游模型名永远是无版本号的 `deepseek-v4.1-flash`，
 * 但官方按发布日换过三次快照（AIHOT 榜：V4.1 Flash 2026-09-10 / 1017 2026-10-17 / 1214 2026-12-14）。
 * 账本按请求日期把名字换成当时活跃的版本：
 *   2026-10-17 之前            → deepseek-v4.1-flash
 *   2026-10-17 ~ 2026-12-13    → deepseek-v4.1-flash-1017
 *   2026-12-14 起（含）        → deepseek-v4.1-flash-1214
 * 只作用于 provider='workbuddy' 且模型名恰好是 deepseek-v4.1-flash 的行，其它渠道 / 其它模型原样返回。
 */

/** 渠道 id：只对 WorkBuddy 渠道生效 */
const WB_PROVIDER = 'workbuddy';
/** 需要按日期换版本名的模型（网关报的无版本名） */
const WB_BASE_MODEL = 'deepseek-v4.1-flash';

/**
 * 按发版日把 WorkBuddy 的 deepseek-v4.1-flash 换成带版本后缀的名字。
 *
 * @param {string} provider 渠道 id
 * @param {string} model 上游模型名
 * @param {string} dateText 本地日期 YYYY-MM-DD
 * @returns {string} 归一后的模型名（不命中规则时原样返回）
 */
export function wbVersionedModel(provider, model, dateText) {
    if (String(provider || '') !== WB_PROVIDER) {
        return model;
    }
    if (String(model || '') !== WB_BASE_MODEL) {
        return model;
    }
    const date = String(dateText || '');
    if (date >= '2026-12-14') {
        return 'deepseek-v4.1-flash-1214';
    }
    if (date >= '2026-10-17') {
        return 'deepseek-v4.1-flash-1017';
    }
    return model;
}

/** 网关日聚合行里改名撞键时要相加的数值字段 */
const GATEWAY_SUM_FIELDS = [
    'rawRequests', 'rawTokens', 'requests', 'totalTokens', 'okc', 'costMissing',
    'promptTokens', 'completionTokens', 'cachedTokens', 'credit', 'costUsd', 'genMsSum', 'genCompletion'
];

/**
 * 网关日聚合行 → 按 WorkBuddy 版本名归一 + 撞键合并。
 *
 * 改名后同一天同一渠道可能与原本就带版本名的格撞成同一格（网关某天同时报原名与版本名时），
 * 撞了就数值相加、firstTs 取小、lastTs 取大 —— 不合并会让后面循环里后写的一行覆盖前一行。
 *
 * @param {Array<object>} rows 网关日聚合行（d / provider / upstream_model / 各数值列）
 * @returns {Array<object>} 归一后的行
 */
export function remapGatewayDailyRows(rows) {
    const out = new Map();
    for (const row of rows) {
        const model = wbVersionedModel(row.provider, row.upstream_model, row.d);
        const key = `${row.d}|${String(row.provider || '')}|${model}`;
        const hit = out.get(key);
        if (!hit) {
            out.set(key, { ...row, upstream_model: model });
            continue;
        }
        for (const field of GATEWAY_SUM_FIELDS) {
            hit[field] = (Number(hit[field]) || 0) + (Number(row[field]) || 0);
        }
        const first = Number(row.firstTs) || 0;
        if (first > 0 && (Number(hit.firstTs) === 0 || first < Number(hit.firstTs))) {
            hit.firstTs = first;
        }
        const last = Number(row.lastTs) || 0;
        if (last > (Number(hit.lastTs) || 0)) {
            hit.lastTs = last;
        }
    }
    return [...out.values()];
}
