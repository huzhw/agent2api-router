import test from 'node:test';
import assert from 'node:assert/strict';
import { matchProviderRule, MODELSCOPE_NO_PROVIDER_WORD } from '../src/providerFailureRules.js';
import { classifyFailure } from '../src/failurePolicy.js';
import { FIXED_FAILURE_SEC } from '../../shared/failureDurations.js';

/** 测试用路由参数：与默认值一致 */
const routing = {
    accountCooldownSec: 300,
    accountHardBlockSec: 1800,
    accountCooldownJitterPct: 20,
    accountCooldownMinSec: 5
};

/** 上游 400 的真实回执形状（网关原样透传） */
function bodyNoProvider() {
    return JSON.stringify({
        error: {
            code: 'modelscope_upstream',
            message: '上游返回 400: 上游返回 400: Model id : deepseek-ai/DeepSeek-V4.1-Flash-1214 , has no provider supported',
            type: 'invalid_request_error'
        }
    });
}

test('无推理 provider 规则：按文案命中（真实回执，带渠道壳码）', () => {
    const hit = matchProviderRule({
        provider: 'modelscope',
        status: 400,
        code: 'modelscope_upstream',
        message: '上游返回 400: 上游返回 400: Model id : deepseek-ai/DeepSeek-V4.1-Flash-1214 , has no provider supported'
    });
    assert.equal(hit?.id, 'modelscope-no-provider-400');
});

test('无推理 provider 规则：文案不分大小写', () => {
    const hit = matchProviderRule({
        provider: 'modelscope',
        status: 400,
        code: '',
        message: 'Model id : foo/bar , HAS NO PROVIDER SUPPORTED'
    });
    assert.equal(hit?.id, 'modelscope-no-provider-400');
});

test('无推理 provider 规则：只对 modelscope 族生效，别的渠道同样的文案不命中', () => {
    for (const provider of ['trae', 'qwenwork', 'modelscope-plugin']) {
        const hit = matchProviderRule({ provider, status: 400, code: '', message: MODELSCOPE_NO_PROVIDER_WORD });
        if (provider === 'modelscope-plugin') {
            assert.equal(hit?.id, 'modelscope-no-provider-400', '同族插件条目同样吃这条规则');
            continue;
        }
        assert.equal(hit, null, `${provider} 不该命中 modelscope 的规则`);
    }
});

test('无推理 provider 规则：非 400 不命中（其它状态码走各自的通用分支）', () => {
    const hit = matchProviderRule({
        provider: 'modelscope',
        status: 502,
        code: '',
        message: MODELSCOPE_NO_PROVIDER_WORD
    });
    assert.equal(hit, null, '规则锁死 400：上游换个状态码回同一句时不能被它吞掉');
});

test('无推理 provider 决策：只排除该条目，本单换渠道重试，不锁号、不退避渠道', () => {
    const decision = classifyFailure({
        status: 400,
        bodyText: bodyNoProvider(),
        routing,
        provider: 'modelscope'
    });
    assert.equal(decision.kind, 'upstreamRefused', '不落通用 400 的 badRequest（那条 retryable=false 且原样透传，整单直接失败）');
    assert.equal(decision.retryable, true, '本单要换渠道继续');
    assert.equal(decision.modelExcludeSec, FIXED_FAILURE_SEC.modelscopeNoProviderExclude, '只排除该渠道 × 模型条目 6 小时，到期自动恢复');
    assert.equal(decision.accountCooldownSec, null, '模型级不可用不是号坏，不锁号');
    assert.equal(decision.channelBackoffSec, null, '同渠道其它模型照常，不退避整条渠道');
    assert.equal(decision.punishChannel, false, '不加失败换号锁');
    assert.equal(decision.passthrough, false, '错误不透传给客户端');
    assert.match(decision.reason, /换渠道/);
});

test('无推理 provider 决策：modelscope 的普通 400 仍走通用 badRequest 透传', () => {
    const decision = classifyFailure({
        status: 400,
        bodyText: JSON.stringify({ error: { code: 'modelscope_upstream', message: '上游返回 400: 请求参数有误' } }),
        routing,
        provider: 'modelscope'
    });
    assert.equal(decision.kind, 'badRequest', '别的 400（真参数错）不被这条规则吞掉，仍原样透传');
    assert.equal(decision.retryable, false);
});
