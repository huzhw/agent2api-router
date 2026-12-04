<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInputNumber, NSwitch } from 'naive-ui';
import { fetchReserveStatus, runReserveRotate, saveReserveConfig } from '../api.js';
import { fmtClock } from '../format.js';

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

/** 逐号结果（新的在前，最多 200 条够看）。 */
const resultRows = computed(() => {
    const items = status.value?.today?.items ?? [];
    return [...items].slice(-200).reverse();
});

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

        <!-- 渠道表：区间可编辑，右侧是今天会写成什么 -->
        <section class="reserve-card">
            <div class="reserve-table-head">
                <div>
                    <div class="reserve-table-title">按渠道配置</div>
                    <div class="reserve-table-sub">
                        单位跟该渠道余额读数一致；百分比渠道填 2~5，积分渠道按量级填。留空 = 这个渠道不配。
                    </div>
                </div>
            </div>
            <table class="reserve-table">
                <thead>
                    <tr>
                        <th>渠道</th>
                        <th class="ta-center">账号</th>
                        <th class="ta-center">当前余额</th>
                        <th class="ta-center">最小值</th>
                        <th class="ta-center">最大值</th>
                        <th class="ta-center">今天阈值</th>
                        <th class="ta-center">预计跳过</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="row in (status?.providers ?? [])" :key="row.provider">
                        <td>
                            <div class="reserve-provider">{{ row.label }}</div>
                            <div class="reserve-provider-id">{{ row.provider }}</div>
                        </td>
                        <td class="ta-center">{{ row.accountCount }}</td>
                        <td class="ta-center reserve-mono">{{ rangeText(row) }}</td>
                        <td class="ta-center">
                            <NInputNumber
                                v-model:value="providerEdits[row.provider].min"
                                size="small"
                                :min="0"
                                :step="1"
                                :precision="2"
                                placeholder="不配"
                                class="reserve-num"
                            />
                        </td>
                        <td class="ta-center">
                            <NInputNumber
                                v-model:value="providerEdits[row.provider].max"
                                size="small"
                                :min="0"
                                :step="1"
                                :precision="2"
                                placeholder="不配"
                                class="reserve-num"
                            />
                        </td>
                        <td class="ta-center reserve-mono">{{ thresholdText(row) }}</td>
                        <td class="ta-center">
                            <span v-if="row.rule" class="chip status" :class="row.willSkip > 0 ? 'warn' : 'ok'">
                                <i class="chip-dot"></i>{{ row.willSkip }} 个
                            </span>
                            <span v-else class="muted-text">—</span>
                        </td>
                    </tr>
                </tbody>
            </table>
        </section>

        <!-- 逐号结果 -->
        <section class="reserve-card">
            <div class="reserve-table-head">
                <div>
                    <div class="reserve-table-title">今天逐号结果</div>
                    <div class="reserve-table-sub">
                        只改「余额低于阈值跳过」这一条，Token 规则与其它条件组原样保留；写完逐号回读核对。
                    </div>
                </div>
            </div>
            <table class="reserve-table">
                <thead>
                    <tr>
                        <th>渠道</th>
                        <th>账号</th>
                        <th class="ta-center">阈值</th>
                        <th class="ta-center">结果</th>
                        <th>说明</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="item in resultRows" :key="item.accountId">
                        <td>{{ item.provider }}</td>
                        <td>{{ item.name }}</td>
                        <td class="ta-center reserve-mono">{{ item.threshold }}</td>
                        <td class="ta-center">
                            <span class="chip status" :class="STATUS_CLASS[item.status] ?? 'muted'">
                                <i class="chip-dot"></i>{{ STATUS_TEXT[item.status] ?? item.status }}
                            </span>
                        </td>
                        <td>{{ item.message ?? (item.previous !== undefined && item.previous !== null ? `原阈值 ${item.previous}` : '') }}</td>
                    </tr>
                    <tr v-if="resultRows.length === 0">
                        <td colspan="5" class="reserve-empty">今天还没跑过；打开开关保存，或点「立即轮换」</td>
                    </tr>
                </tbody>
            </table>
        </section>
    </div>
</template>

<style scoped>
/* 整页按内容自然高度排，不锁视口 */
.reserve-page {
    display: flex;
    flex-direction: column;
    gap: 10px;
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

/* ── 表格 ─────────────────────────────────────────────── */
.reserve-table-head {
    padding: 12px 16px 6px;
}

.reserve-table-title {
    font-size: 13px;
    font-weight: 600;
}

.reserve-table-sub {
    font-size: 11px;
    color: var(--muted);
    margin-top: 2px;
}

.reserve-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
}

.reserve-table th,
.reserve-table td {
    padding: 8px 12px;
    border-top: 1px dashed #e5e9f5;
    text-align: left;
    vertical-align: middle;
}

.reserve-table th {
    color: var(--muted);
    font-weight: 500;
    background: #fafbff;
}

.reserve-provider {
    font-weight: 600;
}

.reserve-provider-id {
    font-size: 11px;
    color: var(--muted);
    margin-top: 1px;
}

.reserve-mono {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}

.reserve-num {
    width: 96px;
}

.reserve-empty {
    text-align: center;
    color: var(--muted);
    padding: 18px 12px;
}
</style>
