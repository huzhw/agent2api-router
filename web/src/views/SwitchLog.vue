<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import { ensureIcons } from '../icons.js';
import { fetchSwitches } from '../api.js';
import { fmtClock, fmtDateTime, fmtFullTime, fmtDuration, fmtTokens, fmtInt, accountShort } from '../format.js';
import { maskAccount } from '../mask.js';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';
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
const updatedAt = ref(0);
const loading = ref(false);
/** 当前打开的决策弹窗（null = 关闭） */
const active = ref(null);
/** 弹窗里展开明细的分组键（c-渠道原因 / m-条目原因 / fail 错误全文） */
const openGroups = ref(new Set());
let timer = null;

let pullInFlight = false;

async function pull() {
    // 在飞去重：上一轮还没回来就跳过本轮（后端慢时 5 秒轮询会堆请求）
    if (pullInFlight) {
        return;
    }
    pullInFlight = true;
    loading.value = true;
    try {
        const payload = await fetchSwitches(100);
        switches.value = Array.isArray(payload.switches) ? payload.switches : [];
        updatedAt.value = Date.now();
    } catch {
        // 失败保留上次数据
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

/** 输出需求是怎么定的：declared 客户端声明 / observed 实测 P95×系数 / cap 配置封顶。 */
function outputSourceText(event) {
    if (!event) {
        return '';
    }
    if (event.outputSource === 'observed') {
        return `实测 P95×系数（声明 ${fmtInt(event.outputDeclared)}）`;
    }
    if (event.outputSource === 'cap') {
        return `配置封顶 ${fmtInt(event.outputCap)}（声明 ${fmtInt(event.outputDeclared)}）`;
    }
    return `客户端声明 ${fmtInt(event.outputTokens)}`;
}

/** 档位列悬停：定档口径 + 三个候选值（声明 / 实测 / 封顶），事后能复算。 */
function tierTitle(event) {
    if (!event) {
        return '';
    }
    const context = fmtInt(event.contextTokens);
    const need = fmtInt(event.outputTokens);
    const declared = fmtInt(event.outputDeclared ?? event.outputTokens);
    const estimate = event.outputEstimate === null || event.outputEstimate === undefined ? '无样本' : fmtInt(event.outputEstimate);
    const cap = event.outputCap === null || event.outputCap === undefined ? '不封顶' : fmtInt(event.outputCap);
    return `上下文 ${context} · 本轮输出需求 ${need}`
        + `；需求 = min(声明 ${declared}，实测 P95×系数 ${estimate}，封顶 ${cap})，取最小的那个定档`
        + `；声明值只是客户端允许的上限，不是实际吐出量，实际用量看「请求流水」页`;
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
    const activeCount = list.filter(event => event.cause === 'switch').length;
    const failure = list.filter(event => event.cause === 'failure').length;
    const activate = list.filter(event => event.cause === 'activate').length;
    const channels = new Set(list.map(event => event.provider)).size;
    return { total: list.length, active: activeCount, failure, activate, channels };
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
    <div class="account-page fit-page">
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

            <div v-if="filtered.length === 0" class="empty acct-empty fit-empty">
                没有换号记录。调度器一直用活跃号直连、或刚启动还没跑过请求，这里就是空的。
            </div>

            <div v-else class="acct-scroll">
                <section class="channel-section">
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
                                    <td class="num" :title="fmtFullTime(event.ts)">{{ fmtDateTime(event.ts) }}</td>
                                    <td>
                                        <div class="plan-ch" :title="providerLabel(event.provider) + '（' + event.provider + '）'">
                                            <ProviderLogo :provider="event.provider" :label="providerLabel(event.provider)" :size="18" :radius="5" />
                                            <div>
                                                <span class="account-name">{{ providerLabel(event.provider) }}</span>
                                                <span class="account-sub">{{ event.toModel || '—' }}</span>
                                            </div>
                                        </div>
                                    </td>
                                    <td :title="tierTitle(event)">
                                        <span class="plan-mono">{{ tierText(event) }}</span>
                                        <span class="plan-mono-sub">{{ tierNumbers(event) }}</span>
                                    </td>
                                    <td>
                                        <span class="plan-mono" :title="maskAccount(event.fromAccount || '（无旧号）')">{{ event.fromAccount ? maskAccount(accountShort(event.fromAccount)) : '（无）' }}</span>
                                        <span class="plan-mono-sub">→ {{ maskAccount(accountShort(event.toAccount)) }}</span>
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
                                        <button class="btn small sw-log-toggle" @click="openDecision(event)">看决策</button>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </section>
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
                        <span class="chip status" :class="causeClass(active.cause)">
                            <i class="chip-dot"></i>{{ causeText(active.cause) }}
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
                                        <th title="调度排序第一键（1 起）：按渠道内最小启用模型的上下文 / 输出规格档从小到大，小规格先试、大规格留兜底">尝试顺序</th>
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
                                输出上限是客户端声明的 max_tokens（它决定落哪一档），不是实际吐出量；实际用了多少，在「请求流水」页按这个 requestId 查。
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
