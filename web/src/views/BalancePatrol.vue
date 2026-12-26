<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInputNumber, NSwitch } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { providerTint } from '../providerTint.js';
import {
    fetchBalancePatrol,
    saveBalancePatrolConfig,
    runBalancePatrolNow,
    disableGatewayAutoQuery,
    fetchAccessOverview,
    refreshAccess
} from '../api.js';
import { fmtClock } from '../format.js';
import { askConfirm } from '../confirm.js';
import { ensureChannelMeta, providerRank } from '../composables/useChannelMeta.js';
import { fmtNumber, usageUnitLabel, usageWindowView } from '../usageReadings.js';

/**
 * 接入 id：留空 = Agent2API 专属页；传了 = 某家接入复用同款版式，只读展示额度快照。
 */
const props = defineProps({
    accessId: { type: String, default: '' }
});
const isAccess = computed(() => Boolean(props.accessId));
const accessLabel = computed(() => (props.accessId === 'magpie' ? 'Magpie' : (props.accessId || '接入')));
const accessData = ref(null);
const accessError = ref('');
const accessLoading = ref(false);
const accessUpdatedAt = ref(0);
const accessAccounts = computed(() => (Array.isArray(accessData.value?.accounts) ? accessData.value.accounts : []));
const accessSummary = computed(() => accessData.value?.summary ?? { accounts: 0, routable: 0, limited: 0, channels: 0 });

/** 接入模式刷新：只读接入层快照 + plugin-checkin/quotas 读数 */
async function pullAccess(force = false) {
    accessLoading.value = true;
    accessError.value = '';
    try {
        if (force) {
            await refreshAccess(props.accessId);
        }
        accessData.value = await fetchAccessOverview(props.accessId);
        accessUpdatedAt.value = Date.now();
    } catch (e) {
        accessError.value = e?.message || String(e);
    } finally {
        accessLoading.value = false;
    }
}

function accessBalanceText(account) {
    const balance = account?.balance;
    if (!balance) {
        return '—';
    }
    if (balance.unlimited === true) {
        return '不限';
    }
    if (balance.remaining === null || balance.remaining === undefined) {
        return '—';
    }
    const unit = usageUnitLabel(balance.unit || '');
    return `${fmtNumber(balance.remaining)}${unit ? ` ${unit}` : ''}`;
}

function accessWindows(account) {
    const windows = Array.isArray(account?.usage?.windows) ? account.usage.windows : [];
    return windows.map((window, index) => {
        const limit = Number(window.limit);
        const remaining = Number(window.remaining);
        const usedPercent = Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)
            ? Math.round(((limit - remaining) / limit) * 10000) / 100
            : null;
        return {
            key: `${window.window || window.label || '额度'}-${index}`,
            name: window.window || window.label || '额度',
            view: usageWindowView(window),
            usedPercent,
            aside: window.aside === true
        };
    });
}

function accessStatusText(account) {
    if (account.limited) {
        return '达上限 · 已跳过';
    }
    if (account.routable) {
        return '读数正常';
    }
    return '不可路由';
}

function accessStatusCls(account) {
    if (account.limited) {
        return 'warn';
    }
    if (account.routable) {
        return 'ok';
    }
    return 'muted';
}

/**
 * 余额巡检页：Router 接管「什么时候查余额」。
 *
 * 版面目标（从上到下）：
 *   ① 控制条：开关 / 运行状态 / 网关自动查询闸门 / 下次巡检 / 操作按钮；
 *   ② 一句人话摘要：告诉使用者这套节拍到底在干什么；
 *   ③ 暂停 / 网关读失败 / 校验错误横幅；
 *   ④ 节拍配置（可折叠，每项带解释）；
 *   ⑤ 渠道节拍卡片（按渠道排序表排，同渠道多出口按出口序列；下一次轮到谁 / 上次查了谁 / 每号轮转周期）；
 *   ⑥ 账号最近查询（单表 + 搜索 + 筛选）。
 *
 * 区间在界面上按「分钟」输入（支持一位小数，6 秒粒度），保存时换成秒（与后端存储口径一致）。
 */
const PULL_MS = 10000;
const NOW_MS = 1000;

const loading = ref(false);
const saving = ref(false);
const running = ref(false);
const gating = ref(false);
const error = ref('');
const notice = ref('');
const status = ref(null);
const revision = ref(null);
const nowMs = ref(Date.now());
const form = ref(emptyForm());
/** 渠道覆盖（分钟输入）：family → { idleMin, idleMax }；null = 用全局 */
const overrides = ref({});
/** 当前展开覆盖输入的渠道族键（活跃号卡与默认轮转卡各一个，避免同一族两处同时展开） */
const expandedFamily = ref('');
const expandedActiveFamily = ref('');
/** 节拍配置是否展开（默认折叠，只留一行摘要） */
const configOpen = ref(false);
/** 账号表搜索与筛选 */
const searchText = ref('');
const familyFilter = ref('');
const resultFilter = ref('');
/** 表单是否已从服务端灌过一次：没灌之前不算“有改动”，否则首次拉取会被脏检查挡掉 */
let formLoaded = false;
let pullTimer = null;
let nowTimer = null;
let stopped = false;

function emptyForm() {
    return {
        enabled: false,
        /** 分组口径：egress = 按渠道族 + 出口代理（默认）；family = 只按渠道族 */
        groupBy: 'egress',
        idleMin: 15,
        idleMax: 25,
        activeMin: 60,
        activeMax: 90,
        gapMin: 15,
        gapMax: 30,
        timeoutSec: 60
    };
}

/** 秒 → 分钟（保留一位小数，6 秒粒度；非正数 = 没填） */
function secToMin(sec) {
    const value = Number(sec);
    if (!Number.isFinite(value) || value <= 0) {
        return null;
    }
    return Math.round(value / 6) / 10;
}

/** 分钟 → 秒（缺省回落默认值） */
function minToSec(min, fallbackSec) {
    const value = Number(min);
    return Number.isFinite(value) && value > 0 ? Math.round(value * 60) : fallbackSec;
}

/** 把渠道覆盖键排序后再拼对象，脏检查与保存用同一份顺序 */
function canonicalRanges(ranges) {
    const out = {};
    for (const key of Object.keys(ranges ?? {}).sort()) {
        out[key] = ranges[key];
    }
    return out;
}

/** 从服务端配置灌表单与渠道覆盖。 */
function applyConfig(config) {
    const conf = config ?? {};
    const idle = Array.isArray(conf.idleRangeSec) ? conf.idleRangeSec : [900, 1500];
    const active = Array.isArray(conf.activeRangeSec) ? conf.activeRangeSec : [60, 90];
    const gap = Array.isArray(conf.gapRangeSec) ? conf.gapRangeSec : [15, 30];
    form.value = {
        enabled: conf.enabled === true,
        groupBy: conf.groupBy === 'family' ? 'family' : 'egress',
        idleMin: secToMin(idle[0]) ?? 15,
        idleMax: secToMin(idle[1]) ?? 25,
        activeMin: Number.isFinite(Number(active[0])) ? Number(active[0]) : 60,
        activeMax: Number.isFinite(Number(active[1])) ? Number(active[1]) : 90,
        gapMin: Number.isFinite(Number(gap[0])) ? Number(gap[0]) : 15,
        gapMax: Number.isFinite(Number(gap[1])) ? Number(gap[1]) : 30,
        timeoutSec: Number(conf.timeoutSec) || 60
    };
    const nextOverrides = {};
    const ranges = conf.providerRanges && typeof conf.providerRanges === 'object' ? conf.providerRanges : {};
    for (const [family, item] of Object.entries(ranges)) {
        nextOverrides[family] = {
            /** 不查余额：这个分组不排期、不查询（配置存在 providerRanges[key].skip） */
            skip: item?.skip === true,
            idleMin: Array.isArray(item?.idle) ? secToMin(item.idle[0]) : null,
            idleMax: Array.isArray(item?.idle) ? secToMin(item.idle[1]) : null,
            activeMin: Array.isArray(item?.active) ? Number(item.active[0]) : null,
            activeMax: Array.isArray(item?.active) ? Number(item.active[1]) : null
        };
    }
    overrides.value = nextOverrides;
}

/** 覆盖项是否有效（两个边界都填且下限不大于上限） */
function coverPairOk(min, max) {
    return Number.isFinite(Number(min)) && min !== null && min !== ''
        && Number.isFinite(Number(max)) && max !== null && max !== ''
        && Number(min) > 0 && Number(max) > 0
        && Number(min) <= Number(max);
}

/** 覆盖项是否只填了一半（有一边有值、另一边空） */
function coverPairHalf(min, max) {
    const hasMin = min !== null && min !== undefined && min !== '';
    const hasMax = max !== null && max !== undefined && max !== '';
    return hasMin !== hasMax;
}

/** 前端校验：返回错误文案列表（空 = 通过） */
const validationErrors = computed(() => {
    const f = form.value;
    const errs = [];
    if (!coverPairOk(f.idleMin, f.idleMax)) {
        errs.push('默认轮转间隔需要两个值，且下限不大于上限（单位：分）');
    }
    if (!coverPairOk(f.activeMin, f.activeMax)) {
        errs.push('活跃号间隔需要两个值，且下限不大于上限（单位：秒）');
    }
    if (!(Number(f.gapMin) >= 0) || !(Number(f.gapMax) >= 0) || Number(f.gapMin) > Number(f.gapMax)) {
        errs.push('全局间隔需要两个非负值，且下限不大于上限（单位：秒）');
    }
    if (!(Number(f.timeoutSec) >= 10)) {
        errs.push('查询超时不能小于 10 秒');
    }
    for (const [family, item] of Object.entries(overrides.value ?? {})) {
        if (!item) {
            continue;
        }
        const idleFilled = [item.idleMin, item.idleMax].some(v => v !== null && v !== undefined && v !== '');
        if (idleFilled) {
            if (coverPairHalf(item.idleMin, item.idleMax)) {
                errs.push(`渠道 ${family} 的默认轮转间隔只填了一半（要填就两个都填）`);
            } else if (!coverPairOk(item.idleMin, item.idleMax)) {
                errs.push(`渠道 ${family} 的默认轮转间隔下限不能大于上限`);
            }
        }
        const activeFilled = [item.activeMin, item.activeMax].some(v => v !== null && v !== undefined && v !== '');
        if (activeFilled) {
            if (coverPairHalf(item.activeMin, item.activeMax)) {
                errs.push(`渠道 ${family} 的活跃号间隔只填了一半（要填就两个都填）`);
            } else if (!coverPairOk(item.activeMin, item.activeMax)) {
                errs.push(`渠道 ${family} 的活跃号间隔下限不能大于上限`);
            }
        }
    }
    return errs;
});

/** 把表单与渠道覆盖拼成提交给后端的配置对象（秒）。 */
function buildPayload() {
    const f = form.value;
    const providerRanges = {};
    for (const [family, item] of Object.entries(overrides.value ?? {})) {
        if (!item) {
            continue;
        }
        const entry = {};
        if (coverPairOk(item.activeMin, item.activeMax)) {
            entry.active = [Math.round(Number(item.activeMin)), Math.round(Number(item.activeMax))];
        }
        if (coverPairOk(item.idleMin, item.idleMax)) {
            entry.idle = [minToSec(item.idleMin, 900), minToSec(item.idleMax, 1500)];
        }
        if (item.skip === true) {
            entry.skip = true;
        }
        if (entry.active || entry.idle || entry.skip) {
            providerRanges[family.toLowerCase()] = entry;
        }
    }
    return {
        enabled: f.enabled === true,
        groupBy: f.groupBy === 'family' ? 'family' : 'egress',
        idleRangeSec: [minToSec(f.idleMin, 900), minToSec(f.idleMax, 1500)],
        activeRangeSec: [Math.round(Number(f.activeMin) || 60), Math.round(Number(f.activeMax) || 90)],
        gapRangeSec: [Number(f.gapMin) || 0, Number(f.gapMax) || 0],
        timeoutSec: Number(f.timeoutSec) || 60,
        providerRanges: canonicalRanges(providerRanges)
    };
}

/** 服务端配置 → 与 buildPayload 同形状（脏检查用）。 */
function payloadOfConfig(config) {
    const conf = config ?? {};
    const ranges = conf.providerRanges && typeof conf.providerRanges === 'object' ? conf.providerRanges : {};
    const normalized = {};
    for (const [family, entry] of Object.entries(ranges)) {
        if (!entry || typeof entry !== 'object') {
            continue;
        }
        const item = {};
        if (Array.isArray(entry.active)) {
            item.active = [Number(entry.active[0]), Number(entry.active[1])];
        }
        if (Array.isArray(entry.idle)) {
            item.idle = [Number(entry.idle[0]), Number(entry.idle[1])];
        }
        if (entry.skip === true) {
            item.skip = true;
        }
        if (item.active || item.idle || item.skip) {
            normalized[String(family).toLowerCase()] = item;
        }
    }
    return {
        enabled: conf.enabled === true,
        groupBy: conf.groupBy === 'family' ? 'family' : 'egress',
        idleRangeSec: Array.isArray(conf.idleRangeSec) ? conf.idleRangeSec : [900, 1500],
        activeRangeSec: Array.isArray(conf.activeRangeSec) ? conf.activeRangeSec : [60, 90],
        gapRangeSec: Array.isArray(conf.gapRangeSec) ? conf.gapRangeSec : [15, 30],
        timeoutSec: Number(conf.timeoutSec) || 60,
        providerRanges: canonicalRanges(normalized)
    };
}

const dirty = computed(() => {
    if (!status.value || !formLoaded) {
        return false;
    }
    try {
        return JSON.stringify(buildPayload()) !== JSON.stringify(payloadOfConfig(status.value.config));
    } catch {
        return false;
    }
});

/** 拉状态：初次装载或没改动时同步表单；改动中不覆盖用户输入。 */
async function pull({ silent = false } = {}) {
    if (!silent) {
        loading.value = true;
    }
    try {
        const payload = await fetchBalancePatrol();
        status.value = payload;
        revision.value = payload?.db?.revision ?? null;
        if (!formLoaded || !dirty.value) {
            applyConfig(payload?.config);
            formLoaded = true;
        }
        error.value = '';
    } catch (e) {
        error.value = String(e?.message ?? e);
    } finally {
        loading.value = false;
    }
}

function reloadFromServer() {
    return pull();
}

async function save() {
    if (validationErrors.value.length > 0) {
        error.value = `配置有 ${validationErrors.value.length} 项要改：${validationErrors.value[0]}`;
        configOpen.value = true;
        return;
    }
    saving.value = true;
    error.value = '';
    notice.value = '';
    try {
        await saveBalancePatrolConfig(buildPayload(), revision.value ?? undefined);
        notice.value = '配置已保存';
        await pull({ silent: true });
    } catch (e) {
        error.value = String(e?.message ?? e);
    } finally {
        saving.value = false;
    }
}

async function runNow() {
    // 不查余额的分组不占「立即巡检」名额（与后端 runNow 的分母一致）
    const total = channels.value.filter(row => !isSkippedGroup(row)).length;
    if (total === 0) {
        error.value = '没有需要巡检的分组：全部标了「不查余额」或在恢复后还没保存';
        return;
    }
    const unit = egressMode.value ? '分组' : '渠道';
    const f = form.value;
    const gapAvg = (Number(f.gapMin) + Number(f.gapMax)) / 2 || 0;
    const estimateMin = Math.max(1, Math.ceil((gapAvg * total + total * 2) / 60));
    const ok = await askConfirm({
        title: '立即巡检？',
        text: `将对 ${total} 个${unit}各查 1 个号（串行 ${total} 次查询，间隔 ${f.gapMin}–${f.gapMax} 秒，预计约 ${estimateMin} 分钟）。走网关手动查余额接口，不写网关库。`,
        okText: '开始巡检',
        tone: 'primary'
    });
    if (!ok) {
        return;
    }
    running.value = true;
    error.value = '';
    notice.value = '';
    try {
        await runBalancePatrolNow();
        notice.value = `已开始一轮巡检：逐${unit}各查 1 个号（共 ${total} 个${unit}），进度见上方`;
        await pull({ silent: true });
    } catch (e) {
        error.value = String(e?.message ?? e);
    } finally {
        running.value = false;
    }
}

/** 一键关闭网关自动查询（写网关 usageQuery.enabled=false，写后回读核对）。 */
async function turnOffGatewayAuto() {
    const ok = await askConfirm({
        title: '关闭网关的自动余额查询？',
        text: '会把网关里所有账号（含已禁用号）的 usageQuery.enabled 置为 false（批量接口，写后回读核对）。只改这一个字段，不动凭证与限制器。',
        okText: '关闭并回读核对',
        tone: 'primary'
    });
    if (!ok) {
        return;
    }
    gating.value = true;
    error.value = '';
    notice.value = '';
    try {
        const result = await disableGatewayAutoQuery();
        notice.value = result.changed > 0
            ? `已关闭 ${result.changed} 个账号的网关自动查询（回读核对通过）`
            : '网关自动查询本来就全关着';
        await pull({ silent: true });
    } catch (e) {
        error.value = String(e?.message ?? e);
    } finally {
        gating.value = false;
    }
}

function toggleCover(family) {
    expandedFamily.value = expandedFamily.value === family ? '' : family;
}

/** 活跃号卡的「单独设置」：与默认轮转卡各开各的 */
function toggleActiveCover(family) {
    expandedActiveFamily.value = expandedActiveFamily.value === family ? '' : family;
}

function setOverride(family, field, value) {
    overrides.value = {
        ...(overrides.value ?? {}),
        [family]: {
            ...(overrides.value?.[family] ?? {}),
            [field]: value
        }
    };
}

/** 清掉某渠道指定档位的覆盖（另一档保留，回到全局档位） */
function clearOverride(family, kind) {
    const next = { ...(overrides.value ?? {}) };
    const item = { ...(next[family] ?? {}) };
    if (kind === 'active') {
        item.activeMin = null;
        item.activeMax = null;
    } else {
        item.idleMin = null;
        item.idleMax = null;
    }
    const stillFilled = item.skip === true
        || [item.idleMin, item.idleMax, item.activeMin, item.activeMax]
            .some(v => v !== null && v !== undefined && v !== '');
    if (stillFilled) {
        next[family] = item;
    } else {
        delete next[family];
    }
    overrides.value = next;
}

/** 切换某分组「不查余额」：只改 skip，保留已填的间隔；关掉且没填间隔就把覆盖项删掉 */
function setSkipOverride(family, value) {
    const next = { ...(overrides.value ?? {}) };
    const item = { ...(next[family] ?? {}) };
    item.skip = value === true;
    const hasRange = [item.idleMin, item.idleMax, item.activeMin, item.activeMax]
        .some(v => v !== null && v !== undefined && v !== '');
    if (item.skip || hasRange) {
        next[family] = item;
    } else {
        delete next[family];
    }
    overrides.value = next;
}

/** 某渠道的某一档有没有单独设置（档位 = active / idle / skip） */
function hasOverride(family, kind = 'idle') {
    const item = overrides.value?.[family];
    if (!item) {
        return false;
    }
    if (kind === 'skip') {
        return item.skip === true;
    }
    const pair = kind === 'active'
        ? [item.activeMin, item.activeMax]
        : [item.idleMin, item.idleMax];
    return pair.some(v => v !== null && v !== undefined && v !== '');
}

function fmtAt(ms) {
    if (!ms) {
        return '—';
    }
    return new Date(Number(ms)).toLocaleTimeString('zh-CN', { hour12: false });
}

/** 秒数跨度量 → 人话：45 秒 / 12 分 / 1 小时 20 分 */
function fmtSpan(sec) {
    const total = Math.max(0, Math.round(Number(sec) || 0));
    if (total < 60) {
        return `${total} 秒`;
    }
    const minutes = Math.round(total / 60);
    if (minutes < 60) {
        return `${minutes} 分`;
    }
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分`;
}

/** 区间 [minSec, maxSec] → 分钟展示（8–12 分） */
function fmtMinutesRange(range) {
    if (!Array.isArray(range) || range.length < 2) {
        return '—';
    }
    const left = secToMin(range[0]);
    const right = secToMin(range[1]);
    return left == null || right == null ? '—' : `${left}–${right} 分`;
}

/** 秒区间 → 人话（30–30 秒 → 30 秒；10–60 秒 → 10–60 秒） */
function fmtSecondsRange(range) {
    if (!Array.isArray(range) || range.length < 2) {
        return '—';
    }
    const left = Math.round(Number(range[0]) || 0);
    const right = Math.round(Number(range[1]) || 0);
    return left === right ? `${left} 秒` : `${left}–${right} 秒`;
}

/** 周期区间（秒×号数） → 人话 */
function fmtCycle(cycleRange) {
    if (!Array.isArray(cycleRange) || cycleRange.length < 2) {
        return '—';
    }
    const left = fmtSpan(cycleRange[0]);
    const right = fmtSpan(cycleRange[1]);
    return left === right ? left : `${left}–${right}`;
}

/** 倒计时（相对现在）：基于 nowMs 每秒刷新 */
function fmtIn(ms) {
    const diff = Number(ms) - nowMs.value;
    if (!Number.isFinite(diff)) {
        return '—';
    }
    if (diff <= 0) {
        return '已到期';
    }
    return fmtSpan(diff / 1000);
}

/** 倒计时文案：X 分后 / 已到期（不要拼出「已到期后」） */
function fmtUntil(ms) {
    const text = fmtIn(ms);
    return text === '已到期' ? '已到期' : `${text}后`;
}

/** 距现在多久 */
function fmtAgo(ms) {
    const diff = nowMs.value - Number(ms);
    if (!Number.isFinite(diff) || diff < 0) {
        return '';
    }
    if (diff < 5000) {
        return '刚刚';
    }
    if (diff < 60000) {
        return `${Math.round(diff / 1000)} 秒前`;
    }
    if (diff < 3600000) {
        return `${Math.round(diff / 60000)} 分钟前`;
    }
    if (diff < 86400000) {
        return `${Math.round(diff / 3600000)} 小时前`;
    }
    return `${Math.round(diff / 86400000)} 天前`;
}

/**
 * 卡片「上次」短标签：成功 / 查询失败（不影响对话选路；连续失败说明正在退避）。
 * 具体上游报错原文放悬停提示里，表格里不再铺一长串英文连接错误。
 */
function resultShortLabel(lastOk, failStreak) {
    if (lastOk === true) {
        return '成功';
    }
    const n = Number(failStreak);
    if (Number.isFinite(n) && n >= 2) {
        return `余额查询失败（不影响对话，连错 ${Math.floor(n)} 次退避中）`;
    }
    return '余额查询失败（不影响对话）';
}

/** 悬停提示：连续失败次数 + 退避说明 + 原始报错原文 */
function resultTipText(lastError, failStreak) {
    const n = Number(failStreak);
    const parts = [];
    if (Number.isFinite(n) && n >= 1) {
        parts.push(`连续失败 ${Math.floor(n)} 次，已按失败退避拉长下次查询间隔（只拉长查余额间隔，不锁账号、不影响对话选路）`);
    }
    if (lastError) {
        parts.push(String(lastError));
    } else {
        parts.push('无报错详情');
    }
    return parts.join('：');
}

/** 账号结果文案：未查过 / 成功 / 失败原因（含退避） / — */
function accountResultText(row) {
    if (!row.lastAt) {
        return '未查过';
    }
    if (row.lastOk === true) {
        return '成功';
    }
    if (row.lastOk === false) {
        const base = resultShortLabel(false, row.failStreak);
        if (row.lastError) {
            return `${base}：${row.lastError}`;
        }
        return base;
    }
    return '—';
}

const channels = computed(() => status.value?.channels ?? []);
const accounts = computed(() => status.value?.accounts ?? []);
/** 服务端当前分组口径：'family' 或 'egress'（按渠道族 + 出口代理，默认） */
const egressMode = computed(() => status.value?.groupBy === 'egress');
/** 渠道族个数（egress 模式下 pages 展示「分组 N · 渠道 M」用） */
const familyCount = computed(() => new Set(channels.value.map(row => String(row.family || row.groupKey || ''))).size);
/** 分组展示名：family 模式就是族名；egress 模式追加出口标签 */
function groupLabelOf(row) {
    if (!row) {
        return '';
    }
    const family = String(row.family || row.groupKey || '');
    if (!row.byEgress) {
        return family;
    }
    const label = String(row.egress?.label || row.egress?.key || '出口');
    return `${family} · ${label}`;
}
/** 分组键的展示名（手动巡检进度里的 current 是 groupKey） */
function groupLabelByKey(key) {
    const row = channels.value.find(item => item.groupKey === key);
    return row ? groupLabelOf(row) : String(key || '');
}
/** 出口徽标的悬停说明：协议://host:port（direct / rotate 没有地址） */
function egressTitle(row) {
    const e = row?.egress;
    if (!e) {
        return '';
    }
    if (e.host && Number(e.port) > 0) {
        return `${e.source || 'proxy'}://${e.host}:${e.port}`;
    }
    return e.error || e.label || '';
}
/** 覆盖键：family 模式 = 族键（= groupKey）；egress 模式 = 组键 */
function overrideKeyOf(row) {
    return String(row?.groupKey || row?.family || '');
}
/** 该分组在表单里是否标了「不查余额」（未保存也立即反映到视图；无余额查询方案由服务端直接标记） */
function isSkippedGroup(row) {
    if (row?.skipReason === 'unsupported') {
        return true;
    }
    return overrides.value?.[overrideKeyOf(row)]?.skip === true;
}
/** 账号行是否属于不查余额的分组（按表单视图，未保存也立即标；无余额查询方案按服务端标记） */
function isAccountSkipped(row) {
    if (row?.skipReason === 'unsupported') {
        return true;
    }
    const key = String(row?.groupKey || row?.family || row?.provider || '');
    return overrides.value?.[key]?.skip === true;
}
/** 跳过文案：配置标的不查余额 / 上游没登记余额查询方案 */
function skipTagText(row) {
    return row?.skipReason === 'unsupported' ? '无余额查询方案' : '不查余额';
}
const runProgress = computed(() => status.value?.runProgress ?? {
    active: false,
    total: 0,
    done: 0,
    current: '',
    stopped: '',
    startedAt: 0,
    finishedAt: 0
});
/** 渠道顺位比较：认全站渠道排序表（providerRank；同顺位按名字兜底） */
function byChannelRank(left, right) {
    return providerRank(String(left.family || left.provider || '')) - providerRank(String(right.family || right.provider || ''))
        || String(left.family || '').localeCompare(String(right.family || ''));
}
/** 同渠道多出口时的顺序：直连最前，其余按出口键（host:port）字典序 */
function byEgress(left, right) {
    const leftKey = String(left.egress?.key || '');
    const rightKey = String(right.egress?.key || '');
    if (leftKey === rightKey) {
        return 0;
    }
    if (leftKey === 'direct') {
        return -1;
    }
    if (rightKey === 'direct') {
        return 1;
    }
    return leftKey.localeCompare(rightKey);
}
/** 活跃号卡：按渠道排序表排，同渠道多出口按出口键排；不查余额的分组不进这里 */
const activeChannels = computed(() => channels.value
    .filter(row => Boolean(row.activeAccountId) && !isSkippedGroup(row))
    .sort((left, right) => byChannelRank(left, right) || byEgress(left, right)
        || String(left.groupKey).localeCompare(String(right.groupKey))));
/** 默认轮转卡：只列还有其它号的分组，按渠道排序表排，同渠道多出口按出口键排；不查余额的分组不进这里 */
const defaultChannels = computed(() => channels.value
    .filter(row => Number(row.defaultCount) > 0 && !isSkippedGroup(row))
    .sort((left, right) => byChannelRank(left, right) || byEgress(left, right)
        || String(left.groupKey).localeCompare(String(right.groupKey))));
/** 不查余额的分组：配置里标了 skip 的分组（按渠道排序表排，同渠道多出口按出口键排） */
const skippedChannels = computed(() => channels.value
    .filter(row => isSkippedGroup(row))
    .sort((left, right) => byChannelRank(left, right) || byEgress(left, right)
        || String(left.groupKey).localeCompare(String(right.groupKey))));
/** 不查余额的号数合计（页头读数用） */
const skippedAccountTotal = computed(() => skippedChannels.value
    .reduce((total, row) => total + (Number(row.accountCount) || 0), 0));
/** 默认轮转里的号数合计（页头读数用） */
const defaultAccountTotal = computed(() => defaultChannels.value
    .reduce((total, row) => total + (Number(row.defaultCount) || 0), 0));
/** 账号表「分组」筛选选项：family 模式 = 渠道族；egress 模式 = 族 · 出口 */
const groupOptions = computed(() => {
    const map = new Map();
    for (const row of channels.value) {
        map.set(String(row.groupKey), groupLabelOf(row));
    }
    for (const row of accounts.value) {
        const key = String(row.groupKey || row.family || row.provider || '');
        if (key && !map.has(key)) {
            map.set(key, groupLabelOf(row));
        }
    }
    return [...map.entries()]
        .map(([key, label]) => ({ key, label }))
        .sort((left, right) => left.label.localeCompare(right.label));
});
/** 账号表筛选结果：分组 → 最近查询在前 */
const filteredAccounts = computed(() => {
    const keyword = searchText.value.trim().toLowerCase();
    const list = accounts.value.filter(row => {
        if (familyFilter.value && String(row.groupKey || row.family || row.provider) !== familyFilter.value) {
            return false;
        }
        if (resultFilter.value === 'failed' && !(row.lastAt > 0 && row.lastOk === false)) {
            return false;
        }
        if (resultFilter.value === 'unchecked' && row.lastAt !== 0) {
            return false;
        }
        if (resultFilter.value === 'autoOn' && !row.autoQueryOn) {
            return false;
        }
        if (resultFilter.value === 'active' && !row.active) {
            return false;
        }
        if (resultFilter.value === 'skipped' && !isAccountSkipped(row)) {
            return false;
        }
        if (keyword) {
            const haystack = `${row.name} ${row.provider} ${row.family} ${row.egress?.label || ''} ${row.id}`.toLowerCase();
            if (!haystack.includes(keyword)) {
                return false;
            }
        }
        return true;
    });
    return list.sort((left, right) => byChannelRank(left, right) || byEgress(left, right)
        || String(left.groupKey || left.family).localeCompare(String(right.groupKey || right.family))
        || String(left.name).localeCompare(String(right.name)));
});
/** 两列表：按分组整块分配（同一分组的号不拆到两列），左右行数尽量均衡 */
const accountColumns = computed(() => {
    const groups = [];
    for (const row of filteredAccounts.value) {
        const group = String(row.groupKey || row.family || row.provider || '');
        const last = groups[groups.length - 1];
        if (last && last.group === group) {
            last.rows.push(row);
        } else {
            groups.push({ group, rows: [row] });
        }
    }
    const buckets = [[], []];
    const counts = [0, 0];
    for (const group of groups) {
        const target = counts[0] <= counts[1] ? 0 : 1;
        buckets[target].push(...group.rows);
        counts[target] += group.rows.length;
    }
    return buckets;
});
const hasAccountFilter = computed(() => Boolean(searchText.value.trim() || familyFilter.value || resultFilter.value));
function clearAccountFilters() {
    searchText.value = '';
    familyFilter.value = '';
    resultFilter.value = '';
}

const gatewayWarning = computed(() => (status.value?.gatewayAutoOn ?? 0) > 0);
/** 其中已禁用的号：网关心跳照样查它们，提示里要说清楚 */
const disabledOffenders = computed(() => Number(status.value?.gatewayAutoOnDisabled ?? 0));
const gatewayError = computed(() => (status.value?.gatewayOk === false ? String(status.value?.gatewayError || '未知错误') : ''));
const activeChannelCount = computed(() => activeChannels.value.length);
const paused = computed(() => status.value?.paused === true);
const lastErrorText = computed(() => {
    const current = status.value;
    if (!current || paused.value) {
        return '';
    }
    const message = String(current.lastError || '');
    if (!message || message === gatewayError.value) {
        return '';
    }
    return message;
});

const nextRunText = computed(() => {
    if (runProgress.value.active) {
        return `巡检中 ${runProgress.value.done}/${runProgress.value.total}`;
    }
    if (!status.value?.enabled) {
        return '未启用';
    }
    if (paused.value) {
        return '已暂停';
    }
    if (channels.value.length > 0 && channels.value.every(row => isSkippedGroup(row))) {
        return '全部不查余额';
    }
    const nextAt = Number(status.value?.nextAt) || 0;
    if (!nextAt) {
        return '等待首次巡检';
    }
    return `${fmtClock(nextAt)}（${fmtUntil(nextAt)}）`;
});

/** 一句人话：同一套节拍，两档间隔 */
const plainSummary = computed(() => {
    const f = form.value;
    const idleText = `${f.idleMin}–${f.idleMax} 分钟`;
    const activeText = `${f.activeMin}–${f.activeMax} 秒`;
    const egress = f.groupBy === 'egress';
    return `「活跃号」= 渠道当前在用的那一个号，只有渠道近 5 分钟接过请求或正在处理请求时才算活跃；`
        + `同一套节拍：每个号一个「下次查询时刻」，活跃号在上次查完又有新请求时按 ${activeText} 的短档查，其它号按「默认轮转」${idleText} 轮流查（每号周期 = 间隔 × 号数）；`
        + `渠道正在用时其它号照常到期；任意两次查询之间随机错开 ${f.gapMin}–${f.gapMax} 秒，`
        + (egress
            ? '按「渠道 + 出口代理」分组：同一渠道走不同出口的号各算一组，同组 20 秒内只查一个号。'
            : '同渠道 20 秒内只查一个号（要按出口拆组可在下方「分组方式」切到「按渠道 + 出口」）。')
        + '某分组不查余额：点该分组卡的「单独设置」打开「不查余额」并保存。'
        + '查询失败只影响余额读数刷新、不影响对话选路：失败后下次查询至少隔 5 分钟，连续失败逐次翻倍、最长 60 分钟，查成功一次即恢复正常间隔（手动「立即巡检」可立即唤醒）。';
});

/** 折叠态的一行参数摘要。 */
const configSummary = computed(() => {
    const f = form.value;
    const groupText = f.groupBy === 'egress' ? '按渠道 + 出口' : '按渠道';
    return `分组 ${groupText} · 活跃号 ${f.activeMin}–${f.activeMax} 秒 · 默认轮转 ${f.idleMin}–${f.idleMax} 分 · 全局间隔 ${f.gapMin}–${f.gapMax} 秒 · 查询超时 ${f.timeoutSec} 秒`;
});

const runPercent = computed(() => {
    const p = runProgress.value;
    if (!p.total) {
        return 0;
    }
    return Math.max(0, Math.min(100, Math.round((p.done / p.total) * 100)));
});

const runFinishText = computed(() => {
    const p = runProgress.value;
    if (p.active || !p.finishedAt) {
        return '';
    }
    const unit = egressMode.value ? '分组' : '渠道';
    const stopText = {
        disabled: '（中途被关闭，提前结束）',
        'gateway-auto-on': '（网关自动查询开着，已暂停）',
        accounts: '（读网关账号清单失败）'
    }[p.stopped] ?? '';
    return `上次手动巡检 ${fmtAt(p.startedAt)} 开始：已查 ${p.done}/${p.total} 个${unit}${stopText}`;
});

onMounted(() => {
    ensureIcons().catch(() => {});
    ensureChannelMeta().catch(() => {});
    if (isAccess.value) {
        void pullAccess();
        pullTimer = setInterval(() => {
            if (!stopped) {
                void pullAccess();
            }
        }, PULL_MS);
        nowTimer = setInterval(() => {
            if (!stopped) {
                nowMs.value = Date.now();
            }
        }, NOW_MS);
        return;
    }
    void pull();
    nowTimer = setInterval(() => {
        if (!stopped) {
            nowMs.value = Date.now();
        }
    }, NOW_MS);
    pullTimer = setInterval(() => {
        if (!stopped) {
            void pull({ silent: true });
        }
    }, PULL_MS);
});

onBeforeUnmount(() => {
    stopped = true;
    if (pullTimer) {
        clearInterval(pullTimer);
        pullTimer = null;
    }
    if (nowTimer) {
        clearInterval(nowTimer);
        nowTimer = null;
    }
});
</script>

<template>
    <div v-if="isAccess" class="bp-page">
        <!-- 接入只读模式：版式与 Agent2API 余额巡检一致，数据来自接入层额度快照 -->
        <section class="bp-bar">
            <div class="bp-bar-left">
                <span class="bp-bar-title">余额巡检 · {{ accessLabel }}</span>
                <span class="bp-state-chip is-off"><i class="chip-dot"></i>只读</span>
                <span class="bp-bar-divider"></span>
                <span class="bp-gate-tag is-good"><i class="chip-dot"></i>额度由 Magpie 自己刷新</span>
            </div>
            <div class="bp-bar-right">
                <span class="bp-stat">账号 <b>{{ accessSummary.accounts }}</b></span>
                <span class="bp-stat">可路由 <b>{{ accessSummary.routable }}</b></span>
                <span class="bp-stat">受限 <b>{{ accessSummary.limited }}</b></span>
                <span class="bp-stat">渠道 <b>{{ accessSummary.channels }}</b></span>
                <span class="refresh-note">更新于 {{ fmtClock(accessUpdatedAt) }}</span>
                <button class="btn small" :disabled="accessLoading" @click="pullAccess(false)">刷新</button>
                <button class="btn small" :disabled="accessLoading" title="立即让接入层同步一次账号 / 额度快照，再重读页面" @click="pullAccess(true)">同步</button>
            </div>
        </section>

        <div class="bp-summary">
            Magpie 额度查询节拍由 Magpie 自己排（/v1/magpie/quotas）；Router 只读快照，不驱动 Magpie 查询、不改上限配置。
        </div>

        <div v-if="accessError" class="bp-alert danger">{{ accessError }}</div>

        <section class="bp-card">
            <div class="bp-section-head">
                <span class="bp-section-title">账号额度读数</span>
                <span class="bp-section-sub">逐个账号展示余额 / 额度窗口 / 读取时刻（只读快照）</span>
                <span class="bp-section-count">{{ accessAccounts.length }} 个账号</span>
            </div>
            <div class="bp-table-wrap">
                <table class="bp-table">
                    <colgroup>
                        <col style="width: 22%" />
                        <col style="width: 12%" />
                        <col style="width: 16%" />
                        <col style="width: 14%" />
                        <col style="width: 26%" />
                        <col style="width: 10%" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>账号</th>
                            <th>渠道</th>
                            <th>状态</th>
                            <th>余额</th>
                            <th>额度窗口</th>
                            <th>读取时刻</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="account in accessAccounts" :key="account.id">
                            <td>
                                <span class="bp-acct-name" :title="account.alias || account.name">{{ account.alias || account.name }}</span>
                                <span class="bp-muted"> · {{ account.id.slice(-8) }}</span>
                            </td>
                            <td>{{ account.providerLabel }}</td>
                            <td>
                                <span class="bp-chip" :class="accessStatusCls(account)">{{ accessStatusText(account) }}</span>
                                <div v-if="account.capsDetail" class="bp-muted">{{ account.capsDetail }}</div>
                            </td>
                            <td>{{ accessBalanceText(account) }}</td>
                            <td>
                                <div v-for="line in accessWindows(account)" :key="line.key">
                                    <span class="bp-muted">{{ line.name }}：</span>{{ line.view }}
                                    <span v-if="line.usedPercent !== null" class="bp-muted"> · 已用 {{ line.usedPercent }}%</span>
                                    <span v-if="line.aside" class="bp-muted"> · 明细</span>
                                </div>
                                <span v-if="accessWindows(account).length === 0" class="bp-muted">—</span>
                            </td>
                            <td>{{ fmtClock(Number(account.usage?.at) || 0) }}</td>
                        </tr>
                        <tr v-if="accessAccounts.length === 0">
                            <td colspan="6" class="bp-table-empty">还没有账号额度读数</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </section>
    </div>

    <div v-else class="bp-page">
        <!-- 控制条 -->
        <section class="bp-bar">
            <div class="bp-bar-left">
                <NSwitch v-model:value="form.enabled" :disabled="saving" size="small" />
                <span class="bp-bar-title">Router 余额巡检</span>
                <span class="bp-state-chip" :class="paused ? 'is-danger' : (status?.enabled ? 'is-ok' : 'is-off')">
                    <i class="chip-dot"></i>{{ paused ? '已暂停' : (status?.enabled ? '运行中' : '已关闭') }}
                </span>
                <span v-if="dirty" class="bp-dirty-chip">有未保存改动 · 点保存生效</span>
                <span class="bp-bar-divider"></span>
                <span class="bp-gate-tag" :class="gatewayWarning ? 'is-bad' : 'is-good'">
                    <i class="chip-dot"></i>
                    网关自动查询 {{ gatewayWarning
                        ? `${status?.gatewayAutoOn ?? 0} 个号开着${disabledOffenders ? `（含 ${disabledOffenders} 个已禁用号）` : ''}`
                        : `已全部关闭（${accounts.length} 个号）` }}
                </span>
                <button
                    v-if="gatewayWarning"
                    class="btn small danger-text"
                    :disabled="gating"
                    @click="turnOffGatewayAuto"
                >{{ gating ? '关闭中…' : '关闭网关自动查询' }}</button>
            </div>
            <div class="bp-bar-right">
                <span class="bp-stat">下次巡检 <b :class="{ 'bp-err': paused }">{{ nextRunText }}</b></span>
                <span v-if="egressMode" class="bp-stat">分组 <b>{{ channels.length }}</b></span>
                <span class="bp-stat">渠道 <b>{{ egressMode ? familyCount : channels.length }}</b></span>
                <span class="bp-stat">账号 <b>{{ accounts.length }}</b></span>
                <span v-if="skippedChannels.length" class="bp-stat">不查余额 <b>{{ skippedChannels.length }}</b></span>
                <span class="bp-stat">{{ egressMode ? '有活跃号分组' : '有活跃号渠道' }} <b>{{ activeChannelCount }}</b></span>
                <span class="refresh-note" :title="status?.lastTickAt ? `最近调度：${fmtAt(status.lastTickAt)}` : ''">{{ fmtClock(nowMs) }}</span>
                <button v-if="dirty" class="btn small" :disabled="loading" @click="reloadFromServer">放弃改动</button>
                <button class="btn small" :disabled="loading" @click="pull()">刷新</button>
                <button
                    class="btn small"
                    :disabled="runProgress.active || running || saving || status?.enabled !== true"
                    @click="runNow"
                >{{ runProgress.active ? `巡检中 ${runProgress.done}/${runProgress.total}` : '立即巡检' }}</button>
                <button
                    class="btn small primary"
                    :class="{ 'is-dirty': dirty }"
                    :disabled="saving || !dirty || validationErrors.length > 0"
                    @click="save"
                >{{ saving ? '保存中…' : (dirty ? '保存改动' : '已保存') }}</button>
            </div>
        </section>

        <!-- 人话摘要 -->
        <div class="bp-summary">{{ plainSummary }}</div>

        <div v-if="error" class="bp-alert danger">{{ error }}</div>
        <div v-else-if="notice" class="bp-alert">{{ notice }}</div>

        <div v-if="paused" class="bp-alert danger bp-alert-row">
            <span>巡检已暂停：{{ status?.pauseReason }}。下一拍会自动重试关闭；也可以手动关闭后再等一拍。</span>
            <button
                v-if="gatewayWarning"
                class="btn small danger-text"
                :disabled="gating"
                @click="turnOffGatewayAuto"
            >{{ gating ? '关闭中…' : '关闭网关自动查询' }}</button>
        </div>
        <div v-else-if="form.enabled && gatewayWarning" class="bp-alert danger bp-alert-row">
            <span>网关自动查询还开着 {{ status?.gatewayAutoOn ?? 0 }} 个号：必须先关掉才能启用巡检。</span>
            <button class="btn small danger-text" :disabled="gating" @click="turnOffGatewayAuto">
                {{ gating ? '关闭中…' : '关闭网关自动查询' }}
            </button>
        </div>
        <div v-if="gatewayError" class="bp-alert danger bp-alert-row">
            <span>读网关账号清单失败：{{ gatewayError }}（渠道与账号列表可能为空或过期）</span>
            <button class="btn small" :disabled="loading" @click="pull()">重试读取</button>
        </div>
        <div v-if="lastErrorText" class="bp-alert">最近一次巡检异常：{{ lastErrorText }}</div>

        <!-- 手动巡检进度 -->
        <div v-if="runProgress.active" class="bp-run">
            <div class="bp-run-text">
                立即巡检进行中：已查 <b>{{ runProgress.done }}</b> / {{ runProgress.total }} 个{{ egressMode ? '分组' : '渠道' }}{{ runProgress.current ? ` · 当前：${groupLabelByKey(runProgress.current)}` : '' }}
            </div>
            <div class="bp-run-track"><div class="bp-run-fill" :style="{ width: `${runPercent}%` }"></div></div>
        </div>
        <div v-else-if="runFinishText" class="bp-run-done">{{ runFinishText }}</div>

        <!-- 节拍配置：默认折叠成一行摘要，每项带人话解释 -->
        <section class="bp-card bp-cfg-card">
            <div class="bp-cfg-summary-row">
                <span class="bp-section-title">节拍配置</span>
                <span class="bp-cfg-summary">{{ configSummary }}</span>
                <button class="bp-link-btn" @click="configOpen = !configOpen">
                    {{ configOpen ? '收起' : '展开修改' }}
                </button>
            </div>
            <div v-if="validationErrors.length" class="bp-cfg-errors">
                <div v-for="msg in validationErrors" :key="msg">· {{ msg }}</div>
            </div>
            <div v-if="configOpen" class="bp-cfg-grid">
                <div class="bp-cfg-item">
                    <div class="bp-cfg-label">分组方式</div>
                    <div class="bp-cfg-inputs">
                        <select v-model="form.groupBy" class="bp-select">
                            <option value="family">按渠道</option>
                            <option value="egress">按渠道 + 出口代理</option>
                        </select>
                    </div>
                    <div class="bp-cfg-hint">按渠道 = 同渠道所有号一组（默认）；按渠道 + 出口 = 同一渠道走不同代理出口的号各算一组，20 秒锁与轮转周期都按组算（组数变多、总查询量上升）</div>
                </div>
                <div class="bp-cfg-item">
                    <div class="bp-cfg-label">活跃号间隔 <span class="bp-mini-tag">短档</span></div>
                    <div class="bp-cfg-inputs">
                        <NInputNumber v-model:value="form.activeMin" :min="10" :max="3600" :step="5" size="small" :show-button="false" />
                        <span class="bp-sep">~</span>
                        <NInputNumber v-model:value="form.activeMax" :min="10" :max="3600" :step="5" size="small" :show-button="false" />
                        <span class="bp-unit">秒</span>
                    </div>
                    <div class="bp-cfg-hint">渠道当前在用的那个号，在上次查完又有新请求时按这个间隔再查（最小 10 秒）</div>
                </div>
                <div class="bp-cfg-item">
                    <div class="bp-cfg-label">默认轮转间隔 <span class="bp-mini-tag">其它号</span></div>
                    <div class="bp-cfg-inputs">
                        <NInputNumber v-model:value="form.idleMin" :min="0.5" :max="1440" :step="1" :precision="1" size="small" :show-button="false" />
                        <span class="bp-sep">~</span>
                        <NInputNumber v-model:value="form.idleMax" :min="0.5" :max="1440" :step="1" :precision="1" size="small" :show-button="false" />
                        <span class="bp-unit">分</span>
                    </div>
                    <div class="bp-cfg-hint">非活跃号在渠道队列里轮流查的间隔（自动跳过活跃号）；每号周期 = 间隔 × 非活跃号数</div>
                </div>
                <div class="bp-cfg-item">
                    <div class="bp-cfg-label">全局间隔</div>
                    <div class="bp-cfg-inputs">
                        <NInputNumber v-model:value="form.gapMin" :min="0" :max="600" :step="1" size="small" :show-button="false" />
                        <span class="bp-sep">~</span>
                        <NInputNumber v-model:value="form.gapMax" :min="0" :max="600" :step="1" size="small" :show-button="false" />
                        <span class="bp-unit">秒</span>
                    </div>
                    <div class="bp-cfg-hint">任意两次查询之间至少等这么久（每次查完固定抽一次）；同渠道另有 20 秒渠道锁</div>
                </div>
                <div class="bp-cfg-item">
                    <div class="bp-cfg-label">查询超时</div>
                    <div class="bp-cfg-inputs">
                        <NInputNumber v-model:value="form.timeoutSec" :min="10" :max="300" :step="5" size="small" :show-button="false" />
                        <span class="bp-unit">秒</span>
                    </div>
                    <div class="bp-cfg-hint">单个号查一次余额，最长等多久算失败（失败只记一笔、不重打）</div>
                </div>
            </div>
            <div v-if="configOpen" class="bp-cfg-note">
                区间按「分钟」输入（可填一位小数，6 秒粒度），保存时换成秒存储。
            </div>
        </section>

        <!-- 活跃号巡检：同一套节拍的短档视图 -->
        <section class="bp-card">
            <div class="bp-section-head">
                <span class="bp-section-title">活跃号巡检</span>
                <span class="bp-section-sub">每个{{ egressMode ? '分组' : '渠道' }}当前在用的那一个号；上次查完又有新请求时按短档再查，不占默认轮转队列位置；点「单独设置」可改该{{ egressMode ? '分组' : '渠道' }}的活跃号间隔</span>
                <span class="bp-section-count">{{ activeChannels.length }} 个{{ egressMode ? '分组' : '渠道' }}有活跃号</span>
            </div>
            <div class="bp-ch-grid">
                <div
                    v-for="row in activeChannels"
                    :key="`active-${row.groupKey}`"
                    class="bp-ch is-active"
                    :style="providerTint(row.family)"
                >
                    <div class="bp-ch-line">
                        <ProviderLogo :provider="row.family" :label="row.family" :size="18" :radius="5" />
                        <span class="bp-ch-name" :title="egressTitle(row)">{{ row.family }}</span>
                        <span v-if="row.byEgress" class="bp-ch-egress-tag" :title="egressTitle(row)">{{ row.egress?.label || row.egress?.key || '出口' }}</span>
                        <span class="bp-ch-state is-on">活跃号</span>
                        <span v-if="hasOverride(overrideKeyOf(row), 'active')" class="bp-ch-cover-tag" title="这个分组用了专属的活跃号间隔">已单独设置</span>
                        <button
                            class="bp-link-btn"
                            title="给这个分组单独设置活跃号间隔；默认跟随上方的全局节拍"
                            @click="toggleActiveCover(overrideKeyOf(row))"
                        >
                            {{ expandedActiveFamily === overrideKeyOf(row) ? '收起' : '单独设置' }}
                        </button>
                    </div>

                    <div class="bp-ch-subline">
                        <b class="bp-ch-next-name bp-active-name" :title="row.activeAccountName">{{ row.activeAccountName }}</b>
                        <span class="bp-ch-meta">· {{ row.accountCount }} 个号里的活跃号</span>
                    </div>

                    <div class="bp-ch-subline">
                        <span class="bp-ch-next-label">触发</span>
                        <span v-if="row.activeTrafficPending" class="bp-ch-meta">
                            有请求待刷新<span v-if="row.activeRefreshAt">（{{ fmtUntil(row.activeRefreshAt) }}可查）</span>
                        </span>
                        <span v-else class="bp-ch-meta bp-muted">等渠道接到请求才查（空闲不查）</span>
                    </div>

                    <div class="bp-ch-subline">
                        <span class="bp-ch-meta">活跃号间隔 {{ fmtSecondsRange(row.activeRange) }}</span>
                        <span class="bp-ch-meta">· 有请求才走这一档</span>
                    </div>

                    <div v-if="row.activeLastAt" class="bp-ch-subline">
                        <span class="bp-ch-next-label">上次</span>
                        <span class="bp-ch-meta">{{ fmtAt(row.activeLastAt) }}</span>
                        <span
                            class="bp-ch-meta"
                            :class="row.activeLastOk ? 'bp-ok' : 'bp-err'"
                            :title="row.activeLastOk ? '余额查询成功' : resultTipText(row.activeLastError, row.activeFailStreak)"
                        >{{ resultShortLabel(row.activeLastOk, row.activeFailStreak) }}</span>
                    </div>
                    <div v-else class="bp-ch-subline">
                        <span class="bp-ch-meta bp-muted">上次：还没查过</span>
                    </div>

                    <!-- 活跃号间隔的分组覆盖 -->
                    <div v-if="expandedActiveFamily === overrideKeyOf(row)" class="bp-ch-cover">
                        <div class="bp-cover-row bp-cover-skip-row">
                            <span class="bp-cover-label">不查余额</span>
                            <NSwitch
                                :value="overrides[overrideKeyOf(row)]?.skip === true"
                                size="small"
                                @update:value="(v) => setSkipOverride(overrideKeyOf(row), v)"
                            />
                            <span class="bp-cover-label">开启后这个分组不排期、不查询；保存改动后生效</span>
                        </div>
                        <div class="bp-cover-row">
                            <span class="bp-cover-label">活跃号间隔</span>
                            <NInputNumber
                                :value="overrides[overrideKeyOf(row)]?.activeMin ?? null"
                                :min="10" :max="3600" :show-button="false" size="tiny"
                                :placeholder="`${form.activeMin}–${form.activeMax}`"
                                @update:value="(v) => setOverride(overrideKeyOf(row), 'activeMin', v)"
                            />
                            <span class="bp-sep">~</span>
                            <NInputNumber
                                :value="overrides[overrideKeyOf(row)]?.activeMax ?? null"
                                :min="10" :max="3600" :show-button="false" size="tiny"
                                :placeholder="`${form.activeMin}–${form.activeMax}`"
                                @update:value="(v) => setOverride(overrideKeyOf(row), 'activeMax', v)"
                            />
                            <span class="bp-unit">秒</span>
                            <button
                                v-if="hasOverride(overrideKeyOf(row), 'active')"
                                class="bp-link-btn"
                                @click="clearOverride(overrideKeyOf(row), 'active')"
                            >恢复跟随全局</button>
                        </div>
                        <div class="bp-cover-hint">
                            留空 = 跟随全局（占位里是当前全局值）；要填就两个都填，只填一半保存会被拦下
                        </div>
                    </div>
                </div>
                <div v-if="activeChannels.length === 0" class="bp-empty">
                    当前没有渠道在接单（近 5 分钟无请求）；空闲渠道的号全部走下面的默认轮转
                </div>
            </div>
        </section>

        <!-- 默认轮转：其它号 -->
        <section class="bp-card">
            <div class="bp-section-head">
                <span class="bp-section-title">默认轮转（其它号）</span>
                <span class="bp-section-sub">同一套节拍的长档视图：每个{{ egressMode ? '分组' : '渠道' }}里除活跃号以外的号按各自「下次查询时刻」轮流查；按渠道排序排</span>
                <span class="bp-section-count">{{ defaultChannels.length }} 个{{ egressMode ? '分组' : '渠道' }} · {{ defaultAccountTotal }} 个号</span>
            </div>
            <div class="bp-ch-grid">
                <div
                    v-for="row in defaultChannels"
                    :key="`default-${row.groupKey}`"
                    class="bp-ch"
                    :style="providerTint(row.family)"
                >
                    <div class="bp-ch-line">
                        <ProviderLogo :provider="row.family" :label="row.family" :size="18" :radius="5" />
                        <span class="bp-ch-name" :title="egressTitle(row)">{{ row.family }}</span>
                        <span v-if="row.byEgress" class="bp-ch-egress-tag" :title="egressTitle(row)">{{ row.egress?.label || row.egress?.key || '出口' }}</span>
                        <span class="bp-ch-count">{{ row.defaultCount }} 个号</span>
                        <span v-if="hasOverride(overrideKeyOf(row), 'idle')" class="bp-ch-cover-tag" title="这个分组用了专属的默认轮转间隔">已单独设置</span>
                        <button
                            class="bp-link-btn"
                            title="给这个分组单独设置默认轮转间隔；默认跟随上方的全局节拍"
                            @click="toggleCover(overrideKeyOf(row))"
                        >
                            {{ expandedFamily === overrideKeyOf(row) ? '收起' : '单独设置' }}
                        </button>
                    </div>

                    <div class="bp-ch-subline">
                        <span class="bp-ch-next-label">下一个</span>
                        <b class="bp-ch-next-name" :title="row.nextAccountName || ''">{{ row.nextAccountName || '—' }}</b>
                        <span v-if="row.nextAt" class="bp-ch-meta">{{ fmtUntil(row.nextAt) }}（{{ fmtClock(row.nextAt) }}）</span>
                        <span v-else class="bp-ch-meta">等待首次查询</span>
                    </div>

                    <div v-if="row.lastAt" class="bp-ch-subline">
                        <span class="bp-ch-next-label">上次</span>
                        <span class="bp-ch-meta">{{ fmtAt(row.lastAt) }}</span>
                        <span
                            class="bp-ch-meta"
                            :class="row.lastOk ? 'bp-ok' : 'bp-err'"
                            :title="row.lastOk ? '余额查询成功' : resultTipText(row.lastError, row.failStreak)"
                        >{{ resultShortLabel(row.lastOk, row.failStreak) }}</span>
                    </div>
                    <div v-else class="bp-ch-subline">
                        <span class="bp-ch-meta bp-muted">上次：还没查过</span>
                    </div>

                    <div class="bp-ch-subline">
                        <span class="bp-ch-meta">默认轮转间隔 {{ fmtMinutesRange(row.range) }}</span>
                        <span class="bp-ch-meta">· 每号约 {{ fmtCycle(row.cycleRangeSec) }} 轮一次</span>
                    </div>

                    <!-- 默认轮转间隔的覆盖（活跃号间隔在上一段卡片的「单独设置」里） -->
                    <div v-if="expandedFamily === overrideKeyOf(row)" class="bp-ch-cover">
                        <div class="bp-cover-row bp-cover-skip-row">
                            <span class="bp-cover-label">不查余额</span>
                            <NSwitch
                                :value="overrides[overrideKeyOf(row)]?.skip === true"
                                size="small"
                                @update:value="(v) => setSkipOverride(overrideKeyOf(row), v)"
                            />
                            <span class="bp-cover-label">开启后这个分组不排期、不查询；保存改动后生效</span>
                        </div>
                        <div class="bp-cover-row">
                            <span class="bp-cover-label">默认轮转间隔</span>
                            <NInputNumber
                                :value="overrides[overrideKeyOf(row)]?.idleMin ?? null"
                                :min="0.5" :max="1440" :show-button="false" :precision="1" size="tiny"
                                :placeholder="`${form.idleMin}–${form.idleMax}`"
                                @update:value="(v) => setOverride(overrideKeyOf(row), 'idleMin', v)"
                            />
                            <span class="bp-sep">~</span>
                            <NInputNumber
                                :value="overrides[overrideKeyOf(row)]?.idleMax ?? null"
                                :min="0.5" :max="1440" :show-button="false" :precision="1" size="tiny"
                                :placeholder="`${form.idleMin}–${form.idleMax}`"
                                @update:value="(v) => setOverride(overrideKeyOf(row), 'idleMax', v)"
                            />
                            <span class="bp-unit">分</span>
                            <button
                                v-if="hasOverride(overrideKeyOf(row), 'idle')"
                                class="bp-link-btn"
                                @click="clearOverride(overrideKeyOf(row), 'idle')"
                            >恢复跟随全局</button>
                        </div>
                        <div class="bp-cover-hint">
                            留空 = 跟随全局（占位里是当前全局值）；要填就两个都填，只填一半保存会被拦下
                        </div>
                    </div>
                </div>
                <div v-if="defaultChannels.length === 0" class="bp-empty">
                    没有需要默认轮转的其它号（各{{ egressMode ? '分组' : '渠道' }}只剩活跃号）
                </div>
            </div>
        </section>

        <!-- 不查余额的分组：配置里标了 skip 或没有余额查询方案的分组不排期、不查询 -->
        <section v-if="skippedChannels.length > 0" class="bp-card">
            <div class="bp-section-head">
                <span class="bp-section-title">不查余额的分组</span>
                <span class="bp-section-sub">配置里标了「不查余额」，或上游没有登记余额查询方案的分组：不排期、不查询，也不占「立即巡检」名额；配置跳过的点「恢复查询」并保存后重新排队</span>
                <span class="bp-section-count">{{ skippedChannels.length }} 个{{ egressMode ? '分组' : '渠道' }} · {{ skippedAccountTotal }} 个号</span>
            </div>
            <div class="bp-ch-grid">
                <div
                    v-for="row in skippedChannels"
                    :key="`skip-${row.groupKey}`"
                    class="bp-ch is-skipped"
                    :style="providerTint(row.family)"
                >
                    <div class="bp-ch-line">
                        <ProviderLogo :provider="row.family" :label="row.family" :size="18" :radius="5" />
                        <span class="bp-ch-name" :title="egressTitle(row)">{{ row.family }}</span>
                        <span v-if="row.byEgress" class="bp-ch-egress-tag" :title="egressTitle(row)">{{ row.egress?.label || row.egress?.key || '出口' }}</span>
                        <span class="bp-ch-count">{{ row.accountCount }} 个号</span>
                        <span
                            class="bp-ch-cover-tag is-skip"
                            :title="row.skipReason === 'unsupported' ? '该渠道没有登记余额查询方案，查了必失败，巡检自动跳过' : '配置里标了「不查余额」'"
                        >{{ skipTagText(row) }}</span>
                        <button
                            v-if="row.skipReason !== 'unsupported'"
                            class="bp-link-btn"
                            title="恢复后按该分组的节拍重新排队；保存改动后生效"
                            @click="setSkipOverride(overrideKeyOf(row), false)"
                        >恢复查询</button>
                    </div>
                    <div v-if="row.lastAt" class="bp-ch-subline">
                        <span class="bp-ch-next-label">上次</span>
                        <span class="bp-ch-meta">{{ fmtAt(row.lastAt) }}</span>
                        <span
                            class="bp-ch-meta"
                            :class="row.lastOk ? 'bp-ok' : 'bp-err'"
                            :title="row.lastOk ? '余额查询成功' : resultTipText(row.lastError, row.failStreak)"
                        >{{ resultShortLabel(row.lastOk, row.failStreak) }}</span>
                    </div>
                    <div v-else class="bp-ch-subline">
                        <span class="bp-ch-meta bp-muted">上次：还没查过</span>
                    </div>
                    <div class="bp-ch-subline">
                        <span class="bp-ch-meta bp-muted">{{ row.skipReason === 'unsupported' ? '上游没有登记余额查询方案，不排期、不查询' : '不排期、不查询；历史查询结果保留' }}</span>
                    </div>
                </div>
            </div>
        </section>

        <!-- 账号最近查询 -->
        <section class="bp-card">
            <div class="bp-section-head">
                <span class="bp-section-title">账号最近查询</span>
                <span class="bp-section-sub">每个号上次被巡检的时间与结果（按{{ egressMode ? '分组' : '渠道' }}分组，最近查询在前）</span>
                <span class="bp-section-count">
                    {{ hasAccountFilter ? `${filteredAccounts.length} / ${accounts.length}` : accounts.length }} 个号
                </span>
            </div>
            <div class="bp-acct-toolbar">
                <input
                    v-model="searchText"
                    class="bp-input"
                    type="text"
                    placeholder="搜索账号名 / 渠道 / 出口 / ID"
                />
                <select v-model="familyFilter" class="bp-select">
                    <option value="">{{ egressMode ? '全部分组' : '全部渠道' }}</option>
                    <option v-for="opt in groupOptions" :key="opt.key" :value="opt.key">{{ opt.label }}</option>
                </select>
                <select v-model="resultFilter" class="bp-select">
                    <option value="">全部结果</option>
                    <option value="active">只看活跃号</option>
                    <option value="failed">只看失败</option>
                    <option value="unchecked">只看未查过</option>
                    <option value="skipped">只看不查余额</option>
                    <option value="autoOn">网关自动查询开着</option>
                </select>
                <button v-if="hasAccountFilter" class="bp-link-btn bp-clear-filter" @click="clearAccountFilters">清空筛选</button>
            </div>
            <div v-if="filteredAccounts.length === 0" class="bp-table-empty">
                {{ accounts.length === 0 ? '暂无账号（或网关账号清单没读到）' : '没有符合筛选条件的账号' }}
            </div>
            <div v-else class="bp-acct-cols">
                <div v-for="(column, columnIndex) in accountColumns" :key="columnIndex" class="bp-table-wrap">
                    <table class="bp-table">
                        <thead>
                            <tr>
                                <th class="col-account">账号</th>
                                <th class="col-provider">渠道</th>
                                <th class="col-time">上次查询</th>
                                <th class="col-next">下次查询</th>
                                <th class="col-result">结果</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in column" :key="row.id">
                                <td class="bp-cell-strong">
                                    <span class="bp-acct-name" :title="row.id">{{ row.name }}</span>
                                    <span v-if="row.active" class="bp-tag is-active">活跃号</span>
                                    <span v-if="isAccountSkipped(row)" class="bp-tag is-skip">{{ skipTagText(row) }}</span>
                                    <span v-if="row.autoQueryOn" class="bp-tag is-bad">网关自动查询开着</span>
                                </td>
                                <td>
                                    <span class="bp-provider" :title="egressTitle(row)">
                                        <ProviderLogo :provider="row.provider" :label="row.provider" :size="14" :radius="4" />
                                        {{ row.provider }}
                                    </span>
                                    <span v-if="egressMode" class="bp-ch-egress-tag" :title="egressTitle(row)">{{ row.egress?.label || row.egress?.key || '出口' }}</span>
                                </td>
                                <td>
                                    <template v-if="row.lastAt">
                                        <span>{{ fmtAt(row.lastAt) }}</span>
                                        <span class="bp-ago">{{ fmtAgo(row.lastAt) }}</span>
                                    </template>
                                    <span v-else class="bp-muted">—</span>
                                </td>
                                <td>
                                    <template v-if="!isAccountSkipped(row) && row.dueAt">
                                        <span>{{ fmtUntil(row.dueAt) }}</span>
                                    </template>
                                    <span v-else class="bp-muted">—</span>
                                </td>
                                <td>
                                    <span
                                        v-if="isAccountSkipped(row)"
                                        class="bp-muted"
                                    >{{ skipTagText(row) }}</span>
                                    <span
                                        v-else-if="!row.lastAt"
                                        class="bp-muted"
                                    >未查过</span>
                                    <span
                                        v-else-if="row.lastOk === true"
                                        class="bp-ok"
                                    >成功</span>
                                    <span
                                        v-else-if="row.lastOk === false"
                                        class="bp-err bp-result-ellipsis"
                                        :title="resultTipText(row.lastError, row.failStreak)"
                                    >{{ accountResultText(row) }}</span>
                                    <span v-else class="bp-muted">—</span>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>
        </section>
    </div>
</template>

<style scoped>
.bp-page {
    --bp-border: #e4e9f3;
    --bp-muted: var(--text-muted, #6b7280);
    display: flex;
    flex-direction: column;
    gap: 10px;
}

/* ── 控制条 ───────────────────────────────────────────── */
.bp-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    background: linear-gradient(180deg, #ffffff 0%, #fbfcff 100%);
    border: 1px solid var(--bp-border);
    border-radius: var(--radius-sm, 10px);
    box-shadow: 0 1px 2px rgba(16, 24, 40, 0.04);
    padding: 7px 12px;
}

.bp-bar-left,
.bp-bar-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.bp-bar-title {
    font-size: 13px;
    font-weight: 600;
    color: #111827;
}

.bp-bar-divider {
    width: 1px;
    height: 14px;
    background: #dbe2f0;
}

.bp-state-chip,
.bp-gate-tag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1px 8px;
    border-radius: 999px;
    font-size: 11px;
    border: 1px solid transparent;
    white-space: nowrap;
}

.bp-state-chip {
    font-weight: 600;
}

.bp-state-chip .chip-dot,
.bp-gate-tag .chip-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
}

.bp-state-chip.is-ok {
    color: #15803d;
    background: #ecfdf3;
    border-color: #bbf7d0;
}

.bp-state-chip.is-off {
    color: #6b7280;
    background: #f3f4f6;
    border-color: #e5e7eb;
}

.bp-state-chip.is-danger {
    color: #b91c1c;
    background: #fef2f2;
    border-color: #fecaca;
}

.bp-gate-tag.is-good {
    color: #15803d;
    background: #f0fdf4;
    border-color: #bbf7d0;
}

.bp-gate-tag.is-bad {
    color: #b91c1c;
    background: #fef2f2;
    border-color: #fecaca;
}

.bp-dirty-chip {
    display: inline-flex;
    align-items: center;
    padding: 1px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    color: #92400e;
    background: #fffbeb;
    border: 1px solid #fde68a;
    white-space: nowrap;
}

.bp-stat {
    font-size: 12px;
    color: var(--bp-muted);
    white-space: nowrap;
}

.bp-stat b {
    color: #111827;
    font-weight: 600;
    margin-left: 2px;
}

.btn.primary.is-dirty {
    box-shadow: 0 0 0 2px rgba(59, 91, 219, 0.22);
}

/* ── 摘要条 ───────────────────────────────────────────── */
.bp-summary {
    padding: 6px 10px;
    border-radius: var(--radius-sm, 8px);
    background: #f5f8ff;
    border: 1px solid #e0e8fb;
    color: #374151;
    font-size: 12px;
    line-height: 1.6;
}

/* ── 提示条 ───────────────────────────────────────────── */
.bp-alert {
    padding: 6px 10px;
    border: 1px solid #fde68a;
    border-radius: var(--radius-sm, 8px);
    background: var(--warn-soft, #fffbeb);
    color: #92400e;
    font-size: 12px;
}

.bp-alert.danger {
    border-color: #fecaca;
    background: var(--danger-soft, #fef2f2);
    color: var(--danger, #b91c1c);
}

.bp-alert-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
}

/* ── 手动巡检进度 ─────────────────────────────────────── */
.bp-run {
    padding: 7px 10px;
    border: 1px solid #bfdbfe;
    border-radius: var(--radius-sm, 8px);
    background: #eff6ff;
    color: #1e40af;
    font-size: 12px;
    display: flex;
    flex-direction: column;
    gap: 5px;
}

.bp-run-track {
    height: 4px;
    border-radius: 999px;
    background: #dbeafe;
    overflow: hidden;
}

.bp-run-fill {
    height: 100%;
    background: #3b82f6;
    transition: width 0.3s ease;
}

.bp-run-done {
    font-size: 12px;
    color: var(--bp-muted);
    padding: 0 2px;
}

/* ── 卡片 ─────────────────────────────────────────────── */
.bp-card {
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 46%, #fafbfe 100%);
    border: 1px solid var(--bp-border);
    border-radius: var(--radius, 12px);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 14px 28px -26px rgba(30, 41, 89, 0.26);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.bp-section-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.bp-section-title {
    font-size: 13px;
    font-weight: 600;
    color: #111827;
    white-space: nowrap;
}

.bp-section-sub {
    font-size: 12px;
    color: var(--bp-muted);
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bp-section-count {
    font-size: 12px;
    color: var(--bp-muted);
    white-space: nowrap;
}

/* ── 节拍配置 ─────────────────────────────────────────── */
.bp-cfg-card {
    gap: 6px;
}

.bp-cfg-summary-row {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
}

.bp-cfg-summary {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    color: var(--bp-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bp-cfg-errors {
    font-size: 12px;
    color: var(--danger, #b91c1c);
    background: #fef2f2;
    border: 1px solid #fecaca;
    border-radius: 8px;
    padding: 5px 9px;
    line-height: 1.6;
}

.bp-cfg-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 10px 14px;
}

.bp-cfg-item {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.bp-cfg-label {
    font-size: 12px;
    font-weight: 600;
    color: #374151;
    white-space: nowrap;
}

.bp-cfg-inputs {
    display: flex;
    align-items: center;
    gap: 4px;
}

.bp-cfg-inputs :deep(.n-input-number) {
    width: 92px;
}

.bp-cfg-hint {
    font-size: 11px;
    color: var(--bp-muted);
    line-height: 1.5;
}

.bp-sep {
    color: var(--bp-muted);
    font-size: 12px;
}

.bp-unit {
    font-size: 12px;
    color: var(--bp-muted);
}

.bp-mini-tag {
    display: inline-block;
    font-size: 10px;
    padding: 0 5px;
    border-radius: 999px;
    border: 1px solid #e5e7eb;
    background: #f3f4f6;
    color: #6b7280;
    font-weight: 500;
}

.bp-mini-tag.is-info {
    border-color: #bfdbfe;
    background: #eff6ff;
    color: #1d4ed8;
}

.bp-cfg-note {
    font-size: 11px;
    color: var(--bp-muted);
    border-top: 1px dashed #e5e9f2;
    padding-top: 6px;
}

/* ── 渠道网格 ─────────────────────────────────────────── */
.bp-ch-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px;
}

.bp-ch {
    border: 1px solid var(--bp-border);
    border-radius: 9px;
    background: #ffffff;
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.bp-ch:hover {
    border-color: #cfd8ea;
    box-shadow: 0 1px 5px rgba(30, 41, 89, 0.05);
}

.bp-ch.is-active {
    background: linear-gradient(180deg, #ffffff 0%, #f5faff 100%);
    border-color: #c7d8ff;
}

.bp-ch.is-skipped {
    background: #fbfcfe;
    border-style: dashed;
}

.bp-ch-line {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
}

.bp-ch-name {
    font-size: 12px;
    font-weight: 600;
    color: #111827;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bp-ch-count {
    font-size: 11px;
    color: var(--bp-muted);
    flex: none;
}

.bp-ch-state {
    font-size: 10px;
    padding: 0 5px;
    border-radius: 999px;
    line-height: 15px;
    flex: none;
}

.bp-ch-state.is-on {
    color: #15803d;
    background: #ecfdf3;
}

.bp-ch-state.is-idle {
    color: #6b7280;
    background: #f3f4f6;
}

.bp-ch-cover-tag {
    font-size: 10px;
    padding: 0 5px;
    border-radius: 999px;
    line-height: 15px;
    color: #1d4ed8;
    background: #eff6ff;
    flex: none;
}

.bp-ch-cover-tag.is-skip {
    color: #92400e;
    background: #fffbeb;
}

.bp-ch-egress-tag {
    font-size: 10px;
    padding: 0 5px;
    border-radius: 999px;
    line-height: 15px;
    color: #475569;
    background: #f1f5f9;
    border: 1px solid #e2e8f0;
    flex: none;
    max-width: 120px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bp-link-btn {
    margin-left: auto;
    border: none;
    background: none;
    color: #3b5bdb;
    font-size: 11px;
    padding: 0 2px;
    cursor: pointer;
    flex: none;
}

.bp-link-btn:hover {
    text-decoration: underline;
}

.bp-ch-subline {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    font-size: 12px;
    color: #6b7280;
    gap: 0 6px;
    line-height: 17px;
}

.bp-ch-next-label {
    color: var(--bp-muted);
    font-size: 11px;
    flex: none;
}

.bp-ch-next-name {
    color: #1f2937;
    font-weight: 600;
    max-width: 120px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 活跃号卡里的账号名：比其它读数大一号，一眼看到是谁 */
.bp-active-name {
    font-size: 14px;
    max-width: 200px;
}

.bp-ch-meta {
    white-space: nowrap;
}

.bp-ch-cover {
    border-top: 1px dashed #e5e9f2;
    margin-top: 3px;
    padding-top: 5px;
}

.bp-cover-row {
    display: flex;
    align-items: center;
    gap: 3px;
    flex-wrap: wrap;
}

.bp-cover-skip-row {
    margin-bottom: 4px;
}

.bp-cover-row :deep(.n-input-number) {
    width: 64px;
}

.bp-cover-label {
    font-size: 11px;
    color: var(--bp-muted);
}

.bp-cover-hint {
    font-size: 11px;
    color: var(--bp-muted);
    margin-top: 3px;
    line-height: 1.5;
}

.bp-empty {
    grid-column: 1 / -1;
    text-align: center;
    color: var(--bp-muted);
    padding: 14px 0;
    font-size: 12px;
}

/* ── 账号表 ───────────────────────────────────────────── */
.bp-acct-toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.bp-input,
.bp-select {
    height: 26px;
    border: 1px solid #dbe2f0;
    border-radius: 6px;
    background: #ffffff;
    color: #1f2937;
    font-size: 12px;
    padding: 0 8px;
    outline: none;
}

.bp-input {
    width: 220px;
}

.bp-input:focus,
.bp-select:focus {
    border-color: #93b4ff;
    box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.12);
}

.bp-clear-filter {
    margin-left: 0;
    font-size: 12px;
}

.bp-acct-cols {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
}

.bp-table-empty {
    text-align: center;
    color: var(--bp-muted);
    padding: 16px 0;
    font-size: 12px;
    border: 1px dashed #e5e9f2;
    border-radius: 8px;
}

.bp-table-wrap {
    border: 1px solid #eef1f6;
    border-radius: 8px;
    overflow: hidden;
    min-width: 0;
}

.bp-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
    table-layout: fixed;
}

.bp-table th,
.bp-table td {
    padding: 4px 8px;
    text-align: left;
    border-bottom: 1px solid #f1f4f9;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.bp-table th {
    background: #f8faff;
    font-size: 11px;
    font-weight: 600;
    color: var(--bp-muted);
}

.bp-table .col-account {
    width: 30%;
}

.bp-table .col-provider {
    width: 20%;
}

.bp-table .col-time {
    width: 17%;
}

.bp-table .col-next {
    width: 15%;
}

.bp-table .col-result {
    width: 18%;
}

.bp-table tbody tr:hover {
    background: #f8faff;
}

.bp-cell-strong {
    font-weight: 600;
    color: #111827;
}

.bp-acct-name {
    margin-right: 6px;
}

.bp-ago {
    margin-left: 6px;
    color: var(--bp-muted);
    font-size: 11px;
}

.bp-provider {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}

.bp-result-ellipsis {
    display: inline-block;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    vertical-align: bottom;
}

.bp-tag {
    font-size: 10px;
    padding: 0 5px;
    border-radius: 999px;
    line-height: 15px;
}

.bp-tag.is-bad {
    color: #b91c1c;
    background: #fef2f2;
}

.bp-tag.is-active {
    color: #1d4ed8;
    background: #eff6ff;
}

.bp-tag.is-skip {
    color: #92400e;
    background: #fffbeb;
}

.bp-muted {
    color: var(--bp-muted);
}

.bp-ok {
    color: #15803d;
}

.bp-err {
    color: var(--danger, #b91c1c);
}

.bp-empty-cell {
    text-align: center;
    color: var(--bp-muted);
    padding: 12px 0;
    font-size: 12px;
}

/* ── 窄屏 ─────────────────────────────────────────────── */
@media (max-width: 1500px) {
    .bp-ch-grid {
        grid-template-columns: repeat(3, minmax(0, 1fr));
    }
}

@media (max-width: 1200px) {
    .bp-cfg-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .bp-ch-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .bp-acct-cols {
        grid-template-columns: minmax(0, 1fr);
    }
}
</style>
