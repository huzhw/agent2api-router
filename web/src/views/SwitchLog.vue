<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { fetchSwitches } from '../api.js';
import { fmtClock, fmtTokens, accountShort } from '../format.js';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';
import { describeReason } from '../../../shared/switchReasons.js';

/**
 * 换号记录页（大白话）：每次换号为什么换、换自谁、换到谁、当时还排过谁。
 *
 * 三种触发源：
 * - switch  调度器主动换（旧号这次用不了了）
 * - failure 上一轮失败把号/渠道顶掉了
 * - activate 渠道首次激活（不算换号，是起量）
 *
 * 点一行展开：当时的候选渠道排序键 + 谁被哪道门淘汰 + 模型条目淘汰明细。
 * 5 秒自动刷新；只读，数据来自 router 内存环形流水。
 */
const REFRESH_MS = 5000;

const switches = ref([]);
const keyword = ref('');
const causeFilter = ref('all');
const updatedAt = ref(0);
const loading = ref(false);
const expanded = ref(new Set());
let timer = null;

async function pull() {
    loading.value = true;
    try {
        const payload = await fetchSwitches(100);
        switches.value = Array.isArray(payload.switches) ? payload.switches : [];
        updatedAt.value = Date.now();
    } catch {
        // 失败保留上次数据
    } finally {
        loading.value = false;
    }
}

/** 展开 / 收起某一条的决策快照。 */
function toggle(ts) {
    const next = new Set(expanded.value);
    if (next.has(ts)) {
        next.delete(ts);
    } else {
        next.add(ts);
    }
    expanded.value = next;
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

/** 粘性档：0 活跃号直连 / 1 首次激活 / 2 换号。 */
function stickyText(sticky) {
    if (sticky === 0) {
        return '活跃号直连';
    }
    if (sticky === 1) {
        return '首次激活';
    }
    return '换号';
}

/** 官方性：1 = 官方直转，0 = 无法确认。 */
function officialText(value) {
    return value === 1 ? '官方' : '—';
}

const filtered = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    return switches.value.filter(event => {
        if (causeFilter.value !== 'all' && event.cause !== causeFilter.value) {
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
    const active = list.filter(event => event.cause === 'switch').length;
    const failure = list.filter(event => event.cause === 'failure').length;
    const activate = list.filter(event => event.cause === 'activate').length;
    const channels = new Set(list.map(event => event.provider)).size;
    return { total: list.length, active, failure, activate, channels };
});

onMounted(() => {
    pull();
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 id
    });
    ensureIcons();
    timer = setInterval(pull, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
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
                <span class="muted-text acct-toolbar-note">只显示最近 100 条，完整记录保留 7 天</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 5 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div class="stat-grid stat-grid-4">
                <div class="stat-card">
                    <div class="stat-label">本次显示</div>
                    <div class="stat-value">{{ stats.total }}</div>
                    <div class="stat-hint">共 {{ switches.length }} 条</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">主动换号</div>
                    <div class="stat-value">{{ stats.active }}</div>
                    <div class="stat-hint">旧号这次用不了了</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">失败触发</div>
                    <div class="stat-value">{{ stats.failure }}</div>
                    <div class="stat-hint">上一轮失败顶掉的</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">涉及渠道</div>
                    <div class="stat-value">{{ stats.channels }}</div>
                    <div class="stat-hint">首次激活 {{ stats.activate }} 条</div>
                </div>
            </div>

            <div v-if="filtered.length === 0" class="empty acct-empty">
                没有换号记录。调度器一直用活跃号直连、或刚启动还没跑过请求，这里就是空的。
            </div>

            <div v-else class="acct-scroll">
                <table class="plan-table sw-log-table">
                    <colgroup>
                        <col class="sw-c-time" />
                        <col class="sw-c-provider" />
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
                            <th>换自 → 换到</th>
                            <th>触发源</th>
                            <th>原因</th>
                            <th>现场</th>
                            <th></th>
                        </tr>
                    </thead>
                    <tbody>
                        <template v-for="(event, index) in filtered" :key="event.ts + '-' + index">
                            <tr class="sw-log-row" @click="toggle(event.ts)">
                                <td class="num">{{ fmtClock(event.ts) }}</td>
                                <td>
                                    <div class="plan-ch">
                                        <ProviderLogo :provider="event.provider" :label="providerLabel(event.provider)" :size="18" :radius="5" />
                                        <div>
                                            <span class="account-name">{{ providerLabel(event.provider) }}</span>
                                            <span class="account-sub">{{ event.toModel || '—' }}</span>
                                        </div>
                                    </div>
                                </td>
                                <td>
                                    <span class="plan-mono" :title="event.fromAccount || '（无旧号）'">{{ event.fromAccount ? accountShort(event.fromAccount) : '（无）' }}</span>
                                    <span class="plan-mono-sub">→ {{ accountShort(event.toAccount) }}</span>
                                    <span v-if="event.fromProvider && event.fromProvider !== event.provider" class="plan-mono-sub">换自 {{ providerLabel(event.fromProvider) }}</span>
                                </td>
                                <td>
                                    <span class="chip status" :class="causeClass(event.cause)">
                                        <i class="chip-dot"></i>{{ causeText(event.cause) }}
                                    </span>
                                </td>
                                <td :title="reasonText(event)">
                                    <span class="plan-clip">{{ reasonText(event) }}</span>
                                </td>
                                <td>
                                    <span class="plan-mono">{{ failText(event) }}</span>
                                    <span class="plan-mono-sub">第 {{ event.attempt }} 次尝试</span>
                                </td>
                                <td class="num">
                                    <button class="btn small sw-log-toggle">{{ expanded.has(event.ts) ? '收起' : '看决策' }}</button>
                                </td>
                            </tr>
                            <tr v-if="expanded.has(event.ts)" class="sw-log-detail-row">
                                <td colspan="7">
                                    <div class="sw-log-detail">
                                        <div class="sw-log-meta">
                                            <span>请求 ID：<code>{{ event.requestId }}</code></span>
                                            <span>选路：{{ stickyText(event.sticky) }}</span>
                                            <span>档位：{{ event.tier || '—' }}</span>
                                            <span>上下文：{{ fmtTokens(event.contextTokens) }}</span>
                                            <span>输出：{{ fmtTokens(event.outputTokens) }}</span>
                                            <span v-if="event.cooldownRemainingSec">旧号冷却剩 {{ event.cooldownRemainingSec }} 秒</span>
                                            <span v-if="event.fromModel">旧模型：{{ event.fromModel }}</span>
                                            <span v-if="event.failError" class="sw-log-fail">上一轮错误：{{ event.failError }}</span>
                                        </div>

                                        <div class="sw-log-block">
                                            <div class="sw-log-block-title">当时排过的候选渠道（{{ event.decision?.candidateTotal ?? 0 }} 个，按最终名次）</div>
                                            <table v-if="event.decision?.candidates?.length" class="plan-table sw-log-sub">
                                                <colgroup>
                                                    <col class="sw-c-rank" />
                                                    <col class="sw-c-provider" />
                                                    <col class="sw-c-model" />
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
                                                        <th>能力分</th>
                                                        <th>官方</th>
                                                        <th>渠道顺位</th>
                                                        <th>粘性档</th>
                                                        <th>在飞</th>
                                                        <th>选中</th>
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    <tr v-for="(item, rank) in event.decision.candidates" :key="item.provider + '-' + rank" :class="{ 'sw-log-picked': item.picked }">
                                                        <td class="num">{{ rank + 1 }}</td>
                                                        <td>{{ providerLabel(item.provider) }}</td>
                                                        <td class="plan-clip">{{ item.model }}</td>
                                                        <td class="num">{{ item.capScore ?? '—' }}</td>
                                                        <td class="num">{{ officialText(item.official) }}</td>
                                                        <td class="num">{{ item.order }}</td>
                                                        <td class="num">{{ stickyText(item.sticky) }}</td>
                                                        <td class="num">{{ item.inFlight }}</td>
                                                        <td class="num">{{ item.picked ? '✓' : '—' }}</td>
                                                    </tr>
                                                </tbody>
                                            </table>
                                            <div v-else class="muted-text">没有候选快照（快照开关关了，或这次不是换号）。</div>
                                        </div>

                                        <div v-if="event.decision?.rejected?.length" class="sw-log-block">
                                            <div class="sw-log-block-title">被淘汰的渠道（共 {{ event.decision.rejectedTotal }} 个）</div>
                                            <table class="plan-table sw-log-sub">
                                                <colgroup>
                                                    <col class="sw-c-provider" />
                                                    <col class="sw-c-reason" />
                                                    <col class="sw-c-detail" />
                                                </colgroup>
                                                <thead>
                                                    <tr>
                                                        <th>渠道</th>
                                                        <th>淘汰原因</th>
                                                        <th>说明</th>
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    <tr v-for="(item, index) in event.decision.rejected" :key="item.provider + '-' + index">
                                                        <td>{{ providerLabel(item.provider) }}</td>
                                                        <td>{{ describeReason(item.reason) }}</td>
                                                        <td class="plan-clip">{{ item.detail || '—' }}</td>
                                                    </tr>
                                                </tbody>
                                            </table>
                                        </div>

                                        <div v-if="event.decision?.droppedMembers?.length" class="sw-log-block">
                                            <div class="sw-log-block-title">被淘汰的模型条目（共 {{ event.decision.droppedTotal }} 个）</div>
                                            <table class="plan-table sw-log-sub">
                                                <colgroup>
                                                    <col class="sw-c-provider" />
                                                    <col class="sw-c-model" />
                                                    <col class="sw-c-reason" />
                                                    <col class="sw-c-detail" />
                                                </colgroup>
                                                <thead>
                                                    <tr>
                                                        <th>渠道</th>
                                                        <th>模型</th>
                                                        <th>淘汰原因</th>
                                                        <th>说明</th>
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    <tr v-for="(item, index) in event.decision.droppedMembers" :key="item.provider + '-' + item.model + '-' + index">
                                                        <td>{{ providerLabel(item.provider) }}</td>
                                                        <td class="plan-clip">{{ item.model }}</td>
                                                        <td>{{ describeReason(item.reason) }}</td>
                                                        <td class="plan-clip">
                                                            {{ item.detail || '—' }}
                                                            <span v-if="item.blocks?.length" class="plan-mono-sub">
                                                                卡住的号：{{ item.blocks.map(block => accountShort(block.accountId) + '（' + describeReason(block.reason) + '）').join('、') }}
                                                            </span>
                                                        </td>
                                                    </tr>
                                                </tbody>
                                            </table>
                                        </div>
                                    </div>
                                </td>
                            </tr>
                        </template>
                    </tbody>
                </table>
            </div>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 5 秒自动刷新</span>
                <span class="footer-note">规则口径见「换号规则」页</span>
            </div>
        </section>
    </div>
</template>
