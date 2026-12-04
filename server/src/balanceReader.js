import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expandHome, logLine } from './config.js';

/**
 * 网关库只读读取（第一层数据对齐用）：余额快照。
 *
 * 数据源：agent2api.db（网关自己的库）。
 * - account_usage_records 表：网关自己维护的余额查询记录。
 * 只读打开（readOnly），绝不写入；读失败返回空表，调用方显示「—」，不拿 0 冒充。
 *
 * 渠道排序不在这里读：requests 表只保留网关自己的保留期（2026-12-03 起 3 天），
 * 拿它当「累计」会漂；排序统一走 router_channel_order（见 channelRank.js）。
 */
export function createBalanceReader(config) {
    const dbFile = expandHome(config.gateway.dbFile);
    let db = null;
    let lastLoggedError = '';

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

    return { snapshot };
}