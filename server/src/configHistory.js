/**
 * 配置变更历史：每次保存路由配置前留一份整份快照，给「改错了能回滚」兜底。
 *
 * 为什么必须存整份而不是 diff：
 *   保存逻辑是「DELETE 三张表 + 重写」（routingStore.save），旧值当场就没了；
 *   diff 只能告诉人「哪一行变了」，但回滚需要能完整还原当时的全量配置。
 *   整份 JSON 序列化后一般 20~60 KB，留 100 版约几 MB，可接受。
 *
 * 清理策略：保留最近 100 版 + 90 天；超出的按时间从旧往新删。
 *
 * 红线：写历史绝不影响主保存 —— 全程 try/catch，失败只记日志。
 */
import { createDb, queryRows, execSql } from './db.js';

const KEEP_VERSIONS = 100;
const KEEP_DAYS = 90;

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS router_config_history (
  id          BIGINT UNSIGNED AUTO_INCREMENT COMMENT '主键',
  revision    INT NOT NULL COMMENT '保存后的配置版本号',
  snapshot    MEDIUMTEXT NOT NULL COMMENT '整份 routing 配置(JSON)',
  summary     VARCHAR(500) DEFAULT NULL COMMENT '一句话摘要(改了哪些键)',
  source      VARCHAR(32) NOT NULL DEFAULT 'panel' COMMENT '来源:panel=页面保存 / rollback=回滚 / seed=首启灌种子',
  changed_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '变更时间',
  PRIMARY KEY (id),
  KEY idx_rev (revision),
  KEY idx_time (changed_at)
) ENGINE=InnoDB COMMENT='路由配置变更历史(每次保存一份整份快照)'`;

let pool = null;
function getPool(config) {
    if (!pool) pool = createDb(config).pool;
    return pool;
}
/** 统一查询：返回行数组（解包收敛进 db.js 的 queryRows） */
async function query(config, sql, params) {
    return queryRows(getPool(config), sql, params);
}
/** 统一写入：返回结果对象（解包收敛进 db.js 的 execSql） */
async function exec(config, sql, params) {
    return execSql(getPool(config), sql, params);
}

/** 建表（幂等）+ 清理超期与超量 */
export async function initConfigHistory(config) {
    await exec(config, CREATE_SQL);
    await exec(
        config,
        'DELETE FROM router_config_history WHERE changed_at < DATE_SUB(NOW(), INTERVAL ? DAY)',
        [KEEP_DAYS]
    ).catch(() => {});
    await exec(
        config,
        `DELETE h FROM router_config_history h
          JOIN (SELECT id FROM router_config_history ORDER BY id DESC LIMIT 1 OFFSET ?) t
            ON h.id <= t.id`,
        [KEEP_VERSIONS]
    ).catch(() => {});
}

/**
 * 稳定序列化：键按字典序递归排序后再 stringify。
 * 用途只限「种子快照去重」的相等判断 —— 启动载入的 routing 与页面保存回写的
 * 对象键序可能不同，直接比原始 JSON 串会误判成「配置变了」。
 * 落库仍存原始 stringify（保留原键序，人看详情时顺眼）。
 */
function stableStringify(value) {
    if (Array.isArray(value)) {
        return `[${value.map(stableStringify).join(',')}]`;
    }
    if (value && typeof value === 'object') {
        const keys = Object.keys(value).sort();
        return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

/**
 * 记一版快照。调用方在真正写库之前调它（传的是「即将保存的」配置），
 * 这样历史里存的是「每次保存后的状态」，回滚时直接把某版快照再保存一次即可。
 * @param {object} config 全局配置（含 db 连接信息）
 * @param {object} routing 即将保存的 routing
 * @param {number} revision 保存后的版本号
 * @param {string} source 'panel' | 'rollback' | 'seed'
 * @param {string} [summary] 摘要
 */
export async function recordConfigSnapshot(config, routing, revision, source = 'panel', summary = '') {
    try {
        const snapshot = JSON.stringify(routing);
        // 启动种子快照去重：重启一次记一条会把列表刷满「启动种子快照」，
        // 与最近一版内容一致时不再记（配置真变了才有意义）。
        // 比较走 stableStringify：键序不同但内容相同不算变化。
        if (source === 'seed') {
            const rows = await query(
                config,
                'SELECT snapshot FROM router_config_history ORDER BY id DESC LIMIT 1'
            );
            if (rows.length > 0) {
                let same = false;
                try {
                    same = stableStringify(JSON.parse(rows[0].snapshot)) === stableStringify(routing);
                } catch {
                    same = false;
                }
                if (same) {
                    return;
                }
            }
        }
        await exec(
            config,
            'INSERT INTO router_config_history (revision, snapshot, summary, source) VALUES (?, ?, ?, ?)',
            [revision, snapshot, summary ? String(summary).slice(0, 500) : null, source]
        );
    } catch {
        // 历史写失败不影响主保存
    }
}

/** 读历史列表（不含快照本体，省流量） */
export async function listConfigHistory(config, limit = 50) {
    const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const rows = await query(
        config,
        `SELECT id, revision, summary, source,
                DATE_FORMAT(changed_at, '%Y-%m-%d %H:%i:%s') AS changedAt
           FROM router_config_history ORDER BY id DESC LIMIT ?`,
        [n]
    );
    return { items: rows, keepVersions: KEEP_VERSIONS, keepDays: KEEP_DAYS };
}

/** 读某一版的完整快照（回滚与 diff 用） */
export async function getConfigSnapshot(config, id) {
    const rows = await query(config, 'SELECT id, revision, snapshot, source, DATE_FORMAT(changed_at, \'%Y-%m-%d %H:%i:%s\') AS changedAt FROM router_config_history WHERE id = ?', [id]);
    if (!rows.length) return null;
    const row = rows[0];
    let routing = null;
    try {
        routing = JSON.parse(row.snapshot);
    } catch {
        return null;
    }
    return { id: row.id, revision: row.revision, source: row.source, changedAt: row.changedAt, routing };
}

/**
 * 两版配置的差异摘要：只比顶层键与 JSON 块，够页面「这一版改了什么」用。
 * @returns {Array<{key: string, before: *, after: *}>}
 */
export function diffRouting(before, after) {
    const out = [];
    const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
    for (const key of keys) {
        const a = JSON.stringify(before?.[key] ?? null);
        const b = JSON.stringify(after?.[key] ?? null);
        if (a !== b) out.push({ key, before: before?.[key] ?? null, after: after?.[key] ?? null });
    }
    return out;
}
