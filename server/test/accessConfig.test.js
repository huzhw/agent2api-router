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
        myproxy: { kind: 'myproxy-kind', enabled: true, params: { baseUrl: 'http://127.0.0.1:19000', token: 'secret' } }
    });
    assert.deepEqual(publicAccess.myproxy, { enabled: true, kind: 'myproxy-kind' });
    assert.equal(JSON.stringify(publicAccess).includes('secret'), false);
    assert.equal(JSON.stringify(publicAccess).includes('19000'), false);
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
        // 正常数组照旧发（空数组是调用方的显式意图，放行）
        await client.updateAccountLimiterGroups('acc-1', []);
        assert.equal(calls.length, 1);
        assert.equal(JSON.parse(calls[0].body).limiterGroups.length, 0);
    } finally {
        globalThis.fetch = originalFetch;
    }
});
