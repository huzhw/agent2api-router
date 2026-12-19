/**
 * 渠道族判定（2026-12-06 架构师定口径，2026-12-07 加插件包来源，2026-12-20 加显式同上游）：
 * 同一家上游在网关里会被拆成多个 provider 条目（主条目 + 命名亲和的插件条目），
 * Router 把它们归成「一族」共享调度状态 —— 同族同时只用一个活跃号、共享并发上限 / 渠道冷却 /
 * 换号锁 / 429 升级计数，避免「小浣熊活跃 + 小浣熊插件活跃」同时打同一家上游（风控要抓的模式）。
 *
 * 判族规则四条，按顺序并：
 *   ① 显示名桥接（权威，2026-12-07 加）：显示名去掉「· Magpie」插件来源后缀后相同的渠道
 *      归一族——插件 id 与主渠道 id 命名可以完全不同构（实见 doubao-work vs doubaowork），
 *      但网关给它们的 label 同源（豆包工作 / 豆包工作 · Magpie），后缀规则永远对不上时靠它。
 *   ② 插件包来源：同一个插件包（data.scripts.packages[].providers[]）声明的多个渠道
 *      归一族（minimax-code / minimax-code-global 实见）。
 *   ③ 显式同上游登记：命名与显示名都对不上、但架构师确认同属一家上游的渠道按表归族
 *      （当前 autoclaw-intl → autoclaw：AutoClaw 国内版 / 国际版同一客户端，2026-12-20 确认）。
 *   ④ 名称亲和（兜底）：`<base>-plugin` / `<base>-cn` 且 `<base>`（显示名归一后）是真实
 *      存在的渠道 id → 归入 `<base>` 的族；其余（含未登记的 `-intl` 等其他后缀）一律独立。
 *      `-cn` 按「同一上游的国内线」处理（架构师确认 trae 与 trae-cn 同上游）。
 * 不看账号 / uid——同一批手机号注册了多家平台，重合不是同上游证据。
 *
 * 纯函数：判族不读配置不读网关，输入渠道 id 清单就能算，前后端同一份。
 */

/** 参与判族的后缀（小写）：先后顺序无关，命中任一即归族。 */
const FAMILY_SUFFIXES = ['-plugin', '-cn'];

/**
 * 显式同上游登记：渠道 id（小写）→ 主渠道 id。
 * 给「命名和显示名都对不上、但确认同属一家上游」的渠道用；主渠道不存在时成员保持独立成族。
 * 当前只有 AutoClaw：国内版 `autoclaw` 与国际版 `autoclaw-intl` 同一客户端（2026-12-20 架构师确认）。
 */
const EXPLICIT_FAMILY_HOSTS = new Map([
    ['autoclaw-intl', 'autoclaw']
]);

/**
 * 查渠道的显式同上游主渠道（管理台「渠道族」页展示判定依据用）。
 *
 * @param {string} providerId 渠道 id（裸 id）
 * @returns {string|null} 主渠道 id；没登记返回 null
 */
export function explicitFamilyHostOf(providerId) {
    return EXPLICIT_FAMILY_HOSTS.get(String(providerId ?? '').trim().toLowerCase()) ?? null;
}

/**
 * 渠道 id 的「显示名归一」：小写 + 去掉中划线与下划线。
 * 插件条目的 id 不保证跟主渠道同构——实见 doubao-work（插件）vs doubaowork（主渠道）。
 */
function normalized(id) {
    return String(id ?? '').toLowerCase().replace(/[-_]/g, '');
}

/**
 * 由渠道 id 清单算族表：族键 → 成员渠道 id 列表。
 *
 * @param {string[]|Set<string>} providerIds 全部渠道 id（账号 / 目录 / 池成员并集，调用方拼好）
 * @param {object} [hints] 判族辅助线索（都可选）：
 *   - labels: Map<string,string> 渠道 id → 显示名（显示名桥接用，去掉插件来源后缀后比对）
 *   - pluginGroups: Array<string[]> 插件包来源分组（同一包声明的渠道 id 数组，网关侧算好传入）
 * @returns {Map<string, string[]>} 族键 → 族内全部渠道 id（升序）
 */
export function channelFamiliesOf(providerIds, hints = null) {
    const ids = [...new Set([...(providerIds ?? [])].map(id => String(id ?? '').trim()).filter(Boolean))];
    const labels = hints?.labels instanceof Map ? hints.labels : new Map();
    const present = new Set(ids);
    const families = new Map();
    for (const id of ids) {
        families.set(id, [id]);
    }

    /**
     * host 现在所属的族键：host 是族键就返回自己，否则找包含它的族，都没有返回 null。
     *
     * ② 插件包分组与 ① 显示名分组可能重叠——同一个渠道先被 ① 并进别的族后，
     * families.get(host) 是 undefined，直接 push 会抛 TypeError（已复现）。
     */
    function hostFamilyKey(host) {
        if (families.has(host)) {
            return host;
        }
        for (const [key, members] of families) {
            if (members.includes(host)) {
                return key;
            }
        }
        return null;
    }

    /** 把 members 里的渠道并进 host 族（只并真实存在且还没被并走的） */
    function mergeInto(host, members) {
        const target = hostFamilyKey(host);
        if (target === null) {
            return;
        }
        for (const member of members) {
            if (!present.has(member) || member === target || !families.has(member)) {
                continue;
            }
            families.get(target).push(member);
            families.delete(member);
        }
    }

    /** 显示名归一：去掉插件来源后缀（· Magpie）与空白，供桥接比对 */
    function labelKey(id) {
        return normalized(String(labels.get(id) ?? '')
            .replace(/·\s*Magpie$/i, '')
            .replace(/\s+/g, ' ')
            .trim());
    }

    // ① 显示名桥接：labelKey 相同的渠道归一族（族键取不带判族后缀的成员，没有取第一个）
    const byLabel = new Map();
    for (const id of ids) {
        const key = labelKey(id);
        if (!key) {
            continue;
        }
        if (!byLabel.has(key)) {
            byLabel.set(key, []);
        }
        byLabel.get(key).push(id);
    }
    for (const members of byLabel.values()) {
        if (members.length < 2) {
            continue;
        }
        const host = members.find(id => !FAMILY_SUFFIXES.some(s => id.toLowerCase().endsWith(s))) ?? members[0];
        mergeInto(host, members);
    }

    // ② 插件包来源：同一包声明的渠道归一族。族键 = 组内「不带判族后缀」的成员，没有取第一个。
    for (const group of Array.isArray(hints?.pluginGroups) ? hints.pluginGroups : []) {
        const members = (Array.isArray(group) ? group : [])
            .map(id => String(id ?? '').trim())
            .filter(id => present.has(id));
        if (members.length < 2) {
            continue;
        }
        const host = members.find(id => !FAMILY_SUFFIXES.some(s => id.toLowerCase().endsWith(s))) ?? members[0];
        mergeInto(host, members);
    }

    // ③ 显式同上游登记：命名与显示名都对不上、但确认同属一家上游的渠道归族。
    for (const id of ids) {
        if (!families.has(id)) {
            continue;
        }
        const host = explicitFamilyHostOf(id);
        if (!host || !present.has(host)) {
            continue;
        }
        mergeInto(host, [id]);
    }

    // ④ 名称亲和兜底：`<base>-plugin` / `<base>-cn` 归入 base。
    const byNorm = new Map();
    for (const id of ids) {
        const key = normalized(id);
        if (!byNorm.has(key)) {
            byNorm.set(key, id);
        }
    }
    for (const id of ids) {
        const lower = id.toLowerCase();
        for (const suffix of FAMILY_SUFFIXES) {
            if (!lower.endsWith(suffix)) {
                continue;
            }
            // 本条已并进别的族（叠后缀 foo-plugin-cn 的 base foo-plugin 先归了 foo）→ 保持独立
            if (!families.has(id)) {
                break;
            }
            const base = normalized(id.slice(0, -suffix.length));
            // base 归一后必须是真实存在的渠道 id（精确匹配）。不做前缀匹配——
            // 前缀匹配会把 foo-plugin 并进 foobar 的族，违反「base 不存在的带后缀条目独立成族」。
            const host = byNorm.get(base);
            if (!host || !families.has(host) || FAMILY_SUFFIXES.some(s => host.toLowerCase().endsWith(s))) {
                continue;
            }
            families.get(host).push(id);
            families.delete(id);
            break;
        }
    }
    for (const list of families.values()) {
        list.sort();
    }
    return families;
}

/**
 * 单渠道 → 族键：认不出的（独立渠道）原样返回。
 *
 * @param {string} providerId 渠道 id
 * @param {Map<string, string[]>} families channelFamiliesOf 的返回
 * @returns {string} 族键（= 族内主渠道 id）
 */
export function familyKeyOf(providerId, families) {
    const id = String(providerId ?? '').trim();
    if (!id) {
        return '';
    }
    if (families instanceof Map && families.has(id)) {
        return id;
    }
    for (const [key, members] of families instanceof Map ? families : []) {
        if (members.includes(id)) {
            return key;
        }
    }
    return id;
}

/**
 * 渠道 id 是否落在某个名单里（前后端同一份，兜底渠道 / 人工名单共用）。
 *
 * 与判族不同：这里**不做**「base 必须真实存在」的校验 —— 名单是人手填的愿望，
 * 而池里可能只剩插件条目（实见只配到 zcode-plugin、没有 zcode 主条目）。
 * 所以按三级比对，命中任一即算：
 *   ① 名单里有该 id 本身（大小写不敏感）；
 *   ② 名单里有它的族键（传了族表时）；
 *   ③ 名单里有剥掉 -plugin / -cn 后的基名（`zcode-plugin` 认 `zcode`）。
 * 第 ③ 级只在名单明确写了基名时生效，不会把无关渠道牵扯进来。
 *
 * @param {string} providerId 渠道 id（裸 id，不带接入前缀）
 * @param {Iterable<string>} names 名单（如 routing.candidateProviders）
 * @param {Map<string, string[]>} [families] channelFamiliesOf 的返回（可选）
 * @returns {boolean} true = 命中名单
 */
export function matchesProviderName(providerId, names, families = null) {
    const id = String(providerId ?? '').trim().toLowerCase();
    if (!id) {
        return false;
    }
    const wanted = new Set();
    for (const name of names ?? []) {
        const text = String(name ?? '').trim().toLowerCase();
        if (text) {
            wanted.add(text);
        }
    }
    if (wanted.size === 0) {
        return false;
    }
    if (wanted.has(id)) {
        return true;
    }
    if (families instanceof Map) {
        const family = familyKeyOf(id, families);
        if (family && wanted.has(String(family).toLowerCase())) {
            return true;
        }
    }
    // 剥后缀比对基名：zcode-plugin / zcode-cn 都认 zcode；叠后缀只剥一层，与判族一致
    for (const suffix of FAMILY_SUFFIXES) {
        if (!id.endsWith(suffix)) {
            continue;
        }
        const base = id.slice(0, -suffix.length);
        if (wanted.has(base)) {
            return true;
        }
        break;
    }
    return false;
}

