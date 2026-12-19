import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    readPluginCheckin,
    summarizePluginCheckin,
    buildPluginCheckinCenter,
    summarizeMagpieUsage,
    buildMagpieReport,
    buildMagpieCacheRates,
    buildMagpieLedgerData,
    buildPluginMakeupStatus,
    buildMagpieAutoRules
} from '../src/accessPages.js';

test('readPluginCheckin：读 plugin-checkin.json 并按渠道过滤', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-magpie-'));
    try {
        fs.writeFileSync(path.join(dir, 'providers.json'), '{}');
        fs.writeFileSync(path.join(dir, 'plugin-checkin.json'), JSON.stringify({
            'raccoon|raccoon': { day: '2026-12-19', at: '2026-12-19T14:53:59+08:00', outcome: 'done', msg: '已领取' },
            'zcode|zcode': { day: '2026-12-19', at: '2026-12-19T15:04:30+08:00', outcome: 'ineligible', msg: 'none' },
            'other|other': { day: '2026-12-19', outcome: 'done', msg: 'x' }
        }));
        const all = readPluginCheckin({ providersFile: path.join(dir, 'providers.json') });
        assert.equal(all.length, 3);
        const filtered = readPluginCheckin({
            providersFile: path.join(dir, 'providers.json'),
            providerIds: new Set(['raccoon', 'zcode'])
        });
        assert.deepEqual(filtered.map(row => row.provider), ['raccoon', 'zcode']);
        assert.equal(filtered[0].outcome, 'done');
        assert.equal(readPluginCheckin({ providersFile: '' }).length, 0);
        assert.equal(readPluginCheckin({ providersFile: path.join(dir, 'nope', 'providers.json') }).length, 0);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('summarizePluginCheckin / buildPluginCheckinCenter：签到汇总与应签分母', () => {
    const rows = [
        { provider: 'raccoon', day: '2026-12-19', outcome: 'done', msg: '已领取' },
        { provider: 'zcode', day: '2026-12-19', outcome: 'ineligible', msg: 'no gift' }
    ];
    const summary = summarizePluginCheckin(rows, '2026-12-19');
    assert.equal(summary.today.accounts, 2);
    assert.equal(summary.today.ok, 1);
    assert.equal(summary.today.failed, 0);
    assert.equal(summary.providers.length, 2);
    const center = buildPluginCheckinCenter(rows, '2026-12-19');
    assert.equal(center.data.todayDone, 1);
    assert.equal(center.data.todayEligible, 1, 'ineligible 不进应签分母');
    assert.equal(center.data.providers.find(item => item.provider === 'zcode').skipped, true);
    // 昨天的记录不算今天
    const yesterday = summarizePluginCheckin([{ provider: 'raccoon', day: '2026-12-18', outcome: 'done' }], '2026-12-19');
    assert.equal(yesterday.today.accounts, 0);
});

test('summarizeMagpieUsage：usage 汇总翻译成总览 usage 形状', () => {
    const usage = {
        calls: 3,
        cost: 0.5,
        input: 100,
        output: 50,
        cache_read: 20,
        cache_write: 10,
        providers: [
            { id: 'raccoon', calls: 3, cost: 0.5, input: 100, output: 50, cache_read: 20, cache_write: 10 }
        ]
    };
    const view = summarizeMagpieUsage(usage, 7);
    assert.equal(view.today.requests, 3);
    assert.equal(view.today.costUsd, 0.5);
    assert.equal(view.today.costCny, 3.5);
    assert.equal(view.today.totalTokens, 180);
    assert.equal(view.today.promptTokens, 130);
    assert.equal(view.today.cachedTokens, 20);
    assert.equal(view.today.completionTokens, 50);
    assert.equal(view.providers[0].provider, 'raccoon');
    assert.equal(view.providers[0].totalTokens, 180);
    assert.equal(summarizeMagpieUsage(null, 7), null);
});

test('buildMagpieReport / buildMagpieCacheRates / buildMagpieLedgerData：报表与账本形状', () => {
    const usage = {
        calls: 4,
        cost: 1,
        input: 100,
        output: 100,
        cache_read: 50,
        cache_write: 0,
        since: '2026-12-01T00:00:00+08:00',
        series: [
            { time: '2026-12-18T00:00:00+08:00', calls: 2 },
            { time: '2026-12-19T00:00:00+08:00', calls: 2 }
        ],
        providers: [{ id: 'raccoon', calls: 4, cost: 1, input: 100, output: 100, cache_read: 50 }],
        accounts: [{ provider: 'raccoon', account: 'a1', name: '账号1', calls: 4, cost: 1, input: 100, output: 100, cache_read: 50 }],
        models: [{ provider: 'raccoon', model: 'm1', calls: 4, cost: 1, input: 100, output: 100, cache_read: 50 }]
    };
    const report = buildMagpieReport(usage, 7);
    assert.equal(report.since, '2026-12-01');
    assert.equal(report.days, 2);
    assert.equal(report.totalTokens, 250);
    assert.equal(report.totalRequests, 4);
    assert.equal(report.providers[0].share, 100);
    assert.equal(report.accounts[0].accountId, 'raccoon|a1');
    assert.equal(report.models[0].model, 'm1');
    assert.equal(buildMagpieReport({ calls: 0, input: 0 }, 7), null);

    const rates = buildMagpieCacheRates(usage);
    assert.equal(rates.last7d.rate, 50 / 150);
    assert.equal(rates.last24h, null);

    const ledger = buildMagpieLedgerData({ usageToday: usage, usageAll: usage, rate: 7 });
    assert.equal(ledger.today.requests, 4);
    assert.equal(ledger.allTime.requests, 4);
    assert.equal(ledger.providers[0].requests, 4);
    assert.equal(ledger.providers[0].tokens, 250);
    assert.equal(ledger.ledger.days, 2);
});

test('buildPluginMakeupStatus：只读签到状态与逐条记录', () => {
    const now = Date.parse('2026-12-19T10:00:00+08:00');
    const status = buildPluginMakeupStatus({
        accessId: 'magpie',
        rows: [
            { provider: 'raccoon', day: '2026-12-19', at: '2026-12-19T14:53:59+08:00', outcome: 'done', msg: '已领取' },
            { provider: 'zcode', day: '2026-12-19', at: '2026-12-19T15:04:30+08:00', outcome: 'ineligible', msg: 'none' }
        ],
        channelLabels: new Map([['raccoon', '小浣熊']]),
        now
    });
    assert.equal(status.readOnly, true);
    assert.equal(status.today.date, '2026-12-19');
    assert.equal(status.today.counts.total, 2);
    assert.equal(status.today.counts.done, 1);
    assert.equal(status.today.items[0].name, '小浣熊');
    assert.equal(status.today.items[0].round, 'plugin');
    assert.equal(status.today.items[1].status, 'skipped');
    assert.equal(status.summary.skipped, 1);
});

test('buildMagpieAutoRules：6 张只读链路卡 + 任务台账', () => {
    const payload = buildMagpieAutoRules({
        routing: { access: { magpie: { enabled: true, params: { providers: ['raccoon'], models: [] } } } },
        tasks: [{
            accessId: 'magpie',
            label: '接入同步',
            lastAt: 1000,
            lastOk: true,
            lastDetail: '',
            intervalSec: 30,
            nextAt: 31000
        }],
        now: 2000
    });
    assert.equal(payload.accessId, 'magpie');
    assert.equal(payload.cards.length, 6);
    assert.equal(payload.cards[0].key, 'sync');
    assert.equal(payload.cards[0].last.at, 1000);
    assert.equal(payload.cards[0].last.ok, true);
    assert.equal(payload.cards[0].params.find(item => item.label === '启用渠道').value, 'raccoon');
    assert.ok(payload.cards.some(card => card.key === 'write'));
});
