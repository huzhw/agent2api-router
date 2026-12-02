/**
 * 池自动维护的纯逻辑（定时任务「池自动维护」用）：
 *   - pickAutoAddCandidates：挑本轮可自动加入模型池的「渠道 × 模型」；
 *   - pruneStaleAliases：清掉归类映射里指向已消失模型的条目。
 *
 * 只做判断，不碰网关 / 配置；写动作留给 registry（更新池组、保存归类）。
 * 口径与「能力档位 → 加模型」弹窗一致：只认启用、非图片模型，渠道要有持久可用账号
 * （临时冷却不算失效，冷却中的号恢复后仍可用）。
 */

import { normalizeModelId } from '../../shared/modelMeta.js';

/** 默认价格上限（每百万 token，人民币）：输入 / 输出任一超过就视为「太贵，用不起」。 */
export const DEFAULT_MAX_PRICE_PER_M = 10;

/**
 * 价格是否超上限：pricing 里 input / output 任一超过上限即为超。
 * 0 / 非法上限 = 不设上限；未定价（两个值都不是数字）不按「贵」处理。
 */
export function isTooExpensive(pricing, maxPricePerM = DEFAULT_MAX_PRICE_PER_M) {
    const limit = Number(maxPricePerM);
    if (!Number.isFinite(limit) || limit <= 0) {
        return false;
    }
    const input = Number(pricing?.input);
    const output = Number(pricing?.output);
    const prices = [];
    if (Number.isFinite(input)) {
        prices.push(input);
    }
    if (Number.isFinite(output)) {
        prices.push(output);
    }
    if (prices.length === 0) {
        return false;
    }
    return prices.some(price => price > limit);
}

/**
 * 规格是否齐全：输入、输出上限都要有值（> 0）。
 * 缺规格的模型选不了档，录进池也用不了。
 */
export function hasFullSpecs(maxInputTokens, maxOutputTokens) {
    return Number(maxInputTokens) > 0 && Number(maxOutputTokens) > 0;
}

/**
 * 模型能不能用：规格齐全 + 有思考能力。
 * 没思考能力的模型（supportsReasoning=false）在 agent 场景里没有意义，不自动加、在池里也要摘掉。
 */
export function isUsableModel(model) {
    return hasFullSpecs(model?.maxInputTokens, model?.maxOutputTokens)
        && model?.supportsReasoning === true;
}

/**
 * 账号是否算「持久可用」（与加模型收号同一口径）：
 * 临时冷却（429 / 网关退避 / 余额受限）是会过去的状态，不算失效。
 */
export function isAccountPersistent(account, now = Date.now()) {
    if (!account) {
        return false;
    }
    if (account.enabled === false) {
        return false;
    }
    if (account.hasCredentials === false) {
        return false;
    }
    if (account.needsRelogin === true) {
        return false;
    }
    if (account.expiresAt > 0 && account.expiresAt <= now) {
        return false;
    }
    return true;
}

/**
 * 解析「模型名单」（自动加的排除名单 / 启停清理的保留名单共用）：
 * 条目是归一化模型 id（任一渠道都算）或 `provider|model`（限定渠道）。
 */
function parseModelMatcher(entries = []) {
    const any = new Set();
    const byProvider = new Map();
    for (const raw of entries ?? []) {
        const text = String(raw ?? '').trim();
        if (!text) {
            continue;
        }
        const separator = text.indexOf('|');
        if (separator > 0) {
            const provider = text.slice(0, separator).trim().toLowerCase();
            const model = normalizeModelId(text.slice(separator + 1));
            if (!provider || !model) {
                continue;
            }
            const set = byProvider.get(provider) ?? new Set();
            set.add(model);
            byProvider.set(provider, set);
            continue;
        }
        const model = normalizeModelId(text);
        if (model) {
            any.add(model);
        }
    }
    return { any, byProvider };
}

/** 这个模型是否命中名单（按归一化 id 比，可限定渠道）。 */
function matchesModelMatcher(matcher, provider, id) {
    const normalized = normalizeModelId(id);
    if (!normalized) {
        return false;
    }
    if (matcher.any.has(normalized)) {
        return true;
    }
    const set = matcher.byProvider.get(String(provider ?? '').toLowerCase());
    return Boolean(set && set.has(normalized));
}

/**
 * 挑本轮的自动加模型候选：目录里启用、非图片、渠道至少 1 个持久可用账号、
 * 不在任何池成员里；最多 max 个（目录顺序，先到先得）。
 *
 * @param {object} input
 * @param {Array} input.providers 模型目录（state.modelCatalog.providers）
 * @param {Array} input.pools     当前池组（getPools()）
 * @param {Array} input.accounts  账号清单（state.accounts）
 * @param {number} input.max      本轮上限（0 = 不加）
 * @param {number} input.maxPricePerM 每百万 token 价格上限（0 = 不设上限）
 * @param {Array} input.exclude   人工排除名单（sync.poolAutoExclude）
 * @param {number} input.now      当前时间（测试用）
 */
export function pickAutoAddCandidates({ providers = [], pools = [], accounts = [], max = 5, maxPricePerM = DEFAULT_MAX_PRICE_PER_M, exclude = [], now = Date.now() } = {}) {
    const excluded = parseModelMatcher(exclude);
    const inPool = new Set();
    for (const pool of pools ?? []) {
        for (const member of pool?.members ?? []) {
            inPool.add(`${member.provider}\u0000${member.model}`);
        }
    }
    const availableProviders = new Set();
    for (const account of accounts ?? []) {
        if (isAccountPersistent(account, now)) {
            availableProviders.add(String(account.provider ?? ''));
        }
    }
    const limit = Math.max(0, Math.floor(Number(max) || 0));
    const picked = [];
    if (limit === 0) {
        return picked;
    }
    for (const provider of providers ?? []) {
        const providerId = String(provider?.id ?? '');
        if (!providerId || !availableProviders.has(providerId)) {
            continue;
        }
        for (const model of provider.models ?? []) {
            if (model?.enabled === false) {
                continue;
            }
            if (model?.kind === 'image') {
                continue;
            }
            const modelId = String(model?.id ?? '');
            if (!modelId) {
                continue;
            }
            // 规格不全 / 没思考能力的模型用不了：不自动加
            if (!isUsableModel(model)) {
                continue;
            }
            // 太贵的（输入 / 输出每百万超上限）不进池，用不起
            if (isTooExpensive(model?.pricing, maxPricePerM)) {
                continue;
            }
            // 人工排除名单（如混元）：不进池
            if (matchesModelMatcher(excluded, providerId, modelId)) {
                continue;
            }
            if (inPool.has(`${providerId}\u0000${modelId}`)) {
                continue;
            }
            picked.push({ provider: providerId, model: modelId });
            if (picked.length >= limit) {
                return picked;
            }
        }
    }
    return picked;
}

/**
 * 清失效归类：modelAliases 里指向目录已不存在模型的条目。
 * - 精确条 provider|model：渠道不在目录里 / 模型不在该渠道清单 → 删；
 * - 通配条 *|model：所有渠道都没有这个模型才删（给未来渠道预留的不动）；
 * - 目录为空（没同步完）→ 原样返回，一条不动。
 *
 * 键与值的口径与 routingStore.normalizeModelAliases 一致：模型部分按 normalizeModelId 归一。
 *
 * @param {object} input
 * @param {object} input.aliases   当前归类映射（config.routing.modelAliases）
 * @param {Array}  input.providers 模型目录
 * @returns {{ aliases: object, removed: string[] }}
 */
export function pruneStaleAliases({ aliases = {}, providers = [] } = {}) {
    const aliasMap = aliases && typeof aliases === 'object' && !Array.isArray(aliases) ? aliases : {};
    const modelsByProvider = new Map();
    const allModels = new Set();
    for (const provider of providers ?? []) {
        const providerId = String(provider?.id ?? '').trim().toLowerCase();
        if (!providerId) {
            continue;
        }
        const models = new Set();
        for (const model of provider.models ?? []) {
            const key = normalizeModelId(model?.id);
            if (!key) {
                continue;
            }
            models.add(key);
            allModels.add(key);
        }
        modelsByProvider.set(providerId, models);
    }
    // 目录没同步完：不动，避免把整张映射表清空
    if (modelsByProvider.size === 0) {
        return { aliases: { ...aliasMap }, removed: [] };
    }
    const next = {};
    const removed = [];
    for (const [key, value] of Object.entries(aliasMap)) {
        const separator = key.indexOf('|');
        if (separator <= 0) {
            next[key] = value;
            continue;
        }
        const provider = key.slice(0, separator).trim().toLowerCase();
        const model = normalizeModelId(key.slice(separator + 1));
        if (!model) {
            next[key] = value;
            continue;
        }
        if (provider === '*') {
            if (allModels.has(model)) {
                next[key] = value;
            } else {
                removed.push(key);
            }
            continue;
        }
        const models = modelsByProvider.get(provider);
        if (models && models.has(model)) {
            next[key] = value;
        } else {
            removed.push(key);
        }
    }
    return { aliases: next, removed };
}

/**
 * 挑出网关里「乱七八糟」的已启用模型（要自动禁用的）：
 * 已启用，且命中任一条：
 *   - 规格缺一项（输入 / 输出上限为 0 或 null）或没有思考能力：用不了——
 *     在池里的先移出池再禁用（removeFromPool=true）；保留名单只挡「太贵」误杀，挡不住这一条；
 *   - 输入或输出每百万 token 超过上限：太贵，用不起——只禁池外的，池内不动，保留名单可豁免。
 *
 * @param {object} input
 * @param {Array} input.models 网关模型管理清单（modelManage().models）
 * @param {Array} input.pools  当前池组（getPools()）
 * @param {number} input.maxPricePerM 每百万 token 价格上限（0 = 不设上限）
 * @param {Array} input.keep   人工保留名单（sync.modelPruneKeep）：只挡「太贵」，用不了的挡不住
 * @returns {Array<{provider: string, id: string, removeFromPool: boolean, reason: string}>}
 */
export function pickJunkModels({ models = [], pools = [], maxPricePerM = DEFAULT_MAX_PRICE_PER_M, keep = [] } = {}) {
    const kept = parseModelMatcher(keep);
    const inPool = new Set();
    for (const pool of pools ?? []) {
        for (const member of pool?.members ?? []) {
            inPool.add(`${member.provider}\u0000${member.model}`);
        }
    }
    const junk = [];
    for (const model of models ?? []) {
        if (model?.enabled === false) {
            continue;
        }
        const provider = String(model?.provider ?? '');
        const id = String(model?.id ?? '');
        if (!provider || !id) {
            continue;
        }
        const inPoolNow = inPool.has(`${provider}\u0000${id}`);
        const specs = {
            maxInputTokens: model?.capabilities?.maxInputTokens,
            maxOutputTokens: model?.capabilities?.maxOutputTokens
        };
        const missingSpec = !hasFullSpecs(specs.maxInputTokens, specs.maxOutputTokens);
        const noReasoning = model?.capabilities?.supportsReasoning !== true;
        if (missingSpec || noReasoning) {
            // 用不了：不分池内外，先移出池再禁用；保留名单不豁免
            const reason = missingSpec
                ? (noReasoning ? '缺规格且无思考能力' : '缺规格')
                : '无思考能力';
            junk.push({ provider, id, removeFromPool: inPoolNow, reason });
            continue;
        }
        const tooExpensive = isTooExpensive(model?.pricing?.base, maxPricePerM);
        if (!tooExpensive) {
            continue;
        }
        // 贵的只禁池外（池内按「系统里的不能动」），人工保留名单可豁免
        if (inPoolNow || matchesModelMatcher(kept, provider, id)) {
            continue;
        }
        junk.push({ provider, id, removeFromPool: false, reason: '价格超上限' });
    }
    return junk;
}

/**
 * 挑出要设推理等级的映射：
 * 只处理启用中的映射；等级取该模型 `reasoningLevels` 在全局等级表里名次最高的那一档
 * （模型自己的数组顺序不可靠，例如 quwork 是 ["high","low","max","off"]，最后一档是 off）。
 * 模型没有登记等级、或登记的档位都不在全局表里 → 不设置（不写自定义值）。
 *
 * @param {object} input
 * @param {Array} input.models   网关模型管理清单（modelManage().models）
 * @param {Array} input.mappings 网关映射清单（modelManage().mappings）
 * @param {Array} input.levels   全局推理等级表（modelManage().reasoningLevels，低 → 高）
 */
export function pickReasoningUpdates({ models = [], mappings = [], levels = [] } = {}) {
    const rankOf = new Map();
    (levels ?? []).forEach((level, index) => {
        if (typeof level === 'string' && level) {
            rankOf.set(level, index);
        }
    });
    const modelByKey = new Map();
    for (const model of models ?? []) {
        const provider = String(model?.provider ?? '');
        const id = String(model?.id ?? '');
        if (provider && id) {
            modelByKey.set(`${provider}\u0000${id}`, model);
        }
    }
    const updates = [];
    for (const mapping of mappings ?? []) {
        if (mapping?.enabled !== true) {
            continue;
        }
        const provider = String(mapping?.provider ?? '');
        const target = String(mapping?.target ?? '');
        if (!provider || !target) {
            continue;
        }
        const model = modelByKey.get(`${provider}\u0000${target}`);
        if (!model) {
            continue;
        }
        const candidates = Array.isArray(model.reasoningLevels) ? model.reasoningLevels.filter(Boolean) : [];
        // 只认全局表里的档位；按名次取最高，表外自定义值不参与
        let maxLevel = null;
        let maxRank = -1;
        for (const level of candidates) {
            const rank = rankOf.get(level);
            if (rank === undefined || rank < 0) {
                continue;
            }
            if (rank > maxRank) {
                maxRank = rank;
                maxLevel = level;
            }
        }
        if (maxLevel === null) {
            // 没有登记等级 / 登记的都不在表里：不设置
            continue;
        }
        if (String(mapping.reasoning ?? '') === maxLevel) {
            continue;
        }
        updates.push({
            provider,
            alias: String(mapping.alias ?? ''),
            target,
            reasoning: maxLevel
        });
    }
    return updates;
}
