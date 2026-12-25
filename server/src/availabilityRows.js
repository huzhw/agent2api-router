/**
 * 可用渠道读数（大屏「可用渠道」表格用）：把调度器探测结果摊成「一族一行」，
 * 并按梯队汇总「可用数 / 分母」。
 *
 * 逐条表四档（按渠道族去重）：
 * - `available`：正常梯队此刻能接，按调度顺序排（第一条就是现在真会打的那条）；
 * - `candidate`：候选梯队能接（第二梯队，正常渠道能接时不参与）—— 单独一档，不混进可用数；
 * - `backup`：备选梯队能接（第三梯队，正常与候选渠道能接时不参与）—— 单独一档；
 * - `blocked`：接不了，带原因码（渠道级优先：退避 / 并发满 / 换号锁 / 外部闸；
 *   成员级其次：条目下没有过门卫的账号 / 条目被排除 / 模型已停用…）与明细文字。
 *
 * 汇总三档（`summarizeTiers`）：分母也按梯队拆开，正常梯队的分母不含候选 / 备选族，
 * 否则第一梯队永远填不满「可用 / 总数」，可用率还会被后备渠道稀释。
 *
 * 纯函数：只吃探测结果与族表，不碰运行态、不碰网关。
 */

import { familyKeyOf } from '../../shared/channelFamily.js';
import { TIER_NORMAL, TIER_CANDIDATE, TIER_BACKUP } from '../../shared/channelTier.js';

/**
 * 从一次探测结果里按族归并「主因」。
 *
 * 优先级：渠道级淘汰（`rejectedRows`，整条渠道不行）压过成员级淘汰（`droppedRows`，条目不行）。
 * 成员级里同一族多个条目原因不同时，取出现次数最多的那个（并列取先出现的）。
 *
 * @param {object|null} result 调度器 probe 结果（含 rejectedRows / droppedRows）
 * @param {(provider: string) => string} familyOf provider 复合键 → 族键
 * @returns {Map<string, {reason: string, detail: string}>} 族键 → 主因
 */
function collectPrimaryReason(result, familyOf) {
    const byFamily = new Map();
    // 渠道级淘汰：整条渠道只有一个主因（同族多个成员同一原因也只记一条）
    for (const row of result?.rejectedRows ?? []) {
        const family = familyOf(row.provider);
        if (!byFamily.has(family)) {
            byFamily.set(family, { reason: row.reason, detail: row.detail ?? '' });
        }
    }
    // 成员级淘汰：只给「没有渠道级原因」的族补主因，按原因出现次数取最多
    const counts = new Map();
    for (const row of result?.droppedRows ?? []) {
        const family = familyOf(row.provider);
        if (byFamily.has(family)) {
            continue;
        }
        let perFamily = counts.get(family);
        if (!perFamily) {
            perFamily = new Map();
            counts.set(family, perFamily);
        }
        const hit = perFamily.get(row.reason);
        if (hit) {
            hit.count += 1;
        } else {
            perFamily.set(row.reason, { count: 1, detail: row.detail ?? '' });
        }
    }
    for (const [family, perFamily] of counts) {
        let best = null;
        for (const [reason, entry] of perFamily) {
            if (best === null || entry.count > best.count) {
                best = { reason, detail: entry.detail, count: entry.count };
            }
        }
        if (best) {
            byFamily.set(family, { reason: best.reason, detail: best.detail });
        }
    }
    return byFamily;
}

/**
 * 组装「可用渠道」表格行。
 *
 * @param {object} input
 * @param {object|null} input.normal 正常梯队 probe 结果
 * @param {object|null} input.candidates 候选梯队 probe 结果（channelTier=candidate）
 * @param {object|null} input.backups 备选梯队 probe 结果（channelTier=backup）
 * @param {Set<string>} input.families 分母：有账号的渠道族集合（与 total 同源）
 * @param {Map<string, string[]>} input.familyMap 族表（族键 → 成员复合键）
 * @param {boolean} input.candidateConfigured 是否配置了候选名单
 * @param {boolean} input.backupConfigured 是否配置了备选名单
 * @returns {Array<object>} 一行一族：
 *   { family, members, state, candidate, backup, model, accounts, reason, detail }
 */
export function buildAvailabilityRows({ normal, candidates, backups, families, familyMap, candidateConfigured, backupConfigured }) {
    const familyOf = (provider) => familyKeyOf(provider, familyMap);
    const membersOf = (family) => {
        const members = familyMap instanceof Map ? familyMap.get(family) : null;
        return Array.isArray(members) && members.length > 0 ? members : [family];
    };

    const rows = [];
    const seen = new Set();
    const push = (row) => {
        if (seen.has(row.family)) {
            return;
        }
        seen.add(row.family);
        rows.push({ ...row, members: membersOf(row.family) });
    };

    // ① 正常梯队可用（按调度顺序：第一条就是真实选路会打的那条）
    for (const item of normal?.providers ?? []) {
        const family = familyOf(item.provider);
        push({
            family,
            state: 'available',
            candidate: false,
            backup: false,
            model: item.model ?? null,
            accounts: Number(item.accounts) || 0,
            reason: null,
            detail: ''
        });
    }

    // ② 候选梯队可用（第二梯队单独一档，不与可用相加）
    if (candidateConfigured) {
        for (const item of candidates?.providers ?? []) {
            const family = familyOf(item.provider);
            push({
                family,
                state: 'candidate',
                candidate: true,
                backup: false,
                model: item.model ?? null,
                accounts: Number(item.accounts) || 0,
                reason: null,
                detail: ''
            });
        }
    }

    // ③ 备选梯队可用（第三梯队单独一档，不与可用 / 候选相加）
    if (backupConfigured) {
        for (const item of backups?.providers ?? []) {
            const family = familyOf(item.provider);
            push({
                family,
                state: 'backup',
                candidate: false,
                backup: true,
                model: item.model ?? null,
                accounts: Number(item.accounts) || 0,
                reason: null,
                detail: ''
            });
        }
    }

    // 后备族的识别：正常梯队探测把它们记成 candidateHeld / backupHeld（正常渠道能接时不参与选路）
    const candidateFamilies = new Set();
    const backupFamilies = new Set();
    for (const row of normal?.rejectedRows ?? []) {
        if (row.reason === 'candidateHeld') {
            candidateFamilies.add(familyOf(row.provider));
        } else if (row.reason === 'backupHeld') {
            backupFamilies.add(familyOf(row.provider));
        }
    }

    const normalReason = collectPrimaryReason(normal, familyOf);
    const candidateReason = collectPrimaryReason(candidates, familyOf);
    const backupReason = collectPrimaryReason(backups, familyOf);

    // ④ 接不了的：按全部有账号族补全（行数 = 全部族数，含候选 / 备选；它们不占正常梯队分母。
    //    候选 / 备选族用各自梯队探测的原因，不拿正常梯队那条 candidateHeld / backupHeld 当「不可用原因」）
    for (const family of families) {
        if (seen.has(family)) {
            continue;
        }
        const isCandidate = candidateFamilies.has(family);
        const isBackup = !isCandidate && backupFamilies.has(family);
        let hit = normalReason.get(family) ?? null;
        if (isCandidate) {
            hit = candidateReason.get(family) ?? null;
        } else if (isBackup) {
            hit = backupReason.get(family) ?? null;
        }
        push({
            family,
            state: 'blocked',
            candidate: isCandidate,
            backup: isBackup,
            model: null,
            accounts: 0,
            // 有账号但池里一个条目都没有的渠道（探测看不到它）：原因记「没有可服务条目」，不留空
            reason: hit?.reason ?? 'noEntry',
            detail: hit?.detail ?? '没有可服务条目'
        });
    }

    return rows;
}

/**
 * 按梯队汇总「可用数 / 分母」：正常、候选、备选三档各报各的，禁止相加。
 *
 * 分母按族去重，每族只算进它所属的那一档（候选优先于备选，与调度器同一份判据）；
 * 分子只认本档探测出的可用族，并与梯队归属交叉核对 —— 某族已配进候选名单却出现在
 * 正常梯队探测里时不计入正常档，避免分子分母又错位。
 *
 * @param {object} input
 * @param {Set<string>} input.families 全部有账号的族键（分母来源）
 * @param {(family: string) => string} input.tierOf 族键 → 梯队名（normal / candidate / backup）
 * @param {Set<string>} input.normalAvailable 正常梯队探测出的可用族
 * @param {Set<string>} input.candidateAvailable 候选梯队探测出的可用族
 * @param {Set<string>} input.backupAvailable 备选梯队探测出的可用族
 * @returns {{normal: {available: number, total: number}, candidate: {available: number, total: number}, backup: {available: number, total: number}}}
 *   三档各自的可用数与分母（族去重）
 */
export function summarizeTiers({ families, tierOf, normalAvailable, candidateAvailable, backupAvailable }) {
    const totals = { normal: 0, candidate: 0, backup: 0 };
    for (const family of families) {
        const tier = tierOf(family);
        if (tier === TIER_CANDIDATE) {
            totals.candidate += 1;
        } else if (tier === TIER_BACKUP) {
            totals.backup += 1;
        } else {
            totals.normal += 1;
        }
    }

    /**
     * 数某档的可用族：只认归属本档的，串档的不算。
     *
     * @param {Set<string>} available 该梯队探测出的可用族
     * @param {string} tier 梯队名
     * @returns {number} 可用族数
     */
    function countAvailable(available, tier) {
        let count = 0;
        for (const family of available) {
            if (tierOf(family) === tier) {
                count += 1;
            }
        }
        return count;
    }

    return {
        normal: { available: countAvailable(normalAvailable, TIER_NORMAL), total: totals.normal },
        candidate: { available: countAvailable(candidateAvailable, TIER_CANDIDATE), total: totals.candidate },
        backup: { available: countAvailable(backupAvailable, TIER_BACKUP), total: totals.backup }
    };
}
