import test from 'node:test';
import assert from 'node:assert/strict';
import { createAihotCost } from '../src/aihotCost.js';

/**
 * AIHOT 官方价匹配测试（priceOf 的别名表 / 候选键口径）。
 * 价表和 sys_cfg 用假 pool 喂固定行，不连真库。
 */
const PRICE_ROWS = [
    {
        model_key: 'deepseekv41flash',
        model: 'DeepSeek V4.1 Flash',
        vendor: 'DeepSeek',
        input_cny: 1,
        output_cny: 4,
        cache_cny: 0.02,
        price_text: '¥1 / ¥4',
        snapshot_date: '2026-12-14'
    },
    {
        model_key: 'deepseekv41flash1017',
        model: 'DeepSeek V4.1 Flash 1017',
        vendor: 'DeepSeek',
        input_cny: 1,
        output_cny: 4,
        cache_cny: 0.02,
        price_text: '¥1 / ¥4',
        snapshot_date: '2026-12-14'
    }
];

function fakePool() {
    return {
        async query(sql) {
            if (String(sql).includes('router_aihot_model')) {
                return [PRICE_ROWS];
            }
            if (String(sql).includes('sys_cfg')) {
                return [[]];
            }
            return [[]];
        }
    };
}

test('aihotCost：DeepSeek-Flash / deepseek-flash 别名指回 DeepSeek V4.1 Flash 价', async () => {
    const aihot = createAihotCost({ pool: fakePool() });
    for (const model of ['DeepSeek-Flash', 'deepseek-flash']) {
        const price = await aihot.priceOf(model);
        assert.ok(price, `${model} 应能算出价`);
        assert.equal(price.input, 1, `${model} 输入价按基础款 ¥1`);
        assert.equal(price.output, 4, `${model} 输出价按基础款 ¥4`);
    }
});

test('aihotCost：去掉日期后缀的快照名也能命中基础款价', async () => {
    const aihot = createAihotCost({ pool: fakePool() });
    for (const model of ['sn-deepseek-v4-1-flash-1214', 'deepseek-v41-flash']) {
        const price = await aihot.priceOf(model);
        assert.ok(price, `${model} 应能算出价`);
        assert.equal(price.input, 1, `${model} 输入价按基础款 ¥1`);
    }
});

test('aihotCost：trae-cn 的上下文档位变体按别名指回基础款（带不带 -max 都算）', async () => {
    const aihot = createAihotCost({ pool: fakePool() });
    const models = [
        'deepseek-v4.1-flash-350K',
        'deepseek-v4.1-flash-400K',
        'deepseek-v4.1-flash-450K',
        'deepseek-v4.1-flash-500K',
        'deepseek-v4.1-flash-350K-max',
        'deepseek-v4.1-flash-400K-max',
        'deepseek-v4.1-flash-450K-max',
        'deepseek-v4.1-flash-500K-max'
    ];
    for (const model of models) {
        const found = await aihot.resolvePrice(model);
        assert.ok(found.price, `${model} 应能算出价`);
        assert.equal(found.match, 'alias', `${model} 应走别名表兜底`);
        assert.equal(found.price.input, 1, `${model} 输入价按基础款 ¥1`);
        assert.equal(found.price.output, 4, `${model} 输出价按基础款 ¥4`);
    }
});

test('aihotCost：loomy 的 deepseek-v4-flash-1017 按别名指回 1017 快照行', async () => {
    const aihot = createAihotCost({ pool: fakePool() });
    const found = await aihot.resolvePrice('deepseek-v4-flash-1017');
    assert.ok(found.price, 'deepseek-v4-flash-1017 应能算出价');
    assert.equal(found.match, 'alias');
    assert.equal(found.price.input, 1);
});

test('aihotCost：榜单认不出的模型返回 null（记未计价，不瞎填 0 价）', async () => {
    const aihot = createAihotCost({ pool: fakePool() });
    assert.equal(await aihot.priceOf('totally-unknown-model-x'), null);
});
