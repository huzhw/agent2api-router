<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NConfigProvider, NGlobalStyle } from 'naive-ui';
import Icon from './components/Icon.vue';
import Overview from './views/Overview.vue';
import Live from './views/Live.vue';
import Locks from './views/Locks.vue';
import Requests from './views/Requests.vue';
import SwitchLog from './views/SwitchLog.vue';
import Accounts from './views/Accounts.vue';
import Models from './views/Models.vue';
import PolicyParams from './views/PolicyParams.vue';
import PolicyTiers from './views/PolicyTiers.vue';
import PolicyModels from './views/PolicyModels.vue';
import ModelCapability from './views/ModelCapability.vue';
import Ranking from './views/Ranking.vue';
import Rules from './views/Rules.vue';
import SwitchRules from './views/SwitchRules.vue';
import ChannelClients from './views/ChannelClients.vue';
import Groups from './views/Groups.vue';
import Pools from './views/Pools.vue';
import Tasks from './views/Tasks.vue';
import Makeup from './views/Makeup.vue';
import Settings from './views/Settings.vue';
import { fetchConfig, fetchState } from './api.js';
import { fmtClock } from './format.js';

/**
 * 应用外壳：侧栏导航（日常 / 配置 / 维护三组）+ 顶栏（网关与配置源状态）+ 内容区。
 * 各页面自己管理数据刷新；外壳每 30 秒刷新一次网关状态和配置来源。
 * 菜单名与页面名刻意口语化，且每项带悬停说明（hint）——站在菜单前就知道每页管什么。
 */

const themeOverrides = {
    common: {
        primaryColor: '#4f46e5',
        primaryColorHover: '#4338ca',
        borderRadius: '8px',
        fontFamily: '"Segoe UI", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif'
    }
};

/**
 * 两层菜单：一级 = 分组头（可点折叠/展开，默认全展开），二级 = 页面按钮。
 * 三个大组照 workbuddy-hub 的口径：核心运行 / 模型与策略 / 系统与维护；
 * 组内按使用频率排，模型池（加模型的唯一入口）放模型与策略组第一位。
 * hint = 悬停一句话说明，站在菜单前就知道每页管什么。
 */
const NAV_GROUPS = [
    {
        title: '核心运行',
        items: [
            { id: 'overview', label: '总览', icon: 'overview', hint: '健康度 · 关键数字 · 最近变化' },
            { id: 'live', label: '实时状态', icon: 'pulse', hint: '哪些渠道在干活、哪些号在歇' },
            { id: 'requests', label: '请求流水', icon: 'list', hint: '最近每个请求谁接的、花了多少 token' },
            { id: 'switchlog', label: '换号记录', icon: 'swap', hint: '每次换号为什么换、换自谁、当时还排过谁（可展开决策快照）' },
            { id: 'locks', label: '锁与冷却', icon: 'clock', hint: '被锁的号 / 渠道 / 模型条目：哪类锁、为什么、还剩多久' },
            { id: 'accounts', label: '账号明细', icon: 'channels', hint: '各渠道号的余额 / 到期 / 状态（只读）' }
        ]
    },
    {
        title: '模型与策略',
        items: [
            { id: 'mapping', label: '模型池', icon: 'policy', hint: '加模型 / 移出 / 失效换成 —— 往池里加模型就在这一页' },
            { id: 'capability', label: '模型能力', icon: 'policy', hint: '模型能力分：权威参考 + 自定义，调度按生效分挑模型' },
            { id: 'ranking', label: '模型排序', icon: 'stack', hint: '全部渠道×模型的排序键明细与名次（只读）' },
            { id: 'models', label: '模型目录', icon: 'models', hint: '各渠道有哪些模型、启停与计价（只读）' },
            { id: 'params', label: '运行参数', icon: 'sliders', hint: '并发、换号锁、暂停、排队这些开关' },
            { id: 'tiers', label: '规格档位', icon: 'stack', hint: '上下文 / 输出的档位表，从小到大' },
            { id: 'rules', label: '路由规则', icon: 'flow', hint: '请求进来：选渠道 → 选号 → 定档 → 挑模型' },
            { id: 'switching', label: '换号规则', icon: 'policy', hint: '一次请求的完整旅程：定需求 → 选渠道 → 挑模型 → 定号换号 → 失败重试' },
            { id: 'channelclients', label: '渠道客户端', icon: 'policy', hint: '各中转站官方客户端的 UA 与身份头对照（只读）' }
        ]
    },
    {
        title: '系统与维护',
        items: [
            { id: 'groups', label: '通道对账', icon: 'groups', hint: '网关单号组待建 / 待改 / 失效引用' },
            { id: 'tasks', label: '定时任务', icon: 'clock', hint: '后台各同步任务跑没跑、失败记录（落库留底）' },
            { id: 'makeup', label: '每日补签', icon: 'calendar', hint: '网关批量补签已关；这里到点逐号补，同渠道强制错峰防风控' },
            { id: 'settings', label: '服务设置', icon: 'settings', hint: '配置来源 · 数据库状态 · 网关地址' }
        ]
    }
];

const VIEWS = {
    overview: Overview,
    live: Live,
    locks: Locks,
    requests: Requests,
    switchlog: SwitchLog,
    accounts: Accounts,
    models: Models,
    params: PolicyParams,
    tiers: PolicyTiers,
    mapping: PolicyModels,
    capability: ModelCapability,
    ranking: Ranking,
    rules: Rules,
    switching: SwitchRules,
    channelclients: ChannelClients,
    groups: Groups,
    pools: Pools,
    tasks: Tasks,
    makeup: Makeup,
    settings: Settings
};

const VIEW_META = {
    overview: { title: '总览', subtitle: '健康度 · 关键数字 · 渠道卡片 · 最近变化' },
    live: { title: '实时状态', subtitle: '哪些渠道在处理请求 · 哪些账号在暂停' },
    locks: { title: '锁与冷却', subtitle: '被锁的号 / 渠道 / 模型条目：哪类锁、原因推断、解锁倒计时' },
    requests: { title: '请求流水', subtitle: '最近请求明细 · 谁接的活 · 首字多快 · 花了多少 token' },
    switchlog: { title: '换号记录', subtitle: '每次换号的原因与决策快照（候选排序键 + 淘汰原因）' },
    accounts: { title: '账号明细', subtitle: '按提供商分组的账号明细（只读快照）' },
    models: { title: '模型目录', subtitle: '按渠道分组的模型清单，含启用 / 停用状态' },
    params: { title: '运行参数', subtitle: '同时处理 · 换账号后锁定 · 暂停 · 排队 · 估算与换大规格' },
    tiers: { title: '规格档位', subtitle: '按从小到大排列 · 每次请求优先用第一条够用的规格' },
    mapping: { title: '模型池', subtitle: '加模型 / 移出 / 失效换成 · 最高可服务规格按能力自动算 · 自定义不选就走默认' },
    capability: { title: '模型能力', subtitle: '权威参考分 + 自定义分 · 调度器按生效分挑模型' },
    ranking: { title: '模型排序', subtitle: '全部渠道×模型的排序键明细 · 渠道顺位=能力档位名次（小能力模型所在渠道先试）' },
    rules: { title: '路由规则', subtitle: '先选渠道 → 选账号 → 定规格 → 挑模型' },
    switching: { title: '换号规则', subtitle: '一次请求从进来到出结果 · 换号是其中两环' },
    channelclients: { title: '渠道客户端', subtitle: '各中转站官方客户端的 UA 与身份头对照（只读参考）' },
    groups: { title: '通道对账', subtitle: '单账号通道 · 待建 / 待改 / 已存在 · 失效账号引用' },
    pools: { title: '模型池成员', subtitle: '各模型池的成员与可选账号' },
    tasks: { title: '定时任务', subtitle: '后台各同步任务的运行情况 · 失败写数据库留底' },
    makeup: { title: '每日补签', subtitle: '到点逐号补今天没签上的账号 · 同渠道强制错峰防风控' },
    settings: { title: '服务设置', subtitle: '配置来源 · 数据库状态 · 网关与同步频率' }
};

/**
 * 当前页签：支持地址栏 hash 深链（#requests / #models …）。
 * 面板请求日志页的「路由流水」按钮就是靠它直接打开到请求流水，不用先点侧栏。
 */
function viewFromHash() {
    const key = String(window.location.hash || '').replace(/^#\/?/, '');
    return Object.prototype.hasOwnProperty.call(VIEWS, key) ? key : 'overview';
}

const activeView = ref(viewFromHash());
const gateway = ref({ ok: false, baseUrl: '', lastError: '尚未同步' });
const statusAt = ref(0);
const configSource = ref('mysql');
/**
 * 两层菜单的展开状态（组标题 → 是否展开）：默认全展开；
 * 当前页所在组强制展开（深链/刷新进来也能看到自己在哪），手动收起的是内存态、刷新回默认。
 */
const collapsedGroups = ref(new Set());
let timer = null;

/** 当前页属于哪个组：用于强制展开。 */
const activeGroupTitle = computed(() => {
    for (const group of NAV_GROUPS) {
        if (group.items.some(item => item.id === activeView.value)) {
            return group.title;
        }
    }
    return '';
});

/** 切换某组的展开/收起。 */
function toggleGroup(title) {
    const next = new Set(collapsedGroups.value);
    if (next.has(title)) {
        next.delete(title);
    } else {
        next.add(title);
    }
    collapsedGroups.value = next;
}

/** 组是否展开：手动收起无效于当前页所在组。 */
function groupExpanded(title) {
    if (title === activeGroupTitle.value) {
        return true;
    }
    return !collapsedGroups.value.has(title);
}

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
    window.addEventListener('hashchange', onHashChange);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
    window.removeEventListener('hashchange', onHashChange);
});

// 页签 ⇄ 地址栏 hash 双向同步：点侧栏换 hash，浏览器前进/后退也能切回对应页
watch(activeView, (view) => {
    const next = `#${view}`;
    if (String(window.location.hash || '') !== next) {
        history.replaceState(null, '', next);
    }
});

function onHashChange() {
    const view = viewFromHash();
    if (view !== activeView.value) {
        activeView.value = view;
    }
}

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
                    <div
                        v-for="group in NAV_GROUPS"
                        :key="group.title"
                        class="nav-group"
                        :class="{ collapsed: !groupExpanded(group.title) }"
                    >
                        <button
                            class="nav-group-head"
                            :title="`展开 / 收起「${group.title}」（${group.items.length} 页）`"
                            @click="toggleGroup(group.title)"
                        >
                            <span class="nav-group-label">{{ group.title }}</span>
                            <span class="nav-group-count">{{ group.items.length }}</span>
                            <svg class="nav-group-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <polyline points="6 9 12 15 18 9" />
                            </svg>
                        </button>
                        <div class="nav-group-items">
                            <button
                                v-for="item in group.items"
                                :key="item.id"
                                class="nav-item"
                                :class="{ active: activeView === item.id }"
                                :title="item.hint"
                                @click="activeView = item.id"
                            >
                                <Icon :name="item.icon" />
                                <span class="nav-label">{{ item.label }}</span>
                            </button>
                        </div>
                    </div>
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
