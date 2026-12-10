<script setup>
import { computed } from 'vue';
import { fmtClock, fmtInt } from '../../format.js';
import { providerLabel } from '../../composables/useChannelMeta.js';

/**
 * 段 3 · 今日签到（只读一瞥）。
 *
 * Router 全天错峰签到：这里只看进度、待签、失败与下一轮时刻。
 * 改参数 / 立即补签那些写操作留在「每日签到」页，本段不重复入口。
 *
 * 口径：没有应签账号时进度写「—」而不是 0%（不拿 0 冒充「还没开始」）。
 */
const props = defineProps({
    /** GET /api/router/makeup/status */
    makeup: { type: Object, default: null }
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
    if (text === '进行中' || text === '主轮进行中') {
        return 'ok';
    }
    if (text === '主轮已完成') {
        return 'ok';
    }
    return 'muted';
});

/** 下一轮开跑时刻（毫秒 → hh:mm） */
const nextRunText = computed(() => {
    const at = Number(props.makeup?.nextRunAt);
    if (!Number.isFinite(at) || at <= 0) {
        return '—';
    }
    return fmtClock(at);
});

/** 各渠道进度：待签多的排前，取前 3 家 */
const providers = computed(() => {
    const items = props.makeup?.today?.items ?? [];
    const map = new Map();
    for (const item of items) {
        const provider = String(item?.provider ?? '');
        if (!provider) {
            continue;
        }
        const bucket = map.get(provider) ?? { provider, total: 0, done: 0, pending: 0, failed: 0 };
        bucket.total += 1;
        if (item.status === 'done') {
            bucket.done += 1;
        } else if (item.status === 'failed') {
            bucket.failed += 1;
        } else {
            bucket.pending += 1;
        }
        map.set(provider, bucket);
    }
    return [...map.values()]
        .sort((left, right) => (right.pending - left.pending) || (right.total - left.total))
        .slice(0, 3);
});

/** 流光只在「进行中且没签满」时跑（签满 / 未开跑不流动） */
const flowing = computed(() => {
    const value = rate.value;
    if (value === null) {
        return false;
    }
    return value > 0 && value < 100 && props.makeup?.running === true;
});
</script>

<template>
    <section class="ro-checkin">
        <div class="ro-checkin-head">
            <h2 class="ro-band-title">今日签到</h2>
            <span class="ro-state" :class="stateTone">{{ stateText }}</span>
        </div>

        <template v-if="counts">
            <div class="ro-checkin-main">
                <span class="ro-checkin-num">
                    {{ fmtInt(counts.done) }}<i>/{{ fmtInt(counts.total) }}</i>
                </span>
                <span class="ro-checkin-pct">{{ rate === null ? '—' : `${rate}%` }}</span>
            </div>
            <div class="ro-progress" :class="{ 'is-flowing': flowing }">
                <i :style="{ width: `${rate === null ? 0 : rate}%` }">
                    <em class="ro-flow"></em>
                </i>
            </div>
            <div class="ro-checkin-nums">
                <span>待签 <b>{{ fmtInt(counts.pending) }}</b></span>
                <span :class="{ 'is-danger': Number(counts.failed) > 0 }">失败 <b>{{ fmtInt(counts.failed) }}</b></span>
                <span>下一轮 <b>{{ nextRunText }}</b></span>
            </div>
            <div v-if="providers.length > 0" class="ro-checkin-chips">
                <span v-for="item in providers" :key="item.provider" :title="item.provider">
                    {{ providerLabel(item.provider, { withAccess: false }) }}
                    <b>{{ item.done }}/{{ item.total }}</b>
                </span>
            </div>
        </template>
        <div v-else class="ro-checkin-empty">
            签到读数没读到
            <span>Router 全天错峰签到；进度与逐号明细去「每日签到」页</span>
        </div>
    </section>
</template>

<style scoped>
.ro-checkin {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 9px 14px;
}

.ro-checkin-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 0 0 auto;
}

.ro-band-title {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--ro-text);
    white-space: nowrap;
}

.ro-state {
    padding: 1px 7px;
    border-radius: 99px;
    font-size: 10px;
    line-height: 15px;
    white-space: nowrap;
}

.ro-state.ok {
    background: var(--ro-ok-soft);
    color: var(--ro-ok);
}

.ro-state.muted {
    background: var(--ro-panel-3);
    color: var(--ro-muted);
}

/* 大读数：已签 / 总数 */
.ro-checkin-main {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex: 0 0 auto;
}

.ro-checkin-num {
    font-family: var(--font-mono);
    font-size: 20px;
    font-weight: 650;
    color: var(--ro-text);
    font-variant-numeric: tabular-nums;
}

.ro-checkin-num i {
    font-size: 12px;
    font-style: normal;
    font-weight: 500;
    color: var(--ro-faint);
}

.ro-checkin-pct {
    font-family: var(--font-mono);
    font-size: 12px;
    color: var(--ro-brand);
}

/* 进度条：宽度过渡是唯一允许的非 transform 过渡（只改盒子宽度，不产生位移错觉） */
.ro-progress {
    position: relative;
    flex: 1 1 auto;
    min-width: 60px;
    height: 7px;
    border-radius: 99px;
    background: var(--ro-panel-3);
    overflow: hidden;
}

.ro-progress > i {
    position: relative;
    display: block;
    height: 100%;
    border-radius: 99px;
    background: linear-gradient(90deg, rgba(124, 131, 255, 0.85), rgba(56, 189, 248, 0.85));
    transition: width 0.3s var(--vr-ease);
    overflow: hidden;
}

/* 流光：条内一道白亮带平移 */
.ro-flow {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 40%;
    background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.4), transparent);
    opacity: 0;
}

.ro-progress.is-flowing .ro-flow {
    opacity: 1;
    animation: ro-checkin-flow 2.2s linear infinite;
}

.ro-checkin-nums {
    display: flex;
    align-items: center;
    gap: 12px;
    flex: 0 0 auto;
    font-size: 11px;
    color: var(--ro-muted);
    white-space: nowrap;
}

.ro-checkin-nums b {
    font-family: var(--font-mono);
    font-weight: 600;
    color: var(--ro-text-soft);
    font-variant-numeric: tabular-nums;
}

.ro-checkin-nums span.is-danger b {
    color: var(--ro-danger);
}

/* 渠道进度胶囊 */
.ro-checkin-chips {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 0 1 auto;
    overflow: hidden;
}

.ro-checkin-chips span {
    flex: 0 0 auto;
    padding: 1px 7px;
    border-radius: 99px;
    background: var(--ro-panel-2);
    font-size: 10px;
    color: var(--ro-muted);
    white-space: nowrap;
}

.ro-checkin-chips b {
    margin-left: 3px;
    font-family: var(--font-mono);
    font-weight: 600;
    color: var(--ro-text-soft);
}

.ro-checkin-empty {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex: 1 1 auto;
    font-size: 11px;
    color: var(--ro-faint);
}

.ro-checkin-empty span {
    font-size: 10.5px;
    color: var(--ro-muted);
}

@keyframes ro-checkin-flow {
    from {
        transform: translateX(-100%);
    }

    to {
        transform: translateX(300%);
    }
}

/* 窄屏：胶囊先让位，读数与进度保留 */
@media (max-width: 1280px) {
    .ro-checkin-chips {
        display: none;
    }
}

@media (prefers-reduced-motion: reduce) {
    .ro-progress > i {
        transition: none;
    }

    .ro-progress.is-flowing .ro-flow {
        animation: none;
        opacity: 0;
    }
}
</style>
