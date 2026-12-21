/**
 * 单号组对账器（阶段 1：只算计划，不写网关）。
 *
 * 输入：GET /api/routing/groups 返回的池组 + 当前账号表。
 * 输出：a2a-acct-* 单号组的目标定义，以及与网关现有单号组的差异。
 *
 * 红线：本模块只读；写组动作留到阶段 2，且只碰 a2a-acct-*。
 */
import { DEFAULTS } from './config.js';

/** 单号组 id / 对外 model 的固定前缀（清理多余组时也按它认） */
export const ACCT_GROUP_PREFIX = 'a2a-acct-';
const ACCT_MODEL_PREFIX = 'acct-';

/**
 * 把任意字符串折成网关允许的小写 ASCII slug：
 * 非 [a-z0-9] 一律换成 -，连续 - 合并，首尾去掉。
 */
export function slug(value) {
    return String(value ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

/**
 * 账号 id 取唯一哈希前 8 位：modelscope-account-b675... → b6753708。
 * 自定义渠道的账号形如 custom-acct-<hash>（不带 -account-），单独认 -acct-；
 * 两种 marker 都没有时取最后一个分隔段——整串做后缀会让同渠道所有号撞成同一个组 id
 * （2026-12-01 实踩：custom-acct-xxx 全被折成前 8 位 custom-a，两个号挤进同一个单号组）。
 */
export function accountSuffix(accountId) {
    const text = String(accountId ?? '');
    for (const marker of ['-account-', '-acct-']) {
        const index = text.lastIndexOf(marker);
        if (index >= 0) {
            return slug(text.slice(index + marker.length)).slice(0, 8) || 'unknown';
        }
    }
    const segments = text.split(/[^0-9a-zA-Z]+/).filter(Boolean);
    const tail = segments.length > 0 ? segments[segments.length - 1] : text;
    return slug(tail).slice(0, 8) || 'unknown';
}

/**
 * 是否单号组：组 id 或对外 model 带 acct 前缀。
 */
export function isAcctGroup(entry) {
    const group = entry?.group ?? entry ?? {};
    const id = String(group.id ?? entry?.id ?? '');
    const model = String(group.model ?? '');
    return id.startsWith(ACCT_GROUP_PREFIX) || model.startsWith(ACCT_MODEL_PREFIX);
}

/**
 * 单号组 id：按 (渠道, 模型, 账号) 推导，调度器第 9 道门（组就绪）用；推导不出返回 null。
 */
export function acctGroupIdOf(provider, model, accountId) {
    return groupIdentity(provider, model, accountId)?.id ?? null;
}

/**
 * 池组：排除单号组后的路由组。
 */
export function isPoolGroup(entry) {
    return !isAcctGroup(entry);
}

/**
 * 池成员账号缺口：合格账号 id 里不在成员清单里的那些（按账号 id 做差集）。
 * 不能按数量比：成员清单里可能还挂着已停用的老号，清单长度不小于合格数时
 * 「新加 / 修好的合格号没挂进去」会被数量比较盖住（2026-12-21 实踩：6 个号的渠道
 * 成员清单只挂了 3 个老号，合格号 2 个 ≤ 3，缺口永远扫不出来）。
 *
 * @param {Iterable<string>} qualifiedIds 渠道当前的合格账号 id（启用 / 有凭证 / 不要重登 / 没过期）
 * @param {string[]} memberAccounts 池成员账号清单里已挂的账号 id
 * @returns {string[]} 缺的账号 id（按 qualifiedIds 的顺序）
 */
export function missingPoolAccounts(qualifiedIds, memberAccounts) {
    const current = new Set(memberAccounts ?? []);
    return [...(qualifiedIds ?? [])].filter(id => !current.has(id));
}

/**
 * 归一化池组：只保留路由需要的字段，账号数按成员展开计数。
 */
export function normalizePool(entry) {
    const group = entry?.group ?? entry ?? {};
    const members = (Array.isArray(group.members) ? group.members : [])
        .filter(member => member && member.included !== false)
        .map(member => ({
            id: String(member.id ?? ''),
            provider: String(member.provider ?? ''),
            model: String(member.model ?? ''),
            included: member.included !== false,
            accounts: (Array.isArray(member.accounts) ? member.accounts : [])
                .filter(id => typeof id === 'string' && id)
        }));
    return {
        id: String(group.id ?? entry?.id ?? ''),
        name: String(group.name ?? ''),
        model: String(group.model ?? ''),
        strategy: String(group.strategy ?? ''),
        sticky: String(group.sticky ?? ''),
        revision: String(entry?.revision ?? ''),
        members,
        memberCount: members.length,
        accountCount: members.reduce((sum, member) => sum + member.accounts.length, 0)
    };
}

/**
 * 组内容的实质字段归一化；name / description / revision 不参与对比。
 */
function canonical(group) {
    return JSON.stringify({
        id: String(group?.id ?? ''),
        model: String(group?.model ?? ''),
        strategy: String(group?.strategy ?? ''),
        sticky: String(group?.sticky ?? ''),
        members: (Array.isArray(group?.members) ? group.members : [])
            .filter(member => member && member.included !== false)
            .map(member => ({
                id: String(member.id ?? ''),
                provider: String(member.provider ?? ''),
                model: String(member.model ?? ''),
                accounts: (Array.isArray(member.accounts) ? member.accounts : []).slice().sort()
            }))
            .sort((left, right) => left.id.localeCompare(right.id))
    });
}

/**
 * 同一 (provider, model, account) 只建一个组：组 id 由三部分拼成。
 * 组 id 上限 128 字符，超长时截断模型 slug（账号后缀保留）。
 */
function groupIdentity(provider, model, accountId) {
    const providerSlug = slug(provider);
    const modelSlug = slug(model);
    const suffix = accountSuffix(accountId);
    const prefix = `${ACCT_GROUP_PREFIX}${providerSlug}-`;
    const tail = `-${suffix}`;
    const keep = 128 - prefix.length - tail.length;
    if (!providerSlug || !modelSlug || keep < 1) {
        return null;
    }
    const fittedModel = modelSlug.slice(0, keep);
    return {
        id: `${prefix}${fittedModel}${tail}`,
        model: `${ACCT_MODEL_PREFIX}${providerSlug}-${fittedModel}${tail}`,
        memberId: `${providerSlug}-${modelSlug}`.slice(0, 128)
    };
}

/**
 * 由池组成员生成目标单号组。
 * knownAccounts 为 null 时不做账号存在性过滤（账号同步失败也能看到目标 121 个）。
 */
export function buildDesiredGroups(pools, knownAccounts) {
    const known = Array.isArray(knownAccounts)
        ? new Set(knownAccounts.map(account => String(account?.id ?? '')).filter(Boolean))
        : null;
    const map = new Map();
    const skipped = [];
    const conflicts = [];
    for (const pool of pools ?? []) {
        for (const member of pool.members ?? []) {
            for (const accountId of member.accounts ?? []) {
                if (known && !known.has(accountId)) {
                    skipped.push({
                        pool: pool.id,
                        provider: member.provider,
                        model: member.model,
                        account: accountId,
                        reason: '账号不在当前账号表'
                    });
                    continue;
                }
                const identity = groupIdentity(member.provider, member.model, accountId);
                if (!identity) {
                    conflicts.push({
                        pool: pool.id,
                        provider: member.provider,
                        model: member.model,
                        account: accountId,
                        reason: '组 id 超长或 slug 为空'
                    });
                    continue;
                }
                const group = {
                    id: identity.id,
                    name: `${member.provider} ${member.model}`.slice(0, 64),
                    description: `单号组：${accountId}`.slice(0, 500),
                    model: identity.model,
                    strategy: 'order',
                    sticky: 'off',
                    members: [{
                        id: identity.memberId,
                        provider: member.provider,
                        model: member.model,
                        included: true,
                        accounts: [accountId]
                    }]
                };
                const previous = map.get(identity.id);
                if (!previous) {
                    map.set(identity.id, {
                        id: identity.id,
                        group,
                        pool: pool.id,
                        pools: [pool.id],
                        provider: member.provider,
                        model: member.model,
                        account: accountId
                    });
                    continue;
                }
                if (canonical(previous.group) !== canonical(group)) {
                    conflicts.push({
                        pool: pool.id,
                        provider: member.provider,
                        model: member.model,
                        account: accountId,
                        reason: `组 id 与池 ${previous.pool} 的 ${previous.provider}/${previous.model} 冲突`
                    });
                    continue;
                }
                if (!previous.pools.includes(pool.id)) {
                    previous.pools.push(pool.id);
                }
            }
        }
    }
    return {
        groups: [...map.values()].sort((left, right) => left.id.localeCompare(right.id)),
        skipped,
        conflicts
    };
}

/**
 * 对账：目标单号组 vs 网关现有单号组。
 * 新建用网关 newRevision；更新 / 删除用该组自己的 revision（阶段 0 实测）。
 */
export function planGroupReconcile({ pools, knownAccounts, gateway }) {
    const desired = buildDesiredGroups(pools, knownAccounts);
    const existing = (Array.isArray(gateway?.groups) ? gateway.groups : [])
        .filter(isAcctGroup);
    const byId = new Map();
    for (const entry of existing) {
        const group = entry?.group ?? entry ?? {};
        const id = String(group.id ?? entry?.id ?? '');
        if (id) {
            byId.set(id, entry);
        }
    }
    const toCreate = [];
    const toUpdate = [];
    const unchanged = [];
    const groups = [];
    for (const item of desired.groups) {
        const found = byId.get(item.id);
        if (!found) {
            const entry = { ...item, status: 'create', revision: gateway?.newRevision ?? '' };
            toCreate.push(entry);
            groups.push(entry);
            continue;
        }
        const currentGroup = found.group ?? found;
        if (canonical(currentGroup) === canonical(item.group)) {
            unchanged.push(item.id);
            groups.push({ ...item, status: 'exists', revision: String(found.revision ?? '') });
            continue;
        }
        const entry = {
            ...item,
            status: 'update',
            revision: String(found.revision ?? ''),
            current: {
                id: currentGroup.id,
                model: currentGroup.model,
                strategy: currentGroup.strategy,
                sticky: currentGroup.sticky
            }
        };
        toUpdate.push(entry);
        groups.push(entry);
    }
    const desiredIds = new Set(desired.groups.map(item => item.id));
    const extras = [];
    for (const entry of existing) {
        const group = entry?.group ?? entry ?? {};
        const id = String(group.id ?? entry?.id ?? '');
        if (!desiredIds.has(id)) {
            extras.push({
                id,
                model: String(group.model ?? ''),
                revision: String(entry.revision ?? '')
            });
        }
    }
    return {
        at: Date.now(),
        dryRun: true,
        desired: desired.groups.length,
        existingAcct: existing.length,
        unchanged: unchanged.length,
        toCreate,
        toUpdate,
        unchanged,
        groups,
        extras,
        skipped: desired.skipped,
        conflicts: desired.conflicts
    };
}

/**
 * 模型取用规格（兜底表）：按上下文 / 单次输出划规格，取用顺序按输出从小到大。
 * ① 250K/30K 小请求 → ⑥ 1M/300K 超大输出；>200K 上下文必须 ≥1M 规格。
 *
 * 唯一真源在 config.js 的 DEFAULTS.routing.tiers（与页面「规格档位」同源）；
 * 这里只做别名，别再抄一份字面量 —— 两处一旦分叉，池对账和调度会按不同的档位表算。
 */
export const USAGE_TIERS = DEFAULTS.routing.tiers;

/**
 * 模型目录 → 能力映射：provider\0modelId(小写) → 上下文 / 输出 / 三个能力位 / 启用态。
 * enabled 跟能力值一起带出去，池成员靠它判断这个模型在渠道上还开不开。
 */
export function buildCapabilityMap(modelCatalog) {
    const map = new Map();
    for (const provider of modelCatalog?.providers ?? []) {
        for (const model of provider.models ?? []) {
            if (!model?.id) {
                continue;
            }
            map.set(`${provider.id}\u0000${String(model.id).toLowerCase()}`, {
                maxInputTokens: Number(model.maxInputTokens) || 0,
                maxOutputTokens: Number(model.maxOutputTokens) || 0,
                supportsImages: model.supportsImages === true,
                supportsReasoning: model.supportsReasoning === true,
                supportsToolCall: model.supportsToolCall === true,
                enabled: model.enabled !== false
            });
        }
    }
    return map;
}

/**
 * 池成员健康状态：
 * ok = 正常；
 * disabled = 目录里有这个模型但已停用（调度器会跳过，号等于白挂）；
 * missing = 目录里根本没有这个 id（渠道模型改名后池里没跟上）。
 */
export function catalogStateOf(capabilities) {
    if (!capabilities) {
        return 'missing';
    }
    if (capabilities.enabled === false) {
        return 'disabled';
    }
    return 'ok';
}

/**
 * 模型最高可服务档位：上下文 / 单次输出同时满足档位线才算；
 * 一档都不满足返回 0（页面显示「—」）。
 */
export function maxTierOf(capabilities, tiers = USAGE_TIERS) {
    if (!capabilities) {
        return 0;
    }
    let best = 0;
    tiers.forEach((tier, index) => {
        // 规格线允许 5% 容差：63K 输出按 60K 规格算，1M 上下文按 0.95M 起算
        const contextOk = capabilities.maxInputTokens >= tier.context * 0.95;
        const outputOk = capabilities.maxOutputTokens >= tier.output * 0.95;
        if (contextOk && outputOk) {
            best = Math.max(best, index + 1);
        }
    });
    return best;
}

/**
 * 给池成员补能力与档位：
 * gatewayOrder 保留网关池内原顺序；rankedMembers 按能力从省到费排（阶段 2 取用梯子用）。
 */
export function rankPoolMembers(pool, capabilityMap, tiers = USAGE_TIERS, modelTiers = null) {
    const members = pool.members.map((member, index) => {
        const capabilities = capabilityMap?.get(`${member.provider}\u0000${member.model.toLowerCase()}`) ?? null;
        // 人工指定档位优先；没指定按能力自动归档（最高能干满的那档）
        const override = Number(modelTiers?.[`${member.provider}|${member.model}`] ?? 0);
        const maxTier = override > 0
            ? Math.min(Math.max(1, Math.round(override)), tiers.length)
            : maxTierOf(capabilities, tiers);
        return {
            ...member,
            gatewayOrder: index,
            capabilities,
            catalogState: catalogStateOf(capabilities),
            maxTier
        };
    });
    const rankedMembers = [...members].sort((left, right) => {
        const leftCaps = left.capabilities;
        const rightCaps = right.capabilities;
        if (!leftCaps && !rightCaps) {
            return left.gatewayOrder - right.gatewayOrder;
        }
        if (!leftCaps) {
            return 1;
        }
        if (!rightCaps) {
            return -1;
        }
        if (leftCaps.maxInputTokens !== rightCaps.maxInputTokens) {
            return leftCaps.maxInputTokens - rightCaps.maxInputTokens;
        }
        if (leftCaps.maxOutputTokens !== rightCaps.maxOutputTokens) {
            return leftCaps.maxOutputTokens - rightCaps.maxOutputTokens;
        }
        return left.gatewayOrder - right.gatewayOrder;
    });
    return { ...pool, members, rankedMembers };
}

/**
 * 由（渠道, 模型, 账号）反查单号组对外 model id（调度转发时用）。
 * 组不存在（如账号刚加还没对账）返回 null。
 */
export function externalModelId(provider, model, accountId) {
    const identity = groupIdentity(provider, model, accountId);
    return identity ? identity.model : null;
}

/**
 * 真写：把 dry-run 计划里的待建 / 待改组写到网关。
 * 建组的 revision 是 revision(None)（常量），不会因为别的组变动而 409；
 * 改组用该组自己的 revision，冲突时重取一次再试。
 * 只碰 a2a-acct-*（计划生成时就过滤过），串行写 + 每笔小延时。
 */
export async function applyGroupPlan({ plan, client, delayMs = 60, onProgress }) {
    const result = { created: 0, updated: 0, failed: [] };
    const items = [
        ...(plan?.toCreate ?? []).map(item => ({ ...item, action: 'create' })),
        ...(plan?.toUpdate ?? []).map(item => ({ ...item, action: 'update' }))
    ];
    for (const item of items) {
        try {
            await client.putGroup({ id: item.id, group: item.group, revision: item.revision });
            if (item.action === 'create') {
                result.created += 1;
            } else {
                result.updated += 1;
            }
            onProgress?.(item, null);
        } catch (error) {
            let recovered = false;
            if (item.action === 'update') {
                try {
                    const fresh = await client.routingGroups();
                    const found = fresh.groups.find(entry => String(entry?.group?.id ?? entry?.id ?? '') === item.id);
                    if (found) {
                        await client.putGroup({ id: item.id, group: item.group, revision: String(found.revision ?? '') });
                        result.updated += 1;
                        recovered = true;
                        onProgress?.(item, null);
                    }
                } catch {
                    // 重试失败按原错误记录
                }
            }
            if (!recovered) {
                result.failed.push({ id: item.id, action: item.action, error: error.message });
                onProgress?.(item, error.message);
            }
        }
        if (delayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }
    return result;
}