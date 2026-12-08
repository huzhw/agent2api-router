import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbuddyAdapter } from '../src/access/workbuddy/index.js';
import { resolveProviderAliases, explicitAliasOf, EXPLICIT_PROVIDER_ALIASES } from '../src/channelHistory.js';
import { buildChannelOrderRows } from '../src/channelRank.js';

/**
 * WorkBuddy 接入适配器测试：全部用假 fetch + 假密钥文件，不打面板 18787、不打 hub 18791。
 * 覆盖快照映射（模型目录 → 契约）、出站目标、能力位声明、密钥来源与显式历史别名归并。
 */

/**
 * 造一个 fetch 响应对象。
 *
 * @param {number} status HTTP 状态码
 * @param {object} body 响应体
 * @returns {object} 响应
 */
function jsonResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return body;
        }
    };
}

/** 面板透传的模型目录（hub /v1/models 的形状） */
const MODEL_LIST = {
    data: [
        {
            id: 'deepseek-v4.1-flash',
            name: 'DeepSeek V4.1 Flash',
            context_length: 1000000,
            max_output_tokens: 128000,
            supports_images: false,
            supports_reasoning: true,
            reasoning_efforts: ['low', 'high']
        },
        {
            id: 'glm-5.3-flash',
            name: 'GLM 5.3 Flash',
            context_length: 1000000,
            max_output_tokens: 131072,
            supports_images: true,
            supports_reasoning: false
        }
    ]
};

/** 面板余额口：池整体积分（updated_at 是秒） */
const USAGE_OK = {
    remaining: 16212.53,
    balance: 16212.53,
    unit: 'credit',
    realm: 'cn',
    updated_at: Math.floor(Date.now() / 1000)
};

/** 面板逐号 × 模型 24h 额度窗口（uid-a 两个窗口、其中一条冷却；uid-b 一个窗口） */
const POOL_QUOTA = {
    ok: true,
    rows: [
        { uid: 'uid-a', nickname: 'A号', realm: 'cn', model: 'deepseek-v4.1-flash', used: 100, budget: 200, remaining: 100, usedPct: 50, windowStartMs: 1, resetAtMs: 1796789534000, cooling: false, estimated: false },
        { uid: 'uid-a', nickname: 'A号', realm: 'cn', model: 'glm-5.3-flash', used: 10, budget: 20, remaining: 0, usedPct: 50, windowStartMs: 1, resetAtMs: 1796789534000, cooling: true, estimated: true },
        { uid: 'uid-b', nickname: 'B号', realm: 'intl', model: 'deepseek-v4.1-flash', used: 5, budget: 50, remaining: 45, usedPct: 10, windowStartMs: 1, resetAtMs: 0, cooling: false, estimated: false }
    ]
};

/** 面板逐号积分：只有 platform=workbuddy 的行该进适配器 */
const POOL_CREDITS = {
    ok: true,
    credits: [
        { platform: 'qoder', account: 'x', total: 1, source: 'hub' },
        { platform: 'workbuddy', account: 'fu1', total: 3438, source: 'hub' },
        { platform: 'workbuddy', account: '', total: null, source: 'hub' }
    ]
};

/**
 * 建一个适配器：假 fetch 按地址分流（目录 / 余额 / 逐号窗口 / 逐号积分），假密钥文件返回固定 key。
 *
 * @param {object} [options]
 * @param {object} [options.params] 接入参数
 * @param {boolean} [options.enabled] 是否启用
 * @param {Function} [options.fetchImpl] 自定义 fetch
 * @returns {{adapter: object, calls: string[], keys: string[]}}
 */
function makeAdapter({ params = { apiKeyFile: '/fake/panel-key' }, enabled = true, fetchImpl = null } = {}) {
    const calls = [];
    const keys = [];
    const config = {
        routing: {
            access: {
                workbuddy: { kind: 'workbuddy', enabled, params }
            }
        }
    };
    const adapter = createWorkbuddyAdapter({
        config,
        accessId: 'workbuddy',
        fetchImpl: fetchImpl ?? (async (url, init) => {
            const text = String(url);
            calls.push(text);
            keys.push(String(init?.headers?.authorization ?? ''));
            if (text.endsWith('/v1/models')) {
                return jsonResponse(200, MODEL_LIST);
            }
            if (text.endsWith('/v1/usage')) {
                return jsonResponse(200, USAGE_OK);
            }
            if (text.includes('/api/wb-proxy/quota')) {
                return jsonResponse(200, POOL_QUOTA);
            }
            if (text.includes('/api/checkin/credits')) {
                return jsonResponse(200, POOL_CREDITS);
            }
            return jsonResponse(404, {});
        }),
        readFileImpl: () => 'panel-gateway-key',
        env: {}
    });
    return { adapter, calls, keys };
}

/** 等后台刷新跑完（适配器注册后立刻刷一次，snapshot 首次调用会返回空快照） */
async function settle() {
    await new Promise(resolve => setTimeout(resolve, 0));
}

test('workbuddy：能力位声明与接入开关', () => {
    const { adapter } = makeAdapter();
    assert.equal(adapter.id, 'workbuddy');
    assert.equal(adapter.kind, 'workbuddy');
    assert.equal(adapter.enabled(), true);
    // 面板自己选号：不能按账号定向；签到 / 单号组 / 独立用量都没有；余额是池整体积分
    assert.deepEqual(adapter.capabilities, {
        singleAccount: false,
        catalog: true,
        balance: true,
        checkin: false,
        groups: false,
        usage: false
    });
    const off = makeAdapter({ enabled: false }).adapter;
    assert.equal(off.enabled(), false);
});

test('workbuddy：模型目录翻成契约快照（渠道一条、伪账号一个、池一个）', async () => {
    const { adapter, calls } = makeAdapter();
    await settle();
    const snapshot = adapter.snapshot();
    // 目录 + 池整体积分 + 逐号窗口 + 逐号积分，四个口各拉一次
    assert.equal(calls.length, 4);
    // 默认走面板给 Router 开的不兜底入口
    assert.equal(calls[0], 'http://127.0.0.1:18787/wbhub-router/v1/models');
    assert.equal(calls[1], 'http://127.0.0.1:18787/wbhub/v1/usage');
    assert.equal(snapshot.health.ok, true);
    assert.deepEqual(snapshot.channels.map(channel => channel.id), ['wbhub']);
    assert.equal(snapshot.accounts.length, 1);
    const account = snapshot.accounts[0];
    assert.equal(account.id, 'wbhub-pool');
    assert.equal(account.channelId, 'wbhub');
    assert.equal(account.status, 'active');
    assert.equal(account.routable, true);
    // 池整体积分：读到了就是数值 + 单位 + 快照时刻（source=snapshot 给零额度硬闸判新鲜度用）
    assert.equal(account.balance.remaining, 16212.53);
    assert.equal(account.balance.unit, 'credit');
    assert.equal(account.balance.source, 'snapshot');
    assert.ok(account.balance.at > 0);
    // 逐号读数只作展示：按 uid 聚合窗口，只收 workbuddy 的积分行
    assert.equal(account.meta.poolAccounts.length, 2);
    assert.deepEqual(account.meta.poolAccounts[0].windows.map(window => window.model), ['deepseek-v4.1-flash', 'glm-5.3-flash']);
    assert.equal(account.meta.poolAccounts[0].windows[1].cooling, true);
    assert.equal(account.meta.poolAccounts[0].windows[1].estimated, true);
    assert.equal(account.meta.poolAccounts[1].windows[0].resetAtMs, 0);
    assert.deepEqual(account.meta.poolCredits.map(row => row.account), ['fu1', '']);
    assert.equal(account.meta.poolCredits[0].total, 3438);
    assert.equal(account.meta.poolCredits[1].total, null);
    assert.equal(snapshot.models.length, 2);
    const flash = snapshot.models.find(model => model.id === 'deepseek-v4.1-flash');
    assert.equal(flash.capabilities.maxInputTokens, 1000000);
    assert.equal(flash.capabilities.maxOutputTokens, 128000);
    assert.equal(flash.capabilities.supportsImages, false);
    assert.equal(flash.capabilities.supportsReasoning, true);
    // 目录没声明工具位，适配器按实测口径声明支持（否则带工具请求整条渠道被门槛挡掉）
    assert.equal(flash.capabilities.supportsToolCall, true);
    assert.deepEqual(flash.reasoningLevels, ['low', 'high']);
    // 面板不透传计价：null = 未定价
    assert.equal(flash.pricing, null);
    const pool = snapshot.pools[0];
    assert.equal(pool.id, 'wbhub-pool');
    assert.equal(pool.members.length, 2);
    assert.deepEqual(pool.members[0].accounts, ['wbhub-pool']);
    // 1M 上下文 + 128K 输出：满足 t1~t4（t5 要 20 万输出）
    assert.deepEqual(pool.members.map(member => member.maxTier), [4, 4]);
});

test('workbuddy：出站目标带面板网关密钥，不带标记头', async () => {
    const { adapter, keys } = makeAdapter();
    await settle();
    const target = adapter.resolveTarget({ channelId: 'wbhub', model: 'glm-5.3-flash', accountId: 'wbhub-pool' });
    assert.equal(target.ok, true);
    assert.equal(target.baseUrl, 'http://127.0.0.1:18787/wbhub-router');
    assert.equal(target.apiKey, 'panel-gateway-key');
    assert.equal(target.outboundModel, 'glm-5.3-flash');
    assert.equal(target.accessId, 'workbuddy');
    assert.equal(target.channelId, 'wbhub');
    // 回环保护靠面板的独立入口，不靠请求头
    assert.equal(target.headers, undefined);
    assert.equal(keys[0], 'Bearer panel-gateway-key');
    // 余额口与聊天口同一把网关密钥；逐号两个口是面板本机无鉴权接口，不带密钥
    assert.equal(keys[1], 'Bearer panel-gateway-key');
    assert.equal(keys[2], '');
    assert.equal(keys[3], '');
    assert.equal(adapter.isTargetReady('wbhub'), true);
    assert.equal(adapter.isAccountRoutable({ routable: true }), true);
    assert.equal(adapter.isAccountRoutable({ routable: false }), false);
    assert.equal(adapter.isModelEnabled('wbhub', 'glm-5.3-flash'), true);
    assert.equal(adapter.entryPricing('wbhub', 'glm-5.3-flash'), null);
    // 业务码由规则表按 access 认，适配器不另立一套
    assert.equal(adapter.classifyError({ status: 503, bodyText: 'panel_inflight_limit' }), null);
});

test('workbuddy：未知渠道 / 缺模型 / 缺密钥都如实拒发', async () => {
    const { adapter } = makeAdapter();
    await settle();
    assert.equal(adapter.resolveTarget({ channelId: 'raccoon', model: 'x' }).ok, false);
    assert.equal(adapter.resolveTarget({ channelId: 'wbhub' }).ok, false);
    assert.equal(adapter.isTargetReady('raccoon'), false);

    const noKey = makeAdapter({ params: { apiKeyFile: '' } }).adapter;
    await settle();
    const target = noKey.resolveTarget({ channelId: 'wbhub', model: 'glm-5.3-flash' });
    assert.equal(target.ok, false);
    assert.match(target.reason, /密钥未配置/);
    assert.equal(noKey.isTargetReady('wbhub'), false);
});

test('workbuddy：baseUrl 与密钥来源可配（apiKeyFile / apiKeyEnv）', async () => {
    const byFile = makeAdapter({ params: { baseUrl: 'http://127.0.0.1:19999/wbhub-router', apiKeyFile: '/fake/panel-key' } });
    await settle();
    assert.equal(byFile.calls[0], 'http://127.0.0.1:19999/wbhub-router/v1/models');
    assert.equal(byFile.adapter.resolveTarget({ model: 'x' }).baseUrl, 'http://127.0.0.1:19999/wbhub-router');

    const env = {};
    env.WB_PANEL_KEY = 'env-key';
    const adapter = createWorkbuddyAdapter({
        config: { routing: { access: { workbuddy: { kind: 'workbuddy', enabled: true, params: { apiKeyEnv: 'WB_PANEL_KEY' } } } } },
        accessId: 'workbuddy',
        fetchImpl: async () => jsonResponse(200, MODEL_LIST),
        readFileImpl: () => {
            throw new Error('不该读文件');
        },
        env
    });
    await settle();
    assert.equal(adapter.resolveTarget({ model: 'glm-5.3-flash' }).apiKey, 'env-key');
});

test('workbuddy：目录读失败时健康如实写失败，模型清单沿用上一份', async () => {
    let fail = false;
    const { adapter } = makeAdapter({
        fetchImpl: async () => {
            if (fail) {
                return jsonResponse(503, {});
            }
            return jsonResponse(200, MODEL_LIST);
        }
    });
    await settle();
    assert.equal(adapter.snapshot().models.length, 2);
    fail = true;
    // 强制刷一次（TTL 60 秒内不会自己刷）
    await adapter.snapshot(true);
    await settle();
    const stale = adapter.snapshot();
    assert.equal(stale.health.ok, false);
    assert.match(stale.health.detail, /503/);
    assert.equal(stale.models.length, 2, '读失败沿用上一份清单，渠道不因一次抖动消失');
});

test('workbuddy：params.models 是启用名单——名单外仍列在目录里但标停用', async () => {
    const { adapter } = makeAdapter({ params: { apiKeyFile: '/fake/panel-key', models: ['GLM-5.3-Flash'] } });
    await settle();
    const snapshot = adapter.snapshot();
    // 目录总数不变（与旧网关口径一致：总数 56、只启用少数）；名单大小写不敏感
    assert.deepEqual(snapshot.models.map(model => model.id), ['deepseek-v4.1-flash', 'glm-5.3-flash']);
    assert.deepEqual(snapshot.models.map(model => model.enabled), [false, true]);
    // 池成员只放启用的：停用的不进池（不会被派，也不占排名 / 候选面），但仍列在目录里
    assert.deepEqual(snapshot.pools[0].members.map(member => member.model), ['glm-5.3-flash']);
    assert.deepEqual(snapshot.accounts[0].capabilities, ['glm-5.3-flash']);
    assert.equal(adapter.isModelEnabled('wbhub', 'glm-5.3-flash'), true);
    assert.equal(adapter.isModelEnabled('wbhub', 'deepseek-v4.1-flash'), false);
    assert.equal(adapter.isModelEnabled('wbhub', 'GLM-5.3-FLASH'), true);
    assert.equal(adapter.isModelEnabled('raccoon', 'glm-5.3-flash'), false);
});

test('workbuddy：没配 params.models 就是全启用（池成员 = 目录全量）', async () => {
    const { adapter } = makeAdapter();
    await settle();
    const snapshot = adapter.snapshot();
    assert.deepEqual(snapshot.models.map(model => model.enabled), [true, true]);
    assert.deepEqual(snapshot.pools[0].members.map(member => member.model), ['deepseek-v4.1-flash', 'glm-5.3-flash']);
    assert.equal(adapter.isModelEnabled('wbhub', 'deepseek-v4.1-flash'), true);
});

test('历史别名：旧自定义提供商渠道归到新接入的池入口渠道', () => {
    assert.equal(EXPLICIT_PROVIDER_ALIASES.get('custom-4d3e7712d39c'), 'workbuddy::wbhub');
    assert.equal(explicitAliasOf('custom-4d3e7712d39c'), 'workbuddy::wbhub');
    assert.equal(explicitAliasOf('raccoon'), 'raccoon');
    assert.equal(explicitAliasOf(''), '');

    // 目标存活 → 归并
    const merged = resolveProviderAliases(['workbuddy::wbhub', 'raccoon'], ['custom-4d3e7712d39c', 'raccoon']);
    assert.equal(merged.get('custom-4d3e7712d39c'), 'workbuddy::wbhub');
    assert.equal(merged.has('raccoon'), false, '还活着的渠道不归并');

    // 目标不存活（新接入没启用 / 没配）→ 不归并，保留历史行
    const kept = resolveProviderAliases(['raccoon'], ['custom-4d3e7712d39c']);
    assert.equal(kept.has('custom-4d3e7712d39c'), false);
});

test('渠道排序表：旧渠道的历史累计并进新渠道行，不留幽灵行', () => {
    const rows = buildChannelOrderRows(
        [
            { provider: 'custom-4d3e7712d39c', requests: 100, tokens: 200 },
            { provider: 'workbuddy::wbhub', requests: 5, tokens: 10 },
            { provider: 'raccoon', requests: 50, tokens: 60 }
        ],
        null,
        explicitAliasOf
    );
    const wb = rows.find(row => row.provider === 'workbuddy::wbhub');
    assert.equal(wb.requests, 105);
    assert.equal(wb.tokens, 210);
    assert.equal(rows.some(row => row.provider === 'custom-4d3e7712d39c'), false, '旧渠道 id 不应再出现在排序表');
    // 顺位按累计调用从多到少
    assert.equal(rows[0].provider, 'workbuddy::wbhub');
});

test('workbuddy：余额读不到（面板回 502）时 balance 为 null 且仍可路由', async () => {
    const { adapter } = makeAdapter({
        fetchImpl: async (url) => {
            const text = String(url);
            if (text.endsWith('/v1/models')) {
                return jsonResponse(200, MODEL_LIST);
            }
            if (text.endsWith('/v1/usage')) {
                return jsonResponse(502, { error: { message: 'hub 积分快照还没就绪' } });
            }
            return jsonResponse(200, { ok: true, rows: [], credits: [] });
        }
    });
    await settle();
    const account = adapter.snapshot().accounts[0];
    // 读不到就是「未查询」：绝不拿 0 冒充，也不因此把渠道挡掉
    assert.equal(account.balance, null);
    assert.equal(account.routable, true);
});

test('workbuddy：整体积分归零且读数新鲜 → 伪账号不参与选路', async () => {
    const { adapter } = makeAdapter({
        fetchImpl: async (url) => {
            const text = String(url);
            if (text.endsWith('/v1/models')) {
                return jsonResponse(200, MODEL_LIST);
            }
            if (text.endsWith('/v1/usage')) {
                return jsonResponse(200, {
                    remaining: 0,
                    balance: 0,
                    unit: 'credit',
                    updated_at: Math.floor(Date.now() / 1000)
                });
            }
            return jsonResponse(200, { ok: true, rows: [], credits: [] });
        }
    });
    await settle();
    const account = adapter.snapshot().accounts[0];
    assert.equal(account.balance.remaining, 0);
    assert.equal(account.routable, false);
    assert.equal(adapter.isAccountRoutable(account), false);
});

test('workbuddy：积分读数过期时放行（不拿旧 0 长期挡渠道）', async () => {
    const { adapter } = makeAdapter({
        fetchImpl: async (url) => {
            const text = String(url);
            if (text.endsWith('/v1/models')) {
                return jsonResponse(200, MODEL_LIST);
            }
            if (text.endsWith('/v1/usage')) {
                return jsonResponse(200, {
                    remaining: 0,
                    balance: 0,
                    unit: 'credit',
                    // 一小时前的读数：超过 10 分钟新鲜度窗口
                    updated_at: Math.floor((Date.now() - 3600 * 1000) / 1000)
                });
            }
            return jsonResponse(200, { ok: true, rows: [], credits: [] });
        }
    });
    await settle();
    const account = adapter.snapshot().accounts[0];
    assert.equal(account.balance.remaining, 0);
    assert.equal(account.routable, true, '读数过期放行，真没额度由上游 429 冷却兜底');
});

test('workbuddy：今日用量读面板的用量概览（读不到回 null，不拿 0 冒充）', async () => {
    const { adapter } = makeAdapter({
        fetchImpl: async (url) => {
            const text = String(url);
            if (text.includes('/api/uni/hub-stats')) {
                return jsonResponse(200, { ok: true, totals: { requests: 3420, errors: 3, totalTokens: 1328042838 } });
            }
            if (text.endsWith('/v1/models')) {
                return jsonResponse(200, MODEL_LIST);
            }
            return jsonResponse(200, { ok: true, rows: [], credits: [] });
        }
    });
    await settle();
    // 成功数 = 请求数 - 错误数；总览的「今日调用 / 成功率 / token」就用这份
    assert.deepEqual(await adapter.usageToday(), { requests: 3420, ok: 3417, fail: 3, totalTokens: 1328042838 });

    const broken = makeAdapter({
        fetchImpl: async (url) => {
            const text = String(url);
            if (text.includes('/api/uni/hub-stats')) {
                return jsonResponse(500, {});
            }
            if (text.endsWith('/v1/models')) {
                return jsonResponse(200, MODEL_LIST);
            }
            return jsonResponse(200, { ok: true, rows: [], credits: [] });
        }
    }).adapter;
    await settle();
    assert.equal(await broken.usageToday(), null);
});

test('workbuddy：后台刷新抛出意料外异常时自己兜住，不变成 unhandledRejection', async () => {
    // refresh 是 `void refresh()` 发起的，没人接它的 Promise。原来没有 catch：
    // buildSnapshot 之类抛出意料外异常（如 tiers 配置形状不对）会变成 unhandledRejection，
    // Node 默认直接终止进程 —— 一条渠道的目录解析问题会拖垮整个 Router。
    const logs = [];
    const unhandled = [];
    const onUnhandled = (error) => {
        unhandled.push(error);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
        const config = {
            routing: {
                access: { workbuddy: { kind: 'workbuddy', enabled: true, params: { apiKeyFile: '/fake/panel-key' } } }
            }
        };
        // 让 buildSnapshot 里的规格档位读取抛两次（try 里一次 + 它自己的 catch 里一次）：
        // 第二次没人接，正好落到 refresh 的最外层 catch。之后恢复正常，快照仍能出。
        let tiersReads = 0;
        Object.defineProperty(config.routing, 'tiers', {
            get() {
                tiersReads += 1;
                if (tiersReads <= 2) {
                    throw new Error('规格档位配置读取失败');
                }
                return undefined;
            }
        });
        const adapter = createWorkbuddyAdapter({
            config,
            accessId: 'workbuddy',
            fetchImpl: async (url) => {
                if (String(url).endsWith('/v1/models')) {
                    return jsonResponse(200, MODEL_LIST);
                }
                return jsonResponse(200, { ok: true, rows: [], credits: [] });
            },
            readFileImpl: () => 'panel-gateway-key',
            logLine: (scope, message) => logs.push(`${scope}:${message}`),
            env: {}
        });
        // 注册后立刻刷一次，等它落地
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(unhandled.length, 0, '后台刷新异常不能被抛成 unhandledRejection');
        assert.ok(logs.some(line => line.includes('后台刷新异常')), '异常要记一条日志');
        assert.equal(adapter.snapshot().accounts.length, 1, '快照仍可返回（伪账号照旧）');
    } finally {
        process.off('unhandledRejection', onUnhandled);
    }
});

test('workbuddy：密钥文件读失败只记一次日志，读成功（哪怕是空文件）后能重新记', async () => {
    // isTargetReady / resolveTarget 在选路热路径上反复读密钥文件；文件没配好时
    // 原来每个请求都写一条日志。同一失败只记一次，但读成功后要清标记。
    const logs = [];
    let mode = 'fail';
    const adapter = createWorkbuddyAdapter({
        config: { routing: { access: { workbuddy: { kind: 'workbuddy', enabled: true, params: { apiKeyFile: '/fake/panel-key' } } } } },
        accessId: 'workbuddy',
        fetchImpl: async () => jsonResponse(200, MODEL_LIST),
        readFileImpl: () => {
            if (mode === 'fail') {
                throw new Error('ENOENT: no such file');
            }
            // 文件存在但内容是空：读成功、key 仍为空，下一次还会继续读文件
            return '';
        },
        logLine: (scope, message) => logs.push(`${scope}:${message}`),
        env: {}
    });
    adapter.isTargetReady('wbhub');
    adapter.isTargetReady('wbhub');
    adapter.isTargetReady('wbhub');
    assert.equal(logs.filter(line => line.includes('读取密钥文件失败')).length, 1, '同一失败只记一次');
    // 文件修好（空内容也算读成功）：清掉去重标记
    mode = 'ok';
    assert.equal(adapter.isTargetReady('wbhub'), false, '空 key 仍不算就绪');
    // 再坏一次：要能重新记日志
    mode = 'fail';
    adapter.isTargetReady('wbhub');
    assert.equal(logs.filter(line => line.includes('读取密钥文件失败')).length, 2, '读成功后再次失败要重新记');
});
