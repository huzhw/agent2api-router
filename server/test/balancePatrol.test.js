import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    pickRangeValue,
    autoQueryOn,
    nextAccountId,
    effectiveRange,
    createBalancePatrol
} from '../src/balancePatrol.js';
import { normalizeBalancePatrol } from '../src/routingStore.js';
import { DEFAULTS } from '../src/config.js';

/**
 * 余额巡检：区间抽值、互斥判定、队首轮转、渠道节拍与配置校验。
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

/** 假网关客户端：accounts / accountUsage / setAccountsUsageQuery 三个口。 */
function fakeClient(accounts) {
    let list = accounts.map(item => ({ ...item }));
    const calls = [];
    return {
        calls,
        async accounts() {
            return { accounts: list, sorting: null };
        },
        async accountUsage(id) {
            calls.push(id);
            return { id, usage: { remaining: 10 }, error: null };
        },
        async setAccountsUsageQuery(ids, usageQuery) {
            const set = new Set(ids);
            list = list.map(item => (set.has(item.id)
                ? { ...item, usageQuery: { ...(item.usageQuery ?? {}), ...usageQuery } }
                : item));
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
        gapRangeSec: [0, 0],
        timeoutSec: 60,
        providerRanges: {},
        ...extra
    };
}

function makePatrol({ accounts, config = {}, activeAccountOf = () => '', channelActivityOf = () => null }) {
    const client = fakeClient(accounts);
    const patrol = createBalancePatrol({
        config: { routing: { balancePatrol: normalizeBalancePatrol(patrolConfig(config)) } },
        client,
        familyKeyOf: (provider) => String(provider ?? '').split('-plugin')[0],
        activeAccountOf,
        channelActivityOf,
        logLine: () => {},
        random: deterministicRandom(),
        stateFile: tempStateFile()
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

test('队首轮转：从上次的下一个开始，找不到从头开始', () => {
    assert.equal(nextAccountId(['a', 'b', 'c'], 'a'), 'b');
    assert.equal(nextAccountId(['a', 'b', 'c'], 'c'), 'a');
    assert.equal(nextAccountId(['a', 'b', 'c'], 'unknown'), 'a');
    assert.equal(nextAccountId([], 'a'), null);
});

test('活跃号要有真实请求才算：空闲渠道不展示活跃号，全部号走默认轮转', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
            { id: 'a2', provider: 'autoclaw', name: '号二', enabled: true, usageQuery: { enabled: false } }
        ],
        activeAccountOf: (family) => (family === 'autoclaw' ? 'a1' : ''),
        channelActivityOf: () => ({ inFlight: 0, lastServedAt: 0 })
    });
    const status = await patrol.status();
    assert.equal(status.channels[0].activeAccountId, '', '没请求的渠道不算有活跃号');
    const result = await patrol.tick();
    assert.equal(result.queried, 1);
    assert.deepEqual(client.calls, ['a1'], '空闲渠道所有号按默认队列轮转');
});

test('活跃号由请求触发：渠道接到请求后查它本人', async () => {
    const stateFile = tempStateFile();
    const now = Date.now();
    // 默认队列未到期；渠道刚接过请求（lastServedAt 前进）、上次活跃号查询水位更早
    fs.writeFileSync(stateFile, JSON.stringify({
        channels: {
            autoclaw: {
                nextAt: now + 600_000,
                activeCheckedServedAt: now - 5000,
                activeLastAt: now - 600_000,
                finishedAt: now - 600_000
            }
        },
        accounts: {}
    }));
    const client = fakeClient([
        { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
        { id: 'a2', provider: 'autoclaw', name: '号二', enabled: true, usageQuery: { enabled: false } }
    ]);
    const patrol = createBalancePatrol({
        config: { routing: { balancePatrol: normalizeBalancePatrol(patrolConfig()) } },
        client,
        familyKeyOf: (provider) => provider,
        activeAccountOf: () => 'a1',
        channelActivityOf: () => ({ inFlight: 0, lastServedAt: now }),
        logLine: () => {},
        random: deterministicRandom(),
        stateFile
    });
    patrol.start();
    patrol.stop();
    const first = await patrol.tick();
    assert.equal(first.queried, 1);
    assert.deepEqual(client.calls, ['a1'], '有请求才查活跃号本人');
    const status = await patrol.status();
    assert.equal(status.channels[0].lastLane, 'active');
    assert.equal(status.channels[0].activeTrafficPending, false, '查完这一批请求就不再重复触发');
});

test('活跃号防抖：刚查过的活跃号不会因连续请求重复查，默认队列也不插队', async () => {
    const stateFile = tempStateFile();
    const now = Date.now();
    fs.writeFileSync(stateFile, JSON.stringify({
        channels: { autoclaw: { activeLastAt: now, activeCheckedServedAt: now - 1000, nextAt: 0 } },
        accounts: {}
    }));
    const client = fakeClient([
        { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
        { id: 'a2', provider: 'autoclaw', name: '号二', enabled: true, usageQuery: { enabled: false } }
    ]);
    const patrol = createBalancePatrol({
        config: { routing: { balancePatrol: normalizeBalancePatrol(patrolConfig()) } },
        client,
        familyKeyOf: (provider) => provider,
        activeAccountOf: () => 'a1',
        channelActivityOf: () => ({ inFlight: 1, lastServedAt: now }),
        logLine: () => {},
        random: deterministicRandom(),
        stateFile
    });
    patrol.start();
    patrol.stop();
    const result = await patrol.tick();
    assert.equal(result.queried, 0);
    assert.deepEqual(client.calls, [], '防抖窗内不重复查，也不去查其它号');
});

test('活跃号不占默认队列：没有活跃号时默认队列照常轮转全部号', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
            { id: 'a2', provider: 'autoclaw', name: '号二', enabled: true, usageQuery: { enabled: false } }
        ],
        activeAccountOf: () => ''
    });
    const result = await patrol.tick();
    assert.equal(result.queried, 1);
    assert.deepEqual(client.calls, ['a1']);
    const status = await patrol.status();
    assert.equal(status.channels[0].activeAccountId, '');
    assert.equal(status.channels[0].nextAccountName, '号二');
});

test('默认轮转不查活跃号：活跃号只在活跃号线被查', async () => {
    const stateFile = tempStateFile();
    const now = Date.now();
    // 渠道刚接过请求（算活跃），活跃号已查过、没有待刷新；默认队列已到期
    fs.writeFileSync(stateFile, JSON.stringify({
        channels: { autoclaw: { nextAt: 0, lastAccountId: 'a2', activeCheckedServedAt: now + 1000 } },
        accounts: {}
    }));
    const client = fakeClient([
        { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
        { id: 'a2', provider: 'autoclaw', name: '号二', enabled: true, usageQuery: { enabled: false } }
    ]);
    const patrol = createBalancePatrol({
        config: { routing: { balancePatrol: normalizeBalancePatrol(patrolConfig()) } },
        client,
        familyKeyOf: (provider) => provider,
        activeAccountOf: () => 'a1',
        channelActivityOf: () => ({ inFlight: 0, lastServedAt: now }),
        logLine: () => {},
        random: deterministicRandom(),
        stateFile
    });
    patrol.start();
    patrol.stop();
    const result = await patrol.tick();
    assert.equal(result.queried, 1);
    assert.deepEqual(client.calls, ['a2'], '默认队列只能查非活跃号');
});

test('渠道覆盖优先于全局档位', () => {
    const settings = {
        idleRangeSec: [1500, 2700],
        providerRanges: { autoclaw: { idle: [2400, 3600] } }
    };
    assert.deepEqual(effectiveRange(settings, 'autoclaw'), [2400, 3600]);
    assert.deepEqual(effectiveRange(settings, 'trae'), [1500, 2700]);
});

test('配置校验：默认值同源、区间夹紧并对调、渠道覆盖丢弃非法条目', () => {
    const defaults = normalizeBalancePatrol(null);
    assert.deepEqual(defaults.idleRangeSec, DEFAULTS.routing.balancePatrol.idleRangeSec);
    assert.deepEqual(defaults.gapRangeSec, DEFAULTS.routing.balancePatrol.gapRangeSec);
    assert.equal(defaults.enabled, false);

    // 写反 + 超界：夹到 30–86400 后对调；gap 夹 0–600
    const fixed = normalizeBalancePatrol({
        idleRangeSec: [1, 999999],
        gapRangeSec: [900, 1],
        timeoutSec: 9999
    });
    assert.deepEqual(fixed.idleRangeSec, [30, 86400]);
    assert.deepEqual(fixed.gapRangeSec, [1, 600]);
    assert.equal(fixed.timeoutSec, 300);

    // 单值收成 [v,v]；非法渠道覆盖直接丢
    const single = normalizeBalancePatrol({
        idleRangeSec: 600,
        providerRanges: {
            autoclaw: { idle: 900 },
            trae: { idle: [1800, 2400] },
            bad: 'x',
            '': { idle: [60, 120] }
        }
    });
    assert.deepEqual(single.idleRangeSec, [600, 600]);
    assert.deepEqual(single.providerRanges.autoclaw, { idle: [900, 900] });
    assert.deepEqual(single.providerRanges.trae, { idle: [1800, 2400] });
    assert.equal(single.providerRanges.bad, undefined);
    assert.equal(single.providerRanges[''], undefined);
});

test('并发闸开着时巡检暂停：不发任何查询', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: true } }
        ]
    });
    const result = await patrol.tick();
    assert.equal(result.skipped, 'gateway-auto-on');
    assert.equal(client.calls.length, 0);
    const status = await patrol.status();
    assert.equal(status.paused, true);
    assert.match(status.pauseReason, /网关自动查询还开着/);
});

test('按渠道排队：一次只查一个号，轮一圈后回到第一个', async () => {
    const { patrol, client } = makePatrol({
        accounts: [
            { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
            { id: 'a2', provider: 'autoclaw', name: '号二', enabled: true, usageQuery: { enabled: false } },
            { id: 't1', provider: 'trae', name: 'Trae 号', enabled: true, usageQuery: { enabled: false } }
        ]
    });
    // 第一拍：渠道按账号顺序，先 autoclaw 队首 a1
    let result = await patrol.tick();
    assert.equal(result.queried, 1);
    assert.deepEqual(client.calls, ['a1']);
    // 第二拍：autoclaw 未到期，trae 到期 → 查 t1
    result = await patrol.tick();
    assert.equal(result.queried, 1);
    assert.deepEqual(client.calls, ['a1', 't1']);
    // 第三拍：两个渠道都没到期
    result = await patrol.tick();
    assert.equal(result.skipped, 'idle');
    assert.deepEqual(client.calls, ['a1', 't1']);
});

test('同渠道按队列轮转（第二轮到第二个号）', async () => {
    const stateFile = tempStateFile();
    const old = Date.now() - 60_000;
    // 预置上一轮查过 a1 且已过 20 秒锁：下一次到期该轮到 a2
    fs.writeFileSync(stateFile, JSON.stringify({
        channels: { autoclaw: { lastAccountId: 'a1', lastAt: old, finishedAt: old, nextAt: 0, lastOk: true, lastError: '' } },
        accounts: {}
    }));
    const client = fakeClient([
        { id: 'a1', provider: 'autoclaw', name: '号一', enabled: true, usageQuery: { enabled: false } },
        { id: 'a2', provider: 'autoclaw', name: '号二', enabled: true, usageQuery: { enabled: false } }
    ]);
    const patrol = createBalancePatrol({
        config: { routing: { balancePatrol: normalizeBalancePatrol(patrolConfig()) } },
        client,
        familyKeyOf: (provider) => provider,
        logLine: () => {},
        random: deterministicRandom(),
        stateFile
    });
    patrol.start();
    patrol.stop();
    const status = await patrol.status();
    assert.equal(status.channels[0].nextAccountName, '号二');
    await patrol.tick();
    assert.deepEqual(client.calls, ['a2']);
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

test('手动巡检忽略到期时刻：逐渠道各查一个号（同一渠道仍守 20 秒锁）', async () => {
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

test('进度落盘：下次时刻与每号结果写进状态文件', async () => {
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
    assert.equal(saved.channels.autoclaw.lastAccountId, 'a1');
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

test('手动巡检用最新账号清单做互斥校验：刚被重开的自动查询能拦住', async () => {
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
    assert.deepEqual(client.calls, [], '互斥不满足时一条查询都不该发');
    const statusAfter = await patrol.status();
    assert.equal(statusAfter.paused, true);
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
