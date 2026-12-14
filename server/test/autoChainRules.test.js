import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAutoChainRules } from '../../shared/autoChainRules.js';

/** 一组最小可用输入：周期与开关都显式给，断言「页面显示的就是传进来的值」 */
function build(overrides = {}) {
    return buildAutoChainRules({
        sync: {
            modelPruneIntervalSec: 1800,
            modelPruneAuto: true,
            modelMaxPricePerM: 10,
            modelPruneKeep: ['qwen4-max'],
            modelPruneCustomMaxPerRun: 50,
            modelReasoningIntervalSec: 900,
            modelReasoningAuto: false,
            poolAutoIntervalSec: 600,
            poolAutoAdd: true,
            poolAutoMaxPerRun: 5,
            poolAutoExclude: ['hy4'],
            groupsIntervalSec: 30,
            ...(overrides.sync ?? {})
        },
        routing: {
            poolDeadMemberThreshold: 2,
            checkinMakeup: {
                enabled: false,
                boot: { startTime: '08:00' },
                sameChannelGapMinSec: 1800,
                sameChannelGapMaxSec: 3600,
                maxAttempts: 2,
                skipProviders: ['zcode-plugin']
            },
            gatewayReserve: { enabled: false, dailyAt: '04:10', providers: {} },
            ...(overrides.routing ?? {})
        },
        tasks: overrides.tasks ?? [],
        guardIntervalSec: 300
    });
}

test('目录覆盖 7 个自动写网关的任务，key 不重复', () => {
    const { cards } = build();
    const keys = cards.map(card => card.key);
    assert.deepEqual(keys, [
        'modelPrune',
        'modelReasoning',
        'poolAuto',
        'groupReconcile',
        'checkinGuard',
        'checkinMakeup',
        'reserve'
    ]);
    for (const card of cards) {
        assert.ok(card.label && card.summary, `${card.key} 必须有名字与一句话说明`);
        assert.ok(Array.isArray(card.rules) && card.rules.length > 0, `${card.key} 必须列出判定规则`);
        assert.ok(Array.isArray(card.writes) && card.writes.length > 0, `${card.key} 必须写清写哪个网关接口`);
    }
});

test('开关与周期照传进来的实时配置显示，不写死', () => {
    const { cards } = build();
    const reasoning = cards.find(card => card.key === 'modelReasoning');
    assert.equal(reasoning.enabled, false);
    assert.equal(reasoning.intervalSec, 900);
    assert.ok(reasoning.trigger.includes('15 分钟'), '15 分钟周期要按人话显示');
    const pool = cards.find(card => card.key === 'poolAuto');
    assert.ok(pool.trigger.includes('10 分钟'));
    assert.ok(pool.params.some(param => param.label === '排除名单' && param.value === 'hy4'));
});

test('任务台账按任务名合并最近一次运行，别家接入的同名行不算', () => {
    const at = 1765000000000;
    const { cards } = build({
        tasks: [
            { label: '模型启停清理', accessId: 'zcode2api', lastAt: at + 1, lastOk: false },
            { label: '模型启停清理', accessId: 'agent2api', lastAt: at, lastOk: true, lastDetail: '', running: false }
        ]
    });
    const prune = cards.find(card => card.key === 'modelPrune');
    assert.equal(prune.last.at, at);
    assert.equal(prune.last.ok, true);
    const guard = cards.find(card => card.key === 'checkinGuard');
    assert.equal(guard.last, null, '没有台账行时给 null，页面显示「还没有运行记录」');
});

test('签到 / 保留积分默认停用时显示关，且参数取 routing 现值', () => {
    const { cards } = build();
    const makeup = cards.find(card => card.key === 'checkinMakeup');
    assert.equal(makeup.enabled, false);
    assert.ok(makeup.params.some(param => param.label === '主轮起点' && param.value === '08:00'));
    const reserve = cards.find(card => card.key === 'reserve');
    assert.equal(reserve.enabled, false);
    assert.ok(reserve.trigger.includes('04:10'));
});

test('价格上限与死成员阈值变化会进规则文案', () => {
    const { cards } = build({ sync: { modelMaxPricePerM: 20 }, routing: { poolDeadMemberThreshold: 3 } });
    const prune = cards.find(card => card.key === 'modelPrune');
    assert.ok(prune.rules.some(rule => rule.cond.includes('20 元')));
    const groups = cards.find(card => card.key === 'groupReconcile');
    assert.ok(groups.rules.some(rule => rule.cond.includes('≥ 3 轮')));
});
