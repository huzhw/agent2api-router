import test from 'node:test';
import assert from 'node:assert/strict';
import { csrfAllowed } from '../src/config.js';

/**
 * 本机 CSRF 判定（2026-12-01）：
 * 拦的是「恶意网页隔着浏览器打本机写接口」——浏览器跨站写请求必带 Origin，
 * 哪怕 text/plain 的 simple POST 不触发预检。
 * 不带 Origin 的非浏览器客户端（curl / SDK / CLI）与读请求放行。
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
