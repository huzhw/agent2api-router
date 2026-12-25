/**
 * 外部并发闸的纯逻辑：前后端同一份（调度判定与页面文案同口径，不含任何运行时依赖）。
 *
 * 用在「渠道的上游是别的号池入口」这种链路上：入口（如面板的 /wbhub/v1）有自己的并发总闸，
 * 而且同一份额度还有别的调用方在用，本路由只看自己的并发数不知道入口已经满了。
 *
 * 判定口径：入口按「处理中 >= 上限」拒请求，本路由每发一个会让入口处理中 +1，
 * 所以要求「发出去之后」仍给入口的其它调用方留够 reserve 路：
 *   处理中 + 1 + reserve <= 上限  → 放行
 *   否则                       → 这次不发（只跳过，不写冷却）
 *
 * 读数不完整（缺处理中或缺上限）一律放行：不拿缺数当满载。
 */
import { EXTERNAL_INFLIGHT_POLICY } from './failureDurations.js';

/** 入口以「并发已满」拒掉请求时带的业务码（面板统一网关） */
export const PANEL_INFLIGHT_CODE = 'panel_inflight_limit';

/**
 * 闸的目标：哪个渠道的上游是哪个入口、给其它调用方留几路、这条渠道属于哪个接入。
 * 渠道 id 是裸渠道 id（接入层的渠道用它自己的渠道 id）。
 * 渠道删了 / 换了 id 要同步这里：旧的自定义提供商渠道 `custom-4d3e7712d39c` 已从网关删除，目标一并撤掉；
 * WorkBuddy 2026-12-25 改由 Agent2API 网关的官方 workbuddy 插件接管（provider=`workbuddy`，
 * 属 agent2api 接入），旧 hub 直连接入 `workbuddy2api::wb` 与面板 `wbhub` 入口都已退役。
 *
 * 读数地址仍是面板的「统一网关」总览：Router 不经过面板，这份在飞数现在只反映 DSH 那侧的流量。
 * 留着这道闸的意义是「DSH 忙的时候 Router 让路」，两边共用同一批 WorkBuddy 号与上游额度。
 */
export const EXTERNAL_INFLIGHT_TARGETS = [
    {
        provider: 'workbuddy',
        access: 'agent2api',
        label: 'WorkBuddy 账号池（Agent2API 网关 · 官方 workbuddy 插件）',
        /** 入口并发读数地址（面板「统一网关」总览，本机无鉴权；统计的是 DSH 那侧的在飞） */
        url: 'http://127.0.0.1:18787/api/uni/overview',
        reserve: EXTERNAL_INFLIGHT_POLICY.reserve
    }
];

/** 按渠道 id 取闸的目标；没有闸的渠道返回 null（不拦）。 */
export function targetOf(provider) {
    const key = String(provider ?? '').trim();
    if (!key) {
        return null;
    }
    return EXTERNAL_INFLIGHT_TARGETS.find(target => target.provider === key) ?? null;
}

/**
 * 读数归一：null / undefined / 空串视为「没读到」，返回 null；其余转数字（非有限数也返回 null）。
 *
 * @param {unknown} value 原始读数
 * @returns {number|null} 数字或 null
 */
function numberOrNull(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/**
 * 判定这次发不发。
 *
 * @param {object|null} snapshot 入口读数 { inflight, maxConcurrent }
 * @param {object} [options]
 * @param {number} [options.reserve] 给入口其它调用方留的路数
 * @returns {null|{ reason: string }} null = 放行；否则返回不发的原因（写进选路决策快照）
 */
export function decideExternalInflight(snapshot, { reserve = EXTERNAL_INFLIGHT_POLICY.reserve } = {}) {
    // 先判空再转数字：Number(null) === 0、Number('') === 0，直接转会把手里的空字段
    // 当成「处理中 0」，入口上限小时反而可能算出「满了」而误拦 —— 与「读数不完整一律放行」相反。
    const inflight = numberOrNull(snapshot?.inflight);
    const max = numberOrNull(snapshot?.maxConcurrent);
    if (inflight === null || max === null || max <= 0) {
        return null;
    }
    if (inflight + 1 + reserve <= max) {
        return null;
    }
    return {
        reason: `入口进行中 ${inflight} / 上限 ${max}，本路由要给其它调用方留 ${reserve} 路`
    };
}
