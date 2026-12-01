import test from 'node:test';
import assert from 'node:assert/strict';
import { createWaitQueue } from '../src/waitQueue.js';

test('先进先出：按入队顺序被唤醒', async () => {
    const queue = createWaitQueue({ tickMs: 60000 });
    const order = [];
    const first = queue.wait({ timeoutMs: 2000, maxDepth: 5 }).then(() => order.push('first'));
    const second = queue.wait({ timeoutMs: 2000, maxDepth: 5 }).then(() => order.push('second'));
    assert.equal(queue.depth(), 2);
    queue.notifyOne();
    await first;
    assert.equal(queue.depth(), 1);
    queue.notifyOne();
    await second;
    assert.deepEqual(order, ['first', 'second']);
    queue.stop();
});

test('唤醒全部：清空队列', async () => {
    const queue = createWaitQueue({ tickMs: 60000 });
    const waiting = [
        queue.wait({ timeoutMs: 2000, maxDepth: 5 }),
        queue.wait({ timeoutMs: 2000, maxDepth: 5 })
    ];
    const woken = queue.notifyAll();
    assert.equal(woken, 2);
    await Promise.all(waiting);
    assert.equal(queue.depth(), 0);
    queue.stop();
});

test('深度上限：超过就直接拒绝', async () => {
    const queue = createWaitQueue({ tickMs: 60000 });
    const first = queue.wait({ timeoutMs: 2000, maxDepth: 1 });
    await assert.rejects(
        () => queue.wait({ timeoutMs: 2000, maxDepth: 1 }),
        (error) => error.code === 'QUEUE_FULL'
    );
    queue.notifyOne();
    await first;
    queue.stop();
});

test('排队超时：抛 QUEUE_TIMEOUT 并出队', async () => {
    const queue = createWaitQueue({ tickMs: 60000 });
    await assert.rejects(
        () => queue.wait({ timeoutMs: 30, maxDepth: 5 }),
        (error) => error.code === 'QUEUE_TIMEOUT'
    );
    assert.equal(queue.depth(), 0);
    queue.stop();
});

test('节拍器：没人通知也能按 tick 放人', async () => {
    const queue = createWaitQueue({ tickMs: 20 });
    queue.start();
    await queue.wait({ timeoutMs: 2000, maxDepth: 5 });
    assert.equal(queue.depth(), 0);
    queue.stop();
});

test('关闭队列：等待者被拒绝，不留定时器', async () => {
    const queue = createWaitQueue({ tickMs: 60000 });
    const pending = queue.wait({ timeoutMs: 2000, maxDepth: 5 });
    queue.stop();
    await assert.rejects(() => pending, (error) => error.code === 'QUEUE_CLOSED');
});
