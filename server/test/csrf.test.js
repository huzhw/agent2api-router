import test from 'node:test';
import assert from 'node:assert/strict';
import { csrfAllowed, buildCsrfHosts, DEFAULTS, hostAllowed, isApiPath, decodedPathname } from '../src/config.js';

/**
 * 本机 CSRF 判定（2026-12-01）：
 * 拦的是「恶意网页隔着浏览器打本机写接口」——浏览器跨站写请求必带 Origin，
 * 哪怕 text/plain 的 simple POST 不触发预检。
 * 不带 Origin 的非浏览器客户端（curl / SDK / CLI）与读请求放行。
 * 外加 Host 白名单：防 DNS rebinding（Origin 与 Host 一样但主机名不是本机）。
 */

test('读请求与预检一律放行', () => {
    assert.equal(csrfAllowed('GET', 'http://evil.example', '127.0.0.1:18796'), true);
    assert.equal(csrfAllowed('HEAD', 'http://evil.example', '127.0.0.1:18796'), true);
    assert.equal(csrfAllowed('OPTIONS', 'http://evil.example', '127.0.0.1:18796'), true);
});

test('写请求不带 Origin：非浏览器客户端放行', () => {
    assert.equal(csrfAllowed('POST', undefined, '127.0.0.1:18796'), true);
    assert.equal(csrfAllowed('POST', '', '127.0.0.1:18796'), true);
    assert.equal(csrfAllowed('PUT', null, '127.0.0.1:18796'), true);
    assert.equal(csrfAllowed('DELETE', undefined, '127.0.0.1:18796'), true);
});

test('Origin: null（file:// 页面 / 沙箱 iframe）一律拒', () => {
    assert.equal(csrfAllowed('POST', 'null', '127.0.0.1:18796'), false);
});

test('写请求带 Origin：同源放行，跨源拒绝', () => {
    // 本机管理台同源
    assert.equal(csrfAllowed('POST', 'http://127.0.0.1:18796', '127.0.0.1:18796'), true);
    // vite dev 代理：浏览器 Origin 是 5180，但代理转发会重写 Host 为 18796，Origin 保持 5180
    // —— vite proxy 默认 changeOrigin=false，转发时 Host 原样带 5180，两边一致 → 放行
    assert.equal(csrfAllowed('POST', 'http://127.0.0.1:5180', '127.0.0.1:5180'), true);
    // 恶意网页跨站打本机
    assert.equal(csrfAllowed('POST', 'http://evil.example', '127.0.0.1:18796'), false);
    // 同 IP 不同端口也算跨源（浏览器语义）
    assert.equal(csrfAllowed('POST', 'http://127.0.0.1:9999', '127.0.0.1:18796'), false);
});

test('写请求 Origin 非法或 Host 缺失：宁可拒', () => {
    assert.equal(csrfAllowed('POST', 'not-a-url', '127.0.0.1:18796'), false);
    assert.equal(csrfAllowed('POST', 'http://127.0.0.1:18796', undefined), false);
});

test('大小写不敏感（浏览器会原样带大小写）', () => {
    assert.equal(csrfAllowed('post', 'HTTP://127.0.0.1:18796', '127.0.0.1:18796'), true);
    assert.equal(csrfAllowed('POST', 'HTTP://EVIL.EXAMPLE', '127.0.0.1:18796'), false);
});

test('DNS rebinding：Origin 与 Host 一样但主机名不在白名单，照样拒', () => {
    // 攻击域名解析到 127.0.0.1，浏览器页面 http://evil.example:18796 发的请求
    // Origin 与 Host 完全一致 —— 只比两者相等会被放行，白名单把它拦掉
    assert.equal(csrfAllowed('POST', 'http://evil.example:18796', 'evil.example:18796'), false);
    assert.equal(csrfAllowed('POST', 'http://evil.example:18796', 'evil.example:18796', DEFAULTS.auth.hosts), false);
    // 本机三种写法照常放行（带端口与不带端口都认）
    assert.equal(csrfAllowed('POST', 'http://127.0.0.1:18796', '127.0.0.1:18796', DEFAULTS.auth.hosts), true);
    assert.equal(csrfAllowed('POST', 'http://localhost:18796', 'localhost:18796', DEFAULTS.auth.hosts), true);
    assert.equal(csrfAllowed('POST', 'http://[::1]:18796', '[::1]:18796', DEFAULTS.auth.hosts), true);
});

test('白名单可扩展：config.auth.hosts 里加了就放行', () => {
    const hosts = [...DEFAULTS.auth.hosts, 'router.example.com'];
    assert.equal(csrfAllowed('POST', 'http://router.example.com:18796', 'router.example.com:18796', hosts), true);
    // 没加进去的还是拒
    assert.equal(csrfAllowed('POST', 'http://other.example.com:18796', 'other.example.com:18796', hosts), false);
});

test('buildCsrfHosts：默认本机三项 + 自定义项 + 监听地址（通配监听不算）', () => {
    const hosts = buildCsrfHosts({ listen: { host: '127.0.0.1', port: 18796 } });
    assert.ok(hosts.includes('127.0.0.1'));
    assert.ok(hosts.includes('localhost'));
    assert.ok(hosts.includes('[::1]'));
    // 监听 0.0.0.0 是通配，不是能出现在 Host 头里的主机名，不收
    const wildcard = buildCsrfHosts({ listen: { host: '0.0.0.0', port: 18796 } });
    assert.equal(wildcard.includes('0.0.0.0'), false);
    // 监听具体局域网 IP 时收进来，改 listen.host 访问不会被误拦
    const lan = buildCsrfHosts({ listen: { host: '192.168.1.8', port: 18796 } });
    assert.ok(lan.includes('192.168.1.8'));
});

/**
 * 读接口 Host 防线（2026-12-07）：
 * CSRF 只判写请求，GET 一律放行；DNS rebinding 下攻击页面能把本机读接口当同源读走。
 * 所以 /api/* 与 /v1/* 的所有方法都要过 Host 白名单，静态页面放行。
 */
test('Host 白名单：本机三种写法放行，DNS rebinding 域名拒，无 Host 拒', () => {
    assert.equal(hostAllowed('127.0.0.1:18796', DEFAULTS.auth.hosts), true);
    assert.equal(hostAllowed('127.0.0.1:5180', DEFAULTS.auth.hosts), true, 'vite dev 代理换端口照认');
    assert.equal(hostAllowed('localhost:18796', DEFAULTS.auth.hosts), true);
    assert.equal(hostAllowed('[::1]:18796', DEFAULTS.auth.hosts), true);
    assert.equal(hostAllowed('EVIL.example:18796', DEFAULTS.auth.hosts), false);
    assert.equal(hostAllowed(undefined, DEFAULTS.auth.hosts), false);
    assert.equal(hostAllowed('', DEFAULTS.auth.hosts), false);
});

test('接口路径识别：解码后判定，静态页面不算', () => {
    assert.equal(isApiPath('/api/router/config'), true);
    assert.equal(isApiPath('/api/router/accounts?x=1'), true);
    assert.equal(isApiPath('/v1/chat/completions'), true);
    // Fastify 会对静态段做百分号解码后匹配路由，嗅探必须先解码
    assert.equal(isApiPath('/api/rou%74er/config'), true);
    assert.equal(isApiPath('/assets/index.js'), false);
    assert.equal(isApiPath('/'), false);
    // 解码失败按接口处理（fail-closed），交给 Host 校验兜住
    assert.equal(isApiPath('/api/%ZZ'), true);
});

/**
 * 绝对形式 / 网络路径请求行（2026-12-07 实测绕过）：
 * Fastify 按 URL 里的路径部分匹配路由，`GET http://evil.example/api/router/config`
 * 能进处理器；前缀嗅探若只看原文（不以 /api/ 开头）会同时放掉 Host 白名单与 Bearer 鉴权。
 * 这里断言先归一成 pathname 再判，且未知协议形态 fail-closed。
 */
test('接口路径识别：绝对形式与网络路径形式先归一成 pathname', () => {
    assert.equal(decodedPathname('http://evil.example/api/router/config'), '/api/router/config');
    assert.equal(decodedPathname('https://evil.example/v1/models?x=1'), '/v1/models');
    assert.equal(decodedPathname('//evil.example/api/router/config'), '/api/router/config');
    assert.equal(decodedPathname('HTTPS://EVIL.EXAMPLE/api/router/config'), '/api/router/config');
    assert.equal(isApiPath('http://evil.example/api/router/config'), true);
    assert.equal(isApiPath('//evil.example/v1/models'), true);
    // 静态页面照旧不算接口
    assert.equal(isApiPath('http://evil.example/assets/index.js'), false);
    // 其它协议 / 解析不了 / 编码后再冒 scheme：一律按接口 fail-closed
    assert.equal(isApiPath('ftp://evil.example/api/router/config'), true);
    assert.equal(isApiPath('http://[bad'), true);
    assert.equal(isApiPath('http%3A%2F%2Fevil.example%2Fapi%2Frouter%2Fconfig'), true, '编码后的绝对形式 fail-closed');
    // origin-form 的怪路径（解码后是 /http://…）：Fastify 匹配不到路由，不算接口
    assert.equal(isApiPath('/%68ttp://evil.example/api/router/config'), false);
});
