import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure } from '../src/failurePolicy.js';
import { matchProviderRule, LOBSTERAI_RISK_CODE } from '../src/providerFailureRules.js';

/**
 * 失败分级按接入隔离（2026-12-08）：
 * Agent2API 专属的判定（网关自身 Key 失效、503 route_empty、网关限制器拦下、渠道专属规则表）
 * 只对 agent2api 生效；别的接入（zcode2api 等）走自己的 classifyError，不能被这些分支误判。
 */

const ROUTE_EMPTY_BODY = JSON.stringify({ error: { code: 'route_empty', message: '组内没有可用成员' } });
const LIMITER_BODY = JSON.stringify({ error: { code: 'service_unavailable', message: '所有启用中的账号都被限制器拦下' } });
const GATEWAY_KEY_BODY = JSON.stringify({ error: { code: 'invalid_api_key', type: 'invalid_api_key', message: 'Unauthorized: invalid or missing API key' } });

test('503 route_empty：Agent2API 认，别的接入不认', () => {
    const a2a = classifyFailure({ status: 503, bodyText: ROUTE_EMPTY_BODY, routing: {} });
    assert.equal(a2a.kind, 'routeEmptyOther');
    const z2a = classifyFailure({ status: 503, bodyText: ROUTE_EMPTY_BODY, routing: {}, accessId: 'zcode2api' });
    assert.equal(z2a.kind, 'serverError', 'zcode2api 的 503 走通用服务端错误');
});

test('503 网关限制器拦下：只对 Agent2API 生效', () => {
    const a2a = classifyFailure({ status: 503, bodyText: LIMITER_BODY, routing: {} });
    assert.equal(a2a.kind, 'gatewayLimiterBlocked');
    const z2a = classifyFailure({ status: 503, bodyText: LIMITER_BODY, routing: {}, accessId: 'zcode2api' });
    assert.notEqual(z2a.kind, 'gatewayLimiterBlocked');
});

test('401 网关自身 Key 失效：只对 Agent2API 生效', () => {
    const a2a = classifyFailure({ status: 401, bodyText: GATEWAY_KEY_BODY, routing: {} });
    assert.equal(a2a.kind, 'auth');
    assert.equal(a2a.retryable, false, '网关 Key 坏了不重试');
    const z2a = classifyFailure({ status: 401, bodyText: GATEWAY_KEY_BODY, routing: {}, accessId: 'zcode2api' });
    assert.equal(z2a.retryable, true, 'zcode2api 的 401 交给它自己的 classifyError（冷却该号、换渠道重试）');
});

test('渠道专属规则表按接入隔离', () => {
    const body = JSON.stringify({ error: { code: 'upstream_error', message: '上游拒绝', upstream_code: LOBSTERAI_RISK_CODE } });
    const a2a = classifyFailure({ status: 400, bodyText: body, routing: {}, provider: 'lobsterai' });
    assert.equal(a2a.kind, 'channelFreeze', 'Agent2API 的 LobsterAI 风控码照旧命中');
    const z2a = classifyFailure({ status: 400, bodyText: body, routing: {}, provider: 'lobsterai', accessId: 'zcode2api' });
    assert.equal(z2a.kind, 'badRequest', 'zcode2api 不吃 Agent2API 的渠道规则');
    assert.equal(matchProviderRule({ provider: 'lobsterai', status: 400, code: 'upstream_error', message: '上游拒绝', upstreamCode: LOBSTERAI_RISK_CODE, accessId: 'zcode2api' }), null);
});

test('通用 HTTP 分级对所有接入一致（429 / 5xx / 超时）', () => {
    const rateLimit = classifyFailure({ status: 429, bodyText: '', routing: {}, accessId: 'zcode2api' });
    assert.equal(rateLimit.kind, 'rateLimit');
    const serverError = classifyFailure({ status: 502, bodyText: '', routing: {}, accessId: 'zcode2api' });
    assert.equal(serverError.kind, 'serverError');
    const timeout = classifyFailure({ kind: 'timeout', routing: {}, accessId: 'zcode2api' });
    assert.equal(timeout.kind, 'timeout');
});
