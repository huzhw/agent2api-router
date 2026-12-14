import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevecoAdapter } from '../src/access/deveco/index.js';
import { assertAdapter, normalizeSnapshot } from '../src/access/contract.js';

/**
 * DevEco Code 适配器测试：全部用假 fetch + 假密钥读取，不连真实桥（11000）与华为服务。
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
                data: ids.map(id => ({ object: 'model', id, name: id, owned_by: 'routing-group' }))
            };
        }
    };
}

/** 造一个 config：routing.access.deveco.params 由调用方给 */
function configWith(params) {
    return { routing: { access: { deveco: { kind: 'deveco', enabled: true, params } } } };
}

/** 等一轮后台刷新完成（refresh 在 snapshot 里是 fire-and-forget） */
function nextTick() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

test('deveco 适配器满足契约（assertAdapter 通过）', () => {
    const adapter = createDevecoAdapter({ config: configWith({ apiKey: 'k' }), fetchImpl: async () => okModelsResponse([]) });
    assert.doesNotThrow(() => assertAdapter(adapter));
    assert.equal(adapter.id, 'deveco');
    assert.equal(adapter.kind, 'deveco');
    assert.equal(adapter.capabilities.singleAccount, true);
    // 额度走通用层（balance: true）；签到 / 建组 / 独立账本一律没有
    assert.equal(adapter.capabilities.balance, true);
    assert.equal(adapter.capabilities.checkin, false);
    assert.equal(adapter.capabilities.groups, false);
    assert.equal(adapter.capabilities.usage, false);
});

test('deveco：快照把桥的两个模型映射成单渠道 + 单账号', async () => {
    const adapter = createDevecoAdapter({
        config: configWith({ apiKey: 'k' }),
        fetchImpl: async () => okModelsResponse(['deveco/DeepSeek-V4.1-Flash-1017', 'deveco/GLM-5.3'])
    });
    await adapter.start();
    const snap = adapter.snapshot();
    assert.equal(snap.channels.length, 1);
    assert.equal(snap.channels[0].id, 'deveco');
    assert.equal(snap.accounts.length, 1);
    assert.equal(snap.accounts[0].id, 'deveco-primary');
    assert.equal(snap.accounts[0].status, 'active');
    assert.equal(snap.accounts[0].routable, true);
    // 没配额度口 → 余额是 null 而不是 0（页面写「—」，不冒充已耗尽）
    assert.equal(snap.accounts[0].balance, null);
    assert.equal(snap.models.length, 2);
    assert.equal(snap.models[0].enabled, true);
    assert.equal(snap.models[0].pricing, null);
    assert.equal(snap.pools.length, 1);
    assert.deepEqual(snap.pools[0].members[0].accounts, ['deveco-primary']);
    assert.deepEqual(snap.issues, []);
    // 契约层能吃下这份快照（不产生 issues）
    const normalized = normalizeSnapshot(snap, { accessId: 'deveco', kind: 'deveco' });
    assert.equal(normalized.channels.length, 1);
    assert.equal(normalized.accounts.length, 1);
    assert.equal(normalized.models.length, 2);
});

test('deveco：配了额度口时余额与窗口读数进快照（读不到仍是 null）', async () => {
    const quotaBody = {
        hourly: { enabled: true, total: 500000000, used: 28013, remaining: 499971987, nextResetTime: '2026-12-15 00:00:00' }
    };
    const adapter = createDevecoAdapter({
        config: configWith({
            apiKey: 'k',
            balanceUrl: 'http://127.0.0.1:14096/stats/quota',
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
            return okModelsResponse(['deveco/GLM-5.3']);
        }
    });
    await adapter.start();
    const snap = adapter.snapshot();
    assert.equal(snap.accounts[0].balance.remaining, 499971987);
    assert.equal(snap.accounts[0].balance.total, 500000000);
    assert.equal(snap.accounts[0].balance.unit, 'token');
    assert.ok(snap.accounts[0].usage.windows.length >= 1);
});

test('deveco：额度读到 0 时账号不可路由（零额度硬闸）', async () => {
    const adapter = createDevecoAdapter({
        config: configWith({
            apiKey: 'k',
            balanceUrl: 'http://127.0.0.1:14096/stats/quota',
            balanceMap: { remaining: 'hourly.remaining', total: 'hourly.total' }
        }),
        fetchImpl: async (url) => {
            if (String(url).includes('/stats/quota')) {
                return { ok: true, status: 200, async json() { return { hourly: { remaining: 0, total: 500000000 } }; } };
            }
            return okModelsResponse(['deveco/GLM-5.3']);
        }
    });
    await adapter.start();
    const snap = adapter.snapshot();
    assert.equal(snap.accounts[0].balance.remaining, 0);
    assert.equal(snap.accounts[0].routable, false, '额度归零的号不能进选路');
    assert.equal(adapter.isAccountRoutable({ id: 'deveco-primary' }), false);
});

test('deveco：池成员按能力位算出档位（1M / 300K 应落到最高档，不能是 0）', async () => {
    const adapter = createDevecoAdapter({
        config: configWith({ apiKey: 'k' }),
        fetchImpl: async () => okModelsResponse(['deveco/GLM-5.3'])
    });
    await adapter.start();
    const snap = adapter.snapshot();
    const member = snap.pools[0].members[0];
    assert.ok(member.maxTier > 0, `maxTier 应大于 0，实际 ${member.maxTier}`);
    // 默认档位表六档：1M 上下文 + 300K 输出够到最顶那一档
    assert.equal(member.maxTier, 6);
});

test('deveco：能力位可按 params 调小，档位跟着降', async () => {
    const adapter = createDevecoAdapter({
        config: configWith({ apiKey: 'k', contextTokens: 200000, outputTokens: 20000 }),
        fetchImpl: async () => okModelsResponse(['deveco/GLM-5.3'])
    });
    await adapter.start();
    const snap = adapter.snapshot();
    // 20 万上下文 / 2 万输出连第一档（25 万 / 3 万）都够不上
    assert.equal(snap.pools[0].members[0].maxTier, 0);
});

test('deveco：模型启用名单生效（名单外的标停用且不进池成员）', async () => {
    const adapter = createDevecoAdapter({
        config: configWith({ apiKey: 'k', models: ['deveco/glm-5.3'] }),
        fetchImpl: async () => okModelsResponse(['deveco/DeepSeek-V4.1-Flash-1017', 'deveco/GLM-5.3'])
    });
    await adapter.start();
    const snap = adapter.snapshot();
    const byId = Object.fromEntries(snap.models.map(model => [model.id, model.enabled]));
    assert.equal(byId['deveco/GLM-5.3'], true);
    assert.equal(byId['deveco/DeepSeek-V4.1-Flash-1017'], false);
    assert.deepEqual(snap.pools[0].members.map(member => member.model), ['deveco/GLM-5.3']);
});

test('deveco：出站目标是桥根地址 + Bearer + 原模型 id（proxy 自己拼 /v1/chat/completions）', async () => {
    const adapter = createDevecoAdapter({
        config: configWith({ baseUrl: 'http://127.0.0.1:11000/', apiKey: 'secret-key' }),
        fetchImpl: async () => okModelsResponse(['deveco/GLM-5.3'])
    });
    await adapter.start();
    const target = adapter.resolveTarget({ channelId: 'deveco', model: 'deveco/GLM-5.3', accountId: 'deveco-primary' });
    assert.equal(target.ok, true);
    // 末尾斜杠被剥掉：proxy 拼 /v1/chat/completions 不会出现双斜杠
    assert.equal(target.baseUrl, 'http://127.0.0.1:11000');
    assert.equal(target.apiKey, 'secret-key');
    assert.equal(target.outboundModel, 'deveco/GLM-5.3');
});

test('deveco：缺密钥 / 未知渠道 / 未知账号都要明确拒绝', async () => {
    const noKey = createDevecoAdapter({ config: configWith({}), fetchImpl: async () => okModelsResponse(['deveco/GLM-5.3']) });
    await noKey.start();
    assert.equal(noKey.resolveTarget({ channelId: 'deveco', model: 'deveco/GLM-5.3' }).ok, false);
    assert.equal(noKey.snapshot().accounts[0].routable, false);

    const adapter = createDevecoAdapter({ config: configWith({ apiKey: 'k' }), fetchImpl: async () => okModelsResponse(['deveco/GLM-5.3']) });
    await adapter.start();
    assert.equal(adapter.resolveTarget({ channelId: 'other', model: 'deveco/GLM-5.3' }).ok, false);
    assert.equal(adapter.resolveTarget({ channelId: 'deveco', model: 'deveco/GLM-5.3', accountId: 'x' }).ok, false);
    assert.equal(adapter.resolveTarget({ channelId: 'deveco', model: '' }).ok, false);
});

test('deveco：密钥文件优先于 apiKey，文件内容即密钥', async () => {
    const adapter = createDevecoAdapter({
        config: configWith({ apiKeyFile: 'D:/tmp/key.txt', apiKey: 'ignored' }),
        fetchImpl: async () => okModelsResponse(['deveco/GLM-5.3']),
        readFileImpl: () => 'file-key\n'
    });
    await adapter.start();
    const target = adapter.resolveTarget({ channelId: 'deveco', model: 'deveco/GLM-5.3' });
    assert.equal(target.apiKey, 'file-key');
});

test('deveco：桥挂掉时保留上一次目录，issue 记错误但账号不消失', async () => {
    let calls = 0;
    const adapter = createDevecoAdapter({
        config: configWith({ apiKey: 'k' }),
        fetchImpl: async () => {
            calls += 1;
            if (calls === 1) {
                return okModelsResponse(['deveco/GLM-5.3']);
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

test('deveco：目录模型不相符时挡「号 × 模型」组合', async () => {
    const adapter = createDevecoAdapter({ config: configWith({ apiKey: 'k' }), fetchImpl: async () => okModelsResponse(['deveco/GLM-5.3']) });
    await adapter.start();
    assert.equal(adapter.isAccountModelBlocked('deveco', 'deveco-primary', 'deveco/GLM-5.3'), false);
    assert.equal(adapter.isAccountModelBlocked('deveco', 'deveco-primary', 'deveco/Nope'), true);
    // 目录为空时不挡（还没拉到目录，让它试一次）
    const empty = createDevecoAdapter({ config: configWith({ apiKey: 'k' }), fetchImpl: async () => okModelsResponse([]) });
    await empty.start();
    assert.equal(empty.isAccountModelBlocked('deveco', 'deveco-primary', 'deveco/Nope'), false);
});

test('deveco：isTargetReady 要求密钥 + 目录命中，模型名大小写不敏感', async () => {
    const adapter = createDevecoAdapter({ config: configWith({ apiKey: 'k' }), fetchImpl: async () => okModelsResponse(['deveco/GLM-5.3']) });
    await adapter.start();
    assert.equal(adapter.isTargetReady('deveco', 'deveco/GLM-5.3', 'deveco-primary'), true);
    assert.equal(adapter.isTargetReady('deveco', 'deveco/glm-5.3', 'deveco-primary'), true);
    assert.equal(adapter.isTargetReady('deveco', 'deveco/Nope', 'deveco-primary'), false);
    assert.equal(adapter.isTargetReady('other', 'deveco/GLM-5.3', 'deveco-primary'), false);
});

test('deveco：isModelEnabled 名单为空全启用，有名单按名单', async () => {
    const all = createDevecoAdapter({ config: configWith({ apiKey: 'k' }), fetchImpl: async () => okModelsResponse([]) });
    assert.equal(all.isModelEnabled('deveco', 'anything'), true);
    const some = createDevecoAdapter({
        config: configWith({ apiKey: 'k', models: ['deveco/glm-5.3'] }),
        fetchImpl: async () => okModelsResponse([])
    });
    assert.equal(some.isModelEnabled('deveco', 'deveco/GLM-5.3'), true);
    assert.equal(some.isModelEnabled('deveco', 'deveco/other'), false);
    assert.equal(some.isModelEnabled('other', 'deveco/GLM-5.3'), false);
});

test('deveco：enabled() 只认 routing.access.deveco.enabled === true', () => {
    const on = createDevecoAdapter({ config: configWith({ apiKey: 'k' }) });
    assert.equal(on.enabled(), true);
    const off = createDevecoAdapter({
        config: { routing: { access: { deveco: { kind: 'deveco', enabled: false } } } }
    });
    assert.equal(off.enabled(), false);
});
