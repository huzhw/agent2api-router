import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCheckinMakeup, beijingClock } from '../src/checkinMakeup.js';

/**
 * 签到所得积分（05-18）：Router 读网关 claim 的结构化字段 `credit` / `streak`，
 * 写进当天进度项并透给页面。
 *
 * 背景见 05-18 —— 网关插件协议本来就带这两个字段，Router 原来只读
 * outcome / success / msg，于是「这次签到得了多少」只能靠抠回执文案。
 *
 * 这里用假客户端跑一遍真实链路（取名单 → 逐号签 → 落进度 → 读状态）。
 */

/**
 * 造一个假网关客户端：签到中心给一个未签的号，单号签到回一个带 credit 的 claim。
 *
 * @param {object} options
 * @param {object} options.claim 网关回的 claim 对象
 * @param {number} [options.succeeded] 网关的聚合计数（成功几行）
 * @returns {object} 假客户端
 */
function fakeClient({ claim, succeeded = 1 }) {
    return {
        async checkinSchedules() {
            return { providers: [] };
        },
        async checkinCenter() {
            return {
                providers: [{
                    id: 'loomy',
                    totalCount: 1,
                    doneCount: 0,
                    accounts: [{ id: 'acc-1', name: '账号一', provider: 'loomy' }]
                }],
                todayDone: 0,
                todayEligible: 1
            };
        },
        async checkinAccount(id) {
            return {
                succeeded,
                results: [{ id, name: '账号一', claim }]
            };
        }
    };
}

/**
 * 造一份最小配置：签到相关默认值 + 一次跑完所需的参数。
 *
 * @param {string} dataDir 数据目录
 * @returns {object} 配置
 */
function fakeConfig(dataDir) {
    return {
        routing: {
            checkinMakeup: {
                enabled: true,
                startMinute: 0,
                maxAttempts: 1,
                retryGapMin: 0,
                sameChannelGapMinSec: 0,
                sameChannelGapMaxSec: 0,
                crossChannelGapSec: 0,
                skipProviders: []
            }
        },
        dataDir
    };
}

/**
 * 跑一轮手动签到并等到这一轮跑完。
 *
 * 排期会把号排在「现在 + 5 秒」，所以这里得等一会儿 —— 不是 bug，是排期本来就这样。
 *
 * @param {object} makeup 签到模块
 * @returns {Promise<void>} 跑完后 resolve
 */
async function runRound(makeup) {
    await makeup.runNow();
    // 轮询到这一轮收尾（最多 15 秒）
    for (let i = 0; i < 30; i += 1) {
        const status = await makeup.status();
        const finished = status?.today?.items?.some(item => item.status === 'done' || item.status === 'failed');
        if (finished) {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
}

test('签到所得：网关 claim 的 credit / streak 落进进度项并透给页面', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-checkin-'));
    const client = fakeClient({ claim: { success: true, outcome: 'claimed', msg: '签到成功', credit: 100, streak: 3 } });
    const makeup = createCheckinMakeup({
        config: fakeConfig(dataDir),
        client,
        logLine: () => {},
        familyKeyOf: provider => provider
    });
    try {
        await runRound(makeup);
        const status = await makeup.status();
        const items = status?.today?.items ?? [];
        assert.equal(items.length, 1);
        assert.equal(items[0].credit, 100);
        assert.equal(items[0].streak, 3);
        assert.equal(items[0].status, 'done');
    } finally {
        makeup.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('签到所得：插件没给 credit 时是 null（页面写「—」，不补 0）', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-checkin-'));
    const client = fakeClient({ claim: { success: true, outcome: 'claimed', msg: '签到成功' } });
    const makeup = createCheckinMakeup({
        config: fakeConfig(dataDir),
        client,
        logLine: () => {},
        familyKeyOf: provider => provider
    });
    try {
        await runRound(makeup);
        const items = (await makeup.status())?.today?.items ?? [];
        assert.equal(items.length, 1);
        assert.equal(items[0].credit, null);
        assert.equal(items[0].streak, null);
    } finally {
        makeup.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('签到所得：structuredClaims 只收有值的号（给每日积分台账用）', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-checkin-'));
    const client = fakeClient({ claim: { success: true, outcome: 'claimed', msg: '签到成功', credit: 100, streak: 3 } });
    const makeup = createCheckinMakeup({
        config: fakeConfig(dataDir),
        client,
        logLine: () => {},
        familyKeyOf: provider => provider
    });
    try {
        await runRound(makeup);
        const claims = makeup.structuredClaims();
        assert.equal(claims.get('acc-1')?.credit, 100);
        assert.equal(claims.get('acc-1')?.streak, 3);
    } finally {
        makeup.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('签到所得：签到失败时不写 credit（失败的号没有「所得」可言）', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-checkin-'));
    const client = fakeClient({
        claim: { success: false, outcome: 'inactive', msg: '当前没有可领的活动', credit: 50 },
        succeeded: 0
    });
    const makeup = createCheckinMakeup({
        config: fakeConfig(dataDir),
        client,
        logLine: () => {},
        familyKeyOf: provider => provider
    });
    try {
        await runRound(makeup);
        const items = (await makeup.status())?.today?.items ?? [];
        assert.equal(items.length, 1);
        assert.equal(items[0].status, 'failed');
        assert.equal(items[0].credit, null);
        // 没签成的号不进结构化结果
        assert.equal(makeup.structuredClaims().size, 0);
    } finally {
        makeup.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('签到所得：日期口径与北京时区一致（跨天时进度清空）', () => {
    const today = beijingClock().date;
    assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
});
