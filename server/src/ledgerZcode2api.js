import { createZcode2apiDb } from './zcode2apiDb.js';
import { logLine as defaultLogLine } from './config.js';

/**
 * zcode2api 消耗账本（独立一本，与 Agent2API 那本完全分开）。
 *
 * 为什么单独一本：Agent2API 的账读网关 `requests`（有成本、有测试行、有在途行）；
 * zcode2api 的用量在它自己的 `usage_log`（没有计价、状态是它自己的词）。两套口径不同，
 * 混在一张表里迟早互相污染，所以各写各的表：
 *   zcode2api_usage_daily  折叠账（period=day / month 两层，永久保留）
 *   zcode2api_usage_row    明细（留 3 天，页面「请求明细」用）
 *
 * 口径红线：
 *   ① 只读 zcode2api 自己的库（readOnly），写只写 daily_panel 库的这两张表 + agent2api_state 的 z2a 键；
 *   ② 没有计价：成本相关字段一律不出（不是 0，是「这家没计价」）；
 *   ③ 成功 = usage_log.status = 'success'；'incomplete'（输出到上限被截断）按未成功记，与它自己的状态一致；
 *   ④ 历史日行「只增不减」：源库被清过的那天比账本小 → 保留旧行不动；
 *   ⑤ 查不到写 null / 0 之外的「未知」标记，页面自己显示「—」。
 *
 * 调度：每 10 分钟同步一轮（它用量小，没必要每小时）；开机先跑一轮。
 */

/** zcode2api 只有一个渠道，账本里的 provider 固定写它 */
const PROVIDER_ID = 'zcode';

/** 同步间隔：10 分钟 */
const SYNC_INTERVAL_MS = 10 * 60 * 1000;

/** 明细保留天数：超过就删（日聚合已经落账，明细不需要再折） */
const ROW_KEEP_DAYS = 3;

/**
 * 明细搬运水位的状态键（agent2api_state）：值 {rowId, at}，只涨不降。
 * 不能只认明细表里的 MAX(row_id)：保留期清理会把表清空，MAX 退回 0，
 * 下一轮又会从 usage_log 最老的行重新搬（详见 syncNow 里的说明）。
 */
const ROW_WATERMARK_KEY = 'ledger_zcode2api_watermark';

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

/** 时间值（Date / 字符串）→ 毫秒；无效返回 0（比较首末时刻用，不能比字符串） */
function timeOf(value) {
    if (!value) {
        return 0;
    }
    const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isFinite(ms) ? ms : 0;
}

/**
 * 创建 zcode2api 账本。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（读 routing.access.zcode2api.dbFile）
 * @param {object} options.pool MySQL 连接池（daily_panel）
 * @param {Function} [options.logLine] 日志函数
 * @returns {object} 账本实例
 */
export function createLedgerZcode2api({ config, pool, logLine = defaultLogLine }) {
    const source = createZcode2apiDb({ config, logLine });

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

    let tableReady = false;
    let syncing = false;
    let timer = null;
    /** 同步状态（内存）：页面「定时任务」与状态接口读它 */
    let lastSync = { at: 0, ok: null, error: '', trigger: '' };

    /** 建表兜底（幂等） */
    async function ensureTables() {
        if (tableReady) {
            return;
        }
        await x(`CREATE TABLE IF NOT EXISTS zcode2api_usage_daily (
  period            VARCHAR(6) NOT NULL DEFAULT 'day' COMMENT 'day=按日;month=按月(stat_date=当月1号)',
  stat_date         DATE NOT NULL COMMENT '本地日(day)/当月1号(month)',
  provider          VARCHAR(64) NOT NULL DEFAULT 'zcode' COMMENT '渠道(zcode2api 只有一个渠道)',
  upstream_model    VARCHAR(160) NOT NULL DEFAULT '' COMMENT '上游模型(usage_log.model)',
  requests          INT NOT NULL DEFAULT 0 COMMENT '请求数(含未成功)',
  ok_count          INT NOT NULL DEFAULT 0 COMMENT '成功(status=success)',
  prompt_tokens     BIGINT NOT NULL DEFAULT 0,
  completion_tokens BIGINT NOT NULL DEFAULT 0,
  cached_tokens     BIGINT NOT NULL DEFAULT 0,
  total_tokens      BIGINT NOT NULL DEFAULT 0,
  gen_ms_sum        BIGINT NOT NULL DEFAULT 0 COMMENT '生成耗时合计(整次-首字,两读数齐全且有输出的行)',
  gen_completion    BIGINT NOT NULL DEFAULT 0 COMMENT '与 gen_ms_sum 配套的输出 token 合计',
  first_at          DATETIME DEFAULT NULL,
  last_at           DATETIME DEFAULT NULL,
  stat_days         INT NOT NULL DEFAULT 1 COMMENT '有账天数(day 恒 1;month=该月见过调用的天数)',
  updated_at        DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (period, stat_date, provider, upstream_model),
  KEY idx_z2a_ledger_date (period, stat_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='zcode2api 消耗账本(读它自己的 usage_log 折叠;与 Agent2API 账本分开)'`);
        await x(`CREATE TABLE IF NOT EXISTS zcode2api_usage_row (
  row_id            BIGINT NOT NULL COMMENT 'usage_log.id',
  ts                BIGINT NOT NULL COMMENT '毫秒时间戳',
  stat_date         DATE NOT NULL,
  provider          VARCHAR(64) NOT NULL DEFAULT 'zcode',
  account           VARCHAR(96) NOT NULL DEFAULT '' COMMENT 'usage_log.account_id',
  upstream_model    VARCHAR(160) NOT NULL DEFAULT '',
  status            INT NOT NULL DEFAULT 0 COMMENT '成功记 200,其余记 0(它自己的状态词不是 HTTP 码)',
  ok                TINYINT NOT NULL DEFAULT 0,
  prompt_tokens     BIGINT NOT NULL DEFAULT 0,
  completion_tokens BIGINT NOT NULL DEFAULT 0,
  cached_tokens     BIGINT NOT NULL DEFAULT 0,
  total_tokens      BIGINT NOT NULL DEFAULT 0,
  first_response_ms INT DEFAULT NULL,
  duration_ms       INT DEFAULT NULL,
  error             VARCHAR(255) NOT NULL DEFAULT '',
  PRIMARY KEY (row_id),
  KEY idx_z2a_row_date (stat_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='zcode2api 请求明细(留 3 天)'`);
        tableReady = true;
    }

    /** 读状态键 */
    async function getState(key) {
        const rows = await q('SELECT v FROM agent2api_state WHERE k = ?', [key]);
        if (!rows[0]?.v) {
            return null;
        }
        try {
            return JSON.parse(rows[0].v);
        } catch {
            return null;
        }
    }

    /** 写状态键 */
    async function setState(key, value) {
        await x('INSERT INTO agent2api_state (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [key, JSON.stringify(value)]);
    }

    /**
     * 同步一轮：日聚合折叠（只增不减）+ 明细增量搬运 + 删过期明细。
     *
     * @param {string} [trigger] 触发来源（日志用）
     * @returns {Promise<object>} 本轮结果
     */
    async function syncNow(trigger = 'manual') {
        if (syncing) {
            return { ok: true, skipped: true };
        }
        syncing = true;
        try {
            await ensureTables();
            const now = new Date();
            const since = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
            const daily = source.usageDaily({ sinceTs: since });
            const oldRows = await q(`SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') stat_date, upstream_model, requests, total_tokens
                FROM zcode2api_usage_daily WHERE period = 'day'`);
            const oldMap = new Map();
            for (const row of oldRows) {
                oldMap.set(`${String(row.stat_date)}|${String(row.upstream_model || '')}`, {
                    requests: Number(row.requests) || 0,
                    totalTokens: Number(row.total_tokens) || 0
                });
            }
            let upserted = 0;
            let kept = 0;
            for (const row of daily) {
                if (!row.date) {
                    continue;
                }
                const old = oldMap.get(`${row.date}|${row.model}`);
                // 源库被清过的那天比账本小：保留旧行不动（账本只增不减）。
                // 两个量纲必须用「或」：任一项比账本小就不覆盖 —— 原来写的是「与」，
                // 请求数降了但 token 涨了就会照写，那一天在账本里的请求数会缩小。
                if (old && (row.requests < old.requests || row.totalTokens < old.totalTokens)) {
                    kept += 1;
                    continue;
                }
                await x(`INSERT INTO zcode2api_usage_daily
                    (period, stat_date, provider, upstream_model, requests, ok_count, prompt_tokens, completion_tokens,
                     cached_tokens, total_tokens, gen_ms_sum, gen_completion, first_at, last_at, stat_days)
                    VALUES ('day', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
                    ON DUPLICATE KEY UPDATE
                        requests = VALUES(requests), ok_count = VALUES(ok_count),
                        prompt_tokens = VALUES(prompt_tokens), completion_tokens = VALUES(completion_tokens),
                        cached_tokens = VALUES(cached_tokens), total_tokens = VALUES(total_tokens),
                        gen_ms_sum = VALUES(gen_ms_sum), gen_completion = VALUES(gen_completion),
                        first_at = VALUES(first_at), last_at = VALUES(last_at)`,
                [row.date, PROVIDER_ID, row.model, row.requests, row.okCount, row.promptTokens, row.completionTokens,
                    row.cachedTokens, row.totalTokens, row.genMsSum, row.genCompletion,
                    row.firstTs > 0 ? fmtDateTime(new Date(row.firstTs)) : null,
                    row.lastTs > 0 ? fmtDateTime(new Date(row.lastTs)) : null]);
                upserted += 1;
            }

            // 明细增量：按 row_id 水位搬。水位落 agent2api_state（只涨不降）：
            // 明细表里超过保留期的行会被删掉，表被清空后 MAX(row_id) 会退回 0 —— 只认表内 MAX 的话，
            // 下一轮会从 usage_log 最老的行重新搬，搬进来又被当轮清理删掉，水位永远停在 0，
            // 新明细再也进不来（requestArchive 的明细水位踩过同一个坑，靠「水位只涨不降」挡住）。
            // 表内 MAX 仍取一次：库从备份恢复 / 状态键丢了时，表里可能有比状态键更新的行。
            const storedWatermark = Number((await getState(ROW_WATERMARK_KEY))?.rowId) || 0;
            const watermarkRow = await q('SELECT COALESCE(MAX(row_id), 0) AS m FROM zcode2api_usage_row');
            let watermark = Math.max(storedWatermark, Number(watermarkRow[0]?.m) || 0);
            let fresh = source.usageRows({ afterId: watermark, limit: 1000 });
            // 源库重建（zcode2api 自己的库被重建 / 从备份恢复）后 usage_log.id 从 1 重来，
            // 水位停在旧高位就永远等不到新行 —— 明细归档静默停摆。判据与 requestArchive 同款：
            // 本轮没搬到任何行 + 源库最大 id 反而小于水位 → 水位归零重导（row_id 同号幂等覆盖，不会双计）。
            if (fresh.length === 0 && watermark > 0) {
                let sourceMax = 0;
                try {
                    sourceMax = source.maxUsageId();
                } catch {
                    // 检测失败不打断同步（下一轮再判），按原水位继续
                }
                if (sourceMax > 0 && sourceMax < watermark) {
                    logLine('zcode2api', `usage_log id 回退（水位 ${watermark} > 源库最大 ${sourceMax}），疑似源库重建，水位归零重导`);
                    watermark = 0;
                    fresh = source.usageRows({ afterId: 0, limit: 1000 });
                }
            }
            let archived = 0;
            let lastRowId = watermark;
            for (const row of fresh) {
                const ok = row.status === 'success' ? 1 : 0;
                await x(`INSERT INTO zcode2api_usage_row
                    (row_id, ts, stat_date, provider, account, upstream_model, status, ok, prompt_tokens,
                     completion_tokens, cached_tokens, total_tokens, first_response_ms, duration_ms, error)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON DUPLICATE KEY UPDATE ts = VALUES(ts)`,
                [row.id, row.ts, fmtDate(new Date(row.ts)), PROVIDER_ID, row.accountId, row.model, ok ? 200 : 0, ok,
                    row.promptTokens, row.completionTokens, row.cachedTokens, row.totalTokens,
                    row.ttftMs, row.totalMs, String(row.errorMessage || row.errorCode || '').slice(0, 255)]);
                lastRowId = Math.max(lastRowId, Number(row.id) || 0);
                archived += 1;
            }
            if (fresh.length > 0) {
                // 本轮回写水位：下次从这批最后一行的 id 继续（不取表内 MAX，理由见上）
                await setState(ROW_WATERMARK_KEY, { rowId: lastRowId, at: fmtDateTime(now) });
            }

            // 过期明细直接删：日聚合已经落账，不需要再折
            const keepFrom = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ROW_KEEP_DAYS + 1);
            await x('DELETE FROM zcode2api_usage_row WHERE stat_date < ?', [fmtDate(keepFrom)]);

            lastSync = { at: Date.now(), ok: true, error: '', trigger };
            await setState('ledger_zcode2api_last_sync', { at: fmtDateTime(now), ok: true, trigger });
            return { ok: true, upserted, kept, archived };
        } catch (error) {
            const message = error?.message || String(error);
            lastSync = { at: Date.now(), ok: false, error: message, trigger };
            logLine('zcode2api', `账本同步失败（${trigger}）：${message}`);
            return { ok: false, error: message };
        } finally {
            syncing = false;
        }
    }

    /** 月折叠：两个月前的日行折成月行并删日行（与 Agent2API 账本同口径） */
    async function foldMonthly() {
        await ensureTables();
        const now = new Date();
        const cutoff = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const cutoffDate = fmtDate(cutoff);
        const dayRows = await q(`SELECT DATE_FORMAT(stat_date, '%Y-%m') m, DATE_FORMAT(stat_date, '%Y-%m-%d') d,
                upstream_model, SUM(requests) requests, SUM(ok_count) okc,
                SUM(prompt_tokens) promptTokens, SUM(completion_tokens) completionTokens,
                SUM(cached_tokens) cachedTokens, SUM(total_tokens) totalTokens,
                SUM(gen_ms_sum) genMsSum, SUM(gen_completion) genCompletion,
                MIN(first_at) firstAt, MAX(last_at) lastAt
            FROM zcode2api_usage_daily
            WHERE period = 'day' AND stat_date < ?
            GROUP BY m, d, upstream_model`, [cutoffDate]);
        if (dayRows.length === 0) {
            return { folded: 0 };
        }
        const byMonth = new Map();
        for (const row of dayRows) {
            const month = String(row.m);
            const bucket = byMonth.get(month) ?? { month, days: new Set(), models: new Map() };
            bucket.days.add(String(row.d));
            const model = String(row.upstream_model || '');
            const item = bucket.models.get(model) ?? {
                requests: 0, okc: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0,
                totalTokens: 0, genMsSum: 0, genCompletion: 0, firstAt: null, lastAt: null
            };
            item.requests += Number(row.requests) || 0;
            item.okc += Number(row.okc) || 0;
            item.promptTokens += Number(row.promptTokens) || 0;
            item.completionTokens += Number(row.completionTokens) || 0;
            item.cachedTokens += Number(row.cachedTokens) || 0;
            item.totalTokens += Number(row.totalTokens) || 0;
            item.genMsSum += Number(row.genMsSum) || 0;
            item.genCompletion += Number(row.genCompletion) || 0;
            // first_at / last_at 用时刻比大小，不能比字符串：
            // 驱动回来的是 Date 对象，String(date) 是「Wed Dec 03 2026 …」这种英文月份串，
            // 按字典序比会把「Dec」当成比「Nov」小，月的首末时刻会挑错。
            const firstMs = timeOf(row.firstAt);
            const lastMs = timeOf(row.lastAt);
            if (firstMs > 0 && (!timeOf(item.firstAt) || firstMs < timeOf(item.firstAt))) {
                item.firstAt = row.firstAt;
            }
            if (lastMs > 0 && (!timeOf(item.lastAt) || lastMs > timeOf(item.lastAt))) {
                item.lastAt = row.lastAt;
            }
            bucket.models.set(model, item);
        }
        let folded = 0;
        for (const bucket of byMonth.values()) {
            for (const [model, item] of bucket.models) {
                await x(`INSERT INTO zcode2api_usage_daily
                    (period, stat_date, provider, upstream_model, requests, ok_count, prompt_tokens, completion_tokens,
                     cached_tokens, total_tokens, gen_ms_sum, gen_completion, first_at, last_at, stat_days)
                    VALUES ('month', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON DUPLICATE KEY UPDATE
                        requests = VALUES(requests), ok_count = VALUES(ok_count),
                        prompt_tokens = VALUES(prompt_tokens), completion_tokens = VALUES(completion_tokens),
                        cached_tokens = VALUES(cached_tokens), total_tokens = VALUES(total_tokens),
                        gen_ms_sum = VALUES(gen_ms_sum), gen_completion = VALUES(gen_completion),
                        first_at = VALUES(first_at), last_at = VALUES(last_at), stat_days = VALUES(stat_days)`,
                [`${bucket.month}-01`, PROVIDER_ID, model, item.requests, item.okc, item.promptTokens,
                    item.completionTokens, item.cachedTokens, item.totalTokens, item.genMsSum, item.genCompletion,
                    item.firstAt, item.lastAt, bucket.days.size]);
                folded += 1;
            }
        }
        await x("DELETE FROM zcode2api_usage_daily WHERE period = 'day' AND stat_date < ?", [cutoffDate]);
        return { folded };
    }

    /**
     * 小账读数：今日 / 累计 / 模型分布 / 每渠道累计 / 每账号累计。
     * 这家没有计价，所以不出任何成本字段。
     *
     * @returns {Promise<object>} 读数
     */
    async function brief() {
        await ensureTables();
        const today = fmtDate(new Date());
        const sumCols = `COALESCE(SUM(requests),0) requests, COALESCE(SUM(ok_count),0) okc,
            COALESCE(SUM(prompt_tokens),0) promptTokens, COALESCE(SUM(completion_tokens),0) completionTokens,
            COALESCE(SUM(cached_tokens),0) cachedTokens, COALESCE(SUM(total_tokens),0) totalTokens,
            COALESCE(SUM(gen_ms_sum),0) genMsSum, COALESCE(SUM(gen_completion),0) genCompletion`;
        const todayRow = (await q(`SELECT ${sumCols} FROM zcode2api_usage_daily WHERE period = 'day' AND stat_date = ?`, [today]))[0] ?? {};
        const allRow = (await q(`SELECT ${sumCols} FROM zcode2api_usage_daily`))[0] ?? {};
        const models = await q(`SELECT upstream_model model, ${sumCols}
            FROM zcode2api_usage_daily GROUP BY upstream_model ORDER BY totalTokens DESC`);
        const accounts = await q(`SELECT account, COUNT(*) requests, SUM(ok) okc,
                COALESCE(SUM(prompt_tokens),0) promptTokens, COALESCE(SUM(completion_tokens),0) completionTokens,
                COALESCE(SUM(cached_tokens),0) cachedTokens, COALESCE(SUM(total_tokens),0) totalTokens
            FROM zcode2api_usage_row GROUP BY account ORDER BY totalTokens DESC`);
        const providers = await q(`SELECT provider, ${sumCols} FROM zcode2api_usage_daily GROUP BY provider`);
        // 起用日 / 有账天数要覆盖「已折叠的月」，不能只看 day 行：
        // 月折叠会把两个月前的 day 行删掉，那时 MIN(stat_date)、COUNT(DISTINCT stat_date)
        // 都会往回收（起用日跳到本月、天数归零），页面「起用 X · N 天」就失真。
        // 起用日取 MIN(first_at)（月行的 first_at 是该月最早一次调用），
        // 天数 = day 行 distinct 日期数 + 各月 stat_days 之和（月行按维度存，先按月取 MAX 再求和）。
        const range = (await q(`SELECT
                DATE_FORMAT(MIN(first_at), '%Y-%m-%d') dmin,
                (SELECT COUNT(DISTINCT stat_date) FROM zcode2api_usage_daily WHERE period = 'day') dayCount,
                (SELECT COALESCE(SUM(t.d), 0) FROM (
                    SELECT MAX(stat_days) AS d FROM zcode2api_usage_daily
                     WHERE period = 'month' GROUP BY DATE_FORMAT(stat_date, '%Y-%m')
                 ) t) monthDays
            FROM zcode2api_usage_daily`))[0] ?? {};
        const shape = (row) => ({
            requests: Number(row?.requests) || 0,
            ok: Number(row?.okc) || 0,
            fail: Math.max(0, (Number(row?.requests) || 0) - (Number(row?.okc) || 0)),
            promptTokens: Number(row?.promptTokens) || 0,
            completionTokens: Number(row?.completionTokens) || 0,
            cachedTokens: Number(row?.cachedTokens) || 0,
            totalTokens: Number(row?.totalTokens) || 0,
            /** 输出速度（token/秒）= 输出 token 合计 ÷ 生成耗时合计（秒）；没有样本回 null */
            speed: Number(row?.genMsSum) > 0 ? Number(row.genCompletion) / (Number(row.genMsSum) / 1000) : null
        });
        return {
            ok: true,
            access: 'zcode2api',
            at: Date.now(),
            /** 这家没有计价：页面据此不画成本 */
            priced: false,
            today: { date: today, ...shape(todayRow) },
            allTime: {
                ...shape(allRow),
                since: range.dmin ?? null,
                days: (Number(range.dayCount) || 0) + (Number(range.monthDays) || 0)
            },
            models: models.map(row => ({ model: String(row.model || ''), ...shape(row) })),
            accounts: accounts.map(row => ({ account: String(row.account || ''), ...shape(row) })),
            providers: providers.map(row => ({ provider: String(row.provider || ''), ...shape(row) })),
            lastSync
        };
    }

    /**
     * 请求汇总：当月逐日 + 往月每月。
     * 往月每月里「上月」还没有月行（月折叠的切点是上月 1 号，上月的日行还在表里），
     * 这里用上月的日行现合成一行补上 —— 否则上月在「当月逐日 + 往月每月」里整段消失。
     *
     * @returns {Promise<object>} 汇总
     */
    async function monthly() {
        await ensureTables();
        const now = new Date();
        const today = fmtDate(now);
        const monthStart = `${today.slice(0, 7)}-01`;
        const lastMonthStart = fmtDate(new Date(now.getFullYear(), now.getMonth() - 1, 1));
        const lastMonthKey = lastMonthStart.slice(0, 7);
        const dayRows = await q(`SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') d, SUM(requests) requests, SUM(ok_count) okc,
                SUM(total_tokens) tokens, SUM(prompt_tokens) promptTokens, SUM(completion_tokens) completionTokens,
                SUM(cached_tokens) cachedTokens, MIN(first_at) firstAt, MAX(last_at) lastAt
            FROM zcode2api_usage_daily WHERE period = 'day' AND stat_date >= ?
            GROUP BY d ORDER BY d`, [lastMonthStart]);
        const months = await q(`SELECT DATE_FORMAT(stat_date, '%Y-%m') m, SUM(requests) requests, SUM(ok_count) okc,
                SUM(total_tokens) tokens, SUM(prompt_tokens) promptTokens, SUM(completion_tokens) completionTokens,
                SUM(cached_tokens) cachedTokens, MIN(first_at) firstAt, MAX(last_at) lastAt, MAX(stat_days) days
            FROM zcode2api_usage_daily WHERE period = 'month' GROUP BY m ORDER BY m`);
        const monthList = months.map(row => ({
            month: String(row.m),
            requests: Number(row.requests) || 0,
            ok: Number(row.okc) || 0,
            tokens: Number(row.tokens) || 0,
            promptTokens: Number(row.promptTokens) || 0,
            completionTokens: Number(row.completionTokens) || 0,
            cachedTokens: Number(row.cachedTokens) || 0,
            days: Number(row.days) || 0,
            firstAt: row.firstAt ?? null,
            lastAt: row.lastAt ?? null
        }));
        // 上月：还没折成月行（切点是上月 1 号），用上月的日行现合成一行；
        // 已有同月月行时不合成，避免重复计。
        if (!monthList.some(item => item.month === lastMonthKey)) {
            const acc = { requests: 0, ok: 0, tokens: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, days: 0, firstAt: null, lastAt: null };
            for (const row of dayRows) {
                if (String(row.d) >= monthStart) {
                    continue;
                }
                acc.requests += Number(row.requests) || 0;
                acc.ok += Number(row.okc) || 0;
                acc.tokens += Number(row.tokens) || 0;
                acc.promptTokens += Number(row.promptTokens) || 0;
                acc.completionTokens += Number(row.completionTokens) || 0;
                acc.cachedTokens += Number(row.cachedTokens) || 0;
                acc.days += 1;
                // 首末时刻按时刻比，不能比字符串（见 foldMonthly 里的同一条说明）
                const firstMs = timeOf(row.firstAt);
                const lastMs = timeOf(row.lastAt);
                if (firstMs > 0 && (!timeOf(acc.firstAt) || firstMs < timeOf(acc.firstAt))) {
                    acc.firstAt = row.firstAt;
                }
                if (lastMs > 0 && (!timeOf(acc.lastAt) || lastMs > timeOf(acc.lastAt))) {
                    acc.lastAt = row.lastAt;
                }
            }
            if (acc.days > 0) {
                monthList.push({ month: lastMonthKey, ...acc });
            }
        }
        const days = dayRows.filter(row => String(row.d) >= monthStart);
        return {
            ok: true,
            access: 'zcode2api',
            priced: false,
            days: days.map(row => ({
                date: String(row.d),
                requests: Number(row.requests) || 0,
                ok: Number(row.okc) || 0,
                tokens: Number(row.tokens) || 0,
                promptTokens: Number(row.promptTokens) || 0,
                completionTokens: Number(row.completionTokens) || 0,
                cachedTokens: Number(row.cachedTokens) || 0,
                firstAt: row.firstAt ?? null,
                lastAt: row.lastAt ?? null
            })),
            months: monthList
        };
    }

    /**
     * 逐条明细：筛选（日期 / 成败 / 搜账号·模型）+ 分页 + 当前筛选合计。
     *
     * @param {{page?: number, pageSize?: number, date?: string, status?: string, q?: string}} [options] 筛选
     * @returns {Promise<object>} 明细
     */
    async function requests({ page = 1, pageSize = 20, date = '', status = '', q: keyword = '' } = {}) {
        await ensureTables();
        const size = Math.max(1, Math.min(200, Number(pageSize) || 20));
        const cur = Math.max(1, Number(page) || 1);
        const where = [];
        const args = [];
        if (date !== 'all') {
            where.push('stat_date = ?');
            args.push(/^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? String(date) : fmtDate(new Date()));
        }
        if (status === 'ok') {
            where.push('ok = 1');
        } else if (status === 'fail') {
            where.push('ok = 0');
        }
        const kw = String(keyword || '').trim();
        if (kw) {
            where.push('(account LIKE ? OR upstream_model LIKE ?)');
            args.push(`%${kw}%`, `%${kw}%`);
        }
        const cond = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        const countRow = (await q(`SELECT COUNT(*) c FROM zcode2api_usage_row ${cond}`, args))[0] ?? {};
        const sumRow = (await q(`SELECT COALESCE(SUM(prompt_tokens),0) promptTokens, COALESCE(SUM(completion_tokens),0) completionTokens,
                COALESCE(SUM(cached_tokens),0) cachedTokens, COALESCE(SUM(total_tokens),0) totalTokens,
                COALESCE(SUM(ok),0) okc FROM zcode2api_usage_row ${cond}`, args))[0] ?? {};
        const rows = await q(`SELECT row_id, ts, account, upstream_model, status, ok, prompt_tokens, completion_tokens,
                cached_tokens, total_tokens, first_response_ms, duration_ms, error
            FROM zcode2api_usage_row ${cond} ORDER BY ts DESC LIMIT ? OFFSET ?`, [...args, size, (cur - 1) * size]);
        return {
            ok: true,
            access: 'zcode2api',
            page: cur,
            pageSize: size,
            total: Number(countRow.c) || 0,
            sum: {
                requests: Number(countRow.c) || 0,
                ok: Number(sumRow.okc) || 0,
                promptTokens: Number(sumRow.promptTokens) || 0,
                completionTokens: Number(sumRow.completionTokens) || 0,
                cachedTokens: Number(sumRow.cachedTokens) || 0,
                totalTokens: Number(sumRow.totalTokens) || 0
            },
            rows: rows.map(row => ({
                id: Number(row.row_id),
                ts: Number(row.ts),
                provider: PROVIDER_ID,
                account: String(row.account || ''),
                model: String(row.upstream_model || ''),
                status: Number(row.status) || 0,
                ok: Number(row.ok) === 1,
                promptTokens: Number(row.prompt_tokens) || 0,
                completionTokens: Number(row.completion_tokens) || 0,
                cachedTokens: Number(row.cached_tokens) || 0,
                totalTokens: Number(row.total_tokens) || 0,
                firstResponseMs: row.first_response_ms === null ? null : Number(row.first_response_ms),
                durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
                error: String(row.error || '')
            }))
        };
    }

    /** 开机跑一轮，之后每 10 分钟一轮；月折叠每天顺带跑一次（放在 04:10 后的第一轮） */
    function start() {
        if (timer) {
            return;
        }
        syncNow('boot').catch(() => { /* 失败已记日志，下一轮再试 */ });
        timer = setInterval(() => {
            syncNow('interval').catch(() => { /* 同上 */ });
            foldMonthly().catch(() => { /* 同上 */ });
        }, SYNC_INTERVAL_MS);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
    }

    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    /** 定时任务页与状态接口读的同步状态 */
    function status() {
        return {
            at: lastSync.at,
            ok: lastSync.ok,
            error: lastSync.error,
            trigger: lastSync.trigger,
            intervalSec: SYNC_INTERVAL_MS / 1000
        };
    }

    return { ensureTables, syncNow, foldMonthly, brief, monthly, requests, start, stop, status };
}
