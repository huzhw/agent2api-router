import test from 'node:test';
import assert from 'node:assert/strict';
import { isClientFaultStatus, createChannelMetrics } from '../src/channelMetrics.js';

/**
 * 实测健康分的客户端原因剔除（2026-12-01）：
 * 客户端断开（0 / 408）与客户端参数错（400 / 404 / 413 / 422）不是渠道的锅，
 * 整行跳过 —— 不进成功率、不进首字延迟、不占样本数；
 * 渠道侧失败（401 / 402 / 403 / 429 / 5xx）与成功（2xx）照常计入。
 */

test('isClientFaultStatus：客户端原因的状态要跳过', () => {
    for (const status of [0, 400, 404, 408, 413, 422]) {
        assert.equal(isClientFaultStatus(status), true, `status ${status} 是客户端原因`);
    }
    // 传入垃圾值按 0（无终态）处理
    assert.equal(isClientFaultStatus(null), true);
    assert.equal(isClientFaultStatus('abc'), true);
});

test('isClientFaultStatus：渠道侧状态不算客户端原因', () => {
    for (const status of [200, 401, 402, 403, 429, 500, 502, 503]) {
        assert.equal(isClientFaultStatus(status), false, `status ${status} 归渠道侧`);
    }
});

/** 构造一个最小可用的 metrics 实例（不碰网关库：不 start 就不会 open；dbFile 指向不存在的路径兜底）。 */
function makeMetrics() {
    return createChannelMetrics({
        gateway: { dbFile: './data/__metrics-test-nonexistent__.db' },
        routing: { observedMinSamples: 1 }
    });
}

test('ingest：客户端原因的行整行跳过，不占样本数', () => {
    const metrics = makeMetrics();
    metrics.ingestForTest({ provider: 'p1', upstream_model: 'm1', ts: 1000, status: 408, first_response_ms: 100 });
    metrics.ingestForTest({ provider: 'p1', upstream_model: 'm1', ts: 2000, status: 0, first_response_ms: 100 });
    metrics.ingestForTest({ provider: 'p1', upstream_model: 'm1', ts: 3000, status: 400, first_response_ms: 100 });
    const snapshot = metrics.snapshot().filter(row => row.provider === 'p1' && row.model === 'm1');
    assert.equal(snapshot.length, 0, '没有渠道侧样本 = 不建条目');
});

test('ingest：渠道侧失败照常计入成功率，成功照常计入', () => {
    const metrics = makeMetrics();
    metrics.ingestForTest({ provider: 'p1', upstream_model: 'm1', ts: 1000, status: 200, first_response_ms: 100, completion_tokens: 10 });
    metrics.ingestForTest({ provider: 'p1', upstream_model: 'm1', ts: 2000, status: 429, first_response_ms: 100 });
    const row = metrics.snapshot().find(item => item.provider === 'p1' && item.model === 'm1');
    assert.ok(row, '渠道侧行要建条目');
    assert.equal(row.samples, 2, '样本数只收渠道侧');
    assert.ok(row.successRate < 1, '429 要拉低成功率');
    assert.ok(row.fail429 > 0, '429 计数进 fail429');
    assert.equal(row.ttftMs, 100, '首字延迟照常更新');
});

test('ingest：402 配额耗尽仍算渠道侧失败（账号侧真实健康信号）', () => {
    const metrics = makeMetrics();
    metrics.ingestForTest({ provider: 'p1', upstream_model: 'm1', ts: 1000, status: 402 });
    const row = metrics.snapshot().find(item => item.provider === 'p1' && item.model === 'm1');
    assert.ok(row, '402 要建条目');
    assert.ok(row.successRate < 1, '402 要拉低成功率');
});
