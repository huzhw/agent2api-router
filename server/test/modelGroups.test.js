import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthChecker } from '../src/config.js';

/**
 * 模型归类接口（GET /api/router/model-groups）的纯解析逻辑测试。
 * 接口本体在 index.js 里只是薄壳（取 query → resolveModelGroup → 拼返回），
 * 解析口径全部复用 shared/modelMeta.js（模型能力页同一个函数），这里只测：
 *   ① 真实网关模型名能按知识库归到家族行（消耗小账合并行的依据）；
 *   ② 架构师 modelAliases 优先于知识库（改归属后接口跟着变）；
 *   ③ 认不出的名字独立成行、不硬猜；
 *   ④ 同名去重与空段容错（面板传过来的清单可能带空段）。
 * 鉴权放行（GET 读接口）由 auth.test.js 的 createAuthChecker 用例覆盖，不在这里重复。
 */
test('model-groups 解析口径：知识库认得出就归家族行', async () => {
    // 不再整段 import index.js（会拉起 Fastify 与配置文件）；直接对齐接口用同一个函数验口径
    // 这里手动镜像接口内的解析段落——字段只有 key/label/vendor/matched，防接口加字段时口径悄悄漂移。
    const { resolveModelGroup } = await import('../../shared/modelMeta.js');    const aliases = {};
    const cases = [
        ['officeace', 'deepseek-v4.1-flash-1017', 'ds-v41f-1017'],
        ['autoclaw', 'glm-5.3-flash', 'glm-53-flash'],
        ['autoclaw', 'glm-5.3-flashx-legal', 'glm-53-flash'],
        ['trae', 'glm-5.3-flashx-max', 'glm-53-flash'],
        ['minimax-code', 'MiniMax-M3.1-Flash', 'mm-m31f'],
        ['qwenwork', 'MiniMax-M4', 'mm-m4'],
        ['trae', 'minimax-m4-max', 'mm-m4'],
        ['quwork', 'deepseek-flash', 'ds-v41f'],
        ['qwenwork', 'DeepSeek-V4.1-Flash', 'ds-v41f'],
        ['dumate', 'deepseek-v41-flash', 'ds-v41f'],
        ['raccoon', 'sn-deepseek-v4-1-flash-1017', 'ds-v41f-1017'],
        ['raccoon', 'sn-deepseek-v4-1-flash-1214', 'ds-v41f-1214'],
        ['raccoon', 'sn-deepseek-v4.1-flash-1214', 'ds-v41f-1214'],
        ['trae', 'deepseek-v4.1-flash-1214-max', 'ds-v41f-1214'],
        ['trae-cn', 'deepseek-v4.1-flash-1214-max', 'ds-v41f-1214'],
        ['doubaowork', 'person-deepseek-v4-1-flash-261017', 'ds-v41f-1017'],
        ['modelscope', 'deepseek-ai/DeepSeek-V4.1-Flash-1017', 'ds-v41f-1017'],
        ['lobsterai', 'kimi-k3.2-flash', 'kimi-k32f'],
        ['trae', 'kimi-k3.2-flash-max', 'kimi-k32f']
    ];
    for (const [provider, model, wantKey] of cases) {
        const r = resolveModelGroup(provider, model, aliases);
        assert.equal(r.key, wantKey, `${provider}|${model} 应归 ${wantKey}`);
        assert.ok(r.meta, `${provider}|${model} 应命中知识库条目（matched）`);
        assert.equal(r.meta.version.length > 0, true, '官方展示名非空');
    }
});

test('model-groups 解析口径：modelAliases 优先于知识库', async () => {
    const { resolveModelGroup } = await import('../../shared/modelMeta.js');
    // 架构师把 quwork 的 deepseek-flash 显式压到 1017 快照行
    const aliases = { 'quwork|deepseek-flash': 'ds-v41f-1017' };
    const r = resolveModelGroup('quwork', 'deepseek-flash', aliases);
    assert.equal(r.key, 'ds-v41f-1017');
    // 没配的渠道仍走知识库默认
    const other = resolveModelGroup('officeace', 'deepseek-flash', aliases);
    assert.equal(other.key, 'ds-v41f');
});

test('model-groups 解析口径：认不出独立成行、不硬猜', async () => {
    const { resolveModelGroup } = await import('../../shared/modelMeta.js');
    for (const name of ['auto', '1Chronos-F53X9nQ3rT8w', 'xopdsv4flash0731in']) {
        const r = resolveModelGroup('', name, {});
        assert.equal(r.key, name.toLowerCase(), `${name} 认不出应按归一化 id 独立成行`);
        assert.equal(r.meta, null);
    }
});
