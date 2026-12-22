import test from 'node:test';
import assert from 'node:assert/strict';
import { parseChangelog } from '../src/iterLog.js';
import { classifyCommit, isBookkeepingCommit, numberSections } from '../../scripts/gen-changelog.mjs';

/**
 * 更新日志纯函数：CHANGELOG.md 解析（含小节）、提交归类、日期段版本编号。
 * 只测不碰文件、不碰库的部分；文件读不到时的降级由服务启动与页面验证。
 */

const SAMPLE = [
    '# 更新日志',
    '',
    '> 本文件由 `scripts/gen-changelog.mjs` 自动生成，请勿手改。',
    '',
    '## v2.0 · 2026-12-08',
    '',
    '### 新功能',
    '',
    '- 新增渠道族页（abc1234）',
    '',
    '### 修复',
    '',
    '- 修复上游失败不重试（339a356）',
    '- 止住空号连打',
    '',
    '## v1.7 · 2026-12-07',
    '',
    '### 其他',
    '',
    '- 能力补录页结论三项排一行（2428889）',
    ''
].join('\n');

test('parseChangelog：版本段、小节、条目与短 hash 都拆出来', () => {
    const { sections, errors } = parseChangelog(SAMPLE);
    assert.deepEqual(errors, []);
    assert.equal(sections.length, 2);
    assert.deepEqual(sections[0], {
        version: 'v2.0',
        date: '2026-12-08',
        count: 3,
        groups: [
            { name: '新功能', items: [{ text: '新增渠道族页', hash: 'abc1234' }] },
            {
                name: '修复',
                items: [
                    { text: '修复上游失败不重试', hash: '339a356' },
                    { text: '止住空号连打', hash: '' }
                ]
            }
        ]
    });
    assert.equal(sections[1].groups[0].name, '其他');
    assert.equal(sections[1].groups[0].items[0].hash, '2428889');
    assert.equal(sections[1].count, 1);
});

test('parseChangelog：空内容 / null 不抛错', () => {
    assert.deepEqual(parseChangelog(''), { sections: [], errors: [] });
    assert.deepEqual(parseChangelog(null), { sections: [], errors: [] });
});

test('parseChangelog：格式跑偏的行记成 errors 并带行号，不静默吞', () => {
    const text = [
        '## v2.0 · 2026-12-08',
        '',
        '- 没有小节的条目（abc1234）',
        '### 修复',
        '- 正常条目（abc1234）',
        '## 2026-12-08',
        '### 孤儿小节',
        '随便一行'
    ].join('\n');
    const { sections, errors } = parseChangelog(text);
    assert.equal(sections.length, 1);
    assert.equal(sections[0].count, 1);
    assert.deepEqual(errors.map(item => item.line), [3, 6, 7, 8]);
});

test('classifyCommit：Conventional Commits 前缀优先，并去掉前缀', () => {
    assert.deepEqual(classifyCommit('feat: 新增渠道族页'), { group: '新功能', text: '新增渠道族页' });
    assert.deepEqual(classifyCommit('fix(api)!: 修请求目标鉴权绕过'), { group: '修复', text: '修请求目标鉴权绕过' });
    assert.deepEqual(classifyCommit('docs：补 README 口径'), { group: '其他', text: '补 README 口径' });
});

test('classifyCommit：没前缀按关键词归类，修复优先', () => {
    assert.deepEqual(classifyCommit('修请求目标鉴权绕过'), { group: '修复', text: '修请求目标鉴权绕过' });
    assert.deepEqual(classifyCommit('新增 Agent2API Router 第一层'), { group: '新功能', text: '新增 Agent2API Router 第一层' });
    // 混合标题：开头是「补」（新功能词），但带「止住」（修复词）→ 按修复算
    assert.equal(classifyCommit('补 CodeArts 积分耗尽规则，止住空号把 400 透传给客户端').group, '修复');
});

test('classifyCommit：两类词都没有归「其他」', () => {
    assert.deepEqual(classifyCommit('调整渠道与账号排序'), { group: '其他', text: '调整渠道与账号排序' });
    assert.deepEqual(classifyCommit(''), { group: '其他', text: '' });
});

test('isBookkeepingCommit：只改了 CHANGELOG.md 的记账提交剔除，同步了别的文件照收', () => {
    // 只动了 CHANGELOG.md —— 刷新日志的记账提交，不进更新日志
    assert.equal(isBookkeepingCommit(['CHANGELOG.md']), true);
    // 同时改了别的文件 —— 是真实变更（文档同步带刷新日志），照常收录
    assert.equal(isBookkeepingCommit(['AGENTS.md', 'CHANGELOG.md', 'README.md']), false);
    assert.equal(isBookkeepingCommit(['server/src/index.js']), false);
    // 异常输入不误判成记账提交
    assert.equal(isBookkeepingCommit([]), false);
    assert.equal(isBookkeepingCommit(null), false);
});

test('numberSections：按时间正序编号，主版本按分界切换', () => {
    const sections = [
        { date: '2026-12-08', items: [] },
        { date: '2026-12-07', items: [] },
        { date: '2026-11-30', items: [] }
    ];
    const numbered = numberSections(sections);
    assert.deepEqual(numbered.map(section => `${section.version} ${section.date}`), [
        'v2.0 2026-12-08',
        'v1.1 2026-12-07',
        'v1.0 2026-11-30'
    ]);
});

test('numberSections：条目原样带过来，重复调用结果一致（幂等）', () => {
    const sections = [
        { date: '2026-12-08', items: [{ hash: 'abc1234', group: '修复', text: '今天的一条' }] },
        { date: '2026-12-07', items: [{ hash: 'def5678', group: '新功能', text: '昨天的一条' }] }
    ];
    const first = numberSections(sections);
    const second = numberSections(sections);
    assert.deepEqual(first, second);
    assert.deepEqual(first[0].items, [{ hash: 'abc1234', group: '修复', text: '今天的一条' }]);
    assert.equal(first[0].version, 'v2.0');
    assert.equal(first[1].version, 'v1.0');
});
