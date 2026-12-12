import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectMonitor } from '../src/monitorStats.js';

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
