import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expandHome, logLine, DATA_DIR } from './config.js';
import { ROUTING_DURATION_DEFAULTS } from '../../shared/failureDurations.js';

/**
 * 实测健康分：从网关自己的请求流水里，按「渠道 × 模型」算首字延迟与成功率。
 *
 * 数据来源：agent2api.db 的 requests 表（只读，不写网关库）。
 * - 只统计 Router 发出去的流量：client_model 以 acct- 开头；
 * - 增量游标用 row_id，不吃重复数据；启动时回看 1 小时把 EWMA 热起来；
 * - 单次最多拉 1000 行，index 在 ts 与 row_id 上，实测查询 3ms 级，不会卡事件循环。
 *
 * 为什么不用网关的 /api/stats/summary：
 * 它只有按日期区间的聚合，没有首字延迟的聚合，也不支持按账号过滤；
 * 这里要的是「近几十分钟」的实时健康分，只能自己从明细算。
 *
 * EWMA 口径参考 Netflix Finagle 的 peak EWMA：越新的样本权重越大，
 * 半衰期默认 10 分钟；样本数不够时返回中性分（不奖不罚），避免新渠道被饿死。
 *
 * 持久化：每轮增量后把条目与游标落一份快照（server/data/metrics-snapshot.json），
 * 启动先恢复快照再按游标续读；没有可用快照才回看最近 1 小时重建。
 * 快照只带 24 小时内的条目，恢复后不再回看同一批行（否则样本会被重复计一遍）。
 */

/** 只看 Router 自己的流量：对外模型 id 统一是 acct- 前缀 */
const ROUTER_CLIENT_PREFIX = 'acct-';

/** 单次增量最多拉多少行（防一次拉太多把事件循环占住） */
const POLL_LIMIT = 1000;

/** 连续多少轮零行才去核对游标（正常闲时也可能几轮没流量，别一两次就动手） */
const EMPTY_ROLLS_BEFORE_RESET = 3;

/** 实测指标快照文件名（落 server/data，gitignore；可用 config.metricsSnapshotFile 覆盖，测试用） */
const SNAPSHOT_FILE = 'metrics-snapshot.json';

/** 快照结构版本：结构变了就 bump，读到别的版本一律当没有快照 */
const SNAPSHOT_VERSION = 1;

/** 快照只带 / 只收这么多小时内的条目：停机太久的老读数不当实测 */
const RESTORE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** 快照最多带多少条目（按最近样本时刻取新的）：目录膨胀后别把文件撑大 */
const MAX_SNAPSHOT_ENTRIES = 2000;

/** 快照写失败日志的最小间隔（毫秒）：每轮增量都落一次盘，失败时不刷屏 */
const SAVE_ERROR_LOG_GAP_MS = 60 * 1000;

/**
 * 客户端原因的失败状态（不记渠道健康分）：
 * - 0：没拿到终态（客户端断开 / 流式中断的兜底记录）；
 * - 408：网关判定「客户端在响应完成前断开连接」；
 * - 400 / 404 / 413 / 422：客户端参数错（失败策略对这类同样不冷却、不重试）。
 * 渠道侧失败（401 / 402 / 403 / 429 / 5xx / 超时）照常计入。
 * 导出给测试用：这是「该不该算渠道的锅」的单一判定，别在别处再抄一份。
 */
export function isClientFaultStatus(status) {
    const code = Number(status) || 0;
    return code === 0 || code === 408 || code === 400 || code === 404 || code === 413 || code === 422;
}

export function createChannelMetrics(config) {
    const routing = config.routing ?? {};
    const halfLifeMs = Math.max(60, Number(routing.observedHalfLifeSec ?? ROUTING_DURATION_DEFAULTS.observedHalfLifeSec)) * 1000;
    const refreshMs = Math.max(5, Number(routing.metricsRefreshSec ?? ROUTING_DURATION_DEFAULTS.metricsRefreshSec)) * 1000;
    const minSamples = Math.max(1, Number(routing.observedMinSamples ?? 5));
    const warmupMs = 60 * 60 * 1000;
    // 输出需求实测窗口：每个「渠道 × 模型」保留最近多少条真实输出算 P95（档位定需求用，与上面的健康分无关）
    const outputWindow = Math.max(1, Number(routing.tierEstimateWindow ?? 50));

    /** provider\u0000model（小写）→ 指标 */
    const entries = new Map();
    let db = null;
    let lastRowId = 0;
    let timer = null;
    let medianTtft = 0;
    let lastPollAt = 0;
    let lastError = '';
    /** 连续零行的轮数：攒够才去核对游标（网关库重建后 row_id 从头来，游标要跟着回退） */
    let emptyPollStreak = 0;
    /** 快照文件：默认落运行数据目录；config.metricsSnapshotFile 只写文件名就落 DATA_DIR，写绝对路径原样用（测试指临时目录） */
    const configuredSnapshotFile = String(config.metricsSnapshotFile ?? '').trim();
    let snapshotFile = path.join(DATA_DIR, SNAPSHOT_FILE);
    if (configuredSnapshotFile) {
        if (path.isAbsolute(configuredSnapshotFile)) {
            snapshotFile = configuredSnapshotFile;
        } else {
            snapshotFile = path.join(DATA_DIR, configuredSnapshotFile);
        }
    }
    /** 上一份快照还没写完：这一轮跳过，别叠着写同一个临时文件 */
    let snapshotBusy = false;
    /** 上次记快照写失败日志的时刻（节流） */
    let lastSaveErrorLogAt = 0;

    const dbFile = expandHome(config.gateway.dbFile);

    /** 条目键：渠道 + 模型统一小写，避免大小写对不上。 */
    function entryKey(provider, model) {
        return `${String(provider ?? '').toLowerCase()}\u0000${String(model ?? '').toLowerCase()}`;
    }

    /** 取（或建）条目指标。 */
    function entryOf(provider, model) {
        const key = entryKey(provider, model);
        let entry = entries.get(key);
        if (!entry) {
            entry = {
                provider,
                model,
                // 最近 outputWindow 条成功请求的真实输出 token（环形数组）+ 现算好的 P95（档位定需求用）
                outputs: [],
                outputP95: null,
                ttft: null,
                success: null,
                fail429: null,
                fail403: null,
                fail5xx: null,
                samples: 0,
                lastAt: 0
            };
            entries.set(key, entry);
        }
        return entry;
    }

    /** 指数加权系数：距上次样本越久，新样本权重越高（半衰期口径）。 */
    function alphaOf(deltaMs) {
        if (!Number.isFinite(deltaMs) || deltaMs <= 0) {
            return 1;
        }
        return 1 - Math.exp(-deltaMs / halfLifeMs);
    }

    /** 用一条请求明细更新一个指标（EWMA）。 */
    function pushEwma(current, sample, alpha) {
        if (current === null) {
            return sample;
        }
        return current + alpha * (sample - current);
    }

    /** 吃一条请求明细。 */
    function ingest(row) {
        const provider = String(row.provider ?? '');
        const model = String(row.upstream_model ?? '');
        if (!provider || !model) {
            return;
        }
        const status = Number(row.status) || 0;
        // 客户端原因的行整行跳过：不进成功率、不进首字延迟、不占样本数。
        // 样本被顶上去却没更新成功率，比中性分更歪（宁可当没这条样本）。
        if (isClientFaultStatus(status)) {
            return;
        }
        const at = Number(row.ts) || 0;
        const entry = entryOf(provider, model);
        const alpha = alphaOf(at - entry.lastAt);

        const ttft = Number(row.first_response_ms);
        if (Number.isFinite(ttft) && ttft > 0) {
            entry.ttft = pushEwma(entry.ttft, ttft, alpha);
        }
        const ok = status >= 200 && status < 300;
        entry.success = pushEwma(entry.success, ok ? 1 : 0, alpha);
        entry.fail429 = pushEwma(entry.fail429, status === 429 ? 1 : 0, alpha);
        entry.fail403 = pushEwma(entry.fail403, status === 403 ? 1 : 0, alpha);
        entry.fail5xx = pushEwma(entry.fail5xx, status >= 500 ? 1 : 0, alpha);
        // 真实输出只收成功的（失败行 completion 是 0，混进去会把 P95 拉到地板）
        const output = Number(row.completion_tokens);
        if (ok && Number.isFinite(output) && output > 0) {
            entry.outputs.push(output);
            if (entry.outputs.length > outputWindow) {
                entry.outputs.splice(0, entry.outputs.length - outputWindow);
            }
            // P95 在这里算好：选路是热路径，不能每个请求都排序一遍
            entry.outputP95 = p95Of(entry.outputs);
        }
        entry.samples += 1;
        entry.lastAt = at;
    }

    /** 一组数的 P95（升序第 ceil(n×0.95) 个）；空数组返回 null。 */
    function p95Of(values) {
        if (!Array.isArray(values) || values.length === 0) {
            return null;
        }
        const sorted = [...values].sort((left, right) => left - right);
        const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
        return sorted[index];
    }

    /**
     * 某条目最近 window 条成功请求的真实输出 P95（档位定需求用）。
     * 样本不足 minSamples 条返回 null，调用方跳过实测、只看声明值与封顶。
     * 值是 ingest 时算好的，这里只做 O(1) 读取。
     */
    function outputP95Of(provider, model) {
        const entry = entries.get(entryKey(provider, model));
        if (!entry || entry.outputs.length < minSamples) {
            return null;
        }
        return entry.outputP95 ?? null;
    }

    /** 只读打开网关库；打不开就返回 null（页面显示「—」，不拿 0 冒充）。 */
    function open() {
        if (db) {
            return db;
        }
        if (!fs.existsSync(dbFile)) {
            lastError = '网关库不存在';
            return null;
        }
        try {
            db = new DatabaseSync(dbFile, { readOnly: true });
            return db;
        } catch (error) {
            lastError = `网关库打不开：${error.message}`;
            return null;
        }
    }

    /** 关掉句柄（读失败后下次重开，别一直用坏连接）。 */
    function close() {
        if (!db) {
            return;
        }
        try {
            db.close();
        } catch {
            // 关闭失败忽略
        }
        db = null;
    }

    /** 启动回看：把最近 1 小时的 Router 流量灌进来，EWMA 立刻有值。 */
    function warmup() {
        const handle = open();
        if (!handle) {
            return;
        }
        const since = Date.now() - warmupMs;
        const rows = handle.prepare(
            `SELECT row_id, ts, provider, upstream_model, status, first_response_ms, completion_tokens
             FROM requests
             WHERE ts >= ? AND client_model LIKE ?
             ORDER BY row_id ASC LIMIT 5000`
        ).all(since, `${ROUTER_CLIENT_PREFIX}%`);
        let maxSeen = 0;
        for (const row of rows) {
            ingest(row);
            maxSeen = Math.max(maxSeen, Number(row.row_id) || 0);
        }
        if (rows.length > 0) {
            // 游标只走到本次真正吃进去的位置：跳全表 MAX 会把回看窗口内
            // （启动前一小时超 5000 行时）还没读的样本永久跳过
            lastRowId = maxSeen;
        } else {
            // 窗口内没有 Router 流水：直接对齐全表最大，别从 0 开始逐批扫整张历史表
            const max = handle.prepare('SELECT MAX(row_id) AS id FROM requests').get();
            lastRowId = Number(max?.id) || 0;
        }
        recomputeMedian();
        lastPollAt = Date.now();
    }

    /** 增量拉取：按 row_id 游标，只吃新行。 */
    function poll() {
        const handle = open();
        if (!handle) {
            return;
        }
        const rows = handle.prepare(
            `SELECT row_id, ts, provider, upstream_model, status, first_response_ms, client_model, completion_tokens
             FROM requests
             WHERE row_id > ?
             ORDER BY row_id ASC LIMIT ${POLL_LIMIT}`
        ).all(lastRowId);
        let consumed = 0;
        for (const row of rows) {
            lastRowId = Number(row.row_id) || lastRowId;
            consumed += 1;
            const clientModel = String(row.client_model ?? '');
            if (!clientModel.startsWith(ROUTER_CLIENT_PREFIX)) {
                continue;
            }
            ingest(row);
        }
        if (consumed > 0) {
            emptyPollStreak = 0;
            recomputeMedian();
        } else {
            emptyPollStreak += 1;
            // 连续几轮零行且全表最大 row_id 比游标还小 = 网关库被清库重建过，
            // 游标停在旧值上永远等不到新行，实测健康分会静默冻结 —— 把游标跟到新表头。
            // row_id 是自增主键，正常运行只会变大，这里永不触发。
            if (emptyPollStreak >= EMPTY_ROLLS_BEFORE_RESET) {
                const max = handle.prepare('SELECT MAX(row_id) AS id FROM requests').get();
                const maxId = Number(max?.id) || 0;
                if (maxId > 0 && maxId < lastRowId) {
                    logLine('metrics', `网关库 row_id 回退（游标 ${lastRowId} > 全表最大 ${maxId}），疑似清库重建，游标已跟到表头`);
                    lastRowId = maxId;
                }
                emptyPollStreak = 0;
            }
        }
        lastPollAt = Date.now();
        lastError = '';
    }

    /** 重算全体首字延迟中位数（延迟得分的参照系）。 */
    function recomputeMedian() {
        const values = [];
        for (const entry of entries.values()) {
            if (entry.samples >= minSamples && entry.ttft !== null) {
                values.push(entry.ttft);
            }
        }
        if (values.length === 0) {
            medianTtft = 0;
            return;
        }
        values.sort((left, right) => left - right);
        const middle = Math.floor(values.length / 2);
        if (values.length % 2 === 0) {
            medianTtft = (values[middle - 1] + values[middle]) / 2;
            return;
        }
        medianTtft = values[middle];
    }

    /**
     * 快照里的数值字段：非有限数一律当没测过（null），别把 NaN / 字符串带进 EWMA。
     * 先判 null / undefined：Number(null) 是 0，不判会把「没测过」变成 0 分样本。
     */
    function finiteOrNull(value) {
        if (value === null || value === undefined) {
            return null;
        }
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }

    /**
     * 快照内容：只带 24 小时内有样本的条目（停机太久的老读数恢复出来只会误导选路），
     * 条目多时按最近样本时刻取新的若干条。内存里的条目不删，进程内行为不变。
     * 同时带上增量游标：恢复后从游标续读，不重复吃快照里已经算过的行。
     */
    function serializeSnapshot() {
        const cutoff = Date.now() - RESTORE_MAX_AGE_MS;
        const rows = [];
        for (const entry of entries.values()) {
            if (!(entry.lastAt > cutoff)) {
                continue;
            }
            rows.push({
                provider: entry.provider,
                model: entry.model,
                ttft: entry.ttft,
                success: entry.success,
                fail429: entry.fail429,
                fail403: entry.fail403,
                fail5xx: entry.fail5xx,
                samples: entry.samples,
                lastAt: entry.lastAt,
                outputs: entry.outputs
            });
        }
        if (rows.length > MAX_SNAPSHOT_ENTRIES) {
            rows.sort((left, right) => right.lastAt - left.lastAt);
            rows.length = MAX_SNAPSHOT_ENTRIES;
        }
        return { version: SNAPSHOT_VERSION, savedAt: Date.now(), lastRowId, entries: rows };
    }

    /**
     * 落一份快照（异步、原子）：先写临时文件再改名，读的一方永远看不到写了一半的内容。
     * 上一份没写完就跳过这一轮；写失败只记日志（节流），不影响转发。
     *
     * @returns {Promise<void>} 写完（或跳过 / 失败）后结束
     */
    function flushSnapshot() {
        if (snapshotBusy) {
            return Promise.resolve();
        }
        if (lastRowId <= 0) {
            // 还没吃过任何行（网关库暂时读不到 / 刚启动）：这份快照缺游标恢复不了，
            // 写出去只会把上一份好的盖掉 —— 不写
            return Promise.resolve();
        }
        let payload;
        try {
            payload = JSON.stringify(serializeSnapshot());
        } catch (error) {
            logLine('metrics', `实测指标快照序列化失败（不影响转发）：${error.message}`);
            return Promise.resolve();
        }
        snapshotBusy = true;
        const tempFile = `${snapshotFile}.tmp`;
        return fs.promises.writeFile(tempFile, payload)
            .then(() => fs.promises.rename(tempFile, snapshotFile))
            .catch((error) => {
                const now = Date.now();
                if (now - lastSaveErrorLogAt >= SAVE_ERROR_LOG_GAP_MS) {
                    lastSaveErrorLogAt = now;
                    logLine('metrics', `实测指标快照写入失败（不影响转发）：${error.message}`);
                }
            })
            .finally(() => {
                snapshotBusy = false;
            });
    }

    /**
     * 读回快照：恢复条目与增量游标。
     *
     * @returns {boolean} true = 恢复成功（调用方跳过 1 小时回看，只按游标续读，
     *                    避免与快照里的样本重复计）；false = 没有可用快照，走原来的回看
     */
    function restoreSnapshot() {
        let raw;
        try {
            raw = fs.readFileSync(snapshotFile, 'utf8');
        } catch {
            // 没有快照（首次启动 / 文件被清掉）：正常路径
            return false;
        }
        let decoded;
        try {
            decoded = JSON.parse(raw);
        } catch (error) {
            logLine('metrics', `实测指标快照解析失败，按无快照启动：${error.message}`);
            return false;
        }
        if (!decoded || typeof decoded !== 'object'
            || Number(decoded.version) !== SNAPSHOT_VERSION
            || !Array.isArray(decoded.entries)) {
            logLine('metrics', '实测指标快照格式不符，按无快照启动');
            return false;
        }
        // 游标是续读的前提：没有游标就会把快照里已算过的行再吃一遍，样本数虚高
        const cursor = Number(decoded.lastRowId);
        if (!Number.isFinite(cursor) || cursor <= 0) {
            logLine('metrics', '实测指标快照缺游标，按无快照启动');
            return false;
        }
        const cutoff = Date.now() - RESTORE_MAX_AGE_MS;
        let restored = 0;
        for (const row of decoded.entries.slice(0, MAX_SNAPSHOT_ENTRIES)) {
            const provider = String(row?.provider ?? '');
            const model = String(row?.model ?? '');
            const lastAt = Number(row?.lastAt);
            if (!provider || !model || !Number.isFinite(lastAt) || lastAt <= 0 || lastAt < cutoff) {
                continue;
            }
            const entry = entryOf(provider, model);
            entry.ttft = finiteOrNull(row.ttft);
            entry.success = finiteOrNull(row.success);
            entry.fail429 = finiteOrNull(row.fail429);
            entry.fail403 = finiteOrNull(row.fail403);
            entry.fail5xx = finiteOrNull(row.fail5xx);
            entry.samples = Math.max(0, Math.floor(Number(row.samples) || 0));
            entry.lastAt = lastAt;
            const outputs = Array.isArray(row.outputs)
                ? row.outputs.map(Number).filter(value => Number.isFinite(value) && value > 0)
                : [];
            entry.outputs = outputs.slice(-outputWindow);
            entry.outputP95 = p95Of(entry.outputs);
            restored += 1;
        }
        lastRowId = Math.floor(cursor);
        recomputeMedian();
        logLine('metrics', `实测指标快照恢复 ${restored} 条，游标 ${lastRowId}`);
        return true;
    }

    /**
     * 某条目的实测健康分（0–100，50 = 中性）：
     * 成功率占七成，首字延迟占三成（以全体中位数为参照，越快分越高）。
     * 样本不足返回中性分，既不奖励也不惩罚。
     */
    function scoreOf(provider, model) {
        const entry = entries.get(entryKey(provider, model));
        if (!entry || entry.samples < minSamples) {
            return { score: 50, neutral: true, ttftMs: null, successRate: null, samples: entry?.samples ?? 0 };
        }
        const success = entry.success ?? 0.5;
        let latencyScore = 50;
        if (entry.ttft !== null && medianTtft > 0) {
            latencyScore = (100 * medianTtft) / (medianTtft + entry.ttft);
        }
        return {
            score: Math.round((success * 100 * 0.7 + latencyScore * 0.3) * 10) / 10,
            neutral: false,
            ttftMs: entry.ttft === null ? null : Math.round(entry.ttft),
            successRate: Math.round(success * 1000) / 1000,
            samples: entry.samples
        };
    }

    /** 全部条目的指标快照（管理台展示用）。 */
    function snapshot() {
        return [...entries.values()].map(entry => ({
            provider: entry.provider,
            model: entry.model,
            ttftMs: entry.ttft === null ? null : Math.round(entry.ttft),
            successRate: entry.success === null ? null : Math.round(entry.success * 1000) / 1000,
            fail429: entry.fail429 === null ? 0 : Math.round(entry.fail429 * 1000) / 1000,
            fail403: entry.fail403 === null ? 0 : Math.round(entry.fail403 * 1000) / 1000,
            fail5xx: entry.fail5xx === null ? 0 : Math.round(entry.fail5xx * 1000) / 1000,
            samples: entry.samples,
            outputP95: outputP95Of(entry.provider, entry.model),
            updatedAt: entry.lastAt
        }));
    }

    /** 启动：有快照先恢复（之后按游标续读），没有就回看 1 小时把 EWMA 热起来；之后定时增量 + 落快照。 */
    function start() {
        let restored = false;
        try {
            restored = restoreSnapshot();
        } catch (error) {
            lastError = `快照恢复失败：${error.message}`;
            logLine('metrics', lastError);
        }
        if (restored) {
            // 快照已恢复：游标之后的新行由增量轮询接着吃，不再回看（回看会把同一批行算两遍）
            lastPollAt = Date.now();
        } else {
            try {
                warmup();
            } catch (error) {
                lastError = `回看失败：${error.message}`;
                logLine('metrics', lastError);
                close();
            }
        }
        timer = setInterval(() => {
            try {
                poll();
            } catch (error) {
                lastError = `增量读取失败：${error.message}`;
                logLine('metrics', lastError);
                close();
            }
            // 读失败也落一次：游标与已吃进去的样本得跟盘上对齐
            void flushSnapshot();
        }, refreshMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
    }

    /**
     * 停表并关库（服务退出时调用）；退出前再落一份快照。
     *
     * @returns {Promise<void>} 快照落盘完成后结束
     */
    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        const flushing = flushSnapshot();
        close();
        return flushing;
    }

    /** 状态读数（页面「实测数据」区块用）。 */
    function info() {
        return {
            entries: entries.size,
            medianTtftMs: medianTtft === 0 ? null : Math.round(medianTtft),
            lastPollAt,
            lastError,
            halfLifeSec: Math.round(halfLifeMs / 1000),
            minSamples
        };
    }

    return { start, stop, scoreOf, outputP95Of, snapshot, info, flushSnapshot, ingestForTest: ingest };
}
