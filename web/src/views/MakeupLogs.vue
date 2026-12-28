<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NInput } from 'naive-ui';
import Icon from '../components/Icon.vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import SimplePager from '../components/SimplePager.vue';
import { fetchMakeupStatus, fetchAccessOverview } from '../api.js';
import { fmtClock, fmtFullTime, fmtAmount } from '../format.js';
import { maskAccount, maskAccountName } from '../mask.js';
import { providerBaseKey } from '../../../shared/checkinScope.js';

/**
 * 每日签到日志页（只读）：今天 Router 签到的逐号明细。
 * 数据来自网关名单 + 本服务当天进度；每 10 秒自动刷新，本地搜索 + 分页。
 * 开关 / 参数 / 立即补签在「每日签到」页，这里只管看结果。
 *
 * 排序口径：按计划时刻倒序（最新在前），同一时刻按账号 id 兜底，
 * 保证 10 秒刷新后顺序稳定、行不乱跳。
 */
const REFRESH_MS = 10000;
/** 每页行数：12 行约 480px，加上工具栏与分区头正好一屏装下，分页条不会被顶出视口 */
const PAGE_SIZE = 15;

/** 接入 id：留空 = Agent2API 专属页；传了 = 某家接入复用同款版式，只读展示插件签到记录 */
const props = defineProps({
    accessId: { type: String, default: '' }
});
const isAccess = computed(() => Boolean(props.accessId));
const accessLabel = computed(() => (props.accessId === 'magpie' ? 'Magpie' : (props.accessId || '接入')));

/** 接入读数 → 与后端 makeup/status 同形（只保留 today.items） */
function buildAccessStatus(payload) {
    const rows = Array.isArray(payload?.checkin) ? payload.checkin : [];
    let todayKey = '';
    try {
        todayKey = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
    } catch {
        todayKey = new Date().toISOString().slice(0, 10);
    }
    const items = rows.map(row => {
        let state = 'skipped';
        if (row.outcome === 'done') {
            state = 'done';
        } else if (row.outcome === 'failed') {
            state = 'failed';
        }
        return {
            id: row.provider,
            name: row.providerName || row.provider,
            providerName: row.providerName || row.provider,
            provider: row.provider,
            at: Date.parse(row.at) || 0,
            status: state,
            round: 'plugin',
            attempts: 1,
            retryPolicy: '',
            message: row.msg || ''
        };
    });
    const done = items.filter(item => item.status === 'done').length;
    const failed = items.filter(item => item.status === 'failed').length;
    const skipped = items.filter(item => item.status === 'skipped').length;
    return {
        accessId: props.accessId,
        readOnly: true,
        lastError: '',
        today: {
            date: todayKey,
            trigger: 'plugin',
            counts: { total: items.length, done, failed, waiting: 0, pending: skipped },
            items
        }
    };
}

const status = ref(null);
const keyword = ref('');
const page = ref(1);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
let timer = null;

const today = computed(() => status.value?.today ?? null);
const counts = computed(() => today.value?.counts ?? { total: 0, done: 0, failed: 0, waiting: 0, pending: 0 });

/** 搜索 + 倒序后的逐号明细：匹配渠道 / 账号名 / 账号 id。 */
const filtered = computed(() => {
    const list = today.value?.items ?? [];
    const kw = keyword.value.trim().toLowerCase();
    const matched = kw
        ? list.filter((item) => `${item.provider} ${item.name ?? ''} ${item.id ?? ''}`.toLowerCase().includes(kw))
        : [...list];
    // 时刻倒序：新发生的在最上面；时刻相同用 id 反序兜底，刷新后不换位
    return matched.sort((a, b) => {
        const diff = Number(b.at ?? 0) - Number(a.at ?? 0);
        if (diff !== 0) {
            return diff;
        }
        return String(b.id ?? '').localeCompare(String(a.id ?? ''));
    });
});

/** 当前页的行。 */
const paged = computed(() => filtered.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));

/** 页码夹回有效范围：名单变短时停到最后一页。 */
function clampPage() {
    const maxPage = Math.max(1, Math.ceil(filtered.value.length / PAGE_SIZE));
    if (page.value > maxPage) {
        page.value = maxPage;
    }
}

/**
 * 明细行状态：短胶囊只写结论，细节（官方原话）放消息列，长文案不再挤爆胶囊。
 * 判成永久失败的号胶囊写「不再重试」；要求人工重试（manualOnly）的 Trae 号由晚场
 * 轮 19:00–22:00 限次补试（2026-12-04 加），胶囊写「待晚场」/「晚场中」—— 光看
 * 「不再重试」会让人以为今天彻底没戏，实际晚场还会翻案；其余渠道的 manualOnly
 * 才是真的当天停手。Trae 按**渠道族**判（后端晚场名单按族匹配，trae-cn 同属一族），
 * 只看裸 id 'trae' 会把 trae-cn 的号误标成「不再重试」。
 */
function isTraeFamily(provider) {
    return providerBaseKey(provider) === 'trae';
}

function rowMeta(item) {
    if (item.status === 'done') {
        return { cls: 'ok', label: '已签' };
    }
    if (item.status === 'skipped') {
        return { cls: 'muted', label: '不参与' };
    }
    if (item.status === 'failed') {
        if (item.retryPolicy === 'ineligible') {
            // 「今天领不到」：上游说这个号今天没有可领的 —— 不是出错，是今天没份。
            // 明天重新分级，所以文案跟 permanent 的「不再重试」区分开。
            return { cls: 'warn', label: '今天领不到' };
        }
        if (item.retryPolicy === 'manualOnly') {
            if (isTraeFamily(item.provider)) {
                return { cls: 'warn', label: '待晚场' };
            }
            return { cls: 'danger', label: '不再重试' };
        }
        if (item.retryPolicy === 'permanent') {
            return { cls: 'danger', label: '不再重试' };
        }
        return { cls: 'danger', label: '失败' };
    }
    if (item.status === 'running') {
        return { cls: 'info', label: '正在签' };
    }
    // 晚场排下的 waiting 号（Trae 限次补试中）：琥珀「晚场中」，与普通等待区分
    if (item.status === 'waiting' && item.round === 'evening') {
        return { cls: 'warn', label: '晚场中' };
    }
    return { cls: 'muted', label: '等待' };
}

/** 轮次 → 人话。后端只发 boot / makeup / evening / manual，不再有 schedule。 */
function triggerText(trigger) {
    if (trigger === 'boot') {
        return '主轮';
    }
    if (trigger === 'makeup') {
        return '复检';
    }
    if (trigger === 'evening') {
        return '晚场';
    }
    if (trigger === 'manual') {
        return '手动';
    }
    if (trigger === 'plugin') {
        return '插件';
    }
    return trigger || '—';
}

/** 轮次配色：主轮蓝、复检琥珀、晚场紫、手动灰，扫一眼分得清谁排的。 */
function triggerCls(trigger) {
    if (trigger === 'boot') {
        return 'info';
    }
    if (trigger === 'makeup') {
        return 'warn';
    }
    if (trigger === 'evening') {
        return 'evening';
    }
    return 'muted';
}

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        if (isAccess.value) {
            status.value = buildAccessStatus(await fetchAccessOverview(props.accessId));
        } else {
            status.value = await fetchMakeupStatus();
        }
        updatedAt.value = Date.now();
        clampPage();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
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

// 搜索一变，回到第一页
watch(keyword, () => {
    page.value = 1;
});
</script>

<template>
    <div class="account-page fit-page ml-page">
        <section class="acct-panel">
            <div class="acct-toolbar ml-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="渠道 / 账号…"
                        class="acct-search"
                    />
                </div>
                <span class="ml-toolbar-note">
                    {{ isAccess ? `${accessLabel} 插件签到逐渠道记录（只读）· 最新在前` : '今天 Router 签到的逐号明细 · 最新在前 · 开关与参数去「每日签到」页改' }}
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 10 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="ml-error">{{ error }}</div>

            <section class="ml-section">
                <div class="ml-head">
                    <div class="ml-head-left">
                        <span class="ml-title">{{ isAccess ? `${accessLabel} 插件签到记录` : '今天的签到明细' }}</span>
                        <span class="ml-sub">
                            <template v-if="today && today.date">
                                {{ today.date }}
                                <template v-if="today.trigger"> · 触发：{{ triggerText(today.trigger) }}</template>
                                <template v-if="today.startedAt"> · 开始 {{ fmtFullTime(today.startedAt) }}</template>
                                <template v-if="today.finishedAt"> · 完成 {{ fmtFullTime(today.finishedAt) }}</template>
                                <template v-if="today.stopped"> · 中途停用</template>
                            </template>
                            <template v-else>今天还没跑过</template>
                        </span>
                    </div>
                    <div class="ml-counts">
                        <span class="chip status info"><i class="chip-dot"></i>共 {{ counts.total }}</span>
                        <span class="chip status ok"><i class="chip-dot"></i>已签 {{ counts.done }}</span>
                        <span class="chip status warn"><i class="chip-dot"></i>{{ isAccess ? '不参与' : '待补' }} {{ counts.pending }}</span>
                        <span class="chip status danger"><i class="chip-dot"></i>失败 {{ counts.failed }}</span>
                    </div>
                </div>

                <!-- 进度条：绿已签 / 红失败 / 黄待补，宽度按占比 -->
                <div
                    v-if="counts.total > 0"
                    class="ml-progress"
                    :title="`已签 ${counts.done} · 失败 ${counts.failed} · 待补 ${counts.pending}（共 ${counts.total}）`"
                >
                    <span class="ml-seg ok" :style="{ flexGrow: counts.done }"></span>
                    <span class="ml-seg danger" :style="{ flexGrow: counts.failed }"></span>
                    <span class="ml-seg wait" :style="{ flexGrow: counts.pending }"></span>
                </div>

                <div v-if="status?.lastError" class="ml-error">上轮出错：{{ status.lastError }}</div>

                <!-- 首轮加载：骨架行 -->
                <div v-if="!updatedAt && loading" class="ml-skeleton" aria-hidden="true">
                    <div v-for="row in 7" :key="row" class="ml-skeleton-row">
                        <span class="sk sk-provider"></span>
                        <span class="sk sk-account"></span>
                        <span class="sk sk-round"></span>
                        <span class="sk sk-time"></span>
                        <span class="sk sk-state"></span>
                        <span class="sk sk-note"></span>
                    </div>
                </div>

                <!-- 空态：图标 + 说明 -->
                <div v-else-if="paged.length === 0" class="ml-empty">
                    <span class="ml-empty-icon"><Icon name="calendar" /></span>
                    <p>{{ today?.items?.length > 0 ? '没有匹配的账号' : '今天没有待补名单' }}</p>
                    <span>{{ today?.items?.length > 0 ? '换个关键词再找找' : '都签上了，或还没到开始时刻' }}</span>
                </div>

                <div v-else class="fit-scroll ml-scroll">
                    <table class="ml-table">
                        <colgroup>
                            <col class="c-provider" />
                            <col class="c-account" />
                            <col class="c-round" />
                            <col class="c-time" />
                            <col class="c-status" />
                            <col class="c-note" />
                            <col class="c-credit" />
                            <col class="c-streak" />
                            <col class="c-attempts" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>渠道</th>
                                <th>账号</th>
                                <th>轮次</th>
                                <th>计划时刻</th>
                                <th>状态</th>
                                <th>说明</th>
                                <th class="ta-right" title="本次签到领到的积分（网关返回的结构化字段；插件没给就是 —）">本次所得</th>
                                <th class="ta-center" title="连签天数（网关返回；读不到就是 —）">连签</th>
                                <th class="ta-right">已试</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="item in paged" :key="item.id" :class="{ 'row-waiting': item.status === 'waiting' }">
                                <td>
                                    <span class="ml-provider">
                                        <ProviderLogo :provider="item.provider" :label="item.provider" :size="18" />
                                        <span class="ml-ellipsis">{{ item.provider }}</span>
                                    </span>
                                </td>
                                <td>
                                    <span class="ml-ellipsis" :title="item.name || item.id">
                                        {{ isAccess ? (item.providerName || item.provider || '—') : (item.name ? maskAccountName(item.name) : maskAccount(item.id)) }}
                                    </span>
                                </td>
                                <td>
                                    <span class="ml-round" :class="triggerCls(item.round)">{{ triggerText(item.round) }}</span>
                                </td>
                                <td class="ml-time" :title="fmtFullTime(item.at)">{{ fmtClock(item.at) }}</td>
                                <td class="ml-state-cell">
                                    <span class="ml-state" :class="rowMeta(item).cls">
                                        <i class="chip-dot"></i>{{ rowMeta(item).label }}
                                    </span>
                                </td>
                                <td class="ml-note">
                                    <span v-if="item.message" class="ml-ellipsis" :title="item.message">{{ item.message }}</span>
                                    <span v-else class="ml-message-none">—</span>
                                </td>
                                <td class="ml-credit">
                                    <span v-if="item.credit !== null && item.credit !== undefined">{{ fmtAmount(item.credit) }}</span>
                                    <span v-else class="ml-message-none">—</span>
                                </td>
                                <td class="ml-streak">
                                    <span v-if="item.streak !== null && item.streak !== undefined">{{ item.streak }} 天</span>
                                    <span v-else class="ml-message-none">—</span>
                                </td>
                                <td class="ml-attempts" :class="{ hot: item.attempts > 0 }">{{ item.attempts }} 次</td>
                            </tr>
                        </tbody>
                    </table>
                </div>

                <div class="fit-pager">
                    <SimplePager v-model:page="page" :page-size="PAGE_SIZE" :total="filtered.length" unit="个账号" />
                </div>
            </section>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 10 秒自动刷新 · 按计划时刻倒序</span>
                <span class="footer-note">开关 / 参数 / 立即补签去「每日签到」页</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 工具条 ───────────────────────────────────────────── */
.ml-toolbar {
    padding: 8px 14px;
    background: var(--vr-surface-head);
}

.ml-toolbar-note {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--muted);
    font-size: 11.5px;
}

.ml-error {
    flex: none;
    margin: 8px 14px 0;
    padding: 2px 0 2px 10px;
    border-left: 2px solid var(--danger);
    color: var(--danger);
    font-size: 12px;
}

/* ── 分区：页面白卡内不再套第二层边框 ─────────────────── */
.ml-section {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    margin: 0;
}

.ml-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px 8px;
    flex-shrink: 0;
}

.ml-head-left {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
}

.ml-title {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 13px;
    font-weight: 650;
    color: var(--text);
}

/* 标题前一颗品牌色点：与轮次色线同一套视觉线索 */
.ml-title::before {
    content: '';
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #4f46e5;
    box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.13);
}

.ml-sub {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}

.ml-counts {
    flex: none;
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
}

/* 汇总胶囊：比普通徽章高一号，计数一眼扫得到 */
.ml-counts .chip.status {
    height: 22px;
    padding: 0 9px;
    font-size: 11px;
    font-weight: 600;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.7);
}

/* ── 进度条：三段渐变，圆头 ───────────────────────────── */
.ml-progress {
    display: flex;
    gap: 2px;
    height: 6px;
    margin: 0 16px 8px;
    border-radius: 999px;
    overflow: hidden;
    background: linear-gradient(180deg, #eef1f8 0%, #e6eaf3 100%);
    box-shadow: inset 0 1px 2px rgba(16, 24, 40, 0.06);
    flex-shrink: 0;
}

.ml-seg {
    flex: 0 1 0;
    min-width: 0;
    border-radius: 999px;
}

.ml-seg.ok {
    background: linear-gradient(90deg, #34d399 0%, #10b981 100%);
}

.ml-seg.danger {
    background: linear-gradient(90deg, #f87171 0%, #dc2626 100%);
}

.ml-seg.wait {
    background: linear-gradient(90deg, #fcd34d 0%, #f5b544 100%);
}

/* ── 表格 ─────────────────────────────────────────────── */
.ml-scroll {
    flex: 1;
    min-height: 0;
    margin: 0 16px 10px;
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    overflow: auto;
    background: #ffffff;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9), 0 1px 2px rgba(16, 24, 40, 0.03);
}

.ml-table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
}

/* 列宽按百分比：宽屏不再把「说明」拉成一条长空白带 */
.ml-table col.c-provider {
    width: 13%;
}

.ml-table col.c-account {
    width: 17%;
}

.ml-table col.c-round {
    width: 6%;
}

.ml-table col.c-time {
    width: 8%;
}

.ml-table col.c-status {
    width: 8%;
}

.ml-table col.c-note {
    width: 28%;
}

/* 本次所得（网关结构化字段）：窄列，读不到写 — */
.ml-table col.c-credit {
    width: 8%;
}

/* 连签天数：更窄 */
.ml-table col.c-streak {
    width: 6%;
}

.ml-table col.c-attempts {
    width: 8%;
}

/* 本次所得 / 连签：右对齐或居中的数字格 */
.ml-table td.ml-credit {
    text-align: right;
    font-variant-numeric: tabular-nums;
    font-weight: 600;
}

.ml-table td.ml-streak {
    text-align: center;
    font-variant-numeric: tabular-nums;
}

.ml-table th {
    height: 34px;
    padding: 0 12px;
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--muted);
    background-image: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    border-top: 0;
    border-bottom: 1px solid var(--line);
    white-space: nowrap;
    text-align: left;
    position: sticky;
    top: 0;
    z-index: 2;
}

.ml-table th.ta-right {
    text-align: right;
}

.ml-table td {
    height: 40px;
    padding: 6px 12px;
    font-size: 12.5px;
    color: var(--text-soft);
    border-bottom: 1px solid var(--line);
    vertical-align: middle;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.ml-table tbody tr:hover td {
    background: #f3f7ff;
}

.ml-table tbody tr:last-child td {
    border-bottom: 0;
}

.ml-provider {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
}

.ml-ellipsis {
    display: inline-block;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    vertical-align: middle;
}

.ml-time {
    color: var(--muted);
    font-family: var(--font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
}

.ml-state-cell {
    white-space: nowrap;
}

/* 状态胶囊：软底渐变 + 细描边 + 顶部内高光；文案与颜色同时表意 */
.ml-state {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 20px;
    padding: 0 8px;
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.7);
}

.ml-state.ok {
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    border-color: #c6ead8;
    color: #047857;
}

.ml-state.warn {
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    border-color: #f5ddb0;
    color: #b45309;
}

.ml-state.danger {
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    border-color: #f6c9c9;
    color: #b91c1c;
}

.ml-state.info {
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    border-color: #c4e5f8;
    color: #0369a1;
}

.ml-state.muted {
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    border-color: #e2e7f1;
    color: var(--muted);
}

.ml-note {
    overflow: hidden;
    color: var(--muted);
    font-size: 12px;
}

.ml-message-none {
    color: var(--faint);
}

.ml-attempts {
    color: var(--muted);
    font-family: var(--font-mono);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    text-align: right;
}

.ml-attempts.hot {
    color: var(--warn);
}

/* 还没轮到的号整行淡化 */
.row-waiting td {
    color: var(--faint);
}

.row-waiting .ml-state {
    opacity: 0.85;
}

/* 轮次胶囊：主轮蓝、复检琥珀、晚场紫、手动灰 */
.ml-round {
    display: inline-flex;
    align-items: center;
    height: 19px;
    padding: 0 7px;
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.7);
}

.ml-round.info {
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    border-color: #c4e5f8;
    color: #0369a1;
}

.ml-round.warn {
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    border-color: #f5ddb0;
    color: #b45309;
}

.ml-round.muted {
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    border-color: #e2e7f1;
    color: var(--muted);
}

.ml-round.evening {
    background: linear-gradient(180deg, #f7f3ff 0%, #f1e9ff 100%);
    border-color: #e3d4f8;
    color: #6d28d9;
}

/* ── 空态 / 骨架 ─────────────────────────────────────── */
.ml-page .acct-panel .ml-empty {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 24px;
    margin: 0;
    text-align: center;
    color: var(--muted);
    background-image: radial-gradient(420px 180px at 50% 8%, rgba(79, 70, 229, 0.06) 0%, rgba(79, 70, 229, 0) 72%);
    background-repeat: no-repeat;
}

/* 空态图标：品牌软底 + 一圈光晕 */
.ml-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 40px;
    height: 40px;
    border: 1px solid rgba(79, 70, 229, 0.14);
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.05),
        0 10px 22px -14px rgba(79, 70, 229, 0.55);
}

.ml-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.ml-empty p {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-soft);
}

.ml-empty span {
    font-size: 12px;
}

.ml-skeleton {
    flex: 1;
    min-height: 0;
    padding: 0 16px 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.ml-skeleton-row {
    display: flex;
    align-items: center;
    gap: 16px;
    height: 40px;
    padding: 0 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
    background: linear-gradient(180deg, #ffffff 0%, #fafcff 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.sk {
    display: block;
    height: 10px;
    border-radius: 999px;
    background-color: #edf0f7;
    background-image: linear-gradient(100deg, rgba(255, 255, 255, 0) 20%, rgba(99, 102, 241, 0.13) 48%, rgba(255, 255, 255, 0) 76%);
    background-repeat: no-repeat;
    background-size: 220% 100%;
    animation: ml-sk-sheen 1.5s var(--vr-ease) infinite;
}

.sk-provider {
    width: 90px;
}

.sk-account {
    width: 130px;
}

.sk-round {
    width: 44px;
}

.sk-time {
    width: 60px;
}

.sk-state {
    width: 64px;
}

.sk-note {
    flex: 1;
}

@keyframes ml-sk-sheen {
    0% {
        background-position: 130% 0;
    }

    100% {
        background-position: -30% 0;
    }
}

/* 分页条贴紧表格 */
:deep(.simple-pager) {
    padding: 4px 16px 8px;
}

/* 减少动态效果：骨架只留静态底 */
@media (prefers-reduced-motion: reduce) {
    .sk {
        animation: none;
        background-image: none;
    }
}
</style>
