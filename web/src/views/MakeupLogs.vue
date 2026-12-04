<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import SimplePager from '../components/SimplePager.vue';
import { fetchMakeupStatus } from '../api.js';
import { fmtClock, fmtFullTime } from '../format.js';
import { maskAccount, maskAccountName } from '../mask.js';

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
 * 才是真的当天停手。
 */
function rowMeta(item) {
    if (item.status === 'done') {
        return { cls: 'ok', label: '已签' };
    }
    if (item.status === 'failed') {
        if (item.retryPolicy === 'manualOnly') {
            if (item.provider === 'trae') {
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
        status.value = await fetchMakeupStatus();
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
    <div class="account-page fit-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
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
                <span class="muted-text acct-toolbar-note">
                    今天 Router 签到的逐号明细 · 最新在前 · 开关与参数去「每日签到」页改
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 10 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">{{ error }}</div>

            <section class="channel-section">
                <div class="channel-section-head">
                    <div class="channel-head-left">
                        <div class="plan-pool-badge">今</div>
                        <div>
                            <div class="channel-name">今天的签到明细</div>
                            <div class="channel-id">
                                <template v-if="today && today.date">
                                    {{ today.date }}
                                    <template v-if="today.trigger"> · 触发：{{ triggerText(today.trigger) }}</template>
                                    <template v-if="today.startedAt"> · 开始 {{ fmtFullTime(today.startedAt) }}</template>
                                    <template v-if="today.finishedAt"> · 完成 {{ fmtFullTime(today.finishedAt) }}</template>
                                    <template v-if="today.stopped"> · 中途停用</template>
                                </template>
                                <template v-else>今天还没跑过</template>
                            </div>
                        </div>
                    </div>
                    <div class="channel-counts">
                        <span class="chip status info"><i class="chip-dot"></i>共 {{ counts.total }}</span>
                        <span class="chip status ok"><i class="chip-dot"></i>已签 {{ counts.done }}</span>
                        <span class="chip status warn"><i class="chip-dot"></i>待补 {{ counts.pending }}</span>
                        <span class="chip status danger"><i class="chip-dot"></i>失败 {{ counts.failed }}</span>
                    </div>
                </div>

                <!-- 进度条：绿已签 / 红失败 / 黄待补，宽度按占比，一眼看今天推到哪儿了 -->
                <div
                    v-if="counts.total > 0"
                    class="ml-progress"
                    :title="`已签 ${counts.done} · 失败 ${counts.failed} · 待补 ${counts.pending}（共 ${counts.total}）`"
                >
                    <span class="ml-seg ok" :style="{ flexGrow: counts.done }"></span>
                    <span class="ml-seg danger" :style="{ flexGrow: counts.failed }"></span>
                    <span class="ml-seg wait" :style="{ flexGrow: counts.pending }"></span>
                </div>

                <div v-if="status?.lastError" class="plan-notice danger">上轮出错：{{ status.lastError }}</div>
                <div v-if="paged.length > 0" class="fit-scroll">
                    <table class="plan-table ml-table">
                        <colgroup>
                            <col class="c-provider" />
                            <col class="c-account" />
                            <col class="c-round" />
                            <col class="c-time" />
                            <col class="c-status" />
                            <col class="c-note" />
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
                                <th>已试</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="item in paged" :key="item.id" :class="{ 'row-waiting': item.status === 'waiting' }">
                                <td>
                                    <span class="makeup-provider">
                                        <ProviderLogo :provider="item.provider" :label="item.provider" :size="18" />
                                        <span class="ml-ellipsis">{{ item.provider }}</span>
                                    </span>
                                </td>
                                <td>
                                    <span class="ml-ellipsis" :title="item.name || item.id">
                                        {{ item.name ? maskAccountName(item.name) : maskAccount(item.id) }}
                                    </span>
                                </td>
                                <td>
                                    <span class="chip ml-round" :class="triggerCls(item.round)">{{ triggerText(item.round) }}</span>
                                </td>
                                <td class="ml-time" :title="fmtFullTime(item.at)">{{ fmtClock(item.at) }}</td>
                                <td class="ml-state-cell">
                                    <span class="chip status ml-state" :class="rowMeta(item).cls">
                                        <i class="chip-dot"></i>{{ rowMeta(item).label }}
                                    </span>
                                </td>
                                <td class="ml-note">
                                    <span v-if="item.message" class="ml-ellipsis" :title="item.message">{{ item.message }}</span>
                                    <span v-else class="ml-message-none">—</span>
                                </td>
                                <td class="ml-attempts" :class="{ hot: item.attempts > 0 }">{{ item.attempts }} 次</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                <div v-else class="muted-text makeup-empty fit-empty">
                    {{ today?.items?.length > 0 ? '没有匹配的账号' : '今天没有待补名单（都签上了，或还没到开始时刻）' }}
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
.makeup-provider {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
}

.makeup-empty {
    padding: 14px 16px;
}

/* 列宽固定：长文案只在自己的列里截断，不挤渠道 / 账号列 */
.ml-table col.c-provider {
    width: 150px;
}

.ml-table col.c-account {
    width: 190px;
}

.ml-table col.c-round {
    width: 72px;
}

.ml-table col.c-time {
    width: 96px;
}

.ml-table col.c-status {
    width: 84px;
}

.ml-table col.c-note {
    width: auto;
}

.ml-table col.c-attempts {
    width: 64px;
}

/* 单行截断：超宽省略号，全文看悬停提示 */
.ml-ellipsis {
    display: inline-block;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    vertical-align: middle;
}

.ml-time {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}

.ml-state-cell {
    white-space: nowrap;
}

.ml-note {
    overflow: hidden;
    color: var(--muted);
    font-size: 11.5px;
}

.ml-message-none {
    color: #cbd5e1;
}

.ml-attempts {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}

.ml-attempts.hot {
    color: var(--warn);
}

/* 还没轮到的号整行淡化，签上 / 失败的结果更突出 */
.row-waiting td {
    color: #94a3b8;
}

.row-waiting .ml-state {
    opacity: 0.8;
}

/* 轮次胶囊：比状态胶囊更小，不抢视线 */
.ml-round {
    font-size: 10.5px;
    padding: 0 6px;
}

/* 晚场轮：紫色，与主轮蓝 / 复检琥珀区分开 */
.ml-round.evening {
    background: #f3e8ff;
    color: #7c3aed;
}

/* 进度条：三段按占比分配宽度，段与段之间留缝 */
.ml-progress {
    display: flex;
    gap: 2px;
    height: 4px;
    margin: 0 12px 7px;
    border-radius: 999px;
    overflow: hidden;
    background: #eef1f7;
}

.ml-seg {
    flex: 0 1 0;
    min-width: 0;
}

.ml-seg.ok {
    background: var(--ok);
}

.ml-seg.danger {
    background: var(--danger);
}

.ml-seg.wait {
    background: #f5c66b;
}

/* 分页条贴紧表格：共用组件默认上边距 10px，本页收到 4px 省出一行高度 */
:deep(.simple-pager) {
    padding: 4px 12px 8px;
}
</style>
