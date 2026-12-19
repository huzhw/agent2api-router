import fs from 'node:fs';
import path from 'node:path';
import { USAGE_TIERS, maxTierOf } from '../../groupReconciler.js';
import { zeroBalanceBlocked } from '../../registry.js';
import { normalizeBalance } from '../../../../shared/balanceView.js';
import { matchProviderRule } from '../../providerFailureRules.js';

/**
 * Magpie 接入适配器（契约 v1）。
 *
 * 上游是本机 Magpie 网关（默认 http://127.0.0.1:18794）：
 * - 渠道 = Magpie provider（如 raccoon），模型目录 = `/v1/models` + Magpie 的 model picks；
 * - 账号 = `/v1/magpie/accounts?models=1` 的真实插件账号，单号定向用请求头
 *   `X-Magpie-Account: <pin>`（Magpie 源码 accounts_list.go 的 pin 机制），
 *   替代 Agent2API 的 `acct-*` 单号组；
 * - 余额 / 积分到期 = `/v1/magpie/quotas` 的 Credits / Daily pool 窗口；
 * - 限制器拦截 = Magpie `providers.json` 的 `accountCaps` / `accountWindowCaps`；
 * - 代理 = `providers.json` 的 `accountProxies[账号 user 小写]` / `proxy`，映射成契约
 *   `meta.proxy`（账号页展示 + egressScope 出口锁）；实际出站由 Magpie 自己走代理。
 *
 * 只做路由这一层：不写 Magpie 配置、不接账本 / 签到 / 余额巡检。
 */

const ADAPTER_KIND = 'magpie';
const ADAPTER_LABEL = 'Magpie';
const DEFAULT_BASE_URL = 'http://127.0.0.1:18794';
/** 快照缓存时长：hub 每 5 秒取一次快照，15 秒刷新一轮 Magpie 接口足够 */
const SNAPSHOT_TTL_MS = 15 * 1000;
const FETCH_TIMEOUT_MS = 8000;

/** 接入能力位：按真实账号定向 + 目录 + 余额；单号组由 pin 头替代，签到 / 账本不归路由 */
const ADAPTER_CAPABILITIES = Object.freeze({
    singleAccount: true,
    catalog: true,
    balance: true,
    checkin: false,
    groups: false,
    usage: false
});

function textOf(value) {
    if (typeof value === 'string') {
        return value.trim();
    }
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

function numberOrNull(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function numberOrZero(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
}

/** 时间戳统一成毫秒：支持 ISO 字符串与秒 / 毫秒数字 */
function toMillis(value) {
    if (typeof value === 'string') {
        const text = value.trim();
        if (!text) {
            return 0;
        }
        const parsed = Date.parse(text);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        return 0;
    }
    return number < 1e12 ? Math.round(number * 1000) : Math.round(number);
}

function messageOf(error) {
    return String(error?.message ?? error ?? '');
}

/** 档位表：读配置里的 routing.tiers（人工调过的档位线），缺省回默认表 */
function tiersOfConfig(config) {
    const tiers = config?.routing?.tiers;
    return Array.isArray(tiers) && tiers.length > 0 ? tiers : USAGE_TIERS;
}

/** 模型启用名单（params.models，小写、去空）。没配 = 空数组 = 跟随 Magpie 勾选 */
function enabledModelsOf(settings) {
    if (!Array.isArray(settings.models)) {
        return [];
    }
    return [...new Set(settings.models.map(item => textOf(item).toLowerCase()).filter(Boolean))];
}

/** 每 token 单价 → 每百万 token 单价（Router 计价口径） */
function perMillion(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) {
        return null;
    }
    return number * 1_000_000;
}

/**
 * 模型能力位：优先 `/v1/models` 真实字段，缺字段回落 Magpie 目录（plugin-providers.json）。
 *
 * @param {object|null} exposedRow `/v1/models` 的模型行
 * @param {object|null} pluginRow `plugin-providers.json` 的模型行
 * @returns {object} 契约能力位
 */
function modelCapabilitiesOf(exposedRow, pluginRow) {
    const inputModalities = Array.isArray(exposedRow?.modalities?.input) ? exposedRow.modalities.input : [];
    const supported = Array.isArray(exposedRow?.supported_parameters) ? exposedRow.supported_parameters : [];
    const inputTokens = numberOrZero(
        exposedRow?.max_input_tokens ?? exposedRow?.context_length ?? exposedRow?.context_window ?? pluginRow?.context
    );
    const outputTokens = numberOrZero(
        exposedRow?.max_output_tokens ?? exposedRow?.max_completion_tokens ?? pluginRow?.output
    );
    const supportsImages = exposedRow
        ? (inputModalities.includes('image') || exposedRow?.image === true)
        : (pluginRow?.image === true || (Array.isArray(pluginRow?.inputs) && pluginRow.inputs.includes('image')));
    const supportsToolCall = exposedRow?.tool_call === true
        || supported.includes('tools')
        || supported.includes('tool_choice');
    const supportsReasoning = typeof exposedRow?.reasoning === 'boolean'
        ? exposedRow.reasoning
        : pluginRow?.reasoning === true;
    return {
        maxInputTokens: inputTokens,
        maxOutputTokens: outputTokens,
        supportsImages,
        supportsToolCall,
        supportsReasoning
    };
}

/** 思考档位：`/v1/models` 的 reasoning_levels / supported_reasoning_levels，回落 plugin 模型 variants */
function reasoningLevelsOf(exposedRow, pluginRow) {
    let list = [];
    if (Array.isArray(exposedRow?.reasoning_levels)) {
        list = exposedRow.reasoning_levels;
    } else if (Array.isArray(exposedRow?.supported_reasoning_levels)) {
        list = exposedRow.supported_reasoning_levels.map(item => item?.effort ?? item);
    } else if (Array.isArray(pluginRow?.variants)) {
        list = pluginRow.variants;
    }
    return list.map(textOf).filter(Boolean);
}

/**
 * 计价：Magpie `/v1/models` 的 pricing 是 USD 每 token，折算成 Router 的每百万 token；
 * `rate` 当倍率原样交给 priceRate（与网关 priceRate 同义）。没 pricing = 未定价（null）。
 */
function pricingOfModel(exposedRow) {
    const raw = exposedRow?.pricing;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const input = perMillion(raw.prompt);
    const output = perMillion(raw.completion);
    const cacheRead = perMillion(raw.input_cache_read);
    if (input === null && output === null && cacheRead === null) {
        return null;
    }
    return {
        priced: true,
        source: 'magpie',
        currency: 'usd',
        input,
        output,
        cacheRead,
        cacheWrite: null,
        priceRate: numberOrNull(exposedRow?.rate),
        inPeak: false
    };
}

/**
 * 账号在 providers.json 里的查找键：订阅账号按 user 小写，key 账号按 KeyID（id）。
 * 两个都试，顺序固定：user 在前、id 在后。
 */
function accountLookupKeys(row) {
    const keys = [];
    const user = textOf(row?.user).toLowerCase();
    if (user) {
        keys.push(user);
    }
    const id = textOf(row?.id).toLowerCase();
    if (id && !keys.includes(id)) {
        keys.push(id);
    }
    return keys;
}

/** 从 map 里按 keys 顺序取第一个存在的值 */
function pickFromMap(map, keys) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
        return undefined;
    }
    for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(map, key)) {
            return map[key];
        }
    }
    return undefined;
}

/** 从嵌套 map 里按 keys 顺序取第一个对象值 */
function pickObjectFromMap(map, keys) {
    const value = pickFromMap(map, keys);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/**
 * 代理归一：providers.json 的 `accountProxies` / `proxy` 值（http://、https://、socks5://、
 * host:port 或 direct）→ 契约 `meta.proxy{source,label,host,port,error}`。
 * label 只写 host:port，绝不把代理地址里的 user:pass 带出去。
 */
function parseProxy(raw) {
    const text = textOf(raw);
    if (!text || text.toLowerCase() === 'direct') {
        return { source: 'direct', label: '直连', host: '', port: 0, error: '' };
    }
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
    try {
        const url = new URL(withScheme);
        const host = url.hostname;
        const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
        if (!host || !Number.isFinite(port) || port <= 0) {
            throw new Error('缺少 host 或 port');
        }
        return { source: 'custom', label: `${host}:${port}`, host, port, error: '' };
    } catch {
        return { source: 'custom', label: '代理不可用', host: '', port: 0, error: '代理解析失败' };
    }
}

/** 某账号的代理：先查 accountProxies（按账号），没有就回落 provider 的 proxy */
function proxyOf(providerConfig, row) {
    if (!providerConfig || typeof providerConfig !== 'object') {
        return parseProxy('');
    }
    const keys = accountLookupKeys(row);
    const own = pickFromMap(providerConfig.accountProxies, keys);
    const value = textOf(own) || textOf(providerConfig.proxy);
    return parseProxy(value);
}

/**
 * 账号各窗口的用量上限明细（复刻 Agent2API 限制器）：providers.json 的 accountCaps（1–99，
 * 账号各窗口共用）/ accountWindowCaps（按窗口覆盖，100 = 该窗口不封）/ accountWindowAmounts（按绝对值）。
 * 只列设了上限的窗口；没设上限或没有额度读数时如实为空（不造默认阈值）。
 */
function capWindowsOf(providerConfig, row, quota) {
    if (!providerConfig || typeof providerConfig !== 'object') {
        return [];
    }
    const windows = Array.isArray(quota?.windows) ? quota.windows : [];
    if (windows.length === 0) {
        return [];
    }
    const keys = accountLookupKeys(row);
    const wholeCap = numberOrNull(pickFromMap(providerConfig.accountCaps, keys));
    const wholePermille = numberOrNull(pickFromMap(providerConfig.accountCapsPermille, keys));
    const accountCap = wholePermille !== null ? wholePermille / 10 : wholeCap;
    const windowCaps = pickObjectFromMap(providerConfig.accountWindowCaps, keys);
    const windowCapsPermille = pickObjectFromMap(providerConfig.accountWindowCapsPermille, keys);
    const windowAmounts = pickObjectFromMap(providerConfig.accountWindowAmounts, keys);
    const list = [];
    for (const window of windows) {
        const name = textOf(window?.name);
        const windowKey = name.toLowerCase();
        let cap = accountCap;
        const ownCap = numberOrNull(windowCaps?.[windowKey]);
        if (ownCap !== null) {
            cap = ownCap >= 100 ? null : ownCap;
        }
        const ownPermille = numberOrNull(windowCapsPermille?.[windowKey]);
        if (ownPermille !== null) {
            cap = ownPermille >= 1000 ? null : ownPermille / 10;
        }
        const amountCap = numberOrNull(windowAmounts?.[windowKey]);
        const usedPercent = numberOrNull(window?.used);
        const usedAmount = numberOrNull(window?.amount);
        const hasPercentCap = cap !== null && cap > 0;
        const hasAmountCap = amountCap !== null && amountCap > 0;
        if (!hasPercentCap && !hasAmountCap) {
            continue;
        }
        const effectiveCap = hasPercentCap ? cap : amountCap;
        const metric = hasPercentCap ? 'used_percent' : 'used';
        const value = hasPercentCap ? usedPercent : usedAmount;
        const hit = value !== null && value >= effectiveCap;
        const detail = hasPercentCap
            ? `${name} 已用 ${Math.round((usedPercent ?? 0) * 100) / 100}% ≥ Magpie 上限 ${cap}%`
            : `${name} 已用 ${usedAmount ?? '—'} ≥ Magpie 上限 ${amountCap}`;
        list.push({
            name,
            unit: textOf(window?.unit) || 'credits',
            metric,
            threshold: effectiveCap,
            value,
            hit,
            detail
        });
    }
    return list;
}

/** 用量上限拦截：任一窗口已用达到上限就返回命中详情，否则未命中 */
function capHitOf(providerConfig, row, quota) {
    const hit = capWindowsOf(providerConfig, row, quota).find(item => item.hit);
    return hit ? { hit: true, detail: hit.detail } : { hit: false, detail: '' };
}

/** 把上限窗口映射成 Agent2API 限制器同形的条件组 + 判定（Limiters.vue 直接复用） */
function limiterViewOf(capWindows) {
    const groups = [];
    const states = [];
    for (const window of capWindows) {
        const sourceId = `window:magpie:${window.name}`;
        groups.push({
            enabled: true,
            action: 'skip',
            target: 'account',
            conditions: [{
                join: 'or',
                sourceId,
                source: { id: sourceId, label: `Magpie · ${window.name}`, unit: window.unit },
                metric: window.metric,
                comparison: 'gte',
                threshold: window.threshold,
                models: [],
                window: null
            }]
        });
        states.push({
            hit: window.hit,
            account: true,
            models: [],
            conditions: [{
                hit: window.hit,
                known: window.value !== null,
                value: window.value,
                reason: window.value === null ? '暂无可判定的额度读数' : ''
            }]
        });
    }
    return { groups, states };
}

/**
 * 创建 Magpie 接入适配器。
 *
 * @param {object} options
 * @param {object} options.config 运行配置（读 `routing.access.<接入id>.params`）
 * @param {string} [options.accessId] 接入 id（缺省 magpie）
 * @param {Function} [options.logLine] 日志函数
 * @param {Function} [options.fetchImpl] fetch 实现（测试注入）
 * @param {Function} [options.readFileImpl] 文件读取实现（测试注入）
 * @param {object} [options.env] 环境变量（测试注入）
 * @returns {object} 适配器实例
 */
export function createMagpieAdapter({
    config,
    accessId = 'magpie',
    logLine = () => {},
    fetchImpl = fetch,
    readFileImpl = fs.readFileSync,
    env = process.env
} = {}) {
    /** 最近一轮同步状态：每份数据各自保留上一份成功读数，单项失败不连累其它 */
    let state = {
        ok: false,
        error: '',
        at: 0,
        version: 0,
        accounts: [],
        models: [],
        quotas: [],
        quotaAt: 0,
        providersConfig: new Map(),
        pluginProviders: new Map(),
        errors: { accounts: '', models: '', quotas: '', config: '' }
    };
    /** 单飞：并发调用 refresh 共享同一个 Promise */
    let refreshing = null;
    /** 当前快照缓存：state.version 变了才重建 */
    let viewCache = { version: -1, snapshot: null };
    /** 已记过的错误：同一条不重复刷日志，恢复后清掉 */
    const loggedErrors = new Map();
    /** 最近一次读到的 Magpie 密钥（只进内存） */
    let currentKeyValue = '';

    function noteError(key, message) {
        if (!message) {
            loggedErrors.delete(key);
            return;
        }
        if (loggedErrors.get(key) === message) {
            return;
        }
        loggedErrors.set(key, message);
        logLine(ADAPTER_KIND, message);
    }

    /** 本接入的连接参数（`routing.access.<接入id>.params`；没配就空对象） */
    function settingsOf() {
        const params = config?.routing?.access?.[accessId]?.params;
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
            return {};
        }
        return params;
    }

    function baseUrlOf(settings) {
        const text = textOf(settings.baseUrl).replace(/\/+$/, '');
        return text || DEFAULT_BASE_URL;
    }

    /** 启用的 Magpie provider 小写集合；空集合 = 不限制（用 accounts / models 里出现的全部 provider） */
    function configuredProvidersOf(settings) {
        if (!Array.isArray(settings.providers)) {
            return new Set();
        }
        return new Set(settings.providers.map(item => textOf(item).toLowerCase()).filter(Boolean));
    }

    function providersFileOf(settings) {
        return textOf(settings.providersFile);
    }

    function pluginProvidersFileOf(settings) {
        const explicit = textOf(settings.pluginProvidersFile);
        if (explicit) {
            return explicit;
        }
        const providersFile = providersFileOf(settings);
        return providersFile ? path.join(path.dirname(providersFile), 'plugin-providers.json') : '';
    }

    /** 读 Magpie 调用的可选密钥：apiKeyFile 优先，其次 apiKeyEnv；都没有返回空串（本机不需要） */
    function readKey(settings) {
        const file = textOf(settings.apiKeyFile);
        if (file) {
            try {
                return textOf(readFileImpl(file, 'utf8'));
            } catch {
                // 密钥文件没配 / 不存在：本机 127.0.0.1 不强求密钥
            }
        }
        const envName = textOf(settings.apiKeyEnv);
        if (envName) {
            return textOf(env[envName]);
        }
        return '';
    }

    /**
     * 读 Magpie 的 providers.json（只读）：账号上限、代理、模型勾选。
     * 读失败保留上一份成功读数，issue 里能看见错误；不影响账号 / 模型主链路。
     */
    function readProvidersConfig(settings) {
        const file = providersFileOf(settings);
        if (!file) {
            return { map: new Map(), error: '' };
        }
        try {
            const parsed = JSON.parse(String(readFileImpl(file, 'utf8')));
            const map = new Map();
            const providers = Array.isArray(parsed?.providers) ? parsed.providers : [];
            for (const item of providers) {
                const id = textOf(item?.id);
                if (id) {
                    map.set(id.toLowerCase(), item);
                }
            }
            return { map, error: '' };
        } catch (error) {
            return { map: null, error: `providers.json 读取失败：${messageOf(error)}` };
        }
    }

    /**
     * 读 Magpie 的 plugin-providers.json（只读）：provider 的全量模型目录（含未勾选模型）。
     * 读失败保留上一份成功读数。
     */
    function readPluginProviders(settings) {
        const file = pluginProvidersFileOf(settings);
        if (!file) {
            return { map: new Map(), error: '' };
        }
        try {
            const parsed = JSON.parse(String(readFileImpl(file, 'utf8')));
            const entries = Array.isArray(parsed)
                ? parsed
                : (parsed && typeof parsed === 'object' ? Object.values(parsed) : []);
            const map = new Map();
            for (const item of entries) {
                const id = textOf(item?.id);
                if (!id) {
                    continue;
                }
                map.set(id.toLowerCase(), {
                    name: textOf(item?.name),
                    models: Array.isArray(item?.models) ? item.models : []
                });
            }
            return { map, error: '' };
        } catch (error) {
            return { map: null, error: `plugin-providers.json 读取失败：${messageOf(error)}` };
        }
    }

    /** 带可选 Bearer 的 GET JSON；连接抖动重试一次 */
    async function fetchJson(baseUrl, key, pathname, tries = 2, timeoutMs = FETCH_TIMEOUT_MS) {
        let lastError = null;
        for (let attempt = 0; attempt < tries; attempt += 1) {
            try {
                const headers = {};
                if (key) {
                    headers.authorization = `Bearer ${key}`;
                }
                const response = await fetchImpl(`${baseUrl}${pathname}`, {
                    headers,
                    signal: AbortSignal.timeout(timeoutMs)
                });
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status}`);
                }
                return await response.json();
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError ?? new Error('请求失败');
    }

    /** 后台刷新一轮 Magpie 数据（单飞；各项失败沿用上一份成功读数） */
    function refresh() {
        if (refreshing) {
            return refreshing;
        }
        refreshing = (async () => {
            const now = Date.now();
            const settings = settingsOf();
            const baseUrl = baseUrlOf(settings);
            const key = readKey(settings);
            currentKeyValue = key;
            const errors = { accounts: '', models: '', quotas: '', config: '' };

            let providersConfig = state.providersConfig;
            const providersResult = readProvidersConfig(settings);
            if (providersResult.map) {
                providersConfig = providersResult.map;
            } else {
                errors.config = providersResult.error;
            }

            let pluginProviders = state.pluginProviders;
            const pluginResult = readPluginProviders(settings);
            if (pluginResult.map) {
                pluginProviders = pluginResult.map;
            } else if (!errors.config) {
                errors.config = pluginResult.error;
            }

            let accounts = state.accounts;
            try {
                const body = await fetchJson(baseUrl, key, '/v1/magpie/accounts?models=1');
                accounts = Array.isArray(body?.data) ? body.data : [];
            } catch (error) {
                errors.accounts = `账号清单读取失败：${messageOf(error)}`;
            }

            let models = state.models;
            try {
                const body = await fetchJson(baseUrl, key, '/v1/models');
                models = Array.isArray(body?.data) ? body.data : [];
            } catch (error) {
                errors.models = `模型目录读取失败：${messageOf(error)}`;
            }

            let quotas = state.quotas;
            let quotaAt = state.quotaAt;
            try {
                const body = await fetchJson(baseUrl, key, '/v1/magpie/quotas');
                quotas = Array.isArray(body?.data) ? body.data : [];
                quotaAt = now;
            } catch (error) {
                errors.quotas = `额度读取失败：${messageOf(error)}`;
            }

            noteError('accounts', errors.accounts);
            noteError('models', errors.models);
            noteError('quotas', errors.quotas);
            noteError('config', errors.config);

            const healthOk = !errors.accounts && !errors.models && !errors.quotas;
            state = {
                ...state,
                ok: healthOk,
                error: [errors.accounts, errors.models, errors.quotas].filter(Boolean).join('；'),
                at: now,
                version: state.version + 1,
                accounts,
                models,
                quotas,
                quotaAt,
                providersConfig,
                pluginProviders,
                errors
            };
        })().catch(error => {
            logLine(ADAPTER_KIND, `后台刷新异常：${messageOf(error)}`);
        }).finally(() => {
            refreshing = null;
        });
        return refreshing;
    }

    /** 渠道展示名：账号行的 providerName → 插件目录 name → providers.json name → provider id */
    function providerLabelOf(provider) {
        const want = provider.toLowerCase();
        for (const row of state.accounts) {
            if (textOf(row?.provider).toLowerCase() !== want) {
                continue;
            }
            const name = textOf(row?.providerName);
            if (name) {
                return name;
            }
        }
        const plugin = state.pluginProviders.get(want);
        if (plugin?.name) {
            return plugin.name;
        }
        const cfg = state.providersConfig.get(want);
        if (cfg?.name) {
            return textOf(cfg.name);
        }
        return provider;
    }

    /** 发现的 provider 清单：accounts + /v1/models 里出现过的，按 params.providers 过滤 */
    function discoverProviders(settings) {
        const allow = configuredProvidersOf(settings);
        const found = new Map();
        for (const row of state.accounts) {
            const id = textOf(row?.provider);
            if (id) {
                found.set(id.toLowerCase(), id);
            }
        }
        for (const row of state.models) {
            const id = textOf(row?.owned_by);
            if (id) {
                found.set(id.toLowerCase(), id);
            }
        }
        const list = [];
        for (const [key, id] of found) {
            if (allow.size === 0 || allow.has(key)) {
                list.push(id);
            }
        }
        list.sort((left, right) => left.localeCompare(right));
        return list;
    }

    /**
     * 某 provider 的模型目录：
     * - 全量模型来自 plugin-providers.json（含未启用），`/v1/models` 只列已暴露的那些；
     * - enabled = Magpie `providers.json.models` 的勾选（读不到时按 `/v1/models` 是否列出）；
     *   再与 `params.models` 白名单取交集（Router 侧只收窄、不放大 Magpie 勾选）。
     */
    function buildModelsForProvider(provider, settings) {
        const providerKey = provider.toLowerCase();
        const exposedRows = state.models.filter(row => textOf(row?.owned_by).toLowerCase() === providerKey);
        const exposedById = new Map();
        for (const row of exposedRows) {
            const full = textOf(row?.id);
            if (!full) {
                continue;
            }
            const prefix = `${provider}/`;
            const bare = full.toLowerCase().startsWith(prefix.toLowerCase())
                ? full.slice(prefix.length)
                : full;
            if (!bare) {
                continue;
            }
            exposedById.set(bare.toLowerCase(), { row, id: bare });
        }
        const pluginEntry = state.pluginProviders.get(providerKey);
        const pluginRows = Array.isArray(pluginEntry?.models) ? pluginEntry.models : [];
        const pluginById = new Map();
        for (const row of pluginRows) {
            const id = textOf(row?.id);
            if (id) {
                pluginById.set(id.toLowerCase(), row);
            }
        }
        const providerConfig = state.providersConfig.get(providerKey) ?? null;
        const picked = providerConfig && Array.isArray(providerConfig.models)
            ? new Set(providerConfig.models.map(item => textOf(item).toLowerCase()).filter(Boolean))
            : null;
        const allow = enabledModelsOf(settings);
        const order = [];
        const seen = new Set();
        for (const row of pluginRows) {
            const key = textOf(row?.id).toLowerCase();
            if (key && !seen.has(key)) {
                seen.add(key);
                order.push(key);
            }
        }
        for (const key of exposedById.keys()) {
            if (!seen.has(key)) {
                seen.add(key);
                order.push(key);
            }
        }
        const models = [];
        for (const key of order) {
            const exposed = exposedById.get(key) ?? null;
            const plugin = pluginById.get(key) ?? null;
            const id = exposed ? exposed.id : textOf(plugin?.id);
            if (!id) {
                continue;
            }
            const enabledByMagpie = picked !== null ? picked.has(key) : Boolean(exposed);
            const enabled = enabledByMagpie && (allow.length === 0 || allow.includes(key));
            models.push({
                id,
                channelId: provider,
                name: textOf(exposed?.row?.display_name) || textOf(plugin?.name) || id,
                enabled,
                capabilities: modelCapabilitiesOf(exposed?.row ?? null, plugin),
                pricing: pricingOfModel(exposed?.row ?? null),
                reasoningLevels: reasoningLevelsOf(exposed?.row ?? null, plugin),
                meta: {
                    magpieLabel: textOf(exposed?.row?.magpie_label),
                    free: exposed?.row?.free === true,
                    listed: Boolean(exposed),
                    picked: picked !== null ? picked.has(key) : null
                }
            });
        }
        return models;
    }

    /** 额度行 → 契约 balance + usage（Credits 为主窗口，Daily pool 作 aside 明细） */
    function quotaViewsOf(quota, quotaAt) {
        const windows = Array.isArray(quota?.windows) ? quota.windows : [];
        const readAt = toMillis(quota?.readAt) || quotaAt || 0;
        if (windows.length === 0) {
            return { readAt, balance: null, usage: null };
        }
        const mapped = windows.map(window => {
            const name = textOf(window?.name);
            const limit = numberOrNull(window?.limit);
            const amount = numberOrNull(window?.amount);
            const remaining = limit !== null && amount !== null ? limit - amount : null;
            return {
                group: textOf(quota?.name),
                window: name,
                label: name,
                view: textOf(window?.display),
                remaining,
                limit,
                remainingPercent: numberOrNull(window?.remaining),
                expiresAt: toMillis(window?.runsOutAt),
                resetsAt: 0,
                aside: window?.aside === true,
                unit: textOf(window?.unit),
                unlimited: false
            };
        });
        const primary = mapped.find(item => !item.aside && item.window.toLowerCase() === 'credits')
            ?? mapped.find(item => !item.aside)
            ?? mapped[0];
        const used = primary.limit !== null && primary.remaining !== null
            ? primary.limit - primary.remaining
            : null;
        const balance = normalizeBalance({
            remaining: primary.remaining,
            total: primary.limit,
            used,
            unlimited: false,
            unit: primary.unit || 'credits',
            source: 'snapshot',
            at: readAt
        });
        const usage = {
            at: readAt,
            snapshotAt: readAt,
            windows: mapped,
            subscription: quota?.plan ? { planName: textOf(quota.plan) } : null
        };
        return { readAt, balance, usage };
    }

    /** 账号行 → 契约账号（余额 / 到期 / 上限拦截 / 零额度硬闸 / 代理 / 可服务模型） */
    function mapAccount(row, quotaByPin, quotaByUser, channelModels, now) {
        const id = textOf(row?.id);
        const provider = textOf(row?.provider);
        if (!id || !provider) {
            return null;
        }
        const providerKey = provider.toLowerCase();
        const pin = textOf(row?.pin);
        const user = textOf(row?.user);
        let quota = pin ? (quotaByPin.get(pin) ?? null) : null;
        if (!quota && user) {
            quota = quotaByUser.get(`${providerKey}|${user.toLowerCase()}`) ?? null;
        }
        const quotaView = quota ? quotaViewsOf(quota, state.quotaAt) : { readAt: 0, balance: null, usage: null };
        const providerConfig = state.providersConfig.get(providerKey) ?? null;
        const capWindows = capWindowsOf(providerConfig, row, quota);
        const caps = capHitOf(providerConfig, row, quota);
        const limiterView = limiterViewOf(capWindows);
        const zeroBlocked = zeroBalanceBlocked({
            balance: quotaView.balance,
            usageAt: quotaView.readAt,
            now
        });
        const on = row?.on === true;
        let status = 'active';
        if (!on) {
            status = 'disabled';
        } else if (caps.hit) {
            status = 'limited';
        }
        const enabledModelIds = channelModels.filter(model => model.enabled !== false).map(model => model.id);
        const accountModels = Array.isArray(row?.models) ? row.models.map(textOf).filter(Boolean) : [];
        const capabilities = accountModels.length > 0
            ? enabledModelIds.filter(modelId => accountModels.some(item => item.toLowerCase() === modelId.toLowerCase()))
            : enabledModelIds;
        return {
            id,
            channelId: provider,
            name: textOf(row?.label) || user || id,
            status,
            routable: on && !caps.hit && !zeroBlocked,
            capabilities,
            balance: quotaView.balance,
            quotas: [],
            enabled: on,
            hasCredentials: true,
            needsRelogin: false,
            expiresAt: 0,
            coolingUntil: 0,
            limited: caps.hit,
            lastError: caps.hit ? caps.detail : '',
            usage: quotaView.usage,
            meta: {
                providerName: textOf(row?.providerName) || providerLabelOf(provider),
                plan: textOf(row?.plan),
                user,
                pin,
                alias: textOf(row?.label),
                proxy: proxyOf(providerConfig, row),
                accountModels,
                capsHit: caps.hit,
                capsDetail: caps.detail,
                limiterGroups: limiterView.groups,
                limiterStates: limiterView.states,
                kind: textOf(row?.kind)
            }
        };
    }

    /** 按当前 state 拼契约快照（纯计算，state 变化才重建） */
    function buildSnapshot() {
        const now = Date.now();
        const settings = settingsOf();
        const tiers = tiersOfConfig(config);
        const providers = discoverProviders(settings);
        const providerLabels = new Map(providers.map(provider => [provider, providerLabelOf(provider)]));
        const channels = providers.map(provider => ({
            id: provider,
            label: providerLabels.get(provider),
            familyKey: provider,
            meta: { providerName: providerLabels.get(provider) }
        }));
        const models = [];
        const modelsByProvider = new Map();
        for (const provider of providers) {
            const rows = buildModelsForProvider(provider, settings);
            modelsByProvider.set(provider, rows);
            models.push(...rows);
        }
        const quotaByPin = new Map();
        const quotaByUser = new Map();
        for (const quota of state.quotas) {
            const pin = textOf(quota?.pin);
            if (pin) {
                quotaByPin.set(pin, quota);
            }
            const providerKey = textOf(quota?.provider).toLowerCase();
            const user = textOf(quota?.user).toLowerCase();
            if (providerKey && user) {
                quotaByUser.set(`${providerKey}|${user}`, quota);
            }
        }
        const providerSet = new Set(providers.map(provider => provider.toLowerCase()));
        const accounts = [];
        for (const row of state.accounts) {
            if (!providerSet.has(textOf(row?.provider).toLowerCase())) {
                continue;
            }
            const account = mapAccount(row, quotaByPin, quotaByUser, modelsByProvider.get(textOf(row?.provider)) ?? [], now);
            if (account) {
                accounts.push(account);
            }
        }
        const pools = [];
        for (const provider of providers) {
            const enabledModels = (modelsByProvider.get(provider) ?? []).filter(model => model.enabled !== false);
            const members = enabledModels.map(model => {
                const accountIds = accounts
                    .filter(account => account.channelId === provider
                        && account.routable === true
                        && account.capabilities.some(item => item.toLowerCase() === model.id.toLowerCase()))
                    .map(account => account.id);
                return {
                    channelId: provider,
                    model: model.id,
                    accounts: accountIds,
                    capabilities: model.capabilities,
                    maxTier: maxTierOf(model.capabilities, tiers),
                    gatewayOrder: 0
                };
            });
            if (members.length > 0) {
                pools.push({
                    id: `${provider}-pool`,
                    name: providerLabels.get(provider),
                    members
                });
            }
        }
        return {
            syncedAt: state.at,
            health: {
                ok: state.at > 0 && state.ok,
                version: '',
                detail: state.error,
                checkedAt: state.at
            },
            channels,
            accounts,
            models,
            pools,
            issues: state.errors.config ? [state.errors.config] : []
        };
    }

    /** 当前快照：state.version 没变就直接用缓存 */
    function currentView() {
        if (!viewCache.snapshot || viewCache.version !== state.version) {
            viewCache = { version: state.version, snapshot: buildSnapshot() };
        }
        return viewCache;
    }

    /** 契约快照（同步）：过期就后台刷新，本次仍返回上一份 */
    function snapshot(force = false) {
        const now = Date.now();
        if (force || !state.at || now - state.at >= SNAPSHOT_TTL_MS) {
            refresh().catch(error => {
                logLine(ADAPTER_KIND, `后台刷新异常：${messageOf(error)}`);
            });
        }
        return currentView().snapshot;
    }

    /** 解析出站目标：Magpie 网关 + `provider/model` + `X-Magpie-Account: <pin>` 锁号 */
    function resolveTarget({ channelId, model, accountId } = {}) {
        const cid = textOf(channelId);
        const mid = textOf(model);
        const aid = textOf(accountId);
        if (!cid || !mid) {
            return { ok: false, reason: '缺少渠道或模型 id' };
        }
        if (!aid) {
            return { ok: false, reason: '缺少账号 id（Magpie 接入按真实账号定址）' };
        }
        const view = currentView().snapshot;
        const channel = view.channels.find(item => item.id.toLowerCase() === cid.toLowerCase());
        if (!channel) {
            return { ok: false, reason: `未知渠道：${cid}` };
        }
        const account = view.accounts.find(item => item.id === aid && item.channelId === channel.id);
        if (!account) {
            return { ok: false, reason: '账号不在 Magpie 账号清单里' };
        }
        const pin = textOf(account?.meta?.pin);
        if (!pin) {
            return { ok: false, reason: '账号缺少 pin（Magpie 无法定向）' };
        }
        const settings = settingsOf();
        return {
            ok: true,
            baseUrl: baseUrlOf(settings),
            apiKey: currentKeyValue,
            outboundModel: `${channel.id}/${mid}`,
            headers: { 'X-Magpie-Account': pin }
        };
    }

    /** 目标就绪：账号在最近快照里且有 pin */
    function isTargetReady(channelId, model, accountId) {
        const cid = textOf(channelId);
        const aid = textOf(accountId);
        if (!cid || !aid) {
            return false;
        }
        const view = currentView().snapshot;
        const account = view.accounts.find(item => item.id === aid && item.channelId.toLowerCase() === cid.toLowerCase());
        return Boolean(account && textOf(account?.meta?.pin));
    }

    /** 账号 × 模型是否不可用：账号的 Magpie 模型清单不含该模型就挡 */
    function isAccountModelBlocked(channelId, accountId, model) {
        const aid = textOf(accountId);
        const mid = textOf(model).toLowerCase();
        if (!aid || !mid) {
            return false;
        }
        const account = currentView().snapshot.accounts.find(item => item.id === aid);
        if (!account) {
            return false;
        }
        const list = Array.isArray(account?.meta?.accountModels) ? account.meta.accountModels : [];
        if (list.length === 0) {
            return false;
        }
        return !list.some(item => String(item).toLowerCase() === mid);
    }

    /** 账号是否可参与选路：以当前快照里的 routable 为准 */
    function isAccountRoutable(account) {
        const id = textOf(account?.id);
        if (!id) {
            return false;
        }
        const row = currentView().snapshot.accounts.find(item => item.id === id);
        return row ? row.routable === true : false;
    }

    /** 渠道 × 模型是否启用 */
    function isModelEnabled(channelId, model) {
        const cid = textOf(channelId);
        const mid = textOf(model).toLowerCase();
        if (!cid || !mid) {
            return false;
        }
        const row = currentView().snapshot.models.find(item => item.channelId === cid && item.id.toLowerCase() === mid);
        return row ? row.enabled !== false : false;
    }

    /** 渠道 × 模型计价 */
    function entryPricing(channelId, model) {
        const cid = textOf(channelId);
        const mid = textOf(model).toLowerCase();
        const row = currentView().snapshot.models.find(item => item.channelId === cid && item.id.toLowerCase() === mid);
        return row?.pricing ?? null;
    }

    /** 目录计价口径：Router 展示币种 + 汇率（Magpie 计价是 USD） */
    function catalogPricing() {
        return {
            currency: 'cny',
            fxRate: numberOrNull(config?.routing?.usdCny)
        };
    }

    /** 接入专属失败分级：渠道规则表里 access='magpie' 的规则 */
    function classifyError({ status = 0, bodyText = '', channelId = '' } = {}) {
        const rule = matchProviderRule({
            provider: textOf(channelId),
            status,
            message: String(bodyText ?? ''),
            accessId: ADAPTER_ID
        });
        if (!rule) {
            return null;
        }
        return { ...rule.decision };
    }

    /**
     * 读 Magpie 用量汇总（只读，给管理台「账与签到」页同款总览用）。
     * period：today / 7d / 30d / all；读不到返回 null，不抛（页面写「—」）。
     *
     * @param {string} [period='today'] 统计周期
     * @returns {Promise<object|null>} /v1/magpie/usage 的返回体
     */
    async function usageSummary(period = 'today') {
        const settings = settingsOf();
        const baseUrl = baseUrlOf(settings);
        const key = readKey(settings);
        try {
            const body = await fetchJson(baseUrl, key, `/v1/magpie/usage?period=${encodeURIComponent(String(period || 'today'))}`, 1, 4000);
            return body && typeof body === 'object' ? body : null;
        } catch {
            return null;
        }
    }

    /** 周期同步：刷新一轮 Magpie 快照 */
    async function sync() {
        await refresh();
    }

    return {
        id: accessId,
        kind: ADAPTER_KIND,
        label: ADAPTER_LABEL,
        enabled() {
            return config?.routing?.access?.[accessId]?.enabled === true;
        },
        capabilities: ADAPTER_CAPABILITIES,
        snapshot,
        resolveTarget,
        isTargetReady,
        isAccountModelBlocked,
        isAccountRoutable,
        isModelEnabled,
        entryPricing,
        catalogPricing,
        classifyError,
        usageSummary,
        sync
    };
}
