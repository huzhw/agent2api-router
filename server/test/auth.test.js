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

test('鉴权绕过修复：百分号编码的受保护路径不再漏判（Fastify 会解码后匹配路由）', () => {
    const check = createAuthChecker(enabled);
    // 攻击形态：/api/rou%74er/config 解码后 = /api/router/config，原前缀嗅探放行、路由命中 → 绕过
    assert.equal(check('PUT', '/api/rou%74er/config', {}), false, '编码后的管理写接口仍要 token');
    assert.equal(check('POST', '/api/router/groups/%61pply', {}), false);
    assert.equal(check('GET', '/v%31/models', {}), false, '编码后的 /v1 仍要 token');
    // 解码失败 / 控制字符：宁可多拦
    assert.equal(check('PUT', '/api/router/%zz', {}), false);
    assert.equal(check('PUT', '/api/router/%00x', {}), false);
    // 正常带 token 照常放行
    assert.equal(check('PUT', '/api/rou%74er/config', { authorization: 'Bearer secret-token' }), true);
    // 静态页与读接口不受影响
    assert.equal(check('GET', '/index.html', {}), true);
    assert.equal(check('GET', '/api/router/state', {}), true);
});

test('鉴权绕过修复：绝对形式 / 网络路径请求行按 pathname 判定', () => {
    const check = createAuthChecker(enabled);
    // Fastify 按 URL 里的路径部分匹配路由；原始串不以 /api/ 开头时前缀嗅探会漏判
    // （2026-12-07 实测绕过 Host 白名单与 Bearer 鉴权）
    assert.equal(check('POST', 'http://evil.example/api/router/groups/apply', {}), false);
    assert.equal(check('PUT', 'http://evil.example/api/router/config', {}), false);
    assert.equal(check('GET', 'http://evil.example/v1/models', {}), false);
    assert.equal(check('POST', '//evil.example/api/router/groups/apply', {}), false);
    assert.equal(check('POST', 'https://evil.example/v1/chat/completions', {}), false);
    // 带正确 token 照常放行
    assert.equal(check('POST', 'http://evil.example/api/router/groups/apply', { authorization: 'Bearer secret-token' }), true);
    // GET 管理读接口仍按设计免鉴权
    assert.equal(check('GET', 'http://evil.example/api/router/state', {}), true);
});

test('token 比较：错 token / 空 token / 非 Bearer 一律拒绝', () => {
    const check = createAuthChecker(enabled);
    assert.equal(check('POST', '/api/router/config', { authorization: 'Bearer wrong' }), false);
    assert.equal(check('POST', '/api/router/config', { authorization: '' }), false);
    assert.equal(check('POST', '/api/router/config', { authorization: 'secret-token' }), false);
});

/**
 * 多字节 header 回归（2026-12-08）：
 * 原来先比字符串长度（字符数）再 timingSafeEqual；「字符数与 token 相同、字节数不同」
 * 的 Authorization（如 'Bearer sécret-token'）会让 timingSafeEqual 抛 RangeError，
 * onRequest 钩子里退化成 500 而不是 401 —— 未授权请求也能打出一条 500 日志。
 * 现在按字节长度比较，必须稳定返回 false 且不抛。
 */
test('token 比较：字符数相同但字节数不同的 header 不抛错，按拒绝处理', () => {
    const check = createAuthChecker(enabled);
    // 'Bearer secret-token' 与 'Bearer sécret-token' 字符数相同（19），字节数 19 vs 20
    assert.doesNotThrow(() => check('POST', '/v1/chat/completions', { authorization: 'Bearer sécret-token' }));
    assert.equal(check('POST', '/v1/chat/completions', { authorization: 'Bearer sécret-token' }), false);
});
