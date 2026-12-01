/**
 * 渠道 × 模型级路由判定表：回答「这个渠道上的这个模型是不是官转」。
 * 渠道级定性在 channelMeta.js（relay / upstream），模型归属在 modelMeta.js（vendor），
 * 本文件只补「具体渠道 × 具体模型」这一层的例外；查询粒度到 (provider, model)。
 *
 * 判定值：
 *   - direct   ：有公开依据的厂牌官方直转（官转）
 *   - platform ：渠道官方，但上游是自部署 / 额度转售 / 平台托管，直转未证（官渠）
 *   - resale   ：官方渠道里挂的第三方权重（转售）
 *   - unknown  ：无依据（渠道未收录 / 上游形态未证）
 *
 * 查询顺序：精确条目 → 最长前缀条目 → 渠道默认（channelMeta.upstream）→ 无法确认。
 * 例外条目只写与渠道默认不同的；键 = 归一化 provider|model，末尾 * 表示前缀通配。
 */
import { lookupChannelMeta, isSuspectModel } from './channelMeta.js';
import { normalizeModelId } from './modelMeta.js';

// 逐模型例外：核对清楚一条补一条；没配的走渠道默认
const ROUTES = {
    // 示例：'trae|glm-5-3': 'direct'
};

// 初始化时拆成精确表与前缀表（前缀按长度降序，长的优先）
const EXACT = new Map();
const PREFIX = [];
for (const [key, verdict] of Object.entries(ROUTES)) {
    if (key.endsWith('*')) {
        PREFIX.push([key.slice(0, -1), verdict]);
    } else {
        EXACT.set(key, verdict);
    }
}
PREFIX.sort((left, right) => right[0].length - left[0].length);

/**
 * 查 (provider, model) 的判定：
 * 返回 { verdict, source, reason }，source = exact / prefix / channel。
 * 渠道未收录时 verdict = unknown，reason 说明「渠道未收录」，调用方据此写依据。
 */
export function lookupRouteVerdict(providerId, modelId) {
    const channel = lookupChannelMeta(providerId);
    if (channel === null) {
        return { verdict: 'unknown', source: 'channel', reason: '渠道未收录' };
    }
    const provider = String(providerId ?? '').trim().toLowerCase();
    const model = normalizeModelId(modelId);
    const key = `${provider}|${model}`;
    const exact = EXACT.get(key);
    if (exact) {
        return { verdict: exact, source: 'exact', reason: '' };
    }
    for (const [prefix, verdict] of PREFIX) {
        if (key.startsWith(prefix)) {
            return { verdict, source: 'prefix', reason: '' };
        }
    }
    // 渠道默认：官方渠道上的第三方权重按转售处理，其余看 upstream 定性
    if (isSuspectModel(channel, modelId)) {
        return { verdict: 'resale', source: 'channel', reason: '该渠道未见此模型托管记录' };
    }
    if (channel.upstream === 'direct') {
        return { verdict: 'direct', source: 'channel', reason: '' };
    }
    if (channel.upstream === 'platform') {
        return { verdict: 'platform', source: 'channel', reason: '' };
    }
    return { verdict: 'unknown', source: 'channel', reason: '渠道上游形态未证' };
}
