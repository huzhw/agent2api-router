import mysql from 'mysql2/promise';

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

    `CREATE TABLE IF NOT EXISTS router_task_fail (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        task VARCHAR(64) NOT NULL,
        message VARCHAR(1000) NOT NULL,
        at DATETIME NOT NULL,
        INDEX idx_router_task_fail (task, at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
];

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

    /** 补表：四张表都不存在时一次建齐。 */
    async function ensureSchema() {
        for (const ddl of TABLE_DDL) {
            await pool.query(ddl);
        }
    }

    return { pool, ensureSchema };
}
