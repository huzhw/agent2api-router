import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createBalanceSource,
    parseBalanceSource,
    readPath,
    toMillis
} from '../src/access/balanceSource.js';

/**
 * 通用额度口模块测试：路径取值、时间归一、映射解析、读取器行为。
 * 全部用假 fetch，不连真实上游。
 */

test('readPath：点号路径取值，数组下标用数字段', () => {
    const body = { hourly: { remaining: 10, total: 20 }, data: [{ x: 1 }, { x: 2 }] };
    assert.equal(readPath(body, 'hourly.remaining'), 10);
    assert.equal(readPath(body, 'data.1.x'), 2);
    assert.equal(readPath(body, 'hourly.missing'), undefined);
    assert.equal(readPath(body, 'data.9.x'), undefined);
    assert.equal(readPath(body, ''), undefined);
    assert.equal(readPath(null, 'a.b'), undefined);
});

test('toMillis：秒级 / 毫秒级 / 字符串都能转', () => {
    assert.equal(toMillis(1797211518), 1797211518000);
    assert.equal(toMillis(1797211518000), 1797211518000);
    assert.equal(toMillis('2026-12-15T00:00:00Z'), Date.parse('2026-12-15T00:00:00Z'));
    // 空格分隔的写法补成 T 后再解析
    assert.equal(toMillis('2026-12-15 00:00:00'), Date.parse('2026-12-15T00:00:00'));
    assert.equal(toMillis(''), null);
    assert.equal(toMillis(null), null);
});

test('parseBalanceSource：按映射读出剩余 / 总量 / 已用 / 单位', () => {
    const { usage, balance } = parseBalanceSource(
        { hourly: { remaining: 499971987, total: 500000000, used: 28013, nextResetTime: '2026-12-15 00:00:00' } },
        { remaining: 'hourly.remaining', total: 'hourly.total', used: 'hourly.used', resetsAt: 'hourly.nextResetTime' },
        { defaultUnit: 'token' }
    );
    assert.equal(balance.remaining, 499971987);
    assert.equal(balance.total, 500000000);
    assert.equal(balance.unit, 'token');
    assert.equal(balance.source, 'snapshot');
    assert.equal(usage.available, 499971987);
    assert.equal(usage.totalLeft, 500000000);
    // 没配 windows 映射就不造窗口行（前端会落到「可用 X」那套口径）
    assert.equal(usage.windows.length, 0);
});

test('parseBalanceSource：多窗口映射逐个读，读不到的窗口跳过', () => {
    const { usage } = parseBalanceSource(
        {
            hourly: { remaining: 90, total: 100 },
            weekly: { enabled: false, remaining: null, total: null },
            monthly: { remaining: 30, total: 60 }
        },
        {
            windows: [
                { group: 'quota', window: 'Hourly', remaining: 'hourly.remaining', total: 'hourly.total' },
                { group: 'quota', window: 'Weekly', remaining: 'weekly.remaining', total: 'weekly.total' },
                { group: 'quota', window: 'Monthly', remaining: 'monthly.remaining', total: 'monthly.total' }
            ]
        }
    );
    // Weekly 上游没开这个窗口（字段为 null）→ 不出这一行
    assert.deepEqual(usage.windows.map(row => row.window), ['Hourly', 'Monthly']);
    assert.equal(usage.windows[1].remainingPercent, 50);
});

test('parseBalanceSource：上游没给额度时返回 null（不是 0）', () => {
    const { usage, balance } = parseBalanceSource({ hourly: {} }, { remaining: 'hourly.remaining' });
    assert.equal(usage, null);
    assert.equal(balance, null);
});

test('parseBalanceSource：remaining 缺失但有已用与总量时按差值算剩余', () => {
    const { balance } = parseBalanceSource(
        { quota: { used: 40, total: 100 } },
        { remaining: 'quota.remaining', used: 'quota.used', total: 'quota.total' }
    );
    assert.equal(balance.remaining, 60);
    assert.equal(balance.total, 100);
});

/** 造一个假响应 */
function jsonResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return body;
        }
    };
}

test('createBalanceSource：读到读数并缓存（TTL 内不重复打）', async () => {
    let calls = 0;
    const source = createBalanceSource({
        accessId: 'deveco',
        config: {
            routing: {
                access: {
                    deveco: {
                        params: {
                            balanceUrl: 'http://127.0.0.1:14096/stats/quota',
                            balanceMap: { remaining: 'hourly.remaining', total: 'hourly.total' },
                            balanceUnit: 'token'
                        }
                    }
                }
            }
        },
        fetchImpl: async () => {
            calls += 1;
            return jsonResponse(200, { hourly: { remaining: 40, total: 100 } });
        }
    });
    const first = await source.read();
    assert.equal(first.balance.remaining, 40);
    assert.equal(first.balance.unit, 'token');
    const second = await source.read();
    assert.equal(calls, 1, 'TTL 内不该重复打上游');
    assert.equal(second.balance.remaining, 40);
    // last() 拿得到上一次的读数（快照是同步函数要用它）
    assert.equal(source.last().balance.remaining, 40);
});

test('createBalanceSource：上游失败返回 null 且不缓存（下次立刻重试）', async () => {
    let calls = 0;
    const source = createBalanceSource({
        accessId: 'deveco',
        config: {
            routing: {
                access: {
                    deveco: {
                        params: {
                            balanceUrl: 'http://127.0.0.1:14096/stats/quota',
                            balanceMap: { remaining: 'hourly.remaining' }
                        }
                    }
                }
            }
        },
        fetchImpl: async () => {
            calls += 1;
            throw new Error('ECONNREFUSED');
        }
    });
    const first = await source.read();
    assert.equal(first.balance, null);
    assert.equal(first.usage, null);
    const second = await source.read();
    assert.equal(calls, 2, '失败不缓存，应立刻重试');
});

test('createBalanceSource：没配 balanceUrl 就直接返回 null（不报错）', async () => {
    const source = createBalanceSource({
        accessId: 'deveco',
        config: { routing: { access: { deveco: { params: {} } } } },
        fetchImpl: async () => {
            throw new Error('不该被打');
        }
    });
    const result = await source.read();
    assert.equal(result.balance, null);
});
