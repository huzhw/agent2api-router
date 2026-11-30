<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import { fetchGroupPlan, fetchState, fmtClock, forceRefresh } from '../api.js';

/**
 * 模型池名单页（开发用）：8 个模型池的成员、可选账号与策略。
 * 只读；数据来自 router 的对账计划，不写网关。
 */
const REFRESH_MS = 60 * 1000;

const pools = ref([]);
const labels = ref({});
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

/** 渠道显示名：读 state.channels 的 label；读不到回落到 provider id。 */
async function pullLabels() {
    try {
        const state = await fetchState();
        const next = {};
        for (const channel of state.channels || []) {
            next[channel.id] = channel.label;
        }
        labels.value = next;
    } catch {
        // 标签读不到不影响模型池数据
    }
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
        await pullLabels();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    refreshLocal();
    pullLabels();
    timer = setInterval(refreshLocal, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

function providerLabel(provider) {
    return labels.value[provider] || provider || '—';
}

/** 账号短 id：与单号组后缀同一口径（-account- 后哈希前 8 位）。 */
function accountShort(accountId) {
    const text = String(accountId ?? '');
    const match = text.match(/-account-([0-9a-f]+)$/i);
    const hash = match ? match[1] : text;
    return hash.slice(0, 8) || '—';
}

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
        <section class="acct-panel">
            <div class="acct-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="模型池 / 模型 / 渠道…"
                        class="acct-search"
                    />
                </div>
                <span class="muted-text acct-toolbar-note">
                    {{ filteredPools.length }} / {{ pools.length }} 个模型池
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读 router 本地计划，不访问网关" @click="refreshLocal">刷新</button>
                    <button class="btn small" :disabled="loading" title="回 Agent2API 网关重拉模型池，再重读计划" @click="syncNow">同步</button>
                </div>
            </div>

            <div class="stat-grid stat-grid-3">
                <div class="stat-card">
                    <div class="stat-label">模型池</div>
                    <div class="stat-value">{{ stats.pools }}</div>
                    <div class="stat-hint">客户端直接用的模型入口</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">成员</div>
                    <div class="stat-value">{{ stats.members }}</div>
                    <div class="stat-hint">渠道 × 模型条目</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">可选账号</div>
                    <div class="stat-value">{{ stats.accounts }}</div>
                    <div class="stat-hint">成员挂载的账号合计</div>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">读取失败：{{ error }}（保留上次数据）</div>

            <div v-if="filteredPools.length === 0" class="empty acct-empty">
                没有匹配的模型池。等网关同步完成后这里会显示池名单。
            </div>

            <div v-else class="acct-scroll">
                <section v-for="pool in filteredPools" :key="pool.id" class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">池</div>
                            <div>
                                <div class="channel-name">{{ pool.name || pool.id }}</div>
                                <div class="channel-id">{{ pool.id }} · {{ pool.model }}</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>成员 {{ pool.memberCount }}</span>
                            <span class="chip status info"><i class="chip-dot"></i>可选账号 {{ pool.accountCount }}</span>
                            <span class="chip status muted"><i class="chip-dot"></i>{{ pool.strategy }} · {{ pool.sticky }}</span>
                        </div>
                    </div>
                    <table class="plan-table plan-pool-table">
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
                                <th>可选账号</th>
                                <th>账号（短 id）</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="member in pool.members" :key="member.id">
                                <td>
                                    <span class="account-name">{{ providerLabel(member.provider) }}</span>
                                    <span class="account-sub">{{ member.provider }}</span>
                                </td>
                                <td>
                                    <span class="account-name plan-model" :title="member.model">{{ member.model }}</span>
                                    <span class="account-sub">{{ member.id }}</span>
                                </td>
                                <td class="num">{{ member.accounts.length }}</td>
                                <td>
                                    <span class="plan-accounts" :title="member.accounts.join('、')">
                                        {{ member.accounts.slice(0, 4).map(accountShort).join('、') }}
                                        <template v-if="member.accounts.length > 4"> +{{ member.accounts.length - 4 }}</template>
                                    </span>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="acct-footer">
                <span class="footer-note">模型池 {{ pools.length }} 个 · 可选账号 {{ stats.accounts }} 条</span>
                <span class="footer-note">只读 · 改模型池成员去「模型分档」页</span>
            </div>
        </section>
    </div>
</template>
