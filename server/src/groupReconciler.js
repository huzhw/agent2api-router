/**
 * 单号组对账器（阶段 1：只算计划，不写网关）。
 *
 * 输入：GET /api/routing/groups 返回的池组 + 当前账号表。
 * 输出：a2a-acct-* 单号组的目标定义，以及与网关现有单号组的差异。
 *
 * 红线：本模块只读；写组动作留到阶段 2，且只碰 a2a-acct-*。
 */

/** 单号组 id / 对外 model 的固定前缀 */
const ACCT_GROUP_PREFIX = 'a2a-acct-';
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
 * 没有 -account- 前缀时退化为整串的前 8 位。
 */
export function accountSuffix(accountId) {
    const text = String(accountId ?? '');
    const marker = '-account-';
    const index = text.lastIndexOf(marker);
    const hash = index >= 0 ? text.slice(index + marker.length) : text;
    return slug(hash).slice(0, 8) || 'unknown';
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
 * 池组：排除单号组后的路由组。
 */
export function isPoolGroup(entry) {
    return !isAcctGroup(entry);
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
    for (const item of desired.groups) {
        const found = byId.get(item.id);
        if (!found) {
            toCreate.push({ ...item, revision: gateway?.newRevision ?? '' });
            continue;
        }
        const currentGroup = found.group ?? found;
        if (canonical(currentGroup) === canonical(item.group)) {
            unchanged.push(item.id);
            continue;
        }
        toUpdate.push({
            ...item,
            revision: String(found.revision ?? ''),
            current: {
                id: currentGroup.id,
                model: currentGroup.model,
                strategy: currentGroup.strategy,
                sticky: currentGroup.sticky
            }
        });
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
        extras,
        skipped: desired.skipped,
        conflicts: desired.conflicts
    };
}