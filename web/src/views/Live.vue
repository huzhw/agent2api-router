<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { fetchState, fetchStatus, fmtClock } from '../api.js';

/**
 * 现在状态页（大白话）：谁在干活 · 哪些号在歇着。
 * 5 秒自动刷新；数据来自后台运行时状态，只读。请求明细在「请求流水」页。
 */
const REFRESH_MS = 5000;

const channels = ref([]);
const labels = ref({});
const updatedAt = ref(0);
const loading = ref(false);
let timer = null;

async function pull() {
    loading.value = true;
    try {
        const status = await fetchStatus();
        channels.value = Array.isArray(status.channels) ? status.channels : [];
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

/** 只显示「有动静」的渠道：有活跃号 / 在干 / 换号锁 / 冷却。 */
const busyChannels = computed(() => (
    (channels.value || []).filter(channel => (
        channel.activeAccountId || channel.inFlight > 0 || channel.switching
        || channel.switchLocked || channel.channelCooling || (channel.cooldowns?.length > 0)
    ))
));

/** 顶部读数：在干活的家数、在飞总件数、换号锁、冷却中的号。 */
const stats = computed(() => {
    let inFlight = 0;
    let locked = 0;
    let cooling = 0;
    for (const channel of busyChannels.value) {
        inFlight += Number(channel.inFlight) || 0;
        if (channel.switchLocked) {
            locked += 1;
        }
        cooling += channel.cooldowns?.length ?? 0;
    }
    return { channels: busyChannels.value.length, inFlight, locked, cooling };
});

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
                    每个渠道同时只用一个账号、最多处理 2 个请求；账号出错会暂停一会儿再恢复
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 5 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div class="stat-grid stat-grid-4">
                <div class="stat-card">
                    <div class="stat-label">活跃渠道</div>
                    <div class="stat-value">{{ stats.channels }}</div>
                    <div class="stat-hint">有正在使用的账号或请求</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">进行中的请求</div>
                    <div class="stat-value">{{ stats.inFlight }}</div>
                    <div class="stat-hint">全部渠道合计</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">换账号后锁定</div>
                    <div class="stat-value">{{ stats.locked }}</div>
                    <div class="stat-hint">刚换过账号的渠道</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">暂停中的账号</div>
                    <div class="stat-value">{{ stats.cooling }}</div>
                    <div class="stat-hint">被限流或拒绝后暂停</div>
                </div>
            </div>

            <div v-if="busyChannels.length === 0" class="empty acct-empty">
                还没有请求进来。等 DSH / ZCode 开始用这个入口，这里就会显示谁在干活。
            </div>

            <div v-else class="acct-scroll">
                <section class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">干</div>
                            <div>
                                <div class="channel-name">活跃渠道</div>
                                <div class="channel-id">一个渠道一个账号 · 一个渠道最多同时处理 2 个请求</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ busyChannels.length }} 个渠道</span>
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
                                <th>渠道</th>
                                <th>当前账号</th>
                                <th>进行中</th>
                                <th>换账号后锁定</th>
                                <th>暂停中的账号</th>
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
                                    <span v-if="channel.switchLocked" class="chip status warn" title="刚换过账号，短时间内不会再换">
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

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 5 秒自动刷新</span>
                <span class="footer-note">请求明细去「请求流水」页看</span>
            </div>
        </section>
    </div>
</template>
