import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionTitles, SESSION_TITLE_MAX_LEN, SESSION_TITLE_MAX_ENTRIES } from '../src/sessionTitles.js';

test('会话标题：去掉 sess_ 前缀，空白与换行规范化，空值拒收', () => {
    const titles = createSessionTitles();
    const saved = titles.set('sess_7c49c8c7-0c82', '  换挡位\n逻辑\t重构  ');
    assert.equal(saved?.sessionId, '7c49c8c7-0c82');
    assert.equal(saved?.title, '换挡位 逻辑 重构');
    assert.equal(titles.get('7c49c8c7-0c82'), '换挡位 逻辑 重构');
    assert.equal(titles.get('sess_7c49c8c7-0c82'), '换挡位 逻辑 重构');
});

test('会话标题：subagent_agent_ 前缀剥离、无效输入返回 null', () => {
    const titles = createSessionTitles();
    const saved = titles.set('subagent_agent_abc', '子任务标题');
    assert.equal(saved?.sessionId, 'abc');
    assert.equal(titles.get('abc'), '子任务标题');
    const nested = titles.set('sess_subagent_agent_xyz', '嵌套前缀');
    assert.equal(nested?.sessionId, 'xyz');
    assert.equal(titles.set('', '标题'), null);
    assert.equal(titles.set('   ', '标题'), null);
    assert.equal(titles.set('sess_', '标题'), null);
    assert.equal(titles.set('sess_x', ''), null);
    assert.equal(titles.set('sess_x', '   \n  '), null);
    assert.equal(titles.get(''), '');
});

test('会话标题：超长截断到上限，同标题重复写 changed=false，改名 changed=true', () => {
    const titles = createSessionTitles();
    const longTitle = '一'.repeat(SESSION_TITLE_MAX_LEN + 20);
    const first = titles.set('s1', longTitle, 1000);
    assert.equal(first?.title.length, SESSION_TITLE_MAX_LEN);
    assert.equal(first?.changed, true);
    const same = titles.set('s1', longTitle, 2000);
    assert.equal(same?.changed, false);
    const renamed = titles.set('s1', '新标题', 3000);
    assert.equal(renamed?.changed, true);
    assert.equal(titles.get('s1'), '新标题');
});

test('会话标题：pick 只返回命中的，缺省不补空串', () => {
    const titles = createSessionTitles();
    titles.set('sess_a', '甲');
    titles.set('b', '乙');
    const picked = titles.pick(['a', 'sess_a', 'b', 'missing', '', null]);
    assert.deepEqual(picked, { a: '甲', b: '乙' });
    assert.deepEqual(titles.pick(null), {});
});

test('会话标题：超过上限按最旧写入淘汰', () => {
    const titles = createSessionTitles();
    for (let index = 0; index < SESSION_TITLE_MAX_ENTRIES + 5; index += 1) {
        titles.set(`s${index}`, `标题${index}`, 1000 + index);
    }
    assert.equal(titles.size(), SESSION_TITLE_MAX_ENTRIES);
    assert.equal(titles.get('s0'), '', '最早写入的被淘汰');
    assert.equal(titles.get('s5'), '标题5');
    assert.equal(titles.get(`s${SESSION_TITLE_MAX_ENTRIES + 4}`), `标题${SESSION_TITLE_MAX_ENTRIES + 4}`);
});

test('会话标题：stats 反映条数、最近同步时刻与累计次数，无效写入不计数', () => {
    const titles = createSessionTitles();
    assert.deepEqual(titles.stats(), { size: 0, lastSyncAt: 0, syncCount: 0 });
    titles.set('sess_a', '甲', 5000);
    assert.deepEqual(titles.stats(), { size: 1, lastSyncAt: 5000, syncCount: 1 });
    titles.set('sess_a', '甲', 6000);
    assert.equal(titles.stats().lastSyncAt, 6000);
    assert.equal(titles.stats().syncCount, 2, '同标题重复推送也刷新最近同步时刻');
    titles.set('', '空 id', 7000);
    titles.set('b', '   ', 7000);
    assert.deepEqual(titles.stats(), { size: 1, lastSyncAt: 6000, syncCount: 2 });
});
