<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NInput } from 'naive-ui';
import Icon from '../components/Icon.vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import SimplePager from '../components/SimplePager.vue';
import AccessChip from '../components/AccessChip.vue';
import { ensureIcons } from '../icons.js';
import { fetchRequests } from '../api.js';
import { fmtClock, fmtDateTime, fmtFullTime, fmtDuration, fmtDurationTitle, fmtTokenUsage, fmtTokenExact, accountShort } from '../format.js';
import { maskAccount, maskAccountName } from '../mask.js';
import { accessIdOfRow, accessLabelOf, ensureChannelMeta, providerLabel, isFallbackProvider } from '../composables/useChannelMeta.js';

/**
 * 请求流水页（大白话）：谁接的活 · 成没成功 · 首字多快 · 花了多少 token。
 * 5 秒自动刷新；只读，数据来自 router 内存环形流水。
 * 渠道显示名走共享缓存（useChannelMeta），进页刷一次即可。
 * 时间 / 耗时 / token 三类数字统一走 format.js：表格用紧凑写法，悬停给精确值。
 *
 * 版面：筛选条一行 → 读数条一行 → 表格（表头吸顶、表体卡片内滚动）→ 分页。
 * 列宽按 1366 宽屏算过：首字并入耗时列、输入/输出并入 Token 列（悬停给拆分明细），
 * 十列压成八列，窄屏不出横向滚动条，数据仍可查。
 */
const REFRESH_MS = 5000;
const PAGE_SIZE = 15;

/**
 * 锁定接入：各接入自己的「请求日志」页传 accessId，只显示这一家的请求；
 * 路由中心的「请求流水」不传，保持全部接入 + 手动筛选。
 */
const props = defineProps({
    accessId: { type: String, default: '' }
});

/** 输入框高度按设计令牌走 30px（naive small 默认 28px，只改本页这一处主题变量）。 */
const searchTheme = { heightSmall: '30px' };

const requests = ref([]);
const keyword = ref('');
const filter = ref('all');
/** 接入筛选：'all' = 不筛；其余是接入 id（agent2api / zcode2api / 以后新加的） */
const accessFilter = ref(props.accessId || 'all');
const page = ref(1);
const updatedAt = ref(0);
const loading = ref(false);
/** 最近一次拉取失败的原话：首轮读不到时别再摆「没有匹配的请求」误导人 */
const error = ref('');
let timer = null;

let pullInFlight = false;

async function pull() {
    // 轮询去重：上一轮还没回来就跳过本轮（后端慢时 5 秒轮询会堆请求）
    if (pullInFlight) {
        return;
    }
    pullInFlight = true;
    loading.value = true;
    try {
        // 内存环形最多留 200 条：一次取全量，本地分页
        const flow = await fetchRequests(200);
        requests.value = Array.isArray(flow.requests) ? flow.requests : [];
        error.value = '';
        updatedAt.value = Date.now();
        clampPage();
    } catch (e) {
        // 失败保留上次数据，同时把失败原因显出来（页面上也不至于把旧数据当成实时）
        error.value = e?.message || String(e);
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

/**
 * 未知状态（没有状态码也没有错误原文）用中性灰：不是成功，也不能算失败。
 * 其余：2xx 绿色，其它红色。
 */
function outcomeClass(request) {
    if (isSuccess(request)) {
        return 'ok';
    }
    if (!(request.status > 0) && !request.error) {
        return 'muted';
    }
    return 'danger';
}

/**
 * 账号列：流水里有账号名就显示名字（脱敏只遮手机号），比「前 2 位 + •••」的短号有信息量；
 * 旧流水没有 accountName，退回 8 位短号。
 */
function accountText(request) {
    if (!request?.account) {
        return '—';
    }
    const name = request.accountName ?? '';
    if (name) {
        return maskAccountName(name);
    }
    return maskAccount(accountShort(request.account));
}

/**
 * 接入筛选项：按全量流水数（不受结果 / 搜索筛选影响），Agent2API 排第一，其余按 id 排。
 * 只有一家接入在跑时不显示这一栏 —— 满屏一个筛选项只是噪音。
 */
const accessOptions = computed(() => {
    const counts = new Map();
    for (const request of requests.value) {
        const id = accessIdOfRow(request);
        counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const rows = [...counts.entries()].map(([id, count]) => ({ id, label: accessLabelOf(id), count }));
    rows.sort((left, right) => {
        if (left.id === 'agent2api') {
            return -1;
        }
        if (right.id === 'agent2api') {
            return 1;
        }
        return left.id.localeCompare(right.id);
    });
    return rows;
});

const filteredRequests = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    return requests.value.filter(request => {
        if (filter.value === 'ok' && !isSuccess(request)) {
            return false;
        }
        if (filter.value === 'fail' && isSuccess(request)) {
            return false;
        }
        if (accessFilter.value !== 'all' && accessIdOfRow(request) !== accessFilter.value) {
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

/** 时间列两行：日期小字 + 钟点，直接拆 fmtDateTime（空值统一给「—」）。 */
function timeParts(ts) {
    const text = fmtDateTime(ts);
    const index = text.indexOf(' ');
    if (index < 0) {
        return { date: '', clock: text };
    }
    return { date: text.slice(0, index), clock: text.slice(index + 1) };
}

/** 渲染行：时间拆两段只算一次，模板里不重复跑字符串处理。 */
const pagedRows = computed(() => pagedRequests.value.map(request => ({
    request,
    time: timeParts(request.ts)
})));

/** 页码夹回有效范围：新请求进来/筛选变化时不会停在空页。 */
function clampPage() {
    const maxPage = Math.max(1, Math.ceil(filteredRequests.value.length / PAGE_SIZE));
    if (page.value > maxPage) {
        page.value = maxPage;
    }
}

// 搜索或结果筛选一变，回到第一页
watch([keyword, filter, accessFilter], () => {
    page.value = 1;
});

// 锁定接入：切子系统时同一组件实例可能被复用，props.accessId 变了要把筛位同步过去
watch(() => props.accessId, (id) => {
    accessFilter.value = id || 'all';
    page.value = 1;
});

/**
 * 接入筛选兜底：筛选项按当前流水里的接入生成，选了某一家之后它的记录全部滚出 200 条环，
 * 选项卡和整条筛选栏都会消失、筛位却还停在它上面 —— 自动回到「全部」。
 * 锁定接入的页面例外：它就该停在这家（没记录时显示空表，不能自己跳回「全部」把别家混进来）。
 */
watch(accessOptions, (options) => {
    if (props.accessId) {
        return;
    }
    if (accessFilter.value === 'all') {
        return;
    }
    if (options.some(option => option.id === accessFilter.value)) {
        return;
    }
    accessFilter.value = 'all';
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
    // token 合计：一条读数都没有时给 null（页面写「—」），不拿 0 冒充「上游没回 usage」
    let tokens = 0;
    let hasTokens = false;
    for (const item of list) {
        const raw = item.totalTokens;
        if (raw === null || raw === undefined || raw === '') {
            continue;
        }
        const value = Number(raw);
        if (!Number.isFinite(value)) {
            continue;
        }
        tokens += value;
        hasTokens = true;
    }
    const avgDuration = durations.length > 0
        ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length)
        : null;
    const rate = list.length > 0 ? Math.round((success / list.length) * 100) : null;
    return { total: list.length, success, rate, avgDuration, tokens: hasTokens ? tokens : null };
});

/** 首字 / 耗时合并列的悬停提示：两段原始毫秒都带上，不丢读数。 */
function costTitle(request) {
    const parts = [];
    const first = fmtDurationTitle(request.firstResponseMs);
    const total = fmtDurationTitle(request.durationMs);
    if (first) {
        parts.push(`首字 ${first}`);
    }
    if (total) {
        parts.push(`总耗时 ${total}`);
    }
    return parts.join(' · ');
}

/** Token 合并列的悬停提示：输入 / 输出 / 合计三项精确值。 */
function tokenTitle(request) {
    return `输入 ${fmtTokenExact(request.promptTokens)} · 输出 ${fmtTokenExact(request.completionTokens)} · 合计 ${fmtTokenExact(request.totalTokens)}`;
}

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
    <div class="account-page fit-page req-page">
        <section class="acct-panel">
            <!-- 筛选条：搜索 + 结果分段 + 说明 + 刷新，一行排开 -->
            <div class="acct-toolbar req-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="渠道 / 模型 / 错误…"
                        class="acct-search"
                        :theme-overrides="searchTheme"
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
                <!-- 接入筛选：两家以上接入都在跑时才出现（单接入时这一栏只是噪音）；
                     锁定接入的页面隐藏这一栏 —— 它只看自己那摊，不提供切换 -->
                <div v-if="!props.accessId && accessOptions.length > 1" class="acct-field">
                    <span class="acct-field-label">接入</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: accessFilter === 'all' }" @click="accessFilter = 'all'">
                            全部 <span class="seg-count">{{ requests.length }}</span>
                        </button>
                        <button
                            v-for="option in accessOptions"
                            :key="option.id"
                            class="seg-btn"
                            :class="{ active: accessFilter === option.id }"
                            @click="accessFilter = option.id"
                        >
                            {{ option.label }} <span class="seg-count">{{ option.count }}</span>
                        </button>
                    </div>
                </div>
                <!-- 锁定接入的页面给出归属提示，一眼知道看的是哪家 -->
                <div v-else-if="props.accessId" class="acct-field">
                    <span class="acct-field-label">接入</span>
                    <span class="chip status info"><i class="chip-dot"></i>{{ accessLabelOf(props.accessId) }}</span>
                </div>
                <span class="req-toolbar-note">只显示最近 200 条，完整记录保留 7 天</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 5 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="req-alert danger">
                读取失败：{{ error }}{{ updatedAt ? '（下面是上次读到的数据）' : '' }}
            </div>

            <!-- 读数条：四个数一行，用竖线分隔，不再各占一张卡 -->
            <div class="req-metrics">
                <div class="req-metric">
                    <span class="req-metric-label">本次显示</span>
                    <span class="req-metric-value">{{ stats.total }}</span>
                    <span class="req-metric-hint">共 {{ requests.length }} 条</span>
                </div>
                <div class="req-metric">
                    <span class="req-metric-label">成功率</span>
                    <span class="req-metric-value">{{ stats.rate === null ? '—' : `${stats.rate}%` }}</span>
                    <span class="req-metric-hint">成功 {{ stats.success }} 条</span>
                </div>
                <div class="req-metric">
                    <span class="req-metric-label">平均耗时</span>
                    <span class="req-metric-value" :title="fmtDurationTitle(stats.avgDuration)">{{ fmtDuration(stats.avgDuration) }}</span>
                    <span class="req-metric-hint">不含失败请求</span>
                </div>
                <div class="req-metric">
                    <span class="req-metric-label">Token 合计</span>
                    <span class="req-metric-value" :title="fmtTokenExact(stats.tokens)">{{ fmtTokenUsage(stats.tokens) }}</span>
                    <span class="req-metric-hint">输入 + 输出</span>
                </div>
            </div>

            <!-- 首轮加载：骨架行，不铺满屏 spinner -->
            <div v-if="!updatedAt && loading" class="req-skeleton" aria-hidden="true">
                <div v-for="row in 6" :key="row" class="req-skeleton-row">
                    <span class="sk sk-time"></span>
                    <span class="sk sk-icon"></span>
                    <span class="sk sk-name"></span>
                    <span class="sk sk-model"></span>
                    <span class="sk sk-num"></span>
                    <span class="sk sk-num"></span>
                </div>
            </div>

            <!-- 首轮就读不到：说清是没读到，不把「读失败」画成「没有请求」 -->
            <div v-else-if="!updatedAt && error" class="req-empty fit-empty">
                <span class="req-empty-icon"><Icon name="flow" /></span>
                <p>请求流水这次没读到</p>
                <span>看上方错误提示，点「刷新」重试。</span>
            </div>

            <!-- 空态：图标 + 说明 -->
            <div v-else-if="filteredRequests.length === 0" class="req-empty fit-empty">
                <span class="req-empty-icon"><Icon name="flow" /></span>
                <p>没有匹配的请求</p>
                <span>等 DSH / ZCode 开始用这个入口，这里就会有记录。</span>
            </div>

            <div v-else class="acct-scroll">
                <section class="channel-section">
                    <div class="fit-scroll">
                        <table class="req-table">
                            <colgroup>
                                <col class="c-time" />
                                <col class="c-provider" />
                                <col class="c-model" />
                                <col class="c-account" />
                                <col class="c-result" />
                                <col class="c-cost" />
                                <col class="c-tokens" />
                                <col class="c-memo" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>时间</th>
                                    <th>渠道</th>
                                    <th>模型</th>
                                    <th>账号</th>
                                    <th>状态</th>
                                    <th class="ta-right">耗时</th>
                                    <th class="ta-right">Token</th>
                                    <th>备注</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="(row, index) in pagedRows" :key="row.request.ts + '-' + index">
                                    <td class="num req-time" :title="fmtFullTime(row.request.ts)">
                                        <span class="req-time-wrap">
                                            <span class="req-time-date">{{ row.time.date }}</span>
                                            <span class="req-time-clock">{{ row.time.clock }}</span>
                                        </span>
                                    </td>
                                    <td>
                                        <div class="req-ch">
                                            <ProviderLogo :provider="row.request.provider" :label="providerLabel(row.request.provider)" :size="18" :radius="5" />
                                            <div class="req-ch-text">
                                                <span class="req-ch-name" :title="providerLabel(row.request.provider)">{{ providerLabel(row.request.provider, { withAccess: false }) }}</span>
                                                <span v-if="isFallbackProvider(row.request.provider)" class="chip status warn" title="候补渠道：平时不进候选池，这单是候选耗尽后由候补承接的"><i class="chip-dot"></i>候补</span>
                                                <span class="req-ch-sub" :title="row.request.upstreamModel">
                                                    <!-- 非 Agent2API 的行标接入徽标；默认那家不标 -->
                                                    <AccessChip :access-id="accessIdOfRow(row.request)" />
                                                    <span class="req-ch-sub-text">{{ row.request.upstreamModel }}</span>
                                                </span>
                                            </div>
                                        </div>
                                    </td>
                                    <td class="req-model">
                                        <ModelName :provider="row.request.provider" :model="row.request.poolModel" />
                                    </td>
                                    <td class="req-account">
                                        <span class="req-account-text" :title="maskAccount(row.request.account)">
                                            {{ accountText(row.request) }}
                                        </span>
                                    </td>
                                    <td>
                                        <span class="req-state" :class="outcomeClass(row.request)">
                                            <i class="req-dot"></i>{{ outcome(row.request) }}
                                        </span>
                                    </td>
                                    <td class="num req-cost" :title="costTitle(row.request)">
                                        <span class="req-cost-main">{{ fmtDuration(row.request.durationMs) }}</span>
                                        <span class="req-cost-sub">首字 {{ fmtDuration(row.request.firstResponseMs) }}</span>
                                    </td>
                                    <td class="num req-tokens" :title="tokenTitle(row.request)">
                                        <span class="req-tokens-main">{{ fmtTokenUsage(row.request.totalTokens) }}</span>
                                        <span class="req-tokens-sub">
                                            入 {{ fmtTokenUsage(row.request.promptTokens) }} · 出 {{ fmtTokenUsage(row.request.completionTokens) }}
                                        </span>
                                    </td>
                                    <td class="req-memo" :title="row.request.error || ''">
                                        <span v-if="row.request.error" class="req-memo-text req-memo-error">{{ row.request.error }}</span>
                                        <span v-else class="req-memo-text req-memo-none">—</span>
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

<style scoped>
/* ── 筛选条：输入框 30px、间距收紧 ─────────────────────── */
.req-toolbar {
    gap: 12px;
    padding: 8px 14px;
    background: var(--vr-surface-head);
}

.req-toolbar-note {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

/* 读取失败提示条：与失败台账 / 任务页同一套（浅红底 + 细边） */
.req-alert {
    flex: none;
    margin: 8px 14px 0;
    padding: 7px 10px;
    border: 1px solid #fecaca;
    border-radius: var(--radius-sm);
    background: var(--danger-soft);
    color: var(--danger);
    font-size: 12px;
}

/* 页脚说明：单行省略，长文案不把卡片撑出横向滚动 */
.footer-note {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* naive 输入框默认 28px（small）：通过组件主题变量拉到 30px */
.req-toolbar :deep(.acct-search) {
    width: 210px;
}

/* 搜索框聚焦：品牌描边 + 一圈柔光环（Naive 内部描边单独一套，普通 input 规则够不到） */
.req-toolbar :deep(.acct-search.n-input--focus .n-input__state-border) {
    border-color: var(--brand);
    box-shadow: var(--vr-focus);
}

/* ── 读数条：四个读数一行，软底小格分隔（不再靠竖线硬隔） ───── */
.req-metrics {
    display: flex;
    align-items: stretch;
    flex: none;
    flex-wrap: wrap;
    gap: 8px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #f9fbff 0%, #f3f6fc 100%);
}

.req-metric {
    display: flex;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
    padding: 5px 12px;
    border: 1px solid #e8edf6;
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.78);
}

.req-metric:first-child {
    padding-left: 12px;
    border-left: 1px solid #e8edf6;
}

.req-metric-label {
    font-size: 11px;
    letter-spacing: 0.02em;
    color: var(--muted);
    white-space: nowrap;
}

.req-metric-value {
    font-size: 17px;
    font-weight: 650;
    letter-spacing: -0.3px;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.req-metric-hint {
    font-size: 10.5px;
    color: var(--faint);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

/* ── 表格：11.5 表头 / 12.5 正文 / 40 行高 / hover #FAFBFC ── */
/* 表格直接铺在页面卡片里：内层分区不再套第二层卡（边框 / 阴影 / 外边距全部去掉） */
.req-page .acct-scroll .channel-section {
    margin: 0;
    background: transparent;
    border: 0;
    border-radius: 0;
    box-shadow: none;
    overflow: visible;
}

.req-table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
}

.req-table col.c-time {
    width: 6%;
}

.req-table col.c-provider {
    width: 15%;
}

.req-table col.c-model {
    width: 16%;
}

.req-table col.c-account {
    width: 13%;
}

.req-table col.c-result {
    width: 7%;
}

.req-table col.c-cost {
    width: 8%;
}

.req-table col.c-tokens {
    width: 9%;
}

.req-table col.c-memo {
    width: 26%;
}

.req-table th {
    height: 34px;
    padding: 0 10px;
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    border-top: 0;
    border-bottom: 1px solid var(--line);
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-align: left;
}

.req-table th.ta-right {
    text-align: right;
}

.req-table td {
    height: 40px;
    padding: 0 10px;
    border-bottom: 1px solid var(--line);
    font-size: 12.5px;
    color: var(--text-soft);
    vertical-align: middle;
    white-space: nowrap;
}

.req-table tbody tr:hover td {
    background: #f3f7ff;
}

.req-table tbody tr:last-child td {
    border-bottom: 0;
}

/* 时间列：日期小字 + 钟点等宽，窄列也读得出是哪天。
   两行用内层 span 做 flex —— 直接给 td 设 display:flex 会让它不再是表格单元格 */
.req-time {
    font-variant-numeric: tabular-nums;
}

.req-time-wrap {
    display: flex;
    flex-direction: column;
    gap: 1px;
}

.req-time-date {
    font-size: 10.5px;
    color: var(--faint);
    line-height: 1.2;
}

.req-time-clock {
    font-size: 12.5px;
    color: var(--text-soft);
    line-height: 1.2;
}

/* 渠道列：图标 + 名称/上游模型两行，超宽省略 */
.req-ch {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.req-ch-text {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
}

.req-ch-name {
    font-size: 12.5px;
    font-weight: 500;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.req-ch-sub {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--faint);
}

.req-ch-sub-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.req-model {
    min-width: 0;
}

/* 账号列：短号 + 按全局口径脱敏，悬停看脱敏后的完整 id */
.req-account {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--muted);
}

.req-account-text {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 状态：软底胶囊 + 圆点 + 文案；文字本身带结果词，颜色只做辅助 */
.req-state {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1px 8px;
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: 11.5px;
    white-space: nowrap;
}

.req-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    flex: none;
}

.req-state.ok {
    color: #047857;
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f4fdf8 0%, #eafaf1 100%);
}

.req-state.danger {
    color: #b91c1c;
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff6f6 0%, #ffeded 100%);
}

/* 状态未知（既没状态码也没错误原文）：中性灰，不当失败报红 */
.req-state.muted {
    color: var(--muted);
    border-color: var(--line);
    background: linear-gradient(180deg, #f8fafc 0%, #f1f4f9 100%);
}

/* 耗时列：总耗时在上、首字在下，右对齐 */
.req-cost {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

.req-cost-main {
    display: block;
    font-size: 12.5px;
    color: var(--text-soft);
    line-height: 1.3;
}

.req-cost-sub {
    display: block;
    font-size: 10px;
    color: var(--faint);
    line-height: 1.3;
}

/* Token 列：合计在上、输入/输出在下，右对齐 */
.req-tokens {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

.req-tokens-main {
    display: block;
    font-size: 12.5px;
    color: var(--text-soft);
    line-height: 1.3;
}

.req-tokens-sub {
    display: block;
    font-size: 10px;
    color: var(--faint);
    line-height: 1.3;
}

/* 备注列：长错误省略，悬停看全文；只有错误文字上红，不给整行红底 */
.req-memo {
    font-size: 12px;
}

.req-memo-text {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.req-memo-error {
    color: var(--danger);
}

.req-memo-none {
    color: var(--faint);
}

/* ── 空态 / 骨架 ─────────────────────────────────────── */
/* 三级选择器压过全局 .fit-page .fit-empty（同为两级的规则谁后加载不确定，这里直接加一级） */
.req-page .acct-panel .req-empty {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 24px;
    text-align: center;
    color: var(--muted);
    margin: 0;
    border: none;
    background: transparent;
}

/* 空态图标：品牌软底 + 光晕（与全站空态同一语言） */
.req-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    border: 1px solid #e2e7ff;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.055),
        0 10px 22px -14px rgba(79, 70, 229, 0.45);
}

.req-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.req-empty p {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-soft);
}

.req-empty span {
    font-size: 12px;
    color: var(--muted);
}

.req-skeleton {
    flex: 1;
    min-height: 0;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.req-skeleton-row {
    display: flex;
    align-items: center;
    gap: 14px;
    height: 40px;
    padding: 0 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
    background: var(--panel);
}

.sk {
    display: block;
    height: 10px;
    border-radius: 999px;
    background-image: linear-gradient(90deg, #eef2f8 0%, #f8fafe 50%, #eef2f8 100%);
    background-size: 220% 100%;
    animation: req-sk-sheen 1.6s linear infinite;
}

.sk-time {
    width: 56px;
}

.sk-icon {
    width: 20px;
    height: 20px;
    border-radius: 6px;
}

.sk-name {
    width: 96px;
}

.sk-model {
    width: 120px;
}

.sk-num {
    width: 60px;
    margin-left: auto;
}

@keyframes req-sk-sheen {
    0% {
        background-position: 130% 0;
    }

    100% {
        background-position: -30% 0;
    }
}

@media (prefers-reduced-motion: reduce) {
    .sk {
        animation: none;
        background-image: none;
        background-color: #eef2f8;
    }
}
</style>
