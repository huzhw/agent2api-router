import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { usdCnyRate, toCny, sumSpeed, createGatewayDb } from '../src/gatewayDb.js';

/**
 * 账本共用换算口径：汇率读取、美元折人民币、聚合速度。
 * 这三个函数前后端（总览卡 / 账本 / 报表）共用，口径漂移会直接让页面数字对不上。
 */

test('汇率：读 routing.usdCny；缺失 / 非法 / 非正数一律回落 7.1', () => {
    assert.equal(usdCnyRate({ routing: { usdCny: 7.35 } }), 7.35);
    assert.equal(usdCnyRate({ routing: {} }), 7.1);
    assert.equal(usdCnyRate({}), 7.1);
    assert.equal(usdCnyRate({ routing: { usdCny: 0 } }), 7.1);
    assert.equal(usdCnyRate({ routing: { usdCny: -1 } }), 7.1);
    assert.equal(usdCnyRate({ routing: { usdCny: 'abc' } }), 7.1);
});

test('美元折人民币：圆到 6 位小数；null 原样回 null；汇率非法回 null', () => {
    assert.equal(toCny(1.2345678, 7.1), 8.765431);
    assert.equal(toCny(0, 7.1), 0);
    assert.equal(toCny(null, 7.1), null);
    assert.equal(toCny(undefined, 7.1), null);
    assert.equal(toCny(1, 0), null);
    assert.equal(toCny(1, null), null);
    assert.equal(toCny('abc', 7.1), null);
});

test('聚合速度：两笔合计相除，任一位 0 给 null（不拿 0 冒充）', () => {
    // 1000 输出 token / 2 秒 = 500 tok/s
    assert.equal(sumSpeed(2000, 1000), 500);
    assert.equal(sumSpeed(0, 1000), null);
    assert.equal(sumSpeed(2000, 0), null);
    assert.equal(sumSpeed(null, null), null);
});

test('网关库只读入口：库不存在时抛错给调用方降级，不返回空表冒充', () => {
    const gateway = createGatewayDb({ config: { gateway: { dbFile: 'C:/__no_such_gateway_db__/agent2api.db' } } });
    assert.throws(() => gateway.withDb(() => 'x'), /网关库不存在/);
});

test('网关库只读入口：用完立刻关句柄（不长期占着文件锁）', () => {
    // 长句柄会让网关重建 / 从备份恢复 agent2api.db 时被文件锁挡住（Windows 实测 EBUSY），
    // 这里用一个临时库验证：withDb 返回后句柄已经关掉，库文件可被再次独占打开。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gwdb-'));
    const file = path.join(dir, 'agent2api.db');
    try {
        const seed = new DatabaseSync(file);
        seed.exec('CREATE TABLE requests (row_id INTEGER PRIMARY KEY, ts INTEGER)');
        seed.close();
        const gateway = createGatewayDb({ config: { gateway: { dbFile: file } } });
        assert.equal(gateway.withDb((db) => db.prepare('SELECT COUNT(*) c FROM requests').get().c), 0);
        // 句柄已关：能拿到独占写句柄（长句柄开着时这里会 SQLITE_BUSY）
        const again = new DatabaseSync(file);
        again.exec('INSERT INTO requests (ts) VALUES (1)');
        again.close();
        assert.equal(gateway.withDb((db) => db.prepare('SELECT COUNT(*) c FROM requests').get().c), 1);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});