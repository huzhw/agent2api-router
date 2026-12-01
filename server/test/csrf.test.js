import test from 'node:test';
import assert from 'node:assert/strict';
import { csrfAllowed, buildCsrfHosts, DEFAULTS } from '../src/config.js';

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
