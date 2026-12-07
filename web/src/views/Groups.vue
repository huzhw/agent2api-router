<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import ChannelRail from '../components/ChannelRail.vue';
import { ensureIcons } from '../icons.js';
import { providerTint } from '../providerTint.js';
import { fetchGroupPlan, forceRefresh, cleanupExtraGroups } from '../api.js';
import { fmtClock, accountShort } from '../format.js';
import { maskAccount } from '../mask.js';
import { ensureChannelMeta, providerLabel, providerRank } from '../composables/useChannelMeta.js';

/**
 * 通道核对页（开发用，平时不用看）：
 * 单号组对账计划 + 失效引用。模型池成员的只读清单在 #/pools（菜单不挂），
 * 池成员增删在「模型档位」页；路由规则的大白话版在「路由规则」页。
 * 本页唯一写网关的动作是「清理多余账号通道」（弹窗确认后逐组删除）。
 * 渠道显示名 / 顺位 / 账号短 id 都走公共帮手（useChannelMeta / format）。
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
const keyword = ref('');
const tab = ref('groups');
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
        // 同步后顺手刷新渠道名；失败不影响对账数据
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
    ensureIcons();
    timer = setInterval(refreshLocal, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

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

/**
 * 左侧渠道导航：只在「账号通道」页签有内容，「失效账号引用」页签是单张表、
 * 没有渠道卡可跳，左栏跟着空掉。
 */
const railItems = computed(() => {
    if (tab.value !== 'groups') {
        return [];
    }
    return groupsByProvider.value.map(provider => ({
        id: provider.id,
        label: provider.label,
        count: provider.groups.length
    }));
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
    if (tab.value === 'stale') {
        return `${filteredStale.value.length} / ${staleAccounts.value.length} 个失效账号`;
    }
    return `显示 ${shownGroups.value} / ${plan.value.desired} 个账号通道`;
});

const footerNote = computed(() => {
    if (tab.value === 'stale') {
        return `${staleAccounts.value.length} 个失效账号 · ${plan.value.skipped.length} 条引用`;
    }
    return `目标 ${plan.value.desired} 个 · 待建 ${statusCounts.value.create} · 待改 ${statusCounts.value.update} · 已存在 ${statusCounts.value.exists}`;
});

const searchPlaceholder = computed(() => {
    if (tab.value === 'stale') {
        return '渠道 / 账号 / 模型…';
    }
    return '组 id / 对外 model / 渠道 / 模型 / 账号…';
});

const detailJson = computed(() => (
    detail.value?.group ? JSON.stringify(detail.value.group, null, 2) : ''
));

/* ── 清理多余单号组：弹窗确认后写网关（唯一一个会写网关的动作） ─────────── */

/** 清理弹窗开关 / 执行中 / 结果信息。 */
const cleanOpen = ref(false);
const cleaning = ref(false);
const cleanResult = ref(null);

/** 确认弹窗里列出的将删清单：执行前重拉，弹窗只列当前计划里的 extras。 */
const cleanList = computed(() => plan.value.extras ?? []);

/** 打开弹窗：顺手刷新一次计划，让弹窗里的清单尽量新。 */
async function openClean() {
    cleanOpen.value = true;
    cleanResult.value = null;
    refreshLocal();
}

/**
 * 执行清理：后端先强制重拉池组重算计划再删（防旧快照误删刚建好的组），
 * 成功后重读本页计划；失败原话展示，弹窗不关。
 */
async function doClean() {
    cleaning.value = true;
    try {
        const result = await cleanupExtraGroups();
        cleanResult.value = result;
        await pullFromRouter();
    } catch (e) {
        cleanResult.value = { removed: [], failed: [{ id: '—', error: e.message || String(e) }], total: 0 };
    } finally {
        cleaning.value = false;
    }
}
</script>

<template>
    <div class="account-page page-with-rail">
        <ChannelRail :items="railItems" />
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
                <div v-if="tab === 'groups'" class="acct-field">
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
                        <button class="seg-btn" :class="{ active: tab === 'groups' }" @click="tab = 'groups'">账号通道</button>
                        <button class="seg-btn" :class="{ active: tab === 'stale' }" @click="tab = 'stale'">失效账号引用</button>
                    </div>
                </div>
                <span class="muted-text acct-toolbar-note">{{ toolbarNote }}</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读本地核对结果，不访问网关" @click="refreshLocal">刷新</button>
                    <button class="btn small" :disabled="loading" title="回 Agent2API 网关重拉模型池，再重读核对结果" @click="syncNow">同步</button>
                    <button
                        v-if="plan.extras.length > 0"
                        class="btn small danger-text"
                        :disabled="loading"
                        title="从网关删掉这些已不在目标里的单号组（弹窗确认后执行）"
                        @click="openClean"
                    >清理多余 {{ plan.extras.length }}</button>
                </div>
            </div>

            <div class="plan-summary">
                <div class="plan-stat">
                    <b>{{ plan.desired }}</b>
                    <span>目标账号通道</span>
                </div>
                <div class="plan-stat muted">
                    <b>{{ plan.existingAcct }}</b>
                    <span>现有账号通道</span>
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
                    <span>多余账号通道</span>
                </div>
                <div class="plan-stat danger">
                    <b>{{ plan.skipped.length }}</b>
                    <span>失效账号引用</span>
                </div>
                <div class="plan-stat">
                    <b>{{ plan.conflicts.length }}</b>
                    <span>冲突</span>
                </div>
                <span class="plan-readonly">只读核对结果 · 清理多余组需弹窗确认</span>
            </div>

            <div v-if="error" class="plan-notice danger">读取失败：{{ error }}（保留上次数据）</div>

            <div class="plan-notice info">
                账号通道 = 只含一个账号的通道，用来把请求锁定到具体账号；模型池 = 客户端直接使用的模型入口。
            </div>

            <div v-if="!plan.at && loading" class="empty acct-empty">正在读取核对结果…</div>

            <template v-else>
                <div v-if="tab === 'groups'">
                    <div v-if="groupsByProvider.length === 0" class="empty acct-empty">没有匹配的账号通道</div>
                    <div v-else class="acct-scroll">
                        <section
                            v-for="provider in groupsByProvider"
                            :key="provider.id"
                            class="channel-section channel-tinted"
                            :data-channel-id="provider.id"
                            :style="providerTint(provider.id)"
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
                                        <th>账号通道（组 id / 对外模型名）</th>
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
                                            <ModelName :provider="provider.id" :model="item.model" />
                                        </td>
                                        <td>
                                            <span class="plan-mono" :title="maskAccount(item.account)">{{ maskAccount(accountShort(item.account)) }}</span>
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

                <div v-else>
                    <div class="plan-notice">
                        <b>{{ staleAccounts.length }} 个号已不在账号表</b>，还挂在 {{ plan.skipped.length }} 条池成员引用里；
                        router 检查时跳过，建议到 Agent2API 模型池里摘掉。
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
                                        <span class="plan-mono" :title="maskAccount(item.account)">{{ maskAccount(accountShort(item.account)) }}</span>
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
                <span class="footer-note">核对只读 · 只有「清理多余账号通道」会写网关</span>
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
                        <dd class="plan-mono" :title="maskAccount(detail.account)">{{ maskAccount(detail.account) }}</dd>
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

        <!-- 清理多余单号组：先列清单后确认；执行后端会再重拉一遍，弹窗清单只是预告 -->
        <div v-if="cleanOpen" class="acct-modal-mask" @click.self="cleanOpen = false">
            <div class="acct-modal" role="dialog" aria-label="清理多余账号通道">
                <div class="acct-modal-head">
                    <div>
                        <div class="acct-modal-title">清理多余账号通道</div>
                        <div class="acct-modal-sub">
                            多余 = 网关里还有、但按当前模型池和账号表已经不该存在的单号组；删掉后它的对外
                            acct-* 模型名同步消失
                        </div>
                    </div>
                    <button class="btn small" @click="cleanOpen = false">关闭</button>
                </div>
                <div class="plan-notice" style="margin: 8px 0;">
                    执行时后端会先回网关重拉一遍再删（弹窗里的清单只是预告，最终以执行时重算的为准）；
                    每组用执行时读到的版本删，删不掉的逐条列出原因。
                </div>
                <div class="acct-scroll" style="max-height: 300px;">
                    <table class="plan-table">
                        <thead>
                            <tr>
                                <th>组 id</th>
                                <th>对外 model</th>
                                <th>revision</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="item in cleanList" :key="item.id">
                                <td><span class="plan-mono">{{ item.id }}</span></td>
                                <td><span class="plan-mono">{{ item.model || '—' }}</span></td>
                                <td><span class="plan-mono">{{ item.revision || '—' }}</span></td>
                            </tr>
                            <tr v-if="cleanList.length === 0">
                                <td colspan="3">当前计划里没有多余组</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                <div v-if="cleanResult" class="plan-notice" :class="cleanResult.failed.length > 0 ? 'danger' : 'ok'" style="margin: 8px 0;">
                    已删 {{ cleanResult.removed.length }} / 共 {{ cleanResult.total }}；
                    <template v-if="cleanResult.failed.length > 0">
                        失败：{{ cleanResult.failed.map(item => `${item.id}（${item.error}）`).join('；') }}
                    </template>
                </div>
                <div class="save-bar">
                    <div class="save-bar-text">
                        <span class="muted-text">这是本页唯一写网关的动作</span>
                    </div>
                    <div class="save-bar-actions">
                        <button class="btn small" :disabled="cleaning" @click="cleanOpen = false">取消</button>
                        <button
                            class="btn small primary danger-text"
                            :disabled="cleaning || cleanList.length === 0"
                            @click="doClean"
                        >{{ cleaning ? '清理中…' : `确认清理 ${cleanList.length} 个` }}</button>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>