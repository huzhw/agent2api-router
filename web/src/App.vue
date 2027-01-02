<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue';
import { NConfigProvider, NGlobalStyle } from 'naive-ui';
import Icon from './components/Icon.vue';
// 全站唯一的二次确认弹窗（页面通过 confirm.js 的 askConfirm 调起，App 只挂这一个实例）
import ConfirmDialog from './components/ConfirmDialog.vue';
import Overview from './views/Overview.vue';
import Stats from './views/Stats.vue';
import RouterOverview from './views/RouterOverview.vue';
import Live from './views/Live.vue';
import Locks from './views/Locks.vue';
import Vision from './views/Vision.vue';
import Requests from './views/Requests.vue';
import SwitchLog from './views/SwitchLog.vue';
import Accounts from './views/Accounts.vue';
import Limiters from './views/Limiters.vue';
import Models from './views/Models.vue';
import PolicyParams from './views/PolicyParams.vue';
import PolicyTiers from './views/PolicyTiers.vue';
import PolicyModels from './views/PolicyModels.vue';
import ScoreReference from './views/ScoreReference.vue';
import ModelAlias from './views/ModelAlias.vue';
import AiLeaderboard from './views/AiLeaderboard.vue';
import PriceAudit from './views/PriceAudit.vue';
import Ranking from './views/Ranking.vue';
import RouteVerdicts from './views/RouteVerdicts.vue';
import Rules from './views/Rules.vue';
import SwitchRules from './views/switching/SwitchRules.vue';
import SwitchVendorFail from './views/switching/SwitchVendorFail.vue';
import ChannelClients from './views/ChannelClients.vue';
import ChannelFamilies from './views/ChannelFamilies.vue';
import Groups from './views/Groups.vue';
import Pools from './views/Pools.vue';
import Tasks from './views/Tasks.vue';
import AutoChain from './views/AutoChain.vue';
import TaskLogs from './views/TaskLogs.vue';
import Makeup from './views/Makeup.vue';
import MakeupLogs from './views/MakeupLogs.vue';
import CustomCheckin from './views/CustomCheckin.vue';
import CreditDaily from './views/CreditDaily.vue';
import Reserve from './views/Reserve.vue';
import BalancePatrol from './views/BalancePatrol.vue';
import BalanceRange from './views/BalanceRange.vue';
import Changes from './views/Changes.vue';
import IterLog from './views/IterLog.vue';
import Settings from './views/Settings.vue';
import ConfigHistory from './views/ConfigHistory.vue';
import A2aHome from './views/A2aHome.vue';
import AccessRegistry from './views/AccessRegistry.vue';
import AccessGenericHome from './views/AccessGenericHome.vue';
import AccessGenericAccounts from './views/AccessGenericAccounts.vue';
import AccessGenericModels from './views/AccessGenericModels.vue';
import AccessGenericParams from './views/AccessGenericParams.vue';
import AccessTiers from './views/AccessTiers.vue';
import Z2aHome from './views/Z2aHome.vue';
import Z2aAccounts from './views/Z2aAccounts.vue';
import Z2aQuota from './views/Z2aQuota.vue';
import Z2aModels from './views/Z2aModels.vue';
import MagpieChannels from './views/magpie/MagpieChannels.vue';
import MagpiePools from './views/magpie/MagpiePools.vue';
import MagpieFamilies from './views/magpie/MagpieFamilies.vue';
import MagpieChanges from './views/magpie/MagpieChanges.vue';
import SyncConfig from './views/SyncConfig.vue';
import PublicModel from './views/PublicModel.vue';
import RepoLink from './components/RepoLink.vue';
import { fetchAccess, fetchConfig, fetchGatewayUpdate, fetchIterVersion, fetchState, fetchUpdateCheck } from './api.js';
import { repoLinksOf } from './accessRepos.js';
import { ensureChannelMeta } from './composables/useChannelMeta.js';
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
        borderRadius: '10px',
        fontFamily: '"Segoe UI", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif',
        boxShadow1: '0 1px 2px rgba(16, 24, 40, 0.05), 0 6px 16px -12px rgba(30, 41, 89, 0.18)',
        boxShadow2: '0 4px 10px -4px rgba(16, 24, 40, 0.08), 0 16px 32px -20px rgba(30, 41, 89, 0.24)',
        boxShadow3: '0 12px 28px -8px rgba(16, 24, 40, 0.14), 0 32px 64px -32px rgba(30, 41, 89, 0.30)'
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
/**
 * 三块业务（左侧图标栏）：Router 现在同时接两种上游，把导航按业务拆开，
 * 每块只列自己那摊菜单——单栏塞不下 20+ 项，两列才能一眼看全。
 *
 * - route：路由组（Router 本体，跨接入编排）；
 * - agent2api：接入 · Agent2API（多渠道反代网关）；
 * - zcode2api：接入 · zcode2api（单渠道反代）。
 *
 * 页面 id 保持稳定（地址栏 hash 深链靠它），只是换了挂载位置。
 * 这份数组是接口失败时的静态底稿；接口正常时接入块由 /api/router/access 动态生成（见下方 businesses）。
 */
/**
 * 各接入共用的两个页面条目：同一份定义挂到每家接入的菜单里。
 * 页面按 accessId 只看自己那摊（定时任务 / 渠道专属失败都按接入拆开了）。
 */
const ACCESS_TASK_ITEM = {
    id: 'acc-tasks',
    label: '定时任务',
    icon: 'clock',
    hint: '这家接入自己的后台任务：跑没跑、跑到哪一步（路由级任务在路由中心看）'
};
const ACCESS_RULE_ITEM = {
    id: 'acc-rules',
    label: '渠道失败规则',
    icon: 'policy',
    hint: '这家接入的渠道专属失败：怎么认、歇谁、歇多久（通用分级在路由中心「失败重试」看）'
};

const STATIC_BUSINESSES = [
    {
        key: 'route',
        label: '路由组',
        mark: '路',
        hint: 'Router 本体：跨接入选路、锁与冷却、换号、流水与设置',
        groups: [
            {
                title: '运行',
                items: [
                    { id: 'overview', label: '运行监控', icon: 'overview', hint: '实时流量 · 成功率 · 今日趋势 · 换号链路 · 接入健康（默认首页）' },
                    { id: 'live', label: '实时状态', icon: 'pulse', hint: '哪些渠道在干活、哪些号在歇' },
                    { id: 'locks', label: '锁与冷却', icon: 'clock', hint: '被锁的号 / 渠道 / 模型条目：哪类锁、为什么、还剩多久' },
                    { id: 'switchlog', label: '换号监控', icon: 'swap', hint: '每次换号为什么换、换自谁、当时还排过谁（可展开决策快照）' },
                    { id: 'ranking', label: '调度排名', icon: 'stack', hint: '全部渠道×模型的排序键明细与名次（只读）' }
                ]
            },
            {
                title: '任务',
                items: [
                    { id: 'tasks', label: '定时任务', icon: 'clock', hint: '全部后台任务：路由级一块 + 每家接入一块（按接入分组）' },
                    { id: 'tasklogs', label: '任务失败记录', icon: 'list', hint: '定时任务失败记录：落库跨重启可查，可按接入筛选' }
                ]
            },
            {
                title: '模型',
                items: [
                    { id: 'knowledge', label: '模型知识库', icon: 'models', tab: 'tiers', hint: '跨所有接入的公共知识库：规格档位 · 权重来源 · AIHOT模型排行榜 · 能力补录 · 模型归类 · 排行榜补录' }
                ]
            },
            {
                title: '日志',
                items: [
                    { id: 'requests', label: '全局请求流水', icon: 'list', hint: '最近每个请求谁接的、花了多少 token' },
                    { id: 'iterlog', label: '更新日志', icon: 'list', hint: '版本记录来自仓库 CHANGELOG.md · 构建时由 git 提交记录自动生成 · 上游有新代码会提示拉取' }
                ]
            },
            {
                title: '设置',
                items: [
                    { id: 'settings', label: '设置', icon: 'settings', hint: '调度参数 · 调度规则 · 换号规则与失败 · 参考与系统（含接入登记与配置变更历史）' }
                ]
            }
        ]
    },
    {
        key: 'agent2api',
        label: '接入 · Agent2API',
        mark: 'A2',
        hint: '多渠道反代网关：账号 / 模型 / 池组 / 签到都归它管',
        groups: [
            {
                title: '概览',
                items: [
                    // 第一项放账号：进这块接入先看号，不看接入总览（总览仍可由页面头右上角进）
                    { id: 'accounts', label: '账号与余额', icon: 'channels', hint: '各渠道号的余额 / 凭证到期 / 积分到期 / 状态（只读）' },
                    { id: 'limiters', label: '限制器配置', icon: 'policy', hint: '网关条件组与 Router 自有闸判定；右上角「并发上限」「单号日上限」可按需配置' },
                    { id: 'balancerange', label: '余额区间限制', icon: 'sliders', hint: '积分攒到上限才放量、一直用到下限停下攒分（选网关来源配区间 · 不自动改网关限制器）' },
                    { id: 'a2a-overview', label: '运行概览', icon: 'stack', hint: '账号健康 · 今日签到 · 消耗小账 · 渠道概览（都是 Agent2API 自己的）' },
                    { id: 'a2a-stats', label: '统计', icon: 'stack', hint: '按月 × 渠道的消耗统计（调用 / token / 积分 / 折合价值）· Top 报表 · 缓存命中率（只读）' },
                    { id: 'models', label: '模型清单', icon: 'models', hint: '各渠道有哪些模型、启停与计价（只读）' },
                    { id: 'acc-requests', label: '请求日志', icon: 'list', hint: 'Agent2API 自己的请求：谁接的、成没成功、首字与 token（只读）' }
                ]
            },
            {
                title: '模型',
                items: [
                    { id: 'modelstd', label: '模型配置中心', icon: 'policy', tab: 'mapping', hint: '池模型管理（加模型 / 移出）· 模型网关通道 · 模型池成员 · 渠道族' }
                ]
            },
            {
                title: '运营',
                items: [
                    { id: 'makeup', label: '每日签到', icon: 'calendar', hint: 'Router 全天错峰签到；网关主轮与补签轮自动停用' },
                    { id: 'makeuplogs', label: '签到日志', icon: 'list', hint: '今天 Router 签到的逐号明细：计划时刻 / 状态 / 已试 / 本次所得' },
                    { id: 'creditdaily', label: '每日积分', icon: 'stack', hint: '每个号每天多了多少积分、其中多少是签到得的（按天 / 按渠道 / 逐号，只读）' },
                    { id: 'customcheckin', label: '自定义签到', icon: 'calendar', hint: '官方需手动点领的积分：小浣熊每日积分（笔记本 workbuddy2api-hub 过滑块）与 Loomy 每日签到（本机 Python 过极验 V4）；均按网关绑定出口走代理，独立于每日签到' },
                    { id: 'balancepatrol', label: '余额巡检', icon: 'sliders', hint: 'Router 按渠道节拍逐号查余额（发现网关自动查询开着会自动关闭）' },
                    { id: 'reserve', label: '保留积分', icon: 'sliders', hint: '按渠道每天轮换网关的余额跳过阈值，新号自动生效' },
                    { id: 'a2a-auto', label: '自动行为说明', icon: 'flow', hint: 'Router 会自动写网关的几件事：什么条件、禁谁、写哪个接口、当前参数（只读）' },
                    ACCESS_TASK_ITEM,
                    { id: 'changes', label: '网关变更记录', icon: 'list', hint: 'Agent2API 网关同步事件：账号状态变化 / 模型目录同步 / 首次同步' }
                ]
            },
            {
                title: '失败',
                items: [ACCESS_RULE_ITEM]
            }
        ]
    },
    {
        key: 'zcode2api',
        label: '接入 · Zcode2API',
        mark: 'Z2',
        hint: '单渠道反代：只管 ZCode 一家，号池与额度都在它自己的库里',
        groups: [
            {
                title: '概览',
                items: [
                    // 第一项放账号：进这块接入先看号，不看接入总览（总览仍可由页面头右上角进）
                    { id: 'z2a-accounts', label: '账号池', icon: 'channels', hint: '每个号的状态 / 能力 / 冷却 / 额度桶（只读）' },
                    { id: 'z2a-quota', label: '额度明细', icon: 'stack', hint: '按模型汇总剩余 / 已用 / 总量与额度到期（只读）' },
                    { id: 'z2a-tiers', label: '模型档位', icon: 'stack', hint: '每个号池模型落在第几档规格（按能力自动算 · 只读）' },
                    { id: 'z2a-models', label: '模型目录', icon: 'models', hint: '它对外能接的模型与每模型可用号数（只读）' },
                    { id: 'z2a-settings', label: '接入参数', icon: 'settings', hint: '上游 / 连接参数（脱敏）、账号库路径与能力位（只读）' },
                    { id: 'acc-requests', label: '请求日志', icon: 'list', hint: 'Zcode2API 自己的请求：谁接的、成没成功、首字与 token（只读）' }
                ]
            },
            {
                title: '运营',
                items: [ACCESS_TASK_ITEM]
            },
            {
                title: '失败',
                items: [ACCESS_RULE_ITEM]
            }
        ]
    }
];

/**
 * 通用接入模板：没有专属页面的新接入用它（数据来自接入层合并视图）。
 * 加一个网关只要写适配器 + 配置，不用再写前端页面。
 */
const GENERIC_ACCESS_BUSINESS = {
    key: '',
    label: '接入',
    mark: '接',
    hint: '这家接入没有专属页面，这里是通用读数',
    groups: [
        {
            title: '核心运行',
            items: [
                { id: 'acc-accounts', label: '账号与额度', icon: 'channels', hint: '选号顺序 / 活跃号 / 冷却锁号 / 额度桶（只读）' },
                { id: 'acc-balancerange', label: '余额区间限制', icon: 'sliders', hint: '积分攒到上限才放量、一直用到下限停下攒分（按渠道配区间 · Router 侧判定）' }
            ]
        },
        {
            title: '模型与配置',
            items: [
                { id: 'acc-tiers', label: '模型档位', icon: 'stack', hint: '每个池成员落在第几档规格（按能力自动算 · 只读）' },
                { id: 'acc-models', label: '模型目录', icon: 'models', hint: '它对外能接的模型与能力位（可勾选保存启用名单）' },
                { id: 'acc-params', label: '接入参数', icon: 'settings', hint: '上游说明、连接参数（脱敏）与能力位（只读）' }
            ]
        },
        {
            title: '日志',
            items: [
                { id: 'acc-requests', label: '请求日志', icon: 'list', hint: '这家接入自己的请求：谁接的、成没成功、首字与 token（只读）' },
                { id: 'acc-tasklogs', label: '任务失败记录', icon: 'list', hint: '这家接入的定时任务失败记录（只读）' }
            ]
        },
        {
            title: '任务',
            items: [ACCESS_TASK_ITEM]
        },
        {
            title: '失败',
            items: [ACCESS_RULE_ITEM]
        }
    ]
};

/** 固定路由组：Router 本体，菜单分组不随接入接口变化 */
const ROUTE_BUSINESS = STATIC_BUSINESSES[0];

/** Magpie 接入的专属菜单：路由相关的页面与 Agent2API 同款（账号与余额 / 限制器配置 / 模型清单明细） */
const MAGPIE_BUSINESS = {
    key: 'magpie',
    label: '接入 · Magpie',
    mark: 'MP',
    hint: 'Magpie 网关（18794）：账号 / 额度 / 模型按真实账号选路',
    groups: [
        {
            title: '概览',
            items: [
                { id: 'mp-accounts', label: '账号与余额', icon: 'channels', hint: 'Magpie 账号的余额 / 代理 / 状态 / 用量上限 / 积分到期（只读）' },
                { id: 'mp-limiters', label: '限制器配置', icon: 'policy', hint: 'Magpie 账号用量上限（accountCaps / accountWindowCaps）与此刻判定（只读）' },
                { id: 'mp-overview', label: '运行概览', icon: 'stack', hint: '账号健康 · 今日签到 · 消耗小账 · 渠道概览（只读）' },
                { id: 'mp-stats', label: '统计', icon: 'stack', hint: '该接入的 Top 报表与缓存命中率（只读）' },
                { id: 'mp-models', label: '模型清单', icon: 'models', hint: 'Magpie 各渠道模型、启停、能力位与计价（只读）' },
                { id: 'acc-requests', label: '请求日志', icon: 'list', hint: 'Magpie 自己的请求：谁接的、成没成功、首字与 token（只读）' }
            ]
        },
        {
            title: '模型与能力',
            items: [
                { id: 'mp-mapping', label: '模型档位', icon: 'policy', hint: 'Magpie 模型落在第几档规格（按能力自动算 · 只读）' },
                { id: 'mp-channels', label: '模型网关通道', icon: 'groups', hint: 'Magpie 账号 pin / 出站模型前缀（只读）' },
                { id: 'mp-pools', label: '模型池成员', icon: 'stack', hint: 'Router 为 Magpie 造的池成员（模型 × 账号，只读）' },
                { id: 'mp-families', label: '渠道族', icon: 'groups', hint: 'Magpie provider 独立成族（只读）' }
            ]
        },
        {
            title: '运营',
            items: [
                { id: 'mp-makeup', label: '每日签到', icon: 'calendar', hint: 'Magpie 插件自动签到结果（只读）' },
                { id: 'mp-makeuplogs', label: '签到日志', icon: 'list', hint: 'Magpie 插件签到逐渠道记录（只读）' },
                { id: 'mp-balancepatrol', label: '余额巡检', icon: 'sliders', hint: 'Magpie 额度窗口与读取时刻（只读）' },
                { id: 'mp-auto', label: '自动行为说明', icon: 'flow', hint: 'Router 对 Magpie 自动做了什么（零写接入）' },
                ACCESS_TASK_ITEM,
                { id: 'mp-changes', label: '变更记录', icon: 'list', hint: '最近接入快照与同步状态（只读）' },
                { id: 'acc-params', label: '接入参数', icon: 'settings', hint: 'Magpie 网关地址 / provider / 只读配置文件等参数（脱敏）' }
            ]
        },
        {
            title: '失败',
            items: [ACCESS_RULE_ITEM]
        }
    ]
};

/** 接入业务的静态模板：接口成功时按 key 取模板生成，失败时整份回落到 STATIC_BUSINESSES */
const ACCESS_TEMPLATES = {
    agent2api: STATIC_BUSINESSES[1],
    zcode2api: STATIC_BUSINESSES[2],
    magpie: MAGPIE_BUSINESS
};

/** 接入 id → 固定中文名与图标标记（label 不跟接口文案跑） */
const ACCESS_BUSINESS_META = {
    agent2api: { label: '接入 · Agent2API', mark: 'A2' },
    zcode2api: { label: '接入 · Zcode2API', mark: 'Z2' },
    magpie: { label: '接入 · Magpie', mark: 'MP' },
    workbuddy: { label: '接入 · 日报管家', mark: 'RB' },
    workbuddy2api: { label: '接入 · WorkBuddy2API Hub', mark: 'W2' },
    deveco: { label: '接入 · DevEco Code', mark: 'DE' },
    phanthy: { label: '接入 · Phanthy Code', mark: 'PH' }
};

/** 接入接口快照：成功前 / 失败后都为 null，左侧菜单回落静态三块，不能白屏 */
const accessSnapshot = ref(null);

/**
 * 组装一块接入业务：
 * - 有专属模板的（agent2api / zcode2api）用模板 + 固定中文名；
 * - 没专属模板的新接入用通用模板，名字取接口下发的 label（没有就用接入 id）；
 * - hint 带启用状态与健康，图标悬停就能看出这块接入活没活。
 */
function buildAccessBusiness(key, data) {
    const template = ACCESS_TEMPLATES[key] ?? GENERIC_ACCESS_BUSINESS;
    const fixed = ACCESS_BUSINESS_META[key];
    const label = fixed?.label ?? `接入 · ${String(data?.label ?? key)}`;
    const mark = fixed?.mark ?? String(key).slice(0, 2).toUpperCase();
    return {
        ...template,
        key,
        label,
        mark,
        hint: `${accessHintOf(key, data)} · ${template.hint}`,
        groups: template.groups
    };
}

/**
 * 业务栏 hint 里的健康一句话：只描述启用状态与探活结果。
 * 两家有专属读数的老形状（网关探活 / 网关+控制台）照旧；其它接入只认接入层下发的健康与同步错误，
 * 读不到就写「已启用」，不拿未知冒充不通。
 */
function accessHintOf(key, data) {
    // 读数还没到（data 为 null）= 状态未知，不能写成「已停用」—— 那是把未知当结论
    if (!data) {
        return '状态未知（读数还没到）';
    }
    if (data.enabled !== true) {
        return '已停用';
    }
    if (key === 'agent2api') {
        if (data.gatewayOk === true) {
            return '已启用 · 网关正常';
        }
        return '已启用 · 网关不可达';
    }
    if (key === 'zcode2api') {
        const gatewayOk = data.health?.gateway?.ok === true;
        const adminOk = data.health?.admin?.ok === true;
        if (gatewayOk && adminOk) {
            return '已启用 · 网关 / 控制台正常';
        }
        const parts = [];
        if (!gatewayOk) {
            parts.push('网关不通');
        }
        if (!adminOk) {
            parts.push('控制台不通');
        }
        return `已启用 · ${parts.join(' / ')}`;
    }
    if (data.error) {
        return '已启用 · 同步报错';
    }
    if (data.health?.ok === true) {
        return '已启用 · 健康';
    }
    if (Number(data.health?.checkedAt) > 0) {
        return '已启用 · 探活不通';
    }
    return '已启用';
}

/**
 * 左侧业务列表：路由组固定，接入业务按 /api/router/access 返回的 list 动态生成（任意家数）。
 * 接口失败或还没返回时整份回落到静态三块定义（页面 id 与深链全部保留）；
 * 新接入没有专属模板，走通用模板（接入总览 / 账号与额度 / 模型目录 / 接入参数 / 定时任务 / 失败规则）。
 */
const businesses = computed(() => {
    const snapshot = accessSnapshot.value;
    if (!snapshot) {
        return STATIC_BUSINESSES;
    }
    const list = Array.isArray(snapshot.list) ? snapshot.list : [];
    // 停用的接入不进顶部菜单：只留启用中的（重开入口在「接入登记」页，那里列全部接入和开关）。
    // 已停用接入的深链仍可打开，只是不在菜单里占一行。
    const enabledKeys = list.filter(row => row && row.enabled === true).map(row => row.id);
    const keys = list.length > 0 ? enabledKeys : ['agent2api', 'zcode2api'];
    const result = [ROUTE_BUSINESS];
    for (const key of keys) {
        // 两家有具名读数（网关探活 / 控制台探活）优先用；其它接入用 list 行
        const row = list.find(item => item.id === key) ?? null;
        result.push(buildAccessBusiness(key, snapshot[key] ?? row));
    }
    return result;
});

/**
 * 「设置」页二级导航：配置与参考类页面的第二套菜单栏（照 Agent2API 网关设置页形态）。
 * 四段分组：调度参数（可改）→ 调度规则（只读）→ 换号规则与失败 → 参考与系统。
 * 换号规则的六个说明阶段（总览 / 定需求 / 渠道候选 / 挑模型排序 / 定号换号 / 失败重试）
 * 合并成一页「换号规则」，阶段在页内胶囊导航切；六个老 id 仍映射到合并页（带 stage），老深链原样有效。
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
    { id: 'sync', label: '同步与维护', icon: 'clock', group: 'params' },
    { id: 'publicmodel', label: '对外模型', icon: 'models', group: 'params' },
    { id: 'rules', label: '路由规则', icon: 'flow', group: 'rules' },
    { id: 'switching', label: '换号规则', icon: 'policy', group: 'switching' },
    { id: 'sw-vendor-fail', label: '渠道专属失败', icon: 'policy', group: 'switching' },
    { id: 'channelclients', label: '渠道客户端', icon: 'policy', group: 'system' },
    { id: 'access-registry', label: '接入登记', icon: 'channels', group: 'system' },
    { id: 'settings', label: '服务设置', icon: 'settings', group: 'system' },
    { id: 'cfghistory', label: '配置变更历史', icon: 'clock', group: 'system' }
];

/** 换号规则族 id 集合：顶栏标题按「换号规则 · 阶段名」显示，不再套「设置 · 」前缀。 */
const SW_RULE_IDS = new Set(['switching', 'sw-demand', 'sw-channel', 'sw-sort', 'sw-account', 'sw-fail', 'sw-vendor-fail']);

/** 合并进「换号规则」一页的六个阶段 id（不含单独成页的「渠道专属失败」）。 */
const SW_MERGED_IDS = new Set(['switching', 'sw-demand', 'sw-channel', 'sw-sort', 'sw-account', 'sw-fail']);

/** 设置族 id 集合：菜单项 + 换号规则合并页的六个老阶段 id（老深链直进也算设置族）。 */
const SETTING_IDS = new Set([...SETTING_TABS.map((item) => item.id), ...SW_RULE_IDS]);

/**
 * 「模型配置中心」页二级导航（Agent2API 专属）：只留写网关 / 读网关路由组的四页。
 * 公共知识库那几页（规格档位 / 权重来源 / AIHOT 榜 / 能力补录 / 模型归类 / 排行榜补录）
 * 已挪到路由中心的「模型知识库」——它们按裸渠道 id 共享，跨所有接入。
 */
const MODEL_STD_TABS = [
    { id: 'mapping', label: '池模型管理', icon: 'policy', group: 'setting', hint: '设置项：先把模型加进来、定规格档（写网关池成员）' },
    { id: 'groups', label: '模型网关通道', icon: 'groups', group: 'readonly', hint: '只读：网关单号组待建 / 待改 / 失效引用' },
    { id: 'pools', label: '模型池成员', icon: 'stack', group: 'readonly', hint: '只读：各模型池的成员与可选账号' },
    { id: 'channelfamilies', label: '渠道族', icon: 'groups', group: 'readonly', hint: '只读：同家上游的插件条目归族共享调度状态（自动判定）' }
];

/**
 * 「模型知识库」页二级导航（路由中心，跨所有接入）：按裸渠道 id / 模型名共享的知识与配置。
 * 需要设置的排前面，只读查看的排最后。页面 id 不变，老深链（#/vision 等）原样有效。
 */
const KNOWLEDGE_TABS = [
    { id: 'vision', label: '能力补录', icon: 'eye', group: 'setting', hint: '设置项：补视觉 / 上下文 / 工具人工值（跨接入；同名渠道共用一份标注）' },
    { id: 'alias', label: '模型归类', icon: 'policy', group: 'setting', hint: '设置项：渠道 × 模型归到哪个模型家族（跨接入）' },
    { id: 'score', label: '排行榜补录', icon: 'policy', group: 'setting', hint: '设置项：AIHOT 编程分 + 自定义分（按模型，与渠道无关）' },
    { id: 'tiers', label: '规格档位', icon: 'stack', group: 'setting', hint: '设置项：请求按上下文 / 输出规格档从小到大匹配；可增删、改名、调上下文与最大输出，保存写库' },
    { id: 'verdicts', label: '权重来源', icon: 'policy', group: 'readonly', hint: '只读：官转 / 官渠判定核对（跨接入）' },
    { id: 'leaderboard', label: 'AIHOT模型排行榜', icon: 'stack', group: 'readonly', hint: '只读：AIHOT 第三方实测聚合榜 + 官方价格，每天 12:00 同步落库' },
    { id: 'priceaudit', label: '价格诊断', icon: 'policy', group: 'readonly', hint: '只读：账本金额怎么算出来的 · 哪些模型对不上价 · 别名与倍率兜底规则' }
];

/** 二级导航段题：需要设置的排前面，只读查看的排最后。 */
const MODEL_STD_GROUPS = [
    { key: 'setting', label: '需要设置' },
    { key: 'readonly', label: '只读查看' }
];

/** 模型评估族 id 集合：判断当前页是否由「模型配置中心」页二级导航承载。 */
const MODEL_STD_IDS = new Set(MODEL_STD_TABS.map((item) => item.id));

/** 模型知识库族 id 集合：判断当前页是否由「模型知识库」页二级导航承载。 */
const KNOWLEDGE_IDS = new Set(KNOWLEDGE_TABS.map((item) => item.id));

/**
 * 锁一屏的列表页：这些页用「表头吸顶 + 卡片内滚动 + 分页常驻卡片底」，
 * 页面本身不出滚动条（样式见 styles.css 的 .main-tall / .fit-page / .fit-scroll）。
 */
const FIT_LIST_IDS = new Set([
    'tasks', 'acc-tasks', 'requests', 'switchlog', 'ranking', 'locks', 'live', 'changes', 'tasklogs', 'makeuplogs', 'iterlog',
    'acc-tasklogs'
]);

const VIEWS = {
    overview: RouterOverview,
    live: Live,
    locks: Locks,
    vision: Vision,
    requests: Requests,
    'acc-requests': Requests,
    switchlog: SwitchLog,
    accounts: Accounts,
    limiters: Limiters,
    models: Models,
    params: PolicyParams,
    sync: SyncConfig,
    publicmodel: PublicModel,
    tiers: PolicyTiers,
    mapping: PolicyModels,
    score: ScoreReference,
    alias: ModelAlias,
    leaderboard: AiLeaderboard,
    priceaudit: PriceAudit,
    ranking: Ranking,
    verdicts: RouteVerdicts,
    rules: Rules,
    switching: SwitchRules,
    'sw-demand': SwitchRules,
    'sw-channel': SwitchRules,
    'sw-sort': SwitchRules,
    'sw-account': SwitchRules,
    'sw-fail': SwitchRules,
    'sw-vendor-fail': SwitchVendorFail,
    channelclients: ChannelClients,
    channelfamilies: ChannelFamilies,
    groups: Groups,
    pools: Pools,
    tasks: Tasks,
    tasklogs: TaskLogs,
    'a2a-auto': AutoChain,
    makeup: Makeup,
    makeuplogs: MakeupLogs,
    customcheckin: CustomCheckin,
    creditdaily: CreditDaily,
    reserve: Reserve,
    balancepatrol: BalancePatrol,
    balancerange: BalanceRange,
    changes: Changes,
    iterlog: IterLog,
    settings: Settings,
    cfghistory: ConfigHistory,
    'a2a-home': A2aHome,
    'a2a-overview': Overview,
    'a2a-stats': Stats,
    'access-registry': AccessRegistry,
    'acc-home': AccessGenericHome,
    'acc-accounts': AccessGenericAccounts,
    // 各接入自己的余额区间限制（复用 BalanceRange 页，按 accessId 过滤渠道与账号）
    'acc-balancerange': BalanceRange,
    'acc-tiers': AccessTiers,
    'acc-models': AccessGenericModels,
    'acc-params': AccessGenericParams,
    'acc-tasks': Tasks,
    'acc-rules': SwitchVendorFail,
    'acc-tasklogs': TaskLogs,
    // Magpie 专属页：核心运行 / 日志 / 任务与配额三组全部直接复用 Agent2API 同款组件
    'mp-accounts': Accounts,
    'mp-limiters': Limiters,
    'mp-models': Models,
    'mp-mapping': AccessTiers,
    'mp-overview': Overview,
    'mp-stats': Stats,
    'mp-makeup': Makeup,
    'mp-makeuplogs': MakeupLogs,
    'mp-balancepatrol': BalancePatrol,
    'mp-auto': AutoChain,
    'mp-channels': MagpieChannels,
    'mp-pools': MagpiePools,
    'mp-families': MagpieFamilies,
    'mp-changes': MagpieChanges,
    'z2a-home': Z2aHome,
    'z2a-accounts': Z2aAccounts,
    'z2a-quota': Z2aQuota,
    'z2a-tiers': AccessTiers,
    'z2a-models': Z2aModels,
    'z2a-settings': AccessGenericParams
};

/**
 * 各接入共用的页面 id：props 带当前接入 id，页面只看自己那摊。
 * 它们不写进 VIEW_BUSINESS（归属随当前业务走，深链直进时落在当前子系统）。
 */
const GENERIC_ACCESS_VIEW_IDS = new Set([
    'acc-home',
    'acc-accounts',
    'acc-balancerange',
    'acc-tiers',
    'acc-models',
    'acc-params',
    'acc-tasks',
    'acc-rules',
    // 各接入自己的请求日志（复用请求流水页，锁死当前接入）
    'acc-requests',
    // 各接入自己的定时任务失败日志（复用 TaskLogs 页，传 accessId 只看这一家）
    'acc-tasklogs',
    'z2a-tiers',
    // z2a-settings 与 z2a-tiers 一样复用通用组件，但要固定归 Zcode2API（见 VIEW_BUSINESS）
    'z2a-settings'
]);

const VIEW_META = {
    overview: { title: '运行监控', subtitle: '实时流量 · 成功率 · 今日趋势 · 换号链路 · 接入健康（数据来自 Router 自己的运行态与流水）' },
    'a2a-overview': { title: '运行概览', subtitle: 'Agent2API 自己的：账号健康 · 今日签到 · 消耗小账 · 渠道概览' },
    'a2a-stats': { title: '统计', subtitle: '按月 × 渠道的消耗统计：调用 / token / 积分 / 折合价值 · Top 报表 · 缓存命中率（只读）' },
    live: { title: '实时状态', subtitle: '哪些渠道在处理请求 · 哪些账号在暂停' },
    locks: { title: '锁与冷却', subtitle: '被锁的号 / 渠道 / 模型条目：哪类锁、原因推断、解锁倒计时' },
    vision: { title: '能力补录', subtitle: '视觉 / 上下文 / 工具：默认（网关）· 自动（运行时）· 人工（可填）· 结论（跨接入；同名渠道共用一份标注）' },
    requests: { title: '全局请求流水', subtitle: '最近请求明细 · 谁接的活 · 首字多快 · 花了多少 token' },
    switchlog: { title: '换号监控', subtitle: '每次换号的原因与决策快照（候选排序键 + 淘汰原因）' },
    accounts: { title: '账号与余额', subtitle: '按提供商分组的账号与余额（只读快照）' },
    limiters: { title: '限制器配置', subtitle: '账号条件组与此刻判定 · 右上角「并发上限」「单号日上限」可按需配置' },
    models: { title: '模型清单', subtitle: '按渠道分组的模型清单，含启用 / 停用状态' },
    params: { title: '运行参数', subtitle: '同时处理 · 换账号后锁定 · 暂停 · 排队 · 估算与换大规格' },
    sync: { title: '同步与维护', subtitle: '同步周期 · 池自动维护 · 模型清理 · 账本与归档 · 外部并发闸（保存即生效，标「需重启」的除外）' },
    publicmodel: { title: '对外模型', subtitle: '客户端在 /v1/models 看到的那一条 · 名字与广告规格可改 · 选路不看它' },
    tiers: { title: '规格档位', subtitle: '按从小到大排列 · 每次请求优先用第一条够用的规格（跨接入共用一份）' },
    mapping: { title: '池模型管理', subtitle: '加模型 / 移出 / 失效换成 · 最高可服务规格按能力自动算 · 自定义不选就走默认' },
    score: { title: '排行榜补录', subtitle: '权威参考分 = AIHOT 编程分 + 自定义分 · 模型评分 = 自定义 ?? 权威 · 调度器按模型评分挑模型（按模型，跨接入共用）' },
    alias: { title: '模型归类', subtitle: '渠道 × 模型归到哪个模型家族 · 映射优先于知识库识别 · 改归属落草稿保存生效（跨接入；「移出池」只对 Agent2API 的行可用）' },
    ranking: { title: '调度排名', subtitle: '按模型分节的排序键明细 · 尝试顺序（1 起）=渠道内最小启用模型的规格档从小到大，同一渠道所有模型共用一个号（调度器真实选路按本单可服务条目取最小档）；行可展开账号挑选顺序' },
    verdicts: { title: '权重来源', subtitle: '按渠道 × 模型逐条判定官转 / 官渠 · 只列这两类，转售与无法确认不显示（跨接入）' },
    leaderboard: { title: 'AIHOT模型排行榜', subtitle: 'AIHOT 综合 + 编程 / 科研 / 办公 / 知识评分 + 官方价格 · 每天 12:00 同步落库 · 编程分是调度基础分的一档' },
    priceaudit: { title: '价格诊断', subtitle: '账本金额怎么算出来的 · 哪些模型对不上价 · 别名与倍率兜底规则（只读）' },
    rules: { title: '路由规则', subtitle: '先选渠道 → 选账号 → 定规格 → 挑模型' },
    switching: { title: '换号规则', subtitle: '六个说明阶段：总览 · 定需求 · 渠道候选 · 挑模型排序 · 定号换号 · 失败重试' },
    'sw-demand': { title: '定需求', subtitle: '算清上下文与输出，落到哪条规格' },
    'sw-channel': { title: '渠道候选', subtitle: '11 关门禁 + 单号 11 项检查，全过才有票' },
    'sw-sort': { title: '挑模型排序', subtitle: '渠道内挑代表模型，再跨渠道排主次' },
    'sw-account': { title: '定号换号', subtitle: '活跃号直连优先，换号是渠道内的最后手段' },
    'sw-fail': { title: '失败重试', subtitle: '失败分级歇号 / 歇渠道，重试重新选路' },
    'sw-vendor-fail': { title: '渠道专属失败', subtitle: 'LobsterAI / Loomy / Trae / Tabbit / CodeArts：怎么认、歇谁、歇多久' },
    channelclients: { title: '渠道客户端', subtitle: '各中转站官方客户端的 UA 与身份头对照（只读参考）' },
    channelfamilies: { title: '渠道族', subtitle: '同一家上游的多个插件条目归一族共享调度状态（自动判定 · 只读）' },
    groups: { title: '模型网关通道', subtitle: '单账号通道 · 待建 / 待改 / 已存在 · 失效账号引用（只读核对 · 只有「清理多余账号通道」会写网关）' },
    pools: { title: '模型池成员', subtitle: '各模型池的成员与可选账号' },
    tasks: { title: '定时任务', subtitle: '全部后台任务：路由级一块 + 每家接入一块 · 下次预计 = 上次跑完 + 间隔' },
    'a2a-auto': { title: '自动行为说明', subtitle: 'Router 会自动写 Agent2API 网关的几个任务：触发时机 · 判定规则 · 写的接口 · 当前参数 · 最近一次' },
    tasklogs: { title: '任务失败记录', subtitle: '定时任务失败记录 · 落库跨重启可查 · 新的在前 · 可按接入筛选' },
    makeup: { title: '每日签到', subtitle: 'Router 全天错峰签到 · 网关主轮与补签轮自动停用' },
    customcheckin: { title: '自定义签到', subtitle: '官方需手动点领的积分：小浣熊每日积分（workbuddy2api-hub）+ Loomy 每日签到（本机 Python 过极验 V4）· 按网关绑定出口走代理 · 独立于每日签到不占其队列与进度' },
    balancepatrol: { title: '余额巡检', subtitle: 'Router 按渠道节拍逐号查余额 · 网关自动查询开着会被自动关闭（写不掉才暂停）' },
    balancerange: { title: '余额区间限制', subtitle: '积分攒到上限才放量 · 一直用到下限再停下攒分（标记不跨天清零 · Router 只管选路不改网关）' },
    reserve: { title: '保留积分', subtitle: '按渠道每天轮换网关的余额跳过阈值 · 停用只停轮换，网关侧阈值要点「还原网关阈值」才清' },
    makeuplogs: { title: '签到日志', subtitle: '今天 Router 签到的逐号明细 · 计划时刻 / 状态 / 已试次数 / 本次所得积分' },
    creditdaily: { title: '每日积分', subtitle: '每个号每天多了多少积分 · 其中多少是签到得的 · 按天 / 按渠道 / 逐号（只读）' },
    changes: { title: '网关变更记录', subtitle: 'Agent2API 网关同步事件流水 · 新的在前 · 内存保留最近 20 条' },
    iterlog: { title: '更新日志', subtitle: '版本记录来自仓库 CHANGELOG.md · 构建时由 git 提交记录自动生成 · 上游有新代码会提示拉取' },
    settings: { title: '服务设置', subtitle: '配置来源 · 数据库状态 · 网关与同步频率' },
    cfghistory: { title: '配置变更历史', subtitle: '每次保存都留一份快照 · 可整份回滚到任意一版' },
    'a2a-home': { title: '接入总览 · Agent2API', subtitle: '网关是否可达 · 账号 / 渠道 / 模型规模 · 开关' },
    'access-registry': { title: '接入登记', subtitle: '所有接入的类型 / 开关 / 健康 / 规模 / 同步问题 · 加一个新接入的步骤' },
    'acc-home': { title: '接入总览', subtitle: '通用读数：健康 · 规模 · 最近同步 · 开关（这家接入没有专属页面）' },
    'acc-accounts': { title: '账号与额度', subtitle: '通用读数：渠道顺位 / 选号顺序 / 活跃号 / 换号锁 / 冷却锁号 / 余额与按模型额度桶（只读）' },
    'acc-balancerange': { title: '余额区间限制', subtitle: '积分攒到上限才放量 · 一直用到下限再停下攒分（按渠道配区间 · Router 侧判定，无网关阈值）' },
    'acc-tiers': { title: '模型档位', subtitle: '每个池成员落在第几档规格 · 按模型能力自动算（5% 容差）· 只读' },
    'acc-models': { title: '模型目录', subtitle: '通用读数：这家接入对外能接的模型、启停、能力位与计价（可勾选保存启用名单）' },
    'acc-params': { title: '接入参数', subtitle: '上游说明 · 连接参数（脱敏） · 能力位（只读）' },
    'acc-requests': { title: '请求日志', subtitle: '这家接入自己的请求流水：谁接的 · 成没成功 · 首字与 token（只读）' },
    'acc-tasklogs': { title: '任务失败记录', subtitle: '这家接入的定时任务失败记录（只读）' },
    'acc-tasks': { title: '定时任务', subtitle: '这家接入自己的后台任务 · 路由级任务在路由中心看' },
    'acc-rules': { title: '渠道失败规则', subtitle: '这家接入的专属失败规则 + 通用规则：怎么认、歇谁、歇多久' },
    'mp-accounts': { title: '账号与余额', subtitle: 'Magpie 账号与余额：按提供商分组，状态 / 限流 / 代理 / 余额 / 积分到期（只读快照）' },
    'mp-limiters': { title: '限制器配置', subtitle: 'Magpie providers.json 的用量上限（accountCaps / accountWindowCaps）+ 此刻判定（只读）' },
    'mp-models': { title: '模型清单', subtitle: 'Magpie 渠道 × 模型清单：启用 / 停用、能力位、思考档位与计价（只读）' },
    'mp-overview': { title: '运行概览', subtitle: '账号健康 · 今日签到 · 消耗小账 · 渠道概览（Magpie 插件签到结果，只读）' },
    'mp-stats': { title: '统计', subtitle: '该接入的 Top 报表与缓存命中率（只读）' },
    'mp-mapping': { title: '模型档位', subtitle: 'Magpie 模型落在第几档规格 · 按模型能力自动算（只读）' },
    'mp-channels': { title: '模型网关通道', subtitle: 'Magpie 账号 pin 与出站模型前缀（X-Magpie-Account 单号定向，只读）' },
    'mp-pools': { title: '模型池成员', subtitle: 'Router 为 Magpie 造的模型池成员与可路由账号（只读）' },
    'mp-families': { title: '渠道族', subtitle: 'Magpie provider 独立成族（只读）' },
    'mp-makeup': { title: '每日签到', subtitle: 'Magpie 插件自动签到结果（plugin-checkin.json，只读）' },
    'mp-makeuplogs': { title: '签到日志', subtitle: 'Magpie 插件签到逐渠道记录（只读）' },
    'mp-balancepatrol': { title: '余额巡检', subtitle: 'Magpie 额度窗口与读取时刻（只读快照，不驱动 Magpie 查询）' },
    'mp-auto': { title: '自动行为说明', subtitle: 'Router 对 Magpie 自动做了什么（只读同步 + 单号定向，零写接入）' },
    'mp-changes': { title: '变更记录', subtitle: 'Magpie 接入最近快照与同步状态（只读）' },
    'z2a-home': { title: '接入总览 · Zcode2API', subtitle: '18798 / 18799 健康 · 号池 · 按模型额度 · 开关' },
    'z2a-accounts': { title: '账号池 · Zcode2API', subtitle: '每个号的状态 / 能力 / 冷却 / 额度桶（只读）' },
    'z2a-quota': { title: '额度明细 · Zcode2API', subtitle: '按模型汇总剩余 / 已用 / 总量与额度到期（只读）' },
    'z2a-tiers': { title: '模型档位 · Zcode2API', subtitle: '号池模型落在第几档规格 · 按能力自动算（5% 容差）· 只读' },
    'z2a-models': { title: '模型目录 · Zcode2API', subtitle: '它对外能接的模型与每模型可用号数（只读）' },
    'z2a-settings': { title: '接入参数', subtitle: '上游与连接参数（脱敏）、账号库路径与能力位（只读）' }
};

/**
 * 旧页面 id 的深链兼容：拆分前的「智能评分」#capability 自动落到「排行榜补录」。
 * 命中后 activeView 变成新 id，watch 会把地址栏 hash 一并改写。
 */
const LEGACY_VIEW_IDS = { capability: 'score' };

/**
 * 只做入口、自己不渲染页面的菜单项 → 它默认打开的子页 id。
 * 深链直接写成入口 id（#route/knowledge、#agent2api/modelstd）时落到第一个子页。
 */
const ENTRY_TABS = {
    knowledge: 'tiers',
    modelstd: 'mapping'
};

/**
 * 深链里的页面 id → 真正渲染的视图 id。
 * 菜单里有「入口项」自己不渲染页面，靠 tab 指向第一个子页（如 knowledge → tiers、
 * modelstd → mapping）；深链写成这些入口 id 时也要落到子页，不能掉回总览。
 *
 * @param {string} id 深链里的页面 id
 * @returns {string|null} 可渲染的视图 id；不是合法页面返回 null
 */
function resolveViewId(id) {
    const legacy = LEGACY_VIEW_IDS[id] ?? id;
    if (Object.prototype.hasOwnProperty.call(VIEWS, legacy)) {
        return legacy;
    }
    const tab = ENTRY_TABS[legacy];
    if (tab && Object.prototype.hasOwnProperty.call(VIEWS, tab)) {
        return tab;
    }
    return null;
}

/**
 * 当前页签：支持地址栏 hash 深链。
 *
 * 深链写法：`#<业务key>/<页面id>`（例：#workbuddy/acc-models、#agent2api/a2a-home、#route/requests）——
 * 带上业务段，复制地址给别人就是「这家接入的那一页」，不会落到当前业务上。
 * 旧的单段写法（#requests / #acc-models / #sw-fail）继续兼容：业务按页面归属推导，通用页落在当前业务。
 * 面板请求日志页的「路由流水」按钮就是靠它直接打开到请求流水，不用先点侧栏。
 *
 * @returns {{business: string, view: string}} 业务 key（没写就空串）与页面 id
 */
function parseHash() {
    const raw = String(window.location.hash || '').replace(/^#\/?/, '');
    // hash 里可能带查询串（脱敏强制模式 `#/requests?mask=1`，见 mask.js）：路径段只取问号前
    const queryAt = raw.indexOf('?');
    const path = queryAt >= 0 ? raw.slice(0, queryAt) : raw;
    const slash = path.indexOf('/');
    if (slash > 0) {
        const business = path.slice(0, slash);
        const view = resolveViewId(path.slice(slash + 1));
        return { business, view: view ?? 'overview' };
    }
    const view = resolveViewId(path);
    return { business: '', view: view ?? 'overview' };
}

/** 深链里指定的业务：等接入清单拿到后再落（业务块是动态生成的） */
const hashBusiness = ref(parseHash().business);

const activeView = ref(parseHash().view);

/**
 * 页面 props：只有路由中心总览需要回调；各接入共用页面（acc-*）的 accessId 由下面的计算属性现给。
 */
const VIEW_PROPS = {
    /** 路由中心总览的「看这一家」：切到对应子系统 */
    overview: { onOpenAccess: (key) => switchBusiness(key) },
    // 换号规则合并页：六个老 id 都挂同一个组件，靠 stage 决定首屏显示哪个阶段（老深链照旧落对阶段）
    switching: { stage: 'switching' },
    'sw-demand': { stage: 'sw-demand' },
    'sw-channel': { stage: 'sw-channel' },
    'sw-sort': { stage: 'sw-sort' },
    'sw-account': { stage: 'sw-account' },
    'sw-fail': { stage: 'sw-fail' },
    // Magpie 专属页固定看 magpie 接入（不随当前业务切换）
    'mp-accounts': { accessId: 'magpie' },
    'mp-limiters': { accessId: 'magpie' },
    'mp-models': { accessId: 'magpie' },
    'mp-mapping': { accessId: 'magpie' },
    'mp-overview': { accessId: 'magpie' },
    'mp-stats': { accessId: 'magpie' },
    'mp-makeup': { accessId: 'magpie' },
    'mp-makeuplogs': { accessId: 'magpie' },
    'mp-balancepatrol': { accessId: 'magpie' },
    'mp-auto': { accessId: 'magpie' },
    'mp-channels': { accessId: 'magpie' },
    'mp-pools': { accessId: 'magpie' },
    'mp-families': { accessId: 'magpie' },
    'mp-changes': { accessId: 'magpie' }
};

/**
 * 通用接入页要看的接入 id：当前业务就是某家接入时用它；
 * 深链直进（#/acc-tasks）落在路由中心时退回第一家接入，不把「路由中心」当接入传下去。
 */
function genericAccessId() {
    const key = activeBusinessKey.value;
    if (key && key !== 'route') {
        return key;
    }
    // 业务还没切过去（接入清单没到）时：深链里指定的业务优先，别先按「第一家接入」算一遍
    const wanted = hashBusiness.value;
    if (wanted && wanted !== 'route') {
        return wanted;
    }
    const first = businesses.value.find(item => item.key !== 'route');
    if (first) {
        return first.key;
    }
    return 'agent2api';
}

const activeViewProps = computed(() => {
    if (GENERIC_ACCESS_VIEW_IDS.has(activeView.value)) {
        return { accessId: genericAccessId() };
    }
    return VIEW_PROPS[activeView.value] ?? {};
});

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
        // 后端固定会回 gateway 读数；缺字段时按「不可达」记，不拿旧值冒充在线
        gateway.value = state?.gateway ?? { ok: false, baseUrl: '', lastError: '读数里没有 gateway 字段' };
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
 * 拉接入快照：左侧业务栏据此生成，接入块 hint 带启用状态与健康。
 * 失败回落到静态三块定义（不是白屏）；与网关状态同一轮 30 秒刷新。
 */
async function loadAccess() {
    try {
        accessSnapshot.value = await fetchAccess();
    } catch {
        accessSnapshot.value = null;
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

/**
 * 另开监控大屏窗口：大屏是独立页 `/screen.html`（第二入口，不加载 App.vue、不进菜单）。
 * 用 window.open 而不是改当前页地址 —— 大屏是挂墙看的，管理台这一页要留着继续用。
 * 必须在点击回调里同步调用，否则浏览器按弹窗拦截。
 */
function openBigScreen() {
    window.open('/screen.html', '_blank', 'noopener');
}

/**
 * 另开链路大屏窗口：只放实时链路与可用渠道，点击链路看当日全部换号明细。
 * 与监控大屏一样是独立页 `/chain-screen.html`，不进菜单。
 */
function openChainScreen() {
    window.open('/chain-screen.html', '_blank', 'noopener');
}

/**
 * 网关发布页地址：只放行 http(s)。
 * pageUrl 来自网关自己的更新接口（/api/update/status），不是用户输入；但万一上游回
 * `javascript:` 之类协议，拼进 href 就成了脚本执行面 —— 这里按白名单挡掉，退回 `#`。
 */
const gatewayUpdateHref = computed(() => {
    const text = String(gatewayUpdate.value.pageUrl ?? '').trim();
    if (!text) {
        return '#';
    }
    if (!/^https?:\/\//i.test(text)) {
        return '#';
    }
    return text;
});

onMounted(() => {
    // 外壳先把共享渠道 / 接入元信息拉起来：深链直进某一页时，页面里的接入显示名才不会回落成接入 id
    ensureChannelMeta();
    loadShell();
    loadAccess();
    loadVersion();
    loadUpstream();
    loadGatewayUpdate();
    timer = setInterval(() => {
        loadShell();
        loadAccess();
    }, 30000);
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

/**
 * 深链指定的业务（#workbuddy/acc-models）：业务块按接入清单动态生成，
 * 清单没到时这一家可能还不存在 —— 等清单到了再落，别在启动时把它判成未知。
 */
watch(businesses, (list) => {
    const wanted = hashBusiness.value;
    if (wanted && list.some(item => item.key === wanted) && activeBusinessKey.value !== wanted) {
        activeBusinessKey.value = wanted;
    }
});

function onHashChange() {
    const { business, view } = parseHash();
    if (view !== activeView.value) {
        activeView.value = view;
    }
    // 深链意图以地址栏为准：有业务段就记下来（通用页 genericAccessId 靠它落对家），
    // 没有业务段必须清空 —— 否则「先深链进过某接入，再手动改地址回无业务段页面」
    // 会让 30 秒后的菜单刷新按旧意图把人拽回那家接入。
    hashBusiness.value = business;
    if (business && businesses.value.some(item => item.key === business)) {
        activeBusinessKey.value = business;
    }
}

/** 切换业务：落到该业务第一个页面（设置 / 模型知识库这类多子页入口落到第一子页） */
function switchBusiness(key) {
    const business = businesses.value.find(item => item.key === key);
    const firstId = navCommonOf(key)[0]?.ids?.[0];
    const first = ITEM_BY_ID.value.get(firstId) ?? business?.groups?.[0]?.items?.[0];
    activeBusinessKey.value = key;
    // 手动点顶部子系统 = 旧深链意图已消费，清掉：否则 30 秒后的菜单刷新
    // （watch businesses）会按旧意图把用户刚切过去的业务拉回深链那家
    hashBusiness.value = '';
    if (first) {
        activeView.value = first.tab || first.id;
    }
}

/**
 * 主侧栏高亮：普通页精确匹配 id；设置族 / 模型配置中心族 / 模型知识库族页面（含旧深链直进）统一让各入口亮着。
 */
function navActive(id) {
    if (id === 'settings') {
        return SETTING_IDS.has(activeView.value);
    }
    if (id === 'modelstd') {
        return MODEL_STD_IDS.has(activeView.value);
    }
    if (id === 'knowledge') {
        return KNOWLEDGE_IDS.has(activeView.value);
    }
    return activeView.value === id;
}

/** 当前页是否由「设置」页二级导航承载。 */
const isSettingsView = computed(() => SETTING_IDS.has(activeView.value));

/** 当前页是否由「模型配置中心」页二级导航承载。 */
const isModelStdView = computed(() => MODEL_STD_IDS.has(activeView.value));

/**
 * 当前业务的 key：由 activeView 归属推导。
 * 深链直进（#sw-fail 等）也能落在正确业务上，不需要用户先点图标。
 */
const VIEW_BUSINESS = new Map();
for (const business of STATIC_BUSINESSES) {
    for (const group of business.groups) {
        for (const item of group.items) {
            VIEW_BUSINESS.set(item.id, business.key);
        }
    }
}
// 设置族与模型知识库族全部归路由组；模型配置中心族归 Agent2API 接入
for (const tab of SETTING_TABS) {
    VIEW_BUSINESS.set(tab.id, 'route');
}
// 换号规则合并页的六个老阶段 id 也归路由组（深链直进时业务落对）
for (const id of SW_RULE_IDS) {
    VIEW_BUSINESS.set(id, 'route');
}
for (const tab of KNOWLEDGE_TABS) {
    VIEW_BUSINESS.set(tab.id, 'route');
}
for (const tab of MODEL_STD_TABS) {
    VIEW_BUSINESS.set(tab.id, 'agent2api');
}
// 各接入共用页面不写死归属：落在当前业务上（props 里现给接入 id）
for (const id of GENERIC_ACCESS_VIEW_IDS) {
    VIEW_BUSINESS.delete(id);
}
// 接入总览不在左栏了，旧深链（#agent2api/a2a-home、#zcode2api/z2a-home）仍要落到正确子系统。
// acc-home 是通用页，归属随当前业务走（上面已删掉，与其它 acc-* 一致）。
VIEW_BUSINESS.set('a2a-home', 'agent2api');
VIEW_BUSINESS.set('z2a-home', 'zcode2api');
// z2a-tiers / z2a-settings 走通用组件但要固定归 Zcode2API（acc-* 才是随当前业务走）
VIEW_BUSINESS.set('z2a-tiers', 'zcode2api');
VIEW_BUSINESS.set('z2a-settings', 'zcode2api');
// Magpie 专属页固定归 Magpie 子系统（深链直进也落对）
for (const id of ['mp-accounts', 'mp-limiters', 'mp-models', 'mp-mapping', 'mp-overview', 'mp-stats', 'mp-makeup', 'mp-makeuplogs', 'mp-balancepatrol', 'mp-auto', 'mp-channels', 'mp-pools', 'mp-families', 'mp-changes']) {
    VIEW_BUSINESS.set(id, 'magpie');
}

/**
 * 三套菜单：
 * 1) 顶部：子系统（路由中心 / 各接入，按 /api/router/access 动态生成）；
 * 2) 最左：常用页面，常显；
 * 3) 第三套：左栏底部族入口（NAV_SUBMENUS，如「运行与模型」「模型池配置」「策略与设置」），点族入口进族，子页在内容区导航卡片里切换。
 */
const NAV_COMMON = {
    route: [
        { title: '核心运行', ids: ['overview', 'live', 'locks', 'switchlog', 'ranking'] },
        { title: '任务', ids: ['tasks', 'tasklogs'] },
        { title: '日志', ids: ['requests', 'iterlog'] }
        // 「模型知识库」「策略与设置」子页多，保留在底部族入口（NAV_SUBMENUS.route）承载，不重复铺到常显区
    ],
    agent2api: [
        // 账号放第一项：进这块接入先看号（接入总览仍保留页面与深链，页面头右上角可进）
        // 左栏只常显账号/限制与签到高频 6 页，其余收进下方 NAV_SUBMENUS.agent2api 族入口，页面 id 与深链不变
        { title: '核心运行', ids: ['accounts', 'limiters', 'balancerange'] },
        { title: '签到与巡检', ids: ['makeup', 'customcheckin', 'balancepatrol'] }
        // 保留积分（reserve）功能已停用，左栏不展示；页面、接口与 #/reserve 深链都保留
    ],
    zcode2api: [
        { title: '核心运行', ids: ['z2a-accounts', 'z2a-quota', 'z2a-tiers', 'z2a-models', 'z2a-settings'] },
        { title: '日志', ids: ['acc-requests'] },
        { title: '任务', ids: ['acc-tasks'] },
        { title: '失败', ids: ['acc-rules'] }
    ],
    magpie: [
        { title: '核心运行', ids: ['mp-accounts', 'mp-limiters', 'mp-overview', 'mp-stats', 'mp-models'] },
        { title: '签到与巡检', ids: ['mp-makeup', 'mp-makeuplogs', 'mp-balancepatrol'] },
        { title: '日志', ids: ['acc-requests', 'mp-changes'] },
        { title: '任务与规则', ids: ['acc-tasks', 'mp-auto', 'acc-rules'] }
    ]
};

/** 没有专属菜单的接入用这份通用常用页（与 GENERIC_ACCESS_BUSINESS 的页面 id 对应） */
const GENERIC_NAV_COMMON = [
    { title: '核心运行', ids: ['acc-accounts', 'acc-balancerange'] },
    { title: '模型与配置', ids: ['acc-tiers', 'acc-models', 'acc-params'] },
    { title: '日志', ids: ['acc-requests'] },
    { title: '任务', ids: ['acc-tasks', 'acc-tasklogs'] },
    { title: '失败', ids: ['acc-rules'] }
];

/** 取某块业务的常用页分组：有专属定义用专属的，没有就用通用那份 */
function navCommonOf(key) {
    if (NAV_COMMON[key]) {
        return NAV_COMMON[key];
    }
    if (key === 'route') {
        return [];
    }
    return GENERIC_NAV_COMMON;
}

const NAV_SUBMENUS = {
    route: [
        {
            key: 'knowledge',
            label: '模型知识库',
            icon: 'models',
            ids: KNOWLEDGE_TABS.map(tab => tab.id),
            groups: MODEL_STD_GROUPS.map(group => ({
                title: group.label,
                ids: KNOWLEDGE_TABS.filter(tab => tab.group === group.key).map(tab => tab.id)
            }))
        },
        {
            key: 'settings',
            label: '策略与设置',
            icon: 'settings',
            ids: SETTING_TABS.map(tab => tab.id),
            groups: SETTING_GROUPS.map(group => ({
                title: group.label,
                ids: SETTING_TABS.filter(tab => tab.group === group.key).map(tab => tab.id)
            }))
        }
    ],
    agent2api: [
        {
            key: 'overview-models',
            label: '运行与模型',
            icon: 'stack',
            ids: ['a2a-overview', 'a2a-stats', 'models']
        },
        {
            key: 'logs',
            label: '日志与记录',
            icon: 'list',
            ids: ['acc-requests', 'makeuplogs', 'changes']
        },
        {
            key: 'tasks-rules',
            label: '任务与规则',
            icon: 'clock',
            ids: ['acc-tasks', 'a2a-auto', 'acc-rules']
        },
        {
            key: 'models',
            label: '模型池配置',
            icon: 'models',
            ids: MODEL_STD_TABS.map(tab => tab.id),
            groups: MODEL_STD_GROUPS.map(group => ({
                title: group.label,
                ids: MODEL_STD_TABS.filter(tab => tab.group === group.key).map(tab => tab.id)
            }))
        }
    ],
    zcode2api: [],
    magpie: [
        {
            key: 'models',
            label: '模型池配置',
            icon: 'models',
            ids: ['mp-mapping', 'mp-channels', 'mp-pools', 'mp-families'],
            groups: [{ title: '模型配置', ids: ['mp-mapping', 'mp-channels', 'mp-pools', 'mp-families'] }]
        }
    ]
};

const activeBusinessKey = ref(VIEW_BUSINESS.get(activeView.value) ?? 'route');

// 页签 ⇄ 地址栏 hash 双向同步：点侧栏换 hash。
// 用 replaceState 而不是 pushState：换页不进历史栈，浏览器后退键不会把人一路拽回旧页。
// （必须放在 activeBusinessKey 声明之后：watch 的来源在注册时就会求值，早于声明会 TDZ 白屏）
watch([activeView, activeBusinessKey], ([view, business]) => {
    // 保留 hash 上的查询串（强制脱敏 ?mask=1）：地址复制给别人也要带得上
    const current = String(window.location.hash || '');
    const queryAt = current.indexOf('?');
    const query = queryAt >= 0 ? current.slice(queryAt) : '';
    const next = `#${business}/${view}${query}`;
    if (current !== next) {
        history.replaceState(null, '', next);
    }
});
const activeBusiness = computed(() => businesses.value.find(item => item.key === activeBusinessKey.value) ?? businesses.value[0]);

/**
 * 各接入「接入总览」页的 id：菜单里不再展示（进接入先看账号），页面与深链都保留，
 * 页面头右上角给一个兜底入口 —— 那里放着接入启停开关，不能彻底找不着。
 * 路由中心没有接入总览，返回 null 不显示。
 */
const ACCESS_OVERVIEW_VIEWS = {
    agent2api: 'a2a-home',
    zcode2api: 'z2a-home',
    magpie: 'acc-home',
    workbuddy: 'acc-home'
};

/** 当前业务要不要显示「接入总览」入口：只在接入业务下显示，且当前页不是它自己 */
const overviewJump = computed(() => {
    const key = activeBusinessKey.value;
    if (!key || key === 'route') {
        return null;
    }
    const id = ACCESS_OVERVIEW_VIEWS[key];
    if (!id || activeView.value === id) {
        return null;
    }
    return { id, label: '接入总览' };
});

/** 页面 id → 菜单项：业务模板 + 设置 / 模型配置中心子页都收进来 */
const ITEM_BY_ID = computed(() => {
    const map = new Map();
    for (const business of businesses.value) {
        for (const group of business.groups ?? []) {
            for (const item of group.items ?? []) {
                map.set(item.id, item);
            }
        }
    }
    for (const tab of SETTING_TABS) {
        map.set(tab.id, tab);
    }
    for (const tab of MODEL_STD_TABS) {
        map.set(tab.id, tab);
    }
    for (const tab of KNOWLEDGE_TABS) {
        map.set(tab.id, tab);
    }
    return map;
});

/** 第二套菜单：当前业务的常用项，常显不折叠（没专属定义的接入用通用那份） */
const commonGroups = computed(() => {
    const groups = navCommonOf(activeBusinessKey.value);
    return groups.map(group => ({
        title: group.title,
        items: group.ids.map(id => ITEM_BY_ID.value.get(id)).filter(Boolean)
    }));
});

/** 第三套菜单的入口（族入口：策略与设置 / 日志与诊断 / 模型与能力 / 运行日志） */
const submenuEntries = computed(() => NAV_SUBMENUS[activeBusinessKey.value] ?? []);

/** 当前页属于哪个族：属于某个族时，内容区左侧出这张族的导航卡片（照网关设置页的「设置导航」）。 */
const areaMenu = computed(() => {
    const byIds = submenuEntries.value.find(menu => (menu.ids ?? []).includes(activeView.value));
    if (byIds) {
        return byIds;
    }
    // 换号规则合并页的六个老阶段 id 不在菜单项里（菜单只留一条），但仍属「策略与设置」族
    if (SW_RULE_IDS.has(activeView.value)) {
        return submenuEntries.value.find(menu => menu.key === 'settings') ?? null;
    }
    return null;
});

/** 族导航卡片里的页面：有 groups 的按分组显示，没有的平铺 */
const areaGroups = computed(() => {
    const menu = areaMenu.value;
    if (!menu) {
        return [];
    }
    if (Array.isArray(menu.groups)) {
        return menu.groups.map(group => ({
            title: group.title,
            items: group.ids.map(id => ITEM_BY_ID.value.get(id)).filter(Boolean)
        }));
    }
    return [{ title: '', items: (menu.ids ?? []).map(id => ITEM_BY_ID.value.get(id)).filter(Boolean) }];
});

/** 卡片头右侧的规模读数：「4 个分组 · 11 项」/「2 项」。 */
const areaMeta = computed(() => {
    const menu = areaMenu.value;
    if (!menu) {
        return '';
    }
    const total = (menu.ids ?? []).length;
    const groups = Array.isArray(menu.groups) ? menu.groups : [];
    if (groups.length > 0) {
        return `${groups.length} 个分组 · ${total} 项`;
    }
    return `${total} 项`;
});

/** 卡片导航的搜索词：纯前端过滤页面名，不发请求；换族时清空。 */
const areaKeyword = ref('');
watch(() => areaMenu.value?.key ?? '', () => {
    areaKeyword.value = '';
});

/** 搜索后的分组：页面名 / 页面 id 命中才留，空组整组去掉。 */
const visibleAreaGroups = computed(() => {
    const kw = areaKeyword.value.trim().toLowerCase();
    if (!kw) {
        return areaGroups.value;
    }
    return areaGroups.value
        .map(group => ({
            title: group.title,
            items: group.items.filter(item => `${item.label} ${item.id}`.toLowerCase().includes(kw))
        }))
        .filter(group => group.items.length > 0);
});

/** 族导航卡片里的页面是否激活：合并页的六个阶段 id 都算「换号规则」这一项。 */
function areaItemActive(id) {
    if (id === 'switching') {
        return SW_MERGED_IDS.has(activeView.value);
    }
    return activeView.value === id;
}

/** 分组色点：按分组顺序取固定色（蓝 / 绿 / 紫 / 橙 / 红 / 灰），同一位永远同色。 */
const GROUP_DOT_COLORS = ['#3b82f6', '#22c55e', '#8b5cf6', '#f59e0b', '#ef4444', '#64748b'];
function groupDotColor(index) {
    return GROUP_DOT_COLORS[index % GROUP_DOT_COLORS.length];
}

/**
 * 面包屑第二段：当前页属于某个族时显示族名（策略与设置 / 模型知识库 / 模型池配置），
 * 否则显示常用分区名。
 */
const activeCommonGroup = computed(() => {
    for (const group of commonGroups.value) {
        if (group.items.some(item => navActive(item.id))) {
            return group;
        }
    }
    return commonGroups.value[0] ?? null;
});
const activeSectionTitle = computed(() => areaMenu.value?.label ?? activeCommonGroup.value?.title ?? '运行');

const navOpen = ref(false);

/**
 * 内容区滚动容器：切页时把滚动位置复位到顶部。
 * 不复位的话，从一屏长表格切到另一页会停在半截（新页内容从中间开始显示），
 * 看着像「页面丢了上半部分」。
 */
const mainBody = ref(null);

watch(activeView, async () => {
    await nextTick();
    const node = mainBody.value;
    if (node && typeof node.scrollTo === 'function') {
        node.scrollTo({ top: 0 });
    }
});

// 页面切走时同步业务；族导航卡片不靠状态开关 —— 当前页属于哪个族，卡片就自动出哪张
watch(activeView, (view) => {
    // 地址栏带了业务段（#agent2api/accounts）时以地址栏为准，不再按页面 id 反查业务：
    // 同一个页面 id 可能挂在多家业务下（共用页、跨业务入口），反查会把用户从深链指定的那家
    // 拉回另一家 —— 表现为「过一会自己跳到别的子系统」。
    const wanted = hashBusiness.value;
    if (wanted && businesses.value.some(item => item.key === wanted)) {
        return;
    }
    const business = VIEW_BUSINESS.get(view);
    if (business) {
        activeBusinessKey.value = business;
    }
}, { immediate: true });

/** 点常用页（窄屏导航是抽屉：选完就收起来，别挡着页面） */
function selectPage(item) {
    activeView.value = item.tab || item.id;
    navOpen.value = false;
}

/** 点族入口：直接进这一族的第一个页面（子页在内容区左侧的导航卡片里切） */
function openArea(menu) {
    const first = (menu.ids ?? [])[0];
    if (first) {
        activeView.value = first;
    }
    navOpen.value = false;
}

/** 族入口是否处于激活态：当前页在不在这一族里（换号规则老阶段 id 也算「策略与设置」一族） */
function isAreaActive(menu) {
    if ((menu.ids ?? []).includes(activeView.value)) {
        return true;
    }
    if (menu.key === 'settings' && SW_RULE_IDS.has(activeView.value)) {
        return true;
    }
    return false;
}

/** 顶部业务标签的短名：左右两列已经写明「接入 · 某某」，顶部只留业务名 */
function topLabelOf(business) {
    if (business.key === 'route') {
        return '路由中心';
    }
    if (business.key === 'agent2api') {
        return 'Agent2API';
    }
    if (business.key === 'zcode2api') {
        return 'Zcode2API';
    }
    // 没登记固定短名的接入：去掉「接入 · 」前缀直接用业务名
    return String(business.label ?? business.key).replace(/^接入 · /, '');
}

/** 顶部仓库入口跟着当前业务走：每家接入挂自己的上游仓库 + Router 仓库（清单见 accessRepos.js） */
const repoLinks = computed(() => repoLinksOf(activeBusinessKey.value));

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
    // 各接入共用页面：标题带上接入名，切子系统时一眼知道看的是哪一家
    if (GENERIC_ACCESS_VIEW_IDS.has(activeView.value)) {
        return { title: `${topLabelOf(activeBusiness.value)} · ${meta.title}`, subtitle: meta.subtitle };
    }
    // 模型知识库族同理带上入口名，切 tab 时知道自己在哪个菜单下
    if (KNOWLEDGE_IDS.has(activeView.value)) {
        return { title: `模型知识库 · ${meta.title}`, subtitle: meta.subtitle };
    }
    // 模型配置中心族同理
    if (MODEL_STD_IDS.has(activeView.value)) {
        return { title: `模型配置中心 · ${meta.title}`, subtitle: meta.subtitle };
    }
    return meta;
});

const configSourceText = computed(() => (configSource.value === 'mysql' ? '配置：数据库' : '配置：本地文件'));

/**
 * 当前业务对应的接入读数（路由中心没有接入行）：
 * 两家有具名读数（网关探活 / 网关+控制台探活）优先用；其它接入用 list 行。
 */
const activeAccessRow = computed(() => {
    const key = activeBusinessKey.value;
    if (key === 'route') {
        return null;
    }
    const snapshot = accessSnapshot.value;
    if (!snapshot) {
        return null;
    }
    if (snapshot[key]) {
        return snapshot[key];
    }
    const list = Array.isArray(snapshot.list) ? snapshot.list : [];
    return list.find(item => item.id === key) ?? null;
});

/**
 * 左下角的上游状态：按业务说各自的上游 ——
 * 路由中心看 Agent2API 网关探活；各接入看自己的健康读数（读不到就写「状态未知」，不冒充在线）。
 */
const statusText = computed(() => {
    const key = activeBusinessKey.value;
    // 路由中心 / Agent2API：网关在不在不影响 Router 自己跑不跑，这里只说 Router 自己的状态与读数时刻
    if (key === 'route' || key === 'agent2api') {
        return `Router 运行中 · ${fmtClock(statusAt.value)}`;
    }
    const row = activeAccessRow.value;
    if (key === 'zcode2api') {
        if (row?.enabled !== true) {
            return 'Zcode2API 已停用';
        }
        const gatewayOk = row?.health?.gateway?.ok === true;
        const adminOk = row?.health?.admin?.ok === true;
        if (gatewayOk && adminOk) {
            return 'Zcode2API 网关 / 控制台在线';
        }
        if (!gatewayOk) {
            return 'Zcode2API 网关离线';
        }
        return 'Zcode2API 控制台离线';
    }
    const name = topLabelOf(activeBusiness.value);
    if (!row) {
        return `${name} 状态未知`;
    }
    if (row.enabled !== true) {
        return `${name} 已停用`;
    }
    if (row.error) {
        return `${name} 同步报错`;
    }
    if (row.health?.ok === true) {
        return `${name} 在线`;
    }
    if (Number(row.health?.checkedAt) > 0) {
        return `${name} 离线`;
    }
    return `${name} 状态未知`;
});

/** 状态点配色：在线绿、离线红；读不到 / 未知不套类（默认灰），不拿未知冒充在线也不冒充离线。 */
const statusDotClass = computed(() => {
    const key = activeBusinessKey.value;
    // 路由中心 / Agent2API：页面本身就是 Router 在服务，不拿网关探活当自己的健康
    if (key === 'route' || key === 'agent2api') {
        return 'ok';
    }
    const row = activeAccessRow.value;
    if (key === 'zcode2api') {
        const online = row?.enabled === true
            && row?.health?.gateway?.ok === true
            && row?.health?.admin?.ok === true;
        if (online) {
            return 'ok';
        }
        return 'err';
    }
    if (!row || row.enabled !== true) {
        return '';
    }
    if (row.error) {
        return 'err';
    }
    if (row.health?.ok === true) {
        return 'ok';
    }
    if (Number(row.health?.checkedAt) > 0) {
        return 'err';
    }
    return '';
});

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
        <div class="app-shell">
            <header class="apptop">
                <button class="apptop-menu" type="button" title="展开导航" @click="navOpen = !navOpen">☰</button>
                <div class="apptop-brand">
                    <span class="apptop-mark">A2</span>
                    <div class="apptop-brand-text">
                        <strong>Router</strong>
                        <small>多接入调度中枢</small>
                    </div>
                </div>
                <nav class="apptop-tabs">
                    <button
                        v-for="business in businesses"
                        :key="business.key"
                        class="apptop-tab"
                        :class="{ active: activeBusinessKey === business.key }"
                        :title="business.hint"
                        @click="switchBusiness(business.key)"
                    >
                        {{ topLabelOf(business) }}
                    </button>
                </nav>
                <div class="apptop-status">
                    <!-- 脱敏开关放全局顶栏右上角：任何页面都能一眼看到、一键切换 -->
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
                </div>
            </header>
            <div class="app-body">
                <aside class="sidenav" :class="{ open: navOpen }">
                    <template v-for="group in commonGroups" :key="group.title">
                        <div class="sidenav-group">{{ group.title }}</div>
                        <button
                            v-for="item in group.items"
                            :key="item.id"
                            class="sidenav-item"
                            :class="{ active: navActive(item.id) }"
                            :title="item.hint"
                            @click="selectPage(item)"
                        >
                            <Icon :name="item.icon" />
                            <span class="sidenav-label">{{ item.label }}</span>
                        </button>
                    </template>
                    <div v-if="submenuEntries.length > 0" class="sidenav-divider"></div>
                    <button
                        v-for="menu in submenuEntries"
                        :key="menu.key"
                        class="sidenav-item sidenav-more"
                        :class="{ active: isAreaActive(menu) }"
                        :title="menu.label"
                        @click="openArea(menu)"
                    >
                        <Icon v-if="menu.icon" :name="menu.icon" />
                        <span class="sidenav-label">{{ menu.label }}</span>
                        <span class="sidenav-count">{{ menu.ids.length }}</span>
                    </button>
                    <!-- 左下角：仓库入口（跟当前业务走）+ 上游网关状态（按业务区分） -->
                    <div class="sidenav-foot">
                        <RepoLink
                            v-for="repo in repoLinks"
                            :key="repo.url"
                            class="sidenav-foot-link"
                            :label="repo.label"
                            :url="repo.url"
                        />
                        <div class="sidenav-foot-status">
                            <i class="sidenav-foot-dot" :class="statusDotClass"></i>
                            <span>{{ statusText }}</span>
                        </div>
                        <div class="sidenav-foot-config">{{ configSourceText }}</div>
                    </div>
                </aside>
                <main class="main" :class="{ 'main-fit': activeView === 'overview' || activeView === 'a2a-overview', 'main-tall': FIT_LIST_IDS.has(activeView) }">
                <div class="main-page">
                <header class="topbar">
                    <!-- 页面头压成一行：面包屑 · 标题 · 说明（说明过长省略，悬停看全文） -->
                    <div>
                        <div class="page-crumb" :title="`${activeBusiness.label} / ${activeSectionTitle}`">
                            {{ activeBusiness.label }} <span>/</span> {{ activeSectionTitle }}
                        </div>
                        <h1>{{ viewMeta.title }}</h1>
                        <p class="sub" :title="viewMeta.subtitle">{{ viewMeta.subtitle }}</p>
                    </div>
                    <div class="top-actions">
                        <!-- 监控大屏：另开一个独立窗口挂墙看（不进左栏菜单，这里是唯一入口） -->
                        <button
                            class="btn small"
                            title="另开一个监控大屏窗口（一屏十三块 · 每 5 秒刷新）"
                            @click="openBigScreen"
                        >大屏</button>
                        <!-- 链路屏：只保留实时链路与可用渠道，点击链路看当日全部换号明细 -->
                        <button
                            class="btn small"
                            title="另开一个链路大屏窗口（实时链路 · 可用渠道 · 点击链路看全部换号）"
                            @click="openChainScreen"
                        >链路屏</button>
                        <!-- 接入总览不在左栏了（进接入先看账号），这里给兜底入口：那页放着接入启停开关 -->
                        <button
                            v-if="overviewJump"
                            class="btn small"
                            :title="`打开${activeBusiness.label}的接入总览（健康 · 规模 · 启用开关）`"
                            @click="activeView = overviewJump.id"
                        >{{ overviewJump.label }}</button>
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
                            :href="gatewayUpdateHref"
                            target="_blank"
                            rel="noopener noreferrer"
                            :title="`网关有新版本 ${gatewayUpdate.latestVersion}（当前 ${gatewayUpdate.currentVersion}）· 点击打开发布页`"
                        >
                            <span class="dot"></span>
                            <span>网关有新版本 {{ gatewayUpdate.latestVersion }}</span>
                        </a>
                        <!-- 脱敏开关在全局顶栏右上角；仓库入口与网关状态在左栏左下角 -->
                    </div>
                </header>
                <div class="main-body" ref="mainBody" :class="{ 'has-areanav': areaMenu }">
                <!-- 族导航卡片（第三套菜单在内容区里）：页面头下面，只和页面主体并排 -->
                <aside v-if="areaMenu" class="areanav">
                    <div class="areanav-card">
                        <div class="areanav-head">
                            <span>{{ areaMenu.label }}</span>
                            <span class="areanav-meta">{{ areaMeta }}</span>
                        </div>
                        <!-- 搜索框：项数太少搜不出什么，3 项起才出 -->
                        <label v-if="(areaMenu.ids?.length ?? 0) > 2" class="areanav-search">
                            <input v-model="areaKeyword" type="search" placeholder="搜索页面" />
                        </label>
                        <template v-for="(group, groupIndex) in visibleAreaGroups" :key="group.title || areaMenu.key">
                            <div v-if="group.title" class="areanav-group">
                                <i class="areanav-dot" :style="{ background: groupDotColor(groupIndex) }"></i>
                                <span class="areanav-group-name">{{ group.title }}</span>
                                <span class="areanav-count">{{ group.items.length }}</span>
                            </div>
                            <button
                                v-for="item in group.items"
                                :key="item.id"
                                class="areanav-item"
                                :class="{ active: areaItemActive(item.id), 'is-child': group.title }"
                                :title="item.hint"
                                @click="activeView = item.id"
                            >
                                <Icon :name="item.icon" />
                                <span class="areanav-label">{{ item.label }}</span>
                            </button>
                        </template>
                        <p v-if="visibleAreaGroups.length === 0" class="areanav-empty">没有匹配的页面</p>
                    </div>
                </aside>
                <div class="main-content">
                <!-- key 带业务与接入：通用页（acc-*）在两家接入间切换时组件是同一个，
                     只换 accessId prop 而不重新挂载，页面里的 onMounted 拉数就不会重跑，
                     结果是「切了接入还显示上一家的数据」。带上 key 强制重挂载。 -->
                <component :is="VIEWS[activeView]" :key="`${activeBusinessKey}::${activeView}::${activeViewProps.accessId ?? ''}`" v-bind="activeViewProps" />
                </div>
                </div>
                </div>
            </main>
            </div>
        </div>
        <!-- 全站唯一的二次确认弹窗：页面调 confirm.js 的 askConfirm() 调起，这里只挂一个实例 -->
        <ConfirmDialog />
    </n-config-provider>
</template>
