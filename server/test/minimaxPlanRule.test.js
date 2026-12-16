import test from 'node:test';
import assert from 'node:assert/strict';
import { matchProviderRule, MINIMAX_CREDIT_WORD, MINIMAX_PLAN_MODEL_WORD } from '../src/providerFailureRules.js';
import { classifyFailure } from '../src/failurePolicy.js';
import { buildLockRules } from '../src/lockRules.js';
import { FIXED_FAILURE_SEC } from '../../shared/failureDurations.js';

/** 测试用路由参数：与默认值一致；这条规则用固定值，不受这里影响 */
const routing = {
    accountCooldownSec: 300,
    accountHardBlockSec: 1800,
    accountCooldownJitterPct: 20,
    accountCooldownMinSec: 5
};

/** 2026-12-16 实测回执原文（MiniMax Code 403：模型只对 M 套餐开放） */
function planBody(extra = {}) {
    return JSON.stringify({
        error: {
            message: 'model DeepSeek-Flash is not available to this MiniMax Code account (MiniMax 1008): '
                + 'MiniMax Code serves it with an M Plan (Go, Explore, Build or Scale). '
                + "The account's other models are not affected.",
            type: 'invalid_request_error',
            ...extra
        }
    });
}

test('M 套餐限制：按原文文案命中（403，没有顶层 code / upstream_code）', () => {
    const hit = matchProviderRule({
        provider: 'minimax-code',
        status: 403,
        code: '',
        message: `model DeepSeek-Flash ${MINIMAX_PLAN_MODEL_WORD} (MiniMax 1008): `
            + 'MiniMax Code serves it with an M Plan (Go, Explore, Build or Scale)'
    });
    assert.equal(hit?.id, 'minimax-code-plan-model-403');
});

test('M 套餐限制：文案不分大小写，两句任一句就命中', () => {
    const byFirst = matchProviderRule({
        provider: 'minimax-code',
        status: 403,
        code: '',
        message: 'Model DeepSeek-Flash Is Not Available To This Minimax Code Account (MiniMax 1008)'
    });
    assert.equal(byFirst?.id, 'minimax-code-plan-model-403');
    const bySecond = matchProviderRule({
        provider: 'minimax-code',
        status: 403,
        code: '',
        message: 'MiniMax Code serves it with an M Plan (Go, Explore, Build or Scale)'
    });
    assert.equal(bySecond?.id, 'minimax-code-plan-model-403');
});

test('M 套餐限制：只对 minimax-code 族生效，别的渠道同文案不命中', () => {
    const message = `model DeepSeek-Flash ${MINIMAX_PLAN_MODEL_WORD} (MiniMax 1008)`;
    for (const provider of ['trae', 'lobsterai', 'modelscope', 'autoclaw']) {
        assert.equal(matchProviderRule({ provider, status: 403, code: '', message }), null, `${provider} 不该命中`);
    }
    assert.equal(
        matchProviderRule({ provider: 'minimax-code-plugin', status: 403, code: '', message })?.id,
        'minimax-code-plan-model-403',
        '同族插件条目同样吃这条规则'
    );
});

test('M 套餐限制：不锁号、不退避渠道、不罚换号锁、不透传，只排除条目', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: planBody(),
        routing,
        provider: 'minimax-code'
    });
    assert.equal(decision.kind, 'modelRestricted');
    assert.equal(decision.retryable, true, '必须换渠道重试，不能整单失败');
    assert.equal(decision.passthrough, false, '不能原样回给客户端（客户端会显示 API Key 验证失败）');
    assert.equal(decision.accountCooldownSec, null, '号没坏：同号其它模型照常');
    assert.equal(decision.channelBackoffSec, null, '不退避整条渠道');
    assert.equal(decision.accountModelExcludeSec, null, '按条目排除，不按账号 × 模型');
    assert.equal(decision.modelExcludeSec, FIXED_FAILURE_SEC.minimaxPlanModelExclude);
    assert.equal(decision.punishChannel, false, '不加失败换号锁');
    assert.match(decision.reason, /M 套餐/);
});

test('M 套餐限制：同一句带 upstream_code 1008 时仍优先于额度规则', () => {
    // 括号里的 1008 是上游复用的业务码；规则顺序保证「套餐限制」先于「余额不足」命中
    const decision = classifyFailure({
        status: 403,
        bodyText: planBody({ upstream_code: 1008 }),
        routing,
        provider: 'minimax-code'
    });
    assert.equal(decision.kind, 'modelRestricted', '套餐限制必须排在额度码 1008 规则之前');
    assert.equal(decision.accountCooldownSec, null, '不能被额度规则退化成歇号 30 分钟');
});

test('额度码 1008 旧文案仍按额度类处理（没被新规则吞掉）', () => {
    const body = JSON.stringify({
        error: { message: `usage limit reached: ${MINIMAX_CREDIT_WORD}`, type: 'rate_limit_exceeded' }
    });
    const decision = classifyFailure({ status: 429, bodyText: body, routing, provider: 'minimax-code' });
    assert.equal(decision.kind, 'quota');
    assert.equal(decision.accountCooldownSec, FIXED_FAILURE_SEC.minimaxCreditLock);
});

test('M 套餐限制：别的渠道撞同样文案仍按未识别 403 处理（规则不外溢）', () => {
    const decision = classifyFailure({
        status: 403,
        bodyText: planBody(),
        routing,
        provider: 'autoclaw'
    });
    assert.equal(decision.kind, 'auth');
    assert.equal(decision.retryable, false);
});

test('锁规则目录：新规则出现在 Agent2API 的惩罚型锁目录里', () => {
    const payload = buildLockRules(routing, { accessId: 'agent2api' });
    const penalty = payload.groups.find(group => group.key === 'penalty');
    assert.ok(penalty, '必须有惩罚型锁分组');
    assert.ok(
        penalty.rules.some(rule => rule.key === 'minimaxPlanModel'),
        '锁规则目录漏了这条，管理台「锁与冷却」页就看不到'
    );
});
