<script setup>
import { computed } from 'vue';
import { fmtClock, fmtInt } from '../../format.js';

/**
 * 今日签到 · 底部面板组最左。
 *
 * 版式：左侧一个百分比大读数（这是这张卡唯一要说的结论），右侧一个小环当装饰性进度，
 * 下面一行三段读数（已签 / 未签 / 失败），底部下一轮时刻。
 *
 * 为什么环缩到 72px 挪到右边：原来 104px 的环占满整卡高度，却只表达一个百分比，
 * 把「43/47 已签」这个更具体的信息挤成了三行小字。
 *
 * 口径：没有应签账号时进度写「—」而不是 0%（不拿 0 冒充「还没开始」）。
 */
const props = defineProps({
    /** GET /api/router/makeup/status */
    makeup: { type: Object, default: null },
    /** 本轮读数时刻：只做响应式依赖，让倒计时跟着轮询重算 */
    updatedAt: { type: Number, default: 0 }
});

const counts = computed(() => props.makeup?.today?.counts ?? null);

/** 进度百分比：无应签回 null */
const rate = computed(() => {
    const data = counts.value;
    if (!data || Number(data.total) <= 0) {
        return null;
    }
    return Math.round((Number(data.done) / Number(data.total)) * 100);
});

/** 环形进度：半径 28 的周长；进度按百分比换算成弧长 */
const RING_LEN = 2 * Math.PI * 28;
const ringDash = computed(() => {
    const value = rate.value;
    return value === null ? 0 : (RING_LEN * Math.min(100, Math.max(0, value))) / 100;
});

/** 状态文案：进行中 / 主轮进行中 / 主轮已完成 / 等待开跑 */
const stateText = computed(() => {
    const data = props.makeup;
    if (!data) {
        return '—';
    }
    if (data.running === true) {
        return '进行中';
    }
    if (data.boot?.finished === true) {
        return '主轮已完成';
    }
    if (data.boot?.started === true) {
        return '主轮进行中';
    }
    return '等待开跑';
});

/** 状态色档：进行中 / 完成走 ok，等待走 muted */
const stateTone = computed(() => {
    const text = stateText.value;
    if (text === '进行中' || text === '主轮进行中' || text === '主轮已完成') {
        return 'ok';
    }
    return 'muted';
});

/** 下一轮：时刻 + 倒计时（读一次 updatedAt 让它成为依赖） */
const nextRun = computed(() => {
    void props.updatedAt;
    const at = Number(props.makeup?.nextRunAt);
    if (!Number.isFinite(at) || at <= 0) {
        return { text: '—', remain: '' };
    }
    const left = at - Date.now();
    let remain = '';
    if (left > 0) {
        const minutes = Math.round(left / 60000);
        remain = minutes >= 60 ? `${Math.floor(minutes / 60)} 小时后` : `${Math.max(1, minutes)} 分钟后`;
    } else {
        remain = '已到点';
    }
    return { text: fmtClock(at), remain };
});

/** 三段读数：已签到 / 未签到 / 失败（失败有值才转红） */
const stats = computed(() => {
    const data = counts.value;
    if (!data) {
        return [];
    }
    return [
        { key: 'done', label: '已签', value: fmtInt(data.done), tone: 'brand' },
        { key: 'pending', label: '未签', value: fmtInt(data.pending), tone: 'ok' },
        { key: 'failed', label: '失败', value: fmtInt(data.failed), tone: Number(data.failed) > 0 ? 'danger' : 'muted' }
    ];
});
</script>

<template>
    <section class="ro-checkin">
        <header class="ro-checkin-head">
            <h2 class="ro-band-title">签到情况</h2>
            <span class="ro-state" :class="stateTone">{{ stateText }}</span>
        </header>

        <!-- 主读数：百分比 + 应签总数，右边小环当装饰 -->
        <div class="ro-checkin-body">
            <div class="ro-checkin-lead">
                <strong class="ro-checkin-rate">{{ rate === null ? '—' : `${rate}%` }}</strong>
                <span class="ro-checkin-sub">
                    <template v-if="counts">共 {{ fmtInt(counts.total) }} 个号应签</template>
                    <template v-else>读数没到</template>
                </span>
            </div>
            <div class="ro-ring" aria-hidden="true">
                <svg viewBox="0 0 72 72">
                    <circle class="ro-ring-track" cx="36" cy="36" r="28" />
                    <circle
                        class="ro-ring-bar"
                        cx="36"
                        cy="36"
                        r="28"
                        :stroke-dasharray="`${ringDash} ${RING_LEN}`"
                        transform="rotate(-90 36 36)"
                    />
                </svg>
            </div>
        </div>

        <!-- 三段读数一行：标签在上、数值在下，比原来三行横排更省高度 -->
        <div v-if="counts" class="ro-checkin-stats">
            <div v-for="item in stats" :key="item.key" class="ro-stat" :class="`tone-${item.tone}`">
                <span class="ro-stat-label"><i></i>{{ item.label }}</span>
                <b class="ro-stat-value">{{ item.value }}</b>
            </div>
        </div>
        <div v-else class="ro-checkin-empty">签到读数没读到</div>

        <div v-if="counts" class="ro-checkin-next">
            下一轮 <b>{{ nextRun.text }}</b>
            <span v-if="nextRun.remain">{{ nextRun.remain }}</span>
        </div>
    </section>
</template>

<style scoped>
/* 白卡：标题 / 百分比 + 小环 / 三段读数 / 下一轮 */
.ro-checkin {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    height: 100%;
    padding: 14px 16px 12px;
    border-radius: 16px;
    background: var(--ro-panel);
    box-shadow: var(--ro-card-shadow);
    overflow: hidden;
}

.ro-checkin-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 0 0 auto;
}

.ro-band-title {
    margin: 0;
    font-size: 14px;
    font-weight: 700;
    color: var(--ro-text);
    white-space: nowrap;
}

.ro-state {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 10.5px;
    font-weight: 600;
    white-space: nowrap;
}

.ro-state::before {
    content: '';
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: currentColor;
}

.ro-state.ok {
    color: var(--ro-ok);
}

.ro-state.muted {
    color: var(--ro-muted);
}

/* ── 主读数区：百分比 + 小环 ────────────────────────────── */
/* 不吃剩余高度（flex: 0）：诊断带加高后这张卡也变高，让百分比与大环居中
   会在中间拉出一大片空白，反而显得卡是空的。靠上排，余量留给下面的进度条。 */
.ro-checkin-body {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex: 0 0 auto;
    min-width: 0;
}

.ro-checkin-lead {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
}

.ro-checkin-rate {
    font-family: var(--font-mono);
    font-size: 32px;
    font-weight: 700;
    line-height: 1.1;
    letter-spacing: -0.02em;
    color: var(--ro-text);
    font-variant-numeric: tabular-nums;
}

.ro-checkin-sub {
    overflow: hidden;
    font-size: 10.5px;
    color: var(--ro-faint);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 小环：只当进度装饰，不再承担读数职责 */
.ro-ring {
    position: relative;
    flex: 0 0 auto;
    width: 62px;
    height: 62px;
}

.ro-ring svg {
    width: 100%;
    height: 100%;
}

.ro-ring-track {
    fill: none;
    stroke: #eef1f7;
    stroke-width: 7;
}

.ro-ring-bar {
    fill: none;
    stroke: var(--ro-brand);
    stroke-width: 7;
    stroke-linecap: round;
    transition: stroke-dasharray 0.3s var(--vr-ease);
}

/* ── 三段读数：一行三列，标签在上、数值在下 ─────────────── */
.ro-checkin-stats {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
    flex: 0 0 auto;
}

.ro-stat {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    padding: 5px 8px;
    border-radius: 8px;
    background: var(--ro-panel-2);
}

.ro-stat-label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 10px;
    color: var(--ro-muted);
    white-space: nowrap;
}

.ro-stat-label i {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--ro-faint);
}

.ro-stat.tone-brand .ro-stat-label i {
    background: var(--ro-brand);
}

.ro-stat.tone-ok .ro-stat-label i {
    background: var(--ro-ok);
}

.ro-stat.tone-danger .ro-stat-label i {
    background: var(--ro-danger);
}

.ro-stat-value {
    font-family: var(--font-mono);
    font-size: 16px;
    font-weight: 700;
    line-height: 1.2;
    color: var(--ro-text);
    font-variant-numeric: tabular-nums;
}

.ro-stat.tone-danger .ro-stat-value {
    color: var(--ro-danger);
}

.ro-checkin-empty {
    flex: 0 0 auto;
    font-size: 11px;
    color: var(--ro-faint);
}

.ro-checkin-next {
    display: flex;
    align-items: baseline;
    gap: 7px;
    flex: 0 0 auto;
    padding-top: 7px;
    border-top: 1px solid #f1f3f8;
    font-size: 10.5px;
    color: var(--ro-muted);
    white-space: nowrap;
}

.ro-checkin-next b {
    font-family: var(--font-mono);
    font-weight: 650;
    color: var(--ro-text);
    font-variant-numeric: tabular-nums;
}

.ro-checkin-next span {
    color: var(--ro-faint);
}

@media (prefers-reduced-motion: reduce) {
    .ro-ring-bar {
        transition: none;
    }
}
</style>
