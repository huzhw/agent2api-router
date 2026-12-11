/**
 * Router 自动停用名单：条目级熔断升级到第 2 级后，把「渠道 × 模型」记进这张名单，
 * 调度器不再选它，直到人工恢复。
 *
 * 为什么停在 Router 自己这一层（2026-12-11 架构师确认的口径）：
 * - 不写网关的模型启停 —— 误判一次就把好模型在网关侧永久关掉，得人工去网关启用、
 *   还得把池成员加回来；Router 侧名单可一键恢复，也不扩网关写入口；
 * - 落 MySQL（router_model_disable）：重启不丢，管理台能列出来。
 *
 * 读路径是同步的（调度器选路不能 await）：内存里一张缓存表，写操作落库后更新缓存；
 * 启动时 init() 全量载入。没配连接池（单测 / 库不可用）时退化成纯内存，
 * 停用只在本次进程内有效，不会把选路带挂。
 */

import { logLine as defaultLogLine } from './config.js';

/** 名单行的缓存键：渠道键原样、模型名小写（与网关目录的归一化口径一致）。 */
function keyOf(provider, model) {
    return `${String(provider ?? '')}\u0000${String(model ?? '').toLowerCase()}`;
}

/** Date → MySQL DATETIME 字符串（本机时区，与 routingStore 同口径）。 */
function toSqlTime(value) {
    return new Date(value).toLocaleString('sv-SE').replace('T', ' ');
}

/**
 * 建一个停用名单。
 *
 * @param {object} [options]
 * @param {object|null} [options.pool] mysql2 连接池；不给则纯内存
 * @param {Function|null} [options.logLine] 日志函数，缺省 config.logLine
 * @returns {object} { configure, init, isDisabled, disable, restore, list }
 */
export function createModelDisableStore({ pool = null, logLine = defaultLogLine } = {}) {
    /** 缓存键 → 行（provider / model / reason / hits / accounts / trips / disabledAt） */
    const cache = new Map();
    let db = pool;
    let log = logLine;
    let loaded = false;
    let onDisable = null;

    /**
     * 补连接参数（进程内共用的那份实例由 index.js 启动时调一次）。
     * 只换依赖、不动已有缓存。
     */
    function configure({ pool: nextPool = null, logLine: nextLog = null, onDisable: nextOnDisable = null } = {}) {
        db = nextPool ?? db;
        if (typeof nextLog === 'function') {
            log = nextLog;
        }
        if (typeof nextOnDisable === 'function') {
            onDisable = nextOnDisable;
        }
    }

    /**
     * 启动时全量载入。库读失败只记日志：名单读不到就按「没停用任何条目」放行，
     * 不能因为一张辅助表把启动带挂。
     *
     * @returns {Promise<number>} 载入的条数
     */
    async function init() {
        if (!db) {
            loaded = true;
            return cache.size;
        }
        try {
            const [rows] = await db.query(
                'SELECT provider, model, reason, hits, accounts, trips, disabled_at FROM router_model_disable'
            );
            cache.clear();
            for (const row of rows ?? []) {
                cache.set(keyOf(row.provider, row.model), {
                    provider: String(row.provider ?? ''),
                    model: String(row.model ?? ''),
                    reason: String(row.reason ?? ''),
                    hits: Number(row.hits) || 0,
                    accounts: Number(row.accounts) || 0,
                    trips: Number(row.trips) || 0,
                    disabledAt: row.disabled_at instanceof Date ? row.disabled_at.getTime() : Date.parse(String(row.disabled_at)) || Date.now()
                });
            }
            loaded = true;
            log('fuse', `自动停用名单载入：${cache.size} 条`);
            return cache.size;
        } catch (error) {
            log('fuse', `自动停用名单读取失败（按无停用放行）：${error?.message || String(error)}`);
            loaded = true;
            return cache.size;
        }
    }

    /** 该「渠道 × 模型」是否已被自动停用（同步读缓存）。 */
    function isDisabled(provider, model) {
        return cache.has(keyOf(provider, model));
    }

    /**
     * 停用一个条目（熔断第 2 级触发时调用）。缓存先写、落库后补：
     * 落库失败只记日志，进程内照常生效。
     *
     * @param {object} input
     * @param {string} input.provider 复合渠道键
     * @param {string} input.model 上游模型 id
     * @param {string} [input.reason] 停用原因（人话）
     * @param {number} [input.hits] 触发时的窗口内命中次数
     * @param {number} [input.accounts] 触发时涉及的不同账号数
     * @param {number} [input.trips] 触发时的熔断次数
     * @returns {Promise<boolean>} 是否落库成功
     */
    async function disable({ provider, model, reason = '', hits = 0, accounts = 0, trips = 0 } = {}) {
        if (!provider || !model) {
            return false;
        }
        const now = Date.now();
        const row = {
            provider: String(provider),
            model: String(model),
            reason: String(reason ?? ''),
            hits: Number(hits) || 0,
            accounts: Number(accounts) || 0,
            trips: Number(trips) || 0,
            disabledAt: now
        };
        cache.set(keyOf(provider, model), row);
        // 停用事件顺手记一笔（index.js 接到失败台账）：页面告警抽屉读它
        if (typeof onDisable === 'function') {
            try {
                onDisable(row);
            } catch (error) {
                log('fuse', `自动停用回调失败：${error?.message || String(error)}`);
            }
        }
        if (!db) {
            return false;
        }
        try {
            await db.query(
                `INSERT INTO router_model_disable
                    (provider, model, reason, hits, accounts, trips, disabled_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    reason = VALUES(reason), hits = VALUES(hits), accounts = VALUES(accounts),
                    trips = VALUES(trips), updated_at = VALUES(updated_at)`,
                [
                    String(provider),
                    String(model),
                    String(reason ?? '').slice(0, 500),
                    Number(hits) || 0,
                    Number(accounts) || 0,
                    Number(trips) || 0,
                    toSqlTime(now),
                    toSqlTime(now)
                ]
            );
            return true;
        } catch (error) {
            log('fuse', `自动停用落库失败（进程内仍生效）：${provider} ${model}：${error?.message || String(error)}`);
            return false;
        }
    }

    /**
     * 人工恢复一个条目（管理台按钮）。缓存先删、落库后补。
     *
     * @returns {Promise<boolean>} 是否落库成功
     */
    async function restore(provider, model) {
        if (!provider || !model) {
            return false;
        }
        cache.delete(keyOf(provider, model));
        if (!db) {
            return false;
        }
        try {
            await db.query('DELETE FROM router_model_disable WHERE provider = ? AND model = ?', [String(provider), String(model)]);
            return true;
        } catch (error) {
            log('fuse', `恢复自动停用落库失败（进程内已恢复）：${provider} ${model}：${error?.message || String(error)}`);
            return false;
        }
    }

    /** 当前名单（新的在前），给管理台展示。 */
    function list() {
        return [...cache.values()].sort((left, right) => right.disabledAt - left.disabledAt);
    }

    /** 名单是否已载入过（没载入过说明启动流程没跑到，页面可提示）。 */
    function isLoaded() {
        return loaded;
    }

    return { configure, init, isDisabled, disable, restore, list, isLoaded };
}

/** 进程内共用的名单（scheduler / proxy 直接读它；index.js 启动时 configure + init）。 */
export const modelDisableStore = createModelDisableStore();
