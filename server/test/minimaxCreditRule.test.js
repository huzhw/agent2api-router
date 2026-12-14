import test from 'node:test';
import assert from 'node:assert/strict';
import { matchProviderRule, MINIMAX_CREDIT_CODE, MINIMAX_CREDIT_WORD } from '../src/providerFailureRules.js';
import { classifyFailure } from '../src/failurePolicy.js';
import { FIXED_FAILURE_SEC } from '../../shared/failureDurations.js';

/** 测试用路由参数：与默认值一致 */
const routing = {
    accountCooldownSec: 300,
    accountHardBlockSec: 1800,
    accountCooldownJitterPct: 20,
    accountCooldownMinSec: 5
};

/** 上游 1008 的真实回执形状（网关原样透传） */
function body1008() {
    return JSON.stringify({
        error: {
            message: 'usage limit reached: insufficient balance (1008)',
            reset_at: 1796962469039,
            reset_at_text: '2026/12/11 12:14:29',
            type: 'rate_limit_exceeded'
        }
    });
}

test('1008 规则：按文案命中（上游这次包成 429）', () => {
    const hit = matchProviderRule({
        provider: 'minimax-code',
        status: 429,
        code: '',
        message: `usage limit reached: ${MINIMAX_CREDIT_WORD}`
    });
    assert.equal(hit?.id, 'minimax-code-credit-1008');
});

test('1008 规则：按上游业务码命中（插件透传 upstream_code 时）', () => {
    const hit = matchProviderRule({
        provider: 'minimax-code',
        status: 429,
        code: 'minimax_upstream',
        message: '上游返回 429',
        upstreamCode: MINIMAX_CREDIT_CODE
    });
    assert.equal(hit?.id, 'minimax-code-credit-1008');
});

test('1008 规则：文案不分大小写', () => {
    const hit = matchProviderRule({
        provider: 'minimax-code',
        status: 400,
        code: '',
        message: 'Usage Limit Reached: Insufficient Balance (1008)'
    });
    assert.equal(hit?.id, 'minimax-code-credit-1008');
});

test('1008 规则：只对 minimax-code 族生效，别的渠道同样的文案不命中', () => {
    for (const provider of ['trae', 'lobsterai', 'qwenwork', 'minimax-code-plugin']) {
        const hit = matchProviderRule({ provider, status: 429, code: '', message: MINIMAX_CREDIT_WORD });
        if (provider === 'minimax-code-plugin') {
            assert.equal(hit?.id, 'minimax-code-credit-1008', '同族插件条目同样吃这条规则');
            continue;
        }
        assert.equal(hit, null, `${provider} 不该命中 minimax-code 的规则`);
    }
});

test('1008 规则：不误伤同渠道的其它 429（上游繁忙仍走通用限流）', () => {
    const hit = matchProviderRule({
        provider: 'minimax-code',
        status: 429,
        code: '',
        message: '上游返回 429: 模型服务当前繁忙，请稍候'
    });
    assert.equal(hit, null);
});

test('1008 决策：只冷却该号，不退避渠道、不加失败换号锁', () => {
    const decision = classifyFailure({
        status: 429,
        bodyText: body1008(),
        routing,
        provider: 'minimax-code'
    });
    assert.equal(decision.kind, 'quota', '按额度类处理，不走通用 429 的 rateLimit（那条会升级成锁号 + 渠道退避）');
    assert.equal(decision.retryable, true);
    assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.minimaxCreditLock);
    assert.equal(decision.channelBackoffSec, null);
    assert.equal(decision.punishChannel, false);
    assert.equal(decision.modelExcludeSec, null, '条目级排除交给条目熔断（跨号才判），规则本身不摘条目');
    assert.match(decision.reason, /1008/);
});

test('1008 决策：zcode2api 不吃这条专属规则，但通用额度判定仍生效', () => {
    const decision = classifyFailure({
        status: 429,
        bodyText: body1008(),
        routing,
        provider: 'minimax-code',
        accessId: 'zcode2api'
    });
    assert.equal(decision.kind, 'quota', '规则按接入隔离，但「额度耗尽」是按文案 / 码判的通用语义');
    assert.doesNotMatch(decision.reason, /1008/, '专属规则的文案不该跟到别的接入');
});
