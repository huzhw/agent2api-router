<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { fetchConfig, fetchGroupPlan, fetchState, fmtClock, forceRefresh } from '../api.js';

/**
 * 调度规则页（大白话）：讲清「先选渠道 → 选账号 → 定规格 → 挑模型」的顺序。
 * 数据来自对账计划与当前配置（只读）；数字背后的工程细节在「路由组核对」页。
 */
const REFRESH_MS = 60 * 1000;

const plan = ref({ tiers: [], pools: [] });
const routing = ref({});
const labels = ref({});
const providerOrder = ref({});
const keyword = ref('');
const loading = ref(false);
const updatedAt = ref(0);
let timer = null;

async function pullLabels() {
    try {
        const state = await fetchState();
        const next = {};
        const order = {};
        (state.channels || []).forEach((channel, index) => {
            next[channel.id] = channel.label;
            order[channel.id] = index;
        });
        labels.value = next;
        providerOrder.value = order;
    } catch {
        // 读不到就先显示 id
    }
}

async function pullConfig() {
    try {
        const payload = await fetchConfig();
        routing.value = payload.routing ?? {};
    } catch {
        // 读不到就显示占位符
    }
}

async function pullFromRouter() {
    const payload = await fetchGroupPlan();
    plan.value = {
        tiers: Array.isArray(payload.tiers) ? payload.tiers : [],
        pools: Array.isArray(payload.pools) ? payload.pools : []
    };
    updatedAt.value = Date.now();
}

async function refreshLocal() {
    loading.value = true;
    try {
        await pullFromRouter();
    } catch {
        // 失败保留上次数据
    } finally {
        loading.value = false;
    }
}

async function syncNow() {
    loading.value = true;
    try {
        await forceRefresh();
        await pullFromRouter();
    } catch {
        // 失败保留上次数据
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    refreshLocal();
    pullConfig();
    pullLabels();
    ensureIcons();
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

function fmtTokens(value) {
    const num = Number(value);
    if (!num) {
        return '—';
    }
    if (num >= 1000000) {
        return `${(num / 1000000).toFixed(2).replace(/\.?0+$/, '')}M`;
    }
    if (num >= 1000) {
        return `${Math.round(num / 1000)}K`;
    }
    return String(num);
}

/**
 * 「渠道 × 模型」清单：同一模型可能进多个模型池，按渠道去重合并。
 */
const modelRows = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    const providers = new Map();
    for (const pool of plan.value.pools) {
        for (const member of pool.members ?? []) {
            if (!providers.has(member.provider)) {
                providers.set(member.provider, { models: new Map(), pools: new Set(), accounts: new Set() });
            }
            const provider = providers.get(member.provider);
            provider.pools.add(pool.id);
            for (const accountId of member.accounts ?? []) {
                provider.accounts.add(accountId);
            }
            if (!provider.models.has(member.model)) {
                provider.models.set(member.model, {
                    provider: member.provider,
                    model: member.model,
                    capabilities: member.capabilities ?? null,
                    catalogState: member.catalogState ?? 'ok',
                    maxTier: Number(member.maxTier) || 0
                });
            }
        }
    }
    let rows = [];
    for (const [provider, info] of providers) {
        for (const row of info.models.values()) {
            rows.push({ ...row, label: providerLabel(provider) });
        }
    }
    if (kw) {
        rows = rows.filter(row => (
            `${row.provider} ${row.label} ${row.model}`.toLowerCase().includes(kw)
        ));
    }
    return rows.sort((left, right) => {
        const leftRank = providerOrder.value[left.provider] ?? Number.MAX_SAFE_INTEGER;
        const rightRank = providerOrder.value[right.provider] ?? Number.MAX_SAFE_INTEGER;
        if (leftRank !== rightRank) {
            return leftRank - rightRank;
        }
        if (left.maxTier !== right.maxTier) {
            return right.maxTier - left.maxTier;
        }
        return left.model.localeCompare(right.model);
    });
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
                        placeholder="渠道 / 模型…"
                        class="acct-search"
                    />
                </div>
                <span class="muted-text acct-toolbar-note">
                    先选渠道 → 选账号 → 定规格 → 挑模型 · 共 {{ plan.tiers.length }} 条规格 · {{ modelRows.length }} 个模型
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读本后台的规则数据" @click="refreshLocal">刷新</button>
                    <button class="btn small" :disabled="loading" title="回 Agent2API 网关重拉模型池和模型能力" @click="syncNow">同步</button>
                </div>
            </div>

            <div class="plan-steps">
                <div class="plan-step">
                    <span class="plan-step-num">1</span>
                    <div>
                        <b>先选渠道</b>
                        <span>挑一个还有空闲账号的渠道 · 每个渠道最多同时处理 {{ routing.maxInFlightPerChannel ?? '—' }} 个请求 · 进行中请求越多越往后排</span>
                    </div>
                </div>
                <div class="plan-step">
                    <span class="plan-step-num">2</span>
                    <div>
                        <b>再选账号</b>
                        <span>用这个渠道当前正在用的账号，直到不能用为止 · 换账号后要锁定 {{ routing.switchLockSec ?? '—' }} 秒，所以能换渠道就换渠道</span>
                    </div>
                </div>
                <div class="plan-step">
                    <span class="plan-step-num">3</span>
                    <div>
                        <b>定规格</b>
                        <span>请求越小越先用小规格 · 超过 {{ fmtTokens(routing.tierUpgradeContext) }} token 才换更大的规格</span>
                    </div>
                </div>
                <div class="plan-step">
                    <span class="plan-step-num">4</span>
                    <div>
                        <b>挑模型</b>
                        <span>在这个渠道里挑「够用且最省」的 · -1017 结尾的和普通版是两个模型，各算各的</span>
                    </div>
                </div>
            </div>

            <div class="plan-notice info">
                两条硬规矩：请求超过 {{ fmtTokens(routing.tierUpgradeContext) }} token 必须换更大的规格；
                这个渠道没有能服务该规格的模型，就直接换渠道，不为规格硬换账号。
            </div>

            <div v-if="plan.pools.length === 0 && !loading" class="empty acct-empty">还没有读到模型池，点右上角「同步」试试</div>

            <div v-else class="acct-scroll">
                <section class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">规</div>
                            <div>
                                <div class="channel-name">规格表：请求越小，越先用小规格</div>
                                <div class="channel-id">token = 模型数文字的单位，20 万 token 约等于一本长篇小说</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ plan.tiers.length }} 条规格</span>
                        </div>
                    </div>
                    <table class="plan-table plan-tier-table">
                        <colgroup>
                            <col class="c-tier" />
                            <col class="c-ctx" />
                            <col class="c-out" />
                            <col class="c-enter" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>规格</th>
                                <th>上下文窗口</th>
                                <th>最大输出 Token</th>
                                <th>什么时候用这条规格</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="(tier, index) in plan.tiers" :key="tier.id">
                                <td><span class="plan-tier" :class="tier.id">第{{ index + 1 }}条</span></td>
                                <td class="num" :title="String(tier.context)">{{ fmtTokens(tier.context) }}</td>
                                <td class="num" :title="String(tier.output)">{{ fmtTokens(tier.output) }}</td>
                                <td>{{ tier.enter || '—' }}</td>
                            </tr>
                        </tbody>
                    </table>
                </section>

                <section class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">模</div>
                            <div>
                                <div class="channel-name">每个渠道有哪些模型，最高能用哪条规格</div>
                                <div class="channel-id">按渠道顺序排 · 「最高用哪条规格」= 这个模型最多能服务到哪一条</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ modelRows.length }} 个模型</span>
                        </div>
                    </div>
                    <table class="plan-table plan-rule-table">
                        <colgroup>
                            <col class="c-provider" />
                            <col class="c-model" />
                            <col class="c-ctx" />
                            <col class="c-out" />
                            <col class="c-caps" />
                            <col class="c-tier" />
                            <col class="c-accounts" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>渠道</th>
                                <th>模型</th>
                                <th>上下文窗口</th>
                                <th>最大输出 Token</th>
                                <th>会什么</th>
                                <th>最高用哪条规格</th>
                                <th>账号数</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in modelRows" :key="row.provider + '|' + row.model">
                                <td>
                                    <div class="plan-ch">
                                        <ProviderLogo :provider="row.provider" :label="providerLabel(row.provider)" :size="20" :radius="5" />
                                        <span class="account-name">{{ providerLabel(row.provider) }}</span>
                                    </div>
                                </td>
                                <td>
                                    <div class="plan-model-line">
                                        <span class="account-name plan-model" :title="row.model">{{ row.model }}</span>
                                        <span
                                            v-if="row.catalogState !== 'ok'"
                                            class="state-badge"
                                            :title="row.catalogState === 'disabled'
                                                ? '这个模型在渠道上已停用，调度时会被跳过'
                                                : '模型目录里没有这个 id，池里的成员名可能已经过期'"
                                        >{{ row.catalogState === 'disabled' ? '已停用' : '目录无此模型' }}</span>
                                    </div>
                                </td>
                                <td class="num" :title="String(row.capabilities?.maxInputTokens ?? '')">
                                    {{ fmtTokens(row.capabilities?.maxInputTokens) }}
                                </td>
                                <td class="num" :title="String(row.capabilities?.maxOutputTokens ?? '')">
                                    {{ fmtTokens(row.capabilities?.maxOutputTokens) }}
                                </td>
                                <td>
                                    <div class="cap-cell">
                                        <span class="cap" :class="{ on: row.capabilities?.supportsImages }">看图</span>
                                        <span class="cap" :class="{ on: row.capabilities?.supportsReasoning }">思考</span>
                                        <span class="cap" :class="{ on: row.capabilities?.supportsToolCall }">调工具</span>
                                    </div>
                                </td>
                                <td>
                                    <span v-if="row.maxTier" class="plan-tier" :class="`t${row.maxTier}`">第{{ row.maxTier }}条</span>
                                    <span v-else class="muted-text">—</span>
                                </td>
                                <td class="num">{{ (plan.pools.reduce((sum, pool) => sum + (pool.members ?? []).filter(member => member.provider === row.provider && member.model === row.model).reduce((sum2, member) => sum2 + (member.accounts ?? []).length, 0), 0)) }}</td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="acct-footer">
                <span class="footer-note">取用顺序：先选渠道 → 选账号 → 定规格 → 挑模型</span>
                <span class="footer-note">只读说明页 · 想改数字去「调度参数」页</span>
            </div>
        </section>
    </div>
</template>