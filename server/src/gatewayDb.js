import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expandHome, logLine as defaultLogLine } from './config.js';

/**
 * 网关 SQLite（agent2api.db）只读访问与账本共用口径。
 *
 * 红线：只读打开，绝不写网关库（含 -wal / -shm）；每次调用单独打开再关闭，
 * 网关自己在写（WAL 模式），本服务不长期持有句柄，避免撞锁或读到半截数据。
 *
 * 账本口径（与网关报表源码 fold_into_daily 对齐）：
 * - 在途行（status = 0）与测试行（is_test = 1）不算「生产调用」；
 * - 失败请求照样计入请求数；
 * - 模型统计键用上游真名（upstream_model），区分大小写（网关库是二进制排序）。
 */

/** 生产调用判据：在途行与测试行不算 */
export const PROD_COND = 'status != 0 AND is_test = 0';

/** 成功判据：HTTP 2xx 且没记错误（网关库 2xx 占绝大多数） */
export const OK_COND = "(status >= 200 AND status < 300 AND (error IS NULL OR error = ''))";

/** 生成耗时有效判据：整次与首字都给了、且整次大于首字 */
const GEN_COND = 'duration_ms > 0 AND first_response_ms > 0 AND duration_ms > first_response_ms';

/** 生成耗时合计 / 有效输出 token 合计（只累计两读数齐全的行） */
export const GEN_MS_SQL = `SUM(CASE WHEN ${GEN_COND} THEN duration_ms - first_response_ms ELSE 0 END)`;
export const GEN_COMP_SQL = `SUM(CASE WHEN ${GEN_COND} THEN completion_tokens ELSE 0 END)`;

/**
 * 创建网关库只读入口。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（读 gateway.dbFile）
 * @param {Function} [options.logLine] 日志函数（测试可注入）
 */
export function createGatewayDb({ config, logLine = defaultLogLine }) {
    const dbFile = expandHome(config.gateway?.dbFile ?? '~/.agent2api/agent2api.db');
    let lastLoggedError = '';

    /**
     * 以只读方式打开、执行、关闭。库不存在 / 被锁 / SQL 出错都抛给调用方，
     * 由调用方决定降级（账本同步按失败重试，页面读数写「—」）。
     *
     * @param {(db: DatabaseSync) => any} fn 在打开的句柄上执行的查询
     */
    function withDb(fn) {
        if (!fs.existsSync(dbFile)) {
            throw new Error(`网关库不存在：${dbFile}`);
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

    /**
     * 只读容错包装：读失败返回 null，并把同一个错误只记一条日志（网关升级 / 重启时会短暂失败）。
     *
     * @param {string} scope 日志前缀
     * @param {(db: DatabaseSync) => any} fn 查询
     */
    function readOrNull(scope, fn) {
        try {
            const result = withDb(fn);
            lastLoggedError = '';
            return result;
        } catch (error) {
            const message = String(error?.message ?? error);
            if (message !== lastLoggedError) {
                lastLoggedError = message;
                logLine(scope, `网关库只读失败：${message}`);
            }
            return null;
        }
    }

    return { withDb, readOrNull, dbFile };
}

/**
 * 美元兑人民币汇率：读路由配置 routing.usdCny（管理台「运行参数」可改），
 * 非法值回落 7.1。历史日行的 cost_cny 在同步当时折算并冻结，之后改汇率不重算。
 *
 * @param {object} config 运行时配置
 */
export function usdCnyRate(config) {
    const rate = Number(config?.routing?.usdCny);
    return Number.isFinite(rate) && rate > 0 ? rate : 7.1;
}

/**
 * 美元 → 人民币（元），圆到 6 位小数；usd 为 null 或汇率非法时返回 null。
 *
 * @param {number|null|undefined} usd 美元金额
 * @param {number} rate 美元兑人民币汇率
 */
export function toCny(usd, rate) {
    if (usd === null || usd === undefined) {
        return null;
    }
    const value = Number(usd);
    const usdRate = Number(rate);
    if (!Number.isFinite(value) || !Number.isFinite(usdRate) || usdRate <= 0) {
        return null;
    }
    return Math.round(value * usdRate * 1e6) / 1e6;
}

/**
 * 聚合速度（输出 token ÷ 生成秒，1 位小数）：两笔先合计再相除，不对行级比率平均。
 * 任一为 0 返回 null（页面写「—」）。
 *
 * @param {number} genMsSum 生成耗时合计（毫秒）
 * @param {number} genCompletion 有效输出 token 合计
 */
export function sumSpeed(genMsSum, genCompletion) {
    const ms = Number(genMsSum);
    const tokens = Number(genCompletion);
    return ms > 0 && tokens > 0 ? Math.round((tokens / (ms / 1000)) * 10) / 10 : null;
}
