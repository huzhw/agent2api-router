import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgent2apiAdapter } from '../src/access/agent2api/index.js';

/**
 * Agent2API 接入适配器测试：全部用假 registry，不连真实网关。
 * 覆盖快照映射、状态映射、渠道族归并、resolveTarget 与转调参数。
 */

/** 测试用网关 Key 环境变量名：只在测试进程里设假值 */
const TEST_KEY_ENV = 'A2A_TEST_GATEWAY_KEY';

/**
 * 基础配置：网关地址与假 Key 环境变量。
 *
 * @returns {object} config
 */
function baseConfig() {
    return {
        gateway: {
            baseUrl: 'http://127.0.0.1:18795',
            apiKeyFile: '~/.dsh/.credentials.yaml',
            apiKeyEnv: TEST_KEY_ENV,
            dbFile: '~/.agent2api/agent2api.db'
        },
        routing: {
            access: {
                agent2api: { enabled: true }
            }
        }
    };
}

/**
 * 假 registry：只实现适配器会调用的字段 / 方法，调用参数都记进 calls。
 *
 * @param {object} options
 * @param {object} options.state registry 状态
 * @param {object[]} [options.pools] 池组
 * @param {object} [options.overrides] 各方法返回值覆盖
 * @param {object[]} [options.calls] 调用记录
 * @returns {object} 假 registry
 */
function fakeRegistry({ state, pools = [], overrides = {}, calls = [] }) {
    return {
        state,
        getPools() {
            calls.push({ method: 'getPools' });
            return pools;
        },
        isAccountRoutable(account) {
            calls.push({ method: 'isAccountRoutable', args: [account] });
            if (typeof overrides.isAccountRoutable === 'function') {
                return overrides.isAccountRoutable(account);
            }
            return true;
        },
        hasAcctGroup(channelId, model, accountId) {
            calls.push({ method: 'hasAcctGroup', args: [channelId, model, accountId] });
            if (typeof overrides.hasAcctGroup === 'function') {
                return overrides.hasAcctGroup(channelId, model, accountId);
            }
            return true;
        },
        isAccountModelBlocked(accountId, model) {
            calls.push({ method: 'isAccountModelBlocked', args: [accountId, model] });
            if (typeof overrides.isAccountModelBlocked === 'function') {
                return overrides.isAccountModelBlocked(accountId, model);
            }
            return false;
        },
        isModelEnabled(channelId, model) {
            calls.push({ method: 'isModelEnabled', args: [channelId, model] });
            if (typeof overrides.isModelEnabled === 'function') {
                return overrides.isModelEnabled(channelId, model);
            }
            return true;
        },
        entryPricing(channelId, model) {
            calls.push({ method: 'entryPricing', args: [channelId, model] });
            if (typeof overrides.entryPricing === 'function') {
                return overrides.entryPricing(channelId, model);
            }
            return null;
        },
        catalogPricing() {
            calls.push({ method: 'catalogPricing' });
            if (typeof overrides.catalogPricing === 'function') {
                return overrides.catalogPricing();
            }
            return { currency: 'cny', fxRate: null };
        }
    };
}

/** 固定时间基准：到期 / 冷却判定用，不依赖 Date.now 漂移 */
const NOW = 1765000000000;

/**
 * 样例句柄：渠道族、账号状态与模型目录各覆盖一条路径。
 *
 * @returns {object[]} 渠道
 */
function sampleChannels() {
    return [
        {
            id: 'doubaowork',
            label: '豆包工作',
            rank: 1,
            counts: { total: 2, ok: 1 },
            balance: null,
            sortRule: 'balance',
            modelCounts: { total: 2, enabled: 1, disabled: 1, loaded: true },
            manualSoonestAt: 0
        },
        {
            id: 'doubao-work',
            label: '豆包工作 · Magpie',
            rank: 2,
            counts: { total: 1, ok: 1 },
            balance: null,
            sortRule: 'balance',
            modelCounts: { total: 0, enabled: 0, disabled: 0, loaded: false },
            manualSoonestAt: 0
        },
        {
            id: 'raccoon',
            label: '小浣熊',
            rank: 3,
            counts: { total: 1, ok: 1 },
            balance: null,
            sortRule: 'credit',
            modelCounts: { total: 0, enabled: 0, disabled: 0, loaded: false },
            manualSoonestAt: 0
        },
        {
            id: 'raccoon-plugin',
            label: '小浣熊插件',
            rank: 4,
            counts: { total: 1, ok: 1 },
            balance: null,
            sortRule: 'credit',
            modelCounts: { total: 0, enabled: 0, disabled: 0, loaded: false },
            manualSoonestAt: 0
        },
        {
            id: 'acme',
            label: 'Acme 云',
            rank: 5,
            counts: { total: 1, ok: 1 },
            balance: null,
            sortRule: '',
            modelCounts: { total: 0, enabled: 0, disabled: 0, loaded: false },
            manualSoonestAt: 0
        },
        {
            id: 'acme-intl',
            label: 'Acme 云',
            rank: 6,
            counts: { total: 1, ok: 1 },
            balance: null,
            sortRule: '',
            modelCounts: { total: 0, enabled: 0, disabled: 0, loaded: false },
            manualSoonestAt: 0
        },
        {
            id: 'custom-4d3e7712d39c',
            label: 'WorkBuddy Hub',
            rank: 7,
            counts: { total: 1, ok: 1 },
            balance: null,
            sortRule: '',
            modelCounts: { total: 1, enabled: 1, disabled: 0, loaded: true },
            manualSoonestAt: 0
        }
    ];
}

/**
 * 样例账号：五种状态 + 一个 permissionModels 为空的回落号。
 *
 * @returns {object[]} 账号
 */
function sampleAccounts() {
    return [
        {
            id: 'doubaowork-account-b6753708',
            provider: 'doubaowork',
            name: '豆包号一',
            enabled: true,
            needsRelogin: false,
            expiresAt: 0,
            limited: false,
            limitedReason: '',
            coolingUntil: 0,
            permissionModels: ['doubao-seed'],
            balance: { remaining: 88.5, unlimited: false, unit: '积分', source: 'gateway' },
            providerLabel: '豆包工作',
            shortId: 'b6753708',
            source: 'gateway',
            priority: 10,
            hasCredentials: true,
            modelsKnown: true,
            balanceThreshold: 10,
            checkedInToday: true,
            checkedInAt: NOW,
            streakDays: 3,
            blockedSource: '',
            connections: 2
        },
        {
            id: 'acc-disabled',
            provider: 'raccoon',
            name: '停用号',
            enabled: false,
            needsRelogin: false,
            expiresAt: 0,
            limited: false,
            limitedReason: '',
            coolingUntil: 0,
            permissionModels: [],
            balance: null,
            providerLabel: '小浣熊',
            shortId: 'acc-disabled'
        },
        {
            id: 'acc-relogin',
            provider: 'raccoon',
            name: '重登号',
            enabled: true,
            needsRelogin: true,
            needsReloginReason: 'token 失效',
            expiresAt: 0,
            limited: false,
            limitedReason: '',
            coolingUntil: 0,
            permissionModels: [],
            balance: null,
            providerLabel: '小浣熊',
            shortId: 'acc-relogin'
        },
        {
            id: 'acc-expired',
            provider: 'doubaowork',
            name: '过期号',
            enabled: true,
            needsRelogin: false,
            expiresAt: NOW - 1000,
            limited: false,
            limitedReason: '',
            coolingUntil: 0,
            permissionModels: [],
            balance: null,
            providerLabel: '豆包工作',
            shortId: 'acc-expired'
        },
        {
            id: 'acc-limited',
            provider: 'raccoon',
            name: '受限号',
            enabled: true,
            needsRelogin: false,
            expiresAt: 0,
            limited: true,
            limitedReason: 'balance',
            coolingUntil: NOW + 60000,
            permissionModels: [],
            balance: { remaining: 0, unlimited: false, unit: '积分', source: 'snapshot' },
            providerLabel: '小浣熊',
            shortId: 'acc-limited',
            blockedSource: 'zero'
        },
        {
            id: 'acc-fallback',
            provider: 'doubaowork',
            name: '回落号',
            enabled: true,
            needsRelogin: false,
            expiresAt: 0,
            limited: false,
            limitedReason: '',
            coolingUntil: 0,
            permissionModels: null,
            modelsKnown: false,
            balance: { remaining: null, unlimited: true, unit: '', source: 'gateway' },
            providerLabel: '豆包工作',
            shortId: 'acc-fallback'
        }
    ];
}

/**
 * 样例状态：渠道 / 账号 / 模型目录。
 *
 * @returns {object} registry state
 */
function sampleState() {
    return {
        gatewayOk: true,
        lastError: '',
        lastSyncAt: NOW,
        channels: sampleChannels(),
        accounts: sampleAccounts(),
        modelCatalog: {
            providers: [
                {
                    id: 'doubaowork',
                    label: '豆包工作',
                    custom: false,
                    counts: { total: 2, enabled: 1, disabled: 1 },
                    models: [
                        {
                            id: 'doubao-seed',
                            name: '豆包 Seed',
                            provider: 'doubaowork',
                            enabled: true,
                            kind: 'chat',
                            maxInputTokens: 256000,
                            maxOutputTokens: 32000,
                            supportsImages: true,
                            supportsToolCall: true,
                            supportsReasoning: true,
                            pricing: { priced: true, currency: 'cny', input: 1, output: 2 },
                            reasoningLevels: ['low', 'high']
                        },
                        {
                            id: 'doubao-old',
                            name: '',
                            provider: 'doubaowork',
                            enabled: false,
                            kind: 'chat',
                            maxInputTokens: 128000,
                            maxOutputTokens: 8000,
                            supportsImages: false,
                            supportsToolCall: false,
                            supportsReasoning: false,
                            pricing: null,
                            reasoningLevels: []
                        }
                    ]
                },
                {
                    id: 'custom-4d3e7712d39c',
                    label: 'WorkBuddy Hub',
                    custom: true,
                    counts: { total: 1, enabled: 1, disabled: 0 },
                    models: [
                        {
                            id: 'wb-model',
                            name: 'WB Model',
                            provider: 'custom-4d3e7712d39c',
                            enabled: true,
                            kind: 'chat',
                            maxInputTokens: 100000,
                            maxOutputTokens: 10000,
                            supportsImages: false,
                            supportsToolCall: true,
                            supportsReasoning: false,
                            pricing: { priced: false, currency: 'usd' },
                            reasoningLevels: ['medium']
                        }
                    ]
                }
            ]
        }
    };
}

/** 样例池组：一个正常成员 + 一个缺目录能力的成员 */
const SAMPLE_POOLS = [
    {
        id: 'a2a-pool-main',
        name: '主池',
        members: [
            {
                id: 'doubaowork-doubao-seed',
                provider: 'doubaowork',
                model: 'doubao-seed',
                included: true,
                accounts: ['doubaowork-account-b6753708'],
                gatewayOrder: 0,
                capabilities: {
                    maxInputTokens: 256000,
                    maxOutputTokens: 32000,
                    supportsImages: true,
                    supportsToolCall: true,
                    supportsReasoning: true,
                    enabled: true
                },
                catalogState: 'ok',
                maxTier: 3
            },
            {
                id: 'raccoon-glm-5',
                provider: 'raccoon',
                model: 'glm-5',
                included: true,
                accounts: ['acc-limited', ''],
                gatewayOrder: 1,
                capabilities: null,
                catalogState: 'missing',
                maxTier: 0
            }
        ]
    }
];

test('适配器元信息与能力位：id / kind / label / capabilities / enabled 函数', () => {
    const config = baseConfig();
    const adapter = createAgent2apiAdapter({ config, registry: fakeRegistry({ state: sampleState() }) });

    assert.equal(adapter.id, 'agent2api');
    assert.equal(adapter.kind, 'agent2api');
    assert.equal(adapter.label, 'Agent2API');
    assert.deepEqual(adapter.capabilities, {
        singleAccount: true,
        catalog: true,
        balance: true,
        checkin: true,
        groups: true,
        usage: true
    });
    assert.equal(adapter.enabled(), true);
    // enabled 是函数：读配置开关，缺省 true，显式 false 才停用
    config.routing.access.agent2api.enabled = false;
    assert.equal(adapter.enabled(), false);
    // 不实现 start / stop / sync：registry 自己有时钟，适配器不重复跑同步
    assert.equal(typeof adapter.start, 'undefined');
    assert.equal(typeof adapter.stop, 'undefined');
    assert.equal(typeof adapter.sync, 'undefined');
});

test('snapshot 渠道按 id 亲和与 label 桥接归族，并带出健康与同步时间', () => {
    const adapter = createAgent2apiAdapter({ config: baseConfig(), registry: fakeRegistry({ state: sampleState() }) });
    const snapshot = adapter.snapshot();

    assert.equal(snapshot.syncedAt, NOW);
    assert.deepEqual(snapshot.health, { ok: true, version: '', detail: '', checkedAt: NOW });

    const byId = new Map(snapshot.channels.map(channel => [channel.id, channel]));
    // 插件条目与主渠道 id 命名不同构，靠 label 去「· Magpie」桥接归族
    assert.equal(byId.get('doubaowork').familyKey, 'doubaowork');
    assert.equal(byId.get('doubao-work').familyKey, 'doubaowork');
    // 名称亲和兜底：<base>-plugin 归入 base
    assert.equal(byId.get('raccoon').familyKey, 'raccoon');
    assert.equal(byId.get('raccoon-plugin').familyKey, 'raccoon');
    // 后缀不在判族清单（-intl）时仍靠显示名桥接归族
    assert.equal(byId.get('acme').familyKey, 'acme');
    assert.equal(byId.get('acme-intl').familyKey, 'acme');
    // 独立渠道 familyKey 就是自己
    assert.equal(byId.get('custom-4d3e7712d39c').familyKey, 'custom-4d3e7712d39c');
});

test('snapshot 账号状态映射覆盖 disabled / relogin / expired / limited / active', () => {
    const adapter = createAgent2apiAdapter({ config: baseConfig(), registry: fakeRegistry({ state: sampleState() }) });
    const snapshot = adapter.snapshot();
    const byId = new Map(snapshot.accounts.map(account => [account.id, account]));

    assert.equal(byId.get('acc-disabled').status, 'disabled');
    assert.equal(byId.get('acc-relogin').status, 'relogin');
    assert.equal(byId.get('acc-expired').status, 'expired');
    assert.equal(byId.get('acc-limited').status, 'limited');
    assert.equal(byId.get('doubaowork-account-b6753708').status, 'active');
});

test('snapshot 账号字段映射：余额 / 能力 / 冷却 / 错误 / 旧字段名 / meta', () => {
    const adapter = createAgent2apiAdapter({
        config: baseConfig(),
        registry: fakeRegistry({
            state: sampleState(),
            overrides: {
                isAccountRoutable(account) {
                    return account?.id === 'doubaowork-account-b6753708';
                }
            }
        })
    });
    const snapshot = adapter.snapshot();
    const byId = new Map(snapshot.accounts.map(account => [account.id, account]));
    const account = byId.get('doubaowork-account-b6753708');

    assert.equal(account.channelId, 'doubaowork');
    assert.equal(account.routable, true);
    assert.deepEqual(account.capabilities, ['doubao-seed']);
    assert.deepEqual(account.balance, {
        remaining: 88.5,
        unlimited: false,
        unit: '积分',
        source: 'gateway'
    });
    assert.deepEqual(account.quotas, []);
    assert.equal(account.cooldownUntil, 0);
    assert.equal(account.coolingUntil, 0);
    assert.equal(account.expiresAt, 0);
    assert.equal(account.enabled, true);
    assert.equal(account.hasCredentials, true);
    assert.equal(account.needsRelogin, false);
    assert.equal(account.limited, false);
    assert.equal(account.lastError, '');
    assert.equal(account.meta.providerLabel, '豆包工作');
    assert.equal(account.meta.shortId, 'b6753708');
    assert.equal(account.meta.balanceThreshold, 10);
    assert.equal(account.meta.checkedInToday, true);

    const limited = byId.get('acc-limited');
    assert.equal(limited.limited, true);
    assert.equal(limited.lastError, 'balance');
    assert.equal(limited.coolingUntil, NOW + 60000);
    assert.equal(limited.meta.blockedSource, 'zero');
});

test('snapshot 账号 permissionModels 为空时回落渠道启用模型列表', () => {
    const adapter = createAgent2apiAdapter({ config: baseConfig(), registry: fakeRegistry({ state: sampleState() }) });
    const snapshot = adapter.snapshot();
    const byId = new Map(snapshot.accounts.map(account => [account.id, account]));

    // permissionModels=null → 用 doubaowork 目录里启用的模型（doubao-old 已停用，不能带）
    assert.deepEqual(byId.get('acc-fallback').capabilities, ['doubao-seed']);
    // permissionModels=[] → 同样回落
    assert.deepEqual(byId.get('acc-expired').capabilities, ['doubao-seed']);
});

test('snapshot 模型映射：能力位 / 启停 / 计价 / 推理等级 / custom 标记', () => {
    const adapter = createAgent2apiAdapter({ config: baseConfig(), registry: fakeRegistry({ state: sampleState() }) });
    const snapshot = adapter.snapshot();
    const key = row => `${row.channelId}\u0000${row.id}`;
    const byKey = new Map(snapshot.models.map(model => [key(model), model]));

    const seed = byKey.get('doubaowork\u0000doubao-seed');
    assert.equal(seed.name, '豆包 Seed');
    assert.equal(seed.enabled, true);
    assert.deepEqual(seed.capabilities, {
        maxInputTokens: 256000,
        maxOutputTokens: 32000,
        supportsImages: true,
        supportsToolCall: true,
        supportsReasoning: true
    });
    assert.deepEqual(seed.pricing, { priced: true, currency: 'cny', input: 1, output: 2 });
    assert.deepEqual(seed.reasoningLevels, ['low', 'high']);
    assert.equal(seed.meta.custom, false);

    const old = byKey.get('doubaowork\u0000doubao-old');
    assert.equal(old.name, 'doubao-old');
    assert.equal(old.enabled, false);
    assert.equal(old.capabilities.supportsImages, false);

    const custom = byKey.get('custom-4d3e7712d39c\u0000wb-model');
    assert.equal(custom.meta.custom, true);
    assert.deepEqual(custom.reasoningLevels, ['medium']);
});

test('snapshot 池组映射：provider 改 channelId，成员能力与顺序保留', () => {
    const adapter = createAgent2apiAdapter({
        config: baseConfig(),
        registry: fakeRegistry({ state: sampleState(), pools: SAMPLE_POOLS })
    });
    const snapshot = adapter.snapshot();

    assert.equal(snapshot.pools.length, 1);
    const pool = snapshot.pools[0];
    assert.equal(pool.id, 'a2a-pool-main');
    assert.equal(pool.name, '主池');
    assert.equal(pool.members.length, 2);
    assert.deepEqual(pool.members[0], {
        channelId: 'doubaowork',
        model: 'doubao-seed',
        accounts: ['doubaowork-account-b6753708'],
        capabilities: {
            maxInputTokens: 256000,
            maxOutputTokens: 32000,
            supportsImages: true,
            supportsToolCall: true,
            supportsReasoning: true,
            enabled: true
        },
        maxTier: 3,
        gatewayOrder: 0
    });
    // 空账号 id 被清掉，能力缺失保持 null（由契约归一补零）
    assert.deepEqual(pool.members[1].accounts, ['acc-limited']);
    assert.equal(pool.members[1].capabilities, null);
    assert.equal(pool.members[1].gatewayOrder, 1);
});

test('resolveTarget 成功返回网关地址与单号组对外模型 id', t => {
    process.env[TEST_KEY_ENV] = 'test-gateway-key';
    t.after(() => {
        delete process.env[TEST_KEY_ENV];
    });

    const calls = [];
    const registry = fakeRegistry({ state: sampleState(), calls });
    const adapter = createAgent2apiAdapter({ config: baseConfig(), registry });
    const target = adapter.resolveTarget({
        channelId: 'doubaowork',
        model: 'doubao-seed',
        accountId: 'doubaowork-account-b6753708'
    });

    assert.deepEqual(target, {
        ok: true,
        baseUrl: 'http://127.0.0.1:18795',
        apiKey: 'test-gateway-key',
        outboundModel: 'acct-doubaowork-doubao-seed-b6753708'
    });
    const groupCall = calls.find(call => call.method === 'hasAcctGroup');
    assert.deepEqual(groupCall.args, ['doubaowork', 'doubao-seed', 'doubaowork-account-b6753708']);
});

test('resolveTarget 单号组未就绪时拒绝：组不存在 / 模型为空', () => {
    const notReadyCalls = [];
    const notReady = createAgent2apiAdapter({
        config: baseConfig(),
        registry: fakeRegistry({
            state: sampleState(),
            calls: notReadyCalls,
            overrides: { hasAcctGroup: () => false }
        })
    });
    const first = notReady.resolveTarget({
        channelId: 'doubaowork',
        model: 'doubao-seed',
        accountId: 'doubaowork-account-b6753708'
    });
    assert.deepEqual(first, { ok: false, reason: '单号组未就绪' });
    assert.equal(notReadyCalls.filter(call => call.method === 'hasAcctGroup').length, 1);

    // 模型为空时 externalModelId 推导不出组 id，直接拒绝且不再问 registry
    const emptyCalls = [];
    const empty = createAgent2apiAdapter({
        config: baseConfig(),
        registry: fakeRegistry({ state: sampleState(), calls: emptyCalls })
    });
    const second = empty.resolveTarget({ channelId: 'doubaowork', model: '', accountId: 'acc-1' });
    assert.deepEqual(second, { ok: false, reason: '单号组未就绪' });
    assert.equal(emptyCalls.filter(call => call.method === 'hasAcctGroup').length, 0);
});

test('转调方法按契约签名分派到 registry', () => {
    const calls = [];
    const registry = fakeRegistry({
        state: sampleState(),
        calls,
        overrides: {
            hasAcctGroup: (channelId, model, accountId) => model === 'doubao-seed' && accountId === 'acc-1',
            isAccountModelBlocked: (accountId, model) => accountId === 'acc-1' && model === 'doubao-seed',
            isModelEnabled: (channelId, model) => model !== 'doubao-old',
            entryPricing: (channelId, model) => ({ input: 1, output: 2, channelId, model }),
            catalogPricing: () => ({ currency: 'cny', fxRate: 7.1 }),
            isAccountRoutable: account => account?.id === 'acc-1'
        }
    });
    const adapter = createAgent2apiAdapter({ config: baseConfig(), registry });

    assert.equal(adapter.isTargetReady('doubaowork', 'doubao-seed', 'acc-1'), true);
    assert.deepEqual(calls.at(-1), {
        method: 'hasAcctGroup',
        args: ['doubaowork', 'doubao-seed', 'acc-1']
    });

    // 契约签名是 (channelId, accountId, model)，registry 只认 (accountId, model)
    assert.equal(adapter.isAccountModelBlocked('doubaowork', 'acc-1', 'doubao-seed'), true);
    assert.deepEqual(calls.at(-1), {
        method: 'isAccountModelBlocked',
        args: ['acc-1', 'doubao-seed']
    });

    assert.equal(adapter.isModelEnabled('doubaowork', 'doubao-seed'), true);
    assert.deepEqual(calls.at(-1), {
        method: 'isModelEnabled',
        args: ['doubaowork', 'doubao-seed']
    });

    assert.deepEqual(adapter.entryPricing('doubaowork', 'doubao-seed'), {
        input: 1,
        output: 2,
        channelId: 'doubaowork',
        model: 'doubao-seed'
    });
    assert.deepEqual(calls.at(-1), {
        method: 'entryPricing',
        args: ['doubaowork', 'doubao-seed']
    });

    assert.deepEqual(adapter.catalogPricing(), { currency: 'cny', fxRate: 7.1 });
    assert.deepEqual(calls.at(-1), { method: 'catalogPricing' });

    assert.equal(adapter.isAccountRoutable({ id: 'acc-1' }), true);
    assert.equal(calls.at(-1).method, 'isAccountRoutable');
    assert.deepEqual(calls.at(-1).args, [{ id: 'acc-1' }]);
});
