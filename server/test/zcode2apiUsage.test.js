import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createZcode2apiDb } from '../src/zcode2apiDb.js';

/**
 * zcode2api 用量读数（账本的唯一数据源）回归：
 * - 明细按 id 增量搬，字段口径与账本一致（成功=success、token 三项、耗时两读数）；
 * - 日聚合按「本地日 × 模型」出，生成耗时只累计两读数齐全且有输出的行。
 * 用临时 SQLite 造数，不碰真库。
 */

function makeDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'z2a-usage-'));
    const file = path.join(dir, 'zcode2api.db');
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE accounts (
        id TEXT PRIMARY KEY, label TEXT, status TEXT, capabilities TEXT, last_balance TEXT,
        last_ok_at INTEGER, cooldown_until INTEGER, card_expires_at INTEGER, fail_streak INTEGER,
        last_error TEXT, created_at INTEGER
    )`);
    db.exec(`CREATE TABLE usage_log (
        id INTEGER PRIMARY KEY, request_id TEXT, ts INTEGER, key_id TEXT, client_ip TEXT, account_id TEXT,
        family TEXT, model TEXT, reasoning_level TEXT, stream INTEGER, attempt_count INTEGER,
        attempt_usage TEXT, rotated_accounts TEXT, status TEXT, error_code TEXT, error_message TEXT,
        error_detail TEXT, ttft_ms INTEGER, total_ms INTEGER, tokens_in INTEGER, tokens_out INTEGER,
        tokens_reasoning INTEGER, tokens_total INTEGER, cache_read INTEGER, cache_write INTEGER,
        prompt_hash TEXT, timings TEXT, trace_id TEXT
    )`);
    const insert = db.prepare(`INSERT INTO usage_log
        (id, request_id, ts, account_id, family, model, reasoning_level, stream, attempt_count, status,
         error_code, error_message, ttft_ms, total_ms, tokens_in, tokens_out, tokens_total, cache_read)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    // 2026-12-08 10:00 本地时间
    const base = new Date(2026, 11, 8, 10, 0, 0).getTime();
    insert.run(1, 'r1', base, 'acc_a', 'bigmodel', 'GLM-5.4', 'max', 1, 1, 'success', null, null, 800, 1800, 100, 20, 120, 10);
    insert.run(2, 'r2', base + 1000, 'acc_a', 'bigmodel', 'GLM-5.4', 'max', 0, 1, 'incomplete', 'upstream_output_limit', '已达输出上限', 300, 900, 50, 5, 55, 40);
    insert.run(3, 'r3', base + 2000, 'acc_b', 'bigmodel', 'GLM-5.3-Flash', 'low', 1, 2, 'success', null, null, null, null, 10, 0, 10, 0);
    // 首字比整次还长（时钟回拨 / 量错）：差值会是负数，不能计进生成耗时合计
    insert.run(4, 'r4', base + 3000, 'acc_a', 'bigmodel', 'GLM-5.4', 'max', 1, 1, 'success', null, null, 5000, 1000, 10, 7, 17, 0);
    db.close();
    return { dir, file };
}

test('zcode2api 用量明细：按 id 增量、字段口径对齐账本', () => {
    const { dir, file } = makeDb();
    try {
        const reader = createZcode2apiDb({ config: { routing: { access: { zcode2api: { dbFile: file } } } }, logLine: () => {} });
        const first = reader.usageRows({ afterId: 0, limit: 2 });
        assert.equal(first.length, 2, 'limit 生效');
        assert.equal(first[0].id, 1);
        assert.equal(first[0].status, 'success');
        assert.equal(first[0].promptTokens, 100);
        assert.equal(first[0].completionTokens, 20);
        assert.equal(first[0].totalTokens, 120);
        assert.equal(first[0].cachedTokens, 10);
        assert.equal(first[0].ttftMs, 800);
        assert.equal(first[0].totalMs, 1800);
        assert.equal(first[1].status, 'incomplete');
        assert.equal(first[1].errorCode, 'upstream_output_limit');

        const rest = reader.usageRows({ afterId: 2, limit: 10 });
        assert.equal(rest.length, 2, '按上次水位增量');
        assert.equal(rest[0].id, 3);
        assert.equal(rest[0].ttftMs, null, '没读到首字就保持 null，不能折成 0');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('zcode2api 日聚合：按日 × 模型，成功数与生成耗时口径', () => {
    const { dir, file } = makeDb();
    try {
        const reader = createZcode2apiDb({ config: { routing: { access: { zcode2api: { dbFile: file } } } }, logLine: () => {} });
        const rows = reader.usageDaily({ sinceTs: 0 });
        assert.equal(rows.length, 2, '两个模型各一行');
        const glm54 = rows.find(row => row.model === 'GLM-5.4');
        assert.equal(glm54.requests, 3);
        assert.equal(glm54.okCount, 2, 'incomplete 不算成功');
        assert.equal(glm54.promptTokens, 160);
        assert.equal(glm54.completionTokens, 32);
        assert.equal(glm54.totalTokens, 192);
        assert.equal(glm54.cachedTokens, 50);
        // 生成耗时只算两读数齐全、整次大于首字且有输出的行：
        // 第 1 条 1800-800=1000ms，第 2 条 900-300=600ms；第 4 条首字(5000) > 整次(1000) 不计（否则会倒扣）
        assert.equal(glm54.genMsSum, 1600);
        assert.equal(glm54.genCompletion, 25);

        const flash = rows.find(row => row.model === 'GLM-5.3-Flash');
        assert.equal(flash.genMsSum, 0, '缺首字 / 总耗时的行不进生成耗时');
        assert.equal(flash.genCompletion, 0);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
