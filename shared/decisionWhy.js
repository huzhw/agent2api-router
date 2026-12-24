/**
 * 决策弹窗「为啥选它 / 输在哪」解释器（服务端与前端共用）。
 *
 * 口径锚死 server/src/channelOrder.js 的 compareChannelCandidates（capAsc 默认口径）：
 * ⓪ 梯队内位次（候选 / 备选梯队：名单顺序 = 优先级，1 起）
 * ① 尝试顺序升序（1 起，渠道内最小启用模型的上下文/输出规格档）② 模型评分降序 ③ 实测健康分降序
 * ④ 官方来源降序 ⑤〔成本 prefer〕⑥ 粘性档 ⑦ 处理中 ⑧ 最久没服务 ⑨〔成本 tiebreak〕⑩ 渠道名。
 * 服务端改排序时两边同步改；快照缺字段时解释降级为「—」，不编造。
 */

import { describeReason } from './switchReasons.js';

/** 换号档短语（与 SwitchLog.vue stickyText 同口径）。 */
function stickyText(sticky) {
    if (sticky === 0) {
        return '0 活跃号直连';
    }
    if (sticky === 1) {
        return '1 首次激活';
    }
    if (sticky === 2) {
        return '2 换号';
    }
    return String(sticky);
}

/** 实测健康分短语：50 = 没数据（中性分），要跟真跑出来的分区分开。 */
function observedPhrase(item) {
    if (item.observed === null || item.observed === undefined) {
        return null;
    }
    if (Number(item.observed) === 50) {
        return '实测健康分 50（样本不足按中性算）';
    }
    return `实测健康分 ${item.observed}`;
}

/** 同档候选里挑出「实测健康分比选中行低」的那些（挑不出来返回空数组）。 */
function lowerObsOthers(picked, sameTier) {
    if (picked.observed === null || picked.observed === undefined) {
        return [];
    }
    return sameTier.filter(row =>
        row.observed !== null && row.observed !== undefined &&
        Number(row.observed) < Number(picked.observed)
    );
}

/**
 * 梯队内位次短语（候选 / 备选梯队）：名单顺序 = 优先级，靠前的先上。
 * 正常梯队位次为 0 → 返回 null（这一键不参与）。
 */
function tierRankPhrase(item) {
    const rank = Number(item?.tierRank) || 0;
    if (rank <= 0) {
        return null;
    }
    return `梯队位次 ${rank}`;
}

/** 选中行：赢在哪一把钥匙。 */
function explainPicked(picked, all, labelOf) {
    const name = labelOf(picked);
    // 梯队内位次是第一键：位次小的先上（同位次才看下面的键）
    const rank = tierRankPhrase(picked);
    const sameRank = all.filter(row =>
        row !== picked && !row.picked &&
        (Number(row.tierRank) || 0) === (Number(picked.tierRank) || 0)
    );
    if (rank) {
        if (sameRank.length > 0) {
            return `${rank}（名单顺序 = 优先级），同位次 ${sameRank.length} 家里它排最前`;
        }
        return `${rank}（名单顺序 = 优先级），它排最前`;
    }
    const sameTier = all.filter(row =>
        row !== picked && !row.picked &&
        row.tier !== null && row.tier !== undefined &&
        picked.tier !== null && picked.tier !== undefined &&
        row.tier === picked.tier
    );
    const tier = picked.tier === null || picked.tier === undefined ? null : `顺位 ${picked.tier}`;
    const obs = observedPhrase(picked);
    const lower = lowerObsOthers(picked, sameTier);
    if (obs && lower.length > 0) {
        const names = lower.slice(0, 3).map(labelOf).join('、');
        const prefix = tier ? `${tier}，同档 ${sameTier.length} 家里` : `同档 ${sameTier.length} 家里`;
        return `${prefix}它的${obs}，最高（${names} 更低）`;
    }
    if (obs && sameTier.length > 0) {
        const prefix = tier ? `${tier}，同档 ${sameTier.length} 家里` : `同档 ${sameTier.length} 家里`;
        return `${prefix}它的${obs}`;
    }
    if (tier) {
        return `${tier}，同档 ${sameTier.length} 家里它排最前`;
    }
    return `${name} 是可用候选里排最前的一个`;
}

/** 落选行：输在哪一把钥匙（从第一把往后找第一个比不过的点）。 */
function explainLoser(item, picked, labelOf) {
    // ⓿ 梯队内位次（名单顺序 = 优先级）：位次比选中行大 → 「没轮到比」
    const itemRank = Number(item?.tierRank) || 0;
    const pickedRank = Number(picked?.tierRank) || 0;
    if (itemRank > 0 && pickedRank > 0 && itemRank > pickedRank) {
        return `梯队位次 ${itemRank}，没轮到比（选中行位次 ${pickedRank} 更靠前）`;
    }
    // ① 尝试顺序（渠道内最小模型规格档）：顺位比选中行大 → 「没轮到比」
    if (item.tier !== null && item.tier !== undefined &&
        picked.tier !== null && picked.tier !== undefined &&
        item.tier > picked.tier) {
        return `尝试顺序 ${item.tier}，没轮到比（选中行尝试顺序 ${picked.tier} 更靠前）`;
    }
    // ② 模型评分：同规格批里模型评分更低
    const itemCap = item.capScore ?? -1;
    const pickedCap = picked.capScore ?? -1;
    if (itemCap < pickedCap) {
        const mine = item.capScore === null || item.capScore === undefined ? '其他组' : String(item.capScore);
        return `同档模型评分更低：${mine} < ${labelOf(picked)} ${picked.capScore}`;
    }
    // ③ 实测健康分
    if (item.observed !== null && item.observed !== undefined &&
        picked.observed !== null && picked.observed !== undefined &&
        Number(item.observed) < Number(picked.observed)) {
        const mine = observedPhrase(item);
        const its = picked.observed === 50 ? '50（中性）' : String(picked.observed);
        return `同档实测健康分更低：${mine} < ${labelOf(picked)} ${its}`;
    }
    // ④ 官方性
    if ((item.official ?? 0) < (picked.official ?? 0)) {
        return '同档但不是官方来源（选中行是官方）';
    }
    // ⑥ 粘性档
    if (Number.isFinite(item.sticky) && Number.isFinite(picked.sticky) && item.sticky > picked.sticky) {
        return `换号档靠后：${stickyText(item.sticky)} 比选中行 ${stickyText(picked.sticky)} 更费`;
    }
    // ⑦ 处理中
    if (Number.isFinite(item.inFlight) && Number.isFinite(picked.inFlight) && item.inFlight > picked.inFlight) {
        return `处理中 ${item.inFlight} 比选中行 ${picked.inFlight} 多`;
    }
    return '同档并列，最后按最久没服务 / 渠道名输了';
}

/**
 * 算一条候选「赢在哪 / 输在哪」。
 * @param {Object} item 候选快照行（provider/model/tier/observed/official/sticky/inFlight/picked）
 * @param {Array} all 全部候选（按最终名次排好）
 * @param {Function} [labelOf] 渠道显示名转换（缺省用 provider id）
 * @returns {string|null} 一句话解释；快照缺关键字段时返回 null（页面显示 —）
 */
export function explainCandidate(item, all, labelOf = row => row.provider) {
    const list = Array.isArray(all) ? all : [];
    const picked = list.find(row => row.picked) ?? list[0];
    if (!picked) {
        return null;
    }
    if (item === picked || item.picked) {
        return explainPicked(picked, list, labelOf);
    }
    return explainLoser(item, picked, labelOf);
}

/**
 * 弹窗「为啥选它」小结：讲完整链条（谁被挡在外面 → 同档怎么比 → 定的哪把钥匙）。
 * @param {Array} candidates 候选快照（按最终名次）
 * @param {Array} rejected 被排除的渠道快照（provider/reason/detail）
 * @returns {Array<string>} 每行一句话；空数组 = 快照缺数据不显示
 */
export function explainSummary(candidates, rejected, labelOf = row => row.provider) {
    const list = Array.isArray(candidates) ? candidates : [];
    const picked = list.find(row => row.picked) ?? list[0];
    if (!picked) {
        return [];
    }
    const lines = [];
    const name = labelOf(picked);
    // 梯队内位次（候选 / 备选梯队）：名单顺序 = 优先级，是第一键
    const rank = tierRankPhrase(picked);
    const sameRank = list.filter(row =>
        row !== picked && !row.picked &&
        (Number(row.tierRank) || 0) === (Number(picked.tierRank) || 0)
    );
    const sameTier = list.filter(row =>
        row !== picked && !row.picked &&
        row.tier !== null && row.tier !== undefined &&
        picked.tier !== null && picked.tier !== undefined &&
        row.tier === picked.tier
    );
    // ① 它为什么有资格进候选、② 同档怎么比、③ 被挡在外面的有哪些
    const head = [`选中 ${name}`];
    if (rank) {
        head.push(`${rank}（名单顺序 = 优先级）`);
    }
    if (picked.tier !== null && picked.tier !== undefined) {
        head.push(`顺位 ${picked.tier}`);
    }
    const obs = observedPhrase(picked);
    if (rank) {
        // 梯队内位次定了先后：同位次才比健康分
        if (obs && sameRank.length > 0) {
            const lower = lowerObsOthers(picked, sameRank);
            if (lower.length > 0) {
                head.push(`同位次 ${sameRank.length} 家里它的${obs}，最高`);
            } else {
                head.push(`同位次 ${sameRank.length} 家里它的${obs}`);
            }
        } else if (obs) {
            head.push(obs);
        }
    } else if (obs && sameTier.length > 0) {
        const lower = lowerObsOthers(picked, sameTier);
        if (lower.length > 0) {
            head.push(`同档 ${sameTier.length} 家里它的${obs}，最高`);
        } else {
            head.push(`同档 ${sameTier.length} 家里它的${obs}`);
        }
    } else if (obs) {
        head.push(obs);
    }
    lines.push(head.join('，'));
    // 被排除的渠道：按原因合并成人话
    const groups = new Map();
    for (const item of rejected ?? []) {
        const key = item.reason ?? 'unknown';
        groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    if (groups.size > 0) {
        const parts = [...groups.entries()]
            .sort((left, right) => right[1] - left[1])
            .map(([reason, count]) => `${describeReason(reason)} ${count} 个`);
        lines.push(`没进候选的渠道：${parts.join('；')}（明细见下方「谁被排除了」）。`);
    }
    return lines;
}
