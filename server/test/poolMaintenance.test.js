import test from 'node:test';
import assert from 'node:assert/strict';
import {
    customModelEntriesOf,
    customModelPrunePayload,
    customModelReasoningPayload,
    customModelReasoningUpdates,
    hasFullSpecs,
    isAccountPersistent,
    isDeadCatalogState,
    isTooExpensive,
    memberCatalogState,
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
 *   - 失效归类清理只删「渠道|模型」指向目录里不存在的条目，通配条要所有渠道都没有才删；
 *   - 池成员目录状态：ok / disabled（已停用）/ missing（查无），查无与已停用都算死成员。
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

test('池成员比较不区分大小写：大小写变体不算「不在池」/「池外」', () => {
    // 目录写大写、池组写小写（网关目录出现过大小写变体）：不能重复加、不能误禁池内模型
    const providers = [providerOf('a', [modelOf('GLM-5.3-Flash')])];
    const pools = [{ id: 'p1', members: [{ provider: 'a', model: 'glm-5.3-flash' }] }];
    const accounts = [accountOf('a')];
    assert.deepEqual(
        pickAutoAddCandidates({ providers, pools, accounts, max: 5, maxPricePerM: 10, now: NOW }),
        [],
        '已在池里（仅大小写不同）不能再自动加'
    );
    // 缺规格模型在池里（大小写不同）：removeFromPool 必须为 true（先移出再禁），
    // 否则会直接禁用池内模型、让单号组悬空
    const junk = pickJunkModels({
        models: [managedOf('a', 'GLM-5.3-Flash', { maxInput: null, maxOutput: null, reasoning: false })],
        pools,
        maxPricePerM: 10
    });
    assert.deepEqual(junk, [
        { provider: 'a', id: 'GLM-5.3-Flash', removeFromPool: true, reason: '缺规格且无思考能力' }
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

test('推理等级：渠道指定最高档优先（trae → extra_high），模型没声明就回落全局表', () => {
    const LEVELS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    const models = [
        // trae：声明的是表外补档，extra_high 排在 max 之后
        { provider: 'trae', id: 'glm-5.3-flash-max', reasoningLevels: ['light', 'high', 'extra_high'] },
        // 只有 light / high：不能把低档 light 当最高
        { provider: 'trae', id: 'doubao-seed-2.1-pro', reasoningLevels: ['light', 'high'] }
    ];
    const mappings = [
        { provider: 'trae', alias: 'glm', target: 'glm-5.3-flash-max', enabled: true, reasoning: 'high' },
        { provider: 'trae', alias: 'doubao', target: 'doubao-seed-2.1-pro', enabled: true, reasoning: 'light' }
    ];
    assert.deepEqual(pickReasoningUpdates({ models, mappings, levels: LEVELS }), [
        { provider: 'trae', alias: 'glm', target: 'glm-5.3-flash-max', reasoning: 'extra_high' },
        { provider: 'trae', alias: 'doubao', target: 'doubao-seed-2.1-pro', reasoning: 'high' }
    ]);
});

test('自定义渠道等级：渠道指定档同样生效', () => {
    const providers = [
        customProviderOf('trae', [
            customModelOf('m-trea', { reasoningLevels: ['light', 'high', 'extra_high'] })
        ])
    ];
    const updates = customModelReasoningUpdates({ providers, levels: GLOBAL_LEVELS });
    assert.deepEqual(updates, [
        { provider: 'trae', id: 'm-trea', reasoning: 'extra_high' }
    ]);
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

test('失效归类：渠道不在本目录里时保留（可能是别的接入的渠道，不误删）', () => {
    // pruneStaleAliases 只拿到 Agent2API 的目录；归类映射按裸渠道 id 跨接入共享
    // （workbuddy 的 wbhub 不在这里的目录里）。光凭本目录判「渠道已消失」会把别家接入的
    // 合法配置当垃圾删掉（每 30 分钟一轮、落库不可逆），所以渠道不在目录里一律保留，
    // 页面「失效映射」区可见、可手工清。
    const providers = [providerOf('a', [{ id: 'm1' }])];
    const aliases = { 'a|m1': 'm1', 'custom-x|m9': 'm9' };
    const result = pruneStaleAliases({ aliases, providers });
    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.aliases, aliases);
});

test('失效归类：拿到全量目录（含其它接入）后，渠道确已消失才删精确条', () => {
    // 调用方把全量目录一并传进来时守旧口径：渠道在名单里、模型不在 → 删；
    // 同名渠道（agent2api 的 zcode / zcode2api 的 zcode）取并集，不互相覆盖。
    const providers = [providerOf('a', [{ id: 'm1' }]), providerOf('zcode', [{ id: 'glm-a' }])];
    const extraProviders = [providerOf('zcode', [{ id: 'glm-b' }]), providerOf('wbhub', [{ id: 'm9' }])];
    const aliases = {
        'a|m1': 'm1',
        'a|gone-model': 'gone',
        'zcode|glm-b': 'glm-b',
        'wbhub|m9': 'm9',
        'wbhub|gone-model': 'gone'
    };
    const result = pruneStaleAliases({ aliases, providers, extraProviders });
    assert.deepEqual(result.removed.sort(), ['a|gone-model', 'wbhub|gone-model']);
    assert.deepEqual(result.aliases, {
        'a|m1': 'm1',
        'zcode|glm-b': 'glm-b',
        'wbhub|m9': 'm9'
    });
});

/* ═══ 自定义渠道的模型启停清理（纯函数）═══ */

/** GET /api/custom-providers 里的一条原始模型记录（enrich 后形状） */
function customModelOf(id, extra = {}) {
    return {
        id,
        enabled: true,
        reasoning: '',
        ...extra
    };
}

/** GET /api/custom-providers 里的一条提供商记录 */
function customProviderOf(id, models, extra = {}) {
    return { id, name: id, enabled: true, models, mappings: [], ...extra };
}

test('自定义渠道折算：能力取 effectiveCapabilities、价格取 pricing.base，形状与 manage 清单对齐', () => {
    const provider = customProviderOf('custom-x', [
        customModelOf('glm-5.4', {
            effectiveCapabilities: { maxInputTokens: 1000000, maxOutputTokens: 131072, supportsReasoning: true, supportsImages: true },
            pricing: { base: { input: 1.4, output: 4.4, currency: 'usd' }, effective: { input: 9, output: 29 } }
        }),
        // 缺规格（未声明能力）的启用模型
        customModelOf('broken', { effectiveCapabilities: { maxInputTokens: null, maxOutputTokens: null } }),
        // 已停用：折算时保留 enabled=false，通用挑选规则会跳过它
        customModelOf('off', { enabled: false, effectiveCapabilities: { maxInputTokens: null, maxOutputTokens: null } })
    ]);
    const entries = customModelEntriesOf(provider);
    assert.deepEqual(entries, [
        {
            provider: 'custom-x',
            id: 'glm-5.4',
            enabled: true,
            capabilities: { maxInputTokens: 1000000, maxOutputTokens: 131072, supportsReasoning: true },
            pricing: { base: { input: 1.4, output: 4.4 } }
        },
        {
            provider: 'custom-x',
            id: 'broken',
            enabled: true,
            capabilities: { maxInputTokens: null, maxOutputTokens: null, supportsReasoning: false },
            pricing: { base: null }
        },
        {
            provider: 'custom-x',
            id: 'off',
            enabled: false,
            capabilities: { maxInputTokens: null, maxOutputTokens: null, supportsReasoning: false },
            pricing: { base: null }
        }
    ]);
    // 折出的条目能直接喂给通用挑选规则：broken 缺规格被挑出，已停用的 off 跳过
    const junk = pickJunkModels({ models: entries, pools: [], maxPricePerM: 10 });
    assert.deepEqual(junk, [{ provider: 'custom-x', id: 'broken', removeFromPool: false, reason: '缺规格且无思考能力' }]);
});

test('自定义渠道回写体：只落网关认的键，protocol / capabilities 原样带回，命中的翻 false', () => {
    const provider = customProviderOf('custom-x', [
        customModelOf('m-responses', { protocol: 'responses', reasoning: 'high' }),
        customModelOf('m-caps', { capabilities: { maxInputTokens: 128000 } }),
        customModelOf('m-plain'),
        customModelOf('m-off', { enabled: false })
    ], { mappings: [{ alias: 'alias-a', target: 'm-plain', enabled: true, reasoning: 'low' }] });
    const payload = customModelPrunePayload(provider, ['M-PLAIN', 'm-off'], { max: 50 });
    assert.deepEqual(payload.disabled.sort(), ['m-off', 'm-plain']);
    assert.deepEqual(payload.models, [
        { id: 'm-responses', enabled: true, reasoning: 'high', protocol: 'responses' },
        { id: 'm-caps', enabled: true, reasoning: '', capabilities: { maxInputTokens: 128000 } },
        { id: 'm-plain', enabled: false, reasoning: '' },
        { id: 'm-off', enabled: false, reasoning: '' }
    ], '命中项翻 false，其余原样；protocol / capabilities 只在原文有才带回');
    assert.deepEqual(payload.mappings, [
        { alias: 'alias-a', target: 'm-plain', enabled: true, reasoning: 'low' }
    ], 'mappings 整表带回');
});

test('自定义渠道回写体：protocol 带回由「原样保存」断言保证，非字符串值按缺省丢弃', () => {
    // 防漏的实现方式是「原文有就抄回 payload」（上面的断言已固化），
    // 不存在「抄漏还能继续写」的路径。这里固化另一个契约：非字符串 protocol
    // 是网关侧的坏值，折算时按缺省丢弃（不落键），不做二次校验。
    const broken = customProviderOf('custom-x', [
        customModelOf('m1', { protocol: 123 })
    ]);
    const payload = customModelPrunePayload(broken, ['m1']);
    assert.equal(payload.models[0].protocol, undefined, '非字符串 protocol 不落键');
    assert.equal(payload.disabled.length, 1);
});

test('自定义渠道回写体：要禁的 id 不在当前清单（快照过期）→ 抛错拒绝写', () => {
    const provider = customProviderOf('custom-x', [customModelOf('m1')]);
    assert.throws(() => customModelPrunePayload(provider, ['m-gone']), /不在当前清单/);
});

test('自定义渠道回写体：超出每轮上限 → 抛错由调用方分批', () => {
    const provider = customProviderOf('custom-x', [
        customModelOf('m1', { capabilities: {} }),
        customModelOf('m2'),
        customModelOf('m3')
    ]);
    // 三个模型都缺规格（无 effectiveCapabilities 时折出全 null）→ 都该禁
    assert.throws(() => customModelPrunePayload(provider, ['m1', 'm2', 'm3'], { max: 2 }), /超出上限/);
});

test('自定义渠道回写体：缺提供商 id → 抛错拒绝写', () => {
    assert.throws(() => customModelPrunePayload(customProviderOf('', [customModelOf('m1')]), ['m1']), /缺少 id/);
});

/* ═══ 自定义渠道的映射等级（纯函数）═══ */

const GLOBAL_LEVELS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

test('自定义渠道等级：按全局表名次取最高档，模型数组顺序不可靠', () => {
    const providers = [
        customProviderOf('custom-x', [
            // 数组最后一档是 off，真正的最高档是 max
            customModelOf('m-odd-order', { reasoningLevels: ['high', 'low', 'max', 'off'] }),
            customModelOf('m-xhigh', { reasoningLevels: ['none', 'low', 'medium', 'high', 'xhigh'] }),
            // 表外自定义值不参与，取表内最高的 high
            customModelOf('m-outside', { reasoningLevels: ['high', 'ultra'] }),
            // 没登记等级 → 不设置
            customModelOf('m-none', { reasoningLevels: [] }),
            // 已停用 → 不处理
            customModelOf('m-off', { enabled: false, reasoningLevels: ['low', 'max'] }),
            // 已经是最高档 → 不重复写
            customModelOf('m-done', { reasoningLevels: ['low', 'max'], reasoning: 'max' })
        ])
    ];
    const updates = customModelReasoningUpdates({ providers, levels: GLOBAL_LEVELS });
    assert.deepEqual(updates, [
        { provider: 'custom-x', id: 'm-odd-order', reasoning: 'max' },
        { provider: 'custom-x', id: 'm-xhigh', reasoning: 'xhigh' },
        { provider: 'custom-x', id: 'm-outside', reasoning: 'high' }
    ]);
});

test('自定义渠道等级：写回体只改 reasoning，开关 / protocol / capabilities / mappings 原样带回', () => {
    const provider = customProviderOf('custom-x', [
        customModelOf('m1', { protocol: 'responses', capabilities: { maxInputTokens: 128000 }, reasoningLevels: ['low', 'max'] }),
        customModelOf('m2', { enabled: false, reasoning: 'low' })
    ], { mappings: [{ alias: 'a', target: 'm2', enabled: true, reasoning: 'high' }] });
    const payload = customModelReasoningPayload(provider, [{ id: 'm1', reasoning: 'max' }]);
    assert.deepEqual(payload.models, [
        { id: 'm1', enabled: true, reasoning: 'max', protocol: 'responses', capabilities: { maxInputTokens: 128000 } },
        { id: 'm2', enabled: false, reasoning: 'low' }
    ]);
    assert.deepEqual(payload.mappings, [{ alias: 'a', target: 'm2', enabled: true, reasoning: 'high' }]);
    assert.deepEqual(payload.reasoningUpdated, [{ id: 'm1', reasoning: 'max' }]);
    assert.deepEqual(payload.disabled, [], '等级写回不碰开关');
});

test('自定义渠道等级：要改的 id 不在当前清单 → 抛错拒绝写', () => {
    const provider = customProviderOf('custom-x', [customModelOf('m1', { reasoningLevels: ['low', 'max'] })]);
    assert.throws(() => customModelReasoningPayload(provider, [{ id: 'm-gone', reasoning: 'max' }]), /不在当前清单/);
});

test('池成员目录状态：目录里有且启用 → ok，目录里有但停用 → disabled', () => {
    const providers = [
        { id: 'codar', models: [{ id: 'kimi-k3.1-pro', enabled: true }, { id: 'claude-haiku-5-5', enabled: false }] }
    ];
    assert.equal(memberCatalogState('codar', 'kimi-k3.1-pro', providers), 'ok');
    assert.equal(memberCatalogState('codar', 'claude-haiku-5-5', providers), 'disabled');
});

test('池成员目录状态：渠道不在目录 / 模型不在该渠道清单 / 渠道没有模型清单 → missing', () => {
    const providers = [{ id: 'codar', models: [{ id: 'kimi-k3.1-pro', enabled: true }] }, { id: 'empty', models: null }];
    assert.equal(memberCatalogState('trae', 'kimi-k3.1-pro', providers), 'missing');
    assert.equal(memberCatalogState('codar', 'glm-5.3-flash', providers), 'missing');
    assert.equal(memberCatalogState('empty', 'glm-5.3-flash', providers), 'missing');
});

test('池成员目录状态：目录为空 → unknown（数据不足不判死，防止误摘池成员）', () => {
    assert.equal(memberCatalogState('codar', 'kimi-k3.1-pro', []), 'unknown');
    assert.equal(memberCatalogState('codar', 'kimi-k3.1-pro'), 'unknown');
});

test('池成员目录状态：模型 id 大小写不敏感（与 poolKey / isSamePoolMember 同一口径）', () => {
    // 网关目录写 GLM-5.3-Flash、池组写 glm-5.3-flash 是同一模型（网关出现过大小写变体）。
    // 原来按全等比会判「查无」，连续两轮目录就把活成员当死成员自动摘出池、连带删单号组；
    // 现在与 add / remove / auto-add 的池成员比较统一按小写比，不再误摘。
    const providers = [{ id: 'codar', models: [{ id: 'kimi-k3.1-pro', enabled: true }] }];
    assert.equal(memberCatalogState('codar', 'Kimi-K3.1-Pro', providers), 'ok');
    assert.equal(memberCatalogState('CODAR', 'kimi-k3.1-pro', providers), 'ok');
    // 真不存在的模型仍然是 missing
    assert.equal(memberCatalogState('codar', 'glm-5.3-flash', providers), 'missing');
});

test('死成员判定：查无与已停用都算死，正常与目录未就绪不算', () => {
    assert.equal(isDeadCatalogState('missing'), true);
    assert.equal(isDeadCatalogState('disabled'), true);
    assert.equal(isDeadCatalogState('ok'), false);
    assert.equal(isDeadCatalogState('unknown'), false);
});
