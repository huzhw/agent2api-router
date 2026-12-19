import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccessAdapter, hasAccessFactory, knownAccessKinds } from '../src/access/registry.js';

/**
 * 接入类型登记表：加一个独立反代只写适配器 + 配置，内核不改。
 * 这里只锁「已登记的类型能建、没登记的类型报错」这条边界。
 */

test('登记表：已知类型已登记，未知类型不认', () => {
    assert.equal(hasAccessFactory('agent2api'), true);
    assert.equal(hasAccessFactory('deveco'), true);
    assert.equal(hasAccessFactory('magpie'), true);
    assert.equal(hasAccessFactory('phanthy'), true);
    assert.equal(hasAccessFactory('zcode2api'), true);
    assert.equal(hasAccessFactory('workbuddy'), true);
    assert.equal(hasAccessFactory('workbuddy2api'), true);
    assert.equal(hasAccessFactory('nope'), false);
    assert.equal(hasAccessFactory(''), false);
    assert.deepEqual(knownAccessKinds().sort(), ['agent2api', 'deveco', 'magpie', 'phanthy', 'workbuddy', 'workbuddy2api', 'zcode2api']);
});

test('登记表：未知类型建适配器直接抛错（调用方记日志跳过这一家）', () => {
    assert.throws(() => createAccessAdapter('nope', {}), /未登记适配器/);
});

test('登记表：Object.prototype 上的键不算已登记（不沿原型链取值）', () => {
    // ACCESS_FACTORIES 是普通对象，`ACCESS_FACTORIES['constructor']` 会摸到 Object.prototype，
    // 原来会被误判成「已登记」，kind 写错时抛的错跟真实原因无关。
    for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
        assert.equal(hasAccessFactory(key), false, `${key} 不应算已登记`);
        assert.throws(() => createAccessAdapter(key, {}), /未登记适配器/);
    }
});

test('登记表：已登记类型建出来的适配器满足契约', async () => {
    const { assertAdapter } = await import('../src/access/contract.js');
    const adapter = createAccessAdapter('zcode2api', { config: { routing: { access: { zcode2api: {} } } }, logLine: () => {} });
    assert.doesNotThrow(() => assertAdapter(adapter));
    assert.equal(adapter.id, 'zcode2api');
    assert.equal(adapter.kind, 'zcode2api');
});
