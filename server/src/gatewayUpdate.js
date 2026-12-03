import { readGatewayKey } from './config.js';
import { createGatewayClient } from './gatewayClient.js';

/**
 * 网关版本检测：只读 Agent2API 自己的更新检查结果。
 *
 * 网关的「软件更新」面板读的是 GET /api/update/status：
 * currentVersion / latestVersion / hasUpdate / checkedAt / nextCheckAt / lastError / pageUrl。
 * Router 直接读这份缓存结果，不调 /api/update/check（那会主动出网查 GitHub、占用限额），
 * 网关自己会按 nextCheckAt 的节奏去检查。
 *
 * 目的：管理台顶栏能提示「网关有新版本」，不用打开网关面板才知道。
 */

/** 读取间隔：30 分钟一次，跟网关自己的检查节奏错开也无妨（读的是缓存） */
const CHECK_INTERVAL_MS = 30 * 60 * 1000;
/** 首次读取延迟：网关刚启动时更新状态可能还没准备好，等 30 秒 */
const FIRST_DELAY_MS = 30 * 1000;

/**
 * 创建网关版本检测器。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（网关地址、凭据文件、同步超时）
 * @param {(scope: string, message: string) => void} [options.logLine] 日志函数
 */
export function createGatewayUpdate({ config, logLine = () => {} }) {
    const client = createGatewayClient(config);

    /** 最近一次读取结果：只在内存，不落库；失败时保留上次成功读数 */
    let state = {
        ok: false,
        currentVersion: '',
        latestVersion: '',
        hasUpdate: false,
        checkedAt: 0,
        nextCheckAt: 0,
        lastError: '',
        pageUrl: '',
        fetchedAt: 0
    };
    let timer = null;
    /** 下一轮真实触发时刻：排程链挂定时器时写入（手动读取不影响它） */
    let scheduledAt = 0;
    /** 正在读：手动与定时共用，撞上就跳过 */
    let running = false;

    /**
     * 读一次网关更新状态。
     * 网关离线 / Key 失效只记错误，保留上次成功读数，不弹全局提示、不影响代理。
     */
    async function check() {
        if (running) {
            return state;
        }
        running = true;
        try {
            client.setKey(readGatewayKey(config));
            const data = await client.updateStatus();
            state = {
                ok: true,
                currentVersion: String(data?.currentVersion ?? ''),
                latestVersion: String(data?.latestVersion ?? ''),
                hasUpdate: data?.hasUpdate === true,
                checkedAt: Number(data?.checkedAt ?? 0),
                nextCheckAt: Number(data?.nextCheckAt ?? 0),
                lastError: data?.lastError ? String(data.lastError) : '',
                pageUrl: String(data?.pageUrl ?? ''),
                fetchedAt: Date.now()
            };
        } catch (error) {
            state = {
                ...state,
                ok: false,
                lastError: String(error?.message ?? error),
                fetchedAt: Date.now()
            };
            logLine('gateway-update', `读取网关版本失败：${state.lastError}`);
        } finally {
            running = false;
        }
        return state;
    }

    /**
     * 手动立即读一次（页面「定时任务」页的「立即跑」）。
     * 只回「有没有启动」不 await，成败看台账；正在读就回 running，不排队、不叠跑。
     */
    function runNow() {
        if (running) {
            return { ok: false, reason: 'running' };
        }
        check().catch(() => {});
        return { ok: true, reason: 'started' };
    }

    /**
     * 启动：30 秒后读一次，之后每 30 分钟一次。
     * 用自排程链而不是 setInterval：真实触发时刻记进 scheduledAt，页面「下次预计」读它；
     * 手动读取不会带偏这个时刻。
     */
    function start() {
        if (timer) {
            return;
        }
        const arm = (delayMs) => {
            scheduledAt = Date.now() + delayMs;
            timer = setTimeout(() => {
                check()
                    .catch(() => {})
                    .finally(() => arm(CHECK_INTERVAL_MS));
            }, delayMs);
            timer.unref?.();
        };
        arm(FIRST_DELAY_MS);
    }

    /** 停止定时器（测试 / 优雅关闭用）。 */
    function stop() {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
    }

    /** 接口 / 顶栏用状态。 */
    function status() {
        return { ...state, running };
    }

    /** 「定时任务」页的任务行数据。 */
    function task() {
        let lastDetail = '尚未读取';
        if (state.ok) {
            if (state.hasUpdate) {
                lastDetail = `有新版本 ${state.latestVersion}（当前 ${state.currentVersion}）`;
            } else if (state.currentVersion) {
                lastDetail = `已是最新 ${state.currentVersion}`;
            }
        } else if (state.lastError) {
            lastDetail = state.lastError;
        }

        return {
            label: '网关版本',
            desc: '读取网关自己的软件更新结果',
            descDetail: '每 30 分钟读一次 GET /api/update/status（只读网关缓存，不主动出网）；有新版本时顶栏提示',
            source: '网关 /api/update/status',
            /** 任务类型：只读网关自己的更新缓存，不改网关任何状态 */
            kind: '外部检测',
            intervalSec: Math.floor(CHECK_INTERVAL_MS / 1000),
            lastAt: state.fetchedAt,
            lastMs: null,
            lastOk: state.ok,
            lastDetail,
            /** 下次时刻读排程链挂的真实触发时刻：手动跑一次不会把「下次预计」带偏 */
            nextAt: scheduledAt,
            /** 正在跑（页面「立即跑」按钮置灰用） */
            running,
            runs: []
        };
    }

    return { start, stop, check, runNow, status, task };
}
