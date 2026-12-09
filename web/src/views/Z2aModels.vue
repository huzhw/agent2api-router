<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccess, fetchZcode2apiPool } from '../api.js';

/**
 * zcode2api 模型目录（只读）：它对外暴露哪些模型、每个模型背后有多少号能接。
 *
 * 模型清单来自它自己的库（账号 capabilities 汇总），跟网关的模型目录不是同一份：
 * 网关里为它登记的自定义提供商只挂了它愿意转发的子集。
 * 这里的模型 id 大小写敏感，调用时按原样传给 zcode2api（网关按精确匹配转发）。
 */
const REFRESH_MS = 30000;

const access = ref(null);
const pool = ref(null);
const loading = ref(false);
const error = ref('');
let timer = null;

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        access.value = await fetchAccess();
        if (access.value?.zcode2api?.enabled) {
            pool.value = await fetchZcode2apiPool();
        } else {
            pool.value = null;
        }
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

/** 按模型统计「有几个号声明了这个能力」：账号 capabilities 形如 glm-5.4 / glm-5.3-flash */
const models = computed(() => {
    const accounts = Array.isArray(pool.value?.accounts) ? pool.value.accounts : [];
    const map = new Map();
    for (const account of accounts) {
        for (const raw of account.capabilities || []) {
            const id = String(raw).replace(/^model:/, '');
            if (!id) {
                continue;
            }
            const current = map.get(id) ?? { id, accounts: 0 };
            current.accounts += 1;
            map.set(id, current);
        }
    }
    /** 额度汇总里的 total/remaining 一并拼上，页面能一眼看到这个模型还有没有量 */
    const quota = new Map((pool.value?.models || []).map(row => [String(row.model).toLowerCase(), row]));
    return [...map.values()]
        .map(row => {
            const hit = quota.get(row.id.toLowerCase());
            return {
                ...row,
                remaining: hit ? hit.remaining : null,
                total: hit ? hit.total : null
            };
        })
        .sort((a, b) => a.id.localeCompare(b.id));
});

const disabled = computed(() => access.value?.zcode2api?.enabled !== true);

/** KPI 读数（纯展示汇总）：号池账号数 / 有额度读数的模型 / 额度已耗尽的模型 */
const summary = computed(() => {
    let withQuota = 0;
    let exhausted = 0;
    for (const row of models.value) {
        if (row.remaining !== null && row.remaining !== undefined) {
            withQuota += 1;
            if (Number(row.remaining) <= 0) {
                exhausted += 1;
            }
        }
    }
    const accounts = Array.isArray(pool.value?.accounts) ? pool.value.accounts : [];
    return { accounts: accounts.length, withQuota, exhausted };
});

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
            Zcode2API 对外能接的模型（只读）：来自号池里每个号声明的能力，不是网关的模型目录。
        </p>

        <div v-if="error" class="z2a-alert danger" role="alert">
            <span class="z2a-alert-title">读取模型目录失败</span>
            <span class="z2a-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>

        <section class="z2a-card">
            <header class="z2a-card-head">
                <div class="z2a-ident">
                    <span class="z2a-mark">Z2</span>
                    <div class="z2a-ident-text">
                        <div class="z2a-title">模型目录（只读）</div>
                        <div class="z2a-sub">每个模型后面有几个号能接；调用时用这里的模型 ID（大小写敏感）。</div>
                    </div>
                </div>
                <div class="z2a-actions">
                    <span class="z2a-refresh">每 30 秒自动刷新 · {{ models.length }} 个模型</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </header>

            <!-- 模型覆盖：只做展示汇总，不参与模型统计 -->
            <div v-if="pool && !disabled && models.length > 0" class="z2a-kpis">
                <span class="z2a-kpi">模型 <strong>{{ models.length }}</strong></span>
                <span class="z2a-kpi">号池账号 <strong>{{ summary.accounts }}</strong></span>
                <span class="z2a-kpi info">有额度读数 <strong>{{ summary.withQuota }}</strong></span>
                <span class="z2a-kpi" :class="{ 'is-alert': summary.exhausted > 0 }">
                    额度耗尽 <strong>{{ summary.exhausted }}</strong>
                </span>
            </div>

            <div v-if="loading && !access" class="z2a-skeleton" aria-hidden="true">
                <div v-for="n in 5" :key="n" class="z2a-skeleton-row">
                    <span class="z2a-skeleton-bar w34"></span>
                    <span class="z2a-skeleton-bar w10"></span>
                    <span class="z2a-skeleton-bar w14"></span>
                    <span class="z2a-skeleton-bar w14"></span>
                </div>
            </div>
            <div v-else-if="!access" class="z2a-empty">
                <span class="z2a-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <circle cx="12" cy="12" r="8" />
                        <path d="M12 8v4.5" />
                        <path d="M12 15.8v.2" />
                    </svg>
                </span>
                <div class="z2a-empty-title">没有读到接入读数</div>
                <div class="z2a-empty-text">接口没有返回 Zcode2API 接入块；点右上角「刷新」重试。</div>
            </div>
            <div v-else-if="disabled" class="z2a-empty">
                <span class="z2a-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="4" y="4" width="16" height="16" rx="3" />
                        <path d="M8 9h8" />
                        <path d="M8 12.5h8" />
                        <path d="M8 16h5" />
                    </svg>
                </span>
                <div class="z2a-empty-title">接入已停用</div>
                <div class="z2a-empty-text">到「接入总览」打开开关后再看；停用只影响 Router 选路。</div>
            </div>
            <div v-else-if="models.length === 0" class="z2a-empty">
                <span class="z2a-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="4" y="4" width="16" height="16" rx="3" />
                        <path d="M8 9h8" />
                        <path d="M8 12.5h8" />
                        <path d="M8 16h5" />
                    </svg>
                </span>
                <div class="z2a-empty-title">号池里还没有可用模型</div>
                <div class="z2a-empty-text">先到 Zcode2API 控制台（18799）授权账号，再回来看模型清单。</div>
            </div>
            <div v-else class="z2a-table-wrap">
                <table class="z2a-table">
                    <colgroup>
                        <col class="col-model" />
                        <col class="col-accounts" />
                        <col class="col-quota" />
                        <col class="col-quota" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>模型 ID</th>
                            <th class="num">可用账号</th>
                            <th class="num">剩余额度</th>
                            <th class="num">总额度</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in models" :key="row.id">
                            <td class="mono ellipsis" :title="row.id">{{ row.id }}</td>
                            <td class="num">{{ row.accounts }}</td>
                            <td class="num" :class="{ 'bad-text': row.remaining !== null && Number(row.remaining) <= 0 }">
                                {{ row.remaining === null ? '未查询' : row.remaining }}
                            </td>
                            <td class="num">{{ row.total === null ? '未查询' : row.total }}</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <footer class="z2a-foot">
                <span>调用时用这里的模型 ID（大小写敏感，网关按精确匹配转发）</span>
                <span>要加模型在 Zcode2API 控制台（18799）操作</span>
            </footer>
        </section>
    </div>
</template>

<style scoped>
/* ── zcode2api 模型目录：白卡 + 模型清单表 ──────────────
   令牌统一取 styles.css 的 :root；本页只做版式，不改模型统计。 */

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

/* 覆盖汇总：软底细边胶囊，数值等宽 */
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

/* 表格：固定布局，模型 ID 吃剩余宽度 */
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
    width: 52%;
}

.z2a-table col.col-accounts {
    width: 16%;
}

.z2a-table col.col-quota {
    width: 16%;
}

.z2a-table thead th {
    padding: 8px 12px;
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
    padding: 0 12px;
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
}

.ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bad-text {
    color: var(--danger);
}

/* 加载骨架 */
.z2a-skeleton {
    padding: 4px 12px 8px;
}

.z2a-skeleton-row {
    display: flex;
    align-items: center;
    gap: 24px;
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

.z2a-skeleton-bar.w34 {
    width: 34%;
}

.z2a-skeleton-bar.w14 {
    width: 14%;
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

    .z2a-table tbody td {
        transition: none;
    }
}
</style>
