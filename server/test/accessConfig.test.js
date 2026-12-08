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
