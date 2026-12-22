import test from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../src/scheduler.js';
import { createChannelState } from '../src/channelState.js';

/**
 * 调度器「探测模式」（probe）测试：给大屏 / 总览算「此刻有几条渠道能接单」。
 *
 * 探测与真实选路必须共用同一套门卫（否则数字偏乐观），但**绝不能污染运行态**：
 * 这里逐条锁住「游标不推进」「不激活活跃号」「空结果也回原因」三件事。
 */

/** 假 registry：目录放行；可指定某些号不可路由，用来造「渠道在、号不能用」 */
function createRegistry({ routable = () => true } = {}) {
    return {
        isModelEnabled: () => true,
        isAccountRoutable: (account) => routable(account),
        hasAcctGroup: () => true,
        entryPricing: () => null,
        catalogPricing: () => ({ currency: 'cny', fxRate: null })
    };
}

/** 造一条模型成员（一个条目下可挂多个号） */
function memberOf(provider, model, accountIds) {
    return {
        provider,
        model,
        accounts: Array.isArray(accountIds) ? accountIds : [accountIds],
        maxTier: 6,
        gatewayOrder: 0,
        capabilities: { maxInputTokens: 1000000, maxOutputTokens: 300000, supportsToolCall: true }
    };
}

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

function routerConfig(extra = {}) {
    return {
        routing: {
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
        }
    };
}

/** 建一套 scheduler（pools 每组是一个渠道的条目清单） */
function setup({ groups, routing = {}, routable }) {
    const config = routerConfig(routing);
    const channelState = createChannelState(config);
    const registry = createRegistry({ routable });
    const scheduler = createScheduler({ config, channelState, registry, metrics: null });
    const pools = groups.map((list, index) => ({ id: `p${index + 1}`, name: `p${index + 1}`, members: list }));
    // 每个条目下挂的号都要进账号清单（一条渠道可能挂多个号，也可能有多个条目共用号）
    const accounts = groups.flatMap(list => list.flatMap(item => item.accounts.map(id => accountOf(item.provider, id))));
    return { scheduler, channelState, pools, accounts };
}

/** 空白请求体：探测用的是「纯文本小请求」口径 */
function probeBody() {
    return { model: 'pool-model', messages: [{ role: 'user', content: '你好' }], max_tokens: 16 };
}

test('探测：三条渠道都能接时，available = 3 且按调度顺序返回', () => {
    const { scheduler, pools, accounts } = setup({
        groups: [
            [memberOf('a', 'ma', 'acc-a1')],
            [memberOf('b', 'mb', 'acc-b1')],
            [memberOf('c', 'mc', 'acc-c1')]
        ]
    });

    const result = scheduler.select({ pools, accounts, body: probeBody(), probe: true });

    assert.equal(result.probe, true, '返回值带 probe 标记，调用方能认出这不是选路结果');
    assert.equal(result.available, 3, '三条渠道全部能接');
    assert.equal(result.providers.length, 3, 'providers 与 available 同源，口径只留一处');
    assert.deepEqual(
        result.providers.map(item => item.provider).sort(),
        ['a', 'b', 'c'],
        '三条渠道都在清单里'
    );
    // 探测结果不能有选路字段：误拿它转发会因缺 accountId 直接失败，不会静默打错号
    assert.equal(result.accountId, undefined, '探测不选号');
    assert.equal(result.score, undefined, '探测不带粘性档');
});

test('探测：渠道退避时不计数，且原因汇总里能看到 channelCooling', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        groups: [
            [memberOf('a', 'ma', 'acc-a1')],
            [memberOf('b', 'mb', 'acc-b1')]
        ]
    });
    channelState.backoffChannel('b', 600, '5xx 上游错误');

    const result = scheduler.select({ pools, accounts, body: probeBody(), probe: true });

    assert.equal(result.available, 1, '退避的 b 不算可用');
    assert.deepEqual(result.providers.map(item => item.provider), ['a'], '只剩 a');
    const cooling = result.rejected.find(item => item.reason === 'channelCooling');
    assert.ok(cooling, '淘汰原因里有「渠道退避」这一项');
    assert.equal(cooling.count, 1, 'b 被记为 1 条退避淘汰');
});

test('探测：渠道还在但所有号都过不了门卫时，不算可用（不把「渠道在」当「能接单」）', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        groups: [[memberOf('a', 'ma', ['acc-a1', 'acc-a2'])]]
    });
    // 两个号都被本侧冷却：渠道对象还在，但一个号都派不出去
    channelState.cooldownAccount('a', 'acc-a1', 600, '429 限流');
    channelState.cooldownAccount('a', 'acc-a2', 600, '429 限流');

    const result = scheduler.select({ pools, accounts, body: probeBody(), probe: true });

    assert.equal(result.available, 0, '全号冷却 → 这条渠道不可用');
    // 「没号过门卫」是条目级淘汰（渠道本身没退避、没满载），原因必须出现在 dropped 里，
    // 否则单条目渠道会变成「0 条可用但一个原因都说不出」
    const noAccount = result.dropped.find(item => item.reason === 'noUsableAccount');
    assert.ok(noAccount, '成员级原因汇总写明「该条目下没有过门卫的账号」');
    assert.equal(noAccount.count, 1, '这条渠道的唯一条目被记为 1 条淘汰');
});

test('探测：一条都接不住时也返回结果（供页面显示 0 与原因），真实选路仍返回 null', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        groups: [[memberOf('a', 'ma', 'acc-a1')]]
    });
    channelState.backoffChannel('a', 600, '5xx 上游错误');

    const probed = scheduler.select({ pools, accounts, body: probeBody(), probe: true });
    assert.ok(probed, '探测模式不能返回 null，页面要拿它显示「0 条 + 为什么」');
    assert.equal(probed.available, 0, '可用渠道数是 0');
    assert.ok(probed.rejected.length > 0, '带淘汰原因');

    const real = scheduler.select({ pools, accounts, body: probeBody() });
    assert.equal(real, null, '真实选路保持返回 null（排队 / 429 由调用方决定）');
});

test('探测：不推进轮换游标（每 5 秒跑一次不能打乱换号节奏）', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        groups: [[memberOf('a', 'ma', ['acc-a1', 'acc-a2', 'acc-a3'])]]
    });
    // 首次激活前：没有活跃号，真实选路会走 nextCursor 转游标
    const before = channelState.peekCursor('a');
    for (let i = 0; i < 20; i += 1) {
        scheduler.select({ pools, accounts, body: probeBody(), probe: true });
    }
    const after = channelState.peekCursor('a');
    assert.equal(after, before, '探测跑 20 次，游标一格都不许动');

    // 对照：真实选路确实会推进（证明上面的断言不是「游标永远不动」的空转）
    scheduler.select({ pools, accounts, body: probeBody() });
    assert.ok(channelState.peekCursor('a') > before, '真实选路照常推进游标');
});

test('探测：不选活跃号、不写换号锁、不占处理中（只读不改运行态）', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        groups: [[memberOf('a', 'ma', ['acc-a1', 'acc-a2'])]]
    });

    const result = scheduler.select({ pools, accounts, body: probeBody(), probe: true });
    assert.equal(result.available, 1, '这条渠道能接单');
    assert.equal(result.providers[0].accounts, 2, '探测能看到这条渠道有 2 个可选号');

    const state = channelState.stateOf('a');
    assert.equal(state.activeAccountId, null, '探测不选活跃号');
    assert.equal(state.switchLockUntil, 0, '探测不写换号锁');
    assert.equal(state.inFlight, 0, '探测不占处理中');
    assert.equal(state.cursor, 0, '探测不推进游标');

    // 对照：真实选路会挑出号并推进游标（激活由 proxy 负责，select 只定号）
    const picked = scheduler.select({ pools, accounts, body: probeBody() });
    assert.ok(picked?.accountId, '真实选路会定出用哪个号');
    assert.ok(channelState.stateOf('a').cursor > 0, '真实选路照常推进游标');
});

test('探测：处理中占满上限时不算可用（与真实选路同口径）', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        groups: [[memberOf('a', 'ma', ['acc-a1'])]],
        routing: { maxInFlightPerChannel: 1 }
    });
    // 占满唯一的上限
    channelState.tryAcquire('a', 'acc-a1');

    const result = scheduler.select({ pools, accounts, body: probeBody(), probe: true });
    assert.equal(result.available, 0, '处理中已满 → 此刻接不了新单');
    const full = result.rejected.find(item => item.reason === 'inFlightFull');
    assert.ok(full, '原因里写明处理中已满');
});

test('探测：逐条明细带渠道名（rejectedRows / droppedRows），汇总形状保持不变', () => {
    const { scheduler, channelState, pools, accounts } = setup({
        groups: [
            [memberOf('a', 'ma', 'acc-a1')],
            [memberOf('b', 'mb', 'acc-b1')],
            [memberOf('c', 'mc', 'acc-c1')]
        ]
    });
    channelState.backoffChannel('b', 600, '5xx 上游错误');
    channelState.cooldownAccount('c', 'acc-c1', 600, '429 限流');

    const result = scheduler.select({ pools, accounts, body: probeBody(), probe: true });

    // 渠道级明细：带渠道名 + 原因码 + 说明（汇总 tally 里没有渠道名）
    const cooling = result.rejectedRows.find(item => item.provider === 'b');
    assert.ok(cooling, '退避的 b 出现在 rejectedRows 里');
    assert.equal(cooling.reason, 'channelCooling');
    assert.equal(cooling.detail, '渠道退避中');

    // 成员级明细：带渠道 + 条目 + 原因；不带宽 blocks（账号级明细不上接口）
    const dropped = result.droppedRows.find(item => item.provider === 'c' && item.reason === 'noUsableAccount');
    assert.ok(dropped, '全号冷却的 c 出现在 droppedRows 里');
    assert.equal(dropped.model, 'mc');
    assert.equal(dropped.blocks, undefined, 'droppedRows 不带宽 blocks');

    // 旧的汇总字段形状不动（旧页面 / 旧断言仍能用）
    const tally = result.rejected.find(item => item.reason === 'channelCooling');
    assert.equal(tally.count, 1);
});
