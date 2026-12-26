import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure, isQuotaExhausted } from '../src/failurePolicy.js';
import { shouldPunishChannel } from '../src/proxy.js';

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

test('429 额度耗尽：只冷却该号，采信上游 60 秒恢复时间（保 60s 下限）、不退避渠道、不加失败换号锁', () => {
    const decision = classifyFailure({ status: 429, bodyText: bodyTraeCnQuota(), routing, provider: 'trae-cn' });
    assert.equal(decision.kind, 'quota', '额度类不走 rateLimit，否则第二条就升级成锁号 + 渠道退避');
    assert.equal(decision.retryable, true);
    // 上游给了 60 秒恢复时间就按 60 秒（不再因短于配置 300 秒被丢弃、也不再额外抖动）
    assert.ok(Math.abs(decision.accountCooldownSec - 60) <= 2, `冷却 ${decision.accountCooldownSec}`);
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

test('429 额度耗尽：上游 reset_at 短于 60 秒时保 60 秒下限、不加失败换号锁', () => {
    const body = JSON.stringify({
        error: { code: 'insufficient_quota', message: '额度不足', reset_at: Date.now() + 20000 }
    });
    const decision = classifyFailure({ status: 429, bodyText: body, routing, provider: 'custom-x' });
    assert.equal(decision.kind, 'quota');
    assert.equal(decision.retryable, true);
    assert.equal(decision.punishChannel, false);
    assert.equal(shouldPunishChannel(decision), false, 'punishChannel=false 时 shouldPunishChannel 必须判不加换号锁');
    assert.ok(Math.abs(decision.accountCooldownSec - 60) <= 1, `冷却 ${decision.accountCooldownSec}`);
});

test('402 额度耗尽：punishChannel=false 且 shouldPunishChannel 为 false，20 秒恢复时间保 60 秒下限', () => {
    const body = JSON.stringify({
        error: { code: 'points_exceeded', message: '积分耗尽', reset_at: Date.now() + 20000 }
    });
    const decision = classifyFailure({ status: 402, bodyText: body, routing, provider: 'custom-x' });
    assert.equal(decision.kind, 'quota');
    assert.equal(decision.retryable, true);
    assert.equal(decision.punishChannel, false);
    assert.equal(decision.channelBackoffSec, null);
    assert.equal(shouldPunishChannel(decision), false, '402 不再触发 proxy 的失败换号锁');
    assert.ok(Math.abs(decision.accountCooldownSec - 60) <= 1, `冷却 ${decision.accountCooldownSec}`);
});

test('错误体 retry_after 键与 HTTP Retry-After 响应头都作为恢复时间来源', () => {
    const bodyKey = classifyFailure({
        status: 429,
        bodyText: JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'busy', retry_after: 120 } }),
        routing
    });
    assert.equal(bodyKey.kind, 'rateLimit');
    assert.ok(Math.abs(bodyKey.accountCooldownSec - 120) <= 2, `body retry_after 冷却 ${bodyKey.accountCooldownSec}`);

    const headerSec = classifyFailure({
        status: 429,
        bodyText: JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'busy' } }),
        routing,
        retryAfterHeader: '90'
    });
    assert.equal(headerSec.kind, 'rateLimit');
    assert.ok(Math.abs(headerSec.accountCooldownSec - 90) <= 2, `header 秒数冷却 ${headerSec.accountCooldownSec}`);

    const headerHttpDate = classifyFailure({
        status: 429,
        bodyText: JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'busy' } }),
        routing,
        retryAfterHeader: new Date(Date.now() + 150000).toUTCString()
    });
    assert.equal(headerHttpDate.kind, 'rateLimit');
    assert.ok(Math.abs(headerHttpDate.accountCooldownSec - 150) <= 3, `header HTTP 日期冷却 ${headerHttpDate.accountCooldownSec}`);

    // Retry-After 在 reset_at 缺失时也对额度 429 生效（采信并保下限）
    const quotaHeader = classifyFailure({
        status: 429,
        bodyText: JSON.stringify({ error: { code: 'insufficient_quota', message: '额度不足' } }),
        routing,
        retryAfterHeader: '120'
    });
    assert.equal(quotaHeader.kind, 'quota');
    assert.equal(quotaHeader.punishChannel, false);
    assert.ok(Math.abs(quotaHeader.accountCooldownSec - 120) <= 2, `额度 Retry-After 冷却 ${quotaHeader.accountCooldownSec}`);

    // 错误体非 JSON（或空串）时 Retry-After 响应头照样采信
    const headerOnly = classifyFailure({
        status: 429,
        bodyText: '',
        routing,
        retryAfterHeader: '45'
    });
    assert.equal(headerOnly.kind, 'rateLimit');
    assert.ok(Math.abs(headerOnly.accountCooldownSec - 60) <= 1, `非 JSON 体 + Retry-After 45s 保 60s 下限，实际 ${headerOnly.accountCooldownSec}`);
    const headerOnly90 = classifyFailure({
        status: 429,
        bodyText: 'plain text upstream error',
        routing,
        retryAfterHeader: '90'
    });
    assert.ok(Math.abs(headerOnly90.accountCooldownSec - 90) <= 2, `非 JSON 体 + Retry-After 90s 冷却 ${headerOnly90.accountCooldownSec}`);

    // 超 24 小时信任上限与过去的 Retry-After 不采信，回落兜底抖动
    const tooFar = classifyFailure({
        status: 429,
        bodyText: '{}',
        routing,
        retryAfterHeader: String(48 * 3600)
    });
    assert.ok(tooFar.accountCooldownSec >= 240 && tooFar.accountCooldownSec <= 360, `超上限回兜底 ${tooFar.accountCooldownSec}`);
});

test('403 / 400 额度耗尽兜底：按额度只冷却该号、不加失败换号锁、可重试', () => {
    const q403 = classifyFailure({
        status: 403,
        bodyText: JSON.stringify({ error: { code: 'insufficient_quota', message: 'insufficient balance for this request' } }),
        routing,
        provider: 'custom-x'
    });
    assert.equal(q403.kind, 'quota');
    assert.equal(q403.retryable, true);
    assert.equal(q403.punishChannel, false);
    assert.equal(q403.channelBackoffSec, null);
    assert.equal(shouldPunishChannel(q403), false);
    assert.ok(q403.accountCooldownSec >= 240 && q403.accountCooldownSec <= 360, `403 额度冷却 ${q403.accountCooldownSec}`);

    const q400 = classifyFailure({
        status: 400,
        bodyText: JSON.stringify({ error: { code: 'bad_request', message: '积分余额不足，请充值后再试' } }),
        routing,
        provider: 'custom-x'
    });
    assert.equal(q400.kind, 'quota');
    assert.equal(q400.retryable, true);
    assert.equal(q400.punishChannel, false);
    assert.equal(shouldPunishChannel(q400), false);

    // 403/400 额度带恢复时间也采信（保 60 秒下限）
    const q403Reset = classifyFailure({
        status: 403,
        bodyText: JSON.stringify({ error: { code: 'quota_exceeded', message: 'quota exceeded', retry_after: 180 } }),
        routing,
        provider: 'custom-x'
    });
    assert.equal(q403Reset.kind, 'quota');
    assert.ok(Math.abs(q403Reset.accountCooldownSec - 180) <= 2, `403 额度 retry_after 冷却 ${q403Reset.accountCooldownSec}`);
});

test('非额度 403 / 400 不被额度兜底误吞：保持原分级', () => {
    const forbidden = classifyFailure({
        status: 403,
        bodyText: JSON.stringify({ error: { code: 'permission_denied', message: 'access denied for this endpoint' } }),
        routing,
        provider: 'custom-x'
    });
    assert.notEqual(forbidden.kind, 'quota');

    const badParam = classifyFailure({
        status: 400,
        bodyText: JSON.stringify({ error: { code: 'invalid_request_error', message: 'invalid temperature value' } }),
        routing,
        provider: 'custom-x'
    });
    assert.equal(badParam.kind, 'badRequest');
    assert.equal(badParam.retryable, false);
    assert.equal(shouldPunishChannel(badParam), false, 'badRequest 由 shouldPunishChannel 豁免换号锁');
});
