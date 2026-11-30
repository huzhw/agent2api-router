<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput, NSelect } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { providerTint } from '../providerTint.js';
import { emptyState, fetchState, fetchModels, forceRefresh } from '../api.js';
import { fmtClock, fmtAmount, toMillis } from '../format.js';
import { usageSummary, usageDetailLines, usageTitleOf, usageUnitLabel } from '../usageReadings.js';

/**
 * 账号明细页：按提供商分组的账号大表（内容对齐 Agent2API 原生「账号」页）。
 *
 * 本页是只读快照：
 * - 启停开关、代理下拉、添加账号、查询余额、设置等写入口一律不出现；
 * - 状态 / 限流用只读徽章表达，操作列只放「详情」；
 * - 余额读网关已经落好的查询快照，从没查过的账号显示「未查询」，不拿 0 冒充。
 *
 * 本页独立刷新：每 15 秒自动拉一次，也可手动点刷新 / 同步。
 * 时间 / 金额 / 到期归一走公共帮手（format.js），本页不再各抄一份。
 */
const REFRESH_MS = 15000;

const state = ref(emptyState());
const keyword = ref('');
const provider = ref('all');
const statusFilter = ref('all');
const limitFilter = ref('all');
/**
 * 折叠的分组 id 集合：默认空集合 = 全部展开。
 * 只有点分组带或「折叠全部」才会写它；刷新、切筛选都不重置，也不落盘。
 */
const collapsed = ref(new Set());
const errorText = ref('');
const loading = ref(false);
const updatedAt = ref(0);
const detailAccount = ref(null);
/** 渠道模型清单：provider → 模型数组。账号权限未上报时用它的条数当模型数。 */
const providerModels = ref(new Map());
let timer = null;

async function load(force = false) {
    loading.value = true;
    try {
        if (force) {
            await forceRefresh();
        }
        const data = await fetchState();
        state.value = data;
        updatedAt.value = Date.now();
        if (data.gateway.ok) {
            errorText.value = '';
        } else {
            errorText.value = `网关不可达：${data.gateway.lastError || '未知错误'}`;
        }
    } catch (error) {
        errorText.value = `接口请求失败：${error.message}`;
    } finally {
        loading.value = false;
    }
}

/**
 * 读一次渠道模型清单（/api/router/models）。
 * 只给「网关未上报账号模型权限」的账号用：那里拿不到账号级权限，
 * 就按渠道模型数显示并列出模型名。读失败保持空表，模型列落回「—」。
 */
async function loadModelCatalog() {
    try {
        const payload = await fetchModels();
        const map = new Map();
        for (const provider of payload.catalog?.providers ?? []) {
            map.set(provider.id, Array.isArray(provider.models) ? provider.models : []);
        }
        providerModels.value = map;
    } catch {
        // 目录读不到不阻断账号页
    }
}

onMounted(async () => {
    load();
    loadModelCatalog();
    await ensureIcons();
    timer = setInterval(() => load(false), REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

const summary = computed(() => state.value.summary);

/* ─── 工具条 ───────────────────────────────────────────── */

const providerOptions = computed(() => {
    const all = [{ value: 'all', label: `全部（${summary.value.accounts}）` }];
    for (const channel of state.value.channels) {
        all.push({
            value: channel.id,
            label: `${channel.label}（${channel.counts.total}）`
        });
    }
    return all;
});

const statusSegments = computed(() => [
    { value: 'all', label: '全部', count: summary.value.accounts },
    { value: 'enabled', label: '启用', count: summary.value.enabledState },
    { value: 'disabled', label: '禁用', count: summary.value.disabledState }
]);

const limitSegments = computed(() => [
    { value: 'all', label: '全部', count: summary.value.accounts },
    { value: 'normal', label: '正常', count: summary.value.limitNormal },
    { value: 'limited', label: '已限流', count: summary.value.limited }
]);

/* ─── 分组与筛选 ───────────────────────────────────────── */

/**
 * 账号是否命中当前筛选（状态 / 限额 / 搜索词）。
 */
function matchesFilter(account, kw) {
    if (statusFilter.value === 'enabled' && !account.enabled) {
        return false;
    }
    if (statusFilter.value === 'disabled' && account.enabled) {
        return false;
    }
    if (limitFilter.value === 'normal' && account.limited) {
        return false;
    }
    if (limitFilter.value === 'limited' && !account.limited) {
        return false;
    }
    if (!kw) {
        return true;
    }
    const text = [
        account.name,
        account.uid,
        account.userId,
        account.shortId,
        account.id,
        account.providerLabel
    ].map(value => String(value ?? '').toLowerCase()).join(' ');
    return text.includes(kw);
}

/**
 * 过滤后的分组：分组统计始终读整组，筛选只决定哪些行显示。
 * 一条都看不见的组不渲染空壳（与原生一致）。
 */
const filteredGroups = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    const result = [];
    for (const channel of state.value.channels) {
        if (provider.value !== 'all' && channel.id !== provider.value) {
            continue;
        }
        const accounts = channel.accounts.filter(account => matchesFilter(account, kw));
        if (accounts.length === 0) {
            continue;
        }
        result.push({ ...channel, filteredAccounts: accounts });
    }
    return result;
});

/**
 * 未折叠组的账号拼成一条「可见队列」；折叠组只留分组带、不计入行数。
 */
const visibleAccounts = computed(() => {
    const list = [];
    for (const group of filteredGroups.value) {
        if (!collapsed.value.has(group.id)) {
            list.push(...group.filteredAccounts);
        }
    }
    return list;
});

const totalVisible = computed(() => visibleAccounts.value.length);

/**
 * 一次渲染全部分组与全部行（不分页）：
 * 表格区按视口高度内部滚动，表头与分组带吸顶。
 */
const groups = computed(() => filteredGroups.value.map(group => ({
    ...group,
    pageAccounts: collapsed.value.has(group.id) ? [] : group.filteredAccounts,
    pageCount: collapsed.value.has(group.id) ? 0 : group.filteredAccounts.length
})));

const allCollapsed = computed(() => (
    filteredGroups.value.length > 0 && filteredGroups.value.every(group => collapsed.value.has(group.id))
));

/**
 * 折叠 / 展开单个分组（点击分组带）。
 */
function toggleGroup(id) {
    const next = new Set(collapsed.value);
    if (next.has(id)) {
        next.delete(id);
    } else {
        next.add(id);
    }
    collapsed.value = next;
}

/**
 * 折叠 / 展开全部（作用对象是当前筛选下的全部组，与原生「折叠」按钮同口径）。
 */
function toggleAllGroups() {
    if (allCollapsed.value) {
        collapsed.value = new Set();
    } else {
        collapsed.value = new Set(filteredGroups.value.map(group => group.id));
    }
}

/* ─── 显示口径 ─────────────────────────────────────────── */

/**
 * 到期值统一归一到毫秒：走 format.js 的 toMillis（10 位秒 / 13 位毫秒通吃）。
 * 金额格式化也走公共的 fmtAmount（亿 / 万），本页不再各抄一份。
 */

function fmtFullTime(ts) {
    const time = toMillis(ts);
    if (!time) {
        return '—';
    }
    return new Date(time).toLocaleString('zh-CN', { hour12: false });
}

/**
 * 状态徽章：停用 > 要重登 > 已过期 > 启用（与账号分类同序）。
 */
function statusMeta(account) {
    if (!account.enabled) {
        return { text: '禁用', cls: 'muted', title: '该账号已停用，不参与转发' };
    }
    if (account.needsRelogin) {
        return { text: '要重登', cls: 'warn', title: account.needsReloginReason || '凭证失效，需要重新登录' };
    }
    const expiresAt = toMillis(account.expiresAt);
    if (expiresAt && expiresAt <= Date.now()) {
        return { text: '已过期', cls: 'danger', title: `凭证已于 ${fmtFullTime(expiresAt)} 过期` };
    }
    return { text: '启用', cls: 'ok', title: '启用中，可参与转发' };
}

/**
 * 限流徽章：余额不足（限制器跳过）/ 冷却中 / 网关限流 / 正常。
 */
function limitMeta(account) {
    if (account.limitedReason === 'balance') {
        return {
            text: '余额不足·已跳过',
            cls: 'warn',
            title: '余额低于限制器的跳过阈值，网关转发时会跳过该账号（余额回升自动恢复）'
        };
    }
    if (account.limitedReason === 'cooldown') {
        return {
            text: '暂停中',
            cls: 'warn',
            title: account.coolingUntil ? `暂停至 ${fmtFullTime(account.coolingUntil)}` : '上游 429 / 限流暂停中'
        };
    }
    if (account.limitedReason === 'gateway') {
        return { text: '已限流', cls: 'warn', title: '网关标记为限流中' };
    }
    return { text: '正常', cls: 'ok', title: '当前没有任何模型处于限流中' };
}

/**
 * 模型列：账号可用数 / 该渠道授权数。
 * 网关未上报账号级权限（插件没有模型目录能力）时，直接显示该渠道的模型数，
 * 不把「不知道」写成「不限」。
 */
function modelsText(account) {
    if (!account.modelsKnown) {
        const count = (providerModels.value.get(account.provider) ?? []).length;
        return count > 0 ? String(count) : '—';
    }
    const usable = (account.models || []).length;
    const allowed = (account.permissionModels || []).length;
    if (allowed === 0) {
        return `${usable}`;
    }
    return `${usable} / ${allowed}`;
}

/**
 * 模型列的悬停说明：已知权限列账号模型；未知时列该渠道模型名，并说明账号级权限未上报。
 */
function modelsTitle(account) {
    if (!account.modelsKnown) {
        const models = providerModels.value.get(account.provider) ?? [];
        if (models.length === 0) {
            return '网关没有上报该账号的模型权限，也没有该渠道的模型目录';
        }
        const enabled = models.filter(model => model.enabled).length;
        const names = models.map(model => model.name || model.id).join('\n');
        return `该渠道 ${models.length} 个模型（启用 ${enabled} / 停用 ${models.length - enabled}）\n`
            + '账号级模型权限网关未上报（插件没有模型目录能力），这个数字是渠道模型数，不代表该账号全部可用\n\n'
            + names;
    }
    const usable = (account.models || []).join('\n');
    return usable ? `可用模型（${(account.models || []).length}）：\n${usable}` : '该账号当前没有可用模型';
}

/**
 * 有效期文案：与原生一致，列宽有限，完整时刻放 title。
 */
function expiryText(account) {
    const expiresAt = toMillis(account.expiresAt);
    if (!expiresAt) {
        return '—';
    }
    const left = expiresAt - Date.now();
    if (left <= 0) {
        return '已过期';
    }
    if (left < 60000) {
        return '不到 1 分钟';
    }
    if (left < 3600000) {
        return `${Math.max(1, Math.round(left / 60000))} 分钟后`;
    }
    if (left < 48 * 3600000) {
        return `${(left / 3600000).toFixed(1)} 小时后`;
    }
    return `${Math.floor(left / 24 / 3600000)} 天后`;
}

function expiryTitle(account) {
    const expiresAt = toMillis(account.expiresAt);
    if (!expiresAt) {
        return '记录里没有过期时间';
    }
    return `${expiryText(account)}过期（${fmtFullTime(expiresAt)}）`;
}

/**
 * 代理文案：只读展示（下拉是网关的写入口，这里不出现）。
 */
function proxyText(account) {
    const proxy = account.proxy;
    if (proxy && proxy.label) {
        return proxy.label;
    }
    if (proxy && proxy.source === 'direct') {
        return '直连';
    }
    return '直连';
}

function proxyTitle(account) {
    const proxy = account.proxy;
    if (!proxy) {
        return '直连（网关账号记录里没有代理配置）';
    }
    if (proxy.error) {
        return `代理不可用：${proxy.error}（网关不会自动改为直连）`;
    }
    if (proxy.source === 'custom') {
        return `当前：${proxy.label || '自定义代理'}（自定义代理）`;
    }
    return `当前：${proxy.label || '直连'}（来源 ${proxy.source || 'direct'}）`;
}

/**
 * 余额格读数：口径交给 usageReadings（与网关原生同一套规则）。
 * 有逐窗口读数的渠道（Tabbit / 豆包工作 / DuMate 等）画窗口行，
 * 其余画一条主读数；明细全部收进「详情」弹层，不在格内铺开。
 */
function usageState(account) {
    const view = usageSummary(account.usage);
    if (account.usage) {
        return view;
    }
    // 没有查询记录时退回网关账号快照（sorting.balances）里的读数。
    const balance = account.balance;
    if (balance && balance.unlimited) {
        return { kind: 'ok', text: '不限', title: '该账号余额不限', windows: [], percent: null };
    }
    if (balance && balance.remaining !== null && Number.isFinite(Number(balance.remaining))) {
        return {
            kind: 'ok',
            text: `可用 ${fmtAmount(balance.remaining)}${balance.unit ? ` ${balance.unit}` : ''}`,
            title: '读数来自网关账号快照（尚未拿到余额查询明细）',
            windows: [],
            percent: null
        };
    }
    return view;
}

/**
 * 余额格的悬停说明：逐条明细（快照读数 / 积分包 / 钱包补充）+ 警告 + 上次成功时刻。
 */
function usageTitle(account) {
    return usageTitleOf(account.usage);
}

/**
 * 「今天 N」徽章：今天到期的积分总量（数量为 0 时不显示）。
 */
function todayBadge(account) {
    const usage = account.usage;
    if (!usage || usage.error || !usage.todayExpiring || usage.todayExpiring.sum === null) {
        return '';
    }
    if (!(usage.todayExpiring.sum > 0)) {
        return '';
    }
    return fmtAmount(usage.todayExpiring.sum);
}

/**
 * 详情弹层的余额明细行：快照读数在前、积分包在后，与原生「积分明细」同序。
 */
function detailUsageLines(account) {
    return usageDetailLines(account.usage);
}

/**
 * 分组余额读数文案：绝对值求和与「最紧比例」是两种口径，不能混着写。
 */
function balanceViewOf(balance) {
    if (!balance) {
        return { label: '可用合计', value: '—', unit: '', muted: true };
    }
    if (balance.mode === 'ratio') {
        return {
            label: '最紧额度',
            value: balance.percent === null ? '—' : `${fmtAmount(balance.percent)}%`,
            unit: '',
            muted: balance.percent === null
        };
    }
    if (balance.unlimited > 0) {
        return { label: '可用合计', value: '∞', unit: '', muted: false };
    }
    return {
        label: '可用合计',
        value: balance.sum === null ? '—' : fmtAmount(balance.sum),
        unit: balance.unit ? usageUnitLabel(balance.unit) : '',
        muted: balance.sum === null
    };
}

/* ─── 详情弹层（只读） ─────────────────────────────────── */

function openDetail(account) {
    detailAccount.value = account;
}

/**
 * 详情弹层的渠道模型清单：账号权限未上报时，列出该渠道模型目录里的模型名；
 * 已知权限的账号不列（「可用模型」那一行已经给了数字与悬停明细）。
 */
function detailModelNames(account) {
    if (!account || account.modelsKnown) {
        return [];
    }
    return (providerModels.value.get(account.provider) ?? []).map(model => model.name || model.id);
}

function detailRows(account) {
    if (!account) {
        return [];
    }
    const channelModels = providerModels.value.get(account.provider) ?? [];
    const modelText = !account.modelsKnown
        ? (channelModels.length > 0 ? `${channelModels.length} 个模型（账号权限未上报）` : '—')
        : `${(account.models || []).length} / ${(account.permissionModels || []).length}`;
    return [
        { label: '账号 ID', value: account.id },
        { label: '提供商', value: `${account.providerLabel || account.provider}（${account.provider}）` },
        { label: 'uid / userId', value: [account.uid, account.userId].filter(Boolean).join(' / ') || '—' },
        { label: '来源', value: account.source === 'imported' ? '旧数据导入' : account.source === 'plugin' ? '插件登录' : (account.source || '—') },
        { label: '凭据', value: account.hasCredentials ? '已保存' : '缺失' },
        { label: '代理', value: proxyText(account) },
        { label: '并发上限', value: account.maxConcurrent > 0 ? String(account.maxConcurrent) : '不限' },
        { label: '可用模型', value: modelText },
        { label: '有效期', value: account.expiresAt ? `${expiryText(account)}（${fmtFullTime(account.expiresAt)}）` : '—' },
        { label: '暂停至', value: account.coolingUntil ? fmtFullTime(account.coolingUntil) : '—' },
        { label: '今日已签', value: account.checkedInToday ? `已签（${fmtFullTime(account.checkedInAt)}）` : '未签' },
        { label: '连续签到', value: account.streakDays > 0 ? `${account.streakDays} 天` : '—' },
        { label: '加入时间', value: fmtFullTime(account.addedAt) },
        { label: '更新时间', value: fmtFullTime(account.updatedAt) }
    ];
}
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">提供商</span>
                    <n-select
                        v-model:value="provider"
                        :options="providerOptions"
                        size="small"
                        class="provider-select"
                    />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="账号名 / 备注 / 编号"
                        class="acct-search"
                    />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">状态</span>
                    <div class="seg">
                        <button
                            v-for="item in statusSegments"
                            :key="item.value"
                            class="seg-btn"
                            :class="{ active: statusFilter === item.value }"
                            @click="statusFilter = item.value"
                        >
                            {{ item.label }} <b class="seg-count">{{ item.count }}</b>
                        </button>
                    </div>
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">限额</span>
                    <div class="seg">
                        <button
                            v-for="item in limitSegments"
                            :key="item.value"
                            class="seg-btn"
                            :class="{ active: limitFilter === item.value }"
                            @click="limitFilter = item.value"
                        >
                            {{ item.label }} <b class="seg-count">{{ item.count }}</b>
                        </button>
                    </div>
                </div>
                <span class="muted-text acct-toolbar-note">
                    {{ summary.accounts }} 个账号 · {{ summary.channels }} 个渠道 · 显示 {{ totalVisible }} 行
                </span>
                <button class="btn small" :disabled="filteredGroups.length === 0" @click="toggleAllGroups">
                    {{ allCollapsed ? '展开全部' : '折叠全部' }}
                </button>
                <span class="ro-chip" title="只读快照：启停、代理、添加账号、查询余额等写操作请到 Agent2API 网关操作">只读快照</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读 router 本地快照，不访问网关" @click="load(false)">刷新</button>
                    <button class="btn small" :disabled="loading" title="立即回 Agent2API 网关重拉账号 / 余额 / 连接数，再重读页面" @click="load(true)">同步</button>
                </div>
            </div>

            <div v-if="errorText" class="banner error acct-banner">{{ errorText }}</div>

            <div v-if="filteredGroups.length === 0" class="empty acct-empty">没有匹配的账号</div>

            <div v-else class="acct-scroll">
                <section
                    v-for="group in groups"
                    :key="group.id"
                    class="acct-group-card"
                    :style="providerTint(group.id)"
                >
                    <div class="grp-band" @click="toggleGroup(group.id)">
                        <div class="grp-band-inner">
                            <span class="grp-grip" title="只读快照：组顺位与组内顺序由网关决定">⠿</span>
                            <span class="grp-rank">第 {{ group.rank || '—' }} 顺位</span>
                            <ProviderLogo :provider="group.id" :label="group.label" :size="20" :radius="5" />
                            <span class="grp-name">{{ group.label }}</span>
                            <span class="grp-stat">
                                {{ group.counts.total }} 个账号 · 启用 {{ group.counts.enabledState }} · 禁用 {{ group.counts.disabledState }}<template v-if="group.counts.limited"> · 限流 {{ group.counts.limited }}</template>
                            </span>
                            <span v-if="!collapsed.has(group.id)" class="grp-stat">{{ group.pageCount }} 个</span>
                            <span class="grp-balance" :class="{ muted: balanceViewOf(group.balance).muted }">
                                <span class="k">{{ balanceViewOf(group.balance).label }}</span>
                                <b class="v">{{ balanceViewOf(group.balance).value }}</b>
                                <span v-if="balanceViewOf(group.balance).unit" class="u">{{ balanceViewOf(group.balance).unit }}</span>
                                <span v-if="group.balance.soonSum !== null" class="n soon">即将过期 {{ fmtAmount(group.balance.soonSum) }}</span>
                            </span>
                            <span
                                v-if="group.sortRule"
                                class="grp-sort"
                                title="网关当前启用的排序规则（只读，改规则请到 Agent2API 网关）"
                            >↕ {{ group.sortRule }}</span>
                            <span class="grp-spacer"></span>
                            <span class="grp-fold">{{ collapsed.has(group.id) ? '▸' : '▾' }}</span>
                        </div>
                    </div>
                    <table v-if="!collapsed.has(group.id)" class="acct-table">
                        <colgroup>
                            <col class="col-order" />
                            <col class="col-account" />
                            <col class="col-proxy" />
                            <col class="col-conn" />
                            <col class="col-status" />
                            <col class="col-limit" />
                            <col class="col-models" />
                            <col class="col-expiry" />
                            <col class="col-usage" />
                            <col class="col-checkin" />
                            <col class="col-detail" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th class="ta-center">顺序</th>
                                <th>账号</th>
                                <th class="ta-center">代理</th>
                                <th class="ta-center">连接数</th>
                                <th class="ta-center">状态</th>
                                <th class="ta-center">限流</th>
                                <th class="ta-center">模型</th>
                                <th class="ta-center">有效期</th>
                                <th class="ta-center">余额</th>
                                <th class="ta-center">今日已签</th>
                                <th class="ta-center">操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr
                                v-for="account in group.pageAccounts"
                                :key="account.id"
                                class="acct-row"
                                :class="{ 'row-disabled': !account.enabled }"
                            >
                                <td class="cell-order"><span class="order-rank">#{{ account.rank }}</span></td>
                                <td class="cell-account">
                                    <div class="acct-name" :title="account.id">{{ account.name }}</div>
                                    <div class="acct-sub">
                                        <span v-if="account.uid" class="sub-item" title="账号 uid">uid {{ account.uid }}</span>
                                        <span class="sub-item mono" title="账号 ID 后 8 位">{{ account.shortId }}</span>
                                    </div>
                                </td>
                                <td class="cell-proxy" :title="proxyTitle(account)">
                                    <span class="proxy-pill">{{ proxyText(account) }}</span>
                                </td>
                                <td class="cell-conn">
                                    <span v-if="account.connections > 0" class="conn-count" :title="`${account.connections} 个请求正在使用该账号`">{{ account.connections }}</span>
                                </td>
                                <td class="cell-status">
                                    <span class="chip status" :class="statusMeta(account).cls" :title="statusMeta(account).title">
                                        <i class="chip-dot"></i>{{ statusMeta(account).text }}
                                    </span>
                                </td>
                                <td class="cell-limit">
                                    <span class="chip status" :class="limitMeta(account).cls" :title="limitMeta(account).title">
                                        <i class="chip-dot"></i>{{ limitMeta(account).text }}
                                    </span>
                                </td>
                                <td class="cell-models" :title="modelsTitle(account)">{{ modelsText(account) }}</td>
                                <td class="cell-expiry" :title="expiryTitle(account)">{{ expiryText(account) }}</td>
                                <td class="cell-usage">
                                    <div class="usage-box" :class="usageState(account).kind" :title="usageState(account).title">
                                        <!-- 窗口型额度（Tabbit / 豆包工作 / DuMate 等）：逐窗口一行 -->
                                        <template v-if="usageState(account).windows.length">
                                            <div
                                                v-for="row in usageState(account).windows"
                                                :key="row.id"
                                                class="usage-window"
                                                :class="row.tone"
                                            >
                                                <div class="usage-window-head">
                                                    <span class="usage-window-label">{{ row.label }}</span>
                                                    <span class="usage-window-view">{{ row.percentText || row.view }}</span>
                                                </div>
                                                <div v-if="row.percent !== null" class="usage-meter">
                                                    <span class="usage-meter-rest" :style="{ width: `${row.percent}%` }"></span>
                                                </div>
                                            </div>
                                        </template>
                                        <!-- 单读数：可用 X 单位（或上游给的紧凑串） -->
                                        <template v-else>
                                            <div class="usage-line">
                                                <span class="usage-sum">{{ usageState(account).text }}</span>
                                                <span v-if="todayBadge(account)" class="usage-today">今天 {{ todayBadge(account) }}</span>
                                            </div>
                                            <div v-if="usageState(account).percent !== null" class="usage-meter">
                                                <span class="usage-meter-rest" :style="{ width: `${usageState(account).percent}%` }"></span>
                                            </div>
                                        </template>
                                    </div>
                                </td>
                                <td class="cell-checkin">
                                    <span v-if="account.checkedInToday" class="chip status ok" :title="`已签（${fmtFullTime(account.checkedInAt)}）`">
                                        <i class="chip-dot"></i>已签
                                    </span>
                                    <span v-else class="cell-empty">—</span>
                                </td>
                                <td class="cell-detail">
                                    <button class="btn small" title="查看该账号的只读详情" @click="openDetail(account)">详情</button>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="acct-footer">
                    <span class="footer-note">共 {{ summary.accounts }} 个账号 · 当前显示 {{ totalVisible }} 行 · {{ filteredGroups.length }} 个渠道</span>
                    <span class="footer-note">只读快照 · 不参与转发决策</span>
                </div>
        </section>

        <div v-if="detailAccount" class="acct-modal-mask" @click.self="detailAccount = null">
            <div class="acct-modal">
                <div class="acct-modal-head">
                    <div>
                        <div class="acct-modal-title">{{ detailAccount.name }}</div>
                        <div class="acct-modal-sub">{{ detailAccount.providerLabel }} · 只读详情</div>
                    </div>
                    <button class="btn small" @click="detailAccount = null">关闭</button>
                </div>
                <dl class="acct-detail-list">
                    <div v-for="row in detailRows(detailAccount)" :key="row.label" class="acct-detail-row">
                        <dt>{{ row.label }}</dt>
                        <dd :title="row.value">{{ row.value }}</dd>
                    </div>
                </dl>
                <div v-if="detailModelNames(detailAccount).length" class="acct-detail-usage">
                    <div class="acct-detail-label">渠道模型（{{ detailModelNames(detailAccount).length }} 个）</div>
                    <pre class="acct-detail-pre">{{ detailModelNames(detailAccount).join('\n') }}</pre>
                </div>
                <div class="acct-detail-usage">
                    <div class="acct-detail-label">余额明细</div>
                    <dl v-if="detailUsageLines(detailAccount).length" class="acct-detail-list">
                        <div
                            v-for="line in detailUsageLines(detailAccount)"
                            :key="`${line.name}-${line.view}`"
                            class="acct-detail-row"
                        >
                            <dt>{{ line.name }}</dt>
                            <dd>{{ line.view }}</dd>
                        </div>
                    </dl>
                    <pre v-else class="acct-detail-pre">{{ usageTitle(detailAccount) }}</pre>
                </div>
            </div>
        </div>
    </div>
</template>