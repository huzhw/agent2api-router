import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupChannelMeta, isSuspectModel, familyBrandLabelOf } from '../../shared/channelMeta.js';
import { lookupRouteVerdict } from '../../shared/routeMeta.js';
import { matchProviderRule } from '../src/providerFailureRules.js';

test('渠道族继承：插件条目回落主渠道的定性条目（同一对象）', () => {
    assert.equal(lookupChannelMeta('raccoon-plugin'), lookupChannelMeta('raccoon'));
    assert.equal(lookupChannelMeta('officeace-plugin'), lookupChannelMeta('officeace'));
    assert.equal(lookupChannelMeta('trae-cn'), lookupChannelMeta('trae'));
    assert.equal(lookupChannelMeta('codearts-plugin'), lookupChannelMeta('codearts'));
});

test('渠道族继承：zcode-plugin 回落 zcode（智谱 ZCode 官方客户端）', () => {
    const meta = lookupChannelMeta('zcode-plugin');
    assert.equal(meta?.label, '官方客户端');
    assert.equal(meta?.relay, 'official');
    assert.equal(meta?.upstream, 'direct');
});

test('渠道族继承：主渠道不在知识库的带后缀条目照旧返回 null，不误挂', () => {
    assert.equal(lookupChannelMeta('foo-plugin'), null);
    assert.equal(lookupChannelMeta('bar-cn'), null);
    assert.equal(lookupChannelMeta(''), null);
});

test('渠道族继承：主渠道自有条目优先，不吃后缀回落', () => {
    assert.equal(lookupChannelMeta('raccoon')?.label, '消费端转API');
    assert.equal(lookupChannelMeta('kuku')?.label, '黑箱');
});

test('渠道族继承：显式同上游成员回落主渠道条目（autoclaw-intl → autoclaw）', () => {
    const meta = lookupChannelMeta('autoclaw-intl');
    assert.equal(meta, lookupChannelMeta('autoclaw'));
    assert.equal(meta?.relay, 'official');
    assert.equal(meta?.upstream, 'direct');
    // 权重来源跟着主渠道条目走：GLM 启用模型按官转判定，不再是「渠道未收录」
    const verdict = lookupRouteVerdict('autoclaw-intl', 'glm-5.3-flash');
    assert.equal(verdict.verdict, 'direct');
    assert.equal(verdict.source, 'channel');
    assert.notEqual(verdict.reason, '渠道未收录');
});

test('渠道族继承：未登记的 -intl 后缀不归族、不回落知识库', () => {
    assert.equal(lookupChannelMeta('qoder-intl'), null);
});

test('权重来源：zcode-plugin 的 GLM 模型按官转判定，官方性不扣分', () => {
    const verdict = lookupRouteVerdict('zcode-plugin', 'glm-5.4');
    assert.equal(verdict.verdict, 'direct');
    assert.equal(verdict.source, 'channel');
});

test('权重来源：Kimi Code（内置插件渠道 kimi）按官转判定，k3.2-flash 不再「渠道未收录」', () => {
    const meta = lookupChannelMeta('kimi');
    assert.equal(meta?.label, '官方平台');
    assert.equal(meta?.relay, 'official');
    assert.equal(meta?.upstream, 'direct');
    const verdict = lookupRouteVerdict('kimi', 'k3.2-flash');
    assert.equal(verdict.verdict, 'direct');
    assert.equal(verdict.source, 'channel');
    assert.notEqual(verdict.reason, '渠道未收录');
});

test('权重来源：trae-cn 继承 trae 的转售定性（-10% 档，不是未收录）', () => {
    const verdict = lookupRouteVerdict('trae-cn', 'glm-5.3-flash-max');
    assert.equal(verdict.verdict, 'resale');
    assert.notEqual(verdict.reason, '渠道未收录');
});

test('权重来源：WorkBuddy Hub 渠道按转售判定（-10% 档，不是未收录）', () => {
    const channel = lookupChannelMeta('custom-4d3e7712d39c');
    assert.equal(channel?.label, '额度转发');
    assert.equal(channel?.relay, 'official');
    assert.equal(channel?.upstream, 'resale');
    for (const model of ['deepseek-v4.1-flash', 'glm-5.3-flash', 'minimax-m4', 'glm-5.4']) {
        const verdict = lookupRouteVerdict('custom-4d3e7712d39c', model);
        assert.equal(verdict.verdict, 'resale', `${model} 应按转售判定`);
        assert.notEqual(verdict.reason, '渠道未收录');
    }
});

test('权重来源：存疑模型清单随族继承（suspectModels 跟主渠道走）', () => {
    const channel = lookupChannelMeta('minimax-code');
    assert.equal(isSuspectModel(channel, 'kimi-k3'), true);
    assert.equal(isSuspectModel(channel, 'minimax-m3.1-flash'), false);
});

// ── 插件渠道备注名补「· Magpie」后缀（syncPlugins 的标签规则，2026-12-06） ────────
// 规则：providerDocs（内置）→ startup.providers（后挂条目补漏）→ 插件包 providers 统一补后缀。

/** 复刻 syncPlugins 的标签合成（纯函数演练，规则与实现同口径） */
function buildLabelMap(data) {
    const nextMap = new Map();
    for (const doc of data.providerDocs ?? []) {
        for (const provider of doc.providers ?? []) {
            if (provider?.id) {
                nextMap.set(provider.id, provider.label ?? provider.name ?? provider.id);
            }
        }
    }
    for (const [id, provider] of Object.entries(data.startup?.providers ?? {})) {
        if (!id || nextMap.has(id)) {
            continue;
        }
        const label = provider?.label ?? provider?.name;
        if (typeof label === 'string' && label.trim() !== '') {
            nextMap.set(id, label);
        }
    }
    for (const pkg of data.scripts?.packages ?? []) {
        for (const provider of pkg?.providers ?? []) {
            const id = String(provider?.id ?? '');
            if (!id) {
                continue;
            }
            const fromPkg = String(provider?.label ?? provider?.name ?? '').trim();
            const base = (fromPkg || String(nextMap.get(id) ?? id)).trim();
            nextMap.set(id, base.endsWith('· Magpie') ? base : `${base} · Magpie`);
        }
    }
    return nextMap;
}

test('备注名：插件渠道统一带「· Magpie」，已带的不重复加', () => {
    const map = buildLabelMap({
        providerDocs: [{ providers: [{ id: 'autoclaw', label: 'AutoClaw 国内版' }] }],
        startup: { providers: { 'trae-cn': { label: 'trae-cn' } } },
        scripts: {
            packages: [
                { providers: [{ id: 'raccoon-plugin', label: '商汤小浣熊 · Magpie' }] },
                { providers: [{ id: 'trae-cn', label: 'Trae CN' }] },
                { providers: [{ id: 'zcode-plugin', label: 'ZCode' }] }
            ]
        }
    });
    assert.equal(map.get('raccoon-plugin'), '商汤小浣熊 · Magpie', '已带后缀不重复');
    assert.equal(map.get('trae-cn'), 'Trae CN · Magpie', '包自身 label 优先于 startup 裸 id');
    assert.equal(map.get('zcode-plugin'), 'ZCode · Magpie', '没带的补上');
    assert.equal(map.get('autoclaw'), 'AutoClaw 国内版', '内置渠道不动');
});

test('备注名：插件包里没声明 label 时回落 startup / id 再补后缀', () => {
    const map = buildLabelMap({
        startup: { providers: { 'foo-plugin': { label: 'Foo 插件' } } },
        scripts: { packages: [{ providers: [{ id: 'foo-plugin' }] }] }
    });
    assert.equal(map.get('foo-plugin'), 'Foo 插件 · Magpie');
});

test('专属失败规则按族命中：只认实际存在的族成员，base 不存在不误挂', () => {
    // matchProviderRule 的族匹配：<base>-plugin / <base>-cn 与主渠道同吃一条规则
    const rule = matchProviderRule({ provider: 'codearts', status: 400, code: 'codearts_invalid_input' });
    assert.ok(rule, '主渠道命中');
    assert.equal(matchProviderRule({ provider: 'codearts-plugin', status: 400, code: 'codearts_invalid_input' })?.id, rule.id);
    assert.equal(matchProviderRule({ provider: 'trae-cn', status: 502, code: 'trae_transport' })?.id, 'trae-transport-502');
    // 没这条规则的渠道不吃（不按后缀硬猜）
    assert.equal(matchProviderRule({ provider: 'loomy-plugin', status: 502, code: 'trae_transport' }), null);
});

test('族名去地区版本词：多成员族只留品牌名', () => {
    assert.equal(familyBrandLabelOf('AutoClaw 国内版'), 'AutoClaw');
    assert.equal(familyBrandLabelOf('AutoClaw 国际版'), 'AutoClaw');
    assert.equal(familyBrandLabelOf('Qoder 中国版'), 'Qoder');
    assert.equal(familyBrandLabelOf('千问办公 国内版'), '千问办公');
    // 没有地区后缀 / 无空格分隔 / 空值都原样返回
    assert.equal(familyBrandLabelOf('Trae'), 'Trae');
    assert.equal(familyBrandLabelOf('商汤小浣熊 · Magpie'), '商汤小浣熊 · Magpie');
    assert.equal(familyBrandLabelOf('AutoClaw国内版'), 'AutoClaw国内版');
    assert.equal(familyBrandLabelOf(''), '');
    assert.equal(familyBrandLabelOf(null), '');
});
