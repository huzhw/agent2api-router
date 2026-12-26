import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    pickRangeValue,
    autoQueryOn,
    effectiveRange,
    effectiveSkip,
    egressOf,
    groupKeyOf,
    createBalancePatrol,
    backoffIntervalSec
} from '../src/balancePatrol.js';
import { normalizeBalancePatrol } from '../src/routingStore.js';
import { DEFAULTS } from '../src/config.js';

/**
 * 余额巡检：区间抽值、互斥判定、统一排期（每号一个 nextAt）、渠道节拍与配置校验。
 * 背景见 balancePatrol.js 模块头 —— 网关按账号到点齐查（2026-12-15 六个 AutoClaw 号
 * 同秒刷新后被上游封禁），Router 改按渠道排节拍、区间随机、逐号串行。
 */

/** 固定随机源：按序吐 0、0.5、0.9…，让断言可复现。 */
function deterministicRandom() {
    const seq = [0, 0.5, 0.9, 0.2, 0.7, 0.35, 0.6, 0.1, 0.85, 0.4];
    let cursor = 0;
    return () => seq[cursor++ % seq.length];
}

/** 临时目录：测试不写 server/data 下的真进度文件。 */
function tempStateFile() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-patrol-'));
    return path.join(dir, 'balance-patrol.json');
}

/** 假网关客户端：accounts / customProviders / accountUsage / setAccountsUsageQuery 四个口。 */
function fakeClient(accounts, options = {}) {
    let list = accounts.map(item => ({ ...item }));
    const calls = [];
    let writeCount = 0;
    return {
        calls,
        writes: () => writeCount,
        async accounts() {
            return { accounts: list, sorting: null };
        },
        async customProviders() {
            if (options.customProvidersError) {
                throw new Error('读自定义渠道失败');
            }
            return options.customProviders ?? [];
        },
        async accountUsage(id) {
            calls.push(id);
            return { id, usage: { remaining: 10 }, error: null };
        },
        async setAccountsUsageQuery(ids, usageQuery) {
            writeCount += 1;
            if (options.failWrite) {
                throw new Error('写网关失败');
            }
            const set = new Set(ids);
            // 与网关同口径：没有余额查询方案的自定义渠道会跳过 usageQuery 补丁
            const unsupported = new Set((options.customProviders ?? [])
                .filter(item => String(item.id ?? '').startsWith('custom-') && !String(item.balanceScheme ?? '').trim())
                .map(item => item.id));
            list = list.map(item => {
                if (!set.has(item.id)) {
                    return item;
                }
                if (unsupported.has(item.provider)) {
                    return item;
                }
                return { ...item, usageQuery: { ...(item.usageQuery ?? {}), ...usageQuery } };
            });
            return { ok: true };
        },
        current() {
            return list;
        }
    };
}

/** 测试用配置：区间收成单值，保证断言不依赖随机。 */
function patrolConfig(extra = {}) {
    return {
        enabled: true,
        idleRangeSec: [30, 30],
        activeRangeSec: [30, 30],
        gapRangeSec: [0, 0],
        timeoutSec: 60,
        providerRanges: {},
        ...extra
    };
}

function makePatrol({ accounts, config = {}, activeAccountOf = () => '', channelActivityOf = () => null, stateFile, failWrite = false, customProviders, customProvidersError = false } = {}) {
    const client = fakeClient(accounts, { failWrite, customProviders, customProvidersError });
    const patrol = createBalancePatrol({
        config: { routing: { balancePatrol: normalizeBalancePatrol(patrolConfig(config)) } },
        client,
        familyKeyOf: (provider) => String(provider ?? '').split('-plugin')[0],
        activeAccountOf,
        channelActivityOf,
        logLine: () => {},
        random: deterministicRandom(),
        stateFile: stateFile ?? tempStateFile()
    });
    return { patrol, client };
}

test('区间抽值：含端点、单值不动', () => {
    assert.equal(pickRangeValue([480, 720], () => 0), 480);
    assert.equal(pickRangeValue([480, 720], () => 0.9999), 720);
    assert.equal(pickRangeValue([600, 600], () => 0.5), 600);
    // 区间写反也能兜住（按对调后的 [480,720] 抽：0.5 → 600）
    assert.equal(pickRangeValue([720, 480], () => 0.5), 600);
});

test('网关自动查询判定：没配 usageQuery = 网关缺省自动查（算开）', () => {
    assert.equal(autoQueryOn({}), true, '没配 usageQuery 时网关缺省 60 秒自动查');
    assert.equal(autoQueryOn({ usageQuery: { enabled: true } }), true);
    assert.equal(autoQueryOn({ usageQuery: { enabled: false } }), false);
    assert.equal(autoQueryOn({ usageQuery: {} }), false, '有键但没开，网关 query_interval_of 返回 None');
});

test('档位区间：渠道覆盖优先于全局，活跃档与默认档互不串', () => {
    const settings = {
        idleRangeSec: [1500, 2700],
        activeRangeSec: [30, 30],
        providerRanges: { autoclaw: { idle: [2400, 3600], active: [45, 60] } }
    };
    assert.deepEqual(effectiveRange(settings, 'autoclaw', 'idle'), [2400, 3600]);
    assert.deepEqual(effectiveRange(settings, 'autoclaw', 'active'), [45, 60]);
    assert.deepEqual(effectiveRange(settings, 'trae', 'idle'), [1500, 2700]);
    assert.deepEqual(effectiveRange(settings, 'trae', 'active'), [30, 30]);
});

test('配置校验：默认值同源、三组区间夹紧并对调、渠道覆盖两档都收', () => {
    const defaults = normalizeBalancePatrol(null);
    assert.deepEqual(defaults.idleRangeSec, DEFAULTS.routing.balancePatrol.idleRangeSec);
    assert.deepEqual(defaults.activeRangeSec, DEFAULTS.routing.balancePatrol.activeRangeSec);
    assert.deepEqual(defaults.gapRangeSec, DEFAULTS.routing.balancePatrol.gapRangeSec);
    assert.equal(defaults.enabled, false);

    // 写反 + 超界：夹到允许范围后对调；gap 夹 0–600；active 夹 10–3600
    const fixed = normalizeBalancePatrol({
        idleRangeSec: [1, 999999],
        activeRangeSec: [900, 1],
        gapRangeSec: [900, 1],
        timeoutSec: 9999
    });
    assert.deepEqual(fixed.idleRangeSec, [30, 86400]);
    assert.deepEqual(fixed.activeRangeSec, [10, 900]);
    assert.deepEqual(fixed.gapRangeSec, [1, 600]);
    assert.equal(fixed.timeoutSec, 300);

    // 单值收成 [v,v]；非法渠道覆盖直接丢；只给一档也认
    const single = normalizeBalancePatrol({
        idleRangeSec: 600,
        activeRangeSec: 45,
        providerRanges: {
            autoclaw: { idle: 900 },
            trae: { idle: [1800, 2400], active: [40, 50] },
            bad: 'x',
            '': { idle: [60, 120] }
        }
    });
    assert.deepEqual(single.idleRangeSec, [600, 600]);
    assert.deepEqual(single.activeRangeSec, [45, 45]);
    assert.deepEqual(single.providerRanges.autoclaw, { idle: [900, 900] });
    assert.deepEqual(single.providerRanges.trae, { idle: [1800, 2400], active: [40, 50] });
    assert.equal(single.providerRanges.bad, undefined);
    assert.equal(single.providerRanges[''], undefined);
});

test('网关自动查询开着：先自动关闭再巡检（不再整轮暂停）', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: true, interval: 600 } }
        ]
    });
    const result = await patrol.tick();
    assert.equal(result.queried, 1, '关掉网关自动查询后照常巡检');
    assert.equal(client.writes(), 1, '先写一次 usageQuery.enabled=false');
    assert.equal(client.current()[0].usageQuery.enabled, false);
    assert.deepEqual(client.calls, ['a1']);
    const status = await patrol.status();
    assert.equal(status.paused, false);
    assert.equal(status.gatewayAutoOn, 0);
});

test('禁用号开着网关自动查询也会被关掉（网关心跳不看 enabled）', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            // 没配 usageQuery = 网关缺省 60 秒自动查；号本身已禁用
            { id: 'd1', provider: 'autoclaw', name: '禁用号', enabled: false }
        ]
    });
    const result = await patrol.tick();
    assert.equal(result.queried, 0, '禁用号不参与巡检排队');
    assert.equal(client.writes(), 1, '但它的网关自动查询必须关掉');
    assert.equal(client.current()[0].usageQuery.enabled, false);
    const status = await patrol.status();
    assert.equal(status.gatewayAutoOn, 0);
});

test('自定义渠道没有余额查询方案：网关不会自动查，不算互斥 offender，巡检照常跑', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'd1', provider: 'custom-c4c7211fe714', name: '禁用号', enabled: false, usageQuery: { enabled: true, interval: 600 } },
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } }
        ],
        customProviders: [{ id: 'custom-c4c7211fe714', name: 'Genpilot DCS', balanceScheme: '' }]
    });
    const result = await patrol.tick();
    assert.equal(result.queried, 1, '巡检不被无余额方案的禁用号卡住');
    assert.equal(client.writes(), 0, '不向网关写无方案渠道的 usageQuery');
    const status = await patrol.status();
    assert.equal(status.paused, false);
    assert.equal(status.gatewayAutoOn, 0);
    const auto = await patrol.gatewayAutoState();
    assert.deepEqual(auto.autoOn, []);
});

test('自定义渠道登记了余额查询方案：仍按原口径算开着并自动关闭', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'c1', provider: 'custom-abc123', name: '有方案号', enabled: false, usageQuery: { enabled: true, interval: 600 } }
        ],
        customProviders: [{ id: 'custom-abc123', name: '有方案渠道', balanceScheme: 'newapi' }]
    });
    const result = await patrol.tick();
    assert.equal(result.queried, 0, '禁用号不参与巡检排队');
    assert.equal(client.writes(), 1, '有余额方案的渠道照旧自动关闭');
    assert.equal(client.current()[0].usageQuery.enabled, false);
    const status = await patrol.status();
    assert.equal(status.paused, false);
    assert.equal(status.gatewayAutoOn, 0);
});

test('自定义渠道清单读失败：保守按支持处理，仍按原口径补写关闭', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'd1', provider: 'custom-c4c7211fe714', name: '禁用号', enabled: false, usageQuery: { enabled: true, interval: 600 } }
        ],
        customProvidersError: true
    });
    const auto = await patrol.gatewayAutoState();
    assert.equal(auto.autoOn.length, 1, '读不到清单时不放过开着自动查询的号');
    await patrol.disableGatewayAutoQuery();
    assert.equal(client.writes(), 1, '仍尝试批量关闭');
});

test('一键关闭网关自动查询：只有无余额查询方案的号开着时算成功', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'd1', provider: 'custom-c4c7211fe714', name: '禁用号', enabled: false, usageQuery: { enabled: true, interval: 600 } }
        ],
        customProviders: [{ id: 'custom-c4c7211fe714', name: 'Genpilot DCS', balanceScheme: '' }]
    });
    const result = await patrol.disableGatewayAutoQuery();
    assert.equal(result.ok, true);
    assert.equal(result.changed, 0);
    assert.deepEqual(result.remaining, []);
    assert.equal(client.writes(), 0);
});

test('自动关闭写不掉时暂停、不发查询，且一分钟内不重复写', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: true, interval: 600 } }
        ],
        failWrite: true
    });
    const first = await patrol.tick();
    assert.equal(first.skipped, 'gateway-auto-on');
    assert.equal(client.writes(), 1);
    assert.deepEqual(client.calls, [], '没关掉就不查');
    const status = await patrol.status();
    assert.equal(status.paused, true);
    assert.match(status.pauseReason, /自动关闭失败/);
    // 一分钟内再拍：不重复写网关，仍按「开着」暂停
    const second = await patrol.tick();
    assert.equal(second.skipped, 'gateway-auto-on');
    assert.equal(client.writes(), 1, '失败后一分钟内不重复写');
});

test('新号按渠道顺序错开：一批新号不会同秒全查', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
            { id: 'a2', provider: 'autoclaw', name: '号二', enabled: true, usageQuery: { enabled: false } },
            { id: 'a3', provider: 'autoclaw', name: '号三', enabled: true, usageQuery: { enabled: false } }
        ]
    });
    // 轮转间隔 30 秒 → 三个新号分别排在 +0 / +30 / +60 秒
    const status = await patrol.status();
    const rows = status.accounts.filter(row => row.family === 'autoclaw');
    const nextAts = rows.map(row => Number(row.nextAt)).sort((left, right) => left - right);
    assert.equal(nextAts.length, 3);
    assert.equal(nextAts[1] - nextAts[0], 30_000, '相邻两个号的首次到期错开一个轮转间隔');
    assert.equal(nextAts[2] - nextAts[1], 30_000);
    // 只有第一个号到期，tick 只查它一个
    const result = await patrol.tick();
    assert.equal(result.queried, 1);
    assert.deepEqual(client.calls, ['a1']);
});

test('忙渠道的其它号照常到期：不再被在途请求挡掉', async () => {
    const stateFile = tempStateFile();
    const now = Date.now();
    // a2 已经排好到期（nextAt 已过），渠道此刻有在途请求
    fs.writeFileSync(stateFile, JSON.stringify({
        channels: {},
        accounts: {
            a1: { at: now - 600_000, ok: true, error: '', name: '号一', provider: 'autoclaw', nextAt: now + 600_000, lane: 'default' },
            a2: { at: now - 600_000, ok: true, error: '', name: '号二', provider: 'autoclaw', nextAt: now - 1000, lane: 'default' }
        }
    }));
    const client = fakeClient([
        { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
        { id: 'a2', provider: 'autoclaw', name: '号二', enabled: true, usageQuery: { enabled: false } }
    ]);
    const patrol = createBalancePatrol({
        config: { routing: { balancePatrol: normalizeBalancePatrol(patrolConfig()) } },
        client,
        familyKeyOf: (provider) => provider,
        activeAccountOf: () => '',
        channelActivityOf: () => ({ inFlight: 2, lastServedAt: now }),
        logLine: () => {},
        random: deterministicRandom(),
        stateFile
    });
    patrol.start();
    patrol.stop();
    const result = await patrol.tick();
    assert.equal(result.queried, 1);
    assert.deepEqual(client.calls, ['a2'], '忙渠道里到期的其它号照样该查');
});

test('活跃号短档：上次查完又有新请求时按活跃间隔再查', async () => {
    const stateFile = tempStateFile();
    const now = Date.now();
    // 活跃号 a1 上次查于 40 秒前（短档已到期），之后渠道又接过请求（lastServedAt 更新）
    fs.writeFileSync(stateFile, JSON.stringify({
        channels: {},
        accounts: {
            a1: { at: now - 40_000, ok: true, error: '', name: '号一', provider: 'autoclaw', nextAt: now + 600_000, lane: 'default' }
        }
    }));
    const client = fakeClient([
        { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } }
    ]);
    const patrol = createBalancePatrol({
        config: { routing: { balancePatrol: normalizeBalancePatrol(patrolConfig()) } },
        client,
        familyKeyOf: (provider) => provider,
        activeAccountOf: () => 'a1',
        // 模拟渠道一直在接单：读到时始终有一个在途请求
        channelActivityOf: () => ({ inFlight: 1, lastServedAt: Date.now() }),
        logLine: () => {},
        random: deterministicRandom(),
        stateFile
    });
    patrol.start();
    patrol.stop();
    const result = await patrol.tick();
    assert.equal(result.queried, 1);
    assert.deepEqual(client.calls, ['a1'], '有新流量时活跃号被拉回短档');
    const status = await patrol.status();
    assert.equal(status.channels[0].activeTrafficPending, true, '查完仍有新流量 → 还有待刷新');
    // 短档到期 = 上次查询开始时刻 + 30 秒
    const due = status.accounts.find(row => row.id === 'a1').dueAt;
    assert.ok(due <= Date.now() + 30_000, '短档到期时刻不超过「上次查询 + 30 秒」');
});

test('活跃号短档到期但没有新请求：不补查，降回长档', async () => {
    const stateFile = tempStateFile();
    const now = Date.now();
    // 上次查于 10 秒前（短档已到期），之后没有新请求（lastServedAt 更早）
    fs.writeFileSync(stateFile, JSON.stringify({
        channels: {},
        accounts: {
            a1: { at: now - 10_000, ok: true, error: '', name: '号一', provider: 'autoclaw', nextAt: now - 1000, lane: 'active' }
        }
    }));
    const client = fakeClient([
        { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } }
    ]);
    const patrol = createBalancePatrol({
        config: { routing: { balancePatrol: normalizeBalancePatrol(patrolConfig()) } },
        client,
        familyKeyOf: (provider) => provider,
        activeAccountOf: () => 'a1',
        channelActivityOf: () => ({ inFlight: 0, lastServedAt: now - 600_000 }),
        logLine: () => {},
        random: deterministicRandom(),
        stateFile
    });
    patrol.start();
    patrol.stop();
    const status = await patrol.status();
    assert.equal(status.channels[0].activeTrafficPending, false, '没有新请求就不该再查');
    const row = status.accounts.find(item => item.id === 'a1');
    assert.equal(row.lane, 'default', '降回长档');
    assert.ok(row.nextAt > now, '下一次排在未来');
});

test('到期最久的号先查；同族被 20 秒渠道锁挡住时换下一个族', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
            { id: 't1', provider: 'trae', name: 'Trae 号', enabled: true, usageQuery: { enabled: false } }
        ]
    });
    const first = await patrol.tick();
    assert.equal(first.queried, 1);
    assert.deepEqual(client.calls, ['a1']);
    // 第二拍：autoclaw 的号刚查过（长档 30 秒 × 号数），trae 的新号已到期
    const second = await patrol.tick();
    assert.equal(second.queried, 1);
    assert.deepEqual(client.calls, ['a1', 't1']);
});

test('渠道锁：同一渠道 20 秒内不会再查第二个号（手动巡检撞上定时也不破）', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
            { id: 'a2', provider: 'autoclaw', name: '号二', enabled: true, usageQuery: { enabled: false } },
            { id: 't1', provider: 'trae', name: 'Trae 号', enabled: true, usageQuery: { enabled: false } }
        ]
    });
    const first = await patrol.tick();
    assert.equal(first.queried, 1);
    assert.deepEqual(client.calls, ['a1']);
    // 紧接着手动立即巡检：autoclaw 在锁窗内跳过，只能查另一个渠道 trae
    patrol.runNow();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual(client.calls, ['a1', 't1']);
    assert.equal(client.calls.includes('a2'), false, '同一渠道 20 秒内不得换号再查');
});

test('一键关闭网关自动查询：写后回读核对通过', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: true, interval: 600 } },
            { id: 'a2', provider: 'trae', name: '号二', enabled: true }
        ]
    });
    const result = await patrol.disableGatewayAutoQuery();
    assert.equal(result.ok, true);
    assert.equal(result.changed, 2);
    assert.deepEqual(result.remaining, []);
    assert.equal(client.current().every(item => item.usageQuery?.enabled === false), true);
    const status = await patrol.status();
    assert.equal(status.gatewayAutoOn, 0);
});

test('手动巡检逐渠道各查一个号（同一渠道仍守 20 秒锁）', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
            { id: 't1', provider: 'trae', name: 'Trae 号', enabled: true, usageQuery: { enabled: false } }
        ]
    });
    await patrol.tick();
    const started = patrol.runNow();
    assert.equal(started.started, true);
    await new Promise(resolve => setTimeout(resolve, 50));
    // 第一拍查了 a1；手动轮里 autoclaw 还在锁窗内跳过，只查 trae 的号
    assert.equal(client.calls.includes('t1'), true);
    assert.equal(client.calls.length, 2);
});

test('进度落盘：每号的 at / nextAt 写进状态文件', async () => {
    const stateFile = tempStateFile();
    const client = fakeClient([
        { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } }
    ]);
    const patrol = createBalancePatrol({
        config: { routing: { balancePatrol: normalizeBalancePatrol(patrolConfig()) } },
        client,
        familyKeyOf: (provider) => provider,
        logLine: () => {},
        random: deterministicRandom(),
        stateFile
    });
    await patrol.tick();
    assert.equal(fs.existsSync(stateFile), true);
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.ok(saved.accounts.a1.at > 0, '每号记录上次查询时刻');
    assert.ok(saved.accounts.a1.nextAt > 0, '每号记录下次查询时刻');
    assert.equal(saved.accounts.a1.ok, true);
});

test('每号结果按最近查询时刻裁剪：新号不会被老号挤掉', async () => {
    const stateFile = tempStateFile();
    const seeded = {};
    for (let index = 0; index < 500; index += 1) {
        seeded[`old${index}`] = { at: 1000 + index, ok: true, error: '', name: `old${index}`, provider: 'trae' };
    }
    fs.writeFileSync(stateFile, JSON.stringify({ channels: {}, accounts: seeded }));
    const client = fakeClient([
        { id: 'new1', provider: 'autoclaw', name: '新号', enabled: true, usageQuery: { enabled: false } }
    ]);
    const patrol = createBalancePatrol({
        config: { routing: { balancePatrol: normalizeBalancePatrol(patrolConfig()) } },
        client,
        familyKeyOf: (provider) => provider,
        logLine: () => {},
        random: deterministicRandom(),
        stateFile
    });
    // 启动时装载进度文件（与线上 start() 同口径），装完立刻停掉定时器
    patrol.start();
    patrol.stop();
    await patrol.tick();
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(saved.accounts.new1?.ok, true, '新写入的号必须保留');
    assert.equal(Object.keys(saved.accounts).length, 500, '裁剪后仍是最多 500 条');
    assert.equal(saved.accounts.old0, undefined, '最旧的一条被裁掉');
    assert.equal(saved.accounts.old1 !== undefined, true, '次旧的一条保留');
});

test('全局间隔固定：查询后抽一次，到期前不重抽', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
            { id: 't1', provider: 'trae', name: 'Trae 号', enabled: true, usageQuery: { enabled: false } }
        ],
        config: { gapRangeSec: [60, 60] }
    });
    const first = await patrol.tick();
    assert.equal(first.queried, 1);
    const second = await patrol.tick();
    assert.equal(second.skipped, 'gap', '间隔没等够时不该发下一条');
    assert.deepEqual(client.calls, ['a1']);
});

test('手动巡检用最新账号清单做互斥校验：刚被重开的自动查询会被关掉再查', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } }
        ]
    });
    // 先把 30 秒缓存灌满（此时自动查询是关的）
    await patrol.status();
    const statusBefore = await patrol.status();
    assert.equal(statusBefore.gatewayAutoOn, 0);
    // 模拟刚在网关界面把自动查询打开
    client.current()[0].usageQuery = { enabled: true };
    patrol.runNow();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(client.writes(), 1, '手动巡检前先自动关掉仍开着的号');
    assert.equal(client.current()[0].usageQuery.enabled, false);
    assert.deepEqual(client.calls, ['a1'], '关掉后照常逐渠道巡检');
});

test('手动巡检进度：逐渠道计数，结束后 active=false', async () => {
    const { patrol } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
            { id: 't1', provider: 'trae', name: 'Trae 号', enabled: true, usageQuery: { enabled: false } }
        ]
    });
    const started = patrol.runNow();
    assert.equal(started.started, true);
    await new Promise(resolve => setTimeout(resolve, 100));
    const status = await patrol.status();
    assert.equal(status.runProgress.active, false);
    assert.equal(status.runProgress.total, 2);
    assert.equal(status.runProgress.done, 2);
    assert.equal(status.runProgress.finishedAt > 0, true);
});

/**
 * 分组口径 groupBy（2026-12-16）：
 * - 出口键取 host:port（不是 label），direct 归一、rotate / 解析失败单桶；
 * - egress 模式= 渠道族 + 出口，同族不同出口各算一组（各自 20 秒锁与轮转周期）；
 * - 默认 family 模式行为不变（同族不同出口仍一组）。
 */
test('出口键：直连 / host:port / 轮询 / 解析失败四种桶', () => {
    assert.equal(egressOf(null).key, 'direct');
    assert.equal(egressOf({}).key, 'direct');
    assert.equal(egressOf({ proxy: { source: 'direct', label: '直连' } }).key, 'direct', '直连归一成一桶');
    const pool = egressOf({ proxy: { source: 'pool', label: 'ECS2-3330', protocol: 'socks5', host: '49.234.196.207', port: 3330 } });
    assert.equal(pool.key, '49.234.196.207:3330', '键取 host:port，不拿 label');
    assert.equal(pool.label, 'ECS2-3330');
    const renamed = egressOf({ proxy: { source: 'pool', label: '我改了个名', protocol: 'socks5', host: '49.234.196.207', port: 3330 } });
    assert.equal(renamed.key, pool.key, '同一个出口改 label 不拆组');
    assert.equal(egressOf({ proxy: { source: 'rotate', label: '轮询全部代理（3 个出口）' } }).key, 'rotate');
    assert.equal(egressOf({ proxy: { source: 'pool', label: '解析失败', error: '连接被拒' } }).key, 'fail');
    assert.equal(egressOf({ proxy: { source: 'pool', host: '1.1.1.1', port: 0 } }).key, 'fail', '缺端口不能拿 host 当键');
    // 接入层合并视图把 proxy 放在 meta 里（registry 账号是平铺的）——两种形状都要认
    const viaMeta = egressOf({ meta: { proxy: { source: 'pool', host: '49.234.196.207', port: 3330 } } });
    assert.equal(viaMeta.key, '49.234.196.207:3330');
    assert.equal(egressOf({ meta: { proxy: { source: 'direct' } } }).key, 'direct');
});

test('groupKey：family 模式 = 族键；egress 模式 = 族键@出口键', () => {
    const account = { proxy: { source: 'pool', protocol: 'socks5', host: '1.2.3.4', port: 3330, label: 'P1' } };
    assert.equal(groupKeyOf('minimax-code', account, 'family'), 'minimax-code');
    assert.equal(groupKeyOf('minimax-code', account, 'egress'), 'minimax-code@1.2.3.4:3330');
    assert.equal(groupKeyOf('minimax-code', {}, 'egress'), 'minimax-code@direct');
});

test('配置校验：groupBy 只认 family / egress，缺省回落默认（egress）', () => {
    assert.equal(normalizeBalancePatrol(null).groupBy, 'egress', '默认按渠道 + 出口');
    assert.equal(normalizeBalancePatrol({ groupBy: 'egress' }).groupBy, 'egress');
    assert.equal(normalizeBalancePatrol({ groupBy: 'family' }).groupBy, 'family');
    assert.equal(normalizeBalancePatrol({ groupBy: 'proxy' }).groupBy, 'egress', '拼错回落默认');
    assert.equal(DEFAULTS.routing.balancePatrol.groupBy, 'egress', '出厂默认 = 按渠道 + 出口');
    assert.deepEqual(DEFAULTS.routing.balancePatrol.idleRangeSec, [900, 1500], '默认轮转 15–25 分');
    assert.deepEqual(DEFAULTS.routing.balancePatrol.activeRangeSec, [60, 90], '活跃号 60–90 秒');
    assert.deepEqual(DEFAULTS.routing.balancePatrol.gapRangeSec, [15, 30], '全局间隔 15–30 秒');
});

test('区间覆盖：先查分组键，查不到回退渠道族键（老配置继续生效）', () => {
    const settings = {
        idleRangeSec: [1500, 2700],
        activeRangeSec: [30, 30],
        providerRanges: {
            'minimax-code': { idle: [1800, 2400] },
            'minimax-code@49.234.196.207:3330': { idle: [300, 600], active: [20, 20] }
        }
    };
    const keys = ['minimax-code@49.234.196.207:3330', 'minimax-code'];
    assert.deepEqual(effectiveRange(settings, keys, 'idle'), [300, 600], '分组键优先');
    assert.deepEqual(effectiveRange(settings, keys, 'active'), [20, 20]);
    const fallbackKeys = ['minimax-code@39.97.52.202:3330', 'minimax-code'];
    assert.deepEqual(effectiveRange(settings, fallbackKeys, 'idle'), [1800, 2400], '没配分组键回退族键');
});

test('egress 分组：同族不同出口拆成多组，同出口归一组', async () => {
    const poolA = { source: 'pool', protocol: 'socks5', host: '1.1.1.1', port: 3330, label: 'A' };
    const poolB = { source: 'pool', protocol: 'socks5', host: '2.2.2.2', port: 3330, label: 'B' };
    const { patrol } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'minimax-code', name: '号一', enabled: true, usageQuery: { enabled: false }, proxy: poolA },
            { id: 'a2', provider: 'minimax-code', name: '号二', enabled: true, usageQuery: { enabled: false }, proxy: poolA },
            { id: 'b1', provider: 'minimax-code', name: '号三', enabled: true, usageQuery: { enabled: false }, proxy: poolB },
            { id: 'd1', provider: 'minimax-code', name: '号四', enabled: true, usageQuery: { enabled: false } }
        ],
        config: { groupBy: 'egress' }
    });
    const status = await patrol.status();
    assert.equal(status.groupBy, 'egress');
    assert.equal(status.channels.length, 3, '同族拆成 3 组（A / B / 直连）');
    const groupA = status.channels.find(row => row.groupKey === 'minimax-code@1.1.1.1:3330');
    assert.ok(groupA, '同出口两个号归一组');
    assert.equal(groupA.accountCount, 2);
    assert.equal(groupA.family, 'minimax-code');
    assert.equal(groupA.byEgress, true);
    assert.equal(groupA.egress.label, 'A');
    // 同出口两个号：每号周期 = 间隔 × 组内号数（测试配置间隔 30 秒，组内 2 个默认号 → 60 秒）
    assert.deepEqual(groupA.cycleRangeSec, [60, 60]);
    const direct = status.channels.find(row => row.groupKey === 'minimax-code@direct');
    assert.ok(direct);
    assert.equal(direct.accountCount, 1);
    // 账号行带出口标签与分组键
    const rowA1 = status.accounts.find(row => row.id === 'a1');
    assert.equal(rowA1.groupKey, 'minimax-code@1.1.1.1:3330');
    assert.equal(rowA1.egress.label, 'A');
    assert.equal(rowA1.byEgress, true);
    const rowD1 = status.accounts.find(row => row.id === 'd1');
    assert.equal(rowD1.egress.label, '直连');
});

test('family 模式不吃代理：同族不同出口仍是一组（显式切 family 才这样）', async () => {
    const { patrol } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'minimax-code', name: '号一', enabled: true, usageQuery: { enabled: false }, proxy: { source: 'pool', host: '1.1.1.1', port: 3330 } },
            { id: 'b1', provider: 'minimax-code', name: '号二', enabled: true, usageQuery: { enabled: false }, proxy: { source: 'pool', host: '2.2.2.2', port: 3330 } }
        ],
        config: { groupBy: 'family' }
    });
    const status = await patrol.status();
    assert.equal(status.groupBy, 'family');
    assert.equal(status.channels.length, 1);
    assert.equal(status.channels[0].accountCount, 2);
    assert.equal(status.channels[0].byEgress, false);
});

test('egress 模式：20 秒锁按组生效——不同出口可接连查，同出口仍互锁', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'minimax-code', name: '号一', enabled: true, usageQuery: { enabled: false }, proxy: { source: 'pool', host: '1.1.1.1', port: 3330 } },
            { id: 'b1', provider: 'minimax-code', name: '号二', enabled: true, usageQuery: { enabled: false }, proxy: { source: 'pool', host: '2.2.2.2', port: 3330 } }
        ],
        config: { groupBy: 'egress' }
    });
    const first = await patrol.tick();
    assert.equal(first.queried, 1);
    const second = await patrol.tick();
    assert.equal(second.queried, 1, '另一个出口的组没被上一组的 20 秒锁挡住');
    assert.equal(client.calls.length, 2);

    // 同出口两个号：第一拍查完，第二拍不得在 20 秒锁内换号再查
    const blocked = makePatrol({
        accounts: [
            { id: 'a1', provider: 'minimax-code', name: '号一', enabled: true, usageQuery: { enabled: false }, proxy: { source: 'pool', host: '1.1.1.1', port: 3330 } },
            { id: 'a2', provider: 'minimax-code', name: '号二', enabled: true, usageQuery: { enabled: false }, proxy: { source: 'pool', host: '1.1.1.1', port: 3330 } }
        ],
        config: { groupBy: 'egress' }
    });
    const firstB = await blocked.patrol.tick();
    assert.equal(firstB.queried, 1);
    const secondB = await blocked.patrol.tick();
    assert.equal(secondB.queried, 0, '同出口 20 秒内不换号');
    assert.equal(blocked.client.calls.length, 1);
});

/**
 * 不查余额（providerRanges[key].skip，2026-12-18）：
 * - 写在分组键只跳该分组，写在渠道族键跳整族（两种分组模式都生效）；
 * - 跳过的分组不进排期、不参与 tick / 手动巡检分母 / 全局下次巡检；历史记录保留，恢复后继续排期。
 */
test('不查余额：effectiveSkip 分组键只跳该分组，渠道族键跳整族', () => {
    const settings = {
        providerRanges: {
            'minimax-code@1.1.1.1:3330': { skip: true },
            trae: { skip: true }
        }
    };
    assert.equal(effectiveSkip(settings, ['minimax-code@1.1.1.1:3330', 'minimax-code']), true, '分组键跳过');
    assert.equal(effectiveSkip(settings, ['minimax-code@2.2.2.2:3330', 'minimax-code']), false, '同族另一个出口不受影响');
    assert.equal(effectiveSkip(settings, ['trae@1.1.1.1:3330', 'trae']), true, '渠道族键跳整族');
    assert.equal(effectiveSkip(settings, ['trae@direct', 'trae']), true);
    assert.equal(effectiveSkip(settings, ['autoclaw@direct', 'autoclaw']), false, '没配的分组照常查');
    assert.equal(effectiveSkip({ providerRanges: { 'trae@direct': { skip: true } } }, ['TRAE@DIRECT', 'trae']), true, '候选键大小写不敏感');
});

test('配置校验：providerRanges 保留 skip:true，只有 skip 的条目也收，skip 非 true 丢弃', () => {
    const normalized = normalizeBalancePatrol({
        providerRanges: {
            'minimax-code@1.1.1.1:3330': { skip: true },
            trae: { idle: [1800, 2400], skip: true },
            bad: { skip: 'yes' }
        }
    });
    assert.deepEqual(normalized.providerRanges['minimax-code@1.1.1.1:3330'], { skip: true });
    assert.deepEqual(normalized.providerRanges.trae, { idle: [1800, 2400], skip: true });
    assert.equal(normalized.providerRanges.bad, undefined, 'skip 不是布尔 true 不算');
});

test('不查余额：跳过的分组不排期、不查询，状态标记 skipped，恢复后继续排期', async () => {
    const poolA = { source: 'pool', protocol: 'socks5', host: '1.1.1.1', port: 3330, label: 'A' };
    const poolB = { source: 'pool', protocol: 'socks5', host: '2.2.2.2', port: 3330, label: 'B' };
    const stateFile = tempStateFile();
    const client = fakeClient([
        { id: 'a1', provider: 'minimax-code', name: 'A号', enabled: true, usageQuery: { enabled: false }, proxy: poolA },
        { id: 'b1', provider: 'minimax-code', name: 'B号', enabled: true, usageQuery: { enabled: false }, proxy: poolB }
    ]);
    const config = {
        routing: {
            balancePatrol: normalizeBalancePatrol(patrolConfig({
                groupBy: 'egress',
                providerRanges: { 'minimax-code@1.1.1.1:3330': { skip: true } }
            }))
        }
    };
    const patrol = createBalancePatrol({
        config,
        client,
        familyKeyOf: (provider) => String(provider ?? '').split('-plugin')[0],
        activeAccountOf: () => '',
        channelActivityOf: () => null,
        logLine: () => {},
        random: deterministicRandom(),
        stateFile
    });
    const status = await patrol.status();
    const groupA = status.channels.find(row => row.groupKey === 'minimax-code@1.1.1.1:3330');
    const groupB = status.channels.find(row => row.groupKey === 'minimax-code@2.2.2.2:3330');
    assert.equal(groupA.skipped, true);
    assert.equal(groupA.skipReason, 'config');
    assert.equal(groupB.skipped, false);
    assert.equal(status.accounts.find(row => row.id === 'a1').skipped, true);
    assert.equal(status.accounts.find(row => row.id === 'b1').skipped, false);
    assert.ok(status.nextAt > 0, '全局下次巡检只看未跳过的号');

    // 定时巡检只查未跳过的出口
    const result = await patrol.tick();
    assert.equal(result.queried, 1);
    assert.deepEqual(client.calls, ['b1']);

    // 手动立即巡检也不把跳过的分组算进分母
    patrol.runNow();
    await new Promise(resolve => setTimeout(resolve, 60));
    const afterRun = await patrol.status();
    assert.equal(afterRun.runProgress.total, 1);
    assert.equal(afterRun.runProgress.done, 1);
    assert.equal(client.calls.includes('a1'), false, '不查余额的号一次都不打');

    // 恢复：去掉 skip 后恢复排期并查询
    config.routing.balancePatrol = normalizeBalancePatrol(patrolConfig({ groupBy: 'egress' }));
    const restored = await patrol.status();
    assert.equal(restored.channels.find(row => row.groupKey === 'minimax-code@1.1.1.1:3330').skipped, false);
    assert.equal(restored.accounts.find(row => row.id === 'a1').skipped, false);
    await patrol.tick();
    assert.equal(client.calls.includes('a1'), true, '恢复后重新排队查询');
});

test('不查余额：渠道族键写在 egress 模式下跳整族的所有出口', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'minimax-code', name: '号一', enabled: true, usageQuery: { enabled: false }, proxy: { source: 'pool', host: '1.1.1.1', port: 3330 } },
            { id: 'b1', provider: 'minimax-code', name: '号二', enabled: true, usageQuery: { enabled: false }, proxy: { source: 'pool', host: '2.2.2.2', port: 3330 } }
        ],
        config: { groupBy: 'egress', providerRanges: { 'minimax-code': { skip: true } } }
    });
    const status = await patrol.status();
    assert.equal(status.channels.every(row => row.skipped === true), true);
    assert.equal(status.nextAt, 0, '全部跳过时没有下次巡检');
    const result = await patrol.tick();
    assert.equal(result.queried, 0);
    assert.equal(client.calls.length, 0);
});

/**
 * 没有余额查询方案的自定义渠道：
 * 网关查余额必回「该提供商没有登记余额查询方案」，巡检不要反复去打；
 * 整组账号所属渠道都无方案时自动不排期、不查询，状态标 skipped / skipReason='unsupported'。
 * 补登记查询方案后（自定义渠道清单刷新）自动恢复。
 */
test('没登记余额查询方案的自定义渠道：不排期、不查询，状态标 unsupported，补方案后恢复', async () => {
    const customProviders = [{ id: 'custom-c4c7211fe714', name: 'Genpilot DCS', balanceScheme: '' }];
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'g1', provider: 'custom-c4c7211fe714', name: '无方案号', enabled: true, usageQuery: { enabled: false } },
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } }
        ],
        customProviders
    });
    const status = await patrol.status();
    const group = status.channels.find(row => row.family === 'custom-c4c7211fe714');
    assert.equal(group.skipped, true);
    assert.equal(group.skipReason, 'unsupported');
    const account = status.accounts.find(row => row.id === 'g1');
    assert.equal(account.skipped, true);
    assert.equal(account.skipReason, 'unsupported');
    assert.equal(status.accounts.find(row => row.id === 'a1').skipped, false);

    const result = await patrol.tick();
    assert.equal(result.queried, 1);
    assert.deepEqual(client.calls, ['a1'], '无余额查询方案的号一次都不打');

    // 恢复：自定义渠道补登记余额查询方案 → 强制刷新清单后恢复排期
    customProviders[0].balanceScheme = 'newapi';
    await patrol.gatewayAutoState();
    const restored = await patrol.status();
    assert.equal(restored.channels.find(row => row.family === 'custom-c4c7211fe714').skipped, false);
    assert.equal(restored.accounts.find(row => row.id === 'g1').skipped, false);
    await patrol.tick();
    assert.equal(client.calls.includes('g1'), true, '补方案后重新排队查询');
});

test('backoffIntervalSec：至少 5 分钟起、逐次翻倍、封顶 60 分钟；正常间隔更长时不缩短', () => {
    assert.equal(backoffIntervalSec(60, 1), 300);
    assert.equal(backoffIntervalSec(60, 2), 600);
    assert.equal(backoffIntervalSec(60, 3), 1200);
    assert.equal(backoffIntervalSec(60, 4), 2400);
    assert.equal(backoffIntervalSec(60, 5), 3600);
    assert.equal(backoffIntervalSec(60, 12), 3600);
    assert.equal(backoffIntervalSec(1200, 1), 1200, '正常间隔已是 20 分钟，首次失败不缩成 5 分钟');
    assert.equal(backoffIntervalSec(1200, 2), 2400);
    assert.equal(backoffIntervalSec(1200, 3), 3600);
});

/** 造一份预置 failStreak 的状态文件并让 client.accountUsage 按 succeed 返回成功或失败 */
function seedPatrolFailure({ prevStreak, succeed, lane = 'active', config = {} }) {
    const stateFile = tempStateFile();
    const now = Date.now();
    fs.writeFileSync(stateFile, JSON.stringify({
        channels: {},
        accounts: {
            a1: { at: now - 120000, nextAt: now - 1000, lane, ok: false, error: 'prev fail', failStreak: prevStreak }
        }
    }));
    const accounts = [{ id: 'a1', provider: 'dumate', name: '搭子号', enabled: true, usageQuery: { enabled: false } }];
    const { patrol, client } = makePatrol({
        accounts,
        stateFile,
        config: { activeRangeSec: [60, 60], idleRangeSec: [900, 900], gapRangeSec: [0, 0], ...config },
        activeAccountOf: () => 'a1',
        channelActivityOf: () => ({ inFlight: 1, lastServedAt: Date.now() })
    });
    client.accountUsage = async (id) => {
        client.calls.push(id);
        if (succeed) {
            return { id, usage: { remaining: 10 }, error: null };
        }
        return { id, error: '百度搭子返回 502：上游未提供具体原因' };
    };
    patrol.start();
    patrol.stop();
    return { patrol, client };
}

test('巡检失败退避：活跃号查询 502 时不按 60 秒活跃档重戳，首次失败退避到 5 分钟且不被新流量拉前', async () => {
    const { patrol } = seedPatrolFailure({ prevStreak: 0, succeed: false });
    const before = Date.now();
    const r = await patrol.tick();
    assert.equal(r.queried, 1);
    const st = await patrol.status();
    const row = st.accounts.find(item => item.id === 'a1');
    assert.equal(row.failStreak, 1);
    assert.equal(row.lastOk, false);
    // dueAt = nextAt（即使 fresh=true 有在途请求也不拉前）
    assert.equal(row.dueAt, row.nextAt, '退避中不被新请求 / 在途请求提前拉前');
    const deltaMs = row.nextAt - before;
    assert.ok(deltaMs >= 295000 && deltaMs <= 305000, `首次失败应在约 300 秒后重查，实际 ${deltaMs}ms`);
});

test('巡检失败退避：第 2、3 次连续失败逐次翻倍；查成功一次立刻恢复活跃档并清零 failStreak', async () => {
    const p2 = seedPatrolFailure({ prevStreak: 1, succeed: false });
    await p2.patrol.tick();
    const r2 = (await p2.patrol.status()).accounts.find(item => item.id === 'a1');
    assert.equal(r2.failStreak, 2);
    const d2 = r2.nextAt - r2.lastAt;
    assert.ok(d2 >= 595000 && d2 <= 615000, `第 2 次失败约 600 秒，实际 ${d2}ms`);

    const p3 = seedPatrolFailure({ prevStreak: 4, succeed: true, lane: 'active' });
    await p3.patrol.tick();
    const row = (await p3.patrol.status()).accounts.find(item => item.id === 'a1');
    assert.equal(row.failStreak, 0, '查成功一次立即清零连续失败');
    assert.equal(row.lastOk, true);
    assert.equal(row.lane, 'active', '成功恢复活跃号正常档位');
    const dOk = row.nextAt - row.lastAt;
    assert.ok(dOk >= 59000 && dOk <= 65000, `恢复后回到活跃档 60 秒，实际 ${dOk}ms`);
});
