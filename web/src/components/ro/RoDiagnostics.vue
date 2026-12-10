<script setup>
import { computed } from 'vue';
import ProviderLogo from '../ProviderLogo.vue';
import { fmtDuration, fmtInt } from '../../format.js';
import { maskAccountName } from '../../mask.js';
import { providerLabel } from '../../composables/useChannelMeta.js';
import { lockTypeOf } from '../../../../shared/lockTypes.js';
import { describeReason } from '../../../../shared/switchReasons.js';
import { fmtMs, shortProviderOf } from './roFormat.js';

/**
 * 链路下方那条诊断带：渠道热力 / 惩罚与冷却 / 选路决策 / 实测表现。
 *
 * 四块常驻平铺（大屏不折叠）：每块一张小表，列宽百分比、行数按块高截断，
 * 完整清单去对应专页。哪块有异常，块头带一枚红点提示。
 *
 * 惩罚倒计时靠 updatedAt 做响应式依赖：外壳每 5 秒换一次这个值，
 * 剩余时间才跟着重算（照搬改造前 RouterOverview.vue 的 `void updatedAt.value` 写法）。
 */
const props = defineProps({
    /** 运行态：渠道在飞 / 暂停 / 锁 / 退避 */
    status: { type: Object, default: null },
    /** GET /api/router/locks：本侧各类锁 + 网关侧受限 */
    locks: { type: Array, default: () => [] },
    /** 最近 100 条换号流水（取第一条的决策快照） */
    switches: { type: Array, default: () => [] },
    /** GET /api/router/metrics：实测首字 / 成功率 / 失败分级 */
    metrics: { type: Object, default: null },
    /** monitor：取今日换号总数（胶囊文案） */
    monitor: { type: Object, default: null },
    /** 本轮读数时刻：只做响应式依赖，让倒计时每轮重算 */
    updatedAt: { type: Number, default: 0 }
});

const HEAT_ROWS = 4;
const LOCK_ROWS = 3;
const CANDIDATE_ROWS = 3;
const METRIC_ROWS = 3;

// ── 渠道热力 ────────────────────────────────────────────────

/** 此刻有动静的渠道：处理中 / 暂停 / 换号锁 / 渠道退避，任一命中才上榜 */
const heatRows = computed(() => {
    const rows = props.status?.channels ?? [];
    return rows
        .filter(channel => Number(channel.inFlight) > 0
            || (channel.cooldowns ?? []).length > 0
            || channel.switchLocked === true
            || channel.channelCooling === true)
        .sort((left, right) => {
            const leftWeight = (Number(left.inFlight) || 0) + (left.channelCooling ? 5 : 0);
            const rightWeight = (Number(right.inFlight) || 0) + (right.channelCooling ? 5 : 0);
            if (leftWeight !== rightWeight) {
                return rightWeight - leftWeight;
            }
            return String(left.provider).localeCompare(String(right.provider), 'zh');
        });
});

const totalChannels = computed(() => (props.status?.channels ?? []).length);
const idleChannels = computed(() => Math.max(0, totalChannels.value - heatRows.value.length));
const heatShown = computed(() => heatRows.value.slice(0, HEAT_ROWS));

/** 渠道热力异常：有渠道在退避 */
const heatAlert = computed(() => heatRows.value.some(channel => channel.channelCooling === true));

// ── 惩罚与冷却 ──────────────────────────────────────────────

const lockGroups = computed(() => {
    const map = new Map();
    for (const lock of props.locks) {
        const def = lockTypeOf(lock.type);
        const bucket = map.get(def.key) ?? { key: def.key, label: def.label, tone: def.tone, hint: def.hint, count: 0 };
        bucket.count += 1;
        map.set(def.key, bucket);
    }
    return [...map.values()].sort((left, right) => right.count - left.count);
});

/**
 * 锁明细：读一次 updatedAt 让它成为依赖，倒计时才会随轮询走。
 */
const lockRows = computed(() => {
    void props.updatedAt;
    const now = Date.now();
    return props.locks.slice(0, LOCK_ROWS).map(lock => {
        const def = lockTypeOf(lock.type);
        const until = Number(lock.until);
        let remain = '—';
        if (Number.isFinite(until) && until > 0) {
            remain = until > now ? fmtDuration(until - now) : '已到期';
        }
        return {
            key: `${lock.type}-${lock.provider}-${lock.accountId ?? ''}-${lock.model ?? ''}`,
            type: def.label,
            tone: def.tone,
            channel: providerLabel(lock.provider ?? '', { withAccess: false }),
            account: lock.accountName ? maskAccountName(lock.accountName) : '',
            model: String(lock.model ?? ''),
            reason: String(lock.reason ?? ''),
            remain
        };
    });
});

const lockTotal = computed(() => props.locks.length);

/** 惩罚异常：只有「真挡住服务」的类型（danger 档）才亮红点；
 *  换号锁 / 条目排除这类常在的软锁不算异常，否则红点永远亮着，等于没告警。 */
const lockAlert = computed(() => lockGroups.value.some(group => group.tone === 'danger'));

// ── 选路决策 ────────────────────────────────────────────────

/** 最近一次换号的决策快照：换号流水是「新 → 旧」，取第一条 */
const lastDecision = computed(() => {
    const event = props.switches[0];
    if (!event || !event.decision) {
        return null;
    }
    return event;
});

/** 决策头行：换到哪个渠道的哪个模型 + 为什么换 */
const decisionHead = computed(() => {
    const event = lastDecision.value;
    if (!event) {
        return null;
    }
    const text = String(event?.reasonText ?? '').trim();
    return {
        channel: providerLabel(event.provider ?? '', { withAccess: false }),
        provider: String(event.provider ?? ''),
        model: String(event.toModel ?? ''),
        reason: text || describeReason(String(event?.reason ?? '')),
        // attempt 是 0 起的尝试序号，页面上按「第几次」说
        attempt: (Number(event.attempt) || 0) + 1
    };
});

/** 候选对比：快照里取前几名，给顺位 / 实测健康分 / 成本 */
const decisionCandidates = computed(() => {
    const list = lastDecision.value?.decision?.candidates ?? [];
    return list.slice(0, CANDIDATE_ROWS).map(item => ({
        provider: item.provider,
        label: shortProviderOf(item.provider),
        model: String(item.model ?? ''),
        tier: item.tier === null || item.tier === undefined ? '—' : item.tier,
        observed: item.observed === null || item.observed === undefined ? '—' : item.observed,
        cost: item.cost === null || item.cost === undefined ? '未定价' : `${item.cost}`,
        picked: item.picked === true
    }));
});

/** 被排除的渠道按原因合并，取条数最多的两条 */
const decisionRejects = computed(() => {
    const rejected = lastDecision.value?.decision?.rejected ?? [];
    const map = new Map();
    for (const item of rejected) {
        const code = String(item?.reason ?? 'unknown');
        const bucket = map.get(code) ?? { code, text: describeReason(code), count: 0 };
        bucket.count += 1;
        map.set(code, bucket);
    }
    return [...map.values()].sort((left, right) => right.count - left.count).slice(0, 2);
});

/** 选路不算异常：每次换号都会有被排除的条目（正常竞争），
 *  只有当「一个候选都没有」时才说明渠道全挂，才亮红点。 */
const decisionAlert = computed(() => {
    if (!decisionHead.value) {
        return false;
    }
    return decisionCandidates.value.length === 0;
});

// ── 实测表现 ────────────────────────────────────────────────

/**
 * 最差的几条「渠道 × 模型」：按成功率升序，成功率相同看首字。
 * 快照里没有健康分本体（后端按半衰期窗口算），这里只摆原始读数。
 */
const metricWorst = computed(() => {
    const entries = props.metrics?.entries ?? [];
    const list = entries
        .filter(item => Number(item.samples) > 0)
        .sort((left, right) => {
            const leftRate = left.successRate === null ? 1 : Number(left.successRate);
            const rightRate = right.successRate === null ? 1 : Number(right.successRate);
            if (leftRate !== rightRate) {
                return leftRate - rightRate;
            }
            return (Number(right.ttftMs) || 0) - (Number(left.ttftMs) || 0);
        });
    return list.slice(0, METRIC_ROWS).map(item => {
        const fail429 = Number(item.fail429) || 0;
        const fail403 = Number(item.fail403) || 0;
        const fail5xx = Number(item.fail5xx) || 0;
        // 主要失败来源：三类占比里最大的那个（都不到 1% 就不写，避免噪声）
        let mainFail = '';
        const top = Math.max(fail429, fail403, fail5xx);
        if (top >= 0.01) {
            if (top === fail429) {
                mainFail = `429 ${Math.round(fail429 * 100)}%`;
            } else if (top === fail403) {
                mainFail = `403 ${Math.round(fail403 * 100)}%`;
            } else {
                mainFail = `5xx ${Math.round(fail5xx * 100)}%`;
            }
        }
        return {
            key: `${item.provider}-${item.model}`,
            label: shortProviderOf(item.provider),
            model: String(item.model ?? ''),
            rate: item.successRate === null ? '—' : `${Math.round(Number(item.successRate) * 100)}%`,
            rateValue: item.successRate === null ? null : Number(item.successRate),
            ttft: item.ttftMs === null ? '—' : fmtMs(item.ttftMs),
            mainFail
        };
    });
});

/** 实测头行：全局中位首字 + 条目数 */
const metricHead = computed(() => {
    const info = props.metrics?.info;
    if (!info) {
        return null;
    }
    return {
        medianTtft: info.medianTtftMs === null || info.medianTtftMs === undefined ? '—' : fmtMs(info.medianTtftMs),
        error: String(info.lastError ?? '')
    };
});

/** 最差成功率（胶囊上写） */
const worstRate = computed(() => {
    const rows = metricWorst.value.filter(item => item.rateValue !== null);
    if (rows.length === 0) {
        return null;
    }
    return Math.round(Math.min(...rows.map(item => item.rateValue)) * 100);
});

/** 实测异常：最差成功率低于 90% */
const metricAlert = computed(() => worstRate.value !== null && worstRate.value < 90);

// ── 收起态胶囊 ──────────────────────────────────────────────

/** 任一块有异常：整段左侧竖条转红（块头另有单块红点） */
const anyAlert = computed(() => heatAlert.value || lockAlert.value || decisionAlert.value || metricAlert.value);
</script>

<template>
    <section class="ro-diag" :class="{ 'has-alert': anyAlert }">
        <div class="ro-diag-body">
            <!-- 渠道热力 -->
            <div class="ro-diag-card">
                <div class="ro-diag-card-head">
                    <i v-if="heatAlert" class="ro-diag-flag"></i>
                    <span>渠道热力</span>
                    <span class="ro-diag-card-note">{{ heatRows.length }}/{{ totalChannels }}</span>
                    <a class="ro-diag-link" href="#route/live">实时状态</a>
                </div>
                <ul class="ro-diag-list">
                    <li v-for="channel in heatShown" :key="channel.provider">
                        <ProviderLogo :provider="channel.provider" :label="providerLabel(channel.provider, { withAccess: false })" :size="12" :radius="3" />
                        <span class="ro-diag-name" :title="channel.provider">{{ shortProviderOf(channel.provider) }}</span>
                        <span class="ro-diag-mono">{{ channel.activeAccountName ? maskAccountName(channel.activeAccountName) : '—' }}</span>
                        <b v-if="channel.inFlight > 0" class="ro-diag-num">{{ fmtInt(channel.inFlight) }}</b>
                        <span v-if="channel.channelCooling" class="ro-diag-bad">退避</span>
                        <span v-else-if="channel.switchLocked" class="ro-diag-soft">锁着</span>
                    </li>
                    <li v-if="heatShown.length === 0" class="ro-diag-empty">此刻没有渠道在干活</li>
                </ul>
            </div>

            <!-- 惩罚与冷却 -->
            <div class="ro-diag-card">
                <div class="ro-diag-card-head">
                    <i v-if="lockAlert" class="ro-diag-flag"></i>
                    <span>惩罚与冷却</span>
                    <span class="ro-diag-card-note">{{ fmtInt(lockTotal) }} 条</span>
                    <a class="ro-diag-link" href="#route/locks">锁与冷却</a>
                </div>
                <ul class="ro-diag-list">
                    <li v-for="row in lockRows" :key="row.key" :title="row.reason">
                        <span class="ro-diag-name" :class="`tone-${row.tone}`">{{ row.type }}</span>
                        <span class="ro-diag-mono">{{ row.channel }}<template v-if="row.account"> / {{ row.account }}</template></span>
                        <span class="ro-diag-soft">{{ row.remain }}</span>
                    </li>
                    <li v-if="lockRows.length === 0" class="ro-diag-empty">此刻没有被罚的号或渠道</li>
                </ul>
                <div v-if="lockGroups.length > 0" class="ro-diag-tags">
                    <span v-for="group in lockGroups" :key="group.key" :class="`tone-${group.tone}`" :title="group.hint">
                        {{ group.label }} <b>{{ group.count }}</b>
                    </span>
                </div>
            </div>

            <!-- 选路决策 -->
            <div class="ro-diag-card">
                <div class="ro-diag-card-head">
                    <i v-if="decisionAlert" class="ro-diag-flag"></i>
                    <span>选路决策</span>
                    <span class="ro-diag-card-note">{{ decisionHead ? `第 ${decisionHead.attempt} 次尝试` : '今天没换号' }}</span>
                    <a class="ro-diag-link" href="#route/switchlog">换号监控</a>
                </div>
                <template v-if="decisionHead">
                    <div class="ro-diag-lead">
                        <span class="ro-diag-lead-name">{{ decisionHead.channel }}</span>
                        <span class="ro-diag-lead-model" :title="decisionHead.model">{{ decisionHead.model || '—' }}</span>
                        <span class="ro-diag-lead-reason" :title="decisionHead.reason">{{ decisionHead.reason }}</span>
                    </div>
                    <ul class="ro-diag-list">
                        <li v-for="item in decisionCandidates" :key="`${item.provider}-${item.model}`" :class="{ 'is-picked': item.picked }">
                            <span class="ro-diag-name">{{ item.label }}</span>
                            <span class="ro-diag-mono">{{ item.model }}</span>
                            <b class="ro-diag-num">{{ item.observed }}</b>
                            <span class="ro-diag-soft">{{ item.cost }}</span>
                        </li>
                    </ul>
                    <div v-if="decisionRejects.length > 0" class="ro-diag-rejects">
                        没进候选：<span v-for="item in decisionRejects" :key="item.code" :title="item.text">{{ item.text }} {{ item.count }}</span>
                    </div>
                </template>
                <div v-else class="ro-diag-empty">今天还没换过号</div>
            </div>

            <!-- 实测表现 -->
            <div class="ro-diag-card">
                <div class="ro-diag-card-head">
                    <i v-if="metricAlert" class="ro-diag-flag"></i>
                    <span>实测表现</span>
                    <span class="ro-diag-card-note">{{ metricHead ? `中位首字 ${metricHead.medianTtft}` : '读数没到' }}</span>
                    <a class="ro-diag-link" href="#route/ranking">调度排名</a>
                </div>
                <ul class="ro-diag-list">
                    <li v-for="row in metricWorst" :key="row.key">
                        <span class="ro-diag-name">{{ row.label }}</span>
                        <span class="ro-diag-mono">{{ row.model }}</span>
                        <b class="ro-diag-num" :class="{ 'is-danger': row.rateValue !== null && row.rateValue < 0.9 }">{{ row.rate }}</b>
                        <span class="ro-diag-soft">{{ row.ttft }}</span>
                        <span v-if="row.mainFail" class="ro-diag-soft">{{ row.mainFail }}</span>
                    </li>
                    <li v-if="metricWorst.length === 0" class="ro-diag-empty">
                        {{ metricHead?.error ? `实测没读到：${metricHead.error}` : '还没有实测样本' }}
                    </li>
                </ul>
            </div>
        </div>
    </section>
</template>

<style scoped>
.ro-diag {
    display: flex;
    flex-direction: column;
    flex: 0 0 auto;
    border-top: 1px solid var(--ro-line);
    background: var(--ro-panel);
}

/* 四块一行：大屏不折叠，每块一条紧凑列表 */
.ro-diag-body {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 8px;
    padding: 8px 14px 10px;
}

.ro-diag-card {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    padding: 7px 10px 8px;
    border: 1px solid var(--ro-line);
    border-radius: 8px;
    background: var(--ro-panel-2);
}

.ro-diag-card-head {
    display: flex;
    align-items: baseline;
    gap: 5px;
    font-size: 12.5px;
    font-weight: 650;
    color: var(--ro-text-soft);
}

.ro-diag-flag {
    flex: 0 0 auto;
    width: 5px;
    height: 5px;
    margin-right: -1px;
    border-radius: 50%;
    background: var(--ro-danger);
}

.ro-diag-card-note {
    font-size: 11px;
    font-weight: 400;
    color: var(--ro-faint);
}

.ro-diag-link {
    margin-left: auto;
    color: var(--ro-brand);
    font-size: 11px;
    font-weight: 400;
    text-decoration: none;
}

.ro-diag-link:hover {
    text-decoration: underline;
}

/* 紧凑列表：一行一条，名称 / 明细 / 读数三段对齐 */
.ro-diag-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.ro-diag-list li {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    padding: 2px 0;
    font-size: 11.5px;
    color: var(--ro-text-soft);
}

.ro-diag-list li.is-picked {
    color: var(--ro-brand);
    font-weight: 600;
}

.ro-diag-name {
    flex: 0 0 auto;
    max-width: 42%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-diag-mono {
    overflow: hidden;
    flex: 1 1 auto;
    min-width: 0;
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--ro-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

.ro-diag-num {
    flex: 0 0 auto;
    margin-left: auto;
    font-family: var(--font-mono);
    font-size: 12px;
    font-weight: 650;
    color: var(--ro-text);
    font-variant-numeric: tabular-nums;
}

.ro-diag-soft {
    flex: 0 0 auto;
    font-size: 11px;
    color: var(--ro-faint);
    white-space: nowrap;
}

.ro-diag-bad {
    flex: 0 0 auto;
    margin-left: auto;
    padding: 0 5px;
    border-radius: 99px;
    background: var(--ro-danger-soft);
    color: var(--ro-danger);
    font-size: 10.5px;
}

.ro-diag-empty {
    padding: 4px 0;
    font-size: 11px;
    color: var(--ro-faint);
}

.tone-danger {
    color: var(--ro-danger);
}

.tone-warn {
    color: var(--ro-warn);
}

.tone-info {
    color: var(--ro-info);
}

.tone-muted {
    color: var(--ro-muted);
}

/* 类型胶囊 */
.ro-diag-tags {
    display: flex;
    gap: 4px;
    flex-wrap: wrap;
    padding-top: 2px;
    border-top: 1px solid var(--ro-line);
}

.ro-diag-tags span {
    font-size: 10.5px;
    color: var(--ro-muted);
}

.ro-diag-tags b {
    font-family: var(--font-mono);
    font-weight: 600;
}

/* 决策头行 */
.ro-diag-lead {
    display: flex;
    align-items: baseline;
    gap: 5px;
    min-width: 0;
    padding-bottom: 2px;
    border-bottom: 1px solid var(--ro-line);
    font-size: 11.5px;
}

.ro-diag-lead-name {
    flex: 0 0 auto;
    color: var(--ro-text);
}

.ro-diag-lead-model {
    overflow: hidden;
    flex: 1 1 auto;
    min-width: 0;
    font-family: var(--font-mono);
    color: var(--ro-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-diag-lead-reason {
    overflow: hidden;
    flex: 0 0 auto;
    max-width: 42%;
    color: var(--ro-warn);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-diag-rejects {
    font-size: 10.5px;
    color: var(--ro-faint);
}

.ro-diag-rejects span {
    margin-left: 5px;
    color: var(--ro-muted);
}

/* 窄屏：四块改 2×2 */
@media (max-width: 1440px) {
    .ro-diag-body {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}

@media (max-width: 900px) {
    .ro-diag-body {
        grid-template-columns: minmax(0, 1fr);
    }
}
</style>
