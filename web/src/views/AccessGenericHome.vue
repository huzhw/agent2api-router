<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccess, saveAccess } from '../api.js';
import { fmtClock, fmtDateTime, fmtInt } from '../format.js';
import { accessLabelOf } from '../composables/useChannelMeta.js';
import AccessChip from '../components/AccessChip.vue';

/**
 * 通用接入总览（给没有专属页面的接入用）。
 *
 * 这一页管什么：一家接入的健康 / 规模 / 最近同步 / 同步问题 + 启用开关。
 * 与 Agent2API / zcode2api 的专属总览（A2aHome / Z2aHome）分开：那两家的读数是它们自己
 * 定制的字段（网关探活、号池、按模型额度），这里是**接入层合并视图**里该接入那一行的通用读数。
 *
 * 数据从哪来：GET /api/router/access 的 `list` 里 id 匹配的那一行 + `revision`；
 * 开关写 PUT /api/router/access（只提交本接入的 enabled）。
 *
 * 三种异常各有明确文案，不白屏：
 * - 接口失败 → 顶部错误条 + 重试按钮（保留上次成功读数）；
 * - 接入不存在（list 里没有这个 id）→ 空态说明怎么加；
 * - 接入已停用 → 规模读数照常显示，健康位写「已停用」，开关可一键打开。
 */
const props = defineProps({
    accessId: { type: String, required: true }
});

const REFRESH_MS = 20000;

const snapshot = ref(null);
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const notice = ref('');
const pulledAt = ref(0);
let timer = null;

/** 本接入那一行；没登记就是 null（页面按「接入不存在」处理） */
const row = computed(() => {
    const list = snapshot.value?.list;
    if (!Array.isArray(list)) {
        return null;
    }
    return list.find(item => item && item.id === props.accessId) ?? null;
});

/** 接入清单是否拿到：没拿到 = 不能断定「不存在」，页面只写读数失败 */
const accessKnown = computed(() => Array.isArray(snapshot.value?.list));

/** 配置版本：改开关时带回做乐观锁 */
const revision = computed(() => snapshot.value?.revision ?? null);

/** 展示名：接口下发优先，回落接入 id */
const label = computed(() => accessLabelOf(props.accessId));

/** 接入类型的人话：裸 kind 就是接入 id，有位置就写显示名 */
const kindText = computed(() => {
    const kind = String(row.value?.kind ?? '').trim();
    if (kind === '') {
        return '—';
    }
    if (kind === props.accessId) {
        return label.value;
    }
    return kind;
});

/** 开关是否开着：只有明确 true 才算 */
const enabled = computed(() => row.value?.enabled === true);

/** 错误转人话：api.js 已把后端原文放进 Error.message */
function errorText(e) {
    if (e && typeof e.message === 'string' && e.message !== '') {
        return e.message;
    }
    return String(e);
}

/** 计数读数：null / undefined / 空串 = 没读到 → 「—」 */
function numText(value) {
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    return fmtInt(value);
}

/** 时间戳归一：非法 / 缺值一律 0（0 = 没有这个时刻） */
function toNumber(value) {
    const num = Number(value);
    if (Number.isFinite(num)) {
        return num;
    }
    return 0;
}

/** 健康位读数的一句话：详情 + 读数时刻（都没有就给兜底说明） */
function healthTitleOf(detail, checkedAt, fallback) {
    const parts = [];
    if (detail) {
        parts.push(detail);
    }
    if (checkedAt) {
        parts.push(`读数时刻 ${fmtDateTime(checkedAt)}`);
    }
    if (parts.length === 0) {
        return fallback;
    }
    return parts.join(' · ');
}

/**
 * 健康读数：只认布尔 ok，读不到写「—」（不拿未知冒充在线）。
 * 停用的接入不探活，写「已停用」且保持中性色。
 */
const health = computed(() => {
    const data = row.value;
    if (!data) {
        return { text: '—', cls: 'muted', title: '接入未登记，没有健康读数' };
    }
    if (data.enabled !== true) {
        return { text: '已停用', cls: 'muted', title: '接入已停用，Router 不再从它选路' };
    }
    const ok = data.health?.ok;
    if (typeof ok !== 'boolean') {
        return { text: '—', cls: 'muted', title: '这家接入没有上报可判读的健康位' };
    }
    const detail = typeof data.health?.detail === 'string' ? data.health.detail : '';
    const checkedAt = toNumber(data.health?.checkedAt);
    if (ok) {
        return { text: '在线', cls: 'ok', title: healthTitleOf(detail, checkedAt, '健康读数为在线') };
    }
    return { text: '离线', cls: 'danger', title: healthTitleOf(detail, checkedAt, '健康读数为离线') };
});

/** 规模指标格：字段缺哪个，那一格就写「—」 */
const metrics = computed(() => {
    const data = row.value;
    if (!data) {
        return [];
    }
    const scale = data.scale ?? {};
    const syncedAt = toNumber(data.syncedAt);
    return [
        { label: '渠道', value: numText(scale.channels), note: '接入快照里的渠道数' },
        { label: '账号', value: numText(scale.accounts), note: '在册账号总数' },
        { label: '可路由账号', value: numText(scale.activeAccounts), note: '适配器判定可参与选路的号' },
        { label: '模型', value: numText(scale.models), note: '渠道 × 模型条目数' },
        { label: '池组', value: numText(scale.pools), note: '这家接入声明的池' },
        { label: '最近同步', value: syncedAt ? fmtClock(syncedAt) : '—', note: syncedAt ? fmtDateTime(syncedAt) : '还没成功同步过' }
    ];
});

/** 同步问题清单：契约层的单条脏数据（渠道重复 / 账号指向不存在渠道等） */
const issues = computed(() => {
    const list = row.value?.issues;
    if (!Array.isArray(list)) {
        return [];
    }
    return list.filter(item => typeof item === 'string' && item !== '');
});

/** 整轮同步错误（不等于接口失败：接口通了，但这家接入这轮同步失败） */
const syncError = computed(() => (typeof row.value?.error === 'string' ? row.value.error : ''));

/** 能力位：接口下发的 capabilities（缺省值由后端补齐，这里只做展示） */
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

/** 拉读数：失败保留上次成功数据，同时把错误原文摆出来 */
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

/**
 * 切换开关：只提交本接入的 enabled。
 * 失败时先记下后端原文，再重拉回到真实状态（重拉会清空 error，所以错误文案在 pull 之后写回）。
 */
async function toggle() {
    const data = row.value;
    if (!data || saving.value) {
        return;
    }
    const next = data.enabled !== true;
    saving.value = true;
    error.value = '';
    notice.value = '';
    try {
        await saveAccess({ [props.accessId]: { enabled: next } }, revision.value);
        notice.value = `${label.value} 已${next ? '启用' : '停用'}`;
        await pull();
    } catch (e) {
        const text = errorText(e);
        await pull();
        error.value = text;
    } finally {
        saving.value = false;
    }
}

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
                {{ label }} 这家接入没有专属页面，这里是通用读数：健康 · 规模 · 最近同步 · 同步问题。
            </p>
            <details class="ax-notes">
                <summary>口径说明</summary>
                <ul>
                    <li>数据来自接入层合并视图（/api/router/access 的接入清单），与专属页面读的是同一份快照。</li>
                    <li>规模读数取接入层快照；读不到显示「—」，不拿 0 冒充。</li>
                </ul>
            </details>
        </div>

        <div v-if="error" class="ax-alert danger" role="alert">
            <span class="ax-alert-title">读取接入读数失败</span>
            <span class="ax-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>
        <div v-if="notice" class="ax-alert ok">{{ notice }}</div>

        <section class="ax-panel">
            <header class="ax-panel-head">
                <div class="ax-panel-ident">
                    <div class="ax-panel-text">
                        <div class="ax-panel-title">
                            接入总览
                            <AccessChip :access-id="accessId" />
                        </div>
                        <div class="ax-panel-sub">
                            接入类型：{{ kindText }} · 开关写配置项 routing.access.{{ accessId }}.enabled
                        </div>
                    </div>
                </div>
                <div class="ax-panel-actions">
                    <span class="refresh-note">每 20 秒自动刷新 · 更新于 {{ pulledAt ? fmtClock(pulledAt) : '—' }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                    <button
                        class="ax-switch"
                        :class="{ on: enabled }"
                        type="button"
                        role="switch"
                        :aria-checked="enabled ? 'true' : 'false'"
                        :disabled="saving || !row"
                        title="切换接入开关；停用只影响 Router 选路，正在处理的请求不受影响"
                        @click="toggle"
                    >
                        <span class="ax-switch-track"><span class="ax-switch-knob"></span></span>
                        <span class="ax-switch-label">
                            <template v-if="!row">未登记</template>
                            <template v-else-if="enabled">已启用</template>
                            <template v-else>已停用</template>
                        </span>
                    </button>
                </div>
            </header>

            <div v-if="loading && !snapshot" class="ax-empty">
                <span class="ax-empty-title">正在读取接入读数…</span>
                <span class="ax-empty-text">第一次拉取 /api/router/access，稍等片刻。</span>
            </div>
            <div v-else-if="!accessKnown" class="ax-empty">
                <span class="ax-empty-title">接入清单没读到</span>
                <span class="ax-empty-text">
                    接口返回里没有接入清单（后端旧版本，或刚才那次刷新失败）。点右上角「刷新」重试；
                    一直读不到先去「定时任务」页看接入同步那一行的报错。
                </span>
            </div>
            <div v-else-if="!row" class="ax-empty">
                <span class="ax-empty-title">接入「{{ label }}」（标识 {{ accessId }}）没有登记</span>
                <span class="ax-empty-text">
                    接口返回的接入清单里没有这个 id：可能是配置 routing.access 里没写这一家，或适配器创建失败（启动日志里有原因）。
                    加一家的步骤见「接入登记」页底部的说明。
                </span>
            </div>
            <template v-else>
                <div class="ax-metrics">
                    <div class="ax-metric">
                        <span class="ax-metric-label">健康</span>
                        <strong class="ax-metric-value is-status" :class="health.cls" :title="health.title">
                            <i class="ax-dot"></i>{{ health.text }}
                        </strong>
                        <span class="ax-metric-note" :title="health.title">{{ health.text === '已停用' ? '停用时不探活' : '适配器健康位' }}</span>
                    </div>
                    <div v-for="metric in metrics" :key="metric.label" class="ax-metric">
                        <span class="ax-metric-label">{{ metric.label }}</span>
                        <strong class="ax-metric-value" :title="metric.note">{{ metric.value }}</strong>
                        <span class="ax-metric-note" :title="metric.note">{{ metric.note }}</span>
                    </div>
                </div>

                <div v-if="capabilityRows.length > 0" class="ax-caps">
                    <span class="ax-caps-label">能力位</span>
                    <span
                        v-for="cap in capabilityRows"
                        :key="cap.key"
                        class="ax-cap"
                        :class="{ on: cap.on }"
                    >{{ cap.label }}</span>
                </div>

                <div v-if="syncError" class="ax-notice danger">这家接入这一轮同步失败：{{ syncError }}</div>
                <div v-if="issues.length > 0" class="ax-notice warn">
                    <span class="ax-notice-title">{{ issues.length }} 条同步问题（脏数据已跳过，不影响其他条目）</span>
                    <ul class="ax-issue-list">
                        <li v-for="(issue, index) in issues" :key="index">{{ issue }}</li>
                    </ul>
                </div>
            </template>

            <footer class="ax-foot">
                <span>规模读数取接入层快照；读不到显示「—」，不拿 0 冒充</span>
                <span>开关保存后立即生效，正在处理的请求不受影响</span>
            </footer>
        </section>
    </div>
</template>

<style scoped>
/* ── 通用接入总览：本组件内的表面层（不改全局 ax- 基线）──────────
   卡片 / 工具栏 / 页脚已由 visual-refresh.css 统一；这里补卡头、
   徽标、指标格、能力胶囊与空态的层次。 */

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

/* 指标格：浅渐变底 + 顶部内高光 */
.ax-metric {
    border-color: #e6ebf5;
    background: linear-gradient(180deg, #fbfcff 0%, #f5f7fd 100%);
    box-shadow: inset 0 1px 0 #ffffff, 0 1px 2px rgba(16, 24, 40, 0.03);
}

/* 能力位胶囊：软底细边，亮态绿色，暗态中性 */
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

/* 提示条：软底渐变 */
.ax-alert.danger {
    background: linear-gradient(180deg, #fff7f7 0%, #fef2f2 100%);
}

.ax-alert.ok {
    background: linear-gradient(180deg, #f4fdf9 0%, #ecfdf5 100%);
}
</style>
