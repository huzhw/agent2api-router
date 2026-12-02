import { logLine as defaultLogLine } from './config.js';

/**
 * 日报管家「消耗小账」只读代理。
 *
 * 为什么走面板：累计消耗与模型分布是面板自己折叠出来的长期账（网关只留两三天流水），
 * Router 不重复建账，也不读面板的 MySQL 表 —— 只调它的只读 GET 接口，口径永远只有一份。
 *
 * 缓存策略：
 * - 成功结果缓存 ledgerCacheSec（默认 60 秒）：总览每 30 秒轮询一次，不必每次打面板；
 * - 面板临时不在线时，staleMaxSec（默认 10 分钟）内继续用上一份读数并标 stale，
 *   页面显示「旧读数」，超过这个窗口才整块交白卷（写「—」，不拿 0 冒充）；
 * - 同一时刻只发一个请求（inflight 去重），面板慢的时候不堆请求。
 *
 * 失败不抛出：页面拿 ok=false + error，自己决定显示旧读数还是「—」。
 */

export function createLedgerProxy({ config, logLine = defaultLogLine }) {
    const panel = config.panel ?? {};
    const baseUrl = String(panel.baseUrl ?? '').replace(/\/+$/, '');
    const timeoutMs = Math.max(500, Number(panel.timeoutMs) || 4000);
    const cacheSec = Math.max(1, Number(panel.ledgerCacheSec) || 60);
    const staleMaxSec = Math.max(cacheSec, Number(panel.staleMaxSec) || 600);

    /** 最近一次成功读数（缓存与旧读数兜底都用它） */
    let lastSuccess = { at: 0, data: null };
    let lastLoggedError = '';
    let lastLoggedAt = 0;
    let inflight = null;

    /** 真正打面板一次：成功更新缓存；失败带上面板原话。 */
    async function fetchOnce() {
        try {
            const response = await fetch(`${baseUrl}/api/agent2api/usage-ledger`, {
                headers: { accept: 'application/json' },
                signal: AbortSignal.timeout(timeoutMs)
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const data = await response.json();
            // 面板自己判失败（MySQL 不可用等）也按失败处理，不把半份账当成功
            if (!data || data.ok !== true) {
                throw new Error(data?.message || '面板返回 ok=false');
            }
            lastSuccess = { at: Date.now(), data };
            lastLoggedError = '';
            return { ok: true, stale: false, at: lastSuccess.at, data, error: '' };
        } catch (error) {
            const message = String(error?.message ?? error);
            // 同一个错误 1 分钟只记一条，面板短暂重启不刷日志
            if (message !== lastLoggedError || Date.now() - lastLoggedAt > 60000) {
                lastLoggedError = message;
                lastLoggedAt = Date.now();
                logLine('ledger', `消耗小账读数失败（面板 ${baseUrl}）：${message}`);
            }
            const freshEnough = Boolean(lastSuccess.data)
                && Date.now() - lastSuccess.at <= staleMaxSec * 1000;
            return {
                ok: false,
                stale: freshEnough,
                at: freshEnough ? lastSuccess.at : 0,
                data: freshEnough ? lastSuccess.data : null,
                error: message
            };
        }
    }

    /** 取一份读数：缓存命中直接返回，否则发一次（并发请求共用同一个 inflight）。 */
    async function get() {
        if (lastSuccess.data && Date.now() - lastSuccess.at < cacheSec * 1000) {
            return { ok: true, stale: false, at: lastSuccess.at, data: lastSuccess.data, error: '' };
        }
        if (!inflight) {
            inflight = fetchOnce().finally(() => {
                inflight = null;
            });
        }
        return inflight;
    }

    return { get };
}
