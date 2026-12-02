import test from 'node:test';
import assert from 'node:assert/strict';
import { createLedgerProxy } from '../src/ledgerProxy.js';

/**
 * 消耗小账代理：成功缓存、面板不可达时的旧读数兜底与超窗交白卷。
 * 直接替换 globalThis.fetch（本测试文件独立进程，不影响别的用例）。
 */

/** 造一份面板读数（只带断言用得到的字段） */
function panelPayload() {
    return {
        ok: true,
        rate: 7.1,
        today: { requests: 820, costCny: 13.21 },
        allTime: { requests: 14500, costCny: 394 },
        models: []
    };
}

test('消耗小账代理：成功读数在缓存窗口内不重复打面板', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
        calls += 1;
        return { ok: true, json: async () => panelPayload() };
    };
    try {
        const proxy = createLedgerProxy({
            config: { panel: { baseUrl: 'http://127.0.0.1:1', timeoutMs: 50, ledgerCacheSec: 60, staleMaxSec: 600 } },
            logLine: () => {}
        });
        const first = await proxy.get();
        assert.equal(first.ok, true);
        assert.equal(first.stale, false);
        assert.equal(first.data.rate, 7.1);
        const second = await proxy.get();
        assert.equal(second.ok, true);
        // 缓存命中：两次 get 只打一次面板
        assert.equal(calls, 1);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('消耗小账代理：面板不可达先回旧读数并标 stale，超过陈旧窗口才交白卷', async () => {
    const originalFetch = globalThis.fetch;
    let mode = 'ok';
    globalThis.fetch = async () => {
        if (mode === 'ok') {
            return { ok: true, json: async () => panelPayload() };
        }
        throw new Error('connect ECONNREFUSED');
    };
    try {
        const proxy = createLedgerProxy({
            config: { panel: { baseUrl: 'http://127.0.0.1:1', timeoutMs: 50, ledgerCacheSec: 1, staleMaxSec: 60 } },
            logLine: () => {}
        });
        const first = await proxy.get();
        assert.equal(first.ok, true);

        mode = 'fail';
        // 等缓存窗口过去，下一轮必须重新打面板（打不通）
        await new Promise(resolve => setTimeout(resolve, 1100));
        const stale = await proxy.get();
        assert.equal(stale.ok, false);
        assert.equal(stale.stale, true);
        assert.equal(stale.data.rate, 7.1);
        assert.match(stale.error, /ECONNREFUSED/);

        // 把陈旧窗口压到 0（staleMaxSec 最小等于 cacheSec，这里用独立实例模拟超窗后的白卷）
        const expiredProxy = createLedgerProxy({
            config: { panel: { baseUrl: 'http://127.0.0.1:1', timeoutMs: 50, ledgerCacheSec: 1, staleMaxSec: 1 } },
            logLine: () => {}
        });
        // 先造一次成功读数，再等过陈旧窗口后失败
        mode = 'ok';
        const seeded = await expiredProxy.get();
        assert.equal(seeded.ok, true);
        mode = 'fail';
        await new Promise(resolve => setTimeout(resolve, 1100));
        const expired = await expiredProxy.get();
        assert.equal(expired.ok, false);
        assert.equal(expired.stale, false);
        assert.equal(expired.data, null);
    } finally {
        globalThis.fetch = originalFetch;
    }
});
