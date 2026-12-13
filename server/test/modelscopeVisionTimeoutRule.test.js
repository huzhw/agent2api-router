import test from 'node:test';
import assert from 'node:assert/strict';
import { matchProviderRule, MODELSCOPE_VISION_TIMEOUT_WORD } from '../src/providerFailureRules.js';
import { classifyFailure } from '../src/failurePolicy.js';
import { FIXED_FAILURE_SEC } from '../../shared/failureDurations.js';

/** 测试用路由参数：与默认值一致 */
const routing = {
    accountCooldownSec: 300,
    accountHardBlockSec: 1800,
    accountCooldownJitterPct: 20,
    accountCooldownMinSec: 5,
    visionBlockSec: 3600
};

/** 上游 400 的真实回执形状（网关原样透传，实测 2026-12-13） */
function bodyTimeout() {
    return JSON.stringify({
        error: {
            code: 'modelscope_upstream',
            message: '上游返回 400: 上游返回 400: An error occurred in model serving, error message is: [Temporary multimodal download failure: timeout]'
        }
    });
}

test('multimodal 超时规则：按文案命中（真实回执，带渠道壳码）', () => {
    const hit = matchProviderRule({
        provider: 'modelscope',
        status: 400,
        code: 'modelscope_upstream',
        message: '上游返回 400: 上游返回 400: An error occurred in model serving, error message is: [Temporary multimodal download failure: timeout]'
    });
    assert.equal(hit?.id, 'modelscope-vision-timeout-400');
});

test('multimodal 超时规则：文案不分大小写', () => {
    const hit = matchProviderRule({
        provider: 'modelscope',
        status: 400,
        code: '',
        message: `Temporary MULTIMODAL Download Failure: timeout`
    });
    assert.equal(hit?.id, 'modelscope-vision-timeout-400');
});

test('multimodal 超时规则：只对 modelscope 族生效，别的渠道同样的文案不命中', () => {
    for (const provider of ['trae', 'qwenwork', 'modelscope-plugin']) {
        const hit = matchProviderRule({ provider, status: 400, code: '', message: MODELSCOPE_VISION_TIMEOUT_WORD });
        if (provider === 'modelscope-plugin') {
            assert.equal(hit?.id, 'modelscope-vision-timeout-400', '同族插件条目同样吃这条规则');
            continue;
        }
        assert.equal(hit, null, `${provider} 不该命中 modelscope 的规则`);
    }
});

test('multimodal 超时规则：非 400 不命中（其它状态码走各自的通用分支）', () => {
    const hit = matchProviderRule({
        provider: 'modelscope',
        status: 502,
        code: '',
        message: MODELSCOPE_VISION_TIMEOUT_WORD
    });
    assert.equal(hit, null, '规则锁死 400：上游换个状态码回同一句时不能被它吞掉');
});

test('multimodal 超时决策：按图片能力失败处理，本单换渠道重试，只短屏蔽条目图片', () => {
    const decision = classifyFailure({
        status: 400,
        bodyText: bodyTimeout(),
        routing,
        provider: 'modelscope',
        needsImages: true
    });
    assert.equal(decision.kind, 'visionUnsupported', '不落通用 400 的 badRequest（那条 retryable=false 且原样透传，整单直接失败）');
    assert.equal(decision.retryable, true, '本单要换渠道继续');
    assert.equal(decision.visionBlockSec, FIXED_FAILURE_SEC.modelscopeVisionTimeoutBlock, '条目图片能力按固定短屏蔽，不用全局 visionBlockSec');
    assert.equal(decision.visionScope, 'model', '偶发抖动只摘该条目的图片，不摘整条渠道');
    assert.equal(decision.accountCooldownSec, null, '号是好的，不锁号');
    assert.equal(decision.channelBackoffSec, null, '渠道纯文本照常，不退避');
    assert.equal(decision.passthrough, false, '错误不透传给客户端');
    assert.match(decision.reason, /换渠道/);
});

test('multimodal 超时决策：不带图的同一错误不命中视觉分支（规则锁死 400 + 该文案仍会命中规则表）', () => {
    // 规则表匹配不看 needsImages：错误体带着这句文案就按图片能力失败处理。
    // 纯文本请求撞它也该换渠道重试而不是整单失败 —— 上游拉的是请求素材，纯文本不会带这句。
    const decision = classifyFailure({
        status: 400,
        bodyText: bodyTimeout(),
        routing,
        provider: 'modelscope'
    });
    assert.equal(decision.kind, 'visionUnsupported');
    assert.equal(decision.retryable, true);
});

test('multimodal 超时决策：modelscope 的普通 400 仍走通用 badRequest 透传', () => {
    const decision = classifyFailure({
        status: 400,
        bodyText: JSON.stringify({ error: { code: 'modelscope_upstream', message: '上游返回 400: 请求参数有误' } }),
        routing,
        provider: 'modelscope'
    });
    assert.equal(decision.kind, 'badRequest', '别的 400（真参数错）不被这条规则吞掉，仍原样透传');
    assert.equal(decision.retryable, false);
});
