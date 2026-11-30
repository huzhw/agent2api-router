<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NConfigProvider, NGlobalStyle } from 'naive-ui';
import Icon from './components/Icon.vue';
import Overview from './views/Overview.vue';
import Channels from './views/Channels.vue';
import Placeholder from './views/Placeholder.vue';
import { fetchState } from './api.js';

/**
 * 应用外壳：侧栏导航 + 顶栏（网关状态胶囊）+ 内容区。
 * 数据每 5 秒轮询一次后端 /api/router/state，网关不可达时显示错误横幅。
 */

const themeOverrides = {
    common: {
        primaryColor: '#4f46e5',
        primaryColorHover: '#4338ca',
        borderRadius: '8px',
        fontFamily: '"Segoe UI", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif'
    }
};

const navItems = [
    { id: 'overview', label: '总览', icon: 'overview' },
    { id: 'channels', label: '渠道与账号', icon: 'channels' },
    { id: 'policy', label: '策略配置', icon: 'policy', pending: true },
    { id: 'flow', label: '请求流水', icon: 'flow', pending: true },
    { id: 'settings', label: '设置', icon: 'settings', pending: true }
];

const VIEW_META = {
    overview: {
        title: '总览',
        subtitle: '网关账号与渠道的只读快照，每 5 秒与网关对齐',
        placeholder: ''
    },
    channels: {
        title: '渠道与账号',
        subtitle: '按渠道分组的账号明细，只读展示',
        placeholder: ''
    },
    policy: {
        title: '策略配置',
        subtitle: '渠道窗口、并发与冷却参数',
        placeholder: '渠道并发、账号并发、窗口时长与冷却策略将在第二层接入，在这里配置。'
    },
    flow: {
        title: '请求流水',
        subtitle: '路由决策与请求明细',
        placeholder: '每次请求的渠道 / 账号 / 状态 / 耗时与 token 会在路由层接入后在这里展示。'
    },
    settings: {
        title: '设置',
        subtitle: '服务配置',
        placeholder: '端口、同步频率、网关地址等配置项将在后续版本开放。'
    }
};

const activeView = ref('overview');
const state = ref(emptyState());
const errorText = ref('');
const loading = ref(false);
let timer = null;

/**
 * 初始空状态：字段与后端返回保持一致，避免模板到处判空。
 */
function emptyState() {
    return {
        gateway: { ok: false, baseUrl: '', lastError: '尚未同步' },
        sync: { lastSyncAt: 0, lastChangedAt: 0, intervalSec: 5 },
        summary: { channels: 0, accounts: 0, enabled: 0, ok: 0, limited: 0, relogin: 0, expired: 0, disabled: 0 },
        channels: [],
        recentChanges: []
    };
}

async function loadState() {
    loading.value = true;
    try {
        state.value = await fetchState();
        if (state.value.gateway.ok) {
            errorText.value = '';
        } else {
            const stale = state.value.sync.lastSyncAt
                ? '（页面显示的是上次成功同步的数据）'
                : '';
            errorText.value = `网关不可达：${state.value.gateway.lastError || '未知错误'}${stale}`;
        }
    } catch (error) {
        errorText.value = `接口请求失败：${error.message}`;
    } finally {
        loading.value = false;
    }
}

function refreshNow() {
    loadState();
}

onMounted(() => {
    loadState();
    timer = setInterval(loadState, 5000);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

const viewMeta = computed(() => VIEW_META[activeView.value] ?? VIEW_META.overview);

const syncClock = computed(() => {
    const ts = state.value.sync.lastSyncAt;
    if (!ts) {
        return '等待同步';
    }
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
});

const statusPillText = computed(() => (
    state.value.gateway.ok ? `网关正常 · ${syncClock.value}` : '网关不可达'
));

const syncDotClass = computed(() => (state.value.gateway.ok ? 'dot ok' : 'dot err'));
</script>

<template>
    <n-config-provider :theme-overrides="themeOverrides">
        <n-global-style />
        <div class="shell">
            <aside class="sidebar">
                <div class="brand">
                    <div class="brand-mark">A2</div>
                    <div class="brand-text">
                        <strong>Agent2API</strong>
                        <small>Router · 第一层</small>
                    </div>
                </div>
                <nav class="nav">
                    <div class="nav-section">工作台</div>
                    <button
                        v-for="item in navItems.slice(0, 2)"
                        :key="item.id"
                        class="nav-item"
                        :class="{ active: activeView === item.id }"
                        @click="activeView = item.id"
                    >
                        <Icon :name="item.icon" />
                        <span class="nav-label">{{ item.label }}</span>
                    </button>
                    <div class="nav-section">后续版本</div>
                    <button
                        v-for="item in navItems.slice(2)"
                        :key="item.id"
                        class="nav-item"
                        :class="{ active: activeView === item.id }"
                        @click="activeView = item.id"
                    >
                        <Icon :name="item.icon" />
                        <span class="nav-label">{{ item.label }}</span>
                        <span v-if="item.pending" class="nav-badge">待接入</span>
                    </button>
                </nav>
                <div class="sidebar-foot">
                    <div>{{ state.gateway.baseUrl || '网关地址未配置' }}</div>
                    <div>v0.1.0 · 第一层 · 只读快照</div>
                </div>
            </aside>
            <main class="main">
                <header class="topbar">
                    <div>
                        <h1>{{ viewMeta.title }}</h1>
                        <p class="sub">{{ viewMeta.subtitle }}</p>
                    </div>
                    <div class="top-actions">
                        <div class="status-pill" :class="{ bad: !state.gateway.ok }">
                            <span :class="syncDotClass"></span>
                            <span>{{ statusPillText }}</span>
                        </div>
                        <button class="btn" :disabled="loading" @click="refreshNow">刷新</button>
                    </div>
                </header>
                <div v-if="errorText" class="banner error">{{ errorText }}</div>
                <Overview v-if="activeView === 'overview'" :state="state" />
                <Channels v-else-if="activeView === 'channels'" :state="state" />
                <Placeholder
                    v-else
                    :title="viewMeta.title"
                    :hint="viewMeta.placeholder"
                />
            </main>
        </div>
    </n-config-provider>
</template>