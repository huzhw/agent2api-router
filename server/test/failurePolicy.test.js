import test from 'node:test';
import assert from 'node:assert/strict';
import {
    classifyFailure,
    classifyStreamFrameFailure,
    createRetryBudget,
    parseErrorBody,
    upstreamRecoverAtMs,
    withJitter
} from '../src/failurePolicy.js';
import { readStreamFrameError } from '../src/proxy.js';
import { FIXED_FAILURE_SEC } from '../../shared/failureDurations.js';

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
        { code: 'x', type: '', message: 'y', credentialScope: '', upstreamCode: null }
    );
    // 上游业务码：数字与数字字符串都认（LobsterAI 40302 就靠它识别）
    assert.deepEqual(
        parseErrorBody('{"error":{"code":"lobsterai_upstream","message":"未接受","upstream_code":40302}}'),
        { code: 'lobsterai_upstream', type: '', message: '未接受', credentialScope: '', upstreamCode: 40302 }
    );
    assert.deepEqual(
        parseErrorBody('{"error":{"code":"x","message":"y","upstreamCode":"40302"}}'),
        { code: 'x', type: '', message: 'y', credentialScope: '', upstreamCode: 40302 }
    );
    // 网关自身 401 用 type 标识（invalid_api_key），与上游渠道的 code 分开取
    assert.equal(
        parseErrorBody('{"error":{"message":"Unauthorized: invalid or missing API key","type":"invalid_api_key"}}').type,
        'invalid_api_key'
    );
    // 凭证作用域：网关输出 snake_case，插件协议可能给 camelCase，两种都认
    assert.equal(
        parseErrorBody('{"error":{"code":"officeace_model_error","message":"上游返回 401","credential_scope":"model"}}').credentialScope,
        'model'
    );
    assert.equal(
        parseErrorBody('{"error":{"code":"officeace_model_error","message":"上游返回 401","credentialScope":"provider"}}').credentialScope,
        'provider'
    );
    assert.equal(parseErrorBody('oops'), null);
    assert.equal(parseErrorBody('{"broken":'), null);
});

test('错误体解析：{"error":"一句话"} 的字符串写法也要能取到 message', () => {
    // OpenAI 兼容上游常见的简写：error 直接是字符串。原来 message 取到空串，
    // 按文案认的规则（永久失效 / 繁忙 / 特性限制 / 渠道专属文案）在这类错误体上全部失效。
    assert.deepEqual(
        parseErrorBody('{"error":"没有有效套餐"}'),
        { code: '', type: '', message: '没有有效套餐', credentialScope: '', upstreamCode: null }
    );
    const decision = classifyFailure({ status: 403, bodyText: '{"error":"没有有效套餐"}', routing });
    assert.equal(decision.kind, 'permanent', '字符串 error 里的「没有有效套餐」也要按永久失效处理');
    assert.equal(decision.retryable, false);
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

test('429 上游给了恢复时间就采信，只保 60 秒下限', () => {
    const decision = classifyFailure({
        status: 429,
        bodyText: JSON.stringify({ error: { code: 'rate_limit', message: 'busy', retry_after_secs: 60 } }),
        routing
    });
    assert.equal(decision.kind, 'rateLimit');
    // 上游说 60 秒就按 60 秒（不再被配置的 300 秒兜底顶掉）；网关兜底也是 60 秒，正好是下限
    assert.ok(Math.abs(decision.accountCooldownSec - 60) <= 2, `冷却 ${decision.accountCooldownSec}`);
});

test('429 上游恢复时间短于 60 秒时按 60 秒下限冷却', () => {
    const decision = classifyFailure({
        status: 429,
        bodyText: JSON.stringify({ error: { code: 'rate_limit', message: 'busy', retry_after_secs: 20 } }),
        routing
    });
    assert.equal(decision.kind, 'rateLimit');
    // 20 秒太短（可能只是本分钟窗口满了），保 60 秒下限
    assert.ok(Math.abs(decision.accountCooldownSec - 60) <= 2, `冷却 ${decision.accountCooldownSec}`);
});

test('429 上游给的长恢复时间照采信，不被兜底值截短', () => {
    const decision = classifyFailure({
        status: 429,
        bodyText: JSON.stringify({ error: { code: 'rate_limit', message: 'busy', retry_after_secs: 900 } }),
        routing
    });
    assert.equal(decision.kind, 'rateLimit');
    assert.ok(Math.abs(decision.accountCooldownSec - 900) <= 2, `冷却 ${decision.accountCooldownSec}`);
});

test('429 没给恢复时间：走兜底值并在 ±20% 内抖动', () => {
    const decision = classifyFailure({ status: 429, bodyText: '{}', routing });
    assert.ok(decision.accountCooldownSec >= 240, `冷却 ${decision.accountCooldownSec}`);
    assert.ok(decision.accountCooldownSec <= 360, `冷却 ${decision.accountCooldownSec}`);
});

test('402 余额耗尽：按上游 reset_at 冷却该号，可换渠道重试、不加失败换号锁', () => {
    const at = Date.now() + 180000;
    const decision = classifyFailure({
        status: 402,
        bodyText: JSON.stringify({ error: { code: 'dumate_quota_exhausted', message: '积分耗尽', reset_at: at } }),
        routing
    });
    assert.equal(decision.kind, 'quota');
    assert.equal(decision.retryable, true);
    assert.equal(decision.punishChannel, false);
    assert.equal(decision.channelBackoffSec, null);
    assert.ok(Math.abs(decision.accountCooldownSec - 180) <= 2, `冷却 ${decision.accountCooldownSec}`);
});

test('402 没给恢复时间：走兜底值冷却，不留空窗让坏号反复被选中', () => {
    const decision = classifyFailure({ status: 402, bodyText: '{}', routing });
    assert.equal(decision.kind, 'quota');
    assert.equal(decision.punishChannel, false);
    assert.ok(decision.accountCooldownSec >= 240, `冷却 ${decision.accountCooldownSec}`);
});

test('401 网关自身 Key 失效：不重试，原样回客户端', () => {
    // 网关中间件：只有 type，没有业务码
    const middleware = classifyFailure({
        status: 401,
        bodyText: '{"error":{"message":"Unauthorized: invalid or missing API key","type":"invalid_api_key"}}',
        routing
    });
    assert.equal(middleware.kind, 'auth');
    assert.equal(middleware.retryable, false);
    assert.equal(middleware.passthrough, true);

    // 模型级 Key 校验：带业务码
    const modelKey = classifyFailure({
        status: 401,
        bodyText: '{"error":{"code":"model_api_key_required","message":"模型调用必须选择并携带 API Key"}}',
        routing
    });
    assert.equal(modelKey.retryable, false);
    assert.equal(modelKey.passthrough, true);
});

test('401 上游账号凭证失效：锁号 + 本单换渠道重试', () => {
    const decision = classifyFailure({
        status: 401,
        bodyText: '{"error":{"code":"trae_model_error","credential_scope":"account","message":"上游返回 401"}}',
        routing
    });
    assert.equal(decision.kind, 'auth');
    assert.equal(decision.retryable, true);
    assert.equal(decision.passthrough, false);
    // 1800 秒 ±20% → 1440–2160 秒
    assert.ok(decision.accountCooldownSec >= 1440 && decision.accountCooldownSec <= 2160, `冷却 ${decision.accountCooldownSec}`);
    // 账号级凭证：只锁号，不排除条目
    assert.equal(decision.modelExcludeSec, null);
});

test('401 无 code 也无网关标记：当上游凭证失效，必须换渠道重试（OfficeAce APIG.1009）', () => {
    // 实测原文（2026-12-07）：插件把上游 401 包成只有 message，没有 code / type / credential_scope。
    // 旧判据「没有业务码 = 网关自身」会判成不重试 + 原样透传，整单直接失败。
    const decision = classifyFailure({
        status: 401,
        bodyText: JSON.stringify({
            error: {
                message: 'OfficeAce（华为 MaaS）返回 HTTP 401：{"error_msg":"AppKey or AppSecret is invalid",'
                    + '"error_code":"APIG.1009","request_id":"x"}'
            }
        }),
        routing
    });
    assert.equal(decision.kind, 'auth');
    assert.equal(decision.retryable, true, '上游 401 必须能换渠道重试');
    assert.equal(decision.passthrough, false, '不能原样透传给客户端');
    assert.ok(decision.accountCooldownSec >= 1440, `冷却 ${decision.accountCooldownSec}`);
});

test('401 网关自身鉴权：code / type / 固定文案三路都认，仍不重试', () => {
    // 面板登录缺失：type = panel_login_required
    const panel = classifyFailure({
        status: 401,
        bodyText: '{"error":{"message":"请先登录管理面板","type":"panel_login_required"}}',
        routing
    });
    assert.equal(panel.retryable, false);
    assert.equal(panel.passthrough, true);

    // type 被中间层吃掉、只剩网关那句固定文案
    const byMessage = classifyFailure({
        status: 401,
        bodyText: '{"error":{"message":"Unauthorized: invalid or missing API key"}}',
        routing
    });
    assert.equal(byMessage.retryable, false);
    assert.equal(byMessage.passthrough, true);
});

test('401 共享凭证失效（provider/model）：连条目一起排除，别烧同渠道其他号', () => {
    for (const scope of ['provider', 'model']) {
        const decision = classifyFailure({
            status: 401,
            bodyText: JSON.stringify({
                error: {
                    code: 'officeace_model_error',
                    credential_scope: scope,
                    message: '上游返回 401：AppKey or AppSecret is invalid'
                }
            }),
            routing
        });
        assert.equal(decision.retryable, true);
        assert.ok(decision.accountCooldownSec >= 1440, `冷却 ${decision.accountCooldownSec}`);
        assert.ok(decision.modelExcludeSec >= 1440, `条目排除 ${decision.modelExcludeSec}`);
    }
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

test('403 特性限制：只打工具标记，不冷却整号，本单换渠道重试', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: '{"error":{"code":"client_not_supported","message":"当前登录凭证仅支持单轮无工具请求"}}',
        routing
    });
    assert.equal(decision.kind, 'feature');
    assert.equal(decision.featureBlock, 'tools');
    assert.equal(decision.accountCooldownSec, null);
    assert.equal(decision.retryable, true);
    assert.equal(decision.passthrough, false);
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

test('403 区域限制：不锁号（同渠道换号没用），只排除该条目，本单换渠道重试', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: '{"error":{"code":"403","message":"上游凭证被拒绝（HTTP 403）: This model is not available in your region.","provider_code":"403","type":"invalid_request_error"}}',
        routing
    });
    assert.equal(decision.kind, 'regionBlocked');
    assert.equal(decision.retryable, true);
    // 关键：不锁号，否则一个好号会被白关一小时
    assert.equal(decision.accountCooldownSec, null);
    assert.equal(decision.channelBackoffSec, null);
    assert.equal(decision.passthrough, false);
    assert.ok(decision.modelExcludeSec > 0, `条目排除 ${decision.modelExcludeSec}`);
});

test('403 区域限制认官方错误码（unsupported_country_region_territory）', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: '{"error":{"code":"unsupported_country_region_territory","message":"Country, region, or territory not supported"}}',
        routing
    });
    assert.equal(decision.kind, 'regionBlocked');
    assert.equal(decision.retryable, true);
    assert.equal(decision.accountCooldownSec, null);
});

test('403 泛化「model is not available」（不带地区语义）仍按未识别 403 处理', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: '{"error":{"code":"403","message":"This model is not available for this account"}}',
        routing
    });
    // 不猜：可能是账号没开通，不按区域限制处理
    assert.equal(decision.kind, 'auth');
    assert.equal(decision.retryable, false);
});

test('403 号×模型权限受限（豆包工作实测）：只排除该「账号 × 模型」，本单换渠道重试', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: '{"error":{"code":"doubaowork_model_restricted","message":"豆包工作官方限制了当前模型的使用；请在官方客户端核对订阅与模型权限，未将限制提示当作正常回答","type":"invalid_request_error"}}',
        routing
    });
    assert.equal(decision.kind, 'modelRestricted');
    assert.equal(decision.retryable, true);
    // 关键：不锁整号（该号其他模型照常）、不退避渠道、不透传
    assert.equal(decision.accountCooldownSec, null);
    assert.equal(decision.channelBackoffSec, null);
    assert.equal(decision.passthrough, false);
    // 也不排除整条渠道 × 模型（那是 regionBlocked 的口径）
    assert.equal(decision.modelExcludeSec, null);
    assert.ok(decision.accountModelExcludeSec > 0, `号×模型排除 ${decision.accountModelExcludeSec}`);
});

test('403 号×模型权限受限：认文案关键词（插件没给码时的兜底）', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: '{"error":{"code":"403","message":"官方限制了当前模型的使用，请核对订阅与模型权限"}}',
        routing
    });
    assert.equal(decision.kind, 'modelRestricted');
    assert.equal(decision.retryable, true);
});

test('403 号×模型权限受限在区域限制之前判：豆包文案不含地区语义，两边不打架', () => {
    // 区域限制只收明确带地区语义的说法；豆包这类「模型权限」不按地区处理
    const decision = classifyFailure({
        status: 403,
        bodyText: '{"error":{"code":"doubaowork_model_restricted","message":"This model is not available for this account"}}',
        routing
    });
    assert.equal(decision.kind, 'modelRestricted');
});

test('403 号×模型不可用：百度搭子 model_access_denied（网关包成 dumate_upstream）不再误判凭证失效', () => {
    // 2026-12-16 实测：code 是网关包装的 dumate_upstream，原码 model_access_denied 只在 message 里；
    // 旧实现落进通用 403 兜底（auth、不重试、原样透传），客户端只看到「API Key 验证失败」。
    const decision = classifyFailure({
        status: 403,
        bodyText: '{"error":{"code":"dumate_upstream","message":"百度搭子返回 403：model_access_denied. 无权访问","type":"invalid_request_error"}}',
        routing
    });
    assert.equal(decision.kind, 'modelRestricted');
    assert.equal(decision.retryable, true);
    // 不锁整号（该号其他模型照常）、不退避渠道、不透传；只排除该「账号 × 模型」组合
    assert.equal(decision.accountCooldownSec, null);
    assert.equal(decision.channelBackoffSec, null);
    assert.equal(decision.passthrough, false);
    assert.equal(decision.modelExcludeSec, null);
    assert.ok(decision.accountModelExcludeSec > 0, `号×模型排除 ${decision.accountModelExcludeSec}`);
});

test('号×模型不可用：code 直接是 model_access_denied 也认（不依赖网关的 message 包装）', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: '{"error":{"code":"model_access_denied","message":"无权访问"}}',
        routing
    });
    assert.equal(decision.kind, 'modelRestricted');
    assert.equal(decision.retryable, true);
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

test('网关 503「所有启用中的账号都被限制器拦下」：不锁号、不退避渠道、不排除条目、不加失败换号锁（1 小时换号锁在 proxy 加）', () => {
    const decision = classifyFailure({
        status: 503,
        bodyText: '{"error":{"message":"所有启用中的账号都被限制器拦下（已跳过 1 个账号），无账号可转发：请检查余额读数与 Token 周期用量，或到账号设置的「限制器」里调整规则"}}',
        routing
    });
    assert.equal(decision.kind, 'gatewayLimiterBlocked');
    assert.equal(decision.retryable, true);
    assert.equal(decision.accountCooldownSec, null);
    assert.equal(decision.channelBackoffSec, null);
    assert.equal(decision.modelExcludeSec, null);
    assert.equal(decision.punishChannel, false);
});

test('网关 503 限制器拦下：错误体不是 JSON 时按整包文本认', () => {
    const decision = classifyFailure({
        status: 503,
        bodyText: '所有启用中的账号都被限制器拦下（已跳过 2 个账号），无账号可转发',
        routing
    });
    assert.equal(decision.kind, 'gatewayLimiterBlocked');
    assert.equal(decision.retryable, true);
});

test('网关 503 限制器拦下：普通 5xx 仍按渠道退避', () => {
    const decision = classifyFailure({ status: 503, bodyText: '{"error":{"message":"上游服务出错"}}', routing });
    assert.equal(decision.kind, 'serverError');
    assert.equal(decision.channelBackoffSec, 10);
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

test('LobsterAI 40302 风控：锁号 2 小时 + 渠道退避 1 小时，本单换渠道重试', () => {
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
    assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.lobsteraiAccountFreeze);
    assert.equal(decision.channelBackoffSec, FIXED_FAILURE_SEC.lobsteraiChannelFreeze);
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

test('502 号×模型不可用（trae-cn「当前账号未提供所选模型」）：按错误码认，不按通用 5xx 罚渠道', () => {
    // 2026-12-13 实测：trae-cn 对没开通的规格档回 502 + account_model_unavailable。
    // 旧实现只在 status===403 分支判这个码，502 落进通用 5xx（罚渠道退避 + 每单白撞一次），
    // 一天 41 次把重试预算烧光，客户端表现成「撞到失效模型就卡住」。
    const decision = classifyFailure({
        status: 502,
        bodyText: '{"error":{"code":"account_model_unavailable","message":"当前账号未提供所选模型","type":"proxy_error"}}',
        routing
    });
    assert.equal(decision.kind, 'modelRestricted');
    assert.equal(decision.retryable, true);
    // 不锁整号、不退避渠道、不透传：只让这个号在这个模型上歇着
    assert.equal(decision.accountCooldownSec, null);
    assert.equal(decision.channelBackoffSec, null);
    assert.equal(decision.passthrough, false);
    assert.ok(decision.accountModelExcludeSec > 0, `号×模型排除 ${decision.accountModelExcludeSec}`);
});

test('号×模型不可用的三个同义码都认（400 / 403 / 502 都能收口）', () => {
    for (const [status, code] of [[400, 'model_not_available_for_account'], [403, 'account_model_permissions_unknown'], [502, 'account_model_unavailable']]) {
        const decision = classifyFailure({
            status,
            bodyText: JSON.stringify({ error: { code, message: 'no such model for this account' } }),
            routing
        });
        assert.equal(decision.kind, 'modelRestricted', `${status} + ${code} 应归 modelRestricted`);
        assert.equal(decision.retryable, true);
    }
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

test('重试预算：比例配 0 = 紧急停重试，不再保底放 3 次', () => {
    // 管理台「重试占比上限」min=0；配 0 的语义是立刻停重试（readParams 的注释同口径）。
    // 原来 allowed() 一律 max(minRetries, …)，ratio=0 仍会放行 3 次，紧急开关不生效。
    const budget = createRetryBudget({
        ratio: 0.2,
        windowMs: 60000,
        minRetries: 3,
        readParams: () => ({ ratio: 0, windowMs: 60000 })
    });
    const now = 1000000;
    budget.record(false, now);
    assert.equal(budget.allowed(now), false, 'ratio=0 时一个重试都不放行');
    // 改成非 0 后（热生效）按 max(3, 总数×比例) 放行
    const live = createRetryBudget({
        ratio: 0.2,
        windowMs: 60000,
        minRetries: 3,
        readParams: () => ({ ratio: 0.2, windowMs: 60000 })
    });
    live.record(false, now);
    assert.equal(live.allowed(now), true);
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

/**
 * 图片能力失败（2026-12-01）：
 * 带图请求撞上「图片上传失败 / 上游明确说不支持图片」时，只屏蔽该渠道的图片能力，
 * 不锁号、不退避渠道、本单换渠道继续；纯文本请求不吃这套判定。
 */
test('图片失败：带图请求判 visionUnsupported，不锁号不退避渠道', () => {
    const bodyText = JSON.stringify({
        error: {
            code: 'doubaowork_image_upload_unconfirmed',
            message: '豆包工作图片上传未确认，未自动重传；仅支持不超过 20 MiB 的 PNG、JPEG 和 WebP 图片'
        }
    });
    const decision = classifyFailure({
        status: 502,
        bodyText,
        routing: { ...routing, visionBlockSec: 3600 },
        needsImages: true
    });
    assert.equal(decision.kind, 'visionUnsupported');
    assert.equal(decision.retryable, true, '本单要换渠道继续，不能直接失败');
    assert.equal(decision.visionBlockSec, 3600);
    assert.equal(decision.visionScope, 'provider', '插件级上传失败按整条渠道屏蔽');
    assert.equal(decision.accountCooldownSec, null, '号是好的，不该锁号');
    assert.equal(decision.channelBackoffSec, null, '渠道纯文本照常，不该退避');
    assert.equal(decision.passthrough, false);
});

test('图片失败：不带图的同一错误仍按普通 5xx 处理', () => {
    const bodyText = JSON.stringify({
        error: { code: 'doubaowork_image_upload_unconfirmed', message: '豆包工作图片上传未确认' }
    });
    const decision = classifyFailure({ status: 502, bodyText, routing });
    assert.equal(decision.kind, 'serverError');
});

test('图片失败：上游明确说不支持图片输入（400）只在带图时生效，按条目屏蔽', () => {
    const bodyText = JSON.stringify({ error: { code: 'bad_request', message: '该模型不支持图片输入' } });
    const withImage = classifyFailure({ status: 400, bodyText, routing, needsImages: true });
    assert.equal(withImage.kind, 'visionUnsupported');
    assert.equal(withImage.visionScope, 'model');
    // 不带图的 400 还是客户端参数错，不重试
    const textOnly = classifyFailure({ status: 400, bodyText, routing });
    assert.equal(textOnly.kind, 'badRequest');
});

test('图片失败：图片格式 / 大小问题不误判成渠道无视觉', () => {
    const bodyText = JSON.stringify({ error: { code: 'invalid_image', message: '图片格式不支持，请转成 PNG 或 JPEG' } });
    const decision = classifyFailure({ status: 400, bodyText, routing, needsImages: true });
    assert.equal(decision.kind, 'badRequest', '请求侧图片问题不该屏蔽渠道图片能力');
});

/**
 * 渠道参数 / 上下文不兼容（2026-12-02）：
 * 豆包工作 710020202 这类错误换渠道能接，不能原样回给客户端；大请求顺手记上下文上限。
 */
test('渠道不兼容：400 换渠道重试，大请求记上下文上限', () => {
    const bodyText = JSON.stringify({
        error: {
            code: 'doubaowork_invalid_input',
            message: '豆包工作请求参数无效或不适用于当前模型，请核对所选模型和官方支持的参数',
            upstream_code: 710020202
        }
    });
    const decision = classifyFailure({
        status: 400,
        bodyText,
        routing: { ...routing, contextCapSec: 21600 },
        contextTokens: 200000
    });
    assert.equal(decision.kind, 'channelIncompatible');
    assert.equal(decision.retryable, true, '本单要换渠道继续');
    assert.equal(decision.punishChannel, false, '载荷不兼容不罚渠道（不加失败换号锁，2026-12-09）');
    assert.equal(decision.passthrough, false, '不能把渠道专属错误原样回给客户端');
    assert.equal(decision.accountCooldownSec, null, '号是好的，不该锁号');
    assert.equal(decision.channelBackoffSec, null, '渠道小请求照常，不该退避');
    assert.equal(decision.contextCapTokens, 160000, '失败估算 20 万 × 0.8');
    assert.equal(decision.contextCapSec, 21600);
});

test('渠道不兼容：小请求只换渠道，不记上下文上限', () => {
    const bodyText = JSON.stringify({ error: { code: 'doubaowork_invalid_input', message: '参数不兼容' } });
    const decision = classifyFailure({ status: 400, bodyText, routing, contextTokens: 8000 });
    assert.equal(decision.kind, 'channelIncompatible');
    assert.equal(decision.retryable, true);
    assert.equal(decision.punishChannel, false, '小请求参数不兼容也不罚渠道换号锁');
    assert.equal(decision.contextCapTokens, null, '小请求的参数错不记上限，免得误伤');
    assert.equal(decision.contextCapSec, null);
});

test('渠道不兼容：普通 400 仍按客户端错误原样返回', () => {
    const bodyText = JSON.stringify({ error: { code: 'invalid_image', message: '图片格式不支持' } });
    const decision = classifyFailure({ status: 400, bodyText, routing, contextTokens: 200000 });
    assert.equal(decision.kind, 'badRequest');
    assert.equal(decision.passthrough, true);
});

test('恢复时间解析：超过 24 小时信任上限的值按「没给时间」处理（防异常上游把号锁到公元后）', () => {
    const now = 1700000000000;
    const DAY_MS = 24 * 60 * 60 * 1000;
    // 超大相对秒数
    assert.equal(upstreamRecoverAtMs('{"retryAfter":999999999}', now), null);
    assert.equal(upstreamRecoverAtMs('{"retry_after_secs":999999999}', now), null);
    // 远期绝对时间戳
    assert.equal(upstreamRecoverAtMs(`{"reset_at":${now + 30 * DAY_MS}}`, now), null);
    // 24 小时内的照收（边界：恰好 24 小时收，超一点不收）
    assert.equal(upstreamRecoverAtMs(`{"reset_at":${now + DAY_MS}}`, now), now + DAY_MS);
    assert.equal(upstreamRecoverAtMs(`{"reset_at":${now + DAY_MS + 1000}}`, now), null);
    assert.equal(upstreamRecoverAtMs('{"retryAfter":3600}', now), now + 3600000);
});

test('403 英文过载文案（currently overloaded）：按上游繁忙软冷却，不按凭证失效长锁', () => {
    const bodyText = JSON.stringify({ error: { message: 'Built-in model service is currently overloaded. Please retry later or set up a custom model.' } });
    const decision = classifyFailure({ status: 403, bodyText, routing });
    assert.equal(decision.kind, 'upstreamBusy');
    assert.equal(decision.retryable, true, '繁忙要能换号 / 换渠道');
    // 兜底值带 ±20% 抖动：配置 300 秒 → 落在 240–360 之间
    assert.ok(decision.accountCooldownSec >= 240 && decision.accountCooldownSec <= 360,
        `按配置的账号软冷却（带抖动），实际 ${decision.accountCooldownSec} 秒`);
    assert.equal(decision.passthrough, false, '不能把过载错误原样回给客户端');
});

test('流式首帧过载错误帧：可重试 + 渠道短退避，不锁号、不计条目熔断', () => {
    const decision = classifyStreamFrameFailure({
        message: 'Built-in model service is currently overloaded. Please retry later or set up a custom model.',
        routing
    });
    assert.ok(decision, '命中过载文案要出决策');
    assert.equal(decision.kind, 'upstreamOverloaded');
    assert.equal(decision.retryable, true, '还没写回客户端，必须能换渠道重试');
    assert.equal(decision.channelBackoffSec, 10, '渠道短退避走 channelBackoffSec');
    assert.equal(decision.accountCooldownSec, null, '过载是服务级问题，不锁号');
    assert.equal(decision.modelExcludeSec, null);
    assert.equal(decision.accountModelExcludeSec, null);
    assert.equal(decision.reason.includes('上游过载'), true);
});

test('流式首帧错误帧：非过载文案不归这条规则管（返回 null，维持原行为）', () => {
    assert.equal(classifyStreamFrameFailure({ message: 'content filter blocked', routing }), null);
    assert.equal(classifyStreamFrameFailure({ message: '', routing }), null);
});

test('流式错误帧先匹配渠道专属规则：AMD Token Factory 模型容量满 → 只排除条目、不罚渠道', () => {
    const message = "AMD Token Factory 上游返回 429: AMD Token Factory 上游返回 429: Model 'DeepSeek-V4.1-Flash' "
        + 'is at capacity; you can also use another model. Please retry in 5 seconds. [model_concurrency_rate_limit_exceeded]';
    const decision = classifyStreamFrameFailure({
        message,
        routing,
        provider: 'amd-token-factory',
        accessId: 'agent2api'
    });
    assert.ok(decision, '流内 / 首帧错误帧都要先查渠道规则表');
    assert.equal(decision.kind, 'modelCapacity');
    assert.equal(decision.retryable, true);
    assert.equal(decision.modelExcludeSec, FIXED_FAILURE_SEC.amdModelCapacityExclude);
    assert.equal(decision.accountCooldownSec, null, '不锁号');
    assert.equal(decision.channelBackoffSec, null, '不退避渠道');
    assert.equal(decision.punishChannel, false, '不加失败换号锁');
    assert.ok(decision.reason.includes('AMD Token Factory'));

    // 同文案换别的渠道：不命中渠道规则，也不含过载词 → 返回 null，调用方维持连接层失败口径
    assert.equal(classifyStreamFrameFailure({ message, routing, provider: 'autoclaw', accessId: 'agent2api' }), null);
    // 不传 provider 时跳过渠道规则（既有调用方口径不变）
    assert.equal(classifyStreamFrameFailure({ message, routing }), null);
});

test('流式首帧错误帧探测：完整错误帧认出来，带正文 / 半行 / 空 error 都不算', () => {
    // 完整错误帧（DevEco 实测形态）
    const frame = readStreamFrameError('data: {"error":{"message":"Built-in model service is currently overloaded. Please retry later."}}\n\ndata: [DONE]\n\n');
    assert.ok(frame);
    assert.equal(frame.message.includes('currently overloaded'), true);
    assert.equal(frame.hasContent, false);

    // 同块里已经有正文：不能按首帧失败重试
    const withContent = readStreamFrameError('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: {"error":{"message":"service is overloaded"}}\n\n');
    assert.equal(withContent.hasContent, true, '带正文的块要标出来，调用方据此放弃重试');

    // 半行 JSON：解析不了，不能误判
    assert.equal(readStreamFrameError('data: {"error":{"message":"currently overlo'), null);
    // error 为空占位：不算错误帧
    assert.equal(readStreamFrameError('data: {"error":null}\n\n'), null);
    assert.equal(readStreamFrameError('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'), null);
});
