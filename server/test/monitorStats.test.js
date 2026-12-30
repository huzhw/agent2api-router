import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectMonitor, collectSessionSwitches } from '../src/monitorStats.js';

/**
 * 监控统计口径测试：按 requestId 归并、按完成时刻落桶、换号汇总。
 */

/** 建一个临时流水目录，返回目录与写入函数 */
function makeDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-stats-'));
    return dir;
}

/** 本地日期戳，与 monitorStats 的文件名口径一致 */
function stampOf(date) {
    return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
}

/** 写一份流水文件 */
function writeJsonl(dir, prefix, date, rows) {
    const file = path.join(dir, `${prefix}-${stampOf(date)}.jsonl`);
    fs.writeFileSync(file, rows.map(row => `${JSON.stringify(row)}\n`).join(''));
}

test('同一 requestId 的多次尝试只算一次，结果看最后一次尝试', () => {
    const dir = makeDir();
    const now = new Date(2026, 11, 10, 10, 30, 0).getTime();
    writeJsonl(dir, 'requests', new Date(now), [
        { ts: new Date(2026, 11, 10, 10, 20, 0).getTime(), requestId: 'req-a', attempt: 1, status: 429, firstResponseMs: null, durationMs: 300, totalTokens: null },
        { ts: new Date(2026, 11, 10, 10, 20, 5).getTime(), requestId: 'req-a', attempt: 2, status: 200, firstResponseMs: 500, durationMs: 2000, totalTokens: 100 },
        { ts: new Date(2026, 11, 10, 10, 5, 0).getTime(), requestId: 'req-b', accessId: 'zcode2api', attempt: 1, status: 500, durationMs: 800 },
        { ts: new Date(2026, 11, 10, 10, 5, 2).getTime(), requestId: 'req-b', accessId: 'zcode2api', attempt: 2, status: 403, durationMs: 500 },
        { ts: new Date(2026, 11, 10, 9, 0, 0).getTime(), status: 200, promptTokens: 30, completionTokens: 20 }
    ]);
    const data = collectMonitor({ dataDir: dir, now });

    // req-a 成功、req-b 失败、无 requestId 的行单独计一次成功
    assert.equal(data.today.requests, 3);
    assert.equal(data.today.ok, 2);
    assert.equal(data.today.fail, 1);
    assert.equal(data.today.tokens, 150);
    // 首字 / 耗时只取成功请求：req-a 的 500ms 与匿名行的 200 各一次
    assert.equal(data.latency.ttftP50, 500);
    assert.equal(data.latency.durationP95, 2000);
    assert.equal(data.partial, false);
    const byAccess = new Map(data.byAccess.map(item => [item.accessId, item]));
    assert.equal(byAccess.get('agent2api').requests, 2);
    assert.equal(byAccess.get('zcode2api').requests, 1);
});

test('今日按小时与近 60 分钟都按完成时刻落桶', () => {
    const dir = makeDir();
    const now = new Date(2026, 11, 10, 10, 30, 0).getTime();
    writeJsonl(dir, 'requests', new Date(now), [
        { ts: new Date(2026, 11, 10, 9, 50, 0).getTime(), requestId: 'req-a', status: 200, totalTokens: 10 },
        { ts: new Date(2026, 11, 10, 10, 20, 0).getTime(), requestId: 'req-b', status: 500, totalTokens: 20 },
        // 09:00 不在最近 60 分钟窗口（09:31–10:30），但仍是今日 9 点桶
        { ts: new Date(2026, 11, 10, 9, 0, 0).getTime(), requestId: 'req-c', status: 200, totalTokens: 30 }
    ]);
    const data = collectMonitor({ dataDir: dir, now });

    assert.equal(data.hourly[9].requests, 2);
    assert.equal(data.hourly[9].ok, 2);
    assert.equal(data.hourly[9].fail, 0);
    assert.equal(data.hourly[9].tokens, 40);
    assert.equal(data.hourly[10].requests, 1);
    assert.equal(data.hourly[10].fail, 1);

    const recent = data.minutes.reduce((sum, item) => sum + item.requests, 0);
    assert.equal(recent, 2);
    assert.equal(data.minutes.length, 60);
});

test('换号汇总：原因分档与「从谁换到谁」计数', () => {
    const dir = makeDir();
    const now = new Date(2026, 11, 10, 10, 30, 0).getTime();
    writeJsonl(dir, 'requests', new Date(now), [
        { ts: new Date(2026, 11, 10, 10, 20, 0).getTime(), requestId: 'req-a', status: 200, account: 'acct-b', accountName: '账号B', sessionId: 'sess-1' },
        { ts: new Date(2026, 11, 10, 10, 21, 5).getTime(), requestId: 'req-b', status: 500, sessionId: 'sess-1' }
    ]);
    writeJsonl(dir, 'switches', new Date(now), [
        { ts: new Date(2026, 11, 10, 10, 19, 0).getTime(), requestId: 'req-a', attempt: 2, reason: 'channelSwitch', fromProvider: 'agent2api::p1', fromAccount: 'acct-a', provider: 'agent2api::p2', toAccount: 'acct-b' },
        { ts: new Date(2026, 11, 10, 10, 21, 0).getTime(), requestId: 'req-b', attempt: 2, reason: 'failureSwitch', fromProvider: 'agent2api::p2', fromAccount: 'acct-b', provider: 'agent2api::p2', toAccount: 'acct-c' },
        { ts: new Date(2026, 11, 10, 10, 22, 0).getTime(), requestId: 'req-c', attempt: 1, reason: 'firstActivate', fromProvider: null, fromAccount: null, provider: 'agent2api::p2', toAccount: 'acct-d' }
    ]);
    const data = collectMonitor({ dataDir: dir, now });

    assert.equal(data.switches.count, 3);
    assert.equal(data.switches.reasons.length, 3);
    // 首次激活没有旧号，不进「从谁换到谁」
    assert.equal(data.switches.pairs.length, 2);
    assert.equal(data.switches.pairs[0].toAccount, 'acct-b');
    assert.equal(data.switches.pairs[0].toAccountName, '账号B');
    // 换号流水不带 sessionId，靠请求流水映射归到会话
    const bySession = new Map(data.switches.bySession.map(item => [item.sessionId, item.count]));
    assert.equal(bySession.get('sess-1'), 2);
});

test('渠道成功率分账：今日全部有量渠道都出，不按请求数截断', () => {
    const dir = makeDir();
    const now = new Date(2026, 11, 10, 10, 30, 0).getTime();
    const rows = [];
    // 12 个渠道各 1 次请求：超过 byChannel 的 10 条上限，channelRates 要全给
    for (let index = 0; index < 12; index += 1) {
        rows.push({
            ts: new Date(2026, 11, 10, 10, 10, index).getTime(),
            requestId: `req-${index}`,
            provider: `agent2api::p${index}`,
            status: index === 0 ? 500 : 200
        });
    }
    // 同一个渠道再来一次成功，凑成「1 成功 1 失败」
    rows.push({
        ts: new Date(2026, 11, 10, 10, 20, 0).getTime(),
        requestId: 'req-ok',
        provider: 'agent2api::p0',
        status: 200
    });
    writeJsonl(dir, 'requests', new Date(now), rows);
    const data = collectMonitor({ dataDir: dir, now });

    // Top 榜仍只给 10 条
    assert.equal(data.byChannel.length, 10);
    // 成功率表给全部 12 个渠道
    assert.equal(data.channelRates.length, 12);
    const byProvider = new Map(data.channelRates.map(item => [item.provider, item]));
    assert.equal(byProvider.get('agent2api::p0').requests, 2);
    assert.equal(byProvider.get('agent2api::p0').ok, 1);
    assert.equal(byProvider.get('agent2api::p0').fail, 1);
    assert.equal(byProvider.get('agent2api::p1').requests, 1);
    assert.equal(byProvider.get('agent2api::p1').ok, 1);
    assert.equal(byProvider.get('agent2api::p1').fail, 0);
});

test('逐渠道响应时间：最小 / 平均 / 最大只收成功请求的耗时', () => {
    const dir = makeDir();
    const now = new Date(2026, 11, 10, 10, 30, 0).getTime();
    writeJsonl(dir, 'requests', new Date(now), [
        { ts: new Date(2026, 11, 10, 10, 1, 0).getTime(), requestId: 'req-a1', provider: 'agent2api::trae', status: 200, durationMs: 1000 },
        { ts: new Date(2026, 11, 10, 10, 2, 0).getTime(), requestId: 'req-a2', provider: 'agent2api::trae', status: 200, durationMs: 3000 },
        { ts: new Date(2026, 11, 10, 10, 3, 0).getTime(), requestId: 'req-a3', provider: 'agent2api::trae', status: 200, durationMs: 2000 },
        // 失败行的耗时（等到断）不计进响应时间
        { ts: new Date(2026, 11, 10, 10, 4, 0).getTime(), requestId: 'req-a4', provider: 'agent2api::trae', status: 500, durationMs: 60000 },
        // 另一个渠道只有失败：三个读数都该是 null，不拿 0 冒充
        { ts: new Date(2026, 11, 10, 10, 5, 0).getTime(), requestId: 'req-b1', provider: 'agent2api::raccoon', status: 429, durationMs: 800 }
    ]);
    const data = collectMonitor({ dataDir: dir, now });

    const byProvider = new Map(data.channelRates.map(item => [item.provider, item]));
    const trae = byProvider.get('agent2api::trae');
    assert.equal(trae.msCount, 3);
    assert.equal(trae.msMin, 1000);
    assert.equal(trae.msMax, 3000);
    assert.equal(trae.msAvg, 2000);
    const raccoon = byProvider.get('agent2api::raccoon');
    assert.equal(raccoon.msCount, 0);
    assert.equal(raccoon.msMin, null);
    assert.equal(raccoon.msAvg, null);
    assert.equal(raccoon.msMax, null);
});

test('流水文件超过上限时标 partial，不拿不完整读数冒充今日', () => {
    const dir = makeDir();
    const now = new Date(2026, 11, 10, 10, 30, 0).getTime();
    writeJsonl(dir, 'requests', new Date(now), [
        { ts: now, requestId: 'req-a', status: 200 }
    ]);
    const data = collectMonitor({ dataDir: dir, now, maxFileBytes: 10 });

    assert.equal(data.partial, true);
    assert.equal(data.today.requests, 0);
});

test('Top 模型家族榜：按知识库归类并行，byModel 仍保留原始模型名', () => {
    const dir = makeDir();
    const now = new Date(2026, 11, 10, 10, 30, 0).getTime();
    writeJsonl(dir, 'requests', new Date(now), [
        { ts: new Date(2026, 11, 10, 10, 1, 0).getTime(), requestId: 'req-1', provider: 'raccoon', upstreamModel: 'deepseek-v4.1-flash', status: 200, totalTokens: 10 },
        { ts: new Date(2026, 11, 10, 10, 2, 0).getTime(), requestId: 'req-2', provider: 'raccoon', upstreamModel: 'deepseek-v4.1-flash-max', status: 200, totalTokens: 20 },
        { ts: new Date(2026, 11, 10, 10, 3, 0).getTime(), requestId: 'req-3', provider: 'trae', upstreamModel: 'MiniMax-M3.1-Flash', status: 200, totalTokens: 30 },
        { ts: new Date(2026, 11, 10, 10, 4, 0).getTime(), requestId: 'req-4', provider: 'trae', upstreamModel: 'unknown-model-x', status: 500 }
    ]);
    const data = collectMonitor({ dataDir: dir, now });

    // 老字段 byModel 保持上游原始模型名（运行监控页还在用），不跟着归类
    assert.deepEqual(
        data.byModel.map(row => row.model).sort(),
        ['MiniMax-M3.1-Flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-max', 'unknown-model-x']
    );

    // 同家族两个变体并成一行：请求 / token 累加，展示知识库官方版本名，members 留原名
    const top = data.byModelFamily.find(row => row.key === 'ds-v41f');
    assert.equal(top.model, 'DeepSeek-V4.1-Flash');
    assert.equal(top.requests, 2);
    assert.equal(top.tokens, 30);
    assert.deepEqual(top.members.sort(), ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-max']);

    // 知识库认不出的模型独立成行，展示原名
    const unknown = data.byModelFamily.find(row => row.key === 'unknown-model-x');
    assert.equal(unknown.model, 'unknown-model-x');
    assert.equal(unknown.fail, 1);
});

test('会话换号明细：按当天请求流水映射到会话，去掉决策快照并按时间倒序', () => {
    const dir = makeDir();
    const now = new Date(2026, 11, 10, 10, 30, 0).getTime();
    writeJsonl(dir, 'requests', new Date(now), [
        { ts: new Date(2026, 11, 10, 10, 20, 0).getTime(), requestId: 'req-a', status: 500, sessionId: 'sess-1' },
        { ts: new Date(2026, 11, 10, 10, 20, 5).getTime(), requestId: 'req-b', status: 200, sessionId: 'sess-1' },
        { ts: new Date(2026, 11, 10, 10, 21, 0).getTime(), requestId: 'req-c', status: 200, sessionId: 'sess-2' }
    ]);
    writeJsonl(dir, 'switches', new Date(now), [
        {
            ts: new Date(2026, 11, 10, 10, 20, 1).getTime(),
            requestId: 'req-a', attempt: 2, cause: 'failure', reason: 'channelSwitch',
            fromProvider: 'agent2api::p1', fromAccount: 'acct-a', provider: 'agent2api::p2', toAccount: 'acct-b',
            decision: { candidates: [{ provider: 'agent2api::p2' }] }
        },
        {
            ts: new Date(2026, 11, 10, 10, 20, 4).getTime(),
            requestId: 'req-b', attempt: 1, cause: 'switch', reason: 'limiterBlocked',
            fromProvider: 'agent2api::p2', fromAccount: 'acct-b', provider: 'agent2api::p2', toAccount: 'acct-c',
            decision: { candidates: [] }
        },
        {
            ts: new Date(2026, 11, 10, 10, 21, 1).getTime(),
            requestId: 'req-c', attempt: 1, cause: 'activate', reason: 'firstActivate',
            provider: 'agent2api::p3', toAccount: 'acct-d'
        }
    ]);

    const sessionData = collectSessionSwitches({ dataDir: dir, sessionId: 'sess-1', now });
    assert.equal(sessionData.total, 2);
    assert.equal(sessionData.partial, false);
    // 新 → 旧
    assert.deepEqual(sessionData.switches.map(row => row.requestId), ['req-b', 'req-a']);
    // 决策快照已剥离，换号事实字段保留
    assert.equal(sessionData.switches[0].decision, undefined);
    assert.equal(sessionData.switches[1].toAccount, 'acct-b');
    assert.equal(sessionData.switches[1].reason, 'channelSwitch');

    // 单个请求（匿名链路）只回它自己的换号
    const requestData = collectSessionSwitches({ dataDir: dir, requestId: 'req-c', now });
    assert.equal(requestData.total, 1);
    assert.equal(requestData.switches[0].toAccount, 'acct-d');

    // 都没有传：空结果，不扫文件
    assert.deepEqual(collectSessionSwitches({ dataDir: dir, now }), { switches: [], total: 0, partial: false });

    // 文件超限：标 partial，不假装完整
    const partialData = collectSessionSwitches({ dataDir: dir, sessionId: 'sess-1', now, maxFileBytes: 10 });
    assert.equal(partialData.partial, true);
});

test('Top 模型家族榜：架构师归类映射优先于知识库猜法', () => {
    const dir = makeDir();
    const now = new Date(2026, 11, 10, 10, 30, 0).getTime();
    writeJsonl(dir, 'requests', new Date(now), [
        { ts: new Date(2026, 11, 10, 10, 1, 0).getTime(), requestId: 'req-1', provider: 'agent2api::trae', upstreamModel: 'MiniMax-M3.1-Flash', status: 200 },
        { ts: new Date(2026, 11, 10, 10, 2, 0).getTime(), requestId: 'req-2', provider: 'agent2api::trae', upstreamModel: 'MiniMax-M4', status: 200 }
    ]);
    const data = collectMonitor({
        dataDir: dir,
        now,
        // 架构师把 M3.1 明确归到 M4 行：应放弃知识库默认的 mm-m31f；映射键用裸渠道 id（不带队接入前缀）
        modelAliases: { 'trae|minimax-m3-1-flash': 'mm-m4' }
    });

    assert.equal(data.byModelFamily.length, 1);
    assert.equal(data.byModelFamily[0].key, 'mm-m4');
    assert.equal(data.byModelFamily[0].model, 'MiniMax-M4');
    assert.equal(data.byModelFamily[0].requests, 2);
    assert.deepEqual(data.byModelFamily[0].members.sort(), ['MiniMax-M3.1-Flash', 'MiniMax-M4']);
});
