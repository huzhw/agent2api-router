import fs from 'node:fs';
import path from 'node:path';
import { USAGE_TIERS, maxTierOf } from '../../groupReconciler.js';
import { zeroBalanceBlocked } from '../../registry.js';
import { normalizeBalance } from '../../../../shared/balanceView.js';

/**
 * WorkBuddy2API Hub 直连接入适配器：上游是 **workbuddy2api-hub 本体**（`http://127.0.0.1:18791`）。
 *
 * 与「日报管家」接入（`access/workbuddy/`）的分工（改动前先读两份头注释）：
 * - `access/workbuddy/`：面板池入口（`/wbhub-router`，已停用），选号在面板、整个池只暴露一个伪账号。
 * - 本接入 = Router → hub 直连，**按真实账号选路**：单活跃号、换号锁、冷却、排队都走 Router 自己的
 *   逻辑；出站走 hub 的定址口 `/u/<ref>/v1/chat/completions`，一个请求只发给选中的那个号。
 *   ref 口径：wb 出口（realm=cn）用**裸 uid**；只有 codearts / raccoon 出口才带 `<realm>:` 前缀
 *   （hub 的定址口只认这两个前缀，`cn:` 会被当成整串 ref 解析、回 404）。
 * - 三条渠道按 hub 的 X-Realm 出口划分：wb（cn）/ codearts / raccoon。每条渠道的账号从 hub
 *   `/v1/pool-accounts` 读真实号（该口是本机补丁新增，网关密钥可读）。
 * - 🔴 wb 渠道与日报管家接入撞同一批 WorkBuddy 号：**两边只许开一边**（同时开会绕过面板两道闸、
 *   直连 hub 挤同一批号，是封号风险）。
 * - 用量账本：hub 记 usage.jsonl，面板会搬进自己的库 —— 本接入同样 `usage: false`
 *   （Router 没有可读的用量源），今日调用读数走 hub `/v1/usage`（与面板同源）。
 * - 签到不碰（`checkin: false`）；不需要在网关侧建组 / 建 key（`groups: false`）。
 *
 * 配置（`routing.access.<接入id>.params`，不出后端）：
 * - `baseUrl`：hub 根地址，缺省 `http://127.0.0.1:18791`（不带 `/v1`）；
 * - `apiKeyFile` / `apiKeyEnv`：hub 的 api_key（accounts/settings.json 那把），文件优先；
 * - `hubSettingsFile`：hub 的 `accounts/settings.json` 路径。**wb 渠道的模型启用名单跟随 hub 的
 *   模型勾选**（读该文件的 `agent_models` 与 hub 目录取交集）；读不到时回落 `params.models`；
 * - `panelPasswordFile`：hub 面板密码文件（内容形如 `面板密码: xxx` 的凭据单据）。给「积分到期」读数用：
 *   hub 的面板口 `/accounts` 才带每号积分包到期，要 `X-Panel-Token`。不配就取 `hubSettingsFile`
 *   同目录的 `credentials-local.txt`（日报管家读的同一份）；读不到只少「积分到期」一列，不影响选路。
 * - `channels`：渠道开关表 `{ wb, codearts, raccoon }`；
 * - `models`：**全局模型启用名单兜底**（小写、渠道内生效）。名单外的模型仍列目录但标停用；
 *   不配 = 全启用。wb 渠道在 `hubSettingsFile` 可读时不看它；codearts / raccoon 始终看它。
 */

const ADAPTER_KIND = 'workbuddy2api';
const ADAPTER_LABEL = 'WorkBuddy2API Hub（直连）';

/**
 * 三条渠道定义：id / 展示名 / hub X-Realm 头值 / 默认开关。
 * 渠道 id 是裸 id（hub 合并时拼成 `workbuddy2api.<id>` 复合键）。
 */
const CHANNEL_DEFS = Object.freeze([
    {
        id: 'wb',
        label: 'WorkBuddy 账号池（WorkBuddy2API Hub 直连）',
        realm: 'cn',
        /** 默认关：正路在日报管家接入，同时开会抢同一批 9 个号（见头注释红线） */
        defaultEnabled: false
    },
    {
        id: 'codearts',
        label: 'CodeArts（华为云）',
        realm: 'codearts',
        defaultEnabled: true
    },
    {
        id: 'raccoon',
        label: '小浣熊（商汤）',
        realm: 'raccoon',
        defaultEnabled: true
    }
]);

const DEFAULT_BASE_URL = 'http://127.0.0.1:18791';
const SNAPSHOT_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
/** 面板登录失败后的冷却：hub 登录口限流 5 次/分钟/IP，密码错时不能每轮都去试 */
const PANEL_LOGIN_COOLDOWN_MS = 60 * 1000;
/** hub 面板密码在凭据单据里的那一行（与日报管家同源同格式） */
const PANEL_PASSWORD_PATTERN = /面板密码[:：]\s*(\S+)/;

const ADAPTER_CAPABILITIES = Object.freeze({
    /** 按真实账号定向：定址口 /u/<realm>:<uid>/v1 让 Router 决定用哪个号 */
    singleAccount: true,
    /** 有可读的模型目录（hub /v1/models + X-Realm） */
    catalog: true,
    /** 有余额读数（hub /v1/balance-summary + X-Realm，按渠道展示） */
    balance: true,
    /** 签到归 hub 自己，Router 不碰 */
    checkin: false,
    /** 不需要在网关侧维护单号组 / 单号 key（定址口就是单号手段） */
    groups: false,
    /** 没有 Router 可读的独立用量源（hub 台账由面板搬） */
    usage: false
});

function textOf(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function numberOrZero(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
}

function numberOrNull(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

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

function tiersOfConfig(config) {
    const tiers = config?.routing?.tiers;
    if (Array.isArray(tiers) && tiers.length > 0) {
        return tiers;
    }
    return USAGE_TIERS;
}

/**
 * hub `/v1/models` 条目 → 契约能力位。
 * 字段名按 hub 真实返回对齐：`supports_tool_calls`（复数）、`supports_images`、`supports_reasoning`、
 * `context_length` / `max_output_tokens`；`max_input_tokens` / `max_completion_tokens` / 嵌套
 * `capabilities.*` 做兜底。缺工具位时按 OpenAI 兼容口默认支持（不声明会被带工具请求的硬门槛挡掉整条渠道）。
 */
function capabilitiesOf(entry) {
    const declaredTools = entry?.supports_tool_calls ?? entry?.supports_tool_call
        ?? entry?.capabilities?.tool_calls;
    const vision = typeof entry?.supports_images === 'boolean'
        ? entry.supports_images
        : (typeof entry?.supports_vision === 'boolean' ? entry.supports_vision : entry?.capabilities?.vision);
    const reasoning = typeof entry?.supports_reasoning === 'boolean'
        ? entry.supports_reasoning
        : entry?.capabilities?.reasoning;
    return {
        maxInputTokens: numberOrZero(entry?.context_length ?? entry?.max_input_tokens),
        maxOutputTokens: numberOrZero(entry?.max_output_tokens ?? entry?.max_completion_tokens),
        supportsImages: vision === true,
        supportsToolCall: declaredTools === true || declaredTools == null,
        supportsReasoning: reasoning === true
    };
}

/**
 * hub `/v1/models` 条目里除能力位外的展示字段（原样带进 `model.meta.hub`，页面用来对齐 hub 模型目录）：
 * 消费倍率（`credits`）、思考档位默认值 / 可否关闭 / 是否总是推理、默认采样参数（`temperature` / `top_p`）、
 * 描述 / 视觉备注、`context_windows`、`vendor`。缺失一律 null / 空串 / 空数组，不猜值、不拿 0 冒充。
 *
 * @param {object} entry hub 目录条目
 * @returns {object} 展示字段
 */
function hubMetaOf(entry) {
    const creditsText = textOf(entry?.credits);
    const creditMatch = creditsText.match(/([0-9]+(?:\.[0-9]+)?)/);
    const multiplier = creditMatch ? Number(creditMatch[1]) : null;
    return {
        description: textOf(entry?.description),
        visionNote: textOf(entry?.vision_note),
        credits: creditsText,
        creditMultiplier: Number.isFinite(multiplier) ? multiplier : null,
        reasoningDefaultEffort: textOf(entry?.reasoning_default_effort),
        reasoningCanDisable: typeof entry?.reasoning_can_disable === 'boolean' ? entry.reasoning_can_disable : null,
        alwaysReasoning: typeof entry?.always_reasoning === 'boolean' ? entry.always_reasoning : null,
        temperature: numberOrNull(entry?.temperature),
        topP: numberOrNull(entry?.top_p),
        contextWindows: Array.isArray(entry?.context_windows)
            ? entry.context_windows.map(value => numberOrZero(value)).filter(value => value > 0)
            : [],
        vendor: textOf(entry?.vendor)
    };
}

/**
 * 创建 WorkBuddy2API Hub 直连接入适配器。
 *
 * @param {object} options
 * @param {object} options.config 运行配置（读 `routing.access.<接入id>.params`）
 * @param {string} [options.accessId] 接入 id（缺省 workbuddy2api）
 * @param {Function} [options.logLine] 日志函数
 * @param {Function} [options.fetchImpl] fetch 实现（测试注入）
 * @param {Function} [options.readFileImpl] 密钥文件读取实现（测试注入）
 * @param {object} [options.env] 环境变量（测试注入）
 * @returns {object} 适配器实例
 */
export function createWorkbuddy2apiAdapter({
    config,
    accessId = 'workbuddy2api',
    logLine = () => {},
    fetchImpl = fetch,
    readFileImpl = fs.readFileSync,
    env = process.env
} = {}) {
    /** 每渠道一份读数：{ models, accounts, balance, error, at } */
    const perChannel = new Map();
    /** 已记过日志的「渠道 + 文案」：同一条错每 60 秒重刷一次会把日志刷爆，这里去重 */
    const loggedOnce = new Set();
    /** 同一条文案只记一次；文案变了（新错误）才再记一条 */
    function logOnce(channelId, message) {
        const key = `${channelId}|${message}`;
        if (loggedOnce.has(key)) {
            return;
        }
        loggedOnce.add(key);
        logLine(ADAPTER_KIND, `渠道 ${channelId} ${message}`);
    }
    /** 某渠道恢复正常后清掉它的去重键，下次再坏要能重新记一条 */
    function clearLogged(channelId) {
        for (const key of [...loggedOnce]) {
            if (key.startsWith(`${channelId}|`)) {
                loggedOnce.delete(key);
            }
        }
    }
    /** 每渠道刷新中的 promise（防并发重复拉） */
    const refreshing = new Map();
    let lastKeyError = '';
    let currentKeyValue = '';
    /** 最近一次读到的 hub 模型勾选（wb 渠道启用名单真源）；读失败沿用上一份 */
    let lastHubSelection = null;

    /** 本接入的连接参数（`routing.access.<接入id>.params`；没配就空对象） */
    function settingsOf() {
        const params = config?.routing?.access?.[accessId]?.params;
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
            return {};
        }
        return params;
    }

    /** 渠道开关（params.channels.<id>，缺省用 CHANNEL_DEFS 的 defaultEnabled） */
    function channelEnabledOf(def) {
        const channels = settingsOf().channels;
        if (channels && typeof channels === 'object' && !Array.isArray(channels)
            && typeof channels[def.id] === 'boolean') {
            return channels[def.id];
        }
        return def.defaultEnabled;
    }

    /** 模型启用名单（params.models，小写、去空）。没配 = 空数组 = 全启用 */
    function enabledModelsOf(settings) {
        if (!Array.isArray(settings.models)) {
            return [];
        }
        return settings.models.map(item => textOf(item).toLowerCase()).filter(Boolean);
    }

    /**
     * 按启用名单打启停：名单外的仍列目录但标停用（与日报管家/旧网关口径一致）。
     * 给了 hubSelection（wb 渠道从 hub 设置文件读到的勾选）就以它为准；否则才看 params.models。
     *
     * @param {object[]} models 目录里的模型
     * @param {object} settings 接入参数
     * @param {{models: string[]}|null} [hubSelection] hub 勾选（小写模型 id）；null = 回落 params.models
     * @returns {object[]} 带 enabled 标记的模型
     */
    function applyModelAllowlist(models, settings, hubSelection = null) {
        const allow = hubSelection ? new Set(hubSelection.models) : new Set(enabledModelsOf(settings));
        return models.map(model => {
            if (hubSelection === null && allow.size === 0) {
                return { ...model, enabled: true };
            }
            return { ...model, enabled: allow.has(model.id.toLowerCase()) };
        });
    }

    /**
     * 读 hub 设置文件里的模型勾选（`agent_models`）：hub「模型目录」页勾的那份清单，
     * 是所有版本视图共用的（国内版目录取交集就是页面上显示的「已选 N」）。
     * 读不到（没配路径 / 文件损坏 / 字段缺失）沿用上一份成功读数；从没读到过返回 null = 回落 params.models。
     *
     * @param {object} settings 接入参数
     * @returns {{models: string[]}|null} 勾选清单（小写模型 id）；null = 不跟随 hub 勾选
     */
    function readHubSelection(settings) {
        const file = textOf(settings.hubSettingsFile);
        if (!file) {
            return null;
        }
        try {
            const parsed = JSON.parse(readFileImpl(file, 'utf8'));
            if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.agent_models)) {
                throw new Error('设置文件里没有 agent_models 清单');
            }
            const models = [...new Set(parsed.agent_models
                .map(item => textOf(item).toLowerCase())
                .filter(Boolean))];
            lastHubSelection = { models };
            return lastHubSelection;
        } catch (error) {
            if (lastHubSelection) {
                logOnce('wb', `hub 模型勾选读取失败，沿用上一份：${messageOf(error)}`);
                return lastHubSelection;
            }
            logOnce('wb', `hub 模型勾选读取失败，回落 params.models：${messageOf(error)}`);
            return null;
        }
    }

    // ── hub 面板会话（只读积分快照用）──
    // 积分包到期读数（credits.packages / earliest_expiring / expiringSeconds）只在 hub 面板口 `/accounts` 里，
    // 网关密钥口 `/v1/pool-accounts` 只带 remain / total。面板口要 X-Panel-Token：
    // 用 hub 凭据单据里的「面板密码」换（与日报管家同一份文件），令牌缓存到进程，hub 重启 / 改密码靠 401 重登。
    // 只读快照、绝不触发 hub 去上游刷积分（那是 `POST /accounts/credits`，不能拿它轮询）。
    let panelToken = '';
    let panelTokenBase = '';
    let panelFailAt = 0;
    let panelFailMessage = '';

    /**
     * 读 hub 面板密码：`panelPasswordFile` 优先，没配就取 `hubSettingsFile` 同目录的
     * `credentials-local.txt`（日报管家读的就是这份）。密码只进内存，不进日志、不出接口。
     */
    function readPanelPassword(settings) {
        const explicit = textOf(settings.panelPasswordFile);
        const settingsFile = textOf(settings.hubSettingsFile);
        const file = explicit || (settingsFile
            ? path.join(path.dirname(settingsFile), 'credentials-local.txt')
            : '');
        if (!file) {
            return '';
        }
        try {
            const match = String(readFileImpl(file, 'utf8')).match(PANEL_PASSWORD_PATTERN);
            return match ? match[1].trim() : '';
        } catch (error) {
            logOnce('credits', `hub 面板密码文件读取失败：${messageOf(error)}`);
            return '';
        }
    }

    /** 登录 hub 面板换会话令牌（失败进 60 秒冷却；密码绝不进日志） */
    async function panelLogin(baseUrl, password) {
        if (panelFailAt && Date.now() - panelFailAt < PANEL_LOGIN_COOLDOWN_MS) {
            throw new Error(panelFailMessage);
        }
        let response;
        try {
            response = await fetchImpl(`${baseUrl}/panel/login`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ password }),
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
            });
        } catch (error) {
            panelFailAt = Date.now();
            panelFailMessage = `hub 面板登录请求失败：${messageOf(error)}`;
            throw new Error(panelFailMessage);
        }
        const body = await response.json().catch(() => null);
        if (!response.ok) {
            panelFailAt = Date.now();
            panelFailMessage = `hub 面板登录失败（http ${response.status}）`;
            throw new Error(panelFailMessage);
        }
        const token = textOf(body?.token);
        if (!token) {
            panelFailAt = Date.now();
            panelFailMessage = 'hub 面板登录没返回会话令牌';
            throw new Error(panelFailMessage);
        }
        panelToken = token;
        panelTokenBase = baseUrl;
        panelFailAt = 0;
        panelFailMessage = '';
        return token;
    }

    /**
     * 拉 hub 面板的账号快照（只读、不打上游）：积分到期读数 + 模型级限流窗口。
     *
     * 积分到期：每号只取「最快到期的一笔有余额积分包」——页面「积分到期」列与调度「到期优先」用。
     * 模型级限流：hub 的 `modelCooldowns`（429 临时限流 / 6004 额度用满，只限该号该模型）与
     * `disabledModels`（hub 看板人工禁用）—— 日报管家的模型级限流展示读的就是这一份，
     * Router 拿它提前绕开被限流的「号 × 模型」，并在账号页展示。
     *
     * @param {string} baseUrl hub 根地址
     * @param {object} settings 接入参数
     * @returns {Promise<{creditUsage: Map<string, object|null>, modelLimits: Map<string, object>}>}
     */
    async function fetchPanelSnapshot(baseUrl, settings) {
        const password = readPanelPassword(settings);
        if (!password) {
            throw new Error('hub 面板密码读不到（params.panelPasswordFile 或 hubSettingsFile 同目录的 credentials-local.txt）');
        }
        const token = panelToken && panelTokenBase === baseUrl ? panelToken : await panelLogin(baseUrl, password);
        let response = await fetchImpl(`${baseUrl}/accounts?realm=cn`, {
            headers: { 'x-panel-token': token },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });
        if (response.status === 401) {
            // 令牌过期（hub 重启 / 改密码）：清掉重登一次，仍 401 就如实报错
            panelToken = '';
            const fresh = await panelLogin(baseUrl, password);
            response = await fetchImpl(`${baseUrl}/accounts?realm=cn`, {
                headers: { 'x-panel-token': fresh },
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
            });
        }
        if (!response.ok) {
            throw new Error(`hub 积分快照读取失败（http ${response.status}）`);
        }
        const body = await response.json().catch(() => null);
        const rows = Array.isArray(body?.accounts) ? body.accounts : [];
        const readAt = Date.now();
        const creditUsage = new Map();
        const modelLimits = new Map();
        for (const row of rows) {
            const uid = textOf(row?.uid);
            if (!uid) {
                continue;
            }
            // 面板口只取「积分包到期」；额度窗口（余额区间限制读的那条）走 pool-accounts ——
            // 它不需要面板密码，页面没配密码时余额区间限制照样能生效。
            const expiry = creditExpiryOf(row, readAt);
            if (expiry) {
                creditUsage.set(uid, expiry);
            }
            modelLimits.set(uid, modelLimitsOf(row, readAt));
        }
        return { creditUsage, modelLimits };
    }

    /**
     * 一个 hub 账号行 → 模型级限流读数（毫秒）。
     *
     * hub 的 modelCooldowns 只放「还没到期」的逐模型冷却（429 临时限流 / 6004 额度用满），
     * 每项 { model, expiresAt, startedAt?, cappedAt? }，时间都是 epoch 秒；这里换算成毫秒并
     * 滤掉已过期的（快照可能拿到手上的时候已到期）。disabledModels 是 hub 看板人工禁用的模型。
     * cooldownFor 是 hub 综合判定的号级冷却剩余秒（cooldown_until / balance / breaker / degrade）。
     *
     * @param {object} row hub `/accounts` 的账号行
     * @param {number} readAt 本次读取时刻（毫秒）
     * @returns {{cooldowns: object[], disabled: string[], coolingUntil: number}}
     */
    function modelLimitsOf(row, readAt) {
        const raw = Array.isArray(row?.modelCooldowns) ? row.modelCooldowns : [];
        const cooldowns = [];
        for (const item of raw) {
            const model = textOf(item?.model);
            const expiresAt = toMillis(item?.expiresAt);
            if (!model || !expiresAt || expiresAt <= readAt) {
                continue;
            }
            cooldowns.push({
                model,
                expiresAt,
                startedAt: toMillis(item?.startedAt),
                cappedAt: toMillis(item?.cappedAt)
            });
        }
        const disabled = Array.isArray(row?.disabledModels)
            ? row.disabledModels.map(item => textOf(item)).filter(Boolean)
            : [];
        const cooldownFor = numberOrNull(row?.cooldownFor);
        const coolingUntil = cooldownFor !== null && cooldownFor > 0
            ? readAt + Math.round(cooldownFor * 1000)
            : 0;
        return { cooldowns, disabled, coolingUntil };
    }

    /**
     * hub 账号行 → 契约 `meta.proxy`（出口代理读数，不含账密）。
     *
     * hub `/v1/pool-accounts` 只给 slotId / 槽名 / host / port（没有代理 = null = 直连）。
     * 形状与 magpie 接入同款：{ source, label, host, port, error }，
     * 出口键由 shared/egress.js 归一（host:port；直连归一成一桶）。
     * 账号页「代理」列展示、出口级锁（同出口连带）、余额巡检按出口分组都读这一份。
     *
     * @param {object} row hub `/v1/pool-accounts` 的账号行
     * @returns {object|null} 代理读数；null = 直连
     */
    function proxyOf(row) {
        // 新版 hub 明确给 proxy:null = 直连；老版没给 proxy 字段 = 读不到，不冒充直连。
        if (!Object.hasOwn(row ?? {}, 'proxy')) {
            return null;
        }
        if (row.proxy === null) {
            return { source: 'direct', label: '本机直连', host: '', port: 0 };
        }
        const proxy = row.proxy && typeof row.proxy === 'object' ? row.proxy : null;
        if (!proxy) {
            return null;
        }
        const host = textOf(proxy.host);
        const port = numberOrZero(proxy.port);
        if (!host || port <= 0) {
            return null;
        }
        return {
            source: 'hub-slot',
            label: textOf(proxy.label) || `${host}:${port}`,
            host,
            port
        };
    }

    /**
     * 一个 hub 面板账号行 → 到期读数（只放最快到期的那一笔积分包）。
     *
     * 到期时刻用 hub 已按 +08:00 算好的剩余秒数（`expiringSeconds`），Router 不自己解析时间字符串。
     * `at` 记**读取时刻**（Router 何时拿到这份读数，与逐号余额 `balance.at = state.at` 同一口径）：
     * 调度「到期优先」的新鲜度门槛看的是「这份读数是不是刚拿到的」，而 hub 快照自身刷新的时刻
     * 放在 `snapshotAt`（页面悬停显示，说明数据有多旧）。到期日是上游给的绝对时刻，不随快照变旧而漂移。
     * 没有「有余额且带到期」的包时到期部分为空 —— 页面写「—」，不造一条假的到期。
     *
     * @param {object} row hub 面板 `/accounts` 的账号行
     * @param {number} readAt 本次读取时刻（毫秒）
     * @returns {object} 到期读数（credits 数组 + 快照时刻）
     */
    function creditExpiryOf(row, readAt) {
        const credits = row?.credits && typeof row.credits === 'object' ? row.credits : null;
        if (!credits) {
            return null;
        }
        const seconds = numberOrNull(row?.expiringSeconds);
        const earliest = credits.earliest_expiring && typeof credits.earliest_expiring === 'object'
            ? credits.earliest_expiring
            : null;
        const remain = earliest ? numberOrNull(earliest.remain) : null;
        if (seconds === null || seconds <= 0 || remain === null || remain <= 0) {
            return null;
        }
        return {
            /** hub 那份积分快照自己的更新时刻（上游刷积分的时刻，不是 Router 的读取时刻） */
            snapshotAt: toMillis(credits.updated_at),
            credits: [{
                name: textOf(earliest?.name) || '积分包',
                remain,
                unit: 'credit',
                /** hub 的剩余秒数是响应时刻算的，换算成绝对毫秒（页面与调度都认这个字段） */
                expireAt: readAt + Math.round(seconds * 1000)
            }]
        };
    }

    /**
     * 读 hub 的 api_key：优先 `apiKeyFile`（文件内容就是密钥），其次 `apiKeyEnv`。
     * 密钥只在内存里用：不进日志、不出后端接口。
     */
    function readKey(settings) {
        const file = textOf(settings.apiKeyFile);
        if (file) {
            try {
                const text = textOf(readFileImpl(file, 'utf8'));
                lastKeyError = '';
                return text;
            } catch (error) {
                const message = messageOf(error);
                if (message !== lastKeyError) {
                    lastKeyError = message;
                    logLine(ADAPTER_KIND, `读取密钥文件失败：${message}`);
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

    /**
     * 带密钥（与可选 X-Realm）的 GET。
     * 连接抖动重试一次：hub 偶发 WinError 10054（对端在 keep-alive 上关连接）。
     */
    async function fetchJson(url, key, realm, tries = 2) {
        let lastError = null;
        for (let attempt = 0; attempt < tries; attempt += 1) {
            try {
                const headers = {};
                if (key) {
                    headers.authorization = `Bearer ${key}`;
                }
                if (realm) {
                    headers['x-realm'] = realm;
                }
                const response = await fetchImpl(url, {
                    headers,
                    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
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

    /** 拉某出口的模型目录（`GET {baseUrl}/v1/models` + X-Realm） */
    async function fetchModels(baseUrl, key, realm) {
        const body = await fetchJson(`${baseUrl}/v1/models`, key, realm);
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
                    : [],
                /** hub 的展示字段（倍率 / 思考档位 / 采样参数 / 描述等），页面按 meta.hub 读 */
                hub: hubMetaOf(entry)
            });
        }
        return models;
    }

    /**
     * 拉三家出口的真实账号清单（`GET {baseUrl}/v1/pool-accounts`，网关密钥）。
     * 这个口是本机补丁新增的：只出选路需要的字段，不出凭证。
     *
     * @returns {Promise<Map<string, object[]>>} realm → 账号行
     */
    async function fetchPoolAccounts(baseUrl, key) {
        const body = await fetchJson(`${baseUrl}/v1/pool-accounts`, key, '');
        const realms = Array.isArray(body?.realms) ? body.realms : [];
        const byRealm = new Map();
        for (const group of realms) {
            const realm = textOf(group?.realm);
            if (!realm) {
                continue;
            }
            const rows = Array.isArray(group?.accounts) ? group.accounts : [];
            byRealm.set(realm, rows);
        }
        return byRealm;
    }

    /**
     * 拉某出口的余额合计（hub `/v1/balance-summary` + X-Realm，缓存快照不打上游）。
     * 读不到如实返回 null（未查询），绝不拿 0 冒充。
     */
    async function fetchBalance(baseUrl, key, realm, logKey = realm) {
        try {
            const body = await fetchJson(`${baseUrl}/v1/balance-summary`, key, realm);
            const remaining = numberOrNull(body?.balance);
            if (remaining === null) {
                return null;
            }
            return {
                remaining,
                unit: textOf(body?.unit) || 'credit',
                at: toMillis(body?.updated_at) || Date.now()
            };
        } catch (error) {
            logOnce(logKey, `余额读取失败：${messageOf(error)}`);
            return null;
        }
    }

    /** 后台刷新一条渠道的目录、账号与余额（互斥；失败沿用上一份） */
    function refreshChannel(def) {
        if (refreshing.has(def.id)) {
            return refreshing.get(def.id);
        }
        const job = (async () => {
            const now = Date.now();
            const settings = settingsOf();
            const baseUrl = textOf(settings.baseUrl) || DEFAULT_BASE_URL;
            const key = readKey(settings);
            currentKeyValue = key;
            const previous = perChannel.get(def.id) ?? {};
            if (!key) {
                perChannel.set(def.id, {
                    ...previous,
                    models: previous.models ?? [],
                    accounts: previous.accounts ?? [],
                    balance: null,
                    creditUsage: previous.creditUsage ?? new Map(),
                    modelLimits: previous.modelLimits ?? new Map(),
                    error: 'hub 密钥未配置（params.apiKeyFile 或 params.apiKeyEnv）',
                    at: now
                });
                return;
            }
            let models = previous.models ?? [];
            let accounts = previous.accounts ?? [];
            let healthOk = true;
            let healthDetail = '';
            // 账号清单是一次读全三家（hub 那个口自带缓存，三条渠道各读一次代价可忽略）；
            // 失败时沿用上一份账号，健康标记如实写失败。
            try {
                const pool = await fetchPoolAccounts(baseUrl, key);
                accounts = pool.get(def.realm) ?? [];
            } catch (error) {
                healthOk = false;
                healthDetail = `账号清单读取失败：${messageOf(error)}`;
                logOnce(def.id, healthDetail);
            }
            try {
                /** wb 渠道跟随 hub 的模型勾选；codearts / raccoon 不走 hub 勾选（那两家有自己的目录） */
                const hubSelection = def.realm === 'cn' ? readHubSelection(settings) : null;
                models = applyModelAllowlist(await fetchModels(baseUrl, key, def.realm), settings, hubSelection);
            } catch (error) {
                healthOk = false;
                const detail = `模型目录读取失败：${messageOf(error)}`;
                if (!healthDetail) {
                    healthDetail = detail;
                }
                logOnce(def.id, detail);
            }
            const balance = await fetchBalance(baseUrl, key, def.realm, def.id);
            /**
             * 面板快照读数（只读 hub 面板口，不打上游）：积分包到期 + 模型级限流，只有 wb 渠道
             * （cn 主池）接。失败沿用上一份（它的 usage.at 保持旧时刻，调度新鲜度门槛会自然把它降级；
             * 模型限流读数沿用上一份也只会多挡一会儿，快照过期后换下一轮）。日志单独一个去重键，
             * 别被下面渠道恢复时的 clearLogged(def.id) 清掉造成每轮刷日志。
             */
            let creditUsage = previous.creditUsage instanceof Map ? previous.creditUsage : new Map();
            let modelLimits = previous.modelLimits instanceof Map ? previous.modelLimits : new Map();
            if (def.realm === 'cn') {
                try {
                    const panel = await fetchPanelSnapshot(baseUrl, settings);
                    creditUsage = panel.creditUsage;
                    modelLimits = panel.modelLimits;
                    clearLogged(`${def.id}-credits`);
                } catch (error) {
                    logOnce(`${def.id}-credits`, `面板快照（积分到期 / 模型限流）读数失败（沿用上一份）：${messageOf(error)}`);
                }
            }
            if (healthOk) {
                clearLogged(def.id);
            }
            perChannel.set(def.id, {
                models,
                accounts,
                balance,
                creditUsage,
                modelLimits,
                error: healthOk ? '' : healthDetail,
                at: now
            });
        })().catch(error => {
            // 后台任务没人接返回值：必须自兜，避免 unhandledRejection 拖垮整个 Router
            logLine(ADAPTER_KIND, `渠道 ${def.id} 后台刷新异常：${messageOf(error)}`);
        }).finally(() => {
            refreshing.delete(def.id);
        });
        refreshing.set(def.id, job);
        return job;
    }

    /**
     * 按某渠道的模型清单与真实账号拼契约快照（渠道 + N 个账号 + 池各一）。
     *
     * 账号级的可路由判定跟 hub 走（它知道冷却 / 停用 / 重登），Router 再叠自己的
     * 单活跃号、冷却与**零余额硬闸**——两边状态不一致时以 Router 为准（它才是这轮
     * 选路的决定者）。
     *
     * 余额口径（hub `/v1/pool-accounts` 的 `credits`，hub 只读内存缓存、不主动打上游）：
     * - `remain` 读不到 → `balance = null` → 页面「—」，**不参与**零额度硬闸（读不到不等于 0）；
     * - `remain === 0` 且读数在 10 分钟内 → `zeroBalanceBlocked` 为真 → 该号 `routable=false`，
     *   不进池、不轮询（判据见 registry.zeroBalanceBlocked，与 Agent2API 单号同一套）；
     * - 读数过期（>10 分钟）自动放行，避免拿旧 0 长期挡号。
     *
     * @param {object} def 渠道定义
     * @param {number} now 当前毫秒
     * @returns {object} 未归一快照片段（channels / accounts / models / pools 数组）
     */
    function buildChannelSnapshot(def, now) {
        const state = perChannel.get(def.id)
            ?? { models: [], accounts: [], balance: null, creditUsage: new Map(), modelLimits: new Map(), error: '', at: now };
        /** uid → 积分到期读数（hub 面板快照）；没读到（含还没接过）就是 null */
        const creditUsage = state.creditUsage instanceof Map ? state.creditUsage : null;
        /** uid → 模型级限流读数（hub 面板快照：modelCooldowns / disabledModels / 号级冷却） */
        const modelLimits = state.modelLimits instanceof Map ? state.modelLimits : null;
        const tiers = tiersOfConfig(config);
        // 渠道级余额构造后过形状归一（补字段，不改取值与判据）
        const balance = state.balance
            ? normalizeBalance({
                remaining: state.balance.remaining,
                unlimited: false,
                unit: state.balance.unit,
                /** source = snapshot：零额度硬闸按快照新鲜度判（与 Agent2API 同一口径） */
                source: 'snapshot',
                at: state.balance.at
            })
            : null;
        /** 渠道级零额度硬闸：整出口余额 ≤ 0 且读数新鲜时，该渠道所有号都不选 */
        const channelRoutable = !zeroBalanceBlocked({
            balance,
            usageAt: state.balance?.at ?? 0,
            now
        });
        // 池成员只放启用的模型：停用的进不了选路，只会撑大候选面。
        const enabledModels = state.models.filter(model => model.enabled !== false);
        const enabledModelIds = enabledModels.map(model => model.id);
        const accounts = [];
        for (const row of state.accounts) {
            const uid = textOf(row?.uid);
            if (!uid) {
                continue;
            }
            /** hub 面板快照的模型级限流读数（可能没有：没配面板密码 / 还没读到） */
            const limits = modelLimits ? (modelLimits.get(uid) ?? null) : null;
            // 号级冷却：hub `/v1/pool-accounts` 的 coolingSeconds 与面板快照的 cooldownFor 取更晚的；
            // cn 池在 pool-accounts 里 coolingSeconds 恒 0，面板快照才是真读数来源。
            const rowCoolingUntil = numberOrZero(row?.coolingSeconds) > 0
                ? now + numberOrZero(row?.coolingSeconds) * 1000
                : 0;
            const panelCoolingUntil = limits && numberOrZero(limits.coolingUntil) > now
                ? numberOrZero(limits.coolingUntil)
                : 0;
            const coolingUntil = Math.max(rowCoolingUntil, panelCoolingUntil);
            const cooling = coolingUntil > now;
            const needsRelogin = row?.needsRelogin === true;
            const disabled = row?.disabled === true;
            const usable = row?.usable === true;
            // 状态词收敛成契约那几档：停用 → disabled，要重登 → relogin，
            // 冷却中 → limited，hub 说能用 → active，其余 → unknown（unknown 不可路由）
            let status = 'unknown';
            if (disabled) {
                status = 'disabled';
            } else if (needsRelogin) {
                status = 'relogin';
            } else if (cooling) {
                status = 'limited';
            } else if (usable) {
                status = 'active';
            }
            const routable = channelRoutable
                && !disabled
                && !needsRelogin
                && !cooling
                && usable;
            // 账号能服务的模型：hub 给的清单与目录取交集；hub 没给清单（还没发现）
            // 就按渠道全部启用模型算——宁可让它试一次，也别整条渠道空着。
            const hubModels = Array.isArray(row?.models)
                ? row.models.map(item => textOf(item)).filter(Boolean)
                : [];
            const capabilities = hubModels.length === 0
                ? enabledModelIds
                : enabledModelIds.filter(id => hubModels.some(
                    hubModel => hubModel.toLowerCase() === id.toLowerCase()));
            /**
             * 逐号余额：hub 那边只给内存缓存里的积分读数（不主动打上游），
             * 拿不到就是 null —— 页面显示「—」，不参与零额度硬闸。
             * source=snapshot：零额度硬闸按快照新鲜度判（10 分钟内 0 才算真 0）。
             */
            const credits = row?.credits && typeof row.credits === 'object' ? row.credits : null;
            const remaining = credits ? numberOrNull(credits.remain) : null;
            const total = credits ? numberOrNull(credits.total) : null;
            // 逐号余额构造后过形状归一（字段已全，只收紧类型）；读不到如实给 null（未查询）
            const balance = (credits && (remaining !== null || total !== null))
                ? normalizeBalance({
                    remaining,
                    total,
                    unlimited: false,
                    unit: textOf(credits.unit) || 'credit',
                    source: 'snapshot',
                    at: state.at
                })
                : null;
            /** 零额度硬闸：这个号积分 ≤ 0 且读数新鲜就不进池（判据见 registry.zeroBalanceBlocked） */
            const zeroBlocked = zeroBalanceBlocked({
                balance,
                usageAt: state.at,
                now
            });
            /**
             * 契约 usage：额度窗口（余额读数）+ 积分包到期（面板快照），两份合一份。
             * - 额度窗口来自 `/v1/pool-accounts` 的 `credits`：余额区间限制（迟滞）读这条 ——
             *   读数 ≥ 上限才放量、回落到下限再攒分。没有它 Hub 这边的号吃不到区间限制。
             *   这份读数来自 hub 的**内存缓存**（hub 侧红线：绝不主动打上游），
             *   更新节奏 = hub 看板刷积分的节奏，不是 Router 推的。
             * - 积分包到期来自 hub 面板口 `/accounts`（要面板密码）：调度「到期优先」与页面共用。
             */
            const expiryUsage = creditUsage ? (creditUsage.get(uid) ?? null) : null;
            const quotaWindow = (remaining !== null || total !== null)
                ? [{
                    group: 'credits',
                    window: 'Credits',
                    label: 'Credits',
                    unit: textOf(credits?.unit) || 'credit',
                    remaining,
                    limit: total,
                    aside: false
                }]
                : [];
            const usage = (quotaWindow.length > 0 || expiryUsage)
                ? {
                    /** 读取时刻（Router 何时拿到这份读数） */
                    at: state.at,
                    /** 额度窗口：余额区间限制读这条 */
                    windows: quotaWindow,
                    /** 积分包（带到期）：调度「到期优先」与页面「积分到期」读这条 */
                    credits: expiryUsage?.credits ?? [],
                    /** hub 快照自己的刷新时刻（页面悬停显示读数有多旧） */
                    snapshotAt: expiryUsage?.snapshotAt ?? toMillis(credits?.updated_at)
                }
                : null;
            const expiresAtRaw = numberOrNull(row?.expiresAt);
            accounts.push({
                id: uid,
                channelId: def.id,
                name: textOf(row?.nickname) || uid,
                status,
                enabled: !disabled,
                /** 积分归零也判不可路由：不进池、不参与轮询（与 Agent2API 单号同一口径） */
                routable: routable && !zeroBlocked,
                capabilities,
                balance,
                quotas: [],
                /** 余额明细（额度窗口 + 积分包到期）：调度「到期优先」/ 余额区间限制 / 页面共用 */
                usage,
                hasCredentials: !needsRelogin,
                needsRelogin,
                /** 到期时刻（毫秒）：hub 给的是 epoch 秒，0 = 没读到 */
                expiresAt: expiresAtRaw && expiresAtRaw > 0 ? Math.round(expiresAtRaw * 1000) : 0,
                coolingUntil: cooling ? coolingUntil : 0,
                lastError: textOf(row?.lastError),
                meta: {
                    realm: def.realm,
                    maxConcurrent: numberOrZero(row?.maxConcurrent),
                    note: '直连 hub 定址口 /u/<realm>:<uid>/v1',
                    /** 出口代理读数（hub 面板只给 slotId / 槽名 / host / port，不给账密）：
                     *  账号页「代理」列展示 + 出口级锁（同出口连带）+ 余额巡检分组都按它认出口。 */
                    proxy: proxyOf(row),
                    /** hub 面板快照的按模型限流窗口（毫秒）：[{ model, expiresAt, startedAt, cappedAt }] */
                    modelCooldowns: limits ? limits.cooldowns : [],
                    /** hub 看板里人工禁用的模型：只挡该号该模型，同号其它模型照常 */
                    disabledModels: limits ? limits.disabled : []
                }
            });
        }
        const routableIds = accounts.filter(account => account.routable).map(account => account.id);
        const members = enabledModels.map(model => ({
            channelId: def.id,
            model: model.id,
            /** 池成员 = 这个模型 × 本渠道可路由的号；全不可路由时留空，调度器跳过这条 */
            accounts: routableIds,
            capabilities: model.capabilities,
            maxTier: maxTierOf(model.capabilities, tiers),
            gatewayOrder: 0
        }));
        return {
            syncedAt: now,
            channels: [
                {
                    id: def.id,
                    label: def.label,
                    familyKey: def.id,
                    meta: {
                        note: `${def.label}：直连 hub，定址口按真实账号选路（X-Realm: ${def.realm}）`,
                        realm: def.realm
                    }
                }
            ],
            accounts,
            models: state.models.map(model => ({
                id: model.id,
                channelId: def.id,
                name: model.name,
                enabled: model.enabled !== false,
                capabilities: model.capabilities,
                /** hub 不透传计价：null = 未定价（hub 的消费倍率在 meta.hub.credits，页面单独展示） */
                pricing: null,
                reasoningLevels: model.reasoningLevels,
                meta: { accessKind: ADAPTER_KIND, realm: def.realm, hub: model.hub ?? null }
            })),
            pools: [
                {
                    id: `${def.id}-pool`,
                    name: def.label,
                    members
                }
            ]
        };
    }

    /** 契约快照（同步）：缓存过期就后台刷，本次仍返回上一份缓存拼出的结果 */
    function snapshot(force = false) {
        const now = Date.now();
        const result = {
            syncedAt: now,
            health: { ok: true, version: '', detail: '', checkedAt: now },
            channels: [],
            accounts: [],
            models: [],
            pools: [],
            issues: []
        };
        let stale = false;
        for (const def of CHANNEL_DEFS) {
            const state = perChannel.get(def.id);
            if (force || !state || now - state.at >= SNAPSHOT_TTL_MS) {
                void refreshChannel(def);
                stale = true;
            }
            if (!channelEnabledOf(def)) {
                // 停用的渠道不进快照：调度器看不到就不会选它（与接入停用同口径）
                continue;
            }
            const piece = buildChannelSnapshot(def, now);
            result.channels.push(...piece.channels);
            result.accounts.push(...piece.accounts);
            result.models.push(...piece.models);
            result.pools.push(...piece.pools);
            const error = perChannel.get(def.id)?.error ?? '';
            if (error) {
                result.issues.push(`${def.id}：${error}`);
            }
        }
        if (stale && result.channels.length === 0) {
            result.health = { ok: false, version: '', detail: '模型目录还没读到', checkedAt: now };
        }
        return result;
    }

    /**
     * 解析出站目标：hub 定址口 + 密钥 + 真实模型 id。
     * 出站地址是 `/u/<ref>/v1`，proxy 会拼 `/chat/completions`——
     * 一个请求只发给选中的那个号，不换号（换号是 Router 的事）。
     */
    function resolveTarget({ channelId, model, accountId } = {}) {
        const def = CHANNEL_DEFS.find(item => item.id === channelId);
        if (!def) {
            return { ok: false, reason: `未知渠道：${textOf(channelId)}` };
        }
        const settings = settingsOf();
        const baseUrl = textOf(settings.baseUrl) || DEFAULT_BASE_URL;
        if (!currentKeyValue) {
            // 快照还没刷过就先读一次密钥，别让首轮请求因为时序拿不到 key
            currentKeyValue = readKey(settings);
        }
        if (!currentKeyValue) {
            return { ok: false, reason: 'hub 密钥未配置（params.apiKeyFile 或 params.apiKeyEnv）' };
        }
        if (!model) {
            return { ok: false, reason: '缺少模型 id' };
        }
        const uid = textOf(accountId);
        if (!uid) {
            // 定址口必须有号：没有号的请求走不了这条渠道（日报管家接入才是池选号）
            return { ok: false, reason: '缺少账号 id（直连接入按真实账号定址）' };
        }
        // hub 定址口只认 codearts / raccoon 出口前缀；wb（realm=cn）必须用裸 uid，
        // 写成 `cn:<uid>` 会被 hub 当整串 ref 解析，回 404「pinned account ... was not found」。
        const pinnedRef = def.realm === 'cn' ? uid : `${def.realm}:${uid}`;
        return {
            ok: true,
            baseUrl: `${baseUrl}/u/${encodeURIComponent(pinnedRef)}`,
            apiKey: currentKeyValue,
            outboundModel: model,
            /** 出口路由头：proxy 把 target.headers 原样并进出站请求 */
            headers: { 'X-Realm': def.realm },
            accessId,
            channelId: def.id
        };
    }

    /** 目标是否就绪：密钥读到 + 这个号在最近一次快照里 */
    function isTargetReady(channelId, model, accountId) {
        const def = CHANNEL_DEFS.find(item => item.id === channelId);
        if (!def) {
            return false;
        }
        if (!currentKeyValue) {
            currentKeyValue = readKey(settingsOf());
        }
        if (!currentKeyValue) {
            return false;
        }
        const uid = textOf(accountId);
        if (!uid) {
            return false;
        }
        const accounts = perChannel.get(def.id)?.accounts ?? [];
        return accounts.some(row => textOf(row?.uid) === uid);
    }

    /**
     * 「号 × 模型」是否被挡：
     * - hub 的账号清单里，这个号的模型列表不含该模型就算挡（清单为空 = 还没发现，放行试一次）；
     * - hub 面板快照里该号该模型正在限流（modelCooldowns 的 expiresAt 还没到，429 临时限流 /
     *   6004 额度用满）或人工禁用（disabledModels）也算挡 —— 只挡这一个组合，同号其它模型照常。
     *
     * @returns {boolean} true = 挡（hub 口径：返回 true 表示这个组合不能用）
     */
    function isAccountModelBlocked(channelId, accountId, model) {
        const def = CHANNEL_DEFS.find(item => item.id === channelId);
        if (!def) {
            return false;
        }
        const state = perChannel.get(def.id);
        const rows = state?.accounts ?? [];
        const uid = textOf(accountId);
        const row = rows.find(item => textOf(item?.uid) === uid);
        if (!row) {
            return false;
        }
        const wantedModel = textOf(model).toLowerCase();
        const models = Array.isArray(row?.models)
            ? row.models.map(item => textOf(item).toLowerCase()).filter(Boolean)
            : [];
        if (models.length > 0 && !models.includes(wantedModel)) {
            return true;
        }
        const limits = state?.modelLimits instanceof Map ? state.modelLimits.get(uid) : null;
        if (!limits) {
            return false;
        }
        if (limits.disabled.some(item => item.toLowerCase() === wantedModel)) {
            return true;
        }
        const now = Date.now();
        return limits.cooldowns.some(item => item.model.toLowerCase() === wantedModel && item.expiresAt > now);
    }

    /**
     * 账号此刻可路由吗：hub 调用口径是传合并后的账号对象（含 id / routable / meta.realm），
     * 这里按 id 反查本渠道的读数，与快照里的 routable 同口径（冷却 / 停用 / 重登）。
     */
    function isAccountRoutable(account) {
        const uid = textOf(account?.id ?? account?.uid);
        if (!uid) {
            return null;
        }
        const realm = textOf(account?.meta?.realm);
        const def = realm
            ? CHANNEL_DEFS.find(item => item.realm === realm)
            : CHANNEL_DEFS.find(item => item.id === textOf(account?.channelId));
        if (!def) {
            return null;
        }
        const state = perChannel.get(def.id);
        const rows = state?.accounts ?? [];
        const row = rows.find(item => textOf(item?.uid) === uid);
        if (!row) {
            return null;
        }
        if (row.disabled === true || row.needsRelogin === true) {
            return false;
        }
        if (numberOrZero(row.coolingSeconds) > 0) {
            return false;
        }
        // 面板快照的号级冷却（cn 池在 pool-accounts 里 coolingSeconds 恒 0，只能从这里读到）
        const limits = state?.modelLimits instanceof Map ? state.modelLimits.get(uid) : null;
        if (limits && numberOrZero(limits.coolingUntil) > Date.now()) {
            return false;
        }
        // 零余额硬闸必须和快照同口径：快照里已把 0 积分号标成 routable=false，
        // 这里漏判的话调度器会绕过快照重新选中它（hub 只认适配器这一口）。
        const credits = row?.credits && typeof row.credits === 'object' ? row.credits : null;
        const remaining = credits ? numberOrNull(credits.remain) : null;
        // 构造后过形状归一（补 total/used/unit 空位）；只喂零额度硬闸，remaining/source/at 原样、判据不变
        const balance = credits && remaining !== null
            ? normalizeBalance({ remaining, unlimited: false, source: 'snapshot', at: state?.at ?? 0 })
            : null;
        if (zeroBalanceBlocked({ balance, usageAt: state?.at ?? 0, now: Date.now() })) {
            return false;
        }
        return row.usable === true;
    }

    function isModelEnabled(channelId, modelId) {
        // 有快照就以快照里的 enabled 为准（wb 渠道的启停来自 hub 勾选，params.models 只是兜底）
        const def = CHANNEL_DEFS.find(item => item.id === channelId);
        const state = def ? perChannel.get(def.id) : null;
        if (state && Array.isArray(state.models) && state.models.length > 0) {
            const found = state.models.find(model => model.id.toLowerCase() === textOf(modelId).toLowerCase());
            if (found) {
                return found.enabled !== false;
            }
        }
        const allow = enabledModelsOf(settingsOf());
        if (allow.length === 0) {
            return true;
        }
        return allow.includes(textOf(modelId).toLowerCase());
    }

    /** 计价：hub 不透传，null = 未定价 */
    function entryPricing() {
        return null;
    }

    /**
     * 今日调用读数：hub 的 `/v1/usage` 属**面板会话口**（要 X-Panel-Token，网关 API key
     * 读不了），本接入没有面板密码，这里如实返回 null，页面写「—」。
     * 调用明细与消耗统计仍由面板搬 hub 台账负责，Router 这边不编数字。
     */
    async function usageToday() {
        return null;
    }

    /**
     * 失败分级补充：hub 直连的错误形状（503 池里没号 / 429 上游限流）通用 HTTP 分级已能处理，
     * 这里不另立一套，避免和规则表两处真源。
     */
    function classifyError() {
        return null;
    }

    // 注册后立刻各刷一次，别让首轮 hub 合并拿到空目录
    for (const def of CHANNEL_DEFS) {
        if (channelEnabledOf(def)) {
            void refreshChannel(def);
        }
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
        classifyError
    };
}
