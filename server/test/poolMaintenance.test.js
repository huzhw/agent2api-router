import test from 'node:test';
import assert from 'node:assert/strict';
import {
    hasFullSpecs,
    isAccountPersistent,
    isTooExpensive,
    pickAutoAddCandidates,
    pickJunkModels,
    pickReasoningUpdates,
    pruneStaleAliases
} from '../src/poolMaintenance.js';

/**
 * 池自动维护纯逻辑：
 *   - 自动加模型只认「启用、非图片、渠道有持久可用账号、不在池里、规格齐全、价格不超上限」；
 *   - 杂模型清理：启用、不在池、规格缺一项或价格超上限的才禁用；
 *   - 推理等级：启用中的映射设成该模型登记的最高档，没登记等级的不设置；
 *   - 失效归类清理只删「渠道|模型」指向目录里不存在的条目，通配条要所有渠道都没有才删。
 */

const NOW = 1796200000000;

function providerOf(id, models) {
    return { id, models };
}

function accountOf(provider, extra = {}) {
    return { provider, enabled: true, hasCredentials: true, needsRelogin: false, expiresAt: 0, ...extra };
}

/** 带完整规格、思考能力与价格的目录模型 */
function modelOf(id, extra = {}) {
    return {
        id,
        enabled: true,
        kind: 'chat',
        maxInputTokens: 1000000,
        maxOutputTokens: 300000,
        supportsReasoning: true,
        pricing: { input: 1, output: 4 },
        ...extra
    };
}

/** 网关管理清单里的模型（capabilities 嵌套） */
function managedOf(provider, id, { enabled = true, maxInput = 1000000, maxOutput = 300000, reasoning = true, input = 1, output = 4 } = {}) {
    return {
        provider,
        id,
        enabled,
        capabilities: { maxInputTokens: maxInput, maxOutputTokens: maxOutput, supportsReasoning: reasoning },
        pricing: { base: { input, output } }
    };
}

test('价格与规格判定：未定价不算贵，0 上限不设限，缺一项规格就不齐全', () => {
    assert.equal(isTooExpensive({ input: 8, output: 28 }, 10), true, '输出 28 超 10');
    assert.equal(isTooExpensive({ input: 2, output: 7 }, 10), false);
    assert.equal(isTooExpensive({ input: 0, output: 0 }, 10), false);
    assert.equal(isTooExpensive(null, 10), false, '未定价不按贵处理');
    assert.equal(isTooExpensive({ input: 99, output: 99 }, 0), false, '0 = 不设上限');
    assert.equal(hasFullSpecs(1000000, 300000), true);
    assert.equal(hasFullSpecs(1000000, 0), false);
    assert.equal(hasFullSpecs(null, null), false);
});

test('自动加模型：只挑启用、非图片、有持久账号、不在池、规格齐全、价格不贵的', () => {
    const providers = [
        providerOf('a', [
            modelOf('glm-5.4'),
            modelOf('deepseek-v4.1-flash', { enabled: false }),
            modelOf('kimi-k3.1-pro', { kind: 'image' }),
            modelOf('claude-haiku-5-5'),
            modelOf('glm-5.3', { maxOutputTokens: 0 }),
            modelOf('glm-5.3-flashx', { pricing: { input: 8, output: 28 } })
        ]),
        providerOf('b', [modelOf('qianfan-ernie-5.5-flash-preview-psig')])
    ];
    const pools = [{ id: 'p1', members: [{ provider: 'a', model: 'claude-haiku-5-5' }] }];
    const accounts = [
        accountOf('a'),
        accountOf('b', { needsRelogin: true })
    ];
    const picked = pickAutoAddCandidates({ providers, pools, accounts, max: 5, maxPricePerM: 10, now: NOW });
    assert.deepEqual(picked, [{ provider: 'a', model: 'glm-5.4' }],
        'glm-5.4 可加；deepseek 停用、kimi 图片、claude 已在池、glm-5.3 缺输出规格、flashx 太贵；b 的号要重登');
});

test('自动加模型：账号口径——临时冷却可用，停用 / 过期 / 缺凭证不可用', () => {
    assert.equal(isAccountPersistent(accountOf('a', { coolingUntil: NOW + 60000 }), NOW), true, '临时冷却不算失效');
    assert.equal(isAccountPersistent(accountOf('a', { enabled: false }), NOW), false);
    assert.equal(isAccountPersistent(accountOf('a', { hasCredentials: false }), NOW), false);
    assert.equal(isAccountPersistent(accountOf('a', { expiresAt: NOW - 1000 }), NOW), false);
    assert.equal(isAccountPersistent(accountOf('a', { expiresAt: NOW + 1000 }), NOW), true);
});

test('自动加模型：每轮上限生效，0 = 不加', () => {
    const providers = [providerOf('a', [
        modelOf('glm-5.4'),
        modelOf('deepseek-v4.1-flash'),
        modelOf('kimi-k3.1-pro')
    ])];
    const accounts = [accountOf('a')];
    assert.equal(pickAutoAddCandidates({ providers, pools: [], accounts, max: 2, maxPricePerM: 10, now: NOW }).length, 2);
    assert.equal(pickAutoAddCandidates({ providers, pools: [], accounts, max: 0, maxPricePerM: 10, now: NOW }).length, 0);
});

test('自动加模型：人工排除名单里的不进池（混元）', () => {
    const providers = [providerOf('a', [modelOf('hy4'), modelOf('hy4-flash'), modelOf('glm-5.4')])];
    const picked = pickAutoAddCandidates({
        providers,
        pools: [],
        accounts: [accountOf('a')],
        max: 5,
        maxPricePerM: 10,
        exclude: ['hy4', 'hy4-flash']
    });
    assert.deepEqual(picked, [{ provider: 'a', model: 'glm-5.4' }]);
});

test('杂模型清理：缺规格 / 无思考能力的不分池内外先移出再禁，太贵的只禁池外', () => {
    const models = [
        // 规格全缺 → 禁
        managedOf('kuku', 'gateway-glm-5.4', { maxInput: null, maxOutput: null, reasoning: false }),
        // 输出规格缺 → 禁
        managedOf('cline-free', 'nemotron-3.5', { maxInput: 128000, maxOutput: 0, input: 0.3, output: 0.65 }),
        // 太贵 → 禁
        managedOf('lobsterai', 'glm-5.3', { maxOutput: 131072, input: 8, output: 28 }),
        // 规格齐全、支持思考、价格正常 → 留
        managedOf('codar', 'hy4', { maxInput: 1048576, maxOutput: 65536, input: 0.834, output: 2.501 }),
        // 在池里但缺规格 → 先移出池再禁
        managedOf('kuku', 'gateway-glm-5.3-flash', { maxInput: 0, maxOutput: 0 }),
        // 在池里且贵 → 池内不动（系统里的不能动）
        managedOf('codar', 'kimi-k3.1-pro', { maxOutput: 300000, input: 13, output: 68 }),
        // 规格齐全但没思考能力 → 在池里也移出并禁
        managedOf('kuku', 'glm-5.3', { reasoning: false }),
        // 已禁用 → 不重复处理
        managedOf('kuku', 'qianfan-ernie', { enabled: false, maxInput: null, maxOutput: null })
    ];
    const pools = [{ id: 'p1', members: [
        { provider: 'kuku', model: 'gateway-glm-5.3-flash' },
        { provider: 'codar', model: 'kimi-k3.1-pro' },
        { provider: 'kuku', model: 'glm-5.3' }
    ] }];
    const junk = pickJunkModels({ models, pools, maxPricePerM: 10 });
    assert.deepEqual(junk, [
        { provider: 'kuku', id: 'gateway-glm-5.4', removeFromPool: false, reason: '缺规格且无思考能力' },
        { provider: 'cline-free', id: 'nemotron-3.5', removeFromPool: false, reason: '缺规格' },
        { provider: 'lobsterai', id: 'glm-5.3', removeFromPool: false, reason: '价格超上限' },
        { provider: 'kuku', id: 'gateway-glm-5.3-flash', removeFromPool: true, reason: '缺规格' },
        { provider: 'kuku', id: 'glm-5.3', removeFromPool: true, reason: '无思考能力' }
    ]);
});

test('杂模型清理：保留名单只挡「太贵」，缺规格 / 无思考能力的挡不住', () => {
    const models = [
        // 缺规格 + 在保留名单里 → 照禁
        managedOf('kuku', 'gateway-glm-5.4', { maxInput: null, maxOutput: null, reasoning: false }),
        // 贵 + 在保留名单里 → 豁免
        managedOf('lobsterai', 'glm-5.3', { input: 8, output: 28 })
    ];
    const junk = pickJunkModels({ models, pools: [], maxPricePerM: 10, keep: ['glm-5-4', 'glm-5-3'] });
    assert.deepEqual(junk, [
        { provider: 'kuku', id: 'gateway-glm-5.4', removeFromPool: false, reason: '缺规格且无思考能力' }
    ]);
});

test('推理等级：启用中的映射设成该模型登记的最高档，没登记等级的不设置', () => {
    const LEVELS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    const models = [
        { provider: 'a', id: 'glm-5.4', reasoningLevels: ['low', 'high', 'max'] },
        { provider: 'a', id: 'deepseek-v4.1-flash', reasoningLevels: [] },
        { provider: 'a', id: 'kimi-k3.1-pro', reasoningLevels: ['none', 'low', 'high'] },
        // 模型自己的数组顺序不可靠：最后一档是 off，真正的最高档是 max
        { provider: 'a', id: 'deepseek-flash', reasoningLevels: ['high', 'low', 'max', 'off'] }
    ];
    const mappings = [
        { provider: 'a', alias: 'glm-5.4', target: 'glm-5.4', enabled: true, reasoning: 'high' },
        { provider: 'a', alias: 'glm-5.4', target: 'glm-5.4', enabled: false, reasoning: null },
        { provider: 'a', alias: 'deepseek-v4.1-flash', target: 'deepseek-v4.1-flash', enabled: true, reasoning: null },
        { provider: 'a', alias: 'kimi-k3.1-pro', target: 'kimi-k3.1-pro', enabled: true, reasoning: 'high' },
        { provider: 'a', alias: 'kimi-k3.1-pro', target: 'kimi-k3.1-pro', enabled: true, reasoning: 'max' },
        { provider: 'a', alias: 'deepseek-flash', target: 'deepseek-flash', enabled: true, reasoning: null }
    ];
    const updates = pickReasoningUpdates({ models, mappings, levels: LEVELS });
    assert.deepEqual(updates, [
        { provider: 'a', alias: 'glm-5.4', target: 'glm-5.4', reasoning: 'max' },
        { provider: 'a', alias: 'kimi-k3.1-pro', target: 'kimi-k3.1-pro', reasoning: 'high' },
        { provider: 'a', alias: 'deepseek-flash', target: 'deepseek-flash', reasoning: 'max' }
    ], 'glm-5.4 从 high 升到 max；kimi 的 max 是自定义值，回到它登记的最高档 high；deepseek-flash 按全局表取 max（不是数组最后的 off）；disabled 映射跳过；没登记等级的 deepseek-v4.1-flash 跳过');
});

test('失效归类：删掉指向已消失模型的精确条，通配条所有渠道都没有才删', () => {
    const providers = [
        providerOf('a', [{ id: 'glm-5.4' }]),
        providerOf('b', [{ id: 'glm-5.4' }])
    ];
    const aliases = {
        'a|glm-5.4': 'glm-54',
        'a|gone-model': 'gone',
        'b|glm-5.4': 'glm-54',
        '*|glm-5.4': 'glm-54',
        '*|gone-model': 'gone'
    };
    const result = pruneStaleAliases({ aliases, providers });
    assert.deepEqual(result.removed.sort(), ['*|gone-model', 'a|gone-model']);
    assert.deepEqual(result.aliases, {
        'a|glm-5.4': 'glm-54',
        'b|glm-5.4': 'glm-54',
        '*|glm-5.4': 'glm-54'
    });
});

test('失效归类：模型 id 按归一化口径比对（点 / 下划线 → 横线，provider 小写）', () => {
    const providers = [providerOf('CodeArts', [{ id: 'DeepSeek.V4_1-Flash' }])];
    const aliases = { 'codearts|deepseek-v4-1-flash': 'deepseek-v4-1' };
    const result = pruneStaleAliases({ aliases, providers });
    assert.deepEqual(result.removed, [], '同一模型归一后应命中，不能误删');
});

test('失效归类：目录为空时一条不动', () => {
    const aliases = { 'a|m1': 'm1', '*|m2': 'm2' };
    const result = pruneStaleAliases({ aliases, providers: [] });
    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.aliases, aliases);
});

test('失效归类：渠道不在目录里时仍会删该渠道的精确条（由调用方的完整性闸门把关）', () => {
    // pruneStaleAliases 是纯函数：它只认传入的目录。渠道缺失 → 精确条删。
    // 防误删的责任在 registry：目录不完整时整轮不调它（modelCatalogComplete=false）。
    // 这条测试固化这个契约，防止有人把闸门挪走后又忘了。
    const providers = [providerOf('a', [{ id: 'm1' }])];
    const aliases = { 'a|m1': 'm1', 'custom-x|m9': 'm9' };
    const result = pruneStaleAliases({ aliases, providers });
    assert.deepEqual(result.removed, ['custom-x|m9']);
});
