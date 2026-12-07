import test from 'node:test';
import assert from 'node:assert/strict';
import { blockedByLimiter, limiterModelKey, zeroBalanceBlocked } from '../src/registry.js';

/**
 * 兼容读额度（2026-12-07）：OfficeAce 这类渠道在网关账号清单里余额是空的，
 * 真正的额度只在余额快照里，Router 必须认它，否则会把额度已归零的号当成健康号一直派单。
 * 这里用网关真实返回的形状做样本（只读抓取自 /api/accounts/usage/snapshot）。
 */

/** 网关 limiterStates 的一个账号样本：OfficeAce 归零号（命中账号级限制器） */
const OFFICEACE_BLOCKED = [
    {
        account: true,
        conditions: [{
            hit: true,
            known: true,
            local: false,
            modelValues: {},
            models: [],
            reason: '',
            resetsAt: 0,
            value: 0,
            windowStart: 0
        }],
        hit: true,
        models: []
    }
];

/** 同一渠道还有 50 积分的号：限制器没命中 */
const OFFICEACE_OK = [
    {
        account: false,
        conditions: [{
            hit: false,
            known: true,
            local: false,
            modelValues: {},
            models: [],
            reason: '',
            resetsAt: 0,
            value: 50,
            windowStart: 0
        }],
        hit: false,
        models: []
    }
];

test('限制器判定：账号级命中才算整号被拦', () => {
    const { accounts } = blockedByLimiter({
        'officeace-plugin-account-a640ec03': OFFICEACE_BLOCKED,
        'officeace-plugin-account-47bd7396': OFFICEACE_OK
    });
    assert.equal(accounts.get('officeace-plugin-account-a640ec03'), true, '归零号应被判被拦');
    assert.equal(accounts.has('officeace-plugin-account-47bd7396'), false, '还有 50 积分的号不该被判');
});

test('限制器判定：带模型限定的命中只进模型名单，不牵连整号', () => {
    // ZCode 真实形状：GLM-5.3-Flash 额度用尽被拦，GLM-5.4 照常
    const { accounts, models } = blockedByLimiter({
        'zcode-plugin-account-8e615ca': [
            { account: false, hit: false, models: ['GLM-5.4-Trial', 'glm-5.4'], conditions: [] },
            { account: true, hit: true, models: ['GLM-5.3-Flash-Trial', 'glm-5.3-flash'], conditions: [] }
        ]
    });
    assert.equal(accounts.has('zcode-plugin-account-8e615ca'), false, '号还能跑 GLM-5.4，不能整号拉黑');
    const blockedModels = models.get('zcode-plugin-account-8e615ca');
    assert.deepEqual([...blockedModels].sort(), ['GLM-5.3-Flash-Trial', 'glm-5.3-flash']);
});

test('限制器判定：同一账号两条组都命中时，模型名单合并、整号名单不误加', () => {
    const { accounts, models } = blockedByLimiter({
        acc1: [
            { account: true, hit: true, models: ['m1'], conditions: [] },
            { account: true, hit: true, models: ['m2', 'm1'], conditions: [] }
        ]
    });
    assert.equal(accounts.has('acc1'), false);
    assert.deepEqual([...models.get('acc1')].sort(), ['m1', 'm2']);
});

test('限制器判定：同一账号既有账号级又有模型级命中时，两份名单都记', () => {
    const { accounts, models } = blockedByLimiter({
        acc1: [
            { account: true, hit: true, models: [], conditions: [] },
            { account: true, hit: true, models: ['m1'], conditions: [] }
        ]
    });
    assert.equal(accounts.get('acc1'), true, '整号被拦优先');
    assert.deepEqual([...models.get('acc1')], ['m1'], '模型名单照记，下游两处都能查');
});

test('限制器判定：同一账号多条组时，任一账号级组命中即被拦', () => {
    const { accounts } = blockedByLimiter({
        acc1: [
            { account: false, hit: false, models: [], conditions: [] },
            { account: true, hit: true, models: [], conditions: [] }
        ]
    });
    assert.equal(accounts.get('acc1'), true);
});

test('限制器判定：快照形状异常时全部放行（宁可多试一次，不误挡号）', () => {
    for (const bad of [null, undefined, 'nope']) {
        const { accounts, models } = blockedByLimiter(bad);
        assert.equal(accounts.size, 0);
        assert.equal(models.size, 0);
    }
    const { accounts, models } = blockedByLimiter({
        acc1: 'not-an-array',
        acc2: null,
        acc3: [null, { hit: true }]
    });
    assert.equal(accounts.size, 0, 'models 缺失不能当成账号级');
    assert.equal(models.size, 0);
});

test('限制器判定：模型比较键统一小写，目录写大写也能命中', () => {
    // 网关快照写 glm-5.3-flash，模型目录写 GLM-5.3-Flash，严格等号永远对不上
    const { models, modelKeys } = blockedByLimiter({
        'zcode-plugin-account-8e615ca': [
            { account: false, hit: true, models: ['glm-5.3-flash', 'GLM-5.3-Flash-Trial'], conditions: [] }
        ]
    });
    assert.deepEqual([...models.get('zcode-plugin-account-8e615ca')].sort(), ['GLM-5.3-Flash-Trial', 'glm-5.3-flash'], '显示名单保留网关原写法');
    const keys = modelKeys.get('zcode-plugin-account-8e615ca');
    assert.equal(keys.has('glm-5.3-flash'), true);
    assert.equal(keys.has(limiterModelKey('GLM-5.3-Flash')), true, '目录大写 id 归一后必须命中');
    assert.equal(keys.has(limiterModelKey(' GLM-5.3-Flash ')), true, '首尾空白不影响命中');
    assert.equal(keys.has(limiterModelKey('GLM-5.4')), false, '同号其他模型不受牵连');
});

test('零额度硬闸：快照读数为 0 且新鲜 → 直接不选', () => {
    const now = 1700000000000;
    const fresh = now - 60 * 1000;
    assert.equal(zeroBalanceBlocked({
        balance: { remaining: 0, unlimited: false, unit: '积分', source: 'snapshot' },
        usageAt: fresh,
        now
    }), true);
    // 负数（透支）同样算归零
    assert.equal(zeroBalanceBlocked({
        balance: { remaining: -3, unlimited: false, unit: '积分', source: 'snapshot' },
        usageAt: fresh,
        now
    }), true);
    // 账号清单来源看 lastSyncAt
    assert.equal(zeroBalanceBlocked({
        balance: { remaining: 0, unlimited: false, source: 'gateway' },
        lastSyncAt: fresh,
        now
    }), true);
});

test('零额度硬闸：读数不新鲜 / 未知 / 无限额度一律放行（绝不拿旧 0 或未知当没额度）', () => {
    const now = 1700000000000;
    const stale = now - 11 * 60 * 1000;
    // 快照超过 10 分钟没刷新成功：放行
    assert.equal(zeroBalanceBlocked({
        balance: { remaining: 0, unlimited: false, source: 'snapshot' },
        usageAt: stale,
        now
    }), false);
    // 账号清单同步停更：放行
    assert.equal(zeroBalanceBlocked({
        balance: { remaining: 0, unlimited: false, source: 'gateway' },
        lastSyncAt: stale,
        now
    }), false);
    // 从未同步过（时间戳 0）：放行
    assert.equal(zeroBalanceBlocked({
        balance: { remaining: 0, unlimited: false, source: 'snapshot' },
        usageAt: 0,
        now
    }), false);
    // 读数未知（null）：不拿未知当 0
    assert.equal(zeroBalanceBlocked({
        balance: { remaining: null, unlimited: false, source: 'snapshot' },
        usageAt: now,
        now
    }), false);
    // 无限额度
    assert.equal(zeroBalanceBlocked({
        balance: { remaining: 0, unlimited: true, source: 'snapshot' },
        usageAt: now,
        now
    }), false);
    // 还有余额
    assert.equal(zeroBalanceBlocked({
        balance: { remaining: 5, unlimited: false, source: 'snapshot' },
        usageAt: now,
        now
    }), false);
    // 库记录没有可靠时间戳，不参与硬闸
    assert.equal(zeroBalanceBlocked({
        balance: { remaining: 0, unlimited: false, source: 'db' },
        usageAt: now,
        lastSyncAt: now,
        now
    }), false);
    // 没有读数
    assert.equal(zeroBalanceBlocked({ balance: null, usageAt: now, now }), false);
});
