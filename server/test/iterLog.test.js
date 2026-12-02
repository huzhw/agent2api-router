import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReflog, sliceFresh, nextVersionFrom } from '../src/iterLog.js';

/**
 * 更新日志纯函数：reflog 解析、基线切片、版本号递增。
 * 只测不碰库的部分；建表与收录流程由服务启动与页面手动「立即收录」验证。
 */

const H1 = '1111111111111111111111111111111111111111';
const H2 = '2222222222222222222222222222222222222222';
const H3 = '3333333333333333333333333333333333333333';

function reflogLine(oldHash, newHash, message) {
    return `${oldHash} ${newHash} 张三 <z@example.com> 1796192678 +0800\t${message}`;
}

test('parseReflog：只收 commit 操作，checkout / reset 行跳过', () => {
    const text = [
        reflogLine('0'.repeat(40), H1, 'commit (initial): 初始化仓库'),
        reflogLine(H1, H2, 'checkout: moving from master to dev'),
        reflogLine(H2, H3, 'commit: 新增更新日志模块'),
        reflogLine(H3, H1, 'reset: moving to HEAD~1')
    ].join('\n');
    assert.deepEqual(parseReflog(text), [
        { hash: H1, subject: '初始化仓库' },
        { hash: H3, subject: '新增更新日志模块' }
    ]);
});

test('parseReflog：空内容 / 坏行不抛错', () => {
    assert.deepEqual(parseReflog(''), []);
    assert.deepEqual(parseReflog('乱写的行'), []);
    assert.deepEqual(parseReflog(null), []);
});

test('nextVersionFrom：空清单从 v1.0 起，取最大 minor + 1', () => {
    assert.equal(nextVersionFrom([]), 'v1.0');
    assert.equal(nextVersionFrom(['v1.0', 'v1.4']), 'v1.5');
    assert.equal(nextVersionFrom(['v1.9', 'v1.10']), 'v1.11');
});

test('nextVersionFrom：非法版本忽略，不参与递增', () => {
    assert.equal(nextVersionFrom(['v2.0', 'hello', 'v1.2']), 'v1.3');
});

test('sliceFresh：基线之后的新提交', () => {
    const entries = [{ hash: H1 }, { hash: H2 }, { hash: H3 }];
    assert.deepEqual(sliceFresh(entries, H1), [{ hash: H2 }, { hash: H3 }]);
    assert.deepEqual(sliceFresh(entries, H3), []);
});

test('sliceFresh：首次基线为空返回 null；基线丢失返回 baseline-lost', () => {
    const entries = [{ hash: H1 }, { hash: H2 }];
    assert.equal(sliceFresh(entries, ''), null);
    assert.equal(sliceFresh(entries, 'f'.repeat(40)), 'baseline-lost');
});
