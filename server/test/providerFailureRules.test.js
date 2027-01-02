import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_FAILURE_RULES, matchProviderRule } from '../src/providerFailureRules.js';
import { classifyFailure, classifyStreamFrameFailure } from '../src/failurePolicy.js';
import { FUSE_COUNTED_KINDS } from '../src/entryFuse.js';
import { buildLockRules } from '../src/lockRules.js';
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
    slowAccountCooldownSec: 300,
    contextCapSec: 21600,
    visionBlockSec: 3600
};

/** 造一个 JSON 错误体 */
function bodyOf(payload) {
    return JSON.stringify({ error: payload });
}

test('规则表：渠道规则齐全且 id 不重复（amd-token-factory 一条 + lobsterai 三条 + raccoon 三条 + meoo 三条 + minimax-code 两条 + modelscope 两条 + zcode2api 两条 + magpie 两条 + trae 四条 + workbuddy 六条 + loomy 两条）', () => {
    const providers = PROVIDER_FAILURE_RULES.map(rule => rule.provider).sort();
    // 末尾两条 zcode2api 规则挂在裸渠道 id 'zcode' 上（接入归属由 access 字段区分）；
    // 外部并发闸的目标渠道随 shared/externalInflight.js 增减：现在只有 workbuddy2api 直连接入的 wb 渠道
    // （旧的自定义提供商渠道与面板池入口渠道都已撤掉）；magpie 的两条也挂在 raccoon 上（access='magpie'）
    // workbuddy 六条挂在裸渠道 id 'workbuddy' 上：会话吊销 + 模型级限流 + 额度用尽 + 号该模型不可用 + 号不可用 + 号池抽干
    // （外加一条并发闸 inflight-limit-wb，它由 shared/externalInflight.js 的闸目标生成）
    assert.deepEqual(providers, ['amd-token-factory', 'codearts', 'codearts', 'codearts', 'codearts', 'lobsterai', 'lobsterai', 'lobsterai', 'loomy', 'loomy', 'meoo', 'meoo', 'meoo', 'minimax-code', 'minimax-code', 'modelscope', 'modelscope', 'officeace', 'officeace', 'qwenwork', 'raccoon', 'raccoon', 'raccoon', 'tabbit', 'trae', 'trae', 'trae', 'trae', 'workbuddy', 'workbuddy', 'workbuddy', 'workbuddy', 'workbuddy', 'workbuddy', 'workbuddy', 'zcode', 'zcode']);
    const ids = PROVIDER_FAILURE_RULES.map(rule => rule.id);
    assert.equal(new Set(ids).size, ids.length);
});

test('AMD Token Factory 模型容量满（429 at capacity）：只排除该条目，不锁号、不退避渠道', () => {
    // 实测原文（2027-01-01 流内错误帧 / 普通 429 同文案）：模型级并发满，不是号被限流
    const body = bodyOf({
        message: "AMD Token Factory 上游返回 429: Model 'DeepSeek-V4.1-Flash' is at capacity; "
            + 'you can also use another model. Please retry in 5 seconds. [model_concurrency_rate_limit_exceeded]'
    });
    const decision = classifyFailure({
        status: 429,
        bodyText: body,
        routing,
        provider: 'amd-token-factory'
    });
    assert.equal(decision.kind, 'modelCapacity');
    assert.equal(decision.retryable, true);
    assert.equal(decision.modelExcludeSec, FIXED_FAILURE_SEC.amdModelCapacityExclude);
    assert.equal(decision.accountCooldownSec, null, '不是号被限流：不锁号');
    assert.equal(decision.channelBackoffSec, null, '不是整条渠道坏了：不退避渠道');
    assert.equal(decision.punishChannel, false, '不加失败换号锁');
    assert.ok(!FUSE_COUNTED_KINDS.includes(decision.kind), '容量满不进入条目熔断计数');

    // 别的渠道同文案不命中 AMD 规则（仍走通用 429 限流分支）
    const other = classifyFailure({
        status: 429,
        bodyText: body,
        routing,
        provider: 'autoclaw'
    });
    assert.notEqual(other.kind, 'modelCapacity');

    // 锁规则目录同步列出这条规则（只对 Agent2API 出）
    const payload = buildLockRules(routing, { accessId: 'agent2api' });
    const penalty = payload.groups.find(group => group.key === 'penalty');
    assert.ok(penalty.rules.some(rule => rule.key === 'amdModelCapacity'), '锁规则目录漏了 AMD 模型容量满');
    const z2a = buildLockRules(routing, { accessId: 'zcode2api' });
    const z2aPenalty = z2a.groups.find(group => group.key === 'penalty');
    assert.equal(z2aPenalty.rules.some(rule => rule.key === 'amdModelCapacity'), false);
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

test('loomy 上游 4xx：锁号 2 小时 + 渠道退避 1 小时，本单换渠道重试', () => {
    const decision = classifyFailure({
        status: 400,
        bodyText: bodyOf({ code: 'loomy_upstream', message: '上游返回 400: 请求有误，请重试' }),
        routing,
        provider: 'loomy'
    });
    assert.equal(decision.kind, 'channelFreeze');
    assert.equal(decision.retryable, true);
    assert.equal(decision.passthrough, false, '不能把 400 原样回给客户端');
    assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.loomyAccountLock);
    assert.equal(decision.channelBackoffSec, FIXED_FAILURE_SEC.loomyChannelBackoff);
    assert.match(decision.reason, /loomy/);
});

test('loomy 上游 502 超时（流内错误帧）：只退避渠道 10 分钟，不锁号、本单换渠道重试', () => {
    const decision = classifyStreamFrameFailure({
        message: '上游返回 502: 响应超时，请重试',
        routing,
        provider: 'loomy',
        accessId: 'agent2api'
    });
    assert.ok(decision, '流内错误帧要先查渠道规则表');
    assert.equal(decision.kind, 'timeout');
    assert.equal(decision.retryable, true);
    assert.equal(decision.accountCooldownSec, null, '超时是渠道问题，不锁号');
    assert.equal(decision.channelBackoffSec, FIXED_FAILURE_SEC.loomyTimeoutBackoff);
    assert.equal(decision.channelBackoffSec, 600);
    assert.equal(decision.modelExcludeSec, null, '不退避模型条目');
    assert.match(decision.reason, /loomy 上游 502 超时/);

    // 别的渠道同文案不命中 loomy 规则（过载词也没有 → null，由调用方按连接层失败兜底）
    const other = classifyStreamFrameFailure({
        message: '上游返回 502: 响应超时，请重试',
        routing,
        provider: 'autoclaw',
        accessId: 'agent2api'
    });
    assert.equal(other, null);

    // 普通 HTTP 502 带同一句文案也命中（按文案识别，不靠状态码）
    const http = classifyFailure({
        status: 502,
        bodyText: bodyOf({ code: 'loomy_upstream', message: '上游返回 502: 响应超时，请重试' }),
        routing,
        provider: 'loomy'
    });
    assert.equal(http.kind, 'timeout');
    assert.equal(http.channelBackoffSec, FIXED_FAILURE_SEC.loomyTimeoutBackoff);
    assert.equal(http.accountCooldownSec, null);
});

test('LobsterAI 40302：迁到规则表后行为不变（含 403 状态也优先于凭证分类）', () => {
    const body = bodyOf({ code: 'lobsterai_upstream', message: 'x', upstream_code: 40302 });
    for (const status of [400, 403]) {
        const decision = classifyFailure({ status, bodyText: body, routing, provider: 'lobsterai' });
        assert.equal(decision.kind, 'channelFreeze', `${status} 状态也要命中渠道规则`);
        assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.lobsteraiAccountFreeze);
        assert.equal(decision.channelBackoffSec, FIXED_FAILURE_SEC.lobsteraiChannelFreeze);
        assert.equal(decision.retryable, true);
    }
});

test('LobsterAI 40301 额度码：只冷却该号 15 分钟，不退避渠道，本单换渠道重试', () => {
    const body = bodyOf({ code: 'lobsterai_upstream', message: 'LobsterAI 未接受本次请求，请检查模型和请求参数', upstream_code: 40301 });
    const decision = classifyFailure({ status: 400, bodyText: body, routing, provider: 'lobsterai' });
    assert.equal(decision.kind, 'quota');
    assert.equal(decision.retryable, true);
    assert.equal(decision.passthrough, false, '不能把 400 原样回给客户端');
    assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.lobsteraiCreditLock);
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.match(decision.reason, /40301/);

    // 40301 与 40302 只差一位：规则按数组顺序先命中 40301 条，40302 仍走风控
    const risk = classifyFailure({ status: 400, bodyText: bodyOf({ code: 'lobsterai_upstream', message: 'x', upstream_code: 40302 }), routing, provider: 'lobsterai' });
    assert.equal(risk.kind, 'channelFreeze');

    // 别的渠道带同码不触发（渠道门槛）
    const other = classifyFailure({ status: 400, bodyText: body, routing, provider: 'autoclaw' });
    assert.equal(other.kind, 'badRequest');

    // 同渠道其它 400（无 40301 码）仍按客户端错误透传
    const plain = classifyFailure({ status: 400, bodyText: bodyOf({ code: 'lobsterai_upstream', message: 'bad param' }), routing, provider: 'lobsterai' });
    assert.equal(plain.kind, 'badRequest');
    assert.equal(plain.retryable, false);
});

test('raccoon 积分不足 1000007：只冷却该号 30 分钟，本单换号重试', () => {
    // 实测报错原文（2026-12-10 10:44，raccoon-plugin 的号 13146248578）
    const body = bodyOf({
        message: '积分余额不足，请充值后重试',
        type: 'invalid_request_error',
        upstream_code: 1000007
    });
    const decision = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'raccoon-plugin'
    });
    assert.equal(decision.kind, 'quota', '积分耗尽是额度问题，不是客户端参数错');
    assert.equal(decision.retryable, true, '同渠道其它三个号余额正常，必须换号重试');
    assert.equal(decision.passthrough, false, '不能把 400 原样回给客户端');
    assert.equal(decision.accountCooldownSec, 1800, '只冷却该号 30 分钟');
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(decision.punishChannel, false, '不罚渠道换号锁：本单立刻换到有余额的号');
    assert.match(decision.reason, /1000007/);

    // 主渠道 id 同样命中（规则按渠道族匹配）
    const main = classifyFailure({ status: 400, bodyText: body, routing, provider: 'raccoon' });
    assert.equal(main.kind, 'quota');
    assert.equal(main.accountCooldownSec, 1800);

    // 插件没透出 upstream_code 时靠文案兜底
    const byMessage = classifyFailure({
        status: 400,
        bodyText: bodyOf({ message: '积分余额不足，请充值后重试' }),
        routing,
        provider: 'raccoon-plugin'
    });
    assert.equal(byMessage.kind, 'quota');

    // 别的渠道带同码 / 同文案不命中 raccoon 专属规则（不用专属 1800 秒与含 1000007 的 reason），
    // 但通用 400 额度兜底（03-02）会识别「积分余额不足」按通用额度冷却该号、换号重试
    const other = classifyFailure({ status: 400, bodyText: body, routing, provider: 'autoclaw' });
    assert.equal(other.kind, 'quota');
    assert.equal(other.retryable, true);
    assert.equal(other.punishChannel, false);
    assert.ok(other.accountCooldownSec >= 240 && other.accountCooldownSec <= 360, `通用额度冷却 ${other.accountCooldownSec}`);
    assert.doesNotMatch(other.reason, /1000007/);

    // 同渠道其它 400（既无业务码也无这句文案）仍按客户端错误透传
    const plain = classifyFailure({
        status: 400,
        bodyText: bodyOf({ code: 'raccoon_upstream', message: 'bad param' }),
        routing,
        provider: 'raccoon-plugin'
    });
    assert.equal(plain.kind, 'badRequest');
    assert.equal(plain.retryable, false);
});

test('meoo 积分不足 403：只冷却该号 30 分钟，本单换号重试', () => {
    const body = bodyOf({
        code: 'QUOTA_EXCEEDED',
        message: '积分余额不足，请充值后继续使用',
        type: 'invalid_request_error'
    });
    const decision = classifyFailure({
        status: 403,
        bodyText: body,
        routing,
        provider: 'meoo'
    });
    assert.equal(decision.kind, 'quota', '积分耗尽是额度问题，不是凭证失效');
    assert.equal(decision.retryable, true, '必须换号 / 换渠道重试，不能把 403 回给客户端');
    assert.equal(decision.passthrough, false);
    assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.meooCreditLock, '只冷却该号 30 分钟');
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(decision.punishChannel, false, '不罚渠道换号锁：本单立刻换到有余额的号');
    assert.match(decision.reason, /QUOTA_EXCEEDED/);

    // 插件没透出错误码时靠文案兜底
    const byMessage = classifyFailure({
        status: 403,
        bodyText: bodyOf({ message: '积分余额不足，请充值后继续使用' }),
        routing,
        provider: 'meoo'
    });
    assert.equal(byMessage.kind, 'quota');

    // 别的渠道带同码 / 同文案不命中 meoo 专属规则（不用 meooCreditLock 与含 QUOTA_EXCEEDED 的专属 reason），
    // 通用 403 额度兜底（03-02）识别 QUOTA_EXCEEDED 按通用额度冷却重试，不再误当凭证失效透传
    const other = classifyFailure({ status: 403, bodyText: body, routing, provider: 'autoclaw' });
    assert.equal(other.kind, 'quota');
    assert.equal(other.retryable, true);
    assert.equal(other.punishChannel, false);
    assert.ok(other.accountCooldownSec >= 240 && other.accountCooldownSec <= 360, `通用额度冷却 ${other.accountCooldownSec}`);
    assert.doesNotMatch(other.reason, /QUOTA_EXCEEDED/);

    // 同渠道其它 403（既无业务码也无这句文案）仍按通用 403 兜底
    const plain = classifyFailure({
        status: 403,
        bodyText: bodyOf({ code: 'meoo_upstream', message: 'bad credential' }),
        routing,
        provider: 'meoo'
    });
    assert.equal(plain.kind, 'auth');
    assert.equal(plain.retryable, false);
});

test('meoo 项目不可用 403：只冷却整号 30 分钟、本单换号重试，不退避渠道也不触发条目熔断', () => {
    // 网关实测上游 403 只透出这句中文文案（项目不存在或未处于可用状态），未透出独立业务码
    const body = bodyOf({ message: '项目不存在或未处于可用状态' });
    const decision = classifyFailure({
        status: 403,
        bodyText: body,
        routing,
        provider: 'meoo'
    });
    assert.equal(decision.kind, 'meooProjectInvalid');
    assert.equal(decision.retryable, true, '必须换号重试，不能把 403 回给客户端');
    assert.equal(decision.passthrough, false);
    assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.meooProjectInvalidLock, '只冷却该号 30 分钟');
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(decision.punishChannel, false, '不罚渠道换号锁：本单立刻换到同渠道其它可用号');
    assert.equal(decision.modelExcludeSec, null, '整号问题不做条目排除');
    assert.equal(decision.accountModelExcludeSec, null, '项目 AK 全模型共用，不做号×模型排除');
    assert.ok(!FUSE_COUNTED_KINDS.includes(decision.kind), 'kind 不得进入条目熔断计数名单');

    // 带网关壳码但保留原文文案时同样命中
    const withShellCode = classifyFailure({
        status: 403,
        bodyText: bodyOf({ code: 'meoo_upstream', message: '项目不存在或未处于可用状态' }),
        routing,
        provider: 'meoo'
    });
    assert.equal(withShellCode.kind, 'meooProjectInvalid');

    // 同族插件条目（meoo-plugin）同样命中
    const familyPlugin = classifyFailure({
        status: 403,
        bodyText: body,
        routing,
        provider: 'meoo-plugin'
    });
    assert.equal(familyPlugin.kind, 'meooProjectInvalid');

    // 别的渠道同文案不命中 meoo 专属规则（仍按通用 403 凭证分支处理）
    const other = classifyFailure({ status: 403, bodyText: body, routing, provider: 'autoclaw' });
    assert.notEqual(other.kind, 'meooProjectInvalid');
    assert.equal(other.kind, 'auth');

    // meoo 的积分不足 403 仍由排在前面的积分规则认领，不被本条抢走
    const credit = classifyFailure({
        status: 403,
        bodyText: bodyOf({ code: 'QUOTA_EXCEEDED', message: '积分余额不足' }),
        routing,
        provider: 'meoo'
    });
    assert.equal(credit.kind, 'quota');
});

test('meoo 无项目 AK 502：只冷却该号 30 分钟、本单换号重试，不把整条渠道按 5xx 退避', () => {
    // 插件 loader 本地抛错被网关包成 502 透传的原文（attempt_details 实测）
    const body = bodyOf({
        message: 'Meoo 账号还没有项目 AK（模型网关凭证）；请用 meoo-cli 或控制台开通项目后在「粘贴」方式里补 projectAk'
    });
    const decision = classifyFailure({
        status: 502,
        bodyText: body,
        routing,
        provider: 'meoo'
    });
    assert.equal(decision.kind, 'meooNoProjectAk');
    assert.equal(decision.retryable, true);
    assert.equal(decision.passthrough, false);
    assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.meooNoProjectAkLock, '只冷却该号 30 分钟');
    assert.equal(decision.channelBackoffSec, null, '单号缺 AK 不退避整条渠道');
    assert.equal(decision.punishChannel, false, '不加渠道换号锁');
    assert.ok(!FUSE_COUNTED_KINDS.includes(decision.kind), 'kind 不得进入条目熔断计数名单');

    // 别的渠道同文案不命中 meoo 专属规则
    const other = classifyFailure({ status: 502, bodyText: body, routing, provider: 'autoclaw' });
    assert.notEqual(other.kind, 'meooNoProjectAk');
});

test('锁规则目录：meoo 项目不可用与无项目 AK 两条只对 Agent2API 出', () => {
    const payload = buildLockRules(routing, { accessId: 'agent2api' });
    const penalty = payload.groups.find(group => group.key === 'penalty');
    assert.ok(penalty, '必须有惩罚型锁分组');
    const keys = penalty.rules.map(rule => rule.key);
    assert.ok(keys.includes('meooProjectInvalid'), '锁规则目录漏了 meoo 项目不可用冷却');
    assert.ok(keys.includes('meooNoProjectAk'), '锁规则目录漏了 meoo 无项目 AK 冷却');

    const z2a = buildLockRules(routing, { accessId: 'zcode2api' });
    const z2aPenalty = z2a.groups.find(group => group.key === 'penalty');
    assert.ok(z2aPenalty, 'zcode2api 必须有惩罚型锁分组');
    const z2aKeys = z2aPenalty.rules.map(rule => rule.key);
    assert.equal(z2aKeys.includes('meooProjectInvalid'), false);
    assert.equal(z2aKeys.includes('meooNoProjectAk'), false);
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

test('codearts 请求体超 10 MiB：换渠道 + 大请求记上下文上限', () => {
    // 实测报错原文（2026-12-05）：插件转发前自查，HTTP 400 + codearts_invalid_input
    const body = bodyOf({
        code: 'codearts_invalid_input',
        message: 'CodeArts 请求约 10.1 MiB，超过上游 10 MiB 上限；请压缩上下文或新建会话后重试',
        type: 'invalid_request_error'
    });
    const large = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'codearts',
        contextTokens: 841234
    });
    assert.equal(large.kind, 'channelIncompatible', '渠道容量问题，不是客户端参数错');
    assert.equal(large.retryable, true);
    assert.equal(large.passthrough, false, '不能把 400 原样回给客户端');
    assert.equal(large.accountCooldownSec, null, '不锁号');
    assert.equal(large.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(large.contextCapTokens, Math.floor(841234 * 0.8));
    assert.equal(large.contextCapSec, 21600);
    assert.match(large.reason, /codearts/);

    // 小请求不记上限，只换渠道
    const small = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'codearts',
        contextTokens: 8000
    });
    assert.equal(small.kind, 'channelIncompatible');
    assert.equal(small.contextCapTokens, null);

    // 别的渠道不可能发这个码：同码不同渠道仍按客户端错误透传
    const otherProvider = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'autoclaw'
    });
    assert.equal(otherProvider.kind, 'badRequest');

    // 同渠道其它 400（无 codearts_invalid_input 码）仍按客户端错误透传
    const plain = classifyFailure({
        status: 400,
        bodyText: bodyOf({ code: 'codearts_upstream', message: 'bad param' }),
        routing,
        provider: 'codearts'
    });
    assert.equal(plain.kind, 'badRequest');
    assert.equal(plain.retryable, false);
});

test('codearts 上游网关直拒 413（InferHub.001001005.400）：换渠道，不再按客户端错误透传', () => {
    // 实测报错原文（2027-01-02，笔记本生产流水 requests-20270102.jsonl）：
    // 插件没拦住、上游网关直接拒绝：HTTP 413 + InferHub.001001005.400（正文带同码后缀）
    const body = bodyOf({
        code: 'InferHub.001001005.400',
        message: 'CodeArts 网关只接受 10 MB 以内的请求，这次请求有 10.0 MB（通常是对话里的图片）。'
            + '请新开会话、压缩上下文，或去掉较大的图片后再试 (InferHub.001001005.400)',
        type: 'invalid_request_error'
    });
    const decision = classifyFailure({
        status: 413,
        bodyText: body,
        routing,
        provider: 'codearts-plugin',
        contextTokens: 841234
    });
    assert.equal(decision.kind, 'channelIncompatible', '渠道容量问题，不是客户端参数错');
    assert.equal(decision.retryable, true, '换渠道大概率能接，必须允许本单重试');
    assert.equal(decision.passthrough, false, '不能把 413 原样回给客户端');
    assert.equal(decision.accountCooldownSec, null, '不锁号');
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(decision.punishChannel, false, '不罚渠道换号锁');
    assert.equal(decision.contextCapTokens, Math.floor(841234 * 0.8), '大请求顺带记上下文上限');

    // 大请求才记上限：小请求只换渠道
    const small = classifyFailure({
        status: 413,
        bodyText: body,
        routing,
        provider: 'codearts',
        contextTokens: 8000
    });
    assert.equal(small.kind, 'channelIncompatible');
    assert.equal(small.contextCapTokens, null);

    // 插件没透出业务码时认文案
    const byMessage = classifyFailure({
        status: 413,
        bodyText: bodyOf({ message: 'CodeArts 网关只接受 10 MB 以内的请求，这次请求有 10.0 MB' }),
        routing,
        provider: 'codearts'
    });
    assert.equal(byMessage.kind, 'channelIncompatible');

    // 别的渠道不可能发这个码：同码不同渠道仍按客户端错误透传
    const otherProvider = classifyFailure({
        status: 413,
        bodyText: body,
        routing,
        provider: 'autoclaw'
    });
    assert.equal(otherProvider.kind, 'badRequest');
});

test('codearts 积分耗尽 TM.00001050：只冷却该号 30 分钟，本单换渠道重试', () => {
    // 实测报错原文（2026-12-07 20:27）：上游 400 + 通用壳码 codearts_upstream，正文带上游业务码
    const body = bodyOf({
        code: 'codearts_upstream',
        message: '上游返回 400（TM.00001050）：Your credits have been exhausted. '
            + 'Please pay attention to the activity credit claim event or Upgrade Package'
    });
    const decision = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'codearts'
    });
    assert.equal(decision.kind, 'quota', '积分耗尽是额度问题，不是客户端参数错');
    assert.equal(decision.retryable, true, '同渠道其它号余额正常，必须换号重试');
    assert.equal(decision.passthrough, false, '不能把积分耗尽原样回给客户端');
    assert.equal(decision.accountCooldownSec, 1800, '只冷却该号 30 分钟');
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(decision.punishChannel, false, '不罚渠道换号锁：下一条请求就能换到有余额的号');
    assert.match(decision.reason, /TM\.00001050/);

    // 插件条目（同族）同样命中：有余额的三个号挂在 codearts-plugin 下
    const plugin = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'codearts-plugin'
    });
    assert.equal(plugin.kind, 'quota');
    assert.equal(plugin.accountCooldownSec, 1800);

    // 插件没给壳码时靠文案识别（上游原文可能整段透传）
    const byMessage = classifyFailure({
        status: 400,
        bodyText: bodyOf({ message: 'Your credits have been exhausted.' }),
        routing,
        provider: 'codearts'
    });
    assert.equal(byMessage.kind, 'quota');

    // 同渠道其它 400（既无业务码也无文案）仍按客户端错误透传，不被这条规则吞掉
    const plain = classifyFailure({
        status: 400,
        bodyText: bodyOf({ code: 'codearts_upstream', message: 'bad param' }),
        routing,
        provider: 'codearts'
    });
    assert.equal(plain.kind, 'badRequest');
    assert.equal(plain.retryable, false);

    // 别的渠道撞同样文案：不命中 codearts 规则，走通用分类（loomy 有自己的 4xx 规则，这里换个没专属规则的渠道）
    const otherProvider = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'autoclaw'
    });
    assert.equal(otherProvider.kind, 'badRequest');
});

test('codearts 裸 400（Upstream HTTP 400）：冷却该号 / 不退避 / 不记上下文上限', () => {
    // 实测原文（2026-12-08 / 12-09 共 20 条）：插件解析不出上游业务码时只回这一句
    const body = bodyOf({ message: 'Upstream HTTP 400', type: 'invalid_request_error' });
    const decision = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'codearts-plugin',
        // 带上大上下文：这条规则不许记上限（同条目其它大请求照常 200，记了会误伤）
        contextTokens: 200000
    });
    assert.equal(decision.kind, 'channelIncompatible', '渠道拒收请求形态，不是客户端参数错');
    assert.equal(decision.retryable, true, '换渠道大概率能接，必须重试');
    assert.equal(decision.passthrough, false, '不能把 400 原样回给客户端');
    assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.codeartsBare400Lock, '只冷却该号 30 分钟，跨请求不再每单重撞');
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(decision.contextCapTokens, null, '不记上下文上限（其它大请求照常走这条渠道）');
    assert.equal(decision.punishChannel, false, '不加失败换号锁：别连带挡住同渠道其它号的正常换号');
    assert.match(decision.reason, /codearts/);
    assert.equal(decision.featureBlock, null, '不再打 nonstream 特性标记');

    // 主渠道 id 同样命中（规则按渠道族匹配）
    const main = classifyFailure({ status: 400, bodyText: body, routing, provider: 'codearts' });
    assert.equal(main.kind, 'channelIncompatible');

    // 别的渠道同文案：不命中 codearts 规则，仍按客户端错误透传
    const other = classifyFailure({ status: 400, bodyText: body, routing, provider: 'autoclaw' });
    assert.equal(other.kind, 'badRequest');

    // 同渠道其它 400（带业务码 / 没这句文案）仍按原规则或客户端错误处理
    const credit = classifyFailure({
        status: 400,
        bodyText: bodyOf({ code: 'codearts_upstream', message: '上游返回 400（TM.00001050）：Your credits have been exhausted.' }),
        routing,
        provider: 'codearts'
    });
    assert.equal(credit.kind, 'quota', '积分耗尽规则排在裸 400 之前，不会被吞');
});

test('LobsterAI 裸 400（无 upstream_code）：只换渠道，不歇号 / 不退避 / 不排除', () => {
    // 实测原文（2026-12-08 / 12-09 共 6 条，全部非流式；带 40301 的同名文案会先命中额度规则）
    const body = bodyOf({ message: 'LobsterAI 未接受本次请求，请检查模型和请求参数', type: 'invalid_request_error' });
    const decision = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'lobsterai'
    });
    assert.equal(decision.kind, 'channelIncompatible', '渠道拒收请求形态，不是客户端参数错');
    assert.equal(decision.retryable, true);
    assert.equal(decision.passthrough, false, '不能把 400 原样回给客户端');
    assert.equal(decision.accountCooldownSec, null, '不锁号');
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(decision.modelExcludeSec, null, '不排除条目');
    assert.equal(decision.punishChannel, false, '不加失败换号锁');

    // 同名文案带 upstream_code：40301 额度规则排在前面，仍然按额度处理
    const credit = classifyFailure({
        status: 400,
        bodyText: bodyOf({ code: 'lobsterai_upstream', message: 'LobsterAI 未接受本次请求，请检查模型和请求参数', upstream_code: 40301 }),
        routing,
        provider: 'lobsterai'
    });
    assert.equal(credit.kind, 'quota');
    assert.equal(credit.accountCooldownSec, FIXED_FAILURE_SEC.lobsteraiCreditLock);

    // 别的渠道同文案不命中
    const other = classifyFailure({ status: 400, bodyText: body, routing, provider: 'autoclaw' });
    assert.equal(other.kind, 'badRequest');
});

test('officeace AppKey 偶发失效 APIG.1009：只冷却该号 10 分钟，本单换渠道重试', () => {
    // 实测报错原文（2026-12-07 20:59）：网关把上游 401 包成只有 message，没有顶层 code
    const body = bodyOf({
        message: 'OfficeAce（华为 MaaS）返回 HTTP 401：{"error_msg":"AppKey or AppSecret is invalid",'
            + '"error_code":"APIG.1009","request_id":"541361055da81ce22be60cbef0a1a0b1"}'
    });
    const decision = classifyFailure({
        status: 401,
        bodyText: body,
        routing,
        provider: 'officeace-plugin'
    });
    assert.equal(decision.kind, 'auth');
    assert.equal(decision.retryable, true, '旧判据会当网关自身 Key 失效、本单直接透传，必须能重试');
    assert.equal(decision.passthrough, false, '不能把 401 原样回给客户端');
    assert.equal(decision.accountCooldownSec, 600, '只冷却该号 10 分钟');
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(decision.punishChannel, false, '不罚渠道换号锁：换个号就可能接住');
    assert.match(decision.reason, /APIG\.1009/);

    // 主渠道 id 同样命中（规则按渠道族匹配）
    const main = classifyFailure({ status: 401, bodyText: body, routing, provider: 'officeace' });
    assert.equal(main.accountCooldownSec, 600);

    // 别的渠道撞同样文案：不命中渠道规则，按上游凭证失效处理（仍可重试）
    const other = classifyFailure({ status: 401, bodyText: body, routing, provider: 'autoclaw' });
    assert.equal(other.kind, 'auth');
    assert.equal(other.retryable, true);
    assert.notEqual(other.accountCooldownSec, 600);
});

test('officeace 未接入华为云 MaaS（MaaSNotLinked）：只冷却该号 6 小时，本单换渠道重试', () => {
    // 实测原文（2026-12-07 21:27）：账号能登录、余额 350，但凭据缺 modelAppKey
    const body = bodyOf({
        code: 'MaaSNotLinked',
        message: 'OfficeAce 账号已登录，但还没有接入华为云 MaaS（凭据里没有 modelAppKey）。'
            + '请在 OfficeAce 客户端完成「接入华为云 MaaS 模型」后重试；额度与签到不受影响，已经可以正常使用。',
        type: 'invalid_request_error'
    });
    const decision = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'officeace-plugin'
    });
    assert.equal(decision.kind, 'auth', '账号配置缺口，不是客户端参数错');
    assert.equal(decision.retryable, true, '换渠道能接，必须重试');
    assert.equal(decision.passthrough, false, '不能把 400 原样回给客户端');
    assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.officeaceMaasLock, '只冷却该号 6 小时');
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(decision.punishChannel, false, '不罚渠道换号锁');
    assert.match(decision.reason, /MaaS/);

    // 插件没给 code 时靠文案识别
    const byMessage = classifyFailure({
        status: 400,
        bodyText: bodyOf({ message: '还没有接入华为云 MaaS（凭据里没有 modelAppKey）' }),
        routing,
        provider: 'officeace'
    });
    assert.equal(byMessage.accountCooldownSec, FIXED_FAILURE_SEC.officeaceMaasLock);

    // 别的渠道同码不命中，仍按客户端错误透传
    const other = classifyFailure({
        status: 400,
        bodyText: body,
        routing,
        provider: 'autoclaw'
    });
    assert.equal(other.kind, 'badRequest');
});

test('trae 传输 502：按模型条目排除 1 小时，不动渠道 / 账号', () => {
    for (const body of [
        bodyOf({ code: 'trae_transport', message: 'Trae 上游未接受本次请求', type: 'proxy_error' }),
        bodyOf({ message: 'Trae 上游未接受本次请求', type: 'proxy_error' })
    ]) {
        const decision = classifyFailure({ status: 502, bodyText: body, routing, provider: 'trae' });
        assert.equal(decision.kind, 'serverError');
        assert.equal(decision.retryable, true);
        assert.equal(decision.modelExcludeSec, FIXED_FAILURE_SEC.traeModelExclude);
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

test('Trae 4011 协议拒绝（access_rejected / 4011 [U002]）：锁号 24 小时，不罚渠道、不进熔断', () => {
    const cases = [
        {
            status: 429,
            provider: 'trae-cn',
            body: bodyOf({
                message: 'Trae CN: access_rejected [U002] (code 4011): Trae CN answers this to requests that don\'t come from its own app, so it isn\'t a rate limit and waiting won\'t clear it.',
                type: 'rate_limit_error',
                code: null
            })
        },
        {
            status: 403,
            provider: 'trae',
            body: bodyOf({
                message: 'Trae 上游拒绝访问（v5，HTTP 403，业务码 4011 [U002]），可能是网关校验未通过或账号受限'
            })
        }
    ];
    for (const item of cases) {
        const decision = classifyFailure({
            status: item.status,
            bodyText: item.body,
            routing,
            provider: item.provider
        });
        assert.equal(decision.kind, 'traeAccessRejected');
        assert.equal(decision.retryable, true);
        assert.equal(decision.passthrough, false);
        assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.traeAccessRejectedLock);
        assert.equal(decision.accountCooldownSec, 24 * 3600);
        assert.equal(decision.channelBackoffSec, null, '不退避渠道：trae 与 trae-cn 同族，退避会连累还能用的 Trae 渠道');
        assert.equal(decision.punishChannel, false);
        assert.equal(decision.modelExcludeSec, null);
        assert.equal(decision.accountModelExcludeSec, null);
        assert.ok(!FUSE_COUNTED_KINDS.includes(decision.kind), '不走条目熔断计数，避免连累同族 Trae 的模型条目');
        assert.match(decision.reason, /Trae 4011/);
    }
    // 文案大小写不固定也认
    const upper = classifyFailure({
        status: 429,
        bodyText: bodyOf({ message: 'Trae CN: ACCESS_REJECTED [U002] (code 4011)' }),
        routing,
        provider: 'trae-cn'
    });
    assert.equal(upper.kind, 'traeAccessRejected');
});

test('Trae 4011 规则不误伤普通限流、额度与别的渠道 / 接入', () => {
    const plain429 = classifyFailure({
        status: 429,
        bodyText: bodyOf({
            code: 'trae_rate_limited',
            message: "Trae CN: We're sorry, your requests have exceeded the rate limit. Please wait and try again later. (code 4011)"
        }),
        routing,
        provider: 'trae-cn'
    });
    assert.equal(plain429.kind, 'rateLimit');

    const quota = classifyFailure({
        status: 429,
        bodyText: bodyOf({ message: 'Trae CN: Your requests have exceeded the quota.' }),
        routing,
        provider: 'trae-cn'
    });
    assert.equal(quota.kind, 'quota');

    const otherProvider = classifyFailure({
        status: 429,
        bodyText: bodyOf({ message: 'Trae CN: access_rejected [U002] (code 4011)' }),
        routing,
        provider: 'autoclaw'
    });
    assert.equal(otherProvider.kind, 'rateLimit');

    const otherAccess = classifyFailure({
        status: 429,
        bodyText: bodyOf({ message: 'Trae CN: access_rejected [U002] (code 4011)' }),
        routing,
        provider: 'trae',
        accessId: 'zcode2api'
    });
    assert.equal(otherAccess.kind, 'rateLimit');
});

test('Trae 推理内容循环（reasoning content loop）：流内错误帧按条目排除 60 秒，不锁号、不罚渠道', () => {
    const message = 'Trae CN: reasoning content loop detected';
    const decision = classifyStreamFrameFailure({
        message,
        routing,
        provider: 'trae-cn',
        accessId: 'agent2api'
    });
    assert.ok(decision, '流内错误帧要先查渠道规则表');
    assert.equal(decision.kind, 'reasoningLoop');
    assert.equal(decision.retryable, true);
    assert.equal(decision.modelExcludeSec, FIXED_FAILURE_SEC.traeReasoningLoopExclude);
    assert.equal(decision.accountCooldownSec, null, '不锁号');
    assert.equal(decision.channelBackoffSec, null, '不退避渠道：trae 与 trae-cn 同族');
    assert.equal(decision.punishChannel, false, '不加失败换号锁');
    assert.ok(!FUSE_COUNTED_KINDS.includes(decision.kind), '不进条目熔断计数');
    assert.match(decision.reason, /Trae 推理内容循环/);

    // HTTP 错误体形态（普通 200 / 500 状态码）同样命中，大小写不敏感
    const body = bodyOf({ message: 'Trae CN: Reasoning Content Loop Detected' });
    const httpDecision = classifyFailure({ status: 200, bodyText: body, routing, provider: 'trae' });
    assert.equal(httpDecision.kind, 'reasoningLoop');
    assert.equal(httpDecision.modelExcludeSec, FIXED_FAILURE_SEC.traeReasoningLoopExclude);

    // 别的渠道同文案不命中，退回连接层失败口径
    assert.equal(classifyStreamFrameFailure({ message, routing, provider: 'autoclaw', accessId: 'agent2api' }), null);
    // 别的接入不命中
    assert.equal(classifyStreamFrameFailure({ message, routing, provider: 'trae', accessId: 'zcode2api' }), null);

    // 锁规则目录同步列出（只对 Agent2API 出）
    const payload = buildLockRules(routing, { accessId: 'agent2api' });
    const penalty = payload.groups.find(group => group.key === 'penalty');
    assert.ok(penalty.rules.some(rule => rule.key === 'traeReasoningLoop'), '锁规则目录漏了 Trae 推理内容循环');
    const z2a = buildLockRules(routing, { accessId: 'zcode2api' });
    const z2aPenalty = z2a.groups.find(group => group.key === 'penalty');
    assert.equal(z2aPenalty.rules.some(rule => rule.key === 'traeReasoningLoop'), false);
});

test('Trae 空收尾（ended its turn unfinished / answered nothing）：流内错误帧按条目排除 60 秒，不锁号、不罚渠道', () => {
    const message = "Trae's agent task ended its turn unfinished, with nothing said";
    const decision = classifyStreamFrameFailure({
        message,
        routing,
        provider: 'trae-cn',
        accessId: 'agent2api'
    });
    assert.ok(decision, '流内错误帧要先查渠道规则表');
    assert.equal(decision.kind, 'emptyTurn');
    assert.equal(decision.retryable, true);
    assert.equal(decision.modelExcludeSec, FIXED_FAILURE_SEC.traeEmptyTurnExclude);
    assert.equal(decision.accountCooldownSec, null, '不锁号');
    assert.equal(decision.channelBackoffSec, null, '不退避渠道：trae 与 trae-cn 同族');
    assert.equal(decision.punishChannel, false, '不加失败换号锁');
    assert.ok(!FUSE_COUNTED_KINDS.includes(decision.kind), '不进条目熔断计数');
    assert.match(decision.reason, /Trae 空收尾/);

    // 同族空产出另一条文案（正常收尾但零输出）同样命中，大小写不敏感
    const otherMessage = "Trae's agent task answered nothing";
    const otherDecision = classifyStreamFrameFailure({
        message: otherMessage,
        routing,
        provider: 'trae',
        accessId: 'agent2api'
    });
    assert.equal(otherDecision.kind, 'emptyTurn');
    assert.equal(otherDecision.modelExcludeSec, FIXED_FAILURE_SEC.traeEmptyTurnExclude);

    // HTTP 错误体形态（普通 200 / 502 状态码）同样命中
    const body = bodyOf({ message: "Trae's agent task Ended Its Turn Unfinished, With Nothing Said" });
    const httpDecision = classifyFailure({ status: 200, bodyText: body, routing, provider: 'trae' });
    assert.equal(httpDecision.kind, 'emptyTurn');
    assert.equal(httpDecision.modelExcludeSec, FIXED_FAILURE_SEC.traeEmptyTurnExclude);

    // 别的渠道同文案不命中，退回连接层失败口径
    assert.equal(classifyStreamFrameFailure({ message, routing, provider: 'autoclaw', accessId: 'agent2api' }), null);
    // 别的接入不命中
    assert.equal(classifyStreamFrameFailure({ message, routing, provider: 'trae', accessId: 'zcode2api' }), null);

    // 锁规则目录同步列出（只对 Agent2API 出）
    const payload = buildLockRules(routing, { accessId: 'agent2api' });
    const penalty = payload.groups.find(group => group.key === 'penalty');
    assert.ok(penalty.rules.some(rule => rule.key === 'traeEmptyTurn'), '锁规则目录漏了 Trae 空收尾');
    const z2a = buildLockRules(routing, { accessId: 'zcode2api' });
    const z2aPenalty = z2a.groups.find(group => group.key === 'penalty');
    assert.equal(z2aPenalty.rules.some(rule => rule.key === 'traeEmptyTurn'), false);
});

test('锁规则目录：Trae 4011 协议拒绝只对 Agent2API 出', () => {
    const payload = buildLockRules(routing, { accessId: 'agent2api' });
    const penalty = payload.groups.find(group => group.key === 'penalty');
    assert.ok(penalty, '必须有惩罚型锁分组');
    assert.ok(penalty.rules.some(rule => rule.key === 'traeAccessRejected'), '锁规则目录漏了 Trae 4011 协议拒绝');

    const z2a = buildLockRules(routing, { accessId: 'zcode2api' });
    const z2aPenalty = z2a.groups.find(group => group.key === 'penalty');
    assert.ok(z2aPenalty, 'zcode2api 必须有惩罚型锁分组');
    assert.equal(z2aPenalty.rules.some(rule => rule.key === 'traeAccessRejected'), false);
});

test('codearts 内容审核拒答 81011：不锁号，条目排除 60 秒换渠道', () => {
    // 实测报错原文（2026-12-06）：上游内容审核拒答，HTTP 403 + codearts_upstream + ModelArts 81011
    const body = bodyOf({
        code: 'codearts_upstream',
        message: '上游返回（InferHub.ModelArts.81011.403）：抱歉，我无法提供关于您提问内容的建议。'
            + '作为 AI 编程助手，我更擅长协助您处理代码编写、代码调试、架构设计或技术实现。'
    });
    const decision = classifyFailure({
        status: 403,
        bodyText: body,
        routing,
        provider: 'codearts'
    });
    assert.equal(decision.kind, 'contentRefused', '内容审核拒答，不是凭证失效');
    assert.equal(decision.retryable, true, '换渠道大概率能答，必须重试');
    assert.equal(decision.passthrough, false, '不把审核拒答原样回给客户端');
    assert.equal(decision.accountCooldownSec, null, '不锁号：内容触发与号无关');
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(decision.modelExcludeSec, 60, '只排除该条目 60 秒');
    assert.match(decision.reason, /81011/);
});

test('codearts 内容审核拒答：插件没给 code 时靠文案识别；别的渠道不命中', () => {
    // 文案兜底：没有 code 字段也能认
    const byMessage = classifyFailure({
        status: 403,
        bodyText: bodyOf({ message: '上游返回（InferHub.ModelArts.81011.403）：抱歉，我无法提供关于您提问内容的建议' }),
        routing,
        provider: 'codearts'
    });
    assert.equal(byMessage.kind, 'contentRefused');

    // 同文案但别的渠道：不命中渠道规则，走通用未识别 403（凭证失效）
    const otherProvider = classifyFailure({
        status: 403,
        bodyText: bodyOf({ message: 'InferHub.ModelArts.81011.403' }),
        routing,
        provider: 'loomy'
    });
    assert.equal(otherProvider.kind, 'auth');

    // 同渠道其它 403（无 81011 标识）仍按未识别 403 处理（文案不能撞上永久失效等关键词）
    const plain = classifyFailure({
        status: 403,
        bodyText: bodyOf({ code: 'codearts_upstream', message: 'bad param' }),
        routing,
        provider: 'codearts'
    });
    assert.equal(plain.kind, 'auth');
    assert.equal(plain.retryable, false);
});

test('codearts 内容策略终止：插件 400 content_filter 与网关 403 codearts_content_blocked 都判内容拒答', () => {
    // 插件把内容拒答改写成 400 + content_filter（2026-12-07 插件 0.3.33 起不再带 81011）
    const byPlugin = classifyFailure({
        status: 400,
        bodyText: bodyOf({ code: 'content_filter', type: 'content_filter', message: "CodeArts refused the request's content" }),
        routing,
        provider: 'codearts'
    });
    assert.equal(byPlugin.kind, 'contentRefused');
    assert.equal(byPlugin.retryable, true);
    assert.equal(byPlugin.accountCooldownSec, null, '不锁号');
    assert.equal(byPlugin.modelExcludeSec, 60);

    // 网关在响应已开流后包成 403 + plugin_response_started，正文带 codearts_content_blocked
    const byGateway = classifyFailure({
        status: 403,
        bodyText: bodyOf({
            code: 'plugin_response_started',
            message: '上游返回 403（codearts_content_blocked）：CodeArts 内容策略终止了本次回答',
            type: 'invalid_request_error'
        }),
        routing,
        provider: 'codearts'
    });
    assert.equal(byGateway.kind, 'contentRefused', '内容策略终止，不是凭证失效');
    assert.equal(byGateway.retryable, true);
    assert.equal(byGateway.accountCooldownSec, null, '不锁号');
    assert.equal(byGateway.channelBackoffSec, null, '不退避渠道');
    assert.equal(byGateway.modelExcludeSec, 60);

    // 同渠道其它 403（无任何内容策略标识）仍按未识别 403 处理
    const plain = classifyFailure({
        status: 403,
        bodyText: bodyOf({ code: 'codearts_upstream', message: 'bad param' }),
        routing,
        provider: 'codearts'
    });
    assert.equal(plain.kind, 'auth');
});

test('qwenwork 上游拒绝访问 403：该号冷却 30 分钟 + 条目排除 60 秒，本单换渠道重试', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: bodyOf({
            code: 'runtime_upstream_error',
            message: '上游拒绝了本次访问，请检查权限、策略或服务地区',
            type: 'invalid_request_error'
        }),
        routing,
        provider: 'qwenwork'
    });
    assert.equal(decision.kind, 'upstreamRefused', '上游策略性拒绝，不是凭证失效');
    assert.equal(decision.retryable, true, '换渠道大概率能接，必须重试');
    assert.equal(decision.passthrough, false, '不把上游拒绝原样回给客户端');
    assert.equal(decision.accountCooldownSec, 1800);
    assert.equal(decision.modelExcludeSec, 60);
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(decision.punishChannel, false, '不加失败换号锁');
    assert.match(decision.reason, /qwenwork/);
});

test('qwenwork 规则只管 403：401 与别的渠道同码同文案都不命中', () => {
    const body = bodyOf({
        code: 'runtime_upstream_error',
        message: '上游拒绝了本次访问，请检查权限、策略或服务地区'
    });
    // 401 不是这条规则管的：走通用凭证失效
    const unauthorized = classifyFailure({ status: 401, bodyText: body, routing, provider: 'qwenwork' });
    assert.equal(unauthorized.kind, 'auth');

    // 别的渠道同码同文案：不命中渠道规则，仍按未识别 403 处理（不重试、原样回客户端）
    const other = classifyFailure({ status: 403, bodyText: body, routing, provider: 'loomy' });
    assert.equal(other.kind, 'auth');
    assert.equal(other.retryable, false);
});

test('渠道专属规则按族命中：trae-cn / raccoon-plugin 同样吃主渠道的规则', () => {
    const rule = matchProviderRule({ provider: 'trae', status: 502, code: 'trae_transport' });
    assert.ok(rule, '主渠道命中');
    assert.equal(matchProviderRule({ provider: 'trae-cn', status: 502, code: 'trae_transport' })?.id, rule.id);
    assert.equal(matchProviderRule({ provider: 'trae-plugin', status: 502, code: 'trae_transport' })?.id, rule.id);
    // 不相干的渠道不吃这条规则
    assert.equal(matchProviderRule({ provider: 'autoclaw', status: 502, code: 'trae_transport' }), null);
});
