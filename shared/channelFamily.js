/**
 * 渠道族判定（2026-12-06 架构师定口径）：
 * 同一家上游在网关里会被拆成多个 provider 条目（主条目 + 命名亲和的插件条目），
 * Router 把它们归成「一族」共享调度状态 —— 同族同时只用一个活跃号、共享在飞上限 / 渠道冷却 /
 * 换号锁 / 429 升级计数，避免「小浣熊活跃 + 小浣熊插件活跃」同时打同一家上游（风控要抓的模式）。
 *
 * 判族规则（只认名称亲和，不看账号 / uid —— 同一批手机号注册了多家平台，重合不是同上游证据）：
 *   `<base>-plugin` / `<base>-cn` 且 `<base>` 本身是真实存在的渠道 id → 归入 `<base>` 的族；
 *   其余（含 `-intl` 等其他后缀）一律独立。
 * 注意 `-cn` 的语义边界：它按「同一上游的国内线」处理，不区分国际 / 国内是否同一套风控 ——
 * 架构师确认 trae 与 trae-cn 同上游（2026-12-06），其余 `-cn` 条目加号时自动带上同规则。
 *
 * 纯函数：判族不读配置不读网关，输入渠道 id 清单就能算，前后端同一份。
 */

/** 参与判族的后缀（小写）：先后顺序无关，命中任一即归族。 */
const FAMILY_SUFFIXES = ['-plugin', '-cn'];

/**
 * 由渠道 id 清单算族表：族键 → 成员渠道 id 列表。
 *
 * 规则：`<base><suffix>` 且 `<base>` 也在清单里 → 归入 `<base>`；base 不在清单里的
 * 带后缀条目（如上游删了主条目只剩 plugin）独立成族，不误并到不存在的渠道。
 * 递归只剥一层：`foo-plugin-cn` 这类叠后缀不存在于现网，不做多级推导。
 *
 * @param {string[]|Set<string>} providerIds 全部渠道 id（账号 / 目录 / 池成员并集，调用方拼好）
 * @returns {Map<string, string[]>} 族键（主渠道 id）→ 族内全部渠道 id（含主渠道自身，升序）
 */
export function channelFamiliesOf(providerIds) {
    const ids = [...new Set([...(providerIds ?? [])].map(id => String(id ?? '').trim()).filter(Boolean))];
    // base 查找用小写索引：渠道 id 全小写是惯例，但大小写写歪的条目（Foo-PLUGIN）同样认得出 base
    const byLower = new Map(ids.map(id => [id.toLowerCase(), id]));
    const families = new Map();
    /** 独立渠道先各成一族，带后缀的命中的再并进去 */
    for (const id of ids) {
        families.set(id, [id]);
    }
    for (const id of ids) {
        const lower = id.toLowerCase();
        for (const suffix of FAMILY_SUFFIXES) {
            if (!lower.endsWith(suffix)) {
                continue;
            }
            const base = id.slice(0, -suffix.length);
            // base 必须真实存在（小写比对）：不存在的 base 不误并；base 自己又带后缀的只认一层
            const baseKey = base.toLowerCase();
            if (!byLower.has(baseKey) || FAMILY_SUFFIXES.some(s => baseKey.endsWith(s))) {
                continue;
            }
            families.get(byLower.get(baseKey)).push(id);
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
