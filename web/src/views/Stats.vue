<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import ReportListCard from '../components/ReportListCard.vue';
import CacheRateCard from '../components/CacheRateCard.vue';
import { ensureIcons } from '../icons.js';
import { fetchAccessBrief, fetchLedgerByChannel, fetchOverviewBrief, fetchState } from '../api.js';
import { fmtClock, fmtInt, fmtMoney, fmtTokensZh } from '../format.js';
import { maskAccountName } from '../mask.js';

/**
 * 统计页（只读报表）：上半区是「月度渠道表」（按月份 × 渠道看调用量 / token / 积分 / 价值），
 * 点行展开该渠道这个月的模型明细；下半区是运行概览搬来的四张报表卡
 * （Top 提供商 / Top 账号 / 模型用量 / 缓存命中率）。
 *
 * 数据源：
 * - 月度渠道表 = /api/router/ledger/by-channel（两层折叠账 + 今天活水，口径见 ledger.js）；
 * - 四张报表卡 = /api/router/overview-brief 的 report / cacheRates（网关 request_daily）。
 *
 * 口径说明（页头固定一行）：月度表只统计「经过 Agent2API 网关」的调用；
 * 直连上游的调用（如 ZCode 直连 Kimi）不在网关账本里，对不上官方面板属正常，不是漏账。
 *
 * 传了 accessId（如 magpie）= 某家接入复用统计页：只显示报表四卡（该接入自己的 brief），
 * 月度渠道账本期只做了 Agent2API（agent2api_usage_daily），接入模式下不显示。
 *
 * 月份下拉：后端把账本里出现过的月份全部下发（months），切换即重查；
 * 60 秒自动刷新只重查当前选中月份，不重置选择。
 */
const REFRESH_MS = 60 * 1000;

const props = defineProps({
    accessId: { type: String, default: '' }
});
const isAccess = computed(() => Boolean(props.accessId));

// ── 月度渠道表状态 ──
const month = ref('');
const stat = ref(null);
const statError = ref('');
const statLoading = ref(false);
/** 展开的渠道行（provider 键集合）；空 provider 的行用 '(none)' 键 */
const expanded = ref(new Set());
/** 显示零用量渠道（挂着没跑量的，默认关） */
const showZeroRows = ref(false);
/** 显示已从网关删除的历史渠道（默认关） */
const showRemovedRows = ref(false);
const statUpdatedAt = ref(0);

// ── 报表卡状态（与运行概览同源：brief.report / brief.cacheRates）──
const brief = ref(null);
const briefError = ref('');
// 渠道显示名：与流水页同一份共享元信息（state.channels）
const state = ref(null);
/** state 是否已成功读到：没读到时不能把行标成「已删除渠道」，否则会把加载中误标成已删 */
const stateReady = ref(false);

let timer = null;
let statSeq = 0;

/** 错误对象 → 一句中文（接口错话优先，其次 String(error)） */
function errorTextOf(error) {
    if (error && error.message) {
        return String(error.message);
    }
    return String(error);
}

/** 数组兜底：不是数组一律给空数组（显式判，不用三元） */
function listOf(value) {
    if (Array.isArray(value)) {
        return value;
    }
    return [];
}

async function loadStat(force = false) {
    // 切月加载中再点刷新：直接跳过（防抖，避免旧响应覆盖新选择）
    if (statLoading.value && !force) {
        return;
    }
    statLoading.value = true;
    const seq = statSeq + 1;
    statSeq = seq;
    try {
        const data = await fetchLedgerByChannel(month.value);
        if (seq !== statSeq) {
            return;
        }
        stat.value = data;
        statError.value = '';
        // 首次进入：把后端回落的月份写回下拉（下拉选项来自后端 months，保证选中值在列表里）
        if (!month.value && data && data.month) {
            month.value = data.month;
        }
        statUpdatedAt.value = Date.now();
    } catch (error) {
        if (seq !== statSeq) {
            return;
        }
        statError.value = errorTextOf(error);
    } finally {
        if (seq === statSeq) {
            statLoading.value = false;
        }
    }
}

async function loadBrief() {
    try {
        if (isAccess.value) {
            const data = await fetchAccessBrief(props.accessId);
            let nextBrief = null;
            if (data && data.brief) {
                nextBrief = data.brief;
            }
            brief.value = nextBrief;
            let nextState = null;
            if (data && data.state) {
                nextState = data.state;
            }
            state.value = nextState;
            if (nextState) {
                stateReady.value = true;
            }
        } else {
            brief.value = await fetchOverviewBrief(false);
        }
        briefError.value = '';
    } catch (error) {
        briefError.value = errorTextOf(error);
    }
}

async function loadAll() {
    // 接入模式：只有报表卡（该接入自己的 brief），不查 Agent2API 的月度账本
    if (isAccess.value) {
        await Promise.allSettled([loadBrief()]);
        return;
    }
    // 月度表与报表卡分开拉：一个失败不拖垮另一个
    await Promise.allSettled([loadStat(false), loadBrief()]);
}

function startPolling() {
    if (timer) {
        return;
    }
    timer = setInterval(() => {
        if (document.hidden) {
            return;
        }
        loadAll();
    }, REFRESH_MS);
}

function stopPolling() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}

/** 切月份：重查当前月（下拉选项来自后端 months，切完不重置展开行） */
function onMonthChange() {
    loadStat(false);
}

/** 展开行切换：再点一次收起 */
function toggleExpand(key) {
    const next = new Set(expanded.value);
    if (next.has(key)) {
        next.delete(key);
    } else {
        next.add(key);
    }
    expanded.value = next;
}

onMounted(async () => {
    ensureIcons();
    startPolling();
    // 月度表与报表卡并行拉，失败不互相拖
    loadAll();
    if (!isAccess.value) {
        try {
            state.value = await fetchState();
            stateReady.value = true;
        } catch {
            state.value = null;
        }
    }
});

onBeforeUnmount(stopPolling);

// ── 月度表读数展示 ──

/** 后端可提供的月份选项：months 缺省给当前月 */
const monthOptions = computed(() => {
    let list = [];
    if (stat.value && Array.isArray(stat.value.months)) {
        list = stat.value.months.slice();
    }
    let current = month.value;
    if (stat.value && stat.value.month) {
        current = stat.value.month;
    }
    if (current && !list.includes(current)) {
        list.unshift(current);
    }
    return list;
});

/** 占比条宽度：以卡面第一名为满格，其余线性折算（与报表卡同一写法） */
function shareBar(share, max) {
    const value = Number(share) || 0;
    const base = Number(max) || 0;
    if (base <= 0 || value <= 0) {
        return '0%';
    }
    return `${((value / base) * 100).toFixed(2)}%`;
}

/** 渠道行：把后端行变成模板行；空渠道垫底、其余 token 降序（后端已排好，这里只加工展示字段） */
const channelRows = computed(() => {
    let list = [];
    if (stat.value && Array.isArray(stat.value.channels)) {
        list = stat.value.channels;
    }
    let totalTokens = 0;
    if (stat.value && stat.value.totals) {
        totalTokens = Number(stat.value.totals.totalTokens) || 0;
    }
    let max = 0;
    for (const item of list) {
        const value = Number(item.totalTokens) || 0;
        if (value > max) {
            max = value;
        }
    }
    // 占比条以「本月第一名」为满格：第一名 share 换算成 100% 基准
    let maxShare = 0;
    if (totalTokens > 0) {
        maxShare = Math.round((max / totalTokens) * 1000) / 10;
    }
    return list.map(item => {
        const key = channelKeyOf(item.provider);
        const nameInfo = channelNameOf(item.provider);
        const share = Number(item.share) || 0;
        const requests = Number(item.requests) || 0;
        const tokens = Number(item.totalTokens) || 0;
        // 「这个月用过没有」：调用数与 token 都是 0 就是没用过（渠道挂着但没跑量）
        const used = requests > 0 || tokens > 0;
        let models = [];
        if (Array.isArray(item.models)) {
            models = item.models;
        }
        return {
            key,
            label: nameInfo.text,
            removed: nameInfo.removed,
            used,
            provider: item.provider,
            requests: fmtInt(item.requests),
            okc: fmtInt(item.okc),
            tokens: fmtTokensZh(item.totalTokens),
            prompt: fmtTokensZh(item.promptTokens),
            completion: fmtTokensZh(item.completionTokens),
            cached: fmtTokensZh(item.cachedTokens),
            credit: fmtMoney(item.credit),
            costCny: fmtMoney(item.costCny),
            costCnyGateway: fmtMoney(item.costCnyGateway),
            unpriced: Number(item.unpriced) || 0,
            shareText: `${share}%`,
            bar: shareBar(share, maxShare),
            models: models.map(m => {
                let modelName = '';
                if (m.model) {
                    modelName = m.model;
                } else {
                    modelName = '(未知模型)';
                }
                return {
                    model: modelName,
                    requests: fmtInt(m.requests),
                    tokens: fmtTokensZh(m.totalTokens),
                    cached: fmtTokensZh(m.cachedTokens),
                    credit: fmtMoney(m.credit),
                    costCny: fmtMoney(m.costCny),
                    shareText: `${Number(m.share) || 0}%`
                };
            })
        };
    });
});

/**
 * 首屏只留「这个月用过、且渠道还在网关里」的行：
 * - 零用量渠道（挂着没跑量）默认不展示 —— 是噪音，不是报表；
 * - 已从网关删除的渠道默认收进「历史渠道」区 —— 名字无留存，放首屏也只是裸 id；
 * 两个开关（默认关）留着，想核对全量时点开。
 */
const visibleRows = computed(() => {
    const rows = channelRows.value;
    if (showZeroRows.value) {
        return rows;
    }
    return rows.filter(row => {
        if (!row.used) {
            return false;
        }
        if (row.removed && !showRemovedRows.value) {
            return false;
        }
        return true;
    });
});

/** 被折叠掉的行数（工具栏提示用：让人知道「还有多少行没显示」） */
const hiddenCount = computed(() => channelRows.value.length - visibleRows.value.length);

/** 渠道行的稳定 key：空渠道用固定占位键 */
function channelKeyOf(provider) {
    let key = '';
    if (provider !== null && provider !== undefined) {
        key = String(provider);
    }
    if (!key) {
        return '(none)';
    }
    return key;
}

/** 合计行：渠道合计 + 未计价行数（模型算不出官方价时如实带出，不混进金额） */
const totalsRow = computed(() => {
    if (!stat.value || !stat.value.totals) {
        return null;
    }
    const totals = stat.value.totals;
    return {
        requests: fmtInt(totals.requests),
        tokens: fmtTokensZh(totals.totalTokens),
        prompt: fmtTokensZh(totals.promptTokens),
        completion: fmtTokensZh(totals.completionTokens),
        cached: fmtTokensZh(totals.cachedTokens),
        credit: fmtMoney(totals.credit),
        costCny: fmtMoney(totals.costCny),
        costCnyGateway: fmtMoney(totals.costCnyGateway),
        unpriced: Number(totals.unpriced) || 0
    };
});

/** 月度表卡头右侧：数据口径（月行 / 日行 + 活水）与失败原因 */
const statSubText = computed(() => {
    if (!stat.value) {
        return '';
    }
    const parts = [];
    if (stat.value.source === 'month') {
        parts.push('历史月行（已折叠定格）');
    } else if (stat.value.live) {
        parts.push('日行 + 今天活水');
    } else {
        parts.push('日行');
    }
    if (stat.value.liveError) {
        parts.push('今天活水读不到（网关库不可用），今天用账本快照');
    }
    return parts.join(' · ');
});

/** 页头口径说明（基础说明 + 数据源口径） */
const statNoteText = computed(() => {
    const base = '口径：只统计经过 Agent2API 网关的调用；直连上游的调用不在此账内';
    const sub = statSubText.value;
    if (sub) {
        return `${base} · ${sub}`;
    }
    return base;
});

/** 报表卡面板卡头说明 */
const cardsNoteText = computed(() => {
    if (isAccess.value) {
        return '该接入的 Top 报表与缓存命中率（只读）';
    }
    return 'Top 报表与缓存命中率（全部有账以来，网关 request_daily 口径）';
});

// ── 报表卡（与运行概览同源同写法）──

/** 报表卡读数：brief.report 缺失为 null */
const report = computed(() => {
    if (brief.value && brief.value.report) {
        return brief.value.report;
    }
    return null;
});

/** 缓存四窗：brief.cacheRates 缺失为 null */
const briefRates = computed(() => {
    if (brief.value && brief.value.cacheRates) {
        return brief.value.cacheRates;
    }
    return null;
});

/** 账期副题：全部 · MM-DD 起 · N 天 */
const reportSub = computed(() => {
    const data = report.value;
    if (!data || !data.since) {
        return '全部有账以来';
    }
    return `全部 · ${data.since.slice(5)} 起 · ${data.days} 天`;
});

/** 账期合计：提供商卡头右侧一行 */
const reportTotalText = computed(() => {
    const data = report.value;
    if (!data) {
        return '';
    }
    return `合计 ${fmtTokensZh(data.totalTokens)} tok · ${fmtInt(data.totalRequests)} 次`;
});

/** 榜单前 4 名合计占比 */
function topShareOf(list) {
    let rows = [];
    if (Array.isArray(list)) {
        rows = list.slice(0, 4);
    }
    if (rows.length === 0) {
        return '';
    }
    const share = rows.reduce((total, item) => total + (Number(item.share) || 0), 0);
    return `前 ${rows.length} 占 ${share.toFixed(1)}%`;
}

const accountTopShare = computed(() => topShareOf(report.value ? report.value.accounts : null));
const modelTopShare = computed(() => topShareOf(report.value ? report.value.models : null));

/** 元 → 两位小数 + 千分位；没读到写「—」 */
function fmtCny(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return '—';
    }
    return number.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 渠道 id → 展示名（state.channels 直查；state 没读到时空表回落原 id） */
const channelLabelMap = computed(() => {
    const map = new Map();
    let channels = [];
    if (state.value && Array.isArray(state.value.channels)) {
        channels = state.value.channels;
    }
    for (const channel of channels) {
        let label = channel.label;
        if (!label) {
            label = channel.channelId;
        }
        if (!label) {
            label = channel.id;
        }
        map.set(channel.id, label);
        if (channel.channelId) {
            map.set(channel.channelId, label);
        }
    }
    return map;
});

/**
 * 渠道显示名：state.channels 直查（渠道卡与 Top 卡同一份数据源，中文全称都在这）。
 * 取不到名分两种情况，处理不同：
 * - state 还没读到（加载中）：先显示原 id，别急着下「已删除」的结论；
 * - state 已读到而账本渠道不在里面：说明这个渠道已从网关移除（账号清单与目录都没有它），
 *   名称无留存，只能显示原 id —— 模板用 removed 标记配灰色「已删除」徽标。
 */
function channelNameOf(provider) {
    let key = '';
    if (provider !== null && provider !== undefined) {
        key = String(provider);
    }
    if (!key) {
        return { text: '未记录渠道', removed: false };
    }
    const mapped = channelLabelMap.value.get(key);
    if (mapped) {
        return { text: mapped, removed: false };
    }
    // 复合键（接入id::渠道id）：按裸渠道 id 再查一次（Agent2API 的账本存裸 id，这里兜底反向）
    const separator = key.indexOf('::');
    if (separator > 0) {
        const bare = key.slice(separator + 2);
        const bareMapped = channelLabelMap.value.get(bare);
        if (bareMapped) {
            return { text: bareMapped, removed: false };
        }
    }
    if (!stateReady.value) {
        return { text: key, removed: false };
    }
    return { text: key, removed: true };
}

/** 报表卡行显示名：查得到用中文名；查不到且 state 已就绪 → 原 id +「历史渠道」标注 */
function labelForProvider(provider) {
    const info = channelNameOf(provider);
    if (info.removed) {
        return `${info.text}（历史渠道）`;
    }
    return info.text;
}

/** Top 提供商：前 4 行 */
const providerRows = computed(() => {
    let list = [];
    if (report.value && Array.isArray(report.value.providers)) {
        list = report.value.providers;
    }
    const max = Math.max(0, ...list.map(item => Number(item.share) || 0));
    return list.slice(0, 4).map(item => {
        const label = labelForProvider(item.provider);
        return {
            key: item.provider,
            label,
            meta: `${fmtInt(item.requests)} 次`,
            value: `${fmtTokensZh(item.tokens)} tok`,
            pct: `${item.share}%`,
            bar: shareBar(item.share, max),
            tip: `${label}：token ${fmtInt(item.tokens)} · 调用 ${fmtInt(item.requests)} 次 · ≈¥${fmtCny(item.costCny)}`
        };
    });
});

/** Top 账号：前 4 行，副题是所属渠道（账号名走脱敏） */
const accountRows = computed(() => {
    let list = [];
    if (report.value && Array.isArray(report.value.accounts)) {
        list = report.value.accounts;
    }
    const max = Math.max(0, ...list.map(item => Number(item.share) || 0));
    return list.slice(0, 4).map(item => {
        // 老账行可能没带 provider，这时只显示账号名，不硬编渠道
        let provider = '';
        if (item.provider) {
            provider = labelForProvider(item.provider);
        }
        let accountName = '';
        if (item.accountName) {
            accountName = item.accountName;
        } else {
            accountName = '未命名账号';
        }
        const label = maskAccountName(accountName);
        let providerText = '';
        if (provider) {
            providerText = `（${provider}）`;
        }
        return {
            key: item.accountId,
            label,
            meta: provider,
            value: `${fmtTokensZh(item.tokens)} tok`,
            pct: `${item.share}%`,
            bar: shareBar(item.share, max),
            tip: `${label}${providerText}：token ${fmtInt(item.tokens)} · 调用 ${fmtInt(item.requests)} 次 · ≈¥${fmtCny(item.costCny)}`
        };
    });
});

/** 模型用量：前 4 行 */
const modelRows = computed(() => {
    let list = [];
    if (report.value && Array.isArray(report.value.models)) {
        list = report.value.models;
    }
    const max = Math.max(0, ...list.map(item => Number(item.share) || 0));
    return list.slice(0, 4).map(item => {
        let tip = `${item.model}：token ${fmtInt(item.tokens)} · 调用 ${fmtInt(item.requests)} 次 · ≈¥${fmtCny(item.costCny)}`;
        if (Array.isArray(item.aliases) && item.aliases.length > 0) {
            tip += `\n并入上游名：${item.aliases.join('、')}`;
        }
        return {
            key: item.model,
            label: item.model,
            value: `${fmtTokensZh(item.tokens)} tok`,
            pct: `${item.share}%`,
            bar: shareBar(item.share, max),
            tip
        };
    });
});

/** 报表整卡悬停：总量 + 前 5 名逐条 */
function reportTipOf(kind) {
    const data = report.value;
    if (!data) {
        return '报表没读到（网关 request_daily 不可用），显示「—」不是 0。';
    }
    let items = [];
    if (Array.isArray(data[kind])) {
        items = data[kind];
    }
    const lines = items.map((item, index) => {
        let name = '';
        if (kind === 'providers') {
            name = labelForProvider(item.provider);
        } else if (kind === 'accounts') {
            let provider = '';
            if (item.provider) {
                provider = labelForProvider(item.provider);
            }
            let accountName = '';
            if (item.accountName) {
                accountName = item.accountName;
            } else {
                accountName = '未命名账号';
            }
            const account = maskAccountName(accountName);
            if (provider) {
                name = `${account}（${provider}）`;
            } else {
                name = account;
            }
        } else {
            name = item.model;
        }
        return `${index + 1}. ${name} · ${fmtInt(item.tokens)} tok · ≈¥${fmtCny(item.costCny)}（${item.share}%）`;
    });
    let text = `全部有账以来（${data.since} 起 · ${data.days} 天）：token ${fmtInt(data.totalTokens)} · 调用 ${fmtInt(data.totalRequests)} 次 · ≈¥${fmtCny(data.totalCostCny)}\n`
        + lines.join('\n');
    if (kind === 'providers') {
        text += '\n同上游历史渠道 id 已归并（主条目删了只剩插件条目时，旧账并到当前渠道）';
    }
    return text;
}

const providerTip = computed(() => reportTipOf('providers'));
const accountTip = computed(() => reportTipOf('accounts'));
const modelUsageTip = computed(() => reportTipOf('models'));
</script>

<template>
    <div class="account-page">
        <section v-if="!isAccess" class="acct-panel">
            <div class="acct-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">月份</span>
                    <select v-model="month" class="stats-month-select" @change="onMonthChange">
                        <option v-for="item in monthOptions" :key="item" :value="item">{{ item }}</option>
                    </select>
                </div>
                <span class="muted-text acct-toolbar-note">{{ statNoteText }}</span>
                <div class="acct-field">
                    <span class="acct-field-label">显示</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: showRemovedRows }" title="显示已从网关删除的历史渠道（名称无留存，只剩原始 id）" @click="showRemovedRows = !showRemovedRows">历史渠道</button>
                        <button class="seg-btn" :class="{ active: showZeroRows }" title="显示这个月一次都没用过的渠道" @click="showZeroRows = !showZeroRows">零用量</button>
                    </div>
                </div>
                <span v-if="hiddenCount > 0" class="muted-text acct-toolbar-note">已折叠 {{ hiddenCount }} 行</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 月表更新于 {{ fmtClock(statUpdatedAt) }}</span>
                    <button class="btn small" :disabled="statLoading" title="重读账本读数，不写任何东西" @click="loadStat(true)">刷新</button>
                </div>
            </div>

            <div v-if="statError" class="plan-notice danger">月度统计读取失败：{{ statError }}（保留上次数据）</div>

            <!-- 月度渠道表：一行一个渠道，点行展开该月模型明细 -->
            <div class="stats-table-wrap">
                <table class="plan-table stats-table">
                    <thead>
                        <tr>
                            <th class="col-chan">渠道</th>
                            <th class="col-num">调用</th>
                            <th class="col-num">总 Token</th>
                            <th class="col-num">输入</th>
                            <th class="col-num">输出</th>
                            <th class="col-num">缓存命中</th>
                            <th class="col-num">积分</th>
                            <th class="col-num">折合官方价值(¥)</th>
                            <th class="col-num">网关成本(¥)</th>
                            <th class="col-share">Token 占比</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-if="visibleRows.length === 0">
                            <td colspan="10" class="stats-empty">
                                <span v-if="statLoading">读取中…</span>
                                <span v-else>这个月没有经过网关的调用记录</span>                            </td>
                        </tr>
                        <template v-for="row in visibleRows" :key="row.key">
                            <tr
                                class="stats-row"
                                :title="`${row.label}：token ${row.tokens} · 调用 ${row.requests} 次 · 未计价 ${row.unpriced} 行（点行展开模型明细）`"
                                @click="toggleExpand(row.key)"
                            >
                                <td class="col-chan">
                                    <span class="stats-caret" :class="{ open: expanded.has(row.key) }">▸</span>
                                    <ProviderLogo v-if="row.provider" :provider="row.provider" :label="row.label" :size="18" :radius="4" />
                                    <span class="stats-chan-name">{{ row.label }}</span>
                                    <span v-if="row.removed" class="stats-removed" title="该渠道已不在网关当前渠道表里（多半已删除），历史名称无留存">已删除渠道</span>
                                </td>
                                <td class="col-num">{{ row.requests }}</td>
                                <td class="col-num"><b>{{ row.tokens }}</b></td>
                                <td class="col-num">{{ row.prompt }}</td>
                                <td class="col-num">{{ row.completion }}</td>
                                <td class="col-num">{{ row.cached }}</td>
                                <td class="col-num">{{ row.credit }}</td>
                                <td class="col-num">{{ row.costCny }}</td>
                                <td class="col-num">{{ row.costCnyGateway }}</td>
                                <td class="col-share">
                                    <span class="stats-bar"><i :style="{ width: row.bar }"></i></span>
                                    <span class="stats-pct">{{ row.shareText }}</span>
                                </td>
                            </tr>
                            <tr v-if="expanded.has(row.key)">
                                <td colspan="10" class="stats-models">
                                    <table class="plan-table stats-model-table">
                                        <thead>
                                            <tr>
                                                <th class="col-chan">模型（{{ row.label }}）</th>
                                                <th class="col-num">调用</th>
                                                <th class="col-num">总 Token</th>
                                                <th class="col-num">缓存命中</th>
                                                <th class="col-num">积分</th>
                                                <th class="col-num">折合官方价值(¥)</th>
                                                <th class="col-share">占全月</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            <tr v-for="m in row.models" :key="m.model">
                                                <td class="col-chan">{{ m.model }}</td>
                                                <td class="col-num">{{ m.requests }}</td>
                                                <td class="col-num">{{ m.tokens }}</td>
                                                <td class="col-num">{{ m.cached }}</td>
                                                <td class="col-num">{{ m.credit }}</td>
                                                <td class="col-num">{{ m.costCny }}</td>
                                                <td class="col-share">{{ m.shareText }}</td>
                                            </tr>
                                            <tr v-if="row.models.length === 0">
                                                <td colspan="7" class="stats-empty">该渠道这个月没有模型明细</td>
                                            </tr>
                                        </tbody>
                                    </table>
                                </td>
                            </tr>
                        </template>
                        <tr v-if="totalsRow" class="stats-totals">
                            <td class="col-chan">合计（{{ stat.month }}）</td>
                            <td class="col-num">{{ totalsRow.requests }}</td>
                            <td class="col-num"><b>{{ totalsRow.tokens }}</b></td>
                            <td class="col-num">{{ totalsRow.prompt }}</td>
                            <td class="col-num">{{ totalsRow.completion }}</td>
                            <td class="col-num">{{ totalsRow.cached }}</td>
                            <td class="col-num">{{ totalsRow.credit }}</td>
                            <td class="col-num">{{ totalsRow.costCny }}</td>
                            <td class="col-num">{{ totalsRow.costCnyGateway }}</td>
                            <td class="col-share">100%</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </section>

        <!-- 报表四卡：从运行概览搬来（Top 提供商 / Top 账号 / 模型用量 / 缓存命中率） -->
        <section class="acct-panel stats-cards-panel">
            <div class="acct-toolbar">
                <span class="acct-toolbar-note">{{ cardsNoteText }}</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">随页面 60 秒节奏刷新</span>
                </div>
            </div>
            <div v-if="briefError" class="plan-notice info">报表卡读取失败：{{ briefError }}（四卡可能显示「—」）</div>
            <div class="stats-cards">
                <ReportListCard
                    title="Top 提供商"
                    :sub="reportSub"
                    :extra="reportTotalText"
                    tone="indigo"
                    :rows="providerRows"
                    :tip="providerTip"
                    empty-text="报表没读到"
                />
                <ReportListCard
                    title="Top 账号"
                    :sub="reportSub"
                    :extra="accountTopShare"
                    tone="teal"
                    :rows="accountRows"
                    :tip="accountTip"
                    empty-text="报表没读到"
                />
                <ReportListCard
                    title="模型用量"
                    :sub="reportSub"
                    :extra="modelTopShare"
                    tone="violet"
                    :rows="modelRows"
                    :tip="modelUsageTip"
                    empty-text="报表没读到"
                />
                <CacheRateCard :rates="briefRates" />
            </div>
        </section>
    </div>
</template>

<style scoped>
/* 月份下拉：跟工具栏其他控件同高 */
.stats-month-select {
    height: 26px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--panel);
    color: var(--text);
    padding: 0 8px;
    font-size: 12px;
}

/* 月度表容器：自然增高，整页交给浏览器滚动 */
.stats-table-wrap {
    padding: 0 12px 12px;
}

/* 列宽：渠道列弹性，数值列窄、右对齐 */
.stats-table .col-chan {
    width: 22%;
    text-align: left;
}
.stats-table .col-num {
    width: 9%;
    text-align: right;
    white-space: nowrap;
}
.stats-table .col-share {
    width: 12%;
    white-space: nowrap;
}

/* 渠道行可点：hover 反馈 + 展开箭头 */
.stats-row {
    cursor: pointer;
}
.stats-row:hover td {
    background: color-mix(in srgb, var(--primary) 5%, transparent);
}
.stats-caret {
    display: inline-block;
    width: 14px;
    color: var(--muted);
    transition: transform 0.15s ease;
}
.stats-caret.open {
    transform: rotate(90deg);
}
.stats-chan-name {
    margin-left: 4px;
    font-weight: 600;
}
/* 已从网关移除的渠道：原始 id 保留 + 灰色徽标说明，不冒充成正常渠道 */
.stats-removed {
    margin-left: 6px;
    padding: 1px 5px;
    border-radius: 4px;
    background: #f1f2f6;
    color: var(--muted);
    font-size: 10.5px;
    white-space: nowrap;
}

/* 占比条：细条 + 百分数 */
.stats-bar {
    display: inline-block;
    width: 70px;
    height: 6px;
    border-radius: 3px;
    background: var(--line);
    overflow: hidden;
    vertical-align: middle;
    margin-right: 6px;
}
.stats-bar i {
    display: block;
    height: 100%;
    background: var(--primary);
    border-radius: 3px;
}
.stats-pct {
    font-size: 11px;
    color: var(--muted);
}

/* 模型明细：嵌套表缩进、淡底 */
.stats-models {
    background: color-mix(in srgb, var(--primary) 3%, transparent);
}
.stats-model-table {
    margin: 4px 0 4px 18px;
}
.stats-model-table .col-chan {
    text-align: left;
}
.stats-model-table .col-num {
    text-align: right;
    white-space: nowrap;
}
.stats-model-table .col-share {
    white-space: nowrap;
}

/* 合计行：加粗顶线 */
.stats-totals td {
    border-top: 2px solid var(--line);
    font-weight: 600;
    background: #fbfcff;
}

/* 空态与错误条 */
.stats-empty {
    text-align: center;
    color: var(--muted);
    padding: 18px 0;
}

/* 报表四卡区 */
.stats-cards-panel {
    margin-top: 14px;
}
.stats-cards {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 12px;
    padding: 12px;
}
@media (max-width: 1400px) {
    .stats-cards {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}
@media (max-width: 900px) {
    .stats-cards {
        grid-template-columns: 1fr;
    }
}
</style>
