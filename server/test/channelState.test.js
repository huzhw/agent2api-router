import test from 'node:test';
import assert from 'node:assert/strict';
import { createChannelState } from '../src/channelState.js';
import { ROUTING_DURATION_DEFAULTS } from '../../shared/failureDurations.js';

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
    state.cooldownAccount('p', 'a', 60, '429 限流', now);
    const first = state.accountCooldownUntil('p', 'a');
    state.cooldownAccount('p', 'a', 10, '429 限流', now);
    assert.equal(state.accountCooldownUntil('p', 'a'), first, '更短的冷却不该覆盖');
    state.cooldownAccount('p', 'a', 120, '429 升级锁号', now);
    assert.ok(state.accountCooldownUntil('p', 'a') > first);
});

test('出口级冷却：同出口的兄弟号一起锁，别的号不受影响', () => {
    const state = createChannelState(config);
    const now = Date.now();
    // 渠道 p 的出口 direct 上有 a1 / a2；另一个出口上的 a3 不在同一组
    state.cooldownAccount('p', 'a1', 60, '429 限流', now, { egress: 'direct', siblings: ['a2'] });
    assert.ok(state.accountCooldownUntil('p', 'a1') > now, '被拒的号本身要锁');
    assert.ok(state.accountCooldownUntil('p', 'a2') > now, '同出口的兄弟号一起锁');
    assert.equal(state.accountCooldownUntil('p', 'a3'), 0, '不在同出口的号不受影响');
    // 快照带出口与连带旁注（锁页展示用）
    const snap = state.snapshot(now).find(channel => channel.provider === 'p');
    const primary = snap.cooldowns.find(item => item.accountId === 'a1');
    const sibling = snap.cooldowns.find(item => item.accountId === 'a2');
    assert.equal(primary.egress, 'direct');
    assert.deepEqual(primary.siblings, []);
    assert.equal(sibling.egress, 'direct', '兄弟号也记出口，页面能看出是连带锁');
    assert.deepEqual(sibling.siblings, ['a1']);
});

test('出口级冷却：不传选项时退化为只锁该号（老调用方不受影响）', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.cooldownAccount('p', 'a1', 60, '429 限流', now);
    assert.ok(state.accountCooldownUntil('p', 'a1') > now);
    assert.equal(state.accountCooldownUntil('p', 'a2'), 0);
    const snap = state.snapshot(now).find(channel => channel.provider === 'p');
    assert.equal(snap.cooldowns.find(item => item.accountId === 'a1').egress, '');
});

test('出口级冷却：恢复三段键（渠道 + 出口 + 号）后出口旁注保留', () => {
    const state = createChannelState(config);
    const now = Date.now();
    const restored = state.restoreFromPersistence([
        { kind: 'cool', parts: ['p', 'direct', 'a1'], value: { until: now + 60000, reason: '429 限流' } }
    ], now);
    assert.equal(restored, 1);
    assert.ok(state.accountCooldownUntil('p', 'a1') > now);
    const snap = state.snapshot(now).find(channel => channel.provider === 'p');
    assert.equal(snap.cooldowns.find(item => item.accountId === 'a1').egress, 'direct');
});

test('特性标记：只挡指定特性，不误伤别的号与别的渠道', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.blockFeature('p', 'a1', 'tools', 60, '403 特性限制', now);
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
    state.excludeModel('p', 'm1', 60, 'route_empty 条目排除', now);
    assert.equal(state.isModelExcluded('p', 'm1', now), true);
    assert.equal(state.isModelExcluded('p', 'm2', now), false);
    assert.equal(state.isModelExcluded('q', 'm1', now), false);
    assert.equal(state.isModelExcluded('p', 'm1', now + 61000), false);
});

test('号×模型排除：只挡这个号在这个模型上，同号其他模型与同渠道其他号照常', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.excludeAccountModel('p', 'a1', 'm1', 60, '403 号×模型权限受限', now);
    assert.equal(state.isAccountModelExcluded('p', 'a1', 'm1', now), true);
    assert.equal(state.isAccountModelExcluded('p', 'a1', 'm2', now), false, '同号其他模型照常');
    assert.equal(state.isAccountModelExcluded('p', 'a2', 'm1', now), false, '同渠道其他号照常');
    assert.equal(state.isAccountModelExcluded('q', 'a1', 'm1', now), false, '别的渠道不受影响');
    assert.equal(state.isAccountModelExcluded('p', 'a1', 'm1', now + 61000), false, '到期自动恢复');
    // 与「渠道 × 模型」排除是两张表，互不影响
    assert.equal(state.isModelExcluded('p', 'm1', now), false);
});

test('号×模型排除：只延长不缩短，原因随锁记录', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.excludeAccountModel('p', 'a1', 'm1', 60, '短排除', now);
    state.excludeAccountModel('p', 'a1', 'm1', 3600, '长排除', now);
    const snapshot = state.restrictions(now);
    const hit = snapshot.accountModels.find(item => item.provider === 'p' && item.accountId === 'a1');
    assert.equal(hit.reason, '长排除', '更长的排除带更新原因');
    assert.ok(hit.until > now + 60000, `到期时间 ${hit.until}`);
    assert.equal(snapshot.accountModels.length, 1);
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

test('换号锁优先级最高（02-15）：beginSwitch 不接收绕锁参数，锁期内塞 bypassLock 也不放行', () => {
    const state = createChannelState({ routing: { switchLockSec: 900 } });
    const now = Date.now();
    state.activate('p', 'a1', now);
    const lockUntil = state.stateOf('p').switchLockUntil;
    // 故意传第三个参数尝试绕锁：函数签名不收 options，锁期内一律拒绝
    assert.equal(state.beginSwitch('p', now + 1000, { bypassLock: true }), false, '锁期内传 bypassLock 也换不了号');
    assert.equal(state.stateOf('p').switching, false, '被拒后不能残留换号进行中标记');
    assert.equal(state.stateOf('p').switchLockUntil, lockUntil, '锁到期时间不被改动');
    assert.equal(state.stateOf('p').activeAccountId, 'a1');
    // 锁到期后正常放行
    assert.equal(state.beginSwitch('p', lockUntil + 1, { bypassLock: false }), true, '锁到期后正常拿锁换号');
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
    state.blockFeature('p', 'a1', 'tools', 60, '403 特性限制', now);
    state.excludeModel('p', 'm1', 60, 'route_empty 条目排除', now);
    const snapshot = state.restrictions(now);
    assert.equal(snapshot.features.length, 1);
    assert.equal(snapshot.models.length, 1);
    assert.equal(snapshot.features[0].reason, '403 特性限制', '特性限制原因随锁记录');
    assert.equal(snapshot.models[0].reason, 'route_empty 条目排除', '条目排除原因随锁记录');
    const expired = state.restrictions(now + 61000);
    assert.equal(expired.features.length, 0);
    assert.equal(expired.models.length, 0);
});

/**
 * 上锁原因：锁的时候一起记（2026-12-01），Redis 恢复兼容旧格式（纯数字无原因）。
 */
test('上锁原因：快照带出，恢复兼容新旧两种值', () => {
    const testConfig = { routing: {} };
    const state = createChannelState(testConfig);
    const now = Date.now();
    state.cooldownAccount('p', 'a', 600, '429 升级锁号：窗口内第 5 次限流', now);
    state.backoffChannel('q', 120, '5xx 上游故障', now);

    const channel = state.snapshot(now).find(item => item.provider === 'p');
    assert.equal(channel.cooldowns[0].reason, '429 升级锁号：窗口内第 5 次限流');
    assert.equal(channel.cooldowns[0].at, now);
    const backoff = state.snapshot(now).find(item => item.provider === 'q');
    assert.equal(backoff.channelCooldownReason, '5xx 上游故障');

    // 恢复兼容：新格式 { until, reason } 与旧格式纯数字都能灌回来
    const fresh = createChannelState(testConfig);
    fresh.restoreFromPersistence([
        { kind: 'cool', parts: ['p', 'a'], value: { until: now + 60000, reason: '40302 风控（锁号+冻渠道）' } },
        { kind: 'cool', parts: ['p', 'b'], value: now + 60000 },
        { kind: 'chan', parts: ['q'], value: { until: now + 60000, reason: '40302 风控（锁号+冻渠道）' } },
        { kind: 'feat', parts: ['p', 'a', 'tools'], value: { until: now + 60000, reason: '403 特性限制（不支持工具）' } },
        { kind: 'mexcl', parts: ['p', 'm1'], value: { until: now + 60000, reason: 'route_empty 条目排除' } }
    ], now);
    const restored = fresh.snapshot(now).find(item => item.provider === 'p');
    assert.equal(restored.cooldowns.find(item => item.accountId === 'a').reason, '40302 风控（锁号+冻渠道）');
    assert.equal(restored.cooldowns.find(item => item.accountId === 'b').reason, '', '旧格式没有原因，留空让页面回落推断');
    assert.equal(fresh.snapshot(now).find(item => item.provider === 'q').channelCooldownReason, '40302 风控（锁号+冻渠道）');
    const restrictions = fresh.restrictions(now);
    assert.equal(restrictions.features[0].reason, '403 特性限制（不支持工具）');
    assert.equal(restrictions.models[0].reason, 'route_empty 条目排除');
});

/**
 * 429 升级锁号：多个号一起撞限流 = 渠道结构性不够用，升级成长时间锁；
 * 单个号反复撞只是它自己被限流，按上游给的恢复时间冷却即可（不升级）。
 */
test('429 升级：撞满次数且涉及多个号才升级，升级后计数清零', () => {
    const state = createChannelState({
        routing: {
            rateLimitEscalateCount: 3,
            rateLimitEscalateAccounts: 2,
            rateLimitEscalateSameAccountCount: 0,
            rateLimitEscalateWindowSec: 3600,
            rateLimitEscalateBlockSec: 21600
        }
    });
    const now = Date.now();
    assert.deepEqual(state.noteRateLimit('p', 'a1', now), { strikes: 1, accounts: 1, escalated: false, accountThreshold: 2, accountPoolSize: 0 });
    // 第二个号撞：次数够 3 了但只涉及 2 个号 → 升级
    assert.deepEqual(state.noteRateLimit('p', 'a2', now + 1000), { strikes: 2, accounts: 2, escalated: false, accountThreshold: 2, accountPoolSize: 0 });
    assert.deepEqual(state.noteRateLimit('p', 'a2', now + 2000), { strikes: 3, accounts: 2, escalated: true, accountThreshold: 2, accountPoolSize: 0 });
    // 升级后从头数，锁到期再撞满一次窗口才会再升级
    assert.deepEqual(state.noteRateLimit('p', 'a1', now + 3000), { strikes: 1, accounts: 1, escalated: false, accountThreshold: 2, accountPoolSize: 0 });
});

test('429 升级：同一个号反复撞不升级（单号被限流只冷却该号）', () => {
    const state = createChannelState({
        routing: {
            rateLimitEscalateCount: 3,
            rateLimitEscalateAccounts: 2,
            rateLimitEscalateSameAccountCount: 0,
            rateLimitEscalateWindowSec: 3600
        }
    });
    const now = Date.now();
    // 同一个号撞 5 次：次数早过 3，但只涉及 1 个号 → 一直不升级
    for (let i = 0; i < 5; i += 1) {
        assert.equal(state.noteRateLimit('p', 'a1', now + i * 1000).escalated, false);
    }
    assert.equal(state.rateLimitStrikesOf('p', now + 5000), 5, '次数照常累计（页面看得到）');
});

test('429 升级：单号兜底——同一个号自己撞满兜底次数也升级', () => {
    const state = createChannelState({
        routing: {
            rateLimitEscalateCount: 3,
            rateLimitEscalateAccounts: 2,
            rateLimitEscalateSameAccountCount: 6,
            rateLimitEscalateWindowSec: 3600
        }
    });
    const now = Date.now();
    for (let i = 0; i < 5; i += 1) {
        assert.equal(state.noteRateLimit('p', 'a1', now + i * 1000).escalated, false);
    }
    // 第 6 次：同一个号自己撞满兜底 → 升级
    assert.equal(state.noteRateLimit('p', 'a1', now + 5000).escalated, true);
});

test('429 升级：账号数阈值配 0 = 不看账号数，退回按渠道累计的老口径', () => {
    const state = createChannelState({
        routing: {
            rateLimitEscalateCount: 3,
            rateLimitEscalateAccounts: 0,
            rateLimitEscalateSameAccountCount: 0,
            rateLimitEscalateWindowSec: 3600
        }
    });
    const now = Date.now();
    state.noteRateLimit('p', 'a1', now);
    state.noteRateLimit('p', 'a1', now + 1000);
    assert.equal(state.noteRateLimit('p', 'a1', now + 2000).escalated, true, '单号撞 3 次也升级（老口径）');
});

test('429 升级：超出统计时长的旧记录不算数', () => {
    const state = createChannelState({
        routing: {
            rateLimitEscalateCount: 3,
            rateLimitEscalateAccounts: 2,
            rateLimitEscalateSameAccountCount: 0,
            rateLimitEscalateWindowSec: 60
        }
    });
    const now = Date.now();
    state.noteRateLimit('p', 'a1', now);
    state.noteRateLimit('p', 'a2', now + 1000);
    // 第三条落在统计时长外：前两条早过期，这条只算第一次
    assert.deepEqual(state.noteRateLimit('p', 'a1', now + 61000), { strikes: 1, accounts: 1, escalated: false, accountThreshold: 2, accountPoolSize: 0 });
});

test('429 升级：按渠道族累计，同族不同账号合并计数', () => {
    const state = createChannelState({
        routing: {
            rateLimitEscalateCount: 2,
            rateLimitEscalateAccounts: 2,
            rateLimitEscalateSameAccountCount: 0,
            rateLimitEscalateWindowSec: 3600
        }
    });
    const now = Date.now();
    // 渠道 p：第一个号撞一次，30 分钟后换号再撞一次 —— 2 次且 2 个号 → 升级
    assert.deepEqual(state.noteRateLimit('p', 'a1', now), { strikes: 1, accounts: 1, escalated: false, accountThreshold: 2, accountPoolSize: 0 });
    assert.deepEqual(
        state.noteRateLimit('p', 'a2', now + 30 * 60 * 1000),
        { strikes: 2, accounts: 2, escalated: true, accountThreshold: 2, accountPoolSize: 0 },
        '同渠道不同账号各撞一次也要升级'
    );
    assert.equal(state.rateLimitStrikesOf('q', now + 1), 0, '别的渠道不算');
});

test('429 升级：族内只剩 1 个可服务号时账号门槛收敛到 1，撞满次数就升级', () => {
    const state = createChannelState({
        routing: {
            rateLimitEscalateCount: 3,
            rateLimitEscalateAccounts: 2,
            rateLimitEscalateSameAccountCount: 0,
            rateLimitEscalateWindowSec: 3600
        }
    });
    const now = Date.now();
    // 三撞都来自同一个号，但调用方告知族内可服务号数只有 1（国际版单号场景）
    assert.equal(state.noteRateLimit('p', 'a1', now, { accountPoolSize: 1 }).escalated, false);
    assert.equal(state.noteRateLimit('p', 'a1', now + 1000, { accountPoolSize: 1 }).escalated, false);
    const third = state.noteRateLimit('p', 'a1', now + 2000, { accountPoolSize: 1 });
    assert.equal(third.escalated, true, '1 号族按 1 个号判，第 3 次就升级');
    assert.equal(third.accountThreshold, 1, '有效门槛收敛到 1');
    assert.equal(third.accountPoolSize, 1);
});

test('429 升级：族内可服务号数 ≥ 配置门槛时门槛不变，单号撞满次数仍不升级', () => {
    const state = createChannelState({
        routing: {
            rateLimitEscalateCount: 3,
            rateLimitEscalateAccounts: 2,
            rateLimitEscalateSameAccountCount: 0,
            rateLimitEscalateWindowSec: 3600
        }
    });
    const now = Date.now();
    for (let i = 0; i < 5; i += 1) {
        assert.equal(state.noteRateLimit('p', 'a1', now + i * 1000, { accountPoolSize: 2 }).escalated, false);
    }
    const hit = state.rateLimitStrikesSnapshot(now + 5000).find(item => item.provider === 'p');
    assert.equal(hit.accountThreshold, 2, '2 号族账号门槛仍为 2');
    assert.equal(hit.configuredAccountThreshold, 2);
    assert.equal(hit.accountPoolSize, 2);
    assert.equal(hit.sameAccountStrikes, 5, '同号撞得最多的次数照常统计');
});

test('429 升级：升级次数配 0 等于关掉，永远不升级', () => {
    const state = createChannelState({
        routing: { rateLimitEscalateCount: 0, rateLimitEscalateWindowSec: 3600 }
    });
    const now = Date.now();
    for (let i = 0; i < 20; i += 1) {
        assert.equal(state.noteRateLimit('p', i % 2 === 0 ? 'a1' : 'a2', now + i).escalated, false);
    }
});

test('换号锁兜底：switchLockSec 没配时用 DEFAULTS（15 分钟），不再是写死的 20', () => {
    const def = ROUTING_DURATION_DEFAULTS.switchLockSec;
    const state = createChannelState({ routing: {} });
    const now = Date.now();
    state.activate('p', 'a1', now);
    const snapshotRow = state.snapshot(now).find(row => row.provider === 'p');
    // 兜底时长跟着 shared 默认值走：锁应落在 now+def 附近（容差 2 秒）
    const expected = now + def * 1000;
    assert.ok(
        Math.abs(snapshotRow.switchLockUntil - expected) <= 2000,
        `锁兜底应为 ${def}s：实际 ${snapshotRow.switchLockUntil - now}ms`
    );
});

test('换号锁兜底：switchLockSec 配了非数字也回 DEFAULTS，配 0 照用 0', () => {
    const def = ROUTING_DURATION_DEFAULTS.switchLockSec;
    const bad = createChannelState({ routing: { switchLockSec: null } });
    const now = Date.now();
    bad.activate('p', 'a1', now);
    const row = bad.snapshot(now).find(item => item.provider === 'p');
    assert.ok(
        Math.abs(row.switchLockUntil - (now + def * 1000)) <= 2000,
        `null 兜底到 DEFAULTS ${def}s`
    );

    const zero = createChannelState({ routing: { switchLockSec: 0 } });
    zero.activate('p', 'a1', now);
    const zeroRow = zero.snapshot(now).find(item => item.provider === 'p');
    assert.equal(zeroRow.switchLockUntil, now, '显式 0 是合法配置（关掉锁），不能兜底');
});

/**
 * 稳定锁续期（2026-12-10）：沿用现有活跃号接请求时补锁。
 * 口径：剩余锁窗 <= switchLockRefreshWithinSec（默认 300 秒）就补到 switchLockRefreshToSec（默认 600 秒）。
 */
test('稳定锁续期：剩余锁窗还长时不动', () => {
    const state = createChannelState({ routing: { switchLockSec: 1800 } });
    const now = Date.now();
    state.activate('p', 'a1', now);
    // 激活后剩余 1800 秒，远大于默认 5 分钟窗口：不补
    assert.equal(state.refreshSwitchLock('p', now), false);
    const row = state.snapshot(now).find(item => item.provider === 'p');
    assert.ok(Math.abs(row.switchLockUntil - (now + 1800 * 1000)) <= 2000, '锁窗没被改动');
});

test('稳定锁续期：剩余进入补锁窗口就补到目标值', () => {
    const within = ROUTING_DURATION_DEFAULTS.switchLockRefreshWithinSec;
    const to = ROUTING_DURATION_DEFAULTS.switchLockRefreshToSec;
    const state = createChannelState({ routing: { switchLockSec: 1800 } });
    const now = Date.now();
    state.activate('p', 'a1', now);
    // 走到只剩 within - 30 秒：落在补锁窗口内
    const later = now + (1800 - within + 30) * 1000;
    assert.equal(state.refreshSwitchLock('p', later), true, `剩余 ${within - 30} 秒应补锁`);
    const row = state.snapshot(later).find(item => item.provider === 'p');
    assert.ok(
        Math.abs(row.switchLockUntil - (later + to * 1000)) <= 2000,
        `应补到 ${to} 秒：实际 ${row.switchLockUntil - later}ms`
    );
    // 补完立刻再来一次：剩余 to 秒 > within，不重复补
    assert.equal(state.refreshSwitchLock('p', later + 1000), false);
});

test('稳定锁续期：没有活跃号时不动（锁得挂在号上）', () => {
    const state = createChannelState({ routing: { switchLockSec: 1800 } });
    const now = Date.now();
    assert.equal(state.refreshSwitchLock('p', now), false);
    const row = state.snapshot(now).find(item => item.provider === 'p');
    assert.ok(!row || row.switchLockUntil === 0, '没活跃号不该凭空生出锁');
});

test('稳定锁续期：switchLockRefreshWithinSec 配 0 等于关掉续期', () => {
    const state = createChannelState({ routing: { switchLockSec: 1800, switchLockRefreshWithinSec: 0 } });
    const now = Date.now();
    state.activate('p', 'a1', now);
    const later = now + 29 * 60 * 1000; // 剩余 1 分钟
    assert.equal(state.refreshSwitchLock('p', later), false);
    const row = state.snapshot(later).find(item => item.provider === 'p');
    assert.ok(Math.abs(row.switchLockUntil - (now + 1800 * 1000)) <= 2000, '锁窗没被改动');
});

test('稳定锁续期：配 null / 空串按「没配」走默认（Number(null) 是 0，不能当关掉）', () => {
    const within = ROUTING_DURATION_DEFAULTS.switchLockRefreshWithinSec;
    const to = ROUTING_DURATION_DEFAULTS.switchLockRefreshToSec;
    const nulled = createChannelState({ routing: { switchLockSec: 1800, switchLockRefreshWithinSec: null, switchLockRefreshToSec: '' } });
    const now = Date.now();
    nulled.activate('p', 'a1', now);
    // 剩余 within - 30 秒：落在默认补锁窗口内
    const later = now + (1800 - within + 30) * 1000;
    assert.equal(nulled.refreshSwitchLock('p', later), true, `null 应按默认 ${within} 秒窗口续期`);
    const row = nulled.snapshot(later).find(item => item.provider === 'p');
    assert.ok(
        Math.abs(row.switchLockUntil - (later + to * 1000)) <= 2000,
        `空串应按默认 ${to} 秒补锁：实际 ${row.switchLockUntil - later}ms`
    );
});

/**
 * 图片能力屏蔽（2026-12-01）：
 * 只挡带图请求；模型级与渠道级（'*'）两种作用域；过期自动失效。
 */
test('图片屏蔽：模型级只挡该条目，渠道级整条挡', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.blockVision('p', 'm1', 60, '图片上传失败', now);
    assert.equal(state.isVisionBlocked('p', 'm1', now), true);
    assert.equal(state.isVisionBlocked('p', 'm2', now), false, '别的模型不受影响');
    assert.equal(state.isVisionBlocked('q', 'm1', now), false, '别的渠道不受影响');
    assert.equal(state.isVisionBlocked('p', 'm1', now + 61000), false, '过期自动失效');

    state.blockVision('p', '*', 60, '插件级上传失败', now);
    assert.equal(state.isVisionBlocked('p', 'm3', now), true, '渠道级屏蔽覆盖所有模型');
    assert.equal(state.isVisionBlocked('q', 'm3', now), false);
});

test('图片屏蔽：同键只延长不缩短，快照与原因可读', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.blockVision('p', 'm1', 60, '第一次', now);
    state.blockVision('p', 'm1', 10, '第二次', now);
    const vision = state.restrictions(now).vision;
    const hit = vision.find(item => item.provider === 'p' && item.model === 'm1');
    assert.ok(hit, '生效中的屏蔽应出现在 restrictions().vision');
    assert.equal(hit.reason, '第一次');
    assert.equal(hit.until, now + 60000, '更短的屏蔽不该覆盖');
});

/**
 * 上下文上限（2026-12-02）：失败学习来的「该条目装不下这么大的请求」。
 * 只收紧不放宽；等于上限不算超；过期自动失效。
 */
test('上下文上限：超限才挡，只收紧不放宽', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.capContext('p', 'm1', 160000, 3600, '参数不兼容', now);
    assert.equal(state.isContextCapped('p', 'm1', 170000, now), true);
    assert.equal(state.isContextCapped('p', 'm1', 160000, now), false, '等于上限不算超');
    assert.equal(state.isContextCapped('p', 'm1', 80000, now), false);
    assert.equal(state.isContextCapped('q', 'm1', 999999, now), false, '别的渠道不受影响');

    // 更大的失败不覆盖更严的上限
    state.capContext('p', 'm1', 200000, 3600, '更大的失败', now);
    assert.equal(state.contextCapOf('p', 'm1', now)?.tokens, 160000);
    // 更小的上限可以收紧
    state.capContext('p', 'm1', 120000, 3600, '更小的失败', now);
    assert.equal(state.contextCapOf('p', 'm1', now)?.tokens, 120000);
    assert.equal(state.isContextCapped('p', 'm1', 130000, now), true);
    // 过期失效
    assert.equal(state.isContextCapped('p', 'm1', 999999, now + 3601000), false);
});

/**
 * 失败后换号锁（2026-12-02）：与账号锁相互独立的一把锁。
 * 失败时固定锁 10 分钟，锁期内同渠道不换号；只延长不缩短，不受账号冷却影响。
 */
test('失败后换号锁：独立生效，只延长不缩短', () => {
    const state = createChannelState({ routing: { switchLockSec: 20 } });
    const now = Date.now();
    assert.equal(state.isSwitchLocked('p', now), false, '初始没有换号锁');

    // 失败后加 10 分钟换号锁
    state.lockSwitch('p', 600, '调用失败锁换号', now);
    assert.equal(state.isSwitchLocked('p', now + 599000), true, '10 分钟内换号锁生效');
    assert.equal(state.isSwitchLocked('p', now + 601000), false, '10 分钟后自动释放');
    assert.equal(state.isSwitchLocked('q', now + 1000), false, '只锁发生失败的渠道');

    // 更短的锁不覆盖更长的锁
    state.lockSwitch('p', 10, '', now + 1000);
    assert.equal(state.isSwitchLocked('p', now + 599000), true);

    // 账号锁与换号锁相互独立：账号冷却不影响换号锁到期时间
    state.cooldownAccount('p', 'a', 60, '401', now);
    assert.equal(state.isSwitchLocked('p', now + 599000), true);
    assert.equal(state.isSwitchLocked('p', now + 601000), false);
});

// ── 渠道族（2026-12-06）：同族成员共享全部渠道级状态 ──────────────────────

/** 灌一份 raccoon / raccoon-plugin、trae / trae-cn 的族表；routing 可按用例覆盖 */
function familyState(extraRouting = {}) {
    const state = createChannelState({ routing: { switchLockSec: 20, ...extraRouting } });
    state.setFamilyMap(new Map([
        ['raccoon', ['raccoon', 'raccoon-plugin']],
        ['trae', ['trae', 'trae-cn']],
        ['autoclaw', ['autoclaw']]
    ]));
    return state;
}

test('渠道族：同族共享单活跃号（raccoon 激活后 plugin 读到同一个活跃号）', () => {
    const state = familyState();
    const now = Date.now();
    state.activate('raccoon', 'acct-1', now);
    assert.equal(state.stateOf('raccoon-plugin').activeAccountId, 'acct-1');
    assert.equal(state.stateOf('raccoon').activeAccountId, 'acct-1');
    // 快照只有一把状态（族键），不是两把；trae 族没被用过所以还没懒建
    assert.deepEqual(state.snapshot(now).map(item => item.provider), ['raccoon']);
});

test('渠道族：同族共享在飞上限与换号锁', () => {
    const state = familyState();
    const now = Date.now();
    assert.equal(state.tryAcquire('raccoon', 2), true);
    assert.equal(state.tryAcquire('raccoon-plugin', 2), true);
    // 族在飞已到上限 2：另一个成员抢不到位
    assert.equal(state.tryAcquire('raccoon-plugin', 2), false);
    state.release('raccoon');
    state.release('raccoon-plugin');
    state.lockSwitch('trae', 600, '调用失败锁换号', now);
    assert.equal(state.isSwitchLocked('trae-cn', now + 599000), true, '同族成员同样在锁期内');
    assert.equal(state.isSwitchLocked('raccoon', now + 1000), false, '别的族不受影响');
});

test('渠道族：同族共享渠道冷却与 429 升级计数', () => {
    // 升级阈值显式给 5（真源缺省是 3，3 次就升级会打断本用例「统计时长内累计 3 次」的计数语义）
    const state = familyState({ rateLimitEscalateCount: 5, rateLimitEscalateAccounts: 2, rateLimitEscalateSameAccountCount: 0 });
    const now = Date.now();
    state.backoffChannel('trae', 300, '5xx 上游故障', now);
    assert.equal(state.isChannelCooling('trae-cn', now + 1000), true);
    assert.equal(state.isChannelCooling('autoclaw', now + 1000), false);
    // 429 计数按族累计：raccoon 撞 2 次（a1）+ plugin 撞 1 次（a2）= 最近 1 小时内 3 次、涉及 2 个号
    state.noteRateLimit('raccoon', 'a1', now);
    state.noteRateLimit('raccoon', 'a1', now + 1000);
    const strike = state.noteRateLimit('raccoon-plugin', 'a2', now + 2000);
    assert.equal(strike.strikes, 3);
    assert.equal(strike.accounts, 2, '同族成员撞的号合并计账号数');
    assert.equal(state.rateLimitStrikesOf('raccoon-plugin', now + 2000), 3);
});

test('渠道族：条目级惩罚按族共享（模型排除 / 图片屏蔽 / 上下文上限 / 号×模型 / 特性限制）', () => {
    const state = familyState();
    const now = Date.now();
    state.excludeModel('trae', 'glm-5.3-flash', 600, 'route_empty', now);
    assert.equal(state.isModelExcluded('trae-cn', 'glm-5.3-flash', now), true);
    assert.equal(state.isModelExcluded('trae-cn', 'kimi-k3', now), false, '同族别的模型不受牵连');

    state.blockVision('raccoon', '*', 600, '传图失败', now);
    assert.equal(state.isVisionBlocked('raccoon-plugin', 'sn-glm-5-3-flash', now), true);

    state.capContext('trae', 'glm-5.3-flash', 128000, 600, '上下文超限', now);
    assert.equal(state.contextCapOf('trae-cn', 'glm-5.3-flash', now)?.tokens, 128000);

    state.excludeAccountModel('raccoon', 'acct-1', 'sn-kimi-k3', 600, '号×模型权限受限', now);
    assert.equal(state.isAccountModelExcluded('raccoon-plugin', 'acct-1', 'sn-kimi-k3', now), true);

    state.blockFeature('raccoon', 'acct-1', 'tools', 600, '不支持工具', now);
    assert.equal(state.isFeatureBlocked('raccoon-plugin', 'acct-1', 'tools', now), true);
});

test('渠道族：账号冷却按账号 id 记，同族同号共享、独立渠道不牵连', () => {
    const state = familyState();
    const now = Date.now();
    state.cooldownAccount('trae', 'acct-9', 60, '429 限流', now);
    assert.equal(state.accountCooldownUntil('trae-cn', 'acct-9'), state.accountCooldownUntil('trae', 'acct-9'));
    assert.equal(state.accountCooldownUntil('autoclaw', 'acct-9'), 0);
    assert.equal(state.accountCooldownRemaining('trae-cn', 'acct-9', now) > 0, true);
});

test('渠道族：未灌族表时行为与改造前一致（族键 = 渠道 id）', () => {
    const state = createChannelState({ routing: { switchLockSec: 20 } });
    const now = Date.now();
    state.activate('raccoon', 'acct-1', now);
    assert.equal(state.stateOf('raccoon-plugin').activeAccountId, null);
    assert.deepEqual(state.familyMapSnapshot(), []);
});

test('渠道族：恢复按族键落位，旧裸渠道键在族表下自动归一', () => {
    const state = familyState();
    const now = Date.now();
    const restored = state.restoreFromPersistence([
        // 新写的族键
        { kind: 'act', parts: ['raccoon'], value: 'acct-1' },
        { kind: 'chan', parts: ['raccoon'], value: now + 60000 },
        // 改造前写的裸渠道键：同样落在 raccoon 族上
        { kind: 'cool', parts: ['raccoon-plugin', 'acct-2'], value: now + 60000 }
    ], now);
    assert.equal(restored, 3);
    assert.equal(state.stateOf('raccoon').activeAccountId, 'acct-1');
    assert.equal(state.isChannelCooling('raccoon-plugin', now + 1000), true);
    assert.equal(state.accountCooldownUntil('raccoon', 'acct-2'), now + 60000);
});

/**
 * 同族多条 act 键（线上实况：族键 agent2api::raccoon 与历史裸成员键 raccoon-plugin 并存，
 * 且记的是不同的号）恢复必须确定性择优 —— 族键条目赢。
 * 原来按输入顺序「后到者覆盖」，谁后扫到谁赢，活跃号会回退到旧版本写的号。
 */
test('渠道族：恢复同族多条活跃号时，族键条目优先于成员键条目（顺序无关）', () => {
    const now = Date.now();
    // 顺序一：族键在后
    const first = familyState();
    first.restoreFromPersistence([
        { kind: 'act', parts: ['raccoon-plugin'], value: 'acct-plugin' },
        { kind: 'act', parts: ['raccoon'], value: 'acct-main' }
    ], now);
    assert.equal(first.stateOf('raccoon').activeAccountId, 'acct-main', '族键条目赢');
    // 顺序二（对调）：同样族键赢 —— 不依赖 SCAN 顺序
    const second = familyState();
    second.restoreFromPersistence([
        { kind: 'act', parts: ['raccoon'], value: 'acct-main' },
        { kind: 'act', parts: ['raccoon-plugin'], value: 'acct-plugin' }
    ], now);
    assert.equal(second.stateOf('raccoon').activeAccountId, 'acct-main', '顺序对调结果一致');
    // 没有族键条目时（族键键过期被清）：成员键仍能恢复，不丢活跃号
    const third = familyState();
    third.restoreFromPersistence([
        { kind: 'act', parts: ['raccoon-plugin'], value: 'acct-plugin' }
    ], now);
    assert.equal(third.stateOf('raccoon').activeAccountId, 'acct-plugin', '只有成员键时照常恢复');
    // 已删账号的条目不参与择优：族键条目被判不存在时用成员键那条
    const fourth = familyState();
    fourth.restoreFromPersistence([
        { kind: 'act', parts: ['raccoon-plugin'], value: 'acct-plugin' },
        { kind: 'act', parts: ['raccoon'], value: 'acct-deleted' }
    ], now, { accountExists: (provider, accountId) => accountId !== 'acct-deleted' });
    assert.equal(fourth.stateOf('raccoon').activeAccountId, 'acct-plugin', '已删账号不参选');
});

/**
 * 族键改名（主渠道被删、只剩插件条目）：旧族键上的状态要搬到新族键。
 * 不搬的后果：幸存条目从头开始（多一次激活、冷却失效重复撞上游），旧键还留成幽灵渠道行。
 * 线上实况：officeace / raccoon 主渠道被删后，插件条目的活跃号与冷却都丢过。
 */
test('渠道族：主渠道被删导致族键改名时，旧族键状态搬到新族键', () => {
    const state = familyState();
    const now = Date.now();
    state.activate('raccoon-plugin', 'acct-1', now);
    state.cooldownAccount('raccoon-plugin', 'acct-2', 600, '429 限流', now);
    state.excludeModel('raccoon-plugin', 'glm-5.3-flash', 600, 'route_empty', now);

    // 主渠道 raccoon 被删，族键改成 raccoon-plugin
    state.setFamilyMap(new Map([['raccoon-plugin', ['raccoon-plugin']]]));

    assert.equal(state.stateOf('raccoon-plugin').activeAccountId, 'acct-1', '活跃号跟着搬到新族键');
    assert.ok(state.accountCooldownUntil('raccoon-plugin', 'acct-2') > 0, '账号冷却跟着搬');
    assert.equal(state.isModelExcluded('raccoon-plugin', 'glm-5.3-flash'), true, '条目排除跟着搬');
    assert.deepEqual(state.snapshot().map(row => row.provider), ['raccoon-plugin'], '旧族键不留幽灵行');
});

test('换号中止：beginSwitch 后 abortSwitch 必须把 switching 清掉（否则渠道永久不可用）', () => {
    const state = createChannelState({ routing: { switchLockSec: 20 } });
    const now = Date.now();
    assert.equal(state.beginSwitch('p', now), true);
    assert.equal(state.isSwitching('p'), true);
    // 模拟 proxy：beginSwitch 成功后 tryAcquire 抢不到位 → 走 abortSwitch
    state.abortSwitch('p');
    assert.equal(state.isSwitching('p'), false, 'abortSwitch 后 switching 必须清零');
    // 清零后调度器不再判 switching；换号锁到期也不影响 switching（它没有到期时间）
    assert.equal(state.beginSwitch('p', now + 1), true, '清零后可以再次换号');
    state.abortSwitch('p');
    // 反例：beginSwitch 成功但既不 completeSwitch 也不 abortSwitch → 永久卡住
    state.beginSwitch('p', now + 2);
    assert.equal(state.isSwitching('p'), true);
    assert.equal(state.isSwitchLocked('p', now + 999999), false, '换号锁已到期');
    assert.equal(state.isSwitching('p'), true, '但 switching 仍卡住 → 调度器永久拒绝该渠道（本次修复的漏洞）');
});

test('按族并发上限：单渠道覆盖优先，没配的族跟随全局值', () => {
    // 族表键是复合键（接入id::渠道id）：配置表按族键存，与 channelState 的 familyKey 同一形态
    const families = new Map([
        ['agent2api::raccoon', ['agent2api::raccoon', 'agent2api::raccoon-plugin']],
        ['agent2api::trae', ['agent2api::trae']]
    ]);
    const state = createChannelState({
        routing: { maxInFlightPerChannel: 2, channelLimits: { 'agent2api::raccoon': 1 } }
    });
    state.setFamilyMap(families);

    // 没配覆盖的族：跟随全局值
    assert.equal(state.maxInFlightOf('agent2api::trae'), 2, '没配 = 全局值');

    // 配了覆盖的族：覆盖值生效（族成员按族键命中同一份）
    assert.equal(state.maxInFlightOf('agent2api::raccoon'), 1, '族键命中覆盖');
    assert.equal(state.maxInFlightOf('agent2api::raccoon-plugin'), 1, '族成员也命中同一个覆盖');

    // 非法值防御：0 / 非数字一律当没配（走全局）
    const broken = createChannelState({
        routing: { maxInFlightPerChannel: 3, channelLimits: { 'agent2api::raccoon': 0, 'agent2api::trae': 'abc' } }
    });
    broken.setFamilyMap(families);
    assert.equal(broken.maxInFlightOf('agent2api::raccoon'), 3, '0 不当「不限制」，回落全局');
    assert.equal(broken.maxInFlightOf('agent2api::trae'), 3, '非数字回落全局');
});

test('按族并发上限：同族成员共享一个覆盖（防止各配一份，实际并发翻倍）', () => {
    const families = new Map([['agent2api::raccoon', ['agent2api::raccoon', 'agent2api::raccoon-plugin']]]);
    const state = createChannelState({
        routing: { maxInFlightPerChannel: 2, channelLimits: { 'agent2api::raccoon': 1 } }
    });
    state.setFamilyMap(families);
    // 并发计数按族共享：两个成员加起来只能抢到 1 个位置
    assert.equal(state.tryAcquire('agent2api::raccoon', state.maxInFlightOf('agent2api::raccoon')), true);
    assert.equal(state.tryAcquire('agent2api::raccoon-plugin', state.maxInFlightOf('agent2api::raccoon-plugin')), false, '同族合计只允许 1 个处理中');
});
