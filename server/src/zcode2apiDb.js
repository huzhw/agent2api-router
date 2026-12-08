import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expandHome, logLine as defaultLogLine } from './config.js';

/**
 * zcode2api 的只读读数入口（单渠道反代，与 Agent2API 那套完全分开）。
 *
 * 为什么直接读它的库而不是走它的 HTTP：
 * - `/v1/usage` 只报「网关 key 的配额」（quota_limit - used_units），
 *   **不是上游账号的额度**；上游真额度只落在 accounts.last_balance 里；
 * - 管理端 `/api/accounts` 要管理员会话（密码换 token），路由器不该持有那份凭证。
 *
 * 红线：只读打开（readOnly），每次调用单独开、用完立刻关；zcode2api 自己也在写（WAL），
 * 本模块绝不写、不长时间持有句柄。
 */

/** 解析 last_balance 里每个额度桶：返回 [{model, remaining, used, total, expiresAt}] */
function parseQuotaBuckets(rawBalance) {
    /** 数值字段缺失时保留 null（未知），不能拿 0 冒充「额度用尽」 */
    function unitsOrNull(value) {
        if (value === null || value === undefined || value === '') {
            return null;
        }
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }
    try {
        const payload = typeof rawBalance === 'string' ? JSON.parse(rawBalance) : rawBalance;
        const data = payload?.data;
        const balances = Array.isArray(data?.balances) ? data.balances : [];
        return balances.map((bucket) => ({
            model: String(bucket?.show_name || ''),
            remaining: unitsOrNull(bucket?.remaining_units ?? bucket?.available_units),
            used: unitsOrNull(bucket?.used_units),
            total: unitsOrNull(bucket?.total_units),
            /** expires_at 是秒级时间戳，统一成毫秒 */
            expiresAt: bucket?.expires_at ? Number(bucket.expires_at) * 1000 : null,
            capabilities: Array.isArray(bucket?.capabilities) ? bucket.capabilities : []
        }));
    } catch {
        return [];
    }
}

/** 解析 capabilities 列（JSON 数组字符串） */
function parseCapabilities(raw) {
    try {
        const list = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return Array.isArray(list) ? list.map(item => String(item)) : [];
    } catch {
        return [];
    }
}

/**
 * 创建 zcode2api 只读入口。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（读 routing.access.zcode2api.dbFile）
 * @param {Function} [options.logLine] 日志函数（测试可注入）
 */
export function createZcode2apiDb({ config, logLine = defaultLogLine }) {
    const dbFile = expandHome(config.routing?.access?.zcode2api?.dbFile ?? '');
    let lastLoggedError = '';

    /** 只读打开 → 执行 → 关闭；库不存在或读失败抛给调用方降级 */
    function withDb(fn) {
        if (!dbFile || !fs.existsSync(dbFile)) {
            throw new Error(`zcode2api 库不存在：${dbFile || '未配置 dbFile'}`);
        }
        let db = null;
        try {
            db = new DatabaseSync(dbFile, { readOnly: true });
            return fn(db);
        } finally {
            try {
                db?.close();
            } catch {
                // 关不掉不影响查询结果
            }
        }
    }

    /** 列账号 + 每号的额度桶（按创建时间排序，跟控制台一致） */
    function accounts() {
        try {
            const rows = withDb((db) => db.prepare(
                `SELECT id, label, status, capabilities, last_balance, last_ok_at,
                        cooldown_until, card_expires_at, fail_streak, last_error
                   FROM accounts
                  ORDER BY created_at ASC`
            ).all());
            return rows.map(row => ({
                id: String(row.id),
                label: String(row.label ?? ''),
                status: String(row.status ?? ''),
                capabilities: parseCapabilities(row.capabilities),
                quotas: parseQuotaBuckets(row.last_balance),
                lastOkAt: row.last_ok_at ? Number(row.last_ok_at) : null,
                cooldownUntil: row.cooldown_until ? Number(row.cooldown_until) : null,
                cardExpiresAt: row.card_expires_at ? Number(row.card_expires_at) : null,
                failStreak: Number(row.fail_streak ?? 0),
                lastError: row.last_error ? String(row.last_error) : ''
            }));
        } catch (error) {
            // 同一个错误只记一次日志，避免页面轮询把日志刷满
            if (error.message !== lastLoggedError) {
                lastLoggedError = error.message;
                logLine('zcode2api', `账号读数失败：${error.message}`);
            }
            throw error;
        }
    }

    /** 按模型聚合：同一模型跨账号的剩余额度合计（页面「额度明细」与选路共用口径） */
    function quotaByModel() {
        const map = new Map();
        for (const account of accounts()) {
            for (const bucket of account.quotas) {
                const model = bucket.model || (bucket.capabilities[0] || '').replace(/^model:/, '');
                if (!model) {
                    continue;
                }
                const current = map.get(model) ?? { model, remaining: null, used: null, total: null, expiresAt: null, accounts: 0 };
                if (bucket.remaining !== null) {
                    current.remaining = (current.remaining ?? 0) + bucket.remaining;
                }
                if (bucket.used !== null) {
                    current.used = (current.used ?? 0) + bucket.used;
                }
                if (bucket.total !== null) {
                    current.total = (current.total ?? 0) + bucket.total;
                }
                current.expiresAt = current.expiresAt === null || (bucket.expiresAt !== null && bucket.expiresAt < current.expiresAt)
                    ? bucket.expiresAt
                    : current.expiresAt;
                current.accounts += 1;
                map.set(model, current);
            }
        }
        return [...map.values()].sort((a, b) => a.model.localeCompare(b.model));
    }

    /**
     * usage_log 明细（按 id 增量）：瘦字段，给 zcode2api 自己的明细归档用。
     * ts 是毫秒；status 是它自己的词（success / incomplete / error…），不是 HTTP 码。
     *
     * @param {{afterId?: number, limit?: number}} [options] afterId=上次搬到的 id；limit=单次条数
     * @returns {Array<object>} 明细行
     */
    function usageRows({ afterId = 0, limit = 500 } = {}) {
        const rows = withDb((db) => db.prepare(
            `SELECT id, request_id, ts, account_id, family, model, reasoning_level, stream,
                    attempt_count, status, error_code, error_message, ttft_ms, total_ms,
                    tokens_in, tokens_out, tokens_reasoning, tokens_total, cache_read, cache_write
               FROM usage_log
              WHERE id > ?
              ORDER BY id ASC
              LIMIT ?`
        ).all(Number(afterId) || 0, Math.max(1, Number(limit) || 500)));
        return rows.map(row => ({
            id: Number(row.id),
            requestId: String(row.request_id ?? ''),
            ts: Number(row.ts) || 0,
            accountId: String(row.account_id ?? ''),
            family: String(row.family ?? ''),
            model: String(row.model ?? ''),
            reasoningLevel: String(row.reasoning_level ?? ''),
            stream: Number(row.stream) === 1,
            attemptCount: Number(row.attempt_count) || 0,
            status: String(row.status ?? ''),
            errorCode: String(row.error_code ?? ''),
            errorMessage: String(row.error_message ?? ''),
            ttftMs: row.ttft_ms === null || row.ttft_ms === undefined ? null : Number(row.ttft_ms),
            totalMs: row.total_ms === null || row.total_ms === undefined ? null : Number(row.total_ms),
            promptTokens: Number(row.tokens_in) || 0,
            completionTokens: Number(row.tokens_out) || 0,
            reasoningTokens: Number(row.tokens_reasoning) || 0,
            totalTokens: Number(row.tokens_total) || 0,
            cachedTokens: Number(row.cache_read) || 0,
            cacheWriteTokens: Number(row.cache_write) || 0
        }));
    }

    /**
     * usage_log 日聚合（本地日 × 模型）：给 zcode2api 自己的账本折叠用。
     * 生成耗时口径与 Agent2API 账本一致：整次 − 首字，只累计两读数齐全且有输出的行。
     *
     * @param {{sinceTs?: number}} [options] sinceTs=毫秒下限（缺省全表）
     * @returns {Array<object>} 聚合行
     */
    function usageDaily({ sinceTs = 0 } = {}) {
        const rows = withDb((db) => db.prepare(
            `SELECT date(ts/1000,'unixepoch','localtime') d,
                    COALESCE(model, '') AS model,
                    COUNT(*) requests,
                    SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) okc,
                    SUM(COALESCE(tokens_in, 0)) promptTokens,
                    SUM(COALESCE(tokens_out, 0)) completionTokens,
                    SUM(COALESCE(cache_read, 0)) cachedTokens,
                    SUM(COALESCE(tokens_total, 0)) totalTokens,
                    SUM(CASE WHEN ttft_ms IS NOT NULL AND total_ms IS NOT NULL AND COALESCE(tokens_out, 0) > 0
                             THEN (total_ms - ttft_ms) ELSE 0 END) genMsSum,
                    SUM(CASE WHEN ttft_ms IS NOT NULL AND total_ms IS NOT NULL AND COALESCE(tokens_out, 0) > 0
                             THEN tokens_out ELSE 0 END) genCompletion,
                    MIN(ts) firstTs, MAX(ts) lastTs
               FROM usage_log
              WHERE ts >= ?
              GROUP BY d, model
              ORDER BY d`
        ).all(Number(sinceTs) || 0));
        return rows.map(row => ({
            date: String(row.d ?? ''),
            model: String(row.model ?? ''),
            requests: Number(row.requests) || 0,
            okCount: Number(row.okc) || 0,
            promptTokens: Number(row.promptTokens) || 0,
            completionTokens: Number(row.completionTokens) || 0,
            cachedTokens: Number(row.cachedTokens) || 0,
            totalTokens: Number(row.totalTokens) || 0,
            genMsSum: Number(row.genMsSum) || 0,
            genCompletion: Number(row.genCompletion) || 0,
            firstTs: Number(row.firstTs) || 0,
            lastTs: Number(row.lastTs) || 0
        }));
    }

    return { accounts, quotaByModel, usageRows, usageDaily };
}
