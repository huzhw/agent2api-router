import { readGatewayKey } from './config.js';
import { createGatewayClient } from './gatewayClient.js';

/**
 * 网关补签开关（签到条目的 retryTime）**只读**展示。
 *
 * ── 为什么要看它 ──────────────────────────────────────────────
 * 网关的「定时补签」是一次性批处理：当天所有未签账号在同一个 tick 里逐个打完，
 * 同渠道多个号落在同一秒（2026-12-01 16:20:07 实测，Trae 直接回「本日签到已暂停
 * 自动重试」）。所以补签轮必须关着，由本服务的 checkinMakeup 逐号错峰补。
 *
 * 开关就是签到条目的 `retryTime`：空串 = 关（网关 core/auto_checkin/times.rs 的
 * `retry_time.is_empty()` 判定），有值 = 网关会在那个时刻自己补。
 *
 * ── 只读，不改 ────────────────────────────────────────────────
 * 网关签到中心页面能改这个字段，改了 Router 收不到通知。这里只把当前值读出来
 * 显示给人看，发现开着就由人去网关关 —— Router 不代写签到条目。
 *
 * 红线：不写 agent2api.db、不写网关配置、不调网关的写接口。
 */

/** 状态缓存时长：页面 10 秒轮询一次，没必要每次都打网关 */
const CACHE_TTL_MS = 30 * 1000;

/**
 * 补签轮开着吗：只看 retryTime 有没有值。
 *
 * @param {object} entry 网关返回的一条签到条目
 * @returns {boolean}
 */
export function retryRoundOpen(entry) {
    const retryTime = String(entry?.retryTime ?? '').trim();
    return retryTime !== '';
}

/**
 * 把网关返回的条目折成页面要的摘要（只给数量，不带 providers 明细）。
 *
 * @param {object} entry
 * @returns {object}
 */
function entrySummary(entry) {
    return {
        id: String(entry?.id ?? ''),
        label: String(entry?.label ?? ''),
        displayLabel: String(entry?.displayLabel ?? entry?.time ?? ''),
        enabled: entry?.enabled === true,
        time: String(entry?.time ?? ''),
        timeEnd: String(entry?.timeEnd ?? ''),
        retryTime: String(entry?.retryTime ?? ''),
        retryOpen: retryRoundOpen(entry),
        providerCount: Array.isArray(entry?.providers) ? entry.providers.length : 0
    };
}

/**
 * 创建网关补签开关读数器（只读）。
 *
 * @param {object} options
 * @param {object} options.config     运行时配置（网关地址、凭据文件、同步超时）
 * @param {Function} [options.logLine] 日志函数 (scope, message)
 * @param {object} [options.client]   可注入的网关客户端（测试用）
 */
export function createGatewayCheckinSwitch({ config, logLine = () => {}, client = null }) {
    const gateway = client ?? createGatewayClient(config);

    /** 最近一次读数 */
    let state = { ok: false, at: 0, error: '', masterEnabled: false, defaultRetryTime: '', entries: [] };
    let pending = null;

    /**
     * 每次请求现读 Key（不落地）。
     * 注入了自己的客户端（测试）时 config 里可能没有 gateway 段，此时跳过。
     */
    function applyKey() {
        if (!config?.gateway?.apiKeyEnv) {
            return;
        }
        gateway.setKey(readGatewayKey(config));
    }

    /** 打一次网关，取最新读数。 */
    async function read() {
        applyKey();
        const data = await gateway.checkinSchedules();
        return {
            masterEnabled: data.enabled === true,
            defaultRetryTime: data.defaultRetryTime,
            entries: data.schedules.map(entrySummary)
        };
    }

    /**
     * 读状态（带 30 秒缓存与并发合并）；网关不通时保留上次读数并带 error。
     *
     * @param {boolean} force 是否跳过缓存
     */
    async function status(force = false) {
        if (!force && state.at > 0 && Date.now() - state.at < CACHE_TTL_MS) {
            return { ...state };
        }
        if (!pending) {
            pending = read().finally(() => {
                pending = null;
            });
        }
        try {
            const fresh = await pending;
            state = { ok: true, at: Date.now(), error: '', ...fresh };
        } catch (error) {
            state = { ...state, ok: false, error: String(error?.message ?? error) };
            logLine('makeup', `读取网关补签开关失败：${state.error}`);
        }
        return { ...state };
    }

    return { status };
}
