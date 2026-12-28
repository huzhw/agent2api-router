import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCheckinMakeup, shouldRetryAccount } from '../src/checkinMakeup.js';

/**
 * 「今天领不到」（ineligible）不再重复签到。
 *
 * 背景：2026-12-27 笔记本日志实证，loomy 一个号被「当前账号暂不满足领取条件」
 * 连打 4 次（19:36 / 20:43 / 21:03 / 21:23），当天一次也没领到 ——
 * 重试只是白挨同一条拒绝，还白烧上游耐心。
 *
 * 这里用假客户端跑真实链路，验三件事：
 * 1. 上游只被打 1 次（不是 maxAttempts+1 次）；
 * 2. 进度项记成 failed + retryPolicy=ineligible；
 * 3. 拿这个真实进度项喂 shouldRetryAccount：自动轮跳过、手动轮放行。
 */

/**
 * 造一个假网关客户端：签到中心给一个未签的号，单号签到固定回「今天领不到」。
 *
 * @param {object} options
 * @param {string} options.msg 上游回执文案
 * @returns {object} 假客户端（带调用次数计数）
 */
function fakeClient({ msg }) {
    const counter = { calls: 0 };
    const client = {
        counter,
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
            counter.calls += 1;
            return {
                succeeded: 0,
                results: [{ id, name: '账号一', claim: { success: false, outcome: 'ineligible', msg } }]
            };
        }
    };
    return client;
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
                maxAttempts: 3,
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
 * 跑一轮签到并等到这一轮真的收尾。
 *
 * 判据是「模块不再在跑」且「进度项落到终态」—— 只看进度项会被上一轮的
 * failed 状态骗过去（第二轮一开始，上一轮的 failed 还没被覆盖）。
 *
 * @param {object} makeup 签到模块
 * @returns {Promise<void>} 跑完后 resolve
 */
async function runRound(makeup) {
    makeup.runNow();
    // 轮询到这一轮收尾（最多 20 秒）
    for (let i = 0; i < 40; i += 1) {
        const status = await makeup.status();
        const items = status?.today?.items ?? [];
        const settled = items.length > 0 && items.every(item => item.status === 'done' || item.status === 'failed');
        if (status?.running !== true && settled) {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
}

test('当天领不到：上游只被打 1 次，不按重试次数连打', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ineligible-checkin-'));
    const client = fakeClient({ msg: '当前账号暂不满足领取条件' });
    const makeup = createCheckinMakeup({
        config: fakeConfig(dataDir),
        client,
        logLine: () => {},
        familyKeyOf: provider => provider
    });
    try {
        await runRound(makeup);
        // maxAttempts = 3，本来会打 1 + 3 = 4 次；判成 ineligible 后只打 1 次
        assert.equal(client.counter.calls, 1);
        const items = (await makeup.status())?.today?.items ?? [];
        assert.equal(items.length, 1);
        assert.equal(items[0].status, 'failed');
        assert.equal(items[0].retryPolicy, 'ineligible');
        // 说明里带着「今天领不到」的判语，页面上能看出为什么停手
        assert.match(String(items[0].message), /今天领不到/);
    } finally {
        makeup.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('当天领不到：拿真实进度项喂重试判据 —— 自动轮跳过、手动轮放行', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ineligible-checkin-'));
    const client = fakeClient({ msg: '当前账号暂不满足领取条件' });
    const makeup = createCheckinMakeup({
        config: fakeConfig(dataDir),
        client,
        logLine: () => {},
        familyKeyOf: provider => provider
    });
    try {
        await runRound(makeup);
        const item = (await makeup.status())?.today?.items?.[0];
        assert.ok(item, '进度项应当在');
        // 用模块真实写出来的进度项判重试预算（不是手搓对象）
        assert.equal(shouldRetryAccount(item, { trigger: 'boot', maxAttempts: 3 }), false);
        assert.equal(shouldRetryAccount(item, { trigger: 'makeup', maxAttempts: 3 }), false);
        assert.equal(shouldRetryAccount(item, { trigger: 'manual', maxAttempts: 3 }), true);
    } finally {
        makeup.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('当天领不到：手动轮是人工意图，再点一次照旧再打上游', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ineligible-checkin-'));
    const client = fakeClient({ msg: '当前账号暂不满足领取条件' });
    const makeup = createCheckinMakeup({
        config: fakeConfig(dataDir),
        client,
        logLine: () => {},
        familyKeyOf: provider => provider
    });
    try {
        await runRound(makeup);
        assert.equal(client.counter.calls, 1);
        // 手动轮再跑一次：ineligible 不拦手动轮，人工想再试就让他试
        await runRound(makeup);
        assert.equal(client.counter.calls, 2);
    } finally {
        makeup.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
