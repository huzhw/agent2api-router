import { isValidAccessId } from '../../shared/accessKey.js';

/**
 * 接入开关的解析与归一化（三块业务里的「接入」部分）。
 *
 * 每个接入只存两样东西：
 * - enabled：是否参与选路（false 不影响已在飞的请求，只是不再选新的）；
 * - 连接参数（zcode2api：网关地址 / 控制台地址 / 库文件 / 密钥；其它接入：kind + params）。
 *
 * 为什么单独一个文件：routingStore 的 JSON_KEYS 里存整块配置，
 * 读数与写库都要用同一套归一化，避免页面改一个字段把别的接入清掉。
 */

/** zcode2api 默认连接参数（config.js 的 DEFAULTS.routing.access 与此同源） */
export const ZCODE2API_DEFAULTS = {
    enabled: false,
    baseUrl: 'http://127.0.0.1:18798',
    adminUrl: 'http://127.0.0.1:18799',
    dbFile: 'D:\\tools\\zcode2api\\data\\zcode2api.db',
    /** 管理密码文件：建组 / 改账号分组 / 建 key 之前先换会话 token；密码不进日志 */
    adminPasswordFile: 'D:\\tools\\zcode2api\\data\\admin-password.txt',
    /** 是否接管 zcode2api 的分组做单号控制（每号一组 + 每组一键） */
    manageAccounts: true,
    /** 接管范围：空数组 = 全部账号；填 family（如 bigmodel）则只接管这些族 */
    accountFamilies: [],
    /** 账号 / 额度同步周期（秒） */
    syncIntervalSec: 30
};

/** 字符串数组：去空白、去重、保持原顺序；非数组一律当空 */
function stringList(value) {
    if (!Array.isArray(value)) {
        return [];
    }
    const seen = new Set();
    const list = [];
    for (const item of value) {
        const text = typeof item === 'string' ? item.trim() : '';
        if (!text || seen.has(text)) {
            continue;
        }
        seen.add(text);
        list.push(text);
    }
    return list;
}

/** 正整数秒数：非法值回落默认，0 表示停用该轮 */
function secondsOr(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.round(number) : fallback;
}

/** 布尔只收布尔：字符串 'false' 不能当 true，缺失时回落默认 */
function boolOr(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
}

/** 字符串地址：去首尾空白与末尾斜杠；空值回落默认 */
function urlOr(value, fallback) {
    const text = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
    return text || fallback;
}

/**
 * 归一化整块 access 配置。
 *
 * 两家已知接入（agent2api / zcode2api）按各自的字段补默认值；
 * 其它接入（以后新加的独立反代）只认三样：kind（缺省 = 接入 id）、enabled、params（原样留给适配器）。
 * 未知键不再丢弃 —— 丢了这个接入就等于没配。
 *
 * @param {object} input routing.access 原值
 * @returns {object} 归一后的配置
 */
export function normalizeAccess(input) {
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const agent2api = source.agent2api && typeof source.agent2api === 'object' && !Array.isArray(source.agent2api)
        ? source.agent2api
        : {};
    const zcode2api = source.zcode2api && typeof source.zcode2api === 'object' && !Array.isArray(source.zcode2api)
        ? source.zcode2api
        : {};
    const result = {
        agent2api: {
            enabled: boolOr(agent2api.enabled, true)
        },
        zcode2api: {
            enabled: boolOr(zcode2api.enabled, ZCODE2API_DEFAULTS.enabled),
            baseUrl: urlOr(zcode2api.baseUrl, ZCODE2API_DEFAULTS.baseUrl),
            adminUrl: urlOr(zcode2api.adminUrl, ZCODE2API_DEFAULTS.adminUrl),
            dbFile: typeof zcode2api.dbFile === 'string' && zcode2api.dbFile.trim()
                ? zcode2api.dbFile.trim()
                : ZCODE2API_DEFAULTS.dbFile,
            adminPasswordFile: typeof zcode2api.adminPasswordFile === 'string' && zcode2api.adminPasswordFile.trim()
                ? zcode2api.adminPasswordFile.trim()
                : ZCODE2API_DEFAULTS.adminPasswordFile,
            manageAccounts: boolOr(zcode2api.manageAccounts, ZCODE2API_DEFAULTS.manageAccounts),
            accountFamilies: stringList(zcode2api.accountFamilies),
            syncIntervalSec: secondsOr(zcode2api.syncIntervalSec, ZCODE2API_DEFAULTS.syncIntervalSec)
        }
    };
    for (const [key, value] of Object.entries(source)) {
        if (key === 'agent2api' || key === 'zcode2api') {
            continue;
        }
        if (!isValidAccessId(key) || !value || typeof value !== 'object' || Array.isArray(value)) {
            continue;
        }
        const kind = typeof value.kind === 'string' && value.kind.trim() ? value.kind.trim() : key;
        result[key] = {
            kind,
            enabled: boolOr(value.enabled, false),
            /** 连接参数原样保留：只给适配器读，对外接口一律不出 */
            params: value.params && typeof value.params === 'object' && !Array.isArray(value.params) ? { ...value.params } : {}
        };
    }
    return result;
}

/**
 * 对外可返回的接入配置：去掉管理密码文件路径等本机敏感项，只保留页面要用的连接参数。
 *
 * 任何 HTTP 接口（包括 GET /api/router/config）都必须走这里，不能把 routing.access
 * 原样吐给前端：密码文件路径会暴露本机目录，密钥字段则可能泄露明文。
 * 其它接入只回 enabled + kind —— params 里可能有地址 / 密钥，一概不出。
 *
 * @param {object} input routing.access 原值
 * @returns {object} 脱敏后的接入配置
 */
export function publicAccessOf(input) {
    const access = normalizeAccess(input);
    const result = {
        agent2api: {
            enabled: access.agent2api.enabled
        },
        zcode2api: {
            enabled: access.zcode2api.enabled,
            baseUrl: access.zcode2api.baseUrl,
            adminUrl: access.zcode2api.adminUrl,
            dbFile: access.zcode2api.dbFile,
            manageAccounts: access.zcode2api.manageAccounts,
            accountFamilies: [...access.zcode2api.accountFamilies],
            syncIntervalSec: access.zcode2api.syncIntervalSec,
            /** 只告诉页面「配没配」，路径本身不出后端 */
            adminPasswordConfigured: Boolean(access.zcode2api.adminPasswordFile)
        }
    };
    for (const [key, value] of Object.entries(access)) {
        if (key === 'agent2api' || key === 'zcode2api') {
            continue;
        }
        // 其它接入只回 enabled + kind：params 里可能有地址 / 密钥，一概不出（有测试守着这条口径）
        result[key] = { enabled: value.enabled, kind: value.kind };
    }
    return result;
}

/**
 * 对外展示用的掩码：只回尾 6 位，绝不把明文 key 送进前端接口。
 * 空值回空串（页面显示「未配置」）。
 */
export function maskSecret(secret) {
    const text = String(secret ?? '').trim();
    if (!text) {
        return '';
    }
    if (text.length <= 10) {
        return '••••';
    }
    return `${text.slice(0, 4)}••••${text.slice(-6)}`;
}
