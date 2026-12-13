/**
 * 外部并发闸（运行时）：渠道的上游是别的号池入口（如面板的 /wbhub/v1）时，
 * 那个入口有自己的并发总闸，并且同一份额度还有别的调用方在用 —— 本路由只看自己的并发数，
 * 不知道入口已经满了，把请求送过去只会被入口拒掉，或者被入口兜底到别处绕一圈。
 * 本模块后台刷新入口的并发读数，调度选路时同步读快照决定这次发不发。
 *
 * 为什么后台刷新、不在选路时现查：scheduler.select 是同步函数，选路路径里不能 await。
 *
 * 三条口径：
 * - 只拦不发，不写冷却：满载是「此刻忙」，请求几秒到一两分钟就结束；
 *   一次满载就冷却会把渠道长时间白白摘掉（入口的其它调用方可能一直占着）。
 * - 读不到、读数过期一律放行（fail-open）：监控读不到不能把一条好渠道停掉，
 *   真撞上由「入口并发已满」的被拒规则兜底（providerFailureRules.js · workbuddy-inflight-limit）。
 * - 只读 inflight / maxConcurrent 两个字段：入口总览接口的返回体里带网关密钥，
 *   整包绝不进日志、绝不往外发。
 */
import { decideExternalInflight, targetOf, EXTERNAL_INFLIGHT_TARGETS } from '../../shared/externalInflight.js';
import { EXTERNAL_INFLIGHT_POLICY } from '../../shared/failureDurations.js';

/** 读数失败日志的最小间隔（毫秒）：探测每秒一次，失败时不刷屏 */
const FAIL_LOG_GAP_MS = 60 * 1000;

export function createExternalInflight({ config, fetchImpl = fetch, logLine = () => {}, now = Date.now } = {}) {
    const cfg = config?.externalInflight ?? {};
    const enabled = cfg.enabled !== false;
    const refreshMs = Math.max(200, Number(cfg.refreshMs) || 1000);
    const staleMs = Math.max(1000, Number(cfg.staleMs) || 5000);
    const timeoutMs = Math.max(200, Number(cfg.timeoutMs) || 800);
    // 探测地址覆盖：留空用 shared 表里的默认地址。
    // 目前只支持全局单 URL（目标表只有 1 条）；将来加第二个目标时改成按 target 分键覆盖。
    const urlOverride = String(cfg.url ?? '').trim();

    /** 渠道 id → 最近一次成功读数 { at, inflight, maxConcurrent } */
    const readings = new Map();
    /** 渠道 id → 被入口拒掉的时刻（内存，重启清零：短时退避信号，丢了只是回到起步档） */
    const rejections = new Map();
    /** 渠道 id → 上次记读数失败日志的时刻 */
    const failLogAt = new Map();
    let timer = null;
    let refreshing = false;

    /** 读一次入口总览：只取并发数与上限两个字段，其余字段（含网关密钥）用完即丢。 */
    async function readTarget(target) {
        const url = urlOverride || target.url;
        try {
            const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const payload = await response.json();
            const inflight = Number(payload?.inflight);
            const maxConcurrent = Number(payload?.maxConcurrent);
            if (!Number.isFinite(inflight) || !Number.isFinite(maxConcurrent)) {
                throw new Error('返回体里没有 inflight / maxConcurrent');
            }
            readings.set(target.provider, { at: now(), inflight, maxConcurrent });
            failLogAt.delete(target.provider);
        } catch (error) {
            // 只记状态，不记返回体：整包里带入口的网关密钥
            const at = now();
            if (at - (failLogAt.get(target.provider) ?? 0) >= FAIL_LOG_GAP_MS) {
                failLogAt.set(target.provider, at);
                logLine('inflight', `外部并发读数失败：${target.label}（${error?.message || error}），读数过期后放行`);
            }
        }
    }

    /** 刷新全部目标的读数；上一轮没跑完就跳过这一轮（探测慢时不叠加请求）。 */
    async function refresh() {
        if (refreshing) {
            return;
        }
        refreshing = true;
        try {
            await Promise.all(EXTERNAL_INFLIGHT_TARGETS.map(target => readTarget(target)));
        } finally {
            refreshing = false;
        }
    }

    /** 启动后台刷新：立即读一次，之后按刷新间隔轮询；定时器不阻止进程退出。 */
    function start() {
        if (!enabled || timer) {
            return;
        }
        refresh();
        timer = setInterval(refresh, refreshMs);
        timer.unref?.();
    }

    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    /**
     * 选路预检（同步）：这次能不能把请求发给这条渠道。
     * 返回 null = 放行；否则返回 { reason }，调度器记「外部并发闸」后跳过这条渠道。
     */
    function check(provider, nowMs = now()) {
        if (!enabled) {
            return null;
        }
        const target = targetOf(provider);
        if (!target) {
            return null;
        }
        const reading = readings.get(target.provider);
        if (!reading || nowMs - reading.at > staleMs) {
            // 没读数或读数过期：放行，真撞上由被拒规则兜底
            return null;
        }
        return decideExternalInflight(reading, { reserve: target.reserve });
    }

    /**
     * 记一次「被入口以并发已满拒掉」，并判要不要升级成长退避。
     * 窗口内连续被拒满 escalateCount 次即升级；升级后清零，退避到期再撞满一个窗口才会再升级。
     *
     * @returns {{ strikes: number, escalated: boolean }}
     */
    function noteRejection(provider, nowMs = now()) {
        const target = targetOf(provider);
        if (!target) {
            return { strikes: 0, escalated: false };
        }
        const windowMs = EXTERNAL_INFLIGHT_POLICY.escalateWindowSec * 1000;
        const since = nowMs - windowMs;
        const history = (rejections.get(target.provider) ?? []).filter(at => at > since);
        history.push(nowMs);
        const escalated = history.length >= EXTERNAL_INFLIGHT_POLICY.escalateCount;
        if (escalated) {
            rejections.delete(target.provider);
        } else {
            rejections.set(target.provider, history);
        }
        return { strikes: history.length, escalated };
    }

    /**
     * 读数快照（管理台只读展示）：每个目标当前的处理中 / 上限 / 读数时刻 / 是否新鲜。
     * 只出这两个数值字段，不含入口返回的其它内容。
     */
    function status(nowMs = now()) {
        return {
            enabled,
            refreshMs,
            staleMs,
            policy: { ...EXTERNAL_INFLIGHT_POLICY },
            targets: EXTERNAL_INFLIGHT_TARGETS.map(target => {
                const reading = readings.get(target.provider) ?? null;
                return {
                    provider: target.provider,
                    label: target.label,
                    reserve: target.reserve,
                    inflight: reading ? reading.inflight : null,
                    maxConcurrent: reading ? reading.maxConcurrent : null,
                    readAt: reading ? reading.at : 0,
                    fresh: Boolean(reading) && nowMs - reading.at <= staleMs
                };
            })
        };
    }

    return { start, stop, refresh, check, noteRejection, status };
}
