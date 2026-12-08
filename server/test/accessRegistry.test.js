import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccessAdapter, hasAccessFactory, knownAccessKinds } from '../src/access/registry.js';

/**
 * 接入类型登记表：加一个独立反代只写适配器 + 配置，内核不改。
 * 这里只锁「已登记的类型能建、没登记的类型报错」这条边界。
 */

test('登记表：三家已知类型已登记，未知类型不认', () => {
    assert.equal(hasAccessFactory('agent2api'), true);
    assert.equal(hasAccessFactory('zcode2api'), true);
    assert.equal(hasAccessFactory('workbuddy'), true);
    assert.equal(hasAccessFactory('nope'), false);
    assert.equal(hasAccessFactory(''), false);
    assert.deepEqual(knownAccessKinds().sort(), ['agent2api', 'workbuddy', 'zcode2api']);
});

test('登记表：未知类型建适配器直接抛错（调用方记日志跳过这一家）', () => {
    assert.throws(() => createAccessAdapter('nope', {}), /未登记适配器/);
});

test('登记表：已登记类型建出来的适配器满足契约', async () => {
    const { assertAdapter } = await import('../src/access/contract.js');
    const adapter = createAccessAdapter('zcode2api', { config: { routing: { access: { zcode2api: {} } } }, logLine: () => {} });
    assert.doesNotThrow(() => assertAdapter(adapter));
    assert.equal(adapter.id, 'zcode2api');
    assert.equal(adapter.kind, 'zcode2api');
});
