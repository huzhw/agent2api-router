<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchZcode2apiPool } from '../api.js';
import { maskAccountName } from '../mask.js';
import { fmtDateTime } from '../format.js';

/**
 * zcode2api 账号池（只读）：每个号的状态、能力、冷却、额度桶。
 *
 * 数据来自 zcode2api 自己的库（accounts 表 + last_balance 快照），
 * 与网关账号页完全分开——两边号池不同源，混在一起会看不出谁是谁。
 */
const REFRESH_MS = 20000;

const pool = ref(null);
const loading = ref(false);
const error = ref('');
let timer = null;

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        pool.value = await fetchZcode2apiPool();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

const accounts = computed(() => Array.isArray(pool.value?.accounts) ? pool.value.accounts : []);
const disabled = computed(() => pool.value?.enabled === false);

/** 状态分布（只做展示统计：按徽章的 ok / warn / muted 归并，不改状态判定） */
const toneCount = computed(() => {
    const count = { ok: 0, warn: 0, muted: 0 };
    for (const row of accounts.value) {
        const tone = statusMeta(row.status).cls;
        if (tone === 'ok') {
            count.ok += 1;
        } else if (tone === 'warn') {
            count.warn += 1;
        } else {
            count.muted += 1;
        }
    }
    return count;
});

/**
 * 状态 → 中文 + 徽章色。状态词是契约层的固定词表（active / limited / disabled / expired /
 * relogin / unverified / unknown），认不出的原样显示、配色走中性 —— 不猜业务含义。
 */
function statusMeta(status) {
    const value = String(status ?? '').toLowerCase();
    if (value === 'active') {
        return { text: '正常', cls: 'ok' };
    }
    if (value === 'limited') {
        return { text: '限流中', cls: 'warn' };
    }
    if (value === 'expired') {
        return { text: '已过期', cls: 'warn' };
    }
    if (value === 'relogin') {
        return { text: '要重登', cls: 'warn' };
    }
    if (value === 'disabled') {
        return { text: '已停用', cls: 'muted' };
    }
    if (value === 'unverified') {
        return { text: '未验证', cls: 'muted' };
    }
    if (value === '') {
        return { text: '未知', cls: 'muted' };
    }
    return { text: value, cls: 'muted' };
}

/** 冷却剩余：有过期时间才显示，否则给空串 */
function cooldownText(until) {
    if (!until) {
        return '';
    }
    const remain = Number(until) - Date.now();
    if (remain <= 0) {
        return '';
    }
    const minutes = Math.ceil(remain / 60000);
    return `冷却 ${minutes} 分钟`;
}

onMounted(() => {
    pull();
    timer = setInterval(pull, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});
</script>

<template>
    <div class="z2a-page">
        <p class="z2a-intro">
            Zcode2API 自己的号池（只读）：与网关的账号表不是同一份，别混着看。
        </p>

        <div v-if="error" class="z2a-alert danger" role="alert">
            <span class="z2a-alert-title">读取账号池失败</span>
            <span class="z2a-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>

        <section class="z2a-card">
            <header class="z2a-card-head">
                <div class="z2a-ident">
                    <span class="z2a-mark">Z2</span>
                    <div class="z2a-ident-text">
                        <div class="z2a-title">账号池（只读）</div>
                        <div class="z2a-sub">每个号的状态、能力与额度桶；账号增删和授权在 Zcode2API 控制台（18799）操作。</div>
                    </div>
                </div>
                <div class="z2a-actions">
                    <span class="z2a-refresh">每 20 秒自动刷新 · {{ accounts.length }} 个号</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </header>

            <!-- 状态分布：只做展示统计，状态判定仍走 statusMeta -->
            <div v-if="pool && !disabled && accounts.length > 0" class="z2a-kpis">
                <span class="z2a-kpi">账号总数 <strong>{{ accounts.length }}</strong></span>
                <span class="z2a-kpi ok">正常 <strong>{{ toneCount.ok }}</strong></span>
                <span class="z2a-kpi warn">需关注 <strong>{{ toneCount.warn }}</strong></span>
                <span class="z2a-kpi muted">停用 / 未知 <strong>{{ toneCount.muted }}</strong></span>
            </div>

            <div v-if="loading && !pool" class="z2a-skeleton" aria-hidden="true">
                <div v-for="n in 5" :key="n" class="z2a-skeleton-row">
                    <span class="z2a-skeleton-bar w18"></span>
                    <span class="z2a-skeleton-bar w8"></span>
                    <span class="z2a-skeleton-bar w14"></span>
                    <span class="z2a-skeleton-bar w24"></span>
                    <span class="z2a-skeleton-bar w12"></span>
                    <span class="z2a-skeleton-bar w10"></span>
                </div>
            </div>
            <div v-else-if="!pool" class="z2a-empty">
                <span class="z2a-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <circle cx="12" cy="12" r="8" />
                        <path d="M12 8v4.5" />
                        <path d="M12 15.8v.2" />
                    </svg>
                </span>
                <div class="z2a-empty-title">没有读到账号池</div>
                <div class="z2a-empty-text">接口没有返回账号数据；点右上角「刷新」重试。</div>
            </div>
            <div v-else-if="disabled" class="z2a-empty">
                <span class="z2a-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <circle cx="12" cy="8" r="3.2" />
                        <path d="M5 19.2c0-3.3 3.1-5.4 7-5.4s7 2.1 7 5.4" />
                    </svg>
                </span>
                <div class="z2a-empty-title">接入已停用</div>
                <div class="z2a-empty-text">到「接入总览」打开开关后再看；停用只影响 Router 选路。</div>
            </div>
            <div v-else-if="accounts.length === 0" class="z2a-empty">
                <span class="z2a-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <circle cx="12" cy="8" r="3.2" />
                        <path d="M5 19.2c0-3.3 3.1-5.4 7-5.4s7 2.1 7 5.4" />
                    </svg>
                </span>
                <div class="z2a-empty-title">还没有账号</div>
                <div class="z2a-empty-text">到 Zcode2API 控制台（18799）授权一个账号，同步后这里就会出现。</div>
            </div>
            <div v-else class="z2a-table-wrap">
                <table class="z2a-table">
                    <colgroup>
                        <col class="col-account" />
                        <col class="col-status" />
                        <col class="col-capability" />
                        <col class="col-quota" />
                        <col class="col-lastok" />
                        <col class="col-note" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>账号</th>
                            <th>状态</th>
                            <th>能力</th>
                            <th>额度桶</th>
                            <th>最近成功</th>
                            <th>备注</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in accounts" :key="row.id">
                            <td class="cell-account">
                                <div class="acct-name ellipsis" :title="maskAccountName(row.label) || row.id.slice(0, 12)">
                                    {{ maskAccountName(row.label) || row.id.slice(0, 12) }}
                                </div>
                            </td>
                            <td>
                                <span
                                    class="z2a-pill"
                                    :class="statusMeta(row.status).cls"
                                >
                                    <i class="z2a-dot"></i>{{ statusMeta(row.status).text }}
                                </span>
                            </td>
                            <td class="cell-capability" :title="(row.capabilities || []).join(' / ') || '—'">
                                <span class="mono ellipsis">{{ (row.capabilities || []).join(' / ') || '—' }}</span>
                            </td>
                            <td class="cell-quota">
                                <span v-if="!(row.quotas || []).length" class="muted-text">—</span>
                                <div v-else class="bucket-list">
                                    <div
                                        v-for="bucket in row.quotas"
                                        :key="bucket.model"
                                        class="bucket-row"
                                        :title="`${bucket.model}：剩余 ${bucket.remaining ?? '—'} / 总量 ${bucket.total ?? '—'}`"
                                    >
                                        <span class="bucket-model ellipsis">{{ bucket.model }}</span>
                                        <span class="bucket-num">{{ bucket.remaining === null ? '—' : bucket.remaining }} / {{ bucket.total === null ? '—' : bucket.total }}</span>
                                    </div>
                                </div>
                            </td>
                            <td class="cell-time">
                                <span class="mono ellipsis" :title="fmtDateTime(row.lastOkAt)">{{ fmtDateTime(row.lastOkAt) }}</span>
                            </td>
                            <td class="cell-note" :title="row.lastError || cooldownText(row.cooldownUntil)">
                                <span v-if="row.lastError" class="bad-text ellipsis">{{ row.lastError }}</span>
                                <span v-else-if="cooldownText(row.cooldownUntil)" class="warn-text ellipsis">{{ cooldownText(row.cooldownUntil) }}</span>
                                <span v-else class="muted-text">—</span>
                            </td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <footer class="z2a-foot">
                <span>只读 · 账号增删与授权在 Zcode2API 控制台（18799）</span>
                <span>额度单位跟该渠道一致（token）</span>
            </footer>
        </section>
    </div>
</template>

<style scoped>
/* ── zcode2api 账号池：白卡 + 固定列宽表，额度桶逐行不重叠 ────
   令牌统一取 styles.css 的 :root；本页只做版式，不改取数逻辑。 */

.z2a-page {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.z2a-intro {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.6;
}

.z2a-card {
    background: var(--vr-surface-grad);
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    box-shadow: var(--vr-card-shadow);
    overflow: hidden;
}

.z2a-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
    padding: 14px 16px;
    border-bottom: 1px solid var(--line);
    background: var(--vr-surface-head);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

/* 接入徽标：品牌渐变 + 顶部内高光 */
.z2a-mark {
    width: 28px;
    height: 28px;
    flex: 0 0 28px;
    border-radius: var(--radius-sm);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: linear-gradient(135deg, #5f61ea 0%, #4f46e5 52%, #4338ca 100%);
    color: #ffffff;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.5px;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.30),
        0 1px 2px rgba(49, 46, 129, 0.20),
        0 8px 16px -10px rgba(79, 70, 229, 0.85);
}

.z2a-ident {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
}

.z2a-ident-text {
    min-width: 0;
}

.z2a-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
    line-height: 1.35;
}

.z2a-sub {
    margin-top: 2px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.4;
}

.z2a-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
}

.z2a-refresh {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
}

/* 状态分布：软底细边的小胶囊，颜色不单独表意（每颗都有文字标签） */
.z2a-kpis {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding: 10px 16px 12px;
}

.z2a-kpi {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    height: 24px;
    padding: 0 10px;
    border: 1px solid #e3e8f2;
    border-radius: 99px;
    background: linear-gradient(180deg, #fbfcff 0%, #f4f7fd 100%);
    color: var(--muted);
    font-size: 11px;
    line-height: 1;
}

.z2a-kpi strong {
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 12px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.z2a-kpi.ok {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
}

.z2a-kpi.ok strong {
    color: #047857;
}

.z2a-kpi.warn {
    border-color: #f5ddb0;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
}

.z2a-kpi.warn strong {
    color: #b45309;
}

.z2a-kpi.muted {
    color: var(--muted);
}

/* 表格：固定布局 + 百分比列宽，1366 宽不横向溢出 */
.z2a-table-wrap {
    min-width: 0;
    overflow: hidden;
}

.z2a-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
}

.z2a-table col.col-account {
    width: 18%;
}

.z2a-table col.col-status {
    width: 9%;
}

.z2a-table col.col-capability {
    width: 14%;
}

.z2a-table col.col-quota {
    width: 33%;
}

.z2a-table col.col-lastok {
    width: 13%;
}

.z2a-table col.col-note {
    width: 13%;
}

.z2a-table thead th {
    padding: 8px 10px;
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-align: left;
    border-bottom: 1px solid var(--line);
    white-space: nowrap;
}

.z2a-table tbody td {
    height: 38px;
    padding: 5px 10px;
    font-size: 12.5px;
    color: var(--text-soft);
    border-bottom: 1px solid #f2f4f7;
    vertical-align: middle;
    transition: background-color 0.15s ease;
}

.z2a-table tbody tr:last-child td {
    border-bottom: none;
}

.z2a-table tbody tr:hover td {
    background: #f3f7ff;
}

/* 账号列：单行省略，title 里带完整值 */
.cell-account {
    min-width: 0;
}

/* 能力列：可能列多个模型，单行省略，完整值在 title */
.cell-capability {
    min-width: 0;
}

.acct-name {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text);
}

/* 状态：细胶囊 + 状态点 */
.z2a-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 20px;
    padding: 0 8px;
    border-radius: 99px;
    border: 1px solid var(--line);
    background: var(--surface-2);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.z2a-pill.ok {
    border-color: #bbf7d0;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
}

.z2a-pill.warn {
    border-color: #fde68a;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    color: #b45309;
}

.z2a-pill.muted {
    border-color: var(--line);
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
}

.z2a-dot {
    width: 6px;
    height: 6px;
    flex: 0 0 6px;
    border-radius: 50%;
    background: currentColor;
}

/* 额度桶：每桶一行「模型 / 剩余 / 总量」，模型省略，数字右对齐 */
.cell-quota {
    min-width: 0;
}

.bucket-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: 104px;
    overflow-y: auto;
    padding: 1px 0;
    scrollbar-width: thin;
}

.bucket-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
    line-height: 1.45;
}

.bucket-model {
    min-width: 0;
    flex: 1;
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--text-soft);
}

.bucket-num {
    flex: 0 0 auto;
    font-family: var(--font-mono);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    color: var(--muted);
    white-space: nowrap;
}

.cell-time {
    min-width: 0;
    white-space: nowrap;
}

.cell-note {
    min-width: 0;
}

.mono {
    font-family: var(--font-mono);
    font-size: 12px;
}

.ellipsis {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.muted-text {
    color: var(--faint);
}

.bad-text {
    color: var(--danger);
}

.warn-text {
    color: var(--warn);
}

/* 加载骨架：与真实表格同列宽 */
.z2a-skeleton {
    padding: 4px 10px 8px;
}

.z2a-skeleton-row {
    display: flex;
    align-items: center;
    gap: 18px;
    height: 40px;
    border-bottom: 1px solid #f2f4f7;
}

.z2a-skeleton-bar {
    height: 9px;
    border-radius: 99px;
    background: linear-gradient(90deg, #eceff7 25%, #f9fbff 37%, #eceff7 63%);
    background-size: 400% 100%;
    animation: z2a-shimmer 1.4s ease infinite;
}

.z2a-skeleton-bar.w18 {
    width: 18%;
}

.z2a-skeleton-bar.w8 {
    width: 8%;
}

.z2a-skeleton-bar.w14 {
    width: 14%;
}

.z2a-skeleton-bar.w24 {
    width: 24%;
}

.z2a-skeleton-bar.w12 {
    width: 12%;
}

.z2a-skeleton-bar.w10 {
    width: 10%;
}

@keyframes z2a-shimmer {
    0% {
        background-position: 100% 0;
    }
    100% {
        background-position: -100% 0;
    }
}

/* 空态：图标光晕 + 顶部极淡品牌光 */
.z2a-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding: 30px 16px 32px;
    text-align: center;
    background: radial-gradient(420px 160px at 50% 0%, rgba(79, 70, 229, 0.05) 0%, rgba(79, 70, 229, 0) 72%);
}

.z2a-empty-icon {
    width: 36px;
    height: 36px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    border: 1px solid #e0e7fb;
    color: var(--brand);
    margin-bottom: 4px;
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.06),
        0 10px 22px -16px rgba(79, 70, 229, 0.60);
}

.z2a-empty-icon svg {
    width: 18px;
    height: 18px;
}

.z2a-empty-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-soft);
}

.z2a-empty-text {
    font-size: 12px;
    color: var(--muted);
    line-height: 1.5;
}

.z2a-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 16px;
    border-top: 1px solid var(--line);
    background: var(--vr-surface-head);
    color: var(--muted);
    font-size: 11.5px;
}

.z2a-alert {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 9px 12px;
    border-radius: var(--radius-sm);
    font-size: 12px;
    line-height: 1.5;
}

.z2a-alert.danger {
    border: 1px solid #fecaca;
    background: var(--danger-soft);
    color: #b91c1c;
}

.z2a-alert-title {
    font-weight: 600;
    white-space: nowrap;
}

.z2a-alert-text {
    flex: 1;
    min-width: 0;
    word-break: break-all;
}

/* 尊重系统「减少动态效果」：骨架流光与行过渡全部停掉 */
@media (prefers-reduced-motion: reduce) {
    .z2a-skeleton-bar {
        animation: none;
    }

    .z2a-table tbody td {
        transition: none;
    }
}
</style>
