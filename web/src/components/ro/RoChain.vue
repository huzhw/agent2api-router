<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import ProviderLogo from '../ProviderLogo.vue';
import { fmtClock, fmtDuration, fmtInt, fmtTokensZh } from '../../format.js';
import { providerLabel } from '../../composables/useChannelMeta.js';
import { useFreshKeys } from './useRoMotion.js';
import {
    accountText,
    isOkRow,
    shortProviderOf,
    shortSession,
    statusToneOf
} from './roFormat.js';

/**
 * 段 2 · 实时链路：会话 → 请求，曲线汇流（页面主体大卡）。
 *
 * 版式：左窄列摆会话节点，右宽列摆请求大列表（一行一次请求），
 * 中间一条曲线槽：每个会话画一条贝塞尔曲线，连到它**自己那段请求的第一行**。
 *
 * 为什么请求列表按会话分组排，而不是全局按时间混排：
 * 混排时老会话的最新请求可能落在可视区之外，曲线就断了（节点孤零零挂着）；
 * 分组后每个会话的请求连续排，最新一条必然是自己那段的第一行，曲线永远连得上，
 * 也顺带看得出「这个会话都发了哪些请求」。组内仍按时间倒序，组间按最近活动倒序。
 *
 * 纵向坐标全部由行高常量算出，不测 DOM 行位置：
 * 第 j 行中心 = j × 行高 + 行高 / 2；会话节点中心 = 它那段的垂直中心。
 * 行高常量以 CSS 变量写进根节点，JS 与 CSS 不会各写一份漂开。
 *
 * 行数按卡片可视高度算（ResizeObserver 实测），正好铺满、列表不内滚 ——
 * 一内滚，会话节点就会跟着滚动内容跑出屏幕。
 *
 * 口径红线：
 * 1. 会话「换号 M 次」优先用 monitor.switches.bySession（后端按当天流水算），
 *    当天流水没有这个会话时才退回内存流水累加 —— 重启后内存只剩几条也不能显示 0；
 * 2. 「跨度」是首次尝试到末次尝试的墙钟时间（含排队与重试间隔），不是逐次耗时之和。
 */
const props = defineProps({
    /** 最近 100 条请求流水（每行一次尝试） */
    requests: { type: Array, default: () => [] },
    /** 最近 100 条换号流水 */
    switches: { type: Array, default: () => [] },
    /** monitor：取 switches.bySession、今日换号总数、Top 渠道 / 模型 */
    monitor: { type: Object, default: null },
    /** 运行态：取处理中合计（决定曲线流不流动） */
    status: { type: Object, default: null }
});

// ── 版面几何（JS 与 CSS 共用这一组常量） ──────────────────────
/** 会话列宽：链路卡收窄后会话只放短 id 与两行小字，164 够用 */
const SESSION_W = 164;
/** 曲线槽宽（曲线横向跨度）：短一档，给请求列多让 16px */
const GUTTER_W = 72;
/** 会话节点自身高度 */
const SESSION_H = 56;
/** 请求行高 */
const REQUEST_ROW_H = 38;
/** 最多画几条会话曲线（再多就是蜘蛛网） */
const MAX_SESSIONS = 10;
/** 没测到可视高度时的兜底行数（首帧 / 隐藏页签用） */
const FALLBACK_ROWS = 9;
/** 最少列几行 */
const MIN_ROWS = 4;
/** 单个会话最多露几行（大会话不能把整屏吃掉，别的会话就看不见了） */
const GROUP_MAX_ROWS = 4;

/** 根节点上的 CSS 变量：CSS 侧只读这几个值，不再写死像素 */
const layoutVars = {
    '--ro-session-w': `${SESSION_W}px`,
    '--ro-gutter-w': `${GUTTER_W}px`,
    '--ro-session-h': `${SESSION_H}px`,
    '--ro-request-row-h': `${REQUEST_ROW_H}px`
};

// ── 数据整理 ────────────────────────────────────────────────

/** 换号事件按 requestId 归组 */
const switchByRequest = computed(() => {
    const map = new Map();
    for (const event of props.switches) {
        const id = String(event?.requestId ?? '');
        if (!id) {
            continue;
        }
        const list = map.get(id) ?? [];
        list.push(event);
        map.set(id, list);
    }
    return map;
});

/**
 * 链路：同一 requestId 的多次尝试串成一条，结果看最后一次尝试。
 * 内存流水只保最近若干条，首条 attempt > 1 时标「前段已滚出」，不假装完整。
 */
const chains = computed(() => {
    const grouped = new Map();
    props.requests.forEach((row, index) => {
        let key = String(row?.requestId ?? '');
        if (!key) {
            key = `anon-${row?.ts ?? 0}-${index}`;
        }
        const item = grouped.get(key) ?? { id: key, rows: [] };
        item.rows.push(row);
        grouped.set(key, item);
    });

    const list = [];
    for (const [id, item] of grouped) {
        const rows = [...item.rows].sort((left, right) => {
            const attemptDiff = (Number(left.attempt) || 0) - (Number(right.attempt) || 0);
            if (attemptDiff !== 0) {
                return attemptDiff;
            }
            return (Number(left.ts) || 0) - (Number(right.ts) || 0);
        });
        const last = rows[rows.length - 1];
        const first = rows[0];
        list.push({
            id,
            attempts: rows,
            switches: switchByRequest.value.get(id) ?? [],
            startedAt: Number(first?.ts) || 0,
            endedAt: Number(last?.ts) || 0,
            ok: isOkRow(last),
            last,
            truncatedHead: (Number(first?.attempt) || 1) > 1,
            sessionId: String(last?.sessionId ?? '')
        });
    }
    list.sort((left, right) => right.endedAt - left.endedAt);
    return list;
});

/** 会话 → 今日换号次数（后端按当天流水算，不受内存条数影响） */
const switchCountBySession = computed(() => {
    const map = new Map();
    for (const item of props.monitor?.switches?.bySession ?? []) {
        map.set(String(item.sessionId), Number(item.count) || 0);
    }
    return map;
});

/**
 * 会话分组：同一 sessionId 归一组，组内请求按最近活动倒序，组间也按最近活动倒序。
 * 没有 sessionId 的请求各自成匿名会话。
 */
const sessionGroups = computed(() => {
    const groups = new Map();
    for (const chain of chains.value) {
        const key = chain.sessionId ? `s:${chain.sessionId}` : `c:${chain.id}`;
        let group = groups.get(key);
        if (!group) {
            group = { key, sessionId: chain.sessionId, chains: [], lastAt: 0, fail: 0 };
            groups.set(key, group);
        }
        group.chains.push(chain);
        group.lastAt = Math.max(group.lastAt, chain.endedAt);
        if (!chain.ok) {
            group.fail += 1;
        }
    }

    const list = [];
    for (const group of groups.values()) {
        group.chains.sort((left, right) => right.endedAt - left.endedAt);
        const todaySwitches = group.sessionId ? switchCountBySession.value.get(group.sessionId) : undefined;
        let switchCount = 0;
        if (todaySwitches !== undefined) {
            switchCount = todaySwitches;
        } else {
            // 当天流水没有这个会话：退回内存流水累加，不能显示 0
            for (const chain of group.chains) {
                switchCount += chain.switches.length;
            }
        }
        list.push({
            key: group.key,
            sessionId: group.sessionId,
            title: group.sessionId ? shortSession(group.sessionId) : shortId(group.chains[0].id),
            full: group.sessionId || group.chains[0].id,
            chains: group.chains,
            requestCount: group.chains.length,
            switchCount,
            failCount: group.fail,
            lastAt: group.lastAt,
            tone: group.fail > 0 ? 'warn' : 'ok'
        });
    }
    list.sort((left, right) => right.lastAt - left.lastAt);
    return list;
});

// ── 可视高度与列出行数 ──────────────────────────────────────

/**
 * 列表可视高度（px）。挂载后测一次，尺寸变化由 ResizeObserver 重测。
 * 行数必须正好铺满可视区：行多了要内滚（会话节点会被滚出屏幕），行少了底下留一大块空白。
 */
const viewportHeight = ref(0);
/** 可视区元素引用 */
const wrapRef = ref(null);
let resizeObserver = null;

/** 实际列出的请求行数 */
const visibleRowCount = computed(() => {
    if (viewportHeight.value <= 0) {
        return FALLBACK_ROWS;
    }
    return Math.max(MIN_ROWS, Math.floor(viewportHeight.value / REQUEST_ROW_H));
});

/**
 * 可见的会话组：按组顺序往下列，累计行数到上限为止。
 * 每组至少露第一行（第一行就是曲线终点，不能截掉），单组最多 GROUP_MAX_ROWS 行 ——
 * 一个 68 次请求的大会话不能把整屏吃掉，否则别的会话连节点都看不见。
 */
const visibleGroups = computed(() => {
    const limit = visibleRowCount.value;
    const out = [];
    let used = 0;
    for (const group of sessionGroups.value) {
        if (used >= limit) {
            break;
        }
        if (out.length >= MAX_SESSIONS) {
            break;
        }
        // 单组行数：受「剩余空间」与「单组上限」两个约束，至少 1 行
        const room = Math.min(limit - used, GROUP_MAX_ROWS);
        const rows = group.chains.slice(0, Math.max(1, room));
        out.push({
            ...group,
            rows,
            startRow: used,
            rowCount: rows.length,
            truncated: rows.length < group.chains.length,
            // 节点纵向中心：这一段的垂直中心（与行高常量同一套算法）
            centerY: (used + rows.length / 2) * REQUEST_ROW_H
        });
        used += rows.length;
    }
    return out;
});

/** 画布高度：至少铺满可视区（行少时也不让会话列悬在半空） */
const canvasHeight = computed(() => Math.max(
    visibleGroups.value.reduce((sum, group) => sum + group.rowCount, 0) * REQUEST_ROW_H,
    viewportHeight.value,
    REQUEST_ROW_H
));

/** 请求列表被截掉多少条 */
const hiddenRequestCount = computed(() => Math.max(0, chains.value.length - visibleRowCount.value));

/** 没露出的会话组数 */
const hiddenSessionCount = computed(() => Math.max(0, sessionGroups.value.length - visibleGroups.value.length));

// ── 请求行 ──────────────────────────────────────────────────

/**
 * 拍平成一维行（模板逐行渲染），每行带所属组与行号。
 * 行号用来算纵坐标（曲线终点）与组内首行的强调线。
 */
const requestRows = computed(() => {
    const list = [];
    for (const group of visibleGroups.value) {
        group.rows.forEach((chain, offset) => {
            const last = chain.last ?? {};
            const attemptCount = chain.attempts.length;
            // 单次尝试看这一次自己的耗时；多次尝试看首末墙钟跨度（含排队与重试间隔）
            const spanText = attemptCount === 1
                ? fmtDuration(last?.durationMs)
                : fmtDuration(Math.max(0, chain.endedAt - chain.startedAt));
            const tokens = Number(last?.totalTokens) || 0;
            list.push({
                id: chain.id,
                groupKey: group.key,
                isGroupHead: offset === 0,
                timeText: fmtClock(chain.endedAt),
                requestTitle: shortId(chain.id),
                requestFull: chain.id,
                /** 这一段还有多少条没露出来（只标在组末行，提示这段被截断） */
                groupRest: offset === group.rows.length - 1 && group.truncated
                    ? group.requestCount - group.rowCount
                    : 0,
                provider: String(last?.provider ?? ''),
                providerLabel: providerLabel(String(last?.provider ?? ''), { withAccess: false }),
                channelText: shortProviderOf(last?.provider),
                model: String(last?.upstreamModel ?? '') || '—',
                attemptCount,
                attemptSwitches: chain.switches.length,
                account: accountText(last ?? {}),
                resultText: resultTextOf(last),
                resultTone: statusToneOf(last),
                resultTitle: String(last?.error ?? ''),
                spanLabel: attemptCount === 1 ? '耗时' : '跨度',
                spanText,
                tokenText: tokens > 0 ? fmtTokensZh(tokens) : '',
                ok: chain.ok
            });
        });
    }
    return list;
});

// ── 曲线几何 ────────────────────────────────────────────────

/** 三次贝塞尔：出线水平、入线水平，控制点横向外扩，读起来像「汇流」而不是折线 */
function curvePath(x1, y1, x2, y2) {
    const span = Math.max(14, (x2 - x1) * 0.45);
    return `M${x1} ${y1} C${x1 + span} ${y1} ${x2 - span} ${y2} ${x2} ${y2}`;
}

/**
 * 每个会话一条曲线：起点在会话节点右缘中点（段中心），终点在该段第一行（最新那条请求）左缘中点。
 * 分组排列保证终点一定在可视区内，不会出现「节点挂着但没有线」。
 */
const curves = computed(() => {
    return visibleGroups.value.map((group) => {
        const y1 = group.centerY;
        const y2 = group.startRow * REQUEST_ROW_H + REQUEST_ROW_H / 2;
        return {
            key: group.key,
            tone: group.tone,
            /** 起点纵坐标（会话节点中心） */
            y1,
            /** 终点纵坐标（该段首行中心） */
            y2,
            d: curvePath(SESSION_W, y1, SESSION_W + GUTTER_W, y2)
        };
    });
});

// ── 交互与动效 ──────────────────────────────────────────────

/** 悬停的会话 key：悬停时只亮这一条曲线，其余淡化 */
const hoverKey = ref('');

/** 处理中合计：决定曲线上的虚线流不流动 */
const inflight = computed(() => {
    const list = props.status?.channels ?? [];
    return list.reduce((sum, channel) => sum + (Number(channel.inFlight) || 0), 0);
});

const busy = computed(() => inflight.value > 0);

/** 新到的请求行：只给头部几条挂入场动画 */
const freshRows = useFreshKeys(requestRows, item => item.id);

/** 今日换号总数 */
const switchTotal = computed(() => {
    const count = props.monitor?.switches?.count;
    return count === undefined || count === null ? '—' : fmtInt(count);
});

/** 顶部小字汇总：Top 渠道 / Top 模型（极简文字，不做大图表） */
const topChannels = computed(() => (props.monitor?.byChannel ?? []).slice(0, 2));
const topModels = computed(() => (props.monitor?.byModel ?? []).slice(0, 2));

/** 悬停态跟着数据走：被刷掉的会话不能继续留在高亮里 */
watch(sessionGroups, (groups) => {
    if (!hoverKey.value) {
        return;
    }
    const alive = groups.some(group => group.key === hoverKey.value);
    if (!alive) {
        hoverKey.value = '';
    }
});

function hoverOn(key) {
    hoverKey.value = key;
}

function hoverOff() {
    hoverKey.value = '';
}

/** requestId 短显：尾 8 位（同一个前缀的请求太多，前缀区分不开） */
function shortId(id) {
    const text = String(id ?? '');
    return text.length > 10 ? `…${text.slice(-8)}` : text;
}

/**
 * 结果徽章文案：成功 / 限流 / 冷却 / 中断 / 上游错误 / 失败。
 * 429 是限流，401·403 是账号或渠道被冷却，5xx 是上游错误，
 * 没回 HTTP 就断的是中断 —— 不都糊成「失败」。
 */
function resultTextOf(step) {
    if (isOkRow(step)) {
        return '成功';
    }
    const code = Number(step?.status);
    if (code === 429) {
        return '限流';
    }
    if (code === 401 || code === 403) {
        return '冷却';
    }
    if (Number.isFinite(code) && code >= 500) {
        return '上游错误';
    }
    if (Number.isFinite(code) && code > 0) {
        return `HTTP ${code}`;
    }
    if (step?.error) {
        return '中断';
    }
    return '失败';
}

// ── 生命周期 ────────────────────────────────────────────────

/** 测量可视区高度；变化超过 1px 才写（避免浮点抖动引发无谓重渲染） */
function measureViewport() {
    const element = wrapRef.value;
    if (!element) {
        return;
    }
    const height = element.getBoundingClientRect().height;
    if (height > 0 && Math.abs(height - viewportHeight.value) > 1) {
        viewportHeight.value = height;
    }
}

onMounted(() => {
    measureViewport();
    // 卡片高度随窗口 / 侧栏 / 页面布局变化，用 ResizeObserver 跟住（比监听 window.resize 准）
    if (typeof ResizeObserver === 'function' && wrapRef.value) {
        resizeObserver = new ResizeObserver(() => measureViewport());
        resizeObserver.observe(wrapRef.value);
    }
});

onBeforeUnmount(() => {
    if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
    }
});
</script>

<template>
    <section class="ro-chain" :style="layoutVars">
        <header class="ro-chain-head">
            <h2 class="ro-band-title">实时链路</h2>
            <span class="ro-chain-flow">会话 → 请求</span>
            <span class="ro-chain-node" :class="{ 'is-busy': busy }">处理中 {{ fmtInt(inflight) }}</span>
            <span class="ro-chain-sum">
                <span class="ro-sum-group">
                    Top 渠道
                    <template v-for="row in topChannels" :key="row.provider">
                        <em :title="row.provider">{{ shortProviderOf(row.provider) }}</em><b>{{ fmtInt(row.requests) }}</b>
                    </template>
                </span>
                <span class="ro-sum-group">
                    Top 模型
                    <template v-for="row in topModels" :key="row.model">
                        <em :title="row.model">{{ row.model }}</em><b>{{ fmtInt(row.requests) }}</b>
                    </template>
                </span>
                <span class="ro-sum-group">今日换号 <b>{{ switchTotal }}</b></span>
                <span v-if="hiddenRequestCount > 0" class="ro-sum-group">
                    另有 <b>{{ fmtInt(hiddenRequestCount) }}</b> 条更早
                </span>
            </span>
        </header>

        <div ref="wrapRef" class="ro-flow-wrap">
            <div class="ro-flow-cols" :style="{ height: `${canvasHeight}px` }">
                <!-- 曲线层：绝对定位盖在两列之间的槽上，随内容一起排（不滚动，不会漂） -->
                <svg
                    class="ro-curves"
                    :width="SESSION_W + GUTTER_W"
                    :height="canvasHeight"
                    :viewBox="`0 0 ${SESSION_W + GUTTER_W} ${canvasHeight}`"
                    aria-hidden="true"
                >
                    <g
                        v-for="curve in curves"
                        :key="curve.key"
                        class="ro-curve"
                        :class="[
                            `tone-${curve.tone}`,
                            {
                                'is-dim': hoverKey && hoverKey !== curve.key,
                                'is-active': hoverKey === curve.key,
                                'is-busy': busy
                            }
                        ]"
                    >
                        <path class="ro-curve-base" :d="curve.d" />
                        <path v-if="busy" class="ro-curve-pulse" :d="curve.d" />
                        <circle class="ro-curve-port" :cx="SESSION_W" :cy="curve.y1" r="2.5" />
                        <!-- 终点圆点：落在该段首行（最新那条请求）左缘，让「汇入」有落点 -->
                        <circle class="ro-curve-tip" :cx="SESSION_W + GUTTER_W" :cy="curve.y2" r="2.5" />
                    </g>
                </svg>

                <!-- 列 1：会话节点（绝对定位到各自那段的垂直中心，与曲线起点同一算法） -->
                <div class="ro-sessions">
                    <button
                        v-for="group in visibleGroups"
                        :key="group.key"
                        class="ro-session"
                        :class="[`tone-${group.tone}`, { 'is-active': hoverKey === group.key }]"
                        :style="{ top: `${group.centerY}px` }"
                        :title="group.full"
                        @mouseenter="hoverOn(group.key)"
                        @mouseleave="hoverOff"
                        @focus="hoverOn(group.key)"
                        @blur="hoverOff"
                    >
                        <span class="ro-session-main">{{ group.title }}</span>
                        <span class="ro-session-sub">{{ group.requestCount }} 次请求 · 换号 {{ group.switchCount }}</span>
                        <span class="ro-tag" :class="group.failCount > 0 ? 'danger' : 'ok'">
                            {{ group.failCount > 0 ? `失败 ${group.failCount}` : '全部成功' }}
                        </span>
                    </button>
                    <div v-if="visibleGroups.length === 0" class="ro-empty">最近还没有请求</div>
                    <div v-else-if="hiddenSessionCount > 0" class="ro-session-more">
                        另有 {{ hiddenSessionCount }} 个会话
                    </div>
                </div>

                <!-- 列 2：曲线槽（只占位） -->
                <div class="ro-gutter"></div>

                <!-- 列 3：请求大列表（按会话分组，组内时间倒序） -->
                <div class="ro-requests">
                    <div
                        v-for="row in requestRows"
                        :key="row.id"
                        class="ro-request"
                        :class="{
                            'is-new': freshRows.has(row.id),
                            'is-head': row.isGroupHead,
                            'is-active': hoverKey === row.groupKey
                        }"
                        @mouseenter="hoverOn(row.groupKey)"
                        @mouseleave="hoverOff"
                    >
                        <span class="ro-request-time">{{ row.timeText }}</span>
                        <span class="ro-request-id" :title="row.requestFull">{{ row.requestTitle }}</span>
                        <span class="ro-request-model" :title="`${row.channelText} · ${row.model}`">
                            <ProviderLogo :provider="row.provider" :label="row.providerLabel" :size="12" :radius="3" />
                            <em>{{ row.channelText }}</em>
                            <b>{{ row.model }}</b>
                        </span>
                        <span class="ro-request-attempt" :title="row.account">
                            <template v-if="row.attemptCount > 1">{{ row.attemptCount }} 次尝试 · 换号 {{ row.attemptSwitches }}</template>
                            <template v-else>1 次尝试</template>
                        </span>
                        <span class="ro-request-result" :class="`tone-${row.resultTone}`" :title="row.resultTitle">
                            {{ row.resultText }}
                        </span>
                        <span class="ro-request-span">
                            {{ row.spanText }}<template v-if="row.tokenText"> · {{ row.tokenText }}</template>
                        </span>
                        <!-- 这段被截断：组末行标出还有几条，不假装这就是全部 -->
                        <i v-if="row.groupRest > 0" class="ro-request-rest">+{{ row.groupRest }}</i>
                    </div>
                    <div v-if="requestRows.length === 0" class="ro-empty">最近还没有请求</div>
                </div>
            </div>
        </div>
    </section>
</template>

<style scoped>
/* ── 段容器：一张白卡 ─────────────────────────────────────── */
.ro-chain {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
    padding: 16px 18px 12px;
    border-radius: 16px;
    background: var(--ro-panel);
    box-shadow: var(--ro-card-shadow);
    overflow: hidden;
}

.ro-chain-head {
    display: flex;
    align-items: center;
    gap: 10px;
    flex: 0 0 auto;
    padding-bottom: 12px;
}

.ro-band-title {
    margin: 0;
    font-size: 16px;
    font-weight: 700;
    color: var(--ro-text);
    white-space: nowrap;
}

.ro-chain-flow {
    font-size: 11.5px;
    color: var(--ro-faint);
    white-space: nowrap;
}

.ro-chain-node {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 10px;
    border-radius: 99px;
    background: var(--ro-ok-soft);
    color: var(--ro-ok);
    font-size: 11px;
    font-weight: 600;
    line-height: 17px;
    white-space: nowrap;
}

.ro-chain-node::before {
    content: '';
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: currentColor;
}

.ro-chain-node.is-busy::before {
    animation: ro-node-breathe 1.6s ease-in-out infinite alternate;
}

/* 顶部小字汇总：极简文字，不做大图表 */
.ro-chain-sum {
    display: flex;
    align-items: baseline;
    gap: 16px;
    min-width: 0;
    margin-left: auto;
    overflow: hidden;
    font-size: 11px;
    color: var(--ro-faint);
    white-space: nowrap;
}

.ro-sum-group {
    display: inline-flex;
    align-items: baseline;
    flex: 0 1 auto;
    gap: 5px;
    min-width: 0;
}

.ro-sum-group em {
    max-width: 118px;
    overflow: hidden;
    font-style: normal;
    color: var(--ro-muted);
    text-overflow: ellipsis;
}

.ro-sum-group b {
    font-family: var(--font-mono);
    font-weight: 650;
    color: var(--ro-text-soft);
    font-variant-numeric: tabular-nums;
}

/* ── 容器与三列布局 ──────────────────────────────────────── */
/* 不内滚：行数按可视高度算过，正好铺满；一内滚会话节点就会跟着内容滚出屏幕 */
.ro-flow-wrap {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
}

/* 三列：会话 | 曲线槽 | 请求；曲线层绝对定位在这一层上 */
.ro-flow-cols {
    position: relative;
    display: grid;
    grid-template-columns: var(--ro-session-w) var(--ro-gutter-w) minmax(0, 1fr);
    align-items: start;
    min-width: 0;
}

/* ── 曲线层 ──────────────────────────────────────────────── */
.ro-curves {
    position: absolute;
    top: 0;
    left: 0;
    overflow: visible;
    pointer-events: none;
}

.ro-curve-base {
    fill: none;
    stroke: var(--ro-brand);
    stroke-width: 1.6;
    stroke-linecap: round;
    opacity: 0.55;
    transition: opacity 0.18s var(--vr-ease);
}

.ro-curve.tone-warn .ro-curve-base {
    stroke: var(--ro-warn);
}

.ro-curve.is-dim .ro-curve-base {
    opacity: 0.1;
}

.ro-curve.is-active .ro-curve-base {
    opacity: 1;
    stroke-width: 2.2;
}

/* 流动虚线：只有处理中才跑；dasharray 与 offset 同周期，循环无缝 */
.ro-curve-pulse {
    fill: none;
    stroke: var(--ro-brand);
    stroke-width: 2.2;
    stroke-linecap: round;
    stroke-dasharray: 5 27;
    opacity: 0.85;
    animation: ro-flow 2.2s linear infinite;
}

.ro-curve.tone-warn .ro-curve-pulse {
    stroke: var(--ro-warn);
}

.ro-curve.is-dim .ro-curve-pulse {
    opacity: 0.12;
}

/* 起点小圆点：贴着会话节点右缘 */
.ro-curve-port {
    fill: var(--ro-brand);
    opacity: 0.55;
}

/* 终点小圆点：落在该段首行左缘，稍实一点（汇入的落点） */
.ro-curve-tip {
    fill: var(--ro-brand);
    opacity: 0.8;
}

.ro-curve.tone-warn .ro-curve-port,
.ro-curve.tone-warn .ro-curve-tip {
    fill: var(--ro-warn);
}

.ro-curve.is-dim .ro-curve-port,
.ro-curve.is-dim .ro-curve-tip {
    opacity: 0.12;
}

/* ── 列 1：会话节点（绝对定位到各自那段的垂直中心） ──────── */
.ro-sessions {
    position: relative;
    min-width: 0;
    height: 100%;
}

.ro-session {
    position: absolute;
    left: 0;
    right: 8px;
    /* top 由 JS 写：段垂直中心；translateY(-50%) 让节点中心压在坐标上 */
    transform: translateY(-50%);
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    height: var(--ro-session-h);
    padding: 6px 11px;
    border: 1px solid var(--ro-line);
    border-radius: 11px;
    background: var(--ro-panel);
    text-align: left;
    cursor: pointer;
    transition: border-color 0.16s var(--vr-ease), background-color 0.16s var(--vr-ease);
}

.ro-session:hover,
.ro-session.is-active {
    border-color: var(--ro-brand);
    background: var(--ro-brand-soft);
}

.ro-session-main {
    overflow: hidden;
    font-family: var(--font-mono);
    font-size: 12px;
    font-weight: 700;
    line-height: 1.3;
    color: var(--ro-text);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-session-sub {
    overflow: hidden;
    font-size: 10px;
    color: var(--ro-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-tag {
    position: absolute;
    right: 8px;
    bottom: 6px;
    padding: 0 5px;
    border-radius: 5px;
    font-size: 9.5px;
    font-weight: 600;
    line-height: 14px;
}

.ro-tag.ok {
    background: var(--ro-ok-soft);
    color: var(--ro-ok);
}

.ro-tag.danger {
    background: var(--ro-danger-soft);
    color: var(--ro-danger);
}

/* 「另有 N 个会话」贴底绝对定位：不参与节点定位 */
.ro-session-more {
    position: absolute;
    left: 0;
    right: 8px;
    bottom: 0;
    padding: 2px 2px 0;
    font-size: 10px;
    color: var(--ro-faint);
}

/* ── 列 3：请求大列表 ────────────────────────────────────── */
.ro-requests {
    display: flex;
    flex-direction: column;
    min-width: 0;
}

/* 行高固定：曲线纵坐标按这个行高算，改这里必须同步改 REQUEST_ROW_H */
.ro-request {
    display: grid;
    grid-template-columns: 6% 12% minmax(0, 1fr) 14% 8% 16%;
    align-items: center;
    gap: 10px;
    height: var(--ro-request-row-h);
    min-width: 0;
    padding: 0 10px;
    border-radius: 7px;
    border-bottom: 1px solid #f4f6fa;
    font-size: 11.5px;
    color: var(--ro-text-soft);
    transition: background-color 0.14s var(--vr-ease);
}

/* 组首行（= 曲线终点）：加一道深一档的上边线，一眼看出这是另一段会话的开头 */
.ro-request.is-head {
    border-top: 1px solid #e6eaf2;
}

.ro-request:hover,
.ro-request.is-active {
    background: #f7f9fd;
}

.ro-request.is-new {
    animation: ro-row-in 0.24s var(--vr-ease) both;
}

.ro-request-time {
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--ro-faint);
    font-variant-numeric: tabular-nums;
}

.ro-request-id {
    overflow: hidden;
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--ro-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-request-model {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.ro-request-model em {
    flex: 0 0 auto;
    overflow: hidden;
    max-width: 40%;
    font-style: normal;
    font-weight: 600;
    color: var(--ro-text);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-request-model b {
    overflow: hidden;
    flex: 1 1 auto;
    min-width: 0;
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 500;
    color: var(--ro-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-request-attempt {
    overflow: hidden;
    font-size: 10.5px;
    color: var(--ro-faint);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-request-result {
    font-weight: 700;
    white-space: nowrap;
}

.ro-request-result.tone-ok {
    color: var(--ro-ok);
}

.ro-request-result.tone-warn {
    color: var(--ro-warn);
}

.ro-request-result.tone-danger {
    color: var(--ro-danger);
}

.ro-request-span {
    overflow: hidden;
    padding-right: 30px;
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--ro-muted);
    text-align: right;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

/* 段末「还有 N 条」：绝对定位到行右缘，不挤占读数列（否则会把读数挤出去） */
.ro-request {
    position: relative;
}

.ro-request-rest {
    position: absolute;
    right: -2px;
    top: 50%;
    transform: translateY(-50%);
    padding: 0 3px;
    border-radius: 4px;
    background: var(--ro-panel-3);
    color: var(--ro-muted);
    font-style: normal;
    font-size: 9px;
    line-height: 13px;
}

.ro-empty {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 80px;
    font-size: 12px;
    color: var(--ro-faint);
}

@keyframes ro-flow {
    from {
        stroke-dashoffset: 0;
    }

    to {
        stroke-dashoffset: -32;
    }
}

@keyframes ro-row-in {
    from {
        opacity: 0;
        transform: translateX(-6px);
    }

    to {
        opacity: 1;
        transform: translateX(0);
    }
}

@keyframes ro-node-breathe {
    from {
        opacity: 0.45;
    }

    to {
        opacity: 0.12;
    }
}

/* 窄屏：汇总让位，请求行收窄 */
@media (max-width: 1280px) {
    .ro-chain-sum {
        display: none;
    }

    .ro-request {
        grid-template-columns: 15% minmax(0, 1fr) 20% 10% 17%;
    }

    .ro-request-id {
        display: none;
    }
}

@media (prefers-reduced-motion: reduce) {
    .ro-request.is-new,
    .ro-chain-node.is-busy::before,
    .ro-curve-pulse {
        animation: none;
    }

    .ro-curve-base {
        transition: none;
    }
}
</style>
