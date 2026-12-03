import test from 'node:test';
import assert from 'node:assert/strict';
import { toEpochMs, isPast } from '../../shared/timeUnits.js';

/**
 * 时间戳单位归一（前后端共用）：网关大多给 13 位毫秒，个别渠道给 10 位秒。
 * 不收口的话秒级值会被当成 1970 年，号被判「已过期」挡在门外。
 */

test('toEpochMs：10 位按秒、13 位按毫秒', () => {
    assert.equal(toEpochMs(1796270418), 1796270418000, '10 位秒 → 毫秒');
    assert.equal(toEpochMs(1796270418537), 1796270418537, '13 位毫秒原样');
    assert.equal(toEpochMs('1796270418'), 1796270418000, '数字字符串同样认');
});

test('toEpochMs：缺失 / 非法 / 非正数一律 0（= 没有到期时间）', () => {
    for (const value of [null, undefined, '', 0, -1, NaN, 'abc', {}]) {
        assert.equal(toEpochMs(value), 0, `${String(value)} 应归 0`);
    }
});

test('isPast：0 不算过期；过去算、未来不算', () => {
    const now = 1796270418537;
    assert.equal(isPast(0, now), false, '没有到期时间不算过期');
    assert.equal(isPast(1796270418, now), true, '10 位秒的过去时刻要判过期');
    assert.equal(isPast(1796270418537 + 60000, now), false, '未来时刻不算过期');
    assert.equal(isPast('1796270000', now), true, '字符串秒级也认');
});
