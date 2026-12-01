import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuthChecker } from '../src/config.js';

/**
 * 对外鉴权判定（2026-12-01）：
 * 默认关（不启用 = 全放行，现有客户端零改动）；
 * 启用后 /v1/* 与 /api/router/* 写接口要 Bearer token，
 * /healthz、静态页面、/api/router/* 的 GET 读接口照常放行（管理台本机访问不受影响）。
 */

/** 启用的配置 */
const enabled = { auth: { enabled: true, token: 'secret-token' } };
/** 关闭的配置 */
const disabled = { auth: { enabled: false, token: '' } };

test('鉴权关闭：一律放行，现有客户端不受影响', () => {
    const check = createAuthChecker(disabled);
    assert.equal(check('POST', '/v1/chat/completions', {}), true);
    assert.equal(check('POST', '/api/router/config', {}), true);
});

test('鉴权开启但 token 为空：视为未启用（配置笔误不锁死本机）', () => {
    const check = createAuthChecker({ auth: { enabled: true, token: '' } });
    assert.equal(check('POST', '/v1/chat/completions', {}), true);
});

test('鉴权开启：/v1/* 必须带正确的 Bearer token', () => {
    const check = createAuthChecker(enabled);
    assert.equal(check('POST', '/v1/chat/completions', {}), false, '没带 token 要拒');
    assert.equal(check('POST', '/v1/chat/completions', { authorization: 'Bearer wrong' }), false, 'token 错要拒');
    assert.equal(check('POST', '/v1/chat/completions', { authorization: 'Bearer secret-token' }), true);
    // /v1/models 是 GET，但也属于对外接口，同样要 token
    assert.equal(check('GET', '/v1/models', {}), false);
    assert.equal(check('GET', '/v1/models', { authorization: 'Bearer secret-token' }), true);
});

test('鉴权开启：管理写接口要 token，GET 读接口放行', () => {
    const check = createAuthChecker(enabled);
    assert.equal(check('POST', '/api/router/groups/apply', {}), false);
    assert.equal(check('PUT', '/api/router/config', {}), false);
    assert.equal(check('POST', '/api/router/groups/apply', { authorization: 'Bearer secret-token' }), true);
    // 读接口与健康检查放行：管理台浏览器照常用
    assert.equal(check('GET', '/api/router/state', {}), true);
    assert.equal(check('GET', '/healthz', {}), true);
    assert.equal(check('GET', '/index.html', {}), true);
});
