/**
 * 配置文件组配置的数据库覆盖（sync / ledger / archive / externalInflight 等 10 组）。
 *
 * 为什么要这张表：
 *   这些组原来只从 server/config.json 读、改完必须重启，其中 sync 组 21 个键
 *   直接影响线上行为（池自动维护、价格上限、排除名单），却连页面都看不到。
 *   现在它们和 routing 一样可以存库、页面可改、保存即生效。
 *
 * 三层优先级（与 config.js 的 loadConfig 对齐）：
 *   DEFAULTS（代码内置） < config.json（本地文件） < router_app_setting（页面改的值）
 *   这样：没配过的机器行为不变；改过 config.json 的老用户，文件值仍然生效（灌种子时写进库）；
 *   页面改过之后以库为准，重启也不回退。
 *
 * 红线：
 *   · 敏感项（密码 / token / 密钥）**不入库**，只在文件里；这里只存非敏感配置
 *   · 建表 / 读写失败一律不阻断启动：降级用 config.json + 默认值，与原来一致
 */
import { createDb, queryRows, execSql } from './db.js';
import { CONFIG_SCHEMA, SCHEMA_BY_KEY } from './configSchema.js';

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS router_app_setting (
  k           VARCHAR(80) NOT NULL COMMENT '配置键(点路径,如 sync.accountsIntervalSec)',
  v_json      TEXT NOT NULL COMMENT '值(JSON 编码:数字/布尔/字符串/数组都走它)',
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (k)
) ENGINE=InnoDB COMMENT='文件组配置的页面覆盖值(空表=全用 config.json 与默认值)'`;

/** 敏感项白名单：这些键即使出现在 schema 里也不入库（当前 schema 未收录，留作护栏） */
const SENSITIVE_PATTERN = /(password|token|secret|apikey|apiKey)/i;

/**
 * 连接池：本模块自带一个（db.js 不导出裸 query，各模块各持一个 pool 是项目现有做法，
 * 见 routingStore.js:501）。首次用到时才建，避免模块加载顺序问题。
 */
let pool = null;
function getPool(config) {
    if (!pool) pool = createDb(config).pool;
    return pool;
}

/** 统一查询：返回行数组（解包收敛进 db.js 的 queryRows，本模块只注入自己的池） */
async function query(config, sql, params) {
    return queryRows(getPool(config), sql, params);
}

/** 统一写入：返回 affectedRows（解包收敛进 db.js 的 execSql） */
async function exec(config, sql, params) {
    return execSql(getPool(config), sql, params);
}

/** 建表（幂等） */
export async function initAppSettings(config) {
    await exec(config, CREATE_SQL);
}

/**
 * 读全部覆盖值，返回 { 'sync.accountsIntervalSec': 15, ... }
 * 读失败返回空对象（降级用默认值），不抛错。
 */
export async function loadAppSettings(config) {
    try {
        const rows = await query(config, 'SELECT k, v_json FROM router_app_setting');
        const out = {};
        for (const row of rows) {
            const item = SCHEMA_BY_KEY.get(row.k);
            // 表里有但 schema 里没有的键（历史残留 / 手写脏数据）：忽略，不进内存
            if (!item) continue;
            try {
                out[row.k] = JSON.parse(row.v_json);
            } catch {
                // 单条坏值只跳过这一条，其余照用
            }
        }
        return out;
    } catch {
        return {};
    }
}

/** 把点路径的值写进嵌套对象（如 sync.accountsIntervalSec → obj.sync.accountsIntervalSec） */
export function applyPath(target, path, value) {
    const parts = path.split('.');
    let cur = target;
    for (let i = 0; i < parts.length - 1; i += 1) {
        const key = parts[i];
        if (!cur[key] || typeof cur[key] !== 'object') cur[key] = {};
        cur = cur[key];
    }
    cur[parts[parts.length - 1]] = value;
}

/** 从嵌套对象读点路径的值 */
export function readPath(target, path) {
    const parts = path.split('.');
    let cur = target;
    for (const key of parts) {
        if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
        cur = cur[key];
    }
    return cur;
}

/**
 * 首启灌种子：库里没有任何覆盖值、而 config.json 里配过这一组时，把文件值写进库。
 * 目的：老用户改过的 config.json 不会因为「库是空的」而突然回落到默认值。
 * @param {object} fileConfig 合并后的 config（含 config.json 的值）
 * @returns {Promise<number>} 灌了几条
 */
export async function seedFromFile(config, fileConfig) {
    const existing = await query(config, 'SELECT COUNT(*) AS n FROM router_app_setting').catch(() => [{ n: 1 }]);
    if (Number(existing[0]?.n ?? 0) > 0) return 0;
    let count = 0;
    for (const item of CONFIG_SCHEMA) {
        if (item.scope === 'routing') continue; // routing 组走原有 router_setting
        if (SENSITIVE_PATTERN.test(item.key)) continue;
        const fileValue = readPath(fileConfig, item.key);
        // 与出厂默认一致的不灌（省得表里全是默认值，看不出哪些是真改过的）
        if (fileValue === undefined || JSON.stringify(fileValue) === JSON.stringify(item.default)) continue;
        try {
            await exec(config, 'INSERT INTO router_app_setting (k, v_json) VALUES (?, ?)', [item.key, JSON.stringify(fileValue)]);
            count += 1;
        } catch {
            // 单条写失败不影响其它
        }
    }
    return count;
}

/**
 * 校验并保存单个配置项。
 * @param {string} key 点路径
 * @param {*} rawValue 页面提交的值
 * @returns {Promise<{ok: boolean, message?: string, value?: *}>}
 */
export async function saveAppSetting(config, key, rawValue) {
    const item = SCHEMA_BY_KEY.get(key);
    if (!item) return { ok: false, message: `未知配置键：${key}` };
    if (item.scope === 'routing') {
        return { ok: false, message: `${key} 属于路由配置，请走 /api/router/config 保存` };
    }
    if (SENSITIVE_PATTERN.test(key)) {
        return { ok: false, message: '敏感项只能在 server/config.json 里改（不入库）' };
    }
    const v = validateItem(item, rawValue);
    if (!v.ok) return v;
    try {
        await exec(
            config,
            `INSERT INTO router_app_setting (k, v_json) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE v_json = VALUES(v_json)`,
            [key, JSON.stringify(v.value)]
        );
        return { ok: true, value: v.value };
    } catch (error) {
        return { ok: false, message: `写库失败：${error.message}` };
    }
}

/** 恢复默认：删掉覆盖行，让 config.json / DEFAULTS 重新生效 */
export async function resetAppSetting(config, key) {
    const item = SCHEMA_BY_KEY.get(key);
    if (!item) return { ok: false, message: `未知配置键：${key}` };
    try {
        await exec(config, 'DELETE FROM router_app_setting WHERE k = ?', [key]);
        return { ok: true, value: item.default };
    } catch (error) {
        return { ok: false, message: `删行失败：${error.message}` };
    }
}

/**
 * 单值校验：按 schema 的 type / min / max / options 收口。
 * 与 syscfg 那套（面板项目）同思路，但这里只覆盖本项目的 8 种类型。
 */
export function validateItem(item, rawValue) {
    const type = item.type;
    if (type === 'bool') {
        // 布尔只收真正的布尔与 'true'/'false'：页面开关送的是布尔，配置文件里是布尔
        if (typeof rawValue === 'boolean') return { ok: true, value: rawValue };
        if (rawValue === 'true') return { ok: true, value: true };
        if (rawValue === 'false') return { ok: true, value: false };
        return { ok: false, message: '这一项只能是开或关' };
    }
    if (type === 'int' || type === 'float') {
        const text = String(rawValue ?? '').trim();
        if (text === '') return { ok: false, message: '这一项不能为空' };
        const num = type === 'int' ? Number.parseInt(text, 10) : Number.parseFloat(text);
        if (!Number.isFinite(num)) return { ok: false, message: `要填数字，当前是「${text}」` };
        if (type === 'int' && !Number.isInteger(num)) return { ok: false, message: '这一项只能是整数' };
        if (item.min !== undefined && num < item.min) {
            return { ok: false, message: `不能小于 ${item.min}（当前 ${num}）` };
        }
        if (item.max !== undefined && num > item.max) {
            return { ok: false, message: `不能大于 ${item.max}（当前 ${num}）` };
        }
        return { ok: true, value: num };
    }
    if (type === 'time') {
        const text = String(rawValue ?? '').trim();
        if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(text)) {
            return { ok: false, message: '时刻要写成 HH:MM（24 小时制，如 04:10）' };
        }
        return { ok: true, value: text };
    }
    if (type === 'list') {
        const arr = Array.isArray(rawValue)
            ? rawValue.map((s) => String(s).trim()).filter(Boolean)
            : String(rawValue ?? '').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
        return { ok: true, value: [...new Set(arr)] };
    }
    if (type === 'select') {
        const allowed = (item.options || []).map((o) => String(o[0]));
        const text = String(rawValue ?? '');
        if (allowed.length && !allowed.includes(text)) {
            return { ok: false, message: `只能选：${allowed.join(' / ')}` };
        }
        return { ok: true, value: text };
    }
    if (type === 'json') {
        if (rawValue && typeof rawValue === 'object') return { ok: true, value: rawValue };
        try {
            return { ok: true, value: JSON.parse(String(rawValue ?? 'null')) };
        } catch {
            return { ok: false, message: 'JSON 格式不对' };
        }
    }
    // string
    return { ok: true, value: String(rawValue ?? '') };
}

/**
 * 页面用：把 schema + 当前生效值 + 覆盖状态拼成清单。
 * @param {object} effectiveConfig 当前生效的 config（含文件值 + 库覆盖）
 * @param {object} overrides 库里的覆盖值
 */
export function listAppSettings(effectiveConfig, overrides) {
    const groups = [];
    const items = [];
    for (const item of CONFIG_SCHEMA) {
        if (item.scope === 'routing') continue; // 这 7 个走 PolicyParams
        const effective = readPath(effectiveConfig, item.key);
        const overridden = Object.prototype.hasOwnProperty.call(overrides, item.key);
        items.push({
            key: item.key,
            group: item.group,
            label: item.label,
            type: item.type,
            desc: item.desc,
            options: item.options || null,
            min: item.min ?? null,
            max: item.max ?? null,
            default: item.default,
            applyMode: item.applyMode,
            risk: item.risk || null,
            sensitive: item.sensitive === true,
            value: effective,
            overridden
        });
        if (!groups.includes(item.group)) groups.push(item.group);
    }
    return { groups, items };
}
