import test from 'node:test';
import assert from 'node:assert/strict';
import {
    channelKeyOf,
    splitChannelKey,
    isCompositeChannelKey,
    isValidAccessId,
    isValidChannelId,
    accessIdOf,
    channelIdOf,
    rawChannelIdOf
} from '../../shared/accessKey.js';

test('复合键往返：接入与渠道两段都能拆回原值', () => {
    assert.equal(channelKeyOf('agent2api', 'raccoon'), 'agent2api::raccoon');
    assert.deepEqual(splitChannelKey('agent2api::raccoon'), { accessId: 'agent2api', channelId: 'raccoon' });
    assert.equal(accessIdOf('agent2api::raccoon'), 'agent2api');
    assert.equal(channelIdOf('agent2api::raccoon'), 'raccoon');
});

test('旧裸渠道键：接入段为空、整串当渠道，迁移代码据此映射回 agent2api', () => {
    assert.deepEqual(splitChannelKey('raccoon'), { accessId: '', channelId: 'raccoon' });
    assert.equal(isCompositeChannelKey('raccoon'), false);
    assert.equal(accessIdOf('raccoon'), '');
    assert.equal(channelIdOf('raccoon'), 'raccoon');
});

test('渠道 id 里再出现分隔符：只按第一次拆分，后半段归渠道', () => {
    assert.deepEqual(splitChannelKey('a2a::weird::name'), { accessId: 'a2a', channelId: 'weird::name' });
});

test('接入 id 非法：大写 / 中文 / 空 / 特殊符号都拒绝', () => {
    assert.equal(isValidAccessId('agent2api'), true);
    assert.equal(isValidAccessId('a2a_1'), true);
    assert.equal(isValidAccessId('Agent2API'), false);
    assert.equal(isValidAccessId('接入'), false);
    assert.equal(isValidAccessId(''), false);
    assert.equal(isValidAccessId('a:b'), false);
});

test('渠道 id 非法：空 / 含分隔符都拒绝', () => {
    assert.equal(isValidChannelId('raccoon'), true);
    assert.equal(isValidChannelId('trae-cn'), true);
    assert.equal(isValidChannelId(''), false);
    assert.equal(isValidChannelId('   '), false);
    assert.equal(isValidChannelId('a::b'), false);
});

test('rawChannelIdOf：复合键剥前缀，裸键原样，空值不把 undefined 带进查表', () => {
    assert.equal(rawChannelIdOf('agent2api::raccoon'), 'raccoon');
    assert.equal(rawChannelIdOf('raccoon'), 'raccoon');
    assert.equal(rawChannelIdOf(''), '');
    assert.equal(rawChannelIdOf(null), '');
    assert.equal(rawChannelIdOf(undefined), '');
});

test('拼键时任一段非法直接抛错，不生成半截键', () => {
    assert.throws(() => channelKeyOf('Agent2API', 'raccoon'), /接入 id 不合法/);
    assert.throws(() => channelKeyOf('agent2api', ''), /渠道 id 不合法/);
    assert.throws(() => channelKeyOf('agent2api', 'a::b'), /渠道 id 不合法/);
});
