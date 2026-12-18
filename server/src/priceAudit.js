/**
 * 价格计算诊断（只读）：把「账本里算不出价 / 算出来的价对不对」摊开给页面看。
 *
 * 为什么要有它：账本的金额来自 AIHOT 官方价表（router_aihot_model），而模型名是
 * 渠道自己写的（sn- 前缀、-max 推理档、-450K 上下文档位…），两边对不上就记「未计价」。
 * 缺一个核对入口，未计价的条数只会在账本里默默变多，没人说得出卡在哪一步。
 *
 * 三套口径互不相同，本页分别列开（不要混成一套）：
 *   ① 调度比价   —— 网关模型目录的 pricing（按「渠道 × 模型」），只用于选路排序与价格上限；
 *   ② 账本计价   —— AIHOT 官方价表（router_aihot_model），入库时算好冻结（cost_cny_aihot）；
 *   ③ 调度评分   —— AIHOT 编程分 → 知识库 bench → 无分（与价格无关，只在别处展示）。
 *
 * 数据来源：
 *   · 账本侧（MySQL agent2api_usage_daily）：按「日期 × 渠道 × 上游模型」聚合的
 *     调用数、已算金额（cost_cny_aihot）、未计价条数（unpriced_count）；
 *   · 活水侧（网关 SQLite requests）：今天的实时读数；
 *   · 目录侧（接入层快照）：每个「渠道 × 模型」自己申报的价格。
 *
 * 判定分两类，页面分组展示，不混在一起：
 *   · 未计价（unpriced）：账本里算不出官方价 —— 真缺口，金额少算了；
 *   · 报价不同（diffPrice）：算得出，但渠道目录自己报的价与 AIHOT 榜价不一样 ——
 *     多半是渠道自己的折扣或加价，不是错误，单独列出免得当成 bug。
 */

import { PROD_COND, PEAK_COND } from './gatewayDb.js';

/** 聚合口径：一天起（今天零点）到明天的毫秒时间戳。 */
function dayStartMs(value = new Date()) {
    const date = new Date(value);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
}

/**
 * 数字取值：拿不到就是 0。
 */
function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

/**
 * 一格账（渠道 × 模型）的口径：
 *   requests  调用次数
 *   cost      已算出的 AIHOT 官方价金额（元）
 *   unpriced  算不出价的次数（单列，不混进金额）
 */
function emptyCell() {
    return { requests: 0, cost: 0, unpriced: 0, tokens: 0 };
}

/**
 * 合并两格账（历史 + 活水）。
 */
function mergeCell(base, extra) {
    base.requests += num(extra.requests);
    base.cost += num(extra.cost);
    base.unpriced += num(extra.unpriced);
    base.tokens += num(extra.tokens);
    return base;
}

/**
 * 造一张「价格计算诊断」读数。
 *
 * @param {object} options
 * @param {object} options.pool MySQL 连接池（daily_panel）
 * @param {object} options.gateway 网关库读入口（createGatewayDb 的返回，带 withDb）
 * @param {object} options.accessHub 接入层（拿各接入的模型目录与渠道计价）
 * @param {object} options.aihot AIHOT 计价器（createAihotCost 的返回，带 resolvePrice）
 * @param {object} [options.log] 日志函数
 * @returns {Promise<object>} 诊断读数
 */
export async function buildPriceAudit({ pool, gateway, accessHub, aihot, log = () => {} }) {
    const q = async (sql, params = []) => {
        const [rows] = await pool.query(sql, params);
        return rows;
    };

    // ── ① 账本侧：历史日行（今天以前，账本已定格） ─────────────────────────────
    const today = dayStartMs();
    const todayText = new Date(today).toISOString().slice(0, 10);
    let historyRows = [];
    try {
        historyRows = await q(
            `SELECT provider, upstream_model,
              SUM(requests) requests, SUM(cost_cny_aihot) cost, SUM(unpriced_count) unpriced,
              SUM(total_tokens) tokens
             FROM agent2api_usage_daily
             WHERE period = 'day' AND stat_date < ?
             GROUP BY provider, upstream_model`,
            [todayText]
        );
    } catch (error) {
        log(`[price-audit] 读历史账本失败：${error?.message || error}`);
    }

    // ── ② 活水侧：今天网关库现算（账本今天那行是快照，实时性差） ────────────────
    let liveRows = [];
    let liveError = '';
    try {
        liveRows = gateway.withDb((db) => db.prepare(
            `SELECT COALESCE(provider, '') provider, COALESCE(upstream_model, '') upstream_model,
              COUNT(*) requests, SUM(total_tokens) tokens,
              SUM(prompt_tokens) promptTokens, SUM(completion_tokens) completionTokens,
              SUM(cache_read_tokens) cachedTokens,
              SUM(CASE WHEN ${PEAK_COND} THEN prompt_tokens ELSE 0 END) promptPeak,
              SUM(CASE WHEN ${PEAK_COND} THEN completion_tokens ELSE 0 END) completionPeak,
              SUM(CASE WHEN ${PEAK_COND} THEN cache_read_tokens ELSE 0 END) cachePeak
             FROM requests WHERE ts >= ? AND ts < ? AND ${PROD_COND}
             GROUP BY provider, upstream_model`
        ).all(today, today + 24 * 60 * 60 * 1000));
    } catch (error) {
        liveError = error?.message || String(error);
        log(`[price-audit] 读网关活水失败：${liveError}`);
    }

    // ── ③ 合并成「渠道 × 模型」的账格 ─────────────────────────────────────────
    /** key = provider|model → 账格 */
    const cells = new Map();
    const cellOf = (provider, model) => {
        const key = `${provider}|${model}`;
        if (!cells.has(key)) {
            cells.set(key, { provider, model, ...emptyCell(), liveRequests: 0 });
        }
        return cells.get(key);
    };
    for (const row of historyRows) {
        const cell = cellOf(String(row.provider || ''), String(row.upstream_model || ''));
        mergeCell(cell, row);
    }
    for (const row of liveRows) {
        const cell = cellOf(String(row.provider || ''), String(row.upstream_model || ''));
        cell.liveRequests = num(row.requests);
        cell.requests += num(row.requests);
        cell.tokens += num(row.tokens);
        // 今天这格的钱还没进账本列（账本每小时才同步），金额这里现算 ——
        // 与账本同步用的是同一套计价器与同一套峰谷口径。
        const priced = await aihot.resolvePrice(cell.model);
        cell.match = priced.match;
        cell.matchedKey = priced.matchedKey;
        cell.matchedModel = priced.matchedModel;
        cell.candidates = priced.candidates;
        cell.price = priced.price;
        if (priced.price) {
            // DeepSeek 按峰 / 谷两组 token 分别算（峰价、谷价）；其余模型两组按同一基准价
            const promptTokens = num(row.promptTokens);
            const completionTokens = num(row.completionTokens);
            const cachedTokens = num(row.cachedTokens);
            const promptPeak = num(row.promptPeak);
            const completionPeak = num(row.completionPeak);
            const cachePeak = num(row.cachePeak);
            const cost = await aihot.costOfSplit(
                cell.model,
                {
                    prompt_tokens: promptPeak,
                    completion_tokens: completionPeak,
                    cached_tokens: cachePeak
                },
                {
                    prompt_tokens: Math.max(0, promptTokens - promptPeak),
                    completion_tokens: Math.max(0, completionTokens - completionPeak),
                    cached_tokens: Math.max(0, cachedTokens - cachePeak)
                },
                String(row.provider || '')
            );
            if (cost) {
                cell.cost += num(cost.cny);
            } else {
                cell.unpriced += num(row.requests);
            }
        } else {
            cell.unpriced += num(row.requests);
        }
    }
    // 历史行的「能不能算价」也要判一次（活水只覆盖今天）
    for (const cell of cells.values()) {
        if (cell.match) {
            continue;
        }
        const priced = await aihot.resolvePrice(cell.model);
        cell.match = priced.match;
        cell.matchedKey = priced.matchedKey;
        cell.matchedModel = priced.matchedModel;
        cell.candidates = priced.candidates;
        cell.price = priced.price;
    }

    // ── ④ 目录侧：渠道自己申报的价格（用于对照 AIHOT 榜价） ───────────────────
    /**
     * 目录价索引：键 = 「provider|model」。
     * 目录里的 provider 是复合键（agent2api::autoclaw），账本里的 provider 是裸渠道 id
     * （autoclaw）—— 两种写法都登记一份，按账本的写法能查到。
     */
    const catalogPricing = new Map();
    try {
        const snapshot = accessHub.snapshot();
        for (const provider of snapshot?.modelCatalog?.providers ?? []) {
            const providerId = String(provider?.id ?? '');
            const bare = providerId.includes('::') ? providerId.slice(providerId.indexOf('::') + 2) : providerId;
            for (const model of provider.models ?? []) {
                const modelId = String(model?.id ?? '');
                catalogPricing.set(`${providerId}|${modelId}`, model.pricing ?? null);
                if (bare && bare !== providerId) {
                    catalogPricing.set(`${bare}|${modelId}`, model.pricing ?? null);
                }
            }
        }
    } catch (error) {
        log(`[price-audit] 读模型目录失败：${error?.message || error}`);
    }

    // ── ⑤ 逐格判定并归类 ──────────────────────────────────────────────────────
    /**
     * 两类「未计价」要分开，别混成一句「算不出价」：
     *   · stillUnpriced —— 现在按规则**仍然**算不出价（match=none）：真缺口，金额永远少算；
     *   · staleUnpriced —— 现在算得出，但历史行里冻着一段 unpriced_count：
     *     那段是规则修好之前入账时算不出的，金额已经少算了，要跑一次回填脚本才能补回来。
     */
    const stillUnpriced = [];
    const staleUnpriced = [];
    const diffPrice = [];
    const fallback = [];
    let totalRequests = 0;
    let totalCost = 0;
    let totalUnpriced = 0;

    for (const cell of cells.values()) {
        if (cell.requests <= 0) {
            continue;
        }
        totalRequests += cell.requests;
        totalCost += num(cell.cost);
        totalUnpriced += cell.unpriced;

        // 目录价（渠道自己报的）；目录里没有这一条就没有报价可比
        const pricing = catalogPricing.get(`${cell.provider}|${cell.model}`) ?? null;
        const catalogInput = num(pricing?.input);
        const catalogOutput = num(pricing?.output);
        const catalogHasPrice = pricing?.priced === true && (catalogInput > 0 || catalogOutput > 0);

        const item = {
            provider: cell.provider,
            model: cell.model,
            requests: cell.requests,
            tokens: cell.tokens,
            costCny: Number(num(cell.cost).toFixed(6)),
            unpriced: cell.unpriced,
            match: cell.match || 'none',
            matchedKey: cell.matchedKey || '',
            matchedModel: cell.matchedModel || '',
            candidates: cell.candidates || [],
            // AIHOT 榜价（谷时价，每百万 token）
            aihotInput: cell.price?.input ?? null,
            aihotOutput: cell.price?.output ?? null,
            aihotCache: cell.price?.cache ?? null,
            // 渠道目录价（每百万 token）
            catalogInput: catalogHasPrice ? catalogInput : null,
            catalogOutput: catalogHasPrice ? catalogOutput : null,
            catalogSource: catalogHasPrice ? String(pricing?.source || '') : ''
        };

        // 未计价：这格有调用但有一部分次数没算出价
        if (item.unpriced > 0) {
            if (item.match === 'none') {
                // 现在也算不出：这格是彻底算不出价（榜上没这个模型名）
                stillUnpriced.push(item);
            } else {
                // 现在算得出，但历史行冻着旧规则下的未计价数 —— 规则修好后没回填
                staleUnpriced.push(item);
            }
        }
        // 兜底命中：靠别名 / 倍率推出来的价，不是直接命中榜上那一行
        if (item.match === 'alias' || item.match === 'derive') {
            fallback.push(item);
        }
        // 报价不同：两套价都在，但不相等（渠道折扣 / 加价，不是错误）
        if (item.match !== 'none' && catalogHasPrice) {
            const inputDiff = Math.abs(catalogInput - num(item.aihotInput)) > 1e-6;
            const outputDiff = Math.abs(catalogOutput - num(item.aihotOutput)) > 1e-6;
            if (inputDiff || outputDiff) {
                diffPrice.push(item);
            }
        }
    }

    const byRequests = (left, right) => right.requests - left.requests;
    stillUnpriced.sort(byRequests);
    staleUnpriced.sort(byRequests);
    diffPrice.sort(byRequests);
    fallback.sort(byRequests);

    return {
        ok: true,
        at: Date.now(),
        liveError,
        summary: {
            models: cells.size,
            requests: totalRequests,
            costCny: Number(totalCost.toFixed(6)),
            unpriced: totalUnpriced,
            stillUnpriced: stillUnpriced.length,
            staleUnpriced: staleUnpriced.length,
            diffPriceModels: diffPrice.length,
            fallbackModels: fallback.length
        },
        stillUnpriced,
        staleUnpriced,
        diffPrice,
        fallback
    };
}
