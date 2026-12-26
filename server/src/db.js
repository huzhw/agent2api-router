import mysql from 'mysql2/promise';
import { logLine } from './config.js';

/**
 * MySQL 连接与表结构。
 *
 * 连接参数来自 server/config.json 的 db 段（本地文件，gitignore）：
 * host / port / user / password / database。
 * 路由自己的表统一 router_ 前缀；消耗账本 / 明细归档三张 agent2api_* 表由
 * ledger.js / requestArchive.js 自己建（同库不同表，不碰面板的其余表）。
 */

/** 建表语句：首次启动自动补齐，重复执行无副作用。 */
const TABLE_DDL = [
    `CREATE TABLE IF NOT EXISTS router_setting (
        k VARCHAR(64) NOT NULL PRIMARY KEY,
        v_json JSON NOT NULL,
        updated_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

    `CREATE TABLE IF NOT EXISTS router_tier (
        id VARCHAR(40) NOT NULL PRIMARY KEY,
        sort_no INT NOT NULL,
        label VARCHAR(64) NOT NULL,
        context_tokens INT NOT NULL,
        output_tokens INT NOT NULL,
        enter_text VARCHAR(500) NOT NULL,
        INDEX idx_router_tier_sort (sort_no)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

    `CREATE TABLE IF NOT EXISTS router_model_tier (
        provider VARCHAR(64) NOT NULL,
        model VARCHAR(160) NOT NULL,
        tier_no INT NOT NULL,
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (provider, model)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

    `CREATE TABLE IF NOT EXISTS router_meta (
        id TINYINT NOT NULL PRIMARY KEY,
        revision INT NOT NULL DEFAULT 0,
        updated_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

    // 按渠道（族）的并发上限覆盖：一行一个族键，max_in_flight = 该族同时处理几个请求。
    // 键存**族键**（不是裸渠道 id）：处理中计数按族记（channelState 的 familyKey），
    // 按裸渠道 id 存会让同族两个渠道各配一份，实际并发 = 各份之和，配置会骗人。
    // 没配的族回落全局 routing.maxInFlightPerChannel（老行为不变）。
    `CREATE TABLE IF NOT EXISTS router_channel_limit (
        channel_key VARCHAR(64) NOT NULL PRIMARY KEY COMMENT '族键（如 workbuddy）',
        max_in_flight INT NOT NULL COMMENT '该族同时处理的请求数上限',
        updated_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

    // 任务失败台账：一行一个故障事件，按接入（access_id）+ 任务（task）区分。
    // 多接入之后同名任务会各有一份，access_id 就是区分维度；NULL 只可能是加列之前的历史行，
    // 读侧按 Agent2API 兜底（只读，不回写）。
    `CREATE TABLE IF NOT EXISTS router_task_fail (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        task VARCHAR(64) NOT NULL,
        access_id VARCHAR(32) NULL COMMENT '接入 id（agent2api / zcode2api …）；NULL = 加列前的历史行',
        message VARCHAR(1000) NOT NULL,
        at DATETIME NOT NULL,
        INDEX idx_router_task_fail (task, at),
        INDEX idx_router_task_fail_access (access_id, at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

    // AIHOT 榜单模型表（2026-12-07 加）：任务 13 每天抓 Markdown 榜单后整表刷新。
    // 口径是「有啥存啥」：榜单有的列全存，价格能拆成数字就拆，拆不出留 NULL；
    // 缓存命中价榜单列表页没有，从模型详情页补，补不到就留 NULL（绝不补 0）。
    `CREATE TABLE IF NOT EXISTS router_aihot_model (
        model_key VARCHAR(160) NOT NULL COMMENT '归一化模型名(小写去符号,匹配用)',
        model VARCHAR(160) NOT NULL COMMENT '榜单原始模型名',
        vendor VARCHAR(64) NOT NULL DEFAULT '' COMMENT '厂商',
        rank_no INT DEFAULT NULL COMMENT '综合榜名次',
        score DECIMAL(6,2) DEFAULT NULL COMMENT 'AIHOT 综合评分',
        coding DECIMAL(6,2) DEFAULT NULL COMMENT '编程分类分',
        reasoning DECIMAL(6,2) DEFAULT NULL COMMENT '科研分类分',
        professional DECIMAL(6,2) DEFAULT NULL COMMENT '专业办公分类分',
        knowledge DECIMAL(6,2) DEFAULT NULL COMMENT '知识问答分类分',
        released VARCHAR(32) NOT NULL DEFAULT '' COMMENT '上线日期(榜单原文)',
        price_text VARCHAR(255) NOT NULL DEFAULT '' COMMENT '官方 API 价格原文',
        input_cny DECIMAL(12,4) DEFAULT NULL COMMENT '输入价(元/百万 token)',
        output_cny DECIMAL(12,4) DEFAULT NULL COMMENT '输出价(元/百万 token)',
        cache_cny DECIMAL(12,4) DEFAULT NULL COMMENT '缓存命中价(元/百万 token);详情页没有就 NULL',
        price_note VARCHAR(500) NOT NULL DEFAULT '' COMMENT '详情页价格说明(峰谷等)',
        source_url VARCHAR(255) NOT NULL DEFAULT '' COMMENT '详情页地址',
        raw_json JSON DEFAULT NULL COMMENT '榜单行原文(有啥存啥)',
        snapshot_date DATE NOT NULL COMMENT '快照日期',
        fetched_at DATETIME NOT NULL COMMENT '抓取时刻',
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (model_key),
        KEY idx_aihot_rank (rank_no)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

    // 原始 Markdown 存档（2026-12-07 加）：5 个榜每天各一行，字段变了不用重抓。
    `CREATE TABLE IF NOT EXISTS router_aihot_md (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        board VARCHAR(24) NOT NULL COMMENT 'overall/coding/reasoning/professional/knowledge',
        snapshot_date DATE NOT NULL COMMENT '快照日期',
        raw_md LONGTEXT NOT NULL COMMENT 'Markdown 原文',
        fetched_at DATETIME NOT NULL,
        UNIQUE KEY uk_aihot_board_day (board, snapshot_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

    // Router 自动停用名单（2026-12-11 加）：条目级熔断升级到第 2 级后写一行，
    // 调度器不再选这个「渠道 × 模型」，直到人工恢复（管理台「渠道专属失败」页）。
    // 只停 Router 自己的选路，不写网关模型启停 —— 误判可逆、不扩网关写入口。
    `CREATE TABLE IF NOT EXISTS router_model_disable (
        provider VARCHAR(128) NOT NULL COMMENT '复合渠道键（接入id::渠道id）',
        model VARCHAR(160) NOT NULL COMMENT '上游模型 id',
        reason VARCHAR(500) NOT NULL DEFAULT '' COMMENT '停用原因（人话）',
        hits INT NOT NULL DEFAULT 0 COMMENT '触发时的窗口内命中次数',
        accounts INT NOT NULL DEFAULT 0 COMMENT '触发时涉及的不同账号数',
        trips INT NOT NULL DEFAULT 0 COMMENT '触发时的熔断次数',
        disabled_at DATETIME NOT NULL COMMENT '停用时刻',
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (provider, model)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
];

/**
 * 任务失败台账补「接入列」的迁移（幂等，可重复执行）。
 *
 * 为什么需要：`CREATE TABLE IF NOT EXISTS` 只在表不存在时建表，本机是现网库，
 * 表早就建好了 —— 改 DDL 不会给已有表加列，读侧就会一直报 Unknown column。
 * 所以这里按 information_schema 现查现补：缺列补列、缺索引补索引，已有的跳过。
 *
 * 失败只记日志、不抛错：补列是为了「新功能可用」，不能因为它把整个启动挡在门外
 * （降级后任务失败台账写不进去，但代理与其它表照跑）。
 *
 * @param {object} options 依赖注入（测试传假的 query 即可，不连真库）
 * @param {Function} options.query 形如 pool.query 的执行器，返回 [rows]
 * @param {string} options.database 库名（information_schema 过滤用）
 * @param {Function} [options.log] 日志函数，缺省走 config.logLine
 * @returns {Promise<{columnAdded: boolean, indexAdded: boolean, error?: string}>} 本次实际补了什么
 */
export async function ensureTaskFailAccessColumn({ query, database, log = logLine } = {}) {
    const table = 'router_task_fail';
    const result = { columnAdded: false, indexAdded: false };
    try {
        // ① 列：缺 access_id 才补，放在 task 之后（与建表语句的顺序一致）
        const [columnRows] = await query(
            `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
            [database, table]
        );
        const columnNames = new Set(
            (columnRows ?? []).map(row => String(row?.name ?? row?.COLUMN_NAME ?? '').toLowerCase())
        );
        if (!columnNames.has('access_id')) {
            await query(
                `ALTER TABLE ${table}
                 ADD COLUMN access_id VARCHAR(32) NULL
                 COMMENT '接入 id（agent2api / zcode2api …）；NULL = 加列前的历史行'
                 AFTER task`
            );
            result.columnAdded = true;
            log('config', `任务失败台账已补列 access_id（${database}.${table}）`);
        }

        // ② 索引：按接入 + 时间查最近失败，缺索引会全表扫
        const [indexRows] = await query(
            `SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
            [database, table]
        );
        const indexNames = new Set(
            (indexRows ?? []).map(row => String(row?.name ?? row?.INDEX_NAME ?? '').toLowerCase())
        );
        if (!indexNames.has('idx_router_task_fail_access')) {
            await query(`ALTER TABLE ${table} ADD INDEX idx_router_task_fail_access (access_id, at)`);
            result.indexAdded = true;
            log('config', `任务失败台账已补索引 idx_router_task_fail_access（${database}.${table}）`);
        }
        return result;
    } catch (error) {
        result.error = error.message;
        log('config', `任务失败台账补列失败（不影响启动，台账可能写不进）：${error.message}`);
        return result;
    }
}

/**
 * 幂等补列（2026-12-11 加，AIHOT 成本列用）。
 *
 * MySQL 不支持 `ADD COLUMN IF NOT EXISTS`，所以按 information_schema 现查现补：
 * 缺哪列补哪列，已有的跳过。建表语句（CREATE TABLE IF NOT EXISTS）只管新库，
 * 现网库早就建好 —— 改 DDL 不会给已有表加列，读写侧就会一直报 Unknown column。
 *
 * 失败直接抛给调用方：这几列是成本写入的前提，补不上就该让同步报错，
 * 而不是让 INSERT 带着不存在的列一路失败（那更难看）。
 *
 * @param {object} options
 * @param {Function} options.query 形如 pool.query 的执行器，返回 [rows]
 * @param {string} options.database 库名（information_schema 过滤用）
 * @param {string} options.table 表名
 * @param {Array<{name: string, ddl: string}>} options.columns 缺列时的 ALTER 语句
 * @returns {Promise<string[]>} 本次实际补上的列名
 */
export async function ensureTableColumns({ query, database, table, columns = [] } = {}) {
    const [columnRows] = await query(
        `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
        [database, table]
    );
    const have = new Set(
        (columnRows ?? []).map(row => String(row?.name ?? row?.COLUMN_NAME ?? '').toLowerCase())
    );
    const added = [];
    for (const column of columns) {
        if (have.has(String(column.name).toLowerCase())) {
            continue;
        }
        await query(column.ddl);
        added.push(column.name);
    }
    return added;
}

/**
 * 统一查询包装：执行一条 SQL 并返回行数组。
 *
 * mysql2 的 pool.query 返回 [rows, fields]，各调用方只关心 rows ——
 * 原先 appSettings / configHistory / aihotCost / ledger / ledgerZcode2api /
 * requestArchive 各写了一个「const [rows] = await pool.query(...); return rows」
 * 的小包装，这里收敛成一份。连接池仍由各模块自建自管，这里只做解包、不建池。
 *
 * @param {object} pool MySQL 连接池（mysql2/promise 的 Pool）
 * @param {string} sql SQL 语句（可带 ? 占位符）
 * @param {Array} [params] 占位符参数
 * @returns {Promise<Array>} 结果行数组
 */
export async function queryRows(pool, sql, params = []) {
    const [rows] = await pool.query(sql, params);
    return rows;
}

/**
 * 统一写入包装：执行 INSERT / UPDATE / DELETE / DDL 并返回结果对象
 * （affectedRows / insertId 等，即 mysql2 的 ResultSetHeader）。
 * 与 queryRows 配对：那边取 [rows]，这边取 [result]。
 *
 * @param {object} pool MySQL 连接池
 * @param {string} sql SQL 语句
 * @param {Array} [params] 占位符参数
 * @returns {Promise<object>} mysql2 的执行结果对象
 */
export async function execSql(pool, sql, params = []) {
    const [result] = await pool.query(sql, params);
    return result;
}

/**
 * 创建连接池。连不上不会在这里抛错（惰性连接），
 * 第一次查询（ensureSchema）才会暴露数据库不可用。
 */
export function createDb(config) {
    const dbConfig = config.db ?? {};
    const pool = mysql.createPool({
        host: dbConfig.host ?? '127.0.0.1',
        port: Number(dbConfig.port ?? 13306),
        user: dbConfig.user ?? 'root',
        password: dbConfig.password ?? '',
        database: dbConfig.database ?? 'daily_panel',
        waitForConnections: true,
        connectionLimit: 5,
        connectTimeout: 4000,
        charset: 'utf8mb4'
    });

    /**
     * 补表：缺的表一次建齐，再对已有表做幂等补列。
     * 建表必须先跑：information_schema 查不到表时补列会走「列不存在」分支。
     */
    async function ensureSchema() {
        for (const ddl of TABLE_DDL) {
            await pool.query(ddl);
        }
        await ensureTaskFailAccessColumn({
            query: (sql, params) => pool.query(sql, params),
            database: dbConfig.database ?? 'daily_panel',
            log: logLine
        });
    }

    return { pool, ensureSchema };
}
