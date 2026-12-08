import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccessHub } from '../src/access/hub.js';
import { createScheduler } from '../src/scheduler.js';
import { createChannelState } from '../src/channelState.js';
import { createZcode2apiAdapter } from '../src/access/zcode2api/index.js';

/**
 * 多接入选路集成测试（波 3）。
 *
 * 分工：
 * - 适配器由本文件自写（假快照 / 假出站解析 / 假门卫），只让真 hub 合并拓扑、真 scheduler 选路、
 *   真 channelState 记状态；不 import 任何真实适配器的网络部分，不连网关 / MySQL / Redis。
 * - 第 7 个用例例外：用真 zcode2api 适配器 + 注入假 dbReader（只走纯快照路径，无网络、无 SQLite），
 *   因为「额度 0 不进池 / 额度未知可进池」是该接入自己的建池口径，假适配器复刻一遍验证不到真代码。
 *
 * 接口按当前契约写：hub 实现 registry 的调度接口（isModelEnabled / isAccountRoutable /
 * hasAcctGroup / isAccountModelBlocked / entryPricing / catalogPricing），scheduler.select
 * 收 { pools, accounts, body, exclude }，返回 { provider, accountId, model, tier, ... }。
 */

/**
 * 造一条模型成员的能力位。
 *
 * @param {{maxInputTokens: number, maxOutputTokens: number}} specs 规格
 * @returns {object} 能力位
 */
function capabilitiesOf({ maxInputTokens, maxOutputTokens }) {
    return {
        maxInputTokens,
        maxOutputTokens,
        supportsImages: false,
        supportsToolCall: true,
        supportsReasoning: true
    };
}

/**
 * 造一份接入内拓扑：一渠道 / 一模型 / 多账号 / 一池组。
 * 契约形状与真实适配器 snapshot() 的未归一返回一致，交给 hub 统一归一。
 *
 * @param {object} input
 * @param {string} input.channelId 接入内渠道 id（裸 id）
 * @param {string} input.modelId 模型 id
 * @param {string[]} input.accountIds 账号 id（接入内裸 id）
 * @param {number} input.maxTier 池成员最高档位
 * @param {number} input.maxInputTokens 上下文
 * @param {number} input.maxOutputTokens 最大输出
 * @param {string} input.poolId 池组 id（接入内裸 id）
 * @returns {{channels: object[], accounts: object[], models: object[], pools: object[]}} 拓扑
 */
function topologyOf({ channelId, modelId, accountIds, maxTier, maxInputTokens, maxOutputTokens, poolId }) {
    const capabilities = capabilitiesOf({ maxInputTokens, maxOutputTokens });
    return {
        channels: [{ id: channelId, label: channelId, familyKey: channelId }],
        accounts: accountIds.map(id => ({
            id,
            channelId,
            name: id,
            status: 'active',
            capabilities: [modelId],
            balance: { remaining: 1000, unlimited: false, unit: 'token', source: 'fake', at: Date.now() }
        })),
        models: [{
            id: modelId,
            name: modelId,
            channelId,
            enabled: true,
            capabilities,
            pricing: null
        }],
        pools: [{
            id: poolId,
            name: poolId,
            members: [{
                channelId,
                model: modelId,
                accounts: [...accountIds],
                capabilities,
                maxTier,
                gatewayOrder: 0
            }]
        }]
    };
}

/**
 * 造一个假适配器：只实现契约与 hub 分派用到的方法，全部读内存、不碰网络。
 *
 * @param {object} input
 * @param {string} input.id 接入 id
 * @param {string} input.kind 接入类型（agent2api / zcode2api）
 * @param {string} [input.label] 显示名
 * @param {object[]} [input.channels] 渠道
 * @param {object[]} [input.accounts] 账号
 * @param {object[]} [input.models] 模型
 * @param {object[]} [input.pools] 池组
 * @param {Set<string>} [input.readyAccounts] 单号通道已就绪的账号 id；缺省 = 全部就绪
 * @param {Set<string>} [input.blockedPairs] 号 × 模型被拦下的键（`渠道|账号|模型`）
 * @param {Set<string>} [input.disabledModels] 停用模型 id
 * @param {boolean} [input.enabled] 接入开关（测试可直接改这个属性模拟停用）
 * @returns {object} 假适配器
 */
function createFakeAdapter({
    id,
    kind,
    label = id,
    channels = [],
    accounts = [],
    models = [],
    pools = [],
    readyAccounts = null,
    blockedPairs = null,
    disabledModels = null,
    enabled = true
} = {}) {
    const ready = readyAccounts instanceof Set ? readyAccounts : new Set(accounts.map(item => item.id));
    const blocked = blockedPairs instanceof Set ? blockedPairs : new Set();
    const disabled = disabledModels instanceof Set ? disabledModels : new Set();
    /** 调用记录：验证 hub 分派时传给适配器的是接入内裸 id，不是复合键 */
    const calls = { resolve: [], ready: [] };
    const adapter = {
        id,
        kind,
        label,
        enabled,
        capabilities: { singleAccount: true, catalog: true, balance: true, groups: true, usage: true },
        calls,
        snapshot() {
            return {
                syncedAt: 1,
                health: { ok: true, version: 'fake', detail: '', checkedAt: 1 },
                channels,
                accounts,
                models,
                pools
            };
        },
        /**
         * 出站解析：Agent2API 给 acct-* 单号组 id，zcode2api 给上游模型 id。
         * 单号通道未就绪（不在 readyAccounts 里）一律拒绝。
         */
        resolveTarget({ channelId, model, accountId } = {}) {
            calls.resolve.push({ channelId, model, accountId });
            if (!ready.has(accountId)) {
                return { ok: false, reason: '单号通道未就绪' };
            }
            const outboundModel = kind === 'agent2api'
                ? `acct-${channelId}-${model}-${accountId}`
                : model;
            return {
                ok: true,
                baseUrl: `http://${id}.test`,
                apiKey: `key-${accountId}`,
                outboundModel
            };
        },
        isTargetReady(channelId, model, accountId) {
            calls.ready.push({ channelId, model, accountId });
            return ready.has(accountId);
        },
        isAccountModelBlocked(channelId, accountId, model) {
            return blocked.has(`${channelId}|${accountId}|${model}`);
        },
        isAccountRoutable() {
            return true;
        },
        isModelEnabled(channelId, model) {
            return !disabled.has(model);
        },
        entryPricing() {
            return null;
        },
        catalogPricing() {
            return { currency: 'cny', fxRate: null };
        },
        classifyError() {
            return null;
        }
    };
    return adapter;
}

/**
 * 默认路由配置：与 scheduler.test.js 同口径，测试按需覆盖。
 *
 * @param {object} [extra] 覆盖项
 * @returns {object} routing
 */
function routingOf(extra = {}) {
    return {
        maxInFlightPerChannel: 2,
        switchLockSec: 0,
        estimateCharsPerToken: 1.5,
        defaultMaxTokens: 16000,
        tierUpgradeContext: 200000,
        useObservedMetrics: true,
        observedWeight: 1,
        observedMinSamples: 5,
        costMode: 'off',
        maxPricePerMTokens: 0,
        channelPriorityMode: 'capAsc',
        modelCapability: {},
        modelAliases: {},
        ...extra
    };
}

/**
 * 组一套真 hub + 真 channelState + 真 scheduler。
 *
 * @param {object[]} adapters 假适配器
 * @param {object} [routing] 路由配置覆盖项
 * @returns {{hub: object, channelState: object, scheduler: object}} 路由件
 */
function createRouter(adapters, routing = {}) {
    const config = { routing: routingOf(routing) };
    const hub = createAccessHub();
    for (const adapter of adapters) {
        hub.register(adapter);
    }
    hub.refresh();
    const channelState = createChannelState(config);
    // index.js 在账号同步后做同样的事：把 hub 算出的族表灌进状态层
    channelState.setFamilyMap(hub.familyMap());
    const scheduler = createScheduler({ config, channelState, registry: hub });
    return { hub, channelState, scheduler };
}

/**
 * 标准请求体：小请求，落到 t1。
 *
 * @param {object} [extra] 覆盖项
 * @returns {object} 请求体
 */
function bodyOf(extra = {}) {
    return {
        model: 'proxy-model',
        messages: [{ role: 'user', content: '你好' }],
        max_tokens: 16,
        ...extra
    };
}

/**
 * 用 hub 的合并拓扑喂 scheduler 选路。
 *
 * @param {{hub: object, scheduler: object}} router 路由件
 * @param {object} [body] 请求体
 * @returns {object|null} 选路结果
 */
function pick(router, body = bodyOf()) {
    return router.scheduler.select({
        pools: router.hub.getPools(),
        accounts: router.hub.snapshot().accounts,
        body
    });
}

/** 取合并视图里全部池成员的 provider（去重升序） */
function providersOf(router) {
    const providers = new Set();
    for (const pool of router.hub.getPools()) {
        for (const member of pool.members) {
            providers.add(member.provider);
        }
    }
    return [...providers].sort();
}

/** 取指定 provider 的池成员（测试断言 maxTier / 能力位用） */
function memberOf(router, provider) {
    for (const pool of router.hub.getPools()) {
        for (const member of pool.members) {
            if (member.provider === provider) {
                return member;
            }
        }
    }
    return null;
}

/**
 * 两个接入的标准拓扑：Agent2API 小规格渠道 + zcode2api 的 GLM 渠道。
 *
 * @returns {{agent2api: object, zcode2api: object}} 两个假适配器
 */
function buildTwoAccessAdapters() {
    const agent2api = createFakeAdapter({
        id: 'agent2api',
        kind: 'agent2api',
        label: 'Agent2API',
        ...topologyOf({
            channelId: 'a',
            modelId: 'fast-model',
            accountIds: ['a1'],
            maxTier: 2,
            maxInputTokens: 250000,
            maxOutputTokens: 30000,
            poolId: 'p-a'
        })
    });
    const zcode2api = createFakeAdapter({
        id: 'zcode2api',
        kind: 'zcode2api',
        label: 'zcode2api',
        ...topologyOf({
            channelId: 'z',
            modelId: 'glm-5.4',
            accountIds: ['z1'],
            maxTier: 4,
            maxInputTokens: 1000000,
            maxOutputTokens: 128000,
            poolId: 'p-z'
        })
    });
    return { agent2api, zcode2api };
}

test('用例 1：两接入合并后池里同时有 agent2api::a 与 zcode2api::z，交接 scheduler 能选中', () => {
    const { agent2api, zcode2api } = buildTwoAccessAdapters();
    const router = createRouter([agent2api, zcode2api]);

    assert.deepEqual(providersOf(router), ['agent2api::a', 'zcode2api::z'], '两接入的池成员都进了合并视图');
    assert.equal(router.hub.snapshot().summary.channels, 2);
    assert.equal(router.hub.snapshot().summary.accounts, 2);

    const picked = pick(router);
    assert.ok(picked, '两接入都在时 scheduler 必须选得出来');
    // capAsc 口径：agent2api 的最小规格档（t2）比 zcode2api（t4）小，先试它
    assert.equal(picked.provider, 'agent2api::a');
    assert.equal(picked.accountId, 'a1');
    assert.equal(picked.model, 'fast-model');
    assert.equal(picked.tier?.id, 't1');
});

test('用例 2：Agent2API 渠道退避后改选 zcode2api；t2 需求不被 maxTier=4 挡掉', () => {
    const { agent2api, zcode2api } = buildTwoAccessAdapters();
    // tierUpgradeContext 调小：让「上下文超线 → 必须 1M 档」这条规则在本轮生效，请求落 t2
    const router = createRouter([agent2api, zcode2api], { tierUpgradeContext: 100 });
    const body = bodyOf({
        messages: [{ role: 'user', content: 'x'.repeat(300) }],
        max_tokens: 1000
    });

    const first = pick(router, body);
    assert.equal(first?.provider, 'agent2api::a', '退避前先选小规格的 Agent2API 渠道');
    assert.equal(first?.tier?.id, 't2', '本轮需求应落在 t2');

    router.channelState.backoffChannel('agent2api::a', 60, '测试渠道退避');
    const second = pick(router, body);
    assert.equal(second?.provider, 'zcode2api::z', 'Agent2API 退避后改选 zcode2api');
    assert.equal(second?.accountId, 'z1');
    assert.equal(second?.model, 'glm-5.4');
    assert.equal(second?.tier?.id, 't2');

    const zcodeMember = memberOf(router, 'zcode2api::z');
    assert.equal(zcodeMember?.maxTier, 4, 'GLM 1M / 128K 应归到 t4');
    assert.equal(zcodeMember?.capabilities?.maxInputTokens, 1000000);
    assert.equal(zcodeMember?.capabilities?.maxOutputTokens, 128000);
    assert.ok(zcodeMember.maxTier >= 2, 't2 需求在 t4 能力范围内，不应被档位挡掉');
});

test('用例 3：zcode2api 账号本侧冷却后换同渠道另一个号；单号 key 未就绪的号不被选中', () => {
    const zcode2api = createFakeAdapter({
        id: 'zcode2api',
        kind: 'zcode2api',
        // z3 的专用 key 还没就绪；故意把它排在成员清单第一位，验证不是「碰巧没轮到」
        readyAccounts: new Set(['z1', 'z2']),
        ...topologyOf({
            channelId: 'z',
            modelId: 'glm-5.4',
            accountIds: ['z3', 'z1', 'z2'],
            maxTier: 4,
            maxInputTokens: 1000000,
            maxOutputTokens: 128000,
            poolId: 'p-z'
        })
    });
    const router = createRouter([zcode2api]);

    assert.equal(router.hub.isTargetReady('zcode2api::z', 'glm-5.4', 'z3'), false, '未就绪号被门卫拦下');
    // hub 分派给适配器的是接入内裸渠道 id
    assert.deepEqual(
        zcode2api.calls.ready.at(-1),
        { channelId: 'z', model: 'glm-5.4', accountId: 'z3' }
    );

    const first = pick(router);
    assert.equal(first?.provider, 'zcode2api::z');
    assert.equal(first?.accountId, 'z1', '排第一的 z3 未就绪，应跳过它选 z1');

    router.channelState.cooldownAccount('zcode2api::z', 'z1', 60, '测试账号冷却');
    const second = pick(router);
    assert.equal(second?.provider, 'zcode2api::z');
    assert.equal(second?.accountId, 'z2', 'z1 冷却后应换到同渠道的 z2');

    router.channelState.cooldownAccount('zcode2api::z', 'z2', 60, '测试账号冷却');
    assert.equal(pick(router), null, '两个可用号都冷却后只剩未就绪号，不应被选中');
});

test('用例 4：resolveTarget 按复合键分派，适配器只拿到接入内裸 channelId', () => {
    const { agent2api, zcode2api } = buildTwoAccessAdapters();
    const router = createRouter([agent2api, zcode2api]);

    const zcodeTarget = router.hub.resolveTarget({
        provider: 'zcode2api::z',
        model: 'glm-5.4',
        accountId: 'z1'
    });
    assert.equal(zcodeTarget.ok, true);
    assert.equal(zcodeTarget.accessId, 'zcode2api');
    assert.equal(zcodeTarget.channelId, 'z');
    assert.equal(zcodeTarget.baseUrl, 'http://zcode2api.test');
    assert.equal(zcodeTarget.apiKey, 'key-z1');
    assert.equal(zcodeTarget.outboundModel, 'glm-5.4');
    assert.deepEqual(
        zcode2api.calls.resolve[0],
        { channelId: 'z', model: 'glm-5.4', accountId: 'z1' },
        'zcode2api 适配器收到的是裸渠道 id'
    );

    const agentTarget = router.hub.resolveTarget({
        provider: 'agent2api::a',
        model: 'fast-model',
        accountId: 'a1'
    });
    assert.equal(agentTarget.ok, true);
    assert.equal(agentTarget.accessId, 'agent2api');
    assert.equal(agentTarget.channelId, 'a');
    assert.equal(agentTarget.baseUrl, 'http://agent2api.test');
    assert.equal(agentTarget.apiKey, 'key-a1');
    assert.match(agentTarget.outboundModel, /^acct-/, 'Agent2API 出站必须是单号组 id');
    assert.equal(agentTarget.outboundModel, 'acct-a-fast-model-a1');
    assert.deepEqual(
        agent2api.calls.resolve[0],
        { channelId: 'a', model: 'fast-model', accountId: 'a1' },
        'agent2api 适配器收到的是裸渠道 id'
    );

    const notReady = router.hub.resolveTarget({
        provider: 'zcode2api::z',
        model: 'glm-5.4',
        accountId: 'missing'
    });
    assert.equal(notReady.ok, false, '未就绪账号不给目标');
});

test('用例 5：跨接入同名渠道 a::zcode 与 z::zcode 状态互不串，冷却一个另一个照常被选', () => {
    const agent2api = createFakeAdapter({
        id: 'agent2api',
        kind: 'agent2api',
        ...topologyOf({
            channelId: 'zcode',
            modelId: 'glm-5.4',
            accountIds: ['a-zcode-acc'],
            maxTier: 4,
            maxInputTokens: 1000000,
            maxOutputTokens: 128000,
            poolId: 'p'
        })
    });
    const zcode2api = createFakeAdapter({
        id: 'zcode2api',
        kind: 'zcode2api',
        ...topologyOf({
            channelId: 'zcode',
            modelId: 'glm-5.4',
            accountIds: ['z-zcode-acc'],
            maxTier: 4,
            maxInputTokens: 1000000,
            maxOutputTokens: 128000,
            poolId: 'p'
        })
    });
    const router = createRouter([agent2api, zcode2api]);

    assert.notEqual(
        router.channelState.stateOf('agent2api::zcode'),
        router.channelState.stateOf('zcode2api::zcode'),
        '同名渠道在状态层必须是两个独立对象'
    );
    assert.deepEqual(providersOf(router), ['agent2api::zcode', 'zcode2api::zcode']);

    const before = pick(router);
    assert.equal(before?.provider, 'agent2api::zcode', '两个都可用时按渠道名兜底选中 agent2api');

    router.channelState.backoffChannel('agent2api::zcode', 60, '测试退避');
    assert.equal(router.channelState.isChannelCooling('agent2api::zcode'), true);
    assert.equal(router.channelState.isChannelCooling('zcode2api::zcode'), false, '另一个接入的同名渠道不应被冷却');

    const after = pick(router);
    assert.equal(after?.provider, 'zcode2api::zcode');
    assert.equal(after?.accountId, 'z-zcode-acc');
});

test('用例 6：停用 zcode2api 后合并视图没有它的渠道，scheduler 只选 Agent2API', () => {
    const { agent2api, zcode2api } = buildTwoAccessAdapters();
    const router = createRouter([agent2api, zcode2api]);

    zcode2api.enabled = false;
    const view = router.hub.refresh();
    assert.equal(view.channels.some(channel => channel.accessId === 'zcode2api'), false);
    assert.equal(view.accounts.some(account => account.accessId === 'zcode2api'), false);
    assert.equal(view.pools.every(pool => pool.accessId === 'agent2api'), true);
    assert.deepEqual(providersOf(router), ['agent2api::a']);

    const picked = pick(router);
    assert.equal(picked?.provider, 'agent2api::a');
    assert.equal(picked?.accountId, 'a1');

    const target = router.hub.resolveTarget({
        provider: 'zcode2api::z',
        model: 'glm-5.4',
        accountId: 'z1'
    });
    assert.equal(target.ok, false);
    assert.match(target.reason, /已停用/);
});

test('用例 7：zcode2api 额度口径——remaining=0 不进池，remaining=null（未知）可进池', () => {
    /**
     * 只读库行：额度走 last_balance JSON 分支（与管理端 / 库里的真实形状一致）。
     * 桶里没有 remaining_units / available_units 时，适配器把它读成「未查询」（null），不是 0。
     *
     * @param {string} id 账号 id
     * @param {string} model 模型 id
     * @param {object[]} buckets 额度桶
     * @returns {object} 库行
     */
    function quotaRow(id, model, buckets) {
        return {
            id,
            label: id,
            family: 'bigmodel',
            status: 'active',
            group_id: null,
            capabilities: [model],
            last_balance: JSON.stringify({ code: 0, data: { balances: buckets } }),
            lastOkAt: null,
            cardExpiresAt: null,
            cooldownUntil: null,
            failStreak: 0,
            lastError: ''
        };
    }

    // 真适配器 + 假 dbReader：snapshot 是纯内存路径，不触发管理端 HTTP、不打开真实 SQLite
    const adapter = createZcode2apiAdapter({
        config: {
            routing: {
                access: {
                    zcode2api: {
                        enabled: true,
                        baseUrl: 'http://zcode2api.test',
                        dbFile: 'test-only.db'
                    }
                }
            }
        },
        dbReader: {
            accounts: () => [
                // 明确读到 0：不能进池
                quotaRow('z-quota-zero', 'glm-zero', [{
                    capabilities: ['model:glm-zero'],
                    show_name: 'GLM-Zero',
                    remaining_units: 0,
                    used_units: 10,
                    total_units: 10
                }]),
                // 桶里没有额度读数：按「未知」放行（remaining=null）
                quotaRow('z-quota-unknown', 'glm-unknown', [{
                    capabilities: ['model:glm-unknown'],
                    show_name: 'GLM-Unknown'
                }])
            ]
        },
        logLine: () => {},
        readFileImpl: () => ''
    });

    const hub = createAccessHub();
    hub.register(adapter);
    const view = hub.refresh();

    assert.equal(view.accesses.find(item => item.id === 'zcode2api')?.enabled, true);
    const pool = view.pools.find(item => item.id === 'zcode2api::zcode');
    assert.ok(pool, 'zcode2api 的池组应合并为复合键');

    const zeroMember = pool.members.find(member => member.model === 'glm-zero');
    assert.deepEqual(zeroMember?.accounts, [], 'remaining=0 的号不进池');
    const unknownMember = pool.members.find(member => member.model === 'glm-unknown');
    assert.deepEqual(unknownMember?.accounts, ['z-quota-unknown'], '余额未知（null）的号可以进池');

    // 号本身还在拓扑里（页面要看得到），只是不参与这个模型的候选
    assert.equal(view.accounts.some(account => account.id === 'z-quota-zero'), true);
    assert.equal(view.accounts.some(account => account.id === 'z-quota-unknown'), true);
});

test('用例 8：复合键知识库隔离——provider 带 :: 时 scheduler 选路不崩', () => {
    // 两侧挂同名、知识库认识的模型 id，逼着选路同时走「模型评分 / 归类」与复合渠道键
    const agent2api = createFakeAdapter({
        id: 'agent2api',
        kind: 'agent2api',
        ...topologyOf({
            channelId: 'a',
            modelId: 'glm-5.4',
            accountIds: ['a1'],
            maxTier: 4,
            maxInputTokens: 1000000,
            maxOutputTokens: 128000,
            poolId: 'p-a'
        })
    });
    const zcode2api = createFakeAdapter({
        id: 'zcode2api',
        kind: 'zcode2api',
        ...topologyOf({
            channelId: 'z',
            modelId: 'glm-5.4',
            accountIds: ['z1'],
            maxTier: 4,
            maxInputTokens: 1000000,
            maxOutputTokens: 128000,
            poolId: 'p-z'
        })
    });
    const router = createRouter([agent2api, zcode2api]);

    const picked = pick(router);
    assert.ok(picked, '复合 provider 不应让选路抛错或返回空');
    assert.equal(picked.model, 'glm-5.4');
    assert.ok(picked.provider.includes('::'), '选中的 provider 是复合键');
    assert.equal(picked.accountId, 'a1', '同分时按渠道名兜底，agent2api::a 在前');

    // 候选快照里每个 provider 都是复合键，且评分环节确实跑过（候选数 = 两接入各一条）
    assert.equal(picked.trace?.candidateTotal, 2);
    assert.equal(picked.trace?.candidates?.length, 2);
    for (const candidate of picked.trace.candidates) {
        assert.ok(candidate.provider.includes('::'));
        assert.equal(typeof candidate.groupKey, 'string');
    }
});