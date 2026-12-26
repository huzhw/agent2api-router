import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLimiterRow, buildLimiterSnapshot, normalizeGroup, routerBlockLinesOf } from '../src/limiterView.js';

/**
 * 限制器配置只读视图（2026-12-12）：样本按网关真实形状造。
 *
 * 网关账号清单里的 `limiterGroups` 是「生效条件组」（显式配置优先，没配过的号由
 * 旧版 limiters / lowBalance / 渠道缺省推导），余额快照里的 `limiterStates` 是逐组判定，
 * 两份按位置对应。这里验证三件事：条件组归一、读数只在能对齐时挂、按渠道分组。
 */

/** 一条「余额 < 1 积分 → 跳过整号」条件组（网关缺省推导出来的形状） */
const BALANCE_SKIP_GROUP = {
    enabled: true,
    action: 'skip',
    target: 'account',
    conditions: [{
        join: 'or',
        sourceId: '',
        source: null,
        models: [],
        metric: 'remaining',
        comparison: 'lt',
        threshold: 1,
        window: null
    }]
};

/** 一条「本地 Token 消耗 ≥ 50 万 / 固定 1 小时 → 跳过」条件组 */
const TOKEN_SKIP_GROUP = {
    enabled: true,
    action: 'skip',
    target: 'account',
    conditions: [{
        join: 'or',
        sourceId: 'local',
        source: null,
        models: [],
        metric: 'tokens',
        comparison: 'gte',
        threshold: 500000,
        window: { reset: 'fixed', seconds: 3600, startsAt: 0, endsAt: 0, utcOffsetMinutes: null }
    }]
};

/** 对应上面两条的判定：第一条命中（余额 0 < 1），第二条没命中 */
const STATES_HIT = [
    {
        hit: true,
        account: true,
        models: [],
        conditions: [{
            known: true,
            value: 0,
            hit: true,
            local: false,
            models: [],
            modelValues: {},
            windowStart: 0,
            resetsAt: 0,
            reason: ''
        }]
    },
    {
        hit: false,
        account: false,
        models: [],
        conditions: [{
            known: true,
            value: 120000,
            hit: false,
            local: true,
            models: [],
            modelValues: {},
            windowStart: 1765500000000,
            resetsAt: 1765503600000,
            reason: ''
        }]
    }
];

/** 造一个 registry 账号（只带本页要用的字段） */
function accountOf(overrides = {}) {
    return {
        id: 'trae-account-1',
        provider: 'trae',
        providerLabel: 'Trae',
        name: '用户558401',
        shortId: 'ccount-1',
        enabled: true,
        status: 'ok',
        limited: false,
        limitedReason: '',
        balance: { remaining: 0, unlimited: false, unit: '积分', source: 'gateway' },
        ...overrides
    };
}

test('条件组归一：动作 / 范围 / 条件字段都保留，未知度量词不丢', () => {
    const group = normalizeGroup({
        enabled: false,
        action: 'disable',
        target: 'models',
        conditions: [{
            join: 'and',
            sourceId: 'acc',
            source: { id: 'acc', label: '总积分', unit: '积分', remaining: 12 },
            models: ['GLM-5.4', ''],
            metric: 'remaining_percent',
            comparison: 'lte',
            threshold: 20,
            window: { reset: 'daily', seconds: 0, startsAt: 0, endsAt: 0, utcOffsetMinutes: 480 }
        }]
    });
    assert.equal(group.enabled, false);
    assert.equal(group.action, 'disable');
    assert.equal(group.target, 'models');
    const condition = group.conditions[0];
    assert.equal(condition.join, 'and');
    assert.equal(condition.sourceId, 'acc');
    assert.equal(condition.sourceLabel, '总积分');
    assert.equal(condition.sourceUnit, '积分');
    assert.deepEqual(condition.models, ['GLM-5.4']);
    assert.equal(condition.metric, 'remaining_percent');
    assert.equal(condition.comparison, 'lte');
    assert.equal(condition.threshold, 20);
    assert.equal(condition.window.reset, 'daily');
    assert.equal(condition.window.utcOffsetMinutes, 480);
    // 活读数（remaining）不进配置快照：条件身份只留 id / label / unit
    assert.equal(Object.prototype.hasOwnProperty.call(condition, 'remaining'), false);
});

test('条件组归一：缺条件数组 / 非对象一律丢弃，不抛错', () => {
    assert.equal(normalizeGroup(null), null);
    assert.equal(normalizeGroup([]), null);
    const group = normalizeGroup({ enabled: true });
    assert.deepEqual(group.conditions, []);
    // 动作 / 范围缺省值按网关缺省：跳过整号
    assert.equal(group.action, 'skip');
    assert.equal(group.target, 'account');
});

test('读数挂载：组数与每组条件数都对上才挂', () => {
    const row = buildLimiterRow(accountOf(), [BALANCE_SKIP_GROUP, TOKEN_SKIP_GROUP], STATES_HIT);
    assert.equal(row.readingsMatched, true);
    assert.equal(row.groupCount, 2);
    assert.equal(row.groups[0].state.hit, true);
    assert.equal(row.groups[0].state.account, true);
    assert.equal(row.groups[0].state.conditions[0].value, 0);
    assert.equal(row.groups[1].state.hit, false);
    assert.equal(row.groups[1].state.conditions[0].value, 120000);
    assert.equal(row.anyHit, true, '第一组命中，整行标命中');
});

test('读数挂载：组数对不上（刚改过配置）时整行不挂读数', () => {
    // 账号侧已经多了一组，余额快照还是旧的
    const row = buildLimiterRow(accountOf(), [BALANCE_SKIP_GROUP, TOKEN_SKIP_GROUP], [STATES_HIT[0]]);
    assert.equal(row.readingsMatched, false);
    assert.equal(row.groupCount, 2);
    assert.equal(row.groups[0].state, null);
    assert.equal(row.groups[1].state, null);
    assert.equal(row.anyHit, false, '没有读数就不能说命中');
});

test('读数挂载：条件数对不上（组内条件被改）同样不挂', () => {
    const twoConditionGroup = {
        ...BALANCE_SKIP_GROUP,
        conditions: [BALANCE_SKIP_GROUP.conditions[0], TOKEN_SKIP_GROUP.conditions[0]]
    };
    const row = buildLimiterRow(accountOf(), [twoConditionGroup], [STATES_HIT[0]]);
    assert.equal(row.readingsMatched, false);
    assert.equal(row.groups[0].state, null);
});

test('读数挂载：快照里没有这个号（没查过余额）时配置照显、读数留空', () => {
    const row = buildLimiterRow(accountOf(), [BALANCE_SKIP_GROUP], null);
    assert.equal(row.readingsMatched, false);
    assert.equal(row.groupCount, 1);
    assert.equal(row.groups[0].state, null);
});

test('账号行：没有限制器条件组时 groupCount=0，不算命中', () => {
    const row = buildLimiterRow(accountOf({ limited: true, limitedReason: 'balance' }), [], null);
    assert.equal(row.groupCount, 0);
    assert.equal(row.readingsMatched, false);
    assert.equal(row.anyHit, false);
    // 余额读数照常给：页面靠它显示「余额 0 积分」这类上下文
    assert.equal(row.balanceRemaining, 0);
    assert.equal(row.unit, '积分');
});

test('整页快照：按渠道分组，渠道顺序跟 registry 顺位，组内跟账号清单顺序', () => {
    const accounts = [
        accountOf({ id: 'a1', provider: 'trae', name: 'trae-1' }),
        accountOf({ id: 'b1', provider: 'zcode', name: 'zcode-1' }),
        accountOf({ id: 'a2', provider: 'trae', name: 'trae-2' })
    ];
    const channels = [
        { id: 'zcode', label: 'ZCode', rank: 1 },
        { id: 'trae', label: 'Trae', rank: 2 }
    ];
    const groupsById = new Map([
        ['a1', [BALANCE_SKIP_GROUP]],
        ['a2', [BALANCE_SKIP_GROUP]],
        ['b1', []]
    ]);
    const statesById = new Map([['a1', [STATES_HIT[0]]]]);
    const snapshot = buildLimiterSnapshot({
        accounts,
        channels,
        groupsById,
        statesById,
        accountsAt: 1000,
        usageAt: 2000
    });
    assert.deepEqual(snapshot.channels.map(item => item.provider), ['zcode', 'trae'], '渠道按顺位排');
    const trae = snapshot.channels.find(item => item.provider === 'trae');
    assert.deepEqual(trae.accounts.map(row => row.name), ['trae-1', 'trae-2'], '组内保持账号清单顺序');
    assert.equal(trae.rank, 2);
    assert.equal(trae.label, 'Trae');
    assert.equal(trae.hitCount, 1, '只有一个号带读数且命中');
    assert.equal(snapshot.summary.channels, 2);
    assert.equal(snapshot.summary.accounts, 3);
    assert.equal(snapshot.summary.withGroups, 2, 'zcode 那个号没有条件组');
    assert.equal(snapshot.summary.hit, 1);
    assert.equal(snapshot.summary.accountHit, 1);
    assert.equal(snapshot.summary.pendingReadings, 1, 'a2 没有读数');
    assert.equal(snapshot.accountsAt, 1000);
    assert.equal(snapshot.usageAt, 2000);
});

test('整页快照：渠道清单里没有的渠道排在有顺位的渠道后面', () => {
    const accounts = [
        accountOf({ id: 'x1', provider: 'ghost' }),
        accountOf({ id: 'y1', provider: 'trae' })
    ];
    const channels = [{ id: 'trae', label: 'Trae', rank: 3 }];
    const snapshot = buildLimiterSnapshot({
        accounts,
        channels,
        groupsById: new Map(),
        statesById: new Map()
    });
    assert.deepEqual(snapshot.channels.map(item => item.provider), ['trae', 'ghost']);
    // 没有 channels 记录时用账号自己的 providerLabel 兜底显示名
    assert.equal(snapshot.channels[1].label, 'Trae');
});

test('整页快照：空输入返回完整空形状，不抛错', () => {
    const snapshot = buildLimiterSnapshot();
    assert.deepEqual(snapshot.channels, []);
    assert.equal(snapshot.summary.accounts, 0);
    assert.equal(snapshot.summary.hit, 0);
    assert.equal(snapshot.summary.routerBlocked, 0);
    assert.equal(typeof snapshot.at, 'number');
});

test('routerBlockLinesOf：区间攒分 / 读数异常 / 日预算 / 零额度 / 保留线各自出中文说明，不写成网关限制器', () => {
    const rangeLines = routerBlockLinesOf({
        balanceRange: { blocked: true, unknown: false, remaining: 272, floor: 150, ceil: 600 },
        blockedSource: 'range'
    });
    assert.equal(rangeLines.length, 1);
    assert.equal(rangeLines[0].kind, 'range');
    assert.match(rangeLines[0].text, /Router 区间闸/);
    assert.ok(!rangeLines[0].text.includes('网关标记受限'));
    assert.match(rangeLines[0].title, /272/);
    assert.match(rangeLines[0].title, /600/);

    const unknownLines = routerBlockLinesOf({
        balanceRange: { blocked: true, unknown: true },
        blockedSource: 'range'
    });
    assert.match(unknownLines[0].text, /读数异常跳过/);

    const dailyLines = routerBlockLinesOf({
        dailyLimit: { active: true, blocked: true, count: 100, maxPerDay: 100 },
        blockedSource: 'dailyLimit'
    });
    assert.equal(dailyLines[0].kind, 'dailyLimit');
    assert.match(dailyLines[0].text, /100/);

    assert.equal(routerBlockLinesOf({ blockedSource: 'zero' })[0].kind, 'zero');
    assert.equal(routerBlockLinesOf({ blockedSource: 'threshold' })[0].kind, 'threshold');
    assert.deepEqual(routerBlockLinesOf({}), []);
});

test('限制器行与汇总：网关条件组未命中但 Router 区间闸拦住时，网关 hit=0 与 Router routerBlocked=1 分开统计', () => {
    const account = {
        id: 'wb-1',
        provider: 'workbuddy',
        name: '测试号',
        enabled: true,
        limited: true,
        limitedReason: 'balanceRange',
        blockedSource: 'range',
        balanceRange: { blocked: true, unknown: false, remaining: 272, floor: 150, ceil: 600 },
        balance: { remaining: 272, unit: '积分', unlimited: false }
    };
    const states = [{ hit: false, account: false, models: [], conditions: [{ known: true, value: 272, hit: false }] }];
    const row = buildLimiterRow(account, [BALANCE_SKIP_GROUP], states);
    assert.equal(row.anyHit, false, '网关条件组确实没命中');
    assert.equal(row.limited, true);
    assert.equal(row.routerBlocks.length, 1);
    assert.equal(row.routerBlocks[0].kind, 'range');

    const snap = buildLimiterSnapshot({
        accounts: [account],
        channels: [{ id: 'workbuddy', label: 'WorkBuddy', rank: 1 }],
        groupsById: new Map([['wb-1', [BALANCE_SKIP_GROUP]]]),
        statesById: new Map([['wb-1', states]])
    });
    assert.equal(snap.summary.hit, 0, '网关限制器命中计数不被 Router 区间闸污染');
    assert.equal(snap.summary.accountHit, 0);
    assert.equal(snap.summary.routerBlocked, 1, 'Router 自有闸单独计数');
});
