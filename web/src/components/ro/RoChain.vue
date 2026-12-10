<script setup>
import { computed, ref, watch } from 'vue';
import ProviderLogo from '../ProviderLogo.vue';
import AccessChip from '../AccessChip.vue';
import SimplePager from '../SimplePager.vue';
import { fmtDuration, fmtInt, fmtTokensZh } from '../../format.js';
import { providerLabel } from '../../composables/useChannelMeta.js';
import { describeReason } from '../../../../shared/switchReasons.js';
import { useFreshKeys } from './useRoMotion.js';
import {
    accessOfProvider,
    accountText,
    isOkRow,
    shortProviderOf,
    shortSession,
    statusTextOf,
    statusToneOf
} from './roFormat.js';

/**
 * 段 2 · 实时链路：会话 → 请求 → 尝试 → 结果。
 *
 * 一条横向流水线，四列同时可见，原来「请求流水 / 换号链路」两个页签合并成这一条：
 * - 左列会话：同一 sessionId 只列一次，按最近活动倒序；没有 sessionId 的请求各自成匿名会话；
 * - 第二列请求：选中会话下的每次请求（requestId）；
 * - 第三列尝试：选中请求的每次尝试，换号事件插在两次尝试之间；
 * - 第四列结果：选中请求的最终结果、跨度、token、换号次数。
 *
 * 口径红线：
 * 1. 会话「换号 M 次」优先用 monitor.switches.bySession（后端按当天流水算），
 *    只有当天流水没有这个会话时才退回内存流水累加 —— 重启后内存只剩几条也不能显示 0；
 * 2. 尝试状态文案 / 色档走 roFormat 的三件套，与全站一致；
 * 3. 「跨度」是首次尝试到末次尝试的墙钟时间（含排队与重试间隔），不是逐次耗时之和。
 */
const props = defineProps({
    /** 最近 100 条请求流水（每行一次尝试） */
    requests: { type: Array, default: () => [] },
    /** 最近 100 条换号流水 */
    switches: { type: Array, default: () => [] },
    /** monitor：只用来取 switches.bySession 与今日换号总数 */
    monitor: { type: Object, default: null },
    /** 运行态：取处理中合计（决定连线流不流动） */
    status: { type: Object, default: null }
});

/**
 * 每列一页几行：按链路段在 1440×900 下的实际高度（约 300px）定，
 * 让一列排满内容而不是底下空一大块；行高约 36px（尝试行 30px）。
 */
const SESSION_PAGE_SIZE = 6;
const CHAIN_PAGE_SIZE = 6;
const ATTEMPT_PAGE_SIZE = 7;

const sessionPage = ref(1);
const chainPage = ref(1);
const attemptPage = ref(1);
/** 选中的会话（key）与请求（requestId）；空 = 自动取最新 */
const selectedSessionKey = ref('');
const selectedRequestId = ref('');

/** 换号事件按 requestId 归组 */
const switchByRequest = computed(() => {
    const map = new Map();
    for (const event of props.switches) {
        const id = String(event?.requestId ?? '');
        if (!id) {
            continue;
        }
        const list = map.get(id) ?? [];
        list.push(event);
        map.set(id, list);
    }
    return map;
});

/**
 * 链路：同一 requestId 的多次尝试串成一条，结果看最后一次尝试。
 * 内存流水只保最近若干条，首条 attempt > 1 时标「前段已滚出」，不假装完整。
 */
const chains = computed(() => {
    const grouped = new Map();
    props.requests.forEach((row, index) => {
        let key = String(row?.requestId ?? '');
        if (!key) {
            key = `anon-${row?.ts ?? 0}-${index}`;
        }
        const item = grouped.get(key) ?? { id: key, rows: [] };
        item.rows.push(row);
        grouped.set(key, item);
    });

    const list = [];
    for (const [id, item] of grouped) {
        const rows = [...item.rows].sort((left, right) => {
            const attemptDiff = (Number(left.attempt) || 0) - (Number(right.attempt) || 0);
            if (attemptDiff !== 0) {
                return attemptDiff;
            }
            return (Number(left.ts) || 0) - (Number(right.ts) || 0);
        });
        const last = rows[rows.length - 1];
        const first = rows[0];
        list.push({
            id,
            attempts: rows,
            switches: switchByRequest.value.get(id) ?? [],
            startedAt: Number(first?.ts) || 0,
            endedAt: Number(last?.ts) || 0,
            ok: isOkRow(last),
            truncatedHead: (Number(first?.attempt) || 1) > 1,
            sessionId: String(last?.sessionId ?? '')
        });
    }
    list.sort((left, right) => right.endedAt - left.endedAt);
    return list;
});

/** 会话 → 今日换号次数（后端按当天流水算，不受内存条数影响） */
const switchCountBySession = computed(() => {
    const map = new Map();
    for (const item of props.monitor?.switches?.bySession ?? []) {
        map.set(String(item.sessionId), Number(item.count) || 0);
    }
    return map;
});

/**
 * 会话分组：同一 sessionId 只出现一次，按最近活动时间倒序。
 * 没有 sessionId 的链路各自成一个匿名会话（key 前缀 c:），不硬拼。
 */
const sessions = computed(() => {
    const groups = new Map();
    for (const chain of chains.value) {
        const key = chain.sessionId ? `s:${chain.sessionId}` : `c:${chain.id}`;
        let group = groups.get(key);
        if (!group) {
            group = { key, sessionId: chain.sessionId, chains: [], lastAt: 0, ok: 0, fail: 0, switches: 0 };
            groups.set(key, group);
        }
        group.chains.push(chain);
        group.lastAt = Math.max(group.lastAt, chain.endedAt);
        if (chain.ok) {
            group.ok += 1;
        } else {
            group.fail += 1;
        }
    }
    for (const group of groups.values()) {
        group.chains.sort((left, right) => right.endedAt - left.endedAt);
        const todaySwitches = group.sessionId ? switchCountBySession.value.get(group.sessionId) : undefined;
        if (todaySwitches !== undefined) {
            group.switches = todaySwitches;
        } else {
            let local = 0;
            for (const chain of group.chains) {
                local += chain.switches.length;
            }
            group.switches = local;
        }
    }
    return [...groups.values()].sort((left, right) => right.lastAt - left.lastAt);
});

/** 当前会话：选中的还在就用它，否则取最新的（数据刷新把旧会话挤出去时自动跟随） */
const currentSession = computed(() => {
    const rows = sessions.value;
    if (rows.length === 0) {
        return null;
    }
    const picked = rows.find(item => item.key === selectedSessionKey.value);
    if (picked) {
        return picked;
    }
    return rows[0];
});

/** 当前请求：选中的还在这个会话里就用它，否则取该会话最新一条 */
const currentChain = computed(() => {
    const session = currentSession.value;
    if (!session || session.chains.length === 0) {
        return null;
    }
    const picked = session.chains.find(item => item.id === selectedRequestId.value);
    if (picked) {
        return picked;
    }
    return session.chains[0];
});

// ── 分页 ────────────────────────────────────────────────────

const sessionPageCount = computed(() => Math.max(1, Math.ceil(sessions.value.length / SESSION_PAGE_SIZE)));
const sessionPageRows = computed(() => {
    const start = (sessionPage.value - 1) * SESSION_PAGE_SIZE;
    return sessions.value.slice(start, start + SESSION_PAGE_SIZE);
});

const chainPageCount = computed(() => {
    const total = currentSession.value ? currentSession.value.chains.length : 0;
    return Math.max(1, Math.ceil(total / CHAIN_PAGE_SIZE));
});
const chainPageRows = computed(() => {
    const rows = currentSession.value ? currentSession.value.chains : [];
    const start = (chainPage.value - 1) * CHAIN_PAGE_SIZE;
    return rows.slice(start, start + CHAIN_PAGE_SIZE);
});

/** 尝试列表：换号事件按 attempt 插到对应尝试之前（换号发生在「换到的那次尝试」之前） */
const attemptRows = computed(() => {
    const chain = currentChain.value;
    if (!chain) {
        return [];
    }
    const rows = [];
    for (const step of chain.attempts) {
        const event = chain.switches.find(item => Number(item?.attempt) === Number(step?.attempt));
        if (event) {
            rows.push({ kind: 'switch', key: `sw-${event.ts}-${event.attempt}`, event });
        }
        rows.push({ kind: 'attempt', key: `at-${step.ts}-${step.attempt}`, step });
    }
    return rows;
});

const attemptPageCount = computed(() => Math.max(1, Math.ceil(attemptRows.value.length / ATTEMPT_PAGE_SIZE)));
const attemptPageRows = computed(() => {
    const start = (attemptPage.value - 1) * ATTEMPT_PAGE_SIZE;
    return attemptRows.value.slice(start, start + ATTEMPT_PAGE_SIZE);
});

/** 页码夹回：5 秒刷新数据变短时不能停在空页 */
watch(sessionPageCount, (count) => {
    if (sessionPage.value > count) {
        sessionPage.value = count;
    }
});
watch(chainPageCount, (count) => {
    if (chainPage.value > count) {
        chainPage.value = count;
    }
});
watch(attemptPageCount, (count) => {
    if (attemptPage.value > count) {
        attemptPage.value = count;
    }
});

/** 换会话：请求页回 1、选中请求清空（跟随该会话最新一条） */
watch(() => currentSession.value?.key, (key) => {
    if (!key) {
        return;
    }
    chainPage.value = 1;
    if (selectedSessionKey.value !== key) {
        selectedRequestId.value = '';
    }
});

/** 换请求：尝试页回 1 */
watch(() => currentChain.value?.id, () => {
    attemptPage.value = 1;
});

function pickSession(key) {
    selectedSessionKey.value = key;
    selectedRequestId.value = '';
}

function pickChain(id) {
    selectedRequestId.value = id;
}

// ── 新行入场 ────────────────────────────────────────────────

/** 新到的会话 / 请求：只给头部几条挂入场动画，一帧超过 6 条不标（切页回来不整列抖） */
const freshSessions = useFreshKeys(computed(() => sessionPageRows.value), item => item.key);
const freshChains = useFreshKeys(computed(() => chainPageRows.value), item => item.id);

// ── 展示辅助 ────────────────────────────────────────────────

/** 处理中合计：全部渠道为 0 时连线转静态（没流量却在流动是假信号） */
const inflight = computed(() => {
    const rows = props.status?.channels ?? [];
    return rows.reduce((sum, channel) => sum + (Number(channel.inFlight) || 0), 0);
});

const busy = computed(() => inflight.value > 0);

/** 换号来源文案：渠道 + 账号（脱敏） */
function fromText(event) {
    if (!event?.fromAccount) {
        return '（没有旧号）';
    }
    const channel = providerLabel(event.fromProvider ?? '', { withAccess: false });
    const account = accountText({ account: event.fromAccount, accountName: event.fromAccountName });
    return `${channel} / ${account}`;
}

/** 换号原因文案：后端已按 shared/switchReasons.js 翻成人话 */
function reasonTextOf(event) {
    const text = String(event?.reasonText ?? '').trim();
    if (text) {
        return text;
    }
    const code = String(event?.reason ?? event?.cause ?? '').trim();
    if (code) {
        return code;
    }
    return '原因未记录';
}

/** 请求列标题：requestId 前 8 位 */
function shortId(id) {
    const text = String(id ?? '');
    return text.length > 8 ? `${text.slice(0, 8)}…` : text;
}

/** 会话列标题：有 sessionId 用短显，匿名会话用首条 requestId */
function sessionTitle(session) {
    if (session.sessionId) {
        return shortSession(session.sessionId);
    }
    return shortId(session.chains[0]?.id ?? '');
}

/** 尝试序号：attempt 从 0 起，人读用「第 N 次」 */
function attemptNo(step) {
    return (Number(step?.attempt) || 0) + 1;
}

/**
 * 耗时读数：单次尝试用这一次自己的耗时（标「耗时」）；
 * 多次尝试用首末尝试的墙钟时间（标「跨度」，含排队与重试间隔，不是逐次耗时之和）。
 * 单次尝试时首末时间戳相同，硬算跨度会得到 0 毫秒，对读者没有意义。
 */
const spanInfo = computed(() => {
    const chain = currentChain.value;
    if (!chain || chain.attempts.length === 0) {
        return { label: '耗时', text: '—', title: '' };
    }
    const last = chain.attempts[chain.attempts.length - 1];
    if (chain.attempts.length === 1) {
        return {
            label: '耗时',
            text: fmtDuration(last.durationMs),
            title: '这次请求只有一次尝试，显示这一次的耗时'
        };
    }
    return {
        label: '跨度',
        text: fmtDuration(Math.max(0, chain.endedAt - chain.startedAt)),
        title: '首次尝试到末次尝试的墙钟时间，含排队与重试间隔；不是逐次耗时之和'
    };
});

/** 结果列的失败摘要：最后一次尝试的错误 */
const failSummary = computed(() => {
    const chain = currentChain.value;
    if (!chain || chain.ok) {
        return '';
    }
    const last = chain.attempts[chain.attempts.length - 1];
    return String(last?.error ?? '') || statusTextOf(last);
});

/** 当前请求的 token 合计（各次尝试按最终结果只算一次：取最后一次的 token） */
const chainTokens = computed(() => {
    const chain = currentChain.value;
    if (!chain || chain.attempts.length === 0) {
        return null;
    }
    const last = chain.attempts[chain.attempts.length - 1];
    return Number(last?.totalTokens) || 0;
});

/** 今日换号总数（右上角） */
const switchTotal = computed(() => {
    const count = props.monitor?.switches?.count;
    return count === undefined || count === null ? '—' : fmtInt(count);
});
</script>

<template>
    <section class="ro-chain">
        <div class="ro-chain-head">
            <h2 class="ro-band-title">实时链路</h2>
            <span class="ro-chain-flow">会话 → 请求 → 尝试 → 结果</span>
            <span class="ro-chain-node" :class="{ 'is-busy': busy }">
                处理中 {{ fmtInt(inflight) }}
            </span>
            <span class="ro-chain-meta">最近 100 条流水 · 5 秒刷新 · 今日换号 {{ switchTotal }}</span>
        </div>

        <div class="ro-flow-grid">
            <!-- ── 列 1：会话 ───────────────────────────── -->
            <div class="ro-col">
                <div class="ro-col-head">
                    <span class="ro-col-title">会话</span>
                    <span class="ro-col-count">{{ sessions.length }}</span>
                </div>
                <div class="ro-col-body">
                    <button
                        v-for="session in sessionPageRows"
                        :key="session.key"
                        class="ro-row ro-session"
                        :class="{ 'is-active': currentSession && session.key === currentSession.key, 'is-new': freshSessions.has(session.key) }"
                        @click="pickSession(session.key)"
                    >
                        <span class="ro-row-main">
                            <span class="ro-row-id" :title="session.sessionId || session.chains[0]?.id">
                                {{ sessionTitle(session) }}
                            </span>
                            <span class="ro-row-sub">{{ session.chains.length }} 次请求 · 换号 {{ session.switches }} 次</span>
                        </span>
                        <span class="ro-pill" :class="session.fail > 0 ? 'danger' : 'ok'">
                            {{ session.fail > 0 ? '有失败' : '全部成功' }}
                        </span>
                    </button>
                    <div v-if="sessionPageRows.length === 0" class="ro-col-empty">最近还没有请求</div>
                    <div v-else-if="sessions.length <= SESSION_PAGE_SIZE" class="ro-col-tail">
                        共 {{ sessions.length }} 个会话 · 流水只保最近 100 条
                    </div>
                </div>
                <SimplePager
                    v-if="sessionPageCount > 1"
                    :page="sessionPage"
                    :page-size="SESSION_PAGE_SIZE"
                    :total="sessions.length"
                    unit="个会话"
                    @update:page="sessionPage = $event"
                />
            </div>

            <!-- 轨道 1 -->
            <div class="ro-rail" :class="{ 'is-busy': busy && currentSession }" aria-hidden="true">
                <i></i>
            </div>

            <!-- ── 列 2：请求 ───────────────────────────── -->
            <div class="ro-col">
                <div class="ro-col-head">
                    <span class="ro-col-title">请求</span>
                    <span class="ro-col-count">{{ currentSession ? currentSession.chains.length : 0 }}</span>
                </div>
                <div class="ro-col-body">
                    <button
                        v-for="chain in chainPageRows"
                        :key="chain.id"
                        class="ro-row ro-request"
                        :class="{ 'is-active': currentChain && chain.id === currentChain.id, 'is-new': freshChains.has(chain.id) }"
                        @click="pickChain(chain.id)"
                    >
                        <span class="ro-row-main">
                            <span class="ro-row-id" :title="chain.id">{{ shortId(chain.id) }}</span>
                            <span class="ro-row-sub">
                                {{ chain.attempts.length }} 次尝试 · 换号 {{ chain.switches.length }} 次
                            </span>
                        </span>
                        <span class="ro-pill" :class="chain.ok ? 'ok' : 'danger'">{{ chain.ok ? '成功' : '失败' }}</span>
                    </button>
                    <div v-if="chainPageRows.length === 0" class="ro-col-empty">这个会话没有请求</div>
                    <div v-else-if="currentSession && currentSession.chains.length <= CHAIN_PAGE_SIZE" class="ro-col-tail">
                        点任一条看它每次尝试与换号
                    </div>
                </div>
                <SimplePager
                    v-if="chainPageCount > 1"
                    :page="chainPage"
                    :page-size="CHAIN_PAGE_SIZE"
                    :total="currentSession ? currentSession.chains.length : 0"
                    unit="条"
                    @update:page="chainPage = $event"
                />
            </div>

            <!-- 轨道 2 -->
            <div class="ro-rail" :class="{ 'is-busy': busy && currentChain }" aria-hidden="true">
                <i></i>
            </div>

            <!-- ── 列 3：尝试 ───────────────────────────── -->
            <div class="ro-col">
                <div class="ro-col-head">
                    <span class="ro-col-title">尝试</span>
                    <span class="ro-col-count">{{ currentChain ? currentChain.attempts.length : 0 }}</span>
                </div>
                <div class="ro-col-body">
                    <template v-for="row in attemptPageRows" :key="row.key">
                        <!-- 换号条：插在换到的那次尝试之前 -->
                        <div v-if="row.kind === 'switch'" class="ro-switch">
                            <span class="ro-switch-arrow">⇄</span>
                            <span class="ro-switch-text">
                                换号：<b>{{ reasonTextOf(row.event) }}</b>
                            </span>
                            <span class="ro-switch-from" :title="`来自 ${row.event.fromProvider ?? ''}`">
                                {{ fromText(row.event) }}
                            </span>
                        </div>
                        <div v-else class="ro-attempt">
                            <span class="ro-attempt-no">{{ attemptNo(row.step) }}</span>
                            <ProviderLogo
                                :provider="row.step.provider"
                                :label="providerLabel(row.step.provider, { withAccess: false })"
                                :size="14"
                                :radius="3"
                            />
                            <span class="ro-attempt-channel" :title="row.step.provider">
                                {{ shortProviderOf(row.step.provider) }}
                            </span>
                            <span class="ro-attempt-model" :title="row.step.upstreamModel">{{ row.step.upstreamModel || '—' }}</span>
                            <span class="ro-attempt-acct" :title="row.step.account || ''">{{ accountText(row.step) }}</span>
                            <span class="ro-pill" :class="statusToneOf(row.step)" :title="row.step.error || ''">
                                {{ statusTextOf(row.step) }}
                            </span>
                            <span class="ro-attempt-dur">{{ fmtDuration(row.step.durationMs) }}</span>
                        </div>
                    </template>
                    <div v-if="attemptPageRows.length === 0" class="ro-col-empty">选一条请求看过程</div>
                    <div v-else-if="currentChain && currentChain.attempts.length <= 1" class="ro-col-tail">
                        这条请求一次就成功，没有换号
                    </div>
                </div>
                <SimplePager
                    v-if="attemptPageCount > 1"
                    :page="attemptPage"
                    :page-size="ATTEMPT_PAGE_SIZE"
                    :total="attemptRows.length"
                    unit="步"
                    @update:page="attemptPage = $event"
                />
            </div>

            <!-- 轨道 3 -->
            <div class="ro-rail" :class="{ 'is-busy': busy && currentChain }" aria-hidden="true">
                <i></i>
            </div>

            <!-- ── 列 4：结果 ───────────────────────────── -->
            <div class="ro-col ro-col-result">
                <div class="ro-col-head">
                    <span class="ro-col-title">结果</span>
                    <AccessChip
                        v-if="currentChain"
                        :access-id="accessOfProvider(currentChain.attempts[currentChain.attempts.length - 1]?.provider)"
                    />
                </div>
                <div class="ro-col-body">
                    <template v-if="currentChain">
                        <div class="ro-result-verdict" :class="currentChain.ok ? 'ok' : 'danger'">
                            {{ currentChain.ok ? '成功' : '失败' }}
                        </div>
                        <!-- 四格读数铺满列宽，不留右侧空档 -->
                        <div class="ro-result-grid">
                            <div class="ro-result-cell">
                                <span class="ro-result-label">尝试次数</span>
                                <b class="ro-result-num">{{ currentChain.attempts.length }}</b>
                                <span class="ro-result-sub">换号 {{ currentChain.switches.length }} 次</span>
                            </div>
                            <div class="ro-result-cell" :title="spanInfo.title">
                                <span class="ro-result-label">{{ spanInfo.label }}</span>
                                <b class="ro-result-num">{{ spanInfo.text }}</b>
                                <span class="ro-result-sub">{{ currentChain.attempts.length > 1 ? '含排队与重试' : '单次尝试' }}</span>
                            </div>
                            <div class="ro-result-cell">
                                <span class="ro-result-label">Token</span>
                                <b class="ro-result-num">{{ chainTokens === null ? '—' : fmtTokensZh(chainTokens) }}</b>
                                <span class="ro-result-sub">本次请求</span>
                            </div>
                            <div class="ro-result-cell" :class="{ 'is-danger': Boolean(failSummary) }">
                                <span class="ro-result-label">最终状态</span>
                                <b class="ro-result-num">{{ statusTextOf(currentChain.attempts[currentChain.attempts.length - 1]) }}</b>
                                <span class="ro-result-sub" :title="failSummary">{{ failSummary || '无错误' }}</span>
                            </div>
                        </div>
                        <div v-if="currentChain.truncatedHead" class="ro-result-note">
                            前段尝试已滚出内存流水，这里只显示最近几次
                        </div>
                    </template>
                    <div v-else class="ro-col-empty">选一条请求看结果</div>
                </div>
            </div>
        </div>
    </section>
</template>

<style scoped>
.ro-chain {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-height: 0;
    padding: 10px 14px 8px;
}

.ro-chain-head {
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex: 0 0 auto;
}

.ro-band-title {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--ro-text);
}

.ro-chain-flow {
    font-size: 11px;
    color: var(--ro-brand);
    letter-spacing: 0.04em;
}

/* 处理中节点：有在飞时呼吸，没有时静默 */
.ro-chain-node {
    position: relative;
    padding-left: 14px;
    font-size: 11px;
    color: var(--ro-muted);
}

.ro-chain-node::before {
    content: '';
    position: absolute;
    top: 50%;
    left: 2px;
    width: 6px;
    height: 6px;
    margin-top: -3px;
    border-radius: 50%;
    background: var(--ro-ok);
}

.ro-chain-node.is-busy::before {
    animation: ro-node-breathe 1.6s ease-in-out infinite alternate;
}

.ro-chain-meta {
    margin-left: auto;
    font-size: 11px;
    color: var(--ro-faint);
}

/* ── 四列 + 三条轨道 ──────────────────────────────────── */
.ro-flow-grid {
    display: grid;
    grid-template-columns: minmax(0, 24fr) 20px minmax(0, 28fr) 20px minmax(0, 30fr) 20px minmax(0, 18fr);
    gap: 0;
    flex: 1 1 auto;
    min-height: 0;
}

.ro-col {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    border: 1px solid var(--ro-line);
    border-radius: 8px;
    background: var(--ro-panel);
}

.ro-col-head {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 0 0 auto;
    padding: 5px 9px;
    border-bottom: 1px solid var(--ro-line);
    background: var(--ro-panel-2);
    border-radius: 8px 8px 0 0;
}

.ro-col-title {
    font-size: 11px;
    font-weight: 600;
    color: var(--ro-text-soft);
}

.ro-col-count {
    margin-left: auto;
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--ro-faint);
}

.ro-col-body {
    display: flex;
    flex-direction: column;
    gap: 4px;
    flex: 1 1 auto;
    min-height: 0;
    padding: 6px;
    overflow: hidden;
}

.ro-col-tail {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: 1 1 auto;
    min-height: 28px;
    font-size: 10px;
    color: var(--ro-faint);
}

.ro-col-empty {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: 1 1 auto;
    min-height: 40px;
    font-size: 11px;
    color: var(--ro-faint);
}

/* ── 行 ───────────────────────────────────────────────── */
.ro-row {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 7px 9px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: var(--ro-panel-2);
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: transform 0.18s var(--vr-ease), border-color 0.18s var(--vr-ease), background-color 0.18s var(--vr-ease);
}

.ro-row:hover {
    transform: translateX(2px);
    border-color: var(--ro-line-strong);
}

/* 选中：左侧品牌色竖条 + 品牌软底 */
.ro-row.is-active {
    border-color: rgba(124, 131, 255, 0.42);
    background: var(--ro-brand-soft);
    box-shadow: inset 2px 0 0 var(--ro-brand);
}

.ro-row.is-new {
    animation: ro-row-in 0.24s var(--vr-ease) both;
}

.ro-row-main {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    flex: 1 1 auto;
}

.ro-row-id {
    overflow: hidden;
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--ro-text);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-row-sub {
    overflow: hidden;
    font-size: 10px;
    color: var(--ro-faint);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* ── 状态胶囊 ─────────────────────────────────────────── */
.ro-pill {
    flex: 0 0 auto;
    padding: 1px 6px;
    border-radius: 99px;
    font-size: 10px;
    line-height: 15px;
    white-space: nowrap;
}

.ro-pill.ok {
    background: var(--ro-ok-soft);
    color: var(--ro-ok);
}

.ro-pill.warn {
    background: var(--ro-warn-soft);
    color: var(--ro-warn);
}

.ro-pill.danger {
    background: var(--ro-danger-soft);
    color: var(--ro-danger);
}

/* ── 尝试行 ───────────────────────────────────────────── */
/* 行保持自然高度：内容少时列内留白在底部，不把两三行拉成三倍高 */
.ro-col-body > .ro-row {
    flex: 0 0 auto;
    min-height: 36px;
}

.ro-col-body > .ro-attempt {
    flex: 0 0 auto;
    min-height: 30px;
}

.ro-attempt {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 9px;
    border-radius: 6px;
    background: var(--ro-panel-2);
    font-size: 10.5px;
}

.ro-attempt-no {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    width: 15px;
    height: 15px;
    border-radius: 50%;
    background: var(--ro-panel-3);
    color: var(--ro-muted);
    font-family: var(--font-mono);
    font-size: 9.5px;
}

.ro-attempt-channel {
    flex: 0 0 auto;
    color: var(--ro-text-soft);
    white-space: nowrap;
}

.ro-attempt-model {
    overflow: hidden;
    min-width: 0;
    flex: 1 1 auto;
    color: var(--ro-faint);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-attempt-acct {
    flex: 0 0 auto;
    color: var(--ro-muted);
    font-family: var(--font-mono);
    white-space: nowrap;
}

.ro-attempt-dur {
    flex: 0 0 auto;
    color: var(--ro-faint);
    font-family: var(--font-mono);
    white-space: nowrap;
}

/* 换号条：两次尝试之间，左侧一条竖线接到上一次 */
.ro-switch {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-left: 7px;
    padding: 2px 7px 2px 10px;
    border-left: 1px solid rgba(124, 131, 255, 0.42);
    font-size: 10px;
    color: var(--ro-muted);
}

.ro-switch-arrow {
    color: var(--ro-brand);
}

.ro-switch-text b {
    color: var(--ro-text-soft);
    font-weight: 600;
}

.ro-switch-from {
    overflow: hidden;
    margin-left: auto;
    color: var(--ro-faint);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* ── 结果列 ───────────────────────────────────────────── */
.ro-col-result .ro-col-body {
    gap: 6px;
}

.ro-result-verdict {
    flex: 0 0 auto;
    font-size: 26px;
    font-weight: 700;
    letter-spacing: 0.01em;
    line-height: 1.1;
}

.ro-result-verdict.ok {
    color: var(--ro-ok);
}

.ro-result-verdict.danger {
    color: var(--ro-danger);
}

/* 四格读数：2×2 铺满列宽，每格一行标签 + 大数字 + 说明 */
.ro-result-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 5px;
    flex: 1 1 auto;
    min-height: 0;
}

.ro-result-cell {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    padding: 5px 8px;
    border: 1px solid var(--ro-line);
    border-radius: 6px;
    background: var(--ro-panel-2);
}

.ro-result-label {
    font-size: 10.5px;
    color: var(--ro-muted);
}

.ro-result-num {
    overflow: hidden;
    font-family: var(--font-mono);
    font-size: 15px;
    font-weight: 650;
    color: var(--ro-text);
    text-overflow: ellipsis;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

.ro-result-sub {
    overflow: hidden;
    font-size: 10px;
    color: var(--ro-faint);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-result-cell.is-danger .ro-result-num,
.ro-result-cell.is-danger .ro-result-sub {
    color: var(--ro-danger);
}

.ro-result-note {
    flex: 0 0 auto;
    padding: 3px 6px;
    border-radius: 5px;
    background: var(--ro-warn-soft);
    color: var(--ro-warn);
    font-size: 10px;
}

/* ── 轨道：连线 + 流动亮点 ────────────────────────────── */
.ro-rail {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 0;
}

.ro-rail::before {
    content: '';
    width: 100%;
    height: 2px;
    border-radius: 99px;
    background: var(--ro-line);
}

/* 亮点：有在飞时沿线平移；没流量就停住（假信号） */
.ro-rail i {
    position: absolute;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--ro-brand);
    opacity: 0;
}

.ro-rail.is-busy i {
    animation: ro-rail-flow 1.8s linear infinite;
}

/* 分页条：贴列底，不参与滚动 */
.ro-col :deep(.simple-pager) {
    flex: 0 0 auto;
    padding: 3px 7px 5px;
    border-top: 1px solid var(--ro-line);
}

.ro-col :deep(.simple-pager-info) {
    font-size: 10px;
    color: var(--ro-faint);
}

.ro-col :deep(.btn) {
    padding: 1px 7px;
    font-size: 10.5px;
}

@keyframes ro-row-in {
    from {
        opacity: 0;
        transform: translateX(-6px);
    }

    to {
        opacity: 1;
        transform: translateX(0);
    }
}

@keyframes ro-node-breathe {
    from {
        opacity: 0.45;
        transform: scale(1);
    }

    to {
        opacity: 0.12;
        transform: scale(1.35);
    }
}

@keyframes ro-rail-flow {
    0% {
        opacity: 0;
        transform: translateX(-2px);
    }

    40% {
        opacity: 1;
    }

    100% {
        opacity: 0;
        transform: translateX(18px);
    }
}

/* ── 宽度不足：1280 以下按比例收窄，1024 以下改单列堆叠 ── */
@media (max-width: 1440px) {
    .ro-flow-grid {
        grid-template-columns: minmax(0, 26fr) 18px minmax(0, 26fr) 18px minmax(0, 30fr) 18px minmax(0, 18fr);
    }
}

@media (max-width: 1180px) {
    .ro-flow-grid {
        grid-template-columns: minmax(0, 1fr) 18px minmax(0, 1fr);
        grid-template-rows: auto 14px auto;
        row-gap: 0;
    }

    /* 2×2：会话 / 请求 一行，尝试 / 结果 一行；轨道改竖向 */
    .ro-rail {
        display: none;
    }
}

@media (prefers-reduced-motion: reduce) {
    .ro-row,
    .ro-row.is-new,
    .ro-chain-node.is-busy::before,
    .ro-rail.is-busy i {
        animation: none;
        transition: none;
        transform: none;
    }
}
</style>
