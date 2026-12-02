<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import { fetchGroupPlan, forceRefresh } from '../api.js';
import ModelName from '../components/ModelName.vue';
import { fmtClock, accountShort } from '../format.js';
import { maskAccount } from '../mask.js';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';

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
                                <td :title="'成员组 id：' + member.id">
                                    <ModelName :provider="member.provider" :model="member.model" />
                                </td>
                                <td class="num">{{ member.accounts.length }}</td>
                                <td>
                                    <span class="plan-accounts" :title="member.accounts.map(account => maskAccount(account)).join('、')">
                                        {{ member.accounts.slice(0, 4).map(account => maskAccount(accountShort(account))).join('、') }}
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
                <span class="footer-note">只读 · 改模型池成员去「能力档位」页</span>
            </div>
        </section>
    </div>
</template>
