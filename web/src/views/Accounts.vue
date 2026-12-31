<script setup>
import { accessIdOfRow } from '../composables/useChannelMeta.js';
import { familyBrandLabelOf } from '../../../shared/channelMeta.js';
import AccessChip from '../components/AccessChip.vue';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput, NSelect } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ChannelRail from '../components/ChannelRail.vue';
import { ensureIcons } from '../icons.js';
import { providerTint } from '../providerTint.js';
import { emptyState, fetchState, fetchModels, fetchFamilies, forceRefresh, fetchAccessState, fetchCatalog, refreshAccess, fetchCreditDaily, fetchCustomCheckinStatus, fetchMakeupStatus } from '../api.js';
import { fmtClock, fmtAmount, fmtFullTime, toMillis } from '../format.js';
import { usageSummary, usageDetailLines, usageTitleOf, balanceAggregateView, usageUnitLabel, fmtNumber } from '../usageReadings.js';
import { soonestCreditExpiry } from '../../../shared/creditExpiry.js';
import { resolveTodayAddedBadge, beijingDayKey } from '../../../shared/todayAddedBadge.js';
import { maskAccount, maskAccountName } from '../mask.js';

/**
 * 账号与余额页：按提供商分组的账号大表（内容对齐 Agent2API 原生「账号」页）。
 *
 * 本页是只读快照：
 * - 启停开关、代理下拉、添加账号、查询余额、设置等写入口一律不出现；
 * - 状态 / 限流用只读徽章表达，操作列只放「详情」；
 * - 余额读网关已经落好的查询快照，从没查过的账号显示「未查询」，不拿 0 冒充。
 *
 * 本页独立刷新：每 15 秒自动拉一次，也可手动点刷新 / 同步。
 * 时间 / 金额 / 到期归一走公共帮手（format.js），本页不再各抄一份。
 */
const REFRESH_MS = 15000;

/**
 * 接入 id：留空 = Agent2API 专属页（老行为，读 /api/router/state）；
 * 传了 = 某家新接入复用同一套页面内容（数据走 /api/router/access/state）。
 */
const props = defineProps({
    accessId: { type: String, default: '' }
});

/** 当前页展示的接入名（只用于页面文案，不参与选路） */
function currentAccessLabel() {
    if (props.accessId === 'magpie') {
        return 'Magpie';
    }
    if (props.accessId) {
        return props.accessId;
    }
    return 'Agent2API 网关';
}

/** 只读提示：写入口在各自上游控制台 */
function readonlyTitle() {
    if (props.accessId) {
        return `只读快照：启停、代理、添加账号等写操作请到 ${currentAccessLabel()} 操作`;
    }
    return '只读快照：启停、代理、添加账号、查询余额等写操作请到 Agent2API 网关操作';
}

/** 同步按钮提示：Agent2API 是回网关重拉，其它接入是让适配器 sync 一轮 */
function syncTitle() {
    if (props.accessId) {
        return `立即让接入层同步一次 ${currentAccessLabel()} 账号 / 额度，再重读页面`;
    }
    return '立即回 Agent2API 网关重拉账号 / 余额 / 连接数，再重读页面';
}

const state = ref(emptyState());
const keyword = ref('');
const provider = ref('all');
const statusFilter = ref('enabled');  // 默认只看启用中的号，禁用的点「全部」再看
const limitFilter = ref('normal');    // 默认只看未限流的号，已限流的点「全部」再看
/**
 * 折叠的分组 id 集合：默认空集合 = 全部展开。
 * 只有点分组带或「折叠全部」才会写它；刷新、切筛选都不重置，也不落盘。
 */
const collapsed = ref(new Set());
const errorText = ref('');
const loading = ref(false);
const updatedAt = ref(0);
const detailAccount = ref(null);
/** 渠道模型清单：provider → 模型数组。账号权限未上报时用它的条数当模型数。 */
const providerModels = ref(new Map());
/**
 * 今日 +N 徽章的三份只读数据源（展示层兼容链用）：
 * - todayCredits：账号 id → 当日台账行（含 added 与 checkin_credit，只覆盖 Agent2API 那条线）；
 * - makeupToday：每日签到状态（date + 按账号 id 建的 items Map，给无网关余额采样、台账无行的号兜底）；
 * - customTodayEntries：网关账号 id（gatewayAccountId）→ 自定义签到账号项（小浣熊兜底）。
 * 读不到哪份就留空 Map / 空 date，只影响兼容链对应档位，不影响账号页其它读数。
 */
const todayCredits = ref(new Map());
const makeupToday = ref({ date: '', items: new Map() });
const customTodayEntries = ref(new Map());
let badgeRequestSeq = 0;
let timer = null;

/**
 * 轮询与手动「刷新 / 同步」会叠起来：慢的旧响应回来得晚，会把新快照盖掉。
 * 用序号只接受最新一轮的结果（与总览页同一套写法）。
 */
let requestSeq = 0;

async function load(force = false) {
    const seq = requestSeq + 1;
    requestSeq = seq;
    loading.value = true;
    try {
        if (force) {
            if (props.accessId) {
                await refreshAccess(props.accessId);
            } else {
                await forceRefresh();
            }
        }
        let data;
        if (props.accessId) {
            data = await fetchAccessState(props.accessId);
        } else {
            data = await fetchState();
        }
        // 已经有更新的一轮在跑 / 已跑完 → 丢弃本轮结果
        if (seq !== requestSeq) {
            return;
        }
        state.value = data;
        updatedAt.value = Date.now();
        if (data.gateway.ok) {
            errorText.value = '';
        } else if (props.accessId) {
            errorText.value = `接入读数失败：${data.gateway.lastError || '未知错误'}`;
        } else {
            errorText.value = `网关不可达：${data.gateway.lastError || '未知错误'}`;
        }
    } catch (error) {
        if (seq !== requestSeq) {
            return;
        }
        errorText.value = `接口请求失败：${error?.message || String(error)}`;
    } finally {
        // 只有最新一轮才有资格收起加载态（旧轮收早了会让新轮看起来没在加载）
        if (seq === requestSeq) {
            loading.value = false;
        }
    }
}

/**
 * 读一次渠道模型清单（/api/router/models）。
 * 只给「网关未上报账号模型权限」的账号用：那里拿不到账号级权限，
 * 就按渠道模型数显示并列出模型名。读失败保持空表，模型列落回「—」。
 */
async function loadModelCatalog() {
    try {
        const map = new Map();
        if (props.accessId) {
            // 新接入：跨接入目录里取本接入的渠道 → 模型（provider.id 是复合键，与账号 provider 对齐）
            const payload = await fetchCatalog();
            for (const provider of payload.providers ?? []) {
                if (provider.accessId !== props.accessId) {
                    continue;
                }
                map.set(provider.id, Array.isArray(provider.models) ? provider.models : []);
            }
        } else {
            const payload = await fetchModels();
            for (const provider of payload.catalog?.providers ?? []) {
                map.set(provider.id, Array.isArray(provider.models) ? provider.models : []);
            }
        }
        providerModels.value = map;
    } catch {
        // 目录读不到不阻断账号页
    }
}

/**
 * 读一次今日新增积分台账（Agent2API 专属页用）。
 *
 * 台账只覆盖 Agent2API 那条线；别的接入（props.accessId 有值）不读 ——
 * 那些渠道的余额口径不一样，硬套会显示错的数。
 * 读失败保持原值：余额格照常显示，只是不带「今日 +N」徽章。
 *
 * @param {number} seq 本轮兼容数据源刷新序号（旧响应直接丢弃）
 */
async function loadTodayCredits(seq) {
    if (props.accessId) {
        return;
    }
    try {
        const payload = await fetchCreditDaily(2);
        if (seq !== badgeRequestSeq) {
            return;
        }
        let rows = [];
        if (payload && Array.isArray(payload.rows)) {
            rows = payload.rows;
        }
        const map = new Map();
        // 台账按日期倒序返回；同号多行时取最新那天（今天）
        for (const row of rows) {
            let id = '';
            if (row && row.account_id !== null && row.account_id !== undefined) {
                id = String(row.account_id);
            }
            if (!id) {
                continue;
            }
            if (!map.has(id)) {
                map.set(id, row);
            }
        }
        todayCredits.value = map;
    } catch {
        // 台账读不到不阻断账号页
    }
}

/**
 * 读一次自定义签到状态（小浣熊「今日 +N」兼容链第三级的数据源）。
 *
 * 只读 Router 本地状态文件，不触发任何领取或上游请求；按 gatewayAccountId 建 Map，
 * 供账号行按 account.id 精确匹配，绝不拿手机号尾号猜账号。
 *
 * @param {number} seq 本轮兼容数据源刷新序号（旧响应直接丢弃）
 */
async function loadCustomTodayCredits(seq) {
    if (props.accessId) {
        if (props.accessId !== 'agent2api') {
            return;
        }
    }
    try {
        const payload = await fetchCustomCheckinStatus();
        if (seq !== badgeRequestSeq) {
            return;
        }
        let list = [];
        if (payload && Array.isArray(payload.accounts)) {
            list = payload.accounts;
        }
        const map = new Map();
        for (const item of list) {
            if (!item || item.gatewayAccountId === null || item.gatewayAccountId === undefined) {
                continue;
            }
            const id = String(item.gatewayAccountId);
            if (id !== '') {
                map.set(id, item);
            }
        }
        customTodayEntries.value = map;
    } catch {
        // 自定义签到状态读不到不阻断账号页，只影响兼容链第三级
    }
}

/**
 * 读一次每日签到状态（兼容链第三级：给无网关余额采样、台账无行的已签成号兜底）。
 *
 * 只读 `/api/router/makeup/status`（后端带缓存，不触发签到或上游领取）；
 * 按 account.id 精确匹配 items，循环里不发请求。
 *
 * @param {number} seq 本轮兼容数据源刷新序号（旧响应直接丢弃）
 */
async function loadMakeupToday(seq) {
    if (props.accessId) {
        if (props.accessId !== 'agent2api') {
            return;
        }
    }
    try {
        const payload = await fetchMakeupStatus();
        if (seq !== badgeRequestSeq) {
            return;
        }
        let date = '';
        let list = [];
        if (payload && payload.today && typeof payload.today === 'object') {
            if (typeof payload.today.date === 'string') {
                date = payload.today.date;
            }
            if (Array.isArray(payload.today.items)) {
                list = payload.today.items;
            }
        }
        const map = new Map();
        for (const item of list) {
            if (!item || item.id === null || item.id === undefined) {
                continue;
            }
            const id = String(item.id);
            if (id !== '') {
                map.set(id, item);
            }
        }
        makeupToday.value = { date, items: map };
    } catch {
        // 每日签到状态读不到不阻断账号页，只影响兼容链第三级
    }
}

/** 刷新「今日 +N」徽章数据源（每次各批量拉一次，不在账号循环里发请求） */
function loadBadgeSources() {
    const seq = badgeRequestSeq + 1;
    badgeRequestSeq = seq;
    loadTodayCredits(seq);
    loadMakeupToday(seq);
    loadCustomTodayCredits(seq);
}

/**
 * 取某账号「今日 +N」徽章完整视图（文案 / 悬浮说明 / 命中档位）。
 * 兼容链判据收口在 shared/todayAddedBadge.js：
 * 台账 added → 台账 checkin_credit → 每日签到今日所得 → 自定义签到今日 credit。
 *
 * @param {object} account 账号行
 * @returns {{text:string, title:string, source:string}} 徽章视图
 */
function todayAddedView(account) {
    let id = '';
    if (account && account.id !== null && account.id !== undefined) {
        id = String(account.id);
    }
    let ledgerRow = null;
    if (id && todayCredits.value.has(id)) {
        ledgerRow = todayCredits.value.get(id);
    }
    let makeupItem = null;
    if (id && makeupToday.value.items.has(id)) {
        makeupItem = makeupToday.value.items.get(id);
    }
    let customEntry = null;
    if (id && customTodayEntries.value.has(id)) {
        customEntry = customTodayEntries.value.get(id);
    }
    return resolveTodayAddedBadge({
        ledgerRow,
        makeupItem,
        makeupDate: makeupToday.value.date,
        customEntry,
        todayDayKey: beijingDayKey(Date.now()),
        formatAmount: fmtAmount
    });
}

/**
 * 今日 +N 徽章文案：按四级兼容链取正数值；四档都取不到返回空串不显示徽章（不写 +0）。
 *
 * @param {object} account 账号行
 * @returns {string} 徽章文案；无读数返回空串
 */
function todayAddedBadge(account) {
    return todayAddedView(account).text;
}

/**
 * 今日 +N 悬浮说明：写清当前显示的是哪一档口径（当日余额新增 / 签到所得 / 自定义签到积分）。
 *
 * @param {object} account 账号行
 * @returns {string} 悬浮说明
 */
function todayAddedTitle(account) {
    return todayAddedView(account).title;
}

onMounted(() => {
    load();
    loadModelCatalog();
    loadBadgeSources();
    loadFamilies();
    window.addEventListener('keydown', onKeydown);
    // 定时器先于 ensureIcons 启动：图标请求慢、组件中途卸载时也不会留下「卸载后才创建」的野轮询
    timer = setInterval(() => {
        load(false);
        loadBadgeSources();
    }, REFRESH_MS);
    ensureIcons().catch(() => {
        // 图标读不到只影响 logo，不影响账号数据
    });
});

onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown);
    document.body.style.overflow = '';
    if (timer) {
        clearInterval(timer);
    }
});

const summary = computed(() => state.value.summary);

/* ─── 工具条 ───────────────────────────────────────────── */

const providerOptions = computed(() => {
    const all = [{ value: 'all', label: `全部（${summary.value.accounts}）` }];
    for (const channel of state.value.channels) {
        all.push({
            value: channel.id,
            label: `${channel.label}（${channel.counts.total}）`
        });
    }
    return all;
});

const statusSegments = computed(() => [
    { value: 'all', label: '全部', count: summary.value.accounts },
    { value: 'enabled', label: '启用', count: summary.value.enabledState },
    { value: 'disabled', label: '禁用', count: summary.value.disabledState }
]);

const limitSegments = computed(() => [
    { value: 'all', label: '全部', count: summary.value.accounts },
    { value: 'normal', label: '正常', count: summary.value.limitNormal },
    { value: 'limited', label: '已限流', count: summary.value.limited }
]);

/* ─── 分组与筛选 ───────────────────────────────────────── */

/**
 * 账号是否命中当前筛选（状态 / 限额 / 搜索词）。
 */
function matchesFilter(account, kw) {
    if (statusFilter.value === 'enabled' && !account.enabled) {
        return false;
    }
    if (statusFilter.value === 'disabled' && account.enabled) {
        return false;
    }
    if (limitFilter.value === 'normal' && account.limited) {
        return false;
    }
    if (limitFilter.value === 'limited' && !account.limited) {
        return false;
    }
    if (!kw) {
        return true;
    }
    const text = [
        account.name,
        account.uid,
        account.userId,
        account.shortId,
        account.id,
        account.providerLabel
    ].map(value => String(value ?? '').toLowerCase()).join(' ');
    return text.includes(kw);
}

/**
 * 过滤后的分组：分组统计始终读整组，筛选只决定哪些行显示。
 * 一条都看不见的组不渲染空壳（与原生一致）。
 */
const filteredGroups = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    const result = [];
    for (const channel of state.value.channels) {
        if (provider.value !== 'all' && channel.id !== provider.value) {
            continue;
        }
        const accounts = channel.accounts.filter(account => matchesFilter(account, kw));
        if (accounts.length === 0) {
            continue;
        }
        result.push({
            ...channel,
            filteredAccounts: accounts,
            balanceView: balanceAggregateView(channel.balance)
        });
    }
    return result;
});

/**
 * 渠道族：真渠道 → 族键。族表随账号同步自动算（后端 /api/router/families），
 * 同家上游的插件条目（raccoon / raccoon-plugin）归一族共享调度状态。
 * 读不到族表时按真渠道独立成族 —— 页面照旧可用，只是没有族分组。
 */
const familyMap = ref({});
const familyMembers = ref({});

async function loadFamilies() {
    if (props.accessId) {
        // 新接入的渠道族由接入层复合键隔离，这里不需要 Agent2API 的族表
        familyMap.value = {};
        familyMembers.value = {};
        return;
    }
    try {
        const payload = await fetchFamilies();
        const map = {};
        const members = {};
        for (const family of payload?.families ?? []) {
            members[family.key] = family.members ?? [];
            for (const id of family.members ?? []) {
                map[id] = family.key;
            }
        }
        familyMap.value = map;
        familyMembers.value = members;
    } catch {
        // 族表读不到就按真渠道独立成族，不影响本页
    }
}


/**
 * 未折叠组的账号拼成一条「可见队列」；折叠组只留分组带、不计入行数。
 */
const visibleAccounts = computed(() => {
    const list = [];
    for (const group of filteredGroups.value) {
        if (!collapsed.value.has(group.id)) {
            list.push(...group.filteredAccounts);
        }
    }
    return list;
});

const totalVisible = computed(() => visibleAccounts.value.length);

/**
 * 一次渲染全部分组与全部行（不分页）：
 * 表格区按视口高度内部滚动，表头与分组带吸顶。
 */
const groups = computed(() => filteredGroups.value.map(group => ({
    ...group,
    pageAccounts: collapsed.value.has(group.id) ? [] : group.filteredAccounts,
    pageCount: collapsed.value.has(group.id) ? 0 : group.filteredAccounts.length
})));

/**
 * 按族分组的账号块：族内成员渠道挨着排，族头一行显示族名与成员渠道。
 * 族内只有一个渠道时就是原来的独立渠道块（族头不渲染）。
 */
const familyGroups = computed(() => {
    const blocks = [];
    const byFamily = new Map();
    for (const group of groups.value) {
        const fam = familyMap.value[group.id] || group.id;
        if (!byFamily.has(fam)) {
            const block = {
                key: fam,
                label: group.label || fam,
                members: [],
                groups: [],
                counts: { total: 0 }
            };
            byFamily.set(fam, block);
            blocks.push(block);
        }
        const block = byFamily.get(fam);
        block.groups.push(group);
        block.members.push(group.id);
        block.counts.total += group.counts.total;
    }
    // 多成员族带标题去地区版本词（AutoClaw 国内版 + 国际版 → AutoClaw）；
    // 单成员族不渲染族带，渠道全名保持原样
    for (const block of blocks) {
        if (block.members.length > 1) {
            block.label = familyBrandLabelOf(block.label);
        }
    }
    return blocks;
});


const allCollapsed = computed(() => (
    filteredGroups.value.length > 0 && filteredGroups.value.every(group => collapsed.value.has(group.id))
));

/**
 * 左侧渠道导航：按页面上的族分块顺序摊平成一条平表（族内成员本来就相邻）。
 * 不展示族段题：多成员族与单渠道混排时，段题会让后面的单渠道看着像族成员，
 * 左栏只负责「跳到哪家渠道」，族的归属看页面上的族带。
 */
const railItems = computed(() => {
    const list = [];
    for (const block of familyGroups.value) {
        for (const group of block.groups) {
            list.push({
                id: group.id,
                label: group.label,
                count: group.counts.total
            });
        }
    }
    return list;
});

/**
 * 折叠 / 展开单个分组（点击分组带）。
 */
function toggleGroup(id) {
    const next = new Set(collapsed.value);
    if (next.has(id)) {
        next.delete(id);
    } else {
        next.add(id);
    }
    collapsed.value = next;
}

/**
 * 折叠 / 展开全部（作用对象是当前筛选下的全部组，与原生「折叠」按钮同口径）。
 */
function toggleAllGroups() {
    if (allCollapsed.value) {
        collapsed.value = new Set();
    } else {
        collapsed.value = new Set(filteredGroups.value.map(group => group.id));
    }
}

/* ─── 显示口径 ─────────────────────────────────────────── */

/**
 * 到期值统一归一到毫秒：走 format.js 的 toMillis（10 位秒 / 13 位毫秒通吃）。
 * 金额格式化也走公共的 fmtAmount（亿 / 万），本页不再各抄一份。
 * 完整时间戳用公共的 fmtFullTime（2026-12-01 09:18:03），本页不再自己拼。
 */

/**
 * 状态徽章：停用 > 要重登 > 已过期 > 启用（与账号分类同序）。
 */
function statusMeta(account) {
    if (!account.enabled) {
        return { text: '禁用', cls: 'muted', title: '该账号已停用，不参与转发' };
    }
    if (account.needsRelogin) {
        return { text: '要重登', cls: 'warn', title: account.needsReloginReason || '凭证失效，需要重新登录' };
    }
    const expiresAt = toMillis(account.expiresAt);
    if (expiresAt && expiresAt <= Date.now()) {
        return { text: '已过期', cls: 'danger', title: `凭证已于 ${fmtFullTime(expiresAt)} 过期` };
    }
    return { text: '启用', cls: 'ok', title: '启用中，可参与转发' };
}

/**
 * 限流徽章：余额归零 / 余额低于限制器跳过阈值 / 网关限制器判定命中 / 模型级受限 / 冷却中 / 网关限流 / 正常。
 * 三种「余额受限」要分开说：
 * - zero：余额读数已归零（Router 自己的硬闸，不依赖网关限制器是否刷新）；
 * - threshold：余额低于保留积分每日写回的阈值（不是真没额度，次日换阈值会自动恢复）；
 * - limiter：网关自己的限制器判定命中（额度真用光了 / Token 周期超限），网关转发时会跳过他。
 * 阈值数字只在 threshold 分支带，单位跟该号余额读数一致。
 * 模型级受限（limiterBlockedModels 非空）只在号本身正常时显示 —— 那时号还能跑别的模型。
 */
/**
 * 严格数值：null / undefined / 空串 / 非有限数返回 null。
 * 不能直接 Number(value) —— Number(null) 是 0，会把「没读数」显示成余额 0。
 */
function strictNumber(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/** 余额区间限制读数（没有配置该渠道时返回 null） */
function rangeMeta(account) {
    const range = account?.balanceRange;
    if (!range || range.enabled !== true) {
        return null;
    }
    const unit = usageUnitLabel(String(range.unit || account?.balance?.unit || '')).trim();
    const floor = Number(range.floor);
    const ceil = Number(range.ceil);
    const remaining = strictNumber(range.remaining);
    const armed = range.armed === true;
    const bounds = `${fmtNumber(floor)}–${fmtNumber(ceil)}`;
    let detail = bounds;
    if (remaining !== null) {
        detail = `${bounds} · 余 ${fmtNumber(remaining)}${unit ? ` ${unit}` : ''}`;
    }
    // 读不到有效读数 / 查询失败：Router 判跳过（不选这个号），页面如实标跳过而不是攒分中
    if (range.unknown === true) {
        let reason = '读不到额度读数';
        let text = '读数缺失·跳过';
        if (range.queryError === true) {
            reason = '查询余额报错、无有效读数';
            text = '查询失败·跳过';
        }
        return {
            text,
            cls: 'warn',
            detail,
            title: `余额区间限制：${reason}，已跳过此号（不参与选路、不按 0 处理）；巡检刷到有效读数后自动恢复原区间判定`
        };
    }
    let text = '攒分中';
    let cls = 'warn';
    let title = `余额区间限制：攒分中（${bounds}${unit ? ` ${unit}` : ''}）；读数达到上限 ceil 才放量，Router 选路会跳过这个号`;
    if (armed) {
        text = '放量中';
        cls = 'ok';
        title = `余额区间限制：放量中（${bounds}${unit ? ` ${unit}` : ''}）；读数达到上限 ceil 后一直可用，回落到下限 floor 才停下攒分`;
    }
    // 悬停附上读数查询时间，方便核对读数新旧（新旧不影响迟滞判定）
    if (Number(range.readingAt) > 0) {
        title = `${title}｜读数时间 ${fmtFullTime(Number(range.readingAt))}`;
    }
    const note = typeof range.note === 'string' ? range.note.trim() : '';
    if (note) {
        title = `${title}｜备注：${note}`;
    }
    return { text, cls, detail, title };
}

function limitMeta(account) {
    if (account.limitedReason === 'magpieCap') {
        const detail = account?.meta?.capsDetail || '账号窗口用量达到 Magpie providers.json 配的用量上限';
        return {
            text: '用量上限·已跳过',
            cls: 'warn',
            title: `Magpie 用量上限命中：${detail}（Magpie 转发时会跳过该账号；Router 同步跳过它，不再对着超限号重试）`
        };
    }
    if (account.limitedReason === 'balanceRange') {
        const range = account.balanceRange ?? null;
        if (range && range.unknown === true) {
            let skipText = '区间限制·读数缺失跳过';
            if (range.queryError === true) {
                skipText = '区间限制·查询失败跳过';
            }
            return {
                text: skipText,
                cls: 'warn',
                title: '余额区间限制：读数缺失或查询失败，Router 已跳过此号（不按 0 处理）；巡检刷到有效读数后自动恢复原区间判定'
            };
        }
        const left = strictNumber(range?.remaining ?? account.balance?.remaining);
        const unit = usageUnitLabel(String(range?.unit || account.balance?.unit || '')).trim();
        const floorText = range ? `${fmtNumber(range.floor)}${unit ? ` ${unit}` : ''}` : '';
        const ceilText = range ? `${fmtNumber(range.ceil)}${unit ? ` ${unit}` : ''}` : '';
        const leftText = left !== null ? `${fmtNumber(left)}${unit ? ` ${unit}` : ''}` : '';
        return {
            text: '区间限制·攒分中',
            cls: 'warn',
            title: `余额区间限制：读数达到上限 ${ceilText || '—'} 才放量，回落到下限 ${floorText || '—'} 再停下攒分；此刻余额${leftText ? ` ${leftText}` : ''}，还没到上限，Router 先跳过这个号（读数达标后下一轮同步自动恢复）`
        };
    }
    if (account.limitedReason === 'balance' && account.blockedSource === 'zero') {
        const unit = usageUnitLabel(String(account.balance?.unit ?? '')).trim();
        return {
            text: '余额归零·已跳过',
            cls: 'warn',
            title: `余额读数为 0${unit ? `（单位 ${unit}）` : ''}：Router 直接跳过该账号，不等网关限制器刷新；充值 / 签到补分后下一轮同步自动恢复`
        };
    }
    if (account.limitedReason === 'balance' && account.blockedSource === 'threshold') {
        const threshold = Number(account.balanceThreshold);
        const unit = usageUnitLabel(String(account.balance?.unit ?? '')).trim();
        const thresholdText = Number.isFinite(threshold) && threshold > 0
            ? ` ${fmtNumber(threshold)}${unit ? ` ${unit}` : ''}`
            : '';
        return {
            text: thresholdText ? `低于保留线${thresholdText}·已跳过` : '低于保留线·已跳过',
            cls: 'warn',
            title: thresholdText
                ? `余额低于限制器的跳过阈值${thresholdText}（保留积分每日写回的那个值，不是真没余额），网关转发时会跳过该账号（余额回升或次日换阈值自动恢复）`
                : '余额低于限制器的跳过阈值（保留积分每日写回的那个值，不是真没余额），网关转发时会跳过该账号（余额回升或次日换阈值自动恢复）'
        };
    }
    if (account.limitedReason === 'balance') {
        // 网关限制器判定命中：读数是网关快照里这一号的额度窗口（如「总积分 0 / 350」）
        const left = Number(account.balance?.remaining);
        const unit = usageUnitLabel(String(account.balance?.unit ?? '')).trim();
        const leftText = Number.isFinite(left)
            ? ` ${fmtNumber(left)}${unit ? ` ${unit}` : ''}`
            : '';
        return {
            text: leftText ? `限制器拦下·剩${leftText}` : '限制器拦下·已跳过',
            cls: 'warn',
            title: leftText
                ? `网关限制器判定命中（该号额度只剩${leftText}，规则是「剩余 ≤ 阈值就跳过」），网关转发时会跳过该账号；Router 同步跳过它，不再对着空号重试`
                : '网关限制器判定命中（额度不足或 Token 周期超限），网关转发时会跳过该账号；Router 同步跳过它，不再对着空号重试'
        };
    }
    if (account.limitedReason === 'cooldown') {
        return {
            text: '暂停中',
            cls: 'warn',
            title: account.coolingUntil ? `暂停至 ${fmtFullTime(account.coolingUntil)}` : '上游 429 / 限流暂停中'
        };
    }
    if (account.limitedReason === 'gateway') {
        return { text: '已限流', cls: 'warn', title: '网关标记为限流中' };
    }
    // 模型级受限：号本身照常可用，只是其中几个模型被网关限制器拦下
    // （ZCode 的 GLM-5.3-Flash 额度用尽、GLM-5.4 照常）。徽章只放数量，模型名进悬停防撑破列宽。
    const blockedModels = Array.isArray(account.limiterBlockedModels) ? account.limiterBlockedModels : [];
    if (blockedModels.length > 0) {
        return {
            text: `${blockedModels.length} 个模型受限`,
            cls: 'warn',
            title: `网关限制器按模型拦下：${blockedModels.join('、')}（额度用尽或 Token 周期超限）。该号其他模型照常可用；Router 选路时跳过这些组合，不再对着空号重试`
        };
    }
    return { text: '正常', cls: 'ok', title: '当前没有任何模型处于限流中' };
}

/**
 * 模型列：整列统一「启用数 / 总模型数」，取该渠道模型清单的统计。
 * 与网关模型清单页同一口径（启用的模型 / 渠道全部模型），不再混账号权限数。
 * 目录未同步时两个都写 —，不拿 0 冒充。
 */
function modelsText(group) {
    const counts = group?.modelCounts;
    if (!counts?.loaded || !counts.total) {
        return '— / —';
    }
    return `${counts.enabled} / ${counts.total}`;
}

/**
 * 模型列的悬停说明：渠道模型总数 / 启用数，另附账号可用清单和逐条模型启停。
 */
function modelsTitle(account, group) {
    const counts = group?.modelCounts;
    const models = providerModels.value.get(account.provider) ?? [];
    const lines = [];
    if (counts?.loaded && counts.total) {
        lines.push(`该渠道 ${counts.total} 个模型，启用 ${counts.enabled} 个，停用 ${counts.disabled} 个`);
    } else {
        lines.push('模型清单尚未同步，取不到该渠道的模型数');
    }
    if (account.modelsKnown) {
        const usable = (account.models || []).join('\n');
        lines.push(usable
            ? `该账号可用模型（${(account.models || []).length}）：\n${usable}`
            : '该账号当前没有可用模型');
    } else {
        lines.push('网关没有上报该账号的模型权限（插件没有模型目录能力）');
    }
    if (models.length > 0) {
        lines.push(models.map(model => `${model.enabled ? '✓' : '✗'} ${model.name || model.id}`).join('\n'));
    }
    return lines.join('\n\n');
}

/**
 * 相对时长文案（凭证到期 / 积分到期共用）：只算剩余时长，列宽有限。
 */
function leftText(at) {
    const left = at - Date.now();
    if (left <= 0) {
        return '已过期';
    }
    if (left < 60000) {
        return '不到 1 分钟';
    }
    if (left < 3600000) {
        return `${Math.max(1, Math.round(left / 60000))} 分钟后`;
    }
    if (left < 48 * 3600000) {
        return `${(left / 3600000).toFixed(1)} 小时后`;
    }
    return `${Math.floor(left / 24 / 3600000)} 天后`;
}

/**
 * 凭证到期文案：只算登录凭证（令牌）的剩余时长，与原生一致，列宽有限，完整时刻放 title。
 * 积分到期不在这里 —— 那是「积分到期」列的事。
 */
function expiryText(account) {
    const expiresAt = toMillis(account.expiresAt);
    if (!expiresAt) {
        return '—';
    }
    return leftText(expiresAt);
}

/**
 * 续期方式（凭证到期格的副标签）：
 * - canRefresh=true：网关能自动续期，到期时刻会往后滚，不用人工处理；
 * - canRefresh=false：没有续期通道。有到期时间 = 到期要人工重登；无到期时间 = 纯 API key 这类长期凭据；
 * - canRefresh=null：网关没下发该字段，按「未知」展示，不猜成手动。
 * 返回 null 表示这行不用副标签（无到期时间且不需要续期）。
 */
function renewalMeta(account) {
    const hasExpiry = toMillis(account.expiresAt) > 0;
    if (account.canRefresh === true) {
        if (!hasExpiry) {
            return null;
        }
        return {
            text: '自动续期',
            cls: 'muted',
            title: '网关会自动刷新凭证，到期时刻会往后滚，不用人工处理',
            detail: '自动续期（网关自动刷新凭证）'
        };
    }
    if (account.canRefresh === false) {
        if (!hasExpiry) {
            return {
                text: '长期凭据',
                cls: 'muted',
                title: '记录里没有到期时间、网关也没有续期通道（纯 API key 这类），不存在到期重登',
                detail: '长期凭据（没有到期时间，不用续期）'
            };
        }
        return {
            text: '手动续期',
            cls: 'warn',
            title: '网关没有自动续期通道：到期后要人工重新登录，过期这个号就不可用',
            detail: '手动续期（到期要人工重新登录）'
        };
    }
    if (!hasExpiry) {
        return null;
    }
    return {
        text: '续期未知',
        cls: 'muted',
        title: '网关没有下发续期方式（canRefresh），判断不了到期后能否自动续期',
        detail: '网关未上报续期方式'
    };
}

/**
 * 凭证到期的悬停说明：剩余时长 + 续期方式 + 一句「不是积分有效期」的澄清。
 */
function expiryTitle(account) {
    const expiresAt = toMillis(account.expiresAt);
    const renewal = renewalMeta(account);
    const parts = [];
    if (!expiresAt) {
        parts.push('记录里没有到期时间');
    } else if (expiresAt <= Date.now()) {
        parts.push(`凭证已于 ${fmtFullTime(expiresAt)} 过期`);
    } else {
        parts.push(`${expiryText(account)}过期（${fmtFullTime(expiresAt)}）`);
    }
    if (renewal) {
        parts.push(renewal.title);
    }
    parts.push('这是登录凭证（令牌）的到期时间，不是积分有效期；积分到期看「积分到期」列');
    return parts.join('；');
}

/**
 * 积分到期：该账号最快到期的一笔积分包 / 额度窗口。
 * 判据收口在 shared/creditExpiry.js（与调度器「到期优先」同一份口径）：
 * 只认真正的到期字段，snapshot / daily / record / unlimited 不参与，
 * resetsAt 是周期重置、不是到期；没有到期读数返回 null，页面写「—」。
 */
function pointsExpiryMeta(account) {
    const soonest = soonestCreditExpiry(account.usage, Date.now());
    if (soonest === null) {
        return null;
    }
    // 剩余读数文案：不限额度 / 绝对值带单位（积分类统一写「积分」，单位缺省回落账号级 unit）/ 只剩百分比
    let remainText;
    if (soonest.unlimited) {
        remainText = '不限';
    } else if (soonest.remain !== null) {
        const unitLabel = usageUnitLabel(soonest.unit || account.usage?.unit || '');
        remainText = unitLabel === '%'
            ? `${fmtNumber(soonest.remain)}%`
            : `${fmtNumber(soonest.remain)}${unitLabel ? ` ${unitLabel}` : ''}`;
    } else if (soonest.percent !== null) {
        remainText = `${fmtNumber(Math.round(soonest.percent))}%`;
    } else {
        remainText = '—';
    }
    return {
        text: leftText(soonest.at),
        title: `最快到期：${fmtFullTime(soonest.at)}（${soonest.source}，剩 ${remainText}）`
    };
}

/**
 * 代理文案：只读展示（下拉是网关的写入口，这里不出现）。
 */
function proxyText(account) {
    const proxy = account.proxy;
    if (proxy && proxy.label) {
        return proxy.label;
    }
    if (proxy && proxy.source === 'direct') {
        return '直连';
    }
    return '直连';
}

function proxyTitle(account) {
    const proxy = account.proxy;
    if (!proxy) {
        return '直连（网关账号记录里没有代理配置）';
    }
    if (proxy.error) {
        return `代理不可用：${proxy.error}（网关不会自动改为直连）`;
    }
    if (proxy.source === 'custom') {
        return `当前：${proxy.label || '自定义代理'}（自定义代理）`;
    }
    return `当前：${proxy.label || '直连'}（来源 ${proxy.source || 'direct'}）`;
}

/**
 * 余额格读数：口径交给 usageReadings（与网关原生同一套规则）。
 * 有逐窗口读数的渠道（Tabbit / 豆包工作 / DuMate 等）画窗口行，
 * 其余画一条主读数；明细全部收进「详情」弹层，不在格内铺开。
 */
function usageState(account) {
    const view = usageSummary(account.usage);
    if (account.usage) {
        return view;
    }
    // 没有查询记录时退回网关账号快照（sorting.balances）里的读数。
    const balance = account.balance;
    if (balance && balance.unlimited) {
        return { kind: 'ok', text: '不限', title: '该账号余额不限', windows: [], percent: null };
    }
    if (balance && balance.remaining !== null && Number.isFinite(Number(balance.remaining))) {
        return {
            kind: 'ok',
            text: `可用 ${fmtAmount(balance.remaining)}${balance.unit ? ` ${balance.unit}` : ''}`,
            title: '读数来自网关账号快照（尚未拿到余额查询明细）',
            windows: [],
            percent: null
        };
    }
    return view;
}

/**
 * 余额格的悬停说明：逐条明细（快照读数 / 积分包 / 钱包补充）+ 警告 + 上次成功时刻。
 */
function usageTitle(account) {
    return usageTitleOf(account.usage);
}

/**
 * 「今天 N」徽章：今天到期的积分总量（数量为 0 时不显示）。
 */
function todayBadge(account) {
    const usage = account.usage;
    if (!usage || usage.error || !usage.todayExpiring || usage.todayExpiring.sum === null) {
        return '';
    }
    if (!(usage.todayExpiring.sum > 0)) {
        return '';
    }
    return fmtAmount(usage.todayExpiring.sum);
}

/**
 * 详情弹层的余额明细行：快照读数在前、积分包在后，与原生「积分明细」同序。
 */
function detailUsageLines(account) {
    return usageDetailLines(account.usage);
}

/* ─── 详情弹层（只读） ─────────────────────────────────── */

/** 打开详情：锁背景滚动（与「换号监控」的决策弹层同一套手感）。 */
function openDetail(account) {
    detailAccount.value = account;
    document.body.style.overflow = 'hidden';
}

/** 关闭详情并恢复背景滚动。 */
function closeDetail() {
    detailAccount.value = null;
    document.body.style.overflow = '';
}

/** ESC 关弹层（只在弹层开着时生效）。 */
function onKeydown(event) {
    if (event.key === 'Escape' && detailAccount.value) {
        closeDetail();
    }
}

/**
 * 详情弹层的渠道模型清单：每行「✓/✗ 名称」，与模型列的「启用 / 总数」同源。
 */
function detailModelNames(account) {
    if (!account) {
        return [];
    }
    return (providerModels.value.get(account.provider) ?? [])
        .map(model => `${model.enabled ? '✓' : '✗'} ${model.name || model.id}`);
}

function detailRows(account) {
    if (!account) {
        return [];
    }
    const channelModels = providerModels.value.get(account.provider) ?? [];
    const enabledModels = channelModels.filter(model => model.enabled).length;
    const modelText = channelModels.length > 0
        ? `${enabledModels} / ${channelModels.length}（启用 / 总数）`
        : '— / —';
    return [
        { label: '账号 ID', value: maskAccount(account.id) },
        { label: '提供商', value: `${account.providerLabel || account.provider}（${account.provider}）` },
        { label: 'uid / userId', value: maskAccount([account.uid, account.userId].filter(Boolean).join(' / ')) || '—' },
        { label: '来源', value: account.source === 'imported' ? '旧数据导入' : account.source === 'plugin' ? '插件登录' : (account.source || '—') },
        { label: '凭据', value: account.hasCredentials ? '已保存' : '缺失' },
        { label: '代理', value: proxyText(account) },
        { label: '并发上限', value: account.maxConcurrent > 0 ? String(account.maxConcurrent) : '不限' },
        { label: '可用模型', value: modelText },
        { label: '凭证到期', value: account.expiresAt ? `${expiryText(account)}（${fmtFullTime(account.expiresAt)}）` : '—' },
        { label: '续期方式', value: renewalMeta(account)?.detail ?? '—' },
        { label: '暂停至', value: account.coolingUntil ? fmtFullTime(account.coolingUntil) : '—' },
        { label: '今日已签', value: account.checkedInToday ? `已签（${fmtFullTime(account.checkedInAt)}）` : (props.accessId ? '—' : '未签') },
        { label: '连续签到', value: account.streakDays > 0 ? `${account.streakDays} 天` : '—' },
        { label: '加入时间', value: fmtFullTime(account.addedAt) },
        { label: '更新时间', value: fmtFullTime(account.updatedAt) }
    ];
}
</script>

<template>
    <div class="account-page page-with-rail">
        <ChannelRail :items="railItems" />
        <section class="acct-panel">
            <div class="acct-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">提供商</span>
                    <n-select
                        v-model:value="provider"
                        :options="providerOptions"
                        size="small"
                        class="provider-select"
                    />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="账号名 / 备注 / 编号"
                        class="acct-search"
                    />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">状态</span>
                    <div class="seg">
                        <button
                            v-for="item in statusSegments"
                            :key="item.value"
                            class="seg-btn"
                            :class="{ active: statusFilter === item.value }"
                            @click="statusFilter = item.value"
                        >
                            {{ item.label }} <b class="seg-count">{{ item.count }}</b>
                        </button>
                    </div>
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">限额</span>
                    <div class="seg">
                        <button
                            v-for="item in limitSegments"
                            :key="item.value"
                            class="seg-btn"
                            :class="{ active: limitFilter === item.value }"
                            @click="limitFilter = item.value"
                        >
                            {{ item.label }} <b class="seg-count">{{ item.count }}</b>
                        </button>
                    </div>
                </div>
                <span class="muted-text acct-toolbar-note">
                    {{ summary.accounts }} 个账号 · {{ summary.channels }} 个渠道 · 显示 {{ totalVisible }} 行
                </span>
                <button class="btn small" :disabled="filteredGroups.length === 0" @click="toggleAllGroups">
                    {{ allCollapsed ? '展开全部' : '折叠全部' }}
                </button>
                <span class="ro-chip" :title="readonlyTitle()">只读快照</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读 router 本地快照，不访问网关" @click="load(false)">刷新</button>
                    <button class="btn small" :disabled="loading" :title="syncTitle()" @click="load(true)">同步</button>
                </div>
            </div>

            <div v-if="errorText" class="banner error acct-banner">{{ errorText }}</div>

            <!-- 首轮加载：骨架行（跟请求流水 / 实时状态同一套） -->
            <div v-if="!updatedAt && loading" class="acct-skeleton" aria-hidden="true">
                <div v-for="row in 6" :key="row" class="acct-skeleton-row">
                    <span class="sk sk-rank"></span>
                    <span class="sk sk-acct"></span>
                    <span class="sk sk-cell"></span>
                    <span class="sk sk-cell"></span>
                    <span class="sk sk-wide"></span>
                </div>
            </div>

            <div v-else-if="filteredGroups.length === 0" class="empty acct-empty">没有匹配的账号</div>

            <div v-else class="acct-scroll">
                <div v-for="block in familyGroups" :key="block.key" class="acct-family-block">
                    <div v-if="block.members.length > 1" class="acct-family-band" :title="'同家上游的插件条目归一族共享调度状态：' + block.members.join('、')">
                        <span class="acct-family-name">{{ block.label }}</span>
                        <span class="acct-family-members">{{ block.members.join(' · ') }}</span>
                        <span class="acct-family-stat">{{ block.counts.total }} 个账号</span>
                    </div>
                    <section
                        v-for="group in block.groups"
                        :key="group.id"
                        class="acct-group-card"
                        :data-channel-id="group.id"
                        :style="providerTint(group.id)"
                    >
                        <div class="grp-band" @click="toggleGroup(group.id)">
                            <div class="grp-band-inner">
                                <span class="grp-grip" title="只读快照：组顺位与组内顺序由网关决定">⠿</span>
                                <span class="grp-rank">第 {{ group.rank || '—' }} 顺位</span>
                                <ProviderLogo :provider="group.id" :label="group.label" :size="20" :radius="5" />
                                <span class="grp-name">{{ group.label }}</span>
                                <AccessChip :access-id="accessIdOfRow({ provider: group.id })" />
                                <span class="grp-stat">
                                    {{ group.counts.total }} 个账号 · 启用 {{ group.counts.enabledState }} · 禁用 {{ group.counts.disabledState }}<template v-if="group.counts.limited"> · 限流 {{ group.counts.limited }}</template>
                                </span>
                                <span v-if="!collapsed.has(group.id)" class="grp-stat">{{ group.pageCount }} 个</span>
                                <span class="grp-balance" :class="{ muted: group.balanceView.muted }">
                                    <span class="k">{{ group.balanceView.label }}</span>
                                    <b class="v">{{ group.balanceView.value }}</b>
                                    <span v-if="group.balanceView.unit" class="u">{{ group.balanceView.unit }}</span>
                                    <span v-if="group.balance.soonSum !== null" class="n soon">即将过期 {{ fmtAmount(group.balance.soonSum) }}</span>
                                </span>
                                <span
                                    v-if="group.sortRule"
                                    class="grp-sort"
                                    title="网关当前启用的排序规则（只读，改规则请到 Agent2API 网关）"
                                >↕ {{ group.sortRule }}</span>
                                <span class="grp-spacer"></span>
                                <span class="grp-fold">{{ collapsed.has(group.id) ? '▸' : '▾' }}</span>
                            </div>
                        </div>
                        <table v-if="!collapsed.has(group.id)" class="acct-table">
                            <colgroup>
                                <col class="col-order" />
                                <col class="col-account" />
                                <col class="col-proxy" />
                                <col class="col-conn" />
                                <col class="col-status" />
                                <col class="col-limit" />
                                <col class="col-models" />
                                <col class="col-expiry" />
                                <col class="col-usage" />
                                <col class="col-range" />
                                <col class="col-points" />
                                <col class="col-checkin" />
                                <col class="col-detail" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th class="ta-center">顺序</th>
                                    <th>账号</th>
                                    <th class="ta-center">代理</th>
                                    <th class="ta-center">连接数</th>
                                    <th class="ta-center">状态</th>
                                    <th class="ta-center">限流</th>
                                    <th class="ta-center num">模型</th>
                                    <th class="ta-center">凭证到期</th>
                                    <th class="ta-center">余额</th>
                                    <th class="ta-center" title="余额区间限制：floor–ceil 与攒分 / 放量状态（只对已配置的渠道生效）">区间</th>
                                    <th class="ta-center" title="该账号最快到期的积分包 / 额度窗口（只看还有剩余的）；没有到期读数写 —">积分到期</th>
                                    <th class="ta-center">今日已签</th>
                                    <th class="ta-center">操作</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr
                                    v-for="account in group.pageAccounts"
                                    :key="account.id"
                                    class="acct-row"
                                    :class="{ 'row-disabled': !account.enabled }"
                                >
                                    <td class="cell-order"><span class="order-rank">#{{ account.rank }}</span></td>
                                    <td class="cell-account">
                                        <div class="acct-name" :title="maskAccount(account.id)">{{ maskAccountName(account.name) }}</div>
                                        <div class="acct-sub">
                                            <span v-if="account.uid" class="sub-item" title="账号 uid">uid {{ maskAccount(account.uid) }}</span>
                                            <span class="sub-item mono" title="账号 ID 后 8 位">{{ maskAccount(account.shortId) }}</span>
                                        </div>
                                    </td>
                                    <td class="cell-proxy" :title="proxyTitle(account)">
                                        <span class="proxy-pill">{{ proxyText(account) }}</span>
                                    </td>
                                    <td class="cell-conn">
                                        <span v-if="account.connections > 0" class="conn-count" :title="`${account.connections} 个请求正在使用该账号`">{{ account.connections }}</span>
                                    </td>
                                    <td class="cell-status">
                                        <span class="chip status" :class="statusMeta(account).cls" :title="statusMeta(account).title">
                                            <i class="chip-dot"></i>{{ statusMeta(account).text }}
                                        </span>
                                    </td>
                                    <td class="cell-limit">
                                        <span class="chip status" :class="limitMeta(account).cls" :title="limitMeta(account).title">
                                            <i class="chip-dot"></i>{{ limitMeta(account).text }}
                                        </span>
                                    </td>
                                    <td class="cell-models num" :title="modelsTitle(account, group)">{{ modelsText(group) }}</td>
                                    <td class="cell-expiry" :title="expiryTitle(account)">
                                        <div>{{ expiryText(account) }}</div>
                                        <div
                                            v-if="renewalMeta(account)"
                                            class="expiry-sub"
                                            :class="renewalMeta(account).cls"
                                        >{{ renewalMeta(account).text }}</div>
                                    </td>
                                    <td class="cell-usage">
                                        <div class="usage-box" :class="usageState(account).kind" :title="usageState(account).title">
                                            <!-- 窗口型额度（Tabbit / 豆包工作 / DuMate 等）：逐窗口一行 -->
                                            <template v-if="usageState(account).windows.length">
                                                <div
                                                    v-for="row in usageState(account).windows"
                                                    :key="row.id"
                                                    class="usage-window"
                                                    :class="row.tone"
                                                >
                                                    <div class="usage-window-head">
                                                        <span class="usage-window-label">{{ row.label }}</span>
                                                        <span class="usage-window-view">{{ row.percentText || row.view }}</span>
                                                    </div>
                                                    <div v-if="row.percent !== null" class="usage-meter">
                                                        <span class="usage-meter-rest" :style="{ width: `${row.percent}%` }"></span>
                                                    </div>
                                                </div>
                                            </template>
                                            <!-- 单读数：可用 X 单位（或上游给的紧凑串） -->
                                            <template v-else>
                                                <div class="usage-line">
                                                    <span class="usage-sum">{{ usageState(account).text }}</span>
                                                    <span v-if="todayBadge(account)" class="usage-today">今天 {{ todayBadge(account) }}</span>
                                                </div>
                                                <div v-if="usageState(account).percent !== null" class="usage-meter">
                                                    <span class="usage-meter-rest" :style="{ width: `${usageState(account).percent}%` }"></span>
                                                </div>
                                            </template>
                                        </div>
                                        <!-- 今日 +N 徽章：依次兼容台账 added → 台账签到所得 → 每日签到今日所得 → 自定义签到今日积分，都没有正数不显示 -->
                                        <div v-if="todayAddedBadge(account)" class="usage-added" :title="todayAddedTitle(account)">
                                            {{ todayAddedBadge(account) }}
                                        </div>
                                    </td>
                                    <td class="cell-range" :title="rangeMeta(account)?.title || '该渠道未配置余额区间限制'">
                                        <template v-if="rangeMeta(account)">
                                            <span class="chip status" :class="rangeMeta(account).cls">
                                                <i class="chip-dot"></i>{{ rangeMeta(account).text }}
                                            </span>
                                            <div class="range-sub">{{ rangeMeta(account).detail }}</div>
                                        </template>
                                        <span v-else class="cell-empty">—</span>
                                    </td>
                                    <td class="cell-points" :title="pointsExpiryMeta(account)?.title || '没有可读的积分 / 额度到期时间'">
                                        <span v-if="pointsExpiryMeta(account)">{{ pointsExpiryMeta(account).text }}</span>
                                        <span v-else class="cell-empty">—</span>
                                    </td>
                                    <td class="cell-checkin">
                                        <span v-if="account.checkedInToday" class="chip status ok" :title="`已签（${fmtFullTime(account.checkedInAt)}）`">
                                            <i class="chip-dot"></i>已签
                                        </span>
                                        <span v-else class="cell-empty">—</span>
                                    </td>
                                    <td class="cell-detail">
                                        <button class="btn small" title="查看该账号的只读详情" @click="openDetail(account)">详情</button>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </section>
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">共 {{ summary.accounts }} 个账号 · 当前显示 {{ totalVisible }} 行 · {{ familyGroups.length }} 个渠道族 · {{ filteredGroups.length }} 个渠道</span>
                <span class="footer-note">只读快照 · 不参与转发决策</span>
            </div>
        </section>

        <div v-if="detailAccount" class="acct-modal-mask" @click.self="closeDetail">
            <div class="acct-modal">
                <div class="acct-modal-head">
                    <div>
                        <div class="acct-modal-title">{{ maskAccountName(detailAccount.name) }}</div>
                        <div class="acct-modal-sub">{{ detailAccount.providerLabel }} · 只读详情</div>
                    </div>
                    <button class="btn small" @click="closeDetail">关闭</button>
                </div>
                <dl class="acct-detail-list">
                    <div v-for="row in detailRows(detailAccount)" :key="row.label" class="acct-detail-row">
                        <dt>{{ row.label }}</dt>
                        <dd :title="row.value">{{ row.value }}</dd>
                    </div>
                </dl>
                <div v-if="detailModelNames(detailAccount).length" class="acct-detail-usage">
                    <div class="acct-detail-label">渠道模型（{{ detailModelNames(detailAccount).length }} 个）</div>
                    <pre class="acct-detail-pre">{{ detailModelNames(detailAccount).join('\n') }}</pre>
                </div>
                <div class="acct-detail-usage">
                    <div class="acct-detail-label">余额明细</div>
                    <dl v-if="detailUsageLines(detailAccount).length" class="acct-detail-list">
                        <div
                            v-for="line in detailUsageLines(detailAccount)"
                            :key="`${line.name}-${line.view}`"
                            class="acct-detail-row"
                        >
                            <dt>{{ line.name }}</dt>
                            <dd>{{ line.view }}</dd>
                        </div>
                    </dl>
                    <pre v-else class="acct-detail-pre">{{ usageTitle(detailAccount) }}</pre>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
/* ── 账号页视觉：白底卡片 + 紧凑数据表 ─────────────────────
   令牌统一取 styles.css 的 :root；本页只做版式，不改任何取数 / 交互逻辑。 */

/* 左栏渠道列表：渠道名 + 计数两列，选中品牌浅底 + 左侧 2px 指示条 */
.account-page :deep(.chan-rail-head) {
    padding: 9px 8px 9px 12px;
    background: var(--panel);
}

.account-page :deep(.chan-rail-title) {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.4px;
    color: var(--faint);
}

.account-page :deep(.chan-rail-list) {
    padding: 5px;
}

.account-page :deep(.chan-rail-item) {
    position: relative;
    gap: 7px;
    padding: 6px 8px 6px 10px;
    border-radius: var(--radius-xs);
    color: var(--text-soft);
    font-size: 12.5px;
}

.account-page :deep(.chan-rail-item:hover) {
    background: var(--surface-2);
}

.account-page :deep(.chan-rail-item.active) {
    background: var(--brand-soft);
    color: var(--brand);
    font-weight: 600;
}

.account-page :deep(.chan-rail-item.active::before) {
    content: '';
    position: absolute;
    left: 0;
    top: 5px;
    bottom: 5px;
    width: 2px;
    border-radius: 99px;
    background: var(--brand);
}

.account-page :deep(.chan-rail-count) {
    font-size: 10.5px;
    font-weight: 600;
    color: var(--faint);
    font-variant-numeric: tabular-nums;
}

.account-page :deep(.chan-rail-item.active .chan-rail-count) {
    color: var(--brand);
}

/* 工具栏：与卡片头同色渐变，按钮与筛选一组排开 */
.acct-toolbar {
    gap: 10px 14px;
    padding: 10px 12px;
    background: var(--vr-surface-head);
}

.acct-field-label {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
}

.acct-toolbar-note {
    font-size: 12px;
}

/* 渠道族带：品牌软底 + 左侧细条，不再用整条绿横幅抢视线 */
.acct-family-band {
    margin: 12px 12px 8px;
    padding: 6px 12px;
    border: 1px solid rgba(79, 70, 229, 0.16);
    border-left: 3px solid rgba(79, 70, 229, 0.45);
    border-radius: var(--radius-sm);
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.07) 0%, rgba(79, 70, 229, 0.02) 72%, rgba(255, 255, 255, 0) 100%);
    color: var(--text-soft);
    font-size: 12px;
}

.acct-family-name {
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
}

.acct-family-members {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--muted);
}

.acct-family-stat {
    font-size: 11.5px;
    color: var(--muted);
}

/* 渠道卡片：按渠道色轻度染色 —— 白面渐变 + 左侧 3px 色条 + 渠道色描边，
   渠道身份一眼分得开；宽表窄屏时在卡内横向滚，不裁掉右侧列 */
.acct-group-card {
    background-color: #ffffff;
    background-image:
        linear-gradient(180deg, rgba(255, 255, 255, 0.96) 0%, hsl(var(--ch-h), 46%, 98.2%) 100%);
    border: 1px solid hsl(var(--ch-h), 38%, 90%);
    border-left: 3px solid hsl(var(--ch-h), 46%, 74%);
    border-radius: var(--radius);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 14px 28px -26px hsl(var(--ch-h), 45%, 42%);
    margin: 0 12px 10px;
    overflow-x: auto;
    overflow-y: hidden;
}

/* 分组带：渠道色浅渐变，hover 深一档（可点折叠） */
.acct-group-card .grp-band {
    background-image: linear-gradient(180deg, hsl(var(--ch-h), 52%, 96.6%) 0%, hsl(var(--ch-h), 46%, 94%) 100%);
    border-bottom: 1px solid hsl(var(--ch-h), 38%, 89%);
    transition: background-color 0.15s ease;
}

.acct-group-card .grp-band:hover {
    background-image: linear-gradient(180deg, hsl(var(--ch-h), 52%, 94.8%) 0%, hsl(var(--ch-h), 46%, 92%) 100%);
}

.grp-band-inner {
    gap: 10px;
    padding: 9px 13px;
    color: var(--text-soft);
}

.grp-rank {
    color: var(--faint);
    font-size: 11px;
}

.grp-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.grp-stat {
    font-size: 12px;
    color: var(--muted);
}

.grp-balance {
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
    padding: 1px 8px;
    border-radius: 99px;
    background: rgba(5, 150, 105, 0.07);
    border: 1px solid rgba(5, 150, 105, 0.16);
}

.grp-balance.muted {
    background: rgba(100, 116, 139, 0.06);
    border-color: var(--line);
}

.grp-balance .v {
    font-size: 12.5px;
    font-weight: 700;
    color: #047857;
    font-variant-numeric: tabular-nums;
    font-feature-settings: "tnum" 1;
}

/* 余额读数未查询 / 不可用：整枚胶囊回到中性灰，不拿绿色冒充有额度 */
.grp-balance.muted .v {
    color: var(--muted);
}

/* 表头：渠道色浅渐变 + 字距，11.5px / 600；正文 12.5px；行高约 40px */
.acct-group-card .acct-table thead th {
    padding: 8px 10px;
    background-image: linear-gradient(180deg, hsl(var(--ch-h), 52%, 97.4%) 0%, hsl(var(--ch-h), 44%, 94.8%) 100%);
    color: hsl(var(--ch-h), 22%, 36%);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    border-top: none;
    border-bottom: 1px solid hsl(var(--ch-h), 38%, 89%);
    position: static;
}

.acct-group-card th {
    background-color: hsl(var(--ch-h), 48%, 96.2%);
    border-bottom-color: hsl(var(--ch-h), 38%, 89%);
}

.acct-group-card .acct-row td {
    padding: 4px 10px;
    font-size: 12.5px;
    border-bottom: 1px solid #f2f4f7;
}

/* 行 hover 用同渠道色系加深，不用蓝白把渠道染色盖掉 */
.acct-group-card .acct-row:hover td {
    background: hsl(var(--ch-h), 52%, 96.6%);
}

/* 数字列：右对齐 + 等宽数字，位数变化不左右跳 */
.acct-group-card .acct-table thead th.num {
    text-align: right;
    padding-right: 12px;
}

.acct-group-card .acct-table tbody td.num {
    text-align: right;
    padding-right: 12px;
    font-variant-numeric: tabular-nums;
}

/* 账号列：名字 + uid / 编号左对齐，长文本省略（title 看全） */
.acct-table td.cell-account {
    text-align: left;
}

.cell-account .acct-name {
    font-size: 12.5px;
    line-height: 1.25;
}

.cell-account .acct-sub {
    justify-content: flex-start;
    margin-top: 2px;
    font-size: 10.5px;
    line-height: 1.25;
}

/* 账号副行（uid / 编号）：超长省略，不把账号列撑开 */
.cell-account .sub-item {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 余额列：读数盒居中，列本身不参与对齐 */
.acct-table td.cell-usage {
    text-align: center;
}

/* 余额格：与表格行高对齐，白面渐变 + 细边；读数数字加粗等宽 */
.usage-box {
    border-color: rgba(16, 24, 40, 0.08);
    background-color: #ffffff;
    background-image: linear-gradient(180deg, #ffffff 0%, #f8fafe 100%);
    min-height: 30px;
    padding: 3px 8px 4px;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.usage-box .usage-sum {
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.01em;
}

.usage-box .usage-meter {
    height: 4px;
    border-radius: 99px;
}

.usage-box .usage-meter-rest {
    background-image: linear-gradient(90deg, #34d399 0%, #10b981 100%);
    border-radius: 99px;
}

.usage-box.warn .usage-meter-rest,
.usage-box.bad .usage-meter-rest {
    background-image: linear-gradient(90deg, #fbbf24 0%, #ef4444 100%);
}

.usage-box .usage-today {
    padding: 0 5px;
    border-radius: 99px;
    background: rgba(220, 38, 38, 0.08);
}

/* 今日新增积分：余额格下方的一行小字（绿 = 涨了；读不到不显示，不写 0） */
.usage-added {
    margin-top: 3px;
    font-size: 10.5px;
    font-weight: 600;
    color: #16a34a;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.usage-box .usage-window-view {
    font-weight: 700;
    font-variant-numeric: tabular-nums;
}

/* 状态胶囊：软底 + 细描边 + 顶部内高光；颜色不单独承担语义（文案照写） */
.acct-group-card .chip.status {
    height: 20px;
    padding: 0 8px;
    border: 1px solid transparent;
    border-radius: 99px;
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.01em;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.7);
}

.acct-group-card .chip.status.ok {
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    border-color: #c6ead8;
    color: #047857;
}

.acct-group-card .chip.status.warn {
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    border-color: #f5ddb0;
    color: #b45309;
}

.acct-group-card .chip.status.danger {
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    border-color: #f6c9c9;
    color: #b91c1c;
}

.acct-group-card .chip.status.muted,
.acct-group-card .chip.status.idle {
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    border-color: #e2e7f1;
    color: var(--muted);
}

/* 空态 / 错误提示 */
.acct-empty {
    padding: 36px 16px;
    font-size: 12.5px;
}

/* 首轮加载骨架：行形骨架 + 品牌色微光扫过（不是整块灰） */
.acct-skeleton {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
}

.acct-skeleton-row {
    display: flex;
    align-items: center;
    gap: 14px;
    height: 40px;
    padding: 0 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
    background: linear-gradient(180deg, #ffffff 0%, #fafcff 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.sk {
    display: block;
    height: 10px;
    border-radius: 999px;
    background-color: #edf0f7;
    background-image: linear-gradient(100deg, rgba(255, 255, 255, 0) 20%, rgba(99, 102, 241, 0.13) 48%, rgba(255, 255, 255, 0) 76%);
    background-repeat: no-repeat;
    background-size: 220% 100%;
    animation: acct-sk-sheen 1.5s var(--vr-ease) infinite;
}

.sk-rank {
    width: 32px;
}

.sk-acct {
    width: 150px;
}

.sk-cell {
    width: 72px;
}

.sk-wide {
    flex: 1;
}

@keyframes acct-sk-sheen {
    0% {
        background-position: 130% 0;
    }

    100% {
        background-position: -30% 0;
    }
}

.acct-banner {
    margin: 10px 12px 0;
    border-radius: var(--radius-sm);
}

/* 只读详情弹层：标题 13px/600、说明 12px */
.acct-modal {
    border-radius: var(--radius);
    padding: 16px;
}

.acct-modal-title {
    font-size: 13px;
    font-weight: 600;
}

.acct-modal-sub {
    font-size: 12px;
}

.acct-detail-row dt {
    font-size: 11.5px;
}

.acct-detail-row dd {
    font-size: 12px;
}

/* 页脚 */
.acct-footer {
    padding: 8px 12px;
    background: var(--vr-surface-head);
    font-size: 11.5px;
}

/* 页脚说明：单行省略，长文案不把卡片撑出横向滚动 */
.footer-note {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 减少动态效果：骨架只留静态底，分组带 hover 不再过渡 */
@media (prefers-reduced-motion: reduce) {
    .sk {
        animation: none;
        background-image: none;
    }

    .acct-group-card .grp-band {
        transition: none;
    }
}
</style>
