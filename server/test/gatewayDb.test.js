import test from 'node:test';
import assert from 'node:assert/strict';
import { usdCnyRate, toCny, sumSpeed } from '../src/gatewayDb.js';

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