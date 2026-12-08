/**
 * 思考档位：渠道最高档表 + 名次口径（后端取档与页面展示共用这一份）。
 *
 * 网关全局表（/api/models/manage 的 reasoningLevels）只列通用档：
 * off / none / minimal / low / medium / high / xhigh / max。
 * 个别渠道会声明表外的专属档（trae 的 extra_high），只按全局表排名次时够不到它。
 * 这里按**渠道**写死最高档（不按模型写死）：渠道在表里且模型声明了这一档，就用它；
 * 否则仍按网关全局表取最高档，模型增删不影响规则。
 */

/** 渠道 → 声明的最高思考档。只在模型确实声明该档时生效，不改变其他渠道的口径。 */
export const CHANNEL_TOP_LEVELS = {
    trae: 'extra_high'
};

/** 网关全局表的兜底副本（网关读不到时用；与 /api/models/manage 的 reasoningLevels 一致）。 */
export const BASE_REASONING_LEVELS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * 合成档位名次表：网关全局表（低 → 高）为准，读不到时退回内置副本。
 * 表外档位不在名次表里，由调用方单独处理。
 *
 * @param {Array} gatewayLevels 网关全局等级表（低 → 高）
 * @returns {string[]} 低 → 高的档位名次表
 */
export function levelOrderOf(gatewayLevels = []) {
    const base = (Array.isArray(gatewayLevels) ? gatewayLevels : [])
        .filter(level => typeof level === 'string' && level);
    return base.length > 0 ? [...base] : [...BASE_REASONING_LEVELS];
}

/**
 * 取某渠道某模型的最高思考档。
 *
 * 顺序：渠道指定档（模型声明了才算）→ 网关全局表里名次最高的声明档 → 空（不设）。
 *
 * @param {string} provider     渠道 id（写死的渠道表按它命中，精确匹配）
 * @param {Array}  levels       该模型声明的档位（model.reasoningLevels）
 * @param {Array}  gatewayLevels 网关全局等级表（低 → 高）
 * @returns {string|null}
 */
export function topLevelOf(provider, levels = [], gatewayLevels = []) {
    const declared = (Array.isArray(levels) ? levels : []).filter(level => typeof level === 'string' && level);
    // hasOwn 判存在：CHANNEL_TOP_LEVELS 是普通对象，provider 取 'constructor' 这类原型键会命中原型函数
    const key = String(provider ?? '');
    const override = Object.prototype.hasOwnProperty.call(CHANNEL_TOP_LEVELS, key)
        ? CHANNEL_TOP_LEVELS[key]
        : null;
    if (override && declared.includes(override)) {
        return override;
    }
    const order = levelOrderOf(gatewayLevels);
    let top = null;
    let topRank = -1;
    for (const level of declared) {
        const rank = order.indexOf(level);
        if (rank < 0) {
            continue;
        }
        if (rank > topRank) {
            topRank = rank;
            top = level;
        }
    }
    return top;
}

// 最后修改：2026-12-07
