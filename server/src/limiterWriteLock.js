/**
 * 网关限制器写入锁：进程内串行化所有改账号 limiterGroups 的任务。
 *
 * 为什么需要：网关 PATCH /api/accounts/{id} 的 limiterGroups 是「整组替换」语义，
 * 余额区间限制与保留积分都会读账号清单 → 改余额跳过组 → 写回整组；
 * 两边同时跑会互相覆盖对方刚写的阈值，甚至覆盖人工刚改的其他条件组。
 * 这里用一条 Promise 链把写入批次排成串行：拿到锁 → 重新读账号清单 → 改 → 写完释放。
 *
 * 只作用于本进程（Router 内所有写入方），不跨进程；外部网关页面手工改的兜底由
 * 各写入方在写前核对目标组值来完成。
 */

let chain = Promise.resolve();

/**
 * 在限制器写入锁内执行一个任务；任务抛错不影响后续排队，错误原样返回给调用方。
 *
 * @param {Function} task 异步任务
 * @returns {Promise<*>} task 的返回值
 */
export function withLimiterWriteLock(task) {
    const run = chain.then(() => task());
    chain = run.then(() => undefined, () => undefined);
    return run;
}
