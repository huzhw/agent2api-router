<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import { fetchGroupPlan, forceRefresh } from '../api.js';
import ModelName from '../components/ModelName.vue';
import Icon from '../components/Icon.vue';
import { fmtClock, accountShort } from '../format.js';
import { maskAccount } from '../mask.js';
import { accessIdOfRow, ensureChannelMeta, providerLabel, isCandidateProvider } from '../composables/useChannelMeta.js';
import AccessChip from '../components/AccessChip.vue';

/**
 * 模型池成员页（开发用）：8 个模型池的成员、可选账号与策略。
 * 只读；数据来自 router 的对账计划，不写网关。
 * 渠道显示名与账号短 id 走公共帮手（useChannelMeta / format）。
 */
const REFRESH_MS = 60 * 1000;

const pools = ref([]);
const keyword = ref('');
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
let timer = null;

/** 拉 router 本地对账计划里的模型池名单。 */
async function pullFromRouter() {
    const payload = await fetchGroupPlan();
    pools.value = Array.isArray(payload.pools) ? payload.pools : [];
    updatedAt.value = Date.now();
}

async function refreshLocal() {
    loading.value = true;
    error.value = '';
    try {
        await pullFromRouter();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

async function syncNow() {
    loading.value = true;
    error.value = '';
    try {
        await forceRefresh();
        await pullFromRouter();
        // 同步后顺手刷新渠道名；失败不影响池数据
        await ensureChannelMeta().catch(() => {});
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    refreshLocal();
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 provider id
    });
    timer = setInterval(refreshLocal, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

const filteredPools = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    if (!kw) {
        return pools.value;
    }
    return pools.value.filter(pool => (
        `${pool.id} ${pool.name} ${pool.model}`.toLowerCase().includes(kw)
    ));
});

const stats = computed(() => {
    let members = 0;
    let accounts = 0;
    for (const pool of filteredPools.value) {
        members += Number(pool.memberCount) || (pool.members?.length ?? 0);
        accounts += Number(pool.accountCount) || 0;
    }
    return { pools: filteredPools.value.length, members, accounts };
});
</script>

<template>
    <div class="account-page">
        <section class="acct-panel pools-panel">
            <header class="pools-head">
                <div class="pools-head-main">
                    <div class="pools-title-line">
                        <span class="pools-title">模型池成员</span>
                        <span class="pools-total">{{ filteredPools.length }} / {{ pools.length }} 个模型池</span>
                        <span class="pools-ro" title="只读：池成员增删去「能力档位」页">只读</span>
                    </div>
                    <p class="pools-sub">客户端直接使用的模型入口 · 只读：池成员的增删去「能力档位」页</p>
                </div>
                <div class="pools-head-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读 router 本地计划，不访问网关" @click="refreshLocal">刷新</button>
                    <button class="btn small" :disabled="loading" title="回 Agent2API 网关重拉模型池，再重读计划" @click="syncNow">同步</button>
                </div>
            </header>

            <div class="pools-toolbar">
                <div class="pools-field">
                    <span class="pools-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="模型池 / 模型 / 渠道…"
                        class="pools-search"
                    />
                </div>
                <span class="pools-toolbar-note">成员 = 渠道 × 模型条目 · 可选账号 = 成员挂载的账号合计</span>
            </div>

            <div class="pools-stats">
                <div class="pools-stat">
                    <span class="pools-stat-label">模型池</span>
                    <span class="pools-stat-value">{{ stats.pools }}</span>
                    <span class="pools-stat-hint">客户端直接用的模型入口</span>
                </div>
                <div class="pools-stat">
                    <span class="pools-stat-label">成员</span>
                    <span class="pools-stat-value">{{ stats.members }}</span>
                    <span class="pools-stat-hint">渠道 × 模型条目</span>
                </div>
                <div class="pools-stat">
                    <span class="pools-stat-label">可选账号</span>
                    <span class="pools-stat-value">{{ stats.accounts }}</span>
                    <span class="pools-stat-hint">成员挂载的账号合计</span>
                </div>
            </div>

            <div v-if="error" class="pools-notice danger">读取失败：{{ error }}（保留上次数据）</div>

            <div v-if="filteredPools.length === 0" class="pools-empty">
                <span class="pools-empty-icon"><Icon name="stack" /></span>
                <p>没有匹配的模型池</p>
                <span>等网关同步完成后这里会显示池名单；也可以换个关键词</span>
            </div>

            <div v-else class="pools-scroll">
                <section v-for="pool in filteredPools" :key="pool.id" class="pools-card">
                    <header class="pools-card-head">
                        <div class="pools-card-ident">
                            <span class="pools-badge">池</span>
                            <div class="pools-card-text">
                                <span class="pools-card-name" :title="pool.name || pool.id">{{ pool.name || pool.id }}</span>
                                <span class="pools-card-id" :title="`${pool.id} · ${pool.model}`">{{ pool.id }} · {{ pool.model }}</span>
                            </div>
                        </div>
                        <div class="pools-card-badges">
                            <span class="pools-pill">成员 {{ pool.memberCount }}</span>
                            <span class="pools-pill">可选账号 {{ pool.accountCount }}</span>
                            <span class="pools-pill muted" :title="`选择策略：${pool.strategy} · 粘性：${pool.sticky}`">{{ pool.strategy }} · {{ pool.sticky }}</span>
                        </div>
                    </header>
                    <table class="pools-table">
                        <colgroup>
                            <col class="c-provider" />
                            <col class="c-model" />
                            <col class="c-count" />
                            <col class="c-accounts" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>渠道</th>
                                <th>模型</th>
                                <th class="num">可选账号</th>
                                <th>账号（短 id）</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="member in pool.members" :key="member.id">
                                <td>
                                    <span class="pools-name" :title="providerLabel(member.provider, { withAccess: false })">{{ providerLabel(member.provider, { withAccess: false }) }}</span>
                                    <span v-if="isCandidateProvider(member.provider)" class="chip status warn" title="候选渠道：正常渠道繁忙时接第二梯队（正常能接时不参与）"><i class="chip-dot"></i>候选</span>
                                    <AccessChip :access-id="accessIdOfRow(member)" />
                                    <span class="pools-sub" :title="member.provider">{{ member.provider }}</span>
                                </td>
                                <td :title="'成员组 id：' + member.id">
                                    <ModelName :provider="member.provider" :model="member.model" />
                                </td>
                                <td class="num">{{ member.accounts.length }}</td>
                                <td>
                                    <span class="pools-accounts" :title="member.accounts.map(account => maskAccount(account)).join('、')">
                                        {{ member.accounts.slice(0, 4).map(account => maskAccount(accountShort(account))).join('、') }}
                                        <template v-if="member.accounts.length > 4"> +{{ member.accounts.length - 4 }}</template>
                                    </span>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="acct-footer pools-footer">
                <span class="footer-note">模型池 {{ pools.length }} 个 · 可选账号 {{ stats.accounts }} 条</span>
                <span class="footer-note">只读 · 改模型池成员去「能力档位」页</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 模型池成员页：白卡 + 池卡片 + 紧凑成员表（只在本页生效） ─────
   令牌统一取 styles.css 的 :root；本页只做版式，不改取数逻辑。 */

.pools-panel {
    min-width: 0;
}

/* 卡头：标题 13px/600 + 说明 12px，右侧刷新动作 */
.pools-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 12px 16px 10px;
    border-bottom: 1px solid var(--line);
}

.pools-head-main {
    min-width: 0;
}

.pools-title-line {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.pools-title {
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
}

.pools-total {
    color: var(--muted);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 只读徽标：与本组只读页同一口径（品牌软底 + 细边） */
.pools-ro {
    flex: 0 0 auto;
    padding: 0 8px;
    border: 1px solid #c7d2fe;
    border-radius: 99px;
    background: linear-gradient(180deg, #f5f7ff 0%, #eef2ff 100%);
    color: var(--brand);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 17px;
    letter-spacing: 0.02em;
    white-space: nowrap;
}

.pools-sub {
    margin: 3px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
}

.pools-head-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
    padding-top: 1px;
}

/* 筛选条 */
.pools-toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    padding: 9px 16px;
    border-bottom: 1px solid var(--line);
}

.pools-field {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.pools-field-label {
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    white-space: nowrap;
}

.pools-search {
    width: 240px;
}

.pools-toolbar-note {
    margin-left: auto;
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
}

/* 读数卡：三块汇总，白卡 + 1px + 12px */
.pools-stats {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
    padding: 12px 16px 0;
}

.pools-stat {
    display: flex;
    flex-direction: column;
    min-width: 0;
    padding: 9px 14px;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #f9fbff 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 14px 28px -26px rgba(30, 41, 89, 0.30);
}

.pools-stat-label {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
}

.pools-stat-value {
    margin-top: 2px;
    color: var(--text);
    font-size: 21px;
    font-weight: 600;
    line-height: 1.25;
    letter-spacing: -0.3px;
    font-variant-numeric: tabular-nums;
}

.pools-stat-hint {
    overflow: hidden;
    margin-top: 2px;
    color: var(--muted);
    font-size: 10.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

/* 提示条 */
.pools-notice {
    margin: 10px 16px 0;
    padding: 8px 12px;
    border: 1px solid #fde68a;
    border-radius: 8px;
    background: var(--warn-soft);
    color: #92400e;
    font-size: 12px;
}

.pools-notice.danger {
    border-color: #fecaca;
    background: var(--danger-soft);
    color: var(--danger);
}

/* 空态：图标 + 说明 */
.pools-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    margin: 10px 16px;
    padding: 44px 16px;
    border: 1px dashed #dfe5f1;
    border-radius: var(--radius);
    background-color: #fbfcff;
    background-image:
        radial-gradient(260px 120px at 50% 0%, rgba(79, 70, 229, 0.06) 0%, rgba(79, 70, 229, 0) 72%),
        linear-gradient(180deg, #ffffff 0%, #f8faff 100%);
    text-align: center;
}

.pools-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 42px;
    height: 42px;
    margin-bottom: 4px;
    border: 1px solid #e0e7ff;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.05),
        0 10px 22px -14px rgba(79, 70, 229, 0.5);
}

.pools-empty-icon :deep(.nav-icon) {
    width: 20px;
    height: 20px;
    opacity: 1;
}

.pools-empty p {
    margin: 0;
    color: var(--text-soft);
    font-size: 13px;
    font-weight: 600;
}

.pools-empty span {
    color: var(--muted);
    font-size: 12px;
}

/* 池卡片：白底渐变 + 1px 柔边 + 12px 圆角 + 两层阴影 */
.pools-scroll {
    padding: 10px 16px 0;
}

.pools-card {
    margin-bottom: 10px;
    overflow: hidden;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 52%, #fafbfe 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
}

.pools-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 9px 12px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.pools-card-ident {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
}

.pools-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 24px;
    width: 24px;
    height: 24px;
    border-radius: 7px;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    font-size: 12px;
    font-weight: 700;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 0 0 3px rgba(79, 70, 229, 0.05);
}

.pools-card-text {
    min-width: 0;
}

.pools-card-name {
    display: block;
    overflow: hidden;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    line-height: 1.35;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pools-card-id {
    display: block;
    overflow: hidden;
    margin-top: 1px;
    color: var(--muted);
    font-family: var(--font-mono);
    font-size: 11px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pools-card-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

/* 细胶囊：成员 / 账号 / 策略 */
.pools-pill {
    display: inline-flex;
    align-items: center;
    height: 19px;
    padding: 0 8px;
    border: 1px solid #c7d2fe;
    border-radius: 99px;
    background: linear-gradient(180deg, #f5f7ff 0%, #eef2ff 100%);
    color: var(--brand);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

.pools-pill.muted {
    border-color: #e2e7f1;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
}

/* 表：表头 11.5/600 次要色，正文 12.5，行高 38–40，悬停 #FAFBFC */
.pools-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
}

.pools-table th {
    position: static;
    height: 34px;
    padding: 0 10px;
    border-top: 0;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-align: left;
    white-space: nowrap;
}

.pools-table th.num {
    text-align: right;
}

.pools-table td {
    height: 39px;
    padding: 4px 10px;
    overflow: hidden;
    border-bottom: 1px solid #f2f4f7;
    color: var(--text-soft);
    font-size: 12.5px;
    vertical-align: middle;
}

.pools-table tbody tr:hover td {
    background: #f3f7ff;
}

.pools-table tbody tr:last-child td {
    border-bottom: 0;
}

.pools-table td.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

/* 列宽按百分比：宽屏不再把「模型」拉成一条长空白带 */
.pools-table col.c-provider {
    width: 22%;
}

.pools-table col.c-model {
    width: 38%;
}

.pools-table col.c-count {
    width: 9%;
}

.pools-table col.c-accounts {
    width: 31%;
}

.pools-name {
    color: var(--text);
    font-size: 12.5px;
    font-weight: 500;
    white-space: nowrap;
}

.pools-sub {
    margin-left: 6px;
    color: var(--muted);
    font-family: var(--font-mono);
    font-size: 10.5px;
}

.pools-accounts {
    display: block;
    overflow: hidden;
    color: var(--text-soft);
    font-family: var(--font-mono);
    font-size: 11px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pools-footer {
    margin-top: 6px;
    padding: 8px 16px;
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
    font-size: 11.5px;
}
</style>
