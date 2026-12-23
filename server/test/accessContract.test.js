import test from 'node:test';
import assert from 'node:assert/strict';
import {
    assertAdapter,
    emptySnapshot,
    normalizeAccount,
    normalizeCapabilities,
    normalizeModel,
    normalizePool,
    normalizeSnapshot
} from '../src/access/contract.js';

const META = { accessId: 'agent2api', kind: 'agent2api', label: 'Agent2API' };

/** 最小合法快照：三个渠道 / 两个账号 / 两个模型 / 一个池组 */
function sampleSnapshot() {
    return {
        syncedAt: 100,
        health: { ok: true, version: 'v1' },
        channels: [
            { id: 'raccoon', label: '小浣熊' },
            { id: 'trae', label: 'Trae' }
        ],
        accounts: [
            { id: 'acc-1', channelId: 'raccoon', status: 'active', capabilities: ['m1'] },
            { id: 'acc-2', channelId: 'trae', status: 'limited', capabilities: ['m2'] }
        ],
        models: [
            {
                id: 'm1',
                channelId: 'raccoon',
                capabilities: { maxInputTokens: 1000, maxOutputTokens: 100, supportsToolCall: true }
            },
            { id: 'm2', channelId: 'trae', enabled: false }
        ],
        pools: [
            {
                id: 'pool-1',
                name: '默认池',
                members: [
                    { channelId: 'raccoon', model: 'm1', accounts: ['acc-1'], maxTier: 2, gatewayOrder: 1 }
                ]
            }
        ]
    };
}

test('快照归一：合法条目全保留，能力位补默认值', () => {
    const snapshot = normalizeSnapshot(sampleSnapshot(), META);
    assert.equal(snapshot.channels.length, 2);
    assert.equal(snapshot.accounts.length, 2);
    assert.equal(snapshot.models.length, 2);
    assert.equal(snapshot.pools.length, 1);
    assert.deepEqual(snapshot.issues, []);
    assert.equal(snapshot.accounts[0].routable, true);
    assert.equal(snapshot.accounts[1].routable, false);
    assert.deepEqual(snapshot.models[1].capabilities, {
        maxInputTokens: 0,
        maxOutputTokens: 0,
        supportsImages: false,
        supportsToolCall: false,
        supportsReasoning: false
    });
});

test('孤儿账号 / 孤儿模型 / 重复渠道：跳过并记 issues，不抛错', () => {
    const raw = sampleSnapshot();
    raw.channels.push({ id: 'raccoon', label: '重复' });
    raw.accounts.push({ id: 'acc-x', channelId: 'ghost', status: 'active' });
    raw.models.push({ id: 'm-x', channelId: 'ghost' });
    const snapshot = normalizeSnapshot(raw, META);
    assert.equal(snapshot.channels.length, 2);
    assert.equal(snapshot.accounts.length, 2);
    assert.equal(snapshot.models.length, 2);
    assert.ok(snapshot.issues.some(text => text.includes('渠道重复')));
    assert.ok(snapshot.issues.some(text => text.includes('acc-x')));
    assert.ok(snapshot.issues.some(text => text.includes('m-x')));
});

test('池组成员渠道不存在时丢弃该成员；全丢则整个池组不保留', () => {
    const raw = sampleSnapshot();
    raw.pools[0].members.push({ channelId: 'ghost', model: 'm1', accounts: ['acc-1'] });
    const snapshot = normalizeSnapshot(raw, META);
    assert.equal(snapshot.pools[0].members.length, 1);
    // 能力位缺失要保留 null，scheduler 靠它走 noCapability 淘汰
    assert.equal(snapshot.pools[0].members[0].capabilities, null);
    const emptyPool = normalizePool({ id: 'p', members: [{ channelId: 'ghost', model: 'm' }] }, new Set(['raccoon']));
    assert.equal(emptyPool, null);
});

test('账号状态归一：未知状态词收敛成 unknown，缺省 routable=false', () => {
    const account = normalizeAccount({ id: 'a', channelId: 'c', status: 'needs_relogin' });
    assert.equal(account.status, 'unknown');
    assert.equal(account.routable, false);
});

test('额度未知保持 null：null / 空串不能折成 0', () => {
    const account = normalizeAccount({
        id: 'a',
        channelId: 'c',
        status: 'active',
        balance: { remaining: null, unlimited: false },
        quotas: [
            { model: 'm1', remaining: null, used: null, total: null },
            { model: 'm2', remaining: '', used: '', total: '' }
        ]
    });
    assert.equal(account.balance.remaining, null);
    assert.equal(account.quotas[0].remaining, null);
    assert.equal(account.quotas[1].remaining, null);
});

test('账号内核门卫字段：冷却 / 凭证 / 过期 / 重登都补齐旧字段名', () => {
    const account = normalizeAccount({
        id: 'a',
        channelId: 'c',
        status: 'active',
        coolingUntil: 123,
        hasCredentials: false,
        expiresAt: Date.now() + 100000
    });
    assert.equal(account.coolingUntil, 123);
    assert.equal(account.cooldownUntil, 123);
    assert.equal(account.hasCredentials, false);
    assert.equal(account.expiresAt > Date.now(), true);
    assert.equal(account.needsRelogin, false);
    assert.equal(account.enabled, true);
    // 凭证缺失不直接判 routable=false，交给 channelState 门卫给出准确原因
    assert.equal(account.routable, true);
});

test('模型能力位：只认布尔与数字，字符串 true 不算', () => {
    const model = normalizeModel({
        id: 'm',
        channelId: 'c',
        capabilities: { supportsToolCall: 'true', maxInputTokens: '100' }
    });
    assert.equal(model.capabilities.supportsToolCall, false);
    assert.equal(model.capabilities.maxInputTokens, 100);
});

test('能力位归一：未知键丢弃，缺省全 false', () => {
    const caps = normalizeCapabilities({ singleAccount: true, unknown: true });
    assert.equal(caps.singleAccount, true);
    assert.equal(caps.catalog, false);
    assert.equal('unknown' in caps, false);
});

test('空快照：形状完整，可安全参与合并', () => {
    const snapshot = emptySnapshot(META);
    assert.equal(snapshot.accessId, 'agent2api');
    assert.deepEqual(snapshot.channels, []);
    assert.deepEqual(snapshot.accounts, []);
    assert.deepEqual(snapshot.models, []);
    assert.deepEqual(snapshot.pools, []);
});

test('适配器契约：缺 snapshot / resolveTarget、id 非法、kind 不是非空串都拒绝注册', () => {
    assert.throws(() => assertAdapter(null), /必须是对象/);
    assert.throws(() => assertAdapter({ id: 'A', kind: 'agent2api', resolveTarget() {}, snapshot() {} }), /id 不合法/);
    assert.throws(() => assertAdapter({ id: 'a', kind: '', resolveTarget() {}, snapshot() {} }), /kind 必须是非空字符串/);
    // kind 只要求非空串；「这个类型有没有登记适配器」由 access/registry.js 的 createAccessAdapter 把关
    assert.doesNotThrow(() => assertAdapter({ id: 'a', kind: 'whatever', resolveTarget() {}, snapshot() {} }));
    assert.throws(() => assertAdapter({ id: 'a', kind: 'agent2api', resolveTarget() {} }), /缺少 snapshot/);
    assert.throws(() => assertAdapter({ id: 'a', kind: 'agent2api', snapshot() {} }), /缺少 resolveTarget/);
    assert.doesNotThrow(() => assertAdapter({ id: 'a', kind: 'agent2api', resolveTarget() {}, snapshot() {} }));
});

test('余额区间限制字段：balanceRange / limitedReason 原样透传，缺省为 null / 空串', () => {
    const withRange = normalizeAccount({
        id: 'a',
        channelId: 'c',
        status: 'active',
        balanceRange: { enabled: true, blocked: true, armed: false, floor: 100, ceil: 1000, remaining: 300 },
        limitedReason: 'balanceRange'
    });
    assert.equal(withRange.balanceRange.blocked, true);
    assert.equal(withRange.balanceRange.ceil, 1000);
    assert.equal(withRange.limitedReason, 'balanceRange');
    const without = normalizeAccount({ id: 'b', channelId: 'c', status: 'active' });
    assert.equal(without.balanceRange, null);
    assert.equal(without.limitedReason, '');
});
