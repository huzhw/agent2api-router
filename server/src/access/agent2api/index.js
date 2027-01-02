import { readGatewayKey } from '../../config.js';
import { channelFamiliesOf, familyKeyOf } from '../../../../shared/channelFamily.js';
import { externalModelId } from '../../groupReconciler.js';

/**
 * Agent2API 接入适配器（契约 v1）。
 *
 * 只做包装：账号、渠道、模型目录、池组与余额都来自 registry 已经同步好的 state，
 * 这里不重新拉网关、不写任何状态，也不改变 registry 的调度语义。
 * 内核（hub / scheduler / proxy）只认 contract.js 的 v1 形状，具体字段翻译全部收在本文件。
 */

const ADAPTER_ID = 'agent2api';
const ADAPTER_KIND = 'agent2api';
const ADAPTER_LABEL = 'Agent2API';

/** 接入能力位：Agent2API 网关具备全套账号 / 目录 / 余额 / 签到 / 单号组 / 用量能力 */
const ADAPTER_CAPABILITIES = Object.freeze({
    singleAccount: true,
    catalog: true,
    balance: true,
    checkin: true,
    groups: true,
    usage: true
});

/**
 * 取非空字符串；非字符串一律折成空串。
 *
 * @param {unknown} value 待转换值
 * @returns {string} 字符串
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

/**
 * 数字归一：非有限数按 0 处理。
 *
 * @param {unknown} value 待转换值
 * @returns {number} 数字或 0
 */
function numberOrZero(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return 0;
    }
    return number;
}

/**
 * registry 状态兜底：registry 还没初始化时也返回完整空形状，快照不抛错。
 *
 * @param {object} registry registry 实例
 * @returns {object} state
 */
function readState(registry) {
    const state = registry?.state;
    if (!state || typeof state !== 'object') {
        return {
            gatewayOk: false,
            lastError: 'registry 未就绪',
            lastSyncAt: 0,
            channels: [],
            accounts: [],
            modelCatalog: { providers: [] }
        };
    }
    return state;
}

/**
 * 渠道族表：口径与 index.js 的 refreshChannelFamilies 完全一致。
 * 渠道 id 与账号 provider 取并集，labels 做显示名桥接（插件条目 id 与主渠道不同构时靠它归族）。
 *
 * @param {object} state registry 状态
 * @returns {Map<string, string[]>} 族键 → 成员渠道 id
 */
function buildFamilyKeys(state) {
    const ids = new Set();
    const labels = new Map();
    const accounts = Array.isArray(state.accounts) ? state.accounts : [];
    for (const account of accounts) {
        const provider = textOf(account?.provider);
        if (provider) {
            ids.add(provider);
        }
    }
    const channels = Array.isArray(state.channels) ? state.channels : [];
    for (const channel of channels) {
        const id = textOf(channel?.id);
        if (!id) {
            continue;
        }
        ids.add(id);
        labels.set(id, textOf(channel?.label));
    }
    return channelFamiliesOf([...ids], { labels });
}

/**
 * 账号状态归一：停用 > 要重登 > 已到期 > 受限 > 正常，与 registry 的 categorize 同序。
 *
 * @param {object} account registry 账号
 * @param {number} now 当前毫秒时间
 * @returns {string} 契约状态词
 */
function statusOf(account, now) {
    if (account?.enabled !== true) {
        return 'disabled';
    }
    if (account?.needsRelogin === true) {
        return 'relogin';
    }
    const expiresAt = numberOrZero(account?.expiresAt);
    if (expiresAt > 0 && expiresAt <= now) {
        return 'expired';
    }
    if (account?.limited === true) {
        return 'limited';
    }
    return 'active';
}

/**
 * 渠道 → 目录里启用的模型 id 列表（账号 permissionModels 为空时的能力回落）。
 *
 * @param {object} state registry 状态
 * @returns {Map<string, string[]>} 渠道 id → 启用模型 id
 */
function enabledModelsByChannel(state) {
    const result = new Map();
    const providers = state.modelCatalog?.providers;
    if (!Array.isArray(providers)) {
        return result;
    }
    for (const provider of providers) {
        const channelId = textOf(provider?.id);
        if (!channelId) {
            continue;
        }
        const list = [];
        const models = Array.isArray(provider?.models) ? provider.models : [];
        for (const model of models) {
            if (model?.enabled === false) {
                continue;
            }
            const id = textOf(model?.id);
            if (id) {
                list.push(id);
            }
        }
        result.set(channelId, list);
    }
    return result;
}

/**
 * 账号可服务模型：优先网关下发的 permissionModels；为空时回落该渠道的启用模型目录。
 *
 * @param {object} account registry 账号
 * @param {Map<string, string[]>} enabledMap 渠道启用模型表
 * @returns {string[]} 模型 id 列表
 */
function capabilitiesOf(account, enabledMap) {
    let list = [];
    if (Array.isArray(account?.permissionModels)) {
        list = account.permissionModels;
    }
    if (list.length === 0) {
        const fallback = enabledMap.get(textOf(account?.provider));
        if (fallback) {
            list = fallback;
        }
    }
    const result = [];
    for (const item of list) {
        const id = textOf(item);
        if (id) {
            result.push(id);
        }
    }
    return result;
}

/**
 * 余额读数：直接透传 registry 组装好的那份，不另算口径。
 *
 * @param {object} account registry 账号
 * @returns {object|null} 契约余额形状
 */
function balanceOf(account) {
    const balance = account?.balance;
    if (!balance || typeof balance !== 'object') {
        return null;
    }
    return {
        remaining: balance.remaining ?? null,
        unlimited: balance.unlimited === true,
        unit: textOf(balance.unit),
        source: textOf(balance.source)
    };
}

/**
 * 账号 meta：页面按接入展示用的原始字段，内核不读。
 *
 * @param {object} account registry 账号
 * @returns {object} meta
 */
function accountMetaOf(account) {
    return {
        providerLabel: textOf(account?.providerLabel),
        shortId: textOf(account?.shortId),
        source: textOf(account?.source),
        priority: numberOrZero(account?.priority),
        maxConcurrent: numberOrZero(account?.maxConcurrent),
        hasCredentials: account?.hasCredentials !== false,
        needsReloginReason: textOf(account?.needsReloginReason),
        canRefresh: account?.canRefresh ?? null,
        modelsKnown: account?.modelsKnown === true,
        balanceThreshold: numberOrZero(account?.balanceThreshold),
        checkedInToday: account?.checkedInToday === true,
        checkedInAt: numberOrZero(account?.checkedInAt),
        streakDays: numberOrZero(account?.streakDays),
        blockedSource: textOf(account?.blockedSource),
        limiterBlockedModels: Array.isArray(account?.limiterBlockedModels)
            ? [...account.limiterBlockedModels]
            : [],
        connections: numberOrZero(account?.connections),
        proxy: account?.proxy ?? null,
        addedAt: numberOrZero(account?.addedAt),
        updatedAt: numberOrZero(account?.updatedAt)
    };
}

/**
 * 单账号映射。
 *
 * @param {object} account registry 账号
 * @param {object} context { now, enabledMap, routableOf }
 * @returns {object} 契约账号形状（未归一）
 */
function mapAccount(account, context) {
    const status = statusOf(account, context.now);
    const enabled = status !== 'disabled';
    const balance = balanceOf(account);
    let dailyLimit = null;
    if (account && account.dailyLimit && typeof account.dailyLimit === 'object') {
        dailyLimit = { ...account.dailyLimit };
    }
    return {
        id: textOf(account?.id),
        channelId: textOf(account?.provider),
        name: textOf(account?.name),
        status,
        routable: context.routableOf(account) === true,
        capabilities: capabilitiesOf(account, context.enabledMap),
        balance,
        quotas: [],
        // 内核门卫认的旧字段名显式给出，比按 status 推断更准（到期 / 冷却用真实时间戳）
        enabled,
        hasCredentials: account?.hasCredentials !== false,
        needsRelogin: account?.needsRelogin === true,
        expiresAt: numberOrZero(account?.expiresAt),
        // 契约字段名是 cooldownUntil，值取自 registry 的 coolingUntil；两个名字都给，兼容内核旧字段
        cooldownUntil: numberOrZero(account?.coolingUntil),
        coolingUntil: numberOrZero(account?.coolingUntil),
        /** 网关侧模型级限流（小写模型 id → 恢复毫秒）：只挡该号 × 该模型，不折成整号冷却 */
        gatewayModelLimits: account?.gatewayModelLimits && typeof account.gatewayModelLimits === 'object'
            ? { ...account.gatewayModelLimits }
            : {},
        limited: account?.limited === true,
        lastError: textOf(account?.limitedReason),
        /** 受限原因（内核门卫认的原因码）：余额区间限制攒分中 = 'balanceRange' */
        limitedReason: textOf(account?.limitedReason),
        /**
         * 余额区间限制（迟滞）的判定结果：registry 在账号快照重建时算好，这里原样透传。
         * 攒分中的号 blocked=true，内核据此不选它（换号时也不等换号锁）。
         */
        balanceRange: account?.balanceRange && typeof account.balanceRange === 'object'
            ? { ...account.balanceRange }
            : null,
        /** 单号日调用次数上限判定（Router 自有闸）：原样透传给内核门卫 */
        dailyLimit,
        // 余额明细（逐份积分包 / 额度窗口，含到期）：调度器「到期优先」与排名页账号子表要读
        usage: account?.usage && typeof account.usage === 'object' ? account.usage : null,
        meta: accountMetaOf(account)
    };
}

/**
 * 渠道列表映射：familyKey 统一走 shared/channelFamily.js，不另写判族规则。
 *
 * @param {object} state registry 状态
 * @param {Map<string, string[]>} families 族表
 * @returns {object[]} 契约渠道列表（未归一）
 */
function mapChannels(state, families) {
    const rows = [];
    const channels = Array.isArray(state.channels) ? state.channels : [];
    for (const channel of channels) {
        const id = textOf(channel?.id);
        if (!id) {
            continue;
        }
        let label = textOf(channel?.label);
        if (!label) {
            label = id;
        }
        const familyKey = familyKeyOf(id, families);
        let resolvedFamilyKey = familyKey;
        if (!resolvedFamilyKey) {
            resolvedFamilyKey = id;
        }
        rows.push({
            id,
            label,
            familyKey: resolvedFamilyKey,
            meta: {
                rank: numberOrZero(channel?.rank),
                counts: channel?.counts ?? {},
                balance: channel?.balance ?? null,
                sortRule: textOf(channel?.sortRule),
                modelCounts: channel?.modelCounts ?? null,
                manualSoonestAt: numberOrZero(channel?.manualSoonestAt)
            }
        });
    }
    return rows;
}

/**
 * 模型目录映射：registry 的扁平字段折成契约的 capabilities 子对象。
 *
 * @param {object} state registry 状态
 * @returns {object[]} 契约模型列表（未归一）
 */
function mapModels(state) {
    const rows = [];
    const providers = state.modelCatalog?.providers;
    if (!Array.isArray(providers)) {
        return rows;
    }
    for (const provider of providers) {
        const channelId = textOf(provider?.id);
        if (!channelId) {
            continue;
        }
        const models = Array.isArray(provider?.models) ? provider.models : [];
        for (const model of models) {
            const id = textOf(model?.id);
            if (!id) {
                continue;
            }
            let name = textOf(model?.name);
            if (!name) {
                name = id;
            }
            let reasoningLevels = [];
            if (Array.isArray(model?.reasoningLevels)) {
                reasoningLevels = model.reasoningLevels
                    .map(level => textOf(level))
                    .filter(level => level !== '');
            }
            rows.push({
                id,
                name,
                channelId,
                enabled: model?.enabled !== false,
                capabilities: {
                    maxInputTokens: numberOrZero(model?.maxInputTokens),
                    maxOutputTokens: numberOrZero(model?.maxOutputTokens),
                    supportsImages: model?.supportsImages === true,
                    supportsToolCall: model?.supportsToolCall === true,
                    supportsReasoning: model?.supportsReasoning === true
                },
                pricing: model?.pricing ?? null,
                reasoningLevels,
                meta: {
                    custom: provider?.custom === true,
                    kind: textOf(model?.kind)
                }
            });
        }
    }
    return rows;
}

/**
 * 池组映射：成员字段按契约改名（provider → channelId）。
 *
 * @param {object} registry registry 实例
 * @returns {object[]} 契约池组列表（未归一）
 */
function mapPools(registry) {
    const rows = [];
    if (typeof registry?.getPools !== 'function') {
        return rows;
    }
    const pools = registry.getPools();
    if (!Array.isArray(pools)) {
        return rows;
    }
    for (const pool of pools) {
        const members = [];
        const sourceMembers = Array.isArray(pool?.members) ? pool.members : [];
        for (const member of sourceMembers) {
            const channelId = textOf(member?.provider);
            const model = textOf(member?.model);
            if (!channelId || !model) {
                continue;
            }
            const accounts = [];
            if (Array.isArray(member?.accounts)) {
                for (const accountId of member.accounts) {
                    const id = textOf(accountId);
                    if (id) {
                        accounts.push(id);
                    }
                }
            }
            members.push({
                channelId,
                model,
                accounts,
                capabilities: member?.capabilities ?? null,
                maxTier: numberOrZero(member?.maxTier),
                gatewayOrder: numberOrZero(member?.gatewayOrder)
            });
        }
        rows.push({
            id: textOf(pool?.id),
            name: textOf(pool?.name),
            members
        });
    }
    return rows;
}

/**
 * 创建 Agent2API 接入适配器。
 *
 * @param {object} options
 * @param {object} options.config 运行配置（gateway.baseUrl / gateway.apiKeyFile 等）
 * @param {object} options.registry registry 实例（只读）
 * @param {Function} [options.logLine] 日志函数（保留给上层注入，适配器本身不打日志）
 * @returns {object} v1 适配器实例
 */
export function createAgent2apiAdapter({ config, registry, logLine = () => {} } = {}) {
    /**
     * 快照：直接读 registry 当前 state，不触发任何同步。
     *
     * @returns {object} 契约 v1 快照（未归一；hub 会统一 normalizeSnapshot）
     */
    function snapshot() {
        const state = readState(registry);
        const families = buildFamilyKeys(state);
        const enabledMap = enabledModelsByChannel(state);
        const now = Date.now();
        const context = {
            now,
            enabledMap,
            routableOf(account) {
                if (typeof registry?.isAccountRoutable !== 'function') {
                    return false;
                }
                return registry.isAccountRoutable(account) === true;
            }
        };
        const accountRows = [];
        const accounts = Array.isArray(state.accounts) ? state.accounts : [];
        for (const account of accounts) {
            const id = textOf(account?.id);
            const channelId = textOf(account?.provider);
            if (!id || !channelId) {
                continue;
            }
            accountRows.push(mapAccount(account, context));
        }
        return {
            syncedAt: numberOrZero(state.lastSyncAt),
            health: {
                ok: state.gatewayOk === true,
                version: '',
                detail: textOf(state.lastError),
                checkedAt: numberOrZero(state.lastSyncAt)
            },
            channels: mapChannels(state, families),
            accounts: accountRows,
            models: mapModels(state),
            pools: mapPools(registry)
        };
    }

    /**
     * 解析出站目标：单号组就绪才返回网关地址与单号组对外模型 id。
     *
     * @param {{channelId?: string, model?: string, accountId?: string}} input 选路结果
     * @returns {object} 目标或未就绪原因
     */
    function resolveTarget({ channelId, model, accountId } = {}) {
        const outboundModel = externalModelId(channelId, model, accountId);
        if (!outboundModel) {
            return { ok: false, reason: '单号组未就绪' };
        }
        let ready = false;
        if (typeof registry?.hasAcctGroup === 'function') {
            ready = registry.hasAcctGroup(channelId, model, accountId) === true;
        }
        if (!ready) {
            return { ok: false, reason: '单号组未就绪' };
        }
        return {
            ok: true,
            baseUrl: textOf(config?.gateway?.baseUrl),
            apiKey: readGatewayKey(config),
            outboundModel
        };
    }

    /**
     * 单号组是否就绪（hub 的 isTargetReady 转调）。
     */
    function isTargetReady(channelId, model, accountId) {
        if (typeof registry?.hasAcctGroup !== 'function') {
            return false;
        }
        return registry.hasAcctGroup(channelId, model, accountId) === true;
    }

    /**
     * 账号 × 模型是否被限制器拦下（registry 只按账号 + 模型判）。
     */
    function isAccountModelBlocked(channelId, accountId, model) {
        if (typeof registry?.isAccountModelBlocked !== 'function') {
            return false;
        }
        return registry.isAccountModelBlocked(accountId, model) === true;
    }

    /**
     * 账号是否可参与选路。
     */
    function isAccountRoutable(account) {
        if (typeof registry?.isAccountRoutable !== 'function') {
            return false;
        }
        return registry.isAccountRoutable(account) === true;
    }

    /**
     * 渠道 × 模型是否启用。
     */
    function isModelEnabled(channelId, model) {
        if (typeof registry?.isModelEnabled !== 'function') {
            return true;
        }
        return registry.isModelEnabled(channelId, model) !== false;
    }

    /**
     * 渠道 × 模型计价。
     */
    function entryPricing(channelId, model) {
        if (typeof registry?.entryPricing !== 'function') {
            return null;
        }
        return registry.entryPricing(channelId, model);
    }

    /**
     * 目录全局计价口径（币种 / 汇率）。
     */
    function catalogPricing() {
        if (typeof registry?.catalogPricing !== 'function') {
            return null;
        }
        return registry.catalogPricing();
    }

    return {
        id: ADAPTER_ID,
        kind: ADAPTER_KIND,
        label: ADAPTER_LABEL,
        enabled() {
            return config?.routing?.access?.agent2api?.enabled !== false;
        },
        capabilities: ADAPTER_CAPABILITIES,
        snapshot,
        resolveTarget,
        isTargetReady,
        isAccountModelBlocked,
        isAccountRoutable,
        isModelEnabled,
        entryPricing,
        catalogPricing
    };
}
