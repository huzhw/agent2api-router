import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupChannelMeta, isSuspectModel } from '../../shared/channelMeta.js';
import { lookupRouteVerdict } from '../../shared/routeMeta.js';

test('渠道族继承：插件条目回落主渠道的定性条目（同一对象）', () => {
    assert.equal(lookupChannelMeta('raccoon-plugin'), lookupChannelMeta('raccoon'));
    assert.equal(lookupChannelMeta('officeace-plugin'), lookupChannelMeta('officeace'));
    assert.equal(lookupChannelMeta('trae-cn'), lookupChannelMeta('trae'));
    assert.equal(lookupChannelMeta('codearts-plugin'), lookupChannelMeta('codearts'));
});

test('渠道族继承：zcode-plugin 回落 zcode（智谱 ZCode 官方客户端）', () => {
    const meta = lookupChannelMeta('zcode-plugin');
    assert.equal(meta?.label, '官方客户端');
    assert.equal(meta?.relay, 'official');
    assert.equal(meta?.upstream, 'direct');
});

test('渠道族继承：主渠道不在知识库的带后缀条目照旧返回 null，不误挂', () => {
    assert.equal(lookupChannelMeta('foo-plugin'), null);
    assert.equal(lookupChannelMeta('bar-cn'), null);
    assert.equal(lookupChannelMeta(''), null);
});

test('渠道族继承：主渠道自有条目优先，不吃后缀回落', () => {
    assert.equal(lookupChannelMeta('raccoon')?.label, '消费端转API');
    assert.equal(lookupChannelMeta('kuku')?.label, '黑箱');
});

test('权重来源：zcode-plugin 的 GLM 模型按官转判定，官方性不扣分', () => {
    const verdict = lookupRouteVerdict('zcode-plugin', 'glm-5.4');
    assert.equal(verdict.verdict, 'direct');
    assert.equal(verdict.source, 'channel');
});

test('权重来源：trae-cn 继承 trae 的转售定性（-10% 档，不是未收录）', () => {
    const verdict = lookupRouteVerdict('trae-cn', 'glm-5.3-flash-max');
    assert.equal(verdict.verdict, 'resale');
    assert.notEqual(verdict.reason, '渠道未收录');
});

test('权重来源：存疑模型清单随族继承（suspectModels 跟主渠道走）', () => {
    const channel = lookupChannelMeta('minimax-code');
    assert.equal(isSuspectModel(channel, 'kimi-k3'), true);
    assert.equal(isSuspectModel(channel, 'minimax-m3.1-flash'), false);
});
