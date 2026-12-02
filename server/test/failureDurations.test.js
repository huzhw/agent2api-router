import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../src/config.js';
import {
    FIXED_FAILURE_SEC,
    ROUTING_DURATION_DEFAULTS,
    CONTEXT_CAP_MIN_TOKENS,
    CONTEXT_CAP_SAFETY,
    GROUP_SNAPSHOT_STALE_SEC
} from '../../shared/failureDurations.js';

test('shared 时长默认值与 DEFAULTS.routing 一致（防两边各写一份漂移）', () => {
    for (const [key, value] of Object.entries(ROUTING_DURATION_DEFAULTS)) {
        assert.equal(DEFAULTS.routing[key], value, `DEFAULTS.routing.${key} 必须与 shared/failureDurations.js 一致`);
    }
});

test('固定时长都是正整数秒', () => {
    for (const [key, value] of Object.entries(FIXED_FAILURE_SEC)) {
        assert.ok(Number.isInteger(value) && value > 0, `${key} 必须是正整数秒`);
    }
});

test('上下文上限阈值与安全系数合法', () => {
    assert.equal(CONTEXT_CAP_MIN_TOKENS, 100000);
    assert.ok(CONTEXT_CAP_SAFETY > 0 && CONTEXT_CAP_SAFETY < 1, '安全系数必须在 0–1 之间');
    assert.ok(Number.isInteger(GROUP_SNAPSHOT_STALE_SEC) && GROUP_SNAPSHOT_STALE_SEC > 0);
});
