import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChannelOrderRows } from '../src/channelRank.js';
import { channelFamiliesOf, familyKeyOf } from '../../shared/channelFamily.js';

test('buildChannelOrderRows：调用数降序编 1 起的顺位', () => {
    const rows = buildChannelOrderRows([
        { provider: 'trae', requests: 100, tokens: 10 },
        { provider: 'qwenwork', requests: 300, tokens: 5 },
        { provider: 'codearts', requests: 200, tokens: 20 }
    ]);
    assert.deepEqual(rows.map(row => [row.provider, row.sortNo]), [
        ['qwenwork', 1],
        ['codearts', 2],
        ['trae', 3]
    ]);
});

test('buildChannelOrderRows：同调用数按 token 降序，再按官方顺序，最后按渠道名', () => {
    const rows = buildChannelOrderRows([
        { provider: 'b', requests: 10, tokens: 100, officialRank: 5 },
        { provider: 'a', requests: 10, tokens: 100, officialRank: 5 },
        { provider: 'c', requests: 10, tokens: 100, officialRank: 1 },
        { provider: 'd', requests: 10, tokens: 500, officialRank: 9 }
    ]);
    assert.deepEqual(rows.map(row => row.provider), ['d', 'c', 'a', 'b']);
});

test('buildChannelOrderRows：没调用的渠道排在后面，仍按官方顺序', () => {
    const rows = buildChannelOrderRows([
        { provider: 'never-2', requests: 0, tokens: 0, officialRank: 4 },
        { provider: 'used', requests: 5, tokens: 0, officialRank: 9 },
        { provider: 'never-1', requests: 0, tokens: 0, officialRank: 2 }
    ]);
    assert.deepEqual(rows.map(row => row.provider), ['used', 'never-1', 'never-2']);
});

test('buildChannelOrderRows：同渠道重复条目合并计数，空渠道丢弃', () => {
    const rows = buildChannelOrderRows([
        { provider: 'p', requests: 3, tokens: 1 },
        { provider: 'p', requests: 4, tokens: 2 },
        { provider: '', requests: 99, tokens: 99 }
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].requests, 7);
    assert.equal(rows[0].tokens, 3);
});

test('buildChannelOrderRows：负数与非法数按 0 计，不出现负顺位', () => {
    const rows = buildChannelOrderRows([
        { provider: 'p1', requests: -5, tokens: 'abc' },
        { provider: 'p2', requests: 2, tokens: 1 }
    ]);
    assert.equal(rows[0].provider, 'p2');
    assert.equal(rows[1].requests, 0);
    assert.equal(rows[1].tokens, 0);
    assert.equal(rows[1].sortNo, 2);
});

test('buildChannelOrderRows：空输入返回空数组', () => {
    assert.deepEqual(buildChannelOrderRows([]), []);
    assert.deepEqual(buildChannelOrderRows(null), []);
});

/**
 * 官方顺序缺省（registry 传 officialRank: null）必须垫底。
 * 原来直接 Number(null) === 0 且 isFinite(0) 为真，缺省变成「官方第 0 名」，
 * 在调用数 / token 都相同的平局里插到最前面。
 */
test('buildChannelOrderRows：官方顺序缺省（null）按垫底算，不插队', () => {
    const rows = buildChannelOrderRows([
        { provider: 'ranked', requests: 0, tokens: 0, officialRank: 5 },
        { provider: 'missing', requests: 0, tokens: 0, officialRank: null },
        { provider: 'last', requests: 0, tokens: 0, officialRank: 9 }
    ]);
    assert.deepEqual(rows.map(row => row.provider), ['ranked', 'last', 'missing']);
});

test('buildChannelOrderRows：族内成员一个缺省官方顺序，不把整族的顺序拉成缺省', () => {
    const rows = buildChannelOrderRows([
        { provider: 'fam', requests: 0, tokens: 0, officialRank: 5 },
        { provider: 'fam', requests: 0, tokens: 0, officialRank: null }
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].provider, 'fam');
});

test('渠道排序按族聚合：插件条目调用数合计进族行，独立渠道不变', () => {
    const families = channelFamiliesOf(['raccoon', 'raccoon-plugin', 'autoclaw']);
    const fam = (id) => familyKeyOf(id, families);
    const rows = buildChannelOrderRows([
        { provider: 'raccoon', requests: 100, tokens: 10 },
        { provider: 'raccoon-plugin', requests: 60, tokens: 5 },
        { provider: 'autoclaw', requests: 120, tokens: 20 }
    ], fam);
    // raccoon 族 160 次 > autoclaw 120 次
    assert.deepEqual(rows.map(row => row.provider), ['raccoon', 'autoclaw']);
    assert.equal(rows[0].requests, 160);
    assert.equal(rows[0].tokens, 15);
    assert.deepEqual(rows.map(row => row.sortNo), [1, 2]);
    // 族行只出现一次（成员不单列）
    assert.equal(rows.filter(row => row.provider.includes('raccoon')).length, 1);
});

test('渠道排序不传族函数时行为与改造前一致', () => {
    const rows = buildChannelOrderRows([
        { provider: 'raccoon', requests: 100 },
        { provider: 'raccoon-plugin', requests: 60 }
    ]);
    assert.deepEqual(rows.map(row => row.provider), ['raccoon', 'raccoon-plugin']);
});
