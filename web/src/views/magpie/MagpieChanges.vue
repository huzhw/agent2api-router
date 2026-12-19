<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccess, fetchAccessState } from '../../api.js';
import { fmtClock, fmtDateTime } from '../../format.js';

/**
 * Magpie 的「变更记录」页（只读）：显示最近一次接入快照与同步状态。
 * Magpie 是只读接入，Router 不写 Magpie 配置；真正的字段变更归 Magpie 自己的日志。
 */
const props = defineProps({
    accessId: { type: String, default: 'magpie' }
});

const REFRESH_MS = 30000;
const accessRow = ref(null);
const state = ref(null);
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
let timer = null;

async function load() {
    loading.value = true;
    try {
        const [accessPayload, accessState] = await Promise.all([
            fetchAccess(),
            fetchAccessState(props.accessId)
        ]);
        accessRow.value = (accessPayload?.list ?? []).find(item => item.id === props.accessId) ?? null;
        state.value = accessState;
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

const rows = computed(() => [
    { label: '接入状态', value: accessRow.value?.enabled ? '已启用' : '已停用' },
    { label: '健康', value: accessRow.value?.health?.ok ? '正常' : (accessRow.value?.health?.detail || '未就绪') },
    { label: '最近同步', value: fmtDateTime(accessRow.value?.syncedAt) },
    { label: '接入规模', value: `${accessRow.value?.scale?.accounts ?? 0} 个账号 · ${accessRow.value?.scale?.models ?? 0} 个模型 · ${accessRow.value?.scale?.pools ?? 0} 个池` },
    { label: '账号组成', value: `${state.value?.summary?.accounts ?? 0} 个账号 · ${state.value?.summary?.limited ?? 0} 个达上限 / 受限` },
    { label: '模型目录', value: `${state.value?.models?.total ?? 0} 个（启用 ${state.value?.models?.enabled ?? 0} / 停用 ${state.value?.models?.disabled ?? 0}）` },
    { label: '同步问题', value: (accessRow.value?.issues ?? []).join('；') || '无' },
    { label: '写操作', value: '无（Router 不写 Magpie 配置）' }
]);
</script>

<template>
    <div class="mp-page">
        <section class="mp-card">
            <header class="mp-head">
                <div>
                    <div class="mp-title">变更记录 · Magpie</div>
                    <div class="mp-sub">
                        Magpie 接入是只读路由层：Router 不写 Magpie 配置。这里展示最近一次接入快照 / 健康 / 规模；
                        真正的字段变更（账号、模型勾选、上限、代理）请到 Magpie 自己的日志与页面查看。
                    </div>
                </div>
                <div class="mp-actions">
                    <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="load">刷新</button>
                </div>
            </header>

            <div v-if="error" class="mp-alert danger">{{ error }}</div>

            <dl class="mp-list">
                <div v-for="row in rows" :key="row.label" class="mp-row">
                    <dt>{{ row.label }}</dt>
                    <dd>{{ row.value }}</dd>
                </div>
            </dl>

            <footer class="mp-foot">
                <span>只读快照 · 读不到写 —</span>
                <span>Magpie 接入 = 零写</span>
            </footer>
        </section>
    </div>
</template>

<style scoped>
.mp-page { padding: 12px 14px; }
.mp-card { background: var(--panel, #fff); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
.mp-head { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 12px 16px; border-bottom: 1px solid var(--line); }
.mp-title { font-size: 13px; font-weight: 600; }
.mp-sub { margin-top: 4px; max-width: 92ch; font-size: 11.5px; color: var(--muted); line-height: 1.6; }
.mp-actions { display: flex; align-items: center; gap: 8px; }
.mp-alert { margin: 10px 16px 0; padding: 8px 10px; border-radius: 8px; font-size: 12px; }
.mp-alert.danger { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; }
.mp-list { margin: 0; padding: 10px 16px 12px; }
.mp-row { display: flex; gap: 12px; padding: 6px 0; border-bottom: 1px dashed var(--line); font-size: 12px; }
.mp-row:last-child { border-bottom: 0; }
.mp-row dt { flex: 0 0 90px; color: var(--muted); }
.mp-row dd { margin: 0; min-width: 0; color: var(--text); word-break: break-word; }
.mp-foot { display: flex; justify-content: space-between; gap: 10px; padding: 8px 16px; border-top: 1px solid var(--line); font-size: 11px; color: var(--muted); background: #fbfcff; }
</style>