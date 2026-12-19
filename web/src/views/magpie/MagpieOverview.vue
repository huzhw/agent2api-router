<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccessOverview, refreshAccess } from '../../api.js';
import { fmtClock, fmtDateTime } from '../../format.js';
import { fmtNumber, usageUnitLabel, usageWindowView } from '../../usageReadings.js';

/**
 * Magpie 的「账与签到」页（只读）：
 * - 账号健康与额度窗口：来自接入层快照（/v1/magpie/quotas 的 Credits / Daily pool）；
 * - 今日签到：Magpie 插件自己签到（plugin-checkin.json），Router 只读展示、不排程不补签。
 */
const props = defineProps({
    accessId: { type: String, default: 'magpie' }
});

const REFRESH_MS = 20000;
const payload = ref(null);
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
        payload.value = await fetchAccessOverview(props.accessId);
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

const summary = computed(() => payload.value?.summary ?? {
    accounts: 0,
    routable: 0,
    limited: 0,
    channels: 0
});
const accounts = computed(() => Array.isArray(payload.value?.accounts) ? payload.value.accounts : []);
const checkinRows = computed(() => Array.isArray(payload.value?.checkin) ? payload.value.checkin : []);

/** 当前北京日期（YYYY-MM-DD）：判断签到记录是不是今天 */
function todayKey() {
    try {
        return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
    } catch {
        return new Date().toISOString().slice(0, 10);
    }
}

/** 余额文案：读不到写 —，不拿 0 冒充 */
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

/** 该号额度窗口逐行文案 */
function windowLines(account) {
    const windows = Array.isArray(account?.usage?.windows) ? account.usage.windows : [];
    return windows.map((window, index) => ({
        key: `${window.window || window.label || '额度'}-${index}`,
        name: window.window || window.label || '额度',
        view: usageWindowView(window),
        aside: window.aside === true
    }));
}

/** 积分最快到期：直接取账号 usage 的窗口 expiresAt 最小非 aside 项 */
function expiryText(account) {
    const windows = Array.isArray(account?.usage?.windows) ? account.usage.windows : [];
    const list = windows
        .filter(window => window.aside !== true && Number(window.expiresAt) > 0)
        .map(window => Number(window.expiresAt));
    if (list.length === 0) {
        return '—';
    }
    return fmtDateTime(Math.min(...list));
}

function statusText(account) {
    if (account.limited) {
        return '受限';
    }
    if (!account.enabled) {
        return '停用';
    }
    if (account.routable) {
        return '正常';
    }
    return '不可路由';
}

function checkinMeta(item) {
    if (item.outcome === 'done') {
        return { text: '已签', cls: 'ok' };
    }
    if (item.outcome === 'ineligible') {
        return { text: '不参与', cls: 'muted' };
    }
    if (item.outcome === 'failed') {
        return { text: '失败', cls: 'warn' };
    }
    return { text: item.outcome || '未知', cls: 'muted' };
}

function checkinAtText(item) {
    if (!item.at) {
        return '—';
    }
    const at = Date.parse(item.at);
    return Number.isFinite(at) ? fmtDateTime(at) : item.at;
}

const totalRemaining = computed(() => {
    let sum = 0;
    let known = 0;
    for (const account of accounts.value) {
        const remaining = account?.balance?.remaining;
        if (remaining === null || remaining === undefined) {
            continue;
        }
        const value = Number(remaining);
        if (!Number.isFinite(value)) {
            continue;
        }
        sum += value;
        known += 1;
    }
    return known > 0 ? sum : null;
});
</script>

<template>
    <div class="mp-page">
        <section class="mp-card">
            <header class="mp-head">
                <div>
                    <div class="mp-title">账与签到 · Magpie</div>
                    <div class="mp-sub">
                        账号健康 / 额度窗口 / 今日签到（数据来自 Magpie 接口与 plugin-checkin.json，只读展示）。
                        签到与额度刷新由 Magpie 插件自己执行，Router 不排程不补签。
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
                <div class="mp-kpi warn"><b>{{ summary.limited }}</b><span>受限 / 达上限</span></div>
                <div class="mp-kpi">
                    <b>{{ totalRemaining === null ? '—' : fmtNumber(totalRemaining) }}</b>
                    <span>Credits 剩余合计</span>
                </div>
            </div>

            <div class="mp-section-title">账号健康与额度</div>
            <div class="mp-scroll">
                <table class="mp-table">
                    <thead>
                        <tr>
                            <th>账号</th>
                            <th>渠道</th>
                            <th>套餐 / 状态</th>
                            <th class="ta-right">余额</th>
                            <th>额度窗口</th>
                            <th>积分到期</th>
                            <th>代理</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="account in accounts" :key="account.id">
                            <td>
                                <div class="mp-name">{{ account.name }}</div>
                                <div class="mp-id mono">{{ account.id.slice(-8) }}</div>
                            </td>
                            <td>{{ account.providerLabel }}</td>
                            <td>
                                <span class="mp-chip" :class="account.limited ? 'warn' : (account.routable ? 'ok' : 'muted')">
                                    {{ statusText(account) }}
                                </span>
                                <span v-if="account.plan" class="mp-note">{{ account.plan }}</span>
                            </td>
                            <td class="ta-right num">{{ balanceText(account) }}</td>
                            <td>
                                <div v-for="line in windowLines(account)" :key="line.key" class="mp-window">
                                    <span class="mp-window-name">{{ line.name }}</span>
                                    <span class="mp-window-view">{{ line.view }}</span>
                                    <span v-if="line.aside" class="mp-tag">明细</span>
                                </div>
                                <span v-if="windowLines(account).length === 0" class="muted-text">—</span>
                            </td>
                            <td>{{ expiryText(account) }}</td>
                            <td>{{ account.proxy?.label || '—' }}</td>
                        </tr>
                        <tr v-if="accounts.length === 0">
                            <td colspan="7" class="mp-empty">还没有账号读数</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <div class="mp-section-title">今日签到（Magpie 插件自动签）</div>
            <div class="mp-scroll">
                <table class="mp-table">
                    <thead>
                        <tr>
                            <th>渠道</th>
                            <th>日期</th>
                            <th>结果</th>
                            <th>说明</th>
                            <th>时刻</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="item in checkinRows" :key="`${item.provider}-${item.day}`">
                            <td>{{ item.providerName }}</td>
                            <td>
                                {{ item.day }}
                                <span v-if="item.day === todayKey()" class="mp-tag ok">今天</span>
                            </td>
                            <td><span class="mp-chip" :class="checkinMeta(item).cls">{{ checkinMeta(item).text }}</span></td>
                            <td>{{ item.msg || '—' }}</td>
                            <td class="mono">{{ checkinAtText(item) }}</td>
                        </tr>
                        <tr v-if="checkinRows.length === 0">
                            <td colspan="5" class="mp-empty">没有读到 Magpie 的签到记录（plugin-checkin.json）</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <footer class="mp-foot">
                <span>只读展示 · 不改 Magpie 配置</span>
                <span>签到与额度刷新归 Magpie 插件</span>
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
.mp-section-title { padding: 10px 16px 6px; font-size: 12px; font-weight: 600; color: var(--text); }
.mp-scroll { overflow-x: auto; padding: 0 12px; }
.mp-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.mp-table th { text-align: left; padding: 6px 8px; color: var(--muted); font-weight: 500; border-bottom: 1px solid var(--line); white-space: nowrap; }
.mp-table td { padding: 7px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
.mp-name { font-weight: 600; }
.mp-id { font-size: 10.5px; color: var(--muted); }
.mp-note { margin-left: 6px; font-size: 11px; color: var(--muted); }
.mp-chip { display: inline-block; padding: 0 7px; border-radius: 99px; font-size: 11px; line-height: 18px; border: 1px solid var(--line); }
.mp-chip.ok { color: #15803d; background: #f0fdf4; border-color: #bbf7d0; }
.mp-chip.warn { color: #b45309; background: #fffbeb; border-color: #fde68a; }
.mp-chip.muted { color: var(--muted); background: #f8fafc; }
.mp-tag { margin-left: 6px; padding: 0 5px; border-radius: 4px; font-size: 10px; background: #eef2ff; color: #4338ca; }
.mp-tag.ok { background: #f0fdf4; color: #15803d; }
.mp-window { display: flex; gap: 6px; align-items: baseline; font-size: 11.5px; }
.mp-window + .mp-window { margin-top: 2px; }
.mp-window-name { color: var(--muted); }
.mp-window-view { color: var(--text); }
.mp-empty { text-align: center; color: var(--muted); padding: 16px 8px; }
.mp-foot { display: flex; justify-content: space-between; gap: 10px; padding: 8px 16px; border-top: 1px solid var(--line); font-size: 11px; color: var(--muted); background: #fbfcff; }
.ta-right { text-align: right; }
.num { font-variant-numeric: tabular-nums; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
</style>
