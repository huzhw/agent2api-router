/**
 * 渠道梯队判据（前后端同一份）：正常 → 候选 → 备选。
 *
 * 三档：
 * - `normal`   正常梯队：不在任何名单里的渠道，平时就参与选路；
 * - `candidate` 候选梯队（第二梯队）：名单在 `routing.candidateProviders`；
 * - `backup`   备选梯队（第三梯队）：名单在 `routing.backupProviders`。
 *
 * 名单**顺序即优先级**：同一梯队内靠前的先上场（位次 1 起）。
 * 命中规则沿用 `shared/channelFamily.js` 的 `matchesProviderName`：
 * 写 `zcode` 能覆盖 `zcode-plugin` 这类插件条目，写基名也能兜住「池里只剩插件条目」的渠道。
 *
 * 两份名单同时命中时按梯队靠前算（候选优先）：名单是人工填的，写重了按「先接单的梯队」解释。
 */

import { matchesProviderName } from './channelFamily.js';

/** 梯队名：normal = 正常 / candidate = 候选 / backup = 备选。 */
export const TIER_NORMAL = 'normal';
export const TIER_CANDIDATE = 'candidate';
export const TIER_BACKUP = 'backup';

/** 梯队权重：越小越先上场（正常 0 / 候选 1 / 备选 2）。排序第一键用。 */
export const TIER_WEIGHT = {
    [TIER_NORMAL]: 0,
    [TIER_CANDIDATE]: 1,
    [TIER_BACKUP]: 2
};

/**
 * 名单归一：小写 + 去空白 + 去重，**保留顺序**（顺序 = 梯队内优先级，不能打乱）。
 *
 * 与 `routingStore` 的 `normalizeProviderList` 同一套清理口径，区别只在这里不丢顺序。
 *
 * @param {unknown} input 名单（数组）
 * @returns {string[]} 归一后的名单（保序）
 */
export function normalizeTierList(input) {
    if (!Array.isArray(input)) {
        return [];
    }
    const seen = new Set();
    const result = [];
    for (const raw of input) {
        const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
        if (!text || text.length > 128) {
            continue;
        }
        if (seen.has(text)) {
            continue;
        }
        seen.add(text);
        result.push(text);
    }
    return result;
}

/**
 * 渠道 id 命中名单里的第几项（1 起）；没命中返回 0。
 *
 * 逐项试 `matchesProviderName`：整体命中时不知道命中的是哪一项，位次就丢了。
 *
 * @param {string} channelId 裸渠道 id（不带接入前缀）
 * @param {string[]} list 归一后的名单
 * @param {Map<string, string[]>|null} familyMap 族表（可选）
 * @returns {number} 位次（1 起）；没命中 0
 */
function matchIndexOf(channelId, list, familyMap) {
    for (let index = 0; index < list.length; index += 1) {
        if (matchesProviderName(channelId, [list[index]], familyMap)) {
            return index + 1;
        }
    }
    return 0;
}

/**
 * 建梯队判据表（纯函数，调度器 / 页面共用一份口径）。
 *
 * @param {object} input
 * @param {string[]} [input.candidateProviders] 候选名单（第二梯队）
 * @param {string[]} [input.backupProviders] 备选名单（第三梯队）
 * @param {Map<string, string[]>|null} [input.familyMap] 族表（可选，用于族键级命中）
 * @returns {object} 判据表：
 *   - candidateList / backupList：归一后的名单（保序）
 *   - hasCandidate / hasBackup：名单是否非空（空 = 这一档没启用）
 *   - resolve(channelId)：{ tier, weight, rank } —— 梯队名、排序权重、梯队内位次（1 起）
 *   - tierOf(channelId) / weightOf(channelId) / rankOf(channelId)：只取一项的便捷读法
 */
export function buildChannelTierGate({ candidateProviders = [], backupProviders = [], familyMap = null } = {}) {
    const candidateList = normalizeTierList(candidateProviders);
    const backupList = normalizeTierList(backupProviders);

    /**
     * 判一条渠道属于哪一档、梯队内排第几。
     *
     * @param {string} channelId 裸渠道 id
     * @returns {{tier: string, weight: number, rank: number}}
     */
    const resolve = (channelId) => {
        const id = String(channelId ?? '').trim().toLowerCase();
        if (!id) {
            return { tier: TIER_NORMAL, weight: TIER_WEIGHT[TIER_NORMAL], rank: 0 };
        }
        const candidateRank = candidateList.length > 0 ? matchIndexOf(id, candidateList, familyMap) : 0;
        if (candidateRank > 0) {
            return { tier: TIER_CANDIDATE, weight: TIER_WEIGHT[TIER_CANDIDATE], rank: candidateRank };
        }
        const backupRank = backupList.length > 0 ? matchIndexOf(id, backupList, familyMap) : 0;
        if (backupRank > 0) {
            return { tier: TIER_BACKUP, weight: TIER_WEIGHT[TIER_BACKUP], rank: backupRank };
        }
        return { tier: TIER_NORMAL, weight: TIER_WEIGHT[TIER_NORMAL], rank: 0 };
    };

    return {
        candidateList,
        backupList,
        hasCandidate: candidateList.length > 0,
        hasBackup: backupList.length > 0,
        resolve,
        tierOf: (channelId) => resolve(channelId).tier,
        weightOf: (channelId) => resolve(channelId).weight,
        rankOf: (channelId) => resolve(channelId).rank
    };
}
