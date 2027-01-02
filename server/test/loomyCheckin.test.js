import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    isLoomyClaimedStatus,
    isLoomyClaimableStatus,
    loomyShouldSkipInEvening,
    parsePythonResult,
    createLoomyCheckin,
    DEFAULT_LOOMY_CHECKIN_CONFIG
} from '../src/customCheckin/loomy.js';

/**
 * Loomy 自定义签到单元测试：只测纯函数与内存替身，不访问真实网关、不 spawn Python、不访问外网。
 */

const PYPI_URL = 'https://pypi.org/pypi/pypasser/json';

/** 造一个最小 HTTP 响应替身。 */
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

/** 等条件成立（最多等 ms 毫秒）。 */
async function waitUntil(fn, ms = 1500) {
    const endAt = Date.now() + ms;
    while (Date.now() < endAt) {
        if (fn()) {
            return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return false;
}

const POOL_KV = JSON.stringify({
    items: [
        {
            id: 'px-1',
            name: '节点甲',
            protocol: 'socks5',
            host: '1.2.3.4',
            port: 3330,
            username: 'user1',
            password: 'pass1',
            enabled: true
        }
    ]
});

const DEFAULT_EXPORT = [
    {
        id: 'gw-l1',
        provider: 'loomy',
        accessToken: 'tok-l1-secret',
        uid: 'l1',
        name: 'Loomy 甲',
        proxy: { source: 'direct' }
    },
    {
        id: 'gw-l2',
        provider: 'loomy',
        accessToken: 'tok-l2-secret',
        uid: 'l2',
        name: 'Loomy 乙',
        proxy: { source: 'pool', proxyId: 'px-1' }
    },
    {
        id: 'gw-l3',
        provider: 'loomy',
        accessToken: 'tok-l3-secret',
        uid: 'l3',
        name: 'Loomy 丙',
        proxy: { source: 'pool', proxyId: 'px-missing' }
    }
];

/** 造一个 Loomy 模块与内存替身。 */
function makeModule(overrides = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loomy-checkin-'));
    const pythonCalls = [];
    const logs = [];
    let now = Date.parse('2027-01-02T02:00:00Z'); // 北京 2027-01-02 10:00
    if (overrides.nowMs) {
        now = overrides.nowMs;
    }
    let nowFn = () => now;
    if (overrides.nowFn) {
        nowFn = overrides.nowFn;
    }
    let exportRows = DEFAULT_EXPORT;
    if (overrides.exportRows) {
        exportRows = overrides.exportRows;
    }
    let runPython = async (payload) => {
        pythonCalls.push(payload);
        if (payload.mode === 'selftest') {
            return { ok: true, pythonVersion: '3.12.10', pypasserVersion: '1.1.0', error: '' };
        }
        if (payload.mode === 'probe') {
            if (payload.token === 'tok-l1-secret') {
                return {
                    ok: true,
                    status: 'available',
                    amount: 2000,
                    businessDate: '2027-01-02',
                    resetsAt: '2027-01-02T16:00:00.000Z',
                    points: 500,
                    message: ''
                };
            }
            if (payload.token === 'tok-l2-secret') {
                return {
                    ok: true,
                    status: 'claimed',
                    amount: 2000,
                    businessDate: '2027-01-02',
                    resetsAt: '2027-01-02T16:00:00.000Z',
                    points: 1200,
                    message: ''
                };
            }
            return { ok: false, status: 'failed', stage: 'network_error', message: '连接上游失败' };
        }
        if (payload.mode === 'claim') {
            if (payload.token === 'tok-l1-secret') {
                return {
                    ok: true,
                    status: 'claimed',
                    stage: 'claimed',
                    amount: 2000,
                    points: 1500,
                    businessDate: '2027-01-02',
                    message: ''
                };
            }
            if (payload.token === 'tok-l2-secret') {
                return {
                    ok: true,
                    status: 'already_claimed',
                    stage: 'already_claimed',
                    amount: 2000,
                    points: 1200,
                    businessDate: '2027-01-02',
                    message: '今日每日积分已领取'
                };
            }
            return { ok: false, status: 'failed', stage: 'captcha_failed', message: '极验求解失败' };
        }
        return { ok: false, error: 'unknown mode' };
    };
    if (overrides.runPython) {
        runPython = overrides.runPython;
    }
    let fetchImpl = async (url) => {
        if (url === PYPI_URL) {
            return fakeResponse({ info: { version: '1.2.0' } });
        }
        throw new Error('unexpected fetch ' + url);
    };
    if (overrides.fetchImpl) {
        fetchImpl = overrides.fetchImpl;
    }
    const mod = createLoomyCheckin({
        dataDir: dir,
        logLine: (scope, msg) => logs.push(scope + ':' + msg),
        gatewayClient: {
            async exportAccounts() {
                return exportRows;
            }
        },
        readProxyPoolKv: () => {
            if (overrides.proxyPoolKv !== undefined) {
                return overrides.proxyPoolKv;
            }
            return POOL_KV;
        },
        runPython,
        fetchImpl,
        nowFn,
        jitterMaxMin: 0,
        interAccountDelayMs: 0
    });
    return {
        mod,
        dir,
        pythonCalls,
        logs,
        setNow(ms) {
            now = ms;
        }
    };
}

test('Loomy 状态归一与晚场跳过判断：只按北京今天已领跳过', () => {
    assert.equal(isLoomyClaimedStatus('claimed'), true);
    assert.equal(isLoomyClaimedStatus('already_claimed'), true);
    assert.equal(isLoomyClaimedStatus('available'), false);
    assert.equal(isLoomyClaimableStatus('available'), true);
    assert.equal(isLoomyClaimableStatus('claimable'), true);
    assert.equal(isLoomyClaimableStatus('claimed'), false);

    const today = '2027-01-02';
    assert.equal(loomyShouldSkipInEvening({ dayKey: today, status: 'claimed' }, today, null), true);
    assert.equal(loomyShouldSkipInEvening({ dayKey: today, status: 'already_claimed' }, today, null), true);
    assert.equal(loomyShouldSkipInEvening({ dayKey: today, status: 'failed' }, today, null), false);
    assert.equal(loomyShouldSkipInEvening({ dayKey: '2027-01-01', status: 'claimed' }, today, null), false);
    assert.equal(loomyShouldSkipInEvening(null, today, { probeBusinessDate: today, probeStatus: 'claimed' }), true);
    assert.equal(loomyShouldSkipInEvening(null, today, { probeBusinessDate: today, probeStatus: 'available' }), false);
    assert.equal(loomyShouldSkipInEvening(null, today, { probeBusinessDate: '2027-01-01', probeStatus: 'claimed' }), false);
    assert.equal(DEFAULT_LOOMY_CHECKIN_CONFIG.mainTime, '09:53');
    assert.equal(DEFAULT_LOOMY_CHECKIN_CONFIG.eveningTime, '20:53');
});

test('Python 输出解析：取最后一行 JSON，坏输出带原因', () => {
    assert.deepEqual(parsePythonResult('noise\n{"ok":true,"status":"claimed"}\n', '', 0), { ok: true, status: 'claimed' });
    assert.equal(parsePythonResult('', 'boom', 1).ok, false);
    assert.equal(parsePythonResult('', 'boom', 1).error.includes('boom'), true);
    assert.equal(parsePythonResult('not-json', '', 0).ok, false);
    assert.equal(parsePythonResult('[1,2]', '', 0).ok, false);
});

test('刷新快照：按网关绑定解析出口、逐号探测，凭证与代理密码不落盘', async () => {
    const { mod, dir, pythonCalls } = makeModule();
    const res = await mod.refreshSnapshot();
    assert.equal(res.ok, true);
    const st = mod.status();
    assert.equal(st.accounts.length, 3);
    assert.equal(st.todayDoneCount, 1);
    const byUid = new Map(st.accounts.map((a) => [a.uid, a]));
    assert.equal(byUid.get('l1').proxyAvailable, true);
    assert.equal(byUid.get('l1').proxyLabel, '直连（与网关一致）');
    assert.equal(byUid.get('l1').probeStatus, 'available');
    assert.equal(byUid.get('l1').probePoints, 500);
    assert.equal(byUid.get('l2').proxyAvailable, true);
    assert.equal(byUid.get('l2').probeStatus, 'claimed');
    assert.equal(byUid.get('l2').todayDone, true);
    assert.equal(byUid.get('l3').proxyAvailable, false);
    assert.equal(byUid.get('l3').proxyReason.includes('不存在'), true);
    assert.equal(byUid.get('l3').probeStatus, 'blocked');

    const probeL1 = pythonCalls.find((c) => c.mode === 'probe' && c.token === 'tok-l1-secret');
    assert.ok(probeL1);
    assert.equal(probeL1.proxy, null);
    const probeL2 = pythonCalls.find((c) => c.mode === 'probe' && c.token === 'tok-l2-secret');
    assert.ok(probeL2);
    assert.deepEqual(probeL2.proxy, {
        protocol: 'socks5',
        host: '1.2.3.4',
        port: 3330,
        username: 'user1',
        password: 'pass1'
    });
    const probeL3 = pythonCalls.find((c) => c.mode === 'probe' && c.token === 'tok-l3-secret');
    assert.equal(probeL3, undefined);

    assert.equal(st.solverCheck.ok, true);
    assert.equal(st.solverCheck.pypasserVersion, '1.1.0');
    const stateText = fs.readFileSync(path.join(dir, 'custom-checkin-loomy-state.json'), 'utf8');
    assert.equal(stateText.includes('tok-l1-secret'), false);
    assert.equal(stateText.includes('tok-l2-secret'), false);
    assert.equal(stateText.includes('pass1'), false);
    assert.equal(JSON.stringify(st).includes('tok-l1-secret'), false);
    assert.equal(JSON.stringify(st).includes('pass1'), false);
});

test('手动领取：按出口调用 Python、跳过不可用代理号、单飞互斥', async () => {
    const { mod, pythonCalls } = makeModule();
    await mod.refreshSnapshot();
    const started = mod.runNow({});
    assert.equal(started.ok, true);
    assert.equal(mod.runNow({}).reason, 'running');
    const done = await waitUntil(() => mod.status().running === null);
    assert.equal(done, true);
    const st = mod.status();
    const byUid = new Map(st.accounts.map((a) => [a.uid, a]));
    assert.equal(byUid.get('l1').lastResult.status, 'claimed');
    assert.equal(byUid.get('l1').lastResult.points, 1500);
    assert.equal(byUid.get('l2').lastResult.status, 'already_claimed');
    assert.equal(byUid.get('l3').lastResult.status, 'skipped');
    assert.equal(byUid.get('l3').lastResult.stage, 'proxy_unavailable');
    assert.equal(st.lastRun.claimed, 1);
    assert.equal(st.lastRun.already_claimed, 1);
    assert.equal(st.lastRun.skipped, 1);
    assert.equal(st.lastRun.failed, 0);

    const l3Claim = pythonCalls.find((c) => c.mode === 'claim' && c.token === 'tok-l3-secret');
    assert.equal(l3Claim, undefined);
    const l1Claim = pythonCalls.find((c) => c.mode === 'claim' && c.token === 'tok-l1-secret');
    assert.ok(l1Claim);
    assert.equal(l1Claim.proxy, null);
});

test('定时 tick：到点触发主轮、晚场只补没领成的号、错过两轮只补主轮', async () => {
    let now = Date.parse('2027-01-02T01:00:00Z'); // 北京 09:00
    const first = makeModule({ nowFn: () => now });
    await first.mod.refreshSnapshot();
    first.mod._tick();
    assert.equal(first.mod.status().running, null);
    now = Date.parse('2027-01-02T01:53:00Z'); // 北京 09:53
    first.mod._tick();
    assert.notEqual(first.mod.status().running, null);
    await waitUntil(() => first.mod.status().running === null);
    assert.equal(first.mod.status().lastRun.trigger, '定时主轮');

    // 晚场 20:53：l1/l2 今天已领，l3 不可用仍会被尝试但直接跳过
    now = Date.parse('2027-01-02T12:53:00Z');
    first.mod._tick();
    await waitUntil(() => first.mod.status().running === null);
    assert.equal(first.mod.status().lastRun.trigger, '定时晚场轮');
    assert.equal(first.mod.status().lastRun.total, 1);

    // 新实例 21:00 启动（两轮都错过）：只补主轮并标记两个 slot
    const second = makeModule({ nowFn: () => Date.parse('2027-01-02T13:00:00Z') });
    second.mod._tick();
    await waitUntil(() => second.mod.status().running === null);
    assert.equal(second.mod.status().lastRun.trigger, '定时主轮');
    const saved = JSON.parse(fs.readFileSync(path.join(second.dir, 'custom-checkin-loomy-state.json'), 'utf8'));
    assert.deepEqual(saved.fired.slots, ['main', 'evening']);
});

test('求解器版本检查：对比 PyPI 最新版，失败不硬说已是最新', async () => {
    const { mod } = makeModule();
    await mod.refreshSnapshot();
    const okResult = await mod.refreshVersionCheck();
    assert.equal(okResult.currentVersion, '1.1.0');
    assert.equal(okResult.latestVersion, '1.2.0');
    assert.equal(okResult.updateAvailable, true);
    assert.equal(okResult.ok, true);

    const failing = makeModule({
        fetchImpl: async () => {
            throw new Error('PyPI down');
        }
    });
    await failing.mod.refreshSnapshot();
    const bad = await failing.mod.refreshVersionCheck();
    assert.equal(bad.ok, false);
    assert.equal(bad.currentVersion, '1.1.0');
    assert.equal(bad.error.includes('PyPI down'), true);
});
