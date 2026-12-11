<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
    fetchMakeupStatus,
    fetchMetrics,
    fetchMonitor,
    fetchRequests,
    fetchRouterOverview,
    fetchStatus,
    fetchSwitches
} from '../api.js';
import { fmtClock, fmtInt, fmtTokensZh } from '../format.js';
import { accountText, bareProvider, fmtMs, isOkRow, shortProviderOf } from '../components/ro/roFormat.js';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';
import { shortLabelOf } from '../../../shared/channelMeta.js';
import { useCountUp } from '../components/ro/useRoMotion.js';

/**
 * 监控大屏（`#route/screen`）—— 独立窗口挂墙看的一屏。
 *
 * 定位：不进任何菜单（VIEWS 里有它、NAV_* 里没有），只能靠深链或运行监控页头「大屏」按钮打开。
 *
 * 版面（一屏十三块，全部按可视高度分配，页面本身不出滚动条）：
 * 1. 顶带：大时钟 / 日期 / 运行时长 / 接入健康 / 告警 / 链路脉冲；
 * 2. KPI 带：今日请求 / 成功率 / Token / 处理中 / 排队 / 换号 / 首字 P50 / 耗时 P95；
 * 3. 主区三列：近 60 分钟流量（大图）、渠道实时、Top 渠道、今日 24 小时趋势、Top 模型；
 * 4. 底区五列：实时请求流、今日签到、接入读数、失败构成、换号原因。
 *
 * 取数节奏：运行态与流水 5 秒、今日统计与接入 15 秒、签到 60 秒。
 * 数据全部来自 Router 自己的运行态与流水（monitor / status / requests / switches / makeup / overview / metrics），
 * 不打网关、不查库；接口失败保留上一次读数，顶带挂红条，绝不把失败画成 0。
 *
 * 口径红线（与运行监控页一致）：
 * - 没有数据写「—」，不拿 0 冒充；
 * - 账号一律走 accountText 脱敏，模板里禁止直接插 account / accountName；
 * - 成功率 = ok / requests，无请求回 null。
 */

// ── 读数 ────────────────────────────────────────────────────

const status = ref(null);
const monitor = ref(null);
const overview = ref(null);
const requests = ref([]);
const switches = ref([]);
const makeup = ref(null);
const metrics = ref(null);
const updatedAt = ref(0);
const error = ref('');
/** 大时钟：每秒一跳，与数据刷新无关 */
const clock = ref(Date.now());

const FAST_MS = 5000;
const SLOW_MS = 15000;
const MAKEUP_MS = 60000;

let fastTimer = null;
let slowTimer = null;
let makeupTimer = null;
let clockTimer = null;
let fastInFlight = false;
let slowInFlight = false;

/** 数值兜底：非有限值回 fallback（不用 || 取默认，0 也是合法读数） */
function numOf(value, fallback = 0) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return fallback;
    }
    return number;
}

/**
 * 快节奏读数（5 秒）：运行态 + 两份流水尾部。
 * 任一失败保留上一次数据，只把原因挂到 error 上；锁与冷却不在这里拉（底区不展示锁表）。
 */
async function pullFast() {
    if (fastInFlight) {
        return;
    }
    fastInFlight = true;
    try {
        const [statusData, requestData, switchData] = await Promise.all([
            fetchStatus(),
            fetchRequests(120),
            fetchSwitches(60)
        ]);
        status.value = statusData;
        requests.value = Array.isArray(requestData?.requests) ? requestData.requests : [];
        switches.value = Array.isArray(switchData?.switches) ? switchData.switches : [];
        updatedAt.value = Date.now();
        error.value = '';
    } catch (failure) {
        error.value = failure?.message ? String(failure.message) : '读取失败';
    } finally {
        fastInFlight = false;
    }
}

/** 中节奏读数（15 秒）：今日统计 + 接入健康 + 实测指标 */
async function pullSlow() {
    if (slowInFlight) {
        return;
    }
    slowInFlight = true;
    try {
        const [monitorData, overviewData, metricsData] = await Promise.all([
            fetchMonitor(),
            fetchRouterOverview().catch(() => null),
            fetchMetrics().catch(() => null)
        ]);
        monitor.value = monitorData;
        if (overviewData) {
            overview.value = overviewData;
        }
        if (metricsData) {
            metrics.value = metricsData;
        }
        if (!updatedAt.value) {
            updatedAt.value = Date.now();
        }
    } catch (failure) {
        error.value = failure?.message ? String(failure.message) : '读取失败';
    } finally {
        slowInFlight = false;
    }
}

/** 慢节奏读数（60 秒）：签到进度 */
async function pullMakeup() {
    try {
        makeup.value = await fetchMakeupStatus();
    } catch {
        // 签到读不到不覆盖上一次读数，也不占用顶部红条（它不是链路健康指标）
    }
}

async function pullAll() {
    await Promise.all([pullFast(), pullSlow(), pullMakeup()]);
}

onMounted(() => {
    // 独立入口没有外壳帮忙预热渠道标签：本页自己拉一次（渠道名 / 简称 / 接入名都靠它）
    ensureChannelMeta();
    pullAll();
    fastTimer = setInterval(pullFast, FAST_MS);
    slowTimer = setInterval(pullSlow, SLOW_MS);
    makeupTimer = setInterval(pullMakeup, MAKEUP_MS);
    clockTimer = setInterval(() => {
        clock.value = Date.now();
    }, 1000);
});

onBeforeUnmount(() => {
    clearInterval(fastTimer);
    clearInterval(slowTimer);
    clearInterval(makeupTimer);
    clearInterval(clockTimer);
});

// ── 顶带 ────────────────────────────────────────────────────

/** 大时钟：HH:MM:SS */
const clockText = computed(() => {
    const date = new Date(clock.value);
    const pad = (value) => String(value).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
});

/** 日期：2026-12-11 周四 */
const dateText = computed(() => {
    const date = new Date(clock.value);
    const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${week[date.getDay()]}`;
});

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

/** 接入清单（接入健康与规模） */
const accessRows = computed(() => {
    const rows = Array.isArray(overview.value?.accesses) ? overview.value.accesses : [];
    return rows.map(row => {
        const today = row.today ?? null;
        let tone = 'idle';
        if (row.enabled !== true) {
            tone = 'off';
        } else if (row.health?.ok === true) {
            tone = 'ok';
        } else {
            tone = 'danger';
        }
        return {
            id: row.id,
            label: row.label ?? row.id,
            tone,
            enabled: row.enabled === true,
            requests: today ? numOf(today.requests) : null,
            tokens: today ? numOf(today.totalTokens) : null,
            inflight: numOf(row.runtime?.inflight),
            cooling: numOf(row.runtime?.cooling),
            locked: numOf(row.runtime?.locked),
            channels: numOf(row.scale?.channels),
            accounts: numOf(row.scale?.accounts),
            error: row.error ?? row.health?.detail ?? ''
        };
    });
});

/** 接入健康数：启用且探活正常 */
const healthyAccessText = computed(() => {
    const rows = accessRows.value.filter(row => row.enabled);
    if (rows.length === 0) {
        return '—';
    }
    const healthy = rows.filter(row => row.tone === 'ok').length;
    return `${healthy}/${rows.length}`;
});

/** 惩罚状态存储模式 */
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

/** 告警条数：接入探活异常 + 惩罚降级 + 排队积压（大屏只报「现在要处理」的） */
const alertCount = computed(() => {
    let count = 0;
    for (const row of accessRows.value) {
        if (row.enabled && row.tone !== 'ok') {
            count += 1;
        }
    }
    if (persistenceWarn.value) {
        count += 1;
    }
    if (queueDepth.value > 0) {
        count += 1;
    }
    return count;
});

// ── KPI 带 ──────────────────────────────────────────────────

const today = computed(() => monitor.value?.today ?? null);

const totalRequests = computed(() => (today.value ? numOf(today.value.requests) : null));
const totalTokens = computed(() => (today.value ? numOf(today.value.tokens) : null));

/** 成功率：无请求回 null */
const successRate = computed(() => {
    const data = today.value;
    if (!data || numOf(data.requests) <= 0) {
        return null;
    }
    return Math.round((numOf(data.ok) / numOf(data.requests)) * 1000) / 10;
});

/** 各渠道处理中合计 */
const inflight = computed(() => {
    const rows = Array.isArray(status.value?.channels) ? status.value.channels : [];
    return rows.reduce((sum, channel) => sum + numOf(channel.inFlight), 0);
});

const queueDepth = computed(() => numOf(status.value?.queueDepth ?? monitor.value?.queueDepth));

const switchCount = computed(() => numOf(monitor.value?.switches?.count));

const ttftP50 = computed(() => monitor.value?.latency?.ttftP50 ?? null);
const durationP95 = computed(() => monitor.value?.latency?.durationP95 ?? null);

const requestRoll = useCountUp(computed(() => (totalRequests.value === null ? Number.NaN : totalRequests.value)));
const rateRoll = useCountUp(computed(() => (successRate.value === null ? Number.NaN : successRate.value)), { decimals: 1 });
const inflightRoll = useCountUp(inflight);
const switchRoll = useCountUp(switchCount);

/** Token 大数直接折成亿 / 万，不滚动（滚到一半的「7.7 亿」比终值更误导） */
const tokenText = computed(() => {
    const value = totalTokens.value;
    if (value === null) {
        return '—';
    }
    return fmtTokensZh(value);
});

// ── 图表 ────────────────────────────────────────────────────

/**
 * 折线点集 → 平滑贝塞尔路径（Catmull-Rom 转三次贝塞尔）。
 * 点数不足 2 个回空串，页面不画线也不硬凑。
 */
function smoothPathOf(points) {
    if (points.length < 2) {
        return '';
    }
    let path = `M${points[0][0].toFixed(2)} ${points[0][1].toFixed(2)}`;
    for (let index = 0; index < points.length - 1; index += 1) {
        const prev = points[index === 0 ? 0 : index - 1];
        const current = points[index];
        const next = points[index + 1];
        const after = points[index + 2] ?? next;
        const c1x = current[0] + (next[0] - prev[0]) / 6;
        const c1y = current[1] + (next[1] - prev[1]) / 6;
        const c2x = next[0] - (after[0] - current[0]) / 6;
        const c2y = next[1] - (after[1] - current[1]) / 6;
        path += ` C${c1x.toFixed(2)} ${c1y.toFixed(2)} ${c2x.toFixed(2)} ${c2y.toFixed(2)} ${next[0].toFixed(2)} ${next[1].toFixed(2)}`;
    }
    return path;
}

/**
 * 数值序列 → 100×100 视口里的平滑折线 + 面积。
 *
 * @param {number[]} values 序列（从左到右）
 * @param {number} [forcedPeak] 强制使用的峰值（失败线要跟请求线共用一把尺，否则 1 次失败会被画成满屏高）
 * @returns {{line:string, area:string, peak:number}} 折线路径、面积路径、峰值
 */
function seriesOf(values, forcedPeak = 0) {
    const list = values.filter(value => Number.isFinite(value));
    if (list.length < 2) {
        return { line: '', area: '', peak: 0 };
    }
    let peak = Number.isFinite(forcedPeak) && forcedPeak > 0 ? forcedPeak : 0;
    if (peak <= 0) {
        peak = Math.max(...list, 1);
    }
    const step = 100 / (list.length - 1);
    const points = list.map((value, index) => [
        index * step,
        100 - (Math.max(0, value) / peak) * 92 - 4
    ]);
    const line = smoothPathOf(points);
    return {
        line,
        area: `${line} L100 100 L0 100 Z`,
        peak
    };
}

/** 近 60 分钟请求量（分钟桶，最旧 → 最新） */
const minuteSeries = computed(() => {
    const rows = Array.isArray(monitor.value?.minutes) ? monitor.value.minutes : [];
    return seriesOf(rows.map(row => numOf(row?.requests)));
});

/** 近 60 分钟峰值（图上标注「峰值 N/分」） */
const minutePeak = computed(() => minuteSeries.value.peak);

/** 近 60 分钟合计 */
const minuteTotal = computed(() => {
    const rows = Array.isArray(monitor.value?.minutes) ? monitor.value.minutes : [];
    return rows.reduce((sum, row) => sum + numOf(row?.requests), 0);
});

/** 今日 24 小时：只画到当前小时，并从第一个有请求的小时起画（开头一串 0 会把线拽到地板） */
const hourSeries = computed(() => {
    const rows = Array.isArray(monitor.value?.hourly) ? monitor.value.hourly : [];
    const nowHour = new Date(clock.value).getHours();
    const values = [];
    for (const row of rows) {
        const hour = numOf(row?.hour, -1);
        if (hour < 0 || hour > nowHour) {
            continue;
        }
        values.push(numOf(row?.requests));
    }
    let start = 0;
    while (start < values.length && values[start] === 0) {
        start += 1;
    }
    return seriesOf(values.slice(start));
});

/** 今日按小时峰值 */
const hourPeak = computed(() => hourSeries.value.peak);

/** 近 60 分钟失败数：与请求线共用同一峰值尺，画在同一张图上才诚实 */
const minuteFailSeries = computed(() => {
    const rows = Array.isArray(monitor.value?.minutes) ? monitor.value.minutes : [];
    return seriesOf(rows.map(row => numOf(row?.fail)), minuteSeries.value.peak);
});

// ── 渠道实时 ────────────────────────────────────────────────

/** 渠道标签：知识库简称优先，查不到退回复合键剥出的裸 id */
function labelOf(provider) {
    const label = providerLabel(provider);
    if (label) {
        return label;
    }
    const short = shortProviderOf(provider);
    if (short) {
        return short;
    }
    return String(provider ?? '');
}

/**
 * 榜单一类窄列的渠道标签：有登记简称用简称，没登记直接用裸 id。
 * 不用全称 —— 「Workbuddy2API 池入口（选号在面板）」这种一列放不下，截断后反而不认识。
 */
function rankLabelOf(provider) {
    const bare = bareProvider(provider);
    const short = shortLabelOf(bare);
    if (short && short !== bare) {
        return short;
    }
    if (bare) {
        return bare;
    }
    return String(provider ?? '');
}

/**
 * 渠道实时行：处理中多的排前面，其次按渠道排序表（这里用标签拼音兜底，避免额外请求）。
 * tone：danger（渠道退避）/ warn（换号锁）/ busy（有处理中）/ idle（空闲）。
 */
const channelRows = computed(() => {
    const rows = Array.isArray(status.value?.channels) ? status.value.channels : [];
    const accountCount = new Map();
    for (const channel of overview.value?.channels ?? []) {
        accountCount.set(channel.id, numOf(channel.accounts));
    }
    const list = rows.map(channel => {
        const activeInflight = numOf(channel.inFlight);
        let tone = 'idle';
        if (channel.channelCooling === true) {
            tone = 'danger';
        } else if (channel.switchLocked === true) {
            tone = 'warn';
        } else if (activeInflight > 0) {
            tone = 'busy';
        }
        return {
            provider: channel.provider,
            label: labelOf(channel.provider),
            inflight: activeInflight,
            tone,
            locked: channel.switchLocked === true,
            cooling: channel.channelCooling === true,
            account: accountText({ accountName: channel.activeAccountName }),
            cooldownCount: (channel.cooldowns ?? []).length,
            accounts: accountCount.get(channel.provider) ?? 0
        };
    });
    list.sort((left, right) => {
        const byInflight = right.inflight - left.inflight;
        if (byInflight !== 0) {
            return byInflight;
        }
        return left.label.localeCompare(right.label, 'zh-Hans-CN');
    });
    // 卡内一屏放得下 9 行；多出来的看不见，白白渲染
    return list.slice(0, 9);
});

/** 渠道统计小结：N 条在跑 / M 条空闲 */
const channelSummary = computed(() => {
    const rows = Array.isArray(status.value?.channels) ? status.value.channels : [];
    let busy = 0;
    let cooling = 0;
    for (const row of rows) {
        if (numOf(row.inFlight) > 0) {
            busy += 1;
        }
        if (row.channelCooling === true) {
            cooling += 1;
        }
    }
    return { busy, cooling, total: rows.length };
});

// ── Top 榜 ──────────────────────────────────────────────────

/** Top 渠道：按今日请求数，取前 6，条形宽度按最高值归一 */
const topChannels = computed(() => {
    const rows = Array.isArray(monitor.value?.byChannel) ? monitor.value.byChannel : [];
    const sorted = [...rows].sort((left, right) => numOf(right.requests) - numOf(left.requests)).slice(0, 6);
    const peak = sorted.reduce((max, row) => Math.max(max, numOf(row.requests)), 0);
    return sorted.map((row, index) => {
        const requests = numOf(row.requests);
        let width = 0;
        if (peak > 0) {
            width = Math.max(4, Math.round((requests / peak) * 100));
        }
        return {
            index,
            provider: row.provider,
            label: rankLabelOf(row.provider),
            requests,
            fail: numOf(row.fail),
            width
        };
    });
});

/** Top 模型：按今日请求数，取前 6 */
const topModels = computed(() => {
    const rows = Array.isArray(monitor.value?.byModel) ? monitor.value.byModel : [];
    const sorted = [...rows].sort((left, right) => numOf(right.requests) - numOf(left.requests)).slice(0, 6);
    const peak = sorted.reduce((max, row) => Math.max(max, numOf(row.requests)), 0);
    return sorted.map((row, index) => {
        const requests = numOf(row.requests);
        let width = 0;
        if (peak > 0) {
            width = Math.max(4, Math.round((requests / peak) * 100));
        }
        return {
            index,
            model: String(row.model ?? ''),
            requests,
            tokens: numOf(row.tokens),
            width
        };
    });
});

// ── 失败构成（环形） ────────────────────────────────────────

const DONUT_COLORS = ['#f87171', '#fbbf24', '#38bdf8', '#a78bfa', '#34d399', '#94a3b8'];
const DONUT_R = 40;
const DONUT_C = 2 * Math.PI * DONUT_R;

/** 失败分类：按次数倒序取前 5，其余折成一行小字 */
const failDonut = computed(() => {
    const rows = Array.isArray(monitor.value?.failKinds) ? monitor.value.failKinds : [];
    const sorted = [...rows].sort((left, right) => numOf(right.count) - numOf(left.count));
    const total = sorted.reduce((sum, row) => sum + numOf(row.count), 0);
    let offset = 0;
    const segments = sorted.slice(0, 5).map((row, index) => {
        const count = numOf(row.count);
        let length = 0;
        if (total > 0) {
            length = (count / total) * DONUT_C;
        }
        const segment = {
            code: row.code ?? `kind-${index}`,
            label: row.label ?? row.code ?? '其它',
            count,
            color: DONUT_COLORS[index % DONUT_COLORS.length],
            dash: `${length.toFixed(2)} ${(DONUT_C - length).toFixed(2)}`,
            offset: (-offset).toFixed(2)
        };
        offset += length;
        return segment;
    });
    return { segments, total };
});

/** 失败总数（今日） */
const failTotal = computed(() => {
    const data = today.value;
    if (!data) {
        return null;
    }
    return numOf(data.fail);
});

/** 失败率：无请求回 null */
const failRate = computed(() => {
    const data = today.value;
    if (!data || numOf(data.requests) <= 0) {
        return null;
    }
    return Math.round((numOf(data.fail) / numOf(data.requests)) * 1000) / 10;
});

// ── 实时请求流 ──────────────────────────────────────────────

/** 请求流：最新的在最上面（流水本身是追加写，倒过来看） */
const streamRows = computed(() => {
    const rows = Array.isArray(requests.value) ? requests.value : [];
    const list = [];
    for (let index = rows.length - 1; index >= 0; index -= 1) {
        const row = rows[index];
        if (!row) {
            continue;
        }
        const ok = isOkRow(row);
        let tone = 'danger';
        if (ok) {
            tone = 'ok';
        } else if (numOf(row.status) === 429 || numOf(row.status) === 401 || numOf(row.status) === 403) {
            tone = 'warn';
        }
        list.push({
            key: String(row.requestId ?? `${row.ts}-${index}`) + index,
            time: fmtClock(numOf(row.ts)),
            provider: rankLabelOf(row.provider),
            model: String(row.upstreamModel ?? ''),
            account: accountText(row),
            status: ok ? '成功' : (numOf(row.status) > 0 ? `HTTP ${numOf(row.status)}` : '中断'),
            tone,
            ttft: row.firstResponseMs ?? null,
            tokens: numOf(row.totalTokens),
            tier: String(row.tier ?? '')
        });
        // 底区一屏只放得下 10 行：再多也看不见，白渲染
        if (list.length >= 10) {
            break;
        }
    }
    return list;
});

// ── 今日签到 ────────────────────────────────────────────────

const makeupCounts = computed(() => makeup.value?.today?.counts ?? null);

/** 签到进度百分比：无应签回 null */
const makeupRate = computed(() => {
    const counts = makeupCounts.value;
    if (!counts || numOf(counts.total) <= 0) {
        return null;
    }
    return Math.round((numOf(counts.done) / numOf(counts.total)) * 100);
});

/** 签到环：半径 34 */
const MAKEUP_R = 34;
const MAKEUP_C = 2 * Math.PI * MAKEUP_R;
const makeupDash = computed(() => {
    const rate = makeupRate.value;
    if (rate === null) {
        return `0 ${MAKEUP_C}`;
    }
    const length = (MAKEUP_C * Math.min(100, Math.max(0, rate))) / 100;
    return `${length.toFixed(2)} ${(MAKEUP_C - length).toFixed(2)}`;
});

/** 签到三轮分账：主轮 / 复检轮 / 晚场轮 */
const makeupRounds = computed(() => {
    const rounds = makeup.value?.today?.roundCounts ?? null;
    if (!rounds) {
        return [];
    }
    const labels = { boot: '主轮', makeup: '复检', evening: '晚场', manual: '手动' };
    const list = [];
    for (const key of ['boot', 'makeup', 'evening']) {
        const row = rounds[key];
        if (!row) {
            continue;
        }
        list.push({
            key,
            label: labels[key],
            done: numOf(row.done),
            total: numOf(row.total),
            failed: numOf(row.failed)
        });
    }
    return list;
});

/** 下一轮时刻 + 倒计时（读 clock 让它每秒重算） */
const nextRun = computed(() => {
    const at = numOf(makeup.value?.nextRunAt);
    if (at <= 0) {
        return { text: '—', remain: '' };
    }
    const left = at - clock.value;
    if (left <= 0) {
        return { text: fmtClock(at), remain: '已到点' };
    }
    const minutes = Math.round(left / 60000);
    if (minutes >= 60) {
        return { text: fmtClock(at), remain: `${Math.floor(minutes / 60)} 小时后` };
    }
    return { text: fmtClock(at), remain: `${Math.max(1, minutes)} 分钟后` };
});

/** 签到状态文案 */
const makeupStateText = computed(() => {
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

// ── 换号原因 ────────────────────────────────────────────────

/** 换号原因 Top6：按次数倒序，条形按最高值归一 */
const switchReasons = computed(() => {
    const rows = Array.isArray(monitor.value?.switches?.reasons) ? monitor.value.switches.reasons : [];
    const sorted = [...rows].sort((left, right) => numOf(right.count) - numOf(left.count)).slice(0, 6);
    const peak = sorted.reduce((max, row) => Math.max(max, numOf(row.count)), 0);
    return sorted.map((row, index) => {
        const count = numOf(row.count);
        let width = 0;
        if (peak > 0) {
            width = Math.max(4, Math.round((count / peak) * 100));
        }
        return {
            index,
            text: row.text ?? row.code ?? '未知',
            count,
            width
        };
    });
});

/** 换号账号对 Top3：谁换到谁 */
const switchPairs = computed(() => {
    const rows = Array.isArray(monitor.value?.switches?.pairs) ? monitor.value.switches.pairs : [];
    return [...rows].sort((left, right) => numOf(right.count) - numOf(left.count)).slice(0, 3).map(row => ({
        key: `${row.fromProvider}-${row.fromAccount}-${row.toProvider}-${row.toAccount}`,
        from: `${rankLabelOf(row.fromProvider)} / ${accountText({ accountName: row.fromAccountName, account: row.fromAccount })}`,
        to: `${rankLabelOf(row.toProvider)} / ${accountText({ accountName: row.toAccountName, account: row.toAccount })}`,
        count: numOf(row.count)
    }));
});

// ── 实测指标小结 ────────────────────────────────────────────

/** 实测健康：样本数前 3 条「渠道 × 模型」的成功率（底区接入读数下方一行） */
const metricTop = computed(() => {
    const rows = Array.isArray(metrics.value?.entries) ? metrics.value.entries : [];
    const sorted = [...rows].sort((left, right) => numOf(right.samples) - numOf(left.samples)).slice(0, 3);
    return sorted.map(row => ({
        key: `${row.provider}::${row.model}`,
        label: rankLabelOf(row.provider),
        model: String(row.model ?? ''),
        rate: row.successRate === null || row.successRate === undefined ? null : Math.round(numOf(row.successRate) * 1000) / 10,
        ttft: row.ttftMs ?? null
    }));
});

/** 读数失败提示 */
const readFailed = computed(() => error.value !== '');
</script>

<template>
    <div class="bs-page">
        <!-- 背景：网格 + 两团光晕（纯装饰，不承载信息） -->
        <div class="bs-bg" aria-hidden="true">
            <span class="bs-bg-glow is-a"></span>
            <span class="bs-bg-glow is-b"></span>
            <span class="bs-bg-grid"></span>
        </div>

        <!-- ══ 顶带 ══════════════════════════════════════════ -->
        <header class="bs-top">
            <div class="bs-brand">
                <span class="bs-brand-mark">A2</span>
                <div class="bs-brand-text">
                    <strong>Agent2API Router</strong>
                    <small>多接入调度中枢 · 实时监控</small>
                </div>
            </div>

            <div class="bs-clock">
                <strong>{{ clockText }}</strong>
                <span>{{ dateText }}</span>
            </div>

            <div class="bs-top-facts">
                <span class="bs-fact">运行 <b>{{ uptimeText }}</b></span>
                <span class="bs-fact">接入 <b>{{ healthyAccessText }}</b> 正常</span>
                <span class="bs-fact">惩罚状态 <b>{{ persistenceText }}</b></span>
                <span class="bs-fact is-live">
                    <i class="bs-pulse"></i>实时
                </span>
                <span v-if="alertCount > 0" class="bs-fact is-danger">
                    <i class="bs-dot is-danger"></i>告警 {{ alertCount }}
                </span>
                <span v-if="readFailed" class="bs-fact is-danger" :title="error">
                    <i class="bs-dot is-danger"></i>读数失败 · 显示上次数据
                </span>
            </div>
        </header>

        <!-- ══ KPI 带 ════════════════════════════════════════ -->
        <section class="bs-kpi">
            <article class="bs-kpi-cell is-lead">
                <span class="bs-kpi-label">今日请求</span>
                <strong class="bs-kpi-value">{{ requestRoll.text.value }}</strong>
                <span class="bs-kpi-note">成功 {{ fmtInt(today?.ok) }} · 失败 {{ fmtInt(today?.fail) }}</span>
            </article>
            <article class="bs-kpi-cell" :class="{ 'is-warn': successRate !== null && successRate < 95 }">
                <span class="bs-kpi-label">成功率</span>
                <strong class="bs-kpi-value">{{ rateRoll.text.value }}<em v-if="successRate !== null">%</em></strong>
                <span class="bs-kpi-note">按请求去重口径</span>
            </article>
            <article class="bs-kpi-cell">
                <span class="bs-kpi-label">今日 Token</span>
                <strong class="bs-kpi-value">{{ tokenText }}</strong>
                <span class="bs-kpi-note">输入 + 输出合计</span>
            </article>
            <article class="bs-kpi-cell" :class="{ 'is-live': inflight > 0 }">
                <span class="bs-kpi-label">处理中</span>
                <strong class="bs-kpi-value">{{ inflightRoll.text.value }}</strong>
                <span class="bs-kpi-note">{{ channelSummary.busy }} 条渠道在跑</span>
            </article>
            <article class="bs-kpi-cell" :class="{ 'is-warn': queueDepth > 0 }">
                <span class="bs-kpi-label">排队</span>
                <strong class="bs-kpi-value">{{ fmtInt(queueDepth) }}</strong>
                <span class="bs-kpi-note">没有可用渠道时进队</span>
            </article>
            <article class="bs-kpi-cell">
                <span class="bs-kpi-label">今日换号</span>
                <strong class="bs-kpi-value">{{ switchRoll.text.value }}</strong>
                <span class="bs-kpi-note">失效 / 冷却 / 停用触发</span>
            </article>
            <article class="bs-kpi-cell">
                <span class="bs-kpi-label">首字 P50</span>
                <strong class="bs-kpi-value">{{ fmtMs(ttftP50) }}</strong>
                <span class="bs-kpi-note">成功请求</span>
            </article>
            <article class="bs-kpi-cell">
                <span class="bs-kpi-label">耗时 P95</span>
                <strong class="bs-kpi-value">{{ fmtMs(durationP95) }}</strong>
                <span class="bs-kpi-note">成功请求</span>
            </article>
        </section>

        <!-- ══ 主区：近 60 分钟 / 渠道实时 / Top 渠道 / 24 小时 / Top 模型 ══ -->
        <section class="bs-main">
            <!-- 近 60 分钟流量 -->
            <article class="bs-card is-flow">
                <header class="bs-card-head">
                    <h2>近 60 分钟流量</h2>
                    <span class="bs-card-meta">
                        合计 <b>{{ fmtInt(minuteTotal) }}</b> · 峰值 <b>{{ fmtInt(minutePeak) }}</b>/分
                    </span>
                </header>
                <div class="bs-chart">
                    <svg v-if="minuteSeries.line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                        <defs>
                            <linearGradient id="bsFlowFill" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stop-color="#6366f1" stop-opacity="0.55" />
                                <stop offset="100%" stop-color="#6366f1" stop-opacity="0.02" />
                            </linearGradient>
                            <filter id="bsGlow" x="-20%" y="-40%" width="140%" height="180%">
                                <feGaussianBlur stdDeviation="1.6" result="blur" />
                                <feMerge>
                                    <feMergeNode in="blur" />
                                    <feMergeNode in="SourceGraphic" />
                                </feMerge>
                            </filter>
                        </defs>
                        <!-- 横向参考线：四等分 -->
                        <g class="bs-grid-lines">
                            <line v-for="line in 4" :key="line" x1="0" :y1="line * 20" x2="100" :y2="line * 20" />
                        </g>
                        <path class="bs-area" :d="minuteSeries.area" fill="url(#bsFlowFill)" />
                        <path class="bs-line is-fail" :d="minuteFailSeries.line" vector-effect="non-scaling-stroke" />
                        <path class="bs-line" :d="minuteSeries.line" vector-effect="non-scaling-stroke" filter="url(#bsGlow)" />
                    </svg>
                    <div v-else class="bs-chart-empty">近 60 分钟还没有请求</div>
                </div>
                <footer class="bs-card-foot">
                    <span><i class="bs-swatch is-brand"></i>请求量</span>
                    <span><i class="bs-swatch is-danger"></i>失败量</span>
                    <span class="bs-card-foot-right">每分钟一桶 · 5 秒刷新</span>
                </footer>
            </article>

            <!-- 渠道实时 -->
            <article class="bs-card">
                <header class="bs-card-head">
                    <h2>渠道实时</h2>
                    <span class="bs-card-meta">
                        <b>{{ channelSummary.busy }}</b> 在跑 · <b>{{ channelSummary.cooling }}</b> 退避
                    </span>
                </header>
                <ul class="bs-chan-list">
                    <li v-for="row in channelRows" :key="row.provider" :class="`is-${row.tone}`">
                        <i class="bs-dot" :class="`is-${row.tone}`"></i>
                        <span class="bs-chan-name" :title="row.provider">{{ row.label }}</span>
                        <span class="bs-chan-account">{{ row.account }}</span>
                        <span class="bs-chan-count">{{ fmtInt(row.inflight) }}</span>
                        <span v-if="row.locked" class="bs-tag is-warn">锁</span>
                        <span v-if="row.cooling" class="bs-tag is-danger">退避</span>
                        <span v-if="row.cooldownCount > 0" class="bs-tag">{{ row.cooldownCount }} 冷却</span>
                    </li>
                    <li v-if="channelRows.length === 0" class="bs-empty">还没读到渠道运行态</li>
                </ul>
            </article>

            <!-- Top 渠道 -->
            <article class="bs-card">
                <header class="bs-card-head">
                    <h2>Top 渠道</h2>
                    <span class="bs-card-meta">今日请求数</span>
                </header>
                <ul class="bs-rank-list">
                    <li v-for="row in topChannels" :key="row.provider">
                        <span class="bs-rank-name" :title="row.provider">{{ row.label }}</span>
                        <span class="bs-rank-bar"><i :style="{ width: `${row.width}%` }"></i></span>
                        <span class="bs-rank-value">{{ fmtInt(row.requests) }}</span>
                        <span v-if="row.fail > 0" class="bs-rank-fail">{{ fmtInt(row.fail) }}</span>
                    </li>
                    <li v-if="topChannels.length === 0" class="bs-empty">今天还没有请求</li>
                </ul>
            </article>

            <!-- 今日 24 小时趋势 -->
            <article class="bs-card">
                <header class="bs-card-head">
                    <h2>今日 24 小时</h2>
                    <span class="bs-card-meta">峰值 <b>{{ fmtInt(hourPeak) }}</b>/时</span>
                </header>
                <div class="bs-chart">
                    <svg v-if="hourSeries.line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                        <defs>
                            <linearGradient id="bsHourFill" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.45" />
                                <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.02" />
                            </linearGradient>
                        </defs>
                        <g class="bs-grid-lines">
                            <line v-for="line in 4" :key="line" x1="0" :y1="line * 20" x2="100" :y2="line * 20" />
                        </g>
                        <path class="bs-area" :d="hourSeries.area" fill="url(#bsHourFill)" />
                        <path class="bs-line is-info" :d="hourSeries.line" vector-effect="non-scaling-stroke" />
                    </svg>
                    <div v-else class="bs-chart-empty">今天还没有请求</div>
                </div>
                <footer class="bs-card-foot">
                    <span>首个有量的小时 → 现在</span>
                    <span class="bs-card-foot-right">按完成时刻落桶</span>
                </footer>
            </article>

            <!-- Top 模型 -->
            <article class="bs-card">
                <header class="bs-card-head">
                    <h2>Top 模型</h2>
                    <span class="bs-card-meta">今日请求数</span>
                </header>
                <ul class="bs-rank-list">
                    <li v-for="row in topModels" :key="row.model">
                        <span class="bs-rank-name" :title="row.model">{{ row.model }}</span>
                        <span class="bs-rank-bar is-model"><i :style="{ width: `${row.width}%` }"></i></span>
                        <span class="bs-rank-value">{{ fmtInt(row.requests) }}</span>
                    </li>
                    <li v-if="topModels.length === 0" class="bs-empty">今天还没有请求</li>
                </ul>
            </article>
        </section>

        <!-- ══ 底区：请求流 / 签到 / 接入 / 失败构成 / 换号原因 ══ -->
        <section class="bs-bottom">
            <!-- 实时请求流 -->
            <article class="bs-card is-stream">
                <header class="bs-card-head">
                    <h2>实时请求流</h2>
                    <span class="bs-card-meta">最新在前 · 5 秒刷新</span>
                </header>
                <div class="bs-stream">
                    <div v-for="row in streamRows" :key="row.key" class="bs-stream-row" :class="`is-${row.tone}`">
                        <span class="bs-stream-time">{{ row.time }}</span>
                        <i class="bs-dot" :class="`is-${row.tone}`"></i>
                        <span class="bs-stream-chan">{{ row.provider }}</span>
                        <span class="bs-stream-model">{{ row.model }}</span>
                        <span class="bs-stream-account">{{ row.account }}</span>
                        <span class="bs-stream-status">{{ row.status }}</span>
                        <span class="bs-stream-ttft">{{ fmtMs(row.ttft) }}</span>
                    </div>
                    <div v-if="streamRows.length === 0" class="bs-empty">还没有请求流水</div>
                </div>
            </article>

            <!-- 今日签到 -->
            <article class="bs-card">
                <header class="bs-card-head">
                    <h2>今日签到</h2>
                    <span class="bs-card-meta">{{ makeupStateText }}</span>
                </header>
                <div class="bs-makeup">
                    <div class="bs-ring is-makeup">
                        <svg viewBox="0 0 80 80" aria-hidden="true">
                            <circle class="bs-ring-track" cx="40" cy="40" :r="MAKEUP_R" />
                            <circle
                                class="bs-ring-value is-ok"
                                cx="40"
                                cy="40"
                                :r="MAKEUP_R"
                                :stroke-dasharray="makeupDash"
                                transform="rotate(-90 40 40)"
                            />
                        </svg>
                        <span class="bs-ring-text">
                            <b>{{ makeupRate === null ? '—' : makeupRate }}</b>
                            <em v-if="makeupRate !== null">%</em>
                        </span>
                    </div>
                    <div class="bs-makeup-side">
                        <div class="bs-makeup-counts">
                            <span>已签 <b>{{ fmtInt(makeupCounts?.done) }}</b></span>
                            <span>待签 <b>{{ fmtInt(makeupCounts?.pending) }}</b></span>
                            <span :class="{ 'is-danger': numOf(makeupCounts?.failed) > 0 }">
                                失败 <b>{{ fmtInt(makeupCounts?.failed) }}</b>
                            </span>
                        </div>
                        <div class="bs-makeup-rounds">
                            <span v-for="round in makeupRounds" :key="round.key">
                                {{ round.label }} <b>{{ round.done }}</b>/{{ round.total }}
                            </span>
                        </div>
                        <div class="bs-makeup-next">
                            下一轮 <b>{{ nextRun.text }}</b> <em>{{ nextRun.remain }}</em>
                        </div>
                    </div>
                </div>
            </article>

            <!-- 接入读数 -->
            <article class="bs-card">
                <header class="bs-card-head">
                    <h2>接入读数</h2>
                    <span class="bs-card-meta">各读各账</span>
                </header>
                <ul class="bs-access-list">
                    <li v-for="row in accessRows" :key="row.id">
                        <i class="bs-dot" :class="`is-${row.tone}`"></i>
                        <span class="bs-access-name">{{ row.label }}</span>
                        <span class="bs-access-scale">{{ row.channels }} 渠道 · {{ row.accounts }} 号</span>
                        <span class="bs-access-value">{{ row.requests === null ? '—' : fmtInt(row.requests) }}</span>
                    </li>
                    <li v-if="accessRows.length === 0" class="bs-empty">还没读到接入清单</li>
                </ul>
                <div v-if="metricTop.length > 0" class="bs-metric-strip">
                    <span v-for="row in metricTop" :key="row.key" :title="`${row.label} / ${row.model}`">
                        {{ row.label }} <b>{{ row.rate === null ? '—' : `${row.rate}%` }}</b>
                    </span>
                </div>
            </article>

            <!-- 失败构成 -->
            <article class="bs-card">
                <header class="bs-card-head">
                    <h2>失败构成</h2>
                    <span class="bs-card-meta">
                        今日 <b>{{ fmtInt(failTotal) }}</b> 次
                        <template v-if="failRate !== null">· {{ failRate }}%</template>
                    </span>
                </header>
                <div class="bs-fail">
                    <div class="bs-ring is-fail">
                        <svg viewBox="0 0 100 100" aria-hidden="true">
                            <circle class="bs-ring-track" cx="50" cy="50" :r="DONUT_R" />
                            <circle
                                v-for="segment in failDonut.segments"
                                :key="segment.code"
                                class="bs-ring-value"
                                cx="50"
                                cy="50"
                                :r="DONUT_R"
                                :style="{ stroke: segment.color }"
                                :stroke-dasharray="segment.dash"
                                :stroke-dashoffset="segment.offset"
                                transform="rotate(-90 50 50)"
                            />
                        </svg>
                        <span class="bs-ring-text is-small">
                            <b>{{ fmtInt(failDonut.total) }}</b>
                        </span>
                    </div>
                    <ul class="bs-fail-legend">
                        <li v-for="segment in failDonut.segments" :key="segment.code">
                            <i class="bs-swatch" :style="{ background: segment.color }"></i>
                            <span :title="segment.label">{{ segment.label }}</span>
                            <b>{{ fmtInt(segment.count) }}</b>
                        </li>
                        <li v-if="failDonut.segments.length === 0" class="bs-empty">今天没有失败</li>
                    </ul>
                </div>
            </article>

            <!-- 换号原因 -->
            <article class="bs-card">
                <header class="bs-card-head">
                    <h2>换号原因</h2>
                    <span class="bs-card-meta">今日 <b>{{ fmtInt(switchCount) }}</b> 次</span>
                </header>
                <ul class="bs-rank-list is-compact">
                    <li v-for="row in switchReasons" :key="row.index">
                        <span class="bs-rank-name" :title="row.text">{{ row.text }}</span>
                        <span class="bs-rank-bar is-warn"><i :style="{ width: `${row.width}%` }"></i></span>
                        <span class="bs-rank-value">{{ fmtInt(row.count) }}</span>
                    </li>
                    <li v-if="switchReasons.length === 0" class="bs-empty">今天没有换号</li>
                </ul>
                <div v-if="switchPairs.length > 0" class="bs-pairs">
                    <div v-for="pair in switchPairs" :key="pair.key" class="bs-pair">
                        <span>{{ pair.from }}</span>
                        <em>→</em>
                        <span>{{ pair.to }}</span>
                        <b>{{ pair.count }}</b>
                    </div>
                </div>
            </article>
        </section>
    </div>
</template>

<style scoped>
/* ══ 大屏配色：深色底 + 靛蓝主色 ══════════════════════════════
   变量只声明在 .bs-page 上，:root 一行不动，其它页面完全不受影响。 */

.bs-page {
    /* 本页独立入口，不加载管理台的 styles.css：等宽字体变量在这里本地声明一份 */
    --font-mono: "JetBrains Mono", "Consolas", "SFMono-Regular", Menlo, monospace;
    --bs-bg: #070b16;
    --bs-bg-2: #0b1120;
    --bs-panel: rgba(17, 25, 45, 0.72);
    --bs-panel-solid: #111a2c;
    --bs-line: rgba(99, 116, 160, 0.20);
    --bs-line-strong: rgba(120, 140, 190, 0.34);
    --bs-text: #eef2ff;
    --bs-text-soft: #c7d0e8;
    --bs-muted: #8b97b8;
    --bs-faint: #5f6b8c;
    --bs-brand: #6366f1;
    --bs-brand-soft: rgba(99, 102, 241, 0.16);
    --bs-ok: #34d399;
    --bs-warn: #fbbf24;
    --bs-danger: #f87171;
    --bs-info: #38bdf8;

    position: relative;
    display: grid;
    grid-template-rows: auto auto minmax(0, 1.55fr) minmax(0, 1fr);
    gap: clamp(6px, 0.9vh, 12px);
    height: 100vh;
    padding: clamp(10px, 1.4vh, 20px) clamp(12px, 1.4vw, 26px);
    overflow: hidden;
    background: var(--bs-bg);
    color: var(--bs-text);
    font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;
}

/* ── 背景装饰 ───────────────────────────────────────────── */
.bs-bg {
    position: absolute;
    inset: 0;
    overflow: hidden;
    pointer-events: none;
}

.bs-bg-glow {
    position: absolute;
    width: 62vw;
    height: 62vw;
    border-radius: 50%;
    filter: blur(90px);
    opacity: 0.5;
}

.bs-bg-glow.is-a {
    top: -34vw;
    left: -14vw;
    background: radial-gradient(circle, rgba(79, 70, 229, 0.42), transparent 62%);
}

.bs-bg-glow.is-b {
    right: -18vw;
    bottom: -40vw;
    background: radial-gradient(circle, rgba(14, 165, 233, 0.30), transparent 62%);
}

.bs-bg-grid {
    position: absolute;
    inset: 0;
    background-image:
        linear-gradient(rgba(120, 140, 190, 0.055) 1px, transparent 1px),
        linear-gradient(90deg, rgba(120, 140, 190, 0.055) 1px, transparent 1px);
    background-size: 46px 46px;
    mask-image: radial-gradient(ellipse at 50% 0%, #000 12%, transparent 78%);
}

/* ── 顶带 ───────────────────────────────────────────────── */
.bs-top {
    position: relative;
    z-index: 1;
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: clamp(14px, 1.6vw, 30px);
    min-width: 0;
    padding-bottom: clamp(6px, 0.8vh, 12px);
    border-bottom: 1px solid var(--bs-line);
}

.bs-brand {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
}

.bs-brand-mark {
    display: grid;
    flex: 0 0 auto;
    place-items: center;
    width: clamp(30px, 2.6vw, 42px);
    height: clamp(30px, 2.6vw, 42px);
    border-radius: 11px;
    background: linear-gradient(135deg, #6366f1, #0ea5e9);
    color: #fff;
    font-size: clamp(12px, 1vw, 16px);
    font-weight: 700;
    letter-spacing: 0.04em;
    box-shadow: 0 0 24px -6px rgba(99, 102, 241, 0.85);
}

.bs-brand-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
    line-height: 1.25;
}

.bs-brand-text strong {
    font-size: clamp(14px, 1.15vw, 20px);
    font-weight: 650;
    letter-spacing: 0.01em;
}

.bs-brand-text small {
    color: var(--bs-faint);
    font-size: clamp(9.5px, 0.68vw, 12px);
}

.bs-clock {
    display: flex;
    align-items: baseline;
    gap: 12px;
    min-width: 0;
}

.bs-clock strong {
    font-family: var(--font-mono);
    font-size: clamp(26px, 2.5vw, 46px);
    font-weight: 600;
    line-height: 1;
    letter-spacing: 0.02em;
    color: #fff;
    font-variant-numeric: tabular-nums;
    text-shadow: 0 0 30px rgba(99, 102, 241, 0.55);
}

.bs-clock span {
    color: var(--bs-muted);
    font-size: clamp(10px, 0.75vw, 13px);
    white-space: nowrap;
}

.bs-top-facts {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: clamp(10px, 1.2vw, 22px);
    min-width: 0;
    margin-left: auto;
    overflow: hidden;
}

.bs-fact {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--bs-muted);
    font-size: clamp(10px, 0.76vw, 13px);
    white-space: nowrap;
}

.bs-fact b {
    color: var(--bs-text-soft);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.bs-fact.is-danger {
    color: var(--bs-danger);
}

.bs-fact.is-live {
    color: var(--bs-ok);
}

/* 链路脉冲：呼吸圆点，表示数据还在流动 */
.bs-pulse {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--bs-ok);
    box-shadow: 0 0 0 0 rgba(52, 211, 153, 0.7);
    animation: bs-pulse 2s ease-out infinite;
}

@keyframes bs-pulse {
    0% { box-shadow: 0 0 0 0 rgba(52, 211, 153, 0.65); }
    70% { box-shadow: 0 0 0 9px rgba(52, 211, 153, 0); }
    100% { box-shadow: 0 0 0 0 rgba(52, 211, 153, 0); }
}

/* ── 圆点与色块 ─────────────────────────────────────────── */
.bs-dot {
    flex: 0 0 auto;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--bs-faint);
}

.bs-dot.is-ok {
    background: var(--bs-ok);
    box-shadow: 0 0 8px rgba(52, 211, 153, 0.8);
}

.bs-dot.is-busy {
    background: var(--bs-info);
    box-shadow: 0 0 10px rgba(56, 189, 248, 0.9);
    animation: bs-blink 1.4s ease-in-out infinite;
}

.bs-dot.is-warn {
    background: var(--bs-warn);
    box-shadow: 0 0 8px rgba(251, 191, 36, 0.8);
}

.bs-dot.is-danger {
    background: var(--bs-danger);
    box-shadow: 0 0 8px rgba(248, 113, 113, 0.85);
}

.bs-dot.is-off {
    background: #475569;
}

@keyframes bs-blink {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
}

.bs-swatch {
    display: inline-block;
    flex: 0 0 auto;
    width: 8px;
    height: 8px;
    border-radius: 2px;
    background: var(--bs-brand);
}

.bs-swatch.is-brand {
    background: var(--bs-brand);
}

.bs-swatch.is-danger {
    background: var(--bs-danger);
}

/* ── KPI 带 ─────────────────────────────────────────────── */
.bs-kpi {
    position: relative;
    z-index: 1;
    display: grid;
    flex: 0 0 auto;
    grid-template-columns: 1.35fr repeat(7, minmax(0, 1fr));
    gap: clamp(6px, 0.7vw, 12px);
    min-width: 0;
}

.bs-kpi-cell {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    padding: clamp(7px, 1vh, 13px) clamp(9px, 0.85vw, 16px);
    border: 1px solid var(--bs-line);
    border-radius: 12px;
    background: var(--bs-panel);
    backdrop-filter: blur(6px);
}

.bs-kpi-cell.is-lead {
    background: linear-gradient(140deg, rgba(99, 102, 241, 0.24), rgba(17, 25, 45, 0.72) 62%);
    border-color: rgba(129, 140, 248, 0.38);
}

.bs-kpi-cell.is-warn {
    border-color: rgba(251, 191, 36, 0.42);
}

.bs-kpi-cell.is-live {
    border-color: rgba(56, 189, 248, 0.42);
}

.bs-kpi-label {
    overflow: hidden;
    color: var(--bs-muted);
    font-size: clamp(9.5px, 0.68vw, 12px);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-kpi-value {
    overflow: hidden;
    font-family: var(--font-mono);
    font-size: clamp(18px, 1.75vw, 32px);
    font-weight: 650;
    line-height: 1.15;
    letter-spacing: -0.01em;
    color: #fff;
    font-variant-numeric: tabular-nums;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-kpi-value em {
    margin-left: 1px;
    color: var(--bs-muted);
    font-size: 0.5em;
    font-style: normal;
    font-weight: 500;
}

.bs-kpi-cell.is-warn .bs-kpi-value {
    color: var(--bs-warn);
}

.bs-kpi-note {
    overflow: hidden;
    color: var(--bs-faint);
    font-size: clamp(8.5px, 0.6vw, 11px);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* ── 卡片 ───────────────────────────────────────────────── */
.bs-card {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: clamp(4px, 0.6vh, 9px);
    min-width: 0;
    min-height: 0;
    padding: clamp(7px, 0.9vh, 12px) clamp(9px, 0.8vw, 15px);
    overflow: hidden;
    border: 1px solid var(--bs-line);
    border-radius: 13px;
    background: var(--bs-panel);
    backdrop-filter: blur(6px);
}

/* 卡片顶部一道主色细光：区分卡片与背景 */
.bs-card::before {
    position: absolute;
    top: 0;
    left: 14%;
    width: 72%;
    height: 1px;
    background: linear-gradient(90deg, transparent, rgba(129, 140, 248, 0.55), transparent);
    content: "";
}

.bs-card-head {
    display: flex;
    flex: 0 0 auto;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    min-width: 0;
}

.bs-card-head h2 {
    margin: 0;
    color: var(--bs-text-soft);
    font-size: clamp(10.5px, 0.8vw, 14px);
    font-weight: 600;
    letter-spacing: 0.03em;
    white-space: nowrap;
}

.bs-card-meta {
    overflow: hidden;
    color: var(--bs-faint);
    font-size: clamp(9px, 0.63vw, 11.5px);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-card-meta b {
    color: var(--bs-text-soft);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.bs-card-foot {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 14px;
    min-width: 0;
    color: var(--bs-faint);
    font-size: clamp(8.5px, 0.6vw, 11px);
}

.bs-card-foot span {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
}

.bs-card-foot-right {
    margin-left: auto;
}

.bs-empty {
    padding: 6px 2px;
    color: var(--bs-faint);
    font-size: clamp(9px, 0.65vw, 12px);
    list-style: none;
}

/* ── 主区 ───────────────────────────────────────────────── */
.bs-main {
    position: relative;
    z-index: 1;
    display: grid;
    grid-template-columns: 1.55fr 1fr 1fr;
    grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
    gap: clamp(6px, 0.7vw, 12px);
    min-height: 0;
}

.bs-main > .is-flow {
    grid-row: span 2;
}

/* ── 图表 ───────────────────────────────────────────────── */
.bs-chart {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
}

.bs-chart svg {
    display: block;
    width: 100%;
    height: 100%;
    overflow: visible;
}

.bs-grid-lines line {
    stroke: rgba(120, 140, 190, 0.14);
    stroke-width: 1;
    vector-effect: non-scaling-stroke;
}

.bs-area {
    opacity: 0.9;
}

.bs-line {
    fill: none;
    stroke: var(--bs-brand);
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
}

.bs-line.is-fail {
    stroke: var(--bs-danger);
    stroke-width: 1;
    opacity: 0.85;
}

.bs-line.is-info {
    stroke: var(--bs-info);
}

.bs-chart-empty {
    display: grid;
    place-items: center;
    height: 100%;
    color: var(--bs-faint);
    font-size: clamp(9px, 0.66vw, 12px);
}

/* ── 渠道实时 ───────────────────────────────────────────── */
.bs-chan-list {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: clamp(2px, 0.35vh, 6px);
    min-height: 0;
    margin: 0;
    padding: 0;
    overflow: hidden;
    list-style: none;
}

.bs-chan-list li {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 7px;
    min-width: 0;
    padding: 2px 0;
    border-bottom: 1px solid rgba(120, 140, 190, 0.07);
    font-size: clamp(9.5px, 0.7vw, 12.5px);
}

.bs-chan-name {
    flex: 0 0 auto;
    max-width: 34%;
    overflow: hidden;
    color: var(--bs-text-soft);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-chan-account {
    flex: 1 1 auto;
    overflow: hidden;
    color: var(--bs-faint);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-chan-count {
    flex: 0 0 auto;
    min-width: 1.6em;
    color: var(--bs-text);
    font-family: var(--font-mono);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    text-align: right;
}

.bs-chan-list li.is-busy .bs-chan-count {
    color: var(--bs-info);
}

.bs-chan-list li.is-warn .bs-chan-count {
    color: var(--bs-warn);
}

.bs-chan-list li.is-danger .bs-chan-count {
    color: var(--bs-danger);
}

.bs-tag {
    flex: 0 0 auto;
    padding: 0 5px;
    border-radius: 4px;
    background: rgba(120, 140, 190, 0.16);
    color: var(--bs-muted);
    font-size: clamp(8px, 0.56vw, 10.5px);
    white-space: nowrap;
}

.bs-tag.is-warn {
    background: rgba(251, 191, 36, 0.16);
    color: var(--bs-warn);
}

.bs-tag.is-danger {
    background: rgba(248, 113, 113, 0.16);
    color: var(--bs-danger);
}

/* ── 排行条 ─────────────────────────────────────────────── */
.bs-rank-list {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: clamp(3px, 0.5vh, 8px);
    min-height: 0;
    margin: 0;
    padding: 0;
    overflow: hidden;
    list-style: none;
}

.bs-rank-list li {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 8px;
    min-width: 0;
    font-size: clamp(9.5px, 0.7vw, 12.5px);
}

.bs-rank-name {
    flex: 0 0 auto;
    width: 38%;
    overflow: hidden;
    color: var(--bs-text-soft);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-rank-bar {
    position: relative;
    flex: 1 1 auto;
    height: clamp(4px, 0.62vh, 8px);
    overflow: hidden;
    border-radius: 99px;
    background: rgba(120, 140, 190, 0.14);
}

.bs-rank-bar i {
    display: block;
    height: 100%;
    border-radius: 99px;
    background: linear-gradient(90deg, rgba(99, 102, 241, 0.55), #818cf8);
    box-shadow: 0 0 12px -2px rgba(129, 140, 248, 0.9);
    transition: width 0.5s ease;
}

.bs-rank-bar.is-model i {
    background: linear-gradient(90deg, rgba(14, 165, 233, 0.5), #38bdf8);
    box-shadow: 0 0 12px -2px rgba(56, 189, 248, 0.85);
}

.bs-rank-bar.is-warn i {
    background: linear-gradient(90deg, rgba(251, 191, 36, 0.5), #fbbf24);
    box-shadow: 0 0 12px -2px rgba(251, 191, 36, 0.8);
}

.bs-rank-value {
    flex: 0 0 auto;
    min-width: 3.2em;
    color: var(--bs-text);
    font-family: var(--font-mono);
    font-size: clamp(9.5px, 0.7vw, 12.5px);
    font-variant-numeric: tabular-nums;
    text-align: right;
}

.bs-rank-fail {
    flex: 0 0 auto;
    min-width: 2em;
    color: var(--bs-danger);
    font-family: var(--font-mono);
    font-size: clamp(8.5px, 0.62vw, 11px);
    font-variant-numeric: tabular-nums;
    text-align: right;
}

.bs-rank-list.is-compact li {
    gap: 6px;
}

/* 换号原因的文字长（「本侧冷却中（429 / 鉴权失败 / 超时）」）：名字多让一点宽度，条形压短 */
.bs-rank-list.is-compact .bs-rank-name {
    width: 72%;
    font-size: clamp(8.5px, 0.6vw, 11px);
}

/* ── 底区 ───────────────────────────────────────────────── */
.bs-bottom {
    position: relative;
    z-index: 1;
    display: grid;
    grid-template-columns: 2.1fr 1.15fr 1.05fr 1.05fr 1.05fr;
    gap: clamp(6px, 0.7vw, 12px);
    min-height: 0;
}

/* ── 实时请求流 ─────────────────────────────────────────── */
.bs-stream {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: 1px;
    min-height: 0;
    overflow: hidden;
}

.bs-stream-row {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 7px;
    min-width: 0;
    padding: 1px 0;
    color: var(--bs-text-soft);
    font-size: clamp(9px, 0.66vw, 12px);
    white-space: nowrap;
}

.bs-stream-time {
    flex: 0 0 auto;
    color: var(--bs-faint);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
}

.bs-stream-chan {
    flex: 0 0 auto;
    max-width: 18%;
    overflow: hidden;
    color: var(--bs-text-soft);
    text-overflow: ellipsis;
}

.bs-stream-model {
    flex: 1 1 auto;
    overflow: hidden;
    color: var(--bs-muted);
    text-overflow: ellipsis;
}

.bs-stream-account {
    flex: 0 0 auto;
    max-width: 16%;
    overflow: hidden;
    color: var(--bs-faint);
    text-overflow: ellipsis;
}

.bs-stream-status {
    flex: 0 0 auto;
    min-width: 3.4em;
    text-align: right;
}

.bs-stream-row.is-ok .bs-stream-status {
    color: var(--bs-ok);
}

.bs-stream-row.is-warn .bs-stream-status {
    color: var(--bs-warn);
}

.bs-stream-row.is-danger .bs-stream-status {
    color: var(--bs-danger);
}

.bs-stream-ttft {
    flex: 0 0 auto;
    min-width: 3.4em;
    color: var(--bs-muted);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    text-align: right;
}

/* ── 签到 ───────────────────────────────────────────────── */
.bs-makeup {
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    gap: clamp(8px, 0.9vw, 16px);
    min-height: 0;
}

.bs-ring {
    position: relative;
    flex: 0 0 auto;
    width: clamp(64px, 6vw, 104px);
    height: clamp(64px, 6vw, 104px);
}

.bs-ring svg {
    display: block;
    width: 100%;
    height: 100%;
}

.bs-ring-track {
    fill: none;
    stroke: rgba(120, 140, 190, 0.18);
    stroke-width: 6;
}

.bs-ring-value {
    fill: none;
    stroke: var(--bs-brand);
    stroke-width: 6;
    stroke-linecap: round;
    transition: stroke-dasharray 0.5s ease;
}

.bs-ring-value.is-ok {
    stroke: var(--bs-ok);
    filter: drop-shadow(0 0 6px rgba(52, 211, 153, 0.7));
}

.bs-ring.is-fail .bs-ring-track {
    stroke-width: 9;
}

.bs-ring.is-fail .bs-ring-value {
    stroke-width: 9;
}

.bs-ring-text {
    position: absolute;
    inset: 0;
    display: grid;
    place-content: center;
    justify-items: center;
    line-height: 1.05;
}

.bs-ring-text b {
    color: #fff;
    font-family: var(--font-mono);
    font-size: clamp(15px, 1.5vw, 28px);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
}

.bs-ring-text em {
    color: var(--bs-muted);
    font-size: clamp(8px, 0.6vw, 11px);
    font-style: normal;
}

.bs-ring-text.is-small b {
    font-size: clamp(12px, 1.1vw, 20px);
}

.bs-makeup-side {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: clamp(3px, 0.5vh, 8px);
    min-width: 0;
}

.bs-makeup-counts {
    display: flex;
    flex-wrap: wrap;
    gap: clamp(6px, 0.7vw, 14px);
    color: var(--bs-muted);
    font-size: clamp(9px, 0.66vw, 12px);
}

.bs-makeup-counts b {
    color: var(--bs-text);
    font-family: var(--font-mono);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.bs-makeup-counts .is-danger b {
    color: var(--bs-danger);
}

.bs-makeup-rounds {
    display: flex;
    flex-wrap: wrap;
    gap: clamp(6px, 0.7vw, 14px);
    color: var(--bs-faint);
    font-size: clamp(8.5px, 0.6vw, 11px);
}

.bs-makeup-rounds b {
    color: var(--bs-text-soft);
    font-family: var(--font-mono);
    font-weight: 600;
}

.bs-makeup-next {
    color: var(--bs-muted);
    font-size: clamp(9px, 0.66vw, 12px);
}

.bs-makeup-next b {
    color: var(--bs-text);
    font-family: var(--font-mono);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.bs-makeup-next em {
    margin-left: 4px;
    color: var(--bs-faint);
    font-style: normal;
}

/* ── 接入读数 ───────────────────────────────────────────── */
.bs-access-list {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: clamp(2px, 0.4vh, 7px);
    min-height: 0;
    margin: 0;
    padding: 0;
    overflow: hidden;
    list-style: none;
}

.bs-access-list li {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 7px;
    min-width: 0;
    font-size: clamp(9.5px, 0.7vw, 12.5px);
}

.bs-access-name {
    flex: 0 0 auto;
    max-width: 42%;
    overflow: hidden;
    color: var(--bs-text-soft);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-access-scale {
    flex: 1 1 auto;
    overflow: hidden;
    color: var(--bs-faint);
    font-size: clamp(8.5px, 0.6vw, 11px);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-access-value {
    flex: 0 0 auto;
    min-width: 3em;
    color: var(--bs-text);
    font-family: var(--font-mono);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    text-align: right;
}

.bs-metric-strip {
    display: flex;
    flex: 0 0 auto;
    flex-wrap: wrap;
    gap: clamp(5px, 0.6vw, 12px);
    padding-top: clamp(3px, 0.4vh, 6px);
    border-top: 1px solid rgba(120, 140, 190, 0.1);
    color: var(--bs-faint);
    font-size: clamp(8.5px, 0.6vw, 11px);
}

.bs-metric-strip b {
    color: var(--bs-ok);
    font-family: var(--font-mono);
    font-weight: 600;
}

/* ── 失败构成 ───────────────────────────────────────────── */
.bs-fail {
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    gap: clamp(8px, 0.9vw, 16px);
    min-height: 0;
}

.bs-fail-legend {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: clamp(2px, 0.4vh, 6px);
    min-width: 0;
    margin: 0;
    padding: 0;
    overflow: hidden;
    list-style: none;
}

.bs-fail-legend li {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    color: var(--bs-muted);
    font-size: clamp(9px, 0.64vw, 11.5px);
}

.bs-fail-legend span {
    flex: 1 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-fail-legend b {
    flex: 0 0 auto;
    color: var(--bs-text-soft);
    font-family: var(--font-mono);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

/* ── 换号账号对 ─────────────────────────────────────────── */
.bs-pairs {
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    gap: 1px;
    padding-top: clamp(3px, 0.4vh, 6px);
    border-top: 1px solid rgba(120, 140, 190, 0.1);
}

.bs-pair {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    color: var(--bs-faint);
    font-size: clamp(8.5px, 0.58vw, 10.5px);
    white-space: nowrap;
}

.bs-pair span {
    overflow: hidden;
    text-overflow: ellipsis;
}

.bs-pair em {
    flex: 0 0 auto;
    color: var(--bs-brand);
    font-style: normal;
}

.bs-pair b {
    flex: 0 0 auto;
    margin-left: auto;
    color: var(--bs-text-soft);
    font-family: var(--font-mono);
}

/* ── 窄屏兜底：1440 以下藏掉品牌副标题，给读数腾位置 ───────── */
@media (max-width: 1440px) {
    .bs-brand-text small {
        display: none;
    }
}

/* ── 减少动态效果：停掉所有动画 ─────────────────────────── */
@media (prefers-reduced-motion: reduce) {
    .bs-pulse,
    .bs-dot.is-busy {
        animation: none;
    }

    .bs-rank-bar i,
    .bs-ring-value {
        transition: none;
    }
}
</style>
