import test from 'node:test';
import assert from 'node:assert/strict';
import { channelFamiliesOf, familyKeyOf, matchesProviderName } from '../../shared/channelFamily.js';

/** 帮手：族表 → 「族键=成员」的可读清单，断言用 */
function dump(families) {
    return [...families.entries()].map(([key, members]) => `${key}=${members.join('+')}`).sort().join(' | ');
}

test('带 -plugin / -cn 后缀且主渠道存在 → 归入主渠道族', () => {
    const families = channelFamiliesOf(['raccoon', 'raccoon-plugin', 'officeace', 'officeace-plugin', 'trae', 'trae-cn', 'autoclaw']);
    assert.equal(dump(families), [
        'autoclaw=autoclaw',
        'officeace=officeace+officeace-plugin',
        'raccoon=raccoon+raccoon-plugin',
        'trae=trae+trae-cn'
    ].join(' | '));
});

test('主渠道不存在 → 带后缀条目独立，不误并', () => {
    const families = channelFamiliesOf(['foo-plugin', 'bar-cn']);
    assert.equal(dump(families), 'bar-cn=bar-cn | foo-plugin=foo-plugin');
});

test('-intl 等其他后缀不参与名称亲和；显式登记的 AutoClaw 例外', () => {
    const families = channelFamiliesOf(['autoclaw', 'autoclaw-intl', 'qoder-intl']);
    assert.equal(dump(families), 'autoclaw=autoclaw+autoclaw-intl | qoder-intl=qoder-intl');
});

test('显式同上游：主渠道不存在时，登记过的成员保持独立成族', () => {
    const families = channelFamiliesOf(['autoclaw-intl']);
    assert.equal(dump(families), 'autoclaw-intl=autoclaw-intl');
    assert.equal(familyKeyOf('autoclaw-intl', families), 'autoclaw-intl');
});

test('叠后缀（base 自己带后缀）只认一层：foo-plugin-cn 不归 foo 也不归 foo-plugin', () => {
    const families = channelFamiliesOf(['foo', 'foo-plugin', 'foo-plugin-cn']);
    assert.equal(dump(families), 'foo-plugin-cn=foo-plugin-cn | foo=foo+foo-plugin');
});

test('大小写不敏感：Foo-PLUGIN 归入 foo', () => {
    const families = channelFamiliesOf(['foo', 'Foo-PLUGIN']);
    assert.equal(dump(families), 'foo=Foo-PLUGIN+foo');
});

test('重复 / 空白 / 空值输入归一', () => {
    const families = channelFamiliesOf(['foo', ' foo ', '', 'foo-plugin', null]);
    assert.equal(dump(families), 'foo=foo+foo-plugin');
});

test('familyKeyOf：族内成员返回族键，独立渠道原样返回', () => {
    const families = channelFamiliesOf(['raccoon', 'raccoon-plugin', 'trae', 'trae-cn']);
    assert.equal(familyKeyOf('raccoon-plugin', families), 'raccoon');
    assert.equal(familyKeyOf('trae-cn', families), 'trae');
    assert.equal(familyKeyOf('raccoon', families), 'raccoon');
    assert.equal(familyKeyOf('autoclaw', families), 'autoclaw');
    assert.equal(familyKeyOf('', families), '');
    // base 不在清单里：带后缀条目独立成族，族键就是它自己
    const orphan = channelFamiliesOf(['raccoon-plugin']);
    assert.equal(familyKeyOf('raccoon-plugin', orphan), 'raccoon-plugin');
});

test('familyKeyOf：族表缺失 / 空表时原样返回（判族未初始化不拦路）', () => {
    assert.equal(familyKeyOf('raccoon-plugin', new Map()), 'raccoon-plugin');
    assert.equal(familyKeyOf('raccoon-plugin', null), 'raccoon-plugin');
});

test('显示名桥接：插件 id 与主渠道 id 命名完全不同构也归族（doubao-work vs doubaowork）', () => {
    // 实况：doubao-work 是插件包条目（label 豆包工作 · Magpie），doubaowork 是内置主渠道
    //（label 豆包工作）——id 无后缀关系，靠 label 去 Magpie 后缀后相同归族
    const labels = new Map([
        ['doubaowork', '豆包工作'],
        ['doubao-work', '豆包工作 · Magpie'],
        ['raccoon', '小浣熊'],
        ['raccoon-plugin', '商汤小浣熊 · Magpie']
    ]);
    const families = channelFamiliesOf(['doubaowork', 'doubao-work', 'raccoon', 'raccoon-plugin'], { labels });
    assert.equal(dump(families), [
        'doubaowork=doubao-work+doubaowork',
        'raccoon=raccoon+raccoon-plugin'
    ].join(' | '));
    assert.equal(familyKeyOf('doubao-work', families), 'doubaowork');
    assert.equal(familyKeyOf('doubaowork', families), 'doubaowork');
});

test('显示名桥接：label 不同名的不误并（商汤日日新 vs 小浣熊）', () => {
    const labels = new Map([
        ['custom-0495a81e3d68', '商汤日日新'],
        ['raccoon', '小浣熊'],
        ['raccoon-plugin', '商汤小浣熊 · Magpie']
    ]);
    const families = channelFamiliesOf(['custom-0495a81e3d68', 'raccoon', 'raccoon-plugin'], { labels });
    // raccoon 与 raccoon-plugin 靠后缀规则归族；商汤日日新 label 不同，独立
    assert.equal(familyKeyOf('custom-0495a81e3d68', families), 'custom-0495a81e3d68');
    assert.equal(familyKeyOf('raccoon-plugin', families), 'raccoon');
});

test('插件包分组的族键已被别的分组并走：跟到现有族，不抛 TypeError', () => {
    // ① 先把 b 并进 a；② 的分组又以 b 为族键（b 已不是族键）——旧实现 families.get(b) 为
    // undefined，push 直接抛 TypeError（已复现）。现在跟到 b 所属的族 a。
    const families = channelFamiliesOf(['a', 'b', 'c-plugin'], {
        pluginGroups: [['a', 'b'], ['b', 'c-plugin']]
    });
    assert.equal(dump(families), 'a=a+b+c-plugin');
});

test('名称亲和精确匹配 base：base 不存在时不被前缀渠道吞并', () => {
    // 「base 不存在的带后缀条目独立成族」：foo 不存在，foobar 不能被当成 foo 的族
    assert.equal(dump(channelFamiliesOf(['foobar', 'foo-plugin'])), 'foo-plugin=foo-plugin | foobar=foobar');
    assert.equal(dump(channelFamiliesOf(['traexyz', 'trae-cn'])), 'trae-cn=trae-cn | traexyz=traexyz');
});

test('matchesProviderName：名单写基名也能覆盖只剩插件条目的渠道', () => {
    // 实见：池里只有 zcode-plugin，没有 zcode 主条目；按判族规则它独立成族，
    // 直接比族键会让 routing.candidateProviders=['zcode'] 匹配不到它。
    assert.equal(matchesProviderName('zcode-plugin', ['zcode']), true, '剥 -plugin 比基名');
    assert.equal(matchesProviderName('trae-cn', ['trae']), true, '剥 -cn 比基名');
    assert.equal(matchesProviderName('ZCode-PLUGIN', ['zcode']), true, '大小写不敏感');
    assert.equal(matchesProviderName('zcode-plugin', ['zcode-plugin']), true, '精确命中');
    assert.equal(matchesProviderName('zcode', ['zcode']), true);
    assert.equal(matchesProviderName('raccoon', ['zcode']), false, '无关渠道不牵连');
    assert.equal(matchesProviderName('zcode-plugin', []), false, '空名单全 false');
    assert.equal(matchesProviderName('', ['zcode']), false, '空 id 不命中');
});

test('matchesProviderName：有族表时按族键命中', () => {
    const families = channelFamiliesOf(['raccoon', 'raccoon-plugin']);
    assert.equal(matchesProviderName('raccoon-plugin', ['raccoon'], families), true);
    assert.equal(matchesProviderName('other', ['raccoon'], families), false);
});
