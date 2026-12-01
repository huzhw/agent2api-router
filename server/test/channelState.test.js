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

/**
 * 429 升级锁号（2026-12-01）：窗口内反复撞限流 = 结构性不够用，升级成长时间锁，
 * 不再每 5 分钟试一次撞一整天（商汤 TPM/RPM 就是这种）。
 */
test('429 升级：窗口内撞满阈值才升级，升级后计数清零', () => {
    const state = createChannelState({
        routing: { rateLimitEscalateCount: 3, rateLimitEscalateWindowSec: 3600, rateLimitEscalateBlockSec: 21600 }
    });
    const now = Date.now();
    assert.deepEqual(state.noteRateLimit('p', 'a', now), { strikes: 1, escalated: false });
    assert.deepEqual(state.noteRateLimit('p', 'a', now + 1000), { strikes: 2, escalated: false });
    assert.deepEqual(state.noteRateLimit('p', 'a', now + 2000), { strikes: 3, escalated: true });
    // 升级后从头数，锁到期再撞满一个窗口才会再升级
    assert.deepEqual(state.noteRateLimit('p', 'a', now + 3000), { strikes: 1, escalated: false });
});

test('429 升级：窗口外的旧记录不算数', () => {
    const state = createChannelState({
        routing: { rateLimitEscalateCount: 3, rateLimitEscalateWindowSec: 60 }
    });
    const now = Date.now();
    state.noteRateLimit('p', 'a', now);
    state.noteRateLimit('p', 'a', now + 1000);
    // 第三条落在窗口外：前两条早过期，这条只算第一次
    assert.deepEqual(state.noteRateLimit('p', 'a', now + 61000), { strikes: 1, escalated: false });
});

test('429 升级：按号分开数，不串号和渠道', () => {
    const state = createChannelState({
        routing: { rateLimitEscalateCount: 2, rateLimitEscalateWindowSec: 3600 }
    });
    const now = Date.now();
    state.noteRateLimit('p', 'a1', now);
    state.noteRateLimit('p', 'a2', now);
    assert.equal(state.noteRateLimit('p', 'a2', now + 1).escalated, true, 'a2 撞满两次才升级');
    assert.equal(state.rateLimitStrikesOf('p', 'a1', now + 1), 1, 'a1 只撞过一次');
    assert.equal(state.rateLimitStrikesOf('q', 'a1', now + 1), 0, '别的渠道不算');
});

test('429 升级：阈值配 0 等于关掉，永远不升级', () => {
    const state = createChannelState({
        routing: { rateLimitEscalateCount: 0, rateLimitEscalateWindowSec: 3600 }
    });
    const now = Date.now();
    for (let i = 0; i < 20; i += 1) {
        assert.equal(state.noteRateLimit('p', 'a', now + i).escalated, false);
    }
});

test('换号锁兜底：switchLockSec 没配时用 DEFAULTS（180 秒），不再是写死的 20', () => {
    const state = createChannelState({ routing: {} });
    const now = Date.now();
    state.activate('p', 'a1', now);
    const snapshotRow = state.snapshot(now).find(row => row.provider === 'p');
    // 兜底 180 秒：锁应落在 now+180s 附近（容差 2 秒）
    const expected = now + 180 * 1000;
    assert.ok(
        Math.abs(snapshotRow.switchLockUntil - expected) <= 2000,
        `锁兜底应为 180s：实际 ${snapshotRow.switchLockUntil - now}ms`
    );
});

test('换号锁兜底：switchLockSec 配了非数字也回 DEFAULTS，配 0 照用 0', () => {
    const bad = createChannelState({ routing: { switchLockSec: null } });
    const now = Date.now();
    bad.activate('p', 'a1', now);
    const row = bad.snapshot(now).find(item => item.provider === 'p');
    assert.ok(
        Math.abs(row.switchLockUntil - (now + 180 * 1000)) <= 2000,
        'null 兜底到 DEFAULTS 180s'
    );

    const zero = createChannelState({ routing: { switchLockSec: 0 } });
    zero.activate('p', 'a1', now);
    const zeroRow = zero.snapshot(now).find(item => item.provider === 'p');
    assert.equal(zeroRow.switchLockUntil, now, '显式 0 是合法配置（关掉锁），不能兜底');
});
