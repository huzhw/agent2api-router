import { createZcode2apiAdmin } from './admin.js';
import { createZcode2apiGroups } from './groups.js';
import { createZcode2apiDb } from '../../zcode2apiDb.js';
import { USAGE_TIERS, maxTierOf } from '../../groupReconciler.js';
// 失败语义的唯一真源：规则表按接入隔离，本接入的两条规则写在那里（不再在适配器里写死）
import { matchProviderRule } from '../../providerFailureRules.js';
import { normalizeBalance } from '../../../../shared/balanceView.js';

/**
 * zcode2api 接入适配器（契约 v1）。
 *
 * 上游是单渠道反代（ZCode 一家）：
 * - 账号与额度只读它自己的 SQLite（accounts.last_balance），不走它的 HTTP 余额接口；
 * - 单号控制靠「每号一组 + 每组一键」，通过管理端 HTTP 建组 / 改分组 / 建 key；
 * - key 明文只在内存缓存，重启后由 sync() 重新取回。
 *
 * 契约差异：zcode2api 的账号 id 是接入内唯一，hub 会统一拼接入前缀。
 */

const ADAPTER_ID = 'zcode2api';
const ADAPTER_KIND = 'zcode2api';
const ADAPTER_LABEL = 'zcode2api';
const CHANNEL_ID = 'zcode';
const POOL_ID = 'zcode';

/** GLM 系列的能力位：1M 上下文 / 128K 输出 */
const GLM_MAX_INPUT_TOKENS = 1000000;
const GLM_MAX_OUTPUT_TOKENS = 128000;

/** 接入能力位 */
const ADAPTER_CAPABILITIES = Object.freeze({
    singleAccount: true,
    catalog: true,
    balance: true,
    checkin: false,
    groups: true,
    usage: true
});

/**
 * 取非空字符串。
 *
 * @param {unknown} value 待转换值
 * @returns {string} 字符串
 */
function textOf(value) {
    if (typeof value === 'string') {
        return value.trim();
    }
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

/**
 * 数字归一：null / undefined / 空串与「非有限数」都返回 null（未知不拿 0 冒充）。
 *
 * 为什么必须先判空：`Number(null) === 0`、`Number('') === 0`，直接转会把「没读到的额度」
 * 写成 0 —— 账号被判「额度用尽」从池里剔掉、余额列显示 0，和契约层
 * `contract.numberOrNull` 的口径就不一致了。`last_balance` 里 remaining_units 缺省时
 * zcode2apiDb 已经归一成 null，这里再折成 0 相当于把「未查询」当「已用尽」。
 *
 * @param {unknown} value 待转换值
 * @returns {number|null} 数字或 null
 */
function numberOrNull(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return null;
    }
    return number;
}

/**
 * 取错误信息：优先 Error.message，否则转字符串。
 *
 * @param {unknown} error 错误
 * @returns {string} 错误信息
 */
function messageOf(error) {
    if (error && typeof error.message === 'string' && error.message !== '') {
        return error.message;
    }
    return String(error);
}

/**
 * 时间戳统一成毫秒：小于 1e12 的按秒级处理。
 *
 * @param {unknown} value 原始值
 * @returns {number} 毫秒时间戳；未知返回 0
 */
function toMillis(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        return 0;
    }
    if (number < 1e12) {
        return Math.round(number * 1000);
    }
    return Math.round(number);
}

/**
 * 安全 JSON 解析：失败返回 null，不抛错。
 *
 * @param {string} raw 原始文本
 * @returns {unknown} 解析结果
 */
function parseJson(raw) {
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

/**
 * 账号状态归一：把 zcode2api 的状态词收敛成契约词。
 *
 * @param {unknown} value 原始状态
 * @returns {string} 契约状态
 */
function statusOf(value) {
    const status = textOf(value).toLowerCase();
    if (status === 'active' || status === 'ready' || status === 'ok' || status === 'normal' || status === 'enabled') {
        return 'active';
    }
    if (status === 'disabled' || status === 'inactive' || status === 'stopped') {
        return 'disabled';
    }
    if (status === 'expired') {
        return 'expired';
    }
    if (status === 'relogin' || status === 'need_relogin' || status === 'login_required') {
        return 'relogin';
    }
    if (status === 'limited' || status === 'rate_limited' || status === 'quota_exceeded') {
        return 'limited';
    }
    // web_only = web 端 cookie 还有效、CLI 令牌已失效；推理走不通，按要重登处理
    if (status === 'web_only') {
        return 'relogin';
    }
    // canceled = 号已被上游取消 / 停用；imported = 导入后还没验证
    if (status === 'canceled' || status === 'cancelled') {
        return 'disabled';
    }
    if (status === 'unverified' || status === 'imported') {
        return 'unverified';
    }
    return 'unknown';
}

/**
 * 能力项转模型 id：去掉 `model:` 前缀。
 *
 * @param {unknown} value 能力项
 * @returns {string} 模型 id
 */
function capabilityModelOf(value) {
    return textOf(value).replace(/^model:/i, '');
}

/**
 * 解析账号 capabilities 列（可能是 JSON 字符串或数组）。
 *
 * @param {object} account 账号
 * @returns {string[]} 模型 id 列表（去重保序）
 */
function capabilitiesOf(account) {
    let list = account?.capabilities;
    if (typeof list === 'string') {
        list = parseJson(list);
    }
    if (!Array.isArray(list)) {
        return [];
    }
    const result = [];
    const seen = new Set();
    for (const item of list) {
        const model = capabilityModelOf(item);
        const key = model.toLowerCase();
        if (!model || seen.has(key)) {
            continue;
        }
        seen.add(key);
        result.push(model);
    }
    return result;
}

/**
 * 模型 id 归一比较键：去大小写与非字母数字（GLM-5.4 与 glm-5.4 视为同一个）。
 *
 * @param {unknown} value 模型 id
 * @returns {string} 比较键
 */
function modelKeyOf(value) {
    return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * 把余额桶里的展示名 / 原始模型名匹配到账号能力清单里的真实模型 id。
 *
 * @param {unknown} rawModel 原始模型名
 * @param {string[]} capabilities 账号能力清单
 * @returns {string} 匹配到的模型 id；匹配不到原样返回
 */
function matchModelId(rawModel, capabilities) {
    const text = textOf(rawModel);
    if (!text) {
        return '';
    }
    const key = modelKeyOf(text);
    for (const capability of capabilities) {
        if (modelKeyOf(capability) === key) {
            return capability;
        }
    }
    return text;
}

/**
 * 读取账号的余额桶：兼容 zcode2apiDb 已解析的 quotas 与原始 last_balance JSON。
 *
 * @param {object} account 账号
 * @returns {Array<{models: string[], remaining: number|null, used: number|null, total: number|null, expiresAt: number}>} 桶列表
 */
function readBalanceBuckets(account) {
    let source = null;
    if (Array.isArray(account?.quotas)) {
        source = account.quotas;
    } else {
        const raw = account?.last_balance ?? account?.lastBalance;
        let payload = raw;
        if (typeof raw === 'string') {
            payload = parseJson(raw);
        }
        if (Array.isArray(payload?.data?.balances)) {
            source = payload.data.balances;
        } else if (Array.isArray(payload?.balances)) {
            source = payload.balances;
        } else if (Array.isArray(payload)) {
            source = payload;
        }
    }
    if (!Array.isArray(source)) {
        return [];
    }
    const buckets = [];
    for (const item of source) {
        const models = [];
        if (Array.isArray(item?.capabilities)) {
            for (const capability of item.capabilities) {
                const model = capabilityModelOf(capability);
                if (model) {
                    models.push(model);
                }
            }
        }
        if (models.length === 0) {
            const direct = textOf(item?.model ?? item?.model_id ?? item?.modelId);
            if (direct) {
                models.push(direct);
            }
        }
        if (models.length === 0) {
            const showName = textOf(item?.show_name ?? item?.showName);
            if (showName) {
                models.push(showName);
            }
        }
        buckets.push({
            models,
            remaining: numberOrNull(item?.remaining_units ?? item?.available_units ?? item?.remaining),
            used: numberOrNull(item?.used_units ?? item?.used),
            total: numberOrNull(item?.total_units ?? item?.total),
            expiresAt: toMillis(item?.expires_at ?? item?.expiresAt)
        });
    }
    return buckets;
}

/**
 * 把桶展开成「账号 × 模型」额度行：同一模型多个桶累加，到期取最早。
 *
 * @param {string[]} capabilities 账号能力清单
 * @param {Array} buckets 桶列表
 * @returns {Array<{model: string, remaining: number, used: number, total: number, expiresAt: number|null}>} 额度行
 */
function quotasOf(capabilities, buckets) {
    const map = new Map();
    for (const bucket of buckets) {
        for (const rawModel of bucket.models) {
            const model = matchModelId(rawModel, capabilities);
            if (!model) {
                continue;
            }
            const key = model.toLowerCase();
            let row = map.get(key);
            if (!row) {
                // 未读到就是 null，不能拿 0 冒充「额度用完」
                row = { model, remaining: null, used: null, total: null, expiresAt: null };
                map.set(key, row);
            }
            if (bucket.remaining !== null) {
                row.remaining = (row.remaining ?? 0) + bucket.remaining;
            }
            if (bucket.used !== null) {
                row.used = (row.used ?? 0) + bucket.used;
            }
            if (bucket.total !== null) {
                row.total = (row.total ?? 0) + bucket.total;
            }
            if (bucket.expiresAt > 0) {
                if (row.expiresAt === null || bucket.expiresAt < row.expiresAt) {
                    row.expiresAt = bucket.expiresAt;
                }
            }
        }
    }
    return [...map.values()].sort((left, right) => left.model.localeCompare(right.model));
}

/**
 * 余额读数：所有桶 remaining 合计；没有桶 = 未查询（null）。
 *
 * @param {Array} buckets 桶列表
 * @param {number} at 读数时间（last_ok_at）
 * @returns {object} 契约余额形状
 */
function balanceOf(buckets, at) {
    let known = false;
    let remaining = 0;
    for (const bucket of buckets) {
        if (bucket.remaining !== null) {
            known = true;
            remaining += bucket.remaining;
        }
    }
    // 合计逻辑不动（known=false 就是未查询 null），只过形状归一补 total/used 空位
    return normalizeBalance({
        remaining: known ? remaining : null,
        unlimited: false,
        unit: 'token',
        source: 'account.last_balance',
        at
    });
}

/**
 * 可路由判定：status active 且至少一个桶 remaining>0；没有桶时按 active。
 *
 * 桶在但读数全是 null（remaining_units 缺字段）算「余额未知」，与没有桶同档放行 ——
 * 与 buildPools 的口径一致（那里也是 remaining=null 放行，真没额度由上游 429 + 冷却兜底）。
 * 原来这里只认 remaining>0，未知会被判成「额度用尽」，号永远选不上、页面余额又显示 0，
 * 两条口径互相打架。只有明确读到 <=0 才判死。
 *
 * @param {string} status 契约状态
 * @param {Array} buckets 桶列表
 * @returns {boolean} true = 可路由
 */
function routableOf(status, buckets) {
    if (status !== 'active') {
        return false;
    }
    let known = false;
    for (const bucket of buckets) {
        if (bucket.remaining === null) {
            continue;
        }
        known = true;
        if (bucket.remaining > 0) {
            return true;
        }
    }
    // 一个读数都没拿到 = 未知，按 active 放行；拿到读数但全 <=0 才判死
    return !known;
}

/**
 * 单个账号映射成契约 v1 形状（未归一，hub 会统一 normalizeSnapshot）。
 *
 * @param {object} row 只读库行
 * @returns {object} 契约账号
 */
function mapAccount(row) {
    const id = textOf(row?.id);
    const label = textOf(row?.label);
    const status = statusOf(row?.status);
    const capabilities = capabilitiesOf(row);
    const buckets = readBalanceBuckets(row);
    const quotas = quotasOf(capabilities, buckets);
    const lastOkAt = toMillis(row?.lastOkAt ?? row?.last_ok_at);
    const expiresAt = toMillis(row?.cardExpiresAt ?? row?.card_expires_at ?? row?.expiresAt);
    const coolingUntil = toMillis(row?.cooldownUntil ?? row?.cooldown_until ?? row?.coolingUntil);
    const failStreak = numberOrNull(row?.failStreak ?? row?.fail_streak);
    return {
        id,
        channelId: CHANNEL_ID,
        name: label === '' ? id : label,
        status,
        routable: routableOf(status, buckets),
        capabilities,
        balance: balanceOf(buckets, lastOkAt),
        quotas,
        // 显式给内核门卫认的旧字段名，避免它按状态词再推断一遍
        enabled: status !== 'disabled',
        hasCredentials: row?.hasCredentials !== false,
        needsRelogin: status === 'relogin',
        expiresAt,
        coolingUntil,
        cooldownUntil: coolingUntil,
        limited: status === 'limited',
        failStreak,
        lastOkAt,
        lastError: textOf(row?.lastError ?? row?.last_error),
        meta: {
            family: textOf(row?.family),
            groupId: textOf(row?.groupId ?? row?.group_id),
            source: textOf(row?.source)
        }
    };
}

/**
 * 模型目录：从账号 capabilities 并集生成，GLM 系列给 1M / 128K 能力位。
 *
 * @param {object[]} accounts 契约账号列表
 * @returns {object[]} 契约模型列表
 */
function buildModels(accounts) {
    const map = new Map();
    for (const account of accounts) {
        for (const model of account.capabilities) {
            const key = model.toLowerCase();
            if (!map.has(key)) {
                map.set(key, model);
            }
        }
    }
    const rows = [];
    for (const [key, model] of map.entries()) {
        const isGlm = key.includes('glm');
        rows.push({
            id: model,
            name: model,
            channelId: CHANNEL_ID,
            enabled: true,
            capabilities: {
                maxInputTokens: isGlm ? GLM_MAX_INPUT_TOKENS : 0,
                maxOutputTokens: isGlm ? GLM_MAX_OUTPUT_TOKENS : 0,
                supportsImages: false,
                supportsToolCall: true,
                supportsReasoning: true
            },
            pricing: null,
            reasoningLevels: [],
            meta: { accessKind: ADAPTER_KIND }
        });
    }
    rows.sort((left, right) => left.id.localeCompare(right.id));
    return rows;
}

/**
 * 取规格档位表：优先 config.routing.tiers，缺省用 groupReconciler 的 USAGE_TIERS。
 *
 * @param {object} config 运行配置
 * @returns {object[]} 档位表
 */
function tiersOfConfig(config) {
    const tiers = config?.routing?.tiers;
    if (Array.isArray(tiers) && tiers.length > 0) {
        return tiers;
    }
    return USAGE_TIERS;
}

/**
 * 模型最高可服务档位：复用 groupReconciler 的 maxTierOf（含 5% 规格容差），
 * 保证 zcode2api 与 Agent2API 的跨接入档位口径一致。
 * 例：GLM-5.4 的 1M / 128K 满足 t1~t4，不满足 t5（要 200K 输出），返回 4。
 *
 * @param {object} capabilities 模型能力位
 * @param {object[]} tiers 档位表
 * @returns {number} 最高档序号；一档都不满足返回 0
 */
function maxTierOfCapabilities(capabilities, tiers) {
    return maxTierOf(capabilities, tiers);
}

/**
 * 池组：每模型一个成员，账号必须支持该模型且该模型 remaining>0。
 *
 * 口径：quota 缺失视为「余额未知」，不进池（避免对没读余额的号派单）；
 * snapshot 的 routable 仍按契约「没有桶按 active」标 true。
 *
 * @param {object[]} accounts 契约账号列表
 * @param {object[]} models 契约模型列表
 * @param {object[]} tiers 规格档位表
 * @returns {object[]} 契约池组列表
 */
function buildPools(accounts, models, tiers) {
    const members = [];
    for (const model of models) {
        const accountIds = [];
        for (const account of accounts) {
            if (account.status !== 'active') {
                continue;
            }
            const supported = account.capabilities.some(item => item.toLowerCase() === model.id.toLowerCase());
            if (!supported) {
                continue;
            }
            const quota = account.quotas.find(item => item.model.toLowerCase() === model.id.toLowerCase());
            if (!quota) {
                continue;
            }
            // remaining=null 是「还没读到余额」，按未知放行（上游真没额度会回 429，Router 冷却该号）；
            // 只有明确读到 <=0 才判死
            if (quota.remaining !== null && quota.remaining <= 0) {
                continue;
            }
            accountIds.push(account.id);
        }
        members.push({
            channelId: CHANNEL_ID,
            model: model.id,
            accounts: accountIds,
            capabilities: model.capabilities,
            maxTier: maxTierOfCapabilities(model.capabilities, tiers),
            gatewayOrder: 0
        });
    }
    return [{ id: POOL_ID, name: 'ZCode', members }];
}

/**
 * 创建 zcode2api 接入适配器。
 *
 * @param {object} options
 * @param {object} options.config 运行配置（routing.access.zcode2api）
 * @param {Function} [options.logLine] 日志函数
 * @param {Function} [options.fetchImpl] fetch 实现（测试注入）
 * @param {object} [options.dbReader] 只读库读数（测试注入；缺省建真实只读入口）
 * @param {Function} [options.readFileImpl] 管理密码文件读取实现（测试注入）
 * @returns {object} v1 适配器实例
 */
export function createZcode2apiAdapter({
    config,
    logLine = () => {},
    fetchImpl,
    dbReader,
    readFileImpl
} = {}) {
    /**
     * 当前 zcode2api 配置块（容错空配置）。
     *
     * @returns {object} 配置
     */
    function settingsOf() {
        const value = config?.routing?.access?.zcode2api;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            return value;
        }
        return {};
    }

    /** 测试注入的固定读数；生产按当前配置懒建只读入口 */
    const injectedReader = dbReader;
    let defaultReader = null;
    let defaultReaderDbFile = '';

    /**
     * 当前只读库入口：配置里的 dbFile 变了就重建（句柄仍在每次查询时单独开关）。
     *
     * @returns {object} 读数入口
     */
    function currentReader() {
        if (injectedReader) {
            return injectedReader;
        }
        const current = settingsOf();
        const dbFile = textOf(current.dbFile);
        if (!defaultReader || dbFile !== defaultReaderDbFile) {
            defaultReader = createZcode2apiDb({ config, logLine });
            defaultReaderDbFile = dbFile;
        }
        return defaultReader;
    }

    /** 管理端客户端按当前配置懒建；adminUrl / 密码文件变了就换一个会话 */
    let adminInstance = null;
    let adminSettingsKey = '';

    /**
     * 当前管理端客户端。
     *
     * @returns {object} 管理端客户端
     */
    function currentAdmin() {
        const current = settingsOf();
        const key = `${textOf(current.adminUrl)}|${textOf(current.adminPasswordFile)}`;
        if (!adminInstance || key !== adminSettingsKey) {
            if (adminInstance) {
                // 换网关 / 换密码后旧 key 不能继续用：清掉明文缓存，下一轮按新网关重建
                groups.clearSecrets();
                lastFailureSignature = '';
            }
            adminInstance = createZcode2apiAdmin({
                settings: current,
                fetchImpl: fetchImpl ?? globalThis.fetch,
                logLine,
                readFileImpl
            });
            adminSettingsKey = key;
        }
        return adminInstance;
    }

    /**
     * 管理端代理：方法调用时才解析当前客户端，配置热更新不用重建 groups（保住内存 key 缓存）。
     */
    const admin = {
        login: () => currentAdmin().login(),
        listAccounts: () => currentAdmin().listAccounts(),
        listGroups: () => currentAdmin().listGroups(),
        listKeys: () => currentAdmin().listKeys(),
        createGroup: input => currentAdmin().createGroup(input),
        updateAccountGroup: (accountId, groupId, expectedGroupId) => currentAdmin().updateAccountGroup(accountId, groupId, expectedGroupId),
        createKey: input => currentAdmin().createKey(input),
        getKeySecret: keyId => currentAdmin().getKeySecret(keyId)
    };
    const groups = createZcode2apiGroups({ admin, logLine });

    /** 最近一次快照（isModelEnabled / isAccountRoutable 复用） */
    let lastSnapshot = null;
    /** 快照缓存时刻：hub 每 5 秒 refresh，直接读库太频繁，10 秒内的快照复用 */
    let lastSnapshotAt = 0;
    const SNAPSHOT_TTL_MS = 10 * 1000;
    /** 最近一次库读错误（同一错误只记一次日志） */
    let lastDbError = '';
    /** 最近一次单号组同步错误（同一错误只记一次日志） */
    let lastSyncError = '';
    /** 最近一次失败清单签名：失败内容没变就不再刷日志 */
    let lastFailureSignature = '';
    /** 正在跑的同步（单飞）：开机 / 定时 / 改接入开关三处都会触发，不能并发出两份建组请求 */
    let syncing = null;

    /**
     * 组装快照；库读失败不抛错，沿用上一份成功快照（从未成功过才用空账号 + health 标记）。
     *
     * 为什么要沿用：hub 的合并口径是「适配器 snapshot 抛错才保留上一份成功快照」。
     * 适配器自己吞掉读库错误、回一份空账号，hub 会把它当成本轮成功、覆盖掉上一份，
     * 结果一次 SQLite 短暂读失败（database is locked 之类）就让 zcode2api 的全部账号
     * 从选路里消失一轮。这里自己兜住：读库失败且有上一份成功快照时，账号 / 模型 / 池组
     * 原样带回，只把 health 标成失败（页面能看到错误，选路不受瞬时抖动影响）。
     *
     * @param {boolean} [force] true = 跳过缓存现读一次（测试 / 手动刷新用）
     * @returns {object} 契约 v1 快照（未归一）
     */
    function snapshot(force = false) {
        const now = Date.now();
        // hub 每 5 秒 refresh：10 秒内直接复用上一份，别每次都开 SQLite
        if (!force && lastSnapshot && now - lastSnapshotAt < SNAPSHOT_TTL_MS) {
            return lastSnapshot;
        }
        let rows = [];
        let errorText = '';
        try {
            rows = currentReader().accounts();
        } catch (error) {
            errorText = messageOf(error);
            rows = null;
        }
        // rows === null 表示这次读库失败（与「读到空清单」区分：空清单是上游真的没号）
        const readFailed = rows === null;
        if (!Array.isArray(rows)) {
            rows = [];
        }
        if (errorText) {
            if (errorText !== lastDbError) {
                lastDbError = errorText;
                logLine('zcode2api', `账号快照读取失败：${errorText}`);
            }
        } else {
            lastDbError = '';
        }
        // 读库失败且以前成功过：沿用上一份账号 / 模型 / 池组，只换 health 与读数时刻。
        // syncedAt 保留上一次成功读库的时间（数据真实年龄），别写成 now 假装刚同步过。
        if (readFailed && lastSnapshot) {
            const carried = {
                ...lastSnapshot,
                health: { ok: false, version: '', detail: errorText, checkedAt: now }
            };
            lastSnapshot = carried;
            lastSnapshotAt = now;
            return carried;
        }
        const accounts = [];
        for (const row of rows) {
            const account = mapAccount(row);
            if (account.id) {
                accounts.push(account);
            }
        }
        const models = buildModels(accounts);
        const pools = buildPools(accounts, models, tiersOfConfig(config));
        const result = {
            syncedAt: now,
            health: {
                ok: errorText === '',
                version: '',
                detail: errorText,
                checkedAt: now
            },
            channels: [
                { id: CHANNEL_ID, label: 'ZCode', familyKey: CHANNEL_ID }
            ],
            accounts,
            models,
            pools
        };
        lastSnapshot = result;
        lastSnapshotAt = now;
        return result;
    }

    /**
     * 当前快照（没有就现读一份）。
     *
     * @returns {object} 快照
     */
    function currentSnapshot() {
        if (lastSnapshot) {
            return lastSnapshot;
        }
        return snapshot();
    }

    /**
     * 解析出站目标：该账号的专用 key 必须在内存缓存里。
     *
     * @param {{channelId?: string, model?: string, accountId?: string}} input 选路结果
     * @returns {object} 目标或未就绪原因
     */
    function resolveTarget({ channelId, model, accountId } = {}) {
        if (channelId && channelId !== CHANNEL_ID) {
            return { ok: false, reason: `未知渠道：${channelId}` };
        }
        const secret = groups.secretOf(accountId);
        if (!secret) {
            return { ok: false, reason: '单号 key 未就绪' };
        }
        const modelId = textOf(model);
        if (!modelId) {
            return { ok: false, reason: '缺少模型 id' };
        }
        const baseUrl = textOf(settingsOf().baseUrl);
        if (!baseUrl) {
            return { ok: false, reason: 'zcode2api 网关地址未配置' };
        }
        return {
            ok: true,
            baseUrl,
            apiKey: secret,
            outboundModel: modelId
        };
    }

    /**
     * 单号通道是否就绪：内存里已有该账号的专用 key。
     *
     * @param {string} channelId 渠道 id
     * @param {string} model 模型 id
     * @param {string} accountId 账号 id
     * @returns {boolean} true = 可以发
     */
    function isTargetReady(channelId, model, accountId) {
        return groups.secretOf(accountId) !== '';
    }

    /**
     * 账号 × 模型是否被限制器拦下：zcode2api 没有独立限制器读数，恒为 false。
     *
     * @returns {boolean} false
     */
    function isAccountModelBlocked() {
        return false;
    }

    /**
     * 账号是否可参与选路：以快照里的 routable 为准。
     *
     * @param {object} account 合并后的账号
     * @returns {boolean} true = 可路由
     */
    function isAccountRoutable(account) {
        const id = textOf(account?.id);
        const rows = currentSnapshot().accounts;
        for (const row of rows) {
            if (row.id === id) {
                return row.routable === true;
            }
        }
        return account?.routable === true;
    }

    /**
     * 渠道 × 模型是否启用：查模型清单（未知模型按不启用）。
     *
     * @param {string} channelId 渠道 id
     * @param {string} model 模型 id
     * @returns {boolean} true = 启用
     */
    function isModelEnabled(channelId, model) {
        if (channelId && channelId !== CHANNEL_ID) {
            return false;
        }
        const target = textOf(model).toLowerCase();
        if (!target) {
            return false;
        }
        for (const row of currentSnapshot().models) {
            if (row.id.toLowerCase() === target) {
                return row.enabled !== false;
            }
        }
        return false;
    }

    /**
     * 条目计价：zcode2api 没有公开计价，返回 null。
     *
     * @returns {null} null
     */
    function entryPricing() {
        return null;
    }

    /**
     * 接入专属失败分级：只做一次规则表查询，语义与时长都写在 providerFailureRules.js，
     * 本适配器不再保留第二份判断（2026-12-08 搬表）。
     *
     * 规则表里属于本接入的两条（provider 写 'zcode'、access 写 'zcode2api'）：
     * - 404 且模型不认识 / 不允许 → routeEmptyOther：条目排除 60 秒、换渠道重试，不透传；
     * - 401 / 403 → auth：冷却该号 600 秒、渠道不退避、换渠道重试，不透传。
     * 其余交给通用分级（返回 null）。
     *
     * 匹配口径与搬表前一致：按**整段正文小写后**做子串识别（上游可能回纯文本，
     * 不一定有 JSON 错误体），所以这里把正文当 message 传进去，而不是先解析 code。
     *
     * 说明：proxy 仍会在 classifyFailure 之后调用本方法做一次补丁覆盖。通用分级已经按
     * accessId 走同一张规则表，这里返回同一份结果，两边不会漂移；对纯文本正文这类
     * 通用分级解析不出错误码的情况，本方法仍能兜住。
     *
     * @param {{status?: number, bodyText?: string}} input 失败上下文
     * @returns {object|null} decision 补丁（规则表命中的 decision），没命中返回 null
     */
    function classifyError({ status = 0, bodyText = '' } = {}) {
        const text = String(bodyText ?? '').toLowerCase();
        const rule = matchProviderRule({
            provider: CHANNEL_ID,
            status,
            message: text,
            accessId: ADAPTER_ID
        });
        if (!rule) {
            return null;
        }
        return { ...rule.decision };
    }

    /**
     * 同步单号组：建组 / 建 key / 移号全部幂等，失败只记日志不抛。
     *
     * 单飞：开机同步、定时同步、`PUT /api/router/access` 保存后的补同步三处都会调进来。
     * 并发跑两份 ensureIsolation 时，第二份会拿同一份旧清单去建同名组 / key（409 duplicate_name），
     * 还会用同一个 expected_group_id 抢改账号分组（409 group_conflict），日志里冒出一批假失败。
     * 正在跑就直接返回同一个 Promise，让调用方等这一轮结果。
     *
     * @param {string} [reason] 触发原因
     * @returns {Promise<void>} 完成
     */
    async function sync(reason = 'manual') {
        const current = settingsOf();
        if (current.enabled !== true) {
            return;
        }
        if (current.manageAccounts !== true) {
            return;
        }
        if (syncing) {
            return syncing;
        }
        const accountFamilies = Array.isArray(current.accountFamilies) ? current.accountFamilies : [];
        syncing = runSync(reason, accountFamilies).finally(() => {
            syncing = null;
        });
        return syncing;
    }

    /**
     * 同步主体：建组 / 建 key / 移号（由 sync 单飞调度）。
     *
     * @param {string} reason 触发原因
     * @param {string[]} accountFamilies family 白名单
     * @returns {Promise<void>} 完成
     */
    async function runSync(reason, accountFamilies) {
        try {
            const result = await groups.ensureIsolation({ accountFamilies });
            lastSyncError = '';
            const changed = result.executed.groups.length
                + result.executed.keys.length
                + result.executed.moves.length;
            // 失败清单只在内容变化时打一条：同一把 key 每 30 秒重试失败不该刷屏
            const failureSignature = result.executed.failures
                .map(item => `${item.accountId}|${item.action}|${item.message}`)
                .sort()
                .join(';');
            if (failureSignature === '') {
                lastFailureSignature = '';
            }
            if (changed > 0 || (failureSignature !== '' && failureSignature !== lastFailureSignature)) {
                lastFailureSignature = failureSignature;
                logLine(
                    'zcode2api',
                    `单号组同步完成（${reason}）：建组 ${result.executed.groups.length} · 建 key ${result.executed.keys.length} · 移号 ${result.executed.moves.length} · 失败 ${result.executed.failures.length}`
                );
            }
        } catch (error) {
            const message = messageOf(error);
            if (message !== lastSyncError) {
                lastSyncError = message;
                logLine('zcode2api', `单号组同步失败（${reason}）：${message}`);
            }
        }
    }

    return {
        id: ADAPTER_ID,
        kind: ADAPTER_KIND,
        label: ADAPTER_LABEL,
        enabled() {
            return settingsOf().enabled === true;
        },
        capabilities: ADAPTER_CAPABILITIES,
        snapshot,
        sync,
        resolveTarget,
        isTargetReady,
        isAccountModelBlocked,
        isAccountRoutable,
        isModelEnabled,
        entryPricing,
        classifyError
    };
}
