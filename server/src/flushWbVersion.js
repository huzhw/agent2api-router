/**
 * 一次性刷数脚本：把 Router 账本里 WorkBuddy 的 deepseek-v4.1-flash 历史行按发版日拆版本（2026-12-28）。
 *
 * 口径与写入侧 wbModelVersion.js 完全一致：
 *   < 2026-10-17            → 保持 deepseek-v4.1-flash
 *   2026-10-17 ~ 2026-12-13 → deepseek-v4.1-flash-1017
 *   >= 2026-12-14          → deepseek-v4.1-flash-1214
 *
 * 撞主键（period|stat_date|provider|upstream_model）时——例如 12-11 网关直接报过
 * 真版本名 deepseek-v4.1-flash-1017——先求和进目标行再删源行，其余整行改名。
 * 明细归档表 agent2api_usage_row 同口径改名。
 *
 * 用法（在 server 目录下）：
 *   node src/flushWbVersion.js --dry   # 只打印计划，不写库
 *   node src/flushWbVersion.js         # 实跑（先建备份表，再事务内改名/合并）
 */

import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { wbVersionedModel } from './wbModelVersion.js';

const DRY = process.argv.includes('--dry');
const BACKUP = 'agent2api_usage_daily_bak_wbver_20261228';
const PROVIDER = 'workbuddy';
const BASE = 'deepseek-v4.1-flash';

/** 撞键合并时数值相加的列 */
const SUM_COLS = [
    'requests', 'ok_count', 'cost_missing_count', 'prompt_tokens', 'completion_tokens',
    'cached_tokens', 'total_tokens', 'credit', 'cost_usd', 'cost_cny', 'cost_cny_aihot',
    'unpriced_count', 'gen_ms_sum', 'gen_completion'
];

/** 时间取更早（空值忽略） */
function earlier(a, b) {
    if (!a) {
        return b;
    }
    if (!b) {
        return a;
    }
    if (String(a) < String(b)) {
        return a;
    }
    return b;
}

/** 时间取更晚（空值忽略） */
function later(a, b) {
    if (!a) {
        return b;
    }
    if (!b) {
        return a;
    }
    if (String(a) > String(b)) {
        return a;
    }
    return b;
}

const config = loadConfig();
const { pool } = createDb(config);
const selectCols = `${SUM_COLS.join(', ')}, DATE_FORMAT(first_at, '%Y-%m-%d %H:%i:%s') AS firstAt,
    DATE_FORMAT(last_at, '%Y-%m-%d %H:%i:%s') AS lastAt, stat_days`;

const [srcRows] = await pool.query(
    `SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') AS d, period, provider, upstream_model, ${selectCols}
       FROM agent2api_usage_daily
      WHERE provider = ? AND upstream_model = ?
      ORDER BY stat_date`,
    [PROVIDER, BASE]
);

console.log(`源行(provider=${PROVIDER} 模型=${BASE}):${srcRows.length} 行`);
const plan = [];
for (const r of srcRows) {
    const d = String(r.d);
    const target = wbVersionedModel(PROVIDER, BASE, d);
    if (target === BASE) {
        continue;
    }
    if (String(r.period) !== 'day') {
        console.log(`  跳过非日行 period=${r.period} ${d}`);
        continue;
    }
    plan.push({ row: r, d, target });
}
for (const item of plan) {
    console.log(`  ${item.d} ${BASE} → ${item.target}(tok=${item.row.total_tokens} 调用=${item.row.requests})`);
}

if (DRY) {
    console.log('\n(dry 模式,未写库)');
    await pool.end();
    process.exit(0);
}
if (plan.length === 0) {
    console.log('没有要改的行。');
    await pool.end();
    process.exit(0);
}

// 备份（只做一次，已存在不重建）；PROVIDER 是脚本内常量，DDL 直接内联
const [bakRows] = await pool.query(
    `SELECT COUNT(*) AS c FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?`,
    [BACKUP]
);
if (Number(bakRows?.[0]?.c || 0) === 0) {
    await pool.query(`CREATE TABLE ${BACKUP} AS SELECT * FROM agent2api_usage_daily WHERE provider = '${PROVIDER}'`);
    console.log(`已建备份表 ${BACKUP}`);
}

let renamed = 0;
let merged = 0;
const conn = await pool.getConnection();
try {
    await conn.beginTransaction();
    for (const item of plan) {
        const r = item.row;
        const [tRows] = await conn.execute(
            `SELECT ${selectCols} FROM agent2api_usage_daily
              WHERE period = 'day' AND stat_date = ? AND provider = ? AND upstream_model = ?`,
            [item.d, PROVIDER, item.target]
        );
        if (tRows.length === 0) {
            // 目标行不存在：整行改名（不会撞键）
            await conn.execute(
                `UPDATE agent2api_usage_daily SET upstream_model = ?
                  WHERE period = 'day' AND stat_date = ? AND provider = ? AND upstream_model = ?`,
                [item.target, item.d, PROVIDER, BASE]
            );
            renamed += 1;
            continue;
        }
        // 目标行已在（网关直接报过真版本名）：数值相加进目标行，再删源行
        const t = tRows[0];
        const sumVals = SUM_COLS.map((c) => (Number(t[c]) || 0) + (Number(r[c]) || 0));
        const firstAt = earlier(t.firstAt, r.firstAt);
        const lastAt = later(t.lastAt, r.lastAt);
        const statDays = Math.max(Number(t.stat_days) || 0, Number(r.stat_days) || 0);
        await conn.execute(
            `UPDATE agent2api_usage_daily
                SET ${SUM_COLS.map((c) => `${c} = ?`).join(', ')}, first_at = ?, last_at = ?, stat_days = ?
              WHERE period = 'day' AND stat_date = ? AND provider = ? AND upstream_model = ?`,
            [...sumVals, firstAt, lastAt, statDays, item.d, PROVIDER, item.target]
        );
        await conn.execute(
            `DELETE FROM agent2api_usage_daily
              WHERE period = 'day' AND stat_date = ? AND provider = ? AND upstream_model = ?`,
            [item.d, PROVIDER, BASE]
        );
        merged += 1;
    }
    // 明细表同口径改名（供折叠/明细显示一致）
    const [r1] = await conn.execute(
        `UPDATE agent2api_usage_row SET upstream_model = 'deepseek-v4.1-flash-1017'
          WHERE provider = ? AND upstream_model = ? AND stat_date >= '2026-10-17' AND stat_date <= '2026-12-13'`,
        [PROVIDER, BASE]
    );
    const [r2] = await conn.execute(
        `UPDATE agent2api_usage_row SET upstream_model = 'deepseek-v4.1-flash-1214'
          WHERE provider = ? AND upstream_model = ? AND stat_date >= '2026-12-14'`,
        [PROVIDER, BASE]
    );
    console.log(`明细表改名:1017 窗口 ${r1.affectedRows || 0} 行,1214 窗口 ${r2.affectedRows || 0} 行`);
    await conn.commit();
} catch (err) {
    await conn.rollback();
    throw err;
} finally {
    conn.release();
}

console.log(`\n改名 ${renamed} 行,合并 ${merged} 行。`);
const [leftRows] = await pool.query(
    `SELECT COUNT(*) AS c FROM agent2api_usage_daily WHERE provider = ? AND upstream_model = ?`,
    [PROVIDER, BASE]
);
console.log(`${PROVIDER} 还剩下 ${BASE} 行数:${Number(leftRows?.[0]?.c || 0)}`);
await pool.end();
process.exit(0);
