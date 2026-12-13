import test from 'node:test';
import assert from 'node:assert/strict';
import { soonestCreditExpiry, creditExpiryOrderOf } from '../../shared/creditExpiry.js';
import { orderAccountsForPick } from '../src/scheduler.js';

const NOW = Date.UTC(2026, 11, 13, 8, 0, 0); // 2026-12-13 16:00 北京时间
const HOUR = 3600 * 1000;

/** 造一个最小可用的余额读数 */
function usageOf(patch = {}) {
    return {
        at: NOW - 5 * 60 * 1000,
        error: null,
        stale: false,
        credits: [],
        windows: [],
        ...patch
    };
}

test('积分包：取最快到期且还有剩余的一笔', () => {
    const usage = usageOf({
        credits: [
            { name: '晚到', remain: 100, expireAt: NOW + 10 * HOUR },
            { name: '最早', remain: 50, expireAt: NOW + 2 * HOUR },
            { name: '中间', remain: 80, expireAt: NOW + 5 * HOUR }
        ]
    });
    const soonest = soonestCreditExpiry(usage, NOW);
    assert.equal(soonest.at, NOW + 2 * HOUR);
    assert.equal(soonest.source, '最早');
    assert.equal(soonest.remain, 50);
});

test('积分包：跳过快照 / 每日回满 / 流水 / 不限四类', () => {
    const usage = usageOf({
        credits: [
            { name: '快照', snapshot: true, remain: 999, expireAt: NOW + 1 * HOUR },
            { name: '每日', daily: true, remain: 999, expireAt: NOW + 2 * HOUR },
            { name: '流水', record: true, amount: 200, expireAt: NOW + 3 * HOUR },
            { name: '不限', unlimited: true, remain: 999, expireAt: NOW + 4 * HOUR },
            { name: '真包', remain: 10, expireAt: NOW + 9 * HOUR }
        ]
    });
    const soonest = soonestCreditExpiry(usage, NOW);
    assert.equal(soonest.source, '真包');
    assert.equal(soonest.at, NOW + 9 * HOUR);
});

test('积分包：已过期、已用完、读不到到期都不参与', () => {
    const usage = usageOf({
        credits: [
            { name: '过期', remain: 100, expireAt: NOW - HOUR },
            { name: '用完', remain: 0, expireAt: NOW + 2 * HOUR },
            { name: '无到期', remain: 100 }
        ]
    });
    assert.equal(soonestCreditExpiry(usage, NOW), null);
});

test('额度窗口：取最快到期的窗口，跳过旁注与空窗口', () => {
    const usage = usageOf({
        windows: [
            { window: '旁注', aside: true, remaining: 100, expiresAt: NOW + HOUR },
            { window: '空的', remaining: 0, expiresAt: NOW + 2 * HOUR },
            { window: 'Credits', remaining: 7024.52, unit: 'credits', expiresAt: NOW + 5 * HOUR },
            { window: '更早', remaining: 10, unit: '积分', expiresAt: NOW + 3 * HOUR }
        ]
    });
    const soonest = soonestCreditExpiry(usage, NOW);
    assert.equal(soonest.source, '更早');
    assert.equal(soonest.at, NOW + 3 * HOUR);
    assert.equal(soonest.remain, 10);
});

test('额度窗口：只剩百分比的窗口按百分比判断剩余', () => {
    const usage = usageOf({
        windows: [
            { window: '比例', remainingPercent: 30, expiresAt: NOW + HOUR },
            { window: '归零', remainingPercent: 0, expiresAt: NOW + 2 * HOUR }
        ]
    });
    const soonest = soonestCreditExpiry(usage, NOW);
    assert.equal(soonest.source, '比例');
    assert.equal(soonest.percent, 30);
});

test('creditExpiryOrderOf：读数过期或报错返回 null，新鲜时返回到期时刻', () => {
    const account = {
        usage: usageOf({
            at: NOW - 2 * HOUR,
            credits: [{ name: '包', remain: 10, expireAt: NOW + 3 * HOUR }]
        })
    };
    assert.equal(creditExpiryOrderOf(account, NOW, 3600), null, '读数超过 1 小时应回退');
    assert.equal(creditExpiryOrderOf(account, NOW, 0), NOW + 3 * HOUR, '不检查新鲜度时照常返回');
    assert.equal(creditExpiryOrderOf({ usage: usageOf({ error: '查询失败' }) }, NOW, 0), null);
    assert.equal(creditExpiryOrderOf({ usage: usageOf({ stale: true }) }, NOW, 0), null);
});

test('orderAccountsForPick：游标模式从游标位置绕一圈，顺序不变', () => {
    const accounts = new Map([['a', {}], ['b', {}], ['c', {}]]);
    assert.deepEqual(orderAccountsForPick(['a', 'b', 'c'], accounts, { cursorStart: 0 }), ['a', 'b', 'c']);
    assert.deepEqual(orderAccountsForPick(['a', 'b', 'c'], accounts, { cursorStart: 1 }), ['b', 'c', 'a']);
    assert.deepEqual(orderAccountsForPick(['a', 'b', 'c'], accounts, { cursorStart: 2 }), ['c', 'a', 'b']);
});

test('orderAccountsForPick：到期优先按到期升序，没有到期的按游标顺序垫后', () => {
    const accounts = new Map([
        ['a', { usage: usageOf({ credits: [{ name: 'a', remain: 10, expireAt: NOW + 5 * HOUR }] }) }],
        ['b', { usage: usageOf({ credits: [{ name: 'b', remain: 10, expireAt: NOW + 1 * HOUR }] }) }],
        ['c', { usage: usageOf({ credits: [] }) }],
        ['d', { usage: usageOf({ credits: [{ name: 'd', remain: 10, expireAt: NOW + 3 * HOUR }] }) }]
    ]);
    const ordered = orderAccountsForPick(['a', 'b', 'c', 'd'], accounts, {
        mode: 'expiry',
        freshSec: 3600,
        cursorStart: 0,
        now: NOW
    });
    assert.deepEqual(ordered, ['b', 'd', 'a', 'c']);
});

test('orderAccountsForPick：到期相同按游标距离排，读数过期的号垫后', () => {
    const accounts = new Map([
        ['a', { usage: usageOf({ at: NOW - 5 * HOUR, credits: [{ name: 'a', remain: 10, expireAt: NOW + HOUR }] }) }],
        ['b', { usage: usageOf({ credits: [{ name: 'b', remain: 10, expireAt: NOW + 3 * HOUR }] }) }],
        ['c', { usage: usageOf({ credits: [{ name: 'c', remain: 10, expireAt: NOW + 3 * HOUR }] }) }]
    ]);
    const ordered = orderAccountsForPick(['a', 'b', 'c'], accounts, {
        mode: 'expiry',
        freshSec: 3600,
        cursorStart: 2,
        now: NOW
    });
    // b / c 到期相同，游标从 c 起：c 的距离 0、b 的距离 2；a 读数过期垫最后
    assert.deepEqual(ordered, ['c', 'b', 'a']);
});
