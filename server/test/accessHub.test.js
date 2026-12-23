import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccessHub } from '../src/access/hub.js';

/**
 * 假适配器：把测试关心的几个方法都记下来，验证 hub 是否按复合键正确分派。
 */
function fakeAdapter({
    id,
    kind = 'agent2api',
    label = id,
    enabled = true,
    channels = [],
    accounts = [],
    models = [],
    pools = [],
    calls = []
} = {}) {
    return {
        id,
        kind,
        label,
        enabled,
        capabilities: { singleAccount: true, catalog: true },
        snapshot() {
            return {
                syncedAt: 1,
                health: { ok: true, version: 'v1' },
                channels,
                accounts,
                models,
                pools
            };
        },
        resolveTarget({ channelId, model, accountId }) {
            calls.push({ channelId, model, accountId });
            if (accountId === 'not-ready') {
                return { ok: false, reason: '单号通道未就绪' };
            }
            return {
                ok: true,
                baseUrl: `http://${id}.test`,
                apiKey: `key-${id}`,
                outboundModel: `${channelId}/${model}`,
                headers: { 'x-access': id }
            };
        },
        isTargetReady(channelId, model, accountId) {
            return accountId !== 'not-ready';
        },
        isAccountModelBlocked(channelId, accountId, model) {
            return model === 'blocked-model';
        },
        isAccountRoutable(account) {
            return account.meta?.manualRoutable !== false;
        },
        isModelEnabled(channelId, model) {
            return model !== 'disabled-model';
        },
        entryPricing(channelId, model) {
            return { input: 1, output: 2, model };
        },
        catalogPricing() {
            return { currency: 'cny', fxRate: 7.1 };
        },
        classifyError({ status }) {
            return status === 499 ? { kind: 'custom', retryable: false } : null;
        }
    };
}

/** 一份两渠道 / 两账号 / 两模型 / 一池组的快照参数 */
function sampleTopology(prefix) {
    return {
        channels: [
            { id: `${prefix}-ch`, label: `${prefix} 渠道`, familyKey: `${prefix}-ch` },
            { id: `${prefix}-ch-plugin`, label: `${prefix} 插件`, familyKey: `${prefix}-ch` }
        ],
        accounts: [
            { id: `${prefix}-acc-1`, channelId: `${prefix}-ch`, status: 'active', capabilities: ['m1'] },
            { id: `${prefix}-acc-2`, channelId: `${prefix}-ch-plugin`, status: 'active', capabilities: ['m1'] }
        ],
        models: [
            {
                id: 'm1',
                channelId: `${prefix}-ch`,
                capabilities: { maxInputTokens: 1000, maxOutputTokens: 100 }
            },
            {
                id: 'm1',
                channelId: `${prefix}-ch-plugin`,
                capabilities: { maxInputTokens: 1000, maxOutputTokens: 100 }
            }
        ],
        pools: [
            {
                id: 'pool',
                name: `${prefix} 池`,
                members: [
                    { channelId: `${prefix}-ch`, model: 'm1', accounts: [`${prefix}-acc-1`] },
                    {
                        channelId: `${prefix}-ch-plugin`,
                        model: 'm1',
                        accounts: [`${prefix}-acc-2`]
                    }
                ]
            }
        ]
    };
}

test('合并两个接入：渠道 / 账号 / 池成员 / 模型目录全部带接入前缀', () => {
    const hub = createAccessHub();
    const a2a = fakeAdapter({ id: 'agent2api', ...sampleTopology('a') });
    const z2a = fakeAdapter({ id: 'zcode2api', kind: 'zcode2api', ...sampleTopology('z') });
    hub.register(a2a).register(z2a);
    const state = hub.refresh();

    assert.deepEqual(
        state.channels.map(channel => channel.id).sort(),
        ['agent2api::a-ch', 'agent2api::a-ch-plugin', 'zcode2api::z-ch', 'zcode2api::z-ch-plugin']
    );
    const account = state.accounts.find(item => item.id === 'a-acc-1');
    assert.equal(account.provider, 'agent2api::a-ch');
    assert.equal(account.accessId, 'agent2api');

    const pool = state.pools.find(item => item.id === 'agent2api::pool');
    assert.equal(pool.members[0].provider, 'agent2api::a-ch');

    const provider = state.modelCatalog.providers.find(item => item.id === 'zcode2api::z-ch');
    assert.equal(provider.models[0].provider, 'zcode2api::z-ch');
    // 能力位要同时摊到顶层：proxy 的 /v1/models 仍按 entry.supportsToolCall / maxInputTokens 读
    assert.equal(provider.models[0].maxInputTokens, 1000);
    assert.equal(provider.models[0].maxOutputTokens, 100);
    assert.equal(provider.models[0].capabilities.maxInputTokens, 1000);
    assert.equal(state.summary.channels, 4);
    assert.equal(state.summary.accounts, 4);
});

test('按复合键分派：适配器只拿到接入内的渠道 id', () => {
    const calls = [];
    const hub = createAccessHub();
    hub.register(fakeAdapter({ id: 'agent2api', calls, ...sampleTopology('a') }));
    hub.refresh();

    const target = hub.resolveTarget({ provider: 'agent2api::a-ch', model: 'm1', accountId: 'a-acc-1' });
    assert.equal(target.ok, true);
    assert.equal(target.baseUrl, 'http://agent2api.test');
    assert.equal(target.outboundModel, 'a-ch/m1');
    assert.deepEqual(calls[0], { channelId: 'a-ch', model: 'm1', accountId: 'a-acc-1' });
    assert.equal(hub.isTargetReady('agent2api::a-ch', 'm1', 'a-acc-1'), true);
    assert.equal(hub.isTargetReady('agent2api::a-ch', 'm1', 'not-ready'), false);
    assert.equal(hub.isAccountModelBlocked('a-acc-1', 'blocked-model', 'agent2api::a-ch'), true);
    // 不传复合键时按账号 id 反查
    assert.equal(hub.isAccountModelBlocked('a-acc-1', 'blocked-model'), true);
    assert.equal(hub.isModelEnabled('agent2api::a-ch', 'disabled-model'), false);
    assert.deepEqual(hub.entryPricing('agent2api::a-ch', 'm1'), { input: 1, output: 2, model: 'm1' });
});

test('适配器解析目标抛错：hub 转成 ok=false，不把凭据路径抛给调用方', () => {
    const hub = createAccessHub();
    const adapter = fakeAdapter({ id: 'agent2api', ...sampleTopology('a') });
    adapter.resolveTarget = () => {
        throw new Error('凭据文件读取失败：C:\\Users\\x\\.dsh\\.credentials.yaml');
    };
    hub.register(adapter);
    hub.refresh();
    const target = hub.resolveTarget({ provider: 'agent2api::a-ch', model: 'm1', accountId: 'a-acc-1' });
    assert.equal(target.ok, false);
    assert.match(target.reason, /解析失败/);
    assert.equal(target.reason.includes('credentials'), false);
});

test('停用的接入不参与合并，resolveTarget 明确拒绝', () => {
    const hub = createAccessHub();
    hub.register(fakeAdapter({ id: 'agent2api', enabled: true, ...sampleTopology('a') }));
    hub.register(fakeAdapter({ id: 'zcode2api', kind: 'zcode2api', enabled: false, ...sampleTopology('z') }));
    const state = hub.refresh();
    assert.equal(state.channels.some(channel => channel.accessId === 'zcode2api'), false);
    const target = hub.resolveTarget({ provider: 'zcode2api::z-ch', model: 'm1', accountId: 'z-acc-1' });
    assert.equal(target.ok, false);
    assert.match(target.reason, /已停用/);
});

test('跨接入重复账号 id：后到的那家跳过并记问题，不串状态', () => {
    const hub = createAccessHub();
    hub.register(fakeAdapter({
        id: 'agent2api',
        channels: [{ id: 'c' }],
        accounts: [{ id: 'same-id', channelId: 'c', status: 'active' }],
        models: [],
        pools: [{ id: 'p', members: [{ channelId: 'c', model: 'm', accounts: ['same-id'] }] }]
    }));
    hub.register(fakeAdapter({
        id: 'zcode2api',
        kind: 'zcode2api',
        channels: [{ id: 'c' }],
        accounts: [{ id: 'same-id', channelId: 'c', status: 'active' }],
        models: [],
        pools: [{ id: 'p', members: [{ channelId: 'c', model: 'm', accounts: ['same-id'] }] }]
    }));
    const state = hub.refresh();
    assert.equal(state.accounts.length, 1);
    assert.equal(state.accounts[0].accessId, 'agent2api');
    assert.ok(hub.issues().some(text => text.includes('重复')));
    // 被丢弃的号不能继续留在第二家的池成员里
    const zcodePool = state.pools.find(item => item.id === 'zcode2api::p');
    assert.deepEqual(zcodePool.members[0].accounts, []);
    const a2aPool = state.pools.find(item => item.id === 'agent2api::p');
    assert.deepEqual(a2aPool.members[0].accounts, ['same-id']);
});

test('渠道族表按接入前缀归并：插件条目与主渠道同族', () => {
    const hub = createAccessHub();
    hub.register(fakeAdapter({ id: 'agent2api', ...sampleTopology('a') }));
    hub.refresh();
    const family = hub.familyMap().get('agent2api::a-ch');
    assert.ok(family);
    assert.deepEqual([...family].sort(), ['agent2api::a-ch', 'agent2api::a-ch-plugin']);
});

test('快照读取失败：保留空快照并在接入读数里给错误，不影响其他接入', () => {
    const hub = createAccessHub();
    const broken = fakeAdapter({ id: 'broken', ...sampleTopology('b') });
    broken.snapshot = () => {
        throw new Error('上游连不上');
    };
    hub.register(broken);
    hub.register(fakeAdapter({ id: 'agent2api', ...sampleTopology('a') }));
    const state = hub.refresh();
    assert.equal(state.channels.some(channel => channel.accessId === 'agent2api'), true);
    const row = hub.accessInfo().find(item => item.id === 'broken');
    assert.match(row.error, /上游连不上/);
});

test('快照先成功后失败：沿用上一份成功快照，接入不从选路里消失', () => {
    const hub = createAccessHub();
    const adapter = fakeAdapter({ id: 'agent2api', ...sampleTopology('a') });
    hub.register(adapter);
    hub.refresh();
    assert.equal(hub.snapshot().summary.channels, 2);
    const original = adapter.snapshot;
    adapter.snapshot = () => {
        throw new Error('临时读失败');
    };
    hub.refresh();
    assert.equal(hub.snapshot().summary.channels, 2, '失败轮仍保留上一份快照');
    assert.match(hub.accessInfo()[0].error, /临时读失败/);
    adapter.snapshot = original;
    hub.refresh();
    assert.equal(hub.accessInfo()[0].error, '');
});

test('适配器 snapshot 返回 Promise（异步适配器写错）：当失败处理，保留上一份而不是覆盖成空', () => {
    // 契约要求 snapshot() 同步返回。返回 Promise 时 normalizeSnapshot 会把它当普通对象
    // 归一成空快照，还被记成本轮成功覆盖上一份 —— 整家接入静默消失。hub 现在显式拒绝。
    const hub = createAccessHub();
    const adapter = fakeAdapter({ id: 'agent2api', ...sampleTopology('a') });
    hub.register(adapter);
    hub.refresh();
    assert.equal(hub.snapshot().summary.channels, 2);
    adapter.snapshot = () => Promise.resolve(sampleTopology('a'));
    hub.refresh();
    assert.equal(hub.snapshot().summary.channels, 2, '异步快照不能把上一份冲掉');
    assert.match(hub.accessInfo()[0].error, /同步返回/);
});

test('注册同 id 新适配器：清掉上一版的成功快照，不拿旧拓扑兜底', () => {
    // 热重载会用同 id 重新 register。上一版的 lastGood 若留着，新版第一次快照失败
    // 会「沿用」上一版的渠道 / 账号 / 池组，选路按已经换掉的上游拓扑派单。
    const hub = createAccessHub();
    hub.register(fakeAdapter({ id: 'agent2api', ...sampleTopology('a') }));
    hub.refresh();
    assert.equal(hub.snapshot().summary.channels, 2);
    const replacement = fakeAdapter({ id: 'agent2api', channels: [], accounts: [], models: [], pools: [] });
    replacement.snapshot = () => {
        throw new Error('新版还没准备好');
    };
    hub.register(replacement);
    hub.refresh();
    assert.equal(hub.snapshot().summary.channels, 0, '不能沿用上一版适配器的快照');
    assert.match(hub.accessInfo()[0].error, /新版还没准备好/);
});

test('注销接入：缓存一并清掉，重新注册后不沿用已注销那家的拓扑', () => {
    const hub = createAccessHub();
    hub.register(fakeAdapter({ id: 'agent2api', ...sampleTopology('a') }));
    hub.refresh();
    assert.equal(hub.unregister('agent2api'), true);
    hub.refresh();
    assert.equal(hub.snapshot().summary.channels, 0);
    const reborn = fakeAdapter({ id: 'agent2api' });
    reborn.snapshot = () => {
        throw new Error('重启失败');
    };
    hub.register(reborn);
    hub.refresh();
    assert.equal(hub.snapshot().summary.channels, 0);
});

test('同步一轮：调用适配器 sync 后刷新视图', async () => {
    let synced = 0;
    const hub = createAccessHub();
    const adapter = fakeAdapter({ id: 'agent2api', ...sampleTopology('a') });
    adapter.sync = () => {
        synced += 1;
    };
    hub.register(adapter);
    await hub.syncAll('test');
    assert.equal(synced, 1);
    assert.equal(hub.snapshot().summary.channels, 2);
});

test('余额区间限制闸：balanceGate 给 blocked 的号不可路由（跨接入通用）', () => {
    const calls = [];
    const hub = createAccessHub({
        balanceGate: (account, usage) => {
            calls.push({ id: account.id, usage });
            // 这个接入的规则：读数 200 没到上限 → 攒分中
            if (account.accessId !== 'workbuddy2api') {
                return null;
            }
            return { enabled: true, blocked: account.id === 'w-acc-1', armed: false, floor: 500, ceil: 3000 };
        }
    });
    hub.register(fakeAdapter({
        id: 'workbuddy2api',
        kind: 'workbuddy2api',
        channels: [{ id: 'wb', label: 'WorkBuddy 账号池', familyKey: 'wb' }],
        accounts: [
            {
                id: 'w-acc-1',
                channelId: 'wb',
                status: 'active',
                usage: { at: 1, windows: [{ window: 'Credits', remaining: 200 }] }
            },
            {
                id: 'w-acc-2',
                channelId: 'wb',
                status: 'active',
                usage: { at: 1, windows: [{ window: 'Credits', remaining: 3500 }] }
            }
        ],
        models: [{ id: 'm1', channelId: 'wb', capabilities: { maxInputTokens: 1000, maxOutputTokens: 100 } }],
        pools: [{
            id: 'pool',
            name: 'wb 池',
            members: [{ channelId: 'wb', model: 'm1', accounts: ['w-acc-1', 'w-acc-2'] }]
        }]
    }));
    hub.refresh();
    const snapshot = hub.snapshot();
    const blockedAccount = snapshot.accounts.find(item => item.id === 'w-acc-1');
    const armedAccount = snapshot.accounts.find(item => item.id === 'w-acc-2');
    assert.equal(blockedAccount.balanceRange.blocked, true);
    assert.equal(blockedAccount.limitedReason, 'balanceRange');
    assert.equal(armedAccount.balanceRange.blocked, false);
    // 区间闸在 isAccountRoutable 里生效：攒分中的号不可选
    assert.equal(hub.isAccountRoutable(blockedAccount), false);
    assert.equal(hub.isAccountRoutable(armedAccount), true);
    // balanceGate 被调用且拿到了 usage
    assert.equal(calls.length, 2);
    assert.equal(calls.every(item => item.usage && item.usage.windows), true);
});
