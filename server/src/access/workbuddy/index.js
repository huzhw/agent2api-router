import fs from 'node:fs';
import { USAGE_TIERS, maxTierOf } from '../../groupReconciler.js';
import { zeroBalanceBlocked } from '../../registry.js';
import { normalizeBalance } from '../../../../shared/balanceView.js';

/**
 * 日报管家接入适配器（接入 id 仍是 `workbuddy`，页面显示名已改为「日报管家」）：
 * 上游是**日报管家面板给 Router 单独开的不兜底入口**（`/wbhub-router`）。
 *
 * 链路：Router → 面板 18787 `/wbhub-router` → 面板自己选号（会话锁号 + 单时刻单号）→ hub 18791 `/u/<uid>/v1`。
 *
 * 与其它接入的差别（改动前先读）：
 * - **Router 不能定号**：选号、粘性锁号、透明换号全在面板（`uniPoolSticky.js`）。这里只声明一个
 *   「伪账号」代表整个池入口，调度器的单活跃号 / 换号 / 账号冷却对它都作用在「整条渠道」上。
 * - **不进 Router 账本**：面板自己记 `uni_log`，池入口没有 Router 可读的用量源（`usage: false`）。
 * - **余额是池整体积分**：面板 `/wbhub/v1/usage`（转 hub 积分快照）给的是整个池的剩余积分，
 *   逐号余额在面板后面 Router 读不到；零额度硬闸按「整体积分 ≤ 0 且读数新鲜」判（复用 Agent2API 同一个判据）。
 *   逐号 × 模型的 24h 额度窗口与逐号积分另从面板只读接口取来，**只作展示**（挂在伪账号 meta 上）。
 * - **签到不碰**：签到归云端 ECS hub，一个账号只许一个管家（`checkin: false`）。
 * - **不需要在网关侧建组 / 建 key**（`groups: false`）：面板入口本身就是池，Router 零写操作。
 * - **走面板给 Router 单独开的不兜底入口**（`/wbhub-router`）：与 DSH 用的 `/wbhub/v1` 同池、同闸、同记账，
 *   但池里没号 / 4 路满 / 账号闸拒时如实回错、不打回 Router —— 否则会成 Router → 面板 → Router 的回环。
 *
 * 配置（`routing.access.<接入id>.params`，不出后端）：
 * - `baseUrl`：面板入口根地址，缺省 `http://127.0.0.1:18787/wbhub-router`（**不带** `/v1`，代理会自己拼）；
 * - `apiKeyFile`：存面板网关密钥的文件路径（文件内容就是密钥本体）；
 * - `apiKeyEnv`：或者用环境变量名读密钥（与 `apiKeyFile` 二选一）；
 * - `models`：**模型启用名单**（字符串数组，大小写不敏感）。名单里的启用，名单外的仍列在目录里但标停用
 *   （与旧网关口径一致：目录总数不变、只启用少数）；不配或留空 = 全启用。面板目录有几十个模型，
 *   全启用会明显放大选路候选面，所以默认按旧渠道那三个模型收口。
 * - `usageUrl` / `poolQuotaUrl` / `poolCreditsUrl`：三个只读余额口的地址覆盖，缺省分别是
 *   `http://127.0.0.1:18787/wbhub/v1/usage`（池整体积分，带网关密钥）、
 *   `http://127.0.0.1:18787/api/wb-proxy/quota`（逐号 × 模型 24h 窗口）、
 *   `http://127.0.0.1:18787/api/checkin/credits`（逐号积分）。后两个是面板本机无鉴权接口，不带密钥。
 */

const ADAPTER_KIND = 'workbuddy';
const ADAPTER_LABEL = '日报管家';
/** 渠道 id：面板池入口那一段（`/wbhub`）。外部并发闸与失败规则表按这个裸 id 匹配 */
const CHANNEL_ID = 'wbhub';
const CHANNEL_LABEL = '日报管家池';
/** 伪账号 id：代表整个池入口（选号在面板，Router 看不到具体 WorkBuddy 号） */
const PSEUDO_ACCOUNT_ID = 'wbhub-pool';
const POOL_ID = 'wbhub-pool';
/**
 * 面板给 Router 单独开的**不兜底**入口（与 DSH 用的 `/wbhub/v1` 同池、同闸、同记账，
 * 只是池里没号 / 4 路满 / 账号闸拒时如实回错，不打回 Router —— 否则会成 Router → 面板 → Router 回环）。
 */
const DEFAULT_BASE_URL = 'http://127.0.0.1:18787/wbhub-router';
/** 面板余额口：池整体积分（转 hub 积分快照；与旧网关的 Sub2API 余额方案同一个口） */
const DEFAULT_USAGE_URL = 'http://127.0.0.1:18787/wbhub/v1/usage';
/** 面板逐号 × 模型 24h 额度窗口（本机无鉴权，只读） */
const DEFAULT_POOL_QUOTA_URL = 'http://127.0.0.1:18787/api/wb-proxy/quota';
/** 面板逐号积分（本机无鉴权，只读） */
const DEFAULT_POOL_CREDITS_URL = 'http://127.0.0.1:18787/api/checkin/credits';
/** 面板用量概览：workbuddy 今日调用（Router 没有它的账本，面板自己记 uni_log） */
const DEFAULT_USAGE_STATS_URL = 'http://127.0.0.1:18787/api/uni/hub-stats?platform=wb&range=today';
/** 今日用量读数缓存：总览被多页轮询，60 秒内复用一份 */
const USAGE_TTL_MS = 60 * 1000;
/** 模型目录不需要频繁刷：hub 每 5 秒合并一次，60 秒内复用同一份 */
const SNAPSHOT_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;

const ADAPTER_CAPABILITIES = Object.freeze({
    /** 不能按账号定向：账号在面板后面 */
    singleAccount: false,
    /** 有可读的模型目录（面板透传 hub 的 /v1/models） */
    catalog: true,
    /** 有余额读数：面板 `/wbhub/v1/usage` 的池整体积分（逐号余额在面板，Router 读不到） */
    balance: true,
    /** 签到归云端 hub，Router 不碰 */
    checkin: false,
    /** 不需要在网关侧维护单号组 / 单号 key */
    groups: false,
    /** 没有 Router 可读的独立用量源（面板自己记账） */
    usage: false
});

function textOf(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function numberOrZero(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return 0;
    }
    return number;
}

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
 * 时间归一：面板 / hub 给的 `updated_at` 是秒（浮点），换算成毫秒；已经是毫秒的原样返回。
 *
 * @param {unknown} value 时间读数
 * @returns {number} 毫秒时刻；读不到回 0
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

function messageOf(error) {
    return String(error?.message ?? error ?? '');
}

/**
 * 规格档位表：与 Agent2API / zcode2api 同一份口径（配置没配就用内置表）。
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
 * 把面板透传的模型条目（hub `/v1/models` 的形状）翻成契约能力位。
 *
 * `supportsToolCall` 目录里没有这一位，但面板池入口是 OpenAI 兼容口、实际支持工具调用：
 * 不声明会被调度器的「带工具请求工具硬门槛」把整条渠道挡掉（人工名单才能救），所以这里按实测口径声明。
 *
 * @param {object} entry 模型条目
 * @returns {object} 契约能力位
 */
function capabilitiesOf(entry) {
    return {
        maxInputTokens: numberOrZero(entry?.context_length),
        maxOutputTokens: numberOrZero(entry?.max_output_tokens),
        supportsImages: entry?.supports_images === true,
        supportsToolCall: true,
        supportsReasoning: entry?.supports_reasoning === true
    };
}

/**
 * 创建 WorkBuddy 接入适配器。
 *
 * @param {object} options
 * @param {object} options.config 运行配置（读 `routing.access.<接入id>.params`）
 * @param {string} [options.accessId] 接入 id（缺省 workbuddy；同一类型可登记多个接入 id）
 * @param {Function} [options.logLine] 日志函数
 * @param {Function} [options.fetchImpl] fetch 实现（测试注入）
 * @param {Function} [options.readFileImpl] 密钥文件读取实现（测试注入）
 * @param {object} [options.env] 环境变量（测试注入）
 * @returns {object} 适配器实例
 */
export function createWorkbuddyAdapter({
    config,
    accessId = 'workbuddy',
    logLine = () => {},
    fetchImpl = fetch,
    readFileImpl = fs.readFileSync,
    env = process.env
} = {}) {
    let lastSnapshot = null;
    let lastSnapshotAt = 0;
    let lastModels = [];
    /** 池整体积分读数 { remaining, unit, at }；读不到为 null（未查询，不拿 0 冒充） */
    let lastBalance = null;
    /** 逐号 × 模型 24h 额度窗口（只展示） */
    let lastPoolAccounts = [];
    /** 逐号积分（只展示） */
    let lastPoolCredits = [];
    /** 今日用量读数缓存 { at, value } */
    let usageCache = null;
    let lastError = '';
    let currentKeyValue = '';
    let refreshing = null;
    /** 最近一次读密钥文件的失败信息（同一失败只记一次日志，选路热路径不刷屏） */
    let lastKeyError = '';

    /** 本接入的连接参数（`routing.access.<接入id>.params`；没配就空对象） */
    function settingsOf() {
        const params = config?.routing?.access?.[accessId]?.params;
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
            return {};
        }
        return params;
    }

    /**
     * 读模型启用名单（`params.models`，大小写不敏感、去空）。没配 = 空数组 = 全启用。
     *
     * @param {object} settings 接入参数
     * @returns {string[]} 小写化的启用名单
     */
    function enabledModelsOf(settings) {
        if (!Array.isArray(settings.models)) {
            return [];
        }
        return settings.models.map(item => textOf(item).toLowerCase()).filter(Boolean);
    }

    /**
     * 按启用名单给模型打启停：名单里的启用，名单外的**仍列在目录里但标停用**
     * （与旧网关口径一致：目录总数不变、只启用少数；调度器按 `isModelEnabled === false` 拒派）。
     * 没配名单 = 全启用。
     *
     * @param {object[]} models 目录里的模型
     * @param {object} settings 接入参数
     * @returns {object[]} 带 enabled 标记的模型
     */
    function applyModelAllowlist(models, settings) {
        const allow = enabledModelsOf(settings);
        return models.map(model => {
            if (allow.length === 0) {
                return { ...model, enabled: true };
            }
            return { ...model, enabled: allow.includes(model.id.toLowerCase()) };
        });
    }

    /**
     * 读面板池入口的网关密钥：优先 `apiKeyFile`（文件内容就是密钥），其次 `apiKeyEnv`（环境变量名）。
     * 密钥只在内存里用：不进日志、不出后端接口。
     */
    function readKey(settings) {
        const file = textOf(settings.apiKeyFile);
        if (file) {
            try {
                const text = textOf(readFileImpl(file, 'utf8'));
                // 读成功后清掉去重标记：文件修好后再坏，同一个错误要能重新记一条日志
                lastKeyError = '';
                return text;
            } catch (error) {
                // 同一失败只记一次：isTargetReady / resolveTarget 在选路热路径上会反复调到这里，
                // 文件没配好时原来每请求都写一条日志（还会同步读盘一次）。
                const message = messageOf(error);
                if (message !== lastKeyError) {
                    lastKeyError = message;
                    logLine('workbuddy', `读取密钥文件失败：${message}`);
                }
                return '';
            }
        }
        const envName = textOf(settings.apiKeyEnv);
        if (envName) {
            return textOf(env[envName]);
        }
        return '';
    }

    /** 拉面板透传的模型目录（`GET {baseUrl}/v1/models`） */
    async function fetchModels(baseUrl, key) {
        const headers = {};
        if (key) {
            headers.authorization = `Bearer ${key}`;
        }
        const response = await fetchImpl(`${baseUrl}/v1/models`, {
            headers,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });
        if (!response.ok) {
            throw new Error(`模型目录 HTTP ${response.status}`);
        }
        const body = await response.json();
        const list = Array.isArray(body?.data) ? body.data : [];
        const models = [];
        for (const entry of list) {
            const id = textOf(entry?.id);
            if (!id) {
                continue;
            }
            models.push({
                id,
                name: textOf(entry?.name) || id,
                capabilities: capabilitiesOf(entry),
                reasoningLevels: Array.isArray(entry?.reasoning_efforts)
                    ? entry.reasoning_efforts.map(textOf).filter(Boolean)
                    : []
            });
        }
        return models;
    }

    /**
     * 拉池整体积分（面板 `/wbhub/v1/usage`，同一把网关密钥）。
     * 面板读不到 hub 快照时回 502 —— 这里如实当「未查询」，绝不拿 0 冒充。
     *
     * @param {string} usageUrl 余额口地址
     * @param {string} key 面板网关密钥
     * @returns {Promise<{remaining:number, unit:string, at:number}|null>} 读数或 null
     */
    async function fetchUsage(usageUrl, key) {
        try {
            const headers = {};
            if (key) {
                headers.authorization = `Bearer ${key}`;
            }
            const response = await fetchImpl(usageUrl, {
                headers,
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
            });
            if (!response.ok) {
                return null;
            }
            const body = await response.json();
            const remaining = numberOrNull(body?.remaining);
            if (remaining === null) {
                return null;
            }
            return {
                remaining,
                unit: textOf(body?.unit) || 'credit',
                /** hub 的 updated_at 是秒（浮点），换算成毫秒；读不到就用现在 */
                at: toMillis(body?.updated_at) || Date.now()
            };
        } catch (error) {
            logLine('workbuddy', `池整体积分读取失败：${messageOf(error)}`);
            return null;
        }
    }

    /**
     * 拉逐号 × 模型的 24h 额度窗口（面板 `/api/wb-proxy/quota`，本机无鉴权、只读）。
     * 只作展示：选号与额度判定都在面板，Router 不定号。
     *
     * @param {string} url 额度窗口口地址
     * @returns {Promise<object[]>} 按 uid 聚合的窗口读数
     */
    async function fetchPoolQuota(url) {
        try {
            const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
            if (!response.ok) {
                return [];
            }
            const body = await response.json();
            const rows = Array.isArray(body?.rows) ? body.rows : [];
            const byUid = new Map();
            for (const row of rows) {
                const uid = textOf(row?.uid);
                if (!uid) {
                    continue;
                }
                let entry = byUid.get(uid);
                if (!entry) {
                    entry = { uid, nickname: textOf(row?.nickname), realm: textOf(row?.realm), windows: [] };
                    byUid.set(uid, entry);
                }
                entry.windows.push({
                    model: textOf(row?.model),
                    used: numberOrNull(row?.used),
                    budget: numberOrNull(row?.budget),
                    remaining: numberOrNull(row?.remaining),
                    usedPct: numberOrNull(row?.usedPct),
                    windowStartMs: toMillis(row?.windowStartMs),
                    resetAtMs: toMillis(row?.resetAtMs),
                    cooling: row?.cooling === true,
                    estimated: row?.estimated === true
                });
            }
            return [...byUid.values()];
        } catch (error) {
            logLine('workbuddy', `逐号额度窗口读取失败：${messageOf(error)}`);
            return [];
        }
    }

    /**
     * 拉逐号积分（面板 `/api/checkin/credits` 里 platform=workbuddy 的行；本机无鉴权、只读）。
     * 行里的 account 是面板的账号段（不是 uid），所以单独一组展示，不和额度窗口合并。
     *
     * @param {string} url 逐号积分口地址
     * @returns {Promise<object[]>} 逐号积分
     */
    async function fetchPoolCredits(url) {
        try {
            const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
            if (!response.ok) {
                return [];
            }
            const body = await response.json();
            const rows = Array.isArray(body?.credits) ? body.credits : [];
            const list = [];
            for (const row of rows) {
                if (textOf(row?.platform) !== 'workbuddy') {
                    continue;
                }
                list.push({
                    account: textOf(row?.account),
                    total: numberOrNull(row?.total),
                    source: textOf(row?.source)
                });
            }
            return list;
        } catch (error) {
            logLine('workbuddy', `逐号积分读取失败：${messageOf(error)}`);
            return [];
        }
    }

    /** 按模型清单拼契约快照（渠道一条、伪账号一个、池一个） */
    function buildSnapshot(models, now, health) {
        const tiers = tiersOfConfig(config);
        /** 池整体积分：读不到就是 null（未查询，绝不拿 0 冒充）；构造后过一遍形状归一补齐字段 */
        const balance = lastBalance
            ? normalizeBalance({
                remaining: lastBalance.remaining,
                unlimited: false,
                unit: lastBalance.unit,
                /** source = snapshot：零额度硬闸按快照新鲜度判（与 Agent2API 同一口径） */
                source: 'snapshot',
                at: lastBalance.at
            })
            : null;
        /** 零额度硬闸：整体积分 ≤ 0 且读数新鲜才不选这条渠道；读数过期就放行（不拿旧 0 长期挡渠道） */
        const routable = !zeroBalanceBlocked({ balance, usageAt: lastBalance?.at ?? 0, now });
        // 池成员只放**启用**的模型：停用的进了池也不会被派（调度器按 modelDisabled 拒），
        // 只会把排名 / 候选面撑大。停用的模型仍列在目录里（模型目录页照常显示「停用」）。
        const enabledModels = models.filter(model => model.enabled !== false);
        const members = enabledModels.map(model => ({
            channelId: CHANNEL_ID,
            model: model.id,
            /** 池入口只有一个伪账号：能不能用由面板的池决定，Router 逐号门卫对它没有意义 */
            accounts: [PSEUDO_ACCOUNT_ID],
            capabilities: model.capabilities,
            maxTier: maxTierOf(model.capabilities, tiers),
            gatewayOrder: 0
        }));
        return {
            syncedAt: now,
            health,
            channels: [
                {
                    id: CHANNEL_ID,
                    label: CHANNEL_LABEL,
                    familyKey: CHANNEL_ID,
                    meta: { note: '日报管家池入口：选号在面板（会话锁号 + 单时刻单号）' }
                }
            ],
            accounts: [
                {
                    id: PSEUDO_ACCOUNT_ID,
                    channelId: CHANNEL_ID,
                    name: '日报管家池入口（选号在面板）',
                    status: 'active',
                    enabled: true,
                    /** 整体积分归零且读数新鲜时为 false：整条渠道不参与选路 */
                    routable,
                    /** 伪账号能服务的模型：同样只算启用的（停用的进不了池） */
                    capabilities: enabledModels.map(model => model.id),
                    /** 池整体积分（面板 /wbhub/v1/usage）；读不到为 null = 未查询，绝不拿 0 冒充 */
                    balance,
                    /** 逐号额度在面板后面，Router 给不出按模型额度桶 */
                    quotas: [],
                    /** 逐号读数只作展示（选号与额度判定都在面板） */
                    meta: {
                        poolAccounts: lastPoolAccounts,
                        poolCredits: lastPoolCredits
                    }
                }
            ],
            models: models.map(model => ({
                id: model.id,
                channelId: CHANNEL_ID,
                name: model.name,
                /** 启用名单外的模型仍列在目录里但标停用（与旧网关口径一致） */
                enabled: model.enabled !== false,
                capabilities: model.capabilities,
                /** 面板不透传计价：null = 未定价 */
                pricing: null,
                reasoningLevels: model.reasoningLevels,
                meta: { accessKind: ADAPTER_KIND }
            })),
            pools: [
                {
                    id: POOL_ID,
                    name: CHANNEL_LABEL,
                    members
                }
            ]
        };
    }

    /** 后台刷新模型目录：hub 的 refresh 是同步的，不能在 snapshot() 里 await */
    function refresh() {
        if (refreshing) {
            return refreshing;
        }
        refreshing = (async () => {
            const now = Date.now();
            const settings = settingsOf();
            const baseUrl = textOf(settings.baseUrl) || DEFAULT_BASE_URL;
            const key = readKey(settings);
            currentKeyValue = key;
            if (!key) {
                lastError = '面板池入口密钥未配置（params.apiKeyFile 或 params.apiKeyEnv）';
                lastBalance = null;
                lastPoolAccounts = [];
                lastPoolCredits = [];
                lastSnapshot = buildSnapshot(lastModels, now, { ok: false, version: '', detail: lastError, checkedAt: now });
                lastSnapshotAt = now;
                return;
            }
            try {
                const models = applyModelAllowlist(await fetchModels(baseUrl, key), settings);
                lastModels = models;
                lastError = '';
                lastSnapshot = buildSnapshot(models, now, { ok: true, version: '', detail: '', checkedAt: now });
            } catch (error) {
                lastError = messageOf(error);
                if (lastError !== '') {
                    logLine('workbuddy', `模型目录读取失败：${lastError}`);
                }
                // 读失败沿用上一份模型清单（面板可能只是短暂抖一下），健康标记如实写失败
                lastSnapshot = buildSnapshot(lastModels, now, { ok: false, version: '', detail: lastError, checkedAt: now });
            }
            // 余额与逐号读数各自兜错（读不到不影响目录与选路），三个口并行拉
            const usageUrl = textOf(settings.usageUrl) || DEFAULT_USAGE_URL;
            const quotaUrl = textOf(settings.poolQuotaUrl) || DEFAULT_POOL_QUOTA_URL;
            const creditsUrl = textOf(settings.poolCreditsUrl) || DEFAULT_POOL_CREDITS_URL;
            const [usage, poolAccounts, poolCredits] = await Promise.all([
                fetchUsage(usageUrl, key),
                fetchPoolQuota(quotaUrl),
                fetchPoolCredits(creditsUrl)
            ]);
            lastBalance = usage;
            lastPoolAccounts = poolAccounts;
            lastPoolCredits = poolCredits;
            // 余额 / 逐号读数变了也要重出一份快照（伪账号的 balance / routable / meta 跟着变）
            lastSnapshot = buildSnapshot(lastModels, now, lastSnapshot.health);
            lastSnapshotAt = now;
        })().catch(error => {
            // 后台刷新是 `void refresh()` 发起的，没人接它：这里必须自己兜住。
            // 原来没有 catch —— 只要 buildSnapshot / 后续几步抛出意料外的异常
            // （比如 tiers 配置形状不对），就会变成 unhandledRejection，
            // Node 默认直接终止进程，一条渠道的目录解析问题会拖垮整个 Router。
            lastError = messageOf(error);
            logLine('workbuddy', `后台刷新异常：${lastError}`);
        }).finally(() => {
            refreshing = null;
        });
        return refreshing;
    }

    /**
     * 契约快照（同步）：缓存过期就后台刷一份，本次仍返回上一份（没有就空快照）。
     *
     * @param {boolean} [force] true = 不看 TTL，立刻在后台刷一份（测试与手动刷新用）
     * @returns {object} 契约 v1 快照（未归一）
     */
    function snapshot(force = false) {
        const now = Date.now();
        if (force || !lastSnapshot || now - lastSnapshotAt >= SNAPSHOT_TTL_MS) {
            void refresh();
        }
        if (lastSnapshot) {
            return lastSnapshot;
        }
        return buildSnapshot([], now, { ok: false, version: '', detail: '模型目录还没读到', checkedAt: now });
    }

    /**
     * 解析出站目标：面板入口（地址 + 面板网关密钥 + 真实模型 id）。
     *
     * @param {{channelId?: string, model?: string, accountId?: string}} input 选路结果
     * @returns {object} 目标或未就绪原因
     */
    function resolveTarget({ channelId, model } = {}) {
        if (channelId && channelId !== CHANNEL_ID) {
            return { ok: false, reason: `未知渠道：${channelId}` };
        }
        const settings = settingsOf();
        const baseUrl = textOf(settings.baseUrl) || DEFAULT_BASE_URL;
        if (!currentKeyValue) {
            // 快照还没刷过就先读一次密钥，别让首轮请求因为时序拿不到 key
            currentKeyValue = readKey(settings);
        }
        if (!currentKeyValue) {
            return { ok: false, reason: '面板池入口密钥未配置（params.apiKeyFile 或 params.apiKeyEnv）' };
        }
        if (!model) {
            return { ok: false, reason: '缺少模型 id' };
        }
        return {
            ok: true,
            baseUrl,
            apiKey: currentKeyValue,
            outboundModel: model,
            accessId,
            channelId: CHANNEL_ID
        };
    }

    /** 目标是否就绪：密钥读到就能发（池里有没有号由面板判，Router 逐号门卫对它没意义） */
    function isTargetReady(channelId) {
        if (channelId && channelId !== CHANNEL_ID) {
            return false;
        }
        if (!currentKeyValue) {
            currentKeyValue = readKey(settingsOf());
        }
        return currentKeyValue !== '';
    }

    /** 伪账号没有「号 × 模型」权限概念：面板池里没号时回 429，由 classifyError / 规则表处理 */
    function isAccountModelBlocked() {
        return false;
    }

    /** 伪账号是否可路由：密钥读到就算可用（选号在面板） */
    function isAccountRoutable(account) {
        if (account && account.routable === false) {
            return false;
        }
        return isTargetReady(CHANNEL_ID);
    }

    /**
     * 模型启停：配了 `params.models` 就只有名单里的算启用（名单外的调度器按 modelDisabled 拒派）；
     * 没配 = 全启用。面板池本身不区分启停，这层是 Router 自己的收口。
     */
    function isModelEnabled(channelId, model) {
        if (channelId && channelId !== CHANNEL_ID) {
            return false;
        }
        const allow = enabledModelsOf(settingsOf());
        if (allow.length === 0) {
            return true;
        }
        return allow.includes(textOf(model).toLowerCase());
    }

    /** 计价：面板不透传，参考价是 null（页面写「未定价」，不拿 0 冒充） */
    function entryPricing() {
        return null;
    }

    /**
     * 今日用量（只读）：面板 `/api/uni/hub-stats?platform=wb&range=today` 的 totals。
     *
     * Router 没有 workbuddy 的账本（面板自己记 `uni_log`），总览的「今日调用 / 成功率 / token」从这里取；
     * 读不到回 null，页面写「—」，绝不拿别家的账冒充。
     *
     * @returns {Promise<{requests:number, ok:number, fail:number, totalTokens:number}|null>} 今日读数
     */
    async function usageToday() {
        const now = Date.now();
        if (usageCache && now - usageCache.at < USAGE_TTL_MS) {
            return usageCache.value;
        }
        const url = textOf(settingsOf().usageStatsUrl) || DEFAULT_USAGE_STATS_URL;
        let value = null;
        try {
            const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
            if (response.ok) {
                const body = await response.json();
                const totals = body?.totals;
                const requests = numberOrNull(totals?.requests);
                if (requests !== null) {
                    const errors = numberOrZero(totals?.errors);
                    value = {
                        requests,
                        ok: Math.max(0, requests - errors),
                        fail: errors,
                        totalTokens: numberOrZero(totals?.totalTokens)
                    };
                }
            }
        } catch (error) {
            logLine('workbuddy', `今日用量读取失败：${messageOf(error)}`);
        }
        usageCache = { at: now, value };
        return value;
    }

    /**
     * 失败分级补充：面板的业务码（`panel_inflight_limit`）由渠道专属规则表按 `access: 'workbuddy'` 认，
     * 其余走通用 HTTP 分级（429 池里没号 / 5xx / 超时）。这里不另立一套，避免和规则表两处真源。
     */
    function classifyError() {
        return null;
    }

    // 注册后立刻刷一次，别让首轮 hub 合并拿到空目录
    void refresh();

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
        usageToday,
        classifyError
    };
}
