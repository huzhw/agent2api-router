<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NInput } from 'naive-ui';
import Icon from '../components/Icon.vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import AccessChip from '../components/AccessChip.vue';
import { ensureIcons } from '../icons.js';
import { fetchSwitches } from '../api.js';
import { fmtClock, fmtDateTime, fmtFullTime, fmtDuration, fmtTokens, fmtInt, accountShort } from '../format.js';
import { maskAccount } from '../mask.js';
import { accessIdOfRow, accessLabelOf, ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';
import TierChip from '../components/TierChip.vue';
import { describeReason } from '../../../shared/switchReasons.js';
import { explainCandidate, explainSummary } from '../../../shared/decisionWhy.js';

/**
 * 换号监控页（大白话）：每次换号为什么换、换自谁、换到谁、当时还排过谁。
 *
 * 三种触发源：
 * - switch  调度器主动换（旧号这次用不了了）
 * - failure 上一轮失败把号/渠道顶掉了
 * - activate 渠道首次激活（不算换号，是起量）
 *
 * 主表只列结果；点「看决策」弹窗看完整因果：
 * 一句话结论 → 候选渠道表（每列带解释） → 被排除的按原因分组 → 请求现场。
 * 5 秒自动刷新；只读，数据来自 router 内存环形流水。
 */
const REFRESH_MS = 5000;

const switches = ref([]);
const keyword = ref('');
const causeFilter = ref('all');
/** 接入筛选：'all' = 不筛；其余是接入 id（agent2api / zcode2api / 以后新加的） */
const accessFilter = ref('all');
const updatedAt = ref(0);
const loading = ref(false);
/** 最近一次拉取失败的原话：首轮读不到时别再摆「没有换号记录」误导人 */
const error = ref('');
/** 当前打开的决策弹窗（null = 关闭） */
const active = ref(null);
/** 弹窗里展开明细的分组键（c-渠道原因 / m-条目原因 / fail 错误全文） */
const openGroups = ref(new Set());
let timer = null;

let pullInFlight = false;

async function pull() {
    // 轮询去重：上一轮还没回来就跳过本轮（后端慢时 5 秒轮询会堆请求）
    if (pullInFlight) {
        return;
    }
    pullInFlight = true;
    loading.value = true;
    try {
        const payload = await fetchSwitches(100);
        switches.value = Array.isArray(payload.switches) ? payload.switches : [];
        error.value = '';
        updatedAt.value = Date.now();
    } catch (e) {
        // 失败保留上次数据，同时把失败原因显出来
        error.value = e?.message || String(e);
    } finally {
        loading.value = false;
        // 无论成败都放行下一轮
        pullInFlight = false;
    }
}


/** 打开某条记录的决策弹窗（顺手锁住背景滚动）。 */
function openDecision(event) {
    active.value = event;
    openGroups.value = new Set();
    document.body.style.overflow = 'hidden';
}

/** 关闭弹窗并恢复背景滚动。 */
function closeDecision() {
    active.value = null;
    document.body.style.overflow = '';
}

/** 展开 / 收起分组明细。 */
function toggleGroup(key) {
    const next = new Set(openGroups.value);
    if (next.has(key)) {
        next.delete(key);
    } else {
        next.add(key);
    }
    openGroups.value = next;
}

function isGroupOpen(key) {
    return openGroups.value.has(key);
}

/** 触发源的中文名与配色。 */
const CAUSE_TEXT = {
    switch: '主动换号',
    failure: '失败触发',
    activate: '首次激活'
};

const CAUSE_CLASS = {
    switch: 'warn',
    failure: 'danger',
    activate: 'info'
};

function causeText(cause) {
    return CAUSE_TEXT[cause] ?? cause ?? '—';
}

function causeClass(cause) {
    return CAUSE_CLASS[cause] ?? 'muted';
}

/** 原因的人话说明：服务端已翻好，翻不到再本地兜底一次。 */
function reasonText(event) {
    if (event.reasonText) {
        return event.reasonText;
    }
    return describeReason(event.reason);
}

/** 失败现场：状态码 + 错误摘要。 */
function failText(event) {
    if (event.failStatus === null || event.failStatus === undefined) {
        return '—';
    }
    if (event.failStatus === 0) {
        return '连接失败';
    }
    return `上游 ${event.failStatus}`;
}

/** 结论句里用的失败短语。 */
function failPhrase(event) {
    if (event.failStatus === 0) {
        return '连接失败';
    }
    if (event.failStatus === 429) {
        return '上游 429（额度 / 限流）';
    }
    if (event.failStatus === 401 || event.failStatus === 403) {
        return `上游 ${event.failStatus}（鉴权 / 权限）`;
    }
    if (event.failStatus) {
        return `上游 ${event.failStatus}`;
    }
    return '上一轮失败';
}

/**
 * 一句话结论：这次到底发生了什么。
 * 三种触发源各一句话，读一句就不用再拼表格。
 */
function summaryText(event) {
    if (!event) {
        return '';
    }
    const to = maskAccount(accountShort(event.toAccount));
    const channel = providerLabel(event.provider);
    if (event.cause === 'activate') {
        return `${channel} 第一次启用，第 ${event.attempt} 次尝试落到 ${to}`;
    }
    const from = event.fromAccount ? maskAccount(accountShort(event.fromAccount)) : '（无旧号）';
    if (event.cause === 'failure') {
        if (event.fromProvider && event.fromProvider !== event.provider) {
            return `第 ${event.attempt} 次尝试换到 ${channel} 的 ${to}：上一轮在 ${providerLabel(event.fromProvider)} 被${failPhrase(event)}顶掉`;
        }
        return `第 ${event.attempt} 次尝试换到同渠道的 ${to}：上一轮的 ${from} 被${failPhrase(event)}顶掉`;
    }
    return `${channel} 的活跃号 ${from} 这次用不了（${reasonText(event)}），第 ${event.attempt} 次尝试换到 ${to}`;
}

/** 档位显示：优先带档位名（t6 超大输出），老记录回退只显示 id。 */
function tierText(event) {
    if (!event) {
        return '—';
    }
    if (event.tierLabel) {
        return `${event.tier} ${event.tierLabel}`;
    }
    return event.tier || '—';
}

/** 档位第二行：本轮上下文 / 定档用的输出需求。 */
function tierNumbers(event) {
    if (!event) {
        return '—';
    }
    return `上下文 ${fmtTokens(event.contextTokens)} · 需求 ${fmtTokens(event.outputTokens)}`;
}

/** 输出需求是怎么定的：declared 客户端声明 / usage 上一单返回 completion_tokens / cap 封顶（对外模型最大输出与 tierOutputCap 取小）。 */
function outputSourceText(event) {
    if (!event) {
        return '';
    }
    if (event.outputSource === 'usage') {
        return `上一单返回 ${fmtInt(event.outputEstimate)}（声明 ${fmtInt(event.outputDeclared)}）`;
    }
    if (event.outputSource === 'observed') {
        return `旧口径实测 P95×系数（声明 ${fmtInt(event.outputDeclared)}）`;
    }
    if (event.outputSource === 'cap') {
        return `封顶 ${fmtInt(event.outputCap)}（声明 ${fmtInt(event.outputDeclared)}）`;
    }
    return `客户端声明 ${fmtInt(event.outputTokens)}`;
}

/** 档位列悬停：定档口径 + 候选值（声明 / 上一单返回 / 封顶），事后能复算。 */
function tierTitle(event) {
    if (!event) {
        return '';
    }
    const context = fmtInt(event.contextTokens);
    const need = fmtInt(event.outputTokens);
    const declared = fmtInt(event.outputDeclared ?? event.outputTokens);
    const estimate = event.outputEstimate === null || event.outputEstimate === undefined ? '无（首单）' : fmtInt(event.outputEstimate);
    const cap = event.outputCap === null || event.outputCap === undefined ? '不封顶' : fmtInt(event.outputCap);
    let contextSource = '本轮字符粗估';
    if (event.contextSource === 'usage') {
        contextSource = '上一单返回 token + 新增粗估';
    }
    return `上下文 ${context}（${contextSource}） · 本轮输出需求 ${need}`
        + `；需求 = min(声明 ${declared}，上一单返回 completion_tokens ${estimate}，封顶 ${cap})，取最小的那个定档`
        + `；声明值只是客户端允许的上限，不是实际吐出量，实际用量看「全局请求流水」页`;
}

/** 换号档：0 活跃号直连 / 1 首次激活 / 2 换号。 */
function stickyText(sticky) {
    if (sticky === 0) {
        return '活跃号直连';
    }
    if (sticky === 1) {
        return '首次激活';
    }
    if (sticky === 2) {
        return '换号';
    }
    return '—';
}

/** 官方性：1 = 官方直发，0 = 无法确认。 */
function officialText(value) {
    return value === 1 ? '官方' : '—';
}

/** 模型能力：上下文窗口 / 最大输出一屏显示，如「338K / 64K」；旧快照没记这两项就整格显示 —。 */
function capsText(item) {
    if (item.contextWindow === null || item.contextWindow === undefined) {
        return '—';
    }
    return `${fmtTokens(item.contextWindow)} / ${fmtTokens(item.maxOutputTokens)}`;
}

/** 模型能力悬停：精确 token 数，事后能核对快照。 */
function capsTitle(item) {
    if (item.contextWindow === null || item.contextWindow === undefined) {
        return '旧快照没有模型能力字段（升级前记的）';
    }
    return `上下文窗口 ${fmtInt(item.contextWindow)} · 最大输出 ${fmtInt(item.maxOutputTokens)}`;
}

/**
 * 按原因分组：把同原因的渠道 / 条目并成一行，默认只露前几个名字。
 * labelOf 决定每个条目在预览里怎么称呼（渠道名 / 渠道+模型）。
 */
function groupByReason(list, labelOf, previewCount) {
    const map = new Map();
    for (const item of list ?? []) {
        const key = item.reason ?? 'unknown';
        const group = map.get(key) ?? { reason: key, text: describeReason(key), items: [] };
        group.items.push(item);
        map.set(key, group);
    }
    return [...map.values()]
        .sort((left, right) => right.items.length - left.items.length)
        .map(group => ({
            reason: group.reason,
            text: group.text,
            items: group.items,
            count: group.items.length,
            preview: group.items.slice(0, previewCount).map(labelOf).join('、')
                + (group.items.length > previewCount ? ' 等' : '')
        }));
}

/** 弹窗里的分组：渠道级 + 模型条目级分开算。 */
const activeGroups = computed(() => {
    const decision = active.value?.decision;
    if (!decision) {
        return { channel: [], member: [] };
    }
    return {
        channel: groupByReason(decision.rejected, item => providerLabel(item.provider), 3),
        member: groupByReason(decision.droppedMembers, item => `${providerLabel(item.provider)} ${item.model}`, 3)
    };
});

/** 弹窗「为啥选它」小结：完整链条（选中谁 → 同档怎么比 → 谁被挡在外面）。 */
const activeWhy = computed(() => {
    const decision = active.value?.decision;
    if (!decision) {
        return [];
    }
    return explainSummary(decision.candidates ?? [], decision.rejected ?? [], row => providerLabel(row.provider));
});

/** 每个落选候选「输在哪」一行：省得对着数字猜。 */
const activeLosers = computed(() => {
    const candidates = active.value?.decision?.candidates ?? [];
    return candidates
        .filter(item => !item.picked)
        .map(item => ({
            provider: item.provider,
            reason: explainCandidate(item, candidates, row => providerLabel(row.provider)) ?? '—'
        }));
});

/** 每个候选的「赢在哪 / 输在哪」一句话；快照缺字段时给 —。 */
function whyText(item) {
    const candidates = active.value?.decision?.candidates ?? [];
    if (!candidates.length) {
        return '—';
    }
    return explainCandidate(item, candidates, row => providerLabel(row.provider)) ?? '—';
}

/**
 * 接入筛选项：按全量换号记录数（不受触发源 / 搜索筛选影响），Agent2API 排第一，其余按 id 排。
 * 只有一家接入在跑时不显示这一栏。
 */
const accessOptions = computed(() => {
    const counts = new Map();
    for (const event of switches.value) {
        const id = accessIdOfRow(event);
        counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const rows = [...counts.entries()].map(([id, count]) => ({ id, label: accessLabelOf(id), count }));
    rows.sort((left, right) => {
        if (left.id === 'agent2api') {
            return -1;
        }
        if (right.id === 'agent2api') {
            return 1;
        }
        return left.id.localeCompare(right.id);
    });
    return rows;
});

const filtered = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    return switches.value.filter(event => {
        if (causeFilter.value !== 'all' && event.cause !== causeFilter.value) {
            return false;
        }
        if (accessFilter.value !== 'all' && accessIdOfRow(event) !== accessFilter.value) {
            return false;
        }
        if (!kw) {
            return true;
        }
        const text = [
            event.provider,
            providerLabel(event.provider),
            event.fromAccount,
            event.toAccount,
            event.reason,
            event.reasonText,
            event.failError,
            event.requestId
        ].join(' ').toLowerCase();
        return text.includes(kw);
    });
});

/** 顶部读数：换号条数、两种触发源占比、涉及渠道数。 */
const stats = computed(() => {
    const list = filtered.value;
    const activeCount = list.filter(event => event.cause === 'switch').length;
    const failure = list.filter(event => event.cause === 'failure').length;
    const activate = list.filter(event => event.cause === 'activate').length;
    const channels = new Set(list.map(event => event.provider)).size;
    return { total: list.length, active: activeCount, failure, activate, channels };
});

/**
 * 接入筛选兜底：筛选项按当前 100 条流水里的接入生成，某一家整段滚出环后选项卡会消失，
 * 筛位却还停在它上面 —— 自动回到「全部」，不让页面锁在空态。
 */
watch(accessOptions, (options) => {
    if (accessFilter.value === 'all') {
        return;
    }
    if (options.some(option => option.id === accessFilter.value)) {
        return;
    }
    accessFilter.value = 'all';
});

/** ESC 关弹窗（只在弹窗开着时生效）。 */
function onKeydown(event) {
    if (event.key === 'Escape' && active.value) {
        closeDecision();
    }
}

onMounted(() => {
    pull();
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 id
    });
    ensureIcons();
    window.addEventListener('keydown', onKeydown);
    timer = setInterval(pull, REFRESH_MS);
});

onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown);
    if (timer) {
        clearInterval(timer);
    }
    document.body.style.overflow = '';
});
</script>

<template>
    <div class="account-page fit-page sw-page">
        <section class="acct-panel">
            <div class="acct-toolbar sw-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="渠道 / 账号 / 原因 / 请求 ID…"
                        class="acct-search"
                    />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">触发源</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: causeFilter === 'all' }" @click="causeFilter = 'all'">全部</button>
                        <button class="seg-btn" :class="{ active: causeFilter === 'switch' }" @click="causeFilter = 'switch'">主动换号</button>
                        <button class="seg-btn" :class="{ active: causeFilter === 'failure' }" @click="causeFilter = 'failure'">失败触发</button>
                        <button class="seg-btn" :class="{ active: causeFilter === 'activate' }" @click="causeFilter = 'activate'">首次激活</button>
                    </div>
                </div>
                <!-- 接入筛选：两家以上接入都有换号记录时才出现 -->
                <div v-if="accessOptions.length > 1" class="acct-field">
                    <span class="acct-field-label">接入</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: accessFilter === 'all' }" @click="accessFilter = 'all'">
                            全部 <span class="seg-count">{{ switches.length }}</span>
                        </button>
                        <button
                            v-for="option in accessOptions"
                            :key="option.id"
                            class="seg-btn"
                            :class="{ active: accessFilter === option.id }"
                            @click="accessFilter = option.id"
                        >
                            {{ option.label }} <span class="seg-count">{{ option.count }}</span>
                        </button>
                    </div>
                </div>
                <span class="acct-toolbar-note">只显示最近 100 条，完整记录保留 7 天</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 5 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="sw-alert danger">
                读取失败：{{ error }}{{ updatedAt ? '（下面是上次读到的数据）' : '' }}
            </div>

            <!-- 顶部读数条：四个数并排 -->
            <div class="sw-stats">
                <div class="sw-stat">
                    <span class="sw-stat-label">本次显示</span>
                    <b class="sw-stat-value">{{ stats.total }}</b>
                    <span class="sw-stat-hint">共 {{ switches.length }} 条</span>
                </div>
                <div class="sw-stat">
                    <span class="sw-stat-label">主动换号</span>
                    <b class="sw-stat-value">{{ stats.active }}</b>
                    <span class="sw-stat-hint">旧号这次用不了了</span>
                </div>
                <div class="sw-stat">
                    <span class="sw-stat-label">失败触发</span>
                    <b class="sw-stat-value">{{ stats.failure }}</b>
                    <span class="sw-stat-hint">上一轮失败顶掉的</span>
                </div>
                <div class="sw-stat">
                    <span class="sw-stat-label">涉及渠道</span>
                    <b class="sw-stat-value">{{ stats.channels }}</b>
                    <span class="sw-stat-hint">首次激活 {{ stats.activate }} 条</span>
                </div>
            </div>

            <!-- 首轮加载：骨架块 -->
            <div v-if="!updatedAt && loading" class="sw-skeleton" aria-hidden="true">
                <div v-for="row in 6" :key="row" class="sw-skeleton-row">
                    <span class="sk sk-time"></span>
                    <span class="sk sk-provider"></span>
                    <span class="sk sk-tier"></span>
                    <span class="sk sk-swap"></span>
                    <span class="sk sk-reason"></span>
                </div>
            </div>

            <!-- 首轮就读不到：说清是没读到，不把「读失败」画成「没有换号」 -->
            <div v-else-if="!updatedAt && error" class="sw-empty">
                <span class="sw-empty-icon"><Icon name="swap" /></span>
                <p>换号流水这次没读到。</p>
                <span>看上方错误提示，点「刷新」重试。</span>
            </div>

            <!-- 空态：图标 + 一句说明 -->
            <div v-else-if="filtered.length === 0" class="sw-empty">
                <span class="sw-empty-icon"><Icon name="swap" /></span>
                <p>没有换号记录。</p>
                <span>调度器一直用活跃号直连、或刚启动还没跑过请求，这里就是空的。</span>
            </div>

            <div v-else class="acct-scroll">
                <div class="sw-table-wrap">
                    <div class="fit-scroll">
                        <table class="plan-table sw-log-table">
                            <colgroup>
                                <col class="sw-c-time" />
                                <col class="sw-c-provider" />
                                <col class="sw-c-tier" />
                                <col class="sw-c-swap" />
                                <col class="sw-c-cause" />
                                <col class="sw-c-reason" />
                                <col class="sw-c-state" />
                                <col class="sw-c-more" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>时间</th>
                                    <th>渠道</th>
                                    <th title="本轮请求落在哪个规格档：第一行档位名，第二行上下文 / 输出">档位</th>
                                    <th>换自 → 换到</th>
                                    <th>触发源</th>
                                    <th>原因</th>
                                    <th>现场</th>
                                    <th></th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="(event, index) in filtered" :key="event.ts + '-' + index" class="sw-log-row">
                                    <td class="num sw-time" :title="fmtFullTime(event.ts)">{{ fmtDateTime(event.ts) }}</td>
                                    <td>
                                        <div class="sw-channel" :title="providerLabel(event.provider) + '（' + event.provider + '）'">
                                            <ProviderLogo :provider="event.provider" :label="providerLabel(event.provider)" :size="18" :radius="5" />
                                            <div class="sw-channel-text">
                                                <span class="sw-channel-name">{{ providerLabel(event.provider, { withAccess: false }) }}</span>
                                                <TierChip :provider="event.provider" />
                                                <span class="sw-channel-sub">
                                                    <!-- 非 Agent2API 的行标接入徽标；默认那家不标 -->
                                                    <AccessChip :access-id="accessIdOfRow(event)" />
                                                    <span class="sw-channel-sub-text">{{ event.toModel || '—' }}</span>
                                                </span>
                                            </div>
                                        </div>
                                    </td>
                                    <td :title="tierTitle(event)">
                                        <span class="sw-cell-main">{{ tierText(event) }}</span>
                                        <span class="sw-cell-sub">{{ tierNumbers(event) }}</span>
                                    </td>
                                    <td>
                                        <span class="sw-cell-main" :title="event.fromAccount ? maskAccount(event.fromAccount) : ''">{{ event.fromAccount ? maskAccount(accountShort(event.fromAccount)) : '（无）' }}</span>
                                        <span class="sw-cell-sub">→ {{ maskAccount(accountShort(event.toAccount)) }}</span>
                                        <span v-if="event.fromProvider && event.fromProvider !== event.provider" class="sw-cell-sub">换自 {{ providerLabel(event.fromProvider) }}</span>
                                    </td>
                                    <td>
                                        <span class="sw-cause" :class="`tone-${causeClass(event.cause)}`">
                                            <i class="sw-cause-dot"></i>{{ causeText(event.cause) }}
                                        </span>
                                    </td>
                                    <td :title="reasonText(event)">
                                        <span class="sw-reason">{{ reasonText(event) }}</span>
                                    </td>
                                    <td>
                                        <span class="sw-cell-main">{{ failText(event) }}</span>
                                        <span class="sw-cell-sub">第 {{ event.attempt }} 次尝试</span>
                                    </td>
                                    <td class="num sw-more">
                                        <button class="btn small sw-log-toggle" @click="openDecision(event)">看决策</button>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 5 秒自动刷新</span>
                <span class="footer-note">规则口径见「换号规则 · 五环总览」页</span>
            </div>
        </section>

        <!-- 决策弹窗：一句话结论 → 候选渠道 → 被排除的分组 → 请求现场 -->
        <Teleport to="body">
            <div v-if="active" class="sw-modal-mask" @click.self="closeDecision">
                <div class="sw-modal" role="dialog" aria-modal="true">
                    <div class="sw-modal-head">
                        <span class="sw-modal-title">换号决策</span>
                        <span class="sw-cause" :class="`tone-${causeClass(active.cause)}`">
                            <i class="sw-cause-dot"></i>{{ causeText(active.cause) }}
                        </span>
                        <span class="sw-modal-time">{{ fmtDateTime(active.ts) }} · {{ active.requestId }}</span>
                        <button class="btn small sw-modal-close" @click="closeDecision">关闭</button>
                    </div>

                    <div class="sw-modal-body">
                        <div class="sw-summary" :class="causeClass(active.cause)">{{ summaryText(active) }}</div>

                        <div class="sw-block">
                            <div class="sw-block-title">
                                当时怎么选的 · 候选渠道
                                <span class="muted-text">（{{ active.decision?.candidateTotal ?? 0 }} 个，按最终名次）</span>
                            </div>
                            <!-- 为啥选它：把排序链条翻译成大白话，候选表只摆数字，讲逻辑靠这一段 -->
                            <div v-if="activeWhy.length" class="sw-why">
                                <div class="sw-why-title">为啥是它</div>
                                <p v-for="(line, index) in activeWhy" :key="'why-' + index" class="sw-why-line">{{ line }}</p>
                            </div>
                            <template v-if="active.decision?.candidates?.length">
                                <table class="plan-table sw-log-sub">
                                <colgroup>
                                    <col class="sw-c-rank" />
                                    <col class="sw-c-sub-provider" />
                                    <col class="sw-c-sub-model" />
                                    <col class="sw-c-sub-caps" />
                                    <col class="sw-c-sub-group" />
                                    <col class="sw-c-num" />
                                    <col class="sw-c-num" />
                                    <col class="sw-c-num" />
                                    <col class="sw-c-num" />
                                    <col class="sw-c-num" />
                                    <col class="sw-c-num" />
                                    <col class="sw-c-num" />
                                    <col class="sw-c-pick" />
                                </colgroup>
                                <thead>
                                    <tr>
                                        <th>名次</th>
                                        <th>渠道</th>
                                        <th>模型</th>
                                        <th title="该模型的能力上限：上下文窗口 / 最大输出（tokens）；旧快照没记显示 —">模型能力</th>
                                        <th title="代表条目按归类映射 / 内置猜法归属的家族键（模型评分页同一口径）；旧快照没记显示 —">归类</th>
                                        <th title="调度排序第二键：代表条目的模型评分（模型基础分，按来源类型比例扣减）">模型评分</th>
                                        <th title="调度排序第三键：实测健康分（成功率与首字延迟），高的优先；样本不足按中性分">实测健康分</th>
                                        <th title="1 = 官方直发（厂牌原版权重）；0 = 无法确认">官方</th>
                                        <th title="候选 / 备选梯队内的位次（1 起）：名单顺序 = 优先级，靠前的先上场；正常梯队显示 —">梯队位次</th>
                                        <th title="调度排序第一键（1 起）：按渠道「本单可服务条目」的最小规格档从小到大，小规格先试、大规格留兜底；低档有实测且差距到阈值时高档越档先试">尝试顺序</th>
                                        <th title="0 = 活跃号直连；1 = 首次激活；2 = 换号">换号档</th>
                                        <th title="当时该渠道正在处理的请求数">进行中</th>
                                        <th>选中</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-for="(item, rank) in active.decision.candidates" :key="item.provider + '-' + rank" :class="{ 'sw-log-picked': item.picked }" :title="whyText(item)">
                                        <td class="num">{{ rank + 1 }}</td>
                                        <td>{{ providerLabel(item.provider) }}</td>
                                        <td><ModelName :provider="item.provider" :model="item.model" /></td>
                                        <td class="num sw-caps-cell" :title="capsTitle(item)">{{ capsText(item) }}</td>
                                        <td class="sw-group-cell">{{ item.groupKey ?? '—' }}</td>
                                        <td class="num">{{ item.capScore ?? '—' }}</td>
                                        <td class="num">{{ item.observed ?? '—' }}</td>
                                        <td class="num">{{ officialText(item.official) }}</td>
                                        <td class="num">{{ item.tierRank ? item.tierRank : '—' }}</td>
                                        <td class="num">{{ item.tier ?? '—' }}</td>
                                        <td class="num">{{ stickyText(item.sticky) }}</td>
                                        <td class="num">{{ item.inFlight }}</td>
                                        <td class="num">{{ item.picked ? '✓' : '—' }}</td>
                                    </tr>
                                </tbody>
                                </table>
                                <!-- 落选者「输在哪」：候选表列已经很挤，单独摆成清单，一句一行 -->
                                <div v-if="activeLosers.length" class="sw-why-losers">
                                    <div v-for="row in activeLosers" :key="'lose-' + row.provider" class="sw-why-loser">
                                        <span class="sw-why-loser-name">{{ providerLabel(row.provider) }}</span>
                                        <span class="sw-why-loser-text">{{ row.reason }}</span>
                                    </div>
                                </div>
                            </template>
                            <div v-else class="muted-text">没有候选快照（快照开关关了，或这次不是换号）。</div>
                        </div>

                        <div v-if="activeGroups.channel.length || activeGroups.member.length" class="sw-block">
                            <div class="sw-block-title">
                                谁被排除了
                                <span class="muted-text">
                                    （{{ active.decision?.rejectedTotal ?? 0 }} 个渠道 · {{ active.decision?.droppedTotal ?? 0 }} 个模型条目，按原因合并）
                                </span>
                            </div>

                            <div v-for="group in activeGroups.channel" :key="'c-' + group.reason" class="sw-group">
                                <div class="sw-group-head" @click="toggleGroup('c-' + group.reason)">
                                    <span class="sw-group-tag">渠道</span>
                                    <span class="sw-group-name">{{ group.text }}</span>
                                    <span class="sw-group-count">{{ group.count }} 个</span>
                                    <span class="sw-group-peek">{{ group.preview }}</span>
                                    <span class="sw-group-more">{{ isGroupOpen('c-' + group.reason) ? '收起' : '明细' }}</span>
                                </div>
                                <div v-if="isGroupOpen('c-' + group.reason)" class="sw-group-body">
                                    <div v-for="(item, index) in group.items" :key="index" class="sw-group-row">
                                        <span class="sw-group-cell">{{ providerLabel(item.provider) }}</span>
                                        <span class="sw-group-cell muted-text">{{ item.detail || '—' }}</span>
                                    </div>
                                </div>
                            </div>

                            <div v-for="group in activeGroups.member" :key="'m-' + group.reason" class="sw-group">
                                <div class="sw-group-head" @click="toggleGroup('m-' + group.reason)">
                                    <span class="sw-group-tag">条目</span>
                                    <span class="sw-group-name">{{ group.text }}</span>
                                    <span class="sw-group-count">{{ group.count }} 条</span>
                                    <span class="sw-group-peek">{{ group.preview }}</span>
                                    <span class="sw-group-more">{{ isGroupOpen('m-' + group.reason) ? '收起' : '明细' }}</span>
                                </div>
                                <div v-if="isGroupOpen('m-' + group.reason)" class="sw-group-body">
                                    <div v-for="(item, index) in group.items" :key="index" class="sw-group-row">
                                        <span class="sw-group-cell">{{ providerLabel(item.provider) }} · {{ item.model }}</span>
                                        <span class="sw-group-cell muted-text">
                                            {{ item.detail || '—' }}
                                            <template v-if="item.blocks && item.blocks.length">
                                                <br />
                                                卡住的号：{{ item.blocks.map(block => maskAccount(accountShort(block.accountId)) + '（' + describeReason(block.reason) + '）').join('、') }}
                                            </template>
                                        </span>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div class="sw-block">
                            <div class="sw-block-title">请求现场</div>
                            <div class="sw-meta">
                                <span>档位：{{ tierText(active) }}</span>
                                <span>上下文：{{ fmtTokens(active.contextTokens) }}</span>
                                <span>输出需求：{{ fmtTokens(active.outputTokens) }}（{{ outputSourceText(active) }}）</span>
                                <span>选路：{{ stickyText(active.sticky) }}</span>
                                <span v-if="active.fromModel">旧模型：{{ active.fromModel }}</span>
                                <span v-if="active.toModel">新模型：{{ active.toModel }}</span>
                                <span v-if="active.cooldownRemainingSec">旧号冷却剩 {{ fmtDuration(active.cooldownRemainingSec * 1000) }}</span>
                            </div>
                            <p class="sw-note">
                                输出上限是客户端声明的 max_tokens（它决定落哪一档），不是实际吐出量；实际用了多少，在「全局请求流水」页按这个 requestId 查。
                            </p>
                            <div v-if="active.failError" class="sw-fail">
                                <button class="btn small" @click="toggleGroup('fail')">
                                    {{ isGroupOpen('fail') ? '收起上一轮错误' : '展开上一轮错误' }}
                                </button>
                                <pre v-if="isGroupOpen('fail')" class="sw-fail-pre">{{ active.failError }}</pre>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </Teleport>
    </div>
</template>

<style scoped>
/* ── 换号监控页：事件表 + 决策弹窗（只在本页生效）── */

/* 页面根：作为本页样式的作用域钩子，同时兜住窄屏收缩 */
.sw-page {
    min-width: 0;
}

.sw-toolbar {
    padding: 10px 16px;
    background: var(--vr-surface-head);
}

/* 搜索框聚焦：品牌描边 + 一圈柔光环（Naive 内部描边单独一套） */
.sw-toolbar :deep(.acct-search.n-input--focus .n-input__state-border) {
    border-color: var(--brand);
    box-shadow: var(--vr-focus);
}

/* 读取失败提示条：与失败台账 / 任务页同一套（浅红底 + 细边） */
.sw-alert {
    flex: none;
    margin: 8px 16px 0;
    padding: 7px 10px;
    border: 1px solid #fecaca;
    border-radius: var(--radius-sm);
    background: var(--danger-soft);
    color: var(--danger);
    font-size: 12px;
}

/* 页脚说明：单行省略，长文案不把卡片撑出横向滚动 */
.footer-note {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.sw-toolbar .btn.small,
.sw-modal .btn.small {
    height: 28px;
    padding: 0 10px;
    display: inline-flex;
    align-items: center;
}

.sw-stats {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px;
    padding: 12px 16px 0;
    flex-shrink: 0;
}

.sw-stat {
    position: relative;
    overflow: hidden;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 9px 12px 9px 15px;
    background: var(--vr-surface-grad);
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    box-shadow: var(--vr-card-shadow);
}

/* 左侧 3px 语义条：总数靛蓝 / 主动换号蓝 / 失败触发琥珀 / 涉及渠道绿 */
.sw-stat::before {
    content: '';
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 3px;
    background: linear-gradient(180deg, #818cf8 0%, #4f46e5 100%);
}

.sw-stat:nth-child(2)::before {
    background: linear-gradient(180deg, #38bdf8 0%, #0284c7 100%);
}

.sw-stat:nth-child(3)::before {
    background: linear-gradient(180deg, #fbbf24 0%, #d97706 100%);
}

.sw-stat:nth-child(4)::before {
    background: linear-gradient(180deg, #34d399 0%, #059669 100%);
}

.sw-stat-label {
    font-size: 11.5px;
    letter-spacing: 0.02em;
    color: var(--muted);
}

.sw-stat-value {
    font-size: 22px;
    font-weight: 650;
    line-height: 1.1;
    letter-spacing: -0.4px;
    color: var(--text);
    font-variant-numeric: tabular-nums;
}

.sw-stat-hint {
    margin-top: 1px;
    font-size: 10.5px;
    color: var(--faint);
}

.sw-table-wrap {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    margin: 12px 16px 8px;
    padding: 0;
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    background: var(--vr-surface-grad);
    box-shadow: var(--vr-card-shadow);
    overflow: hidden;
}

/* 表格：11 表头 / 12.5 正文 / 细分隔线；列宽走 styles.css 的百分比，窄屏各列一起收 */
.sw-log-table {
    width: 100%;
    table-layout: fixed;
}

.sw-log-table th {
    height: 34px;
    padding: 0 12px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--muted);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    border-top: 0;
    border-bottom: 1px solid var(--line);
}

.sw-log-table td {
    height: 40px;
    padding: 6px 12px;
    font-size: 12.5px;
    color: var(--text-soft);
    border-bottom: 1px solid var(--line);
    vertical-align: middle;
}

.sw-log-table tbody tr:hover td {
    background: #f3f7ff;
}

.sw-log-table tbody tr:last-child td {
    border-bottom: 0;
}

.sw-time {
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--muted);
    white-space: nowrap;
}

.sw-channel {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.sw-channel-text {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
}

.sw-channel-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12.5px;
    font-weight: 500;
    color: var(--text);
}

.sw-channel-sub {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--faint);
}

.sw-channel-sub-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.sw-cell-main {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    color: var(--text-soft);
}

.sw-cell-sub {
    display: block;
    margin-top: 1px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 10.5px;
    color: var(--faint);
}

/* 触发源：软底细边短胶囊，颜色只表语义（胶囊里本身带文案） */
.sw-cause {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 20px;
    padding: 0 8px;
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    white-space: nowrap;
}

.sw-cause-dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: currentColor;
    flex: none;
    box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.65);
}

.sw-cause.tone-warn {
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    border-color: #f5ddb0;
    color: #b45309;
}

.sw-cause.tone-danger {
    background: linear-gradient(180deg, #fff6f6 0%, #ffeded 100%);
    border-color: #f6c9c9;
    color: #b91c1c;
}

.sw-cause.tone-info {
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    border-color: #c4e5f8;
    color: #0369a1;
}

.sw-cause.tone-muted {
    background: linear-gradient(180deg, #f8fafc 0%, #f1f4f9 100%);
    border-color: var(--line);
    color: var(--muted);
}

/* 原因：软底短胶囊，长文本省略，全文在 title */
.sw-reason {
    display: inline-block;
    max-width: 100%;
    padding: 1px 8px;
    border: 1px solid #e4e9f3;
    border-radius: 999px;
    background: linear-gradient(180deg, #fbfcff 0%, #f5f8fd 100%);
    color: var(--text-soft);
    font-size: 11.5px;
    line-height: 18px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    vertical-align: middle;
}

.sw-more {
    padding-right: 12px;
}

.sw-log-toggle {
    height: 28px;
    padding: 0 10px;
}

/* 空态 */
.sw-empty {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 24px;
    text-align: center;
    color: var(--muted);
}

/* 空态图标：品牌软底 + 光晕（与全站空态同一语言） */
.sw-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    border: 1px solid #e2e7ff;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.055),
        0 10px 22px -14px rgba(79, 70, 229, 0.45);
}

.sw-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.sw-empty p {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-soft);
}

.sw-empty span {
    font-size: 12px;
    color: var(--muted);
}

/* 首轮骨架 */
.sw-skeleton {
    flex: 1;
    min-height: 0;
    padding: 12px 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.sw-skeleton-row {
    display: flex;
    align-items: center;
    gap: 18px;
    height: 40px;
    padding: 0 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
    background: var(--panel);
}

.sk {
    display: block;
    height: 10px;
    border-radius: 999px;
    background-image: linear-gradient(90deg, #eef2f8 0%, #f8fafe 50%, #eef2f8 100%);
    background-size: 220% 100%;
    animation: sw-sk-sheen 1.6s linear infinite;
}

.sk-time {
    width: 96px;
}

.sk-provider {
    width: 140px;
}

.sk-tier {
    width: 100px;
}

.sk-swap {
    width: 130px;
}

.sk-reason {
    flex: 1;
}

@keyframes sw-sk-sheen {
    0% {
        background-position: 130% 0;
    }

    100% {
        background-position: -30% 0;
    }
}

@media (prefers-reduced-motion: reduce) {
    .sk {
        animation: none;
        background-image: none;
        background-color: #eef2f8;
    }
}

/* ── 决策弹窗：浅色面板分层，不做卡片套卡片 ── */
.sw-modal {
    border-radius: var(--radius);
}

/* 弹窗内区块：块间留白由 .sw-modal-body 的 gap 负责，这里只兜住窄屏收缩 */
.sw-block {
    min-width: 0;
}

.sw-modal-head {
    padding: 12px 16px;
    background: var(--vr-surface-head);
    border-bottom: 1px solid var(--line);
}

.sw-modal-body {
    gap: 14px;
    padding: 14px 16px 16px;
}

/* 一句话结论：软渐变底 + 左侧语义色条（全局已有 3px 左边框，这里只换渐变面） */
.sw-summary {
    border-radius: var(--radius-sm);
    font-size: 12.5px;
    background-image: linear-gradient(180deg, #f4f9ff 0%, #ebf4ff 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.7);
}

.sw-summary.warn {
    background-image: linear-gradient(180deg, #fffcf2 0%, #fff6e3 100%);
}

.sw-summary.danger {
    background-image: linear-gradient(180deg, #fff7f7 0%, #ffefef 100%);
}

.sw-summary.info {
    background-image: linear-gradient(180deg, #f4f9ff 0%, #ebf4ff 100%);
}

/* 最终选中的候选行：淡蓝底 + 首列品牌竖条，扫一眼知道排第一的是谁 */
.sw-log-sub .sw-log-picked td {
    background: linear-gradient(180deg, #f3f9ff 0%, #ebf4ff 100%);
}

.sw-log-sub .sw-log-picked td:first-child {
    box-shadow: inset 3px 0 0 #60a5fa;
}

.sw-block-title {
    margin-bottom: 8px;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--line);
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
}

.sw-why {
    background: var(--surface-2);
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
}

.sw-why-title {
    color: var(--text-soft);
}

/* 候选取证表：浅色底 + 细边框，贴在同一块面板里 */
.sw-log-sub {
    background: var(--surface-2);
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
}

.sw-log-sub th {
    background: transparent;
    border-top: 0;
}

/* 被排除分组：一行一组，用分隔线，不再每组一张小卡 */
.sw-group {
    margin-bottom: 0;
    border: 0;
    border-top: 1px solid var(--line);
    border-radius: 0;
}

.sw-group:last-child {
    border-bottom: 1px solid var(--line);
}

.sw-group-head {
    padding: 7px 8px;
    background: transparent;
}

.sw-group-head:hover {
    background: var(--surface-2);
}

.sw-group-tag {
    border: 1px solid var(--line);
    background: var(--surface-2);
    color: var(--text-soft);
}

.sw-group-body {
    border-top: 1px solid var(--line);
    background: var(--surface-2);
}

.sw-group-more {
    color: var(--brand);
}

.sw-meta {
    font-size: 11.5px;
}

.sw-note {
    color: var(--faint);
}

.sw-fail-pre {
    border-radius: var(--radius-sm);
}

@media (max-width: 1080px) {
    .sw-stats {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}
</style>
