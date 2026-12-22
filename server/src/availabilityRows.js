/**
 * 可用渠道逐条表（大屏「可用渠道」表格用）：把调度器探测结果摊成「一族一行」。
 *
 * 口径与 `/api/router/availability` 的 `available` / `total` 完全一致（按渠道族去重）：
 * - `available`：正常梯队此刻能接，按调度顺序排（第一条就是现在真会打的那条）；
 * - `candidate`：候选梯队能接（第二梯队，正常渠道能接时不参与）—— 单独一档，不混进可用数；
 * - `blocked`：接不了，带原因码（渠道级优先：退避 / 并发满 / 换号锁 / 外部闸；
 *   成员级其次：条目下没有过门卫的账号 / 条目被排除 / 模型已停用…）与明细文字。
 *
 * 纯函数：只吃探测结果与族表，不碰运行态、不碰网关。
 */

import { familyKeyOf } from '../../shared/channelFamily.js';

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
 * @param {object|null} input.candidates 候选梯队 probe 结果（candidatesOnly）
 * @param {Set<string>} input.families 分母：有账号的渠道族集合（与 total 同源）
 * @param {Map<string, string[]>} input.familyMap 族表（族键 → 成员复合键）
 * @param {boolean} input.candidateConfigured 是否配置了候选名单
 * @returns {Array<object>} 一行一族：
 *   { family, members, state, candidate, model, accounts, reason, detail }
 */
export function buildAvailabilityRows({ normal, candidates, families, familyMap, candidateConfigured }) {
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
                model: item.model ?? null,
                accounts: Number(item.accounts) || 0,
                reason: null,
                detail: ''
            });
        }
    }

    // 候选族的识别：正常梯队探测把它们记成 candidateHeld（正常渠道能接时不参与选路）
    const candidateFamilies = new Set();
    for (const row of normal?.rejectedRows ?? []) {
        if (row.reason === 'candidateHeld') {
            candidateFamilies.add(familyOf(row.provider));
        }
    }

    const normalReason = collectPrimaryReason(normal, familyOf);
    const candidateReason = collectPrimaryReason(candidates, familyOf);

    // ③ 接不了的：按分母族补全（保证行数 = total；候选族用候选梯队探测的原因，
    //    不拿正常梯队那条 candidateHeld 当「不可用原因」）
    for (const family of families) {
        if (seen.has(family)) {
            continue;
        }
        const isCandidate = candidateFamilies.has(family);
        const hit = isCandidate ? (candidateReason.get(family) ?? null) : (normalReason.get(family) ?? null);
        push({
            family,
            state: 'blocked',
            candidate: isCandidate,
            model: null,
            accounts: 0,
            // 有账号但池里一个条目都没有的渠道（探测看不到它）：原因记「没有可服务条目」，不留空
            reason: hit?.reason ?? 'noEntry',
            detail: hit?.detail ?? '没有可服务条目'
        });
    }

    return rows;
}
