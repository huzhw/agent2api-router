import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionBinding, SESSION_BIND_TTL_MS } from '../src/sessionBinding.js';

test('会话绑定：滑动续期 10 分钟，空闲过期后锁位释放', () => {
    const binding = createSessionBinding();
    const t0 = 1_000_000;
    assert.equal(binding.bind('s1', 'agent2api::a', 'm1', { familyKey: 'a', maxSessions: 2, now: t0 }), true);
    // 第 9 分钟来请求：续到第 19 分钟
    const hit = binding.lookup('s1', t0 + 9 * 60 * 1000);
    assert.equal(hit?.provider, 'agent2api::a');
    assert.equal(hit?.model, 'm1');
    assert.equal(binding.heldOf('a'), 1);
    // 距上次 9 分钟还没过期（TTL 10 分钟）
    assert.equal(binding.lookup('s1', t0 + 18 * 60 * 1000)?.provider, 'agent2api::a');
    // 再往后 10 分钟没请求 → 过期
    assert.equal(binding.lookup('s1', t0 + 28 * 60 * 1000 + 1), null);
    assert.equal(binding.heldOf('a'), 0, '过期后锁位释放');
    assert.equal(SESSION_BIND_TTL_MS, 10 * 60 * 1000);
});

test('会话绑定：锁位数按渠道并发上限算，满了拒绝新会话；同族续期不占新位', () => {
    const binding = createSessionBinding();
    const t0 = 1_000_000;
    assert.equal(binding.bind('s1', 'p', 'm1', { familyKey: 'a', maxSessions: 1, now: t0 }), true);
    assert.equal(binding.heldOf('a'), 1);
    // 第二个会话绑同一条渠道：锁位已满 → 拒绝
    assert.equal(binding.bind('s2', 'p', 'm1', { familyKey: 'a', maxSessions: 1, now: t0 }), false);
    assert.equal(binding.heldOf('a'), 1);
    // 第一个会话续期 / 同渠道换模型：照常成功，不占新锁位
    assert.equal(binding.bind('s1', 'p', 'm2', { familyKey: 'a', maxSessions: 1, now: t0 + 1000 }), true);
    assert.equal(binding.lookup('s1', t0 + 1000)?.model, 'm2');
    assert.equal(binding.heldOf('a'), 1);
    // 另一个渠道族互不影响
    assert.equal(binding.bind('s2', 'q', 'm1', { familyKey: 'b', maxSessions: 1, now: t0 }), true);
    assert.equal(binding.heldOf('b'), 1);
    // 释放 s1 → 锁位空出来，s2 可改绑
    assert.equal(binding.release('s1', t0 + 2000), true);
    assert.equal(binding.heldOf('a'), 0);
    assert.equal(binding.bind('s2', 'p', 'm1', { familyKey: 'a', maxSessions: 1, now: t0 + 2000 }), true);
    assert.equal(binding.heldOf('a'), 1);
    assert.equal(binding.heldOf('b'), 0, '改绑会先释放旧渠道锁位');
});

test('会话绑定：改绑到已满的渠道被拒绝时保留原绑定', () => {
    const binding = createSessionBinding();
    const t0 = 1_000_000;
    assert.equal(binding.bind('s1', 'p', 'm1', { familyKey: 'a', maxSessions: 1, now: t0 }), true);
    assert.equal(binding.bind('s2', 'q', 'm1', { familyKey: 'b', maxSessions: 1, now: t0 }), true);
    // s1 想改绑到已满的 b：拒绝，原绑定 a 保持不变
    assert.equal(binding.bind('s1', 'q', 'm1', { familyKey: 'b', maxSessions: 1, now: t0 + 1000 }), false);
    assert.equal(binding.lookup('s1', t0 + 1000)?.provider, 'p');
    assert.equal(binding.heldOf('a'), 1);
    assert.equal(binding.heldOf('b'), 1);
});

test('会话绑定：没有会话 id 的请求不绑定；快照只列未过期的', () => {
    const binding = createSessionBinding();
    const t0 = 1_000_000;
    assert.equal(binding.bind('', 'p', 'm1', { familyKey: 'a', maxSessions: 1, now: t0 }), false);
    assert.equal(binding.bind('   ', 'p', 'm1', { familyKey: 'a', maxSessions: 1, now: t0 }), false);
    assert.equal(binding.lookup('', t0), null);
    assert.equal(binding.bind('s1', 'p', 'm1', { familyKey: 'a', maxSessions: 2, now: t0 }), true);
    assert.equal(binding.bind('s2', 'q', 'm2', { familyKey: 'b', maxSessions: 2, now: t0 }), true);
    const all = binding.snapshot(t0 + 1);
    assert.equal(all.length, 2);
    const later = binding.snapshot(t0 + SESSION_BIND_TTL_MS + 1);
    assert.equal(later.length, 0, '空闲超过 10 分钟从快照消失');
    assert.equal(binding.heldOf('a'), 0);
});
