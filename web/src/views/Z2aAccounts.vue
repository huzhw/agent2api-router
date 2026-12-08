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
            zcode2api 自己的号池（只读）：与网关的账号表不是同一份，别混着看。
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
                        <div class="z2a-sub">每个号的状态、能力与额度桶；账号增删和授权在 zcode2api 控制台（18799）操作。</div>
                    </div>
                </div>
                <div class="z2a-actions">
                    <span class="z2a-refresh">每 20 秒自动刷新 · {{ accounts.length }} 个号</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </header>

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
                <div class="z2a-empty-text">到 zcode2api 控制台（18799）授权一个账号，同步后这里就会出现。</div>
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
                <span>只读 · 账号增删与授权在 zcode2api 控制台（18799）</span>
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
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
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
}

.z2a-ident {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
}

.z2a-mark {
    width: 28px;
    height: 28px;
    flex: 0 0 28px;
    border-radius: var(--radius-sm);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: var(--brand-soft);
    color: var(--brand);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.4px;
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
    background: var(--surface-2);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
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
}

.z2a-table tbody tr:last-child td {
    border-bottom: none;
}

.z2a-table tbody tr:hover td {
    background: #fafbfc;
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
    background: var(--ok-soft);
    color: var(--ok);
}

.z2a-pill.warn {
    border-color: #fde68a;
    background: var(--warn-soft);
    color: var(--warn);
}

.z2a-pill.muted {
    border-color: var(--line);
    background: #f1f3f8;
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
    background: linear-gradient(90deg, #eef1f5 25%, #f8f9fb 37%, #eef1f5 63%);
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

/* 空态：图标 + 两句说明 */
.z2a-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding: 30px 16px 32px;
    text-align: center;
}

.z2a-empty-icon {
    width: 34px;
    height: 34px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: var(--surface-2);
    border: 1px solid var(--line);
    color: var(--faint);
    margin-bottom: 4px;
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
    background: var(--surface-2);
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
</style>
