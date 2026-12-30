import test from 'node:test';
import assert from 'node:assert/strict';
import { migratePublicModelId, normalizeRouting, parseSettingValue, normalizeChannelLimits } from '../src/routingStore.js';

/**
 * 配置归一化回归（2026-12-01）：
 * - 布尔值被当成「非字符串」丢回默认 true，实测健康分开关永远关不掉；
 * - 输入框清空送 null，Number(null) === 0 把空值存成 0，maxInFlight=0 会让路由假死；
 * - 并发 / 队列深度必须 >= 1，其它参数的 0 仍然合法（0 = 关掉 / 不限）。
 */

test('布尔配置：false 能存进去，字符串与垃圾值回落默认', () => {
    assert.equal(normalizeRouting({ useObservedMetrics: false }).useObservedMetrics, false);
    assert.equal(normalizeRouting({ switchTrace: false }).switchTrace, false);
    assert.equal(normalizeRouting({ useObservedMetrics: true }).useObservedMetrics, true);
    // 字符串 "false" 不是布尔：按没填处理，回落默认 true（不猜语义）
    assert.equal(normalizeRouting({ useObservedMetrics: 'false' }).useObservedMetrics, true);
});

test('数字配置：null / 空串按没填处理，回落默认值而不是 0', () => {
    assert.equal(normalizeRouting({ maxInFlightPerChannel: null }).maxInFlightPerChannel, 2);
    assert.equal(normalizeRouting({ maxInFlightPerChannel: '' }).maxInFlightPerChannel, 2);
    assert.equal(normalizeRouting({ queueTimeoutSec: null }).queueTimeoutSec, 45);
    assert.equal(normalizeRouting({ maxInFlightPerChannel: 'abc' }).maxInFlightPerChannel, 2);
});

test('数字配置：并发与队列深度下限 1，其它参数的 0 保持合法', () => {
    assert.equal(normalizeRouting({ maxInFlightPerChannel: 0 }).maxInFlightPerChannel, 1);
    assert.equal(normalizeRouting({ queueMaxDepthPerChannel: 0 }).queueMaxDepthPerChannel, 1);
    // 这些 0 是有意义的值（关锁 / 不封顶 / 不限价），不能被下限表误伤
    assert.equal(normalizeRouting({ switchLockSec: 0 }).switchLockSec, 0);
    assert.equal(normalizeRouting({ tierOutputCap: 0 }).tierOutputCap, 0);
    assert.equal(normalizeRouting({ maxPricePerMTokens: 0 }).maxPricePerMTokens, 0);
    assert.equal(normalizeRouting({ accountCooldownSec: 0 }).accountCooldownSec, 0);
});

test('数字配置：字符串数字照收', () => {
    assert.equal(normalizeRouting({ maxInFlightPerChannel: '3' }).maxInFlightPerChannel, 3);
    assert.equal(normalizeRouting({ queueTimeoutSec: '30' }).queueTimeoutSec, 30);
});

test('规格 id：自动补的 id 撞上已有 id 时递增后缀，不写重主键', () => {
    // 第 3 条空 id 会被补成 t3，但第 1 条已经占用了 t3：必须继续往后找
    const routing = normalizeRouting({
        tiers: [
            { id: 't3', label: 'a', context: 300000, output: 30000 },
            { id: 'x', label: 'b', context: 1000000, output: 30000 },
            { id: '', label: 'c', context: 1000000, output: 60000 }
        ]
    });
    const ids = routing.tiers.map(tier => tier.id);
    assert.equal(new Set(ids).size, ids.length, `id 必须互不相同：${ids.join(',')}`);
    assert.equal(ids[2], 't4');
});

test('人工无视觉名单：字符串数组去空去重，垃圾值回落空数组', () => {
    assert.deepEqual(
        normalizeRouting({ visionDisabledProviders: ['doubaowork', ' doubaowork ', '', 42, 'trae'] }).visionDisabledProviders,
        ['doubaowork', 'trae']
    );
    // 不是数组（字符串 / 对象 / null）一律当没填
    assert.deepEqual(normalizeRouting({ visionDisabledProviders: 'doubaowork' }).visionDisabledProviders, []);
    assert.deepEqual(normalizeRouting({}).visionDisabledProviders, []);
    // 图片屏蔽时长按数字收，空值回落默认 1 小时
    assert.equal(normalizeRouting({ visionBlockSec: 120 }).visionBlockSec, 120);
    assert.equal(normalizeRouting({ visionBlockSec: null }).visionBlockSec, 3600);
});

test('人工视觉三态与上下文上限：归一化成稳定形状', () => {
    const routing = normalizeRouting({
        visionEnabledProviders: ['a', 'a', '', 42],
        visionDisabledProviders: ['b', ' b '],
        contextLimits: { 'p|m1': 128000, 'p|m2': '160000', bad: 1, 'p|': 2, 'p|m3': -1, 'p|m4': 200000000 }
    });
    assert.deepEqual(routing.visionEnabledProviders, ['a']);
    assert.deepEqual(routing.visionDisabledProviders, ['b']);
    assert.deepEqual(routing.contextLimits, { 'p|m1': 128000, 'p|m2': 160000 });
});

test('保留积分配置：整块归一化（min/max 对调、非法丢弃、时刻回落）', () => {
    const routing = normalizeRouting({
        gatewayReserve: {
            enabled: true,
            dailyAt: '4:10',
            providers: {
                officeace: { min: 20, max: 10 },
                '': { min: 1, max: 2 },
                bad: 'x'
            }
        }
    });
    assert.equal(routing.gatewayReserve.enabled, true);
    // 时刻必须是 HH:MM；'4:10' 不是合法形状，回落默认 04:10
    assert.equal(routing.gatewayReserve.dailyAt, '04:10');
    assert.deepEqual(routing.gatewayReserve.providers, { officeace: { min: 10, max: 20 } });
});

test('对外模型 id：历史默认串迁移成空串（自动拼），自定义名不动', () => {
    // 两代历史默认（写死版本的长串 / 过渡通用名）都按「没自定义过」处理 → 空串 = 按池成员自动拼
    assert.equal(migratePublicModelId('Agent2API-dp4.1flash+glm5.3flash+m3.1flash-pool'), '');
    assert.equal(migratePublicModelId('Agent2API-pool'), '');
    // 用户自定义的名字原样保留
    assert.equal(migratePublicModelId('my-gateway'), 'my-gateway');
    assert.equal(migratePublicModelId(''), '');
    assert.equal(migratePublicModelId(undefined), undefined);
});

test('配置值读取：普通字符串原样返回，JSON 文本才解析', () => {
    // mysql2 对 JSON 列已解析：字符串标量（自定义模型 id / 名字）就是普通字符串，不能再 parse
    assert.equal(parseSettingValue('my-gateway'), 'my-gateway');
    assert.equal(parseSettingValue('queue'), 'queue');
    // 真 JSON 文本（对象 / 数组 / 带引号字符串）照旧解析
    assert.deepEqual(parseSettingValue('{"a":1}'), { a: 1 });
    assert.deepEqual(parseSettingValue('[1,2]'), [1, 2]);
    assert.equal(parseSettingValue('"my-gateway"'), 'my-gateway');
    // 对象 / 数字 / 布尔 / 空值原样返回
    assert.deepEqual(parseSettingValue({ a: 1 }), { a: 1 });
    assert.equal(parseSettingValue(45), 45);
    assert.equal(parseSettingValue(true), true);
    assert.equal(parseSettingValue(null), null);
    // 坏 JSON 文本仍按坏值处理（返回 null，调用方跳过）
    assert.equal(parseSettingValue('{bad'), null);
});

test('候选渠道名单：大小写归一、去空白去重；缺失回落空数组（不启用）', () => {
    const normalized = normalizeRouting({
        candidateProviders: [' ZCode ', 'zcode', 'ZCODE-PLUGIN', '']
    });
    assert.deepEqual(normalized.candidateProviders, ['zcode', 'zcode-plugin'], '小写去重去空');

    assert.deepEqual(normalizeRouting({}).candidateProviders, [], '没配 = 空名单（不启用候选梯队）');
    assert.deepEqual(normalizeRouting({ candidateProviders: 'not-an-array' }).candidateProviders, [], '非数组回落空');
    // 旧键兼容：老库只有 fallbackProviders（旧兜底语义），读出来要并到新键
    assert.deepEqual(
        normalizeRouting({ fallbackProviders: ['ZCode'] }).candidateProviders,
        ['zcode'],
        '旧键读兼容'
    );
});

test('候选 / 备选名单：归一化保留顺序（顺序 = 梯队内优先级）', () => {
    const normalized = normalizeRouting({
        candidateProviders: ['zcode', 'custom-bbb', 'custom-aaa'],
        backupProviders: ['custom-ccc', 'zcode']
    });
    assert.deepEqual(
        normalized.candidateProviders,
        ['zcode', 'custom-bbb', 'custom-aaa'],
        '候选名单保序（靠前先上场）'
    );
    assert.deepEqual(
        normalized.backupProviders,
        ['custom-ccc', 'zcode'],
        '备选名单保序'
    );
    // 去重仍生效，但不改变先后
    const deduped = normalizeRouting({ candidateProviders: ['zcode', 'ZCODE', 'custom-bbb'] });
    assert.deepEqual(deduped.candidateProviders, ['zcode', 'custom-bbb'], '去重且不乱序');
});

test('备选名单：缺失或非数组回落空数组（不启用备选梯队）', () => {
    assert.deepEqual(normalizeRouting({}).backupProviders, [], '没配 = 不启用备选梯队');
    assert.deepEqual(normalizeRouting({ backupProviders: 'not-an-array' }).backupProviders, [], '非数组回落空');
});

test('按族并发上限：归一化只留正整数、键小写去空白、非法值整条丢弃', () => {
    assert.deepEqual(
        normalizeChannelLimits({
            workbuddy: 1,
            ' Agent2API::ZWORK ': 3,
            'bad-zero': 0,
            'bad-too-big': 201,
            'bad-string': 'abc',
            'bad-float': 1.5,
            '': 2,
            'bad-null': null
        }),
        { workbuddy: 1, 'agent2api::zwork': 3 },
        '只留 [1,200] 内的整数；键小写去空白；空键 / 非法值丢弃'
    );
    // 非对象输入一律当空表（没配 = 跟随全局值）
    assert.deepEqual(normalizeChannelLimits(null), {});
    assert.deepEqual(normalizeChannelLimits('workbuddy:1'), {});
    assert.deepEqual(normalizeChannelLimits([1, 2]), {});
});

test('按族并发上限：normalizeRouting 保留合法覆盖，缺失时为空表', () => {
    assert.deepEqual(
        normalizeRouting({ channelLimits: { workbuddy: 1 } }).channelLimits,
        { workbuddy: 1 },
        '合法覆盖保留'
    );
    assert.deepEqual(
        normalizeRouting({}).channelLimits,
        {},
        '没配 = 空表 = 跟随全局 maxInFlightPerChannel'
    );
    // 全局值仍然独立归一（不因为新增覆盖键而失效）
    assert.equal(normalizeRouting({ maxInFlightPerChannel: 4, channelLimits: { workbuddy: 1 } }).maxInFlightPerChannel, 4);
});

test('推理参数去重白名单：归一为小写去重，缺省为空数组', () => {
    assert.deepEqual(normalizeRouting({}).reasoningDedupeProviders, []);
    assert.deepEqual(
        normalizeRouting({ reasoningDedupeProviders: [' AMD-Token-Factory ', 'amd-token-factory', '', 123] }).reasoningDedupeProviders,
        ['amd-token-factory']
    );
});
