<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import RoUsage from '../components/ro/RoUsage.vue';
import RoChain from '../components/ro/RoChain.vue';
import RoCheckin from '../components/ro/RoCheckin.vue';
import RoDiagnostics from '../components/ro/RoDiagnostics.vue';
import { fetchLocks, fetchMakeupStatus, fetchMetrics, fetchMonitor, fetchRequests, fetchRouterOverview, fetchStatus, fetchSwitches, fetchTaskFails } from '../api.js';
import { fmtClock, fmtInt } from '../format.js';
import { accessLabelOf, ensureChannelMeta } from '../composables/useChannelMeta.js';

/**
 * 路由中心 · 运行监控（默认首页）——三段流水线的外壳。
 *
 * 一屏三段，自上而下按「今天跑了多少 → 此刻在跑什么 → 签到收尾」排：
 * 1. 今日用量（RoUsage）：KPI、分钟柱、按接入、结构条；
 * 2. 实时链路（RoChain）：会话 → 请求 → 尝试 → 结果的横向流水线；
 * 3. 今日签到（RoCheckin）：进度、待签、下一轮；
 * 另有一条次级诊断带（RoDiagnostics）挂在链路下方，默认收起。
 *
 * 外壳只做四件事：取数（保持原有节奏）、状态带（运行时长 / 接入 / 处理中 / 排队 / 惩罚存储）、
 * 告警（徽标 + 抽屉，读取失败也进抽屉，不静默）、深色主题变量（只挂 .ro-page，不碰 :root）。
 *
 * 取数节奏与改造前一致：运行态 / 流水 / 锁 5 秒，今日统计 / 接入健康 / 实测 15 秒，
 * 任务失败 60 秒，签到 60 秒。四段共用同一次 updatedAt，保证 requestId 与倒计时对得上。
 * 数据全部来自 Router 自己的运行态与流水，不打网关、不查库。
 */
const props = defineProps({
    /** 点「进入」时由外壳接走，切到对应子系统 */
    onOpenAccess: { type: Function, default: null }
});

const FAST_MS = 5000;
const SLOW_MS = 15000;
const FAILS_MS = 60000;
const MAKEUP_MS = 60000;

const status = ref(null);
const monitor = ref(null);
const overview = ref(null);
const requests = ref([]);
const switches = ref([]);
const taskFails = ref([]);
const locks = ref([]);
const metrics = ref(null);
const makeup = ref(null);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
/** 告警抽屉开合 */
const drawer = ref(false);

let fastTimer = null;
let slowTimer = null;
let failsTimer = null;
let makeupTimer = null;
let fastInFlight = false;
let slowInFlight = false;

/**
 * 快节奏读数：运行态与两份流水尾部（5 秒）。
 * 失败保留上次数据，只把原因显出来（状态带出红 chip、抽屉首条写全文）。
 * 锁与冷却一起拉：惩罚是「此刻」的状态，跟运行态同档刷新，倒计时才对得上。
 */
async function pullFast() {
    if (fastInFlight) {
        return;
    }
    fastInFlight = true;
    loading.value = true;
    try {
        const [statusData, requestData, switchData, lockData] = await Promise.all([
            fetchStatus(),
            fetchRequests(100),
            fetchSwitches(100),
            // 锁读不到不拖垮整轮：卡片显示上一次读数
            fetchLocks().catch(() => null)
        ]);
        status.value = statusData;
        requests.value = Array.isArray(requestData?.requests) ? requestData.requests : [];
        switches.value = Array.isArray(switchData?.switches) ? switchData.switches : [];
        if (lockData) {
            locks.value = Array.isArray(lockData.locks) ? lockData.locks : [];
        }
        error.value = '';
        updatedAt.value = Date.now();
    } catch (e) {
        error.value = e?.message || String(e);
    } finally {
        loading.value = false;
        fastInFlight = false;
    }
}

/** 慢节奏读数：今日统计、各接入健康与实测指标（15 秒） */
async function pullSlow() {
    if (slowInFlight) {
        return;
    }
    slowInFlight = true;
    try {
        const [monitorData, overviewData, metricsData] = await Promise.all([
            fetchMonitor(),
            fetchRouterOverview(),
            // 实测读不到不拖垮整轮：卡片显示「没读到」
            fetchMetrics().catch(() => null)
        ]);
        monitor.value = monitorData;
        overview.value = overviewData;
        if (metricsData) {
            metrics.value = metricsData;
        }
    } catch (e) {
        // 今日统计读不到不覆盖上次数据；错误由快节奏那条统一显示
        if (!updatedAt.value) {
            error.value = e?.message || String(e);
        }
    } finally {
        slowInFlight = false;
    }
}

/** 定时任务失败台账（60 秒）：只取最近几条进告警清单 */
async function pullFails() {
    try {
        const data = await fetchTaskFails(6);
        taskFails.value = Array.isArray(data?.fails) ? data.fails : [];
    } catch {
        // 失败台账读不到不影响主面板
    }
}

/** 今日签到读数（60 秒） */
async function pullMakeup() {
    try {
        makeup.value = await fetchMakeupStatus();
    } catch {
        // 签到读数读不到不影响主面板；页面写「—」
    }
}

/** 手动刷新：四条一起拉 */
async function pullAll() {
    await Promise.all([pullFast(), pullSlow(), pullFails(), pullMakeup()]);
}

// ── 运行态读数 ──────────────────────────────────────────────

const accesses = computed(() => overview.value?.accesses ?? []);
const today = computed(() => monitor.value?.today ?? null);

/** 各渠道处理中合计（来自运行态，5 秒刷新） */
const inflight = computed(() => {
    const rows = status.value?.channels ?? [];
    return rows.reduce((sum, channel) => sum + (Number(channel.inFlight) || 0), 0);
});

const queueDepth = computed(() => Number(status.value?.queueDepth ?? monitor.value?.queueDepth ?? 0));

/** 接入健康数：启用且探活正常 */
const healthyAccesses = computed(() => accesses.value.filter(access => access.enabled === true && access.health?.ok === true).length);

/** 惩罚状态存储模式（Redis 写穿 / 内存降级 / 未启用） */
const persistenceText = computed(() => {
    const mode = String(status.value?.persistence?.mode ?? '');
    if (mode === 'redis') {
        return 'Redis';
    }
    if (mode === 'memory') {
        return '内存降级';
    }
    if (mode === 'disabled') {
        return '未启用';
    }
    return '—';
});

const persistenceWarn = computed(() => status.value?.persistence?.mode === 'memory');

/** 进程运行时长：3 天 2 小时 / 2 小时 13 分 / 13 分 */
const uptimeText = computed(() => {
    const total = Number(monitor.value?.uptimeSec);
    if (!Number.isFinite(total) || total < 0) {
        return '—';
    }
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (days > 0) {
        return `${days} 天 ${hours} 小时`;
    }
    if (hours > 0) {
        return `${hours} 小时 ${minutes} 分`;
    }
    return `${minutes} 分`;
});

// ── 告警 ────────────────────────────────────────────────────

/**
 * 告警清单：只放「现在要处理」的，正常状态不占位置。
 * 读取失败也在这里（原来是一条独立横幅，现在进抽屉首条，不丢信息）。
 */
const alerts = computed(() => {
    const list = [];

    if (error.value) {
        list.push({ tone: 'danger', text: `读取失败：${error.value}（下面是上次读到的数据）` });
    }

    if (monitor.value?.partial === true) {
        list.push({ tone: 'warn', text: '今日流水超过 20MB，统计只覆盖部分文件' });
    }

    for (const access of accesses.value) {
        if (access.enabled !== true) {
            continue;
        }
        if (access.health?.ok === true) {
            continue;
        }
        const detail = access.error || access.health?.detail || '未探到';
        list.push({ tone: 'danger', text: `${accessLabelOf(access.id)} 探活异常：${detail}` });
    }

    if (persistenceWarn.value) {
        list.push({ tone: 'warn', text: 'Redis 不可用，惩罚状态只在内存（重启会丢）' });
    }

    for (const fail of taskFails.value.slice(0, 3)) {
        const task = fail?.task || fail?.label || '定时任务';
        const message = fail?.message || '失败';
        list.push({ tone: 'danger', text: `${task} 失败：${message}` });
    }

    const poolWarnings = status.value?.poolAccountWarnings ?? [];
    if (poolWarnings.length > 0) {
        list.push({ tone: 'warn', text: `${poolWarnings.length} 个池组挂号不足，可能漏服务` });
    }

    const deadMembers = status.value?.poolDeadMembers ?? [];
    if (deadMembers.length > 0) {
        list.push({ tone: 'warn', text: `${deadMembers.length} 个池成员已消失或停用，正在倒计时摘除` });
    }

    const rebindFailures = status.value?.rebindFailures ?? [];
    if (rebindFailures.length > 0) {
        list.push({ tone: 'danger', text: `${rebindFailures.length} 个模型自动补挂失败` });
    }

    if (queueDepth.value > 0) {
        list.push({ tone: 'info', text: `当前有 ${fmtInt(queueDepth.value)} 个请求在排队` });
    }

    return list;
});

/** 告警按严重度分组：danger → warn → info（抽屉里按这个顺序排） */
const alertGroups = computed(() => {
    const order = ['danger', 'warn', 'info'];
    return order
        .map(tone => ({ tone, items: alerts.value.filter(item => item.tone === tone) }))
        .filter(group => group.items.length > 0);
});

const alertCount = computed(() => alerts.value.length);
const alertDanger = computed(() => alerts.value.some(item => item.tone === 'danger'));

/**
 * 状态点的色档：读取失败 / 接入探活失败 / 任务失败 → danger；
 * 内存降级 / 排队 → warn；其余 ok。
 */
const stripTone = computed(() => {
    if (error.value) {
        return 'danger';
    }
    if (alertDanger.value) {
        return 'danger';
    }
    if (persistenceWarn.value || queueDepth.value > 0) {
        return 'warn';
    }
    return 'ok';
});

function openDrawer() {
    drawer.value = true;
}

function closeDrawer() {
    drawer.value = false;
}

// ── 生命周期 ────────────────────────────────────────────────

onMounted(() => {
    pullAll();
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 id
    });
    fastTimer = setInterval(pullFast, FAST_MS);
    slowTimer = setInterval(pullSlow, SLOW_MS);
    failsTimer = setInterval(pullFails, FAILS_MS);
    makeupTimer = setInterval(pullMakeup, MAKEUP_MS);
});

onBeforeUnmount(() => {
    if (fastTimer) {
        clearInterval(fastTimer);
    }
    if (slowTimer) {
        clearInterval(slowTimer);
    }
    if (failsTimer) {
        clearInterval(failsTimer);
    }
    if (makeupTimer) {
        clearInterval(makeupTimer);
    }
});
</script>

<template>
    <div class="account-page fit-page ro-page">
        <!-- ── 状态带：一行 ─────────────────────────────── -->
        <div class="ro-strip">
            <span class="ro-strip-dot" :class="stripTone"></span>
            <span class="ro-strip-item">Router 运行 <b>{{ uptimeText }}</b></span>
            <span class="ro-strip-sep"></span>
            <span class="ro-strip-item">接入 <b>{{ healthyAccesses }}/{{ accesses.length }}</b> 正常</span>
            <span class="ro-strip-item">处理中 <b>{{ fmtInt(inflight) }}</b></span>
            <span class="ro-strip-item" :class="{ 'is-warn': queueDepth > 0 }">排队 <b>{{ fmtInt(queueDepth) }}</b></span>
            <span class="ro-strip-item" :class="{ 'is-warn': persistenceWarn }">惩罚状态 <b>{{ persistenceText }}</b></span>

            <button v-if="error" class="ro-strip-error" :title="error" @click="openDrawer">
                读取失败 · 旧数据
            </button>
            <button v-if="alertCount > 0" class="ro-alert-badge" :class="{ 'is-danger': alertDanger }" @click="openDrawer">
                <i></i>告警 {{ alertCount }}
            </button>

            <span class="ro-strip-time">每 5 秒刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
            <button class="ro-strip-refresh" :disabled="loading" @click="pullAll">刷新</button>
        </div>

        <!-- ── 首轮骨架 ──────────────────────────────────── -->
        <div v-if="!updatedAt && loading" class="ro-skeleton" aria-hidden="true">
            <div v-for="row in 3" :key="row" class="ro-skeleton-card"></div>
        </div>

        <!-- ── 空态 ──────────────────────────────────────── -->
        <div v-else-if="!status && !monitor" class="ro-empty">
            <p>还没读到运行态</p>
            <span>Router 启动后每 5 秒拉一次；先看服务日志有没有报错</span>
        </div>

        <!-- ── 三段流水线 ────────────────────────────────── -->
        <div v-else class="ro-body">
            <div class="ro-band ro-band-usage">
                <RoUsage :monitor="monitor" :today="today" :accesses="accesses" :updated-at="updatedAt" />
            </div>
            <div class="ro-band ro-band-chain">
                <RoChain :requests="requests" :switches="switches" :monitor="monitor" :status="status" />
            </div>
            <div class="ro-band ro-band-checkin">
                <RoCheckin :makeup="makeup" />
            </div>
            <RoDiagnostics
                :status="status"
                :locks="locks"
                :switches="switches"
                :metrics="metrics"
                :monitor="monitor"
                :updated-at="updatedAt"
            />
        </div>

        <div class="ro-footer">
            <span>只读 · 数据来自 Router 自己的运行态与流水 · 各家签到 / 消耗报表去对应接入的总览页</span>
            <span>同一会话只列一次；点会话看请求，点请求看每次尝试与换号</span>
        </div>

        <!-- ── 告警抽屉：页内绝对定位，不用全屏白卡 ───────── -->
        <div v-if="drawer" class="ro-scrim" @click="closeDrawer"></div>
        <aside v-if="drawer" class="ro-drawer">
            <div class="ro-drawer-head">
                <span class="ro-drawer-title">告警</span>
                <span class="ro-drawer-count">{{ alertCount }}</span>
                <button class="ro-drawer-close" title="关闭" @click="closeDrawer">×</button>
            </div>
            <div class="ro-drawer-body">
                <template v-if="alertCount > 0">
                    <div v-for="group in alertGroups" :key="group.tone" class="ro-drawer-group">
                        <span class="ro-drawer-group-title" :class="`is-${group.tone}`">
                            {{ group.tone === 'danger' ? '要处理' : (group.tone === 'warn' ? '注意' : '提示') }}
                            <b>{{ group.items.length }}</b>
                        </span>
                        <ul>
                            <li v-for="(item, index) in group.items" :key="index" :class="`is-${item.tone}`">
                                <i></i>
                                <span :title="item.text">{{ item.text }}</span>
                            </li>
                        </ul>
                    </div>
                </template>
                <div v-else class="ro-drawer-empty">暂无告警</div>
            </div>
            <div class="ro-drawer-foot">
                探活失败、任务失败、池成员告警、惩罚状态降级都汇总在这里
            </div>
        </aside>
    </div>
</template>

<style scoped>
/* ══ 本页配色：浅色大屏 ═════════════════════════════════════
   靠大字号、留白与动效撑场面，不靠深底。变量只声明在 .ro-page 上，
   :root 一行不动；同名变量与全站一致，所以其它页面完全不受影响。 */

.ro-page {
    /* 本页自有变量 */
    --ro-bg: #ffffff;
    --ro-bg-glow:
        radial-gradient(820px 320px at 8% -12%, rgba(79, 70, 229, 0.07), transparent 62%),
        radial-gradient(700px 300px at 96% -10%, rgba(14, 165, 233, 0.06), transparent 60%);
    --ro-panel: #ffffff;
    --ro-panel-2: #f8fafc;
    --ro-panel-3: #eef2f9;
    --ro-line: #e6e8ec;
    --ro-line-strong: #d8dde5;
    --ro-text: #0f172a;
    --ro-text-soft: #334155;
    --ro-muted: #64748b;
    --ro-faint: #94a3b8;
    --ro-brand: #4f46e5;
    --ro-brand-soft: #eef2ff;
    --ro-ok: #059669;
    --ro-ok-soft: #ecfdf5;
    --ro-warn: #d97706;
    --ro-warn-soft: #fffbeb;
    --ro-danger: #dc2626;
    --ro-danger-soft: #fef2f2;
    --ro-info: #0ea5e9;
    --ro-info-soft: #f0f9ff;
    --ro-hairline: linear-gradient(90deg, rgba(79, 70, 229, 0) 0%, rgba(79, 70, 229, 0.42) 30%, rgba(14, 165, 233, 0.34) 64%, rgba(14, 165, 233, 0) 100%);
    --ro-card-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9), 0 1px 2px rgba(16, 24, 40, 0.04), 0 18px 38px -30px rgba(30, 41, 89, 0.3);
    --ro-hover-lift: 0 12px 26px -18px rgba(30, 41, 89, 0.45);
    --ro-scroll-thumb: #c8cede;

    position: relative;
    display: flex;
    flex-direction: column;
    min-width: 0;
    height: 100%;
    overflow: hidden;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background-color: var(--ro-bg);
    background-image: var(--ro-bg-glow);
    box-shadow: var(--ro-card-shadow);
    color: var(--ro-text);
}

/* 顶部发丝线：一条渐变压在最上方 */
.ro-page::before {
    content: '';
    position: absolute;
    top: 0;
    right: 0;
    left: 0;
    height: 1px;
    background-image: var(--ro-hairline);
    pointer-events: none;
}

/* ── 状态带 ───────────────────────────────────────────── */
.ro-strip {
    display: flex;
    align-items: center;
    gap: 12px;
    flex: 0 0 auto;
    height: 36px;
    padding: 0 14px;
    overflow: hidden;
    border-bottom: 1px solid var(--ro-line);
    white-space: nowrap;
}

.ro-strip-dot {
    position: relative;
    flex: 0 0 auto;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--ro-ok);
}

/* 呼吸环：正常 2.4 秒，异常 1.2 秒（异常更快，一眼能看出不对） */
.ro-strip-dot::before {
    content: '';
    position: absolute;
    inset: 0;
    border-radius: 50%;
    background: inherit;
    animation: ro-dot-breathe 2.4s ease-in-out infinite;
}

.ro-strip-dot.warn {
    background: var(--ro-warn);
}

.ro-strip-dot.danger {
    background: var(--ro-danger);
}

.ro-strip-dot.warn::before,
.ro-strip-dot.danger::before {
    animation-duration: 1.2s;
}

.ro-strip-item {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex: 0 0 auto;
    font-size: 11.5px;
    color: var(--ro-muted);
}

.ro-strip-item b {
    font-family: var(--font-mono);
    font-weight: 600;
    color: var(--ro-text);
    font-variant-numeric: tabular-nums;
}

.ro-strip-item.is-warn,
.ro-strip-item.is-warn b {
    color: var(--ro-warn);
}

.ro-strip-sep {
    flex: 0 0 auto;
    width: 1px;
    height: 12px;
    background: var(--ro-line);
}

/* 读取失败 chip：红底，点开抽屉看全文 */
.ro-strip-error {
    flex: 0 0 auto;
    padding: 1px 8px;
    border: 1px solid rgba(248, 113, 113, 0.4);
    border-radius: 99px;
    background: var(--ro-danger-soft);
    color: var(--ro-danger);
    font: inherit;
    font-size: 10.5px;
    cursor: pointer;
}

/* 告警徽标：只在有告警时出现 */
.ro-alert-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: 0 0 auto;
    padding: 1px 8px;
    border: 1px solid var(--ro-line-strong);
    border-radius: 99px;
    background: var(--ro-panel-2);
    color: var(--ro-text-soft);
    font: inherit;
    font-size: 10.5px;
    cursor: pointer;
}

.ro-alert-badge i {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--ro-warn);
}

.ro-alert-badge.is-danger {
    border-color: rgba(248, 113, 113, 0.4);
    color: var(--ro-danger);
}

.ro-alert-badge.is-danger i {
    background: var(--ro-danger);
}

.ro-strip-time {
    margin-left: auto;
    flex: 0 0 auto;
    font-size: 10.5px;
    color: var(--ro-faint);
}

.ro-strip-refresh {
    flex: 0 0 auto;
    padding: 1px 9px;
    border: 1px solid var(--ro-line-strong);
    border-radius: 6px;
    background: var(--ro-panel-2);
    color: var(--ro-text-soft);
    font: inherit;
    font-size: 10.5px;
    cursor: pointer;
}

.ro-strip-refresh:hover {
    background: var(--ro-panel-3);
}

.ro-strip-refresh:disabled {
    opacity: 0.5;
    cursor: default;
}

/* ── 三段：flex 分高度 ─────────────────────────────────── */
.ro-body {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
}

.ro-band {
    display: flex;
    flex-direction: column;
    min-height: 0;
}


/* 用量段按内容高度（读数区不硬撑变形），链路段吃掉剩余高度：
   数据多时四列排满，数据少时列底给一句说明，不留纯白。 */
.ro-band-usage {
    flex: 0 0 auto;
    border-bottom: 1px solid var(--ro-line);
}

.ro-band-chain {
    flex: 1 1 auto;
    min-height: 180px;
    border-bottom: 1px solid var(--ro-line);
}


.ro-band-checkin {
    flex: 0 0 auto;
}

/* ── 骨架 / 空态 ──────────────────────────────────────── */
.ro-skeleton {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
    flex: 1 1 auto;
    padding: 14px;
}

.ro-skeleton-card {
    height: 96px;
    border-radius: 8px;
    border: 1px solid var(--ro-line);
    background-image: linear-gradient(100deg, rgba(255, 255, 255, 0) 20%, rgba(99, 102, 241, 0.09) 46%, rgba(255, 255, 255, 0) 72%);
    background-size: 220% 100%;
    animation: ro-sk-sheen 1.4s ease-in-out infinite;
}

.ro-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    flex: 1 1 auto;
    color: var(--ro-muted);
}

.ro-empty p {
    margin: 0;
    font-size: 13px;
    color: var(--ro-text-soft);
}

.ro-empty span {
    font-size: 11px;
    color: var(--ro-faint);
}

/* ── 页脚 ─────────────────────────────────────────────── */
.ro-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex: 0 0 auto;
    padding: 5px 14px;
    border-top: 1px solid var(--ro-line);
    background: var(--ro-panel);
    font-size: 10.5px;
    color: var(--ro-faint);
}

/* ── 告警抽屉：页内绝对定位 ────────────────────────────── */
.ro-scrim {
    position: absolute;
    inset: 0;
    background: rgba(15, 23, 42, 0.28);
    z-index: 20;
}

.ro-drawer {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 21;
    display: flex;
    flex-direction: column;
    width: min(420px, 46%);
    border-left: 1px solid var(--ro-line);
    background: var(--ro-panel);
    box-shadow: -18px 0 38px -26px rgba(30, 41, 89, 0.35);
}

.ro-drawer-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 0 0 auto;
    padding: 10px 14px;
    border-bottom: 1px solid var(--ro-line);
}

.ro-drawer-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--ro-text);
}

.ro-drawer-count {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--ro-faint);
}

.ro-drawer-close {
    margin-left: auto;
    width: 22px;
    height: 22px;
    border: 1px solid var(--ro-line-strong);
    border-radius: 6px;
    background: var(--ro-panel-2);
    color: var(--ro-text-soft);
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
}

.ro-drawer-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    flex: 1 1 auto;
    min-height: 0;
    padding: 10px 14px;
    overflow-y: auto;
    scrollbar-width: thin;
    scrollbar-color: var(--ro-scroll-thumb) transparent;
}

.ro-drawer-body::-webkit-scrollbar {
    width: 8px;
}

.ro-drawer-body::-webkit-scrollbar-thumb {
    border-radius: 99px;
    background: var(--ro-scroll-thumb);
}

.ro-drawer-group-title {
    display: block;
    margin-bottom: 4px;
    font-size: 10.5px;
    color: var(--ro-faint);
}

.ro-drawer-group-title b {
    margin-left: 4px;
    font-family: var(--font-mono);
}

.ro-drawer-group-title.is-danger {
    color: var(--ro-danger);
}

.ro-drawer-group-title.is-warn {
    color: var(--ro-warn);
}

.ro-drawer-group ul {
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.ro-drawer-group li {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    padding: 6px 8px;
    border-radius: 6px;
    background: var(--ro-panel-2);
    font-size: 11px;
    color: var(--ro-text-soft);
    line-height: 1.5;
}

.ro-drawer-group li i {
    flex: 0 0 auto;
    width: 5px;
    height: 5px;
    margin-top: 6px;
    border-radius: 50%;
}

.ro-drawer-group li.is-danger i {
    background: var(--ro-danger);
}

.ro-drawer-group li.is-warn i {
    background: var(--ro-warn);
}

.ro-drawer-group li.is-info i {
    background: var(--ro-info);
}

.ro-drawer-empty {
    padding: 20px 0;
    text-align: center;
    font-size: 11px;
    color: var(--ro-faint);
}

.ro-drawer-foot {
    flex: 0 0 auto;
    padding: 8px 14px;
    border-top: 1px solid var(--ro-line);
    font-size: 10px;
    color: var(--ro-faint);
}

/* ── 浅色下需要补的少数几处（其余沿用全站基线） ────────── */

/* 接入胶囊：浅色底沿用全局六档配色，不覆盖 */

/* 表格表头：与全站一致，本页只把字号收一档 */
.ro-page :deep(table th) {
    color: var(--ro-muted);
}

/* 分页条文字 */
.ro-page :deep(.simple-pager-info) {
    color: var(--ro-faint);
}

@keyframes ro-dot-breathe {
    from {
        opacity: 0.5;
        transform: scale(1);
    }

    to {
        opacity: 0;
        transform: scale(1.6);
    }
}

@keyframes ro-sk-sheen {
    from {
        background-position: 180% 0;
    }

    to {
        background-position: -60% 0;
    }
}

/* ── 高度不足：命中全局 1460×820 解锁后本页也回到自然滚动 ── */
@media (max-width: 1460px) and (max-height: 820px) {
    .ro-page {
        height: auto;
        min-height: 0;
        overflow: visible;
    }

    .ro-body {
        overflow: visible;
    }

    .ro-band-chain {
        min-height: 320px;
    }
}

/* 宽度不足：状态带先让出更新时间与惩罚状态 */
@media (max-width: 1180px) {
    .ro-strip-item:last-of-type,
    .ro-strip-time {
        display: none;
    }
}

@media (prefers-reduced-motion: reduce) {
    .ro-strip-dot::before,
    .ro-skeleton-card {
        animation: none;
    }
}
</style>
