import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProviderAliases } from '../src/channelHistory.js';

/**
 * 历史渠道别名：删了主条目、只剩插件条目后，账本 / 报表里的旧 id 要并到存活 id。
 * 口径见 channelHistory.js 模块头 —— 只并「不存在的 id」，歧义不猜，存活渠道永不改归属。
 */

test('主条目删了只剩插件条目：officeace 并到 officeace-plugin', () => {
    const aliases = resolveProviderAliases(
        ['officeace-plugin', 'autoclaw'],
        ['officeace', 'officeace-plugin', 'autoclaw']
    );
    assert.equal(aliases.get('officeace'), 'officeace-plugin');
    // 存活 id 永不改归属；没关系的渠道不动
    assert.equal(aliases.has('officeace-plugin'), false);
    assert.equal(aliases.has('autoclaw'), false);
});

test('判族后缀同样覆盖 -cn：foo 并到 foo-cn', () => {
    const aliases = resolveProviderAliases(['foo-cn'], ['foo']);
    assert.equal(aliases.get('foo'), 'foo-cn');
});

test('中划线 / 下划线归一相同：doubao-work 并到 doubaowork', () => {
    const aliases = resolveProviderAliases(['doubaowork'], ['doubao-work']);
    assert.equal(aliases.get('doubao-work'), 'doubaowork');
});

test('主条目与插件条目都还活着 → 历史 id 就是存活 id，不归并', () => {
    const aliases = resolveProviderAliases(['officeace', 'officeace-plugin'], ['officeace']);
    assert.equal(aliases.size, 0);
});

test('歧义：一个历史 id 对得上多个存活渠道 → 放弃归并', () => {
    const aliases = resolveProviderAliases(['foo-plugin', 'foo-cn'], ['foo']);
    assert.equal(aliases.size, 0);
});

test('没有确定关系不归并（qwen 不会被并进 qwenwork）', () => {
    const aliases = resolveProviderAliases(['qwenwork'], ['qwen']);
    assert.equal(aliases.size, 0);
});

test('空值 / 重复输入先归一', () => {
    const aliases = resolveProviderAliases(
        [' officeace-plugin ', 'officeace-plugin', null, ''],
        ['officeace', 'officeace', '', null]
    );
    assert.deepEqual([...aliases.entries()], [['officeace', 'officeace-plugin']]);
});
test('historyMembersByFamily：按族键把历史 id 归到所属族下', async () => {
    const { historyMembersByFamily } = await import('../src/channelHistory.js');
    const aliases = new Map([
        ['officeace', 'officeace-plugin'],
        ['raccoon', 'raccoon-plugin'],
        ['doubao-work', 'doubaowork']
    ]);
    // 族键 = 族内主渠道 id（这里都是单成员族，族键就是自己）
    const grouped = historyMembersByFamily(aliases, (id) => id);
    assert.deepEqual([...grouped.entries()].sort(), [
        ['doubaowork', ['doubao-work']],
        ['officeace-plugin', ['officeace']],
        ['raccoon-plugin', ['raccoon']]
    ]);

    // 族键映射存在时按族键归拢（多成员族：插件条目并回主渠道）
    const byFamily = historyMembersByFamily(aliases, (id) => (id === 'officeace-plugin' ? 'officeace' : id));
    assert.deepEqual([...byFamily.entries()].sort(), [
        ['doubaowork', ['doubao-work']],
        ['officeace', ['officeace']],
        ['raccoon-plugin', ['raccoon']]
    ]);

    // 空表 / 非 Map 输入不抛错
    assert.equal(historyMembersByFamily(new Map(), (id) => id).size, 0);
    assert.equal(historyMembersByFamily(null, (id) => id).size, 0);
});
