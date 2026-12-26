import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAccess, publicAccessOf } from '../src/access.js';

/**
 * 接入配置归一与对外脱敏：任何 HTTP 接口都不能把密码文件路径或密钥带出去。
 */

test('归一：zcode2api 连接参数补默认值，apiKey 字段已被淘汰', () => {
    const access = normalizeAccess({
        zcode2api: {
            enabled: true,
            apiKey: 'should-be-dropped',
            accountFamilies: ['bigmodel', ' bigmodel ', ''],
            syncIntervalSec: -5
        }
    });
    assert.equal(access.zcode2api.enabled, true);
    assert.equal(access.zcode2api.manageAccounts, true);
    assert.deepEqual(access.zcode2api.accountFamilies, ['bigmodel']);
    assert.equal(access.zcode2api.syncIntervalSec, 30);
    assert.equal('apiKey' in access.zcode2api, false);
});

test('对外脱敏：密码文件路径只回「已配置」，不暴露路径与任何密钥', () => {
    const access = normalizeAccess({
        zcode2api: {
            enabled: true,
            adminPasswordFile: 'D:\\secret\\admin-password.txt',
            apiKey: 'plain-key'
        }
    });
    const publicAccess = publicAccessOf(access);
    assert.equal(publicAccess.zcode2api.adminPasswordConfigured, true);
    assert.equal('adminPasswordFile' in publicAccess.zcode2api, false);
    assert.equal('apiKey' in publicAccess.zcode2api, false);
    assert.equal(JSON.stringify(publicAccess).includes('admin-password'), false);
    assert.equal(JSON.stringify(publicAccess).includes('plain-key'), false);
});

test('对外脱敏：空密码路径回落默认文件，只回已配置标记', () => {
    const publicAccess = publicAccessOf({ zcode2api: { enabled: false, adminPasswordFile: '' } });
    // 空值按 ZCODE2API_DEFAULTS 回落默认路径，因此仍算「已配置」，但不暴露路径
    assert.equal(publicAccess.zcode2api.adminPasswordConfigured, true);
    assert.equal(publicAccess.zcode2api.enabled, false);
    assert.equal(JSON.stringify(publicAccess).includes('admin-password'), false);
});

test('归一：其它接入只认 kind / enabled / params，未知键不再被丢掉', () => {
    const access = normalizeAccess({
        myproxy: { kind: 'myproxy-kind', enabled: true, params: { baseUrl: 'http://127.0.0.1:19000', token: 'secret' } },
        'Bad Id': { enabled: true },
        notObject: 'x'
    });
    assert.equal(access.myproxy.kind, 'myproxy-kind');
    assert.equal(access.myproxy.enabled, true);
    assert.equal(access.myproxy.params.baseUrl, 'http://127.0.0.1:19000');
    assert.equal('Bad Id' in access, false, '接入 id 不合法直接丢');
    assert.equal('notObject' in access, false);
    // 没写 kind 就按接入 id 认
    assert.equal(normalizeAccess({ other: { enabled: false } }).other.kind, 'other');
});

test('对外脱敏：其它接入只回 enabled + kind，params 里的地址与密钥一律不出', () => {
    const publicAccess = publicAccessOf({
        myproxy: { kind: 'myproxy-kind', enabled: true, params: { baseUrl: 'http://127.0.0.1:19000', token: 'plain-token-value' } }
    });
    assert.deepEqual(publicAccess.myproxy, { enabled: true, kind: 'myproxy-kind' });
    assert.equal(JSON.stringify(publicAccess).includes('plain-token-value'), false);
    assert.equal(JSON.stringify(publicAccess).includes('19000'), false);
});

test('对外视图：已登记接入带上游说明与白名单参数，密钥只回配没配', () => {
    const publicAccess = publicAccessOf({
        workbuddy2api: {
            kind: 'workbuddy2api',
            enabled: true,
            params: {
                baseUrl: 'http://127.0.0.1:18791',
                apiKeyFile: 'D:\\secret\\hub.key',
                apiKeyEnv: 'HUB_KEY',
                channels: { wb: false, codearts: true },
                models: ['glm-5.3-flash'],
                unknownField: 'should-not-leak'
            }
        },
        deveco: {
            kind: 'deveco',
            enabled: true,
            params: {
                baseUrl: 'http://127.0.0.1:11000',
                apiKey: 'plain-bridge-key',
                balanceUrl: 'http://127.0.0.1:14096/stats/quota',
                contextTokens: 1000000
            }
        }
    });
    const hub = publicAccess.workbuddy2api;
    assert.equal(hub.upstream.name, 'WorkBuddy2API Hub');
    assert.equal(hub.upstream.detail.includes('三条渠道'), true);
    assert.equal(hub.params.find(row => row.key === 'baseUrl').value, 'http://127.0.0.1:18791');
    assert.deepEqual(hub.params.find(row => row.key === 'channels').value, { wb: false, codearts: true });
    assert.equal(hub.params.find(row => row.key === 'apiKeyFile').configured, true);
    assert.equal('value' in hub.params.find(row => row.key === 'apiKeyFile'), false);
    const hubText = JSON.stringify(hub);
    assert.equal(hubText.includes('hub.key'), false);
    assert.equal(hubText.includes('should-not-leak'), false);

    const dev = publicAccess.deveco;
    assert.equal(dev.upstream.detail.includes('DevEco'), true);
    assert.equal(dev.params.find(row => row.key === 'balanceUrl').value, 'http://127.0.0.1:14096/stats/quota');
    assert.equal(dev.params.find(row => row.key === 'contextTokens').value, 1000000);
    assert.equal(dev.params.find(row => row.key === 'apiKey').configured, true);
    assert.equal(JSON.stringify(dev).includes('plain-bridge-key'), false);
});

test('对外视图：zcode2api 保留旧顶层字段，同时给出上游与参数行', () => {
    const publicAccess = publicAccessOf({
        zcode2api: {
            enabled: true,
            baseUrl: 'http://127.0.0.1:18798',
            adminPasswordFile: 'D:\\secret\\admin-password.txt'
        }
    });
    const z2a = publicAccess.zcode2api;
    assert.equal(z2a.enabled, true);
    assert.equal(z2a.baseUrl, 'http://127.0.0.1:18798');
    assert.equal(z2a.adminPasswordConfigured, true);
    assert.equal(z2a.upstream.name, 'Zcode2API');
    assert.equal(z2a.params.find(row => row.key === 'baseUrl').value, 'http://127.0.0.1:18798');
    assert.equal(z2a.params.find(row => row.key === 'adminPasswordFile').configured, true);
    assert.equal(JSON.stringify(z2a).includes('admin-password'), false);
});

test('网关客户端：limiterGroups 不是数组时拒绝写入，绝不回落成空组', async () => {
    // 写空 limiterGroups 会把网关缺省余额规则永久关掉（记录里物化空组，之后余额 0 的号照常派单）。
    // 原来非数组会回落成 []，调用方传错类型就等于在网关侧造成不可逆损坏；现在直接抛错不发送。
    const { createGatewayClient } = await import('../src/gatewayClient.js');
    const calls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), body: init?.body });
        return {
            ok: true,
            status: 200,
            async text() {
                return JSON.stringify({ success: true, data: {} });
            },
            async json() {
                return { success: true, data: {} };
            }
        };
    };
    try {
        const client = createGatewayClient({ gateway: { baseUrl: 'http://127.0.0.1:18795' }, sync: { requestTimeoutMs: 1000 } });
        await assert.rejects(() => client.updateAccountLimiterGroups('acc-1', null), /必须是数组/);
        await assert.rejects(() => client.updateAccountLimiterGroups('acc-1', { groups: [] }), /必须是数组/);
        assert.equal(calls.length, 0, '类型不对时一个请求都不该发出去');
        // 空数组也拒发（写空组会物化 lowBalance:off 永久关掉网关缺省余额规则，见 01-06）
        await assert.rejects(() => client.updateAccountLimiterGroups('acc-1', []), /必须是数组/);
        assert.equal(calls.length, 0, '空数组一个请求都不该发出去');
        // 非空数组照旧发
        await client.updateAccountLimiterGroups('acc-1', [{ action: 'skip', conditions: [] }]);
        assert.equal(calls.length, 1);
        assert.equal(JSON.parse(calls[0].body).limiterGroups.length, 1);
    } finally {
        globalThis.fetch = originalFetch;
    }
});
