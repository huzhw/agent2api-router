import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expandHome, logLine } from './config.js';
import { beijingClock } from './checkinMakeup.js';
import { resolveModelGroup } from '../../shared/modelMeta.js';
import { resolveProviderAliases } from './channelHistory.js';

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

/** 报表卡每类最多返回多少名（页面只亮前 3，其余进悬停） */
const REPORT_TOP = 5;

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
 * 网关自己跑的自动签到来源（`checkin_records.source`）。
 *
 * 只认白名单：`schedule` 是网关定时主轮，`makeup` 是网关自己的补签轮。
 * 其余（`single` / `manual`）都是走单号签到接口的调用，由 Router 发起或人在网关界面手点，
 * 两者网关都写 `reason='手动签到'`，库里分不开，所以统一算「接口签到」。
 *
 * 网关将来新增来源时**必须同步这里**，否则新来源会被错算成接口签到。
 */
const GATEWAY_AUTO_SOURCES = new Set(['schedule', 'makeup']);

/**
 * 把签到记录折成「今天领了多少」。
 *
 * 去重口径：同一个号今天可能有多行（失败重试、补签再打），只看 row_id 最大的那行
 * —— 那才是它今天的最终状态，避免把重试次数算成领取次数。
 *
 * 分账口径：`gatewayAuto` 按来源直接数（source 是网关自己写的，不用猜）；
 * `manualApi` = 成功数 − gatewayAuto，即走单号接口签上的那些。
 * 两个数相加恒等于 ok，不靠「总数减另一轮进度」反推（那样一轮进度跨天就会全记到网关头上）。
 *
 * @param {Array<{row_id:number, account_id:string, account_name:string, provider:string,
 *   source:string, outcome:string, ok:number|boolean, message:string}>} rows 已按 row_id 倒序排好的记录
 * @returns {{today:{accounts:number, ok:number, pending:number, failed:number,
 *   gatewayAuto:number, manualApi:number},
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
    const today = { accounts: 0, ok: 0, pending: 0, failed: 0, gatewayAuto: 0, manualApi: 0 };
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
            // 按来源真分账：网关自己签的算 gatewayAuto，其余算接口签到
            if (GATEWAY_AUTO_SOURCES.has(String(row.source ?? ''))) {
                today.gatewayAuto += 1;
            }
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
    // 接口签到 = 成功总数 − 网关自动，两个数相加恒等于 ok
    today.manualApi = today.ok - today.gatewayAuto;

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
 * 把网关签到中心（GET /api/checkin-center 的 daily 段）折成渠道卡用的「已签 / 应签」。
 *
 * 口径：doneCount / totalCount 由网关自己算（它判定的支持签到且今天应签的号），
 * 与 checkin_records 的「今天有记录号数」不同 —— 后者在签到主轮还没跑到的渠道上会是 0，
 * 拿来当分母会把「还没来得及签」误判成「全部未签」。
 *
 * @param {{providers:Array<{id:string,totalCount:number,doneCount:number}>,
 *   todayDone:number, todayEligible:number}} center 网关签到中心快照
 * @returns {{todayDone:number, todayEligible:number,
 *   providers:Array<{provider:string,done:number,total:number}>}|null}
 *   没有应签账号的渠道（totalCount = 0）不返回，页面自己标「无签到」；形状不对返回 null
 */
export function summarizeCheckinCenter(center) {
    if (!center || !Array.isArray(center.providers)) {
        return null;
    }
    const providers = [];
    for (const group of center.providers) {
        const provider = String(group?.id ?? '');
        if (!provider) {
            continue;
        }
        const total = Math.max(0, Number(group?.totalCount) || 0);
        if (total <= 0) {
            continue;
        }
        // 网关偶尔可能先写 done 再写 total，夹住上限避免出现「7 / 6」
        const done = Math.min(total, Math.max(0, Number(group?.doneCount) || 0));
        providers.push({ provider, done, total });
    }
    return {
        todayDone: Math.max(0, Number(center.todayDone) || 0),
        todayEligible: Math.max(0, Number(center.todayEligible) || 0),
        providers
    };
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
    // 有成本读数的渠道数：一条计价请求都没有时，成本合计要写 null（未知），不能写 0
    let pricedProviders = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
        const provider = String(row?.provider ?? '');
        if (!provider) {
            continue;
        }
        const costUsd = row.costUsd === null || row.costUsd === undefined ? null : Number(row.costUsd);
        if (costUsd !== null) {
            pricedProviders += 1;
        }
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
    // 一条计价请求都没有（渠道行 cost 全为 null）时成本合计写 null，不把「没读到」画成 0：
    // 原来只判 providers.length === 0，于是「有请求但都没算出成本」会显示 ¥0.00（假数）。
    // 真有成本 0 的渠道（免费模型，cost_usd = 0）不算未定价，照常给 0。
    if (providers.length === 0 || pricedProviders === 0) {
        today.costUsd = null;
        today.costCny = null;
    } else {
        today.costUsd = Math.round(today.costUsd * 1e6) / 1e6;
        today.costCny = usdRate ? Math.round(today.costCny * 1e6) / 1e6 : null;
    }
    return { today, providers };
}

/**
 * 缓存命中率分窗折算（口径照 Agent2API 报表「缓存命中率」卡）：
 * 命中率 = 缓存读取 Token ÷ 输入 Token；上游把两者分开上报时合法地可能超过 100%，
 * 这里不夹取值。窗口内没有输入 Token 时 rate 为 null（页面写「—」，不拿 0 冒充）。
 *
 * @param {{p10:number,c10:number,p1h:number,c1h:number,p24h:number,c24h:number,p7d:number,c7d:number}|null} row
 *   一条 SQL 聚合出的四窗输入 / 命中 Token
 * @returns {{last10m:object|null,last1h:object|null,last24h:object|null,last7d:object|null}|null}
 */
export function summarizeCacheRates(row) {
    if (!row) {
        return null;
    }
    const windowOf = (inputTokens, hitTokens) => {
        const input = Number(inputTokens) || 0;
        const hit = Number(hitTokens) || 0;
        if (input <= 0) {
            return null;
        }
        return { inputTokens: input, hitTokens: hit, rate: hit / input };
    };
    return {
        last10m: windowOf(row.p10, row.c10),
        last1h: windowOf(row.p1h, row.c1h),
        last24h: windowOf(row.p24h, row.c24h),
        last7d: windowOf(row.p7d, row.c7d)
    };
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
 * 解析 request_daily 里的 JSON 数组列（provider_stats / account_stats / model_tokens）。
 * 列被写坏 / 不是数组都按空数组处理，不连累整张报表。
 */
function parseJsonArray(text) {
    try {
        const value = JSON.parse(String(text ?? '[]'));
        return Array.isArray(value) ? value : [];
    } catch {
        return [];
    }
}

/**
 * 账号的渠道：账行自带 provider 优先；没有就查网关账号表；
 * 表里也没有（账号已删）时从账号 id 前缀取（`qwenwork-account-<hash>` → `qwenwork`）。
 * 老式 `渠道|名字` 键不含 -account-，不解析，留空。
 */
function providerOfAccount(item, accountId, accountProviders) {
    const direct = String(item?.provider ?? '');
    if (direct) {
        return direct;
    }
    const mapped = accountProviders.get(accountId);
    if (mapped) {
        return String(mapped);
    }
    const match = String(accountId).match(/^(.+)-account-[0-9a-f]+$/i);
    return match ? match[1] : '';
}

/**
 * 把网关 request_daily（按天聚合的 提供商 / 账号 / 模型统计）折成报表卡读数。
 *
 * 口径照 Agent2API 客户端「报表」页：
 * - 账期 = 全部有账以来（request_daily 现存的行；网关自己按天落，长期保留）；
 * - 排序与占比都按 token；成本用各行 cost_usd 合计，再按面板返回的汇率折人民币；
 * - 模型按家族归并（resolveModelGroup：架构师 modelAliases 优先 → 知识库），
 *   展示官方版本名，原名清单进 aliases 供悬浮说明。
 *
 * @param {Array<object>} rows request_daily 行（date / tokens / requests / cost_usd / 三个 JSON 列）
 * @param {number} rate 美元兑人民币汇率
 * @param {object} aliases 架构师模型归类（routing.modelAliases）
 * @param {Map<string,string>} accountProviders 账号 id → 渠道（网关 accounts 表，补齐老账行缺的 provider）
 * @returns {object|null} 没有账行返回 null，页面写「—」
 */
export function summarizeDailyReport(rows, rate, aliases = {}, accountProviders = new Map()) {
    const list = Array.isArray(rows) ? rows : [];
    if (list.length === 0) {
        return null;
    }
    const usdRate = Number(rate) > 0 ? Number(rate) : null;
    const toCny = (usd) => {
        if (usd === null || usd === undefined || !Number.isFinite(Number(usd)) || !usdRate) {
            return null;
        }
        return Math.round(Number(usd) * usdRate * 1e6) / 1e6;
    };

    const providers = new Map();
    const accounts = new Map();
    const models = new Map();
    const dates = new Set();
    let totalTokens = 0;
    let totalRequests = 0;
    let totalCostUsd = 0;

    for (const row of list) {
        const date = String(row?.date ?? '');
        if (date) {
            dates.add(date);
        }
        totalTokens += Number(row?.tokens) || 0;
        totalRequests += Number(row?.requests) || 0;
        totalCostUsd += Number(row?.cost_usd) || 0;

        for (const item of parseJsonArray(row?.provider_stats)) {
            const provider = String(item?.provider ?? '');
            if (!provider) {
                continue;
            }
            const bucket = providers.get(provider) || { provider, requests: 0, tokens: 0, costUsd: 0 };
            bucket.requests += Number(item?.requests) || 0;
            bucket.tokens += Number(item?.tokens) || 0;
            bucket.costUsd += Number(item?.costUsd) || 0;
            providers.set(provider, bucket);
        }

        for (const item of parseJsonArray(row?.account_stats)) {
            // 账号以 accountId 为准；老行没有 id 时才退回「渠道|名字」
            const accountId = String(item?.accountId ?? '')
                || `${String(item?.provider ?? '')}|${String(item?.accountName ?? '')}`;
            if (!accountId) {
                continue;
            }
            const bucket = accounts.get(accountId) || {
                accountId,
                accountName: String(item?.accountName ?? ''),
                provider: providerOfAccount(item, accountId, accountProviders),
                requests: 0,
                tokens: 0,
                costUsd: 0
            };
            // 老行没带渠道、后面同账号的行带了：用后到的渠道补上，别一直留空
            if (!bucket.provider) {
                bucket.provider = providerOfAccount(item, accountId, accountProviders);
            }
            bucket.requests += Number(item?.requests) || 0;
            bucket.tokens += Number(item?.tokens) || 0;
            bucket.costUsd += Number(item?.costUsd) || 0;
            accounts.set(accountId, bucket);
        }

        for (const item of parseJsonArray(row?.model_tokens)) {
            const rawName = String(item?.model ?? '').trim();
            if (!rawName) {
                continue;
            }
            // 与「模型能力」页同一个归类口径；渠道为空时只走通配条与知识库
            const resolved = resolveModelGroup('', rawName, aliases);
            const key = resolved.key || rawName;
            const label = resolved.meta?.version || rawName;
            const bucket = models.get(key) || { model: label, aliases: [], requests: 0, tokens: 0, costUsd: 0 };
            // 合并进来的上游名留一份清单（与展示名相同的那个不用重复记）
            if (bucket.model !== rawName && !bucket.aliases.includes(rawName)) {
                bucket.aliases.push(rawName);
            }
            bucket.requests += Number(item?.requests) || 0;
            bucket.tokens += Number(item?.tokens) || 0;
            bucket.costUsd += Number(item?.costUsd) || 0;
            models.set(key, bucket);
        }
    }

    // 历史渠道归并：与消耗账本 / 渠道排序同一口径 —— 同一家上游删了主条目、只剩插件条目后，
    // request_daily 的旧行仍挂在旧 id 上；这里把「当前不存在的 id」并到存活 id
    //（存活 = 网关账号表里的 provider），存活渠道永不改归属，账号表读不到就不归并。
    const liveProviders = [...new Set([...accountProviders.values()].map(String).filter(Boolean))];
    const providerAliases = resolveProviderAliases(liveProviders, [...providers.keys()]);
    for (const [from, to] of providerAliases) {
        const source = providers.get(from);
        if (!source) {
            continue;
        }
        const target = providers.get(to) || { provider: to, requests: 0, tokens: 0, costUsd: 0 };
        target.requests += source.requests;
        target.tokens += source.tokens;
        target.costUsd += source.costUsd;
        providers.set(to, target);
        providers.delete(from);
    }

    /** 占比按 token 算（与报表页一致），保留一位小数 */
    const shareOf = (tokens) => (totalTokens > 0
        ? Math.round((Number(tokens) / totalTokens) * 1000) / 10
        : 0);
    /** 统一收尾：折人民币 + 占比 + 按 token 降序，只留前 REPORT_TOP 名 */
    const finish = (map) => [...map.values()]
        .filter(item => Number(item.tokens) > 0 || Number(item.requests) > 0)
        .map(item => ({
            ...item,
            costCny: toCny(item.costUsd),
            share: shareOf(item.tokens)
        }))
        .sort((left, right) => Number(right.tokens) - Number(left.tokens)
            || Number(right.requests) - Number(left.requests))
        .slice(0, REPORT_TOP);

    return {
        since: [...dates].sort()[0] ?? null,
        days: dates.size,
        totalTokens,
        totalRequests,
        totalCostUsd: Math.round(totalCostUsd * 1e6) / 1e6,
        totalCostCny: toCny(totalCostUsd),
        providers: finish(providers),
        accounts: finish(accounts),
        models: finish(models)
    };
}

/**
 * 创建总览读数模块。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（读 gateway.dbFile）
 * @param {object} [options.pool] 本机账本所在的 MySQL 连接池（routingStore.pool，同库不同表）；
 *   只用来读 agent2api_usage_daily 的「近 7 天缓存 token 合计」—— 网关明细表按它自己的保留期
 *   滚动（2026-12-03 起 3 天），7 天窗口在那边已经凑不齐，得从永久日汇总里取。只读，绝不写。
 */
export function createOverviewBrief({ config, pool = null }) {
    const dbFile = expandHome(config.gateway.dbFile);
    let lastLoggedError = '';

    /**
     * 统一只读入口：库不存在 / 读失败都返回 null，调用方写「—」。
     *
     * 每次调用单独打开再关闭（与 gatewayDb 同一规矩）：网关在 Windows 上会把只读句柄
     * 变成一个文件锁，长句柄开着时网关重建 / 从备份恢复 agent2api.db 会 EBUSY 删不掉
     * （node:sqlite 实测：只读句柄未关时 unlink 报 EBUSY；WAL 下不影响它自己的写入，
     *  也不会读到旧快照，问题只在文件被占用）。
     */
    function read(run) {
        if (!fs.existsSync(dbFile)) {
            return null;
        }
        let handle = null;
        try {
            handle = new DatabaseSync(dbFile, { readOnly: true });
            const result = run(handle);
            lastLoggedError = '';
            return result;
        } catch (error) {
            if (error.message !== lastLoggedError) {
                lastLoggedError = error.message;
                logLine('overview', `总览读数只读失败：${error.message}`);
            }
            return null;
        } finally {
            try {
                handle?.close();
            } catch {
                // 关不掉不影响查询结果
            }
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
    function snapshot(rate, cache7d = null) {
        const clock = beijingClock();
        // 签到记录用网关自己的 date 字段（它按本地日写），与补签名单同一口径。
        // source 必读：网关自动签到（schedule / makeup）与走接口签的（single / manual）要分开算，
        // 不读 source 就只能靠减法反推，一轮进度跨天就会把活全记到网关头上。
        const checkinRows = read(handle => handle.prepare(
            `SELECT row_id, account_id, account_name, provider, source, outcome, ok, message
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
        // 缓存命中率：短窗（10 分钟 / 1 小时 / 24 小时）一条 SQL 扫网关明细表，每个窗口按 CASE 分桶，避免多次查库。
        // 「近 7 天」窗口不在这里算：网关明细表按它自己的保留期滚动（2026-12-03 起 3 天），7 天在那边凑不齐 ——
        // 那两个窗口走面板的永久日汇总（cache7d()），口径差异见那里的注释。
        const now = Date.now();
        const cacheRows = read(handle => handle.prepare(
            `SELECT
                    SUM(CASE WHEN ts >= ? THEN prompt_tokens ELSE 0 END) p10,
                    SUM(CASE WHEN ts >= ? THEN cache_read_tokens ELSE 0 END) c10,
                    SUM(CASE WHEN ts >= ? THEN prompt_tokens ELSE 0 END) p1h,
                    SUM(CASE WHEN ts >= ? THEN cache_read_tokens ELSE 0 END) c1h,
                    SUM(prompt_tokens) p24h,
                    SUM(cache_read_tokens) c24h
               FROM requests
              WHERE ts >= ? AND ${PROD_COND}`
        ).get(
            now - 10 * 60 * 1000, now - 10 * 60 * 1000,
            now - 60 * 60 * 1000, now - 60 * 60 * 1000,
            now - 24 * 60 * 60 * 1000
        ));
        // 报表卡：网关按天落好的 提供者 / 账号 / 模型统计（长期保留，账期 = 全部有账以来）
        const reportRows = read(handle => handle.prepare(
            `SELECT date, requests, tokens, cost_usd, provider_stats, account_stats, model_tokens
               FROM request_daily
              ORDER BY date`
        ).all());
        // 账号表 id → 渠道：request_daily 里的老账行可能没记 provider，用它对回来
        const accountRows = read(handle => handle.prepare(
            'SELECT id, provider FROM accounts'
        ).all());
        const accountProviders = new Map(
            (accountRows ?? []).map(row => [String(row.id), String(row.provider ?? '')])
        );
        return {
            at: Date.now(),
            date: clock.date,
            checkin: checkinRows ? summarizeCheckin(checkinRows) : null,
            usage: usageRows ? summarizeUsage(usageRows, rate) : null,
            // 近 7 天窗口用面板日汇总的数（cache7d）；拿不到就不给这个窗口（页面写「—」），
            // 绝不拿网关明细里仅剩的 3 天冒充 7 天。
            cacheRates: summarizeCacheRates(cacheRows
                ? { ...cacheRows, ...(cache7d ?? {}) }
                : (cache7d ?? null)),
            report: reportRows
                ? summarizeDailyReport(reportRows, rate, config.routing?.modelAliases ?? {}, accountProviders)
                : null
        };
    }

    /**
     * 近 7 个自然日的缓存 token 合计 —— 从本机永久日汇总表读。
     *
     * 为什么不用网关明细表：网关的 requests 按它自己的保留期滚动（2026-12-03 起 3 天），
     * 「近 7 天」在那边只剩 3 天，标着 7 天却只算 3 天 —— 数字看着差不多，口径是错的。
     * 本机日汇总（agent2api_usage_daily）永久保留，7 天必在 day 行里（口径：当月 + 上月都留 day 行）。
     *
     * 口径差异（跟网关明细口径比）：
     *   ① 自然日（今天往前 6 天起）而不是滚动 7×24 小时；
     *   ② 今天那行是每小时同步的快照，最多滞后 1 小时。
     * 其余一致：日汇总同样是生产口径（在途行 status=0 与测试行 is_test=1 都不计）。
     *
     * 读不到（库没起 / 没给 pool）返回 null：调用方把「近 7 天」写「—」，
     * 不退回网关明细那 3 天（那正是要修的毛病）。
     */
    async function cache7d() {
        if (!pool) {
            return null;
        }
        try {
            // 本机自然日：近 7 天 = 今天往前 6 天起（与面板 dayjs().startOf('day') 同一台机器同一时区）
            const now = new Date();
            const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
            const from = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-${String(start.getDate()).padStart(2, '0')}`;
            const [rows] = await pool.query(
                `SELECT COALESCE(SUM(prompt_tokens), 0) p7d, COALESCE(SUM(cached_tokens), 0) c7d
                   FROM agent2api_usage_daily
                  WHERE period = 'day' AND stat_date >= ?`,
                [from]
            );
            const row = rows?.[0];
            if (!row) {
                return null;
            }
            return { p7d: Number(row.p7d) || 0, c7d: Number(row.c7d) || 0 };
        } catch (error) {
            if (error.message !== lastLoggedError) {
                lastLoggedError = error.message;
                logLine('overview', `面板日汇总读不到，近 7 天缓存命中率写「—」：${error.message}`);
            }
            return null;
        }
    }

    return { snapshot, cache7d, gatewayRate };
}
