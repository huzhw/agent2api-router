/**
 * 渠道 × 模型级路由判定表：回答「这个渠道上的这个模型是不是官转」。
 * 渠道级定性在 channelMeta.js（relay / upstream），模型归属在 modelMeta.js（vendor），
 * 本文件只补「具体渠道 × 具体模型」这一层的例外；查询粒度到 (provider, model)。
 *
 * 判定值：
 *   - direct   ：有公开依据的厂牌官方直发（官转）
 *   - selfhost ：官方自有算力部署开源权重（官渠·自部署）
 *   - resale   ：官方渠道转售第三方额度 / 权重（官渠·转售）
 *   - platform ：渠道官方但上游形态查不到依据（官渠·未证）
 *   - unknown  ：无依据（渠道未收录 / 官方渠道挂第三方权重）
 *
 * 查询顺序：精确条目 → 最长前缀条目 → 同族主渠道例外（-plugin / -cn / 显式同上游）
 *           → 渠道默认（channelMeta.upstream）→ 无法确认。
 * 例外条目只写与渠道默认不同的；键 = 归一化 provider|model，末尾 * 表示前缀通配。
 */
import { lookupChannelMeta, isSuspectModel } from './channelMeta.js';
import { explicitFamilyHostOf } from './channelFamily.js';
import { normalizeModelId } from './modelMeta.js';

// 逐模型例外：核对清楚一条补一条；没配的走渠道默认
const ROUTES = {
    // 键写**主渠道 id**：同族插件条目（<base>-plugin / <base>-cn）与显式同上游成员
    // （autoclaw-intl）自动继承同一条例外（lookupRouteVerdict 里的族回退），不用给成员各写一条。
    // 示例：'trae|glm-5-3': 'direct'（trae-cn / trae-plugin 的同名模型同样生效）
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
 * 查某渠道 id 的逐模型例外：精确条目优先，其次最长前缀；没命中返回 null。
 *
 * @param {string} provider 归一化渠道 id（小写、裸 id）
 * @param {string} model 归一化模型 id
 * @returns {{verdict: string, source: string, reason: string}|null}
 */
function routeExceptionOf(provider, model) {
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
    return null;
}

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
    const exact = routeExceptionOf(provider, model);
    if (exact) {
        return exact;
    }
    // 渠道族回退（与 channelMeta 族继承同一套成员关系）：ROUTES 里按主渠道 id 写的
    // 「渠道 × 模型」例外，对同族插件条目（trae-cn / raccoon-plugin）与显式同上游成员
    // （autoclaw-intl）同样生效；没有例外条目时继续走上面已继承的渠道默认
    let host = explicitFamilyHostOf(provider);
    if (!host) {
        for (const suffix of ['-plugin', '-cn']) {
            if (provider.endsWith(suffix)) {
                host = provider.slice(0, -suffix.length);
                break;
            }
        }
    }
    if (host) {
        const inherited = routeExceptionOf(host, model);
        if (inherited) {
            return inherited;
        }
    }
    // 渠道默认：官方渠道上的第三方权重按转售处理，其余看 upstream 定性
    if (isSuspectModel(channel, modelId)) {
        // 官方渠道挂的第三方权重：没有托管记录，按无法确认处理，不算渠道转售
        return { verdict: 'unknown', source: 'channel', reason: '该渠道未见此模型托管记录' };
    }
    if (channel.upstream === 'direct') {
        return { verdict: 'direct', source: 'channel', reason: '' };
    }
    if (channel.upstream === 'selfhost') {
        return { verdict: 'selfhost', source: 'channel', reason: '' };
    }
    if (channel.upstream === 'resale') {
        return { verdict: 'resale', source: 'channel', reason: '' };
    }
    if (channel.upstream === 'platform') {
        return { verdict: 'platform', source: 'channel', reason: '' };
    }
    return { verdict: 'unknown', source: 'channel', reason: '渠道上游形态未证' };
}

/**
 * 渠道形态扣分比例（模型评分 = 权威参考分 × (1 − 扣减率)）：
 * 官转不扣；官渠·自部署 -5%；官渠·转售 -10%；官渠·未证 -12%；无法确认 -15%。
 * 后端调度（channelOrder.js）与「权重来源」页共用这一份，避免两处口径漂移。
 */
export const ROUTE_PENALTY_RATE = {
    direct: 0,
    selfhost: 0.05,
    resale: 0.10,
    platform: 0.12,
    unknown: 0.15
};
