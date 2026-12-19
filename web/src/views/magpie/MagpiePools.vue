<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccessState, fetchCatalog } from '../../api.js';
import { fmtClock } from '../../format.js';

/**
 * Magpie 的「模型池成员」页（只读）：
 * 池组是 Router 为调度器造的候选名单（每渠道一个池：启用模型 × 可路由账号），
 * 数据来自接入层合并目录 /api/router/catalog；不改 Magpie 配置。
 */
const props = defineProps({
    accessId: { type: String, default: 'magpie' }
});

const REFRESH_MS = 60000;
const catalog = ref(null);
const accountNames = ref(new Map());
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
let timer = null;

async function load() {
    loading.value = true;
    try {
        const [catalogPayload, state] = await Promise.all([
            fetchCatalog(),
            fetchAccessState(props.accessId).catch(() => null)
        ]);
        catalog.value = catalogPayload;
        const names = new Map();
        for (const channel of state?.channels ?? []) {
            for (const account of channel.accounts ?? []) {
                names.set(account.id, account.name);
            }
        }
        accountNames.value = names;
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

const pools = computed(() => {
    const list = catalog.value?.pools;
    if (!Array.isArray(list)) {
        return [];
    }
    return list.filter(pool => pool && pool.accessId === props.accessId);
});

const rows = computed(() => {
    const result = [];
    for (const pool of pools.value) {
        for (const member of pool.members ?? []) {
            result.push({
                pool: pool.name || pool.poolKey || pool.id,
                channel: member.channelId || member.provider,
                model: member.model,
                accounts: Array.isArray(member.accounts) ? member.accounts : [],
                accountCount: Number(member.accountCount) || 0,
                maxTier: Number(member.maxTier) || 0,
                catalogState: member.catalogState || ''
            });
        }
    }
    return result;
});

function accountsText(member) {
    if (member.accounts.length === 0) {
        return '—';
    }
    return member.accounts
        .map(id => accountNames.value.get(id) || id.slice(-8))
        .join('、');
}

function stateMeta(value) {
    if (value === 'ok') {
        return { text: '在目录', cls: 'ok' };
    }
    if (value === 'disabled') {
        return { text: '已停用', cls: 'warn' };
    }
    if (value === 'missing') {
        return { text: '目录查无', cls: 'warn' };
    }
    return { text: value || '—', cls: 'muted' };
}
</script>

<template>
    <div class="mp-page">
        <section class="mp-card">
            <header class="mp-head">
                <div>
                    <div class="mp-title">模型池成员 · Magpie</div>
                    <div class="mp-sub">
                        Router 为调度器生成的候选名单：每个 Magpie 渠道一个池，成员 = 启用模型 × 可路由账号。
                        数据来自接入层合并目录（/api/router/catalog），只读；不改 Magpie 的模型勾选。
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
                            <th>池</th>
                            <th>渠道</th>
                            <th>模型</th>
                            <th>成员账号</th>
                            <th class="ta-right">账号数</th>
                            <th class="ta-right">最高档</th>
                            <th>目录状态</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in rows" :key="`${row.pool}-${row.model}`">
                            <td>{{ row.pool }}</td>
                            <td class="mono">{{ row.channel }}</td>
                            <td>
                                <div class="mp-name">{{ row.model }}</div>
                            </td>
                            <td>{{ accountsText(row) }}</td>
                            <td class="ta-right num">{{ row.accountCount }}</td>
                            <td class="ta-right num">{{ row.maxTier > 0 ? `第 ${row.maxTier} 档` : '—' }}</td>
                            <td><span class="mp-chip" :class="stateMeta(row.catalogState).cls">{{ stateMeta(row.catalogState).text }}</span></td>
                        </tr>
                        <tr v-if="rows.length === 0">
                            <td colspan="7" class="mp-empty">还没有模型池成员</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <footer class="mp-foot">
                <span>只读快照 · 不写 Magpie 配置</span>
                <span>成员按模型能力自动归档</span>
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
