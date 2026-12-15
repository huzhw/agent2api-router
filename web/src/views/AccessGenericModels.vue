<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { fetchAccess, fetchCatalog, saveAccessModels } from '../api.js';
import { askConfirm } from '../confirm.js';
import { fmtClock, fmtTokensCoarse } from '../format.js';
import { costTitle, priceText, sourceLabel } from '../pricing.js';
import { accessLabelOf } from '../composables/useChannelMeta.js';

/**
 * 通用模型目录（给没有专属页面的接入用）。
 *
 * 这一页管什么：某一家接入的渠道 × 模型清单 —— 按渠道分组，逐条看启停、能力位、计价。
 *
 * 数据从哪来：GET /api/router/catalog 的 `providers`（跨接入合并目录，每行带 accessId 与复合键 id），
 * 只取 accessId 与 prop 一致的那些渠道；计价口径取同一份响应的 `pricing`（目录级币种与汇率）。
 * 接入本身（存在 / 停用）读 GET /api/router/access 的 list。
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

/** 配置版本（保存启用名单时带它做乐观锁） */
const revision = ref(null);
/** 草稿：模型 id → 是否启用（未保存的勾选） */
const draft = ref({});
const saving = ref(false);
const saveMessage = ref('');
const saveError = ref('');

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

/** 已保存的启用名单（小写）；空 = 全启用 */
const savedList = computed(() => {
    const list = accessRow.value?.models;
    if (!Array.isArray(list)) {
        return [];
    }
    return list.map(item => String(item ?? '').trim().toLowerCase()).filter(Boolean);
});

/** 基线：按已保存名单算这个模型该不该启用（没配名单 = 全启用） */
function baselineOf(id) {
    if (savedList.value.length === 0) {
        return true;
    }
    return savedList.value.includes(String(id).toLowerCase());
}

/** 勾选状态：草稿优先，没有草稿就按基线 */
function isChecked(id) {
    const value = draft.value[id];
    if (typeof value === 'boolean') {
        return value;
    }
    return baselineOf(id);
}

/** 草稿与基线是否不一致（一致就不给保存） */
const dirty = computed(() => {
    for (const id of allModelIds.value) {
        if (isChecked(id) !== baselineOf(id)) {
            return true;
        }
    }
    return false;
});

/** 勾选数量（给工具栏显示） */
const checkedCount = computed(() => allModelIds.value.filter(id => isChecked(id)).length);

/** 把草稿重置成已保存状态 */
function resetDraft() {
    const next = {};
    for (const id of allModelIds.value) {
        next[id] = baselineOf(id);
    }
    draft.value = next;
}

/** 放弃修改按钮：有未保存勾选时先问一句，确认才丢 */
async function askResetDraft() {
    const changed = allModelIds.value.filter(id => isChecked(id) !== baselineOf(id)).length;
    const ok = await askConfirm({
        title: '放弃未保存的勾选？',
        text: `这次改了 ${changed} 个模型的勾选，放弃后回到已保存的名单。`,
        okText: '放弃修改',
        tone: 'danger'
    });
    if (!ok) {
        return;
    }
    resetDraft();
}

/** 勾 / 取消勾一个模型（只动草稿，保存才写配置） */
function toggle(id, checked) {
    draft.value = { ...draft.value, [id]: checked === true };
}

/** 保存启用名单：一个都不勾 = 留空 = 全启用（整表覆盖，保存前把数量摆出来） */
async function save() {
    const checked = allModelIds.value.filter(id => isChecked(id));
    const total = allModelIds.value.length;
    const ok = await askConfirm({
        title: '保存启用名单？',
        text: '会整表覆盖这个接入的启用名单。',
        points: checked.length === 0
            ? [`一个都没勾 = 留空 = 全部 ${total} 个模型全部启用`, '保存后停用的模型会重新参与选路']
            : [`启用 ${checked.length} 个，停用 ${total - checked.length} 个`, '保存后立即生效'],
        okText: '保存',
        tone: checked.length === 0 ? 'danger' : 'primary'
    });
    if (!ok) {
        return;
    }
    saving.value = true;
    saveMessage.value = '';
    saveError.value = '';
    try {
        const models = checked;
        const result = await saveAccessModels(props.accessId, models, revision.value);
        if (result?.revision !== undefined) {
            revision.value = result.revision;
        }
        saveMessage.value = models.length === 0
            ? '已保存：启用名单留空 = 全部启用'
            : `已保存：启用 ${models.length} 个模型`;
        await pull();
        resetDraft();
    } catch (e) {
        saveError.value = errorText(e);
    } finally {
        saving.value = false;
    }
}

/** 列表筛选：全部 / 只看启用 / 只看停用（按当前勾选状态，和「状态」列一致）；默认只看启用 */
const statusFilter = ref('on');

/**
 * 表格里显示的模型：按筛选过滤。**只影响显示** —— 已勾计数、保存、脏标记仍按全量算，
 * 不会因为筛掉几行就漏保存。
 *
 * @param {object} provider 渠道行
 * @returns {object[]} 要显示的模型
 */
function visibleModelsOf(provider) {
    const models = modelsOf(provider);
    if (statusFilter.value === 'on') {
        return models.filter(model => isChecked(model.id));
    }
    if (statusFilter.value === 'off') {
        return models.filter(model => !isChecked(model.id));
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

/** 消费倍率 / 优惠文案：hub 的 credits（如 x0.11、x0.00）；没有写「—」 */
function creditTextOf(model) {
    const text = String(hubOf(model)?.credits ?? '').trim();
    if (text === '') {
        return '—';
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
        parts.push(`默认 ${defaultEffort}`);
    }
    if (hub?.reasoningCanDisable === true) {
        parts.push('可关闭思考');
    } else if (hub?.reasoningCanDisable === false) {
        parts.push('不可关闭思考');
    }
    return parts.join(' · ');
}

/** 默认采样参数文案：温度 / top_p（hub meta）；缺值写「—」 */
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
        parts.push(`top_p ${hub.topP}`);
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
        // 有未保存的勾选时不动草稿，也别刷新版本号 —— 草稿是旧值、版本号却已最新的话，
        // 保存时不会 409，会直接把别处刚改过的启用名单覆盖掉。重置草稿时两者一起对齐。
        if (!dirty.value) {
            if (accessPayload?.revision !== undefined) {
                revision.value = accessPayload.revision;
            }
            resetDraft();
        }
        pulledAt.value = Date.now();
    } catch (e) {
        error.value = errorText(e);
    } finally {
        loading.value = false;
    }
}

/**
 * 接入换了（顶栏切业务 / 深链落业务）：草稿是按接入算的，必须清掉重拉，
 * 否则草稿按旧接入算过一遍、又因为「有未保存修改」不再重置，勾选数就乱了。
 */
watch(() => props.accessId, () => {
    draft.value = {};
    saveMessage.value = '';
    saveError.value = '';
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
        <p class="ax-intro">
            {{ label }} 的模型目录：按渠道分组列出「渠道 × 模型」的能力位与计价（只读）；
            <strong>启用名单可改</strong>——勾选后点「保存启用名单」，没勾的模型仍列在目录里但标停用、不参与选路；
            一个都不勾保存 = 全部启用。目录来自 Router 的跨接入合并视图（/api/router/catalog）。
        </p>

        <div v-if="error" class="ax-alert danger" role="alert">
            <span class="ax-alert-title">读取模型目录失败</span>
            <span class="ax-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>

        <section class="ax-panel">
            <header class="ax-panel-head">
                <div class="ax-panel-ident">
                    <span class="ax-mark">{{ label.slice(0, 2) }}</span>
                    <div class="ax-panel-text">
                        <div class="ax-panel-title">
                            模型目录
                            <span class="ax-panel-id mono" :title="accessId">{{ accessId }}</span>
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
                        已勾 {{ checkedCount }} / {{ allModelIds.length }}
                        <template v-if="savedList.length === 0"> · 未配名单 = 全部启用</template>
                        · 每 60 秒自动刷新
                    </span>
                    <button v-if="dirty" class="btn small" :disabled="saving" @click="askResetDraft">放弃修改</button>
                    <button class="btn small primary" :disabled="!dirty || saving" @click="save">
                        {{ saving ? '保存中…' : '保存启用名单' }}
                    </button>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </header>

            <!-- 目录 KPI：只做展示汇总，勾选与保存仍按全量算 -->
            <div v-if="exists && enabled && providers.length > 0" class="ax-kpis">
                <span class="ax-kpi">渠道 <strong>{{ providers.length }}</strong></span>
                <span class="ax-kpi">模型 <strong>{{ totalModels }}</strong></span>
                <span class="ax-kpi ok">已勾选 <strong>{{ checkedCount }}</strong></span>
                <span class="ax-kpi" :class="{ 'is-alert': dirty }">
                    待保存 <strong>{{ dirty ? '有改动' : '无' }}</strong>
                </span>
            </div>

            <div v-if="saveMessage" class="ax-alert ok" role="status">
                <span class="ax-alert-text">{{ saveMessage }}</span>
            </div>
            <div v-if="saveError" class="ax-alert danger" role="alert">
                <span class="ax-alert-title">保存启用名单失败</span>
                <span class="ax-alert-text">{{ saveError }}</span>
            </div>

            <div v-if="loading && !catalog" class="ax-empty">
                <span class="ax-empty-title">正在读取模型目录…</span>
                <span class="ax-empty-text">第一次拉取 /api/router/catalog，稍等片刻。</span>
            </div>
            <div v-else-if="!exists" class="ax-empty">
                <span class="ax-empty-title">接入「{{ accessId }}」没有登记</span>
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
                            <span class="ax-group-name">{{ displayOr(provider.label, displayOr(provider.channelId, '—')) }}</span>
                            <span class="ax-group-id mono" :title="provider.id">{{ provider.channelId }}</span>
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
                            <col style="width: 5%" />
                            <col style="width: 20%" />
                            <col style="width: 8%" />
                            <col style="width: 7%" />
                            <col style="width: 7%" />
                            <col style="width: 11%" />
                            <col style="width: 9%" />
                            <col style="width: 16%" />
                            <col style="width: 9%" />
                            <col style="width: 8%" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th title="勾选 = 启用；保存后才生效">启用</th>
                                <th>模型</th>
                                <th>状态</th>
                                <th class="ta-right" title="该模型可接收的最大上下文 token 数">上下文</th>
                                <th class="ta-right" title="该模型单次最多输出的 token 数">最大输出</th>
                                <th class="ta-right" title="输入 / 输出单价，悬停看计价来源">成本</th>
                                <th title="消费倍率 / 优惠（来自 Hub 模型目录）">消费倍率/优惠</th>
                                <th title="可选的思考档位、默认档与能否关闭">思考档位</th>
                                <th title="默认采样参数（温度 / top_p）">默认采样参数</th>
                                <th>支持能力</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr
                                v-for="model in visibleModelsOf(provider)"
                                :key="model.id"
                                :class="{ 'ax-row-off': !isChecked(model.id) }"
                            >
                                <td class="ta-center">
                                    <input
                                        type="checkbox"
                                        :checked="isChecked(model.id)"
                                        :aria-label="`启用 ${model.id}`"
                                        @change="toggle(model.id, $event.target.checked)"
                                    />
                                </td>
                                <td class="ax-cell-model">
                                    <span class="ax-model-name ellipsis" :title="modelTitleOf(model)">{{ displayOr(model.name, model.id) }}</span>
                                    <span class="ax-model-id mono ellipsis" :title="model.id">{{ model.id }}</span>
                                </td>
                                <td>
                                    <span class="chip" :class="isChecked(model.id) ? 'ok' : 'muted'">
                                        {{ isChecked(model.id) ? '启用' : '停用' }}
                                    </span>
                                    <span
                                        v-if="isChecked(model.id) !== baselineOf(model.id)"
                                        class="ax-subflag"
                                        title="还没保存"
                                    >待保存</span>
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
                                            >{{ level }}</span>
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
                <span>目录是只读快照 · 加模型在 {{ label }} 自己的控制台操作 · 启用名单在本页改</span>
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

/* 接入徽标：品牌渐变 + 品牌色落影 */
.ax-mark {
    background: linear-gradient(135deg, #5f61ea 0%, #4f46e5 52%, #4338ca 100%);
    color: #ffffff;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.30),
        0 1px 2px rgba(49, 46, 129, 0.20),
        0 8px 16px -10px rgba(79, 70, 229, 0.85);
}

/* 目录 KPI：软底细边胶囊 */
.ax-kpis {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding: 10px 16px;
    border-bottom: 1px solid var(--line);
}

.ax-kpi {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    height: 24px;
    padding: 0 10px;
    border: 1px solid #e3e8f2;
    border-radius: 99px;
    background: linear-gradient(180deg, #fbfcff 0%, #f4f7fd 100%);
    color: var(--muted);
    font-size: 11px;
    line-height: 1;
}

.ax-kpi strong {
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 12px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.ax-kpi.ok {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
}

.ax-kpi.ok strong {
    color: #047857;
}

.ax-kpi.is-alert {
    border-color: #f5ddb0;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
}

.ax-kpi.is-alert strong {
    color: #b45309;
    font-family: var(--font-ui);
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

/* 勾选框走品牌色，与主按钮同一色系 */
.ax-table input[type="checkbox"] {
    accent-color: var(--brand);
    width: 14px;
    height: 14px;
    cursor: pointer;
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
