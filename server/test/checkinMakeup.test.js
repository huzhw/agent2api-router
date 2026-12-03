import test from 'node:test';
import assert from 'node:assert/strict';
import {
    beijingClock,
    parseHm,
    beijingTimeMs,
    buildMakeupPlan,
    latestMainRoundEnd,
    makeupStartTime,
    START_OFFSET_MIN
} from '../src/checkinMakeup.js';
import { normalizeCheckinMakeup } from '../src/routingStore.js';
import { DEFAULTS } from '../src/config.js';

/**
 * 每日补签：时刻换算、计划排序与配置校验。
 * 背景见 checkinMakeup.js 模块头 —— 网关批量补签同秒连打触发风控（2026-12-01 Trae 实锤），
 * 改由 Router 逐号错峰补，这里的判据是「同渠道两号一定隔够、跨渠道不早于跨渠道间隔」。
 */

/** 固定随机源：按序吐 0、0.5、0.9…，让断言可复现。 */
function deterministicRandom() {
    const seq = [0, 0.5, 0.9, 0.2, 0.7, 0.35, 0.6, 0.1, 0.85, 0.4];
    let cursor = 0;
    return () => seq[cursor++ % seq.length];
}

test('北京时间换算：不受机器本地时区影响（UTC+8 手算）', () => {
    // 2026-12-01 16:30 北京 = 08:30 UTC
    const ms = beijingTimeMs('2026-12-01', '16:30');
    assert.equal(new Date(ms).toISOString(), '2026-12-01T08:30:00.000Z');
    const clock = beijingClock(ms);
    assert.equal(clock.date, '2026-12-01');
    assert.equal(clock.time, '16:30');
    assert.equal(clock.minutes, 16 * 60 + 30);
});

test('parseHm：合法与非法时刻', () => {
    assert.equal(parseHm('16:30'), 16 * 60 + 30);
    assert.equal(parseHm('00:00'), 0);
    assert.equal(parseHm('23:59'), 23 * 60 + 59);
    assert.equal(parseHm('24:00'), null);
    assert.equal(parseHm('7:30'), null);
    assert.equal(parseHm(''), null);
    assert.equal(parseHm('abc'), null);
});

test('排计划：同渠道两号间隔 ≥ 同渠道最小间隔（逐渠道记时刻，穿插顺序也守住）', () => {
    const accounts = [
        { id: 'a1', name: 'A1', provider: 'trae' },
        { id: 'a2', name: 'A2', provider: 'trae' },
        { id: 'b1', name: 'B1', provider: 'raccoon' }
    ];
    const settings = {
        gapSecMin: 0,
        gapSecMax: 10,
        sameChannelGapMinSec: 1800,
        sameChannelGapMaxSec: 3600
    };
    const start = beijingTimeMs('2026-12-01', '16:30');
    const plan = buildMakeupPlan(accounts, settings, start, deterministicRandom());
    assert.equal(plan.length, 3);
    // 第一个号就是开始时刻
    assert.equal(plan[0].at, start);
    // 逐渠道校验：任何两个同渠道的号之间必须 ≥ 同渠道最小间隔（1800 秒）
    const lastAtByProvider = new Map();
    for (let index = 0; index < plan.length; index += 1) {
        const item = plan[index];
        const previous = lastAtByProvider.get(item.provider);
        if (previous !== undefined) {
            assert.ok(item.at - previous >= 1800 * 1000, `同渠道间隔不足：${item.at - previous}ms`);
        }
        if (index > 0) {
            const gapMs = item.at - plan[index - 1].at;
            assert.ok(gapMs >= 0, `时刻倒挂：${gapMs}ms`);
        }
        lastAtByProvider.set(item.provider, item.at);
    }
});

test('排计划：穿插顺序（trae → raccoon → trae）也守住同渠道间隔', () => {
    // 固定随机源让穿插顺序稳定：3 个号轮流取（trae / raccoon / trae）
    const accounts = [
        { id: 't1', name: 'T1', provider: 'trae' },
        { id: 't2', name: 'T2', provider: 'trae' },
        { id: 'r1', name: 'R1', provider: 'raccoon' }
    ];
    const settings = {
        gapSecMin: 0,
        gapSecMax: 0,
        sameChannelGapMinSec: 1800,
        sameChannelGapMaxSec: 1800
    };
    const start = beijingTimeMs('2026-12-01', '16:30');
    const plan = buildMakeupPlan(accounts, settings, start, deterministicRandom());
    assert.equal(plan.length, 3);
    const trae = plan.filter(item => item.provider === 'trae');
    assert.equal(trae.length, 2);
    // 两个 trae 无论隔着谁，间隔必须正好 30 分钟（固定间隔 1800 秒）
    assert.equal(trae[1].at - trae[0].at, 1800 * 1000);
});

test('排计划：23:30 封顶 —— 排不下的号不进计划', () => {
    // 同渠道 5 个号、间隔固定 30 分钟：16:30 开始只能排下 3 个（16:30 / 17:00 / 17:30 都远未超限），
    // 把开始挪到 22:40，30 分钟一个 → 22:40 / 23:10 / 23:40（超限砍掉）
    const accounts = [
        { id: 'x1', name: 'X1', provider: 'lobsterai' },
        { id: 'x2', name: 'X2', provider: 'lobsterai' },
        { id: 'x3', name: 'X3', provider: 'lobsterai' }
    ];
    const settings = {
        gapSecMin: 0,
        gapSecMax: 0,
        sameChannelGapMinSec: 1800,
        sameChannelGapMaxSec: 1800
    };
    const start = beijingTimeMs('2026-12-01', '22:40');
    const dayStart = beijingTimeMs('2026-12-01', '00:00');
    const plan = buildMakeupPlan(accounts, settings, start, deterministicRandom(), dayStart);
    assert.equal(plan.length, 2, '第三个号 23:40 超过 23:30 封顶，不该进计划');
    assert.equal(plan[0].at, start);
    assert.equal(plan[1].at - plan[0].at, 1800 * 1000);
});

test('排计划：全部同渠道时每个间隔都守同渠道区间', () => {
    const accounts = [
        { id: 'x1', name: 'X1', provider: 'lobsterai' },
        { id: 'x2', name: 'X2', provider: 'lobsterai' },
        { id: 'x3', name: 'X3', provider: 'lobsterai' }
    ];
    const settings = {
        gapSecMin: 0,
        gapSecMax: 0,
        sameChannelGapMinSec: 240,
        sameChannelGapMaxSec: 240
    };
    const plan = buildMakeupPlan(accounts, settings, 0, deterministicRandom());
    assert.equal(plan.length, 3);
    assert.equal(plan[1].at - plan[0].at, 240 * 1000);
    assert.equal(plan[2].at - plan[1].at, 240 * 1000);
});

test('排计划：空名单与缺字段账号安全跳过', () => {
    assert.deepEqual(buildMakeupPlan([], { gapSecMin: 0, gapSecMax: 0, sameChannelGapMinSec: 1800, sameChannelGapMaxSec: 1800 }, 0), []);
    const plan = buildMakeupPlan([{ id: '', provider: 'trae' }, { id: 'ok1', provider: 'trae' }], { gapSecMin: 0, gapSecMax: 0, sameChannelGapMinSec: 1800, sameChannelGapMaxSec: 1800 }, 0);
    assert.equal(plan.length, 1);
    assert.equal(plan[0].id, 'ok1');
});

test('补签配置校验：非法值回落默认，写反的区间对调（time 不再是配置项，忽略多余键）', () => {
    const normalized = normalizeCheckinMakeup({
        enabled: true,
        time: '25:99',
        gapSecMin: 300,
        gapSecMax: 0,
        sameChannelGapMinSec: -5,
        sameChannelGapMaxSec: 99999,
        maxAttempts: 99,
        retryGapMin: 0
    });
    assert.equal(normalized.enabled, true);
    assert.equal(normalized.time, undefined);
    assert.equal(normalized.gapSecMin, 0);
    assert.equal(normalized.gapSecMax, 300);
    assert.equal(normalized.sameChannelGapMinSec, 60);
    assert.equal(normalized.sameChannelGapMaxSec, 43200);
    assert.equal(normalized.maxAttempts, 5);
    assert.equal(normalized.retryGapMin, 1);
});

test('补签配置校验：整体缺省回到默认形状', () => {
    const normalized = normalizeCheckinMakeup(null);
    assert.deepEqual(normalized, DEFAULTS.routing.checkinMakeup);
});

test('网关主轮结束：取启用条目里最晚的 timeEnd，关掉的条目不算', () => {
    assert.equal(latestMainRoundEnd([
        { enabled: true, timeEnd: '16:10' },
        { enabled: true, timeEnd: '12:00' }
    ]), '16:10');
    // 关掉的条目到点也不跑，不该把补签起点往后推
    assert.equal(latestMainRoundEnd([
        { enabled: true, timeEnd: '11:00' },
        { enabled: false, timeEnd: '23:00' }
    ]), '11:00');
    assert.equal(latestMainRoundEnd([]), null);
    assert.equal(latestMainRoundEnd(null), null);
    assert.equal(latestMainRoundEnd([{ enabled: true, timeEnd: '乱写' }]), null);
});

test('补签开始时刻：网关主轮结束 + 30 分钟，跨零点回绕', () => {
    assert.equal(START_OFFSET_MIN, 30);
    assert.equal(makeupStartTime('16:10'), '16:40');
    assert.equal(makeupStartTime('10:01'), '10:31');
    assert.equal(makeupStartTime('23:50'), '00:20');
    assert.equal(makeupStartTime('23:30', 60), '00:30');
    assert.equal(makeupStartTime(''), null);
    assert.equal(makeupStartTime(null), null);
});

test('补签开始时刻：跟随网关窗口变化，不再写死 16:30', () => {
    const entries = [{ enabled: true, timeEnd: '18:00' }];
    assert.equal(makeupStartTime(latestMainRoundEnd(entries)), '18:30');
    const shifted = [{ enabled: true, timeEnd: '17:20' }];
    assert.equal(makeupStartTime(latestMainRoundEnd(shifted)), '17:50');
});
