import { createGatewayDb, PROD_COND, OK_COND, GEN_MS_SQL, GEN_COMP_SQL, PEAK_COND, usdCnyRate, toCny, sumSpeed } from './gatewayDb.js';
import { resolveModelGroup } from '../../shared/modelMeta.js';
import { wbVersionedModel, remapGatewayDailyRows } from './wbModelVersion.js';
import { resolveProviderAliases } from './channelHistory.js';
import { logLine as defaultLogLine } from './config.js';
import { createAihotCost } from './aihotCost.js';
import { ensureTableColumns, queryRows, execSql } from './db.js';
import { fmtDate, fmtDateTime, timeOf } from './timeUtil.js';

/**
 * Agent2API 消耗账本（Router 自有长期账）。
 *
 * 网关 requests 明细由网关按它自己的保留期清理，长期统计（消耗小账 / 模型分布 / 跨月汇总）
 * 需要有自己的一层折叠账。表结构照 hub_usage_daily 的两层模式：
 *   period = 'day'   按日行：当月 + 上月（上月保留 —— 「近 30 天」窗口要跨月）；
 *   period = 'month' 月行：两个月前的日行折成月行（stat_date = 当月 1 号）并删日行，永久保留。
 * 明细不搬：这张表只存折叠账，明细查询走 requestArchive（agent2api_usage_row）。
 *
 * 调度：每小时第 8 分同步一轮（错开整点，网关整点附近跑签到与维护）；
 * 开机时若距上次同步超过 55 分钟先补一轮；失败按 1→2→4→8→16→30 分钟退避重试，成功即停。
 *
 * 口径红线（改动前先读）：
 *   ① 只读网关库（readOnly），写只写 daily_panel 库的 agent2api_usage_daily / agent2api_state；
 *   ② cost_cny 按同步当时的「美元兑人民币汇率」折算冻结，之后调汇率不重算历史；
 *   ③ 历史日行「按格改写、但不因网关清库而缩小」：按 日期|渠道|模型 一格比，
 *      网关清库后那天的全量比账本小 → 保留旧行不动；否则按生产口径整行改写
 *      （当天后到的请求补进来、测试行剔出去）；
 *   ④ 「活水」= 今天这天的网关库现算：账本日行最多滞后一个同步周期，昨天收盘尾巴由
 *      下一轮同步补齐；小账「今日」与汇总视图「今天行」永远现算，准实时；
 *   ⑤ 速度 = 输出 token 合计 ÷ 生成耗时合计（两笔先合计再相除，不对行级比率平均）；
 *   ⑥ 查不到写 null / 「—」，绝不把「没读到」画成 0；
 *   ⑦ 模型统计键 = 上游真名（upstream_model），区分大小写（网关库是二进制排序，
 *      "GLM-5.3-Flash" 与 "glm-5.3-flash" 是两个模型）；展示时按 resolveModelGroup 归族。
 */

/** 同步节奏：每小时第几分（默认 8，与网关自己的整点任务错开；config.ledger.syncMinute 可改） */
const DEFAULT_SYNC_MINUTE = 8;

/** 开机补账门槛：距上次成功同步超过这么久（毫秒）才补，避免频繁重启重复扫全表 */
const BOOT_CATCHUP_MS = 55 * 60 * 1000;

/** 失败重试退避：1 → 2 → 4 → 8 → 16 → 30 分钟，封顶 30 分钟 */
const RETRY_BASE_MS = 60 * 1000;
const RETRY_MAX_MS = 30 * 60 * 1000;

/** 本地日 00:00 的毫秒时间戳 */
function dayStartMs(value = new Date()) {
    const d = value instanceof Date ? new Date(value) : new Date(value);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
}

/** 日期值（Date 或 YYYY-MM-DD 字符串）→ 当月键 YYYY-MM */
function monthKeyOf(value) {
    if (value instanceof Date) {
        return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}`;
    }
    return String(value ?? '').slice(0, 7);
}

/**
 * 创建账本模块。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置
 * @param {object} options.pool MySQL 连接池（routingStore.pool，同库 daily_panel）
 * @param {Function} [options.logLine] 日志函数（测试可注入）
 */
export function createLedger({ config, pool, logLine = defaultLogLine }) {
    const gateway = createGatewayDb({ config });
    /** AIHOT 官方价计价器：日账/月账写入时算好成本冻结（与面板 aihotPricing.js 同一套算法） */
    const aihot = createAihotCost({ pool });
    /** 库名（补列要查 information_schema） */
    const database = String(config.db?.database || 'daily_panel');
    /** 每小时第几分同步（config.ledger.syncMinute，默认 8） */
    const rawMinute = Number(config.ledger?.syncMinute ?? DEFAULT_SYNC_MINUTE);
    const syncMinute = Number.isFinite(rawMinute)
        ? Math.min(59, Math.max(0, Math.round(rawMinute)))
        : DEFAULT_SYNC_MINUTE;

    /** 查询返回 rows（解包收敛进 db.js 的 queryRows，注入模块传入的池） */
    const q = (sql, params = []) => queryRows(pool, sql, params);

    /** 写入返回结果对象（解包收敛进 db.js 的 execSql） */
    const x = (sql, params = []) => execSql(pool, sql, params);

    /** 同步状态（内存）；启动后从 agent2api_state 的 ledger_last_sync 恢复一次 */
    let lastSync = { at: 0, ok: null, error: null, message: '', trigger: '' };
    /** 同步进行中：定时轮与重试轮不叠着跑（同一张表写两遍没意义） */
    let syncing = false;
    /**
     * 折叠互斥锁：tryBeginFold 拿到才能折，endFold 释放。
     * 归档模块（requestArchive.foldArchiveRows）在自己的折叠流程里共用这把锁，
     * 避免月折叠与明细折叠并发互相删源行（审查 P1-3）。
     */
    function tryBeginFold() {
        if (folding) {
            return false;
        }
        folding = true;
        return true;
    }

    function endFold() {
        folding = false;
    }

    /**
     * 折叠互斥（2026-12-07，审查 P1-3）：月折叠（每小时同步里跑）与明细折叠
     * （归档每天 04:10 跑）会并发 —— 两者都「读日行 → 写月行 → 删源行」，
     * 交错时 A 读完的 dayRows 不含 B 刚插的行，B 的 DELETE 又会删掉 A 要收的行，数据蒸发。
     * 这把锁由账本持有，归档模块调用 foldMonthly 时共用（见 requestArchive.foldArchiveRows）。
     */
    let folding = false;
    /** 待排的重试定时器 / 连续失败次数（成功即清零） */
    let retryTimer = null;
    let retryStreak = 0;
    /** 本轮已经同步过的小时键（YYYY-MM-DD HH）：同小时只跑一次 */
    let syncedHourKey = '';
    let timer = null;
    let bootTimer = null;
    let tableReady = false;

    /** 建表兜底：agent2api_usage_daily / agent2api_state（幂等） */
    async function ensureLedgerTable() {
        if (tableReady) {
            return;
        }
        await x(`CREATE TABLE IF NOT EXISTS agent2api_usage_daily (
  period             VARCHAR(6) NOT NULL DEFAULT 'day' COMMENT 'day=按日;month=按月(stat_date=当月1号)',
  stat_date          DATE NOT NULL COMMENT '本地日(day)/当月1号(month)',
  provider           VARCHAR(64) NOT NULL DEFAULT '' COMMENT '渠道(空=没带渠道的行)',
  upstream_model     VARCHAR(160) NOT NULL DEFAULT '' COMMENT '上游实际计费模型(空=没带模型的行)',
  requests           INT NOT NULL DEFAULT 0 COMMENT '请求数(含失败)',
  ok_count           INT NOT NULL DEFAULT 0 COMMENT '成功(HTTP 2xx 且无错误)',
  cost_missing_count INT NOT NULL DEFAULT 0 COMMENT '没算出成本的行数(单列,不混进成本合计)',
  prompt_tokens      BIGINT NOT NULL DEFAULT 0 COMMENT '输入 token 合计',
  completion_tokens  BIGINT NOT NULL DEFAULT 0 COMMENT '输出 token 合计',
  cached_tokens      BIGINT NOT NULL DEFAULT 0 COMMENT '缓存命中 token 合计',
  total_tokens       BIGINT NOT NULL DEFAULT 0 COMMENT '总 token 合计',
  credit             DECIMAL(20,4) NOT NULL DEFAULT 0.0000 COMMENT '积分合计(各家单位不一,展示按原样)',
  cost_usd           DECIMAL(20,6) NOT NULL DEFAULT 0.000000 COMMENT '成本合计(美元,网关自己算的)',
  cost_cny           DECIMAL(20,6) NOT NULL DEFAULT 0.000000 COMMENT '成本合计(元,同步当时汇率折算冻结)',
  cost_cny_aihot     DECIMAL(20,6) NOT NULL DEFAULT 0.000000 COMMENT 'AIHOT 官方价成本合计(元,入账时算好冻结)',
  unpriced_count     INT NOT NULL DEFAULT 0 COMMENT '算不出 AIHOT 价的请求数(单列,不混进成本)',
  gen_ms_sum         BIGINT NOT NULL DEFAULT 0 COMMENT '生成耗时合计(整次-首字,只累计两读数齐全的行)',
  gen_completion     BIGINT NOT NULL DEFAULT 0 COMMENT '有效行的输出 token 合计(与 gen_ms_sum 配套算平均速度)',
  first_at           DATETIME DEFAULT NULL COMMENT '这段第一次调用的时刻',
  last_at            DATETIME DEFAULT NULL COMMENT '这段最后一次调用的时刻',
  stat_days          INT NOT NULL DEFAULT 1 COMMENT '有账天数(day 恒 1;month=该维度该月见过调用的天数)',
  updated_at         DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (period, stat_date, provider, upstream_model),
  KEY idx_a2a_ledger_date (period, stat_date),
  KEY idx_a2a_ledger_model (upstream_model)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Agent2API 消耗账本(折叠后永久保留;累计/模型分布/汇总视图从这里出)'`);
        await x(`CREATE TABLE IF NOT EXISTS agent2api_state (
  k          VARCHAR(48) NOT NULL COMMENT '状态键',
  v          MEDIUMTEXT COMMENT '状态值(JSON)',
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (k)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Agent2API:勾选与写回状态'`);
        // 存量补列（2026-12-11 加 AIHOT 官方价成本）：现网表早就建好，CREATE TABLE IF NOT EXISTS 不会加列
        await ensureTableColumns({
            query: (sql, params) => pool.query(sql, params),
            database,
            table: 'agent2api_usage_daily',
            columns: [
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
            ]
        });
        tableReady = true;
    }

    /**
     * 读网关库的全表日聚合：一天 × 渠道 × 上游模型一行。
     * 一次取两个口径：
     *   · 生产口径（requests / totalTokens / …）：在途行与测试行不算；
     *   · 全量口径（rawRequests / rawTokens）：只用来判「网关清库没有」——
     *     网关清库后那天的行会比账本小，这时不动那行（账本永不缩小），否则才按生产口径改写。
     */
    function readGatewayDailyRows(sinceMs = null) {
        // 时间下限（2026-12-07，审查 P1-7）：原来无 WHERE 扫整张 requests 表，而
        // node:sqlite 的 DatabaseSync 是同步 API —— 每小时一次全表聚合会独占事件循环，
        // 把正在跑的 SSE 直通卡住。现在只扫「上月 1 号起」：上月之前的日行已折进月行
        // （历史重写靠账本 oldMap 兜底，不再回读网关）。
        const since = Number.isFinite(Number(sinceMs)) && Number(sinceMs) > 0
            ? Number(sinceMs)
            : (() => {
                const now = new Date();
                return new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
            })();
        const rows = gateway.withDb((db) => db.prepare(`SELECT date(ts/1000,'unixepoch','localtime') d,
      provider, COALESCE(upstream_model, '') AS upstream_model,
      COUNT(*) rawRequests, SUM(total_tokens) rawTokens,
      SUM(CASE WHEN ${PROD_COND} THEN 1 ELSE 0 END) requests,
      SUM(CASE WHEN ${PROD_COND} THEN total_tokens ELSE 0 END) totalTokens,
      SUM(CASE WHEN ${PROD_COND} THEN (CASE WHEN ${OK_COND} THEN 1 ELSE 0 END) ELSE 0 END) okc,
      SUM(CASE WHEN ${PROD_COND} THEN (CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) ELSE 0 END) costMissing,
      SUM(CASE WHEN ${PROD_COND} THEN prompt_tokens ELSE 0 END) promptTokens,
      SUM(CASE WHEN ${PROD_COND} THEN completion_tokens ELSE 0 END) completionTokens,
      SUM(CASE WHEN ${PROD_COND} THEN cache_read_tokens ELSE 0 END) cachedTokens,
      SUM(CASE WHEN ${PROD_COND} THEN credit ELSE 0 END) credit,
      SUM(CASE WHEN ${PROD_COND} THEN cost_usd ELSE 0 END) costUsd,
      ${GEN_MS_SQL} genMsSum, ${GEN_COMP_SQL} genCompletion,
      MIN(ts) firstTs, MAX(ts) lastTs
    FROM requests
    WHERE ts >= ?
    GROUP BY d, provider, upstream_model ORDER BY d`).all(since));
        // WorkBuddy 的 deepseek-v4.1-flash 按发版日补版本名（2026-12-28），撞键的行合并成一行
        return remapGatewayDailyRows(rows);
    }

    /**
     * 一行聚合 → 入库参数（null → 0，时刻换算成本地时间串）。
     * costAihot / unpriced 是 AIHOT 官方价成本（2026-12-11 加）：入账时算好冻结，
     * 与网关自己那把美元尺（cost_usd → cost_cny）并存，各走各的列。
     */
    function toRowParams(row, rate, costAihot, unpriced) {
        const num = (value) => (value === null || value === undefined ? 0 : Number(value) || 0);
        const msToDate = (ts) => (Number(ts) > 0 ? fmtDateTime(new Date(Number(ts))) : null);
        return [
            num(row.okc), num(row.costMissing), num(row.promptTokens), num(row.completionTokens),
            num(row.cachedTokens), num(row.totalTokens), num(row.credit), num(row.costUsd),
            toCny(num(row.costUsd), rate) ?? 0, num(costAihot), num(unpriced),
            num(row.genMsSum), num(row.genCompletion),
            msToDate(row.firstTs), msToDate(row.lastTs)
        ];
    }

    /**
     * 同步一轮：读网关库全表日聚合 → 历史缺格补插 / 变则整行改写（清库不动）
     * + 今天 UPSERT（在涨）→ 月折叠。
     */
    async function doSync(trigger) {
        await ensureLedgerTable();
        const rate = usdCnyRate(config);
        const today = fmtDate(new Date());
        let rows;
        try {
            rows = readGatewayDailyRows();
        } catch (error) {
            const message = `读网关台账失败：${error?.message || error}`;
            await setLedgerState({ at: fmtDateTime(new Date()), ok: false, error: message, trigger });
            return { ok: false, error: message };
        }
        // 旧行清单（按「日期|渠道|模型」一格记一份）：历史日「只增不减」的判据。
        // stat_date 必须 DATE_FORMAT 取：驱动回来的是 Date 对象，直接 String() 会变成
        // "Sun Nov 29 2026 ..." 与这里的 "2026-11-29" 对不上，键全对不中。
        const oldRows = await q(`SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') stat_date, provider, upstream_model,
      requests, total_tokens, cost_usd, cost_cny
    FROM agent2api_usage_daily WHERE period = 'day'`);
        const oldMap = new Map();
        for (const row of oldRows) {
            oldMap.set(`${String(row.stat_date)}|${String(row.provider || '')}|${String(row.upstream_model || '')}`, {
                date: String(row.stat_date),
                requests: Number(row.requests) || 0,
                totalTokens: Number(row.total_tokens) || 0,
                costUsd: Number(row.cost_usd) || 0,
                costCny: Number(row.cost_cny) || 0
            });
        }
        // 某一天各格用过的汇率：同一天的格子入账时用的是同一个汇率（当天同步那一刻的
        // routing.usdCny），取当天各格「隐含汇率（cost_cny ÷ cost_usd）」的最大值作当天口径 ——
        // 下面的漂移只会把隐含汇率**压低**，所以最大值不会被污染，可用来修回已漂移的格。
        // 金额太小的格不参与：cost_cny 只有 6 位小数，微额格的隐含汇率会被取整放大
        // （如 cost_usd 5e-7 → cost_cny 4e-6，隐含 8.0），拿它当当天汇率会把别的格算高。
        // 已知边界：一天之内改过 routing.usdCny 时，当天存在两个真汇率，取最大值会给
        // 低汇率那部分格的「新增美元」略微高估（量级 = 汇率变动幅度 × 新增金额），可接受。
        const MIN_RATE_SAMPLE_USD = 0.01;
        const dayRate = new Map();
        for (const info of oldMap.values()) {
            if (info.costUsd < MIN_RATE_SAMPLE_USD || info.costCny <= 0) {
                continue;
            }
            const implied = info.costCny / info.costUsd;
            const current = dayRate.get(info.date) ?? 0;
            if (implied > current) {
                dayRate.set(info.date, implied);
            }
        }
        // AIHOT 官方价成本（2026-12-11）：日账的成本直接取「明细归档里已按请求时刻算好冻结的每格成本」
        // 求和 —— 明细那层已经按峰谷分价（DeepSeek 落在忙时按峰价、其余按谷价），
        // 拿当天聚合 token 再按某一档价重算会把峰谷分布抹平。
        const archiveCells = await q(`SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') d, provider,
      COALESCE(upstream_model, '') model,
      COALESCE(SUM(cost_cny_aihot), 0) cost,
      SUM(CASE WHEN cost_cny_aihot IS NULL THEN 1 ELSE 0 END) unpriced
    FROM agent2api_usage_row
    WHERE status != 0 AND is_test = 0
    GROUP BY DATE_FORMAT(stat_date, '%Y-%m-%d'), provider, COALESCE(upstream_model, '')`).catch(() => []);
        const archiveCosts = new Map();
        for (const cell of archiveCells || []) {
            archiveCosts.set(`${String(cell.d)}|${String(cell.provider || '')}|${String(cell.model || '')}`, {
                cost: Number(cell.cost) || 0,
                unpriced: Number(cell.unpriced) || 0
            });
        }
        let upserted = 0;
        let inserted = 0;
        let updated = 0;
        let kept = 0;
        for (const row of rows) {
            const d = String(row.d || '');
            if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
                continue;
            }
            const cellKey = `${d}|${String(row.provider || '')}|${String(row.upstream_model || '')}`;
            const cell = archiveCosts.get(cellKey);
            let costAihot = 0;
            let unpriced = 0;
            if (cell) {
                costAihot = cell.cost;
                unpriced = cell.unpriced;
            } else {
                // 这一格没有明细（归档还没搬到，或已折叠清掉）：退回按基准价（谷价）算，
                // 算不出就记 0 金额 + 未计价条数（单列，不混进金额）。
                const cost = await aihot.costOfRow({
                    model: String(row.upstream_model || ''),
                    provider: String(row.provider || ''),
                    prompt_tokens: Number(row.promptTokens) || 0,
                    completion_tokens: Number(row.completionTokens) || 0,
                    cached_tokens: Number(row.cachedTokens) || 0
                });
                costAihot = cost ? cost.cny : 0;
                unpriced = cost ? 0 : (Number(row.requests) || 0);
            }
            const params = toRowParams(row, rate, costAihot, unpriced);
            if (d === today) {
                // 今天在涨：整行覆盖（下一轮再覆盖，收盘数字由最后一轮定格）
                await x(`INSERT INTO agent2api_usage_daily
        (period, stat_date, provider, upstream_model, requests, ok_count, cost_missing_count,
         prompt_tokens, completion_tokens, cached_tokens, total_tokens, credit, cost_usd, cost_cny,
         cost_cny_aihot, unpriced_count, gen_ms_sum, gen_completion, first_at, last_at, stat_days)
        VALUES ('day', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        ON DUPLICATE KEY UPDATE requests = VALUES(requests), ok_count = VALUES(ok_count),
          cost_missing_count = VALUES(cost_missing_count), prompt_tokens = VALUES(prompt_tokens),
          completion_tokens = VALUES(completion_tokens), cached_tokens = VALUES(cached_tokens),
          total_tokens = VALUES(total_tokens), credit = VALUES(credit), cost_usd = VALUES(cost_usd),
          cost_cny = VALUES(cost_cny), cost_cny_aihot = VALUES(cost_cny_aihot),
          unpriced_count = VALUES(unpriced_count),
          gen_ms_sum = VALUES(gen_ms_sum), gen_completion = VALUES(gen_completion),
          first_at = VALUES(first_at), last_at = VALUES(last_at)`,
                [d, String(row.provider || ''), String(row.upstream_model || ''), Number(row.requests) || 0, ...params]);
                upserted += 1;
            } else {
                // 历史日：按「日期|渠道|模型」这一格来定 ——
                //   缺这格 → 补插；
                //   网关清库/回收了（全量口径已经比账本小）→ 什么都不做，账本永不缩小；
                //   否则按生产口径整行改写：当天后到的请求补进来、测试行剔出去。
                const key = `${d}|${String(row.provider || '')}|${String(row.upstream_model || '')}`;
                const old = oldMap.get(key);
                if (!old) {
                    await x(`INSERT IGNORE INTO agent2api_usage_daily
          (period, stat_date, provider, upstream_model, requests, ok_count, cost_missing_count,
           prompt_tokens, completion_tokens, cached_tokens, total_tokens, credit, cost_usd, cost_cny,
           cost_cny_aihot, unpriced_count, gen_ms_sum, gen_completion, first_at, last_at, stat_days)
          VALUES ('day', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
                    [d, String(row.provider || ''), String(row.upstream_model || ''), Number(row.requests) || 0, ...params]);
                    inserted += 1;
                } else {
                    // 历史日守卫（红线：历史日行只增不减）：
                    //   ① 生产口径变小（网关修正 token / 补标测试行）→ 保留旧行；
                    //   ② 全量口径比账本还小（网关清库 / 回收）→ 保留旧行；
                    //   ③ 否则整行改写：当天后到的请求补进来。
                    // 守卫按**生产口径**比：原来只拿全量口径（rawReq/rawTok 含测试行）比，
                    // 有测试行垫着时生产口径的下降会照写不误，账本就会缩小。
                    const rawReq = Number(row.rawRequests) || 0;
                    const rawTok = Number(row.rawTokens) || 0;
                    const prodReq = Number(row.requests) || 0;
                    const prodTok = Number(row.totalTokens) || 0;
                    const prodUsd = Number(row.costUsd) || 0;
                    // 成本也只增不减（与请求数同一守卫）：网关后到的请求会把它抬高（正常）；
                    // 网关回收 / 修正计价把它压低时不写回 —— 否则美元降了、冻结的人民币降不了，
                    // 两列会互相打架。「今天」那一行不受此限（每轮整行覆盖，收盘才定格）。
                    const nextUsd = Math.max(prodUsd, old.costUsd);
                    // cost_cny 的口径：这一格的**汇率冻结在入账那天**，之后调汇率不重算历史
                    // （原注释的红线：同一个月里不能出现两种汇率）。
                    // 但金额必须跟着 cost_usd 走 —— 原来这条 UPDATE 根本不带 cost_cny，
                    // 于是「当天 23:08 写的部分日账」在 00:08 转历史日时把 cost_usd 更新到全天最终值、
                    // cost_cny 却留在半天的旧值上，累计人民币系统性少算
                    // （现网实证：2026-12-07 minimax-code 一格 cost_usd 7.191962 / cost_cny 50.018617，
                    //  隐含汇率 6.95 而不是 7.1；全表合计少算 2.61 元）。
                    // 修法：用**当天这一整天的冻结汇率**重算本格元数。当天汇率取各格隐含汇率的
                    // 最大值（漂移只会把隐含汇率压低，最大值不受污染；同一天本就只有一个汇率），
                    // 只往上修不往下压，历史不会因为后来改汇率而缩水。
                    // 当天还没可靠汇率（美元读数全为 0）时，退化成只给新增部分按当前汇率折算。
                    const impliedRate = old.costUsd > 0 && old.costCny > 0 ? old.costCny / old.costUsd : 0;
                    const dayFrozenRate = dayRate.get(d) ?? 0;
                    const deltaUsd = nextUsd - old.costUsd;
                    let costCny = old.costCny;
                    if (dayFrozenRate > 0) {
                        const expected = toCny(nextUsd, dayFrozenRate);
                        if (expected !== null && expected > costCny) {
                            costCny = expected;
                        }
                    } else if (deltaUsd > 0) {
                        const fallbackRate = impliedRate > 0 ? impliedRate : rate;
                        costCny = Math.round((old.costCny + deltaUsd * fallbackRate) * 1e6) / 1e6;
                    }
                    if (prodReq < old.requests || prodTok < old.totalTokens || rawReq < old.requests || rawTok < old.totalTokens) {
                        kept += 1; // 生产口径变小或网关清库 → 保留旧行，账本不缩小
                    } else if (prodReq !== old.requests || prodTok !== old.totalTokens
                        || nextUsd !== old.costUsd || Math.abs(costCny - old.costCny) > 1e-4) {
                        // params 顺序：okc / costMissing / prompt / completion / cached / total /
                        // credit / costUsd / costCny / costAihot / unpriced / genMsSum / genCompletion / firstAt / lastAt
                        await x(`UPDATE agent2api_usage_daily SET
            requests = ?, ok_count = ?, cost_missing_count = ?, prompt_tokens = ?, completion_tokens = ?,
            cached_tokens = ?, total_tokens = ?, credit = ?, cost_usd = ?, cost_cny = ?,
            cost_cny_aihot = ?, unpriced_count = ?,
            gen_ms_sum = ?, gen_completion = ?, first_at = ?, last_at = ?
            WHERE period = 'day' AND stat_date = ? AND provider = ? AND upstream_model = ?`,
                        [prodReq, params[0], params[1], params[2], params[3], params[4], params[5],
                            params[6], nextUsd, costCny, params[9], params[10], params[11], params[12],
                            params[13], params[14],
                            d, String(row.provider || ''), String(row.upstream_model || '')]);
                        updated += 1;
                    }
                }
            }
        }
        const foldMsg = await foldMonthly().catch((error) => `;月折叠失败:${error?.message || error}`);
        const message = `同步 ${rows.length} 行（今天覆盖 ${upserted} · 历史补 ${inserted} · 历史改写 ${updated} · 历史保留 ${kept}）${foldMsg}`;
        await setLedgerState({ at: fmtDateTime(new Date()), ok: true, error: null, trigger, message });
        return { ok: true, message };
    }

    /**
     * 抄账失败 → 排一轮退避重试（已经在排就不重复排）。
     * 场景：开机时网关库还没建好、或网关正在写导致读失败；
     * 不必干等到下一个整点第 8 分，最多 30 分钟内自己补回来。
     */
    function scheduleRetry(errorText) {
        if (retryTimer) {
            return;
        }
        retryStreak += 1;
        const delay = Math.min(RETRY_BASE_MS * (2 ** (retryStreak - 1)), RETRY_MAX_MS);
        retryTimer = setTimeout(async () => {
            retryTimer = null;
            const result = await syncNow({ trigger: 'retry' });
            if (result.skipped) {
                // 上一轮还在跑：过一会儿再来
                scheduleRetry('上一轮还没跑完');
                return;
            }
            if (result.ok) {
                logLine('ledger', '账本同步已补上');
                return;
            }
            logLine('ledger', `账本同步仍失败：${result.error || errorText || ''}`);
        }, delay);
        retryTimer.unref?.();
        logLine('ledger', `账本同步失败，${Math.round(delay / 60000)} 分钟后再试：${errorText || ''}`);
    }

    /** 抄账成功 → 撤掉待排的重试，连续失败计数归零 */
    function clearRetry() {
        if (retryTimer) {
            clearTimeout(retryTimer);
            retryTimer = null;
        }
        retryStreak = 0;
    }

    /**
     * 同步入口（开机补账 / 每小时第 8 分 / 失败重试 / 页面手动都走这里）。
     * 失败自动排退避重试；成功撤掉待排的重试。
     *
     * @param {{trigger?: string}} [options]
     */
    async function syncNow({ trigger = 'auto' } = {}) {
        if (syncing) {
            return { ok: true, skipped: true, message: '上一轮还没跑完，本轮跳过' };
        }
        syncing = true;
        const startedAt = Date.now();
        try {
            const result = await doSync(trigger);
            lastSync = {
                at: Date.now(),
                ok: result.ok === true,
                error: result.ok ? null : String(result.error || ''),
                message: String(result.message || result.error || ''),
                trigger
            };
            if (result.ok) {
                clearRetry();
                // 手动 / 启动 / 重试同步成功也占住本小时的调度名额：
                // 不写的话 08 分手动跑完，tick 到了还会再跑一遍（白读一次网关库）
                const now = new Date();
                syncedHourKey = `${fmtDate(now)} ${now.getHours()}`;
            } else {
                scheduleRetry(result.error || '');
            }
            logLine('ledger', `${result.ok ? '账本同步完成' : '账本同步失败'}（${trigger}）：${lastSync.message}，用时 ${Date.now() - startedAt}ms`);
            return result;
        } catch (error) {
            const message = String(error?.message || error);
            lastSync = { at: Date.now(), ok: false, error: message, message, trigger };
            scheduleRetry(message);
            return { ok: false, error: message };
        } finally {
            syncing = false;
        }
    }

    /**
     * 月折叠：把「上月 1 号之前」的日行按 渠道 × 上游模型 × 月 合并成月行
     * （stat_date = 当月 1 号），再删掉那些日行。
     *
     * 语义（2026-12-06 修正）：
     * - 月行**累加**而不是覆盖：现存日行重算的覆盖语义下，网关保留期调长 / 库从备份恢复
     *   补回旧日行时，会用这几条新日行的和把整月数据覆盖掉（审查 P1-2 实锤）。
     *   累加要求折叠后删干净日行（幂等靠「删干净」保证），所以折叠+删日行包在一个事务里。
     * - stat_days = 该维度该月**见过调用的 distinct 日期数**（不是日行条数——
     *   同一天同维度有补插与改写会留下多行，覆盖语义下无所谓，累加后必须去重）。
     *   页面「用了 N 天」的读法见 ledgerBrief（按月取 MAX(distinct) 而不是 SUM）。
     */
    async function foldMonthly() {
        // 折叠互斥：归档那边也在折（每天 04:10），两处并发会互相删对方的源行
        if (!tryBeginFold()) {
            return ';月折叠跳过（另一处折叠在跑）';
        }
        try {
            return await foldMonthlyLocked();
        } finally {
            endFold();
        }
    }

    /** 折叠本体（已持锁）：归档模块在自己的折叠流程里直接调这个，不再抢锁 */
    async function foldMonthlyLocked() {
        const now = new Date();
        const lastMonthStart = fmtDate(new Date(now.getFullYear(), now.getMonth() - 1, 1));
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            const [dayRows] = await conn.query(`SELECT stat_date, provider, upstream_model, requests, ok_count, cost_missing_count,
      prompt_tokens, completion_tokens, cached_tokens, total_tokens, credit, cost_usd, cost_cny,
      cost_cny_aihot, unpriced_count,
      gen_ms_sum, gen_completion, first_at, last_at
    FROM agent2api_usage_daily WHERE period = 'day' AND stat_date < ?`, [lastMonthStart]);
            if (!dayRows.length) {
                await conn.rollback();
                return '';
            }
            const byMonth = new Map(); // 'YYYY-MM|provider|model' → 累计
            for (const row of dayRows) {
                const month = monthKeyOf(row.stat_date);
                const key = `${month}|${String(row.provider || '')}|${String(row.upstream_model || '')}`;
                const acc = byMonth.get(key) || {
                    month, provider: String(row.provider || ''), upstream_model: String(row.upstream_model || ''),
                    requests: 0, okc: 0, costMissing: 0, prompt: 0, completion: 0, cached: 0, total: 0,
                    credit: 0, usd: 0, cny: 0, aihot: 0, unpriced: 0, genMsSum: 0, genCompletion: 0,
                    firstAt: null, lastAt: null, firstMs: 0, lastMs: 0, days: new Set()
                };
                acc.requests += Number(row.requests) || 0;
                acc.okc += Number(row.ok_count) || 0;
                acc.costMissing += Number(row.cost_missing_count) || 0;
                acc.prompt += Number(row.prompt_tokens) || 0;
                acc.completion += Number(row.completion_tokens) || 0;
                acc.cached += Number(row.cached_tokens) || 0;
                acc.total += Number(row.total_tokens) || 0;
                acc.credit += Number(row.credit) || 0;
                acc.usd += Number(row.cost_usd) || 0;
                acc.cny += Number(row.cost_cny) || 0;
                // AIHOT 官方价：日行入账时已冻结，月折只求和；未计价条数单独累计
                acc.aihot += Number(row.cost_cny_aihot) || 0;
                acc.unpriced += Number(row.unpriced_count) || 0;
                acc.genMsSum += Number(row.gen_ms_sum) || 0;
                acc.genCompletion += Number(row.gen_completion) || 0;
                // distinct 日期：同维度同一天的多行只算一天（累加语义下必须去重）
                acc.days.add(String(row.stat_date));
                const firstMs = timeOf(row.first_at);
                if (firstMs > 0 && (acc.firstMs === 0 || firstMs < acc.firstMs)) {
                    acc.firstMs = firstMs;
                    acc.firstAt = fmtDateTime(new Date(firstMs));
                }
                const lastMs = timeOf(row.last_at);
                if (lastMs > 0 && lastMs > acc.lastMs) {
                    acc.lastMs = lastMs;
                    acc.lastAt = fmtDateTime(new Date(lastMs));
                }
                byMonth.set(key, acc);
            }
            for (const acc of byMonth.values()) {
                await conn.query(`INSERT INTO agent2api_usage_daily
      (period, stat_date, provider, upstream_model, requests, ok_count, cost_missing_count,
       prompt_tokens, completion_tokens, cached_tokens, total_tokens, credit, cost_usd, cost_cny,
       cost_cny_aihot, unpriced_count,
       gen_ms_sum, gen_completion, first_at, last_at, stat_days)
      VALUES ('month', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE requests = requests + VALUES(requests), ok_count = ok_count + VALUES(ok_count),
        cost_missing_count = cost_missing_count + VALUES(cost_missing_count),
        prompt_tokens = prompt_tokens + VALUES(prompt_tokens),
        completion_tokens = completion_tokens + VALUES(completion_tokens),
        cached_tokens = cached_tokens + VALUES(cached_tokens),
        total_tokens = total_tokens + VALUES(total_tokens), credit = credit + VALUES(credit),
        cost_usd = cost_usd + VALUES(cost_usd), cost_cny = cost_cny + VALUES(cost_cny),
        cost_cny_aihot = cost_cny_aihot + VALUES(cost_cny_aihot),
        unpriced_count = unpriced_count + VALUES(unpriced_count),
        gen_ms_sum = gen_ms_sum + VALUES(gen_ms_sum), gen_completion = gen_completion + VALUES(gen_completion),
        first_at = LEAST(COALESCE(first_at, VALUES(first_at)), COALESCE(VALUES(first_at), first_at)),
        last_at = GREATEST(COALESCE(last_at, VALUES(last_at)), COALESCE(VALUES(last_at), last_at)),
        stat_days = GREATEST(stat_days, VALUES(stat_days))`,
                [`${acc.month}-01`, acc.provider, acc.upstream_model, acc.requests, acc.okc, acc.costMissing,
                    acc.prompt, acc.completion, acc.cached, acc.total, acc.credit, acc.usd, acc.cny,
                    acc.aihot, acc.unpriced, acc.genMsSum, acc.genCompletion, acc.firstAt, acc.lastAt, acc.days.size]);
            }
            await conn.query(`DELETE FROM agent2api_usage_daily WHERE period = 'day' AND stat_date < ?`, [lastMonthStart]);
            await conn.commit();
            return `;月折叠 ${dayRows.length} 行日账 → ${byMonth.size} 个维度月行（累加）`;
        } catch (error) {
            await conn.rollback().catch(() => {});
            throw error;
        } finally {
            conn.release();
        }
    }

    /** 同步状态落到 agent2api_state（小账卡脚注「上次同步 / 上轮报错」用） */
    async function setLedgerState(doc) {
        try {
            await x(`INSERT INTO agent2api_state (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`,
                ['ledger_last_sync', JSON.stringify(doc)]);
        } catch {
            // 状态写失败不影响同步结论
        }
    }

    /** 从库里恢复上次同步状态（重启后任务行与页面脚注仍能显示上次时间） */
    async function restoreState() {
        try {
            const rows = await q(`SELECT v FROM agent2api_state WHERE k = ?`, ['ledger_last_sync']);
            if (!rows[0]?.v) {
                return;
            }
            const doc = JSON.parse(rows[0].v);
            const atMs = new Date(String(doc.at || '')).getTime();
            lastSync = {
                at: Number.isFinite(atMs) ? atMs : 0,
                ok: doc.ok !== false,
                error: doc.ok === false ? String(doc.error || '') : null,
                message: String(doc.message || doc.error || ''),
                trigger: String(doc.trigger || '')
            };
        } catch {
            // 库不可用 / 没有记录：保持空状态，下一轮同步会补
        }
    }

    /** 下次计划同步时刻（下一个第 8 分） */
    function nextSyncAt(now = Date.now()) {
        const d = new Date(now);
        d.setSeconds(0, 0);
        d.setMinutes(syncMinute);
        if (d.getTime() <= now) {
            d.setHours(d.getHours() + 1);
        }
        return d.getTime();
    }

    /** 每分钟看一次：到第 8 分且这一小时还没跑过 → 同步一轮 */
    function tick() {
        const now = new Date();
        // 到点或已过点都补：精确匹配分钟的话，事件循环被卡住超过 60 秒（比如网关 SQLite
        // 全表聚合）就会从 :08 直接跳到 :10，这一小时静默不跑（审查 P2-13）。
        if (now.getMinutes() < syncMinute) {
            return;
        }
        const hourKey = `${fmtDate(now)} ${now.getHours()}`;
        if (syncedHourKey === hourKey) {
            return;
        }
        syncedHourKey = hourKey;
        syncNow({ trigger: 'schedule' });
    }

    /** 启动：恢复状态 + 开机补账（距上次超过 55 分钟才补）+ 每分钟巡检 */
    function start() {
        if (timer) {
            return;
        }
        timer = setInterval(() => {
            try {
                tick();
            } catch (error) {
                logLine('ledger', `账本巡检异常：${error?.message || error}`);
            }
        }, 60 * 1000);
        timer.unref?.();
        // 开机补账：先等 10 秒（MySQL / 网关库就绪），再按「上次同步是否够旧」决定跑不跑
        bootTimer = setTimeout(async () => {
            bootTimer = null;
            await restoreState();
            if (lastSync.at > 0 && Date.now() - lastSync.at < BOOT_CATCHUP_MS) {
                return;
            }
            syncNow({ trigger: 'boot' });
        }, 10 * 1000);
        bootTimer.unref?.();
    }

    /** 停止定时器（测试与服务退出用） */
    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        if (bootTimer) {
            clearTimeout(bootTimer);
            bootTimer = null;
        }
        if (retryTimer) {
            clearTimeout(retryTimer);
            retryTimer = null;
        }
    }

    /** 任务台账行 / 页面状态：同步时间、结果、下次时刻、是否在跑 */
    function status() {
        return {
            running: syncing,
            lastSyncAt: lastSync.at,
            lastOk: lastSync.ok,
            lastError: lastSync.error,
            lastDetail: lastSync.message,
            trigger: lastSync.trigger,
            nextAt: nextSyncAt()
        };
    }

    /**
     * 账本里出现过的渠道 id（含已删除的渠道）：渠道族页展示「历史成员」用，只读。
     *
     * 来源两张表：日汇总表（永久账，provider 维度长期保留）+ 明细表（近 3 天，
     * 覆盖「当天建了又删」的渠道）。明细表还没建 / 查询失败时只用日汇总，不报错。
     *
     * @returns {Promise<string[]>} 渠道 id 清单（去重，含当前仍存在的渠道 —— 由调用方与存活 id 相减）
     */
    async function listArchivedProviders() {
        await ensureLedgerTable();
        const ids = new Set();
        const collect = (rows) => {
            for (const row of rows ?? []) {
                const id = String(row?.provider ?? '').trim();
                if (id) {
                    ids.add(id);
                }
            }
        };
        collect(await q(`SELECT DISTINCT provider FROM agent2api_usage_daily WHERE provider <> ''`));
        try {
            collect(await q(`SELECT DISTINCT provider FROM agent2api_usage_row WHERE provider <> ''`));
        } catch {
            // 明细表还没建 / 查询失败：只用日汇总
        }
        return [...ids];
    }

    /**
     * 消耗小账读数（一次给全，页面 / 总览卡共用）：
     *   today     = 网关库现算（准实时，今天 0 点起）
     *   allTime   = 账本（stat_date < 今天，历史定格）+ 网关库今天现算 —— 两段不重叠不遗漏
     *   models    = 账本历史（stat_date < 今天）GROUP BY 上游模型 + 网关库今天 GROUP BY（活水），
     *               两段不重叠（今天的量只算一次），合并后按 token 降序上限 8 条
     *   providers = 每渠道累计调用数与 token（账本历史 + 今天活水），页面排序与累计展示用
     *   ledger    = 起用日 / 有账天数 / 上次同步 / 上轮报错
     */
    async function ledgerBrief() {
        await ensureLedgerTable();
        const rate = usdCnyRate(config);
        const today = fmtDate(new Date());
        const dayStart = dayStartMs(new Date());
        const dayEnd = dayStart + 24 * 60 * 60 * 1000;
        // 账本历史（定格部分）；今天的快照行不算进 allTime —— 今天的数字由活水段现算顶上，不重复计
        const hist = (await q(`SELECT COALESCE(SUM(requests),0) requests, COALESCE(SUM(ok_count),0) okc,
      COALESCE(SUM(cost_missing_count),0) costMissing, COALESCE(SUM(prompt_tokens),0) promptTokens,
      COALESCE(SUM(completion_tokens),0) completionTokens, COALESCE(SUM(cached_tokens),0) cachedTokens,
      COALESCE(SUM(total_tokens),0) totalTokens, COALESCE(SUM(credit),0) credit,
      COALESCE(SUM(cost_usd),0) costUsd, COALESCE(SUM(cost_cny),0) costCny,
      COALESCE(SUM(cost_cny_aihot),0) costCnyAihot, COALESCE(SUM(unpriced_count),0) unpriced,
      COALESCE(SUM(gen_ms_sum),0) genMsSum, COALESCE(SUM(gen_completion),0) genCompletion
    FROM agent2api_usage_daily WHERE stat_date < ?`, [today]))[0] || {};
        // 网关库今天现算（活水段）；读不到 = 网关服务 / 库出问题，如实带原因
        let live = null;
        let liveError = null;
        try {
            live = gateway.withDb((db) => db.prepare(`SELECT COUNT(*) requests,
        SUM(CASE WHEN ${OK_COND} THEN 1 ELSE 0 END) okc,
        SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) costMissing,
        SUM(prompt_tokens) promptTokens, SUM(completion_tokens) completionTokens,
        SUM(cache_read_tokens) cachedTokens, SUM(total_tokens) totalTokens,
        SUM(credit) credit, SUM(cost_usd) costUsd,
        ${GEN_MS_SQL} genMsSum, ${GEN_COMP_SQL} genCompletion
      FROM requests WHERE ts >= ? AND ts < ? AND ${PROD_COND}`).get(dayStart, dayEnd));
        } catch (error) {
            liveError = error?.message || String(error);
        }
        // 今天活水按「渠道 × 上游模型」分组 + AIHOT 官方价（2026-12-11）：
        // 小账/模型分布/渠道价都要用，一次查一次算，别在下游各算一遍。
        // 算不出价的模型记进 unpriced（单列，不混进金额）。
        let liveModelRows = null;
        let liveAihot = null;
        let liveUnpriced = 0;
        if (live) {
            try {
                liveModelRows = gateway.withDb((db) => db.prepare(`SELECT provider, COALESCE(upstream_model,'') upstream_model,
          COUNT(*) requests, SUM(total_tokens) totalTokens, SUM(prompt_tokens) promptTokens,
          SUM(cache_read_tokens) cachedTokens, SUM(completion_tokens) completionTokens,
          SUM(credit) credit,
          SUM(CASE WHEN ${PEAK_COND} THEN prompt_tokens ELSE 0 END) promptPeak,
          SUM(CASE WHEN ${PEAK_COND} THEN completion_tokens ELSE 0 END) completionPeak,
          SUM(CASE WHEN ${PEAK_COND} THEN cache_read_tokens ELSE 0 END) cachePeak,
          SUM(CASE WHEN credit > 0 THEN prompt_tokens ELSE 0 END) creditPromptTokens,
          SUM(CASE WHEN credit > 0 THEN completion_tokens ELSE 0 END) creditCompletionTokens,
          SUM(CASE WHEN credit > 0 THEN cache_read_tokens ELSE 0 END) creditCachedTokens,
          SUM(CASE WHEN credit > 0 AND ${PEAK_COND} THEN prompt_tokens ELSE 0 END) creditPromptPeak,
          SUM(CASE WHEN credit > 0 AND ${PEAK_COND} THEN completion_tokens ELSE 0 END) creditCompletionPeak,
          SUM(CASE WHEN credit > 0 AND ${PEAK_COND} THEN cache_read_tokens ELSE 0 END) creditCachePeak
        FROM requests WHERE ts >= ? AND ts < ? AND ${PROD_COND}
        GROUP BY provider, upstream_model`).all(dayStart, dayEnd));
                // WorkBuddy 今天的活水按发版日补版本名，与历史账本口径一致（2026-12-28）
                for (const row of liveModelRows) {
                    row.upstream_model = wbVersionedModel(row.provider, row.upstream_model, today);
                }
                liveAihot = 0;
                for (const row of liveModelRows) {
                    // DeepSeek 按峰/谷两组 token 分别算（峰价、谷价）；其余模型两组按同一基准价
                    const promptTokens = Number(row.promptTokens) || 0;
                    const completionTokens = Number(row.completionTokens) || 0;
                    const cachedTokens = Number(row.cachedTokens) || 0;
                    const promptPeak = Number(row.promptPeak) || 0;
                    const completionPeak = Number(row.completionPeak) || 0;
                    const cachePeak = Number(row.cachePeak) || 0;
                    const cost = await aihot.costOfSplit(
                        String(row.upstream_model || ''),
                        { prompt_tokens: promptPeak, completion_tokens: completionPeak, cached_tokens: cachePeak },
                        {
                            prompt_tokens: Math.max(0, promptTokens - promptPeak),
                            completion_tokens: Math.max(0, completionTokens - completionPeak),
                            cached_tokens: Math.max(0, cachedTokens - cachePeak)
                        },
                        String(row.provider || '')
                    );
                    if (cost) {
                        row.costCny = cost.cny;
                        liveAihot += cost.cny;
                    } else {
                        row.costCny = null;
                        liveUnpriced += Number(row.requests) || 0;
                    }
                    // 「记了积分那批请求」自己的花费（与 credit 同批行配对）：挂件渠道积分价用
                    // creditCostCny ÷ credit，不能拿全渠道花费除部分请求的 credit（覆盖不全时价会虚高）。
                    if ((Number(row.credit) || 0) > 0) {
                        const creditPromptTokens = Number(row.creditPromptTokens) || 0;
                        const creditCompletionTokens = Number(row.creditCompletionTokens) || 0;
                        const creditCachedTokens = Number(row.creditCachedTokens) || 0;
                        const creditPromptPeak = Number(row.creditPromptPeak) || 0;
                        const creditCompletionPeak = Number(row.creditCompletionPeak) || 0;
                        const creditCachePeak = Number(row.creditCachePeak) || 0;
                        const creditCost = await aihot.costOfSplit(
                            String(row.upstream_model || ''),
                            { prompt_tokens: creditPromptPeak, completion_tokens: creditCompletionPeak, cached_tokens: creditCachePeak },
                            {
                                prompt_tokens: Math.max(0, creditPromptTokens - creditPromptPeak),
                                completion_tokens: Math.max(0, creditCompletionTokens - creditCompletionPeak),
                                cached_tokens: Math.max(0, creditCachedTokens - creditCachePeak)
                            },
                            String(row.provider || '')
                        );
                        row.creditCostCny = creditCost ? creditCost.cny : 0;
                    } else {
                        row.creditCostCny = 0;
                    }
                }
                liveAihot = Math.round(liveAihot * 1e6) / 1e6;
            } catch {
                // 成本分段失败只让这一块留 null，不把整段活水判成读不到
                liveModelRows = null;
                liveAihot = null;
                liveUnpriced = 0;
            }
        }
        // 每渠道累计调用与 token：页面排渠道先后与展示累计用。
        // 口径与 allTime 同款两段拼：账本 stat_date < 今天（历史定格）+ 网关库今天按渠道现算（活水），
        // 不重叠、不重复计今天的快照行。读不到就写 null（页面退回按今日调用排），绝不拿 0 冒充。
        let providers = null;
        let providersError = null;
        try {
            // 顺带带出每渠道的累计花费(costCny)与累计积分(credit)：挂件「渠道积分价」用 ——
            // 渠道积分价 = 累计花费 ÷ 渠道余额 JSON 里的已用积分(该渠道自己的记账单位)。
            // 2026-12-11 起花费统一用 AIHOT 官方价（入账冻结），网关那把美元尺不再当主口径。
            // creditCostCny 只统计 credit > 0 那批行的花费，与 credit 同一批请求 —— 部分模型记了
            // credit、部分没有时，全渠道花费 ÷ 部分 credit 会把渠道价虚高（小浣熊实见 800 倍）。
            const histProv = await q(`SELECT provider, COALESCE(SUM(requests),0) requests,
        COALESCE(SUM(total_tokens),0) tokens, COALESCE(SUM(cost_cny_aihot),0) costCny,
        COALESCE(SUM(credit),0) credit,
        COALESCE(SUM(CASE WHEN credit > 0 THEN cost_cny_aihot ELSE 0 END),0) creditCostCny
      FROM agent2api_usage_daily WHERE stat_date < ? GROUP BY provider`, [today]);
            const provMap = new Map(); // provider → { requests, tokens, costCny, credit, creditCostCny }
            for (const row of histProv) {
                provMap.set(String(row.provider || ''), {
                    requests: Number(row.requests) || 0,
                    tokens: Number(row.tokens) || 0,
                    costCny: Number(row.costCny) || 0,
                    credit: Number(row.credit) || 0,
                    creditCostCny: Number(row.creditCostCny) || 0
                });
            }
            if (live && liveModelRows) {
                // 今天的活水分渠道补上；成本已在上面按模型算好（AIHOT），这里只按渠道求和
                for (const row of liveModelRows) {
                    const key = String(row.provider || '');
                    const item = provMap.get(key) || { requests: 0, tokens: 0, costCny: 0, credit: 0, creditCostCny: 0 };
                    item.requests += Number(row.requests) || 0;
                    item.tokens += Number(row.totalTokens) || 0;
                    item.costCny += Number(row.costCny) || 0;
                    item.credit += Number(row.credit) || 0;
                    item.creditCostCny += Number(row.creditCostCny) || 0;
                    provMap.set(key, item);
                }
            }
            // 历史渠道归并：同一家上游删了主条目、只剩插件条目后，账本历史仍挂在旧 id 上，
            // 不归并会让「同一家上游两行、新渠道从 0 起算」，渠道排序与总览累计断成两截。
            // 只并「当前不存在的 id」到存活 id（存活 = 网关账号表里的 provider），
            // 存活渠道永不改归属；账号表读不到就不归并，宁可显示两行，也不猜归属。
            try {
                const liveProviders = gateway.withDb((db) => db.prepare(
                    'SELECT DISTINCT provider FROM accounts'
                ).all().map(row => String(row.provider ?? '')).filter(Boolean));
                const aliases = resolveProviderAliases(liveProviders, [...provMap.keys()]);
                for (const [from, to] of aliases) {
                    const source = provMap.get(from);
                    if (!source) {
                        continue;
                    }
                    const target = provMap.get(to) || { requests: 0, tokens: 0, costCny: 0, credit: 0, creditCostCny: 0 };
                    target.requests += source.requests;
                    target.tokens += source.tokens;
                    target.costCny += source.costCny;
                    target.credit += source.credit;
                    target.creditCostCny += source.creditCostCny;
                    provMap.set(to, target);
                    provMap.delete(from);
                }
            } catch {
                // 账号表读不到：保留旧口径（历史 id 单独一行）
            }
            providers = [...provMap.entries()]
                .filter(([provider]) => provider) // 空渠道（没带 provider 的行）对不上账号表，不返回
                .map(([provider, value]) => ({
                    provider,
                    requests: value.requests,
                    tokens: value.tokens,
                    costCny: value.costCny,
                    credit: value.credit,
                    creditCostCny: value.creditCostCny
                }))
                .sort((left, right) => right.requests - left.requests);
        } catch (error) {
            providersError = error?.message || String(error);
        }
        // 模型分布：账本历史（stat_date < 今天）+ 网关库今天 GROUP BY（活水），合并降序 8 条。
        // 两段不重叠：今天的量只算一次（账本里今天的快照行不算进历史段）。
        let models = [];
        let modelsError = null;
        const modelsLive = { ok: !liveError, rows: 0, error: liveError || '' };
        try {
            // 历史段在内存里按「上游真名」原样分组 —— 必须区分大小写：
            //   网关库是 SQLite（二进制排序），报表里 "GLM-5.3-Flash" 与 "glm-5.3-flash" 是两个模型；
            //   MySQL 默认排序规则不区分大小写，直接 GROUP BY 会把两条并成一条。
            const dbRows = await q(`SELECT upstream_model, requests, prompt_tokens, completion_tokens,
        cached_tokens, total_tokens, credit, cost_cny, cost_cny_aihot
      FROM agent2api_usage_daily WHERE stat_date < ?`, [today]);
            const merged = new Map();
            for (const row of dbRows) {
                const key = String(row.upstream_model || '(unknown)');
                const item = merged.get(key) || {
                    model: key, requests: 0, totalTokens: 0, promptTokens: 0, cachedTokens: 0,
                    completionTokens: 0, credit: 0, costCny: 0, liveRequests: 0, liveTokens: 0
                };
                item.requests += Number(row.requests) || 0;
                item.totalTokens += Number(row.total_tokens) || 0;
                item.promptTokens += Number(row.prompt_tokens) || 0;
                item.cachedTokens += Number(row.cached_tokens) || 0;
                item.completionTokens += Number(row.completion_tokens) || 0;
                item.credit += Number(row.credit) || 0;
                // 成本用 AIHOT 官方价（入账冻结），与明细/汇总同一把尺
                item.costCny += Number(row.cost_cny_aihot) || 0;
                merged.set(key, item);
            }
            if (live && liveModelRows) {
                // 活水段按模型补：成本已在上面的「渠道 × 模型」分组里按 AIHOT 算好，这里按模型求和
                for (const row of liveModelRows) {
                    const key = String(row.upstream_model || '(unknown)');
                    const item = merged.get(key) || {
                        model: key, requests: 0, totalTokens: 0, promptTokens: 0, cachedTokens: 0,
                        completionTokens: 0, credit: 0, costCny: 0, liveRequests: 0, liveTokens: 0
                    };
                    const tokens = Number(row.totalTokens) || 0;
                    item.requests += Number(row.requests) || 0;
                    item.totalTokens += tokens;
                    item.promptTokens += Number(row.promptTokens) || 0;
                    item.cachedTokens += Number(row.cachedTokens) || 0;
                    item.completionTokens += Number(row.completionTokens) || 0;
                    item.credit += Number(row.credit) || 0;
                    item.costCny += Number(row.costCny) || 0;
                    item.liveRequests += Number(row.requests) || 0;
                    item.liveTokens += tokens;
                    merged.set(key, item);
                    modelsLive.rows += Number(row.requests) || 0;
                }
            }
            // 模型分布：先按归类行合并（同一家族各变体并成一行），再过滤截断取前 8 ——
            // 顺序必须是「合并 → 过滤 → 截断」，否则同一家族会被零散变体行挤出榜。
            const aliases = config.routing?.modelAliases && typeof config.routing.modelAliases === 'object'
                ? config.routing.modelAliases
                : {};
            const topOf = (source) => [...source.values()]
                .filter((item) => item.totalTokens > 0)
                .sort((left, right) => right.totalTokens - left.totalTokens)
                .slice(0, 8)
                .map((item) => ({
                    ...item,
                    // 没算出成本 → 给 null 不写 0（纯活水或未定价的模型成本确实是 0/空，别编数）
                    costCny: Number(item.costCny) > 0 ? Number(item.costCny) : null,
                    cacheHitPct: Number(item.promptTokens) > 0
                        ? Number(((Number(item.cachedTokens) / Number(item.promptTokens)) * 100).toFixed(1))
                        : null
                }));
            models = topOf(foldByGroup(merged, aliases));
        } catch (error) {
            // 模型分布读不到就空，页面整段不渲染（不画空壳）—— 但错误要记下来
            modelsError = error?.message || String(error);
            logLine('ledger', `模型分布读数失败：${modelsError}`);
        }
        // 元信息：起用日 = 账本最早记账日 与 网关库最早台账日取早者；有账天数照 hubUsageSync 口径 + 今天
        let firstDay = null;
        let days = 0;
        let lastSyncAt = null;
        let lastError = null;
        try {
            // 起用日：月行的 stat_date 是当月 1 号，直接取会把起用日提前到月初，
            // 所以月行这一段改用该月最早一次调用的 first_at。
            const dayRow = (await q(`SELECT
        (SELECT MIN(DATE_FORMAT(stat_date, '%Y-%m-%d')) FROM agent2api_usage_daily WHERE period = 'day') AS dmin,
        (SELECT DATE_FORMAT(MIN(first_at), '%Y-%m-%d') FROM agent2api_usage_daily WHERE period = 'month') AS mmin,
        (SELECT COUNT(DISTINCT stat_date) FROM agent2api_usage_daily WHERE period = 'day') AS ddays,
        (SELECT COUNT(DISTINCT stat_date) FROM agent2api_usage_daily WHERE period = 'day' AND stat_date = ?) AS todayIn,
        (SELECT COALESCE(SUM(t.d), 0) FROM (
           SELECT MAX(stat_days) AS d
             FROM agent2api_usage_daily WHERE period = 'month' GROUP BY DATE_FORMAT(stat_date, '%Y-%m')
         ) t) AS mdays`, [today]))[0] || {};
            let gatewayMin = null;
            try {
                gatewayMin = gateway.withDb((db) => db.prepare(`SELECT date(MIN(ts)/1000,'unixepoch','localtime') d FROM requests`).get())?.d || null;
            } catch {
                // 网关库读不到就只用账本自己的
            }
            const candidates = [dayRow.dmin, dayRow.mmin, gatewayMin].filter(Boolean).map(String);
            firstDay = candidates.length ? candidates.sort()[0] : null;
            // 有账天数 = day 行的 distinct 日期数 + 已折叠月各自的有账天数 + 今天（有调用且还没进账本时才 +1）。
            // 月行按维度存，stat_days 是维度内天数；跨维度 SUM 会把 10 天算成几百天，
            // 所以先按「月」取 MAX 再求各月之和。注意不能写成 COUNT(*) 数月份：
            // 那样一个有过 20 天调用的月份只算 1 天，「用了 N 天」会在第一次月折叠后大幅少算。
            const todayHasCalls = Boolean(live && Number(live.requests) > 0);
            days = (Number(dayRow.ddays) || 0) + (Number(dayRow.mdays) || 0)
                + (todayHasCalls && !Number(dayRow.todayIn) ? 1 : 0);
            const stateRow = (await q(`SELECT v FROM agent2api_state WHERE k = ?`, ['ledger_last_sync']))[0];
            if (stateRow?.v) {
                const doc = JSON.parse(stateRow.v);
                lastSyncAt = doc?.at || null;
                lastError = doc?.ok === false ? String(doc?.error || '') : null;
            }
        } catch {
            // 元信息读不到不影响主读数
        }
        const add = (left, right) => (Number(left) || 0) + (Number(right) || 0);
        const allTime = {
            requests: add(hist.requests, live?.requests),
            okc: add(hist.okc, live?.okc),
            costMissing: add(hist.costMissing, live?.costMissing),
            promptTokens: add(hist.promptTokens, live?.promptTokens),
            completionTokens: add(hist.completionTokens, live?.completionTokens),
            cachedTokens: add(hist.cachedTokens, live?.cachedTokens),
            totalTokens: add(hist.totalTokens, live?.totalTokens),
            credit: add(hist.credit, live?.credit),
            costUsd: add(hist.costUsd, live?.costUsd),
            // 成本 = AIHOT 官方价（历史入账冻结 + 今天按模型现算）；网关那把美元尺只作对照
            costCny: add(hist.costCnyAihot, liveAihot),
            unpriced: add(hist.unpriced, liveUnpriced),
            speedTokS: sumSpeed(add(hist.genMsSum, live?.genMsSum), add(hist.genCompletion, live?.genCompletion))
        };
        const todayStat = live ? {
            requests: Number(live.requests) || 0,
            okc: Number(live.okc) || 0,
            promptTokens: Number(live.promptTokens) || 0,
            completionTokens: Number(live.completionTokens) || 0,
            cachedTokens: Number(live.cachedTokens) || 0,
            totalTokens: Number(live.totalTokens) || 0,
            credit: Number(live.credit) || 0,
            costUsd: Number(live.costUsd) || 0,
            costCny: liveAihot,
            unpriced: liveUnpriced,
            speedTokS: sumSpeed(live.genMsSum, live.genCompletion),
            liveError: liveError || null
        } : null;
        return {
            ok: true,
            at: fmtDateTime(new Date()),
            rate,
            today: todayStat,
            allTime,
            // 每渠道累计调用（只给页面排先后；null = 这次没读到，页面退回按今日调用排）
            providers,
            providersError,
            models,
            modelsError,
            modelsLive,
            ledger: { firstDay, days, lastSyncAt, lastError }
        };
    }

    /**
     * 汇总视图数据源（两源合并）：账本（month 行 = 往月每月；day 行 = 当月逐日）
     * + 网关库今天现算（活水覆盖今天行）。
     * 「当月逐日、往月每月」口径：往月每月一行（往月里已折成月行的直接用月行，
     * 还没折的上月用它的日行现合成一行），当月逐日一行。
     */
    async function readMonthlyMerged() {
        await ensureLedgerTable();
        const rate = usdCnyRate(config);
        const today = fmtDate(new Date());
        const monthStart = `${today.slice(0, 7)}-01`;
        // 上月 1 号：月折叠的切点（foldMonthly 折的是「上月 1 号之前」的日行），
        // 所以上月的日行还在表里、还没有对应的月行 —— 汇总视图要自己把它合成一行，
        // 否则上月在「当月逐日 + 往月每月」里整段消失（既不是日行、也没有月行）。
        const now = new Date();
        const lastMonthStart = fmtDate(new Date(now.getFullYear(), now.getMonth() - 1, 1));
        const lastMonthKey = lastMonthStart.slice(0, 7);
        // 往月每月：month 行跨维度（渠道 × 模型）聚到月
        // days 用 MAX：月行按维度存，该月有账天数各维度一致（同月都跑过的维度值相同），
        // 跨维度 SUM 会把「10 天」算成几百天（2026-12-06 修）。
        const monthRows = await q(`SELECT DATE_FORMAT(stat_date, '%Y-%m') m,
      SUM(requests) requests, SUM(ok_count) okc, SUM(total_tokens) tokens,
      SUM(cost_usd) costUsd, SUM(cost_cny) costCny, SUM(cost_cny_aihot) costCnyAihot,
      SUM(unpriced_count) unpriced, SUM(credit) credit,
      SUM(gen_ms_sum) genMsSum, SUM(gen_completion) genCompletion,
      MIN(first_at) firstAt, MAX(last_at) lastAt,
      MAX(stat_days) days
    FROM agent2api_usage_daily WHERE period = 'month' GROUP BY m ORDER BY m`);
        // 日行：上月 1 号起（当月逐日 + 上月合成月行要用）；今天那行是同步快照，稍后被活水覆盖
        const dayRows = await q(`SELECT stat_date d,
      SUM(requests) requests, SUM(ok_count) okc, SUM(total_tokens) tokens,
      SUM(cost_usd) costUsd, SUM(cost_cny) costCny, SUM(cost_cny_aihot) costCnyAihot,
      SUM(unpriced_count) unpriced, SUM(credit) credit,
      SUM(gen_ms_sum) genMsSum, SUM(gen_completion) genCompletion,
      MIN(first_at) firstAt, MAX(last_at) lastAt
    FROM agent2api_usage_daily WHERE period = 'day' AND stat_date >= ? GROUP BY stat_date ORDER BY stat_date`, [lastMonthStart]);
        // 活水：今天网关库现算（准实时）；读不到就沿用账本今天快照，并带原因
        let liveError = null;
        let liveRow = null;
        // 今天这一行的 AIHOT 官方价（2026-12-11）：按上游模型分组现算，
        // 不能拿「跨模型 token 合计」乘单价（每个模型价不同）。算不出时留 null。
        let liveAihot = null;
        let liveUnpriced = 0;
        try {
            const dayStart = dayStartMs(new Date());
            liveRow = gateway.withDb((db) => db.prepare(`SELECT COUNT(*) requests,
        SUM(CASE WHEN ${OK_COND} THEN 1 ELSE 0 END) okc, SUM(total_tokens) tokens,
        SUM(cost_usd) costUsd, SUM(credit) credit,
        ${GEN_MS_SQL} genMsSum, ${GEN_COMP_SQL} genCompletion
      FROM requests WHERE ts >= ? AND ts < ? AND ${PROD_COND}`).get(
                dayStart, dayStart + 24 * 60 * 60 * 1000));
            // 成本单独兜底：模型分组读数失败只影响成本列（留 null），不把整段活水判成读不到
            try {
                const modelRows = gateway.withDb((db) => db.prepare(`SELECT COALESCE(upstream_model, '') upstream_model,
        COALESCE(provider, '') provider,
        COUNT(*) requests, SUM(prompt_tokens) promptTokens, SUM(completion_tokens) completionTokens,
        SUM(cache_read_tokens) cachedTokens,
        SUM(CASE WHEN ${PEAK_COND} THEN prompt_tokens ELSE 0 END) promptPeak,
        SUM(CASE WHEN ${PEAK_COND} THEN completion_tokens ELSE 0 END) completionPeak,
        SUM(CASE WHEN ${PEAK_COND} THEN cache_read_tokens ELSE 0 END) cachePeak
      FROM requests WHERE ts >= ? AND ts < ? AND ${PROD_COND}
      GROUP BY upstream_model, provider`).all(dayStart, dayStart + 24 * 60 * 60 * 1000));
                liveAihot = 0;
                for (const item of modelRows || []) {
                    // DeepSeek 按峰/谷两组 token 分别算（峰价、谷价）；其余模型两组按同一基准价
                    const promptTokens = Number(item.promptTokens) || 0;
                    const completionTokens = Number(item.completionTokens) || 0;
                    const cachedTokens = Number(item.cachedTokens) || 0;
                    const promptPeak = Number(item.promptPeak) || 0;
                    const completionPeak = Number(item.completionPeak) || 0;
                    const cachePeak = Number(item.cachePeak) || 0;
                    const cost = await aihot.costOfSplit(
                        String(item.upstream_model || ''),
                        { prompt_tokens: promptPeak, completion_tokens: completionPeak, cached_tokens: cachePeak },
                        {
                            prompt_tokens: Math.max(0, promptTokens - promptPeak),
                            completion_tokens: Math.max(0, completionTokens - completionPeak),
                            cached_tokens: Math.max(0, cachedTokens - cachePeak)
                        },
                        String(item.provider || '')
                    );
                    if (cost) {
                        liveAihot += cost.cny;
                    } else {
                        liveUnpriced += Number(item.requests) || 0;
                    }
                }
                liveAihot = Math.round(liveAihot * 1e6) / 1e6;
            } catch {
                liveAihot = null;
                liveUnpriced = 0;
            }
        } catch (error) {
            liveError = error?.message || String(error);
        }
        const monthOut = monthRows.map((row) => ({
            kind: 'month',
            label: String(row.m || ''),
            month: String(row.m || ''),
            requests: Number(row.requests) || 0,
            okc: Number(row.okc) || 0,
            tokens: Number(row.tokens) || 0,
            costUsd: Number(row.costUsd) || 0,
            // 成本列 = AIHOT 官方价（入账时已冻结）；网关自己那把美元尺留在 costUsd，
            // 需要时可由 costCnyGateway 取（当前页面不展示，保留字段避免以后再加一次查询）
            costCny: Number(row.costCnyAihot) || 0,
            costCnyGateway: Number(row.costCny) || 0,
            unpriced: Number(row.unpriced) || 0,
            credit: Number(row.credit) || 0,
            speedTokS: sumSpeed(row.genMsSum, row.genCompletion),
            days: Number(row.days) || 0,
            firstD: row.firstAt ? fmtDate(row.firstAt) : null,
            lastD: row.lastAt ? fmtDate(row.lastAt) : null
        }));
        // 上月：还没折成月行（折叠切点是上月 1 号），这里用上月的日行现合成一行。
        // 已经有月行的月份不合成 —— 那样会与月行重复计一遍。
        const lastMonthHasRow = monthOut.some((row) => row.month === lastMonthKey);
        const dayOut = [];
        const lastMonthAcc = {
            requests: 0, okc: 0, tokens: 0, costUsd: 0, costCny: 0, costCnyGateway: 0, unpriced: 0, credit: 0,
            genMsSum: 0, genCompletion: 0, days: 0, firstD: null, lastD: null
        };
        for (const row of dayRows) {
            const date = fmtDate(row.d);
            if (date < monthStart) {
                // 上月之前的日行：只属于「上个月」，别的更早日子不会出现在这里（查询下限就是上月 1 号）；
                // 归属到上月那一行（已有月行时忽略，避免与月行重复计）。
                if (lastMonthHasRow) {
                    continue;
                }
                lastMonthAcc.requests += Number(row.requests) || 0;
                lastMonthAcc.okc += Number(row.okc) || 0;
                lastMonthAcc.tokens += Number(row.tokens) || 0;
                lastMonthAcc.costUsd += Number(row.costUsd) || 0;
                lastMonthAcc.costCny += Number(row.costCnyAihot) || 0;
                lastMonthAcc.costCnyGateway += Number(row.costCny) || 0;
                lastMonthAcc.unpriced += Number(row.unpriced) || 0;
                lastMonthAcc.credit += Number(row.credit) || 0;
                lastMonthAcc.genMsSum += Number(row.genMsSum) || 0;
                lastMonthAcc.genCompletion += Number(row.genCompletion) || 0;
                lastMonthAcc.days += 1;
                const first = row.firstAt ? fmtDate(row.firstAt) : null;
                const last = row.lastAt ? fmtDate(row.lastAt) : null;
                if (first && (!lastMonthAcc.firstD || first < lastMonthAcc.firstD)) {
                    lastMonthAcc.firstD = first;
                }
                if (last && (!lastMonthAcc.lastD || last > lastMonthAcc.lastD)) {
                    lastMonthAcc.lastD = last;
                }
                continue;
            }
            if (date === today) {
                // 今天的面板快照行：活水读到了（且有调用）就丢掉，由活水顶上，避免同一天算两遍；
                // 活水没读到 / 读到 0 时保留这一行 —— 否则「今天」会在汇总里整天消失
                // （网关库读不到、或网关清了当天台账但账本还记着那段调用）。
                if (liveRow && Number(liveRow.requests) > 0) {
                    continue;
                }
            }
            dayOut.push({
                kind: 'day',
                label: date,
                date,
                requests: Number(row.requests) || 0,
                okc: Number(row.okc) || 0,
                tokens: Number(row.tokens) || 0,
                costUsd: Number(row.costUsd) || 0,
                costCny: Number(row.costCnyAihot) || 0,
                costCnyGateway: Number(row.costCny) || 0,
                unpriced: Number(row.unpriced) || 0,
                credit: Number(row.credit) || 0,
                speedTokS: sumSpeed(row.genMsSum, row.genCompletion)
            });
        }
        if (!lastMonthHasRow && lastMonthAcc.days > 0) {
            monthOut.push({
                kind: 'month',
                label: lastMonthKey,
                month: lastMonthKey,
                requests: lastMonthAcc.requests,
                okc: lastMonthAcc.okc,
                tokens: lastMonthAcc.tokens,
                costUsd: lastMonthAcc.costUsd,
                costCny: lastMonthAcc.costCny,
                costCnyGateway: lastMonthAcc.costCnyGateway,
                unpriced: lastMonthAcc.unpriced,
                credit: lastMonthAcc.credit,
                speedTokS: sumSpeed(lastMonthAcc.genMsSum, lastMonthAcc.genCompletion),
                days: lastMonthAcc.days,
                firstD: lastMonthAcc.firstD,
                lastD: lastMonthAcc.lastD
            });
        }
        if (liveRow && Number(liveRow.requests) > 0) {
            dayOut.push({
                kind: 'day',
                label: today,
                date: today,
                requests: Number(liveRow.requests) || 0,
                okc: Number(liveRow.okc) || 0,
                tokens: Number(liveRow.tokens) || 0,
                costUsd: Number(liveRow.costUsd) || 0,
                // 今天成本 = 按上游模型分组现算的 AIHOT 官方价（见上面 liveAihot）；
                // 算不出留 null（页面标「未计价」），不拿 0 冒充
                costCny: liveAihot,
                costCnyGateway: toCny(Number(liveRow.costUsd) || 0, rate) ?? 0,
                unpriced: liveUnpriced,
                credit: Number(liveRow.credit) || 0,
                speedTokS: sumSpeed(liveRow.genMsSum, liveRow.genCompletion)
            });
        }
        monthOut.reverse();
        dayOut.reverse();
        return {
            ok: true,
            rate,
            rows: [...monthOut, ...dayOut],
            monthStart,
            lastDate: dayOut.length ? dayOut[0].date : (monthOut.length ? monthOut[0].label : null),
            liveError
        };
    }

    /**
     * 按「月份 × 渠道」读月度消耗账（统计页专用，只读）。
     *
     * 数据源与两层折叠账的切点严格对齐：
     * - 更早月份（上月 1 号之前）：读 period='month' 的月行（stat_date = 当月 1 号，永久保留）；
     * - 上月：读 period='day' 的日行（折叠切点是上月 1 号，上月还没折）；
     * - 本月：读 period='day' 的日行（1 号到昨天）+ 网关库今天活水（今天那行同步快照
     *   在活水读到数据时丢弃，避免同一天算两遍 —— 与「消耗小账」「月度汇总」同一口径）。
     *
     * 返回按渠道聚合，每个渠道带自己的模型明细（页面点行展开用）。
     * 整月账本行一次查询读出，分组聚合全在内存做（循环内不查库）。
     *
     * @param {string} month 目标月份 YYYY-MM（也收 YYYY-MM-DD；非法值回落当月）
     * @returns {object} { ok, month, source, liveError, aliasError, rate, totals, channels, months }
     */
    async function readMonthlyByChannel(month) {
        await ensureLedgerTable();
        const rate = usdCnyRate(config);
        const today = fmtDate(new Date());
        const currentMonth = today.slice(0, 7);
        // 参数规整：只认 YYYY-MM / YYYY-MM-DD，其余一律回落当月（页面下拉只会发合法值，这里防手改 URL）
        const raw = String(month ?? '').trim();
        let targetMonth = '';
        if (/^\d{4}-\d{2}$/.test(raw)) {
            targetMonth = raw;
        } else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
            targetMonth = raw.slice(0, 7);
        }
        // 月份范围校验：00 / 13 这类非法月份同样回落当月
        if (targetMonth) {
            const checkMonthNo = Number(targetMonth.slice(5, 7));
            if (checkMonthNo < 1 || checkMonthNo > 12) {
                targetMonth = '';
            }
        }
        if (!targetMonth) {
            targetMonth = currentMonth;
        }
        const monthStart = `${targetMonth}-01`;
        // 下月 1 号（月份 +1 的跨年处理不靠三方库，手算清楚）
        const yearNo = Number(targetMonth.slice(0, 4));
        const monthNo = Number(targetMonth.slice(5, 7));
        let nextYearNo = yearNo;
        let nextMonthNo = monthNo + 1;
        if (nextMonthNo > 12) {
            nextMonthNo = 1;
            nextYearNo += 1;
        }
        const nextMonthStart = `${nextYearNo}-${String(nextMonthNo).padStart(2, '0')}-01`;

        /** 数值兜底：NaN / 空 / 非数字一律 0（账本列本身 NOT NULL，这里是防驱动返回字符串） */
        function num(value) {
            const parsed = Number(value);
            if (Number.isFinite(parsed)) {
                return parsed;
            }
            return 0;
        }

        /** 空桶：渠道与模型两层共用的计数器 */
        function emptyBucket() {
            return {
                requests: 0, okc: 0, promptTokens: 0, completionTokens: 0,
                cachedTokens: 0, totalTokens: 0, credit: 0,
                costUsd: 0, costCny: 0, costCnyGateway: 0, unpriced: 0
            };
        }

        /** 把一行账累加到目标桶 */
        function addInto(target, values) {
            target.requests += values.requests;
            target.okc += values.okc;
            target.promptTokens += values.promptTokens;
            target.completionTokens += values.completionTokens;
            target.cachedTokens += values.cachedTokens;
            target.totalTokens += values.totalTokens;
            target.credit += values.credit;
            target.costUsd += values.costUsd;
            target.costCny += values.costCny;
            target.costCnyGateway += values.costCnyGateway;
            target.unpriced += values.unpriced;
        }

        // 月行优先：更早月份已折成月行；有月行就不再读日行（否则会与月行重复计）。
        const monthSql = `SELECT provider, upstream_model, requests, ok_count,
      prompt_tokens, completion_tokens, cached_tokens, total_tokens, credit,
      cost_usd, cost_cny, cost_cny_aihot, unpriced_count
    FROM agent2api_usage_daily WHERE period = 'month' AND stat_date = ?`;
        let ledgerRows = await q(monthSql, [monthStart]);
        let source = 'month';
        if (ledgerRows.length === 0) {
            source = 'day';
            const daySql = `SELECT stat_date, provider, upstream_model, requests, ok_count,
      prompt_tokens, completion_tokens, cached_tokens, total_tokens, credit,
      cost_usd, cost_cny, cost_cny_aihot, unpriced_count
    FROM agent2api_usage_daily WHERE period = 'day' AND stat_date >= ? AND stat_date < ?`;
            ledgerRows = await q(daySql, [monthStart, nextMonthStart]);
        }

        // 本月才读今天活水：账本今天的快照行最多滞后一个同步周期，统计页的「本月」要准实时。
        // 活水读不到就保留今天账本快照行（下面按 liveTotalRequests 判断），绝不把今天抠掉。
        let liveRows = null;
        let liveError = null;
        let liveTotalRequests = 0;
        if (targetMonth === currentMonth) {
            try {
                const dayStart = dayStartMs(new Date());
                liveRows = gateway.withDb((db) => db.prepare(`SELECT COALESCE(provider, '') provider,
          COALESCE(upstream_model, '') upstream_model,
          COUNT(*) requests,
          SUM(CASE WHEN ${OK_COND} THEN 1 ELSE 0 END) okc,
          SUM(prompt_tokens) promptTokens, SUM(completion_tokens) completionTokens,
          SUM(cache_read_tokens) cachedTokens, SUM(total_tokens) totalTokens,
          SUM(credit) credit, SUM(cost_usd) costUsd,
          SUM(CASE WHEN ${PEAK_COND} THEN prompt_tokens ELSE 0 END) promptPeak,
          SUM(CASE WHEN ${PEAK_COND} THEN completion_tokens ELSE 0 END) completionPeak,
          SUM(CASE WHEN ${PEAK_COND} THEN cache_read_tokens ELSE 0 END) cachePeak
        FROM requests WHERE ts >= ? AND ts < ? AND ${PROD_COND}
        GROUP BY provider, upstream_model`).all(dayStart, dayStart + 24 * 60 * 60 * 1000));
                for (const row of liveRows) {
                    row.upstream_model = wbVersionedModel(row.provider, row.upstream_model, today);
                    liveTotalRequests += num(row.requests);
                }
            } catch (error) {
                liveRows = null;
                liveTotalRequests = 0;
                liveError = error?.message || String(error);
            }
        }

        // 渠道 → { 汇总桶…, models: Map<上游模型, 桶> }
        const channelMap = new Map();
        function channelOf(provider) {
            const key = String(provider ?? '');
            let item = channelMap.get(key);
            if (!item) {
                item = { ...emptyBucket(), provider: key, models: new Map() };
                channelMap.set(key, item);
            }
            return item;
        }
        function modelOf(channel, model) {
            const key = String(model ?? '');
            let item = channel.models.get(key);
            if (!item) {
                item = { ...emptyBucket(), model: key };
                channel.models.set(key, item);
            }
            return item;
        }

        // 账本行（月行 / 日行）落桶。成本口径与消耗小账一致：
        // costCny = AIHOT 官方价（入账冻结，页面「折合官方价值」），
        // costCnyGateway = 网关自己按美元记的成本折人民币（页面「实际成本」）。
        for (const row of ledgerRows) {
            if (source === 'day' && liveTotalRequests > 0 && fmtDate(row.stat_date) === today) {
                // 今天那行是同步快照：活水读到了数据就由活水顶上，否则会重复计
                continue;
            }
            const provider = String(row.provider ?? '');
            const model = String(row.upstream_model ?? '');
            const values = {
                requests: num(row.requests),
                okc: num(row.ok_count),
                promptTokens: num(row.prompt_tokens),
                completionTokens: num(row.completion_tokens),
                cachedTokens: num(row.cached_tokens),
                totalTokens: num(row.total_tokens),
                credit: num(row.credit),
                costUsd: num(row.cost_usd),
                costCny: num(row.cost_cny_aihot),
                costCnyGateway: num(row.cost_cny),
                unpriced: num(row.unpriced_count)
            };
            const channel = channelOf(provider);
            addInto(channel, values);
            const modelBucket = modelOf(channel, model);
            addInto(modelBucket, values);
        }

        // 今天活水落桶（按渠道 × 上游模型）：成本按模型分组现算 AIHOT 官方价，算不出记 unpriced，不拿 0 冒充。
        if (liveRows !== null) {
            for (const row of liveRows) {
                const promptTokens = num(row.promptTokens);
                const completionTokens = num(row.completionTokens);
                const cachedTokens = num(row.cachedTokens);
                const promptPeak = num(row.promptPeak);
                const completionPeak = num(row.completionPeak);
                const cachePeak = num(row.cachePeak);
                let costCny = 0;
                let unpriced = 0;
                let cost = null;
                try {
                    cost = await aihot.costOfSplit(
                        String(row.upstream_model || ''),
                        { prompt_tokens: promptPeak, completion_tokens: completionPeak, cached_tokens: cachePeak },
                        {
                            prompt_tokens: Math.max(0, promptTokens - promptPeak),
                            completion_tokens: Math.max(0, completionTokens - completionPeak),
                            cached_tokens: Math.max(0, cachedTokens - cachePeak)
                        },
                        String(row.provider || '')
                    );
                } catch {
                    cost = null;
                }
                if (cost) {
                    costCny = cost.cny;
                } else {
                    unpriced = num(row.requests);
                }
                const gatewayCny = toCny(num(row.costUsd), rate);
                let gatewayCnyValue = 0;
                if (gatewayCny !== null && gatewayCny !== undefined) {
                    gatewayCnyValue = gatewayCny;
                }
                const values = {
                    requests: num(row.requests),
                    okc: num(row.okc),
                    promptTokens,
                    completionTokens,
                    cachedTokens,
                    totalTokens: num(row.totalTokens),
                    credit: num(row.credit),
                    costUsd: num(row.costUsd),
                    costCny,
                    costCnyGateway: gatewayCnyValue,
                    unpriced
                };
                const channel = channelOf(row.provider);
                addInto(channel, values);
                const modelBucket = modelOf(channel, row.upstream_model);
                addInto(modelBucket, values);
            }
        }

        // 历史渠道归并：同一家上游删了主条目、只剩插件条目后，账本历史仍挂在旧 id 上；
        // 统计页是长期报表，不归并会让同一家上游按月份断成两截（与消耗小账同一口径）。
        let aliasError = null;
        try {
            const liveProviders = gateway.withDb((db) => db.prepare(
                'SELECT DISTINCT provider FROM accounts'
            ).all().map((row) => String(row.provider ?? '')).filter(Boolean));
            const aliases = resolveProviderAliases(liveProviders, [...channelMap.keys()]);
            for (const pair of aliases) {
                const fromProvider = pair[0];
                const toProvider = pair[1];
                const sourceItem = channelMap.get(fromProvider);
                if (!sourceItem) {
                    continue;
                }
                const targetItem = channelOf(toProvider);
                addInto(targetItem, sourceItem);
                for (const [model, bucket] of sourceItem.models) {
                    addInto(modelOf(targetItem, model), bucket);
                }
                channelMap.delete(fromProvider);
            }
        } catch (error) {
            // 账号表读不到就不归并：宁可同一家显示两行，也不猜归属
            aliasError = error?.message || String(error);
        }

        // 合计（含没带 provider 的行：它们也是真实消耗，不能从总数里消失）
        const totals = emptyBucket();
        for (const item of channelMap.values()) {
            addInto(totals, item);
        }
        // 渠道列表：token 降序；空渠道（没带 provider 的行）排最后，页面标「未记录渠道」
        const channels = [...channelMap.values()].map((item) => {
            const models = [...item.models.values()].sort((left, right) => right.totalTokens - left.totalTokens)
                .map((bucket) => {
                    const out = { ...bucket };
                    if (totals.totalTokens > 0) {
                        out.share = Math.round((bucket.totalTokens / totals.totalTokens) * 1000) / 10;
                    } else {
                        out.share = 0;
                    }
                    return out;
                });
            const out = {
                provider: item.provider,
                requests: item.requests,
                okc: item.okc,
                promptTokens: item.promptTokens,
                completionTokens: item.completionTokens,
                cachedTokens: item.cachedTokens,
                totalTokens: item.totalTokens,
                credit: item.credit,
                costUsd: item.costUsd,
                costCny: item.costCny,
                costCnyGateway: item.costCnyGateway,
                unpriced: item.unpriced,
                models
            };
            if (totals.totalTokens > 0) {
                out.share = Math.round((item.totalTokens / totals.totalTokens) * 1000) / 10;
            } else {
                out.share = 0;
            }
            return out;
        }).sort((left, right) => {
            if (left.provider === '') {
                return 1;
            }
            if (right.provider === '') {
                return -1;
            }
            return right.totalTokens - left.totalTokens;
        });

        // 可供下拉选择的月份：账本里出现过的所有月份 + 当月（当月可能还没有任何调用）
        const monthList = await q(`SELECT DISTINCT DATE_FORMAT(stat_date, '%Y-%m') AS m
      FROM agent2api_usage_daily ORDER BY m DESC`);
        const months = [];
        for (const row of monthList) {
            const key = String(row.m ?? '');
            if (key) {
                months.push(key);
            }
        }
        if (!months.includes(currentMonth)) {
            months.unshift(currentMonth);
        }

        return {
            ok: true,
            month: targetMonth,
            monthStart,
            source,
            live: targetMonth === currentMonth,
            liveError,
            aliasError,
            rate,
            totals,
            channels,
            months,
            generatedAt: Date.now()
        };
    }

    /**
     * 模型归类：认得出的行用官方家族名展示，并记下合并了哪些原名（悬浮用）；
     * 认不出的维持原名 —— 与路由台「模型能力」页同一个 resolveModelGroup 口径。
     *
     * @param {Map<string, object>} merged 按原名聚合的行
     * @param {object} aliases 架构师模型归类（routing.modelAliases）
     */
    function foldByGroup(merged, aliases) {
        const folded = new Map();
        for (const [rawName, item] of merged) {
            const resolved = resolveModelGroup('', rawName, aliases);
            const matched = resolved.meta != null;
            const label = resolved.meta?.version ?? rawName;
            const key = matched ? String(label) : rawName;
            const target = folded.get(key);
            if (!target) {
                folded.set(key, { ...item, model: key, aliases: item.model === key ? [] : [rawName] });
            } else {
                target.requests += item.requests;
                target.totalTokens += item.totalTokens;
                target.promptTokens += item.promptTokens;
                target.cachedTokens += item.cachedTokens;
                target.completionTokens += item.completionTokens;
                target.credit += item.credit;
                target.costCny += item.costCny;
                target.liveRequests += item.liveRequests;
                target.liveTokens += item.liveTokens;
                if (target.model !== rawName && !target.aliases.includes(rawName)) {
                    target.aliases.push(rawName);
                }
            }
        }
        return folded;
    }

    return { ensureLedgerTable, syncNow, foldMonthly, foldMonthlyLocked, tryBeginFold, endFold, ledgerBrief, listArchivedProviders, readMonthlyMerged, readMonthlyByChannel, start, stop, status };
}