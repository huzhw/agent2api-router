<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import Icon from '../components/Icon.vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import { providerTint } from '../providerTint.js';
import { ensureIcons } from '../icons.js';
import { emptyState, fetchState, forceRefresh } from '../api.js';
import { fmtAmount, fmtClock } from '../format.js';
import { balanceAggregateView } from '../usageReadings.js';

/**
 * 总览页：健康度环形图 + 关键数 + 渠道卡片（logo + 分段条）+ 最近变化。
 * 本页独立刷新：每 30 秒自动拉一次，也可手动点刷新。
 */
const REFRESH_MS = 30000;

const state = ref(emptyState());
const errorText = ref('');
const loading = ref(false);
const updatedAt = ref(0);
let timer = null;

async function load(force = false) {
    loading.value = true;
    try {
        if (force) {
            await forceRefresh();
        }
        const data = await fetchState();
        state.value = data;
        updatedAt.value = Date.now();
        if (data.gateway.ok) {
            errorText.value = '';
        } else {
            errorText.value = `网关不可达：${data.gateway.lastError || '未知错误'}`;
        }
    } catch (error) {
        errorText.value = `接口请求失败：${error.message}`;
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    load();
    // 渠道 logo 与账号页共用同一份缓存，只拉一次
    ensureIcons();
    timer = setInterval(() => load(false), REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

const summary = computed(() => state.value.summary);

/** 能力位未声明的模型：网关遇到带工具的请求会直接跳过它们 */
const capabilityWarnings = computed(() => state.value.capabilityWarnings ?? []);

/** 提示文案里的前几条（最多 3 条，其余归入「等」） */
const capabilityWarningPreview = computed(() => {
    const items = capabilityWarnings.value;
    const head = items.slice(0, 3).map(item => `${item.provider}/${item.model}`).join('、');
    if (items.length > 3) {
        return `${head} 等`;
    }
    return head;
});

/** 自动补挂失败：缺口本会自动补齐，只有写网关失败才在这里亮出来 */
const rebindFailures = computed(() => state.value.rebindFailures ?? []);

/** 死成员：已从渠道模型清单消失、正在倒计时的池成员 */
const poolDeadMembers = computed(() => state.value.poolDeadMembers ?? []);

/** 倒计时预览：渠道/模型 缺 1/2 次，最多 3 条其余归「等」 */
const poolDeadMembersPreview = computed(() => {
    const items = poolDeadMembers.value;
    const head = items.slice(0, 3).map(item => `${item.provider}/${item.model} 已缺 ${item.count}/${item.threshold} 次`).join('、');
    if (items.length > 3) {
        return `${head} 等`;
    }
    return head;
});

const RING_RADIUS = 52;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * 环形图分段：可用（绿）/ 受限（琥珀）/ 其他（灰）。
 */
const donutSegments = computed(() => {
    const s = summary.value;
    const total = Math.max(s.accounts, 1);
    const raw = [
        { key: 'ok', value: s.ok, color: '#22c55e' },
        { key: 'limited', value: s.limited, color: '#f59e0b' },
        { key: 'other', value: s.relogin + s.expired + s.disabled, color: '#cbd5e1' }
    ];
    let offset = 0;
    return raw.map(segment => {
        const length = (segment.value / total) * RING_CIRCUMFERENCE;
        const item = {
            ...segment,
            dashArray: `${length} ${RING_CIRCUMFERENCE - length}`,
            dashOffset: -offset
        };
        offset += length;
        return item;
    });
});

const availableRate = computed(() => {
    const s = summary.value;
    if (!s.accounts) {
        return 0;
    }
    return Math.round((s.ok / s.accounts) * 100);
});

function barSegments(counts) {
    const total = Math.max(counts.total, 1);
    const raw = [
        { key: 'ok', value: counts.ok, color: '#22c55e' },
        { key: 'limited', value: counts.limited, color: '#f59e0b' },
        { key: 'risk', value: counts.relogin + counts.expired, color: '#ef4444' },
        { key: 'disabled', value: counts.disabled, color: '#cbd5e1' }
    ];
    return raw
        .filter(segment => segment.value > 0)
        .map(segment => ({
            ...segment,
            width: `${(segment.value / total) * 100}%`
        }));
}

const statCards = computed(() => {
    const s = summary.value;
    return [
        { key: 'accounts', label: '账号总数', value: s.accounts, hint: `启用 ${s.enabledState} · 禁用 ${s.disabledState}`, icon: 'channels', tone: 'indigo' },
        { key: 'ok', label: '可用', value: s.ok, hint: '无暂停、无重登、未到期', icon: 'overview', tone: 'green' },
        { key: 'limited', label: '受限 / 暂停', value: s.limited, hint: '余额不足或正在暂停', icon: 'policy', tone: 'amber' },
        { key: 'risk', label: '重登 / 到期 / 停用', value: s.relogin + s.expired + s.disabled, hint: `重登 ${s.relogin} · 到期 ${s.expired} · 停用 ${s.disabled}`, icon: 'flow', tone: 'slate' }
    ];
});

/**
 * 渠道卡片数据：渠道本体 + 右上角余额读数。
 * - 绝对值型：直接写合计数值（单位收进悬停）；
 * - 百分比型：N 个号的剩余比例加起来 ÷ N，写平均值；
 * - 没有读数：写「—」。
 * 口径与账号明细分组带共用（usageReadings.balanceAggregateView）。
 */
const channelCards = computed(() => state.value.channels.map(channel => {
    const balance = channel.balance;
    const view = balanceAggregateView(balance);
    if (balance && balance.mode === 'additive') {
        return {
            ...channel,
            balanceTotal: {
                text: view.value,
                muted: view.muted,
                // 卡片上不写单位，单位放进悬停说明
                title: view.unit ? `${view.title} · 单位 ${view.unit}` : view.title
            }
        };
    }
    if (balance && balance.mode === 'ratio') {
        const average = balance.percentAvg;
        const hasAverage = typeof average === 'number' && Number.isFinite(average);
        return {
            ...channel,
            balanceTotal: {
                text: hasAverage ? `${fmtAmount(average)}%` : '—',
                muted: !hasAverage,
                title: hasAverage
                    ? `剩余比例平均 ${fmtAmount(average)}%（${balance.percentCount} 个账号的百分比加起来 ÷ ${balance.percentCount}）`
                    : '没有可用的百分比读数'
            }
        };
    }
    return {
        ...channel,
        balanceTotal: { text: '—', muted: true, title: view.title }
    };
}));
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="acct-toolbar-note">账号健康度、渠道分布与最近变化</span>
                <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                <div class="acct-toolbar-actions">
                    <button class="btn small" :disabled="loading" title="重读 router 本地快照，不访问网关" @click="load(false)">刷新</button>
                    <button class="btn small" :disabled="loading" title="立即回 Agent2API 网关重拉账号 / 模型 / 渠道，再重读页面" @click="load(true)">同步</button>
                </div>
            </div>
            <div v-if="errorText" class="banner error acct-banner">{{ errorText }}</div>
            <div v-if="capabilityWarnings.length > 0" class="plan-notice danger">
                有 {{ capabilityWarnings.length }} 个模型没声明工具调用能力（{{ capabilityWarningPreview }}），
                带工具的请求会被网关直接跳过。去「模型清单列表」对应渠道里补上工具调用能力就能恢复。
            </div>
            <div v-if="rebindFailures.length > 0" class="plan-notice danger">
                自动补挂失败（{{ rebindFailures.map(item => `${item.provider}/${item.model}：${item.error}`).join('；') }}），
                每轮账号同步会自动重试；持续失败去「能力档位」把该模型移出再重新添加。
            </div>
            <div v-if="poolDeadMembers.length > 0" class="plan-notice danger">
                有 {{ poolDeadMembers.length }} 个池成员已从渠道模型清单消失（{{ poolDeadMembersPreview }}），
                连续缺席到阈值会自动移出并清掉它的单号通道；在「能力档位」重新加回该模型即取消倒计时。
            </div>

            <div class="ov-body">
                <div class="hero-grid">
                    <div class="hero-card">
                        <div class="donut-wrap">
                            <svg class="donut" viewBox="0 0 120 120">
                                <circle
                                    class="donut-track"
                                    cx="60"
                                    cy="60"
                                    :r="RING_RADIUS"
                                />
                                <circle
                                    v-for="segment in donutSegments"
                                    :key="segment.key"
                                    class="donut-seg"
                                    cx="60"
                                    cy="60"
                                    :r="RING_RADIUS"
                                    :stroke="segment.color"
                                    :stroke-dasharray="segment.dashArray"
                                    :stroke-dashoffset="segment.dashOffset"
                                />
                            </svg>
                            <div class="donut-center">
                                <div class="donut-value">{{ availableRate }}<span>%</span></div>
                                <div class="donut-label">可用率</div>
                            </div>
                        </div>
                        <div class="hero-info">
                            <div class="hero-title">账号健康度</div>
                            <div class="hero-sub">{{ summary.ok }} / {{ summary.accounts }} 个账号可用</div>
                            <div class="hero-legend">
                                <span class="legend-item"><i class="legend-dot ok"></i>可用 {{ summary.ok }}</span>
                                <span class="legend-item"><i class="legend-dot warn"></i>受限 {{ summary.limited }}</span>
                                <span class="legend-item"><i class="legend-dot danger"></i>重登/到期 {{ summary.relogin + summary.expired }}</span>
                                <span class="legend-item"><i class="legend-dot muted"></i>停用 {{ summary.disabled }}</span>
                            </div>
                        </div>
                    </div>
                    <div class="stat-grid compact">
                        <div v-for="card in statCards" :key="card.key" class="stat-card">
                            <div class="stat-top">
                                <span class="stat-icon" :class="`tone-${card.tone}`">
                                    <Icon :name="card.icon" />
                                </span>
                                <span class="stat-label">{{ card.label }}</span>
                            </div>
                            <div class="stat-value">{{ card.value }}</div>
                            <div class="stat-hint">{{ card.hint }}</div>
                        </div>
                    </div>
                </div>

                <div class="section-title">渠道概览</div>
                <div class="channel-grid">
                    <div
                        v-for="channel in channelCards"
                        :key="channel.id"
                        class="channel-card"
                        :style="providerTint(channel.id)"
                    >
                        <div class="channel-head">
                            <div class="channel-head-left">
                                <ProviderLogo :provider="channel.id" :label="channel.label" :size="28" :radius="8" />
                                <div>
                                    <div class="channel-name">{{ channel.label }}</div>
                                    <div class="channel-id">{{ channel.id }} · {{ channel.counts.total }} 个账号</div>
                                </div>
                            </div>
                            <div
                                class="channel-total"
                                :class="{ muted: channel.balanceTotal.muted }"
                                :title="channel.balanceTotal.title"
                            >
                                <b class="v">{{ channel.balanceTotal.text }}</b>
                            </div>
                        </div>
                        <div class="channel-bar">
                            <span
                                v-for="segment in barSegments(channel.counts)"
                                :key="segment.key"
                                :style="{ width: segment.width, background: segment.color }"
                            ></span>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status ok"><i class="chip-dot"></i>可用 {{ channel.counts.ok }}</span>
                            <span v-if="channel.counts.limited" class="chip status warn"><i class="chip-dot"></i>受限 {{ channel.counts.limited }}</span>
                            <span v-if="channel.counts.relogin" class="chip status warn"><i class="chip-dot"></i>重登 {{ channel.counts.relogin }}</span>
                            <span v-if="channel.counts.expired" class="chip status danger"><i class="chip-dot"></i>到期 {{ channel.counts.expired }}</span>
                            <span v-if="channel.counts.disabled" class="chip status muted"><i class="chip-dot"></i>停用 {{ channel.counts.disabled }}</span>
                        </div>
                    </div>
                </div>

                <template v-if="state.recentChanges.length > 0">
                    <div class="section-title">最近变化</div>
                    <div class="change-list">
                        <div v-for="(item, index) in state.recentChanges" :key="index" class="change-item">
                            <span class="change-time">{{ fmtClock(item.ts) }}</span>
                            <span>{{ item.text }}</span>
                        </div>
                    </div>
                </template>
            </div>
        </section>
    </div>
</template>