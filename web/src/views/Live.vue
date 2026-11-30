<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { fetchRequests, fetchState, fetchStatus, fmtClock } from '../api.js';

/**
 * 现在状态页（大白话）：谁在干活 · 哪些号在歇着 · 最近请求。
 * 5 秒自动刷新；数据来自后台运行时状态和请求流水，只读。
 */
const REFRESH_MS = 5000;

const channels = ref([]);
const requests = ref([]);
const labels = ref({});
const updatedAt = ref(0);
const loading = ref(false);
let timer = null;

async function pull() {
    loading.value = true;
    try {
        const [status, flow] = await Promise.all([fetchStatus(), fetchRequests(30)]);
        channels.value = Array.isArray(status.channels) ? status.channels : [];
        requests.value = Array.isArray(flow.requests) ? flow.requests : [];
        updatedAt.value = Date.now();
    } catch {
        // 失败保留上次数据
    } finally {
        loading.value = false;
    }
}

/** 渠道全名只拉一次（label 很少变），不跟 5 秒轮询一起跑。 */
async function pullLabels() {
    try {
        const state = await fetchState();
        const next = {};
        for (const channel of state.channels || []) {
            next[channel.id] = channel.label;
        }
        labels.value = next;
    } catch {
        // 读不到就先显示 id
    }
}

function providerLabel(provider) {
    return labels.value[provider] || provider || '—';
}

onMounted(() => {
    pull();
    pullLabels();
    ensureIcons();
    timer = setInterval(pull, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

function shortId(accountId) {
    const text = String(accountId ?? '');
    const match = text.match(/-account-([0-9a-f]+)$/i);
    const hash = match ? match[1] : text;
    return hash.slice(0, 8) || '—';
}

function fmtTime(ts) {
    if (!ts) {
        return '—';
    }
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

function outcome(request) {
    if (request.status >= 200 && request.status < 300) {
        return '成功';
    }
    if (request.status === 429) {
        return '太忙了';
    }
    if (request.status === 403) {
        return '号被拒';
    }
    if (request.status > 0) {
        return `出错 ${request.status}`;
    }
    return request.error ? '失败' : '—';
}

function outcomeClass(request) {
    if (request.status >= 200 && request.status < 300) {
        return 'ok';
    }
    return 'danger';
}

/** 只显示「有动静」的渠道：有活跃号 / 在干 / 换号锁 / 冷却。 */
const busyChannels = computed(() => (
    (channels.value || []).filter(channel => (
        channel.activeAccountId || channel.inFlight > 0 || channel.switching
        || channel.switchLocked || channel.channelCooling || (channel.cooldowns?.length > 0)
    ))
));

function coolingText(channel) {
    const count = channel.cooldowns?.length ?? 0;
    if (!count) {
        return '';
    }
    const earliest = Math.min(...channel.cooldowns.map(item => item.until));
    return `${count} 个 · 歇到 ${fmtClock(earliest)}`;
}

function coolingTitle(channel) {
    return (channel.cooldowns ?? [])
        .map(item => `${shortId(item.accountId)} 歇到 ${fmtClock(item.until)}`)
        .join('，');
}
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    每个家同时只用一个号、最多干 2 件事；号出错会歇一会儿再上岗
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 5 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="busyChannels.length === 0" class="empty acct-empty">
                还没有请求进来。等 DSH / ZCode 开始用这个后台，这里就会显示谁在干活。
            </div>

            <div v-else class="acct-scroll">
                <section class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">干</div>
                            <div>
                                <div class="channel-name">谁在干活</div>
                                <div class="channel-id">一家一个号 · 一家最多同时干 2 件</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ busyChannels.length }} 家</span>
                        </div>
                    </div>
                    <table class="plan-table plan-live-table">
                        <colgroup>
                            <col class="c-ch" />
                            <col class="c-acc" />
                            <col class="c-doing" />
                            <col class="c-lock" />
                            <col class="c-rest" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>家</th>
                                <th>正在用的号</th>
                                <th>正在干</th>
                                <th>换号锁</th>
                                <th>歇着的号</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="channel in busyChannels" :key="channel.provider">
                                <td>
                                    <div class="plan-ch">
                                        <ProviderLogo :provider="channel.provider" :label="providerLabel(channel.provider)" :size="20" :radius="5" />
                                        <span class="account-name">{{ providerLabel(channel.provider) }}</span>
                                    </div>
                                </td>
                                <td class="plan-mono" :title="channel.activeAccountId || ''">
                                    {{ shortId(channel.activeAccountId) }}
                                </td>
                                <td>
                                    <span class="chip status" :class="channel.inFlight > 0 ? 'ok' : 'muted'">
                                        <i class="chip-dot"></i>{{ channel.inFlight }} 件
                                    </span>
                                </td>
                                <td>
                                    <span v-if="channel.switchLocked" class="chip status warn" title="刚换过号，短时间内不会再换">
                                        <i class="chip-dot"></i>{{ fmtClock(channel.switchLockUntil) }} 前解
                                    </span>
                                    <span v-else class="muted-text">—</span>
                                </td>
                                <td>
                                    <span v-if="coolingText(channel)" class="chip status danger" :title="coolingTitle(channel)">
                                        <i class="chip-dot"></i>{{ coolingText(channel) }}
                                    </span>
                                    <span v-else class="muted-text">—</span>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <section class="channel-section">
                <div class="channel-section-head">
                    <div class="channel-head-left">
                        <div class="plan-pool-badge">流</div>
                        <div>
                            <div class="channel-name">最近的请求</div>
                            <div class="channel-id">谁接的活 · 成没成功 · 花了多少 token</div>
                        </div>
                    </div>
                    <div class="channel-counts">
                        <span class="chip status info"><i class="chip-dot"></i>{{ requests.length }} 条</span>
                    </div>
                </div>
                <table class="plan-table plan-live-table">
                    <colgroup>
                        <col class="c-time" />
                        <col class="c-provider" />
                        <col class="c-model" />
                        <col class="c-result" />
                        <col class="c-cost" />
                        <col class="c-tokens" />
                        <col class="c-memo" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>时间</th>
                            <th>家</th>
                            <th>模型</th>
                            <th>结果</th>
                            <th>耗时</th>
                            <th>Token</th>
                            <th>备注</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-if="requests.length === 0">
                            <td colspan="7" class="muted-text">还没有请求</td>
                        </tr>
                        <tr v-for="(request, index) in requests" :key="request.ts + '-' + index">
                            <td class="num">{{ fmtTime(request.ts) }}</td>
                            <td>
                                <span class="account-name">{{ providerLabel(request.provider) }}</span>
                                <span class="account-sub">{{ request.upstreamModel }}</span>
                            </td>                            <td class="plan-mono" :title="request.poolModel">{{ request.poolModel }}</td>
                            <td>
                                <span class="chip status" :class="outcomeClass(request)">
                                    <i class="chip-dot"></i>{{ outcome(request) }}
                                </span>
                            </td>
                            <td class="num">{{ request.durationMs != null ? `${request.durationMs}ms` : '—' }}</td>
                            <td class="num">{{ request.totalTokens != null ? request.totalTokens : '—' }}</td>
                            <td :title="request.error || ''">
                                <span class="plan-clip">{{ request.error || '—' }}</span>
                            </td>
                        </tr>
                    </tbody>
                </table>
            </section>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 5 秒自动刷新</span>
                <span class="footer-note">想调规则或数字，去 Agent2API 网关</span>
            </div>
        </section>
    </div>
</template>