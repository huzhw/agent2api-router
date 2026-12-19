<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccessState, refreshAccess } from '../../api.js';
import { fmtClock } from '../../format.js';

/**
 * Magpie 的「模型网关通道」页（只读）：
 * Magpie 不需要 acct-* 单号组：每个账号有自己的 pin，出站用
 * `X-Magpie-Account: <pin>` 锁到选中账号，模型写成 `<provider>/<model>`。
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

const rows = computed(() => {
    const list = [];
    for (const channel of state.value?.channels ?? []) {
        for (const account of channel.accounts ?? []) {
            list.push({
                id: account.id,
                name: account.name,
                channelId: channel.channelId,
                channelLabel: channel.label,
                pin: account.meta?.pin || '',
                enabled: account.enabled,
                routable: account.routable,
                models: Array.isArray(account.meta?.accountModels) ? account.meta.accountModels.length : account.capabilities?.length ?? 0
            });
        }
    }
    return list;
});
</script>

<template>
    <div class="mp-page">
        <section class="mp-card">
            <header class="mp-head">
                <div>
                    <div class="mp-title">模型网关通道 · Magpie</div>
                    <div class="mp-sub">
                        Magpie 不用 acct-* 单号组：每个账号有自己的 <span class="mono">pin</span>，Router 出站把请求头写成
                        <span class="mono">X-Magpie-Account: &lt;pin&gt;</span>、模型写成 <span class="mono">&lt;provider&gt;/&lt;model&gt;</span>，
                        所以一个请求只发给选中的那个账号。
                    </div>
                </div>
                <div class="mp-actions">
                    <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="load(false)">刷新</button>
                    <button class="btn small" :disabled="loading" @click="load(true)">同步</button>
                </div>
            </header>

            <div v-if="error" class="mp-alert danger">{{ error }}</div>

            <div class="mp-scroll">
                <table class="mp-table">
                    <thead>
                        <tr>
                            <th>渠道</th>
                            <th>账号</th>
                            <th>账号 pin（X-Magpie-Account）</th>
                            <th>出站模型前缀</th>
                            <th class="ta-right">可服务模型</th>
                            <th>状态</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in rows" :key="row.id">
                            <td>
                                <div class="mp-name">{{ row.channelLabel }}</div>
                                <div class="mp-id mono">{{ row.channelId }}</div>
                            </td>
                            <td>
                                <div class="mp-name">{{ row.name }}</div>
                                <div class="mp-id mono">{{ row.id.slice(-8) }}</div>
                            </td>
                            <td class="mono">{{ row.pin || '—' }}</td>
                            <td class="mono">{{ row.channelId }}/&lt;model&gt;</td>
                            <td class="ta-right num">{{ row.models }}</td>
                            <td>
                                <span class="mp-chip" :class="row.routable ? 'ok' : (row.enabled ? 'warn' : 'muted')">
                                    {{ row.routable ? '可路由' : (row.enabled ? '受限' : '停用') }}
                                </span>
                            </td>
                        </tr>
                        <tr v-if="rows.length === 0">
                            <td colspan="6" class="mp-empty">还没有账号通道</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <footer class="mp-foot">
                <span>只读快照 · 单号定向由 X-Magpie-Account pin 完成</span>
                <span>不需要在 Magpie 侧建单号组</span>
            </footer>
        </section>
    </div>
</template>

<style scoped>
.mp-page { padding: 12px 14px; }
.mp-card { background: var(--panel, #fff); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
.mp-head { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 12px 16px; border-bottom: 1px solid var(--line); }
.mp-title { font-size: 13px; font-weight: 600; }
.mp-sub { margin-top: 4px; max-width: 96ch; font-size: 11.5px; color: var(--muted); line-height: 1.6; }
.mp-actions { display: flex; align-items: center; gap: 8px; }
.mp-alert { margin: 10px 16px 0; padding: 8px 10px; border-radius: 8px; font-size: 12px; }
.mp-alert.danger { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; }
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
.mp-empty { text-align: center; color: var(--muted); padding: 16px 8px; }
.mp-foot { display: flex; justify-content: space-between; gap: 10px; padding: 8px 16px; border-top: 1px solid var(--line); font-size: 11px; color: var(--muted); background: #fbfcff; }
.ta-right { text-align: right; }
.num { font-variant-numeric: tabular-nums; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
</style>
