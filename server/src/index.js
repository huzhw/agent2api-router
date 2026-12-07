import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { ROOT_DIR, ensureDataDir, loadConfig, logLine, createAuthChecker, csrfAllowed, buildCsrfHosts, readGatewayKey, hostAllowed, isApiPath } from './config.js';
import { createRoutingStore } from './routingStore.js';
import { createRegistry } from './registry.js';
import { createGatewayClient } from './gatewayClient.js';
import { createCheckinMakeup } from './checkinMakeup.js';
import { createGatewayReserve } from './gatewayReserve.js';
import { createGatewayCheckinSwitch } from './gatewayCheckinSwitch.js';
import { createAihotLeaderboard } from './aihotLeaderboard.js';
import { createIterLog } from './iterLog.js';
import { createUpdateCheck } from './updateCheck.js';
import { createGatewayUpdate } from './gatewayUpdate.js';
import { createOverviewBrief, summarizeCheckinCenter } from './overviewBrief.js';
import { createLedger } from './ledger.js';
import { resolveProviderAliases, historyMembersByFamily } from './channelHistory.js';
import { createChannelRank } from './channelRank.js';
import { createRequestArchive } from './requestArchive.js';
import { createChannelState } from './channelState.js';
import { createStatePersistence } from './statePersistence.js';
import { createWaitQueue } from './waitQueue.js';
import { createChannelMetrics } from './channelMetrics.js';
import { createScheduler } from './scheduler.js';
import { createExternalInflight } from './externalInflight.js';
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
import { resolveModelGroup } from '../../shared/modelMeta.js';
import { channelFamiliesOf, familyKeyOf } from '../../shared/channelFamily.js';
import { buildCheckinScope } from '../../shared/checkinScope.js';
import { buildLockRules } from './lockRules.js';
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

/**
 * 任务失败台账保留期清理：启动清一次，之后每 24 小时清一次。
 * 保留天数走 routing.taskFailKeepDays（0 = 不清理）；库不可用时 pruning 静默返回 0。
 */
async function pruneTaskFails() {
    const days = Number(config.routing.taskFailKeepDays ?? 30);
    const removed = await routingStore.pruneTaskFails(days);
    if (removed > 0) {
        logLine('config', `任务失败台账已清理 ${removed} 条（保留 ${days} 天）`);
    }
}
pruneTaskFails();
setInterval(pruneTaskFails, 24 * 60 * 60 * 1000).unref();

// 惩罚状态 Redis 持久化：先建持久化层与渠道状态，registry 的活跃号续期要用它们
const persistence = createStatePersistence({ redis: config.redis, logLine });
const channelState = createChannelState(config, persistence);
// 渠道排序表：所有页面渠道先后的唯一真源，定时任务按消耗账本累计刷新（registry 只读它）
const channelRank = createChannelRank({ pool: routingStore.pool, logLine });
const registry = createRegistry(config, {
    routingStore,
    channelRank,
    // 排序数据源 = 消耗账本（历史折叠账 + 今天活水），30 分钟一轮；读不到就沿用表里上一份
    readChannelTotals: () => ledger.ledgerBrief(),
    persistenceHooks: {
        /** 账号同步成功时续期活跃号键（statePersistence 内部按小时节流） */
        refreshActiveAccounts: () => persistence.refreshActiveAccounts(
            channelState.snapshot()
                .filter(channel => channel.activeAccountId)
                .map(channel => ({ provider: channel.provider, accountId: channel.activeAccountId }))
        ),
        /**
         * 账号同步成功后重算渠道族并灌入 channelState（2026-12-06 起）：
         * 同家上游的插件条目（raccoon / raccoon-plugin、trae / trae-cn）共享调度状态。
         * 族表随账号清单自动更新：新加 xx-plugin 渠道下一轮同步自动归族，不用改代码。
         */
        refreshChannelFamilies: () => {
            const ids = new Set(registry.state.accounts.map(account => account.provider));
            const labels = new Map();
            for (const channel of registry.state.channels ?? []) {
                ids.add(channel.id);
                labels.set(channel.id, channel.label ?? '');
            }
            // 显示名桥接：插件条目 id 与主渠道命名可以完全不同构（doubao-work vs
            // doubaowork），靠网关 label 去掉「· Magpie」后缀比对归族
            const families = channelFamiliesOf([...ids], { labels });
            channelState.setFamilyMap(families);
        }
    }
});
// 实测健康分：从网关请求流水增量算每条「渠道 × 模型」的首字延迟与成功率
const metrics = createChannelMetrics(config);
// 外部并发闸：渠道上游是别的号池入口时，后台读入口在飞数，选路前先看它满没满
const externalInflight = createExternalInflight({ config, logLine });
externalInflight.start();
const scheduler = createScheduler({ config, channelState, registry, metrics, externalInflight });
const store = createStateStore(config);
const switchLog = createSwitchLog(config);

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
    // 签到错峰按族算间隔：同家上游的插件条目（raccoon / raccoon-plugin）的号互相守 30–60 分钟
    familyKeyOf: (provider) => familyKeyOf(provider, currentFamilyMap()),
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
    // 保留积分按族算：配置写主渠道，同族插件条目自动继承同一档区间（页面按族分组）
    familyKeyOf: (provider) => familyKeyOf(provider, currentFamilyMap()),
    familyMembers: (key) => currentFamilyMap().get(key) ?? [key],
    // 插件申报的缺省限制器：还原 / 补回缺省余额规则时按它判断「这家缺省本来有没有余额跳过」
    providerDefaultLimiters: (provider) => registry.providerDefaultLimiters(provider),
    logLine
});
// AIHOT 模型榜单：每天 12:00（北京时间）抓一次；编程分是调度基础分的一档，其余维度只做展示
const aihotLeaderboard = createAihotLeaderboard({ logLine, pool: routingStore.pool });
// 网关签到自动守卫：Router 全包签到，自动停掉网关主轮与补签轮，并每 5 分钟巡检
const gatewayCheckinSwitch = createGatewayCheckinSwitch({ config, logLine });
// 更新日志（迭代版本）：每天 12:00 把 git 新提交叠成一条版本记录；页面可手动收录
const iterLog = createIterLog({ routingStore, logLine });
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
// 等待队列：没有可用渠道时先进先出排队，渠道一空出来就唤醒队首
const waitQueue = createWaitQueue({ tickMs: 1000 });
waitQueue.start();
metrics.start();
registry.start();
// 先自动停掉网关自动签到，再启动 Router 自己的签到轮
gatewayCheckinSwitch.start();
checkinMakeup.start();
// 保留积分：每分钟看一次到没到点；开机时今天没跑过就补跑（开关关着则什么都不做）
gatewayReserve.start();
aihotLeaderboard.start();
// 更新日志：先建表 / 补起始记录，再开定时；库不可用也不阻塞启动，后续收录会自愈
iterLog.init()
    .then((version) => {
        logLine('iter', `更新日志已载入，当前版本 ${version || '（空）'}`);
    })
    .catch((error) => {
        logLine('iter', `更新日志初始化失败（库不可用？）：${error.message}`);
    })
    .finally(() => {
        iterLog.start();
    });
updateCheck.start();
gatewayUpdate.start();
// 消耗账本：开机补账（距上次同步超 55 分钟才补）+ 每小时第 8 分同步 + 失败退避重试
ledger.start();
// 明细归档：每 10 分钟搬一轮增量 + 每天 04:10 折叠清理；启动 15 秒后先补一轮
requestArchive.start();

// 启动恢复：把 Redis 里还没过期的惩罚状态灌回内存（Redis 不可用时按空状态启动，不阻塞服务）。
// 活跃号按首轮同步到的账号清单校验：账号已删（清单里有别的号、偏偏没有它）就号与锁整对丢弃；
// 清单还没同步完（为空）视为未知，先恢复——否则启动竞态会把全部活跃号误杀。
// Redis 键自 2026-12-06 起按族键存（同族共享一条状态）：provider 是族键不是真渠道 id，
// 校验放宽成「族内任一渠道有这个号」——族键 raccoon 收到号 x，raccoon / raccoon-plugin 里
// 任何一个账号清单有 x 都算存在；独立渠道族键 = 渠道 id，行为与原来一致。
const restoredState = await persistence.restore(channelState, {
    accountExists: (provider, accountId) => {
        const accounts = registry.state.accounts;
        if (accounts.length === 0) {
            return true;
        }
        const memberIds = new Set([provider]);
        for (const family of channelState.familyMapSnapshot()) {
            if (family.key === provider) {
                for (const id of family.members) {
                    memberIds.add(id);
                }
                break;
            }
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
        if (authOk(request.method, request.raw.url ?? '', request.headers)) {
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

if (hasWebDist) {
    await app.register(fastifyStatic, {
        root: webDistDir,
        prefix: '/'
    });
}

app.get('/healthz', async () => ({
    ok: true,
    service: 'agent2api-router',
    // 迭代版本：与侧栏 / 更新提示同一份内存值；库还没载入时给占位，不阻塞健康检查
    version: iterLog.latest() || 'v0.0'
}));

/**
 * AIHOT 榜单任务的台账行：它不是网关同步任务（独立定时器），
 * 这里拼进 state.tasks，让「定时任务」页能看见运行结果与下次时刻。
 */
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
 * 更新日志任务的台账行：每天 12:00 自动收录，页面手动「立即收录」走同一套逻辑。
 */
function iterTaskRow() {
    const status = iterLog.status();
    return {
        label: '更新日志',
        desc: 'git 提交自动叠迭代版本',
        descDetail: '每天 12:00（北京时间）读 .git/logs/HEAD，把基线之后的新提交合并成一条版本记录；也可在「更新日志」页手动收录',
        source: '.git/logs/HEAD',
        /** 任务类型：读本地 git 日志叠版本记录，不碰网关 */
        kind: '记录',
        intervalSec: 24 * 60 * 60,
        lastAt: status.lastAt,
        lastMs: null,
        lastOk: status.lastOk,
        lastDetail: status.lastResult || status.lastError,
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
 * 手动触发一个定时任务：按任务名分发到各自的跑法。
 * registry 里的同步 / 维护任务走 registry.runTaskNow（与自动跑同一条记账路径）；
 * 独立模块各有自己的 runNow / sync。
 * 只回「有没有启动」，成败看台账 —— 池自动维护这类要跑几十秒，同步等回包会让页面超时。
 */
const MANUAL_TASK_RUNNERS = {
    'AIHOT 榜单': () => aihotLeaderboard.runNow(),
    '更新日志': async () => {
        const result = await iterLog.sync();
        if (result?.reason === 'running') {
            return { ok: false, reason: 'running' };
        }
        return { ok: result?.ok === true, reason: 'done' };
    },
    '上游更新检测': () => updateCheck.runNow(),
    '网关版本': () => gatewayUpdate.runNow(),
    '消耗账本同步': async () => {
        const result = await ledger.syncNow({ trigger: 'manual' });
        if (result.skipped) {
            return { ok: false, reason: 'running' };
        }
        return { ok: result.ok === true, reason: 'done' };
    },
    '明细归档': async () => {
        const result = await requestArchive.syncArchiveRows({ trigger: 'manual' });
        if (result.skipped) {
            return { ok: false, reason: 'running' };
        }
        return { ok: result.ok === true, reason: 'done' };
    }
};

app.post('/api/router/tasks/run', async (request, reply) => {
    const label = String(request.body?.label ?? '').trim();
    if (!label) {
        reply.code(400).send({ error: '缺少任务名 label' });
        return;
    }
    const standalone = MANUAL_TASK_RUNNERS[label];
    const result = standalone
        ? await standalone()
        : await registry.runTaskNow(label);
    if (result.reason === 'unknown') {
        reply.code(400).send({ error: `没有这个任务：${label}` });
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
    logLine('tasks', `手动触发任务：${label}（${result.reason === 'started' ? '已启动' : result.ok ? '成功' : '失败'}）`);
    return { ok: true, label, started: result.reason === 'started', lastOk: result.ok === true };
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
    tasks: [...registry.state.tasks, aihotTaskRow(), iterTaskRow(), updateCheck.task(), gatewayUpdate.task(), ledgerTaskRow(), archiveTaskRow()],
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

// ── 消耗账本 / 明细归档（2026-12-04 从日报管家面板搬入，读数都出自自己的两张表） ──

/**
 * 消耗小账：今日（网关库现算活水）/ 累计（两层折叠账）/ 模型分布 / 每渠道累计 / 起用日与上次同步。
 * 总览「消耗小账」卡与「日报台账」页共用这一个读数；60 秒缓存由调用方（页面轮询）控制。
 */
app.get('/api/router/ledger', async () => ({
    ...(await ledger.ledgerBrief()),
    // 渠道排序表（所有页面渠道先后只认这份 sort_no）：随账本一起下发，省一次请求
    channelOrder: { at: channelRank.updatedAt(), count: channelRank.size(), providers: channelRank.list() }
}));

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
    db: routingStore.info(true)
}));

/**
 * 请求汇总：当月逐日一行、往月每月一行 —— 数据源是自己的折叠账（agent2api_usage_daily，
 * period 两层，每小时同步）+ 今天网关库现算（活水）。
 */
app.get('/api/router/ledger/monthly', async () => ledger.readMonthlyMerged());

/**
 * 逐条请求明细（读自己的归档表 agent2api_usage_row）：筛选（日期/渠道/成败/搜账号名·模型）
 * + 后端分页 + 当前筛选合计块。fold=1：明细翻到底接着翻「已折叠的日汇总」行。
 * fresh=1（「最近调用」卡头「刷新」）：先现搬一轮归档增量再回读，不等下一个归档周期。
 */
app.get('/api/router/ledger/requests', async (request) => {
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
app.post('/api/router/ledger/requests/refresh', async () => {
    await requestArchive.syncArchiveRows({ trigger: 'manual' })
        .catch(() => { /* 搬失败照旧读现有归档，错误由页面读数体现 */ });
    return requestArchive.readRequests({});
});

/**
 * 手动补一轮：账本同步（sync=ledger）与明细归档搬运（sync=archive）。
 * 页面「日报台账」卡头按钮用；正在跑时回 409（ skipped=true 不算失败）。
 */
app.post('/api/router/ledger/sync', async (request, reply) => {
    const which = String(request.body?.sync ?? 'ledger');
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
 * 提供商图标（base64 data URL，约 700KB）：低频拉取、单独下发，
 * 不随 15 秒的状态轮询搬运。页面拉一次即可，失败回落首字母头像。
 * `presets` 是「自定义渠道 → 预置图标键」的映射（网关不给自定义渠道图标，
 * 界面按这个键到本地 /provider-icons/<键>.png 找图）。
 */
app.get('/api/router/provider-icons', async (request, reply) => {
    reply.header('Cache-Control', 'public, max-age=1800');
    return {
        icons: registry.state.providerIcons,
        presets: registry.state.providerPresets
    };
});

app.get('/api/router/channels', async () => ({
    channels: registry.state.channels
}));

/**
 * 渠道族只读视图（设置页「渠道族」）：每族的成员渠道、账号数与判定依据。
 * 族表在账号同步后自动算（channelFamiliesOf 名称亲和判族），这里只读不改。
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
    for (const family of channelState.familyMapSnapshot()) {
        seen.add(family.key);
        families.push({
            key: family.key,
            members: family.members,
            accounts: family.members.reduce((sum, id) => sum + (accountCount.get(id) ?? 0), 0),
            /** 判定依据：单成员族是「独立渠道」，多成员族是「名称亲和（<base><后缀>）」 */
            basis: family.members.length > 1 ? '名称亲和' : '独立渠道',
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
 * 外部并发闸读数（只读）：哪些渠道受闸、入口当前在飞 / 上限、读数新不新鲜。
 * 只出数值与时刻，不含入口返回的其它内容（那里带入口的网关密钥）。
 */
app.get('/api/router/external-inflight', async () => externalInflight.status());

/**
 * WorkBuddy Hub 模型清单（只读展示）：接入另一个反代的 OpenAI 兼容接口。
 * Hub 没起时返回 ok:false，页面只少这一块，不影响主表；5 秒超时。
 * 地址默认 127.0.0.1:18791，可用环境变量 WORKBUDDY_HUB_BASE 覆盖。
 * 只展示架构师指定的三个模型（id 与 hub /v1/models 对齐）。
 */
const WORKBUDDY_HUB_BASE = process.env.WORKBUDDY_HUB_BASE ?? 'http://127.0.0.1:18791';
const WORKBUDDY_MODEL_IDS = new Set([
    'minimax-m3.1-flash',
    'deepseek-v4.1-flash',
    'glm-5.3-flash'
]);

app.get('/api/router/workbuddy-models', async () => {
    try {
        const response = await fetch(`${WORKBUDDY_HUB_BASE}/v1/models`, {
            signal: AbortSignal.timeout(5000)
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const payload = await response.json();
        const models = Array.isArray(payload?.data) ? payload.data : [];
        return {
            ok: true,
            baseUrl: WORKBUDDY_HUB_BASE,
            models: models
                .filter((item) => WORKBUDDY_MODEL_IDS.has(item.id))
                .map((item) => ({
                    id: item.id,
                    name: item.name ?? item.id,
                    ownedBy: item.owned_by ?? ''
                }))
        };
    } catch (error) {
        return {
            ok: false,
            baseUrl: WORKBUDDY_HUB_BASE,
            models: [],
            error: error?.message ?? String(error)
        };
    }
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
    const pricing = registry.entryPricing(provider, model);
    if (!pricing) {
        return null;
    }
    const result = estimateRequestCost({
        pricing,
        catalogPricing: registry.catalogPricing(),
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
 * 跨渠道的粘性 / 在飞 / 最久没服务是运行时值，本接口不含。
 */
app.get('/api/router/ranking', async () => {
    const routing = config.routing ?? {};
    const capability = routing.modelCapability && typeof routing.modelCapability === 'object' && !Array.isArray(routing.modelCapability)
        ? routing.modelCapability
        : {};
    const aliases = routing.modelAliases && typeof routing.modelAliases === 'object' && !Array.isArray(routing.modelAliases)
        ? routing.modelAliases
        : {};
    const pools = registry.getPools();
    const priorityMode = String(routing.channelPriorityMode ?? 'capAsc') === 'capDesc' ? 'capDesc' : 'capAsc';
    // 尝试顺序（1 起）：按渠道内最小启用模型的上下文 / 输出规格档从小到大编号
    const channelOrders = computeChannelOrders(
        pools,
        (provider, model) => registry.isModelEnabled(provider, model) !== false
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
    const rows = [];
    const memberByKey = new Map();
    for (const pool of pools) {
        for (const member of pool.members ?? []) {
            const order = providerOrder.get(member.provider);
            const orderInfo = channelOrders.get(member.provider);
            memberByKey.set(`${member.provider}\u0000${member.model}`, member);
            // 来源判定先取出来：模型评分与扣分小字共用同一次查询，页面口径与调度一致
            const route = routeVerdictOf(member.provider, member.model);
            const capScore = capabilityScoreOf(member.provider, member.model, capability, aliases);
            // 来源扣分（按比例算出实际扣掉的分）：没基础分（其他组）时置空，页面不显示小字
            const capPenalty = capScore === null
                ? null
                : capabilityPenaltyOf(member.provider, member.model, capability, aliases);
            rows.push({
                poolId: pool.id,
                poolName: pool.name,
                provider: member.provider,
                model: member.model,
                capScore,
                // 扣前基础分：排行页悬停要写「基础分 − 扣分 = 扣后分」，前端直接相减会有浮点尾数
                capBase: capScore === null ? null : Math.round((capScore + capPenalty) * 10) / 10,
                capPenalty,
                observed: metrics.scoreOf(member.provider, member.model),
                observedRank: observedRankOf(metrics, routing, member.provider, member.model),
                official: officialnessOf(member.provider, member.model),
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
                enabled: registry.isModelEnabled(member.provider, member.model),
                accountCount: Array.isArray(member.accounts) ? member.accounts.length : 0
            });
        }
    }
    // 排序：capAsc 为尝试顺序升序 → 模型评分降序 → 实测健康分降序 → 官方来源降序 → 规格档升序 → 上下文升序 → 输出升序 → 渠道名
    // capDesc 跳过尝试顺序，直接从模型评分降序起排（与调度器同一口径）
    rows.sort((left, right) => {
        if (priorityMode !== 'capDesc') {
            const leftTier = left.channelOrder ?? Number.MAX_SAFE_INTEGER;
            const rightTier = right.channelOrder ?? Number.MAX_SAFE_INTEGER;
            if (leftTier !== rightTier) {
                return leftTier - rightTier;
            }
        }
        const leftCap = left.capScore ?? -1;
        const rightCap = right.capScore ?? -1;
        if (leftCap !== rightCap) {
            return rightCap - leftCap;
        }
        if (routing.useObservedMetrics !== false && left.observedRank !== right.observedRank) {
            return right.observedRank - left.observedRank;
        }
        if (left.official !== right.official) {
            return right.official - left.official;
        }
        if (left.maxTier !== right.maxTier) {
            return left.maxTier - right.maxTier;
        }
        if (left.contextTokens !== right.contextTokens) {
            return left.contextTokens - right.contextTokens;
        }
        if (left.outputTokens !== right.outputTokens) {
            return left.outputTokens - right.outputTokens;
        }
        if (left.provider !== right.provider) {
            return left.provider.localeCompare(right.provider);
        }
        return left.model.localeCompare(right.model);
    });
    // 名次按全量排序定死：前端搜索过滤后仍显示全量名次，不重新编号
    rows.forEach((row, index) => {
        row.rank = index + 1;
    });

    // 跨渠道冠军：每个渠道取渠道内排序第 1 的启用条目当代表，再按跨渠道键排
    const now = Date.now();
    const champions = [];
    const seenProviders = new Set();
    for (const row of rows) {
        if (!row.enabled || seenProviders.has(row.provider)) {
            continue;
        }
        seenProviders.add(row.provider);
        const member = memberByKey.get(`${row.provider}\u0000${row.model}`);
        const accounts = Array.isArray(member?.accounts) ? member.accounts : [];
        const state = channelState.stateOf(row.provider);
        // 粘性档与 scheduler 同口径：活跃号能服务该条目 = 0；没活跃号 = 1；
        // 活跃号接不了但渠道在飞清零且换号锁空闲 = 2；其余 = 暂不可选（null）
        let sticky = null;
        if (state.activeAccountId && accounts.includes(state.activeAccountId)) {
            sticky = 0;
        } else if (!state.activeAccountId) {
            sticky = 1;
        } else if (state.inFlight === 0 && !channelState.isSwitchLocked(row.provider, now)) {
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
             * （同族的 raccoon 与 raccoon-plugin 两行会显示同一个活跃号与在飞数），
             * 页面据此打「族」标，避免被当成数据重复
             */
            familyKey: familyKeyOf(row.provider, currentFamilyMap()),
            members: currentFamilyMap().get(familyKeyOf(row.provider, currentFamilyMap())) ?? [row.provider]
        });
    }
    // 跨渠道排序：与调度器共用同一个比较器（尝试顺序 → 模型评分 → 实测健康分 → 官方性 → 成本 → 粘性 → 在飞 → 最久没服务 → 渠道名）
    const compareCtx = {
        mode: priorityMode,
        costMode: 'off',
        useObserved: routing.useObservedMetrics !== false
    };
    champions.sort((left, right) => compareChannelCandidates(left, right, compareCtx));
    champions.forEach((item, index) => {
        item.rank = index + 1;
    });

    return { at: now, pools: pools.length, rows, champions, mode: compareCtx.mode };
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
    if (configSource === 'file') {
        const reloaded = await routingStore.tryReload();
        if (reloaded) {
            Object.assign(config.routing, reloaded);
            configSource = 'mysql';
            logLine('config', 'MySQL 已恢复，路由配置切回数据库真源');
        }
    }
    const connected = await routingStore.ping();
    return {
        routing: config.routing,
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

app.put('/api/router/config', async (request, reply) => {
    const body = request.body ?? {};
    const patch = body.routing ?? body;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        reply.code(400).send({ error: '配置格式不对：routing 必须是对象' });
        return;
    }

    // 页面按分区提交，先与内存里的当前配置合并，避免把别的分区重置成默认值
    const merged = { ...config.routing, ...patch };
    try {
        const saved = await routingStore.save(merged, body.revision);
        Object.assign(config.routing, saved.routing);
        configSource = 'mysql';
        logLine('config', `策略已保存到 MySQL（revision ${saved.revision}）：并发 ${saved.routing.maxInFlightPerChannel} / 升级线 ${saved.routing.tierUpgradeContext} / ${saved.routing.tiers.length} 档`);
        await registry.syncRoutingGroups();
        return {
            ok: true,
            routing: config.routing,
            source: configSource,
            db: routingStore.info(true)
        };
    } catch (error) {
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
});

/**
 * 运行时状态：各渠道活跃号、在飞、换号锁、冷却表 + 路由参数。
 *
 * 活跃号与冷却号原本只带 id，管理台「当前账号」列只能显示 8 位短号；
 * 这里按账号表拼一次真实账号名一起下发（账号表接口 170KB 级，不能让 5 秒轮询去拉）。
 */
app.get('/api/router/status', async () => {
    /** 账号 id → 账号名：每次请求重建一次，账号同步完立刻生效，不缓存旧名 */
    const accountNames = new Map(
        (registry.state.accounts ?? []).map(account => [account.id, account.name ?? ''])
    );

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

    const channels = channelState.snapshot().map(channel => ({
        ...channel,
        /** 族成员渠道 id（单成员族 = 独立渠道）；前端把族键状态摊回成员渠道显示 */
        members: membersOfFamily(channel.provider),
        activeAccountName: accountNameOf(channel.activeAccountId),
        cooldowns: (channel.cooldowns ?? []).map(item => ({
            ...item,
            accountName: accountNameOf(item.accountId)
        }))
    }));

    return {
        channels,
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
        routing: config.routing,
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

    // ① 账号冷却：失败策略冷却的号（429 / 401 / 403 / 40302 / 慢超时 / 单号组缺失）
    for (const channel of channelState.snapshot(now)) {
        for (const item of channel.cooldowns ?? []) {
            locks.push({
                type: 'accountCooldown',
                provider: channel.provider,
                accountId: item.accountId,
                until: item.until,
                reason: item.reason || inferCooldownCause(item.until - now),
                inferred: !item.reason,
                at: item.at ?? 0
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
            reason: item.reason || '403 号×模型权限受限（同号其他模型照常）',
            inferred: !item.reason,
            at: item.at ?? 0
        });
    }

    // ⑥ 429 升级计数：窗口内反复撞限流的号（还没升级成锁，但快了）
    for (const strike of channelState.rateLimitStrikesSnapshot(now)) {
        locks.push({
            type: 'rateLimitStrikes',
            provider: strike.provider,
            accountId: strike.accountId,
            until: null,
            reason: `该渠道窗口内第 ${strike.strikes} 次 429（满 ${strike.threshold} 次升级锁号）`,
            inferred: false,
            strikes: strike.strikes,
            threshold: strike.threshold,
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
                reason: gatewayLimitedReason(account.limitedReason),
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
    const accountNames = new Map();
    for (const account of registry.state.accounts ?? []) {
        accountNames.set(account.id, account.name);
    }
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
    for (const pool of registry.getPools() ?? []) {
        for (const member of pool.members ?? []) {
            const provider = String(member.provider ?? '');
            const model = String(member.model ?? '');
            if (!provider || !model) {
                continue;
            }
            // 运行时惩罚按族键存（channelState 归一），查表前把真渠道 id 归成族键 ——
            // 否则插件条目（raccoon-plugin）永远查不到同族主渠道学来的图片屏蔽 / 工具标记，
            // 页面「自动」列与调度实际行为相反。人工名单与目录仍按真渠道。
            const family = familyKeyOf(provider, familyMap);
            // 视觉：默认（目录）/ 自动（运行时屏蔽）/ 人工（有 / 无 / 跟随）
            const catalogImages = member.capabilities?.supportsImages === true;
            const manualVision = visionEnabled.has(provider) ? 'on' : (visionDisabled.has(provider) ? 'off' : null);
            const block = blockByKey.get(`${family}\u0000${model}`)
                ?? blockByKey.get(`${family}\u0000*`)
                ?? null;
            // 生效优先级：运行时失败 > 人工标注 > 目录默认
            const visionEffective = manualVision === 'off'
                ? false
                : (block ? false : (manualVision === 'on' ? true : catalogImages));
            // 上下文：默认（目录声明）/ 自动（ctxcap）/ 人工（contextLimits），生效取三者最小
            const declaredContext = Number(member.capabilities?.maxInputTokens) || 0;
            const manualContext = Math.round(Number(contextLimits[`${provider}|${model}`]) || 0) || null;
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
            const manualTool = toolEnabled.has(provider) ? 'on' : (toolDisabled.has(provider) ? 'off' : null);
            const toolEffective = manualTool === 'off'
                ? false
                : (manualTool === 'on' ? true : catalogTool);
            entries.push({
                provider,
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
            visionBlockSec: Number(config.routing.visionBlockSec ?? 3600),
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
app.get('/api/router/locks/rules', async () => buildLockRules(config.routing));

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

/** 网关侧受限原因的人话文案。 */
function gatewayLimitedReason(reason) {
    if (reason === 'cooldown') {
        return '网关侧冷却';
    }
    if (reason === 'balance') {
        return '余额低于阈值（网关跳过）';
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
    fails: await routingStore.recentTaskFails(Math.min(Math.max(1, Number(request.query?.limit) || 20), 200))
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
    const familyMap = currentFamilyMap();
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
            routing: config.routing,
            source: configSource,
            db: routingStore.info(true)
        };
    } catch (error) {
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
});

/**
 * 保留积分（网关层）状态：配置 + 今天各渠道的取值计划 + 账号数 / 余额范围 / 预计跳过数 +
 * 最近一轮逐号结果。只读内存与网关账号快照，不触发任何网关写。
 */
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
            routing: config.routing,
            rotateStarted: rotate.started,
            rotateReason: rotate.reason ?? null,
            source: configSource,
            db: routingStore.info(true)
        };
    } catch (error) {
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
});

/**
 * 更新日志（迭代版本）：列表 + 当前版本号。
 * 库不可用时回 503，页面提示「数据库不可用」；代理与其它页面不受影响。
 */
app.get('/api/router/iterlog', async (request, reply) => {
    try {
        return { version: iterLog.latest(), list: await iterLog.list() };
    } catch (error) {
        reply.code(503).send({ error: error.message });
    }
});

/**
 * 轻量版本接口：顶栏「有新版本」轮询用，只读内存，不查库。
 */
app.get('/api/router/iterlog/version', async () => ({ version: iterLog.latest() }));

/**
 * 手动立即收录：与每天 12:00 的定时收录同一套逻辑；正在收录时回「running」。
 */
app.post('/api/router/iterlog/sync', async () => iterLog.sync());

/**
 * 删除一条迭代记录（误录整理用）。
 */
app.delete('/api/router/iterlog/:id', async (request, reply) => {
    // id 校验：非正整数直接 400，不让 NaN 进 SQL（mysql2 会抛绑定错误透出 500）
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
        reply.code(400).send({ error: 'id 必须是正整数' });
        return;
    }
    try {
        return await iterLog.remove(id);
    } catch (error) {
        reply.code(500).send({ error: String(error?.message || error) });
    }
});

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
 */
app.get('/api/router/requests', async (request) => ({
    requests: store.recentRequests(Number(request.query?.limit ?? 50))
}));

/**
 * 换号流水尾部（内存环形 + data/switches-YYYYMMDD.jsonl）。
 * 每条带决策快照：候选渠道排序键 + 淘汰原因 + 换号原因。
 */
app.get('/api/router/switches', async (request) => ({
    switches: switchLog.recentSwitches(Number(request.query?.limit ?? 50))
}));

// 对外 OpenAI 兼容接口（/v1/models、/v1/chat/completions，SSE 直通）
registerProxy({ app, config, registry, scheduler, channelState, store, switchLog, waitQueue, externalInflight });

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