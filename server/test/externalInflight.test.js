import test from 'node:test';
import assert from 'node:assert/strict';
import { createExternalInflight } from '../src/externalInflight.js';
import { decideExternalInflight, targetOf } from '../../shared/externalInflight.js';
import { EXTERNAL_INFLIGHT_POLICY } from '../../shared/failureDurations.js';

/**
 * 外部并发闸：入口读数 → 发不发（纯判定），以及运行时的刷新 / 过期 / 被拒升级。
 */

// 2026-12-25：WorkBuddy 改由 Agent2API 网关的官方 workbuddy 插件接管，闸目标随之改名
const PROVIDER = 'workbuddy';

test('纯判定：发出去之后仍给其它调用方留够路数才放行', () => {
    // 上限 4、留 2 路：在飞 1 时发出去是 2，还剩 2 路 → 放行
    assert.equal(decideExternalInflight({ inflight: 1, maxConcurrent: 4 }, { reserve: 2 }), null);
    // 在飞 2 时发出去是 3，只剩 1 路 → 不发
    const blocked = decideExternalInflight({ inflight: 2, maxConcurrent: 4 }, { reserve: 2 });
    assert.ok(blocked);
    assert.match(blocked.reason, /进行中 2 \/ 上限 4/);
    // 不留路数：在飞 3 发出去是 4，正好到上限，入口按「在飞 >= 上限」拒，所以仍可发
    assert.equal(decideExternalInflight({ inflight: 3, maxConcurrent: 4 }, { reserve: 0 }), null);
    assert.ok(decideExternalInflight({ inflight: 4, maxConcurrent: 4 }, { reserve: 0 }));
});

test('纯判定：读数不完整一律放行，不拿缺数当满载', () => {
    assert.equal(decideExternalInflight(null), null);
    assert.equal(decideExternalInflight({}), null);
    assert.equal(decideExternalInflight({ inflight: 3 }), null);
    assert.equal(decideExternalInflight({ inflight: 'x', maxConcurrent: 4 }), null);
    assert.equal(decideExternalInflight({ inflight: 3, maxConcurrent: 0 }), null);
    // null / 空串不是 0：Number(null) === 0 会被算成「在飞 0」，上限小时反而误拦
    assert.equal(decideExternalInflight({ inflight: null, maxConcurrent: 1 }), null, '在飞未知不能当 0');
    assert.equal(decideExternalInflight({ inflight: '', maxConcurrent: 1 }), null, '在飞空串不能当 0');
    assert.equal(decideExternalInflight({ inflight: 0, maxConcurrent: null }), null, '上限未知不能当 0');
    assert.equal(decideExternalInflight({ inflight: 0, maxConcurrent: '' }), null, '上限空串不能当 0');
});

test('闸目标：只有登记的渠道受闸', () => {
    assert.equal(targetOf(PROVIDER)?.label, 'WorkBuddy 账号池（Agent2API 网关 · 官方 workbuddy 插件）');
    assert.equal(targetOf('trae'), null);
    assert.equal(targetOf(''), null);
});

/** 造一个可控的 fetch：按调用时的读数返回入口总览（返回体里故意带一个 key，验它不会被带出去） */
function fakeFetch(reading) {
    return async () => ({
        ok: true,
        json: async () => ({ inflight: reading.inflight, maxConcurrent: reading.maxConcurrent, key: 'SECRET-NOT-TO-LEAK', spill: {} })
    });
}

/** 等后台那一次刷新落地 */
async function settle() {
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
}

test('运行时：读到满载就拦，读到没满就放行', async () => {
    let reading = { inflight: 3, maxConcurrent: 4 };
    const gate = createExternalInflight({ config: {}, fetchImpl: () => fakeFetch(reading)() });
    await gate.refresh();
    assert.ok(gate.check(PROVIDER), '在飞 3 / 上限 4、留 2 路：应拦');

    reading = { inflight: 0, maxConcurrent: 4 };
    await gate.refresh();
    assert.equal(gate.check(PROVIDER), null, '在飞 0：应放行');

    assert.equal(gate.check('trae'), null, '没登记的渠道不拦');
    gate.stop();
});

test('运行时：没读数、读不到、读数过期都放行', async () => {
    const never = createExternalInflight({ config: {}, fetchImpl: async () => { throw new Error('连不上'); } });
    assert.equal(never.check(PROVIDER), null, '还没读过：放行');
    await never.refresh();
    assert.equal(never.check(PROVIDER), null, '读失败：放行');
    never.stop();

    let clock = 1_000_000;
    const stale = createExternalInflight({
        config: { externalInflight: { staleMs: 5000 } },
        fetchImpl: () => fakeFetch({ inflight: 3, maxConcurrent: 4 })(),
        now: () => clock
    });
    await stale.refresh();
    assert.ok(stale.check(PROVIDER), '刚读到：拦');
    clock += 5001;
    assert.equal(stale.check(PROVIDER), null, '读数过期：放行');
    stale.stop();
});

test('运行时：总开关关掉后不预检', async () => {
    const gate = createExternalInflight({
        config: { externalInflight: { enabled: false } },
        fetchImpl: () => fakeFetch({ inflight: 3, maxConcurrent: 4 })()
    });
    await gate.refresh();
    assert.equal(gate.check(PROVIDER), null);
    gate.stop();
});

test('运行时：被拒满窗口内规定次数才升级，升级后从头计', () => {
    const gate = createExternalInflight({ config: {} });
    let clock = 0;
    const step = 1000;
    const results = [];
    for (let index = 0; index < EXTERNAL_INFLIGHT_POLICY.escalateCount; index += 1) {
        results.push(gate.noteRejection(PROVIDER, clock));
        clock += step;
    }
    for (const result of results.slice(0, -1)) {
        assert.equal(result.escalated, false, '没撞满次数不升级');
    }
    assert.equal(results[results.length - 1].escalated, true, '撞满次数升级');

    // 升级后计数清零：紧跟着再来一次只是第 1 次，不升级
    assert.deepEqual(gate.noteRejection(PROVIDER, clock), { strikes: 1, escalated: false });

    // 窗口外的旧记录不算：隔一个窗口再来，重新从第 1 次数
    clock += EXTERNAL_INFLIGHT_POLICY.escalateWindowSec * 1000 + 1;
    assert.equal(gate.noteRejection(PROVIDER, clock).strikes, 1);
    assert.deepEqual(gate.noteRejection('trae', clock), { strikes: 0, escalated: false });
});

test('运行时：对外读数只带在飞 / 上限 / 时刻，不带入口返回的其它字段', async () => {
    const gate = createExternalInflight({
        config: {},
        fetchImpl: () => fakeFetch({ inflight: 3, maxConcurrent: 4 })()
    });
    await gate.refresh();
    const text = JSON.stringify(gate.status());
    assert.ok(!text.includes('SECRET-NOT-TO-LEAK'), '入口返回体里的其它字段不能外泄');
    const target = gate.status().targets.find(item => item.provider === PROVIDER);
    assert.equal(target.inflight, 3);
    assert.equal(target.maxConcurrent, 4);
    assert.equal(target.fresh, true);
    assert.equal(target.reserve, EXTERNAL_INFLIGHT_POLICY.reserve);
    gate.stop();
});

test('运行时：start 立即读一次并按间隔轮询，stop 后不再读', async () => {
    let calls = 0;
    const gate = createExternalInflight({
        config: { externalInflight: { refreshMs: 200 } },
        fetchImpl: async () => {
            calls += 1;
            return fakeFetch({ inflight: 0, maxConcurrent: 4 })();
        }
    });
    gate.start();
    await settle();
    assert.ok(calls >= 1, '启动后立即读过一次');
    await new Promise(resolve => setTimeout(resolve, 450));
    gate.stop();
    const afterStop = calls;
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(calls, afterStop, 'stop 之后不再读');
});
