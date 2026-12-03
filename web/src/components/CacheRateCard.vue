<script setup>
import { computed } from 'vue';

/**
 * 缓存命中率卡（照 Agent2API 报表页「缓存命中率」卡搬到总览第二排）。
 *
 * 四个时间窗（近 10 分钟 / 1 小时 / 24 小时 / 7 天）各一格：
 * 大字是命中率，下面一条 meter，再下面一行「命中 x / 输入 y」。
 * 口径：命中率 = 缓存读取 Token ÷ 输入 Token；上游把两者分开上报时可能超过 100%，
 * 这里不夹取值，如实显示。窗口内没有输入 Token → 写「—」，不拿 0 冒充。
 * 数据来自 /api/router/overview-brief 的 cacheRates（后端一条 SQL 聚合四窗）。
 */
const props = defineProps({
    /** { last10m, last1h, last24h, last7d }，每项 { inputTokens, hitTokens, rate } 或 null */
    rates: { type: Object, default: null }
});

/** 四格定义：key 对应后端 cacheRates 的字段，label 是页面文案 */
const WINDOWS = [
    { key: 'last10m', label: '近 10 分钟' },
    { key: 'last1h', label: '近 1 小时' },
    { key: 'last24h', label: '近 24 小时' },
    { key: 'last7d', label: '近 7 天' }
];

/** token 量级：亿 / 万 / 原值（与消耗小账卡同一套写法） */
function fmtTok(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        return '0';
    }
    if (number >= 1e8) {
        return `${(number / 1e8).toFixed(2)}亿`;
    }
    if (number >= 1e4) {
        return `${(number / 1e4).toFixed(1)}万`;
    }
    return String(Math.round(number));
}

/** 每格的显示数据：没读到 / 没有输入都写「—」 */
const cells = computed(() => WINDOWS.map(item => {
    const data = props.rates?.[item.key] ?? null;
    const rate = Number(data?.rate);
    if (!data || !Number.isFinite(rate)) {
        return {
            key: item.key,
            label: item.label,
            text: '—',
            meter: 0,
            tone: 'muted',
            sub: '这段时间没有输入 Token',
            empty: true
        };
    }
    const percent = rate * 100;
    // meter 宽度夹在 0–100；命中率本身不做夹取，大字如实显示
    let tone = 'ok';
    if (percent < 40) {
        tone = 'danger';
    } else if (percent < 80) {
        tone = 'warn';
    }
    return {
        key: item.key,
        label: item.label,
        text: `${percent.toFixed(1)}%`,
        meter: Math.min(100, Math.max(0, percent)),
        tone,
        sub: `命中 ${fmtTok(data.hitTokens)} / 输入 ${fmtTok(data.inputTokens)}`,
        empty: false
    };
}));

/** 整卡悬停：口径说明（照网关报表原文收短） */
const tip = '缓存命中率 = 缓存读取 Token ÷ 输入 Token。'
    + '\n窗口越短越贴近「此刻」；上游把缓存读取与输入分开上报时，该比值合法地可能超过 100%，这里如实显示、不夹取。'
    + '\n近 10 分钟 / 1 小时 / 24 小时由 Router 只读网关 requests 表聚合；'
    + '\n近 7 天读日报管家面板的永久日汇总（网关明细只留 3 天，凑不齐 7 天窗口），随总览一起每 30 秒刷新。';
</script>

<template>
    <section class="cache-card tone-cache" :title="tip">
        <div class="cache-head">
            <span class="cache-name">缓存命中率</span>
            <span class="cache-sub">四个时间窗 · 命中 / 输入</span>
        </div>
        <div class="cache-grid">
            <div v-for="cell in cells" :key="cell.key" class="cache-cell" :class="`is-${cell.tone}`">
                <div class="cache-cell-top">
                    <em>{{ cell.label }}</em>
                    <b>{{ cell.text }}</b>
                </div>
                <span class="cache-meter"><i :style="{ width: `${cell.meter}%` }"></i></span>
                <div class="cache-sub-line">{{ cell.sub }}</div>
            </div>
        </div>
    </section>
</template>

<style scoped>
/* 第二排小卡：白底无渐变、圆角小、阴影淡，跟第一排大卡拉开层级 */
.cache-card {
    min-width: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 11px;
    background: #ffffff;
    border: 1px solid var(--line);
    border-left: 3px solid #f59e0b;
    border-radius: 12px;
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
}

.cache-head {
    display: flex;
    align-items: baseline;
    gap: 7px;
    min-width: 0;
}

.cache-name {
    flex-shrink: 0;
    font-weight: 600;
    font-size: 12px;
    color: var(--text);
}

.cache-sub {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 10px;
    color: var(--muted);
}

.cache-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px 10px;
}

.cache-cell {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
}

.cache-cell-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px;
    min-width: 0;
}

.cache-cell-top em {
    font-style: normal;
    font-size: 9.5px;
    color: var(--muted);
    white-space: nowrap;
}

.cache-cell-top b {
    font-size: 15px;
    font-weight: 700;
    line-height: 1.1;
    color: #15803d;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.cache-cell.is-warn .cache-cell-top b {
    color: #b45309;
}

.cache-cell.is-danger .cache-cell-top b {
    color: #b91c1c;
}

.cache-cell.is-muted .cache-cell-top b {
    color: #94a3b8;
    font-weight: 500;
}

.cache-meter {
    height: 4px;
    border-radius: 999px;
    background: #eef1f7;
    overflow: hidden;
}

.cache-meter i {
    display: block;
    height: 100%;
    min-width: 0;
    border-radius: 999px;
    background: #22c55e;
}

.cache-cell.is-warn .cache-meter i {
    background: #f59e0b;
}

.cache-cell.is-danger .cache-meter i {
    background: #ef4444;
}

.cache-cell.is-muted .cache-meter i {
    background: #cbd5e1;
}

.cache-sub-line {
    font-size: 9.5px;
    color: #94a3b8;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
</style>