<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NConfigProvider, NGlobalStyle } from 'naive-ui';
import Icon from './components/Icon.vue';
import Accounts from './views/Accounts.vue';
import Models from './views/Models.vue';
import Groups from './views/Groups.vue';
import Live from './views/Live.vue';
import Rules from './views/Rules.vue';
import Placeholder from './views/Placeholder.vue';
import { fetchState, fmtClock } from './api.js';

/**
 * 应用外壳：侧栏导航 + 顶栏（网关状态胶囊）+ 内容区。
 * 各页面自己管理数据刷新（间隔写在页面上）；外壳只每 30 秒轻量刷新网关状态胶囊。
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
    { id: 'live', label: '现在状态', icon: 'overview' },
    { id: 'rules', label: '调度规则', icon: 'flow' },
    { id: 'accounts', label: '账号', icon: 'channels' },
    { id: 'models', label: '模型目录', icon: 'models' },
    { id: 'groups', label: '对账明细', icon: 'groups' },
    { id: 'policy', label: '策略配置', icon: 'policy', pending: true },
    { id: 'settings', label: '设置', icon: 'settings', pending: true }
];

const VIEW_META = {
    live: { title: '现在状态', subtitle: '谁在干活 · 哪些号在歇着 · 最近请求', placeholder: '' },
    rules: { title: '调度规则', subtitle: '先选家 → 选号 → 定档 → 挑模型', placeholder: '' },
    accounts: { title: '账号', subtitle: '按提供商分组的账号明细（只读快照）', placeholder: '' },
    models: { title: '模型目录', subtitle: '按渠道分组的模型清单，含启用 / 停用状态', placeholder: '' },
    groups: { title: '对账明细', subtitle: '单号组对账与池组名单（开发用，平时不用看）', placeholder: '' },
    policy: {
        title: '策略配置',
        subtitle: '并发、冷却与档位参数',
        placeholder: '并发、冷却与档位参数将在后续版本开放，在这里配置。'
    },
    settings: {
        title: '设置',
        subtitle: '服务配置',
        placeholder: '端口、同步频率、网关地址等配置项将在后续版本开放。'
    }
};

const activeView = ref('live');
const gateway = ref({ ok: false, baseUrl: '', lastError: '尚未同步' });
const statusAt = ref(0);
let timer = null;

async function loadGateway() {
    try {
        const state = await fetchState();
        gateway.value = state.gateway;
        statusAt.value = Date.now();
    } catch (error) {
        gateway.value = { ok: false, baseUrl: gateway.value.baseUrl, lastError: error.message };
    }
}

onMounted(() => {
    loadGateway();
    timer = setInterval(loadGateway, 30000);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

const viewMeta = computed(() => VIEW_META[activeView.value] ?? VIEW_META.models);

const statusPillText = computed(() => {
    if (!gateway.value.ok) {
        return '网关不可达';
    }
    return `网关正常 · ${fmtClock(statusAt.value)}`;
});

const syncDotClass = computed(() => (gateway.value.ok ? 'dot ok' : 'dot err'));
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
                        <small>Router · 第二层骨架</small>
                    </div>
                </div>
                <nav class="nav">
                    <div class="nav-section">日常</div>
                    <button
                        v-for="item in navItems.slice(0, 4)"
                        :key="item.id"
                        class="nav-item"
                        :class="{ active: activeView === item.id }"
                        @click="activeView = item.id"
                    >
                        <Icon :name="item.icon" />
                        <span class="nav-label">{{ item.label }}</span>
                    </button>
                    <div class="nav-section">开发</div>
                    <button
                        v-for="item in navItems.slice(4)"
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
                    <div>{{ gateway.baseUrl || '网关地址未配置' }}</div>
                    <div>v0.1.0 · 只读对账</div>
                </div>
            </aside>
            <main class="main">
                <header class="topbar">
                    <div>
                        <h1>{{ viewMeta.title }}</h1>
                        <p class="sub">{{ viewMeta.subtitle }}</p>
                    </div>
                    <div class="top-actions">
                        <div class="status-pill" :class="{ bad: !gateway.ok }">
                            <span :class="syncDotClass"></span>
                            <span>{{ statusPillText }}</span>
                        </div>
                    </div>
                </header>
                <Live v-if="activeView === 'live'" />
                <Rules v-else-if="activeView === 'rules'" />
                <Accounts v-else-if="activeView === 'accounts'" />
                <Models v-else-if="activeView === 'models'" />
                <Groups v-else-if="activeView === 'groups'" />
                <Placeholder
                    v-else
                    :title="viewMeta.title"
                    :hint="viewMeta.placeholder"
                />
            </main>
        </div>
    </n-config-provider>
</template>