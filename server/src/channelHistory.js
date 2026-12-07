/**
 * 历史渠道别名：同一家上游换过渠道 id 后，把「已不存在的历史 id」在读数时归并到当前存活 id。
 *
 * 场景：主条目删了、只留插件条目（officeace → officeace-plugin、raccoon → raccoon-plugin），
 * 账本 / request_daily 的历史仍挂在旧 id 上；不归并就会出现「同一家上游两行、新渠道从 0 起算」，
 * 渠道排序被幽灵行顶掉、总览累计断成两截。
 *
 * 只做读层归并，不改账本行 / 请求流水里的原始 provider。判定与 shared/channelFamily.js
 * 的族规则同一套口径，且只认两种确定性关系：
 *   ① 存活 id 去掉判族后缀（-plugin / -cn）后与历史 id 归一同构：officeace → officeace-plugin；
 *   ② 存活 id 与历史 id 归一同构（中划线 / 下划线不算差异）：doubao-work → doubaowork。
 *
 * 安全边界：
 * - 只归并「当前不存在的 id」，存活渠道永不改归属 —— 同一条链路两个真渠道绝不合成一行，
 *   不会把两家不同上游的数字并到一起；
 * - 一个历史 id 能对上多个存活渠道（歧义）时放弃归并，宁可保留两行，也不猜归属；
 * - 空值 / 重复输入先归一。
 *
 * 纯函数：不读配置、不读网关。
 */

/** 判族后缀，与 shared/channelFamily.js 的 FAMILY_SUFFIXES 保持一致 */
const FAMILY_SUFFIXES = ['-plugin', '-cn'];

/** 渠道 id 归一：小写 + 去掉中划线与下划线（插件条目 id 不保证与主渠道同构） */
function normalized(id) {
    return String(id ?? '').toLowerCase().replace(/[-_]/g, '');
}

/**
 * 算「历史 id → 存活 id」的归并表。
 *
 * @param {string[]|Set<string>} liveProviders 当前存活的渠道 id（账号表 / 渠道清单）
 * @param {string[]|Set<string>} historicalProviders 账本 / 报表里出现过的渠道 id（可含存活 id，会自动跳过）
 * @returns {Map<string, string>} 历史 id → 存活 id；没把握的条目不进表
 */
export function resolveProviderAliases(liveProviders, historicalProviders) {
    const live = [...new Set([...(liveProviders ?? [])]
        .map(id => String(id ?? '').trim())
        .filter(Boolean))];
    const liveSet = new Set(live);
    const byNorm = new Map();
    for (const id of live) {
        const key = normalized(id);
        if (!byNorm.has(key)) {
            byNorm.set(key, []);
        }
        byNorm.get(key).push(id);
    }
    const aliases = new Map();
    for (const raw of new Set([...(historicalProviders ?? [])]
        .map(id => String(id ?? '').trim())
        .filter(Boolean))) {
        // 还活着的渠道不归并：同一条链路两个真渠道绝不能合成一行
        if (liveSet.has(raw)) {
            continue;
        }
        // 先认「归一后同构」（doubao-work → doubaowork）；没有精确命中再认判族后缀
        const exact = byNorm.get(normalized(raw)) ?? [];
        const candidates = exact.length > 0
            ? exact
            : live.filter((id) => {
                const lower = id.toLowerCase();
                return FAMILY_SUFFIXES.some(suffix => lower.endsWith(suffix)
                    && normalized(id.slice(0, -suffix.length)) === normalized(raw));
            });
        // 歧义：多个存活渠道都像 → 不归并
        if (candidates.length === 1) {
            aliases.set(raw, candidates[0]);
        }
    }
    return aliases;
}

/**
 * 把「历史 id → 存活 id」的归并表按族键分组：族键 → 历史 id 列表。
 *
 * 用途：渠道族页把「已删除的历史成员」挂到所属族下面展示（只读，不参与判族 / 调度）。
 *
 * @param {Map<string,string>} aliases resolveProviderAliases 的返回
 * @param {Function} familyKeyOf 存活 id → 族键（找不到就当自己是族键）
 * @returns {Map<string, string[]>} 族键 → 历史 id 列表（升序）
 */
export function historyMembersByFamily(aliases, familyKeyOf) {
    const grouped = new Map();
    for (const [historicalId, liveId] of aliases instanceof Map ? aliases : new Map()) {
        const key = typeof familyKeyOf === 'function' ? (familyKeyOf(liveId) || liveId) : liveId;
        if (!grouped.has(key)) {
            grouped.set(key, []);
        }
        grouped.get(key).push(historicalId);
    }
    for (const list of grouped.values()) {
        list.sort();
    }
    return grouped;
}