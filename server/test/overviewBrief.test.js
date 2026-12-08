import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parseClaimAmount,
    summarizeCheckin,
    summarizeCheckinCenter,
    summarizeUsage,
    summarizeCacheRates,
    summarizeDailyReport,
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
    assert.deepEqual(summary.today, {
        accounts: 5, ok: 3, pending: 1, failed: 1,
        // 这批数据没带 source：全部归接口签到，网关自动为 0
        gatewayAuto: 0, manualApi: 3
    });
    const lobster = summary.providers.find(item => item.provider === 'lobsterai');
    // a1 的 100 + a4 的 50；a5 回执没写数量，只计号数
    assert.deepEqual(lobster.amounts, [{ unit: '积分', amount: 150 }]);
    assert.equal(lobster.ok, 3);
    assert.equal(lobster.accounts, 4);
    const raccoon = summary.providers.find(item => item.provider === 'raccoon');
    assert.deepEqual(raccoon.amounts, []);
    assert.equal(raccoon.pending, 1);
});

test('今日签到分账：按 source 真数，不靠总数减另一轮进度', () => {
    // a1 / a2 是网关定时主轮签的（schedule），a3 是网关补签轮（makeup），
    // a4 / a5 走单号接口（single / manual），a6 失败不计入成功
    const rows = [
        { row_id: 6, account_id: 'a1', provider: 'lobsterai', source: 'schedule', outcome: 'success', ok: 1, message: '' },
        { row_id: 5, account_id: 'a2', provider: 'lobsterai', source: 'schedule', outcome: 'success', ok: 1, message: '' },
        { row_id: 4, account_id: 'a3', provider: 'trae', source: 'makeup', outcome: 'success', ok: 1, message: '' },
        { row_id: 3, account_id: 'a4', provider: 'trae', source: 'single', outcome: 'success', ok: 1, message: '' },
        { row_id: 2, account_id: 'a5', provider: 'raccoon', source: 'manual', outcome: 'success', ok: 1, message: '' },
        { row_id: 1, account_id: 'a6', provider: 'raccoon', source: 'single', outcome: 'failed', ok: 0, message: '超时' }
    ];
    const summary = summarizeCheckin(rows);
    assert.equal(summary.today.ok, 5);
    assert.equal(summary.today.gatewayAuto, 3);
    assert.equal(summary.today.manualApi, 2);
    // 两个数相加必须恒等于成功数，页面拆分的总数才对得上
    assert.equal(summary.today.gatewayAuto + summary.today.manualApi, summary.today.ok);
});

test('今日签到分账：未知 source 归接口签到，不误算成网关自动', () => {
    // 网关将来新增来源时，白名单没收录的要落到接口签到一侧（宁可少算网关，不能把 Router 的活记给网关）
    const rows = [
        { row_id: 2, account_id: 'a1', provider: 'trae', source: 'retry', outcome: 'success', ok: 1, message: '' },
        { row_id: 1, account_id: 'a2', provider: 'trae', source: 'schedule', outcome: 'success', ok: 1, message: '' }
    ];
    const summary = summarizeCheckin(rows);
    assert.equal(summary.today.gatewayAuto, 1);
    assert.equal(summary.today.manualApi, 1);
});

test('签到中心：按渠道折成已签 / 应签，无签到链路的渠道不进列表', () => {
    const summary = summarizeCheckinCenter({
        todayDone: 5,
        todayEligible: 12,
        providers: [
            { id: 'lobsterai', totalCount: 6, doneCount: 5 },
            { id: 'catpaw', totalCount: 0, doneCount: 0 },
            { id: '', totalCount: 2, doneCount: 1 },
            { id: 'trae', totalCount: 2, doneCount: 3 }
        ]
    });
    assert.deepEqual(summary, {
        todayDone: 5,
        todayEligible: 12,
        providers: [
            { provider: 'lobsterai', done: 5, total: 6 },
            // done 超过 total 时夹住上限，避免出现「3 / 2」
            { provider: 'trae', done: 2, total: 2 }
        ]
    });
});

test('签到中心：没读到 / 形状不对返回 null，页面写「签到 —」', () => {
    assert.equal(summarizeCheckinCenter(null), null);
    assert.equal(summarizeCheckinCenter({}), null);
    assert.equal(summarizeCheckinCenter({ providers: 'bad' }), null);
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

test('今日用量：有请求但都没算出成本时总额写 null，不写 0 冒充', () => {
    // 上游没算出成本的渠道 cost_usd 是 NULL —— 合计是「未知」，不是「花了 0 元」
    const summary = summarizeUsage([
        { provider: 'doubaowork', requests: 3, costUsd: null, totalTokens: 120, promptTokens: 100, cachedTokens: 0, completionTokens: 20 }
    ], 7.1);
    assert.equal(summary.today.requests, 3);
    assert.equal(summary.today.costUsd, null);
    assert.equal(summary.today.costCny, null);
    assert.equal(summary.providers[0].costUsd, null);
});

test('今日用量：真 0 成本（免费模型）照常给 0，不当未知', () => {
    const summary = summarizeUsage([
        { provider: 'free-model', requests: 1, costUsd: 0, totalTokens: 10, promptTokens: 10, cachedTokens: 0, completionTokens: 0 }
    ], 7.1);
    assert.equal(summary.today.costUsd, 0);
    assert.equal(summary.today.costCny, 0);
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

test('报表聚合：提供商 / 账号 / 模型按 token 聚合，成本折人民币，模型按归类合并', () => {
    const rows = [
        {
            date: '2026-12-01',
            requests: 10,
            tokens: 1000,
            cost_usd: 1,
            provider_stats: JSON.stringify([
                { provider: 'qwenwork', requests: 6, tokens: 600, costUsd: 0.6 },
                { provider: 'trae', requests: 4, tokens: 400, costUsd: 0.4 }
            ]),
            account_stats: JSON.stringify([
                { accountId: 'a1', accountName: '6896', provider: 'qwenwork', requests: 6, tokens: 600, costUsd: 0.6 },
                { accountId: 'a2', accountName: 'A2', provider: 'trae', requests: 4, tokens: 400, costUsd: 0.4 }
            ]),
            model_tokens: JSON.stringify([
                { model: 'deepseek-v4.1-flash-1017', requests: 6, tokens: 600, costUsd: 0.6 },
                { model: 'glm-5.3-flash', requests: 4, tokens: 400, costUsd: 0.4 }
            ])
        },
        {
            date: '2026-12-02',
            requests: 5,
            tokens: 500,
            cost_usd: 0.5,
            provider_stats: JSON.stringify([
                { provider: 'qwenwork', requests: 5, tokens: 500, costUsd: 0.5 }
            ]),
            account_stats: JSON.stringify([
                { accountId: 'a1', accountName: '6896', provider: 'qwenwork', requests: 5, tokens: 500, costUsd: 0.5 }
            ]),
            model_tokens: JSON.stringify([
                { model: 'deepseek-flash', requests: 5, tokens: 500, costUsd: 0.5 }
            ])
        }
    ];
    // 显式把两个上游名归到同一行（键按 normalizeModelId 归一：点/下划线都变横线）
    const aliases = {
        '*|deepseek-v4-1-flash-1017': 'family-x',
        '*|deepseek-flash': 'family-x'
    };
    const report = summarizeDailyReport(rows, 7.1, aliases);
    assert.equal(report.since, '2026-12-01');
    assert.equal(report.days, 2);
    assert.equal(report.totalTokens, 1500);
    assert.equal(report.totalRequests, 15);
    assert.equal(report.totalCostUsd, 1.5);
    assert.equal(report.totalCostCny, 10.65);

    // 提供商：qwenwork 1100 tok 占 73.3%，排第一
    assert.equal(report.providers[0].provider, 'qwenwork');
    assert.equal(report.providers[0].tokens, 1100);
    assert.equal(report.providers[0].costCny, 7.81);
    assert.equal(report.providers[0].share, 73.3);

    // 账号：同一个账号跨两天合并
    const account = report.accounts.find(item => item.accountId === 'a1');
    assert.equal(account.tokens, 1100);
    assert.equal(account.share, 73.3);

    // 模型：两个上游名并成一行 1100 tok，别名清单留着给悬停
    const family = report.models.find(item => item.tokens === 1100);
    assert.ok(family);
    assert.equal(family.aliases.length, 1);
});

test('报表聚合：没有账行返回 null，坏 JSON 列按空数组处理', () => {
    assert.equal(summarizeDailyReport([], 7.1), null);
    const report = summarizeDailyReport([
        { date: '2026-12-02', requests: 0, tokens: 0, cost_usd: 0, provider_stats: '{bad', account_stats: 'null', model_tokens: '[]' }
    ], 7.1);
    assert.equal(report.totalTokens, 0);
    assert.deepEqual(report.providers, []);
    assert.deepEqual(report.accounts, []);
    assert.equal(report.totalCostCny, 0);
});

test('缓存命中率：四窗各自算比值，无输入的窗口写 null', () => {
    const rates = summarizeCacheRates({
        p10: 1000, c10: 800,
        p1h: 5000, c1h: 4750,
        p24h: 0, c24h: 0,
        p7d: 100, c7d: 130
    });
    assert.equal(rates.last10m.rate, 0.8);
    assert.equal(rates.last1h.rate, 0.95);
    // 24 小时窗口没有输入 Token：rate 为 null，页面写「—」而不是 0
    assert.equal(rates.last24h, null);
    // 上游分开上报时命中可能超过输入：不夹取值
    assert.equal(rates.last7d.rate, 1.3);
    assert.equal(rates.last7d.hitTokens, 130);
});

test('缓存命中率：聚合行读不到返回 null', () => {
    assert.equal(summarizeCacheRates(null), null);
});

test('报表聚合：账号行缺 provider 时按网关账号表 / id 前缀补齐渠道', () => {
    const report = summarizeDailyReport([
        {
            date: '2026-12-02', requests: 2, tokens: 300, cost_usd: 0,
            provider_stats: '[]',
            account_stats: JSON.stringify([
                { accountId: 'officeace-account-abc123', accountName: 'hzw', requests: 1, tokens: 100, costUsd: 0 },
                { accountId: 'qwenwork-account-def456', accountName: '6896', requests: 1, tokens: 200, costUsd: 0 },
                // 老式「渠道|名字」键：不含 -account-，表里也查不到，保持留空
                { accountId: 'legacy|name', accountName: 'name', requests: 1, tokens: 0, costUsd: 0 }
            ]),
            model_tokens: '[]'
        }
    ], 7.1, {}, new Map([['qwenwork-account-def456', 'qwenwork']]));
    const byName = new Map(report.accounts.map(item => [item.accountName, item]));
    // 账号表里有 → 用表里的渠道
    assert.equal(byName.get('6896').provider, 'qwenwork');
    // 表里没有 → 从 id 前缀解析
    assert.equal(byName.get('hzw').provider, 'officeace');
    // 老式键 → 留空，不乱猜
    assert.equal(byName.get('name').provider, '');
});

test('报表聚合：历史渠道 id 归并到存活 id（主条目删了只剩插件条目）', () => {
    const rows = [
        {
            date: '2026-12-04', requests: 100, tokens: 1000, cost_usd: 1,
            provider_stats: JSON.stringify([
                { provider: 'officeace', requests: 100, tokens: 1000, costUsd: 1 }
            ]),
            account_stats: '[]',
            model_tokens: '[]'
        },
        {
            date: '2026-12-07', requests: 10, tokens: 100, cost_usd: 0.1,
            provider_stats: JSON.stringify([
                { provider: 'officeace-plugin', requests: 10, tokens: 100, costUsd: 0.1 }
            ]),
            account_stats: '[]',
            model_tokens: '[]'
        }
    ];
    // 账号表里只剩插件条目 → 旧 id 并进它，Top 提供商不再断成两行
    const merged = summarizeDailyReport(rows, 7.1, {}, new Map([['a1', 'officeace-plugin']]));
    assert.equal(merged.providers.length, 1);
    assert.equal(merged.providers[0].provider, 'officeace-plugin');
    assert.equal(merged.providers[0].requests, 110);
    assert.equal(merged.providers[0].tokens, 1100);
    assert.equal(merged.providers[0].costCny, 7.81);
    // 账期合计不变（归并只动渠道分桶）
    assert.equal(merged.totalTokens, 1100);
    // 账号表读不到（没有存活 id）→ 不归并，宁可两行也不猜归属
    const unmerged = summarizeDailyReport(rows, 7.1);
    assert.equal(unmerged.providers.length, 2);
});
