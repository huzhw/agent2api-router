/**
 * 会话实际上下文样本（供调度器按真实会话大小校准上下文估算）。
 *
 * 为什么需要：调度器只能按请求体「字符数 ÷ estimateCharsPerToken」估上下文，
 * 实测字符估算比上游真实 prompt_tokens 高 1.8～2.6 倍（工具定义 / 结构化 JSON 占比大），
 * 会把 9 万 token 的会话估成 20 万以上，足以把档位顶到不需要的大规格。
 *
 * 口径：
 * - 每次成功响应带 usage.prompt_tokens 时，记下「该次真实 prompt_tokens + 该次字符估算值」；
 * - 下一次同一会话选路时，用上次的真实值 ÷ 估算值得到校准比例，乘到本轮字符估算上；
 * - 只存进程内存：不写 Redis / 库；空闲超过 SESSION_CONTEXT_TTL_MS（10 分钟）过期；
 * - 没带会话 id、没有历史样本、上游没回 prompt_tokens → 调用方回退字符估算。
 */

import { SESSION_BIND_TTL_MS } from './sessionBinding.js';

/** 会话上下文样本空闲过期时长：与渠道会话绑定同一口径（10 分钟） */
export const SESSION_CONTEXT_TTL_MS = SESSION_BIND_TTL_MS;

/**
 * 建一份会话上下文样本表。
 */
export function createSessionContext() {
    /** 会话 id → { promptTokens, estimate, until, at } */
    const samples = new Map();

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
        return String(sessionId).trim();
    }

    /**
     * 清理过期样本，避免长时间运行后 Map 无限增长。
     *
     * @param {number} [now] 当前时刻
     */
    function sweep(now = Date.now()) {
        for (const [sessionId, item] of samples) {
            if (item.until > now) {
                continue;
            }
            samples.delete(sessionId);
        }
    }

    /**
     * 记下某会话最近一次成功响应的真实 prompt_tokens 与该次请求的字符估算值。
     *
     * @param {string} sessionId 会话 id
     * @param {{promptTokens: number, estimate: number, now?: number}} sample 样本
     * @returns {boolean} 是否记录成功（缺关键字段 / 非正数返回 false）
     */
    function note(sessionId, sample) {
        const key = normalizeId(sessionId);
        if (!key || !sample || typeof sample !== 'object') {
            return false;
        }
        const promptTokens = Number(sample.promptTokens);
        const estimate = Number(sample.estimate);
        if (!Number.isFinite(promptTokens) || promptTokens <= 0) {
            return false;
        }
        if (!Number.isFinite(estimate) || estimate <= 0) {
            return false;
        }
        let now = Date.now();
        if (Number.isFinite(Number(sample.now))) {
            now = Number(sample.now);
        }
        sweep(now);
        samples.set(key, {
            promptTokens,
            estimate,
            until: now + SESSION_CONTEXT_TTL_MS,
            at: now
        });
        return true;
    }

    /**
     * 查某会话最近一次成功响应的上下文样本（只读，不续期）。
     *
     * @param {string} sessionId 会话 id
     * @param {number} [now] 当前时刻
     * @returns {{promptTokens: number, estimate: number}|null} 无样本或已过期返回 null
     */
    function lookup(sessionId, now = Date.now()) {
        const key = normalizeId(sessionId);
        if (!key) {
            return null;
        }
        sweep(now);
        const item = samples.get(key);
        if (!item) {
            return null;
        }
        if (item.until <= now) {
            return null;
        }
        return {
            promptTokens: item.promptTokens,
            estimate: item.estimate
        };
    }

    return {
        note,
        lookup,
        sweep
    };
}
