<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NConfigProvider, NGlobalStyle } from 'naive-ui';
import Icon from './components/Icon.vue';
import Overview from './views/Overview.vue';
import Live from './views/Live.vue';
import Locks from './views/Locks.vue';
import Vision from './views/Vision.vue';
import Requests from './views/Requests.vue';
import SwitchLog from './views/SwitchLog.vue';
import Accounts from './views/Accounts.vue';
import Models from './views/Models.vue';
import PolicyParams from './views/PolicyParams.vue';
import PolicyTiers from './views/PolicyTiers.vue';
import PolicyModels from './views/PolicyModels.vue';
import ModelCapability from './views/ModelCapability.vue';
import Ranking from './views/Ranking.vue';
import RouteVerdicts from './views/RouteVerdicts.vue';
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
 * 应用外壳：侧栏导航（概览 / 转发链路 / 诊断 / 系统四组）+ 设置页二级导航 + 顶栏（网关与配置源状态）+ 内容区。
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
 * 菜单四组照 Agent2API 网关的口径按业务域分：概览（状态与台账）、模型（清单 · 能力 · 评分 · 调度 · 网关通道）、
 * 诊断（排障与流水）、系统（只挂「设置」入口）。
 * 模型组带一个可折叠父项「模型能力」（子项：能力档位 / 能力补录）：父项只负责展开收起，点击子项才换页。
 * 配置与参考类页面收进「设置」页的二级导航（SETTING_TABS，同网关设置页的两套菜单栏形态）。
 * 页面 id 保持稳定（地址栏 hash 深链靠它）。hint = 悬停一句话说明。
 */
const NAV_GROUPS = [
    {
        title: '概览',
        items: [
            { id: 'overview', label: '总览', icon: 'overview', hint: '健康度 · 关键数字 · 最近变化' },
            { id: 'accounts', label: '账号明细', icon: 'channels', hint: '各渠道号的余额 / 到期 / 状态（只读）' },
            { id: 'makeup', label: '每日补签', icon: 'calendar', hint: '网关批量补签已关；这里到点逐号补，同渠道强制错峰防风控' }
        ]
    },
    {
        title: '模型',
        items: [
            { id: 'models', label: '模型清单列表', icon: 'models', hint: '各渠道有哪些模型、启停与计价（只读）' },
            {
                id: 'modelcap',
                label: '模型能力',
                icon: 'policy',
                hint: '模型能提供什么：能力档位（加 / 移 / 换）与能力补录（视觉 / 上下文）',
                children: [
                    { id: 'mapping', label: '能力档位', icon: 'policy', hint: '加模型 / 移出 / 失效换成 —— 往档位里加模型就在这一页' },
                    { id: 'vision', label: '能力补录', icon: 'eye', hint: '视觉 / 上下文：默认（网关）· 自动（运行时）· 人工（可填）' }
                ]
            },
            { id: 'capability', label: '模型智能评分', icon: 'policy', hint: '模型评分：权威参考 + 自定义，调度按模型评分挑模型' },
            { id: 'ranking', label: '调度算法列表', icon: 'stack', hint: '全部渠道×模型的排序键明细与名次（只读）' },
            { id: 'groups', label: '模型网关通道', icon: 'groups', hint: '网关单号组待建 / 待改 / 失效引用' }
        ]
    },
    {
        title: '诊断',
        items: [
            { id: 'verdicts', label: '官渠官转', icon: 'policy', hint: '按渠道 × 模型逐条判定官转 / 官渠（只读）' },
            { id: 'live', label: '实时状态', icon: 'pulse', hint: '哪些渠道在干活、哪些号在歇' },
            { id: 'locks', label: '锁与冷却', icon: 'clock', hint: '被锁的号 / 渠道 / 模型条目：哪类锁、为什么、还剩多久' },
            { id: 'requests', label: '请求流水', icon: 'list', hint: '最近每个请求谁接的、花了多少 token' },
            { id: 'switchlog', label: '换号记录', icon: 'swap', hint: '每次换号为什么换、换自谁、当时还排过谁（可展开决策快照）' },
            { id: 'tasks', label: '定时任务', icon: 'clock', hint: '后台各同步任务跑没跑、失败记录（落库留底）' }
        ]
    },
    {
        title: '系统',
        items: [
            { id: 'settings', label: '设置', icon: 'settings', hint: '运行参数 · 规格档位 · 规则 · 模型清单 · 服务设置' }
        ]
    }
];

/**
 * 「设置」页二级导航：配置与参考类页面的第二套菜单栏（照 Agent2API 网关设置页形态）。
 * 这些 id 不挂主侧栏，但 hash 深链（#/params 等）原样有效——直进时主侧栏高亮落在「设置」上。
 */
const SETTING_TABS = [
    { id: 'params', label: '运行参数', icon: 'sliders' },
    { id: 'tiers', label: '规格档位', icon: 'stack' },
    { id: 'rules', label: '路由规则', icon: 'flow' },
    { id: 'switching', label: '换号规则', icon: 'policy' },
    { id: 'channelclients', label: '渠道客户端', icon: 'policy' },
    { id: 'settings', label: '服务设置', icon: 'settings' }
];

/** 设置族 id 集合：判断当前页是否由「设置」页二级导航承载。 */
const SETTING_IDS = new Set(SETTING_TABS.map((item) => item.id));

const VIEWS = {
    overview: Overview,
    live: Live,
    locks: Locks,
    vision: Vision,
    requests: Requests,
    switchlog: SwitchLog,
    accounts: Accounts,
    models: Models,
    params: PolicyParams,
    tiers: PolicyTiers,
    mapping: PolicyModels,
    capability: ModelCapability,
    ranking: Ranking,
    verdicts: RouteVerdicts,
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
    vision: { title: '能力补录', subtitle: '视觉 / 上下文：默认（网关）· 自动（运行时）· 人工（可填）· 结论' },
    requests: { title: '请求流水', subtitle: '最近请求明细 · 谁接的活 · 首字多快 · 花了多少 token' },
    switchlog: { title: '换号记录', subtitle: '每次换号的原因与决策快照（候选排序键 + 淘汰原因）' },
    accounts: { title: '账号明细', subtitle: '按提供商分组的账号明细（只读快照）' },
    models: { title: '模型清单列表', subtitle: '按渠道分组的模型清单，含启用 / 停用状态' },
    params: { title: '运行参数', subtitle: '同时处理 · 换账号后锁定 · 暂停 · 排队 · 估算与换大规格' },
    tiers: { title: '规格档位', subtitle: '按从小到大排列 · 每次请求优先用第一条够用的规格' },
    mapping: { title: '能力档位', subtitle: '加模型 / 移出 / 失效换成 · 最高可服务规格按能力自动算 · 自定义不选就走默认' },
    capability: { title: '模型智能评分', subtitle: '权威参考分 + 自定义分 · 调度器按模型评分挑模型' },
    ranking: { title: '调度算法列表', subtitle: '全部渠道×模型的排序键明细 · 尝试顺序（1 起）=按渠道内最小启用模型的上下文/输出规格档从小到大' },
    verdicts: { title: '官渠官转', subtitle: '按渠道 × 模型逐条判定官转 / 官渠 · 只列这两类，转售与无法确认不显示' },
    rules: { title: '路由规则', subtitle: '先选渠道 → 选账号 → 定规格 → 挑模型' },
    switching: { title: '换号规则', subtitle: '一次请求从进来到出结果 · 换号是其中两环' },
    channelclients: { title: '渠道客户端', subtitle: '各中转站官方客户端的 UA 与身份头对照（只读参考）' },
    groups: { title: '模型网关通道', subtitle: '单账号通道 · 待建 / 待改 / 已存在 · 失效账号引用' },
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
    // 切到子页时自动展开它所在的父项（页面内跳转 / 前进后退进来都看得到子项）
    expandParentOf(view);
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

/**
 * 可折叠父项（模型 → 模型能力）的展开状态，键 = 父项 id。
 * 启动先展开包含当前页的父项：深链直进 #vision / #mapping 时子项和高亮都看得见。
 */
const expandedParents = ref({});

/** 展开包含指定页的父项，其余父项的展开状态保持不动。 */
function expandParentOf(view) {
    for (const group of NAV_GROUPS) {
        for (const item of group.items) {
            if (item.children && item.children.some((child) => child.id === view)) {
                expandedParents.value = { ...expandedParents.value, [item.id]: true };
            }
        }
    }
}

expandParentOf(activeView.value);

/** 父项是否展开。 */
function isParentExpanded(id) {
    return expandedParents.value[id] === true;
}

/** 点父项只切换展开 / 收起，不换页。 */
function toggleParent(id) {
    expandedParents.value = { ...expandedParents.value, [id]: !isParentExpanded(id) };
}

/** 父项高亮：它下面任一子页正在显示时，父项跟着亮（子项自身也亮）。 */
function parentActive(item) {
    return (item.children || []).some((child) => child.id === activeView.value);
}

/**
 * 主侧栏高亮：普通页精确匹配 id；设置族页面（含旧深链 #/params 直进）统一让「设置」入口亮着。
 */
function navActive(id) {
    if (id === 'settings') {
        return SETTING_IDS.has(activeView.value);
    }
    return activeView.value === id;
}

/** 当前页是否由「设置」页二级导航承载。 */
const isSettingsView = computed(() => SETTING_IDS.has(activeView.value));

const viewMeta = computed(() => {
    const meta = VIEW_META[activeView.value] ?? VIEW_META.overview;
    // 设置族页面挂「设置」入口下，标题加前缀体现两级；「服务设置」自身不再套一层
    if (SETTING_IDS.has(activeView.value) && activeView.value !== 'settings') {
        return { title: `设置 · ${meta.title}`, subtitle: meta.subtitle };
    }
    return meta;
});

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
                        <template v-for="item in group.items" :key="item.id">
                            <!-- 可折叠父项：点击只展开 / 收起；子页在显示时父项高亮 -->
                            <button
                                v-if="item.children"
                                class="nav-item nav-parent"
                                :class="{ active: parentActive(item) }"
                                :title="item.hint"
                                @click="toggleParent(item.id)"
                            >
                                <Icon :name="item.icon" />
                                <span class="nav-label">{{ item.label }}</span>
                                <span class="nav-caret" :class="{ open: isParentExpanded(item.id) }">▾</span>
                            </button>
                            <button
                                v-else
                                class="nav-item"
                                :class="{ active: navActive(item.id) }"
                                :title="item.hint"
                                @click="activeView = item.id"
                            >
                                <Icon :name="item.icon" />
                                <span class="nav-label">{{ item.label }}</span>
                            </button>
                            <!-- 子项：缩进一级，只有展开时才渲染 -->
                            <template v-if="item.children && isParentExpanded(item.id)">
                                <button
                                    v-for="child in item.children"
                                    :key="child.id"
                                    class="nav-item nav-child"
                                    :class="{ active: navActive(child.id) }"
                                    :title="child.hint"
                                    @click="activeView = child.id"
                                >
                                    <Icon :name="child.icon" />
                                    <span class="nav-label">{{ child.label }}</span>
                                </button>
                            </template>
                        </template>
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
                <div v-if="isSettingsView" class="settings-shell">
                    <aside class="settings-side">
                        <button
                            v-for="item in SETTING_TABS"
                            :key="item.id"
                            class="settings-btn"
                            :class="{ active: activeView === item.id }"
                            @click="activeView = item.id"
                        >
                            <Icon :name="item.icon" />
                            <span>{{ item.label }}</span>
                        </button>
                    </aside>
                    <div class="settings-body">
                        <component :is="VIEWS[activeView]" />
                    </div>
                </div>
                <component v-else :is="VIEWS[activeView]" />
            </main>
        </div>
    </n-config-provider>
</template>
