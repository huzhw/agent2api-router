<script setup>
import { computed } from 'vue';
import { fmtInt, fmtTokensZh } from '../../format.js';
import { useCountUp } from './useRoMotion.js';
import { rateOf } from './roFormat.js';

/**
 * 今日用量（右侧卡）。
 *
 * 版式按「一个主角 + 两个副读数 + 一条构成」排：
 * 1. 今日请求量（大数字 + 近 60 分钟趋势，与「成功 / 失败」并排），它是这张卡的主角；
 * 2. 今日 Token 与成功率并排两小格；
 * 3. 底下一条「失败构成」横向条，把异常细分放这里。
 *
 * 为什么没有「异常率」：异常率就是 100 − 成功率，同一件事写两遍白占一格；
 * 失败信息已经由「成功 x · 失败 y」与失败构成两块给全，不丢读数。
 * 为什么没有「首字延迟」：这张卡是「用量」卡，延迟属于性能读数，不该在这里跟用量抢位置
 * （今日响应时间在诊断带「渠道成功率」卡的卡头）。
 *
 * 高度红线：右栏只有 344px（814px 视口），只能放这四块。加第五块（响应时间 / Top 榜）
 * 会立刻溢出并露出滚动条 —— 实测塞响应时间多 28px、塞两张 4 行 Top 榜多 195px。
 *
 * 口径红线：today.tokens 是 tokens（不是 totalTokens）；没有数据写「—」，不写 0。
 */
const props = defineProps({
    /** GET /api/router/monitor：今日统计、分钟桶、小时桶、失败分类 */
    monitor: { type: Object, default: null },
    /** monitor.today 的同一份对象（外壳传进来，缺了就回落 monitor.today） */
    today: { type: Object, default: null },
    /** 本轮读数时刻：与其它段共用同一次刷新的标记（本卡读数都是现算的，不拿它做倒计时） */
    updatedAt: { type: Number, default: 0 }
});

/** 今日读数：双保险，外壳传的与 monitor 自带的是同一个对象 */
const todayData = computed(() => props.today ?? props.monitor?.today ?? null);

const minutes = computed(() => (Array.isArray(props.monitor?.minutes) ? props.monitor.minutes : []));
const hourly = computed(() => (Array.isArray(props.monitor?.hourly) ? props.monitor.hourly : []));

const successRate = computed(() => rateOf(todayData.value));

/** 请求量滚动；非数字（null）时 useCountUp 直接显示「—」，不插值成 0 */
const requestRoll = useCountUp(computed(() => Number(todayData.value?.requests)));
const rateRoll = useCountUp(computed(() => (
    successRate.value === null ? Number.NaN : successRate.value
)));

/** 今日 Token：大数直接折成亿 / 万，不做滚动（滚动到一半的「7.7亿」比终值更误导） */
const tokenText = computed(() => {
    const value = todayData.value?.tokens;
    if (value === null || value === undefined) {
        return '—';
    }
    return fmtTokensZh(value);
});

/** 近 60 分钟请求量序列（没有请求的分钟不出点，避免把空白当 0 画成暴跌） */
const requestSpark = computed(() => {
    const values = [];
    for (const row of minutes.value) {
        const total = Number(row?.requests) || 0;
        if (total <= 0) {
            continue;
        }
        values.push(total);
    }
    return sparkPath(values);
});

/**
 * 今日 24 小时 Token 序列（逐小时消耗量，不是累计值）。
 *
 * 两处裁剪，都是为了不让曲线说谎：
 * 1. 只取到当前小时为止 —— 未来的小时桶恒为 0，画进去会把线拽到地板，像用量崩了；
 * 2. 从第一个有消耗的小时开始 —— 凌晨没跑批时前面一串 0 会让线贴地板起跳，
 *    看着像「用量从零暴涨」，实际只是那时候没人用。
 *
 * 这条曲线只在「逐小时消耗」迷你图上用；右栏高度紧时该图已撤（成完整图在大屏）。
 */
const tokenSpark = computed(() => {
    const nowHour = new Date().getHours();
    const values = [];
    for (const row of hourly.value) {
        const hour = Number(row?.hour);
        if (!Number.isFinite(hour) || hour > nowHour) {
            continue;
        }
        values.push(Number(row?.tokens) || 0);
    }
    // 掐掉开头连续的 0：从第一个有消耗的小时开始画
    let start = 0;
    while (start < values.length && values[start] === 0) {
        start += 1;
    }
    return sparkPath(values.slice(start));
});

/** 失败构成：按次数倒序，卡内只画前 2 类（再多的折成一行小字，不把卡片撑出屏幕） */
const failKinds = computed(() => {
    const rows = Array.isArray(props.monitor?.failKinds) ? props.monitor.failKinds : [];
    const sorted = [...rows].sort((left, right) => (Number(right.count) || 0) - (Number(left.count) || 0));
    const list = sorted.slice(0, 2);
    const max = list.reduce((peak, row) => Math.max(peak, Number(row.count) || 0), 0) || 1;
    return list.map(row => ({
        code: row.code,
        label: row.label,
        count: Number(row.count) || 0,
        width: Math.round(((Number(row.count) || 0) / max) * 100)
    }));
});

/** 其余失败类别折成一行小字 */
const failRest = computed(() => {
    const rows = Array.isArray(props.monitor?.failKinds) ? props.monitor.failKinds : [];
    const rest = [...rows].sort((left, right) => (Number(right.count) || 0) - (Number(left.count) || 0)).slice(2);
    if (rest.length === 0) {
        return '';
    }
    const total = rest.reduce((sum, row) => sum + (Number(row.count) || 0), 0);
    return `其余 ${rest.length} 类 · 共 ${fmtInt(total)} 次`;
});

/** 统计只覆盖部分文件时的提示（流水文件超限被跳过） */
const partial = computed(() => props.monitor?.partial === true);

/**
 * 迷你趋势：把一串数画成 100×28 视口里的折线 + 面积。
 * 点数不足 2 个回空串（页面不画线，不硬凑）。
 */
function sparkPath(values) {
    const list = values.filter(value => Number.isFinite(value));
    if (list.length < 2) {
        return { line: '', area: '' };
    }
    const width = 100;
    const height = 28;
    const max = Math.max(...list);
    const min = Math.min(...list);
    const span = max - min || 1;
    const points = list.map((value, index) => [
        (index / (list.length - 1)) * width,
        height - ((value - min) / span) * (height - 4) - 2
    ]);
    const line = `M${points.map(point => `${point[0].toFixed(1)} ${point[1].toFixed(1)}`).join(' L')}`;
    return {
        line,
        area: `${line} L${width} ${height} L0 ${height} Z`
    };
}
</script>

<template>
    <section class="ro-usage">
        <header class="ro-usage-head">
            <h2 class="ro-band-title">今日用量</h2>
            <span v-if="partial" class="ro-usage-warn" title="流水文件超过读取上限，统计只覆盖部分文件">部分统计</span>
        </header>

        <!-- 主角：今日请求量（迷你图与「成功 / 失败」并排，省下一整行） -->
        <article class="ro-lead">
            <div class="ro-lead-top">
                <span class="ro-lead-label">今日请求量</span>
                <svg v-if="requestSpark.line" class="ro-spark" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true">
                    <path class="ro-spark-area" :d="requestSpark.area" />
                    <path class="ro-spark-line" :d="requestSpark.line" />
                </svg>
            </div>
            <div class="ro-lead-body">
                <strong class="ro-lead-value">{{ requestRoll.text.value }}</strong>
                <span class="ro-lead-note">
                    成功 {{ fmtInt(todayData?.ok) }}<br />失败 {{ fmtInt(todayData?.fail) }}
                </span>
            </div>
        </article>

        <!-- 副读数：今日 Token 与成功率并排（Token 不再挂迷你图 —— 右栏 344px 装不下，
             走势看上面请求量那张就够，逐小时曲线在大屏） -->
        <div class="ro-pair">
            <article class="ro-metric">
                <div class="ro-metric-top">
                    <span class="ro-metric-label">今日 Token</span>
                </div>
                <strong class="ro-metric-value">{{ tokenText }}</strong>
                <span class="ro-metric-note">逐小时消耗</span>
            </article>

            <article class="ro-metric" :class="{ 'is-warn': successRate !== null && successRate < 95 }">
                <div class="ro-metric-top">
                    <span class="ro-metric-label">成功率</span>
                </div>
                <strong class="ro-metric-value">{{ successRate === null ? '—' : `${rateRoll.text.value}%` }}</strong>
                <span class="ro-metric-note">{{ successRate === null ? '今天还没有请求' : '按请求最终结果' }}</span>
            </article>
        </div>

        <div class="ro-fails">
            <span class="ro-fails-title">失败构成</span>
            <div v-for="row in failKinds" :key="row.code" class="ro-fail-row" :title="row.label">
                <span class="ro-fail-name">{{ row.label }}</span>
                <span class="ro-fail-bar"><i :style="{ width: `${row.width}%` }"></i></span>
                <b class="ro-fail-count">{{ fmtInt(row.count) }}</b>
            </div>
            <span v-if="failRest" class="ro-fails-rest">{{ failRest }}</span>
            <span v-if="failKinds.length === 0" class="ro-fails-none">今天没有失败</span>
        </div>

        <!-- 响应时间（平均 / 最快 / 最慢）挪进诊断带的「渠道成功率」卡：
             右栏 344px 装五块会多出 8~18px，滚动条就露出来了。 -->
    </section>
</template>

<style scoped>
/* 右侧白卡：主角读数 + 两格副读数 + 一条失败构成 */
.ro-usage {
    display: flex;
    flex-direction: column;
    /* 块间距收一档（10 → 7）：右栏 344px 装五块，实测 10px 会多出 43px */
    gap: 7px;
    min-width: 0;
    height: 100%;
    padding: 10px 16px 9px;
    border-radius: 16px;
    background: var(--ro-panel);
    box-shadow: var(--ro-card-shadow);
    /* 内容比容器高时自己滚，不把整页撑出滚动条（版面基线：首页不出滚动条） */
    overflow-y: auto;
    overflow-x: hidden;
}

/* 各区块都按内容高度排：任何一个 flex: 1 / margin-top: auto 都会把块拉高、行被撑散 */
.ro-usage > * {
    flex: 0 0 auto;
}

.ro-usage-head {
    display: flex;
    align-items: center;
    gap: 8px;
}

.ro-band-title {
    margin: 0;
    font-size: 16px;
    font-weight: 700;
    color: var(--ro-text);
    white-space: nowrap;
}

.ro-usage-warn {
    font-size: 10.5px;
    font-weight: 600;
    color: var(--ro-warn);
    white-space: nowrap;
}

/* ── 主角：请求量 ───────────────────────────────────────── */
.ro-lead {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    padding: 9px 13px 10px;
    border: 1px solid var(--ro-line);
    border-radius: 12px;
    background: var(--ro-panel);
}

.ro-lead-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    min-width: 0;
}

.ro-lead-label {
    font-size: 11.5px;
    color: var(--ro-muted);
    white-space: nowrap;
}

.ro-lead-value {
    font-family: var(--font-mono);
    font-size: 34px;
    font-weight: 700;
    line-height: 1.15;
    letter-spacing: -0.02em;
    color: var(--ro-text);
    font-variant-numeric: tabular-nums;
}

/* 大数字与「成功 / 失败」并排：右栏高度紧，不让说明独占一行 */
.ro-lead-body {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
}

.ro-lead-note {
    overflow: hidden;
    font-size: 10.5px;
    line-height: 1.45;
    color: var(--ro-faint);
    white-space: nowrap;
}

/* ── 副读数：Token 与成功率并排 ─────────────────────────── */
.ro-pair {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 8px;
}

.ro-metric {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    padding: 7px 11px 8px;
    border: 1px solid var(--ro-line);
    border-radius: 12px;
    background: var(--ro-panel);
}

.ro-metric-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
}

.ro-metric-label {
    font-size: 11.5px;
    color: var(--ro-muted);
    white-space: nowrap;
}

.ro-metric-value {
    font-family: var(--font-mono);
    font-size: 21px;
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: -0.01em;
    color: var(--ro-text);
    font-variant-numeric: tabular-nums;
}

.ro-metric.is-warn .ro-metric-value {
    color: var(--ro-warn);
}

.ro-metric-note {
    overflow: hidden;
    font-size: 10px;
    color: var(--ro-faint);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 迷你趋势：细线 + 淡面积，不抢数字 */
.ro-spark {
    flex: 0 0 auto;
    width: 76px;
    height: 24px;
}

/* Token 格里的趋势线更矮，给数字让高度 */
.ro-spark.is-small {
    width: 100%;
    height: 20px;
    margin: 2px 0 1px;
}

.ro-spark-line {
    fill: none;
    stroke: var(--ro-brand);
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
    vector-effect: non-scaling-stroke;
}

.ro-spark-area {
    fill: var(--ro-brand-soft);
    stroke: none;
}

.ro-metric.is-warn .ro-spark-line {
    stroke: var(--ro-warn);
}

.ro-metric.is-warn .ro-spark-area {
    fill: var(--ro-warn-soft);
}

/* ── 失败构成：横向条 ───────────────────────────────────── */
.ro-fails {
    display: flex;
    flex-direction: column;
    gap: 4px;
    /* 不吃剩余高度（margin-top: auto 会把自己拉高，行被撑开、条形变形）：
       卡片高度随内容走，超出时由 .ro-usage 的 overflow 兜底 */
    flex: 0 0 auto;
    padding-top: 6px;
    border-top: 1px solid #f1f3f8;
}

.ro-fails-title {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--ro-muted);
}

.ro-fail-row {
    display: grid;
    grid-template-columns: minmax(0, 96px) minmax(0, 1fr) auto;
    align-items: center;
    gap: 8px;
    font-size: 11px;
    color: var(--ro-muted);
}

.ro-fail-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-fail-bar {
    height: 6px;
    border-radius: 99px;
    background: #f1f3f8;
    overflow: hidden;
}

.ro-fail-bar i {
    display: block;
    height: 100%;
    border-radius: 99px;
    background: var(--ro-danger);
    opacity: 0.75;
}

.ro-fail-count {
    font-family: var(--font-mono);
    font-size: 11.5px;
    font-weight: 650;
    color: var(--ro-text-soft);
    font-variant-numeric: tabular-nums;
}

.ro-fails-none {
    font-size: 11px;
    color: var(--ro-faint);
}

.ro-fails-rest {
    font-size: 10.5px;
    color: var(--ro-faint);
}
</style>
