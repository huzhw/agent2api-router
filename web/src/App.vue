<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NConfigProvider, NGlobalStyle } from 'naive-ui';
import Icon from './components/Icon.vue';
import Overview from './views/Overview.vue';
import Live from './views/Live.vue';
import Requests from './views/Requests.vue';
import Accounts from './views/Accounts.vue';
import Models from './views/Models.vue';
import PolicyParams from './views/PolicyParams.vue';
import PolicyTiers from './views/PolicyTiers.vue';
import PolicyModels from './views/PolicyModels.vue';
import Rules from './views/Rules.vue';
import Groups from './views/Groups.vue';
import Pools from './views/Pools.vue';
import Settings from './views/Settings.vue';
import { fetchConfig, fetchState, fmtClock } from './api.js';

/**
 * 应用外壳：侧栏导航（日常 / 配置 / 维护三组）+ 顶栏（网关与配置源状态）+ 内容区。
 * 各页面自己管理数据刷新；外壳每 30 秒刷新一次网关状态和配置来源。
 */

const themeOverrides = {
    common: {
        primaryColor: '#4f46e5',
        primaryColorHover: '#4338ca',
        borderRadius: '8px',
        fontFamily: '"Segoe UI", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif'
    }
};

/** 菜单三组：日常看状态、配置改策略、维护查对账。 */
const NAV_GROUPS = [
    {
        title: '日常',
        items: [
            { id: 'overview', label: '总览', icon: 'overview' },
            { id: 'live', label: '现在状态', icon: 'pulse' },
            { id: 'requests', label: '请求流水', icon: 'list' },
            { id: 'accounts', label: '账号', icon: 'channels' },
            { id: 'models', label: '模型目录', icon: 'models' }
        ]
    },
    {
        title: '配置',
        items: [
            { id: 'params', label: '调度参数', icon: 'sliders' },
            { id: 'tiers', label: '请求规格', icon: 'stack' },
            { id: 'mapping', label: '模型规格', icon: 'policy' },
            { id: 'rules', label: '调度规则', icon: 'flow' }
        ]
    },
    {
        title: '维护',
        items: [
            { id: 'groups', label: '账号通道核对', icon: 'groups' },
            { id: 'pools', label: '模型池名单', icon: 'server' },
            { id: 'settings', label: '服务设置', icon: 'settings' }
        ]
    }
];

const VIEWS = {
    overview: Overview,
    live: Live,
    requests: Requests,
    accounts: Accounts,
    models: Models,
    params: PolicyParams,
    tiers: PolicyTiers,
    mapping: PolicyModels,
    rules: Rules,
    groups: Groups,
    pools: Pools,
    settings: Settings
};

const VIEW_META = {
    overview: { title: '总览', subtitle: '健康度 · 关键数字 · 渠道卡片 · 最近变化' },
    live: { title: '现在状态', subtitle: '哪些渠道在处理请求 · 哪些账号在暂停' },
    requests: { title: '请求流水', subtitle: '最近请求明细 · 谁接的活 · 花了多少 token' },
    accounts: { title: '账号', subtitle: '按提供商分组的账号明细（只读快照）' },
    models: { title: '模型目录', subtitle: '按渠道分组的模型清单，含启用 / 停用状态' },
    params: { title: '调度参数', subtitle: '同时处理 · 换账号后锁定 · 暂停 · 排队 · 估算与换大规格' },
    tiers: { title: '请求规格', subtitle: '按从小到大排列 · 每次请求优先用第一条够用的规格' },
    mapping: { title: '模型规格', subtitle: '最高可服务规格按能力自动算 · 自定义不选就走默认' },
    rules: { title: '调度规则', subtitle: '先选渠道 → 选账号 → 定规格 → 挑模型' },
    groups: { title: '账号通道核对', subtitle: '单账号通道 · 待建 / 待改 / 已存在 · 失效账号引用' },
    pools: { title: '模型池名单', subtitle: '各模型池的成员与可选账号' },
    settings: { title: '服务设置', subtitle: '配置来源 · 数据库状态 · 网关与同步频率' }
};

const activeView = ref('overview');
const gateway = ref({ ok: false, baseUrl: '', lastError: '尚未同步' });
const statusAt = ref(0);
const configSource = ref('mysql');
let timer = null;

/**
 * 外壳状态：网关可达性 + 配置来源。
 * 两个请求互不牵连，配置接口失败时保留上一次的来源显示。
 */
async function loadShell() {
    try {
        const state = await fetchState();
        gateway.value = state.gateway;
        statusAt.value = Date.now();
    } catch (error) {
        gateway.value = { ok: false, baseUrl: gateway.value.baseUrl, lastError: error.message };
    }
    try {
        const config = await fetchConfig();
        configSource.value = config.source === 'mysql' ? 'mysql' : 'file';
    } catch {
        // 接口失败不覆盖上次来源
    }
}

onMounted(() => {
    loadShell();
    timer = setInterval(loadShell, 30000);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

const viewMeta = computed(() => VIEW_META[activeView.value] ?? VIEW_META.overview);

const statusPillText = computed(() => {
    if (!gateway.value.ok) {
        return '网关不可达';
    }
    return `网关正常 · ${fmtClock(statusAt.value)}`;
});

const syncDotClass = computed(() => (gateway.value.ok ? 'dot ok' : 'dot err'));
const configSourceText = computed(() => (configSource.value === 'mysql' ? '配置：数据库' : '配置：本地文件'));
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
                        <small>Router · 单账号路由</small>
                    </div>
                </div>
                <nav class="nav">
                    <template v-for="group in NAV_GROUPS" :key="group.title">
                        <div class="nav-section">{{ group.title }}</div>
                        <button
                            v-for="item in group.items"
                            :key="item.id"
                            class="nav-item"
                            :class="{ active: activeView === item.id }"
                            @click="activeView = item.id"
                        >
                            <Icon :name="item.icon" />
                            <span class="nav-label">{{ item.label }}</span>
                        </button>
                    </template>
                </nav>
                <div class="sidebar-foot">
                    <div>网关 {{ gateway.baseUrl || '地址未配置' }}</div>
                    <div>v0.2.0 · 配置入库</div>
                </div>
            </aside>
            <main class="main">
                <header class="topbar">
                    <div>
                        <h1>{{ viewMeta.title }}</h1>
                        <p class="sub">{{ viewMeta.subtitle }}</p>
                    </div>
                    <div class="top-actions">
                        <div class="status-pill" :class="{ bad: configSource !== 'mysql' }">
                            <span :class="configSource === 'mysql' ? 'dot ok' : 'dot err'"></span>
                            <span>{{ configSourceText }}</span>
                        </div>
                        <div class="status-pill" :class="{ bad: !gateway.ok }">
                            <span :class="syncDotClass"></span>
                            <span>{{ statusPillText }}</span>
                        </div>
                    </div>
                </header>
                <component :is="VIEWS[activeView]" />
            </main>
        </div>
    </n-config-provider>
</template>
