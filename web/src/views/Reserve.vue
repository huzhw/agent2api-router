<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInputNumber, NSwitch } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import { providerTint } from '../providerTint.js';
import { fetchReserveStatus, runReserveRotate, saveReserveConfig } from '../api.js';
import { fmtClock, fmtAmount } from '../format.js';

/**
 * 保留积分页：按渠道配「余额低于多少就跳过」，每天自动轮换成一个新值写回网关。
 *
 * 页面回答四件事：
 *   ① 开关与时刻 —— 总开关、每天几点轮换、今天跑没跑、正在跑没有；
 *   ② 每个渠道的区间 —— min / max（单位跟该渠道余额读数一致）、账号数、当前余额范围；
 *   ③ 今天实际会写成什么 —— 不写网关就能预览（后端按日期播种算好），以及按当前余额预计跳过几个号；
 *   ④ 最近一轮逐号结果 —— 写入 / 已一致 / 跳过 / 失败，失败带原因。
 *
 * 刻意不做的事：不在页面里直接算阈值（算法只有后端一份，页面只做预览与保存），
 * 也不在页面里拼 PATCH 请求（写网关只走任务的逐号串行通道）。
 */
const REFRESH_MS = 10000;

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
/** 折叠状态：按 provider 记，独立于接口快照，10 秒轮询不会把用户折叠的卡弹开 */
const collapsed = ref(new Set());
let timer = null;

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
    }
}

/** 今天这一轮的状态徽章。 */
const todayChips = computed(() => {
    const today = status.value?.today;
    if (!today) {
        return [];
    }
    const items = Array.isArray(today.items) ? today.items : [];
    const count = code => items.filter(item => item.status === code).length;
    return [
        { text: today.doneToday ? `今天 ${today.date} 已轮换` : '今天还没轮换', cls: today.doneToday ? 'ok' : 'muted' },
        { text: `写入 ${count('done')}`, cls: 'ok' },
        { text: `已一致 ${count('unchanged')}`, cls: 'info' },
        { text: `跳过 ${count('skipped')}`, cls: 'warn' },
        { text: `失败 ${count('failed')}`, cls: count('failed') > 0 ? 'danger' : 'muted' }
    ];
});

/** 每个渠道的结果小计：写入 / 已一致 / 跳过 / 失败。 */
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
    skipped: '已跳过',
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

/** 今天实际阈值：几个不同值 + 预计跳过数。 */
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

/** 说明列：优先失败原因，其次原阈值；两者都没有就是空串。 */
function noteText(item) {
    if (item.message) {
        return item.message;
    }
    if (item.previous !== undefined && item.previous !== null) {
        return `原阈值 ${item.previous}`;
    }
    return '';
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
            ? '已保存，正在按新配置重写今天的阈值（页面每 10 秒刷新）'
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

/** 保存后重载时不要再覆盖表单（同一份配置，避免闪烁）。 */
let applyingRemote = false;

onMounted(() => {
    pull();
    timer = setInterval(() => {
        pull();
    }, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
});
</script>

<template>
    <div class="reserve-page">
        <div class="acct-toolbar reserve-toolbar">
            <span class="muted-text acct-toolbar-note">
                每天把网关的「余额低于阈值跳过」换成一个新值：号不会被打到 0，余额查询和账号状态都还在
            </span>
            <div class="acct-toolbar-actions">
                <span class="refresh-note">每 10 秒刷新 · {{ fmtClock(nowMs) }}</span>
                <button class="btn small" @click="toggleAll">{{ allCollapsed ? '展开全部' : '折叠全部' }}</button>
                <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                <button class="btn small" :disabled="rotating" @click="rotate(false)">
                    {{ rotating ? '轮换中…' : '立即轮换' }}
                </button>
                <button class="btn small" :disabled="rotating" @click="rotate(true)">强制重跑今天</button>
                <button class="btn small primary" :disabled="saving || !dirty" @click="save">
                    {{ saving ? '保存中…' : '保存' }}
                </button>
            </div>
        </div>

        <div v-if="error" class="plan-notice danger">{{ error }}</div>
        <div v-else-if="notice" class="plan-notice">{{ notice }}</div>

        <section class="reserve-card">
            <div class="reserve-head">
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
                <div class="reserve-chips">
                    <span v-for="chip in todayChips" :key="chip.text" class="chip status" :class="chip.cls">
                        <i class="chip-dot"></i>{{ chip.text }}
                    </span>
                    <span v-if="status?.today?.finishedAt" class="chip status muted">
                        <i class="chip-dot"></i>上次 {{ fmtClock(status.today.finishedAt) }}
                    </span>
                </div>
            </div>
        </section>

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
                    <div class="grp-band-inner">
                        <span v-if="row.rank" class="grp-rank">第 {{ row.rank }} 顺位</span>
                        <ProviderLogo :provider="row.provider" :label="row.label" :size="20" :radius="5" />
                        <span class="grp-name">{{ row.label }}</span>
                        <span class="reserve-provider-id">{{ row.provider }}</span>
                        <span class="grp-stat">{{ row.accountCount }} 个号</span>
                        <span class="grp-stat">余额 {{ rangeText(row) }}</span>
                        <span class="grp-stat">
                            今天
                            <b v-if="row.thresholds" class="reserve-plan-value">{{ thresholdText(row) }}</b>
                            <span v-else>—</span>
                        </span>
                        <span v-if="row.rule" class="chip status" :class="row.willSkip > 0 ? 'warn' : 'ok'">
                            <i class="chip-dot"></i>预计跳过 {{ row.willSkip }} 个
                        </span>
                        <span v-else class="chip status muted"><i class="chip-dot"></i>未配置</span>
                        <span class="grp-spacer"></span>
                        <span v-if="row.items.length > 0" class="reserve-result-line">
                            结果 写入 {{ row.counts.done }} · 一致 {{ row.counts.unchanged }} · 跳过 {{ row.counts.skipped }}
                            <b v-if="row.counts.failed > 0" class="reserve-failed">· 失败 {{ row.counts.failed }}</b>
                        </span>
                        <span class="grp-fold">{{ collapsed.has(row.provider) ? '▸' : '▾' }}</span>
                    </div>
                </div>

                <template v-if="!collapsed.has(row.provider)">
                    <!-- 兜底卡（结果里有、账号表里没有的号）没有编辑态，只展示结果 -->
                    <div v-if="providerEdits[row.provider]" class="reserve-config-row">
                        <span class="reserve-config-label">区间</span>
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
                    </div>
                    <table class="reserve-table">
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
                            <tr v-for="item in row.items" :key="item.accountId">
                                <td>{{ item.name }}</td>
                                <td class="ta-center reserve-mono">{{ balanceText(item) }}</td>
                                <td class="ta-center reserve-mono">{{ item.threshold }}</td>
                                <td class="ta-center">
                                    <span class="chip status" :class="STATUS_CLASS[item.status] ?? 'muted'">
                                        <i class="chip-dot"></i>{{ STATUS_TEXT[item.status] ?? item.status }}
                                    </span>
                                </td>
                                <td class="reserve-note" :title="noteText(item)">{{ noteText(item) }}</td>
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

.reserve-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}

.reserve-card {
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--panel);
    box-shadow: var(--shadow);
    overflow: hidden;
}

/* ── 头部：开关 + 时刻 + 今日汇总 ───────────────────────── */
.reserve-head {
    display: flex;
    align-items: center;
    gap: 24px;
    padding: 12px 16px;
    flex-wrap: wrap;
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
    color: var(--ink);
}

.reserve-time-note {
    font-size: 11px;
    color: var(--muted);
}

.reserve-chips {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    margin-left: auto;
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

/* 卡头信息比账号页多，窄屏时允许换行，不挤成一条 */
.reserve-groups .grp-band-inner {
    flex-wrap: wrap;
    row-gap: 4px;
}

.reserve-provider-id {
    font-size: 10.5px;
    color: var(--muted);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}

/* 今天阈值：真正会写进网关的数字，用品牌色单独拎出来 */
.reserve-plan-value {
    color: var(--brand);
    font-weight: 600;
}

/* 卡头右侧的结果小计；有失败时红色单独拎出来 */
.reserve-result-line {
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}

.reserve-failed {
    color: var(--danger);
    font-weight: 600;
}

/* ── 卡内：区间编辑带 ─────────────────────────────────── */
.reserve-config-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    flex-wrap: wrap;
    border-bottom: 1px solid #f0f2f7;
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

/* ── 卡内：逐号结果表 ─────────────────────────────────── */
.reserve-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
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
    background: #f8fafc;
    border-bottom: 1px solid var(--line-strong);
}

.reserve-table tbody tr:last-child td {
    border-bottom: none;
}

/* 行 hover 提亮一档：卡片本身带渠道底色，白一点比灰一点自然 */
.reserve-table tbody tr:hover td {
    background: rgba(255, 255, 255, 0.72);
}

.reserve-mono {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-variant-numeric: tabular-nums;
}

/* 说明列：超长省略，完整内容挂 title */
.reserve-note {
    max-width: 380px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.reserve-empty {
    text-align: center;
    color: var(--muted);
    padding: 16px 12px;
}
</style>
