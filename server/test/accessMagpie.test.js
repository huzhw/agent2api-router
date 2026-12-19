import test from 'node:test';
import assert from 'node:assert/strict';
import { createMagpieAdapter } from '../src/access/magpie/index.js';
import { classifyFailure } from '../src/failurePolicy.js';

/**
 * Magpie 接入适配器测试：假 fetch + 假 providers.json / plugin-providers.json，不打 18794。
 *
 * 覆盖：账号 / 模型 / 池组快照、Magpie 上限拦截（accountCaps）、余额与到期映射、
 * 代理归一（不泄露 user:pass）、X-Magpie-Account 出站头、模型启用名单、Magpie 失败规则。
 */

function jsonResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return body;
        }
    };
}

const FUTURE = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();

const PROVIDERS_FILE = JSON.stringify({
    providers: [
        {
            id: 'raccoon',
            name: '',
            accountCaps: { 'raccoon-pu-aaa': 93, 'raccoon-pu-bbb': 93 },
            accountWindowCaps: { 'raccoon-pu-aaa': { 'daily pool': 90 } },
            accountProxies: { 'raccoon-pu-aaa': 'http://user:pass@10.0.0.2:7890' },
            models: ['sn-glm-5-3-flash']
        }
    ]
});

const PLUGIN_PROVIDERS_FILE = JSON.stringify({
    '0': {
        id: 'raccoon',
        name: '商汤小浣熊',
        models: [
            {
                id: 'sn-glm-5-3-flash',
                name: 'GLM-5.3-Flash',
                context: 1000000,
                output: 100000,
                reasoning: true,
                image: true,
                variants: ['minimal', 'low', 'medium', 'high', 'max']
            },
            {
                id: 'sn-deepseek-v4-1-flash-1017',
                name: 'DeepSeek-V4.1-Flash-1017',
                context: 1000000,
                output: 100000,
                reasoning: true,
                image: true,
                variants: ['off', 'minimal', 'low', 'medium', 'high', 'max']
            },
            {
                id: 'sn-qwen4-max',
                name: 'Qwen4-Max',
                context: 1000000,
                output: 100000,
                reasoning: true,
                image: false,
                variants: ['low', 'high']
            }
        ]
    }
});

const ACCOUNTS_FILE = {
    data: [
        {
            provider: 'raccoon',
            providerName: '商汤小浣熊',
            id: 'acc-a',
            pin: 'raccoon/acc-a',
            kind: 'account',
            label: '131****8578',
            user: 'Raccoon-pu-AAA',
            plan: 'Free',
            on: true,
            models: ['sn-glm-5-3-flash', 'sn-deepseek-v4-1-flash-1017', 'sn-qwen4-max']
        },
        {
            provider: 'raccoon',
            providerName: '商汤小浣熊',
            id: 'acc-b',
            pin: 'raccoon/acc-b',
            kind: 'account',
            label: '138****8000',
            user: 'Raccoon-pu-BBB',
            plan: 'Free',
            on: true,
            models: ['sn-glm-5-3-flash', 'sn-deepseek-v4-1-flash-1017']
        },
        {
            provider: 'raccoon',
            providerName: '商汤小浣熊',
            id: 'acc-c',
            pin: 'raccoon/acc-c',
            kind: 'account',
            label: '139****9000',
            user: 'Raccoon-pu-CCC',
            plan: 'Free',
            on: false,
            models: ['sn-glm-5-3-flash']
        },
        {
            // 未配置的 provider：必须被 providers 白名单过滤掉
            provider: 'openrouter',
            providerName: 'OpenRouter',
            id: 'key-1',
            pin: 'openrouter/key-1',
            kind: 'key',
            label: 'sk-o…96ac',
            on: true
        }
    ]
};

const MODELS_FILE = {
    data: [
        {
            id: 'raccoon/sn-glm-5-3-flash',
            owned_by: 'raccoon',
            display_name: 'GLM-5.3-Flash',
            max_input_tokens: 1000000,
            max_output_tokens: 100000,
            modalities: { input: ['text', 'image'], output: ['text'] },
            tool_call: true,
            supported_parameters: ['tools', 'tool_choice', 'reasoning'],
            reasoning: true,
            reasoning_levels: ['minimal', 'low', 'medium', 'high', 'max'],
            pricing: {
                prompt: '0.00000011952',
                completion: '0.00000041831',
                input_cache_read: '0.00000003436'
            },
            rate: 0.2,
            free: false,
            magpie_label: 'GLM-5.3-Flash · 商汤小浣熊'
        },
        {
            id: 'openrouter/prime-intellect/intellect-4',
            owned_by: 'openrouter',
            display_name: 'Intellect 4',
            max_input_tokens: 128000,
            max_output_tokens: 16000,
            reasoning: false
        }
    ]
};

const QUOTAS_FILE = {
    data: [
        {
            provider: 'raccoon',
            name: '商汤小浣熊',
            plan: 'Free',
            user: 'Raccoon-pu-AAA',
            pin: 'raccoon/acc-a',
            readAt: new Date().toISOString(),
            windows: [
                { name: 'Daily pool', used: 4.8, remaining: 95.2, display: '100 / 2100', amount: 100, limit: 2100, unit: 'credits', runsOutAt: FUTURE, aside: true },
                { name: 'Credits', used: 45, remaining: 55, display: '5000 / 11100', amount: 5000, limit: 11100, unit: 'credits', runsOutAt: FUTURE }
            ]
        },
        {
            provider: 'raccoon',
            name: '商汤小浣熊',
            plan: 'Free',
            user: 'Raccoon-pu-BBB',
            pin: 'raccoon/acc-b',
            readAt: new Date().toISOString(),
            windows: [
                { name: 'Credits', used: 96.7, remaining: 3.3, display: '10730 / 11100', amount: 10730, limit: 11100, unit: 'credits', runsOutAt: FUTURE }
            ]
        }
    ]
};

function makeFetch() {
    return async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/magpie/accounts') {
            return jsonResponse(200, ACCOUNTS_FILE);
        }
        if (parsed.pathname === '/v1/models') {
            return jsonResponse(200, MODELS_FILE);
        }
        if (parsed.pathname === '/v1/magpie/quotas') {
            return jsonResponse(200, QUOTAS_FILE);
        }
        return jsonResponse(404, { error: 'not found' });
    };
}

function makeConfig(overrides = {}) {
    return {
        routing: {
            usdCny: 7.1,
            access: {
                magpie: {
                    kind: 'magpie',
                    enabled: true,
                    params: {
                        baseUrl: 'http://127.0.0.1:18794',
                        providers: ['raccoon'],
                        models: [],
                        providersFile: 'C:/magpie/providers.json',
                        pluginProvidersFile: 'C:/magpie/plugin-providers.json',
                        ...overrides
                    }
                }
            }
        }
    };
}

function makeReader() {
    return (file) => {
        if (file === 'C:/magpie/providers.json') {
            return PROVIDERS_FILE;
        }
        if (file === 'C:/magpie/plugin-providers.json') {
            return PLUGIN_PROVIDERS_FILE;
        }
        throw new Error(`no such file: ${file}`);
    };
}

test('Magpie 快照：渠道 / 账号 / 模型 / 池组 / 额度 / 上限 / 代理', async () => {
    const adapter = createMagpieAdapter({
        config: makeConfig(),
        fetchImpl: makeFetch(),
        readFileImpl: makeReader(),
        logLine: () => {}
    });
    await adapter.sync();
    const snap = adapter.snapshot();

    assert.equal(snap.health.ok, true);
    assert.equal(snap.channels.length, 1);
    assert.equal(snap.channels[0].id, 'raccoon');
    assert.equal(snap.channels[0].label, '商汤小浣熊');

    // 未配置的 openrouter 账号 / 模型被白名单过滤掉
    assert.equal(snap.accounts.length, 3);
    assert.equal(snap.models.length, 3);
    assert.equal(snap.models.some(model => model.channelId === 'openrouter'), false);

    // 模型：全量 3 个（plugin-providers.json），只勾选了 sn-glm-5-3-flash
    const glm = snap.models.find(model => model.id === 'sn-glm-5-3-flash');
    const ds = snap.models.find(model => model.id === 'sn-deepseek-v4-1-flash-1017');
    assert.equal(glm.enabled, true);
    assert.equal(ds.enabled, false);
    assert.equal(glm.capabilities.maxInputTokens, 1000000);
    assert.equal(glm.capabilities.maxOutputTokens, 100000);
    assert.equal(glm.capabilities.supportsImages, true);
    assert.equal(glm.capabilities.supportsToolCall, true);
    assert.equal(glm.capabilities.supportsReasoning, true);
    assert.deepEqual(glm.reasoningLevels, ['minimal', 'low', 'medium', 'high', 'max']);
    assert.equal(glm.pricing.priced, true);
    assert.equal(glm.pricing.currency, 'usd');
    assert.equal(glm.pricing.input, 0.11952);
    assert.equal(glm.pricing.output, 0.41831);
    assert.equal(glm.pricing.priceRate, 0.2);

    // 账号 A：45% 未超上限 → 可路由；余额 = limit - amount；代理解析去掉 user:pass
    const a = snap.accounts.find(account => account.id === 'acc-a');
    assert.equal(a.status, 'active');
    assert.equal(a.routable, true);
    assert.equal(a.balance.remaining, 6100);
    assert.equal(a.balance.total, 11100);
    assert.equal(a.balance.unit, 'credits');
    assert.equal(a.meta.pin, 'raccoon/acc-a');
    assert.equal(a.meta.proxy.label, '10.0.0.2:7890');
    assert.equal(a.meta.proxy.host, '10.0.0.2');
    assert.equal(a.meta.proxy.port, 7890);
    assert.equal(JSON.stringify(a.meta.proxy).includes('user'), false);
    assert.equal(JSON.stringify(a.meta.proxy).includes('pass'), false);
    assert.deepEqual(a.capabilities, ['sn-glm-5-3-flash']);
    assert.equal(a.usage.windows.length, 2);
    assert.equal(a.usage.windows.some(window => window.aside === true), true);
    assert.equal(a.usage.windows.find(window => window.window === 'Credits').expiresAt > Date.now(), true);
    // 限制器同形映射：两个窗口上限（Credits 93% / Daily pool 90% 覆盖）+ 各自读数
    assert.equal(a.meta.limiterGroups.length, 2);
    assert.equal(a.meta.limiterStates.length, 2);
    assert.equal(a.meta.limiterGroups[0].conditions[0].threshold, 90);
    assert.equal(a.meta.limiterGroups[1].conditions[0].threshold, 93);
    assert.equal(a.meta.limiterStates.some(state => state.hit === true), false);

    // 账号 B：Credits 96.7% ≥ 93% 上限 → limited / 不可路由
    const b = snap.accounts.find(account => account.id === 'acc-b');
    assert.equal(b.status, 'limited');
    assert.equal(b.limited, true);
    assert.equal(b.routable, false);
    assert.equal(b.lastError.includes('Magpie 上限 93%'), true);
    assert.equal(b.meta.proxy.source, 'direct');
    assert.equal(b.meta.limiterStates.some(state => state.hit === true), true);

    // 账号 C：on=false → disabled / 不可路由
    const c = snap.accounts.find(account => account.id === 'acc-c');
    assert.equal(c.status, 'disabled');
    assert.equal(c.enabled, false);
    assert.equal(c.routable, false);

    // 池组：只有启用的模型，成员只有可路由账号
    assert.equal(snap.pools.length, 1);
    assert.equal(snap.pools[0].id, 'raccoon-pool');
    assert.equal(snap.pools[0].members.length, 1);
    assert.equal(snap.pools[0].members[0].model, 'sn-glm-5-3-flash');
    assert.deepEqual(snap.pools[0].members[0].accounts, ['acc-a']);
    assert.ok(snap.pools[0].members[0].maxTier >= 0);
});

test('Magpie 出站目标：baseUrl + provider/model + X-Magpie-Account pin 头', async () => {
    const adapter = createMagpieAdapter({
        config: makeConfig(),
        fetchImpl: makeFetch(),
        readFileImpl: makeReader(),
        logLine: () => {}
    });
    await adapter.sync();
    const target = adapter.resolveTarget({
        channelId: 'raccoon',
        model: 'sn-glm-5-3-flash',
        accountId: 'acc-a'
    });
    assert.equal(target.ok, true);
    assert.equal(target.baseUrl, 'http://127.0.0.1:18794');
    assert.equal(target.outboundModel, 'raccoon/sn-glm-5-3-flash');
    assert.deepEqual(target.headers, { 'X-Magpie-Account': 'raccoon/acc-a' });
    assert.equal(target.apiKey, '');

    assert.equal(adapter.isTargetReady('raccoon', 'sn-glm-5-3-flash', 'acc-a'), true);
    assert.equal(adapter.isTargetReady('raccoon', 'sn-glm-5-3-flash', 'missing'), false);

    // 账号 A 的可服务模型与账号 B 一样按 models 清单判
    assert.equal(adapter.isAccountModelBlocked('raccoon', 'acc-a', 'sn-qwen4-max'), false);
    assert.equal(adapter.isAccountModelBlocked('raccoon', 'acc-a', 'not-a-model'), true);
    assert.equal(adapter.isAccountRoutable({ id: 'acc-a' }), true);
    assert.equal(adapter.isAccountRoutable({ id: 'acc-b' }), false);
    assert.equal(adapter.isModelEnabled('raccoon', 'sn-glm-5-3-flash'), true);
    assert.equal(adapter.isModelEnabled('raccoon', 'sn-deepseek-v4-1-flash-1017'), false);
    assert.equal(adapter.entryPricing('raccoon', 'sn-glm-5-3-flash').input, 0.11952);
    assert.deepEqual(adapter.catalogPricing(), { currency: 'cny', fxRate: 7.1 });

    // 未知账号 / 未知渠道明确回未就绪
    assert.equal(adapter.resolveTarget({ channelId: 'raccoon', model: 'sn-glm-5-3-flash', accountId: 'nope' }).ok, false);
    assert.equal(adapter.resolveTarget({ channelId: 'nope', model: 'sn-glm-5-3-flash', accountId: 'acc-a' }).ok, false);
});

test('Magpie 模型启用名单：params.models 只收窄 Magpie 勾选', async () => {
    const adapter = createMagpieAdapter({
        config: makeConfig({ models: ['sn-glm-5-3-flash'] }),
        fetchImpl: makeFetch(),
        readFileImpl: makeReader(),
        logLine: () => {}
    });
    await adapter.sync();
    const snap = adapter.snapshot();
    assert.deepEqual(
        snap.models.filter(model => model.enabled !== false).map(model => model.id),
        ['sn-glm-5-3-flash']
    );
    // 让 params.models 指向 Magpie 没勾选的模型：仍不启用（Router 侧只收窄、不放大）
    const narrow = createMagpieAdapter({
        config: makeConfig({ models: ['sn-deepseek-v4-1-flash-1017'] }),
        fetchImpl: makeFetch(),
        readFileImpl: makeReader(),
        logLine: () => {}
    });
    await narrow.sync();
    assert.equal(narrow.snapshot().models.every(model => model.enabled === false), true);
});

test('Magpie providers.json 读不到：降级为不封上限 / 直连，仍可路由', async () => {
    const adapter = createMagpieAdapter({
        config: makeConfig(),
        fetchImpl: makeFetch(),
        readFileImpl: (file) => {
            if (file === 'C:/magpie/plugin-providers.json') {
                return PLUGIN_PROVIDERS_FILE;
            }
            throw new Error('ENOENT');
        },
        logLine: () => {}
    });
    await adapter.sync();
    const snap = adapter.snapshot();
    assert.equal(snap.health.ok, true);
    assert.equal(snap.issues.length, 1);
    assert.equal(snap.issues[0].includes('providers.json'), true);
    const b = snap.accounts.find(account => account.id === 'acc-b');
    assert.equal(b.routable, true, '读不到上限不误封');
    assert.equal(b.meta.proxy.source, 'direct');
    const a = snap.accounts.find(account => account.id === 'acc-a');
    assert.equal(a.meta.proxy.source, 'direct');
});

test('Magpie 失败规则：用量上限 429 与 raccoon 积分不足只冷却该号', () => {
    const routing = { accountCooldownSec: 300, accountCooldownJitterPct: 20, accountCooldownMinSec: 5 };
    const capBody = JSON.stringify({
        error: {
            code: null,
            message: 'usage cap reached: every account that serves "raccoon/sn-glm-5-3-flash" is held at the usage cap set on it in magpie — 商汤小浣熊 (131****8578) is at 97% of its "Credits" window, past its 93% cap.',
            type: 'rate_limit_error'
        }
    });
    const capDecision = classifyFailure({
        status: 429,
        bodyText: capBody,
        routing,
        provider: 'raccoon',
        accessId: 'magpie'
    });
    assert.equal(capDecision.kind, 'quota');
    assert.equal(capDecision.retryable, true);
    assert.equal(capDecision.accountCooldownSec, 1800);
    assert.equal(capDecision.channelBackoffSec, null);
    assert.equal(capDecision.punishChannel, false);

    const creditBody = JSON.stringify({
        error: {
            message: '积分余额不足，请充值后重试',
            upstream_code: 1000007
        }
    });
    const creditDecision = classifyFailure({
        status: 400,
        bodyText: creditBody,
        routing,
        provider: 'raccoon',
        accessId: 'magpie'
    });
    assert.equal(creditDecision.kind, 'quota');
    assert.equal(creditDecision.accountCooldownSec, 1800);
    assert.equal(creditDecision.channelBackoffSec, null);
    assert.equal(creditDecision.punishChannel, false);
});
