<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import Icon from '../components/Icon.vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import AccessChip from '../components/AccessChip.vue';
import { fetchRouterOverview } from '../api.js';
import { fmtClock, fmtInt, fmtTokenUsage } from '../format.js';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';

/**
 * 路由中心总览（跨接入）：只回答「路由现在怎么样、这次请求落在哪一家」。
 *
 * 各接入的规模 / 健康 / 运行态各占一块，今日调用各读各的账（Agent2API 读它那本、zcode2api 读它那本）；
 * 渠道概览跨接入列出，带接入徽标。
 * 刻意不混任何一家的账：签到 / 消耗 / 报表都在各自接入的总览页。
 */
const props = defineProps({
    /** 点「看这一家」时由外壳接走，切到对应子系统 */
    onOpenAccess: { type: Function, default: null }
});

const REFRESH_MS = 15000;

const data = ref(null);
const updatedAt = ref(0);
const loading = ref(false);
/** 最近一次拉取失败的原话：首轮读不到时给出错误态，不摆一张空面板 */
const error = ref('');
let timer = null;
let pullInFlight = false;

async function pull() {
    if (pullInFlight) {
        return;
    }
    pullInFlight = true;
    loading.value = true;
    try {
        data.value = await fetchRouterOverview();
        error.value = '';
        updatedAt.value = Date.now();
    } catch (e) {
        // 失败保留上次数据，同时把失败原因显出来
        error.value = e?.message || String(e);
    } finally {
        loading.value = false;
        pullInFlight = false;
    }
}

const accesses = computed(() => data.value?.accesses ?? []);
const channels = computed(() => data.value?.channels ?? []);

/** 渠道按接入分组：同一家的渠道排在一起，组内按名称 */
const channelGroups = computed(() => {
    const map = new Map();
    for (const channel of channels.value) {
        const list = map.get(channel.accessId) ?? [];
        list.push(channel);
        map.set(channel.accessId, list);
    }
    return [...map.entries()].map(([accessId, rows]) => ({
        accessId,
        rows: [...rows].sort((left, right) => String(left.label).localeCompare(String(right.label), 'zh'))
    }));
});

/** 今日成功率：没有请求回 null（页面写「—」，不拿 0 冒充） */
function rateOf(today) {
    if (!today || today.requests <= 0) {
        return null;
    }
    return Math.round((today.ok / today.requests) * 100);
}

/** 健康文案：读不到就说读不到，不猜 */
function healthText(access) {
    if (access.enabled !== true) {
        return '已停用';
    }
    if (access.health?.ok === true) {
        return '正常';
    }
    if (access.health?.detail) {
        return access.health.detail;
    }
    return '未探到';
}

function healthClass(access) {
    if (access.enabled !== true) {
        return 'muted';
    }
    return access.health?.ok === true ? 'ok' : 'danger';
}

onMounted(() => {
    pull();
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 id
    });
    timer = setInterval(pull, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});
</script>

<template>
    <div class="account-page fit-page ro-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="acct-toolbar-note">
                    跨接入看路由：每家的规模 / 健康 / 运行态各占一块，今日调用各读各的账；签到与消耗报表在各家自己的总览页
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 15 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }} · 排队 {{ data ? (data.queueDepth ?? 0) : '—' }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="ro-alert danger">
                读取失败：{{ error }}{{ updatedAt ? '（下面是上次读到的数据）' : '' }}
            </div>

            <div v-if="!updatedAt && loading" class="ro-skeleton" aria-hidden="true">
                <div v-for="row in 3" :key="row" class="ro-skeleton-card"></div>
            </div>

            <!-- 一家接入都没有（没登记 / 首轮读不到）：给出说明，不摆空白页 -->
            <div v-else-if="accesses.length === 0" class="ro-empty">
                <span class="ro-empty-icon"><Icon name="server" /></span>
                <p>{{ error ? '接入读数这次没读到' : '还没有接入读数' }}</p>
                <span>{{ error ? '看上方错误提示，点「刷新」重试。' : '等接入层第一次合并完成后这里就有内容。' }}</span>
            </div>

            <div v-else class="acct-scroll">
                <!-- 各接入一块 -->
                <div class="ro-accesses">
                    <article v-for="access in accesses" :key="access.id" class="ro-access">
                        <header class="ro-access-head">
                            <span class="ro-access-name">{{ access.label }}</span>
                            <span class="chip" :class="healthClass(access)" :title="access.error || ''">{{ healthText(access) }}</span>
                            <button
                                v-if="props.onOpenAccess"
                                class="btn small ro-access-go"
                                @click="props.onOpenAccess(access.id)"
                            >看这一家</button>
                        </header>
                        <dl class="ro-metrics">
                            <div class="ro-metric">
                                <dt>渠道</dt>
                                <dd>{{ fmtInt(access.scale?.channels ?? 0) }}</dd>
                            </div>
                            <div class="ro-metric">
                                <dt>账号</dt>
                                <dd>{{ fmtInt(access.scale?.accounts ?? 0) }}</dd>
                            </div>
                            <div class="ro-metric">
                                <dt>模型</dt>
                                <dd>{{ fmtInt(access.scale?.models ?? 0) }}</dd>
                            </div>
                            <div class="ro-metric">
                                <dt>进行中</dt>
                                <dd>{{ fmtInt(access.runtime?.inflight ?? 0) }}</dd>
                            </div>
                            <div class="ro-metric">
                                <dt>暂停号</dt>
                                <dd>{{ fmtInt(access.runtime?.cooling ?? 0) }}</dd>
                            </div>
                            <div class="ro-metric">
                                <dt>换号锁</dt>
                                <dd>{{ fmtInt(access.runtime?.locked ?? 0) }}</dd>
                            </div>
                            <div class="ro-metric">
                                <dt>今日调用</dt>
                                <dd>{{ access.today ? fmtInt(access.today.requests) : '—' }}</dd>
                            </div>
                            <div class="ro-metric">
                                <dt>成功率</dt>
                                <dd>{{ rateOf(access.today) === null ? '—' : `${rateOf(access.today)}%` }}</dd>
                            </div>
                            <div class="ro-metric">
                                <dt>今日 token</dt>
                                <dd>{{ access.today ? fmtTokenUsage(access.today.totalTokens) : '—' }}</dd>
                            </div>
                            <div class="ro-metric">
                                <dt>最近换号</dt>
                                <dd>{{ fmtInt(access.recentSwitches ?? 0) }}</dd>
                            </div>
                        </dl>
                        <p v-if="access.error" class="ro-access-error">{{ access.error }}</p>
                    </article>
                </div>

                <!-- 跨接入渠道概览 -->
                <section v-for="group in channelGroups" :key="group.accessId" class="channel-section ro-channels">
                    <div class="ro-channels-head">
                        <span class="ro-channels-title">渠道概览</span>
                        <AccessChip :access-id="group.accessId" />
                        <span class="ro-channels-count">{{ group.rows.length }} 个渠道</span>
                    </div>
                    <div class="fit-scroll">
                        <table class="plan-table ro-table">
                            <colgroup>
                                <col style="width: 34%" />
                                <col style="width: 12%" />
                                <col style="width: 12%" />
                                <col style="width: 12%" />
                                <col style="width: 14%" />
                                <col style="width: 16%" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>渠道</th>
                                    <th class="ta-right">账号数</th>
                                    <th class="ta-right">进行中</th>
                                    <th class="ta-right">暂停号</th>
                                    <th>换号锁</th>
                                    <th>渠道退避</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="channel in group.rows" :key="channel.id">
                                    <td>
                                        <div class="ro-channel">
                                            <ProviderLogo :provider="channel.id" :label="providerLabel(channel.id)" :size="18" :radius="5" />
                                            <span class="ro-channel-name" :title="channel.id">{{ providerLabel(channel.id, { withAccess: false }) }}</span>
                                        </div>
                                    </td>
                                    <td class="num ta-right">{{ fmtInt(channel.accounts) }}</td>
                                    <td class="num ta-right">{{ channel.inflight > 0 ? channel.inflight : '—' }}</td>
                                    <td class="num ta-right">{{ channel.cooling > 0 ? channel.cooling : '—' }}</td>
                                    <td>{{ channel.switchLocked ? '锁着' : '—' }}</td>
                                    <td>{{ channel.channelCooling ? '退避中' : '—' }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </section>
            </div>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 15 秒自动刷新</span>
                <span class="footer-note">各家的签到 / 消耗 / 报表去对应接入的总览页看</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 路由中心总览（跨接入）：接入块 + 渠道表 ── */

/* 页面根：作为本页样式的作用域钩子，同时兜住窄屏收缩 */
.ro-page {
    min-width: 0;
}

.ro-skeleton {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
    gap: 12px;
    padding: 14px 16px;
}

.ro-skeleton-card {
    height: 132px;
    border-radius: var(--radius);
    background: #f1f3f8;
}

/* 读取失败提示条：与其它运行观测页同一套（浅红底 + 细边） */
.ro-alert {
    flex: none;
    margin: 8px 16px 0;
    padding: 7px 10px;
    border: 1px solid #fecaca;
    border-radius: var(--radius-sm);
    background: var(--danger-soft);
    color: var(--danger);
    font-size: 12px;
}

/* 空态 / 首轮读不到：占满卡片中段，说明下一步 */
.ro-empty {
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
}

.ro-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 40px;
    height: 40px;
    border: 1px solid var(--line);
    border-radius: 50%;
    background: var(--surface-2);
    color: var(--faint);
}

.ro-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.ro-empty p {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-soft);
}

.ro-empty span {
    font-size: 12px;
    color: var(--muted);
}

/* 页脚说明：单行省略，长文案不把卡片撑出横向滚动 */
.footer-note {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-accesses {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
    gap: 12px;
    padding: 14px 16px 4px;
}

.ro-access {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--panel);
    padding: 12px 14px;
}

.ro-access-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
}

.ro-access-name {
    font-size: 13.5px;
    font-weight: 600;
    color: var(--text);
}

.ro-access-go {
    margin-left: auto;
}

.ro-metrics {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 8px 10px;
    margin: 0;
}

.ro-metric dt {
    font-size: 11px;
    color: var(--faint);
}

.ro-metric dd {
    margin: 1px 0 0;
    font-size: 14px;
    font-weight: 600;
    color: var(--text);
    font-variant-numeric: tabular-nums;
}

.ro-access-error {
    margin: 10px 0 0;
    font-size: 11.5px;
    color: var(--danger);
}

.ro-channels {
    margin: 10px 16px;
}

.ro-channels-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px 6px;
}

.ro-channels-title {
    font-size: 13px;
    font-weight: 600;
}

.ro-channels-count {
    margin-left: auto;
    font-size: 11.5px;
    color: var(--faint);
}

.ro-table {
    width: 100%;
}

.ro-channel {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.ro-channel-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
</style>
