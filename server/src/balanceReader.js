import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expandHome, logLine } from './config.js';

/**
 * 网关库只读读取（第一层数据对齐用）：余额快照 + 每渠道累计调用数。
 *
 * 数据源：agent2api.db（网关自己的库）。
 * - account_usage_records 表：网关自己维护的余额查询记录；
 * - requests 表：网关全量请求流水，按 provider 聚合出每渠道累计调用数（含失败，与日报管家口径一致）。
 * 只读打开（readOnly），绝不写入；读失败返回空表，调用方显示「—」/ 退回官方顺序，不拿 0 冒充。
 */
export function createBalanceReader(config) {
    const dbFile = expandHome(config.gateway.dbFile);
    let db = null;
    let lastLoggedError = '';
    let lastCountLoggedError = '';

    /**
     * 关闭句柄（读失败后下次重新打开，避免一直用坏连接）。
     */
    function closeQuietly() {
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

    function open() {
        if (db) {
            return db;
        }
        db = new DatabaseSync(dbFile, { readOnly: true });
        return db;
    }

    /**
     * 返回 Map<accountId, {remaining, unlimited, lastSuccessAt, error, code}>。
     * 库里没有记录的账号不在 Map 里（页面显示「—」）。
     */
    function snapshot() {
        try {
            if (!fs.existsSync(dbFile)) {
                return new Map();
            }
            const handle = open();
            const rows = handle.prepare(
                'SELECT account_id, remaining, unlimited, last_success_at, error, code FROM account_usage_records'
            ).all();
            const map = new Map();
            for (const row of rows) {
                map.set(String(row.account_id), {
                    remaining: row.remaining === null || row.remaining === undefined ? null : Number(row.remaining),
                    unlimited: Number(row.unlimited) === 1,
                    lastSuccessAt: Number(row.last_success_at ?? 0),
                    error: row.error ?? null,
                    code: row.code ?? null
                });
            }
            lastLoggedError = '';
            return map;
        } catch (error) {
            closeQuietly();
            // 同一个错误只记一次日志
            if (error.message !== lastLoggedError) {
                logLine('balance', `余额表只读失败：${error.message}`);
                lastLoggedError = error.message;
            }
            return new Map();
        }
    }

    /**
     * 每渠道累计调用数：provider → 次数（requests 表全量计数，含失败）。
     * provider 为空的流水行跳过；读失败返回空 Map（调用方保留上一份读数，不清零）。
     */
    function callCounts() {
        try {
            if (!fs.existsSync(dbFile)) {
                return new Map();
            }
            const handle = open();
            const rows = handle.prepare('SELECT provider, COUNT(*) AS c FROM requests GROUP BY provider').all();
            const map = new Map();
            for (const row of rows) {
                const provider = String(row.provider ?? '');
                if (!provider) {
                    continue;
                }
                map.set(provider, Number(row.c) || 0);
            }
            lastCountLoggedError = '';
            return map;
        } catch (error) {
            closeQuietly();
            // 同一个错误只记一次日志
            if (error.message !== lastCountLoggedError) {
                logLine('callCounts', `调用数聚合只读失败：${error.message}`);
                lastCountLoggedError = error.message;
            }
            return new Map();
        }
    }

    return { snapshot, callCounts };
}