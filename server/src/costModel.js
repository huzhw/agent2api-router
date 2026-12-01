/**
 * 成本估算：用模型目录里的计价，算「这一单大概花多少钱」。
 *
 * 计价来自网关的模型目录（每条「渠道 × 模型」一份 pricing）：
 * input / output / cacheRead / cacheWrite 都是「每百万 token 单价」，
 * priceRate 是提供商倍率，inPeak 表示当前处于高峰时段（2 倍价）。
 *
 * 只用于选路排序与价格上限，不参与计费（真实计费在网关侧）。
 * 币种不一致时按目录给的汇率折算；折不了就返回 null，调用方按「未定价」处理，
 * 不能拿错汇率算钱。
 */

/** 换算到展示币种；折不了返回 null。 */
export function convertPrice(value, pricing, catalogPricing) {
    if (value === null || value === undefined) {
        return null;
    }
    const price = Number(value);
    if (!Number.isFinite(price)) {
        return null;
    }
    const from = pricing?.currency;
    const to = catalogPricing?.currency;
    if (!from || !to || from === to) {
        return price;
    }
    const rate = Number(catalogPricing?.fxRate);
    if (!Number.isFinite(rate) || rate <= 0) {
        return null;
    }
    if (from === 'usd' && to === 'cny') {
        return price * rate;
    }
    if (from === 'cny' && to === 'usd') {
        return price / rate;
    }
    return null;
}

/**
 * 单次请求的预估成本（展示币种）。
 *
 * @param {object} input
 * @param {object} input.pricing        模型计价
 * @param {object} input.catalogPricing 目录口径 { currency, fxRate }
 * @param {number} input.inputTokens    预估输入 token
 * @param {number} input.outputTokens   预估输出 token
 * @returns {{cost: number, perMillion: number}|null} 未定价返回 null
 */
export function estimateRequestCost({ pricing, catalogPricing, inputTokens, outputTokens }) {
    if (!pricing || pricing.priced !== true) {
        return null;
    }
    const inputPrice = convertPrice(pricing.input, pricing, catalogPricing);
    const outputPrice = convertPrice(pricing.output, pricing, catalogPricing);
    if (inputPrice === null && outputPrice === null) {
        return null;
    }
    const inputCount = Math.max(0, Number(inputTokens) || 0);
    const outputCount = Math.max(0, Number(outputTokens) || 0);
    const totalTokens = inputCount + outputCount;
    if (totalTokens === 0) {
        return null;
    }

    let rate = 1;
    const multiplier = Number(pricing.priceRate);
    if (Number.isFinite(multiplier) && multiplier > 0) {
        rate = multiplier;
    }
    if (pricing.inPeak === true) {
        rate *= 2;
    }

    const inputCost = inputPrice === null ? 0 : (inputCount / 1000000) * inputPrice;
    const outputCost = outputPrice === null ? 0 : (outputCount / 1000000) * outputPrice;
    const cost = (inputCost + outputCost) * rate;
    return {
        cost,
        perMillion: (cost / totalTokens) * 1000000
    };
}
