/**
 * 建模价展示工具：模型目录页与模型规格页共用一套口径。
 * 输入是单条模型的 pricing（含原币种）与目录级展示口径（默认币种 + 汇率），
 * 输出页面上显示的价格文案 / 悬停明细；不在这里缓存任何状态。
 */

/** 计价来源 → 页面文案（与网关「成本」单元格同一套） */
export const PRICING_SOURCE_LABELS = {
    official: '官方基准',
    custom: '自定义',
    provider_wildcard: '提供商默认价',
    model_wildcard: '全局覆盖',
    same_as: '同款参考'
};

export const CURRENCY_SYMBOLS = { cny: '¥', usd: '$' };

/** 计价来源文案；空值统一显示「未定价」 */
export function sourceLabel(source) {
    const label = PRICING_SOURCE_LABELS[source];
    if (label) {
        return label;
    }
    return '未定价';
}

/**
 * 展示币种：网关目录默认币种优先；原币种与它不同时必须拿到汇率才折，
 * 拿不到就退回原币种显示（宁可显示 $，不能拿错汇率算）。
 *
 * @param {object|null} pricing 单模型计价（含 currency）
 * @param {object|null} catalogPricing 目录口径 { currency, fxRate }
 */
export function displayCurrencyOf(pricing, catalogPricing) {
    const target = catalogPricing?.currency;
    const from = pricing?.currency;
    if (!target || !from || target === from) {
        return from || target || 'cny';
    }
    const rate = catalogPricing?.fxRate;
    const convertible = (from === 'usd' && target === 'cny') || (from === 'cny' && target === 'usd');
    if (convertible && rate > 0) {
        return target;
    }
    return from;
}

/**
 * 价格换算：按网关口径把模型原币种折成展示币种；汇率缺失时返回原值（由展示币种兜底）。
 *
 * @param {number|null} value 原币种单价
 * @param {object|null} pricing 单模型计价（含 currency）
 * @param {object|null} catalogPricing 目录口径 { currency, fxRate }
 */
export function convertPrice(value, pricing, catalogPricing) {
    if (value === null || value === undefined) {
        return null;
    }
    const from = pricing?.currency;
    const to = displayCurrencyOf(pricing, catalogPricing);
    if (!from || !to || from === to) {
        return value;
    }
    const rate = catalogPricing?.fxRate;
    if (from === 'usd' && to === 'cny') {
        return value * rate;
    }
    if (from === 'cny' && to === 'usd') {
        return value / rate;
    }
    return value;
}

/**
 * 价格数字格式化：与网关 `nd()` 一致 —— 同币种 ≥0.01 保留 3 位、更小 4 位；
 * 跨币种折算后按 ≥0.05 两位、≥0.005 三位、更小四位；尾零一律去掉。
 */
export function fmtPriceNumber(value, crossCurrency) {
    if (value === null || value === undefined) {
        return '—';
    }
    if (value === 0) {
        return '0';
    }
    if (crossCurrency) {
        if (value >= 0.05) {
            return String(Number(value.toFixed(2)));
        }
        if (value >= 0.005) {
            return String(Number(value.toFixed(3)));
        }
        return String(Number(value.toFixed(4)));
    }
    if (value >= 0.01) {
        return String(Number(value.toFixed(3)));
    }
    return String(Number(value.toFixed(4)));
}

/**
 * 单个价格文案（带币种符号）：`¥0.28`、`$1.5`。
 *
 * @param {number|null} value 原币种单价
 * @param {object|null} pricing 单模型计价（含 currency）
 * @param {object|null} catalogPricing 目录口径 { currency, fxRate }
 */
export function priceText(value, pricing, catalogPricing) {
    const converted = convertPrice(value, pricing, catalogPricing);
    if (converted === null) {
        return '—';
    }
    const from = pricing?.currency;
    const to = displayCurrencyOf(pricing, catalogPricing);
    const crossCurrency = Boolean(from && to && from !== to);
    const symbol = CURRENCY_SYMBOLS[to] ?? '';
    return `${symbol}${fmtPriceNumber(converted, crossCurrency)}`;
}

/**
 * 成本单元格悬停明细：来源、输入、输出、缓存读 / 写与阶梯提示（与网关成本单元格一致）。
 *
 * @param {object|null} pricing 单模型计价
 * @param {object|null} catalogPricing 目录口径 { currency, fxRate }
 */
export function costTitle(pricing, catalogPricing) {
    if (!pricing || !pricing.priced) {
        return '网关里这个模型没有配置计价';
    }
    const lines = [`来源：${sourceLabel(pricing.source)}`];
    lines.push(`输入：${priceText(pricing.input, pricing, catalogPricing)} / M`);
    lines.push(`输出：${priceText(pricing.output, pricing, catalogPricing)} / M`);
    if (pricing.cacheRead > 0) {
        lines.push(`缓存读：${priceText(pricing.cacheRead, pricing, catalogPricing)} / M`);
    }
    if (pricing.cacheWrite > 0) {
        lines.push(`缓存写：${priceText(pricing.cacheWrite, pricing, catalogPricing)} / M`);
    }
    if (pricing.cacheWrite1h > 0) {
        lines.push(`缓存写 1h：${priceText(pricing.cacheWrite1h, pricing, catalogPricing)} / M`);
    }
    if (pricing.tiers > 0) {
        lines.push(`含 ${pricing.tiers} 档长上下文阶梯定价`);
    }
    if (pricing.priceRate !== null && pricing.priceRate !== 1) {
        lines.push(`提供商倍率：×${pricing.priceRate}`);
    }
    if (pricing.inPeak) {
        lines.push('当前处于高峰时段 (2×)');
    }
    return lines.join('\n');
}
