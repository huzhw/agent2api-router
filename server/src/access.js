import { isValidAccessId } from '../../shared/accessKey.js';
import { DEFAULTS } from './config.js';
import { publicAccessView } from './accessPublic.js';

/**
 * 接入开关的解析与归一化（三块业务里的「接入」部分）。
 *
 * 每个接入只存两样东西：
 * - enabled：是否参与选路（false 不影响正在处理中的请求，只是不再选新的）；
 * - 连接参数（zcode2api：网关地址 / 控制台地址 / 库文件 / 密钥；其它接入：kind + params）。
 *
 * 为什么单独一个文件：routingStore 的 JSON_KEYS 里存整块配置，
 * 读数与写库都要用同一套归一化，避免页面改一个字段把别的接入清掉。
 */

/**
 * zcode2api 默认连接参数：直接引用 config.js 的 DEFAULTS.routing.access.zcode2api，
 * 全仓只保留 config.js 那一份字面量，改默认值只改那里。
 */
export const ZCODE2API_DEFAULTS = DEFAULTS.routing.access.zcode2api;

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
 * 三家已知接入（agent2api / zcode2api / magpie）按各自的字段补默认值；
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
    const magpie = source.magpie && typeof source.magpie === 'object' && !Array.isArray(source.magpie)
        ? source.magpie
        : {};
    const magpieDefaults = DEFAULTS.routing.access.magpie;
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
        },
        magpie: {
            kind: 'magpie',
            enabled: boolOr(magpie.enabled, magpieDefaults.enabled),
            params: {
                ...magpieDefaults.params,
                ...(magpie.params && typeof magpie.params === 'object' && !Array.isArray(magpie.params)
                    ? magpie.params
                    : {})
            }
        }
    };
    for (const [key, value] of Object.entries(source)) {
        if (key === 'agent2api' || key === 'zcode2api' || key === 'magpie') {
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
 *
 * 各家的展示范围由 accessPublic.js 的白名单声明：上游说明 + 允许展示的参数键；
 * 密钥只回「配没配」。没登记的接入仍只回 enabled + kind，不猜它的参数结构。
 *
 * @param {object} input routing.access 原值
 * @returns {object} 脱敏后的接入配置
 */
export function publicAccessOf(input) {
    const access = normalizeAccess(input);
    const result = {};
    for (const [key, value] of Object.entries(access)) {
        const view = publicAccessView(key, value);
        if (key !== 'zcode2api') {
            result[key] = view;
            continue;
        }
        // zcode2api 的旧顶层字段保留：老页面与深链仍按这些键读，参数页改用 params 行
        result[key] = {
            ...view,
            baseUrl: value.baseUrl,
            adminUrl: value.adminUrl,
            dbFile: value.dbFile,
            manageAccounts: value.manageAccounts,
            accountFamilies: [...value.accountFamilies],
            syncIntervalSec: value.syncIntervalSec,
            /** 只告诉页面「配没配」，路径本身不出后端 */
            adminPasswordConfigured: Boolean(value.adminPasswordFile)
        };
    }
    return result;
}
