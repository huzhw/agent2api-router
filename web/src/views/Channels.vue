<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import { emptyState, fetchState, fmtClock, forceRefresh } from '../api.js';

/**
 * 渠道与账号页：按渠道分组展示账号明细。
 * 本页独立刷新：每 15 秒自动拉一次，也可手动点刷新。
 */
const REFRESH_MS = 15000;

const state = ref(emptyState());
const keyword = ref('');
const errorText = ref('');
const loading = ref(false);
const updatedAt = ref(0);
let timer = null;

const STATUS_META = {
    ok: { text: '正常', cls: 'ok' },
    limited: { text: '受限', cls: 'warn' },
    relogin: { text: '要重登', cls: 'warn' },
    expired: { text: '已到期', cls: 'danger' },
    disabled: { text: '停用', cls: 'muted' }
};

async function load(force = false) {
    loading.value = true;
    try {
        if (force) {
            await forceRefresh();
        }
        const data = await fetchState();
        state.value = data;
        updatedAt.value = Date.now();
        if (data.gateway.ok) {
            errorText.value = '';
        } else {
            errorText.value = `网关不可达：${data.gateway.lastError || '未知错误'}`;
        }
    } catch (error) {
        errorText.value = `接口请求失败：${error.message}`;
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    load();
    timer = setInterval(() => load(false), REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

function statusKey(account) {
    if (!account.enabled) {
        return 'disabled';
    }
    if (account.needsRelogin) {
        return 'relogin';
    }
    if (account.expiresAt > 0 && account.expiresAt <= Date.now()) {
        return 'expired';
    }
    if (account.limited) {
        return 'limited';
    }
    return 'ok';
}

function statusMeta(account) {
    const key = statusKey(account);
    if (key === 'limited') {
        if (account.limitedReason === 'balance') {
            return { text: '余额不足', cls: 'warn' };
        }
        if (account.limitedReason === 'cooldown') {
            return { text: '冷却中', cls: 'warn' };
        }
        return { text: '受限', cls: 'warn' };
    }
    return STATUS_META[key];
}

function countOf(accounts) {
    const counts = { total: accounts.length, ok: 0, limited: 0, relogin: 0, expired: 0, disabled: 0 };
    for (const account of accounts) {
        counts[statusKey(account)] += 1;
    }
    return counts;
}

/**
 * 余额展示：读不到显示「—」，无限额显示「不限」，绝不拿 0 冒充。
 */
function balanceParts(account) {
    if (!account.balance) {
        return { value: '—', unit: '' };
    }
    if (account.balance.unlimited) {
        return { value: '不限', unit: '' };
    }
    if (account.balance.remaining === null || account.balance.remaining === undefined) {
        return { value: '—', unit: '' };
    }
    const value = Number(account.balance.remaining);
    if (!Number.isFinite(value)) {
        return { value: '—', unit: '' };
    }
    return {
        value: value >= 100 ? value.toFixed(0) : value.toFixed(2),
        unit: account.balance.unit || ''
    };
}

function fmtTime(ts) {
    if (!ts) {
        return '—';
    }
    return new Date(ts).toLocaleString('zh-CN', {
        hour12: false,
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
    });
}

function avatarStyle(id) {
    let hash = 0;
    for (let index = 0; index < id.length; index += 1) {
        hash = (hash * 31 + id.charCodeAt(index)) % 360;
    }
    return {
        background: `hsl(${hash}, 62%, 93%)`,
        color: `hsl(${hash}, 52%, 36%)`
    };
}

function barSegments(counts) {
    const total = Math.max(counts.total, 1);
    const raw = [
        { key: 'ok', value: counts.ok, color: '#22c55e' },
        { key: 'limited', value: counts.limited, color: '#f59e0b' },
        { key: 'risk', value: counts.relogin + counts.expired, color: '#ef4444' },
        { key: 'disabled', value: counts.disabled, color: '#cbd5e1' }
    ];
    return raw
        .filter(segment => segment.value > 0)
        .map(segment => ({
            ...segment,
            width: `${(segment.value / total) * 100}%`
        }));
}

const filteredChannels = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    const result = [];
    for (const channel of state.value.channels) {
        const accounts = kw
            ? channel.accounts.filter(account => {
                const fields = [account.name, account.id, channel.label, channel.id];
                return fields.some(field => String(field).toLowerCase().includes(kw));
            })
            : channel.accounts;
        if (accounts.length === 0) {
            continue;
        }
        result.push({
            ...channel,
            displayAccounts: accounts.map(account => ({
                ...account,
                balanceView: balanceParts(account)
            })),
            displayCounts: countOf(accounts)
        });
    }
    return result;
});
</script>

<template>
    <div>
        <div class="toolbar">
            <n-input
                v-model:value="keyword"
                size="small"
                clearable
                placeholder="搜索账号 / 渠道…"
                style="max-width: 240px"
            />
            <span class="muted-text">
                共 {{ state.summary.channels }} 个渠道 · {{ state.summary.accounts }} 个账号
            </span>
            <span class="refresh-note">每 15 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
            <button class="btn small" :disabled="loading" title="重读 router 本地快照，不访问网关" @click="load(false)">刷新</button>
            <button class="btn small" :disabled="loading" title="立即回 Agent2API 网关重拉账号 / 模型 / 渠道，再重读页面" @click="load(true)">同步</button>
        </div>
        <div v-if="errorText" class="banner error">{{ errorText }}</div>

        <div v-if="filteredChannels.length === 0" class="empty">没有匹配的账号</div>

        <section
            v-for="channel in filteredChannels"
            :key="channel.id"
            class="channel-section"
        >
            <div class="channel-section-head">
                <div class="channel-head-left">
                    <div class="avatar" :style="avatarStyle(channel.id)">
                        {{ channel.label.slice(0, 1) }}
                    </div>
                    <div>
                        <div class="channel-name">{{ channel.label }}</div>
                        <div class="channel-id">{{ channel.id }}</div>
                    </div>
                </div>
                <div class="channel-counts">
                    <span class="chip status ok"><i class="chip-dot"></i>可用 {{ channel.displayCounts.ok }}</span>
                    <span v-if="channel.displayCounts.limited" class="chip status warn">
                        <i class="chip-dot"></i>受限 {{ channel.displayCounts.limited }}
                    </span>
                    <span v-if="channel.displayCounts.relogin" class="chip status warn">
                        <i class="chip-dot"></i>要重登 {{ channel.displayCounts.relogin }}
                    </span>
                    <span v-if="channel.displayCounts.expired" class="chip status danger">
                        <i class="chip-dot"></i>已到期 {{ channel.displayCounts.expired }}
                    </span>
                    <span v-if="channel.displayCounts.disabled" class="chip status muted">
                        <i class="chip-dot"></i>停用 {{ channel.displayCounts.disabled }}
                    </span>
                    <span v-if="channel.modelCounts && channel.modelCounts.loaded" class="chip info">
                        <i class="chip-dot"></i>模型 {{ channel.modelCounts.enabled }}/{{ channel.modelCounts.total }}
                    </span>
                </div>
            </div>
            <div class="channel-bar">
                <span
                    v-for="segment in barSegments(channel.displayCounts)"
                    :key="segment.key"
                    :style="{ width: segment.width, background: segment.color }"
                ></span>
            </div>
            <table>
                <thead>
                    <tr>
                        <th>账号</th>
                        <th>状态</th>
                        <th>模型</th>
                        <th>优先级</th>
                        <th>余额</th>
                        <th>并发上限</th>
                        <th>到期</th>
                        <th>冷却至</th>
                        <th>今日已签</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="account in channel.displayAccounts" :key="account.id">
                        <td>
                            <span class="account-name">{{ account.name }}</span>
                            <span class="account-sub">{{ account.shortId }}</span>
                        </td>
                        <td>
                            <span class="chip status" :class="statusMeta(account).cls">
                                <i class="chip-dot"></i>{{ statusMeta(account).text }}
                            </span>
                        </td>
                        <td class="num" :title="account.modelsKnown ? (account.models || []).slice(0, 12).join('\n') : '网关不限制该号的模型'">
                            <template v-if="account.modelsKnown">{{ (account.models || []).length }}</template>
                            <template v-else>不限</template>
                        </td>
                        <td class="num">{{ account.priority }}</td>
                        <td class="num" :class="{ 'balance-zero': account.limitedReason === 'balance' }">
                            {{ account.balanceView.value }}<span v-if="account.balanceView.unit" class="balance-unit">{{ account.balanceView.unit }}</span>
                        </td>
                        <td class="num">{{ account.maxConcurrent === 0 ? '不限' : account.maxConcurrent }}</td>
                        <td>{{ account.expiresAt ? fmtTime(account.expiresAt) : '—' }}</td>
                        <td>{{ account.coolingUntil ? fmtTime(account.coolingUntil) : '—' }}</td>
                        <td>{{ account.checkedInToday ? '已签' : '—' }}</td>
                    </tr>
                </tbody>
            </table>
        </section>
    </div>
</template>