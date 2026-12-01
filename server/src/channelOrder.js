import { resolveModelGroup } from '../../shared/modelMeta.js';
import { lookupChannelMeta, isSuspectModel } from '../../shared/channelMeta.js';

/**
 * 打分与排序键口径（服务端唯一实现）。
 *
 * 调度器（scheduler.js）与「模型排序」页（index.js 的 /api/router/ranking）都从这里取，
 * 两边共用同一套函数与同一份池数据，避免页面口径与真实选路对不上。
 */

/**
 * 中转站渠道的能力分扣减：官方直转渠道维持模型原分，其余（中转站 / 渠道未收录 / 存疑）减 5 分。
 * 这样同一个模型在官方直转渠道上天然排在前面；扣减后的分才是调度排序用的「生效分」。
 */
export const RELAY_PENALTY = 5;

/** 允许的渠道优先顺序：capAsc = 小能力模型的渠道先上（新口径）；capDesc = 能力强的先上（老口径，可一键回退）。 */
export const CHANNEL_PRIORITY_MODES = new Set(['capAsc', 'capDesc']);

/**
 * 模型基础能力分：人工配置（键 = 归一化模型 id / 知识库条目键 / 家族前缀，长键优先）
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
        if (meta.bench && Number.isFinite(Number(meta.bench.score))) {
            return Number(meta.bench.score);
        }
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

/** 官方性：官方转发渠道且非存疑模型 = 1（给到的是厂牌原版权重），其余 0（无法确认）。 */
export function officialnessOf(provider, model) {
    const channel = lookupChannelMeta(provider);
    if (!channel || channel.relay !== 'official') {
        return 0;
    }
    return isSuspectModel(channel, model) ? 0 : 1;
}

/**
 * 调度用的生效能力分：模型基础分再按渠道形态调整——
 * 官方直转渠道维持原分，中转站渠道减 RELAY_PENALTY。
 */
export function capabilityScoreOf(provider, model, conf, aliases) {
    const base = baseCapabilityScoreOf(provider, model, conf, aliases);
    if (base === null) {
        return null;
    }
    if (officialnessOf(provider, model) === 1) {
        return base;
    }
    return base - RELAY_PENALTY;
}

/**
 * 实测分（0–100，50 = 中性）的统一算式：样本不足给中性分，权重放大后返回。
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
 * 渠道顺位（跨渠道选路第一键，capAsc 口径）。
 *
 * 口径：把池里每个渠道按「它能提供的最强模型」的基础能力分从小到大排名，
 * 同能力分并列同一顺位号；一个模型能力分都没配的渠道（其他组）排在最后。
 * 用基础分而不是生效分：渠道形态（官方直转 / 中转站）的取舍留给「官方直转」那一键去分，
 * 这里只回答"模型有多强"——弱模型所在渠道先试，强的留兜底。
 *
 * 停用模型不算渠道的能力上限（目录里关了就不该指望它兜底）。
 *
 * @param {Array} pools 池组列表（调度器与排名接口喂同一份输入，算出来的顺位一致）
 * @param {Object} capability modelCapability 配置
 * @param {Object} aliases modelAliases 归类映射
 * @param {Function} isEnabled 判断某渠道某模型是否启用（目录状态）
 * @returns {Map<string, {tier: number, ceilingBase: number|null}>} 渠道 → 顺位号与能力上限
 */
export function computeChannelOrders(pools, capability, aliases, isEnabled = null) {
    const providers = new Set();
    const ceiling = new Map();
    for (const pool of pools ?? []) {
        for (const member of pool.members ?? []) {
            providers.add(member.provider);
            if (isEnabled && !isEnabled(member.provider, member.model)) {
                // 目录停用的模型不参与能力上限，只标记渠道存在
                continue;
            }
            const base = baseCapabilityScoreOf(member.provider, member.model, capability, aliases);
            if (base === null) {
                // 其他组（没配能力分）不参与能力上限，只标记渠道存在
                continue;
            }
            const current = ceiling.get(member.provider);
            if (current === undefined || base > current) {
                ceiling.set(member.provider, base);
            }
        }
    }
    // 能力上限去重后升序编号：同一个能力上限的渠道共用一个顺位号
    const levels = [...new Set(ceiling.values())].sort((left, right) => left - right);
    const tierByLevel = new Map(levels.map((level, index) => [level, index]));
    const otherTier = levels.length;
    const orders = new Map();
    for (const provider of providers) {
        const level = ceiling.get(provider);
        if (level === undefined) {
            orders.set(provider, { tier: otherTier, ceilingBase: null });
            continue;
        }
        orders.set(provider, { tier: tierByLevel.get(level), ceilingBase: level });
    }
    return orders;
}


/**
 * 跨渠道候选比较：调度器选路与「模型排序」页冠军表共用同一个比较器，防两边口径分叉。
 *
 * 候选字段：provider / tier（渠道顺位）/ capScore（生效分）/ observedRank（实测分算式后的值）
 *          / official（0|1）/ cost（本单预估成本，可空）/ poolOrder（池下标）
 *          / sticky / inFlight / lastServedAt
 *
 * capAsc（新口径）：① 渠道顺位升序（小能力模型所在渠道先上）② 实测分降序 ③ 官方直转降序
 *                ④〔成本 prefer〕⑤ 粘性档 ⑥ 在飞 ⑦ 最久没服务 ⑧〔成本 tiebreak〕⑨ 渠道名
 * capDesc（老口径）：① 生效分降序 ② 实测分降序 ③ 官方直转降序 ④〔成本 prefer〕⑤ 池下标
 *                ⑥ 粘性档 ⑦ 在飞 ⑧ 最久没服务 ⑨〔成本 tiebreak〕⑩ 渠道名
 */
export function compareChannelCandidates(left, right, ctx = {}) {
    const mode = ctx.mode === 'capDesc' ? 'capDesc' : 'capAsc';
    const costMode = ctx.costMode ?? 'off';
    const useObserved = ctx.useObserved !== false;

    if (mode === 'capDesc') {
        // 老口径第一键：能力分（生效分）高的先上
        const leftCap = left.capScore ?? -1;
        const rightCap = right.capScore ?? -1;
        if (leftCap !== rightCap) {
            return rightCap - leftCap;
        }
    } else {
        // 新口径第一键：渠道顺位小的先上（弱模型所在渠道先试）
        const leftTier = left.tier ?? Number.MAX_SAFE_INTEGER;
        const rightTier = right.tier ?? Number.MAX_SAFE_INTEGER;
        if (leftTier !== rightTier) {
            return leftTier - rightTier;
        }
    }

    if (useObserved && left.observedRank !== right.observedRank) {
        return right.observedRank - left.observedRank;
    }
    if (left.official !== right.official) {
        return right.official - left.official;
    }
    if (costMode === 'prefer') {
        const leftCost = left.cost ?? Number.POSITIVE_INFINITY;
        const rightCost = right.cost ?? Number.POSITIVE_INFINITY;
        if (leftCost !== rightCost) {
            return leftCost - rightCost;
        }
    }
    if (mode === 'capDesc') {
        // 老口径里渠道顺位是池下标，只在能力分等全平后才比
        const leftOrder = left.poolOrder ?? Number.MAX_SAFE_INTEGER;
        const rightOrder = right.poolOrder ?? Number.MAX_SAFE_INTEGER;
        if (leftOrder !== rightOrder) {
            return leftOrder - rightOrder;
        }
    }
    if (left.sticky !== right.sticky) {
        return left.sticky - right.sticky;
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
