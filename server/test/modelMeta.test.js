import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveModelGroup, normalizeModelId } from '../../shared/modelMeta.js';

test('归一化模型 id：大小写 / 点 / 下划线 / 渠道前缀统一抹平', () => {
    assert.equal(normalizeModelId('MiniMax-M3.1-Flash'), 'minimax-m3-1-flash');
    assert.equal(normalizeModelId('DeepSeek-V4.1_Flash'), 'deepseek-v4-1-flash');
    assert.equal(normalizeModelId('person-deepseek-v4-1-flash-261017'), 'deepseek-v4-1-flash-261017');
    assert.equal(normalizeModelId('BaiZhiCloud/monkeycode-basic/glm-5.3-flash'), 'glm-5-3-flash');
    assert.equal(normalizeModelId(''), '');
});

test('没配归类：知识库认得出就并入家族行（点号 / 大小写写法也一样归组）', () => {
    const deepseek = resolveModelGroup('catpaw', 'deepseek-v4.1-flash', {});
    assert.equal(deepseek.key, 'ds-v41f');
    assert.equal(deepseek.meta?.key, 'ds-v41f');
    // 大小写混写同一归属
    assert.equal(resolveModelGroup('lobsterai', 'MiniMax-M3.1-Flash', {}).key, 'mm-m31f');
    // 精确别名（渠道 API 名）也归家族行
    assert.equal(resolveModelGroup('quwork', 'deepseek-flash', {}).key, 'ds-v41f');
    // 前缀命中（-max 变体）跟家族行
    assert.equal(resolveModelGroup('trae', 'deepseek-v4-1-flash-max', {}).key, 'ds-v41f');
    // FlashX / -legal / -max 都是同一家族行（flashx 是高速档，不是独立型号）
    assert.equal(resolveModelGroup('autoclaw', 'glm-5.3-flashx-legal', {}).key, 'glm-53-flash');
    assert.equal(resolveModelGroup('tabbit', 'glm-5.3-flashx', {}).key, 'glm-53-flash');
    assert.equal(resolveModelGroup('trae', 'glm-5.3-flashx-max', {}).key, 'glm-53-flash');
    // MiniMax-M4 与其 -max 推理档位同一家族行
    const minimax4 = resolveModelGroup('trae', 'minimax-m4-max', {});
    assert.equal(minimax4.key, 'mm-m4');
    assert.equal(minimax4.meta?.version, 'MiniMax-M4');
});

test('Kimi-K3.2 系独立成行：不被 kimi-k3 前缀并进 Kimi-K3', () => {
    const flash = resolveModelGroup('lobsterai', 'kimi-k3.2-flash', {});
    assert.equal(flash.key, 'kimi-k32f');
    assert.equal(flash.meta?.version, 'Kimi-K3.2-Flash');
    assert.equal(flash.meta?.vendor, 'Kimi');
    // -max 推理档位同家族
    assert.equal(resolveModelGroup('trae', 'kimi-k3.2-flash-max', {}).key, 'kimi-k32f');
    // K3 本体仍归 Kimi-K3，不被新条目抢走
    assert.equal(resolveModelGroup('raccoon', 'kimi-k3', {}).key, 'kimi-k3');
});

test('Kimi Code 订阅官方 id 归一：k3 / k3.1-pro / kimi-for-coding 各归对应条目', () => {
    assert.equal(resolveModelGroup('kimi', 'k3.2-flash', {}).key, 'kimi-k32f');
    assert.equal(resolveModelGroup('kimi', 'k3', {}).key, 'kimi-k3');
    assert.equal(resolveModelGroup('kimi', 'k3-256k', {}).key, 'kimi-k3');
    assert.equal(resolveModelGroup('kimi', 'k3.1-pro', {}).key, 'kimi-k31');
    assert.equal(resolveModelGroup('kimi', 'k3.1-pro-highspeed', {}).key, 'kimi-k31');
    assert.equal(resolveModelGroup('kimi', 'kimi-for-coding', {}).key, 'kimi-k28p');
    assert.equal(resolveModelGroup('kimi', 'kimi-for-coding-highspeed', {}).key, 'kimi-k27c');
});

test('没配归类：知识库认不出才独立成行（行键 = 归一 id，meta 为 null）', () => {
    const orphan = resolveModelGroup('somechannel', 'totally-unknown-model-x', {});
    assert.equal(orphan.key, 'totally-unknown-model-x');
    assert.equal(orphan.meta, null);
});

test('已配精确条：优先于内置猜法，指到哪行归哪行', () => {
    const resolved = resolveModelGroup('catpaw', 'deepseek-v4.1-flash', { 'catpaw|deepseek-v4-1-flash': 'ds-v41f-1017' });
    assert.equal(resolved.key, 'ds-v41f-1017');
});

test('通配条：渠道没配精确条时生效，一条管所有渠道', () => {
    const resolved = resolveModelGroup('newchan', 'deepseek-v4.1-flash', { '*|deepseek-v4-1-flash': 'ds-v41f' });
    assert.equal(resolved.key, 'ds-v41f');
    // 精确条优先于通配条
    const exact = resolveModelGroup('newchan', 'deepseek-v4.1-flash', {
        '*|deepseek-v4-1-flash': 'ds-v41f',
        'newchan|deepseek-v4-1-flash': 'ds-v41f-1017'
    });
    assert.equal(exact.key, 'ds-v41f-1017');
});

test('显式压回独立行：值写模型自己的归一 id，知识库认得出也不再归家族行（独立编排兜底手段）', () => {
    const resolved = resolveModelGroup('qwenwork', 'qwen-3-7-max', { 'qwenwork|qwen-3-7-max': 'qwen-3-7-max' });
    assert.equal(resolved.key, 'qwen-3-7-max');
    // 值不是条目键 = 独立行只认条目键精确命中，meta 如实为 null
    assert.equal(resolved.meta, null);
});

test('渠道名大小写不敏感：映射键归一小写渠道，命中不受渠道写法影响', () => {
    const resolved = resolveModelGroup('CatPaw', 'deepseek-v4.1-flash', { 'catpaw|deepseek-v4-1-flash': 'ds-v41f' });
    assert.equal(resolved.key, 'ds-v41f');
});

test('复合 provider（accessId::channelId）先还原裸渠道 id，再命中精确归类条', () => {
    const aliases = { 'raccoon|deepseek-v4-1-flash': 'ds-v41f-1017' };
    // 池成员的 provider 是复合键，精确归类条按裸渠道 id 存
    const composite = resolveModelGroup('agent2api::raccoon', 'deepseek-v4.1-flash', aliases);
    assert.equal(composite.key, 'ds-v41f-1017');
    // 大小写混写同样还原后再小写
    assert.equal(resolveModelGroup('Agent2API::Raccoon', 'deepseek-v4.1-flash', aliases).key, 'ds-v41f-1017');
    // 裸 provider 行为不变，仍命中同一条
    assert.equal(resolveModelGroup('raccoon', 'deepseek-v4.1-flash', aliases).key, 'ds-v41f-1017');
    // 复合键没配精确条时仍走知识库兜底，不因复合键断掉默认归组
    assert.equal(resolveModelGroup('agent2api::raccoon', 'deepseek-v4.1-flash', {}).key, 'ds-v41f');
});

test('复合 provider 下精确条优先于 *|模型 通配条', () => {
    const aliases = {
        '*|deepseek-v4-1-flash': 'ds-v41f',
        'raccoon|deepseek-v4-1-flash': 'ds-v41f-1017'
    };
    const resolved = resolveModelGroup('agent2api::raccoon', 'deepseek-v4.1-flash', aliases);
    assert.equal(resolved.key, 'ds-v41f-1017');
});

test('provider 为空或带 :: 但不合法时不抛错，按没配精确条兜底', () => {
    const aliases = { 'raccoon|deepseek-v4-1-flash': 'ds-v41f-1017' };
    assert.doesNotThrow(() => resolveModelGroup('', 'totally-unknown-model-x', aliases));
    assert.doesNotThrow(() => resolveModelGroup(undefined, 'totally-unknown-model-x', aliases));
    assert.doesNotThrow(() => resolveModelGroup('::', 'totally-unknown-model-x', aliases));
    assert.doesNotThrow(() => resolveModelGroup('agent2api::', 'totally-unknown-model-x', aliases));
    // 还原后渠道为空 / 是残缺复合键 → 不命中精确条，按知识库兜底独立成行
    assert.equal(resolveModelGroup('::', 'totally-unknown-model-x', aliases).key, 'totally-unknown-model-x');
    assert.equal(resolveModelGroup('agent2api::', 'totally-unknown-model-x', aliases).key, 'totally-unknown-model-x');
});
