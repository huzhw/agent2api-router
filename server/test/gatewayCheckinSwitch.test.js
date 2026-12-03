import test from 'node:test';
import assert from 'node:assert/strict';
import { retryRoundOpen, createGatewayCheckinSwitch } from '../src/gatewayCheckinSwitch.js';

/**
 * 网关补签开关（只读）：判断补签轮开没开、把网关读数折成页面摘要。
 * 背景见 gatewayCheckinSwitch.js 模块头 —— 网关补签轮同秒连打触发风控，
 * 开关就是签到条目的 retryTime（空串 = 关）；Router 只读不写。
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
