import test from 'node:test';
import assert from 'node:assert/strict';
import {
    providerBaseKey,
    resolveSkipFamilies,
    isProviderSkipped,
    buildCheckinScope
} from '../../shared/checkinScope.js';
import { channelFamiliesOf, familyKeyOf } from '../../shared/channelFamily.js';

/**
 * 签到范围：哪些渠道不参与每日签到（ZCode 没有每日福利可领，每天点只是白挨拒绝）。
 * 判据按渠道族 + 同源基名两档，前后端（后端过滤 / 页面标记）同一份。
 */

/** 测试用族表：trae 族含 trae-cn；zcode-plugin 独立成族 */
function families() {
    return channelFamiliesOf(['trae', 'trae-cn', 'codearts', 'codearts-plugin', 'zcode-plugin', 'autoclaw']);
}

/** 单参族键函数（与服务端注入的 familyKeyOf 同形） */
function familyOf(id) {
    return familyKeyOf(id, families());
}

test('同源基名：去掉 -plugin / -cn 后缀并归一', () => {
    assert.equal(providerBaseKey('zcode-plugin'), 'zcode');
    assert.equal(providerBaseKey('trae-cn'), 'trae');
    assert.equal(providerBaseKey('doubao-work'), 'doubaowork');
    assert.equal(providerBaseKey('minimax-code'), 'minimaxcode');
    assert.equal(providerBaseKey(''), '');
    assert.equal(providerBaseKey(null), '');
});

test('排除名单归一：原样 id 与族键都收进来', () => {
    const keys = resolveSkipFamilies(['zcode-plugin', 'trae-cn', ''], familyOf);
    assert.ok(keys.has('zcode-plugin'));
    assert.ok(keys.has('trae-cn'));
    assert.ok(keys.has('trae'));
    assert.equal(keys.has(''), false);
});

test('排除判定：写渠道 id 命中自己，写主渠道带上插件条目', () => {
    // zcode-plugin 独立成族：写它自己命中
    assert.equal(isProviderSkipped('zcode-plugin', resolveSkipFamilies(['zcode-plugin'], familyOf), familyOf), true);
    // 写 trae：trae-cn 同族，一起排除
    assert.equal(isProviderSkipped('trae-cn', resolveSkipFamilies(['trae'], familyOf), familyOf), true);
    // 写 trae-cn：族键归一后也带上 trae
    assert.equal(isProviderSkipped('trae', resolveSkipFamilies(['trae-cn'], familyOf), familyOf), true);
    // codearts / codearts-plugin 同族
    assert.equal(isProviderSkipped('codearts-plugin', resolveSkipFamilies(['codearts'], familyOf), familyOf), true);
});

test('排除判定：写 zcode 也能命中 zcode-plugin（同源基名兜底，族表没建也能用）', () => {
    const keys = resolveSkipFamilies(['zcode'], null);
    assert.equal(isProviderSkipped('zcode-plugin', keys, null), true);
    assert.equal(isProviderSkipped('zcode', keys, null), true);
});

test('排除判定：不同上游不误伤，空名单不拦路', () => {
    const keys = resolveSkipFamilies(['zcode-plugin'], familyOf);
    assert.equal(isProviderSkipped('autoclaw', keys, familyOf), false);
    assert.equal(isProviderSkipped('trae', keys, familyOf), false);
    assert.equal(isProviderSkipped('trae', resolveSkipFamilies([], familyOf), familyOf), false);
    assert.equal(isProviderSkipped('', keys, familyOf), false);
    assert.equal(isProviderSkipped('trae', null, familyOf), false);
});

test('签到范围视图：标出被排除渠道、扣掉分母、按族聚合', () => {
    const summary = {
        todayDone: 1,
        todayEligible: 10,
        providers: [
            { provider: 'trae', done: 0, total: 5 },
            { provider: 'trae-cn', done: 1, total: 2 },
            { provider: 'zcode-plugin', done: 0, total: 3 }
        ]
    };
    const scope = buildCheckinScope(summary, {
        skipProviders: ['zcode-plugin'],
        familyKeyOf: familyOf,
        labelOf: (provider) => (provider === 'zcode-plugin' ? 'ZCode · Magpie' : provider)
    });
    // 分母扣掉 ZCode 的 3 个号：它们永远签不上，不该挂在进度条上
    assert.equal(scope.todayEligible, 7);
    assert.equal(scope.todayDone, 1);
    // 渠道粒度：ZCode 被标 skipped，同族成员的 trae/trae-cn 不受影响
    const byProvider = new Map(scope.providers.map(item => [item.provider, item]));
    assert.equal(byProvider.get('zcode-plugin').skipped, true);
    assert.equal(byProvider.get('trae').skipped, false);
    assert.equal(byProvider.get('trae-cn').skipped, false);
    // 族聚合：trae 族 1/7、ZCode 族 0/3（排除的沉到最后）
    const trae = scope.families.find(row => row.key === 'trae');
    assert.deepEqual(trae.members, ['trae', 'trae-cn']);
    assert.equal(trae.done, 1);
    assert.equal(trae.total, 7);
    assert.equal(trae.skipped, false);
    const zcode = scope.families.find(row => row.key === 'zcode-plugin');
    assert.equal(zcode.total, 3);
    assert.equal(zcode.skipped, true);
    assert.equal(zcode.label, 'ZCode · Magpie');
});

test('签到范围视图：名单里写了、今天不在签到中心的族也列出来（能勾回去）', () => {
    const summary = {
        todayDone: 0,
        todayEligible: 5,
        providers: [{ provider: 'trae', done: 0, total: 5 }]
    };
    const scope = buildCheckinScope(summary, {
        skipProviders: ['autoclaw'],
        familyKeyOf: familyOf
    });
    const autoclaw = scope.families.find(row => row.key === 'autoclaw');
    assert.ok(autoclaw);
    assert.equal(autoclaw.skipped, true);
    assert.deepEqual(autoclaw.members, []);
    // 没被排除的渠道不受影响
    assert.equal(scope.todayEligible, 5);
});
