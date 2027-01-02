import { isValidAccessId, isValidChannelId } from '../../../shared/accessKey.js';

/**
 * 接入适配器契约：Router 内核只认这一份形状，不认任何具体网关的字段。
 *
 * 一个「接入」= 一个反代上游（Agent2API 网关 / zcode2api / 以后再加的任意网关）。
 * 适配器负责把上游的账号、模型、池组、额度翻译成统一快照，并回答两个问题：
 * 1. 这次请求具体发到哪（resolveTarget）；
 * 2. 上游这类错误该怎么分级（classifyError，可选）。
 *
 * 契约版本：v1。改动字段必须同步 hub / scheduler / proxy / 适配器与契约测试。
 *
 * 接入类型（kind）不在这里枚举：类型 → 适配器工厂登记在 access/registry.js，
 * 加一个反代只写适配器 + 配置。这里只管「适配器形状对不对」。
 */

/** 接入能力位默认值：适配器没声明的一律按「不支持」处理，避免内核误判 */
export const ACCESS_CAPABILITY_DEFAULTS = Object.freeze({
    /** 能否按账号定向（决定这个接入能不能做单活跃号 + 换号） */
    singleAccount: false,
    /** 是否有可读的模型目录 */
    catalog: false,
    /** 是否有可读的余额 / 额度 */
    balance: false,
    /** 是否有签到能力（目前只有 Agent2API 有） */
    checkin: false,
    /** 是否需要在网关侧维护单号组 / 单号 key（写操作） */
    groups: false,
    /** 是否有独立的用量源（账本按接入分账时用） */
    usage: false
});

/** 账号状态归一：把各家的状态词收敛成页面能统一判断的几档 */
const ACCOUNT_STATUS = new Set(['active', 'limited', 'disabled', 'expired', 'relogin', 'unverified', 'unknown']);

function textOf(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function numberOrNull(value) {
    // null / undefined / 空串是「未查询」，不能折成 0（Number(null) === 0 会把未知额度判成没额度）
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function arrayOf(value) {
    return Array.isArray(value) ? value : [];
}

/**
 * 归一能力位：只收对象，未知键丢弃，已知键必须布尔。
 *
 * @param {object} input 适配器声明的能力位
 * @returns {object} 补齐默认值后的能力位
 */
export function normalizeCapabilities(input) {
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const result = {};
    for (const key of Object.keys(ACCESS_CAPABILITY_DEFAULTS)) {
        result[key] = typeof source[key] === 'boolean' ? source[key] : ACCESS_CAPABILITY_DEFAULTS[key];
    }
    return result;
}

/**
 * 归一渠道：接入内的一个渠道（Agent2API 的 provider / zcode2api 的 zcode）。
 *
 * @param {object} raw 适配器给的渠道
 * @returns {object|null} 归一结果；id 非法返回 null
 */
export function normalizeChannel(raw) {
    const id = textOf(raw?.id);
    if (!isValidChannelId(id)) {
        return null;
    }
    return {
        id,
        label: textOf(raw?.label) || id,
        /** 接入内的族键：同家上游的插件条目归到同一个键；缺省就是渠道自己 */
        familyKey: isValidChannelId(raw?.familyKey) ? raw.familyKey : id,
        /** 页面展示用的附加信息（官方性、短名等），内核不读 */
        meta: raw?.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : {}
    };
}

/**
 * 归一网关侧模型级限流表（可选，跨接入通用）：
 * 键为模型 id（统一小写，与调度器模型名比较），值为恢复时刻毫秒；空对象 = 没有模型级限流。
 */
function normalizeGatewayModelLimits(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return out;
    }
    for (const [model, value] of Object.entries(raw)) {
        const key = textOf(model).toLowerCase();
        const until = numberOrNull(value);
        if (!key || until === null || until <= 0) {
            continue;
        }
        out[key] = until;
    }
    return out;
}

/**
 * 归一账号。
 *
 * 账号 id 必须在所有接入之间唯一（各家网关的 id 形态不同，实际不会撞）；
 * hub 合并时发现跨接入重名会丢弃后到的那家并从它的池成员里摘掉，记 issues，
 * 不在这里拼前缀（拼了会改变适配器出站时用的账号 id）。
 * `channelId` 必须能在同一份快照的 channels 里找到，否则算孤儿账号（记 issues，不进调度）。
 *
 * @param {object} raw 适配器给的账号
 * @returns {object|null} 归一结果；缺 id / channelId 返回 null
 */
export function normalizeAccount(raw) {
    const id = textOf(raw?.id);
    const channelId = textOf(raw?.channelId);
    if (!id || !isValidChannelId(channelId)) {
        return null;
    }
    const statusText = textOf(raw?.status).toLowerCase();
    // 白名单外的状态词统一按 unknown：未知状态一律不判可路由（routable 要求 active）
    const status = ACCOUNT_STATUS.has(statusText) ? statusText : 'unknown';
    const quotas = arrayOf(raw?.quotas).map(bucket => ({
        model: textOf(bucket?.model),
        remaining: numberOrNull(bucket?.remaining),
        used: numberOrNull(bucket?.used),
        total: numberOrNull(bucket?.total),
        expiresAt: numberOrNull(bucket?.expiresAt)
    })).filter(bucket => bucket.model !== '');
    const expiresAt = numberOrNull(raw?.expiresAt) ?? 0;
    const coolingUntil = numberOrNull(raw?.cooldownUntil ?? raw?.coolingUntil) ?? 0;
    const needsRelogin = raw?.needsRelogin === true || status === 'relogin';
    const enabled = raw?.enabled !== false && status !== 'disabled';
    return {
        id,
        channelId,
        name: textOf(raw?.name) || id,
        status,
        /**
         * 是否允许参与选路（适配器自己的判定；内核不再猜状态词）。
         * 缺省按状态推断：active 且启用、不要重登、没过期才算可路由。
         */
        routable: raw?.routable !== false
            && enabled
            && !needsRelogin
            && !(expiresAt > 0 && expiresAt <= Date.now())
            && status === 'active',
        /** 该号能服务的模型 id（小写比较由适配器负责，这里原样保存展示） */
        capabilities: arrayOf(raw?.capabilities).map(item => textOf(item)).filter(Boolean),
        /** 余额读数：remaining=null 表示未查询；unlimited=true 表示不限量 */
        balance: raw?.balance && typeof raw.balance === 'object'
            ? {
                remaining: numberOrNull(raw.balance.remaining),
                /** 总量（可空）：有就便于页面写「剩余 / 总量」，没有不影响零额度硬闸 */
                total: numberOrNull(raw.balance.total),
                unlimited: raw.balance.unlimited === true,
                unit: textOf(raw.balance.unit),
                source: textOf(raw.balance.source),
                at: numberOrNull(raw.balance.at)
            }
            : null,
        /**
         * 余额明细（可选）：逐份积分包 / 额度窗口，含 expireAt / expiresAt。
         * 调度器「到期优先」与账号页「积分到期」读它；适配器不提供就是 null，
         * 按「没有到期读数」处理（回退游标顺序）。原样透传，内核只读不改。
         */
        usage: raw?.usage && typeof raw.usage === 'object' && !Array.isArray(raw.usage) ? raw.usage : null,
        /**
         * 余额区间限制（迟滞）的判定结果（可选，跨接入通用）：
         * { enabled, armed, blocked, unknown, remaining, unit, floor, ceil, window, note }。
         * 由 balanceRange 模块在账号快照重建时算好，适配器原样透传；内核只读不改。
         * blocked=true = 这个号在攒分中（读数没到上限），调度器选路时跳过它。
         */
        balanceRange: raw?.balanceRange && typeof raw.balanceRange === 'object' && !Array.isArray(raw.balanceRange)
            ? { ...raw.balanceRange }
            : null,
        /**
         * 受限原因（可选）：'balanceRange' = 余额区间限制攒分中；其余沿用各接入自己的口径。
         * 与 lastError 分开：lastError 是上游错误文案，limitedReason 是内核门卫认的原因码。
         */
        limitedReason: textOf(raw?.limitedReason),
        quotas,
        /** 内核门卫（channelState.accountBlockReason）认的旧字段名，契约层统一补齐 */
        enabled,
        hasCredentials: raw?.hasCredentials !== false,
        needsRelogin,
        expiresAt,
        limited: raw?.limited === true || status === 'limited',
        coolingUntil,
        /** 页面/适配器沿用的别名 */
        cooldownUntil: coolingUntil,
        /** 网关侧模型级限流（小写模型 id → 恢复毫秒）：只挡该号 × 该模型，同号其它模型照常 */
        gatewayModelLimits: normalizeGatewayModelLimits(raw?.gatewayModelLimits),
        failStreak: numberOrNull(raw?.failStreak),
        lastOkAt: numberOrNull(raw?.lastOkAt),
        lastError: textOf(raw?.lastError),
        /** 适配器透传的原始字段（页面按接入展示用），内核不读 */
        meta: raw?.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : {}
    };
}

/**
 * 归一模能力位：与现有 scheduler / models 页的字段名对齐。
 *
 * @param {object} raw 适配器给的模型能力位
 * @returns {object} 统一能力位
 */
export function normalizeModelCapabilities(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    return {
        maxInputTokens: numberOrNull(source.maxInputTokens) ?? 0,
        maxOutputTokens: numberOrNull(source.maxOutputTokens) ?? 0,
        supportsImages: source.supportsImages === true,
        supportsToolCall: source.supportsToolCall === true,
        supportsReasoning: source.supportsReasoning === true
    };
}

/**
 * 归一模型条目（渠道 × 模型）。
 *
 * @param {object} raw 适配器给的模型
 * @returns {object|null} 归一结果；缺 id / channelId 返回 null
 */
export function normalizeModel(raw) {
    const id = textOf(raw?.id);
    const channelId = textOf(raw?.channelId);
    if (!id || !isValidChannelId(channelId)) {
        return null;
    }
    return {
        id,
        name: textOf(raw?.name) || id,
        channelId,
        enabled: raw?.enabled !== false,
        capabilities: normalizeModelCapabilities(raw?.capabilities),
        /** 计价：页面展示与成本排序用；null = 未定价 */
        pricing: raw?.pricing && typeof raw.pricing === 'object' && !Array.isArray(raw.pricing) ? raw.pricing : null,
        reasoningLevels: arrayOf(raw?.reasoningLevels).map(level => textOf(level)).filter(Boolean),
        /** 页面展示用的来源标记（如自定义渠道），内核不读 */
        meta: raw?.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : {}
    };
}

/**
 * 归一池组成员。
 *
 * @param {object} raw 适配器给的成员
 * @param {Set<string>} channelIds 本快照内合法渠道 id
 * @returns {object|null} 归一结果；渠道不存在返回 null
 */
export function normalizePoolMember(raw, channelIds) {
    const channelId = textOf(raw?.channelId);
    const model = textOf(raw?.model);
    if (!channelIds.has(channelId) || !model) {
        return null;
    }
    const accounts = arrayOf(raw?.accounts).map(item => textOf(item)).filter(Boolean);
    // 能力位缺失要保持 null：scheduler 的 noCapability 淘汰分支靠它区分「没声明」与「声明了全 0」
    const capabilities = raw?.capabilities && typeof raw.capabilities === 'object' && !Array.isArray(raw.capabilities)
        ? normalizeModelCapabilities(raw.capabilities)
        : null;
    return {
        channelId,
        model,
        accounts: [...new Set(accounts)],
        capabilities,
        maxTier: Math.max(0, Math.round(Number(raw?.maxTier) || 0)),
        gatewayOrder: Math.round(Number(raw?.gatewayOrder) || 0)
    };
}

/**
 * 归一池组：池是「候选名单」，成员是渠道 × 模型 + 可用账号。
 *
 * @param {object} raw 适配器给的池组
 * @param {Set<string>} channelIds 本快照内合法渠道 id
 * @returns {object|null} 归一结果；没有合法成员返回 null
 */
export function normalizePool(raw, channelIds) {
    const members = arrayOf(raw?.members)
        .map(member => normalizePoolMember(member, channelIds))
        .filter(Boolean);
    if (members.length === 0) {
        return null;
    }
    const id = textOf(raw?.id) || 'default';
    return {
        id,
        name: textOf(raw?.name) || id,
        members
    };
}

/**
 * 归一健康读数。
 *
 * @param {object} raw 适配器给的 health
 * @returns {object} 统一健康读数
 */
export function normalizeHealth(raw) {
    return {
        ok: raw?.ok === true,
        version: textOf(raw?.version),
        detail: textOf(raw?.detail),
        checkedAt: numberOrNull(raw?.checkedAt) ?? 0
    };
}

/**
 * 归一一份接入快照：渠道 / 账号 / 模型 / 池组全部走同一套校验。
 *
 * 返回的 issues 不抛错，交给 hub 记日志并暴露到页面：上游少一个字段不该让整轮同步失败。
 *
 * @param {object} raw 适配器 snapshot() 的返回
 * @param {{accessId: string, kind: string, label?: string}} meta 接入元信息
 * @returns {object} 归一后的快照
 */
export function normalizeSnapshot(raw, meta) {
    if (!isValidAccessId(meta?.accessId)) {
        throw new Error(`接入 id 不合法：${String(meta?.accessId)}`);
    }
    const source = raw && typeof raw === 'object' ? raw : {};
    const issues = [];
    const channels = [];
    const channelIds = new Set();
    for (const item of arrayOf(source.channels)) {
        const channel = normalizeChannel(item);
        if (!channel) {
            issues.push(`渠道条目非法：${JSON.stringify(item)?.slice(0, 80)}`);
            continue;
        }
        if (channelIds.has(channel.id)) {
            issues.push(`渠道重复：${channel.id}`);
            continue;
        }
        channelIds.add(channel.id);
        channels.push(channel);
    }
    const accounts = [];
    for (const item of arrayOf(source.accounts)) {
        const account = normalizeAccount(item);
        if (!account) {
            issues.push(`账号条目非法：${JSON.stringify(item)?.slice(0, 80)}`);
            continue;
        }
        if (!channelIds.has(account.channelId)) {
            issues.push(`账号 ${account.id} 指向不存在的渠道 ${account.channelId}`);
            continue;
        }
        accounts.push(account);
    }
    const models = [];
    for (const item of arrayOf(source.models)) {
        const model = normalizeModel(item);
        if (!model) {
            issues.push(`模型条目非法：${JSON.stringify(item)?.slice(0, 80)}`);
            continue;
        }
        if (!channelIds.has(model.channelId)) {
            issues.push(`模型 ${model.id} 指向不存在的渠道 ${model.channelId}`);
            continue;
        }
        models.push(model);
    }
    const pools = [];
    for (const item of arrayOf(source.pools)) {
        const pool = normalizePool(item, channelIds);
        if (!pool) {
            issues.push(`池组条目没有合法成员：${JSON.stringify(item)?.slice(0, 80)}`);
            continue;
        }
        pools.push(pool);
    }
    return {
        accessId: meta.accessId,
        kind: textOf(meta.kind),
        label: textOf(meta.label) || meta.accessId,
        syncedAt: numberOrNull(source.syncedAt) ?? 0,
        health: normalizeHealth(source.health),
        channels,
        accounts,
        models,
        pools,
        issues
    };
}

/**
 * 空快照：接入未启动 / 未同步时用，保证 hub 永远能拿到完整形状。
 *
 * @param {{accessId: string, kind: string, label?: string}} meta 接入元信息
 * @returns {object} 空快照
 */
export function emptySnapshot(meta) {
    return normalizeSnapshot({}, meta);
}

/**
 * 适配器契约校验：缺方法 / id 非法 / kind 不是非空串，在注册时就抛错，别等到选路才炸。
 * 「kind 有没有登记适配器」由 access/registry.js 的 createAccessAdapter 把关。
 *
 * @param {object} adapter 适配器实例
 * @returns {object} 原适配器（便于链式注册）
 */
export function assertAdapter(adapter) {
    if (!adapter || typeof adapter !== 'object') {
        throw new Error('接入适配器必须是对象');
    }
    if (!isValidAccessId(adapter.id)) {
        throw new Error(`接入适配器 id 不合法：${String(adapter.id)}`);
    }
    if (typeof adapter.kind !== 'string' || adapter.kind.trim() === '') {
        throw new Error(`接入 ${adapter.id} 的 kind 必须是非空字符串`);
    }
    if (typeof adapter.snapshot !== 'function') {
        throw new Error(`接入 ${adapter.id} 缺少 snapshot()`);
    }
    if (typeof adapter.resolveTarget !== 'function') {
        throw new Error(`接入 ${adapter.id} 缺少 resolveTarget()`);
    }
    return adapter;
}
