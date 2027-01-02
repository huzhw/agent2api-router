import test from 'node:test';
import assert from 'node:assert/strict';
import {
    PROVIDER_FAILURE_RULES,
    matchProviderRule,
    ACCESS_WILDCARD,
    ACCESS_AGENT2API,
    ACCESS_ZCODE2API,
    ZCODE2API_MODEL_EXCLUDE_SEC,
    ZCODE2API_AUTH_LOCK_SEC,
    ACCESS_MAGPIE
} from '../src/providerFailureRules.js';
import { classifyFailure } from '../src/failurePolicy.js';
import { buildLockRules } from '../src/lockRules.js';
import { knownAccessKinds } from '../src/access/registry.js';
import { FIXED_FAILURE_SEC } from '../../shared/failureDurations.js';

/**
 * 渠道失败规则表按接入隔离（2026-12-08）：
 * - 规则表每条显式写 access（'agent2api' / 'zcode2api' / '*' 通配）；
 * - 匹配器先找本接入专属规则，再找通配规则；
 * - zcode2api 的两条失败语义从适配器 classifyError 搬进规则表，逐字段等价；
 * - lockRules.buildLockRules 按接入出规则，不传参按 agent2api 出（向后兼容）。
 */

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

/** 取规则表里某个 id 的规则（不存在返回 undefined） */
function ruleById(id) {
    return PROVIDER_FAILURE_RULES.find(rule => rule.id === id);
}

/** 取规则目录里某组规则的 key 清单 */
function ruleKeysOf(groups, groupKey) {
    const group = groups.find(item => item.key === groupKey);
    assert.ok(group, `规则组 ${groupKey} 必须存在`);
    return group.rules.map(rule => rule.key);
}

test('规则表：每一条都有显式 access，且取值合法', () => {
    for (const rule of PROVIDER_FAILURE_RULES) {
        assert.equal(Object.hasOwn(rule, 'access'), true, `规则 ${rule.id} 必须显式写 access`);
        assert.ok(
            rule.access === ACCESS_WILDCARD || knownAccessKinds().includes(rule.access),
            `规则 ${rule.id} 的 access 取值非法：${rule.access}`
        );
    }
    // 现有 32 条手写 Agent2API 规则（外部并发闸条目另按 shared/externalInflight.js 的目标数生成）
    const agentRules = PROVIDER_FAILURE_RULES.filter(rule => rule.access === ACCESS_AGENT2API);
    const writtenAgentRules = agentRules.filter(rule => !rule.id.startsWith('inflight-limit-'));
    const zcodeRules = PROVIDER_FAILURE_RULES.filter(rule => rule.access === ACCESS_ZCODE2API);
    assert.equal(writtenAgentRules.length, 32, 'Agent2API 手写规则应保持 32 条（23 + WorkBuddy 六条 + AMD Token Factory 模型容量满一条 + Trae 推理内容循环一条 + Trae 空收尾一条）');
    // 闸规则按闸目标归属：WorkBuddy 走 Agent2API 网关的官方 workbuddy 插件（provider='workbuddy'）
    const agentInflightRules = agentRules.filter(rule => rule.id.startsWith('inflight-limit-'));
    assert.equal(agentRules.length, 32 + agentInflightRules.length);
    // WorkBuddy 六条规则属 agent2api 接入、provider='workbuddy'（2026-12-25 从旧 hub 迁到网关官方插件）
    // （外加一条并发闸 inflight-limit-workbuddy，它由 shared/externalInflight.js 的闸目标生成）
    const workbuddyRules = PROVIDER_FAILURE_RULES.filter(rule => rule.provider === 'workbuddy');
    assert.deepEqual(workbuddyRules.map(rule => rule.id), [
        'workbuddy-session-revoked',
        'workbuddy-model-rate-limit',
        'workbuddy-credit-exhausted',
        'workbuddy-model-unusable',
        'workbuddy-account-unusable',
        'workbuddy-pool-empty',
        'inflight-limit-workbuddy'
    ]);
    for (const rule of workbuddyRules) {
        assert.equal(rule.access, ACCESS_AGENT2API, `规则 ${rule.id} 必须属 agent2api 接入`);
        assert.equal(rule.decision.punishChannel, false, `规则 ${rule.id} 不该罚渠道换号锁`);
    }
    // 旧 workbuddy2api 直连接入已退役（hub 服务已停），不该再有它的专属规则
    const legacyWbRules = PROVIDER_FAILURE_RULES.filter(rule => rule.access === 'workbuddy2api');
    assert.deepEqual(legacyWbRules.map(rule => rule.id), []);
    assert.deepEqual(zcodeRules.map(rule => rule.id).sort(), ['zcode2api-key-denied', 'zcode2api-model-unavailable']);
    // zcode2api 两条必须挂在裸渠道 id 'zcode' 上，且显式写自己的接入
    for (const rule of zcodeRules) {
        assert.equal(rule.provider, 'zcode');
        assert.equal(rule.access, ACCESS_ZCODE2API);
    }
    const magpieRules = PROVIDER_FAILURE_RULES.filter(rule => rule.access === ACCESS_MAGPIE);
    assert.deepEqual(magpieRules.map(rule => rule.id).sort(), ['magpie-raccoon-credit-400', 'magpie-usage-cap-429']);
    for (const rule of magpieRules) {
        assert.equal(rule.provider, 'raccoon');
        assert.equal(rule.decision.punishChannel, false);
        assert.equal(rule.decision.channelBackoffSec, null);
    }
});

test('规则表：通配规则只能出现在数组末尾（有通配时必须是连续尾段）', () => {
    const firstWildcardIndex = PROVIDER_FAILURE_RULES.findIndex(rule => rule.access === ACCESS_WILDCARD);
    if (firstWildcardIndex === -1) {
        // 当前表里没有通配规则，规则本身合法
        assert.equal(PROVIDER_FAILURE_RULES.some(rule => rule.access === ACCESS_WILDCARD), false);
        return;
    }
    for (let index = firstWildcardIndex; index < PROVIDER_FAILURE_RULES.length; index += 1) {
        assert.equal(
            PROVIDER_FAILURE_RULES[index].access,
            ACCESS_WILDCARD,
            `第 ${index} 条必须是通配规则：通配只能连续放在数组末尾`
        );
    }
});

test('workbuddy 模型级限流：上游 6004 只排除号 × 模型到 reset，不锁号、不出口连带', () => {
    const resetAt = Math.floor(Date.now() / 1000) + 79886;
    // 网关把上游 429 包成 500 proxy_error，6004 原文留在 message 里
    const body = JSON.stringify({
        error: {
            message: 'WorkBuddy上游错误：{"code":6004,"msg":"您的使用量已超出频率限制，将在 2026-12-23 12:04:44 UTC+8 重置，您也可以切换其他模型继续使用。","resetAt":' + resetAt + '}',
            type: 'proxy_error',
            code: 'internal'
        }
    });
    const decision = classifyFailure({ status: 500, bodyText: body, routing, provider: 'workbuddy', accessId: 'agent2api' });
    assert.equal(decision.kind, 'modelRateLimit');
    assert.equal(decision.retryable, true);
    assert.equal(decision.accountCooldownSec, null, '不锁整号');
    assert.equal(decision.channelBackoffSec, null, '不退避渠道');
    assert.equal(decision.punishChannel, false, '不罚换号锁');
    assert.equal(decision.modelExcludeSec, null, '不排除整条渠道的模型条目');
    assert.ok(decision.accountModelExcludeSec >= 79880 && decision.accountModelExcludeSec <= 79890,
        `应采信 reset_at 约 79886 秒，实际 ${decision.accountModelExcludeSec}`);
    // 普通 500（没有模型级限流文案）仍走通用 5xx
    const plain = classifyFailure({
        status: 500,
        bodyText: bodyOf({ code: 'internal', message: 'WorkBuddy网络请求未完成' }),
        routing,
        provider: 'workbuddy',
        accessId: 'agent2api'
    });
    assert.equal(plain.kind, 'serverError');
    // 别的接入不吃这条规则
    const other = classifyFailure({ status: 500, bodyText: body, routing, provider: 'workbuddy', accessId: 'workbuddy2api' });
    assert.equal(other.kind, 'serverError');
});

test('workbuddy 会话被上游吊销：网关 500 + 12153 只锁该号 6 小时、不退避渠道', () => {
    // 网关实测原文（2026-12-25）：上游 401 被包成 500 proxy_error，12153 / invalid_grant 在 message 里
    const cases = [
        'WorkBuddy未返回合法JSON；自动续期也失败：上游返回 401：12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)',
        'upstream 401: {"code":12153,"msg":"invalid_grant: refresh token revoked"}',
        'WorkBuddy网络请求未完成；自动续期也失败：refresh token revoked'
    ];
    for (const message of cases) {
        const decision = classifyFailure({
            status: 500,
            bodyText: bodyOf({ message, type: 'proxy_error', code: 'internal' }),
            routing,
            provider: 'workbuddy',
            accessId: 'agent2api'
        });
        assert.equal(decision.kind, 'auth', `应判会话吊销：${message.slice(0, 40)}`);
        assert.equal(decision.retryable, true, '本单换号重试');
        assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.workbuddyRevokedLock, '只锁该号 6 小时');
        assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
        assert.equal(decision.punishChannel, false, '不罚换号锁');
    }
    // 普通 500（没有吊销特征）：仍走通用 5xx
    const plain = classifyFailure({
        status: 500,
        bodyText: bodyOf({ code: 'internal', message: 'WorkBuddy网络请求未完成' }),
        routing,
        provider: 'workbuddy',
        accessId: 'agent2api'
    });
    assert.equal(plain.kind, 'serverError');
    // 别的接入不吃这条规则
    const other = classifyFailure({
        status: 500,
        bodyText: bodyOf({ message: 'WorkBuddy未返回合法JSON；自动续期也失败：上游返回 401：12153:invalid_grant' }),
        routing,
        provider: 'workbuddy',
        accessId: 'workbuddy2api'
    });
    assert.equal(other.kind, 'serverError');
});

test('workbuddy 定址号不可用：网关 500 + not usable right now 只锁该号 1 小时、不退避渠道', () => {
    const cases = [
        "pinned account '16dd9ea9' is not usable right now: 账号封禁（需手动启用）",
        "pinned account '16dd9ea9' is not usable right now: 已停用",
        "pinned account '16dd9ea9' is not usable right now: 凭证已过期",
        "pinned account '16dd9ea9' is not usable right now: 软限流冷却 剩余 3 min"
    ];
    for (const message of cases) {
        const decision = classifyFailure({
            status: 500,
            bodyText: bodyOf({ message, type: 'proxy_error', code: 'internal' }),
            routing,
            provider: 'workbuddy',
            accessId: 'agent2api'
        });
        assert.equal(decision.kind, 'accountUnusable', `应判定址号不可用：${message.slice(0, 40)}`);
        assert.equal(decision.retryable, true, '本单换号重试');
        assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.workbuddyAccountUnusableLock, '只锁该号 1 小时');
        assert.equal(decision.channelBackoffSec, null, '不退避整条渠道（同渠道其它号照常）');
        assert.equal(decision.punishChannel, false, '不罚换号锁');
    }
    // 普通 500（没有该文案）：仍走通用 5xx 分支（退避渠道）
    const plain = classifyFailure({
        status: 500,
        bodyText: bodyOf({ code: 'internal', message: 'WorkBuddy网络请求未完成' }),
        routing,
        provider: 'workbuddy',
        accessId: 'agent2api'
    });
    assert.equal(plain.kind, 'serverError');
    assert.equal(plain.channelBackoffSec, routing.channelBackoffSec, '普通 500 仍退避渠道');
});

test('workbuddy 号该模型不可用：模型级原因只排除号 × 模型，不锁整号', () => {
    // hub 的 unavailable_reason 里，模型级原因（冷却 / 仅限 PRO / 该模型额度用尽）
    // 与号级原因（停用 / 封禁 / 凭证过期）混在同一句里 —— 必须按前缀分家，
    // 否则一个 3 分钟的模型冷却会把整号锁 1 小时，同号其它模型跟着白闲。
    const modelCases = [
        "pinned account '16dd9ea9' is not usable right now: 模型 deepseek-v4.1-flash 冷却 剩余 3 min",
        "pinned account '16dd9ea9' is not usable right now: 该模型仅限 PRO 账号",
        "pinned account '16dd9ea9' is not usable right now: 该模型今日额度用尽",
        "pinned account '16dd9ea9' is not usable right now: 该模型已被人工禁用"
    ];
    for (const message of modelCases) {
        const decision = classifyFailure({
            status: 500,
            bodyText: bodyOf({ message, type: 'proxy_error', code: 'internal' }),
            routing,
            provider: 'workbuddy',
            accessId: 'agent2api'
        });
        assert.equal(decision.kind, 'accountUnusableModel', `应判模型级不可用：${message.slice(0, 40)}`);
        assert.equal(decision.retryable, true);
        assert.equal(decision.accountCooldownSec, null, '不锁整号（同号其它模型照常）');
        assert.equal(decision.accountModelExcludeSec, FIXED_FAILURE_SEC.workbuddyModelUnusableExclude, '只排除该号 × 该模型');
        assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
        assert.equal(decision.punishChannel, false);
    }
    // 号级原因不能落进模型级规则
    const accountLevel = classifyFailure({
        status: 500,
        bodyText: bodyOf({ message: "pinned account '16dd9ea9' is not usable right now: 已停用" }),
        routing,
        provider: 'workbuddy',
        accessId: 'agent2api'
    });
    assert.equal(accountLevel.kind, 'accountUnusable', '号级原因仍锁整号');
    assert.equal(accountLevel.accountModelExcludeSec, null);
});

test('workbuddy 号池抽干：no usable account 只退避渠道几秒、不锁号', () => {
    const cases = [
        "no usable account for realm 'cn': every candidate is cooling",
        'no healthy account available in pool; check /status or retry later'
    ];
    for (const message of cases) {
        const decision = classifyFailure({
            status: 500,
            bodyText: bodyOf({ message, type: 'proxy_error', code: 'internal' }),
            routing,
            provider: 'workbuddy',
            accessId: 'agent2api'
        });
        assert.equal(decision.kind, 'poolEmpty', `应判号池抽干：${message.slice(0, 40)}`);
        assert.equal(decision.retryable, true);
        assert.equal(decision.accountCooldownSec, null, '不锁号（号没坏，是此刻都不该用）');
        assert.equal(decision.channelBackoffSec, FIXED_FAILURE_SEC.workbuddyPoolEmptyBackoff, '渠道退避几秒');
        assert.equal(decision.punishChannel, false);
    }
    // 与「定址号不可用」互斥：带 not usable right now 的不能判成池空
    const pinned = classifyFailure({
        status: 500,
        bodyText: bodyOf({ message: "pinned account '16dd9ea9' is not usable right now: 已停用" }),
        routing,
        provider: 'workbuddy',
        accessId: 'agent2api'
    });
    assert.equal(pinned.kind, 'accountUnusable', '号不可用优先判，不能落池空');
});

test('workbuddy 账号额度用尽：上游 14018 / 积分不足只冷却该号，不退避渠道', () => {
    const cases = [
        'WorkBuddy上游错误：{"code":14018,"msg":"积分余额不足"}',
        'WorkBuddy未返回合法JSON；积分余额不足，请充值',
        'insufficient credit'
    ];
    for (const message of cases) {
        const decision = classifyFailure({
            status: 500,
            bodyText: bodyOf({ message, type: 'proxy_error', code: 'internal' }),
            routing,
            provider: 'workbuddy',
            accessId: 'agent2api'
        });
        assert.equal(decision.kind, 'quota', `应判额度用尽：${message.slice(0, 40)}`);
        assert.equal(decision.retryable, true);
        assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.workbuddyCreditLock, '只冷却该号 30 分钟');
        assert.equal(decision.channelBackoffSec, null, '额度是号的问题，不退避渠道');
        assert.equal(decision.punishChannel, false);
    }
});

test('zcode2api 404 模型不可用：routeEmptyOther + 条目排除 60 秒 + 不透传', () => {
    const bodies = [
        bodyOf({ code: 'unsupported_model', message: '模型不支持' }),
        bodyOf({ code: 'model_not_allowed', message: '模型不允许' }),
        '{"error":{"message":"Model not found"}}',
        '{"error":{"code":"model_not_found"}}'
    ];
    for (const bodyText of bodies) {
        const decision = classifyFailure({ status: 404, bodyText, routing, provider: 'zcode', accessId: 'zcode2api' });
        assert.equal(decision.kind, 'routeEmptyOther', `正文 ${bodyText} 应判 routeEmptyOther`);
        assert.equal(decision.retryable, true);
        assert.equal(decision.accountCooldownSec, null, '不锁号');
        assert.equal(decision.channelBackoffSec, null, '不退避渠道');
        assert.equal(decision.modelExcludeSec, ZCODE2API_MODEL_EXCLUDE_SEC);
        assert.equal(decision.accountModelExcludeSec, null);
        assert.equal(decision.punishChannel, false, '不罚渠道换号锁');
        // 搬表时修掉的缺陷：404 模型不支持必须明确不透传（不能残留通用 notFound 的 passthrough）
        assert.equal(decision.passthrough, false);
    }
});

test('zcode2api 404 其它文案：不命中专属规则，按通用 notFound 透传', () => {
    const decision = classifyFailure({
        status: 404,
        bodyText: bodyOf({ code: 'unknown_path', message: '路径不存在' }),
        routing,
        provider: 'zcode',
        accessId: 'zcode2api'
    });
    assert.equal(decision.kind, 'notFound');
    assert.equal(decision.retryable, false);
    assert.equal(decision.passthrough, true);
});

test('zcode2api 401 / 403：auth + 号冷却 600 秒 + 不退避渠道 + 不透传', () => {
    for (const status of [401, 403]) {
        const decision = classifyFailure({
            status,
            bodyText: bodyOf({ code: 'key_denied', message: '专用 key 被拒' }),
            routing,
            provider: 'zcode',
            accessId: 'zcode2api'
        });
        assert.equal(decision.kind, 'auth', `${status} 应判 auth`);
        assert.equal(decision.retryable, true);
        assert.equal(decision.accountCooldownSec, ZCODE2API_AUTH_LOCK_SEC);
        assert.equal(decision.accountCooldownSec, 600);
        assert.equal(decision.channelBackoffSec, null, '渠道不退避');
        assert.equal(decision.modelExcludeSec, null, '不排除条目');
        assert.equal(decision.accountModelExcludeSec, null);
        assert.equal(decision.punishChannel, false, '不罚渠道换号锁');
        assert.equal(decision.passthrough, false);
    }
});

test('zcode2api 401 / 403 纯文本正文也认（适配器搬表前的整段小写子串口径）', () => {
    // 适配器 classifyError 仍按整段正文小写匹配，纯文本 key_denied 没有 JSON 错误体
    const rule = matchProviderRule({ provider: 'zcode', status: 401, message: 'key_denied', accessId: 'zcode2api' });
    assert.equal(rule?.id, 'zcode2api-key-denied');
});

test('按接入双向隔离：agent2api 的 zcode 不吃 zcode2api 规则，反之亦然', () => {
    const modelBody = bodyOf({ code: 'unsupported_model', message: '模型不支持' });
    // zcode2api::zcode 吃自己的 404 规则
    const z2a = classifyFailure({ status: 404, bodyText: modelBody, routing, provider: 'zcode', accessId: 'zcode2api' });
    assert.equal(z2a.kind, 'routeEmptyOther');
    // agent2api::zcode 不吃：同名渠道属于另一家接入，按通用 404 透传
    const a2a = classifyFailure({ status: 404, bodyText: modelBody, routing, provider: 'zcode', accessId: 'agent2api' });
    assert.equal(a2a.kind, 'notFound');
    assert.equal(a2a.passthrough, true);
    // 不带 accessId 的缺省也是 agent2api，同样不吃
    assert.equal(matchProviderRule({ provider: 'zcode', status: 404, message: 'unsupported_model' }), null);
    // 反向：Agent2API 的 LobsterAI 风控码，zcode2api 不吃
    const lobsterBody = bodyOf({ code: 'upstream_error', message: '上游拒绝', upstream_code: 40302 });
    const z2aLobster = classifyFailure({ status: 400, bodyText: lobsterBody, routing, provider: 'lobsterai', accessId: 'zcode2api' });
    assert.equal(z2aLobster.kind, 'badRequest');
    const a2aLobster = classifyFailure({ status: 400, bodyText: lobsterBody, routing, provider: 'lobsterai', accessId: 'agent2api' });
    assert.equal(a2aLobster.kind, 'channelFreeze');
});

test('通配规则：本接入专属优先于通配，即使通配排在数组前面', () => {
    // 合成一张「违规摆放」的表：通配在前、专属在后。匹配器两轮扫描，专属必须赢
    const rules = [
        {
            id: 'wildcard-generic',
            access: ACCESS_WILDCARD,
            provider: 'zcode',
            label: '通配兜底',
            match: { statuses: [404] },
            decision: { kind: 'serverError', retryable: true }
        },
        {
            id: 'zcode2api-own',
            access: ACCESS_ZCODE2API,
            provider: 'zcode',
            label: '专属',
            match: { statuses: [404] },
            decision: { kind: 'routeEmptyOther', retryable: true }
        }
    ];
    const hit = matchProviderRule({ provider: 'zcode', status: 404, accessId: 'zcode2api', rules });
    assert.equal(hit?.id, 'zcode2api-own', '本接入专属必须优先于通配');
    // 其它接入没有专属规则，才落到通配
    const fallback = matchProviderRule({ provider: 'zcode', status: 404, accessId: 'agent2api', rules });
    assert.equal(fallback?.id, 'wildcard-generic');
    // 通配对所有接入可用
    const other = matchProviderRule({ provider: 'zcode', status: 404, accessId: 'some-other-access', rules });
    assert.equal(other?.id, 'wildcard-generic');
});

test('通配规则：真实表里通配规则排在所有专属规则之后', () => {
    const wildcardIndexes = PROVIDER_FAILURE_RULES
        .map((rule, index) => (rule.access === ACCESS_WILDCARD ? index : -1))
        .filter(index => index >= 0);
    if (wildcardIndexes.length === 0) {
        return;
    }
    const firstWildcard = wildcardIndexes[0];
    for (let index = 0; index < firstWildcard; index += 1) {
        assert.notEqual(PROVIDER_FAILURE_RULES[index].access, ACCESS_WILDCARD);
    }
});

test('buildLockRules：不传 accessId 与传 agent2api 完全一致，且不含 zcode2api 专属', () => {
    const legacy = buildLockRules(routing);
    const explicit = buildLockRules(routing, { accessId: 'agent2api' });
    // at 是生成时刻，逐组比对即可
    assert.deepEqual(legacy.groups, explicit.groups);
    const penaltyKeys = ruleKeysOf(legacy.groups, 'penalty');
    const gateKeys = ruleKeysOf(legacy.groups, 'gate');
    assert.ok(penaltyKeys.includes('accountCooldown'));
    assert.ok(penaltyKeys.includes('gatewayLimiterBlocked'));
    assert.ok(penaltyKeys.includes('noGroup'));
    assert.ok(penaltyKeys.includes('lobsterRisk'));
    assert.equal(penaltyKeys.includes('zcode2apiModelUnavailable'), false);
    assert.equal(penaltyKeys.includes('zcode2apiKeyDenied'), false);
    assert.ok(gateKeys.includes('disabled'));
    // 每条规则都带 access 供页面分组
    for (const group of legacy.groups) {
        for (const rule of group.rules) {
            assert.equal(Object.hasOwn(rule, 'access'), true, `规则 ${rule.key} 必须带 access`);
        }
    }
});

test('buildLockRules：zcode2api 出自己两条 + 通用规则，不出 Agent2API 专属', () => {
    const payload = buildLockRules(routing, { accessId: 'zcode2api' });
    const penaltyKeys = ruleKeysOf(payload.groups, 'penalty');
    const gateKeys = ruleKeysOf(payload.groups, 'gate');
    // 自己的两条
    assert.ok(penaltyKeys.includes('zcode2apiModelUnavailable'));
    assert.ok(penaltyKeys.includes('zcode2apiKeyDenied'));
    // 通用 HTTP 分级照出
    assert.ok(penaltyKeys.includes('accountCooldown'));
    assert.ok(penaltyKeys.includes('authBlock'));
    assert.ok(penaltyKeys.includes('channelBackoff'));
    assert.ok(penaltyKeys.includes('switchLock'));
    // Agent2API 专属不出
    for (const key of ['lobsterRisk', 'loomyUpstream', 'loomyUpstreamTimeout', 'externalInflight', 'gatewayLimiterBlocked', 'noGroup', 'modelExclusion']) {
        assert.equal(penaltyKeys.includes(key), false, `zcode2api 不应看到 Agent2API 专属规则 ${key}`);
    }
    // 资格门是选路阶段的通用门，对每个接入都出
    assert.ok(gateKeys.length > 0);
    assert.ok(gateKeys.includes('disabled'));
    // 账号读数门（缺凭证 / 要重登 / 上游冷却）是内核门卫 channelState.accountBlockReason
    // 统一判的，不分接入；zcode2api 的 mapAccount 会按 status='relogin' 置 needsRelogin，
    // 这几道门对它真实生效，所以规则页要出。只有 Agent2API 网关的限制器模型门仍是它专属。
    for (const key of ['noCredentials', 'needsRelogin', 'gatewayCooling']) {
        assert.ok(gateKeys.includes(key), `zcode2api 的账号读数门 ${key} 真实生效，规则页必须出`);
    }
    for (const key of ['limiterModelBlocked']) {
        assert.equal(gateKeys.includes(key), false, `zcode2api 不应看到 Agent2API 专属资格门 ${key}`);
    }
});

test('buildLockRules：未知接入只出通用规则（不含任何专属）', () => {
    const payload = buildLockRules(routing, { accessId: 'some-other-access' });
    const penaltyKeys = ruleKeysOf(payload.groups, 'penalty');
    assert.equal(penaltyKeys.includes('zcode2apiModelUnavailable'), false);
    assert.equal(penaltyKeys.includes('lobsterRisk'), false);
    assert.equal(penaltyKeys.includes('gatewayLimiterBlocked'), false);
    assert.ok(penaltyKeys.includes('accountCooldown'));
});
