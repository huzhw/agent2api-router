/**
 * 会话 → 渠道 绑定锁（会话粘渠道）。
 *
 * 问题背景（架构师反馈）：会话 id 以前只写进请求流水，不参与选路。每个请求都按全局排序
 * 重新选渠道，而「最久没服务」这个平局键会让评分相近的渠道轮流被选中 —— 同一个会话的
 * 几十次请求散落到好几条「渠道 × 模型」上，多会话之间互相争抢渠道，实时链路看起来一直在乱跳。
 *
 * 本模块口径：
 * - 键 = 会话 id（客户端带来的 session id；没有会话 id 的请求不参与绑定）；
 * - 值 = 绑定的渠道（provider）+ 模型（model）+ 到期时刻；
 * - 滑动续期：每次请求都把到期时刻推到 now + 10 分钟，空闲超过 10 分钟才过期；
 * - 锁位：每条渠道（族）能绑定的会话数不超过该渠道的并发上限（与 `maxInFlightOf` 同口径）；
 * - 释放：锁定渠道硬不可用、或本单失败要换渠道时释放绑定，下一单重新选路并改绑。
 *
 * 只存进程内存：不写 Redis、不写库；重启后第一单重新绑定。
 */

/** 会话绑定空闲过期时长（毫秒）：10 分钟。 */
export const SESSION_BIND_TTL_MS = 10 * 60 * 1000;

/**
 * 建一份会话绑定表。
 */
export function createSessionBinding() {
    /** 会话 id → { provider, model, familyKey, until, at } */
    const bindings = new Map();
    /** 族键 → 该族当前绑定的会话数（锁位计数） */
    const counts = new Map();

    /**
     * 规范化会话 id：非字符串 / 空白都当作「没有会话 id」。
     *
     * @param {*} sessionId 原始会话 id
     * @returns {string}
     */
    function normalizeId(sessionId) {
        if (sessionId === null || sessionId === undefined) {
            return '';
        }
        const text = String(sessionId).trim();
        return text;
    }

    /**
     * 释放某族的一个锁位（计数到 0 时整项删掉）。
     *
     * @param {string} familyKey 族键
     */
    function releaseSlot(familyKey) {
        const count = counts.get(familyKey);
        if (count === undefined) {
            return;
        }
        if (count <= 1) {
            counts.delete(familyKey);
            return;
        }
        counts.set(familyKey, count - 1);
    }

    /**
     * 清理过期绑定：过期会话不再占锁位，新会话能绑到这条渠道。
     *
     * @param {number} [now] 当前时刻
     */
    function sweep(now = Date.now()) {
        for (const [sessionId, item] of bindings) {
            if (item.until > now) {
                continue;
            }
            bindings.delete(sessionId);
            releaseSlot(item.familyKey);
        }
    }

    /**
     * 这条渠道族当前占用的会话锁位数。
     *
     * @param {string} familyKey 族键
     * @returns {number}
     */
    function heldOf(familyKey) {
        const count = counts.get(familyKey);
        if (count === undefined) {
            return 0;
        }
        return count;
    }

    /**
     * 查会话当前绑定的渠道（查到即滑动续期）。
     *
     * @param {string} sessionId 会话 id
     * @param {number} [now] 当前时刻
     * @returns {{provider: string, model: string, familyKey: string}|null} 没绑定或已过期返回 null
     */
    function lookup(sessionId, now = Date.now()) {
        const key = normalizeId(sessionId);
        if (!key) {
            return null;
        }
        sweep(now);
        const item = bindings.get(key);
        if (!item) {
            return null;
        }
        if (item.until <= now) {
            return null;
        }
        // 滑动续期：每次请求把到期时刻往后推
        item.until = now + SESSION_BIND_TTL_MS;
        item.at = now;
        return {
            provider: item.provider,
            model: item.model,
            familyKey: item.familyKey
        };
    }

    /**
     * 给会话绑定渠道（新建或改绑）。
     *
     * 锁位口径：绑定前看该渠道族当前绑定的会话数是否已达上限（渠道并发上限）；
     * 已满且不是同族续期时拒绝绑定（返回 false），由调用方换一条渠道或等锁位释放。
     *
     * @param {string} sessionId 会话 id
     * @param {string} provider 渠道（复合键）
     * @param {string} model 模型
     * @param {{familyKey: string, maxSessions: number, now?: number}} options
     * @returns {boolean} 是否绑定成功
     */
    function bind(sessionId, provider, model, options) {
        const key = normalizeId(sessionId);
        if (!key) {
            return false;
        }
        if (!options || typeof options !== 'object') {
            return false;
        }
        let rawFamily = '';
        if (typeof options.familyKey === 'string') {
            rawFamily = options.familyKey;
        }
        const familyKey = rawFamily.trim();
        if (!familyKey) {
            return false;
        }
        let now = Date.now();
        if (Number.isFinite(Number(options.now))) {
            now = Number(options.now);
        }
        sweep(now);
        const existing = bindings.get(key);
        // 已经绑在同一条渠道族上：只续期，不占新锁位
        if (existing && existing.familyKey === familyKey) {
            existing.provider = provider;
            existing.model = model;
            existing.until = now + SESSION_BIND_TTL_MS;
            existing.at = now;
            return true;
        }
        const maxSessions = Number(options.maxSessions);
        if (!Number.isFinite(maxSessions) || maxSessions < 1) {
            return false;
        }
        if (heldOf(familyKey) >= maxSessions) {
            return false;
        }
        if (existing) {
            releaseSlot(existing.familyKey);
        }
        bindings.set(key, {
            provider,
            model,
            familyKey,
            until: now + SESSION_BIND_TTL_MS,
            at: now
        });
        counts.set(familyKey, heldOf(familyKey) + 1);
        return true;
    }

    /**
     * 释放会话绑定（渠道硬不可用 / 本单失败换渠道时调用）。
     *
     * @param {string} sessionId 会话 id
     * @param {number} [now] 当前时刻
     * @returns {boolean} 是否确实释放了一条绑定
     */
    function release(sessionId, now = Date.now()) {
        const key = normalizeId(sessionId);
        if (!key) {
            return false;
        }
        const item = bindings.get(key);
        if (!item) {
            return false;
        }
        bindings.delete(key);
        if (item.until > now) {
            releaseSlot(item.familyKey);
        }
        return true;
    }

    /**
     * 只读快照（排查 / 测试用）：按最近使用倒序。
     *
     * @param {number} [now] 当前时刻
     * @returns {Array<object>}
     */
    function snapshot(now = Date.now()) {
        sweep(now);
        const rows = [];
        for (const [sessionId, item] of bindings) {
            rows.push({
                sessionId,
                provider: item.provider,
                model: item.model,
                familyKey: item.familyKey,
                until: item.until,
                at: item.at
            });
        }
        rows.sort((left, right) => right.at - left.at);
        return rows;
    }

    return {
        lookup,
        bind,
        release,
        heldOf,
        snapshot,
        sweep
    };
}
