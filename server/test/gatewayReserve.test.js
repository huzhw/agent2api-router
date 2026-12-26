import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    normalizeGatewayReserve,
    dailyThresholds,
    avoidRepeat,
    spreadValues,
    buildLimiterGroups,
    isBalanceSkipGroup,
    hasBalanceDisableRule,
    currentBalanceThreshold,
    createGatewayReserve,
    hashSeed,
    defaultHasBalanceSkip,
    GATEWAY_DEFAULT_BALANCE_THRESHOLD
} from '../src/gatewayReserve.js';

/** 造一个「账号级余额跳过」条件组（与网关返回的 limiterGroups 同形状）。 */
function balanceGroup(threshold, action = 'skip') {
    return {
        action,
        enabled: true,
        target: 'account',
        conditions: [{
            comparison: 'lt',
            join: 'or',
            metric: 'remaining',
            models: [],
            source: null,
            sourceId: '',
            threshold,
            window: null
        }]
    };
}

/** Token 周期用量规则：保留积分不许碰它。 */
function tokenGroup(threshold) {
    return {
        action: 'skip',
        enabled: true,
        target: 'account',
        conditions: [{
            comparison: 'gte',
            join: 'or',
            metric: 'tokens',
            models: [],
            source: null,
            sourceId: '',
            threshold,
            window: { reset: 'fixed', seconds: 3600, startsAt: 0, endsAt: 0, utcOffsetMinutes: null }
        }]
    };
}

/** 等这一轮跑完（最多 5 秒）。 */
async function waitIdle(reserve) {
    for (let index = 0; index < 100; index += 1) {
        if (!reserve.status().running) {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('轮换没有在预期时间内结束');
}

test('配置归一化：默认值与非法值', () => {
    const empty = normalizeGatewayReserve(undefined);
    assert.deepEqual(empty, { enabled: false, dailyAt: '04:10', providers: {} });

    const conf = normalizeGatewayReserve({
        enabled: 'yes',
        dailyAt: '25:99',
        providers: {
            a: { min: 20, max: 10 },
            b: { min: -1, max: 5 },
            c: { min: 0, max: 0 },
            d: { min: 0.5, max: 1.5 },
            '': { min: 1, max: 2 },
            e: 'bad'
        }
    });
    assert.equal(conf.enabled, false);
    assert.equal(conf.dailyAt, '04:10');
    assert.deepEqual(conf.providers.a, { min: 10, max: 20 });
    assert.equal(conf.providers.b, undefined);
    assert.equal(conf.providers.c, undefined);
    assert.deepEqual(conf.providers.d, { min: 0.5, max: 1.5 });
    assert.equal(conf.providers.e, undefined);
});

test('每日取值：同一天同一批号结果固定，且落在区间内、同渠道尽量不重复', () => {
    const accounts = ['a', 'b', 'c', 'd'].map(id => ({ id }));
    const rule = { min: 10, max: 20 };
    const first = dailyThresholds('2026-12-04', 'officeace', accounts, rule);
    const again = dailyThresholds('2026-12-04', 'officeace', accounts, rule);
    assert.deepEqual([...first.entries()], [...again.entries()]);
    const values = [...first.values()];
    for (const value of values) {
        assert.ok(Number.isInteger(value) && value >= 10 && value <= 20);
    }
    assert.equal(new Set(values).size, values.length);
});

test('每日取值：换一天会换一组值（至少一个号不同）', () => {
    const accounts = ['a', 'b', 'c'].map(id => ({ id }));
    const rule = { min: 10, max: 20 };
    const base = dailyThresholds('2026-12-04', 'loomy', accounts, rule);
    let changed = false;
    for (const day of ['2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09']) {
        const next = dailyThresholds(day, 'loomy', accounts, rule);
        if ([...next].some(([id, value]) => base.get(id) !== value)) {
            changed = true;
            break;
        }
    }
    assert.equal(changed, true);
});

test('每日取值：窄区间没有整数时取中点', () => {
    const values = dailyThresholds('2026-12-04', 'claw', [{ id: 'a' }, { id: 'b' }], { min: 0.2, max: 0.8 });
    assert.deepEqual([...values.values()], [0.5, 0.5]);
});

test('每天不同：与上一次相同的值往后挪一格', () => {
    const values = new Map([['a', 10], ['b', 12]]);
    const next = avoidRepeat(values, { a: 10, b: 13 }, { min: 10, max: 12 });
    assert.equal(next.get('a'), 11);
    assert.equal(next.get('b'), 12);
    // 到顶回到底
    const top = avoidRepeat(new Map([['a', 12]]), { a: 12 }, { min: 10, max: 12 });
    assert.equal(top.get('a'), 10);
});

test('同渠道打散：重复值往后挪到不重复', () => {
    const spread = spreadValues(new Map([['a', 10], ['b', 10], ['c', 11]]), { min: 10, max: 12 });
    const values = [...spread.values()];
    assert.equal(new Set(values).size, 3);
});

test('限制器组识别：只认单条件、账号级、余额小于、跳过', () => {
    assert.equal(isBalanceSkipGroup(balanceGroup(10)), true);
    assert.equal(isBalanceSkipGroup(balanceGroup(10, 'disable')), false);
    assert.equal(isBalanceSkipGroup({ ...balanceGroup(10), target: 'models' }), false);
    assert.equal(isBalanceSkipGroup({ ...balanceGroup(10), conditions: [...balanceGroup(10).conditions, ...balanceGroup(10).conditions] }), false);
    assert.equal(isBalanceSkipGroup({ ...balanceGroup(10), conditions: [{ ...balanceGroup(10).conditions[0], models: ['x'] }] }), false);
    assert.equal(isBalanceSkipGroup({ ...balanceGroup(10), conditions: [{ ...balanceGroup(10).conditions[0], sourceId: 'w1' }] }), false);
});

test('限制器合并：只改余额跳过阈值，Token 规则原样保留', () => {
    const groups = [balanceGroup(1), tokenGroup(5000)];
    const next = buildLimiterGroups(groups, 18);
    assert.equal(next.length, 2);
    assert.equal(currentBalanceThreshold(next), 18);
    assert.deepEqual(next[1], groups[1]);
    // 入参不被改动
    assert.equal(groups[0].conditions[0].threshold, 1);
});

test('限制器合并：没有余额规则时补一条 skip', () => {
    const groups = [tokenGroup(5000)];
    const next = buildLimiterGroups(groups, 12);
    assert.equal(next.length, 2);
    assert.equal(currentBalanceThreshold(next), 12);
    assert.equal(isBalanceSkipGroup(next[1]), true);
});

test('自动禁用规则：能识别出来，轮换时不改它', () => {
    const disable = [balanceGroup(5, 'disable')];
    assert.equal(hasBalanceDisableRule(disable), true);
    assert.equal(currentBalanceThreshold(disable), null);
});

test('轮换：写值、保留其它规则、跳过自动禁用号、同一天重跑不重复写', async () => {
    const stateFile = path.join(os.tmpdir(), `a2a-reserve-test-${process.pid}-${Date.now()}.json`);
    const accounts = [
        {
            id: 'a1',
            provider: 'officeace',
            displayName: 'A1',
            uid: 'u-001',
            shortId: 'abcd1234',
            limiterGroups: [balanceGroup(1), tokenGroup(5000)]
        },
        {
            id: 'a2',
            provider: 'officeace',
            displayName: 'A2',
            limiterGroups: [balanceGroup(1)]
        },
        {
            id: 'a3',
            provider: 'officeace',
            displayName: 'A3',
            limiterGroups: [balanceGroup(5, 'disable')]
        },
        {
            id: 'b1',
            provider: 'loomy',
            displayName: 'B1',
            limiterGroups: [balanceGroup(1)]
        }
    ];
    const writes = [];
    const client = {
        async accounts() {
            return { accounts: structuredClone(accounts) };
        },
        async updateAccountLimiterGroups(id, groups) {
            const target = accounts.find(account => account.id === id);
            target.limiterGroups = structuredClone(groups);
            writes.push(id);
            return { account: structuredClone(target) };
        }
    };
    const config = {
        routing: {
            gatewayReserve: {
                enabled: true,
                dailyAt: '00:00',
                providers: { officeace: { min: 10, max: 20 } }
            }
        }
    };
    const reserve = createGatewayReserve({
        config,
        client,
        accounts: () => accounts.map(account => ({
            ...account,
            balance: { remaining: 5, unlimited: false, unit: '积分' }
        })),
        logLine: () => {},
        stateFile
    });

    try {
        const started = reserve.startRotate({ trigger: 'test', force: true });
        assert.equal(started.started, true);
        await waitIdle(reserve);

        // a1 / a2 写入，a3（自动禁用）跳过，b1（没配渠道）不碰
        assert.deepEqual(writes.sort(), ['a1', 'a2']);
        const nextA1 = accounts[0].limiterGroups;
        assert.equal(nextA1.length, 2);
        assert.deepEqual(nextA1[1], tokenGroup(5000));
        const threshold = currentBalanceThreshold(nextA1);
        assert.ok(threshold >= 10 && threshold <= 20);

        const status = reserve.status();
        assert.equal(status.today.doneToday, true);
        const statuses = Object.fromEntries(status.today.items.map(item => [item.accountId, item.status]));
        assert.equal(statuses.a1, 'done');
        assert.equal(statuses.a2, 'done');
        assert.equal(statuses.a3, 'skipped');
        assert.equal(statuses.b1, undefined);
        const officeace = status.providers.find(item => item.provider === 'officeace');
        assert.equal(officeace.accountCount, 3);
        assert.equal(officeace.willSkip, 3);
        // 逐号结果带当前余额与 uid / 短号（页面账号列与「账号与余额」同内容）
        const itemA1 = status.today.items.find(item => item.accountId === 'a1');
        assert.deepEqual(itemA1.balance, { remaining: 5, unlimited: false, unit: '积分' });
        assert.equal(itemA1.uid, 'u-001');
        assert.equal(itemA1.shortId, 'abcd1234');

        // 同一天再跑：值没变，不该重复写
        writes.length = 0;
        assert.equal(reserve.startRotate({ trigger: 'test' }).started, false);
        assert.equal(reserve.startRotate({ trigger: 'test', force: true }).started, true);
        await waitIdle(reserve);
        assert.deepEqual(writes, []);
    } finally {
        fs.rmSync(stateFile, { force: true });
    }
});

test('页面快照：渠道按 providerOrder 顺位排，逐号结果按账号网关顺序重排', () => {
    const stateFile = path.join(os.tmpdir(), `a2a-reserve-order-${process.pid}.json`);
    // 预置一份乱序的当天结果：快照只重排展示顺序，不改进度文件
    fs.writeFileSync(stateFile, JSON.stringify({
        date: '2026-12-04',
        finishedAt: 1,
        trigger: 'test',
        items: [
            { accountId: 'x3', provider: 'gamma', name: 'G1', threshold: 1, status: 'done' },
            { accountId: 'x4', provider: 'beta', name: 'B2', threshold: 1, status: 'done' },
            { accountId: 'x1', provider: 'alpha', name: 'A1', threshold: 1, status: 'done' },
            { accountId: 'x2', provider: 'beta', name: 'B1', threshold: 1, status: 'done' }
        ],
        values: {}
    }));
    const accounts = [
        { id: 'x1', provider: 'alpha', providerLabel: 'Alpha', balance: { remaining: 10, unlimited: false, unit: '积分' } },
        { id: 'x2', provider: 'beta', providerLabel: 'Beta', balance: { remaining: 20, unlimited: false, unit: '积分' } },
        { id: 'x3', provider: 'gamma', providerLabel: 'Gamma', balance: { remaining: 30, unlimited: false, unit: '积分' } },
        { id: 'x4', provider: 'beta', providerLabel: 'Beta', balance: { remaining: 40, unlimited: false, unit: '积分' } }
    ];
    const reserve = createGatewayReserve({
        config: { routing: { gatewayReserve: { enabled: false, dailyAt: '00:00', providers: { delta: { min: 1, max: 2 } } } } },
        client: { async accounts() { return { accounts: [] }; }, async updateAccountLimiterGroups() { throw new Error('不该写'); } },
        accounts: () => accounts,
        providerOrder: () => ['beta', 'alpha'],
        logLine: () => {},
        stateFile
    });
    try {
        const status = reserve.status();
        assert.deepEqual(status.providers.map(item => item.provider), ['beta', 'alpha', 'delta', 'gamma']);
        assert.deepEqual(status.providers.map(item => item.rank), [1, 2, null, null]);
        // beta 组内按网关顺序 x2 → x4；渠道按顺位 beta → alpha → gamma
        assert.deepEqual(status.today.items.map(item => item.accountId), ['x2', 'x4', 'x1', 'x3']);
    } finally {
        fs.rmSync(stateFile, { force: true });
    }
});

test('轮换：开关没开不跑', () => {
    const reserve = createGatewayReserve({
        config: { routing: { gatewayReserve: { enabled: false, dailyAt: '00:00', providers: { a: { min: 1, max: 2 } } } } },
        client: { async accounts() { return { accounts: [] }; }, async updateAccountLimiterGroups() { throw new Error('不该写'); } },
        accounts: () => [],
        logLine: () => {},
        stateFile: path.join(os.tmpdir(), `a2a-reserve-off-${process.pid}.json`)
    });
    assert.deepEqual(reserve.startRotate({ trigger: 'test' }), { started: false, reason: 'disabled' });
});

test('哈希种子：同一串文本稳定', () => {
    assert.equal(hashSeed('2026-12-04|officeace'), hashSeed('2026-12-04|officeace'));
    assert.notEqual(hashSeed('2026-12-04|officeace'), hashSeed('2026-12-05|officeace'));
});
test('还原网关阈值：停用后只还原自己写过且未改动的号，自动禁用号与无规则号不动', async () => {
    const stateFile = path.join(os.tmpdir(), `a2a-reserve-reset-${process.pid}-${Date.now()}.json`);
    const accounts = [
        { id: 'a1', provider: 'officeace', displayName: 'A1', limiterGroups: [balanceGroup(12), tokenGroup(5000)] },
        { id: 'a2', provider: 'officeace', displayName: 'A2', limiterGroups: [balanceGroup(3, 'disable')] },
        { id: 'a3', provider: 'officeace', displayName: 'A3', limiterGroups: [tokenGroup(5000)] }
    ];
    // 预置保留积分写入底稿：a1 上次由保留积分写入了 12
    fs.writeFileSync(stateFile, JSON.stringify({ date: '', finishedAt: 0, trigger: 'test', items: [], values: { a1: 12 }, applied: { a1: 12 } }), 'utf8');
    const writes = [];
    const client = {
        async accounts() {
            return { accounts: structuredClone(accounts) };
        },
        async updateAccountLimiterGroups(id, groups) {
            const target = accounts.find(account => account.id === id);
            target.limiterGroups = structuredClone(groups);
            writes.push(id);
            return { account: structuredClone(target) };
        }
    };
    const config = {
        routing: {
            gatewayReserve: {
                enabled: false,
                dailyAt: '00:00',
                providers: { officeace: { min: 10, max: 20 } }
            }
        }
    };
    const reserve = createGatewayReserve({
        config,
        client,
        accounts: () => accounts,
        logLine: () => {},
        stateFile,
        // 插件没申报缺省限制器 → 网关内置缺省含「余额 < 1 → 跳过」
        providerDefaultLimiters: () => ({ known: true, declared: null })
    });
    // 停用状态才允许还原
    const result = await reserve.resetThresholds();
    assert.equal(result.ok, true);
    // 只有 a1 被写（移除 skip 组，保留 token 组）；a2 自动禁用不动；a3 本来没有
    assert.deepEqual(writes, ['a1']);
    // 缺省含余额跳过的渠道：移除后补回一条与缺省等价的显式规则（余额 < 1 → 跳过），token 组原样
    assert.equal(accounts[0].limiterGroups.length, 2);
    assert.equal(isBalanceSkipGroup(accounts[0].limiterGroups[0]), false);
    assert.equal(currentBalanceThreshold(accounts[0].limiterGroups), 1);
    assert.equal(result.restored, 1);
    assert.deepEqual(result.items.map(item => item.status).sort(), ['done', 'none', 'skipped']);

    // 开着时拒绝还原（否则下一轮轮换会写回）
    config.routing.gatewayReserve.enabled = true;
    const blocked = await reserve.resetThresholds();
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /停用/);
    assert.deepEqual(writes, ['a1'], '开着时没写任何号');
    fs.rmSync(stateFile, { force: true });
});

test('缺省判定：CodeArts 硬编码跳过；插件申报优先；没申报走内置缺省；读不到声明返回 null', () => {
    const known = declared => ({ known: true, declared });
    // 插件没申报 → 网关内置缺省含余额跳过
    assert.equal(defaultHasBalanceSkip('qwenwork', known(null)), true);
    // Cline 免费池例外：缺省不处理余额
    assert.equal(defaultHasBalanceSkip('cline-free', known(null)), false);
    // CodeArts 硬编码跳过（不看插件申报）
    assert.equal(defaultHasBalanceSkip('codearts', known([])), true);
    // 插件申报为空数组 → 缺省没有余额规则
    assert.equal(defaultHasBalanceSkip('zcode-plugin', known([])), false);
    // 申报里有「余额 + 跳过」→ 有
    assert.equal(defaultHasBalanceSkip('x', known([{ kind: 'balance', action: 'skip', threshold: 5 }])), true);
    // 申报里只有 Token 规则 / 阈值非正 → 没有
    assert.equal(defaultHasBalanceSkip('x', known([{ kind: 'token', action: 'skip', threshold: 100 }])), false);
    assert.equal(defaultHasBalanceSkip('x', known([{ kind: 'balance', action: 'skip', threshold: 0 }])), false);
    // 声明没读到 / 没注入 → null：调用方一律不动网关
    assert.equal(defaultHasBalanceSkip('qwenwork', { known: false, declared: null }), null);
    assert.equal(defaultHasBalanceSkip('qwenwork', null), null);
});

test('还原网关阈值：缺省没有余额规则的渠道只写剩余组；读不到声明时整号不动', async () => {
    const stateFile = path.join(os.tmpdir(), `a2a-reserve-reset-declared-${process.pid}-${Date.now()}.json`);
    const accounts = [
        { id: 'b1', provider: 'zcode-plugin', displayName: 'B1', limiterGroups: [balanceGroup(12), tokenGroup(5000)] },
        { id: 'b2', provider: 'qwenwork', displayName: 'B2', limiterGroups: [balanceGroup(12)] }
    ];
    fs.writeFileSync(stateFile, JSON.stringify({ date: '', finishedAt: 0, trigger: 'test', items: [], values: { b1: 12, b2: 12 }, applied: { b1: 12, b2: 12 } }), 'utf8');
    const writes = [];
    const client = {
        async accounts() {
            return { accounts: structuredClone(accounts) };
        },
        async updateAccountLimiterGroups(id, groups) {
            const target = accounts.find(account => account.id === id);
            target.limiterGroups = structuredClone(groups);
            writes.push(id);
            return { account: structuredClone(target) };
        }
    };
    const config = { routing: { gatewayReserve: { enabled: false, dailyAt: '00:00', providers: {} } } };
    // zcode-plugin 申报「无缺省限制器」；qwenwork 的声明读不到
    const reserve = createGatewayReserve({
        config,
        client,
        accounts: () => accounts,
        logLine: () => {},
        stateFile,
        providerDefaultLimiters: provider => (provider === 'zcode-plugin'
            ? { known: true, declared: [] }
            : { known: false, declared: null })
    });
    const result = await reserve.resetThresholds();
    assert.equal(result.ok, true);
    // b1：缺省没有余额规则 → 只写剩余组（token），不补余额规则
    assert.deepEqual(writes, ['b1']);
    assert.equal(accounts[0].limiterGroups.length, 1);
    assert.equal(currentBalanceThreshold(accounts[0].limiterGroups), null);
    // b2：读不到声明 → 不动（写空组会把缺省永久关掉）
    assert.equal(accounts[1].limiterGroups.length, 1);
    assert.equal(currentBalanceThreshold(accounts[1].limiterGroups), 12);
    assert.deepEqual(result.items.map(item => item.status).sort(), ['done', 'skipped']);
    fs.rmSync(stateFile, { force: true });
});

/** 还原测试通用的假网关：记录成功写入的 id，断言绝不传空数组。 */
function resetHarness(accounts, options = {}) {
    const writes = [];
    const client = {
        async accounts() {
            return { accounts: structuredClone(accounts) };
        },
        async updateAccountLimiterGroups(id, groups) {
            assert.ok(Array.isArray(groups) && groups.length > 0, '绝不向网关写空 limiterGroups');
            if (typeof options.beforeWrite === 'function') {
                await options.beforeWrite(id);
            }
            const target = accounts.find(account => account.id === id);
            target.limiterGroups = structuredClone(groups);
            writes.push(id);
            return { account: structuredClone(target) };
        }
    };
    return { client, writes };
}

test('还原网关阈值：有 applied 时严格按 applied（不认 values 里跳过未写的号），且当前值被区间限制/人工改过的不动', async () => {
    const stateFile = path.join(os.tmpdir(), `a2a-reserve-own-${process.pid}-${Date.now()}.json`);
    const accounts = [
        { id: 'own1', provider: 'officeace', displayName: '自有未改', limiterGroups: [balanceGroup(15), tokenGroup(5000)] },
        { id: 'changed1', provider: 'officeace', displayName: '已被改', limiterGroups: [balanceGroup(40)] },
        { id: 'rangeOnly', provider: 'officeace', displayName: '区间限制写的', limiterGroups: [balanceGroup(30)] },
        { id: 'legacySkip', provider: 'officeace', displayName: '计划跳过未写', limiterGroups: [balanceGroup(18)] }
    ];
    fs.writeFileSync(stateFile, JSON.stringify({
        date: '2026-12-26',
        finishedAt: 1,
        trigger: 'scheduled',
        items: [],
        // values 是计划表（含被跳过的号），applied 才是真正写到网关的清单
        values: { own1: 15, changed1: 15, rangeOnly: 30, legacySkip: 18 },
        applied: { own1: 15, changed1: 15 }
    }), 'utf8');
    const { client, writes } = resetHarness(accounts);
    const reserve = createGatewayReserve({
        config: { routing: { gatewayReserve: { enabled: false, dailyAt: '00:00', providers: {} } } },
        client,
        accounts: () => accounts,
        logLine: () => {},
        stateFile,
        providerDefaultLimiters: () => ({ known: true, declared: null })
    });
    const result = await reserve.resetThresholds();
    assert.equal(result.ok, true);
    assert.deepEqual(writes, ['own1']);
    assert.equal(currentBalanceThreshold(accounts[0].limiterGroups), 1);
    assert.equal(currentBalanceThreshold(accounts[1].limiterGroups), 40, '被人工/区间改过的阈值不还原');
    assert.equal(currentBalanceThreshold(accounts[2].limiterGroups), 30, '区间限制写的阈值不还原');
    assert.equal(currentBalanceThreshold(accounts[3].limiterGroups), 18, '只在 values 计划里没写进 applied 的不还原');
    assert.equal(result.done, 1);
    assert.equal(result.skipped, 3);

    // 还原后再点一次：所有权已清，任何号都不再写
    const again = await reserve.resetThresholds();
    assert.equal(again.done, 0);
    assert.deepEqual(writes, ['own1']);
    fs.rmSync(stateFile, { force: true });
});

test('还原网关阈值：旧进度文件无 applied 回退 values；缺省无余额规则且剩余组为空时不写空组', async () => {
    const stateFile = path.join(os.tmpdir(), `a2a-reserve-legacy-${process.pid}-${Date.now()}.json`);
    const accounts = [
        { id: 'l1', provider: 'p-nodefault', displayName: '有剩余组', limiterGroups: [balanceGroup(12), tokenGroup(5000)] },
        { id: 'l2', provider: 'p-nodefault', displayName: '只剩余额组', limiterGroups: [balanceGroup(12)] },
        { id: 'l3', provider: 'p-def', displayName: '缺省含跳过', limiterGroups: [balanceGroup(12)] }
    ];
    // 只写 values（不带 applied 字段），模拟升级前落盘的进度文件
    fs.writeFileSync(stateFile, JSON.stringify({ date: '2026-12-26', finishedAt: 1, trigger: 'scheduled', items: [], values: { l1: 12, l2: 12, l3: 12 } }), 'utf8');
    const { client, writes } = resetHarness(accounts);
    const reserve = createGatewayReserve({
        config: { routing: { gatewayReserve: { enabled: false, dailyAt: '00:00', providers: {} } } },
        client,
        accounts: () => accounts,
        logLine: () => {},
        stateFile,
        providerDefaultLimiters: (provider) => {
            if (provider === 'p-nodefault') {
                return { known: true, declared: [] };
            }
            return { known: true, declared: null };
        }
    });
    const result = await reserve.resetThresholds();
    assert.equal(result.ok, true);
    // l2 只剩余额跳过组且缺省不含余额规则：移除后 rest 为空，必须跳过不写
    assert.deepEqual(writes, ['l1', 'l3']);
    assert.equal(accounts[0].limiterGroups.length, 1, 'l1 只保留 token 组');
    assert.equal(currentBalanceThreshold(accounts[0].limiterGroups), null);
    assert.equal(accounts[1].limiterGroups.length, 1, 'l2 原样未动');
    assert.equal(currentBalanceThreshold(accounts[1].limiterGroups), 12);
    assert.equal(currentBalanceThreshold(accounts[2].limiterGroups), 1, 'l3 补回缺省等价值 1');
    assert.equal(result.done, 2);
    assert.equal(result.skipped, 1);
    assert.match(result.items.find(item => item.accountId === 'l2').message, /空组/);
    fs.rmSync(stateFile, { force: true });
});

test('还原网关阈值：写失败的号保留所有权供下次重试，成功后清空 applied', async () => {
    const stateFile = path.join(os.tmpdir(), `a2a-reserve-retry-${process.pid}-${Date.now()}.json`);
    const accounts = [
        { id: 'f1', provider: 'officeace', displayName: 'F1', limiterGroups: [balanceGroup(12)] },
        { id: 'f2', provider: 'officeace', displayName: 'F2', limiterGroups: [balanceGroup(12)] }
    ];
    fs.writeFileSync(stateFile, JSON.stringify({ date: '', finishedAt: 0, trigger: 'test', items: [], values: { f1: 12, f2: 12 }, applied: { f1: 12, f2: 12 } }), 'utf8');
    let failF1 = true;
    const { client, writes } = resetHarness(accounts, {
        beforeWrite: async (id) => {
            if (id === 'f1' && failF1) {
                throw new Error('模拟网关超时');
            }
        }
    });
    const reserve = createGatewayReserve({
        config: { routing: { gatewayReserve: { enabled: false, dailyAt: '00:00', providers: {} } } },
        client,
        accounts: () => accounts,
        logLine: () => {},
        stateFile,
        providerDefaultLimiters: () => ({ known: true, declared: null })
    });
    const first = await reserve.resetThresholds();
    assert.equal(first.done, 1);
    assert.equal(first.failed, 1);
    assert.deepEqual(writes, ['f2']);
    const savedFirst = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(savedFirst.applied, { f1: 12 }, '失败项保留所有权，成功项不再保留');

    failF1 = false;
    const second = await reserve.resetThresholds();
    assert.equal(second.ok, true);
    assert.equal(second.done, 1);
    assert.deepEqual(writes, ['f2', 'f1'], '第二次只写上次失败的号');
    const savedSecond = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(savedSecond.applied, {});
    fs.rmSync(stateFile, { force: true });
});

/** 补回测试共用的假网关：按账号 id 记写入，返回回读结果。 */
function restoreHarness(accounts, declarationOf) {
    const writes = [];
    const client = {
        async accounts() {
            return { accounts: structuredClone(accounts) };
        },
        async updateAccountLimiterGroups(id, groups) {
            const target = accounts.find(account => account.id === id);
            target.limiterGroups = structuredClone(groups);
            writes.push(id);
            return { account: structuredClone(target) };
        }
    };
    const config = { routing: { gatewayReserve: { enabled: false, dailyAt: '00:00', providers: {} } } };
    const stateFile = path.join(os.tmpdir(), `a2a-reserve-restore-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    const reserve = createGatewayReserve({
        config,
        client,
        accounts: () => accounts,
        logLine: () => {},
        stateFile,
        providerDefaultLimiters: declarationOf
    });
    return { reserve, writes, config, stateFile };
}

test('补回网关缺省余额规则：预览不写网关，只列缺省被写空的号', async () => {
    const accounts = [
        { id: 'c1', provider: 'qwenwork', displayName: 'C1', limiterGroups: [] },
        { id: 'c2', provider: 'qwenwork', displayName: 'C2', limiterGroups: [balanceGroup(5)] },
        { id: 'c3', provider: 'zcode-plugin', displayName: 'C3', limiterGroups: [] },
        { id: 'c4', provider: 'qwenwork', displayName: 'C4', limiterGroups: [balanceGroup(3, 'disable')] },
        { id: 'c5', provider: 'trae', displayName: 'C5', limiterGroups: [] }
    ];
    const { reserve, writes, stateFile } = restoreHarness(accounts, provider => (provider === 'zcode-plugin'
        ? { known: true, declared: [] }
        : { known: true, declared: null }));
    const result = await reserve.restoreDefaults();
    assert.equal(result.ok, true);
    assert.equal(result.dryRun, true);
    assert.deepEqual(writes, [], '预览不写网关');
    assert.equal(result.wouldWrite, 2);
    const byId = new Map(result.items.map(item => [item.accountId, item]));
    assert.equal(byId.get('c1').status, 'wouldWrite');
    assert.equal(byId.get('c2').status, 'none');
    assert.equal(byId.get('c3').status, 'skipped');
    assert.equal(byId.get('c4').status, 'skipped');
    assert.equal(byId.get('c5').status, 'wouldWrite');
    assert.equal(byId.get('c1').threshold, GATEWAY_DEFAULT_BALANCE_THRESHOLD);
    fs.rmSync(stateFile, { force: true });
});

test('补回网关缺省余额规则：写入时逐号补「余额 < 1 → 跳过」并回读核对；可按渠道过滤；开着时拒绝', async () => {
    const accounts = [
        { id: 'd1', provider: 'qwenwork', displayName: 'D1', limiterGroups: [tokenGroup(5000)] },
        { id: 'd2', provider: 'trae', displayName: 'D2', limiterGroups: [] }
    ];
    const { reserve, writes, config, stateFile } = restoreHarness(accounts, () => ({ known: true, declared: null }));
    // 只处理 qwenwork：trae 不动
    const result = await reserve.restoreDefaults({ dryRun: false, providers: ['qwenwork'] });
    assert.equal(result.ok, true);
    assert.deepEqual(writes, ['d1']);
    assert.equal(result.done, 1);
    // token 组原样 + 补一条余额 < 1 跳过
    assert.equal(accounts[0].limiterGroups.length, 2);
    assert.equal(currentBalanceThreshold(accounts[0].limiterGroups), GATEWAY_DEFAULT_BALANCE_THRESHOLD);
    assert.equal(accounts[1].limiterGroups.length, 0);

    // 保留积分开着时拒绝（轮换会改写阈值）
    config.routing.gatewayReserve.enabled = true;
    const blocked = await reserve.restoreDefaults({ dryRun: false });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /停用/);
    assert.deepEqual(writes, ['d1'], '开着时没写任何号');
    fs.rmSync(stateFile, { force: true });
});

test('每日取值：大区间（0–1000000）不展开枚举，仍落在区间内且同一天结果固定', () => {
    // 区间枚举上限 4096：真按 0–1000000 展开是一百万元素数组，
    // status() 每次页面轮询都要重算一遍 —— 白吃 CPU/内存。
    const accounts = ['a', 'b', 'c'].map(id => ({ id }));
    const rule = { min: 0, max: 1000000 };
    const started = Date.now();
    const first = dailyThresholds('2026-12-04', 'officeace', accounts, rule);
    const elapsed = Date.now() - started;
    const again = dailyThresholds('2026-12-04', 'officeace', accounts, rule);
    assert.deepEqual([...first.entries()], [...again.entries()], '同一天重算结果必须一致');
    for (const value of first.values()) {
        assert.ok(Number.isInteger(value) && value >= 0 && value <= 1000000, `超出区间：${value}`);
    }
    assert.ok(elapsed < 200, `大区间取值耗时 ${elapsed}ms，应远低于枚举全量`);
});

test('页面快照：配置只写历史成员键（raccoon-plugin）时，族卡片也要显示规则', () => {
    // 归并口径与轮换一致：planForToday 把配置键按 fam() 归族后建计划，
    // 页面取规则必须走同一张表 —— 原来直接查 conf.providers[族键]，
    // 配置写成员键时查不到，卡片显示「未配置」而轮换实际在跑。
    const stateFile = path.join(os.tmpdir(), `a2a-reserve-member-key-${process.pid}-${Date.now()}.json`);
    const accounts = [
        { id: 'r1', provider: 'raccoon', balance: { remaining: 50, unlimited: false, unit: '积分' } },
        { id: 'r2', provider: 'raccoon-plugin', balance: { remaining: 50, unlimited: false, unit: '积分' } }
    ];
    const reserve = createGatewayReserve({
        config: {
            routing: {
                gatewayReserve: { enabled: true, dailyAt: '04:10', providers: { 'raccoon-plugin': { min: 10, max: 20 } } }
            }
        },
        client: { async accounts() { return { accounts: [] }; }, async updateAccountLimiterGroups() { throw new Error('不该写'); } },
        accounts: () => accounts,
        providerOrder: () => ['raccoon'],
        logLine: () => {},
        stateFile,
        familyKeyOf: (p) => (p === 'raccoon' || p === 'raccoon-plugin' ? 'raccoon' : p),
        familyMembers: (key) => (key === 'raccoon' ? ['raccoon', 'raccoon-plugin'] : [key])
    });
    try {
        const status = reserve.status();
        assert.equal(status.providers.length, 1, '同族只应出一行');
        const row = status.providers[0];
        assert.equal(row.provider, 'raccoon', '展示键用族键');
        assert.deepEqual(row.rule, { min: 10, max: 20 }, '成员键配置也必须显示为已配置');
        assert.ok(Array.isArray(row.thresholds) && row.thresholds.length > 0, '计划阈值也要在（轮换按族生效）');
        assert.equal(row.accountCount, 2);
    } finally {
        fs.rmSync(stateFile, { force: true });
        fs.rmSync(`${stateFile}.tmp`, { force: true });
    }
});
