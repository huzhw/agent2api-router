import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPublicModelIdentity, FALLBACK_PUBLIC_MODEL_ID } from '../src/publicModelIdentity.js';

/**
 * 对外模型自动拼装回归（2026-12-13）：
 * 池成员 → 归族（resolveModelGroup）→ flash 过滤 → token 去重 → 按家族键排序拼 id 与名字。
 * 口径：flash 判定看版本名含 flash；快照后缀（-1017）剥掉合并；旗舰档默认不拼。
 */

test('flash 档拼 id：快照变体去重，旗舰 kimi-k3 默认不拼', () => {
    const members = [
        { provider: 'agent2api::raccoon', model: 'deepseek-v4.1-flash' },
        { provider: 'agent2api::raccoon', model: 'deepseek-v4.1-flash-1017' },
        { provider: 'agent2api::raccoon', model: 'deepseek-v4.1-flash-max' },
        { provider: 'agent2api::raccoon', model: 'glm-5.3-flash' },
        { provider: 'agent2api::raccoon', model: 'glm-5.3-flash-max' },
        { provider: 'agent2api::raccoon', model: 'minimax-m3.1-flash' },
        { provider: 'agent2api::raccoon', model: 'minimax-m3.1-flash-max' },
        { provider: 'agent2api::raccoon', model: 'kimi-k3' }
    ];
    const auto = buildPublicModelIdentity(members, { aliases: {} });
    assert.equal(auto.id, 'A2A-deepseek4.1f+glm5.3f+minimax3.1f-pool');
    assert.equal(auto.name, 'DeepSeek V4.1 Flash + GLM 5.3 Flash + MiniMax M3.1 Flash');
    assert.equal(auto.omitted, 0);
    assert.deepEqual(auto.families.map(item => item.token), ['deepseek4.1f', 'glm5.3f', 'minimax3.1f']);
});

test('旗舰开关打开：kimi-k3 以 kimi3 拼进 id，名字带 Kimi K3', () => {
    const members = [
        { provider: 'agent2api::raccoon', model: 'glm-5.3-flash' },
        { provider: 'agent2api::raccoon', model: 'kimi-k3' }
    ];
    const auto = buildPublicModelIdentity(members, { aliases: {}, includeFlagship: true });
    assert.equal(auto.id, 'A2A-glm5.3f+kimi3-pool');
    assert.deepEqual(auto.families.map(item => item.token), ['glm5.3f', 'kimi3']);
    assert.equal(auto.families[1].name, 'Kimi K3');
});

test('空池：回落 A2A-pool，名字留空', () => {
    const auto = buildPublicModelIdentity([]);
    assert.equal(auto.id, FALLBACK_PUBLIC_MODEL_ID);
    assert.equal(auto.name, '');
    assert.equal(auto.families.length, 0);
    assert.equal(auto.omitted, 0);
});

test('知识库认不出的模型：按清洗后的模型 id 拼 token', () => {
    const auto = buildPublicModelIdentity([{ provider: 'x', model: 'Foo_2.0 Flash' }]);
    assert.equal(auto.id, 'A2A-foo2.0flash-pool');
    assert.equal(auto.name, 'Foo_2.0 Flash');
});

test('家族超过 8 个：按家族键截断并回报省略数', () => {
    const members = [];
    for (let i = 1; i <= 10; i += 1) {
        members.push({ provider: 'x', model: `model${i}-2.${i}-flash` });
    }
    const auto = buildPublicModelIdentity(members);
    assert.equal(auto.families.length, 8);
    assert.equal(auto.omitted, 2);
    assert.equal(auto.id.endsWith('-pool'), true);
});

test('显示名剥快照段：池里只有 1017 快照也显示成基础版本名，版本号本身不误伤', () => {
    // 池里只挂了 1017 快照（基础版不在池里）：名字也不能带 1017
    const snapshotOnly = buildPublicModelIdentity([
        { provider: 'agent2api::raccoon', model: 'deepseek-v4.1-flash-1017' }
    ]);
    assert.equal(snapshotOnly.families[0].name, 'DeepSeek V4.1 Flash');
    // 版本号本身就是末尾数字段（GLM-5 / MiniMax-M3.1）：不能被当成快照剥掉
    const plainVersion = buildPublicModelIdentity([
        { provider: 'agent2api::raccoon', model: 'minimax-m3.1-flash' }
    ]);
    assert.equal(plainVersion.families[0].name, 'MiniMax M3.1 Flash');
});
