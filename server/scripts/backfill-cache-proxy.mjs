/**
 * 回填「缓存代理折算」的金额（2026-12-18 加，架构师定）。
 *
 * 背景：trae（Trae Global）的计费插件没有结算接口，token_usage 的缓存计数恒为 0 ——
 * 插件注释原话：真实缓存计数 token_usage 常报 0，要去结算接口拿。整段按输入原价计，
 * 曾把 trae 20.8 亿 token 算成 ¥4340（占 Agent2API 累计 55%）。
 * 现在计价器（server/src/aihotCost.js 的 CACHE_PROXY）会按 trae-cn 实测加权缓存率
 * 0.989 折算命中段；这个脚本把**已经冻结入库**的历史金额按同一口径重算一遍。
 *
 * 口径：
 *   · 明细行：逐行按 upstream_model 重算，DeepSeek 按请求时刻分峰谷；
 *     provider 传给计价器，命中缓存代理的按代理率折算，cost_band 记 'peak+proxy'。
 *   · 日/月汇总行：明细还在的格按明细逐行求和（精确）；没明细的旧日期按基准价算。
 *   · 只写 cost_cny_aihot / cost_band / unpriced_count，不动网关原列与 token 列。
 *   · 幂等：重复跑结果一样（同价表同 token 同时刻同价格）。
 *
 * ⚠️ 先备份：跑之前把原值写进 a2a_cost_backup 表（带时间戳），回滚用 restore 模式。
 *
 * 用法（在 server 目录下）：
 *   F:\nvm\v24.22.0\node.exe scripts/backfill-cache-proxy.mjs            # 回填
 *   F:\nvm\v24.22.0\node.exe scripts/backfill-cache-proxy.mjs --restore  # 从备份还原
 *   F:\nvm\v24.22.0\node.exe scripts/backfill-cache-proxy.mjs --dry-run  # 只看会改成多少
 */

import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db.js';
import { createAihotCost, cacheProxyProviders } from '../src/aihotCost.js';

const BATCH = 500;
const DRY_RUN = process.argv.includes('--dry-run');
const RESTORE = process.argv.includes('--restore');
/** 备份表名（带时间戳的那张在 restore 时自动取最新的） */
const BACKUP_TABLE = 'a2a_cost_backup';
/** 只重算缓存代理规则命中的渠道（trae）——别的渠道历史金额原样不动 */
const PROXY_PROVIDERS = cacheProxyProviders();

const config = loadConfig();
const db = createDb(config);
const aihot = createAihotCost({ pool: db.pool });

/** 建备份表（幂等；run_stamp 区分每次跑的备份） */
async function ensureBackupTable() {
    await db.pool.query(
        `CREATE TABLE IF NOT EXISTS \`${BACKUP_TABLE}\` (
             id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
             run_stamp VARCHAR(32) NOT NULL DEFAULT '',
             run_at DATETIME NOT NULL,
             scope VARCHAR(16) NOT NULL,
             row_key VARCHAR(300) NOT NULL,
             cost_cny_aihot DECIMAL(20,6) NULL,
             cost_band VARCHAR(16) NOT NULL DEFAULT '',
             unpriced_count INT NOT NULL DEFAULT 0,
             KEY idx_run_stamp (run_stamp)
         )`
    );
    return BACKUP_TABLE;
}

/** 把要改的行原值备份下来（每次跑追加一份，restore 取最新 run_stamp；dry-run 不写） */
async function backupRows(scope, stamp, rows) {
    if (DRY_RUN || !rows.length) {
        return;
    }
    const placeholders = rows.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
    await db.pool.query(
        `INSERT INTO \`${BACKUP_TABLE}\` (run_stamp, run_at, scope, row_key, cost_cny_aihot, cost_band, unpriced_count)
         VALUES ${placeholders}`,
        rows.flatMap((r) => [stamp, new Date(), scope, r.key, r.cost, r.band, r.unpriced])
    );
}

/** 从最新一次备份还原 */
async function restore() {
    const [rows] = await db.pool.query(
        `SELECT run_stamp, MAX(run_at) at FROM \`${BACKUP_TABLE}\` GROUP BY run_stamp ORDER BY at DESC LIMIT 1`
    );
    const stamp = rows?.[0]?.run_stamp;
    if (!stamp) {
        console.log('[代理回填] 没有可还原的备份');
        return;
    }
    const [detail] = await db.pool.query(
        `SELECT row_key, cost_cny_aihot, cost_band FROM \`${BACKUP_TABLE}\`
          WHERE run_stamp = ? AND scope = 'row'`, [stamp]
    );
    for (const r of detail || []) {
        await db.pool.query(
            `UPDATE agent2api_usage_row SET cost_cny_aihot = ?, cost_band = ? WHERE row_id = ?`,
            [r.cost_cny_aihot, r.cost_band, r.row_key]
        );
    }
    const [daily] = await db.pool.query(
        `SELECT row_key, cost_cny_aihot, unpriced_count FROM \`${BACKUP_TABLE}\`
          WHERE run_stamp = ? AND scope = 'daily'`, [stamp]
    );
    for (const r of daily || []) {
        // row_key = period|stat_date|provider|upstream_model（表的主键四元组）
        const [period, statDate, provider, model] = String(r.row_key).split('|');
        await db.pool.query(
            `UPDATE agent2api_usage_daily SET cost_cny_aihot = ?, unpriced_count = ?
              WHERE period = ? AND stat_date = ? AND provider = ? AND upstream_model = ?`,
            [r.cost_cny_aihot, r.unpriced_count, period, statDate, provider, model]
        );
    }
    console.log(`[代理回填] 已从备份 ${stamp} 还原：明细 ${detail?.length || 0} 行 · 汇总 ${daily?.length || 0} 行`);
}

/** 明细行：逐行重算（provider 传给计价器，命中缓存代理的按代理率折算） */
async function backfillDetail(stamp) {
    const inList = PROXY_PROVIDERS.map(() => '?').join(',');
    const [rows] = await db.pool.query(
        `SELECT row_id, ts, provider, model, upstream_model, prompt_tokens, completion_tokens, cache_read_tokens,
                cost_cny_aihot, cost_band
           FROM agent2api_usage_row
          WHERE status != 0 AND is_test = 0 AND provider IN (${inList})`,
        PROXY_PROVIDERS
    );
    // 先备份原值
    await backupRows('row', stamp, rows.map((r) => ({
        key: String(r.row_id),
        cost: r.cost_cny_aihot,
        band: String(r.cost_band || ''),
        unpriced: 0
    })));
    let priced = 0;
    let unpriced = 0;
    let proxied = 0;
    let delta = 0;
    for (let offset = 0; offset < rows.length; offset += BATCH) {
        const slice = rows.slice(offset, offset + BATCH);
        const costs = await aihot.costOfRows(slice.map((row) => ({
            model: String(row.upstream_model || row.model || ''),
            provider: String(row.provider || ''),
            at_ts: Number(row.ts) || 0,
            prompt_tokens: Number(row.prompt_tokens) || 0,
            completion_tokens: Number(row.completion_tokens) || 0,
            cached_tokens: Number(row.cache_read_tokens) || 0
        })));
        for (let index = 0; index < slice.length; index += 1) {
            const cost = costs[index] || null;
            const row = slice[index];
            delta += (cost ? Number(cost.cny) : 0) - (Number(row.cost_cny_aihot) || 0);
            if (cost?.band?.includes('proxy')) {
                proxied += 1;
            }
            if (!DRY_RUN) {
                await db.pool.query(
                    `UPDATE agent2api_usage_row SET cost_cny_aihot = ?, cost_band = ? WHERE row_id = ?`,
                    [cost ? cost.cny : null, cost?.band || '', row.row_id]
                );
            }
            if (cost) {
                priced += 1;
            } else {
                unpriced += 1;
            }
        }
    }
    return { total: rows.length, priced, unpriced, proxied, delta };
}

/**
 * 日/月汇总行：明细还在的格按明细逐行求和（精确，含代理折算）；
 * 没明细的旧日期退回基准价（谷价）算，算不出记 0 金额 + 未计价条数。
 */
async function backfillDaily(stamp) {
    const inList = PROXY_PROVIDERS.map(() => '?').join(',');
    const [cells] = await db.pool.query(
        `SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') d, provider, COALESCE(upstream_model, '') model,
                COALESCE(SUM(cost_cny_aihot), 0) cost,
                SUM(CASE WHEN cost_cny_aihot IS NULL THEN 1 ELSE 0 END) unpriced
           FROM agent2api_usage_row
          WHERE status != 0 AND is_test = 0 AND provider IN (${inList})
          GROUP BY DATE_FORMAT(stat_date, '%Y-%m-%d'), provider, COALESCE(upstream_model, '')`,
        PROXY_PROVIDERS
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
                prompt_tokens, completion_tokens, cached_tokens, cost_cny_aihot, unpriced_count
           FROM agent2api_usage_daily
          WHERE provider IN (${inList})`,
        PROXY_PROVIDERS
    );
    await backupRows('daily', stamp, rows.map((r) => ({
        // 主键四元组：period|stat_date|provider|upstream_model
        key: `${String(r.period)}|${String(r.d)}|${String(r.provider || '')}|${String(r.upstream_model || '')}`,
        cost: r.cost_cny_aihot,
        band: '',
        unpriced: Number(r.unpriced_count) || 0
    })));
    let priced = 0;
    let unpriced = 0;
    let estimated = 0;
    let delta = 0;
    for (const row of rows) {
        const requests = Number(row.requests) || 0;
        const key = `${String(row.d)}|${String(row.provider || '')}|${String(row.upstream_model || '')}`;
        const cell = row.period === 'day' ? detailCells.get(key) : null;
        let costCny = 0;
        let unpricedCount = 0;
        if (cell) {
            costCny = cell.cost;
            unpricedCount = cell.unpriced;
        } else {
            const model = String(row.upstream_model || '');
            const price = await aihot.priceOf(model);
            const base = await aihot.costOfRow({
                model,
                provider: String(row.provider || ''),
                at_ts: 0,
                prompt_tokens: Number(row.prompt_tokens) || 0,
                completion_tokens: Number(row.completion_tokens) || 0,
                cached_tokens: Number(row.cached_tokens) || 0
            });
            if (!base) {
                costCny = 0;
                unpricedCount = requests;
            } else if (price && String(price.vendor).toLowerCase() === 'deepseek') {
                // 没有明细的旧日行：按历史峰时占比折中估算（DeepSeek 谷价 × 1.375）
                costCny = Math.round(base.cny * 1.375 * 1e6) / 1e6;
                estimated += 1;
            } else {
                costCny = base.cny;
            }
        }
        delta += costCny - (Number(row.cost_cny_aihot) || 0);
        if (!DRY_RUN) {
            await db.pool.query(
                `UPDATE agent2api_usage_daily
                    SET cost_cny_aihot = ?, unpriced_count = ?
                  WHERE period = ? AND stat_date = ? AND provider = ? AND upstream_model = ?`,
                [costCny, unpricedCount, row.period, row.stat_date, row.provider, row.upstream_model]
            );
        }
        if (unpricedCount >= requests && requests > 0) {
            unpriced += 1;
        } else {
            priced += 1;
        }
    }
    return { total: rows.length, priced, unpriced, estimated, delta };
}

try {
    if (RESTORE) {
        await restore();
    } else {
        const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
        if (!DRY_RUN) {
            await ensureBackupTable();
        }
        const detail = await backfillDetail(stamp);
        const daily = await backfillDaily(stamp);
        console.log(`[代理回填] 明细 ${detail.total} 行：已计价 ${detail.priced} · 未计价 ${detail.unpriced} · 走缓存代理 ${detail.proxied}`);
        console.log(`[代理回填] 明细金额变化 ¥${detail.delta.toFixed(2)}`);
        console.log(`[代理回填] 汇总 ${daily.total} 行：已计价 ${daily.priced} · 未计价 ${daily.unpriced} · 按峰时占比估算 ${daily.estimated}`);
        console.log(`[代理回填] 汇总金额变化 ¥${daily.delta.toFixed(2)}`);
        console.log(`[代理回填] 备份表 ${BACKUP_TABLE}（run_stamp=${stamp}）${DRY_RUN ? '（--dry-run 未写库）' : ''}`);
    }
} catch (error) {
    console.error(`[代理回填] 失败：${error?.message || error}`);
    process.exitCode = 1;
} finally {
    await db.pool.end().catch(() => {});
}
