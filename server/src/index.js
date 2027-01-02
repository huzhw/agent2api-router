import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { ROOT_DIR, DATA_DIR, ensureDataDir, loadConfig, logLine, createAuthChecker, csrfAllowed, buildCsrfHosts, readGatewayKey, hostAllowed, isApiPath } from './config.js';
import { createRoutingStore } from './routingStore.js';
import { initAppSettings, loadAppSettings, seedFromFile, saveAppSetting, resetAppSetting, applyPath, readPath, listAppSettings } from './appSettings.js';
import { initConfigHistory, recordConfigSnapshot, listConfigHistory, getConfigSnapshot } from './configHistory.js';
import { SCHEMA_BY_KEY } from './configSchema.js';
import { createRegistry } from './registry.js';
import { createGatewayClient } from './gatewayClient.js';
import { isSafeScriptIconFile } from './providerIcons.js';
import { createCheckinMakeup, TICK_MS as CHECKIN_MAKEUP_TICK_MS } from './checkinMakeup.js';
import { createCustomCheckin } from './customCheckin/index.js';
import { createLoomyCheckin } from './customCheckin/loomy.js';
import { createGatewayReserve, TICK_MS as GATEWAY_RESERVE_TICK_MS } from './gatewayReserve.js';
import { createBalanceRange, validateBalanceRangeInput } from './balanceRange.js';
import { buildLimiterSnapshot } from './limiterView.js';
import { buildAccessStateView, buildAccessCatalogView, buildAccessLimitersView, buildAccessAccountsView } from './accessView.js';
import {
    beijingDayKey,
    readPluginCheckin,
    summarizePluginCheckin,
    buildPluginCheckinCenter,
    summarizeMagpieUsage,
    buildMagpieReport,
    buildMagpieCacheRates,
    buildMagpieLedgerData,
    buildPluginMakeupStatus,
    buildMagpieAutoRules
} from './accessPages.js';
import { createGatewayCheckinSwitch, ENFORCE_INTERVAL_MS as GATEWAY_CHECKIN_GUARD_INTERVAL_MS } from './gatewayCheckinSwitch.js';
import { createBalancePatrol, TICK_MS as BALANCE_PATROL_TICK_MS } from './balancePatrol.js';
import { createDailyCallLimit, validateDailyCallLimitInput } from './dailyCallLimit.js';
import { createAihotLeaderboard } from './aihotLeaderboard.js';
import { createIterLog } from './iterLog.js';
import { createUpdateCheck } from './updateCheck.js';
import { createGatewayUpdate } from './gatewayUpdate.js';
import { createOverviewBrief, summarizeCheckinCenter } from './overviewBrief.js';
import { createLedger } from './ledger.js';
import { createLedgerZcode2api } from './ledgerZcode2api.js';
import { createGatewayDb } from './gatewayDb.js';
import { createAihotCost, priceFallbackRules } from './aihotCost.js';
import { buildPriceAudit } from './priceAudit.js';
import { resolveProviderAliases, historyMembersByFamily } from './channelHistory.js';
import { createChannelRank } from './channelRank.js';
import { createRequestArchive } from './requestArchive.js';
import { createCreditDaily } from './creditDaily.js';
import { createChannelState } from './channelState.js';
import { createSessionBinding } from './sessionBinding.js';
import { createSessionTitles } from './sessionTitles.js';
import { createStatePersistence } from './statePersistence.js';
import { buildPublicModelIdentity } from './publicModelIdentity.js';
import { createWaitQueue } from './waitQueue.js';
import { createChannelMetrics } from './channelMetrics.js';
import { collectMonitor, collectSessionSwitches } from './monitorStats.js';
import { createScheduler, gatewayModelLimitUntil, orderAccountsForPick } from './scheduler.js';
import { buildAvailabilityRows, summarizeTiers } from './availabilityRows.js';
import { createExternalInflight } from './externalInflight.js';
import { modelDisableStore } from './modelDisableStore.js';
import { entryFuse } from './entryFuse.js';
import { publicAccessOf } from './access.js';
import { phanthyCredits } from './access/phanthy/credits.js';
import { createAccessHub } from './access/hub.js';
import { createAccessAdapter, hasAccessFactory } from './access/registry.js';
import {
    capabilityScoreOf,
    capabilityPenaltyOf,
    officialnessOf,
    routeVerdictOf,
    observedRankOf,
    computeChannelOrders,
    compareChannelCandidates
} from './channelOrder.js';
import { createStateStore } from './stateStore.js';
import { estimateRequestCost } from './costModel.js';
import { createSwitchLog } from './switchLog.js';
import { accessIdOf, channelKeyOf, isCompositeChannelKey, rawChannelIdOf, splitChannelKey } from '../../shared/accessKey.js';
import { egressOf } from '../../shared/egress.js';
import { resolveModelGroup } from '../../shared/modelMeta.js';
import { soonestCreditExpiry } from '../../shared/creditExpiry.js';
import { familyKeyOf, channelFamiliesOf, explicitFamilyHostOf } from '../../shared/channelFamily.js';
import { buildChannelTierGate, TIER_NORMAL, TIER_CANDIDATE, TIER_BACKUP } from '../../shared/channelTier.js';
import { buildCheckinScope } from '../../shared/checkinScope.js';
import { ROUTING_DURATION_DEFAULTS } from '../../shared/failureDurations.js';
import { buildLockRules } from './lockRules.js';
import { buildAutoChainRules } from '../../shared/autoChainRules.js';
import { registerProxy } from './proxy.js';

/**
 * Agent2API Router 后端入口（阶段 2：调度 + 透传）。
 *
 * 对外：/v1/models、/v1/chat/completions（SSE 不缓冲直通）+ 管理台 API + 前端静态托管。
 * 取用顺序：渠道 → 账号 → 档位 → 模型；写网关只限 a2a-acct-* 单号组（建 / 改 / 清多余）
 * 与池组成员名单（加 / 移出模型）。
 */

const config = loadConfig();
ensureDataDir();

// 路由配置以 MySQL 为唯一真源；库不可用时降级到 config.json/默认值，代理照跑
const routingStore = createRoutingStore(config);
let configSource = 'file';
try {
    const routing = await routingStore.init();
    Object.assign(config.routing, routing);
    configSource = 'mysql';
    const info = routingStore.info(true);
    logLine('config', `路由配置已从 MySQL 载入：${info.host}/${info.database} · revision ${info.revision}`);
} catch (error) {
    logLine('config', `MySQL 不可用，降级用 config.json/默认值：${error.message}`);
}

// 配置变更历史：建表并清掉超期版本；库不可用时只记日志，保存与启动照常
try {
    await initConfigHistory(config);
    if (configSource === 'mysql') {
        // 启动种子快照：回滚要有起点（写失败由 recordConfigSnapshot 内部吞掉）
        await recordConfigSnapshot(config, config.routing, routingStore.info(true).revision, 'seed', '启动种子快照');
    }
} catch (error) {
    logLine('config', `配置历史表不可用（历史与回滚不可用，保存照常）：${error.message}`);
}

// 文件组配置的库覆盖（sync / ledger / archive / externalInflight 等）：
// 优先级 DEFAULTS < config.json < router_app_setting；库不可用时降级用文件与默认值
let appOverrides = {};
try {
    await initAppSettings(config);
    await seedFromFile(config, config);   // 库里空、config.json 改过 → 灌种子
    appOverrides = await loadAppSettings(config);
    for (const [key, value] of Object.entries(appOverrides)) applyPath(config, key, value);
    logLine('config', `应用配置覆盖 ${Object.keys(appOverrides).length} 项（sync/账本/归档/外部并发闸）`);
} catch (error) {
    logLine('config', `配置覆盖表不可用，降级用 config.json：${error.message}`);
}

// Router 自动停用名单（条目熔断升级到第 2 级后写入）：启动载入一次；
// 停用事件顺手记一笔失败台账（总览页告警抽屉读的是这张表）。
// 库不可用时退化成纯内存，停用只在本次进程内有效，不影响选路。
modelDisableStore.configure({
    pool: routingStore.pool,
    logLine,
    onDisable: row => {
        routingStore.logTaskFail(
            '条目自动停用',
            `${row.provider} ${row.model}：${row.reason}`,
            accessIdOf(row.provider) || 'agent2api'
        ).catch(() => {
            // 台账写不进去只影响告警，不影响停用本身（日志里已有）
        });
    }
});
modelDisableStore.init().catch(error => {
    logLine('fuse', `自动停用名单载入失败（按无停用放行）：${error?.message || String(error)}`);
});

/**
 * 对外返回的路由配置：access 块统一脱敏后再出后端。
 *
 * 管理密码文件路径、密钥这类本机敏感项不能进任何 HTTP 响应（含 GET /api/router/config
 * 与各个保存接口的回执）；页面只需知道开关与连接参数。
 *
 * @returns {object} 脱敏后的 routing
 */
function publicRouting() {
    return { ...config.routing, access: publicAccessOf(config.routing.access) };
}

/**
 * 某家接入的模型启用名单（`routing.access.<id>.params.models`）：名单里的启用、名单外标停用，
 * 空数组 = 全启用。只回模型 id，不回地址 / 密钥类参数。
 *
 * @param {string} accessId 接入 id
 * @returns {string[]} 启用名单
 */
function enabledModelsOfAccess(accessId) {
    const params = config.routing?.access?.[accessId]?.params;
    if (!params || !Array.isArray(params.models)) {
        return [];
    }
    return params.models.map(item => String(item ?? '').trim()).filter(Boolean);
}

/**
 * 任务失败台账保留期清理：启动清一次，之后每 24 小时清一次。
 * 保留天数走 routing.taskFailKeepDays（0 = 不清理）；库不可用时 pruning 静默返回 0。
 * 运行状态记进 pruneJob：任务页要显示它上次跑没跑成（原来只有日志）。
 */
const pruneJob = { lastAt: 0, lastOk: null, lastDetail: '' };
async function pruneTaskFails() {
    const days = Number(config.routing.taskFailKeepDays ?? 30);
    try {
        const removed = await routingStore.pruneTaskFails(days);
        pruneJob.lastAt = Date.now();
        pruneJob.lastOk = true;
        pruneJob.lastDetail = removed > 0 ? `已清理 ${removed} 条（保留 ${days} 天）` : '';
        if (removed > 0) {
            logLine('config', `任务失败台账已清理 ${removed} 条（保留 ${days} 天）`);
        }
    } catch (error) {
        const message = error?.message || String(error);
        pruneJob.lastAt = Date.now();
        pruneJob.lastOk = false;
        pruneJob.lastDetail = message;
        logLine('config', `任务失败台账清理失败：${message}`);
    }
}
pruneTaskFails();
setInterval(pruneTaskFails, 24 * 60 * 60 * 1000).unref();

// 惩罚状态 Redis 持久化：先建持久化层与渠道状态，registry 的活跃号续期要用它们
const persistence = createStatePersistence({ redis: config.redis, logLine });
const channelState = createChannelState(config, persistence);
// 会话 → 渠道绑定锁（02-17）：在 index.js 建、proxy 注入同一份，实时状态页才能读出绑定数
const sessionBinding = createSessionBinding();
// 渠道排序表：所有页面渠道先后的唯一真源，定时任务按消耗账本累计刷新（registry 只读它）
const channelRank = createChannelRank({ pool: routingStore.pool, logLine });
// 余额区间限制（迟滞开关）：Router 选路层按来源读数判断「攒分中 / 放量中」，
// 不自动写网关限制器（网关阈值只在页面手动点「同步到网关」时才写一次，见 balanceRange.js 模块头）
const rangeClient = createGatewayClient(config);
// 延迟引用 registry：createBalanceRange 先于 registry 创建，闭包在运行期才读，避免初始化期 TDZ
let balanceRangeRegistryRef = null;
const balanceRange = createBalanceRange({
    config,
    client: {
        async accounts() {
            rangeClient.setKey(readGatewayKey(config));
            return rangeClient.accounts();
        },
        async usageSnapshot() {
            rangeClient.setKey(readGatewayKey(config));
            return rangeClient.usageSnapshot();
        },
        async updateAccountLimiterGroups(id, limiterGroups) {
            rangeClient.setKey(readGatewayKey(config));
            return rangeClient.updateAccountLimiterGroups(id, limiterGroups);
        }
    },
    // 族归并按接入分流：Agent2API 走裸族表（现有配置键一个不动），接入层走复合族表
    // （`workbuddy2api::wb` 这类复合键归族）。同名渠道各归各的族，不互相顶掉配置。
    familyKeyOf: (provider) => balanceRangeFamilyKey(provider),
    // 还原到网关缺省口径时判断该渠道缺省有没有余额跳过规则（与保留积分同一份声明）
    providerDefaultLimiters: (provider) => {
        if (!balanceRangeRegistryRef) {
            return { known: false, declared: null };
        }
        return balanceRangeRegistryRef.providerDefaultLimiters(provider);
    },
    // 网关限制器来源清单与当前生效条件组：只读 registry 内存快照（选路与页面展示都不做额外 IO）
    quotaSourcesOf: (accountId) => {
        if (!balanceRangeRegistryRef) {
            return [];
        }
        return balanceRangeRegistryRef.quotaSourcesOf(accountId);
    },
    limiterGroupsOf: (accountId) => {
        if (!balanceRangeRegistryRef) {
            return null;
        }
        return balanceRangeRegistryRef.limiterGroupsOf(accountId);
    },
    logLine
});
// 单号日调用次数上限（在 accessHub 建好后立即实例化；下面两个门卫闭包在运行期才调用它）
let dailyCallLimit = null;
const registry = createRegistry(config, {
    routingStore,
    channelRank,
    // 排序数据源 = 两本账各自的每渠道累计（30 分钟一轮）；读不到就沿用表里上一份
    readChannelTotals: async () => {
        const brief = await ledger.ledgerBrief();
        const providers = Array.isArray(brief?.providers) ? [...brief.providers] : [];
        // zcode2api 那本：渠道带复合键写进排序表（provider VARCHAR(64) 放得下）
        try {
            const z2a = await ledgerZcode2api.brief();
            for (const item of z2a.providers ?? []) {
                if (!item.provider) {
                    continue;
                }
                providers.push({
                    provider: channelKeyOf('zcode2api', item.provider),
                    requests: item.requests,
                    tokens: item.totalTokens
                });
            }
            // 还没调用过的其它接入渠道也登记成 0 次（不插队，垫底）；Agent2API 的由注册表自己补
            const known = new Set(providers.map(item => String(item.provider)));
            for (const channel of accessHub.snapshot().channels) {
                if (channel.accessId === 'agent2api' || known.has(channel.id)) {
                    continue;
                }
                providers.push({ provider: channel.id, requests: 0, tokens: 0 });
            }
        } catch {
            // zcode2api 账本读不到：只按 Agent2API 那本排，不影响现有顺序
        }
        return { ...brief, providers };
    },
    persistenceHooks: {
        /** 账号同步成功时续期活跃号键（statePersistence 内部按小时节流） */
        refreshActiveAccounts: () => persistence.refreshActiveAccounts(
            channelState.snapshot()
                .filter(channel => channel.activeAccountId)
                .map(channel => ({ provider: channel.provider, accountId: channel.activeAccountId }))
        ),
        /**
         * 账号同步成功后重算统一接入拓扑：hub 合并两家快照，再把复合键族表灌进 channelState。
         * 同家上游的插件条目（raccoon / raccoon-plugin、trae / trae-cn）共享调度状态。
         */
        refreshChannelFamilies: () => refreshAccessHub()
    },
    // 其它接入的「渠道 × 模型」目录（惰性读取）：失效归类清理据此区分「渠道真删了」与
    // 「这个渠道 / 模型属于别的接入」，避免只看 Agent2API 目录时误删跨接入共用的归类。
    extraCatalogProviders: () => collectExtraCatalogProviders(),
    // 余额区间限制：账号快照重建时按读数评估迟滞状态（没配 / 关了 / 读不到读数返回 null）
    balanceGate: (account, usage) => balanceRange.evaluate(account, usage),
    // 单号日调用次数上限：只读内存计数快照，选号 / 快照重建时不做 IO
    dailyLimitGate: (account) => {
        if (!dailyCallLimit) {
            return null;
        }
        return dailyCallLimit.evaluateFor(account);
    }
});
balanceRangeRegistryRef = registry;
// 实测健康分：从网关请求流水增量算每条「渠道 × 模型」的首字延迟与成功率
const metrics = createChannelMetrics(config);

/**
 * 接入层合并视图。
 *
 * balanceGate：余额区间限制（迟滞，跨接入通用）。Agent2API 的号由 registry 在快照重建时
 * 判好（账号自带 balanceRange），别的接入由这个闸现算 —— 攒分中的号一律不参与选路。
 */
const accessHub = createAccessHub({
    logLine,
    balanceGate: (account, usage) => balanceRange.evaluate(account, usage),
    dailyLimitGate: (account) => {
        if (!dailyCallLimit) {
            return null;
        }
        return dailyCallLimit.evaluateFor(account);
    }
});

dailyCallLimit = createDailyCallLimit({
    config,
    familyKeyOf: (provider) => balanceRangeFamilyKey(provider),
    logLine
});
dailyCallLimit.start();

/**
 * 其它接入（非 Agent2API）的「渠道 × 模型」目录：给 registry 的失效归类清理当跨接入对照。
 *
 * pruneStaleAliases 认的形状是 `{ id, models: [{ id }] }`，且 id 必须是**裸渠道 id**：
 * 归类映射按裸 id 跨接入共享，复合键（`接入id::渠道id`）写进去会被当成另一个渠道，
 * 同名渠道的模型会被漏判成「已消失」并落库删除。因此这里按快照的 `channelId` 归并，
 * 同一裸 id 出现在多个接入时模型取并集；只有模型清单非空的渠道才算「目录可信」，
 * 免得某个接入目录还没同步完就把整条渠道的归类清掉。
 *
 * 惰性调用：清理任务运行时 accessHub 早已初始化；快照还没合并、没有别家目录或读取抛错时
 * 返回 null，让 registry 退回「只按本目录判」的保守口径（见 pruneStaleAliases 注释）。
 *
 * @returns {Array<{id: string, models: Array<{id: string}>}>|null} 其它接入的目录
 */
function collectExtraCatalogProviders() {
    try {
        const providers = accessHub.snapshot()?.modelCatalog?.providers;
        if (!Array.isArray(providers) || providers.length === 0) {
            return null;
        }
        // 裸渠道 id → 模型 id 集合（同名渠道跨接入取并集，同一模型只保留一条）
        const byChannel = new Map();
        for (const row of providers) {
            if (!row || row.accessId === 'agent2api') {
                continue;
            }
            const channelId = String(row.channelId ?? '').trim();
            if (!channelId) {
                continue;
            }
            let modelIds = byChannel.get(channelId);
            if (!modelIds) {
                modelIds = new Set();
                byChannel.set(channelId, modelIds);
            }
            for (const model of Array.isArray(row.models) ? row.models : []) {
                const modelId = String(model?.id ?? '').trim();
                if (modelId) {
                    modelIds.add(modelId);
                }
            }
        }
        // 模型清单为空的渠道不参与对照：目录没同步完时不能据此判「模型已消失」
        const extra = [];
        for (const [id, modelIds] of byChannel) {
            if (modelIds.size === 0) {
                continue;
            }
            extra.push({ id, models: [...modelIds].map(modelId => ({ id: modelId })) });
        }
        if (extra.length === 0) {
            return null;
        }
        return extra;
    } catch (error) {
        // 接入快照读取失败不中断清理：registry 收到 null 会退回保守口径，下轮再试
        logLine('config', `其它接入目录读取失败（失效归类清理退回保守口径）：${error?.message || error}`);
        return null;
    }
}

/**
 * 接入注册表：按 routing.access 里配的接入逐个建适配器（类型 → 工厂登记在 access/registry.js）。
 * 加一个独立反代只写适配器 + 配置，这里不用改；类型没登记或建失败的只记日志、跳过这一家。
 *
 * **可重复调用**：已注册的接入跳过、只补建配置里新出现的。降级启动时（MySQL 不可用，
 * 用的是 config.json/默认值）库里配的接入一个都建不出来 —— 默认值只有 agent2api / zcode2api，
 * workbuddy 这类只存在库里的接入会整天不参与选路。配置自愈把库里的 access 读回来之后
 * 必须再跑一次，否则要等到下次重启。
 *
 * @param {string} reason 调用来源（日志用；boot 不单独记成功，免得每次启动多两行）
 */
function registerAccessAdapters(reason) {
    for (const [accessId, entry] of Object.entries(config.routing?.access ?? {})) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            continue;
        }
        // 已注册的不重建：重建会换掉适配器实例，它并发读数、专用 key 明文缓存一起丢
        if (accessHub.adapterOf(accessId)) {
            continue;
        }
        const kind = typeof entry.kind === 'string' && entry.kind.trim() ? entry.kind.trim() : accessId;
        if (!hasAccessFactory(kind)) {
            logLine('access', `接入 ${accessId} 的类型 ${kind} 没有登记适配器，跳过`);
            continue;
        }
        try {
            accessHub.register(createAccessAdapter(kind, { config, registry, logLine, accessId }));
            if (reason !== 'boot') {
                logLine('access', `接入 ${accessId}（${kind}）已注册 · ${reason}`);
            }
        } catch (error) {
            logLine('access', `接入 ${accessId}（${kind}）注册失败：${error?.message || error}`);
        }
    }
}
registerAccessAdapters('boot');

/**
 * 接入层两个后台作业的运行状态（原来失败只进日志文件，管理台「定时任务」页看不到）：
 * - topology：接入拓扑合并（每 5 秒把各接入快照合成一份内核视图）；
 * - sync：接入周期同步（默认 30 秒，逐个调适配器的 sync：建单号组 / 建专用 key / 账号归组）。
 * 逐接入的同步结果不在这里：那份在 accessHub.accessInfo() 的 error / syncedAt 里，任务行按接入各出一行。
 */
const accessJobs = {
    topology: { lastAt: 0, lastOk: null, lastDetail: '', intervalSec: 5 },
    sync: { lastAt: 0, lastOk: null, lastDetail: '', intervalSec: 30 }
};

/**
 * 刷新 hub 并同步族表：族表版本没变就不重复 rekey（channelState.setFamilyMap 会搬家状态）。
 * 失败不往上抛（定时器里抛会变成未处理异常），记进 accessJobs 供任务页显示。
 */
let accessFamilyVersion = '';
function refreshAccessHub() {
    try {
        accessHub.refresh();
        const families = accessHub.familyMap();
        const version = [...families.entries()]
            .map(([key, members]) => `${key}:${[...members].sort().join(',')}`)
            .sort()
            .join('|');
        if (version !== accessFamilyVersion) {
            accessFamilyVersion = version;
            channelState.setFamilyMap(families);
        }
        accessJobs.topology.lastAt = Date.now();
        accessJobs.topology.lastOk = true;
        accessJobs.topology.lastDetail = '';
    } catch (error) {
        const message = error?.message || String(error);
        accessJobs.topology.lastAt = Date.now();
        accessJobs.topology.lastOk = false;
        accessJobs.topology.lastDetail = message;
        logLine('access', `接入拓扑合并失败：${message}`);
    }
}

/**
 * Agent2API 专属功能（签到 / 保留积分 / 渠道族页）仍按裸渠道 id 工作：
 * hub 的族表是复合键，这里剥掉接入前缀还原一份。
 *
 * @returns {Map<string, string[]>} 裸渠道族表
 */
function agent2apiFamilyMap() {
    const prefix = 'agent2api::';
    const map = new Map();
    for (const [key, members] of accessHub.familyMap()) {
        if (!key.startsWith(prefix)) {
            continue;
        }
        map.set(
            key.slice(prefix.length),
            members.map(member => (member.startsWith(prefix) ? member.slice(prefix.length) : member))
        );
    }
    return map;
}

/**
 * 余额区间限制的族键（跨接入）：
 * - Agent2API 的渠道用裸族表（现有配置键 `raccoon-plugin` / `trae` / `meoo`… 一个不动）；
 * - 接入层的渠道用复合族表（`workbuddy2api::wb` 归族），同名渠道各归各的族。
 *
 * 族键只用于「配置按族归并」与「同族重复校验」；配置本身的键仍是渠道键
 * （Agent2API 裸 id / 接入层复合键），页面按那张表读写。
 *
 * @param {string} provider 裸渠道 id 或复合渠道键
 * @returns {string} 族键
 */
function balanceRangeFamilyKey(provider) {
    const id = String(provider ?? '');
    if (isCompositeChannelKey(id)) {
        return familyKeyOf(id, accessHub.familyMap()) || id;
    }
    return familyKeyOf(id, agent2apiFamilyMap()) || id;
}

/** 收集一组账号在网关快照里出现的绝对余额来源（去重；排除 local 与百分比来源）。 */
function collectBalanceRangeSourceMap(accountList) {
    const sourceMap = new Map();
    for (const account of accountList) {
        const id = String(account?.id ?? '');
        if (!id) {
            continue;
        }
        const sources = registry.quotaSourcesOf(id);
        for (const source of sources) {
            if (!source || typeof source !== 'object' || source.localOnly === true) {
                continue;
            }
            const sid = typeof source.id === 'string' ? source.id.trim() : '';
            if (!sid || sid === 'local' || sourceMap.has(sid)) {
                continue;
            }
            let unit = '';
            if (typeof source.unit === 'string') {
                unit = source.unit.trim();
            }
            if (unit === '%') {
                continue;
            }
            let label = '';
            if (typeof source.label === 'string') {
                label = source.label.trim();
            }
            if (!label) {
                label = sid;
            }
            // 每次新建独立对象：族键表与渠道键表不共享引用，避免标签后缀加工互相污染
            sourceMap.set(sid, { value: sid, label, unit });
        }
    }
    return sourceMap;
}

/** 把来源 Map 整理成下拉 / 展示候选数组（account 排第一，同名分片附尾缀区分）。 */
function formatBalanceRangeSourceOptions(sourceMap) {
    const ordered = [];
    if (sourceMap.has('account')) {
        ordered.push(sourceMap.get('account'));
    }
    for (const item of sourceMap.values()) {
        if (item.value !== 'account') {
            ordered.push(item);
        }
    }
    const groupsByLabel = new Map();
    for (const item of ordered) {
        let list = groupsByLabel.get(item.label);
        if (!list) {
            list = [];
            groupsByLabel.set(item.label, list);
        }
        list.push(item);
    }
    for (const list of groupsByLabel.values()) {
        if (list.length <= 1) {
            continue;
        }
        list.sort((left, right) => left.value.length - right.value.length);
        const baseValue = list[0].value;
        for (let index = 1; index < list.length; index += 1) {
            const item = list[index];
            let suffix = item.value.slice(baseValue.length);
            if (!suffix || !item.value.startsWith(baseValue)) {
                suffix = `（${item.value}）`;
            }
            item.label = `${item.label}${suffix}`;
        }
    }
    return ordered;
}

/**
 * 汇总「网关限制器来源下拉候选」（参数直接来自网关快照 `quotaSources`）。
 *
 * 同时给出两种键，页面按配置键取值都能拿到中文标签与对应候选：
 * - **族键**（如 `trae`）：该族下全部账号来源的并集，供按族配置的老规则使用；
 * - **具体渠道 id 键**（如 `trae-cn`、`autoclaw-intl`）：该具体渠道自己的来源列表，
 *   供拆开后按子渠道单独配置的规则（如 `providers['trae-cn']`）使用。
 */
function buildBalanceRangeSourceOptions(accounts) {
    const list = Array.isArray(accounts) ? accounts : [];
    const byFamily = new Map();
    const byProvider = new Map();
    for (const account of list) {
        const provider = typeof account?.provider === 'string' ? account.provider.trim() : '';
        const family = balanceRangeFamilyKey(provider);
        if (!byFamily.has(family)) {
            byFamily.set(family, []);
        }
        byFamily.get(family).push(account);
        if (provider) {
            if (!byProvider.has(provider)) {
                byProvider.set(provider, []);
            }
            byProvider.get(provider).push(account);
        }
    }
    const result = {};
    for (const [family, groupAccounts] of byFamily.entries()) {
        result[family] = formatBalanceRangeSourceOptions(collectBalanceRangeSourceMap(groupAccounts));
    }
    for (const [provider, groupAccounts] of byProvider.entries()) {
        if (Object.prototype.hasOwnProperty.call(result, provider)) {
            continue;
        }
        result[provider] = formatBalanceRangeSourceOptions(collectBalanceRangeSourceMap(groupAccounts));
    }
    return result;
}

/**
 * 账号 id → 展示名。
 *
 * 先铺接入层合并视图（zcode2api 等其它接入的号只在那边有），再用网关账号表覆盖一遍：
 * Agent2API 的号以网关归一后的名字为准（同一批号，hub 那份字段更少）。
 * 每次调用现建、不缓存 —— 账号同步完立刻生效；查不到的号不进表，调用方回退短 id。
 *
 * @returns {Map<string, string>} 账号 id → 账号名
 */
function accountNameMap() {
    const names = new Map();
    for (const account of accessHub.snapshot().accounts ?? []) {
        names.set(account.id, account.name ?? '');
    }
    for (const account of registry.state.accounts ?? []) {
        names.set(account.id, account.name ?? '');
    }
    return names;
}

/**
 * 账号 id → 出口读数 `{key, label}`（页面显示「这个号走哪个出口」）。
 *
 * 出口是账号自己的属性（网关里每个号配自己的代理），同一个渠道的不同号可能走不同出口 ——
 * 锁号作用域 lockScope=channelEgress 时就是按这个键把同出口的号归一组。
 * 每次调用现建、不缓存：账号改代理配置后下一轮轮询立刻跟着变。
 *
 * @returns {Map<string, {key: string, label: string}>} 账号 id → 出口
 */
function accountEgressMap() {
    const out = new Map();
    for (const account of accessHub.snapshot().accounts ?? []) {
        const egress = egressOf(account);
        out.set(account.id, { key: egress.key, label: egress.label });
    }
    for (const account of registry.state.accounts ?? []) {
        const egress = egressOf(account);
        out.set(account.id, { key: egress.key, label: egress.label });
    }
    return out;
}

/**
 * 冷却行的出口显示名。
 *
 * 锁上记着当时走的出口（`lockEgress`）时，只有账号当前出口仍是同一个才用它的显示名 ——
 * 锁生效期间管理员改了该号的代理，当前标签已对不上锁记的键，宁可显示锁键本身也不张冠李戴。
 * 锁没记出口（按号锁 / 冷却行只做展示）时用账号当前出口的名字兜底。
 *
 * @param {string} lockEgress 锁上记的出口键（空串 = 锁没记出口）
 * @param {{key: string, label: string}|null} current 账号当前出口（查不到为 null）
 * @returns {string} 页面展示的出口文字
 */
function egressLabelFor(lockEgress = '', current = null) {
    if (lockEgress && (!current || current.key !== lockEgress)) {
        return lockEgress;
    }
    if (current && current.label) {
        return current.label;
    }
    if (current && current.key) {
        return current.key;
    }
    return lockEgress || '';
}

// 外部并发闸：渠道上游是别的号池入口时，后台读入口并发数，选路前先看它满没满
const externalInflight = createExternalInflight({ config, logLine });
externalInflight.start();
const scheduler = createScheduler({ config, channelState, registry: accessHub, metrics, externalInflight });
const store = createStateStore(config);
const switchLog = createSwitchLog(config);
// 会话标题内存缓存：主力机 ZCode 钩子经本机日报管家转发过来，大屏第一列显示标题用（不落库、不写文件）
const sessionTitles = createSessionTitles();

/**
 * 当前族表 Map（familyKeyOf 要 Map，channelState 给的是数组快照）。
 * 按「族表版本」缓存：族表只在账号同步后变（分钟级），版本没变就复用同一个 Map ——
 * 签到 / 保留积分 / vision / status 都在轮询路径上，每次请求重建二十来个族的 Map 是白烧 CPU。
 */
let familyMapCache = { version: '', map: new Map() };
function currentFamilyMap() {
    const snapshot = channelState.familyMapSnapshot();
    const version = snapshot.map(item => `${item.key}:${item.members.join(',')}`).join('|');
    if (version !== familyMapCache.version) {
        familyMapCache = { version, map: new Map(snapshot.map(item => [item.key, item.members])) };
    }
    return familyMapCache.map;
}

// 每日补签：网关补签轮已关（签到条目 retryTime 置空），由本服务逐号错峰补
const makeupClient = createGatewayClient(config);
const checkinMakeup = createCheckinMakeup({
    config,
    // 签到错峰按族算间隔：同家上游的插件条目（raccoon / raccoon-plugin）的号互相守 10–20 分钟。
    // 签到是 Agent2API 专属，族表用裸渠道 id（hub 族表是复合键）
    familyKeyOf: (provider) => familyKeyOf(provider, agent2apiFamilyMap()),
    client: {
        /** 读签到中心聚合快照（径只带当前 Key；Key 不落地） */
        async checkinCenter() {
            makeupClient.setKey(readGatewayKey(config));
            return makeupClient.checkinCenter();
        },
        /** 单号签到：一次一个号，绝不走批量 */
        async checkinAccount(id, timeoutMs) {
            makeupClient.setKey(readGatewayKey(config));
            return makeupClient.checkinAccount(id, timeoutMs);
        },
        /** 读签到条目窗口（补签开始时刻 = 主轮最晚结束 + 30 分钟，跟随网关自动算） */
        async checkinSchedules() {
            makeupClient.setKey(readGatewayKey(config));
            return makeupClient.checkinSchedules();
        }
    },
    logLine
});

// 自定义签到（小浣熊每日积分 + Loomy 每日签到）：网关导出登录态，按网关绑定出口执行，
// 凭证只在调用轮内存里传（不落盘不进日志）；小浣熊经本机 workbuddy2api-hub 领取并展示其版本
const customCheckinClient = createGatewayClient(config);
const customCheckinProxyDb = createGatewayDb({ config });

/** 导出网关全量账号（含 accessToken 与代理绑定）；每次现读 Key，Key 不落地 */
async function exportCustomCheckinAccounts(timeoutMs) {
    customCheckinClient.setKey(readGatewayKey(config));
    return customCheckinClient.exportAccounts(timeoutMs);
}

/** 只读网关库取代理池原值（kv.proxyPool）；读取失败由调用模块按空池处理（代理号判不可用） */
function readCustomCheckinProxyPoolKv() {
    return customCheckinProxyDb.withDb((db) => {
        const row = db.prepare('SELECT value FROM kv WHERE key = ?').get('proxyPool');
        if (row && typeof row.value === 'string') {
            return row.value;
        }
        return '';
    });
}

const customCheckin = createCustomCheckin({
    dataDir: DATA_DIR,
    logLine,
    gatewayClient: {
        /** 导出网关全量账号（含 accessToken）；每次现读 Key，Key 不落地 */
        async exportAccounts(timeoutMs) {
            return exportCustomCheckinAccounts(timeoutMs);
        }
    },
    readProxyPoolKv: readCustomCheckinProxyPoolKv,
    hubBaseUrl: process.env.WB_HUB_BASE_URL
});

// Loomy 每日签到：网关导出登录态，Python 脚本按账号代理出口领取（极验 V4 由 PyPasser 求解）
const loomyCheckin = createLoomyCheckin({
    dataDir: DATA_DIR,
    logLine,
    gatewayClient: {
        async exportAccounts(timeoutMs) {
            return exportCustomCheckinAccounts(timeoutMs);
        }
    },
    readProxyPoolKv: readCustomCheckinProxyPoolKv
});

// 保留积分（网关层）：每天把「余额低于阈值跳过」限制器的阈值换成当天随机值写回网关账号
const reserveClient = createGatewayClient(config);
const gatewayReserve = createGatewayReserve({
    config,
    client: {
        /** 读网关全量账号（含 limiterGroups 原样） */
        async accounts() {
            reserveClient.setKey(readGatewayKey(config));
            return reserveClient.accounts();
        },
        /** 写单号限制器条件组（整组带回、只改余额跳过阈值） */
        async updateAccountLimiterGroups(id, limiterGroups) {
            reserveClient.setKey(readGatewayKey(config));
            return reserveClient.updateAccountLimiterGroups(id, limiterGroups);
        }
    },
    accounts: () => registry.state.accounts,
    // 渠道顺位跟「账号与余额」页同一份：累计调用降序，未读到调用数的按网关序垫底
    providerOrder: () => (registry.state.channels ?? []).map(channel => channel.id),
    // 保留积分按族算：配置写主渠道，同族插件条目自动继承同一档区间（页面按族分组）。
    // 保留积分是 Agent2API 专属，族表用裸渠道 id
    familyKeyOf: (provider) => familyKeyOf(provider, agent2apiFamilyMap()),
    familyMembers: (key) => agent2apiFamilyMap().get(key) ?? [key],
    // 插件申报的缺省限制器：还原 / 补回缺省余额规则时按它判断「这家缺省本来有没有余额跳过」
    providerDefaultLimiters: (provider) => registry.providerDefaultLimiters(provider),
    logLine
});
// AIHOT 模型榜单：每天 12:00（北京时间）抓一次；编程分是调度基础分的一档，其余维度只做展示
const aihotLeaderboard = createAihotLeaderboard({ logLine, pool: routingStore.pool });
// 网关签到自动守卫：Router 全包签到，自动停掉网关主轮与补签轮，并每 5 分钟巡检
const gatewayCheckinSwitch = createGatewayCheckinSwitch({ config, logLine });
// 余额巡检：Router 接管「什么时候查余额」——按渠道排节拍、区间随机、逐号串行，
// 取代网关自己的自动轮询（互斥校验见 balancePatrol.js 模块头）
const patrolClient = createGatewayClient(config);
const balancePatrol = createBalancePatrol({
    config,
    client: {
        async accounts() {
            patrolClient.setKey(readGatewayKey(config));
            return patrolClient.accounts();
        },
        async customProviders() {
            patrolClient.setKey(readGatewayKey(config));
            return patrolClient.customProviders();
        },
        async accountUsage(id, timeoutMs) {
            patrolClient.setKey(readGatewayKey(config));
            return patrolClient.accountUsage(id, timeoutMs);
        },
        async setAccountsUsageQuery(ids, usageQuery) {
            patrolClient.setKey(readGatewayKey(config));
            return patrolClient.setAccountsUsageQuery(ids, usageQuery);
        }
    },
    familyKeyOf: (provider) => familyKeyOf(provider, agent2apiFamilyMap()),
    activeAccountOf: (family) => {
        try {
            const state = channelState.stateOf(channelKeyOf('agent2api', family));
            return state.activeAccountId ? String(state.activeAccountId) : '';
        } catch {
            return '';
        }
    },
    channelActivityOf: (family) => {
        try {
            const state = channelState.stateOf(channelKeyOf('agent2api', family));
            return { inFlight: state.inFlight, lastServedAt: state.lastServedAt };
        } catch {
            return null;
        }
    },
    logLine
});
// 更新日志：只读解析仓库根的 CHANGELOG.md（构建时由 scripts/gen-changelog.mjs 从 git 提交记录生成）
const iterLog = createIterLog({ logLine });
// 上游更新检测：给各自 clone 部署的实例提示「上游有新代码」，与本地版本提示分开
const updateCheck = createUpdateCheck({ config, logLine });
// 网关版本：只读网关自己的软件更新结果（GET /api/update/status），有新版本时顶栏提示
const gatewayUpdate = createGatewayUpdate({ config, logLine });
// 总览页今日读数：签到领取与今日消耗读网关库（只读）。
// pool 传进去只为读「近 7 天缓存 token 合计」——网关明细按它自己的保留期滚动
// （2026-12-03 起 3 天），7 天窗口在网关那边已经凑不齐，那两个数从自己的永久日汇总取。
const overviewBrief = createOverviewBrief({ config, pool: routingStore.pool });
// 消耗账本 + 明细归档（2026-12-04 从日报管家面板搬入）：
// 网关 requests 明细按它自己的保留期滚动，长期统计（累计消耗 / 模型分布 / 跨月汇总 / 请求日志）
// 靠自己的两层账（agent2api_usage_daily 日/月折叠）与瘦字段明细表（agent2api_usage_row）。
// 只读网关库，写只写 daily_panel 库自己的三张表（同库不同表，不碰面板的表）。
const ledger = createLedger({ config, pool: routingStore.pool });
const requestArchive = createRequestArchive({ config, pool: routingStore.pool, ledger });
// 每日积分台账：只读网关库的余额采样与签到回执，写只写 Router 自己的 router_credit_daily。
// 回答「这个号今天多了多少积分」「这次签到得了多少」—— 两件事口径不同，页面分开显示。
const creditDaily = createCreditDaily({
    config,
    pool: routingStore.pool,
    // 账号显示名与渠道从 registry 拿（网关库里 accounts.data 是加密的，读不到明文名）
    registry,
    // 签到所得优先用 Router 自己签到时拿到的网关结构化字段（精确），
    // 拿不到再退回收执原文解析（口径见 shared/creditDaily.js）
    claimsProvider: () => checkinMakeup.structuredClaims()
});
// zcode2api 自己一本账（读它自己的 usage_log，没计价）：与 Agent2API 那本完全分开
const ledgerZcode2api = createLedgerZcode2api({ config, pool: routingStore.pool });
// 价格计算诊断（只读）：账本金额来自 AIHOT 官方价表，模型名是渠道自己写的，
// 两边对不上就记「未计价」。这页要把「哪对不上、卡在哪一步」摊开。
// 网关库只读入口与计价器各建一份（与账本内部那份同源，不共用状态）。
const priceAuditGateway = createGatewayDb({ config });
const priceAuditCost = createAihotCost({ pool: routingStore.pool });
// 等待队列：没有可用渠道时先进先出排队，渠道一空出来就唤醒队首
const waitQueue = createWaitQueue({ tickMs: 1000 });
waitQueue.start();
metrics.start();
registry.start();
// 接入拓扑：先合一次（此时 registry 还没同步，下一轮定时会补齐），之后每 5 秒刷新合并视图
refreshAccessHub();
setInterval(refreshAccessHub, 5000).unref();
// 单号组同步（zcode2api）：开机先跑一轮建组/建 key/回填 secret，之后每 30 秒幂等补一轮
async function syncAccesses(reason) {
    try {
        await accessHub.syncAll(reason);
        accessJobs.sync.lastAt = Date.now();
        accessJobs.sync.lastOk = true;
        accessJobs.sync.lastDetail = '';
    } catch (error) {
        const message = error?.message || String(error);
        accessJobs.sync.lastAt = Date.now();
        accessJobs.sync.lastOk = false;
        accessJobs.sync.lastDetail = message;
        throw error;
    }
    refreshAccessHub();
}
syncAccesses('boot').catch(error => {
    logLine('access', `接入开机同步失败：${error?.message || String(error)}`);
});
/**
 * 接入周期同步：间隔取 zcode2api.syncIntervalSec（默认 30 秒，最小 5 秒）。
 * 用递归 setTimeout 而不是 setInterval：管理台改周期后下一轮自动生效，不用重启。
 */
function accessSyncDelayMs() {
    const seconds = Number(config.routing?.access?.zcode2api?.syncIntervalSec);
    if (Number.isFinite(seconds) && seconds >= 5) {
        accessJobs.sync.intervalSec = Math.round(seconds);
        return Math.round(seconds * 1000);
    }
    accessJobs.sync.intervalSec = 30;
    return 30000;
}
function scheduleAccessSync() {
    const timer = setTimeout(() => {
        syncAccesses('interval')
            .catch(error => {
                logLine('access', `接入周期同步失败：${error?.message || String(error)}`);
            })
            .finally(() => {
                scheduleAccessSync();
            });
    }, accessSyncDelayMs());
    timer.unref();
}
scheduleAccessSync();

/**
 * 配置降级自愈：启动时 MySQL 不可用会降级用 config.json/默认值（默认值里签到开关是关的、
 * 库里配的接入也建不出来）。原先只有打开管理台页面（GET /api/router/config）才会重连 ——
 * 没人开页面就永远跑在默认值上（2026-12-10 实证：08:00 主轮没起，09:21 打开页面才开跑）。
 * 这里后台按 10s → 30s → 60s 退避重试，成功即切回真源并补建接入适配器，之后不再巡检。
 */
let configRecoveryAttempt = 0;
/** 恢复动作进行中时的共用 Promise：页面刷新与后台巡检可能同时撞上，别并发 init/sync */
let configRecoveryInflight = null;

/**
 * 从 MySQL 重读配置并切回真源；已经是 mysql 真源时直接返回。
 *
 * @param {string} reason 触发来源（日志用：后台巡检 / 页面刷新）
 * @returns {Promise<boolean>} true = 当前已是 mysql 真源
 */
async function recoverRoutingConfig(reason) {
    if (configSource === 'mysql') {
        return true;
    }
    if (configRecoveryInflight) {
        return configRecoveryInflight;
    }
    configRecoveryInflight = (async () => {
        // 先只读重读（绝大多数情况库只是晚起，表都在）；读不到再走 init 补建表 ——
        // 空库首次恢复时 init 会灌种子，与启动路径同一语义，别在正常恢复时白写一遍库
        let reloaded = await routingStore.tryReload();
        if (!reloaded) {
            reloaded = await routingStore.init();
        }
        if (!reloaded) {
            return false;
        }
        Object.assign(config.routing, reloaded);
        configSource = 'mysql';
        const info = routingStore.info(true);
        logLine('config', `MySQL 已恢复（${reason}），路由配置切回数据库真源 · revision ${info.revision}`);
        // 降级期间按默认值建的接入是缺的（如 workbuddy 只存在库里）：补建后立刻合并拓扑并同步一轮
        registerAccessAdapters('config-recover');
        refreshAccessHub();
        syncAccesses('config-recover').catch(error => {
            logLine('access', `配置恢复后的接入同步失败：${error?.message || String(error)}`);
        });
        return true;
    })().finally(() => {
        configRecoveryInflight = null;
    });
    return configRecoveryInflight;
}

function scheduleConfigRecovery() {
    if (configSource === 'mysql') {
        return;
    }
    const delay = [10000, 30000, 60000][Math.min(configRecoveryAttempt, 2)];
    configRecoveryAttempt += 1;
    const timer = setTimeout(async () => {
        try {
            if (await recoverRoutingConfig('后台巡检')) {
                configRecoveryAttempt = 0;
                return;
            }
        } catch (error) {
            logLine('config', `配置恢复巡检失败：${error?.message || String(error)}`);
        }
        scheduleConfigRecovery();
    }, delay);
    timer.unref();
}
scheduleConfigRecovery();

// 先自动停掉网关自动签到，再启动 Router 自己的签到轮
gatewayCheckinSwitch.start();
checkinMakeup.start();
// 自定义签到（小浣熊每日积分）：进程内定时主轮/晚场轮，启动 10 秒后先刷账号快照与版本检查
customCheckin.start();
// 自定义签到（Loomy 每日签到）：进程内定时主轮/晚场轮，启动 10 秒后先自检求解器并刷账号
loomyCheckin.start();
// 余额巡检：按渠道排节拍逐号查余额（网关自动查询需先关闭，巡检每拍开跑前会再核对）
balancePatrol.start();
// 保留积分：每分钟看一次到没到点；开机时今天没跑过就补跑（开关关着则什么都不做）
gatewayReserve.start();
// 余额区间限制不再排定时写网关任务（网关阈值只在页面手动同步时写一次）
aihotLeaderboard.start();
// 更新日志：启动读一次 CHANGELOG.md 并记日志；之后每次读都按文件修改时间自动重载，不用重启
iterLog.init();
updateCheck.start();
gatewayUpdate.start();
// 消耗账本：开机补账（距上次同步超 55 分钟才补）+ 每小时第 8 分同步 + 失败退避重试
ledger.start();
// 明细归档：每 10 分钟搬一轮增量 + 每天 04:10 折叠清理；启动 15 秒后先补一轮
requestArchive.start();
// 每日积分台账：只读网关采样，每 10 分钟补今天 + 每天 04:20 结算昨天 + 启动 15 秒后先补一轮
creditDaily.start();
// zcode2api 账本：开机一轮 + 每 10 分钟一轮（它用量小，不需要每小时）
ledgerZcode2api.start();

// 启动恢复：把 Redis 里还没过期的惩罚状态灌回内存（Redis 不可用时按空状态启动，不阻塞服务）。
// 活跃号按首轮同步到的账号清单校验：账号已删（清单里有别的号、偏偏没有它）就号与锁整对丢弃；
// 清单还没同步完（为空）视为未知，先恢复——否则启动竞态会把全部活跃号误杀。
// Redis 键自 2026-12-06 起按族键存（同族共享一条状态）：provider 是族键不是真渠道 id，
// 校验放宽成「族内任一渠道有这个号」——族键 raccoon 收到号 x，raccoon / raccoon-plugin 里
// 任何一个账号清单有 x 都算存在；独立渠道族键 = 渠道 id，行为与原来一致。
const restoredState = await persistence.restore(channelState, {
    /**
     * 旧 Redis 键的 provider 是裸渠道 id：统一映射到 agent2api 接入的复合键。
     * 已经是复合键的原样保留（zcode2api 的键重启时直接恢复）。
     */
    mapProvider: (provider) => {
        if (isCompositeChannelKey(provider)) {
            return provider;
        }
        // 空 / 非法旧键不阻断整轮恢复：原样交回，让恢复逻辑按不认识的状态处理
        try {
            return channelKeyOf('agent2api', provider);
        } catch {
            return provider;
        }
    },
    accountExists: (provider, accountId) => {
        const { accessId } = splitChannelKey(provider);
        const owner = accessId || 'agent2api';
        // 只看该接入自己的账号：另一家接入的账号先同步完不代表这一家也同步完了，
        // 拿全局清单判会把还没加载完的接入整批活跃号误杀
        const accounts = accessHub.snapshot().accounts.filter(account => account.accessId === owner);
        if (accounts.length === 0) {
            return true;
        }
        const memberIds = new Set([provider]);
        for (const [key, members] of accessHub.familyMap()) {
            if (key !== provider) {
                continue;
            }
            for (const id of members) {
                memberIds.add(id);
            }
            break;
        }
        return accounts.some(account => memberIds.has(account.provider) && account.id === accountId);
    }
});

// bodyLimit 放宽：长会话（几十万 token）的请求体可能好几 MB
const app = Fastify({ logger: false, bodyLimit: 64 * 1024 * 1024 });

/**
 * 本机 CSRF 防线（始终生效，与 auth 开关无关）：
 * 浏览器发起的跨站写请求必带 Origin 头（哪怕 text/plain 的 simple POST 不触发预检），
 * 非 GET/HEAD/OPTIONS 且带了 Origin 的，来源必须与 Host 同 host:port；
 * 再加一道 Host 白名单（127.0.0.1 / localhost / [::1] / config.auth.hosts / 本服务监听地址）——
 * 防 DNS rebinding：攻击域名解析到 127.0.0.1 时 Origin 与 Host 一样，光比两者相等拦不住。
 * 不带 Origin 的（curl / SDK / CLI 客户端）与读请求照常放行。
 * 拦的是「恶意网页隔着浏览器打本机写接口」这一种：groups/apply、cleanup-extras 会真写网关。
 */
const csrfHosts = buildCsrfHosts(config);
app.addHook('onRequest', async (request, reply) => {
    const ok = csrfAllowed(request.method, request.headers.origin, request.headers.host, csrfHosts);
    if (ok) {
        return;
    }
    reply.code(403).send({
        error: { message: '写请求来源与主机不一致（跨站请求被拒）', type: 'csrf_rejected', code: 'csrf_rejected' }
    });
    return reply;
});

/**
 * 接口 Host 防线（与 CSRF 互补，始终生效）：
 * CSRF 只判写请求、GET 一律放行；但 DNS rebinding（攻击域名解析到 127.0.0.1）下，
 * 浏览器会把本机读接口当成同源，`/api/*` 的账号名（就是手机号）、余额、请求流水、
 * 路由参数都能被读走。所以 /api/* 与 /v1/* 的**所有方法**都要求 Host 在白名单里。
 * 静态页面照常放行 —— 页面能开，只是数据接口 403，用户一眼能看到提示去补 auth.hosts。
 * 被拒日志按分钟收敛，避免异常请求把日志刷满。
 */
let hostRejectLoggedAt = 0;
app.addHook('onRequest', async (request, reply) => {
    if (!isApiPath(request.raw.url ?? '')) {
        return;
    }
    if (hostAllowed(request.headers.host, csrfHosts)) {
        return;
    }
    if (Date.now() - hostRejectLoggedAt > 60000) {
        hostRejectLoggedAt = Date.now();
        logLine('startup', `拒掉一个 Host 不在白名单的接口请求（${request.headers.host ?? '无 Host'}）；用域名 / 局域网 IP 访问请加进 auth.hosts`);
    }
    reply.code(403).send({
        error: {
            message: '请求 Host 不在白名单（防 DNS rebinding）；把访问用的域名 / IP 加进 config.auth.hosts',
            type: 'host_rejected',
            code: 'host_rejected'
        }
    });
    return reply;
});

/**
 * 对外鉴权（默认关）：config.auth.enabled=true 且 token 非空时生效。
 * - /v1/*（OpenAI 兼容接口）全部要求 Bearer token；
 * - /api/router/* 里改状态的写接口（非 GET/HEAD）要求 Bearer token；
 * - /healthz、静态页面、/api/router/* 的 GET 读接口放行（本机管理台照常用）。
 * enabled 但 token 为空视为未启用：配置笔误不该把本机访问锁死，启动记一条告警。
 */
const authEnabled = config.auth?.enabled === true && typeof config.auth?.token === 'string' && config.auth.token !== '';
if (config.auth?.enabled === true && !authEnabled) {
    logLine('startup', 'auth.enabled=true 但 token 为空，鉴权未生效（填 token 并重启后开启）');
}
if (authEnabled) {
    const authOk = createAuthChecker(config);
    app.addHook('onRequest', async (request, reply) => {
        // 鉴权判定本身抛错时按「未授权」处理（fail-closed）：钩子里裸抛会退化成 500，
        // 而且每个请求都抛一遍。判定逻辑已按字节长度收口，这里只是兜底，不让任何异常把门打开。
        let allowed = false;
        try {
            allowed = authOk(request.method, request.raw.url ?? '', request.headers);
        } catch (error) {
            logLine('startup', `鉴权判定异常，按未授权处理：${error?.message || String(error)}`);
            allowed = false;
        }
        if (allowed) {
            return;
        }
        reply.code(401).send({
            error: { message: '缺少或错误的 Authorization: Bearer token', type: 'auth_error', code: 'unauthorized' }
        });
        return reply;
    });
    logLine('startup', '对外鉴权已开启：/v1/* 与 /api/router/* 写接口要求 Bearer token');
}

// 前端构建产物：web/dist（不存在时接口照常可用，页面提示先构建）
const webDistDir = path.join(ROOT_DIR, '..', 'web', 'dist');
const hasWebDist = fs.existsSync(webDistDir);

/**
 * 安全响应头（所有响应，含静态页）：管理台禁止被任何页面 iframe 嵌入。
 * 点击劫持绕 CSRF 的原理：iframe 里的管理页发出的请求是「同源」的（Origin/Host 都对得上），
 * CSRF 钩子会放行；只能靠浏览器侧的 frame-ancestors / X-Frame-Options 拦。
 * 只加这三个头，不加 script-src，避免把现有页面样式 / 脚本挡住。
 */
app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-frame-options', 'DENY');
    reply.header('content-security-policy', "frame-ancestors 'none'");
    reply.header('x-content-type-options', 'nosniff');
    return payload;
});

/**
 * 把错误文案里的本机路径遮成占位符（对外响应共用）。
 *
 * 底层异常常把路径写进 message（`ENOENT: open 'C:\Users\x\.dsh\.credentials.yaml'`、
 * `D:\tools\zcode2api\data\admin-password.txt`）。路径本身是内部信息：暴露了目录布局、
 * 用户名、配置文件名。这里只遮路径形态的片段，其余原文保留 —— 管理台的业务错话
 * （「这家没有可用账号：raccoon」）不能被抹掉，否则排查全靠猜。
 *
 * @param {unknown} value 原始文案
 * @returns {string} 遮过路径的文案
 */
function redactInternalText(value) {
    return String(value ?? '')
        // Windows 绝对路径（C:\a\b、D:/a/b）；遇到引号 / 空白即止。
        // 前置断言排除「http://」这类协议前缀（p:/ 也长得像盘符），后置断言排除双斜杠 ——
        // 否则错误里的 URL 会被误遮成 htt<本机路径>，排查信息全丢。
        .replace(/(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/](?![\\/])[^\s'"，。；）]*/g, '<本机路径>')
        // 类 Unix 绝对路径里的敏感目录（家目录、配置目录）；目录名后必须紧跟分隔符，
        // 免得把「/variable」这类普通词也遮掉
        .replace(/(?:~\/|\/(?:home|Users|root|etc|var|opt|mnt)\/)\S*/g, '<本机路径>')
        // Bearer / api_key 形态的值（错误体回显鉴权头时）
        .replace(/(Bearer\s+)\S+/gi, '$1••••')
        .replace(/((?:api[_-]?key|x-api-key)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1••••');
}

/**
 * 统一错误出口（替代 Fastify 默认处理器）。
 *
 * 默认处理器把 error.message 原样回给客户端，底层异常（凭据读取 / 适配器解析 / 数据库连接）
 * 的 message 常带本机绝对路径（实测：ENOENT 的 500 响应体里带着凭据文件全路径），
 * 等于从 HTTP 响应泄露内部信息。
 *
 * 这里不把 message 整段换成通用文案：管理台大量写接口用「抛 Error 带业务原因」的写法
 * （如「这家没有可用账号：raccoon」「池组不存在：xxx」），换掉就没法排查了。
 * 改为**就地脱敏**：绝对路径与密钥形态的值替换成占位符，其余原文保留；堆栈只进本地日志。
 * 响应体沿用 Fastify 默认的顶层形状 { statusCode, error, message }：前端 requestJson
 * 与面板转发都按顶层 message 取错话。
 * SSE 直通路径已经 hijack 过 reply（reply.sent=true），此时不能再写响应。
 */
app.setErrorHandler((error, request, reply) => {
    // reply.sent 只看 hijack / writableEnded；响应头已经发出（流式中）时再写体会抛
    // ERR_HTTP_HEADERS_SENT，两层都要判。
    if (reply.sent || reply.raw.headersSent) {
        // 响应已经开始 / 已经写完（含 SSE hijack）：不能再写响应体，只记日志。
        // 头已发但还没结束（流式中抛错）时主动断掉连接，别让客户端挂在半截流上等不到 EOF
        // —— Fastify 自己的兜底也是这么做的（reply.raw.destroy(error)）。
        logLine('error', `${request.method} ${request.raw.url ?? ''} 响应已开始后才出错：${error?.stack || error?.message || String(error)}`);
        if (!reply.raw.writableEnded) {
            try {
                reply.raw.destroy();
            } catch {
                // socket 已销毁
            }
        }
        return;
    }
    const rawStatus = Number(error?.statusCode);
    const status = Number.isFinite(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
    if (status >= 500) {
        // 堆栈只进 router.log（排查用），响应体只带脱敏后的原因
        logLine('error', `${request.method} ${request.raw.url ?? ''} 处理失败：${error?.stack || error?.message || String(error)}`);
        reply.code(status).send({
            statusCode: status,
            code: String(error?.code ?? 'internal_error').slice(0, 80),
            error: 'Internal Server Error',
            message: redactInternalText(error?.message ?? '服务内部错误').slice(0, 200)
        });
        return;
    }
    // 4xx 是请求本身的问题（JSON 不合法 / 体过大等），保留状态码与简短原因（截断防撑大响应）
    reply.code(status).send({
        statusCode: status,
        code: String(error?.code ?? 'bad_request').slice(0, 80),
        error: String(error?.error ?? 'Bad Request').slice(0, 80),
        message: redactInternalText(error?.message ?? '请求不合法').slice(0, 200)
    });
});

if (hasWebDist) {
    await app.register(fastifyStatic, {
        root: webDistDir,
        prefix: '/'
    });
}

app.get('/healthz', async () => ({
    ok: true,
    service: 'agent2api-router',
    // 迭代版本：与侧栏 / 更新提示同一份读数；CHANGELOG.md 还没生成时给占位，不阻塞健康检查
    version: iterLog.latest() || 'v0.0'
}));

/**
 * AIHOT 榜单任务的台账行：它不是网关同步任务（独立定时器），
 * 这里拼进 state.tasks，让「定时任务」页能看见运行结果与下次时刻。
 */
/**
 * 给任务行补接入维度：accessId（路由级为 null）、scope（'access' | 'router'）、
 * key（全局唯一，页面行 key 与手动触发都用它）、manual（false = 没有「立即跑」入口）。
 *
 * 拆成多家多份后任务名会重名（每接入一行「接入同步」），所以触发与行 key 一律认 key，不认 label。
 *
 * @param {object} row 原始任务行（label / desc / … / runs）
 * @param {{accessId?: string|null, manual?: boolean}} [scope] 归属与手动入口
 * @returns {object} 补齐后的任务行
 */
function withTaskScope(row, { accessId = null, manual = true } = {}) {
    return {
        ...row,
        accessId,
        scope: accessId ? 'access' : 'router',
        key: `${accessId ?? 'router'}::${row.label}`,
        manual
    };
}

/**
 * 保存类接口的异常出口：把 routingStore.save 抛的错翻译成状态码并回统一形状的 JSON。
 * - REVISION_CONFLICT：版本乐观锁冲突 → 409（页面会提示刷新后重存）；
 * - VALIDATION：配置校验不过 → 400（入参问题，重试也没用）；
 * - 其余（库不可用 / 网关写失败等）→ 503（依赖暂时不可用，稍后可重试）。
 * 响应体形状固定为 { error: 中文原因 }，六处保存接口（配置 / 回滚 / 接入开关 /
 * 模型名单 / 签到 / 保留积分）共用这一份映射。
 *
 * @param {import('fastify').FastifyReply} reply Fastify 回包句柄
 * @param {Error} error routingStore.save 抛出的异常
 */
function sendSaveError(reply, error) {
    if (error.code === 'REVISION_CONFLICT') {
        reply.code(409).send({ error: error.message });
        return;
    }
    if (error.code === 'VALIDATION') {
        reply.code(400).send({ error: error.message });
        return;
    }
    reply.code(503).send({ error: error.message });
}

/**
 * 原来没上报的后台作业（失败只进日志文件，管理台「定时任务」页看不到），现在补成任务行：
 * - 接入层：拓扑合并（路由级）+ 逐接入的周期同步结果；
 * - Agent2API：网关签到守卫、每日签到、保留积分轮换；
 * - 路由级：实测健康分、外部并发闸刷新、失败台账清理。
 *
 * 排队节拍器不列：它是常驻节拍、没有成败语义，当任务看只会误导。
 *
 * @returns {Promise<object[]>} 任务行
 */
async function hiddenTaskRows() {
    const rows = [];

    rows.push(withTaskScope({
        label: '接入拓扑合并',
        desc: '把各接入的账号 / 渠道 / 模型 / 池合成一份内核视图',
        descDetail: '每 5 秒把各适配器的快照合并一次（渠道展开成复合键、跨接入重名账号剔除）；'
            + '某个接入快照读取失败时沿用它上一份成功快照，不让整块接入从选路里消失',
        source: '各接入适配器快照',
        kind: '数据同步',
        intervalSec: accessJobs.topology.intervalSec,
        lastAt: accessJobs.topology.lastAt,
        lastMs: null,
        lastOk: accessJobs.topology.lastOk,
        lastDetail: accessJobs.topology.lastDetail,
        nextAt: accessJobs.topology.lastAt > 0 ? accessJobs.topology.lastAt + accessJobs.topology.intervalSec * 1000 : 0,
        running: false,
        runs: []
    }, { manual: false }));

    // 逐接入一行：周期同步在这家接入上的结果（建单号组 / 专用 key / 账号归组）
    for (const row of accessHub.accessInfo()) {
        const syncedAt = Number(row.syncedAt) || 0;
        // 「立即跑」只在适配器真有 sync 方法时给：agent2api 的同步走 registry 自己的任务，
        // 这一行原来也带按钮，点下去必然 400「没有这个任务」（MANUAL_TASK_RUNNERS 只认 sync）
        const adapter = accessHub.adapterOf(row.id);
        const canSyncManually = Boolean(adapter) && typeof adapter.sync === 'function';
        // 同步说明按接入类型区分：Magpie 是只读快照同步（不建组、不写 key），别套 zcode2api 的文案
        const kind = String(row.kind ?? '');
        let desc = `${row.label} 的周期同步（单号组 / 专用 key / 账号归组）`;
        let descDetail = '由接入周期同步统一触发：建 a2a-acct-* 组与专用 key、把账号移到该组（带乐观锁）、回填 key 明文；'
            + '全部幂等，失败只记日志不抛';
        if (kind === 'magpie') {
            desc = `${row.label} 的周期同步（账号 / 模型 / 额度快照）`;
            descDetail = '每 30 秒调用适配器 sync：只读 /v1/magpie/accounts?models=1、/v1/models、/v1/magpie/quotas；'
                + '只更新 Router 自己的接入快照，不写 Magpie 配置、不调 Magpie 写接口';
        } else if (kind !== 'agent2api' && kind !== 'zcode2api') {
            desc = `${row.label} 的周期同步（只读接入快照）`;
            descDetail = '由接入周期同步统一触发：只更新 Router 自己的接入快照；各接入的同步细节见对应适配器';
        }
        rows.push(withTaskScope({
            label: '接入同步',
            desc,
            descDetail,
            source: `${row.label} 管理接口`,
            kind: '自动维护',
            intervalSec: accessJobs.sync.intervalSec,
            lastAt: syncedAt,
            lastMs: null,
            lastOk: row.error ? false : (syncedAt > 0 ? true : null),
            lastDetail: row.error || '',
            nextAt: syncedAt > 0 ? syncedAt + accessJobs.sync.intervalSec * 1000 : 0,
            running: false,
            runs: []
        }, { accessId: row.id, manual: canSyncManually }));
    }

    // 网关签到守卫：读数有缓存（不 force 不会每次打网关）
    try {
        const guard = await gatewayCheckinSwitch.status(false);
        rows.push(withTaskScope({
            label: '网关签到守卫',
            desc: '把网关自己的两类自动签到停掉（主轮与补签轮）',
            descDetail: '每 5 分钟巡检网关签到条目：enabled 置 false（停主轮）、retryTime 置空（停补签轮）；'
                + '整条回读只翻这两个字段再回写，缺 time / providers 的条目拒绝回写；网关界面改回来 5 分钟内会被再次停掉',
            source: '网关 /api/checkin-schedules',
            kind: '自动维护',
            intervalSec: GATEWAY_CHECKIN_GUARD_INTERVAL_MS / 1000,
            lastAt: Number(guard.at) || 0,
            lastMs: null,
            lastOk: guard.at ? guard.ok === true : null,
            lastDetail: guard.error || '',
            nextAt: guard.at ? Number(guard.at) + GATEWAY_CHECKIN_GUARD_INTERVAL_MS : 0,
            running: false,
            runs: []
        }, { accessId: 'agent2api' }));
    } catch (error) {
        logLine('tasks', `读取网关签到守卫状态失败：${error?.message || String(error)}`);
    }

    // Router 签到三轮：status() 内部对网关窗口读数有缓存
    try {
        const makeup = await checkinMakeup.status();
        rows.push(withTaskScope({
            label: '每日签到',
            desc: 'Router 全天错峰签到（主轮 / 复检轮 / 晚场轮）',
            descDetail: '主轮从 boot.startTime 起全天错峰到 23:30；复检轮在网关原窗口结束后 30 分钟捡漏；'
                + '晚场轮 19:00–22:00 只补 Trae。一次一个号、串行错峰，失败按回执分级',
            source: '网关签到中心 + 单号签到接口',
            kind: '自动维护',
            intervalSec: CHECKIN_MAKEUP_TICK_MS / 1000,
            lastAt: 0,
            lastMs: null,
            lastOk: makeup.lastError ? false : null,
            lastDetail: makeup.lastError || '',
            nextAt: Number(makeup.nextRunAt) || 0,
            running: makeup.running === true,
            runs: []
        }, { accessId: 'agent2api' }));
    } catch (error) {
        logLine('tasks', `读取每日签到状态失败：${error?.message || String(error)}`);
    }

    // 签到手动轮续跑：独立任务（30 分钟一次），专门兜「立即补签被服务重启打断」——
    // tick 只拉主轮 / 复检轮 / 晚场轮，手动轮没有自动入口，剩余号会永远停在等待。
    try {
        const resume = checkinMakeup.resumeStatus();
        rows.push(withTaskScope({
            label: '签到手动轮续跑',
            desc: '「立即补签」被服务重启打断后，接着跑剩余号',
            descDetail: '今天的手动轮已开始但没收到收尾（进程重启 / 异常中断）时，按网关未签名单重新排期剩余号；'
                + '开跑前先按网关「今天已签」对账，已签的号不再打；同渠道仍守 10–20 分钟间隔，'
                + '当天重试次数照旧累计。每 30 分钟检查一次，开机 1 分钟后先查一次；'
                + `当前${resume.pendingManual ? '有' : '没有'}未收尾的手动轮`,
            source: '本服务签到进度（checkin-makeup.json）',
            kind: '自动维护',
            intervalSec: resume.intervalSec,
            lastAt: resume.lastAt,
            lastMs: null,
            lastOk: resume.lastOk,
            lastDetail: resume.lastDetail,
            nextAt: resume.nextAt,
            // 任务是瞬时检查，不占 running 态；有轮在跑时点「立即跑」会被后端 409 拦住
            running: false,
            runs: []
        }, { accessId: 'agent2api' }));
    } catch (error) {
        logLine('tasks', `读取签到手动轮续跑状态失败：${error?.message || String(error)}`);
    }

    // 保留积分轮换：功能已停用（enabled=false）时整行不展示 —— 停用的东西挂在任务页上
    // 还带「立即跑」，容易让人以为它还在跑；重新启用后下一轮刷新自动恢复这一行。
    if (config.routing?.gatewayReserve?.enabled === true) {
        rows.push(withTaskScope({
            label: '保留积分轮换',
            desc: '按渠道每天轮换网关的余额跳过阈值',
            descDetail: '每天 04:10 起逐号串行写网关账号的余额限制器阈值（只改「账号级 / 余额 / 小于 / 跳过」那一组），'
                + '写完回读核对；功能停用时只停轮换，已写的阈值要点「还原网关阈值」才清',
            source: '网关 /api/accounts/{id}',
            kind: '自动维护',
            intervalSec: GATEWAY_RESERVE_TICK_MS / 1000,
            lastAt: 0,
            lastMs: null,
            lastOk: null,
            lastDetail: '',
            nextAt: 0,
            running: false,
            runs: []
        }, { accessId: 'agent2api' }));
    }

    // 余额区间限制没有定时写网关任务（只在页面手动点「同步到网关」时写一次），不在「定时任务」页占行

    // 实测健康分：常驻轮询网关库，没有手动入口
    const metricsInfo = metrics.info();
    const metricsIntervalSec = Math.max(5, Number(config.routing?.metricsRefreshSec ?? ROUTING_DURATION_DEFAULTS.metricsRefreshSec));
    rows.push(withTaskScope({
        label: '实测健康分',
        desc: '按渠道 × 模型统计实测首字 / 输出耗时，供调度排序用',
        descDetail: `每 ${metricsIntervalSec} 秒增量读一次网关库 requests；`
            + `样本 ${metricsInfo.entries} 条，半衰期 ${metricsInfo.halfLifeSec} 秒，低于 ${metricsInfo.minSamples} 条不计入`,
        source: '网关库 requests（只读）',
        kind: '数据同步',
        intervalSec: metricsIntervalSec,
        lastAt: Number(metricsInfo.lastPollAt) || 0,
        lastMs: null,
        lastOk: metricsInfo.lastPollAt ? !metricsInfo.lastError : null,
        lastDetail: metricsInfo.lastError || '',
        nextAt: metricsInfo.lastPollAt ? Number(metricsInfo.lastPollAt) + metricsIntervalSec * 1000 : 0,
        running: false,
        runs: []
    }, { manual: false }));

    // 外部并发闸：后台刷新上游入口并发数，读不到就放行
    const gate = externalInflight.status();
    const readAt = (gate.targets ?? []).reduce((latest, target) => Math.max(latest, Number(target.readAt) || 0), 0);
    const staleCount = (gate.targets ?? []).filter(target => !target.fresh).length;
    rows.push(withTaskScope({
        label: '外部并发闸刷新',
        desc: '读上游入口的实时并发数，选路前判断还留不留得下路',
        descDetail: `每 ${Math.round(Number(gate.refreshMs ?? 1000) / 1000)} 秒刷新一次；读不到、读数超过 ${Math.round(Number(gate.staleMs ?? 5000) / 1000)} 秒`
            + '没刷新成功、返回体缺字段一律放行，不因监控读不到停掉渠道',
        source: '上游入口并发读数接口',
        kind: '外部检测',
        intervalSec: Math.max(1, Math.round(Number(gate.refreshMs ?? 1000) / 1000)),
        lastAt: readAt,
        lastMs: null,
        lastOk: readAt > 0 ? staleCount === 0 : null,
        lastDetail: staleCount > 0 ? `${staleCount} 个入口读数不新鲜` : '',
        nextAt: readAt > 0 ? readAt + Number(gate.refreshMs ?? 1000) : 0,
        running: false,
        runs: []
    }, { manual: false }));

    // 失败台账清理：按保留期删旧记录（手动触发会删数据，所以不给「立即跑」）
    rows.push(withTaskScope({
        label: '失败台账清理',
        desc: '按保留期清掉过期的任务失败记录',
        descDetail: `每 24 小时清一次；保留天数走 routing.taskFailKeepDays（当前 ${Number(config.routing.taskFailKeepDays ?? 30)} 天，0 = 不清理）`,
        source: 'MySQL router_task_fail',
        kind: '记录',
        intervalSec: 24 * 60 * 60,
        lastAt: pruneJob.lastAt,
        lastMs: null,
        lastOk: pruneJob.lastOk,
        lastDetail: pruneJob.lastDetail,
        nextAt: pruneJob.lastAt > 0 ? pruneJob.lastAt + 24 * 60 * 60 * 1000 : 0,
        running: false,
        runs: []
    }, { manual: false }));

    // 余额巡检：Router 按渠道排节拍逐号查余额（取代网关自动轮询；网关自动查询没关时暂停）
    try {
        const patrol = await balancePatrol.status();
        rows.push(withTaskScope({
            label: '余额巡检',
            desc: 'Router 按渠道节拍逐号查余额（网关自动查询必须先关掉）',
            descDetail: '同一渠道一次只查一个号（队首轮转）、同渠道相邻查询间隔按区间随机抽、活跃/空闲两档；'
                + '全局两次查询之间再抽随机等待；网关自动查询还开着时巡检暂停并在台账记失败',
            source: '网关 GET /api/accounts/usage?id=',
            kind: '数据同步',
            intervalSec: BALANCE_PATROL_TICK_MS / 1000,
            lastAt: patrol.lastTickAt,
            lastMs: null,
            lastOk: patrol.lastError ? false : null,
            lastDetail: patrol.lastError || (patrol.paused ? patrol.pauseReason : ''),
            nextAt: patrol.nextAt,
            running: patrol.running === true,
            runs: []
        }, { manual: true }));
    } catch (error) {
        logLine('tasks', `读取余额巡检状态失败：${error?.message || String(error)}`);
    }

    return rows;
}

/**
 * 隐藏作业行的短缓存：/api/router/state 被外壳与多个页面轮询，这些读数里有要打网关的
 * （签到窗口、网关签到条目），15 秒内复用同一份，别让轮询把网关打爆。
 */
let hiddenRowsCache = { at: 0, rows: [] };
async function hiddenTaskRowsCached() {
    if (hiddenRowsCache.rows.length > 0 && Date.now() - hiddenRowsCache.at < 15000) {
        return hiddenRowsCache.rows;
    }
    const rows = await hiddenTaskRows();
    hiddenRowsCache = { at: Date.now(), rows };
    return rows;
}

function aihotTaskRow() {
    const status = aihotLeaderboard.status();
    return {
        label: 'AIHOT 榜单',
        desc: '模型榜单（综合 + 编程 / 科研 / 办公 / 知识评分 + 官方价格）',
        descDetail: '抓 aihot.news 综合榜与 4 个分类榜的 Markdown，按模型名合并后落库（榜单行 + 原始 Markdown）；编程分是调度基础分的一档',
        source: 'aihot.news 榜单 Markdown',
        /** 任务类型：抓网关之外的第三方站点，不碰网关 */
        kind: '外部检测',
        intervalSec: 24 * 60 * 60,
        lastAt: status.fetchedAt || status.lastAttemptAt || 0,
        lastMs: null,
        lastOk: status.lastAttemptAt === 0 ? null : !status.lastError,
        lastDetail: status.lastError || '',
        nextAt: status.nextAt,
        /** 正在跑（页面「立即跑」按钮置灰用） */
        running: status.running === true,
        runs: []
    };
}

/**
 * 消耗账本同步的任务台账行：每小时第 8 分自动同步，页面可手动补一轮。
 */
function ledgerTaskRow() {
    const status = ledger.status();
    return {
        label: '消耗账本同步',
        desc: '网关日聚合折进两层账（日/月），消耗小账与汇总从这里出',
        descDetail: '每小时第 8 分把网关 requests 的日聚合（一天×渠道×上游模型）折进 agent2api_usage_daily：'
            + '今天覆盖、历史补插/改写（网关清库不缩小账本）、两个月前的日行压成月行；失败按 1→30 分钟退避重试',
        source: '网关库 requests（只读）',
        /** 任务类型：读网关库写自己的账本表，不碰网关写口 */
        kind: '台账',
        intervalSec: 60 * 60,
        lastAt: status.lastSyncAt,
        lastMs: null,
        lastOk: status.lastOk,
        lastDetail: status.lastDetail || status.lastError,
        nextAt: status.nextAt,
        /** 正在跑（页面「立即跑」按钮置灰用） */
        running: status.running === true,
        runs: []
    };
}

/**
 * 明细归档的任务台账行：每 10 分钟搬一轮增量 + 每天 04:10 折叠清理。
 */
function archiveTaskRow() {
    const status = requestArchive.status();
    return {
        label: '明细归档',
        desc: '网关逐条请求搬进归档表，请求日志页从这里出',
        descDetail: '每 10 分钟按 row_id 水位增量搬一轮（只搬统计要用的瘦字段，大 JSON 不搬），'
            + '每轮回扫最近 30 分钟（在途行原地更新，token 后来才有值）；'
            + `每天 04:10 把超过 ${status.keepDays} 天的明细折进日汇总后删除`,
        source: '网关库 requests（只读）',
        /** 任务类型：读网关库写自己的归档表，不碰网关写口 */
        kind: '台账',
        intervalSec: status.syncMin * 60,
        lastAt: status.lastSyncAt,
        lastMs: null,
        lastOk: status.lastOk,
        lastDetail: status.lastDetail || status.lastError,
        nextAt: status.nextAt,
        /** 正在跑（页面「立即跑」按钮置灰用） */
        running: status.running === true,
        runs: []
    };
}

/**
 * zcode2api 账本同步的任务台账行：每 10 分钟一轮，独立一本账。
 */
function ledgerZcode2apiTaskRow() {
    const status = ledgerZcode2api.status();
    return {
        label: 'zcode2api 账本同步',
        desc: 'zcode2api 的 usage_log 折进它自己那本账（与 Agent2API 账本分开）',
        descDetail: '每 10 分钟读 zcode2api 自己的 usage_log：日聚合折进 zcode2api_usage_daily（历史只增不减）、'
            + '明细按 row_id 水位搬进 zcode2api_usage_row（留 3 天）、两个月前的日行压成月行；这家没有计价，账里不出成本',
        source: 'zcode2api 库 usage_log（只读）',
        kind: '台账',
        intervalSec: status.intervalSec,
        lastAt: status.at,
        lastMs: null,
        lastOk: status.ok,
        lastDetail: status.error || '',
        nextAt: status.at > 0 ? status.at + status.intervalSec * 1000 : null,
        running: false,
        runs: []
    };
}

/**
 * 手动触发用的跑法表：键是任务行的 key（`接入id::任务名`，路由级为 `router::任务名`）。
 * 原来按任务名分发，拆成多家多份后会撞名（每接入一行「接入同步」），所以改按 key 分发。
 */
const MANUAL_TASK_RUNNERS = {
    'router::AIHOT 榜单': () => aihotLeaderboard.runNow(),
    'router::上游更新检测': () => updateCheck.runNow(),
    'router::余额巡检': () => {
        const result = balancePatrol.runNow();
        if (result.started) {
            return { ok: true, reason: 'started' };
        }
        if (result.reason === 'disabled') {
            return { ok: false, reason: 'disabled', detail: '余额巡检没开（先启用并关掉网关自动查询）' };
        }
        if (result.reason === 'running') {
            return { ok: false, reason: 'running' };
        }
        return { ok: false, reason: 'skipped' };
    },
    'agent2api::网关版本': () => gatewayUpdate.runNow(),
    'agent2api::消耗账本同步': async () => {
        const result = await ledger.syncNow({ trigger: 'manual' });
        if (result.skipped) {
            return { ok: false, reason: 'running' };
        }
        return { ok: result.ok === true, reason: 'done' };
    },
    'agent2api::明细归档': async () => {
        const result = await requestArchive.syncArchiveRows({ trigger: 'manual' });
        if (result.skipped) {
            return { ok: false, reason: 'running' };
        }
        return { ok: result.ok === true, reason: 'done' };
    },
    'zcode2api::zcode2api 账本同步': async () => {
        const result = await ledgerZcode2api.syncNow('manual');
        if (result.skipped) {
            return { ok: false, reason: 'running' };
        }
        return { ok: result.ok === true, reason: 'done' };
    },
    'agent2api::网关签到守卫': async () => {
        await gatewayCheckinSwitch.enforce();
        return { ok: true, reason: 'done' };
    },
    'agent2api::每日签到': async () => {
        const result = checkinMakeup.runNow();
        if (result?.started !== true) {
            return { ok: false, reason: result?.reason === 'running' ? 'running' : 'skipped', detail: '签到轮正在跑' };
        }
        return { ok: true, reason: 'started' };
    },
    'agent2api::签到手动轮续跑': async () => {
        const result = checkinMakeup.resumeTick();
        if (result.resumed) {
            return { ok: true, reason: 'started' };
        }
        if (result.reason === 'running') {
            return { ok: false, reason: 'running' };
        }
        if (result.reason === 'disabled') {
            return { ok: false, reason: 'disabled' };
        }
        if (result.reason === 'error') {
            return { ok: false, reason: 'done', detail: checkinMakeup.resumeStatus().lastDetail };
        }
        return { ok: true, reason: 'done' };
    },
    'agent2api::保留积分轮换': async () => {
        const result = gatewayReserve.startRotate({ trigger: 'manual' });
        if (result.started === true) {
            return { ok: true, reason: 'started' };
        }
        if (result.reason === 'running') {
            return { ok: false, reason: 'running' };
        }
        if (result.reason === 'disabled') {
            return { ok: false, reason: 'disabled' };
        }
        const detail = result.reason === 'todayDone'
            ? '今天已经轮换过（要重跑请到「保留积分」页点「强制重跑今天」）'
            : '没配任何渠道区间';
        return { ok: false, reason: 'skipped', detail };
    }
};

/**
 * 手动触发一个定时任务：按任务行的 key 分发（老调用方只传 label 时按任务名找唯一的 key）。
 * registry 里的同步 / 维护任务走 registry.runTaskNow（与自动跑同一条记账路径）；
 * 独立模块各有自己的 runNow / sync；逐接入的「接入同步」直接调那家适配器的 sync。
 * 只回「有没有启动」，成败看台账 —— 池自动维护这类要跑几十秒，同步等回包会让页面超时。
 */
app.post('/api/router/tasks/run', async (request, reply) => {
    const raw = String(request.body?.key ?? request.body?.label ?? '').trim();
    if (!raw) {
        reply.code(400).send({ error: '缺少任务 key' });
        return;
    }
    let key = raw;
    if (!raw.includes('::')) {
        // 老调用方只传任务名：跑法表里按任务名找唯一的一条；多家同名（接入同步）必须传 key
        const matches = Object.keys(MANUAL_TASK_RUNNERS).filter(item => item.endsWith(`::${raw}`));
        if (matches.length === 1) {
            key = matches[0];
        }
    }
    let result;
    // 只认自己的键：直接用 MANUAL_TASK_RUNNERS[key] 判存在时，key 传 'constructor' / 'toString'
    // 会命中 Object.prototype 上的函数（被当成任务调用，还回一个假的 ok=true）。
    if (Object.hasOwn(MANUAL_TASK_RUNNERS, key)) {
        result = await MANUAL_TASK_RUNNERS[key]();
    } else if (key.endsWith('::接入同步')) {
        const accessId = key.slice(0, key.indexOf('::'));
        const adapter = accessHub.adapterOf(accessId);
        if (!adapter || typeof adapter.sync !== 'function') {
            reply.code(400).send({ error: `没有这个任务：${key}` });
            return;
        }
        try {
            await adapter.sync('manual');
            refreshAccessHub();
            result = { ok: true, reason: 'done' };
        } catch (error) {
            result = { ok: false, reason: 'done', detail: error?.message || String(error) };
        }
    } else if (key.includes('::') && !key.startsWith('agent2api::')) {
        // registry 的任务全是 Agent2API 网关专属：别的接入的 key 不能落到它头上
        reply.code(400).send({ error: `没有这个任务：${key}` });
        return;
    } else {
        result = await registry.runTaskNow(key);
    }
    if (result.reason === 'unknown') {
        reply.code(400).send({ error: `没有这个任务：${key}` });
        return;
    }
    if (result.reason === 'running') {
        reply.code(409).send({ error: '这个任务正在跑，等本轮结束' });
        return;
    }
    if (result.reason === 'disabled') {
        reply.code(409).send({ error: '这个任务已禁用（没找到 git.exe），跑不了' });
        return;
    }
    if (result.reason === 'skipped') {
        reply.code(409).send({ error: `这个任务现在不用跑：${result.detail || '条件不满足'}` });
        return;
    }
    logLine('tasks', `手动触发任务：${key}（${result.reason === 'started' ? '已启动' : result.ok ? '成功' : '失败'}）`);
    return { ok: true, key, started: result.reason === 'started', lastOk: result.ok === true };
});

/**
 * 页面主数据：一次返回网关状态、同步信息、汇总、渠道与账号（含余额与连接数读数）。
 * 前端按页面各自节奏轮询此接口。
 */
app.get('/api/router/state', async () => ({
    gateway: {
        ok: registry.state.gatewayOk,
        baseUrl: config.gateway.baseUrl,
        lastError: registry.state.lastError
    },
    sync: {
        lastSyncAt: registry.state.lastSyncAt,
        lastChangedAt: registry.state.lastChangedAt,
        intervalSec: config.sync.accountsIntervalSec,
        usageAt: registry.state.usageAt,
        connectionsAt: registry.state.connectionsAt,
        callCountsAt: registry.state.callCountsAt,
        groupsAt: registry.state.groupsAt,
        groupsError: registry.state.groupsError
    },
    summary: registry.state.summary,
    models: registry.state.modelCatalog.counts,
    /** 能力位未声明的模型：网关会把它们当「不支持工具调用」跳过，页面提示去补声明 */
    capabilityWarnings: registry.capabilityWarnings(),
    /** 池成员账号挂少（挂号数 < 渠道合格账号数）：账号清单加模型时冻结，总览提示去补挂 */
    poolAccountWarnings: registry.state.poolAccountWarnings ?? [],
    /** 已从渠道模型清单消失或已停用、正在倒计时的死成员（连续缺席到阈值自动摘除） */
    poolDeadMembers: registry.state.poolDeadMembers ?? [],
    /** 自动补挂最近一次失败（成功清空；总览告警用） */
    rebindFailures: registry.state.rebindFailures ?? [],
    pools: registry.state.pools,
    groupPlan: registry.state.groupPlan,
    channels: registry.state.channels,
    tasks: [
        ...registry.state.tasks,
        withTaskScope(aihotTaskRow()),
        withTaskScope(updateCheck.task()),
        withTaskScope(gatewayUpdate.task(), { accessId: 'agent2api' }),
        withTaskScope(ledgerTaskRow(), { accessId: 'agent2api' }),
        withTaskScope(archiveTaskRow(), { accessId: 'agent2api' }),
        withTaskScope(ledgerZcode2apiTaskRow(), { accessId: 'zcode2api' }),
        // 隐藏作业行走 15 秒缓存：本接口被外壳与多个页面轮询，里面的签到读数会打网关。
        // 原来直接调 hiddenTaskRows()（缓存函数写了却没人用），每次轮询都重新算一遍。
        ...(await hiddenTaskRowsCached())
    ],
    recentChanges: registry.state.recentChanges
}));

/**
 * 总览页「今日领取 / 今日消耗」：
 * - checkin：网关 checkin_records 今天按号去重（主轮 + 补签都算），回执带金额的按渠道原单位汇总；
 * - usage：网关 requests 今天按渠道聚合（与账本同一判据：在途 / 测试行不算）；
 * - ledger：自己的消耗账本读数（ledgerBrief，历史折叠账 + 网关库今天活水）。
 * 汇率用 routing.usdCny 配置（保证渠道合计与消耗小账卡的今日数对得上），
 * 旧字段 stale / error 不再产生：账本在自己进程里，读不到（MySQL / 网关库异常）时
 * ledger.data 为 null，页面写「—」。
 * 本接口每次要查网关库三处（今日签到 / 今日请求 / 历史日报），页面 30 秒轮询不重复查：
 * 结果缓存 30 秒，手动「刷新」带 force=1 跳过；并发请求共用同一次查询，避免多人同时开页叠加查库。
 */
const OVERVIEW_BRIEF_TTL_MS = 30000;
let overviewBriefCache = { at: 0, data: null };
let overviewBriefPending = null;

async function readOverviewBrief(force = false) {
    if (!force && overviewBriefCache.at > 0 && Date.now() - overviewBriefCache.at < OVERVIEW_BRIEF_TTL_MS) {
        return overviewBriefCache.data;
    }
    if (!overviewBriefPending) {
        overviewBriefPending = (async () => {
            // 消耗小账读自己的账本（历史折叠账 + 今天活水）；MySQL 不可用时返回 null，页面写「—」
            const ledgerData = await ledger.ledgerBrief().catch(() => null);
            const rate = Number(ledgerData?.rate) > 0
                ? Number(ledgerData.rate)
                : (overviewBrief.gatewayRate() ?? 7.1);
            // 近 7 天缓存 token 从自己的永久日汇总取（网关明细只剩 3 天）；读不到就让那个窗口写「—」
            const cache7d = await overviewBrief.cache7d();
            const brief = overviewBrief.snapshot(rate, cache7d);
            return {
                ...brief,
                usage: brief.usage ? { ...brief.usage, rate } : null,
                ledger: {
                    ok: Boolean(ledgerData?.ok),
                    stale: false,
                    at: 0,
                    data: ledgerData,
                    error: ledgerData ? '' : '账本读数失败（MySQL 或网关库不可用）'
                }
            };
        })().finally(() => {
            overviewBriefPending = null;
        });
    }
    const data = await overviewBriefPending;
    overviewBriefCache = { at: Date.now(), data };
    return data;
}

// GET 不再吃 force=1：GET 可被跨站 <img> 触发（CSRF 钩子对 GET 放行），
// 带 force 会每次现查网关库三处 —— 恶意页面挂个 img 就能无限打网关库。手动刷新走 POST。
app.get('/api/router/overview-brief', async () => readOverviewBrief(false));
// 手动刷新（POST）：跨站无法触发（写请求受 CSRF 同源校验）
app.post('/api/router/overview-brief/refresh', async () => readOverviewBrief(true));

/**
 * 路由中心总览（跨接入）：各接入的规模 / 健康 / 运行态 + 每接入今日调用（各读各的账）+ 跨接入渠道概览。
 *
 * 刻意不混任何一家的账：Agent2API 的签到 / 消耗 / 报表在它自己的接入总览页，
 * zcode2api 的在它自己的页；这里只回答「路由现在怎么样、这次请求落在哪一家」。
 */
app.get('/api/router/overview-router', async () => {
    const access = config.routing?.access ?? {};
    const hub = accessHub.snapshot();
    const stateRows = channelState.snapshot();
    const infoRows = accessHub.accessInfo();
    const [a2aBrief, z2aBrief] = await Promise.all([
        ledger.ledgerBrief().catch(error => ({ ok: false, error: error?.message || String(error) })),
        access.zcode2api?.enabled === true
            ? ledgerZcode2api.brief().catch(error => ({ ok: false, error: error?.message || String(error) }))
            : Promise.resolve(null)
    ]);

    /** 各接入的运行态：按复合键前缀归到接入 */
    const runtime = new Map();
    for (const row of stateRows) {
        const id = accessIdOf(row.provider) || 'agent2api';
        const cur = runtime.get(id) ?? { channelsWithState: 0, inflight: 0, cooling: 0, locked: 0, channelCooling: 0 };
        cur.channelsWithState += 1;
        cur.inflight += Number(row.inFlight) || 0;
        cur.cooling += (row.cooldowns ?? []).length;
        if (row.switchLocked) {
            cur.locked += 1;
        }
        if (row.channelCooling) {
            cur.channelCooling += 1;
        }
        runtime.set(id, cur);
    }

    /** 最近 200 条换号流水按接入计数（只作「这家最近换得勤不勤」的指示） */
    const switchCount = new Map();
    for (const event of switchLog.recentSwitches(200)) {
        const id = accessIdOf(event.provider) || 'agent2api';
        switchCount.set(id, (switchCount.get(id) ?? 0) + 1);
    }

    /** 两本账的今日读数归一成同一形状（Agent2API 用 okc，zcode2api 用 ok） */
    const todayOf = (brief) => {
        if (!brief || brief.ok === false || !brief.today) {
            return null;
        }
        const today = brief.today;
        const requests = Number(today.requests) || 0;
        const ok = Number(today.okc ?? today.ok) || 0;
        return {
            requests,
            ok,
            fail: Math.max(0, requests - ok),
            totalTokens: Number(today.totalTokens) || 0
        };
    };

    /**
     * 这家接入的今日调用读数：
     * - 有自己账本的走账本（Agent2API 一本、zcode2api 一本）；
     * - 没账本的看适配器有没有提供 `usageToday()`（如 workbuddy 读面板的用量概览）；
     * - 都没有就回 null，页面写「—」—— 绝不能拿 Agent2API 的账冒充它的。
     *
     * @param {string} id 接入 id
     * @returns {Promise<object|null>} 今日读数
     */
    async function todayOfAccess(id) {
        if (id === 'agent2api') {
            return todayOf(a2aBrief);
        }
        if (id === 'zcode2api') {
            return todayOf(z2aBrief);
        }
        const adapter = accessHub.adapterOf(id);
        if (!adapter || typeof adapter.usageToday !== 'function') {
            return null;
        }
        try {
            const usage = await adapter.usageToday();
            if (!usage) {
                return null;
            }
            return usage;
        } catch (error) {
            logLine('access', `读取接入 ${id} 的今日用量失败：${error?.message || String(error)}`);
            return null;
        }
    }

    const accesses = await Promise.all(infoRows.map(async row => ({
        id: row.id,
        label: row.label,
        kind: row.kind,
        enabled: row.enabled,
        health: row.health,
        error: row.error,
        scale: row.scale,
        runtime: runtime.get(row.id) ?? { channelsWithState: 0, inflight: 0, cooling: 0, locked: 0, channelCooling: 0 },
        today: await todayOfAccess(row.id),
        recentSwitches: switchCount.get(row.id) ?? 0
    })));

    /** 跨接入渠道概览：hub 渠道 + 运行态 + 该渠道账号数（只读，不含任何一家的账） */
    const accountCount = new Map();
    for (const account of hub.accounts) {
        accountCount.set(account.provider, (accountCount.get(account.provider) ?? 0) + 1);
    }
    const stateByProvider = new Map(stateRows.map(row => [row.provider, row]));
    const channels = hub.channels.map(channel => {
        const state = stateByProvider.get(channel.id) ?? stateByProvider.get(channel.familyKey) ?? null;
        return {
            id: channel.id,
            accessId: channel.accessId,
            accessLabel: channel.accessLabel,
            label: channel.label,
            familyKey: channel.familyKey,
            accounts: accountCount.get(channel.id) ?? 0,
            inflight: Number(state?.inFlight) || 0,
            switchLocked: state?.switchLocked === true,
            cooling: (state?.cooldowns ?? []).length,
            channelCooling: state?.channelCooling === true
        };
    });

    return {
        ok: true,
        at: Date.now(),
        queueDepth: waitQueue.depth(),
        accesses,
        channels,
        ledgerErrors: {
            agent2api: a2aBrief?.ok === false ? a2aBrief.error : '',
            zcode2api: z2aBrief?.ok === false ? z2aBrief.error : ''
        }
    };
});

/**
 * 运行监控读数：今日请求 / 成功率 / token、近 60 分钟分钟桶、今日按小时桶、换号汇总。
 *
 * 只读 Router 自己的两份流水文件（requests / switches），不查库、不打网关；
 * 统计口径按 requestId 归并（一次请求一次，结果取最后一次尝试），详见 monitorStats.js。
 * 结果缓存 30 秒（页面 15 秒轮询会命中缓存），并发请求共用同一次读盘。
 */
const MONITOR_TTL_MS = 30000;
let monitorCache = { at: 0, data: null };
let monitorPending = null;

app.get('/api/router/monitor', async () => {
    if (monitorCache.data && Date.now() - monitorCache.at < MONITOR_TTL_MS) {
        return monitorCache.data;
    }
    if (!monitorPending) {
        monitorPending = (async () => {
            // 模型家族榜跟账本 / 模型能力页同一把尺：架构师的归类映射（routing.modelAliases）
            const data = collectMonitor({
                dataDir: DATA_DIR,
                now: Date.now(),
                modelAliases: config.routing?.modelAliases ?? {}
            });
            return {
                ...data,
                /** 进程运行时长（秒）：页面状态带显示「Router 运行了多久」 */
                uptimeSec: Math.round(process.uptime()),
                queueDepth: waitQueue.depth()
            };
        })().finally(() => {
            monitorPending = null;
        });
    }
    const data = await monitorPending;
    monitorCache = { at: Date.now(), data };
    return data;
});

// ── 消耗账本 / 明细归档（2026-12-04 从日报管家面板搬入，读数都出自自己的两张表） ──

/**
 * 账本按接入分流：`?access=zcode2api` 读 zcode2api 自己那本（zcode2api_usage_daily / _row），
 * 缺省仍是 Agent2API —— 日报管家面板的三个转发接口不带参数，行为不变。
 *
 * @param {object} request Fastify 请求
 * @returns {boolean} true = 这次要读 zcode2api 那本
 */
function wantsZcode2api(request) {
    return String(request.query?.access ?? '').trim() === 'zcode2api';
}

/**
 * 消耗小账：今日（网关库现算活水）/ 累计（两层折叠账）/ 模型分布 / 每渠道累计 / 起用日与上次同步。
 * 总览「消耗小账」卡与「日报台账」页共用这一个读数；60 秒缓存由调用方（页面轮询）控制。
 */
app.get('/api/router/ledger', async (request) => {
    if (wantsZcode2api(request)) {
        return ledgerZcode2api.brief();
    }
    return {
        ...(await ledger.ledgerBrief()),
        // 渠道排序表（所有页面渠道先后只认这份 sort_no）：随账本一起下发，省一次请求
        channelOrder: { at: channelRank.updatedAt(), count: channelRank.size(), providers: channelRank.list() }
    };
});

/**
 * 渠道排序表：provider / 累计调用 / 累计 token / sort_no。
 * 由「渠道排序」定时任务按消耗账本刷新；Router 各页与日报管家账号页都读这一份。
 */
app.get('/api/router/channel-order', async () => ({
    ok: true,
    at: channelRank.updatedAt(),
    count: channelRank.size(),
    providers: channelRank.list()
}));

/**
 * 账本 / 归档的同步状态：上次同步时刻、结果、下次计划时刻、是否在跑。
 * 「日报台账」页卡头与定时任务页共用。
 */
app.get('/api/router/ledger/status', async () => ({
    ledger: ledger.status(),
    archive: requestArchive.status(),
    zcode2api: ledgerZcode2api.status(),
    db: routingStore.info(true)
}));

/**
 * 请求汇总：当月逐日一行、往月每月一行 —— 数据源是自己的折叠账（agent2api_usage_daily，
 * period 两层，每小时同步）+ 今天网关库现算（活水）。`?access=zcode2api` 读它那本。
 */
app.get('/api/router/ledger/monthly', async (request) => {
    if (wantsZcode2api(request)) {
        return ledgerZcode2api.monthly();
    }
    return ledger.readMonthlyMerged();
});

/**
 * 月度消耗统计（按渠道 × 月份）：统计页下拉切月、展开模型明细用。
 * 数据源是两层折叠账（更早月份读月行 / 上月读日行 / 本月读日行 + 今天活水）；
 * 只读，不写任何东西；`month` 传 YYYY-MM，缺省 = 当月。
 */
app.get('/api/router/ledger/by-channel', async (request) => ledger.readMonthlyByChannel(request.query?.month));

/**
 * 每日积分台账（只读）：近 N 天按天汇总 + 按天 × 渠道矩阵 + 逐号明细。
 *
 * 数据来自 Router 自己的 `router_credit_daily`（只读网关采样后落的表）。
 * 口径（判据在 shared/creditDaily.js，前后端同一份）：
 * - 「当日新增」= 余额涨的那部分，含签到 / 赠送 / 充值；
 * - `exact` = 网关已结算当日已用，数值精确；`estimate` = 只有采样曲线，页面标「（估）」；
 * - 算不出（缺采样 / 缺结算）返回 null，页面写「—」，绝不拿 0 冒充；
 * - 单位不跨渠道相加（积分 / credits / 魔粒各算各的）。
 *
 * @query days 近多少天（默认 30，上限 400）
 */
app.get('/api/router/credit/daily', async (request) => {
    const days = Number(request.query?.days) || 30;
    const summary = await creditDaily.summarize({ days });
    return {
        at: Date.now(),
        days: summary.days,
        cells: summary.cells,
        rows: summary.rows,
        status: creditDaily.status()
    };
});

/**
 * 某个号的逐日积分曲线（只读）：近 N 天每天的新增 / 签到所得 / 余额。
 *
 * @query accountId 账号 id（必填）
 * @query days 近多少天（默认 30）
 */
app.get('/api/router/credit/series', async (request) => {
    const accountId = String(request.query?.accountId ?? '').trim();
    if (!accountId) {
        return { at: Date.now(), accountId: '', rows: [] };
    }
    const rows = await creditDaily.readRows({
        accountId,
        days: Number(request.query?.days) || 30
    });
    return { at: Date.now(), accountId, rows };
});

/**
 * 手动重算每日积分台账（POST）：现采一轮网关采样并落库。
 *
 * 写请求（POST）才带 force：GET 可被跨站 <img> 触发（CSRF 钩子对 GET 放行），
 * 带 force 会每次现查网关库 —— 恶意页面挂个 img 就能无限打网关库。
 */
app.post('/api/router/credit/daily/refresh', async () => {
    // 先补历史（网关仍留着的那些天），再采今天 —— 两步都幂等
    const backfill = await creditDaily.backfill();
    const result = await creditDaily.collect({
        structured: checkinMakeup.structuredClaims()
    });
    return {
        ok: result.ok,
        rows: result.rows + backfill.rows,
        days: result.days,
        backfillRows: backfill.rows,
        error: result.error ?? backfill.error ?? ''
    };
});

/**
 * 账号稳定性：按号聚合近 N 天成败与延迟（窗口 = 归档表保留期内，默认 3 天；
 * 明细只留这么久，更早的没有逐条成败）。日报管家挂件用它把不稳定 / 证据不足的号
 * 从「可用余额」里剔掉。只读，不写任何东西。
 */
app.get('/api/router/ledger/stability', async (request) => requestArchive.readStability({
    days: request.query?.days
}));

/**
 * 逐条请求明细（读自己的归档表 agent2api_usage_row）：筛选（日期/渠道/成败/搜账号名·模型）
 * + 后端分页 + 当前筛选合计块。fold=1：明细翻到底接着翻「已折叠的日汇总」行。
 * fresh=1（「最近调用」卡头「刷新」）：先现搬一轮归档增量再回读，不等下一个归档周期。
 * `?access=zcode2api` 读 zcode2api_usage_row（它那本没有渠道筛选与折叠行）。
 */
app.get('/api/router/ledger/requests', async (request) => {
    if (wantsZcode2api(request)) {
        return ledgerZcode2api.requests({
            page: request.query?.page,
            pageSize: request.query?.pageSize,
            date: request.query?.date,
            status: request.query?.status,
            q: request.query?.q
        });
    }
    return requestArchive.readRequests({
        page: request.query?.page,
        pageSize: request.query?.pageSize,
        date: request.query?.date,
        provider: request.query?.provider,
        status: request.query?.status,
        q: request.query?.q,
        fold: request.query?.fold === '1'
    });
});
/**
 * 手动刷新：先现搬一轮归档增量再回读（真写库）。
 * 走 POST 而非 GET：GET 可被跨站 <img> 触发，写请求受 CSRF 同源校验（审查 P2-1）。
 */
app.post('/api/router/ledger/requests/refresh', async (request) => {
    if (wantsZcode2api(request)) {
        await ledgerZcode2api.syncNow('manual').catch(() => { /* 搬失败照旧读现有归档 */ });
        return ledgerZcode2api.requests({});
    }
    await requestArchive.syncArchiveRows({ trigger: 'manual' })
        .catch(() => { /* 搬失败照旧读现有归档，错误由页面读数体现 */ });
    return requestArchive.readRequests({});
});

/**
 * 手动补一轮：账本同步（sync=ledger）与明细归档搬运（sync=archive）。
 * 页面「日报台账」卡头按钮用；正在跑时回 409（ skipped=true 不算失败）。
 * body.access=zcode2api 时走 zcode2api 那本。
 */
app.post('/api/router/ledger/sync', async (request, reply) => {
    const which = String(request.body?.sync ?? 'ledger');
    if (String(request.body?.access ?? '') === 'zcode2api') {
        const result = await ledgerZcode2api.syncNow('manual');
        if (result.skipped) {
            reply.code(409).send({ error: 'zcode2api 账本同步正在跑，等本轮结束' });
            return;
        }
        return { ok: result.ok === true, message: result.error || '' };
    }
    if (which === 'archive') {
        const result = await requestArchive.syncArchiveRows({ trigger: 'manual' });
        if (result.skipped) {
            reply.code(409).send({ error: '归档搬运正在跑，等本轮结束' });
            return;
        }
        return { ok: result.ok === true, message: result.message || result.error || '' };
    }
    const result = await ledger.syncNow({ trigger: 'manual' });
    if (result.skipped) {
        reply.code(409).send({ error: '账本同步正在跑，等本轮结束' });
        return;
    }
    return { ok: result.ok === true, message: result.message || result.error || '' };
});

/**
 * 提供商图标（base64 data URL 或同源 `/plugins/script-icons/...`）：低频拉取、单独下发，
 * 不随 15 秒的状态轮询搬运。页面拉一次即可，失败回落首字母头像。
 * `presets` 是「渠道 → 本地预置图标键/文件名」映射（自定义渠道与未带图标的插件渠道，
 * 界面按这个键到本地 /provider-icons/ 找图）。
 * 使用 no-cache（配合 ETag 协商）：图标未变走 304，新增或修好图标后刷新页面立刻生效。
 */
app.get('/api/router/provider-icons', async (request, reply) => {
    reply.header('Cache-Control', 'no-cache');
    return {
        icons: registry.state.providerIcons,
        presets: registry.state.providerPresets
    };
});

/**
 * 网关脚本插件图标同源代理（GET /plugins/script-icons/:file）：
 * 笔记本 Router 后端与网关走 127.0.0.1:18795，远程浏览器连不通 127.0.0.1；
 * 由 Router 同源透传（严格文件名白名单 + 不带网关密钥 + 仅允许 image/*），跨机访问零裂图。
 */
app.get('/plugins/script-icons/:file', async (request, reply) => {
    const file = String(request.params?.file ?? '');
    if (!isSafeScriptIconFile(file)) {
        reply.code(404).send({ error: 'Not found' });
        return;
    }
    try {
        const result = await registry.fetchScriptIcon(file);
        if (!result.ok) {
            reply.code(result.status).send({ error: result.error });
            return;
        }
        reply.header('Content-Type', result.contentType);
        reply.header('Cache-Control', 'public, max-age=86400, immutable');
        reply.header('X-Content-Type-Options', 'nosniff');
        return result.body;
    } catch {
        reply.code(502).send({ error: '拉取网关图标失败' });
    }
});

app.get('/api/router/channels', async () => ({
    channels: registry.state.channels
}));

/**
 * 渠道族判定依据文案：显式同上游登记的族单独标注，其余多成员族按名称亲和。
 *
 * @param {string[]} members 族内渠道 id
 * @returns {string} 判定依据
 */
function familyBasisOf(members) {
    if (members.length <= 1) {
        return '独立渠道';
    }
    for (const id of members) {
        const host = explicitFamilyHostOf(id);
        if (host !== null && members.includes(host)) {
            return '显式同上游';
        }
    }
    return '名称亲和';
}

/**
 * 渠道族只读视图（设置页「渠道族」）：每族的成员渠道、账号数与判定依据。
 * 族表在账号同步后自动算（channelFamiliesOf 判族），这里只读不改。
 *
 * 额外挂一项「历史成员」：账本里还有记录、当前已不存在的渠道 id（主条目删了只剩插件条目），
 * 按与账本 / 报表读数同一套别名规则挂到所属族下 —— 只读展示，不参与判族与调度，
 * 族表与 Redis 键一概不动。
 */
app.get('/api/router/families', async () => {
    const accountCount = new Map();
    for (const account of registry.state.accounts ?? []) {
        accountCount.set(account.provider, (accountCount.get(account.provider) ?? 0) + 1);
    }
    const seen = new Set();
    const families = [];
    // 这一页只展示 Agent2API 的渠道族（裸渠道 id）；复合键族表用于调度状态
    for (const [key, members] of agent2apiFamilyMap()) {
        seen.add(key);
        families.push({
            key,
            members,
            accounts: members.reduce((sum, id) => sum + (accountCount.get(id) ?? 0), 0),
            /** 判定依据：单成员族是「独立渠道」，多成员族是「名称亲和」或「显式同上游」 */
            basis: familyBasisOf(members),
            /** 历史成员：已删除、但账本里仍有记录的渠道 id（只读展示） */
            historyMembers: []
        });
    }
    // 族表还没灌（服务刚起账号没同步完）时兜底按渠道 id 列独立条目，页面不留空白
    if (families.length === 0) {
        for (const id of accountCount.keys()) {
            families.push({ key: id, members: [id], accounts: accountCount.get(id) ?? 0, basis: '独立渠道', historyMembers: [] });
        }
    }
    // 历史成员：账本里出现过、当前已不存在的渠道 id（读不到账本就留空，主表照常）
    try {
        const liveIds = families.flatMap(item => item.members);
        const archived = await ledger.listArchivedProviders();
        const aliases = resolveProviderAliases(liveIds, archived);
        const keyOf = (id) => families.find(item => item.members.includes(id))?.key ?? id;
        const grouped = historyMembersByFamily(aliases, keyOf);
        for (const item of families) {
            item.historyMembers = grouped.get(item.key) ?? [];
        }
    } catch {
        // 账本读不到：历史成员留空，页面主表不受影响
    }
    return { at: Date.now(), families };
});

app.get('/api/router/accounts', async () => ({
    accounts: registry.state.accounts
}));

/**
 * 限制器配置（只读）：每个账号在网关里的生效条件组 + 当前判定。
 *
 * 数据来自 Router 已同步好的两份快照，不额外打网关、不写任何网关配置：
 * - 条件组取账号清单里的 `limiterGroups`（网关算好的生效组，含旧版配置与渠道缺省的推导）；
 * - 当前判定取余额快照里的 `limiterStates`（与条件组按位置对应）。
 * 两份快照周期不同，组数对不上时该行只显示配置、不显示读数（页面注明等下一轮）。
 *
 * 只读页，没有任何写入入口：改限制器仍回 Agent2API 网关。
 */
app.get('/api/router/limiters', async () => ({
    ...buildLimiterSnapshot(registry.limiterSnapshot()),
    dailyCallLimit: dailyCallLimit.status()
}));

/**
 * 手动刷新：强制把账号、模型、渠道目录、余额快照、连接数、图标从网关重拉一遍再返回。
 * 页面「同步」按钮调用，随后页面再拉各自的数据接口即可看到最新值。
 */
app.post('/api/router/refresh', async () => {
    await registry.forceRefresh();
    return {
        ok: true,
        models: registry.state.modelCatalog.counts,
        lastSyncAt: registry.state.lastSyncAt
    };
});

/**
 * 模型目录（独立接口，避免 5 秒轮询搬运全量模型）：
 * 按渠道分组的模型清单，含启停状态与能力位。
 */
app.get('/api/router/models', async () => ({
    catalog: registry.state.modelCatalog
}));

/**
 * 跨接入模型目录（只读）：接入层合并视图里的渠道 × 模型 + 池成员，供「公共知识库」页面用
 * （权重来源 / 能力补录 / 模型归类 / 排行榜补录 / AIHOT 在池高亮）。
 *
 * 与 /api/router/models 的区别：那个是 Agent2API 网关单家的目录（管理台「模型清单明细」页用），
 * 这里合并所有接入，每行带 accessId 与复合键 provider，另给裸 channelId 供查知识库 / 存配置。
 *
 * 口径约定（红线）：**展示用复合键，保存与知识库查询用裸渠道 id** ——
 * 复合键写进 visionEnabledProviders / contextLimits / modelAliases 不报错但静默失效，
 * 还会被「失效归类清理」当垃圾删掉。
 */
app.get('/api/router/catalog', async () => {
    const snapshot = accessHub.snapshot();
    const catalog = snapshot.modelCatalog ?? {};
    return {
        at: Date.now(),
        /** 合并视图的读数时刻：接入层每 5 秒刷新，页面可据此提示读数新旧 */
        refreshedAt: Number(snapshot.refreshedAt) || 0,
        pricing: catalog.pricing ?? { currency: 'cny', fxRate: null },
        /** 网关的全局推理档位表（不是按接入的；公共页面需要时直接用，别再拉一次网关目录） */
        reasoningLevels: registry.state.modelCatalog?.reasoningLevels ?? [],
        providers: catalog.providers ?? [],
        pools: snapshot.pools ?? []
    };
});

/**
 * 外部并发闸读数（只读）：哪些渠道受闸、入口当前处理中 / 上限、读数新不新鲜。
 * 只出数值与时刻，不含入口返回的其它内容（那里带入口的网关密钥）。
 */
app.get('/api/router/external-inflight', async () => externalInflight.status());

/**
 * 可用渠道读数（只读）：此刻有几条渠道能立刻接单，不排队。
 *
 * 口径：对**纯文本小请求**跑一次调度器探测（probe 模式），与真实选路共用同一套门卫
 * （渠道退避 / 处理中上限 / 外部并发闸 / 换号锁 / 条目停用与熔断 / 账号 8 道门 / 单号组就绪）。
 * 带图 / 带工具 / 大上下文请求会再少几条 —— 页面注明这个口径，别让人误读成「什么都接得住」。
 *
 * 探测**不改运行态**：不推进轮换游标、不选活跃号、不写换号锁、不占处理中（scheduler 的 probe 分支）。
 * 实测单次约 0.05 ms（19 渠道 / 20 条目 / 55 号），大屏 5 秒轮询的开销可忽略。
 *
 * 读数口径说明：正常梯队、候选梯队与备选梯队分开报，**分母也按梯队拆开** ——
 * 候选 / 备选渠道平时不参与选路（第二 / 第三梯队），只有前面的梯队接不住时才上场；
 * 若把它们算进正常梯队的分母，第一梯队永远填不满「可用 / 总数」，可用率还会被稀释。
 */
app.get('/api/router/availability', async () => {
    const config0 = config.routing ?? {};
    // 探测用空白小请求：只看「现在有没有人接」，不看大载荷能接多大的活
    const probeBody = {
        model: 'probe',
        messages: [{ role: 'user', content: '.' }],
        max_tokens: 16
    };
    const pools = accessHub.getPools();
    const accounts = accessHub.snapshot()?.accounts ?? [];

    const normal = scheduler.select({ pools, accounts, body: probeBody, probe: true, channelTier: TIER_NORMAL });
    const candidates = scheduler.select({ pools, accounts, body: probeBody, probe: true, channelTier: TIER_CANDIDATE });
    const backups = scheduler.select({ pools, accounts, body: probeBody, probe: true, channelTier: TIER_BACKUP });

    // 梯队名单：旧键 fallbackProviders 只做读取兼容，保存后统一写 candidateProviders（与调度器同口径）
    let candidateSource = config0.candidateProviders;
    if (!Array.isArray(candidateSource)) {
        candidateSource = config0.fallbackProviders;
    }
    if (!Array.isArray(candidateSource)) {
        candidateSource = [];
    }
    let backupSource = config0.backupProviders;
    if (!Array.isArray(backupSource)) {
        backupSource = [];
    }
    /** 候选名单为空时「候选梯队」这一轮等于没跑，别把它的 0 条当成「候选都挂了」 */
    const candidateConfigured = candidateSource.length > 0;
    /** 备选名单为空时同理：这一档没启用，别报 0 条 */
    const backupConfigured = backupSource.length > 0;

    /**
     * 分母：当前有账号的渠道数（按**渠道族**去重）。
     *
     * 两处必须按族去重，理由同一个：同一家上游的多个插件条目（trae / trae-cn、
     * codearts / codearts-plugin）共享同一份运行态 —— 同一时刻它们要么一起能用、
     * 要么一起被退避。逐个成员数会把一条渠道数成两条，「可用 / 总数」就虚高了。
     *
     * 分母也不能用 channelState.snapshot()：它只含「已经流过量的渠道」（stateOf 按需建状态），
     * 冷渠道压根不在里面，会算出「可用比总数还大」的假数。
     */
    const familyMap = accessHub.familyMap();
    const providers = new Set();
    for (const account of accounts) {
        if (account?.provider) {
            providers.add(familyKeyOf(account.provider, familyMap));
        }
    }

    // 梯队归属：与调度器同一份判据（shared/channelTier.js）。族键剥接入前缀后再判，
    // 名单写的是裸渠道 id（写基名也能覆盖插件条目）；名单重复写时按候选算（靠前先接单）。
    const tierGate = buildChannelTierGate({
        candidateProviders: candidateSource,
        backupProviders: backupSource
    });
    const tierOfFamily = (family) => tierGate.tierOf(rawChannelIdOf(family));

    /** 分子也按族去重：一族里两个成员同时可用只算一条渠道 */
    const familyOfProvider = (provider) => familyKeyOf(provider, familyMap);
    const availableFamilies = new Set((normal?.providers ?? []).map(item => familyOfProvider(item.provider)));
    const candidateFamilies = new Set((candidates?.providers ?? []).map(item => familyOfProvider(item.provider)));
    const backupFamilies = new Set((backups?.providers ?? []).map(item => familyOfProvider(item.provider)));

    /**
     * 三档分母各自拆开：正常梯队的分母只数正常族，候选 / 备选各报
     * 「该梯队此刻能接几条 / 该梯队有账号几条」。三档禁止相加。
     */
    const tierCounts = summarizeTiers({
        families: providers,
        tierOf: tierOfFamily,
        normalAvailable: availableFamilies,
        candidateAvailable: candidateFamilies,
        backupAvailable: backupFamilies
    });

    return {
        ok: true,
        at: Date.now(),
        /** 口径说明（页面直接展示，避免读成「所有载荷都接得住」） */
        basis: '纯文本小请求',
        /** 正常梯队（第一梯队）：此刻能接单的渠道数 / 属于正常梯队且有账号的渠道数 */
        available: tierCounts.normal.available,
        total: tierCounts.normal.total,
        /** 正常梯队能接单的渠道清单（按调度顺序，第一条就是现在真会打的那条） */
        providers: (normal?.providers ?? []).map(item => item.provider),
        /** 正常梯队的淘汰原因（渠道级 + 成员级），页面「为什么只剩 N 条」用 */
        rejected: normal?.rejected ?? [],
        dropped: normal?.dropped ?? [],
        /** 候选梯队（第二梯队）：只有正常渠道接不住时才上场；单独报可用 / 分母，不与上面相加 */
        candidates: {
            configured: candidateConfigured,
            available: tierCounts.candidate.available,
            total: tierCounts.candidate.total,
            providers: candidateConfigured ? (candidates?.providers ?? []).map(item => item.provider) : [],
            rejected: candidateConfigured ? (candidates?.rejected ?? []) : [],
            dropped: candidateConfigured ? (candidates?.dropped ?? []) : []
        },
        /** 备选梯队（第三梯队）：正常与候选渠道都接不住时才上场；单独报可用 / 分母 */
        backups: {
            configured: backupConfigured,
            available: tierCounts.backup.available,
            total: tierCounts.backup.total,
            providers: backupConfigured ? (backups?.providers ?? []).map(item => item.provider) : [],
            rejected: backupConfigured ? (backups?.rejected ?? []) : [],
            dropped: backupConfigured ? (backups?.dropped ?? []) : []
        },
        /** 本轮按第几档算的（上下文 / 输出都没超小档时为起步档，页面上能对上调度口径） */
        tier: normal?.tier ?? null,
        /**
         * 逐条表（一族一行）：大屏「可用渠道」表格用。
         * 行数 = 全部有账号族（含候选 / 备选），比正常梯队的分母多 —— 表格要能看到
         * 后备梯队此刻能不能接、接不了卡在哪；分子分母口径以三档汇总为准。
         */
        rows: buildAvailabilityRows({
            normal,
            candidates,
            backups,
            families: providers,
            familyMap,
            candidateConfigured,
            backupConfigured
        })
    };
});


/**
 * 单号组对账计划（只读）：池组名单 + 目标组明细 + 待建 / 待改 / 多出。
 * 真写走 POST /api/router/groups/apply。
 */
app.get('/api/router/groups/plan', async () => registry.getGroupPlan());

/**
 * 排序页用的「每百万 token 参考价」：按输入输出各 1000 token 折算，只做横向比价。
 * 未定价返回 null（页面显示「未定价」，不拿 0 冒充）。
 */
function rankingPriceOf(provider, model) {
    const pricing = accessHub.entryPricing(provider, model);
    if (!pricing) {
        return null;
    }
    const result = estimateRequestCost({
        pricing,
        catalogPricing: accessHub.catalogPricing(),
        inputTokens: 1000,
        outputTokens: 1000
    });
    if (!result) {
        return null;
    }
    return Math.round(result.perMillion * 10000) / 10000;
}

/**
 * 模型排序明细：池里全部「渠道 × 模型」的排序键快照，按调度器口径排好序。
 * 排序键实现（打分、渠道顺位、跨渠道比较器）直接复用 channelOrder.js，
 * 与调度器同一个函数、同一份池数据，两边不会对不上；
 * 跨渠道的粘性 / 处理中 / 最久没服务是运行时值，本接口不含。
 */
app.get('/api/router/ranking', async () => {
    const routing = config.routing ?? {};
    const capability = routing.modelCapability && typeof routing.modelCapability === 'object' && !Array.isArray(routing.modelCapability)
        ? routing.modelCapability
        : {};
    const aliases = routing.modelAliases && typeof routing.modelAliases === 'object' && !Array.isArray(routing.modelAliases)
        ? routing.modelAliases
        : {};
    const pools = accessHub.getPools();
    const priorityMode = String(routing.channelPriorityMode ?? 'capAsc') === 'capDesc' ? 'capDesc' : 'capAsc';
    const now = Date.now();
    // 选号策略与账号摘要：排名页每行挂「这个条目下按调度口径排好的账号清单」。
    // 只读：游标用 peekCursor，不推进；门卫与调度器同一批函数（冷却 / 可路由 / 号×模型）。
    const accountPickMode = String(routing.accountPickMode ?? 'cursor') === 'expiry' ? 'expiry' : 'cursor';
    const creditExpiryFreshSec = Number(routing.creditExpiryFreshSec ?? 3600);
    const hubAccountById = new Map((accessHub.snapshot().accounts ?? []).map(account => [account.id, account]));
    // 梯队名单：配置里的渠道族键；排名页每行带 candidate / backup 标记，页面加「候选」「备选」徽章——
    // 候选是第二梯队（正常渠道能接时它不参与），备选是第三梯队（正常与候选都接不住时才上场）。
    // 旧键 fallbackProviders 只做读取兼容，保存后统一写 candidateProviders。
    let rankingCandidateList = routing.candidateProviders;
    if (!Array.isArray(rankingCandidateList)) {
        rankingCandidateList = routing.fallbackProviders;
    }
    const rankingBackupList = Array.isArray(routing.backupProviders) ? routing.backupProviders : [];
    let rankingFamilyMap = null;
    if (rankingCandidateList.length > 0 || rankingBackupList.length > 0) {
        const allIds = [];
        for (const pool of pools) {
            for (const member of pool.members ?? []) {
                allIds.push(rawChannelIdOf(member.provider));
            }
        }
        rankingFamilyMap = channelFamiliesOf(allIds);
    }
    // 梯队判据与调度器同一份（shared/channelTier.js）：候选优先于备选
    const rankingTierGate = buildChannelTierGate({
        candidateProviders: rankingCandidateList,
        backupProviders: rankingBackupList,
        familyMap: rankingFamilyMap
    });
    /** 该条目是不是候选渠道（与调度器的候选梯队门同一份判据：允许名单写基名覆盖插件条目）。 */
    const isCandidateProvider = (provider) => rankingTierGate.tierOf(rawChannelIdOf(provider)) === TIER_CANDIDATE;
    /** 该条目是不是备选渠道（第三梯队）。 */
    const isBackupProvider = (provider) => rankingTierGate.tierOf(rawChannelIdOf(provider)) === TIER_BACKUP;

    /** 账号为什么不能选（空串 = 可选）；文案与账号页的门卫口径一致。 */
    function accountBlockTextOf(account, provider, model) {
        const reason = channelState.accountBlockReason(account, now);
        if (reason === 'disabled') {
            return '已停用';
        }
        if (reason === 'noCredentials') {
            return '凭证缺失';
        }
        if (reason === 'needsRelogin') {
            return '要重登';
        }
        if (reason === 'expired') {
            return '凭证过期';
        }
        if (reason === 'gatewayCooling') {
            return '网关冷却中';
        }
        if (reason === 'localCooldown') {
            return '本侧冷却中';
        }
        if (reason === 'missing') {
            return '账号不存在';
        }
        if (!accessHub.isAccountRoutable(account)) {
            const limitedReason = account.limitedReason ?? account.lastError ?? '';
            if (limitedReason === 'balance') {
                return '余额受限';
            }
            if (limitedReason === 'balanceRange') {
                if (account.balanceRange && account.balanceRange.unknown === true) {
                    return '区间限制·读数异常跳过';
                }
                return '区间限制·攒分中';
            }
            if (limitedReason === 'dailyCallLimit') {
                return '达今日调用上限';
            }
            if (limitedReason === 'cooldown') {
                return '冷却中';
            }
            if (limitedReason === 'gateway') {
                return '网关限流';
            }
            return '不可路由';
        }
        if (gatewayModelLimitUntil(account, model, now) > 0) {
            return '号 × 模型被网关限流';
        }
        if (accessHub.isAccountModelBlocked(account.id, model, provider)) {
            return '号 × 模型被拦';
        }
        return '';
    }

    /** 一个条目下挂的账号摘要：本模型已挂的号按选号策略排前，渠道里其余号排后并标「未挂到本模型」。 */
    function accountRowsOf(member) {
        const attachedIds = Array.isArray(member.accounts) ? member.accounts : [];
        const attachedSet = new Set(attachedIds);
        // 渠道全部账号（含没挂进本模型成员清单的号）：展开表要列全，未挂的标出来（调度不会选）
        const channelIds = [];
        for (const account of hubAccountById.values()) {
            if (account.provider === member.provider) {
                channelIds.push(account.id);
            }
        }
        const stateKey = isCompositeChannelKey(member.provider) ? member.provider : channelKeyOf('agent2api', member.provider);
        const state = channelState.stateOf(stateKey);
        const attachedAccounts = attachedIds.map(id => hubAccountById.get(id)).filter(Boolean);
        const cursorStart = attachedAccounts.length > 0 ? channelState.peekCursor(stateKey) % attachedAccounts.length : 0;
        const orderedAttached = orderAccountsForPick(attachedAccounts.map(account => account.id), hubAccountById, {
            mode: accountPickMode,
            freshSec: creditExpiryFreshSec,
            cursorStart,
            now
        });
        // 没挂进本模型成员清单的号不在挑选序列里，按同一选号策略排在已挂号之后
        const unattachedIds = channelIds.filter(id => !attachedSet.has(id));
        const orderedUnattached = orderAccountsForPick(unattachedIds, hubAccountById, {
            mode: accountPickMode,
            freshSec: creditExpiryFreshSec,
            cursorStart: 0,
            now
        });
        const orderedIds = [...orderedAttached, ...orderedUnattached];
        if (orderedIds.length === 0) {
            return [];
        }
        return orderedIds.slice(0, 60).map((id, index) => {
            const account = hubAccountById.get(id);
            const attached = attachedSet.has(id);
            const soonest = soonestCreditExpiry(account.usage, now);
            const blockReason = attached
                ? accountBlockTextOf(account, member.provider, member.model)
                : '未挂到本模型';
            const egress = egressOf(account);
            return {
                id,
                name: account.name ?? account.id,
                // 未挂到本模型的号不在挑选序列里，顺序留空（页面显示 —）
                pickOrder: attached ? index + 1 : null,
                attached,
                active: attached && id === state.activeAccountId,
                enabled: account.enabled !== false,
                needsRelogin: account.needsRelogin === true,
                credentialExpiresAt: Number(account.expiresAt) || 0,
                limitedReason: account.limitedReason ?? account.lastError ?? '',
                blockedSource: account.blockedSource ?? '',
                // 这个号走哪个出口（direct / host:port）：锁号作用域=渠道+出口时按它分桶
                egress: egress.key,
                egressLabel: egress.label,
                balance: account.balance
                    ? {
                        remaining: account.balance.remaining ?? null,
                        unit: account.balance.unit ?? '',
                        unlimited: account.balance.unlimited === true
                    }
                    : null,
                creditExpiryAt: soonest ? soonest.at : null,
                creditExpirySource: soonest ? soonest.source : '',
                selectable: attached && blockReason === '',
                blockReason
            };
        });
    }
    // 尝试顺序（渠道家底口径，冠军表用）：按渠道内最小启用模型的上下文 / 输出规格档从小到大编号。
    // 调度器真实选路按「本单可服务条目」取最小档（scheduler 传 canServe，2026-12-09 起），
    // 明细页按模型分组展示各条目自己的档位顺位；渠道家底顺位保留在冠军表与行悬停里作对照。
    const channelOrders = computeChannelOrders(
        pools,
        (provider, model) => accessHub.isModelEnabled(provider, model) !== false
    );
    // 池下标：老口径（capDesc）里只在模型评分等全平后才比
    const providerOrder = new Map();
    pools.forEach((pool, index) => {
        for (const member of pool.members ?? []) {
            if (!providerOrder.has(member.provider)) {
                providerOrder.set(member.provider, index);
            }
        }
    });
    // 渠道账号总数：排名页「账号」列与展开表头用（渠道全部账号，不只本模型成员清单里挂的号）
    const channelAccountCountByProvider = new Map();
    for (const account of hubAccountById.values()) {
        const key = String(account.provider ?? '');
        channelAccountCountByProvider.set(key, (channelAccountCountByProvider.get(key) ?? 0) + 1);
    }
    const rows = [];
    const memberByKey = new Map();
    for (const pool of pools) {
        for (const member of pool.members ?? []) {
            const order = providerOrder.get(member.provider);
            const orderInfo = channelOrders.get(member.provider);
            memberByKey.set(`${member.provider}\u0000${member.model}`, member);
            // 来源判定先取出来：模型评分与扣分小字共用同一次查询，页面口径与调度一致
            const channelId = rawChannelIdOf(member.provider);
            const route = routeVerdictOf(channelId, member.model);
            const capScore = capabilityScoreOf(channelId, member.model, capability, aliases);
            // 来源扣分（按比例算出实际扣掉的分）：没基础分（其他组）时置空，页面不显示小字
            const capPenalty = capScore === null
                ? null
                : capabilityPenaltyOf(channelId, member.model, capability, aliases);
            // 实测健康分原始读数：observed 列展示用它，observedMeasured（是否已有非中性实测）也从它判
            const observedInfo = metrics.scoreOf(channelId, member.model);
            rows.push({
                poolId: pool.id,
                poolName: pool.name,
                provider: member.provider,
                model: member.model,
                capScore,
                // 扣前基础分：排行页悬停要写「基础分 − 扣分 = 扣后分」，前端直接相减会有浮点尾数
                capBase: capScore === null ? null : Math.round((capScore + capPenalty) * 10) / 10,
                capPenalty,
                observed: observedInfo,
                observedRank: observedRankOf(metrics, routing, channelId, member.model),
                // 跨档质量兜底用：该条目是否已有非中性实测（样本达标）；中性不让位也不越档
                observedMeasured: Number.isFinite(Number(observedInfo?.score)) && observedInfo?.neutral !== true,
                official: officialnessOf(channelId, member.model),
                route: route,
                pricePerMillion: rankingPriceOf(member.provider, member.model),
                maxTier: Number(member.maxTier) || 0,
                contextTokens: Number(member.capabilities?.maxInputTokens) || 0,
                outputTokens: Number(member.capabilities?.maxOutputTokens) || 0,
                gatewayOrder: Number(member.gatewayOrder) || 0,
                channelOrder: orderInfo?.tier ?? null,
                channelMinTier: orderInfo?.minTier ?? null,
                channelMinContext: orderInfo?.minContext ?? null,
                channelMinOutput: orderInfo?.minOutput ?? null,
                poolOrder: Number.isInteger(order) ? order : null,
                enabled: accessHub.isModelEnabled(member.provider, member.model),
                // 候选渠道：正常渠道繁忙时接的第二梯队；页面据此加「候选」徽章
                candidate: isCandidateProvider(member.provider),
                // 备选渠道：正常与候选渠道都接不住时接的第三梯队；页面据此加「备选」徽章
                backup: isBackupProvider(member.provider),
                // 渠道账号总数（展开表列渠道全部账号）；accountAttachedCount = 挂在本模型成员清单里的号数
                accountCount: channelAccountCountByProvider.get(member.provider) ?? 0,
                accountAttachedCount: (Array.isArray(member.accounts) ? member.accounts : [])
                    .filter(id => hubAccountById.has(id)).length,
                // 展开子表用：已挂号按选号策略排前 + 渠道里未挂的号排后（只读快照）
                accountRows: accountRowsOf(member)
            });
        }
    }
    // 模型内批次（只作对照）：同一原始模型 id 一组，组内按条目规格档去重升序编号（1 起，无规格排最后）。
    // 档位档级从启用条目取：停用条目不参与编档级（有匹配档级就沿用，没有排最后）。
    // 调度器不读这个数，页面悬停里当参考；明细行的排序第一键用渠道家底顺位（与冠军表、调度器同一份 channelOrders）。
    const modelGroups = new Map();
    for (const row of rows) {
        if (!modelGroups.has(row.model)) {
            modelGroups.set(row.model, []);
        }
        modelGroups.get(row.model).push(row);
    }
    for (const groupRows of modelGroups.values()) {
        const levels = [...new Set(groupRows.filter(item => item.enabled).map(item => item.maxTier).filter(tier => tier > 0))]
            .sort((left, right) => left - right);
        const orderOf = new Map(levels.map((level, index) => [level, index + 1]));
        const lastOrder = levels.length + 1;
        for (const row of groupRows) {
            row.attemptOrder = orderOf.get(row.maxTier) ?? lastOrder;
            // 比较器第一键：渠道家底顺位（渠道内最小启用模型的规格档）；调度器真实选路按「本单可服务条目」
            // 取最小档，大请求排除小档条目后顺位可能变
            row.tier = row.channelOrder;
        }
    }

    // 排序：明细视图按模型分组（跨模型比不出「这个模型先打谁」）——
    // 模型名升序分节，节内用与调度器同一个比较器：尝试顺序（渠道家底顺位，含健康分越档兜底）
    // → 模型评分 → 实测健康分 → 官方来源 → 规格档 / 上下文 / 输出 → 渠道名。
    // capDesc 老口径节内退回模型评分打头（比较器自动切，尝试顺序键跳过）。
    const rowsCompareCtx = {
        mode: priorityMode,
        costMode: 'off',
        useObserved: routing.useObservedMetrics !== false,
        healthCrossTierGap: Number(routing.healthCrossTierGap ?? 30)
    };
    rows.sort((left, right) => {
        if (left.model !== right.model) {
            return left.model.localeCompare(right.model);
        }
        return compareChannelCandidates(left, right, rowsCompareCtx);
    });
    // 名次按全量排序定死：前端搜索过滤后仍显示全量名次，不重新编号
    rows.forEach((row, index) => {
        row.rank = index + 1;
    });

    // 跨渠道冠军：每个渠道按「渠道内条目排序」挑代表（与调度器挑条目同一口径：
    // 模型评分 → 实测健康分 → 官方性 → 规格档 → 上下文 → 输出 → 网关顺序）。
    // 不再依赖明细行全局排序——明细行现在按模型分组排，跨模型全局序里取「每渠道第一个启用行」会挑错代表。
    /** 渠道内代表条目比较：true = left 比 right 更该当代表（与 scheduler 渠道内 ranked 排序同口径）。 */
    const entryBetter = (left, right) => {
        const leftCap = left.capScore ?? -1;
        const rightCap = right.capScore ?? -1;
        if (leftCap !== rightCap) {
            return leftCap > rightCap;
        }
        if (left.observedRank !== right.observedRank) {
            return left.observedRank > right.observedRank;
        }
        if (left.official !== right.official) {
            return left.official > right.official;
        }
        if (left.maxTier !== right.maxTier) {
            return left.maxTier < right.maxTier;
        }
        if (left.contextTokens !== right.contextTokens) {
            return left.contextTokens < right.contextTokens;
        }
        if (left.outputTokens !== right.outputTokens) {
            return left.outputTokens < right.outputTokens;
        }
        return left.gatewayOrder < right.gatewayOrder;
    };
    const repByProvider = new Map();
    for (const row of rows) {
        if (!row.enabled) {
            continue;
        }
        const current = repByProvider.get(row.provider);
        if (!current || entryBetter(row, current)) {
            repByProvider.set(row.provider, row);
        }
    }
    // 族表用接入层那份（复合键）：两家接入的渠道都在里面
    const hubFamilies = accessHub.familyMap();
    const champions = [];
    for (const row of repByProvider.values()) {
        const member = memberByKey.get(`${row.provider}\u0000${row.model}`);
        const accounts = Array.isArray(member?.accounts) ? member.accounts : [];
        // channelState 的键是复合键：Agent2API 的裸渠道 id 先拼上接入前缀，其它的原样用
        const stateKey = isCompositeChannelKey(row.provider) ? row.provider : channelKeyOf('agent2api', row.provider);
        const state = channelState.stateOf(stateKey);
        // 粘性档与 scheduler 同口径：活跃号能服务该条目 = 0；没活跃号 = 1；
        // 活跃号接不了但渠道处理中清零且换号锁空闲 = 2；其余 = 暂不可选（null）
        let sticky = null;
        if (state.activeAccountId && accounts.includes(state.activeAccountId)) {
            sticky = 0;
        } else if (!state.activeAccountId) {
            sticky = 1;
        } else if (state.inFlight === 0 && !channelState.isSwitchLocked(stateKey, now)) {
            sticky = 2;
        }
        champions.push({
            provider: row.provider,
            model: row.model,
            capScore: row.capScore,
            capBase: row.capBase,
            capPenalty: row.capPenalty,
            observed: row.observed,
            observedRank: row.observedRank,
            // 跨档质量兜底用：代表条目是否已有非中性实测（中性不让位也不越档）
            observedMeasured: row.observedMeasured === true,
            official: row.official,
            route: row.route,
            pricePerMillion: row.pricePerMillion,
            tier: row.channelOrder,
            channelOrder: row.channelOrder,
            channelMinTier: row.channelMinTier,
            channelMinContext: row.channelMinContext,
            channelMinOutput: row.channelMinOutput,
            poolOrder: row.poolOrder,
            sticky,
            inFlight: state.inFlight,
            lastServedAt: state.lastServedAt,
            activeAccountId: state.activeAccountId,
            /**
             * 族键与成员：inFlight / lastServedAt / activeAccountId 是**族级**读数
             * （同族的 raccoon 与 raccoon-plugin 两行会显示同一个活跃号与处理中数），
             * 页面据此打「族」标，避免被当成数据重复
             */
            familyKey: familyKeyOf(stateKey, hubFamilies),
            members: hubFamilies.get(familyKeyOf(stateKey, hubFamilies)) ?? [stateKey]
        });
    }
    // 跨渠道排序：与调度器共用同一个比较器（尝试顺序〔渠道家底口径，含健康分越档兜底〕
    // → 模型评分 → 实测健康分 → 官方性 → 粘性 → 处理中 → 最久没服务 → 渠道名）
    const compareCtx = {
        mode: priorityMode,
        costMode: 'off',
        useObserved: routing.useObservedMetrics !== false,
        healthCrossTierGap: Number(routing.healthCrossTierGap ?? 30)
    };
    champions.sort((left, right) => compareChannelCandidates(left, right, compareCtx));
    champions.forEach((item, index) => {
        item.rank = index + 1;
    });

    return {
        at: now,
        pools: pools.length,
        rows,
        champions,
        mode: compareCtx.mode,
        // 选号策略：页面账号子表的「挑选顺序」按它排（cursor / expiry），与调度器同一份
        accountPickMode,
        creditExpiryFreshSec,
        // 跨档越档阈值：页面口径横幅展示（0 = 关闭越档）
        healthCrossTierGap: compareCtx.healthCrossTierGap
    };
});

/**
 * 模型归类（只读，供面板消耗小账等外部页面套用同一口径）：
 *   - 入参 pairs = 「provider|模型名」清单（逗号分隔；provider 可空写「|模型名」，只按知识库判）；
 *   - 出参 groups[原名] = { key, label, vendor, matched }，key/label/口径与模型能力页完全同一个
 *     resolveModelGroup：架构师 modelAliases 优先 → 通配条 → 知识库（认得出归家族行）→ 认不出独立成行；
 *   - 纯函数无副作用，GET 放行（本机读接口不过 Bearer），解析失败的单条按独立行返回、不整单报错。
 */
app.get('/api/router/model-groups', async (request) => {
    const routing = config.routing ?? {};
    const aliases = routing.modelAliases && typeof routing.modelAliases === 'object' && !Array.isArray(routing.modelAliases)
        ? routing.modelAliases
        : {};
    // 原名 → 归类行：同名模型跨渠道归同一行时只算一次（归类按渠道×模型，这里展示按模型名聚合）
    const groups = {};
    const raw = String(request.query?.pairs ?? '');
    const seen = new Set();
    for (const pair of raw.split(',')) {
        const sep = pair.indexOf('|');
        const provider = sep >= 0 ? pair.slice(0, sep) : '';
        const model = sep >= 0 ? pair.slice(sep + 1) : pair;
        const name = String(model ?? '').trim();
        if (!name || seen.has(name)) {
            continue;
        }
        seen.add(name);
        const resolved = resolveModelGroup(provider.trim(), name, aliases);
        groups[name] = {
            key: resolved.key,
            // 展示名：知识库认得出的用官方版本号（DeepSeek-V4.1-Flash-1017），认不出的维持原样
            label: resolved.meta?.version ?? name,
            vendor: resolved.meta?.vendor ?? null,
            matched: resolved.meta != null
        };
    }
    return { at: Date.now(), groups };
});

/**
 * 单号组真写：把 dry-run 计划里的待建 / 待改组写到网关。
 * 建组 revision 是常量（revision(None)），不会因别的组变动 409；只碰 a2a-acct-*。
 */
app.post('/api/router/groups/apply', async () => registry.applyGroups());

/**
 * 池组成员管理：加 / 移出模型（写网关池组名单，别的字段不动）。
 * 加模型自动补建它的单号组；移出自动清掉遗留组。
 */
app.post('/api/router/pool/models', async (request) => registry.updatePoolModel(request.body ?? {}));

/**
 * 清理多余单号组：只删网关里已不在对账目标中的 a2a-acct-* 组。
 * 执行前强制重拉池组重算计划，删除逐组用当次 revision（详见 registry.cleanupExtraGroups）。
 */
app.post('/api/router/groups/cleanup-extras', async () => registry.cleanupExtraGroups());

/**
 * 策略配置读写：GET 取当前值；PUT 与内存合并后写 MySQL，成功后原地生效。
 * 数据库恢复时 GET 会自动重新读库，切回 mysql 真源。
 * 档位变了立刻重算对账计划（rank / 计划条数跟着变）。
 */
app.get('/api/router/config', async () => {
    // 库恢复后切回真源：与后台巡检同一个入口（顺带补建接入适配器，光 assign 配置补不回来）
    try {
        await recoverRoutingConfig('页面刷新');
    } catch (error) {
        logLine('config', `配置恢复失败（页面刷新）：${error?.message || String(error)}`);
    }
    const connected = await routingStore.ping();
    return {
        // access 里可能有管理密码文件路径等本机敏感项，出口统一脱敏
        routing: { ...config.routing, access: publicAccessOf(config.routing.access) },
        source: configSource,
        db: routingStore.info(connected),
        gateway: {
            baseUrl: config.gateway.baseUrl,
            apiKeyFile: config.gateway.apiKeyFile,
            dbFile: config.gateway.dbFile
        },
        sync: config.sync,
        listen: config.listen
    };
});

/**
 * 对外模型自动拼装预览（「对外模型」页右卡用）：
 * 按池成员现算 id / 名字（publicModelIdentity，与 /v1/models 同口径），
 * 附参与的家族明细与页面配置值叠加后的最终下发结果。
 */
app.get('/api/router/public-model', async () => {
    const pools = accessHub.getPools();
    const members = [];
    for (const pool of Array.isArray(pools) ? pools : []) {
        for (const member of pool.members ?? []) {
            members.push(member);
        }
    }
    const includeFlagship = config.routing.publicModelIncludeFlagship === true;
    const auto = buildPublicModelIdentity(members, {
        aliases: config.routing.modelAliases,
        includeFlagship
    });
    const customId = String(config.routing.publicModelId ?? '').trim();
    const customName = String(config.routing.publicModelName ?? '').trim();
    return {
        auto,
        configured: {
            id: customId,
            name: customName,
            includeFlagship
        },
        effective: {
            id: customId || auto.id,
            name: customName || auto.name
        }
    };
});

app.put('/api/router/config', async (request, reply) => {
    const body = request.body ?? {};
    const patch = body.routing ?? body;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        reply.code(400).send({ error: '配置格式不对：routing 必须是对象' });
        return;
    }

    // 页面按分区提交，先与内存里的当前配置合并，避免把别的分区重置成默认值。
    if (patch.dailyCallLimit !== undefined) {
        const checkedDaily = validateDailyCallLimitInput(patch.dailyCallLimit);
        if (!checkedDaily.ok) {
            reply.code(400).send({ error: checkedDaily.error });
            return;
        }
    }

    // access 只允许走 PUT /api/router/access 的开关入口：这里即使前端带了 access 也忽略，
    // 否则脱敏后的 access（没有密码文件路径）会把真配置覆盖回默认值。
    const merged = { ...config.routing, ...patch, access: config.routing.access };
    try {
        const saved = await routingStore.save(merged, body.revision);
        Object.assign(config.routing, saved.routing);
        configSource = 'mysql';
        // 留一版快照：保存是把三张表整份重写，旧值当场没了，回滚只能靠快照（写失败内部吞掉）
        await recordConfigSnapshot(config, saved.routing, saved.revision, 'panel', '页面保存');
        logLine('config', `策略已保存到 MySQL（revision ${saved.revision}）：并发 ${saved.routing.maxInFlightPerChannel} / 对外规格 ${saved.routing.publicModelMaxInputTokens}/${saved.routing.publicModelMaxOutputTokens} / ${saved.routing.tiers.length} 档`);
        await registry.syncRoutingGroups();
        return {
            ok: true,
            routing: publicRouting(),
            source: configSource,
            db: routingStore.info(true)
        };
    } catch (error) {
        sendSaveError(reply, error);
    }
});

/**
 * 文件组配置（sync / ledger / archive / externalInflight 等）读写。
 *
 * 这些键存在 router_app_setting 表里，优先级 DEFAULTS < config.json < 库覆盖：
 * - GET  取全部可改项（schema + 当前生效值 + 是否被库覆盖）；
 * - PUT  校验后写库，并立刻写进内存 config —— 定时任务每轮现读 config，保存即生效；
 * - POST reset 删掉库里的覆盖行，把内存值恢复成 config.json 的值（没有就回到出厂默认）。
 *
 * 只认 schema 里登记过、且 scope 为 file 的键；routing 组仍走 /api/router/config。
 */
app.get('/api/router/app-config', async () => listAppSettings(config, appOverrides));

app.put('/api/router/app-config', async (request, reply) => {
    const body = request.body ?? {};
    const key = String(body.key ?? '').trim();
    if (!key) {
        reply.code(400).send({ error: '缺少配置键' });
        return;
    }
    if (!Object.hasOwn(body, 'value')) {
        reply.code(400).send({ error: '缺少配置值' });
        return;
    }
    const saved = await saveAppSetting(config, key, body.value);
    if (!saved.ok) {
        reply.code(400).send({ error: saved.message });
        return;
    }
    // 内存同步：定时任务每轮现读 config，写进内存后下一轮就按新值排
    applyPath(config, key, saved.value);
    appOverrides[key] = saved.value;
    const item = SCHEMA_BY_KEY.get(key);
    logLine('config', `配置项已保存：${key} = ${JSON.stringify(saved.value)}（${item?.applyMode ?? 'hot'}）`);
    return {
        ok: true,
        key,
        value: saved.value,
        // 生效方式：hot = 保存即生效；next-run = 下一轮任务生效；restart = 要重启服务
        applyMode: item?.applyMode ?? 'hot'
    };
});

app.post('/api/router/app-config/reset', async (request, reply) => {
    const body = request.body ?? {};
    const key = String(body.key ?? '').trim();
    if (!key) {
        reply.code(400).send({ error: '缺少配置键' });
        return;
    }
    const item = SCHEMA_BY_KEY.get(key);
    if (!item) {
        reply.code(400).send({ error: `未知配置键：${key}` });
        return;
    }
    // routing 组存在 router_setting 表，恢复默认要走 /api/router/config 的保存流程
    if (item.scope === 'routing') {
        reply.code(400).send({ error: `${key} 属于路由配置，请走 /api/router/config 保存` });
        return;
    }
    const reset = await resetAppSetting(config, key);
    if (!reset.ok) {
        reply.code(400).send({ error: reset.message });
        return;
    }
    delete appOverrides[key];
    // 恢复成「config.json 的值」：重新 loadConfig 拿一份干净配置，读该键的值写回内存
    const clean = loadConfig();
    const fileValue = readPath(clean, key);
    if (fileValue === undefined) {
        // config.json 没配这一项：按 schema 默认值回填（loadConfig 已含 DEFAULTS，走不到这里时兜底）
        applyPath(config, key, reset.value);
    } else {
        applyPath(config, key, fileValue);
    }
    logLine('config', `配置项已恢复默认：${key}`);
    return { ok: true, key, value: readPath(config, key), applyMode: item.applyMode };
});

/**
 * 配置变更历史与回滚。
 *
 * - GET  /api/router/config/history?limit=50  历史列表（不含快照本体）
 * - GET  /api/router/config/history/:id       某一版的完整快照
 * - POST /api/router/config/rollback {id}     把某一版重新保存一次（强制覆盖当前配置）
 *
 * 回滚不带 revision 乐观锁：用户点回滚就是要覆盖，带上当前版本反而会因并发改动失败。
 * 回滚后同步内存 routing、记一版 rollback 快照、重算路由组。
 */
app.get('/api/router/config/history', async (request) => listConfigHistory(config, request.query?.limit));

app.get('/api/router/config/history/:id', async (request, reply) => {
    const id = Number(request.params?.id);
    if (!Number.isInteger(id) || id <= 0) {
        reply.code(400).send({ error: '历史版本 id 不合法' });
        return;
    }
    const snapshot = await getConfigSnapshot(config, id);
    if (!snapshot) {
        reply.code(404).send({ error: '没有这一版配置' });
        return;
    }
    // 快照存的是整份 routing（access 里有管理密码文件路径等本机敏感项）：
    // 对外与 GET /api/router/config 同一口径脱敏；回滚走库里的原始快照，不受影响
    return {
        ...snapshot,
        routing: { ...snapshot.routing, access: publicAccessOf(snapshot.routing.access) }
    };
});

app.post('/api/router/config/rollback', async (request, reply) => {
    const body = request.body ?? {};
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) {
        reply.code(400).send({ error: '缺少要回滚的历史版本 id' });
        return;
    }
    const snapshot = await getConfigSnapshot(config, id);
    if (!snapshot) {
        reply.code(404).send({ error: '没有这一版配置' });
        return;
    }
    try {
        // 不带 expectedRevision：回滚是强制覆盖
        const saved = await routingStore.save(snapshot.routing);
        Object.assign(config.routing, saved.routing);
        configSource = 'mysql';
        await recordConfigSnapshot(config, saved.routing, saved.revision, 'rollback', `回滚到第 ${id} 版（原 revision ${snapshot.revision}）`);
        logLine('config', `配置已回滚到第 ${id} 版（新 revision ${saved.revision}）`);
        await registry.syncRoutingGroups();
        return { ok: true, revision: saved.revision };
    } catch (error) {
        // 回滚是强制覆盖（不带 expectedRevision），不会撞版本冲突；校验与库故障出口与其它保存接口一致
        sendSaveError(reply, error);
    }
});

/**
 * 接入（三块业务里的「接入」层）：开关与只读观测。
 *
 * - GET  /api/router/access           两块接入的开关、连接参数（密钥掩码）、健康与规模读数
 * - PUT  /api/router/access           只改开关（写 routing.access，走 routingStore 唯一真源）
 * - GET  /api/router/access/zcode2api  zcode2api 的账号池与按模型额度（只读它的库）
 * - GET  /api/router/access/channels   各接入的渠道清单（复合键 + 标签，页面标签按接入隔离用）
 *
 * 密钥永远不出明文：GET 只回掩码（前 4 + 后 6），页面「已配置 / 未配置」按它判。
 */
app.get('/api/router/access', async () => {
    const access = config.routing?.access ?? {};
    const z2a = access.zcode2api ?? {};
    /** zcode2api 健康：网关与控制台各探一次，任一不通都算不健康（不阻塞返回） */
    const probe = async (url, scope) => {
        if (!url) {
            return { ok: false, scope, error: '未配置地址' };
        }
        try {
            const response = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(3000) });
            const body = await response.json().catch(() => ({}));
            return {
                ok: response.ok && body?.ok === true,
                scope,
                version: String(body?.version ?? ''),
                error: response.ok ? '' : `HTTP ${response.status}`
            };
        } catch (error) {
            return { ok: false, scope, error: error?.message || String(error) };
        }
    };
    const [gatewayHealth, adminHealth] = z2a.enabled
        ? await Promise.all([probe(z2a.baseUrl, 'gateway'), probe(z2a.adminUrl, 'admin')])
        : [{ ok: false, scope: 'gateway', error: '已停用' }, { ok: false, scope: 'admin', error: '已停用' }];
    /** zcode2api 规模读数：取 hub 合并视图里该接入的快照；读不到就标 error，不拿 0 冒充 */
    let zcode2apiPool = null;
    if (z2a.enabled) {
        const row = accessHub.accessInfo().find(item => item.id === 'zcode2api');
        const accounts = accessHub.snapshot().accounts.filter(item => item.accessId === 'zcode2api');
        zcode2apiPool = {
            accounts: row ? row.scale.accounts : null,
            active: row ? accounts.filter(item => item.routable).length : null,
            models: row ? row.scale.models : null,
            error: row?.error ?? (row ? '' : '接入快照还没合并')
        };
    }
    return {
        /** 配置版本：页面改开关时带它做乐观锁（不带会被别人的并发保存覆盖） */
        revision: routingStore.info().revision,
        agent2api: {
            enabled: access.agent2api?.enabled === true,
            /** 网关规模：账号 / 渠道 / 模型数取本地已同步快照，不额外打网关 */
            accounts: (registry.state.accounts ?? []).length,
            channels: (registry.state.channels ?? []).length,
            models: (registry.state.modelCatalog?.providers ?? []).reduce((sum, item) => sum + (item.counts?.total ?? 0), 0),
            gatewayOk: registry.state.gatewayOk === true,
            lastSyncAt: registry.state.lastSyncAt ?? null
        },
        zcode2api: {
            enabled: z2a.enabled === true,
            baseUrl: z2a.baseUrl ?? '',
            adminUrl: z2a.adminUrl ?? '',
            dbFile: z2a.dbFile ?? '',
            manageAccounts: z2a.manageAccounts === true,
            accountFamilies: Array.isArray(z2a.accountFamilies) ? z2a.accountFamilies : [],
            syncIntervalSec: Number(z2a.syncIntervalSec) || 0,
            /** 只回「配没配」，密码文件路径不出后端 */
            adminPasswordConfigured: Boolean(z2a.adminPasswordFile),
            health: { gateway: gatewayHealth, admin: adminHealth },
            pool: zcode2apiPool
        },
        /**
         * 通用接入清单（任意家数）：来自接入层已注册适配器的读数，含类型 / 能力位 / 健康 / 规模 / 问题。
         * 上面两个具名键是给现有两家专属页面用的；新加的接入只出现在这里，由通用页面与接入登记页消费。
         */
        list: accessHub.accessInfo().map(row => ({
            ...row,
            /** 模型启用名单（空数组 = 全启用）；给「模型目录」页的勾选与接入登记页展示用 */
            models: enabledModelsOfAccess(row.id)
        })),
        /** 各接入的连接参数（已脱敏：密码文件路径与密钥不出后端） */
        config: publicAccessOf(config.routing.access)
    };
});

app.put('/api/router/access', async (request, reply) => {
    const body = request.body ?? {};
    const patch = body.access;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        reply.code(400).send({ error: '配置格式不对：access 必须是对象' });
        return;
    }
    /**
     * 这个入口只允许改开关：
     * - 地址 / 库路径 / 密码文件路径属于本机连接参数，改它们会把管理密码发到任意地址，
     *   只能改配置文件后重启；
     * - 深合并保住未提交的字段，避免页面只发 enabled 时把 manageAccounts 等复位成默认值。
     */
    const next = {};
    for (const [key, value] of Object.entries(config.routing.access ?? {})) {
        next[key] = { ...(value && typeof value === 'object' && !Array.isArray(value) ? value : {}) };
    }
    for (const key of Object.keys(next)) {
        const value = patch[key];
        if (value === undefined) {
            continue;
        }
        if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.enabled !== 'boolean') {
            reply.code(400).send({ error: `配置格式不对：access.${key}.enabled 必须是布尔` });
            return;
        }
        next[key].enabled = value.enabled;
    }
    const merged = { ...config.routing, access: next };
    try {
        const saved = await routingStore.save(merged, body.revision);
        Object.assign(config.routing, saved.routing);
        configSource = 'mysql';
        // 开关立即生效：先重算合并视图（停用的接入马上从候选里消失），再异步补一轮单号组
        refreshAccessHub();
        syncAccesses('config').catch(error => {
            logLine('access', `接入开关保存后的同步失败：${error?.message || String(error)}`);
        });
        const summary = Object.entries(saved.routing.access ?? {})
            .map(([key, value]) => `${key} ${value?.enabled ? '启用' : '停用'}`)
            .join(' · ');
        logLine('access', `接入开关已保存：${summary}`);
        return { ok: true, access: publicAccessOf(saved.routing.access), revision: saved.revision };
    } catch (error) {
        sendSaveError(reply, error);
    }
});

/**
 * 通用接入账号读数（只读接入层合并视图里某个接入的号）：给没有专属页面的接入用。
 * 额度口径 = 适配器上报的账号余额 / 按模型额度桶；remaining=null 是「未查询」，页面写「—」不拿 0 冒充。
 * 调度侧读数（渠道顺位 / 选号顺序 / 活跃号 / 换号锁 / 渠道退避 / 号 × 模型排除）由
 * buildAccessAccountsView 一并拼进来，口径与调度器同一批函数（游标只读不推进）。
 *
 * @query access 接入 id（缺省 agent2api）
 */
app.get('/api/router/access/accounts', async (request) => {
    const accessId = String(request.query?.access ?? 'agent2api').trim() || 'agent2api';
    const now = Date.now();
    const routing = config.routing ?? {};
    const pickMode = String(routing.accountPickMode ?? 'cursor') === 'expiry' ? 'expiry' : 'cursor';
    const freshSec = Number(routing.creditExpiryFreshSec ?? 3600);
    const stateRows = channelState.snapshot(now);
    const stateFamilies = new Set(stateRows.map(channel => channel.provider));
    // 池成员账号（调度器实际候选集）：按渠道求并集，选号顺序与调度器同一批号
    const attachedByProvider = new Map();
    for (const pool of accessHub.getPools()) {
        for (const member of pool.members ?? []) {
            if (!member?.provider) {
                continue;
            }
            const set = attachedByProvider.get(member.provider) ?? new Set();
            for (const id of member.accounts ?? []) {
                set.add(String(id));
            }
            attachedByProvider.set(member.provider, set);
        }
    }
    return buildAccessAccountsView(accessHub.snapshot(), accessId, {
        now,
        rankOf: provider => channelRank.rankOf(provider),
        familyKeyOf: provider => channelState.familyKeyOf(provider),
        stateRows,
        restrictions: channelState.restrictions(now),
        blockReasonOf: account => channelState.accountBlockReason(account, now),
        // 游标只读；只对已有状态的渠道取（peekCursor 会 stateOf 建空状态，别给没流量的渠道凭空建行）
        cursorOf: provider => {
            const family = channelState.familyKeyOf(provider);
            if (!stateFamilies.has(family)) {
                return 0;
            }
            return channelState.peekCursor(provider);
        },
        attachedIdsOf: provider => [...(attachedByProvider.get(provider) ?? [])],
        pickMode,
        freshSec
    });
});

/**
 * 接入的「账号与余额 / 模型清单明细 / 限制器配置」页数据（形状对齐 Agent2API 同款页面）：
 * 让新接入复用 Accounts.vue / Models.vue / Limiters.vue，页面内容与 Agent2API 页保持一致。
 */
app.get('/api/router/access/state', async (request) => {
    const accessId = String(request.query?.access ?? '').trim() || 'agent2api';
    return buildAccessStateView(accessHub.snapshot(), accessId, {
        rankOf: provider => channelRank.rankOf(provider)
    });
});

app.get('/api/router/access/models', async (request) => {
    const accessId = String(request.query?.access ?? '').trim();
    const adapter = accessId ? accessHub.adapterOf(accessId) : null;
    const pricing = adapter && typeof adapter.catalogPricing === 'function' ? adapter.catalogPricing() : null;
    return buildAccessCatalogView(accessHub.snapshot(), accessId, {
        pricing,
        reasoningLevels: registry.state.modelCatalog?.reasoningLevels ?? []
    });
});

app.get('/api/router/access/limiters', async (request) => {
    const accessId = String(request.query?.access ?? '').trim();
    return buildAccessLimitersView(accessHub.snapshot(), accessId, {
        rankOf: provider => channelRank.rankOf(provider)
    });
});

/**
 * 接入的「账与签到」页读数：账号健康 / 额度窗口 + Magpie 插件签到结果（只读）。
 * 签到结果直接读 Magpie 配置目录下 plugin-checkin.json（与 providers.json 同目录）；
 * 读不到就空表，不影响账号读数。
 */
app.get('/api/router/access/overview', async (request) => {
    const accessId = String(request.query?.access ?? '').trim() || 'magpie';
    const snapshot = accessHub.snapshot();
    const state = buildAccessStateView(snapshot, accessId, {
        rankOf: provider => channelRank.rankOf(provider)
    });
    const row = accessHub.accessInfo().find(item => item.id === accessId) ?? null;
    const channelLabels = new Map((state.channels ?? []).map(channel => [channel.channelId, channel.label]));
    const accounts = [];
    for (const channel of state.channels ?? []) {
        for (const account of channel.accounts ?? []) {
            accounts.push({
                id: account.id,
                name: account.name,
                channelId: channel.channelId,
                providerLabel: channel.label,
                status: account.status,
                enabled: account.enabled,
                routable: account.routable,
                limited: account.limited,
                limitedReason: account.limitedReason,
                balance: account.balance,
                usage: account.usage,
                proxy: account.proxy,
                plan: account.meta?.plan || '',
                alias: account.meta?.alias || account.name,
                capsHit: account.meta?.capsHit === true,
                capsDetail: account.meta?.capsDetail || ''
            });
        }
    }
    const providerIds = new Set((state.channels ?? []).map(channel => channel.channelId));
    const params = config.routing?.access?.[accessId]?.params ?? {};
    const checkin = readPluginCheckin({
        providersFile: String(params.providersFile ?? '').trim(),
        providerIds
    }).map(row => ({
        ...row,
        providerName: channelLabels.get(row.provider) || row.provider
    }));
    return {
        accessId,
        at: Number(snapshot.refreshedAt) || 0,
        access: row ? {
            id: row.id,
            label: row.label,
            enabled: row.enabled,
            health: row.health,
            error: row.error,
            scale: row.scale,
            capabilities: row.capabilities
        } : null,
        summary: state.summary,
        accounts,
        checkin
    };
});

/**
 * 接入的「账与签到 / 每日签到 / 每日签到日志」同款页面读数（只读）：
 * - state：与 /api/router/access/state 同形（账号健康 / 渠道概况）；
 * - brief：与 /api/router/overview-brief 同形（checkin / usage / ledger / report / cacheRates）；
 * - center / makeup：签到中心与每日签到状态（Magpie 只有 provider 级插件签到记录）。
 *
 * 数据源：接入层快照 + plugin-checkin.json + /v1/magpie/usage（只读汇总，不写任何配置）。
 * 15 秒缓存：页面 30 秒轮询不重复拉用量。
 */
const ACCESS_BRIEF_TTL_MS = 15000;
const accessBriefCache = new Map();
app.get('/api/router/access/brief', async (request) => {
    const accessId = String(request.query?.access ?? '').trim() || 'magpie';
    const cached = accessBriefCache.get(accessId);
    if (cached && Date.now() - cached.at < ACCESS_BRIEF_TTL_MS) {
        return cached.data;
    }
    const snapshot = accessHub.snapshot();
    const state = buildAccessStateView(snapshot, accessId, {
        rankOf: provider => channelRank.rankOf(provider)
    });
    const params = config.routing?.access?.[accessId]?.params ?? {};
    const providerIds = new Set((state.channels ?? []).map(channel => channel.channelId));
    const channelLabels = new Map((state.channels ?? []).map(channel => [channel.channelId, channel.label]));
    const rows = readPluginCheckin({
        providersFile: String(params.providersFile ?? '').trim(),
        providerIds
    });
    const adapter = accessHub.adapterOf(accessId);
    let usageToday = null;
    let usageAll = null;
    let usageWeek = null;
    if (adapter && typeof adapter.usageSummary === 'function') {
        const [todayResult, allResult, weekResult] = await Promise.allSettled([
            adapter.usageSummary('today'),
            adapter.usageSummary('all'),
            adapter.usageSummary('7d')
        ]);
        usageToday = todayResult.status === 'fulfilled' ? todayResult.value : null;
        usageAll = allResult.status === 'fulfilled' ? allResult.value : null;
        usageWeek = weekResult.status === 'fulfilled' ? weekResult.value : null;
    }
    const now = Date.now();
    const today = beijingDayKey(now);
    const rate = Number(config.routing?.usdCny) > 0 ? Number(config.routing.usdCny) : null;
    const ledgerData = buildMagpieLedgerData({ usageToday, usageAll, rate });
    const data = {
        accessId,
        at: now,
        readOnly: true,
        state,
        brief: {
            checkin: summarizePluginCheckin(rows, today),
            usage: summarizeMagpieUsage(usageToday, rate),
            ledger: {
                ok: Boolean(ledgerData),
                stale: false,
                at: 0,
                data: ledgerData,
                error: ledgerData ? '' : 'Magpie 用量读数没读到'
            },
            report: buildMagpieReport(usageAll, rate),
            cacheRates: buildMagpieCacheRates(usageWeek)
        },
        center: buildPluginCheckinCenter(rows, today),
        makeup: buildPluginMakeupStatus({ accessId, rows, channelLabels, now }),
        live: null
    };
    accessBriefCache.set(accessId, { at: now, data });
    return data;
});

/** 让某家接入立刻同步一轮（页面「同步」按钮用）：适配器 sync + 重算合并视图 */
app.post('/api/router/access/refresh', async (request, reply) => {
    const accessId = String(request.body?.access ?? request.query?.access ?? '').trim();
    if (!accessId) {
        reply.code(400).send({ error: '缺少 access' });
        return;
    }
    const adapter = accessHub.adapterOf(accessId);
    if (!adapter) {
        reply.code(404).send({ error: `没有这个接入：${accessId}` });
        return;
    }
    try {
        if (typeof adapter.sync === 'function') {
            await adapter.sync();
        }
        refreshAccessHub();
        return { ok: true, accessId };
    } catch (error) {
        reply.code(502).send({ error: `接入同步失败：${error?.message || String(error)}` });
        return;
    }
});

/**
 * 改某家接入的模型启用名单（`routing.access.<id>.params.models`）：
 * 名单里的启用、名单外的仍列在目录里但标停用、留空 = 全启用。
 *
 * 只接受模型 id 数组，不碰地址 / 密钥文件路径等连接参数（那些只能改配置文件）；
 * agent2api / zcode2api 的模型启停在它们自己的网关 / 控制台里配，不走这个入口。
 */
app.put('/api/router/access/models', async (request, reply) => {
    const body = request.body ?? {};
    const accessId = String(body.access ?? '').trim();
    const models = body.models;
    if (!accessId || !Object.prototype.hasOwnProperty.call(config.routing.access ?? {}, accessId)) {
        reply.code(404).send({ error: `没有这个接入：${accessId || '（空）'}` });
        return;
    }
    if (accessId === 'agent2api' || accessId === 'zcode2api') {
        reply.code(400).send({ error: '这两家的模型启停在它们自己的网关 / 控制台里配，不走这个入口' });
        return;
    }
    if (!Array.isArray(models)) {
        reply.code(400).send({ error: '配置格式不对：models 必须是字符串数组' });
        return;
    }
    const cleaned = [];
    for (const item of models) {
        const id = String(item ?? '').trim();
        if (!id) {
            continue;
        }
        if (id.length > 120) {
            reply.code(400).send({ error: `模型 id 太长：${id.slice(0, 20)}…` });
            return;
        }
        if (cleaned.length >= 500) {
            reply.code(400).send({ error: '启用名单最多 500 条' });
            return;
        }
        if (!cleaned.includes(id)) {
            cleaned.push(id);
        }
    }
    // 深合并：只改这一家的 params.models，其它接入与这一家的其它参数原样保留
    const next = {};
    for (const [key, value] of Object.entries(config.routing.access ?? {})) {
        next[key] = { ...(value && typeof value === 'object' && !Array.isArray(value) ? value : {}) };
    }
    const current = next[accessId];
    const params = current.params && typeof current.params === 'object' && !Array.isArray(current.params)
        ? { ...current.params }
        : {};
    params.models = cleaned;
    current.params = params;
    const merged = { ...config.routing, access: next };
    try {
        const saved = await routingStore.save(merged, body.revision);
        Object.assign(config.routing, saved.routing);
        configSource = 'mysql';
        // 名单下一轮快照生效：先重算合并视图
        refreshAccessHub();
        logLine('access', `接入 ${accessId} 的模型启用名单已保存：${cleaned.length} 条${cleaned.length === 0 ? '（空 = 全启用）' : ''}`);
        return { ok: true, access: accessId, models: cleaned, revision: saved.revision };
    } catch (error) {
        sendSaveError(reply, error);
    }
});

/**
 * 手动余额（Phanthy 积分）：给没有余额接口的接入由人手设一个起点，之后按 usage 自动扣。
 *
 * - GET  /api/router/access/balance?access=phanthy   读当前手动余额
 * - PUT  /api/router/access/balance                   { access:'phanthy', remaining, total?, unit? }
 *   remaining 传 null 表示清空（回到未查询）。
 *
 * 状态存 server/data/phanthy-credits.json；适配器把余额读数换成它，remaining <= 0 时不参与选路。
 */
app.get('/api/router/access/balance', async () => ({
    access: 'phanthy',
    credit: phanthyCredits.read()
}));

app.put('/api/router/access/balance', async (request, reply) => {
    const body = request.body ?? {};
    const accessId = String(body.access ?? '').trim();
    if (accessId !== 'phanthy') {
        reply.code(400).send({ error: `目前只有 phanthy 支持手动余额：${accessId || '（空）'}` });
        return;
    }
    if (body.remaining === null || body.remaining === undefined || body.remaining === '') {
        phanthyCredits.clear();
        logLine('access', 'phanthy 手动余额已清空');
        refreshAccessHub();
        return { ok: true, access: accessId, credit: null };
    }
    const remaining = Number(body.remaining);
    if (!Number.isFinite(remaining) || remaining < 0) {
        reply.code(400).send({ error: '配置格式不对：remaining 必须是非负数（或 null 清空）' });
        return;
    }
    let total = null;
    if (body.total !== undefined && body.total !== null && body.total !== '') {
        total = Number(body.total);
        if (!Number.isFinite(total) || total < 0) {
            reply.code(400).send({ error: '配置格式不对：total 必须是非负数' });
            return;
        }
    }
    const unit = typeof body.unit === 'string' && body.unit.trim() ? body.unit.trim() : '积分';
    const credit = phanthyCredits.set({ remaining, total, unit });
    logLine('access', `phanthy 手动余额已设置：${credit.remaining}${credit.total === null ? '' : ` / ${credit.total}`} ${credit.unit}`);
    refreshAccessHub();
    return { ok: true, access: accessId, credit };
});

/**
 * zcode2api 账号池与额度明细（只读 hub 合并后的该接入快照）。
 * 额度口径是「上游账号的剩余额度」（每号每模型），不是网关 key 的配额 —— 两者不是一回事。
 */
app.get('/api/router/access/zcode2api', async () => {
    const access = config.routing?.access?.zcode2api ?? {};
    if (access.enabled !== true) {
        return { enabled: false, accounts: [], models: [], error: '' };
    }
    const row = accessHub.accessInfo().find(item => item.id === 'zcode2api');
    if (!row) {
        return { enabled: true, accounts: [], models: [], error: '接入快照还没合并' };
    }
    const snapshot = accessHub.snapshot();
    const accounts = snapshot.accounts
        .filter(item => item.accessId === 'zcode2api')
        .map(item => ({ ...item, label: item.name }));
    /** 按模型汇总额度：同一模型跨账号的剩余 / 已用 / 总量合计，到期取最早 */
    const byModel = new Map();
    for (const account of accounts) {
        for (const quota of account.quotas ?? []) {
            const key = String(quota.model).toLowerCase();
            const current = byModel.get(key) ?? {
                model: quota.model,
                remaining: null,
                used: null,
                total: null,
                expiresAt: null,
                accounts: 0
            };
            // 额度未知保持 null，不能折成 0（页面会显示「剩余 0」，误导成额度用尽）
            if (Number.isFinite(Number(quota.remaining))) {
                current.remaining = (current.remaining ?? 0) + Number(quota.remaining);
            }
            if (Number.isFinite(Number(quota.used))) {
                current.used = (current.used ?? 0) + Number(quota.used);
            }
            if (Number.isFinite(Number(quota.total))) {
                current.total = (current.total ?? 0) + Number(quota.total);
            }
            if (quota.expiresAt) {
                if (current.expiresAt === null || quota.expiresAt < current.expiresAt) {
                    current.expiresAt = quota.expiresAt;
                }
            }
            current.accounts += 1;
            byModel.set(key, current);
        }
    }
    const models = [...byModel.values()].sort((left, right) => left.model.localeCompare(right.model));
    return {
        enabled: true,
        accounts,
        models,
        error: row.error || '',
        syncedAt: row.syncedAt || 0
    };
});

/**
 * zcode2api 接入总览读数（Zcode2API 子系统「接入总览」用）：
 * 它自己那本账的小账（今日 / 累计 / 模型分布 / 账号分布）+ 按模型额度 + 同步状态。
 * 成本一律不出（这家没有计价）。
 */
app.get('/api/router/access/zcode2api/brief', async () => {
    const access = config.routing?.access?.zcode2api ?? {};
    if (access.enabled !== true) {
        return { enabled: false, ledger: null, quota: [], error: '' };
    }
    const ledger = await ledgerZcode2api.brief().catch(error => ({ ok: false, error: error?.message || String(error) }));
    let quota = [];
    let quotaError = '';
    try {
        const snapshot = accessHub.snapshot();
        const accounts = snapshot.accounts.filter(item => item.accessId === 'zcode2api');
        const byModel = new Map();
        for (const account of accounts) {
            for (const bucket of account.quotas ?? []) {
                const key = String(bucket.model || '').toLowerCase();
                if (!key) {
                    continue;
                }
                const current = byModel.get(key) ?? { model: bucket.model, remaining: null, used: null, total: null, accounts: 0 };
                if (Number.isFinite(Number(bucket.remaining))) {
                    current.remaining = (current.remaining ?? 0) + Number(bucket.remaining);
                }
                if (Number.isFinite(Number(bucket.used))) {
                    current.used = (current.used ?? 0) + Number(bucket.used);
                }
                if (Number.isFinite(Number(bucket.total))) {
                    current.total = (current.total ?? 0) + Number(bucket.total);
                }
                current.accounts += 1;
                byModel.set(key, current);
            }
        }
        quota = [...byModel.values()].sort((left, right) => String(left.model).localeCompare(String(right.model)));
    } catch (error) {
        quotaError = error?.message || String(error);
    }
    return {
        enabled: true,
        ledger,
        quota,
        quotaError,
        sync: ledgerZcode2api.status(),
        error: ''
    };
});

/**
 * 接入层渠道清单（只读）：每个接入的渠道带复合键、标签与族键。
 *
 * 前端渠道标签按复合键存取用这份 —— 两家接入可能有同名渠道（agent2api::zcode 与
 * zcode2api::zcode），标签按裸渠道 id 存会串台。纯读 hub 合并视图：不碰网关、不做探活。
 */
app.get('/api/router/access/channels', async () => {
    const snapshot = accessHub.snapshot();
    return {
        at: snapshot.refreshedAt,
        channels: snapshot.channels.map(channel => ({
            id: channel.id,
            accessId: channel.accessId,
            channelId: channel.channelId,
            label: channel.label,
            accessLabel: channel.accessLabel,
            familyKey: channel.familyKey
        }))
    };
});

/**
 * 运行时状态：各渠道活跃号、处理中、换号锁、冷却表 + 路由参数。
 *
 * 活跃号与冷却号原本只带 id，管理台「当前账号」列只能显示 8 位短号；
 * 这里按账号表拼一次真实账号名一起下发（账号表接口 170KB 级，不能让 5 秒轮询去拉），
 * 网关账号表里没有的号（zcode2api 等其它接入）从接入层合并视图补。
 */
app.get('/api/router/status', async () => {
    /** 账号 id → 账号名：每次请求重建一次，账号同步完立刻生效，不缓存旧名 */
    const accountNames = accountNameMap();

    /**
     * 取账号展示名：账号表里查不到（刚建组未同步 / 已删除）回空串，
     * 前端见空串退回短号，绝不把 undefined 渲染到页面。
     */
    function accountNameOf(accountId) {
        if (!accountId) {
            return '';
        }
        const name = accountNames.get(accountId);
        if (name === undefined) {
            return '';
        }
        return name;
    }

    /** 族表取一次（currentFamilyMap 有版本缓存），别每个渠道各查一遍 */
    const familyMap = currentFamilyMap();
    const membersOfFamily = (key) => familyMap.get(key) ?? [key];
    /** 账号 id → 出口：当前活跃号与每个冷却号都带上，页面能看出「这个号走哪个出口」 */
    const egressByAccount = accountEgressMap();
    const egressOfAccount = (accountId) => {
        if (!accountId) {
            return null;
        }
        const egress = egressByAccount.get(accountId);
        return egress ? { egress: egress.key, egressLabel: egress.label } : null;
    };

    /** 会话锁读数（02-17）：绑定快照扫一次，渠道行只数本族，明细统一打码下发 */
    const now = Date.now();
    const bindingRows = sessionBinding.snapshot(now).map(item => {
        const text = String(item.sessionId ?? '');
        let masked = text;
        if (text.length > 12) {
            masked = `${text.slice(0, 6)}…${text.slice(-4)}`;
        }
        return {
            sessionIdMasked: masked,
            provider: item.provider,
            model: item.model,
            familyKey: item.familyKey,
            /** 到期时刻（毫秒）：前端按 nowTick 自走倒计时（10 分钟滑动续期，每次请求都续） */
            until: item.until,
            lastUsedAt: item.at
        };
    });
    const sessionHeldByFamily = new Map();
    for (const row of bindingRows) {
        const held = sessionHeldByFamily.get(row.familyKey) ?? 0;
        sessionHeldByFamily.set(row.familyKey, held + 1);
    }
    /** 渠道族 → 该渠道的会话锁位上限（与 proxy 选路同口径：渠道并发上限） */
    const sessionSlotsOf = (provider) => {
        const familyKey = channelState.familyKeyOf(provider);
        let limit = 1;
        const raw = Number(channelState.maxInFlightOf(provider));
        if (Number.isFinite(raw) && raw >= 1) {
            limit = Math.floor(raw);
        }
        return { held: sessionHeldByFamily.get(familyKey) ?? 0, slots: limit, familyKey };
    };

    const channels = channelState.snapshot().map(channel => ({
        ...channel,
        /** 会话锁读数（02-17）：本族已绑定会话数 / 锁位上限（锁位 = 渠道并发上限） */
        sessionLock: sessionSlotsOf(channel.provider),
        /** 族成员渠道 id（单成员族 = 独立渠道）；前端把族键状态摊回成员渠道显示 */
        members: membersOfFamily(channel.provider),
        activeAccountName: accountNameOf(channel.activeAccountId),
        /** 活跃号走的出口（direct / host:port）；查不到给空串，页面不显示而不是显示假值 */
        ...(egressOfAccount(channel.activeAccountId) ?? { egress: '', egressLabel: '' }),
        cooldowns: (channel.cooldowns ?? []).map(item => {
            const egress = egressByAccount.get(item.accountId) ?? null;
            const egressKey = item.egress || (egress ? egress.key : '');
            return {
                ...item,
                accountName: accountNameOf(item.accountId),
                /** 冷却号自己的出口：锁上记的 egress 优先，没记的用账号当前出口兜底 */
                egress: egressKey,
                /** 显示名只在出口键对得上时取账号当前标签，改过代理时回落锁键本身 */
                egressLabel: egressLabelFor(item.egress, egress)
            };
        })
    }));

    return {
        channels,
        /** 会话锁绑定明细（02-17）：sessionId 打码，页面悬停看「哪个会话绑在哪条渠道、还剩多久」 */
        sessionBindings: bindingRows,
        /** 特性限制（账号不支持工具调用）与模型条目排除，管理台展示用 */
        restrictions: channelState.restrictions(),
        /** 惩罚状态持久化模式：redis / memory（降级）/ disabled */
        persistence: { ...persistence.info(), restoredAtBoot: restoredState.restored },
        /** 能力位未声明的模型：网关会把它们当「不支持」跳过，需要去模型管理里补声明 */
        capabilityWarnings: registry.capabilityWarnings(),
        /** 池成员账号挂少（挂号数 < 渠道合格账号数）：账号清单加模型时冻结，总览提示去补挂 */
        poolAccountWarnings: registry.state.poolAccountWarnings ?? [],
        /** 已从渠道模型清单消失或已停用、正在倒计时的死成员（连续缺席到阈值自动摘除） */
        poolDeadMembers: registry.state.poolDeadMembers ?? [],
        /** 自动补挂最近一次失败（成功清空；总览告警用） */
        rebindFailures: registry.state.rebindFailures ?? [],
        queueDepth: waitQueue.depth(),
        metrics: metrics.info(),
        routing: publicRouting(),
        pools: registry.state.pools,
        publicModelsAt: registry.state.publicModelsAt
    };
});

/**
 * 实测指标明细：每条「渠道 × 模型」的首字延迟、成功率与失败分级（近半衰期窗口）。
 * 数据来自网关请求流水，只统计 Router 自己的流量。
 */
app.get('/api/router/metrics', async () => ({
    info: metrics.info(),
    entries: metrics.snapshot()
}));

/**
 * 锁与冷却总表：把本侧十类锁 + 网关侧受限拉平成一张列表（锁与冷却页展示用）。
 * 纯只读聚合，不碰任何写状态；原因列按触发规则给「规则推断」，冷却本体不存原因。
 */
app.get('/api/router/locks', async () => {
    const now = Date.now();
    const locks = [];
    const egressByAccount = accountEgressMap();

    // ① 账号冷却：失败策略冷却的号（429 / 401 / 403 / 40302 / 慢超时 / 单号组缺失）
    for (const channel of channelState.snapshot(now)) {
        for (const item of channel.cooldowns ?? []) {
            const current = egressByAccount.get(item.accountId) ?? null;
            const egressKey = item.egress || (current ? current.key : '');
            locks.push({
                type: 'accountCooldown',
                provider: channel.provider,
                accountId: item.accountId,
                until: item.until,
                reason: item.reason || inferCooldownCause(item.until - now),
                inferred: !item.reason,
                at: item.at ?? 0,
                // 出口级锁（lockScope=channelEgress）：标出走的哪个出口、被同出口哪个号连带
                egress: egressKey,
                egressLabel: egressLabelFor(item.egress, current),
                // 这条锁落地时是不是按「渠道 + 出口」锁的（锁上记了出口才是；页面文案据此区分）
                egressScoped: Boolean(item.egress),
                siblings: Array.isArray(item.siblings) ? item.siblings : []
            });
        }
        // ② 渠道退避：5xx / 连不上 / 超时 / 40302 冻结的整条渠道
        if (channel.channelCooldownUntil > now) {
            locks.push({
                type: 'channelBackoff',
                provider: channel.provider,
                accountId: null,
                until: channel.channelCooldownUntil,
                reason: channel.channelCooldownReason || inferChannelCause(channel.channelCooldownUntil - now),
                inferred: !channel.channelCooldownReason,
                at: channel.channelCooldownAt ?? 0
            });
        }
        // ③ 换号锁：换号后 180 秒内不再换，只挡换号不挡请求
        if (channel.switchLocked) {
            locks.push({
                type: 'switchLock',
                provider: channel.provider,
                accountId: channel.activeAccountId,
                until: channel.switchLockUntil,
                reason: '换号/首次激活后的稳定锁',
                inferred: false,
                at: channel.lastSwitchAt ?? 0
            });
        }
    }

    // ④ 特性限制（账号不支持工具调用，只挡带工具的请求；命中时本单换渠道重试）与 ⑤ 模型条目排除
    const restrictions = channelState.restrictions(now);
    for (const item of restrictions.features ?? []) {
        locks.push({
            type: 'featureBlock',
            provider: item.provider,
            accountId: item.accountId,
            model: item.feature === 'tools' ? null : item.feature,
            until: item.until,
            reason: item.reason || '403 特性限制：该号不带工具照常用，撞上时本单换渠道重试',
            inferred: !item.reason,
            at: item.at ?? 0
        });
    }
    for (const item of restrictions.models ?? []) {
        locks.push({
            type: 'modelExclusion',
            provider: item.provider,
            accountId: null,
            model: item.model,
            until: item.until,
            reason: item.reason || 'route_empty / 条目临时排除',
            inferred: !item.reason,
            at: item.at ?? 0
        });
    }
    // ⑤ 号 × 模型排除：这个号没这个模型的权限（同号其他模型照常）
    for (const item of restrictions.accountModels ?? []) {
        locks.push({
            type: 'accountModelExclusion',
            provider: item.provider,
            accountId: item.accountId,
            model: item.model,
            until: item.until,
            reason: item.reason || '号×模型不可用（同号其他模型照常）',
            inferred: !item.reason,
            at: item.at ?? 0
        });
    }

    // ⑥ 429 升级计数：最近一段时间内反复撞限流的渠道（还没升级成锁，但快了）
    for (const strike of channelState.rateLimitStrikesSnapshot(now)) {
        // 窗口时长按分钟展示（默认 1 小时 = 60 分钟）；不足 1 分钟按分钟向上取整，别显示 0 分钟
        const windowMin = Math.max(1, Math.round(strike.windowSec / 60));
        // 族内可服务号数少于配置门槛时，门槛已收敛到实际号数（1 个号的族不卡在「≥2 个号」）
        const poolNote = strike.accountPoolSize > 0 && strike.accountThreshold < strike.configuredAccountThreshold
            ? `（族内可服务 ${strike.accountPoolSize} 个号，账号门槛按 ${strike.accountThreshold} 个号判）`
            : '';
        const sameNote = strike.sameAccountThreshold > 0
            ? `；同号满 ${strike.sameAccountThreshold} 次也升级`
            : '';
        locks.push({
            type: 'rateLimitStrikes',
            provider: strike.provider,
            accountId: strike.accountId,
            until: null,
            reason: `该渠道最近 ${windowMin} 分钟内第 ${strike.strikes} 次 429、涉及 ${strike.accounts} 个号`
                + `（满 ${strike.threshold} 次且 ≥${strike.accountThreshold} 个号升级锁号${poolNote}${sameNote}）`,
            inferred: false,
            strikes: strike.strikes,
            accounts: strike.accounts,
            threshold: strike.threshold,
            accountThreshold: strike.accountThreshold,
            configuredAccountThreshold: strike.configuredAccountThreshold,
            accountPoolSize: strike.accountPoolSize,
            sameAccountThreshold: strike.sameAccountThreshold,
            sameAccountStrikes: strike.sameAccountStrikes,
            lastAt: strike.lastAt,
            windowSec: strike.windowSec
        });
    }

    // ⑦ 网关侧受限：needsRelogin / 余额低于阈值 / 网关冷却（registry 归一后的 limited 字段）
    for (const account of registry.state.accounts ?? []) {
        if (account.limited && account.limitedReason) {
            locks.push({
                type: 'gatewayLimited',
                provider: account.provider,
                accountId: account.id,
                until: account.coolingUntil && account.coolingUntil > now ? account.coolingUntil : null,
                reason: gatewayLimitedReason(account.limitedReason, account.balanceRange),
                inferred: false,
                accountName: account.name
            });
        }
    }

    // ⑦-2 网关侧模型级限流（账号 rateLimits[模型].resetAt）：只挡该号 × 该模型，
    // 同号其它模型照常（如 WorkBuddy 6004 只限 deepseek-v4.1-flash）
    for (const account of registry.state.accounts ?? []) {
        const limits = account.gatewayModelLimits;
        if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
            continue;
        }
        for (const [model, value] of Object.entries(limits)) {
            const until = Number(value) || 0;
            if (until <= now) {
                continue;
            }
            locks.push({
                type: 'gatewayModelLimit',
                provider: account.provider,
                accountId: account.id,
                model,
                until,
                reason: `网关侧模型限流：只挡该号在 ${model} 模型上的服务，同号其他模型照常`,
                inferred: false,
                accountName: account.name
            });
        }
    }

    // ⑧ 图片能力屏蔽：只挡带图请求，账号与渠道照常服务纯文本
    for (const item of restrictions.vision ?? []) {
        locks.push({
            type: 'visionBlock',
            provider: item.provider,
            accountId: null,
            model: item.model === '*' ? null : item.model,
            until: item.until,
            reason: item.reason || '图片上传失败 / 不支持图片输入',
            inferred: !item.reason,
            at: item.at ?? 0
        });
    }

    // ⑨ 上下文上限：实测装不下这么大的请求（超过上限的请求跳过该条目，小请求照常）
    for (const item of restrictions.contextCaps ?? []) {
        locks.push({
            type: 'contextCap',
            provider: item.provider,
            accountId: null,
            model: item.model,
            until: item.until,
            reason: `实测上下文上限约 ${item.tokens} token` + (item.reason ? `；${item.reason}` : ''),
            inferred: !item.reason,
            at: item.at ?? 0,
            tokens: item.tokens
        });
    }

    // 统一补账号名：锁里只存 accountId，页面要显示账号全称；已下线的号查不到就留空，前端回退短 id
    const accountNames = accountNameMap();
    // 统一补族成员：本侧惩罚的 provider 是族键（同族共享一把状态），页面要标出「族」并显示成员；
    // ⑦ 网关侧受限是真渠道 id，members 就是它自己
    const familyMap = currentFamilyMap();
    for (const lock of locks) {
        if (lock.accountId && !lock.accountName) {
            lock.accountName = accountNames.get(lock.accountId) ?? '';
        }
        lock.members = familyMap.get(lock.provider) ?? [lock.provider];
    }

    // 过滤掉已过期条目（快照间隙解冻的），按解锁时刻近的在前
    const active = locks.filter(lock => lock.until === null || lock.until > now);
    active.sort((left, right) => (left.until ?? Infinity) - (right.until ?? Infinity));
    return { at: now, locks: active };
});

/**
 * 能力核对（只读）：池内全部「渠道 × 模型」的视觉 / 上下文 / 工具三列来源与生效结论。
 *
 * 每类能力三个来源：
 *   默认 = 网关目录（supportsImages / maxInputTokens / supportsToolCall，可能是假的）
 *   自动 = 运行时学习（novis 图片屏蔽 / ctxcap 上下文上限 / feat 工具标记，账号级按渠道聚合）
 *   人工 = routing.visionEnabledProviders / visionDisabledProviders / toolEnabledProviders /
 *          toolDisabledProviders / contextLimits
 *
 * 生效优先级：运行时失败 > 人工标注 > 目录默认。
 * 只读聚合，不碰写状态；人工列由页面「能力补录」保存回 routingStore。
 */
app.get('/api/router/vision', async () => {
    const now = Date.now();
    const visionEnabled = new Set(
        (Array.isArray(config.routing.visionEnabledProviders) ? config.routing.visionEnabledProviders : []).map(String)
    );
    const visionDisabled = new Set(
        (Array.isArray(config.routing.visionDisabledProviders) ? config.routing.visionDisabledProviders : []).map(String)
    );
    const toolEnabled = new Set(
        (Array.isArray(config.routing.toolEnabledProviders) ? config.routing.toolEnabledProviders : []).map(String)
    );
    const toolDisabled = new Set(
        (Array.isArray(config.routing.toolDisabledProviders) ? config.routing.toolDisabledProviders : []).map(String)
    );
    const contextLimits = config.routing.contextLimits && typeof config.routing.contextLimits === 'object' && !Array.isArray(config.routing.contextLimits)
        ? config.routing.contextLimits
        : {};
    const restrictions = channelState.restrictions(now);
    const blocks = restrictions.vision ?? [];
    /** 族表 Map（familyKeyOf 要 Map；snapshot 是数组）——运行时惩罚的键是族键，查表前归一 */
    const familyMap = currentFamilyMap();
    // 模型级与渠道级（'*'）都存进同一张表：查条目时先看模型级，再回落渠道级
    const blockByKey = new Map();
    for (const item of blocks) {
        blockByKey.set(`${item.provider}\u0000${item.model}`, item);
    }
    // 工具标记是账号级的（哪些号被上游判过不支持工具），按渠道聚合成一行给页面看：
    // 数量 + 最晚到期时刻（同一渠道可能多个号先后被标）
    const toolAutoByProvider = new Map();
    for (const item of restrictions.features ?? []) {
        if (item.feature !== 'tools') {
            continue;
        }
        const entry = toolAutoByProvider.get(item.provider);
        if (!entry) {
            toolAutoByProvider.set(item.provider, {
                count: 1,
                until: item.until,
                reason: item.reason || ''
            });
            continue;
        }
        entry.count += 1;
        if (item.until > entry.until) {
            entry.until = item.until;
            entry.reason = item.reason || entry.reason;
        }
    }
    const entries = [];
    // 跨接入池：hub 合并视图里成员.provider 已是复合键、channelId 是裸渠道 id。
    // 运行时惩罚按族键查（复合键归族），人工名单与 contextLimits 按裸渠道 id 查 —— 两者别用反。
    for (const pool of accessHub.getPools() ?? []) {
        for (const member of pool.members ?? []) {
            const provider = String(member.provider ?? '');
            const model = String(member.model ?? '');
            if (!provider || !model) {
                continue;
            }
            const channelId = String(member.channelId ?? rawChannelIdOf(provider));
            const accessId = String(member.accessId ?? accessIdOf(provider)) || 'agent2api';
            const family = familyKeyOf(provider, familyMap);
            // 视觉：默认（目录）/ 自动（运行时屏蔽）/ 人工（有 / 无 / 跟随）
            // 人工名单按**裸渠道 id**（知识库口径：同名渠道的多家接入共用一份标注）
            const catalogImages = member.capabilities?.supportsImages === true;
            const manualVision = visionEnabled.has(channelId) ? 'on' : (visionDisabled.has(channelId) ? 'off' : null);
            const block = blockByKey.get(`${family}\u0000${model}`)
                ?? blockByKey.get(`${family}\u0000*`)
                ?? null;
            // 生效优先级：运行时失败 > 人工标注 > 目录默认
            const visionEffective = manualVision === 'off'
                ? false
                : (block ? false : (manualVision === 'on' ? true : catalogImages));
            // 上下文：默认（目录声明）/ 自动（ctxcap）/ 人工（contextLimits），生效取三者最小
            const declaredContext = Number(member.capabilities?.maxInputTokens) || 0;
            const manualContext = Math.round(Number(contextLimits[`${channelId}|${model}`]) || 0) || null;
            // contextCapOf 内部自己按族键归一，传复合键即可（别传裸 id：插件条目会查不到主条目的上限）
            const runtimeCap = channelState.contextCapOf(provider, model, now);
            const limits = [];
            if (declaredContext > 0) {
                limits.push(declaredContext);
            }
            if (manualContext > 0) {
                limits.push(manualContext);
            }
            if (runtimeCap?.tokens > 0) {
                limits.push(runtimeCap.tokens);
            }
            // 工具：默认（目录声明）/ 自动（该渠道被标不支持工具的账号聚合）/ 人工（支持 / 不支持 / 跟随）
            const catalogTool = member.capabilities?.supportsToolCall === true;
            const manualTool = toolEnabled.has(channelId) ? 'on' : (toolDisabled.has(channelId) ? 'off' : null);
            const toolEffective = manualTool === 'off'
                ? false
                : (manualTool === 'on' ? true : catalogTool);
            entries.push({
                /** 复合键：展示与运行时查询用 */
                provider,
                /** 裸渠道 id：查知识库与存配置用（页面保存必须用它，不能用 provider） */
                channelId,
                accessId,
                model,
                // 兼容旧字段（视觉结论），新页面读下面的 vision / context / tool
                catalogImages,
                manual: manualVision === 'off',
                runtime: block
                    ? { until: block.until, reason: block.reason, providerWide: block.model === '*' }
                    : null,
                effective: visionEffective,
                vision: {
                    default: catalogImages,
                    auto: block
                        ? { until: block.until, reason: block.reason, providerWide: block.model === '*' }
                        : null,
                    manual: manualVision,
                    effective: visionEffective
                },
                context: {
                    defaultTokens: declaredContext,
                    auto: runtimeCap
                        ? { tokens: runtimeCap.tokens, until: runtimeCap.until, reason: runtimeCap.reason }
                        : null,
                    manualTokens: manualContext,
                    effectiveTokens: limits.length > 0 ? Math.min(...limits) : null
                },
                tool: {
                    default: catalogTool,
                    auto: toolAutoByProvider.get(family) ?? null,
                    manual: manualTool,
                    effective: toolEffective
                }
            });
        }
    }
    entries.sort((left, right) => {
        if (left.provider !== right.provider) {
            return left.provider < right.provider ? -1 : 1;
        }
        if (left.model !== right.model) {
            return left.model < right.model ? -1 : 1;
        }
        return 0;
    });
    return {
        at: now,
        entries,
        config: {
            visionBlockSec: Number(config.routing.visionBlockSec ?? ROUTING_DURATION_DEFAULTS.visionBlockSec),
            visionDisabledProviders: [...visionDisabled],
            visionEnabledProviders: [...visionEnabled],
            toolDisabledProviders: [...toolDisabled],
            toolEnabledProviders: [...toolEnabled],
            contextLimits: { ...contextLimits }
        }
    };
});

/**
 * 上锁规则目录：惩罚型锁（有期限）+ 资格门（号不能用）两组规则。
 * 现行时长 / 阈值一律现读 config.routing（管理台保存即生效），
 * 403 关键词集合从 failurePolicy 导入，规则文案与分类实现同源。
 */
app.get('/api/router/locks/rules', async (request) => buildLockRules(config.routing, {
    /** 给了接入 id 就只出该接入的规则（专属 + 通用）；不给按缺省 Agent2API 出，行为与旧版一致 */
    accessId: String(request.query?.access ?? '').trim() || undefined
}));

/**
 * Agent2API 自动链路规则目录（只读）：Router 会自动写网关的几个后台任务的
 * 触发时机 / 判定规则 / 写哪个网关接口 / 当前生效参数，外加任务台账里的最近一次运行。
 * 规则文案与阈值口径在 shared/autoChainRules.js（与前端同一份），这里只补实时配置与台账。
 */
app.get('/api/router/auto-rules', async (request) => {
    const accessId = String(request.query?.access ?? '').trim();
    const tasks = [...registry.state.tasks, ...(await hiddenTaskRowsCached())];
    if (accessId && accessId !== 'agent2api') {
        if (accessId === 'magpie') {
            return buildMagpieAutoRules({ routing: config.routing, tasks });
        }
        return { at: Date.now(), accessId, note: `接入 ${accessId} 还没有自动链路规则目录`, cards: [] };
    }
    return buildAutoChainRules({
        sync: config.sync,
        routing: config.routing,
        // 台账要带隐藏作业行（签到守卫 / 每日签到 / 保留积分在这里），走 15 秒缓存别把网关打爆
        tasks,
        guardIntervalSec: GATEWAY_CHECKIN_GUARD_INTERVAL_MS / 1000
    });
});

/**
 * Router 自动停用名单（只读）：条目级熔断升级到第 2 级后写进来的「渠道 × 模型」。
 * 附带熔断计数快照（正在观察、还没达到熔断阈值的条目），页面用来提前看到「谁在反复被拒」。
 * 只是 Router 自己的选路名单，不动网关的模型启停。
 */
app.get('/api/router/model-disable', async () => ({
    ok: true,
    at: Date.now(),
    loaded: modelDisableStore.isLoaded(),
    items: modelDisableStore.list(),
    watching: entryFuse.snapshot()
}));

/**
 * 人工恢复一个被自动停用的条目（管理台按钮）。只删 Router 自己的名单，
 * 不动网关的模型启停；恢复后下一轮选路就会重新用它。
 */
app.post('/api/router/model-disable/restore', async (request, reply) => {
    const body = request.body ?? {};
    const provider = String(body.provider ?? '').trim();
    const model = String(body.model ?? '').trim();
    if (!provider || !model) {
        reply.code(400).send({ error: 'provider 与 model 必填' });
        return;
    }
    const saved = await modelDisableStore.restore(provider, model);
    logLine('fuse', `人工恢复自动停用：${provider} ${model}`);
    return { ok: true, saved, items: modelDisableStore.list() };
});

/**
 * 按冷却时长反推触发规则（只给升级前写入的旧锁兜底；新锁都带真实原因）：
 * 时长区间有交叠，只给保守提示，不硬指某一条规则。
 */
function inferCooldownCause(remainingMs) {
    const remainingSec = remainingMs / 1000;
    if (remainingSec > 5 * 3600) {
        return '长隔离（推断：403 永久失效 / 429 升级）';
    }
    if (remainingSec > 3 * 3600) {
        return '长时间锁号（推断：429 升级 / 40302 风控）';
    }
    if (remainingSec > 55 && remainingSec <= 65) {
        return '单号组缺失 / 条目排除短冷却（推断）';
    }
    return '失败冷却：限流 / 凭证 / 被拒 / 超时（推断）';
}

/** 渠道退避时长反推触发规则：同样只给旧锁兜底。 */
function inferChannelCause(remainingMs) {
    const remainingSec = remainingMs / 1000;
    if (remainingSec > 6000 && remainingSec <= 7500) {
        return '长时间渠道退避（推断：40302 冻结）';
    }
    if (remainingSec > 90 && remainingSec <= 150) {
        return '慢请求退避（推断）';
    }
    return '5xx / 连不上退避（推断）';
}

/** 网关侧受限原因的人话文案（range 传账号的 balanceRange 判定，用于区分攒分与读数异常跳过）。 */
function gatewayLimitedReason(reason, range = null) {
    if (reason === 'cooldown') {
        return '网关侧冷却';
    }
    if (reason === 'balance') {
        return '余额低于阈值（网关跳过）';
    }
    if (reason === 'balanceRange') {
        if (range && range.unknown === true) {
            return '余额区间限制（读数异常跳过）';
        }
        return '余额区间限制（攒分中）';
    }
    if (reason === 'gateway') {
        return '网关标记受限';
    }
    return '网关侧受限';
}

/**
 * 定时任务最近失败（MySQL router_task_fail 表，新的在前）。
 */
app.get('/api/router/task-fails', async (request) => ({
    // limit 夹取（1-200）：直通 SQL LIMIT，无上限会被 ?limit=999999999 全表扫
    // access 给了就只看那个接入的失败记录（历史行没有接入维度，由存储层按 Agent2API 兜底）
    fails: await routingStore.recentTaskFails(
        Math.min(Math.max(1, Number(request.query?.limit) || 20), 200),
        { accessId: String(request.query?.access ?? '').trim() }
    )
}));

/**
 * 每日签到状态：生效配置 + 今天一轮的进度（待补 / 已补 / 失败 / 明细）。
 * 开始时刻由网关主轮窗口现算（最晚结束 + 30 分钟），接口一并下发 startTime / mainRoundEnd。
 * 同时带上 db.revision：补签页保存走同一套乐观锁，页面必须拿得到版本号，
 * 否则首次保存会因 revision=null 跳过版本比对（全量覆盖别人的修改且无 409）。
 */
app.get('/api/router/makeup/status', async () => ({
    ...(await checkinMakeup.status()),
    db: routingStore.info(true)
}));

/**
 * 网关补签开关读数（签到条目的 retryTime）：网关侧补签轮开着就会同秒连打触发风控。
 * **只读展示** —— Router 不代改网关签到条目，发现开着由人去网关签到中心关。
 * 30 秒缓存；?force=1 跳缓存（手动刷新用）。网关不通时回上次读数并带 error。
 */
// GET 不再吃 force=1（跳缓存会真打网关 API，GET 可被跨站 <img> 触发）；手动刷新走 POST。
app.get('/api/router/makeup/gateway', async () => gatewayCheckinSwitch.status(false));
app.post('/api/router/makeup/gateway/refresh', async () => gatewayCheckinSwitch.status(true));

// ---- 自定义签到（小浣熊每日积分，与上方每日签到完全独立）----
// GET 只读本地状态快照（不打网关、不打 hub、不开浏览器，防跨站 <img> 触发外部动作）
app.get('/api/router/custom-checkin/status', async () => customCheckin.status());

// 手动同步并刷新：网关导出 → hub 导入 + 读 hub 账号清单与当前版本（不开浏览器、不领取）
app.post('/api/router/custom-checkin/refresh', async (request, reply) => {
    const result = await customCheckin.refreshSnapshot();
    if (!result.ok) {
        reply.code(502).send({ error: result.message });
        return;
    }
    return result.status;
});

// 保存定时配置（严格校验，非法回 400）
app.post('/api/router/custom-checkin/config', async (request, reply) => {
    try {
        let body = {};
        if (request.body) {
            body = request.body;
        }
        return customCheckin.saveConfig(body);
    } catch (err) {
        if (err && err.isValidation) {
            reply.code(400).send({ error: String(err.message) });
            return;
        }
        throw err;
    }
});

// 手动立即领取：uids 传 hub 账号 uid 数组（单号领取），不传 = 全部号；跑着时回 409
app.post('/api/router/custom-checkin/run', async (request, reply) => {
    let body = {};
    if (request.body) {
        body = request.body;
    }
    const result = customCheckin.runNow({ uids: body.uids });
    if (!result.ok) {
        if (result.reason === 'running') {
            reply.code(409).send({ error: result.message });
            return;
        }
        reply.code(400).send({ error: result.message });
        return;
    }
    return result;
});

// 版本与升级检查：hub 当前版本 + Router 直查 GitHub 最新发布（结果落状态缓存 6 小时）
app.post('/api/router/custom-checkin/hub/check-update', async () => ({
    versionCheck: await customCheckin.refreshVersionCheck()
}));

// ---- 自定义签到 · Loomy 每日签到（独立于小浣熊与每日签到）----
// GET 只读本地状态快照（不打网关、不跑 Python）
app.get('/api/router/custom-checkin/loomy/status', async () => loomyCheckin.status());

// 手动刷新：导出网关 Loomy 账号 + 自检求解器 + 逐号只读探测积分与签到状态
app.post('/api/router/custom-checkin/loomy/refresh', async (request, reply) => {
    const result = await loomyCheckin.refreshSnapshot();
    if (!result.ok) {
        reply.code(502).send({ error: result.message });
        return;
    }
    return result.status;
});

// 保存 Loomy 定时配置（严格校验，非法回 400）
app.post('/api/router/custom-checkin/loomy/config', async (request, reply) => {
    try {
        let body = {};
        if (request.body) {
            body = request.body;
        }
        return loomyCheckin.saveConfig(body);
    } catch (err) {
        if (err && err.isValidation) {
            reply.code(400).send({ error: String(err.message) });
            return;
        }
        throw err;
    }
});

// 手动立即领取 Loomy：uids 传网关账号 uid 数组（单号领取），不传 = 全部号；跑着时回 409
app.post('/api/router/custom-checkin/loomy/run', async (request, reply) => {
    let body = {};
    if (request.body) {
        body = request.body;
    }
    const result = loomyCheckin.runNow({ uids: body.uids });
    if (!result.ok) {
        if (result.reason === 'running') {
            reply.code(409).send({ error: result.message });
            return;
        }
        reply.code(400).send({ error: result.message });
        return;
    }
    return result;
});

// 求解器版本检查：已安装 PyPasser 版本 + PyPI 最新版（结果落状态缓存 6 小时）
app.post('/api/router/custom-checkin/loomy/solver/check-update', async () => ({
    versionCheck: await loomyCheckin.refreshVersionCheck()
}));

/**
 * 签到中心每渠道进度（总览渠道卡右下角「已签 x / y」）：
 * - 数据直接读网关 GET /api/checkin-center 的 daily 段，只读，不写网关库；
 * - 60 秒缓存：页面 30 秒轮询不会把网关打满；?force=1 跳缓存（手动刷新用）；
 * - 网关不通回上次读数并标 stale；一次都没读到过 data 为 null，页面写「签到 —」。
 */
const CHECKIN_CENTER_TTL_MS = 60 * 1000;
let checkinCenterCache = { at: 0, data: null };
let checkinCenterPending = null;
let checkinCenterErrorAt = 0;

/**
 * 给签到中心读数套上「签到范围」：不参与签到的渠道按族标 skipped、
 * todayEligible 分母扣掉它们的号数，并把族聚合行（families）与显示名一并下发。
 * 排除名单现读配置（页面保存后立即生效），但**不更新缓存数据本身**——
 * 改名单只影响视图与分母，网关读数没变，60 秒缓存照旧有效。
 *
 * @param {{todayDone:number, todayEligible:number, providers:Array}|null} data summarizeCheckinCenter 的结果
 */
function checkinScopeOf(data) {
    if (!data) {
        return data;
    }
    // 签到范围是 Agent2API 专属，provider 是裸渠道 id
    const familyMap = agent2apiFamilyMap();
    const labels = new Map((registry.state.channels ?? []).map(channel => [channel.id, channel.label || channel.id]));
    return buildCheckinScope(data, {
        skipProviders: config.routing?.checkinMakeup?.skipProviders ?? [],
        familyKeyOf: (provider) => familyKeyOf(provider, familyMap),
        labelOf: (provider) => labels.get(provider) ?? ''
    });
}

/**
 * 读签到中心快照（带缓存与并发合并）。
 *
 * @param {boolean} force 是否跳过缓存
 */
async function readCheckinCenter(force) {
    if (!force && checkinCenterCache.at > 0 && Date.now() - checkinCenterCache.at < CHECKIN_CENTER_TTL_MS) {
        return { ok: true, stale: false, at: checkinCenterCache.at, data: checkinScopeOf(checkinCenterCache.data) };
    }
    // 同一时刻多个页面来问只打一次网关
    if (!checkinCenterPending) {
        checkinCenterPending = (async () => {
            makeupClient.setKey(readGatewayKey(config));
            return makeupClient.checkinCenter();
        })().finally(() => {
            checkinCenterPending = null;
        });
    }
    try {
        const center = await checkinCenterPending;
        const data = summarizeCheckinCenter(center);
        checkinCenterCache = { at: Date.now(), data };
        return { ok: true, stale: false, at: checkinCenterCache.at, data: checkinScopeOf(data) };
    } catch (error) {
        // 网关不通时页面每 30 秒会来问一次，日志按分钟收敛，别刷屏
        if (Date.now() - checkinCenterErrorAt > 60000) {
            checkinCenterErrorAt = Date.now();
            logLine('overview', `签到中心读取失败：${error.message}`);
        }
        return {
            ok: false,
            stale: Boolean(checkinCenterCache.data),
            at: checkinCenterCache.at,
            error: String(error?.message ?? error),
            data: checkinScopeOf(checkinCenterCache.data)
        };
    }
}

// GET 不再吃 force=1（跳缓存会真打网关 API，GET 可被跨站 <img> 触发）；手动刷新走 POST。
app.get('/api/router/checkin-center', async () => readCheckinCenter(false));
app.post('/api/router/checkin-center/refresh', async () => readCheckinCenter(true));

/**
 * AIHOT 模型榜单快照（每天 12:00 同步）：给不需要分页的老调用方留着的全量口。
 * 数据与调度无关，不含任何账号 / 凭据信息。
 */
app.get('/api/router/aihot-leaderboard', async () => aihotLeaderboard.status());

/**
 * AIHOT 模型榜单分页口（页面展示用）：读数据库 router_aihot_model，
 * 带关键词与国内/国外筛选；同步状态一并带回，页面顶部照旧显示更新时间。
 */
app.get('/api/router/aihot-models', async (request) => {
    const query = request.query ?? {};
    const page = await aihotLeaderboard.modelsPage({
        page: query.page,
        pageSize: query.pageSize,
        q: query.q,
        scope: query.scope
    });
    const status = aihotLeaderboard.status();
    return {
        ...page,
        updatedText: status.updatedText,
        fetchedAt: status.fetchedAt,
        lastAttemptAt: status.lastAttemptAt,
        lastError: status.lastError,
        running: status.running,
        nextAt: status.nextAt,
        totalAll: status.total
    };
});

/**
 * 价格计算诊断（只读）：把「账本金额怎么算出来的」与「哪些模型对不上」摊开。
 * 四块内容：
 *   · rules        —— 三套价格口径的说明 + 别名 / 倍率兜底规则表（当前有哪些兜底）；
 *   · stillUnpriced —— 现在按规则仍然算不出官方价的模型（真缺口：金额永远少算）；
 *   · staleUnpriced —— 现在算得出、但历史行冻着旧规则下的未计价数（要跑回填脚本才补得回）；
 *   · diffPrice     —— 算得出但渠道目录报价与 AIHOT 榜价不同的（渠道折扣 / 加价，不是错误）。
 * 不写任何数据：别名与倍率规则仍是代码里的两张表，本页只读展示。
 */
app.get('/api/router/price-audit', async () => {
    const audit = await buildPriceAudit({
        pool: routingStore.pool,
        gateway: priceAuditGateway,
        accessHub,
        aihot: priceAuditCost,
        log: (message) => logLine('price-audit', message)
    });
    return { ...audit, rules: priceFallbackRules() };
});

/**
 * 手动立即签到：不看时刻与开关，点一次跑一轮（今天已签的号自动跳过）。
 */
app.post('/api/router/makeup/run', async (request, reply) => {
    const result = checkinMakeup.runNow();
    if (!result.started) {
        reply.code(409).send({ error: '签到已经在跑，请等本轮结束' });
        return;
    }
    return { ok: true };
});

/**
 * 保存签到配置（整块 checkinMakeup）：走 routingStore 全量重写 + 版本锁，
 * 与运行参数页同一套保存路径；保存后立即生效（调度器每次现读）。
 */
app.put('/api/router/makeup/config', async (request, reply) => {
    const body = request.body ?? {};
    // 两种入参都认：{routing:{checkinMakeup:{…}}} 与 {checkinMakeup:{…}}
    const patch = body.routing?.checkinMakeup ?? body.checkinMakeup ?? null;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        reply.code(400).send({ error: '配置格式不对：checkinMakeup 必须是对象' });
        return;
    }
    const merged = { ...config.routing, checkinMakeup: patch };
    try {
        const saved = await routingStore.save(merged, body.revision);
        Object.assign(config.routing, saved.routing);
        configSource = 'mysql';
        const makeup = saved.routing.checkinMakeup;
        logLine('config', `签到配置已保存（revision ${saved.revision}）：${makeup.enabled ? '开' : '关'} · 早间预热 ${makeup.boot?.enabled ? `${makeup.boot.startTime} 起` : '关'} · 同渠道间隔 ${makeup.sameChannelGapMinSec}–${makeup.sameChannelGapMaxSec} 秒`);
        return {
            ok: true,
            routing: publicRouting(),
            source: configSource,
            db: routingStore.info(true)
        };
    } catch (error) {
        sendSaveError(reply, error);
    }
});

/**
 * 余额巡检状态：配置 + 每渠道队列进度 + 每号最近查询结果 + 网关自动查询现状。
 * 只读内存与网关账号快照（30 秒缓存），不触发查询、不写网关。
 */
app.get('/api/router/balance-patrol', async () => ({
    ...(await balancePatrol.status()),
    db: routingStore.info(true)
}));

/**
 * 保存余额巡检配置（整块 balancePatrol）：走 routingStore 全量重写 + 版本锁，保存即生效。
 *
 * 启用时硬校验互斥：网关只要还有一个账号的自动查询没关（`usageQuery.enabled=true`，
 * 或整个 `usageQuery` 缺失 = 网关缺省 60 秒自动查，**含已禁用号** —— 网关心跳不看
 * enabled），直接 409 拒绝并给出名单。巡检与网关自动查询不能同时开着 —— 否则等于
 * 又变回「网关到点就查」。运行期发现被重新打开（新号入库缺省就是开的）由巡检自己
 * 自动补写关闭，写不掉才暂停；这里只在「启用」这一刻要求先关干净。
 */
app.put('/api/router/balance-patrol', async (request, reply) => {
    const body = request.body ?? {};
    // 两种入参都认：{routing:{balancePatrol:{…}}} 与 {balancePatrol:{…}}
    const patch = body.routing?.balancePatrol ?? body.balancePatrol ?? null;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        reply.code(400).send({ error: '配置格式不对：balancePatrol 必须是对象' });
        return;
    }
    // 启用前硬校验：网关自动查询必须全部关掉
    if (patch.enabled === true) {
        const auto = await balancePatrol.gatewayAutoState();
        if (!auto.ok) {
            reply.code(503).send({ error: `读网关账号清单失败：${auto.error}` });
            return;
        }
        if (auto.autoOn.length > 0) {
            reply.code(409).send({
                error: `网关自动查询还没关（${auto.autoOn.length} 个号），先关闭再启用巡检`,
                autoOnCount: auto.autoOn.length,
                autoOn: auto.autoOn.slice(0, 20)
            });
            return;
        }
    }
    const merged = { ...config.routing, balancePatrol: patch };
    try {
        const saved = await routingStore.save(merged, body.revision);
        Object.assign(config.routing, saved.routing);
        configSource = 'mysql';
        const patrol = saved.routing.balancePatrol;
        logLine('config', `余额巡检配置已保存（revision ${saved.revision}）：${patrol.enabled ? '开' : '关'} · 默认轮转间隔 ${patrol.idleRangeSec.join('–')} 秒`);
        return {
            ok: true,
            routing: publicRouting(),
            source: configSource,
            db: routingStore.info(true)
        };
    } catch (error) {
        sendSaveError(reply, error);
    }
});

/**
 * 手动立即巡检：逐渠道各查一个号（后台串行跑，渠道之间按 gap 随机等待）。
 */
app.post('/api/router/balance-patrol/run', async (request, reply) => {
    const result = balancePatrol.runNow();
    if (!result.started) {
        const messages = {
            disabled: '余额巡检没开：先在页面启用（并关掉网关自动查询）',
            running: '巡检正在跑，请等本轮结束'
        };
        reply.code(409).send({ error: messages[result.reason] ?? '巡检没有开始' });
        return;
    }
    return { ok: true };
});

/**
 * 网关自动查询现状（只读）：每个启用账号的 usageQuery 开关与间隔。
 */
app.get('/api/router/balance-patrol/gateway', async () => balancePatrol.gatewayAutoState());

/**
 * 一键关闭网关自动查询：批量 POST /api/accounts/batch 的 usageQuery 动作，写后回读核对。
 * 只改 `usageQuery.enabled=false`，不碰凭证 / 限制器 / 其它账号设置。
 */
app.post('/api/router/balance-patrol/gateway/off', async (request, reply) => {
    const result = await balancePatrol.disableGatewayAutoQuery();
    if (!result.ok) {
        reply.code(502).send({ error: result.error || '关闭网关自动查询未完成', remaining: result.remaining });
        return;
    }
    return { ok: true, changed: result.changed };
});


/**
 * 余额区间限制状态：配置 + 逐号迟滞状态（攒分中 / 放量中）+ 网关阈值校准结果。
 * 只读内存与账号快照，不写网关。
 *
 * 按接入分流（`?access=<接入id>`，缺省 agent2api）：
 * - agent2api：账号来自 registry（裸渠道 id + 网关的 usage 视图）；
 * - 其它接入：账号来自接入层合并视图（复合渠道键 + 适配器给的 usage）。
 * 渠道清单与账号行都按接入过滤，两家同名渠道各看各的。
 */
app.get('/api/router/balance-range', async (request) => {
    const accessId = String(request.query?.access ?? '').trim() || 'agent2api';
    const labels = new Map();
    let providers = [];
    let accounts = [];
    if (accessId === 'agent2api') {
        const channels = registry.state.channels ?? [];
        for (const channel of channels) {
            const label = channel.label ?? channel.id;
            labels.set(channel.id, label);
            const family = familyKeyOf(channel.id, agent2apiFamilyMap()) || channel.id;
            if (!labels.has(family)) {
                labels.set(family, label);
            }
        }
        providers = channels.map(channel => ({
            provider: channel.id,
            label: channel.label ?? channel.id,
            family: familyKeyOf(channel.id, agent2apiFamilyMap()) || channel.id,
            accessId: 'agent2api',
            accessLabel: 'Agent2API'
        }));
        accounts = registry.state.accounts ?? [];
    } else {
        // 接入层：合并视图里的 provider 已是复合键（`workbuddy2api::wb`），配置键就用它
        const snapshot = accessHub.snapshot();
        const channels = (snapshot?.channels ?? []).filter(channel => channel.accessId === accessId);
        for (const channel of channels) {
            const label = channel.label ?? channel.channelId;
            labels.set(channel.id, label);
            labels.set(channel.channelId, label);
        }
        providers = channels.map(channel => ({
            provider: channel.id,
            label: channel.label ?? channel.channelId,
            family: balanceRangeFamilyKey(channel.id) || channel.id,
            accessId,
            accessLabel: channel.accessLabel ?? accessId
        }));
        accounts = (snapshot?.accounts ?? []).filter(account => account.accessId === accessId);
    }
    let sourceOptions = {};
    if (accessId === 'agent2api') {
        sourceOptions = buildBalanceRangeSourceOptions(accounts);
    }
    return {
        ...balanceRange.status(accounts, labels),
        accessId,
        providers,
        sourceOptions,
        db: routingStore.info(true)
    };
});

/**
 * 保存余额区间限制配置（整块 balanceRange）：走 routingStore 全量重写 + 版本锁。
 *
 * 校验走严格口径（validateBalanceRangeInput）：空值 / 非有限数 / 超上限 / ceil ≤ floor 直接 400 报错；
 * 同一渠道族的不同子渠道（如 `trae` 与 `trae-cn`）允许分开配置。
 *
 * 保存**只更新 Router 自己的选路配置**，绝不自动改网关 limiterGroups：
 * 网关阈值只在用户主动点「同步到网关」时才写一次（遵守 04-09 解耦口径）。
 * 例外：停用功能或移除渠道时仍触发还原（把本功能手动写过且未被人工改过的号交回原值）。
 */
app.put('/api/router/balance-range', async (request, reply) => {
    const body = request.body ?? {};
    // 两种入参都认：{routing:{balanceRange:{…}}} 与 {balanceRange:{…}}
    const patch = body.routing?.balanceRange ?? body.balanceRange ?? null;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        reply.code(400).send({ error: '配置格式不对：balanceRange 必须是对象' });
        return;
    }
    const errors = validateBalanceRangeInput(patch, {
        familyKeyOf: (provider) => balanceRangeFamilyKey(provider)
    });
    if (errors.length > 0) {
        reply.code(400).send({ error: errors.join('；') });
        return;
    }
    // 旧配置（保存前）：按精确配置键判断哪些条目被停用 / 移除，需要还原网关阈值
    const previous = config.routing?.balanceRange ?? {};
    let previousProviders = {};
    if (previous.providers && typeof previous.providers === 'object') {
        previousProviders = previous.providers;
    }
    const previousKeys = new Set(Object.keys(previousProviders));
    const merged = { ...config.routing, balanceRange: patch };
    try {
        const saved = await routingStore.save(merged, body.revision);
        Object.assign(config.routing, saved.routing);
        configSource = 'mysql';
        const range = saved.routing.balanceRange;
        logLine('config', `余额区间限制配置已保存（revision ${saved.revision}）：${range.enabled ? '开' : '关'} · ${Object.keys(range.providers).length} 个渠道`);
        // 配置版本 +1：正在跑的手动同步看到版本变了会停手，不按旧 floor 继续写
        balanceRange.markConfigChanged();
        let restoreStarted = false;
        // 停用功能 / 移除渠道：把网关上残留的旧阈值还原掉（仅还原本功能写过且未被人工改过的号）
        // restoreThresholds 内部同时按 famKey 与裸 provider 匹配，传被移除的精确配置键即可只还原对应渠道
        const nextKeys = new Set(Object.keys(range.providers));
        const droppedKeys = [...previousKeys].filter(key => !nextKeys.has(key));
        if (!range.enabled || droppedKeys.length > 0) {
            let families = null;
            if (range.enabled) {
                families = droppedKeys;
            }
            balanceRange.restoreThresholds({ families }).then(result => {
                if (result.ok === false && result.reason !== 'running') {
                    logLine('range', `保存后还原网关阈值未完成：${result.reason || `失败 ${result.failed} 个`}`);
                }
            }).catch(error => {
                logLine('range', `保存后还原网关阈值异常：${error?.message || error}`);
            });
            restoreStarted = true;
        }
        // 保存不再自动写网关阈值：网关限制器归用户管，需要一致时由用户手动点「同步到网关」
        return {
            ok: true,
            routing: publicRouting(),
            calibrateStarted: false,
            restoreStarted,
            source: configSource,
            db: routingStore.info(true)
        };
    } catch (error) {
        sendSaveError(reply, error);
    }
});

/**
 * 还原网关阈值：把本功能写进网关账号的余额跳过组恢复成原值。
 * 只处理「网关上的当前值仍等于本功能最后写入的值」的账号，人工改过的不覆盖（逐号报告）。
 *
 * 只对 Agent2API 有意义：网关阈值是 Agent2API 的概念，其它接入没有 limiterGroups 可写
 * （workbuddy2api 是零写接入）。传 access 非 agent2api 时直接 409。
 */
app.post('/api/router/balance-range/restore', async (request, reply) => {
    const body = request.body ?? {};
    const accessId = String(body.access ?? request.query?.access ?? '').trim() || 'agent2api';
    if (accessId !== 'agent2api') {
        reply.code(409).send({ error: '这家接入没有网关阈值可还原（只有 Agent2API 网关有 limiterGroups）' });
        return;
    }
    const families = Array.isArray(body.families) ? body.families : null;
    const result = await balanceRange.restoreThresholds({ families });
    if (result.reason === 'running') {
        reply.code(409).send({ error: '还原正在跑，请稍后再试' });
        return;
    }
    if (result.reason === 'accounts_failed') {
        reply.code(502).send({ error: `读网关账号失败：${result.error || '未知错误'}` });
        return;
    }
    return {
        ok: result.ok !== false,
        done: result.done ?? 0,
        skipped: result.skipped ?? 0,
        none: result.none ?? 0,
        failed: result.failed ?? 0,
        items: result.items ?? []
    };
});

/**
 * 手动同步阈值到网关（只有用户在页面主动点按钮才触发，系统绝不定时调用）：
 * 逐号串行写 limiterGroups，只改「与所选 sourceId 精确匹配」的余额跳过组的 threshold=floor，
 * 不改来源 id，写后回读核对。同步等结果返回，单号失败不影响其余（items 里逐号给原因）。
 *
 * 只对 Agent2API 有意义（其它接入没有 limiterGroups 可写），传 access 非 agent2api 时 409。
 */
app.post('/api/router/balance-range/calibrate', async (request, reply) => {
    const accessId = String(request.body?.access ?? request.query?.access ?? '').trim() || 'agent2api';
    if (accessId !== 'agent2api') {
        reply.code(409).send({ error: '这家接入没有网关限制器可同步（只有 Agent2API 网关有 limiterGroups）' });
        return;
    }
    const result = await balanceRange.calibrate('manual');
    if (result.reason === 'manual_only') {
        reply.code(403).send({ error: '网关阈值同步只允许手动触发，禁止自动写入' });
        return;
    }
    if (result.reason === 'disabled') {
        reply.code(409).send({ error: '余额区间限制没开：先在页面启用并配置渠道区间' });
        return;
    }
    if (result.reason === 'empty') {
        reply.code(409).send({ error: '还没有配置任何渠道的区间' });
        return;
    }
    if (result.reason === 'running') {
        reply.code(409).send({ error: '手动同步正在跑，请稍后再试' });
        return;
    }
    if (result.reason === 'accounts_failed') {
        reply.code(502).send({ error: `读网关账号失败：${result.error || '未知错误'}` });
        return;
    }
    return {
        ok: result.ok !== false,
        done: result.done ?? 0,
        unchanged: result.unchanged ?? 0,
        skipped: result.skipped ?? 0,
        failed: result.failed ?? 0,
        items: result.items ?? []
    };
});

app.get('/api/router/reserve/status', async () => ({
    ...gatewayReserve.status(),
    db: routingStore.info(true)
}));

/**
 * 手动轮换：force=false 只在「今天还没跑过」时开跑；force=true 重跑今天（按日期固定取值，
 * 幂等：值没变就不重复写）。实际写入在后台逐号跑，页面轮询状态看结果。
 */
app.post('/api/router/reserve/rotate', async (request, reply) => {
    const result = gatewayReserve.startRotate({
        trigger: request.body?.force === true ? 'manual-force' : 'manual',
        force: request.body?.force === true
    });
    if (!result.started) {
        const messages = {
            disabled: '保留积分已停用：轮换不会写网关。要用先在页面上启用',
            noProviders: '还没有配置任何渠道',
            running: '轮换正在跑，请等本轮结束',
            todayDone: '今天已经轮换过；要重跑请点「强制重跑今天」'
        };
        reply.code(409).send({ error: messages[result.reason] ?? '轮换没有开始' });
        return;
    }
    return { ok: true };
});

/**
 * 还原网关阈值：逐号把保留积分写进网关账号的余额跳过组移除，账号回到网关自己的缺省
 * （缺省含余额跳过的渠道补一条与缺省等价的显式规则，写空组会把缺省永久关掉）。
 * 只在停用状态下允许（开着的话下一轮轮换会立刻写回）。逐号串行、写后回读核对。
 */
app.post('/api/router/reserve/reset', async (request, reply) => {
    const result = await gatewayReserve.resetThresholds();
    if (!result.ok) {
        reply.code(409).send({ error: result.error });
        return;
    }
    return {
        ok: true,
        done: result.done,
        failed: result.failed,
        none: result.none,
        skipped: result.skipped,
        restored: result.restored,
        items: result.items
    };
});

/**
 * 补回网关缺省余额规则：给「缺省本来含余额跳过、现在却没有余额跳过组」的账号补一条
 * 与缺省等价的显式规则（余额 < 1 → 跳过）。默认只预览（dryRun），要真写网关得显式传 dryRun=false。
 * 只在保留积分停用时允许；逐号串行、写后回读核对。
 */
app.post('/api/router/reserve/restore-defaults', async (request, reply) => {
    const body = request.body ?? {};
    const result = await gatewayReserve.restoreDefaults({
        dryRun: body.dryRun !== false,
        providers: Array.isArray(body.providers) ? body.providers : null
    });
    if (!result.ok) {
        reply.code(409).send({ error: result.error });
        return;
    }
    return {
        ok: true,
        dryRun: result.dryRun,
        done: result.done,
        failed: result.failed,
        none: result.none,
        skipped: result.skipped,
        wouldWrite: result.wouldWrite,
        items: result.items
    };
});

/**
 * 保存保留积分配置（整块 gatewayReserve）：与运行参数页共用 routingStore 全量重写 + 版本锁。
 * 保存成功后当天立刻按新配置写一遍（按日期固定的取值，只有区间变了才会变），之后每天到点轮换。
 */
app.put('/api/router/reserve/config', async (request, reply) => {
    const body = request.body ?? {};
    // 两种入参都认：{routing:{gatewayReserve:{…}}} 与 {gatewayReserve:{…}}
    const patch = body.routing?.gatewayReserve ?? body.gatewayReserve ?? null;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        reply.code(400).send({ error: '配置格式不对：gatewayReserve 必须是对象' });
        return;
    }
    const merged = { ...config.routing, gatewayReserve: patch };
    try {
        const saved = await routingStore.save(merged, body.revision);
        Object.assign(config.routing, saved.routing);
        configSource = 'mysql';
        const reserve = saved.routing.gatewayReserve;
        logLine('config', `保留积分配置已保存（revision ${saved.revision}）：${reserve.enabled ? '开' : '关'} · 每天 ${reserve.dailyAt} · ${Object.keys(reserve.providers).length} 个渠道`);
        // 停用时不要顺手轮换：startRotate 在 enabled=false 时本就不开跑，这里只做显式记录，
        // 免得以后改 startRotate 语义时把「保存即写网关」带回来（停用不该写网关）
        const rotate = reserve.enabled
            ? gatewayReserve.startRotate({ trigger: 'save', force: true })
            : { started: false, reason: 'disabled' };
        return {
            ok: true,
            routing: publicRouting(),
            rotateStarted: rotate.started,
            rotateReason: rotate.reason ?? null,
            source: configSource,
            db: routingStore.info(true)
        };
    } catch (error) {
        sendSaveError(reply, error);
    }
});

/**
 * 更新日志：版本清单 + 当前版本号 + 格式问题清单（只读解析仓库根 CHANGELOG.md）。
 * 文件缺失或格式跑偏不报 503，problems 里带行号给页面提示；代理与其它页面不受影响。
 */
app.get('/api/router/iterlog', async () => ({
    version: iterLog.latest(),
    list: iterLog.list(),
    problems: iterLog.problems()
}));

/**
 * 轻量版本接口：顶栏「有新版本」轮询用。
 */
app.get('/api/router/iterlog/version', async () => ({ version: iterLog.latest() }));

/**
 * 上游更新检测（只读）：其他 clone 部署的实例据此知道该拉代码了。
 */
app.get('/api/router/update-check', async () => updateCheck.status());

/**
 * 网关版本（只读）：当前版本 / 最新版本 / 是否有更新 / 网关上次检查时间 / 下载页。
 */
app.get('/api/router/gateway-update', async () => gatewayUpdate.status());

/**
 * 请求流水尾部（内存环形 + data/requests-YYYYMMDD.jsonl）。
 * 附带当前流水涉及会话的标题映射 sessionTitles（只读内存缓存，没有标题的会话不在映射里）
 * 与会话标题同步状态 sessionTitleStatus（大屏显示「会话标题已连接 / 未连接」用）。
 */
app.get('/api/router/requests', async (request) => {
    const requests = store.recentRequests(Number(request.query?.limit ?? 50));
    const sessionIds = [];
    for (const row of requests) {
        if (!row) {
            continue;
        }
        const sessionId = row.sessionId;
        if (typeof sessionId === 'string' && sessionId) {
            sessionIds.push(sessionId);
        }
    }
    return {
        requests,
        sessionTitles: sessionTitles.pick(sessionIds),
        sessionTitleStatus: sessionTitles.stats()
    };
});

/**
 * 会话标题同步入口（只写内存缓存，不落库、不写文件）。
 * 主力机 ZCode 钩子经本机日报管家转发过来；只收 sessionId + title，缺字段回 400。
 */
app.post('/api/router/zcode-session-title', async (request, reply) => {
    const body = request.body;
    let sessionId = '';
    let title = '';
    if (body && typeof body === 'object') {
        if (typeof body.sessionId === 'string') {
            sessionId = body.sessionId;
        }
        if (typeof body.title === 'string') {
            title = body.title;
        }
    }
    const saved = sessionTitles.set(sessionId, title);
    if (!saved) {
        reply.code(400).send({ error: '缺少有效的 sessionId 或 title' });
        return;
    }
    return { ok: true, sessionId: saved.sessionId, title: saved.title, changed: saved.changed };
});

/**
 * 换号流水尾部（内存环形 + data/switches-YYYYMMDD.jsonl）。
 * 每条带决策快照：候选渠道排序键 + 淘汰原因 + 换号原因。
 *
 * 带 `sessionId` 或 `requestId` 时改查当天流水的该会话全部换号明细（大屏点击链路用）：
 * 换号流水只有 requestId，服务端从请求流水映射到会话，并去掉庞大的 decision 快照。
 */
app.get('/api/router/switches', async (request) => {
    const sessionId = String(request.query?.sessionId ?? '').trim();
    const requestId = String(request.query?.requestId ?? '').trim();
    if (sessionId || requestId) {
        return collectSessionSwitches({
            dataDir: DATA_DIR,
            sessionId,
            requestId,
            now: Date.now()
        });
    }
    return { switches: switchLog.recentSwitches(Number(request.query?.limit ?? 50)) };
});

// 对外 OpenAI 兼容接口（/v1/models、/v1/chat/completions，SSE 直通）
app.addHook('onClose', async () => {
    if (dailyCallLimit) {
        dailyCallLimit.stop();
    }
});

registerProxy({
    app,
    config,
    registry,
    scheduler,
    channelState,
    store,
    switchLog,
    waitQueue,
    externalInflight,
    accessHub,
    dailyCallCounter: (provider, accountId) => {
        if (dailyCallLimit) {
            dailyCallLimit.record(accountId);
        }
    },
    sessionBinding
});

// 非接口路径回退到 index.html（前端单页），接口路径返回 404 JSON。
// 用 isApiPath（解码 + 绝对形式归一）：绝对形式请求的接口路径也回 404 JSON，不吐 index.html。
app.setNotFoundHandler((request, reply) => {
    const url = request.raw.url ?? '';
    if (isApiPath(url)) {
        reply.code(404).send({ error: 'not found' });
        return;
    }
    const indexFile = path.join(webDistDir, 'index.html');
    if (fs.existsSync(indexFile)) {
        reply.type('text/html; charset=utf-8').send(fs.readFileSync(indexFile));
        return;
    }
    reply.code(404).send({ error: 'web 尚未构建：请先在 web 目录执行 npm run build' });
});

await app.listen({ host: config.listen.host, port: config.listen.port });
logLine('startup', `agent2api-router 已启动 http://${config.listen.host}:${config.listen.port}`);
logLine('startup', hasWebDist ? '前端静态资源已挂载（web/dist）' : 'web/dist 不存在，先构建前端');