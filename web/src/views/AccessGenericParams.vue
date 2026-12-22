<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccess } from '../api.js';
import { fmtClock } from '../format.js';
import { accessLabelOf, ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';
import AccessChip from '../components/AccessChip.vue';

/**
 * 接入参数（只读，所有接入共用这一页）。
 *
 * 这一页管什么：Router 连接这家接入用的参数（已脱敏）+ 上游是谁 + 它声明的能力位。
 *
 * 数据从哪来：GET /api/router/access 的 `config`。后端 accessPublic.js 按每家接入的
 * 白名单下发 `upstream`（上游名称与入口说明）与 `params`（参数行数组）；
 * 密钥只回 `configured`，路径与明文不出后端。所有接入走同一份视图，不再各写一套页面。
 *
 * 为什么只读：这些是本机连接参数，改它们等于把凭据发到任意地址 —— 只能改配置文件后重启 Router。
 * 页面只做展示与核对，不提供编辑入口。
 *
 * 参数行：后端给什么顺序就按什么顺序显示；没配的键后端不下发，页面不补空行。
 */
const props = defineProps({
    accessId: { type: String, required: true }
});

const REFRESH_MS = 60000;

const snapshot = ref(null);
const loading = ref(false);
const error = ref('');
const pulledAt = ref(0);
let timer = null;

const label = computed(() => accessLabelOf(props.accessId));

/** 接入登记里本接入那一行 */
const row = computed(() => {
    const list = snapshot.value?.list;
    if (!Array.isArray(list)) {
        return null;
    }
    return list.find(item => item && item.id === props.accessId) ?? null;
});

/** 接入清单是否拿到：没拿到 = 不能断定「不存在」，页面只写读数失败 */
const accessKnown = computed(() => Array.isArray(snapshot.value?.list));

const exists = computed(() => accessKnown.value && row.value !== null);
const enabled = computed(() => row.value?.enabled === true);

/** 该接入的脱敏配置块：接口没给就是 null */
const block = computed(() => {
    const config = snapshot.value?.config;
    if (!config || typeof config !== 'object') {
        return null;
    }
    const value = config[props.accessId];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return null;
    }
    return value;
});

/** 上游说明：后端没声明就是 null（未登记对外视图的接入只有 enabled + kind） */
const upstream = computed(() => {
    const value = block.value?.upstream;
    if (!value || typeof value !== 'object') {
        return null;
    }
    return value;
});

/** 参数行：后端白名单数组；旧后端没这个字段时给空数组 */
const rows = computed(() => {
    const list = block.value?.params;
    if (!Array.isArray(list)) {
        return [];
    }
    return list.filter(item => item && typeof item === 'object');
});

/** 值的展示文案：按后端声明的 kind 分支，不猜键名 */
function rowText(item) {
    if (item.kind === 'secret') {
        if (item.configured === true) {
            return '已配置（值/路径不出后端）';
        }
        return '未配置';
    }
    if (item.kind === 'bool') {
        if (item.value === true) {
            return '是';
        }
        return '否';
    }
    if (item.kind === 'list') {
        const list = Array.isArray(item.value) ? item.value : [];
        if (list.length === 0) {
            return '（空）';
        }
        return list.join(' / ');
    }
    if (item.kind === 'map') {
        const entries = Object.entries(item.value ?? {});
        if (entries.length === 0) {
            return '（空）';
        }
        return entries.map(([key, on]) => `${channelTextOf(key)}：${on ? '开' : '关'}`).join(' · ');
    }
    if (item.value === null || item.value === undefined || item.value === '') {
        return '—';
    }
    return String(item.value);
}

/** 等宽字体只给地址 / 数字这类单行值，列表与开关不用 */
function isMono(item) {
    if (item.kind === 'text') {
        return true;
    }
    if (item.kind === 'number') {
        return true;
    }
    return false;
}

/** 渠道开关里的渠道 id → 全称：先看后端下发的渠道名表（关掉的渠道也在表里），再看标签表，最后回原 id */
function channelTextOf(channelId) {
    const fromTable = block.value?.channelLabels?.[channelId];
    if (typeof fromTable === 'string' && fromTable !== '') {
        return fromTable;
    }
    const text = providerLabel(`${props.accessId}::${channelId}`, { withAccess: false });
    if (!text || text === '—') {
        return channelId;
    }
    return text;
}

/** 能力位：后端补齐缺省值，这里只做展示 */
const CAPABILITY_LABELS = {
    singleAccount: '单号定向',
    catalog: '模型目录',
    balance: '余额',
    checkin: '签到',
    groups: '单号组',
    usage: '独立用量'
};

const capabilityRows = computed(() => {
    const caps = row.value?.capabilities;
    if (!caps || typeof caps !== 'object') {
        return [];
    }
    return Object.entries(CAPABILITY_LABELS).map(([key, text]) => ({
        key,
        label: text,
        on: caps[key] === true
    }));
});

/** 已声明的能力位数量（纯展示汇总，不改能力判定） */
const capOnCount = computed(() => capabilityRows.value.filter(cap => cap.on).length);

/** 接入类型的人话：裸 kind 就是接入 id，有位置就写显示名 */
const kindText = computed(() => {
    const kind = String(row.value?.kind ?? block.value?.kind ?? '').trim();
    if (kind === '') {
        return '—';
    }
    if (kind === props.accessId) {
        return label.value;
    }
    return kind;
});

/** 页首指标卡（纯展示汇总）：接入类型 / 参数项 / 能力位 */
const metrics = computed(() => [
    { key: 'kind', label: '接入类型', value: kindText.value, note: '适配器类型（配置里的 kind）', tone: 'is-text' },
    { key: 'params', label: '参数项', value: rows.value.length, note: '白名单里已配置、可展示的参数条数', tone: '' },
    { key: 'caps', label: '能力位', value: `${capOnCount.value} / ${capabilityRows.value.length}`, note: '这家接入声明支持的能力位', tone: 'info' }
]);

/** 错误转人话 */
function errorText(e) {
    if (e && typeof e.message === 'string' && e.message !== '') {
        return e.message;
    }
    return String(e);
}

/** 拉读数：失败保留上次数据并摆出错误原文 */
async function pull() {
    loading.value = true;
    error.value = '';
    try {
        snapshot.value = await fetchAccess();
        pulledAt.value = Date.now();
    } catch (e) {
        error.value = errorText(e);
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    // 渠道标签走共享层（同名渠道跨接入不串标签）：渠道开关那行要写渠道全称
    ensureChannelMeta().catch(() => {});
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
                {{ label }} 的接入参数（只读）：上游是谁、Router 连它用的地址 / 库路径 / 开关，已由后端脱敏。
            </p>
            <details class="ax-notes">
                <summary>口径说明</summary>
                <ul>
                    <li>改参数只能改配置文件（routing.access.{{ accessId }}）后重启 Router，页面不开放编辑。</li>
                    <li>密钥与密码文件只回「配没配」，明文不出后端、不进日志。</li>
                </ul>
            </details>
        </div>

        <div v-if="error" class="ax-alert danger" role="alert">
            <span class="ax-alert-title">读取接入参数失败</span>
            <span class="ax-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>

        <section class="ax-panel">
            <header class="ax-panel-head">
                <div class="ax-panel-ident">
                    <div class="ax-panel-text">
                        <div class="ax-panel-title">
                            接入参数
                            <AccessChip :access-id="accessId" />
                        </div>
                        <div class="ax-panel-sub">参数来自数据库 router_setting 表的 access 键（按白名单脱敏后下发）</div>
                    </div>
                </div>
                <div class="ax-panel-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ pulledAt ? fmtClock(pulledAt) : '—' }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                    <span class="chip" :class="enabled ? 'ok' : 'muted'">{{ enabled ? '启用中' : '已停用' }}</span>
                </div>
            </header>

            <!-- 上游：这家接入到底连的是谁，页面第一眼给出人话说明 -->
            <div v-if="exists && upstream" class="ax-upstream">
                <span class="ax-upstream-label">上游</span>
                <strong class="ax-upstream-name">{{ upstream.name }}</strong>
                <span class="ax-upstream-detail">{{ upstream.detail }}</span>
            </div>

            <!-- 参数概览：只做展示汇总，字段值仍逐项读 params -->
            <div v-if="exists && block" class="ax-metrics">
                <div v-for="metric in metrics" :key="metric.key" class="ax-metric">
                    <span class="ax-metric-label">{{ metric.label }}</span>
                    <strong class="ax-metric-value" :class="metric.tone" :title="metric.note">{{ metric.value }}</strong>
                    <span class="ax-metric-note" :title="metric.note">{{ metric.note }}</span>
                </div>
            </div>

            <div v-if="loading && !snapshot" class="ax-empty">
                <span class="ax-empty-title">正在读取接入参数…</span>
                <span class="ax-empty-text">第一次拉取 /api/router/access，稍等片刻。</span>
            </div>
            <div v-else-if="!exists" class="ax-empty">
                <span class="ax-empty-title">接入「{{ label }}」（标识 {{ accessId }}）没有登记</span>
                <span class="ax-empty-text">
                    配置 routing.access 里没有这一家，或适配器创建失败（启动日志里有原因）。
                    加一家的步骤见「接入登记」页底部的说明。
                </span>
            </div>
            <div v-else-if="!block" class="ax-empty">
                <span class="ax-empty-title">接口没有下发这家的参数</span>
                <span class="ax-empty-text">
                    接入已登记，但 /api/router/access 的 config 里没有这一块：未登记对外视图的接入
                    只回 enabled 与 kind。这种情况请直接看配置文件里的 routing.access.{{ accessId }}。
                </span>
            </div>
            <template v-else>
                <div v-if="!upstream" class="ax-alert notice" role="note">
                    <span class="ax-alert-title">这家接入还没登记上游说明</span>
                    <span class="ax-alert-text">
                        在 server/src/accessPublic.js 补 upstream 与参数白名单后重启 Router，
                        页面就会显示上游与可展示参数。
                    </span>
                </div>

                <div v-if="rows.length > 0" class="ax-detail-list">
                    <div v-for="item in rows" :key="item.key" class="ax-detail-row">
                        <span class="ax-detail-label" :title="`配置键：${item.key}`">{{ item.label }}</span>
                        <div class="ax-detail-value-box">
                            <span
                                class="ax-detail-value"
                                :class="{ mono: isMono(item), masked: item.kind === 'secret' && item.configured === true }"
                                :title="rowText(item)"
                            >{{ rowText(item) }}</span>
                            <span v-if="item.hint" class="ax-detail-hint">{{ item.hint }}</span>
                        </div>
                    </div>
                </div>
                <div v-else class="ax-empty">
                    <span class="ax-empty-title">这家接入没有可展示的参数</span>
                    <span class="ax-empty-text">上游说明已给出；连接参数请在配置文件 routing.access.{{ accessId }} 里核对。</span>
                </div>

                <div v-if="capabilityRows.length > 0" class="ax-caps-block">
                    <span class="ax-caps-label">能力位（这家接入支持哪些）</span>
                    <div class="ax-caps">
                        <span
                            v-for="cap in capabilityRows"
                            :key="cap.key"
                            class="ax-cap"
                            :class="{ on: cap.on }"
                        >{{ cap.label }}</span>
                    </div>
                </div>
            </template>

            <footer class="ax-foot">
                <span>密钥与密码文件只回「配没配」，明文不出后端、不进日志</span>
                <span>改参数：编辑 routing.access.{{ accessId }} 后重启 Router</span>
            </footer>
        </section>
    </div>
</template>

<style scoped>
/* ── 接入参数：本组件内的表面层（不改全局 ax- 基线）──────────── */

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

/* 指标卡：浅渐变底 + 顶部内高光，数值等宽 */
.ax-metric {
    border-color: #e6ebf5;
    background: linear-gradient(180deg, #fbfcff 0%, #f5f7fd 100%);
    box-shadow: inset 0 1px 0 #ffffff, 0 1px 2px rgba(16, 24, 40, 0.03);
}

.ax-metric-value.info {
    color: #0369a1;
}

/* 接入类型是名字不是数字：换成正文字体，别用等宽大字 */
.ax-metric-value.is-text {
    font-family: var(--font-ui);
    font-size: 15px;
}

/* 上游说明：一行三列，名称加粗、说明次要色 */
.ax-upstream {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
    padding: 10px 16px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fbfcff 0%, #f7f9fe 100%);
}

.ax-upstream-label {
    flex: 0 0 auto;
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
}

.ax-upstream-name {
    color: var(--text);
    font-size: 12.5px;
    font-weight: 600;
}

.ax-upstream-detail {
    min-width: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
}

/* 参数行：hover 淡蓝 */
.ax-detail-row {
    transition: background-color 0.15s ease;
}

.ax-detail-row:hover {
    background: #f8faff;
}

/* 参数值与说明：值一行、说明一行，都不截断（长路径换行而不是省略） */
.ax-detail-value-box {
    flex: 1;
    min-width: 0;
}

.ax-detail-value {
    display: block;
    overflow: visible;
    text-overflow: clip;
    white-space: normal;
    word-break: break-word;
}

.ax-detail-hint {
    display: block;
    margin-top: 2px;
    color: var(--faint);
    font-size: 11px;
    line-height: 1.5;
    white-space: normal;
}

/* 密钥行：已配置用点状掩码，不摆明文长度 */
.ax-detail-value.masked {
    color: var(--text-soft);
    letter-spacing: 0.02em;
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

.ax-alert.notice {
    border: 1px solid #fde68a;
    background: linear-gradient(180deg, #fffbeb 0%, #fef3c7 100%);
    color: #92400e;
}

@media (prefers-reduced-motion: reduce) {
    .ax-detail-row {
        transition: none;
    }
}
</style>
