import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelDisableStore } from '../src/modelDisableStore.js';

/** 假连接池：记下每条 SQL，SELECT 回放预置行。 */
function fakePool(rows = [], { failOn = '' } = {}) {
    const calls = [];
    return {
        calls,
        async query(sql, params) {
            calls.push({ sql, params });
            if (failOn && sql.includes(failOn)) {
                throw new Error('库炸了');
            }
            if (/^\s*SELECT/i.test(sql)) {
                return [rows];
            }
            return [{ affectedRows: 1 }];
        }
    };
}

test('没配连接池：纯内存可用，停用 / 恢复 / 列表都生效', async () => {
    const store = createModelDisableStore({ logLine: () => {} });
    await store.init();
    assert.equal(store.isLoaded(), true);
    assert.equal(store.isDisabled('agent2api::p', 'M'), false);
    const saved = await store.disable({ provider: 'agent2api::p', model: 'M', reason: 'r', hits: 3, accounts: 2, trips: 1 });
    assert.equal(saved, false, '没有库就不算落库成功');
    assert.equal(store.isDisabled('agent2api::p', 'M'), true);
    assert.equal(store.list().length, 1);
    await store.restore('agent2api::p', 'M');
    assert.equal(store.isDisabled('agent2api::p', 'M'), false);
    assert.equal(store.list().length, 0);
});

test('模型名大小写不敏感（与网关目录归一化同口径）', async () => {
    const store = createModelDisableStore({ logLine: () => {} });
    await store.disable({ provider: 'agent2api::p', model: 'MiniMax-M4' });
    assert.equal(store.isDisabled('agent2api::p', 'minimax-m4'), true);
    assert.equal(store.isDisabled('agent2api::p', 'MINIMAX-M4'), true);
    assert.equal(store.isDisabled('agent2api::q', 'minimax-m4'), false, '别的渠道不受影响');
});

test('启动载入：init 把库里的名单读进缓存', async () => {
    const pool = fakePool([
        { provider: 'agent2api::p', model: 'M', reason: 'r', hits: 5, accounts: 3, trips: 3, disabled_at: new Date('2026-12-11T10:00:00Z') },
        { provider: 'agent2api::q', model: 'N', reason: '', hits: 0, accounts: 0, trips: 0, disabled_at: '2026-12-11 20:00:00' }
    ]);
    const store = createModelDisableStore({ pool, logLine: () => {} });
    const count = await store.init();
    assert.equal(count, 2);
    assert.equal(store.isDisabled('agent2api::p', 'm'), true);
    assert.equal(store.isDisabled('agent2api::q', 'n'), true);
    const rows = store.list();
    assert.equal(rows[0].provider, 'agent2api::q', '新的在前');
    assert.equal(rows[1].hits, 5);
});

test('停用落库：写 INSERT ... ON DUPLICATE KEY UPDATE，并触发 onDisable 回调', async () => {
    const pool = fakePool();
    const events = [];
    const store = createModelDisableStore({ pool, logLine: () => {} });
    store.configure({ onDisable: row => events.push(row) });
    const saved = await store.disable({ provider: 'agent2api::p', model: 'M', reason: '反复被拒', hits: 6, accounts: 3, trips: 3 });
    assert.equal(saved, true);
    assert.equal(pool.calls.length, 1);
    assert.match(pool.calls[0].sql, /INSERT INTO router_model_disable/);
    assert.match(pool.calls[0].sql, /ON DUPLICATE KEY UPDATE/);
    assert.deepEqual(pool.calls[0].params.slice(0, 6), ['agent2api::p', 'M', '反复被拒', 6, 3, 3]);
    assert.equal(events.length, 1);
    assert.equal(events[0].model, 'M');
    assert.equal(store.isDisabled('agent2api::p', 'M'), true);
});

test('恢复落库：写 DELETE 并清缓存', async () => {
    const pool = fakePool();
    const store = createModelDisableStore({ pool, logLine: () => {} });
    await store.disable({ provider: 'agent2api::p', model: 'M' });
    const saved = await store.restore('agent2api::p', 'M');
    assert.equal(saved, true);
    assert.match(pool.calls.at(-1).sql, /DELETE FROM router_model_disable/);
    assert.deepEqual(pool.calls.at(-1).params, ['agent2api::p', 'M']);
    assert.equal(store.isDisabled('agent2api::p', 'M'), false);
});

test('库读失败：init 不抛错，按「没停用任何条目」放行', async () => {
    const pool = fakePool([], { failOn: 'SELECT' });
    const logs = [];
    const store = createModelDisableStore({ pool, logLine: (tag, message) => logs.push(`${tag} ${message}`) });
    const count = await store.init();
    assert.equal(count, 0);
    assert.equal(store.isLoaded(), true);
    assert.equal(store.isDisabled('agent2api::p', 'M'), false);
    assert.ok(logs.some(line => line.includes('读取失败')));
});

test('落库失败：缓存照常生效，只记日志', async () => {
    const pool = fakePool([], { failOn: 'INSERT' });
    const logs = [];
    const store = createModelDisableStore({ pool, logLine: (tag, message) => logs.push(`${tag} ${message}`) });
    const saved = await store.disable({ provider: 'agent2api::p', model: 'M' });
    assert.equal(saved, false);
    assert.equal(store.isDisabled('agent2api::p', 'M'), true, '进程内仍生效');
    assert.ok(logs.some(line => line.includes('落库失败')));
});

test('缺 provider / model 不动作', async () => {
    const pool = fakePool();
    const store = createModelDisableStore({ pool, logLine: () => {} });
    assert.equal(await store.disable({ model: 'M' }), false);
    assert.equal(await store.restore('', 'M'), false);
    assert.equal(pool.calls.length, 0);
    assert.equal(store.list().length, 0);
});
