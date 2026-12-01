<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import { ensureIcons } from '../icons.js';
import { fetchModels } from '../api.js';
import { fmtClock } from '../format.js';
import { verdictOf } from '../precisionVerdict.js';

/**
 * 官渠官转页（只读）：按「渠道 × 模型」逐条列出判定，只保留两类：
 *   - 官转（direct）：有公开依据的厂牌官方直转；
 *   - 官渠（platform）：渠道官方，但上游是自部署 / 额度转售 / 平台托管，直转未证。
 * 转售（resale）与无法确认（unknown）不显示。
 * 判定来源列标明这条来自逐模型配置、前缀配置还是渠道默认，方便核对：
 * 渠道默认不等于逐条核实过，要收紧就在 shared/routeMeta.js 补例外。
 * 数据取本地模型目录（不访问网关），切页按需刷新。
 */
const REFRESH_MS = 3 * 60 * 60 * 1000;

const catalog = ref({ providers: [] });
// 默认看「官转」；两个标签切换官转 / 官渠
const tab = ref('direct');
const keyword = ref('');
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
let timer = null;
let lastLoadAt = 0;

/** 拉本地模型目录并逐条算判定。 */
async function load() {
    loading.value = true;
    try {
        const payload = await fetchModels();
        catalog.value = payload.catalog ?? { providers: [] };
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
 * 展开成「渠道 × 模型」行，带判定与来源；只保留 direct / platform。
 * 停用的模型也列出（置灰），核对时能看全渠道目录。
 */
const allRows = computed(() => {
    const out = [];
    for (const provider of catalog.value.providers ?? []) {
        for (const model of provider.models ?? []) {
            const verdict = verdictOf(provider.id, model.id);
            const kind = verdict.route?.verdict;
            if (kind !== 'direct' && kind !== 'platform') {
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
                enabled: model.enabled !== false,
                kind,
                verdictLine: verdict.verdictLine,
                basisLine: verdict.basisLine,
                source: verdict.route?.source ?? 'channel'
            });
        }
    }
    return out;
});

/** 两个标签各自的条数。 */
const counts = computed(() => ({
    direct: allRows.value.filter(row => row.kind === 'direct').length,
    platform: allRows.value.filter(row => row.kind === 'platform').length
}));

/** 当前标签 + 关键字过滤。 */
const rows = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    return allRows.value.filter(row => {
        if (row.kind !== tab.value) {
            return false;
        }
        if (!kw) {
            return true;
        }
        const text = `${row.providerId} ${row.providerLabel} ${row.modelId} ${row.modelName}`.toLowerCase();
        return text.includes(kw);
    });
});

/** 判定来源文案：渠道默认不等于逐条核实，页面要把这个差别说清楚。 */
function sourceText(source) {
    if (source === 'exact') {
        return '逐条核对';
    }
    if (source === 'prefix') {
        return '前缀配置';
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
                    <span class="acct-field-label">判定</span>
                    <div class="seg">
                        <button
                            class="seg-btn"
                            :class="{ active: tab === 'direct' }"
                            @click="tab = 'direct'"
                        >官转 {{ counts.direct }}</button>
                        <button
                            class="seg-btn"
                            :class="{ active: tab === 'platform' }"
                            @click="tab = 'platform'"
                        >官渠 {{ counts.platform }}</button>
                    </div>
                </div>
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
                    只列官转 / 官渠 · 显示 {{ rows.length }} 条
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="load">刷新</button>
                </div>
            </div>

            <div v-if="error" class="vp-error">{{ error }}</div>

            <table class="models-table vp-table">
                <colgroup>
                    <col class="vp-c-provider" />
                    <col class="vp-c-model" />
                    <col class="vp-c-verdict" />
                    <col class="vp-c-basis" />
                    <col class="vp-c-source" />
                    <col class="vp-c-state" />
                </colgroup>
                <thead>
                    <tr>
                        <th>渠道</th>
                        <th>模型</th>
                        <th>判定</th>
                        <th>依据</th>
                        <th title="逐条核对 = routeMeta.js 里显式配置；渠道默认 = 只按渠道定性推出来的，没有逐条核实">判定来源</th>
                        <th>状态</th>
                    </tr>
                </thead>
                <tbody>
                    <tr
                        v-for="row in rows"
                        :key="row.key"
                        :class="{ 'row-disabled': !row.enabled }"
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
                        <td class="meta-cell">
                            <span class="meta-main">{{ row.verdictLine }}</span>
                        </td>
                        <td class="vp-basis">{{ row.basisLine }}</td>
                        <td>
                            <span class="chip" :class="row.source === 'channel' ? 'muted' : 'ok'">
                                <i class="chip-dot"></i>{{ sourceText(row.source) }}
                            </span>
                        </td>
                        <td>
                            <span class="chip" :class="row.enabled ? 'ok' : 'muted'">
                                <i class="chip-dot"></i>{{ row.enabled ? '启用' : '停用' }}
                            </span>
                        </td>
                    </tr>
                    <tr v-if="rows.length === 0 && !loading">
                        <td colspan="6" class="vp-empty">
                            当前没有{{ tab === 'direct' ? '官转' : '官渠' }}条目
                        </td>
                    </tr>
                </tbody>
            </table>
        </section>
    </div>
</template>

<style scoped>
/* 判定表列宽：渠道 / 模型偏宽，依据占剩余，来源与状态收窄 */
.vp-table col.vp-c-provider {
    width: 16%;
}

.vp-table col.vp-c-model {
    width: 24%;
}

.vp-table col.vp-c-verdict {
    width: 20%;
}

.vp-table col.vp-c-basis {
    width: 26%;
}

.vp-table col.vp-c-source {
    width: 9%;
}

.vp-table col.vp-c-state {
    width: 5%;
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
