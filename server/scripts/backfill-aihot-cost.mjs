/**
 * 一次性回填「AIHOT 官方价成本」（2026-12-11 加）。
 *
 * 背景：成本改成入库时算好冻结（agent2api_usage_row.cost_cny_aihot /
 * agent2api_usage_daily.cost_cny_aihot + unpriced_count）。加列前已经归档的行没有值，
 * 这次按它们自己的 token × 当前 AIHOT 官方价补一遍；补完页面（明细/折叠/汇总）就有数了。
 *
 * 口径：
 *   · 明细行：逐行按 upstream_model（没有就用 model）算；DeepSeek 用请求时刻分峰谷
 *     （工作日 09–12 / 14–18 北京时间按峰价，其余谷价）；算不出 → NULL（页面标「未计价」）。
 *   · 日/月汇总行：明细还在的日期按明细逐行求和（精确）；没有明细的旧日期按实测峰时占比
 *     37.5% 估算（DeepSeek 谷价 × 1.375），算不出 → 金额 0 + unpriced_count = requests。
 *   · 只写这几列，不动网关的原列（cost_usd / cost_cny）与任何其它字段。
 *   · 幂等：重复跑结果一样（同价表同 token 同时刻同价格）。
 *
 * 用法（在 server 目录下）：
 *   F:\nvm\v24.22.0\node.exe scripts/backfill-aihot-cost.mjs
 */

import { loadConfig } from '../src/config.js';
import { createDb, ensureTableColumns } from '../src/db.js';
import { createAihotCost } from '../src/aihotCost.js';

/** 一次处理多少行（明细行多，分批算价，别把整表塞内存） */
const BATCH = 500;

const config = loadConfig();
const db = createDb(config);
const aihot = createAihotCost({ pool: db.pool });
const database = String(config.db?.database || 'daily_panel');

/**
 * 表存在就补齐成本列（幂等）。
 * 服务还没重启过时列可能还不存在 —— 回填脚本自己补，免得先跑脚本再重启的顺序依赖。
 * 表都不存在 = 还没归档过，没什么可回填，返回 false 跳过。
 */
async function ensureColumnsIfTableExists(table, columns) {
    const [rows] = await db.pool.query(
        `SELECT COUNT(*) AS c FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
        [database, table]
    );
    if (!Number(rows?.[0]?.c)) {
        return false;
    }
    await ensureTableColumns({
        query: (sql, params) => db.pool.query(sql, params),
        database,
        table,
        columns
    });
    return true;
}

/** 按行算价：返回 { cost, band } 或 null（DeepSeek 用 at_ts 分峰谷；provider 用于缓存代理） */
async function priceRows(rows) {
    return aihot.costOfRows(rows.map((row) => ({
        model: String(row.upstream_model || row.model || ''),
        provider: String(row.provider || ''),
        at_ts: Number(row.ts) || 0,
        prompt_tokens: Number(row.prompt_tokens) || 0,
        completion_tokens: Number(row.completion_tokens) || 0,
        cached_tokens: Number(row.cache_read_tokens || row.cached_tokens) || 0
    })));
}

/** 回填明细表（逐行按请求时刻分峰谷） */
async function backfillDetail() {
    const [rows] = await db.pool.query(
        `SELECT row_id, ts, provider, model, upstream_model, prompt_tokens, completion_tokens, cache_read_tokens
           FROM agent2api_usage_row`
    );
    let priced = 0;
    let unpriced = 0;
    for (let offset = 0; offset < rows.length; offset += BATCH) {
        const slice = rows.slice(offset, offset + BATCH);
        const costs = await priceRows(slice);
        for (let index = 0; index < slice.length; index += 1) {
            const cost = costs[index] || null;
            await db.pool.query(
                `UPDATE agent2api_usage_row SET cost_cny_aihot = ?, cost_band = ? WHERE row_id = ?`,
                [cost ? cost.cny : null, cost?.band || '', slice[index].row_id]
            );
            if (cost) {
                priced += 1;
            } else {
                unpriced += 1;
            }
        }
    }
    return { total: rows.length, priced, unpriced };
}

/**
 * 历史峰时 token 占比（2026-12-07~12-11 实测加权 37.5%，按 token 加权）。
 * 没有逐条时刻的旧日账（网关已清明细）按「峰占 37.5%」折中估算：
 * 平均倍率 = 0.375×2 + 0.625×1 = 1.375。标注为估算，不冒充精确值。
 */
const HISTORY_PEAK_SHARE = 0.375;

/**
 * 回填日/月汇总表：
 *   · 明细还在的日期 → 按明细逐行求和（明细已按请求时刻分峰谷，精确）；
 *   · 没有明细的旧日期 → 按历史峰时占比估算（DeepSeek 基准价 × 1.375，其余模型原价）。
 */
async function backfillDaily() {
    // 明细还在的格（天 × 渠道 × 模型）：逐行成本求和 + 未计价条数
    const [cells] = await db.pool.query(
        `SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') d, provider, COALESCE(upstream_model, '') model,
                COALESCE(SUM(cost_cny_aihot), 0) cost,
                SUM(CASE WHEN cost_cny_aihot IS NULL THEN 1 ELSE 0 END) unpriced
           FROM agent2api_usage_row
          WHERE status != 0 AND is_test = 0
          GROUP BY DATE_FORMAT(stat_date, '%Y-%m-%d'), provider, COALESCE(upstream_model, '')`
    ).catch(() => []);
    const detailCells = new Map();
    for (const cell of cells || []) {
        detailCells.set(`${String(cell.d)}|${String(cell.provider || '')}|${String(cell.model || '')}`, {
            cost: Number(cell.cost) || 0,
            unpriced: Number(cell.unpriced) || 0
        });
    }
    const [rows] = await db.pool.query(
        `SELECT period, stat_date, DATE_FORMAT(stat_date, '%Y-%m-%d') d, provider, upstream_model, requests,
                prompt_tokens, completion_tokens, cached_tokens
           FROM agent2api_usage_daily`
    );
    let priced = 0;
    let unpriced = 0;
    let estimated = 0;
    for (const row of rows) {
        const requests = Number(row.requests) || 0;
        // stat_date 驱动回来是 Date 对象，直接拼字符串会变成 "Sun Dec 07 2026..."，必须用 DATE_FORMAT 的别名
        const key = `${String(row.d)}|${String(row.provider || '')}|${String(row.upstream_model || '')}`;
        const cell = row.period === 'day' ? detailCells.get(key) : null;
        let costCny = 0;
        let unpricedCount = 0;
        if (cell) {
            // 有明细：直接用明细里按请求时刻算好的合计（精确）
            costCny = cell.cost;
            unpricedCount = cell.unpriced;
        } else {
            // 没明细：按基准价（谷价）算；DeepSeek 按历史峰时占比折中估算
            const model = String(row.upstream_model || '');
            const price = await aihot.priceOf(model);
            const base = await aihot.costOfRow({
                model,
                provider: String(row.provider || ''),
                at_ts: 0,   // 0 = 非峰时 → 基准价（谷价）
                prompt_tokens: Number(row.prompt_tokens) || 0,
                completion_tokens: Number(row.completion_tokens) || 0,
                cached_tokens: Number(row.cached_tokens) || 0
            });
            if (!base) {
                costCny = 0;
                unpricedCount = requests;
            } else if (price && String(price.vendor).toLowerCase() === 'deepseek') {
                costCny = Math.round(base.cny * (1 + HISTORY_PEAK_SHARE) * 1e6) / 1e6;
                estimated += 1;
            } else {
                costCny = base.cny;
            }
        }
        await db.pool.query(
            `UPDATE agent2api_usage_daily
                SET cost_cny_aihot = ?, unpriced_count = ?
              WHERE period = ? AND stat_date = ? AND provider = ? AND upstream_model = ?`,
            [costCny, unpricedCount, row.period, row.stat_date, row.provider, row.upstream_model]
        );
        if (unpricedCount >= requests && requests > 0) {
            unpriced += 1;
        } else {
            priced += 1;
        }
    }
    return { total: rows.length, priced, unpriced, estimated };
}

try {
    const hasDetail = await ensureColumnsIfTableExists('agent2api_usage_row', [
        {
            name: 'cost_cny_aihot',
            ddl: `ALTER TABLE agent2api_usage_row
                  ADD COLUMN cost_cny_aihot DECIMAL(16,6) DEFAULT NULL
                  COMMENT 'AIHOT 官方价成本(元,入库时冻结);NULL=算不出' AFTER cost_usd`
        },
        {
            name: 'cost_band',
            ddl: `ALTER TABLE agent2api_usage_row
                  ADD COLUMN cost_band VARCHAR(16) NOT NULL DEFAULT ''
                  COMMENT 'AIHOT 计价档位(peak=DeepSeek 忙时峰价)' AFTER cost_cny_aihot`
        }
    ]);
    const hasDaily = await ensureColumnsIfTableExists('agent2api_usage_daily', [
        {
            name: 'cost_cny_aihot',
            ddl: `ALTER TABLE agent2api_usage_daily
                  ADD COLUMN cost_cny_aihot DECIMAL(20,6) NOT NULL DEFAULT 0.000000
                  COMMENT 'AIHOT 官方价成本合计(元,入账时算好冻结)' AFTER cost_cny`
        },
        {
            name: 'unpriced_count',
            ddl: `ALTER TABLE agent2api_usage_daily
                  ADD COLUMN unpriced_count INT NOT NULL DEFAULT 0
                  COMMENT '算不出 AIHOT 价的请求数(单列,不混进成本)' AFTER cost_cny_aihot`
        }
    ]);
    if (!hasDetail && !hasDaily) {
        console.log('[回填] 两张表都不存在（还没归档过），没有可回填的数据');
    }
    const detail = hasDetail ? await backfillDetail() : { total: 0, priced: 0, unpriced: 0 };
    const daily = hasDaily ? await backfillDaily() : { total: 0, priced: 0, unpriced: 0 };
    console.log(`[回填] 明细 ${detail.total} 行：已计价 ${detail.priced} · 未计价 ${detail.unpriced}`);
    console.log(`[回填] 汇总 ${daily.total} 行：已计价 ${daily.priced} · 未计价 ${daily.unpriced} · 历史按峰时占比估算 ${daily.estimated}`);
    console.log('[回填] 完成（只写 cost_cny_aihot / cost_band / unpriced_count，未动网关原列）');
} catch (error) {
    console.error(`[回填] 失败：${error?.message || error}`);
    process.exitCode = 1;
} finally {
    await db.pool.end().catch(() => {});
}
