/**
 * 池自动维护的纯逻辑（定时任务「池自动维护」用）：
 *   - pickAutoAddCandidates：挑本轮可自动加入模型池的「渠道 × 模型」；
 *   - pruneStaleAliases：清掉归类映射里指向已消失模型的条目。
 *
 * 另含「模型启停清理」用的两个纯函数（自定义渠道那一半）：
 *   - customModelEntriesOf：把自定义渠道记录折成 pickJunkModels 认的清单形状；
 *   - customModelPrunePayload：构造整表回写体（自定义渠道唯一的启停写入口）。
 *
 * 只做判断，不碰网关 / 配置；写动作留给 registry（更新池组、保存归类）。
 * 口径与「能力档位 → 加模型」弹窗一致：只认启用、非图片模型，渠道要有持久可用账号
 * （临时冷却不算失效，冷却中的号恢复后仍可用）。
 */

import { normalizeModelId } from '../../shared/modelMeta.js';
import { topLevelOf } from '../../shared/reasoningLevels.js';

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
 * 池成员在渠道目录里的状态：
 *   - 'ok'：目录里有这个模型且启用中；
 *   - 'disabled'：目录里有但已停用（号白挂，调度选不中这个成员）；
 *   - 'missing'：目录里查无此模型（渠道改名 / 下架）；
 *   - 'unknown'：目录还没同步出来（清单为空），调用方整轮不计数。
 *
 * 比对口径与 add / remove / auto-add 的池成员比较（poolKey、isSamePoolMember）一致：
 * 渠道 id、模型 id 都按**小写**比。原来这里按全等比，网关目录写 GLM-5.3-Flash、池组写
 * glm-5.3-flash 时（同一模型，网关出现过大小写变体）会被判成「查无」→ 连续两轮目录
 * 就把活成员当死成员自动摘出池、连带删掉单号组；大小写不敏感后与其余口径统一。
 *
 * 目录里的 enabled 是归一化后的布尔值（网关侧模型开关），false = 已停用。
 *
 * @param {string} provider  渠道 id
 * @param {string} model     模型 id（网关目录里的原始 id）
 * @param {Array}  providers 模型目录（state.modelCatalog.providers）
 */
export function memberCatalogState(provider, model, providers = []) {
    if (!Array.isArray(providers) || providers.length === 0) {
        return 'unknown';
    }
    const providerId = String(provider ?? '').toLowerCase();
    const modelId = String(model ?? '').toLowerCase();
    const channel = providers.find(item => String(item?.id ?? '').toLowerCase() === providerId);
    if (!channel || !Array.isArray(channel.models)) {
        return 'missing';
    }
    const found = channel.models.find(item => String(item?.id ?? '').toLowerCase() === modelId);
    if (!found) {
        return 'missing';
    }
    return found.enabled === false ? 'disabled' : 'ok';
}

/**
 * 这个目录状态算不算「死成员」：查无（missing）或已停用（disabled）都算。
 * 两种都会让调度选不中该成员，留池里等于白占一个号与一条单号通道。
 *
 * @param {string} state memberCatalogState 的返回值
 */
export function isDeadCatalogState(state) {
    return state === 'missing' || state === 'disabled';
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
 * 池成员 / 目录模型的比较键：渠道与模型都按小写。
 * 网关目录与快照出现过大小写变体（快照写 glm-5.3-flash、目录写 GLM-5.3-Flash），
 * 严格等号会把「已在池里」判成「不在池里」——自动加会重复加同一模型，
 * 启停清理会误禁池内模型（代码明令池里的不动）。
 */
function poolKey(provider, model) {
    return `${String(provider ?? '').toLowerCase()}\u0000${String(model ?? '').toLowerCase()}`;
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
            inPool.add(poolKey(member.provider, member.model));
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
            if (inPool.has(poolKey(providerId, modelId))) {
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
 * - 精确条 provider|model：**渠道在目录里、模型不在该渠道清单** → 删；
 *   渠道不在目录里 → 保留（见下）；
 * - 通配条 *|model：所有渠道都没有这个模型才删（给未来渠道预留的不动）；
 * - 目录为空（没同步完）→ 原样返回，一条不动。
 *
 * 为什么「渠道不在目录里」不删：归类映射按**裸渠道 id**跨接入共享（workbuddy 的 `wbhub`、
 * zcode2api 独有的渠道不在 Agent2API 的目录里），光凭 Agent2API 目录判「已消失」会把这些
 * **合法配置**当垃圾删掉，且每 30 分钟一轮、落库不可逆。宁可留一条失效条（页面「失效映射」
 * 区可见、可手工清），不误删别家接入的配置。要恢复「渠道删了也清」的旧口径，
 * 调用方把全量目录（含其它接入）一并传进来即可。
 *
 * 键与值的口径与 routingStore.normalizeModelAliases 一致：模型部分按 normalizeModelId 归一。
 *
 * @param {object} input
 * @param {object} input.aliases        当前归类映射（config.routing.modelAliases）
 * @param {Array}  input.providers      模型目录
 * @param {Array}  [input.extraProviders] 其它接入的目录（同形）；给了才按「渠道确已消失」删
 * @returns {{ aliases: object, removed: string[] }}
 */
export function pruneStaleAliases({ aliases = {}, providers = [], extraProviders = null } = {}) {
    const aliasMap = aliases && typeof aliases === 'object' && !Array.isArray(aliases) ? aliases : {};
    const modelsByProvider = new Map();
    const allModels = new Set();
    // 本目录与其它接入目录合并：同名渠道（agent2api 的 zcode / zcode2api 的 zcode）取并集，不覆盖
    const catalogs = [
        ...(Array.isArray(providers) ? providers : []),
        ...(Array.isArray(extraProviders) ? extraProviders : [])
    ];
    for (const provider of catalogs) {
        const providerId = String(provider?.id ?? '').trim().toLowerCase();
        if (!providerId) {
            continue;
        }
        if (!modelsByProvider.has(providerId)) {
            modelsByProvider.set(providerId, new Set());
        }
        const models = modelsByProvider.get(providerId);
        for (const model of provider.models ?? []) {
            const key = normalizeModelId(model?.id);
            if (!key) {
                continue;
            }
            models.add(key);
            allModels.add(key);
        }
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
        if (!models) {
            // 渠道不在本目录里：可能是已删除的渠道，也可能是别的接入的渠道 —— 保留
            next[key] = value;
            continue;
        }
        if (models.has(model)) {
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
            inPool.add(poolKey(member.provider, member.model));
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
        const inPoolNow = inPool.has(poolKey(provider, id));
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
 * 只处理启用中的映射；等级按 shared/reasoningLevels.js 取：
 * 渠道指定档优先（如 trae → extra_high），其次网关全局表里名次最高的声明档。
 * 模型自己的数组顺序不可靠，例如 quwork 是 ["high","low","max","off"]，最后一档是 off。
 * 模型没有登记等级、或登记的档位都不在名次表里 → 不设置（不写自定义值）。
 *
 * @param {object} input
 * @param {Array} input.models   网关模型管理清单（modelManage().models）
 * @param {Array} input.mappings 网关映射清单（modelManage().mappings）
 * @param {Array} input.levels   网关全局等级表（modelManage().reasoningLevels，低 → 高）
 */
export function pickReasoningUpdates({ models = [], mappings = [], levels = [] } = {}) {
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
        const maxLevel = topLevelOf(provider, model.reasoningLevels, levels);
        if (maxLevel === null) {
            // 没有登记等级 / 登记的都不在名次表里：不设置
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

/* ═══ 自定义渠道的模型启停（「模型启停清理」任务的自定义那一半）═══
 *
 * 自定义渠道（id 形如 custom-*）的模型不在 /api/models/manage 里，启停也没有
 * 逐条接口：POST /api/models/state 对 custom-* 直接回 400「未知的提供商」。
 * 它们的 models[].enabled 存在提供商记录里，唯一写入口是整表保存
 * POST /api/custom-providers/models —— 整体替换语义，漏一个字段就等于清掉它。
 *
 * 这里放两件纯事：
 *   ① customModelEntriesOf：把网关 GET /api/custom-providers 的记录折成
 *      pickJunkModels 认的输入形状（复用同一套挑选规则，不另写判断）；
 *   ② customModelPrunePayload：把「读到的整条记录 + 要禁的模型 id」折成
 *      可回写的整表 payload，只保留网关落库的键，防漏字段。
 */

/**
 * 自定义渠道记录 → pickJunkModels 的输入清单。
 *
 * 网关下发条目的能力在 effectiveCapabilities（六键齐全、null = 未声明）、
 * 价格在 pricing.base（pricing.effective 是叠加倍率后的展示价，不参与判定）。
 * 折出来的形状与 /api/models/manage 的条目对齐：
 *   { provider, id, enabled, capabilities: {maxInputTokens, maxOutputTokens, supportsReasoning},
 *     pricing: { base: { input, output } } }
 *
 * @param {object} provider GET /api/custom-providers 里的单条记录（data.providers[]）
 * @returns {Array} 与 modelManage().models 同形的清单
 */
export function customModelEntriesOf(provider) {
    const providerId = String(provider?.id ?? '');
    const entries = [];
    if (!providerId) {
        return entries;
    }
    for (const model of Array.isArray(provider?.models) ? provider.models : []) {
        const id = String(model?.id ?? '').trim();
        if (!id) {
            continue;
        }
        const caps = model?.effectiveCapabilities ?? {};
        const base = model?.pricing?.base ?? null;
        entries.push({
            provider: providerId,
            id,
            enabled: model?.enabled !== false,
            capabilities: {
                maxInputTokens: caps.maxInputTokens ?? null,
                maxOutputTokens: caps.maxOutputTokens ?? null,
                supportsReasoning: caps.supportsReasoning === true
            },
            pricing: { base: base && typeof base === 'object' ? { input: base.input ?? null, output: base.output ?? null } : null }
        });
    }
    return entries;
}

/**
 * 构造自定义渠道整表回写体（启停 / 映射等级共用，保护逻辑只此一份）。
 *
 * 网关 validate_model_entries / validate_mapping_entries 落库只认五个键
 * （models：id / enabled / reasoning / protocol / capabilities；mappings：
 * alias / target / enabled / reasoning），其余（effectiveCapabilities /
 * pricing / capSources / capOverrides / reasoningLevels 等）都是服务端
 * enrich 出来的派生字段，回写本来就不该带 —— 带了也会被丢弃。
 *
 * 防漏设计：protocol / capabilities 原文有就抄回 payload（「抄回即防漏」，
 * 不存在「抄漏了还能继续写」的路径）；mappings 整表带回；缺 alias / target
 * 的坏映射、要改的 id 不在当前清单（快照过期），都抛错拒绝写 —— 宁可不写不写错。
 */
function customModelsPayload(provider, { disableIds = [], reasoningById = new Map() } = {}) {
    const providerId = String(provider?.id ?? '');
    if (!providerId) {
        throw new Error('自定义渠道记录缺少 id，拒绝回写');
    }
    const rawModels = Array.isArray(provider?.models) ? provider.models : [];
    const rawMappings = Array.isArray(provider?.mappings) ? provider.mappings : [];
    const disableSet = new Set((disableIds ?? []).map(id => String(id ?? '').trim().toLowerCase()).filter(Boolean));
    const reasoningMap = new Map(reasoningById ?? []);
    const disabled = [];
    const reasoningUpdated = [];
    const models = [];
    for (const raw of rawModels) {
        const id = String(raw?.id ?? '').trim();
        if (!id) {
            // 网关读侧会跳过空 id 条目，这里原样丢弃即可（不落键）
            continue;
        }
        const key = id.toLowerCase();
        const hit = disableSet.has(key);
        if (hit) {
            disabled.push(id);
            disableSet.delete(key);
        }
        const hasReasoning = reasoningMap.has(key);
        // reasoning 是必填字段（网关拿空串占位）：没改就原样带回
        const reasoning = hasReasoning
            ? String(reasoningMap.get(key) ?? '')
            : (typeof raw?.reasoning === 'string' ? raw.reasoning : '');
        if (hasReasoning) {
            reasoningUpdated.push({ id, reasoning });
            reasoningMap.delete(key);
        }
        const entry = {
            id,
            enabled: hit ? false : raw?.enabled !== false,
            reasoning
        };
        // protocol / capabilities 是可选键：原文有就抄回（防空漏的关键路径）。
        // 漏了会被整体替换清掉：protocol 打回 chat_completions、用户覆盖清空。
        // 非字符串 protocol / 非 plain object 的 capabilities 是网关侧坏值，
        // 读侧本来就不落键，这里同样省略。
        const rawProtocol = typeof raw?.protocol === 'string' ? raw.protocol.trim() : '';
        if (rawProtocol) {
            entry.protocol = rawProtocol;
        }
        const rawCaps = raw?.capabilities;
        if (rawCaps && typeof rawCaps === 'object' && !Array.isArray(rawCaps) && Object.keys(rawCaps).length > 0) {
            entry.capabilities = { ...rawCaps };
        }
        models.push(entry);
    }
    // 要改的 id 在清单里找不到：说明拿的是过期快照，拒绝写
    const missing = [...disableSet, ...reasoningMap.keys()];
    if (missing.length > 0) {
        throw new Error(`要改的模型不在当前清单里（快照过期？）：${missing.join('、')}`);
    }
    // mappings 必须整表带回（结构同网关映射表，落库只认四个键）
    const mappings = rawMappings.map(raw => {
        const alias = String(raw?.alias ?? '').trim();
        const target = String(raw?.target ?? '').trim();
        if (!alias || !target) {
            throw new Error(`自定义渠道 ${providerId} 有缺 alias / target 的映射，拒绝回写`);
        }
        return {
            alias,
            target,
            enabled: raw?.enabled !== false,
            reasoning: typeof raw?.reasoning === 'string' ? raw.reasoning : ''
        };
    });
    return { providerId, models, mappings, disabled, reasoningUpdated };
}

/**
 * 构造自定义渠道「禁用一批模型」的整表回写体。
 *
 * @param {object} provider     GET /api/custom-providers 读到的**当前**整条记录（现读，不用缓存）
 * @param {Array}  disableIds   本轮要禁用的模型 id（精确匹配，忽略大小写）
 * @param {object} [options]
 * @param {number} [options.max] 本轮最多禁用几条（超出抛错，由调用方分批）
 * @returns {{ providerId: string, models: Array, mappings: Array, disabled: string[] }}
 *          disabled = 实际翻成 false 的 id（回读核对用）
 */
export function customModelPrunePayload(provider, disableIds = [], { max = 50 } = {}) {
    const payload = customModelsPayload(provider, { disableIds });
    const limit = Math.max(0, Math.floor(Number(max) || 0));
    if (limit > 0 && payload.disabled.length > limit) {
        throw new Error(`本轮待禁 ${payload.disabled.length} 条超出上限 ${limit}，应由调用方分批`);
    }
    return payload;
}

/**
 * 挑出自定义渠道里「该设最高思考等级」的模型。
 *
 * 自定义渠道的模型行本身就是默认绑定（网关 UI：开关 = models[].enabled、
 * 等级 = models[].reasoning），所以设置粒度是「模型」，不是「映射」。
 *
 * 口径与内置渠道的 pickReasoningUpdates 一致：
 *   - 只处理启用中的模型；
 *   - 渠道指定档优先，其次网关全局表里名次最高的声明档（见 shared/reasoningLevels.js）；
 *   - 模型没登记档位 / 登记档位都不在名次表 → 不设置；
 *   - 已经是最高档 → 不重复写。
 *
 * @param {object} input
 * @param {Array}  input.providers 自定义渠道记录（GET /api/custom-providers 的 data.providers）
 * @param {Array}  input.levels    网关全局推理等级表（modelManage().reasoningLevels，低 → 高）
 * @returns {Array<{provider: string, id: string, reasoning: string}>}
 */
export function customModelReasoningUpdates({ providers = [], levels = [] } = {}) {
    const updates = [];
    for (const provider of providers ?? []) {
        const providerId = String(provider?.id ?? '');
        if (!providerId) {
            continue;
        }
        for (const model of Array.isArray(provider?.models) ? provider.models : []) {
            if (model?.enabled === false) {
                continue;
            }
            const id = String(model?.id ?? '').trim();
            if (!id) {
                continue;
            }
            const maxLevel = topLevelOf(providerId, model.reasoningLevels, levels);
            if (maxLevel === null) {
                continue;
            }
            if (String(model.reasoning ?? '') === maxLevel) {
                continue;
            }
            updates.push({ provider: providerId, id, reasoning: maxLevel });
        }
    }
    return updates;
}

/**
 * 构造自定义渠道「给一批模型设思考等级」的整表回写体。
 *
 * @param {object} provider   GET /api/custom-providers 读到的**当前**整条记录（现读）
 * @param {Array}  updates    [{ id, reasoning }]（customModelReasoningUpdates 的输出）
 * @returns {{ providerId: string, models: Array, mappings: Array,
 *            reasoningUpdated: Array<{id: string, reasoning: string}> }}
 */
export function customModelReasoningPayload(provider, updates = []) {
    const reasoningById = new Map();
    for (const item of updates ?? []) {
        const id = String(item?.id ?? '').trim();
        const reasoning = String(item?.reasoning ?? '').trim();
        if (!id || !reasoning) {
            continue;
        }
        reasoningById.set(id.toLowerCase(), reasoning);
    }
    return customModelsPayload(provider, { reasoningById });
}
