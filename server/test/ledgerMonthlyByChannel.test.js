import test from 'node:test';
import assert from 'node:assert/strict';
import { createLedger } from '../src/ledger.js';

/**
 * 月度渠道统计（统计页数据源）：验证「本月 / 上月 / 更早月」三种账本边界。
 *
 * 账本两层折叠的切点（见 ledger.js 模块头）：
 * - 更早月份：日行已折成 period='month' 的月行（stat_date = 当月 1 号）；
 * - 上月：日行还在（折叠切点是上月 1 号，上月不折）；
 * - 本月：日行（1 号到昨天）+ 今天活水（网关库现算）。
 * 测试用假 MySQL 池返回预置行、网关库指向不存在的文件（活水读不到 → 保留今天快照行并带 liveError）。
 */

/** 月份键 YYYY-MM */
function ym(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * 假 MySQL 池：按 SQL 里的关键片段返回预置数据。
 * mysql2 的 pool.query 返回 [rows, fields]，这里保持一致。
 */
function makePool(fixtures) {
    return {
        async query(sql) {
            const text = String(sql);
            if (text.includes('information_schema.COLUMNS')) {
                // 全部按「列都不存在」处理：让 ensureTableColumns 走 ALTER 分支（假池照单全收）
                return [[], []];
            }
            if (text.includes('CREATE TABLE') || text.includes('ALTER TABLE')) {
                return [{}, []];
            }
            if (text.includes("period = 'month'")) {
                return [fixtures.monthRows ?? [], []];
            }
            if (text.includes("period = 'day'")) {
                return [fixtures.dayRows ?? [], []];
            }
            if (text.includes('DATE_FORMAT(stat_date')) {
                return [fixtures.monthList ?? [], []];
            }
            return [[], []];
        }
    };
}

/** 造一个账本实例：网关库指向不存在的路径（活水必然读不到） */
function makeLedger(pool) {
    return createLedger({
        config: {
            db: { database: 'daily_panel' },
            gateway: { dbFile: 'C:/__no_such_gateway_dir__/agent2api-test.db' },
            routing: {}
        },
        pool
    });
}

/** 一行月账（默认值可被覆盖） */
function monthRow(overrides = {}) {
    return {
        provider: 'alpha',
        upstream_model: 'M1',
        requests: 10,
        ok_count: 9,
        prompt_tokens: 1000,
        completion_tokens: 100,
        cached_tokens: 400,
        total_tokens: 1100,
        credit: 5,
        cost_usd: 0.1,
        cost_cny: 0.7,
        cost_cny_aihot: 0.8,
        unpriced_count: 0,
        ...overrides
    };
}

test('月度渠道统计：更早月份读月行，按渠道聚合且带模型明细', async () => {
    const now = new Date();
    const older = new Date(now.getFullYear(), now.getMonth() - 3, 15);
    const olderMonth = ym(older);
    const pool = makePool({
        monthRows: [
            monthRow({ provider: 'alpha', upstream_model: 'M1', requests: 10, total_tokens: 1100 }),
            monthRow({ provider: 'alpha', upstream_model: 'M2', requests: 5, total_tokens: 500, cost_cny_aihot: 0.2 }),
            monthRow({ provider: 'beta', upstream_model: 'M1', requests: 20, total_tokens: 2000, cost_cny_aihot: 1.5 })
        ],
        monthList: [{ m: olderMonth }]
    });
    const ledger = makeLedger(pool);
    const result = await ledger.readMonthlyByChannel(olderMonth);
    assert.equal(result.ok, true);
    assert.equal(result.month, olderMonth);
    assert.equal(result.source, 'month');
    assert.equal(result.live, false);
    assert.equal(result.channels.length, 2);
    // token 降序：beta 2000 > alpha 1600
    assert.equal(result.channels[0].provider, 'beta');
    assert.equal(result.channels[0].totalTokens, 2000);
    const alpha = result.channels.find(item => item.provider === 'alpha');
    assert.equal(alpha.totalTokens, 1600);
    assert.equal(alpha.requests, 15);
    assert.equal(alpha.models.length, 2);
    // 模型明细也按 token 降序：M1 1100 > M2 500
    assert.equal(alpha.models[0].model, 'M1');
    assert.equal(alpha.models[0].totalTokens, 1100);
    assert.equal(result.totals.totalTokens, 3600);
    // 占比：beta 2000/3600 ≈ 55.6%，alpha ≈ 44.4%
    assert.equal(result.channels[0].share, 55.6);
});

test('月度渠道统计：上月读日行（还没折成月行），多天累加不重复', async () => {
    const now = new Date();
    const lastMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 10);
    const lastMonth = ym(lastMonthDate);
    const pool = makePool({
        monthRows: [],
        dayRows: [
            { stat_date: new Date(now.getFullYear(), now.getMonth() - 1, 5), ...monthRow({ provider: 'alpha', total_tokens: 100 }) },
            { stat_date: new Date(now.getFullYear(), now.getMonth() - 1, 6), ...monthRow({ provider: 'alpha', total_tokens: 200 }) },
            { stat_date: new Date(now.getFullYear(), now.getMonth() - 1, 7), ...monthRow({ provider: 'beta', total_tokens: 300 }) }
        ],
        monthList: [{ m: lastMonth }]
    });
    const ledger = makeLedger(pool);
    const result = await ledger.readMonthlyByChannel(lastMonth);
    assert.equal(result.ok, true);
    assert.equal(result.source, 'day');
    assert.equal(result.live, false);
    const alpha = result.channels.find(item => item.provider === 'alpha');
    assert.equal(alpha.totalTokens, 300);
    assert.equal(result.totals.totalTokens, 600);
});

test('月度渠道统计：月行存在时不再读日行（防重复计）', async () => {
    const now = new Date();
    const older = new Date(now.getFullYear(), now.getMonth() - 3, 15);
    const olderMonth = ym(older);
    const pool = makePool({
        monthRows: [monthRow({ provider: 'alpha', total_tokens: 999 })],
        // 若实现误读日行，这条会让总数变成 999 + 111 = 1110
        dayRows: [monthRow({ provider: 'alpha', total_tokens: 111 })],
        monthList: [{ m: olderMonth }]
    });
    const ledger = makeLedger(pool);
    const result = await ledger.readMonthlyByChannel(olderMonth);
    assert.equal(result.source, 'month');
    assert.equal(result.totals.totalTokens, 999);
});

test('月度渠道统计：本月活水读不到时保留今天账本行并带 liveError', async () => {
    const now = new Date();
    const currentMonth = ym(now);
    const pool = makePool({
        monthRows: [],
        dayRows: [
            { stat_date: new Date(now), ...monthRow({ provider: 'alpha', total_tokens: 400 }) }
        ],
        monthList: [{ m: currentMonth }]
    });
    const ledger = makeLedger(pool);
    const result = await ledger.readMonthlyByChannel(currentMonth);
    assert.equal(result.ok, true);
    assert.equal(result.source, 'day');
    assert.equal(result.live, true);
    // 网关库文件不存在：活水读不到，今天的账本快照行必须保留（不能把今天抠成 0）
    assert.equal(result.totals.totalTokens, 400);
    assert.ok(result.liveError);
});

test('月度渠道统计：月份参数非法时回落当月，且下拉月份总含当月', async () => {
    const now = new Date();
    const currentMonth = ym(now);
    const pool = makePool({ monthRows: [], dayRows: [], monthList: [] });
    const ledger = makeLedger(pool);
    const result = await ledger.readMonthlyByChannel('2026-13-99');
    assert.equal(result.ok, true);
    assert.equal(result.month, currentMonth);
    assert.ok(result.months.includes(currentMonth));
});
