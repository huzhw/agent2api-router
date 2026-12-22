<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NCheckbox } from 'naive-ui';
import { fetchAccess, fetchCatalog, saveAccessModels } from '../api.js';
import { fmtClock, fmtTokensCoarse } from '../format.js';
import { costTitle, priceText, sourceLabel } from '../pricing.js';
import { accessLabelOf } from '../composables/useChannelMeta.js';
import AccessChip from '../components/AccessChip.vue';

/**
 * 通用模型目录（给没有专属页面的接入用）。
 *
 * 这一页管什么：某一家接入的渠道 × 模型清单 —— 按渠道分组，逐条看启停、能力位、计价。
 * **启用名单可勾选保存**：勾选后调 PUT /api/router/access/models 写 routing.access.<id>.params.models
 * （名单里的启用、名单外的停用；空名单 = 全启用，所以不允许保存空选）。
 * WorkBuddy2API Hub 直连的 WorkBuddy 账号池渠道，名单跟着 Hub 的模型目录勾选走，这里改了不变。
 *
 * 数据从哪来：GET /api/router/catalog 的 `providers`（跨接入合并目录，每行带 accessId 与复合键 id），
 * 只取 accessId 与 prop 一致的那些渠道；计价口径取同一份响应的 `pricing`（目录级币种与汇率）。
 * 接入本身（存在 / 停用）与配置版本 revision 读 GET /api/router/access。
 *
 * 口径：没有计价（pricing 为空或 priced=false）写「未定价」，不拿 0 冒充免费。
 */
const props = defineProps({
    accessId: { type: String, required: true }
});

const REFRESH_MS = 60000;

const catalog = ref(null);
const accessRow = ref(null);
/** 接入清单是否拿到：没拿到 = 不能断定「不存在」，页面只写读数失败，不乱扣帽子 */
const accessKnown = ref(false);
const loading = ref(false);
const error = ref('');
const pulledAt = ref(0);
let timer = null;

const label = computed(() => accessLabelOf(props.accessId));
const exists = computed(() => accessKnown.value && accessRow.value !== null);
const enabled = computed(() => accessRow.value?.enabled === true);

/** 目录级计价口径：币种 + 汇率，交给 pricing.js 折算 */
const catalogPricing = computed(() => catalog.value?.pricing ?? null);

/** 本接入的渠道清单：只留 accessId 匹配的（复合键 id 原样保留，logo / 标签按它查） */
const providers = computed(() => {
    const list = catalog.value?.providers;
    if (!Array.isArray(list)) {
        return [];
    }
    return list.filter(item => item && item.accessId === props.accessId);
});

/** 本接入的模型总数：按渠道 counts.total 累加（没给 counts 的渠道按模型条数算） */
const totalModels = computed(() => {
    let sum = 0;
    for (const provider of providers.value) {
        const total = Number(provider?.counts?.total);
        if (Number.isFinite(total)) {
            sum += total;
            continue;
        }
        const models = Array.isArray(provider?.models) ? provider.models : [];
        sum += models.length;
    }
    return sum;
});

/** 本接入全部模型 id（跨渠道去重，顺序按目录） */
const allModelIds = computed(() => {
    const ids = [];
    for (const provider of providers.value) {
        for (const model of modelsOf(provider)) {
            const id = String(model?.id ?? '');
            if (id && !ids.includes(id)) {
                ids.push(id);
            }
        }
    }
    return ids;
});

/** 模型当前是否启用：直接读目录里的 enabled（与选路同一口径，启用名单不在本页维护） */
function enabledOf(model) {
    return model?.enabled !== false;
}

/** 启用数量（跨渠道按模型 id 去重，给工具栏 / KPI 显示） */
const enabledCount = computed(() => {
    const ids = new Set();
    for (const provider of providers.value) {
        for (const model of modelsOf(provider)) {
            const id = String(model?.id ?? '');
            if (id && enabledOf(model)) {
                ids.add(id);
            }
        }
    }
    return ids.size;
});

/** 列表筛选：全部 / 只看启用 / 只看停用（按目录的 enabled，和「状态」列一致）；默认只看启用 */
const statusFilter = ref('on');

/** 页首指标卡（纯展示汇总）：渠道 / 模型 / 启用中 / 已停用 */
const metrics = computed(() => {
    const disabled = Math.max(0, allModelIds.value.length - enabledCount.value);
    return [
        { key: 'providers', label: '渠道', value: providers.value.length, note: '这家接入在目录里的渠道数', tone: '' },
        { key: 'models', label: '模型', value: totalModels.value, note: '渠道 × 模型条目总数', tone: '' },
        { key: 'enabled', label: '启用中', value: enabledCount.value, note: '当前启用名单里的模型数（跨渠道去重）', tone: 'ok' },
        { key: 'disabled', label: '已停用', value: disabled, note: '目录里有、但不在启用名单里的模型数', tone: '' }
    ];
});

/** 这家接入是不是 WorkBuddy2API Hub 直连：它的启用名单跟着 Hub 勾选走，说明只对它讲 */
const isHubAccess = computed(() => props.accessId === 'workbuddy2api');

/* ── 启用名单编辑（勾选 → 保存到 routing.access.<id>.params.models） ── */

/** 配置版本（保存名单时带回做乐观锁） */
const revision = ref(null);
/** 勾选中的模型 id（本地草稿，保存前不改目录） */
const draftIds = ref([]);
/** 草稿有没有被手动改过（改过要保存） */
const draftDirty = ref(false);
const saving = ref(false);
/** 保存结果提示（成功 / 失败一句话） */
const saveNotice = ref('');
/** 保存结果是不是错误（决定提示样式） */
const saveFailed = ref(false);

/** 目录里当前启用的模型 id（去重，顺序按目录） */
const enabledIds = computed(() => {
    const ids = [];
    for (const provider of providers.value) {
        for (const model of modelsOf(provider)) {
            const id = String(model?.id ?? '');
            if (id && enabledOf(model) && !ids.includes(id)) {
                ids.push(id);
            }
        }
    }
    return ids;
});

/** 草稿和目录同步：没手动改过就跟着目录的启用状态走 */
function syncDraft() {
    if (draftDirty.value) {
        return;
    }
    draftIds.value = enabledIds.value.slice();
}

/** 模型是否在草稿里 */
function isChecked(modelId) {
    return draftIds.value.includes(modelId);
}

/** 勾选 / 取消勾选 */
function toggleModel(modelId) {
    if (draftIds.value.includes(modelId)) {
        draftIds.value = draftIds.value.filter(id => id !== modelId);
    } else {
        draftIds.value = [...draftIds.value, modelId];
    }
    draftDirty.value = true;
    saveNotice.value = '';
}

/** 保存启用名单：PUT /api/router/access/models（空名单 = 全启用，所以空选不让存） */
async function saveDraft() {
    if (saving.value || !draftDirty.value) {
        return;
    }
    if (draftIds.value.length === 0) {
        saveFailed.value = true;
        saveNotice.value = '至少勾一个模型再保存（名单为空 = 全启用）';
        return;
    }
    saving.value = true;
    saveNotice.value = '';
    try {
        await saveAccessModels(props.accessId, draftIds.value, revision.value);
        draftDirty.value = false;
        saveFailed.value = false;
        saveNotice.value = '启用名单已保存';
        await pull();
    } catch (e) {
        saveFailed.value = true;
        saveNotice.value = `保存失败：${errorText(e)}`;
    } finally {
        saving.value = false;
    }
}

/**
 * 表格里显示的模型：按筛选过滤，只影响显示（计数按全量算）。
 *
 * @param {object} provider 渠道行
 * @returns {object[]} 要显示的模型
 */
function visibleModelsOf(provider) {
    const models = modelsOf(provider);
    if (statusFilter.value === 'on') {
        return models.filter(model => enabledOf(model));
    }
    if (statusFilter.value === 'off') {
        return models.filter(model => !enabledOf(model));
    }
    return models;
}

/** 时间戳归一：非法 / 缺值一律 0（0 = 没有这个时刻） */
function toNumber(value) {
    const num = Number(value);
    if (Number.isFinite(num)) {
        return num;
    }
    return 0;
}

/** 文本兜底：空串 / 缺值换成占位文案（纯取值兜底，单层） */
function displayOr(value, fallback) {
    const text = String(value ?? '').trim();
    if (text === '') {
        return fallback;
    }
    return text;
}

/** 目录读数时刻：优先目录刷新时刻，其次本地拉取时刻 */
const refreshedText = computed(() => {
    const at = toNumber(catalog.value?.refreshedAt);
    if (at) {
        return fmtClock(at);
    }
    if (pulledAt.value) {
        return fmtClock(pulledAt.value);
    }
    return '—';
});

/** 错误转人话 */
function errorText(e) {
    if (e && typeof e.message === 'string' && e.message !== '') {
        return e.message;
    }
    return String(e);
}

/** 渠道下的模型：启停各自计数，供表头徽章用 */
function countsOf(provider) {
    const total = Number(provider?.counts?.total);
    const enabledCount = Number(provider?.counts?.enabled);
    const disabledCount = Number(provider?.counts?.disabled);
    if (Number.isFinite(total) && Number.isFinite(enabledCount) && Number.isFinite(disabledCount)) {
        return { total, enabled: enabledCount, disabled: disabledCount };
    }
    const models = Array.isArray(provider?.models) ? provider.models : [];
    const on = models.filter(model => model?.enabled === true).length;
    return { total: models.length, enabled: on, disabled: models.length - on };
}

/** 模型清单：保持后端顺序（渠道内按 id 排过） */
function modelsOf(provider) {
    const models = provider?.models;
    if (!Array.isArray(models)) {
        return [];
    }
    return models;
}

/** 上下文 / 输出：0 表示没声明（契约层用 0 表示未知），写「—」 */
function tokenText(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) {
        return '—';
    }
    return fmtTokensCoarse(num);
}

/** 计价文案：没有定价写「未定价」；有定价给「输入 / 输出」 */
function priceLine(model) {
    const pricing = model?.pricing;
    if (!pricing || pricing.priced !== true) {
        return '未定价';
    }
    const input = priceText(pricing.input, pricing, catalogPricing.value);
    const output = priceText(pricing.output, pricing, catalogPricing.value);
    return `${input} / ${output}`;
}

/** 计价来源：没有定价写空（模板里已写「未定价」，不重复） */
function priceSourceOf(model) {
    const pricing = model?.pricing;
    if (!pricing || pricing.priced !== true) {
        return '';
    }
    return sourceLabel(pricing.source);
}

/** 能力位：契约层统一五个布尔 + 两个上限 */
function capsOf(model) {
    const caps = model?.capabilities ?? {};
    return [
        { key: 'text', label: '文本', on: true },
        { key: 'images', label: '视觉', on: caps.supportsImages === true },
        { key: 'reasoning', label: '思考', on: caps.supportsReasoning === true },
        { key: 'tool', label: '工具', on: caps.supportsToolCall === true }
    ];
}

/**
 * hub 展示字段：模型条目的 `meta.hub`（直连 hub 的接入才有，其它接入为 null）。
 * 对应 hub `/v1/models` 的 credits / 思考档位 / 采样参数 / 描述等字段；缺失一律不猜、页面写「—」。
 */
function hubOf(model) {
    const hub = model?.meta?.hub;
    if (!hub || typeof hub !== 'object' || Array.isArray(hub)) {
        return null;
    }
    return hub;
}

/** 消费倍率 / 优惠文案：hub 的 credits（如 x0.11、x0.00）写成「0.11 倍」；认不出的原样显示，没有写「—」 */
function creditTextOf(model) {
    const text = String(hubOf(model)?.credits ?? '').trim();
    if (text === '') {
        return '—';
    }
    const matched = /^x\s*([\d.]+)$/i.exec(text);
    if (matched) {
        return `${matched[1]} 倍`;
    }
    return text;
}

/** 思考档位的中文名：hub 给的是英文档位值（off / low / high / max …），有位置就写中文 */
const EFFORT_LABELS = {
    off: '关闭',
    none: '不思考',
    minimal: '最低',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最高'
};

/** 思考档位 → 中文名；认不出的原样返回 */
function effortLabel(level) {
    const text = String(level ?? '').trim();
    const key = text.toLowerCase();
    if (EFFORT_LABELS[key]) {
        return EFFORT_LABELS[key];
    }
    return text;
}

/** 思考档位列表：来自模型条目的 reasoningLevels（hub 的 reasoning_efforts） */
function effortLevelsOf(model) {
    return Array.isArray(model?.reasoningLevels)
        ? model.reasoningLevels.map(level => String(level ?? '').trim()).filter(Boolean)
        : [];
}

/** 思考档位说明：默认档 + 能否关闭思考（hub meta）；都没有返回空串 */
function effortNoteOf(model) {
    const hub = hubOf(model);
    const parts = [];
    const defaultEffort = String(hub?.reasoningDefaultEffort ?? '').trim();
    if (defaultEffort !== '') {
        parts.push(`默认 ${effortLabel(defaultEffort)}`);
    }
    if (hub?.reasoningCanDisable === true) {
        parts.push('可关闭思考');
    } else if (hub?.reasoningCanDisable === false) {
        parts.push('不可关闭思考');
    }
    return parts.join(' · ');
}

/** 默认采样参数文案：温度 / 核采样（hub meta）；缺值写「—」 */
function samplingTextOf(model) {
    const hub = hubOf(model);
    if (!hub) {
        return '—';
    }
    const parts = [];
    if (typeof hub.temperature === 'number' && Number.isFinite(hub.temperature)) {
        parts.push(`温度 ${hub.temperature}`);
    }
    if (typeof hub.topP === 'number' && Number.isFinite(hub.topP)) {
        parts.push(`核采样 ${hub.topP}`);
    }
    if (parts.length === 0) {
        return '—';
    }
    return parts.join(' · ');
}

/** 模型说明：hub 的 description（悬停模型名显示）；没有就用模型名兜底 */
function modelTitleOf(model) {
    const description = String(hubOf(model)?.description ?? '').trim();
    if (description !== '') {
        return description;
    }
    return displayOr(model.name, model.id);
}

/** 拉目录与接入登记：失败保留上次数据并摆出错误原文 */
async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const [catalogPayload, accessPayload] = await Promise.all([
            fetchCatalog(),
            fetchAccess().catch(() => null)
        ]);
        catalog.value = catalogPayload;
        const list = accessPayload?.list;
        if (Array.isArray(list)) {
            accessKnown.value = true;
            accessRow.value = list.find(item => item && item.id === props.accessId) ?? null;
        }
        if (accessPayload && accessPayload.revision !== undefined) {
            revision.value = accessPayload.revision;
        }
        pulledAt.value = Date.now();
        syncDraft();
    } catch (e) {
        error.value = errorText(e);
    } finally {
        loading.value = false;
    }
}

/**
 * 接入换了（顶栏切业务 / 深链落业务）：清掉提示后重拉，目录按新接入的 accessId 重新筛。
 */
watch(() => props.accessId, () => {
    pull();
});

onMounted(() => {
    pull();
    timer = setInterval(pull, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});
</script>

<template>
    <div class="ax-page">
        <div class="ax-intro">
            <p class="ax-intro-line">
                {{ label }} 的模型目录：按渠道分组列出「渠道 × 模型」的启停、能力位与计价；
                <strong>勾选要启用的模型后点「保存名单」</strong>才生效（写配置项 routing.access.{{ accessId }}.params.models；空名单 = 全部启用）。
            </p>
            <details class="ax-notes">
                <summary>口径说明</summary>
                <ul>
                    <li>目录来自 Router 的跨接入合并视图（/api/router/catalog）。</li>
                    <li>没有计价写「未定价」，不拿 0 冒充免费。</li>
                    <li v-if="isHubAccess">WorkBuddy2API Hub 直连的 WorkBuddy 账号池渠道，启用名单仍跟着 Hub 的「模型目录」勾选走（这里改了不变）。</li>
                </ul>
            </details>
        </div>

        <div v-if="error" class="ax-alert danger" role="alert">
            <span class="ax-alert-title">读取模型目录失败</span>
            <span class="ax-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>

        <section class="ax-panel">
            <header class="ax-panel-head">
                <div class="ax-panel-ident">
                    <div class="ax-panel-text">
                        <div class="ax-panel-title">
                            模型目录
                            <AccessChip :access-id="accessId" />
                        </div>
                        <div class="ax-panel-sub">
                            {{ providers.length }} 个渠道 · {{ totalModels }} 个模型 · 目录读数于 {{ refreshedText }}
                        </div>
                    </div>
                </div>
                <div class="ax-panel-actions">
                    <span class="ax-filter" role="group" aria-label="按启停筛选">
                        <button
                            type="button"
                            class="btn small"
                            :class="{ active: statusFilter === 'all' }"
                            @click="statusFilter = 'all'"
                        >全部</button>
                        <button
                            type="button"
                            class="btn small"
                            :class="{ active: statusFilter === 'on' }"
                            @click="statusFilter = 'on'"
                        >只看启用</button>
                        <button
                            type="button"
                            class="btn small"
                            :class="{ active: statusFilter === 'off' }"
                            @click="statusFilter = 'off'"
                        >只看停用</button>
                    </span>
                    <span class="refresh-note">
                        启用 {{ enabledCount }} / {{ allModelIds.length }} · 每 60 秒自动刷新
                    </span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                    <button class="btn small primary" :disabled="saving || !draftDirty" @click="saveDraft">
                        {{ saving ? '保存中…' : '保存名单' }}
                    </button>
                </div>
            </header>

            <div v-if="saveNotice" class="ax-alert" :class="saveFailed ? 'danger' : 'ok'" role="status">
                <span class="ax-alert-text">{{ saveNotice }}</span>
            </div>

            <!-- 目录指标卡：只做展示汇总 -->
            <div v-if="exists && enabled && providers.length > 0" class="ax-metrics">
                <div v-for="metric in metrics" :key="metric.key" class="ax-metric">
                    <span class="ax-metric-label">{{ metric.label }}</span>
                    <strong class="ax-metric-value" :class="metric.tone">{{ metric.value }}</strong>
                    <span class="ax-metric-note" :title="metric.note">{{ metric.note }}</span>
                </div>
            </div>

            <div v-if="loading && !catalog" class="ax-empty">
                <span class="ax-empty-title">正在读取模型目录…</span>
                <span class="ax-empty-text">第一次拉取 /api/router/catalog，稍等片刻。</span>
            </div>
            <div v-else-if="!exists" class="ax-empty">
                <span class="ax-empty-title">接入「{{ label }}」（标识 {{ accessId }}）没有登记</span>
                <span class="ax-empty-text">
                    配置 routing.access 里没有这一家，或适配器创建失败（启动日志里有原因）。
                    加一家的步骤见「接入登记」页底部的说明。
                </span>
            </div>
            <div v-else-if="!enabled" class="ax-empty">
                <span class="ax-empty-title">接入已停用</span>
                <span class="ax-empty-text">
                    停用只影响 Router 选路，目录快照仍在。要看模型清单先到「接入登记」（或本接入的总览页）把开关打开。
                </span>
            </div>
            <div v-else-if="providers.length === 0" class="ax-empty">
                <span class="ax-empty-title">这家接入还没有模型条目</span>
                <span class="ax-empty-text">
                    目录里没有该接入的渠道：可能接入刚启用还没同步完，或它自己的控制台里还没配模型。
                </span>
            </div>
            <div v-else class="ax-scroll">
                <section v-for="provider in providers" :key="provider.id" class="ax-group">
                    <header class="ax-group-head">
                        <div class="ax-group-ident">
                            <span class="ax-group-name" :title="`渠道标识：${provider.id}`">{{ displayOr(provider.label, displayOr(provider.channelId, '—')) }}</span>
                        </div>
                        <div class="ax-group-badges">
                            <span v-if="provider.custom" class="chip muted" title="自定义提供商">自定义</span>
                            <span class="chip ok">启用 {{ countsOf(provider).enabled }}</span>
                            <span v-if="countsOf(provider).disabled > 0" class="chip muted">
                                停用 {{ countsOf(provider).disabled }}
                            </span>
                        </div>
                    </header>
                    <table class="ax-table">
                        <colgroup>
                            <col style="width: 3%" />
                            <col style="width: 21%" />
                            <col style="width: 8%" />
                            <col style="width: 7%" />
                            <col style="width: 7%" />
                            <col style="width: 12%" />
                            <col style="width: 9%" />
                            <col style="width: 15%" />
                            <col style="width: 8%" />
                            <col style="width: 10%" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th title="勾选要启用的模型，点右上角「保存名单」">选</th>
                                <th>模型</th>
                                <th>状态</th>
                                <th class="ta-right" title="该模型可接收的最大上下文 token 数">上下文</th>
                                <th class="ta-right" title="该模型单次最多输出的 token 数">最大输出</th>
                                <th class="ta-right" title="输入 / 输出单价，悬停看计价来源">成本</th>
                                <th title="消费倍率 / 优惠（来自 Hub 模型目录）">消费倍率与优惠</th>
                                <th title="可选的思考档位、默认档与能否关闭">思考档位</th>
                                <th title="默认采样参数（温度 / 核采样）">默认采样参数</th>
                                <th>支持能力</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr
                                v-for="model in visibleModelsOf(provider)"
                                :key="model.id"
                                :class="{ 'ax-row-off': !enabledOf(model) }"
                            >
                                <td>
                                    <n-checkbox
                                        :checked="isChecked(model.id)"
                                        size="small"
                                        @update:checked="toggleModel(model.id)"
                                    />
                                </td>
                                <td class="ax-cell-model">
                                    <span class="ax-model-name ellipsis" :title="modelTitleOf(model)">{{ displayOr(model.name, model.id) }}</span>
                                    <span class="ax-model-id mono ellipsis" :title="model.id">{{ model.id }}</span>
                                </td>
                                <td>
                                    <span class="chip" :class="enabledOf(model) ? 'ok' : 'muted'">
                                        {{ enabledOf(model) ? '启用' : '停用' }}
                                    </span>
                                </td>
                                <td class="num ta-right">{{ tokenText(model.capabilities?.maxInputTokens) }}</td>
                                <td class="num ta-right">{{ tokenText(model.capabilities?.maxOutputTokens) }}</td>
                                <td class="num ta-right" :title="costTitle(model.pricing, catalogPricing)">
                                    <template v-if="model.pricing && model.pricing.priced === true">
                                        <span class="ax-cost-text">{{ priceLine(model) }}</span>
                                        <span class="ax-cost-source">{{ priceSourceOf(model) }}</span>
                                    </template>
                                    <span v-else class="muted-text">未定价</span>
                                </td>
                                <td class="num">{{ creditTextOf(model) }}</td>
                                <td>
                                    <div
                                        v-if="effortLevelsOf(model).length > 0 || effortNoteOf(model) !== ''"
                                        class="ax-hub-cell"
                                    >
                                        <div v-if="effortLevelsOf(model).length > 0" class="ax-caps-inline">
                                            <span
                                                v-for="level in effortLevelsOf(model)"
                                                :key="level"
                                                class="ax-cap on"
                                                :title="`Hub 原值：${level}`"
                                            >{{ effortLabel(level) }}</span>
                                        </div>
                                        <span v-if="effortNoteOf(model) !== ''" class="ax-hub-note">{{ effortNoteOf(model) }}</span>
                                    </div>
                                    <span v-else class="muted-text">—</span>
                                </td>
                                <td class="num">{{ samplingTextOf(model) }}</td>
                                <td>
                                    <div class="ax-caps-inline">
                                        <span
                                            v-for="cap in capsOf(model)"
                                            :key="cap.key"
                                            class="ax-cap"
                                            :class="{ on: cap.on }"
                                        >{{ cap.label }}</span>
                                    </div>
                                </td>
                            </tr>
                            <tr v-if="visibleModelsOf(provider).length === 0">
                                <td colspan="10" class="muted-text">这一组没有符合筛选条件的模型</td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="ax-foot">
                <span>勾选改动后点右上角「保存名单」才生效（写配置项 routing.access.&lt;id&gt;.params.models，空名单 = 全部启用）<template v-if="isHubAccess">；WorkBuddy2API Hub 直连的 WorkBuddy 账号池渠道以 Hub 勾选为准</template></span>
                <span>没有计价写「未定价」，不拿 0 冒充免费</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 通用模型目录：本组件内的表面层（不改全局 ax- 基线）──────────── */

.ax-panel {
    background: var(--vr-surface-grad);
    border-color: var(--vr-card-border);
    box-shadow: var(--vr-card-shadow);
}

/* 卡头：浅色渐变底 + 顶部内高光 */
.ax-panel-head {
    background: var(--vr-surface-head);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

/* 页首说明：一行摘要 + 可展开的口径说明（默认收起，不占版面） */
.ax-intro-line {
    margin: 0;
}

.ax-notes {
    margin-top: 6px;
}

.ax-notes > summary {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 10px;
    border: 1px solid var(--line);
    border-radius: 99px;
    background: #ffffff;
    color: var(--brand);
    font-size: 11.5px;
    cursor: pointer;
    user-select: none;
}

.ax-notes > summary:hover {
    border-color: #c7d2fe;
    background: var(--brand-soft);
}

.ax-notes > ul {
    margin: 8px 0 0;
    padding: 8px 12px 8px 26px;
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
    background: #fbfcff;
    color: var(--text-soft);
    font-size: 12px;
    line-height: 1.7;
}

/* 目录指标卡：浅渐变底 + 顶部内高光，数值等宽 */
.ax-metric {
    border-color: #e6ebf5;
    background: linear-gradient(180deg, #fbfcff 0%, #f5f7fd 100%);
    box-shadow: inset 0 1px 0 #ffffff, 0 1px 2px rgba(16, 24, 40, 0.03);
}

.ax-metric-value.ok {
    color: var(--ok);
}

/* 分组头：浅色渐变已有全局层，这里补一条左侧品牌细条 */
.ax-group-head {
    box-shadow: inset 3px 0 0 rgba(79, 70, 229, 0.28);
}

/* 表头浅色渐变 + 字距；行 hover 淡蓝 */
.ax-table thead th {
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    letter-spacing: 0.04em;
}

.ax-table tbody td {
    transition: background-color 0.15s ease;
}

.ax-table tbody tr:hover td {
    background: #f3f7ff;
}

/* 能力位胶囊：软底细边，亮态绿色 */
.ax-cap {
    border: 1px solid #e3e8f2;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
    font-weight: 500;
}

.ax-cap.on {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
}

/* Hub 模型目录字段：思考档位（档位胶囊 + 默认/可否关闭说明） */
.ax-hub-cell {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
}

.ax-hub-note {
    color: var(--muted);
    font-size: 10.5px;
    line-height: 1.3;
    white-space: normal;
}

/* 停用行：略降饱和，与启用行拉开 */
.ax-row-off td {
    background: #fbfcfe;
}

/* 空态：顶部极淡品牌光 + 图标光晕（CSS 画的圆点，纯装饰） */
.ax-empty {
    background: radial-gradient(420px 160px at 50% 0%, rgba(79, 70, 229, 0.05) 0%, rgba(79, 70, 229, 0) 72%);
}

.ax-empty::before {
    content: "";
    width: 34px;
    height: 34px;
    flex: 0 0 34px;
    margin-bottom: 6px;
    border-radius: 50%;
    background:
        radial-gradient(circle at 50% 50%, rgba(79, 70, 229, 0.20) 0 2px, rgba(79, 70, 229, 0) 2.5px),
        linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    border: 1px solid #e0e7fb;
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.06),
        0 10px 22px -16px rgba(79, 70, 229, 0.60);
}

.ax-alert.danger {
    background: linear-gradient(180deg, #fff7f7 0%, #fef2f2 100%);
}

.ax-alert.ok {
    background: linear-gradient(180deg, #f4fdf9 0%, #ecfdf5 100%);
}

/* 卡内保存提示：与表头 / 表体留出呼吸 */
.ax-panel > .ax-alert {
    margin: 10px 16px;
}

@media (prefers-reduced-motion: reduce) {
    .ax-table tbody td {
        transition: none;
    }
}
</style>
