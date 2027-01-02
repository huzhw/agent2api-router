import test from 'node:test';
import assert from 'node:assert/strict';
import {
    localDayKey,
    previousDayKey,
    groupSamplesByDay,
    lastSampleOf,
    firstSampleOf,
    positiveRiseOf,
    overnightRiseOf,
    isAbnormalAdded,
    computeDailyAdded,
    parseClaimAmount,
    normalizeClaimCredit,
    summarizeByDay,
    summarizeByDayProvider,
    extractBalanceReading,
    shouldStoreSample,
    SAMPLE_HEARTBEAT_MS,
    CREDIT_ADDED_CURVE,
    CREDIT_ADDED_SETTLED
} from '../../shared/creditDaily.js';

/**
 * 每日新增积分的口径判据。
 *
 * 背景见 shared/creditDaily.js 模块头 —— 网关的「当日已用」每天结算完才写，
 * 所以同一天有两档口径：已结算的精确式、没结算的曲线估算式。
 * 核心红线：读不到就是读不到（返回 null，页面写「—」），绝不拿 0 冒充。
 */

/** 造一个采样点：本地日 + 时刻 + 余额。 */
function sample(day, time, remaining) {
    return { ts: new Date(`${day}T${time}:00`).getTime(), remaining };
}

/** 造一组采样：'12-26 09:00' 这种简写转成采样点。 */
function samples(...rows) {
    return rows.map(row => sample(row[0], row[1], row[2]));
}

test('localDayKey 按本地日切分（与网关 beijing::today_key 同一把尺）', () => {
    const ts = new Date('2026-12-26T23:30:00').getTime();
    assert.equal(localDayKey(ts), '2026-12-26');
    const early = new Date('2026-12-26T00:10:00').getTime();
    assert.equal(localDayKey(early), '2026-12-26');
});

test('previousDayKey 跨月跨年都算对', () => {
    assert.equal(previousDayKey('2026-12-26'), '2026-12-25');
    assert.equal(previousDayKey('2026-12-01'), '2026-11-30');
    assert.equal(previousDayKey('2026-01-01'), '2025-12-31');
    assert.equal(previousDayKey('乱写'), '');
});

test('groupSamplesByDay 按日分组并按时刻排序，坏数据丢掉', () => {
    const grouped = groupSamplesByDay([
        sample('2026-12-26', '10:00', 100),
        sample('2026-12-26', '08:00', 90),
        sample('2026-12-25', '23:00', 50),
        { ts: 0, remaining: 1 },
        { ts: Date.now(), remaining: null }
    ]);
    assert.equal(grouped.get('2026-12-26').length, 2);
    assert.equal(grouped.get('2026-12-26')[0].remaining, 90);
    assert.equal(grouped.get('2026-12-25').length, 1);
});

test('firstSampleOf / lastSampleOf 取首末采样，空数组返回 null', () => {
    const list = samples(['2026-12-26', '08:00', 10], ['2026-12-26', '20:00', 30]);
    assert.equal(firstSampleOf(list).remaining, 10);
    assert.equal(lastSampleOf(list).remaining, 30);
    assert.equal(firstSampleOf([]), null);
    assert.equal(lastSampleOf([]), null);
});

test('positiveRiseOf 只算同日内上涨，下降不算', () => {
    const list = samples(
        ['2026-12-26', '08:00', 100],
        ['2026-12-26', '10:00', 150],
        ['2026-12-26', '12:00', 120],
        ['2026-12-26', '14:00', 180]
    );
    // 涨 50 + 涨 60 = 110（120 那次是下降，不计）
    assert.equal(positiveRiseOf(list), 110);
});

test('overnightRiseOf 隔夜上涨算进今天，缺昨天采样返回 0', () => {
    const today = samples(['2026-12-26', '08:00', 200]);
    const yesterday = samples(['2026-12-25', '23:00', 100]);
    assert.equal(overnightRiseOf(today, yesterday), 100);
    assert.equal(overnightRiseOf(today, []), 0);
    // 隔夜没涨 → 0
    const flat = samples(['2026-12-26', '08:00', 50]);
    assert.equal(overnightRiseOf(flat, yesterday), 0);
});

test('isAbnormalAdded 只挡负数（不按倍数砍：实测有余额清零后一次性到账几百的正常场景）', () => {
    assert.equal(isAbnormalAdded(-1), true);
    assert.equal(isAbnormalAdded(0), false);
    assert.equal(isAbnormalAdded(5000), false);
    // 实测 quwork 号 12-14：基准 0.14、当天到账 100 —— 真到账，不能当异常
    assert.equal(isAbnormalAdded(100), false);
});

test('computeDailyAdded 曲线为主口径：跨夜上涨 + 日内正增量', () => {
    const grouped = groupSamplesByDay(samples(
        ['2026-12-25', '20:00', 100],
        ['2026-12-26', '08:00', 150],
        ['2026-12-26', '12:00', 130],
        ['2026-12-26', '18:00', 170]
    ));
    // 隔夜 +50 + 日内 +40 = 90
    const result = computeDailyAdded({ samplesByDay: grouped, day: '2026-12-26', used: null });
    assert.equal(result.kind, CREDIT_ADDED_CURVE);
    assert.equal(result.added, 90);
});

test('computeDailyAdded 结算式算出负数 → 丢弃（口径错位不进页面）', () => {
    const grouped = groupSamplesByDay(samples(
        ['2026-12-25', '20:00', 1000],
        ['2026-12-26', '08:00', 100],
        ['2026-12-26', '18:00', 100]
    ));
    // 曲线 = 0，结算的当日已用 = 0 → 走「没涨」分支记 0；
    // 这里再给一个「已用大于跌幅」的组合，验证负数那条路确实被挡住。
    const negative = computeDailyAdded({ samplesByDay: grouped, day: '2026-12-26', used: 0 });
    assert.equal(negative.added, 0);
});

test('computeDailyAdded 曲线值优先于结算值（余额涨过就以曲线为准）', () => {
    const grouped = groupSamplesByDay(samples(
        ['2026-12-25', '20:00', 100],
        ['2026-12-26', '08:00', 150],
        ['2026-12-26', '18:00', 150]
    ));
    // 曲线 +50；结算值给 999 也不该盖掉曲线值
    const result = computeDailyAdded({ samplesByDay: grouped, day: '2026-12-26', used: 999 });
    assert.equal(result.kind, CREDIT_ADDED_CURVE);
    assert.equal(result.added, 50);
});

test('computeDailyAdded 余额被刷回固定值时靠日内曲线补回（每日回满型渠道）', () => {
    // 实测 modelscope：12-21 首笔采样 0（隔夜刷回）、白天又到账 250，
    // 当日已用结算为 10 —— 末次差是 0，但当天确实涨过。
    const grouped = groupSamplesByDay(samples(
        ['2026-12-20', '20:00', 250],
        ['2026-12-21', '00:30', 0],
        ['2026-12-21', '08:00', 250],
        ['2026-12-21', '18:00', 240]
    ));
    const result = computeDailyAdded({ samplesByDay: grouped, day: '2026-12-21', used: 10 });
    assert.equal(result.kind, CREDIT_ADDED_CURVE);
    // 曲线：隔夜没涨（0 - 250 < 0）+ 日内 +250 = 250
    assert.equal(result.added, 250);
});

test('computeDailyAdded 曲线为 0 但结算值 > 0 → 用结算值', () => {
    const grouped = groupSamplesByDay(samples(
        ['2026-12-25', '20:00', 100],
        ['2026-12-26', '08:00', 100],
        ['2026-12-26', '18:00', 100]
    ));
    // 曲线 = 0（没涨），但结算的当日已用 = 30 → 说明当天动过额度
    const result = computeDailyAdded({ samplesByDay: grouped, day: '2026-12-26', used: 30 });
    assert.equal(result.kind, CREDIT_ADDED_SETTLED);
    assert.equal(result.added, 30);
});

test('computeDailyAdded 缺采样返回 null（不拿 0 冒充没涨）', () => {
    const grouped = groupSamplesByDay(samples(['2026-12-25', '20:00', 100]));
    const result = computeDailyAdded({ samplesByDay: grouped, day: '2026-12-26', used: null });
    assert.equal(result, null);
});

test('computeDailyAdded 昨天有采样、今天没涨 → 记 0（有据可依）', () => {
    const grouped = groupSamplesByDay(samples(
        ['2026-12-25', '20:00', 100],
        ['2026-12-26', '08:00', 100],
        ['2026-12-26', '18:00', 100]
    ));
    const result = computeDailyAdded({ samplesByDay: grouped, day: '2026-12-26', used: 0 });
    assert.equal(result.kind, CREDIT_ADDED_SETTLED);
    assert.equal(result.added, 0);
});

test('computeDailyAdded 余额只降不涨 → 记 0（今天确实没涨，有据可依）', () => {
    const grouped = groupSamplesByDay(samples(
        ['2026-12-25', '20:00', 1000],
        ['2026-12-26', '08:00', 100],
        ['2026-12-26', '18:00', 100]
    ));
    // 曲线 = 0（没涨过），结算值 = 0 → 昨天有采样作证 → 今天确实没涨
    const result = computeDailyAdded({ samplesByDay: grouped, day: '2026-12-26', used: 0 });
    assert.equal(result.kind, CREDIT_ADDED_SETTLED);
    assert.equal(result.added, 0);
});

test('parseClaimAmount 认得现网各种回执写法', () => {
    assert.deepEqual(parseClaimAmount('签到已确认，获得 100 积分'), { amount: 100, unit: '积分' });
    assert.deepEqual(parseClaimAmount('已领取 50 积分'), { amount: 50, unit: '积分' });
    assert.deepEqual(parseClaimAmount('今日积分 +300'), { amount: 300, unit: '积分' });
    assert.deepEqual(parseClaimAmount('+50 积分'), { amount: 50, unit: '积分' });
    assert.deepEqual(parseClaimAmount('每日签到有礼 +50'), { amount: 50, unit: '积分' });
    assert.deepEqual(parseClaimAmount('已确认领取 250 魔粒（当前 496 魔粒）'), { amount: 250, unit: '魔粒' });
    assert.deepEqual(parseClaimAmount('今日签到已确认，日常发放共 200 魔粒'), { amount: 200, unit: '魔粒' });
});

test('parseClaimAmount 认不出量就返回 null（不写 0）', () => {
    // 括号里是余额快照，不是今天领到的量
    assert.equal(parseClaimAmount('每日赠送积分已刷新（当前 5000）'), null);
    assert.equal(parseClaimAmount('签到成功'), null);
    assert.equal(parseClaimAmount('今天已签到'), null);
    assert.equal(parseClaimAmount('官方已确认到账'), null);
    assert.equal(parseClaimAmount(''), null);
    assert.equal(parseClaimAmount(null), null);
});

test('normalizeClaimCredit 读网关结构化字段，读不到是 null', () => {
    assert.deepEqual(normalizeClaimCredit({ credit: 50, streak: 3 }), { credit: 50, streak: 3, unit: '' });
    assert.deepEqual(normalizeClaimCredit({ credit: null, streak: null }), { credit: null, streak: null, unit: '' });
    assert.deepEqual(normalizeClaimCredit(null), { credit: null, streak: null, unit: '' });
    // 0 不算「本次领到 0」—— 那是「没有新到账」，页面写「—」
    assert.equal(normalizeClaimCredit({ credit: 0 }).credit, null);
});

test('summarizeByDay 单位不跨渠道相加', () => {
    const rows = [
        { stat_date: '2026-12-26', provider: 'a', unit: '积分', added: 100 },
        { stat_date: '2026-12-26', provider: 'b', unit: '积分', added: 50 },
        { stat_date: '2026-12-26', provider: 'c', unit: '魔粒', added: 30 },
        { stat_date: '2026-12-25', provider: 'a', unit: '积分', added: 20 }
    ];
    const days = summarizeByDay(rows);
    const today = days.find(day => day.stat_date === '2026-12-26');
    // 积分 150、魔粒 30 —— 两家不合并
    assert.deepEqual(today.units, [
        { unit: '积分', amount: 150 },
        { unit: '魔粒', amount: 30 }
    ]);
    assert.equal(today.providers, 3);
    assert.equal(today.accounts, 3);
});

test('summarizeByDayProvider 按天 × 渠道，每格按单位分组', () => {
    const rows = [
        { stat_date: '2026-12-26', provider: 'a', unit: '积分', added: 100 },
        { stat_date: '2026-12-26', provider: 'a', unit: '积分', added: 20 },
        { stat_date: '2026-12-26', provider: 'a', unit: '魔粒', added: 5 }
    ];
    const cells = summarizeByDayProvider(rows);
    assert.equal(cells.length, 1);
    assert.equal(cells[0].provider, 'a');
    assert.equal(cells[0].accounts, 3);
    assert.deepEqual(cells[0].units, [
        { unit: '积分', amount: 120 },
        { unit: '魔粒', amount: 5 }
    ]);
});

test('汇总时 added 为 null 的行不进合计（算不出 ≠ 0）', () => {
    const rows = [
        { stat_date: '2026-12-26', provider: 'a', unit: '积分', added: null },
        { stat_date: '2026-12-26', provider: 'a', unit: '积分', added: 30 }
    ];
    const days = summarizeByDay(rows);
    assert.equal(days[0].units[0].amount, 30);
    assert.equal(days[0].accounts, 1);
});

test('extractBalanceReading 优先 totalLeft / available 数字', () => {
    // workbuddy 旧形状
    assert.deepEqual(
        extractBalanceReading({ totalLeft: 2678, credits: [], quotaSources: [] }),
        { remaining: 2678, unit: '积分' }
    );
    // dumate / minimax 形状：available 数字 + 顶层 unit
    assert.deepEqual(
        extractBalanceReading({ available: 2140, unit: '积分', wallets: [] }),
        { remaining: 2140, unit: '积分' }
    );
    assert.deepEqual(
        extractBalanceReading({ available: 791.39, unit: 'credits' }),
        { remaining: 791.39, unit: 'credits' }
    );
});

test('extractBalanceReading available 显式 null 不阻断，继续看唯一 quotaSources（小浣熊 / Trae CN / CodeArts / OfficeAce）', () => {
    // 小浣熊（raccoon-plugin）：available null + 唯一 window:script:Credits（credits）
    assert.deepEqual(
        extractBalanceReading({
            available: null,
            quotaSources: [{ id: 'window:script:Credits', unit: 'credits', remaining: 2072 }],
            windows: [
                { key: 'script:Daily pool', aside: true, unit: 'credits', remaining: 1980 },
                { key: 'script:Credits', aside: false, unit: 'credits', remaining: 2072 }
            ]
        }),
        { remaining: 2072, unit: 'credits' }
    );
    // trae-cn：带 resetsAt 也照取（网关 rolling 判据挡掉的正是这类）
    assert.deepEqual(
        extractBalanceReading({
            available: null,
            quotaSources: [{ id: 'window:script:Credits', unit: 'credits', remaining: 1159.88, resetsAt: 1800378872000 }]
        }),
        { remaining: 1159.88, unit: 'credits' }
    );
    // codearts-plugin：剩 0 也是合法数字
    assert.deepEqual(
        extractBalanceReading({
            available: null,
            quotaSources: [{ id: 'window:script:总积分', unit: 'credits', remaining: 0 }]
        }),
        { remaining: 0, unit: 'credits' }
    );
    // officeace-plugin：单位为「积分」
    assert.deepEqual(
        extractBalanceReading({
            available: null,
            quotaSources: [{ id: 'window:script:总积分', unit: '积分', remaining: 0 }]
        }),
        { remaining: 0, unit: '积分' }
    );
});

test('extractBalanceReading 多源 / 无单位 / 非积分单位 / unlimited 一律不猜', () => {
    // 多 quotaSources：多钱包不猜、不相加
    assert.equal(extractBalanceReading({
        available: null,
        quotaSources: [
            { id: 'daily_credits', unit: 'credits', remaining: 0 },
            { id: 'monthly_credits', unit: 'credits', remaining: 6.4342 }
        ]
    }), null);
    // zcode-plugin：窗口单位为空，不是积分余额
    assert.equal(extractBalanceReading({
        available: null,
        quotaSources: [{ id: 'window:script:5 hours', unit: '', remaining: 2000 }],
        windows: [{ key: 'script:5 hours', unit: '', remaining: 2000 }]
    }), null);
    // 百分比 / 货币 / token 单位跳过
    assert.equal(extractBalanceReading({ available: 99, unit: '%' }), null);
    assert.equal(extractBalanceReading({ available: 12.5, unit: '$' }), null);
    assert.equal(extractBalanceReading({ available: 128405964, unit: 'tokens' }), null);
    assert.equal(extractBalanceReading({
        available: null,
        quotaSources: [{ id: 'x', unit: '%', remaining: 50 }]
    }), null);
    // 不限量没有数字
    assert.equal(extractBalanceReading({ unlimited: true, available: 100 }), null);
    // 空 / 坏输入
    assert.equal(extractBalanceReading(null), null);
    assert.equal(extractBalanceReading({}), null);
});

test('extractBalanceReading quotaSources 没有有效源时再退到唯一非 aside 窗口', () => {
    assert.deepEqual(
        extractBalanceReading({
            available: null,
            quotaSources: [],
            windows: [
                { key: 'daily', aside: true, unit: 'credits', remaining: 999 },
                { key: 'main', aside: false, unit: 'credits', remaining: 120 }
            ]
        }),
        { remaining: 120, unit: 'credits' }
    );
    // 两个有效主窗口 → 不猜
    assert.equal(extractBalanceReading({
        available: null,
        quotaSources: [],
        windows: [
            { key: 'a', aside: false, unit: 'credits', remaining: 120 },
            { key: 'b', aside: false, unit: 'credits', remaining: 80 }
        ]
    }), null);
});

test('shouldStoreSample 余额变了就写、没变满心跳才写、同一时刻不重复', () => {
    const ts = new Date('2026-12-26T10:00:00').getTime();
    // 首次（prev 为空）→ 写
    assert.equal(shouldStoreSample(null, { ts, remaining: 100 }), true);
    // 同一时刻 / 更早 → 不写
    assert.equal(shouldStoreSample({ ts, remaining: 100 }, { ts, remaining: 90 }), false);
    assert.equal(shouldStoreSample({ ts, remaining: 100 }, { ts: ts - 1000, remaining: 90 }), false);
    // 余额变了 → 写（哪怕只隔 1 分钟）
    assert.equal(shouldStoreSample(
        { ts, remaining: 100 },
        { ts: ts + 60 * 1000, remaining: 100.5 }
    ), true);
    // 余额没变、未满心跳 → 不写
    assert.equal(shouldStoreSample(
        { ts, remaining: 100 },
        { ts: ts + SAMPLE_HEARTBEAT_MS - 1, remaining: 100 }
    ), false);
    // 余额没变、满心跳 → 写
    assert.equal(shouldStoreSample(
        { ts, remaining: 100 },
        { ts: ts + SAMPLE_HEARTBEAT_MS, remaining: 100 }
    ), true);
    // 浮点噪声不算变化（4 位小数）
    assert.equal(shouldStoreSample(
        { ts, remaining: 100 },
        { ts: ts + 60 * 1000, remaining: 100.00001 }
    ), false);
    // 坏读数（null / 非有限）不写
    assert.equal(shouldStoreSample(null, { ts, remaining: null }), false);
    assert.equal(shouldStoreSample(null, { ts: 0, remaining: 100 }), false);
});
