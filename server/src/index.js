import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { ROOT_DIR, ensureDataDir, loadConfig, logLine } from './config.js';
import { createRegistry } from './registry.js';
import { createChannelState } from './channelState.js';
import { createScheduler } from './scheduler.js';
import { createStateStore } from './stateStore.js';
import { registerProxy } from './proxy.js';

/**
 * Agent2API Router 后端入口（阶段 2：调度 + 透传）。
 *
 * 对外：/v1/models、/v1/chat/completions（SSE 不缓冲直通）+ 管理台 API + 前端静态托管。
 * 取用顺序：渠道 → 账号 → 档位 → 模型；只写 a2a-acct-* 单号组，池组一律不碰。
 */

const config = loadConfig();
ensureDataDir();
const registry = createRegistry(config);
const channelState = createChannelState(config);
const scheduler = createScheduler({ config, channelState, registry });
const store = createStateStore(config);
registry.start();

// bodyLimit 放宽：长会话（几十万 token）的请求体可能好几 MB
const app = Fastify({ logger: false, bodyLimit: 64 * 1024 * 1024 });

// 前端构建产物：web/dist（不存在时接口照常可用，页面提示先构建）
const webDistDir = path.join(ROOT_DIR, '..', 'web', 'dist');
const hasWebDist = fs.existsSync(webDistDir);
if (hasWebDist) {
    await app.register(fastifyStatic, {
        root: webDistDir,
        prefix: '/'
    });
}

app.get('/healthz', async () => ({
    ok: true,
    service: 'agent2api-router',
    version: '0.2.0'
}));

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
        groupsAt: registry.state.groupsAt,
        groupsError: registry.state.groupsError
    },
    summary: registry.state.summary,
    models: registry.state.modelCatalog.counts,
    pools: registry.state.pools,
    groupPlan: registry.state.groupPlan,
    channels: registry.state.channels,
    recentChanges: registry.state.recentChanges
}));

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
 * 单号组对账计划（只读）：池组名单 + 目标组明细 + 待建 / 待改 / 多出。
 * 真写走 POST /api/router/groups/apply。
 */
app.get('/api/router/groups/plan', async () => registry.getGroupPlan());

/**
 * 单号组真写：把 dry-run 计划里的待建 / 待改组写到网关。
 * 建组 revision 是常量（revision(None)），不会因别的组变动 409；只碰 a2a-acct-*。
 */
app.post('/api/router/groups/apply', async () => registry.applyGroups());

/**
 * 运行时状态：各渠道活跃号、在飞、换号锁、冷却表 + 路由参数。
 */
app.get('/api/router/status', async () => ({
    channels: channelState.snapshot(),
    routing: config.routing,
    pools: registry.state.pools,
    publicModelsAt: registry.state.publicModelsAt
}));

/**
 * 请求流水尾部（内存环形 + data/requests-YYYYMMDD.jsonl）。
 */
app.get('/api/router/requests', async (request) => ({
    requests: store.recentRequests(Number(request.query?.limit ?? 50))
}));

// 对外 OpenAI 兼容接口（/v1/models、/v1/chat/completions，SSE 直通）
registerProxy({ app, config, registry, scheduler, channelState, store });

// 非接口路径回退到 index.html（前端单页），接口路径返回 404 JSON
app.setNotFoundHandler((request, reply) => {
    const url = request.raw.url ?? '';
    if (url.startsWith('/api/') || url.startsWith('/v1/')) {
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