<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import ChannelRail from '../components/ChannelRail.vue';
import Icon from '../components/Icon.vue';
import AccessChip from '../components/AccessChip.vue';
import { fetchConfig, fetchVision, saveConfig } from '../api.js';
import { askConfirm } from '../confirm.js';
import { fmtClock, fmtDuration, fmtTokens } from '../format.js';
import { accessLabelOf, ensureChannelMeta, providerLabel, providerRank } from '../composables/useChannelMeta.js';
import { ensureIcons } from '../icons.js';

/**
 * 能力核对（只读聚合 + 人工列可编辑）：
 * 每个「渠道 × 模型」一行，视觉 / 上下文 / 工具各三列：
 *   默认 = 网关目录（supportsImages / maxInputTokens / supportsToolCall，可能是假的）
 *   自动 = 运行时学习（novis 图片屏蔽 / ctxcap 上下文上限 / feat 账号工具标记按渠道聚合）
 *   人工 = 本页填写（视觉 / 工具按渠道三态，上下文按渠道 × 模型填 token），保存走 routingStore。
 * 生效优先级：自动（真实失败）> 人工 > 默认。
 * 默认 60 秒刷新自动列；配置只在进页与保存后重读，避免把未保存的人工编辑冲掉。
 *
 * 跨接入（2026-12-08）：entries 来自全部接入的池，行键 provider 是「接入id::渠道id」复合键；
 * 展示按复合键分卡分块（Agent2API 块在前，其它接入按接入 id 字母序，块内仍按渠道顺位）；
 * 人工三态（visionManual / toolManual）与 contextLimits 的配置键一律用裸渠道 id（entry.channelId）
 * —— 知识库与配置跨接入共享，复合键写进配置会静默失效。同名渠道在多个接入都出现时
 * 两行都显示，行上标「与另一接入共用这份配置」（口径甲）。
 */
const REFRESH_MS = 60000;

const entries = ref([]);
const revision = ref(null);
const updatedAt = ref(0);
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const savedAt = ref(0);
const keyword = ref('');
/** 只看受限：视觉被挡 / 上下文有上限 / 工具不可用（人工或自动） */
const onlyLimited = ref(false);
/** 每秒跳一次的时钟：运行时屏蔽/上限倒计时用 */
const nowTick = ref(Date.now());

/**
 * 人工标注的本地编辑态（键一律是**裸渠道 id**，跨接入共用同一份配置）：
 * vision / tool = 裸渠道 id → 'on'|'off'|''；context = 裸渠道 id|模型 → 数字字符串
 */
const visionManual = ref({});
const toolManual = ref({});
const contextManual = ref({});
const originalVision = ref({});
const originalTool = ref({});
const originalContext = ref({});
let timer = null;
let tickTimer = null;

/** 行的裸渠道 id：目录行自带 channelId；缺了回落复合键剥前缀（旧后端兼容）。 */
function entryChannelId(row) {
    const channelId = String(row?.channelId ?? '').trim();
    if (channelId) {
        return channelId;
    }
    const text = String(row?.provider ?? '');
    const index = text.indexOf('::');
    if (index > 0) {
        return text.slice(index + 2);
    }
    return text;
}

/** 行所属接入 id：目录行自带 accessId；缺了回落复合键前缀，裸键一律算 Agent2API。 */
function entryAccessId(row) {
    const accessId = String(row?.accessId ?? '').trim();
    if (accessId) {
        return accessId;
    }
    const text = String(row?.provider ?? '');
    const index = text.indexOf('::');
    if (index > 0) {
        return text.slice(0, index);
    }
    return 'agent2api';
}

/** 把配置里的名单/上限灌进编辑态（同时留一份原始快照做脏检查）。 */
function applyConfig(routing = {}) {
    const enabled = new Set(Array.isArray(routing.visionEnabledProviders) ? routing.visionEnabledProviders : []);
    const disabled = new Set(Array.isArray(routing.visionDisabledProviders) ? routing.visionDisabledProviders : []);
    const vision = {};
    for (const provider of new Set([...enabled, ...disabled])) {
        vision[provider] = enabled.has(provider) ? 'on' : 'off';
    }
    const toolEnabled = new Set(Array.isArray(routing.toolEnabledProviders) ? routing.toolEnabledProviders : []);
    const toolDisabled = new Set(Array.isArray(routing.toolDisabledProviders) ? routing.toolDisabledProviders : []);
    const tool = {};
    for (const provider of new Set([...toolEnabled, ...toolDisabled])) {
        tool[provider] = toolEnabled.has(provider) ? 'on' : 'off';
    }
    const context = {};
    for (const [key, value] of Object.entries(routing.contextLimits ?? {})) {
        context[key] = String(value);
    }
    visionManual.value = vision;
    originalVision.value = JSON.parse(JSON.stringify(vision));
    toolManual.value = tool;
    originalTool.value = JSON.parse(JSON.stringify(tool));
    contextManual.value = context;
    originalContext.value = JSON.parse(JSON.stringify(context));
}

async function pull(reloadConfig = false) {
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchVision();
        entries.value = Array.isArray(payload.entries) ? payload.entries : [];
        if (reloadConfig) {
            const cfg = await fetchConfig();
            applyConfig(cfg?.routing ?? {});
            revision.value = cfg?.db?.revision ?? null;
        }
        updatedAt.value = Date.now();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    pull(true);
    ensureIcons().catch(() => {
        // 图标读不到就用渠道名文字
    });
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 id
    });
    timer = setInterval(() => pull(false), REFRESH_MS);
    tickTimer = setInterval(() => {
        nowTick.value = Date.now();
    }, 1000);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
    if (tickTimer) {
        clearInterval(tickTimer);
    }
});

/** 所有出现过的人工渠道键（裸渠道 id；配置 ∪ 列表）。 */
const allProviders = computed(() => {
    const set = new Set(Object.keys(originalVision.value));
    for (const row of entries.value) {
        set.add(entryChannelId(row));
    }
    return [...set];
});

/** 脏项：人工列与原始快照不一致的数量。 */
const dirtyCount = computed(() => {
    let count = 0;
    for (const provider of allProviders.value) {
        if ((visionManual.value[provider] ?? '') !== (originalVision.value[provider] ?? '')) {
            count += 1;
        }
        if ((toolManual.value[provider] ?? '') !== (originalTool.value[provider] ?? '')) {
            count += 1;
        }
    }
    const keys = new Set([...Object.keys(originalContext.value), ...Object.keys(contextManual.value)]);
    for (const key of keys) {
        if (String(contextManual.value[key] ?? '').trim() !== String(originalContext.value[key] ?? '').trim()) {
            count += 1;
        }
    }
    return count;
});

/** 视觉选择项：跟随目录 / 强制有 / 强制无。 */
const visionOptions = [
    { label: '跟随目录', value: '' },
    { label: '有视觉', value: 'on' },
    { label: '无视觉', value: 'off' }
];

/** 工具选择项：跟随目录 / 强制支持 / 强制不支持。 */
const toolOptions = [
    { label: '跟随目录', value: '' },
    { label: '支持工具', value: 'on' },
    { label: '不支持', value: 'off' }
];

/** 三态胶囊的紧凑短文案：完整说明留在 title 里，控件只占一行。 */
const VISION_SHORT = { '': '跟随', on: '有', off: '无' };
const TOOL_SHORT = { '': '跟随', on: '支持', off: '不支持' };

/** 页面内输入 / 下拉统一 30px 高（naive small 默认 28px，只改本页主题变量） */
const controlTheme = { heightSmall: '30px' };

/**
 * 计数：总数 / 视觉受限 / 上下文受限 / 工具受限 / 人工标注渠道数（按裸渠道 id 计）。
 */
const counts = computed(() => {
    const list = entries.value;
    return {
        total: list.length,
        visionLimited: list.filter(row => !row.vision?.effective).length,
        contextLimited: list.filter(row => row.context?.auto || Number(row.context?.manualTokens) > 0).length,
        toolLimited: list.filter(row => row.tool?.effective === false).length,
        manual: allProviders.value.filter(provider => visionManual.value[provider]).length
    };
});

/** 行的展示顺序：先按接入分块（Agent2API 块在前，其它接入按接入 id 字母序），块内按渠道顺位 → 模型名。
 * providerRank 只认渠道排序表，非 Agent2API 接入恒返回最大值，直接用它会把其它接入全挤到最后，
 * 所以分块在排序里单独判，块内才用 providerRank。 */
const shownEntries = computed(() => {
    const text = keyword.value.trim().toLowerCase();
    return entries.value
        .filter(row => {
            if (!onlyLimited.value) {
                return true;
            }
            const visionLimited = !row.vision?.effective;
            const contextLimited = Boolean(row.context?.auto) || Number(row.context?.manualTokens) > 0;
            const toolLimited = row.tool?.effective === false;
            return visionLimited || contextLimited || toolLimited;
        })
        .filter(row => {
            if (!text) {
                return true;
            }
            return `${row.provider} ${row.model}`.toLowerCase().includes(text);
        })
        .sort((left, right) => {
            // 接入分块：agent2api 块在前，其它接入按 accessId 字母序
            const leftAccess = entryAccessId(left);
            const rightAccess = entryAccessId(right);
            const leftBlock = leftAccess === 'agent2api' ? 0 : 1;
            const rightBlock = rightAccess === 'agent2api' ? 0 : 1;
            if (leftBlock !== rightBlock) {
                return leftBlock - rightBlock;
            }
            if (leftBlock === 1 && leftAccess !== rightAccess) {
                return leftAccess < rightAccess ? -1 : 1;
            }
            // 块内：渠道顺位 → 渠道 → 模型名（非 Agent2API 的渠道顺位恒为最大值，
            // 加一级渠道比较保证同接入的行仍按渠道聚在一起，不被模型名打散）
            const rankDiff = providerRank(left.provider) - providerRank(right.provider);
            if (rankDiff !== 0) {
                return rankDiff;
            }
            if (left.provider !== right.provider) {
                return left.provider < right.provider ? -1 : 1;
            }
            if (left.model !== right.model) {
                return left.model < right.model ? -1 : 1;
            }
            return 0;
        });
});

/** 运行时屏蔽/上限的剩余时长文案。 */
function remainingText(node) {
    if (!node?.until) {
        return '—';
    }
    const ms = node.until - nowTick.value;
    if (ms <= 0) {
        return '即将解除';
    }
    return fmtDuration(ms);
}

/**
 * 裸渠道 id → 出现过的接入 id 集合：按**未筛选**的全部条目算，
 * 筛掉一半后「共用配置」的提示也不该消失（配置本身是全量的）。
 */
const channelAccesses = computed(() => {
    const map = new Map();
    for (const row of entries.value) {
        const channelId = entryChannelId(row);
        if (!map.has(channelId)) {
            map.set(channelId, new Set());
        }
        map.get(channelId).add(entryAccessId(row));
    }
    return map;
});

/**
 * 按渠道分组：一渠道一张染色卡。卡 id 用复合键（跨接入同名渠道各一张卡），
 * 组内模型沿用 shownEntries 的顺序；同名渠道出现在多个接入时各卡标「共用配置」提示（口径甲）。
 */
const groups = computed(() => {
    const map = new Map();
    for (const row of shownEntries.value) {
        if (!map.has(row.provider)) {
            map.set(row.provider, {
                id: row.provider,
                channelId: entryChannelId(row),
                accessId: entryAccessId(row),
                label: providerLabel(row.provider, { withAccess: false }),
                rows: []
            });
        }
        map.get(row.provider).rows.push(row);
    }
    const list = [...map.values()];
    for (const group of list) {
        const accesses = channelAccesses.value.get(group.channelId);
        // 同名渠道在多家接入都有条目：两卡都留着，各标一句共用配置
        const others = accesses && accesses.size > 1
            ? [...accesses].filter(accessId => accessId !== group.accessId)
            : [];
        group.shared = others.length > 0;
        group.sharedNote = others.length > 0
            ? `与 ${others.map(accessLabelOf).join('、')} 接入共用这份配置`
            : '';
    }
    return list;
});

/** 渠道卡折叠状态：默认全展开。 */
const collapsed = ref({});

/**
 * 左侧渠道导航：跟着筛选后的分组走，每条带该渠道的条目数。
 * 标签带接入名（非 Agent2API 才追加）：同名渠道跨接入各一条，左栏要能分开点。
 */
const railItems = computed(() => (
    groups.value.map(group => ({
        id: group.id,
        label: providerLabel(group.id),
        count: group.rows.length
    }))
));

/** 折叠 / 展开一张渠道卡。 */
function toggleProvider(provider) {
    collapsed.value = { ...collapsed.value, [provider]: !collapsed.value[provider] };
}

/** 视觉人工选择：同一渠道所有行共用一份标注（键 = 裸渠道 id）。 */
function setVision(row, value) {
    visionManual.value[entryChannelId(row)] = value;
}

/** 工具人工选择：同一渠道所有行共用一份标注（键 = 裸渠道 id）。 */
function setTool(row, value) {
    toolManual.value[entryChannelId(row)] = value;
}

/** 上下文人工上限：按裸渠道 × 模型存数字字符串，空 = 跟随目录（复合键写进配置会静默失效）。 */
function setContext(row, value) {
    contextManual.value[`${entryChannelId(row)}|${row.model}`] = value;
}

/** 还原未保存的人工改动。 */
function resetEdits() {
    visionManual.value = JSON.parse(JSON.stringify(originalVision.value));
    toolManual.value = JSON.parse(JSON.stringify(originalTool.value));
    contextManual.value = JSON.parse(JSON.stringify(originalContext.value));
    error.value = '';
}

/** 保存人工列：视觉名单 + 工具名单 + 上下文上限，走 routingStore（全量合并 + 版本锁）。 */
async function save() {
    saving.value = true;
    error.value = '';
    try {
        const enabled = [];
        const disabled = [];
        for (const [provider, value] of Object.entries(visionManual.value)) {
            if (value === 'on') {
                enabled.push(provider);
            } else if (value === 'off') {
                disabled.push(provider);
            }
        }
        const toolEnabled = [];
        const toolDisabled = [];
        for (const [provider, value] of Object.entries(toolManual.value)) {
            if (value === 'on') {
                toolEnabled.push(provider);
            } else if (value === 'off') {
                toolDisabled.push(provider);
            }
        }
        const limits = {};
        for (const [key, raw] of Object.entries(contextManual.value)) {
            const text = String(raw ?? '').trim();
            if (!text) {
                continue;
            }
            const value = Number(text);
            if (!Number.isFinite(value) || value <= 0) {
                throw new Error(`上下文上限「${key}」必须是正整数 token（留空 = 跟随目录）`);
            }
            limits[key] = Math.round(value);
        }
        // 版本号没拿到（首次 fetchConfig 失败）就不保存：
        // null 会跳过版本比对，整份覆盖别人的修改且无 409。宁可让用户先点「刷新配置」。
        if (revision.value === null || revision.value === undefined) {
            throw new Error('配置版本号还没读到，先点「刷新配置」再保存');
        }
        const payload = await saveConfig({
            visionEnabledProviders: enabled,
            visionDisabledProviders: disabled,
            toolEnabledProviders: toolEnabled,
            toolDisabledProviders: toolDisabled,
            contextLimits: limits
        }, revision.value);
        applyConfig(payload?.routing ?? {});
        revision.value = payload?.db?.revision ?? revision.value;
        await pull(false);
        savedAt.value = Date.now();
    } catch (e) {
        if (e.status === 409) {
            error.value = '别处已经改过配置，点「刷新配置」拿最新值再改';
        } else {
            error.value = e.message || String(e);
        }
    } finally {
        saving.value = false;
    }
}

/** 重读配置（会放弃未保存编辑：有改动时先问一句）。 */
async function reloadConfig() {
    if (dirtyCount.value > 0) {
        const ok = await askConfirm({
            title: '放弃未保存的人工列改动？',
            text: `本页有 ${dirtyCount.value} 处未保存的改动，刷新配置会按服务端最新值重载并丢掉它们。`,
            okText: '放弃并重载',
            tone: 'danger'
        });
        if (!ok) {
            return;
        }
    }
    await pull(true);
    savedAt.value = 0;
}

/** 还原按钮：一键丢弃本页全部未保存改动 */
async function resetGuarded() {
    const ok = await askConfirm({
        title: '还原未保存的改动？',
        text: `会把本页 ${dirtyCount.value} 处未保存的人工列改动恢复成上次保存/读取的值。`,
        okText: '还原',
        tone: 'danger'
    });
    if (!ok) {
        return;
    }
    resetEdits();
}
</script>

<template>
    <div class="account-page page-with-rail vis-page">
        <ChannelRail :items="railItems" />
        <section class="acct-panel vis-panel">
            <div class="vis-toolbar">
                <div class="vis-toolbar-row">
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        placeholder="搜渠道 / 模型"
                        clearable
                        class="vis-search"
                        :theme-overrides="controlTheme"
                    />
                    <div class="vis-filter">
                        <button
                            class="vis-chip-btn"
                            :class="{ active: !onlyLimited }"
                            @click="onlyLimited = false"
                        >全部 {{ counts.total }}</button>
                        <button
                            class="vis-chip-btn warn"
                            :class="{ active: onlyLimited }"
                            @click="onlyLimited = true"
                        >只看受限 {{ counts.visionLimited + counts.contextLimited + counts.toolLimited }}</button>
                    </div>
                    <span class="vis-toolbar-note">每 60 秒刷新自动列 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <div class="vis-toolbar-actions">
                        <button class="btn small" :disabled="loading" @click="pull(false)">刷新</button>
                        <button class="btn small" :disabled="loading" @click="reloadConfig">刷新配置</button>
                    </div>
                </div>
                <div class="vis-legend">
                    <span class="vis-legend-item"><b>默认</b> 网关目录（可能是假的）</span>
                    <span class="vis-legend-sep"></span>
                    <span class="vis-legend-item"><b>自动</b> 运行时学习</span>
                    <span class="vis-legend-sep"></span>
                    <span class="vis-legend-item"><b>人工</b> 你填（视觉 / 工具按渠道三态，上下文按渠道 × 模型填 token，留空跟随目录）</span>
                    <span class="vis-legend-sep"></span>
                    <span class="vis-legend-item">生效顺序：自动 &gt; 人工 &gt; 默认</span>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">{{ error }}</div>

            <div class="vis-counts">
                <span class="vis-pill">视觉受限 {{ counts.visionLimited }}</span>
                <span class="vis-pill">上下文受限 {{ counts.contextLimited }}</span>
                <span class="vis-pill">工具受限 {{ counts.toolLimited }}</span>
                <span class="vis-pill">人工标注渠道 {{ counts.manual }}</span>
            </div>

            <div v-if="loading && entries.length === 0" class="vis-skeleton" aria-hidden="true">
                <div v-for="row in 6" :key="row" class="vis-skeleton-row">
                    <span class="vis-sk vis-sk-model"></span>
                    <span class="vis-sk vis-sk-cell"></span>
                    <span class="vis-sk vis-sk-cell"></span>
                    <span class="vis-sk vis-sk-cell"></span>
                    <span class="vis-sk vis-sk-tail"></span>
                </div>
            </div>

            <div v-else-if="groups.length === 0" class="vis-empty">
                <span class="vis-empty-icon"><Icon name="eye" /></span>
                <span class="vis-empty-title">{{ entries.length === 0 ? '还没有能力数据' : '没有符合条件的条目' }}</span>
                <span class="vis-empty-text">
                    {{ entries.length === 0 ? '等模型目录与池组同步完再刷新。' : '换个关键词，或把筛选切回「全部」。' }}
                </span>
            </div>

            <div v-else class="vis-scroll">
                <section
                    v-for="group in groups"
                    :key="group.id"
                    class="vis-group"
                    :data-channel-id="group.id"
                >
                    <header class="vis-group-head">
                        <div class="vis-group-ident">
                            <ProviderLogo :provider="group.id" :label="group.label" :size="22" :radius="5" />
                            <div class="vis-group-text">
                                <span class="vis-group-name" :title="group.label">{{ group.label }}</span>
                                <span class="vis-group-id" :title="group.id">{{ group.id }}</span>
                                <AccessChip :access-id="group.accessId" />
                            </div>
                        </div>
                        <div class="vis-group-badges">
                            <span
                                v-if="group.shared"
                                class="vis-pill info"
                                :title="`同名渠道在多个接入都出现：${group.sharedNote}。人工标注 / 上下文上限按裸渠道 id 存，改一处两边同时生效`"
                            >共用配置</span>
                            <span class="vis-pill info">{{ group.rows.length }} 条</span>
                            <button class="btn small" @click="toggleProvider(group.id)">
                                {{ collapsed[group.id] ? '展开' : '折叠' }}
                            </button>
                        </div>
                    </header>

                    <table v-if="!collapsed[group.id]" class="vis-table">
                        <colgroup>
                            <col class="vis-c-model" />
                            <col class="vis-c-vd" />
                            <col class="vis-c-va" />
                            <col class="vis-c-vm" />
                            <col class="vis-c-cd" />
                            <col class="vis-c-ca" />
                            <col class="vis-c-cm" />
                            <col class="vis-c-td" />
                            <col class="vis-c-ta" />
                            <col class="vis-c-tm" />
                            <col class="vis-c-verdict" />
                        </colgroup>
                        <thead>
                            <tr class="vis-thead-group">
                                <th rowspan="2">模型</th>
                                <th colspan="3" class="vis-th-start">视觉</th>
                                <th colspan="3" class="vis-th-start">上下文上限</th>
                                <th colspan="3" class="vis-th-start">工具调用</th>
                                <th rowspan="2">结论</th>
                            </tr>
                            <tr class="vis-thead-sub">
                                <th class="vis-th-start">默认</th>
                                <th>自动</th>
                                <th>人工</th>
                                <th class="vis-th-start">默认</th>
                                <th>自动</th>
                                <th>人工</th>
                                <th class="vis-th-start">默认</th>
                                <th>自动</th>
                                <th>人工</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in group.rows" :key="`${row.provider}-${row.model}`">
                                <td class="vis-model-cell">
                                    <ModelName :provider="row.provider" :model="row.model" />
                                </td>
                                <td>
                                    <span class="vis-pill" :class="row.vision?.default ? 'ok' : 'danger'">
                                        {{ row.vision?.default ? '有视觉' : '无视觉' }}
                                    </span>
                                </td>
                                <td>
                                    <template v-if="row.vision?.auto">
                                        <div class="vis-auto" :title="row.vision.auto.reason || '—'">
                                            <div class="vis-auto-line">
                                                <span class="vis-pill warn">{{ row.vision.auto.providerWide ? '整条渠道' : '该模型' }}</span>
                                                <span class="vis-sub">剩 {{ remainingText(row.vision.auto) }}</span>
                                            </div>
                                            <span class="vis-reason">{{ row.vision.auto.reason || '—' }}</span>
                                        </div>
                                    </template>
                                    <span v-else class="vis-muted">—</span>
                                </td>
                                <td>
                                    <div class="vis-tri" role="group" :aria-label="`视觉人工标注：${group.label}`">
                                        <button
                                            v-for="option in visionOptions"
                                            :key="option.value"
                                            type="button"
                                            class="vis-tri-btn"
                                            :class="{ active: (visionManual[entryChannelId(row)] ?? '') === option.value }"
                                            :title="option.label"
                                            :aria-pressed="(visionManual[entryChannelId(row)] ?? '') === option.value"
                                            @click="setVision(row, option.value)"
                                        >{{ VISION_SHORT[option.value] }}</button>
                                    </div>
                                </td>
                                <td class="vis-col-start">
                                    <span class="vis-num">{{ fmtTokens(row.context?.defaultTokens) }}</span>
                                </td>
                                <td>
                                    <template v-if="row.context?.auto">
                                        <div class="vis-auto" :title="row.context.auto.reason || '—'">
                                            <div class="vis-auto-line">
                                                <span class="vis-pill warn">≈{{ fmtTokens(row.context.auto.tokens) }}</span>
                                                <span class="vis-sub">剩 {{ remainingText(row.context.auto) }}</span>
                                            </div>
                                            <span class="vis-reason">{{ row.context.auto.reason || '—' }}</span>
                                        </div>
                                    </template>
                                    <span v-else class="vis-muted">—</span>
                                </td>
                                <td>
                                    <NInput
                                        size="small"
                                        :value="contextManual[`${entryChannelId(row)}|${row.model}`] ?? ''"
                                        placeholder="跟随目录"
                                        :theme-overrides="controlTheme"
                                        class="vis-input"
                                        @update:value="value => setContext(row, value)"
                                    />
                                </td>
                                <td class="vis-col-start">
                                    <span class="vis-pill" :class="row.tool?.default ? 'ok' : 'danger'">
                                        {{ row.tool?.default ? '支持工具' : '不支持' }}
                                    </span>
                                </td>
                                <td>
                                    <template v-if="row.tool?.auto">
                                        <div class="vis-auto" :title="row.tool.auto.reason || '—'">
                                            <div class="vis-auto-line">
                                                <span class="vis-pill warn">{{ row.tool.auto.count }} 个号</span>
                                                <span class="vis-sub">剩 {{ remainingText(row.tool.auto) }}</span>
                                            </div>
                                            <span class="vis-reason">{{ row.tool.auto.reason || '—' }}</span>
                                        </div>
                                    </template>
                                    <span v-else class="vis-muted">—</span>
                                </td>
                                <td>
                                    <div class="vis-tri" role="group" :aria-label="`工具人工标注：${group.label}`">
                                        <button
                                            v-for="option in toolOptions"
                                            :key="option.value"
                                            type="button"
                                            class="vis-tri-btn"
                                            :class="{ active: (toolManual[entryChannelId(row)] ?? '') === option.value }"
                                            :title="option.label"
                                            :aria-pressed="(toolManual[entryChannelId(row)] ?? '') === option.value"
                                            @click="setTool(row, option.value)"
                                        >{{ TOOL_SHORT[option.value] }}</button>
                                    </div>
                                </td>
                                <td>
                                    <div class="vis-verdict">
                                        <div class="vis-verdict-chips">
                                            <span class="vis-pill" :class="row.vision?.effective ? 'ok' : 'danger'">
                                                视觉 {{ row.vision?.effective ? '可接图' : '跳过' }}
                                            </span>
                                            <span class="vis-pill" :class="row.tool?.effective ? 'ok' : 'danger'">
                                                工具 {{ row.tool?.effective ? '可接' : '跳过' }}
                                            </span>
                                        </div>
                                        <span class="vis-verdict-text" :title="`上下文上限 ${fmtTokens(row.context?.effectiveTokens)}`">
                                            上下文上限 {{ fmtTokens(row.context?.effectiveTokens) }}
                                        </span>
                                    </div>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="vis-savebar">
                <div class="vis-savebar-text">
                    <span v-if="savedAt" class="vis-pill ok">已保存 · {{ fmtClock(savedAt) }}</span>
                    <span v-else-if="dirtyCount > 0" class="vis-pill warn">{{ dirtyCount }} 项未保存</span>
                    <span v-else class="vis-muted">人工列没有改动</span>
                </div>
                <div class="vis-savebar-actions">
                    <button class="btn small" :disabled="saving || dirtyCount === 0" @click="resetGuarded">还原</button>
                    <button class="btn small primary" :disabled="saving || dirtyCount === 0" @click="save">
                        {{ saving ? '保存中…' : '保存人工列' }}
                    </button>
                </div>
            </div>

            <div class="vis-footer">
                <span>自动列每 60 秒刷新；人工列保存后立即生效</span>
                <span>改错了点「刷新配置」能拿回当前保存的值</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 能力补录页视觉：默认 / 自动 / 人工三列对照 ─────────────
   令牌统一取 styles.css 的 :root；本页只做版式，不改学习与保存逻辑。 */

.vis-panel {
    min-width: 0;
}

/* 左栏渠道列表：与模型清单页同一套选中态 */
.vis-page :deep(.chan-rail-head) {
    padding: 9px 8px 9px 12px;
    background: var(--panel);
}

.vis-page :deep(.chan-rail-title) {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.4px;
    color: var(--faint);
}

.vis-page :deep(.chan-rail-list) {
    padding: 5px;
}

.vis-page :deep(.chan-rail-item) {
    position: relative;
    gap: 7px;
    padding: 6px 8px 6px 10px;
    border-radius: var(--radius-xs);
    color: var(--text-soft);
    font-size: 12.5px;
}

.vis-page :deep(.chan-rail-item:hover) {
    background: var(--surface-2);
}

.vis-page :deep(.chan-rail-item.active) {
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.13) 0%, rgba(79, 70, 229, 0.045) 72%, rgba(79, 70, 229, 0) 100%);
    color: var(--brand);
    font-weight: 600;
}

.vis-page :deep(.chan-rail-item.active::before) {
    content: '';
    position: absolute;
    left: 0;
    top: 5px;
    bottom: 5px;
    width: 2px;
    border-radius: 99px;
    background: linear-gradient(180deg, #7c7cf6 0%, #4f46e5 100%);
}

.vis-page :deep(.chan-rail-count) {
    font-size: 10.5px;
    font-weight: 600;
    color: var(--faint);
    font-variant-numeric: tabular-nums;
}

.vis-page :deep(.chan-rail-item.active .chan-rail-count) {
    color: var(--brand);
}

/* 工具栏：搜索 / 筛选 / 刷新一行排开，图例说明放第二行 */
.vis-toolbar {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.vis-toolbar-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
}

.vis-search {
    width: 220px;
}

.vis-filter {
    display: flex;
    align-items: center;
    gap: 6px;
}

.vis-chip-btn {
    height: 26px;
    padding: 0 10px;
    border: 1px solid #e2e7f1;
    border-radius: 99px;
    background: linear-gradient(180deg, #ffffff 0%, #f6f8fc 100%);
    color: var(--text-soft);
    font-family: inherit;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
    transition: background 0.15s, border-color 0.15s, color 0.15s, box-shadow 0.15s;
}

.vis-chip-btn:hover {
    border-color: #c7d2fe;
    background: linear-gradient(180deg, #ffffff 0%, #f2f5ff 100%);
    color: #4338ca;
}

.vis-chip-btn.active {
    border-color: #c7d2fe;
    background: linear-gradient(180deg, #ffffff 0%, #eef2ff 100%);
    color: var(--brand);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.95),
        0 1px 2px rgba(79, 70, 229, 0.12);
}

.vis-chip-btn.warn.active {
    border-color: #fde68a;
    background: linear-gradient(180deg, #fffdf7 0%, #fff5df 100%);
    color: var(--warn);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.95),
        0 1px 2px rgba(217, 119, 6, 0.12);
}

.vis-toolbar-note {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.vis-toolbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.vis-legend {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
}

.vis-legend-item b {
    color: var(--text-soft);
    font-weight: 600;
}

.vis-legend-sep {
    width: 3px;
    height: 3px;
    border-radius: 50%;
    background: var(--line-strong);
}

/* 统计胶囊：细边框、单行 */
.vis-counts {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    padding: 10px 14px 0;
}

.vis-pill {
    display: inline-flex;
    align-items: center;
    height: 19px;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 99px;
    background: linear-gradient(180deg, #f8fafd 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.vis-pill.ok {
    border-color: #bbf7d0;
    background: linear-gradient(180deg, #fbfefc 0%, #edfaf4 100%);
    color: var(--ok);
}

.vis-pill.warn {
    border-color: #fde68a;
    background: linear-gradient(180deg, #fffdf7 0%, #fff5df 100%);
    color: var(--warn);
}

.vis-pill.danger {
    border-color: #fecaca;
    background: linear-gradient(180deg, #fffafa 0%, #ffeded 100%);
    color: var(--danger);
}

.vis-pill.info {
    border-color: #bae6fd;
    background: linear-gradient(180deg, #f7fcff 0%, #eaf6ff 100%);
    color: #0369a1;
}

/* 渠道分组卡：白底 + 1px 描边 + 顶部内高光 + 两层阴影 */
.vis-scroll {
    padding: 10px 14px 0;
}

.vis-group {
    margin-bottom: 10px;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 46%, #fafbfe 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
    overflow: hidden;
}

.vis-group-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 10px 12px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.vis-group-ident {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
}

.vis-group-text {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

/* 长渠道名省略，悬停 title 看完整值 */
.vis-group-name {
    overflow: hidden;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.vis-group-id {
    overflow: hidden;
    color: var(--faint);
    font-family: var(--font-mono);
    font-size: 11px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.vis-group-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

/* 表格：百分比列宽合计 100%，宽度永远等于卡片宽度，不横向滚动 */
.vis-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
}

.vis-table col.vis-c-model {
    width: 14%;
}

.vis-table col.vis-c-vd {
    width: 6.5%;
}

.vis-table col.vis-c-va {
    width: 7.5%;
}

.vis-table col.vis-c-vm {
    width: 9.5%;
}

.vis-table col.vis-c-cd {
    width: 7%;
}

.vis-table col.vis-c-ca {
    width: 7.5%;
}

.vis-table col.vis-c-cm {
    width: 9%;
}

.vis-table col.vis-c-td {
    width: 6.5%;
}

.vis-table col.vis-c-ta {
    width: 7%;
}

.vis-table col.vis-c-tm {
    width: 10.5%;
}

.vis-table col.vis-c-verdict {
    width: 15%;
}

.vis-table th {
    position: static;
    padding: 0 8px;
    border-top: 0;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.03em;
    text-align: left;
    vertical-align: middle;
    white-space: nowrap;
}

.vis-thead-group th {
    height: 28px;
    border-bottom: 1px solid var(--line);
    color: var(--text-soft);
    font-size: 11px;
    letter-spacing: 0.2px;
}

.vis-thead-sub th {
    height: 28px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
}

.vis-th-start {
    border-left: 1px solid var(--line);
}

.vis-table td {
    height: 40px;
    padding: 4px 8px;
    overflow: hidden;
    border-bottom: 1px solid #f2f4f7;
    color: var(--text-soft);
    font-size: 12.5px;
    text-overflow: ellipsis;
    vertical-align: middle;
    white-space: nowrap;
}

.vis-table tbody tr:hover td {
    background: #f3f7ff;
}

.vis-table tbody tr:last-child td {
    border-bottom: 0;
}

.vis-table td.vis-col-start {
    border-left: 1px solid #f2f4f7;
}

.vis-model-cell {
    min-width: 0;
}

.vis-model-cell :deep(.model-name-cell) {
    min-width: 0;
}

.vis-model-cell :deep(.account-name),
.vis-model-cell :deep(.account-sub) {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.vis-model-cell :deep(.account-sub) {
    margin-left: 0;
    font-size: 10.5px;
}

/* 自动列：胶囊 + 剩余时长一行，原因一行省略 */
.vis-auto {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    line-height: 1.25;
}

.vis-auto-line {
    display: flex;
    align-items: center;
    gap: 3px;
    min-width: 0;
    white-space: nowrap;
}

.vis-auto-line .vis-pill {
    flex: 0 0 auto;
    height: 17px;
    padding: 0 5px;
    font-size: 10px;
}

.vis-sub {
    overflow: hidden;
    color: var(--muted);
    font-size: 10px;
    text-overflow: ellipsis;
}

.vis-reason {
    display: block;
    overflow: hidden;
    color: var(--muted);
    font-size: 10px;
    line-height: 1.3;
    white-space: nowrap;
    text-overflow: ellipsis;
}

/* 人工三态：细边框胶囊，三段紧凑排一行；激活段白底浮起 */
.vis-tri {
    display: inline-flex;
    align-items: stretch;
    height: 26px;
    border: 1px solid #e2e7f1;
    border-radius: 99px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    overflow: hidden;
    box-shadow: inset 0 1px 2px rgba(16, 24, 40, 0.04);
}

.vis-tri-btn {
    padding: 0 4px;
    border: none;
    border-left: 1px solid #e2e7f1;
    background: transparent;
    color: var(--muted);
    font-family: inherit;
    font-size: 10px;
    font-weight: 600;
    line-height: 1;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.15s, color 0.15s, box-shadow 0.15s;
}

.vis-tri-btn:first-child {
    border-left: none;
}

.vis-tri-btn:hover {
    background: rgba(255, 255, 255, 0.72);
    color: var(--text);
}

.vis-tri-btn.active {
    background: linear-gradient(180deg, #ffffff 0%, #eef2ff 100%);
    color: var(--brand);
    box-shadow:
        inset 0 0 0 1px rgba(79, 70, 229, 0.10),
        0 1px 2px rgba(16, 24, 40, 0.06);
}

.vis-input {
    width: 100%;
}

.vis-num {
    display: block;
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.vis-muted {
    color: var(--muted);
    font-size: 11.5px;
}

/* 结论：两枚结果胶囊 + 上下文上限 */
.vis-verdict {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    line-height: 1.25;
}

.vis-verdict-chips {
    display: flex;
    align-items: center;
    gap: 3px;
    min-width: 0;
    white-space: nowrap;
}

.vis-verdict-chips .vis-pill {
    height: 17px;
    padding: 0 5px;
    font-size: 10px;
}

.vis-verdict-text {
    overflow: hidden;
    color: var(--muted);
    font-size: 10px;
    line-height: 1.3;
    white-space: nowrap;
    text-overflow: ellipsis;
}

/* 空态：图标光晕 + 说明，不再是整块灰 */
.vis-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    margin: 12px 14px;
    padding: 44px 16px;
    border: 1px dashed #d5dce9;
    border-radius: var(--radius);
    background-color: #fbfcff;
    background-image:
        radial-gradient(260px 120px at 50% 0%, rgba(79, 70, 229, 0.06) 0%, rgba(79, 70, 229, 0) 72%);
    background-repeat: no-repeat;
    text-align: center;
}

.vis-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 40px;
    height: 40px;
    margin-bottom: 4px;
    border: 1px solid #e4e9f3;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.06),
        0 10px 22px -14px rgba(79, 70, 229, 0.55);
}

.vis-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.vis-empty-title {
    color: var(--text-soft);
    font-size: 13px;
    font-weight: 600;
}

.vis-empty-text {
    color: var(--muted);
    font-size: 12px;
}

.vis-skeleton {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 14px 0;
}

.vis-skeleton-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fbfcff 100%);
}

.vis-sk {
    height: 12px;
    border-radius: 6px;
    background: linear-gradient(90deg, #edf0f7 25%, #f6f8fc 42%, #edf0f7 58%);
    background-size: 220% 100%;
    animation: vis-sk-shimmer 1.5s cubic-bezier(0.2, 0.7, 0.3, 1) infinite;
}

@keyframes vis-sk-shimmer {
    0% {
        background-position: 130% 0;
    }

    100% {
        background-position: -30% 0;
    }
}

.vis-sk-model {
    width: 18%;
}

.vis-sk-cell {
    width: 13%;
}

.vis-sk-tail {
    width: 32%;
    margin-left: auto;
}

@media (prefers-reduced-motion: reduce) {
    .vis-sk {
        animation: none;
    }
}

/* 保存条 / 页脚 */
.vis-savebar {
    position: sticky;
    bottom: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-top: 12px;
    padding: 10px 14px;
    border-top: 1px solid var(--line);
    background: rgba(255, 255, 255, 0.94);
    -webkit-backdrop-filter: saturate(160%) blur(8px);
    backdrop-filter: saturate(160%) blur(8px);
    box-shadow: 0 -8px 18px -18px rgba(30, 41, 89, 0.35);
}

.vis-savebar-text {
    min-width: 0;
}

.vis-savebar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.vis-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 14px;
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, #fbfcff 0%, #f7f9fe 100%);
    color: var(--muted);
    font-size: 11.5px;
}
</style>
