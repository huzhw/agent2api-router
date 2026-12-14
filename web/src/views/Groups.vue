<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import ChannelRail from '../components/ChannelRail.vue';
import Icon from '../components/Icon.vue';
import { ensureIcons } from '../icons.js';
import { providerTint } from '../providerTint.js';
import { fetchGroupPlan, forceRefresh, cleanupExtraGroups } from '../api.js';
import { fmtClock, accountShort } from '../format.js';
import { maskAccount } from '../mask.js';
import { accessIdOfRow, ensureChannelMeta, providerLabel, providerRank, isFallbackProvider } from '../composables/useChannelMeta.js';
import AccessChip from '../components/AccessChip.vue';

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

/**
 * 详情弹窗里的「组体（只读）」JSON：组体本身带账号 id（members[].accounts）、
 * 组描述里也写着账号 id（「单号组：<账号id>」）。这里按全局脱敏开关把两处一起遮掉，
 * 否则详情弹窗会绕过右上角的脱敏开关把完整账号 id 露出来。
 */
const detailJson = computed(() => {
    if (!detail.value?.group) {
        return '';
    }
    const clone = JSON.parse(JSON.stringify(detail.value.group));
    const rawIds = new Set();
    for (const member of clone.members ?? []) {
        if (!Array.isArray(member.accounts)) {
            continue;
        }
        member.accounts = member.accounts.map(accountId => {
            rawIds.add(String(accountId));
            return maskAccount(accountId);
        });
    }
    if (typeof clone.description === 'string' && rawIds.size > 0) {
        // 描述里的账号 id 逐条替换成脱敏后的写法（关掉脱敏时 maskAccount 原样返回）
        for (const accountId of rawIds) {
            clone.description = clone.description.split(accountId).join(maskAccount(accountId));
        }
    }
    return JSON.stringify(clone, null, 2);
});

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
        <section class="acct-panel groups-panel">
            <header class="groups-head">
                <div class="groups-head-main">
                    <div class="groups-title-line">
                        <span class="groups-title">模型网关通道</span>
                        <span class="groups-total">显示 {{ shownGroups }} / {{ plan.desired }} 个账号通道</span>
                    </div>
                    <p class="groups-sub">单账号通道 = 把请求锁定到具体账号 · 只读核对，只有「清理多余账号通道」会写网关</p>
                </div>
                <div class="groups-head-actions">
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
            </header>

            <div class="groups-toolbar">
                <div class="groups-field">
                    <span class="groups-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        :placeholder="searchPlaceholder"
                        class="groups-search"
                    />
                </div>
                <div v-if="tab === 'groups'" class="groups-field">
                    <span class="groups-field-label">状态</span>
                    <div class="groups-seg">
                        <button class="groups-seg-btn" :class="{ active: status === 'all' }" @click="status = 'all'">
                            全部 <b>{{ plan.groups.length }}</b>
                        </button>
                        <button class="groups-seg-btn" :class="{ active: status === 'create' }" @click="status = 'create'">
                            待建 <b>{{ statusCounts.create }}</b>
                        </button>
                        <button class="groups-seg-btn" :class="{ active: status === 'update' }" @click="status = 'update'">
                            待改 <b>{{ statusCounts.update }}</b>
                        </button>
                        <button class="groups-seg-btn" :class="{ active: status === 'exists' }" @click="status = 'exists'">
                            已存在 <b>{{ statusCounts.exists }}</b>
                        </button>
                    </div>
                </div>
                <div class="groups-field">
                    <span class="groups-field-label">视图</span>
                    <div class="groups-seg">
                        <button class="groups-seg-btn" :class="{ active: tab === 'groups' }" @click="tab = 'groups'">账号通道</button>
                        <button class="groups-seg-btn" :class="{ active: tab === 'stale' }" @click="tab = 'stale'">失效账号引用</button>
                    </div>
                </div>
                <span class="groups-toolbar-note">{{ toolbarNote }}</span>
            </div>

            <div class="groups-stats">
                <div class="groups-stat">
                    <b>{{ plan.desired }}</b>
                    <span>目标账号通道</span>
                </div>
                <div class="groups-stat muted">
                    <b>{{ plan.existingAcct }}</b>
                    <span>现有账号通道</span>
                </div>
                <div class="groups-stat warn">
                    <b>{{ statusCounts.create }}</b>
                    <span>待建</span>
                </div>
                <div class="groups-stat info">
                    <b>{{ statusCounts.update }}</b>
                    <span>待改</span>
                </div>
                <div class="groups-stat ok">
                    <b>{{ statusCounts.exists }}</b>
                    <span>已存在</span>
                </div>
                <div class="groups-stat muted">
                    <b>{{ plan.extras.length }}</b>
                    <span>多余账号通道</span>
                </div>
                <div class="groups-stat danger">
                    <b>{{ plan.skipped.length }}</b>
                    <span>失效账号引用</span>
                </div>
                <div class="groups-stat">
                    <b>{{ plan.conflicts.length }}</b>
                    <span>冲突</span>
                </div>
                <span class="groups-readonly">只读核对结果 · 清理多余组需弹窗确认</span>
            </div>

            <div v-if="error" class="groups-notice danger">读取失败：{{ error }}（保留上次数据）</div>

            <div class="groups-notice info">
                账号通道 = 只含一个账号的通道，用来把请求锁定到具体账号；模型池 = 客户端直接使用的模型入口。
            </div>

            <div v-if="!plan.at && loading" class="groups-empty">
                <span class="groups-empty-icon"><Icon name="groups" /></span>
                <p>正在读取核对结果…</p>
                <span>正在向 Router 要单号组对账计划，稍等片刻</span>
            </div>

            <template v-else>
                <div v-if="tab === 'groups'">
                    <div v-if="groupsByProvider.length === 0" class="groups-empty">
                        <span class="groups-empty-icon"><Icon name="groups" /></span>
                        <p>没有匹配的账号通道</p>
                        <span>换个关键词，或把状态切回「全部」再看看</span>
                    </div>
                    <div v-else class="groups-scroll">
                        <section
                            v-for="provider in groupsByProvider"
                            :key="provider.id"
                            class="groups-channel"
                            :data-channel-id="provider.id"
                            :style="providerTint(provider.id)"
                        >
                            <header class="groups-channel-head">
                                <div class="groups-channel-ident">
                                    <ProviderLogo :provider="provider.id" :label="provider.label" :size="24" :radius="6" />
                                    <div class="groups-channel-text">
                                        <span class="groups-channel-name" :title="provider.label">{{ provider.label }}</span>
                                        <span class="groups-channel-id" :title="provider.id">{{ provider.id }}</span>
                                    </div>
                                </div>
                                <div class="groups-channel-badges">
                                    <span v-if="provider.counts.exists" class="groups-pill ok">
                                        <i class="groups-dot"></i>已存在 {{ provider.counts.exists }}
                                    </span>
                                    <span v-if="provider.counts.create" class="groups-pill warn">
                                        <i class="groups-dot"></i>待建 {{ provider.counts.create }}
                                    </span>
                                    <span v-if="provider.counts.update" class="groups-pill info">
                                        <i class="groups-dot"></i>待改 {{ provider.counts.update }}
                                    </span>
                                </div>
                            </header>
                            <table class="groups-table">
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
                                            <span class="groups-pill" :class="statusClass(item.status)">
                                                <i class="groups-dot"></i>{{ statusText(item.status) }}
                                            </span>
                                        </td>
                                        <td>
                                            <ModelName :provider="provider.id" :model="item.model" />
                                        </td>
                                        <td>
                                            <span class="groups-mono" :title="maskAccount(item.account)">{{ maskAccount(accountShort(item.account)) }}</span>
                                        </td>
                                        <td>
                                            <span class="groups-mono" :title="item.id">{{ item.id }}</span>
                                            <span class="groups-mono groups-mono-sub" :title="item.group?.model">
                                                {{ item.group?.model || '—' }}
                                            </span>
                                        </td>
                                        <td>
                                            <span class="groups-pool" :title="poolsTitle(item)">{{ poolsText(item) }}</span>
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
                    <div class="groups-notice">
                        <b>{{ staleAccounts.length }} 个号已不在账号表</b>，还挂在 {{ plan.skipped.length }} 条池成员引用里；
                        router 检查时跳过，建议到 Agent2API 模型池里摘掉。
                    </div>
                    <div v-if="filteredStale.length === 0" class="groups-empty">
                        <span class="groups-empty-icon"><Icon name="groups" /></span>
                        <p>没有失效引用</p>
                        <span>账号表与模型池成员当前对得上</span>
                    </div>
                    <div v-else class="groups-scroll">
                        <section class="groups-channel">
                            <table class="groups-table groups-stale-table">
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
                                        <th class="num">引用</th>
                                        <th>涉及模型</th>
                                        <th>所在池</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-for="item in filteredStale" :key="item.account">
                                        <td>
                                            <span class="groups-name">{{ providerLabel(item.provider, { withAccess: false }) }}</span>
                                            <span v-if="isFallbackProvider(item.provider)" class="chip status warn" title="候补渠道：平时不进候选池，候选耗尽后才作为正常候选参与选路"><i class="chip-dot"></i>候补</span>
                                            <AccessChip :access-id="accessIdOfRow(item)" />
                                            <span class="groups-account-sub">{{ item.provider }}</span>
                                        </td>
                                        <td>
                                            <span class="groups-mono" :title="maskAccount(item.account)">{{ maskAccount(accountShort(item.account)) }}</span>
                                        </td>
                                        <td class="num">{{ item.refs }}</td>
                                        <td :title="item.models.join('、')">
                                            <span class="groups-clip">{{ item.models.join('、') }}</span>
                                        </td>
                                        <td :title="item.pools.join('、')">
                                            <span class="groups-clip">{{ item.pools.join('、') }}</span>
                                        </td>
                                    </tr>
                                </tbody>
                            </table>
                        </section>
                    </div>
                </div>
            </template>

            <div class="acct-footer groups-footer">
                <span class="footer-note">{{ footerNote }}</span>
                <span class="footer-note">核对只读 · 只有「清理多余账号通道」会写网关</span>
            </div>
        </section>

        <div v-if="detail" class="acct-modal-mask" @click.self="detail = null">
            <div class="acct-modal groups-detail-modal">
                <div class="acct-modal-head">
                    <div>
                        <div class="acct-modal-title">{{ detail.model }}</div>
                        <div class="acct-modal-sub">
                            {{ providerLabel(detail.provider) }} · {{ statusText(detail.status) }} · 只读计划
                        </div>
                    </div>
                    <button class="btn small" @click="detail = null">关闭</button>
                </div>
                <dl class="groups-detail-list">
                    <div class="groups-detail-row">
                        <dt>组 id</dt>
                        <dd>{{ detail.id }}</dd>
                    </div>
                    <div class="groups-detail-row">
                        <dt>对外 model</dt>
                        <dd>{{ detail.group?.model || '—' }}</dd>
                    </div>
                    <div class="groups-detail-row">
                        <dt>渠道</dt>
                        <dd>{{ detail.provider }}</dd>
                    </div>
                    <div class="groups-detail-row">
                        <dt>上游模型</dt>
                        <dd>{{ detail.model }}</dd>
                    </div>
                    <div class="groups-detail-row">
                        <dt>账号</dt>
                        <dd class="groups-mono" :title="maskAccount(detail.account)">{{ maskAccount(detail.account) }}</dd>
                    </div>
                    <div class="groups-detail-row">
                        <dt>涉及池</dt>
                        <dd>{{ poolsTitle(detail) }}</dd>
                    </div>
                    <div class="groups-detail-row">
                        <dt>revision</dt>
                        <dd>{{ detail.revision || '—' }}</dd>
                    </div>
                </dl>
                <div class="groups-detail-usage">
                    <div class="groups-detail-label">组体（只读）</div>
                    <pre class="groups-detail-pre">{{ detailJson }}</pre>
                </div>
            </div>
        </div>

        <!-- 清理多余单号组：先列清单后确认；执行后端会再重拉一遍，弹窗清单只是预告 -->
        <div v-if="cleanOpen" class="acct-modal-mask" @click.self="cleanOpen = false">
            <div class="acct-modal groups-clean-modal" role="dialog" aria-label="清理多余账号通道">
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
                <div class="groups-notice">
                    执行时后端会先回网关重拉一遍再删（弹窗里的清单只是预告，最终以执行时重算的为准）；
                    每组用执行时读到的版本删，删不掉的逐条列出原因。
                </div>
                <div class="groups-clean-scroll">
                    <table class="groups-table groups-clean-table">
                        <thead>
                            <tr>
                                <th>组 id</th>
                                <th>对外 model</th>
                                <th class="num">revision</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="item in cleanList" :key="item.id">
                                <td><span class="groups-mono" :title="item.id">{{ item.id }}</span></td>
                                <td><span class="groups-mono" :title="item.model || '—'">{{ item.model || '—' }}</span></td>
                                <td class="num"><span class="groups-mono">{{ item.revision || '—' }}</span></td>
                            </tr>
                            <tr v-if="cleanList.length === 0">
                                <td colspan="3" class="groups-clean-empty">当前计划里没有多余组</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                <div v-if="cleanResult" class="groups-notice" :class="cleanResult.failed.length > 0 ? 'danger' : 'ok'">
                    已删 {{ cleanResult.removed.length }} / 共 {{ cleanResult.total }}；
                    <template v-if="cleanResult.failed.length > 0">
                        失败：{{ cleanResult.failed.map(item => `${item.id}（${item.error}）`).join('；') }}
                    </template>
                </div>
                <div class="save-bar groups-clean-bar">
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

<style scoped>
/* ── 模型网关通道页：白卡 + 渠道分组卡 + 紧凑表（只在本页生效） ─────
   令牌统一取 styles.css 的 :root；本页只做版式，不改对账 / 清理逻辑。 */

.groups-panel {
    min-width: 0;
}

/* 卡头：标题 13px/600 + 说明 12px，右侧刷新动作 */
.groups-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 12px 16px 10px;
    border-bottom: 1px solid var(--line);
}

.groups-head-main {
    min-width: 0;
}

.groups-title-line {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.groups-title {
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
}

.groups-total {
    color: var(--muted);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.groups-sub {
    margin: 3px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
}

.groups-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    flex-wrap: wrap;
    padding-top: 1px;
}

/* 筛选条 */
.groups-toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    padding: 9px 16px;
    border-bottom: 1px solid var(--line);
    background: var(--panel);
}

.groups-field {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.groups-field-label {
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    white-space: nowrap;
}

.groups-search {
    width: 240px;
}

.groups-toolbar-note {
    margin-left: auto;
    color: var(--muted);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 分段按钮：细边框胶囊，激活项白底浮起 */
.groups-seg {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef2f9 100%);
    box-shadow: inset 0 1px 2px rgba(16, 24, 40, 0.04);
}

.groups-seg-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 24px;
    padding: 0 9px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--muted);
    font-family: inherit;
    font-size: 11.5px;
    cursor: pointer;
    transition: background 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
}

.groups-seg-btn:hover {
    background: rgba(255, 255, 255, 0.72);
    color: var(--text);
}

.groups-seg-btn b {
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.groups-seg-btn.active {
    background: #ffffff;
    color: var(--brand);
    font-weight: 600;
    box-shadow:
        inset 0 0 0 1px rgba(79, 70, 229, 0.08),
        0 1px 2px rgba(16, 24, 40, 0.06),
        0 6px 14px -10px rgba(30, 41, 89, 0.25);
}

.groups-seg-btn.active b {
    color: var(--brand);
}

/* 统计条：一格一个读数，细分隔线 */
.groups-stats {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 0;
    padding: 8px 16px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.groups-stat {
    display: flex;
    align-items: baseline;
    gap: 6px;
    padding: 0 14px;
    border-left: 1px solid var(--line);
}

.groups-stat:first-child {
    padding-left: 0;
    border-left: 0;
}

.groups-stat b {
    color: var(--text);
    font-size: 15px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1.2;
}

.groups-stat span {
    color: var(--muted);
    font-size: 11px;
    white-space: nowrap;
}

.groups-stat.warn b {
    color: var(--warn);
}

.groups-stat.info b {
    color: #0369a1;
}

.groups-stat.ok b {
    color: var(--ok);
}

.groups-stat.danger b {
    color: var(--danger);
}

.groups-stat.muted b {
    color: var(--muted);
}

.groups-readonly {
    margin-left: auto;
    padding: 0 8px;
    border: 1px solid #c7d2fe;
    border-radius: 99px;
    background: linear-gradient(180deg, #f5f7ff 0%, #eef2ff 100%);
    color: var(--brand);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 19px;
    letter-spacing: 0.02em;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

/* 提示条 */
.groups-notice {
    margin: 10px 16px 0;
    padding: 8px 12px;
    border: 1px solid #f5ddb0;
    border-radius: 9px;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    color: #92400e;
    font-size: 12px;
    line-height: 1.6;
    box-shadow: inset 3px 0 0 rgba(217, 119, 6, 0.32);
}

.groups-notice.danger {
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
    box-shadow: inset 3px 0 0 rgba(220, 38, 38, 0.32);
}

.groups-notice.info {
    border-color: #c4e5f8;
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    color: #075985;
    box-shadow: inset 3px 0 0 rgba(14, 165, 233, 0.32);
}

.groups-notice.ok {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
    box-shadow: inset 3px 0 0 rgba(5, 150, 105, 0.32);
}

/* 空态：图标光晕 + 极淡径向渐变，不整块灰 */
.groups-empty {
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

.groups-empty-icon {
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

.groups-empty-icon :deep(.nav-icon) {
    width: 20px;
    height: 20px;
    opacity: 1;
}

.groups-empty p {
    margin: 0;
    color: var(--text-soft);
    font-size: 13px;
    font-weight: 600;
}

.groups-empty span {
    color: var(--muted);
    font-size: 12px;
}

/* 渠道分组卡：白底渐变 + 1px 柔边 + 12px 圆角 + 两层阴影 */
.groups-scroll {
    padding: 10px 16px 0;
}

.groups-channel {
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

.groups-channel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 9px 12px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.groups-channel-ident {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
}

.groups-channel-text {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.groups-channel-name {
    overflow: hidden;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.groups-channel-id {
    overflow: hidden;
    color: var(--faint);
    font-family: var(--font-mono);
    font-size: 11px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.groups-channel-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

/* 细胶囊：状态 / 计数共用 */
.groups-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 19px;
    padding: 0 8px;
    border: 1px solid var(--line);
    border-radius: 99px;
    background: var(--surface-2);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.groups-pill.ok {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
}

.groups-pill.warn {
    border-color: #f5ddb0;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    color: #b45309;
}

.groups-pill.info {
    border-color: #c4e5f8;
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    color: #0369a1;
}

.groups-pill.danger {
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
}

.groups-pill.muted {
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
}

.groups-dot {
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: currentColor;
}

/* 表：表头 11.5/600 次要色，正文 12.5，行高 38–40，悬停 #FAFBFC */
.groups-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
}

.groups-table th {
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

.groups-table th.num {
    text-align: right;
}

.groups-table td {
    height: 39px;
    padding: 4px 10px;
    overflow: hidden;
    border-bottom: 1px solid #f2f4f7;
    color: var(--text-soft);
    font-size: 12.5px;
    vertical-align: middle;
}

.groups-table tbody tr:hover td {
    background: #f3f7ff;
}

.groups-table tbody tr:last-child td {
    border-bottom: 0;
}

.groups-table td.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

/* 列宽按百分比：宽屏不再把某一列拉成一条长空白带 */
.groups-table col.c-status {
    width: 8%;
}

.groups-table col.c-model {
    width: 22%;
}

.groups-table col.c-account {
    width: 10%;
}

.groups-table col.c-group {
    width: 40%;
}

.groups-table col.c-pools {
    width: 13%;
}

.groups-table col.c-detail {
    width: 7%;
}

.groups-table col.c-provider {
    width: 22%;
}

.groups-table col.c-count {
    width: 8%;
}

.groups-table col.c-models {
    width: 44%;
}

.groups-stale-table col.c-pools {
    width: 26%;
}

.groups-mono {
    display: block;
    overflow: hidden;
    color: var(--text-soft);
    font-family: var(--font-mono);
    font-size: 11px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.groups-mono-sub {
    margin-top: 1px;
    color: var(--faint);
    font-size: 10.5px;
}

.groups-pool {
    display: inline-block;
    max-width: 100%;
    overflow: hidden;
    padding: 0 7px;
    border: 1px solid #c7d2fe;
    border-radius: 99px;
    background: linear-gradient(180deg, #f5f7ff 0%, #eef2ff 100%);
    color: var(--brand);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 18px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.groups-name {
    color: var(--text);
    font-size: 12.5px;
    font-weight: 500;
}

.groups-account-sub {
    margin-left: 6px;
    color: var(--muted);
    font-family: var(--font-mono);
    font-size: 10.5px;
}

.groups-clip {
    display: block;
    overflow: hidden;
    color: var(--text-soft);
    font-size: 11.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

/* 详情 / 清理弹窗：表头与行高同主表 */
.groups-detail-modal {
    width: min(760px, 94vw);
    border-radius: var(--radius);
}

.groups-detail-list {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px 16px;
    margin: 12px 0;
}

.groups-detail-row {
    display: flex;
    gap: 8px;
    min-width: 0;
}

.groups-detail-row dt {
    flex: 0 0 72px;
    color: var(--muted);
    font-size: 11.5px;
}

.groups-detail-row dd {
    flex: 1;
    margin: 0;
    color: var(--text);
    font-size: 12.5px;
    word-break: break-all;
}

.groups-detail-usage {
    padding-top: 10px;
    border-top: 1px solid var(--line);
}

.groups-detail-label {
    color: var(--text-soft);
    font-size: 11.5px;
    font-weight: 600;
}

.groups-detail-pre {
    margin: 6px 0 0;
    padding: 8px 10px;
    overflow: auto;
    border: 1px solid #e4e9f3;
    border-radius: 9px;
    background: linear-gradient(180deg, #fbfcff 0%, #f5f8fe 100%);
    color: var(--text-soft);
    font-family: var(--font-mono);
    font-size: 11px;
    line-height: 1.7;
    white-space: pre-wrap;
}

.groups-clean-modal {
    width: min(680px, 94vw);
    border-radius: var(--radius);
}

.groups-clean-scroll {
    max-height: 300px;
    margin-top: 8px;
    overflow: auto;
    border: 1px solid var(--line);
    border-radius: 8px;
}

.groups-clean-table th {
    position: sticky;
    top: 0;
}

.groups-clean-table td {
    height: 38px;
}

.groups-clean-empty {
    color: var(--muted);
    text-align: center;
}

.groups-clean-bar {
    margin-top: 10px;
    padding: 10px 0 0;
    border-top: 1px solid var(--line);
    background: var(--panel);
}

.groups-footer {
    margin-top: 6px;
    padding: 8px 16px;
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
    font-size: 11.5px;
}
</style>
