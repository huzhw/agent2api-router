import test from 'node:test';
import assert from 'node:assert/strict';
import { createZcode2apiAdmin } from '../src/access/zcode2api/admin.js';
import {
    planIsolation,
    suffixOf,
    groupNameOf,
    filterManagedAccounts,
    createZcode2apiGroups
} from '../src/access/zcode2api/groups.js';
import { createZcode2apiAdapter } from '../src/access/zcode2api/index.js';

/**
 * zcode2api 适配器测试：全部用假 fetch + 假 dbReader，不连真实 18798 / 18799，
 * 不读写真实 SQLite。覆盖快照映射、额度桶解析、单号组规划、幂等、secret 回填与停用 / 白名单。
 */

/**
 * 造一个 fetch 响应对象。
 *
 * @param {number} status HTTP 状态码
 * @param {object} body 响应体
 * @returns {object} 响应
 */
function jsonResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return body;
        },
        async text() {
            return JSON.stringify(body);
        }
    };
}

/**
 * 假 zcode2api 控制台：内存里的 accounts / groups / keys，支持登录、列表、建组、移号、建 key、取 secret。
 *
 * @param {object} [options]
 * @param {object[]} [options.accounts] 账号
 * @param {object[]} [options.groups] 分组
 * @param {object[]} [options.keys] 密钥
 * @param {string} [options.password] 管理密码
 * @param {string[]} [options.unrecoverableKeyIds] 这些 key 的 secret 接口返回 key_not_recoverable
 * @returns {{state: object, fetchImpl: Function}} 假服务
 */
function createFakeServer({
    accounts = [],
    groups = [],
    keys = [],
    password = 'test-password',
    unrecoverableKeyIds = []
} = {}) {
    const state = {
        accounts: accounts.map(item => ({ ...item })),
        groups: groups.map(item => ({ ...item })),
        keys: keys.map(item => ({ ...item })),
        password,
        unrecoverableKeyIds: new Set(unrecoverableKeyIds),
        calls: {
            login: 0,
            listAccounts: 0,
            listGroups: 0,
            listKeys: 0,
            createGroup: 0,
            createKey: 0,
            updateAccountGroup: 0,
            getSecret: 0
        },
        sequence: 0
    };

    /**
     * 生成假 id。
     *
     * @param {string} prefix 前缀
     * @returns {string} id
     */
    function nextId(prefix) {
        state.sequence += 1;
        return `${prefix}_${state.sequence}`;
    }

    async function fetchImpl(url, init = {}) {
        const parsed = new URL(String(url));
        const path = parsed.pathname;
        const method = String(init.method ?? 'GET').toUpperCase();
        let body = null;
        if (init.body) {
            body = JSON.parse(init.body);
        }
        if (method === 'POST' && path === '/api/auth/login') {
            state.calls.login += 1;
            if (body?.password !== state.password) {
                return jsonResponse(401, { error: 'unauthorized' });
            }
            return jsonResponse(200, { token: 'fake-token' });
        }
        const authorization = init.headers?.authorization ?? '';
        if (authorization !== 'Bearer fake-token') {
            return jsonResponse(401, { error: 'unauthorized' });
        }
        if (method === 'GET' && path === '/api/accounts') {
            state.calls.listAccounts += 1;
            return jsonResponse(200, state.accounts);
        }
        if (method === 'GET' && path === '/api/groups') {
            state.calls.listGroups += 1;
            return jsonResponse(200, state.groups);
        }
        if (method === 'GET' && path === '/api/keys') {
            state.calls.listKeys += 1;
            return jsonResponse(200, state.keys);
        }
        if (method === 'POST' && path === '/api/groups') {
            state.calls.createGroup += 1;
            const exists = state.groups.some(item => item.name === body?.name);
            if (exists) {
                return jsonResponse(409, { error: 'duplicate_name' });
            }
            const group = {
                id: nextId('g'),
                name: body?.name,
                role: body?.role ?? 'primary',
                family_filter: body?.family_filter ?? null,
                policy: body?.policy ?? 'balanced',
                urgent_window_min: body?.urgent_window_min ?? 180,
                enabled: body?.enabled !== false
            };
            state.groups.push(group);
            return jsonResponse(200, group);
        }
        const accountMatch = path.match(/^\/api\/accounts\/([^/]+)$/);
        if (method === 'PATCH' && accountMatch) {
            state.calls.updateAccountGroup += 1;
            const accountId = decodeURIComponent(accountMatch[1]);
            const account = state.accounts.find(item => item.id === accountId);
            if (!account) {
                return jsonResponse(404, { error: 'not_found' });
            }
            const expected = body?.expected_group_id ?? null;
            const current = account.group_id ?? null;
            if (expected !== current) {
                return jsonResponse(409, { error: 'group_conflict' });
            }
            account.group_id = body?.group_id ?? null;
            return jsonResponse(200, { ok: true });
        }
        if (method === 'POST' && path === '/api/keys') {
            state.calls.createKey += 1;
            const exists = state.keys.some(item => item.name === body?.name);
            if (exists) {
                return jsonResponse(409, { error: 'duplicate_name' });
            }
            const key = {
                id: nextId('key'),
                name: body?.name,
                group_order: Array.isArray(body?.group_order) ? [...body.group_order] : [],
                model_whitelist: Array.isArray(body?.model_whitelist) ? [...body.model_whitelist] : [],
                enabled: body?.enabled !== false,
                secret: `zk2-secret-${state.sequence}`
            };
            state.keys.push(key);
            return jsonResponse(200, { key, secret: key.secret });
        }
        const secretMatch = path.match(/^\/api\/keys\/([^/]+)\/secret$/);
        if (method === 'POST' && secretMatch) {
            state.calls.getSecret += 1;
            const keyId = decodeURIComponent(secretMatch[1]);
            if (state.unrecoverableKeyIds.has(keyId)) {
                return jsonResponse(400, { error: 'key_not_recoverable' });
            }
            const key = state.keys.find(item => item.id === keyId);
            if (!key) {
                return jsonResponse(404, { error: 'not_found' });
            }
            return jsonResponse(200, { secret: key.secret ?? `zk2-recovered-${keyId}` });
        }
        return jsonResponse(404, { error: 'not_found' });
    }

    return { state, fetchImpl };
}

/**
 * 基础配置。
 *
 * @param {object} [options]
 * @param {boolean} [options.enabled] 接入开关
 * @param {boolean} [options.manageAccounts] 是否接管分组
 * @param {string[]} [options.accountFamilies] family 白名单
 * @returns {object} config
 */
function baseConfig({ enabled = true, manageAccounts = false, accountFamilies = [] } = {}) {
    return {
        routing: {
            access: {
                zcode2api: {
                    enabled,
                    baseUrl: 'http://127.0.0.1:18798',
                    adminUrl: 'http://127.0.0.1:18799',
                    dbFile: 'D:\\fake\\zcode2api.db',
                    apiKey: '',
                    adminPasswordFile: 'D:\\fake\\admin-password.txt',
                    manageAccounts,
                    accountFamilies,
                    syncIntervalSec: 30
                }
            }
        }
    };
}

/**
 * 用假服务造管理端客户端。
 *
 * @param {object} server 假服务
 * @param {string[]} [logs] 日志收集
 * @returns {object} admin 客户端
 */
function createAdminForServer(server, logs = []) {
    return createZcode2apiAdmin({
        settings: {
            adminUrl: 'http://127.0.0.1:18799',
            adminPasswordFile: 'D:\\fake\\admin-password.txt'
        },
        fetchImpl: server.fetchImpl,
        readFileImpl: () => 'test-password',
        logLine: (scope, message) => logs.push(`[${scope}] ${message}`)
    });
}

/**
 * 用假服务造单号组执行器。
 *
 * @param {object} server 假服务
 * @param {string[]} [logs] 日志收集
 * @returns {object} 执行器
 */
function createGroupsForServer(server, logs = []) {
    return createZcode2apiGroups({
        admin: createAdminForServer(server, logs),
        logLine: (scope, message) => logs.push(`[${scope}] ${message}`)
    });
}

/**
 * 样例句柄：两个 active 账号，第一个有两个模型桶，第二个只有 glm-5.4。
 *
 * @returns {object[]} 账号
 */
function sampleAccounts() {
    return [
        {
            id: 'acc_aaaaaaaa11112222',
            label: '账号A',
            family: 'bigmodel',
            status: 'active',
            group_id: null,
            capabilities: JSON.stringify(['glm-5.4', 'glm-5.3-flash']),
            last_balance: JSON.stringify({
                code: 0,
                data: {
                    balances: [
                        {
                            capabilities: ['model:glm-5.4'],
                            show_name: 'GLM-5.4',
                            remaining_units: 3000000,
                            used_units: 0,
                            total_units: 3000000,
                            expires_at: 1796745599
                        },
                        {
                            capabilities: ['model:glm-5.3-flash'],
                            show_name: 'GLM-5.3-Flash',
                            remaining_units: 0,
                            used_units: 100,
                            total_units: 100,
                            expires_at: 1796745600
                        }
                    ]
                }
            }),
            last_ok_at: 1765000000000,
            card_expires_at: null,
            cooldown_until: null,
            fail_streak: 0,
            last_error: ''
        },
        {
            id: 'acc_bbbbbbbb33334444',
            label: '账号B',
            family: 'bigmodel',
            status: 'active',
            group_id: null,
            capabilities: JSON.stringify(['glm-5.4']),
            last_balance: JSON.stringify({
                code: 0,
                data: {
                    balances: [
                        {
                            capabilities: ['model:glm-5.4'],
                            show_name: 'GLM-5.4',
                            remaining_units: 500,
                            used_units: 0,
                            total_units: 500,
                            expires_at: 1796745599
                        }
                    ]
                }
            }),
            last_ok_at: 1765000001000,
            card_expires_at: null,
            cooldown_until: null,
            fail_streak: 0,
            last_error: ''
        }
    ];
}

test('快照映射：渠道 / 账号能力 / 额度桶 / 余额合计 / 模型与池组', () => {
    const adapter = createZcode2apiAdapter({
        config: baseConfig(),
        dbReader: { accounts: () => sampleAccounts() },
        logLine: () => {},
        readFileImpl: () => 'test-password'
    });
    const snapshot = adapter.snapshot();
    assert.equal(snapshot.channels.length, 1);
    assert.deepEqual(snapshot.channels[0], { id: 'zcode', label: 'ZCode', familyKey: 'zcode' });
    assert.equal(snapshot.health.ok, true);
    assert.equal(snapshot.accounts.length, 2);

    const account = snapshot.accounts.find(item => item.id === 'acc_aaaaaaaa11112222');
    assert.deepEqual(account.capabilities, ['glm-5.4', 'glm-5.3-flash']);
    assert.equal(account.quotas.length, 2);
    assert.equal(account.quotas.find(item => item.model === 'glm-5.4').remaining, 3000000);
    assert.equal(account.quotas.find(item => item.model === 'glm-5.3-flash').remaining, 0);
    assert.equal(account.balance.remaining, 3000000);
    assert.equal(account.balance.unit, 'token');
    assert.equal(account.balance.source, 'account.last_balance');
    assert.equal(account.balance.at, 1765000000000);
    assert.equal(account.routable, true);
    assert.equal(account.enabled, true);
    assert.equal(account.status, 'active');
    assert.equal(account.meta.family, 'bigmodel');

    const model = snapshot.models.find(item => item.id === 'glm-5.4');
    assert.equal(model.capabilities.maxInputTokens, 1000000);
    assert.equal(model.capabilities.maxOutputTokens, 128000);
    assert.equal(model.capabilities.supportsToolCall, true);
    assert.equal(model.capabilities.supportsReasoning, true);
    assert.equal(model.capabilities.supportsImages, false);
    assert.equal(model.enabled, true);
    assert.equal(model.pricing, null);

    assert.equal(snapshot.pools.length, 1);
    assert.equal(snapshot.pools[0].id, 'zcode');
    const glm54 = snapshot.pools[0].members.find(item => item.model === 'glm-5.4');
    assert.deepEqual(glm54.accounts.sort(), ['acc_aaaaaaaa11112222', 'acc_bbbbbbbb33334444']);
    // GLM-5.4 是 1M / 128K：满足 t1~t4，不满足 t5（200K 输出）
    assert.equal(glm54.maxTier, 4);
    assert.ok(glm54.maxTier > 0);
    const flash = snapshot.pools[0].members.find(item => item.model === 'glm-5.3-flash');
    assert.deepEqual(flash.accounts, []);
    assert.equal(flash.maxTier, 4);
});

test('额度桶解析：兼容已解析 quotas 与 show_name 匹配能力 id', () => {
    const dbReader = {
        accounts: () => [
            {
                id: 'acc_cccccccc55556666',
                label: '账号C',
                family: 'bigmodel',
                status: 'active',
                group_id: null,
                capabilities: ['glm-5.4'],
                quotas: [
                    {
                        model: 'GLM-5.4',
                        remaining: 123,
                        used: 1,
                        total: 124,
                        expiresAt: 1796745599000,
                        capabilities: ['model:glm-5.4']
                    }
                ],
                lastOkAt: null,
                cardExpiresAt: null,
                cooldownUntil: null,
                failStreak: 0,
                lastError: ''
            }
        ]
    };
    const adapter = createZcode2apiAdapter({
        config: baseConfig(),
        dbReader,
        logLine: () => {},
        readFileImpl: () => 'test-password'
    });
    const snapshot = adapter.snapshot();
    const account = snapshot.accounts[0];
    assert.equal(account.quotas.length, 1);
    assert.equal(account.quotas[0].model, 'glm-5.4');
    assert.equal(account.quotas[0].remaining, 123);
    assert.equal(account.quotas[0].expiresAt, 1796745599000);
    assert.equal(account.balance.remaining, 123);
    assert.equal(account.balance.at, 0);
});

test('状态映射与可路由：disabled / expired / relogin / unknown / 无桶 active / 零额度 active', () => {
    const makeAccount = (id, status, quotas) => ({
        id,
        label: id,
        family: 'bigmodel',
        status,
        group_id: null,
        capabilities: ['glm-5.4'],
        quotas,
        lastOkAt: null,
        cardExpiresAt: null,
        cooldownUntil: null,
        failStreak: 0,
        lastError: ''
    });
    const dbReader = {
        accounts: () => [
            makeAccount('acc_0000000000000001', 'disabled', [{ model: 'glm-5.4', remaining: 10, used: 0, total: 10, expiresAt: null }]),
            makeAccount('acc_0000000000000002', 'expired', [{ model: 'glm-5.4', remaining: 10, used: 0, total: 10, expiresAt: null }]),
            makeAccount('acc_0000000000000003', 'relogin', [{ model: 'glm-5.4', remaining: 10, used: 0, total: 10, expiresAt: null }]),
            makeAccount('acc_0000000000000004', 'weird-status', [{ model: 'glm-5.4', remaining: 10, used: 0, total: 10, expiresAt: null }]),
            makeAccount('acc_0000000000000005', 'active', []),
            makeAccount('acc_0000000000000006', 'active', [{ model: 'glm-5.4', remaining: 0, used: 10, total: 10, expiresAt: null }])
        ]
    };
    const adapter = createZcode2apiAdapter({
        config: baseConfig(),
        dbReader,
        logLine: () => {},
        readFileImpl: () => 'test-password'
    });
    const rows = adapter.snapshot().accounts;
    assert.equal(rows[0].status, 'disabled');
    assert.equal(rows[0].enabled, false);
    assert.equal(rows[0].routable, false);
    assert.equal(rows[1].status, 'expired');
    assert.equal(rows[1].routable, false);
    assert.equal(rows[2].status, 'relogin');
    assert.equal(rows[2].needsRelogin, true);
    assert.equal(rows[2].routable, false);
    assert.equal(rows[3].status, 'unknown');
    assert.equal(rows[4].status, 'active');
    assert.equal(rows[4].balance.remaining, null);
    assert.equal(rows[4].routable, true);
    assert.equal(rows[5].routable, false);
});

test('maxTier：按 config.routing.tiers 逐档比较，缺省用 USAGE_TIERS', () => {
    const account = {
        id: 'acc_aaaaaaaa11112222',
        label: 'A',
        family: 'bigmodel',
        status: 'active',
        capabilities: ['glm-5.4'],
        quotas: [{ model: 'glm-5.4', remaining: 100, used: 0, total: 100, expiresAt: null }],
        lastOkAt: null,
        cardExpiresAt: null,
        cooldownUntil: null,
        failStreak: 0,
        lastError: ''
    };
    const defaultConfig = baseConfig();
    const defaultAdapter = createZcode2apiAdapter({
        config: defaultConfig,
        dbReader: { accounts: () => [account] },
        logLine: () => {},
        readFileImpl: () => 'test-password'
    });
    const defaultTier = defaultAdapter.snapshot().pools[0].members[0].maxTier;
    assert.equal(defaultTier, 4);
    assert.ok(defaultTier > 0);

    const customConfig = baseConfig();
    customConfig.routing.tiers = [
        { id: 't1', context: 500000, output: 64000 },
        { id: 't2', context: 1000000, output: 128000 },
        { id: 't3', context: 1000000, output: 200000 }
    ];
    const customAdapter = createZcode2apiAdapter({
        config: customConfig,
        dbReader: { accounts: () => [account] },
        logLine: () => {},
        readFileImpl: () => 'test-password'
    });
    assert.equal(customAdapter.snapshot().pools[0].members[0].maxTier, 2);
});

test('quota 缺失：snapshot 标 routable=true，但该号不进池（余额未知不派单）', () => {
    const adapter = createZcode2apiAdapter({
        config: baseConfig(),
        dbReader: {
            accounts: () => [
                {
                    id: 'acc_aaaaaaaa11112222',
                    label: 'A',
                    family: 'bigmodel',
                    status: 'active',
                    capabilities: ['glm-5.4'],
                    quotas: [],
                    lastOkAt: null,
                    cardExpiresAt: null,
                    cooldownUntil: null,
                    failStreak: 0,
                    lastError: ''
                }
            ]
        },
        logLine: () => {},
        readFileImpl: () => 'test-password'
    });
    const snapshot = adapter.snapshot();
    assert.equal(snapshot.accounts[0].routable, true);
    assert.equal(snapshot.accounts[0].balance.remaining, null);
    const member = snapshot.pools[0].members.find(item => item.model === 'glm-5.4');
    assert.deepEqual(member.accounts, []);
    assert.ok(member.maxTier > 0);
});

test('额度未知（remaining_units 缺字段 → null）：不折成 0 判死，按未知放行进池', () => {
    // zcode2apiDb 读 last_balance 时，缺 remaining_units 会保留 null（未知）。
    // 适配器原来 numberOrNull 把 null 折成 0：账号被判「额度用尽」从池里剔掉、余额显示 0。
    const adapter = createZcode2apiAdapter({
        config: baseConfig(),
        dbReader: {
            accounts: () => [
                {
                    id: 'acc_aaaaaaaa11112222',
                    label: 'A',
                    family: 'bigmodel',
                    status: 'active',
                    capabilities: ['glm-5.4'],
                    quotas: [{ model: 'glm-5.4', remaining: null, used: null, total: null, expiresAt: null }],
                    lastOkAt: null,
                    cardExpiresAt: null,
                    cooldownUntil: null,
                    failStreak: 0,
                    lastError: ''
                }
            ]
        },
        logLine: () => {},
        readFileImpl: () => 'test-password'
    });
    const snapshot = adapter.snapshot();
    const account = snapshot.accounts[0];
    assert.equal(account.balance.remaining, null, '余额未知保持 null，不拿 0 冒充');
    assert.equal(account.quotas[0].remaining, null);
    assert.equal(account.routable, true, '未知额度不能判成「额度用尽」');
    const member = snapshot.pools[0].members.find(item => item.model === 'glm-5.4');
    assert.deepEqual(member.accounts, ['acc_aaaaaaaa11112222'], '未知额度按未知放行进池');
});

test('接入开关：enabled() 实时读配置，能力位符合契约', () => {
    const config = baseConfig({ enabled: false });
    const adapter = createZcode2apiAdapter({
        config,
        dbReader: { accounts: () => [] },
        logLine: () => {},
        readFileImpl: () => 'test-password'
    });
    assert.equal(adapter.enabled(), false);
    config.routing.access.zcode2api.enabled = true;
    assert.equal(adapter.enabled(), true);
    assert.deepEqual(adapter.capabilities, {
        singleAccount: true,
        catalog: true,
        balance: true,
        checkin: false,
        groups: true,
        usage: true
    });
    assert.equal(adapter.id, 'zcode2api');
    assert.equal(adapter.kind, 'zcode2api');
    assert.equal(adapter.label, 'zcode2api');
});

test('单号组规划：key 的 enabled 是 SQLite 整数（1/0）也要认停用', () => {
    // zcode2api 管理端把 enabled 存成 0/1（实测 2026-12-08），不是 JSON 布尔。
    // 原来只判 `=== false`，被禁用的 key 会被当可用复用，单号隔离静默失效。
    const accountId = 'acc_1111111122223333';
    const name = groupNameOf(accountId);
    const planWith = enabled => planIsolation({
        accounts: [{ id: accountId, family: 'bigmodel', group_id: 'g_existing' }],
        groups: [{ id: 'g_existing', name, family_filter: 'bigmodel', enabled: 1 }],
        keys: [{ id: 'key_existing', name, group_order: ['g_existing'], enabled }]
    });
    assert.equal(planWith(0).accounts[0].blocked, true, 'enabled=0 必须判停用');
    assert.equal(planWith('0').accounts[0].blocked, true, 'enabled="0" 也判停用');
    assert.equal(planWith(1).accounts[0].blocked, false, 'enabled=1 是启用');
    assert.equal(planWith(true).accounts[0].blocked, false, '布尔 true 照旧启用');
});

test('单号组规划：账号 id 后缀、建组 / 建 key / 移号清单', () => {
    const accountA = 'acc_1111111122223333';
    const accountB = 'acc_4444444455556666';
    assert.equal(suffixOf(accountA), '22223333');
    assert.equal(suffixOf(accountB), '55556666');
    assert.equal(groupNameOf(accountA), 'a2a-acct-22223333');

    const plan = planIsolation({
        accounts: [
            { id: accountA, label: 'A', family: 'bigmodel', group_id: null },
            { id: accountB, label: 'B', family: 'bigmodel', group_id: null }
        ],
        groups: [],
        keys: []
    });
    assert.equal(plan.accounts.length, 2);
    assert.equal(plan.createGroups.length, 2);
    assert.equal(plan.createKeys.length, 2);
    assert.equal(plan.moves.length, 2);
    assert.equal(plan.issues.length, 0);
    assert.deepEqual(
        plan.createGroups.map(item => item.name).sort(),
        ['a2a-acct-22223333', 'a2a-acct-55556666']
    );
    assert.equal(plan.createGroups[0].familyFilter, 'bigmodel');
    assert.deepEqual(plan.createKeys.map(item => item.name).sort(), ['a2a-acct-22223333', 'a2a-acct-55556666']);
});

test('单号组规划：同名组 / key 复用且账号已在组内时不产生任何写操作', () => {
    const accountId = 'acc_1111111122223333';
    const name = groupNameOf(accountId);
    const plan = planIsolation({
        accounts: [{ id: accountId, label: 'A', family: 'bigmodel', group_id: 'g_existing' }],
        groups: [{ id: 'g_existing', name, family_filter: 'bigmodel' }],
        keys: [{ id: 'key_existing', name, group_order: JSON.stringify(['g_existing']) }]
    });
    assert.equal(plan.accounts.length, 1);
    assert.equal(plan.accounts[0].groupId, 'g_existing');
    assert.equal(plan.accounts[0].keyId, 'key_existing');
    assert.equal(plan.accounts[0].moveAccount, false);
    assert.equal(plan.createGroups.length, 0);
    assert.equal(plan.createKeys.length, 0);
    assert.equal(plan.moves.length, 0);
    assert.equal(plan.issues.length, 0);
});

test('单号组规划：已有 key 的 group_order 不指向目标组 → 标 blocked，不静默复用', () => {
    const accountId = 'acc_1111111122223333';
    const name = groupNameOf(accountId);
    const plan = planIsolation({
        accounts: [{ id: accountId, label: 'A', family: 'bigmodel', group_id: 'g_existing' }],
        groups: [{ id: 'g_existing', name, family_filter: 'bigmodel' }],
        keys: [{ id: 'key_existing', name, group_order: JSON.stringify(['g_other']) }]
    });
    assert.equal(plan.accounts.length, 1);
    assert.equal(plan.accounts[0].blocked, true);
    assert.ok(plan.issues.some(text => text.includes('group_order')));
});

test('单号组规划：key 的 group_order 含多个组 / key 已禁用都标 blocked', () => {
    const accountId = 'acc_1111111122223333';
    const name = groupNameOf(accountId);
    const extraGroup = planIsolation({
        accounts: [{ id: accountId, label: 'A', family: 'bigmodel', group_id: 'g_existing' }],
        groups: [{ id: 'g_existing', name, family_filter: 'bigmodel' }],
        keys: [{ id: 'key_existing', name, group_order: JSON.stringify(['g_existing', 'g_other']), enabled: true }]
    });
    assert.equal(extraGroup.accounts[0].blocked, true);
    const disabledKey = planIsolation({
        accounts: [{ id: accountId, label: 'A', family: 'bigmodel', group_id: 'g_existing' }],
        groups: [{ id: 'g_existing', name, family_filter: 'bigmodel' }],
        keys: [{ id: 'key_existing', name, group_order: JSON.stringify(['g_existing']), enabled: false }]
    });
    assert.equal(disabledKey.accounts[0].blocked, true);
});

test('单号组规划：同名组里已有别的号 → 标 blocked，不把两号塞进一个单号组', () => {
    const accountId = 'acc_1111111122223333';
    const name = groupNameOf(accountId);
    const plan = planIsolation({
        accounts: [
            { id: accountId, label: 'A', family: 'bigmodel', group_id: 'g_existing' },
            { id: 'acc_9999999988887777', label: 'B', family: 'bigmodel', group_id: 'g_existing' }
        ],
        groups: [{ id: 'g_existing', name, family_filter: 'bigmodel' }],
        keys: []
    });
    assert.equal(plan.accounts[0].blocked, true);
    assert.ok(plan.issues.some(text => text.includes('还有其它账号')));
});

test('单号组执行：blocked 的条目不建组 / 不移号 / 不取 secret', async () => {
    const accountId = 'acc_1111111122223333';
    const name = groupNameOf(accountId);
    const server = createFakeServer({
        accounts: [{ id: accountId, label: 'A', family: 'bigmodel', status: 'active', group_id: 'g_existing' }],
        groups: [{ id: 'g_existing', name, family_filter: 'bigmodel' }],
        keys: [{ id: 'key_existing', name, group_order: JSON.stringify(['g_other']) }]
    });
    const groups = createGroupsForServer(server);
    const result = await groups.ensureIsolation();
    assert.equal(server.state.calls.createGroup, 0);
    assert.equal(server.state.calls.createKey, 0);
    assert.equal(server.state.calls.updateAccountGroup, 0);
    assert.equal(server.state.calls.getSecret, 0);
    assert.equal(groups.secretOf(accountId), '');
    assert.ok(result.executed.failures.some(item => item.action === 'keyMismatch'));
});

test('单号组执行：key 被禁用时失败清单写「已禁用」，不一律写成 group_order', async () => {
    // 原来执行阶段把所有 blocked 的原因都写成「group_order 与目标分组不一致」，
    // 实际可能是 key 被禁用 / 组里还有别的号 —— 排查的人会被带偏。
    const accountId = 'acc_1111111122223333';
    const name = groupNameOf(accountId);
    const server = createFakeServer({
        accounts: [{ id: accountId, label: 'A', family: 'bigmodel', status: 'active', group_id: 'g_existing' }],
        groups: [{ id: 'g_existing', name, family_filter: 'bigmodel' }],
        keys: [{ id: 'key_existing', name, group_order: JSON.stringify(['g_existing']), enabled: 0 }]
    });
    const groups = createGroupsForServer(server);
    const result = await groups.ensureIsolation();
    const failure = result.executed.failures.find(item => item.action === 'keyMismatch');
    assert.ok(failure);
    assert.match(failure.message, /已禁用/);
    assert.equal(failure.message.includes('group_order'), false);
    assert.equal(server.state.calls.getSecret, 0, '被拦下不能去取 secret');
    assert.equal(groups.secretOf(accountId), '');
});

test('单号组执行：key 中途被禁用时丢掉上一轮缓存的明文（不能继续拿它打）', async () => {
    // key 在控制台被禁用 / 组里混进别的号之后，旧明文留在内存里 isTargetReady 仍为 true，
    // 调度器会一直选这个号，直到每单都被上游 401。本轮判定 blocked 就必须把明文清掉。
    const accountId = 'acc_1111111122223333';
    const name = groupNameOf(accountId);
    let keyEnabled = 1;
    const groups = createZcode2apiGroups({
        admin: adminStub({
            listGroups: async () => [{ id: 'g_1', name, family_filter: 'bigmodel' }],
            listKeys: async () => [{ id: 'key_1', name, group_order: JSON.stringify(['g_1']), enabled: keyEnabled }]
        })
    });
    const accounts = [{ id: accountId, family: 'bigmodel', group_id: 'g_1' }];
    await groups.ensureIsolation({ accounts });
    assert.equal(groups.secretOf(accountId), 'sec_backfilled');
    // 控制台把 key 禁用
    keyEnabled = 0;
    const second = await groups.ensureIsolation({ accounts });
    assert.ok(second.executed.failures.some(item => item.action === 'keyMismatch'));
    assert.equal(groups.secretOf(accountId), '', '被禁用后不能继续用旧明文');
    assert.equal(groups.isUnrecoverable(accountId), false);
});

/**
 * 造一个最小管理端桩：只返回 plan 需要的清单，写操作按需覆盖。
 *
 * @param {object} [overrides] 覆盖任意方法
 * @returns {object} admin
 */
function adminStub(overrides = {}) {
    return {
        listAccounts: async () => [],
        listGroups: async () => [],
        listKeys: async () => [],
        createGroup: async () => ({ id: 'g_new' }),
        createKey: async () => ({ id: 'key_new', secret: 'sec_new' }),
        updateAccountGroup: async () => ({ ok: true }),
        getKeySecret: async () => ({ secret: 'sec_backfilled' }),
        ...overrides
    };
}

test('单号组执行：移号失败不缓存 key 明文（没进组不算就绪）', async () => {
    // key 的 group_order 只含单号组；账号没进组就用它发请求，网关侧候选池是空的。
    // 原顺序先缓存 secret 再移号，移号失败（409 group_conflict）后 isTargetReady 仍为 true，
    // 调度器会一直选这个号、请求一直失败。
    const accountId = 'acc_aaaaaaaa11112222';
    const groups = createZcode2apiGroups({
        admin: adminStub({
            updateAccountGroup: async () => {
                throw new Error('group_conflict');
            }
        })
    });
    const result = await groups.ensureIsolation({
        accounts: [{ id: accountId, family: 'bigmodel', group_id: null }]
    });
    assert.equal(result.executed.keys.length, 1);
    assert.ok(result.executed.failures.some(item => item.action === 'moveAccount'));
    assert.equal(groups.secretOf(accountId), '', '移号失败不能把 key 当成就绪');
});

test('单号组执行：移号成功后才缓存 key 明文；移号失败要把旧 secret 丢掉', async () => {
    const accountId = 'acc_aaaaaaaa11112222';
    const name = groupNameOf(accountId);
    let failMove = false;
    const groups = createZcode2apiGroups({
        admin: adminStub({
            listGroups: async () => [{ id: 'g_1', name, family_filter: 'bigmodel' }],
            listKeys: async () => [{ id: 'key_1', name, group_order: JSON.stringify(['g_1']), enabled: 1 }],
            updateAccountGroup: async () => {
                if (failMove) {
                    throw new Error('group_conflict');
                }
            }
        })
    });
    const accounts = [{ id: accountId, family: 'bigmodel', group_id: 'g_1' }];
    // 账号已在目标组：老 key 走 /secret 回填
    await groups.ensureIsolation({ accounts });
    assert.equal(groups.secretOf(accountId), 'sec_backfilled');
    // 账号被外部挪出单号组 → 本轮要移回去；移号失败时旧的 secret 必须失效
    failMove = true;
    const second = await groups.ensureIsolation({ accounts: [{ id: accountId, family: 'bigmodel', group_id: 'g_other' }] });
    assert.ok(second.executed.failures.some(item => item.action === 'moveAccount'));
    assert.equal(groups.secretOf(accountId), '', '移号失败要丢掉上一轮的 secret');
});

test('单号组规划：accountFamilies 白名单只处理命中 family 的账号', () => {
    const accounts = [
        { id: 'acc_1111111122223333', family: 'bigmodel', group_id: null },
        { id: 'acc_4444444455556666', family: 'other', group_id: null }
    ];
    assert.equal(filterManagedAccounts(accounts, []).length, 2);
    assert.equal(filterManagedAccounts(accounts, ['BIGMODEL']).length, 1);
    const plan = planIsolation({ accounts, groups: [], keys: [], accountFamilies: ['bigmodel'] });
    assert.equal(plan.accounts.length, 1);
    assert.equal(plan.accounts[0].accountId, 'acc_1111111122223333');
});

test('单号组规划：后缀撞车时跳过并给出 issue', () => {
    const plan = planIsolation({
        accounts: [
            { id: 'acc_zzz_12345678', family: 'bigmodel', group_id: null },
            { id: 'foo-12345678', family: 'bigmodel', group_id: null }
        ],
        groups: [],
        keys: []
    });
    assert.equal(plan.accounts.length, 1);
    assert.equal(plan.issues.length, 1);
    assert.match(plan.issues[0], /单号组名/);
});

test('ensureIsolation 幂等：第一次建组 / 建 key / 移号，第二次零写操作', async () => {
    const server = createFakeServer({
        accounts: [
            { id: 'acc_aaaaaaaa11112222', label: 'A', family: 'bigmodel', status: 'active', group_id: null },
            { id: 'acc_bbbbbbbb33334444', label: 'B', family: 'bigmodel', status: 'active', group_id: null }
        ]
    });
    const groups = createGroupsForServer(server);
    const first = await groups.ensureIsolation();
    assert.equal(first.executed.groups.length, 2);
    assert.equal(first.executed.keys.length, 2);
    assert.equal(first.executed.moves.length, 2);
    assert.equal(first.executed.failures.length, 0);
    assert.equal(server.state.calls.createGroup, 2);
    assert.equal(server.state.calls.createKey, 2);
    assert.notEqual(groups.secretOf('acc_aaaaaaaa11112222'), '');

    const second = await groups.ensureIsolation();
    assert.equal(second.executed.groups.length, 0);
    assert.equal(second.executed.keys.length, 0);
    assert.equal(second.executed.moves.length, 0);
    assert.equal(server.state.calls.createGroup, 2);
    assert.equal(server.state.calls.createKey, 2);
    assert.equal(server.state.calls.updateAccountGroup, 2);
});

test('ensureIsolation 重启回填：复用已有 key 时用 /secret 把明文拉回内存', async () => {
    const accountId = 'acc_aaaaaaaa11112222';
    const name = groupNameOf(accountId);
    const server = createFakeServer({
        accounts: [{ id: accountId, label: 'A', family: 'bigmodel', status: 'active', group_id: 'g_existing' }],
        groups: [{ id: 'g_existing', name, family_filter: 'bigmodel' }],
        keys: [{ id: 'key_existing', name, group_order: '["g_existing"]', secret: 'zk2-old-secret' }]
    });
    const groups = createGroupsForServer(server);
    assert.equal(groups.secretOf(accountId), '');
    const result = await groups.ensureIsolation();
    assert.equal(result.executed.groups.length, 0);
    assert.equal(result.executed.keys.length, 0);
    assert.equal(result.executed.moves.length, 0);
    assert.equal(server.state.calls.getSecret, 1);
    assert.equal(groups.secretOf(accountId), 'zk2-old-secret');
    assert.equal(groups.isUnrecoverable(accountId), false);
});

test('ensureIsolation key_not_recoverable：标未就绪且同进程只记一次、不重复拉取', async () => {
    const accountId = 'acc_aaaaaaaa11112222';
    const name = groupNameOf(accountId);
    const server = createFakeServer({
        accounts: [{ id: accountId, label: 'A', family: 'bigmodel', status: 'active', group_id: 'g_existing' }],
        groups: [{ id: 'g_existing', name, family_filter: 'bigmodel' }],
        keys: [{ id: 'key_lost', name, group_order: '["g_existing"]', secret: null }],
        unrecoverableKeyIds: ['key_lost']
    });
    const logs = [];
    const groups = createGroupsForServer(server, logs);
    const first = await groups.ensureIsolation();
    assert.equal(first.executed.failures.length, 1);
    assert.equal(groups.secretOf(accountId), '');
    assert.equal(groups.isUnrecoverable(accountId), true);
    assert.equal(server.state.calls.getSecret, 1);
    const logCount = logs.filter(line => line.includes('明文不可恢复')).length;
    assert.equal(logCount, 1);

    const second = await groups.ensureIsolation();
    assert.equal(second.executed.failures.length, 0);
    assert.equal(server.state.calls.getSecret, 1);
    assert.equal(logs.filter(line => line.includes('明文不可恢复')).length, 1);
});

test('ensureIsolation manageAccounts=false：只规划不写', async () => {
    const server = createFakeServer({
        accounts: [{ id: 'acc_aaaaaaaa11112222', label: 'A', family: 'bigmodel', status: 'active', group_id: null }]
    });
    const groups = createGroupsForServer(server);
    const result = await groups.ensureIsolation({ manageAccounts: false });
    assert.equal(result.dryRun, true);
    assert.equal(result.createGroups.length, 1);
    assert.equal(result.createKeys.length, 1);
    assert.equal(result.moves.length, 1);
    assert.equal(server.state.calls.createGroup, 0);
    assert.equal(server.state.calls.createKey, 0);
    assert.equal(server.state.calls.updateAccountGroup, 0);
});

test('resolveTarget：sync 前 key 未就绪，sync 后返回网关地址与专用 key', async () => {
    const accountId = 'acc_aaaaaaaa11112222';
    const server = createFakeServer({
        accounts: [
            { id: accountId, label: 'A', family: 'bigmodel', status: 'active', group_id: null, capabilities: '["glm-5.4"]', last_balance: null }
        ]
    });
    const adapter = createZcode2apiAdapter({
        config: baseConfig({ manageAccounts: true }),
        dbReader: { accounts: () => sampleAccounts() },
        fetchImpl: server.fetchImpl,
        logLine: () => {},
        readFileImpl: () => 'test-password'
    });
    assert.equal(adapter.isTargetReady('zcode', 'glm-5.4', accountId), false);
    const before = adapter.resolveTarget({ channelId: 'zcode', model: 'glm-5.4', accountId });
    assert.equal(before.ok, false);
    assert.equal(before.reason, '单号 key 未就绪');

    await adapter.sync('test');
    assert.equal(server.state.calls.createGroup, 1);
    assert.equal(server.state.calls.createKey, 1);
    assert.equal(adapter.isTargetReady('zcode', 'glm-5.4', accountId), true);
    const after = adapter.resolveTarget({ channelId: 'zcode', model: 'glm-5.4', accountId });
    assert.equal(after.ok, true);
    assert.equal(after.baseUrl, 'http://127.0.0.1:18798');
    assert.equal(after.apiKey, server.state.keys[0].secret);
    assert.equal(after.outboundModel, 'glm-5.4');
});

test('sync 单飞：并发触发只跑一轮（不并发建同名组 / 抢改分组）', async () => {
    // 开机同步、定时同步、保存接入后的补同步三处都会调 sync。并发跑两份时，
    // 第二份会拿同一份旧清单去建同名组 / key（409 duplicate_name），还会用同一个
    // expected_group_id 抢改账号分组（409 group_conflict），日志里冒出一批假失败。
    const accountId = 'acc_aaaaaaaa11112222';
    const server = createFakeServer({
        accounts: [
            { id: accountId, label: 'A', family: 'bigmodel', status: 'active', group_id: null, capabilities: '["glm-5.4"]', last_balance: null }
        ]
    });
    const adapter = createZcode2apiAdapter({
        config: baseConfig({ manageAccounts: true }),
        dbReader: { accounts: () => sampleAccounts() },
        fetchImpl: server.fetchImpl,
        logLine: () => {},
        readFileImpl: () => 'test-password'
    });
    await Promise.all([adapter.sync('boot'), adapter.sync('interval'), adapter.sync('access')]);
    assert.equal(server.state.calls.listAccounts, 1, '并发三次只查一轮账号清单');
    assert.equal(server.state.calls.createGroup, 1, '只建一个组');
    assert.equal(server.state.calls.createKey, 1, '只建一把 key');
    // 单飞不代表下次不跑：跑完再调一次，能重新进同步（这时已经幂等，零写操作）
    await adapter.sync('again');
    assert.equal(server.state.calls.listAccounts, 2, '上一轮跑完后可以再跑一轮');
});

test('模型与账号查询：isModelEnabled / isAccountRoutable / isAccountModelBlocked / entryPricing / classifyError', () => {
    const adapter = createZcode2apiAdapter({
        config: baseConfig(),
        dbReader: { accounts: () => sampleAccounts() },
        logLine: () => {},
        readFileImpl: () => 'test-password'
    });
    assert.equal(adapter.isModelEnabled('zcode', 'glm-5.4'), true);
    assert.equal(adapter.isModelEnabled('zcode', 'GLM-5.4'), true);
    assert.equal(adapter.isModelEnabled('zcode', 'unknown-model'), false);
    assert.equal(adapter.isModelEnabled('other', 'glm-5.4'), false);
    assert.equal(adapter.isAccountRoutable({ id: 'acc_aaaaaaaa11112222' }), true);
    assert.equal(adapter.isAccountRoutable({ id: 'acc_bbbbbbbb33334444', routable: false }), true);
    assert.equal(adapter.isAccountRoutable({ id: 'missing', routable: false }), false);
    assert.equal(adapter.isAccountModelBlocked('zcode', 'acc_aaaaaaaa11112222', 'glm-5.4'), false);
    assert.equal(adapter.entryPricing('zcode', 'glm-5.4'), null);
    assert.equal(adapter.classifyError({ status: 429 }), null);
    const modelError = adapter.classifyError({ status: 404, bodyText: '{"error":{"code":"unsupported_model"}}' });
    assert.equal(modelError.retryable, true);
    assert.equal(modelError.modelExcludeSec, 60);
    const keyError = adapter.classifyError({ status: 401, bodyText: 'key_denied' });
    assert.equal(keyError.retryable, true);
    assert.equal(keyError.accountCooldownSec, 600);
    assert.equal(keyError.passthrough, false);
});

test('快照容错：库读失败返回空账号并标 health，同一错误只记一次日志', () => {
    const logs = [];
    let calls = 0;
    const adapter = createZcode2apiAdapter({
        config: baseConfig(),
        dbReader: {
            accounts() {
                calls += 1;
                throw new Error('db gone');
            }
        },
        logLine: (scope, message) => logs.push(`[${scope}] ${message}`),
        readFileImpl: () => 'test-password'
    });
    const first = adapter.snapshot();
    assert.equal(first.health.ok, false);
    assert.equal(first.health.detail, 'db gone');
    assert.deepEqual(first.accounts, []);
    assert.equal(first.channels.length, 1);
    assert.equal(logs.filter(line => line.includes('账号快照读取失败')).length, 1);
    const second = adapter.snapshot(true);
    assert.equal(second.health.ok, false);
    assert.equal(calls, 2);
    assert.equal(logs.filter(line => line.includes('账号快照读取失败')).length, 1);
});

test('快照容错：先成功后读库失败，沿用上一份账号 / 模型 / 池组（不清空选路）', () => {
    // hub 的合并口径是「适配器 snapshot 抛错才保留上一份」。适配器自己吞掉读库错误、
    // 回空账号时，hub 会当成本轮成功覆盖上一份 → 一次 SQLite 短暂读失败就让整家接入
    // 从选路里消失一轮。这里验证适配器自己兜住：只把 health 标失败，拓扑原样带回。
    let fail = false;
    const rows = [{
        id: 'acc_aaaaaaaa11112222',
        label: 'A',
        family: 'bigmodel',
        status: 'active',
        capabilities: ['glm-5.4'],
        quotas: [{ model: 'glm-5.4', remaining: 100, used: 0, total: 100, expiresAt: null }],
        lastOkAt: null,
        cardExpiresAt: null,
        cooldownUntil: null,
        failStreak: 0,
        lastError: ''
    }];
    let calls = 0;
    const adapter = createZcode2apiAdapter({
        config: baseConfig(),
        dbReader: {
            accounts() {
                calls += 1;
                if (fail) {
                    throw new Error('database is locked');
                }
                return rows;
            }
        },
        logLine: () => {},
        readFileImpl: () => 'test-password'
    });
    const good = adapter.snapshot();
    assert.equal(good.accounts.length, 1);
    assert.equal(good.health.ok, true);
    fail = true;
    const degraded = adapter.snapshot(true);
    assert.equal(calls, 2);
    assert.equal(degraded.health.ok, false);
    assert.equal(degraded.health.detail, 'database is locked');
    assert.equal(degraded.accounts.length, 1, '账号要沿用上一份，不能清空');
    assert.equal(degraded.pools[0].members[0].accounts.length, 1, '池成员也要沿用');
    // 恢复后照旧读库
    fail = false;
    const recovered = adapter.snapshot(true);
    assert.equal(recovered.health.ok, true);
    assert.equal(recovered.accounts.length, 1);
});

test('管理接口错误脱敏：错误信息不带密码或 secret 正文', async () => {
    const fetchImpl = async () => jsonResponse(500, {
        error: 'boom',
        secret: 'super-secret-value',
        password: 'p@ssw0rd'
    });
    const admin = createZcode2apiAdmin({
        settings: { adminUrl: 'http://127.0.0.1:18799', adminPasswordFile: 'D:\\fake\\admin-password.txt' },
        fetchImpl,
        readFileImpl: () => 'p@ssw0rd'
    });
    await assert.rejects(
        () => admin.login(),
        (error) => {
            assert.equal(error.message.includes('p@ssw0rd'), false);
            assert.equal(error.message.includes('super-secret-value'), false);
            assert.match(error.message, /HTTP 500/);
            return true;
        }
    );
});

test('管理密码文件读失败：错误文案不带本机路径（路径只进日志）', async () => {
    // 这条 Error 会被上层带进 HTTP 响应 / 页面；密码文件路径暴露本机目录布局。
    // 与 publicAccessOf 只回「配没配」同口径：对外只说读失败，路径写日志。
    const logs = [];
    const admin = createZcode2apiAdmin({
        settings: { adminUrl: 'http://127.0.0.1:18799', adminPasswordFile: 'D:\\secret\\admin-password.txt' },
        fetchImpl: async () => jsonResponse(200, { token: 't' }),
        readFileImpl: () => {
            throw new Error('ENOENT: open D:\\secret\\admin-password.txt');
        },
        logLine: (scope, message) => logs.push(`${scope}:${message}`)
    });
    await assert.rejects(
        () => admin.login(),
        (error) => {
            assert.equal(error.message.includes('admin-password'), false, '错误文案不能带路径');
            assert.equal(error.message.includes('D:\\secret'), false);
            assert.match(error.message, /管理密码文件读取失败/);
            return true;
        }
    );
    assert.ok(logs.some(line => line.includes('admin-password')), '路径要进日志，排查用');
});
