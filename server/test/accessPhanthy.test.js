import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhanthyAdapter } from '../src/access/phanthy/index.js';
import { assertAdapter, normalizeSnapshot } from '../src/access/contract.js';

/**
 * Phanthy Code 适配器测试：全部用假 fetch + 假密钥读取，不连真实桥（11001）与官方服务。
 *
 * 覆盖：模型目录映射、单账号快照、出站目标解析、就绪判定、模型禁用、错误兜底、
 * 以及契约层 normalizeSnapshot 能完整吃下这份快照。
 */

/** 桥的 /v1/models 正常响应 */
function okModelsResponse(ids) {
    return {
        ok: true,
        status: 200,
        async json() {
            return {
                object: 'list',
                data: ids.map(id => ({ object: 'model', id, name: id, owned_by: 'phanthy' }))
            };
        }
    };
}

/** 造一个 config：routing.access.phanthy.params 由调用方给 */
function configWith(params) {
    return { routing: { access: { phanthy: { kind: 'phanthy', enabled: true, params } } } };
}

/** 假的手动积分账本（内存版）：结构与 credits.js 的 store 一致，测试不碰磁盘 */
function fakeCredits(initial = null) {
    let state = initial;
    return {
        read: () => state,
        set(input = {}) {
            state = { ...input, remaining: Number(input.remaining), unit: input.unit || '积分', setAt: Date.now(), updatedAt: Date.now() };
            return state;
        },
        deduct(points) {
            if (!state) {
                return null;
            }
            state = { ...state, remaining: Math.max(0, Number((state.remaining - points).toFixed(4))), updatedAt: Date.now() };
            return state;
        },
        clear() {
            state = null;
            return true;
        },
        get state() {
            return state;
        }
    };
}

test('phanthy 适配器满足契约（assertAdapter 通过）', () => {
    const adapter = createPhanthyAdapter({ config: configWith({ apiKey: 'k' }), fetchImpl: async () => okModelsResponse([]) });
    assert.doesNotThrow(() => assertAdapter(adapter));
    assert.equal(adapter.id, 'phanthy');
    assert.equal(adapter.kind, 'phanthy');
    assert.equal(adapter.capabilities.singleAccount, true);
    // 额度走通用层（balance: true）；签到 / 建组 / 独立账本一律没有
    assert.equal(adapter.capabilities.balance, true);
    assert.equal(adapter.capabilities.checkin, false);
    assert.equal(adapter.capabilities.groups, false);
    assert.equal(adapter.capabilities.usage, false);
});

test('phanthy：快照把桥的模型目录映射成单渠道 + 单账号', async () => {
    const adapter = createPhanthyAdapter({
        config: configWith({ apiKey: 'k' }),
        fetchImpl: async () => okModelsResponse(['phanthy/deepseek-v4.1-flash-1017', 'phanthy/glm-5.3-flash'])
    });
    await adapter.start();
    const snap = adapter.snapshot();
    assert.equal(snap.channels.length, 1);
    assert.equal(snap.channels[0].id, 'phanthy');
    assert.equal(snap.accounts.length, 1);
    assert.equal(snap.accounts[0].id, 'phanthy-primary');
    assert.equal(snap.accounts[0].status, 'active');
    assert.equal(snap.accounts[0].routable, true);
    // 没配额度口 → 余额是 null 而不是 0（页面写「—」，不冒充已耗尽）
    assert.equal(snap.accounts[0].balance, null);
    assert.equal(snap.models.length, 2);
    assert.equal(snap.models[0].enabled, true);
    assert.equal(snap.models[0].pricing, null);
    assert.equal(snap.pools.length, 1);
    assert.deepEqual(snap.pools[0].members[0].accounts, ['phanthy-primary']);
    assert.deepEqual(snap.issues, []);
    // 契约层能吃下这份快照（不产生 issues）
    const normalized = normalizeSnapshot(snap, { accessId: 'phanthy', kind: 'phanthy' });
    assert.equal(normalized.channels.length, 1);
    assert.equal(normalized.accounts.length, 1);
    assert.equal(normalized.models.length, 2);
});

test('phanthy：配了额度口时余额与窗口读数进快照（读不到仍是 null）', async () => {
    const quotaBody = {
        hourly: { enabled: true, total: 500000000, used: 28013, remaining: 499971987, nextResetTime: '2026-12-15 00:00:00' }
    };
    const adapter = createPhanthyAdapter({
        config: configWith({
            apiKey: 'k',
            balanceUrl: 'http://127.0.0.1:14097/stats/quota',
            balanceMap: {
                remaining: 'hourly.remaining',
                total: 'hourly.total',
                used: 'hourly.used',
                resetsAt: 'hourly.nextResetTime',
                windows: [
                    { group: 'quota', window: 'Hourly', remaining: 'hourly.remaining', total: 'hourly.total', used: 'hourly.used', resetsAt: 'hourly.nextResetTime' }
                ]
            },
            balanceUnit: 'token'
        }),
        fetchImpl: async (url) => {
            if (String(url).includes('/stats/quota')) {
                return { ok: true, status: 200, async json() { return quotaBody; } };
            }
            return okModelsResponse(['phanthy/glm-5.3-flash']);
        }
    });
    await adapter.start();
    const snap = adapter.snapshot();
    assert.equal(snap.accounts[0].balance.remaining, 499971987);
    assert.equal(snap.accounts[0].balance.total, 500000000);
    assert.equal(snap.accounts[0].balance.unit, 'token');
    assert.ok(snap.accounts[0].usage.windows.length >= 1);
});

test('phanthy：额度读到 0 时账号不可路由（零额度硬闸）', async () => {
    const adapter = createPhanthyAdapter({
        config: configWith({
            apiKey: 'k',
            balanceUrl: 'http://127.0.0.1:14097/stats/quota',
            balanceMap: { remaining: 'hourly.remaining', total: 'hourly.total' }
        }),
        fetchImpl: async (url) => {
            if (String(url).includes('/stats/quota')) {
                return { ok: true, status: 200, async json() { return { hourly: { remaining: 0, total: 500000000 } }; } };
            }
            return okModelsResponse(['phanthy/glm-5.3-flash']);
        }
    });
    await adapter.start();
    const snap = adapter.snapshot();
    assert.equal(snap.accounts[0].balance.remaining, 0);
    assert.equal(snap.accounts[0].routable, false, '额度归零的号不能进选路');
    assert.equal(adapter.isAccountRoutable({ id: 'phanthy-primary' }), false);
});

test('phanthy：池成员按能力位算出档位（1M / 300K 应落到最高档，不能是 0）', async () => {
    const adapter = createPhanthyAdapter({
        config: configWith({ apiKey: 'k' }),
        fetchImpl: async () => okModelsResponse(['phanthy/glm-5.3-flash'])
    });
    await adapter.start();
    const snap = adapter.snapshot();
    const member = snap.pools[0].members[0];
    assert.ok(member.maxTier > 0, `maxTier 应大于 0，实际 ${member.maxTier}`);
    // 默认档位表六档：1M 上下文 + 300K 输出够到最顶那一档
    assert.equal(member.maxTier, 6);
});

test('phanthy：能力位可按 params 调小，档位跟着降', async () => {
    const adapter = createPhanthyAdapter({
        config: configWith({ apiKey: 'k', contextTokens: 200000, outputTokens: 20000 }),
        fetchImpl: async () => okModelsResponse(['phanthy/glm-5.3-flash'])
    });
    await adapter.start();
    const snap = adapter.snapshot();
    // 20 万上下文 / 2 万输出连第一档（25 万 / 3 万）都够不上
    assert.equal(snap.pools[0].members[0].maxTier, 0);
});

test('phanthy：模型启用名单生效（名单外的标停用且不进池成员）', async () => {
    const adapter = createPhanthyAdapter({
        config: configWith({ apiKey: 'k', models: ['phanthy/glm-5.3-flash'] }),
        fetchImpl: async () => okModelsResponse(['phanthy/deepseek-v4.1-flash-1017', 'phanthy/glm-5.3-flash'])
    });
    await adapter.start();
    const snap = adapter.snapshot();
    const byId = Object.fromEntries(snap.models.map(model => [model.id, model.enabled]));
    assert.equal(byId['phanthy/glm-5.3-flash'], true);
    assert.equal(byId['phanthy/deepseek-v4.1-flash-1017'], false);
    assert.deepEqual(snap.pools[0].members.map(member => member.model), ['phanthy/glm-5.3-flash']);
});

test('phanthy：出站目标是桥根地址 + Bearer + 原模型 id（proxy 自己拼 /v1/chat/completions）', async () => {
    const adapter = createPhanthyAdapter({
        config: configWith({ baseUrl: 'http://127.0.0.1:11001/', apiKey: 'secret-key' }),
        fetchImpl: async () => okModelsResponse(['phanthy/glm-5.3-flash'])
    });
    await adapter.start();
    const target = adapter.resolveTarget({ channelId: 'phanthy', model: 'phanthy/glm-5.3-flash', accountId: 'phanthy-primary' });
    assert.equal(target.ok, true);
    // 末尾斜杠被剥掉：proxy 拼 /v1/chat/completions 不会出现双斜杠
    assert.equal(target.baseUrl, 'http://127.0.0.1:11001');
    assert.equal(target.apiKey, 'secret-key');
    assert.equal(target.outboundModel, 'phanthy/glm-5.3-flash');
});

test('phanthy：缺密钥 / 未知渠道 / 未知账号都要明确拒绝', async () => {
    const noKey = createPhanthyAdapter({ config: configWith({}), fetchImpl: async () => okModelsResponse(['phanthy/glm-5.3-flash']) });
    await noKey.start();
    assert.equal(noKey.resolveTarget({ channelId: 'phanthy', model: 'phanthy/glm-5.3-flash' }).ok, false);
    assert.equal(noKey.snapshot().accounts[0].routable, false);

    const adapter = createPhanthyAdapter({ config: configWith({ apiKey: 'k' }), fetchImpl: async () => okModelsResponse(['phanthy/glm-5.3-flash']) });
    await adapter.start();
    assert.equal(adapter.resolveTarget({ channelId: 'other', model: 'phanthy/glm-5.3-flash' }).ok, false);
    assert.equal(adapter.resolveTarget({ channelId: 'phanthy', model: 'phanthy/glm-5.3-flash', accountId: 'x' }).ok, false);
    assert.equal(adapter.resolveTarget({ channelId: 'phanthy', model: '' }).ok, false);
});

test('phanthy：密钥文件优先于 apiKey，文件内容即密钥', async () => {
    const adapter = createPhanthyAdapter({
        config: configWith({ apiKeyFile: 'D:/tmp/key.txt', apiKey: 'ignored' }),
        fetchImpl: async () => okModelsResponse(['phanthy/glm-5.3-flash']),
        readFileImpl: () => 'file-key\n'
    });
    await adapter.start();
    const target = adapter.resolveTarget({ channelId: 'phanthy', model: 'phanthy/glm-5.3-flash' });
    assert.equal(target.apiKey, 'file-key');
});

test('phanthy：桥挂掉时保留上一次目录，issue 记错误但账号不消失', async () => {
    let calls = 0;
    const adapter = createPhanthyAdapter({
        config: configWith({ apiKey: 'k' }),
        fetchImpl: async () => {
            calls += 1;
            if (calls === 1) {
                return okModelsResponse(['phanthy/glm-5.3-flash']);
            }
            throw new Error('ECONNREFUSED');
        }
    });
    await adapter.start();
    await adapter.sync();
    const snap = adapter.snapshot();
    // 目录沿用上一次：调度器不会因为桥抖一下就整条渠道消失
    assert.equal(snap.models.length, 1);
    assert.equal(snap.channels.length, 1);
    assert.ok(snap.issues.some(issue => issue.includes('ECONNREFUSED')));
    assert.equal(snap.health.ok, false);
});

test('phanthy：目录模型不相符时挡「号 × 模型」组合', async () => {
    const adapter = createPhanthyAdapter({ config: configWith({ apiKey: 'k' }), fetchImpl: async () => okModelsResponse(['phanthy/glm-5.3-flash']) });
    await adapter.start();
    assert.equal(adapter.isAccountModelBlocked('phanthy', 'phanthy-primary', 'phanthy/glm-5.3-flash'), false);
    assert.equal(adapter.isAccountModelBlocked('phanthy', 'phanthy-primary', 'phanthy/Nope'), true);
    // 目录为空时不挡（还没拉到目录，让它试一次）
    const empty = createPhanthyAdapter({ config: configWith({ apiKey: 'k' }), fetchImpl: async () => okModelsResponse([]) });
    await empty.start();
    assert.equal(empty.isAccountModelBlocked('phanthy', 'phanthy-primary', 'phanthy/Nope'), false);
});

test('phanthy：isTargetReady 要求密钥 + 目录命中，模型名大小写不敏感', async () => {
    const adapter = createPhanthyAdapter({ config: configWith({ apiKey: 'k' }), fetchImpl: async () => okModelsResponse(['phanthy/glm-5.3-flash']) });
    await adapter.start();
    assert.equal(adapter.isTargetReady('phanthy', 'phanthy/glm-5.3-flash', 'phanthy-primary'), true);
    assert.equal(adapter.isTargetReady('phanthy', 'phanthy/GLM-5.3-Flash', 'phanthy-primary'), true);
    assert.equal(adapter.isTargetReady('phanthy', 'phanthy/Nope', 'phanthy-primary'), false);
    assert.equal(adapter.isTargetReady('other', 'phanthy/glm-5.3-flash', 'phanthy-primary'), false);
});

test('phanthy：isModelEnabled 名单为空全启用，有名单按名单', async () => {
    const all = createPhanthyAdapter({ config: configWith({ apiKey: 'k' }), fetchImpl: async () => okModelsResponse([]) });
    assert.equal(all.isModelEnabled('phanthy', 'anything'), true);
    const some = createPhanthyAdapter({
        config: configWith({ apiKey: 'k', models: ['phanthy/glm-5.3-flash'] }),
        fetchImpl: async () => okModelsResponse([])
    });
    assert.equal(some.isModelEnabled('phanthy', 'phanthy/glm-5.3-flash'), true);
    assert.equal(some.isModelEnabled('phanthy', 'phanthy/other'), false);
    assert.equal(some.isModelEnabled('other', 'phanthy/glm-5.3-flash'), false);
});

test('phanthy：enabled() 只认 routing.access.phanthy.enabled === true', () => {
    const on = createPhanthyAdapter({ config: configWith({ apiKey: 'k' }) });
    assert.equal(on.enabled(), true);
    const off = createPhanthyAdapter({
        config: { routing: { access: { phanthy: { kind: 'phanthy', enabled: false } } } }
    });
    assert.equal(off.enabled(), false);
});

test('phanthy：能力位从 /provider 读（视觉 / 思考 / 上下文 / 输出），工具位保持 true', async () => {
    const providerBody = {
        all: [{
            id: 'phanthy',
            models: {
                'deepseek-v4.1-flash-1017': {
                    capabilities: { reasoning: true, input: { image: true } },
                    limit: { context: 1050000, output: 128000 }
                }
            }
        }]
    };
    const adapter = createPhanthyAdapter({
        config: configWith({ apiKey: 'k', providerUrl: 'http://127.0.0.1:14097/provider' }),
        fetchImpl: async (url) => {
            if (String(url).includes('/provider')) {
                return { ok: true, status: 200, async json() { return providerBody; } };
            }
            return okModelsResponse(['phanthy/deepseek-v4.1-flash-1017', 'phanthy/glm-5.3-flash']);
        }
    });
    await adapter.start();
    const snap = adapter.snapshot();
    const byId = Object.fromEntries(snap.models.map(model => [model.id, model.capabilities]));
    assert.equal(byId['phanthy/deepseek-v4.1-flash-1017'].supportsImages, true);
    assert.equal(byId['phanthy/deepseek-v4.1-flash-1017'].supportsReasoning, true);
    assert.equal(byId['phanthy/deepseek-v4.1-flash-1017'].supportsToolCall, true);
    assert.equal(byId['phanthy/deepseek-v4.1-flash-1017'].maxInputTokens, 1050000);
    assert.equal(byId['phanthy/deepseek-v4.1-flash-1017'].maxOutputTokens, 128000);
    // 目录里没出现在 /provider 的模型 → 回落默认（无视觉 / 兜底上下文）
    assert.equal(byId['phanthy/glm-5.3-flash'].supportsImages, false);
    assert.equal(byId['phanthy/glm-5.3-flash'].maxInputTokens, 1000000);
});

test('phanthy：手动积分余额进快照，remaining<=0 时不可路由', async () => {
    const credits = fakeCredits({ remaining: 12000, total: 15000, unit: '积分', at: 1, updatedAt: 1 });
    const adapter = createPhanthyAdapter({
        config: configWith({ apiKey: 'k' }),
        fetchImpl: async () => okModelsResponse(['phanthy/deepseek-v4.1-flash-1017']),
        creditsStore: credits
    });
    await adapter.start();
    const snap = adapter.snapshot();
    assert.equal(snap.accounts[0].balance.remaining, 12000);
    assert.equal(snap.accounts[0].balance.source, 'manual');
    assert.equal(snap.accounts[0].balance.unit, '积分');
    assert.equal(snap.accounts[0].routable, true);
    assert.equal(adapter.isAccountRoutable({ id: 'phanthy-primary' }), true);

    credits.set({ remaining: 0, total: 15000, unit: '积分' });
    const zeroSnap = adapter.snapshot();
    assert.equal(zeroSnap.accounts[0].routable, false);
    assert.equal(adapter.isAccountRoutable({ id: 'phanthy-primary' }), false);
});

test('phanthy：noteUsage 按 usage × 单价扣积分（prompt−cached / cached / completion）', async () => {
    const credits = fakeCredits({ remaining: 1000000, total: 1000000, unit: '积分', at: Date.now(), updatedAt: Date.now() });
    const adapter = createPhanthyAdapter({
        config: configWith({ apiKey: 'k' }),
        fetchImpl: async () => okModelsResponse(['phanthy/deepseek-v4.1-flash-1017']),
        creditsStore: credits
    });
    await adapter.start();
    // deepseek-v4.1-flash-1017：输入 300 / 输出 1200 / 缓存读 6（每百万 token）
    const points = adapter.noteUsage({
        model: 'phanthy/deepseek-v4.1-flash-1017',
        usage: { prompt_tokens: 1_000_000, completion_tokens: 1000, prompt_tokens_details: { cached_tokens: 0 } }
    });
    assert.ok(Math.abs(points - 301.2) < 1e-6, `应扣 300 + 1.2 = 301.2，实际 ${points}`);
    assert.ok(Math.abs(credits.state.remaining - (1000000 - 301.2)) < 1e-6);

    // 全缓存走缓存读价：1M cached = 6 积分
    const cached = adapter.noteUsage({
        model: 'phanthy/deepseek-v4.1-flash-1017',
        usage: { prompt_tokens: 1_000_000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 1_000_000 } }
    });
    assert.ok(Math.abs(cached - 6) < 1e-6, `全缓存应扣 6，实际 ${cached}`);
});

test('phanthy：没设手动余额时 noteUsage 不扣；扣到 0 封顶', async () => {
    const noCredits = fakeCredits(null);
    const adapter = createPhanthyAdapter({
        config: configWith({ apiKey: 'k' }),
        fetchImpl: async () => okModelsResponse(['phanthy/deepseek-v4.1-flash-1017']),
        creditsStore: noCredits
    });
    await adapter.start();
    assert.equal(adapter.noteUsage({
        model: 'phanthy/deepseek-v4.1-flash-1017',
        usage: { prompt_tokens: 1000, completion_tokens: 1 }
    }), 0);
    assert.equal(noCredits.state, null);

    const low = fakeCredits({ remaining: 1, total: 100, unit: '积分', at: 1, updatedAt: 1 });
    const adapter2 = createPhanthyAdapter({
        config: configWith({ apiKey: 'k' }),
        fetchImpl: async () => okModelsResponse(['phanthy/deepseek-v4.1-flash-1017']),
        creditsStore: low
    });
    await adapter2.start();
    adapter2.noteUsage({
        model: 'phanthy/deepseek-v4.1-flash-1017',
        usage: { prompt_tokens: 1_000_000, completion_tokens: 0 }
    });
    assert.equal(low.state.remaining, 0);
});

test('phanthy：模型积分单价可从 credentialFile 配的凭证拉（拉不到用内置兜底）', async () => {
    const calls = [];
    const adapter = createPhanthyAdapter({
        config: configWith({ apiKey: 'k', credentialFile: 'C:/tmp/cred.json' }),
        readFileImpl: () => JSON.stringify({ claudeAiOauth: { accessToken: 'tok-123' } }),
        fetchImpl: async (url, init) => {
            calls.push({ url: String(url), headers: init?.headers ?? {} });
            if (String(url).includes('phanthy_code/models')) {
                return {
                    ok: true,
                    status: 200,
                    async json() {
                        return {
                            models: [{
                                id: 'deepseek-v4.1-flash-1017',
                                pricing: { input_credits_per_million_tokens: 111, output_credits_per_million_tokens: 222, cache_read_credits_per_million_tokens: 3 }
                            }]
                        };
                    }
                };
            }
            return okModelsResponse(['phanthy/deepseek-v4.1-flash-1017']);
        },
        creditsStore: fakeCredits({ remaining: 1000, total: 1000, unit: '积分', at: 1, updatedAt: 1 })
    });
    await adapter.start();
    await new Promise(resolve => setTimeout(resolve, 0));
    const pricingCall = calls.find(call => call.url.includes('phanthy_code/models'));
    assert.ok(pricingCall, '应该请求了积分单价口');
    assert.equal(pricingCall.headers.authorization, 'Bearer tok-123');
    const points = adapter.noteUsage({
        model: 'phanthy/deepseek-v4.1-flash-1017',
        usage: { prompt_tokens: 1_000_000, completion_tokens: 0 }
    });
    assert.ok(Math.abs(points - 111) < 1e-6, `应使用拉到的单价 111，实际 ${points}`);
});
