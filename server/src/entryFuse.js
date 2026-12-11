/**
 * 条目级熔断（通用）：同一「渠道 × 模型」被上游反复明确拒绝时，只摘这个条目，不罚整条渠道。
 *
 * 为什么单列一层（2026-12-11）：
 * 一条必挂的条目（上游对这个模型没额度 / 不给用，如 minimax-code 的 MiniMax-M4 回 1008）
 * 每次被选中都会走通用罚则「锁号 + 退避整条渠道」，同渠道里能用的其它模型被一起罚下场，
 * 渠道等于报废 —— 实测 M4 每天被撞几次，每次都把整条 minimax-code 打死，好用的
 * MiniMax-M3.1-Flash 根本轮不到上场。
 *
 * 两级处置（阈值见 shared/failureDurations.js 的 ENTRY_FUSE_POLICY）：
 * - 第 1 级「条目熔断」：窗口内命中 ≥ tripHits 次且涉及 ≥ tripAccounts 个不同账号
 *   → 只把该条目排除 excludeSec，到期自动恢复；不锁号、不退避渠道、不计 429 升级；
 * - 第 2 级「自动停用」：24 小时内熔断 ≥ disableTrips 次且首次熔断距今 ≥ disableSpanSec
 *   （跨时段才算一直访问不通），或窗口内命中 ≥ disableHits 次、涉及 ≥ disableAccounts 个
 *   账号且首末命中跨度 ≥ heavySpanSec → 由调用方写进 Router 停用名单，要人工恢复。
 *
 * 护栏：调用方传 hasOtherEntry 时，只有「该渠道还有别的可用条目」才摘 —— 单条目渠道
 * 交回通用罚则（不然整条渠道就没了）。
 *
 * 计数纯内存：重启清零（与外部并发闸的升级计数同口径）。落地的状态在别处 ——
 * 条目排除写 channelState（Redis 写穿），停用名单写 MySQL（modelDisableStore.js）。
 */

import { ENTRY_FUSE_POLICY } from '../../shared/failureDurations.js';

/**
 * 计入熔断的失败类别：上游明确拒绝这一单（额度 / 限流 / 拒绝访问 / 繁忙）。
 * 不算的：5xx / 超时 / 网络（上游本身不稳定，退避渠道就够）、客户端参数错（请求形态问题）、
 * 账号凭证类（401 / 403 凭证 / 特性限制 —— 换号即可，不是模型不可用）、
 * 号×模型权限（已有专门的账号×模型排除）、内容拒答 / 组内无成员（已有专门处置）。
 */
export const FUSE_COUNTED_KINDS = Object.freeze(['rateLimit', 'quota', 'upstreamBusy', 'upstreamRefused']);

/**
 * 建一个熔断计数器。
 *
 * @param {object} [policy] 阈值策略（缺省 shared/failureDurations.js 的 ENTRY_FUSE_POLICY）
 * @returns {object} { note, snapshot, reset }
 */
export function createEntryFuse(policy = ENTRY_FUSE_POLICY) {
    /** key（provider\u0000model）→ { hits: [{at, accountId}], accounts: Set<string>, trips: number[] } */
    const entries = new Map();

    function keyOf(provider, model) {
        return `${String(provider ?? '')}\u0000${String(model ?? '')}`;
    }

    /** 丢掉窗口外的命中与过期的熔断记录。 */
    function prune(entry, now) {
        const hitStart = now - Number(policy.windowSec) * 1000;
        let index = 0;
        while (index < entry.hits.length && entry.hits[index].at < hitStart) {
            index += 1;
        }
        if (index > 0) {
            entry.hits = entry.hits.slice(index);
        }
        // 账号集合按窗口内的命中重算：命中被剪掉后那个账号不该继续算进「跨了几个号」
        entry.accounts = new Set(entry.hits.map(hit => hit.accountId).filter(Boolean));
        const tripStart = now - Number(policy.disableWindowSec) * 1000;
        entry.trips = entry.trips.filter(at => at >= tripStart);
    }

    /** 这条失败算不算「上游明确拒绝」。 */
    function countedKind(decision) {
        if (!decision || typeof decision !== 'object') {
            return false;
        }
        return FUSE_COUNTED_KINDS.includes(String(decision.kind ?? ''));
    }

    /**
     * 记一次失败并判定处置级别。
     *
     * @param {object} input
     * @param {string} input.provider 复合渠道键（接入id::渠道id）
     * @param {string} input.model 上游模型 id
     * @param {string} input.accountId 这次失败落在哪个号
     * @param {object} input.decision 失败决策（只认 FUSE_COUNTED_KINDS 里的 kind）
     * @param {number} [input.now] 当前时刻
     * @param {Function|null} [input.hasOtherEntry] 该渠道此刻是否还有别的可用条目
     * @returns {{counted: boolean, hits: number, accounts: number, spanSec: number, trips: number, level: number, guarded: boolean}}
     *          level：0 = 不熔断；1 = 只摘条目；2 = 摘条目并升级为自动停用
     */
    function note({ provider = '', model = '', accountId = '', decision = null, now = Date.now(), hasOtherEntry = null } = {}) {
        const result = { counted: false, hits: 0, accounts: 0, spanSec: 0, trips: 0, level: 0, guarded: false };
        if (!provider || !model || !countedKind(decision)) {
            return result;
        }
        const key = keyOf(provider, model);
        const entry = entries.get(key) ?? { hits: [], accounts: new Set(), trips: [] };
        entries.set(key, entry);
        prune(entry, now);
        entry.hits.push({ at: now, accountId: String(accountId ?? '') });
        entry.accounts = new Set(entry.hits.map(hit => hit.accountId).filter(Boolean));
        result.counted = true;
        result.hits = entry.hits.length;
        result.accounts = entry.accounts.size;
        result.spanSec = Math.floor((entry.hits[entry.hits.length - 1].at - entry.hits[0].at) / 1000);
        if (result.hits < Number(policy.tripHits) || result.accounts < Number(policy.tripAccounts)) {
            return result;
        }
        // 护栏：该渠道没有别的可用条目时交回通用罚则（摘了也没得换，等于整条渠道静默停摆）
        if (typeof hasOtherEntry === 'function' && hasOtherEntry() !== true) {
            result.guarded = true;
            return result;
        }
        // 第 2 级升级条件跨时段才成立：一次请求里连撞几个号不算「一直访问不通」
        const firstTripAge = entry.trips.length > 0 ? now - entry.trips[0] : 0;
        const tripsUpgrade = entry.trips.length >= Number(policy.disableTrips)
            && firstTripAge >= Number(policy.disableSpanSec) * 1000;
        const heavyUpgrade = result.hits >= Number(policy.disableHits)
            && result.accounts >= Number(policy.disableAccounts)
            && result.spanSec >= Number(policy.heavySpanSec);
        entry.trips.push(now);
        result.trips = entry.trips.length;
        result.level = (tripsUpgrade || heavyUpgrade) ? 2 : 1;
        return result;
    }

    /**
     * 当前计数快照（诊断 / 页面「熔断观察」用）：按窗口内命中数从多到少。
     * 窗口内既没命中也没熔断记录的条目顺手清掉，Map 不会无限长。
     */
    function snapshot(now = Date.now()) {
        const rows = [];
        for (const [key, entry] of entries) {
            prune(entry, now);
            if (entry.hits.length === 0 && entry.trips.length === 0) {
                entries.delete(key);
                continue;
            }
            const separator = key.indexOf('\u0000');
            rows.push({
                provider: key.slice(0, separator),
                model: key.slice(separator + 1),
                hits: entry.hits.length,
                accounts: entry.accounts.size,
                trips: entry.trips.length,
                firstHitAt: entry.hits[0]?.at ?? null,
                lastHitAt: entry.hits[entry.hits.length - 1]?.at ?? null
            });
        }
        return rows.sort((left, right) => right.hits - left.hits);
    }

    /** 清空计数（单测 / 人工重置用）。 */
    function reset() {
        entries.clear();
    }

    return { note, snapshot, reset };
}

/** 进程内共用的熔断计数器（proxy 失败落地时调用）。 */
export const entryFuse = createEntryFuse();
