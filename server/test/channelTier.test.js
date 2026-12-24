import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChannelTierGate, normalizeTierList, TIER_NORMAL, TIER_CANDIDATE, TIER_BACKUP } from '../../shared/channelTier.js';

/**
 * 渠道梯队判据（shared/channelTier.js）：正常 → 候选 → 备选。
 *
 * 关键口径：
 * - 名单顺序 = 梯队内优先级（靠前先上场），归一化必须保序；
 * - 命中规则与渠道族同一份（写 'zcode' 覆盖 'zcode-plugin'，写基名兜住只剩插件条目的渠道）；
 * - 两份名单同时命中时按梯队靠前算（候选优先）。
 */

test('梯队判据：没配名单的渠道都算正常梯队', () => {
    const gate = buildChannelTierGate({});
    assert.equal(gate.tierOf('zcode'), TIER_NORMAL);
    assert.equal(gate.weightOf('zcode'), 0);
    assert.equal(gate.rankOf('zcode'), 0);
    assert.equal(gate.hasCandidate, false);
    assert.equal(gate.hasBackup, false);
});

test('梯队判据：候选名单命中即第二梯队，位次按名单顺序', () => {
    const gate = buildChannelTierGate({
        candidateProviders: ['zcode', 'custom-aaa'],
        backupProviders: ['custom-bbb']
    });
    assert.equal(gate.tierOf('zcode'), TIER_CANDIDATE);
    assert.equal(gate.rankOf('zcode'), 1, '候选名单第一条 = 位次 1');
    assert.equal(gate.rankOf('custom-aaa'), 2, '候选名单第二条 = 位次 2');
    assert.equal(gate.weightOf('zcode'), 1);
});

test('梯队判据：备选名单命中即第三梯队', () => {
    const gate = buildChannelTierGate({
        candidateProviders: ['zcode'],
        backupProviders: ['custom-bbb', 'custom-ccc']
    });
    assert.equal(gate.tierOf('custom-bbb'), TIER_BACKUP);
    assert.equal(gate.rankOf('custom-bbb'), 1);
    assert.equal(gate.rankOf('custom-ccc'), 2);
    assert.equal(gate.weightOf('custom-bbb'), 2);
});

test('梯队判据：两份名单同时命中时按候选算（梯队靠前优先）', () => {
    const gate = buildChannelTierGate({
        candidateProviders: ['zcode'],
        backupProviders: ['zcode']
    });
    assert.equal(gate.tierOf('zcode'), TIER_CANDIDATE, '同一渠道写进两份名单时按候选梯队算');
    assert.equal(gate.rankOf('zcode'), 1);
});

test('梯队判据：名单写基名能覆盖插件条目（与渠道族同一份命中规则）', () => {
    // 池里只剩 zcode-plugin 时，按族键比会匹配不到；名单写 'zcode' 仍要命中
    const gate = buildChannelTierGate({ candidateProviders: ['zcode'] });
    assert.equal(gate.tierOf('zcode-plugin'), TIER_CANDIDATE);
    assert.equal(gate.tierOf('zcode-cn'), TIER_CANDIDATE);
});

test('梯队判据：家族名命中时整个族成员都算同一梯队', () => {
    // 族表：zcode 与 zcode-plugin 同族
    const familyMap = new Map([['zcode', ['zcode', 'zcode-plugin']]]);
    const gate = buildChannelTierGate({ candidateProviders: ['zcode'], familyMap });
    assert.equal(gate.tierOf('zcode'), TIER_CANDIDATE);
    assert.equal(gate.tierOf('zcode-plugin'), TIER_CANDIDATE);
    assert.equal(gate.rankOf('zcode-plugin'), 1, '族成员与族键共享同一个位次');
});

test('梯队判据：不在任何名单里的渠道不受影响', () => {
    const gate = buildChannelTierGate({
        candidateProviders: ['zcode'],
        backupProviders: ['custom-bbb']
    });
    assert.equal(gate.tierOf('raccoon'), TIER_NORMAL);
    assert.equal(gate.rankOf('raccoon'), 0);
});

test('名单归一：小写去重去空，且保留原顺序', () => {
    const list = normalizeTierList([' ZCode ', 'zcode', 'ZCODE-PLUGIN', '', 'custom-a', 'zcode']);
    assert.deepEqual(list, ['zcode', 'zcode-plugin', 'custom-a'], '去重去空且不丢顺序');
});

test('名单归一：非数组回空数组', () => {
    assert.deepEqual(normalizeTierList('not-an-array'), []);
    assert.deepEqual(normalizeTierList(null), []);
    assert.deepEqual(normalizeTierList(undefined), []);
});
