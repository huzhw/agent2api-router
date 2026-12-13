<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchZcode2apiPool } from '../api.js';
import { fmtDateTime } from '../format.js';

/**
 * zcode2api 额度明细（只读）：按模型汇总所有账号的剩余 / 已用 / 总量与最近到期。
 *
 * 口径说明：这里的数字是「上游账号还剩多少」，跨账号合计；
 * 不是网关 key 的配额（key 配额是你在 zcode2api 里给网关设的上限，两回事）。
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

const rows = computed(() => Array.isArray(pool.value?.models) ? pool.value.models : []);
const disabled = computed(() => pool.value?.enabled === false);

/** KPI 汇总（纯展示）：模型数 / 有额度读数 / 剩余为 0 的模型 */
const summary = computed(() => {
    let withQuota = 0;
    let exhausted = 0;
    for (const row of rows.value) {
        if (row.remaining !== null && row.remaining !== undefined) {
            withQuota += 1;
            if (Number(row.remaining) <= 0) {
                exhausted += 1;
            }
        }
    }
    return { withQuota, exhausted };
});

/**
 * 剩余占比：总量为 0 不给百分比（不拿 0 除）。
 * null = 未查询，必须先判掉：Number(null) === 0 会把「没读到」画成 0%（红线：不拿 0 冒充未知）。
 */
function percentOf(row) {
    if (row.remaining === null || row.remaining === undefined || row.total === null || row.total === undefined) {
        return null;
    }
    const total = Number(row.total);
    const remaining = Number(row.remaining);
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(remaining)) {
        return null;
    }
    return Math.max(0, Math.min(100, Math.round((remaining / total) * 100)));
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
            按模型汇总全部账号的上游额度：剩余 / 已用 / 总量，以及最近的额度到期时刻（日额度每天 08:00 重置）。
        </p>

        <div v-if="error" class="z2a-alert danger" role="alert">
            <span class="z2a-alert-title">读取额度失败</span>
            <span class="z2a-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>

        <section class="z2a-card">
            <header class="z2a-card-head">
                <div class="z2a-ident">
                    <span class="z2a-mark">Z2</span>
                    <div class="z2a-ident-text">
                        <div class="z2a-title">额度明细（只读）</div>
                        <div class="z2a-sub">按模型跨账号合计；剩余为 0 说明该模型今天的额度已用尽。</div>
                    </div>
                </div>
                <div class="z2a-actions">
                    <span class="z2a-refresh">每 20 秒自动刷新 · {{ rows.length }} 个模型</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </header>

            <!-- 额度概览：只做展示汇总，占比与耗尽判定仍走 percentOf / 原字段 -->
            <div v-if="pool && !disabled && rows.length > 0" class="z2a-kpis">
                <span class="z2a-kpi">模型 <strong>{{ rows.length }}</strong></span>
                <span class="z2a-kpi info">有额度读数 <strong>{{ summary.withQuota }}</strong></span>
                <span class="z2a-kpi" :class="{ 'is-alert': summary.exhausted > 0 }">
                    剩余为 0 <strong>{{ summary.exhausted }}</strong>
                </span>
            </div>

            <div v-if="loading && !pool" class="z2a-skeleton" aria-hidden="true">
                <div v-for="n in 5" :key="n" class="z2a-skeleton-row">
                    <span class="z2a-skeleton-bar w24"></span>
                    <span class="z2a-skeleton-bar w10"></span>
                    <span class="z2a-skeleton-bar w12"></span>
                    <span class="z2a-skeleton-bar w10"></span>
                    <span class="z2a-skeleton-bar w10"></span>
                    <span class="z2a-skeleton-bar w8"></span>
                    <span class="z2a-skeleton-bar w12"></span>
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
                <div class="z2a-empty-title">没有读到额度数据</div>
                <div class="z2a-empty-text">接口没有返回额度读数；点右上角「刷新」重试。</div>
            </div>
            <div v-else-if="disabled" class="z2a-empty">
                <span class="z2a-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M4 18V9" />
                        <path d="M10 18V5" />
                        <path d="M16 18v-6" />
                        <path d="M21 18H3" />
                    </svg>
                </span>
                <div class="z2a-empty-title">接入已停用</div>
                <div class="z2a-empty-text">到「接入总览」打开开关后再看；停用只影响 Router 选路。</div>
            </div>
            <div v-else-if="rows.length === 0" class="z2a-empty">
                <span class="z2a-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M4 18V9" />
                        <path d="M10 18V5" />
                        <path d="M16 18v-6" />
                        <path d="M21 18H3" />
                    </svg>
                </span>
                <div class="z2a-empty-title">还没有额度读数</div>
                <div class="z2a-empty-text">账号未授权或库里没有余额快照；到 Zcode2API 控制台（18799）检查账号。</div>
            </div>
            <div v-else class="z2a-table-wrap">
                <table class="z2a-table">
                    <colgroup>
                        <col class="col-model" />
                        <col class="col-num" />
                        <col class="col-ratio" />
                        <col class="col-num" />
                        <col class="col-num" />
                        <col class="col-accounts" />
                        <col class="col-expiry" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>模型</th>
                            <th class="num">剩余</th>
                            <th class="num">占比</th>
                            <th class="num">已用</th>
                            <th class="num">总量</th>
                            <th class="num">账号数</th>
                            <th class="num" title="这一行额度（按模型汇总）的到期时刻；日额度每天 08:00 重置">额度到期</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in rows" :key="row.model">
                            <td class="mono ellipsis" :title="row.model">{{ row.model }}</td>
                            <td class="num" :class="{ 'bad-text': row.remaining !== null && Number(row.remaining) <= 0 }">
                                {{ row.remaining === null ? '—' : row.remaining }}
                            </td>
                            <td class="num">
                                <span v-if="percentOf(row) === null" class="muted-text">—</span>
                                <span v-else class="ratio-cell">
                                    <span class="ratio-track"><i class="ratio-fill" :class="{ low: percentOf(row) <= 15 }" :style="{ width: `${percentOf(row)}%` }"></i></span>
                                    <span class="ratio-text">{{ percentOf(row) }}%</span>
                                </span>
                            </td>
                            <td class="num">{{ row.used === null ? '—' : row.used }}</td>
                            <td class="num">{{ row.total === null ? '—' : row.total }}</td>
                            <td class="num">{{ row.accounts }}</td>
                            <td class="num mono" :title="fmtDateTime(row.expiresAt)">{{ fmtDateTime(row.expiresAt) }}</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <footer class="z2a-foot">
                <span>只读 · 数据源 Zcode2API 库的 accounts.last_balance 快照</span>
                <span>剩余为 0 的行说明该模型今天的额度已用尽</span>
            </footer>
        </section>
    </div>
</template>

<style scoped>
/* ── zcode2api 额度明细：数字右对齐 + 占比细条 + 等宽到期时间 ────
   令牌统一取 styles.css 的 :root；本页只做版式，不改额度计算。 */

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

.z2a-ident {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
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

/* 额度概览：软底细边胶囊 */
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

.z2a-kpi.info {
    border-color: #c4e5f8;
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
}

.z2a-kpi.info strong {
    color: #0369a1;
}

.z2a-kpi.is-alert {
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
}

.z2a-kpi.is-alert strong {
    color: #b91c1c;
}

/* 表格：固定布局，7 列在 1366 宽内不横向溢出 */
.z2a-table-wrap {
    min-width: 0;
    overflow: hidden;
}

.z2a-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
}

.z2a-table col.col-model {
    width: 28%;
}

.z2a-table col.col-num {
    width: 11%;
}

.z2a-table col.col-ratio {
    width: 14%;
}

.z2a-table col.col-accounts {
    width: 9%;
}

.z2a-table col.col-expiry {
    width: 16%;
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

.z2a-table thead th.num,
.z2a-table tbody td.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

.z2a-table tbody td {
    height: 38px;
    padding: 0 10px;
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

.mono {
    font-family: var(--font-mono);
    font-size: 12px;
    white-space: nowrap;
}

.ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bad-text {
    color: var(--danger);
}

.muted-text {
    color: var(--faint);
}

/* 占比：细轨道 + 百分比数字，两个模型之间不挤行 */
.ratio-cell {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    max-width: 100%;
}

.ratio-track {
    width: 42px;
    height: 5px;
    flex: 0 1 42px;
    border-radius: 99px;
    background: #e8ebf1;
    box-shadow: inset 0 1px 2px rgba(16, 24, 40, 0.06);
    overflow: hidden;
}

.ratio-fill {
    display: block;
    height: 100%;
    border-radius: 99px;
    background: linear-gradient(90deg, #6366f1 0%, #4f46e5 100%);
    transition: width 0.3s ease;
}

/* 剩余低：轨道转琥珀，但仍以右侧百分比数字为准（颜色不单独表意） */
.ratio-fill.low {
    background: linear-gradient(90deg, #f59e0b 0%, #d97706 100%);
}

.ratio-text {
    min-width: 34px;
    text-align: right;
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}

/* 加载骨架 */
.z2a-skeleton {
    padding: 4px 10px 8px;
}

.z2a-skeleton-row {
    display: flex;
    align-items: center;
    gap: 18px;
    height: 38px;
    border-bottom: 1px solid #f2f4f7;
}

.z2a-skeleton-bar {
    height: 9px;
    border-radius: 99px;
    background: linear-gradient(90deg, #eceff7 25%, #f9fbff 37%, #eceff7 63%);
    background-size: 400% 100%;
    animation: z2a-shimmer 1.4s ease infinite;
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

.z2a-skeleton-bar.w8 {
    width: 8%;
}

@keyframes z2a-shimmer {
    0% {
        background-position: 100% 0;
    }
    100% {
        background-position: -100% 0;
    }
}

/* 空态 */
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

/* 尊重系统「减少动态效果」 */
@media (prefers-reduced-motion: reduce) {
    .z2a-skeleton-bar {
        animation: none;
    }

    .z2a-table tbody td,
    .ratio-fill {
        transition: none;
    }
}
</style>
