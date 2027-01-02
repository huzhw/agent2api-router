import { buildLimiterSnapshot } from './limiterView.js';
import { orderAccountsForPick } from './scheduler.js';
import { soonestCreditExpiry } from '../../shared/creditExpiry.js';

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

/** 账号级门卫原因码 → 人话（与调度排名页 accountBlockTextOf 同一套词） */
const ACCOUNT_BLOCK_TEXT = Object.freeze({
    disabled: '已停用',
    noCredentials: '凭证缺失',
    needsRelogin: '要重登',
    expired: '凭证过期',
    gatewayCooling: '网关冷却中',
    localCooldown: '本侧冷却中',
    missing: '账号不存在',
    dailyCallLimit: '达今日调用上限'
});

/**
 * 账号不可选原因：优先用调度器门卫给的原因码（channelState.accountBlockReason），
 * 没命中时按适配器可路由读数回落（余额受限 / 冷却中 / 网关限流 / 不可路由）。
 * 可选时返回空串。
 *
 * @param {object} account 接入快照账号
 * @param {string|null} blockCode 门卫原因码
 * @param {boolean} routable 合并本侧冷却后的可路由结论
 * @returns {string} 人话原因；空串 = 可选
 */
function accountBlockText(account, blockCode, routable) {
    if (blockCode) {
        return ACCOUNT_BLOCK_TEXT[blockCode] ?? '不可选';
    }
    if (routable) {
        return '';
    }
    const limitedReason = account?.limitedReason ?? account?.lastError ?? '';
    if (limitedReason === 'balance') {
        return '余额受限';
    }
    if (limitedReason === 'balanceRange') {
        return '区间限制·攒分中';
    }
    if (limitedReason === 'dailyCallLimit') {
        return '达今日调用上限';
    }
    if (limitedReason === 'cooldown') {
        return '冷却中';
    }
    if (limitedReason === 'gateway') {
        return '网关限流';
    }
    return '不可路由';
}

/**
 * 号 × 模型排除列表：Router 本侧排除（如 WorkBuddy 6004 规则写入的 accountModelExclusion）
 * 与网关侧模型级限流（账号快照 rateLimits 归一出来的 gatewayModelLimits）合并展示。
 * 同一模型两边都有时保留恢复时刻更晚的那条；只列还没到期的。
 */
function modelExclusionsOf(account, routerExclusions, now) {
    const merged = new Map();
    for (const item of Array.isArray(routerExclusions) ? routerExclusions : []) {
        const model = textOf(item?.model);
        const until = Number(item?.until) || 0;
        if (!model || until <= now) {
            continue;
        }
        merged.set(model.toLowerCase(), { ...item, model, until, reason: textOf(item?.reason) });
    }
    const gatewayLimits = account?.gatewayModelLimits;
    if (gatewayLimits && typeof gatewayLimits === 'object' && !Array.isArray(gatewayLimits)) {
        for (const [model, value] of Object.entries(gatewayLimits)) {
            const until = Number(value) || 0;
            if (!model || until <= now) {
                continue;
            }
            const key = model.toLowerCase();
            const existing = merged.get(key);
            if (existing && existing.until >= until) {
                continue;
            }
            merged.set(key, {
                model,
                until,
                reason: '网关侧模型限流（只挡该号在这个模型上，同号其他模型照常）',
                at: 0
            });
        }
    }
    return [...merged.values()];
}

/**
 * 通用接入「账号与额度」页读数（形状对齐 /api/router/access/accounts，供 AccessGenericAccounts.vue 用）。
 *
 * 在接入层快照之外，把调度侧的运行时读数一起拼进来：
 * - 排序：渠道按渠道排序表顺位、渠道内按当前选号策略（accountPickMode）的挑选顺序（游标只读，不推进）；
 *   未进池的号排在进池号之后、顺序号留空（调度不会选它）；
 * - 活跃 / 锁号：渠道当前活跃号、处理中、换号锁、渠道退避；
 * - 冷却：适配器冷却与 Router 本侧冷却取更晚，附原因与出口连带（锁号作用域=渠道+出口）；
 * - 号 × 模型排除：Router 本侧（如 WorkBuddy 6004 模型限流）逐号列出。
 *
 * 纯函数、只读：channelState / 排序策略 / 渠道顺位都通过 options 注入，便于单测。
 *
 * @param {object} snapshot accessHub 合并快照
 * @param {string} accessId 接入 id
 * @param {object} [options]
 * @param {number} [options.now] 当前时刻（毫秒）
 * @param {(provider: string) => number|null} [options.rankOf] 渠道排序表查询
 * @param {(provider: string) => string} [options.familyKeyOf] 渠道 → 族键（channelState 键）
 * @param {object[]} [options.stateRows] channelState.snapshot(now) 的行
 * @param {object} [options.restrictions] channelState.restrictions(now)
 * @param {(account: object) => string|null} [options.blockReasonOf] 调度器账号门卫
 * @param {(provider: string) => number} [options.cursorOf] 只读游标位置
 * @param {(provider: string) => string[]} [options.attachedIdsOf] 该渠道进池（池成员）账号 id
 * @param {string} [options.pickMode] 'expiry' | 'cursor'
 * @param {number} [options.freshSec] 积分到期读数新鲜度门槛（秒）
 * @returns {{accessId: string, at: number, error: string, channels: object[], accounts: object[]}}
 *          与旧接口同形，新增 channels 与账号的调度读数
 */
export function buildAccessAccountsView(snapshot, accessId, options = {}) {
    const want = textOf(accessId);
    const nowRaw = Number(options.now);
    const now = Number.isFinite(nowRaw) && nowRaw > 0 ? nowRaw : Date.now();
    const row = (snapshot?.accesses ?? []).find(item => item.id === want) ?? null;
    const channels = (snapshot?.channels ?? []).filter(channel => channel.accessId === want);
    const accounts = (snapshot?.accounts ?? []).filter(account => account.accessId === want);
    const familyKeyOf = typeof options.familyKeyOf === 'function'
        ? options.familyKeyOf
        : (provider) => textOf(provider);
    const rankOf = typeof options.rankOf === 'function' ? options.rankOf : () => null;
    const blockReasonOf = typeof options.blockReasonOf === 'function' ? options.blockReasonOf : () => null;
    const cursorOf = typeof options.cursorOf === 'function' ? options.cursorOf : () => 0;
    const attachedIdsOf = typeof options.attachedIdsOf === 'function' ? options.attachedIdsOf : () => [];
    const pickMode = options.pickMode === 'expiry' ? 'expiry' : 'cursor';
    const freshSec = Math.max(0, Number(options.freshSec) || 0);
    const stateRows = Array.isArray(options.stateRows) ? options.stateRows : [];
    const restrictions = options.restrictions && typeof options.restrictions === 'object' ? options.restrictions : {};

    /** 渠道状态按族键建表；账号冷却按「族键 + 账号 id」建表 */
    const stateByFamily = new Map();
    const coolingCountByFamily = new Map();
    const localCooldowns = new Map();
    for (const channel of stateRows) {
        stateByFamily.set(channel.provider, channel);
        const cooldowns = Array.isArray(channel.cooldowns) ? channel.cooldowns : [];
        coolingCountByFamily.set(channel.provider, cooldowns.length);
        for (const item of cooldowns) {
            localCooldowns.set(`${channel.provider}\u0000${item.accountId}`, item);
        }
    }
    /** Router 本侧「号 × 模型排除」（restrictions.accountModels 的 provider 已是族键） */
    const exclusionsByAccount = new Map();
    const exclusionCountByFamily = new Map();
    for (const item of Array.isArray(restrictions.accountModels) ? restrictions.accountModels : []) {
        if (!item || !item.accountId || !item.model) {
            continue;
        }
        const until = Number(item.until) || 0;
        if (until <= now) {
            continue;
        }
        const key = `${item.provider}\u0000${item.accountId}`;
        const list = exclusionsByAccount.get(key) ?? [];
        list.push({
            model: String(item.model),
            until,
            reason: textOf(item.reason),
            at: Number(item.at) || 0
        });
        exclusionsByAccount.set(key, list);
        exclusionCountByFamily.set(item.provider, (exclusionCountByFamily.get(item.provider) ?? 0) + 1);
    }

    /** 渠道分组的账号（选号顺序按渠道各自排） */
    const accountsByProvider = new Map();
    for (const account of accounts) {
        const list = accountsByProvider.get(account.provider) ?? [];
        list.push(account);
        accountsByProvider.set(account.provider, list);
    }
    /** 账号 id → 渠道内挑选顺序（1 起；未进池 / 池成员清单缺失时不登记） */
    const pickOrderById = new Map();
    for (const [provider, list] of accountsByProvider) {
        const attached = attachedIdsOf(provider);
        const attachedSet = new Set((Array.isArray(attached) ? attached : []).map(item => String(item)));
        const accountById = new Map(list.map(account => [account.id, account]));
        const poolIds = list.map(account => account.id).filter(id => attachedSet.has(id));
        // 池里没有这条渠道的成员时，按渠道全部账号排（顺序号仅作参考）
        const baseIds = poolIds.length > 0 ? poolIds : list.map(account => account.id);
        if (baseIds.length === 0) {
            continue;
        }
        const cursorStart = Math.max(0, Number(cursorOf(provider)) || 0) % baseIds.length;
        const ordered = orderAccountsForPick(baseIds, accountById, {
            mode: pickMode,
            freshSec,
            cursorStart,
            now
        });
        ordered.forEach((id, index) => {
            pickOrderById.set(id, index + 1);
        });
    }

    /** 渠道运行态行：顺位 / 活跃号 / 处理中 / 换号锁 / 渠道退避 / 冷却与排除计数 */
    const channelRows = channels.map((channel, index) => {
        const family = familyKeyOf(channel.id);
        const state = stateByFamily.get(family) ?? null;
        const rawRank = Number(rankOf(channel.id));
        const rank = Number.isFinite(rawRank) && rawRank > 0 ? rawRank : index + 1;
        const list = accountsByProvider.get(channel.id) ?? [];
        const activeAccountId = state?.activeAccountId ? String(state.activeAccountId) : '';
        const activeAccount = activeAccountId
            ? (list.find(account => account.id === activeAccountId) ?? null)
            : null;
        return {
            provider: channel.id,
            channelId: channel.channelId,
            label: channel.label ?? '',
            rank,
            order: index,
            accountCount: list.length,
            activeAccountId,
            activeAccountName: activeAccount?.name ?? '',
            inFlight: Number(state?.inFlight) || 0,
            switching: state?.switching === true,
            switchLocked: state?.switchLocked === true,
            switchLockUntil: Number(state?.switchLockUntil) || 0,
            channelCooling: state?.channelCooling === true,
            channelCooldownUntil: Number(state?.channelCooldownUntil) || 0,
            channelCooldownReason: state?.channelCooldownReason ?? '',
            coolingCount: coolingCountByFamily.get(family) ?? 0,
            modelExclusionCount: exclusionCountByFamily.get(family) ?? 0
        };
    });
    channelRows.sort((left, right) => {
        if (left.rank !== right.rank) {
            return left.rank - right.rank;
        }
        return left.order - right.order;
    });
    const channelOrderByProvider = new Map();
    for (const channel of channelRows) {
        channelOrderByProvider.set(channel.provider, channelOrderByProvider.size);
        delete channel.order;
    }

    const accountRows = accounts.map(account => {
        const family = familyKeyOf(account.provider);
        const state = stateByFamily.get(family) ?? null;
        const local = localCooldowns.get(`${family}\u0000${account.id}`) ?? null;
        const adapterCoolingUntil = Number(account.coolingUntil) || 0;
        const routerCoolingUntil = local && Number(local.until) > now ? Number(local.until) : 0;
        const coolingUntil = Math.max(adapterCoolingUntil, routerCoolingUntil);
        const coolingActive = coolingUntil > now;
        // 余额区间限制（迟滞）：攒分中的号 Router 选路时直接跳过（与调度器同口径）
        const rangeBlocked = account?.balanceRange?.blocked === true;
        const routable = account.routable === true && !coolingActive && !rangeBlocked;
        const blockCode = blockReasonOf(account);
        const soonest = soonestCreditExpiry(account.usage, now);
        return {
            id: account.id,
            accessId: want,
            provider: account.provider,
            channelId: account.channelId,
            name: account.name ?? '',
            status: account.status,
            enabled: account.enabled === true,
            /** 本侧冷却中也不可路由（调度器门卫同口径：accountBlockReason 认 localCooldown） */
            routable,
            /** 不可选原因（人话；空串 = 可选） */
            blockReason: accountBlockText(account, blockCode, routable),
            /** 余额区间限制读数（迟滞）：攒分中 / 放量中 / 读数缺失过期；没配置的渠道为 null */
            balanceRange: account.balanceRange ?? null,
            /** 渠道内挑选顺序（按当前选号策略；未进池的号 null） */
            pickOrder: pickOrderById.get(account.id) ?? null,
            /** 是否该渠道当前活跃号 */
            active: state?.activeAccountId === account.id,
            needsRelogin: account.needsRelogin === true,
            expiresAt: account.expiresAt ?? 0,
            coolingUntil,
            /** 本侧冷却原因（人话，页面悬停展示；适配器侧冷却没有原因时留空） */
            coolingReason: local?.reason || '',
            /** 出口级锁旁注（策略=渠道+出口时同出口的号一起上锁） */
            coolingEgress: local?.egress || '',
            coolingSiblings: Array.isArray(local?.siblings) ? local.siblings : [],
            balance: account.balance ?? null,
            quotas: account.quotas ?? [],
            creditExpiry: soonest
                ? {
                    at: soonest.at,
                    source: soonest.source,
                    remain: soonest.remain,
                    unit: soonest.unit,
                    /** 这份积分读数的上游快照时刻（适配器可能带；没有就 0，页面不写） */
                    snapshotAt: Number(account.usage?.snapshotAt) || 0
                }
                : null,
            /** 号 × 模型排除：Router 本侧（如 WorkBuddy 6004）+ 网关侧模型级限流（rateLimits[模型]） */
            modelExclusions: modelExclusionsOf(account, exclusionsByAccount.get(`${family}\u0000${account.id}`) ?? [], now),
            /** 适配器附加的只读读数（如 workbuddy 的模型级限流 / 逐号额度窗口 / 逐号积分），页面按需展示 */
            meta: account.meta ?? {}
        };
    });
    // 排序：渠道顺位 → 渠道内挑选顺序（未进池的号排后）→ 账号 id
    accountRows.sort((left, right) => {
        const leftChannel = channelOrderByProvider.has(left.provider)
            ? channelOrderByProvider.get(left.provider)
            : Number.MAX_SAFE_INTEGER;
        const rightChannel = channelOrderByProvider.has(right.provider)
            ? channelOrderByProvider.get(right.provider)
            : Number.MAX_SAFE_INTEGER;
        if (leftChannel !== rightChannel) {
            return leftChannel - rightChannel;
        }
        const leftOrder = left.pickOrder === null ? Number.MAX_SAFE_INTEGER : left.pickOrder;
        const rightOrder = right.pickOrder === null ? Number.MAX_SAFE_INTEGER : right.pickOrder;
        if (leftOrder !== rightOrder) {
            return leftOrder - rightOrder;
        }
        return String(left.id).localeCompare(String(right.id));
    });

    return {
        accessId: want,
        at: Number(snapshot?.refreshedAt) || 0,
        /** 接入没登记 / 快照还没合并 / 该接入同步报错：页面按这句话提示，不白屏 */
        error: row ? (row.error ?? '') : '接入快照还没合并，或这个接入没登记',
        channels: channelRows,
        accounts: accountRows
    };
}
