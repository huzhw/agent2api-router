/**
 * 积分 / 额度到期读数：一个账号「最快到期」的那一笔（纯函数，前后端共用）。
 *
 * 口径与网关原生 creditExpiryOf 一致：
 * - 只认真正会作废的积分包（credits[].expireAt）与额度窗口（windows[].expiresAt）；
 * - snapshot（快照读数）、daily（每日回满，expireAt 只是周期边界）、record（流水记录）、
 *   unlimited（没有花完的概念）都不参与；
 * - resetsAt 是周期重置，不是到期，不参与；
 * - 只算还没过期、且还有剩余（remain / remaining / 百分比 > 0）的那一笔。
 *
 * 调度器用它给「换号时候选账号」排序（到期优先），账号页用它显示「积分到期」列，
 * 两侧同一份判据，避免页面看到的顺序和调度器实际挑号对不上。
 */

/** 数值字段 → number 或 null（空串、非数字都算「不知道」，不落成 0）。 */
function numberOrNull(value) {
    if (typeof value !== 'number' && typeof value !== 'string') {
        return null;
    }
    if (typeof value === 'string' && !value.trim()) {
        return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/**
 * 最快到期的一笔积分包 / 额度窗口。
 *
 * @param {object|null} usage 账号余额读数（registry.buildUsageView 的产物）
 * @param {number} now 当前毫秒时刻
 * @returns {{at:number, source:string, remain:number|null, percent:number|null, unit:string, unlimited:boolean}|null}
 *          没有可读到期的读数时返回 null（页面写「—」，调度器排到最后）。
 */
export function soonestCreditExpiry(usage, now = Date.now()) {
    if (!usage || typeof usage !== 'object' || usage.error) {
        return null;
    }
    let soonest = null;
    // 积分包：排除快照 / 每日回满 / 流水 / 不限额度四类
    for (const pack of Array.isArray(usage.credits) ? usage.credits : []) {
        if (!pack || typeof pack !== 'object') {
            continue;
        }
        if (pack.snapshot === true || pack.daily === true || pack.record === true || pack.unlimited === true) {
            continue;
        }
        const expireAt = numberOrNull(pack.expireAt);
        const remain = numberOrNull(pack.remain) ?? numberOrNull(pack.balance);
        const percent = numberOrNull(pack.remainingPercent);
        const left = remain ?? percent;
        if (expireAt === null || expireAt <= now || left === null || left <= 0) {
            continue;
        }
        if (soonest === null || expireAt < soonest.at) {
            soonest = {
                at: expireAt,
                source: String(pack.name || '').trim() || '积分包',
                remain,
                percent: remain === null ? percent : null,
                unit: typeof pack.unit === 'string' ? pack.unit : '',
                unlimited: false
            };
        }
    }
    // 额度窗口：MiniMax 的 Credits 窗口这类，窗口自带 expiresAt
    for (const row of Array.isArray(usage.windows) ? usage.windows : []) {
        if (!row || typeof row !== 'object' || row.aside === true) {
            continue;
        }
        const expiresAt = numberOrNull(row.expiresAt);
        const remaining = numberOrNull(row.remaining);
        const percent = numberOrNull(row.remainingPercent);
        const unlimited = row.unlimited === true;
        if (expiresAt === null || expiresAt <= now) {
            continue;
        }
        if (!unlimited && (remaining ?? percent) === null) {
            continue;
        }
        if (!unlimited && (remaining ?? percent) <= 0) {
            continue;
        }
        if (soonest === null || expiresAt < soonest.at) {
            const windowName = [row.window, row.label].find(value => typeof value === 'string' && value.trim()) || '';
            soonest = {
                at: expiresAt,
                source: [row.group, windowName].filter(Boolean).join(' · ') || '额度窗口',
                remain: unlimited ? null : remaining,
                percent: unlimited ? null : (remaining === null ? percent : null),
                unit: typeof row.unit === 'string' ? row.unit : '',
                unlimited
            };
        }
    }
    return soonest;
}

/**
 * 调度器用的「到期优先」排序键：账号最快到期的毫秒时刻；读不到 / 快照过期返回 null。
 *
 * @param {object|null} account 归一化账号（含 usage）
 * @param {number} now 当前毫秒时刻
 * @param {number} freshSec 读数新鲜度门槛（秒）；0 = 不检查新鲜度
 * @returns {number|null} 到期时刻（毫秒），未知返回 null
 */
export function creditExpiryOrderOf(account, now = Date.now(), freshSec = 0) {
    const usage = account?.usage;
    if (!usage || typeof usage !== 'object' || usage.error || usage.stale === true) {
        return null;
    }
    if (freshSec > 0) {
        const at = numberOrNull(usage.at) ?? numberOrNull(usage.lastSuccessAt);
        if (at === null || now - at > freshSec * 1000) {
            return null;
        }
    }
    const soonest = soonestCreditExpiry(usage, now);
    return soonest === null ? null : soonest.at;
}
