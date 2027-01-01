import test from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../src/scheduler.js';
import { createChannelState } from '../src/channelState.js';
import { computeChannelOrders } from '../src/channelOrder.js';

/**
 * 选路测试：用假 registry + 真 channelState，只验本轮新加的过滤与排序键
 * （特性限制、模型排除、实测健康分、价格上限、成本比价）。
 */

/** 假 registry：目录相关全部放行，计价按传入的函数给 */
function createRegistry({ pricingOf = () => null } = {}) {
    return {
        isModelEnabled: () => true,
        isAccountRoutable: () => true,
        hasAcctGroup: () => true,
        entryPricing: (provider, model) => pricingOf(provider, model),
        catalogPricing: () => ({ currency: 'cny', fxRate: null })
    };
}

/** 造一条模型成员 */
function memberOf(provider, model, accountId, extra = {}) {
    return {
        provider,
        model,
        accounts: [accountId],
        maxTier: 6,
        gatewayOrder: 0,
        capabilities: {
            maxInputTokens: 1000000,
            maxOutputTokens: 300000,
            supportsToolCall: true
        },
        ...extra
    };
}

/** 造一个池 */
function poolOf(id, members) {
    return { id, name: id, members };
}

/** 假账号 */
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

/** 标准请求体 */
function bodyOf(extra = {}) {
    return { model: 'pool-model', messages: [{ role: 'user', content: '你好' }], max_tokens: 16, ...extra };
}

/** 默认路由配置 */
function routingOf(extra = {}) {
    return {
        maxInFlightPerChannel: 2,
        switchLockSec: 20,
        estimateCharsPerToken: 1.5,
        defaultMaxTokens: 16000,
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

/** 建一套 scheduler（pools 可给多组，渠道顺位按池下标算） */
function setup({ members, pools: poolDefs, routing = {}, metrics = null, pricingOf, externalInflight = null } = {}) {
    const config = { routing: routingOf(routing) };
    const channelState = createChannelState(config);
    const registry = createRegistry({ pricingOf });
    const scheduler = createScheduler({ config, channelState, registry, metrics, externalInflight });
    const groups = poolDefs ?? [members];
    const pools = groups.map((list, index) => poolOf(`p${index + 1}`, list));
    const accounts = groups.flat().map(item => accountOf(item.provider, item.accounts[0]));
    return { scheduler, channelState, pools, accounts };
}

test('特性限制：带工具的请求跳过该号，不带的照常用', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')]
    });
    channelState.blockFeature('a', 'acc1', 'tools', 60);

    const withTools = scheduler.select({
        pools,
        accounts,
        body: bodyOf({ tools: [{ type: 'function', function: { name: 'f' } }] })
    });
    assert.equal(withTools, null, '带工具应该没有候选');

    const withoutTools = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(withoutTools?.provider, 'a', '不带工具仍然可用');
});

test('号×模型排除：只跳过被排除的组合，同号其他模型、同渠道其他号照常', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1'), memberOf('a', 'm2', 'acc1'), memberOf('a', 'm1', 'acc2')]
    });
    // 只把 acc1 在 m1 上排除
    channelState.excludeAccountModel('a', 'acc1', 'm1', 3600, '403 号×模型权限受限');

    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    // m1 上还有 acc2 可用 → 条目 m1 仍可能被选中；关键是绝不会落到 acc1×m1
    if (picked?.model === 'm1') {
        assert.equal(picked.accountId, 'acc2', 'm1 上 acc1 被排除，只能选 acc2');
    } else {
        assert.equal(picked?.model, 'm2', 'm1 没有可用号时只能退到同号的其他模型');
        assert.equal(picked?.accountId, 'acc1', 'm2 没被排除，acc1 照常可用');
    }
});

test('号×模型排除：该组合是唯一选择时整条目不可用', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')]
    });
    channelState.excludeAccountModel('a', 'acc1', 'm1', 3600, '403 号×模型权限受限');
    assert.equal(scheduler.select({ pools, accounts, body: bodyOf() }), null, '唯一号被排除就没有候选');
});

test('工具门槛：目录声明不支持工具的条目，带工具请求跳过，不带工具照常用', () => {
    const capsWithoutTools = { maxInputTokens: 1000000, maxOutputTokens: 300000, supportsToolCall: false };
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1', { capabilities: capsWithoutTools })]
    });
    const withTools = scheduler.select({
        pools,
        accounts,
        body: bodyOf({ tools: [{ type: 'function', function: { name: 'f' } }] })
    });
    assert.equal(withTools, null, '目录不支持工具：带工具没有候选');

    const withoutTools = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(withoutTools?.provider, 'a', '不带工具仍然可用');
});

test('工具门槛：人工不支持名单整条渠道不接带工具请求，人工支持覆盖目录 false', () => {
    const capsWithoutTools = { maxInputTokens: 1000000, maxOutputTokens: 300000, supportsToolCall: false };
    const toolBody = bodyOf({ tools: [{ type: 'function', function: { name: 'f' } }] });

    const disabled = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: { toolDisabledProviders: ['a'] }
    });
    assert.equal(disabled.scheduler.select({ pools: disabled.pools, accounts: disabled.accounts, body: toolBody }), null,
        '人工不支持工具：带工具没有候选');
    assert.equal(disabled.scheduler.select({ pools: disabled.pools, accounts: disabled.accounts, body: bodyOf() })?.provider, 'a',
        '不带工具照常用');

    const enabled = setup({
        members: [memberOf('a', 'm1', 'acc1', { capabilities: capsWithoutTools })],
        routing: { toolEnabledProviders: ['a'] }
    });
    assert.equal(enabled.scheduler.select({ pools: enabled.pools, accounts: enabled.accounts, body: toolBody })?.provider, 'a',
        '人工支持工具覆盖目录 false');
});

test('模型条目排除：只影响被排除的那条', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1'), memberOf('a', 'm2', 'acc1')]
    });
    channelState.excludeModel('a', 'm1', 60);

    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.model, 'm2', '被排除的条目不该被选中');
});

test('实测健康分：数据好的渠道排在顺位前面', () => {
    const metrics = {
        scoreOf(provider) {
            if (provider === 'a') {
                return { score: 85, neutral: false, ttftMs: 800, successRate: 0.99, samples: 20 };
            }
            return { score: 30, neutral: false, ttftMs: 9000, successRate: 0.6, samples: 20 };
        }
    };
    const { scheduler, pools, accounts } = setup({
        pools: [[memberOf('b', 'm1', 'acc1')], [memberOf('a', 'm1', 'acc2')]],
        metrics
    });
    // b 在池 0（渠道顺位 0）本该优先；a 实测健康分高，应该反超
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, 'a');
});

test('实测健康分开关：关掉后同档并列，按渠道名候选', () => {
    const metrics = {
        scoreOf(provider) {
            if (provider === 'a') {
                return { score: 85, neutral: false, ttftMs: 800, successRate: 0.99, samples: 20 };
            }
            return { score: 30, neutral: false, ttftMs: 9000, successRate: 0.6, samples: 20 };
        }
    };
    const { scheduler, pools, accounts } = setup({
        pools: [[memberOf('b', 'm1', 'acc1')], [memberOf('a', 'm1', 'acc2')]],
        metrics,
        routing: { useObservedMetrics: false }
    });
    // 两个渠道能力同档（都没配模型评分 → 其他组），实测健康分也关掉了，最后按渠道名候选
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, 'a', '全平后按渠道名候选，选 a');
});

test('尝试顺序：渠道内最小模型的上下文/输出规格小的先试（capAsc 默认口径，编号从 1 起）', () => {
    const { scheduler, pools, accounts } = setup({
        members: [
            memberOf('a', 'm1', 'acc1', { maxTier: 1, capabilities: { maxInputTokens: 300000, maxOutputTokens: 32000, supportsToolCall: true } }),
            memberOf('b', 'm2', 'acc2', { maxTier: 6, capabilities: { maxInputTokens: 1000000, maxOutputTokens: 384000, supportsToolCall: true } })
        ],
        routing: { modelCapability: { m1: 72, m2: 90 } }
    });
    // a 规格小（t1 300K/32K，顺位 1），b 规格大（t6 1M/384K，顺位 2）：即使 b 评分更高，小规格的 a 仍先试
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, 'a', '小规格渠道先试');
    assert.equal(picked?.model, 'm1');
    assert.equal(picked?.trace?.candidates?.[0]?.tier, 1, '尝试顺序从 1 开始，不写 0');
    assert.equal(picked?.trace?.candidates?.[1]?.tier, 2);
});

test('尝试顺序：渠道有多个模型时按渠道内最小启用模型定序', () => {
    const { scheduler, pools, accounts } = setup({
        members: [
            memberOf('a', 'small', 'acc1', { maxTier: 4, capabilities: { maxInputTokens: 1000000, maxOutputTokens: 131072, supportsToolCall: true } }),
            memberOf('a', 'big', 'acc1', { maxTier: 6, capabilities: { maxInputTokens: 1000000, maxOutputTokens: 384000, supportsToolCall: true } }),
            memberOf('b', 'giant', 'acc2', { maxTier: 6, capabilities: { maxInputTokens: 1048576, maxOutputTokens: 1048576, supportsToolCall: true } })
        ],
        routing: { modelCapability: { small: 63.4, big: 77, giant: 45 } }
    });
    // a 渠道内最小模型是 t4（顺位 1），b 最小模型是 t6（顺位 2）→ a 排在 b 前面
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, 'a', '按渠道内最小模型规格排，a 在前');
    assert.equal(picked?.trace?.candidates?.[0]?.tier, 1);
    assert.equal(picked?.trace?.candidates?.[1]?.tier, 2);
});

test('渠道优先顺序：capDesc 退回老口径，不按规格分批直接按模型评分高的先选', () => {
    const { scheduler, pools, accounts } = setup({
        members: [
            memberOf('a', 'm1', 'acc1', { maxTier: 1, capabilities: { maxInputTokens: 300000, maxOutputTokens: 32000, supportsToolCall: true } }),
            memberOf('b', 'm2', 'acc2', { maxTier: 6, capabilities: { maxInputTokens: 1000000, maxOutputTokens: 384000, supportsToolCall: true } })
        ],
        routing: { modelCapability: { m1: 50, m2: 90 }, channelPriorityMode: 'capDesc' }
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, 'b', '老口径下模型评分高的先选');
});

test('尝试顺序：同规格档并列时模型评分高的先试，防低分模型插队', () => {
    const { scheduler, pools, accounts } = setup({
        members: [
            memberOf('a', 'm1', 'acc1', { maxTier: 6 }),
            memberOf('b', 'm2', 'acc2', { maxTier: 6 })
        ],
        routing: { modelCapability: { m1: 45, m2: 72 } }
    });
    // 两个渠道都是 t6（同顺位 1），模型评分高的 b（72 > 45）先试，避免低分模型按字母序抢先
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, 'b', '同规格档内模型评分高的先试');
});

test('尝试顺序：同规格档且同模型评分时实测健康分高的先试', () => {
    const metrics = {
        scoreOf(provider) {
            if (provider === 'a') {
                return { score: 85, neutral: false, ttftMs: 800, successRate: 0.99, samples: 20 };
            }
            return { score: 30, neutral: false, ttftMs: 9000, successRate: 0.6, samples: 20 };
        }
    };
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1'), memberOf('b', 'm2', 'acc2')],
        routing: { modelCapability: { m1: 60, m2: 60 } },
        metrics
    });
    // 两个渠道同规格（都是 t6）且同模型评分（60 分），实测健康分高的 a 先试
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, 'a', '同规格同分内按实测健康分');
});

test('尝试顺序：无规格信息（maxTier=0）的渠道垫底，停用模型不参与取最小', () => {
    const pools = [
        poolOf('p1', [
            memberOf('a', 'm-none', 'acc1', { maxTier: 0 }),
            memberOf('b', 'm-disabled-t1', 'acc2', { maxTier: 1 }),
            memberOf('b', 'm-enabled-t6', 'acc2', { maxTier: 6 }),
            memberOf('c', 'm-t3', 'acc3', { maxTier: 3 })
        ])
    ];
    const orders = computeChannelOrders(pools, (provider, model) => model !== 'm-disabled-t1');
    assert.equal(orders.get('c')?.tier, 1, '最小规格 t3 排第 1');
    assert.equal(orders.get('b')?.tier, 2, 'b 的 t1 已停用，按启用的 t6 排第 2');
    assert.equal(orders.get('a')?.tier, 3, '无规格信息的渠道垫底');
    assert.equal(orders.get('a')?.minTier, null);
});

test('价格上限：超过上限的条目直接不用', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: { maxPricePerMTokens: 10 },
        pricingOf: () => ({ priced: true, currency: 'cny', input: 100, output: 400, priceRate: null, inPeak: false })
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked, null, '每百万 250 超过上限 10，应该没有候选');
});

test('成本比价：同分时选便宜的（tiebreak）', () => {
    const pricing = (provider) => {
        if (provider === 'a') {
            return { priced: true, currency: 'cny', input: 10, output: 10, priceRate: null, inPeak: false };
        }
        return { priced: true, currency: 'cny', input: 5, output: 5, priceRate: null, inPeak: false };
    };
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1'), memberOf('b', 'm1', 'acc2')],
        routing: { costMode: 'tiebreak' },
        pricingOf: pricing
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, 'b', 'b 更便宜，同分应选 b');
});

test('成本模式关闭：不参与比价，按渠道名候选', () => {
    const pricing = (provider) => {
        if (provider === 'a') {
            return { priced: true, currency: 'cny', input: 10, output: 10, priceRate: null, inPeak: false };
        }
        return { priced: true, currency: 'cny', input: 5, output: 5, priceRate: null, inPeak: false };
    };
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1'), memberOf('b', 'm1', 'acc2')],
        routing: { costMode: 'off' },
        pricingOf: pricing
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, 'a', '成本关闭时按渠道名候选');
});

/**
 * 档位需求：
 * 客户端声明的 max_tokens 是上限不是需求——ZCode 每条都照 /v1/models 广告的 300K 回填，
 * 拿它定档会把 maxTier<6 的成员全部挡掉；输出需求改用同会话上一单返回的 completion_tokens。
 * 定稿公式：需求 = min(客户端声明, 上一单返回 completion_tokens, tierOutputCap, 对外最大输出)。
 */

test('档位需求：声明 300K + 上一单返回 completion_tokens 1.7 万 → 按返回数算，落 t1', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: { tierOutputCap: 64000 }
    });
    const picked = scheduler.select({
        pools,
        accounts,
        body: bodyOf({ max_tokens: 300000 }),
        contextSample: { promptTokens: 1000, completionTokens: 17773, totalTokens: 18773, estimate: 1000 }
    });
    assert.equal(picked.outputPlan.source, 'usage', '上一单返回数比声明和封顶都小，应取返回数');
    assert.equal(picked.outputTokens, 17773, '需求 = 上一单 completion_tokens');
    assert.equal(picked.tier?.id, 't1', '17773 落在 t1（≤3 万）');
});

test('档位需求：不再看全池所有模型的最高 P95，只看本会话上一单返回数', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: { tierOutputCap: 64000 },
        metrics: {
            scoreOf: () => ({ score: 50, neutral: true, ttftMs: null, successRate: null, samples: 0 }),
            outputP95Of: () => 200000
        }
    });
    const picked = scheduler.select({
        pools,
        accounts,
        body: bodyOf({ max_tokens: 300000 }),
        contextSample: { promptTokens: 1000, completionTokens: 3200, totalTokens: 4200, estimate: 1000 }
    });
    assert.equal(picked.outputPlan.source, 'usage');
    assert.equal(picked.outputTokens, 3200, '全池 P95 再高也不影响本单');
    assert.equal(picked.tier?.id, 't1');
});

test('档位需求：声明 300K 但没有上一单样本 → 按封顶 64000 落 t4', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: { tierOutputCap: 64000 }
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf({ max_tokens: 300000 }) });
    assert.equal(picked.outputPlan.source, 'cap', '没有返回数时封顶说了算');
    assert.equal(picked.outputTokens, 64000);
    assert.equal(picked.tier?.id, 't4', '64000 落在 t4（t3 上限 6 万）');
});

test('档位需求：客户端声明比上一单返回小 → 以声明为准（不硬塞大规格）', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: { tierOutputCap: 64000 }
    });
    const picked = scheduler.select({
        pools,
        accounts,
        body: bodyOf({ max_tokens: 5000 }),
        contextSample: { promptTokens: 1000, completionTokens: 17773, totalTokens: 18773, estimate: 1000 }
    });
    assert.equal(picked.outputPlan.source, 'declared');
    assert.equal(picked.outputTokens, 5000);
    assert.equal(picked.tier?.id, 't1');
});

test('档位需求：封顶关掉（0）+ 声明 25 万 → 真长输出该升照升，落 t6', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: { tierOutputCap: 0 }
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf({ max_tokens: 250000 }) });
    assert.equal(picked.outputPlan.cap, null, '封顶关掉时不记 cap');
    assert.equal(picked.outputTokens, 250000);
    assert.equal(picked.tier?.id, 't6');
});

test('档位需求：上一单返回数被极端值顶高时，封顶压住（不冲 t5/t6）', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: { tierOutputCap: 64000 }
    });
    const picked = scheduler.select({
        pools,
        accounts,
        body: bodyOf({ max_tokens: 300000 }),
        contextSample: { promptTokens: 1000, completionTokens: 200000, totalTokens: 201000, estimate: 1000 }
    });
    assert.equal(picked.outputTokens, 64000, '上一单返回 20 万，被 6.4 万封顶压住');
    assert.equal(picked.outputPlan.source, 'cap');
    assert.equal(picked.tier?.id, 't4');
});

test('档位需求：小规格成员在低档需求下重新进候选', () => {
    // a 只有 t3 能力（6.4 万输出），b 是 t6（30 万）
    const { scheduler, pools, accounts } = setup({
        members: [
            memberOf('a', 'small', 'acc1', { maxTier: 3, capabilities: { maxInputTokens: 1000000, maxOutputTokens: 64000, supportsToolCall: true } }),
            memberOf('b', 'big', 'acc2')
        ],
        routing: { tierOutputCap: 64000 }
    });
    // 声明 300K 但上一单只吐了 1.7 万 → 两档成员都能接；a 顺位更前（小能力渠道先试）
    const picked = scheduler.select({
        pools,
        accounts,
        body: bodyOf({ max_tokens: 300000 }),
        contextSample: { promptTokens: 1000, completionTokens: 17773, totalTokens: 18773, estimate: 1000 }
    });
    assert.ok(picked, '低档需求下不该没有候选');
    assert.equal(picked.tier?.id, 't1');
});

/**
 * 换号原因回归（2026-12-01）：
 * 条目下所有号都被门卫挡住时，原来直接 continue，门卫原因没记进 activeGateBlocks，
 * 换号事件只能回落成 notInEntry（「旧号不在本轮服务范围内」），审计看到的不是真因。
 */
test('换号原因：条目下所有号都卡门卫时，仍记录真实门卫原因', () => {
    // 渠道 a 两个条目：m1 只挂 acc1（活跃号），m2 挂 acc2。
    // acc1 冷却 → m1 的号全被挡（旧代码在这里 continue，门卫原因丢了）；
    // 渠道靠 m2 还能换号，换号原因应从 activeGateBlocks 拿到 localCooldown，而不是 notInEntry。
    const { scheduler, channelState, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1'), memberOf('a', 'm2', 'acc2')],
        // 关掉激活锁：否则 activate 后 switchLockSec 窗口内不允许换号，测不到换号原因
        routing: { switchLockSec: 0 }
    });
    channelState.activate('a', 'acc1');
    channelState.cooldownAccount('a', 'acc1', 600);

    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, 'a');
    assert.equal(picked?.score, 2, '活跃号不可用应走换号档');
    assert.equal(picked?.switchInfo?.reason, 'localCooldown', `换号原因应是 localCooldown，实际：${picked?.switchInfo?.reason}`);
});

test('上下文估算：tools 定义与 tool_calls 参数计入上下文', () => {
    const { scheduler } = setup({ members: [memberOf('a', 'm1', 'acc1')] });
    const plain = scheduler.estimateContextTokens({ messages: [{ role: 'user', content: 'hi' }] });
    const withTools = scheduler.estimateContextTokens({
        messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'search', arguments: '{"q":"' + 'x'.repeat(3000) + '"}' } }] }
        ],
        tools: [{ type: 'function', function: { name: 'search', parameters: { type: 'object' } } }]
    });
    assert.ok(withTools > plain * 10, `带工具的估算应显著变大：plain=${plain} withTools=${withTools}`);
});

/**
 * 视觉门槛（2026-12-01）：
 * 带图请求只走「目录有视觉 + 不在人工名单 + 没被运行时屏蔽」的条目；
 * 纯文本请求不看这三项，无视觉渠道照常接活。
 */
const VISION_CAPS = { maxInputTokens: 1000000, maxOutputTokens: 300000, supportsToolCall: true, supportsImages: true };
const BLIND_CAPS = { ...VISION_CAPS, supportsImages: false };

/** 带一张图的请求体（走 image_url 写法，与 ZCode 实际发的一致） */
function imageBodyOf() {
    return bodyOf({
        messages: [{
            role: 'user',
            content: [
                { type: 'text', text: '这张图是什么？' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
            ]
        }]
    });
}

test('视觉门槛：唯一渠道无视觉时带图请求没候选，纯文本照常', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('textonly', 'm1', 'acc1', { capabilities: BLIND_CAPS })]
    });
    assert.equal(scheduler.select({ pools, accounts, body: imageBodyOf() }), null, '无视觉渠道不该接带图请求');
    assert.equal(scheduler.select({ pools, accounts, body: bodyOf() })?.provider, 'textonly', '纯文本请求不受影响');
});

test('视觉门槛：有视觉的渠道接走带图请求，无视觉渠道被跳过', () => {
    const { scheduler, pools, accounts } = setup({
        pools: [
            [memberOf('blind', 'm1', 'acc1', { capabilities: BLIND_CAPS })],
            [memberOf('vision', 'm1', 'acc2', { capabilities: VISION_CAPS })]
        ]
    });
    assert.equal(scheduler.select({ pools, accounts, body: imageBodyOf() })?.provider, 'vision');
});

test('视觉门槛：运行时图片屏蔽只挡带图请求', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        members: [memberOf('vision', 'm1', 'acc1', { capabilities: VISION_CAPS })]
    });
    channelState.blockVision('vision', 'm1', 60, '图片上传失败');
    assert.equal(scheduler.select({ pools, accounts, body: imageBodyOf() }), null);
    assert.equal(scheduler.select({ pools, accounts, body: bodyOf() })?.provider, 'vision', '纯文本请求照常');
});

test('视觉门槛：人工无视觉名单按渠道整条跳过（只挡带图）', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('vision', 'm1', 'acc1', { capabilities: VISION_CAPS })],
        routing: { visionDisabledProviders: ['vision'] }
    });
    assert.equal(scheduler.select({ pools, accounts, body: imageBodyOf() }), null);
    assert.equal(scheduler.select({ pools, accounts, body: bodyOf() })?.provider, 'vision', '纯文本请求照常');
});

/**
 * 上下文上限（2026-12-02）：失败学到的「该条目装不下这么大的请求」。
 * 只跳过超限请求，小请求照常用。
 */
test('上下文上限：超限请求跳过该条目，小请求照常', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')]
    });
    channelState.capContext('a', 'm1', 100000, 3600, '参数不兼容');
    // 普通小请求（约 13 token）照常
    assert.equal(scheduler.select({ pools, accounts, body: bodyOf() })?.provider, 'a');
    // 20 万字符 → 估算约 13.3 万 token，超过上限
    const big = bodyOf({ messages: [{ role: 'user', content: 'x'.repeat(200000) }] });
    assert.equal(scheduler.select({ pools, accounts, body: big }), null);
});

/**
 * 人工列（2026-12-02）：视觉三态（有 / 无 / 跟随）与上下文人工上限。
 * 生效顺序：运行时失败 > 人工 > 目录默认。
 */
test('视觉人工：强制有视觉覆盖目录 false，运行时屏蔽仍然优先', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1', { capabilities: BLIND_CAPS })],
        routing: { visionEnabledProviders: ['a'] }
    });
    assert.equal(scheduler.select({ pools, accounts, body: imageBodyOf() })?.provider, 'a', '人工标有视觉应覆盖目录 false');
    channelState.blockVision('a', 'm1', 60, '图片上传失败');
    assert.equal(scheduler.select({ pools, accounts, body: imageBodyOf() }), null, '运行时失败优先于人工');
});

test('视觉人工：强制无视觉即使目录说有也不接图', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1', { capabilities: VISION_CAPS })],
        routing: { visionDisabledProviders: ['a'] }
    });
    assert.equal(scheduler.select({ pools, accounts, body: imageBodyOf() }), null);
    assert.equal(scheduler.select({ pools, accounts, body: bodyOf() })?.provider, 'a', '纯文本照常');
});

test('上下文人工上限：超过标注上限的请求跳过，小请求照常', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: { contextLimits: { 'a|m1': 50000 } }
    });
    assert.equal(scheduler.select({ pools, accounts, body: bodyOf() })?.provider, 'a');
    // 10 万字符 → 估算约 6.7 万 token，超过人工上限 5 万
    const big = bodyOf({ messages: [{ role: 'user', content: 'x'.repeat(100000) }] });
    assert.equal(scheduler.select({ pools, accounts, body: big }), null);
});

test('上下文上限：人工与自动取更小的那个', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: { contextLimits: { 'a|m1': 60000 } }
    });
    channelState.capContext('a', 'm1', 30000, 3600, '参数不兼容');
    // 6 万字符 → 约 4 万 token：小于人工 6 万、大于自动 3 万 → 跳过
    const body = bodyOf({ messages: [{ role: 'user', content: 'x'.repeat(60000) }] });
    assert.equal(scheduler.select({ pools, accounts, body }), null);
});

test('外部并发闸：入口满载的渠道被跳过并记淘汰原因，换下一条渠道', () => {
    // 闸说 a 的上游入口满了：a 不发，b 照常用
    const externalInflight = {
        check: (provider) => (provider === 'a' ? { reason: '入口在飞 3 / 上限 4，本路由要给其它调用方留 2 路' } : null)
    };
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1'), memberOf('b', 'm1', 'acc2')],
        externalInflight
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, 'b', '入口满载的渠道不该被选中');
    const rejected = picked.trace.rejected.find(item => item.provider === 'a');
    assert.equal(rejected?.reason, 'externalInflightFull');
    assert.match(rejected?.detail ?? '', /在飞 3 \/ 上限 4/);
});

test('外部并发闸：入口没满时照常选中，闸放行不影响其它淘汰条件', () => {
    const externalInflight = { check: () => null };
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        externalInflight
    });
    assert.equal(scheduler.select({ pools, accounts, body: bodyOf() })?.provider, 'a');
    // 闸放行不代表绕过本侧并发上限：在飞满了照样拦（上限 2，占满两格）
    const only = setup({ members: [memberOf('a', 'm1', 'acc1')], externalInflight });
    only.channelState.tryAcquire('a', 2);
    only.channelState.tryAcquire('a', 2);
    assert.equal(only.scheduler.select({ pools: only.pools, accounts: only.accounts, body: bodyOf() }), null);
});

test('本单排除：被网关限制器拦下的号，下次选路跳过它、换同渠道别的号', () => {
    // 同一渠道两个号：acc1 还有额度、acc2 已归零被网关拦
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1'), memberOf('a', 'm1', 'acc2')]
    });
    const first = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.ok(first, '第一次能选中');
    const blocked = first.accountId;
    const other = blocked === 'acc1' ? 'acc2' : 'acc1';

    // 模拟网关回 503「所有启用中的账号都被限制器拦下」后，本单记住这个号
    const exclude = new Set([`a|${blocked}`]);
    const second = scheduler.select({ pools, accounts, body: bodyOf(), exclude });
    assert.equal(second?.provider, 'a', '渠道没坏，仍在这条渠道上选');
    assert.equal(second?.accountId, other, '必须换到同渠道另一个号，不能重打被拦的号');
});

test('本单排除：同渠道唯一号被拦后整条渠道让开，换到下一条渠道', () => {
    const { scheduler, pools, accounts } = setup({
        pools: [
            [memberOf('a', 'm1', 'acc1')],
            [memberOf('b', 'm1', 'acc2')]
        ]
    });
    const exclude = new Set(['a|acc1']);
    const picked = scheduler.select({ pools, accounts, body: bodyOf(), exclude });
    assert.equal(picked?.provider, 'b', 'a 的唯一号被排除，应整条渠道跳过');
    // 唯一号被排除是成员级淘汰（整条目没有可用号），原因记在 droppedMembers
    const dropped = picked.trace.droppedMembers.find(item => item.provider === 'a');
    assert.equal(dropped?.reason, 'noUsableAccount');
    assert.equal(dropped?.blocks?.[0]?.reason, 'excludedThisRequest');
});

test('本单排除：活跃号被拦时按换号处理（score=2），不是死守活跃号', () => {
    // 换号锁配 0：activate 之后立刻允许换号，才能单独验「排除活跃号 → 走换号路径」
    const { scheduler, channelState, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1'), memberOf('a', 'm1', 'acc2')],
        routing: { switchLockSec: 0 }
    });
    channelState.activate('a', 'acc1');
    const picked = scheduler.select({
        pools,
        accounts,
        body: bodyOf(),
        exclude: new Set(['a|acc1'])
    });
    assert.equal(picked?.provider, 'a');
    assert.equal(picked?.accountId, 'acc2', '活跃号被排除后必须换到另一个号');
    assert.equal(picked?.score, 2, '旧活跃号被排除要走换号路径');
    assert.equal(picked?.switchInfo?.reason, 'excludedThisRequest', '换号原因要能回放');
});

test('换号锁优先级最高（02-15）：区间限制停选也不等锁以外的任何例外，锁期内一律不换号', () => {
    const make = (lastError, switchLockSec, extraAccountFields = {}) => {
        const config = { routing: routingOf({ switchLockSec }) };
        const channelState = createChannelState(config);
        const registry = {
            isModelEnabled: () => true,
            isAccountRoutable: (account) => account.id !== 'acc1',
            hasAcctGroup: () => true,
            entryPricing: () => null,
            catalogPricing: () => ({ currency: 'cny', fxRate: null })
        };
        const scheduler = createScheduler({ config, channelState, registry });
        const member = memberOf('a', 'm1', 'acc1');
        member.accounts = ['acc1', 'acc2'];
        const pools = [poolOf('p1', [member])];
        const accounts = [
            { ...accountOf('a', 'acc1'), lastError, ...extraAccountFields },
            accountOf('a', 'acc2')
        ];
        channelState.activate('a', 'acc1');
        return { scheduler, pools, accounts, channelState };
    };

    // 1. 区间限制停选（balanceRange.blocked）+ 换号锁 900 秒未到期：不换号，本渠道按 switchLocked 淘汰
    const lockedRange = make('balanceRange', 900, {
        limitedReason: 'balanceRange',
        balanceRange: { blocked: true, armed: false }
    });
    assert.equal(
        lockedRange.scheduler.select({ pools: lockedRange.pools, accounts: lockedRange.accounts, body: bodyOf() }),
        null,
        '区间停选在换号锁期内同样不换号'
    );
    assert.equal(lockedRange.channelState.stateOf('a').activeAccountId, 'acc1', '活跃号保持原号不被切走');

    // 2. 只读探测与真实选路同一口径：锁期内同样判 switchLocked，且不改活跃号与锁
    const probeResult = lockedRange.scheduler.select({
        pools: lockedRange.pools,
        accounts: lockedRange.accounts,
        body: bodyOf(),
        probe: true
    });
    assert.equal(probeResult.available, 0, '探测模式下锁期内同样选不中该渠道');
    assert.ok(probeResult.rejected.some(item => item.reason === 'switchLocked'), '探测淘汰原因应含 switchLocked');
    assert.equal(lockedRange.channelState.stateOf('a').activeAccountId, 'acc1', '探测不得改动活跃号');

    // 3. 其它受限原因（余额受限等）在锁期内一样不换号
    const lockedOther = make('balance', 900);
    assert.equal(
        lockedOther.scheduler.select({ pools: lockedOther.pools, accounts: lockedOther.accounts, body: bodyOf() }),
        null,
        '其它原因（余额受限等）同样按原口径等换号锁'
    );

    // 4. 换号锁到期（0 秒）后：区间停选正常换到 acc2，原因记 notRoutable
    const unlockedRange = make('balanceRange', 0, {
        limitedReason: 'balanceRange',
        balanceRange: { blocked: true, armed: false }
    });
    const rangePick = unlockedRange.scheduler.select({
        pools: unlockedRange.pools,
        accounts: unlockedRange.accounts,
        body: bodyOf()
    });
    assert.ok(rangePick);
    assert.equal(rangePick.provider, 'a');
    assert.equal(rangePick.accountId, 'acc2');
    assert.equal(rangePick.score, 2);
    assert.ok(rangePick.switchInfo, '换号结果应带 switchInfo');
    assert.equal(rangePick.switchInfo.reason, 'notRoutable');
});

test('单号日调用上限门卫：被 dailyLimit 拦下的号记原因码 dailyCallLimit，且不放宽换号锁', () => {
    const makeScheduler = (switchLockSec) => {
        const config = { routing: routingOf({ switchLockSec }) };
        const channelState = createChannelState(config);
        const registry = {
            isModelEnabled: () => true,
            isAccountRoutable: (account) => {
                if (account.dailyLimit && account.dailyLimit.blocked === true) {
                    return false;
                }
                return true;
            },
            hasAcctGroup: () => true,
            entryPricing: () => null,
            catalogPricing: () => ({ currency: 'cny', fxRate: null })
        };
        return { scheduler: createScheduler({ config, channelState, registry }), channelState };
    };
    const dailyBlockedAcc = {
        ...accountOf('a', 'acc1'),
        limitedReason: 'dailyCallLimit',
        dailyLimit: { active: true, blocked: true, count: 100, maxPerDay: 100 }
    };

    // 1. 渠道 a 唯一号达日上限，渠道 b 可接：换到 b，且 trace.droppedMembers 里记到 acc1 的 dailyCallLimit
    const first = makeScheduler(0);
    const memberA = memberOf('a', 'm1', 'acc1');
    memberA.accounts = ['acc1'];
    const memberB = memberOf('b', 'm1', 'acc2');
    memberB.accounts = ['acc2'];
    const pickedB = first.scheduler.select({
        pools: [poolOf('p1', [memberA]), poolOf('p2', [memberB])],
        accounts: [dailyBlockedAcc, accountOf('b', 'acc2')],
        body: bodyOf()
    });
    assert.ok(pickedB, 'a 达日上限后 b 应能接上');
    assert.equal(pickedB.provider, 'b');
    const traceDrops = pickedB.trace ? pickedB.trace.droppedMembers : [];
    const memberDrop = traceDrops.find(item => item.provider === 'a' && item.reason === 'noUsableAccount');
    assert.ok(memberDrop, 'a 的唯一条目应因 noUsableAccount 进 droppedMembers');
    const blockHit = (memberDrop.blocks || []).find(b => b.accountId === 'acc1');
    assert.ok(blockHit, 'blocks 里必须带 acc1');
    assert.equal(blockHit.reason, 'dailyCallLimit');
    assert.equal(blockHit.dailyLimitBlocked, true);
    assert.equal(blockHit.balanceRangeBlocked, false, '日预算不能标成区间限制');

    // 2. 活跃号 acc1 达日上限、同渠道还有 acc2：换号锁 900 秒时同样严格等锁（02-15）
    const locked = makeScheduler(900);
    const memberBoth = memberOf('a', 'm1', 'acc1');
    memberBoth.accounts = ['acc1', 'acc2'];
    const accountsBoth = [dailyBlockedAcc, accountOf('a', 'acc2')];
    locked.channelState.activate('a', 'acc1');
    const lockedPick = locked.scheduler.select({
        pools: [poolOf('p1', [memberBoth])],
        accounts: accountsBoth,
        body: bodyOf()
    });
    assert.equal(lockedPick, null, '日预算到顶不放宽换号锁，锁期内不直接换号');

    // 3. 换号锁到期（0 秒）后换到 acc2，换号原因记 dailyCallLimit
    const unlocked = makeScheduler(0);
    unlocked.channelState.activate('a', 'acc1');
    const switchPick = unlocked.scheduler.select({
        pools: [poolOf('p1', [memberBoth])],
        accounts: accountsBoth,
        body: bodyOf()
    });
    assert.ok(switchPick);
    assert.equal(switchPick.accountId, 'acc2');
    assert.equal('switchBypassLock' in switchPick, false, '选路结果不再携带任何绕锁字段');
    assert.equal(switchPick.switchInfo && switchPick.switchInfo.reason, 'dailyCallLimit');
});

test('限制器按模型拦下：只跳过该组合，同号其他模型照常', () => {
    // ZCode 形状：同一渠道同一号，GLM-5.3-Flash 额度用尽被网关拦，GLM-5.4 照常
    const blocked = new Map([['acc1', new Set(['m1'])]]);
    const registry = {
        isModelEnabled: () => true,
        isAccountRoutable: () => true,
        hasAcctGroup: () => true,
        entryPricing: () => null,
        catalogPricing: () => ({ currency: 'cny', fxRate: null }),
        isAccountModelBlocked: (accountId, model) => blocked.get(accountId)?.has(model) === true
    };
    const config = { routing: routingOf() };
    const channelState = createChannelState(config);
    const scheduler = createScheduler({ config, channelState, registry });
    const members = [memberOf('a', 'm1', 'acc1'), memberOf('a', 'm2', 'acc1')];
    const pools = [poolOf('p1', members)];
    const accounts = members.map(item => accountOf(item.provider, item.accounts[0]));

    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.model, 'm2', 'm1 被限制器拦下，只能落到同号的其他模型');
    assert.equal(picked?.accountId, 'acc1', '号本身没坏，仍然可用');
});

test('限制器按模型拦下：整个渠道所有模型都被拦时，渠道让开', () => {
    const blocked = new Map([['acc1', new Set(['m1', 'm2'])]]);
    const registry = {
        isModelEnabled: () => true,
        isAccountRoutable: () => true,
        hasAcctGroup: () => true,
        entryPricing: () => null,
        catalogPricing: () => ({ currency: 'cny', fxRate: null }),
        isAccountModelBlocked: (accountId, model) => blocked.get(accountId)?.has(model) === true
    };
    const config = { routing: routingOf() };
    const channelState = createChannelState(config);
    const scheduler = createScheduler({ config, channelState, registry });
    const pools = [poolOf('p1', [memberOf('a', 'm1', 'acc1'), memberOf('a', 'm2', 'acc1')])];
    const accounts = [accountOf('a', 'acc1')];

    assert.equal(scheduler.select({ pools, accounts, body: bodyOf() }), null, '没有能接的组合就该让开');
});

test('限制器按模型拦下：registry 没这个方法时照常放行（向后兼容）', () => {
    // 老调用方 / 单测里的假 registry 不提供 isAccountModelBlocked
    const { scheduler, pools, accounts } = setup({ members: [memberOf('a', 'm1', 'acc1')] });
    assert.equal(scheduler.select({ pools, accounts, body: bodyOf() })?.provider, 'a');
});

/**
 * 零额度 / 限制器拦下换号原因码（`02-16`）：
 * 这两种原因要能从统一 notRoutable 里分出来，proxy 据此把换号锁加到至少 1 小时；
 * 区间攒分、保留积分线不能误标。
 */
test('换号原因细分：零额度与限制器命中单独记码，区间 / 保留线仍记 notRoutable', () => {
    const make = ({ accountExtra = {}, modelBlocked = null, switchLockSec = 0 }) => {
        const config = { routing: routingOf({ switchLockSec }) };
        const channelState = createChannelState(config);
        const registry = {
            isModelEnabled: () => true,
            isAccountRoutable: (account) => {
                if (account.id === 'acc1' && !modelBlocked) {
                    return false;
                }
                return true;
            },
            hasAcctGroup: () => true,
            entryPricing: () => null,
            catalogPricing: () => ({ currency: 'cny', fxRate: null }),
            isAccountModelBlocked: (accountId) => modelBlocked !== null && accountId === modelBlocked
        };
        const member = memberOf('a', 'm1', 'acc1');
        member.accounts = ['acc1', 'acc2'];
        const pools = [poolOf('p1', [member])];
        const accounts = [
            { ...accountOf('a', 'acc1'), ...accountExtra },
            accountOf('a', 'acc2')
        ];
        channelState.activate('a', 'acc1');
        return { scheduler: createScheduler({ config, channelState, registry }), pools, accounts, channelState };
    };

    const zeroBySignal = make({ accountExtra: { blockedSource: 'zero' } });
    const zeroPick = zeroBySignal.scheduler.select({ pools: zeroBySignal.pools, accounts: zeroBySignal.accounts, body: bodyOf() });
    assert.equal(zeroPick?.accountId, 'acc2');
    assert.equal(zeroPick?.switchInfo?.reason, 'zeroBalance');

    // 接入适配器形状：没有 blockedSource，但 routable=false 且余额读数为 0
    const zeroByBalance = make({
        accountExtra: { routable: false, status: 'active', balance: { remaining: 0, unlimited: false } }
    });
    const zeroBalancePick = zeroByBalance.scheduler.select({ pools: zeroByBalance.pools, accounts: zeroByBalance.accounts, body: bodyOf() });
    assert.equal(zeroBalancePick?.switchInfo?.reason, 'zeroBalance');

    // 接入契约把 blockedSource 放在 meta 里也要认
    const limiterByMeta = make({ accountExtra: { meta: { blockedSource: 'limiter' } } });
    const limiterPick = limiterByMeta.scheduler.select({ pools: limiterByMeta.pools, accounts: limiterByMeta.accounts, body: bodyOf() });
    assert.equal(limiterPick?.switchInfo?.reason, 'limiterBlocked');

    const limiterModel = make({ modelBlocked: 'acc1' });
    const limiterModelPick = limiterModel.scheduler.select({ pools: limiterModel.pools, accounts: limiterModel.accounts, body: bodyOf() });
    assert.equal(limiterModelPick?.switchInfo?.reason, 'limiterModelBlocked');

    const threshold = make({
        accountExtra: { blockedSource: 'threshold', limitedReason: 'balance', balance: { remaining: 20, unlimited: false } }
    });
    const thresholdPick = threshold.scheduler.select({ pools: threshold.pools, accounts: threshold.accounts, body: bodyOf() });
    assert.equal(thresholdPick?.switchInfo?.reason, 'notRoutable', '保留积分线不属于零额度，不标 zeroBalance');

    // 锁期内（02-15）零额度同样不许换号
    const lockedZero = make({ accountExtra: { blockedSource: 'zero' }, switchLockSec: 900 });
    assert.equal(
        lockedZero.scheduler.select({ pools: lockedZero.pools, accounts: lockedZero.accounts, body: bodyOf() }),
        null,
        '零额度在换号锁期内同样严格等锁'
    );
});

/**
 * 复合键（接入层）：hub 给的成员 provider 是 `接入id::渠道id`。
 * 调度状态（活跃号 / 在飞 / 冷却 / 换号锁）必须落在复合键上；
 * 模型评分、实测健康分、官方性、模型归类、人工名单、上下文上限按裸渠道 id 查
 * （适配器内部与配置 / 知识库都只认裸 id）。
 */
test('复合键：状态落在复合键上，实测健康分与模型归类按裸渠道调用', () => {
    const seen = [];
    const metrics = {
        scoreOf(provider, model) {
            seen.push(`${provider}|${model}`);
            return { score: 50, neutral: true, ttftMs: null, successRate: null, samples: 0 };
        }
    };
    const provider = 'agent2api::racoon';
    const { scheduler, channelState, pools, accounts } = setup({
        members: [memberOf(provider, 'm1', 'acc1')],
        metrics,
        routing: { modelAliases: { 'racoon|m1': 'glm-5.3-flash' } }
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, provider, '选中的渠道仍是复合键');
    assert.equal(picked?.accountId, 'acc1');
    assert.equal(picked?.trace?.candidates?.[0]?.groupKey, 'glm-5.3-flash', '模型归类按裸渠道命中映射');
    assert.ok(seen.length > 0, '实测健康分应被调用');
    assert.ok(
        seen.every(item => item.startsWith('racoon|')),
        `实测健康分要按裸渠道查，实际：${seen.join(',')}`
    );

    // 首次激活后活跃号写在复合键上；裸渠道上不该有同一份状态
    channelState.activate(provider, 'acc1');
    assert.equal(channelState.stateOf(provider).activeAccountId, 'acc1', '活跃号按复合键记');
    assert.equal(channelState.stateOf('racoon').activeAccountId, null, '裸渠道不是状态键');
    // 第二次选路沿用复合键上的活跃号（粘性直用）
    const again = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(again?.score, 0, '活跃号在复合键上，第二次应走粘性直用');
});

test('复合键：外部并发闸按裸渠道 id 查目标', () => {
    const seen = [];
    const externalInflight = {
        check(provider) {
            seen.push(provider);
            return null;
        }
    };
    const provider = 'agent2api::custom-4d3e7712d39c';
    const { scheduler, pools, accounts } = setup({
        members: [memberOf(provider, 'm1', 'acc1')],
        externalInflight
    });
    assert.equal(scheduler.select({ pools, accounts, body: bodyOf() })?.provider, provider);
    assert.deepEqual(seen, ['custom-4d3e7712d39c'], '闸目标按裸渠道 id 配');
});

test('复合键：计价与 registry 委托用复合键，知识库相关仍按裸渠道', () => {
    const provider = 'agent2api::racoon';
    const seen = { enabled: [], pricing: [], group: [], routable: [] };
    const registry = {
        isModelEnabled: (key, model) => {
            seen.enabled.push(key);
            return true;
        },
        isAccountRoutable: (account) => {
            seen.routable.push(account?.provider);
            return true;
        },
        hasAcctGroup: (key) => {
            seen.group.push(key);
            return true;
        },
        entryPricing: (key) => {
            seen.pricing.push(key);
            return null;
        },
        catalogPricing: () => null
    };
    const config = { routing: routingOf({ maxPricePerMTokens: 10 }) };
    const channelState = createChannelState(config);
    const scheduler = createScheduler({ config, channelState, registry });
    const pools = [poolOf('p1', [memberOf(provider, 'm1', 'acc1')])];
    const accounts = [accountOf(provider, 'acc1')];

    assert.equal(scheduler.select({ pools, accounts, body: bodyOf() })?.provider, provider);
    assert.ok(seen.enabled.length > 0 && seen.enabled.every(key => key === provider), '模型启停按复合键问 registry');
    assert.ok(seen.pricing.length > 0 && seen.pricing.every(key => key === provider), '计价按复合键问 registry');
    assert.ok(seen.group.length > 0 && seen.group.every(key => key === provider), '单号组就绪按复合键问 registry');
    assert.ok(seen.routable.every(key => key === provider), '可路由判定拿到的账号 provider 是复合键');
});

test('自定义档位表：按表内规格判够不够，不写死 1M / 300K', () => {
    // 档位门槛按档位表自己的上下文 / 输出判断，不再写死上下文档；
    // 自定义档位表只有一条 500K/64K 时：300K 上下文够用 → 落唯一档；100K 输出超过最大输出 → null。
    const { scheduler } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: { tiers: [{ id: 'only', label: '唯一档', context: 500000, output: 64000 }] }
    });
    const small = scheduler.tierFor(10000, 1000);
    assert.equal(small?.id, 'only', '小请求落唯一档');
    const big = scheduler.tierFor(300000, 1000);
    assert.equal(big?.id, 'only', '装得下 300K 上下文的唯一档照样选中，不返回 null');
    // 输出超过表内最大输出 → null（调用方候选挑最大输出的条目），口径不变
    assert.equal(scheduler.tierFor(10000, 100000), null);
});

test('档位选最小够用：上下文 / 输出都按档位表顺次找第一条够用的档', () => {
    // 400K 上下文装不进 250K 小档 → 落 1M 大档；超长请求压到表内最大档；
    // 不再存在「超过固定升级线就一步跳最大档」的特殊分支。
    const { scheduler } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: {
            tiers: [
                { id: 'small', label: '小档', context: 250000, output: 30000 },
                { id: 'big', label: '大档', context: 1000000, output: 300000 }
            ]
        }
    });
    assert.equal(scheduler.tierFor(100000, 1000)?.id, 'small', '装得下小档就落小档');
    assert.equal(scheduler.tierFor(400000, 1000)?.id, 'big', '装不下小档才落大档');
    assert.equal(scheduler.tierFor(2000000, 1000)?.id, 'big', '超长请求压到表内最大档，不返回 null');
});

test('对外模型规格封顶：500K 上下文 / 100K 输出下永远到不了 1M 的 t6', () => {
    // 生产档表：t1 250K、t2~t5 500K、t6 1M；对外模型 500K 上下文 / 100K 输出、输出封顶 64K。
    const tiers = [
        { id: 't1', label: '小请求', context: 250000, output: 30000 },
        { id: 't2', label: '长文小输出', context: 500000, output: 30000 },
        { id: 't3', label: '标准', context: 500000, output: 60000 },
        { id: 't4', label: '中等输出', context: 500000, output: 100000 },
        { id: 't5', label: '大输出', context: 500000, output: 200000 },
        { id: 't6', label: '超大输出', context: 1000000, output: 300000 }
    ];
    const { scheduler } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: {
            tiers,
            publicModelMaxInputTokens: 500000,
            publicModelMaxOutputTokens: 100000,
            tierOutputCap: 64000
        }
    });
    // 复现事故数字：估算上下文 219267、输出 3200 → 最小够用的 t1，不再跳 t6
    assert.equal(scheduler.tierFor(219267, 3200)?.id, 't1', '219K / 3.2K 应落 t1，不是 t6');
    // 即使上下文超过 500K，也按对外最大上下文封顶 → 落 500K 档，不会选 1M 的 t6
    assert.equal(scheduler.tierFor(800000, 3200)?.id, 't2', '超过对外最大上下文按 500K 封顶，不落 t6');
    // 输出超过对外最大输出 / 输出封顶时同样被压住：100K 输出落 t4，不会摸到 t5/t6
    assert.equal(scheduler.tierFor(120000, 150000)?.id, 't4', '输出需求被对外 100K 封顶，落 t4');
    // 走 select：声明 250K 输出 → 输出需求被 100K 封顶（100K < tierOutputCap 64K? 64K 更小 → 64K → t4）
    const body = bodyOf({ max_tokens: 250000 });
    const picked = scheduler.select({ pools: [poolOf('p1', [memberOf('a', 'm1', 'acc1')])], accounts: [accountOf('a', 'acc1')], body });
    assert.equal(picked.outputTokens, 64000, '输出需求 = min(声明 250K, 对外 100K, 封顶 64K) = 64K');
    assert.equal(picked.tier?.id, 't4', '64K 输出落 t4，不落 t6');
});

test('上下文需求：以上一单返回 total_tokens 为锚，只补新增粗估并扣掉上一单 completion_tokens', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: {
            publicModelMaxInputTokens: 500000,
            publicModelMaxOutputTokens: 100000,
            tiers: [
                { id: 'small', label: '小档', context: 250000, output: 30000 },
                { id: 'mid', label: '中档', context: 500000, output: 30000 },
                { id: 'big', label: '大档', context: 1000000, output: 300000 }
            ]
        }
    });
    // 消息内容 40 万字符 → 原始字符估算 = ceil((400000 + 8) / 1.5) = 266672，超过小档 250K
    const body = bodyOf({
        messages: [{ role: 'user', content: 'x'.repeat(400000) }],
        max_tokens: 16
    });
    const raw = scheduler.select({ pools, accounts, body });
    assert.equal(raw.contextEstimate, 266672, '原始字符估算 266672');
    assert.equal(raw.contextSource, 'estimate', '没有样本时来源是字符粗估');
    assert.equal(raw.tier?.id, 'mid', '没有样本时按原始估算落中档');

    // 上一单返回：total 143000（prompt 140000 + completion 3000），当时字符粗估 250000
    // 比例 = 140000 / 250000 = 0.56；粗估差折成真 token = round(16672 × 0.56) = 9336；
    // 扣上一单回复后增量 = 9336 - 3000 = 6336；上下文 = 143000 + 6336 = 149336 → 小档
    const anchored = scheduler.select({
        pools,
        accounts,
        body,
        contextSample: { promptTokens: 140000, completionTokens: 3000, totalTokens: 143000, estimate: 250000 }
    });
    assert.equal(anchored.contextEstimate, 266672, '原始估算仍保留，供下一轮记样本');
    assert.equal(anchored.contextSource, 'usage', '有返回样本时以返回 token 为锚');
    assert.equal(anchored.contextTokens, 149336, '上下文 = 上一单 total + 按比例折算并扣掉回复后的新增量');
    assert.equal(anchored.tier?.id, 'small', '锚定后落回小档');

    // 增量算出来是负数时按 0，不低于上一单 total（本轮粗估与上次持平，无新增内容）
    const flatBody = bodyOf({
        messages: [{ role: 'user', content: 'x'.repeat(374992) }],
        max_tokens: 16
    });
    const flat = scheduler.select({
        pools,
        accounts,
        body: flatBody,
        contextSample: { promptTokens: 140000, completionTokens: 3000, totalTokens: 143000, estimate: 250000 }
    });
    assert.equal(flat.contextEstimate, 250000, '构造的本轮粗估与上次一致');
    assert.equal(flat.contextTokens, 143000, '没有新增内容时以上一单 total 为准');

    // 历史被压缩 / 改写：本轮粗估反而比上次小 → 直接按本轮粗估，不叠加旧 total
    const compacted = scheduler.select({
        pools,
        accounts,
        body: bodyOf({ max_tokens: 16 }),
        contextSample: { promptTokens: 140000, completionTokens: 3000, totalTokens: 143000, estimate: 100000 }
    });
    assert.equal(compacted.contextSource, 'estimate');
    assert.equal(compacted.contextTokens, compacted.contextEstimate, '历史压缩时按本轮粗估');
});

test('上下文增量按样本比例折成真 token：不虚高跨档；比例失真回退粗估', () => {
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')],
        routing: {
            publicModelMaxInputTokens: 500000,
            publicModelMaxOutputTokens: 100000,
            tiers: [
                { id: 'small', label: '小档', context: 250000, output: 30000 },
                { id: 'mid', label: '中档', context: 500000, output: 30000 },
                { id: 'big', label: '大档', context: 1000000, output: 300000 }
            ]
        }
    });
    // 粗估从 220000 涨到 360000：粗估差 14 万是字符口径，直接当 token 叠会算成 260000（虚高落中档）。
    // 比例 = 120000/220000，折算后差值 = round(140000 * 120000/220000) = 76364，
    // 扣回复 2000 → 增量 74364，上下文 = 122000 + 74364 = 196364 → 小档
    const body = bodyOf({
        messages: [{ role: 'user', content: 'x'.repeat(360000 * 1.5 - 8) }],
        max_tokens: 16
    });
    const scaled = scheduler.select({
        pools,
        accounts,
        body,
        contextSample: { promptTokens: 120000, completionTokens: 2000, totalTokens: 122000, estimate: 220000 }
    });
    assert.equal(scaled.contextEstimate, 360000, '构造的本轮粗估为 360000');
    assert.equal(scaled.contextSource, 'usage', '正常追加按 usage 锚定');
    assert.equal(scaled.contextTokens, 196364, '新增量先按比例折成真 token 再扣回复');
    assert.equal(scaled.tier?.id, 'small', '实际约 19.6 万上下文应落小档，不虚高到中档');

    // 比例过高（如图片 token 占比高，prompt 10 万但粗估只有 1 万 → 比例 10）：失真回退本轮粗估
    const highRatio = scheduler.select({
        pools,
        accounts,
        body,
        contextSample: { promptTokens: 100000, completionTokens: 500, totalTokens: 100500, estimate: 10000 }
    });
    assert.equal(highRatio.contextSource, 'estimate');
    assert.equal(highRatio.contextTokens, 360000, '比例超过上限按本轮粗估');

    // 比例过低（prompt 1 万但粗估 22 万 → 比例约 0.045 < 0.1）：同样回退本轮粗估
    const lowRatio = scheduler.select({
        pools,
        accounts,
        body,
        contextSample: { promptTokens: 10000, completionTokens: 500, totalTokens: 10500, estimate: 220000 }
    });
    assert.equal(lowRatio.contextSource, 'estimate');
    assert.equal(lowRatio.contextTokens, 360000, '比例低于下限按本轮粗估');
});

test('档位为空时按成员真实能力过滤：输出上限不够的条目被淘汰', () => {
    // 档位表只有 1 条、最大输出 30000；本单输出需求 64000 → tierFor 返回 null
    const smallMember = memberOf('a', 'small', 'acc1', {
        maxTier: 1,
        capabilities: { maxInputTokens: 1000000, maxOutputTokens: 30000, supportsToolCall: true }
    });
    const enoughMember = memberOf('b', 'enough', 'acc2', {
        maxTier: 1,
        capabilities: { maxInputTokens: 1000000, maxOutputTokens: 100000, supportsToolCall: true }
    });
    const { scheduler, pools, accounts } = setup({
        pools: [[smallMember], [enoughMember]],
        routing: { tiers: [{ id: 'only', label: '唯一档', context: 500000, output: 30000 }] }
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf({ max_tokens: 64000 }) });
    assert.ok(picked, '输出够用的成员仍可选');
    assert.equal(picked.tier, null, '档位表没有覆盖该输出的档');
    assert.equal(picked.provider, 'b', '输出上限只有 3 万的成员被淘汰，不能放行');
});

test('上下文估算：极深嵌套的 tool_calls / tools 不爆栈（外部输入）', () => {
    // 原实现直接 JSON.stringify 客户端传来的对象；深嵌套结构会抛 RangeError，
    // 整个 /v1/chat/completions 处理 500。包 try/catch 后按 0 记（低估不崩）。
    const { scheduler } = setup({ members: [memberOf('a', 'm1', 'acc1')] });
    let deep = { v: 1 };
    for (let index = 0; index < 20000; index += 1) {
        deep = { n: deep };
    }
    const tokens = scheduler.estimateContextTokens({
        messages: [{ role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: deep } }] }],
        tools: [{ type: 'function', function: { name: 'g', parameters: deep } }]
    });
    assert.ok(Number.isFinite(tokens) && tokens >= 0, `估算结果是有限数，实际：${tokens}`);
    // 正常参数的估算不受影响
    const plain = scheduler.estimateContextTokens({
        messages: [{ role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{"q":"x"}' } }] }]
    });
    assert.ok(plain > 0, `正常参数仍按长度估算，实际：${plain}`);
});

test('候选渠道：平时排除，只跑候选梯队时只出候选', () => {
    // zcode 配成候选：正常选路永远不出它；正常渠道接不住时重选（channelTier=candidate）只出它。
    // 按族匹配：zcode 的复合成员与裸 id 都吃这条名单。
    const { scheduler, pools, accounts } = setup({
        pools: [
            [memberOf('agent2api::raccoon', 'm1', 'acc1')],
            [memberOf('agent2api::zcode', 'm1', 'accz')]
        ],
        routing: { candidateProviders: ['zcode'] }
    });
    const body = bodyOf();

    const normal = scheduler.select({ pools, accounts, body });
    assert.equal(normal?.provider, 'agent2api::raccoon', '正常选路不出候选渠道');

    const fb = scheduler.select({ pools, accounts, body, channelTier: 'candidate' });
    assert.equal(fb?.provider, 'agent2api::zcode', '候选重选只出候选渠道');
});

test('候选渠道：名单为空时只跑候选梯队不影响正常选路', () => {
    // 没配候选名单时 proxy 永远不会传候选梯队；调度器也不能因为
    // 只跑候选梯队就把普通候选全跳过（名单为空的「只跑候选」= 没有候选）。
    const { scheduler, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc1')]
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf(), channelTier: 'candidate' });
    assert.equal(picked?.provider, 'a', '名单为空时照常出普通候选');
});

test('候选渠道：按族匹配，<base>-plugin 跟着 base 一起候选', () => {
    // 名单写 'raccoon'：raccoon-plugin 是同族成员，也一起被排除 / 一起候选
    const { scheduler, pools, accounts } = setup({
        pools: [
            [memberOf('agent2api::raccoon', 'm1', 'acc1')],
            [memberOf('agent2api::raccoon-plugin', 'm1', 'acc2')],
            [memberOf('agent2api::zcode', 'm1', 'accz')]
        ],
        routing: { candidateProviders: ['raccoon'] }
    });
    const body = bodyOf();

    const normal = scheduler.select({ pools, accounts, body });
    assert.equal(normal?.provider, 'agent2api::zcode', '主渠道与插件条目都被排除，只剩非候选渠道');

    const fb = scheduler.select({ pools, accounts, body, channelTier: 'candidate' });
    assert.ok(
        fb?.provider === 'agent2api::raccoon' || fb?.provider === 'agent2api::raccoon-plugin',
        '候选重选只出 raccoon 族成员'
    );
});

test('候选渠道：名单写基名也能兜住只剩插件条目的渠道', () => {
    // 实见：池里只有 zcode-plugin（没有 zcode 主条目）。按判族规则它独立成族，
    // 名单写 'zcode' 若只比族键就匹配不到 —— 候选等于没配。这里锁住「剥后缀比基名」。
    const { scheduler, pools, accounts } = setup({
        pools: [
            [memberOf('agent2api::raccoon', 'm1', 'acc1')],
            [memberOf('agent2api::zcode-plugin', 'm1', 'accz')]
        ],
        routing: { candidateProviders: ['zcode'] }
    });
    const body = bodyOf();

    const normal = scheduler.select({ pools, accounts, body });
    assert.equal(normal?.provider, 'agent2api::raccoon', '只剩插件条目的候选渠道也要被正常排除');

    const fb = scheduler.select({ pools, accounts, body, channelTier: 'candidate' });
    assert.equal(fb?.provider, 'agent2api::zcode-plugin', '候选耗尽时它要被放进来候选');
});

test('备选渠道：平时排除，只跑备选梯队时只出备选', () => {
    // 备选是第三梯队：正常与候选梯队能接时它完全不参与；
    // 两级都接不住时（channelTier=backup）才上场。
    const { scheduler, pools, accounts } = setup({
        pools: [
            [memberOf('agent2api::raccoon', 'm1', 'acc1')],
            [memberOf('agent2api::zcode', 'm1', 'accz')]
        ],
        routing: { candidateProviders: ['custom-cand'], backupProviders: ['zcode'] }
    });
    const body = bodyOf();

    const normal = scheduler.select({ pools, accounts, body });
    assert.equal(normal?.provider, 'agent2api::raccoon', '正常选路不出备选渠道');

    const backup = scheduler.select({ pools, accounts, body, channelTier: 'backup' });
    assert.equal(backup?.provider, 'agent2api::zcode', '只跑备选梯队时只出备选渠道');
});

test('备选渠道：正常梯队探测把备选族记成 backupHeld', () => {
    // 页面「可用渠道」表靠这个原因码区分「候选」与「备选」两档
    const { scheduler, pools, accounts } = setup({
        pools: [
            [memberOf('agent2api::raccoon', 'm1', 'acc1')],
            [memberOf('agent2api::zcode', 'm1', 'accz')]
        ],
        routing: { backupProviders: ['zcode'] }
    });
    const probe = scheduler.select({ pools, accounts, body: bodyOf(), probe: true });
    const held = (probe.rejectedRows ?? []).find(row => row.reason === 'backupHeld');
    assert.ok(held, '备选渠道在正常梯队探测里记 backupHeld');
    assert.equal(held.provider, 'agent2api::zcode');
});

test('梯队内优先级：候选名单靠前的先上场，不看模型评分', () => {
    // 名单顺序 = 优先级：custom-bbb 排在 custom-aaa 前面，即使 aaa 的评分更高也要先试 bbb。
    const { scheduler, pools, accounts } = setup({
        pools: [
            [memberOf('agent2api::custom-aaa', 'm1', 'accA', { capabilities: { maxInputTokens: 1000000, maxOutputTokens: 300000, supportsToolCall: true } })],
            [memberOf('agent2api::custom-bbb', 'm1', 'accB')]
        ],
        routing: {
            candidateProviders: ['custom-bbb', 'custom-aaa'],
            modelCapability: { 'custom-aaa': 90, 'custom-bbb': 10 }
        }
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf(), channelTier: 'candidate' });
    assert.equal(picked?.provider, 'agent2api::custom-bbb', '候选名单第一条先上场（优先级高于模型评分）');
    assert.equal(picked?.trace?.candidates?.[0]?.tierRank, 1, '快照记下梯队内位次');
});

test('梯队内优先级：备选名单靠前的先上场', () => {
    const { scheduler, pools, accounts } = setup({
        pools: [
            [memberOf('agent2api::custom-aaa', 'm1', 'accA')],
            [memberOf('agent2api::custom-bbb', 'm1', 'accB')]
        ],
        routing: {
            backupProviders: ['custom-bbb', 'custom-aaa'],
            modelCapability: { 'custom-aaa': 90, 'custom-bbb': 10 }
        }
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf(), channelTier: 'backup' });
    assert.equal(picked?.provider, 'agent2api::custom-bbb', '备选名单第一条先上场');
});

test('梯队内优先级：同一位次并列时仍按原比较器（模型评分）分先后', () => {
    // 同一个渠道的多个成员共享一个位次（按族算），位次相同时不能把原排序键废掉
    const { scheduler, pools, accounts } = setup({
        pools: [
            [memberOf('agent2api::custom-aaa', 'm1', 'accA')],
            [memberOf('agent2api::custom-bbb', 'm1', 'accB')]
        ],
        routing: {
            candidateProviders: ['custom-aaa', 'custom-bbb'],
            modelCapability: { 'custom-aaa': 10, 'custom-bbb': 90 }
        }
    });
    const picked = scheduler.select({ pools, accounts, body: bodyOf(), channelTier: 'candidate' });
    assert.equal(picked?.provider, 'agent2api::custom-aaa', '位次 1 的先上（名单顺序优先于评分）');
});

test('正常梯队不受名单顺序影响（位次全为 0，排序仍按原口径）', () => {
    const { scheduler, pools, accounts } = setup({
        pools: [
            [memberOf('agent2api::custom-aaa', 'm1', 'accA')],
            [memberOf('agent2api::custom-bbb', 'm1', 'accB')]
        ],
        routing: {
            candidateProviders: ['custom-bbb'],
            backupProviders: ['custom-aaa'],
            modelCapability: { 'custom-aaa': 10, 'custom-bbb': 90 }
        }
    });
    // custom-aaa 是备选梯队，正常选路不该出它；custom-bbb 是候选梯队，也不出
    const normal = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(normal, null, '两个渠道都在名单里时正常梯队没有可选渠道');
});

test('候选与备选同时命中时按候选梯队算', () => {
    // 同一渠道写进两份名单：按「先接单的梯队」解释 —— 候选优先
    const { scheduler, pools, accounts } = setup({
        pools: [
            [memberOf('agent2api::raccoon', 'm1', 'acc1')],
            [memberOf('agent2api::zcode', 'm1', 'accz')]
        ],
        routing: { candidateProviders: ['zcode'], backupProviders: ['zcode'] }
    });
    const body = bodyOf();
    const candidate = scheduler.select({ pools, accounts, body, channelTier: 'candidate' });
    assert.equal(candidate?.provider, 'agent2api::zcode', '候选梯队能出它');
    const backup = scheduler.select({ pools, accounts, body, channelTier: 'backup' });
    assert.equal(backup, null, '备选梯队不再出它（已被候选占了）');
});

test('429 账号门槛：选路结果带族内可服务号数（同族条目账号并集，被拦下的号不算）', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        members: [
            memberOf('autoclaw-intl', 'm1', 'acc-intl'),
            memberOf('autoclaw', 'm1', 'acc-cn')
        ]
    });
    // 国内 / 国际版同一族（显式同上游登记）
    channelState.setFamilyMap(new Map([['autoclaw', ['autoclaw', 'autoclaw-intl']]]));
    const body = bodyOf();

    const both = scheduler.select({ pools, accounts, body });
    assert.equal(both?.familyAccountCount, 2, '同族两个号都可服务时按 2 个号算');

    // 国内号被判定不可路由（等价于网关限制器 / 余额拦下）→ 族内只剩国际版 1 个号
    const cnAccount = accounts.find(account => account.provider === 'autoclaw');
    cnAccount.enabled = false;
    const onlyIntl = scheduler.select({ pools, accounts, body });
    assert.equal(onlyIntl?.provider, 'autoclaw-intl');
    assert.equal(onlyIntl?.familyAccountCount, 1, '族内只剩 1 个可服务号时按 1 个号算');
});

test('429 账号门槛：同一 provider 下多个可服务模型条目各挂不同号时，familyAccountCount 算全部条目并集', () => {
    // scored 每家只放代表条目 ranked[0]，若只遍历 scored 会把 2 个号漏成 1 个号
    const m1 = memberOf('trae', 'm1', 'u1');
    const m2 = memberOf('trae', 'm2', 'u2');
    const { scheduler, channelState, pools } = setup({ members: [m1, m2] });
    const accounts = [accountOf('trae', 'u1'), accountOf('trae', 'u2')];
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.provider, 'trae');
    assert.equal(picked.familyAccountCount, 2, '同渠道两个可服务条目的号都要算进族可服务号数');

    // 传给 noteRateLimit 后：账号门槛保持配置的 2（不收敛成 1），同一个号 u1 在窗口内连撞 3 次不升级
    const now = Date.now();
    const first = channelState.noteRateLimit('trae', 'u1', now, { accountPoolSize: picked.familyAccountCount });
    const second = channelState.noteRateLimit('trae', 'u1', now + 61000, { accountPoolSize: picked.familyAccountCount });
    const third = channelState.noteRateLimit('trae', 'u1', now + 122000, { accountPoolSize: picked.familyAccountCount });
    assert.equal(first.accountThreshold, 2, '池子有 2 个号，账号门槛不收敛');
    assert.equal(first.escalated, false);
    assert.equal(second.escalated, false);
    assert.equal(third.escalated, false, '多号族里单号撞 3 次不应误触发多号同撞升级');
});

test('429 账号门槛：单条目单号时 familyAccountCount 为 1，账号门槛仍按 1 收敛', () => {
    const { scheduler, pools } = setup({ members: [memberOf('solo', 'm1', 'only1')] });
    const accounts = [accountOf('solo', 'only1')];
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.familyAccountCount, 1);
});

test('429 账号门槛：同族跨 provider 且跨模型条目的账号取并集去重', () => {
    const members = [
        memberOf('raccoon', 'm1', 'u1'),
        memberOf('raccoon', 'm2', 'u2'),
        memberOf('raccoon-plugin', 'm3', 'u2', { accounts: ['u2', 'u3'] })
    ];
    const { scheduler, channelState, pools } = setup({ members });
    channelState.setFamilyMap(new Map([['raccoon', ['raccoon', 'raccoon-plugin']]]));
    const accounts = [accountOf('raccoon', 'u1'), accountOf('raccoon', 'u2'), accountOf('raccoon-plugin', 'u3')];
    const picked = scheduler.select({ pools, accounts, body: bodyOf() });
    assert.equal(picked?.familyAccountCount, 3, 'u1/u2/u3 去重并集是 3 个号（共享的 u2 不重复计）');
});

test('会话渠道锁（02-17）：已绑定渠道时只走锁定渠道，其它渠道不参与', () => {
    // 正常排序 a 在 b 前（渠道名兜底 a < b）；会话锁在 b 上时只能选 b
    const { scheduler, pools, accounts } = setup({
        members: [
            memberOf('a', 'm1', 'acc-a'),
            memberOf('b', 'm1', 'acc-b')
        ]
    });
    const body = bodyOf();
    assert.equal(scheduler.select({ pools, accounts, body })?.provider, 'a');
    const pinned = scheduler.select({
        pools,
        accounts,
        body,
        sessionPin: { provider: 'b', model: 'm1' }
    });
    assert.equal(pinned?.provider, 'b', '会话锁定 b 后不能再选 a');
    assert.equal(pinned?.model, 'm1');
});

test('会话渠道锁（02-17）：锁定渠道在候选梯队也不被梯队门拦，照旧绑定', () => {
    const { scheduler, pools, accounts } = setup({
        members: [
            memberOf('a', 'm1', 'acc-a'),
            memberOf('b', 'm1', 'acc-b')
        ],
        routing: { candidateProviders: ['b'] }
    });
    const body = bodyOf();
    assert.equal(scheduler.select({ pools, accounts, body })?.provider, 'a', '正常梯队只走 a');
    const pinned = scheduler.select({
        pools,
        accounts,
        body,
        sessionPin: { provider: 'b', model: 'm1' }
    });
    assert.equal(pinned?.provider, 'b', '绑到候选渠道的会话继续走 b，不被正常梯队抢回');
});

test('会话渠道锁（02-17）：锁定渠道忙时回 busy 原因，不可用时回真实原因', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        members: [memberOf('a', 'm1', 'acc-a')],
        routing: { maxInFlightPerChannel: 1 }
    });
    const body = bodyOf();
    assert.equal(channelState.tryAcquire('a', 1), true);
    const busyOut = {};
    const busy = scheduler.select({
        pools,
        accounts,
        body,
        sessionPin: { provider: 'a', model: 'm1' },
        pinOut: busyOut
    });
    assert.equal(busy, null);
    assert.equal(busyOut.reason, 'inFlightFull', '满并发是忙，调用方等位不切渠道');
    channelState.release('a');

    channelState.backoffChannel('a', 60, '上游 5xx 退避');
    const coolOut = {};
    const cooling = scheduler.select({
        pools,
        accounts,
        body,
        sessionPin: { provider: 'a', model: 'm1' },
        pinOut: coolOut
    });
    assert.equal(cooling, null);
    assert.equal(coolOut.reason, 'channelCooling', '退避是不可用，调用方解绑重选');
});

test('会话渠道锁（02-17）：新会话按渠道并发上限分配会话锁位，满位渠道不出票', () => {
    const { scheduler, pools, accounts } = setup({
        members: [
            memberOf('a', 'm1', 'acc-a'),
            memberOf('b', 'm1', 'acc-b')
        ],
        routing: { maxInFlightPerChannel: 1 }
    });
    const body = bodyOf();
    const fullA = (provider) => {
        if (provider === 'a') {
            return 1;
        }
        return 0;
    };
    const picked = scheduler.select({ pools, accounts, body, sessionHeldOf: fullA });
    assert.equal(picked?.provider, 'b', 'a 已锁满 1 个会话（并发上限 1）→ 新会话去 b');
    const allFull = () => 1;
    const none = scheduler.select({ pools, accounts, body, sessionHeldOf: allFull });
    assert.equal(none, null, '全部渠道会话锁位都满 → 本轮不出票，交给候选 / 备选或排队');
});
