/**
 * 等待队列（先进先出）：没有可用渠道时，请求排队等位置，而不是各自 500ms 轮询忙等。
 *
 * 规则：
 * - 先进先出：谁先来谁先走，队首先醒；醒不过来（还是没渠道）就重新排到队尾，
 *   不插队也不空转；
 * - 深度上限：排队人数超过 queueMaxDepthPerChannel 直接拒（QUEUE_FULL），不无限堆积；
 * - 超时：等满 queueTimeoutSec 放弃（QUEUE_TIMEOUT），由调用方回 429 并带 Retry-After；
 * - 唤醒：渠道释放位置时立刻叫醒队首；另有共用节拍器兜底（冷却到期这类没有事件的情况）。
 *
 * 队列是全局的一条，不按渠道分：请求等的是「任意一个能接的渠道」，
 * 按渠道分队列反而会让冷门渠道的请求先饿死。
 */
export function createWaitQueue({ tickMs = 1000 } = {}) {
    /** 等待者队列（先进先出，头部最老） */
    const waiters = [];

    /** 共用节拍器：只跑一个定时器，所有等待者共用，不是一个请求一个定时器 */
    let ticker = null;

    /** 当前排队人数 */
    function depth() {
        return waiters.length;
    }

    /**
     * 队首出队并被唤醒。队列空返回 false。
     */
    function notifyOne() {
        const waiter = waiters.shift();
        if (!waiter) {
            return false;
        }
        clearTimeout(waiter.timer);
        waiter.resolve();
        return true;
    }

    /**
     * 叫醒全部等待者（状态整体变化时用）。醒不过来的人会重新排到队尾。
     */
    function notifyAll() {
        let count = 0;
        while (notifyOne()) {
            count += 1;
        }
        return count;
    }

    /**
     * 入队等待。
     *
     * @param {object} options
     * @param {number} options.timeoutMs 等不到就放弃的毫秒数
     * @param {number} options.maxDepth 队列深度上限
     * @returns {Promise<void>} 等到了就 resolve
     * @throws {Error} code = QUEUE_FULL（队列满） / QUEUE_TIMEOUT（等超时） / QUEUE_CLOSED（服务关闭）
     */
    async function wait({ timeoutMs, maxDepth }) {
        if (waiters.length >= maxDepth) {
            const full = new Error('等待队列已满');
            full.code = 'QUEUE_FULL';
            throw full;
        }
        await new Promise((resolve, reject) => {
            const waiter = {
                resolve,
                reject,
                timer: null
            };
            waiter.timer = setTimeout(() => {
                // 超时出队：只删自己，别把后面的人一起带走
                const index = waiters.indexOf(waiter);
                if (index >= 0) {
                    waiters.splice(index, 1);
                }
                const timeout = new Error('等待超时');
                timeout.code = 'QUEUE_TIMEOUT';
                reject(timeout);
            }, timeoutMs);
            waiters.push(waiter);
        });
    }

    /**
     * 启动共用节拍器：每 tick 叫醒一个人去重新选路。
     * 用途是「冷却到期」这种没有事件通知的情况 —— 没有它，等待者只能干等到超时。
     */
    function start() {
        if (ticker) {
            return;
        }
        ticker = setInterval(() => {
            notifyOne();
        }, tickMs);
        // 定时器不该拖住进程退出
        if (typeof ticker.unref === 'function') {
            ticker.unref();
        }
    }

    /**
     * 停掉节拍器并清空队列（服务退出时调用，避免挂着定时器不退）。
     */
    function stop() {
        if (ticker) {
            clearInterval(ticker);
            ticker = null;
        }
        const pending = waiters.splice(0, waiters.length);
        for (const waiter of pending) {
            clearTimeout(waiter.timer);
            const closed = new Error('队列已关闭');
            closed.code = 'QUEUE_CLOSED';
            waiter.reject(closed);
        }
    }

    return { wait, notifyOne, notifyAll, depth, start, stop };
}
