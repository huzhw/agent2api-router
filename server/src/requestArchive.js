import { createGatewayDb, usdCnyRate, sumSpeed } from './gatewayDb.js';
import { shortLabelOf } from '../../shared/channelMeta.js';
import { logLine as defaultLogLine } from './config.js';
import { createAihotCost } from './aihotCost.js';
import { ensureTableColumns } from './db.js';

/**
 * Agent2API 明细归档（Router 自有明细账）。
 *
 * 背景：网关 requests 表按「请求日志保留天数」自清，长期统计不能把明细寄托在网关库上 ——
 * 照 WorkBuddy「明细 → 日/月汇总」的模式搬一份瘦字段进本库（daily_panel）。
 *
 * 设计：
 *   agent2api_usage_row  明细表：只搬统计要用的 24 个瘦字段（不搬 route/attempt_details
 *                        这些大 JSON），留 detailKeepDays 天（默认 3），
 *                        过期先折进 agent2api_usage_daily 再删；
 *   agent2api_usage_daily 日/月汇总表（已有，ledger.js 维护）：折叠时只「补缺」不覆盖，
 *                        避免两处相加重复计。
 *
 * 同步口径：
 *   · 只读网关库（readOnly），写只写本库两张表；
 *   · 增量水位 = agent2api_state 的 archive_watermark（网关库 row_id 最大值）；
 *   · 每轮额外回扫最近 30 分钟：网关的在途行（status=0）是原地更新的，token 后来才有值，
 *     不回扫会留一堆僵尸行（面板 2026-12-03 实测 row_id=21264 从 status=0 变成 200）；
 *   · 同一个 row_id 主键 upsert，重复搬幂等；row_id 是网关库自增主键，id 字段有重复不能当键。
 *
 * 页面读：请求日志读本表的 readRequests()，不再直读网关 SQLite。
 * 网关清它的，账本不缩 —— 与 WorkBuddy「hub 清台账不影响面板累计」同一条红线。
 */

/** 增量一批最多读多少行：首轮全量回填可能几万行，分批读不整包塞内存 */
const READ_BATCH = 2000;
/** 入库一批多值 INSERT 的行数 */
const INSERT_BATCH = 500;
/** 回扫窗口：网关库在途行原地更新，每轮把最近这段时间的行重新 upsert 一遍 */
const RESCAN_MS = 30 * 60 * 1000;

/** 每页条数上限 */
const LOG_PAGE_MAX = 100;

/** 归档间隔分钟默认值：每 N 分钟搬一轮（0 = 停用自动轮，页面仍可手动补搬） */
const DEFAULT_SYNC_MIN = 10;
/** 明细保留天数默认值：超过后折进日汇总再删（含今天） */
const DEFAULT_KEEP_DAYS = 3;
/** 明细折叠时刻默认值（每天 HH:MM） */
const DEFAULT_FOLD_TIME = '04:10';

/** 明细字段白名单（去重键 row_id；大 JSON 一律不搬） */
const SLIM_COLS = `row_id, ts, model, account_id, account_name, status, duration_ms,
  first_response_ms, attempts, error, prompt_tokens, completion_tokens, total_tokens,
  cache_read_tokens, cache_creation_tokens, provider, client_model, upstream_model,
  client_reasoning, upstream_reasoning, is_test, credit, cost_usd, client, origin, api_key_name`;

/** 入库字段顺序（与 INSERT 列表、push 数组三处必须一致） */
const ROW_FIELDS = [
    'row_id', 'ts', 'at', 'stat_date', 'provider', 'account_id', 'account_name',
    'model', 'client_model', 'upstream_model', 'status', 'is_test',
    'duration_ms', 'first_response_ms', 'attempts', 'error_text',
    'prompt_tokens', 'completion_tokens', 'total_tokens', 'cache_read_tokens', 'cache_creation_tokens',
    'credit', 'cost_usd', 'client_reasoning', 'upstream_reasoning', 'client', 'origin', 'api_key_name',
    // AIHOT 官方价成本（2026-12-11 加）：入库时算好冻结；成本不在网关的瘦字段里，
    // 由本地按 token × 官方价算（NULL = 算不出，页面标「未计价」）
    'cost_cny_aihot', 'cost_band'
];

/** 归档表里的「成功」判据（列名是 error_text，不能直接用网关库的 OK_COND） */
const ARCHIVE_OK = "(status >= 200 AND status < 300 AND (error_text IS NULL OR error_text = ''))";

/** 本地日 YYYY-MM-DD */
function fmtDate(value) {
    const d = value instanceof Date ? value : new Date(value);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/** 本地时刻 YYYY-MM-DD HH:mm:ss */
function fmtDateTime(value) {
    const d = value instanceof Date ? value : new Date(value);
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${fmtDate(d)} ${hh}:${mi}:${ss}`;
}

/** 单天（YYYY-MM-DD）校验；无效回 null */
function dayKey(date) {
    const text = String(date ?? '').trim();
    // 只认 YYYY-MM-DD 的写法，再按年月日显式构造本地日。
    // 不能用 new Date('2026-12-08')：那是按 UTC 零点解析的，本机时区为负时会退到前一天。
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
        return null;
    }
    const [year, month, day] = text.split('-').map(Number);
    const d = new Date(year, month - 1, day);
    // 反查一遍：2026-02-31 这种「格式对但日子不存在」的输入要让 Date 归一后的年月日回到原值
    if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
        return null;
    }
    return fmtDate(d);
}

/** 渠道显示名：与日报管家同一份简称（shared/channelMeta.js 的 shortLabelOf） */
function providerLabel(provider) {
    return shortLabelOf(provider);
}

/**
 * 创建明细归档模块。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置
 * @param {object} options.pool MySQL 连接池（routingStore.pool，同库 daily_panel）
 * @param {object} options.ledger 账本模块（折叠要用它的 ensureLedgerTable / foldMonthly）
 * @param {Function} [options.logLine] 日志函数（测试可注入）
 */
export function createRequestArchive({ config, pool, ledger, logLine = defaultLogLine }) {
    const gateway = createGatewayDb({ config });
    /** AIHOT 官方价计价器：归档时算好成本冻结（与面板 aihotPricing.js 同一套算法） */
    const aihot = createAihotCost({ pool });
    /** 库名（补列要查 information_schema） */
    const database = String(config.db?.database || 'daily_panel');
    /** 自动搬运间隔（分钟，0 = 停用自动轮）：config.archive.syncMin */
    const rawSyncMin = Number(config.archive?.syncMin ?? DEFAULT_SYNC_MIN);
    const syncMin = Number.isFinite(rawSyncMin) ? Math.max(0, Math.round(rawSyncMin)) : DEFAULT_SYNC_MIN;
    /** 明细保留天数（含今天）：config.archive.keepDays */
    const rawKeepDays = Number(config.archive?.keepDays ?? DEFAULT_KEEP_DAYS);
    const keepDays = Number.isFinite(rawKeepDays) ? Math.max(1, Math.round(rawKeepDays)) : DEFAULT_KEEP_DAYS;
    /** 每天折叠时刻（HH:MM）：config.archive.foldAt，非法回落默认 */
    const foldAt = /^([01]?\d|2[0-3]):([0-5]\d)$/.test(String(config.archive?.foldAt ?? '').trim())
        ? String(config.archive.foldAt).trim()
        : DEFAULT_FOLD_TIME;
    /** 路由台地址（页面「路由流水」按钮用）：监听地址是通配时按本机 127.0.0.1 给 */
    const listenHost = String(config.listen?.host ?? '').trim();
    const consoleHost = !listenHost || listenHost === '0.0.0.0' || listenHost === '::' ? '127.0.0.1' : listenHost;
    const routerConsoleUrl = `http://${consoleHost}:${Number(config.listen?.port) || 18796}`;

    /** 查询返回 rows */
    async function q(sql, params = []) {
        const [rows] = await pool.query(sql, params);
        return rows;
    }

    /** 写入返回结果对象 */
    async function x(sql, params = []) {
        const [result] = await pool.query(sql, params);
        return result;
    }

    /** 同步状态（内存）；启动后从 agent2api_state 的 archive_last_sync 恢复 */
    let lastSync = { at: 0, ok: null, error: null, message: '', trigger: '' };
    let syncBusy = false;
    let tableReady = false;
    let syncTimer = null;
    let foldTimer = null;
    let bootTimer = null;
    /** 是否已启动（防重复 start 叠加定时器） */
    let timer = false;

    /** 建表兜底（幂等；agent2api_usage_daily / agent2api_state 由 ledger 顺带建好） */
    async function ensureArchiveTable() {
        if (tableReady) {
            return;
        }
        await ledger.ensureLedgerTable();
        await x(`CREATE TABLE IF NOT EXISTS agent2api_usage_row (
  row_id                BIGINT NOT NULL COMMENT '网关库 requests.row_id(唯一去重键;id 字段有重复不能用)',
  ts                    BIGINT NOT NULL COMMENT '调用时刻 epoch 毫秒(原样)',
  at                    DATETIME NOT NULL COMMENT '调用时刻(本地时区,页面展示用)',
  stat_date             DATE NOT NULL COMMENT '本地日(折叠与统计分组)',
  provider              VARCHAR(64) NOT NULL DEFAULT '' COMMENT '渠道',
  account_id            VARCHAR(96) NOT NULL DEFAULT '' COMMENT '号 id',
  account_name          VARCHAR(64) DEFAULT NULL COMMENT '号显示名(手机号等)',
  model                 VARCHAR(160) NOT NULL DEFAULT '' COMMENT '对外模型 id',
  client_model          VARCHAR(160) DEFAULT NULL COMMENT '客户端请求的模型',
  upstream_model        VARCHAR(160) DEFAULT NULL COMMENT '上游实际计费模型',
  status                INT NOT NULL DEFAULT 0 COMMENT 'HTTP 状态(0=在途)',
  is_test               TINYINT NOT NULL DEFAULT 0 COMMENT '1=网关自己的测试请求',
  duration_ms           INT DEFAULT NULL COMMENT '整次耗时',
  first_response_ms     INT DEFAULT NULL COMMENT '首字耗时',
  attempts              INT DEFAULT NULL COMMENT '尝试次数',
  error_text            VARCHAR(500) DEFAULT NULL COMMENT '失败原话(截断)',
  prompt_tokens         INT DEFAULT NULL COMMENT '输入 token',
  completion_tokens     INT DEFAULT NULL COMMENT '输出 token',
  total_tokens          INT DEFAULT NULL COMMENT '总 token',
  cache_read_tokens     INT DEFAULT NULL COMMENT '缓存命中 token',
  cache_creation_tokens INT DEFAULT NULL COMMENT '缓存写入 token',
  credit                DECIMAL(16,4) DEFAULT NULL COMMENT '积分',
  cost_usd              DECIMAL(16,6) DEFAULT NULL COMMENT '成本(美元,网关自己算的)',
  cost_cny_aihot        DECIMAL(16,6) DEFAULT NULL COMMENT 'AIHOT 官方价成本(元,入库时冻结);NULL=算不出',
  cost_band             VARCHAR(16) NOT NULL DEFAULT '' COMMENT 'AIHOT 计价档位(peak=DeepSeek 忙时峰价)',
  client_reasoning      VARCHAR(32) DEFAULT NULL COMMENT '客户端要的推理档位',
  upstream_reasoning    VARCHAR(32) DEFAULT NULL COMMENT '上游实际推理档位',
  client                VARCHAR(32) DEFAULT NULL COMMENT '客户端标识',
  origin                VARCHAR(32) DEFAULT NULL COMMENT '来源标识',
  api_key_name          VARCHAR(64) DEFAULT NULL COMMENT '用的网关 Key 名',
  synced_at             DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (row_id),
  KEY idx_a2a_row_date (stat_date),
  KEY idx_a2a_row_at (ts),
  KEY idx_a2a_row_provider (provider)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Agent2API 明细归档(瘦字段;留 N 天,折叠进日汇总后删)'`);
        // 存量补列（2026-12-11）：现网表早就建好了，CREATE TABLE IF NOT EXISTS 不会加列
        await ensureTableColumns({
            query: (sql, params) => pool.query(sql, params),
            database,
            table: 'agent2api_usage_row',
            columns: [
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
            ]
        });
        tableReady = true;
    }

    // ── agent2api_state 读写（水位与同步状态） ───────────────────────────────

    async function readState(key) {
        try {
            const rows = await q('SELECT v FROM agent2api_state WHERE k = ?', [key]);
            return rows[0]?.v ? JSON.parse(rows[0].v) : null;
        } catch {
            return null;
        }
    }

    async function writeState(key, doc) {
        try {
            await x('INSERT INTO agent2api_state (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)',
                [key, JSON.stringify(doc)]);
        } catch {
            // 状态写失败不影响同步结论
        }
    }

    /** 已搬到的 row_id（没搬过 = 0，首轮全量回填） */
    async function readWatermark() {
        const doc = await readState('archive_watermark');
        const value = Number(doc?.rowId);
        return Number.isFinite(value) && value > 0 ? value : 0;
    }

    /** 归档表现存最大 row_id（状态键丢失时兜底用） */
    async function readArchiveMaxRowId() {
        const rows = await q('SELECT COALESCE(MAX(row_id), 0) AS m FROM agent2api_usage_row');
        return Number(rows[0]?.m) || 0;
    }

    // ── 从网关库读瘦字段 ────────────────────────────────────────────────────

    /** 一批增量：row_id > cursor 按 row_id 升序 LIMIT；读不到抛给调用方（不静默） */
    function readGatewayBatch(cursor) {
        return gateway.withDb((db) => db.prepare(
            `SELECT ${SLIM_COLS} FROM requests WHERE row_id > ? ORDER BY row_id LIMIT ?`
        ).all(cursor, READ_BATCH));
    }

    /** 回扫窗口：最近 30 分钟的行重新读一遍（在途行原地更新；按 ts 索引，千条内毫秒级） */
    function readGatewayRecent() {
        const since = Date.now() - RESCAN_MS;
        return gateway.withDb((db) => db.prepare(
            `SELECT ${SLIM_COLS} FROM requests WHERE ts >= ? ORDER BY row_id`
        ).all(since));
    }

    /**
     * 从 cursor 起把网关新增明细搬完（分批，每批 READ_BATCH 行）。
     * 返回新游标（本轮见到的最大 row_id，没新行时原样）与搬运行数。
     */
    async function moveIncremental(startCursor) {
        let cursor = startCursor;
        let moved = 0;
        for (;;) {
            const batch = readGatewayBatch(cursor);
            if (!batch.length) {
                break;
            }
            moved += await upsertRows(batch);
            cursor = Math.max(cursor, ...batch.map((row) => Number(row.row_id) || 0));
            if (batch.length < READ_BATCH) {
                break;
            }
        }
        return { cursor, moved };
    }

    /** 原始行 → 入库值数组（时刻按本机时区落库；时间戳无效的行跳过由调用方过滤） */
    function toRowValues(row) {
        const ms = Number(row.ts);
        if (!Number.isFinite(ms) || ms <= 0) {
            return null;
        }
        const at = new Date(ms);
        const num = (value) => {
            if (value === null || value === undefined) {
                return null;
            }
            const parsed = Number(value);
            return Number.isFinite(parsed) ? parsed : null;
        };
        return [
            Number(row.row_id), ms, fmtDateTime(at), fmtDate(at),
            String(row.provider || ''), String(row.account_id || ''), row.account_name || null,
            String(row.model || ''), row.client_model || null, row.upstream_model || null,
            Number(row.status) || 0, Number(row.is_test) === 1 ? 1 : 0,
            num(row.duration_ms), num(row.first_response_ms), num(row.attempts),
            row.error ? String(row.error).slice(0, 500) : null,
            num(row.prompt_tokens), num(row.completion_tokens), num(row.total_tokens),
            num(row.cache_read_tokens), num(row.cache_creation_tokens),
            num(row.credit), num(row.cost_usd), row.client_reasoning || null, row.upstream_reasoning || null,
            row.client || null, row.origin || null, row.api_key_name || null
        ];
    }

    /**
     * 一批 upsert：同 row_id 覆盖写（在途行更新、重复搬都幂等）。
     *
     * 成本在入库这一刻算好冻结（2026-12-11，与 WorkBuddy 同一路子）：
     * 网关的瘦字段里没有成本，本地按 token × AIHOT 官方价算，一批只读一次价表；
     * 算不出留 NULL（页面标「未计价」），绝不写 0 冒充。
     */
    async function upsertRows(rows) {
        const prepared = rows.map((row) => ({ row, values: toRowValues(row) })).filter((item) => item.values);
        if (!prepared.length) {
            return 0;
        }
        const costs = await aihot.costOfRows(prepared.map(({ row }) => ({
            model: row.upstream_model || row.model || '',
            // DeepSeek 按请求发生的时刻分峰谷（ts 是 epoch 毫秒）
            at_ts: Number(row.ts) || 0,
            prompt_tokens: Number(row.prompt_tokens) || 0,
            completion_tokens: Number(row.completion_tokens) || 0,
            cached_tokens: Number(row.cache_read_tokens) || 0
        }))).catch(() => []);
        const values = prepared.map(({ values: base }, index) => {
            const cost = costs[index] || null;
            return [...base, cost ? cost.cny : null, cost?.band || ''];
        });
        const tuple = `(${ROW_FIELDS.map(() => '?').join(',')})`;
        const updates = ROW_FIELDS.filter((field) => field !== 'row_id')
            .map((field) => `${field} = VALUES(${field})`)
            .join(', ');
        for (let index = 0; index < values.length; index += INSERT_BATCH) {
            const slice = values.slice(index, index + INSERT_BATCH);
            await x(
                `INSERT INTO agent2api_usage_row (${ROW_FIELDS.join(',')})
       VALUES ${slice.map(() => tuple).join(',')}
       ON DUPLICATE KEY UPDATE ${updates}`,
                slice.flat()
            );
        }
        return values.length;
    }

    /**
     * 同步一轮：增量（水位 → 最新）+ 回扫最近 30 分钟。
     * 首轮水位 0 = 全量回填（网关库现存还有多少搬多少）。
     */
    async function syncArchiveRows({ trigger = 'auto' } = {}) {
        if (syncBusy) {
            return { ok: true, skipped: true, message: '上一轮还没搬完，本轮跳过' };
        }
        syncBusy = true;
        const startedAt = fmtDateTime(new Date());
        try {
            await ensureArchiveTable();
            let cursor = await readWatermark();
            const from = cursor;
            const firstMove = await moveIncremental(cursor);
            cursor = firstMove.cursor;
            let moved = firstMove.moved;
            // 网关库清库 / 重建：row_id 从 1 重来，游标停在旧高位会永远等不到新行，
            // 新明细只剩 30 分钟回扫兜底（停机跨重建就漏）。metrics 有同款回退检测，这里补齐。
            // 判据：本轮增量 0 行 + 网关现有最大 row_id > 0 且小于游标。
            // 回退后从头重导：同 row_id 幂等 upsert，不会双计。
            if (moved === 0 && cursor > 0) {
                let gatewayMax = 0;
                try {
                    gatewayMax = Number(gateway.withDb((db) => db.prepare(
                        'SELECT COALESCE(MAX(row_id), 0) AS m FROM requests'
                    ).get())?.m) || 0;
                } catch {
                    // 检测失败不打断同步（下一轮再判），按原游标继续
                }
                if (gatewayMax > 0 && gatewayMax < cursor) {
                    logLine('archive', `网关库 row_id 回退（游标 ${cursor} > 全表最大 ${gatewayMax}），疑似清库重建，游标已归零重导`);
                    const replay = await moveIncremental(0);
                    cursor = replay.cursor;
                    moved += replay.moved;
                }
            }
            // 回扫：在途行原地更新，水位外的旧行也要覆盖一遍（token 后来才有值）
            const recent = readGatewayRecent();
            const rescanned = await upsertRows(recent);
            // 水位 = 本轮实际搬到的最大 row_id（cursor），不掺归档表 MAX(row_id)：
            // ① 折叠会把旧明细删掉，删空后归档表 MAX 回退成 0 —— 掺进来等于水位倒退，
            //    下一轮把网关库里现存全部行重搬一遍，已折叠的日子在请求日志页反复「复活」（审查 P1-8）；
            // ② 网关库清库重建后 row_id 从 1 重来，归档表里旧库留下的高 row_id 会把水位钉在高位，
            //    于是每轮都「增量 0 行 → 判定回退 → 从头重导」，白扫整张网关表；
            //    而且从头重导时新库的 row_id 会盖掉归档表里旧库同号的行，两代数据混在一张表里。
            // 状态键丢了（首次部署 / 手工清过 agent2api_state）时才用归档表 MAX 兜底，
            // 免得已有明细被整库重搬一遍。
            const watermark = from > 0 ? cursor : Math.max(cursor, await readArchiveMaxRowId());
            await writeState('archive_watermark', { rowId: watermark, at: startedAt });
            const message = `增量 ${moved} 行（水位 ${from} → ${watermark}） · 回扫 ${rescanned} 行`;
            await writeState('archive_last_sync', { at: fmtDateTime(new Date()), ok: true, error: null, trigger, message, watermark });
            lastSync = { at: Date.now(), ok: true, error: null, message, trigger };
            logLine('archive', `明细归档（${trigger}）：${message}`);
            return { ok: true, message };
        } catch (error) {
            const message = String(error?.message || error);
            await writeState('archive_last_sync', { at: fmtDateTime(new Date()), ok: false, error: message, trigger });
            lastSync = { at: Date.now(), ok: false, error: message, message, trigger };
            logLine('archive', `明细归档失败（${trigger}）：${message}`);
            return { ok: false, error: message };
        } finally {
            syncBusy = false;
        }
    }

    /**
     * 折叠清理：把超过 detailKeepDays 天的明细折进日汇总后删除。
     * 日汇总表由 ledger 每小时从网关库写入，本函数只「补缺」不覆盖 ——
     * 已有那天的行说明账本已经记过，再折一遍会重复计。
     */
    async function foldArchiveRows() {
        await ensureArchiveTable();
        // 折叠互斥（与账本月折叠共用一把锁，2026-12-07 审查 P1-3）：两处都「读日行 →
        // 写月行 → 删源行」，并发时互相删对方的源行导致数据蒸发。拿不到锁就跳过本轮。
        if (typeof ledger?.tryBeginFold === 'function' && !ledger.tryBeginFold()) {
            return { ok: true, message: '账本正在折叠，本轮明细折叠跳过（避免两处折叠互相删源行）' };
        }
        try {
            return await foldArchiveRowsLocked();
        } finally {
            if (typeof ledger?.endFold === 'function') {
                ledger.endFold();
            }
        }
    }

    /** 折叠本体（已持锁） */
    async function foldArchiveRowsLocked() {
        const keep = keepDays;
        // 保留最近 N 个自然日（含今天）：N=3 → 今天/昨天/前天，更早的折完删
        const now = new Date();
        const cutoffDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (keep - 1));
        const cutoff = fmtDate(cutoffDate);
        const dates = await q(
            `SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') d, COUNT(*) n
       FROM agent2api_usage_row WHERE stat_date < ? GROUP BY stat_date ORDER BY d`, [cutoff]);
        if (!dates.length) {
            return { ok: true, message: `没有超过 ${keep} 天的明细，不用折` };
        }
        const rate = usdCnyRate(config);
        // 已经折进月行的月份：这些月份里更早的日行已被月折叠删掉、数已进月行，
        // 再按明细补一条日行 → 下一轮月折叠会把同一批调用**再加一遍**（重复计费）。
        // 保留天数调大（>1 个月）时会踩到，默认 3 天时碰不到，但守卫要常备。
        const monthKeys = new Set();
        try {
            const monthRows = await q(
                `SELECT DISTINCT DATE_FORMAT(stat_date, '%Y-%m') m FROM agent2api_usage_daily WHERE period = 'month'`);
            for (const row of monthRows ?? []) {
                monthKeys.add(String(row.m));
            }
        } catch {
            // 月表还查不到：按「没有月行」处理（安全方向：照常补日行，月折叠会去重）
        }
        let foldedCells = 0;
        let deleted = 0;
        for (const row of dates) {
            const d = String(row.d);
            // 该日期所在月份已经有月行 → 这一天的数已在月行里，不能再补日行（否则重复计）
            const monthKey = d.slice(0, 7);
            if (monthKeys.has(monthKey)) {
                const del = await x('DELETE FROM agent2api_usage_row WHERE stat_date = ?', [d]);
                deleted += del.affectedRows || 0;
                continue;
            }
            // 从明细折一份进日账，只补账本里还没有的格（period + 日期 + 渠道 + 上游模型 是主键，
            // INSERT IGNORE 天然去重），生产口径：在途 / 测试行不算。
            // 原来先查「这天有没有任何日行」再决定折不折 —— 判断粒度是「天」：
            // 账本那天只要有任意一格（比如只有 A 渠道），缺的 B 渠道就不会补，
            // 随后明细被删掉，B 那部分调用就从账上消失。按格 IGNORE 补才不漏。
            const inserted = await x(`INSERT IGNORE INTO agent2api_usage_daily
        (period, stat_date, provider, upstream_model, requests, ok_count, cost_missing_count,
         prompt_tokens, completion_tokens, cached_tokens, total_tokens, credit, cost_usd, cost_cny,
         cost_cny_aihot, unpriced_count,
         gen_ms_sum, gen_completion, first_at, last_at, stat_days)
        SELECT 'day', ?, provider, COALESCE(upstream_model, ''),
          COUNT(*),
          SUM(CASE WHEN ${ARCHIVE_OK} THEN 1 ELSE 0 END),
          SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END),
          COALESCE(SUM(prompt_tokens), 0), COALESCE(SUM(completion_tokens), 0),
          COALESCE(SUM(cache_read_tokens), 0), COALESCE(SUM(total_tokens), 0),
          COALESCE(SUM(credit), 0), COALESCE(SUM(cost_usd), 0),
          COALESCE(SUM(ROUND(cost_usd * ?, 6)), 0),
          -- AIHOT 官方价：直接汇总明细里已算好的那列（成本在入库时已冻结，这里只求和）
          COALESCE(SUM(cost_cny_aihot), 0),
          SUM(CASE WHEN cost_cny_aihot IS NULL THEN 1 ELSE 0 END),
          SUM(CASE WHEN duration_ms > 0 AND first_response_ms > 0 AND duration_ms > first_response_ms
              THEN duration_ms - first_response_ms ELSE 0 END),
          SUM(CASE WHEN duration_ms > 0 AND first_response_ms > 0 AND duration_ms > first_response_ms
              THEN completion_tokens ELSE 0 END),
          MIN(at), MAX(at), 1
        FROM agent2api_usage_row
        WHERE stat_date = ? AND status != 0 AND is_test = 0
        GROUP BY provider, COALESCE(upstream_model, '')`,
                [d, rate, d]);
            foldedCells += Number(inserted.affectedRows) || 0;
            const del = await x('DELETE FROM agent2api_usage_row WHERE stat_date = ?', [d]);
            deleted += del.affectedRows || 0;
        }
        // 折完顺带跑一次月折叠：两个月前的日行压成月行（与账本同一个口径，日 / 月两层不重叠）
        // 已持锁 → 直接调账本的已持锁版本（再抢锁会自己挡自己）
        try {
            if (typeof ledger?.foldMonthlyLocked === 'function') {
                await ledger.foldMonthlyLocked();
            } else {
                await ledger.foldMonthly();
            }
        } catch {
            // 月折叠失败不挡本轮明细清理；下一轮账本同步会再折
        }
        const message = `折叠 ${dates.length} 天（补记 ${foldedCells} 格） · 删明细 ${deleted} 行（保留最近 ${keep} 天）`;
        logLine('archive', `明细折叠：${message}`);
        return { ok: true, message };
    }

    // ── 页面读数：请求日志（读归档表，不碰网关库） ────────────────────────────

    /**
     * 明细行 → 页面行形状（前端列不分叉）。
     * @param {object} row 一行 agent2api_usage_row
     */
    function detailRowToItem(row) {
        const d = Number(row.durationMs);
        const f = Number(row.firstMs);
        const c = Number(row.completionTokens);
        const genMs = d > 0 && f > 0 && d > f ? d - f : null;
        const speedTokS = genMs && c > 0 ? Math.round((c / (genMs / 1000)) * 10) / 10 : null;
        return {
            ts: row.ts, model: row.model || null, clientModel: row.clientModel || null,
            upstreamModel: row.upstreamModel || null, provider: row.provider || null,
            providerLabel: providerLabel(row.provider),
            accountId: row.accountId || null, accountName: row.accountName || null,
            status: Number.isFinite(Number(row.status)) ? Number(row.status) : null,
            ok: `${row.status ?? ''}` !== '' ? (Number(row.status) >= 200 && Number(row.status) < 300 && !row.error) : null,
            durationMs: Number.isFinite(Number(row.durationMs)) ? Number(row.durationMs) : null,
            firstMs: Number.isFinite(Number(row.firstMs)) ? Number(row.firstMs) : null,
            genMs, speedTokS,
            attempts: Number.isFinite(Number(row.attempts)) ? Number(row.attempts) : null,
            error: row.error || null,
            promptTokens: Number(row.promptTokens) || null, completionTokens: Number(row.completionTokens) || null,
            totalTokens: Number(row.totalTokens) || null, cacheRead: Number(row.cacheRead) || null,
            cacheCreation: Number(row.cacheCreation) || null,
            costUsd: row.costUsd === null || row.costUsd === undefined ? null : Number(row.costUsd),
            // 成本 = 入库时按 AIHOT 官方价算好冻结的那列（2026-12-11）；算不出留 NULL，
            // 页面显示「未计价」——不拿 0 冒充。网关自己的美元成本另在 costUsd 里，两把尺不混。
            costCny: row.costCnyAihot === null || row.costCnyAihot === undefined
                ? null
                : Number(row.costCnyAihot),
            costBand: String(row.costBand || ''),
            credit: row.credit === null || row.credit === undefined ? null : Number(row.credit),
            clientReasoning: row.clientReasoning || null, upstreamReasoning: row.upstreamReasoning || null,
            isTest: Number(row.isTest) === 1
        };
    }

    /**
     * 已折叠的日汇总行 → 页面行形状。
     * 这类行不是单次请求：没有账号、没有单条成败、没有首字 / 整次耗时，只有那一天的合计。
     * 前端据此画「已折叠 N 条」，单次读数一律 null（页面显示 —，不给 0 冒充）。
     */
    function foldedRowToItem(row) {
        const requests = Number(row.requests) || 0;
        const unpriced = Number(row.unpricedCount) || 0;
        // 这一格全是「算不出价」的行 → 成本留 null（页面标「未计价」），不拿 0 冒充；
        // 部分未计价时给已计价那部分的合计，未计价条数单独带出去（悬浮里说明）。
        const allUnpriced = requests > 0 && unpriced >= requests;
        return {
            ts: row.d, model: row.model || null, clientModel: null,
            upstreamModel: row.model || null, provider: row.provider || null,
            providerLabel: providerLabel(row.provider),
            accountId: null, accountName: null,
            status: null, ok: null,
            durationMs: null, firstMs: null, genMs: null,
            speedTokS: sumSpeed(row.genMsSum, row.genCompletion),
            attempts: null, error: null,
            promptTokens: Number(row.promptTokens) || null, completionTokens: Number(row.completionTokens) || null,
            totalTokens: Number(row.totalTokens) || null, cacheRead: Number(row.cacheRead) || null,
            cacheCreation: null,
            costUsd: row.costUsd === null || row.costUsd === undefined ? null : Number(row.costUsd),
            // 成本 = 折叠时从明细求和的那列 AIHOT 官方价（入库时已冻结）；unpriced 是这一格里
            // 算不出价的请求数，页面据此在悬浮里说明，不把它算进金额。
            costCny: allUnpriced || row.costCnyAihot === null || row.costCnyAihot === undefined
                ? null
                : Number(row.costCnyAihot),
            costBand: '',
            unpriced,
            credit: row.credit === null || row.credit === undefined ? null : Number(row.credit),
            clientReasoning: null, upstreamReasoning: null,
            isTest: false,
            folded: true,                       // 前端据此画「已折叠 N 条」
            count: requests,                    // 这一格盖住多少次调用
            okc: Number(row.okc) || 0,          // 其中成功多少次
            firstAt: row.firstAt || null, lastAt: row.lastAt || null
        };
    }

    /**
     * 逐条请求明细（读归档表）：筛选 + 后端分页 + 当前筛选范围合计。
     *
     * fold=1：明细只留最近 N 天（默认 3），更早的调用只剩日汇总表里的一行。
     * 这一档把「已折叠的日汇总行」接在明细后面接着翻 —— 判据是「该日已没有任何明细行」。
     * ⚠️ 不能按保留天数硬切：日汇总表里也有最近几天的行（账本每小时从网关库抄一份），
     *    按天数切会把那几天双计。
     * ⚠️ 成败筛选 / 搜账号名这两类条件套不到汇总行上（汇总行没有单条成败、没有账号名），
     *    带这两类条件时不拼 —— 拼上去就是撒谎。
     */
    async function readRequests({ page = 1, pageSize = 20, date = '', provider = '', status = '', q: kw = '', fold = false } = {}) {
        await ensureArchiveTable();
        const size = Math.max(1, Math.min(LOG_PAGE_MAX, Number(pageSize) || 20));
        const cur = Math.max(1, Number(page) || 1);
        const where = [];
        const args = [];
        if (date !== 'all') {
            // 空 = 今天；读不懂的日期也按今天（与原实现同口径）
            where.push('stat_date = ?');
            args.push(dayKey(date) || fmtDate(new Date()));
        }
        const prov = String(provider || '').trim();
        if (prov) {
            where.push('provider = ?');
            args.push(prov);
        }
        if (status === 'ok') {
            where.push(ARCHIVE_OK);
        } else if (status === 'fail') {
            where.push(`NOT ${ARCHIVE_OK}`);
        }
        const kwd = String(kw || '').trim();
        if (kwd) {
            where.push('(account_name LIKE ? OR model LIKE ? OR client_model LIKE ? OR upstream_model LIKE ?)');
            const like = `%${kwd}%`;
            args.push(like, like, like, like);
        }
        const cond = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const rate = usdCnyRate(config);
        try {
            const detailCount = Number((await q(`SELECT COUNT(*) AS c FROM agent2api_usage_row ${cond}`, args))[0]?.c || 0);
            const sumRow = (await q(`SELECT COUNT(*) requests,
        SUM(CASE WHEN ${ARCHIVE_OK} THEN 1 ELSE 0 END) okc,
        SUM(total_tokens) tokens, SUM(prompt_tokens) promptTokens, SUM(completion_tokens) completionTokens,
        SUM(cache_read_tokens) cacheRead, SUM(cost_usd) costUsd, SUM(credit) credit,
        SUM(cost_cny_aihot) costCnyAihot,
        SUM(CASE WHEN cost_cny_aihot IS NULL THEN 1 ELSE 0 END) unpriced,
        AVG(CASE WHEN ${ARCHIVE_OK} THEN duration_ms END) avgMs,
        AVG(CASE WHEN ${ARCHIVE_OK} THEN first_response_ms END) avgFirstMs,
        SUM(CASE WHEN duration_ms > 0 AND first_response_ms > 0 AND duration_ms > first_response_ms
            THEN duration_ms - first_response_ms ELSE 0 END) genMsSum,
        SUM(CASE WHEN duration_ms > 0 AND first_response_ms > 0 AND duration_ms > first_response_ms
            THEN completion_tokens ELSE 0 END) genCompletion
      FROM agent2api_usage_row ${cond}`, args))[0] || {};
            // ── 折叠段：日汇总表里「该日已没有明细行」的那些行 ──
            // 明细只留最近几天，更早的调用只存在于日汇总表（一天 × 渠道 × 上游模型一行）。
            // 拼在明细后面接着翻，历史不断档；带成败 / 账号筛选时不拼（说明见函数头注释）。
            const foldOn = Boolean(fold) && !status && !kwd;
            let foldedCount = 0;
            let foldedRequests = 0;
            let foldedDays = 0;
            let foldedSum = null;
            const fWhere = ["d.period = 'day'",
                // 0 次的行没有信息量（那天只有测试 / 在途行，生产口径下为空），不占列表位置
                'd.requests > 0',
                'NOT EXISTS (SELECT 1 FROM agent2api_usage_row r WHERE r.stat_date = d.stat_date)'];
            const fArgs = [];
            if (prov) {
                fWhere.push('d.provider = ?');
                fArgs.push(prov);
            }
            if (date !== 'all') {
                fWhere.push('d.stat_date = ?');
                fArgs.push(dayKey(date) || fmtDate(new Date()));
            }
            const fCond = fWhere.join(' AND ');
            if (foldOn) {
                // 段内合计（整段，不只这一页）：某一页全是折叠行时，「合计」灰字要能给出这一段的合计
                const fa = (await q(`SELECT COUNT(*) AS c, COUNT(DISTINCT d.stat_date) AS days,
              COALESCE(SUM(d.requests), 0) AS requests, COALESCE(SUM(d.ok_count), 0) AS okc,
              COALESCE(SUM(d.prompt_tokens), 0) AS promptTokens, COALESCE(SUM(d.completion_tokens), 0) AS completionTokens,
              COALESCE(SUM(d.cached_tokens), 0) AS cacheRead, COALESCE(SUM(d.total_tokens), 0) AS totalTokens,
              COALESCE(SUM(d.credit), 0) AS credit, COALESCE(SUM(d.cost_usd), 0) AS costUsd,
              COALESCE(SUM(d.cost_cny), 0) AS costCny,
              COALESCE(SUM(d.cost_cny_aihot), 0) AS costCnyAihot,
              COALESCE(SUM(d.unpriced_count), 0) AS unpriced,
              COALESCE(SUM(d.gen_ms_sum), 0) AS genMsSum, COALESCE(SUM(d.gen_completion), 0) AS genCompletion
          FROM agent2api_usage_daily d WHERE ${fCond}`, fArgs))[0] || {};
                foldedCount = Number(fa.c || 0);
                foldedRequests = Number(fa.requests || 0);
                foldedDays = Number(fa.days || 0);
                foldedSum = fa;
            }
            // 翻页：先翻明细（新 → 旧），明细翻完了接着翻折叠行（按天新 → 旧）
            const offset = (cur - 1) * size;
            const items = [];
            if (offset < detailCount) {
                const take = Math.min(size, detailCount - offset);
                const rows = await q(`SELECT row_id,
          DATE_FORMAT(at, '%Y-%m-%d %H:%i:%s') AS ts,
          model, client_model AS clientModel, upstream_model AS upstreamModel,
          provider, account_id AS accountId, account_name AS accountName,
          status, duration_ms AS durationMs, first_response_ms AS firstMs, attempts,
          error_text AS error, prompt_tokens AS promptTokens, completion_tokens AS completionTokens,
          total_tokens AS totalTokens, cache_read_tokens AS cacheRead,
          cache_creation_tokens AS cacheCreation, credit, cost_usd AS costUsd,
          cost_cny_aihot AS costCnyAihot, cost_band AS costBand,
          client_reasoning AS clientReasoning, upstream_reasoning AS upstreamReasoning, is_test AS isTest
        FROM agent2api_usage_row ${cond}
        ORDER BY ts DESC, row_id DESC LIMIT ? OFFSET ?`,
                [...args, take, offset]);
                for (const row of rows) {
                    items.push(detailRowToItem(row));
                }
            }
            const rest = size - items.length;
            if (rest > 0 && foldedCount > 0) {
                const fOffset = Math.max(0, offset - detailCount);
                const fRows = await q(`SELECT DATE_FORMAT(d.stat_date, '%Y-%m-%d') AS d, d.provider, d.upstream_model AS model,
              d.requests, d.ok_count AS okc, d.prompt_tokens AS promptTokens, d.completion_tokens AS completionTokens,
              d.cached_tokens AS cacheRead, d.total_tokens AS totalTokens, d.credit,
              d.cost_usd AS costUsd, d.cost_cny AS costCny,
              d.cost_cny_aihot AS costCnyAihot, d.unpriced_count AS unpricedCount,
              d.gen_ms_sum AS genMsSum, d.gen_completion AS genCompletion,
              DATE_FORMAT(d.first_at, '%Y-%m-%d %H:%i:%s') AS firstAt,
              DATE_FORMAT(d.last_at, '%Y-%m-%d %H:%i:%s') AS lastAt
            FROM agent2api_usage_daily d
            WHERE ${fCond}
            ORDER BY d.stat_date DESC, d.requests DESC, d.provider, d.upstream_model
            LIMIT ? OFFSET ?`, [...fArgs, rest, fOffset]);
                for (const row of fRows) {
                    items.push(foldedRowToItem(row));
                }
            }
            // 渠道下拉：明细与日汇总两边的渠道并起来（老渠道只在汇总行里出现过）
            const provs = await q(`SELECT provider FROM agent2api_usage_row WHERE provider <> ''
      UNION SELECT provider FROM agent2api_usage_daily WHERE period = 'day' AND provider <> ''
      ORDER BY provider`);
            // 日期下拉的数据源：明细与日汇总两边出现过的日子（新 → 旧，最多 90 天）
            const dayRows = await q(`SELECT d FROM (
        SELECT DISTINCT DATE_FORMAT(stat_date, '%Y-%m-%d') AS d FROM agent2api_usage_row
        UNION
        SELECT DISTINCT DATE_FORMAT(stat_date, '%Y-%m-%d') AS d FROM agent2api_usage_daily WHERE period = 'day'
      ) t ORDER BY d DESC LIMIT 90`);
            const syncDoc = await readState('archive_last_sync');
            const skipped = fold ? (status ? 'status' : (kwd ? 'keyword' : '')) : 'off';
            return {
                ok: true,
                items,
                total: detailCount + foldedCount,          // 分页分母（行数：明细行 + 折叠行）
                totalCalls: detailCount + foldedRequests,  // 调用总次数（折叠行按它盖住的次数算）
                page: cur,
                pageSize: size,
                rate,
                routerConsoleUrl,
                providers: provs.map((row) => ({ provider: row.provider, label: providerLabel(row.provider) })),
                days: dayRows.map((row) => String(row.d)),
                // 已折叠段读数（页面用它写「已折叠 N 条 · 盖住 M 次调用」这类说明）
                folded: {
                    groups: foldedCount,
                    requests: foldedRequests,
                    days: foldedDays,
                    // skipped: ''=拼了；status=带成败筛选没拼；keyword=搜账号名没拼；off=调用方没要
                    skipped,
                    // 段内合计（只算折叠段；某一页全是折叠行时，页面「合计」灰字改用它，别拿明细的 0 顶）
                    sum: foldedSum ? {
                        requests: Number(foldedSum.requests || 0),
                        okc: Number(foldedSum.okc || 0),
                        tokens: Number(foldedSum.totalTokens || 0),
                        promptTokens: Number(foldedSum.promptTokens || 0),
                        completionTokens: Number(foldedSum.completionTokens || 0),
                        cacheRead: Number(foldedSum.cacheRead || 0),
                        costUsd: Number(foldedSum.costUsd || 0),
                        // 网关自己那把美元尺折的人民币（只作对照）
                        costCnyGateway: Number(foldedSum.costCny || 0),
                        // AIHOT 官方价合计（折叠时从明细求和，入库时已冻结）
                        costCny: Number(foldedSum.costCnyAihot || 0),
                        // 段内算不出价的请求数：单列，不混进金额（页面悬浮里说明）
                        unpriced: Number(foldedSum.unpriced || 0),
                        credit: Number(foldedSum.credit || 0),
                        speedTokS: sumSpeed(foldedSum.genMsSum, foldedSum.genCompletion)
                    } : null
                },
                keepDays,
                sum: {
                    requests: Number(sumRow.requests ?? 0),
                    okc: Number(sumRow.okc ?? 0),
                    tokens: sumRow.tokens === null || sumRow.tokens === undefined ? null : Number(sumRow.tokens),
                    promptTokens: sumRow.promptTokens === null || sumRow.promptTokens === undefined ? null : Number(sumRow.promptTokens),
                    completionTokens: sumRow.completionTokens === null || sumRow.completionTokens === undefined ? null : Number(sumRow.completionTokens),
                    cacheRead: sumRow.cacheRead === null || sumRow.cacheRead === undefined ? null : Number(sumRow.cacheRead),
                    costUsd: sumRow.costUsd === null || sumRow.costUsd === undefined ? null : Number(sumRow.costUsd),
                    // AIHOT 官方价合计（入库时算好冻结）；全段都算不出价时为 null（页面标「未计价」）
                    costCny: sumRow.costCnyAihot === null || sumRow.costCnyAihot === undefined
                        ? null
                        : Number(sumRow.costCnyAihot),
                    // 算不出价的请求数：单列，不混进金额
                    unpriced: Number(sumRow.unpriced || 0),
                    credit: sumRow.credit === null || sumRow.credit === undefined ? null : Number(sumRow.credit),
                    avgMs: sumRow.avgMs === null || sumRow.avgMs === undefined ? null : Math.round(Number(sumRow.avgMs)),
                    avgFirstMs: sumRow.avgFirstMs === null || sumRow.avgFirstMs === undefined ? null : Math.round(Number(sumRow.avgFirstMs)),
                    speedTokS: (Number(sumRow.genMsSum) > 0 && Number(sumRow.genCompletion) > 0)
                        ? Math.round((Number(sumRow.genCompletion) / (Number(sumRow.genMsSum) / 1000)) * 10) / 10 : null
                },
                // 归档状态：「最近调用」卡显示读数时刻用，查不到就 null（页面照实说没读到）
                archive: syncDoc ? { at: syncDoc.at || null, ok: syncDoc.ok !== false, error: syncDoc.error || null } : null
            };
        } catch (error) {
            return {
                ok: false,
                error: String(error?.message || error),
                items: [], total: 0, totalCalls: 0, page: cur, pageSize: size, sum: null,
                providers: [], days: [], rate: null, routerConsoleUrl, archive: null,
                folded: { groups: 0, requests: 0, days: 0, skipped: 'off', sum: null },
                keepDays
            };
        }
    }

    // ── 页面读数：账号稳定性（读归档表近 N 天成败与延迟）────────────────────

    /**
     * 按号聚合近 N 天的成败与延迟，供日报管家挂件判「这个号的余额还能不能算进可用」。
     *
     * 口径：
     * - 窗口 = 归档表保留期内（默认 3 天，上限 keepDays；明细只留这么久，更早的没有逐条成败）；
     * - 排除 is_test=1 的测试请求（测试失败不该把一个号判死）；
     * - 「成功」用归档表的 ARCHIVE_OK（2xx 且无 error_text）；
     * - 失败按状态码分桶：429 限流 / 408 超时 / 5xx 上游错 / 4xx 其它（参数、权限）；
     * - 延迟只算成功请求（失败耗时没有参考意义）；
     * - account_id 为空的历史行也保留（accountId=null），渠道级汇总照样把它们算进去。
     *
     * @param {{days?: number}} [options] 窗口天数（1..keepDays）
     * @returns {Promise<object>} { ok, at, windowDays, from, to, accounts, providers }
     */
    async function readStability({ days = 3 } = {}) {
        await ensureArchiveTable();
        const windowDays = Math.max(1, Math.min(keepDays, Number(days) || 3));
        const to = fmtDate(new Date());
        const fromDate = new Date();
        fromDate.setDate(fromDate.getDate() - (windowDays - 1));
        const from = fmtDate(fromDate);
        try {
            const rows = await q(`SELECT provider, account_id AS accountId, account_name AS accountName,
        COUNT(*) AS req,
        SUM(CASE WHEN ${ARCHIVE_OK} THEN 1 ELSE 0 END) AS okc,
        SUM(CASE WHEN status = 429 THEN 1 ELSE 0 END) AS c429,
        SUM(CASE WHEN status = 408 THEN 1 ELSE 0 END) AS c408,
        SUM(CASE WHEN status >= 500 THEN 1 ELSE 0 END) AS c5xx,
        SUM(CASE WHEN status >= 400 AND status < 500 AND status <> 429 AND status <> 408 THEN 1 ELSE 0 END) AS c4xx,
        AVG(CASE WHEN ${ARCHIVE_OK} THEN duration_ms END) AS avgMs,
        AVG(CASE WHEN ${ARCHIVE_OK} THEN first_response_ms END) AS avgFirstMs,
        DATE_FORMAT(MAX(CASE WHEN ${ARCHIVE_OK} THEN at END), '%Y-%m-%d %H:%i:%s') AS lastOkAt
      FROM agent2api_usage_row
      WHERE stat_date >= ? AND stat_date <= ? AND is_test = 0
      GROUP BY provider, account_id, account_name
      ORDER BY req DESC`, [from, to]);
            const accounts = rows.map((row) => {
                const req = Number(row.req) || 0;
                const okc = Number(row.okc) || 0;
                return {
                    provider: row.provider || '',
                    providerLabel: providerLabel(row.provider),
                    accountId: row.accountId || null,
                    accountName: row.accountName || null,
                    req,
                    ok: okc,
                    okRate: req > 0 ? Math.round((okc / req) * 1000) / 10 : null,
                    c429: Number(row.c429) || 0,
                    c408: Number(row.c408) || 0,
                    c5xx: Number(row.c5xx) || 0,
                    c4xx: Number(row.c4xx) || 0,
                    avgMs: row.avgMs === null || row.avgMs === undefined ? null : Math.round(Number(row.avgMs)),
                    avgFirstMs: row.avgFirstMs === null || row.avgFirstMs === undefined ? null : Math.round(Number(row.avgFirstMs)),
                    lastOkAt: row.lastOkAt || null
                };
            });
            // 渠道级：同渠道的号相加；平均延迟按成功数加权（直接相加平均会被小样本号带偏）
            const provMap = new Map();
            for (const acc of accounts) {
                const key = acc.provider;
                let p = provMap.get(key);
                if (!p) {
                    p = {
                        provider: key, providerLabel: acc.providerLabel,
                        req: 0, ok: 0, c429: 0, c408: 0, c5xx: 0, c4xx: 0,
                        avgMsSum: 0, avgFirstSum: 0, okWithLatency: 0
                    };
                    provMap.set(key, p);
                }
                p.req += acc.req;
                p.ok += acc.ok;
                p.c429 += acc.c429;
                p.c408 += acc.c408;
                p.c5xx += acc.c5xx;
                p.c4xx += acc.c4xx;
                // 只把有成功延迟读数的号算进加权（avgMs/avgFirstMs 为空表示这个号没有成功请求）
                if (acc.avgMs !== null && acc.ok > 0) {
                    p.avgMsSum += acc.avgMs * acc.ok;
                    p.avgFirstSum += (acc.avgFirstMs ?? acc.avgMs) * acc.ok;
                    p.okWithLatency += acc.ok;
                }
            }
            const providers = [...provMap.values()].map((p) => ({
                provider: p.provider,
                providerLabel: p.providerLabel,
                req: p.req,
                ok: p.ok,
                okRate: p.req > 0 ? Math.round((p.ok / p.req) * 1000) / 10 : null,
                c429: p.c429,
                c408: p.c408,
                c5xx: p.c5xx,
                c4xx: p.c4xx,
                avgMs: p.okWithLatency > 0 ? Math.round(p.avgMsSum / p.okWithLatency) : null,
                avgFirstMs: p.okWithLatency > 0 ? Math.round(p.avgFirstSum / p.okWithLatency) : null
            }));
            return {
                ok: true,
                at: fmtDateTime(new Date()),
                windowDays,
                from,
                to,
                accounts,
                providers
            };
        } catch (error) {
            return {
                ok: false,
                error: String(error?.message || error),
                at: fmtDateTime(new Date()),
                windowDays,
                from,
                to,
                accounts: [],
                providers: []
            };
        }
    }

    // ── 调度 ────────────────────────────────────────────────────────────────

    /** 解析 HH:MM；非法回 null */
    function parseHm(text) {
        const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(text ?? '').trim());
        if (!match) {
            return null;
        }
        return { hour: Number(match[1]), minute: Number(match[2]) };
    }

    /** 下次明细折叠时刻（每天 foldAt） */
    function nextFoldAt(now = Date.now()) {
        const time = parseHm(foldAt) ?? { hour: 4, minute: 10 };
        const d = new Date(now);
        d.setHours(time.hour, time.minute, 0, 0);
        if (d.getTime() <= now) {
            d.setDate(d.getDate() + 1);
        }
        return d.getTime();
    }

    /** 从库里恢复上次同步状态（重启后任务行仍能显示上次时间） */
    async function restoreState() {
        const doc = await readState('archive_last_sync');
        if (!doc) {
            return;
        }
        const atMs = new Date(String(doc.at || '')).getTime();
        lastSync = {
            at: Number.isFinite(atMs) ? atMs : 0,
            ok: doc.ok !== false,
            error: doc.ok === false ? String(doc.error || '') : null,
            message: String(doc.message || doc.error || ''),
            trigger: String(doc.trigger || '')
        };
    }

    /** 启动：每 syncMin 分钟搬一轮（0 = 停用自动轮）+ 每天 foldAt 折叠一轮；启动 15 秒后先补一轮增量 */
    function start() {
        if (timer) {
            return;
        }
        // 自动搬运轮：syncMin = 0 时只保留开机补搬与页面手动补搬
        if (syncMin > 0) {
            syncTimer = setInterval(() => {
                syncArchiveRows({ trigger: 'schedule' });
            }, syncMin * 60 * 1000);
            syncTimer.unref?.();
        }
        // 折叠轮：每 5 分钟看一次到没到点（到点当天只跑一次）
        let lastFoldDate = '';
        foldTimer = setInterval(async () => {
            const now = new Date();
            const time = parseHm(foldAt) ?? { hour: 4, minute: 10 };
            if (now.getHours() !== time.hour || now.getMinutes() < time.minute) {
                return;
            }
            const today = fmtDate(now);
            if (lastFoldDate === today) {
                return;
            }
            lastFoldDate = today;
            try {
                await foldArchiveRows();
            } catch (error) {
                logLine('archive', `明细折叠异常：${error?.message || error}`);
            }
        }, 5 * 60 * 1000);
        foldTimer.unref?.();
        // 开机补搬：等 15 秒（MySQL / 网关库就绪），先恢复上次状态供页面显示
        bootTimer = setTimeout(async () => {
            bootTimer = null;
            await restoreState();
            syncArchiveRows({ trigger: 'boot' });
        }, 15 * 1000);
        bootTimer.unref?.();
        timer = true;
    }

    /** 停止定时器（服务退出用） */
    function stop() {
        if (syncTimer) {
            clearInterval(syncTimer);
            syncTimer = null;
        }
        if (foldTimer) {
            clearInterval(foldTimer);
            foldTimer = null;
        }
        if (bootTimer) {
            clearTimeout(bootTimer);
            bootTimer = null;
        }
        timer = false;
    }

    /** 任务台账行 / 页面状态：搬运时间、结果、下次时刻、是否在跑 */
    function status() {
        return {
            running: syncBusy,
            lastSyncAt: lastSync.at,
            lastOk: lastSync.ok,
            lastError: lastSync.error,
            lastDetail: lastSync.message,
            trigger: lastSync.trigger,
            nextAt: syncMin > 0
                ? (lastSync.at > 0 ? lastSync.at + syncMin * 60 * 1000 : Date.now() + syncMin * 60 * 1000)
                : 0,
            nextFoldAt: nextFoldAt(),
            keepDays,
            syncMin
        };
    }

    return { ensureArchiveTable, syncArchiveRows, foldArchiveRows, readRequests, readStability, start, stop, status };
}
