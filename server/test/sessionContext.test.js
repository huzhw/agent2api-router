import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionContext, SESSION_CONTEXT_TTL_MS } from '../src/sessionContext.js';

test('会话样本：记下返回的 prompt / completion / total 与字符粗估，TTL 内可读、过期清理', () => {
    const context = createSessionContext();
    const t0 = 1_000_000;
    assert.equal(context.note('s1', {
        promptTokens: 119045,
        completionTokens: 3200,
        totalTokens: 122245,
        estimate: 219267,
        now: t0
    }), true);
    assert.deepEqual(context.lookup('s1', t0 + 1), {
        promptTokens: 119045,
        completionTokens: 3200,
        totalTokens: 122245,
        estimate: 219267
    });
    // 超过 TTL 过期
    assert.equal(context.lookup('s1', t0 + SESSION_CONTEXT_TTL_MS + 1), null);
});

test('会话样本：缺字段 / 非正数 / 空会话 id 不记录；completion 缺失记 null 不用 0 冒充', () => {
    const context = createSessionContext();
    assert.equal(context.note('', { promptTokens: 100, estimate: 200 }), false);
    assert.equal(context.note('s1', null), false);
    assert.equal(context.note('s1', { promptTokens: 0, estimate: 200 }), false);
    assert.equal(context.note('s1', { promptTokens: 100, estimate: -1 }), false);
    assert.equal(context.lookup('s1'), null);
    // completion 没返回：存 null；total 缺失按 prompt 补齐
    assert.equal(context.note('s2', { promptTokens: 500, estimate: 800 }), true);
    assert.deepEqual(context.lookup('s2'), {
        promptTokens: 500,
        completionTokens: null,
        totalTokens: 500,
        estimate: 800
    });
    // completion = 0 是合法读数，保留 0
    assert.equal(context.note('s3', { promptTokens: 500, completionTokens: 0, totalTokens: 500, estimate: 800 }), true);
    const zeroCompletion = context.lookup('s3');
    assert.equal(zeroCompletion.completionTokens, 0);
});

test('会话样本：total 缺失 / 小于 prompt 时按 prompt + completion 补齐；覆盖旧样本并刷新 TTL', () => {
    const context = createSessionContext();
    const t0 = 1_000_000;
    assert.equal(context.note('s1', {
        promptTokens: 45000,
        completionTokens: 5000,
        totalTokens: 0,
        estimate: 116000,
        now: t0
    }), true);
    assert.equal(context.lookup('s1', t0 + 1).totalTokens, 50000);
    assert.equal(context.note('s1', {
        promptTokens: 119000,
        completionTokens: 3000,
        totalTokens: 100,
        estimate: 219000,
        now: t0 + 5000
    }), true);
    assert.deepEqual(context.lookup('s1', t0 + 6000), {
        promptTokens: 119000,
        completionTokens: 3000,
        totalTokens: 122000,
        estimate: 219000
    });
    assert.equal(context.lookup('s1', t0 + 5000 + SESSION_CONTEXT_TTL_MS + 1), null);
});
