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
