import test from 'node:test';
import assert from 'node:assert/strict';
import {
    beijingClock,
    parseHm,
    beijingTimeMs,
    buildMakeupPlan,
    latestMainRoundEnd,
    makeupStartTime,
    earliestMainRoundStart,
    buildProviderStartTimes,
    classifyCheckinFailure,
    shouldRetryAccount,
    reconcileSignedItems,
    shouldResumeManualRound,
    MANUAL_RESUME_INTERVAL_SEC,
    START_OFFSET_MIN,
    EVENING_PROVIDER,
    EVENING_START,
    EVENING_END,
    EVENING_MAX_ATTEMPTS
} from '../src/checkinMakeup.js';
import { normalizeCheckinMakeup } from '../src/routingStore.js';
import { DEFAULTS } from '../src/config.js';
import { normalizeClaimCredit, parseClaimAmount } from '../../shared/creditDaily.js';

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

test('排计划：重启续跑带上各渠道已排时刻，同渠道不连打', () => {
    // 场景还原：服务 11:44 签过 codearts，12:00 重启后主轮重排，
    // 若不带 seed，codearts 会从 now 重新起算被 1 分钟后再打一次（上游风控抓的就是这个）。
    const accounts = [
        { id: 'c2', name: 'C2', provider: 'codearts' },
        { id: 'c3', name: 'C3', provider: 'codearts' },
        { id: 't2', name: 'T2', provider: 'trae' }
    ];
    const settings = {
        gapSecMin: 0,
        gapSecMax: 0,
        sameChannelGapMinSec: 1800,
        sameChannelGapMaxSec: 1800
    };
    const start = beijingTimeMs('2026-12-01', '12:00');
    // codearts 11:44:48 刚签过、trae 11:59:44 刚签过
    const seed = new Map([
        ['codearts', beijingTimeMs('2026-12-01', '11:44')],
        ['trae', beijingTimeMs('2026-12-01', '11:59')]
    ]);
    const plan = buildMakeupPlan(
        accounts, settings, start, deterministicRandom(),
        beijingTimeMs('2026-12-01', '00:00'), null, seed
    );
    assert.equal(plan.length, 3);
    // 每个号都必须等够「同渠道上次 + 30 分钟」，不能从 12:00 直接排
    const codearts = plan.filter(item => item.provider === 'codearts');
    assert.equal(codearts.length, 2);
    const codeartsSeed = beijingTimeMs('2026-12-01', '11:44');
    assert.ok(codearts[0].at - codeartsSeed >= 1800 * 1000, '第一个 codearts 没等够同渠道间隔');
    assert.equal(codearts[1].at - codearts[0].at, 1800 * 1000);
    const trae = plan.find(item => item.provider === 'trae');
    assert.ok(trae.at - beijingTimeMs('2026-12-01', '11:59') >= 1800 * 1000, 'trae 没等够同渠道间隔');
});

test('排计划：seed 为空或非法时不报错，行为与不传一致', () => {
    const accounts = [{ id: 'a1', name: 'A1', provider: 'trae' }];
    const settings = { gapSecMin: 0, gapSecMax: 0, sameChannelGapMinSec: 1800, sameChannelGapMaxSec: 1800 };
    const start = beijingTimeMs('2026-12-01', '16:30');
    const base = buildMakeupPlan(accounts, settings, start, deterministicRandom());
    // 空 Map、非法值、null 都不该影响排期
    assert.deepEqual(
        buildMakeupPlan(accounts, settings, start, deterministicRandom(), null, null, new Map()),
        base
    );
    assert.deepEqual(
        buildMakeupPlan(accounts, settings, start, deterministicRandom(), null, null, new Map([['trae', 0], ['', 123]])),
        base
    );
});

test('排计划：空名单与缺字段账号安全跳过', () => {
    assert.deepEqual(buildMakeupPlan([], { gapSecMin: 0, gapSecMax: 0, sameChannelGapMinSec: 1800, sameChannelGapMaxSec: 1800 }, 0), []);
    const plan = buildMakeupPlan([{ id: '', provider: 'trae' }, { id: 'ok1', provider: 'trae' }], { gapSecMin: 0, gapSecMax: 0, sameChannelGapMinSec: 1800, sameChannelGapMaxSec: 1800 }, 0);
    assert.equal(plan.length, 1);
    assert.equal(plan[0].id, 'ok1');
});

// ── 同渠道间隔按「渠道族」算（AGENTS 1.7：trae-cn 与 trae 是同一家上游）──
// 背景：只按真渠道 id 算的话，trae 与 trae-cn（同族）的号会背靠背打同一家上游，
// 正是风控抓的连打模式。familyKeyOf 由 index.js 注入（裸渠道 id 的族表）。

test('排计划：familyKeyOf 注入后同族两个渠道的号守同一个间隔', () => {
    const accounts = [
        { id: 't1', name: 'T1', provider: 'trae' },
        { id: 't2', name: 'T2', provider: 'trae-cn' }
    ];
    const settings = { gapSecMin: 0, gapSecMax: 0, sameChannelGapMinSec: 1800, sameChannelGapMaxSec: 1800 };
    const start = beijingTimeMs('2026-12-01', '16:30');
    const familyOf = (provider) => (provider === 'trae' || provider === 'trae-cn' ? 'trae' : provider);
    const plan = buildMakeupPlan(
        accounts, settings, start, deterministicRandom(),
        beijingTimeMs('2026-12-01', '00:00'), null, null, familyOf
    );
    assert.equal(plan.length, 2);
    // 两个号渠道 id 不同、但同族 —— 间隔必须按同渠道算（1800 秒）
    assert.equal(plan[1].at - plan[0].at, 1800 * 1000, '同族两个渠道被排成了背靠背');
});

test('排计划：seed 里按成员渠道记的时刻也归到族上（重启续跑不漏间隔）', () => {
    const accounts = [{ id: 't2', provider: 'trae-cn' }];
    const settings = { gapSecMin: 0, gapSecMax: 0, sameChannelGapMinSec: 1800, sameChannelGapMaxSec: 1800 };
    const start = beijingTimeMs('2026-12-01', '16:30');
    const familyOf = (provider) => (provider === 'trae' || provider === 'trae-cn' ? 'trae' : provider);
    // 16:30 时同族主渠道刚签过（16:29）
    const seed = new Map([['trae', beijingTimeMs('2026-12-01', '16:29')]]);
    const plan = buildMakeupPlan(
        accounts, settings, start, deterministicRandom(),
        beijingTimeMs('2026-12-01', '00:00'), null, seed, familyOf
    );
    assert.equal(plan.length, 1);
    assert.ok(plan[0].at - beijingTimeMs('2026-12-01', '16:29') >= 1800 * 1000, '同族 seed 没有生效');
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

test('网关主轮开始：取启用条目里最早的 time，关掉的条目不算', () => {
    assert.equal(earliestMainRoundStart([
        { enabled: true, time: '10:01' },
        { enabled: true, time: '08:30' },
        { enabled: false, time: '06:00' }
    ]), '08:30');
    assert.equal(earliestMainRoundStart([]), null);
    assert.equal(earliestMainRoundStart(null), null);
    assert.equal(earliestMainRoundStart([{ enabled: true, time: '乱写' }]), null);
    // Router 全接管后条目停用，仍要能读到窗口参考
    assert.equal(earliestMainRoundStart([{ enabled: false, time: '10:01' }], true), '10:01');
    assert.equal(latestMainRoundEnd([{ enabled: false, timeEnd: '16:10' }], true), '16:10');
});

test('排计划：传 limitMs 时按它封顶（调用方给更早的上限时）', () => {
    const accounts = [
        { id: 'a1', name: 'A1', provider: 'trae' },
        { id: 'a2', name: 'A2', provider: 'trae' },
        { id: 'a3', name: 'A3', provider: 'trae' }
    ];
    const settings = { gapSecMin: 0, gapSecMax: 0, sameChannelGapMinSec: 1800, sameChannelGapMaxSec: 1800 };
    const start = beijingTimeMs('2026-12-01', '08:00');
    const deadline = beijingTimeMs('2026-12-01', '09:41');
    const plan = buildMakeupPlan(accounts, settings, start, deterministicRandom(), beijingTimeMs('2026-12-01', '00:00'), deadline);
    // 08:00 / 08:30 两个号排得下，第三个 09:00 之后仍会超 09:41 吗？08:00+1800+1800=09:00 ≤ 09:41，三个都能排
    assert.equal(plan.length, 3);
    for (const item of plan) {
        assert.ok(item.at <= deadline, `排期 ${new Date(item.at).toISOString()} 不应超过截止点`);
    }
    // 把截止压到 08:45：第三个号（09:00）必须被砍掉
    const tightDeadline = beijingTimeMs('2026-12-01', '08:45');
    const tightPlan = buildMakeupPlan(accounts, settings, start, deterministicRandom(), beijingTimeMs('2026-12-01', '00:00'), tightDeadline);
    assert.equal(tightPlan.length, 2);
    for (const item of tightPlan) {
        assert.ok(item.at <= tightDeadline);
    }
});

test('配置校验：boot 块缺省 / 非法值回落默认（主轮只有开关与起点）', () => {
    const defaults = normalizeCheckinMakeup(null);
    assert.deepEqual(defaults.boot, { enabled: true, startTime: '08:00' });

    // 非法起点回落默认；多余旧字段（leadMinutes）被丢弃
    const bad = normalizeCheckinMakeup({ boot: { enabled: false, startTime: '25:99', leadMinutes: 999 } });
    assert.equal(bad.boot.enabled, false);
    assert.equal(bad.boot.startTime, '08:00');
    assert.equal(bad.boot.leadMinutes, undefined);

    // 合法值原样保留
    const good = normalizeCheckinMakeup({ boot: { enabled: true, startTime: '07:30' } });
    assert.deepEqual(good.boot, { enabled: true, startTime: '07:30' });
});

test('配置校验：不参与签到的渠道名单（缺项补默认、显式空数组保留、非法项丢弃）', () => {
    // 老库没有这一项：补默认（ZCode 不参与签到）
    const defaults = normalizeCheckinMakeup(null);
    assert.deepEqual(defaults.skipProviders, ['zcode-plugin']);

    // 用户把名单清空：保留空数组，不回填默认
    const cleared = normalizeCheckinMakeup({ skipProviders: [] });
    assert.deepEqual(cleared.skipProviders, []);

    // 非法项（非字符串 / 空串）丢弃，重复项去重
    const custom = normalizeCheckinMakeup({ skipProviders: [' zcode ', 'trae', '', 'trae', 42] });
    assert.deepEqual(custom.skipProviders, ['zcode', 'trae']);
});

test('排计划：账号 notBefore 生效 —— 渠道窗口没到不提前签', () => {
    const day = '2026-12-01';
    const start = beijingTimeMs(day, '08:00');
    const qoderFloor = beijingTimeMs(day, '10:01');
    const accounts = [
        { id: 'q1', name: 'Q1', provider: 'qoder', notBefore: qoderFloor },
        { id: 'q2', name: 'Q2', provider: 'qoder', notBefore: qoderFloor },
        { id: 't1', name: 'T1', provider: 'trae' }
    ];
    const settings = { gapSecMin: 0, gapSecMax: 0, sameChannelGapMinSec: 1800, sameChannelGapMaxSec: 1800 };
    const plan = buildMakeupPlan(accounts, settings, start, deterministicRandom(), beijingTimeMs(day, '00:00'));
    const qoder = plan.filter(item => item.provider === 'qoder');
    assert.equal(qoder.length, 2);
    assert.ok(qoder[0].at >= qoderFloor, 'qoder 第一个号不能早于 10:01');
    assert.ok(qoder[1].at >= qoder[0].at + 1800 * 1000, 'qoder 同渠道间隔仍要守住');
});

test('排计划：全部被上限剪掉时 cappedCount > 0（调用方据此不把本轮标成已完成）', () => {
    // 20 个同渠道号、同渠道间隔固定 30 分钟，23:35 才开始排 → 一个都排不进
    const accounts = Array.from({ length: 20 }, (_, i) => ({ id: `a${i}`, provider: 'trae' }));
    const settings = { gapSecMin: 0, gapSecMax: 10, sameChannelGapMinSec: 1800, sameChannelGapMaxSec: 1800 };
    // 北京 2026-12-03 23:35 = UTC 15:35；当天北京零点 = UTC 前一日 16:00
    const dayStart = Date.parse('2026-12-02T16:00:00Z');
    const start = Date.parse('2026-12-03T15:35:00Z');
    const plan = buildMakeupPlan(accounts, settings, start, () => 0, dayStart, null);
    assert.equal(plan.length, 0, '全被 23:30 封顶剪掉');
    assert.equal(plan.cappedCount, 20, '剪光信息要带出来，run() 据此区分「已签完」和「被剪光」');
});

test('排计划：账号 notBefore（渠道生效时刻 / 滚动窗口 until）不早于该时刻', () => {
    const accounts = [
        { id: 'a1', provider: 'trae' },
        { id: 'q1', provider: 'qoder', notBefore: Date.parse('2026-12-03T02:00:00Z') }
    ];
    const settings = { gapSecMin: 0, gapSecMax: 0, sameChannelGapMinSec: 1800, sameChannelGapMaxSec: 1800 };
    const start = Date.parse('2026-12-03T00:30:00Z'); // 北京 08:30
    const dayStart = Date.parse('2026-12-02T16:00:00Z');
    const plan = buildMakeupPlan(accounts, settings, start, () => 0, dayStart, null);
    const qoder = plan.find(item => item.id === 'q1');
    assert.ok(qoder, 'notBefore 没超上限的号要排进去');
    assert.ok(qoder.at >= Date.parse('2026-12-03T02:00:00Z'), '不得早于账号生效时刻');
});

test('网关窗口参考：includeDisabled=true 时已停用条目也算（Router 全接管后仍用它的窗口）', () => {
    const entries = [{ enabled: false, time: '10:01', timeEnd: '16:10' }];
    assert.equal(latestMainRoundEnd(entries), null, '默认只认启用条目');
    assert.equal(latestMainRoundEnd(entries, true), '16:10', '全接管后停用条目仍作参考');
    assert.equal(earliestMainRoundStart(entries), null);
    assert.equal(earliestMainRoundStart(entries, true), '10:01');
});

// ── 渠道下限（平台自带窗口）────────────────────────────────
// 背景：网关条目的默认 time=10:01 只是它自己主轮的起跑时刻；Router 主轮改成 08:00 后
// 若仍把它当所有渠道的下限，排期会整体被压到 10:01 才开始（2026-12-04 实测）。

test('渠道下限：只认平台自带窗口，不认条目默认起跑时刻', () => {
    const entries = [{
        time: '10:01',
        timeEnd: '16:10',
        providers: ['qoder', 'codar', 'trae', 'loomy'],
        providerTimes: {},
        providerRows: [
            { id: 'qoder', time: '10:01', builtin: '10:01' },
            { id: 'codar', time: '00:10', builtin: '00:10' },
            { id: 'trae', time: '10:01', builtin: null },
            { id: 'loomy', time: '10:01', builtin: null }
        ]
    }];
    const starts = buildProviderStartTimes(entries);
    assert.equal(starts.get('qoder'), 10 * 60 + 1, 'Qoder 平台自带 10:01 要保留');
    assert.equal(starts.get('codar'), 10, 'Codar 平台自带 00:10 要保留');
    assert.equal(starts.has('trae'), false, '没有自带窗口的渠道不能被条目默认 10:01 压住');
    assert.equal(starts.has('loomy'), false);
});

test('渠道下限：providerTimes 显式覆盖优先于平台自带窗口，多条条目取最早', () => {
    const entries = [
        {
            time: '10:01',
            providers: ['qoder'],
            providerTimes: { qoder: '09:30' },
            providerRows: [{ id: 'qoder', time: '09:30', builtin: '10:01' }]
        },
        {
            time: '10:01',
            providers: ['qoder'],
            providerRows: [{ id: 'qoder', time: '08:30', builtin: '08:30' }]
        }
    ];
    const starts = buildProviderStartTimes(entries);
    assert.equal(starts.get('qoder'), 8 * 60 + 30, '逐家覆盖生效，且多条条目取最早的下限');
});

test('渠道下限：老网关不带 providerRows 时按条目 time 兜底（providerTimes 仍优先）', () => {
    const entries = [{
        time: '10:01',
        providers: ['qoder', 'trae'],
        providerTimes: { trae: '08:30' }
    }];
    const starts = buildProviderStartTimes(entries);
    assert.equal(starts.get('qoder'), 10 * 60 + 1, '老网关回退条目 time，保住平台窗口');
    assert.equal(starts.get('trae'), 8 * 60 + 30, '老网关下逐家覆盖仍优先');
});

// ── 失败分级与重试预算 ──────────────────────────────────────
// 背景：2026-12-03 实测 lobsterai 被同一个「未授权」问题打了 17 次、trae 回了 10 次
// 「请稍后手动重试」仍在自动重试。资格类问题再打多少次都是同一个结果，只会白烧上游。

test('失败分级：账号资格 / 未授权判为永久失败', () => {
    for (const message of [
        'LobsterAI 未授权该模型或操作，请检查账号资格',
        'Unauthorized',
        'not authorized'
    ]) {
        assert.equal(classifyCheckinFailure(message).policy, 'permanent', message);
    }
});

test('失败分级：上游要求人工重试 / 限流判为 manualOnly', () => {
    for (const message of [
        'Trae 暂时拒绝本次请求，请稍后手动重试',
        '操作频繁，请稍后再试',
        'Too Many Requests',
        'rate limit exceeded'
    ]) {
        assert.equal(classifyCheckinFailure(message).policy, 'manualOnly', message);
    }
});

test('失败分级：「未见入账」判为 verify（按已签收尾，不重打）', () => {
    for (const message of [
        '今日未见积分入账，尚未确认领取',
        '未能核对今日入账',
        '未确认到账'
    ]) {
        assert.equal(classifyCheckinFailure(message).policy, 'verify', message);
    }
});

test('失败分级：网络抖动等其余文案照旧重试', () => {
    for (const message of ['ETIMEDOUT', 'socket hang up', '插件正在安装或更新']) {
        assert.equal(classifyCheckinFailure(message).policy, 'retry', message);
    }
});

test('失败分级：「今天领不到」判为 ineligible（当天不再重试，次日重新分级）', () => {
    // 这几条文案都是拿网关库里 132 种真实回执逐条核过的：命中当天之后，
    // 该账号当天再没签成过（laterSuccessDays = 0），重试只是白挨同一条拒绝。
    for (const message of [
        '当前账号暂不满足领取条件',
        '当前为免费版（Free）账号，官方自 2026-11-19 起已停止免费版每日 Credits 领取（仅试用或付费订阅可用）',
        '当前为免费版（Free）账号，官方自 2026-11-19 起已停止免费版每日积分领取（仅试用或付费订阅可用）',
        '今日登录初始化已提交，但暂未观测到新增积分（可能今日已领过，或当前账号不再发放每日登录奖励）；后续仅回查积分，不重复初始化',
        '这个账号没有已开通的套餐（OfficeAce.11020604 未订购套餐），所以不能签到。请先在果办（OfficeAce）客户端的套餐页免费开通「个人体验版」（¥0），再回到 magpie 点「立即签到」。',
        'no ZCode gift plan to claim'
    ]) {
        assert.equal(classifyCheckinFailure(message).policy, 'ineligible', message);
    }
});

test('失败分级：当天晚些时候本来能签成的回执不被误判成 ineligible', () => {
    // 反例锁死：下面几条在网关流水里「当天后来签成过」，误判成当天领不到等于白丢积分
    // （raccoon 19 次里 7 组当天后来签成；dumate 8 组里 1 组；trae 6 组全部）。
    for (const message of [
        '今日每日积分未入账：收入账单里还没有今天的每日发放（daily_grant）',
        '百度搭子返回错误码 410105：您当前版本无法参加此活动，请更新成最新版本',
        'Trae 本日签到已暂停自动重试，可手动重新发起',
        'Trae 当前参与人数过多或临时拒绝本次请求（9074），请稍后重试'
    ]) {
        const policy = classifyCheckinFailure(message).policy;
        assert.notEqual(policy, 'ineligible', message);
    }
    // 各自的归属没变（各自该走的档位不能串）
    assert.equal(classifyCheckinFailure('今日每日积分未入账：收入账单里还没有今天的每日发放（daily_grant）').policy, 'retry');
    assert.equal(classifyCheckinFailure('百度搭子返回错误码 410105：您当前版本无法参加此活动，请更新成最新版本').policy, 'retry');
    assert.equal(classifyCheckinFailure('Trae 本日签到已暂停自动重试，可手动重新发起').policy, 'retry');
    // Trae「暂时拒绝、请稍后手动重试」这一类仍归 manualOnly（晚场轮专给它翻案）
    assert.equal(classifyCheckinFailure('Trae 暂时拒绝本次请求，请稍后手动重试').policy, 'manualOnly');
});

test('重试预算：ineligible 的号当天自动轮不再打，手动轮照旧放行', () => {
    const prior = { status: 'failed', attempts: 1, retryPolicy: 'ineligible' };
    // 自动轮（主轮 / 复检）跳过：再打也是同一条拒绝
    assert.equal(shouldRetryAccount(prior, { trigger: 'boot', maxAttempts: 3 }), false);
    assert.equal(shouldRetryAccount(prior, { trigger: 'makeup', maxAttempts: 3 }), false);
    // 晚场轮也跳过：晚场只补 Trae 的 manualOnly，不接手 ineligible
    assert.equal(shouldRetryAccount(prior, { trigger: 'evening', maxAttempts: 3 }), false);
    // 手动轮是人工意图：放行，让人自己决定要不要再试一次
    assert.equal(shouldRetryAccount(prior, { trigger: 'manual', maxAttempts: 3 }), true);
});

test('重试预算：ineligible 与 permanent 不一样 —— 次日会重新分级', () => {
    // permanent = 永远不行；ineligible = 今天不行。
    // 两者当天都不自动重试，但进度文件每天换天重置，明天 ineligible 的号会重新进队，
    // 而 permanent 的号每天都会重新分级（明天可能拿到新回执）。
    // 这里锁的是「两者都不进 automatic 队列」这一条：
    for (const retryPolicy of ['ineligible', 'permanent']) {
        const prior = { status: 'failed', attempts: 0, retryPolicy };
        assert.equal(shouldRetryAccount(prior, { trigger: 'boot', maxAttempts: 3 }), false, retryPolicy);
    }
});

test('重试预算：已签上的号任何轮次都不再进队', () => {
    assert.equal(shouldRetryAccount({ status: 'done' }, { trigger: 'boot', maxAttempts: 3 }), false);
    assert.equal(shouldRetryAccount({ status: 'done' }, { trigger: 'manual', maxAttempts: 3 }), false);
});

test('重试预算：永久失败 / 要求人工的号，自动轮不再打', () => {
    for (const retryPolicy of ['permanent', 'manualOnly']) {
        const prior = { status: 'failed', attempts: 1, retryPolicy };
        assert.equal(shouldRetryAccount(prior, { trigger: 'boot', maxAttempts: 3 }), false, retryPolicy);
        assert.equal(shouldRetryAccount(prior, { trigger: 'makeup', maxAttempts: 3 }), false, retryPolicy);
    }
});

test('重试预算：手动轮是人工意图，除已签外都再跑一遍', () => {
    const permanent = { status: 'failed', attempts: 3, retryPolicy: 'permanent' };
    assert.equal(shouldRetryAccount(permanent, { trigger: 'manual', maxAttempts: 3 }), true);
});

test('重试预算：当天次数跨轮累计，用满后自动轮不再打', () => {
    const usedUp = { status: 'failed', attempts: 3, retryPolicy: 'retry' };
    assert.equal(shouldRetryAccount(usedUp, { trigger: 'boot', maxAttempts: 3 }), false);
    const stillHasRoom = { status: 'waiting', attempts: 2, retryPolicy: 'retry' };
    assert.equal(shouldRetryAccount(stillHasRoom, { trigger: 'boot', maxAttempts: 3 }), true);
});

test('重试预算：今天没有记录的号一律进队', () => {
    assert.equal(shouldRetryAccount(undefined, { trigger: 'boot', maxAttempts: 3 }), true);
});

// ── 晚场轮（只补 Trae，2026-12-04 加） ───────────────────────
// 背景：Trae 的「暂时拒绝，请稍后手动重试」是风控粘性拒绝——白天连打连拒、晚上
// 某次放行（网关库 7 天流水：同号 4.5h~29.4h 都签成过，跨 0 点资格刷新）。
// 被判 manualOnly 的号原来当天直接弃签；晚场 19:00–22:00 限次补试给它们翻案。

test('晚场常量：渠道与时刻写死，改值必须连测试一起改', () => {
    assert.equal(EVENING_PROVIDER, 'trae');
    assert.equal(EVENING_START, '19:00');
    assert.equal(EVENING_END, '22:00');
    assert.equal(EVENING_MAX_ATTEMPTS, 2);
});

test('重试预算：manualOnly 的号只有晚场轮放行，其余自动轮照旧拦住', () => {
    const prior = { status: 'failed', attempts: 1, retryPolicy: 'manualOnly' };
    assert.equal(shouldRetryAccount(prior, { trigger: 'evening', maxAttempts: 2 }), true, '晚场就是给这批号翻案的');
    assert.equal(shouldRetryAccount(prior, { trigger: 'boot', maxAttempts: 2 }), false);
    assert.equal(shouldRetryAccount(prior, { trigger: 'makeup', maxAttempts: 2 }), false);
    // 永久失败晚场也翻不了案：账号资格问题再打多少次都是同一个结果
    const permanent = { status: 'failed', attempts: 1, retryPolicy: 'permanent' };
    assert.equal(shouldRetryAccount(permanent, { trigger: 'evening', maxAttempts: 2 }), false);
    // 已签上的号晚场也不打
    const done = { status: 'done', retryPolicy: '' };
    assert.equal(shouldRetryAccount(done, { trigger: 'evening', maxAttempts: 2 }), false);
});

// ── 进度对账（网关真值） ─────────────────────────────────────
// 背景：2026-12-03 页面显示待补 6、网关实际只缺 2 —— 手动轮被重启打断后排下的
// 号没人续跑，而它们早被别的轮次签上了。进度必须跟网关同一个真值。

test('对账：网关说已签的 waiting 记录改成已签，并保留原说明', () => {
    const items = [
        { id: 'a1', name: 'A1', provider: 'trae', status: 'waiting', message: '' },
        { id: 'a2', name: 'A2', provider: 'trae', status: 'failed', message: '今日未见积分入账' }
    ];
    const fixed = reconcileSignedItems(items, new Set(['a1', 'a2']));
    assert.equal(fixed.length, 2);
    assert.equal(items[0].status, 'done');
    assert.equal(items[0].message, '网关已显示今日已签');
    assert.equal(items[1].status, 'done');
    assert.ok(items[1].message.includes('今日未见积分入账'), '原失败原因要留着，方便复核');
    assert.ok(items[1].message.includes('网关已显示今日已签'));
});

test('对账：网关没签的号、已经 done 的号都不动', () => {
    const items = [
        { id: 'a1', provider: 'trae', status: 'waiting', message: '' },
        { id: 'a2', provider: 'trae', status: 'done', message: '签到成功' }
    ];
    const fixed = reconcileSignedItems(items, new Set(['a2']));
    assert.equal(fixed.length, 0, 'done 的号不需要再改');
    assert.equal(items[0].status, 'waiting', '网关没签的号保持原状');
    assert.equal(items[1].message, '签到成功', '已签记录的消息不被覆盖');
});

test('对账：空集合 / 非法入参安全返回，不清空任何记录', () => {
    const items = [{ id: 'a1', provider: 'trae', status: 'waiting', message: '' }];
    assert.equal(reconcileSignedItems(items, new Set()).length, 0);
    assert.equal(reconcileSignedItems(items, null).length, 0);
    assert.equal(reconcileSignedItems(null, new Set(['a1'])).length, 0);
    assert.equal(items[0].status, 'waiting');
});

test('对账：对账后永久失败标记被清掉（已签就不该再拦着重试）', () => {
    const items = [{ id: 'a1', provider: 'lobsterai', status: 'failed', retryPolicy: 'permanent', message: '未授权' }];
    reconcileSignedItems(items, new Set(['a1']));
    assert.equal(items[0].retryPolicy, '');
    assert.equal(items[0].status, 'done');
});

// ── 晚场预算与主轮预算互不占用 ──────────────────────────────
// 背景：模块头写明「晚场自己的计数，不占主轮的 maxAttempts 预算」。原来 run() 里
// 晚场直接拿跨轮累计的 attempts 去比 EVENING_MAX_ATTEMPTS，主轮已用满 2 次的
// manualOnly 号一进晚场就判「已到晚场重试上限」，补试 0 次（晚场等于没开）。

test('重试预算：晚场与主轮各记各的，manualOnly 号进晚场不会被主轮用掉的次数拦住', () => {
    // shouldRetryAccount 只判「能不能进队」：manualOnly + evening 放行（与预算无关）
    const usedUpByBoot = { status: 'failed', attempts: 2, retryPolicy: 'manualOnly' };
    assert.equal(
        shouldRetryAccount(usedUpByBoot, { trigger: 'evening', maxAttempts: 2 }),
        true,
        '晚场必须放行这类号（预算在 run() 里按 eveningAttempts 单独算）'
    );
    // 主轮/复检仍然拦住（上游明确要求人工，自动轮不重打）
    assert.equal(shouldRetryAccount(usedUpByBoot, { trigger: 'boot', maxAttempts: 2 }), false);
    assert.equal(shouldRetryAccount(usedUpByBoot, { trigger: 'makeup', maxAttempts: 2 }), false);
});

// ── 手动轮续跑：重启打断「立即补签」后由独立任务接上 ──────────────
// 背景：手动轮的执行循环在进程内，服务重启后 tick 只拉主轮 / 复检轮 / 晚场轮，
// 手动轮剩余号永远停在「等待」（2026-12-13 实测 38 个号挂在 00:06–07:31 的计划时刻）。

test('手动轮续跑：今天手动轮开过且未收尾才续跑', () => {
    const today = '2026-12-13';
    const pending = { date: today, rounds: { manual: { startedAt: 1000, finishedAt: null } } };
    assert.deepEqual(shouldResumeManualRound(pending, today), { resume: true, reason: 'resume' });

    const finished = { date: today, rounds: { manual: { startedAt: 1000, finishedAt: 2000 } } };
    assert.deepEqual(shouldResumeManualRound(finished, today), { resume: false, reason: 'nothing' });

    const neverStarted = { date: today, rounds: {} };
    assert.deepEqual(shouldResumeManualRound(neverStarted, today), { resume: false, reason: 'nothing' });
});

test('手动轮续跑：昨天的进度不续跑（跨天只认今天）', () => {
    const state = { date: '2026-12-12', rounds: { manual: { startedAt: 1000, finishedAt: null } } };
    assert.deepEqual(shouldResumeManualRound(state, '2026-12-13'), { resume: false, reason: 'nothing' });
});

test('手动轮续跑：功能停用或已有轮在跑时不重复拉起', () => {
    const state = { date: '2026-12-13', rounds: { manual: { startedAt: 1000, finishedAt: null } } };
    assert.deepEqual(shouldResumeManualRound(state, '2026-12-13', { enabled: false }), { resume: false, reason: 'disabled' });
    assert.deepEqual(shouldResumeManualRound(state, '2026-12-13', { running: true }), { resume: false, reason: 'running' });
});

test('手动轮续跑：间隔常量 30 分钟（改值必须连测试一起改）', () => {
    assert.equal(MANUAL_RESUME_INTERVAL_SEC, 1800);
});

// ── 签到所得：读网关 claim 的结构化字段（05-18）────────────────────
// 背景：网关插件协议 CheckinReport 带 credit（本次领到的积分）与 streak（连签天数），
// 原来 Router 只读 outcome / success / msg，于是「得了多少」只能抠回执文案
// （实测 2363 条历史签到里只有约 1/4 的成功回执写了数量）。

test('签到所得：结构化字段由 normalizeClaimCredit 归一', () => {
    assert.deepEqual(normalizeClaimCredit({ credit: 50, streak: 3 }), { credit: 50, streak: 3, unit: '' });
    // 读不到 → null（页面写「—」，不补 0）
    assert.deepEqual(normalizeClaimCredit({ credit: null, streak: null }), { credit: null, streak: null, unit: '' });
    assert.deepEqual(normalizeClaimCredit(null), { credit: null, streak: null, unit: '' });
    // credit = 0 → 「今天没有新到账」，归成 null 而不是「本次所得 0 积分」
    assert.equal(normalizeClaimCredit({ credit: 0 }).credit, null);
    // 连签天数允许 0（刚签第一天）
    assert.equal(normalizeClaimCredit({ credit: 10, streak: 0 }).streak, 0);
});

test('签到所得：回执文案只作兜底，认不出数量就是 null', () => {
    assert.deepEqual(parseClaimAmount('签到已确认，获得 100 积分'), { amount: 100, unit: '积分' });
    assert.deepEqual(parseClaimAmount('+50 积分'), { amount: 50, unit: '积分' });
    assert.equal(parseClaimAmount('签到成功'), null);
    assert.equal(parseClaimAmount('每日赠送积分已刷新（当前 5000）'), null);
});
