<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchState } from '../api.js';
import { fmtClock, fmtDateTime } from '../format.js';

/**
 * 变更记录页（只读）：后台同步事件流水——账号状态变化、模型目录同步、首次同步等。
 * 数据来自后端内存 state.recentChanges（保留最近 20 条，重启清零）；
 * 每 30 秒自动刷新；完整事件日志在 server/data/router.log。
 */
const REFRESH_MS = 30000;

const changes = ref([]);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
let timer = null;

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const state = await fetchState();
        changes.value = Array.isArray(state.recentChanges) ? state.recentChanges : [];
        updatedAt.value = Date.now();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    pull();
    timer = setInterval(pull, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});
</script>

<template>
    <div class="account-page fit-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    后台同步事件流水：账号状态变化、模型目录同步、首次同步等 · 内存保留最近 20 条（重启清零）
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">{{ error }}</div>

            <section class="channel-section">
                <div class="channel-section-head">
                    <div class="channel-head-left">
                        <div class="plan-pool-badge">变</div>
                        <div>
                            <div class="channel-name">最近变化</div>
                            <div class="channel-id">新的在前 · 完整事件日志在 server/data/router.log</div>
                        </div>
                    </div>
                    <div class="channel-counts">
                        <span class="chip status info"><i class="chip-dot"></i>{{ changes.length }} 条</span>
                    </div>
                </div>
                <div v-if="changes.length === 0" class="empty acct-empty fit-empty">还没有变化记录，等同步跑起来再看</div>
                <div v-else class="change-list fit-scroll">
                    <div v-for="(item, index) in changes" :key="index" class="change-item">
                        <span class="change-time" :title="fmtDateTime(item.ts)">{{ fmtClock(item.ts) }}</span>
                        <span>{{ item.text }}</span>
                    </div>
                </div>
            </section>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 30 秒自动刷新</span>
                <span class="footer-note">完整事件日志：server/data/router.log</span>
            </div>
        </section>
    </div>
</template>
