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
 */
const REFRESH_MS = 10000;
const PAGE_SIZE = 20;

const status = ref(null);
const keyword = ref('');
const page = ref(1);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
let timer = null;

const today = computed(() => status.value?.today ?? null);
const counts = computed(() => today.value?.counts ?? { total: 0, done: 0, failed: 0, waiting: 0, pending: 0 });

/** 搜索后的逐号明细：匹配渠道 / 账号名 / 账号 id。 */
const filtered = computed(() => {
    const list = today.value?.items ?? [];
    const kw = keyword.value.trim().toLowerCase();
    if (!kw) {
        return list;
    }
    return list.filter((item) => `${item.provider} ${item.name ?? ''} ${item.id ?? ''}`.toLowerCase().includes(kw));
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

/** 明细行状态的人话与配色。 */
function rowMeta(item) {
    if (item.status === 'done') {
        return { cls: 'ok', text: item.message ? `已签 · ${item.message}` : '已签' };
    }
    if (item.status === 'failed') {
        return { cls: 'danger', text: `失败 · ${item.message || '未领取'}` };
    }
    if (item.status === 'running') {
        return { cls: 'info', text: '正在签' };
    }
    return { cls: 'muted', text: `等待 ${fmtClock(item.at)}` };
}

/** 轮次 → 人话。后端只发 boot / makeup / manual，不再有 schedule。 */
function triggerText(trigger) {
    if (trigger === 'boot') {
        return '主轮';
    }
    if (trigger === 'makeup') {
        return '复检';
    }
    if (trigger === 'manual') {
        return '手动';
    }
    return trigger || '—';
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
    <div class="account-page">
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
                    今天 Router 签到的逐号明细 · 开关与参数去「每日签到」页改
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
                <div v-if="status?.lastError" class="plan-notice danger">上轮出错：{{ status.lastError }}</div>
                <table v-if="paged.length > 0" class="plan-table">
                    <thead>
                        <tr>
                            <th>渠道</th>
                            <th>账号</th>
                            <th>轮次</th>
                            <th>计划时刻</th>
                            <th>状态</th>
                            <th>已试</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="item in paged" :key="item.id">
                            <td>
                                <span class="makeup-provider">
                                    <ProviderLogo :provider="item.provider" :label="item.provider" :size="18" />
                                    <span>{{ item.provider }}</span>
                                </span>
                            </td>
                            <td>{{ item.name ? maskAccountName(item.name) : maskAccount(item.id) }}</td>
                            <td>{{ triggerText(item.round) }}</td>
                            <td>{{ fmtFullTime(item.at) }}</td>
                            <td>
                                <span class="chip status" :class="rowMeta(item).cls"><i class="chip-dot"></i>{{ rowMeta(item).text }}</span>
                            </td>
                            <td>{{ item.attempts }} 次</td>
                        </tr>
                    </tbody>
                </table>
                <div v-else class="muted-text makeup-empty">
                    {{ today?.items?.length > 0 ? '没有匹配的账号' : '今天没有待补名单（都签上了，或还没到开始时刻）' }}
                </div>
                <SimplePager v-model:page="page" :page-size="PAGE_SIZE" :total="filtered.length" unit="个账号" />
            </section>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 10 秒自动刷新</span>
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
}

.makeup-empty {
    padding: 14px 16px;
}
</style>
