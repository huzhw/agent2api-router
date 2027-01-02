import test from 'node:test';
import assert from 'node:assert/strict';
import { accountCoolingUntilOf, gatewayModelLimitsOf } from '../src/registry.js';
import { normalizeAccount } from '../src/access/contract.js';
import { createScheduler } from '../src/scheduler.js';
import { createChannelState } from '../src/channelState.js';

/**
 * 网关模型级限流（rateLimits[模型]）的口径回归：
 * - 只按「号 × 模型」跳过，不折成账号级冷却；
 * - 账号级冷却只认 routingCooldowns / providerCooldown / upstreamCooldownUntil；
 * - 契约层透传，调度器只跳该组合，同号其他模型 / 同模型其他号照常。
 */

const NOW = 1_800_000_000_000;

test('账号级冷却不并入 rateLimits；rateLimits 单独抽出为模型级限流', () => {
    const raw = {
        id: 'wb-1',
        provider: 'workbuddy',
        routingCooldowns: {},
        rateLimits: {
            'deepseek-v4.1-flash': { resetAt: NOW + 3600_000, scope: 'model' },
            'old-model': { resetAt: NOW - 1000, scope: 'model' }
        }
    };
    assert.equal(accountCoolingUntilOf(raw, NOW), 0, 'rateLimits 不能再折成账号级 coolingUntil');
    assert.deepEqual(gatewayModelLimitsOf(raw, NOW), { 'deepseek-v4.1-flash': NOW + 3600_000 });
});

test('账号级冷却仍认 routingCooldowns/@account 与 upstreamCooldownUntil', () => {
    const raw = {
        routingCooldowns: { '@account': { resetAt: NOW + 60_000 } },
        upstreamCooldownUntil: NOW + 120_000,
        rateLimits: { 'deepseek-v4.1-flash': { resetAt: NOW + 3600_000 } }
    };
    assert.equal(accountCoolingUntilOf(raw, NOW), NOW + 120_000);
});

test('模型级限流表键统一小写、回归时保留最晚恢复时刻', () => {
    const raw = {
        rateLimits: {
            'DeepSeek-V4.1-Flash': { resetAt: NOW + 60_000 },
            'deepseek-v4.1-flash': { resetAt: NOW + 120_000 }
        }
    };
    const limits = gatewayModelLimitsOf(raw, NOW);
    assert.deepEqual(Object.keys(limits), ['deepseek-v4.1-flash']);
    assert.equal(limits['deepseek-v4.1-flash'], NOW + 120_000);
});

test('契约层透传模型级限流，不把它当账号冷却', () => {
    const account = normalizeAccount({
        id: 'acc-1',
        channelId: 'workbuddy',
        status: 'active',
        coolingUntil: 0,
        gatewayModelLimits: { 'DeepSeek-V4.1-Flash': NOW + 3600_000 }
    });
    assert.equal(account.coolingUntil, 0);
    assert.equal(account.limited, false);
    assert.deepEqual(account.gatewayModelLimits, { 'deepseek-v4.1-flash': NOW + 3600_000 });
});

/** 建一套最小调度器（真 channelState + 假 registry） */
function setupScheduler(members) {
    const config = {
        routing: {
            maxInFlightPerChannel: 2,
            switchLockSec: 20,
            estimateCharsPerToken: 1.5,
            defaultMaxTokens: 16000,
            useObservedMetrics: true,
            observedWeight: 1,
            observedMinSamples: 5,
            costMode: 'off',
            maxPricePerMTokens: 0,
            channelPriorityMode: 'capAsc',
            modelCapability: {},
            modelAliases: {}
        }
    };
    const channelState = createChannelState(config);
    const registry = {
        isModelEnabled: () => true,
        isAccountRoutable: () => true,
        isAccountModelBlocked: () => false,
        hasAcctGroup: () => true,
        entryPricing: () => null,
        catalogPricing: () => ({ currency: 'cny', fxRate: null })
    };
    const scheduler = createScheduler({ config, channelState, registry });
    const pool = { id: 'p1', name: 'p1', members };
    return { scheduler, pools: [pool] };
}

/** 造一条模型成员（单账号） */
function memberOf(provider, model, accountId) {
    return {
        provider,
        model,
        accounts: [accountId],
        maxTier: 6,
        gatewayOrder: 0,
        capabilities: {
            maxInputTokens: 1000000,
            maxOutputTokens: 300000,
            supportsToolCall: true
        }
    };
}

/** 造一个契约归一账号（可带模型级限流表） */
function accountOf(id, extra = {}) {
    return {
        id,
        provider: 'a',
        enabled: true,
        hasCredentials: true,
        needsRelogin: false,
        expiresAt: 0,
        coolingUntil: 0,
        gatewayModelLimits: {},
        ...extra
    };
}

const body = { model: 'pool-model', messages: [{ role: 'user', content: '你好' }], max_tokens: 16 };

test('调度门卫：网关模型级限流只跳过该号 × 该模型，同号其他模型照常', () => {
    const { scheduler, pools } = setupScheduler(
        [memberOf('a', 'm1', 'acc1'), memberOf('a', 'm2', 'acc1')]
    );
    const acc = accountOf('acc1', { gatewayModelLimits: { m1: Date.now() + 3600_000 } });
    const picked = scheduler.select({ pools, accounts: [acc], body });
    assert.equal(picked?.provider, 'a');
    assert.equal(picked?.model, 'm2', 'm1 被模型级限流挡住，同号 m2 照常可用');
    assert.equal(picked?.accountId, 'acc1');
});

test('调度门卫：同模型其他号照常可用，被限的组合不选', () => {
    const { scheduler, pools } = setupScheduler(
        [memberOf('a', 'm1', 'acc1'), memberOf('a', 'm1', 'acc2')]
    );
    const acc1 = accountOf('acc1', { gatewayModelLimits: { m1: Date.now() + 3600_000 } });
    const acc2 = accountOf('acc2');
    const picked = scheduler.select({ pools, accounts: [acc1, acc2], body });
    assert.equal(picked?.provider, 'a');
    assert.equal(picked?.model, 'm1');
    assert.equal(picked?.accountId, 'acc2', 'm1 上 acc1 被该模型限流，只能落到 acc2');
});

test('调度门卫：模型级限流记进审计原因 gatewayModelRateLimit', () => {
    const { scheduler, pools } = setupScheduler(
        [memberOf('a', 'm1', 'acc1'), memberOf('a', 'm2', 'acc1')]
    );
    const acc = accountOf('acc1', { gatewayModelLimits: { m1: Date.now() + 3600_000 } });
    const picked = scheduler.select({ pools, accounts: [acc], body });
    const drop = (picked?.trace?.droppedMembers ?? []).find(item => item.provider === 'a' && item.model === 'm1');
    assert.equal(drop?.reason, 'noUsableAccount');
    assert.equal(drop?.blocks?.[0]?.reason, 'gatewayModelRateLimit');
});
