import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { ROOT_DIR, ensureDataDir, loadConfig, logLine } from './config.js';
import { createRegistry } from './registry.js';

/**
 * Agent2API Router 后端入口（第一层）。
 *
 * 对外提供：只读的状态接口 + 前端静态托管。
 * 不做路由决策、不写网关数据（第二层起才有）。
 */

const config = loadConfig();
ensureDataDir();
const registry = createRegistry(config);
registry.start();

const app = Fastify({ logger: false });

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
    version: '0.1.0'
}));

/**
 * 页面主数据：一次返回网关状态、同步信息、汇总、渠道与账号。
 * 前端每 5 秒轮询此接口。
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
        intervalSec: config.sync.accountsIntervalSec
    },
    summary: registry.state.summary,
    models: registry.state.modelCatalog.counts,
    channels: registry.state.channels,
    recentChanges: registry.state.recentChanges
}));

app.get('/api/router/channels', async () => ({
    channels: registry.state.channels
}));

app.get('/api/router/accounts', async () => ({
    accounts: registry.state.accounts
}));

/**
 * 手动刷新：强制回网关重拉账号 / 模型 / 渠道目录。
 * 页面「刷新」按钮调用，随后页面再拉各自的数据接口即可看到最新值。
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

// 非接口路径回退到 index.html（前端单页），接口路径返回 404 JSON
app.setNotFoundHandler((request, reply) => {
    const url = request.raw.url ?? '';
    if (url.startsWith('/api/')) {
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