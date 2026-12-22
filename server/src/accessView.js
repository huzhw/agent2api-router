import { buildLimiterSnapshot } from './limiterView.js';

/**
 * 接入层快照 → 管理台「Agent2API 同款页面」所需形状（Accounts.vue / Limiters.vue / Models.vue）。
 *
 * 为什么单独一层：
 * - 这几页原本直接读 Agent2API 的 registry.state（channels 内嵌 accounts 等老形状）；
 *   新接入的数据在 accessHub 合并视图里（契约 v1 形状不同），在路由/接口层做一次翻译，
 *   页面组件就能原样复用，版式与列信息跟 Agent2API 页面保持一致；
 * - 纯函数、只读快照，不写任何状态；ProviderLogo / AccessChip / 渠道族等展示口径
 *   仍按 hub 下发的复合键与裸渠道 id 走。
 */

function textOf(value) {
    if (typeof value === 'string') {
        return value.trim();
    }
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

function numberOrNull(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/** 渠道分组余额合计：同一单位可相加，其它单位记 skippedUnits（与 balanceAggregateView 同口径） */
function aggregateBalance(accounts) {
    const list = Array.isArray(accounts) ? accounts : [];
    const withNumber = list.filter(account => {
        const balance = account?.balance;
        return balance
            && balance.unlimited !== true
            && balance.remaining !== null
            && balance.remaining !== undefined
            && Number.isFinite(Number(balance.remaining));
    });
    const unlimited = list.filter(account => account?.balance?.unlimited === true).length;
    if (withNumber.length === 0 && unlimited === 0) {
        return {
            mode: null,
            unlimited: 0,
            unit: '',
            sum: null,
            soonSum: null,
            todaySum: null,
            counted: 0,
            total: list.length,
            skippedUnits: []
        };
    }
    const unit = textOf(withNumber[0]?.balance?.unit);
    const same = withNumber.filter(account => textOf(account?.balance?.unit) === unit);
    const skipped = new Map();
    for (const account of withNumber) {
        const accountUnit = textOf(account?.balance?.unit);
        if (accountUnit === unit) {
            continue;
        }
        skipped.set(accountUnit, (skipped.get(accountUnit) || 0) + 1);
    }
    return {
        mode: 'additive',
        unlimited,
        unit,
        sum: same.reduce((total, account) => total + Number(account.balance.remaining), 0),
        soonSum: null,
        todaySum: null,
        counted: same.length,
        total: list.length,
        skippedUnits: [...skipped].map(([skippedUnit, count]) => ({ unit: skippedUnit, count }))
    };
}

/**
 * 一条 hub 账号 → Accounts.vue 认的老形状（与 Agent2API registry 账号字段对齐）。
 *
 * @param {object} account hub 合并视图里的账号（契约归一后，含 meta）
 * @param {object} channel hub 渠道行（id / channelId / label）
 * @param {number} rank 组内顺序（1 起）
 * @returns {object} 页面账号行
 */
function mapAccountForPage(account, channel, rank) {
    const meta = account?.meta && typeof account.meta === 'object' ? account.meta : {};
    const balance = account?.balance && typeof account.balance === 'object' ? account.balance : null;
    const remaining = numberOrNull(balance?.remaining);
    const zeroBlocked = Boolean(balance)
        && balance.unlimited !== true
        && remaining !== null
        && remaining <= 0;
    const capHit = meta.capsHit === true;
    let limitedReason = '';
    if (capHit) {
        limitedReason = 'magpieCap';
    } else if (zeroBlocked) {
        limitedReason = 'balance';
    } else if (account?.limited === true) {
        limitedReason = 'gateway';
    }
    const accountModels = Array.isArray(meta.accountModels) ? meta.accountModels : [];
    const capabilities = Array.isArray(account?.capabilities) ? account.capabilities : [];
    return {
        id: textOf(account?.id),
        rank,
        name: textOf(account?.name),
        uid: textOf(meta.user),
        userId: '',
        shortId: textOf(account?.id).slice(-8),
        provider: textOf(account?.provider),
        providerLabel: textOf(meta.providerName) || textOf(channel?.label),
        accessId: textOf(account?.accessId),
        enabled: account?.enabled !== false,
        needsRelogin: account?.needsRelogin === true,
        needsReloginReason: '',
        expiresAt: numberOrNull(account?.expiresAt) ?? 0,
        coolingUntil: numberOrNull(account?.coolingUntil) ?? 0,
        quotas: Array.isArray(account?.quotas) ? account.quotas : [],
        limited: capHit || zeroBlocked || account?.limited === true,
        limitedReason,
        blockedSource: zeroBlocked ? 'zero' : '',
        balanceThreshold: 0,
        limiterBlockedModels: [],
        balance,
        usage: account?.usage && typeof account.usage === 'object' ? account.usage : null,
        proxy: meta.proxy && typeof meta.proxy === 'object' ? meta.proxy : null,
        models: accountModels.length > 0 ? accountModels : capabilities,
        modelsKnown: accountModels.length > 0 || capabilities.length > 0,
        canRefresh: null,
        checkedInToday: meta.checkedInToday === true,
        checkedInAt: numberOrNull(meta.checkedInAt) ?? 0,
        streakDays: numberOrNull(meta.streakDays) ?? 0,
        connections: 0,
        source: 'plugin',
        maxConcurrent: 0,
        priority: 0,
        addedAt: 0,
        updatedAt: 0,
        hasCredentials: account?.hasCredentials !== false,
        status: textOf(account?.status),
        routable: account?.routable === true,
        meta
    };
}

/**
 * 接入的「账号与余额」页状态（形状对齐 /api/router/state，供 Accounts.vue 复用）。
 *
 * @param {object} snapshot accessHub 合并快照
 * @param {string} accessId 接入 id
 * @param {object} [options]
 * @param {(provider: string) => number|null} [options.rankOf] 渠道排序表查顺位
 * @returns {object} 与 /api/router/state 同形的状态对象
 */
export function buildAccessStateView(snapshot, accessId, options = {}) {
    const want = textOf(accessId);
    const row = (snapshot?.accesses ?? []).find(item => item.id === want) ?? null;
    const channels = (snapshot?.channels ?? []).filter(channel => channel.accessId === want);
    const accounts = (snapshot?.accounts ?? []).filter(account => account.accessId === want);
    const providers = (snapshot?.modelCatalog?.providers ?? []).filter(provider => provider.accessId === want);
    const modelCountsByChannel = new Map(providers.map(provider => [provider.channelId, provider.counts ?? { total: 0, enabled: 0, disabled: 0 }]));
    const accountsByChannel = new Map();
    for (const account of accounts) {
        const list = accountsByChannel.get(account.channelId) ?? [];
        list.push(account);
        accountsByChannel.set(account.channelId, list);
    }
    const channelRows = [];
    const allAccounts = [];
    let modelTotal = 0;
    let modelEnabled = 0;
    let modelDisabled = 0;
    for (const [index, channel] of channels.entries()) {
        const list = accountsByChannel.get(channel.channelId) ?? [];
        const mapped = list.map((account, idx) => mapAccountForPage(account, channel, idx + 1));
        allAccounts.push(...mapped);
        const counts = {
            total: mapped.length,
            enabled: mapped.filter(account => account.enabled).length,
            enabledState: mapped.filter(account => account.enabled).length,
            disabledState: mapped.filter(account => !account.enabled).length,
            disabled: mapped.filter(account => !account.enabled).length,
            ok: mapped.filter(account => account.routable).length,
            limited: mapped.filter(account => account.limited).length,
            limitNormal: mapped.filter(account => !account.limited).length,
            relogin: mapped.filter(account => account.needsRelogin).length,
            expired: 0
        };
        const sortNo = typeof options.rankOf === 'function' ? options.rankOf(channel.id) : null;
        const modelCounts = modelCountsByChannel.get(channel.channelId) ?? { total: 0, enabled: 0, disabled: 0 };
        modelTotal += Number(modelCounts.total) || 0;
        modelEnabled += Number(modelCounts.enabled) || 0;
        modelDisabled += Number(modelCounts.disabled) || 0;
        channelRows.push({
            id: channel.id,
            channelId: channel.channelId,
            accessId: channel.accessId,
            label: channel.label,
            rank: Number.isFinite(sortNo) && sortNo > 0 ? sortNo : index + 1,
            counts,
            balance: aggregateBalance(mapped),
            modelCounts: {
                total: Number(modelCounts.total) || 0,
                enabled: Number(modelCounts.enabled) || 0,
                disabled: Number(modelCounts.disabled) || 0,
                loaded: true
            },
            sortRule: '',
            accounts: mapped
        });
    }
    const enabledState = allAccounts.filter(account => account.enabled).length;
    const disabledState = allAccounts.length - enabledState;
    const limited = allAccounts.filter(account => account.limited).length;
    return {
        gateway: {
            ok: row ? row.health?.ok === true : false,
            baseUrl: '',
            lastError: row ? (row.error || row.health?.detail || '') : '接入不存在或还没合并快照'
        },
        sync: {
            lastSyncAt: Number(snapshot?.refreshedAt) || 0,
            lastChangedAt: 0,
            intervalSec: 0,
            usageAt: Number(snapshot?.refreshedAt) || 0,
            connectionsAt: 0
        },
        summary: {
            channels: channelRows.length,
            accounts: allAccounts.length,
            enabled: enabledState,
            enabledState,
            disabledState,
            ok: allAccounts.filter(account => account.routable).length,
            limited,
            limitNormal: allAccounts.length - limited,
            relogin: allAccounts.filter(account => account.needsRelogin).length,
            expired: 0,
            disabled: disabledState
        },
        models: {
            total: modelTotal,
            enabled: modelEnabled,
            disabled: modelDisabled
        },
        channels: channelRows,
        capabilityWarnings: [],
        poolAccountWarnings: [],
        poolDeadMembers: [],
        rebindFailures: [],
        pools: [],
        recentChanges: []
    };
}

/**
 * 接入的「模型清单明细」页目录（形状对齐 /api/router/models，供 Models.vue 复用）。
 *
 * provider / model 用裸渠道 id：公共知识库（channelMeta / modelMeta / 精度判定）
 * 一律按裸渠道 id 查，复合键会查不到。
 *
 * @param {object} snapshot accessHub 合并快照
 * @param {string} accessId 接入 id
 * @param {object} [options]
 * @param {object|null} [options.pricing] 目录计价口径（币种 + 汇率）
 * @param {string[]} [options.reasoningLevels] 全局思考档位表
 * @returns {{catalog: object}} 与 /api/router/models 同形的 payload
 */
export function buildAccessCatalogView(snapshot, accessId, options = {}) {
    const want = textOf(accessId);
    const providers = [];
    let total = 0;
    let enabledTotal = 0;
    for (const provider of snapshot?.modelCatalog?.providers ?? []) {
        if (provider.accessId !== want) {
            continue;
        }
        const models = (provider.models ?? []).map(model => {
            const capabilities = model?.capabilities && typeof model.capabilities === 'object' ? model.capabilities : {};
            return {
                id: textOf(model?.id),
                name: textOf(model?.name) || textOf(model?.id),
                provider: textOf(provider.channelId),
                enabled: model?.enabled !== false,
                kind: textOf(model?.meta?.kind) || 'chat',
                maxInputTokens: Number(capabilities.maxInputTokens ?? model?.maxInputTokens) || 0,
                maxOutputTokens: Number(capabilities.maxOutputTokens ?? model?.maxOutputTokens) || 0,
                supportsImages: capabilities.supportsImages === true || model?.supportsImages === true,
                supportsReasoning: capabilities.supportsReasoning === true || model?.supportsReasoning === true,
                supportsToolCall: capabilities.supportsToolCall === true || model?.supportsToolCall === true,
                pricing: model?.pricing && typeof model.pricing === 'object' ? model.pricing : null,
                reasoningLevels: Array.isArray(model?.reasoningLevels) ? model.reasoningLevels : [],
                boundReasoning: null,
                fixedLevel: null,
                upstreamDefaultLevel: null,
                meta: model?.meta && typeof model.meta === 'object' ? model.meta : {}
            };
        });
        const enabled = models.filter(model => model.enabled).length;
        total += models.length;
        enabledTotal += enabled;
        providers.push({
            id: textOf(provider.channelId),
            channelId: textOf(provider.channelId),
            accessId: want,
            label: textOf(provider.label) || textOf(provider.channelId),
            custom: provider.custom === true,
            counts: { total: models.length, enabled, disabled: models.length - enabled },
            models
        });
    }
    return {
        catalog: {
            providers,
            counts: { total, enabled: enabledTotal, disabled: total - enabledTotal },
            pricing: options.pricing && typeof options.pricing === 'object'
                ? options.pricing
                : { currency: 'cny', fxRate: null },
            reasoningLevels: Array.isArray(options.reasoningLevels) ? options.reasoningLevels : [],
            lastSyncAt: Number(snapshot?.refreshedAt) || 0
        }
    };
}

/**
 * 接入的「限制器配置」页快照（形状对齐 /api/router/limiters，供 Limiters.vue 复用）。
 * 适配器把 providers.json 的用量上限映射成同形的 limiterGroups / limiterStates 挂在 account.meta。
 *
 * @param {object} snapshot accessHub 合并快照
 * @param {string} accessId 接入 id
 * @param {object} [options]
 * @param {(provider: string) => number|null} [options.rankOf] 渠道排序表查顺位
 * @returns {object} buildLimiterSnapshot 的结果
 */
export function buildAccessLimitersView(snapshot, accessId, options = {}) {
    const want = textOf(accessId);
    const channels = (snapshot?.channels ?? [])
        .filter(channel => channel.accessId === want)
        .map((channel, index) => {
            const sortNo = typeof options.rankOf === 'function' ? options.rankOf(channel.id) : null;
            return {
                id: channel.id,
                label: channel.label,
                rank: Number.isFinite(sortNo) && sortNo > 0 ? sortNo : index + 1
            };
        });
    const channelById = new Map((snapshot?.channels ?? []).map(channel => [channel.id, channel]));
    const accounts = [];
    const groupsById = new Map();
    const statesById = new Map();
    for (const account of (snapshot?.accounts ?? []).filter(item => item.accessId === want)) {
        const meta = account?.meta && typeof account.meta === 'object' ? account.meta : {};
        const channel = channelById.get(account?.provider);
        groupsById.set(account.id, Array.isArray(meta.limiterGroups) ? meta.limiterGroups : []);
        statesById.set(account.id, Array.isArray(meta.limiterStates) ? meta.limiterStates : null);
        const balance = account?.balance && typeof account.balance === 'object' ? account.balance : null;
        const remaining = numberOrNull(balance?.remaining);
        const zeroBlocked = Boolean(balance) && balance.unlimited !== true && remaining !== null && remaining <= 0;
        accounts.push({
            id: textOf(account?.id),
            provider: textOf(account?.provider),
            providerLabel: textOf(meta.providerName) || textOf(channel?.label),
            name: textOf(account?.name),
            shortId: textOf(account?.id).slice(-8),
            enabled: account?.enabled !== false,
            status: textOf(account?.status),
            limited: meta.capsHit === true || zeroBlocked || account?.limited === true,
            limitedReason: meta.capsHit === true ? 'magpieCap' : (zeroBlocked ? 'balance' : ''),
            balance
        });
    }
    const at = Number(snapshot?.refreshedAt) || Date.now();
    return buildLimiterSnapshot({
        accounts,
        channels,
        groupsById,
        statesById,
        accountsAt: at,
        usageAt: at
    });
}
