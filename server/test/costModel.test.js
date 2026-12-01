import test from 'node:test';
import assert from 'node:assert/strict';
import { convertPrice, estimateRequestCost } from '../src/costModel.js';

const catalogCny = { currency: 'cny', fxRate: 7 };
const catalogUsd = { currency: 'usd', fxRate: 7 };

test('币种换算：同币种原样返回，美元按汇率折人民币', () => {
    assert.equal(convertPrice(2, { currency: 'cny' }, catalogCny), 2);
    assert.equal(convertPrice(2, { currency: 'usd' }, catalogCny), 14);
    assert.equal(convertPrice(14, { currency: 'cny' }, catalogUsd), 2);
});

test('币种换算：拿不到汇率就返回 null，不拿错汇率算', () => {
    assert.equal(convertPrice(2, { currency: 'usd' }, { currency: 'cny', fxRate: null }), null);
    assert.equal(convertPrice(null, { currency: 'usd' }, catalogCny), null);
});

test('单请求成本：输入输出分别计价', () => {
    const result = estimateRequestCost({
        pricing: { priced: true, currency: 'cny', input: 2, output: 8, priceRate: null, inPeak: false },
        catalogPricing: catalogCny,
        inputTokens: 1000000,
        outputTokens: 500000
    });
    // 1M 输入 × 2 + 0.5M 输出 × 8 = 2 + 4 = 6
    assert.equal(result.cost, 6);
    assert.equal(result.perMillion, 4);
});

test('倍率与高峰时段：价格翻倍', () => {
    const base = estimateRequestCost({
        pricing: { priced: true, currency: 'cny', input: 2, output: 2, priceRate: 2, inPeak: false },
        catalogPricing: catalogCny,
        inputTokens: 1000000,
        outputTokens: 0
    });
    assert.equal(base.cost, 4);
    const peak = estimateRequestCost({
        pricing: { priced: true, currency: 'cny', input: 2, output: 2, priceRate: 2, inPeak: true },
        catalogPricing: catalogCny,
        inputTokens: 1000000,
        outputTokens: 0
    });
    assert.equal(peak.cost, 8);
});

test('未定价 / 零 token：返回 null', () => {
    assert.equal(estimateRequestCost({
        pricing: { priced: false },
        catalogPricing: catalogCny,
        inputTokens: 1000,
        outputTokens: 1000
    }), null);
    assert.equal(estimateRequestCost({
        pricing: { priced: true, currency: 'cny', input: 2, output: 2 },
        catalogPricing: catalogCny,
        inputTokens: 0,
        outputTokens: 0
    }), null);
});
