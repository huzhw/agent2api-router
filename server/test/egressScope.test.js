import test from 'node:test';
import assert from 'node:assert/strict';
import { egressScopeOf } from '../src/egressScope.js';

/**
 * 锁号作用域：`channelEgress` 时把「同渠道 + 同出口」的兄弟号一起锁。
 *
 * 这些用例全部是纯函数，不碰网关、不碰配置：账号清单喂进去，期望的兄弟号出来。
 * 出口按 host:port 归一（direct 一桶、rotate 一桶、解析失败不连带）。
 */

/** 判族：剥掉 -plugin / -cn 后缀（与 shared/channelFamily 的兜底口径同形，够用即可）。 */
const familyKeyOf = (provider) => String(provider ?? '').replace(/-(plugin|cn)$/, '');

const accounts = [
    // 渠道 loomy：direct 两个、49.234 一个、39.97 一个
    { id: 'l-direct-1', provider: 'loomy', proxy: { source: 'direct' } },
    { id: 'l-direct-2', provider: 'loomy', proxy: { source: 'direct' } },
    { id: 'l-49', provider: 'loomy', proxy: { source: 'pool', host: '49.234.196.207', port: 3330 } },
    { id: 'l-39', provider: 'loomy', proxy: { source: 'pool', host: '39.97.52.202', port: 3330 } },
    // 同族插件条目：loomy-plugin 的号与 loomy 算同一渠道
    { id: 'lp-direct', provider: 'loomy-plugin', proxy: { source: 'direct' } },
    // 另一个渠道也走 direct：不该被牵连
    { id: 'q-direct', provider: 'qwenwork', proxy: { source: 'direct' } },
    // 代理不可用：地址不可信，不参与连带
    { id: 'l-fail', provider: 'loomy', proxy: { source: 'pool', error: '连接被拒' } }
];

test('出口作用域：同渠道同出口的兄弟号一起锁，别的出口 / 别的渠道不受牵连', () => {
    const scope = egressScopeOf({
        accounts,
        provider: 'loomy',
        accountId: 'l-direct-1',
        familyKeyOf,
        scope: 'channelEgress'
    });
    assert.equal(scope.egress, 'direct');
    assert.deepEqual(scope.siblings.sort(), ['l-direct-2', 'lp-direct'], 'direct 上的同族号都连带');
    assert.equal(scope.siblings.includes('l-49'), false, '另一个出口的号不连带');
    assert.equal(scope.siblings.includes('q-direct'), false, '别的渠道不连带（哪怕同是 direct）');
    assert.equal(scope.siblings.includes('l-fail'), false, '代理不可用的号不参与连带');
});

test('出口作用域：静态代理按 host:port 归组，改 label 不影响', () => {
    const renamed = accounts.map(account => (
        account.id === 'l-49'
            ? { ...account, proxy: { ...account.proxy, label: '我改了个名' } }
            : account
    ));
    const scope = egressScopeOf({
        accounts: [...renamed, { id: 'l-49b', provider: 'loomy', proxy: { source: 'pool', host: '49.234.196.207', port: 3330, label: '另一个名字' } }],
        provider: 'loomy',
        accountId: 'l-49',
        familyKeyOf,
        scope: 'channelEgress'
    });
    assert.equal(scope.egress, '49.234.196.207:3330');
    assert.deepEqual(scope.siblings, ['l-49b'], '同一个 host:port 的号才是同出口');
});

test('出口作用域：account 模式不连带（默认行为不变）', () => {
    const scope = egressScopeOf({
        accounts,
        provider: 'loomy',
        accountId: 'l-direct-1',
        familyKeyOf,
        scope: 'account'
    });
    assert.equal(scope.egress, 'direct', '出口读数照给（锁页展示用）');
    assert.deepEqual(scope.siblings, [], '不连带任何号');
});

test('出口作用域：找不到本账号时出口按 direct 兜底、不连带', () => {
    const scope = egressScopeOf({
        accounts,
        provider: 'loomy',
        accountId: 'missing',
        familyKeyOf,
        scope: 'channelEgress'
    });
    assert.equal(scope.egress, 'direct');
    assert.deepEqual(scope.siblings, [], '本账号都不在清单里，不敢连带别人');
});
