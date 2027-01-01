<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import {
    fetchAvailability,
    fetchMakeupStatus,
    fetchMetrics,
    fetchMonitor,
    fetchRequests,
    fetchRouterOverview,
    fetchStatus,
    fetchSwitches
} from '../api.js';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { fmtClock, fmtInt, fmtTokensZh } from '../format.js';
import { accountText, accessOfProvider, bareProvider, fmtMs, isOkRow, shortProviderOf, shortSession } from '../components/ro/roFormat.js';
import { ensureChannelMeta, providerLabel, familyLabelOf, isCandidateProvider, isBackupProvider } from '../composables/useChannelMeta.js';
import { shortLabelOf } from '../../../shared/channelMeta.js';
import { describeReason } from '../../../shared/switchReasons.js';
import { resolveModelGroup } from '../../../shared/modelMeta.js';
import { useCountUp } from '../components/ro/useRoMotion.js';

/**
 * 监控大屏（`#route/screen`）—— 独立窗口挂墙看的一屏。
 *
 * 定位：不进任何菜单（VIEWS 里有它、NAV_* 里没有），只能靠深链或运行监控页头「大屏」按钮打开。
 *
 * 版面（一屏十四块，全部按可视高度分配，页面本身不出滚动条）：
 * 1. 顶带：大时钟 / 日期 / 运行时长 / 接入健康 / 告警 / 链路脉冲；
 * 2. KPI 带：今日请求 / 成功率 / Token / 处理中 / 排队 / 换号 / 首字 P50 / 首字 P95 / 耗时 P95；
 * 3. 主区四列：左列上排两张并排小图（近 60 分钟 / 今日 24 小时，各约 150px 高）、
 *    下排渠道成功率占满剩余高度；第二列渠道实时跨两行通栏；第三列三张等高小卡
 *    （Top 渠道 / Top 模型 / 失败构成），最右一列（最宽）实时链路跨两行 —— 链路是主视觉；
 * 4. 底区五列：实时请求流（最宽）、签到 + 接入（上下叠成一列，各占半高）、响应时间、实测健康、
 *    可用渠道（双列小表：可用 / 候选 / 不可用 + 原因 / 模型 / 可选号数）。
 *
 * 行数自适应：七张列表卡（渠道实时 / 渠道成功率 / 实时链路 / 请求流 / 响应时间 / 实测健康 / 可用渠道）
 * 的可见行数按实测卡高算（ResizeObserver 量容器 ÷ 行高常量），量不到回兜底值；
 * 多出的条数折成卡脚「另有 N 条」，任何窗口高度都不裁行。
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
/** 可用渠道读数（此刻能立刻接单的渠道数 / 有账号的渠道数，口径 = 纯文本小请求） */
const availability = ref(null);
const requests = ref([]);
const switches = ref([]);
const makeup = ref(null);
const metrics = ref(null);
const updatedAt = ref(0);
const error = ref('');
// 列表容器引用：量实高算可见行数用（见 watchBoxHeight）
const rateBodyEl = ref(null);
const chanListEl = ref(null);
const chainListEl = ref(null);
const streamEl = ref(null);
const latencyEl = ref(null);
const healthEl = ref(null);
const availBodyEl = ref(null);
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
        const [statusData, requestData, switchData, availabilityData] = await Promise.all([
            fetchStatus(),
            fetchRequests(120),
            fetchSwitches(60),
            // 可用渠道读数：后端探测与选路同一套门卫，单次约 0.05 ms
            fetchAvailability().catch(() => null)
        ]);
        status.value = statusData;
        requests.value = Array.isArray(requestData?.requests) ? requestData.requests : [];
        switches.value = Array.isArray(switchData?.switches) ? switchData.switches : [];
        if (availabilityData) {
            availability.value = availabilityData;
        }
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

// ── 按实测高度算行数 ────────────────────────────────────────
// 六张列表卡的可见行数 = 容器实高 ÷ 行高常量。容器高度只由网格行决定、与行数无关
// （列表 flex:1 吃满卡内剩余或绝对定位铺满），量它不会因行数增减而回流成死循环。

/** 各列表容器的实测内容高度（px），key 见 watchBoxHeight 的调用处 */
const boxHeights = reactive({});
/** 六个容器共用一个观察器 */
let heightObserver = null;
const observedBoxEls = new Map();

/** 开始跟踪某个容器的高度（挂载后调用一次；后续变化由 ResizeObserver 推送） */
function watchBoxHeight(key, el) {
    if (!(el instanceof Element)) {
        return;
    }
    // 老内核没有 ResizeObserver：至少量一次首帧高度，不崩
    if (typeof ResizeObserver !== 'function') {
        boxHeights[key] = el.clientHeight;
        return;
    }
    observedBoxEls.set(el, key);
    if (heightObserver === null) {
        heightObserver = new ResizeObserver((entries) => {
            for (const entry of entries) {
                const observedKey = observedBoxEls.get(entry.target);
                if (observedKey) {
                    boxHeights[observedKey] = entry.contentRect.height;
                }
            }
        });
    }
    heightObserver.observe(el);
    boxHeights[key] = el.clientHeight;
}

/**
 * 放得下几行：实高 ÷ 行高，向下取整。
 * 量不到（首帧前 / 容器不存在）回 fallback；最少 min 行；卡内一律裁切不滚，
 * 行数宁可少一行也不留半行被切。
 */
function rowsFor(key, rowHeight, options) {
    const { fallback, min, max = 24 } = options;
    const height = boxHeights[key];
    if (!Number.isFinite(height) || height <= 0) {
        return fallback;
    }
    return Math.max(min, Math.min(max, Math.floor(height / rowHeight)));
}

onMounted(() => {
    // 独立入口没有外壳帮忙预热渠道标签：本页自己拉一次（渠道名 / 简称 / 接入名都靠它）
    ensureChannelMeta();
    // 渠道图标表（约 1.2MB，进程内只拉一次）：不预热的话 ProviderLogo 全落首字母色块
    ensureIcons().catch(() => {
        // 图标拉不到不影响读数：组件会退回首字母色块，不弹错、不占顶部红条
    });
    pullAll();
    // 列表卡行数自适应：DOM 挂好后开始量各列表容器的实高（变化由观察器推送）
    watchBoxHeight('rateBody', rateBodyEl.value);
    watchBoxHeight('chanList', chanListEl.value);
    watchBoxHeight('chainList', chainListEl.value);
    watchBoxHeight('stream', streamEl.value);
    watchBoxHeight('latency', latencyEl.value);
    watchBoxHeight('health', healthEl.value);
    watchBoxHeight('availBody', availBodyEl.value);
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
    if (heightObserver !== null) {
        heightObserver.disconnect();
        heightObserver = null;
    }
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

/**
 * 接入清单（接入健康与规模）。
 *
 * 只列**启用中**的接入：停用的接入不再参与接单，摆在「接入读数」里只会让人以为它在跑。
 * 要看停用的并重新启用，去管理台「接入登记」页（那边读同一份全量清单）。
 * 今日调用优先取接入自己的账本（overview.accesses[].today）；没有账本的接入
 * （如 WorkBuddy Hub 直连，Hub 的 /v1/usage 只认面板会话）回落 Router 自己的流水分账
 * （monitor.byAccess，按 accessId 聚合，口径是经 Router 的请求）。
 */
const accessRows = computed(() => {
    const rows = Array.isArray(overview.value?.accesses) ? overview.value.accesses : [];
    const flowByAccess = new Map();
    for (const item of monitor.value?.byAccess ?? []) {
        const id = String(item?.accessId ?? '');
        if (id !== '') {
            flowByAccess.set(id, item);
        }
    }
    return rows
        .filter(row => row.enabled === true)
        .map(row => {
            const ledgerToday = row.today ?? null;
            const flowToday = flowByAccess.get(String(row.id ?? '')) ?? null;
            let today = null;
            if (ledgerToday) {
                today = ledgerToday;
            } else if (flowToday) {
                today = {
                    requests: flowToday.requests,
                    ok: flowToday.ok,
                    fail: flowToday.fail,
                    totalTokens: flowToday.tokens
                };
            }
            // 停用的已在上面滤掉，这里只剩「探活正常 / 异常」两档
            let tone = 'danger';
            if (row.health?.ok === true) {
                tone = 'ok';
            }
            return {
                id: row.id,
                label: row.label ?? row.id,
                tone,
                requests: today ? numOf(today.requests) : null,
                tokens: today ? numOf(today.totalTokens) : null,
                fail: today ? numOf(today.fail) : null,
                inflight: numOf(row.runtime?.inflight),
                cooling: numOf(row.runtime?.cooling),
                locked: numOf(row.runtime?.locked),
                channels: numOf(row.scale?.channels),
                accounts: numOf(row.scale?.accounts),
                error: row.error ?? row.health?.detail ?? ''
            };
        });
});

/**
 * 启用中的接入 id 集合：响应时间卡只列这些接入下的渠道。
 * 停用接入当天可能还留有流水（停用前跑的），混进来会冒出同名的第二行渠道，
 * 与「接入读数只列启用」的口径也对不上；清单还没读到时返回空集合（先不过滤）。
 */
const enabledAccessIds = computed(() => {
    const rows = Array.isArray(overview.value?.accesses) ? overview.value.accesses : [];
    return new Set(rows.filter(row => row.enabled === true).map(row => String(row.id)));
});

/** 接入健康数：启用且探活正常（accessRows 已只含启用中的接入） */
const healthyAccessText = computed(() => {
    const rows = accessRows.value;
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
    // accessRows 已滤掉停用接入；探活不正常的都算一条
    for (const row of accessRows.value) {
        if (row.tone !== 'ok') {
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

/**
 * 可用渠道读数：此刻有几条渠道能立刻接单（口径 = 纯文本小请求）。
 *
 * 数来自后端探测（`/api/router/availability`），与真实选路共用同一套门卫，
 * 所以「掉到 0」就真的意味着下一单要排队 —— 这是报警级读数，不是估算。
 * 读不到时 available 为 null，页面写「—」，绝不拿 0 冒充。
 */
const availableChannels = computed(() => {
    const rows = availability.value;
    if (!rows || rows.ok !== true) {
        return null;
    }
    return numOf(rows.available);
});

/** 有账号的渠道总数（分母）：读不到也为 null，与分子同进退 */
const totalChannels = computed(() => {
    const rows = availability.value;
    if (!rows || rows.ok !== true) {
        return null;
    }
    return numOf(rows.total);
});

/**
 * 可用渠道格的颜色档：
 * - danger：0 条（下一单必排队）
 * - warn：可用不足三成
 * - ok：其余
 */
const availabilityTone = computed(() => {
    const available = availableChannels.value;
    const total = totalChannels.value;
    if (available === null || total === null) {
        return 'muted';
    }
    if (available <= 0) {
        return 'danger';
    }
    if (total > 0 && available / total < 0.3) {
        return 'warn';
    }
    return 'ok';
});

/**
 * 候选梯队（第二梯队）读数：没配候选名单时为 null，页面不显示这一段。
 * 返回 { available, total }：候选有自己的分母（该梯队有账号的族数），不与正常梯队相加。
 */
const candidateCounts = computed(() => {
    const rows = availability.value?.candidates;
    if (!rows || rows.configured !== true) {
        return null;
    }
    return { available: numOf(rows.available), total: numOf(rows.total) };
});

/**
 * 备选梯队（第三梯队）读数：没配备选名单时为 null，页面不显示这一段。
 * 返回 { available, total }：备选同样有自己的分母，不与前面两档相加。
 */
const backupCounts = computed(() => {
    const rows = availability.value?.backups;
    if (!rows || rows.configured !== true) {
        return null;
    }
    return { available: numOf(rows.available), total: numOf(rows.total) };
});

/** 悬停说明：把淘汰原因摊开，一眼看出「为什么只剩 N 条」 */
const availabilityTip = computed(() => {
    const rows = availability.value;
    if (!rows || rows.ok !== true) {
        return '还没读到可用渠道读数';
    }
    const parts = [`口径：${rows.basis ?? '纯文本小请求'}（带图 / 带工具 / 大上下文会再少几条）`];
    parts.push('分母只数正常梯队（第一梯队）有账号的渠道；候选 / 备选各自单独计，三档不相加');
    const reasonText = reasonTextOf(rows.rejected, rows.dropped);
    if (reasonText) {
        parts.push(`不可用原因：${reasonText}`);
    }
    return parts.join('；');
});

/**
 * 淘汰原因汇总 → 人话（复用 shared/switchReasons 的字典，不另造一套文案）。
 *
 * 渠道级原因与成员级原因分开列：前者是「整条渠道不行」（退避 / 满载），
 * 后者是「渠道还在但这个条目不行」（没号过门卫 / 条目被排除）。
 * 各取条数最多的两条，多了塞不下也没意义。
 *
 * @param {Array<{reason: string, count: number}>} rejected 渠道级
 * @param {Array<{reason: string, count: number}>} dropped 成员级
 * @returns {string} 人话说明（没有原因时回空串）
 */
function reasonTextOf(rejected, dropped) {
    const parts = [];
    const channelRows = Array.isArray(rejected) ? rejected.slice(0, 2) : [];
    const memberRows = Array.isArray(dropped) ? dropped.slice(0, 2) : [];
    if (channelRows.length > 0) {
        parts.push(`整条渠道：${channelRows.map(item => `${describeReason(item.reason)} ×${item.count}`).join('、')}`);
    }
    if (memberRows.length > 0) {
        parts.push(`条目级：${memberRows.map(item => `${describeReason(item.reason)} ×${item.count}`).join('、')}`);
    }
    return parts.join('；');
}

// ── 可用渠道（逐条表） ─────────────────────────────────────

/**
 * 可用渠道逐条表（一族一行）：后端按渠道族去重后摊开，与 KPI 的 X / Y 同口径。
 *
 * 四档状态：
 * - `available`：正常梯队此刻能接，按调度顺序排（第一条就是现在真会打的那条）；
 * - `candidate`：候选梯队（第二梯队）能接 —— 单独一档，不与可用数相加；
 * - `backup`：备选梯队（第三梯队）能接 —— 单独一档，不与可用 / 候选数相加；
 * - `blocked`：接不了，带原因码（渠道级优先：退避 / 并发满 / 换号锁；成员级其次）。
 *
 * 族成员在一行里合着（同一家上游的插件条目共享运行态，拆成两行会与 9/21 对不上），
 * 完整成员键放悬停里。
 */
const availabilityRows = computed(() => {
    const payload = availability.value;
    if (!payload || payload.ok !== true) {
        return [];
    }
    const list = Array.isArray(payload.rows) ? payload.rows : [];
    return list.map(row => {
        const family = String(row.family ?? '');
        const members = Array.isArray(row.members) && row.members.length > 0 ? row.members : [family];
        const state = row.state === 'available' || row.state === 'candidate' || row.state === 'backup'
            ? row.state
            : 'blocked';
        const reason = row.reason ? describeReason(row.reason) : '';
        const detail = String(row.detail ?? '');
        // 圆点色档：可用 = 绿、候选 = 琥珀（第二梯队，不是错）、备选 = 蓝（第三梯队）、不可用 = 灰（常态，不是故障）
        let tone = 'off';
        if (state === 'available') {
            tone = 'ok';
        } else if (state === 'candidate') {
            tone = 'warn';
        } else if (state === 'backup') {
            tone = 'info';
        }
        return {
            key: family,
            family,
            members,
            state,
            tone,
            candidate: row.candidate === true || state === 'candidate',
            backup: row.backup === true || state === 'backup',
            label: familyLabelOf(family),
            model: row.model ?? '',
            accounts: numOf(row.accounts),
            reason,
            detail,
            tip: [
                family,
                members.length > 1 ? `成员：${members.join(' / ')}` : '',
                reason ? `原因：${reason}` : '',
                detail && detail !== reason ? detail : ''
            ].filter(Boolean).join(' · ')
        };
    });
});

/**
 * 每列行数与行高（px）：双列表，先填满左列、再走右列（grid-auto-flow: column）。
 * 行数按实测卡高算（行高 22px，JS 与 CSS 共用同一常量）；量不到时兜底每列 8 行、最少 5 行。
 */
const AVAIL_ROW_H = 22;
const availRowsPerCol = computed(() => rowsFor('availBody', AVAIL_ROW_H, { fallback: 8, min: 5, max: 14 }));

/** 卡里显示的行：两列合计（先填满左列、再走右列） */
const availVisible = computed(() => availabilityRows.value.slice(0, availRowsPerCol.value * 2));

/** 没露出的行数（卡脚提示，不假装这就是全部） */
const availHidden = computed(() => Math.max(0, availabilityRows.value.length - availVisible.value.length));

const switchCount = computed(() => numOf(monitor.value?.switches?.count));

const ttftP50 = computed(() => monitor.value?.latency?.ttftP50 ?? null);
const ttftP95 = computed(() => monitor.value?.latency?.ttftP95 ?? null);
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
 * 不用全称 —— 「WorkBuddy 账号池（WorkBuddy2API Hub 直连）」这种一列放不下，截断后反而不认识。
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
 * 全量清单在这里算好；卡里露几行按实测卡高算（channelCapacity），多出的折成卡脚提示。
 */
const channelRowsAll = computed(() => {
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
        const cooldowns = Array.isArray(channel.cooldowns) ? channel.cooldowns : [];
        // 悬停说明：渠道键 + 当前账号 + 当前出口 + 冷却明细（谁、什么原因、到几点、哪个出口）
        const cooldownTip = cooldowns
            .map(row => {
                const until = numOf(row.until);
                const untilText = until > 0 ? fmtClock(until) : '—';
                const egressText = row.egressLabel || row.egress || '';
                const extra = egressText ? ` · 出口 ${egressText}` : '';
                return `${row.accountName ?? row.accountId ?? '账号'} · ${row.reason ?? '冷却中'}${extra} · 至 ${untilText}`;
            })
            .join('；');
        const tipParts = [String(channel.provider ?? '')];
        if (channel.activeAccountName) {
            tipParts.push(`当前 ${accountText({ accountName: channel.activeAccountName })}`);
        }
        if (channel.egress || channel.egressLabel) {
            tipParts.push(`出口 ${channel.egressLabel || channel.egress}`);
        }
        if (cooldownTip) {
            tipParts.push(`冷却 ${cooldowns.length} 个：${cooldownTip}`);
        }
        return {
            provider: channel.provider,
            label: labelOf(channel.provider),
            inflight: activeInflight,
            tone,
            locked: channel.switchLocked === true,
            cooling: channel.channelCooling === true,
            account: accountText({ accountName: channel.activeAccountName }),
            egress: channel.egressLabel || channel.egress || '',
            cooldownCount: cooldowns.length,
            tip: tipParts.join(' · '),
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
    return list;
});

/** 每行约占 26px（行高 + 分隔线与间距）；量不到卡高时兜底 9 行、最少 5 行 */
const CHAN_ROW_H = 26;
const channelCapacity = computed(() => rowsFor('chanList', CHAN_ROW_H, { fallback: 9, min: 5 }));

/** 卡里露出的渠道行 */
const channelRows = computed(() => channelRowsAll.value.slice(0, channelCapacity.value));

/** 没露出的渠道数（卡脚提示） */
const channelHidden = computed(() => Math.max(0, channelRowsAll.value.length - channelRows.value.length));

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

/**
 * Top 模型：按今日请求数，取前 6。
 *
 * 口径是「家族行」：后端 byModelFamily 已按知识库 / 架构师的模型归类把同一家族的变体并成一行
 * （如 deepseek-v4.1-flash 各后缀 → DeepSeek-V4.1-Flash），展示名用官方版本号；
 * 后端还没上这个字段时回落 byModel 的原始模型名，卡面照样出数。
 */
const topModels = computed(() => {
    const familyRows = Array.isArray(monitor.value?.byModelFamily) ? monitor.value.byModelFamily : null;
    const rows = familyRows ?? (Array.isArray(monitor.value?.byModel) ? monitor.value.byModel : []);
    const sorted = [...rows].sort((left, right) => numOf(right.requests) - numOf(left.requests)).slice(0, 6);
    const peak = sorted.reduce((max, row) => Math.max(max, numOf(row.requests)), 0);
    return sorted.map((row, index) => {
        const requests = numOf(row.requests);
        let width = 0;
        if (peak > 0) {
            width = Math.max(4, Math.round((requests / peak) * 100));
        }
        const members = Array.isArray(row.members) ? row.members.filter(Boolean) : [];
        // 悬浮说明：这行家族合并了哪些上游原始模型名（认不出的单行就显示原名）
        let title = String(row.model ?? '');
        if (members.length > 0) {
            title = `${title} · ${members.join(' / ')}`;
        }
        return {
            index,
            model: String(row.model ?? ''),
            requests,
            tokens: numOf(row.tokens),
            title,
            width
        };
    });
});

// ── 渠道成功率 ──────────────────────────────────────────────

/**
 * 今日每个有量渠道的访问成功率。
 *
 * 数据优先取 monitor.channelRates（后端给当天全部有量渠道，不截断）；
 * 后端还没上这个字段时回落 byChannel（只到请求数前 10），卡面照样出数。
 *
 * 口径红线：ok / requests 由后端算好（按 requestId 去重、结果取最后一次尝试），
 * 与 KPI 带的「成功率」同一把尺；前端不拿「失败次数 / 尝试次数」自己除，
 * 那样会把重试算成多次请求，口径会漂。
 *
 * 排序：成功率低的排前面 —— 这块卡是给「找出不行的渠道」用的。
 * 同一成功率按请求数倒序（量大的排前）。
 */
const channelRateRows = computed(() => {
    const source = Array.isArray(monitor.value?.channelRates) && monitor.value.channelRates.length > 0
        ? monitor.value.channelRates
        : (Array.isArray(monitor.value?.byChannel) ? monitor.value.byChannel : []);
    const list = source.map(row => {
        const requests = numOf(row?.requests);
        // channelRates 带 ok；回落 byChannel 时只有 fail，成功数用「请求数 − 失败数」补
        const ok = row?.ok === undefined || row?.ok === null ? requests - numOf(row?.fail) : numOf(row?.ok);
        const rate = requests > 0 ? Math.round((ok / requests) * 1000) / 10 : null;
        let tone = 'idle';
        if (rate !== null) {
            if (rate < 95) {
                tone = 'danger';
            } else if (rate < 100) {
                tone = 'warn';
            } else {
                tone = 'ok';
            }
        }
        return {
            provider: String(row?.provider ?? ''),
            label: rankLabelOf(row?.provider),
            requests,
            fail: numOf(row?.fail),
            rate,
            tone
        };
    });
    list.sort((left, right) => {
        if (left.rate !== right.rate) {
            return (left.rate ?? 101) - (right.rate ?? 101);
        }
        return right.requests - left.requests;
    });
    return list;
});

/**
 * 每列行数与行高（px）。
 *
 * 行数按实测卡高算（行高 15px，JS 与 CSS 共用同一常量）：720p 每列放 5~6 行，
 * 1080p 能放 9~10 行；量不到时兜底每列 6 行、最少 4 行。
 * 两列合计 = rateRowsPerCol × 2，多出来的渠道折成卡脚一行提示。
 */
const RATE_ROW_H = 15;
const rateRowsPerCol = computed(() => rowsFor('rateBody', RATE_ROW_H, { fallback: 6, min: 4, max: 10 }));

/** 卡里显示的渠道：两列合计（先填满左列、再走右列） */
const channelRateVisible = computed(() => channelRateRows.value.slice(0, rateRowsPerCol.value * 2));

/** 没露出的渠道数（卡脚提示，不假装这就是全部） */
const channelRateHidden = computed(() => Math.max(0, channelRateRows.value.length - channelRateVisible.value.length));

// ── 响应时间 ────────────────────────────────────────────────

/** 每行约占 25px（行高 + 间距）；量不到卡高时兜底 9 行、最少 6 行 */
const LATENCY_ROW_H = 25;
const latencyCapacity = computed(() => rowsFor('latency', LATENCY_ROW_H, { fallback: 9, min: 6 }));

/**
 * 今日各渠道成功请求的响应时间（总耗时，含生成）。
 *
 * 数据来自 monitor.channelRates 的 msCount / msMin / msAvg / msMax：
 * 后端按 requestId 去重、只收成功请求的 durationMs，前端不自己再算（口径只有一份）。
 * 没有成功样本的渠道（msCount = 0）不上榜 —— 页面写「—」，不拿 0 冒充。
 * 停用接入下的渠道也不上榜（当天留下的旧流水会冒出同名第二行，且它已不接单）。
 *
 * 排序按平均耗时降序：这张卡是给「找出慢渠道」用的。
 * 色档：平均 ≥ 60 秒红、≥ 30 秒黄（流式总耗时随输出长度涨，看均值加最大一起判）。
 */
const latencyRows = computed(() => {
    const rows = Array.isArray(monitor.value?.channelRates) ? monitor.value.channelRates : [];
    const enabled = enabledAccessIds.value;
    const list = rows
        .filter(row => numOf(row?.msCount) > 0)
        // 接入清单还没读到时（集合为空）先不过滤，避免卡片空白
        .filter(row => enabled.size === 0 || enabled.has(accessOfProvider(row?.provider)))
        .map(row => {
            const avg = numOf(row?.msAvg);
            let tone = 'ok';
            if (avg >= 60000) {
                tone = 'danger';
            } else if (avg >= 30000) {
                tone = 'warn';
            }
            return {
                provider: String(row?.provider ?? ''),
                label: rankLabelOf(row?.provider),
                samples: numOf(row?.msCount),
                avg,
                min: numOf(row?.msMin),
                max: numOf(row?.msMax),
                tone
            };
        });
    // 不同渠道的简称可能撞名（同家上游的主条目与插件条目）：撞了就退回裸渠道 id，别出现两行同名
    const labelCount = new Map();
    for (const row of list) {
        labelCount.set(row.label, (labelCount.get(row.label) ?? 0) + 1);
    }
    for (const row of list) {
        if (labelCount.get(row.label) > 1) {
            row.label = bareProvider(row.provider);
        }
    }
    list.sort((left, right) => right.avg - left.avg);
    return list;
});

/** 卡里显示的渠道：按平均耗时降序取放得下的行数 */
const latencyVisible = computed(() => latencyRows.value.slice(0, latencyCapacity.value));

/** 没露出的渠道数（卡脚提示，不假装这就是全部） */
const latencyHidden = computed(() => Math.max(0, latencyRows.value.length - latencyVisible.value.length));

// ── 失败构成（环形） ────────────────────────────────────────

const DONUT_COLORS = ['#dc2626', '#d97706', '#0284c7', '#7c3aed', '#059669', '#94a3b8'];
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

/** 每行约占 20px（行高 + 间距）；量不到卡高时兜底 10 行、最少 6 行 */
const STREAM_ROW_H = 20;
const streamCapacity = computed(() => rowsFor('stream', STREAM_ROW_H, { fallback: 10, min: 6, max: 30 }));

/** 请求流：最新的在最上面（接口 /api/router/requests 已是新 → 旧，顺序直读） */
const streamRows = computed(() => {
    const rows = Array.isArray(requests.value) ? requests.value : [];
    const limit = streamCapacity.value;
    const list = [];
    for (let index = 0; index < rows.length; index += 1) {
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
            /** 原始渠道键（复合键照传）：渠道图标按它查，标签另有 provider */
            providerId: String(row.provider ?? ''),
            provider: rankLabelOf(row.provider),
            model: String(row.upstreamModel ?? ''),
            account: accountText(row),
            status: ok ? '成功' : (numOf(row.status) > 0 ? `HTTP ${numOf(row.status)}` : '中断'),
            tone,
            ttft: row.firstResponseMs ?? null,
            dur: row.durationMs ?? null,
            tokens: numOf(row.totalTokens),
            tier: String(row.tier ?? '')
        });
        // 放得下几行画几行：多出的不渲染（卡内裁切不滚，行数按实测卡高算）
        if (list.length >= limit) {
            break;
        }
    }
    return list;
});

// ── 实时链路（会话 → 请求） ─────────────────────────────────

/**
 * 会话分组：同一 sessionId 的请求归一个会话，统计「请求次数 / 用过的模型 / 换号次数 / 最后活动」。
 * 没有 sessionId 的请求各自算一条匿名记录（照后端流水口径，不硬凑）。
 *
 * 模型先按家族合并（变体并成一行、带次数），只放前 2 个家族，其余折成「+N」；渠道同理只放前 2 个
 * （卡片窄，再多把时间列挤出去），第 3 个起折成「+N」。
 */
const chainAll = computed(() => {
    const rows = Array.isArray(requests.value) ? requests.value : [];
    const groups = new Map();
    for (const row of rows) {
        if (!row) {
            continue;
        }
        const sessionId = String(row.sessionId ?? '');
        let key = '';
        if (sessionId) {
            key = `s:${sessionId}`;
        } else {
            key = `c:${String(row.requestId ?? row.ts ?? '')}`;
        }
        let group = groups.get(key);
        if (!group) {
            group = {
                key,
                sessionId,
                requests: 0,
                /** 模型 → 该会话里出现的次数（同一模型多次请求按次数累计） */
                models: new Map(),
                /** 渠道 → 出现次数（会话内换过渠道时按次数排，主用渠道排前面） */
                providers: new Map(),
                lastAt: 0,
                ok: true,
                tokens: 0
            };
            groups.set(key, group);
        }
        group.requests += 1;
        group.tokens += numOf(row.totalTokens);
        const model = String(row.upstreamModel ?? '');
        if (model) {
            group.models.set(model, (group.models.get(model) ?? 0) + 1);
        }
        const provider = String(row.provider ?? '');
        if (provider) {
            group.providers.set(provider, (group.providers.get(provider) ?? 0) + 1);
        }
        const ts = numOf(row.ts);
        if (ts >= group.lastAt) {
            group.lastAt = ts;
            group.ok = isOkRow(row);
        }
    }

    /** 会话 → 今日换号次数（monitor 按当天流水算，重启后内存只剩几条也不显示 0） */
    const switchBySession = new Map();
    for (const item of monitor.value?.switches?.bySession ?? []) {
        switchBySession.set(String(item.sessionId), numOf(item.count));
    }

    const list = [...groups.values()].map(group => {
        /**
         * 模型按知识库家族合并：同一模型的变体（-1017 后缀这类）并成一行并带出现次数，
         * 避免一行里摆两个几乎一样的名字。知识库认不出时退回原名，不硬猜。
         */
        const families = new Map();
        for (const [model, count] of group.models) {
            const resolved = resolveModelGroup('', model);
            const key = resolved.key !== '' ? resolved.key : model;
            const bucket = families.get(key) ?? {
                key,
                label: resolved.meta?.version ?? model,
                count: 0,
                members: []
            };
            bucket.count += count;
            bucket.members.push(model);
            families.set(key, bucket);
        }
        const modelList = [...families.values()].sort((left, right) => right.count - left.count);
        /** 渠道按出现次数倒序：会话内换过渠道时，用得多的排前面 */
        const providers = [...group.providers.entries()]
            .sort((left, right) => right[1] - left[1])
            .map(([provider]) => provider);
        let title = '匿名';
        if (group.sessionId) {
            title = shortSession(group.sessionId);
        }
        let switches = 0;
        if (group.sessionId) {
            switches = switchBySession.get(group.sessionId) ?? 0;
        }
        return {
            key: group.key,
            title,
            full: group.sessionId || group.key,
            requests: group.requests,
            /** 模型家族（最多 2 个）：展示名 + 次数；悬停看并进来的原始模型名 */
            models: modelList.slice(0, 2).map(item => ({
                key: item.key,
                label: item.label,
                count: item.count,
                title: item.members.join(' / ')
            })),
            modelMore: Math.max(0, modelList.length - 2),
            /** 渠道（最多 2 个）：图标查原始键，文字用简称 */
            channels: providers.slice(0, 2).map(provider => ({
                id: provider,
                label: rankLabelOf(provider)
            })),
            channelMore: Math.max(0, providers.length - 2),
            switches,
            tokens: group.tokens,
            lastAt: group.lastAt,
            time: fmtClock(group.lastAt),
            tone: group.ok ? 'ok' : 'danger'
        };
    });
    list.sort((left, right) => right.lastAt - left.lastAt);
    return list;
});

/** 每个会话小卡约占 76px（三行内容 + 块距）；量不到卡高时兜底 5 块、最少 3 块 */
const CHAIN_BLOCK_H = 76;
const chainCapacity = computed(() => rowsFor('chainList', CHAIN_BLOCK_H, { fallback: 5, min: 3, max: 12 }));

/** 卡里露出的会话：链路由主视觉，按高度尽量铺满 */
const chainSessions = computed(() => chainAll.value.slice(0, chainCapacity.value));

/** 没露出的更早会话数（卡脚提示） */
const chainHidden = computed(() => Math.max(0, chainAll.value.length - chainSessions.value.length));

/** 链路小结：N 个会话 · M 次请求 */
const chainSummary = computed(() => {
    const rows = Array.isArray(requests.value) ? requests.value : [];
    const sessions = new Set();
    for (const row of rows) {
        const sessionId = String(row?.sessionId ?? '');
        if (sessionId) {
            sessions.add(sessionId);
        }
    }
    const sessionText = sessions.size > 0 ? `${sessions.size} 个会话` : '无会话';
    return `${sessionText} · ${rows.length} 次请求`;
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

// ── 实测健康（最差条目） ────────────────────────────────────

/** 样本门槛：少于这么多，成功率还看不出问题，不排进「最差」榜 */
const HEALTH_MIN_SAMPLES = 10;

/**
 * 实测健康：近窗「渠道 × 模型」实测里成功率最低的几条（条数按卡高自适应）。
 *
 * 数据源是 Router 自己的 channelMetrics（半衰期窗口 EWMA，15 秒一拉），**不是今日口径**——
 * 卡头必须标「近窗」，别和「渠道成功率（今日）」混读。样本都不到门槛时放宽门槛，
 * 但成功率缺失的条目不参与（不拿 0 冒充失败）。
 */
const healthRowsAll = computed(() => {
    const rows = Array.isArray(metrics.value?.entries) ? metrics.value.entries : [];
    const withRate = rows.filter(row => row && row.successRate !== null && row.successRate !== undefined);
    const enough = withRate.filter(row => numOf(row.samples) >= HEALTH_MIN_SAMPLES);
    const pool = enough.length > 0 ? enough : withRate;
    return [...pool]
        .sort((left, right) => numOf(left.successRate) - numOf(right.successRate))
        .map(row => {
            const rate = Math.round(numOf(row.successRate) * 1000) / 10;
            const samples = numOf(row.samples);
            // 悬停补充该条目的失败构成（EWMA 比率，>0 才显示）
            const failBits = [];
            if (numOf(row.fail429) > 0) {
                failBits.push(`429 ${Math.round(numOf(row.fail429) * 100)}%`);
            }
            if (numOf(row.fail403) > 0) {
                failBits.push(`403 ${Math.round(numOf(row.fail403) * 100)}%`);
            }
            if (numOf(row.fail5xx) > 0) {
                failBits.push(`5xx ${Math.round(numOf(row.fail5xx) * 100)}%`);
            }
            // 成功率分档：<60% 红、<90% 黄、其余绿
            let tone = 'ok';
            if (rate < 60) {
                tone = 'danger';
            } else if (rate < 90) {
                tone = 'warn';
            }
            return {
                key: `${row.provider}::${row.model}`,
                provider: row.provider,
                label: rankLabelOf(row.provider),
                model: String(row.model ?? ''),
                rate,
                samples,
                ttft: row.ttftMs ?? null,
                tip: `${row.label} / ${row.model} · 样本 ${samples}${failBits.length > 0 ? ` · ${failBits.join(' · ')}` : ''}`,
                tone
            };
        });
});

/** 每行两行式约占 34px（行高 + 间距）；量不到卡高时兜底 5 行、最少 4 行 */
const HEALTH_ROW_H = 34;
const healthCapacity = computed(() => rowsFor('health', HEALTH_ROW_H, { fallback: 5, min: 4 }));

/** 卡里露出的最差条目 */
const healthRows = computed(() => healthRowsAll.value.slice(0, healthCapacity.value));

/** 没露出的条目数（卡脚提示） */
const healthHidden = computed(() => Math.max(0, healthRowsAll.value.length - healthRows.value.length));

/** 读数失败提示 */
const readFailed = computed(() => error.value !== '');
</script>

<template>
    <div class="bs-page">
        <!-- 背景：静态渐变 + 三层海浪（只做位移与透明度，都是合成层动画） -->
        <div class="bs-bg" aria-hidden="true">
            <!-- 海浪：远 / 中 / 近三层，各自不同周期平移；
                 viewBox 宽 1200 = 两个整周期（600 一格），svg 宽 200%，平移 -50% 正好一格，首尾波形一致 -->
            <div class="bs-wave is-far">
                <svg viewBox="0 0 1200 120" preserveAspectRatio="none">
                    <path d="M0 62 C75 38 225 38 300 62 C375 86 525 86 600 62 C675 38 825 38 900 62 C975 86 1125 86 1200 62 L1200 120 L0 120 Z" />
                </svg>
            </div>
            <div class="bs-wave is-mid">
                <svg viewBox="0 0 1200 120" preserveAspectRatio="none">
                    <path d="M0 78 C75 56 225 56 300 78 C375 100 525 100 600 78 C675 56 825 56 900 78 C975 100 1125 100 1200 78 L1200 120 L0 120 Z" />
                </svg>
            </div>
            <div class="bs-wave is-near">
                <svg viewBox="0 0 1200 120" preserveAspectRatio="none">
                    <path d="M0 92 C75 66 225 66 300 92 C375 118 525 118 600 92 C675 66 825 66 900 92 C975 118 1125 118 1200 92 L1200 120 L0 120 Z" />
                </svg>
            </div>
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
            <!-- 可用渠道：此刻立刻能接单的渠道数（后端探测，与选路同一套门卫，不是估算） -->
            <article
                class="bs-kpi-cell"
                :class="{ 'is-danger': availabilityTone === 'danger', 'is-warn': availabilityTone === 'warn' }"
                :title="availabilityTip"
            >
                <span class="bs-kpi-label">可用渠道</span>
                <strong class="bs-kpi-value">
                    <template v-if="availableChannels === null">—</template>
                    <template v-else>{{ fmtInt(availableChannels) }}<em>/ {{ totalChannels === null ? '—' : fmtInt(totalChannels) }}</em></template>
                </strong>
                <span class="bs-kpi-note">
                    <template v-if="candidateCounts !== null || backupCounts !== null">
                        <template v-if="candidateCounts !== null">候选 {{ candidateCounts.available }}/{{ candidateCounts.total }}</template>
                        <template v-if="backupCounts !== null"> · 备选 {{ backupCounts.available }}/{{ backupCounts.total }}</template>
                    </template>
                    <template v-else>纯文本小请求口径</template>
                </span>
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
                <span class="bs-kpi-label">首字 P95</span>
                <strong class="bs-kpi-value">{{ fmtMs(ttftP95) }}</strong>
                <span class="bs-kpi-note">成功请求 · 尾部</span>
            </article>
            <article class="bs-kpi-cell">
                <span class="bs-kpi-label">耗时 P95</span>
                <strong class="bs-kpi-value">{{ fmtMs(durationP95) }}</strong>
                <span class="bs-kpi-note">成功请求</span>
            </article>
        </section>

        <!-- ══ 主区：左列小图 + 成功率 / 第二列渠道实时通栏 / 第三列三张小卡 / 最右列实时链路 ══ -->
        <section class="bs-main">
            <!-- 两张流量图并排收成一行小卡（合计/峰值与图例保留，图缩小），不占半屏 -->
            <div class="bs-charts">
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

                <!-- 今日 24 小时趋势：与 60 分钟图并排的小卡 -->
                <article class="bs-card is-hours">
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
            </div>

            <!-- 渠道实时：第二列通栏（跨两行，按整列高度铺行） -->
            <article class="bs-card is-channels">
                <header class="bs-card-head">
                    <h2>渠道实时</h2>
                    <span class="bs-card-meta">
                        <b>{{ channelSummary.busy }}</b> 在跑 · <b>{{ channelSummary.cooling }}</b> 退避
                    </span>
                </header>
                <ul ref="chanListEl" class="bs-chan-list">
                    <li v-for="row in channelRows" :key="row.provider" :class="`is-${row.tone}`" :title="row.tip">
                        <!-- 渠道图标替代状态圆点：锁 / 退避 / 在跑 已由右侧标签与数字表达 -->
                        <ProviderLogo :provider="row.provider" :label="row.label" :size="13" :radius="3" />
                        <span class="bs-chan-name" :title="row.provider">{{ row.label }}</span>
                        <span v-if="isCandidateProvider(row.provider)" class="bs-candidate-tag" title="候选渠道：正常渠道繁忙时接第二梯队（正常能接时不参与）">候选</span>
                        <span v-if="isBackupProvider(row.provider)" class="bs-backup-tag" title="备选渠道：正常与候选渠道都接不住时接第三梯队">备选</span>
                        <span class="bs-chan-account">{{ row.account }}</span>
                        <span v-if="row.egress" class="bs-chan-egress" :title="`出口：${row.egress}`">{{ row.egress }}</span>
                        <span class="bs-chan-count">{{ fmtInt(row.inflight) }}</span>
                        <span v-if="row.locked" class="bs-tag is-warn">锁</span>
                        <span v-if="row.cooling" class="bs-tag is-danger">退避</span>
                        <span v-if="row.cooldownCount > 0" class="bs-tag">{{ row.cooldownCount }} 冷却</span>
                    </li>
                    <li v-if="channelRows.length === 0" class="bs-empty">还没读到渠道运行态</li>
                </ul>
                <footer v-if="channelHidden > 0" class="bs-card-foot">
                    <span>另有 {{ channelHidden }} 条渠道未显示</span>
                </footer>
            </article>

            <!-- 渠道成功率：左列第二行（小图下面，占满剩余高度） -->
            <article class="bs-card is-chanrates" :style="{ '--bs-rate-row-h': `${RATE_ROW_H}px` }">
                <header class="bs-card-head">
                    <h2>渠道成功率</h2>
                    <span class="bs-card-meta">今日 · 按请求去重</span>
                </header>
                <!-- 两列各一张小表：列宽与数据行一致 -->
                <div class="bs-rate-head">
                    <span class="bs-rate-col-head">
                        <span>渠道</span>
                        <span>成功率</span>
                        <span>请求</span>
                        <span>失败</span>
                    </span>
                    <span class="bs-rate-col-head">
                        <span>渠道</span>
                        <span>成功率</span>
                        <span>请求</span>
                        <span>失败</span>
                    </span>
                </div>
                <div ref="rateBodyEl" class="bs-rate-body">
                    <ul class="bs-rate-list" :style="{ '--bs-rate-rows': `${rateRowsPerCol}` }">
                        <li v-for="row in channelRateVisible" :key="row.provider" class="bs-rate-row" :class="`is-${row.tone}`">
                            <span class="bs-rate-name" :title="row.provider">
                                <!-- 渠道图标替代状态圆点：成功率的颜色已表达好/坏，图标负责认渠道 -->
                                <ProviderLogo :provider="row.provider" :label="row.label" :size="12" :radius="3" />
                                <em>{{ row.label }}</em>
                            </span>
                            <span class="bs-rate-value">{{ row.rate === null ? '—' : `${row.rate}%` }}</span>
                            <span class="bs-rate-count">{{ fmtInt(row.requests) }}</span>
                            <span class="bs-rate-fail" :class="{ 'is-zero': row.fail === 0 }">{{ fmtInt(row.fail) }}</span>
                        </li>
                        <li v-if="channelRateVisible.length === 0" class="bs-empty">今天还没有请求</li>
                    </ul>
                </div>
                <footer v-if="channelRateHidden > 0" class="bs-card-foot">
                    <span>另有 {{ channelRateHidden }} 个渠道未显示</span>
                </footer>
            </article>

            <!-- 第三列：Top 渠道 / Top 模型 / 失败构成 三张等高小卡（跨主区两行，均分高度） -->
            <div class="bs-stack">
                <article class="bs-card is-topchan">
                    <header class="bs-card-head">
                        <h2>Top 渠道</h2>
                        <span class="bs-card-meta">今日请求数</span>
                    </header>
                    <ul class="bs-rank-list">
                        <li v-for="row in topChannels" :key="row.provider">
                            <span class="bs-rank-name is-logo" :title="row.provider">
                                <ProviderLogo :provider="row.provider" :label="row.label" :size="12" :radius="3" />
                                <em>{{ row.label }}</em>
                            </span>
                            <span class="bs-rank-bar"><i :style="{ width: `${row.width}%` }"></i></span>
                            <span class="bs-rank-value">{{ fmtInt(row.requests) }}</span>
                            <span v-if="row.fail > 0" class="bs-rank-fail">{{ fmtInt(row.fail) }}</span>
                        </li>
                        <li v-if="topChannels.length === 0" class="bs-empty">今天还没有请求</li>
                    </ul>
                </article>

                <article class="bs-card is-topmodel">
                    <header class="bs-card-head">
                        <h2>Top 模型</h2>
                        <span class="bs-card-meta">今日请求数 · 按家族</span>
                    </header>
                    <ul class="bs-rank-list">
                        <li v-for="row in topModels" :key="row.model">
                            <span class="bs-rank-name" :title="row.title">{{ row.model }}</span>
                            <span class="bs-rank-bar is-model"><i :style="{ width: `${row.width}%` }"></i></span>
                            <span class="bs-rank-value">{{ fmtInt(row.requests) }}</span>
                        </li>
                        <li v-if="topModels.length === 0" class="bs-empty">今天还没有请求</li>
                    </ul>
                </article>

                <article class="bs-card is-failcard">
                    <header class="bs-card-head">
                        <h2>失败构成</h2>
                        <span class="bs-card-meta">
                            今日 <b>{{ fmtInt(failTotal) }}</b> 次
                            <template v-if="failRate !== null">· {{ failRate }}%</template>
                        </span>
                    </header>
                    <div class="bs-fail is-compact">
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
            </div>

            <!-- 实时链路：会话 → 请求次数 → Token → 模型 → 渠道（最宽一列，主视觉） -->
            <article class="bs-card is-chain">
                <header class="bs-card-head">
                    <h2><i class="bs-pulse bs-chain-live"></i>实时链路</h2>
                    <span class="bs-card-meta">{{ chainSummary }}</span>
                </header>
                <ul ref="chainListEl" class="bs-chain-list">
                    <li v-for="row in chainSessions" :key="row.key" :class="`is-${row.tone}`" :title="row.full">
                        <!-- 第一行：会话短码 / 请求次数 / Token 合计 / 最后活动时刻 -->
                        <div class="bs-chain-top">
                            <i class="bs-dot" :class="`is-${row.tone}`"></i>
                            <span class="bs-chain-session">{{ row.title }}</span>
                            <span class="bs-chain-count">{{ row.requests }} 次请求</span>
                            <span v-if="row.tokens > 0" class="bs-chain-tokens">{{ fmtTokensZh(row.tokens) }} token</span>
                            <span class="bs-chain-time">{{ row.time }}</span>
                        </div>
                        <!-- 第二行：模型（按家族合并、带次数）独占一行；渠道放第三行靠右 -->
                        <div class="bs-chain-line">
                            <span
                                v-for="model in row.models"
                                :key="model.key"
                                class="bs-chain-model"
                                :title="model.title"
                            >
                                <em>{{ model.label }}</em><b v-if="model.count > 1">×{{ model.count }}</b>
                            </span>
                            <span v-if="row.modelMore > 0" class="bs-chain-more">+{{ row.modelMore }}</span>
                        </div>
                        <div class="bs-chain-line is-chan">
                            <span class="bs-chain-right">
                                <span
                                    v-for="channel in row.channels"
                                    :key="channel.id"
                                    class="bs-chain-chan"
                                    :title="channel.id"
                                >
                                    <ProviderLogo :provider="channel.id" :label="channel.label" :size="11" :radius="3" />
                                    <em>{{ channel.label }}</em>
                                </span>
                                <span v-if="row.channelMore > 0" class="bs-chain-chan-more">+{{ row.channelMore }}</span>
                                <span v-if="row.switches > 0" class="bs-tag is-warn">换号 {{ row.switches }}</span>
                            </span>
                        </div>
                    </li>
                    <li v-if="chainSessions.length === 0" class="bs-empty">还没有会话流水</li>
                </ul>
                <div class="bs-card-foot">
                    <span>按最近活动排序</span>
                    <span v-if="chainHidden > 0" class="bs-card-foot-right">另有 {{ chainHidden }} 个更早会话</span>
                </div>
            </article>
        </section>

        <!-- ══ 底区：请求流 / 签到 / 接入 / 响应时间 / 实测健康 / 换号原因 ══ -->
        <section class="bs-bottom">
            <!-- 实时请求流 -->
            <article class="bs-card is-stream">
                <header class="bs-card-head">
                    <h2>实时请求流</h2>
                    <span class="bs-card-meta">最新在前 · 5 秒刷新</span>
                </header>
                <div ref="streamEl" class="bs-stream">
                    <div v-for="row in streamRows" :key="row.key" class="bs-stream-row" :class="`is-${row.tone}`">
                        <span class="bs-stream-time">{{ row.time }}</span>
                        <!-- 渠道图标替代原来的结果圆点：图标自带渠道配色，结果色由状态文字体现 -->
                        <ProviderLogo :provider="row.providerId" :label="row.provider" :size="13" :radius="3" />
                        <span class="bs-stream-chan">{{ row.provider }}</span>
                        <span class="bs-stream-model">{{ row.model }}</span>
                        <span class="bs-stream-account">{{ row.account }}</span>
                        <span class="bs-stream-status">{{ row.status }}</span>
                        <span class="bs-stream-ttft">{{ fmtMs(row.ttft) }}</span>
                        <span class="bs-stream-dur">{{ fmtMs(row.dur) }}</span>
                    </div>
                    <div v-if="streamRows.length === 0" class="bs-empty">还没有请求流水</div>
                </div>
                <footer class="bs-card-foot">
                    <span>首字 / 总耗时（左 → 右）</span>
                    <span class="bs-card-foot-right">共 {{ fmtInt(requests.length) }} 条流水</span>
                </footer>
            </article>

            <!-- 签到 + 接入：上下叠成一列（各占半高），腾出的整列给响应时间 -->
            <div class="bs-stack">
                <!-- 今日签到：环形 + 计数 / 三轮分账 / 下一轮 -->
                <article class="bs-card">
                    <header class="bs-card-head">
                        <h2>今日签到</h2>
                        <span class="bs-card-meta">{{ makeupStateText }}</span>
                    </header>
                    <div class="bs-makeup is-half">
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

                <!-- 接入读数：只列启用中的接入，单行三段（名字 / 规模 / 读数） -->
                <article class="bs-card">
                    <header class="bs-card-head">
                        <h2>接入读数</h2>
                        <span class="bs-card-meta">仅启用</span>
                    </header>
                    <ul class="bs-access-list">
                        <li v-for="row in accessRows" :key="row.id" :title="row.label">
                            <div class="bs-access-main">
                                <i class="bs-dot" :class="`is-${row.tone}`"></i>
                                <span class="bs-access-name">{{ row.label }}</span>
                                <span class="bs-access-value">{{ row.requests === null ? '—' : fmtInt(row.requests) }}</span>
                            </div>
                            <div class="bs-access-sub">
                                <span class="bs-access-scale">{{ row.channels }} 渠道 · {{ row.accounts }} 号</span>
                                <span v-if="row.tokens !== null" class="bs-access-tokens">{{ fmtTokensZh(row.tokens) }} token</span>
                                <span v-if="row.fail !== null && row.fail > 0" class="bs-access-fail">失败 {{ fmtInt(row.fail) }}</span>
                            </div>
                        </li>
                        <li v-if="accessRows.length === 0" class="bs-empty">还没读到接入清单</li>
                    </ul>
                </article>
            </div>

            <!-- 响应时间：今日各渠道成功请求的总耗时（慢的在前） -->
            <article class="bs-card">
                <header class="bs-card-head">
                    <h2>响应时间</h2>
                    <span class="bs-card-meta">今日成功 · 总耗时</span>
                </header>
                <div ref="latencyEl" class="bs-latency">
                    <div class="bs-latency-head">
                        <span>渠道</span>
                        <span class="is-num">平均</span>
                        <span class="is-num">最小</span>
                        <span class="is-num">最大</span>
                    </div>
                    <div
                        v-for="row in latencyVisible"
                        :key="row.provider"
                        class="bs-latency-row"
                        :title="`${row.label} · 样本 ${row.samples}`"
                    >
                        <span class="bs-latency-name">
                            <ProviderLogo :provider="row.provider" :label="row.label" :size="11" :radius="3" />
                            <em>{{ row.label }}</em>
                        </span>
                        <b class="bs-latency-avg" :class="`is-${row.tone}`">{{ fmtMs(row.avg) }}</b>
                        <span class="bs-latency-min">{{ fmtMs(row.min) }}</span>
                        <span class="bs-latency-max">{{ fmtMs(row.max) }}</span>
                    </div>
                    <div v-if="latencyVisible.length === 0" class="bs-empty">今天还没有成功请求的耗时样本</div>
                </div>
                <div v-if="latencyHidden > 0" class="bs-card-foot">另有 {{ latencyHidden }} 个渠道未显示</div>
            </article>

            <!-- 实测健康：样本够的「渠道 × 模型」里成功率最低的几条（近窗，不是今日） -->
            <article class="bs-card">
                <header class="bs-card-head">
                    <h2>实测健康</h2>
                    <span class="bs-card-meta">近窗 · 成功率最差</span>
                </header>
                <ul ref="healthEl" class="bs-health-list">
                    <li v-for="row in healthRows" :key="row.key" :title="row.tip">
                        <ProviderLogo :provider="row.provider" :label="row.label" :size="12" :radius="3" />
                        <span class="bs-health-name">
                            <em>{{ row.label }}</em>
                            <i>{{ row.model }}</i>
                        </span>
                        <span class="bs-health-ttft">{{ fmtMs(row.ttft) }}</span>
                        <span class="bs-health-rate" :class="`is-${row.tone}`">{{ row.rate === null ? '—' : `${row.rate}%` }}</span>
                        <span class="bs-health-samples">{{ fmtInt(row.samples) }}</span>
                    </li>
                    <li v-if="healthRows.length === 0" class="bs-empty">样本还不够，暂无实测</li>
                </ul>
                <footer v-if="healthHidden > 0" class="bs-card-foot">
                    <span>另有 {{ healthHidden }} 条未显示</span>
                </footer>
            </article>

            <!-- 可用渠道：此刻能立刻接单的渠道逐条摊开（一族一行，两列并排） -->
            <article class="bs-card is-avail" :style="{ '--bs-avail-row-h': `${AVAIL_ROW_H}px` }">
                <header class="bs-card-head">
                    <h2>可用渠道</h2>
                    <span class="bs-card-meta">
                        <template v-if="availableChannels === null">—</template>
                        <template v-else>可用 <b>{{ fmtInt(availableChannels) }}</b> / {{ totalChannels === null ? '—' : fmtInt(totalChannels) }}（第一梯队）</template>
                    </span>
                </header>
                <!-- 两列各一张小表：列宽与数据行一致 -->
                <div class="bs-avail-head">
                    <span class="bs-avail-col-head">
                        <span>渠道</span>
                        <span>状态</span>
                        <span>模型 / 不可用原因</span>
                        <span class="is-num">号</span>
                    </span>
                    <span class="bs-avail-col-head">
                        <span>渠道</span>
                        <span>状态</span>
                        <span>模型 / 不可用原因</span>
                        <span class="is-num">号</span>
                    </span>
                </div>
                <div ref="availBodyEl" class="bs-avail-body">
                    <ul class="bs-avail-list" :style="{ '--bs-avail-rows': `${availRowsPerCol}` }">
                        <li v-for="row in availVisible" :key="row.key" :class="`is-${row.state}`" :title="row.tip">
                            <span class="bs-avail-name">
                                <ProviderLogo :provider="row.family" :label="row.label" :size="12" :radius="3" />
                                <em>{{ row.label }}</em>
                                <!-- 候选 / 备选但接不了的行：状态列只写「不可用」，名字旁补个梯队徽标说明它是后备梯队 -->
                                <span v-if="row.candidate && row.state === 'blocked'" class="bs-candidate-tag" title="候选渠道：正常渠道能接时不参与选路">候选</span>
                                <span v-if="row.backup && row.state === 'blocked'" class="bs-backup-tag" title="备选渠道：正常与候选渠道能接时不参与选路">备选</span>
                            </span>
                            <span class="bs-avail-state">
                                <i class="bs-dot" :class="`is-${row.tone}`"></i>{{ row.state === 'available' ? '可用' : (row.state === 'candidate' ? '候选' : (row.state === 'backup' ? '备选' : '不可用')) }}
                            </span>
                            <span class="bs-avail-detail" :title="row.reason || row.detail || row.model">
                                <template v-if="row.state !== 'blocked'">{{ row.model || '—' }}</template>
                                <template v-else>{{ row.reason || '未知原因' }}</template>
                            </span>
                            <b class="bs-avail-accounts">{{ row.state === 'blocked' ? '—' : fmtInt(row.accounts) }}</b>
                        </li>
                        <li v-if="availVisible.length === 0" class="bs-empty">还没读到可用渠道读数</li>
                    </ul>
                </div>
                <footer class="bs-card-foot">
                    <span>纯文本小请求口径</span>
                    <span v-if="availHidden > 0" class="bs-card-foot-right">另有 {{ availHidden }} 条未显示</span>
                </footer>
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
    --bs-bg: #f4f6fb;
    --bs-bg-2: #eef2fa;
    --bs-panel: #ffffff;
    --bs-panel-solid: #ffffff;
    --bs-line: rgba(17, 24, 39, 0.08);
    --bs-line-strong: rgba(17, 24, 39, 0.16);
    --bs-text: #111827;
    --bs-text-soft: #374151;
    --bs-muted: #6b7280;
    --bs-faint: #9ca3af;
    --bs-brand: #4f46e5;
    --bs-brand-soft: rgba(79, 70, 229, 0.10);
    --bs-ok: #059669;
    --bs-warn: #b45309;
    --bs-danger: #dc2626;
    --bs-info: #0284c7;

    position: relative;
    display: grid;
    grid-template-rows: auto auto minmax(0, 1.55fr) minmax(0, 1fr);
    gap: clamp(6px, 0.9vh, 12px);
    height: 100vh;
    padding: clamp(10px, 1.4vh, 20px) clamp(12px, 1.4vw, 26px) clamp(14px, 2vh, 26px);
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

/* 底层渐变：静态三色大底（不做 background-position 动画 —— 那会整屏重绘） */
.bs-bg::before {
    position: absolute;
    inset: 0;
    background: linear-gradient(
        118deg,
        #eef2ff 0%,
        #f4f6fb 30%,
        #e8f4fd 55%,
        #f2f0ff 78%,
        #f4f6fb 100%
    );
    content: "";
}

/* ── 海浪：三层，底部平铺，横向无限平移 ───────────────────
   每条浪的 svg 宽 200%（两个整周期），animation 平移 -50% = 正好一个周期，
   首尾波形一致所以看不出接缝。只动 transform，走合成层不重绘路径。 */
.bs-wave {
    position: absolute;
    right: 0;
    bottom: 0;
    left: 0;
    height: clamp(260px, 64vh, 760px);
    pointer-events: none;
    will-change: transform;
}

.bs-wave svg {
    display: block;
    width: 200%;
    height: 100%;
}

.bs-wave path {
    display: block;
}

.bs-wave.is-far {
    --bs-wave-op: 0.85;
    animation: bs-wave-x 14s linear infinite, bs-wave-fade 9s ease-in-out infinite;
}

.bs-wave.is-far path {
    fill: rgba(79, 70, 229, 0.42);
}

.bs-wave.is-mid {
    --bs-wave-op: 0.78;
    animation: bs-wave-x 10s linear infinite reverse, bs-wave-fade 7s ease-in-out infinite;
}

.bs-wave.is-mid path {
    fill: rgba(14, 165, 233, 0.44);
}

.bs-wave.is-near {
    --bs-wave-op: 0.62;
    animation: bs-wave-x 7s linear infinite, bs-wave-fade 5s ease-in-out infinite;
}

.bs-wave.is-near path {
    fill: rgba(99, 102, 241, 0.50);
}

@keyframes bs-wave-x {
    from {
        transform: translateX(0);
    }
    to {
        transform: translateX(-50%);
    }
}

/* 浪的透明度呼吸：只改 opacity，走合成层，不触发重绘 */
@keyframes bs-wave-fade {
    0%, 100% {
        opacity: calc(var(--bs-wave-op) * 0.6);
    }
    50% {
        opacity: var(--bs-wave-op);
    }
}

.bs-bg-grid {
    position: absolute;
    inset: 0;
    background-image:
        linear-gradient(rgba(17, 24, 39, 0.045) 1px, transparent 1px),
        linear-gradient(90deg, rgba(17, 24, 39, 0.045) 1px, transparent 1px);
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
    box-shadow: 0 6px 18px -8px rgba(79, 70, 229, 0.55);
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
    color: #0f172a;
    font-variant-numeric: tabular-nums;
    text-shadow: none;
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
    0% { box-shadow: 0 0 0 0 rgba(5, 150, 105, 0.45); }
    70% { box-shadow: 0 0 0 9px rgba(5, 150, 105, 0); }
    100% { box-shadow: 0 0 0 0 rgba(5, 150, 105, 0); }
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
    box-shadow: 0 0 6px rgba(5, 150, 105, 0.45);
}

.bs-dot.is-busy {
    background: var(--bs-info);
    box-shadow: 0 0 6px rgba(2, 132, 199, 0.45);
    animation: bs-blink 1.4s ease-in-out infinite;
}

.bs-dot.is-warn {
    background: var(--bs-warn);
    box-shadow: 0 0 6px rgba(180, 83, 9, 0.45);
}

/* 备选梯队（第三梯队）：蓝点，不闪（不是「在跑」而是「待命」） */
.bs-dot.is-info {
    background: var(--bs-info);
    box-shadow: 0 0 6px rgba(2, 132, 199, 0.45);
}

.bs-dot.is-danger {
    background: var(--bs-danger);
    box-shadow: 0 0 6px rgba(220, 38, 38, 0.45);
}

.bs-dot.is-off {
    background: #cbd5e1;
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
    /* 10 格：今日请求（宽）+ 成功率 / Token / 处理中 / 排队 / 可用渠道 / 换号 / P50 / P95 / 耗时 P95 */
    grid-template-columns: 1.35fr repeat(9, minmax(0, 1fr));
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
    background: rgba(255, 255, 255, 0.88);
    box-shadow: 0 1px 2px rgba(16, 24, 40, 0.04), 0 10px 26px -20px rgba(30, 41, 89, 0.30);
}

.bs-kpi-cell.is-lead {
    background: linear-gradient(140deg, rgba(79, 70, 229, 0.10), #ffffff 62%);
    border-color: rgba(79, 70, 229, 0.42);
}

.bs-kpi-cell.is-warn {
    border-color: rgba(180, 83, 9, 0.28);
}

.bs-kpi-cell.is-live {
    border-color: rgba(2, 132, 199, 0.28);
}

/* 可用渠道掉到 0：下一单必排队，报警级，边框与数字一起转红 */
.bs-kpi-cell.is-danger {
    border-color: rgba(185, 28, 28, 0.42);
    background: linear-gradient(140deg, rgba(185, 28, 28, 0.08), rgba(255, 255, 255, 0.9) 62%);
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
    color: #0f172a;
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

.bs-kpi-cell.is-danger .bs-kpi-value {
    color: var(--bs-danger);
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
    background: rgba(255, 255, 255, 0.88);
    box-shadow: 0 1px 2px rgba(16, 24, 40, 0.04), 0 12px 30px -22px rgba(30, 41, 89, 0.32);
}

/* 卡片顶部一道主色细光：区分卡片与背景 */
.bs-card::before {
    position: absolute;
    top: 0;
    left: 14%;
    width: 72%;
    height: 1px;
    background: linear-gradient(90deg, transparent, rgba(79, 70, 229, 0.28), transparent);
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
    /* 链路列（1.45fr）是主视觉：比榜单列宽一截，会话块按高度铺满 */
    grid-template-columns: 1.5fr 1fr 1fr 1.45fr;
    /* 第一行是两张并排小图（约 150px 高），第二行留给成功率 / 渠道实时 */
    grid-template-rows: clamp(112px, 15vh, 168px) minmax(0, 1fr);
    gap: clamp(6px, 0.7vw, 12px);
    min-height: 0;
}

/* 左列第一行：两张流量图并排收成一行小卡（不是主视觉，不占半屏） */
.bs-main > .bs-charts {
    display: grid;
    grid-column: 1;
    grid-row: 1;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: clamp(6px, 0.7vw, 12px);
    min-height: 0;
}

.bs-main > .bs-charts > .bs-card {
    min-height: 0;
}

/* 小图卡：头 / 脚字号与间距收一档，窄格里放得下 */
.bs-charts .bs-card-head h2 {
    font-size: clamp(10px, 0.72vw, 12.5px);
}

.bs-charts .bs-card-meta,
.bs-charts .bs-card-foot {
    font-size: clamp(8px, 0.5vw, 10px);
}

.bs-charts .bs-card-foot {
    gap: 8px;
}

/* 主区落位固定写死，别靠自动流：卡片顺序一改，链路就会被挤到第二行 */
/* 渠道实时：第二列跨两行（整列高度都给它铺行） */
.bs-main > .is-channels {
    grid-column: 2;
    grid-row: 1 / span 2;
}

/* 渠道成功率：左列第二行，占满小图下面的剩余高度 */
.bs-main > .is-chanrates {
    grid-column: 1;
    grid-row: 2;
}

/* 第三列：Top 渠道 / Top 模型 / 失败构成 三张等高小卡，跨主区两行均分高度 */
.bs-main > .bs-stack {
    display: grid;
    grid-template-rows: repeat(3, minmax(0, 1fr));
    gap: clamp(6px, 0.7vw, 12px);
    min-height: 0;
    grid-column: 3;
    grid-row: 1 / span 2;
}

/* 半高小卡里的榜单：行距与字号收一档，保证 5 行家族排在格子里放得下 */
.bs-stack .bs-rank-list {
    gap: clamp(1px, 0.25vh, 3px);
}

.bs-stack .bs-rank-list li {
    font-size: clamp(9px, 0.66vw, 11.5px);
}

/* 半高格更窄：给模型名多让一点宽度（家族名如 DeepSeek-V4.1-Flash-1017 尾巴才看得见） */
.bs-stack .bs-rank-name {
    width: 46%;
}

/* 实时链路独占最右一列、跨两行：会话多，需要整列高度 */
.bs-main > .is-chain {
    grid-column: 4;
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
    stroke: rgba(17, 24, 39, 0.08);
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

/* ── 渠道成功率（左右两列） ─────────────────────────────────
   每列一张小表（渠道 | 成功率 | 请求 | 失败），列宽与数据行一致。
   列表按「先填满一列、再走右列」排（grid-auto-flow: column），
   行数由 JS 注入的 --bs-rate-rows 决定（按实测卡高算，JS 与 CSS 共用行高常量）。 */
/* 列表容器：高度只由卡片剩余空间决定，与行数无关 —— 量它算行数才不会有回流 */
.bs-rate-body {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
}

/* 列表绝对定位铺满容器：容器高度不受行数影响，量容器 = 量真实可用高度 */
.bs-rate-list {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    grid-template-rows: repeat(var(--bs-rate-rows), var(--bs-rate-row-h));
    grid-auto-flow: column;
    column-gap: 14px;
    min-width: 0;
    margin: 0;
    padding: 0;
    overflow: hidden;
    list-style: none;
}

.bs-rate-head {
    display: grid;
    grid-template-columns: 1fr 1fr;
    column-gap: 14px;
    flex: 0 0 auto;
    padding-bottom: 3px;
    border-bottom: 1px solid rgba(17, 24, 39, 0.07);
    color: var(--bs-faint);
    font-size: clamp(8px, 0.56vw, 10.5px);
}

/* 每列的表头：与数据行同一套列宽 */
.bs-rate-col-head,
.bs-rate-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 3.4em 2.6em 2.2em;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.bs-rate-col-head span:nth-child(2),
.bs-rate-col-head span:nth-child(3),
.bs-rate-col-head span:nth-child(4) {
    text-align: right;
}

.bs-rate-list {
    flex: 1 1 auto;
    grid-template-rows: repeat(var(--bs-rate-rows), var(--bs-rate-row-h));
    grid-auto-flow: column;
    min-height: 0;
    margin: 0;
    padding: 0;
    overflow: hidden;
    list-style: none;
}

/* 行高固定（行高常量由 JS 注入同一份，JS 算放得下几行、CSS 排行高不漂） */
.bs-rate-row {
    height: var(--bs-rate-row-h);
    font-size: clamp(9px, 0.62vw, 11.5px);
}

.bs-rate-name {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
}

.bs-rate-name em {
    overflow: hidden;
    font-style: normal;
    color: var(--bs-text-soft);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-rate-value {
    font-family: var(--font-mono);
    font-weight: 600;
    font-size: clamp(9px, 0.62vw, 11.5px);
    font-variant-numeric: tabular-nums;
    text-align: right;
}

.bs-rate-row.is-warn .bs-rate-value {
    color: var(--bs-warn);
}

.bs-rate-row.is-danger .bs-rate-value {
    color: var(--bs-danger);
}

.bs-rate-count {
    color: var(--bs-muted);
    font-family: var(--font-mono);
    font-size: clamp(8.5px, 0.58vw, 11px);
    font-variant-numeric: tabular-nums;
    text-align: right;
}

.bs-rate-fail {
    color: var(--bs-danger);
    font-family: var(--font-mono);
    font-size: clamp(8.5px, 0.58vw, 11px);
    font-variant-numeric: tabular-nums;
    text-align: right;
}

.bs-rate-fail.is-zero {
    color: var(--bs-faint);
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
    border-bottom: 1px solid rgba(17, 24, 39, 0.05);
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

/* 出口：这个渠道当前活跃号走哪个代理出口（direct / host:port） */
.bs-chan-egress {
    flex: 0 0 auto;
    max-width: 9em;
    overflow: hidden;
    color: var(--bs-faint);
    opacity: 0.75;
    font-size: 0.92em;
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
    background: rgba(17, 24, 39, 0.07);
    color: var(--bs-muted);
    font-size: clamp(8px, 0.56vw, 10.5px);
    white-space: nowrap;
}

.bs-tag.is-warn {
    background: rgba(180, 83, 9, 0.10);
    color: var(--bs-warn);
}

/* 候选渠道标记：与状态标签同族的小字标，琥珀色 */
.bs-candidate-tag {
    flex: 0 0 auto;
    padding: 0 5px;
    border-radius: 4px;
    background: rgba(180, 83, 9, 0.10);
    color: var(--bs-warn);
    font-size: clamp(8px, 0.56vw, 10.5px);
    white-space: nowrap;
}

/* 备选渠道标记：第三梯队，比候选更靠后，用蓝标区分 */
.bs-backup-tag {
    flex: 0 0 auto;
    padding: 0 5px;
    border-radius: 4px;
    background: rgba(2, 132, 199, 0.10);
    color: var(--bs-info);
    font-size: clamp(8px, 0.56vw, 10.5px);
    white-space: nowrap;
}

.bs-tag.is-danger {
    background: rgba(220, 38, 38, 0.10);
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

/* 带图标的榜单名（Top 渠道）：图标与文字一行排，文字超出仍省略 */
.bs-rank-name.is-logo {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
}

.bs-rank-name.is-logo em {
    overflow: hidden;
    font-style: normal;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-rank-bar {
    position: relative;
    flex: 1 1 auto;
    height: clamp(4px, 0.62vh, 8px);
    overflow: hidden;
    border-radius: 99px;
    background: rgba(17, 24, 39, 0.07);
}

.bs-rank-bar i {
    display: block;
    height: 100%;
    border-radius: 99px;
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.45), #6366f1);
    box-shadow: none;
    transition: width 0.5s ease;
}

.bs-rank-bar.is-model i {
    background: linear-gradient(90deg, rgba(14, 165, 233, 0.4), #0ea5e9);
    box-shadow: none;
}

.bs-rank-bar.is-warn i {
    background: linear-gradient(90deg, rgba(245, 158, 11, 0.4), #f59e0b);
    box-shadow: none;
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

/* ── 底区 ───────────────────────────────────────────────── */
.bs-bottom {
    position: relative;
    z-index: 1;
    display: grid;
    /* 五列：实时请求流 / 签到+接入 / 响应时间 / 实测健康 / 可用渠道表（双列小表） */
    grid-template-columns: 1.72fr 0.98fr 1.1fr 0.9fr 2.25fr;
    gap: clamp(6px, 0.7vw, 12px);
    min-height: 0;
}

/* 半高叠放：两卡共享一列，行高均分；卡片自己压内容，不撑破这一列 */
.bs-stack {
    display: grid;
    grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
    gap: clamp(6px, 0.7vw, 12px);
    min-width: 0;
    min-height: 0;
}

.bs-stack > .bs-card {
    min-height: 0;
}

/* ── 实时链路（会话 → 请求 → 模型 → 渠道） ─────────────── */
.bs-chain-list {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: clamp(5px, 0.7vh, 9px);
    min-height: 0;
    margin: 0;
    padding: 0;
    overflow: hidden;
    list-style: none;
}

/* 每个会话一张浅底小卡：左侧 3px 状态条（最近一次成功绿 / 失败红） */
.bs-chain-list li {
    position: relative;
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    padding: 6px 8px 7px 13px;
    border-radius: 9px;
    background: rgba(17, 24, 39, 0.028);
    transition: background-color 0.15s ease;
}

.bs-chain-list li:hover {
    background: rgba(79, 70, 229, 0.06);
}

.bs-chain-list li::before {
    position: absolute;
    top: 7px;
    bottom: 7px;
    left: 5px;
    width: 3px;
    border-radius: 99px;
    background: var(--bs-ok);
    content: "";
}

.bs-chain-list li.is-danger::before {
    background: var(--bs-danger);
}

/* 空态不套小卡样式 */
.bs-chain-list li.bs-empty {
    padding: 6px 2px;
    background: none;
}

.bs-chain-list li.bs-empty::before {
    display: none;
}

.bs-chain-top {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    font-size: clamp(9.5px, 0.7vw, 12.5px);
}

.bs-chain-session {
    flex: 0 1 auto;
    overflow: hidden;
    color: var(--bs-text);
    font-family: var(--font-mono);
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 请求次数做成胶囊：一眼看出会话热度 */
.bs-chain-count {
    flex: 0 0 auto;
    padding: 0 6px;
    border-radius: 99px;
    background: rgba(2, 132, 199, 0.10);
    color: #0369a1;
    font-size: clamp(8.5px, 0.58vw, 10.5px);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 会话 Token 合计：跟在请求次数后面的小字读数 */
.bs-chain-tokens {
    flex: 0 1 auto;
    overflow: hidden;
    color: var(--bs-muted);
    font-family: var(--font-mono);
    font-size: clamp(8px, 0.56vw, 10.5px);
    font-variant-numeric: tabular-nums;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-chain-time {
    flex: 0 0 auto;
    margin-left: auto;
    color: var(--bs-faint);
    font-family: var(--font-mono);
    font-size: clamp(8.5px, 0.6vw, 11px);
    font-variant-numeric: tabular-nums;
}

/* 第二行：模型在左（主角、按家族合并），渠道靠右（出身），换号徽标跟在渠道后面 */
.bs-chain-line {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
}

/* 渠道行：与模型行拉开一点距离 */
.bs-chain-line.is-chan {
    margin-top: 1px;
}

.bs-chain-model {
    display: inline-flex;
    flex: 0 1 auto;
    align-items: center;
    gap: 3px;
    min-width: 0;
    max-width: 14em;
    padding: 1px 6px;
    border-radius: 5px;
    background: rgba(2, 132, 199, 0.10);
    font-size: clamp(8px, 0.58vw, 10.5px);
}

.bs-chain-model em {
    overflow: hidden;
    min-width: 0;
    color: #0369a1;
    font-style: normal;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-chain-model b {
    flex: 0 0 auto;
    color: rgba(3, 105, 161, 0.65);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.bs-chain-more {
    flex: 0 0 auto;
    color: var(--bs-faint);
    font-size: clamp(8px, 0.56vw, 10px);
}

/* 渠道一组：整组靠右，窄了先省略渠道名，不挤掉模型 */
.bs-chain-right {
    display: inline-flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 4px;
    margin-left: auto;
    min-width: 0;
    overflow: hidden;
}

/* 渠道胶囊：图标 + 简称；卡片窄，名字超出就省略 */
.bs-chain-chan {
    display: inline-flex;
    flex: 0 1 auto;
    align-items: center;
    gap: 3px;
    min-width: 0;
    max-width: 7em;
    padding: 0 4px 0 2px;
    border-radius: 4px;
    background: rgba(17, 24, 39, 0.05);
}

.bs-chain-chan em {
    overflow: hidden;
    font-style: normal;
    font-size: clamp(8px, 0.58vw, 10.5px);
    color: var(--bs-text-soft);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 第 3 个渠道起折成 +N */
.bs-chain-chan-more {
    flex: 0 0 auto;
    color: var(--bs-faint);
    font-size: clamp(8px, 0.56vw, 10px);
}

/* 卡头呼吸点：和顶带「实时」同一个动效，表示数据还在流动 */
.bs-chain-live {
    width: 6px;
    height: 6px;
    margin-right: 6px;
    vertical-align: 1px;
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

/* 总耗时：与首字并排的两把尺（首字看响应快慢，总耗时看生成长短） */
.bs-stream-dur {
    flex: 0 0 auto;
    min-width: 3.6em;
    color: var(--bs-faint);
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
    stroke: rgba(17, 24, 39, 0.10);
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
    filter: none;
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
    color: #0f172a;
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

/* 三轮分账：主轮 / 复检 / 晚场（半高卡里与计数同字号） */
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

/* 半高卡版签到：环形靠左压到 44–60px，右侧三行（计数 / 三轮 / 下一轮）收到最小字号 */
.bs-makeup.is-half {
    gap: clamp(6px, 0.7vw, 10px);
}

.bs-makeup.is-half .bs-ring {
    width: clamp(44px, 3.2vw, 60px);
    height: clamp(44px, 3.2vw, 60px);
}

.bs-makeup.is-half .bs-ring-text b {
    font-size: clamp(12px, 0.95vw, 16px);
}

.bs-makeup.is-half .bs-makeup-side {
    gap: 1px;
}

.bs-makeup.is-half .bs-makeup-counts,
.bs-makeup.is-half .bs-makeup-rounds,
.bs-makeup.is-half .bs-makeup-next {
    gap: 2px 8px;
    font-size: clamp(8px, 0.56vw, 10.5px);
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
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    font-size: clamp(9.5px, 0.7vw, 12.5px);
}

/* 第一行：健康点 + 接入名 + 今日请求 */
.bs-access-main {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
}

/* 第二行：规模 / Token / 失败 —— 比第一行小一号、淡一档 */
.bs-access-sub {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    padding-left: 13px;
    color: var(--bs-faint);
    font-size: clamp(8px, 0.56vw, 10.5px);
}

.bs-access-sub span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-access-tokens {
    color: var(--bs-muted);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
}

.bs-access-fail {
    color: var(--bs-danger);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
}

.bs-access-name {
    flex: 0 0 auto;
    max-width: 56%;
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
    margin-left: auto;
    min-width: 3em;
    color: var(--bs-text);
    font-family: var(--font-mono);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    text-align: right;
}

/* ── 响应时间 ───────────────────────────────────────────── */
.bs-latency {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: clamp(2px, 0.35vh, 5px);
    min-height: 0;
    overflow: hidden;
}

.bs-latency-head,
.bs-latency-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 48px 42px 42px;
    align-items: center;
    gap: 5px;
    min-width: 0;
    padding: 0 3px;
}

.bs-latency-head {
    padding-bottom: 3px;
    border-bottom: 1px solid rgba(17, 24, 39, 0.07);
    color: var(--bs-faint);
    font-size: clamp(8.5px, 0.58vw, 10.5px);
}

.bs-latency-head .is-num {
    text-align: right;
}

.bs-latency-row {
    flex: 0 0 auto;
    padding: 2px 3px;
    border-radius: 5px;
    color: var(--bs-text-soft);
    font-size: clamp(9.5px, 0.66vw, 12px);
    transition: background-color 0.14s ease;
}

.bs-latency-row:hover {
    background: rgba(79, 70, 229, 0.06);
}

/* 渠道名：图标 + 简称，窄列放不下就省略尾巴（完整键在悬停里） */
.bs-latency-name {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
}

.bs-latency-name em {
    overflow: hidden;
    color: var(--bs-text-soft);
    font-style: normal;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-latency-avg,
.bs-latency-min,
.bs-latency-max {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    text-align: right;
    white-space: nowrap;
}

.bs-latency-avg {
    color: var(--bs-text);
    font-weight: 650;
}

.bs-latency-avg.is-ok {
    color: var(--bs-ok);
}

.bs-latency-avg.is-warn {
    color: var(--bs-warn);
}

.bs-latency-avg.is-danger {
    color: var(--bs-danger);
}

.bs-latency-min,
.bs-latency-max {
    overflow: hidden;
    color: var(--bs-muted);
    font-size: clamp(8.5px, 0.58vw, 10.5px);
    text-overflow: ellipsis;
}

/* ── 实测健康 ───────────────────────────────────────────── */
.bs-health-list {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: clamp(3px, 0.5vh, 7px);
    min-height: 0;
    margin: 0;
    padding: 0;
    overflow: hidden;
    list-style: none;
}

.bs-health-list li {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 7px;
    min-width: 0;
    font-size: clamp(9.5px, 0.68vw, 12px);
}

/* 两行：渠道简称在上、模型名在下；卡片窄，两者都省略尾巴 */
.bs-health-name {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-width: 0;
    line-height: 1.15;
}

.bs-health-name em {
    overflow: hidden;
    color: var(--bs-text-soft);
    font-style: normal;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-health-name i {
    overflow: hidden;
    color: var(--bs-faint);
    font-size: clamp(8px, 0.56vw, 10.5px);
    font-style: normal;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 首字（近窗实测）：与成功率并排的一把尺 */
.bs-health-ttft {
    flex: 0 0 auto;
    min-width: 3em;
    color: var(--bs-muted);
    font-family: var(--font-mono);
    font-size: clamp(8px, 0.56vw, 10.5px);
    font-variant-numeric: tabular-nums;
    text-align: right;
}

.bs-health-rate {
    flex: 0 0 auto;
    min-width: 3.2em;
    font-family: var(--font-mono);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    text-align: right;
}

.bs-health-rate.is-ok {
    color: var(--bs-ok);
}

.bs-health-rate.is-warn {
    color: var(--bs-warn);
}

.bs-health-rate.is-danger {
    color: var(--bs-danger);
}

.bs-health-samples {
    flex: 0 0 auto;
    min-width: 2.6em;
    color: var(--bs-faint);
    font-family: var(--font-mono);
    font-size: clamp(8px, 0.58vw, 10.5px);
    font-variant-numeric: tabular-nums;
    text-align: right;
}

/* ── 失败构成 ───────────────────────────────────────────── */
.bs-fail {
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    gap: clamp(8px, 0.9vw, 16px);
    min-height: 0;
}

/* 半高卡里的版本：环形缩小，图例字号收一档 */
.bs-fail.is-compact {
    gap: clamp(8px, 0.7vw, 12px);
}

.bs-fail.is-compact .bs-ring {
    width: clamp(48px, 4vw, 64px);
    height: clamp(48px, 4vw, 64px);
}

.bs-fail.is-compact .bs-ring-text.is-small b {
    font-size: clamp(11px, 0.95vw, 16px);
}

.bs-fail.is-compact .bs-fail-legend li {
    font-size: clamp(8.5px, 0.6vw, 11px);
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

/* ── 可用渠道（双列小表：渠道 / 状态 / 模型·原因 / 号） ───────
   每列一张小表，列宽与数据行一致；列表按「先填满一列、再走右列」排
   （grid-auto-flow: column），行数由 JS 注入的 --bs-avail-rows 决定。 */
/* 列表容器：高度只由卡片剩余空间决定，与行数无关 —— 量它算行数才不会有回流 */
.bs-avail-body {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
}

/* 列表绝对定位铺满容器：容器高度不受行数影响，量容器 = 量真实可用高度 */
.bs-avail-list {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    grid-template-rows: repeat(var(--bs-avail-rows), var(--bs-avail-row-h));
    grid-auto-flow: column;
    column-gap: 14px;
    min-width: 0;
    margin: 0;
    padding: 0;
    overflow: hidden;
    list-style: none;
}

.bs-avail-head {
    display: grid;
    grid-template-columns: 1fr 1fr;
    column-gap: 14px;
    flex: 0 0 auto;
    padding-bottom: 3px;
    border-bottom: 1px solid rgba(17, 24, 39, 0.07);
    color: var(--bs-faint);
    font-size: clamp(8px, 0.56vw, 10.5px);
}

/* 每列的表头：与数据行同一套列宽 */
.bs-avail-col-head,
.bs-avail-list li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 3.9em minmax(0, 1.25fr) 2em;
    align-items: center;
    gap: 5px;
    min-width: 0;
    padding: 0 3px;
}

.bs-avail-col-head span:nth-child(2),
.bs-avail-col-head span:nth-child(4) {
    text-align: right;
}

/* 行高固定（行高常量由 JS 注入同一份，JS 算放得下几行、CSS 排行高不漂） */
.bs-avail-list li {
    height: var(--bs-avail-row-h);
    border-radius: 5px;
    color: var(--bs-text-soft);
    font-size: clamp(9px, 0.62vw, 11.5px);
    transition: background-color 0.14s ease;
}

.bs-avail-list li:hover {
    background: rgba(79, 70, 229, 0.06);
}

.bs-avail-name {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
}

.bs-avail-name em {
    overflow: hidden;
    color: var(--bs-text-soft);
    font-style: normal;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-avail-state {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--bs-muted);
    font-size: clamp(8.5px, 0.58vw, 10.5px);
    white-space: nowrap;
}

.bs-avail-list li.is-available .bs-avail-state {
    color: var(--bs-ok);
}

.bs-avail-list li.is-candidate .bs-avail-state {
    color: var(--bs-warn);
}

.bs-avail-list li.is-backup .bs-avail-state {
    color: var(--bs-info);
}

.bs-avail-detail {
    overflow: hidden;
    color: var(--bs-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bs-avail-list li.is-available .bs-avail-detail,
.bs-avail-list li.is-candidate .bs-avail-detail,
.bs-avail-list li.is-backup .bs-avail-detail {
    color: var(--bs-text-soft);
}

.bs-avail-accounts {
    color: var(--bs-text);
    font-family: var(--font-mono);
    font-size: clamp(8.5px, 0.58vw, 10.5px);
    font-variant-numeric: tabular-nums;
    text-align: right;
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
    .bs-dot.is-busy,
    .bs-wave.is-far,
    .bs-wave.is-mid,
    .bs-wave.is-near {
        animation: none;
    }

    .bs-rank-bar i,
    .bs-ring-value {
        transition: none;
    }
}
</style>
