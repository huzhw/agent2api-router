<script setup>
import { computed } from 'vue';
import { fmtInt, fmtTokensZh } from '../../format.js';
import { accessLabelOf } from '../../composables/useChannelMeta.js';
import { useCountUp, useBarStagger } from './useRoMotion.js';
import { rateOf, shortProviderOf } from './roFormat.js';

/**
 * 段 1 · 今日用量。
 *
 * 一块答一个问题：今天跑了多少、跑得好不好。四层：
 * 1. KPI 行（五个主读数）——数字变化时滚动，读数不闪；
 * 2. 分钟柱（近 60 分钟）——整组平移才重放升起，读数刷新不抖；
 * 3. 按接入行——分项读数与 KPI 同一份流水（monitor.byAccess），合计恒等于今日请求；
 * 4. 结构条——Top 渠道 / 模型 / 失败，把原「今日 Top」三个页签收编成三列。
 *
 * 口径红线：today.tokens 是 tokens（不是 totalTokens）；没有数据写「—」，不写 0。
 */
const props = defineProps({
    /** GET /api/router/monitor：今日统计、分钟桶、各接入分账、Top 榜 */
    monitor: { type: Object, default: null },
    /** monitor.today 的同一份对象（外壳传进来，缺了就回落 monitor.today） */
    today: { type: Object, default: null },
    /** GET /api/router/overview-router 的 accesses：只取健康与处理中 */
    accesses: { type: Array, default: () => [] },
    /** 本轮读数时刻：只做响应式依赖（分钟柱 / 处理中随它重算） */
    updatedAt: { type: Number, default: 0 }
});

/** 今日读数：双保险，外壳传的与 monitor 自带的是同一个对象 */
const todayData = computed(() => props.today ?? props.monitor?.today ?? null);

const latency = computed(() => props.monitor?.latency ?? {});
const minutes = computed(() => (Array.isArray(props.monitor?.minutes) ? props.monitor.minutes : []));

/** 近 1 分钟请求数（分钟桶最后一根）；没有桶回 null */
const lastMinute = computed(() => {
    const rows = minutes.value;
    if (rows.length === 0) {
        return null;
    }
    return Number(rows[rows.length - 1].requests) || 0;
});

/** 今日换号主因文案 */
const topSwitchReason = computed(() => {
    const reasons = props.monitor?.switches?.reasons ?? [];
    if (reasons.length === 0) {
        return '';
    }
    return `${reasons[0].text} ${reasons[0].count}`;
});

const successRate = computed(() => rateOf(todayData.value));

/**
 * 五个 KPI 的滚动读数。
 * 非数字（null）时 useCountUp 直接显示「—」，不插值成 0。
 */
const requestRoll = useCountUp(computed(() => Number(todayData.value?.requests)));
const rateRoll = useCountUp(computed(() => (
    successRate.value === null ? Number.NaN : successRate.value
)));
const tokenRoll = useCountUp(computed(() => Number(todayData.value?.tokens)), { decimals: 0 });

/**
 * KPI 卡片定义：值用滚动文本，单位与副读数各自拼。
 * token 与首字 P95 不做滚动——它们是量级换算值（3.4亿 / 1.8s），插值反而更难读，
 * 所以这两张卡直接用终值，只有纯计数滚动。
 */
/**
 * 三个主读数（最关心的三件事）：今天跑了多少、跑得成不成、烧了多少 token。
 * 首字延迟与换号不再占主位：首字在实测表现里有，换号在链路标题里有。
 */
const kpis = computed(() => {
    const data = todayData.value;
    const rate = successRate.value;
    return [
        {
            key: 'requests',
            label: '今日请求',
            value: requestRoll.text.value,
            note: lastMinute.value === null ? '近 1 分钟 —' : `近 1 分钟 ${fmtInt(lastMinute.value)}`,
            tone: ''
        },
        {
            key: 'rate',
            label: '成功率',
            value: rate === null ? '—' : `${rateRoll.text.value}%`,
            note: data ? `成功 ${fmtInt(data.ok)} · 失败 ${fmtInt(data.fail)}` : '今日还没有请求',
            tone: rate !== null && rate < 95 ? 'warn' : ''
        },
        {
            key: 'tokens',
            label: '今日 Token',
            value: data ? fmtTokensZh(data.tokens) : '—',
            note: '按请求最终结果累计',
            tone: ''
        }
    ];
});

/** 分钟柱：key 用分钟时间戳，整组平移一轮才重放升起 */
const { bars, generation } = useBarStagger(minutes, item => String(item.ts));

/** 柱高百分比：按本组峰值归一；0 请求的柱留 2% 底（看得出有这根柱，但不当成有流量） */
const barMax = computed(() => Math.max(1, ...minutes.value.map(item => Number(item.requests) || 0)));

function barHeight(item) {
    const value = Number(item.requests) || 0;
    const percent = Math.round((value / barMax.value) * 100);
    return `${Math.max(value > 0 ? 8 : 2, percent)}%`;
}

/** 分钟柱悬停：时刻 + 次数 + 成功失败 */
function barTitle(item) {
    const at = new Date(Number(item.ts));
    const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
    return `${clock} · ${fmtInt(item.requests)} 次 · 成功 ${fmtInt(item.ok)} / 失败 ${fmtInt(item.fail)}`;
}

/** 按接入行：只读 monitor.byAccess（与 KPI 同一份流水），健康与处理中另取 overview */
const accessRows = computed(() => {
    const byAccess = Array.isArray(props.monitor?.byAccess) ? props.monitor.byAccess : [];
    const known = new Map();
    for (const item of props.accesses) {
        known.set(String(item.id), item);
    }
    const ids = new Set([...known.keys(), ...byAccess.map(item => String(item.accessId))]);
    const rows = [];
    for (const id of ids) {
        const stat = byAccess.find(item => String(item.accessId) === id) ?? null;
        const access = known.get(id) ?? null;
        rows.push({
            id,
            label: accessLabelOf(id),
            today: stat,
            inflight: Number(access?.runtime?.inflight) || 0,
            healthOk: access?.enabled === true && access?.health?.ok === true,
            healthDetail: String(access?.error || access?.health?.detail || '')
        });
    }
    // 有今日读数的排前面，再按请求数倒序
    return rows.sort((left, right) => {
        const leftCount = Number(left.today?.requests) || 0;
        const rightCount = Number(right.today?.requests) || 0;
        return rightCount - leftCount;
    });
});

/** 结构条：Top 3 渠道 / 模型 / 失败 */
const topChannels = computed(() => (props.monitor?.byChannel ?? []).slice(0, 3));
const topModels = computed(() => (props.monitor?.byModel ?? []).slice(0, 3));
const topFails = computed(() => (props.monitor?.failKinds ?? []).slice(0, 3));

/** 统计只覆盖部分文件时的提示（流水文件超限被跳过） */
const partial = computed(() => props.monitor?.partial === true);
</script>

<template>
    <section class="ro-usage">
        <div class="ro-usage-head">
            <h2 class="ro-band-title">今日用量</h2>
            <span v-if="partial" class="ro-tag warn" title="流水文件超过读取上限，统计只覆盖部分文件">统计只覆盖部分文件</span>
            <span class="ro-band-hint">按请求最终结果计</span>
        </div>

        <div class="ro-usage-body">
            <!-- 第一行：三个主读数 + 分钟柱（柱子吃掉右侧宽度，不留空档） -->
            <div class="ro-usage-top">
                <div class="ro-kpi-strip">
                    <article v-for="card in kpis" :key="card.key" class="ro-kpi" :class="card.tone ? `is-${card.tone}` : ''">
                        <span class="ro-kpi-label">{{ card.label }}</span>
                        <strong class="ro-kpi-value">{{ card.value }}</strong>
                        <span class="ro-kpi-note" :title="card.note">{{ card.note }}</span>
                    </article>
                </div>
                <div class="ro-spark-card">
                    <div class="ro-spark-head">
                        <span class="ro-spark-title">近 60 分钟</span>
                        <span class="ro-spark-peak">峰值 {{ fmtInt(barMax) }}</span>
                    </div>
                    <div v-if="bars.length > 0" :key="generation" class="ro-spark" aria-hidden="true">
                        <i
                            v-for="bar in bars"
                            :key="bar.item.ts"
                            :style="{ height: barHeight(bar.item), '--i': bar.index }"
                            :title="barTitle(bar.item)"
                        ></i>
                    </div>
                    <div v-else class="ro-spark-empty">等第一轮统计</div>
                </div>
            </div>

            <!-- 第二行：一条灰带装完所有配角（Top 渠道 / 模型 / 失败 + 按接入） -->
            <div class="ro-subline">
                <div class="ro-subgroup">
                    <span class="ro-subtitle">Top 渠道</span>
                    <span v-for="row in topChannels" :key="row.provider" class="ro-subitem" :title="row.provider">
                        {{ shortProviderOf(row.provider) }} <b>{{ fmtInt(row.requests) }}</b>
                    </span>
                    <span v-if="topChannels.length === 0" class="ro-subitem">—</span>
                </div>
                <div class="ro-subgroup">
                    <span class="ro-subtitle">Top 模型</span>
                    <span v-for="row in topModels" :key="row.model" class="ro-subitem" :title="row.model">
                        {{ row.model }} <b>{{ fmtInt(row.requests) }}</b>
                    </span>
                    <span v-if="topModels.length === 0" class="ro-subitem">—</span>
                </div>
                <div class="ro-subgroup">
                    <span class="ro-subtitle">失败</span>
                    <span v-for="row in topFails" :key="row.code" class="ro-subitem">
                        {{ row.label }} <b class="is-danger">{{ fmtInt(row.count) }}</b>
                    </span>
                    <span v-if="topFails.length === 0" class="ro-subitem">—</span>
                </div>
                <div class="ro-subgroup ro-subgroup-access">
                    <span v-for="row in accessRows" :key="row.id" class="ro-subitem" :class="{ 'is-down': !row.healthOk }">
                        {{ row.label }} <b>{{ row.today ? fmtInt(row.today.requests) : '—' }}</b>
                    </span>
                </div>
            </div>
        </div>

    </section>
</template>

<style scoped>
/* ── 段容器 ───────────────────────────────────────────── */
.ro-usage {
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding: 9px 14px 10px;
}

.ro-usage-head {
    display: flex;
    align-items: baseline;
    gap: 10px;
}

.ro-band-title {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    font-size: 15px;
    font-weight: 650;
    letter-spacing: 0.03em;
    color: var(--ro-text);
}

.ro-band-title::before {
    content: '';
    width: 3px;
    height: 14px;
    border-radius: 2px;
    background: linear-gradient(180deg, var(--ro-brand) 0%, var(--ro-info) 100%);
}

.ro-band-hint {
    margin-left: auto;
    font-size: 11px;
    color: var(--ro-faint);
}

.ro-tag {
    padding: 1px 7px;
    border-radius: 99px;
    font-size: 10.5px;
    line-height: 16px;
    background: var(--ro-warn-soft);
    color: var(--ro-warn);
}

.ro-usage-body {
    display: flex;
    flex-direction: column;
    gap: 7px;
}

/* ── 第一行：三个主读数（左）+ 分钟柱（右） ────────────── */
.ro-usage-top {
    display: grid;
    grid-template-columns: minmax(0, 46fr) minmax(0, 54fr);
    gap: 10px;
    align-items: stretch;
}

.ro-kpi-strip {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    border: 1px solid var(--ro-line);
    border-radius: 8px;
    background: var(--ro-panel);
    overflow: hidden;
}

.ro-kpi {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    padding: 12px 16px;
    border-left: 1px solid var(--ro-line);
    transition: background-color 0.18s var(--vr-ease);
}

.ro-kpi:first-child {
    border-left: none;
}

.ro-kpi:hover {
    background: var(--ro-panel-2);
}

.ro-kpi.is-warn {
    background: var(--ro-warn-soft);
}

.ro-kpi-label {
    font-size: 13px;
    color: var(--ro-muted);
}

.ro-kpi-value {
    font-family: var(--font-mono);
    font-size: 40px;
    font-weight: 700;
    line-height: 1.05;
    letter-spacing: -0.02em;
    color: var(--ro-text);
    font-variant-numeric: tabular-nums;
}

.ro-kpi.is-warn .ro-kpi-value {
    color: var(--ro-warn);
}

.ro-kpi-note {
    overflow: hidden;
    font-size: 12px;
    color: var(--ro-faint);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* ── 分钟柱 ───────────────────────────────────────────── */
.ro-spark-card {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    min-height: 0;
    padding: 8px 12px 10px;
    border: 1px solid var(--ro-line);
    border-radius: 8px;
    background: var(--ro-panel);
    overflow: hidden;
}

.ro-spark-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-size: 12px;
    color: var(--ro-muted);
}

.ro-spark-peak {
    margin-left: auto;
    color: var(--ro-faint);
}

.ro-spark {
    display: flex;
    align-items: flex-end;
    gap: 2px;
    flex: 1 1 auto;
    min-height: 58px;
}

.ro-spark i {
    flex: 1 1 0;
    min-width: 0;
    border-radius: 1px 1px 0 0;
    background: linear-gradient(180deg, rgba(79, 70, 229, 0.95) 0%, rgba(14, 165, 233, 0.5) 100%);
    transform-origin: bottom;
    animation: ro-bar-rise 0.34s var(--vr-ease) both;
    animation-delay: calc(var(--i) * 6ms);
}

.ro-spark-empty {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: 1 1 auto;
    min-height: 58px;
    font-size: 11px;
    color: var(--ro-faint);
}

/* ── 第二行：配角灰带（Top 渠道 / 模型 / 失败 + 按接入） ── */
.ro-subline {
    display: flex;
    align-items: center;
    gap: 18px;
    flex-wrap: wrap;
    padding-top: 5px;
    border-top: 1px solid var(--ro-line);
    font-size: 11px;
    color: var(--ro-faint);
}

.ro-subgroup {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

/* 按接入推到最右，与左侧榜单分开 */
.ro-subgroup-access {
    margin-left: auto;
}

.ro-subtitle {
    color: var(--ro-faint);
    white-space: nowrap;
}

.ro-subitem {
    overflow: hidden;
    color: var(--ro-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-subitem b {
    margin-left: 2px;
    font-family: var(--font-mono);
    font-weight: 600;
    color: var(--ro-text-soft);
    font-variant-numeric: tabular-nums;
}

.ro-subitem b.is-danger {
    color: var(--ro-danger);
}

.ro-subitem.is-down {
    color: var(--ro-danger);
}

@keyframes ro-bar-rise {
    from {
        opacity: 0;
        transform: scaleY(0);
    }

    to {
        opacity: 1;
        transform: scaleY(1);
    }
}

/* 窄屏：分钟柱下移，主读数仍一行三个 */
@media (max-width: 1280px) {
    .ro-usage-top {
        grid-template-columns: minmax(0, 1fr);
    }

    .ro-kpi-value {
        font-size: 32px;
    }
}

@media (prefers-reduced-motion: reduce) {
    .ro-spark i {
        animation: none;
    }

    .ro-kpi {
        transition: none;
    }
}
</style>
