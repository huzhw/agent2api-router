/**
 * 每日签到的「签到范围」口径：哪些渠道参与、哪些被排除。
 *
 * 背景（2026-12-07）：ZCode 上游只有「每日赠送套餐」这一种福利，插件把它申报成了
 * 每日签到，但实际没有套餐可领 —— 上游每次都回「no ZCode gift plan to claim」。
 * 网关把这种号照样算进「支持签到且今天应签」，Router 于是每天都去点它、点完还失败。
 * 网关那边的口径改不了（只读），所以在 Router 侧加一个排除名单：**这个渠道不参与签到**。
 *
 * 排除的粒度是**渠道族**（同 AGENTS 1.6 的口径）：
 * - 主判据：族键相同（familyKeyOf）—— 配 `trae` 就把 `trae-cn` 一起排掉；
 * - 兜底：同源基名相同（`zcode` ↔ `zcode-plugin`）—— 族表里主渠道不存在时也能对上。
 *
 * 纯函数：不读配置不读网关，输入「渠道清单 + 排除名单 + 族键函数」就能算，便于单测。
 */

/**
 * 渠道 id 的同源基名：去掉判族后缀（`-plugin` / `-cn`）并归一（去中划线下划线、小写）。
 * `zcode-plugin` → `zcode`、`trae-cn` → `trae`、`doubao-work` → `doubaowork`。
 *
 * @param {string} providerId 渠道 id
 * @returns {string} 基名
 */
export function providerBaseKey(providerId) {
    const id = String(providerId ?? '').trim().toLowerCase();
    for (const suffix of ['-plugin', '-cn']) {
        if (id.endsWith(suffix) && id.length > suffix.length) {
            return id.slice(0, -suffix.length).replace(/[-_]/g, '');
        }
    }
    return id.replace(/[-_]/g, '');
}

/**
 * 排除名单归一：原样 id 与它的族键都收进来（两份都认，写哪个都能生效）。
 *
 * @param {string[]} skipProviders 配置里的排除名单
 * @param {Function|null} familyKeyOf 渠道 id → 族键
 * @returns {Set<string>} 归一后的排除键集合
 */
export function resolveSkipFamilies(skipProviders, familyKeyOf = null) {
    const keys = new Set();
    for (const raw of Array.isArray(skipProviders) ? skipProviders : []) {
        const id = String(raw ?? '').trim();
        if (!id) {
            continue;
        }
        keys.add(id);
        const family = typeof familyKeyOf === 'function' ? familyKeyOf(id) : '';
        if (family) {
            keys.add(family);
        }
    }
    return keys;
}

/**
 * 该渠道是否被排除在签到之外。
 *
 * @param {string} providerId 渠道 id
 * @param {Set<string>} skipFamilies resolveSkipFamilies 的结果
 * @param {Function|null} familyKeyOf 渠道 id → 族键
 * @returns {boolean} true = 不参与签到
 */
export function isProviderSkipped(providerId, skipFamilies, familyKeyOf = null) {
    const id = String(providerId ?? '').trim();
    if (!id || !(skipFamilies instanceof Set) || skipFamilies.size === 0) {
        return false;
    }
    const family = typeof familyKeyOf === 'function' ? (familyKeyOf(id) || id) : id;
    if (skipFamilies.has(id) || skipFamilies.has(family)) {
        return true;
    }
    // 兜底：同源基名相同（zcode ↔ zcode-plugin）
    const base = providerBaseKey(id);
    for (const entry of skipFamilies) {
        if (providerBaseKey(entry) === base) {
            return true;
        }
    }
    return false;
}

/**
 * 把网关签到中心的读数折成「签到范围」视图：
 * - providers：真渠道粒度，标出哪些被排除；
 * - families：渠道族粒度（页面按族显示与开关）；
 * - todayEligible：分母扣掉被排除渠道的号数（那些号永远签不上，不能挂在进度条上）。
 *
 * @param {{todayDone:number, todayEligible:number, providers:Array<{provider:string,done:number,total:number}>}} summary
 *   summarizeCheckinCenter 的结果
 * @param {object} options
 * @param {string[]} [options.skipProviders] 排除名单
 * @param {Function|null} [options.familyKeyOf] 渠道 id → 族键
 * @param {Function|null} [options.labelOf] 渠道 id → 显示名
 * @returns {{todayDone:number, todayEligible:number, providers:Array<object>, families:Array<object>}}
 */
export function buildCheckinScope(summary, options = {}) {
    const skipProviders = options.skipProviders ?? [];
    const familyKeyOf = options.familyKeyOf ?? null;
    const labelOf = options.labelOf ?? null;
    const skipFamilies = resolveSkipFamilies(skipProviders, familyKeyOf);

    const providers = [];
    let skippedAccounts = 0;
    for (const item of summary?.providers ?? []) {
        const provider = String(item?.provider ?? '');
        if (!provider) {
            continue;
        }
        const skipped = isProviderSkipped(provider, skipFamilies, familyKeyOf);
        if (skipped) {
            skippedAccounts += Math.max(0, Number(item?.total) || 0);
        }
        providers.push({
            provider,
            family: familyKeyOf ? (familyKeyOf(provider) || provider) : provider,
            done: Math.max(0, Number(item?.done) || 0),
            total: Math.max(0, Number(item?.total) || 0),
            skipped
        });
    }

    // 族聚合：同族的成员渠道合成一行（页面与开关都按族走）
    const families = new Map();
    for (const item of providers) {
        const key = (familyKeyOf ? (familyKeyOf(item.provider) || item.provider) : item.provider);
        if (!families.has(key)) {
            families.set(key, {
                key,
                label: '',
                members: [],
                done: 0,
                total: 0,
                skipped: false
            });
        }
        const row = families.get(key);
        row.members.push(item.provider);
        row.done += item.done;
        row.total += item.total;
        if (item.skipped) {
            row.skipped = true;
        }
    }
    // 名单里写了、但今天不在签到中心清单里的族：照样列出来，
    // 否则用户看不到「我排除了谁」，也没法把它勾回来
    for (const entry of skipFamilies) {
        if (families.has(entry)) {
            continue;
        }
        const key = (familyKeyOf ? (familyKeyOf(entry) || entry) : entry);
        if (families.has(key)) {
            continue;
        }
        // 同源基名已经被别的族占了就不重复列
        const base = providerBaseKey(entry);
        let duplicated = false;
        for (const existing of families.keys()) {
            if (providerBaseKey(existing) === base) {
                duplicated = true;
                break;
            }
        }
        if (duplicated) {
            continue;
        }
        families.set(key, {
            key,
            label: '',
            members: [],
            done: 0,
            total: 0,
            skipped: true
        });
    }
    for (const row of families.values()) {
        row.members.sort();
        if (!row.label) {
            row.label = labelOf ? (labelOf(row.key) || row.key) : row.key;
        }
    }

    return {
        todayDone: Math.max(0, Number(summary?.todayDone) || 0),
        todayEligible: Math.max(0, (Number(summary?.todayEligible) || 0) - skippedAccounts),
        providers,
        families: [...families.values()].sort((left, right) => {
            // 先按「未签完的排前面」，再按渠道名；排除的沉到最后
            const leftRest = left.total - left.done;
            const rightRest = right.total - right.done;
            if (left.skipped !== right.skipped) {
                return left.skipped ? 1 : -1;
            }
            if (leftRest !== rightRest) {
                return rightRest - leftRest;
            }
            return left.key.localeCompare(right.key);
        })
    };
}
