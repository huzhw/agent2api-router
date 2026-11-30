<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { fetchGroupPlan, fetchState, fmtClock, forceRefresh } from '../api.js';

/**
 * 路由组对账明细（开发用，平时不用看）：
 * 单号组对账计划 + 网关池组名单 + 失效引用。调度规则的大白话版在「调度规则」页。
 */
const REFRESH_MS = 60 * 1000;

const EMPTY_PLAN = {
    at: 0,
    dryRun: true,
    pools: [],
    tiers: [],
    desired: 0,
    existingAcct: 0,
    toCreate: [],
    toUpdate: [],
    unchanged: [],
    groups: [],
    extras: [],
    skipped: [],
    conflicts: []
};

const plan = ref({ ...EMPTY_PLAN });
const labels = ref({});
const providerOrder = ref({});
const keyword = ref('');
const view = ref('groups');
const status = ref('all');
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
const detail = ref(null);
let timer = null;

/**
 * 拉 router 本地对账计划并归一化数组字段（后端缺字段时页面不炸）。
 */
async function pullFromRouter() {
    const payload = await fetchGroupPlan();
    plan.value = {
        ...EMPTY_PLAN,
        ...payload,
        pools: Array.isArray(payload.pools) ? payload.pools : [],
        tiers: Array.isArray(payload.tiers) ? payload.tiers : [],
        groups: Array.isArray(payload.groups) ? payload.groups : [],
        toCreate: Array.isArray(payload.toCreate) ? payload.toCreate : [],
        toUpdate: Array.isArray(payload.toUpdate) ? payload.toUpdate : [],
        unchanged: Array.isArray(payload.unchanged) ? payload.unchanged : [],
        extras: Array.isArray(payload.extras) ? payload.extras : [],
        skipped: Array.isArray(payload.skipped) ? payload.skipped : [],
        conflicts: Array.isArray(payload.conflicts) ? payload.conflicts : []
    };
    updatedAt.value = Date.now();
}

/**
 * 渠道显示名：读 state.channels 的 label；读不到回落到 provider id。
 */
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
        // 标签读不到不影响对账数据，页面回落到 provider id
    }
}

/**
 * 刷新：只重读 router 本地计划（不访问网关）。
 */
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

/**
 * 同步：先回 Agent2API 网关重拉池组，再重读计划（仍然全是 GET）。
 */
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

/**
 * 渠道顺位：与账号页 / 模型目录页同一口径（网关官方 providerOrder）。
 * 不在状态表里的渠道排最后，再按 id 兜底。
 */
function providerRank(provider) {
    const rank = providerOrder.value[provider];
    return Number.isInteger(rank) ? rank : Number.MAX_SAFE_INTEGER;
}

/**
 * 账号短 id：与单号组后缀同一口径（-account- 后哈希前 8 位）。
 */
function accountShort(accountId) {
    const text = String(accountId ?? '');
    const match = text.match(/-account-([0-9a-f]+)$/i);
    const hash = match ? match[1] : text;
    return hash.slice(0, 8) || '—';
}

function statusText(value) {
    if (value === 'create') {
        return '待建';
    }
    if (value === 'update') {
        return '待改';
    }
    if (value === 'exists') {
        return '已存在';
    }
    return '—';
}

function statusClass(value) {
    if (value === 'create') {
        return 'warn';
    }
    if (value === 'update') {
        return 'info';
    }
    if (value === 'exists') {
        return 'ok';
    }
    return 'muted';
}

function poolsOf(item) {
    if (Array.isArray(item?.pools) && item.pools.length > 0) {
        return item.pools;
    }
    if (item?.pool) {
        return [item.pool];
    }
    return [];
}

function poolsText(item) {
    const pools = poolsOf(item);
    if (pools.length === 0) {
        return '—';
    }
    if (pools.length === 1) {
        return pools[0];
    }
    return `${pools.length} 个池`;
}

function poolsTitle(item) {
    const pools = poolsOf(item);
    return pools.length > 0 ? pools.join('、') : '—';
}

function groupText(item) {
    return `${item.id} ${item.group?.model ?? ''} ${item.provider ?? ''} ${item.model ?? ''} ${item.account ?? ''} ${poolsOf(item).join(' ')}`.toLowerCase();
}

const statusCounts = computed(() => {
    const counts = { create: 0, update: 0, exists: 0 };
    for (const group of plan.value.groups) {
        if (counts[group.status] !== undefined) {
            counts[group.status] += 1;
        }
    }
    return counts;
});

/**
 * 单号组按渠道分组：先过状态与搜索，再按渠道名排序。
 */
const groupsByProvider = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    const map = new Map();
    for (const item of plan.value.groups) {
        if (status.value !== 'all' && item.status !== status.value) {
            continue;
        }
        if (kw && !groupText(item).includes(kw)) {
            continue;
        }
        const provider = item.provider || '—';
        if (!map.has(provider)) {
            map.set(provider, {
                id: provider,
                label: providerLabel(provider),
                groups: [],
                counts: { create: 0, update: 0, exists: 0 }
            });
        }
        const entry = map.get(provider);
        entry.groups.push(item);
        entry.counts[item.status] = (entry.counts[item.status] || 0) + 1;
    }
    return [...map.values()].sort((left, right) => {
        const leftRank = providerRank(left.id);
        const rightRank = providerRank(right.id);
        if (leftRank !== rightRank) {
            return leftRank - rightRank;
        }
        return left.label.localeCompare(right.label);
    });
});

const shownGroups = computed(() => (
    groupsByProvider.value.reduce((sum, provider) => sum + provider.groups.length, 0)
));

const filteredPools = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    if (!kw) {
        return plan.value.pools;
    }
    return plan.value.pools.filter(pool => (
        `${pool.id} ${pool.name} ${pool.model}`.toLowerCase().includes(kw)
    ));
});

/**
 * 失效引用按账号归并：一个号一条，带上涉及模型、所在池与引用次数。
 */
const staleAccounts = computed(() => {
    const map = new Map();
    for (const item of plan.value.skipped) {
        const key = item.account || '—';
        if (!map.has(key)) {
            map.set(key, {
                account: key,
                provider: item.provider || '—',
                models: new Set(),
                pools: new Set(),
                refs: 0
            });
        }
        const entry = map.get(key);
        entry.models.add(item.model);
        entry.pools.add(item.pool);
        entry.refs += 1;
    }
    return [...map.values()]
        .map(entry => ({ ...entry, models: [...entry.models], pools: [...entry.pools] }))
        .sort((left, right) => {
            const leftRank = providerRank(left.provider);
            const rightRank = providerRank(right.provider);
            if (leftRank !== rightRank) {
                return leftRank - rightRank;
            }
            if (left.provider !== right.provider) {
                return left.provider.localeCompare(right.provider);
            }
            return left.account.localeCompare(right.account);
        });
});

const filteredStale = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    if (!kw) {
        return staleAccounts.value;
    }
    return staleAccounts.value.filter(item => (
        `${item.account} ${item.provider} ${item.models.join(' ')} ${item.pools.join(' ')}`.toLowerCase().includes(kw)
    ));
});

const toolbarNote = computed(() => {
    if (view.value === 'pools') {
        return `${filteredPools.value.length} / ${plan.value.pools.length} 个池组`;
    }
    if (view.value === 'stale') {
        return `${filteredStale.value.length} / ${staleAccounts.value.length} 个失效账号`;
    }
    return `显示 ${shownGroups.value} / ${plan.value.desired} 个单号组`;
});

const footerNote = computed(() => {
    if (view.value === 'pools') {
        const accounts = plan.value.pools.reduce((sum, pool) => sum + (pool.accountCount || 0), 0);
        return `池组 ${plan.value.pools.length} 个 · 账号候选 ${accounts} 条`;
    }
    if (view.value === 'stale') {
        return `${staleAccounts.value.length} 个失效账号 · ${plan.value.skipped.length} 条引用`;
    }
    return `目标 ${plan.value.desired} 个 · 待建 ${statusCounts.value.create} · 待改 ${statusCounts.value.update} · 已存在 ${statusCounts.value.exists}`;
});

const searchPlaceholder = computed(() => {
    if (view.value === 'pools') {
        return '池组 / 模型 / 渠道…';
    }
    if (view.value === 'stale') {
        return '渠道 / 账号 / 模型…';
    }
    return '组 id / 对外 model / 渠道 / 模型 / 账号…';
});

const detailJson = computed(() => (
    detail.value?.group ? JSON.stringify(detail.value.group, null, 2) : ''
));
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
                        :placeholder="searchPlaceholder"
                        class="acct-search"
                    />
                </div>
                <div v-if="view === 'groups'" class="acct-field">
                    <span class="acct-field-label">状态</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: status === 'all' }" @click="status = 'all'">
                            全部 <b class="seg-count">{{ plan.groups.length }}</b>
                        </button>
                        <button class="seg-btn" :class="{ active: status === 'create' }" @click="status = 'create'">
                            待建 <b class="seg-count">{{ statusCounts.create }}</b>
                        </button>
                        <button class="seg-btn" :class="{ active: status === 'update' }" @click="status = 'update'">
                            待改 <b class="seg-count">{{ statusCounts.update }}</b>
                        </button>
                        <button class="seg-btn" :class="{ active: status === 'exists' }" @click="status = 'exists'">
                            已存在 <b class="seg-count">{{ statusCounts.exists }}</b>
                        </button>
                    </div>
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">视图</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: view === 'groups' }" @click="view = 'groups'">单号组</button>
                        <button class="seg-btn" :class="{ active: view === 'pools' }" @click="view = 'pools'">池组</button>
                        <button class="seg-btn" :class="{ active: view === 'stale' }" @click="view = 'stale'">失效引用</button>
                    </div>
                </div>
                <span class="muted-text acct-toolbar-note">{{ toolbarNote }}</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读 router 本地计划，不访问网关" @click="refreshLocal">刷新</button>
                    <button class="btn small" :disabled="loading" title="回 Agent2API 网关重拉池组，再重读计划" @click="syncNow">同步</button>
                </div>
            </div>

            <div class="plan-summary">
                <div class="plan-stat">
                    <b>{{ plan.desired }}</b>
                    <span>目标单号组</span>
                </div>
                <div class="plan-stat muted">
                    <b>{{ plan.existingAcct }}</b>
                    <span>现有单号组</span>
                </div>
                <div class="plan-stat warn">
                    <b>{{ statusCounts.create }}</b>
                    <span>待建</span>
                </div>
                <div class="plan-stat info">
                    <b>{{ statusCounts.update }}</b>
                    <span>待改</span>
                </div>
                <div class="plan-stat ok">
                    <b>{{ statusCounts.exists }}</b>
                    <span>已存在</span>
                </div>
                <div class="plan-stat muted">
                    <b>{{ plan.extras.length }}</b>
                    <span>多出单号组</span>
                </div>
                <div class="plan-stat danger">
                    <b>{{ plan.skipped.length }}</b>
                    <span>失效引用</span>
                </div>
                <div class="plan-stat">
                    <b>{{ plan.conflicts.length }}</b>
                    <span>冲突</span>
                </div>
                <span class="plan-readonly">只读计划 · 未写网关</span>
            </div>

            <div v-if="error" class="plan-notice danger">读取失败：{{ error }}（保留上次数据）</div>

            <div v-if="!plan.at && loading" class="empty acct-empty">正在读取对账计划…</div>

            <template v-else>
                <div v-if="view === 'groups'">
                    <div v-if="groupsByProvider.length === 0" class="empty acct-empty">没有匹配的单号组</div>
                    <div v-else class="acct-scroll">
                        <section
                            v-for="provider in groupsByProvider"
                            :key="provider.id"
                            class="channel-section"
                        >
                            <div class="channel-section-head">
                                <div class="channel-head-left">
                                    <ProviderLogo :provider="provider.id" :label="provider.label" :size="24" :radius="6" />
                                    <div>
                                        <div class="channel-name">{{ provider.label }}</div>
                                        <div class="channel-id">{{ provider.id }}</div>
                                    </div>
                                </div>
                                <div class="channel-counts">
                                    <span v-if="provider.counts.exists" class="chip status ok">
                                        <i class="chip-dot"></i>已存在 {{ provider.counts.exists }}
                                    </span>
                                    <span v-if="provider.counts.create" class="chip status warn">
                                        <i class="chip-dot"></i>待建 {{ provider.counts.create }}
                                    </span>
                                    <span v-if="provider.counts.update" class="chip status info">
                                        <i class="chip-dot"></i>待改 {{ provider.counts.update }}
                                    </span>
                                </div>
                            </div>
                            <table class="plan-table">
                                <colgroup>
                                    <col class="c-status" />
                                    <col class="c-model" />
                                    <col class="c-account" />
                                    <col class="c-group" />
                                    <col class="c-pools" />
                                    <col class="c-detail" />
                                </colgroup>
                                <thead>
                                    <tr>
                                        <th>状态</th>
                                        <th>模型</th>
                                        <th>账号</th>
                                        <th>单号组（组 id / 对外 model）</th>
                                        <th>池</th>
                                        <th></th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-for="item in provider.groups" :key="item.id">
                                        <td>
                                            <span class="chip status" :class="statusClass(item.status)">
                                                <i class="chip-dot"></i>{{ statusText(item.status) }}
                                            </span>
                                        </td>
                                        <td>
                                            <span class="account-name plan-model" :title="item.model">{{ item.model }}</span>
                                        </td>
                                        <td>
                                            <span class="plan-mono" :title="item.account">{{ accountShort(item.account) }}</span>
                                        </td>
                                        <td>
                                            <span class="plan-mono" :title="item.id">{{ item.id }}</span>
                                            <span class="plan-mono plan-mono-sub" :title="item.group?.model">
                                                {{ item.group?.model || '—' }}
                                            </span>
                                        </td>
                                        <td>
                                            <span class="plan-pool" :title="poolsTitle(item)">{{ poolsText(item) }}</span>
                                        </td>
                                        <td>
                                            <button class="btn small" @click="detail = item">详情</button>
                                        </td>
                                    </tr>
                                </tbody>
                            </table>
                        </section>
                    </div>
                </div>

                <div v-else-if="view === 'pools'">
                    <div v-if="filteredPools.length === 0" class="empty acct-empty">没有匹配的池组</div>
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
                                    <span class="chip status info"><i class="chip-dot"></i>账号候选 {{ pool.accountCount }}</span>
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
                                        <th>账号候选</th>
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
                </div>

                <div v-else>
                    <div class="plan-notice">
                        <b>{{ staleAccounts.length }} 个号已不在账号表</b>，还挂在 {{ plan.skipped.length }} 条池成员引用里；
                        router 对账时跳过，建议到 Agent2API 池组里摘掉。
                    </div>
                    <div v-if="filteredStale.length === 0" class="empty acct-empty">没有失效引用</div>
                    <div v-else class="acct-scroll">
                        <table class="plan-table plan-stale-table">
                            <colgroup>
                                <col class="c-provider" />
                                <col class="c-account" />
                                <col class="c-count" />
                                <col class="c-models" />
                                <col class="c-pools" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>渠道</th>
                                    <th>账号（短 id）</th>
                                    <th>引用</th>
                                    <th>涉及模型</th>
                                    <th>所在池</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="item in filteredStale" :key="item.account">
                                    <td>
                                        <span class="account-name">{{ providerLabel(item.provider) }}</span>
                                        <span class="account-sub">{{ item.provider }}</span>
                                    </td>
                                    <td>
                                        <span class="plan-mono" :title="item.account">{{ accountShort(item.account) }}</span>
                                    </td>
                                    <td class="num">{{ item.refs }}</td>
                                    <td :title="item.models.join('、')">
                                        <span class="plan-clip">{{ item.models.join('、') }}</span>
                                    </td>
                                    <td :title="item.pools.join('、')">
                                        <span class="plan-clip">{{ item.pools.join('、') }}</span>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </template>

            <div class="acct-footer">
                <span class="footer-note">{{ footerNote }}</span>
                <span class="footer-note">只读计划 · 未写网关 · 阶段 2 才写组</span>
            </div>
        </section>

        <div v-if="detail" class="acct-modal-mask" @click.self="detail = null">
            <div class="acct-modal plan-detail-modal">
                <div class="acct-modal-head">
                    <div>
                        <div class="acct-modal-title">{{ detail.model }}</div>
                        <div class="acct-modal-sub">
                            {{ providerLabel(detail.provider) }} · {{ statusText(detail.status) }} · 只读计划
                        </div>
                    </div>
                    <button class="btn small" @click="detail = null">关闭</button>
                </div>
                <dl class="acct-detail-list">
                    <div class="acct-detail-row">
                        <dt>组 id</dt>
                        <dd>{{ detail.id }}</dd>
                    </div>
                    <div class="acct-detail-row">
                        <dt>对外 model</dt>
                        <dd>{{ detail.group?.model || '—' }}</dd>
                    </div>
                    <div class="acct-detail-row">
                        <dt>渠道</dt>
                        <dd>{{ detail.provider }}</dd>
                    </div>
                    <div class="acct-detail-row">
                        <dt>上游模型</dt>
                        <dd>{{ detail.model }}</dd>
                    </div>
                    <div class="acct-detail-row">
                        <dt>账号</dt>
                        <dd>{{ detail.account }}</dd>
                    </div>
                    <div class="acct-detail-row">
                        <dt>涉及池</dt>
                        <dd>{{ poolsTitle(detail) }}</dd>
                    </div>
                    <div class="acct-detail-row">
                        <dt>revision</dt>
                        <dd>{{ detail.revision || '—' }}</dd>
                    </div>
                </dl>
                <div class="acct-detail-usage">
                    <div class="acct-detail-label">组体（只读）</div>
                    <pre class="acct-detail-pre">{{ detailJson }}</pre>
                </div>
            </div>
        </div>
    </div>
</template>