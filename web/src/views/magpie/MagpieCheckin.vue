<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccessOverview, refreshAccess } from '../../api.js';
import { fmtClock, fmtDateTime } from '../../format.js';

/**
 * Magpie 的「每日签到 / 每日签到日志」页（只读）。
 * 签到由 Magpie 插件自己完成（plugin-checkin.json 的 outcome / msg），
 * Router 只把结果摆出来，不排程、不补签、不改 Magpie 配置。
 */
const props = defineProps({
    accessId: { type: String, default: 'magpie' },
    logs: { type: Boolean, default: false }
});

const REFRESH_MS = 30000;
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

const rows = computed(() => Array.isArray(payload.value?.checkin) ? payload.value.checkin : []);
const accounts = computed(() => Array.isArray(payload.value?.accounts) ? payload.value.accounts : []);
const today = computed(() => {
    try {
        return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
    } catch {
        return new Date().toISOString().slice(0, 10);
    }
});

function outcomeMeta(outcome) {
    if (outcome === 'done') {
        return { text: '已签', cls: 'ok' };
    }
    if (outcome === 'ineligible') {
        return { text: '不参与', cls: 'muted' };
    }
    if (outcome === 'failed') {
        return { text: '失败', cls: 'warn' };
    }
    return { text: outcome || '未知', cls: 'muted' };
}

function atText(value) {
    if (!value) {
        return '—';
    }
    const at = Date.parse(value);
    return Number.isFinite(at) ? fmtDateTime(at) : value;
}

const doneCount = computed(() => rows.value.filter(item => item.outcome === 'done').length);
</script>

<template>
    <div class="mp-page">
        <section class="mp-card">
            <header class="mp-head">
                <div>
                    <div class="mp-title">{{ logs ? '每日签到日志 · Magpie' : '每日签到 · Magpie' }}</div>
                    <div class="mp-sub">
                        签到由 Magpie 插件自己执行（结果落在 plugin-checkin.json）；Router 只读展示，不排程、不补签、不改 Magpie 配置。
                    </div>
                </div>
                <div class="mp-actions">
                    <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="load(false)">刷新</button>
                    <button class="btn small" :disabled="loading" @click="load(true)">同步</button>
                </div>
            </header>

            <div v-if="error" class="mp-alert danger">{{ error }}</div>

            <div v-if="!logs" class="mp-kpis">
                <div class="mp-kpi"><b>{{ rows.length }}</b><span>渠道记录</span></div>
                <div class="mp-kpi ok"><b>{{ doneCount }}</b><span>已签</span></div>
                <div class="mp-kpi"><b>{{ accounts.length }}</b><span>账号</span></div>
            </div>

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
                        <tr v-for="item in rows" :key="`${item.provider}-${item.day}`">
                            <td>
                                <div class="mp-name">{{ item.providerName }}</div>
                                <div class="mp-id mono">{{ item.provider }}</div>
                            </td>
                            <td>
                                {{ item.day || '—' }}
                                <span v-if="item.day === today" class="mp-tag ok">今天</span>
                            </td>
                            <td><span class="mp-chip" :class="outcomeMeta(item.outcome).cls">{{ outcomeMeta(item.outcome).text }}</span></td>
                            <td>{{ item.msg || '—' }}</td>
                            <td class="mono">{{ atText(item.at) }}</td>
                        </tr>
                        <tr v-if="rows.length === 0">
                            <td colspan="5" class="mp-empty">没有读到签到记录（plugin-checkin.json 为空或不存在）</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <footer class="mp-foot">
                <span>只读展示 · 改签到请在 Magpie 维护</span>
                <span>Magpie 插件自动每日签到</span>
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
.mp-tag { margin-left: 6px; padding: 0 5px; border-radius: 4px; font-size: 10px; background: #eef2ff; color: #4338ca; }
.mp-tag.ok { background: #f0fdf4; color: #15803d; }
.mp-empty { text-align: center; color: var(--muted); padding: 16px 8px; }
.mp-foot { display: flex; justify-content: space-between; gap: 10px; padding: 8px 16px; border-top: 1px solid var(--line); font-size: 11px; color: var(--muted); background: #fbfcff; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
</style>
