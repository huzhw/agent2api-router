import test from 'node:test';
import assert from 'node:assert/strict';
import { createEntryFuse, FUSE_COUNTED_KINDS } from '../src/entryFuse.js';
import { ENTRY_FUSE_POLICY } from '../../shared/failureDurations.js';

const HOUR = 3600 * 1000;
const T0 = 1796980000000;

/** 一条「上游明确拒绝」的决策（429 限流）。 */
function rateLimit() {
    return { kind: 'rateLimit', retryable: true };
}

test('只认上游明确拒绝：5xx / 超时 / 客户端错 / 凭证类都不计数', () => {
    const fuse = createEntryFuse();
    for (const kind of ['serverError', 'timeout', 'network', 'badRequest', 'auth', 'permanent', 'channelIncompatible', 'contentRefused']) {
        const result = fuse.note({ provider: 'p', model: 'm', accountId: 'a', decision: { kind }, now: T0 });
        assert.equal(result.counted, false, `${kind} 不该计入熔断`);
    }
    assert.equal(fuse.snapshot(T0).length, 0);
    for (const kind of FUSE_COUNTED_KINDS) {
        const result = fuse.note({ provider: 'p', model: `m-${kind}`, accountId: 'a', decision: { kind }, now: T0 });
        assert.equal(result.counted, true, `${kind} 该计入熔断`);
    }
});

test('第 1 级：满 3 次且跨 2 个号才熔断，单号连撞不算', () => {
    const fuse = createEntryFuse();
    const always = () => true;
    // 同一个号连撞 3 次：模型不可用要「换号也一样」才认
    for (let index = 0; index < 3; index += 1) {
        const result = fuse.note({ provider: 'p', model: 'm', accountId: 'a', decision: rateLimit(), now: T0 + index * 1000, hasOtherEntry: always });
        assert.equal(result.level, 0, '单账号不熔断');
    }
    // 第二个号也撞：第 4 次命中（2 个号）触发
    const tripped = fuse.note({ provider: 'p', model: 'm', accountId: 'b', decision: rateLimit(), now: T0 + 4000, hasOtherEntry: always });
    assert.equal(tripped.level, 1);
    assert.equal(tripped.hits, 4);
    assert.equal(tripped.accounts, 2);
    assert.equal(tripped.trips, 1);
});

test('护栏：渠道没有别的可用条目时不熔断，交给通用罚则', () => {
    const fuse = createEntryFuse();
    let result = null;
    for (const [index, accountId] of ['a', 'b', 'c'].entries()) {
        result = fuse.note({ provider: 'p', model: 'm', accountId, decision: rateLimit(), now: T0 + index * 1000, hasOtherEntry: () => false });
    }
    assert.equal(result.level, 0);
    assert.equal(result.guarded, true);
    assert.equal(fuse.snapshot(T0 + 3000)[0].trips, 0, '没熔断就不该记熔断次数');
});

test('第 2 级：跨时段反复熔断才升级自动停用（一次请求里连撞不升级）', () => {
    const fuse = createEntryFuse();
    const always = () => true;
    const hit = (now, accountId) => fuse.note({ provider: 'p', model: 'm', accountId, decision: rateLimit(), now, hasOtherEntry: always });
    // 首次熔断
    hit(T0, 'a');
    hit(T0 + 1000, 'b');
    assert.equal(hit(T0 + 2000, 'c').level, 1);
    // 排除 2 小时到期后再撞：仍按第 1 级摘条目（窗口里换别的号撞，跨号条件仍成立）
    assert.equal(hit(T0 + 2 * HOUR, 'b').level, 1);
    assert.equal(hit(T0 + 4 * HOUR, 'c').level, 1, '首次熔断才 4 小时，不升级');
    // 首次熔断满 6 小时、累计熔断 ≥ 3 次：升级
    const upgraded = hit(T0 + 6 * HOUR + 10000, 'a');
    assert.equal(upgraded.level, 2);
    assert.ok(upgraded.trips >= ENTRY_FUSE_POLICY.disableTrips);
});

test('第 2 级另一条路径：窗口内命中够多、跨够多号、跨度够长', () => {
    const fuse = createEntryFuse();
    const always = () => true;
    let last = null;
    // 10 次命中、3 个号、跨度 2 小时：第 10 次升级（单次请求里连撞几条只会走第 1 级）
    for (let index = 0; index < 10; index += 1) {
        const accountId = ['a', 'b', 'c'][index % 3];
        last = fuse.note({
            provider: 'p',
            model: 'm',
            accountId,
            decision: rateLimit(),
            now: T0 + Math.floor(index / 5) * 2 * HOUR + index * 1000,
            hasOtherEntry: always
        });
    }
    assert.equal(last.hits, 10);
    assert.equal(last.accounts, 3);
    assert.equal(last.level, 2);
});

test('窗口外的命中被剪掉：隔太久再撞重新从零数', () => {
    const fuse = createEntryFuse();
    const always = () => true;
    fuse.note({ provider: 'p', model: 'm', accountId: 'a', decision: rateLimit(), now: T0, hasOtherEntry: always });
    fuse.note({ provider: 'p', model: 'm', accountId: 'b', decision: rateLimit(), now: T0 + 1000, hasOtherEntry: always });
    const later = fuse.note({ provider: 'p', model: 'm', accountId: 'c', decision: rateLimit(), now: T0 + (ENTRY_FUSE_POLICY.windowSec + 60) * 1000, hasOtherEntry: always });
    assert.equal(later.hits, 1, '窗口外的两次不该继续算');
    assert.equal(later.level, 0);
});

test('计数按「渠道 × 模型」分开，snapshot 按命中数排序、reset 清空', () => {
    const fuse = createEntryFuse();
    const always = () => true;
    fuse.note({ provider: 'p', model: 'm1', accountId: 'a', decision: rateLimit(), now: T0, hasOtherEntry: always });
    fuse.note({ provider: 'p', model: 'm2', accountId: 'a', decision: rateLimit(), now: T0, hasOtherEntry: always });
    fuse.note({ provider: 'p', model: 'm2', accountId: 'b', decision: rateLimit(), now: T0, hasOtherEntry: always });
    fuse.note({ provider: 'q', model: 'm1', accountId: 'a', decision: rateLimit(), now: T0, hasOtherEntry: always });
    const rows = fuse.snapshot(T0);
    assert.equal(rows.length, 3);
    assert.equal(rows[0].model, 'm2');
    assert.equal(rows[0].hits, 2);
    assert.equal(rows[0].accounts, 2);
    fuse.reset();
    assert.equal(fuse.snapshot(T0).length, 0);
});

test('缺 provider / model 不计数', () => {
    const fuse = createEntryFuse();
    assert.equal(fuse.note({ model: 'm', decision: rateLimit(), now: T0 }).counted, false);
    assert.equal(fuse.note({ provider: 'p', decision: rateLimit(), now: T0 }).counted, false);
    assert.equal(fuse.note({ provider: 'p', model: 'm', decision: null, now: T0 }).counted, false);
});
