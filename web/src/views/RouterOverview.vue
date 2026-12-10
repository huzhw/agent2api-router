<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Icon from '../components/Icon.vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import AccessChip from '../components/AccessChip.vue';
import { fetchMakeupStatus, fetchMonitor, fetchRequests, fetchRouterOverview, fetchStatus, fetchSwitches, fetchTaskFails } from '../api.js';
import { accountShort, fmtClock, fmtDuration, fmtInt, fmtTokensZh } from '../format.js';
import { maskAccount, maskAccountName } from '../mask.js';
import { accessLabelOf, ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';
import { shortLabelOf } from '../../../shared/channelMeta.js';

/**
 * 路由中心 · 运行监控（默认首页）。
 *
 * 只回答四件事：现在健康吗、此刻在干什么、今天跑了多少、换号换成了什么样。
 * - 状态带：进程运行时长 / 接入健康 / 处理中 / 排队 / 惩罚状态存储；
 * - KPI：今日请求（含近 1 分钟）、成功率、token、首字 P95、今日换号；
 * - 实时流：请求流水与换号链路两个页签（同一份 requestId，能互相追溯），列表分页；
 * - 接入健康 + 告警：探活失败、任务失败、池成员告警、Redis 降级；
 * - 底部：渠道热力（只列此刻有动静或退避的渠道，分页）+ 换号热点（今日最常换的账号对）。
 *
 * 版面锁一屏：页面本身不出滚动条，列表一律分页，不靠内部滚动条。
 * 数据来自 Router 自己的运行态与流水，不打网关、不查库；各家账与签到仍去各自总览页。
 * 刷新节奏：运行态 / 流水 5 秒，今日统计 / 接入健康 15 秒，任务失败 60 秒。
 */
const props = defineProps({
    /** 点「进入」时由外壳接走，切到对应子系统 */
    onOpenAccess: { type: Function, default: null }
});

const FAST_MS = 5000;
const SLOW_MS = 15000;
const FAILS_MS = 60000;
const MAKEUP_MS = 60000;

/** 分页大小：按一屏能放下的行数定 */
const REQ_PAGE_SIZE = 9;
const CHAIN_PAGE_SIZE = 5;
const SESSION_PAGE_SIZE = 6;
const HEAT_PAGE_SIZE = 4;

const status = ref(null);
const monitor = ref(null);
const overview = ref(null);
const requests = ref([]);
const switches = ref([]);
const taskFails = ref([]);
/** 今日签到读数（Router 全天错峰签到：已签 / 待签 / 失败 / 下一轮） */
const makeup = ref(null);
const topTab = ref('channel');
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
/** 实时流页签：chains = 换号链路（默认），requests = 请求流水 */
const tab = ref('chains');
/** 打开详情的链路 requestId（详情视图，一次只看一条） */
const openChain = ref('');
/** 打开详情的会话 id（会话详情视图，一次只看一个会话） */
const openSession = ref('');
const copiedId = ref('');
const feedPage = ref(1);
const chainPage = ref(1);
const sessionPage = ref(1);
const heatPage = ref(1);

let fastTimer = null;
let slowTimer = null;
let failsTimer = null;
let makeupTimer = null;
let fastInFlight = false;
let slowInFlight = false;

/**
 * 快节奏读数：运行态与两份流水尾部（5 秒）。
 * 失败保留上次数据，只把原因显出来。
 */
async function pullFast() {
    if (fastInFlight) {
        return;
    }
    fastInFlight = true;
    loading.value = true;
    try {
        const [statusData, requestData, switchData] = await Promise.all([
            fetchStatus(),
            fetchRequests(100),
            fetchSwitches(100)
        ]);
        status.value = statusData;
        requests.value = Array.isArray(requestData?.requests) ? requestData.requests : [];
        switches.value = Array.isArray(switchData?.switches) ? switchData.switches : [];
        error.value = '';
        updatedAt.value = Date.now();
    } catch (e) {
        error.value = e?.message || String(e);
    } finally {
        loading.value = false;
        fastInFlight = false;
    }
}

/**
 * 慢节奏读数：今日统计与各接入健康（15 秒）。
 */
async function pullSlow() {
    if (slowInFlight) {
        return;
    }
    slowInFlight = true;
    try {
        const [monitorData, overviewData] = await Promise.all([
            fetchMonitor(),
            fetchRouterOverview()
        ]);
        monitor.value = monitorData;
        overview.value = overviewData;
    } catch (e) {
        // 今日统计读不到不覆盖上次数据；错误由快节奏那条统一显示
        if (!updatedAt.value) {
            error.value = e?.message || String(e);
        }
    } finally {
        slowInFlight = false;
    }
}

/**
 * 定时任务失败台账（60 秒）：只取最近几条进告警清单。
 */
async function pullFails() {
    try {
        const data = await fetchTaskFails(6);
        taskFails.value = Array.isArray(data?.fails) ? data.fails : [];
    } catch {
        // 失败台账读不到不影响主面板
    }
}

/**
 * 今日签到读数（60 秒）：Router 全天错峰签到，页面只看进度与下一轮。
 */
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
const totalChannels = computed(() => (status.value?.channels ?? []).length);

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

// ── KPI ────────────────────────────────────────────────────

/** 成功率：没有请求回 null（页面写「—」，不拿 0 冒充） */
function rateOf(item) {
    if (!item || item.requests <= 0) {
        return null;
    }
    return Math.round((item.ok / item.requests) * 100);
}

/** 近 1 分钟请求数（分钟桶最后一根） */
const lastMinute = computed(() => {
    const minutes = monitor.value?.minutes ?? [];
    if (minutes.length === 0) {
        return null;
    }
    return minutes[minutes.length - 1].requests;
});

/** 毫秒 → 紧凑读数（KPI 用）：620ms / 1.8s / 12s */
function fmtMs(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) {
        return '—';
    }
    if (number < 1000) {
        return `${Math.round(number)}ms`;
    }
    if (number < 10000) {
        return `${(number / 1000).toFixed(1)}s`;
    }
    return `${Math.round(number / 1000)}s`;
}

/** 换号最常见原因 */
const topSwitchReason = computed(() => {
    const reasons = monitor.value?.switches?.reasons ?? [];
    if (reasons.length === 0) {
        return '';
    }
    return `${reasons[0].text} ${reasons[0].count}`;
});

const kpis = computed(() => {
    const todayData = today.value;
    const rate = rateOf(todayData);
    const latency = monitor.value?.latency ?? {};
    const switchCount = monitor.value?.switches?.count;
    const cards = [];

    cards.push({
        key: 'requests',
        label: '今日请求',
        value: todayData ? fmtInt(todayData.requests) : '—',
        note: lastMinute.value === null ? '近 1 分钟 —' : `近 1 分钟 ${fmtInt(lastMinute.value)}`,
        spark: monitor.value?.minutes ?? [],
        sparkMax: Math.max(1, ...(monitor.value?.minutes ?? []).map(item => item.requests))
    });
    cards.push({
        key: 'rate',
        label: '成功率',
        value: rate === null ? '—' : `${rate}%`,
        note: todayData ? `成功 ${fmtInt(todayData.ok)} · 失败 ${fmtInt(todayData.fail)}` : '今日还没有请求',
        tone: rate !== null && rate < 95 ? 'warn' : ''
    });
    cards.push({
        key: 'tokens',
        label: '今日 Token',
        value: todayData ? fmtTokensZh(todayData.tokens) : '—',
        note: '按请求最终结果累计'
    });
    cards.push({
        key: 'latency',
        label: '首字延迟 P95',
        value: fmtMs(latency.ttftP95),
        note: `P50 ${fmtMs(latency.ttftP50)} · 完成 P95 ${fmtMs(latency.durationP95)}`
    });
    cards.push({
        key: 'switches',
        label: '今日换号',
        value: switchCount === null || switchCount === undefined ? '—' : fmtInt(switchCount),
        note: topSwitchReason.value ? `最多：${topSwitchReason.value}` : '今天还没换过号'
    });
    return cards;
});

/** KPI 迷你柱高：按本卡的峰值归一 */
function sparkHeight(item, max) {
    const value = Number(item.requests) || 0;
    const height = Math.round((value / Math.max(1, max)) * 100);
    return `${Math.max(value > 0 ? 8 : 2, height)}%`;
}

// ── 实时请求流 ──────────────────────────────────────────────

/** 一次尝试是否算成功（与后端口径一致） */
function isOkRow(row) {
    if (row?.ok === true) {
        return true;
    }
    const code = Number(row?.status);
    if (Number.isFinite(code) && code >= 200 && code < 300) {
        return true;
    }
    return false;
}

/** 尝试状态文案：成功 / HTTP 码 / 中断 */
function statusTextOf(row) {
    if (isOkRow(row)) {
        return '成功';
    }
    const code = Number(row?.status);
    if (Number.isFinite(code) && code > 0) {
        return `HTTP ${code}`;
    }
    if (row?.error) {
        return '中断';
    }
    return '失败';
}

/** 尝试状态色档 */
function statusToneOf(row) {
    if (isOkRow(row)) {
        return 'ok';
    }
    const code = Number(row?.status);
    if (code === 429 || code === 401 || code === 403) {
        return 'warn';
    }
    return 'danger';
}

/** 账号展示：有名字显示名字（只遮手机号），没名字退回遮过的短号 */
function accountText(row) {
    if (row?.accountName) {
        return maskAccountName(row.accountName);
    }
    return maskAccount(row?.account ? accountShort(row.account) : '');
}

/** 复合渠道键 → 接入 id */
function accessOfProvider(provider) {
    const text = String(provider ?? '');
    const index = text.indexOf('::');
    if (index > 0) {
        return text.slice(0, index);
    }
    return 'agent2api';
}

/** 请求流只保留最近 100 条进分页 */
const feedRows = computed(() => requests.value.slice(0, 100));

const feedPageCount = computed(() => Math.max(1, Math.ceil(feedRows.value.length / REQ_PAGE_SIZE)));

const feedPageRows = computed(() => {
    const start = (feedPage.value - 1) * REQ_PAGE_SIZE;
    return feedRows.value.slice(start, start + REQ_PAGE_SIZE);
});

/**
 * 翻页目标：按名字取对应的 ref 与总页数。
 *
 * 模板里的 `feedPage` 会被 Vue 自动解包成数字，不能直接传进来（写 number.value 无效），
 * 所以统一用名字定位 ref。
 */
function pageTargetOf(name) {
    if (name === 'session') {
        return { page: sessionPage, max: sessionPageCount.value };
    }
    if (name === 'chain') {
        return { page: chainPage, max: chainPageCount.value };
    }
    if (name === 'heat') {
        return { page: heatPage, max: heatPageCount.value };
    }
    return { page: feedPage, max: feedPageCount.value };
}

/** 跳到指定页：越界夹住；非数字（省略号）直接忽略 */
function goPage(name, page) {
    const wanted = Number(page);
    if (!Number.isFinite(wanted)) {
        return;
    }
    const target = pageTargetOf(name);
    target.page.value = Math.min(Math.max(1, Math.round(wanted)), target.max);
}

/** 上一页 / 下一页：只改页码，不重拉 */
function flipPage(name, direction) {
    const target = pageTargetOf(name);
    if (direction === 'prev') {
        target.page.value = Math.max(1, target.page.value - 1);
        return;
    }
    target.page.value = Math.min(target.max, target.page.value + 1);
}

/**
 * 页码序列：≤7 页全列；更多时首尾 + 当前左右各 2 页，中间用省略号。
 *
 * @param {number} total 总页数
 * @param {number} current 当前页
 * @returns {Array<number|string>} 页码或省略号
 */
function pageNumbers(total, current) {
    const pages = [];
    if (total <= 7) {
        for (let page = 1; page <= total; page += 1) {
            pages.push(page);
        }
        return pages;
    }
    pages.push(1);
    const start = Math.max(2, current - 2);
    const end = Math.min(total - 1, current + 2);
    if (start > 2) {
        pages.push('…');
    }
    for (let page = start; page <= end; page += 1) {
        pages.push(page);
    }
    if (end < total - 1) {
        pages.push('…');
    }
    pages.push(total);
    return pages;
}

// ── 换号链路 ────────────────────────────────────────────────

/** 换号事件按 requestId 归组：链路里每次尝试都能对上「为什么换到这儿」 */
const switchByRequest = computed(() => {
    const map = new Map();
    for (const event of switches.value) {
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
    requests.value.forEach((row, index) => {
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
        const events = switchByRequest.value.get(id) ?? [];
        list.push({
            id,
            attempts: rows,
            switches: events,
            startedAt: Number(first?.ts) || 0,
            endedAt: Number(last?.ts) || 0,
            ok: isOkRow(last),
            truncatedHead: (Number(first?.attempt) || 1) > 1,
            sessionId: String(last?.sessionId ?? '')
        });
    }

    list.sort((left, right) => right.endedAt - left.endedAt);
    return list;
});

/**
 * 会话 → 今日换号次数：来自后端 monitor（当天换号流水按 requestId 归到会话），
 * 不受内存流水条数影响 —— 重启后内存里只剩几条换号，也照样显示今天的真实次数。
 */
const switchCountBySession = computed(() => {
    const map = new Map();
    for (const item of monitor.value?.switches?.bySession ?? []) {
        map.set(String(item.sessionId), Number(item.count) || 0);
    }
    return map;
});

/**
 * 会话分组：同一 sessionId 只出现一次（唯一展示），按最近活动时间倒序。
 * 没有 sessionId 的链路各自成一个匿名会话，不硬拼。
 */
const sessions = computed(() => {
    const groups = new Map();
    for (const chain of chains.value) {
        const key = chain.sessionId ? `s:${chain.sessionId}` : `c:${chain.id}`;
        let group = groups.get(key);
        if (!group) {
            group = {
                id: key,
                sessionId: chain.sessionId,
                chains: [],
                lastAt: 0,
                ok: 0,
                fail: 0,
                switches: 0
            };
            groups.set(key, group);
        }
        group.chains.push(chain);
        group.lastAt = Math.max(group.lastAt, chain.endedAt);
        if (chain.ok) {
            group.ok += 1;
        } else {
            group.fail += 1;
        }
    }
    for (const group of groups.values()) {
        group.chains.sort((left, right) => right.endedAt - left.endedAt);
        // 今日换号次数以当天流水为准；当天流水没有这个会话时退回内存里能看到的
        const todaySwitches = group.sessionId ? switchCountBySession.value.get(group.sessionId) : undefined;
        if (todaySwitches !== undefined) {
            group.switches = todaySwitches;
        } else {
            let localSwitches = 0;
            for (const chain of group.chains) {
                localSwitches += chain.switches.length;
            }
            group.switches = localSwitches;
        }
    }
    return [...groups.values()].sort((left, right) => right.lastAt - left.lastAt);
});

const sessionPageCount = computed(() => Math.max(1, Math.ceil(sessions.value.length / SESSION_PAGE_SIZE)));

const sessionPageRows = computed(() => {
    const start = (sessionPage.value - 1) * SESSION_PAGE_SIZE;
    return sessions.value.slice(start, start + SESSION_PAGE_SIZE);
});

/** 会话详情：一个会话下的链路列表（分页） */
const openSessionData = computed(() => sessions.value.find(item => item.id === openSession.value) ?? null);

const chainPageCount = computed(() => {
    const total = openSessionData.value ? openSessionData.value.chains.length : 0;
    return Math.max(1, Math.ceil(total / CHAIN_PAGE_SIZE));
});

const chainPageRows = computed(() => {
    const list = openSessionData.value ? openSessionData.value.chains : [];
    const start = (chainPage.value - 1) * CHAIN_PAGE_SIZE;
    return list.slice(start, start + CHAIN_PAGE_SIZE);
});

/** 链路详情：打开后这一块只显示这一条，不再叠列表 */
const openChainData = computed(() => chains.value.find(item => item.id === openChain.value) ?? null);

function openSessionDetail(id) {
    openSession.value = id;
    openChain.value = '';
    chainPage.value = 1;
}

function closeSessionDetail() {
    openSession.value = '';
    openChain.value = '';
    chainPage.value = 1;
}

function openChainDetail(id) {
    openChain.value = id;
}

function closeChainDetail() {
    openChain.value = '';
}

/** 会话 id 短显：前 8 位 + 省略号（完整值放悬停） */
function shortSession(id) {
    const text = String(id ?? '');
    if (text.length > 10) {
        return `${text.slice(0, 8)}…`;
    }
    return text;
}

/** 链路里某次尝试对应的换号事件（event.attempt = 换到的那次尝试序号） */
function switchOf(chain, step) {
    const attempt = Number(step?.attempt) || 0;
    for (const event of chain.switches) {
        if (Number(event?.attempt) === attempt) {
            return event;
        }
    }
    return null;
}

/** 换号来源文案：渠道 + 账号（账号展示走脱敏） */
function fromText(event) {
    if (!event?.fromAccount) {
        return '（没有旧号）';
    }
    const channel = providerLabel(event.fromProvider ?? '', { withAccess: false });
    const account = maskAccount(accountShort(event.fromAccount));
    return `${channel} / ${account}`;
}

/** 换号原因文案：后端已按 shared/switchReasons.js 翻成人话 */
function reasonTextOf(event) {
    const text = String(event?.reasonText ?? '').trim();
    if (text) {
        return text;
    }
    const code = String(event?.reason ?? event?.cause ?? '').trim();
    if (code) {
        return code;
    }
    return '原因未记录';
}

/** 复制 requestId：与请求流水 / 换号监控互相追溯用 */
async function copyId(id) {
    try {
        await navigator.clipboard.writeText(id);
        copiedId.value = id;
        setTimeout(() => {
            if (copiedId.value === id) {
                copiedId.value = '';
            }
        }, 1500);
    } catch {
        // 浏览器不给剪贴板权限就算了，id 就在眼前
    }
}

// ── 接入健康 / 告警 ─────────────────────────────────────────

function healthText(access) {
    if (access.enabled !== true) {
        return '已停用';
    }
    if (access.health?.ok === true) {
        return '正常';
    }
    if (access.health?.detail) {
        return access.health.detail;
    }
    return '未探到';
}

function healthClass(access) {
    if (access.enabled !== true) {
        return 'muted';
    }
    if (access.health?.ok === true) {
        return 'ok';
    }
    return 'danger';
}

/** 这家接入今日读数（按 Router 自己的流水分账，不在各接入账本之间混算） */
const accessToday = computed(() => {
    const map = new Map();
    for (const item of monitor.value?.byAccess ?? []) {
        map.set(item.accessId, item);
    }
    return map;
});

function todayOfAccess(access) {
    return accessToday.value.get(access.id) ?? null;
}

function todayText(todayData) {
    if (!todayData) {
        return '—';
    }
    return fmtInt(todayData.requests);
}

function rateText(todayData) {
    const rate = rateOf(todayData);
    if (rate === null) {
        return '—';
    }
    return `${rate}%`;
}

/** 告警清单：只放「现在要处理」的，正常状态不占位置 */
const alerts = computed(() => {
    const list = [];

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
        list.push({ tone: 'danger', text: `${accessLabelOf(access.id)} 探活异常：${detail}`, title: detail });
    }

    if (persistenceWarn.value) {
        list.push({ tone: 'warn', text: 'Redis 不可用，惩罚状态只在内存（重启会丢）' });
    }

    for (const fail of taskFails.value.slice(0, 3)) {
        const task = fail?.task || fail?.label || '定时任务';
        const message = fail?.message || '失败';
        list.push({ tone: 'danger', text: `${task} 失败：${message}`, title: `${fail?.at ?? ''} ${message}` });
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

// ── 渠道热力 / 换号热点 ────────────────────────────────────

/** 此刻有动静的渠道：处理中 / 暂停 / 换号锁 / 渠道退避，任一命中才上榜 */
const heatRows = computed(() => {
    const rows = status.value?.channels ?? [];
    return rows
        .filter(channel => channel.inFlight > 0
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

const idleChannels = computed(() => Math.max(0, totalChannels.value - heatRows.value.length));

const heatPageCount = computed(() => Math.max(1, Math.ceil(heatRows.value.length / HEAT_PAGE_SIZE)));

const heatPageRows = computed(() => {
    const start = (heatPage.value - 1) * HEAT_PAGE_SIZE;
    return heatRows.value.slice(start, start + HEAT_PAGE_SIZE);
});

/** 行号：跨页连续（第 2 页第一条接第 1 页） */
function rowNo(page, pageSize, index) {
    return (page - 1) * pageSize + index + 1;
}

/** 今日最常换的账号对（来自换号流水，最多 4 条） */
const topPairs = computed(() => (monitor.value?.switches?.pairs ?? []).slice(0, 4));

/** 换号原因分布（最多 3 条） */
const topReasons = computed(() => (monitor.value?.switches?.reasons ?? []).slice(0, 3));

/** 渠道简称：复合键剥出裸渠道 id，再查简称表 */
function shortProviderOf(provider) {
    const text = String(provider ?? '');
    const index = text.indexOf('::');
    let channelId = text;
    if (index >= 0) {
        channelId = text.slice(index + 2);
    }
    return shortLabelOf(channelId);
}

/** 账号对展示：渠道简称 + 账号（脱敏），热点列表一行放得下 */
function pairAccount(provider, accountId, accountName) {
    const channel = shortProviderOf(provider);
    let account = '';
    if (accountName) {
        account = maskAccountName(accountName);
    } else if (accountId) {
        account = maskAccount(accountShort(accountId));
    }
    if (!account) {
        return channel;
    }
    return `${channel} / ${account}`;
}

// ── 今日签到 ───────────────────────────────────────────────

const checkinCounts = computed(() => makeup.value?.today?.counts ?? null);

/** 签到进度：没有应签账号回 null（页面写「—」，不拿 0 冒充） */
const checkinRate = computed(() => {
    const counts = checkinCounts.value;
    if (!counts || counts.total <= 0) {
        return null;
    }
    return Math.round((counts.done / counts.total) * 100);
});

const checkinStateText = computed(() => {
    const data = makeup.value;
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

/** 下一轮开跑时刻（毫秒时间戳 → hh:mm；读不到写「—」） */
const nextRunText = computed(() => {
    const at = Number(makeup.value?.nextRunAt);
    if (!Number.isFinite(at) || at <= 0) {
        return '—';
    }
    return fmtClock(at);
});

/** 各渠道签到进度：待签多的排前面，取前 3 家 */
const checkinProviders = computed(() => {
    const items = makeup.value?.today?.items ?? [];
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

// ── 今日 Top ───────────────────────────────────────────────

const topChannels = computed(() => (monitor.value?.byChannel ?? []).slice(0, 4));
const topModels = computed(() => (monitor.value?.byModel ?? []).slice(0, 4));
const topFails = computed(() => (monitor.value?.failKinds ?? []).slice(0, 4));

const topCount = computed(() => {
    if (topTab.value === 'channel') {
        return monitor.value?.byChannel?.length ?? 0;
    }
    if (topTab.value === 'model') {
        return monitor.value?.byModel?.length ?? 0;
    }
    return monitor.value?.failKinds?.length ?? 0;
});

// ── 页码纠偏 ───────────────────────────────────────────────

/** 切页签时回到第一页并收起详情，数据变短时把页码收回到合法范围 */
watch(tab, () => {
    feedPage.value = 1;
    chainPage.value = 1;
    sessionPage.value = 1;
    openChain.value = '';
    openSession.value = '';
});

watch(feedPageCount, count => {
    if (feedPage.value > count) {
        feedPage.value = count;
    }
});

watch(chainPageCount, count => {
    if (chainPage.value > count) {
        chainPage.value = count;
    }
});

watch(sessionPageCount, count => {
    if (sessionPage.value > count) {
        sessionPage.value = count;
    }
});

watch(heatPageCount, count => {
    if (heatPage.value > count) {
        heatPage.value = count;
    }
});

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
        <section class="acct-panel">
            <!-- 状态带：一句话说清「Router 活着、谁正常、忙不忙」 -->
            <div class="acct-toolbar ro-strip">
                <span class="ro-strip-item">
                    <i class="ro-strip-dot" :class="persistenceWarn ? 'warn' : 'ok'"></i>
                    Router 运行 {{ uptimeText }}
                </span>
                <span class="ro-strip-item">接入 <b>{{ healthyAccesses }}/{{ accesses.length }}</b> 正常</span>
                <span class="ro-strip-item">处理中 <b>{{ fmtInt(inflight) }}</b></span>
                <span class="ro-strip-item" :class="{ 'is-warn': queueDepth > 0 }">排队 <b>{{ fmtInt(queueDepth) }}</b></span>
                <span class="ro-strip-item" :class="{ 'is-warn': persistenceWarn }">惩罚状态 {{ persistenceText }}</span>
                <span class="acct-toolbar-note ro-updated">每 5 秒刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                <div class="acct-toolbar-actions">
                    <button class="btn small" :disabled="loading" @click="pullAll">刷新</button>
                </div>
            </div>

            <div v-if="error" class="ro-alert danger">
                读取失败：{{ error }}{{ updatedAt ? '（下面是上次读到的数据）' : '' }}
            </div>

            <div v-if="!updatedAt && loading" class="ro-skeleton" aria-hidden="true">
                <div v-for="row in 3" :key="row" class="ro-skeleton-card"></div>
            </div>

            <div v-else-if="!status && !monitor" class="ro-empty">
                <span class="ro-empty-icon"><Icon name="pulse" /></span>
                <p>{{ error ? '运行读数这次没读到' : '还没有运行读数' }}</p>
                <span>{{ error ? '看上方错误提示，点「刷新」重试。' : '等接入层第一次合并完成后这里就有内容。' }}</span>
            </div>

            <div v-else class="acct-scroll">
                <!-- KPI 行 -->
                <div class="ro-kpis">
                    <article v-for="card in kpis" :key="card.key" class="ro-kpi" :class="card.tone ? `is-${card.tone}` : ''">
                        <div class="ro-kpi-label">{{ card.label }}</div>
                        <div class="ro-kpi-value">{{ card.value }}</div>
                        <div class="ro-kpi-note" :title="card.note">{{ card.note }}</div>
                        <div v-if="card.spark && card.spark.length > 0" class="ro-spark" aria-hidden="true">
                            <i
                                v-for="(minute, index) in card.spark"
                                :key="index"
                                :style="{ height: sparkHeight(minute, card.sparkMax) }"
                            ></i>
                        </div>
                    </article>
                </div>

                <!-- 实时流 + 接入健康 / 告警 -->
                <div class="ro-main">
                    <section class="ro-panel ro-live">
                        <div class="ro-panel-head">
                            <span class="ro-panel-title">实时流</span>
                            <div class="ro-tabs">
                                <button :class="{ active: tab === 'requests' }" @click="tab = 'requests'">
                                    请求流水
                                    <b>{{ feedRows.length }}</b>
                                </button>
                                <button :class="{ active: tab === 'chains' }" @click="tab = 'chains'">
                                    会话
                                    <b>{{ sessions.length }}</b>
                                </button>
                            </div>
                            <span class="ro-panel-hint">同一会话只列一次，点开看每次请求的换号</span>
                        </div>

                        <!-- 请求流（分页） -->
                        <template v-if="tab === 'requests'">
                            <div class="ro-feed-wrap">
                                <ol v-if="feedPageRows.length > 0" class="ro-feed">
                                    <li v-for="(row, index) in feedPageRows" :key="`${row.ts}-${row.attempt}-${index}`" class="ro-feed-row">
                                        <span class="ro-feed-no">{{ rowNo(feedPage, REQ_PAGE_SIZE, index) }}</span>
                                        <span class="ro-feed-time">{{ fmtClock(row.ts) }}</span>
                                        <span class="ro-feed-main">
                                            <AccessChip :access-id="accessOfProvider(row.provider)" />
                                            <ProviderLogo :provider="row.provider" :label="providerLabel(row.provider, { withAccess: false })" :size="16" :radius="4" />
                                            <span class="ro-feed-provider" :title="row.provider">
                                                {{ providerLabel(row.provider, { withAccess: false }) }}
                                            </span>
                                            <span class="ro-feed-model" :title="row.upstreamModel">{{ row.upstreamModel || '—' }}</span>
                                        </span>
                                        <span class="ro-feed-acct" :title="row.account ? maskAccount(row.account) : ''">{{ accountText(row) }}</span>
                                        <span class="ro-feed-status" :class="statusToneOf(row)" :title="row.error || ''">{{ statusTextOf(row) }}</span>
                                        <span class="ro-feed-dur">{{ fmtDuration(row.durationMs) }}</span>
                                        <span class="ro-feed-token">{{ row.totalTokens ? fmtTokensZh(row.totalTokens) : '—' }}</span>
                                    </li>
                                </ol>
                                <div v-else class="ro-feed-empty">最近还没有请求</div>
                            </div>
                            <div class="ro-pager">
                                <span class="ro-pager-info">共 {{ feedRows.length }} 条</span>
                                <div class="ro-pager-btns">
                                    <button class="btn tiny" :disabled="feedPage <= 1" @click="flipPage('feed', 'prev')">上一页</button>
                                    <button
                                        v-for="(item, index) in pageNumbers(feedPageCount, feedPage)"
                                        :key="index"
                                        class="btn tiny ro-page-no"
                                        :class="{ active: item === feedPage, ghost: item === '…' }"
                                        :disabled="item === '…'"
                                        @click="goPage('feed', item)"
                                    >{{ item }}</button>
                                    <button class="btn tiny" :disabled="feedPage >= feedPageCount" @click="flipPage('feed', 'next')">下一页</button>
                                </div>
                            </div>
                        </template>

                        <!-- 换号链路：会话唯一分组 → 会话详情 → 链路详情 -->
                        <template v-else>
                            <div v-if="openChainData" class="ro-chain-detail">
                                <div class="ro-chain-detail-head">
                                    <button class="btn tiny" @click="closeChainDetail">← 返回会话</button>
                                    <span class="ro-chain-id" :title="openChainData.id">{{ openChainData.id }}</span>
                                    <span class="ro-chain-meta">{{ openChainData.attempts.length }} 次尝试 · 换号 {{ openChainData.switches.length }} 次</span>
                                    <span class="ro-chain-result" :class="openChainData.ok ? 'ok' : 'danger'">{{ openChainData.ok ? '成功' : '失败' }}</span>
                                    <button class="btn tiny" @click="copyId(openChainData.id)">{{ copiedId === openChainData.id ? '已复制' : '复制 requestId' }}</button>
                                </div>
                                <div v-if="openChainData.truncatedHead" class="ro-chain-note">前段尝试已滚出内存流水，这里只显示最近几次</div>
                                <div v-if="openChainData.sessionId" class="ro-chain-session-line" :title="openChainData.sessionId">
                                    会话 {{ shortSession(openChainData.sessionId) }}
                                </div>
                                <ol class="ro-chain-steps">
                                    <li v-for="(step, index) in openChainData.attempts" :key="`${step.ts}-${step.attempt}-${index}`" class="ro-step">
                                        <div class="ro-step-line">
                                            <span class="ro-step-no">{{ step.attempt ?? index + 1 }}</span>
                                            <span class="ro-step-target">
                                                <ProviderLogo :provider="step.provider" :label="providerLabel(step.provider, { withAccess: false })" :size="14" :radius="4" />
                                                <span>{{ providerLabel(step.provider, { withAccess: false }) }}</span>
                                                <em>{{ accountText(step) }}</em>
                                            </span>
                                            <span class="ro-step-status" :class="statusToneOf(step)" :title="step.error || ''">{{ statusTextOf(step) }}</span>
                                            <span class="ro-step-dur">{{ fmtDuration(step.durationMs) }}</span>
                                            <span class="ro-step-token">{{ step.totalTokens ? fmtTokensZh(step.totalTokens) : '—' }}</span>
                                        </div>
                                        <div v-if="step.error" class="ro-step-err" :title="step.error">{{ step.error }}</div>
                                        <div v-if="switchOf(openChainData, step)" class="ro-step-switch">
                                            换到此处：{{ reasonTextOf(switchOf(openChainData, step)) }} · 来自 {{ fromText(switchOf(openChainData, step)) }}
                                        </div>
                                    </li>
                                </ol>
                            </div>

                            <!-- 会话详情：这个会话下的链路（分页） -->
                            <div v-else-if="openSessionData" class="ro-session-detail">
                                <div class="ro-chain-detail-head">
                                    <button class="btn tiny" @click="closeSessionDetail">← 返回会话列表</button>
                                    <span class="ro-chain-id" :title="openSessionData.sessionId || ''">
                                        {{ openSessionData.sessionId ? shortSession(openSessionData.sessionId) : '无会话标识' }}
                                    </span>
                                    <span class="ro-chain-meta">{{ openSessionData.chains.length }} 次请求 · 换号 {{ openSessionData.switches }} 次 · 成功 {{ openSessionData.ok }} / 失败 {{ openSessionData.fail }}</span>
                                    <button
                                        v-if="openSessionData.sessionId"
                                        class="btn tiny"
                                        @click="copyId(openSessionData.sessionId)"
                                    >{{ copiedId === openSessionData.sessionId ? '已复制' : '复制会话' }}</button>
                                </div>
                                <div class="ro-feed-wrap">
                                    <ol v-if="chainPageRows.length > 0" class="ro-chains">
                                        <li v-for="(chain, index) in chainPageRows" :key="chain.id" class="ro-chain">
                                            <button class="ro-chain-head" @click="openChainDetail(chain.id)">
                                                <span class="ro-chain-no">{{ rowNo(chainPage, CHAIN_PAGE_SIZE, index) }}</span>
                                                <span class="ro-chain-id" :title="chain.id">{{ chain.id }}</span>
                                                <span class="ro-chain-time">{{ fmtClock(chain.endedAt) }}</span>
                                                <span class="ro-chain-meta">{{ chain.attempts.length }} 次尝试 · 换号 {{ chain.switches.length }} 次</span>
                                                <span class="ro-chain-result" :class="chain.ok ? 'ok' : 'danger'">{{ chain.ok ? '成功' : '失败' }}</span>
                                                <span class="ro-chain-caret"></span>
                                            </button>
                                        </li>
                                    </ol>
                                    <div v-else class="ro-feed-empty">这个会话没有请求</div>
                                </div>
                                <div class="ro-pager">
                                    <span class="ro-pager-info">共 {{ openSessionData.chains.length }} 条</span>
                                    <div class="ro-pager-btns">
                                        <button class="btn tiny" :disabled="chainPage <= 1" @click="flipPage('chain', 'prev')">上一页</button>
                                        <button
                                            v-for="(item, index) in pageNumbers(chainPageCount, chainPage)"
                                            :key="index"
                                            class="btn tiny ro-page-no"
                                            :class="{ active: item === chainPage, ghost: item === '…' }"
                                            :disabled="item === '…'"
                                            @click="goPage('chain', item)"
                                        >{{ item }}</button>
                                        <button class="btn tiny" :disabled="chainPage >= chainPageCount" @click="flipPage('chain', 'next')">下一页</button>
                                    </div>
                                </div>
                            </div>

                            <!-- 会话列表：同一会话只出现一次 -->
                            <template v-else>
                                <div class="ro-feed-wrap">
                                    <ol v-if="sessionPageRows.length > 0" class="ro-chains">
                                        <li v-for="(session, index) in sessionPageRows" :key="session.id" class="ro-chain">
                                            <button class="ro-chain-head" @click="openSessionDetail(session.id)">
                                                <span class="ro-chain-no">{{ rowNo(sessionPage, SESSION_PAGE_SIZE, index) }}</span>
                                                <span class="ro-chain-id" :title="session.sessionId || ''">
                                                    {{ session.sessionId ? shortSession(session.sessionId) : session.chains[0].id }}
                                                </span>
                                                <span class="ro-chain-time">{{ fmtClock(session.lastAt) }}</span>
                                                <span class="ro-chain-meta">{{ session.chains.length }} 次请求 · 换号 {{ session.switches }} 次 · 成功 {{ session.ok }} / 失败 {{ session.fail }}</span>
                                                <span class="ro-chain-result" :class="session.fail > 0 ? 'danger' : 'ok'">{{ session.fail > 0 ? '有失败' : '全部成功' }}</span>
                                                <span class="ro-chain-caret"></span>
                                            </button>
                                        </li>
                                    </ol>
                                    <div v-else class="ro-feed-empty">最近没有请求</div>
                                </div>
                                <div class="ro-pager">
                                    <span class="ro-pager-info">共 {{ sessions.length }} 个会话</span>
                                    <div class="ro-pager-btns">
                                        <button class="btn tiny" :disabled="sessionPage <= 1" @click="flipPage('session', 'prev')">上一页</button>
                                        <button
                                            v-for="(item, index) in pageNumbers(sessionPageCount, sessionPage)"
                                            :key="index"
                                            class="btn tiny ro-page-no"
                                            :class="{ active: item === sessionPage, ghost: item === '…' }"
                                            :disabled="item === '…'"
                                            @click="goPage('session', item)"
                                        >{{ item }}</button>
                                        <button class="btn tiny" :disabled="sessionPage >= sessionPageCount" @click="flipPage('session', 'next')">下一页</button>
                                    </div>
                                </div>
                            </template>
                        </template>
                    </section>

                    <aside class="ro-side">
                        <section class="ro-panel ro-access-panel">
                            <div class="ro-panel-head">
                                <span class="ro-panel-title">接入健康</span>
                                <span class="ro-panel-count">{{ accesses.length }} 家</span>
                            </div>
                            <div class="ro-access-list">
                                <div v-for="access in accesses" :key="access.id" class="ro-access-row">
                                    <div class="ro-access-top">
                                        <span class="ro-access-name">{{ accessLabelOf(access.id) }}</span>
                                        <span class="chip" :class="healthClass(access)" :title="access.error || ''">{{ healthText(access) }}</span>
                                        <button
                                            v-if="props.onOpenAccess"
                                            class="ro-access-go"
                                            @click="props.onOpenAccess(access.id)"
                                        >进入</button>
                                    </div>
                                    <div class="ro-access-nums">
                                        <span>今日 <b>{{ todayText(todayOfAccess(access)) }}</b></span>
                                        <span>成功率 <b>{{ rateText(todayOfAccess(access)) }}</b></span>
                                        <span>处理中 <b>{{ fmtInt(access.runtime?.inflight) }}</b></span>
                                    </div>
                                </div>
                                <div v-if="accesses.length === 0" class="ro-feed-empty">还没有接入读数</div>
                            </div>
                        </section>

                        <section class="ro-panel ro-checkin-panel">
                            <div class="ro-panel-head">
                                <span class="ro-panel-title">今日签到</span>
                                <span class="ro-panel-state">{{ checkinStateText }}</span>
                            </div>
                            <div v-if="checkinCounts" class="ro-checkin-body">
                                <div class="ro-checkin-main">
                                    <b>{{ checkinCounts.done }}<i>/{{ checkinCounts.total }}</i></b>
                                    <span class="ro-checkin-pct">{{ checkinRate === null ? '—' : `${checkinRate}%` }}</span>
                                </div>
                                <div class="ro-progress">
                                    <i :style="{ width: `${checkinRate === null ? 0 : checkinRate}%` }"></i>
                                </div>
                                <div class="ro-checkin-nums">
                                    <span>待签 <b>{{ checkinCounts.pending }}</b></span>
                                    <span :class="{ 'is-danger': checkinCounts.failed > 0 }">失败 <b>{{ checkinCounts.failed }}</b></span>
                                    <span>下一轮 <b>{{ nextRunText }}</b></span>
                                </div>
                                <div v-if="checkinProviders.length > 0" class="ro-checkin-chips">
                                    <span v-for="item in checkinProviders" :key="item.provider" :title="item.provider">
                                        {{ providerLabel(item.provider, { withAccess: false }) }} {{ item.done }}/{{ item.total }}
                                    </span>
                                </div>
                            </div>
                            <div v-else class="ro-feed-empty">签到读数没读到</div>
                        </section>

                        <section class="ro-panel ro-alert-panel">
                            <div class="ro-panel-head">
                                <span class="ro-panel-title">告警</span>
                                <span class="ro-panel-count">{{ alerts.length }}</span>
                            </div>
                            <ul class="ro-alerts">
                                <li v-for="(alert, index) in alerts.slice(0, 2)" :key="index" :class="`is-${alert.tone}`">
                                    <i class="ro-alert-dot"></i>
                                    <span :title="alert.title || alert.text">{{ alert.text }}</span>
                                </li>
                                <li v-if="alerts.length === 0" class="is-ok">
                                    <i class="ro-alert-dot"></i>
                                    <span>暂无告警</span>
                                </li>
                            </ul>
                        </section>
                    </aside>
                </div>

                <!-- 底部：渠道热力 + 换号热点 -->
                <div class="ro-bottom">
                    <section class="ro-panel ro-heat">
                        <div class="ro-panel-head">
                            <span class="ro-panel-title">渠道热力</span>
                            <span class="ro-panel-hint">只列此刻有动静或退避的渠道</span>
                            <span class="ro-panel-count">{{ heatRows.length }}/{{ totalChannels }}</span>
                        </div>
                        <div class="ro-heat-body">
                            <table class="plan-table ro-heat-table">
                                <colgroup>
                                    <col style="width: 7%" />
                                    <col style="width: 31%" />
                                    <col style="width: 18%" />
                                    <col style="width: 12%" />
                                    <col style="width: 10%" />
                                    <col style="width: 11%" />
                                    <col style="width: 11%" />
                                </colgroup>
                                <thead>
                                    <tr>
                                        <th>序号</th>
                                        <th>渠道</th>
                                        <th>活跃号</th>
                                        <th class="ta-right">处理中</th>
                                        <th class="ta-right">暂停</th>
                                        <th>锁</th>
                                        <th>退避</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-for="(channel, index) in heatPageRows" :key="channel.provider">
                                        <td class="ro-heat-no">{{ rowNo(heatPage, HEAT_PAGE_SIZE, index) }}</td>
                                        <td>
                                            <div class="ro-channel">
                                                <ProviderLogo :provider="channel.provider" :label="providerLabel(channel.provider, { withAccess: false })" :size="16" :radius="4" />
                                                <span class="ro-channel-name" :title="channel.provider">{{ providerLabel(channel.provider, { withAccess: false }) }}</span>
                                                <AccessChip :access-id="accessOfProvider(channel.provider)" />
                                            </div>
                                        </td>
                                        <td class="ro-channel-acct" :title="channel.activeAccountId || ''">
                                            {{ channel.activeAccountName ? maskAccountName(channel.activeAccountName) : maskAccount(accountShort(channel.activeAccountId || '')) }}
                                        </td>
                                        <td class="num ta-right">{{ channel.inFlight > 0 ? fmtInt(channel.inFlight) : '—' }}</td>
                                        <td class="num ta-right">{{ (channel.cooldowns ?? []).length > 0 ? fmtInt(channel.cooldowns.length) : '—' }}</td>
                                        <td>{{ channel.switchLocked ? '锁着' : '—' }}</td>
                                        <td :class="channel.channelCooling ? 'is-danger' : ''">{{ channel.channelCooling ? '退避中' : '—' }}</td>
                                    </tr>
                                    <tr v-if="heatRows.length === 0">
                                        <td colspan="7" class="ro-heat-empty">此刻没有渠道在干活，也没有渠道退避</td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                        <div class="ro-heat-foot">
                            <span>共 {{ totalChannels }} 个渠道，{{ idleChannels }} 个空闲（不占版面）</span>
                            <span v-if="heatPageCount > 1" class="ro-heat-pager">
                                <button class="btn tiny" :disabled="heatPage <= 1" @click="flipPage('heat', 'prev')">上一页</button>
                                <button
                                    v-for="(item, index) in pageNumbers(heatPageCount, heatPage)"
                                    :key="index"
                                    class="btn tiny ro-page-no"
                                    :class="{ active: item === heatPage, ghost: item === '…' }"
                                    :disabled="item === '…'"
                                    @click="goPage('heat', item)"
                                >{{ item }}</button>
                                <button class="btn tiny" :disabled="heatPage >= heatPageCount" @click="flipPage('heat', 'next')">下一页</button>
                            </span>
                        </div>
                    </section>

                    <section class="ro-panel ro-switchtop">
                        <div class="ro-panel-head">
                            <span class="ro-panel-title">换号热点</span>
                            <span class="ro-panel-hint">今日最常换的账号对</span>
                            <span class="ro-panel-count">{{ monitor?.switches?.count ?? '—' }}</span>
                        </div>
                        <div class="ro-switchtop-body">
                            <ul v-if="topPairs.length > 0" class="ro-pairs">
                                <li v-for="(pair, index) in topPairs" :key="`${pair.fromAccount}-${pair.toAccount}`">
                                    <span class="ro-pair-no">{{ index + 1 }}</span>
                                    <span class="ro-pair-from" :title="pair.fromAccount">{{ pairAccount(pair.fromProvider, pair.fromAccount, pair.fromAccountName) }}</span>
                                    <span class="ro-pair-arrow">→</span>
                                    <span class="ro-pair-to" :title="pair.toAccount">{{ pairAccount(pair.toProvider, pair.toAccount, pair.toAccountName) }}</span>
                                    <b class="ro-pair-count">{{ fmtInt(pair.count) }}</b>
                                </li>
                            </ul>
                            <div v-else class="ro-feed-empty">今天还没换过号</div>
                            <div v-if="topReasons.length > 0" class="ro-reasons">
                                <span v-for="reason in topReasons" :key="reason.code" class="ro-reason-chip" :title="reason.text">
                                    {{ reason.text }}<b>{{ reason.count }}</b>
                                </span>
                            </div>
                        </div>
                    </section>

                    <section class="ro-panel ro-top">
                        <div class="ro-panel-head">
                            <span class="ro-panel-title">今日 Top</span>
                            <div class="ro-tabs ro-top-tabs">
                                <button :class="{ active: topTab === 'channel' }" @click="topTab = 'channel'">渠道</button>
                                <button :class="{ active: topTab === 'model' }" @click="topTab = 'model'">模型</button>
                                <button :class="{ active: topTab === 'fail' }" @click="topTab = 'fail'">失败</button>
                            </div>
                            <span class="ro-panel-count">{{ topCount }}</span>
                        </div>
                        <div class="ro-top-body">
                            <ul v-if="topTab === 'channel'" class="ro-top-list">
                                <li v-for="(row, index) in topChannels" :key="row.provider">
                                    <span class="ro-top-no">{{ index + 1 }}</span>
                                    <span class="ro-top-name" :title="row.provider">{{ shortProviderOf(row.provider) }}</span>
                                    <b>{{ fmtInt(row.requests) }}</b>
                                    <em>{{ fmtTokensZh(row.tokens) }}</em>
                                </li>
                                <li v-if="topChannels.length === 0" class="ro-top-empty">今日还没有请求</li>
                            </ul>
                            <ul v-else-if="topTab === 'model'" class="ro-top-list">
                                <li v-for="(row, index) in topModels" :key="row.model">
                                    <span class="ro-top-no">{{ index + 1 }}</span>
                                    <span class="ro-top-name" :title="row.model">{{ row.model }}</span>
                                    <b>{{ fmtInt(row.requests) }}</b>
                                    <em>{{ fmtTokensZh(row.tokens) }}</em>
                                </li>
                                <li v-if="topModels.length === 0" class="ro-top-empty">今日还没有请求</li>
                            </ul>
                            <ul v-else class="ro-top-list">
                                <li v-for="(row, index) in topFails" :key="row.code">
                                    <span class="ro-top-no">{{ index + 1 }}</span>
                                    <span class="ro-top-name">{{ row.label }}</span>
                                    <b class="is-danger">{{ fmtInt(row.count) }}</b>
                                </li>
                                <li v-if="topFails.length === 0" class="ro-top-empty">今天没有失败请求</li>
                            </ul>
                        </div>
                    </section>
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">只读 · 数据来自 Router 自己的运行态与流水 · 各家签到 / 消耗报表去对应接入的总览页</span>
                <span class="footer-note">同一会话只列一次；点开看每次请求的换号过程</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 运行监控：状态带 + KPI + 实时流 + 热力（一屏锁死，列表分页） ── */

.ro-page {
    min-width: 0;
}

/* 不滚：内容按 flex 分配，列表分页、面板不出内部滚动条 */
.ro-page .acct-scroll {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 12px 10px;
    overflow: hidden;
}

.ro-strip {
    gap: 10px;
}

.ro-strip-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11.5px;
    color: var(--text-soft);
    white-space: nowrap;
}

.ro-strip-item b {
    color: var(--text);
    font-variant-numeric: tabular-nums;
    font-weight: 650;
}

.ro-strip-item.is-warn {
    color: var(--warn, #b45309);
}

.ro-strip-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--ok, #16a34a);
}

.ro-strip-dot.warn {
    background: var(--warn, #d97706);
}

.ro-updated {
    margin-left: auto;
}

/* 首轮占位：与其它页同一套流光骨架 */
.ro-skeleton {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
    padding: 14px 16px;
}

.ro-skeleton-card {
    height: 96px;
    border-radius: var(--radius);
    border: 1px solid #eef1f8;
    background-image:
        linear-gradient(100deg, rgba(255, 255, 255, 0) 20%, rgba(99, 102, 241, 0.07) 46%, rgba(255, 255, 255, 0) 72%),
        linear-gradient(180deg, #f7f9fe 0%, #eef2fa 100%);
    background-size: 220% 100%, auto;
    background-repeat: no-repeat;
    animation: ro-sk-sheen 1.8s var(--vr-ease) infinite;
}

@keyframes ro-sk-sheen {
    0% {
        background-position: 130% 0, 0 0;
    }

    100% {
        background-position: -30% 0, 0 0;
    }
}

@media (prefers-reduced-motion: reduce) {
    .ro-skeleton-card {
        animation: none;
        background-image: linear-gradient(180deg, #f7f9fe 0%, #eef2fa 100%);
    }
}

.ro-alert {
    flex: none;
    margin: 8px 16px 0;
    padding: 7px 10px;
    border: 1px solid #fecaca;
    border-radius: var(--radius-sm);
    background: var(--danger-soft);
    color: var(--danger);
    font-size: 12px;
}

.ro-empty {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 24px;
    text-align: center;
    color: var(--muted);
}

.ro-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    border: 1px solid #e2e7ff;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.055),
        0 10px 22px -14px rgba(79, 70, 229, 0.45);
}

.ro-empty p {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-soft);
}

.ro-empty span {
    font-size: 12px;
    color: var(--muted);
}

/* ── KPI ── */
.ro-kpis {
    flex: none;
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 8px;
}

.ro-kpi {
    position: relative;
    overflow: hidden;
    padding: 7px 11px 8px;
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    background: var(--vr-surface-grad);
    box-shadow: var(--vr-card-shadow);
}

.ro-kpi::before {
    content: '';
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 2px;
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.5) 0%, rgba(14, 165, 233, 0.3) 55%, rgba(14, 165, 233, 0) 100%);
}

.ro-kpi.is-warn::before {
    background: linear-gradient(90deg, rgba(217, 119, 6, 0.6) 0%, rgba(245, 158, 11, 0.25) 55%, rgba(245, 158, 11, 0) 100%);
}

.ro-kpi-label {
    font-size: 11px;
    letter-spacing: 0.02em;
    color: var(--muted);
}

.ro-kpi-value {
    margin-top: 1px;
    font-size: 21px;
    font-weight: 700;
    letter-spacing: -0.4px;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    line-height: 1.2;
}

.ro-kpi-note {
    margin-top: 2px;
    font-size: 10.5px;
    color: var(--text-soft);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

/* 迷你柱：60 根分钟柱，跟在说明文字下面 */
.ro-spark {
    margin-top: 4px;
    height: 14px;
    display: flex;
    align-items: flex-end;
    gap: 1px;
    opacity: 0.55;
    pointer-events: none;
}

.ro-spark i {
    flex: 1 1 0;
    min-width: 0;
    border-radius: 1px;
    background: linear-gradient(180deg, #6366f1 0%, #a5b4fc 100%);
}

/* ── 两列主体：吃满剩余高度 ── */
.ro-main {
    flex: 1 1 auto;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 2.05fr) minmax(290px, 1fr);
    gap: 8px;
}

.ro-panel {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    background: var(--panel, #fff);
    box-shadow: var(--vr-card-shadow);
    overflow: hidden;
}

.ro-panel-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: none;
    padding: 7px 12px 6px;
    background: var(--vr-surface-head);
    border-bottom: 1px solid var(--line);
}

.ro-panel-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
}

.ro-panel-hint {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 10.5px;
    color: var(--muted);
}

.ro-panel-count {
    margin-left: auto;
    padding: 1px 8px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface-2);
    font-size: 10.5px;
    color: var(--text-soft);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 页签：与面板头同高，不额外占一行 */
.ro-tabs {
    display: inline-flex;
    gap: 2px;
    margin-left: 6px;
    padding: 2px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface-2);
}

.ro-tabs button {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 9px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--text-soft);
    font-size: 11px;
    cursor: pointer;
}

.ro-tabs button b {
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    opacity: 0.75;
}

.ro-tabs button.active {
    background: #fff;
    color: var(--text);
    box-shadow: 0 1px 2px rgba(16, 24, 40, 0.08);
}

/* 列表区：只放分页后的一页，永远不出滚动条 */
.ro-feed-wrap {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
}

.ro-feed {
    margin: 0;
    padding: 2px 0;
    list-style: none;
}

.ro-feed-row {
    display: grid;
    grid-template-columns: 24px 62px minmax(0, 1fr) 92px 62px 58px 54px;
    align-items: center;
    gap: 6px;
    padding: 3px 12px;
    border-bottom: 1px solid #f2f4f9;
    font-size: 11.5px;
    color: var(--text-soft);
}

.ro-feed-no {
    text-align: right;
    color: var(--muted);
    font-size: 10px;
    font-variant-numeric: tabular-nums;
}

.ro-feed-row:last-child {
    border-bottom: 0;
}

.ro-feed-time {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    font-size: 10.5px;
}

.ro-feed-main {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
}

.ro-feed-provider {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text);
    font-weight: 600;
}

.ro-feed-model {
    min-width: 0;
    flex: 1 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--muted);
    font-size: 10.5px;
}

.ro-feed-acct {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-soft);
    font-size: 10.5px;
}

.ro-feed-status {
    text-align: center;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.ro-feed-status.ok {
    color: #15803d;
    background: #e8f7ee;
}

.ro-feed-status.warn {
    color: #b45309;
    background: #fdf3e3;
}

.ro-feed-status.danger {
    color: #b91c1c;
    background: #fdecec;
}

.ro-feed-dur,
.ro-feed-token {
    text-align: right;
    font-variant-numeric: tabular-nums;
    color: var(--text-soft);
    font-size: 10.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.ro-feed-empty {
    padding: 22px 12px;
    text-align: center;
    font-size: 12px;
    color: var(--muted);
}

/* 分页条：面板底部固定一行 */
.ro-pager {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
    padding: 4px 12px;
    border-top: 1px solid #f2f4f9;
    background: #fbfcff;
}

.ro-pager-info {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 10.5px;
    color: var(--muted);
}

/* 上一页 / 页码 / 下一页：紧凑按钮条 */
.ro-pager-btns {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    flex: none;
}

.ro-pager-btns .btn,
.ro-heat-pager .btn {
    padding: 2px 7px;
    font-size: 10.5px;
    line-height: 1.5;
    border-radius: 6px;
}

.ro-page-no {
    min-width: 22px;
    padding: 2px 4px;
    text-align: center;
    font-variant-numeric: tabular-nums;
}

.ro-page-no.active {
    border-color: var(--brand);
    background: var(--brand);
    color: #fff;
}

.ro-page-no.ghost {
    border-color: transparent;
    background: transparent;
    color: var(--muted);
    cursor: default;
}

/* ── 换号链路 ── */
.ro-chains {
    margin: 0;
    padding: 3px 6px;
    list-style: none;
}

.ro-chain {
    margin: 3px 0;
    border: 1px solid #eef1f8;
    border-radius: 8px;
    background: linear-gradient(180deg, #fbfcff 0%, #f7f9fe 100%);
}

.ro-chain-head {
    display: grid;
    grid-template-columns: 24px minmax(0, 210px) 60px minmax(0, 1fr) 64px 10px;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 5px 9px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    text-align: left;
    cursor: pointer;
    font-size: 11px;
    color: var(--text-soft);
}

.ro-chain-head:hover {
    background: #f2f6ff;
}

.ro-chain-no {
    flex: none;
    width: 16px;
    text-align: right;
    color: var(--muted);
    font-size: 10px;
    font-variant-numeric: tabular-nums;
}

.ro-chain-id {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 10.5px;
    color: var(--text);
    font-weight: 600;
}

.ro-chain-time {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 会话回合：同一会话里这是第几次请求 */
.ro-chain-turn {
    flex: none;
    padding: 0 6px;
    border-radius: 999px;
    background: #eef1ff;
    color: var(--brand);
    font-size: 10px;
    white-space: nowrap;
}

.ro-chain-meta {
    margin-left: 0;
    color: var(--text-soft);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.ro-chain-result {
    padding: 1px 7px;
    border-radius: 999px;
    font-size: 10.5px;
    white-space: nowrap;
}

.ro-chain-result.ok {
    color: #15803d;
    background: #e8f7ee;
}

.ro-chain-result.danger {
    color: #b91c1c;
    background: #fdecec;
}

.ro-chain-caret {
    width: 0;
    height: 0;
    border-top: 4px solid transparent;
    border-bottom: 4px solid transparent;
    border-left: 5px solid var(--muted);
    flex: none;
}

/* 会话详情：会话头 + 链路列表 + 分页，面板内三层视图 */
.ro-session-detail {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    padding: 6px 10px 0;
}

.ro-session-detail .ro-chain-detail-head {
    flex: none;
}

.ro-session-detail .ro-feed-wrap {
    flex: 1 1 auto;
    min-height: 0;
}

.ro-session-detail .ro-pager {
    margin-top: 2px;
}

/* 链路详情：面板内切换视图，不放滚动条 */
.ro-chain-detail {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
    padding: 6px 10px;
}

.ro-chain-detail-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-bottom: 5px;
    border-bottom: 1px solid #f2f4f9;
}

.ro-chain-note {
    padding: 5px 0 0;
    font-size: 10.5px;
    color: var(--warn, #b45309);
}

.ro-chain-session-line {
    padding: 4px 0 0;
    font-size: 10.5px;
    color: var(--text-soft);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-chain-steps {
    margin: 0;
    padding: 2px 0 0;
    list-style: none;
}

.ro-step {
    padding: 4px 0;
    border-bottom: 1px dashed #eef1f8;
}

.ro-step:last-child {
    border-bottom: 0;
}

.ro-step-line {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 11px;
    color: var(--text-soft);
}

.ro-step-no {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 17px;
    height: 17px;
    border-radius: 50%;
    background: #eef1ff;
    color: var(--brand);
    font-size: 10px;
    font-weight: 700;
    flex: none;
}

.ro-step-target {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    color: var(--text);
    font-weight: 600;
}

.ro-step-target span {
    white-space: nowrap;
}

.ro-step-target em {
    font-style: normal;
    font-weight: 500;
    color: var(--text-soft);
    font-size: 10.5px;
    white-space: nowrap;
}

.ro-step-status {
    margin-left: auto;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10.5px;
    white-space: nowrap;
}

.ro-step-status.ok {
    color: #15803d;
    background: #e8f7ee;
}

.ro-step-status.warn {
    color: #b45309;
    background: #fdf3e3;
}

.ro-step-status.danger {
    color: #b91c1c;
    background: #fdecec;
}

.ro-step-dur,
.ro-step-token {
    font-variant-numeric: tabular-nums;
    color: var(--text-soft);
    font-size: 10.5px;
    white-space: nowrap;
}

.ro-step-err {
    margin: 2px 0 0 24px;
    font-size: 10.5px;
    color: var(--danger);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-step-switch {
    margin: 3px 0 0 24px;
    padding: 2px 7px;
    border-radius: 6px;
    background: #fff7ed;
    color: #b45309;
    font-size: 10.5px;
}

/* ── 右侧：接入健康 + 告警 ── */
.ro-side {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-height: 0;
}

.ro-access-panel {
    flex: 1 1 auto;
}

.ro-alert-panel {
    flex: 0 0 auto;
    max-height: 78px;
}

/* 今日签到：一行读数 + 进度条 + 渠道胶囊 */
.ro-checkin-panel {
    flex: 0 0 auto;
}

.ro-panel-state {
    padding: 1px 7px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface-2);
    font-size: 10px;
    color: var(--text-soft);
    white-space: nowrap;
}

.ro-checkin-body {
    flex: 1 1 auto;
    min-height: 0;
    padding: 3px 12px 4px;
}

.ro-checkin-main {
    display: flex;
    align-items: baseline;
    gap: 6px;
}

.ro-checkin-main b {
    font-size: 16px;
    font-weight: 700;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    line-height: 1.1;
}

.ro-checkin-main b i {
    font-style: normal;
    font-size: 11px;
    font-weight: 500;
    color: var(--muted);
}

.ro-checkin-pct {
    margin-left: auto;
    font-size: 11px;
    font-weight: 600;
    color: var(--text-soft);
    font-variant-numeric: tabular-nums;
}

.ro-progress {
    height: 5px;
    margin-top: 4px;
    border-radius: 999px;
    background: #eef1f8;
    overflow: hidden;
}

.ro-progress i {
    display: block;
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, #34d399 0%, #10b981 100%);
    transition: width 0.2s var(--vr-ease);
}

.ro-checkin-nums {
    display: flex;
    flex-wrap: wrap;
    gap: 2px 9px;
    margin-top: 4px;
    font-size: 10.5px;
    color: var(--muted);
}

.ro-checkin-nums b {
    color: var(--text);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.ro-checkin-nums .is-danger b {
    color: var(--danger);
}

.ro-checkin-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 2px;
    margin-top: 2px;
}

.ro-checkin-chips span {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 0 5px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface-2);
    font-size: 9.5px;
    color: var(--text-soft);
}

.ro-access-list {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
    padding: 1px 0;
}

.ro-access-row {
    padding: 2px 12px;
    border-bottom: 1px solid #f2f4f9;
}

.ro-access-row:last-child {
    border-bottom: 0;
}

.ro-access-top {
    display: flex;
    align-items: center;
    gap: 6px;
}

.ro-access-name {
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-access-go {
    margin-left: auto;
    padding: 0 6px;
    border: 0;
    background: transparent;
    color: var(--brand);
    font-size: 10.5px;
    cursor: pointer;
}

.ro-access-nums {
    display: flex;
    flex-wrap: wrap;
    gap: 1px 9px;
    margin-top: 1px;
    font-size: 10px;
    color: var(--muted);
}

.ro-access-nums b {
    color: var(--text);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.ro-alerts {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
    margin: 0;
    padding: 4px 12px;
    list-style: none;
}

.ro-alerts li {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    padding: 2px 0;
    font-size: 11px;
    color: var(--text-soft);
}

.ro-alerts li span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-alert-dot {
    width: 6px;
    height: 6px;
    margin-top: 4px;
    border-radius: 50%;
    background: var(--muted);
    flex: none;
}

.ro-alerts .is-danger .ro-alert-dot {
    background: var(--danger, #dc2626);
}

.ro-alerts .is-warn .ro-alert-dot {
    background: var(--warn, #d97706);
}

.ro-alerts .is-info .ro-alert-dot {
    background: #0284c7;
}

.ro-alerts .is-ok .ro-alert-dot {
    background: var(--ok, #16a34a);
}

.ro-alerts .is-danger span {
    color: var(--danger);
}

.ro-alerts .is-more {
    color: var(--muted);
    font-size: 10.5px;
}

/* ── 底部：渠道热力 + 换号热点 ── */
.ro-bottom {
    flex: none;
    display: grid;
    grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr) minmax(0, 0.95fr);
    gap: 8px;
    height: 176px;
}

.ro-heat-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
}

.ro-heat-table {
    width: 100%;
}

.ro-heat-table td {
    font-size: 11px;
}

.ro-heat-no {
    color: var(--muted);
    font-size: 10px;
    font-variant-numeric: tabular-nums;
}

.ro-heat-table .is-danger {
    color: var(--danger);
}

.ro-channel {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.ro-channel-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-channel-acct {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-soft);
    font-size: 10.5px;
}

.ro-heat-empty {
    padding: 18px 8px;
    text-align: center;
    color: var(--muted);
    font-size: 11.5px;
}

.ro-heat-foot {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 3px 8px;
    flex: none;
    padding: 3px 12px 4px;
    border-top: 1px solid #f2f4f9;
    font-size: 10.5px;
    color: var(--muted);
}

.ro-heat-pager {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 3px;
}

.ro-switchtop-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
    padding: 5px 12px;
}

.ro-pairs {
    margin: 0;
    padding: 0;
    list-style: none;
}

.ro-pairs li {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 2px 0;
    font-size: 10.5px;
    color: var(--text-soft);
}

.ro-pair-from,
.ro-pair-to {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-pair-no {
    flex: none;
    width: 10px;
    text-align: right;
    color: var(--muted);
    font-size: 10px;
    font-variant-numeric: tabular-nums;
}

.ro-pair-from {
    flex: 1 1 0;
}

.ro-pair-to {
    flex: 1 1 0;
    color: var(--text);
    font-weight: 600;
}

.ro-pair-arrow {
    color: var(--muted);
    flex: none;
}

.ro-pair-count {
    margin-left: auto;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    font-weight: 650;
    flex: none;
}

.ro-reasons {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 4px;
    padding-top: 4px;
    border-top: 1px dashed #eef1f8;
}

.ro-reason-chip {
    padding: 1px 7px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface-2);
    font-size: 10px;
    color: var(--text-soft);
    white-space: nowrap;
}

.ro-reason-chip b {
    margin-left: 4px;
    color: var(--text);
    font-variant-numeric: tabular-nums;
}

/* 今日 Top：页签 + 四行榜单 */
.ro-top-tabs {
    margin-left: 4px;
    padding: 1px;
}

.ro-top-tabs button {
    padding: 1px 7px;
    font-size: 10px;
}

.ro-top-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
    padding: 4px 12px;
}

.ro-top-list {
    margin: 0;
    padding: 0;
    list-style: none;
}

.ro-top-list li {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 2px 0;
    font-size: 10.5px;
    color: var(--text-soft);
}

.ro-top-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-top-no {
    flex: none;
    width: 12px;
    text-align: right;
    color: var(--muted);
    font-size: 10px;
    font-variant-numeric: tabular-nums;
}

.ro-top-list b {
    color: var(--text);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.ro-top-list b.is-danger {
    color: var(--danger);
}

.ro-top-list em {
    width: 48px;
    flex: none;
    text-align: right;
    font-style: normal;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.ro-top-empty {
    color: var(--muted);
    font-size: 11px;
    padding: 8px 0;
}

/* 页脚说明：单行省略，长文案不把卡片撑出横向滚动 */
.footer-note {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* ── 窄屏 / 矮屏 ── */
@media (max-width: 1280px) {
    .ro-kpis {
        grid-template-columns: repeat(3, minmax(0, 1fr));
    }

    .ro-kpi:nth-child(4),
    .ro-kpi:nth-child(5) {
        display: none;
    }

    .ro-main,
    .ro-bottom {
        grid-template-columns: minmax(0, 1fr);
    }

    .ro-side {
        display: none;
    }

    .ro-bottom {
        height: auto;
    }

    .ro-switchtop {
        display: none;
    }

    .ro-top {
        display: none;
    }
}

@media (max-width: 860px) {
    .ro-kpis {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .ro-kpi:nth-child(3) {
        display: none;
    }

    .ro-feed-row {
        grid-template-columns: 24px 56px minmax(0, 1fr) 84px 56px;
    }

    .ro-feed-acct,
    .ro-feed-token {
        display: none;
    }
}
</style>
