import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_FAILURE_RULES, matchProviderRule } from '../src/providerFailureRules.js';
import { classifyFailure } from '../src/failurePolicy.js';

/** 测试用路由参数：与默认值一致，改这里不影响线上 */
const routing = {
    accountCooldownSec: 300,
    accountHardBlockSec: 1800,
    accountCooldownJitterPct: 20,
    accountCooldownMinSec: 5,
    permanentBlockSec: 86400,
    featureBlockSec: 3600,
    routeEmptyRetrySec: 60,
    channelBackoffSec: 10,
    slowChannelBackoffSec: 120,
    slowAccountCooldownSec: 300,
    contextCapSec: 21600,
    visionBlockSec: 3600
};

/** 造一个 JSON 错误体 */
function bodyOf(payload) {
    return JSON.stringify({ error: payload });
}

test('规则表：四条渠道规则齐全且 id 不重复', () => {
    const providers = PROVIDER_FAILURE_RULES.map(rule => rule.provider);
    assert.deepEqual(providers.sort(), ['lobsterai', 'loomy', 'tabbit', 'trae']);
    const ids = PROVIDER_FAILURE_RULES.map(rule => rule.id);
    assert.equal(new Set(ids).size, ids.length);
});

test('匹配器：loomy 400 命中，401 不命中', () => {
    const hit = matchProviderRule({
        provider: 'loomy',
        status: 400,
        code: 'loomy_upstream',
        message: '上游返回 400: 请求有误，请重试'
    });
    assert.equal(hit?.id, 'loomy-upstream-bad-request');
    // 401 / 403 是账号问题，不能被 loomy 的 4xx 规则吞掉
    const auth = matchProviderRule({ provider: 'loomy', status: 401, code: 'loomy_upstream', message: 'x' });
    assert.equal(auth, null);
    // 别的 4xx 码（插件自己的参数校验）也不命中
    const otherCode = matchProviderRule({ provider: 'loomy', status: 400, code: 'invalid_param', message: 'x' });
    assert.equal(otherCode, null);
});

test('loomy 上游 4xx：锁号 4 小时 + 渠道退避 2 小时，本单换渠道重试', () => {
    const decision = classifyFailure({
        status: 400,
        bodyText: bodyOf({ code: 'loomy_upstream', message: '上游返回 400: 请求有误，请重试' }),
        routing,
        provider: 'loomy'
    });
    assert.equal(decision.kind, 'channelFreeze');
    assert.equal(decision.retryable, true);
    assert.equal(decision.passthrough, false, '不能把 400 原样回给客户端');
    assert.equal(decision.accountCooldownSec, 14400);
    assert.equal(decision.channelBackoffSec, 7200);
    assert.match(decision.reason, /loomy/);
});

test('LobsterAI 40302：迁到规则表后行为不变（含 403 状态也优先于凭证分类）', () => {
    const body = bodyOf({ code: 'lobsterai_upstream', message: 'x', upstream_code: 40302 });
    for (const status of [400, 403]) {
        const decision = classifyFailure({ status, bodyText: body, routing, provider: 'lobsterai' });
        assert.equal(decision.kind, 'channelFreeze', `${status} 状态也要命中渠道规则`);
        assert.equal(decision.accountCooldownSec, 14400);
        assert.equal(decision.channelBackoffSec, 7200);
        assert.equal(decision.retryable, true);
    }
});

test('tabbit 工具预算：换渠道 + 大请求记上下文上限', () => {
    const body = bodyOf({ code: 'web_tools_invalid_request', message: '工具声明超过当前网页输入预算，请减少工具说明' });
    const large = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'tabbit',
        contextTokens: 200000
    });
    assert.equal(large.kind, 'channelIncompatible');
    assert.equal(large.retryable, true);
    assert.equal(large.passthrough, false);
    assert.equal(large.contextCapTokens, 160000);
    assert.equal(large.contextCapSec, 21600);
    assert.match(large.reason, /tabbit/);

    // 小请求不记上限，只换渠道
    const small = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'tabbit',
        contextTokens: 8000
    });
    assert.equal(small.kind, 'channelIncompatible');
    assert.equal(small.contextCapTokens, null);

    // 插件没给 code 时靠文案识别
    const byMessage = classifyFailure({
        status: 400,
        bodyText: bodyOf({ message: '工具声明超过当前网页输入预算，请减少工具说明' }),
        routing,
        provider: 'tabbit',
        contextTokens: 8000
    });
    assert.equal(byMessage.kind, 'channelIncompatible');

    // 同渠道的其它 400 仍按客户端错误透传
    const other = classifyFailure({
        status: 400,
        bodyText: bodyOf({ code: 'other_error', message: 'bad param' }),
        routing,
        provider: 'tabbit'
    });
    assert.equal(other.kind, 'badRequest');
});

test('trae 传输 502：按模型条目排除 2 小时，不动渠道 / 账号', () => {
    for (const body of [
        bodyOf({ code: 'trae_transport', message: 'Trae 上游未接受本次请求', type: 'proxy_error' }),
        bodyOf({ message: 'Trae 上游未接受本次请求', type: 'proxy_error' })
    ]) {
        const decision = classifyFailure({ status: 502, bodyText: body, routing, provider: 'trae' });
        assert.equal(decision.kind, 'serverError');
        assert.equal(decision.retryable, true);
        assert.equal(decision.modelExcludeSec, 7200);
        assert.equal(decision.accountCooldownSec, null, '不锁号');
        assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
        assert.match(decision.reason, /Trae/);
    }
});

test('trae 其它 5xx：不套模型排除，走通用渠道退避', () => {
    const decision = classifyFailure({
        status: 500,
        bodyText: bodyOf({ message: 'internal error' }),
        routing,
        provider: 'trae'
    });
    assert.equal(decision.kind, 'serverError');
    assert.equal(decision.modelExcludeSec, null);
    assert.equal(decision.channelBackoffSec, 10);
});
