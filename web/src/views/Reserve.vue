<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInputNumber, NSwitch } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import { maskAccount, maskAccountName, maskOn } from '../mask.js';
import { providerTint } from '../providerTint.js';
import { fetchReserveStatus, runReserveRotate, saveReserveConfig, resetReserveThresholds, restoreReserveDefaults } from '../api.js';
import { fmtClock, fmtAmount } from '../format.js';

/**
 * 保留积分页：按渠道配「余额低于多少就跳过」，每天自动轮换成一个新值写回网关。
 *
 * 页面回答四件事：
 *   ① 开关与时刻 —— 总开关、每天几点轮换、今天跑没跑、正在跑没有；
 *   ② 每个渠道的区间 —— min / max（单位跟该渠道余额读数一致）、账号数、当前余额范围；
 *   ③ 今天实际会写成什么 —— 不写网关就能预览（后端按日期播种算好），以及按当前余额预计跳过几个号；
 *   ④ 最近一轮逐号结果 —— 写入 / 已一致 / 未改动 / 失败，失败带原因。
 *
 * 刻意不做的事：不在页面里直接算阈值（算法只有后端一份，页面只做预览与保存），
 * 也不在页面里拼 PATCH 请求（写网关只走任务的逐号串行通道）。
 */
// 空闲时 60 秒刷一次就够了：状态全是内存快照，余额快照本身也是后台任务 15 秒拉一次；
// 轮换进行中才需要跟紧（逐号结果一条条落），切 5 秒。
const REFRESH_IDLE_MS = 60000;
const REFRESH_RUNNING_MS = 5000;

const loading = ref(false);
const saving = ref(false);
const rotating = ref(false);
const error = ref('');
const notice = ref('');
const status = ref(null);
const revision = ref(null);
const nowMs = ref(Date.now());

/** 表单：开关 + 轮换时刻；渠道区间单独放 providerEdits（键 = 渠道 id）。 */
const form = ref({ enabled: false, dailyAt: '04:10' });
const providerEdits = ref({});
/** 上次装载的快照（脏检查用） */
const snapshot = ref('');
/** 折叠状态：按 provider 记，独立于接口快照，轮询不会把用户折叠的卡弹开 */
const collapsed = ref(new Set());
let timer = null;
/** 页面已卸载：异步拉取回来不再排下一次 */
let stopped = false;

/** 表单快照：脏检查只比「实际会被保存的形状」（空行 = 不配，不参与比较）。 */
function normalizedPayload() {
    const providers = {};
    for (const [provider, value] of Object.entries(providerEdits.value)) {
        const min = value?.min;
        const max = value?.max;
        const hasMin = min !== null && min !== undefined && min !== '';
        const hasMax = max !== null && max !== undefined && max !== '';
        if (!hasMin || !hasMax) {
            continue;
        }
        providers[provider] = { min: Number(min), max: Number(max) };
    }
    return {
        enabled: form.value.enabled === true,
        dailyAt: String(form.value.dailyAt ?? '').trim(),
        providers
    };
}

/** 用接口返回的配置重建表单（只在没有未保存修改时调用）。 */
function applyConfig(payload) {
    const conf = payload?.config ?? {};
    form.value = {
        enabled: conf.enabled === true,
        dailyAt: typeof conf.dailyAt === 'string' ? conf.dailyAt : '04:10'
    };
    const next = {};
    for (const row of payload?.providers ?? []) {
        const rule = conf.providers?.[row.provider] ?? null;
        next[row.provider] = {
            min: rule ? Number(rule.min) : null,
            max: rule ? Number(rule.max) : null
        };
    }
    providerEdits.value = next;
    snapshot.value = JSON.stringify(normalizedPayload());
}

/** 有未保存修改吗？ */
const dirty = computed(() => snapshot.value !== '' && JSON.stringify(normalizedPayload()) !== snapshot.value);

/** 补齐渠道行：接口里新出现的渠道先给空编辑态（不影响脏检查 —— 空行不参与比较）。 */
function ensureRows(payload) {
    for (const row of payload?.providers ?? []) {
        if (!(row.provider in providerEdits.value)) {
            providerEdits.value[row.provider] = { min: null, max: null };
        }
    }
}

/** 重排下一次刷新：先清掉旧定时，再按当前状态选间隔（轮换中 5 秒跟紧，空闲 60 秒）。 */
function scheduleNext() {
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
    if (stopped) {
        return;
    }
    const runningNow = status.value?.running === true || rotating.value === true;
    timer = setTimeout(pull, runningNow ? REFRESH_RUNNING_MS : REFRESH_IDLE_MS);
}

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchReserveStatus();
        status.value = payload;
        nowMs.value = Date.now();
        // 后台轮换跑完了就把按钮状态放回来
        if (rotating.value && payload?.running !== true) {
            rotating.value = false;
        }
        // 版本号每次都刷新（保存走同一套乐观锁）；表单只在没改动时跟随重载
        revision.value = payload?.db?.revision ?? null;
        if (!dirty.value) {
            applyConfig(payload);
        } else {
            ensureRows(payload);
        }
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
        // 每次拉完（含手动刷新 / 保存 / 轮换后的那次）都按最新状态重排下一次
        scheduleNext();
    }
}

/** 今日逐号结果合计：顶部数字概览与渠道卡小计同源，口径不会打架。 */
const todayCounts = computed(() => {
    const items = Array.isArray(status.value?.today?.items) ? status.value.today.items : [];
    return countResults(items);
});

/** 今天这一轮的状态：日期 + 已轮换 / 未轮换 + 上次完成时刻。 */
const todayState = computed(() => {
    const today = status.value?.today;
    if (!today) {
        return { label: '今天', text: '—', cls: 'muted', note: '' };
    }
    // 今天还没跑时，进度文件里留的是上一轮的日期：标成「上一轮」，不写成「今天」
    const hasRun = Boolean(today.date) && today.finishedAt > 0;
    return {
        label: today.doneToday ? `今天 ${today.date}` : (hasRun ? `上一轮 ${today.date}` : '今天'),
        text: today.doneToday ? '已轮换' : '未轮换',
        cls: today.doneToday ? 'ok' : 'muted',
        note: hasRun ? `上次 ${fmtClock(today.finishedAt)}` : '等待今天第一轮'
    };
});

/** 每个渠道的结果小计：写入 / 已一致 / 未改动 / 失败。 */
function countResults(items) {
    const counts = { done: 0, unchanged: 0, skipped: 0, failed: 0 };
    for (const item of items) {
        if (item.status in counts) {
            counts[item.status] += 1;
        }
    }
    return counts;
}

/**
 * 渠道卡：一卡一个渠道，把「区间配置」和「今天逐号结果」并在同一张卡里。
 * 结果按 provider 归组；结果里有、渠道表里没有的（跑完后账号被移除）也补一张卡，不静默丢。
 */
const channelCards = computed(() => {
    const items = status.value?.today?.items ?? [];
    const byProvider = new Map();
    for (const item of items) {
        const provider = String(item.provider ?? '');
        if (!byProvider.has(provider)) {
            byProvider.set(provider, []);
        }
        byProvider.get(provider).push(item);
    }
    const cards = (status.value?.providers ?? []).map(row => {
        const list = byProvider.get(row.provider) ?? [];
        return { ...row, items: list, counts: countResults(list) };
    });
    const known = new Set(cards.map(card => card.provider));
    for (const [provider, list] of byProvider) {
        if (known.has(provider)) {
            continue;
        }
        cards.push({
            provider,
            label: provider,
            rank: null,
            accountCount: 0,
            units: [],
            balanceMin: null,
            balanceMax: null,
            rule: null,
            thresholds: null,
            willSkip: 0,
            items: list,
            counts: countResults(list)
        });
    }
    return cards;
});

/** 点卡头折叠 / 展开一个渠道。 */
function toggleChannel(provider) {
    const next = new Set(collapsed.value);
    if (next.has(provider)) {
        next.delete(provider);
    } else {
        next.add(provider);
    }
    collapsed.value = next;
}

/** 所有渠道都折叠了吗？决定工具栏按钮是「折叠全部」还是「展开全部」。 */
const allCollapsed = computed(() => {
    const rows = channelCards.value;
    return rows.length > 0 && rows.every(row => collapsed.value.has(row.provider));
});

/** 一键折叠 / 展开全部渠道。 */
function toggleAll() {
    if (allCollapsed.value) {
        collapsed.value = new Set();
        return;
    }
    collapsed.value = new Set(channelCards.value.map(row => row.provider));
}

const STATUS_TEXT = {
    done: '已写入',
    unchanged: '已一致',
    // 「未改动」= 这个号没动（余额自动禁用规则）；与卡头「预计跳过」不是一回事
    skipped: '未改动',
    failed: '失败'
};
const STATUS_CLASS = {
    done: 'ok',
    unchanged: 'info',
    skipped: 'warn',
    failed: 'danger'
};

/** 渠道行：单位 / 余额范围拼成人话。 */
function rangeText(row) {
    if (row.balanceMin === null || row.balanceMax === null) {
        return '无读数';
    }
    const unit = (row.units ?? []).join('/');
    if (row.balanceMin === row.balanceMax) {
        return `${row.balanceMin}${unit}`;
    }
    return `${row.balanceMin} ~ ${row.balanceMax}${unit}`;
}

/** 今天实际阈值：几个不同值 + 档数。 */
function thresholdText(row) {
    if (!row.thresholds) {
        return '—';
    }
    const values = row.thresholds;
    if (values.length === 1) {
        return String(values[0]);
    }
    return `${values[0]} ~ ${values[values.length - 1]}（${values.length} 档）`;
}

/** 今日阈值区间（带单位）：区间编辑条右侧的实时预览用。 */
function thresholdRangeText(row) {
    if (!row.thresholds || row.thresholds.length === 0) {
        return '—';
    }
    const unit = (row.units ?? []).length === 1 ? ` ${row.units[0]}` : '';
    if (row.thresholds.length === 1) {
        return `${row.thresholds[0]}${unit}`;
    }
    return `${row.thresholds[0]} ~ ${row.thresholds[row.thresholds.length - 1]}${unit}`;
}

/**
 * 说明列：只写「这次真发生了什么」。
 * - 已一致：不重复写「已经一致，未写」（结果列已经说明），留空让表格安静；
 * - 写入：给「原 20 → 15」，一眼看出改了什么；
 * - 未改动 / 失败：原样保留后端说明。
 */
function noteText(item) {
    if (item.status === 'unchanged') {
        return '';
    }
    if (item.message) {
        return item.message;
    }
    if (item.status === 'done' && item.previous !== undefined && item.previous !== null) {
        return `原 ${item.previous} → ${item.threshold}`;
    }
    if (item.previous !== undefined && item.previous !== null) {
        return `原阈值 ${item.previous}`;
    }
    return '';
}

/** 说明列的悬浮提示：表格里省略或留空时，仍能看到后端原文。 */
function noteTitle(item) {
    if (item.message) {
        return item.message;
    }
    return noteText(item);
}

/** 逐号余额：不限 / 读数 + 单位 / 没读数；与「预计跳过」用同一份余额快照。 */
function balanceText(item) {
    const balance = item.balance;
    if (!balance) {
        return '—';
    }
    if (balance.unlimited === true) {
        return '不限';
    }
    const remaining = Number(balance.remaining);
    if (balance.remaining === null || balance.remaining === undefined || !Number.isFinite(remaining)) {
        return '—';
    }
    return `${fmtAmount(remaining)}${balance.unit ? ` ${balance.unit}` : ''}`;
}

/** 这个号今天会不会被网关跳过：余额低于本轮写入的阈值（纯展示，与后端 willSkip 同口径）。 */
function isBelowThreshold(item) {
    const balance = item.balance;
    if (!balance || balance.unlimited === true) {
        return false;
    }
    if (balance.remaining === null || balance.remaining === undefined) {
        return false;
    }
    const remaining = Number(balance.remaining);
    const threshold = Number(item.threshold);
    if (!Number.isFinite(remaining) || !Number.isFinite(threshold)) {
        return false;
    }
    return remaining < threshold;
}

/** 保存：把表单拼回 gatewayReserve，整块交给后端（版本锁 + 归一化）。 */
async function save() {
    if (saving.value) {
        return;
    }
    error.value = '';
    notice.value = '';
    const payload = normalizedPayload();
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(payload.dailyAt)) {
        error.value = '轮换时刻要写成 HH:MM（例如 04:10）';
        return;
    }
    for (const [provider, value] of Object.entries(providerEdits.value)) {
        const hasMin = value?.min !== null && value?.min !== undefined && value?.min !== '';
        const hasMax = value?.max !== null && value?.max !== undefined && value?.max !== '';
        if (hasMin !== hasMax) {
            error.value = `渠道「${provider}」的 min / max 要都填，或者都留空（= 不配这个渠道）`;
            return;
        }
    }
    if (payload.enabled && Object.keys(payload.providers).length === 0) {
        error.value = '开着总开关但一个渠道都没配，先给渠道填区间';
        return;
    }
    if (revision.value === null || revision.value === undefined) {
        error.value = '配置版本号还没读到，先点「刷新」再保存';
        return;
    }
    saving.value = true;
    try {
        const saved = await saveReserveConfig(payload, revision.value);
        status.value = { ...(status.value ?? {}), config: saved.routing?.gatewayReserve ?? {} };
        revision.value = saved?.db?.revision ?? revision.value;
        // 表单就是刚保存的内容，先把快照对齐，再让 pull 用后端归一化后的形状覆盖
        snapshot.value = JSON.stringify(normalizedPayload());
        await pull();
        notice.value = saved.rotateStarted
            ? '已保存，正在按新配置重写今天的阈值（轮换期间页面每 5 秒刷新）'
            : '已保存；保存后立即轮换没启动（开关关着或没有渠道）';
        if (saved.rotateStarted) {
            rotating.value = true;
        }
    } catch (e) {
        error.value = e.status === 409 ? '别处已经改过配置，点「刷新」拿最新值再改' : (e.message || String(e));
    } finally {
        saving.value = false;
    }
}

/**
 * 停用 / 启用（2026-12-06）：只翻 enabled 一个字段保存，其余配置原样。
 * 停用只停定时轮换 —— 网关账号上已写入的阈值不会自动清，要清干净点「还原网关阈值」。
 */
async function toggleEnabled() {
    if (saving.value) {
        return;
    }
    error.value = '';
    notice.value = '';
    const current = status.value?.config ?? {};
    const enabled = current.enabled === true;
    if (!enabled && Object.keys(current.providers ?? {}).length === 0) {
        error.value = '启用前先给渠道填区间（min / max）';
        return;
    }
    const next = { ...current, enabled: !enabled };
    if (revision.value === null || revision.value === undefined) {
        error.value = '配置版本号还没读到，先点「刷新」再操作';
        return;
    }
    const action = enabled ? '停用' : '启用';
    saving.value = true;
    try {
        const saved = await saveReserveConfig(next, revision.value);
        status.value = { ...(status.value ?? {}), config: saved.routing?.gatewayReserve ?? {} };
        revision.value = saved?.db?.revision ?? revision.value;
        snapshot.value = JSON.stringify(next);
        await pull();
        notice.value = enabled
            ? '已停用：定时轮换不再跑，网关上已写入的阈值保持原样；要清干净点「还原网关阈值」'
            : '已启用：到点自动轮换（也可点「立即轮换」马上写）';
    } catch (e) {
        error.value = e.status === 409 ? '别处已经改过配置，点「刷新」拿最新值再操作' : (e.message || String(e));
    } finally {
        saving.value = false;
    }
}

/**
 * 还原网关阈值：逐号把保留积分写进网关的余额跳过组移除。只在停用状态下可用。
 * 逐号串行、写后回读；单号失败不中断，结果进 notice。
 */
const resetting = ref(false);
async function resetGateway() {
    if (resetting.value) {
        return;
    }
    error.value = '';
    notice.value = '';
    resetting.value = true;
    try {
        const result = await resetReserveThresholds();
        notice.value = '还原完成：移除 ' + (result.done ?? 0) + ' 个号 · 本来没有 ' + (result.none ?? 0)
            + ' · 跳过 ' + (result.skipped ?? 0)
            + ((result.failed ?? 0) > 0 ? ' · 失败 ' + result.failed + ' 个（详情在逐号结果表，可再点一次重试失败项）' : ' · 无失败');
        if ((result.failed ?? 0) > 0 || (result.done ?? 0) > 0) {
            await pull();
        }
    } catch (e) {
        error.value = e.status === 409 ? (e.message || '还原条件不满足') : (e.message || String(e));
    } finally {
        resetting.value = false;
    }
}

/**
 * 补回网关缺省余额规则：先预览（不改网关），确认后再写。
 * 预览结果留在页面上；「写回网关」只在预览有「待写」项时可用。
 */
const restoring = ref(false);
const restoreResult = ref(null);
async function restoreDefaults(dryRun) {
    if (restoring.value) {
        return;
    }
    error.value = '';
    notice.value = '';
    restoring.value = true;
    try {
        const result = await restoreReserveDefaults({ dryRun });
        restoreResult.value = result;
        if (result.dryRun) {
            notice.value = `预览完成：待写 ${result.wouldWrite ?? 0} 个号 · 已有 ${result.none ?? 0} · 跳过 ${result.skipped ?? 0}；确认无误再点「写回网关」`;
        } else {
            notice.value = `补回完成：写入 ${result.done ?? 0} 个号 · 失败 ${result.failed ?? 0} · 已有 ${result.none ?? 0} · 跳过 ${result.skipped ?? 0}`;
        }
    } catch (e) {
        error.value = e.status === 409 ? (e.message || '补回条件不满足') : (e.message || String(e));
    } finally {
        restoring.value = false;
    }
}

/** 补回清单里值得看的行：待写 / 已写 / 失败（已有与跳过只在汇总里给数）。 */
const restoreItems = computed(() => {
    const items = Array.isArray(restoreResult.value?.items) ? restoreResult.value.items : [];
    return items
        .filter(item => item.status === 'wouldWrite' || item.status === 'done' || item.status === 'failed')
        .slice(0, 200);
});

/** 手动轮换：force 区分「今天没跑过才跑」和「强制重跑今天」。 */
async function rotate(force) {
    if (rotating.value) {
        return;
    }
    error.value = '';
    notice.value = '';
    rotating.value = true;
    try {
        await runReserveRotate(force);
        notice.value = force ? '已开始强制重跑今天' : '已开始轮换';
        await pull();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        rotating.value = false;
    }
}

/** 刷新节奏说明：跟着实际间隔走，轮换中提示变密。 */
const refreshNote = computed(() => {
    const runningNow = status.value?.running === true || rotating.value === true;
    return runningNow ? '轮换中 · 每 5 秒刷新' : '每 60 秒刷新';
});

/** 保存后重载时不要再覆盖表单（同一份配置，避免闪烁）。 */
let applyingRemote = false;

onMounted(() => {
    stopped = false;
    pull();
});

onBeforeUnmount(() => {
    stopped = true;
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
});
</script>

<template>
    <div class="reserve-page">
        <!-- 顶部状态台：上段是控制项，下段是今天这轮的数字概览 -->
        <section class="reserve-console">
            <div class="reserve-console-top">
                <div class="reserve-switch">
                    <NSwitch v-model:value="form.enabled" :disabled="saving" />
                    <div>
                        <div class="reserve-switch-label">每天自动轮换</div>
                        <div class="reserve-switch-sub">
                            {{ status?.running ? '正在跑本轮…' : (form.enabled ? '到点自动跑；保存后当天立刻写一遍' : '已关，只剩手动') }}
                        </div>
                    </div>
                </div>
                <div class="reserve-time">
                    <label>轮换时刻</label>
                    <input v-model="form.dailyAt" class="reserve-input" placeholder="04:10" />
                    <span class="reserve-time-note">北京时间，避开签到与白天高峰</span>
                </div>
                <div class="reserve-actions">
                    <span class="refresh-note">{{ refreshNote }} · {{ fmtClock(nowMs) }}</span>
                    <button class="btn small" @click="toggleAll">{{ allCollapsed ? '展开全部' : '折叠全部' }}</button>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                    <i class="reserve-action-sep"></i>
                    <button class="btn small" :disabled="rotating" @click="rotate(false)">
                        {{ rotating ? '轮换中…' : '立即轮换' }}
                    </button>
                    <button class="btn small" :disabled="rotating" @click="rotate(true)">强制重跑今天</button>
                    <i class="reserve-action-sep"></i>
                    <button
                        class="btn small"
                        :class="(status?.config?.enabled) ? 'danger-text' : 'primary'"
                        :disabled="saving"
                        :title="(status?.config?.enabled) ? '停用后定时轮换不再跑，网关上已写入的阈值保持原样' : '启用后按配置每天到点轮换'"
                        @click="toggleEnabled"
                    >{{ saving ? '处理中…' : ((status?.config?.enabled) ? '停用' : '启用') }}</button>
                    <button
                        class="btn small danger-text"
                        :disabled="resetting || (status?.config?.enabled) === true"
                        :title="(status?.config?.enabled) ? '停用后才能还原（开着会被轮换写回）' : '逐号移除保留积分写进网关的余额跳过组，账号回到网关自己的缺省（缺省含余额跳过的渠道补回「余额 < 1 → 跳过」）'"
                        @click="resetGateway"
                    >{{ resetting ? '还原中…' : '还原网关阈值' }}</button>
                    <button
                        class="btn small"
                        :disabled="restoring || (status?.config?.enabled) === true"
                        :title="(status?.config?.enabled) ? '停用后才能补回（开着会被轮换改写）' : '只预览不改网关：列出缺省被写空、该补回余额跳过规则的号'"
                        @click="restoreDefaults(true)"
                    >{{ restoring ? '处理中…' : '预览补回清单' }}</button>
                    <button
                        class="btn small danger-text"
                        :disabled="restoring || (restoreResult?.wouldWrite ?? 0) === 0"
                        title="把预览清单里的号逐个写回「余额 < 1 → 跳过」（写网关，先看预览）"
                        @click="restoreDefaults(false)"
                    >写回网关{{ (restoreResult?.wouldWrite ?? 0) > 0 ? `（${restoreResult.wouldWrite}）` : '' }}</button>
                    <i class="reserve-action-sep"></i>
                    <button class="btn small primary" :disabled="saving || !dirty" @click="save">
                        {{ saving ? '保存中…' : '保存' }}
                    </button>
                </div>
            </div>
            <div class="reserve-stats">
                <div class="reserve-stat">
                    <span class="reserve-stat-label">{{ todayState.label }}</span>
                    <span class="reserve-stat-value" :class="todayState.cls">{{ todayState.text }}</span>
                    <span class="reserve-stat-note">{{ todayState.note }}</span>
                </div>
                <div class="reserve-stat">
                    <span class="reserve-stat-label">写入</span>
                    <span class="reserve-stat-value" :class="todayCounts.done > 0 ? 'ok' : 'muted'">{{ todayCounts.done }}</span>
                    <span class="reserve-stat-note">阈值已改并回读核对</span>
                </div>
                <div class="reserve-stat">
                    <span class="reserve-stat-label">已一致</span>
                    <span class="reserve-stat-value" :class="todayCounts.unchanged > 0 ? 'info' : 'muted'">{{ todayCounts.unchanged }}</span>
                    <span class="reserve-stat-note">原本就是今天的新值</span>
                </div>
                <div class="reserve-stat">
                    <span class="reserve-stat-label">未改动</span>
                    <span class="reserve-stat-value" :class="todayCounts.skipped > 0 ? 'warn' : 'muted'">{{ todayCounts.skipped }}</span>
                    <span class="reserve-stat-note">余额自动禁用规则，没动它</span>
                </div>
                <div class="reserve-stat">
                    <span class="reserve-stat-label">失败</span>
                    <span class="reserve-stat-value" :class="todayCounts.failed > 0 ? 'danger' : 'muted'">{{ todayCounts.failed }}</span>
                    <span class="reserve-stat-note">原因见渠道卡说明列</span>
                </div>
            </div>
        </section>

        <div v-if="error" class="plan-notice danger">{{ error }}</div>
        <div v-else-if="notice" class="plan-notice">{{ notice }}</div>

        <!-- 补回网关缺省余额规则：预览清单 / 写入结果（只列待写、已写、失败三类） -->
        <div v-if="restoreResult" class="plan-notice reserve-restore">
            <div class="reserve-restore-head">
                <b>{{ restoreResult.dryRun ? '预览（未写网关）' : '已写入网关' }}</b>
                <span class="muted-text">
                    {{ restoreResult.dryRun ? `待写 ${restoreResult.wouldWrite ?? 0}` : `写入 ${restoreResult.done ?? 0}` }} ·
                    已有 {{ restoreResult.none ?? 0 }} · 跳过 {{ restoreResult.skipped ?? 0 }} · 失败 {{ restoreResult.failed ?? 0 }}
                </span>
                <button class="btn small" @click="restoreResult = null">收起</button>
            </div>
            <div v-if="restoreItems.length === 0" class="muted-text">没有需要补回的号。</div>
            <ul v-else class="reserve-restore-list">
                <li v-for="item in restoreItems" :key="item.accountId">
                    <span class="mono">{{ item.provider }}</span>
                    <span>{{ maskAccountName(item.name) }}</span>
                    <span>{{ item.status === 'wouldWrite' ? '待写' : (item.status === 'done' ? '已写' : '失败') }}</span>
                    <span class="muted-text">{{ item.message ?? '' }}</span>
                </li>
            </ul>
        </div>

        <!-- 渠道卡：一卡一个渠道，卡头是汇总，卡内上半配区间、下半是今天逐号的执行结果 -->
        <div class="reserve-groups">
            <div class="reserve-groups-note">
                单位跟各渠道余额读数一致（百分比渠道填 2~5，积分渠道按量级）；留空 = 这个渠道不配。
                只改「余额低于阈值跳过」这一条，Token 规则与其它条件组原样保留。
            </div>

            <section
                v-for="row in channelCards"
                :key="row.provider"
                class="acct-group-card reserve-group"
                :style="providerTint(row.provider)"
            >
                <div class="grp-band" @click="toggleChannel(row.provider)">
                    <div class="reserve-band">
                        <div class="reserve-band-top">
                            <span class="reserve-rank-badge" :class="{ muted: !row.rank }">{{ row.rank ? `#${row.rank}` : '—' }}</span>
                            <ProviderLogo :provider="row.provider" :label="row.label" :size="22" :radius="6" />
                            <span class="reserve-head-name">{{ row.label }}</span>
                            <span class="reserve-provider-id">{{ row.provider }}</span>
                            <span
                                v-if="(row.members?.length ?? 1) > 1"
                                class="reserve-family"
                                :title="'同家上游的插件条目归一族，继承同一档保留积分区间：' + (row.members || []).join('、')"
                            >＋族 {{ (row.members || []).length }}</span>
                            <span class="grp-spacer"></span>
                            <span v-if="row.rule" class="chip status" :class="row.willSkip > 0 ? 'warn' : 'ok'" title="按当前余额快照统计：余额低于今天阈值的号，网关调度时会跳过">
                                <i class="chip-dot"></i>预计跳过 {{ row.willSkip }} 个
                            </span>
                            <span v-else class="chip status muted"><i class="chip-dot"></i>未配置</span>
                            <span class="grp-fold">{{ collapsed.has(row.provider) ? '▸' : '▾' }}</span>
                        </div>
                        <div class="reserve-band-meta">
                            <span>{{ row.accountCount }} 个号</span>
                            <i class="reserve-meta-sep"></i>
                            <span>余额 {{ rangeText(row) }}</span>
                            <i class="reserve-meta-sep"></i>
                            <span>
                                今日阈值
                                <b v-if="row.thresholds" class="reserve-plan-value">{{ thresholdText(row) }}</b>
                                <template v-else>—</template>
                            </span>
                            <span class="grp-spacer"></span>
                            <span v-if="row.items.length > 0" class="reserve-result-line">
                                结果
                                <b class="done">{{ row.counts.done }}</b> 写入 ·
                                <b class="unchanged">{{ row.counts.unchanged }}</b> 一致 ·
                                <b class="skipped">{{ row.counts.skipped }}</b> 未改
                                <template v-if="row.counts.failed > 0"> · <b class="failed">{{ row.counts.failed }}</b> 失败</template>
                            </span>
                        </div>
                    </div>
                </div>

                <template v-if="!collapsed.has(row.provider)">
                    <!-- 兜底卡（结果里有、账号表里没有的号）没有编辑态，只展示结果 -->
                    <div v-if="providerEdits[row.provider]" class="reserve-config-row">
                        <span class="reserve-config-label">阈值区间</span>
                        <NInputNumber
                            v-model:value="providerEdits[row.provider].min"
                            size="small"
                            :min="0"
                            :step="1"
                            :precision="2"
                            placeholder="不配"
                            class="reserve-num"
                        />
                        <span class="reserve-config-tilde">~</span>
                        <NInputNumber
                            v-model:value="providerEdits[row.provider].max"
                            size="small"
                            :min="0"
                            :step="1"
                            :precision="2"
                            placeholder="不配"
                            class="reserve-num"
                        />
                        <span class="reserve-config-hint">
                            <template v-if="row.thresholds">
                                今天会写成 <b>{{ thresholdRangeText(row) }}</b>（{{ row.thresholds.length }} 档）
                            </template>
                            <template v-else-if="row.rule">今天还没跑到这个渠道；保存或点「立即轮换」</template>
                            <template v-else>填上区间并保存后，这个渠道才参与轮换</template>
                        </span>
                    </div>
                    <table class="reserve-table">
                        <colgroup>
                            <col class="col-account" />
                            <col class="col-balance" />
                            <col class="col-threshold" />
                            <col class="col-result" />
                            <col class="col-note" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>账号</th>
                                <th class="ta-center">余额</th>
                                <th class="ta-center">阈值</th>
                                <th class="ta-center">结果</th>
                                <th>说明</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="item in row.items" :key="item.accountId" :class="{ 'reserve-row-low': isBelowThreshold(item) }">
                                <td class="reserve-account-cell">
                                    <div class="reserve-acct-name" :title="maskOn ? maskAccount(item.accountId) : item.accountId">{{ maskOn ? maskAccountName(item.name) : item.name }}</div>
                                    <div class="reserve-acct-sub">
                                        <span v-if="item.uid" class="reserve-sub-item" title="账号 uid">uid {{ maskOn ? maskAccount(item.uid) : item.uid }}</span>
                                        <span class="reserve-sub-item mono" title="账号 ID 后 8 位">{{ maskOn ? maskAccount(item.shortId) : item.shortId }}</span>
                                    </div>
                                </td>
                                <td
                                    class="ta-center reserve-mono"
                                    :class="{ 'reserve-balance-low': isBelowThreshold(item) }"
                                    :title="isBelowThreshold(item) ? `余额低于今天阈值 ${item.threshold}，网关会跳过这个号` : ''"
                                >{{ balanceText(item) }}</td>
                                <td class="ta-center reserve-mono">
                                    {{ item.threshold }}<span v-if="row.units.length === 1" class="reserve-unit">{{ row.units[0] }}</span>
                                </td>
                                <td class="ta-center">
                                    <span class="chip status" :class="STATUS_CLASS[item.status] ?? 'muted'">
                                        <i class="chip-dot"></i>{{ STATUS_TEXT[item.status] ?? item.status }}
                                    </span>
                                </td>
                                <td class="reserve-note" :title="noteTitle(item)">{{ noteText(item) || '—' }}</td>
                            </tr>
                            <tr v-if="row.items.length === 0">
                                <td colspan="5" class="reserve-empty">
                                    {{ row.rule ? '今天还没跑到这个渠道；保存或点「立即轮换」' : '这个渠道没配区间；填上区间并保存后才会参与轮换' }}
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </template>
            </section>

            <div v-if="channelCards.length === 0" class="reserve-empty">渠道还没加载出来，稍等或点「刷新」</div>
        </div>
    </div>
</template>

<style scoped>
/* 整页按内容自然高度排，不锁视口 */
.reserve-page {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

/* ── 顶部状态台：上段控制、下段今日数字 ────────────────── */
.reserve-console {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--panel);
    box-shadow: var(--shadow);
    overflow: hidden;
}

.reserve-console-top {
    display: flex;
    align-items: center;
    gap: 24px;
    flex-wrap: wrap;
    padding: 12px 16px;
}

.reserve-switch {
    display: flex;
    align-items: center;
    gap: 10px;
}

.reserve-switch-label {
    font-size: 13px;
    font-weight: 600;
}

.reserve-switch-sub {
    font-size: 11px;
    color: var(--muted);
    margin-top: 2px;
}

.reserve-time {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--muted);
}

.reserve-input {
    width: 76px;
    border: 1px solid var(--line);
    border-radius: 6px;
    padding: 4px 8px;
    font-size: 13px;
    background: var(--panel);
    color: var(--text);
}

.reserve-time-note {
    font-size: 11px;
    color: var(--muted);
}

/* 按钮组靠右：刷新说明 + 折叠 / 刷新 +（分隔）轮换 +（分隔）保存 */
.reserve-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

.reserve-action-sep {
    width: 1px;
    height: 16px;
    background: var(--line-strong);
    margin: 0 2px;
}

.reserve-stats {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    border-top: 1px solid var(--line);
    background: #fbfcff;
}

.reserve-stat {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    padding: 9px 16px;
}

.reserve-stat + .reserve-stat {
    border-left: 1px solid var(--line);
}

.reserve-stat-label {
    font-size: 10.5px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.reserve-stat-value {
    font-size: 16px;
    font-weight: 700;
    line-height: 1.25;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.reserve-stat-value.ok {
    color: var(--ok);
}

.reserve-stat-value.info {
    color: var(--info);
}

.reserve-stat-value.warn {
    color: var(--warn);
}

.reserve-stat-value.danger {
    color: var(--danger);
}

.reserve-stat-value.muted {
    color: #94a3b8;
}

.reserve-stat-note {
    font-size: 10.5px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

/* ── 渠道卡（沿用「账号与余额」的分组卡皮肤） ───────────── */
.reserve-groups {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.reserve-groups-note {
    font-size: 11px;
    color: var(--muted);
    padding: 0 2px;
}

/* 卡片自带 12px 外边距是给账号页滚动容器用的，这页按整列排，去掉左右留白 */
.reserve-groups .acct-group-card {
    margin: 0;
}

/* 卡头两行：第一行「谁」，第二行「今天的量」；不再用固定像素轨道，窄屏也不会截断错位 */
.reserve-band {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 9px 14px;
    min-width: 0;
}

.reserve-band-top {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.reserve-rank-badge {
    flex: 0 0 auto;
    min-width: 30px;
    padding: 1px 6px;
    border-radius: 6px;
    border: 1px solid rgba(100, 116, 139, 0.18);
    background: rgba(255, 255, 255, 0.78);
    color: #475569;
    font-size: 10.5px;
    font-weight: 700;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    text-align: center;
}

.reserve-rank-badge.muted {
    color: #94a3b8;
    font-weight: 500;
}

.reserve-head-name {
    flex: 0 1 auto;
    min-width: 0;
    font-size: 13px;
    font-weight: 650;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.reserve-provider-id {
    flex: 0 1 auto;
    min-width: 0;
    padding: 0 7px;
    border-radius: 99px;
    border: 1px solid rgba(100, 116, 139, 0.16);
    background: rgba(255, 255, 255, 0.72);
    color: #64748b;
    font-size: 10px;
    line-height: 16px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

/* 渠道族标：配置写主渠道，同族插件条目继承同一档区间 */
.reserve-family {
    flex: 0 0 auto;
    padding: 0 7px;
    border-radius: 99px;
    background: rgba(34, 197, 94, 0.14);
    color: #16a34a;
    font-size: 10px;
    line-height: 16px;
    white-space: nowrap;
}

/* 第二行缩进到渠道名下面，和第一行的名字左边缘对齐 */
.reserve-band-meta {
    display: flex;
    align-items: center;
    gap: 7px;
    padding-left: 74px;
    font-size: 11px;
    color: var(--muted);
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
}

.reserve-meta-sep {
    width: 1px;
    height: 10px;
    flex: 0 0 1px;
    background: var(--line-strong);
}

/* 今天阈值：真正会写进网关的数字，用品牌色单独拎出来 */
.reserve-plan-value {
    color: var(--brand);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

/* 卡头右侧的结果小计；各状态用各自的颜色，失败只在有值时出现 */
.reserve-result-line {
    font-size: 10.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.reserve-result-line b {
    font-weight: 700;
}

.reserve-result-line b.done {
    color: var(--ok);
}

.reserve-result-line b.unchanged {
    color: var(--info);
}

.reserve-result-line b.skipped {
    color: var(--warn);
}

.reserve-result-line b.failed {
    color: var(--danger);
}

/* ── 卡内：区间编辑带 ─────────────────────────────────── */
.reserve-config-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding: 8px 14px;
    background: rgba(255, 255, 255, 0.55);
    border-bottom: 1px solid rgba(100, 116, 139, 0.12);
}

.reserve-config-label {
    font-size: 11px;
    font-weight: 600;
    color: #475569;
}

.reserve-config-tilde {
    font-size: 12px;
    color: var(--muted);
}

.reserve-num {
    width: 104px;
}

/* 输入框聚焦时补一圈品牌色柔光（Naive 默认焦点色是绿色，跟本站不搭） */
.reserve-num:focus-within {
    border-radius: 6px;
    box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.16);
}

/* 区间右侧的实时预览：今天会写成什么、几个档 */
.reserve-config-hint {
    margin-left: auto;
    font-size: 10.5px;
    color: var(--muted);
    white-space: nowrap;
}

.reserve-config-hint b {
    color: var(--brand);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

/* ── 卡内：逐号结果表 ─────────────────────────────────── */
.reserve-table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
    font-size: 12px;
}

/* 固定列宽：每张卡同一套列位，跨卡列头必然对齐；账号列收窄，把宽度让给说明 */
.reserve-table col.col-account {
    width: 300px;
}

.reserve-table col.col-balance {
    width: 150px;
}

.reserve-table col.col-threshold {
    width: 100px;
}

.reserve-table col.col-result {
    width: 104px;
}

.reserve-table col.col-note {
    width: auto;
}

.reserve-table th,
.reserve-table td {
    padding: 7px 12px;
    text-align: left;
    vertical-align: middle;
    border-top: none;
    border-bottom: 1px solid #f0f2f7;
}

.reserve-table th {
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 500;
    background: rgba(255, 255, 255, 0.62);
    border-bottom: 1px solid var(--line-strong);
}

.reserve-table tbody tr:last-child td {
    border-bottom: none;
}

/* 行 hover 提亮一档：卡片本身带渠道底色，白一点比灰一点自然 */
.reserve-table tbody tr:hover td {
    background: rgba(255, 255, 255, 0.72);
}

/* 余额低于今天阈值的号：左边一条琥珀竖线，和卡头「预计跳过」对上 */
.reserve-table tbody tr.reserve-row-low td:first-child {
    box-shadow: inset 3px 0 0 #f59e0b;
}

.reserve-balance-low {
    color: #b45309;
    font-weight: 600;
}

.reserve-mono {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-variant-numeric: tabular-nums;
}

/* 阈值列的小号单位：只在该渠道只读得出一种单位时显示 */
.reserve-unit {
    margin-left: 3px;
    font-size: 10px;
    color: var(--muted);
}

/* 账号列内容与「账号与余额」页一致：名字 + uid/短号两行，居中排列；超长省略 */
.reserve-table td.reserve-account-cell {
    text-align: center;
    overflow: hidden;
}

.reserve-acct-name {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.reserve-acct-sub {
    margin-top: 1px;
    display: flex;
    justify-content: center;
    gap: 8px;
    font-size: 10px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
}

.reserve-sub-item.mono {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}

/* 说明列：超长省略，完整内容挂 title；已一致行留空显示 —，让表格安静 */
.reserve-note {
    color: #64748b;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.reserve-empty {
    text-align: center;
    color: var(--muted);
    padding: 16px 12px;
}

/* 补回网关缺省余额规则的结果块：汇总一行 + 逐号清单 */
.reserve-restore-head {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
}

.reserve-restore-head .btn {
    margin-left: auto;
}

.reserve-restore-list {
    margin: 8px 0 0;
    padding-left: 18px;
    max-height: 320px;
    overflow: auto;
    font-size: 12px;
}

.reserve-restore-list li {
    display: flex;
    gap: 10px;
    align-items: baseline;
    padding: 2px 0;
}
</style>