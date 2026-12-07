<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import SimplePager from '../components/SimplePager.vue';
import { ensureIcons } from '../icons.js';
import { fetchRequests } from '../api.js';
import { fmtClock, fmtDateTime, fmtFullTime, fmtDuration, fmtDurationTitle, fmtTokenUsage, fmtTokenExact } from '../format.js';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';

/**
 * 请求流水页（大白话）：谁接的活 · 成没成功 · 首字多快 · 花了多少 token。
 * 5 秒自动刷新；只读，数据来自 router 内存环形流水。
 * 渠道显示名走共享缓存（useChannelMeta），进页刷一次即可。
 * 时间 / 耗时 / token 三类数字统一走 format.js：表格用紧凑写法，悬停给精确值。
 */
const REFRESH_MS = 5000;
const PAGE_SIZE = 15;

const requests = ref([]);
const keyword = ref('');
const filter = ref('all');
const page = ref(1);
const updatedAt = ref(0);
const loading = ref(false);
let timer = null;

let pullInFlight = false;

async function pull() {
    // 在飞去重：上一轮还没回来就跳过本轮（后端慢时 5 秒轮询会堆请求）
    if (pullInFlight) {
        return;
    }
    pullInFlight = true;
    loading.value = true;
    try {
        // 内存环形最多留 200 条：一次取全量，本地分页
        const flow = await fetchRequests(200);
        requests.value = Array.isArray(flow.requests) ? flow.requests : [];
        updatedAt.value = Date.now();
        clampPage();
    } catch {
        // 失败保留上次数据
    } finally {
        loading.value = false;
        // 无论成败都放行下一轮
        pullInFlight = false;
    }
}


function isSuccess(request) {
    return request.status >= 200 && request.status < 300;
}

function outcome(request) {
    if (isSuccess(request)) {
        return '成功';
    }
    if (request.status === 429) {
        return '太忙了';
    }
    if (request.status === 403) {
        return '账号被拒';
    }
    if (request.status > 0) {
        return `出错 ${request.status}`;
    }
    return request.error ? '失败' : '—';
}

function outcomeClass(request) {
    return isSuccess(request) ? 'ok' : 'danger';
}

const filteredRequests = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    return requests.value.filter(request => {
        if (filter.value === 'ok' && !isSuccess(request)) {
            return false;
        }
        if (filter.value === 'fail' && isSuccess(request)) {
            return false;
        }
        if (!kw) {
            return true;
        }
        const text = `${request.provider} ${providerLabel(request.provider)} ${request.poolModel} ${request.upstreamModel} ${request.error || ''}`.toLowerCase();
        return text.includes(kw);
    });
});

/** 当前页的请求行（统计仍按筛选后的全量算）。 */
const pagedRequests = computed(() => filteredRequests.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));

/** 页码夹回有效范围：新请求进来/筛选变化时不会停在空页。 */
function clampPage() {
    const maxPage = Math.max(1, Math.ceil(filteredRequests.value.length / PAGE_SIZE));
    if (page.value > maxPage) {
        page.value = maxPage;
    }
}

// 搜索或结果筛选一变，回到第一页
watch([keyword, filter], () => {
    page.value = 1;
});

/** 顶部读数：本次显示的条数、成功率、平均耗时、token 合计。 */
const stats = computed(() => {
    const list = filteredRequests.value;
    const success = list.filter(isSuccess).length;
    // 平均耗时只算成功请求（卡片脚注写的就是「不含失败请求」）：
    // 每次失败尝试也带 durationMs，不过滤会把失败耗时混进平均值
    const durations = list
        .filter(isSuccess)
        .filter(item => Number.isFinite(item.durationMs))
        .map(item => item.durationMs);
    const tokens = list.reduce((sum, item) => sum + (Number(item.totalTokens) || 0), 0);
    const avgDuration = durations.length > 0
        ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length)
        : null;
    const rate = list.length > 0 ? Math.round((success / list.length) * 100) : null;
    return { total: list.length, success, rate, avgDuration, tokens };
});

onMounted(() => {
    pull();
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 id
    });
    ensureIcons();
    timer = setInterval(pull, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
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
                        placeholder="渠道 / 模型 / 错误…"
                        class="acct-search"
                    />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">结果</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: filter === 'all' }" @click="filter = 'all'">全部</button>
                        <button class="seg-btn" :class="{ active: filter === 'ok' }" @click="filter = 'ok'">成功</button>
                        <button class="seg-btn" :class="{ active: filter === 'fail' }" @click="filter = 'fail'">失败</button>
                    </div>
                </div>
                <span class="muted-text acct-toolbar-note">只显示最近 200 条，完整记录保留 7 天</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 5 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div class="stat-grid stat-grid-4">
                <div class="stat-card">
                    <div class="stat-label">本次显示</div>
                    <div class="stat-value">{{ stats.total }}</div>
                    <div class="stat-hint">共 {{ requests.length }} 条</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">成功率</div>
                    <div class="stat-value">{{ stats.rate === null ? '—' : `${stats.rate}%` }}</div>
                    <div class="stat-hint">成功 {{ stats.success }} 条</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">平均耗时</div>
                    <div class="stat-value" :title="fmtDurationTitle(stats.avgDuration)">{{ fmtDuration(stats.avgDuration) }}</div>
                    <div class="stat-hint">不含失败请求</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">Token 合计</div>
                    <div class="stat-value" :title="fmtTokenExact(stats.tokens)">{{ fmtTokenUsage(stats.tokens) }}</div>
                    <div class="stat-hint">输入 + 输出</div>
                </div>
            </div>

            <div v-if="filteredRequests.length === 0" class="empty acct-empty fit-empty">
                没有匹配的请求。等 DSH / ZCode 开始用这个入口，这里就会有记录。
            </div>

            <div v-else class="acct-scroll">
                <section class="channel-section">
                    <div class="fit-scroll">
                        <table class="plan-table plan-live-table">
                            <colgroup>
                                <col class="c-time" />
                                <col class="c-provider" />
                                <col class="c-model" />
                                <col class="c-result" />
                                <col class="c-ttft" />
                                <col class="c-cost" />
                                <col class="c-in" />
                                <col class="c-out" />
                                <col class="c-tokens" />
                                <col class="c-memo" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>时间</th>
                                    <th>渠道</th>
                                    <th>模型</th>
                                    <th>结果</th>
                                    <th title="上游吐出第一个字之前等了多久（首字延迟）">首字</th>
                                    <th title="整次请求从头到尾花了多久">耗时</th>
                                    <th title="这次请求送进去的 token（提示词）">输入</th>
                                    <th title="模型回复的 token">输出</th>
                                    <th title="输入 + 输出">Token</th>
                                    <th>备注</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="(request, index) in pagedRequests" :key="request.ts + '-' + index">
                                    <td class="num" :title="fmtFullTime(request.ts)">{{ fmtDateTime(request.ts) }}</td>
                                    <td>
                                        <div class="plan-ch">
                                            <ProviderLogo :provider="request.provider" :label="providerLabel(request.provider)" :size="18" :radius="5" />
                                            <div :title="providerLabel(request.provider) + ' ' + request.upstreamModel">
                                                <span class="account-name">{{ providerLabel(request.provider) }}</span>
                                                <span class="account-sub">{{ request.upstreamModel }}</span>
                                            </div>
                                        </div>
                                    </td>
                                    <td><ModelName :provider="request.provider" :model="request.poolModel" /></td>
                                    <td>
                                        <span class="chip status" :class="outcomeClass(request)">
                                            <i class="chip-dot"></i>{{ outcome(request) }}
                                        </span>
                                    </td>
                                    <td class="num" :title="fmtDurationTitle(request.firstResponseMs)">{{ fmtDuration(request.firstResponseMs) }}</td>
                                    <td class="num" :title="fmtDurationTitle(request.durationMs)">{{ fmtDuration(request.durationMs) }}</td>
                                    <td class="num" :title="fmtTokenExact(request.promptTokens)">{{ fmtTokenUsage(request.promptTokens) }}</td>
                                    <td class="num" :title="fmtTokenExact(request.completionTokens)">{{ fmtTokenUsage(request.completionTokens) }}</td>
                                    <td class="num" :title="fmtTokenExact(request.totalTokens)">{{ fmtTokenUsage(request.totalTokens) }}</td>
                                    <td :title="request.error || ''">
                                        <span class="plan-clip">{{ request.error || '—' }}</span>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                    <div class="fit-pager">
                        <SimplePager v-model:page="page" :page-size="PAGE_SIZE" :total="filteredRequests.length" unit="条" />
                    </div>
                </section>
            </div>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 5 秒自动刷新</span>
                <span class="footer-note">想调规则去「运行参数」「规格档位」「模型池」</span>
            </div>
        </section>
    </div>
</template>
