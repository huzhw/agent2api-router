<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import { ensureIcons } from '../icons.js';
import { fetchModels, fetchWorkbuddyModels } from '../api.js';
import { fmtClock } from '../format.js';
import { verdictOf } from '../precisionVerdict.js';
import { ROUTE_PENALTY_RATE } from '../../../shared/routeMeta.js';

/**
 * 权重来源页（只读）：按「渠道 × 模型」逐条列出判定，官转、官渠同表展示，类型列区分：
 *   - 官转（direct）：有公开依据的厂牌官方直发；
 *   - 官渠·自部署（selfhost）：官方自有算力部署开源权重；
 *   - 官渠·转售（resale）：官方渠道转售第三方额度 / 权重；
 *   - 官渠·未证（platform）：渠道官方，上游形态查不到依据。
 * 无法确认（unknown）不显示；停用模型不显示。
 * 判定来源列标明这条来自逐模型配置、前缀配置还是渠道默认，方便核对：
 * 渠道默认不等于逐条核实过，要收紧就在 shared/routeMeta.js 补例外。
 * 数据取本地模型目录（不访问网关），切页按需刷新。
 */
const REFRESH_MS = 3 * 60 * 60 * 1000;

const catalog = ref({ providers: [] });
/** WorkBuddy Hub（另一个反代）：只读展示，不参与调度 */
const workbuddy = ref({ ok: false, baseUrl: '', models: [], error: '' });
const keyword = ref('');
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
let timer = null;
let lastLoadAt = 0;

/** 拉本地模型目录与 WorkBuddy Hub 清单并逐条算判定（hub 失败不影响主目录）。 */
async function load() {
    loading.value = true;
    try {
        const [payload, hub] = await Promise.all([
            fetchModels(),
            fetchWorkbuddyModels().catch(() => null)
        ]);
        catalog.value = payload.catalog ?? { providers: [] };
        // hub 接口不可用时置成未连上，页面顶部提示，主表照常显示
        if (hub === null) {
            workbuddy.value = { ok: false, baseUrl: '', models: [], error: '接口不可用' };
        } else {
            workbuddy.value = hub;
        }
        lastLoadAt = Date.now();
        updatedAt.value = lastLoadAt;
        error.value = '';
    } catch (e) {
        // 失败保留上次数据
        error.value = e?.message || '读取模型目录失败';
    } finally {
        loading.value = false;
    }
}

/**
 * 展开成「渠道 × 模型」行，带判定与来源：官转 + 官渠三种形态进表；
 * 末尾追加 WorkBuddy Hub 的模型（另一个反代，只展示）。
 * 停用的模型也列出（置灰），核对时能看全渠道目录。
 */
const allRows = computed(() => {
    const out = [];
    for (const provider of catalog.value.providers ?? []) {
        for (const model of provider.models ?? []) {
            // 只核对在用的模型：停用的渠道模型不参与判定表
            if (model.enabled === false) {
                continue;
            }
            const verdict = verdictOf(provider.id, model.id);
            const kind = verdict.route?.verdict;
            // 官转 + 官渠三种形态（自部署 / 转售 / 未证）都进本页
            if (!KIND_TEXT[kind]) {
                continue;
            }
            // 渠道默认是官转/官渠、但知识库认不出模型时主行仍是「无法确认」，不进本页
            if (verdict.unknown) {
                continue;
            }
            out.push({
                key: `${provider.id}\u0000${model.id}`,
                providerId: provider.id,
                providerLabel: provider.label || provider.id,
                modelId: model.id,
                modelName: model.name || model.id,
                kind,
                verdictLine: verdict.verdictLine,
                basisLine: verdict.basisLine,
                weight: verdict.weight,
                // 模型评分扣减比例：与后端调度共用 shared/routeMeta.js 的同一份表
                penaltyRate: ROUTE_PENALTY_RATE[kind] ?? ROUTE_PENALTY_RATE.unknown,
                source: verdict.route?.source ?? 'channel'
            });
        }
    }
    // WorkBuddy Hub 的模型：另一个反代，只展示、不参与调度
    for (const model of workbuddy.value.models ?? []) {
        out.push({
            key: `workbuddy\u0000${model.id}`,
            providerId: 'workbuddy',
            providerLabel: 'WorkBuddy Hub',
            modelId: model.id,
            modelName: model.name,
            kind: 'resale',
            verdictLine: 'WorkBuddy 渠道转售第三方模型',
            basisLine: `来自 hub /v1/models · ${model.ownedBy ?? '—'} · 非腾讯自家模型`,
            weight: '未公开',
            penaltyRate: ROUTE_PENALTY_RATE.resale,
            source: 'hub'
        });
    }
    return out;
});

/** 官转条数 / 官渠条数（官渠含自部署、转售、未证三种形态）。 */
const counts = computed(() => ({
    direct: allRows.value.filter(row => row.kind === 'direct').length,
    channel: allRows.value.filter(row => row.kind !== 'direct').length
}));

/** 关键字过滤（官转、官渠同表展示，类型列区分）。 */
const rows = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    if (!kw) {
        return allRows.value;
    }
    return allRows.value.filter(row => {
        const text = `${row.providerId} ${row.providerLabel} ${row.modelId} ${row.modelName}`.toLowerCase();
        return text.includes(kw);
    });
});

/** 评分扣减文案：0 显示「不扣」，其余显示 -15% 这种。 */
function penaltyText(rate) {
    if (!rate) {
        return '不扣';
    }
    return `-${Math.round(rate * 100)}%`;
}

/** 类型文案：官转与官渠三种形态（自部署 / 转售 / 未证）。 */
const KIND_TEXT = {
    direct: '官转',
    selfhost: '官渠·自部署',
    resale: '官渠·转售',
    platform: '官渠·未证'
};

function kindText(kind) {
    return KIND_TEXT[kind] ?? '官渠';
}

/** 精度档徽标配色：原版绿、官方量化黄、轻量档蓝、未公开灰。 */
function weightChip(weight) {
    if (weight === '原版') {
        return 'ok';
    }
    if (weight === '官方量化') {
        return 'warn';
    }
    if (weight === '轻量档') {
        return 'info';
    }
    return 'muted';
}

/** 判定来源文案：渠道默认不等于逐条核实，页面要把这个差别说清楚。 */
function sourceText(source) {
    if (source === 'exact') {
        return '逐条核对';
    }
    if (source === 'prefix') {
        return '前缀配置';
    }
    if (source === 'hub') {
        return 'hub 接口';
    }
    return '渠道默认';
}

onMounted(() => {
    if (!lastLoadAt || Date.now() - lastLoadAt >= REFRESH_MS) {
        load();
    }
    ensureIcons();
    timer = setInterval(load, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="渠道 / 模型…"
                        class="acct-search"
                    />
                </div>
                <span class="muted-text acct-toolbar-note">
                    官转 {{ counts.direct }} 条 · 官渠 {{ counts.channel }} 条 · 显示 {{ rows.length }} 条
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="load">刷新</button>
                </div>
            </div>

            <div v-if="error" class="vp-error">{{ error }}</div>
            <div v-if="workbuddy.ok === false && workbuddy.error" class="vp-error">
                WorkBuddy Hub 未连上（{{ workbuddy.error }}）；下面只显示 Agent2API 渠道
            </div>

            <table class="models-table vp-table">
                <colgroup>
                    <col class="vp-c-provider" />
                    <col class="vp-c-model" />
                    <col class="vp-c-kind" />
                    <col class="vp-c-verdict" />
                    <col class="vp-c-weight" />
                    <col class="vp-c-penalty" />
                    <col class="vp-c-basis" />
                    <col class="vp-c-source" />
                </colgroup>
                <thead>
                    <tr>
                        <th>渠道</th>
                        <th>模型</th>
                        <th title="官转 = 有公开依据的厂牌官方直发；官渠 = 渠道官方但上游形态未证">类型</th>
                        <th>来源判定</th>
                        <th title="按厂牌官方发布口径归类：原版 / 官方量化 / 轻量档 / 未公开">精度档</th>
                        <th title="模型评分 = 权威参考分 × (1 − 扣减率)：官转 0；官渠·自部署 -5%；官渠·转售 -10%；官渠·未证 -12%">评分扣减</th>
                        <th>依据</th>
                        <th title="逐条核对 = routeMeta.js 里显式配置；渠道默认 = 只按渠道定性推出来的，没有逐条核实">判定来源</th>
                    </tr>
                </thead>
                <tbody>
                    <tr
                        v-for="row in rows"
                        :key="row.key"
                    >
                        <td>
                            <div class="model-cell">
                                <span class="account-name model-name">{{ row.providerLabel }}</span>
                                <span class="account-sub model-id">{{ row.providerId }}</span>
                            </div>
                        </td>
                        <td>
                            <div class="model-cell">
                                <span class="account-name model-name" :title="row.modelName">{{ row.modelName }}</span>
                                <span class="account-sub model-id" :title="row.modelId">{{ row.modelId }}</span>
                            </div>
                        </td>
                        <td>
                            <span class="chip" :class="row.kind === 'direct' ? 'ok' : 'warn'">
                                <i class="chip-dot"></i>{{ kindText(row.kind) }}
                            </span>
                        </td>
                        <td class="meta-cell">
                            <span class="meta-main">{{ row.verdictLine }}</span>
                        </td>
                        <td>
                            <span class="chip" :class="weightChip(row.weight)">
                                <i class="chip-dot"></i>{{ row.weight }}
                            </span>
                        </td>
                        <td>
                            <span class="chip" :class="row.penaltyRate > 0 ? 'warn' : 'ok'">
                                <i class="chip-dot"></i>{{ penaltyText(row.penaltyRate) }}
                            </span>
                        </td>
                        <td class="vp-basis">{{ row.basisLine }}</td>
                        <td>
                            <span class="chip" :class="row.source === 'channel' ? 'muted' : 'ok'">
                                <i class="chip-dot"></i>{{ sourceText(row.source) }}
                            </span>
                        </td>
                    </tr>
                    <tr v-if="rows.length === 0 && !loading">
                        <td colspan="8" class="vp-empty">
                            当前没有官转或官渠条目
                        </td>
                    </tr>
                </tbody>
            </table>
        </section>
    </div>
</template>

<style scoped>
/* 判定表列宽：渠道 / 模型偏宽，依据占剩余，类型 / 精度档 / 来源收窄 */
.vp-table col.vp-c-provider {
    width: 14%;
}

.vp-table col.vp-c-model {
    width: 22%;
}

.vp-table col.vp-c-kind {
    width: 8%;
}

.vp-table col.vp-c-verdict {
    width: 17%;
}

.vp-table col.vp-c-weight {
    width: 7%;
}

.vp-table col.vp-c-penalty {
    width: 8%;
}

.vp-table col.vp-c-basis {
    width: 18%;
}

.vp-table col.vp-c-source {
    width: 9%;
}

.vp-basis {
    color: var(--text-dim);
    font-size: 12px;
}

.vp-error {
    margin: 12px 16px;
    padding: 8px 12px;
    border: 1px solid var(--warn-line, #d6a23a);
    border-radius: 6px;
    color: var(--warn, #b7791f);
    font-size: 12px;
}

.vp-empty {
    padding: 28px 0;
    text-align: center;
    color: var(--text-dim);
    font-size: 13px;
}
</style>
