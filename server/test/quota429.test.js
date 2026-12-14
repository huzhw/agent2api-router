import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure, isQuotaExhausted } from '../src/failurePolicy.js';

/** 测试用路由参数：与默认值一致 */
const routing = {
    accountCooldownSec: 300,
    accountHardBlockSec: 1800,
    accountCooldownJitterPct: 20,
    accountCooldownMinSec: 5
};

/** Trae CN 的真实额度回执（2026-12-14 16:27 触发 429 升级的那一条，reset_at 只有 60 秒） */
function bodyTraeCnQuota() {
    return JSON.stringify({
        error: {
            message: "Trae CN: Your requests have exceeded the quota.",
            reset_at: Date.now() + 60000,
            reset_at_text: '2026/12/14 16:28:03',
            type: 'rate_limit_exceeded'
        }
    });
}

/** Trae 主条目的套餐额度回执（带业务码 trae_plan_limit） */
function bodyTraePlanLimit() {
    return JSON.stringify({
        error: {
            code: 'trae_plan_limit',
            message: 'Trae 当前模型或套餐额度不足',
            reset_at: Date.now() + 1800000,
            reset_at_text: '2026/12/14 16:57:03',
            type: 'rate_limit_exceeded'
        }
    });
}

test('额度判定：认 Trae CN 的 exceeded the quota 文案', () => {
    assert.equal(isQuotaExhausted({
        code: '',
        message: 'Trae CN: Your requests have exceeded the quota.'
    }), true);
});

test('额度判定：认 trae_plan_limit 业务码（中文文案也认）', () => {
    assert.equal(isQuotaExhausted({ code: 'trae_plan_limit', message: '套餐额度不足' }), true);
    assert.equal(isQuotaExhausted({ code: '', message: 'Trae 当前模型或套餐额度不足' }), true);
});

test('额度判定：认 OpenAI 的 insufficient_quota / insufficient balance', () => {
    assert.equal(isQuotaExhausted({
        code: 'insufficient_quota',
        message: 'You exceeded your current quota, please check your plan and billing details.'
    }), true);
    assert.equal(isQuotaExhausted({ code: '', message: 'usage limit reached: insufficient balance (1008)' }), true);
});

test('额度判定：真限流不误判', () => {
    assert.equal(isQuotaExhausted({ code: 'trae_rate_limited', message: 'Trae 触发上游频率限制（4011），请稍后重试' }), false);
    assert.equal(isQuotaExhausted({
        code: '',
        message: "Trae CN: We're sorry, your requests have exceeded the rate limit. Please wait and try again later. (code 4011)"
    }), false);
});

test('额度判定：裸码 quota + 限流文案不误判（有渠道用 code:quota 表示限流窗口）', () => {
    assert.equal(isQuotaExhausted({ code: 'quota', message: 'busy' }), false);
});

test('429 额度耗尽：只冷却该号，不退避渠道、不加失败换号锁', () => {
    const decision = classifyFailure({ status: 429, bodyText: bodyTraeCnQuota(), routing, provider: 'trae-cn' });
    assert.equal(decision.kind, 'quota', '额度类不走 rateLimit，否则第二条就升级成锁号 + 渠道退避');
    assert.equal(decision.retryable, true);
    // 上游给的 60 秒是网关兜底，不采信；按配置 300 秒 ±20% 冷却
    assert.ok(decision.accountCooldownSec >= 240, `冷却 ${decision.accountCooldownSec}`);
    assert.ok(decision.accountCooldownSec <= 360, `冷却 ${decision.accountCooldownSec}`);
    assert.equal(decision.channelBackoffSec, null);
    assert.equal(decision.punishChannel, false);
    assert.equal(decision.modelExcludeSec, null, '条目级排除交给条目熔断（跨号才判）');
    assert.match(decision.reason, /额度耗尽/);
    assert.match(decision.reason, /非风控/);
});

test('429 额度耗尽：上游给的真实恢复时间（30 分钟）照用', () => {
    const decision = classifyFailure({ status: 429, bodyText: bodyTraePlanLimit(), routing, provider: 'trae' });
    assert.equal(decision.kind, 'quota');
    assert.ok(Math.abs(decision.accountCooldownSec - 1800) <= 2, `冷却 ${decision.accountCooldownSec}`);
    assert.equal(decision.channelBackoffSec, null);
});

test('429 真限流：仍按 rateLimit（会正常计入 429 升级）', () => {
    const decision = classifyFailure({
        status: 429,
        bodyText: JSON.stringify({
            error: { code: 'trae_rate_limited', message: 'Trae 触发上游频率限制（4011），请稍后重试' }
        }),
        routing,
        provider: 'trae'
    });
    assert.equal(decision.kind, 'rateLimit');
});

test('额度判定对所有接入生效（zcode2api 的 429 同样按额度类处理）', () => {
    const decision = classifyFailure({
        status: 429,
        bodyText: bodyTraeCnQuota(),
        routing,
        provider: 'zcode',
        accessId: 'zcode2api'
    });
    assert.equal(decision.kind, 'quota', '额度是号的问题，与接入无关');
});
