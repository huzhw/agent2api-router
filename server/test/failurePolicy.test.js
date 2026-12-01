import test from 'node:test';
import assert from 'node:assert/strict';
import {
    classifyFailure,
    createRetryBudget,
    parseErrorBody,
    upstreamRecoverAtMs,
    withJitter
} from '../src/failurePolicy.js';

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
    slowAccountCooldownSec: 300
};

test('错误体解析：JSON 与纯文本', () => {
    assert.deepEqual(
        parseErrorBody('{"error":{"code":"x","message":"y"}}'),
        { code: 'x', message: 'y', upstreamCode: null }
    );
    // 上游业务码：数字与数字字符串都认（LobsterAI 40302 就靠它识别）
    assert.deepEqual(
        parseErrorBody('{"error":{"code":"lobsterai_upstream","message":"未接受","upstream_code":40302}}'),
        { code: 'lobsterai_upstream', message: '未接受', upstreamCode: 40302 }
    );
    assert.deepEqual(
        parseErrorBody('{"error":{"code":"x","message":"y","upstreamCode":"40302"}}'),
        { code: 'x', message: 'y', upstreamCode: 40302 }
    );
    assert.equal(parseErrorBody('oops'), null);
    assert.equal(parseErrorBody('{"broken":'), null);
});

test('429 用上游给的精确恢复时间，不加抖动', () => {
    const at = Date.now() + 600000;
    const decision = classifyFailure({
        status: 429,
        bodyText: JSON.stringify({ error: { code: 'quota', message: 'busy', reset_at: at } }),
        routing
    });
    assert.equal(decision.kind, 'rateLimit');
    assert.equal(decision.retryable, true);
    assert.ok(Math.abs(decision.accountCooldownSec - 600) <= 2, `冷却 ${decision.accountCooldownSec}`);
});

test('429 上游时间短于配置值（网关兜底 60 秒）时不采信，按配置值冷却', () => {
    const decision = classifyFailure({
        status: 429,
        bodyText: JSON.stringify({ error: { code: 'rate_limit', message: 'busy', retry_after_secs: 60 } }),
        routing
    });
    assert.equal(decision.kind, 'rateLimit');
    // 配置 300 秒 ±20% → 240–360 秒，不能按上游的 60 秒放行
    assert.ok(decision.accountCooldownSec >= 240, `冷却 ${decision.accountCooldownSec}`);
    assert.ok(decision.accountCooldownSec <= 360, `冷却 ${decision.accountCooldownSec}`);
});

test('429 没给恢复时间：走兜底值并在 ±20% 内抖动', () => {
    const decision = classifyFailure({ status: 429, bodyText: '{}', routing });
    assert.ok(decision.accountCooldownSec >= 240, `冷却 ${decision.accountCooldownSec}`);
    assert.ok(decision.accountCooldownSec <= 360, `冷却 ${decision.accountCooldownSec}`);
});

test('402 余额耗尽：按上游 reset_at 冷却该号，可换渠道重试', () => {
    const at = Date.now() + 180000;
    const decision = classifyFailure({
        status: 402,
        bodyText: JSON.stringify({ error: { code: 'dumate_quota_exhausted', message: '积分耗尽', reset_at: at } }),
        routing
    });
    assert.equal(decision.kind, 'quota');
    assert.equal(decision.retryable, true);
    assert.ok(Math.abs(decision.accountCooldownSec - 180) <= 2, `冷却 ${decision.accountCooldownSec}`);
});

test('402 没给恢复时间：走兜底值冷却，不留空窗让坏号反复被选中', () => {
    const decision = classifyFailure({ status: 402, bodyText: '{}', routing });
    assert.equal(decision.kind, 'quota');
    assert.ok(decision.accountCooldownSec >= 240, `冷却 ${decision.accountCooldownSec}`);
});

test('抖动只放大在配置值上，且有下限', () => {
    const value = withJitter(100, 20);
    assert.ok(value >= 80 && value <= 120);
    assert.equal(withJitter(0, 20), 0);
    const extreme = withJitter(1, 100);
    assert.ok(extreme >= 1 && extreme <= 2, `抖动结果 ${extreme} 应在 1–2 之间`);
});

test('403 永久失效：不重试，长期隔离', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: '{"error":{"code":"codingplan","message":"AtomGit 账号没有有效 CodingPlan"}}',
        routing
    });
    assert.equal(decision.kind, 'permanent');
    assert.equal(decision.retryable, false);
    assert.ok(decision.accountCooldownSec > 60000, `冷却 ${decision.accountCooldownSec}`);
});

test('403 特性限制：只打工具标记，不冷却整号', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: '{"error":{"code":"client_not_supported","message":"当前登录凭证仅支持单轮无工具请求"}}',
        routing
    });
    assert.equal(decision.kind, 'feature');
    assert.equal(decision.featureBlock, 'tools');
    assert.equal(decision.accountCooldownSec, null);
    assert.equal(decision.retryable, false);
});

test('403 上游繁忙（系统繁忙 / 使用人数较多）：可重试 + 账号软冷却，不按凭证失效处理', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: '{"error":{"code":"810001","message":"AutoClaw 上游请求失败（HTTP 403）：当前使用人数较多，系统繁忙，请稍后重试，或升级为连续包月会员","type":"invalid_request_error"}}',
        routing
    });
    assert.equal(decision.kind, 'upstreamBusy');
    assert.equal(decision.retryable, true);
    assert.equal(decision.passthrough, false);
    assert.ok(decision.accountCooldownSec >= 5, `冷却 ${decision.accountCooldownSec}`);
});

test('route_empty 能力未声明：不重试并标记能力缺失', () => {
    const decision = classifyFailure({
        status: 503,
        bodyText: '{"error":{"code":"route_empty","message":"此路由组没有可用成员：该模型不支持工具调用，已跳过"}}',
        routing
    });
    assert.equal(decision.kind, 'routeEmptyCapability');
    assert.equal(decision.retryable, false);
    assert.equal(decision.capabilityUnknown, true);
});

test('route_empty 其它原因：可重试并排除条目', () => {
    const decision = classifyFailure({
        status: 503,
        bodyText: '{"error":{"code":"route_empty","message":"此路由组没有参与成员"}}',
        routing
    });
    assert.equal(decision.kind, 'routeEmptyOther');
    assert.equal(decision.retryable, true);
    assert.equal(decision.modelExcludeSec, 60);
});

test('400 / 404：不重试、不冷却、透传', () => {
    const bad = classifyFailure({ status: 400, bodyText: '{"error":{"message":"bad"}}', routing });
    assert.equal(bad.retryable, false);
    assert.equal(bad.accountCooldownSec, null);
    assert.equal(bad.passthrough, true);

    const missing = classifyFailure({ status: 404, bodyText: '{}', routing });
    assert.equal(missing.kind, 'notFound');
    assert.equal(missing.retryable, false);
});

test('LobsterAI 40302 风控：锁号 4 小时 + 渠道退避 2 小时，本单换渠道重试', () => {
    const body = JSON.stringify({
        error: {
            code: 'lobsterai_upstream',
            message: 'LobsterAI 未接受本次请求，请检查模型和请求参数',
            type: 'invalid_request_error',
            upstream_code: 40302
        }
    });
    const decision = classifyFailure({ status: 400, bodyText: body, routing, provider: 'lobsterai' });
    assert.equal(decision.kind, 'channelFreeze');
    assert.equal(decision.retryable, true);
    assert.equal(decision.passthrough, false);
    assert.equal(decision.accountCooldownSec, 14400);
    assert.equal(decision.channelBackoffSec, 7200);
});

test('同一个 40302 码在别的渠道不触发渠道冻结', () => {
    const body = JSON.stringify({ error: { code: 'other_upstream', message: 'x', upstream_code: 40302 } });
    const decision = classifyFailure({ status: 400, bodyText: body, routing, provider: 'autoclaw' });
    assert.equal(decision.kind, 'badRequest');
    assert.equal(decision.accountCooldownSec, null);
    assert.equal(decision.channelBackoffSec, null);
});

test('LobsterAI 普通 400（没有 40302）仍按客户端错误透传', () => {
    const decision = classifyFailure({
        status: 400,
        bodyText: '{"error":{"code":"lobsterai_upstream","message":"bad"}}',
        routing,
        provider: 'lobsterai'
    });
    assert.equal(decision.kind, 'badRequest');
    assert.equal(decision.retryable, false);
    assert.equal(decision.accountCooldownSec, null);
    assert.equal(decision.channelBackoffSec, null);
});

test('5xx / 连接失败 / 超时：可重试', () => {
    assert.equal(classifyFailure({ status: 500, bodyText: '', routing }).retryable, true);
    assert.equal(classifyFailure({ status: 502, bodyText: '', routing }).channelBackoffSec, 10);
    assert.equal(classifyFailure({ kind: 'network', routing }).retryable, true);
    const timeout = classifyFailure({ kind: 'timeout', routing });
    assert.equal(timeout.retryable, true);
    assert.equal(timeout.channelBackoffSec, 120);
    assert.ok(timeout.accountCooldownSec > 0);
});

test('重试预算：前三次放行，超限拦住，窗口滚动后恢复', () => {
    const budget = createRetryBudget({ ratio: 0.2, windowMs: 1000, minRetries: 3 });
    const now = 1000000;
    budget.record(false, now);
    assert.equal(budget.allowed(now), true);
    budget.record(true, now);
    budget.record(true, now);
    budget.record(true, now);
    assert.equal(budget.allowed(now), false);
    // 窗口滑过之后旧事件过期，预算恢复
    assert.equal(budget.allowed(now + 2000), true);
});

test('恢复时间解析：毫秒、秒、相对秒数都能认', () => {
    const now = 1700000000000;
    const millis = upstreamRecoverAtMs(`{"reset_at":${now + 60000}}`, now);
    assert.equal(millis, now + 60000);

    const seconds = upstreamRecoverAtMs(`{"resetAt":${Math.floor((now + 60000) / 1000)}}`, now);
    assert.equal(seconds, now + 60000);

    const relative = upstreamRecoverAtMs('{"retry_after_secs":30}', now);
    assert.equal(relative, now + 30000);

    assert.equal(upstreamRecoverAtMs('{}', now), null);
});
