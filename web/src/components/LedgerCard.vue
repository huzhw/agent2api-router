<script setup>
import { computed } from 'vue';

/**
 * 消耗小账卡（压缩版）。
 *
 * 数据源：
 * - ledger       = 后端 /api/router/ledger 的读数（本机账本：历史折叠账 + 网关库今天活水）；
 * - fallbackToday= 账本读数失败时，后端从网关库现算的今日段（保证「今日用了多少」不断档）；
 * - stale        = 读到的是旧快照（当前账本在本进程内，正常不会出现）；
 * - error        = 账本失败原因，卡底一行说明，绝不把「没读到」画成 0。
 *
 * 版面压到一屏内用：今日消耗 / 今日调用 + 累计一行。
 * 模型分布由总览的「模型用量」报表卡承担，这里不重复列。
 */

const props = defineProps({
    /** 账本读数（/api/router/ledger 的 data）；null = 没读到 */
    ledger: { type: Object, default: null },
    /** 网关库现算的今日段；账本不可用时的兜底 */
    fallbackToday: { type: Object, default: null },
    /** 读到的是旧快照 */
    stale: { type: Boolean, default: false },
    /** 账本失败原因（原话） */
    error: { type: String, default: '' }
});

/** 今日段：优先账本（含汇率口径），账本没读到退网关现算 */
const today = computed(() => props.ledger?.today ?? props.fallbackToday ?? null);
const allTime = computed(() => props.ledger?.allTime ?? null);

/** 今天有没有调用：没有就整块写「—」，不印一串 0 */
const hasTodayCalls = computed(() => Number(today.value?.requests) > 0);

/** 今日消耗（元）：没读出成本写 null */
const todayCost = computed(() => {
    const value = Number(today.value?.costCny);
    return Number.isFinite(value) && value > 0 ? value : null;
});

/** 今日消耗（美元）：跟元一起显示，方便对上游账 */
const todayCostUsd = computed(() => {
    const value = Number(today.value?.costUsd);
    return Number.isFinite(value) ? value : 0;
});

/** 钱：两位小数；没读到写「—」（null / undefined / 空串 → 「—」，0 仍是 0.00） */
function fmtCny(value) {
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    const number = Number(value);
    return Number.isFinite(number) ? number.toFixed(2) : '—';
}

/** 美元：两位小数；没读到写「—」 */
function fmtMoney(value) {
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    const number = Number(value);
    return Number.isFinite(number) ? number.toFixed(2) : '—';
}

/** token：中文量级（亿 / 万），没读到写「—」 */
function fmtTok(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        return '—';
    }
    if (number >= 1e8) {
        return `${(number / 1e8).toFixed(2)}亿`;
    }
    if (number >= 1e4) {
        return `${(number / 1e4).toFixed(1)}万`;
    }
    return String(Math.round(number));
}

/** 调用次数：≥1 万折「万」，其余千分位 */
function fmtCalls(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        return '—';
    }
    if (number >= 1e4) {
        return `${(number / 1e4).toFixed(1)}万`;
    }
    return number.toLocaleString('zh-CN');
}

/** 缓存命中率 = 缓存 token ÷ 输入 token（先合计再相除，不对行级比率平均） */
function cachePct(stats) {
    const cached = Number(stats?.cachedTokens);
    const prompt = Number(stats?.promptTokens);
    if (!Number.isFinite(cached) || !Number.isFinite(prompt) || prompt <= 0 || cached <= 0) {
        return '';
    }
    return ((cached / prompt) * 100).toFixed(1);
}

/** 卡头副题：台账起始日 + 有账天数（跨年显示全年份，当年只写 MM-DD） */
const ledgerSub = computed(() => {
    const ledger = props.ledger?.ledger ?? {};
    const days = Number(ledger.days);
    const firstDay = String(ledger.firstDay || '');
    let startText = '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(firstDay)) {
        startText = firstDay.startsWith(`${new Date().getFullYear()}-`) ? firstDay.slice(5) : firstDay;
    }
    const segments = [
        startText ? `${startText} 开始用` : '',
        Number.isFinite(days) && days > 0 ? `用了 ${days} 天` : ''
    ].filter(Boolean);
    if (!segments.length) {
        return '消耗台账';
    }
    return `消耗台账 · ${segments.join(' · ')}`;
});

/** 整卡悬停：口径写清楚，省得对着数字猜 */
const cardTip = computed(() => {
    const all = allTime.value;
    if (!all) {
        return '今日消耗为网关库现算（准实时）；累计来自本机消耗台账的折叠账，这次没读到，显示「—」不是 0。';
    }
    return `累计：调用 ${Number(all.requests || 0).toLocaleString('zh-CN')} 次 · ≈¥${fmtCny(all.costCny)}（$${fmtMoney(all.costUsd)}，历史按入账当时汇率冻结）\n`
        + `　　　token ${Number(all.totalTokens || 0).toLocaleString('zh-CN')}`
        + `（输入 ${Number(all.promptTokens || 0).toLocaleString('zh-CN')}`
        + ` · 输出 ${Number(all.completionTokens || 0).toLocaleString('zh-CN')}`
        + ` · 缓存命中 ${Number(all.cachedTokens || 0).toLocaleString('zh-CN')}）\n`
        + '今日段由网关库现算（准实时）；累计来自本机消耗台账每小时折叠的长期账，网关清台账不影响这里的累计。';
});

/** 账本不可用的说明：有旧读数也要说清「这是旧的」 */
const ledgerNote = computed(() => {
    if (!props.ledger && props.error) {
        return `累计没读到：账本不可用（${props.error}），今日段仍由网关库现算。`;
    }
    if (props.stale) {
        return `账本读数是旧的（${props.error || '原因未知'}）。`;
    }
    return '';
});
</script>

<template>
    <section class="ledger-card" :title="cardTip">
        <div class="ledger-head">
            <span class="ledger-name">消耗小账</span>
            <span class="ledger-sub">{{ ledgerSub }}</span>
            <span v-if="stale" class="ledger-badge">旧读数</span>
        </div>
        <div class="ledger-hero">
            <div class="ledger-main">
                <em>今日消耗</em>
                <b v-if="!hasTodayCalls || todayCost === null">—</b>
                <b v-else>≈¥{{ fmtCny(todayCost) }}</b>
                <i v-if="hasTodayCalls && todayCost !== null" class="ledger-note">
                    ${{ fmtMoney(todayCostUsd) }} · {{ fmtTok(today?.totalTokens) }} tok
                </i>
            </div>
            <div class="ledger-side">
                <em>今日调用</em>
                <b v-if="!hasTodayCalls">—</b>
                <b v-else>{{ fmtCalls(today.requests) }}<i>次</i></b>
                <i v-if="cachePct(today)" class="ledger-note">缓存命中 {{ cachePct(today) }}%</i>
            </div>
        </div>
        <div v-if="allTime" class="ledger-sums">
            <div class="ledger-row">
                <em>累计</em>
                <span class="ledger-dots"></span>
                <b>≈¥{{ fmtCny(allTime.costCny) }}</b>
                <i class="ledger-note">${{ fmtMoney(allTime.costUsd) }} · {{ fmtCalls(allTime.requests) }} 次</i>
            </div>
        </div>
        <div v-if="ledgerNote" class="ledger-foot" :title="ledgerNote">{{ ledgerNote }}</div>
    </section>
</template>

<style scoped>
/* 压缩版小账卡：三行结构（今日 / 累计 / 模型分布），总高约 140px，跟健康度、今日签到并排 */
.ledger-card {
    min-width: 0;
    overflow: hidden;
    background: linear-gradient(160deg, #fbfbff 0%, #ffffff 70%);
    border: 1px solid var(--line);
    border-left: 3px solid #c7cdf7;
    border-radius: 16px;
    box-shadow: var(--shadow);
    padding: 8px 11px;
    display: flex;
    flex-direction: column;
    gap: 5px;
}

.ledger-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.ledger-name {
    flex-shrink: 0;
    font-weight: 600;
    font-size: 14px;
    color: var(--text);
}

.ledger-sub {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 10.5px;
    color: var(--muted);
}

.ledger-badge {
    flex-shrink: 0;
    margin-left: auto;
    font-size: 10px;
    color: var(--warn);
    background: var(--warn-soft);
    border-radius: 999px;
    padding: 1px 7px;
}

.ledger-hero {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
}

.ledger-main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.ledger-main em,
.ledger-side em {
    font-style: normal;
    font-size: 10.5px;
    color: var(--muted);
    white-space: nowrap;
}

.ledger-main b {
    font-size: 26px;
    font-weight: 700;
    line-height: 1.1;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.ledger-side {
    flex-shrink: 0;
    max-width: 42%;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding-left: 14px;
    border-left: 1px dashed var(--line);
}

.ledger-side b {
    font-size: 16px;
    font-weight: 700;
    line-height: 1.15;
    color: #334155;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.ledger-side b i,
.ledger-row b i {
    font-style: normal;
    font-size: 11px;
    font-weight: 400;
    color: var(--muted);
    margin-left: 2px;
}

.ledger-note {
    font-style: normal;
    font-size: 10.5px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.ledger-sums {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding-top: 4px;
    border-top: 1px dashed var(--line);
}

.ledger-row {
    display: flex;
    align-items: baseline;
    gap: 7px;
    min-width: 0;
}

.ledger-row em {
    flex-shrink: 0;
    font-style: normal;
    font-size: 10.5px;
    color: #475569;
    white-space: nowrap;
}

.ledger-dots {
    flex: 1 1 auto;
    min-width: 12px;
    align-self: center;
    height: 0;
    border-top: 1px dotted var(--line);
}

.ledger-row b {
    flex-shrink: 0;
    font-size: 13px;
    font-weight: 700;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.ledger-foot {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 10.5px;
    color: var(--warn);
}
</style>
