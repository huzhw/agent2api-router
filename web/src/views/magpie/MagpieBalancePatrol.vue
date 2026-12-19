<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccessState, refreshAccess } from '../../api.js';
import { fmtClock, fmtDateTime } from '../../format.js';
import { fmtNumber, usageUnitLabel, usageWindowView } from '../../usageReadings.js';

/**
 * Magpie 的「余额巡检」页（只读）：
 * 逐号展示 /v1/magpie/quotas 的窗口读数（读于 readAt）与上限判定；
 * 额度刷新由 Magpie 自己按节拍执行，Router 只读快照、不驱动 Magpie 查询、不改配置。
 */
const props = defineProps({
    accessId: { type: String, default: 'magpie' }
});

const REFRESH_MS = 20000;
const state = ref(null);
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
let timer = null;

async function load(force = false) {
    loading.value = true;
    try {
        if (force) {
            await refreshAccess(props.accessId);
        }
        state.value = await fetchAccessState(props.accessId);
        updatedAt.value = Date.now();
        error.value = '';
    } catch (e) {
        error.value = e?.message || String(e);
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

const summary = computed(() => state.value?.summary ?? { accounts: 0, limited: 0, routable: 0 });
const accounts = computed(() => {
    const rows = [];
    for (const channel of state.value?.channels ?? []) {
        for (const account of channel.accounts ?? []) {
            rows.push({ ...account, channelLabel: channel.label, channelId: channel.channelId });
        }
    }
    return rows;
});

function balanceText(account) {
    const balance = account?.balance;
    if (!balance) {
        return '—';
    }
    if (balance.unlimited === true) {
        return '不限';
    }
    if (balance.remaining === null || balance.remaining === undefined) {
        return '—';
    }
    const unit = usageUnitLabel(balance.unit || '');
    return `${fmtNumber(balance.remaining)}${unit ? ` ${unit}` : ''}`;
}

function windowsOf(account) {
    const windows = Array.isArray(account?.usage?.windows) ? account.usage.windows : [];
    return windows.map((window, index) => {
        const limit = Number(window.limit);
        const remaining = Number(window.remaining);
        const usedPercent = Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)
            ? Math.round(((limit - remaining) / limit) * 10000) / 100
            : null;
        return {
            key: `${window.window || window.label || '额度'}-${index}`,
            name: window.window || window.label || '额度',
            view: usageWindowView(window),
            usedPercent,
            expiresAt: Number(window.expiresAt) || 0,
            aside: window.aside === true
        };
    });
}

function readAtText(account) {
    const at = Number(account?.usage?.at) || 0;
    return at > 0 ? fmtClock(at) : '—';
}

function readAtFull(account) {
    const at = Number(account?.usage?.at) || 0;
    return at > 0 ? fmtDateTime(at) : '—';
}

function statusText(account) {
    if (account.limited) {
        return '达上限 · 已跳过';
    }
    if (account.routable) {
        return '读数正常';
    }
    return '不可路由';
}

function statusClass(account) {
    if (account.limited) {
        return 'warn';
    }
    if (account.routable) {
        return 'ok';
    }
    return 'muted';
}
</script>

<template>
    <div class="mp-page">
        <section class="mp-card">
            <header class="mp-head">
                <div>
                    <div class="mp-title">余额巡检 · Magpie</div>
                    <div class="mp-sub">
                        逐号展示 Magpie 额度快照（/v1/magpie/quotas 的 Credits / Daily pool 窗口与读取时刻）。
                        额度查询节拍由 Magpie 自己排；Router 只读快照，不驱动 Magpie 轮询、不改上限配置。
                    </div>
                </div>
                <div class="mp-actions">
                    <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="load(false)">刷新</button>
                    <button class="btn small" :disabled="loading" @click="load(true)">同步</button>
                </div>
            </header>

            <div v-if="error" class="mp-alert danger">{{ error }}</div>

            <div class="mp-kpis">
                <div class="mp-kpi"><b>{{ summary.accounts }}</b><span>账号</span></div>
                <div class="mp-kpi ok"><b>{{ summary.routable }}</b><span>可路由</span></div>
                <div class="mp-kpi warn"><b>{{ summary.limited }}</b><span>达上限 / 受限</span></div>
            </div>

            <div class="mp-scroll">
                <table class="mp-table">
                    <thead>
                        <tr>
                            <th>账号</th>
                            <th>渠道</th>
                            <th>状态</th>
                            <th class="ta-right">余额</th>
                            <th>额度窗口</th>
                            <th>读取时刻</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="account in accounts" :key="account.id">
                            <td>
                                <div class="mp-name">{{ account.name }}</div>
                                <div class="mp-id mono">{{ account.id.slice(-8) }}</div>
                            </td>
                            <td>{{ account.channelLabel }}</td>
                            <td>
                                <span class="mp-chip" :class="statusClass(account)">{{ statusText(account) }}</span>
                                <div v-if="account.meta?.capsDetail" class="mp-detail">{{ account.meta.capsDetail }}</div>
                            </td>
                            <td class="ta-right num">{{ balanceText(account) }}</td>
                            <td>
                                <div v-for="line in windowsOf(account)" :key="line.key" class="mp-window">
                                    <span class="mp-window-name">{{ line.name }}</span>
                                    <span class="mp-window-view">{{ line.view }}</span>
                                    <span v-if="line.usedPercent !== null" class="mp-pct">已用 {{ line.usedPercent }}%</span>
                                    <span v-if="line.expiresAt" class="mp-exp">到期 {{ fmtDateTime(line.expiresAt) }}</span>
                                    <span v-if="line.aside" class="mp-tag">明细</span>
                                </div>
                                <span v-if="windowsOf(account).length === 0" class="muted-text">—</span>
                            </td>
                            <td class="mono" :title="readAtFull(account)">{{ readAtText(account) }}</td>
                        </tr>
                        <tr v-if="accounts.length === 0">
                            <td colspan="6" class="mp-empty">还没有账号额度读数</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <footer class="mp-foot">
                <span>只读快照 · 不改 Magpie 配置</span>
                <span>额度查询节拍归 Magpie</span>
            </footer>
        </section>
    </div>
</template>

<style scoped>
.mp-page { padding: 12px 14px; }
.mp-card { background: var(--panel, #fff); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
.mp-head { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 12px 16px; border-bottom: 1px solid var(--line); }
.mp-title { font-size: 13px; font-weight: 600; }
.mp-sub { margin-top: 4px; max-width: 86ch; font-size: 11.5px; color: var(--muted); line-height: 1.6; }
.mp-actions { display: flex; align-items: center; gap: 8px; }
.mp-alert { margin: 10px 16px 0; padding: 8px 10px; border-radius: 8px; font-size: 12px; }
.mp-alert.danger { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; }
.mp-kpis { display: flex; gap: 8px; flex-wrap: wrap; padding: 10px 16px; border-bottom: 1px solid var(--line); background: #fbfcff; }
.mp-kpi { display: flex; align-items: baseline; gap: 6px; padding: 3px 10px; border: 1px solid var(--line); border-radius: 8px; background: #fff; }
.mp-kpi b { font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }
.mp-kpi span { font-size: 11px; color: var(--muted); }
.mp-kpi.ok b { color: #15803d; }
.mp-kpi.warn b { color: #b45309; }
.mp-scroll { overflow-x: auto; padding: 4px 12px 2px; }
.mp-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.mp-table th { text-align: left; padding: 6px 8px; color: var(--muted); font-weight: 500; border-bottom: 1px solid var(--line); white-space: nowrap; }
.mp-table td { padding: 7px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
.mp-name { font-weight: 600; }
.mp-id { font-size: 10.5px; color: var(--muted); }
.mp-chip { display: inline-block; padding: 0 7px; border-radius: 99px; font-size: 11px; line-height: 18px; border: 1px solid var(--line); }
.mp-chip.ok { color: #15803d; background: #f0fdf4; border-color: #bbf7d0; }
.mp-chip.warn { color: #b45309; background: #fffbeb; border-color: #fde68a; }
.mp-chip.muted { color: var(--muted); background: #f8fafc; }
.mp-detail { margin-top: 4px; font-size: 10.5px; color: var(--muted); }
.mp-window { display: flex; gap: 6px; align-items: baseline; flex-wrap: wrap; font-size: 11.5px; }
.mp-window + .mp-window { margin-top: 3px; }
.mp-window-name { color: var(--muted); }
.mp-window-view { color: var(--text); }
.mp-pct { color: #b45309; }
.mp-exp { color: var(--muted); }
.mp-tag { padding: 0 5px; border-radius: 4px; font-size: 10px; background: #eef2ff; color: #4338ca; }
.mp-empty { text-align: center; color: var(--muted); padding: 16px 8px; }
.mp-foot { display: flex; justify-content: space-between; gap: 10px; padding: 8px 16px; border-top: 1px solid var(--line); font-size: 11px; color: var(--muted); background: #fbfcff; }
.ta-right { text-align: right; }
.num { font-variant-numeric: tabular-nums; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
</style>
