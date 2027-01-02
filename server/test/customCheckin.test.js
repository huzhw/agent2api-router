import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    beijingParts,
    isValidHm,
    hmMinutes,
    normalizeCustomCheckinConfigPatch,
    parseVersionTag,
    compareVersions,
    isNewerVersion,
    pickLatestRelease,
    claimRowStatus,
    shouldSkipInEvening,
    jwtUserId,
    hubSlotIdForPolicy,
    BLOCKED_SLOT_ID,
    createCustomCheckin,
    DEFAULT_CUSTOM_CHECKIN_CONFIG
} from '../src/customCheckin/index.js';
import { resolveAccountProxyPolicy, parseProxyPoolItems, canBridgeSocks5 } from '../src/customCheckin/proxyPolicy.js';

/**
 * 自定义签到（小浣熊每日积分）单元测试：只测纯函数与内存替身调度，
 * 绝不访问真实网关、真实 hub 或外网。
 */

const GITHUB_URL = 'https://api.github.com/repos/thntime/workbuddy2api-hub/releases?per_page=10';

/** 造一个最小 HTTP 响应替身（hubCall 用 text()，GitHub 用 json()）。 */
function fakeResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async text() {
            return JSON.stringify(body);
        },
        async json() {
            return body;
        }
    };
}

/** 等条件成立（最多等 ms 毫秒）；测试里用来等后台批次收尾。 */
async function waitUntil(fn, ms = 1000) {
    const endAt = Date.now() + ms;
    while (Date.now() < endAt) {
        if (fn()) {
            return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return false;
}

/** 造一套 hub 假接口：账号表可调，领取固定回 skip_claimed（今天已领）。 */
function makeFakeFetch(calls, options = {}) {
    let hubAccounts = [
        {
            uid: '1001',
            nickname: '小浣熊甲',
            note: '网关甲',
            proxy_slot: '',
            credits: { remain: 88 },
            checkin: { status: 'already', message: '今日每日积分已到账', checked_at: '2027-01-02 10:00:00' },
            disabled: false,
            needs_relogin: false
        }
    ];
    if (options.hubAccounts) {
        hubAccounts = options.hubAccounts;
    }
    let hubExportAccounts = [
        {
            uid: '1001',
            nickname: '小浣熊甲',
            note: '网关甲',
            access_token: 'tok-secret-1001',
            proxy_slot: ''
        }
    ];
    if (options.hubExportAccounts) {
        hubExportAccounts = options.hubExportAccounts;
    }
    let proxySlots = [];
    if (options.proxySlots) {
        proxySlots = options.proxySlots;
    }
    let releases = [
        { tag_name: 'v2.9.7.0', draft: false, prerelease: false, published_at: '2027-01-01T02:34:37Z', html_url: 'https://github.com/thntime/workbuddy2api-hub/releases/tag/v2.9.7.0' },
        { tag_name: 'v2.9.10.0', draft: false, prerelease: true, published_at: '2027-01-02T00:00:00Z', html_url: 'u' }
    ];
    if (options.releases) {
        releases = options.releases;
    }
    return async (url, opts = {}) => {
        let method = 'GET';
        if (opts.method) {
            method = opts.method;
        }
        let body = null;
        if (opts.body) {
            body = JSON.parse(opts.body);
        }
        calls.push({ url, method, body });
        if (url === GITHUB_URL) {
            return fakeResponse(releases);
        }
        if (url.endsWith('/proxy/slots') && method === 'GET') {
            return fakeResponse({ slots: proxySlots });
        }
        if (url.endsWith('/proxy/slots/save') && method === 'POST') {
            proxySlots = body.slots;
            return fakeResponse({ slots: proxySlots });
        }
        if (url.endsWith('/raccoon/accounts/export') && method === 'GET') {
            return fakeResponse({ accounts: hubExportAccounts });
        }
        if (url.endsWith('/raccoon/accounts') && method === 'GET') {
            return fakeResponse({ accounts: hubAccounts });
        }
        if (url.endsWith('/raccoon/accounts/proxy') && method === 'POST') {
            for (const a of hubAccounts) {
                if (String(a.uid) === String(body.uid)) {
                    a.proxy_slot = body.slot_id;
                }
            }
            for (const a of hubExportAccounts) {
                if (String(a.uid) === String(body.uid)) {
                    a.proxy_slot = body.slot_id;
                }
            }
            return fakeResponse({ ok: true, uid: body.uid, proxy_slot: body.slot_id });
        }
        if (url.endsWith('/raccoon/accounts/import') && method === 'POST') {
            return fakeResponse({ imported: body.accounts.length, failed: 0, message: '已导入 ' + body.accounts.length + ' 个小浣熊账号' });
        }
        if (url.endsWith('/raccoon/accounts/daily-claim') && method === 'POST') {
            if (body && body.mode === 'status') {
                return fakeResponse({
                    ok: true,
                    uid: body.uid,
                    status: 'done',
                    result: { ok: true, stage: 'skip_claimed', credits: 88, message: '' }
                });
            }
            return fakeResponse({ ok: true, jobs: [{ ok: true, status: 'started', uid: body.uid }] });
        }
        if (url.endsWith('/updates') && method === 'GET') {
            return fakeResponse({ current_version: '2.9.8.0' });
        }
        throw new Error('unexpected url ' + url);
    };
}

/** 造一个临时状态目录 + 假网关导出。 */
function makeModule(overrides = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-checkin-'));
    const calls = [];
    let fetchImpl = makeFakeFetch(calls, overrides.fetchOptions);
    if (overrides.fetchImpl) {
        fetchImpl = overrides.fetchImpl;
    }
    const gatewayClient = {
        async exportAccounts() {
            if (overrides.exportAccounts) {
                return overrides.exportAccounts();
            }
            return [
                { id: 'gw-1', provider: 'raccoon-plugin', accessToken: 'tok-secret-1001', uid: '1001', name: '网关甲', proxy: { source: 'direct' } },
                { provider: 'trae', accessToken: 'tok-other', uid: '9', name: '别的渠道' }
            ];
        }
    };
    const logs = [];
    const mod = createCustomCheckin({
        dataDir: dir,
        logLine: (scope, msg) => logs.push(scope + ':' + msg),
        gatewayClient,
        hubBaseUrl: 'http://127.0.0.1:8788',
        fetchImpl,
        readProxyPoolKv: () => {
            if (overrides.proxyPoolKv !== undefined) {
                return overrides.proxyPoolKv;
            }
            return JSON.stringify({ items: [] });
        },
        startBridge: async (proxyConfig) => {
            if (overrides.startBridge) {
                return overrides.startBridge(proxyConfig);
            }
            return { serverUrl: 'http://127.0.0.1:5555', close: async () => {} };
        },
        nowFn: overrides.nowFn,
        pollIntervalMs: 5,
        pollTimeoutMs: 500,
        jitterMaxMin: 0
    });
    return { mod, dir, calls, logs };
}

test('北京时间换算与时刻校验：跨日边界、HH:mm 严格 24 小时制', () => {
    const ms = Date.UTC(2026, 11, 29, 16, 5, 0); // UTC 16:05 = 北京次日 00:05
    const p = beijingParts(ms);
    assert.equal(p.date, '2026-12-30');
    assert.equal(p.hm, '00:05');
    assert.equal(p.minutes, 5);

    assert.equal(isValidHm('09:37'), true);
    assert.equal(isValidHm('23:59'), true);
    assert.equal(isValidHm('24:00'), false);
    assert.equal(isValidHm('9:37'), false);
    assert.equal(isValidHm('09:60'), false);
    assert.equal(hmMinutes('09:37'), 9 * 60 + 37);
    assert.equal(hmMinutes('bad'), -1);
});

test('配置校验：只认三类字段，非法抛带 isValidation 的错，主轮与晚场不可同刻', () => {
    const cur = { enabled: true, mainTime: '09:37', eveningTime: '20:37' };
    const next = normalizeCustomCheckinConfigPatch({ mainTime: '10:00', enabled: false }, cur);
    assert.equal(next.mainTime, '10:00');
    assert.equal(next.enabled, false);
    assert.equal(next.eveningTime, '20:37');

    assert.throws(() => normalizeCustomCheckinConfigPatch({ mainTime: '25:00' }, cur), /主轮时间格式/);
    assert.throws(() => normalizeCustomCheckinConfigPatch({ enabled: 'yes' }, cur), /布尔值/);
    assert.throws(() => normalizeCustomCheckinConfigPatch({ eveningTime: '09:37' }, cur), /不能相同/);
    assert.throws(() => normalizeCustomCheckinConfigPatch(null, cur), /配置必须是对象/);
    assert.equal(DEFAULT_CUSTOM_CHECKIN_CONFIG.mainTime, '09:37');
    assert.equal(DEFAULT_CUSTOM_CHECKIN_CONFIG.eveningTime, '20:37');
});

test('版本比较：四段数字逐段比，本地 main 比最新发布新也算「不升级」', () => {
    assert.deepEqual(parseVersionTag('v2.9.8.0'), { major: 2, minor: 9, patch: 8, fourth: 0 });
    assert.deepEqual(parseVersionTag('2.9.8'), { major: 2, minor: 9, patch: 8, fourth: 0 });
    assert.equal(parseVersionTag('latest'), null);
    assert.equal(compareVersions(parseVersionTag('2.9.10.0'), parseVersionTag('2.9.7.0')) > 0, true);
    assert.equal(compareVersions(parseVersionTag('2.9.8.0'), parseVersionTag('v2.9.8.0')), 0);
    assert.equal(isNewerVersion('2.9.8.0', 'v2.9.10.0'), true);
    assert.equal(isNewerVersion('2.9.8.0', 'v2.9.8.0'), false);
    assert.equal(isNewerVersion('2.9.8.0', 'v2.9.7.0'), false);
    assert.equal(isNewerVersion('', 'v2.9.10.0'), false);
});

test('挑最新发布：跳过 draft / prerelease / 坏 tag，取版本号最大的一条', () => {
    const picked = pickLatestRelease([
        { tag_name: 'v2.9.7.0', draft: false, prerelease: false, published_at: 'a', html_url: 'u1' },
        { tag_name: 'v2.9.10.0', draft: false, prerelease: true, published_at: 'b', html_url: 'u2' },
        { tag_name: 'v2.10.0', draft: true, prerelease: false, published_at: 'c', html_url: 'u3' },
        { tag_name: 'not-a-version', draft: false, prerelease: false, published_at: 'd', html_url: 'u4' },
        { tag_name: 'v2.9.9.1', draft: false, prerelease: false, published_at: 'e', html_url: 'u5' }
    ]);
    assert.equal(picked.tag, 'v2.9.9.1');
    assert.equal(picked.url, 'u5');
    assert.equal(pickLatestRelease([]), null);
    assert.equal(pickLatestRelease(null), null);
});

test('JWT 用户 id 解析：与 hub 推导 uid 同口径（sub / uid），坏 token 返回空串', () => {
    const payload = Buffer.from(JSON.stringify({ sub: '8168066', exp: 1 })).toString('base64url');
    assert.equal(jwtUserId('x.' + payload + '.y'), '8168066');
    const payload2 = Buffer.from(JSON.stringify({ uid: 'u-1', sub: 'ignored' })).toString('base64url');
    assert.equal(jwtUserId('x.' + payload2 + '.y'), 'u-1');
    assert.equal(jwtUserId('not-a-jwt'), '');
    assert.equal(jwtUserId('x.!!!.y'), '');
    assert.equal(jwtUserId(''), '');
});

test('领取结果状态映射：skip_claimable 等其余 skip 不算已领只算跳过', () => {
    assert.equal(claimRowStatus('claimed', true, 'done'), 'claimed');
    assert.equal(claimRowStatus('already_claimed', true, 'done'), 'already_claimed');
    assert.equal(claimRowStatus('skip_already', true, 'done'), 'already_claimed');
    assert.equal(claimRowStatus('skip_claimed', true, 'done'), 'already_claimed');
    assert.equal(claimRowStatus('skip_pending', true, 'done'), 'skipped');
    assert.equal(claimRowStatus('human_required', false, 'done'), 'failed');
    assert.equal(claimRowStatus('claimed', true, 'failed'), 'failed');
});

test('晚场跳过判断：只按北京今天已领成跳过，昨天的不算、今天失败要补', () => {
    const today = '2027-01-02';
    assert.equal(shouldSkipInEvening({ dayKey: today, status: 'claimed' }, today, null), true);
    assert.equal(shouldSkipInEvening({ dayKey: today, status: 'already_claimed' }, today, null), true);
    assert.equal(shouldSkipInEvening({ dayKey: today, status: 'failed' }, today, null), false);
    assert.equal(shouldSkipInEvening({ dayKey: '2027-01-01', status: 'claimed' }, today, null), false);
    assert.equal(shouldSkipInEvening(null, today, null), false);
    assert.equal(
        shouldSkipInEvening(null, today, { checkin: { status: 'already', checked_at: '2027-01-02 09:39:00' } }),
        true
    );
    assert.equal(
        shouldSkipInEvening(null, today, { checkin: { status: 'claimable', checked_at: '2027-01-02 09:39:00' } }),
        false
    );
    assert.equal(
        shouldSkipInEvening(null, today, { checkin: { status: 'already', checked_at: '2027-01-01 09:39:00' } }),
        false
    );
});

test('刷新账号 + 版本检查：登录态未变不重复导入，版本能对比，token 不落盘不进状态', async () => {
    const { mod, dir, calls } = makeModule();
    const refreshed = await mod.refreshSnapshot();
    assert.equal(refreshed.ok, true);
    const st = mod.status();
    assert.equal(st.accounts.length, 1);
    assert.equal(st.accounts[0].nickname, '小浣熊甲');
    assert.equal(st.accounts[0].gatewayName, '网关甲');
    assert.equal(st.accounts[0].credits, 88);
    assert.equal(st.accounts[0].checkinStatus, 'already');
    assert.equal(st.accounts[0].proxyAvailable, true);
    assert.equal(st.accounts[0].proxyConsistent, true);
    assert.equal(st.accounts[0].proxyLabel, '直连（与网关一致）');

    const importCall = calls.find((c) => c.url.endsWith('/raccoon/accounts/import'));
    assert.equal(importCall, undefined);

    const vc = await mod.refreshVersionCheck();
    assert.equal(vc.currentVersion, '2.9.8.0');
    assert.equal(vc.latestVersion, 'v2.9.7.0');
    assert.equal(vc.updateAvailable, false);
    assert.equal(vc.ok, true);

    const stateText = fs.readFileSync(path.join(dir, 'custom-checkin-state.json'), 'utf8');
    assert.equal(stateText.includes('tok-secret-1001'), false);
    assert.equal(JSON.stringify(mod.status()).includes('tok-secret-1001'), false);
});

test('网关登录态变化才导入 hub：只导 access_token，按出口策略带 proxy_slot', async () => {
    const poolKv = JSON.stringify({
        items: [
            { id: 'px-1', name: '节点甲', protocol: 'socks5', host: '1.2.3.4', port: 3330, username: 'user1', password: 'pass1', enabled: true }
        ]
    });
    const { mod, calls } = makeModule({
        proxyPoolKv: poolKv,
        exportAccounts: () => [
            { id: 'gw-1', provider: 'raccoon-plugin', accessToken: 'tok-new', name: '网关甲', proxy: { source: 'pool', proxyId: 'px-1' } }
        ],
        fetchOptions: {
            hubExportAccounts: [
                { uid: '1001', nickname: '小浣熊甲', note: '网关甲', access_token: 'tok-old', proxy_slot: '' }
            ],
            hubAccounts: [
                { uid: '1001', nickname: '小浣熊甲', note: '网关甲', proxy_slot: '', credits: { remain: 1 }, checkin: null, disabled: false, needs_relogin: false }
            ]
        }
    });
    const refreshed = await mod.refreshSnapshot();
    assert.equal(refreshed.ok, true);
    const importCall = calls.find((c) => c.url.endsWith('/raccoon/accounts/import'));
    assert.ok(importCall);
    assert.equal(importCall.body.accounts.length, 1);
    assert.equal(importCall.body.accounts[0].access_token, 'tok-new');
    assert.equal(importCall.body.accounts[0].proxy_slot, 'gw-px-1');
    assert.equal(Object.prototype.hasOwnProperty.call(importCall.body.accounts[0], 'refresh_token'), false);
});

test('小浣熊出口对齐：按网关绑定在 hub 建代理槽并绑定，凭据不落盘', async () => {
    const poolKv = JSON.stringify({
        items: [
            { id: 'px-1', name: '节点甲', protocol: 'socks5', host: '1.2.3.4', port: 3330, username: 'user1', password: 'pass1', enabled: true }
        ]
    });
    const bridgeCalls = [];
    const { mod, dir, calls } = makeModule({
        proxyPoolKv: poolKv,
        exportAccounts: () => [
            { id: 'gw-1', provider: 'raccoon-plugin', accessToken: 'tok-secret-1001', name: '网关甲', proxy: { source: 'pool', proxyId: 'px-1' } }
        ],
        fetchOptions: {
            hubExportAccounts: [
                { uid: '1001', nickname: '小浣熊甲', note: '网关甲', access_token: 'tok-secret-1001', proxy_slot: '' }
            ],
            hubAccounts: [
                { uid: '1001', nickname: '小浣熊甲', note: '网关甲', proxy_slot: '', credits: { remain: 88 }, checkin: null, disabled: false, needs_relogin: false }
            ]
        },
        startBridge: async (cfg) => {
            bridgeCalls.push(cfg);
            return { serverUrl: 'http://127.0.0.1:6123', close: async () => {} };
        }
    });
    const res = await mod.refreshSnapshot();
    assert.equal(res.ok, true);
    assert.equal(bridgeCalls.length, 1);
    assert.equal(bridgeCalls[0].server, 'socks5://1.2.3.4:3330');
    assert.equal(bridgeCalls[0].username, 'user1');
    assert.equal(bridgeCalls[0].password, 'pass1');

    const saveCall = calls.find((c) => c.url.endsWith('/proxy/slots/save'));
    assert.ok(saveCall);
    const managed = saveCall.body.slots.find((s) => s.id === 'gw-px-1');
    assert.ok(managed);
    assert.equal(managed.url, 'http://127.0.0.1:6123');
    const blocked = saveCall.body.slots.find((s) => s.id === BLOCKED_SLOT_ID);
    assert.ok(blocked);
    assert.equal(blocked.url, 'http://127.0.0.1:1');

    const bindCall = calls.find((c) => c.url.endsWith('/raccoon/accounts/proxy'));
    assert.ok(bindCall);
    assert.equal(bindCall.body.uid, '1001');
    assert.equal(bindCall.body.slot_id, 'gw-px-1');

    const st = mod.status();
    assert.equal(st.accounts[0].proxyAvailable, true);
    assert.equal(st.accounts[0].proxyConsistent, true);
    assert.equal(st.accounts[0].proxyLabel.includes('节点甲'), true);
    const stateText = fs.readFileSync(path.join(dir, 'custom-checkin-state.json'), 'utf8');
    assert.equal(stateText.includes('pass1'), false);
    assert.equal(stateText.includes('http://127.0.0.1:6123'), false);
    assert.equal(stateText.includes('tok-secret-1001'), false);
});

test('小浣熊出口门禁：代理节点缺失绑阻断槽并跳过领取，绝不调 hub 领取', async () => {
    const { mod, calls } = makeModule({
        proxyPoolKv: JSON.stringify({ items: [] }),
        exportAccounts: () => [
            { id: 'gw-1', provider: 'raccoon-plugin', accessToken: 'tok-secret-1001', name: '网关甲', proxy: { source: 'pool', proxyId: 'px-missing' } }
        ],
        fetchOptions: {
            hubExportAccounts: [
                { uid: '1001', nickname: '小浣熊甲', note: '网关甲', access_token: 'tok-secret-1001', proxy_slot: '' }
            ],
            hubAccounts: [
                { uid: '1001', nickname: '小浣熊甲', note: '网关甲', proxy_slot: '', credits: { remain: 88 }, checkin: null, disabled: false, needs_relogin: false }
            ]
        }
    });
    await mod.refreshSnapshot();
    const st = mod.status();
    assert.equal(st.accounts[0].proxyAvailable, false);
    assert.equal(st.accounts[0].proxyReason.includes('不存在'), true);
    const saveCall = calls.find((c) => c.url.endsWith('/proxy/slots/save'));
    const deadSlot = saveCall.body.slots.find((s) => s.id === 'gw-px-missing');
    assert.ok(deadSlot);
    assert.equal(deadSlot.url, 'http://127.0.0.1:1');
    const bindCall = calls.find((c) => c.url.endsWith('/raccoon/accounts/proxy'));
    assert.equal(bindCall.body.slot_id, 'gw-px-missing');

    mod.runNow({});
    const done = await waitUntil(() => mod.status().running === null);
    assert.equal(done, true);
    const row = mod.status().accounts[0];
    assert.equal(row.lastResult.status, 'skipped');
    assert.equal(row.lastResult.stage, 'proxy_unavailable');
    const claimStart = calls.find((c) => c.url.endsWith('/raccoon/accounts/daily-claim'));
    assert.equal(claimStart, undefined);
});

test('网关代理策略：缺失/停用/无节点/协议不支持都判不可用且不回落直连', () => {
    const pool = parseProxyPoolItems(JSON.stringify({
        items: [
            { id: 'px-1', name: '节点甲', protocol: 'socks5', host: '1.2.3.4', port: 3330, username: 'user1', password: 'pass1', enabled: true },
            { id: 'px-off', name: '节点乙', protocol: 'socks5', host: '1.2.3.5', port: 3330, enabled: false },
            { id: 'px-ftp', name: '节点丙', protocol: 'ftp', host: '1.2.3.6', port: 21, enabled: true }
        ]
    }));
    const direct = resolveAccountProxyPolicy({ proxy: { source: 'direct' } }, pool);
    assert.equal(direct.mode, 'direct');
    assert.equal(direct.available, true);
    assert.equal(hubSlotIdForPolicy(direct), '');

    const pooled = resolveAccountProxyPolicy({ proxy: { source: 'pool', proxyId: 'px-1' } }, pool);
    assert.equal(pooled.available, true);
    assert.equal(pooled.proxyConfig.server, 'socks5://1.2.3.4:3330');
    assert.equal(pooled.proxyConfig.username, 'user1');
    assert.equal(pooled.proxyConfig.password, 'pass1');
    assert.equal(pooled.label.includes('pass1'), false);
    assert.equal(pooled.label.includes('user1'), false);
    assert.equal(hubSlotIdForPolicy(pooled), 'gw-px-1');
    assert.equal(canBridgeSocks5(pooled.proxyConfig.protocol), true);
    assert.equal(canBridgeSocks5('http'), false);

    const missing = resolveAccountProxyPolicy({ proxy: { source: 'pool', proxyId: 'px-none' } }, pool);
    assert.equal(missing.available, false);
    assert.equal(missing.reason.includes('不存在'), true);
    assert.equal(hubSlotIdForPolicy(missing), 'gw-px-none');

    const disabled = resolveAccountProxyPolicy({ proxy: { source: 'pool', proxyId: 'px-off' } }, pool);
    assert.equal(disabled.available, false);
    assert.equal(disabled.reason.includes('停用'), true);

    const noId = resolveAccountProxyPolicy({ proxy: { source: 'pool' } }, pool);
    assert.equal(noId.available, false);
    assert.equal(hubSlotIdForPolicy(noId), BLOCKED_SLOT_ID);

    const badProto = resolveAccountProxyPolicy({ proxy: { source: 'pool', proxyId: 'px-ftp' } }, pool);
    assert.equal(badProto.available, false);
    assert.equal(badProto.reason.includes('协议'), true);
});

test('手动领取指定号：轮询拿到结果后记账、今天已领算完成', async () => {
    const { mod } = makeModule();
    await mod.refreshSnapshot();
    const started = mod.runNow({ uids: ['1001'] });
    assert.equal(started.ok, true);
    assert.equal(mod.runNow({ uids: ['1001'] }).reason, 'running');
    const done = await waitUntil(() => mod.status().running === null);
    assert.equal(done, true);
    const st = mod.status();
    assert.equal(st.accounts[0].lastResult.status, 'already_claimed');
    assert.equal(st.accounts[0].todayDone, true);
    assert.equal(st.lastRun.already_claimed, 1);
    assert.equal(st.lastRun.trigger, '手动领取指定号');
});

test('定时 tick：到点只触发一次；晚场只补没领成的号；错过两轮只补跑主轮', async () => {
    let now = Date.parse('2027-01-02T01:37:00Z'); // 北京 09:37
    const { mod, dir } = makeModule({ nowFn: () => now });
    await mod.refreshSnapshot();
    mod._tick();
    assert.notEqual(mod.status().running, null);
    await waitUntil(() => mod.status().running === null);
    assert.equal(mod.status().lastRun.trigger, '定时主轮');

    // 同一时刻再 tick：主轮已触发过，不重复跑
    await new Promise((resolve) => setTimeout(resolve, 20));
    mod._tick();
    assert.equal(mod.status().running, null);

    // 晚场 20:37：账号今天已领（结果与 hub 探测都是），目标为空 → 直接记无需处理
    now = Date.parse('2027-01-02T12:37:00Z');
    mod._tick();
    await waitUntil(() => mod.status().running === null);
    const st = mod.status();
    assert.equal(st.lastRunSummary.includes('本轮无需处理'), true);

    // 新实例 21:00 启动（主轮与晚场都错过）：只补跑主轮，并把两个 slot 都标已触发
    const second = makeModule({ nowFn: () => Date.parse('2027-01-02T13:00:00Z') });
    second.mod._tick();
    await waitUntil(() => second.mod.status().running === null);
    assert.equal(second.mod.status().lastRun.trigger, '定时主轮');
    const saved = JSON.parse(fs.readFileSync(path.join(second.dir, 'custom-checkin-state.json'), 'utf8'));
    assert.deepEqual(saved.fired.slots, ['main', 'evening']);
    assert.equal(mod.status().config.mainTime, '09:37');
    // dir 仅是路径存在校验（状态文件在 makeModule 里落盘）
    assert.equal(fs.existsSync(path.join(dir, 'custom-checkin-state.json')), true);
});
