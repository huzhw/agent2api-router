import test from 'node:test';
import assert from 'node:assert/strict';
import { createChannelState } from '../src/channelState.js';

/** 测试用路由参数：只给锁相关项，其余走默认。 */
const routing = {
    switchLockSec: 180,
    rateLimitEscalateWindowSec: 3600,
    rateLimitEscalateCount: 5
};

test('锁聚合：账号冷却 / 渠道退避 / 换号锁 / 特性 / 条目 / 429 计数全部出现在快照里', () => {
    const state = createChannelState({ routing });
    const now = Date.now();

    state.cooldownAccount('lobsterai', 'acct-1', 4 * 3600, '40302 风控（锁号+冻渠道）', now);
    state.backoffChannel('trae', 2 * 3600, '40302 风控（锁号+冻渠道）', now);
    state.blockFeature('autoclaw', 'acct-2', 'tools', 3600, '403 特性限制（不支持工具）', now);
    state.excludeModel('qwenwork', 'glm-5.3-flash', 60, 'route_empty 条目排除', now);
    state.noteRateLimit('dumate', 'acct-3', now);

    // 换号锁：换号成功后 completeSwitch 才上锁（beginSwitch 只是占住切换位）
    state.beginSwitch('loomy', now);
    state.completeSwitch('loomy', 'acct-4', now);

    const locks = [];
    for (const channel of state.snapshot(now)) {
        for (const item of channel.cooldowns ?? []) {
            locks.push({ type: 'accountCooldown', provider: channel.provider, until: item.until, reason: item.reason });
        }
        if (channel.channelCooldownUntil > now) {
            locks.push({ type: 'channelBackoff', provider: channel.provider, reason: channel.channelCooldownReason });
        }
        if (channel.switchLocked) {
            locks.push({ type: 'switchLock', provider: channel.provider });
        }
    }
    const restrictions = state.restrictions(now);
    for (const item of restrictions.features ?? []) {
        locks.push({ type: 'featureBlock', provider: item.provider, reason: item.reason });
    }
    for (const item of restrictions.models ?? []) {
        locks.push({ type: 'modelExclusion', provider: item.provider, reason: item.reason });
    }
    for (const strike of state.rateLimitStrikesSnapshot(now)) {
        locks.push({ type: 'rateLimitStrikes', provider: strike.provider, strikes: strike.strikes });
    }

    const byType = {};
    for (const lock of locks) {
        byType[lock.type] = (byType[lock.type] ?? 0) + 1;
    }
    assert.equal(byType.accountCooldown, 1, '账号冷却 1 条');
    assert.equal(byType.channelBackoff, 1, '渠道退避 1 条');
    assert.equal(byType.switchLock, 1, '换号锁 1 条');
    assert.equal(byType.featureBlock, 1, '特性限制 1 条');
    assert.equal(byType.modelExclusion, 1, '条目排除 1 条');
    assert.deepEqual(byType.rateLimitStrikes, 1, '429 计数 1 条');
    // 原因随锁记录，不再靠页面按剩余时长猜
    assert.equal(locks.find(lock => lock.type === 'accountCooldown').reason, '40302 风控（锁号+冻渠道）');
    assert.equal(locks.find(lock => lock.type === 'channelBackoff').reason, '40302 风控（锁号+冻渠道）');
    assert.equal(locks.find(lock => lock.type === 'featureBlock').reason, '403 特性限制（不支持工具）');
    assert.equal(locks.find(lock => lock.type === 'modelExclusion').reason, 'route_empty 条目排除');
});

test('锁聚合：rateLimitStrikesSnapshot 带窗口与阈值，过期条目不出现', () => {
    const state = createChannelState({ routing });
    const now = Date.now();
    // 撞两次（间隔 1 秒模拟）
    state.noteRateLimit('catpaw', 'acct-9', now - 1000);
    state.noteRateLimit('catpaw', 'acct-9', now);
    const list = state.rateLimitStrikesSnapshot(now);
    const hit = list.find(item => item.provider === 'catpaw' && item.accountId === 'acct-9');
    assert.ok(hit, '窗口内的号应出现');
    assert.equal(hit.strikes, 2);
    assert.equal(hit.threshold, 5);
    assert.equal(hit.windowSec, 3600);

    // 窗口外（2 小时前）的记录不算
    const later = now + 2 * 3600 * 1000;
    assert.equal(state.rateLimitStrikesSnapshot(later).length, 0, '窗口过期后应清零');
});

test('锁聚合：过期冷却不出现在 snapshot（快照顺手清理）', () => {
    const state = createChannelState({ routing });
    const now = Date.now();
    state.cooldownAccount('lobsterai', 'acct-exp', 60, '', now - 120000);
    const channel = state.snapshot(now).find(item => item.provider === 'lobsterai');
    assert.equal(channel.cooldowns.length, 0, '已过期的冷却不应出现');
});
