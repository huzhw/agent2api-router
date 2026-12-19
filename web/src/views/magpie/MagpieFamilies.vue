<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccessState, fetchCatalog } from '../../api.js';
import { fmtClock } from '../../format.js';

/**
 * Magpie 的「渠道族」页（只读）：Magpie provider 渠道各自独立成族。
 * Router 的渠道族规则按名称亲和（<base>-plugin / <base>-cn）归并；Magpie 接入的
 * provider id 不叠这些后缀，所以每个 provider 就是一个独立的族。
 */
const props = defineProps({
    accessId: { type: String, default: 'magpie' }
});

const REFRESH_MS = 60000;
const state = ref(null);
const catalog = ref(null);
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
let timer = null;

async function load() {
    loading.value = true;
    try {
        const [accessState, catalogPayload] = await Promise.all([
            fetchAccessState(props.accessId),
            fetchCatalog()
        ]);
        state.value = accessState;
        catalog.value = catalogPayload;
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
    timer = setInterval(load, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

const rows = computed(() => {
    const providers = new Map();
    for (const channel of state.value?.channels ?? []) {
        providers.set(channel.channelId, {
            id: channel.channelId,
            label: channel.label,
            familyKey: channel.channelId,
            accounts: channel.accounts?.length ?? 0,
            models: channel.modelCounts?.total ?? 0
        });
    }
    for (const provider of catalog.value?.providers ?? []) {
        if (provider.accessId !== props.accessId) {
            continue;
        }
        const row = providers.get(provider.channelId);
        if (row) {
            row.models = provider.counts?.total ?? row.models;
        }
    }
    return [...providers.values()];
});
</script>

<template>
    <div class="mp-page">
        <section class="mp-card">
            <header class="mp-head">
                <div>
                    <div class="mp-title">渠道族 · Magpie</div>
                    <div class="mp-sub">
                        Magpie 的 provider id（如 <span class="mono">raccoon</span>）不叠 <span class="mono">-plugin</span> /
                        <span class="mono">-cn</span> 后缀，按 Router 的名称亲和规则各自独立成族；同族共享单活跃号 / 冷却 / 换号锁。
                    </div>
                </div>
                <div class="mp-actions">
                    <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="load">刷新</button>
                </div>
            </header>

            <div v-if="error" class="mp-alert danger">{{ error }}</div>

            <div class="mp-scroll">
                <table class="mp-table">
                    <thead>
                        <tr>
                            <th>族键</th>
                            <th>渠道</th>
                            <th>渠道成员</th>
                            <th class="ta-right">模型</th>
                            <th class="ta-right">账号</th>
                            <th>判定依据</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in rows" :key="row.id">
                            <td class="mono">{{ row.familyKey }}</td>
                            <td>{{ row.label }}</td>
                            <td class="mono">{{ row.id }}</td>
                            <td class="ta-right num">{{ row.models }}</td>
                            <td class="ta-right num">{{ row.accounts }}</td>
                            <td>Magpie provider 独立成族（无 -plugin / -cn 后缀）</td>
                        </tr>
                        <tr v-if="rows.length === 0">
                            <td colspan="6" class="mp-empty">还没有渠道族</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <footer class="mp-foot">
                <span>只读快照 · 不改 Magpie 配置</span>
                <span>族规则只认名称亲和</span>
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
.mp-empty { text-align: center; color: var(--muted); padding: 16px 8px; }
.mp-foot { display: flex; justify-content: space-between; gap: 10px; padding: 8px 16px; border-top: 1px solid var(--line); font-size: 11px; color: var(--muted); background: #fbfcff; }
.ta-right { text-align: right; }
.num { font-variant-numeric: tabular-nums; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
</style>