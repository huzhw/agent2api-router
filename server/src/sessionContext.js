/**
 * 会话实际用量样本（供调度器按上游返回的 token 数定档）。
 *
 * 为什么需要：调度器按请求体只能按「字符数 ÷ estimateCharsPerToken」粗估上下文，
 * 实测字符估算比上游真实 prompt_tokens 高 1.8～2.6 倍（工具定义 / 结构化 JSON 占比大）；
 * 上游在响应 usage 里已经返回了实际 token 数，下一次同会话选路应以它为准。
 *
 * 口径：
 * - 每次成功响应带 usage 时，记下 prompt_tokens / completion_tokens / total_tokens 与该次请求的字符粗估；
 * - 下一次同一会话选路时：上下文以 total_tokens 为锚，只补新增内容粗估差值（扣上一单 completion_tokens 防重复计）；
 *   输出需求用上一单 completion_tokens；详见 scheduler.js；
 * - 只存进程内存：不写 Redis / 库；空闲超过 SESSION_CONTEXT_TTL_MS（10 分钟）过期；
 * - 没带会话 id / 没有历史样本 / 上游没回 prompt_tokens → 调用方回退本轮字符粗估。
 */

import { SESSION_BIND_TTL_MS } from './sessionBinding.js';

/** 会话用量样本空闲过期时长：与渠道会话绑定同一口径（10 分钟） */
export const SESSION_CONTEXT_TTL_MS = SESSION_BIND_TTL_MS;

/**
 * 建一份会话用量样本表。
 */
export function createSessionContext() {
    /** 会话 id → { promptTokens, completionTokens, totalTokens, estimate, until, at } */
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
     * 记下某会话最近一次成功响应的实际用量与该次请求的字符粗估。
     * completion_tokens 缺失记 null（不拿 0 冒充）；total_tokens 缺失或小于
     * prompt_tokens 时按 prompt_tokens + completion_tokens（completion 未知按 0）补齐。
     *
     * @param {string} sessionId 会话 id
     * @param {{promptTokens: number, completionTokens?: number|null, totalTokens?: number|null, estimate: number, now?: number}} sample 样本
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
        let completionTokens = null;
        if (sample.completionTokens !== null && sample.completionTokens !== undefined && sample.completionTokens !== '') {
            const completionValue = Number(sample.completionTokens);
            if (Number.isFinite(completionValue) && completionValue >= 0) {
                completionTokens = completionValue;
            }
        }
        let totalTokens = 0;
        if (sample.totalTokens !== null && sample.totalTokens !== undefined && sample.totalTokens !== '') {
            const totalValue = Number(sample.totalTokens);
            if (Number.isFinite(totalValue) && totalValue > 0) {
                totalTokens = totalValue;
            }
        }
        let completionForTotal = 0;
        if (completionTokens !== null) {
            completionForTotal = completionTokens;
        }
        if (totalTokens < promptTokens) {
            totalTokens = promptTokens + completionForTotal;
        }
        let now = Date.now();
        if (Number.isFinite(Number(sample.now))) {
            now = Number(sample.now);
        }
        sweep(now);
        samples.set(key, {
            promptTokens,
            completionTokens,
            totalTokens,
            estimate,
            until: now + SESSION_CONTEXT_TTL_MS,
            at: now
        });
        return true;
    }

    /**
     * 查某会话最近一次成功响应的用量样本（只读，不续期）。
     *
     * @param {string} sessionId 会话 id
     * @param {number} [now] 当前时刻
     * @returns {{promptTokens: number, completionTokens: number|null, totalTokens: number, estimate: number}|null} 无样本或已过期返回 null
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
            completionTokens: item.completionTokens,
            totalTokens: item.totalTokens,
            estimate: item.estimate
        };
    }

    return {
        note,
        lookup,
        sweep
    };
}
