import test from 'node:test';
import assert from 'node:assert/strict';
import { retryRoundOpen, needsDisable, disabledSchedulePayload, createGatewayCheckinSwitch } from '../src/gatewayCheckinSwitch.js';

/**
 * 网关签到自动守卫：停掉网关自己的主轮（enabled）与补签轮（retryTime），
 * 签到改由 Router 全天错峰执行。测试覆盖：开关判定、payload 构造、幂等与回读核对。
 */

test('retryRoundOpen：retryTime 有值才算开着，空串 / 缺失算关', () => {
    assert.equal(retryRoundOpen({ retryTime: '00:30' }), true);
    assert.equal(retryRoundOpen({ retryTime: '' }), false);
    assert.equal(retryRoundOpen({ retryTime: '   ' }), false);
    assert.equal(retryRoundOpen({}), false);
    assert.equal(retryRoundOpen(null), false);
});

/** 假网关客户端：返回固定条目。 */
function fakeClient(entries) {
    return {
        setKey() {},
        async checkinSchedules() {
            return {
                enabled: true,
                running: false,
                defaultRetryTime: '00:10',
                schedules: entries.map(entry => ({ ...entry })),
                providerOptions: []
            };
        }
    };
}

/** 一条典型的网关签到条目。 */
function entryOpen() {
    return {
        id: 'default',
        label: '',
        displayLabel: '10:01',
        enabled: true,
        time: '10:01',
        timeEnd: '16:10',
        providers: ['trae', 'raccoon'],
        providerTimes: {},
        retryTime: '00:30',
        retryGapMinutes: 10,
        retryLimit: 3
    };
}

test('status：折出摘要，开着 / 已关都如实报告', async () => {
    const entries = [entryOpen(), { ...entryOpen(), id: 'second', retryTime: '' }];
    const switcher = createGatewayCheckinSwitch({ config: {}, client: fakeClient(entries) });
    const state = await switcher.status(true);
    assert.equal(state.ok, true);
    assert.equal(state.masterEnabled, true);
    assert.equal(state.entries.length, 2);
    assert.equal(state.entries[0].retryOpen, true);
    assert.equal(state.entries[0].retryTime, '00:30');
    assert.equal(state.entries[0].providerCount, 2);
    assert.equal(state.entries[1].retryOpen, false);
});

test('status：网关读不到时回 ok=false + error，不抛', async () => {
    const client = {
        setKey() {},
        async checkinSchedules() {
            throw new Error('connect ECONNREFUSED');
        }
    };
    const switcher = createGatewayCheckinSwitch({ config: {}, client });
    const state = await switcher.status(true);
    assert.equal(state.ok, false);
    assert.match(state.error, /ECONNREFUSED/);
});

test('status：30 秒内走缓存（第二次不再打网关）', async () => {
    let calls = 0;
    const client = {
        setKey() {},
        async checkinSchedules() {
            calls += 1;
            return { enabled: true, schedules: [entryOpen()], providerOptions: [] };
        }
    };
    const switcher = createGatewayCheckinSwitch({ config: {}, client });
    await switcher.status(true);
    await switcher.status(false);
    assert.equal(calls, 1);
});

test('needsDisable：主轮开着或补签轮有值都要停；全关的条目不动', () => {
    assert.equal(needsDisable({ enabled: true, retryTime: '' }), true, '主轮开着要停');
    assert.equal(needsDisable({ enabled: false, retryTime: '00:30' }), true, '补签轮有值要停');
    assert.equal(needsDisable({ enabled: true, retryTime: '00:30' }), true);
    assert.equal(needsDisable({ enabled: false, retryTime: '' }), false, '已全关不动');
    assert.equal(needsDisable(null), false);
});

test('disabledSchedulePayload：整条回写，只翻 enabled / retryTime，业务字段原样保留', () => {
    const entry = {
        ...entryOpen(),
        timeEnd: '16:10',
        providerTimes: { trae: '10:05' },
        retryGapMinutes: 15,
        retryLimit: 5
    };
    const payload = disabledSchedulePayload(entry);
    assert.equal(payload.enabled, false);
    assert.equal(payload.retryTime, '');
    // 网关 upsert 是整条替换：这些字段漏了就会被清空，必须原样带回
    assert.equal(payload.time, '10:01');
    assert.equal(payload.timeEnd, '16:10');
    assert.deepEqual(payload.providers, ['trae', 'raccoon']);
    assert.deepEqual(payload.providerTimes, { trae: '10:05' });
    assert.equal(payload.retryGapMinutes, 15);
    assert.equal(payload.retryLimit, 5);
});

test('disabledSchedulePayload：缺 time / providers 拒绝回写（防把条目写坏）', () => {
    assert.throws(() => disabledSchedulePayload({ ...entryOpen(), time: '' }), /缺少 time/);
    assert.throws(() => disabledSchedulePayload({ ...entryOpen(), providers: [] }), /缺少 time/);
});

test('disabledSchedulePayload：timeEnd 为空时不带这个键（网关会把空串判成非法时刻，整条 400）', () => {
    // 网关 upsert：payload 里给了 timeEnd 就强校验（normalize_time），空串 = 非法 → 400，
    // 这条条目就永远停不掉、网关主轮照跑。不带键时网关按存量区间推导，语义不变。
    const payload = disabledSchedulePayload({ ...entryOpen(), timeEnd: '' });
    assert.equal('timeEnd' in payload, false, '空 timeEnd 不应出现在 payload 里');
    // 有值时必须原样带回（整条替换语义）
    const kept = disabledSchedulePayload({ ...entryOpen(), timeEnd: '16:10' });
    assert.equal(kept.timeEnd, '16:10');
});

test('enforce：一条条目写失败不影响其余条目继续停用，且失败原因带出来', async () => {
    // 场景：第一条缺 time（构造 payload 直接抛），第二条正常 —— 原来整轮跳出，
    // 第二条永远停不掉。现在逐条兜住，第二条照样停，回读核对时把原因一起报出来。
    const store = [
        { ...entryOpen(), id: 'broken', time: '' },
        { ...entryOpen(), id: 'ok1' }
    ];
    const client = {
        setKey() {},
        async checkinSchedules() {
            return { enabled: true, schedules: store.map(entry => ({ ...entry })), providerOptions: [] };
        },
        async saveCheckinSchedule(payload) {
            const index = store.findIndex(entry => entry.id === payload.id);
            store[index] = { ...store[index], ...payload };
            return {};
        }
    };
    const switcher = createGatewayCheckinSwitch({ config: {}, client });
    const result = await switcher.enforce();
    // ok1 被停掉了；broken 仍开着 → 整轮 verified=false
    assert.equal(result.verified, false);
    assert.equal(result.changed, 1, '正常那条必须停掉，不能被坏条目带崩整轮');
    assert.equal(store.find(entry => entry.id === 'ok1').enabled, false);
    assert.equal(store.find(entry => entry.id === 'broken').enabled, true);
    assert.match(result.lastError, /broken/, '失败原因要带条目 id，页面能看出是哪条写不进去');
});

test('enforce：停掉开着的条目，已关的不重复写；回读核对通过', async () => {
    const store = [entryOpen(), { ...entryOpen(), id: 'closed', enabled: false, retryTime: '' }];
    const saves = [];
    const client = {
        setKey() {},
        async checkinSchedules() {
            return { enabled: true, schedules: store.map(entry => ({ ...entry })), providerOptions: [] };
        },
        async saveCheckinSchedule(payload) {
            saves.push(payload);
            const index = store.findIndex(entry => entry.id === payload.id);
            store[index] = { ...payload };
            return {};
        }
    };
    const switcher = createGatewayCheckinSwitch({ config: {}, client });
    const result = await switcher.enforce();
    assert.equal(result.verified, true);
    assert.equal(result.changed, 1, '只有开着的那条要写，已关的不重复写（幂等）');
    assert.equal(saves.length, 1);
    assert.equal(saves[0].id, 'default');
    assert.equal(saves[0].enabled, false);
    assert.equal(saves[0].retryTime, '');
});

test('enforce：写后回读发现还有没停掉的，标 verified=false 并记错误', async () => {
    const client = {
        setKey() {},
        async checkinSchedules() {
            // 网关不认这次写入：回读永远是开着的
            return { enabled: true, schedules: [entryOpen()], providerOptions: [] };
        },
        async saveCheckinSchedule() {
            return {};
        }
    };
    const switcher = createGatewayCheckinSwitch({ config: {}, client });
    const result = await switcher.enforce();
    assert.equal(result.verified, false);
    assert.match(result.lastError, /回读核对失败/);
});
