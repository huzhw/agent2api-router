import fs from 'node:fs';
import { createBalanceSource } from '../balanceSource.js';
import { maxTierOf, USAGE_TIERS } from '../../groupReconciler.js';
import { zeroBalanceBlocked } from '../../registry.js';

/**
 * DevEco Code 接入适配器（契约 v1）。
 *
 * 上游是本机桥 `opencode2api`（默认 http://127.0.0.1:11000）：
 *   华为 DevEco Code 官方无头服务（14096）→ 桥翻译成 OpenAI 兼容口 → Router 转发。
 *
 * 这一家的特点决定了适配器可以很短：
 * - **只有一个账号**：华为个人号的登录态由官方客户端自己管，Router 这边看不到账号池，
 *   所以固定一个伪账号（`deveco-primary`），不建组、不建 key、不改网关库；
 * - **模型目录很小**：桥的 `GET /v1/models` 就两个模型（DeepSeek V4.1 Flash / GLM 5.3），
 *   30 秒 TTL 拉一次足够；
 * - **额度走通用层**：华为用量在官方服务的 `/stats/quota`（只读口），映射由通用模块
 *   `access/balanceSource.js` 按 `params.balanceUrl` + `params.balanceMap` 声明式解析，
 *   本适配器不写死华为的字段名；
 * - **不签到、不记账**：签到归官方客户端，用量账本走网关那套（本接入 `usage: false`）。
 *
 * 配置（`routing.access.deveco.params`，不出后端接口）：
 * - `baseUrl`：桥的根地址，缺省 `http://127.0.0.1:11000`（不带 `/v1`，proxy 会拼）；
 * - `apiKey` / `apiKeyFile`：桥的 Bearer 密钥（文件优先，文件内容就是密钥本身）；
 * - `models`：模型启用名单（小写、去空）；不配 = 全启用；
 * - `contextTokens` / `outputTokens`：模型能力位兜底（桥不下发能力位），缺省 1M / 300K；
 * - `balanceUrl` / `balanceMap`：额度口与字段映射（通用层读，详见 balanceSource.js）。
 */

const ADAPTER_KIND = 'deveco';
const ADAPTER_LABEL = 'DevEco Code';
const CHANNEL_ID = 'deveco';
/** 固定伪账号 id：单账号渠道，id 只在 Router 内部做命名空间，不映射到任何上游字段 */
const ACCOUNT_ID = 'deveco-primary';
const DEFAULT_BASE_URL = 'http://127.0.0.1:11000';
/** 模型目录缓存时长：桥后面是华为会话协议，目录基本不变，30 秒够新 */
const SNAPSHOT_TTL_MS = 30_000;
const FETCH_TIMEOUT_MS = 10_000;
/** 能力位兜底：桥只回 id/name，不带宽上下文与输出上限 */
const DEFAULT_CONTEXT_TOKENS = 1_000_000;
const DEFAULT_OUTPUT_TOKENS = 300_000;

/** 接入能力位：单账号 + 有目录 + 有额度读数（额度走通用层，映射声明式配） */
const ADAPTER_CAPABILITIES = Object.freeze({
    singleAccount: true,
    catalog: true,
    balance: true,
    checkin: false,
    groups: false,
    usage: false
});

/** 取非空字符串；非字符串一律折成空串 */
function textOf(value) {
    if (typeof value === 'string') {
        return value.trim();
    }
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

/** 数值归一：非有限数按 0 处理 */
function numberOrZero(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return 0;
    }
    return number;
}

/** 正整数兜底：缺省 / 非法 / <=0 一律回落 fallback */
function positiveOr(value, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        return fallback;
    }
    return Math.round(number);
}

/**
 * 档位表：读配置里的 routing.tiers（人工调过的档位线），缺省回默认表。
 * 与调度器同一份来源，档位判定才不会两处口径。
 *
 * @param {object} config 运行配置
 * @returns {Array<object>} 档位列表
 */
function tiersOfConfig(config) {
    const tiers = config?.routing?.tiers;
    if (Array.isArray(tiers) && tiers.length > 0) {
        return tiers;
    }
    return USAGE_TIERS;
}

/**
 * 创建 DevEco Code 接入适配器。
 *
 * @param {object} options
 * @param {object} options.config 运行配置（读 `routing.access.<接入id>.params`）
 * @param {string} [options.accessId] 接入 id（缺省 deveco）
 * @param {Function} [options.logLine] 日志函数
 * @param {Function} [options.fetchImpl] fetch 实现（测试注入）
 * @param {Function} [options.readFileImpl] 密钥文件读取实现（测试注入）
 * @param {object} [options.env] 环境变量（测试注入）
 * @returns {object} 适配器实例
 */
export function createDevecoAdapter({
    config,
    accessId = 'deveco',
    logLine = () => {},
    fetchImpl = fetch,
    readFileImpl = fs.readFileSync,
    env = process.env
} = {}) {
    /** 最近一次目录读数：{ models, error, at } */
    let state = { models: [], error: '', at: 0 };
    /** 最近一次读到的桥密钥（内存缓存；文件临时读不到时用旧值顶上） */
    let keyCache = '';
    /** 密钥读取的错误只记一次，避免每轮刷日志 */
    let lastKeyError = '';
    /** 额度读数（通用层）：{ usage, balance }，读不到两个都是 null */
    const balanceSource = createBalanceSource({ config, accessId, logLine, fetchImpl });

    /** 本接入的 params（缺省空对象；不把库里的原始结构暴露给调用方） */
    function settingsOf() {
        const params = config?.routing?.access?.[accessId]?.params;
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
            return {};
        }
        return params;
    }

    /** 桥根地址：去尾斜杠；proxy 会自己拼 `/v1/chat/completions` */
    function baseUrlOf(settings) {
        const text = textOf(settings.baseUrl).replace(/\/+$/, '');
        if (text) {
            return text;
        }
        return DEFAULT_BASE_URL;
    }

    /**
     * 读桥的 Bearer 密钥：`apiKeyFile`（文件内容即密钥）优先，其次 `apiKey`，最后 `apiKeyEnv`。
     * 密钥只在内存里用：不进日志、不出后端接口。
     */
    function readKey(settings) {
        const file = textOf(settings.apiKeyFile);
        if (file) {
            try {
                const text = textOf(readFileImpl(file, 'utf8'));
                lastKeyError = '';
                keyCache = text;
                return text;
            } catch (error) {
                const message = error?.message || String(error);
                if (message !== lastKeyError) {
                    lastKeyError = message;
                    logLine(ADAPTER_KIND, `读取桥密钥文件失败：${message}`);
                }
                return keyCache;
            }
        }
        const direct = textOf(settings.apiKey);
        if (direct) {
            keyCache = direct;
            return direct;
        }
        const envName = textOf(settings.apiKeyEnv);
        if (envName) {
            const value = textOf(env[envName]);
            keyCache = value;
            return value;
        }
        return keyCache;
    }

    /** 模型启用名单（params.models，小写、去空）；空数组 = 全启用 */
    function enabledModelsOf(settings) {
        if (!Array.isArray(settings.models)) {
            return [];
        }
        return settings.models.map(item => textOf(item).toLowerCase()).filter(Boolean);
    }

    /** 能力位兜底：桥不带宽上下文 / 输出上限，按 params 或默认值补 */
    function capabilitiesOf(settings) {
        return {
            maxInputTokens: positiveOr(settings.contextTokens, DEFAULT_CONTEXT_TOKENS),
            maxOutputTokens: positiveOr(settings.outputTokens, DEFAULT_OUTPUT_TOKENS),
            supportsImages: false,
            supportsToolCall: true,
            supportsReasoning: true
        };
    }

    /** 拉桥的模型目录（`GET {baseUrl}/v1/models`） */
    async function refresh(force = false) {
        const now = Date.now();
        if (!force && state.at > 0 && now - state.at < SNAPSHOT_TTL_MS) {
            return;
        }
        const settings = settingsOf();
        const baseUrl = baseUrlOf(settings);
        const key = readKey(settings);
        try {
            const headers = {};
            if (key) {
                headers.authorization = `Bearer ${key}`;
            }
            const response = await fetchImpl(`${baseUrl}/v1/models`, {
                headers,
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const body = await response.json();
            const list = Array.isArray(body?.data) ? body.data : [];
            const caps = capabilitiesOf(settings);
            const models = [];
            for (const entry of list) {
                const id = textOf(entry?.id);
                if (!id) {
                    continue;
                }
                models.push({
                    id,
                    name: textOf(entry?.name) || id,
                    capabilities: caps,
                    reasoningLevels: []
                });
            }
            state = { models, error: '', at: Date.now() };
        } catch (error) {
            // 保留上一次目录：桥暂时不可用时不让整条渠道从调度器里消失
            state = { ...state, error: error?.message || String(error), at: Date.now() };
        }
    }

    /** 启用名单打标：名单外的仍列目录但标停用 */
    function applyModelAllowlist(models, settings) {
        const allow = enabledModelsOf(settings);
        if (allow.length === 0) {
            return models.map(model => ({ ...model, enabled: true }));
        }
        return models.map(model => {
            if (allow.includes(model.id.toLowerCase())) {
                return { ...model, enabled: true };
            }
            return { ...model, enabled: false };
        });
    }

    /**
     * 契约快照：同步返回上一次读取的目录，过期就后台刷。
     * 桥首次还没拉到目录时，账号仍以 active 出现但能力位为空 —— 调度器选不中它，
     * 页面能看到「渠道在、目录空」，比整条渠道消失好定位。
     */
    function snapshot(force = false) {
        const now = Date.now();
        const settings = settingsOf();
        const models = applyModelAllowlist(state.models, settings);
        const enabledModelIds = models.filter(model => model.enabled !== false).map(model => model.id);
        if (force || now - state.at >= SNAPSHOT_TTL_MS) {
            void refresh(force);
        }
        // 额度读数（通用层）：后台刷，本轮用上一次的读数；读不到就是 null（未查询）
        void balanceSource.read(force);
        const reading = balanceSource.last?.() ?? { usage: null, balance: null };
        const key = readKey(settings);
        const issues = [];
        if (state.error) {
            issues.push(`${CHANNEL_ID}：${state.error}`);
        }
        const health = {
            ok: state.error === '' && state.at > 0,
            version: '',
            detail: state.error,
            checkedAt: state.at
        };
        /**
         * 零额度硬闸：额度读数 ≤ 0 且新鲜时不选这条渠道。
         * 读数是 null（未查询）时放行 —— 读不到不等于用尽。
         */
        const zeroBlocked = zeroBalanceBlocked({
            balance: reading.balance,
            usageAt: reading.balance?.at ?? 0,
            now
        });
        return {
            syncedAt: now,
            health,
            channels: [
                {
                    id: CHANNEL_ID,
                    label: ADAPTER_LABEL,
                    familyKey: CHANNEL_ID,
                    meta: {
                        note: '本机桥 → 华为 DevEco Code 官方服务（单账号，登录态由官方客户端管理）',
                        accessKind: ADAPTER_KIND
                    }
                }
            ],
            accounts: [
                {
                    id: ACCOUNT_ID,
                    channelId: CHANNEL_ID,
                    name: '华为账号（官方客户端登录态）',
                    /** 目录拉到了、桥密钥也读到了才算 active；否则 unknown 不参与选路 */
                    status: key && state.models.length > 0 ? 'active' : 'unknown',
                    routable: Boolean(key) && state.models.length > 0 && !zeroBlocked,
                    capabilities: enabledModelIds,
                    /** 额度读数：通用层按 params.balanceMap 解析，读不到为 null = 未查询 */
                    balance: reading.balance,
                    /** 逐窗口读数（展示用）：没有窗口就 null */
                    usage: reading.usage,
                    quotas: [],
                    hasCredentials: Boolean(key),
                    needsRelogin: false,
                    meta: { note: '单账号渠道，不建组不建 key' }
                }
            ],
            models: models.map(model => ({
                id: model.id,
                channelId: CHANNEL_ID,
                name: model.name,
                enabled: model.enabled,
                capabilities: model.capabilities,
                /** 桥不透传计价：null = 未定价（零成本渠道，页面按未定价展示） */
                pricing: null,
                reasoningLevels: [],
                meta: { accessKind: ADAPTER_KIND }
            })),
            pools: [
                {
                    id: `${CHANNEL_ID}-pool`,
                    name: ADAPTER_LABEL,
                    members: models
                        .filter(model => model.enabled !== false)
                        .map(model => ({
                            channelId: CHANNEL_ID,
                            model: model.id,
                            accounts: Boolean(key) && state.models.length > 0 ? [ACCOUNT_ID] : [],
                            capabilities: model.capabilities,
                            /**
                             * 档位：按能力位算「最高能干满哪一档」（与调度同一口径）。
                             * 写死 0 会让这个模型一档都够不上 → 直接不参与选路。
                             */
                            maxTier: maxTierOf(model.capabilities, tiersOfConfig(config)),
                            gatewayOrder: 0
                        }))
                }
            ],
            issues
        };
    }

    /**
     * 解析出站目标：桥的 OpenAI 口 + Bearer 密钥 + 原模型 id。
     * 模型 id 形如 `deveco/DeepSeek-V4.1-Flash-1017`，桥按原样透传给 deveco serve。
     */
    function resolveTarget({ channelId, model, accountId } = {}) {
        if (channelId && channelId !== CHANNEL_ID) {
            return { ok: false, reason: `未知渠道：${textOf(channelId)}` };
        }
        const settings = settingsOf();
        const key = readKey(settings);
        if (!key) {
            return { ok: false, reason: '桥密钥未配置（params.apiKey / apiKeyFile / apiKeyEnv）' };
        }
        const modelId = textOf(model);
        if (!modelId) {
            return { ok: false, reason: '缺少模型 id' };
        }
        const uid = textOf(accountId);
        if (uid && uid !== ACCOUNT_ID) {
            return { ok: false, reason: `未知账号：${uid}` };
        }
        return {
            ok: true,
            baseUrl: baseUrlOf(settings),
            apiKey: key,
            outboundModel: modelId,
            accessId,
            channelId: CHANNEL_ID
        };
    }

    /** 目标是否就绪：密钥读到 + 目录里有这个模型 */
    function isTargetReady(channelId, model, accountId) {
        if (channelId !== CHANNEL_ID) {
            return false;
        }
        const uid = textOf(accountId);
        if (uid && uid !== ACCOUNT_ID) {
            return false;
        }
        const key = readKey(settingsOf());
        if (!key) {
            return false;
        }
        if (state.models.length === 0) {
            return false;
        }
        const modelId = textOf(model).toLowerCase();
        return state.models.some(item => item.id.toLowerCase() === modelId);
    }

    /** 「号 × 模型」是否被挡：目录非空且不含该模型时挡住 */
    function isAccountModelBlocked(channelId, accountId, model) {
        if (channelId !== CHANNEL_ID) {
            return false;
        }
        const uid = textOf(accountId);
        if (uid && uid !== ACCOUNT_ID) {
            return false;
        }
        if (state.models.length === 0) {
            return false;
        }
        const modelId = textOf(model).toLowerCase();
        return !state.models.some(item => item.id.toLowerCase() === modelId);
    }

    /**
     * 账号此刻可路由吗：固定伪账号，密钥与目录都在、且额度没归零才算可路由。
     * 零额度硬闸必须和快照同口径（快照里已把 0 额度标成 routable=false），
     * 这里漏判的话调度器会绕过快照重新选中它。
     */
    function isAccountRoutable(account) {
        const uid = textOf(account?.id ?? account?.accountId);
        if (!uid) {
            return null;
        }
        if (uid !== ACCOUNT_ID) {
            return null;
        }
        if (!readKey(settingsOf()) || state.models.length === 0) {
            return false;
        }
        const reading = balanceSource.last();
        const zeroBlocked = zeroBalanceBlocked({
            balance: reading.balance,
            usageAt: reading.balance?.at ?? 0,
            now: Date.now()
        });
        return !zeroBlocked;
    }

    /** 模型是否启用：名单为空 = 全启用 */
    function isModelEnabled(channelId, modelId) {
        if (channelId !== CHANNEL_ID) {
            return false;
        }
        const allow = enabledModelsOf(settingsOf());
        if (allow.length === 0) {
            return true;
        }
        return allow.includes(textOf(modelId).toLowerCase());
    }

    /** 计价：桥不透传，null = 未定价 */
    function entryPricing() {
        return null;
    }

    /** 今日调用读数：桥没有用量接口，如实返回 null（页面写「—」） */
    async function usageToday() {
        return null;
    }

    /** 失败分级补充：桥的错误交给通用 HTTP 分级，这里不另立一套 */
    function classifyError() {
        return null;
    }

    /** 手动同步入口（hub 的 syncAll 定时/页面刷新会调）：强制刷目录 + 额度 */
    async function sync() {
        await refresh(true);
        await balanceSource.read(true);
    }

    /** 启动：首轮拉一次目录与额度，别让首个快照空着 */
    async function start() {
        await refresh(true);
        await balanceSource.read(true);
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
        usageToday,
        classifyError,
        sync,
        start
    };
}
