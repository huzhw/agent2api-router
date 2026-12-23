import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    normalizeBalanceRange,
    pickRangeReading,
    nextRangeState,
    findBalanceSkipGroup,
    expectedSourceIdOf,
    createBalanceRange
} from '../src/balanceRange.js';

/** 造一个 raccoon-plugin 形状的余额跳过条件组（sourceId 可指定过期值）。 */
function raccoonGroup(threshold, sourceId = 'window:script:Credits', label = 'Credits') {
    return {
        action: 'skip',
        enabled: true,
        target: 'models',
        conditions: [{
            comparison: 'lte',
            join: 'or',
            metric: 'remaining',
            models: [],
            source: {
                id: sourceId,
                label,
                provider: 'raccoon-plugin',
                unit: 'credits'
            },
            sourceId,
            threshold,
            window: { endsAt: 0, reset: 'daily', seconds: 0, startsAt: 0, utcOffsetMinutes: null }
        }]
    };
}

/** 造一个与 registry buildUsageView 同形状的 usage（Credits 主窗口 + Daily pool aside）。 */
function raccoonUsage(credits, daily = 500) {
    return {
        unlimited: false,
        unit: 'credits',
        windows: [
            { window: 'Daily pool', label: 'Daily pool', unit: 'credits', aside: true, remaining: daily, limit: 2100, resetsAt: null },
            { window: 'Credits', label: 'Credits', unit: 'credits', aside: false, remaining: credits, limit: 11100, resetsAt: null }
        ],
        quotaSources: [
            { id: 'window:script:Credits', label: 'Credits', provider: 'raccoon-plugin', unit: 'credits' }
        ]
    };
}

/** 临时状态文件路径（每个用例独立目录）。 */
function tempStateFile() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-range-'));
    return { dir, file: path.join(dir, 'balance-range.json') };
}

const RACCOON_CONFIG = {
    enabled: true,
    floor: 100,
    ceil: 1000,
    providers: { 'raccoon-plugin': { floor: 100, ceil: 1000, window: 'Credits', note: '测试备注' } }
};

test('normalizeBalanceRange 校验区间与渠道条目', () => {
    const defaults = normalizeBalanceRange(null);
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.floor, 50);
    assert.equal(defaults.ceil, 1000);
    assert.deepEqual(defaults.providers, {});

    const result = normalizeBalanceRange({
        enabled: true,
        floor: 80,
        ceil: 900,
        providers: {
            'raccoon-plugin': { floor: 100, ceil: 1000, window: ' Credits ', note: '  Credits 累计；每单 2 分  ' },
            'bad-order': { floor: 1000, ceil: 500 },
            'bad-name': 'not-an-object',
            '': { floor: 1, ceil: 2 },
            'fallback-numbers': { window: 'Credits' }
        }
    });
    assert.equal(result.enabled, true);
    assert.equal(result.floor, 80);
    assert.equal(result.ceil, 900);
    assert.deepEqual(result.providers['raccoon-plugin'], { floor: 100, ceil: 1000, window: 'Credits', note: 'Credits 累计；每单 2 分' });
    // ceil <= floor 的整条丢弃（不偷偷改数）
    assert.equal(result.providers['bad-order'], undefined);
    assert.equal(result.providers['bad-name'], undefined);
    assert.equal(result.providers[''], undefined);
    // 没填单条区间时回落顶层上下限
    assert.deepEqual(result.providers['fallback-numbers'], { floor: 80, ceil: 900, window: 'Credits', note: '' });
    // 备注超长截到 200 字，非字符串按空串
    const longNote = normalizeBalanceRange({
        providers: { 'p1': { floor: 1, ceil: 2, note: 'a'.repeat(260) }, 'p2': { floor: 1, ceil: 2, note: 123 } }
    });
    assert.equal(longNote.providers.p1.note.length, 200);
    assert.equal(longNote.providers.p2.note, '');
});

test('nextRangeState 迟滞：到上限放量，回落到下限才取消', () => {
    assert.deepEqual(nextRangeState(false, 999, 100, 1000), { armed: false, changed: false, event: '' });
    assert.deepEqual(nextRangeState(false, 1000, 100, 1000), { armed: true, changed: true, event: 'arm' });
    assert.deepEqual(nextRangeState(true, 500, 100, 1000), { armed: true, changed: false, event: '' });
    assert.deepEqual(nextRangeState(true, 101, 100, 1000), { armed: true, changed: false, event: '' });
    assert.deepEqual(nextRangeState(true, 100, 100, 1000), { armed: false, changed: true, event: 'disarm' });
    assert.deepEqual(nextRangeState(false, 100, 100, 1000), { armed: false, changed: false, event: '' });
});

test('pickRangeReading 按窗口名取 Credits（忽略 aside 的 Daily pool）', () => {
    const reading = pickRangeReading(raccoonUsage(1234), 'Credits');
    assert.deepEqual(reading, { remaining: 1234, window: 'Credits', unit: 'credits' });
    // 自动挑也避开 aside 窗口，取到主窗口 Credits
    const auto = pickRangeReading(raccoonUsage(777), '');
    assert.equal(auto.window, 'Credits');
    assert.equal(auto.remaining, 777);
    // 2 小时内重置的短周期窗口不自动挑
    const short = {
        windows: [
            { window: '5 hours', label: '5 hours', unit: 'credits', aside: false, remaining: 10, resetsAt: Date.now() + 3600000 }
        ]
    };
    assert.equal(pickRangeReading(short, '', Date.now()), null);
    // 快照失败 / 读不到返回 null（不拦）
    assert.equal(pickRangeReading({ error: 'timeout' }, 'Credits'), null);
    assert.equal(pickRangeReading(null, 'Credits'), null);
});

test('pickRangeReading 在 windows 为空时回退 quotaSources（trae / AutoClaw）', () => {
    // trae：只有 quotaSources，没有 windows
    const trae = {
        unit: '积分',
        windows: [],
        quotaSources: [
            { id: 'credits_pool', label: '积分池', unit: '积分', remaining: 229.45, total: 4100 }
        ]
    };
    assert.deepEqual(pickRangeReading(trae, ''), { remaining: 229.45, window: '积分池', unit: '积分' });
    assert.deepEqual(pickRangeReading(trae, '积分池'), { remaining: 229.45, window: '积分池', unit: '积分' });
    assert.deepEqual(pickRangeReading(trae, 'credits_pool'), { remaining: 229.45, window: '积分池', unit: '积分' });
    assert.equal(pickRangeReading(trae, 'Credits'), null);

    // AutoClaw：两条来源同值，自动取第一条（账号主额度）
    const autoclaw = {
        windows: [],
        quotaSources: [
            { id: 'account', label: '账号主额度', unit: '积分', remaining: 447 },
            { id: 'wallet:reward', label: '奖励积分', unit: '积分', remaining: 447 }
        ]
    };
    assert.deepEqual(pickRangeReading(autoclaw, ''), { remaining: 447, window: '账号主额度', unit: '积分' });
    assert.deepEqual(pickRangeReading(autoclaw, '奖励积分'), { remaining: 447, window: '奖励积分', unit: '积分' });

    // windows 有可用读数时优先用 windows，不看 quotaSources
    const both = {
        windows: [{ window: 'Credits', label: 'Credits', unit: 'credits', aside: false, remaining: 1864, resetsAt: null }],
        quotaSources: [{ id: 'other', label: 'Other', unit: 'credits', remaining: 1 }]
    };
    assert.equal(pickRangeReading(both, '').remaining, 1864);
    // 百分比来源不自动当余额；无限额度不参与
    assert.equal(pickRangeReading({ windows: [], quotaSources: [{ id: 'p', label: '百分比', unit: '%', remaining: 80 }] }, ''), null);
    assert.equal(pickRangeReading({ windows: [], quotaSources: [{ id: 'u', label: '不限', unit: '积分', remaining: 0, unlimited: true }] }, ''), null);
});

test('findBalanceSkipGroup 只认单条件余额跳过组，配了窗口名要命中原窗口', () => {
    const groups = [
        {
            action: 'skip',
            enabled: true,
            target: 'account',
            conditions: [{ metric: 'tokens', comparison: 'gte', models: [], threshold: 10, sourceId: '' }]
        },
        raccoonGroup(200, 'window:script-0', 'Credits')
    ];
    assert.deepEqual(findBalanceSkipGroup(groups, 'Credits'), { groupIndex: 1, conditionIndex: 0 });
    assert.deepEqual(findBalanceSkipGroup(groups, ''), { groupIndex: 1, conditionIndex: 0 });
    // 窗口名对不上（比如配了别的窗口）不硬改
    assert.equal(findBalanceSkipGroup(groups, 'Daily pool'), null);
    // 多条件组不碰
    const multi = [{
        action: 'skip',
        enabled: true,
        target: 'account',
        conditions: [
            { metric: 'remaining', comparison: 'lte', models: [], threshold: 10, sourceId: '' },
            { metric: 'remaining', comparison: 'lte', models: [], threshold: 20, sourceId: '' }
        ]
    }];
    assert.equal(findBalanceSkipGroup(multi, ''), null);
});

test('expectedSourceIdOf 按来源标签找当前 id', () => {
    const cond = raccoonGroup(200, 'window:script-0', 'Credits').conditions[0];
    assert.equal(expectedSourceIdOf(raccoonUsage(100), cond, 'Credits'), 'window:script:Credits');
    assert.equal(expectedSourceIdOf({ quotaSources: [] }, cond, 'Credits'), '');
    assert.equal(expectedSourceIdOf(raccoonUsage(100), { source: { label: 'Other' }, sourceId: 'x' }, ''), '');
});

test('evaluate 迟滞状态跨重启保留、跨天不清零', () => {
    const { dir, file } = tempStateFile();
    const config = { routing: { balanceRange: normalizeBalanceRange(RACCOON_CONFIG) } };
    const client = {
        async accounts() { return { accounts: [] }; },
        async usageSnapshot() { return { results: [] }; },
        async updateAccountLimiterGroups() { throw new Error('不应写网关'); }
    };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: () => 'raccoon-plugin' });

    const account = { id: 'acc-1', provider: 'raccoon-plugin', name: '小浣熊一号' };

    // 读 931：未到上限 → 攒分中，blocked=true
    const blocked = range.evaluate(account, raccoonUsage(931), 1000);
    assert.equal(blocked.armed, false);
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.floor, 100);
    assert.equal(blocked.ceil, 1000);
    assert.equal(blocked.note, '测试备注');

    // 读 1750：放量，blocked=false
    const armed = range.evaluate(account, raccoonUsage(1750), 2000);
    assert.equal(armed.armed, true);
    assert.equal(armed.blocked, false);

    // 跨天、读数回落到 500：仍保持放量（标记不跨天清零）
    const nextDay = 24 * 60 * 60 * 1000 + 3000;
    const stillArmed = range.evaluate(account, raccoonUsage(500), nextDay);
    assert.equal(stillArmed.armed, true);
    assert.equal(stillArmed.blocked, false);

    // 重启（从同一个状态文件新建实例）：放量状态保留
    const restarted = createBalanceRange({ config, client, stateFile: file, familyKeyOf: () => 'raccoon-plugin' });
    const afterRestart = restarted.evaluate(account, raccoonUsage(400), nextDay + 1000);
    assert.equal(afterRestart.armed, true);
    assert.equal(afterRestart.blocked, false);

    // 读 100：回落到下限 → 取消放量、重新攒分
    const disarmed = restarted.evaluate(account, raccoonUsage(100), nextDay + 2000);
    assert.equal(disarmed.armed, false);
    assert.equal(disarmed.blocked, true);

    // 关闭总开关后不再拦
    config.routing.balanceRange = normalizeBalanceRange({ ...RACCOON_CONFIG, enabled: false });
    assert.equal(restarted.evaluate(account, raccoonUsage(100), nextDay + 3000), null);

    fs.rmSync(dir, { recursive: true, force: true });
});

test('evaluate 未配置渠道 / 读不到读数不拦', () => {
    const { dir, file } = tempStateFile();
    const config = { routing: { balanceRange: normalizeBalanceRange(RACCOON_CONFIG) } };
    const client = { async accounts() { return { accounts: [] }; } };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    assert.equal(range.evaluate({ id: 'acc-1', provider: 'trae' }, raccoonUsage(100), 1), null);
    assert.equal(range.evaluate({ id: 'acc-1', provider: 'raccoon-plugin' }, { error: '读取失败' }, 1), null);
    assert.equal(range.evaluate({ id: 'acc-1', provider: 'raccoon-plugin' }, null, 1), null);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('calibrate 把阈值校准到 floor 并修复过期 sourceId，写后回读核对', async () => {
    const { dir, file } = tempStateFile();
    const config = { routing: { balanceRange: normalizeBalanceRange(RACCOON_CONFIG) } };
    const gatewayAccounts = [
        { id: 'acc-stale', provider: 'raccoon-plugin', name: 'H副', limiterGroups: [raccoonGroup(200, 'window:script-0', 'Credits')] },
        { id: 'acc-ok', provider: 'raccoon-plugin', name: 'L副', limiterGroups: [raccoonGroup(100, 'window:script:Credits', 'Credits')] },
        { id: 'acc-other', provider: 'trae', name: 'Trae', limiterGroups: [raccoonGroup(200, 'window:script-0', 'Credits')] }
    ];
    const writes = [];
    const client = {
        async accounts() { return { accounts: JSON.parse(JSON.stringify(gatewayAccounts)) }; },
        async usageSnapshot() {
            return {
                results: [
                    { id: 'acc-stale', usage: { quotaSources: [{ id: 'window:script:Credits', label: 'Credits' }] } },
                    { id: 'acc-ok', usage: { quotaSources: [{ id: 'window:script:Credits', label: 'Credits' }] } }
                ]
            };
        },
        async updateAccountLimiterGroups(id, limiterGroups) {
            writes.push({ id, limiterGroups });
            return { account: { id, limiterGroups: JSON.parse(JSON.stringify(limiterGroups)) } };
        }
    };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    const result = await range.calibrate('manual');
    assert.equal(result.ok, true);
    assert.equal(result.done, 1);
    assert.equal(result.unchanged, 1);
    // 只写需要改的号（acc-ok 已一致不写，trae 不在配置里不写）
    assert.equal(writes.length, 1);
    assert.equal(writes[0].id, 'acc-stale');
    const writtenCond = writes[0].limiterGroups[0].conditions[0];
    assert.equal(writtenCond.threshold, 100);
    assert.equal(writtenCond.sourceId, 'window:script:Credits');
    assert.equal(writtenCond.source.id, 'window:script:Credits');
    // 其它字段原样带回
    assert.equal(writtenCond.comparison, 'lte');
    assert.equal(writes[0].limiterGroups[0].target, 'models');
    // 校准结果记进状态文件，重启后还能看到
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.accounts['acc-stale'].gateway.threshold, 100);
    assert.equal(saved.accounts['acc-stale'].gateway.sourceId, 'window:script:Credits');
    assert.equal(saved.gateway.lastOk, true);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('calibrate 回读不一致记 failed，不静默当成功', async () => {
    const { dir, file } = tempStateFile();
    const config = { routing: { balanceRange: normalizeBalanceRange(RACCOON_CONFIG) } };
    const client = {
        async accounts() {
            return { accounts: [{ id: 'acc-1', provider: 'raccoon-plugin', name: 'A', limiterGroups: [raccoonGroup(200)] }] };
        },
        async usageSnapshot() { return { results: [] }; },
        async updateAccountLimiterGroups(id, limiterGroups) {
            // 网关回读还是旧值（模拟写入没生效）
            return { account: { id, limiterGroups: [raccoonGroup(200)] } };
        }
    };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    const result = await range.calibrate('manual');
    assert.equal(result.ok, false);
    assert.equal(result.failed, 1);
    assert.match(result.items[0].message, /回读阈值不一致/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('calibrate 关闭开关时不写网关', async () => {
    const { dir, file } = tempStateFile();
    const config = { routing: { balanceRange: normalizeBalanceRange({ ...RACCOON_CONFIG, enabled: false }) } };
    let called = 0;
    const client = {
        async accounts() { called += 1; return { accounts: [] }; }
    };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    const result = await range.calibrate('manual');
    assert.equal(result.reason, 'disabled');
    assert.equal(called, 0);
    fs.rmSync(dir, { recursive: true, force: true });
});
