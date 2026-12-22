import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAccessAccountsView } from '../src/accessView.js';

/**
 * 通用接入「账号与额度」读数测试：验证调度侧读数（排序 / 活跃 / 冷却锁号 / 号 × 模型排除）
 * 的拼接口径，不用真 hub / MySQL / Redis。
 *
 * 口径对照：
 * - 顺序 = 渠道顺位（排序表）→ 渠道内选号策略（expiry 到期优先 / cursor 游标）→ 账号 id；
 * - 未进池的号 pickOrder=null，排在进池号之后；
 * - 冷却取适配器与本侧更晚的时刻，本侧冷却附原因与出口连带；
 * - 号 × 模型排除只挂到对应账号。
 */

/** 当前时刻（固定值，避免测试跑在真实时间上抖动） */
const NOW = 1798000000000;

/**
 * 造一条渠道。
 *
 * @param {string} channelId 裸渠道 id
 * @param {string} label 显示名
 * @returns {object} hub 合并视图的渠道行
 */
function channelOf(channelId, label) {
    return {
        id: `fake::${channelId}`,
        accessId: 'fake',
        channelId,
        label,
        familyKey: `fake::${channelId}`
    };
}

/**
 * 造一个账号。
 *
 * @param {object} input 账号字段
 * @returns {object} hub 合并视图的账号行
 */
function accountOf({ id, channelId = 'c1', name = id, routable = true, coolingUntil = 0, expiryAt = 0 }) {
    return {
        id,
        accessId: 'fake',
        provider: `fake::${channelId}`,
        channelId,
        name,
        status: routable ? 'active' : 'unknown',
        enabled: true,
        routable,
        needsRelogin: false,
        expiresAt: 0,
        coolingUntil,
        balance: null,
        quotas: [],
        usage: expiryAt > 0
            ? {
                at: NOW,
                credits: [{ name: '积分包', expireAt: expiryAt, remain: 10, unit: 'credit' }]
            }
            : null,
        meta: {}
    };
}

test('账号页读数：渠道顺位 + 结算顺序 + 活跃 + 冷却锁号 + 号×模型排除', () => {
    const snapshot = {
        accesses: [{ id: 'fake', error: '' }],
        channels: [channelOf('c1', '渠道一')],
        accounts: [
            accountOf({ id: 'a1', expiryAt: NOW + 3 * 86400000 }),
            accountOf({ id: 'a2', expiryAt: NOW + 86400000 }),
            accountOf({ id: 'a3', expiryAt: NOW + 2 * 86400000 }),
            accountOf({ id: 'a4', routable: false })
        ],
        refreshedAt: NOW - 1000
    };
    const view = buildAccessAccountsView(snapshot, 'fake', {
        now: NOW,
        rankOf: () => 5,
        familyKeyOf: provider => provider,
        stateRows: [{
            provider: 'fake::c1',
            activeAccountId: 'a1',
            inFlight: 2,
            switching: false,
            switchLocked: true,
            switchLockUntil: NOW + 60000,
            channelCooling: true,
            channelCooldownUntil: NOW + 30000,
            channelCooldownReason: '连接失败',
            cooldowns: [{
                accountId: 'a2',
                until: NOW + 120000,
                reason: '429 升级锁号',
                at: NOW,
                egress: '1.2.3.4:3330',
                siblings: ['a3']
            }]
        }],
        restrictions: {
            accountModels: [{
                provider: 'fake::c1',
                accountId: 'a3',
                model: 'm1',
                until: NOW + 3600000,
                reason: 'WorkBuddy 模型级限流',
                at: NOW
            }]
        },
        blockReasonOf: account => {
            if (account.id === 'a2') {
                return 'localCooldown';
            }
            if (account.id === 'a4') {
                return 'needsRelogin';
            }
            return null;
        },
        cursorOf: () => 0,
        attachedIdsOf: () => ['a1', 'a2', 'a3'],
        pickMode: 'expiry',
        freshSec: 3600
    });

    // 渠道行：顺位 / 活跃号 / 处理中 / 换号锁 / 渠道退避 / 计数
    assert.equal(view.channels.length, 1);
    const channel = view.channels[0];
    assert.equal(channel.rank, 5);
    assert.equal(channel.activeAccountId, 'a1');
    assert.equal(channel.activeAccountName, 'a1');
    assert.equal(channel.inFlight, 2);
    assert.equal(channel.switchLocked, true);
    assert.equal(channel.channelCooling, true);
    assert.equal(channel.channelCooldownReason, '连接失败');
    assert.equal(channel.coolingCount, 1);
    assert.equal(channel.modelExclusionCount, 1);

    // 排序：到期优先 a2(1 天) → a3(2 天) → a1(3 天) → a4（未进池，顺序号空）
    assert.deepEqual(view.accounts.map(account => account.id), ['a2', 'a3', 'a1', 'a4']);
    assert.deepEqual(view.accounts.map(account => account.pickOrder), [1, 2, 3, null]);

    // 活跃标记：只有 a1
    assert.deepEqual(view.accounts.map(account => account.active), [false, false, true, false]);

    // 本侧冷却：a2 被锁、附原因与出口连带，routable 被压成 false
    const a2 = view.accounts.find(account => account.id === 'a2');
    assert.equal(a2.routable, false);
    assert.equal(a2.coolingUntil, NOW + 120000);
    assert.equal(a2.coolingReason, '429 升级锁号');
    assert.equal(a2.coolingEgress, '1.2.3.4:3330');
    assert.deepEqual(a2.coolingSiblings, ['a3']);
    assert.equal(a2.blockReason, '本侧冷却中');

    // 号 × 模型排除只挂到 a3
    const a3 = view.accounts.find(account => account.id === 'a3');
    assert.equal(a3.modelExclusions.length, 1);
    assert.equal(a3.modelExclusions[0].model, 'm1');
    assert.equal(a3.modelExclusions[0].reason, 'WorkBuddy 模型级限流');
    assert.equal(view.accounts.find(account => account.id === 'a1').modelExclusions.length, 0);

    // 不可选原因：a4 吃门卫原因码
    assert.equal(view.accounts.find(account => account.id === 'a4').blockReason, '要重登');
});

test('账号页读数：游标模式按游标位置转一圈，多渠道按顺位分块', () => {
    const snapshot = {
        accesses: [{ id: 'fake', error: '' }],
        channels: [channelOf('c1', '渠道一'), channelOf('c2', '渠道二')],
        accounts: [
            accountOf({ id: 'a1' }),
            accountOf({ id: 'a2' }),
            accountOf({ id: 'a3' }),
            accountOf({ id: 'b1', channelId: 'c2' })
        ],
        refreshedAt: NOW
    };
    const view = buildAccessAccountsView(snapshot, 'fake', {
        now: NOW,
        rankOf: provider => (provider === 'fake::c2' ? 1 : 9),
        familyKeyOf: provider => provider,
        stateRows: [],
        restrictions: {},
        blockReasonOf: () => null,
        cursorOf: provider => (provider === 'fake::c1' ? 1 : 0),
        attachedIdsOf: provider => (provider === 'fake::c1' ? ['a1', 'a2', 'a3'] : ['b1']),
        pickMode: 'cursor',
        freshSec: 3600
    });

    // 渠道二的顺位 1 在前，渠道一在后；渠道一从游标 1 起绕：a2 → a3 → a1
    assert.deepEqual(view.accounts.map(account => account.id), ['b1', 'a2', 'a3', 'a1']);
    assert.deepEqual(view.accounts.map(account => account.pickOrder), [1, 1, 2, 3]);
    assert.deepEqual(view.channels.map(channel => channel.provider), ['fake::c2', 'fake::c1']);
    assert.deepEqual(view.channels.map(channel => channel.rank), [1, 9]);
});
