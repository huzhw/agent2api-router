import test from 'node:test';
import assert from 'node:assert/strict';
import { computeChannelOrders, compareChannelCandidates } from '../src/channelOrder.js';
import { createScheduler } from '../src/scheduler.js';
import { createChannelState } from '../src/channelState.js';

/**
 * 尝试顺序「本单口径」与跨档健康分越档的测试（2026-12-09 排序口径改造）：
 * - computeChannelOrders 的 canServe 参数：调度器按「本单可服务条目」取最小档，
 *   渠道家底（渠道内最小启用模型）不再代表它对单个请求的顺位；
 * - compareChannelCandidates 的跨档质量兜底：低档「有实测」且差距到阈值让高档先试，中性不让位；
 * - select 的 excludeEntries：channelIncompatible 失败后本单不再重撞同一条目。
 */

const isEnabled = () => true;

/** 造成员：规格档可调 */
function memberOf(provider, model, accountId, maxTier, extra = {}) {
    return {
        provider,
        model,
        accounts: [accountId],
        maxTier,
        gatewayOrder: 0,
        capabilities: { maxInputTokens: 1000000, maxOutputTokens: 300000, supportsToolCall: true },
        ...extra
    };
}

const poolOf = (id, members) => ({ id, name: id, members });

function accountOf(provider, id) {
    return {
        id,
        provider,
        enabled: true,
        hasCredentials: true,
        needsRelogin: false,
        expiresAt: 0,
        coolingUntil: 0
    };
}

function bodyOf(extra = {}) {
    return { model: 'pool-model', messages: [{ role: 'user', content: '你好' }], max_tokens: 16, ...extra };
}

function routingOf(extra = {}) {
    return {
        maxInFlightPerChannel: 2,
        switchLockSec: 20,
        estimateCharsPerToken: 1.5,
        defaultMaxTokens: 16000,
        tierUpgradeContext: 200000,
        useObservedMetrics: true,
        observedWeight: 1,
        observedMinSamples: 5,
        costMode: 'off',
        maxPricePerMTokens: 0,
        channelPriorityMode: 'capAsc',
        modelCapability: {},
        modelAliases: {},
        ...extra
    };
}

function setup({ members, routing = {}, metrics = null } = {}) {
    const config = { routing: routingOf(routing) };
    const channelState = createChannelState(config);
    const registry = {
        isModelEnabled: () => true,
        isAccountRoutable: () => true,
        hasAcctGroup: () => true,
        entryPricing: () => null,
        catalogPricing: () => ({ currency: 'cny', fxRate: null })
    };
    const scheduler = createScheduler({ config, channelState, registry, metrics });
    const pools = [poolOf('p1', members)];
    const accounts = members.map(item => accountOf(item.provider, item.accounts[0]));
    return { scheduler, channelState, pools, accounts };
}

/** 假实测指标：scoreOf 返回 { score, neutral } 或 null（没数据） */
function metricsOf(scores) {
    return { scoreOf: (provider, model) => scores[`${provider}|${model}`] ?? null };
}

test('尝试顺序：不传 canServe 保持渠道家底口径（各渠道取最小启用模型档）', () => {
    const pools = [
        poolOf('p1', [
            memberOf('a', 'tiny', 'acc-a1', 1),
            memberOf('a', 'big', 'acc-a1', 3),
            memberOf('b', 'mid', 'acc-b1', 2)
        ])
    ];
    const orders = computeChannelOrders(pools, isEnabled);
    assert.equal(orders.get('a').tier, 1, 'a 家底是 t1，顺位 1');
    assert.equal(orders.get('b').tier, 2, 'b 家底是 t2，顺位 2');
    assert.equal(orders.get('a').minTier, 1);
});

test('尝试顺序：canServe 过滤——本单只有高档条目可服务时按高档编顺位，不再占小档位的坑', () => {
    const pools = [
        poolOf('p1', [
            memberOf('a', 'tiny', 'acc-a1', 1),
            memberOf('a', 'big', 'acc-a1', 3),
            memberOf('b', 'mid', 'acc-b1', 2)
        ])
    ];
    // 本单要第 3 档：a 渠道只有 big(t3) 能接，b 渠道的 mid(t2) 接不了
    const canServe = (provider, member) => (Number(member.maxTier) || 0) >= 3;
    const orders = computeChannelOrders(pools, isEnabled, canServe);
    assert.equal(orders.get('a').tier, 1, 'a 按可服务的 big(t3) 编顺位');
    assert.equal(orders.get('a').minTier, 3, 'a 的最小档变成 t3，不再是家底的 t1');
    assert.equal(orders.get('b').tier, 2, 'b 没有可服务条目，排最后');
    assert.equal(orders.get('b').minTier, null);
});

test('调度器：请求要大档位时，靠小模型拿好家底的渠道不再压住高档渠道', () => {
    const { scheduler, pools, accounts } = setup({
        members: [
            memberOf('a', 'small', 'acc-a1', 1, { capabilities: { maxInputTokens: 300000, maxOutputTokens: 32000, supportsToolCall: true } }),
            memberOf('a', 'wanted', 'acc-a1', 6),
            memberOf('b', 'big', 'acc-b1', 6)
        ],
        routing: { modelCapability: { small: 50, wanted: 80, big: 90 }, tierOutputCap: 0 }
    });
    // 输出需求拉到 t6（20 万–30 万档；USAGE_TIERS 顶格输出 30 万，再大就匹配不到任何档）：
    // a 渠道的 small(t1) 接不了，只有 wanted(t6) 可服务；
    // 旧口径 a 靠家底 t1 占顺位 1 会先试，新口径 a、b 都按 t6 编同顺位，比模型评分后 b（90 分）先上
    const picked = scheduler.select({ pools, accounts, body: bodyOf({ max_tokens: 250000 }) });
    assert.equal(picked?.provider, 'b', '高档请求下家底顺位失效，按可服务条目编顺位后评分高的 b 先试');
    const tiers = (picked?.trace?.candidates ?? []).map(item => item.tier);
    assert.deepEqual(tiers, [1, 1], '两个渠道都只剩 t6 条目可服务，顺位并列 1');
});

test('调度器：excludeEntries 本单排除「渠道|模型」条目，同单不再重撞', () => {
    const { scheduler, pools, accounts } = setup({
        members: [
            memberOf('a', 'm1', 'acc-a1', 6),
            memberOf('b', 'm2', 'acc-b1', 6)
        ],
        routing: { modelCapability: { m1: 90, m2: 50 } }
    });
    // 无排除时评分高的 a 先选
    const plain = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(plain?.provider, 'a');
    // 本单已在 a|m1 上撞过渠道参数不兼容：跳过该条目，改选 b
    const picked = scheduler.select({
        pools,
        accounts,
        body: bodyOf(),
        excludeEntries: new Set(['a|m1'])
    });
    assert.equal(picked?.provider, 'b', '被本单排除的条目不再参与选路');
    const dropped = picked?.trace?.droppedMembers ?? [];
    assert.ok(
        dropped.some(item => item.provider === 'a' && item.model === 'm1' && item.reason === 'excludedThisRequest'),
        '淘汰原因记录 excludedThisRequest，换号审计能对上'
    );
});

test('跨档质量兜底：低档有实测且差距到阈值，高档先试', () => {
    const ctx = { mode: 'capAsc', useObserved: true, healthCrossTierGap: 30 };
    const low = { provider: 'low', tier: 1, capScore: 60, observedRank: 20, observedMeasured: true };
    const high = { provider: 'high', tier: 2, capScore: 60, observedRank: 85, observedMeasured: true };
    assert.ok(compareChannelCandidates(low, high, ctx) > 0, '低档实测 20 分让位给高档 85 分');
    assert.ok(compareChannelCandidates(high, low, ctx) < 0, '反向比较一致');
});

test('跨档质量兜底：低档是中性 / 无实测时不让位（保护新渠道）', () => {
    const ctx = { mode: 'capAsc', useObserved: true, healthCrossTierGap: 30 };
    const low = { provider: 'low', tier: 1, capScore: 60, observedRank: 50, observedMeasured: false };
    const high = { provider: 'high', tier: 2, capScore: 60, observedRank: 85, observedMeasured: true };
    assert.ok(compareChannelCandidates(low, high, ctx) < 0, '低档没有实测就不让位，仍按规格顺位先试');
});

test('跨档质量兜底：差距没到阈值不越档；阈值 0 关掉；capDesc 口径不受影响', () => {
    const low = { provider: 'low', tier: 1, capScore: 60, observedRank: 40, observedMeasured: true };
    const high = { provider: 'high', tier: 2, capScore: 60, observedRank: 60, observedMeasured: true };
    const gapCtx = { mode: 'capAsc', useObserved: true, healthCrossTierGap: 30 };
    assert.ok(compareChannelCandidates(low, high, gapCtx) < 0, '差 20 分不到 30 分阈值，仍按顺位');
    const offCtx = { mode: 'capAsc', useObserved: true, healthCrossTierGap: 0 };
    assert.ok(compareChannelCandidates(low, high, offCtx) < 0, '阈值 0 = 关掉越档');
    const descCtx = { mode: 'capDesc', useObserved: true, healthCrossTierGap: 30 };
    const badLow = { provider: 'low', tier: 1, capScore: 40, observedRank: 10, observedMeasured: true, poolOrder: 0 };
    const goodHigh = { provider: 'high', tier: 2, capScore: 90, observedRank: 90, observedMeasured: true, poolOrder: 1 };
    assert.ok(compareChannelCandidates(badLow, goodHigh, descCtx) > 0, 'capDesc 没有顺位键，直接按模型评分');
});

test('规格兜底键：明细行（带规格字段）同分时按规格档 / 上下文 / 输出从小到大；调度器候选没有这些字段不受影响', () => {
    const ctx = { mode: 'capAsc', useObserved: true };
    const rowBig = { provider: 'x', tier: 1, capScore: 50, observedRank: 50, official: 0, maxTier: 2, contextTokens: 1000000, outputTokens: 65536 };
    const rowSmall = { provider: 'y', tier: 1, capScore: 50, observedRank: 50, official: 0, maxTier: 1, contextTokens: 300000, outputTokens: 32768 };
    assert.ok(compareChannelCandidates(rowBig, rowSmall, ctx) > 0, '同顺位同分，小规格条目在前');
    // 调度器候选形状：没有规格字段，落到渠道名兜底
    const candA = { provider: 'a', tier: 1, capScore: 50, observedRank: 50, official: 0 };
    const candB = { provider: 'b', tier: 1, capScore: 50, observedRank: 50, official: 0 };
    assert.ok(compareChannelCandidates(candA, candB, ctx) < 0, '无规格字段的候选仍按渠道名兜底，行为不变');
});
