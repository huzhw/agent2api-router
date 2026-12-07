<script setup>
import { computed, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue';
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
import ScoreReference from './views/ScoreReference.vue';
import ModelAlias from './views/ModelAlias.vue';
import AiLeaderboard from './views/AiLeaderboard.vue';
import Ranking from './views/Ranking.vue';
import RouteVerdicts from './views/RouteVerdicts.vue';
import Rules from './views/Rules.vue';
import SwitchOverview from './views/switching/SwitchOverview.vue';
import SwitchDemand from './views/switching/SwitchDemand.vue';
import SwitchChannel from './views/switching/SwitchChannel.vue';
import SwitchSort from './views/switching/SwitchSort.vue';
import SwitchAccount from './views/switching/SwitchAccount.vue';
import SwitchFail from './views/switching/SwitchFail.vue';
import SwitchVendorFail from './views/switching/SwitchVendorFail.vue';
import ChannelClients from './views/ChannelClients.vue';
import ChannelFamilies from './views/ChannelFamilies.vue';
import Groups from './views/Groups.vue';
import Pools from './views/Pools.vue';
import Tasks from './views/Tasks.vue';
import TaskLogs from './views/TaskLogs.vue';
import Makeup from './views/Makeup.vue';
import MakeupLogs from './views/MakeupLogs.vue';
import Reserve from './views/Reserve.vue';
import Changes from './views/Changes.vue';
import IterLog from './views/IterLog.vue';
import Settings from './views/Settings.vue';
import { fetchConfig, fetchGatewayUpdate, fetchIterVersion, fetchState, fetchUpdateCheck } from './api.js';
import { fmtClock } from './format.js';
import { maskForced, maskOn, toggleMask } from './mask.js';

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
 * 菜单四组照业务域分：模型总览（台账与模型配置）、运行监控（实时状态与锁）、
 * 系统维护（补签 · 定时任务 · 设置）、运行日志（请求 / 换号 / 定时任务日志 / 补签 / 变更）。
 * 模型组只挂一个「模型配置中心」入口：点进去后由页面内二级导航（MODEL_STD_TABS）在
 * 能力档位 / 能力补录 / 模型归类 / 排行榜补录 / 规格档位 / 权重来源 / AIHOT模型排行榜 / 模型网关通道之间切换，形态与「设置」页一致。
 * 配置与参考类页面收进「设置」页的二级导航（SETTING_TABS，同网关设置页的两套菜单栏形态）。
 * 页面 id 保持稳定（地址栏 hash 深链靠它）。hint = 悬停一句话说明。
 */
const NAV_GROUPS = [
    {
        title: '模型总览',
        items: [
            { id: 'overview', label: '总览', icon: 'overview', hint: '健康度 · 今日签到与消耗 · 关键数字 · 最近变化' },
            { id: 'accounts', label: '账号与余额', icon: 'channels', hint: '各渠道号的余额 / 到期 / 状态（只读）' },
            { id: 'models', label: '模型清单明细', icon: 'models', hint: '各渠道有哪些模型、启停与计价（只读）' },
            { id: 'modelstd', label: '模型配置中心', icon: 'policy', tab: 'mapping', hint: '能力档位 · 能力补录 · 模型归类 · 排行榜补录 · 规格档位 · 权重来源 · AIHOT模型排行榜 · 模型网关通道' },
            { id: 'ranking', label: '调度排名', icon: 'stack', hint: '全部渠道×模型的排序键明细与名次（只读）' }
        ]
    },
    {
        title: '运行监控',
        items: [
            { id: 'live', label: '实时状态', icon: 'pulse', hint: '哪些渠道在干活、哪些号在歇' },
            { id: 'locks', label: '锁与冷却', icon: 'clock', hint: '被锁的号 / 渠道 / 模型条目：哪类锁、为什么、还剩多久' },
            { id: 'switchlog', label: '换号监控', icon: 'swap', hint: '每次换号为什么换、换自谁、当时还排过谁（可展开决策快照）' }
        ]
    },
    {
        title: '系统维护',
        items: [
            { id: 'makeup', label: '每日签到', icon: 'calendar', hint: 'Router 全天错峰签到；网关主轮与补签轮自动停用' },
            { id: 'reserve', label: '保留积分', icon: 'sliders', hint: '按渠道每天轮换网关的余额跳过阈值，新号自动生效' },
            { id: 'tasks', label: '定时任务', icon: 'clock', hint: '后台各定时任务跑没跑、跑到哪一步' },
            { id: 'settings', label: '设置', icon: 'settings', hint: '调度参数 · 调度规则 · 换号规则与失败 · 参考与系统' }
        ]
    },
    {
        title: '运行日志',
        items: [
            { id: 'requests', label: '请求流水', icon: 'list', hint: '最近每个请求谁接的、花了多少 token' },
            { id: 'tasklogs', label: '定时任务日志', icon: 'list', hint: '定时任务失败记录：落库跨重启可查，同一错误连续失败只记一条' },
            { id: 'makeuplogs', label: '每日签到日志', icon: 'list', hint: '今天 Router 签到的逐号明细：计划时刻 / 状态 / 已试' },
            { id: 'changes', label: '变更记录', icon: 'list', hint: '账号状态变化 / 模型目录同步 / 首次同步等事件流水' },
            { id: 'iterlog', label: '更新日志', icon: 'list', hint: '每次提交自动叠版本 · 每天 12:00 收录 · 上游有新代码会提示拉取' }
        ]
    }
];

/**
 * 「设置」页二级导航：配置与参考类页面的第二套菜单栏（照 Agent2API 网关设置页形态）。
 * 四段分组：调度参数（可改）→ 调度规则（只读）→ 换号规则与失败 → 参考与系统。
 * 换号规则拆成五个阶段页 + 一个总览页；总览沿用旧 id `switching`，老深链原样有效。
 * 这些 id 不挂主侧栏，但 hash 深链（#/params 等）原样有效——直进时主侧栏高亮落在「设置」上。
 */
const SETTING_GROUPS = [
    { key: 'params', label: '调度参数' },
    { key: 'rules', label: '调度规则' },
    { key: 'switching', label: '换号规则与失败' },
    { key: 'system', label: '参考与系统' }
];

const SETTING_TABS = [
    { id: 'params', label: '运行参数', icon: 'sliders', group: 'params' },
    { id: 'rules', label: '路由规则', icon: 'flow', group: 'rules' },
    { id: 'switching', label: '五环总览', icon: 'policy', group: 'switching' },
    { id: 'sw-demand', label: '定需求', icon: 'policy', group: 'switching' },
    { id: 'sw-channel', label: '渠道候选', icon: 'policy', group: 'switching' },
    { id: 'sw-sort', label: '挑模型排序', icon: 'policy', group: 'switching' },
    { id: 'sw-account', label: '定号换号', icon: 'swap', group: 'switching' },
    { id: 'sw-fail', label: '失败重试', icon: 'clock', group: 'switching' },
    { id: 'sw-vendor-fail', label: '渠道专属失败', icon: 'policy', group: 'switching' },
    { id: 'channelclients', label: '渠道客户端', icon: 'policy', group: 'system' },
    { id: 'settings', label: '服务设置', icon: 'settings', group: 'system' }
];

/** 设置族 id 集合：判断当前页是否由「设置」页二级导航承载。 */
const SETTING_IDS = new Set(SETTING_TABS.map((item) => item.id));

/** 换号规则族 id 集合：顶栏标题按「换号规则 · 阶段名」显示，不再套「设置 · 」前缀。 */
const SW_RULE_IDS = new Set(['switching', 'sw-demand', 'sw-channel', 'sw-sort', 'sw-account', 'sw-fail', 'sw-vendor-fail']);

/**
 * 「模型配置中心」页二级导航：按新渠道的配置顺序排，分「需要设置」与「只读查看」两段。
 * 顺序 = 来一个新渠道时从上到下挨个走：加模型 → 补能力 → 归家族 → 打分 → 只读核对。
 * 规格档位只读查看（页面本身仍可编辑，一般不改），表单 id 不变；各 id 的 hash 深链原样有效。
 */
const MODEL_STD_TABS = [
    { id: 'mapping', label: '能力档位', icon: 'policy', group: 'setting', hint: '设置项：先把模型加进来、定规格档' },
    { id: 'vision', label: '能力补录', icon: 'eye', group: 'setting', hint: '设置项：补视觉 / 上下文 / 工具人工值' },
    { id: 'alias', label: '模型归类', icon: 'policy', group: 'setting', hint: '设置项：渠道 × 模型归到哪个模型家族' },
    { id: 'score', label: '排行榜补录', icon: 'policy', group: 'setting', hint: '设置项：AIHOT 编程分 + 自定义分' },
    { id: 'tiers', label: '规格档位', icon: 'stack', group: 'readonly', hint: '只读查看：请求按上下文 / 输出规格档从小到大匹配' },
    { id: 'verdicts', label: '权重来源', icon: 'policy', group: 'readonly', hint: '只读：官转 / 官渠判定核对' },
    { id: 'leaderboard', label: 'AIHOT模型排行榜', icon: 'stack', group: 'readonly', hint: '只读：AIHOT 第三方实测聚合榜 + 官方价格，每天 12:00 同步落库' },
    { id: 'groups', label: '模型网关通道', icon: 'groups', group: 'readonly', hint: '只读：网关单号组待建 / 待改 / 失效引用' },
    { id: 'channelfamilies', label: '渠道族', icon: 'groups', group: 'readonly', hint: '只读：同家上游的插件条目归族共享调度状态（自动判定）' }
];

/** 二级导航段题：需要设置的排前面，只读查看的排最后。 */
const MODEL_STD_GROUPS = [
    { key: 'setting', label: '需要设置' },
    { key: 'readonly', label: '只读查看' }
];

/** 模型评估族 id 集合：判断当前页是否由「模型评估」页二级导航承载。 */
const MODEL_STD_IDS = new Set(MODEL_STD_TABS.map((item) => item.id));

/**
 * 锁一屏的列表页：这些页用「表头吸顶 + 卡片内滚动 + 分页常驻卡片底」，
 * 页面本身不出滚动条（样式见 styles.css 的 .main-tall / .fit-page / .fit-scroll）。
 */
const FIT_LIST_IDS = new Set([
    'tasks', 'requests', 'switchlog', 'ranking', 'locks', 'live', 'changes', 'tasklogs', 'makeuplogs', 'iterlog'
]);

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
    score: ScoreReference,
    alias: ModelAlias,
    leaderboard: AiLeaderboard,
    ranking: Ranking,
    verdicts: RouteVerdicts,
    rules: Rules,
    switching: SwitchOverview,
    'sw-demand': SwitchDemand,
    'sw-channel': SwitchChannel,
    'sw-sort': SwitchSort,
    'sw-account': SwitchAccount,
    'sw-fail': SwitchFail,
    'sw-vendor-fail': SwitchVendorFail,
    channelclients: ChannelClients,
    channelfamilies: ChannelFamilies,
    groups: Groups,
    pools: Pools,
    tasks: Tasks,
    tasklogs: TaskLogs,
    makeup: Makeup,
    makeuplogs: MakeupLogs,
    reserve: Reserve,
    changes: Changes,
    iterlog: IterLog,
    settings: Settings
};

const VIEW_META = {
    overview: { title: '总览', subtitle: '健康度 · 今日签到与消耗 · 渠道卡片 · 最近变化' },
    live: { title: '实时状态', subtitle: '哪些渠道在处理请求 · 哪些账号在暂停' },
    locks: { title: '锁与冷却', subtitle: '被锁的号 / 渠道 / 模型条目：哪类锁、原因推断、解锁倒计时' },
    vision: { title: '能力补录', subtitle: '视觉 / 上下文 / 工具：默认（网关）· 自动（运行时）· 人工（可填）· 结论' },
    requests: { title: '请求流水', subtitle: '最近请求明细 · 谁接的活 · 首字多快 · 花了多少 token' },
    switchlog: { title: '换号监控', subtitle: '每次换号的原因与决策快照（候选排序键 + 淘汰原因）' },
    accounts: { title: '账号与余额', subtitle: '按提供商分组的账号与余额（只读快照）' },
    models: { title: '模型清单明细', subtitle: '按渠道分组的模型清单，含启用 / 停用状态' },
    params: { title: '运行参数', subtitle: '同时处理 · 换账号后锁定 · 暂停 · 排队 · 估算与换大规格' },
    tiers: { title: '规格档位', subtitle: '按从小到大排列 · 每次请求优先用第一条够用的规格' },
    mapping: { title: '能力档位', subtitle: '加模型 / 移出 / 失效换成 · 最高可服务规格按能力自动算 · 自定义不选就走默认' },
    score: { title: '排行榜补录', subtitle: '权威参考分 = AIHOT 编程分 + 自定义分 · 模型评分 = 自定义 ?? 权威 · 调度器按模型评分挑模型' },
    alias: { title: '模型归类', subtitle: '渠道 × 模型归到哪个模型家族 · 映射优先于知识库识别 · 改归属落草稿保存生效（本页不动活成员的池归属：加 / 移出去「能力档位」页；死成员行内可直接「移出池」）' },
    ranking: { title: '调度排名', subtitle: '全部渠道×模型的排序键明细 · 尝试顺序（1 起）=按渠道内最小启用模型的上下文/输出规格档从小到大' },
    verdicts: { title: '权重来源', subtitle: '按渠道 × 模型逐条判定官转 / 官渠 · 只列这两类，转售与无法确认不显示' },
    leaderboard: { title: 'AIHOT模型排行榜', subtitle: 'AIHOT 综合 + 编程 / 科研 / 办公 / 知识评分 + 官方价格 · 每天 12:00 同步落库 · 编程分是调度基础分的一档' },
    rules: { title: '路由规则', subtitle: '先选渠道 → 选账号 → 定规格 → 挑模型' },
    switching: { title: '换号规则', subtitle: '一次请求五环总览 · 换号是其中两环' },
    'sw-demand': { title: '定需求', subtitle: '算清上下文与输出，落到哪条规格' },
    'sw-channel': { title: '渠道候选', subtitle: '10 关门禁 + 单号 10 项检查，全过才有票' },
    'sw-sort': { title: '挑模型排序', subtitle: '渠道内挑代表模型，再跨渠道排主次' },
    'sw-account': { title: '定号换号', subtitle: '活跃号直连优先，换号是渠道内的最后手段' },
    'sw-fail': { title: '失败重试', subtitle: '失败分级歇号 / 歇渠道，重试重新选路' },
    'sw-vendor-fail': { title: '渠道专属失败', subtitle: 'LobsterAI / Loomy / Trae / Tabbit / CodeArts：怎么认、歇谁、歇多久' },
    channelclients: { title: '渠道客户端', subtitle: '各中转站官方客户端的 UA 与身份头对照（只读参考）' },
    channelfamilies: { title: '渠道族', subtitle: '同一家上游的多个插件条目归一族共享调度状态（自动判定 · 只读）' },
    groups: { title: '模型网关通道', subtitle: '单账号通道 · 待建 / 待改 / 已存在 · 失效账号引用（只读核对 · 只有「清理多余账号通道」会写网关）' },
    pools: { title: '模型池成员', subtitle: '各模型池的成员与可选账号' },
    tasks: { title: '定时任务', subtitle: '后台各定时任务的运行情况 · 下次预计 = 上次跑完 + 间隔' },
    tasklogs: { title: '定时任务日志', subtitle: '定时任务失败记录 · 落库跨重启可查 · 新的在前' },
    makeup: { title: '每日签到', subtitle: 'Router 全天错峰签到 · 网关主轮与补签轮自动停用' },
    reserve: { title: '保留积分', subtitle: '按渠道每天轮换网关的余额跳过阈值 · 停用只停轮换，网关侧阈值要点「还原网关阈值」才清' },
    makeuplogs: { title: '每日签到日志', subtitle: '今天 Router 签到的逐号明细 · 计划时刻 / 状态 / 已试次数' },
    changes: { title: '变更记录', subtitle: '后台同步事件流水 · 新的在前 · 内存保留最近 20 条' },
    iterlog: { title: '更新日志', subtitle: '每次提交自动叠迭代版本 · 每天 12:00 收录 · 上游有新代码会提示拉取' },
    settings: { title: '服务设置', subtitle: '配置来源 · 数据库状态 · 网关与同步频率' }
};

/**
 * 旧页面 id 的深链兼容：拆分前的「智能评分」#capability 自动落到「排行榜补录」。
 * 命中后 activeView 变成新 id，watch 会把地址栏 hash 一并改写。
 */
const LEGACY_VIEW_IDS = { capability: 'score' };

/**
 * 当前页签：支持地址栏 hash 深链（#requests / #models …）。
 * 面板请求日志页的「路由流水」按钮就是靠它直接打开到请求流水，不用先点侧栏。
 */
function viewFromHash() {
    const raw = String(window.location.hash || '').replace(/^#\/?/, '');
    const key = LEGACY_VIEW_IDS[raw] ?? raw;
    return Object.prototype.hasOwnProperty.call(VIEWS, key) ? key : 'overview';
}

const activeView = ref(viewFromHash());
const gateway = ref({ ok: false, baseUrl: '', lastError: '尚未同步' });
const statusAt = ref(0);
const configSource = ref('mysql');
let timer = null;

// 更新提示：页面加载时记一次版本，之后每 60 秒对后端；版本变了 = 服务已更新，页面该刷新
const iterVersion = ref('');
const pageVersion = ref('');
// 上游检测：其他 clone 部署的实例据此知道该 git pull 了（自己会刷页面，基本看不到这枚提示）
const upstream = ref({ enabled: false, behind: false, upstreamHash: '', checkedAt: 0, lastError: '' });
// 网关版本：读网关自己的软件更新结果；有新版本时顶栏提示，点击去下载页
const gatewayUpdate = ref({
    ok: false,
    hasUpdate: false,
    currentVersion: '',
    latestVersion: '',
    pageUrl: '',
    checkedAt: 0
});
let versionTimer = null;
let upstreamTimer = null;
let gatewayUpdateTimer = null;

/**
 * 版本读数下发给子页面：总览页「渠道概览」标题行要显示路由版本与网关版本，
 * 与顶栏 / 侧栏共用同一次轮询，不额外打接口。
 * key 用 Symbol 描述字符串，子页面 inject 同名即可。
 */
provide('shellVersions', { iterVersion, gatewayUpdate });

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

/**
 * 拉当前迭代版本：首次成功记为页面基准，之后只更新显示值。
 * 后端刚启动、库还没载入时版本为空，等下一轮再记基准，避免误报「有新版本」。
 */
async function loadVersion() {
    try {
        const payload = await fetchIterVersion();
        const latest = String(payload?.version ?? '').trim();
        if (!latest) {
            return;
        }
        iterVersion.value = latest;
        if (!pageVersion.value) {
            pageVersion.value = latest;
        }
    } catch {
        // 版本接口失败不打扰页面，下次轮询再试
    }
}

/** 上游更新检测：失败保持上次结果，不弹误报。 */
async function loadUpstream() {
    try {
        upstream.value = await fetchUpdateCheck();
    } catch {
        // 检测接口失败保持上次结果
    }
}

/** 网关版本：后端读的是网关缓存结果，页面 5 分钟拉一次，失败保持上次值。 */
async function loadGatewayUpdate() {
    try {
        gatewayUpdate.value = await fetchGatewayUpdate();
    } catch {
        // 读不到就保持上次结果，不打扰页面
    }
}

/** 页面加载后服务端叠过版本：前端资源可能还是旧的，提示刷新。 */
const newVersion = computed(() => Boolean(pageVersion.value)
    && Boolean(iterVersion.value)
    && iterVersion.value !== pageVersion.value);

/** 刷新页面（重新拉当前前端资源）。 */
function reloadPage() {
    window.location.reload();
}

onMounted(() => {
    loadShell();
    loadVersion();
    loadUpstream();
    loadGatewayUpdate();
    timer = setInterval(loadShell, 30000);
    versionTimer = setInterval(loadVersion, 60000);
    upstreamTimer = setInterval(loadUpstream, 30 * 60 * 1000);
    gatewayUpdateTimer = setInterval(loadGatewayUpdate, 5 * 60 * 1000);
    window.addEventListener('hashchange', onHashChange);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
    if (versionTimer) {
        clearInterval(versionTimer);
    }
    if (upstreamTimer) {
        clearInterval(upstreamTimer);
    }
    if (gatewayUpdateTimer) {
        clearInterval(gatewayUpdateTimer);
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

/**
 * 主侧栏高亮：普通页精确匹配 id；设置族 / 模型配置中心族页面（含旧深链直进）统一让各入口亮着。
 */
function navActive(id) {
    if (id === 'settings') {
        return SETTING_IDS.has(activeView.value);
    }
    if (id === 'modelstd') {
        return MODEL_STD_IDS.has(activeView.value);
    }
    return activeView.value === id;
}

/** 当前页是否由「设置」页二级导航承载。 */
const isSettingsView = computed(() => SETTING_IDS.has(activeView.value));

/** 当前页是否由「模型配置中心」页二级导航承载。 */
const isModelStdView = computed(() => MODEL_STD_IDS.has(activeView.value));

const viewMeta = computed(() => {
    const meta = VIEW_META[activeView.value] ?? VIEW_META.overview;
    // 换号规则族：总览显示「换号规则」，阶段页显示「换号规则 · 定需求」，不再套「设置 · 」前缀
    if (SW_RULE_IDS.has(activeView.value)) {
        if (activeView.value === 'switching') {
            return { title: meta.title, subtitle: meta.subtitle };
        }
        return { title: `换号规则 · ${meta.title}`, subtitle: meta.subtitle };
    }
    // 设置族页面挂「设置」入口下，标题加前缀体现两级；「服务设置」自身不再套一层
    if (SETTING_IDS.has(activeView.value) && activeView.value !== 'settings') {
        return { title: `设置 · ${meta.title}`, subtitle: meta.subtitle };
    }
    // 模型配置中心族同理，标题带上入口名，切 tab 时知道自己在哪个菜单下
    if (MODEL_STD_IDS.has(activeView.value)) {
        return { title: `模型配置中心 · ${meta.title}`, subtitle: meta.subtitle };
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

/** 脱敏按钮说明：强制模式解释为什么关不掉，普通模式说清当前会遮什么 */
const maskToggleTip = computed(() => {
    if (maskForced) {
        return '地址栏带 mask=1：本次强制隐藏账号标识（截图 / 演示用）。去掉参数并刷新即可恢复。';
    }
    if (maskOn.value) {
        return '当前已隐藏账号名、账号 ID 与 uid（金额照常显示）。点一下恢复真实账号。';
    }
    return '点一下隐藏账号名、账号 ID 与 uid（截图 / 演示前用）。';
});
</script>

<template>
    <n-config-provider :theme-overrides="themeOverrides">
        <n-global-style />
        <div class="shell">
            <aside class="sidebar">
                <div class="brand">
                    <div class="brand-mark">A2</div>
                    <div class="brand-text">
                        <strong>Agent2API-Router</strong>
                        <small>单号路由 · 调度中枢</small>
                    </div>
                </div>
                <nav class="nav">
                    <template v-for="group in NAV_GROUPS" :key="group.title">
                        <div class="nav-section">{{ group.title }}</div>
                        <template v-for="item in group.items" :key="item.id">
                            <!-- 模型评估入口带默认 tab：点进去落在二级导航的第一页 -->
                            <button
                                class="nav-item"
                                :class="{ active: navActive(item.id) }"
                                :title="item.hint"
                                @click="activeView = item.tab || item.id"
                            >
                                <Icon :name="item.icon" />
                                <span class="nav-label">{{ item.label }}</span>
                            </button>
                        </template>
                    </template>
                </nav>
            </aside>
            <main class="main" :class="{ 'main-fit': activeView === 'overview', 'main-tall': FIT_LIST_IDS.has(activeView) }">
                <header class="topbar">
                    <div>
                        <h1>{{ viewMeta.title }}</h1>
                        <p class="sub">{{ viewMeta.subtitle }}</p>
                    </div>
                    <div class="top-actions">
                        <!-- 页面加载后服务端叠过版本：刷新即可拿到新前端 -->
                        <button
                            v-if="newVersion"
                            class="update-chip"
                            title="服务端已叠新版本，刷新页面加载最新前端"
                            @click="reloadPage"
                        >
                            <span class="dot"></span>
                            <span>有新版本 {{ iterVersion }} · 刷新</span>
                        </button>
                        <!-- 上游仓库有新代码：不是刷新能解决的，要去拉代码、构建、重启 -->
                        <button
                            v-if="upstream.behind"
                            class="update-chip warn"
                            title="上游有新代码：git pull → cd web && npm install && npm run build → 重启 Router（详见更新日志页）"
                            @click="activeView = 'iterlog'"
                        >
                            <span class="dot"></span>
                            <span>上游有新代码 · 拉取后重启</span>
                        </button>
                        <!-- 网关有新版本：总览页已由「渠道概览」标题行的版本胶囊常显（含升级入口），
                             这里只给其他页面兜底，避免同一屏出现两枚橙色告警 -->
                        <a
                            v-if="gatewayUpdate.hasUpdate && activeView !== 'overview'"
                            class="update-chip warn"
                            :href="gatewayUpdate.pageUrl || '#'"
                            target="_blank"
                            rel="noopener noreferrer"
                            :title="`网关有新版本 ${gatewayUpdate.latestVersion}（当前 ${gatewayUpdate.currentVersion}）· 点击打开发布页`"
                        >
                            <span class="dot"></span>
                            <span>网关有新版本 {{ gatewayUpdate.latestVersion }}</span>
                        </a>
                        <button
                            class="mask-toggle"
                            :class="{ on: maskOn }"
                            :disabled="maskForced"
                            :title="maskToggleTip"
                            @click="toggleMask"
                        >
                            <Icon :name="maskOn ? 'eye-off' : 'eye'" />
                            <span>{{ maskOn ? '已脱敏' : '脱敏' }}</span>
                        </button>
                        <div class="status-pill" :class="{ bad: configSource !== 'mysql' }">
                            <span :class="configSource === 'mysql' ? 'dot ok' : 'dot err'"></span>
                            <span>{{ configSourceText }}</span>
                        </div>
                        <div class="status-pill" :class="{ bad: !gateway.ok }">
                            <span :class="syncDotClass"></span>
                            <span>{{ statusPillText }}</span>
                        </div>
                        <!-- 右上角仓库入口：网关上游 + 本项目，各开新窗口 -->
                        <a
                            class="repo-link"
                            href="https://github.com/aimod-cc/Agent2API"
                            target="_blank"
                            rel="noopener noreferrer"
                            title="Agent2API 网关仓库（https://github.com/aimod-cc/Agent2API）"
                        >
                            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.012 8.012 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>
                            <span>Agent2API 网关仓库</span>
                        </a>
                        <a
                            class="repo-link"
                            href="https://github.com/huzhw/agent2api-router"
                            target="_blank"
                            rel="noopener noreferrer"
                            title="Agent2API 路由仓库（https://github.com/huzhw/agent2api-router）"
                        >
                            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.012 8.012 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>
                            <span>Agent2API 路由仓库</span>
                        </a>
                    </div>
                </header>
                <div v-if="isSettingsView" class="settings-shell">
                    <aside class="settings-side">
                        <template v-for="section in SETTING_GROUPS" :key="section.key">
                            <div class="settings-group-title">{{ section.label }}</div>
                            <button
                                v-for="item in SETTING_TABS.filter(tab => tab.group === section.key)"
                                :key="item.id"
                                class="settings-btn"
                                :class="{ active: activeView === item.id }"
                                @click="activeView = item.id"
                            >
                                <Icon :name="item.icon" />
                                <span>{{ item.label }}</span>
                            </button>
                        </template>
                    </aside>
                    <div class="settings-body">
                        <component :is="VIEWS[activeView]" />
                    </div>
                </div>
                <!-- 模型评估：与「设置」同形态的第二套菜单（内容区左侧竖排按钮） -->
                <div v-else-if="isModelStdView" class="settings-shell">
                    <aside class="settings-side">
                        <template v-for="section in MODEL_STD_GROUPS" :key="section.key">
                            <div class="settings-group-title">{{ section.label }}</div>
                            <button
                                v-for="item in MODEL_STD_TABS.filter(tab => tab.group === section.key)"
                                :key="item.id"
                                class="settings-btn"
                                :class="{ active: activeView === item.id }"
                                :title="item.hint"
                                @click="activeView = item.id"
                            >
                                <Icon :name="item.icon" />
                                <span>{{ item.label }}</span>
                            </button>
                        </template>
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
