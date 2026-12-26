import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    normalizeBalanceRange,
    validateBalanceRangeInput,
    pickRangeReading,
    pickSourceReadingBySourceId,
    nextRangeState,
    findBalanceSkipGroup,
    findBalanceSkipGroupBySourceId,
    collectGatewayBalanceLimits,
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
    assert.deepEqual(result.providers['raccoon-plugin'], { floor: 100, ceil: 1000, window: 'Credits', sourceId: '', note: 'Credits 累计；每单 2 分' });
    // ceil <= floor 的整条丢弃（不偷偷改数）
    assert.equal(result.providers['bad-order'], undefined);
    assert.equal(result.providers['bad-name'], undefined);
    assert.equal(result.providers[''], undefined);
    // 没填单条区间时回落顶层上下限
    assert.deepEqual(result.providers['fallback-numbers'], { floor: 80, ceil: 900, window: 'Credits', sourceId: '', note: '' });
    // sourceId 去首尾空白保留；sourceId 长度限制与 local 校验
    const withSource = normalizeBalanceRange({
        providers: { meoo: { floor: 350, ceil: 1500, sourceId: ' account ', window: '旧的' } }
    });
    assert.equal(withSource.providers.meoo.sourceId, 'account');
    assert.equal(validateBalanceRangeInput({
        enabled: true,
        floor: 50,
        ceil: 1000,
        providers: { meoo: { floor: 350, ceil: 1500, sourceId: 'local' } }
    }).some(msg => msg.includes('本地用量保护')), true);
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

test('evaluate 未配置渠道返回 null / 读不到读数标 unknown 且判跳过（不当 0）', () => {
    const { dir, file } = tempStateFile();
    const config = { routing: { balanceRange: normalizeBalanceRange(RACCOON_CONFIG) } };
    const client = { async accounts() { return { accounts: [] }; } };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    assert.equal(range.evaluate({ id: 'acc-1', provider: 'trae' }, raccoonUsage(100), 1), null);
    const errorReading = range.evaluate({ id: 'acc-1', provider: 'raccoon-plugin' }, { error: '读取失败' }, 1);
    assert.equal(errorReading.unknown, true);
    assert.equal(errorReading.blocked, true);
    assert.equal(errorReading.queryError, true);
    assert.equal(errorReading.remaining, null);
    const missing = range.evaluate({ id: 'acc-1', provider: 'raccoon-plugin' }, null, 1);
    assert.equal(missing.unknown, true);
    assert.equal(missing.queryError, false);
    assert.equal(missing.readingMissing, true);
    assert.equal(missing.blocked, true);
    assert.equal(missing.remaining, null);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('pickRangeReading 缺失 remaining 不当 0，百分比窗口不参与', () => {
    // 第一条窗口 remaining 缺失：跳过它，不能返回 0
    const withEmptyWindow = {
        windows: [
            { window: 'Empty', label: 'Empty', unit: 'credits', aside: false, remaining: null },
            { window: 'Credits', label: 'Credits', unit: 'credits', aside: false, remaining: 777 }
        ],
        quotaSources: []
    };
    assert.deepEqual(pickRangeReading(withEmptyWindow, ''), { remaining: 777, window: 'Credits', unit: 'credits' });
    // 显式窗口命中但单位是百分比：同样拒绝，不拿 80% 当 80 分
    const percentSource = {
        windows: [],
        quotaSources: [{ id: 'p', label: '百分比', unit: '%', remaining: 80 }]
    };
    assert.equal(pickRangeReading(percentSource, '百分比'), null);
    const percentWindow = {
        windows: [{ window: 'pct', label: 'pct', unit: '%', aside: false, remaining: 80 }],
        quotaSources: []
    };
    assert.equal(pickRangeReading(percentWindow, 'pct'), null);
    // 空串 / 布尔也不能被 Number 强转成 0
    const blank = { windows: [], quotaSources: [{ id: 'q', label: 'Q', unit: '积分', remaining: '' }] };
    assert.equal(pickRangeReading(blank, 'Q'), null);
});

test('validateBalanceRangeInput 拦住空值 / 越界，允许同族不同子渠道分开配', () => {
    assert.deepEqual(validateBalanceRangeInput({
        enabled: true,
        floor: 100,
        ceil: 1000,
        providers: { raccoon: { floor: 100, ceil: 1000, window: 'Credits', note: '' } }
    }), []);
    const blankFloor = validateBalanceRangeInput({ enabled: true, floor: '', ceil: 1000, providers: {} });
    assert.equal(blankFloor.some(item => item.includes('floor 不能为空')), true);
    const blankCeil = validateBalanceRangeInput({ enabled: true, floor: 100, ceil: null, providers: {} });
    assert.equal(blankCeil.some(item => item.includes('ceil 不能为空')), true);
    const reversed = validateBalanceRangeInput({
        enabled: true,
        floor: 100,
        ceil: 1000,
        providers: { raccoon: { floor: 1000, ceil: 100 } }
    });
    assert.equal(reversed.some(item => item.includes('上限 ceil 必须大于下限 floor')), true);
    const separateSubChannels = validateBalanceRangeInput({
        enabled: true,
        floor: 100,
        ceil: 1000,
        providers: {
            trae: { floor: 200, ceil: 1000, sourceId: 'credits_pool' },
            'trae-cn': { floor: 200, ceil: 1000, sourceId: 'window:script:Credits' }
        }
    }, { familyKeyOf: () => 'trae' });
    assert.deepEqual(separateSubChannels, [], '同族不同子渠道允许分开配来源');
});

test('精确渠道键优先、族键兜底：trae 与 trae-cn 分开各读各的来源，未单配的子渠道回退族规则', () => {
    const { dir, file } = tempStateFile();
    const config = {
        routing: {
            balanceRange: normalizeBalanceRange({
                enabled: true,
                floor: 100,
                ceil: 1000,
                providers: {
                    trae: { floor: 200, ceil: 1000, sourceId: 'credits_pool', window: '' },
                    'trae-cn': { floor: 180, ceil: 900, sourceId: 'window:script:Credits', window: '' },
                    autoclaw: { floor: 300, ceil: 1500, sourceId: 'account', window: '' }
                }
            })
        }
    };
    const sourcesByAccount = {
        't1': [{ id: 'credits_pool', label: '积分池', unit: '积分', remaining: 379.45 }],
        'tcn1': [{ id: 'window:script:Credits', label: 'Credits', unit: 'credits', remaining: 315.77 }],
        'ac-intl-1': [{ id: 'account', label: '总积分', unit: '积分', remaining: 2129 }]
    };
    const client = { async accounts() { return { accounts: [] }; } };
    const familyKeyOf = (p) => (p === 'trae-cn' ? 'trae' : (p === 'autoclaw-intl' ? 'autoclaw' : p));
    const range = createBalanceRange({
        config,
        client,
        stateFile: file,
        familyKeyOf,
        quotaSourcesOf: (id) => sourcesByAccount[id] || []
    });
    const accounts = [
        { id: 't1', provider: 'trae', accessId: 'agent2api', name: 'Trae号', usage: {} },
        { id: 'tcn1', provider: 'trae-cn', accessId: 'agent2api', name: 'TraeCN号', usage: {} },
        { id: 'ac-intl-1', provider: 'autoclaw-intl', accessId: 'agent2api', name: 'AutoClaw国际号', usage: {} }
    ];
    for (const a of accounts) {
        range.evaluate(a, a.usage, 1000);
    }
    const snapshot = range.status(accounts, new Map());
    assert.equal(snapshot.rows.length, 3);
    const [tRow, tcRow, acRow] = snapshot.rows;
    assert.equal(tRow.ruleKey, 'trae');
    assert.equal(tRow.remaining, 379.45);
    assert.equal(tRow.window, '积分池');
    assert.equal(tRow.floor, 200);
    assert.equal(tcRow.ruleKey, 'trae-cn');
    assert.equal(tcRow.remaining, 315.77);
    assert.equal(tcRow.window, 'Credits');
    assert.equal(tcRow.floor, 180);
    assert.equal(tcRow.ceil, 900);
    // 未单独配 autoclaw-intl：回退吃 autoclaw 族规则（sourceId=account，floor 300）
    assert.equal(acRow.ruleKey, 'autoclaw');
    assert.equal(acRow.remaining, 2129);
    assert.equal(acRow.floor, 300);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('evaluate 有读数（含隔夜超 6 小时旧读数 / usage.stale）照判迟滞，不按时间判过期', () => {
    const { dir, file } = tempStateFile();
    const config = { routing: { balanceRange: normalizeBalanceRange(RACCOON_CONFIG) } };
    const client = { async accounts() { return { accounts: [] }; } };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    const now = 1000 + 9 * 60 * 60 * 1000;
    // 未放量号：昨晚读数 500 在 floor(100)–ceil(1000) 之间，隔夜超 6 小时 + stale 标记也必须判攒分跳过，不能放行去消耗
    const overnightLow = raccoonUsage(500);
    overnightLow.at = 1000;
    overnightLow.stale = true;
    const lowResult = range.evaluate({ id: 'acc-low', provider: 'raccoon-plugin' }, overnightLow, now);
    assert.equal(lowResult.unknown, false);
    assert.equal('stale' in lowResult, false);
    assert.equal(lowResult.armed, false);
    assert.equal(lowResult.blocked, true);
    assert.equal(lowResult.remaining, 500);
    // 未放量号：昨晚读数 1200 ≥ ceil(1000)，隔夜照判放量
    const overnightHigh = raccoonUsage(1200);
    overnightHigh.at = 1000;
    const highResult = range.evaluate({ id: 'acc-high', provider: 'raccoon-plugin' }, overnightHigh, now);
    assert.equal(highResult.unknown, false);
    assert.equal(highResult.armed, true);
    assert.equal(highResult.blocked, false);
    // 已放量号：读数回落到 500（floor 100 以上）保持放量；掉到 90（≤ floor 100）才停选
    const stillArmedHigh = range.evaluate({ id: 'acc-high', provider: 'raccoon-plugin' }, overnightLow, now + 1000);
    assert.equal(stillArmedHigh.armed, true);
    assert.equal(stillArmedHigh.blocked, false);
    const stoppedHigh = range.evaluate({ id: 'acc-high', provider: 'raccoon-plugin' }, raccoonUsage(90), now + 1500);
    assert.equal(stoppedHigh.armed, false);
    assert.equal(stoppedHigh.blocked, true);
    range.evaluate({ id: 'acc-armed', provider: 'raccoon-plugin' }, overnightHigh, now);
    const stillArmed = range.evaluate({ id: 'acc-armed', provider: 'raccoon-plugin' }, raccoonUsage(150), now + 1000);
    assert.equal(stillArmed.armed, true);
    assert.equal(stillArmed.blocked, false);
    const disarmed = range.evaluate({ id: 'acc-armed', provider: 'raccoon-plugin' }, raccoonUsage(90), now + 2000);
    assert.equal(disarmed.armed, false);
    assert.equal(disarmed.blocked, true);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('evaluate 读数缺失 / 查询失败判跳过但不改放量状态，恢复读数后按原标记恢复，窗口变化才重置', () => {
    const { dir, file } = tempStateFile();
    const autoConfig = {
        enabled: true,
        floor: 100,
        ceil: 1000,
        providers: { 'raccoon-plugin': { floor: 100, ceil: 1000, window: '', note: '' } }
    };
    const config = { routing: { balanceRange: normalizeBalanceRange(autoConfig) } };
    const client = { async accounts() { return { accounts: [] }; } };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    const account = { id: 'acc-1', provider: 'raccoon-plugin', name: '小浣熊' };
    const armedUsage = raccoonUsage(1500);
    armedUsage.at = 1000;
    const armed = range.evaluate(account, armedUsage, 1000);
    assert.equal(armed.armed, true);
    // 读数缺失：判跳过，但原 armed 标记保留、不当 0
    const missing = range.evaluate(account, null, 2000);
    assert.equal(missing.unknown, true);
    assert.equal(missing.blocked, true);
    assert.equal(missing.armed, true);
    assert.equal(missing.remaining, null);
    // 查询报错导致快照无读数：同样判跳过、标 queryError、保留 armed
    const failed = range.evaluate(account, { error: '上游 401', at: 3000 }, 4000);
    assert.equal(failed.unknown, true);
    assert.equal(failed.blocked, true);
    assert.equal(failed.queryError, true);
    assert.equal(failed.armed, true);
    // 刷到有效读数：按保留的 armed 标记恢复（余额仍在 floor–ceil 之间也不重新攒分）
    const resumed = range.evaluate(account, raccoonUsage(800), 5000);
    assert.equal(resumed.unknown, false);
    assert.equal(resumed.armed, true);
    assert.equal(resumed.blocked, false);
    // 换到另一个窗口、读数在 floor 与 ceil 之间：旧的放量标记不能沿用
    const otherWindow = {
        windows: [{ window: 'Other', label: 'Other', unit: 'credits', aside: false, remaining: 500 }],
        quotaSources: [],
        at: 6000
    };
    const changed = range.evaluate(account, otherWindow, 7000);
    assert.equal(changed.window, 'Other');
    assert.equal(changed.armed, false);
    assert.equal(changed.blocked, true);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('手动同步只改 threshold 不改 sourceId；定时 / 启动 / 保存触发一律拒绝写网关', async () => {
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
        async usageSnapshot() { return { results: [] }; },
        async updateAccountLimiterGroups(id, limiterGroups) {
            writes.push({ id, limiterGroups });
            return { account: { id, limiterGroups: JSON.parse(JSON.stringify(limiterGroups)) } };
        }
    };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    // 任何非 manual 触发都直接拒绝，不发一次网关写请求
    for (const trigger of ['tick', 'boot', 'save', '']) {
        const refused = await range.calibrate(trigger);
        assert.equal(refused.reason, 'manual_only', `${trigger} 不得自动写网关`);
        assert.equal(refused.ok, false);
    }
    range.start();
    assert.equal(writes.length, 0, 'start 不得排任何自动写网关动作');

    const result = await range.calibrate('manual');
    assert.equal(result.ok, true);
    assert.equal(result.done, 1);
    assert.equal(result.unchanged, 1);
    // 只写需要改的号（acc-ok 已一致不写，trae 不在配置里不写）
    assert.equal(writes.length, 1);
    assert.equal(writes[0].id, 'acc-stale');
    const writtenCond = writes[0].limiterGroups[0].conditions[0];
    assert.equal(writtenCond.threshold, 100);
    // 关键：来源 id 保持用户原来的 window:script-0，绝不顺手「修正」成别的来源
    assert.equal(writtenCond.sourceId, 'window:script-0');
    assert.equal(writtenCond.source.id, 'window:script-0');
    // 其它字段原样带回
    assert.equal(writtenCond.comparison, 'lte');
    assert.equal(writes[0].limiterGroups[0].target, 'models');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.accounts['acc-stale'].gateway.threshold, 100);
    assert.equal(saved.accounts['acc-stale'].gateway.sourceId, 'window:script-0');
    assert.equal(saved.gateway.lastOk, true);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('pickSourceReadingBySourceId 与 findBalanceSkipGroupBySourceId 精确按来源 id 匹配（秒悟事故回归）', () => {
    const gwSources = [
        { id: 'account', label: '总积分', unit: '积分', remaining: 1475 },
        { id: 'window:script:登录赠送（7天）', label: '登录赠送（7天）', unit: '积分', remaining: 500 },
        { id: 'window:script:登录赠送（7天）-2', label: '登录赠送（7天）', unit: '积分', remaining: 500 },
        { id: 'window:script:登录赠送（7天）-3', label: '登录赠送（7天）', unit: '积分', remaining: 475 },
        { id: 'local', label: '本地用量保护', localOnly: true },
        { id: 'window:pct', label: '百分比窗口', unit: '%', remaining: 80 },
        { id: 'window:missing', label: '缺读数', unit: '积分', remaining: null }
    ];
    // 总积分读的是 account 行（1475），不是第一片礼包（500）
    assert.deepEqual(pickSourceReadingBySourceId(gwSources, 'account'), {
        remaining: 1475, window: '总积分', unit: '积分', sourceId: 'account'
    });
    // 同名片子按精确 id 取对应片，不抓第一行
    assert.equal(pickSourceReadingBySourceId(gwSources, 'window:script:登录赠送（7天）-3').remaining, 475);
    // local / 百分比 / 缺读数 / 不存在的来源一律返回 null，绝不拿 0 冒充
    assert.equal(pickSourceReadingBySourceId(gwSources, 'local'), null);
    assert.equal(pickSourceReadingBySourceId(gwSources, 'window:pct'), null);
    assert.equal(pickSourceReadingBySourceId(gwSources, 'window:missing'), null);
    assert.equal(pickSourceReadingBySourceId(gwSources, 'window:not-exist'), null);

    // 用户手工建的 account 350 组 + 另一来源规则：配别的来源绝不能抓到 account 组！
    const accountGroup = raccoonGroup(350, 'account', '');
    accountGroup.conditions[0].source = null;
    const groups = [accountGroup, raccoonGroup(20, 'window:script:Credits', 'Credits')];
    assert.equal(findBalanceSkipGroupBySourceId(groups, 'account')?.groupIndex, 0);
    assert.equal(findBalanceSkipGroupBySourceId(groups, 'window:script:登录赠送（7天）'), null);
    // account 也认网关空 sourceId 形态
    const emptySidGroup = raccoonGroup(1, '', '');
    emptySidGroup.conditions[0].source = null;
    assert.equal(findBalanceSkipGroupBySourceId([emptySidGroup], 'account')?.groupIndex, 0);
});

test('collectGatewayBalanceLimits 如实列出网关实际限制额度（与区间来源不同也照显示）', () => {
    const groups = [
        { action: 'skip', enabled: true, conditions: [{ metric: 'remaining', comparison: 'lt', models: [], sourceId: 'account', threshold: 150 }] },
        { action: 'skip', enabled: false, conditions: [{ metric: 'remaining', comparison: 'lte', models: [], sourceId: 'account', threshold: 999 }] }
    ];
    const sources = [{ id: 'account', label: '总积分', unit: '积分' }];
    const list = collectGatewayBalanceLimits(groups, sources, '积分');
    assert.equal(list.length, 1, '停用的条件组不算生效额度');
    assert.deepEqual(list[0], { threshold: 150, comparison: 'lt', sourceId: 'account', label: '总积分', unit: '积分' });
    // 来源快照还没同步到时也如实给出 account 与兜底单位，不返回空
    const fallback = collectGatewayBalanceLimits(groups, [], '积分');
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0].threshold, 150);
});

test('meoo 场景：选 sourceId=account 按总积分判迟滞；配置别的来源无对应组时手动同步只跳过不写', async () => {
    const { dir, file } = tempStateFile();
    const config = {
        routing: {
            balanceRange: normalizeBalanceRange({
                enabled: true,
                floor: 350,
                ceil: 1000,
                providers: { meoo: { floor: 350, ceil: 1000, sourceId: 'account', window: '' } }
            })
        }
    };
    const accountGroup = raccoonGroup(350, 'account', '');
    accountGroup.conditions[0].source = null;
    const gwAccount = {
        id: 'meoo-a1',
        provider: 'meoo',
        name: '19357273414',
        limiterGroups: [accountGroup]
    };
    const writes = [];
    const client = {
        async accounts() { return { accounts: [JSON.parse(JSON.stringify(gwAccount))] }; },
        async updateAccountLimiterGroups(id, limiterGroups) {
            writes.push({ id, limiterGroups });
            gwAccount.limiterGroups = JSON.parse(JSON.stringify(limiterGroups));
            return { account: gwAccount };
        }
    };
    const gwSources = [
        { id: 'account', label: '总积分', unit: '积分', remaining: 500 },
        { id: 'window:script:登录赠送（7天）', label: '登录赠送（7天）', unit: '积分', remaining: 500 }
    ];
    const quotaSourcesOf = (id) => (id === 'meoo-a1' ? gwSources : []);
    const range = createBalanceRange({
        config,
        client,
        stateFile: file,
        familyKeyOf: (p) => p,
        quotaSourcesOf,
        limiterGroupsOf: () => gwAccount.limiterGroups
    });
    const account = { id: 'meoo-a1', provider: 'meoo', accessId: 'agent2api', name: '19357273414' };
    // 总积分 500（旧窗口读数也是 500，先把总积分与礼包区分开：总积分 800、礼包 500）
    gwSources[0].remaining = 800;
    const eval800 = range.evaluate(account, { windows: [], quotaSources: [] }, 1000);
    assert.equal(eval800.remaining, 800, '必须读 account 总积分 800，不能读礼包片 500');
    assert.equal(eval800.blocked, true);
    assert.equal(eval800.unknown, false);

    // 手动同步：账号已有 account 组，把 threshold 对齐到 floor=350（已一致则 unchanged），sourceId 保持 account
    const sync1 = await range.calibrate('manual');
    assert.equal(sync1.done + sync1.unchanged, 1);
    assert.equal(gwAccount.limiterGroups[0].conditions[0].sourceId, 'account');
    // 网关只有 account 组，若配置成 window:script 来源（网关没这组），手动同步必须跳过、绝不改 account 组
    config.routing.balanceRange = normalizeBalanceRange({
        enabled: true,
        floor: 500,
        ceil: 1500,
        providers: { meoo: { floor: 500, ceil: 1500, sourceId: 'window:script:登录赠送（7天）', window: '' } }
    });
    range.markConfigChanged();
    const sync2 = await range.calibrate('manual');
    assert.equal(sync2.skipped, 1);
    assert.equal(sync2.done, 0);
    assert.equal(gwAccount.limiterGroups[0].conditions[0].sourceId, 'account');
    assert.equal(gwAccount.limiterGroups[0].conditions[0].threshold, 350, '人工设的 account 350 阈值绝不被改');

    // 当前选的是「登录赠送」来源：Router 能读到该来源积分 500（读数存在），但网关限制器没有这组 → 独立展示 found=false，绝不拿 account 的 350 冒充
    const st = range.status([{ ...account, usage: {} }], new Map([['meoo', '秒悟 Meoo']]));
    assert.equal(st.rows[0].gateway.found, false);
    assert.equal(st.rows[0].gateway.threshold, null);
    assert.equal(st.rows[0].unknown, false);
    assert.equal(st.rows[0].remaining, 500);
    // 切回 sourceId=account：实时列读到网关真实的 350 / account（即使配置 floor 是 350 也不自动写）
    config.routing.balanceRange = normalizeBalanceRange({
        enabled: true,
        floor: 500,
        ceil: 1500,
        providers: { meoo: { floor: 500, ceil: 1500, sourceId: 'account', window: '' } }
    });
    const st2 = range.status([{ ...account, usage: {} }], new Map([['meoo', '秒悟 Meoo']]));
    assert.equal(st2.rows[0].gateway.live, true);
    assert.equal(st2.rows[0].gateway.found, true);
    assert.equal(st2.rows[0].gateway.threshold, 350, '必须显示网关实时的 350，即使它不等于 floor 500 也不改它');
    assert.equal(st2.rows[0].gateway.sourceId, 'account');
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

test('calibrate 跳过停用条件组，不把它当成已写入', async () => {
    const { dir, file } = tempStateFile();
    const config = { routing: { balanceRange: normalizeBalanceRange(RACCOON_CONFIG) } };
    const disabledGroup = { ...raccoonGroup(200), enabled: false };
    const client = {
        async accounts() {
            return { accounts: [{ id: 'acc-1', provider: 'raccoon-plugin', name: 'A', limiterGroups: [disabledGroup] }] };
        },
        async usageSnapshot() { return { results: [] }; },
        async updateAccountLimiterGroups() { throw new Error('不该写网关'); }
    };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    const result = await range.calibrate('manual');
    assert.equal(result.skipped, 1);
    assert.equal(result.done, 0);
    // 全是跳过时不能报「成功」：页面要能看出没校准到东西
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.gateway.counts.skipped, 1);
    assert.match(saved.gateway.lastDetail, /跳过 1/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('restoreThresholds 按底稿还原原值，人工改过的不动', async () => {
    const { dir, file } = tempStateFile();
    const config = { routing: { balanceRange: normalizeBalanceRange(RACCOON_CONFIG) } };
    const writes = [];
    let current = { id: 'acc-1', provider: 'raccoon-plugin', name: 'A', limiterGroups: [raccoonGroup(200)] };
    const client = {
        async accounts() { return { accounts: [current] }; },
        async usageSnapshot() { return { results: [] }; },
        async updateAccountLimiterGroups(id, limiterGroups) {
            writes.push({ id, limiterGroups });
            current = { ...current, limiterGroups: JSON.parse(JSON.stringify(limiterGroups)) };
            return { account: current };
        }
    };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    // 先校准一次：阈值 200 → 100，并记下底稿
    const calibrated = await range.calibrate('manual');
    assert.equal(calibrated.done, 1);
    // 还原：写回底稿里的 200
    const restored = await range.restoreThresholds({});
    assert.equal(restored.ok, true);
    assert.equal(restored.done, 1);
    const written = writes[writes.length - 1].limiterGroups[0].conditions[0];
    assert.equal(written.threshold, 200);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('restoreThresholds 网关值被人工改过时跳过，不覆盖', async () => {
    const { dir, file } = tempStateFile();
    const config = { routing: { balanceRange: normalizeBalanceRange(RACCOON_CONFIG) } };
    let writes = 0;
    let current = { id: 'acc-1', provider: 'raccoon-plugin', name: 'A', limiterGroups: [raccoonGroup(200)] };
    const client = {
        async accounts() { return { accounts: [current] }; },
        async usageSnapshot() { return { results: [] }; },
        async updateAccountLimiterGroups(id, limiterGroups) {
            writes += 1;
            current = { ...current, limiterGroups: JSON.parse(JSON.stringify(limiterGroups)) };
            return { account: current };
        }
    };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    await range.calibrate('manual');
    // 人工把网关阈值改成 7
    current = { ...current, limiterGroups: [raccoonGroup(7)] };
    const restored = await range.restoreThresholds({});
    assert.equal(restored.skipped, 1);
    assert.equal(restored.done, 0);
    assert.equal(writes, 1, '人工改过之后不能再写');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('calibrate 配置变更时停手，不按旧区间继续写', async () => {
    const { dir, file } = tempStateFile();
    const config = { routing: { balanceRange: normalizeBalanceRange(RACCOON_CONFIG) } };
    const writes = [];
    const client = {
        async accounts() {
            return {
                accounts: [
                    { id: 'acc-1', provider: 'raccoon-plugin', name: 'A', limiterGroups: [raccoonGroup(200)] },
                    { id: 'acc-2', provider: 'raccoon-plugin', name: 'B', limiterGroups: [raccoonGroup(200)] }
                ]
            };
        },
        async usageSnapshot() { return { results: [] }; },
        async updateAccountLimiterGroups(id, limiterGroups) {
            writes.push({ id, limiterGroups });
            return { account: { id, limiterGroups: JSON.parse(JSON.stringify(limiterGroups)) } };
        }
    };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    // 第一次写完就改配置（模拟保存）：第二个号不该再按旧 floor 写
    const original = client.updateAccountLimiterGroups;
    client.updateAccountLimiterGroups = async (id, limiterGroups) => {
        const result = await original(id, limiterGroups);
        range.markConfigChanged();
        return result;
    };
    const result = await range.calibrate('manual');
    assert.equal(result.aborted, true);
    assert.equal(writes.length, 1, '配置变更后不该继续写第二个号');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('restoreThresholds 没有底稿时按网关缺省口径还原', async () => {
    const { dir, file } = tempStateFile();
    // 老版本状态文件：只有 gateway 写入记录、没有 base 底稿
    fs.writeFileSync(file, JSON.stringify({
        accounts: {
            'acc-1': {
                armed: false,
                gateway: { ok: true, threshold: 100, sourceId: 'window:script:Credits', enabled: true, at: 1, error: '' }
            }
        }
    }), 'utf8');
    const config = { routing: { balanceRange: normalizeBalanceRange({ ...RACCOON_CONFIG, enabled: false }) } };
    const writes = [];
    let current = { id: 'acc-1', provider: 'raccoon-plugin', name: 'A', limiterGroups: [raccoonGroup(100)] };
    const client = {
        async accounts() { return { accounts: [current] }; },
        async updateAccountLimiterGroups(id, limiterGroups) {
            writes.push({ id, limiterGroups });
            current = { ...current, limiterGroups: JSON.parse(JSON.stringify(limiterGroups)) };
            return { account: current };
        }
    };
    const range = createBalanceRange({
        config,
        client,
        stateFile: file,
        familyKeyOf: (p) => p,
        providerDefaultLimiters: () => ({ known: true, declared: [{ kind: 'balance', action: 'skip', threshold: 1 }] })
    });
    const result = await range.restoreThresholds({});
    assert.equal(result.ok, true);
    assert.equal(result.done, 1);
    const cond = writes[0].limiterGroups[0].conditions[0];
    assert.equal(cond.threshold, 1);
    assert.equal(cond.sourceId, '');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('status 与调度同口径：读数缺失标 unknown 且判跳过（不显示攒分中），有隔夜读数照常判', () => {
    const { dir, file } = tempStateFile();
    const config = { routing: { balanceRange: normalizeBalanceRange(RACCOON_CONFIG) } };
    const client = { async accounts() { return { accounts: [] }; } };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    const account = { id: 'acc-1', provider: 'raccoon-plugin', name: 'A' };
    // 先评估一次记下未放量状态（500 在 floor 100 ~ ceil 1000 之间）
    range.evaluate(account, raccoonUsage(500), 1);
    const missingSnapshot = range.status([{
        id: 'acc-1',
        provider: 'raccoon-plugin',
        name: 'A',
        usage: null
    }]);
    assert.equal(missingSnapshot.rows[0].unknown, true);
    assert.equal(missingSnapshot.rows[0].readingMissing, true);
    assert.equal(missingSnapshot.rows[0].queryError, false);
    assert.equal(missingSnapshot.rows[0].blocked, true, '缺读数时调度判跳过，页面也标跳过而非攒分中');
    assert.equal(missingSnapshot.rows[0].remaining, null);
    // 查询报错导致快照无读数：标 queryError 且判跳过
    const errorSnapshot = range.status([{
        id: 'acc-1',
        provider: 'raccoon-plugin',
        name: 'A',
        usage: { error: '上游 401' }
    }]);
    assert.equal(errorSnapshot.rows[0].unknown, true);
    assert.equal(errorSnapshot.rows[0].queryError, true);
    assert.equal(errorSnapshot.rows[0].blocked, true);
    // 隔夜旧读数（超 6 小时 + stale）：照常按读数判攒分，status 与 evaluate 一致
    const overnightUsage = raccoonUsage(500);
    overnightUsage.at = 1000;
    overnightUsage.stale = true;
    const overnightAccount = { ...account, usage: overnightUsage };
    const overnightEval = range.evaluate(overnightAccount, overnightUsage, 1000 + 8 * 60 * 60 * 1000);
    const overnightSnapshot = range.status([overnightAccount]);
    assert.equal(overnightEval.unknown, false);
    assert.equal(overnightEval.blocked, true);
    assert.equal(overnightSnapshot.rows[0].unknown, false);
    assert.equal(overnightSnapshot.rows[0].blocked, overnightEval.blocked);
    assert.equal(overnightSnapshot.rows[0].remaining, 500);
    fs.rmSync(dir, { recursive: true, force: true });
});

/** 接入层（workbuddy2api）的 usage 形状：适配器从 pool-accounts 造出来的额度窗口。 */
function hubUsage(credits, at = 1000) {
    return {
        at,
        snapshotAt: 0,
        credits: [],
        windows: [{
            group: 'credits',
            window: 'Credits',
            label: 'Credits',
            unit: 'credit',
            remaining: credits,
            limit: 5000,
            aside: false
        }]
    };
}

test('跨接入：接入层用复合键配规则、状态键带接入前缀，Agent2API 仍用裸键', () => {
    const { dir, file } = tempStateFile();
    const config = {
        routing: {
            balanceRange: normalizeBalanceRange({
                enabled: true,
                floor: 100,
                ceil: 1000,
                providers: {
                    // Agent2API 的裸渠道键（现有配置口径）
                    'raccoon-plugin': { floor: 100, ceil: 1000, window: 'Credits', note: '' },
                    // 接入层的复合渠道键
                    'workbuddy2api::wb': { floor: 500, ceil: 3000, window: 'Credits', note: '' }
                }
            })
        }
    };
    const client = { async accounts() { return { accounts: [] }; } };
    const familyKeyOf = (provider) => {
        const id = String(provider ?? '');
        if (id.includes('::')) {
            return id;
        }
        return id;
    };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf });

    // 接入层账号：provider 是复合键（hub 合并视图里就是这样），accessId 标出接入
    const hubAccount = {
        id: 'uid-a',
        provider: 'workbuddy2api::wb',
        accessId: 'workbuddy2api',
        name: 'Hub A号'
    };
    const blocked = range.evaluate(hubAccount, hubUsage(200), 1000);
    assert.equal(blocked.provider, 'workbuddy2api::wb');
    assert.equal(blocked.configKey, 'workbuddy2api::wb');
    assert.equal(blocked.accessId, 'workbuddy2api');
    assert.equal(blocked.floor, 500);
    assert.equal(blocked.ceil, 3000);
    assert.equal(blocked.blocked, true);

    // 到上限放量
    const armed = range.evaluate(hubAccount, hubUsage(3500), 2000);
    assert.equal(armed.armed, true);
    assert.equal(armed.blocked, false);

    // 状态键带接入前缀，不与 Agent2API 同名账号混
    const snapshot = range.stateSnapshot();
    assert.equal(Boolean(snapshot.accounts['workbuddy2api::uid-a']), true);
    assert.equal(Boolean(snapshot.accounts['uid-a']), false);

    // Agent2API 在接入层合并视图里 provider 是 agent2api::xxx，accessId=agent2api：
    // 仍按裸渠道 id 查规则、裸账号 id 存状态（现有 18 个号的标记不迁移）
    const a2aMerged = {
        id: 'raccoon-plugin-account-x',
        provider: 'agent2api::raccoon-plugin',
        accessId: 'agent2api',
        name: '小浣熊一号'
    };
    const a2aRange = range.evaluate(a2aMerged, raccoonUsage(500), 1000);
    assert.equal(a2aRange.configKey, 'raccoon-plugin');
    assert.equal(a2aRange.floor, 100);
    assert.equal(Boolean(range.stateSnapshot().accounts['raccoon-plugin-account-x']), true);

    fs.rmSync(dir, { recursive: true, force: true });
});

test('跨接入：status 吃接入层合并视图账号，行里带 accessId / configKey', () => {
    const { dir, file } = tempStateFile();
    const config = {
        routing: {
            balanceRange: normalizeBalanceRange({
                enabled: true,
                floor: 100,
                ceil: 1000,
                providers: { 'workbuddy2api::wb': { floor: 500, ceil: 3000, window: 'Credits', note: 'Hub 备注' } }
            })
        }
    };
    const client = { async accounts() { return { accounts: [] }; } };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    const fresh = Date.now();
    const hubAccounts = [{
        id: 'uid-a',
        provider: 'workbuddy2api::wb',
        accessId: 'workbuddy2api',
        name: 'Hub A号',
        usage: hubUsage(200, fresh)
    }];
    range.evaluate(hubAccounts[0], hubUsage(200, fresh), fresh);
    const snapshot = range.status(hubAccounts, new Map([['workbuddy2api::wb', 'WorkBuddy 账号池']]));
    assert.equal(snapshot.rows.length, 1);
    const row = snapshot.rows[0];
    assert.equal(row.accessId, 'workbuddy2api');
    assert.equal(row.configKey, 'workbuddy2api::wb');
    assert.equal(row.providerLabel, 'WorkBuddy 账号池');
    assert.equal(row.remaining, 200);
    assert.equal(row.floor, 500);
    assert.equal(row.ceil, 3000);
    assert.equal(row.note, 'Hub 备注');
    assert.equal(row.blocked, true);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('跨接入：同名渠道不串（Agent2API 的 raccoon 与 hub 的 raccoon 各吃各的规则）', () => {
    const { dir, file } = tempStateFile();
    const config = {
        routing: {
            balanceRange: normalizeBalanceRange({
                enabled: true,
                floor: 100,
                ceil: 1000,
                providers: {
                    'raccoon-plugin': { floor: 100, ceil: 1000, window: 'Credits', note: '' },
                    'workbuddy2api::raccoon': { floor: 900, ceil: 9999, window: 'Credits', note: '' }
                }
            })
        }
    };
    const client = { async accounts() { return { accounts: [] }; } };
    const range = createBalanceRange({ config, client, stateFile: file, familyKeyOf: (p) => p });
    // Agent2API 的 raccoon-plugin 只匹配自己的规则
    const a2a = range.evaluate({ id: 'a1', provider: 'raccoon-plugin', accessId: 'agent2api' }, raccoonUsage(500), 1000);
    assert.equal(a2a.configKey, 'raccoon-plugin');
    assert.equal(a2a.floor, 100);
    // hub 的 raccoon 只匹配自己的规则（floor 900）
    const hub = range.evaluate({ id: 'h1', provider: 'workbuddy2api::raccoon', accessId: 'workbuddy2api' }, hubUsage(500), 1000);
    assert.equal(hub.configKey, 'workbuddy2api::raccoon');
    assert.equal(hub.floor, 900);
    assert.equal(hub.blocked, true);
    fs.rmSync(dir, { recursive: true, force: true });
});
