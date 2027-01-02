import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logLine, readGatewayKey } from './config.js';
import { createGatewayClient } from './gatewayClient.js';
import { enrichProviderIcons, readLocalIconFiles } from './providerIcons.js';
import { createBalanceReader } from './balanceReader.js';
import { ACCT_GROUP_PREFIX, applyGroupPlan, acctGroupIdOf, buildCapabilityMap, isAcctGroup, isPoolGroup, missingPoolAccounts, normalizePool, planGroupReconcile, rankPoolMembers, slug, USAGE_TIERS } from './groupReconciler.js';
import { customModelEntriesOf, customModelPrunePayload, customModelReasoningPayload, customModelReasoningUpdates, isDeadCatalogState, memberCatalogState, pickAutoAddCandidates, pickJunkModels, pickReasoningUpdates, pruneStaleAliases } from './poolMaintenance.js';
import { GROUP_SNAPSHOT_STALE_SEC } from '../../shared/failureDurations.js';
import { toEpochMs as sharedToEpochMs } from '../../shared/timeUnits.js';
import { buildChannelOrderRows } from './channelRank.js';
import { explicitAliasOf } from './channelHistory.js';
import { channelFamiliesOf, familyKeyOf } from '../../shared/channelFamily.js';
import { ACCESS_KEY_SEPARATOR, splitChannelKey } from '../../shared/accessKey.js';
import { normalizeBalance } from '../../shared/balanceView.js';

/**
 * 本模块所有定时任务所属的接入 id：registry 里的任务全是 Agent2API 网关专属
 * （账号 / 模型目录 / 插件 / 路由组 / 签到口径），别的接入由各自适配器与账本模块自己管。
 * 任务行、失败台账、手动触发 key 都用它做命名空间。
 */
export const REGISTRY_ACCESS_ID = 'agent2api';

const REGISTRY_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ICON_DIRS = [
    path.resolve(REGISTRY_DIR, '..', '..', 'web', 'dist', 'provider-icons'),
    path.resolve(REGISTRY_DIR, '..', '..', 'web', 'public', 'provider-icons')
];

/**
 * 任务行 / 手动触发的全局唯一键：`接入id::任务名`。
 * 页面当行 key，手动触发也认这个形式；同名任务拆到多家接入也不会撞。
 *
 * @param {string} label 任务名
 * @param {string} [accessId] 接入 id，缺省 Agent2API
 * @returns {string} 形如 `agent2api::账号`
 */
export function taskKeyOf(label, accessId = REGISTRY_ACCESS_ID) {
    return `${accessId}${ACCESS_KEY_SEPARATOR}${String(label ?? '')}`;
}

/**
 * 账号与渠道注册表（第一层）。
 *
 * 职责：定时从网关拉账号清单、渠道目录、余额快照、连接数与账号索引，
 * 归一化为前端可直接消费的结构；用指纹对比记录变化。只读，不保存任何凭证。
 *
 * 余额口径：优先网关的余额快照（/api/accounts/usage/snapshot，只读记录、
 * 不触发上游查询）；没有快照记录的账号再退回网关 sorting.balances 或只读库记录，
 * 页面据此显示「可用 X / 未查询 / —」，绝不拿 0 冒充未知。
 */

/**
 * 网关限制器判定 → 两种受阻名单。
 *
 * 快照形状：accountId → [{ hit, account, models, conditions: [{ hit, models, value }] }]，
 * 每个元素是一条限制器组（target=models 的组带模型清单）。
 *
 * - `accounts`：整号被拦（组命中且不带模型限定）—— 这个号此刻完全不能派单；
 * - `models`：某几个模型被拦（组命中且带模型限定）—— 号还能跑别的模型，
 *   只有这些模型要跳过（ZCode 的 GLM-5.3-Flash 额度用尽、GLM-5.4 照常就是这种）。
 *
 * 两种分开给下游：整号走受限标记，带模型的走「号 × 模型」排除，互不牵连。
 * 导出给测试用。
 *
 * 模型名单另出一份 `modelKeys`（小写比较键）：快照里的写法是 `glm-5.3-flash`，
 * 模型目录里是 `GLM-5.3-Flash`，严格等号永远对不上；选路判定只看这份键集合。
 */
export function limiterModelKey(model) {
    return String(model ?? '').trim().toLowerCase();
}

/**
 * 账号级冷却截止时刻（纯函数，导出给测试）。
 *
 * 只认账号级来源：routingCooldowns/@account、providerCooldown、upstreamCooldownUntil。
 * **不合并 raw.rateLimits**：网关的 rateLimits 按「上游模型名 → resetAt」记
 * 「号 × 模型」限流（如 WorkBuddy 6004 只限一个号的一个模型），折成账号级冷却会让
 * 同号其它模型一起被门卫拦下，与模型级限流规则矛盾；模型级限流由
 * gatewayModelLimitsOf 单独抽出，调度器按「号 × 模型」跳过。
 *
 * 到期时刻统一按毫秒收口（shared/timeUnits.js）：网关个别渠道给 10 位秒（Trae 实见），
 * 不收口会被当成 1970 年 → 冷却判定失效，冷却中的号照常被派单。
 */
export function accountCoolingUntilOf(raw, now = Date.now()) {
    const candidates = [
        raw?.routingCooldowns?.['@account']?.resetAt,
        raw?.providerCooldown?.resetAt,
        raw?.upstreamCooldownUntil
    ];
    let max = 0;
    for (const value of candidates) {
        const resetAt = sharedToEpochMs(value);
        if (resetAt > now && resetAt > max) {
            max = resetAt;
        }
    }
    return max;
}

/**
 * 网关侧模型级限流表（纯函数，导出给测试）。
 *
 * 来源：网关账号的 `rateLimits`（键是上游模型名，值带 resetAt；如 WorkBuddy 6004
 * 写入 `rateLimits["deepseek-v4.1-flash"].resetAt`，scope=model）。只保留还没到期的
 * 条目，模型键统一小写（与 limiterModelKey 同口径，Router 模型目录大小写不固定）。
 *
 * @param {object} raw 网关原始账号
 * @param {number} [now] 当前毫秒时间
 * @returns {Object<string, number>} 小写模型 id → 恢复时刻（毫秒）；{} = 无模型级限流
 */
export function gatewayModelLimitsOf(raw, now = Date.now()) {
    const limits = {};
    const source = raw?.rateLimits;
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
        return limits;
    }
    for (const [model, item] of Object.entries(source)) {
        const key = limiterModelKey(model);
        if (!key) {
            continue;
        }
        const resetAt = sharedToEpochMs(item?.resetAt);
        if (resetAt <= now) {
            continue;
        }
        const prev = Number(limits[key]) || 0;
        if (resetAt > prev) {
            limits[key] = resetAt;
        }
    }
    return limits;
}

/**
 * 余额读数是否已归零、且读数足够新鲜（零额度硬闸，纯函数，导出给测试）。
 *
 * 判据：
 * - 读数必须存在、不是无限额度、remaining 不是 null（未知不拦，绝不拿未知当 0）；
 * - remaining <= 0 才算归零；
 * - 读数来源决定新鲜度口径：余额快照（60 秒一轮）看 usageAt，账号清单（15 秒一轮）看 lastSyncAt；
 *   两者超过 GROUP_SNAPSHOT_STALE_SEC 没刷新成功就放行 —— 网关长时间读不到时，
 *   拿一份旧 0 把号长期挡在外面比多试一次更糟（与单号组快照 fail-open 同一口径）；
 * - 库记录（source=db）没有可靠时间戳，不参与硬闸。
 */
export function zeroBalanceBlocked({ balance = null, usageAt = 0, lastSyncAt = 0, now = Date.now() } = {}) {
    if (!balance || balance.unlimited === true) {
        return false;
    }
    if (balance.remaining === null || balance.remaining === undefined) {
        return false;
    }
    if (Number(balance.remaining) > 0) {
        return false;
    }
    const freshFor = GROUP_SNAPSHOT_STALE_SEC * 1000;
    if (balance.source === 'snapshot') {
        return usageAt > 0 && now - usageAt <= freshFor;
    }
    if (balance.source === 'gateway') {
        return lastSyncAt > 0 && now - lastSyncAt <= freshFor;
    }
    return false;
}

export function blockedByLimiter(limiterStates) {
    const accounts = new Map();
    const models = new Map();
    const modelKeys = new Map();
    if (!limiterStates || typeof limiterStates !== 'object') {
        return { accounts, models, modelKeys };
    }
    for (const [accountId, groups] of Object.entries(limiterStates)) {
        if (!Array.isArray(groups)) {
            continue;
        }
        for (const group of groups) {
            if (!group || group.hit !== true || !Array.isArray(group.models)) {
                continue;
            }
            if (group.models.length === 0) {
                accounts.set(accountId, true);
                continue;
            }
            const list = models.get(accountId) ?? new Set();
            const keys = modelKeys.get(accountId) ?? new Set();
            for (const model of group.models) {
                if (typeof model === 'string' && model) {
                    // 显示名单保留网关原写法，比较键统一小写
                    list.add(model);
                    const key = limiterModelKey(model);
                    if (key) {
                        keys.add(key);
                    }
                }
            }
            if (list.size > 0) {
                models.set(accountId, list);
                modelKeys.set(accountId, keys);
            }
        }
    }
    return { accounts, models, modelKeys };
}

/**
 * 任务行：页面表格的一行（纯函数，导出给测试）。
 *
 * 新加三个维度字段（2026-12-08 多接入拆分）：
 * - `accessId`：这行属于哪个接入（本模块恒为 Agent2API）；
 * - `scope`：`'access'` = 属于某个接入的任务，`'router'` = 路由级任务（本模块全是 access）；
 * - `key`：`接入id::任务名`，全局唯一，页面当行 key、手动触发也认它。
 *
 * 其余字段与顺序保持原样（页面按既有字段渲染）。
 *
 * @param {string} label 任务名
 * @param {object} book 台账（desc / intervalSec / runs / nextAt …）
 * @param {{running?: boolean, accessId?: string}} options 运行状态与接入
 * @returns {object} 任务行
 */
export function taskRowOf(label, book, { running = false, accessId = REGISTRY_ACCESS_ID } = {}) {
    const runs = Array.isArray(book?.runs) ? book.runs : [];
    const last = runs[0] ?? null;
    return {
        label,
        /** 所属接入（多接入后同名任务各有一行，靠它区分） */
        accessId,
        /** 任务范围：access = 属于某个接入；router = 路由级（本模块没有这种） */
        scope: 'access',
        /** 全局唯一行 key：页面当行 key、手动触发用它 */
        key: taskKeyOf(label, accessId),
        desc: book?.desc ?? '',
        descDetail: book?.descDetail ?? '',
        source: book?.source ?? '',
        /** 任务类型：数据同步 / 自动维护 / 外部检测 / 记录（页面「任务类型」列直接显示） */
        kind: book?.kind ?? '',
        intervalSec: book?.intervalSec,
        lastAt: last ? last.at : 0,
        lastMs: last ? last.ms : null,
        lastOk: last ? last.ok : null,
        lastDetail: last ? last.detail : '',
        /** 下次时刻由排程器挂定时器时写入：手动触发、失败退避都能如实反映，不用「上次 + 间隔」反推 */
        nextAt: Number(book?.nextAt) || 0,
        /** 正在跑（手动或自动）：页面据此把「立即跑」按钮置灰 */
        running,
        runs
    };
}

/**
 * 把「手动触发传进来的字符串」解析成任务名（纯函数，导出给测试）。
 *
 * - `agent2api::<任务名>` → 剥出任务名（新页面按 key 触发）；
 * - 裸任务名 → 原样返回（老调用方）；
 * - 其它接入前缀（如 `zcode2api::账号`）→ null，不跨接入猜任务。
 *
 * @param {string} keyOrLabel 全局任务 key 或裸任务名
 * @param {string} [accessId] 本模块所属接入，缺省 Agent2API
 * @returns {string|null} 任务名；不属于本模块时 null
 */
export function taskLabelOf(keyOrLabel, accessId = REGISTRY_ACCESS_ID) {
    const text = String(keyOrLabel ?? '').trim();
    const { accessId: prefix, channelId } = splitChannelKey(text);
    if (!prefix) {
        return text;
    }
    // 带接入前缀：只有本模块自己的接入才算它的任务
    if (prefix !== accessId) {
        return null;
    }
    return channelId;
}

/**
 * 手动触发的判定（纯函数，导出给测试）：从「传进来的字符串」到「该不该启动、启动哪个」。
 *
 * 只看三件事：任务名解析、跑法有没有登记、是不是正在跑；真正启动由调用方做
 * （runTaskNow 拿到 started 才去挂 runTask）。
 *
 * @param {string} keyOrLabel 全局任务 key 或裸任务名
 * @param {{getRunner: Function, isRunning: Function, accessId?: string}} deps 依赖注入
 * @returns {{reason: 'started'|'running'|'unknown', label?: string, entry?: object}} 判定结果
 */
export function planTaskTrigger(keyOrLabel, { getRunner, isRunning, accessId = REGISTRY_ACCESS_ID } = {}) {
    const label = taskLabelOf(keyOrLabel, accessId);
    if (label === null) {
        // 别的接入的 key：本模块没有它的任务，按找不到处理
        return { reason: 'unknown' };
    }
    const entry = getRunner(label);
    if (!entry) {
        return { reason: 'unknown' };
    }
    if (isRunning(label)) {
        return { reason: 'running' };
    }
    return { reason: 'started', label, entry };
}

export function createRegistry(config, { routingStore = null, persistenceHooks = null, channelRank = null, readChannelTotals = null, extraCatalogProviders = null, balanceGate = null, dailyLimitGate = null, iconDirs = null, client: injectedClient = null } = {}) {
    let client = createGatewayClient(config);
    if (injectedClient) {
        client = injectedClient;
    }
    let resolvedIconDirs = DEFAULT_ICON_DIRS;
    if (Array.isArray(iconDirs) && iconDirs.length > 0) {
        resolvedIconDirs = iconDirs;
    }
    /** 网关 accountsIndex 原始图标缓存（渠道目录或族表刷新时用于重新做同族/本地补齐） */
    let rawProviderIcons = {};
    const balanceReader = createBalanceReader(config);

    let labelMap = new Map();
    /** 插件申报的缺省限制器（provider → 申报值；null = 没申报，走网关内置缺省） */
    let defaultLimitersByProvider = new Map();
    /** 插件能力声明是否成功读到过：没读到就不能按「未申报」推断缺省（宁可不动网关） */
    let pluginFeaturesLoaded = false;
    let lastFingerprint = '';
    let knownIds = new Set();
    let lastLoggedError = '';
    let lastUsageLoggedError = '';
    let lastConnLoggedError = '';
    let lastIconsLoggedError = '';
    let enabledModelSet = new Map();
    let modelCatalogLoaded = false;
    let lastModelFingerprint = '';
    /**
     * 目录完整性：true = 本轮目录可信（主清单 + 自定义渠道都读到了）。
     * 消费方（别名清理 / 死成员摘除）只在这个标记为 true 时才允许删东西 ——
     * 自定义渠道接口瞬时失败会让整条渠道从目录消失，误删归类映射与池成员是不可逆的。
     */
    let modelCatalogComplete = false;
    /** 上一次成功读到的自定义渠道清单：本轮读取失败时复用，别把整条渠道当已消失 */
    let lastCustomProviders = [];
    /** 自定义渠道接口连续失败轮数：连续多次失败视为该网关不支持此接口（退化为空清单） */
    let customProviderFailStreak = 0;
    let providerOrderCache = new Map();
    /** 单号组就绪快照：最近一次网关同步到的 a2a-acct-* 组 id，调度器第 9 道门（组就绪）用 */
    let acctGroupIds = new Set();
    /** 池组名单（完整成员，只读） */
    let poolList = [];
    /** 单号组对账计划（只读计算结果；写网关走 applyGroups / cleanupExtraGroups） */
    let groupPlan = {
        at: 0,
        dryRun: true,
        desired: 0,
        existingAcct: 0,
        unchanged: 0,
        toCreate: [],
        toUpdate: [],
        groups: [],
        extras: [],
        skipped: [],
        conflicts: []
    };
    let lastGroupSummary = '';
    let lastGroupLoggedError = '';
    let lastPublicLoggedError = '';

    /** 账号基础数据（不含余额 / 连接数，这两份独立同步、统一组装） */
    let baseAccounts = [];
    /** accountId → 余额快照视图 */
    let usageById = new Map();
    /**
     * accountId → 网关限制器判定（快照里的 limiterStates）：账号此刻是否被限制器跳过。
     * 只存「账号级命中」（models 为空的条件组）；带模型限定的条件组命中不算整号受限。
     */
    let limiterBlockedById = new Map();
    /**
     * accountId → 该号此刻被限制器拦下的模型 id 集合（带模型限定的条件组命中）。
     * 只影响这些模型，同号其他模型照常服务。
     */
    let limiterBlockedModelsById = new Map();
    /**
     * accountId → 被拦模型的比较键集合（小写）。
     * 选路判定只看这份：网关写 `glm-5.3-flash`、目录写 `GLM-5.3-Flash`，按原样比会对不上。
     */
    let limiterBlockedModelKeysById = new Map();
    /**
     * accountId → 网关算好的生效条件组（账号清单里的 `limiterGroups` 原样）。
     * 只给「限制器配置」只读页用：不进 state.accounts（那个每 15 秒被多个页面轮询，
     * 塞进去会让载荷变胖），也不参与选路判定（选路只认上面那两份命中名单）。
     */
    let limiterGroupsById = new Map();
    /**
     * accountId → 余额快照里的逐组判定（`limiterStates[账号 id]` 原样）。
     * 与条件组按位置一一对应；两份快照周期不同，对不上时页面只显示配置不显示读数。
     */
    let limiterStatesById = new Map();
    /**
     * accountId → 网关限制器来源清单（余额快照顶层 `quotaSources[账号 id]` 原样）。
     * 与网关限制器下拉同源：含 `account`（总积分 / 账号主额度）与各窗口的精确来源 id。
     */
    let quotaSourcesById = new Map();
    /** accountId → 连接数 */
    let connectionsById = new Map();
    /** provider → 网关排序规则（credit / balance / added） */
    let sortRules = {};
    /** 自定义渠道 id → 预置图标键（网关不给它们图标，界面上按这个键找本地图） */
    let presetMap = new Map();
    /** 渠道排序刷新失败的原因（同一条只记一次日志） */
    let lastCallsLoggedError = '';

    /** 定时任务台账：任务名 → { intervalSec, lastFailReason, nextAt, runs[] }，runs 最近 10 次 */
    const TASK_RUN_KEEP = 10;
    const taskBook = new Map();
    /** 正在跑的任务名：手动与自动共用同一把锁，同一任务不叠跑（叠跑会重复建组 / 改组） */
    const runningTasks = new Set();
    /** 任务名 → { intervalSec, run }：手动触发时按名字找回跑法（start() 里登记） */
    const taskRunners = new Map();

    /** 开机探测 Agent2API：探测间隔 3 秒；日志节流 60 秒（别刷屏） */
    const PROBE_INTERVAL_MS = 3000;
    const PROBE_LOG_INTERVAL_MS = 60000;
    /** 任务失败后的重试退避：10s → 20s → 40s → 60s 封顶 */
    const RETRY_BASE_SEC = 10;
    const RETRY_MAX_SEC = 60;

    const state = {
        gatewayOk: false,
        lastError: '尚未同步',
        lastSyncAt: 0,
        lastChangedAt: 0,
        accounts: [],
        channels: [],
        summary: {
            channels: 0,
            accounts: 0,
            enabled: 0,
            enabledState: 0,
            disabledState: 0,
            ok: 0,
            limited: 0,
            limitNormal: 0,
            relogin: 0,
            expired: 0,
            disabled: 0
        },
        modelCatalog: {
            providers: [],
            counts: { total: 0, enabled: 0, disabled: 0 },
            pricing: { currency: 'cny', fxRate: null },
            /** 网关全局推理等级表（低 → 高）：模型清单页按它给每家的档位排序 */
            reasoningLevels: [],
            lastSyncAt: 0
        },
        providerIcons: {},
        /** 自定义渠道 → 预置图标键（页面按它到本地 /provider-icons/ 找图） */
        providerPresets: {},
        accountFeatures: {},
        usageAt: 0,
        connectionsAt: 0,
        /** 每渠道累计调用数最近一次读到的时刻（渠道排序口径的数据时间） */
        callCountsAt: 0,
        /** 定时任务台账（设置页「定时任务」区块展示） */
        tasks: [],
        pools: [],
        groupsAt: 0,
        groupsError: '',
        publicModels: [],
        publicModelsAt: 0,
        groupPlan: {
            at: 0,
            dryRun: true,
            desired: 0,
            existingAcct: 0,
            unchanged: 0,
            toCreate: 0,
            toUpdate: 0,
            extras: 0,
            skipped: 0,
            conflicts: 0
        },
        recentChanges: [],
        /** 死成员缺席计数（查无 / 已停用都算；跟着目录同步推进，目录 3 小时一次；内存态，重启清零最多晚几小时摘） */
        deadMemberCounts: {},
        /** 上次推进缺席计数时的目录版本（lastSyncAt），防止同一份目录被池组同步反复计数 */
        deadMemberCountedAt: 0,
        /** 已从渠道模型清单消失或已停用、正在倒计时的池成员（总览告警用） */
        poolDeadMembers: [],
        /** 账号缺口的连续缺席计数（连续两轮相同才自动补挂） */
        rebindCounts: {},
        /** 自动补挂最近一次失败（成功清空；总览告警用） */
        rebindFailures: []
    };

    /**
     * 渠道族（registry 自持一份）：渠道 id → 族键，供渠道排序表与比较器归一。
     * rebuild 后按当前渠道清单重算（同 channelState 的族表同源同规则）。
     */
    let familyMap = new Map();
    /**
     * 合并网关原始图标 + 同渠道族继承 + Router 本地 provider-icons 补齐：
     * 在图标、渠道目录、账号族表任一同步完成后执行，消除开机并发同步的先后竞态。
     */
    function applyEnrichedIcons() {
        const channelMap = new Map();
        for (const channel of state.channels) {
            if (channel && channel.id) {
                channelMap.set(channel.id, { id: channel.id, label: channel.label });
            }
        }
        for (const account of baseAccounts) {
            if (account && account.provider && !channelMap.has(account.provider)) {
                let label = account.provider;
                const fromMap = labelMap.get(account.provider);
                if (fromMap) {
                    label = fromMap;
                }
                channelMap.set(account.provider, { id: account.provider, label });
            }
        }
        const enriched = enrichProviderIcons({
            rawIcons: rawProviderIcons,
            presetsFromGateway: presetMap,
            channels: [...channelMap.values()],
            families: familyMap,
            localIconFiles: readLocalIconFiles(resolvedIconDirs)
        });
        state.providerIcons = enriched.icons;
        state.providerPresets = enriched.presets;
    }
    function refreshFamilies() {
        const ids = new Set(baseAccounts.map(account => account.provider));
        const labels = new Map();
        for (const channel of state.channels ?? []) {
            ids.add(channel.id);
            labels.set(channel.id, channel.label ?? '');
        }
        // 显示名桥接：插件 id 与主渠道命名不同构（doubao-work vs doubaowork）也归族
        familyMap = channelFamiliesOf([...ids], { labels });
        applyEnrichedIcons();
    }
    /** 渠道 id → 族键（读侧统一入口） */
    function fam(provider) {
        const id = String(provider ?? '');
        return familyKeyOf(id, familyMap) || id;
    }

    function numeric(value) {
        const result = Number(value);
        return Number.isFinite(result) ? result : 0;
    }

    /**
     * 数值字段 → number 或 null（缺失一律当「不知道」，不能落成 0）。
     */
    function numericOrNull(value) {
        if (value === null || value === undefined || value === '') {
            return null;
        }
        const result = Number(value);
        return Number.isFinite(result) ? result : null;
    }

    /**
     * 时间戳字段 → 毫秒（缺失 / 非法一律 0，表示「没有到期时间」）。
     * 实现与前端共用在 shared/timeUnits.js：网关个别渠道给秒级时间戳（Trae 实见），
     * 不收口会被当成 1970 年，前后端两侧都按同一口径归一。
     */
    function toEpochMs(value) {
        return sharedToEpochMs(value);
    }

    /**
     * 记录一条变化：保留最近 20 条，供总览页展示。
     */
    function pushChange(text) {
        state.recentChanges.unshift({ ts: Date.now(), text });
        state.recentChanges = state.recentChanges.slice(0, 20);
        state.lastChangedAt = Date.now();
        logLine('sync', text);
    }

    /**
     * 账号当前冷却截止时刻：取各账号级冷却源的最大值（与网关 routing.rs 的账号级判定口径一致）。
     * rateLimits 是按模型记的，不在这里折算成整号冷却（见 accountCoolingUntilOf）。
     */
    function cooldownUntil(raw) {
        return accountCoolingUntilOf(raw);
    }

    /**
     * 余额跳过阈值：从网关账号的限制器配置里取（余额低于阈值时跳过该号）。
     * 无配置返回 0（不参与判定）。
     */
    function balanceThreshold(raw) {
        if (raw?.lowBalance && raw.lowBalance.mode === 'skip') {
            return numeric(raw.lowBalance.threshold);
        }
        if (Array.isArray(raw?.limiters)) {
            const rule = raw.limiters.find(item => item && item.enabled !== false
                && item.type === 'balance' && item.action === 'skip');
            if (rule) {
                return numeric(rule.threshold);
            }
        }
        return 0;
    }

    /**
     * 从网关 sorting 快照构建排序字典：
     * providerOrder = 渠道官方顺序；accountOrder[渠道] = 渠道内账号官方顺序。
     */
    function buildRanks(sorting) {
        const providerRank = new Map();
        const accountRank = new Map();
        const providerOrder = Array.isArray(sorting?.providerOrder) ? sorting.providerOrder : [];
        providerOrder.forEach((provider, index) => {
            providerRank.set(provider, index);
        });
        const accountOrder = sorting?.accountOrder && typeof sorting.accountOrder === 'object'
            ? sorting.accountOrder
            : {};
        for (const [provider, ids] of Object.entries(accountOrder)) {
            if (!Array.isArray(ids)) {
                continue;
            }
            ids.forEach((id, index) => {
                accountRank.set(id, index);
            });
        }
        return { providerRank, accountRank };
    }

    /**
     * 按网关官方顺序比较两个账号：
     * 先渠道顺序，再渠道内账号顺序，最后回落到优先级；两边都没有排序数据时按渠道名排。
     */
    function compareByGatewayOrder(left, right, providerRank, accountRank) {
        const missing = Number.MAX_SAFE_INTEGER;
        const leftProvider = providerRank.get(left.provider) ?? missing;
        const rightProvider = providerRank.get(right.provider) ?? missing;
        if (leftProvider !== rightProvider) {
            if (leftProvider === missing && rightProvider === missing) {
                return left.provider.localeCompare(right.provider);
            }
            return leftProvider - rightProvider;
        }
        const leftAccount = accountRank.get(left.id) ?? missing;
        const rightAccount = accountRank.get(right.id) ?? missing;
        if (leftAccount !== rightAccount) {
            return leftAccount - rightAccount;
        }
        return left.priority - right.priority;
    }

    /**
     * 余额口径：优先用网关 sorting.balances（带单位），缺失时回落到只读库记录。
     *
     * 兼容读额度：有些渠道（OfficeAce 等）网关在账号清单里给的是空余额，真正的额度只出现在
     * 余额快照的额度窗口里（`usage.quotaSources` / `usage.windows`，如「总积分 0/350」）。
     * 这时按快照补一份读数，否则 Router 眼里这些号永远是「未查询」，余额闸与页面余额列全失真。
     * 取数顺序与分组合计一致：总额 → 可用 → 第一个绝对值窗口；单位是 % 的不算绝对值。
     */
    function balanceOf(id, usage, sorting, usageView) {
        const gatewayBalance = sorting?.balances?.[id];
        if (gatewayBalance && typeof gatewayBalance === 'object') {
            // 形状归一：数值只认有限数（乱值 / 空串 → null=未查询），补齐 total/used/at 空位；
            // 取值来源与优先级不变（仍是 网关清单 → 快照 → 只读库）
            return normalizeBalance({ ...gatewayBalance, source: 'gateway' });
        }
        const fromSnapshot = snapshotQuotaReading(usageView);
        if (fromSnapshot) {
            return normalizeBalance({ ...fromSnapshot, source: 'snapshot' });
        }
        if (usage) {
            return normalizeBalance({
                remaining: usage.remaining,
                unlimited: usage.unlimited,
                unit: '',
                source: 'db'
            });
        }
        return null;
    }

    /**
     * 从余额快照视图里取一份绝对值额度读数（remaining + 单位），取不到返回 null。
     * 顺序与 aggregateBalance 同口径：totalLeft（workbuddy）→ available → 第一个绝对值窗口。
     * 快照查询失败（error）时不给读数 —— 失败不是 0，不能拿它当「没额度」。
     */
    function snapshotQuotaReading(usageView) {
        if (!usageView || usageView.error) {
            return null;
        }
        if (usageView.unlimited === true) {
            return { remaining: null, unlimited: true, unit: String(usageView.unit || '') };
        }
        const totalLeft = numericOrNull(usageView.totalLeft);
        const available = numericOrNull(usageView.available);
        const unit = String(usageView.unit || '').trim();
        if (totalLeft !== null || available !== null) {
            return {
                remaining: totalLeft !== null ? totalLeft : available,
                unlimited: false,
                unit
            };
        }
        const windowReading = absoluteWindowReading(usageView.windows);
        if (windowReading) {
            return { remaining: windowReading.remaining, unlimited: false, unit: windowReading.unit };
        }
        return null;
    }

    /**
     * 只拷白名单字段：raw / transactions / modelQuotas 这类大块不进前端快照。
     */
    function pickFields(source, keys) {
        const out = {};
        for (const key of keys) {
            if (source[key] !== undefined) {
                out[key] = source[key];
            }
        }
        return out;
    }

    /** 数组型字段：只留对象项，避免前端拿到半截形状。 */
    function objectList(value) {
        return Array.isArray(value)
            ? value.filter(item => item && typeof item === 'object' && !Array.isArray(item))
            : [];
    }

    /**
     * 同单位多份读数里取「余额最大」的一份用于展示；一份都没有时返回空读数。
     */
    function pickLargest(map) {
        let best = { unit: '', sum: null, count: 0 };
        for (const [unit, value] of map) {
            if (best.sum === null || value.sum > best.sum) {
                best = { unit, sum: Number(value.sum.toFixed(2)), count: value.count };
            }
        }
        return best;
    }

    /**
     * 积分包到期汇总：返回「今天到期」与「7 天内到期」两份读数（同单位求和）。
     * 单位缺失的积分包按账号主单位兜底（网关界面同样按「积分」呈现）。
     */
    function creditExpirySums(credits, fallbackUnit, now) {
        const tomorrow = new Date(now);
        tomorrow.setHours(24, 0, 0, 0);
        const sevenDays = now + 7 * 86400000;
        const sums = new Map();
        const todaySums = new Map();
        for (const credit of credits) {
            // 快照读数（可用 / 冻结 / 今日发放）不是积分包，不参与到期汇总。
            if (!credit || credit.snapshot === true) {
                continue;
            }
            if (credit.remain === null || credit.remain <= 0) {
                continue;
            }
            const expireAt = credit.expireAt;
            if (expireAt === null || !Number.isFinite(expireAt) || expireAt <= now || expireAt > sevenDays) {
                continue;
            }
            const unit = credit.unit || fallbackUnit;
            if (!unit || unit === '%') {
                continue;
            }
            const entry = sums.get(unit) ?? { sum: 0, count: 0 };
            entry.sum += credit.remain;
            entry.count += 1;
            sums.set(unit, entry);
            if (expireAt < tomorrow.getTime()) {
                const today = todaySums.get(unit) ?? { sum: 0, count: 0 };
                today.sum += credit.remain;
                today.count += 1;
                todaySums.set(unit, today);
            }
        }
        return {
            soonExpiring: pickLargest(sums),
            todayExpiring: pickLargest(todaySums)
        };
    }

    /**
     * 网关余额快照 → 页面可直接渲染的账号余额视图。
     *
     * 只做「字段白名单 + 数值归一」：主读数、逐窗口读数、积分包与到期汇总的
     * 判定口径统一在前端 usageReadings.js（与网关原生同一套规则），后端不再
     * 自己猜单位或兜底 —— 同一份数据只有一处写法。
     *
     * 失败记录保留（error），页面显示「查询失败」而不是 0。
     */
    function buildUsageView(result) {
        if (!result || typeof result !== 'object' || !result.id) {
            return null;
        }
        if (result.error) {
            return {
                error: String(result.error),
                at: numeric(result.at),
                stale: result.stale === true
            };
        }
        const raw = result.usage;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return null;
        }
        // 积分包：快照项（可用 / 冻结 / 今日发放）靠 snapshot 标记区分，
        // 前端据此决定「只展示」还是「参与到期 / 耗尽计算」。
        const credits = objectList(raw.credits).map(credit => ({
            ...pickFields(credit, ['name', 'unit', 'snapshot', 'daily', 'key']),
            remain: numericOrNull(credit.remain),
            total: numericOrNull(credit.total),
            used: numericOrNull(credit.used),
            balance: numericOrNull(credit.balance),
            remainingPercent: numericOrNull(credit.remainingPercent),
            expireAt: numericOrNull(credit.expireAt),
            resetsAt: numericOrNull(credit.resetsAt)
        }));
        const wallets = objectList(raw.wallets).map(wallet => ({
            ...pickFields(wallet, ['type', 'displayName', 'unit', 'balanceView', 'snapshot']),
            balance: numericOrNull(wallet.balance),
            percent: numericOrNull(wallet.percent),
            remainingPercent: numericOrNull(wallet.remainingPercent),
            total: numericOrNull(wallet.total)
        }));
        const windows = objectList(raw.windows).map(row => ({
            ...pickFields(row, ['group', 'window', 'label', 'unit', 'view', 'unlimited', 'aside']),
            remaining: numericOrNull(row.remaining),
            limit: numericOrNull(row.limit),
            remainingPercent: numericOrNull(row.remainingPercent),
            resetsAt: numericOrNull(row.resetsAt),
            expiresAt: numericOrNull(row.expiresAt)
        }));
        const quotaSources = objectList(raw.quotaSources).map(source => ({
            ...pickFields(source, ['id', 'label', 'provider', 'unit', 'unlimited', 'planName']),
            remaining: numericOrNull(source.remaining),
            total: numericOrNull(source.total),
            used: numericOrNull(source.used),
            remainingPercent: numericOrNull(source.remainingPercent)
        }));
        const subscription = raw.subscription && typeof raw.subscription === 'object'
            ? pickFields(raw.subscription, ['planName', 'status', 'expireAt', 'state'])
            : null;
        const expiry = creditExpirySums(credits, typeof raw.unit === 'string' ? raw.unit : '', Date.now());
        return {
            available: numericOrNull(raw.available),
            availableView: typeof raw.availableView === 'string' ? raw.availableView : '',
            totalLeft: numericOrNull(raw.totalLeft),
            unit: typeof raw.unit === 'string' ? raw.unit : '',
            unlimited: raw.unlimited === true,
            empty: raw.empty === true,
            emptyText: typeof raw.emptyText === 'string' ? raw.emptyText : '',
            credits,
            wallets,
            windows,
            quotaSources,
            subscription,
            warnings: Array.isArray(raw.warnings)
                ? raw.warnings.filter(item => typeof item === 'string' && item.trim())
                : [],
            statisticsError: typeof raw.statisticsError === 'string' && raw.statisticsError ? raw.statisticsError : '',
            soonExpiring: expiry.soonExpiring,
            todayExpiring: expiry.todayExpiring,
            error: null,
            stale: result.stale === true,
            at: numeric(result.at),
            lastSuccessAt: numeric(result.lastSuccessAt)
        };
    }

    /**
     * 账号可用模型：已知权限清单时取「清单 ∩ 渠道启用集」；
     * 未知（网关不限制）返回 null，页面显示「不限」。
     */
    function computeAccountModels(provider, modelsKnown, permissionModels) {
        if (!modelsKnown || !permissionModels) {
            return null;
        }
        if (!modelCatalogLoaded) {
            return permissionModels;
        }
        const enabled = enabledModelSet.get(provider);
        if (!enabled) {
            return permissionModels;
        }
        return permissionModels.filter(id => enabled.has(id.toLowerCase()));
    }

    /**
     * 渠道模型计数：模型目录还没同步时 loaded=false。
     */
    function channelModelCounts(provider) {
        const entry = state.modelCatalog.providers.find(item => item.id === provider);
        if (!entry) {
            return { total: 0, enabled: 0, disabled: 0, loaded: false };
        }
        return { ...entry.counts, loaded: true };
    }

    /**
     * 把网关账号对象归一化成前端字段（字段名以网关源码公开形态为准）。
     * usage 为余额表兜底记录；sorting 提供官方顺序与余额快照。
     */
    function normalizeAccount(raw, usage, sorting) {
        const id = String(raw?.id ?? '');
        const provider = String(raw?.provider ?? '');
        // 到期时间统一归一到毫秒：网关大多给 13 位毫秒，个别渠道给 10 位秒（Trae 实见）。
        // 下游（选路门卫 / 收号 / 补挂 / 前端待办）全都按毫秒跟 Date.now() 比，
        // 这里不收口的话，秒级时间戳会被判成「1970 年就过期」。
        const expiresAt = toEpochMs(raw?.expiresAt);
        const coolingUntil = cooldownUntil(raw);
        const gatewayModelLimits = gatewayModelLimitsOf(raw);
        const balance = balanceOf(id, usage, sorting);
        const permissions = raw?.pluginModelPermissions;
        const modelsKnown = permissions?.known === true;
        const permissionModels = modelsKnown && Array.isArray(permissions.models)
            ? permissions.models.filter(modelId => typeof modelId === 'string')
            : null;
        const threshold = balanceThreshold(raw);
        const balanceShort = Boolean(balance && !balance.unlimited
            && balance.remaining !== null && threshold > 0 && balance.remaining < threshold);
        const cooling = coolingUntil > Date.now();
        // 网关 listLimited 是「有任意模型受限」的粗汇总（含 rateLimits 的模型级限流），
        // 不能拿来判整号不可路由；整号限制只认账号级冷却 / 余额阈值，其余由下面
        // withQuotaSignals 的零额度、区间、日上限、账号级限制器判定补充。
        const limited = cooling || balanceShort;
        let limitedReason = '';
        if (cooling) {
            limitedReason = 'cooldown';
        } else if (balanceShort) {
            limitedReason = 'balance';
        }
        // 出口读数：host/port 决定「上游看到哪个 IP」，是锁作用域按出口分的依据，必须留住
        // （label 只是人在网关页起的名字，可改可重名，不当键用）
        const proxy = raw?.proxy && typeof raw.proxy === 'object'
            ? {
                label: typeof raw.proxy.label === 'string' ? raw.proxy.label : '',
                source: String(raw.proxy.source ?? ''),
                host: typeof raw.proxy.host === 'string' ? raw.proxy.host : '',
                port: Number(raw.proxy.port) || 0,
                error: raw.proxy.error ? String(raw.proxy.error) : ''
            }
            : null;
        // 续期方式三态：true=网关能自动续期；false=没有续期通道、到期要人工重登；
        // null=网关没下发该字段。不能并成布尔——缺字段要按「未知」展示，不能误标成「手动」。
        let canRefresh = null;
        if (raw?.canRefresh === true) {
            canRefresh = true;
        } else if (raw?.canRefresh === false) {
            canRefresh = false;
        }
        return {
            id,
            shortId: id.length > 8 ? id.slice(-8) : id,
            provider,
            providerLabel: labelMap.get(provider) ?? String(raw?.provider ?? ''),
            name: raw?.displayName ?? raw?.name ?? raw?.uid ?? id,
            uid: raw?.uid === null || raw?.uid === undefined ? '' : String(raw.uid),
            userId: raw?.userId === null || raw?.userId === undefined ? '' : String(raw.userId),
            source: typeof raw?.source === 'string' ? raw.source : '',
            priority: numeric(raw?.priority),
            enabled: raw?.enabled !== false,
            // 凭证有无：网关不下发该字段时按「有」处理（与收号 / 补挂 / 合格数的
            // hasCredentials !== false 同一口径）——判成 true vs false 两种口径打架，
            // 网关哪天不传这个字段，所有号都会被收号判据拒掉。
            hasCredentials: raw?.hasCredentials !== false,
            needsRelogin: raw?.needsRelogin === true,
            needsReloginReason: raw?.needsReloginReason ?? '',
            canRefresh,
            expiresAt,
            coolingUntil,
            /** 网关侧模型级限流（小写模型 id → 恢复毫秒）：只挡该号 × 该模型，同号其它模型照常 */
            gatewayModelLimits,
            limited,
            limitedReason,
            // 余额跳过阈值（保留积分每日写回的值，与 balance 读数同单位）；0 = 没配
            balanceThreshold: threshold,
            balance,
            proxy,
            modelsKnown,
            permissionModels,
            maxConcurrent: numeric(raw?.maxConcurrent),
            checkedInToday: raw?.checkedInToday === true,
            checkedInAt: numeric(raw?.checkinAt),
            streakDays: numeric(raw?.streakDays),
            addedAt: numeric(raw?.addedAt),
            updatedAt: numeric(raw?.updatedAt)
        };
    }

    /**
     * 叠加余额快照带来的两个信号（网关账号清单里读不到的）：
     *
     * ① 余额读数补齐：账号清单余额为空时改用快照里的额度窗口读数（兼容 OfficeAce 这类渠道）；
     * ② 限制器判定：网关已经算好「这个号被限制器跳过」，Router 必须跟它同口径 ——
     *    网关拦的号 Router 也别再选，否则单号组回 503「所有启用中的账号都被限制器拦下」，
     *    而这条 503 不锁号不退避渠道，同一单会对着死号连打。
     *
     * 只认账号级命中（条件组 models 为空）；带模型限定的命中不牵连整号。
     * 快照读数过期照用：网关就是拿这份读数判的，Router 另设过期阈值反而会放行网关正在拦的号。
     */
    function withQuotaSignals(account, usage) {
        const own = account.balance;
        // 账号清单里给了读数对象但 remaining 是空（OfficeAce 这类）也要回落快照，
        // 不能看对象在就当有读数 —— 空读数正是要补的那一种。
        const hasOwnReading = Boolean(own) && (own.unlimited === true || own.remaining !== null);
        const fromSnapshot = hasOwnReading ? null : snapshotQuotaReading(usage);
        // 快照补出来的读数补一个 source 标记：下面的零额度硬闸要按读数来源判新鲜度；
        // 两个分支都过一遍形状归一（只补字段 / 收紧类型，不改取值与判据）；
        // 最后一支保留原兜底：own 是对象但没有任何读数（OfficeAce 空余额）时原样透出，页面仍能看到单位
        const balance = hasOwnReading
            ? normalizeBalance(own)
            : (fromSnapshot ? normalizeBalance({ ...fromSnapshot, source: 'snapshot' }) : (own ?? null));
        const threshold = Number(account.balanceThreshold) > 0 ? Number(account.balanceThreshold) : 0;
        const balanceShort = Boolean(balance && !balance.unlimited
            && balance.remaining !== null && threshold > 0 && balance.remaining < threshold);
        // 零额度硬闸：余额读数 <= 0 且读数新鲜就直接不选它（判据见 zeroBalanceBlocked）。
        // 为什么另立一条：threshold 是「保留积分」写的线，没配（0）时完全不生效；
        // 也不等网关限制器快照（limiterStates）—— 快照没刷到或上游限制器缺省失效时，
        // 这个号会被反复选中、每次都被网关 503「限制器拦下」打回来（2026-12-07 同一号 163 次）。
        const zeroBlocked = zeroBalanceBlocked({
            balance,
            usageAt: state.usageAt,
            lastSyncAt: state.lastSyncAt
        });
        const limiterBlocked = limiterBlockedById.get(account.id) === true;
        // 余额区间限制（迟滞开关）：由 balanceRange 模块按配置评估（未配置 / 关闭时返回 null）。
        // 攒分阶段（未放量）的号直接不选，放量后一直用到下限再拦（见 balanceRange.js 模块头）。
        const range = typeof balanceGate === 'function' ? balanceGate(account, usage) : null;
        const rangeBlocked = Boolean(range && range.blocked === true);
        // 单号日调用次数上限：Router 自己的门卫闸（未启用 / 未配置该族时 active=false）
        let daily = null;
        if (typeof dailyLimitGate === 'function') {
            daily = dailyLimitGate(account);
        }
        let dailyBlocked = false;
        if (daily && daily.blocked === true) {
            dailyBlocked = true;
        }
        // 模型级受限：网关按模型拦下的组合（如 ZCode 的 GLM-5.3-Flash 额度用尽、GLM-5.4 照常）。
        // 号本身没受限，所以不写进 limited，单独一个字段给页面显示「N 个模型受限」。
        const blockedModelSet = limiterBlockedModelsById.get(account.id);
        const limiterBlockedModels = blockedModelSet ? [...blockedModelSet] : [];
        // 受限原因分源给页面：zero = 余额读数已归零（Router 自己的硬闸，不依赖网关限制器）；
        // range = 余额区间限制处在攒分阶段（未到上限不放量）；
        // dailyLimit = 单号达到今日调用次数上限（Router 自有闸，次日恢复）；
        // threshold 是保留积分写的阈值（低于它会说的「保留线」）；
        // limiter 是网关自己的限制器判定（额度真用光了 / Token 周期超限），文案不能混。
        // 零额度排最前：remaining=0 时其它分支的说明会误导。
        let blockedSource = '';
        if (zeroBlocked) {
            blockedSource = 'zero';
        } else if (rangeBlocked) {
            blockedSource = 'range';
        } else if (dailyBlocked) {
            blockedSource = 'dailyLimit';
        } else if (balanceShort) {
            blockedSource = 'threshold';
        } else if (limiterBlocked) {
            blockedSource = 'limiter';
        }
        const signals = { balance, blockedSource, limiterBlockedModels };
        if (range) {
            signals.balanceRange = range;
        }
        if (daily) {
            signals.dailyLimit = daily;
        }
        if (!blockedSource) {
            return signals;
        }
        let limitedReason = account.limitedReason || '';
        if (!limitedReason) {
            if (blockedSource === 'range') {
                limitedReason = 'balanceRange';
            } else if (blockedSource === 'dailyLimit') {
                limitedReason = 'dailyCallLimit';
            } else {
                limitedReason = 'balance';
            }
        }
        return {
            ...signals,
            limited: true,
            limitedReason
        };
    }

    /**
     * 账号分类：停用 > 要重登 > 已到期 > 受限 > 正常（越靠前越优先展示）。
     */
    function categorize(account, now) {
        if (!account.enabled) {
            return 'disabled';
        }
        if (account.needsRelogin) {
            return 'relogin';
        }
        if (account.expiresAt > 0 && account.expiresAt <= now) {
            return 'expired';
        }
        if (account.limited) {
            return 'limited';
        }
        return 'ok';
    }

    function summarizeAccounts(accounts) {
        const now = Date.now();
        const summary = {
            channels: 0,
            accounts: accounts.length,
            enabled: 0,
            enabledState: 0,
            disabledState: 0,
            ok: 0,
            limited: 0,
            limitNormal: 0,
            relogin: 0,
            expired: 0,
            disabled: 0
        };
        const providers = new Set();
        for (const account of accounts) {
            providers.add(account.provider);
            const category = categorize(account, now);
            if (category !== 'disabled') {
                summary.enabled += 1;
            }
            if (account.enabled) {
                summary.enabledState += 1;
            } else {
                summary.disabledState += 1;
            }
            summary[category] += 1;
        }
        summary.channels = providers.size;
        summary.limitNormal = accounts.length - summary.limited;
        return summary;
    }

    /**
     * 排序规则 → 一句人话（分组带上的标记）。规则来自网关 sorting.rules。
     */
    function sortRuleText(rules) {
        const active = (Array.isArray(rules) ? rules : []).find(rule => rule && rule.on === true);
        if (!active) {
            return '';
        }
        if (active.key === 'credit') {
            return active.dir === 'soon' ? '到期 近→远' : '到期 远→近';
        }
        if (active.key === 'balance') {
            return active.dir === 'high' ? '余额 高→低' : '余额 低→高';
        }
        if (active.key === 'added') {
            return active.dir === 'new' ? '新号 前→后' : '新号 后→前';
        }
        return '';
    }

    /**
     * 第一个带绝对值的窗口读数（minimax-code 这类账号：没有 available，
     * 只有 Credits 窗口，`remaining` 是剩余条数、`unit` 是 credits）。
     * 百分比窗口 / 旁注行 / 没有单位的行都不算绝对值。
     */
    function absoluteWindowReading(windows) {
        for (const row of Array.isArray(windows) ? windows : []) {
            if (!row || row.aside === true) {
                continue;
            }
            const remaining = numericOrNull(row.remaining);
            const unit = String(row.unit || '').trim();
            if (remaining === null || !unit || unit === '%') {
                continue;
            }
            // 形状归一：补齐 total / used / unlimited / source / at 空位（调用方只读 remaining / unit）
            return normalizeBalance({ remaining, unit });
        }
        return null;
    }

    /**
     * 分组余额合计：与网关原生同一口径，每个账号只取一份主读数。
     * 主读数顺序：totalLeft（workbuddy）→ available → 第一个绝对值窗口；
     * 绝对值（单位不是 %）按同类单位分组求和：单位不一时取「覆盖账号数最多」的单位，
     * 其余单位不混加、记进 skippedUnits 给悬停说明；比例型（只有百分比）取组内最紧一条。
     * 绝不把 100% 当成 100 积分相加。
     */
    function aggregateBalance(accounts) {
        const result = {
            mode: null,
            sum: null,
            unit: '',
            counted: 0,
            total: accounts.length,
            unlimited: 0,
            percent: null,
            /** 比例型账号的剩余百分比平均值（各号加起来 ÷ 号数），卡片展示用 */
            percentAvg: null,
            /** 参与平均值计算的账号数 */
            percentCount: 0,
            soonSum: null,
            soonCount: 0,
            todaySum: null,
            todayCount: 0,
            /** 单位不一时没并进合计的其他单位：[{ unit, count }]，悬停说明用 */
            skippedUnits: []
        };
        // 绝对值先按单位分组攒，扫完再挑账号最多的单位；
        // soon/today 到期汇总跟着单位走，选完单位只取选中组的读数
        const byUnit = new Map();
        let percentSum = 0;
        let percentCount = 0;
        let percentMin = null;
        let firstMode = null;
        for (const account of accounts) {
            const usage = account.usage;
            if (!usage || usage.error) {
                continue;
            }
            if (usage.unlimited === true) {
                result.unlimited += 1;
                continue;
            }
            // totalLeft 只在 workbuddy 上有值；其它渠道透传的是 null，按值判断。
            const totalLeft = numericOrNull(usage.totalLeft);
            let value = totalLeft !== null ? totalLeft : numericOrNull(usage.available);
            const ratio = tightestPercent(usage.windows);
            let unit = String(usage.unit || '积分').trim();
            // available 为空时退回第一个绝对值窗口（minimax-code 的 Credits 这类）。
            if (value === null) {
                const windowReading = absoluteWindowReading(usage.windows);
                if (windowReading) {
                    value = windowReading.remaining;
                    unit = windowReading.unit;
                }
            }
            let mode = null;
            if (value !== null || ratio !== null) {
                // 单位是 % 或拿不到绝对值 → 这一号按比例计，不能求和。
                mode = unit === '%' || value === null ? 'ratio' : 'additive';
            }
            if (mode === null) {
                continue;
            }
            if (firstMode === null) {
                // 卡片口径（比例 vs 绝对值）仍由第一个有读数的账号决定，与原行为一致。
                firstMode = mode;
            }
            // 比例型：按账号累计剩余百分比，卡片取平均值（各号加起来 ÷ 号数）；
            // 最紧一条只在该渠道按比例出卡时用。
            if (mode === 'ratio') {
                const accountPercent = ratio !== null
                    ? ratio
                    : Math.max(0, Math.min(100, value));
                percentSum += accountPercent;
                percentCount += 1;
                if (percentMin === null || accountPercent < percentMin) {
                    percentMin = accountPercent;
                }
                continue;
            }
            let bucket = byUnit.get(unit);
            if (!bucket) {
                bucket = { count: 0, sum: 0, soonSum: 0, soonCount: 0, todaySum: 0, todayCount: 0 };
                byUnit.set(unit, bucket);
            }
            bucket.count += 1;
            bucket.sum += value;
            if (usage.soonExpiring && usage.soonExpiring.unit === unit && typeof usage.soonExpiring.sum === 'number') {
                bucket.soonSum += usage.soonExpiring.sum;
                bucket.soonCount += usage.soonExpiring.count;
            }
            if (usage.todayExpiring && usage.todayExpiring.unit === unit && typeof usage.todayExpiring.sum === 'number') {
                bucket.todaySum += usage.todayExpiring.sum;
                bucket.todayCount += usage.todayExpiring.count;
            }
        }
        if (firstMode === 'ratio') {
            // 渠道按比例出卡：绝对值读数不并进合计，百分比口径照常输出；
            // 单位照原行为记「%」，账号页余额格靠它显示单位。
            result.mode = 'ratio';
            result.unit = '%';
            result.percent = percentMin;
            result.percentAvg = percentCount > 0 ? Number((percentSum / percentCount).toFixed(2)) : null;
            result.percentCount = percentCount;
            result.counted = percentCount;
            return result;
        }
        // 选单位：覆盖账号数最多；并列取账号清单里先出现的（Map 保序），
        // 单一单位的渠道与原「先到先用」结果一致。
        let winner = null;
        for (const [unit, bucket] of byUnit) {
            if (!winner || bucket.count > winner.bucket.count) {
                winner = { unit, bucket };
            }
        }
        if (winner) {
            result.mode = 'additive';
            result.unit = winner.unit;
            result.counted = winner.bucket.count;
            result.sum = Number(winner.bucket.sum.toFixed(2));
            result.soonSum = winner.bucket.soonCount > 0 ? Number(winner.bucket.soonSum.toFixed(2)) : null;
            result.soonCount = winner.bucket.soonCount;
            result.todaySum = winner.bucket.todayCount > 0 ? Number(winner.bucket.todaySum.toFixed(2)) : null;
            result.todayCount = winner.bucket.todayCount;
        }
        if (percentCount > 0) {
            result.percentAvg = Number((percentSum / percentCount).toFixed(2));
            result.percentCount = percentCount;
        }
        for (const [unit, bucket] of byUnit) {
            if (winner && unit !== winner.unit) {
                result.skippedUnits.push({ unit, count: bucket.count });
            }
        }
        return result;
    }

    /**
     * 窗口读数里最紧的剩余比例（aside 行是旁注，不算主额度；不限按 100% 计）。
     */
    function tightestPercent(windows) {
        let percent = null;
        for (const row of Array.isArray(windows) ? windows : []) {
            if (!row || row.aside === true) {
                continue;
            }
            const value = row.unlimited === true ? 100 : numericOrNull(row.remainingPercent);
            if (value === null) {
                continue;
            }
            const clamped = Math.max(0, Math.min(100, value));
            if (percent === null || clamped < percent) {
                percent = clamped;
            }
        }
        return percent;
    }

    /**
     * 按渠道分组：渠道 = provider。
     * 渠道先后 = 历史累计调用从多到少（跟日报管家同一口径，架构师 2026-11-30 定）；
     * 没读到调用数的渠道垫底、按网关官方顺序接在后面。顺位 rank 按最终排列重编。
     * 组内账号仍按网关官方顺序排序。
     * 分组带读数：顺位、账号统计、余额合计、即将过期、排序规则。
     */
    function buildChannels(accounts) {
        const now = Date.now();
        const map = new Map();
        for (const account of accounts) {
            if (!map.has(account.provider)) {
                map.set(account.provider, {
                    id: account.provider,
                    label: labelMap.get(account.provider) ?? account.providerLabel ?? account.provider,
                    rank: 0,
                    accounts: [],
                    counts: {
                        total: 0,
                        enabledState: 0,
                        disabledState: 0,
                        ok: 0,
                        limited: 0,
                        relogin: 0,
                        expired: 0,
                        disabled: 0,
                        // 启用号的续期方式（停用号不计，由「停用」chip 表达）
                        autoRefresh: 0,
                        manualRefresh: 0,
                        staticRefresh: 0,
                        unknownRefresh: 0
                    },
                    balance: null,
                    /** 需手动重登的启用号里最早的到期时间（毫秒；没有则为 0） */
                    manualSoonestAt: 0,
                    sortRule: sortRuleText(sortRules[account.provider]),
                    modelCounts: channelModelCounts(account.provider)
                });
            }
            const channel = map.get(account.provider);
            channel.accounts.push({ ...account, rank: channel.accounts.length + 1 });
            const category = categorize(account, now);
            channel.counts.total += 1;
            channel.counts[category] += 1;
            if (account.enabled) {
                channel.counts.enabledState += 1;
                // 续期方式只统计启用号：停用号由「停用」chip 表达，不再参与「自动/手动」判断
                if (account.canRefresh === true) {
                    channel.counts.autoRefresh += 1;
                } else if (account.canRefresh === false) {
                    // 不能自动续期还要看有没有到期时间：
                    // 无到期 = 纯 API key / 长期凭据，永远不用续，不能算「手动续期」
                    if (account.expiresAt > 0) {
                        channel.counts.manualRefresh += 1;
                        if (channel.manualSoonestAt === 0 || account.expiresAt < channel.manualSoonestAt) {
                            channel.manualSoonestAt = account.expiresAt;
                        }
                    } else {
                        channel.counts.staticRefresh += 1;
                    }
                } else {
                    channel.counts.unknownRefresh += 1;
                }
            } else {
                channel.counts.disabledState += 1;
            }
        }
        for (const channel of map.values()) {
            channel.balance = aggregateBalance(channel.accounts);
        }
        const list = [...map.values()];
        list.sort(compareByChannelOrder);
        list.forEach((channel, index) => {
            channel.rank = index + 1;
        });
        return list;
    }

    /**
     * 统一组装：基础账号 + 余额快照 + 连接数 + 模型视图 → 页面状态。
     * 账号 / 余额 / 连接数 / 模型任何一路刷新后都走这里，保证四份读数同源同时刻。
     */
    function rebuild() {
        const accounts = baseAccounts.map(account => {
            const usage = usageById.get(account.id) ?? null;
            return {
                ...account,
                models: computeAccountModels(account.provider, account.modelsKnown, account.permissionModels),
                usage,
                connections: connectionsById.get(account.id) ?? 0,
                // 余额闸与限制器判定都跟快照走（网关账号清单里余额为空的渠道只有快照里有额度）
                ...withQuotaSignals(account, usage)
            };
        });
        state.accounts = accounts;
        state.channels = buildChannels(accounts);
        state.summary = summarizeAccounts(accounts);
        // 渠道清单变了（加 / 删渠道）→ 族表跟着重算：排序表与比较器按族归一
        refreshFamilies();
    }

    /**
     * 与上一次同步对比，生成一句人话变化摘要。
     */
    /**
     * 账号名脱敏（变更记录用）：名字原样保留，只把夹带的 11 位手机号就地遮成 175****2125。
     * 与前端 mask.js 的 maskAccountName 同一口径 —— 变更记录是服务端拼好的整句文案，
     * 前端拿到的是纯文本，脱敏开关管不到它，只能在这里做。
     */
    function maskPhoneInName(value) {
        const text = String(value ?? '');
        if (!text || text.includes('*')) {
            return text;
        }
        return text.replace(/(?<!\d)1\d{10}(?!\d)/g, phone => `${phone.slice(0, 3)}****${phone.slice(7)}`);
    }

    function describeDiff(accounts) {
        const nextIds = new Set(accounts.map(account => account.id));
        const added = accounts.filter(account => !knownIds.has(account.id));
        const removed = [...knownIds].filter(id => !nextIds.has(id));
        const parts = [];
        if (knownIds.size === 0) {
            const providers = new Set(accounts.map(account => account.provider));
            parts.push(`首次同步：${accounts.length} 个账号 / ${providers.size} 个渠道`);
        } else {
            if (added.length > 0) {
                // 预览带账号名，名字里可能夹手机号：这里就遮掉，别等前端（前端只拿到纯文本）
                const preview = added.slice(0, 3).map(account => `${account.provider}/${maskPhoneInName(account.name)}`).join('、');
                parts.push(`新增 ${added.length} 个账号（${preview}${added.length > 3 ? '…' : ''}）`);
            }
            if (removed.length > 0) {
                parts.push(`移除 ${removed.length} 个账号`);
            }
            if (parts.length === 0) {
                parts.push('账号状态发生变化');
            }
        }
        knownIds = nextIds;
        return parts.join('；');
    }

    async function syncAccounts() {
        try {
            client.setKey(readGatewayKey(config));
            const { accounts: rawAccounts, sorting } = await client.accounts();
            const usageMap = balanceReader.snapshot();
            const { providerRank, accountRank } = buildRanks(sorting);
            providerOrderCache = providerRank;
            sortRules = sorting?.rules && typeof sorting.rules === 'object' ? sorting.rules : {};
            const accounts = rawAccounts
                .map(raw => normalizeAccount(raw, usageMap.get(String(raw?.id ?? '')), sorting))
                .sort((left, right) => compareByGatewayOrder(left, right, providerRank, accountRank));
            const fingerprint = JSON.stringify(accounts.map(account => [
                account.id,
                account.provider,
                account.enabled,
                account.needsRelogin,
                account.expiresAt,
                account.limited,
                account.coolingUntil,
                account.gatewayModelLimits,
                account.maxConcurrent,
                account.priority
            ]));
            baseAccounts = accounts;
            // 限制器条件组另存一份（只给只读页用）：账号清单里网关已经把生效组算好了
            // （显式配置 / 旧版 limiters / lowBalance / 渠道缺省推导），原样收下不二次解释。
            // 顺手按当前账号 id 清掉已删除的号，避免快照越攒越大。
            const nextLimiterGroups = new Map();
            for (const raw of rawAccounts) {
                const id = String(raw?.id ?? '');
                if (!id) {
                    continue;
                }
                if (Array.isArray(raw?.limiterGroups)) {
                    nextLimiterGroups.set(id, raw.limiterGroups);
                    continue;
                }
                // 网关这次没下发这个字段（老版本 / 局部响应）时保留上一份：
                // 配置展示宁可沿用旧值，也不要把「读不到」当成「没有限制器」。
                if (limiterGroupsById.has(id)) {
                    nextLimiterGroups.set(id, limiterGroupsById.get(id));
                }
            }
            limiterGroupsById = nextLimiterGroups;
            for (const id of [...limiterStatesById.keys()]) {
                if (!nextLimiterGroups.has(id)) {
                    limiterStatesById.delete(id);
                }
            }
            // 来源清单同样按当前账号 id 清理已删除的号，避免内存快照越攒越大
            for (const id of [...quotaSourcesById.keys()]) {
                if (!nextLimiterGroups.has(id)) {
                    quotaSourcesById.delete(id);
                }
            }
            state.gatewayOk = true;
            state.lastError = null;
            state.lastSyncAt = Date.now();
            lastLoggedError = '';
            rebuild();
            // 渠道族重算：rebuild 后 channels / accounts 都是新清单，判族灌入 channelState
            // （同家上游的插件条目共享调度状态；加 / 删渠道下一轮同步自动跟上）
            // 必须在活跃号续期之前：续期按 snapshot 的族键写，族表先定下来才不会续到旧键
            persistenceHooks?.refreshChannelFamilies?.();
            // 活跃号键续期：账号同步成功是「Redis 活着 + 服务活着」的双信号，
            // 顺手把 act 键的 TTL 顶回满窗，长期不换号的渠道重启也不丢活跃号
            persistenceHooks?.refreshActiveAccounts?.();
            if (fingerprint !== lastFingerprint) {
                pushChange(describeDiff(accounts));
                lastFingerprint = fingerprint;
            }
        } catch (error) {
            state.gatewayOk = false;
            state.lastError = error.message;
            // 同一个错误只记一次日志，避免网关长时间离线时刷屏
            if (error.message !== lastLoggedError) {
                logLine('sync', `账号同步失败：${error.message}`);
                lastLoggedError = error.message;
            }
            return error.message;
        }
    }

    /**
     * 余额快照同步（只读记录，不触发上游查询）。
     * 失败保留上一份读数，页面继续显示上次结果的时间。
     */
    async function syncUsage() {
        try {
            client.setKey(readGatewayKey(config));
            const snapshot = await client.usageSnapshot();
            let results = [];
            let at = 0;
            let limiterStates = null;
            let quotaSources = null;
            if (snapshot && typeof snapshot === 'object') {
                if (Array.isArray(snapshot.results)) {
                    results = snapshot.results;
                }
                if (typeof snapshot.at === 'number') {
                    at = snapshot.at;
                }
                if (snapshot.limiterStates) {
                    limiterStates = snapshot.limiterStates;
                }
                if (snapshot.quotaSources) {
                    quotaSources = snapshot.quotaSources;
                }
            }
            const next = new Map();
            for (const result of results) {
                const id = String(result?.id ?? '');
                if (!id) {
                    continue;
                }
                const view = buildUsageView(result);
                if (view) {
                    next.set(id, view);
                }
            }
            // 限制器判定同源收下：同步失败时不覆盖上一份（保留旧判定比清空更安全，
            // 清空会让网关正在拦的号重新进入选路）。
            // 网关这次没下发 limiterStates（老版本 / 局部响应）时也保留上一份 ——
            // gatewayClient 把「缺失」和「空对象」分开：null = 没给，{} = 明确没人被拦。
            if (limiterStates) {
                const blocked = blockedByLimiter(limiterStates);
                limiterBlockedById = blocked.accounts;
                limiterBlockedModelsById = blocked.models;
                limiterBlockedModelKeysById = blocked.modelKeys;
                // 逐组原始判定另存一份（只给只读页用）：与条件组按位置对应，
                // 页面靠它显示「已触发 / 当前读数」。同样 null = 这轮没给，保留上一份。
                const nextStates = new Map();
                for (const [id, states] of Object.entries(limiterStates)) {
                    if (Array.isArray(states)) {
                        nextStates.set(id, states);
                    }
                }
                limiterStatesById = nextStates;
            }
            // 网关限制器来源清单：null = 这轮没下发保留上一份，对象（含空对象）= 整表替换
            if (quotaSources && typeof quotaSources === 'object') {
                const nextSources = new Map();
                for (const [id, rows] of Object.entries(quotaSources)) {
                    if (Array.isArray(rows)) {
                        nextSources.set(id, rows);
                    }
                }
                quotaSourcesById = nextSources;
            }
            usageById = next;
            state.usageAt = at || Date.now();
            lastUsageLoggedError = '';
            rebuild();
        } catch (error) {
            if (error.message !== lastUsageLoggedError) {
                logLine('usage', `余额快照读取失败：${error.message}`);
                lastUsageLoggedError = error.message;
            }
            return error.message;
        }
    }

    /**
     * 渠道排序刷新（30 分钟一轮）：把消耗账本里的每渠道历史累计调用数编成 sort_no，
     * 全量写进 router_channel_order，所有页面只认这一份顺序。
     *
     * - 账本读不到（MySQL / 网关库异常）：不写表、不动内存里的上一份，顺序不翻牌；
     * - 账本已读到、但某个渠道从没调用过：登记为 0 次，排在有调用的渠道之后，
     *   期间按网关官方顺序接（新渠道不插队）；
     * - 网关 requests 表的计数只当兜底（表里一条顺序都没有时才用），它只含保留期内的流水。
     */
    async function syncChannelOrder() {
        if (!channelRank || typeof readChannelTotals !== 'function') {
            return '渠道排序表未接入，跳过';
        }
        let totals = null;
        let error = '';
        try {
            const brief = await readChannelTotals();
            if (brief && Array.isArray(brief.providers)) {
                totals = brief.providers;
            } else {
                error = brief?.error || '账本没回每渠道累计';
            }
        } catch (failure) {
            error = String(failure?.message ?? failure);
        }
        if (!totals || totals.length === 0) {
            const message = error || '账本每渠道累计为空';
            if (message !== lastCallsLoggedError) {
                lastCallsLoggedError = message;
                logLine('channelRank', `渠道排序暂不刷新（${message}），沿用上一份顺序`);
            }
            return `渠道排序暂不刷新：${message}`;
        }
        // 账本里的渠道 + 账号表 / 模型目录里有、账本里还没有的渠道（0 次，按官方顺序垫底）
        const entries = new Map();
        for (const item of totals) {
            const provider = String(item?.provider ?? '');
            if (!provider) {
                continue;
            }
            entries.set(provider, {
                provider,
                requests: Number(item.requests) || 0,
                tokens: Number(item.tokens) || 0,
                officialRank: providerOrderCache.get(provider) ?? null
            });
        }
        const addKnown = (provider) => {
            const key = String(provider ?? '');
            if (!key || entries.has(key)) {
                return;
            }
            entries.set(key, {
                provider: key,
                requests: 0,
                tokens: 0,
                officialRank: providerOrderCache.get(key) ?? null
            });
        };
        for (const channel of state.channels) {
            addKnown(channel.id);
        }
        for (const item of state.modelCatalog.providers) {
            addKnown(item.id);
        }
        const rows = buildChannelOrderRows([...entries.values()], fam, explicitAliasOf);
        try {
            await channelRank.replace(rows);
        } catch (failure) {
            const message = String(failure?.message ?? failure);
            if (message !== lastCallsLoggedError) {
                lastCallsLoggedError = message;
                logLine('channelRank', `渠道排序写入失败（${message}），沿用上一份顺序`);
            }
            return `渠道排序写入失败：${message}`;
        }
        state.callCountsAt = Date.now();
        lastCallsLoggedError = '';
        rebuild();
        // 模型目录最长 3 小时才刷一次，等不起：目录已建好时就地重排它的渠道列表
        if (state.modelCatalog.providers.length > 0) {
            state.modelCatalog = {
                ...state.modelCatalog,
                providers: sortModelProviders(state.modelCatalog.providers)
            };
        }
        return '';
    }

    /**
     * 连接数同步：网关没有处理中请求时返回空对象，页面据此留空（不显示 0）。
     */
    async function syncConnections() {
        try {
            client.setKey(readGatewayKey(config));
            const counts = await client.connections();
            const next = new Map();
            for (const [id, value] of Object.entries(counts)) {
                const count = numeric(value);
                if (count > 0) {
                    next.set(String(id), count);
                }
            }
            connectionsById = next;
            state.connectionsAt = Date.now();
            lastConnLoggedError = '';
            rebuild();
        } catch (error) {
            if (error.message !== lastConnLoggedError) {
                logLine('conn', `连接数读取失败：${error.message}`);
                lastConnLoggedError = error.message;
            }
            return error.message;
        }
    }

    /**
     * 账号索引同步：提供商图标与账号能力位（图标约 700KB，低频拉取）。
     */
    async function syncIcons() {
        try {
            client.setKey(readGatewayKey(config));
            const { providerIcons, accountFeatures } = await client.accountsIndex();
            rawProviderIcons = providerIcons;
            state.accountFeatures = accountFeatures;
            applyEnrichedIcons();
            lastIconsLoggedError = '';
        } catch (error) {
            if (error.message !== lastIconsLoggedError) {
                logLine('icons', `账号索引（图标 / 能力位）读取失败：${error.message}`);
                lastIconsLoggedError = error.message;
            }
            return error.message;
        }
    }

    /**
     * 渠道排序比较器：只认 router_channel_order 里的 sort_no（账本累计调用从多到少）。
     * 表里没有的渠道（从没调用过 / 表还没建）垫底，按网关官方顺序接在后面 ——
     * 网关 requests 表只含保留期内的流水（2026-12-03 起 3 天），不能再当「累计」用。
     * 渠道对象与模型目录条目都用 .id 存 provider，一套比较器两处通用。
     */
    function compareByChannelOrder(left, right) {
        if (channelRank) {
            // 排序表按族键存（成员调用数合计进族行）：先查族键；过渡期旧表还是真渠道行，
            // 族键查不到再回退真渠道键（主渠道不在旧表时插件条目不至于掉到兜底排序）
            const rankOfEither = (id) => {
                const byFamily = channelRank.rankOf(fam(id));
                if (Number.isFinite(byFamily)) {
                    return byFamily;
                }
                return channelRank.rankOf(String(id ?? ''));
            };
            const leftSort = rankOfEither(left.id);
            const rightSort = rankOfEither(right.id);
            const leftKnown = Number.isFinite(leftSort);
            const rightKnown = Number.isFinite(rightSort);
            if (leftKnown && rightKnown && leftSort !== rightSort) {
                return leftSort - rightSort;
            }
            if (leftKnown !== rightKnown) {
                return leftKnown ? -1 : 1;
            }
        }
        const leftRank = providerOrderCache.get(left.id) ?? Number.MAX_SAFE_INTEGER;
        const rightRank = providerOrderCache.get(right.id) ?? Number.MAX_SAFE_INTEGER;
        if (leftRank !== rightRank) {
            return leftRank - rightRank;
        }
        return left.id.localeCompare(right.id);
    }

    /**
     * 排列模型目录的渠道列表（与渠道页同一口径：渠道排序表的 sort_no）。
     */
    function sortModelProviders(providers) {
        const sorted = [...providers];
        sorted.sort(compareByChannelOrder);
        return sorted;
    }

    /**
     * 归一化计价信息：只取「当前生效价」（网关 UI 成本列同一口径），
     * 未定价时 priced=false、各价一律 null，页面显示「未定价」而不是 0。
     */
    function normalizePricing(raw) {
        const pricing = raw?.pricing ?? null;
        const effective = pricing?.effective ?? null;
        const currency = typeof effective?.currency === 'string' && effective.currency
            ? effective.currency
            : (typeof pricing?.currency === 'string' ? pricing.currency : '');
        return {
            priced: pricing?.priced === true && effective !== null,
            source: typeof pricing?.source === 'string' ? pricing.source : '',
            currency,
            input: numericOrNull(effective?.input),
            output: numericOrNull(effective?.output),
            cacheRead: numericOrNull(effective?.cacheRead),
            cacheWrite: numericOrNull(effective?.cacheWrite),
            cacheWrite1h: numericOrNull(effective?.cacheWrite1h),
            /** 长上下文阶梯定价的档数（0 = 不分档） */
            tiers: Array.isArray(effective?.tiers) ? effective.tiers.length : 0,
            priceRate: numericOrNull(pricing?.priceRate),
            inPeak: pricing?.inPeak === true
        };
    }

    /**
     * 收集「默认绑定」的思考等级：映射条目标记 isDefault 且启用时，reasoning
     * 就是网关 UI 显示的默认档位（转发时真正注入的等级）。
     * providerOverride 为空时用条目自己的 provider；自定义渠道传渠道 id。
     */
    function collectDefaultLevels(mappings, providerOverride, into) {
        for (const mapping of mappings) {
            if (!mapping || mapping.enabled === false || mapping.isDefault !== true) {
                continue;
            }
            let provider = providerOverride ?? '';
            if (!provider) {
                provider = typeof mapping.provider === 'string' ? mapping.provider : '';
            }
            const target = typeof mapping.target === 'string' ? mapping.target : '';
            const reasoning = typeof mapping.reasoning === 'string' ? mapping.reasoning.trim() : '';
            if (!provider || !target || !reasoning) {
                continue;
            }
            into.set(`${provider}\u0000${target.toLowerCase()}`, reasoning);
        }
    }

    /**
     * 归一化模型条目（渠道 × 模型，含启停状态、能力位、思考档位与计价）。
     * defaultLevelMap 为「默认绑定」的思考等级（来自 mappings），键 provider\u0000modelId。
     */
    function normalizeModel(raw, defaultLevelMap) {
        const capabilities = raw?.capabilities ?? {};
        const provider = String(raw?.provider ?? '');
        const id = String(raw?.id ?? '');
        const key = `${provider}\u0000${id.toLowerCase()}`;
        return {
            id,
            name: raw?.name ?? raw?.id ?? '',
            provider,
            enabled: raw?.enabled !== false,
            kind: raw?.kind ?? 'chat',
            maxInputTokens: numeric(capabilities?.maxInputTokens),
            maxOutputTokens: numeric(capabilities?.maxOutputTokens),
            supportsImages: capabilities?.supportsImages === true,
            supportsReasoning: capabilities?.supportsReasoning === true,
            supportsToolCall: capabilities?.supportsToolCall === true,
            // 三态里的「有没有声明」：false 与缺失要分开，页面才能提示去补能力位
            supportsToolCallDeclared: capabilities?.supportsToolCall === true || capabilities?.supportsToolCall === false,
            reasoningLevels: Array.isArray(raw?.reasoningLevels) ? raw.reasoningLevels : [],
            reasoningSource: raw?.reasoningSource ?? '',
            upstreamDefaultLevel: raw?.reasoningDefaultLevel ?? null,
            fixedLevel: raw?.reasoningFixedLevel ?? null,
            boundReasoning: defaultLevelMap.get(key) ?? null,
            pricing: normalizePricing(raw)
        };
    }

    /**
     * 模型状态同步：GET /api/models/manage 的逐条「渠道 × 模型」启停状态。
     * 这是主口径 —— /v1/models 是按 id 去重的聚合（缺 provider 维度），不能当目录。
     */
    async function syncModels() {
        try {
            client.setKey(readGatewayKey(config));
            const { models, mappings, pricingSettings, reasoningLevels } = await client.modelManage();
            // 自定义渠道的模型不在 /api/models/manage 里，单独从 /api/custom-providers 取，
            // 并排到目录末尾（网关原生页把它们归在「自定义提供商」一组）
            let customProviders = [];
            let customComplete = false;
            try {
                customProviders = await client.customProviders();
                customComplete = true;
                customProviderFailStreak = 0;
                lastCustomProviders = customProviders;
            } catch (error) {
                // 自定义渠道读失败：复用上一份成功清单，别把整条渠道当「已从目录消失」——
                // 那会让别名清理删掉它的归类映射、死成员扫描把它的池成员摘掉（都写库，不可逆）。
                customProviders = lastCustomProviders;
                customProviderFailStreak += 1;
                logLine('models', `自定义渠道清单读取失败（本轮沿用上次 ${customProviders.length} 家，连续 ${customProviderFailStreak} 次）：${error.message}`);
            }
            // 默认绑定思考等级：mappings 里 isDefault 且启用的那条，reasoning 就是
            // 网关 UI 显示的「默认档位」（转发时真正注入的等级）。
            const defaultLevelMap = new Map();
            collectDefaultLevels(mappings, '', defaultLevelMap);
            // 自定义渠道的映射随 /api/custom-providers 一起下发（结构同网关映射表），
            // 并进同一张默认档位表，以后在网关给自定义渠道配默认映射也能读到。
            for (const provider of customProviders) {
                if (!provider?.id) {
                    continue;
                }
                collectDefaultLevels(
                    Array.isArray(provider.mappings) ? provider.mappings : [],
                    provider.id,
                    defaultLevelMap
                );
            }
            // 自定义渠道的模型条目字段名与 /api/models/manage 不同：能力在
            // effectiveCapabilities、默认思考档位在 reasoning；必须整条透传进归一化，
            // 只留 id 与启停会让能力=0、价格未定价、思考档位全空。
            const customModels = [];
            for (const provider of customProviders) {
                for (const model of Array.isArray(provider?.models) ? provider.models : []) {
                    if (!model?.id || !provider?.id) {
                        continue;
                    }
                    customModels.push(normalizeModel({
                        id: model.id,
                        name: model.name ?? model.id,
                        provider: provider.id,
                        enabled: model.enabled !== false,
                        kind: 'chat',
                        capabilities: model.effectiveCapabilities ?? model.capabilities ?? {},
                        pricing: model.pricing ?? null,
                        reasoningLevels: Array.isArray(model.reasoningLevels) ? model.reasoningLevels : [],
                        reasoningSource: typeof model.reasoningSource === 'string' ? model.reasoningSource : '',
                        reasoningDefaultLevel: typeof model.reasoning === 'string' ? model.reasoning : null,
                        reasoningFixedLevel: typeof model.reasoningFixedLevel === 'string' ? model.reasoningFixedLevel : null
                    }, defaultLevelMap));
                }
            }
            const normalized = [...models.map(model => normalizeModel(model, defaultLevelMap)), ...customModels];
            const enabledSet = new Map();
            const byProvider = new Map();
            for (const model of normalized) {
                if (!byProvider.has(model.provider)) {
                    byProvider.set(model.provider, []);
                }
                byProvider.get(model.provider).push(model);
                // 每个渠道都要建集合（哪怕是空的）：
                // 只在「有启用模型」时建，渠道被整体停用后查不到集合会被当成「没这渠道」→
                // isModelEnabled 判成 true，停用渠道照常被选路。
                if (!enabledSet.has(model.provider)) {
                    enabledSet.set(model.provider, new Set());
                }
                if (model.enabled) {
                    enabledSet.get(model.provider).add(model.id.toLowerCase());
                }
            }
            enabledModelSet = enabledSet;
            modelCatalogLoaded = true;

            const rawProviders = [...byProvider.entries()].map(([providerId, list]) => {
                const enabled = list.filter(model => model.enabled).length;
                return {
                    id: providerId,
                    label: labelMap.get(providerId) ?? providerId,
                    /** 自定义渠道：页面上归到「自定义提供商」，与网关原生页一致 */
                    custom: providerId.startsWith('custom-'),
                    counts: { total: list.length, enabled, disabled: list.length - enabled },
                    models: list
                };
            });
            const providers = sortModelProviders(rawProviders);
            const total = normalized.length;
            const enabledTotal = normalized.filter(model => model.enabled).length;
            // 计价展示口径：网关默认币种 + 汇率（USD 计价模型按它折算展示）
            const displayCurrency = typeof pricingSettings?.currency === 'string' && pricingSettings.currency
                ? pricingSettings.currency
                : 'cny';
            state.modelCatalog = {
                providers,
                counts: { total, enabled: enabledTotal, disabled: total - enabledTotal },
                pricing: { currency: displayCurrency, fxRate: numericOrNull(pricingSettings?.fx?.rate) },
                /** 网关全局推理等级表（低 → 高）：页面只读，用来给各模型的档位排先后 */
                reasoningLevels: (Array.isArray(reasoningLevels) ? reasoningLevels : [])
                    .filter(level => typeof level === 'string' && level),
                lastSyncAt: Date.now()
            };
            // 目录完整性标记：
            // - 本轮读到 → 完整；
            // - 读取失败但沿用上次清单 → 不完整（保守：删除动作一律跳过本轮）；
            // - 连续失败 ≥3 次且从来没有成功读到过 → 视为该网关没有此接口，退化为只有主清单。
            // 为 false 时下游只读不删（别名清理 / 死成员摘除都看它）。
            const neverSawCustom = lastCustomProviders.length === 0 && customProviderFailStreak >= 3;
            modelCatalogComplete = customComplete || neverSawCustom;
            const fingerprint = JSON.stringify(providers.map(provider => [
                provider.id,
                provider.counts.total,
                provider.counts.enabled
            ]));
            if (fingerprint !== lastModelFingerprint) {
                pushChange(`模型目录同步：${total} 个模型（启用 ${enabledTotal} / 停用 ${total - enabledTotal}）`);
                lastModelFingerprint = fingerprint;
            }
            // 账号模型视图依赖启用集，模型刷新后立即重算
            rebuild();
        } catch (error) {
            logLine('models', `模型目录同步失败：${error.message}`);
            return error.message;
        }
    }

    async function syncPlugins() {
        try {
            client.setKey(readGatewayKey(config));
            const data = await client.plugins();
            // 插件申报的缺省限制器（accountFeatures[provider].default_limiters）：
            // 补回网关缺省余额规则时按它判断「这一家的缺省本来有没有余额跳过」。
            // 接口没这个字段时沿用上一份，不把「读不到」当成「没申报」。
            const features = data.accountFeatures && typeof data.accountFeatures === 'object' && !Array.isArray(data.accountFeatures)
                ? data.accountFeatures
                : null;
            if (features) {
                const nextDefaults = new Map();
                for (const [id, feature] of Object.entries(features)) {
                    const declared = feature && typeof feature === 'object' && 'default_limiters' in feature
                        ? (feature.default_limiters ?? null)
                        : null;
                    nextDefaults.set(String(id), declared);
                }
                defaultLimitersByProvider = nextDefaults;
                pluginFeaturesLoaded = true;
            }
            const nextMap = new Map();
            for (const doc of Array.isArray(data.providerDocs) ? data.providerDocs : []) {
                for (const provider of Array.isArray(doc.providers) ? doc.providers : []) {
                    if (provider?.id) {
                        nextMap.set(provider.id, provider.label ?? provider.name ?? provider.id);
                    }
                }
            }
            // 后挂的插件条目（raccoon-plugin / zcode-plugin / trae-cn 等）不在 providerDocs 里，
            // 备注名在 startup.providers（按 provider id 索引的完整渠道表）：补进同一张标签表，
            // 否则页面只能回落裸 id（架构师 2026-12-06 指出）。providerDocs 已有的不覆盖。
            const startupProviders = data.startup && typeof data.startup.providers === 'object' && data.startup.providers
                ? data.startup.providers
                : {};
            for (const [id, provider] of Object.entries(startupProviders)) {
                if (!id || nextMap.has(id)) {
                    continue;
                }
                const label = provider?.label ?? provider?.name;
                if (typeof label === 'string' && label.trim() !== '') {
                    nextMap.set(id, label);
                }
            }
            // 插件包装进来的渠道（data.scripts.packages[].providers[]）备注名统一带「· Magpie」后缀：
            // 架构师要求补齐 —— 没带后缀的补上（trae-cn → Trae CN · Magpie），已带的不重复加；
            // 内置渠道（providerDocs 声明的）不动。包没启用时也照样补后缀（名字只是来源标注）。
            // 底名优先用**插件包自己声明的 label**（startup 里的插件条目常只是裸 id）。
            for (const pkg of Array.isArray(data.scripts?.packages) ? data.scripts.packages : []) {
                for (const provider of Array.isArray(pkg?.providers) ? pkg.providers : []) {
                    const id = String(provider?.id ?? '');
                    if (!id) {
                        continue;
                    }
                    const fromPkg = String(provider?.label ?? provider?.name ?? '').trim();
                    const base = (fromPkg || String(nextMap.get(id) ?? id)).trim();
                    nextMap.set(id, base.endsWith('· Magpie') ? base : `${base} · Magpie`);
                }
            }
            // 自定义渠道不在插件目录里，单独拉一份名字补进同一张标签表
            try {
                const customProviders = await client.customProviders();
                const nextPreset = new Map();
                for (const provider of customProviders) {
                    if (!provider?.id) {
                        continue;
                    }
                    if (provider.name) {
                        nextMap.set(provider.id, String(provider.name));
                    }
                    if (typeof provider.presetKey === 'string' && provider.presetKey) {
                        nextPreset.set(provider.id, provider.presetKey);
                    }
                }
                presetMap = nextPreset;
            } catch {
                // 自定义渠道读失败不影响插件目录：沿用上一次的标签
            }
            labelMap = nextMap;
            if (state.modelCatalog.providers.length > 0) {
                state.modelCatalog = {
                    ...state.modelCatalog,
                    providers: state.modelCatalog.providers.map(provider => ({
                        ...provider,
                        label: nextMap.get(provider.id) ?? provider.id
                    }))
                };
            }
            rebuild();
        } catch (error) {
            logLine('plugins', `渠道目录同步失败：${error.message}`);
            return error.message;
        }
    }

    /**
     * 路由组同步：读 8 个池组名单，跑单号组对账计划（本函数只读，不写网关）。
     * 账号表还没拉到时不做存在性过滤，保证计划仍能列出池成员展开的目标组数。
     */
    async function syncRoutingGroups() {
        try {
            client.setKey(readGatewayKey(config));
            const gateway = await client.routingGroups();
            // 单号组就绪快照：现有 a2a-acct-* 组 id 集合，调度器第 9 道门用
            // 网关 /api/routing/groups 的条目是 {group:{id,...},revision}，组 id 在 group.id 里；
            // 只读 entry.id 会全是 undefined，第 9 道门把所有号挡光（2026-11-30 实踩，接口实测只有 group/revision 两个键）
            const nextAcctGroupIds = new Set();
            for (const entry of (gateway.groups ?? [])) {
                if (isAcctGroup(entry)) {
                    const id = String(entry?.group?.id ?? entry?.id ?? '');
                    if (id) {
                        nextAcctGroupIds.add(id);
                    }
                }
            }
            acctGroupIds = nextAcctGroupIds;
            const capabilityMap = buildCapabilityMap(state.modelCatalog);
            const tiers = Array.isArray(config.routing?.tiers) && config.routing.tiers.length > 0
                ? config.routing.tiers
                : undefined;
            const pools = gateway.groups
                .filter(isPoolGroup)
                .map(normalizePool)
                .filter(pool => pool.id && pool.model)
                .map(pool => rankPoolMembers(pool, capabilityMap, tiers, config.routing?.modelTiers ?? {}));
            const plan = planGroupReconcile({
                pools,
                knownAccounts: baseAccounts.length > 0 ? baseAccounts : null,
                gateway
            });
            poolList = pools;
            groupPlan = plan;
            // 池成员账号挂少告警：拿完整 members 与账号表的唯一时机就在这里，算好缓存进 state
            state.poolAccountWarnings = scanPoolAccountWarnings(pools);
            // 死成员扫描：目录里「查无此模型」或「查到了但已停用」都算缺席；连续 threshold 次 → 异步自动摘除
            //（本函数保持只读纪律，写网关的摘除动作丢给异步任务；remove 自带清掉该模型的单号组）。
            // 两种死法都要摘：查无 = 渠道改名 / 下架；已停用 = 网关侧模型开关被关掉，调度同样选不中它，
            // 留着只是白占一个号与一条单号通道（2026-12-03 架构师确认：已停用也走自动摘除）。
            // 计数跟着目录走而不是跟着池组同步走：目录 3 小时才变一次，池组同步 30 秒一次，
            // 同一份目录数多次会把宽限期缩成 1 分钟，防抖就没了。
            const deadThreshold = Math.max(1, Math.floor(Number(config.routing?.poolDeadMemberThreshold ?? 2)) || 2);
            const catalogAt = Number(state.modelCatalog?.lastSyncAt ?? 0);
            const catalogIsNew = catalogAt > (state.deadMemberCountedAt ?? 0);
            const deadCounts = state.deadMemberCounts ?? {};
            const deadNow = [];
            // 目录不完整（自定义渠道没读到且无上一份可复用）时整轮不计数：
            // 缺渠道会让它的成员看起来「已从目录消失」，累计两轮就会误摘池成员。
            if (catalogIsNew && modelCatalogComplete) {
                for (const pool of pools) {
                    for (const member of pool.members ?? []) {
                        const key = `${pool.id}|${member.provider}|${member.model}`;
                        const memberState = memberCatalogState(member.provider, member.model, state.modelCatalog?.providers);
                        if (isDeadCatalogState(memberState)) {
                            deadCounts[key] = (deadCounts[key] ?? 0) + 1;
                            if (deadCounts[key] >= deadThreshold && !deadSweepBusy) {
                                deadNow.push({ poolId: pool.id, provider: member.provider, model: member.model, reason: memberState });
                            }
                        } else {
                            delete deadCounts[key];
                        }
                    }
                }
                state.deadMemberCountedAt = catalogAt;
            }
            // 已经不在池里的 key 一并清掉（成员被人工移出 / 池结构变了）
            for (const key of Object.keys(deadCounts)) {
                const sep1 = key.indexOf('|');
                const sep2 = key.indexOf('|', sep1 + 1);
                const poolId = key.slice(0, sep1);
                const provider = key.slice(sep1 + 1, sep2);
                const model = key.slice(sep2 + 1);
                const stillThere = pools.some(pool => pool.id === poolId
                    && (pool.members ?? []).some(member => member.provider === provider && member.model === model));
                if (!stillThere) {
                    delete deadCounts[key];
                }
            }
            state.deadMemberCounts = deadCounts;
            state.poolDeadMembers = pools.flatMap(pool => (pool.members ?? [])
                .filter(member => (deadCounts[`${pool.id}|${member.provider}|${member.model}`] ?? 0) > 0)
                .map(member => ({
                    poolId: pool.id,
                    provider: member.provider,
                    model: member.model,
                    count: deadCounts[`${pool.id}|${member.provider}|${member.model}`],
                    threshold: deadThreshold,
                    // 死因：missing = 目录查无此模型；disabled = 目录里有但已停用
                    reason: memberCatalogState(member.provider, member.model, state.modelCatalog?.providers)
                })));
            if (deadNow.length > 0) {
                deadSweepBusy = true;
                void (async () => {
                    // 串行摘：并发写同一个池组会撞 revision，updatePoolModel 自带冲突重试但没必要赌
                    for (const item of deadNow) {
                        try {
                            await updatePoolModel({ ...item, action: 'remove' });
                            pushChange(`死成员自动摘除：${item.provider}/${item.model}（连续 ${deadThreshold} 次${item.reason === 'disabled' ? '已停用' : '不在模型清单'}，通道已清）`);
                        } catch (error) {
                            logLine('groups', `死成员自动摘除失败 ${item.provider}/${item.model}：${error.message}，下轮重试`);
                        }
                    }
                    deadSweepBusy = false;
                })();
            }
            // 账号缺口自动补挂：把成员账号清单里缺的合格号补挂进去（架构师拍板的红线放宽项：只改成员的
            // 账号清单，池组 strategy / sticky 等其他字段一律不动）。缺口按账号 id 判差集、连续两轮相同
            // 才动手——账号状态横跳（修好又掉）时不跟抖；补齐后缺口消失，天然收敛不再写。写网关走异步
            // 任务，本函数只读。
            const rebindQualified = qualifiedAccountIdsByProvider();
            const rebindCounts = state.rebindCounts ?? {};
            const rebindNow = [];
            for (const pool of pools) {
                for (const member of pool.members ?? []) {
                    const provider = String(member.provider ?? '');
                    const qualified = rebindQualified.get(provider) ?? new Set();
                    const missing = missingPoolAccounts(qualified, member.accounts);
                    const key = `${pool.id}|${provider}|${member.model}`;
                    if (missing.length > 0) {
                        rebindCounts[key] = (rebindCounts[key] ?? 0) + 1;
                        if (rebindCounts[key] >= 2 && !rebindBusy) {
                            rebindNow.push({ poolId: pool.id, provider, model: member.model });
                        }
                    } else {
                        delete rebindCounts[key];
                    }
                }
            }
            state.rebindCounts = rebindCounts;
            if (rebindNow.length > 0) {
                rebindBusy = true;
                void (async () => {
                    let hadFailure = false;
                    for (const item of rebindNow) {
                        try {
                            const result = await rebindPoolMemberAccounts(item);
                            if (result.changed) {
                                pushChange(`账号缺口自动补挂：${item.provider}/${item.model}（补 ${result.added} 个合格账号，新建单号组 ${result.groupsCreated} 个）`);
                            }
                        } catch (error) {
                            hadFailure = true;
                            state.rebindFailures = [{ ...item, error: error.message, at: Date.now() }];
                            logLine('groups', `自动补挂失败 ${item.provider}/${item.model}：${error.message}，下轮重试`);
                        }
                    }
                    if (!hadFailure) {
                        state.rebindFailures = [];
                    }
                    rebindBusy = false;
                })();
            }
            state.pools = pools.map(pool => ({
                id: pool.id,
                name: pool.name,
                model: pool.model,
                strategy: pool.strategy,
                sticky: pool.sticky,
                revision: pool.revision,
                memberCount: pool.memberCount,
                accountCount: pool.accountCount
            }));
            state.groupsAt = Date.now();
            state.groupsError = '';
            state.groupPlan = {
                at: plan.at,
                dryRun: true,
                desired: plan.desired,
                existingAcct: plan.existingAcct,
                unchanged: plan.unchanged.length,
                toCreate: plan.toCreate.length,
                toUpdate: plan.toUpdate.length,
                extras: plan.extras.length,
                skipped: plan.skipped.length,
                conflicts: plan.conflicts.length
            };
            const summary = `单号组对账：目标 ${plan.desired} / 现有 ${plan.existingAcct} / 待建 ${plan.toCreate.length} / 待改 ${plan.toUpdate.length} / 多出 ${plan.extras.length}`;
            if (summary !== lastGroupSummary) {
                logLine('groups', summary);
                lastGroupSummary = summary;
            }
            lastGroupLoggedError = '';
        } catch (error) {
            state.groupsError = error.message;
            if (error.message !== lastGroupLoggedError) {
                logLine('groups', `路由组同步失败：${error.message}`);
                lastGroupLoggedError = error.message;
            }
            return error.message;
        }
    }

    /**
     * 完整对账计划：池组名单 + 目标组明细 + 待建 / 待改 / 多出。
     * 只读结果；写网关走 applyGroups（建 / 改）与 cleanupExtraGroups（清多余）。
     */
    function getGroupPlan() {
        return {
            at: groupPlan.at,
            dryRun: true,
            pools: poolList,
            tiers: Array.isArray(config.routing?.tiers) ? config.routing.tiers : USAGE_TIERS,
            desired: groupPlan.desired,
            existingAcct: groupPlan.existingAcct,
            unchanged: groupPlan.unchanged,
            groups: groupPlan.groups ?? [],
            toCreate: groupPlan.toCreate,
            toUpdate: groupPlan.toUpdate,
            extras: groupPlan.extras,
            skipped: groupPlan.skipped,
            conflicts: groupPlan.conflicts
        };
    }

    /**
     * 对外模型清单同步：网关 /v1/models 的池组条目（acct-* 过滤掉），
     * router 的 /v1/models 原样下发，客户端只认池 id。
     */
    async function syncPublicModels() {
        try {
            client.setKey(readGatewayKey(config));
            const list = await client.publicModels();
            // 只下发池组条目：客户端只认池 id；池组还没同步到就先按非 acct-* 兜底
            const poolModels = new Set(poolList.map(pool => pool.model));
            const fallback = list.filter(entry => !String(entry?.id ?? '').startsWith('acct-'));
            state.publicModels = poolList.length > 0
                ? list.filter(entry => poolModels.has(String(entry?.id ?? '')))
                : fallback;
            state.publicModelsAt = Date.now();
            lastPublicLoggedError = '';
        } catch (error) {
            if (error.message !== lastPublicLoggedError) {
                logLine('models', `对外模型清单读取失败：${error.message}`);
                lastPublicLoggedError = error.message;
            }
            return error.message;
        }
    }

    /**
     * 模型是否在渠道启用集里（模型目录还没同步时放行，不做误杀）。
     */
    function isModelEnabled(provider, modelId) {
        if (!modelCatalogLoaded) {
            return true;
        }
        const enabled = enabledModelSet.get(provider);
        if (!enabled) {
            // 目录里根本没有这个渠道（自定义渠道读取失败被沿用旧清单等场景）→
            // 数据不足别拦，照常放行由选路其余门槛兜底。
            return true;
        }
        // 空集合 = 目录明确说这渠道一个启用模型都没有（整体停用）→ 一律拒绝。
        return enabled.has(String(modelId).toLowerCase());
    }

    /**
     * 取「渠道 × 模型」的计价（模型目录同步过来的那份，每百万 token 单价）。
     * 目录没同步、模型不在目录里、或渠道不存在都返回 null（页面显示「未定价」）。
     */
    function entryPricing(provider, modelId) {
        const providers = state.modelCatalog?.providers;
        if (!Array.isArray(providers)) {
            return null;
        }
        const providerId = String(provider ?? '').toLowerCase();
        const modelKey = String(modelId ?? '').toLowerCase();
        for (const item of providers) {
            if (String(item?.id ?? '').toLowerCase() !== providerId) {
                continue;
            }
            for (const model of item.models ?? []) {
                if (String(model?.id ?? '').toLowerCase() === modelKey) {
                    return model.pricing ?? null;
                }
            }
            return null;
        }
        return null;
    }

    /** 目录的计价口径（默认币种 + 汇率），成本换算用。 */
    function catalogPricing() {
        return state.modelCatalog?.pricing ?? { currency: 'cny', fxRate: null };
    }

    /**
     * 能力位未声明的模型清单：网关遇到「没声明 supportsToolCall」的模型时，
     * 带工具的请求会被直接跳过（与「明确不支持」同样处理，只是文案不同）。
     * 这里把还没声明的列出来，页面提示去模型管理里补。
     */
    function capabilityWarnings(limit = 200) {
        const providers = state.modelCatalog?.providers;
        if (!Array.isArray(providers)) {
            return [];
        }
        const list = [];
        for (const item of providers) {
            for (const model of item.models ?? []) {
                if (model.enabled === false) {
                    continue;
                }
                if (model.supportsToolCallDeclared === true) {
                    continue;
                }
                list.push({
                    provider: String(item.id ?? ''),
                    providerLabel: String(item.label ?? item.id ?? ''),
                    model: String(model.id ?? ''),
                    name: String(model.name ?? model.id ?? '')
                });
                if (list.length >= limit) {
                    return list;
                }
            }
        }
        return list;
    }

    /**
     * 渠道 → 持久合格账号 id 集（启用 / 有凭证 / 不要重登 / 没过期）；账号缺口与补挂共用同一口径。
     */
    function qualifiedAccountIdsByProvider() {
        const map = new Map();
        for (const account of state.accounts ?? []) {
            const routable = account.enabled !== false
                && account.hasCredentials !== false
                && account.needsRelogin !== true
                && !(account.expiresAt > 0 && account.expiresAt <= Date.now());
            if (!routable) {
                continue;
            }
            const id = String(account.id ?? '');
            if (!id) {
                continue;
            }
            const key = String(account.provider ?? '');
            if (!map.has(key)) {
                map.set(key, new Set());
            }
            map.get(key).add(id);
        }
        return map;
    }

    /**
     * 池成员账号缺口扫描：按账号 id 做差集 —— 渠道里合格（启用 / 有凭证 / 不要重登 /
     * 没过期）但不在该成员账号清单里的号就算缺口，总览据此提示 / 告警。
     * 不能只比数量：成员清单里可能挂着已停用的老号，数量不小于合格数时按数量比会漏掉
     * 「新加 / 修好的合格号没挂进去」（临时限流的号也算合格号，不会误报）。在池组同步时机
     * 调用（手上正拿着完整 members 与账号表），结果缓存进 state。
     */
    function scanPoolAccountWarnings(pools) {
        const qualifiedByProvider = qualifiedAccountIdsByProvider();
        const warnings = [];
        for (const pool of pools ?? []) {
            for (const member of pool.members ?? []) {
                const provider = String(member.provider ?? '');
                const qualified = qualifiedByProvider.get(provider) ?? new Set();
                const missing = missingPoolAccounts(qualified, member.accounts);
                if (missing.length > 0) {
                    warnings.push({
                        provider,
                        model: String(member.model ?? ''),
                        member: Array.isArray(member.accounts) ? member.accounts.length : 0,
                        avail: qualified.size,
                        missing
                    });
                }
                if (warnings.length >= 200) {
                    return warnings;
                }
            }
        }
        return warnings;
    }

    /** 死成员摘除的重入锁：摘除动作内部会重入池组同步，防止连锁触发再摘别的成员。 */
    let deadSweepBusy = false;

    /** 账号缺口补挂的重入锁：补挂内部重入池组同步，防止连锁触发。 */
    let rebindBusy = false;

    /**
     * 账号是否可参与取用：只有「正常」档（未停用 / 未要重登 / 未过期 / 未受限）。
     */
    function isAccountRoutable(account) {
        return account ? categorize(account, Date.now()) === 'ok' : false;
    }

    /**
     * 这个「账号 × 模型」组合此刻是否被网关限制器拦下（带模型限定的条件组命中）。
     *
     * 与 channelState 的「号 × 模型」排除（403 权限受限学来的、带 TTL、写穿 Redis）分开：
     * 这条是余额快照派生信号 —— 额度回升后网关不再判命中，下一轮同步自然放行，
     * 所以不设 TTL、不写 Redis、不进锁表，避免额度恢复了排除还挂着。
     *
     * 比较按小写键：快照写 `glm-5.3-flash`、模型目录写 `GLM-5.3-Flash`，
     * 网关自己匹配限制器也不分大小写（否则它不会拦下大写 id 的请求），这里跟它同口径。
     */
    function isAccountModelBlocked(accountId, model) {
        const blocked = limiterBlockedModelKeysById.get(String(accountId ?? ''));
        return blocked ? blocked.has(limiterModelKey(model)) : false;
    }

    /**
     * 限制器配置只读视图的数据源：两份快照（条件组 / 逐组判定）原样交出去，
     * 由 limiterView 的纯函数做归一与分组。
     *
     * 刻意不做合并：两份快照周期不同（账号 15 秒 / 余额 60 秒），
     * 组数对不上时该由展示层决定「只显示配置」，而不是在这里补一份假的读数。
     *
     * @returns {object} { accounts, channels, groupsById, statesById, accountsAt, usageAt }
     */
    function limiterSnapshot() {
        return {
            accounts: state.accounts,
            channels: state.channels,
            groupsById: limiterGroupsById,
            statesById: limiterStatesById,
            accountsAt: state.lastSyncAt,
            usageAt: state.usageAt
        };
    }

    /**
     * 网关限制器来源清单（只读内存快照，不做 IO）。
     * 返回该号在网关 `/api/accounts/usage/snapshot` 的 `quotaSources` 里的来源数组（含 `account` 总积分）；
     * 快照还没同步到时返回空数组。
     *
     * @param {string} accountId 网关账号 id
     * @returns {Array} 来源数组（只读，调用方不得修改元素）
     */
    function quotaSourcesOf(accountId) {
        const rows = quotaSourcesById.get(String(accountId ?? ''));
        if (Array.isArray(rows)) {
            return rows;
        }
        return [];
    }

    /**
     * 网关账号当前生效的 `limiterGroups`（只读内存快照，不做 IO）。
     * 账号还没同步到或字段未下发时返回 null（与「明确空数组」区分开）。
     *
     * @param {string} accountId 网关账号 id
     * @returns {Array|null}
     */
    function limiterGroupsOf(accountId) {
        const id = String(accountId ?? '');
        if (!limiterGroupsById.has(id)) {
            return null;
        }
        const rows = limiterGroupsById.get(id);
        if (Array.isArray(rows)) {
            return rows;
        }
        return null;
    }

    /**
     * 某渠道的网关缺省限制器声明（补回网关缺省余额规则时用）。
     *
     * known：插件能力声明成功读到过；读到过才允许按「未申报」推断缺省。
     * declared：插件申报的缺省规则（null = 没申报 → 网关走内置缺省；数组 = 申报的规则列表）。
     * 不在声明表里的渠道（自定义渠道等）按「没申报」处理。
     */
    function providerDefaultLimiters(provider) {
        const id = String(provider ?? '');
        return {
            known: pluginFeaturesLoaded,
            declared: defaultLimitersByProvider.has(id) ? defaultLimitersByProvider.get(id) : null
        };
    }

    /**
     * 第 9 道门：这个「渠道 × 模型 × 账号」的单号组在网关侧就绪吗？
     * 就绪 = 组 id 在最近一次网关同步快照里。fail-open：从未同步成功或快照超过
     * GROUP_SNAPSHOT_STALE_SEC 一律放行，别让一次同步故障把选路卡死；组真缺失时 proxy 转发仍有短冷却兜底。
     */
    function hasAcctGroup(provider, model, accountId) {
        if (!state.groupsAt || Date.now() - state.groupsAt > GROUP_SNAPSHOT_STALE_SEC * 1000) {
            return true;
        }
        const id = acctGroupIdOf(provider, model, accountId);
        if (!id) {
            return false;
        }
        return acctGroupIds.has(id);
    }

    /** 完整池组名单（含成员 / 能力 / 档位），调度器每请求取用。 */
    function getPools() {
        return poolList;
    }

    /**
     * 真写：把 dry-run 计划落到网关（建 / 改单号组），写完立刻重拉对账。
     */
    async function applyGroups() {
        client.setKey(readGatewayKey(config));
        const plan = getGroupPlan();
        const result = await applyGroupPlan({ plan, client, delayMs: config.routing?.groupApplyDelayMs ?? 60 });
        logLine('groups', `单号组真写：新建 ${result.created} / 修改 ${result.updated} / 失败 ${result.failed.length}`);
        await syncRoutingGroups();
        return result;
    }

    /**
     * 清理多余单号组（extras）：网关里已不在对账目标里的 a2a-acct-* 组。
     * 防误删四道：① 动手前强制回网关重拉池组并重算计划（不拿旧快照），拉失败直接拒绝；
     * ② 目标组数为 0 时拒绝（池组 / 账号都没读到，说明快照不可信，不能把现有组全当多余）；
     * ③ 只删带 a2a-acct- 前缀且不在新计划 desired 里的组；④ 逐组用当次读到的 revision 写 group:null。
     * 删除动作全部落在本次重拉出来的清单上；跳过的（revision 拿不到 / 网关拒绝）逐条回报。
     */
    async function cleanupExtraGroups() {
        client.setKey(readGatewayKey(config));
        // 先强制重拉：同步周期 30 秒，页面看到的 extras 可能已经过期
        const syncError = await syncRoutingGroups();
        if (syncError) {
            throw new Error(`重拉网关组失败，已中止清理：${syncError}`);
        }
        const plan = getGroupPlan();
        // 目标为空但现有单号组一堆时，多半是池组快照没读全，宁可不动
        if (plan.desired === 0) {
            throw new Error('对账目标为空（没读到池组或账号），已中止清理，请先点「同步」核对');
        }
        const extras = Array.isArray(plan.extras) ? plan.extras : [];
        const removed = [];
        const failed = [];
        for (const extra of extras) {
            const id = String(extra?.id ?? '');
            const revision = String(extra?.revision ?? '');
            // 前缀 + revision 双保险：非单号组或拿不到版本的条目一律跳过不动
            if (!id.startsWith(ACCT_GROUP_PREFIX) || !revision) {
                failed.push({ id, error: '跳过：缺 revision 或不是单号组' });
                continue;
            }
            try {
                await client.putGroup({ id, group: null, revision });
                removed.push(id);
            } catch (error) {
                failed.push({ id, error: error.message });
            }
            if (config.routing?.groupApplyDelayMs > 0) {
                await new Promise(resolve => setTimeout(resolve, config.routing.groupApplyDelayMs));
            }
        }
        logLine('groups', `清理多余单号组：删 ${removed.length} / 失败 ${failed.length}`);
        if (removed.length > 0) {
            await syncRoutingGroups();
        }
        return { removed, failed, total: extras.length };
    }

    /**
     * 池成员是否就是这个「渠道 × 模型」：大小写不敏感。
     * 网关目录 / 池组出现过大小写变体（快照写 glm-5.3-flash、目录写 GLM-5.3-Flash），
     * 严格等号会把已存在的成员判成不存在 —— 加模型会重复加（slug 后成员 id 还相同），
     * 移出会删不掉。
     */
    function isSamePoolMember(member, provider, model) {
        return String(member?.provider ?? '').toLowerCase() === String(provider ?? '').toLowerCase()
            && String(member?.model ?? '').toLowerCase() === String(model ?? '').toLowerCase();
    }

    /**
     * 池组成员管理（加 / 移出模型）：写网关池组的成员名单，别的字段一律不动。
     * 加：号默认挂这家全部可用号；写完自动补建该模型缺的单号组。
     * 移出：顺手清掉这个模型遗留的单号组（按组名精确匹配，不误删）。
     */
    async function updatePoolModel({ provider, model, action, poolId } = {}) {
        client.setKey(readGatewayKey(config));
        if (!provider || !model || (action !== 'add' && action !== 'remove')) {
            throw new Error('参数不完整：provider / model / action(add|remove)');
        }
        const groups = await client.routingGroups();
        const pools = groups.groups.filter(isPoolGroup);
        if (pools.length === 0) {
            throw new Error('网关里没有池组');
        }
        const targetId = poolId ?? String(pools[0].group?.id ?? pools[0].id ?? '');
        const target = pools.find(pool => String(pool.group?.id ?? pool.id ?? '') === targetId);
        if (!target) {
            throw new Error(`池组不存在：${targetId}`);
        }
        const group = JSON.parse(JSON.stringify(target.group ?? target));
        const result = { ok: true, changed: true, action, created: 0, removedGroups: 0 };
        if (action === 'add') {
            if (group.members.some(member => isSamePoolMember(member, provider, model))) {
                result.changed = false;
                result.message = '这个模型已经在池里';
                return result;
            }
            // 收号只看持久状态（存在 / 启用 / 有凭证 / 没要重登 / 没过期）：
            // 临时冷却（429 / 网关侧退避 / 余额受限）是会过去的状态，按它过滤会把
            // 冷却中的号永久漏在池成员外，恢复后也补不回来（2026-12-01 实踩）。
            const accounts = state.accounts
                .filter(account => account.provider === provider
                    && account.enabled !== false
                    && account.hasCredentials !== false
                    && account.needsRelogin !== true
                    && !(account.expiresAt > 0 && account.expiresAt <= Date.now()))
                .map(account => account.id);
            if (accounts.length === 0) {
                throw new Error(`这家没有可用账号：${provider}`);
            }
            group.members.push({
                id: `${provider}-${slug(model)}`.slice(0, 128),
                provider,
                model,
                included: true,
                accounts
            });
        } else {
            const before = group.members.length;
            group.members = group.members.filter(member => !isSamePoolMember(member, provider, model));
            if (group.members.length === before) {
                result.changed = false;
                result.message = '池里没有这个模型';
                return result;
            }
        }
        // 写回：用该组自己的 revision；冲突重取一次再试
        let revision = String(target.revision ?? '');
        try {
            await client.putGroup({ id: group.id, group, revision });
        } catch {
            const fresh = await client.routingGroups();
            const freshTarget = fresh.groups.find(pool => String(pool.group?.id ?? pool.id ?? '') === group.id);
            if (!freshTarget) {
                throw new Error('写池组失败：组不见了');
            }
            await client.putGroup({ id: group.id, group, revision: String(freshTarget.revision ?? '') });
        }
        logLine('groups', `池组成员${action === 'add' ? '新增' : '移出'}：${provider}/${model}（池 ${group.id}）`);
        await syncRoutingGroups();
        if (action === 'add') {
            const plan = getGroupPlan();
            const apply = await applyGroupPlan({ plan, client, delayMs: config.routing?.groupApplyDelayMs ?? 60 });
            result.created = apply.created;
            result.failed = apply.failed;
            await syncRoutingGroups();
        } else {
            const plan = getGroupPlan();
            // 单号组 id = a2a-acct-<渠道>_<模型 slug>_<8 位账号后缀>。
            // 必须连后缀一起认：只比前缀会把 xxx-max 的单号组当成 xxx 的删掉。
            const prefix = `a2a-acct-${slug(provider)}-${slug(model)}-`;
            const suffixPattern = /^[0-9a-z]{8}$/;
            for (const extra of plan.extras ?? []) {
                const suffix = String(extra.id).slice(prefix.length);
                if (extra.id.startsWith(prefix) && suffixPattern.test(suffix)) {
                    try {
                        await client.putGroup({ id: extra.id, group: null, revision: extra.revision });
                        result.removedGroups += 1;
                    } catch {
                        // 清理失败不阻断，对账页能看到多出的组
                    }
                }
            }
            if (result.removedGroups > 0) {
                logLine('groups', `清理移出模型遗留单号组：${result.removedGroups} 个`);
                await syncRoutingGroups();
            }
        }
        return result;
    }

    /**
     * 批量加模型进池（自动维护用）：一次读池组、一次写回、一次对账。
     *
     * 逐个调 updatePoolModel 时，每个候选都要 1 次全量拉组 + 1 次写回 + 2 次全量对账
     * （每轮最多 5 个候选 = 约 10 次往返）。这里把「同一池组的多个成员」合成一次写。
     *
     * @param {Array<{provider:string, model:string}>} items 要加的成员
     * @param {string} [poolId] 目标池（缺省第一个池，与 updatePoolModel 一致）
     * @returns {Promise<{added:string[], failed:Array<{provider:string,model:string,error:string}>}>}
     */
    async function addPoolModelsBatch(items, poolId = null) {
        const result = { added: [], failed: [] };
        if (!Array.isArray(items) || items.length === 0) {
            return result;
        }
        client.setKey(readGatewayKey(config));
        const groups = await client.routingGroups();
        const pools = groups.groups.filter(isPoolGroup);
        if (pools.length === 0) {
            throw new Error('网关里没有池组');
        }
        const targetId = poolId ?? String(pools[0].group?.id ?? pools[0].id ?? '');
        const target = pools.find(pool => String(pool.group?.id ?? pool.id ?? '') === targetId);
        if (!target) {
            throw new Error(`池组不存在：${targetId}`);
        }
        const group = JSON.parse(JSON.stringify(target.group ?? target));
        if (!Array.isArray(group.members)) {
            throw new Error('池组成员清单缺失（group.members 不是数组）');
        }
        const now = Date.now();
        for (const item of items) {
            const provider = String(item?.provider ?? '');
            const model = String(item?.model ?? '');
            if (!provider || !model) {
                continue;
            }
            if (group.members.some(member => isSamePoolMember(member, provider, model))) {
                continue;
            }
            // 收号口径与 updatePoolModel 一致：只看持久状态，不看临时冷却
            const accounts = state.accounts
                .filter(account => account.provider === provider
                    && account.enabled !== false
                    && account.hasCredentials !== false
                    && account.needsRelogin !== true
                    && !(account.expiresAt > 0 && account.expiresAt <= now))
                .map(account => account.id);
            if (accounts.length === 0) {
                result.failed.push({ provider, model, error: `这家没有可用账号：${provider}` });
                continue;
            }
            group.members.push({
                id: `${provider}-${slug(model)}`.slice(0, 128),
                provider,
                model,
                included: true,
                accounts
            });
            result.added.push(`${provider}/${model}`);
        }
        if (result.added.length === 0) {
            return result;
        }
        // 一次写回（冲突重取一次，与 updatePoolModel 同口径）
        let revision = String(target.revision ?? '');
        try {
            await client.putGroup({ id: group.id, group, revision });
        } catch {
            const fresh = await client.routingGroups();
            const freshTarget = fresh.groups.find(pool => String(pool.group?.id ?? pool.id ?? '') === group.id);
            if (!freshTarget) {
                throw new Error('写池组失败：组不见了');
            }
            await client.putGroup({ id: group.id, group, revision: String(freshTarget.revision ?? '') });
        }
        // 对账 + 补建单号组：一轮做完
        await syncRoutingGroups();
        const plan = getGroupPlan();
        const apply = await applyGroupPlan({ plan, client, delayMs: config.routing?.groupApplyDelayMs ?? 60 });
        await syncRoutingGroups();
        logLine('groups', `批量加模型 ${result.added.length} 个（池 ${group.id}），补建单号组 ${apply.created} 个`);
        return { ...result, created: apply.created, applyFailed: apply.failed };
    }

    /**
     * 池成员补挂账号：把该渠道当前合格、但不在成员账号清单里的号追加上去（一次写网关，无服务窗口）。
     * 合格口径与「加模型」收号一致（启用 / 有凭证 / 不要重登 / 没过期）。只追加不删老号：已挂的号
     * （含现在停用的）留在清单里，重启用后直接可用，停用号由调度门卫挡。红线放宽项：只改成员的
     * 账号清单，池组的 strategy / sticky 等其他字段一律不动（2026-12-01 架构师确认）。
     * 补挂完顺手把新号缺的单号组按对账计划建出来 —— 调度第 9 道门要求单号组在网关侧就绪，
     * 不建的话新号会被挡在「未就绪」。
     */
    async function rebindPoolMemberAccounts({ poolId, provider, model } = {}) {
        client.setKey(readGatewayKey(config));
        const groups = await client.routingGroups();
        const pools = groups.groups.filter(isPoolGroup);
        const target = poolId
            ? pools.find(pool => String(pool.group?.id ?? pool.id ?? '') === String(poolId))
            : pools[0];
        if (!target) {
            throw new Error(`池组不存在：${poolId}`);
        }
        const group = JSON.parse(JSON.stringify(target.group ?? target));
        const member = (group.members ?? []).find(item => isSamePoolMember(item, provider, model));
        if (!member) {
            throw new Error('池里没有这个模型');
        }
        const qualified = qualifiedAccountIdsByProvider().get(provider) ?? new Set();
        const currentIds = Array.isArray(member.accounts)
            ? member.accounts.filter(id => typeof id === 'string' && id)
            : [];
        const missing = missingPoolAccounts(qualified, currentIds);
        if (missing.length === 0) {
            return { ok: true, changed: false, added: 0, groupsCreated: 0 };
        }
        member.accounts = [...currentIds, ...missing];
        let revision = String(target.revision ?? '');
        try {
            await client.putGroup({ id: group.id, group, revision });
        } catch {
            const fresh = await client.routingGroups();
            const freshTarget = fresh.groups.find(pool => String(pool.group?.id ?? pool.id ?? '') === group.id);
            if (!freshTarget) {
                throw new Error('写池组失败：组不见了');
            }
            await client.putGroup({ id: group.id, group, revision: String(freshTarget.revision ?? '') });
        }
        await syncRoutingGroups();
        // 新挂的号要有单号组才能过调度第 9 道门：只建这个成员名下缺的那几个，别的待建不动
        const plan = getGroupPlan();
        const missingSet = new Set(missing);
        const pickItem = (items) => (items ?? []).filter(item => item.provider === provider
            && item.model === model
            && missingSet.has(item.account));
        const needGroups = {
            toCreate: pickItem(plan.toCreate),
            toUpdate: pickItem(plan.toUpdate)
        };
        let groupsCreated = 0;
        if (needGroups.toCreate.length > 0 || needGroups.toUpdate.length > 0) {
            const applied = await applyGroupPlan({
                plan: needGroups,
                client,
                delayMs: config.routing?.groupApplyDelayMs ?? 60
            });
            groupsCreated = applied.created;
            if (applied.failed.length > 0) {
                logLine('groups', `池成员补挂单号组失败 ${provider}/${model}：${applied.failed.map(item => item.id).join('、')}`);
            }
            await syncRoutingGroups();
        }
        logLine('groups', `池成员补挂账号：${provider}/${model}（补 ${missing.length} 个，单号组新建 ${groupsCreated} 个，池 ${group.id}）`);
        return { ok: true, changed: true, added: missing.length, groupsCreated };
    }

    /**
     * 定时任务包装：跑一次、记台账。
     * 同一任务同一时刻只跑一份（手动与自动共用 runningTasks 这把锁）：撞上正在跑的直接跳过，
     * 不记账 —— 记了会写出一条假结果，把真实那轮的成败盖掉。
     * sync 函数失败时返回错误原话（字符串），成功不返回值；抛错也按失败接住。
     *
     * @returns {Promise<{skipped: boolean, ok?: boolean}>} skipped=true 表示本轮被跳过
     */
    async function runTask(label, intervalSec, fn) {
        if (runningTasks.has(label)) {
            return { skipped: true };
        }
        runningTasks.add(label);
        // 立刻推一次台账：页面 30 秒轮询能马上把该行「立即跑」按钮置灰
        publishTasks();
        const started = Date.now();
        let failReason = '';
        try {
            const result = await fn();
            if (typeof result === 'string' && result) {
                failReason = result;
            }
        } catch (error) {
            failReason = error.message;
        } finally {
            runningTasks.delete(label);
        }
        recordTaskRun(label, intervalSec, started, Date.now() - started, failReason);
        return { skipped: false, ok: failReason === '' };
    }

    /**
     * 手动触发一个任务：按名字或全局 key 找回跑法，与自动跑走同一条记账路径。
     * 不 await 任务本身：池自动维护要跑几十秒，同步等回包会让页面 30 秒超时；
     * 这里只回「有没有启动」，成败看台账（页面轮询刷新）。
     *
     * 解析口径（key 与裸任务名都认）：
     * - 传 `agent2api::<任务名>` 形式的 key → 剥出任务名再找（新页面按 key 触发，同名任务拆多家也不撞）；
     * - 传裸任务名（老调用方 / 手工调用）→ 原样找；
     * - 本模块的任务只属于 Agent2API，key 前缀是别的接入一律当找不到（不跨接入猜）。
     *
     * @param {string} keyOrLabel 全局任务 key 或裸任务名
     * @returns {{ok: boolean, reason: 'started'|'running'|'unknown'}} 只报有没有启动
     */
    function runTaskNow(keyOrLabel) {
        const plan = planTaskTrigger(keyOrLabel, {
            getRunner: (name) => taskRunners.get(name),
            isRunning: (name) => runningTasks.has(name),
            accessId: REGISTRY_ACCESS_ID
        });
        if (plan.reason !== 'started') {
            return { ok: false, reason: plan.reason };
        }
        // runTask 的加锁是同步的（第一个 await 之前就 add），返回后立刻置灰。
        // 间隔现读：手动跑也按页面当前配置记台账，不沿用开机时的旧值
        let intervalSec = plan.entry.intervalSec;
        if (typeof plan.entry.resolveInterval === 'function') {
            intervalSec = plan.entry.resolveInterval();
        }
        runTask(plan.label, intervalSec, plan.entry.run).catch(() => {});
        return { ok: true, reason: 'started' };
    }

    /** 记一次任务运行：内存台账最近 10 次；失败写 MySQL（同任务同错误连续失败只记一次）。 */
    function recordTaskRun(label, intervalSec, at, ms, failReason) {
        let book = taskBook.get(label);
        if (!book) {
            // 正常不会走到：start() 已按清单占位；这里兜底防漏
            book = { desc: '', descDetail: '', source: '', kind: '', intervalSec, lastFailReason: '', runs: [] };
            taskBook.set(label, book);
        }
        book.intervalSec = intervalSec;
        book.runs.unshift({ at, ms, ok: failReason === '', detail: failReason });
        if (book.runs.length > TASK_RUN_KEEP) {
            book.runs.length = TASK_RUN_KEEP;
        }
        if (failReason !== '') {
            // 同一错误连着失败只在第一轮写库；恢复后再犯才会写下一条
            if (book.lastFailReason !== failReason) {
                book.lastFailReason = failReason;
                writeTaskFail(label, failReason);
            }
        } else {
            book.lastFailReason = '';
        }
        publishTasks();
    }

    /** 失败落 MySQL 的 router_task_fail 表；写不进就算了（router.log 里有记录）。 */
    async function writeTaskFail(label, message) {
        if (!routingStore) {
            return;
        }
        // 本模块任务全归 Agent2API：台账带接入维度，别家同名任务的失败不会串到一起
        await routingStore.logTaskFail(label, message, REGISTRY_ACCESS_ID);
    }

    /** 组装任务台账进 state：任务 / 间隔 / 上次 / 结果 / 下次预计，按注册顺序排。 */
    function publishTasks() {
        const list = [];
        for (const [label, book] of taskBook) {
            // 每行带接入维度与全局 key：同名任务拆到多家接入也不会撞行
            list.push(taskRowOf(label, book, {
                running: runningTasks.has(label),
                accessId: REGISTRY_ACCESS_ID
            }));
        }
        state.tasks = list;
    }

    /**
     * 开机探测 Agent2API：探到才跑首轮全量同步。
     * 开机顺序不定（本服务常比网关先起），首轮同步会整片 fetch failed；
     * 而失败后要等满各自正常间隔才重试，模型目录更是 3 小时 —— 页面就一直空着。
     * 这里每 3 秒探一次 /health，探到即返回；探不到也不放弃（网关早晚会起来），
     * 日志每 60 秒记一条，状态显示「等待 Agent2API 启动」，不静默卡住。
     */
    async function waitForGateway() {
        let loggedWait = false;
        let lastLogAt = 0;
        while (true) {
            const health = await client.health();
            if (health) {
                if (health.version) {
                    logLine('startup', `检测到 Agent2API ${health.version}，开始首轮全量同步`);
                } else {
                    logLine('startup', '检测到 Agent2API，开始首轮全量同步');
                }
                return;
            }
            state.gatewayOk = false;
            state.lastError = '等待 Agent2API 启动';
            const now = Date.now();
            if (!loggedWait || now - lastLogAt >= PROBE_LOG_INTERVAL_MS) {
                logLine('startup', `等待 Agent2API 启动（${config.gateway.baseUrl}）`);
                loggedWait = true;
                lastLogAt = now;
            }
            await new Promise((resolve) => {
                setTimeout(resolve, PROBE_INTERVAL_MS);
            });
        }
    }

    /** 某任务最近一次是否成功（台账 runs 里最新一条）。 */
    function lastRunOk(label) {
        const book = taskBook.get(label);
        const last = book?.runs?.[0];
        if (!last) {
            return true;
        }
        return last.ok !== false;
    }

    /**
     * 失败重试间隔：10s → 20s → 40s → 60s 封顶，且不超过该任务的正常间隔。
     * 「失败一次就干等一个周期（模型目录 3 小时）」的老毛病治在这里。
     */
    function retryDelaySec(streak, intervalSec) {
        const backoff = RETRY_BASE_SEC * (2 ** (streak - 1));
        let delay = backoff;
        if (delay > RETRY_MAX_SEC) {
            delay = RETRY_MAX_SEC;
        }
        if (delay > intervalSec) {
            delay = intervalSec;
        }
        return delay;
    }

    /**
     * 任务自排程：跑完按结果决定下一轮间隔。
     * 成功 → 正常间隔；失败 → 退避重试（几秒就再试，不等满周期）。
     * 用 setTimeout 串行排下一轮，同一个任务不会叠着跑。
     *
     * resolveInterval：间隔取值函数（() => number），每轮现读配置 ——
     * 页面改完间隔，下一轮就按新值排，不用重启；返回值非法时由它自己回落默认值。
     *
     * firstRunDone：首轮是否已经跑完。
     * true  → 首轮结果已知，按它定下一轮间隔；
     * false → 首轮交给本链自己跑，跑完才知道该等多久（否则首轮失败会被误判成成功）。
     */
    function scheduleTask(label, resolveInterval, run, firstRunDone) {
        let failStreak = 0;
        /** 挂下一轮定时器，并把真实触发时刻写进台账（页面「下次预计」读它）。 */
        const arm = (delaySec) => {
            const book = taskBook.get(label);
            if (book) {
                book.nextAt = Date.now() + delaySec * 1000;
                publishTasks();
            }
            setTimeout(tick, delaySec * 1000);
        };
        const tick = async () => {
            // 每轮现读：配置改小 → 本轮跑完就按新间隔排；改大 → 同理延后
            const intervalSec = resolveInterval();
            const result = await runTask(label, intervalSec, run);
            if (result.skipped) {
                // 手动触发正在跑同一任务：本轮让路，间隔后照常再来，不计成败
                arm(intervalSec);
                return;
            }
            const ok = result.ok !== false;
            let delaySec = intervalSec;
            if (ok) {
                failStreak = 0;
            } else {
                failStreak += 1;
                delaySec = retryDelaySec(failStreak, intervalSec);
            }
            arm(delaySec);
        };
        if (firstRunDone) {
            // 首轮已经跑完：按它的结果定下一轮间隔
            const intervalSec = resolveInterval();
            let firstDelaySec = intervalSec;
            if (!lastRunOk(label)) {
                failStreak = 1;
                firstDelaySec = retryDelaySec(failStreak, intervalSec);
            }
            arm(firstDelaySec);
            return;
        }
        // 首轮交给链自己跑：跑完才知道该等多久
        arm(0);
    }

    /**
     * 池自动维护（定时任务）：清失效归类 + 自动加新模型。
     *
     * - 目录没同步完（providers 为空）本轮不动，返回失败原因让台账显示；
     * - 加模型走 updatePoolModel（池成员 + 补单号组），每轮上限 sync.poolAutoMaxPerRun；
     *   sync.poolAutoAdd=false 只清归类、不加模型；
     * - 归类清理走 routingStore 全量保存（带 revision 乐观锁），撞上人工保存就放弃本轮，下轮重试。
     */
    async function autoMaintainPools() {
        const providers = state.modelCatalog?.providers ?? [];
        if (providers.length === 0) {
            return '模型目录还没同步，本轮跳过';
        }
        // ① 失效归类清理：删掉指向已消失模型的映射（目录为空时 prune 原样返回）。
        // 目录不完整（自定义渠道缺失）时跳过 —— 缺渠道会被误判成「模型已消失」，
        // 删掉的归类映射会落库，不可逆。宁可晚一轮，不删错一条。
        if (!modelCatalogComplete) {
            return '模型目录不完整（自定义渠道读取失败），本轮只读不删，跳过清理';
        }
        // 跨接入目录（可选依赖）：拿到别的接入的「渠道 × 模型」后，清理才能区分
        // 「渠道真删了」与「这个渠道属于别的接入」；拿不到就按保守口径只清本目录里
        // 模型真消失的条目（poolMaintenance.pruneStaleAliases 的注释有完整口径）。
        let extraProviders = null;
        if (typeof extraCatalogProviders === 'function') {
            try {
                const list = extraCatalogProviders();
                extraProviders = Array.isArray(list) ? list : null;
            } catch {
                // 别的接入目录读不到：退回保守口径，不因此中断清理
                extraProviders = null;
            }
        }
        const aliasPrune = pruneStaleAliases({ aliases: config.routing?.modelAliases ?? {}, providers, extraProviders });
        if (aliasPrune.removed.length > 0 && routingStore) {
            const before = { ...(config.routing?.modelAliases ?? {}) };
            config.routing.modelAliases = aliasPrune.aliases;
            try {
                const revision = routingStore.info(true).revision;
                const saved = await routingStore.save(config.routing, revision);
                Object.assign(config.routing, saved.routing);
                pushChange(`失效归类清理：${aliasPrune.removed.join('、')}`);
                logLine('config', `失效归类清理 ${aliasPrune.removed.length} 条：${aliasPrune.removed.join('、')}`);
            } catch (error) {
                // 撞上人工保存 / 库暂时不可用：重读库里最新值再回滚只自己改过的那个键，
                // 别拿旧快照覆盖并发保存期间别人写入的其它配置
                const reloaded = await routingStore.tryReload?.();
                if (reloaded) {
                    Object.assign(config.routing, reloaded);
                } else {
                    config.routing.modelAliases = before;
                }
                logLine('config', `失效归类清理保存失败：${error.message}（下轮重试）`);
            }
        }
        // ② 自动加新模型
        if (config.sync?.poolAutoAdd === false) {
            return;
        }
        const max = Math.max(0, Math.floor(Number(config.sync?.poolAutoMaxPerRun ?? 5) || 0));
        if (max === 0) {
            return;
        }
        const candidates = pickAutoAddCandidates({
            providers,
            pools: getPools(),
            accounts: state.accounts,
            max,
            maxPricePerM: Number(config.sync?.modelMaxPricePerM ?? 10),
            exclude: Array.isArray(config.sync?.poolAutoExclude) ? config.sync.poolAutoExclude : []
        });
        if (candidates.length === 0) {
            return;
        }
        // 批量加：一次读组 + 一次写回 + 一轮对账，替代逐个候选各拉两遍全量组
        try {
            const batch = await addPoolModelsBatch(candidates);
            for (const label of batch.added ?? []) {
                pushChange(`自动加模型：${label}`);
                logLine('groups', `自动加模型：${label}`);
            }
            for (const item of batch.failed ?? []) {
                logLine('groups', `自动加模型失败 ${item.provider}/${item.model}：${item.error}`);
            }
        } catch (error) {
            logLine('groups', `批量加模型失败（本轮放弃）：${error.message}`);
        }
    }

    /**
     * 模型映射推理等级（定时任务）：启用中的映射统一设成该模型登记的最高档。
     * 模型没有登记 reasoningLevels 的不设置（不写自定义值）。
     *
     * 自定义渠道（custom-*）单独一段：它们的模型不在 /api/models/manage 里、
     * 映射等级接口也认不出 custom-*。自定义家「模型行」本身就是默认绑定
     * （网关 UI：开关 = models[].enabled、等级 = models[].reasoning），所以
     * 等级设在 models[].reasoning 上，走整表保存（同启停清理那条路）。
     */
    async function syncModelReasoning() {
        if (config.sync?.modelReasoningAuto === false) {
            return;
        }
        client.setKey(readGatewayKey(config));
        const view = await client.modelManage();
        const updates = pickReasoningUpdates({
            models: view.models,
            mappings: view.mappings,
            levels: view.reasoningLevels
        });
        let changed = 0;
        for (const item of updates) {
            try {
                await client.setMappingReasoning(item);
                changed += 1;
            } catch (error) {
                logLine('models', `设置推理等级失败 ${item.provider}/${item.target}：${error.message}`);
            }
        }
        if (changed > 0) {
            pushChange(`模型映射等级：${changed} 条设为最高档`);
            logLine('models', `模型映射等级：${changed} 条设为最高档`);
        }
        // ② 自定义渠道：现读记录（不拿缓存回写，防止把界面上刚改的等级盖回旧值），
        //    复用同一张全局等级表挑最高档，一家一次整表写，写完回读核对。
        let customProviders = [];
        try {
            const data = await client.customProviders();
            customProviders = Array.isArray(data) ? data : [];
        } catch (error) {
            logLine('models', `自定义渠道清单读取失败，本轮跳过自定义渠道映射等级：${error.message}`);
            return;
        }
        const customUpdates = customModelReasoningUpdates({ providers: customProviders, levels: view.reasoningLevels });
        if (customUpdates.length === 0) {
            return;
        }
        const byProvider = new Map();
        for (const item of customUpdates) {
            const list = byProvider.get(item.provider) ?? [];
            list.push(item);
            byProvider.set(item.provider, list);
        }
        for (const [providerId, list] of byProvider) {
            const provider = customProviders.find(item => String(item?.id ?? '') === providerId);
            if (!provider) {
                continue;
            }
            try {
                const payload = customModelReasoningPayload(provider, list);
                if (payload.reasoningUpdated.length === 0) {
                    continue;
                }
                await client.saveCustomModels(payload);
                // 写后回读核对：等级必须落到读回的值里，否则视为本轮失败
                const fresh = await client.customProviders();
                const freshProvider = (Array.isArray(fresh) ? fresh : []).find(item => item?.id === providerId);
                const reasoningOf = new Map((Array.isArray(freshProvider?.models) ? freshProvider.models : [])
                    .map(model => [String(model?.id ?? '').toLowerCase(), String(model?.reasoning ?? '')]));
                const unverified = payload.reasoningUpdated
                    .filter(item => reasoningOf.get(item.id.toLowerCase()) !== item.reasoning);
                if (unverified.length > 0) {
                    throw new Error(`回读核对失败，等级未生效：${unverified.map(item => item.id).join('、')}`);
                }
                pushChange(`模型映射等级：${providerId} ${payload.reasoningUpdated.length} 条设为最高档`);
                logLine('models', `自定义渠道 ${providerId} 映射等级：${payload.reasoningUpdated.length} 条设为最高档`);
            } catch (error) {
                logLine('models', `自定义渠道 ${providerId} 映射等级失败：${error.message}`);
            }
        }
    }

    /**
     * 模型启停清理（定时任务）：禁用网关里知识库认不出、又不在池里的杂模型。
     * 池里的模型一律不动（禁用会让单号组悬空）。
     *
     * 自定义渠道（custom-*）单独一段：它们的模型不在 /api/models/manage 里、
     * 也没有逐条启停接口，启停走整表保存（见 customModelPrunePayload）。
     */
    async function syncModelPrune() {
        if (config.sync?.modelPruneAuto === false) {
            return;
        }
        client.setKey(readGatewayKey(config));
        const maxPricePerM = Number(config.sync?.modelMaxPricePerM ?? 10);
        const keep = Array.isArray(config.sync?.modelPruneKeep) ? config.sync.modelPruneKeep : [];
        // ① 内置渠道：清单来自 /api/models/manage，逐条 setModelState
        const view = await client.modelManage();
        const junk = pickJunkModels({
            models: view.models,
            pools: getPools(),
            maxPricePerM,
            keep
        });
        for (const item of junk) {
            // 缺规格的如果还在池里：先移出池（连带清单号组），再禁用
            if (item.removeFromPool) {
                try {
                    await updatePoolModel({ provider: item.provider, model: item.id, action: 'remove' });
                    pushChange(`移出不可用模型：${item.provider}/${item.id}（${item.reason}）`);
                    logLine('models', `移出不可用模型：${item.provider}/${item.id}（${item.reason}）`);
                } catch (error) {
                    logLine('models', `移出不可用模型失败 ${item.provider}/${item.id}：${error.message}`);
                }
            }
            try {
                await client.setModelState({ provider: item.provider, id: item.id, enabled: false });
                pushChange(`禁用不可用模型：${item.provider}/${item.id}（${item.reason}）`);
                logLine('models', `禁用不可用模型：${item.provider}/${item.id}（${item.reason}）`);
            } catch (error) {
                logLine('models', `禁用不可用模型失败 ${item.provider}/${item.id}：${error.message}`);
            }
        }
        // ② 自定义渠道：现读记录（不用同步缓存，防止用过期快照回写把已删模型写回去），
        //    复用同一套挑选规则，命中项翻 enabled=false 后整表保存。
        //    任一家读失败只跳过该家（沿用目录同步的保守口径），不影响内置渠道那一半。
        const maxPerRun = Math.max(0, Math.floor(Number(config.sync?.modelPruneCustomMaxPerRun ?? 50) || 0));
        if (maxPerRun === 0) {
            return;
        }
        let customProviders = [];
        try {
            const data = await client.customProviders();
            customProviders = Array.isArray(data) ? data : [];
        } catch (error) {
            logLine('models', `自定义渠道清单读取失败，本轮跳过自定义渠道清理：${error.message}`);
            return;
        }
        for (const provider of customProviders) {
            const providerId = String(provider?.id ?? '');
            if (!providerId) {
                continue;
            }
            try {
                const entries = customModelEntriesOf(provider);
                const junkCustom = pickJunkModels({
                    models: entries,
                    pools: getPools(),
                    maxPricePerM,
                    keep
                });
                if (junkCustom.length === 0) {
                    continue;
                }
                // 本轮只禁前 maxPerRun 条；池成员不进 disableIds（池里的一律不动）
                const disableIds = junkCustom
                    .filter(item => !item.removeFromPool)
                    .slice(0, maxPerRun)
                    .map(item => item.id);
                if (disableIds.length === 0) {
                    continue;
                }
                const payload = customModelPrunePayload(provider, disableIds, { max: maxPerRun });
                if (payload.disabled.length === 0) {
                    continue;
                }
                await client.saveCustomModels(payload);
                // 写后回读核对：命中的 id 必须都已翻成 false，否则视为本轮失败
                const fresh = await client.customProviders();
                const freshProvider = (Array.isArray(fresh) ? fresh : []).find(item => item?.id === providerId);
                const stillOn = new Set((Array.isArray(freshProvider?.models) ? freshProvider.models : [])
                    .filter(model => model?.enabled !== false)
                    .map(model => String(model?.id ?? '').toLowerCase()));
                const unverified = payload.disabled.filter(id => stillOn.has(id.toLowerCase()));
                if (unverified.length > 0) {
                    throw new Error(`回读核对失败，仍未禁用：${unverified.join('、')}`);
                }
                for (const id of payload.disabled) {
                    const reason = junkCustom.find(item => item.id === id)?.reason ?? '不可用';
                    pushChange(`禁用不可用模型：${providerId}/${id}（${reason}）`);
                    logLine('models', `禁用不可用模型：${providerId}/${id}（${reason}）`);
                }
                const remain = junkCustom.filter(item => !item.removeFromPool).length - payload.disabled.length;
                if (remain > 0) {
                    logLine('models', `自定义渠道 ${providerId} 还有 ${remain} 条待禁，下轮继续`);
                }
            } catch (error) {
                logLine('models', `自定义渠道 ${providerId} 启停清理失败：${error.message}`);
            }
        }
    }

    async function start() {
        // 渠道排序表先读回内存：账本一时读不到、或网关还没起来，页面也按上一份顺序排，不翻牌。
        if (channelRank) {
            const loaded = await channelRank.load();
            if (loaded.ok) {
                logLine('channelRank', `渠道排序已载入：${loaded.count} 个渠道${loaded.count > 0 ? '，沿用上次顺序' : ''}`);
                if (loaded.count > 0) {
                    rebuild();
                }
            }
        }
        // 任务清单：调用数先读（渠道排序口径），其余照原节奏。
        // 每行 = [任务名, 间隔配置键, 函数, 首跑要不要等它, 短描述, 数据来源, 详细说明, 任务类型]。
        // 任务类型：数据同步（只读拉网关）/ 自动维护（会写网关）/ 外部检测（网关之外的源）/ 记录（写本地台账）。
        const plan = [
            ['渠道排序', 'callCountsIntervalSec', syncChannelOrder, true,
                '按账本累计刷新渠道排序表',
                '消耗账本（历史折叠账 + 今天活水）',
                '从消耗账本取每渠道历史累计调用数与 token（永久累计：已折叠的日/月账 + 今天活水），按调用数从多到少编 1 起的渠道顺位，全量写进 router_channel_order；总览渠道卡 / 账号与余额 / 模型清单 / 保留积分等所有页面的渠道先后只认这份表，日报管家的账号与余额页也读它。账本一时读不到就沿用上一份顺序，不退回网关短窗口径（它只留 3 天明细）',
                '数据同步'],
            ['账号', 'accountsIntervalSec', syncAccounts, true,
                '重拉账号状态；账号明细页用',
                'Agent2API 账号接口',
                '回 Agent2API 重拉全部账号状态（启用 / 限流 / 要重登 / 到期）与渠道官方顺序；账号明细页每行、总览健康度吃它',
                '数据同步'],
            ['模型目录', 'modelsIntervalSec', syncModels, true,
                '重拉模型清单与计价；模型目录页用',
                'Agent2API 模型目录接口',
                '重拉各渠道的模型清单（上下文 / 输出上限 / 能力位 / 计价）；模型目录页整页、路由组对账的规格计算吃它',
                '数据同步'],
            ['插件目录', 'pluginsIntervalSec', syncPlugins, true,
                '渠道全名与能力声明；渠道名用它',
                'Agent2API 插件接口',
                '重拉渠道插件清单：渠道显示全名与各家能力声明（会不会签到、能不能查余额）；渠道名显示与签到判断用它',
                '数据同步'],
            ['路由组', 'groupsIntervalSec', syncRoutingGroups, true,
                '对账单号组与池组；通道对账页用',
                'Agent2API 路由组接口',
                '对账 Agent2API 里的单号组与池组名单：该建的建、该改的改、多了的标出来；通道对账页与模型池成员页直接展示',
                '自动维护'],
            ['池自动维护', 'poolAutoIntervalSec', autoMaintainPools, true,
                '自动加新模型、清失效归类',
                'Agent2API 模型目录 + 路由组',
                '每轮按模型目录挑「启用、非图片、渠道有持久可用账号、不在任何池、规格齐全且支持思考、价格不超上限」的模型自动加进第一个池（每轮上限 sync.poolAutoMaxPerRun，默认 5；sync.poolAutoAdd=false 关闭自动加；价格上限 sync.modelMaxPricePerM，默认 10 元/百万；排除名单 sync.poolAutoExclude）；同时清掉 modelAliases 里指向已消失模型的条目（精确条只在渠道仍在目录、模型已消失时删；渠道不在目录里一律保留——归类映射按裸渠道 id 跨接入共享，别家接入的渠道不在本目录里；通配条所有渠道都没有才删）。加模型会连带补建单号组，动作都写「变更记录」',
                '自动维护'],
            ['模型映射等级', 'modelReasoningIntervalSec', syncModelReasoning, true,
                '启用中的映射设成各自最高推理等级',
                'Agent2API 模型管理接口 + 自定义渠道接口',
                '逐条检查启用中的模型映射：等级取该模型 reasoningLevels 里的最高档（渠道指定档优先，如 trae → extra_high；其余按网关全局表名次，不看数组顺序）并写回；模型没有登记等级（空）的不设置；模型名知识库认不出的不参与。内置渠道逐条改映射；自定义渠道（custom-*）的模型行本身就是默认绑定，等级写在 models[].reasoning，同样按这套口径取最高档，只能整表保存（现读、写后回读核对）。动作写「变更记录」',
                '自动维护'],
            ['模型启停清理', 'modelPruneIntervalSec', syncModelPrune, true,
                '禁用网关里认不出的杂模型',
                'Agent2API 模型管理接口 + 自定义渠道接口',
                '已启用、且「规格缺一项 / 没有思考能力」或「输入/输出每百万超价格上限（sync.modelMaxPricePerM，默认 10 元）」的模型自动禁用：用不了的（缺规格 / 无思考）先移出池再禁，贵的只禁池外；保留名单（sync.modelPruneKeep）只挡「太贵」。内置渠道逐条启停；自定义渠道（custom-*）没有逐条启停接口，走整表保存（每轮每家上限 sync.modelPruneCustomMaxPerRun，默认 50，0 = 不清自定义渠道），写前现读、写后回读核对。动作写「变更记录」',
                '自动维护'],
            ['渠道图标', 'iconsIntervalSec', syncIcons, false,
                '渠道 logo 头像缓存；全站头像用它',
                'Agent2API 账号索引接口',
                '拉各渠道 logo 的图标缓存（半小时一次够了）；所有页面渠道名旁边的小头像用它',
                '数据同步'],
            ['余额快照', 'usageIntervalSec', syncUsage, false,
                '余额读数；账号明细余额列用',
                'Agent2API 余额快照接口',
                '读 Agent2API 自己记好的余额快照（不触发上游真查），折成每号的可用读数；账号明细页的余额列用它',
                '数据同步'],
            ['连接数', 'connectionsIntervalSec', syncConnections, false,
                '账号当前连接数；账号明细页用',
                'Agent2API 连接数接口',
                '回 Agent2API 查每个账号此刻有几条连接在跑；账号明细页的连接数列用它',
                '数据同步'],
            ['对外模型', 'publicModelsIntervalSec', syncPublicModels, false,
                '对外 /v1/models 的模型清单',
                'Agent2API /v1/models 接口',
                '重算对外下发的模型清单（只留模型池条目）；客户端拉 /v1/models 得到的就是它',
                '数据同步']
        ];
        // 台账先占位：页面行序固定为这份清单的顺序，不随谁先跑完翻动；
        // 探测期间页面也能看到任务清单（状态是「尚未运行」）
        const tasks = [];
        for (const [label, key, run, awaitFirst, desc, source, descDetail, kind] of plan) {
            // 间隔改成取值函数：定时任务每轮现读 config.sync，页面改完下一轮生效（不用重启）。
            // 配置被清空 / 写坏时回落 1800 秒，与原来 `Number(...) || 1800` 一致。
            const resolveInterval = () => {
                const n = Number(config.sync[key]);
                if (!Number.isFinite(n) || n <= 0) {
                    return 1800;
                }
                return n;
            };
            // 台账占位与手动触发表各存一份初值（手动触发记的间隔与自动跑同一口径）
            const intervalSec = resolveInterval();
            taskBook.set(label, { desc, descDetail, source, kind, intervalSec, lastFailReason: '', nextAt: 0, runs: [] });
            tasks.push({ label, resolveInterval, run, awaitFirst });
            // 手动触发按名字找回跑法（页面「立即跑」按钮走 runTaskNow）
            taskRunners.set(label, { intervalSec, resolveInterval, run });
        }
        publishTasks();
        // 开机探测：网关起来再跑首轮全量同步（开机顺序不定，本服务常比网关先起）
        await waitForGateway();
        for (const task of tasks) {
            const { label, resolveInterval, run, awaitFirst } = task;
            if (awaitFirst) {
                // 首轮等它跑完：后面的任务依赖它的结果（账号 → 模型 → 插件 → 路由组有先后）
                await runTask(label, resolveInterval(), run);
                scheduleTask(label, resolveInterval, run, true);
            } else {
                // 首轮交给自排程链自己跑，跑完按结果定下一轮间隔
                scheduleTask(label, resolveInterval, run, false);
            }
        }
    }

    /**
     * 手动刷新：强制把账号、模型、渠道目录、余额快照、连接数、图标从网关重拉一遍再返回。
     * 页面「同步」按钮走这里；自动定时仍按各自间隔。
     */
    async function forceRefresh() {
        await syncAccounts();
        await syncModels();
        await syncPlugins();
        await syncRoutingGroups();
        await syncIcons();
        await syncUsage();
        await syncConnections();
        await syncPublicModels();
    }

    async function fetchScriptIcon(filename) {
        return client.fetchScriptIcon(filename);
    }

    return { state, start, syncAccounts, syncModels, syncPlugins, syncRoutingGroups, syncUsage, syncConnections, syncIcons, syncPublicModels, forceRefresh, runTaskNow, getGroupPlan, getPools, isModelEnabled, entryPricing, catalogPricing, capabilityWarnings, isAccountRoutable, isAccountModelBlocked, providerDefaultLimiters, hasAcctGroup, applyGroups, cleanupExtraGroups, updatePoolModel, addPoolModelsBatch, limiterSnapshot, quotaSourcesOf, limiterGroupsOf, fetchScriptIcon };
}