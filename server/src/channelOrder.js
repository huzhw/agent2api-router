import { resolveModelGroup } from '../../shared/modelMeta.js';
import { lookupRouteVerdict, ROUTE_PENALTY_RATE } from '../../shared/routeMeta.js';
import { aihotCodingOf } from './aihotLeaderboard.js';

/**
 * 打分与排序键口径（服务端唯一实现）。
 *
 * 调度器（scheduler.js）与「调度排序」页（index.js 的 /api/router/ranking）都从这里取，
 * 两边共用同一套函数与同一份池数据，避免页面口径与真实选路对不上。
 */

/**
 * 渠道形态扣分比例：官转不扣，官渠·自部署 -5%，官渠·转售 -10%，官渠·未证 -12%，无法确认 -15%。
 * 扣减后的分才是调度排序用的「模型评分」；同一个模型在越可信的来源上排得越前。
 * 比例表在 shared/routeMeta.js，前端「权重来源」页共用同一份。
 */

/**
 * 模型基础评分：人工配置（键 = 归一化模型 id / 知识库条目键 / 家族前缀，长键优先）
 * 优先；没配再看知识库权威分（bench），都没有返回 null（归「其他」组）。
 * 归类走 resolveModelGroup（渠道×模型粒度）：架构师配的 modelAliases 优先，没配时与内置猜法完全一致。
 */
export function baseCapabilityScoreOf(provider, model, conf, aliases) {
    const resolved = resolveModelGroup(provider, model, aliases);
    if (!resolved.key) {
        return null;
    }
    const exact = Number(conf[resolved.key]);
    if (Number.isFinite(exact)) {
        return exact;
    }
    const meta = resolved.meta;
    if (meta) {
        const byKey = Number(conf[meta.key]);
        if (Number.isFinite(byKey)) {
            return byKey;
        }
    }
    // 权威参考分 = AIHOT 编程分（归类后的家族名匹配；榜单没收录才回退知识库 bench）
    const aihot = aihotCodingOf(provider, model, aliases);
    if (aihot !== null) {
        return aihot;
    }
    if (meta && meta.bench && Number.isFinite(Number(meta.bench.score))) {
        return Number(meta.bench.score);
    }
    let best = null;
    for (const [key, value] of Object.entries(conf)) {
        const score = Number(value);
        if (!Number.isFinite(score) || !resolved.key.startsWith(key)) {
            continue;
        }
        if (best === null || key.length > best.key.length) {
            best = { key, score };
        }
    }
    return best ? best.score : null;
}

/**
 * 官方性：与「官渠官转」页同一口径（shared/routeMeta.js），只有判定「官转」（direct）才给 1。
 * 官方渠道但上游形态未证（platform）、转售第三方（resale）、无法确认（unknown）一律 0，
 * 避免页面写「上游未证」、调度却按官方加分。
 */
export function officialnessOf(provider, model) {
    return lookupRouteVerdict(provider, model).verdict === 'direct' ? 1 : 0;
}

/**
 * 调度用的模型评分：模型基础分再按渠道形态比例扣减——
 * 官转不扣，官渠·自部署 -5%，官渠·转售 -10%，官渠·未证 -12%，无法确认 -15%。
 * 扣后分保留一位小数（AIHOT 编程分本身带小数）。
 */
export function capabilityScoreOf(provider, model, conf, aliases) {
    const base = baseCapabilityScoreOf(provider, model, conf, aliases);
    if (base === null) {
        return null;
    }
    const verdict = routeVerdictOf(provider, model);
    const rate = ROUTE_PENALTY_RATE[verdict] ?? ROUTE_PENALTY_RATE.unknown;
    return Math.round(base * (1 - rate) * 10) / 10;
}

/** 来源扣掉的分（基础分 × 扣减率，保留一位小数）：排行页小字与悬停用。 */
export function capabilityPenaltyOf(provider, model, conf, aliases) {
    const base = baseCapabilityScoreOf(provider, model, conf, aliases);
    if (base === null) {
        return null;
    }
    const verdict = routeVerdictOf(provider, model);
    const rate = ROUTE_PENALTY_RATE[verdict] ?? ROUTE_PENALTY_RATE.unknown;
    return Math.round(base * rate * 10) / 10;
}

/**
 * 渠道 × 模型的形态判定（direct / selfhost / resale / platform / unknown），
 * 页面「来源类型」列与扣分表共用。
 */
export function routeVerdictOf(provider, model) {
    return lookupRouteVerdict(provider, model).verdict;
}

/**
 * 实测健康分（0–100，50 = 中性）的统一算式：样本不足给中性分，权重放大后返回。
 * observedWeight 是放大系数：0 = 完全不看实测（等价关掉），1 = 原始分。
 * 关掉实测（useObservedMetrics=false）时一律给中性分，排序键也会跳过这一项。
 * 页面上显示的是原始分，排序用的是这个算式后的值——两边同一口径。
 */
export function observedRankOf(metrics, routing, provider, model) {
    if (!metrics || routing.useObservedMetrics === false) {
        return 50;
    }
    const weight = Number(routing.observedWeight);
    const factor = Number.isFinite(weight) ? weight : 1;
    const score = metrics.scoreOf(provider, model)?.score;
    if (!Number.isFinite(score)) {
        return 50;
    }
    return 50 + factor * (score - 50);
}

/**
 * 尝试顺序（跨渠道选路第一键，capAsc 口径）。
 *
 * 口径：每个渠道取「池内启用成员里规格最小的模型」的规格档（maxTier，1 起），
 * 全站去重后从小到大编名次（1 起）：小上下文 / 小输出的渠道先试，能扛大规格的渠道留兜底。
 * 只看规格（上下文 / 输出），不看模型评分——模型好不好用交给后面的键（模型评分 / 实测健康分 / 官方来源）。
 *
 * 两种取法：
 * - 不传 canServe（调度排序页冠军表）：按「渠道家底」取最小档——渠道全部启用成员里规格最小的那个。
 * - 传 canServe（调度器选路）：按「本单可服务条目」取最小档——只数这一单真能接的条目。
 *   渠道靠某个小模型拿到好家底、对本单模型却只有高档条目时，不再占着小档位的坑（2026-12-09 架构师确认）。
 *
 * 没有任何带规格成员的渠道排最后（tier = 档数 + 1，minTier = null）。
 * 停用模型不参与取最小（目录里关了就不算这个渠道的家底）。
 *
 * @param {Array} pools 池组列表（调度器与排名接口喂同一份输入，算出来的顺位一致）
 * @param {Function} isEnabled 判断某渠道某模型是否启用（启用状态）
 * @param {Function|null} [canServe=null] 判断某条目能否服务本单（(provider, member) => boolean）；
 *        传了就在「启用」之上再叠加这道过滤，不传保持渠道家底口径
 * @returns {Map<string, {tier: number, minTier: number|null, minContext: number|null, minOutput: number|null}>}
 */
export function computeChannelOrders(pools, isEnabled = null, canServe = null) {
    const providers = new Set();
    /** provider -> { minTier, minContext, minOutput } */
    const smallest = new Map();
    for (const pool of pools ?? []) {
        for (const member of pool.members ?? []) {
            providers.add(member.provider);
            if (isEnabled && !isEnabled(member.provider, member.model)) {
                // 目录停用的模型不参与取最小，只标记渠道存在
                continue;
            }
            if (canServe && !canServe(member.provider, member)) {
                // 接不了本单的条目（如档位不够）不参与取最小：顺位按「这一单真能接的规格」编
                continue;
            }
            const maxTier = Number(member.maxTier) || 0;
            if (maxTier <= 0) {
                // 没有规格信息的条目不参与取最小
                continue;
            }
            const ctx = Number(member.capabilities?.maxInputTokens) || 0;
            const out = Number(member.capabilities?.maxOutputTokens) || 0;
            const current = smallest.get(member.provider);
            let isSmaller = false;
            if (!current) {
                // 该渠道首条带规格的启用模型
                isSmaller = true;
            } else if (maxTier < current.minTier) {
                // 规格档更小
                isSmaller = true;
            } else if (maxTier === current.minTier && ctx < current.minContext) {
                // 同规格档按上下文更小记录展示值
                isSmaller = true;
            } else if (maxTier === current.minTier && ctx === current.minContext && out < current.minOutput) {
                // 同规格档同上下文按输出更小记录展示值
                isSmaller = true;
            }
            if (isSmaller) {
                smallest.set(member.provider, { minTier: maxTier, minContext: ctx, minOutput: out });
            }
        }
    }
    // 规格档去重后升序编号（1 起）：最小规格档相同的渠道共用一个尝试顺序号
    const levels = [...new Set([...smallest.values()].map(item => item.minTier))].sort((left, right) => left - right);
    const tierByLevel = new Map(levels.map((level, index) => [level, index + 1]));
    const lastTier = levels.length + 1;
    const orders = new Map();
    for (const provider of providers) {
        const picked = smallest.get(provider);
        if (!picked) {
            // 无规格信息的渠道排在最后
            orders.set(provider, { tier: lastTier, minTier: null, minContext: null, minOutput: null });
            continue;
        }
        orders.set(provider, {
            tier: tierByLevel.get(picked.minTier),
            minTier: picked.minTier,
            minContext: picked.minContext,
            minOutput: picked.minOutput
        });
    }
    return orders;
}


/**
 * 跨渠道候选比较：调度器选路与「调度排序」页冠军表共用同一个比较器，防两边口径分叉。
 *
 * 候选字段：provider / tier（尝试顺序，1 起）/ capScore（模型评分）/ observedRank（实测健康分算式后的值）
 *          / official（0|1）/ cost（本单预估成本，可空）/ poolOrder（池下标）
 *          / sticky / inFlight / lastServedAt
 *          / tierRank（梯队内位次，名单顺序 = 优先级，1 起；只有 ctx.tierRankFirst 为真时才当键）
 *
 * capAsc（默认）：① 尝试顺序升序（本单可服务条目的最小规格档小的先试；低档渠道「有实测」且
 *                健康分比高档差到 healthCrossTierGap 阈值以上时，高档越档先试——中性不让位）
 *                ② 模型评分降序
 *                ③ 实测健康分降序 ④ 官方来源降序 ⑤〔成本 prefer〕⑥ 换号档 ⑦ 处理中 ⑧ 最久没服务 ⑨〔成本 tiebreak〕⑩ 渠道名
 * capDesc（老口径）：① 模型评分降序 ② 实测健康分降序 ③ 官方来源降序 ④〔成本 prefer〕⑤ 池下标
 *                ⑥ 换号档 ⑦ 处理中 ⑧ 最久没服务 ⑨〔成本 tiebreak〕⑩ 渠道名
 *
 * ctx.tierRankFirst：候选 / 备选梯队内「名单顺序 = 优先级」，位次小的先上（位次相同再走上面的键）。
 * 正常梯队全是位次 0，这一键等价于不生效，所以调度器可以一直开着；冠军表混着多梯队，不开这一键。
 */
export function compareChannelCandidates(left, right, ctx = {}) {
    const mode = ctx.mode === 'capDesc' ? 'capDesc' : 'capAsc';
    const costMode = ctx.costMode ?? 'off';
    const useObserved = ctx.useObserved !== false;

    // 梯队内位次（候选 / 备选梯队）：名单里靠前的先上场，位次相同再比后面的键
    if (ctx.tierRankFirst === true) {
        const leftRank = Number(left.tierRank) || 0;
        const rightRank = Number(right.tierRank) || 0;
        if (leftRank !== rightRank) {
            return leftRank - rightRank;
        }
    }

    if (mode !== 'capDesc') {
        // 默认口径第一键：尝试顺序小的先上（本单可服务条目的最小规格档小的先试）
        const leftTier = left.tier ?? Number.MAX_SAFE_INTEGER;
        const rightTier = right.tier ?? Number.MAX_SAFE_INTEGER;
        if (leftTier !== rightTier) {
            // 跨档质量兜底（2026-12-09 架构师确认，变体 A）：低档候选「有实测」（非中性）且
            // 实测健康分比高档候选差到阈值以上时，高档先试——实测更好的渠道不被小规格顺位压住。
            // 中性 / 样本不足（observedMeasured=false）不让位：新渠道攒不到样本会被健康老渠道
            // 永久压制，饿死。阈值 routing.healthCrossTierGap（默认 30，0 = 关）。只动先后，不淘汰候选。
            const gap = Number(ctx.healthCrossTierGap);
            if (Number.isFinite(gap) && gap > 0) {
                const low = leftTier < rightTier ? left : right;
                const high = low === left ? right : left;
                if (low.observedMeasured === true
                    && Number.isFinite(high.observedRank) && Number.isFinite(low.observedRank)
                    && high.observedRank - low.observedRank >= gap) {
                    // 高档实测明显更好：高档排前（left 是高档回 -1，否则回 1）
                    return high === left ? -1 : 1;
                }
            }
            return leftTier - rightTier;
        }
    }

    // 同批内（或老口径首位）：模型评分高的先上（避免低分模型在同规格批里压过高分模型）
    const leftCap = left.capScore ?? -1;
    const rightCap = right.capScore ?? -1;
    if (leftCap !== rightCap) {
        return rightCap - leftCap;
    }

    if (useObserved && left.observedRank !== right.observedRank) {
        return right.observedRank - left.observedRank;
    }
    if (left.official !== right.official) {
        return right.official - left.official;
    }
    // 条目规格兜底键（排名页明细行专用；调度器候选 / 冠军表没有这些字段，undefined 全等自动跳过）
    if (left.maxTier !== undefined && right.maxTier !== undefined && left.maxTier !== right.maxTier) {
        return left.maxTier - right.maxTier;
    }
    if (left.contextTokens !== undefined && right.contextTokens !== undefined && left.contextTokens !== right.contextTokens) {
        return left.contextTokens - right.contextTokens;
    }
    if (left.outputTokens !== undefined && right.outputTokens !== undefined && left.outputTokens !== right.outputTokens) {
        return left.outputTokens - right.outputTokens;
    }
    if (costMode === 'prefer') {
        const leftCost = left.cost ?? Number.POSITIVE_INFINITY;
        const rightCost = right.cost ?? Number.POSITIVE_INFINITY;
        if (leftCost !== rightCost) {
            return leftCost - rightCost;
        }
    }
    if (mode === 'capDesc') {
        // 老口径里渠道顺位是池下标，只在模型评分等全平后才比
        const leftOrder = left.poolOrder ?? Number.MAX_SAFE_INTEGER;
        const rightOrder = right.poolOrder ?? Number.MAX_SAFE_INTEGER;
        if (leftOrder !== rightOrder) {
            return leftOrder - rightOrder;
        }
    }
    if (left.sticky !== right.sticky) {
        // 粘性档：0 活跃号直连 / 1 首次激活 / 2 换号，越小越先。
        // null = 「本轮暂不可选」（调度排序页冠军表会传 null 表示不可服务）。
        // 直接相减会让 null 被当成 0（null - 1 === -1），不可选的渠道反而排到可服务的前面；
        // 这里把非数字档压到最后，页面冠军表的名次才与「谁真能接活」一致。
        const leftSticky = Number.isFinite(left.sticky) ? left.sticky : Number.MAX_SAFE_INTEGER;
        const rightSticky = Number.isFinite(right.sticky) ? right.sticky : Number.MAX_SAFE_INTEGER;
        return leftSticky - rightSticky;
    }
    if (left.inFlight !== right.inFlight) {
        return left.inFlight - right.inFlight;
    }
    if (left.lastServedAt !== right.lastServedAt) {
        return left.lastServedAt - right.lastServedAt;
    }
    if (costMode === 'tiebreak') {
        const leftCost = left.cost ?? Number.POSITIVE_INFINITY;
        const rightCost = right.cost ?? Number.POSITIVE_INFINITY;
        if (leftCost !== rightCost) {
            return leftCost - rightCost;
        }
    }
    return left.provider.localeCompare(right.provider);
}
