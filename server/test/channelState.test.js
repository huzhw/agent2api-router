import test from 'node:test';
import assert from 'node:assert/strict';
import { createChannelState } from '../src/channelState.js';

/** 测试用路由参数 */
const config = { routing: { switchLockSec: 20 } };

test('账号门卫：按顺序给出卡在哪道门', () => {
    const state = createChannelState(config);
    assert.equal(state.accountBlockReason(null), 'missing');
    assert.equal(state.accountBlockReason({ id: 'a', provider: 'p', enabled: false }), 'disabled');
    assert.equal(state.accountBlockReason({ id: 'a', provider: 'p', hasCredentials: false }), 'noCredentials');
    assert.equal(state.accountBlockReason({ id: 'a', provider: 'p', needsRelogin: true }), 'needsRelogin');
    assert.equal(state.accountBlockReason({ id: 'a', provider: 'p', expiresAt: Date.now() - 1000 }), 'expired');
    assert.equal(state.accountBlockReason({ id: 'a', provider: 'p', coolingUntil: Date.now() + 60000 }), 'gatewayCooling');
    assert.equal(state.accountBlockReason({ id: 'a', provider: 'p' }), null);
});

test('本侧冷却：只延长不缩短', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.cooldownAccount('p', 'a', 60, now);
    const first = state.accountCooldownUntil('p', 'a');
    state.cooldownAccount('p', 'a', 10, now);
    assert.equal(state.accountCooldownUntil('p', 'a'), first, '更短的冷却不该覆盖');
    state.cooldownAccount('p', 'a', 120, now);
    assert.ok(state.accountCooldownUntil('p', 'a') > first);
});

test('特性标记：只挡指定特性，不误伤别的号与别的渠道', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.blockFeature('p', 'a1', 'tools', 60, now);
    assert.equal(state.isFeatureBlocked('p', 'a1', 'tools', now), true);
    assert.equal(state.isFeatureBlocked('p', 'a2', 'tools', now), false);
    assert.equal(state.isFeatureBlocked('q', 'a1', 'tools', now), false);
    assert.equal(state.isFeatureBlocked('p', 'a1', 'vision', now), false);
    // 过期后自动失效
    assert.equal(state.isFeatureBlocked('p', 'a1', 'tools', now + 61000), false);
});

test('模型条目排除：只挡这个渠道的这个模型', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.excludeModel('p', 'm1', 60, now);
    assert.equal(state.isModelExcluded('p', 'm1', now), true);
    assert.equal(state.isModelExcluded('p', 'm2', now), false);
    assert.equal(state.isModelExcluded('q', 'm1', now), false);
    assert.equal(state.isModelExcluded('p', 'm1', now + 61000), false);
});

test('换号状态机：要先清空在飞才能换，换完带锁', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.activate('p', 'a1', now);
    assert.equal(state.isSwitchLocked('p', now + 1000), true, '首次激活也带锁');

    // 锁释放 + 在飞清零 → 可以开始换号
    const later = now + 25000;
    assert.equal(state.beginSwitch('p', later), true);
    assert.equal(state.isSwitching('p'), true);
    assert.equal(state.beginSwitch('p', later), false, '换号中不能重复开始');
    state.completeSwitch('p', 'a2', later);
    assert.equal(state.stateOf('p').activeAccountId, 'a2');
    assert.equal(state.isSwitching('p'), false);
    assert.equal(state.isSwitchLocked('p', later + 1000), true);
});

test('在飞计数：钳位、抢不到返回 false', () => {
    const state = createChannelState(config);
    assert.equal(state.tryAcquire('p', 2), true);
    assert.equal(state.tryAcquire('p', 2), true);
    assert.equal(state.tryAcquire('p', 2), false);
    state.release('p');
    state.release('p');
    state.release('p');
    assert.equal(state.stateOf('p').inFlight, 0, '释放到 0 就不再往下减');
});

test('限制快照：只列还在生效的条目', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.blockFeature('p', 'a1', 'tools', 60, now);
    state.excludeModel('p', 'm1', 60, now);
    const snapshot = state.restrictions(now);
    assert.equal(snapshot.features.length, 1);
    assert.equal(snapshot.models.length, 1);
    const expired = state.restrictions(now + 61000);
    assert.equal(expired.features.length, 0);
    assert.equal(expired.models.length, 0);
});
