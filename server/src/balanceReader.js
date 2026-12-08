import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expandHome, logLine } from './config.js';

/** 数值转有限数；null / 空串 / 纯空白 / 非数字一律回 null（未知，不是 0） */
function toFiniteOrNull(value) {
    if (value === null || value === undefined) {
        return null;
    }
    if (typeof value === 'string' && value.trim() === '') {
        // 空串 / 纯空白：Number('') 会得到 0，那就成了「余额 0」的假读数
        return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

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
    let lastLoggedError = '';

    /**
     * 关闭句柄：只读入口每次调用都开新句柄、用完立刻关（与 gatewayDb 同一规矩）。
     * 网关在 Windows 上会把只读句柄变成一个文件锁，长句柄开着时网关重建 /
     * 从备份恢复 agent2api.db 会 EBUSY 删不掉（node:sqlite 实测：只读句柄未关时 unlink 报 EBUSY）。
     *
     * @param {DatabaseSync|null} handle 打开的句柄
     */
    function closeQuietly(handle) {
        try {
            handle?.close();
        } catch {
            // 关闭失败忽略
        }
    }

    /** 以只读方式打开网关库（调用方负责关） */
    function open() {
        return new DatabaseSync(dbFile, { readOnly: true });
    }

    /**
     * 返回 Map<accountId, {remaining, unlimited, lastSuccessAt, error, code}>。
     * 库里没有记录的账号不在 Map 里（页面显示「—」）。
     */
    function snapshot() {
        if (!fs.existsSync(dbFile)) {
            return new Map();
        }
        let handle = null;
        try {
            handle = open();
            const rows = handle.prepare(
                'SELECT account_id, remaining, unlimited, last_success_at, error, code FROM account_usage_records'
            ).all();
            const map = new Map();
            for (const row of rows) {
                map.set(String(row.account_id), {
                    // 读数必须是有限数，否则按「未知」处理（null）：
                    // 网关库列是 REAL，万一存进非数字文本，Number() 会得到 NaN，
                    // 下游拿 NaN 跟 0 比会一路判假（既不是 >0 也不是 <=0），
                    // 最后被当成「额度已归零」把号挡掉 —— 那是把未知当 0，红线不允许。
                    remaining: toFiniteOrNull(row.remaining),
                    unlimited: Number(row.unlimited) === 1,
                    lastSuccessAt: Number(row.last_success_at ?? 0),
                    error: row.error ?? null,
                    code: row.code ?? null
                });
            }
            lastLoggedError = '';
            return map;
        } catch (error) {
            // 同一个错误只记一次日志
            if (error.message !== lastLoggedError) {
                logLine('balance', `余额表只读失败：${error.message}`);
                lastLoggedError = error.message;
            }
            return new Map();
        } finally {
            closeQuietly(handle);
        }
    }

    return { snapshot };
}