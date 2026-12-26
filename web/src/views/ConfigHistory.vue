<script>
import { createDiscreteApi } from 'naive-ui';

/**
 * 提示条的模块级单例（懒建）。
 *
 * 为什么不用 useMessage：App.vue 没挂 NMessageProvider，useMessage 会直接抛错；
 * 挂一个 Provider 又要动外壳结构，不划算。
 * 为什么懒建：createDiscreteApi 一调就会往 body 塞容器 div，
 * 放模块顶层等于「打开页面就建」，没人进来也建；首次真正提示时才建更干净。
 * 为什么放模块作用域：放 setup 里每挂载一次就新建一个容器，来回切页会越积越多。
 * 主色跟 App.vue 的 themeOverrides 对齐，弹出来的提示不用 naive 默认绿。
 */
let messageApi = null;
function toast() {
    if (!messageApi) {
        messageApi = createDiscreteApi(['message'], {
            configProviderProps: {
                themeOverrides: {
                    common: { primaryColor: '#4f46e5' }
                }
            }
        }).message;
    }
    return messageApi;
}
</script>

<script setup>
import { computed, h, onMounted, ref } from 'vue';
import { NCollapse, NCollapseItem, NDataTable, NModal, NTag } from 'naive-ui';
import { askConfirm } from '../confirm.js';
import { configHistory, configRollback, configSnapshot } from '../api.js';
import { fmtClock, fmtInt, fmtTokens } from '../format.js';
import { accessLabelOf } from '../composables/useChannelMeta.js';

/**
 * 配置变更历史页：每次保存路由配置前，后端都留一份整份快照。
 * 这里只做三件事：看列表、看某一版的摘要详情、整份回滚到某一版。
 *
 * 为什么要有这页：保存逻辑是「删除三张表 + 重写」，旧值当场就没了；
 * 改错一个参数只能手工再改回去。有了历史就能一键整份回滚。
 *
 * 回滚的语义：把那一版快照再保存一次（当前配置被覆盖，正在跑的请求不受影响），
 * 回滚本身也会记一版历史（source=rollback），所以永远可以再滚回来。
 */

/** 列表一次取最近多少版：与后端默认一致，页面不做分页（保留策略最多 200 版）。 */
const HISTORY_LIMIT = 50;

const items = ref([]);
const keepVersions = ref(null);
const keepDays = ref(null);
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);

const detailOpen = ref(false);
const detailLoading = ref(false);
const detailError = ref('');
const detailRow = ref(null);
const detail = ref(null);

/** 正在回滚的那一行 id：只禁那一行的按钮，别的行照常可点。 */
const rollingId = ref(null);

/** 错误对象 → 一句人话：优先用后端 / 浏览器给的原话。 */
function errorTextOf(e) {
    if (e && e.message) {
        return e.message;
    }
    return String(e);
}

/** 任意值 → 展示文字：空值统一显示「—」。 */
function textOf(value) {
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    return String(value);
}

/** 保留策略的两个读数：没读到之前显示「—」，不把「没读到」画成 0。 */
const keepVersionsText = computed(() => {
    if (keepVersions.value === null) {
        return '—';
    }
    return String(keepVersions.value);
});
const keepDaysText = computed(() => {
    if (keepDays.value === null) {
        return '—';
    }
    return String(keepDays.value);
});

/** 拉列表：后端同时回保留策略（keepVersions / keepDays），页头与页脚共用。 */
async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const payload = await configHistory(HISTORY_LIMIT);
        if (Array.isArray(payload.items)) {
            items.value = payload.items;
        } else {
            items.value = [];
        }
        // 保留策略：没回这个字段就保持「—」，别把缺失当成 0 版
        if (payload.keepVersions !== null && payload.keepVersions !== undefined) {
            const versions = Number(payload.keepVersions);
            if (Number.isFinite(versions)) {
                keepVersions.value = versions;
            }
        }
        if (payload.keepDays !== null && payload.keepDays !== undefined) {
            const days = Number(payload.keepDays);
            if (Number.isFinite(days)) {
                keepDays.value = days;
            }
        }
        updatedAt.value = Date.now();
    } catch (e) {
        error.value = errorTextOf(e);
    } finally {
        loading.value = false;
    }
}

/**
 * 来源标识：panel=页面保存（蓝）/ rollback=回滚（绿）/ seed=首启灌种子（灰）。
 * 后端以后加新来源时退回灰色 + 原样文字，不显示成空白。
 */
function sourceMetaOf(source) {
    if (source === 'panel') {
        return { label: '页面保存', type: 'info' };
    }
    if (source === 'rollback') {
        return { label: '回滚', type: 'success' };
    }
    if (source === 'seed') {
        return { label: '首启种子', type: 'default' };
    }
    if (source) {
        return { label: String(source), type: 'default' };
    }
    return { label: '未知', type: 'default' };
}

/** 摘要空值显示「—」（这一版没有摘要不等于配置为空）。 */
function summaryOf(row) {
    const text = String(row.summary ?? '').trim();
    if (text) {
        return text;
    }
    return '—';
}

/** 回滚按钮文案：只在等接口回来的那一行变成「回滚中…」。 */
function rollbackLabelOf(row) {
    if (rollingId.value === row.id) {
        return '回滚中…';
    }
    return '回滚到这一版';
}

/** 打开详情：先清空上一版，避免弹窗里先闪一眼旧快照。 */
async function openDetail(row) {
    detailRow.value = row;
    detailOpen.value = true;
    detailLoading.value = true;
    detailError.value = '';
    detail.value = null;
    try {
        detail.value = await configSnapshot(row.id);
    } catch (e) {
        detailError.value = errorTextOf(e);
    } finally {
        detailLoading.value = false;
    }
}

/** 回滚：必须先过全站统一二次确认；确认后写接口并刷新列表。 */
async function rollback(row) {
    const ok = await askConfirm({
        title: `回滚到第 ${row.revision} 版？`,
        text: `会把整份路由配置恢复到 ${row.changedAt} 那一版的状态；当前配置会被覆盖。`,
        points: [
            '回滚本身也会记一版历史，随时可以再滚回来',
            '正在跑的请求不受影响'
        ],
        tone: 'danger',
        okText: '回滚'
    });
    if (!ok) {
        return;
    }
    rollingId.value = row.id;
    try {
        const result = await configRollback(row.id);
        let current = result.revision;
        if (current === undefined || current === null) {
            current = '—';
        }
        toast().success(`已回滚到第 ${row.revision} 版（新版本号 ${current}）`);
        await pull();
    } catch (e) {
        toast().error(`回滚失败：${errorTextOf(e)}`);
    } finally {
        rollingId.value = null;
    }
}

/**
 * 表格列：时间 / 版本号 / 来源 / 摘要 / 操作。
 * 用 computed 而不是常量：回滚中要禁用那一行的按钮，列定义随 rollingId 换一份，
 * 表格才会重渲染那一格（静态列 + 数据没变时 naive 不会重跑 render）。
 */
const columns = computed(() => [
    {
        title: '时间',
        key: 'changedAt',
        width: 170,
        render(row) {
            return h('span', { class: 'cfgh-mono' }, textOf(row.changedAt));
        }
    },
    {
        title: '版本号',
        key: 'revision',
        width: 100,
        render(row) {
            return h('span', { class: 'cfgh-mono' }, `#${row.revision}`);
        }
    },
    {
        title: '来源',
        key: 'source',
        width: 110,
        render(row) {
            const meta = sourceMetaOf(row.source);
            return h(NTag, { size: 'small', bordered: false, type: meta.type }, {
                default: () => meta.label
            });
        }
    },
    {
        title: '摘要',
        key: 'summary',
        minWidth: 240,
        render(row) {
            const text = summaryOf(row);
            // 长摘要单行截断，悬停看全文（原生 title，不用 naive 的 ellipsis 浮层）
            return h('span', { class: 'cfgh-summary', title: text }, text);
        }
    },
    {
        title: '操作',
        key: 'actions',
        width: 200,
        render(row) {
            return h('div', { class: 'cfgh-actions' }, [
                h('button', {
                    class: 'btn small',
                    type: 'button',
                    onClick: () => openDetail(row)
                }, '看详情'),
                h('button', {
                    class: 'btn small danger-text',
                    type: 'button',
                    disabled: rollingId.value === row.id,
                    onClick: () => rollback(row)
                }, rollbackLabelOf(row))
            ]);
        }
    }
]);

/** 详情用：routing 整块；缺字段时给空对象，摘要区各自兜底。 */
const detailRouting = computed(() => {
    if (!detail.value) {
        return {};
    }
    const routing = detail.value.routing;
    if (!routing || typeof routing !== 'object') {
        return {};
    }
    return routing;
});

/** 规格档位：几档、每档的上下文 / 输出上限。 */
const detailTiers = computed(() => {
    const tiers = detailRouting.value.tiers;
    if (!Array.isArray(tiers)) {
        return [];
    }
    return tiers;
});

/** 并发与锁：六个最关键的运行参数 + 按渠道单独配的并发上限（其余细节看原始 JSON）。 */
const detailLocks = computed(() => {
    const routing = detailRouting.value;
    const fields = [
        { key: 'maxInFlightPerChannel', label: '每渠道同时处理' },
        { key: 'switchLockSec', label: '换号后锁定（秒）' },
        { key: 'switchLockRefreshWithinSec', label: '稳定锁续期阈值（秒）' },
        { key: 'switchLockRefreshToSec', label: '稳定锁续期到（秒）' },
        { key: 'callFailSwitchLockSec', label: '失败后换号锁（秒）' },
        { key: 'queueMaxDepthPerChannel', label: '每渠道队列上限' }
    ];
    const rows = fields.map(field => {
        const raw = routing[field.key];
        if (raw === undefined || raw === null || raw === '') {
            return { label: field.label, value: '—' };
        }
        return { label: field.label, value: String(raw) };
    });
    // 按渠道单独配的并发上限：族键 → 上限
    const limits = routing.channelLimits && typeof routing.channelLimits === 'object' ? routing.channelLimits : {};
    const limitEntries = Object.entries(limits);
    rows.push({
        label: '按渠道并发上限',
        value: limitEntries.length === 0
            ? '—'
            : limitEntries.map(([key, value]) => `${key} ${value}`).join(' · ')
    });
    return rows;
});

/** 对象键数：模型档位 / 模型评分 / 归类映射三块条数。 */
function countKeysOf(value) {
    if (!value || typeof value !== 'object') {
        return 0;
    }
    return Object.keys(value).length;
}

const detailCounts = computed(() => {
    const routing = detailRouting.value;
    return [
        { label: '模型档位', value: countKeysOf(routing.modelTiers) },
        { label: '模型评分', value: countKeysOf(routing.modelCapability) },
        { label: '归类映射', value: countKeysOf(routing.modelAliases) }
    ];
});

/** 接入开关：每家接入一行，enabled=true 才显示「启用」。 */
const detailAccess = computed(() => {
    const access = detailRouting.value.access;
    if (!access || typeof access !== 'object') {
        return [];
    }
    const rows = [];
    for (const key of Object.keys(access)) {
        let item = access[key];
        if (!item || typeof item !== 'object') {
            item = {};
        }
        const label = accessLabelOf(key);
        const enabled = item.enabled === true;
        let tagType = 'default';
        let stateText = '停用';
        if (enabled) {
            tagType = 'success';
            stateText = '启用';
        }
        rows.push({ key, label, tagType, stateText });
    }
    return rows;
});

/** 原始 JSON：折叠区里整份平铺，给要对细节的人看。 */
const rawJson = computed(() => {
    if (!detail.value) {
        return '';
    }
    return JSON.stringify(detail.value.routing, null, 2);
});

/** 弹窗标题：带版本号与时间，关掉再开不会认错版。 */
const detailTitle = computed(() => {
    const row = detailRow.value;
    if (!row) {
        return '配置快照详情';
    }
    return `第 ${row.revision} 版 · ${row.changedAt}`;
});

onMounted(pull);
</script>

<template>
    <div class="account-page cfgh-page">
        <section class="acct-panel">
            <!-- 卡片头：标题 / 说明（保留策略）+ 刷新 -->
            <header class="cfgh-head">
                <div class="cfgh-head-main">
                    <div class="cfgh-title-line">
                        <span class="cfgh-title">配置变更历史 · 每次保存都留一份快照</span>
                        <span class="cfgh-total">共 {{ items.length }} 版</span>
                    </div>
                    <p class="cfgh-sub">
                        保留最近 {{ keepVersionsText }} 版 / {{ keepDaysText }} 天；回滚会把整份路由配置恢复到那一版
                    </p>
                </div>
                <div class="cfgh-head-actions">
                    <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </header>

            <div v-if="error" class="cfgh-alert danger" role="alert">读取失败：{{ error }}</div>

            <n-data-table
                class="cfgh-table"
                :columns="columns"
                :data="items"
                :loading="loading"
                :row-key="row => row.id"
                :max-height="560"
                :bordered="false"
                size="small"
            >
                <template #empty>
                    <div class="cfgh-empty">还没有配置变更记录（每次保存配置都会自动留一版）</div>
                </template>
            </n-data-table>

            <div class="cfgh-footer">
                保留最近 {{ keepVersionsText }} 版 / {{ keepDaysText }} 天，更早的自动清理
            </div>
        </section>

        <!-- 详情弹窗：关键块摘要，不整份 JSON 平铺；原始 JSON 收在折叠里 -->
        <n-modal
            v-model:show="detailOpen"
            preset="card"
            :title="detailTitle"
            :bordered="false"
            style="width: 780px; max-width: 94vw;"
        >
            <div v-if="detailLoading" class="cfgh-modal-state">读取快照中…</div>
            <div v-else-if="detailError" class="cfgh-alert danger in-modal" role="alert">{{ detailError }}</div>
            <div v-else-if="detail" class="cfgh-detail">
                <!-- 规格档位 -->
                <section class="cfgh-block">
                    <div class="cfgh-block-head">
                        <span class="cfgh-block-title">规格档位</span>
                        <span class="cfgh-block-note">{{ detailTiers.length }} 档</span>
                    </div>
                    <div v-if="detailTiers.length === 0" class="cfgh-block-empty">这一版没有规格档位</div>
                    <div v-for="(tier, index) in detailTiers" :key="tier.id ?? index" class="cfgh-tier-row">
                        <span class="cfgh-tier-name">{{ tier.label }}</span>
                        <span class="cfgh-tier-spec">
                            上下文 {{ fmtTokens(tier.context) }} · 输出 {{ fmtTokens(tier.output) }}
                        </span>
                    </div>
                </section>

                <!-- 并发与锁 -->
                <section class="cfgh-block">
                    <div class="cfgh-block-head">
                        <span class="cfgh-block-title">并发与锁</span>
                    </div>
                    <div class="cfgh-kv-grid">
                        <div v-for="item in detailLocks" :key="item.label" class="cfgh-kv">
                            <span class="cfgh-kv-label">{{ item.label }}</span>
                            <span class="cfgh-kv-value">{{ item.value }}</span>
                        </div>
                    </div>
                </section>

                <!-- 配置规模 -->
                <section class="cfgh-block">
                    <div class="cfgh-block-head">
                        <span class="cfgh-block-title">配置规模</span>
                    </div>
                    <div class="cfgh-count-row">
                        <span v-for="item in detailCounts" :key="item.label" class="cfgh-count">
                            {{ item.label }} <b>{{ fmtInt(item.value) }}</b> 条
                        </span>
                    </div>
                </section>

                <!-- 接入开关 -->
                <section class="cfgh-block">
                    <div class="cfgh-block-head">
                        <span class="cfgh-block-title">接入开关</span>
                    </div>
                    <div v-if="detailAccess.length === 0" class="cfgh-block-empty">这一版没有接入开关记录</div>
                    <div v-else class="cfgh-access-row">
                        <span v-for="item in detailAccess" :key="item.key" class="cfgh-access">
                            <span class="cfgh-access-label">{{ item.label }}</span>
                            <n-tag :type="item.tagType" size="small" :bordered="false">{{ item.stateText }}</n-tag>
                        </span>
                    </div>
                </section>

                <!-- 原始 JSON：要抠细节时展开 -->
                <n-collapse class="cfgh-raw">
                    <n-collapse-item title="看原始 JSON" name="raw">
                        <pre class="cfgh-json">{{ rawJson }}</pre>
                    </n-collapse-item>
                </n-collapse>
            </div>
        </n-modal>
    </div>
</template>

<style scoped>
/* 卡片头：左侧标题 / 保留策略说明，右侧刷新（与排行榜页同一形态） */
.cfgh-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 13px 16px 11px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.cfgh-head-main {
    min-width: 0;
}

.cfgh-title-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    min-width: 0;
}

.cfgh-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.cfgh-total {
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.cfgh-sub {
    margin: 3px 0 0;
    font-size: 12px;
    color: var(--muted);
    line-height: 1.5;
}

.cfgh-head-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
    padding-top: 1px;
}

.cfgh-alert {
    margin: 10px 14px 0;
    padding: 8px 12px;
    border-radius: var(--radius-sm);
    font-size: 12px;
    line-height: 1.5;
}

/* 弹窗里的错误条：不跟随卡片内边距留白 */
.cfgh-alert.in-modal {
    margin: 0;
}

.cfgh-alert.danger {
    border: 1px solid #fecaca;
    background: var(--danger-soft);
    color: var(--danger);
}

/* 表格：不额外加内边距（naive 自带单元格留白），这里只作 :deep 的作用域根 */
.cfgh-table {
    padding: 0;
}

/* 单元格里的类由 render 函数生成，拿不到 scoped 的 data-v：
   统一从表格根节点穿透下去，否则等宽字体 / 截断样式不生效 */
.cfgh-table :deep(.cfgh-mono) {
    font-family: var(--font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
}

.cfgh-table :deep(.cfgh-actions) {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

/* 摘要列：超长单行截断，完整内容走原生 title 悬停 */
.cfgh-table :deep(.cfgh-summary) {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.cfgh-empty {
    padding: 26px 12px;
    color: var(--muted);
    font-size: 12px;
    text-align: center;
}

.cfgh-footer {
    padding: 8px 14px;
    border-top: 1px solid var(--line);
    color: var(--muted);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
}

/* ── 详情弹窗 ───────────────────────────────────────── */
.cfgh-modal-state {
    padding: 24px 4px;
    color: var(--muted);
    font-size: 12px;
    text-align: center;
}

.cfgh-detail {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.cfgh-block {
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
    background: #fbfcff;
    padding: 10px 12px;
}

.cfgh-block-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin-bottom: 8px;
}

.cfgh-block-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
}

.cfgh-block-note {
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}

.cfgh-block-empty {
    padding: 4px 0;
    color: var(--muted);
    font-size: 12px;
}

.cfgh-tier-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    padding: 3px 0;
    font-size: 12px;
}

.cfgh-tier-name {
    color: var(--text-soft);
}

.cfgh-tier-spec {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.cfgh-kv-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px 18px;
}

.cfgh-kv {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    font-size: 12px;
}

.cfgh-kv-label {
    color: var(--muted);
}

.cfgh-kv-value {
    color: var(--text-soft);
    font-family: var(--font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
}

.cfgh-count-row {
    display: flex;
    align-items: center;
    gap: 18px;
    flex-wrap: wrap;
    font-size: 12px;
    color: var(--muted);
}

.cfgh-count b {
    color: var(--text);
    font-variant-numeric: tabular-nums;
}

.cfgh-access-row {
    display: flex;
    align-items: center;
    gap: 16px;
    flex-wrap: wrap;
}

.cfgh-access {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--text-soft);
}

.cfgh-raw :deep(.n-collapse-item__header-main) {
    font-size: 12px;
    color: var(--muted);
}

/* 原始 JSON：等宽、限高滚动，长快照不把弹窗撑出屏 */
.cfgh-json {
    margin: 0;
    max-height: 320px;
    overflow: auto;
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-xs);
    background: #0f172a;
    color: #e2e8f0;
    font-family: var(--font-mono);
    font-size: 11.5px;
    line-height: 1.5;
    white-space: pre;
}
</style>
