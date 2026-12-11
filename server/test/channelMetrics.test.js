import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

/**
 * 快照持久化（2026-12-11）：
 * 实测健康分原来只活在本进程内存里，重启后只能回看网关库最近 1 小时重建，
 * 流量小的条目直接掉回中性分。现在每轮增量落一份快照（条目 + 增量游标），
 * 启动先恢复快照、之后按游标续读 —— 恢复后不再回看同一批行，样本数不能翻倍。
 */

/**
 * 建一个临时网关库：warmup / poll 只读 requests 表，字段按 channelMetrics 的查询给齐。
 *
 * @param {string} dir 临时目录
 * @param {Array<object>} rows 要写入的请求行
 * @returns {string} 库文件路径
 */
function makeGatewayDb(dir, rows) {
    const file = path.join(dir, 'gateway.db');
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE requests (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        provider TEXT,
        upstream_model TEXT,
        client_model TEXT,
        status INTEGER,
        first_response_ms INTEGER,
        completion_tokens INTEGER
    )`);
    const insert = db.prepare(
        `INSERT INTO requests (ts, provider, upstream_model, client_model, status, first_response_ms, completion_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of rows) {
        insert.run(
            row.ts,
            row.provider,
            row.upstream_model,
            row.client_model ?? 'acct-test',
            row.status ?? 200,
            row.first_response_ms ?? 100,
            row.completion_tokens ?? 10
        );
    }
    db.close();
    return file;
}

/** 六条成功样本：够 minSamples=5，进得了实测分 */
function sampleRows(now = Date.now()) {
    return Array.from({ length: 6 }, (_, index) => ({
        ts: now - 60000 + index,
        provider: 'p1',
        upstream_model: 'm1',
        status: 200,
        first_response_ms: 100,
        completion_tokens: 10
    }));
}

test('快照：重启后恢复实测分，且回看不重跑（样本数不翻倍）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-metrics-'));
    try {
        const dbFile = makeGatewayDb(dir, sampleRows());
        const snapshotFile = path.join(dir, 'metrics-snapshot.json');
        const options = { gateway: { dbFile }, routing: { observedMinSamples: 5 }, metricsSnapshotFile: snapshotFile };

        const first = createChannelMetrics(options);
        first.start();
        assert.equal(first.scoreOf('p1', 'm1').samples, 6, '首次启动回看最近 1 小时的样本');
        await first.flushSnapshot();
        await first.stop();

        assert.ok(fs.existsSync(snapshotFile), '快照要落盘');
        const saved = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
        assert.equal(saved.lastRowId, 6, '快照要带增量游标');

        const second = createChannelMetrics(options);
        second.start();
        try {
            const score = second.scoreOf('p1', 'm1');
            assert.equal(score.samples, 6, '恢复后样本数不能翻倍（回看没重跑）');
            assert.equal(score.neutral, false, '恢复出来的条目算实测');
            assert.equal(score.ttftMs, 100, '首字延迟照旧恢复');
        } finally {
            await second.stop();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('快照：坏快照按无快照启动（回看重建，不崩）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-metrics-'));
    try {
        const dbFile = makeGatewayDb(dir, sampleRows());
        const snapshotFile = path.join(dir, 'metrics-snapshot.json');
        fs.writeFileSync(snapshotFile, '{ 这不是 json');
        const metrics = createChannelMetrics({
            gateway: { dbFile },
            routing: { observedMinSamples: 5 },
            metricsSnapshotFile: snapshotFile
        });
        metrics.start();
        try {
            assert.equal(metrics.scoreOf('p1', 'm1').samples, 6, '坏快照要回落成回看重建');
        } finally {
            await metrics.stop();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('快照：缺游标按无快照启动（不能重复计同一批行）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-metrics-'));
    try {
        const dbFile = makeGatewayDb(dir, sampleRows());
        const snapshotFile = path.join(dir, 'metrics-snapshot.json');
        fs.writeFileSync(snapshotFile, JSON.stringify({
            version: 1,
            savedAt: Date.now(),
            lastRowId: 0,
            entries: [{
                provider: 'p1',
                model: 'm1',
                ttft: 100,
                success: 1,
                samples: 99,
                lastAt: Date.now(),
                outputs: [10]
            }]
        }));
        const metrics = createChannelMetrics({
            gateway: { dbFile },
            routing: { observedMinSamples: 5 },
            metricsSnapshotFile: snapshotFile
        });
        metrics.start();
        try {
            assert.equal(metrics.scoreOf('p1', 'm1').samples, 6, '没游标就当没快照，按回看重算');
        } finally {
            await metrics.stop();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('快照：超过 24 小时的条目不恢复（停机太久的老读数不算实测）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-metrics-'));
    try {
        const snapshotFile = path.join(dir, 'metrics-snapshot.json');
        fs.writeFileSync(snapshotFile, JSON.stringify({
            version: 1,
            savedAt: Date.now(),
            lastRowId: 6,
            entries: [{
                provider: 'p1',
                model: 'm1',
                ttft: 100,
                success: 1,
                samples: 99,
                lastAt: Date.now() - 25 * 60 * 60 * 1000,
                outputs: [10]
            }]
        }));
        const metrics = createChannelMetrics({
            gateway: { dbFile: path.join(dir, 'none.db') },
            routing: { observedMinSamples: 5 },
            metricsSnapshotFile: snapshotFile
        });
        metrics.start();
        try {
            const score = metrics.scoreOf('p1', 'm1');
            assert.equal(score.neutral, true, '过期条目按中性分处理');
            assert.equal(score.samples, 0, '过期条目不恢复');
        } finally {
            await metrics.stop();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
