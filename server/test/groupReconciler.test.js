import test from 'node:test';
import assert from 'node:assert/strict';
import { accountSuffix, acctGroupIdOf, missingPoolAccounts } from '../src/groupReconciler.js';

/**
 * 账号后缀回归（2026-12-01）：
 * 自定义渠道账号是 custom-acct-<hash>，旧实现只认 -account-，取不到就折整串前 8 位，
 * 同渠道所有号都撞成 custom-a → 同一个单号组 → router 以为在用 B 号，网关实际转给 A 号。
 */

test('插件账号：-account- 后的前 8 位（老口径保持不变）', () => {
    assert.equal(accountSuffix('autoclaw-account-29d0c40ae1d1ace4'), '29d0c40a');
    assert.equal(accountSuffix('codearts-account-61ef40ef4a66f7f9'), '61ef40ef');
});

test('自定义渠道：-acct- 后的 hash 前 8 位，两个号不再撞同一个组', () => {
    assert.equal(accountSuffix('custom-acct-f01ab6ed9b79'), 'f01ab6ed');
    const first = acctGroupIdOf('custom-0495a81e3d68', 'kimi-k3', 'custom-acct-f01ab6ed9b79');
    const second = acctGroupIdOf('custom-0495a81e3d68', 'kimi-k3', 'custom-acct-aaaaaaaaaaaa');
    assert.ok(first && second);
    assert.notEqual(first, second, '同渠道同模型的两个自定义号必须生成不同单号组');
});

test('没有固定标记：取最后一段的前 8 位，空 id 回落 unknown', () => {
    assert.equal(accountSuffix('some-accountish-id-1234567890'), '12345678');
    assert.equal(accountSuffix(''), 'unknown');
});

/**
 * 池成员账号缺口按 id 差集判（2026-12-21）：
 * 成员清单里挂着已停用的老号时，清单长度可能不小于合格号数，按数量比会漏掉
 * 「新加 / 修好的合格号没挂进去」。
 */
test('账号缺口：合格号里有不在成员清单里的就算缺口（按 id 差集，不按数量）', () => {
    // 清单 3 个老号（2 个已停用）+ 合格号 2 个（1 个在清单、1 个新号没挂）
    const missing = missingPoolAccounts(['acct-li', 'acct-hu-fu'], ['acct-zhang', 'acct-cong', 'acct-li']);
    assert.deepEqual(missing, ['acct-hu-fu']);
});

test('账号缺口：合格号都在清单里就返回空（哪怕清单里还有别的老号）', () => {
    assert.deepEqual(missingPoolAccounts(['acct-li', 'acct-hu-fu'], ['acct-zhang', 'acct-li', 'acct-hu-fu']), []);
    assert.deepEqual(missingPoolAccounts([], ['acct-zhang']), []);
});
