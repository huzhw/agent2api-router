import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parseClaimAmount,
    summarizeCheckin,
    summarizeUsage,
    localDayRange
} from '../src/overviewBrief.js';

/**
 * 总览页今日读数：签到回执解析、按号去重、用量折算与日界。
 * 背景见 overviewBrief.js 模块头 —— 回执文案各家不统一，解析不出来只计号数，绝不拿 0 冒充。
 */

test('签到回执解析：现网文案能认出的数量与单位', () => {
    assert.deepEqual(parseClaimAmount('签到已确认，获得 100 积分'), { amount: 100, unit: '积分' });
    assert.deepEqual(parseClaimAmount('已领取 350 积分'), { amount: 350, unit: '积分' });
    assert.deepEqual(parseClaimAmount('今日积分 +300'), { amount: 300, unit: '积分' });
    assert.deepEqual(parseClaimAmount('今日签到已确认，日常发放共 200 魔粒'), { amount: 200, unit: '魔粒' });
    assert.deepEqual(parseClaimAmount('签到成功，获得 200 积分'), { amount: 200, unit: '积分' });
});

test('签到回执解析：余额快照与没写数量的文案不冒充领取额度', () => {
    // 括号里的 5000 是当前余额，不是今天领到的量
    assert.equal(parseClaimAmount('每日赠送积分已刷新（当前 5000）'), null);
    assert.equal(parseClaimAmount('今天已签到'), null);
    assert.equal(parseClaimAmount('官方确认今日登录积分已发放，本次没有重复领取'), null);
    assert.equal(parseClaimAmount('Trae 每日奖励已由回查确认'), null);
    assert.equal(parseClaimAmount(''), null);
    assert.equal(parseClaimAmount(null), null);
});

test('今日签到：同一个号多行只按最后一条计（失败重试不算两次领取）', () => {
    // 已按 row_id 倒序：a1 最后一条成功；a2 最后一条 pending；a3 最后一条失败
    const rows = [
        { row_id: 9, account_id: 'a1', provider: 'lobsterai', outcome: 'success', ok: 1, message: '签到已确认，获得 100 积分' },
        { row_id: 8, account_id: 'a1', provider: 'lobsterai', outcome: 'failed', ok: 0, message: '超时' },
        { row_id: 7, account_id: 'a2', provider: 'raccoon', outcome: 'pending', ok: 0, message: '今日未见积分入账，尚未确认领取' },
        { row_id: 6, account_id: 'a3', provider: 'lobsterai', outcome: 'failed', ok: 0, message: '未授权' },
        { row_id: 5, account_id: 'a4', provider: 'lobsterai', outcome: 'success', ok: 1, message: '已领取 50 积分' },
        { row_id: 4, account_id: 'a5', provider: 'lobsterai', outcome: 'success', ok: 1, message: '今天已签到' }
    ];
    const summary = summarizeCheckin(rows);
    assert.deepEqual(summary.today, { accounts: 5, ok: 3, pending: 1, failed: 1 });
    const lobster = summary.providers.find(item => item.provider === 'lobsterai');
    // a1 的 100 + a4 的 50；a5 回执没写数量，只计号数
    assert.deepEqual(lobster.amounts, [{ unit: '积分', amount: 150 }]);
    assert.equal(lobster.ok, 3);
    assert.equal(lobster.accounts, 4);
    const raccoon = summary.providers.find(item => item.provider === 'raccoon');
    assert.deepEqual(raccoon.amounts, []);
    assert.equal(raccoon.pending, 1);
});

test('今日用量：按汇率折人民币，没有成本的行不给 0', () => {
    const summary = summarizeUsage([
        { provider: 'qwenwork', requests: 319, costUsd: 0.8602251604775331, totalTokens: 109225790, promptTokens: 100, cachedTokens: 90, completionTokens: 5 },
        { provider: 'doubaowork', requests: 1, costUsd: null, totalTokens: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0 }
    ], 7.1);
    assert.equal(summary.today.requests, 320);
    assert.equal(summary.today.costUsd, 0.860225);
    assert.equal(summary.today.costCny, 6.107599);
    const qwen = summary.providers.find(item => item.provider === 'qwenwork');
    assert.equal(qwen.costCny, 6.107599);
    const doubao = summary.providers.find(item => item.provider === 'doubaowork');
    assert.equal(doubao.costUsd, null);
    assert.equal(doubao.costCny, null);
});

test('今日用量：一条计价请求都没有时总额写 null，不是 0', () => {
    const summary = summarizeUsage([], 7.1);
    assert.equal(summary.today.requests, 0);
    assert.equal(summary.today.costUsd, null);
    assert.equal(summary.today.costCny, null);
    assert.deepEqual(summary.providers, []);
});

test('日界：本机自然日 00:00 起，跨度正好 24 小时', () => {
    const now = new Date(2026, 11, 2, 10, 16, 3).getTime();
    const [start, end] = localDayRange(now);
    const startDate = new Date(start);
    assert.equal(startDate.getHours(), 0);
    assert.equal(startDate.getMinutes(), 0);
    assert.equal(startDate.getSeconds(), 0);
    assert.equal(startDate.getDate(), 2);
    assert.equal(end - start, 24 * 60 * 60 * 1000);
});
