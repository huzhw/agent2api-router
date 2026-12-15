import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbuddy2apiAdapter } from '../src/access/workbuddy2api/index.js';

/**
 * Workbuddy2API 直连接入适配器测试：假 fetch + 假密钥文件，不打 hub 18791。
 *
 * 覆盖：真实账号快照（冷却 / 停用 / 零额度）、定址口 URL 口径（wb 裸 uid、
 * codearts / raccoon 带出口前缀）、模型启用名单、按号 × 模型的可用性判定。
 */

/**
 * 造一个 JSON 响应对象。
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

/** hub 的模型目录（/v1/models 的形状） */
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

/**
 * hub 的 /v1/pool-accounts：cn 三个号（正常 / 冷却 + 零积分 / 停用），
 * codearts 一个号（验证出口前缀）。
 */
const POOL_ACCOUNTS = {
    ok: true,
    realms: [
        {
            realm: 'cn',
            accounts: [
                {
                    uid: 'uid-a',
                    nickname: 'A号',
                    realm: 'cn',
                    usable: true,
                    disabled: false,
                    needsRelogin: false,
                    coolingSeconds: 0,
                    models: [],
                    credits: { remain: 100, total: 200, unit: 'credit' },
                    expiresAt: 1799467254
                },
                {
                    uid: 'uid-b',
                    nickname: 'B号',
                    realm: 'cn',
                    usable: true,
                    disabled: false,
                    needsRelogin: false,
                    coolingSeconds: 120,
                    models: ['deepseek-v4.1-flash'],
                    credits: { remain: 0, total: 100, unit: 'credit' },
                    expiresAt: 0
                },
                {
                    uid: 'uid-c',
                    nickname: 'C号',
                    realm: 'cn',
                    usable: false,
                    disabled: true,
                    needsRelogin: false,
                    coolingSeconds: 0,
                    models: [],
                    credits: { remain: 50, total: 100, unit: 'credit' },
                    expiresAt: 0
                }
            ]
        },
        {
            realm: 'codearts',
            accounts: [
                {
                    uid: 'uid-x',
                    nickname: 'X号',
                    realm: 'codearts',
                    usable: true,
                    disabled: false,
                    needsRelogin: false,
                    coolingSeconds: 0,
                    models: [],
                    credits: { remain: 9, total: 10, unit: 'credit' },
                    expiresAt: 0
                }
            ]
        }
    ]
};

/** hub 的余额快照（整出口合计，updated_at 是秒） */
const BALANCE = { balance: 1234.5, unit: 'credit', updated_at: Math.floor(Date.now() / 1000) };

/**
 * 建一个适配器：假 fetch 按地址分流（账号清单 / 目录 / 余额），假密钥文件返回固定 key。
 *
 * @param {object} [options]
 * @param {object} [options.params] 接入参数
 * @param {string} [options.accessId] 接入 id
 * @returns {{adapter: object, calls: string[]}}
 */
function makeAdapter({ params = {}, accessId = 'workbuddy2api' } = {}) {
    const calls = [];
    const config = {
        routing: {
            access: {
                [accessId]: {
                    kind: 'workbuddy2api',
                    enabled: true,
                    params: {
                        apiKeyFile: '/fake/hub-key',
                        channels: { wb: true, codearts: false, raccoon: false },
                        ...params
                    }
                }
            }
        }
    };
    const adapter = createWorkbuddy2apiAdapter({
        config,
        accessId,
        fetchImpl: async (url) => {
            const text = String(url);
            calls.push(text);
            if (text.endsWith('/v1/pool-accounts')) {
                return jsonResponse(200, POOL_ACCOUNTS);
            }
            if (text.endsWith('/v1/models')) {
                return jsonResponse(200, MODEL_LIST);
            }
            if (text.endsWith('/v1/balance-summary')) {
                return jsonResponse(200, BALANCE);
            }
            return jsonResponse(404, {});
        },
        readFileImpl: () => 'hub-key',
        env: {}
    });
    return { adapter, calls };
}

/** 等后台刷新跑完（适配器注册后立刻刷一次） */
async function settle() {
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
}

test('workbuddy2api：能力位声明（Router 按真实账号选路）', () => {
    const { adapter } = makeAdapter();
    assert.equal(adapter.id, 'workbuddy2api');
    assert.equal(adapter.kind, 'workbuddy2api');
    // 定址口让 Router 能指定单个号：单活跃号 / 换号锁 / 冷却都归 Router
    assert.deepEqual(adapter.capabilities, {
        singleAccount: true,
        catalog: true,
        balance: true,
        checkin: false,
        groups: false,
        usage: false
    });
});

test('workbuddy2api：真实账号翻成契约快照（冷却 / 停用 / 零额度都不可路由）', async () => {
    const { adapter } = makeAdapter();
    await settle();
    const snapshot = adapter.snapshot();
    // 账号清单 + 目录 + 余额各拉一次
    assert.deepEqual(snapshot.channels.map(channel => channel.id), ['wb']);
    assert.equal(snapshot.health.ok, true);
    assert.deepEqual(snapshot.accounts.map(account => account.id), ['uid-a', 'uid-b', 'uid-c']);

    const [a, b, c] = snapshot.accounts;
    // 正常号：可用，余额读数带快照时刻
    assert.equal(a.status, 'active');
    assert.equal(a.routable, true);
    assert.equal(a.balance.remaining, 100);
    assert.equal(a.balance.unit, 'credit');
    assert.equal(a.balance.source, 'snapshot');
    // 冷却中的号：不可路由（hub 口径的 coolingSeconds）
    assert.equal(b.status, 'limited');
    assert.equal(b.routable, false);
    assert.equal(b.coolingUntil > 0, true);
    // 停用的号：不可路由
    assert.equal(c.status, 'disabled');
    assert.equal(c.routable, false);
    assert.equal(c.enabled, false);

    // 池成员只放可路由的号；模型是目录里的启用项
    assert.deepEqual(snapshot.pools[0].members.map(member => member.accounts), [['uid-a'], ['uid-a']]);
    assert.deepEqual(snapshot.models.map(model => model.id), ['deepseek-v4.1-flash', 'glm-5.3-flash']);
    assert.equal(snapshot.models[0].pricing, null);
});

test('workbuddy2api：wb 定址用裸 uid，不拼 cn: 前缀（hub 只认 codearts / raccoon 前缀）', async () => {
    const { adapter } = makeAdapter();
    await settle();
    const target = adapter.resolveTarget({ channelId: 'wb', model: 'glm-5.3-flash', accountId: 'uid-a' });
    assert.equal(target.ok, true);
    assert.equal(target.baseUrl, 'http://127.0.0.1:18791/u/uid-a');
    assert.equal(target.apiKey, 'hub-key');
    assert.equal(target.outboundModel, 'glm-5.3-flash');
    assert.deepEqual(target.headers, { 'X-Realm': 'cn' });
    assert.equal(target.accessId, 'workbuddy2api');
    assert.equal(target.channelId, 'wb');
    // 完整 uid（UUID）会被 URL 编码，但不能再出现 cn: 前缀
    assert.ok(!target.baseUrl.includes('cn'));
});

test('workbuddy2api：codearts / raccoon 出口保留 <realm>:<uid> 前缀', async () => {
    const { adapter } = makeAdapter({
        params: { channels: { wb: false, codearts: true, raccoon: false } }
    });
    await settle();
    const snapshot = adapter.snapshot();
    assert.deepEqual(snapshot.channels.map(channel => channel.id), ['codearts']);
    const target = adapter.resolveTarget({ channelId: 'codearts', model: 'glm-5.3-flash', accountId: 'uid-x' });
    assert.equal(target.baseUrl, 'http://127.0.0.1:18791/u/codearts%3Auid-x');
    assert.deepEqual(target.headers, { 'X-Realm': 'codearts' });
});

test('workbuddy2api：参数校验——未知渠道 / 缺号 / 缺密钥都如实拒发', async () => {
    const { adapter } = makeAdapter();
    await settle();
    // 渠道 id 不在 CHANNEL_DEFS 里才拒（codearts / raccoon 停用时快照不出现、调度器不会选，
    // 但 resolveTarget 本身只认渠道定义）
    assert.equal(adapter.resolveTarget({ channelId: 'nope', model: 'x', accountId: 'uid-a' }).ok, false);
    assert.equal(adapter.resolveTarget({ channelId: 'wb', model: 'x' }).ok, false);
    assert.equal(adapter.isTargetReady('wb', 'x', 'uid-a'), true);
    assert.equal(adapter.isTargetReady('wb', 'x', 'uid-missing'), false);

    const noKey = makeAdapter({ params: { apiKeyFile: '' } }).adapter;
    await settle();
    const target = noKey.resolveTarget({ channelId: 'wb', model: 'glm-5.3-flash', accountId: 'uid-a' });
    assert.equal(target.ok, false);
    assert.match(target.reason, /密钥未配置/);
});

test('workbuddy2api：号 × 模型可用性按 hub 的账号模型清单判', async () => {
    const { adapter } = makeAdapter();
    await settle();
    // uid-a 清单为空 = 还没发现，放行试一次
    assert.equal(adapter.isAccountModelBlocked('wb', 'uid-a', 'glm-5.3-flash'), false);
    // uid-b 只报了 deepseek：glm 被挡
    assert.equal(adapter.isAccountModelBlocked('wb', 'uid-b', 'glm-5.3-flash'), true);
    assert.equal(adapter.isAccountModelBlocked('wb', 'uid-b', 'deepseek-v4.1-flash'), false);
    // 零额度 / 冷却号在 isAccountRoutable 里同样不可路由
    assert.equal(adapter.isAccountRoutable({ id: 'uid-a', channelId: 'wb', meta: { realm: 'cn' } }), true);
    assert.equal(adapter.isAccountRoutable({ id: 'uid-b', channelId: 'wb', meta: { realm: 'cn' } }), false);
});

test('workbuddy2api：params.models 是启用名单——名单外仍列目录但标停用', async () => {
    const { adapter } = makeAdapter({ params: { models: ['GLM-5.3-Flash'] } });
    await settle();
    const snapshot = adapter.snapshot();
    assert.deepEqual(snapshot.models.map(model => model.enabled), [false, true]);
    assert.deepEqual(snapshot.pools[0].members.map(member => member.model), ['glm-5.3-flash']);
    assert.equal(adapter.isModelEnabled('wb', 'glm-5.3-flash'), true);
    assert.equal(adapter.isModelEnabled('wb', 'deepseek-v4.1-flash'), false);
    // 今日用量口在面板会话侧，本接入读不到：如实 null，页面写「—」
    assert.equal(await adapter.usageToday(), null);
});
