import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionContext, SESSION_CONTEXT_TTL_MS } from '../src/sessionContext.js';

test('会话上下文样本：记下实际 prompt_tokens 与估算值，TTL 内可读、过期清理', () => {
    const context = createSessionContext();
    const t0 = 1_000_000;
    assert.equal(context.note('s1', { promptTokens: 119045, estimate: 219267, now: t0 }), true);
    assert.deepEqual(context.lookup('s1', t0 + 1), { promptTokens: 119045, estimate: 219267 });
    // 超过 TTL 过期
    assert.equal(context.lookup('s1', t0 + SESSION_CONTEXT_TTL_MS + 1), null);
});

test('会话上下文样本：缺字段 / 非正数 / 空会话 id 不记录', () => {
    const context = createSessionContext();
    assert.equal(context.note('', { promptTokens: 100, estimate: 200 }), false);
    assert.equal(context.note('s1', null), false);
    assert.equal(context.note('s1', { promptTokens: 0, estimate: 200 }), false);
    assert.equal(context.note('s1', { promptTokens: 100, estimate: -1 }), false);
    assert.equal(context.lookup('s1'), null);
});

test('会话上下文样本：新样本覆盖旧样本并刷新 TTL', () => {
    const context = createSessionContext();
    const t0 = 1_000_000;
    context.note('s1', { promptTokens: 45000, estimate: 116000, now: t0 });
    context.note('s1', { promptTokens: 119000, estimate: 219000, now: t0 + 5000 });
    assert.deepEqual(context.lookup('s1', t0 + 6000), { promptTokens: 119000, estimate: 219000 });
    assert.equal(context.lookup('s1', t0 + 5000 + SESSION_CONTEXT_TTL_MS + 1), null);
});
