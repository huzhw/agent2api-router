import { channelKeyOf, splitChannelKey } from '../../../shared/accessKey.js';
import {
    assertAdapter,
    emptySnapshot,
    normalizeCapabilities,
    normalizeSnapshot
} from './contract.js';

/**
 * AccessHub：接入注册表与统一拓扑。
 *
 * 职责只有三件：
 * 1. 持有各接入适配器，按配置启停；
 * 2. 把每个适配器的快照合并成一份「内核视图」（渠道 / 账号 / 模型 / 池组全部带接入前缀）；
 * 3. 把内核的查询与出站请求按复合键分派回对应适配器。
 *
 * 它不做选路、不做失败处置、不碰 Redis —— 那些仍然在 scheduler / channelState /
 * failurePolicy / proxy 里，保证换接入不改调度语义。
 */

/**
 * 创建 AccessHub。
 *
 * @param {object} [options]
 * @param {Function} [options.logLine] 日志函数（测试可注入）
 * @param {Function} [options.balanceGate] 余额区间限制判定（跨接入通用）：
 *        (account, usage) => { blocked: boolean, ... } | null。
 *        适配器自己没给判定时由它现算（见 refresh 里合并账号那段）。
 * @param {Function} [options.dailyLimitGate] 单号日调用次数上限判定（跨接入通用）：
 *        (account) => { active, blocked, maxPerDay, count, ... } | null（纯内存读，不做 IO）。
 * @returns {object} hub 实例
 */
export function createAccessHub({ logLine = () => {}, balanceGate = null, dailyLimitGate = null } = {}) {
    /** 接入 id → 适配器 */
    const adapters = new Map();
    /** 最近一次合并出的内核视图 */
    let state = emptyView();
    /** 每个接入最近一次同步错误（页面与日志用） */
    const errors = new Map();
    /** 每个接入最近一次成功快照：本轮读取失败时沿用，避免瞬时报错让整块接入从选路里消失 */
    const lastGood = new Map();
    /** 合并过程发现的问题（重复账号 id 等），页面提示用 */
    let mergeIssues = [];

    function emptyView() {
        return {
            refreshedAt: 0,
            accesses: [],
            channels: [],
            accounts: [],
            modelCatalog: {
                providers: [],
                counts: { total: 0, enabled: 0, disabled: 0 },
                pricing: { currency: 'cny', fxRate: null },
                lastSyncAt: 0
            },
            pools: [],
            summary: { channels: 0, accounts: 0, activeAccounts: 0, models: 0, pools: 0 }
        };
    }

    /** 适配器当前是否启用：enabled 可以是布尔，也可以是读配置的函数 */
    function adapterEnabled(adapter) {
        if (!adapter) {
            return false;
        }
        if (typeof adapter.enabled === 'function') {
            return adapter.enabled() !== false;
        }
        return adapter.enabled !== false;
    }

    /**
     * 注册一个适配器。重复 id 直接覆盖（热重载配置时用）。
     *
     * @param {object} adapter 适配器实例
     * @returns {object} hub 自身，便于链式调用
     */
    function register(adapter) {
        assertAdapter(adapter);
        // 同 id 重复注册（配置里两个条目写成同一个 kind、适配器又按固定 id 建）时后者覆盖前者：
        // 不提示的话，被覆盖那家的开关 / 连接参数全被另一条配置接管，页面看起来「配了却没生效」。
        if (adapters.has(adapter.id) && adapters.get(adapter.id) !== adapter) {
            logLine('access', `接入 ${adapter.id} 重复注册，后注册的覆盖先注册的（检查 routing.access 里是否有多条用了同一个 kind）`);
        }
        // 同 id 覆盖（热重载）时把上一份缓存清掉：上一版适配器的成功快照 / 错误读数
        // 不能留给新版用 —— 新版第一次快照失败会「沿用」上一版的账号与池组，
        // 选路会按已经换掉的上游拓扑派单。
        lastGood.delete(adapter.id);
        errors.delete(adapter.id);
        adapters.set(adapter.id, adapter);
        return api;
    }

    /**
     * 注销一个适配器；注销后它不再参与合并与选路。
     *
     * @param {string} accessId 接入 id
     * @returns {boolean} true = 确实删掉了
     */
    function unregister(accessId) {
        // 缓存一起清：留着的话，同名接入重新注册后快照失败会沿用已注销那家的拓扑
        lastGood.delete(accessId);
        errors.delete(accessId);
        return adapters.delete(accessId);
    }

    /**
     * 取适配器实例（不存在返回 null）。
     *
     * @param {string} accessId 接入 id
     * @returns {object|null} 适配器
     */
    function adapterOf(accessId) {
        return adapters.get(accessId) ?? null;
    }

    /**
     * 按复合渠道键取适配器与接入内渠道 id。
     *
     * @param {string} provider 复合键
     * @returns {{adapter: object|null, channelId: string, accessId: string}} 分派信息
     */
    function targetOf(provider) {
        const { accessId, channelId } = splitChannelKey(provider);
        return { adapter: adapters.get(accessId) ?? null, accessId, channelId };
    }

    /**
     * 拉取所有启用适配器的快照并合并成内核视图。
     *
     * 单个接入失败不影响其他接入：失败的那家保留上一份快照（如果以前成功过），
     * 页面通过 accesses[].error 看到错误；第一次就失败则用空快照占位。
     *
     * @returns {object} 合并后的视图
     */
    function refresh() {
        const merged = emptyView();
        const issues = [];
        const seenAccountIds = new Set();
        let pricing = null;
        const accessRows = [];
        for (const adapter of adapters.values()) {
            const meta = {
                accessId: adapter.id,
                kind: adapter.kind,
                label: adapter.label ?? adapter.id
            };
            const enabled = adapterEnabled(adapter);
            let snapshot;
            if (!enabled) {
                snapshot = emptySnapshot(meta);
                lastGood.delete(adapter.id);
            } else {
                try {
                    const raw = adapter.snapshot();
                    // 契约要求 snapshot() 同步返回：异步适配器会让 normalizeSnapshot 把 Promise
                    // 当普通对象吞成「空快照」，随后还被记成本轮成功、覆盖上一份好快照 ——
                    // 整家接入会静默从选路里消失。这里显式拒绝，走失败分支保留上一份。
                    if (raw && typeof raw.then === 'function') {
                        throw new Error('snapshot() 必须是同步返回（不允许返回 Promise）');
                    }
                    snapshot = normalizeSnapshot(raw, meta);
                    lastGood.set(adapter.id, snapshot);
                    errors.delete(adapter.id);
                } catch (error) {
                    const message = error?.message || String(error);
                    errors.set(adapter.id, message);
                    logLine('access', `接入 ${adapter.id} 快照读取失败：${message}`);
                    // 瞬时报错沿用上一份成功快照；从未成功过才用空快照
                    snapshot = lastGood.get(adapter.id) ?? emptySnapshot(meta);
                }
            }
            // 适配器自报的额外问题（上游字段缺失等）并进页面提示，不阻断合并
            for (const issue of snapshot.issues ?? []) {
                issues.push(`${adapter.id}：${issue}`);
            }
            // 把接入内渠道展开成复合键
            const channelMap = new Map();
            for (const channel of snapshot.channels) {
                const id = channelKeyOf(adapter.id, channel.id);
                const row = {
                    id,
                    accessId: adapter.id,
                    channelId: channel.id,
                    accessLabel: meta.label,
                    label: channel.label,
                    familyKey: channelKeyOf(adapter.id, channel.familyKey || channel.id),
                    meta: channel.meta
                };
                channelMap.set(channel.id, row);
                merged.channels.push(row);
            }
            // 账号：id 跨接入必须唯一；重名时后到的那家整体丢弃并记问题。
            // 被丢弃的号还必须从该接入的池成员里摘掉，否则 scheduler 会拿着裸 id
            // 到合并账号表里查到别家接入的同名号，用错接入的可路由判定。
            let duplicate = false;
            const keptAccountIds = new Set();
            for (const account of snapshot.accounts) {
                if (seenAccountIds.has(account.id)) {
                    duplicate = true;
                    issues.push(`${adapter.id}：账号 id 与其他接入重复，已跳过 ${account.id}`);
                    continue;
                }
                seenAccountIds.add(account.id);
                const channel = channelMap.get(account.channelId);
                if (!channel) {
                    continue;
                }
                keptAccountIds.add(account.id);
                const mergedAccount = {
                    ...account,
                    accessId: adapter.id,
                    accessLabel: meta.label,
                    provider: channel.id
                };
                // 余额区间限制（迟滞，跨接入通用）：
                // 适配器自己给了判定（Agent2API 由 registry 在快照重建时算）就原样带；
                // 没给的（其它接入）由 balanceGate 现算 —— 攒分中或读数异常的号直接不参与选路。
                if (!mergedAccount.balanceRange && typeof balanceGate === 'function') {
                    const range = balanceGate(mergedAccount, mergedAccount.usage);
                    if (range) {
                        mergedAccount.balanceRange = range;
                        if (range.blocked === true) {
                            mergedAccount.limitedReason = 'balanceRange';
                            mergedAccount.limited = true;
                        }
                    }
                }
                // 单号日调用次数上限（跨接入通用）：Agent2API 已由 registry 挂好 dailyLimit 就原样带，
                // 没挂的适配器由 dailyLimitGate 现算（内部只读内存计数，不做 IO）
                if (!mergedAccount.dailyLimit) {
                    if (typeof dailyLimitGate === 'function') {
                        const daily = dailyLimitGate(mergedAccount);
                        if (daily) {
                            mergedAccount.dailyLimit = daily;
                            if (daily.blocked === true) {
                                mergedAccount.limited = true;
                                mergedAccount.limitedReason = 'dailyCallLimit';
                            }
                        }
                    }
                }
                merged.accounts.push(mergedAccount);
            }
            if (duplicate) {
                logLine('access', `接入 ${adapter.id} 存在跨接入重复的账号 id，相关账号已跳过选路`);
            }
            // 模型：按渠道聚合成 modelCatalog，沿用页面现有字段名
            const providerRows = new Map();
            for (const model of snapshot.models) {
                const channel = channelMap.get(model.channelId);
                if (!channel) {
                    continue;
                }
                let row = providerRows.get(channel.id);
                if (!row) {
                    row = {
                        id: channel.id,
                        accessId: adapter.id,
                        channelId: channel.channelId,
                        accessLabel: meta.label,
                        label: channel.label,
                        custom: model.meta?.custom === true,
                        counts: { total: 0, enabled: 0, disabled: 0 },
                        models: []
                    };
                    providerRows.set(channel.id, row);
                }
                row.models.push({
                    ...model,
                    // 兼容旧目录形状：能力位同时摊到顶层，proxy / 页面沿用 entry.supportsToolCall 等字段
                    ...model.capabilities,
                    provider: channel.id,
                    accessId: adapter.id
                });
                row.counts.total += 1;
                if (model.enabled) {
                    row.counts.enabled += 1;
                } else {
                    row.counts.disabled += 1;
                }
            }
            for (const row of providerRows.values()) {
                merged.modelCatalog.providers.push(row);
                merged.modelCatalog.counts.total += row.counts.total;
                merged.modelCatalog.counts.enabled += row.counts.enabled;
                merged.modelCatalog.counts.disabled += row.counts.disabled;
            }
            // 池组：成员 provider 换成复合键；重复账号 id 被丢弃的号同时从候选里摘掉
            //
            // 成员状态（catalogState）按本接入自己的模型清单现算：模型在目录里且启用 = ok，
            // 在目录里但已停用 = disabled，目录里查无 = missing。归类页据此判「失效成员」，
            // 别让页面自己拿跨接入目录去猜（两家同名模型会串）。
            const modelStateOf = new Map();
            for (const model of snapshot.models) {
                const key = `${model.channelId}\u0000${model.id}`;
                modelStateOf.set(key, model.enabled === false ? 'disabled' : 'ok');
            }
            for (const pool of snapshot.pools) {
                let poolId = '';
                try {
                    poolId = channelKeyOf(adapter.id, pool.id);
                } catch (error) {
                    issues.push(`${adapter.id}：池组 id 非法，已跳过 ${pool.id}`);
                    continue;
                }
                const members = [];
                for (const member of pool.members) {
                    const channel = channelMap.get(member.channelId);
                    if (!channel) {
                        continue;
                    }
                    const accounts = member.accounts.filter(accountId => keptAccountIds.has(accountId));
                    members.push({
                        ...member,
                        accessId: adapter.id,
                        provider: channel.id,
                        /** 裸渠道 id：知识库 / 配置键 / 写回网关都只认它，页面别拿复合键去写 */
                        channelId: channel.channelId,
                        /** 目录状态：ok / disabled / missing（本接入自己的清单，不跨接入猜） */
                        catalogState: modelStateOf.get(`${member.channelId}\u0000${member.model}`) ?? 'missing',
                        accounts,
                        /** 可用账号数：跨接入重名号被摘掉后可能与上游声明不同，页面按这个显示 */
                        accountCount: accounts.length
                    });
                }
                merged.pools.push({
                    id: poolId,
                    /** 裸池 id：写回网关（移出池等）只认它，复合键仅用于调度与展示 */
                    poolKey: pool.id,
                    name: pool.name,
                    accessId: adapter.id,
                    members
                });
            }
            // 计价口径：取第一个启用且声明了全局计价设置的接入（目前只有 Agent2API 有）
            if (enabled && pricing === null && typeof adapter.catalogPricing === 'function') {
                const value = adapter.catalogPricing();
                if (value && typeof value === 'object') {
                    pricing = value;
                }
            }
            accessRows.push({
                id: adapter.id,
                kind: adapter.kind,
                label: meta.label,
                enabled,
                capabilities: normalizeCapabilities(adapter.capabilities),
                health: snapshot.health,
                syncedAt: snapshot.syncedAt,
                issues: snapshot.issues ?? [],
                error: errors.get(adapter.id) ?? '',
                scale: {
                    channels: snapshot.channels.length,
                    accounts: snapshot.accounts.length,
                    /** 可路由账号数：接入登记页与通用接入总览要分清「有号」和「有号能用」 */
                    activeAccounts: snapshot.accounts.filter(account => account.routable).length,
                    models: snapshot.models.length,
                    pools: snapshot.pools.length
                }
            });
        }
        merged.modelCatalog.providers.sort((left, right) => left.id.localeCompare(right.id));
        merged.modelCatalog.pricing = pricing ?? merged.modelCatalog.pricing;
        merged.refreshedAt = Date.now();
        merged.modelCatalog.lastSyncAt = merged.refreshedAt;
        merged.accesses = accessRows;
        merged.summary = {
            channels: merged.channels.length,
            accounts: merged.accounts.length,
            activeAccounts: merged.accounts.filter(account => account.routable).length,
            models: merged.modelCatalog.counts.total,
            pools: merged.pools.length
        };
        mergeIssues = issues;
        state = merged;
        return state;
    }

    /**
     * 当前合并视图（只读）。
     *
     * @returns {object} 内核视图
     */
    function snapshot() {
        return state;
    }

    /**
     * 合并阶段的附加问题（重复账号 id / 上游字段缺失等）。
     *
     * @returns {string[]} 问题清单
     */
    function issues() {
        return mergeIssues;
    }

    /**
     * 渠道族表：按接入前缀归并，交给 channelState.setFamilyMap。
     *
     * 直接返回 Map（channelState 只认 Map）；调用方不要再 Array.from 或二次包一层。
     *
     * @returns {Map<string, string[]>} 族键 → 成员复合渠道 id
     */
    function familyMap() {
        const map = new Map();
        for (const channel of state.channels) {
            const list = map.get(channel.familyKey) ?? [];
            list.push(channel.id);
            map.set(channel.familyKey, list);
        }
        return map;
    }

    /**
     * 池组候选（scheduler 的输入）。
     *
     * @returns {Array} 池组
     */
    function getPools() {
        return state.pools;
    }

    /**
     * 模型是否启用。优先问适配器（它最清楚自家目录），读不到再查合并清单。
     *
     * @param {string} provider 复合键
     * @param {string} model 模型 id
     * @returns {boolean} true = 启用
     */
    function isModelEnabled(provider, model) {
        const { adapter, channelId } = targetOf(provider);
        if (adapter && typeof adapter.isModelEnabled === 'function') {
            return adapter.isModelEnabled(channelId, model) !== false;
        }
        for (const row of state.modelCatalog.providers) {
            if (row.id !== provider) {
                continue;
            }
            const found = row.models.find(item => String(item.id).toLowerCase() === String(model).toLowerCase());
            return found ? found.enabled : true;
        }
        return true;
    }

    /**
     * 条目计价。优先问适配器，回落合并清单里的 pricing。
     *
     * @param {string} provider 复合键
     * @param {string} model 模型 id
     * @returns {object|null} 计价
     */
    function entryPricing(provider, model) {
        const { adapter, channelId } = targetOf(provider);
        if (adapter && typeof adapter.entryPricing === 'function') {
            return adapter.entryPricing(channelId, model);
        }
        for (const row of state.modelCatalog.providers) {
            if (row.id !== provider) {
                continue;
            }
            const found = row.models.find(item => String(item.id).toLowerCase() === String(model).toLowerCase());
            return found?.pricing ?? null;
        }
        return null;
    }

    /**
     * 全局计价口径（币种 / 汇率）。
     *
     * @returns {object|null} 计价设置
     */
    function catalogPricing() {
        return state.modelCatalog.pricing ?? null;
    }

    /**
     * 账号是否可路由。适配器没实现时按快照里的 routable 判定。
     *
     * **余额区间限制（迟滞）在这一层叠加**（跨接入通用）：攒分中的号（读数没到上限）
     * 一律判不可路由 —— 调度器选路时直接跳过它。
     * Agent2API 那边由 registry 在账号快照重建时判（`limited` / `limitedReason`），
     * 接入层这边由 balanceGate 现算，两边口径一致。
     *
     * @param {object} account 合并后的账号
     * @returns {boolean} true = 可以选
     */
    function isAccountRoutable(account) {
        // 日调用次数达上限：Router 自有闸，所有接入一视同仁跳过该号
        if (account && account.dailyLimit && account.dailyLimit.blocked === true) {
            return false;
        }
        // 区间限制优先：攒分中的号不管适配器怎么说都不可选
        if (account?.balanceRange?.blocked === true) {
            return false;
        }
        const { adapter } = targetOf(account?.provider);
        if (adapter && typeof adapter.isAccountRoutable === 'function') {
            return adapter.isAccountRoutable(account) !== false;
        }
        return account?.routable !== false;
    }

    /**
     * 账号 × 模型是否被限制器 / 额度拦下。
     *
     * 参数顺序沿用旧 registry 的 `(accountId, model)`，第三位可选传复合键；
     * 不传时按账号 id 在合并视图里反查（账号 id 跨接入唯一，hub.refresh 已保证）。
     *
     * @param {string} accountId 账号 id
     * @param {string} model 模型 id
     * @param {string} [provider] 复合键；已知时传进来省一次查找
     * @returns {boolean} true = 这个组合不能用
     */
    function isAccountModelBlocked(accountId, model, provider = '') {
        let key = provider;
        if (!key) {
            const account = state.accounts.find(item => item.id === accountId);
            key = account?.provider ?? '';
        }
        const { adapter, channelId } = targetOf(key);
        if (adapter && typeof adapter.isAccountModelBlocked === 'function') {
            return adapter.isAccountModelBlocked(channelId, accountId, model) === true;
        }
        return false;
    }

    /**
     * 单号通道是否就绪（Agent2API 的单号组存在 / zcode2api 的专用 key 已建好）。
     *
     * @param {string} provider 复合键
     * @param {string} model 模型 id
     * @param {string} accountId 账号 id
     * @returns {boolean} true = 可以发
     */
    function isTargetReady(provider, model, accountId) {
        const { adapter, channelId } = targetOf(provider);
        if (adapter && typeof adapter.isTargetReady === 'function') {
            return adapter.isTargetReady(channelId, model, accountId) !== false;
        }
        return true;
    }

    /**
     * 兼容旧调度器的「第 9 道门」方法名：语义与 isTargetReady 相同。
     * 内核接线阶段先保留这个别名，避免一次改两处；后续可只留 isTargetReady。
     *
     * @param {string} provider 复合键
     * @param {string} model 模型 id
     * @param {string} accountId 账号 id
     * @returns {boolean} true = 单号通道就绪
     */
    function hasAcctGroup(provider, model, accountId) {
        return isTargetReady(provider, model, accountId);
    }

    /**
     * 解析出站目标：地址 / 密钥 / 上游模型 id / 附加头。
     *
     * @param {{provider: string, model: string, accountId: string}} input 选路结果
     * @returns {{ok: boolean, reason?: string, baseUrl?: string, apiKey?: string, outboundModel?: string, headers?: object, accessId?: string, channelId?: string}} 目标
     */
    function resolveTarget({ provider, model, accountId }) {
        const { adapter, channelId, accessId } = targetOf(provider);
        if (!adapter) {
            return { ok: false, reason: `接入不存在：${accessId || provider}` };
        }
        if (!adapterEnabled(adapter)) {
            return { ok: false, reason: `接入已停用：${accessId}` };
        }
        let target = null;
        try {
            target = adapter.resolveTarget({ channelId, model, accountId });
        } catch (error) {
            // 适配器解析目标时可能读凭据文件失败：错误里常带本机路径，不能直接透给客户端/流水
            logLine('access', `接入 ${accessId} 解析出站目标失败：${error?.message || String(error)}`);
            return { ok: false, reason: '出站目标解析失败（凭据或连接参数不可用）' };
        }
        if (!target || target.ok !== true) {
            return { ok: false, reason: target?.reason || '出站目标未就绪' };
        }
        if (!target.baseUrl || !target.outboundModel) {
            return { ok: false, reason: '出站目标缺少地址或上游模型 id' };
        }
        return {
            ok: true,
            accessId,
            channelId,
            baseUrl: target.baseUrl,
            apiKey: target.apiKey ?? '',
            outboundModel: target.outboundModel,
            headers: target.headers && typeof target.headers === 'object' ? target.headers : {}
        };
    }

    /**
     * 接入专属的失败分级。返回 null 表示交给通用分级。
     *
     * @param {object} context 失败上下文（status / bodyText / provider / channelId 等）
     * @returns {object|null} decision 补丁
     */
    function classifyError(context) {
        const { adapter, channelId } = targetOf(context?.provider);
        if (!adapter || typeof adapter.classifyError !== 'function') {
            return null;
        }
        return adapter.classifyError({ ...context, channelId }) ?? null;
    }

    /**
     * 启动所有适配器；单个失败不影响其他接入。
     *
     * @returns {Promise<void>} 完成
     */
    async function start() {
        for (const adapter of adapters.values()) {
            if (typeof adapter.start !== 'function') {
                continue;
            }
            try {
                await adapter.start();
            } catch (error) {
                const message = error?.message || String(error);
                errors.set(adapter.id, message);
                logLine('access', `接入 ${adapter.id} 启动失败：${message}`);
            }
        }
    }

    /**
     * 停止所有适配器；单个失败只记日志。
     *
     * @returns {Promise<void>} 完成
     */
    async function stop() {
        for (const adapter of adapters.values()) {
            if (typeof adapter.stop !== 'function') {
                continue;
            }
            try {
                await adapter.stop();
            } catch (error) {
                logLine('access', `接入 ${adapter.id} 停止失败：${error?.message || String(error)}`);
            }
        }
    }

    /**
     * 让所有启用适配器同步一轮，然后刷新合并视图。
     *
     * @param {string} [reason] 触发原因（日志用）
     * @returns {Promise<object>} 刷新后的视图
     */
    async function syncAll(reason = 'manual') {
        for (const adapter of adapters.values()) {
            if (!adapterEnabled(adapter) || typeof adapter.sync !== 'function') {
                continue;
            }
            try {
                await adapter.sync(reason);
            } catch (error) {
                const message = error?.message || String(error);
                errors.set(adapter.id, message);
                logLine('access', `接入 ${adapter.id} 同步失败（${reason}）：${message}`);
            }
        }
        return refresh();
    }

    /**
     * 接入列表（管理台接入总览用）。
     *
     * @returns {Array} 接入读数
     */
    function accessInfo() {
        return state.accesses;
    }

    const api = {
        register,
        unregister,
        adapterOf,
        refresh,
        snapshot,
        issues,
        familyMap,
        getPools,
        isModelEnabled,
        entryPricing,
        catalogPricing,
        isAccountRoutable,
        isAccountModelBlocked,
        isTargetReady,
        hasAcctGroup,
        resolveTarget,
        classifyError,
        start,
        stop,
        syncAll,
        accessInfo
    };
    return api;
}
