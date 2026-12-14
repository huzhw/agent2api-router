<script setup>
import { computed, onMounted, ref } from 'vue';
import { NInput, NSelect } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import ChannelRail from '../components/ChannelRail.vue';
import Icon from '../components/Icon.vue';
import { ensureIcons } from '../icons.js';
import { askConfirm } from '../confirm.js';
import { useRoutingConfig } from '../composables/useRoutingConfig.js';
import { ensureChannelMeta, providerLabel, providerRank, useChannelMeta, isFallbackProvider } from '../composables/useChannelMeta.js';
import { costTitle, priceText, sourceLabel } from '../pricing.js';
import { verdictOf } from '../precisionVerdict.js';
import { fmtClock, fmtTokens, toMillis } from '../format.js';
import {
    fetchGroupPlan,
    fetchModels,
    updatePoolModel
} from '../api.js';

/**
 * 模型档位页：每个模型用哪条规格。
 * 默认显示「最高可服务档位」（按能力算，5% 容差，和后端同口径）；
 * 够到第 N 档就等于第 1–N 档都能服务，人工指定只是把这个上限往下调。
 * 成本列与模型清单页同一套口径：按「渠道 × 模型」join 模型清单的 pricing。
 * 精度判定列与模型清单同一套口径（precisionVerdict.js）：该中转给的是不是模型厂牌原版权重，成立点名厂牌。
 * 保存写数据库；加模型 / 移出会写网关模型池，然后重新核对。
 * 渠道显示名 / 顺位走共享缓存（useChannelMeta），可用账号数从共享 channels 现算。
 */
const plan = ref({ pools: [], tiers: [] });
const keyword = ref('');
const filter = ref('all');
const collapsed = ref({});
const loadingPlan = ref(false);
const acting = ref(false);
const actionError = ref('');
const showAdd = ref(false);
/** 加模型弹窗走两步：1 = 选渠道，2 = 选模型 */
const addStep = ref(1);
const addKeyword = ref('');
const catalogProviders = ref([]);
const addProvider = ref(null);
const addModel = ref(null);
/** 共享渠道列表：labels / 顺位由公共层维护，这里只按渠道数可用账号 */
const { channels } = useChannelMeta();
/** 渠道 → 可用账号数（启用、未限流、不用重登、没过期），渠道卡上做提示 */
const accountsByProvider = computed(() => {
    const map = {};
    for (const channel of channels.value) {
        map[channel.id] = (channel.accounts ?? []).filter(isAccountUsable).length;
    }
    return map;
});
/** 目录级计价口径（默认币种 + 汇率），成本列展示与悬停明细共用 */
const catalogPricing = ref({ currency: 'cny', fxRate: null });
/** 「渠道\0模型小写」→ 该模型的计价；池成员靠它 join 成本 */
const pricingMap = ref(new Map());
/** 页面内输入 / 下拉统一 30px 高（naive small 默认 28px，只改本页主题变量） */
const controlTheme = { heightSmall: '30px' };

const {
    routing,
    original,
    loading,
    saving,
    error,
    savedAt,
    dirtyCount,
    source,
    db,
    refresh,
    reset,
    save
} = useRoutingConfig({
    pick(current) {
        return { modelTiers: cleanAssignments(current.modelTiers) };
    },
    diff(current, originalRouting) {
        const left = cleanAssignments(current.modelTiers);
        const right = cleanAssignments(originalRouting.modelTiers);
        const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
        let count = 0;
        for (const key of keys) {
            if (Number(left[key] ?? 0) !== Number(right[key] ?? 0)) {
                count += 1;
            }
        }
        return count;
    }
});

/** 只保留 >0 的人工指定；0 等于「自动」。 */
function cleanAssignments(input) {
    const result = {};
    for (const [key, value] of Object.entries(input ?? {})) {
        const tierNo = Number(value);
        if (Number.isInteger(tierNo) && tierNo > 0) {
            result[key] = tierNo;
        }
    }
    return result;
}

const tiers = computed(() => (Array.isArray(routing.value.tiers) ? routing.value.tiers : []));

/**
 * 取某个「渠道 × 模型」的计价。
 * 键与后端能力表同口径（provider + \0 + 模型 id 小写），大小写不一致也能对上。
 */
function pricingOf(provider, model) {
    const key = `${provider}\u0000${String(model).toLowerCase()}`;
    return pricingMap.value.get(key) ?? null;
}

/** 模型清单（按渠道去重）：规格下拉框的数据源。 */
const rows = computed(() => {
    const map = new Map();
    for (const pool of plan.value.pools ?? []) {
        for (const member of pool.members ?? []) {
            const key = `${member.provider}|${member.model}`;
            if (!map.has(key)) {
                map.set(key, {
                    key,
                    provider: member.provider,
                    model: member.model,
                    capabilities: member.capabilities ?? null,
                    catalogState: member.catalogState ?? 'ok',
                    pricing: pricingOf(member.provider, member.model),
                    accounts: 0,
                    // 这个成员出现在哪几个池组里：移出 / 换模型要按池写回网关（不传 poolId 会落到第一个池）
                    poolIds: new Set()
                });
            }
            const row = map.get(key);
            row.accounts += (member.accounts ?? []).length;
            const poolId = String(pool.id ?? '').trim();
            if (poolId) {
                row.poolIds.add(poolId);
            }
        }
    }
    return [...map.values()]
        .map(row => ({
            ...row,
            autoTier: autoTierOf(row.capabilities),
            fixTarget: fixTargetOf(row),
            verdict: verdictOf(row.provider, row.model, routing.value.modelAliases)
        }))
        .sort((left, right) => (
            left.provider.localeCompare(right.provider) || left.model.localeCompare(right.model)
        ));
});

/**
 * 精度判定悬停：判定 + 依据，口径与模型清单一致（precisionVerdict.js，渠道形态 + 公开资料，非实测）。
 */
function verdictTitle(verdict) {
    return `来源类型：${routeText(verdict.route?.verdict)}\n权重判定：${verdict.verdictLine}\n精度档：${verdict.weight}（按厂牌官方发布口径归类，非中转实测）\n判定依据：${verdict.basisLine}（渠道形态 + 公开资料，非实测权重比对）`;
}

/** 来源类型文案：与权重来源页同一口径（routeMeta.js）。 */
const ROUTE_TEXT = {
    direct: '官转',
    selfhost: '官渠·自部署',
    resale: '官渠·转售',
    platform: '官渠·未证',
    unknown: '无法确认'
};

function routeText(route) {
    return ROUTE_TEXT[route] ?? '无法确认';
}

/** 精度档徽标配色：原版绿、官方量化黄、轻量档蓝、未公开灰。 */
function weightChip(weight) {
    if (weight === '原版') {
        return 'ok';
    }
    if (weight === '官方量化') {
        return 'warn';
    }
    if (weight === '轻量档') {
        return 'info';
    }
    return 'muted';
}

/** 自动选规格：按能力挑第一条够用的（5% 容差，和后端同口径）。 */
function autoTierOf(capabilities) {
    if (!capabilities) {
        return 0;
    }
    let best = 0;
    tiers.value.forEach((tier, index) => {
        if (capabilities.maxInputTokens >= tier.context * 0.95
            && capabilities.maxOutputTokens >= tier.output * 0.95) {
            best = Math.max(best, index + 1);
        }
    });
    return best;
}

/**
 * 覆盖范围文案：够到第 N 条，就意味着第 1–N 条都能服务；
 * 只够一档时写明只覆盖第一条，避免和「最高第1条」重复。
 */
function coverageText(tierNo) {
    if (tierNo <= 1) {
        return '只覆盖第1条';
    }
    return `覆盖第1–${tierNo}条（最高第${tierNo}条）`;
}

/** 当前人工指定值；越界（规格表被删短）按自动显示。 */
function tierValue(row) {
    const tierNo = Number(routing.value.modelTiers?.[row.key] ?? 0);
    if (!Number.isInteger(tierNo) || tierNo < 1 || tierNo > tiers.value.length) {
        return 0;
    }
    return tierNo;
}

function setTier(row, value) {
    const tierNo = Number(value);
    if (!Number.isInteger(tierNo) || tierNo <= 0) {
        if (routing.value.modelTiers) {
            delete routing.value.modelTiers[row.key];
        }
        return;
    }
    if (!routing.value.modelTiers) {
        routing.value.modelTiers = {};
    }
    routing.value.modelTiers[row.key] = tierNo;
}

/**
 * 每行的下拉选项：0 = 跟随默认（按能力自动选）；
 * 其余选项把规格参数写全，方便直接按上下文/输出挑。
 */
function tierOptionsFor(row) {
    const auto = autoTierOf(row.capabilities);
    const defaultOption = {
        label: auto > 0 ? `跟随默认（最高第${auto}条）` : '跟随默认（没有够用的规格）',
        value: 0
    };
    const rest = tiers.value.map((tier, index) => ({
        label: `第${index + 1}条 · ${tier.label} · ${fmtTokens(tier.context)} / ${fmtTokens(tier.output)}`,
        value: index + 1
    }));
    return [defaultOption, ...rest];
}

function isCustom(row) {
    return tierValue(row) > 0;
}

/** 按家分组 + 搜索 + 筛选，组内按模型名排序。 */
const groups = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    const map = new Map();
    for (const row of rows.value) {
        if (filter.value === 'custom' && !isCustom(row)) {
            continue;
        }
        if (filter.value === 'default' && isCustom(row)) {
            continue;
        }
        if (kw) {
            const text = `${row.provider} ${providerLabel(row.provider)} ${row.model}`.toLowerCase();
            if (!text.includes(kw)) {
                continue;
            }
        }
        if (!map.has(row.provider)) {
            map.set(row.provider, {
                id: row.provider,
                label: providerLabel(row.provider),
                rows: [],
                customCount: 0
            });
        }
        const group = map.get(row.provider);
        group.rows.push(row);
        if (isCustom(row)) {
            group.customCount += 1;
        }
    }
    return [...map.values()].sort((left, right) => {
        const leftRank = providerRank(left.id);
        const rightRank = providerRank(right.id);
        if (leftRank !== rightRank) {
            return leftRank - rightRank;
        }
        return left.label.localeCompare(right.label);
    });
});

const shownRows = computed(() => groups.value.reduce((sum, group) => sum + group.rows.length, 0));
const customRows = computed(() => rows.value.filter(isCustom).length);

/**
 * 左侧渠道导航：跟着筛选后的分组走，每条带该渠道的模型数。
 */
const railItems = computed(() => (
    groups.value.map(group => ({
        id: group.id,
        label: group.label,
        count: group.rows.length
    }))
));

const stats = computed(() => ([
    { label: '模型数量', value: rows.value.length, hint: '按「渠道 × 模型」去重' },
    { label: '自定义', value: customRows.value, hint: '其余跟随默认' },
    { label: '跟随默认', value: rows.value.length - customRows.value, hint: '按能力自动选' },
    { label: '配置来源', value: source.value === 'mysql' ? '数据库' : '本地文件', hint: db.value?.database ?? '—' }
]));

function toggleProvider(provider) {
    collapsed.value[provider] = !collapsed.value[provider];
}

/** 从对账计划里读池组成员（不访问网关，用 router 本地快照）。 */
async function pullPlan() {
    loadingPlan.value = true;
    try {
        const payload = await fetchGroupPlan();
        plan.value = {
            pools: Array.isArray(payload.pools) ? payload.pools : [],
            tiers: Array.isArray(payload.tiers) ? payload.tiers : []
        };
    } catch {
        // 保留上次数据
    } finally {
        loadingPlan.value = false;
    }
}

/**
 * 拉模型清单：成本列靠它 join 计价，顺带给「加模型」表单备好渠道 / 模型清单。
 * 失败保留上次数据（成本列显示「—」），不影响规格配置本身。
 */
async function pullCatalog() {
    try {
        const payload = await fetchModels();
        const providers = payload?.catalog?.providers ?? [];
        const map = new Map();
        for (const provider of providers) {
            for (const model of provider.models ?? []) {
                const key = `${provider.id}\u0000${String(model.id).toLowerCase()}`;
                map.set(key, model.pricing ?? null);
            }
        }
        pricingMap.value = map;
        catalogPricing.value = payload?.catalog?.pricing ?? { currency: 'cny', fxRate: null };
        catalogProviders.value = providers.map(provider => ({
            id: provider.id,
            label: provider.label ?? provider.id,
            models: (provider.models ?? []).filter(model => model.enabled !== false && model.kind !== 'image')
        }));
    } catch {
        // 目录读不到就保留旧映射，成本列显示「—」
    }
}

/**
 * 账号可用判定：与账号页状态口径一致（启用、未限流、不用重登、凭证没过期）。
 * 到期归一走 format.js 的 toMillis（10 位秒 / 13 位毫秒通吃）。
 * 后端加模型时会跳过不可用账号，这里只用来给渠道卡做提示，不参与拦截。
 */
function isAccountUsable(account) {
    if (!account || !account.enabled) {
        return false;
    }
    if (account.limited || account.needsRelogin) {
        return false;
    }
    const millis = toMillis(account.expiresAt);
    if (millis > 0 && millis <= Date.now()) {
        return false;
    }
    return true;
}

/** 页面刷新：配置 + 对账计划 + 渠道名 + 模型清单一起重读。 */
async function pullAll() {
    await Promise.all([
        refresh(),
        pullPlan(),
        // 渠道名失败不影响页面（回落 provider id）
        ensureChannelMeta().catch(() => {}),
        pullCatalog()
    ]);
}

/**
 * 只重读网关侧状态（池计划 / 渠道名 / 目录），不碰配置与规格草稿。
 * 网关操作（加 / 移出 / 换成）之后用它收尾：草稿保持原样，页面以网关真实状态为准。
 */
async function pullGatewayState() {
    await Promise.all([
        pullPlan(),
        ensureChannelMeta().catch(() => {}),
        pullCatalog()
    ]);
}

/** 刷新按钮：有未保存的规格改动时先问一句（refresh 会用服务端值覆盖草稿） */
async function refreshAll() {
    if (dirtyCount.value > 0) {
        const ok = await askConfirm({
            title: '放弃未保存的规格改动？',
            text: `本页有 ${dirtyCount.value} 处未保存的改动，刷新会按服务端最新配置重载并丢掉它们。`,
            okText: '放弃并刷新',
            tone: 'danger'
        });
        if (!ok) {
            return;
        }
    }
    await pullAll();
}

/** 还原按钮：一键丢弃本页全部未保存改动 */
async function resetDrafts() {
    const ok = await askConfirm({
        title: '还原未保存的改动？',
        text: `会把本页 ${dirtyCount.value} 处未保存的规格改动恢复成上次保存/读取的值。`,
        okText: '还原',
        tone: 'danger'
    });
    if (!ok) {
        return;
    }
    reset();
}

/** 池成员键：渠道 + \u0000 + 模型 id 小写，大小写不一致也能对上。 */
function poolKey(provider, model) {
    return `${String(provider).toLowerCase()}\u0000${String(model).toLowerCase()}`;
}

/** 对账计划里的池成员集合：用来判断「已在池」，加模型时标灰。 */
const poolMemberKeys = computed(() => {
    const keys = new Set();
    for (const pool of plan.value.pools ?? []) {
        for (const member of pool.members ?? []) {
            keys.add(poolKey(member.provider, member.model));
        }
    }
    return keys;
});

function isInPool(provider, model) {
    return poolMemberKeys.value.has(poolKey(provider, model));
}

/** 加模型：打开弹窗并回到第一步；目录没读到就现拉一次。 */
async function openAdd() {
    showAdd.value = true;
    addStep.value = 1;
    addKeyword.value = '';
    actionError.value = '';
    addProvider.value = null;
    addModel.value = null;
    if (catalogProviders.value.length === 0) {
        await pullCatalog();
        if (catalogProviders.value.length === 0) {
            actionError.value = '模型清单读不到，稍后再试';
        }
    }
}

function closeAdd() {
    showAdd.value = false;
    addStep.value = 1;
    addKeyword.value = '';
    addProvider.value = null;
    addModel.value = null;
}

function pickProvider(provider) {
    addProvider.value = provider.id;
    addModel.value = null;
    addKeyword.value = '';
    addStep.value = 2;
}

function pickModel(model) {
    if (model.inPool) {
        return;
    }
    addModel.value = model.id;
}

/**
 * 第一步的渠道卡：算出可加 / 已在池 / 可用账号。
 * 顺序与其他页面一致，按渠道配置顺位排；目录里没有任何对话模型的渠道不显示。
 */
const addProviders = computed(() => {
    const list = [];
    for (const provider of catalogProviders.value) {
        const models = provider.models ?? [];
        if (models.length === 0) {
            continue;
        }
        let inPool = 0;
        for (const model of models) {
            if (isInPool(provider.id, model.id)) {
                inPool += 1;
            }
        }
        list.push({
            id: provider.id,
            label: provider.label ?? provider.id,
            inPool,
            available: models.length - inPool,
            accounts: accountsByProvider.value[provider.id] ?? 0
        });
    }
    return list.sort((left, right) => providerRank(left.id) - providerRank(right.id));
});

/** 第二步的模型行：目录里该渠道的启用对话模型，带「已在池」标记和搜索过滤。 */
const addModels = computed(() => {
    const provider = catalogProviders.value.find(item => item.id === addProvider.value);
    const kw = addKeyword.value.trim().toLowerCase();
    const list = [];
    for (const model of provider?.models ?? []) {
        if (kw) {
            const text = `${model.id} ${model.name ?? ''}`.toLowerCase();
            if (!text.includes(kw)) {
                continue;
            }
        }
        list.push({ ...model, inPool: isInPool(provider.id, model.id) });
    }
    return list;
});

const addCandidateCount = computed(() => addModels.value.filter(model => !model.inPool).length);

const addProviderLabel = computed(() => {
    const provider = addProviders.value.find(item => item.id === addProvider.value);
    return provider?.label ?? addProvider.value ?? '';
});

/** 已选模型取自完整目录（不受第二步搜索过滤影响），避免选完再搜时提示丢失。 */
const addSelectedModel = computed(() => {
    const provider = catalogProviders.value.find(item => item.id === addProvider.value);
    return (provider?.models ?? []).find(model => model.id === addModel.value) ?? null;
});

async function doAdd() {
    if (!addProvider.value || !addModel.value) {
        return;
    }
    acting.value = true;
    actionError.value = '';
    try {
        const result = await updatePoolModel({ provider: addProvider.value, model: addModel.value, action: 'add' });
        // 后端判定已在池：不关窗，提示并把这一行就地标灰
        if (result.changed === false) {
            actionError.value = result.message || '这个模型已经在池里';
            addModel.value = null;
            await pullPlan();
            return;
        }
        closeAdd();
        // 加成功只重读网关侧状态：本页未保存的规格改动不能被顺带冲掉
        await pullGatewayState();
    } catch (e) {
        actionError.value = e.message || String(e);
    } finally {
        acting.value = false;
    }
}

/** 池成员健康状态的文案：正常不显示，另外两种说明为什么白挂。 */
function catalogStateText(state) {
    if (state === 'disabled') {
        return '已停用';
    }
    if (state === 'missing') {
        return '目录无此模型';
    }
    return '';
}

/**
 * 失效成员的建议替换：同渠道里**已启用**、且名字以失效 id 开头的模型（xxx → xxx-max）。
 * 多个候选取最短的那个，避免一上来就换成最长变体；找不到就不给建议，交给人判断。
 */
function fixTargetOf(row) {
    if (!row.catalogState || row.catalogState === 'ok') {
        return '';
    }
    const provider = catalogProviders.value.find(item => item.id === row.provider);
    if (!provider) {
        return '';
    }
    const current = String(row.model).toLowerCase();
    const candidates = (provider.models ?? [])
        .filter(model => String(model.id).toLowerCase().startsWith(current))
        .filter(model => String(model.id).toLowerCase() !== current)
        .sort((left, right) => String(left.id).length - String(right.id).length);
    if (candidates.length === 0) {
        return '';
    }
    return candidates[0].id;
}

/**
 * 成员要写回的池组 id：计划里带几个池就写几个；旧后端没给池 id 时退回 null
 * （updatePoolModel 缺省取第一个池，保持老行为）。
 */
function poolIdsOf(row) {
    const ids = [...(row.poolIds ?? [])].filter(Boolean);
    return ids.length > 0 ? ids : [null];
}

/**
 * 一键修正：先把建议的启用 id 加进它所在的每个池，再移出失效 id，两步都经后端写网关池组。
 * 先加后移：加失败（例如该渠道此刻没有可用账号）时失效成员还在池里，不会两头落空；
 * 加成功但移出失败的重复成员页面重读后直接看得到，不静默。
 */
async function doFix(row) {
    const target = fixTargetOf(row);
    if (!target) {
        return;
    }
    // 一键「加新 + 移旧」会直写网关、清掉旧模型的单号通道，且多池逐个写可能部分成功
    const pools = poolIdsOf(row).length;
    const ok = await askConfirm({
        title: `把 ${row.provider} / ${row.model} 换成 ${target}？`,
        text: '会把新模型加进它所在的每个池，再把旧模型移出并清掉它的单号通道，直写网关。',
        points: [
            `涉及 ${pools} 个池，逐个写；中途失败时已写的池不回滚`,
            '换完后调度立即按新模型走',
            '本页未保存的规格改动不受影响'
        ],
        okText: '换成',
        tone: 'danger'
    });
    if (!ok) {
        return;
    }
    acting.value = true;
    actionError.value = '';
    try {
        for (const poolId of poolIdsOf(row)) {
            const base = poolId ? { poolId } : {};
            await updatePoolModel({ provider: row.provider, model: target, action: 'add', ...base });
            await updatePoolModel({ provider: row.provider, model: row.model, action: 'remove', ...base });
        }
    } catch (e) {
        actionError.value = e.message || String(e);
    } finally {
        // 中途失败也可能已经动过某个池：一律重读网关侧状态，规格草稿保持原样
        await pullGatewayState();
        acting.value = false;
    }
}

async function doRemove(row) {
    const ok = await askConfirm({
        title: `从网关池组里移出 ${row.provider} / ${row.model}？`,
        text: '移出后会连带清掉它的单号通道，调度立即不再使用这个模型。',
        hint: '本页未保存的规格改动不受影响。',
        okText: '移出',
        tone: 'danger'
    });
    if (!ok) {
        return;
    }
    acting.value = true;
    actionError.value = '';
    try {
        let removed = 0;
        for (const poolId of poolIdsOf(row)) {
            const base = poolId ? { poolId } : {};
            const result = await updatePoolModel({ provider: row.provider, model: row.model, action: 'remove', ...base });
            if (result.changed !== false) {
                removed += 1;
            }
        }
        // 每个池都回「池里没有这个模型」：多半刚被别处移出，重读计划即可，不当成失败
        if (removed === 0) {
            actionError.value = '这几个池里都已经没有这个成员（可能刚在别处移出），已重读最新计划';
        }
    } catch (e) {
        actionError.value = e.message || String(e);
    } finally {
        // 成功 / 中途失败都重读网关侧状态：网关真实状态以重读结果为准，草稿不动
        await pullGatewayState();
        acting.value = false;
    }
}

onMounted(() => {
    pullAll();
    ensureIcons();
});
</script>

<template>
    <div class="account-page page-with-rail pm-page">
        <ChannelRail :items="railItems" />
        <section class="acct-panel pm-panel">
            <div class="pm-toolbar">
                <div class="pm-field">
                    <span class="pm-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="渠道 / 模型…"
                        class="pm-search"
                        :theme-overrides="controlTheme"
                    />
                </div>
                <div class="pm-field">
                    <span class="pm-field-label">规格来源</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: filter === 'all' }" @click="filter = 'all'">全部</button>
                        <button class="seg-btn" :class="{ active: filter === 'default' }" @click="filter = 'default'">跟随默认</button>
                        <button class="seg-btn" :class="{ active: filter === 'custom' }" @click="filter = 'custom'">自定义</button>
                    </div>
                </div>
                <span class="pm-toolbar-note">显示 {{ shownRows }} / {{ rows.length }} 个模型</span>
                <div class="pm-toolbar-actions">
                    <span v-if="savedAt" class="pm-note">已保存 · {{ fmtClock(savedAt) }}</span>
                    <span class="pm-note">配置版本 {{ db?.revision ?? '—' }}</span>
                    <button class="btn small" :disabled="loadingPlan" @click="refreshAll">刷新</button>
                    <button class="btn small primary" @click="openAdd">加模型</button>
                </div>
            </div>

            <div v-if="source === 'file'" class="plan-notice danger">
                数据库不可用，当前使用本地文件配置；保存会失败，等数据库恢复后点「刷新」再改。
            </div>
            <div v-if="error" class="plan-notice danger">保存失败：{{ error }}</div>
            <div v-if="actionError" class="plan-notice danger">操作失败：{{ actionError }}</div>

            <div class="pm-stats">
                <div v-for="item in stats" :key="item.label" class="pm-stat">
                    <span class="pm-stat-label">{{ item.label }}</span>
                    <span class="pm-stat-value">{{ item.value }}</span>
                    <span class="pm-stat-hint" :title="item.hint">{{ item.hint }}</span>
                </div>
            </div>

            <div v-if="loadingPlan && rows.length === 0" class="pm-skeleton" aria-hidden="true">
                <div v-for="row in 5" :key="row" class="pm-skeleton-row">
                    <span class="pm-sk pm-sk-model"></span>
                    <span class="pm-sk pm-sk-mid"></span>
                    <span class="pm-sk pm-sk-mid"></span>
                    <span class="pm-sk pm-sk-tail"></span>
                </div>
            </div>

            <div v-else-if="groups.length === 0" class="pm-empty">
                <span class="pm-empty-icon"><Icon name="models" /></span>
                <span class="pm-empty-title">没有匹配的模型</span>
                <span class="pm-empty-text">换个关键词，或把「规格来源」切回「全部」。</span>
            </div>

            <div v-else class="pm-scroll">
                <section
                    v-for="group in groups"
                    :key="group.id"
                    class="pm-group"
                    :data-channel-id="group.id"
                >
                    <header class="pm-group-head">
                        <div class="pm-group-ident">
                            <ProviderLogo :provider="group.id" :label="group.label" :size="22" :radius="5" />
                            <div class="pm-group-text">
                                <span class="pm-group-name" :title="group.label">{{ group.label }}</span>
                                <span v-if="isFallbackProvider(group.id)" class="chip status warn" title="候补渠道：平时不进候选池，候选耗尽后才作为正常候选参与选路"><i class="chip-dot"></i>候补</span>
                                <span class="pm-group-id" :title="group.id">{{ group.id }}</span>
                            </div>
                        </div>
                        <div class="pm-group-badges">
                            <span class="pm-pill info">{{ group.rows.length }} 个模型</span>
                            <span v-if="group.customCount" class="pm-pill warn">自定义 {{ group.customCount }}</span>
                            <button class="btn small" @click="toggleProvider(group.id)">
                                {{ collapsed[group.id] ? '展开' : '折叠' }}
                            </button>
                        </div>
                    </header>
                    <table v-if="!collapsed[group.id]" class="pm-table">
                        <colgroup>
                            <col class="pm-c-model" />
                            <col class="pm-c-verdict" />
                            <col class="pm-c-weight" />
                            <col class="pm-c-default" />
                            <col class="pm-c-custom" />
                            <col class="pm-c-ctx" />
                            <col class="pm-c-out" />
                            <col class="pm-c-caps" />
                            <col class="pm-c-cost" />
                            <col class="pm-c-acc" />
                            <col class="pm-c-op" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>模型</th>
                                <th title="来源类型：官转 = 厂牌官方直转；官渠·自部署 = 官方自建算力；官渠·转售 = 官方转售第三方；官渠·未证 = 上游形态未证实；无法确认 = 黑箱 / 未收录">来源类型</th>
                                <th title="精度档：按厂牌官方发布口径归类，回答「是不是满血」。原版 = 官方发布格式；官方量化 = INT4/INT8/W8A8 等；轻量档 = Flash/Turbo/Lite/highspeed；未公开 = 查不到口径">精度档</th>
                                <th title="按模型上下文 / 输出能力算出的最高档；够到第 N 档，第 1–N 档都自动覆盖，不需要逐档配置">最高规格</th>
                                <th title="选一条 = 把这个模型的最高档限到这条，以下各档仍然可服务；不选 = 跟随默认">自定义规格</th>
                                <th class="pm-th-num" title="模型上下文窗口 token 数（目录声明）">上下文</th>
                                <th class="pm-th-num" title="模型单次最多能输出的 token 数（目录声明）">输出上限</th>
                                <th title="文本=对话模型；视觉 / 思考 / 工具按模型清单声明">能力</th>
                                <th class="pm-th-num" title="输入 / 输出单价，悬停看计价来源与缓存明细">成本</th>
                                <th class="pm-th-num">账号</th>
                                <th></th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in group.rows" :key="row.key">
                                <td>
                                    <div class="pm-model-line">
                                        <ModelName :provider="row.provider" :model="row.model" />
                                        <span
                                            v-if="row.catalogState !== 'ok'"
                                            class="pm-state"
                                            :title="row.catalogState === 'disabled'
                                                ? '这个模型在渠道上已停用，调度器会跳过它，挂着的号用不上'
                                                : '模型清单里没有这个 id，多半是渠道改了模型名、池里没跟上'"
                                        >{{ catalogStateText(row.catalogState) }}</span>
                                    </div>
                                </td>
                                <td class="pm-verdict" :title="verdictTitle(row.verdict)">
                                    <span class="pm-meta-main" :class="{ unknown: row.verdict.unknown }">{{ routeText(row.verdict.route?.verdict) }}</span>
                                    <span class="pm-meta-sub">{{ row.verdict.unknown ? row.verdict.basisLine : row.verdict.verdictLine }}</span>
                                </td>
                                <td>
                                    <span class="pm-pill" :class="weightChip(row.verdict.weight)">
                                        {{ row.verdict.weight }}
                                    </span>
                                </td>
                                <td :title="row.autoTier > 0 ? '最高够到这一档，以下各档自动覆盖' : '模型评分不满足任何一条规格'">
                                    <div v-if="row.autoTier > 0" class="pm-spec">
                                        <span class="pm-spec-name">{{ coverageText(row.autoTier) }}</span>
                                        <span class="pm-spec-param">{{ tiers[row.autoTier - 1]?.label }} · 上下文 {{ fmtTokens(tiers[row.autoTier - 1]?.context) }} / 输出 {{ fmtTokens(tiers[row.autoTier - 1]?.output) }}</span>
                                    </div>
                                    <span v-else class="pm-muted">没有够用的规格</span>
                                </td>
                                <td>
                                    <n-select
                                        :value="tierValue(row)"
                                        size="small"
                                        :options="tierOptionsFor(row)"
                                        class="pm-select"
                                        :theme-overrides="controlTheme"
                                        @update:value="value => setTier(row, value)"
                                    />
                                </td>
                                <td class="pm-num" :title="String(row.capabilities?.maxInputTokens ?? '')">
                                    {{ fmtTokens(row.capabilities?.maxInputTokens) }}
                                </td>
                                <td class="pm-num" :title="String(row.capabilities?.maxOutputTokens ?? '')">
                                    {{ fmtTokens(row.capabilities?.maxOutputTokens) }}
                                </td>
                                <td>
                                    <div class="pm-caps">
                                        <span class="pm-cap" :class="{ on: row.capabilities }">文本</span>
                                        <span class="pm-cap" :class="{ on: row.capabilities?.supportsImages }">视觉</span>
                                        <span class="pm-cap" :class="{ on: row.capabilities?.supportsReasoning }">思考</span>
                                        <span class="pm-cap" :class="{ on: row.capabilities?.supportsToolCall }">工具</span>
                                    </div>
                                </td>
                                <td class="pm-num pm-cost" :title="row.pricing ? costTitle(row.pricing, catalogPricing) : '模型清单里没有这个模型（或目录还没读到）'">
                                    <template v-if="row.pricing && row.pricing.priced">
                                        <span class="pm-cost-text">{{ priceText(row.pricing.input, row.pricing, catalogPricing) }} / {{ priceText(row.pricing.output, row.pricing, catalogPricing) }}</span>
                                        <span class="pm-cost-source">{{ sourceLabel(row.pricing.source) }}</span>
                                    </template>
                                    <span v-else-if="row.pricing" class="pm-muted">未定价</span>
                                    <span v-else class="pm-muted">—</span>
                                </td>
                                <td class="pm-num">{{ row.accounts }}</td>
                                <td>
                                    <div class="pm-ops">
                                        <button
                                            v-if="row.fixTarget"
                                            class="btn small"
                                            :disabled="acting"
                                            :title="`移出失效的 ${row.model}，换成同渠道已启用的 ${row.fixTarget}`"
                                            @click="doFix(row)"
                                        >换成 {{ row.fixTarget }}</button>
                                        <button class="btn small danger-text" :disabled="acting" title="从能力档位移出这个模型（顺带清掉它的单账号通道）" @click="doRemove(row)">移出</button>
                                    </div>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="pm-savebar">
                <div class="pm-savebar-text">
                    <span v-if="dirtyCount > 0" class="pm-pill warn">未保存 {{ dirtyCount }} 处修改</span>
                    <span v-else class="pm-muted">没有未保存的修改</span>
                </div>
                <div class="pm-savebar-actions">
                    <button class="btn small" :disabled="saving || dirtyCount === 0" @click="resetDrafts">还原</button>
                    <button class="btn small primary" :disabled="saving || dirtyCount === 0" @click="save">
                        {{ saving ? '保存中…' : '保存' }}
                    </button>
                </div>
            </div>

            <div class="pm-footer">
                <span>保存后立即生效；「加模型 / 移出」会同步到网关</span>
                <span>改错了点「刷新」能拿回当前保存的值</span>
            </div>
        </section>

        <!-- 加模型弹窗：先选渠道，再选模型，数据都来自模型清单 -->
        <div v-if="showAdd" class="acct-modal-mask" @click.self="closeAdd">
            <div class="acct-modal add-modal pm-modal" role="dialog" aria-label="加模型">
                <div class="acct-modal-head">
                    <div>
                        <div class="acct-modal-title">加模型</div>
                        <div class="acct-modal-sub">从模型清单里挑「渠道 × 模型」加入池 · 只列启用的对话模型</div>
                    </div>
                    <button class="btn small" @click="closeAdd">关闭</button>
                </div>

                <div class="add-steps">
                    <div class="add-step" :class="{ active: addStep === 1, done: addStep > 1 }">
                        <span class="add-step-no">1</span>
                        <span>选渠道</span>
                    </div>
                    <span class="add-step-line"></span>
                    <div class="add-step" :class="{ active: addStep === 2 }">
                        <span class="add-step-no">2</span>
                        <span>选模型</span>
                    </div>
                    <span v-if="addStep === 2 && addProvider" class="add-step-picked" :title="addProviderLabel">
                        {{ addProviderLabel }}<template v-if="addSelectedModel"> · {{ addSelectedModel.id }}</template>
                    </span>
                </div>

                <div v-if="actionError" class="plan-notice danger">{{ actionError }}</div>

                <template v-if="addStep === 1">
                    <div v-if="addProviders.length === 0" class="empty acct-empty">模型清单读不到，稍后再试</div>
                    <div v-else class="add-provider-grid">
                        <button
                            v-for="provider in addProviders"
                            :key="provider.id"
                            type="button"
                            class="add-provider-card"
                            @click="pickProvider(provider)"
                        >
                            <ProviderLogo :provider="provider.id" :label="provider.label" :size="24" :radius="6" />
                            <span class="add-provider-main">
                                <span class="add-provider-name" :title="provider.label">{{ provider.label }}</span>
                                <span class="add-provider-id" :title="provider.id">{{ provider.id }}</span>
                            </span>
                            <span class="add-provider-meta">
                                <span class="add-provider-line"><b>{{ provider.available }}</b> 可加<template v-if="provider.inPool"> · 已在池 {{ provider.inPool }}</template></span>
                                <span class="add-provider-line" :class="{ none: provider.accounts === 0 }" title="启用、未限流、不用重登的账号数">{{ provider.accounts }} 个可用账号</span>
                            </span>
                        </button>
                    </div>
                </template>

                <template v-else>
                    <div class="add-model-toolbar">
                        <n-input
                            v-model:value="addKeyword"
                            size="small"
                            clearable
                            placeholder="搜模型名 / id…"
                            class="pm-search"
                            :theme-overrides="controlTheme"
                        />
                        <span class="muted-text">本渠道 {{ addModels.length }} 个 · 可加 {{ addCandidateCount }} 个</span>
                    </div>
                    <div v-if="addModels.length === 0" class="empty acct-empty">没有匹配的模型</div>
                    <div v-else class="add-model-scroll">
                        <table class="add-model-table">
                            <thead>
                                <tr>
                                    <th>模型</th>
                                    <th>上下文窗口</th>
                                    <th>最大输出 Token</th>
                                    <th title="文本=对话模型；视觉 / 思考 / 工具按模型清单声明">能力</th>
                                    <th title="输入 / 输出单价，悬停看计价来源与缓存明细">成本</th>
                                    <th>状态</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr
                                    v-for="model in addModels"
                                    :key="model.id"
                                    :class="{ selected: addModel === model.id, 'in-pool': model.inPool }"
                                    @click="pickModel(model)"
                                >
                                    <td>
                                        <div class="add-model-name" :title="model.name">{{ model.name || model.id }}</div>
                                        <div v-if="model.name && model.name !== model.id" class="add-model-id" :title="model.id">{{ model.id }}</div>
                                    </td>
                                    <td class="num">{{ fmtTokens(model.maxInputTokens) }}</td>
                                    <td class="num">{{ fmtTokens(model.maxOutputTokens) }}</td>
                                    <td>
                                        <div class="cap-cell">
                                            <span class="cap on">文本</span>
                                            <span class="cap" :class="{ on: model.supportsImages }">视觉</span>
                                            <span class="cap" :class="{ on: model.supportsReasoning }">思考</span>
                                            <span class="cap" :class="{ on: model.supportsToolCall }">工具</span>
                                        </div>
                                    </td>
                                    <td class="cost-cell" :title="model.pricing ? costTitle(model.pricing, catalogPricing) : '模型清单里没有定价'">
                                        <template v-if="model.pricing && model.pricing.priced">
                                            <span class="cost-text">{{ priceText(model.pricing.input, model.pricing, catalogPricing) }} / {{ priceText(model.pricing.output, model.pricing, catalogPricing) }}</span>
                                            <span class="cost-source">{{ sourceLabel(model.pricing.source) }}</span>
                                        </template>
                                        <span v-else class="muted-text">未定价</span>
                                    </td>
                                    <td>
                                        <span v-if="model.inPool" class="pm-pill muted">已在池</span>
                                        <span v-else-if="addModel === model.id" class="pm-pill info">已选</span>
                                        <span v-else class="pm-muted">可选</span>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </template>

                <div class="add-modal-foot">
                    <span class="add-modal-hint">
                        默认挂上这个渠道的全部可用账号；添加后自动补建单账号通道，马上就能被调度用上。
                    </span>
                    <div class="add-modal-actions">
                        <button v-if="addStep === 2" class="btn small" :disabled="acting" @click="addStep = 1">上一步</button>
                        <button class="btn small" :disabled="acting" @click="closeAdd">取消</button>
                        <button class="btn small primary" :disabled="acting || !addProvider || !addModel" @click="doAdd">
                            {{ acting ? '添加中…' : '添加并写网关' }}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
/* ── 能力档位页视觉：白底卡片 + 紧凑数据表 ─────────────────
   令牌统一取 styles.css 的 :root；本页只做版式，不改取数 / 保存逻辑。 */

.pm-panel {
    min-width: 0;
}

/* 左栏渠道列表：与模型清单页同一套选中态 */
.pm-page :deep(.chan-rail-head) {
    padding: 9px 8px 9px 12px;
    background: var(--panel);
}

.pm-page :deep(.chan-rail-title) {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.4px;
    color: var(--faint);
}

.pm-page :deep(.chan-rail-list) {
    padding: 5px;
}

.pm-page :deep(.chan-rail-item) {
    position: relative;
    gap: 7px;
    padding: 6px 8px 6px 10px;
    border-radius: var(--radius-xs);
    color: var(--text-soft);
    font-size: 12.5px;
}

.pm-page :deep(.chan-rail-item:hover) {
    background: var(--surface-2);
}

.pm-page :deep(.chan-rail-item.active) {
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.13) 0%, rgba(79, 70, 229, 0.04) 100%);
    color: var(--brand);
    font-weight: 600;
    box-shadow: inset 0 0 0 1px rgba(79, 70, 229, 0.10);
}

.pm-page :deep(.chan-rail-item.active::before) {
    content: '';
    position: absolute;
    left: 0;
    top: 5px;
    bottom: 5px;
    width: 2px;
    border-radius: 99px;
    background: var(--brand);
}

.pm-page :deep(.chan-rail-count) {
    font-size: 10.5px;
    font-weight: 600;
    color: var(--faint);
    font-variant-numeric: tabular-nums;
}

.pm-page :deep(.chan-rail-item.active .chan-rail-count) {
    color: var(--brand);
}

/* 工具栏：一行排开，输入框 / 下拉 30px */
.pm-toolbar {
    display: flex;
    align-items: center;
    gap: 10px 14px;
    flex-wrap: wrap;
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.pm-field {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.pm-field-label {
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    white-space: nowrap;
}

.pm-search {
    width: 220px;
}

.pm-toolbar-note {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.pm-toolbar-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.pm-note {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
}

/* 读数卡：每页顶部四块汇总，白底 1px 描边 10px 圆角 */
.pm-stats {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px;
    padding: 12px 14px 0;
}

.pm-stat {
    display: flex;
    flex-direction: column;
    min-width: 0;
    padding: 10px 14px;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #f9fbff 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 14px 28px -26px rgba(30, 41, 89, 0.30);
}

.pm-stat-label {
    overflow: hidden;
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pm-stat-value {
    margin-top: 2px;
    color: var(--text);
    font-size: 21px;
    font-weight: 600;
    line-height: 1.25;
    letter-spacing: -0.3px;
    font-variant-numeric: tabular-nums;
}

.pm-stat-hint {
    overflow: hidden;
    margin-top: 2px;
    color: var(--muted);
    font-size: 10.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

/* 渠道分组卡：白底渐变 + 1px 柔边 + 12px 圆角 + 两层阴影，渠道身份交给 logo */
.pm-scroll {
    padding: 10px 14px 0;
}

.pm-group {
    margin-bottom: 10px;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: thin;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 52%, #fafbfe 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
}

.pm-group-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 10px 12px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.pm-group-ident {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
}

.pm-group-text {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.pm-group-name {
    overflow: hidden;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pm-group-id {
    overflow: hidden;
    color: var(--faint);
    font-family: var(--font-mono);
    font-size: 11px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pm-group-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

/* 细边框胶囊：颜色只用于语义（10.5px / 600） */
.pm-pill {
    display: inline-flex;
    align-items: center;
    height: 19px;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 99px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.pm-pill.ok {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
}

.pm-pill.warn {
    border-color: #f5ddb0;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    color: #b45309;
}

.pm-pill.danger {
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
}

.pm-pill.info {
    border-color: #c4e5f8;
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    color: #0369a1;
}

.pm-pill.muted {
    border-color: #e2e7f1;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
}

/* 表格：百分比列宽合计 100%，窄屏在卡片内横滚兜底 */
.pm-table {
    width: 100%;
    min-width: 900px;
    border-collapse: collapse;
    table-layout: fixed;
}

.pm-table col.pm-c-model {
    width: 14%;
}

.pm-table col.pm-c-verdict {
    width: 10.5%;
}

.pm-table col.pm-c-weight {
    width: 5.5%;
}

.pm-table col.pm-c-default {
    width: 11.5%;
}

.pm-table col.pm-c-custom {
    width: 12.5%;
}

.pm-table col.pm-c-ctx {
    width: 6%;
}

.pm-table col.pm-c-out {
    width: 6.5%;
}

.pm-table col.pm-c-caps {
    width: 11%;
}

.pm-table col.pm-c-cost {
    width: 8%;
}

.pm-table col.pm-c-acc {
    width: 4%;
}

.pm-table col.pm-c-op {
    width: 10.5%;
}

.pm-table th {
    position: static;
    height: 34px;
    padding: 0 8px;
    border-top: 0;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-align: left;
    white-space: nowrap;
}

.pm-table th.pm-th-num {
    text-align: right;
}

.pm-table td {
    height: 40px;
    padding: 4px 8px;
    overflow: hidden;
    border-bottom: 1px solid #f2f4f7;
    color: var(--text-soft);
    font-size: 12.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
    vertical-align: middle;
}

.pm-table tbody tr:hover td {
    background: #f3f7ff;
}

.pm-table tbody tr:last-child td {
    border-bottom: 0;
}

.pm-table td.pm-num {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

/* 模型列：名称 + id 两行，各自省略 */
.pm-model-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.pm-model-line :deep(.model-name-cell) {
    min-width: 0;
}

.pm-model-line :deep(.account-name),
.pm-model-line :deep(.account-sub) {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pm-model-line :deep(.account-sub) {
    margin-left: 0;
    font-size: 10.5px;
}

.pm-state {
    flex: 0 0 auto;
    height: 18px;
    padding: 0 6px;
    border: 1px solid #f5ddb0;
    border-radius: 99px;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    color: #b45309;
    font-size: 10px;
    font-weight: 600;
    line-height: 16px;
    white-space: nowrap;
}

/* 来源类型：主行 + 依据，两行都省略 */
.pm-verdict {
    line-height: 1.3;
}

.pm-meta-main {
    display: block;
    overflow: hidden;
    font-size: 12px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pm-meta-main.unknown {
    color: var(--muted);
}

.pm-meta-sub {
    display: block;
    overflow: hidden;
    color: var(--muted);
    font-size: 10.5px;
    line-height: 1.35;
    white-space: nowrap;
    text-overflow: ellipsis;
}

/* 默认规格：名称 + 参数两行 */
.pm-spec {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    line-height: 1.3;
}

.pm-spec-name {
    overflow: hidden;
    color: var(--text-soft);
    font-size: 12px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pm-spec-param {
    overflow: hidden;
    color: var(--muted);
    font-size: 10.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pm-select {
    width: 100%;
}

.pm-caps {
    display: flex;
    gap: 3px;
    overflow: hidden;
}

.pm-cap {
    display: inline-flex;
    align-items: center;
    height: 17px;
    padding: 0 5px;
    border: 1px solid #e2e7f1;
    border-radius: 99px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10px;
    font-weight: 600;
}

.pm-cap.on {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
}

.pm-cost {
    line-height: 1.3;
}

.pm-cost-text {
    display: block;
    overflow: hidden;
    color: var(--text-soft);
    font-family: var(--font-mono);
    font-size: 11px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pm-cost-source {
    display: block;
    overflow: hidden;
    color: var(--muted);
    font-size: 10px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pm-ops {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
}

.pm-ops .btn.small {
    height: 26px;
    padding: 0 8px;
    font-size: 11px;
}

.pm-muted {
    color: var(--muted);
    font-size: 11.5px;
}

/* 空态 / 骨架 */
.pm-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    margin: 12px 14px;
    padding: 44px 16px;
    border: 1px dashed #dfe5f1;
    border-radius: var(--radius);
    background-color: #fbfcff;
    background-image:
        radial-gradient(260px 120px at 50% 0%, rgba(79, 70, 229, 0.06) 0%, rgba(79, 70, 229, 0) 72%),
        linear-gradient(180deg, #ffffff 0%, #f8faff 100%);
    text-align: center;
}

.pm-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 40px;
    height: 40px;
    margin-bottom: 4px;
    border: 1px solid #e0e7ff;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.05),
        0 10px 22px -14px rgba(79, 70, 229, 0.5);
}

.pm-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.pm-empty-title {
    color: var(--text-soft);
    font-size: 13px;
    font-weight: 600;
}

.pm-empty-text {
    color: var(--muted);
    font-size: 12px;
}

.pm-skeleton {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 14px;
}

.pm-skeleton-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--panel);
}

.pm-sk {
    height: 12px;
    border-radius: 6px;
    background: linear-gradient(100deg, #eef1f6 20%, #f8faff 42%, #eef1f6 64%);
    background-size: 220% 100%;
    animation: pm-sk-shimmer 1.4s linear infinite;
}

.pm-sk-model {
    width: 18%;
}

.pm-sk-mid {
    width: 13%;
}

.pm-sk-tail {
    width: 32%;
    margin-left: auto;
}

@keyframes pm-sk-shimmer {
    0% {
        background-position: 130% 0;
    }

    100% {
        background-position: -30% 0;
    }
}

/* 保存条 / 页脚 */
.pm-savebar {
    position: sticky;
    bottom: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 14px;
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.94) 0%, rgba(249, 251, 255, 0.92) 100%);
    backdrop-filter: blur(6px);
}

.pm-savebar-text {
    min-width: 0;
}

.pm-savebar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.pm-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 14px;
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
    color: var(--muted);
    font-size: 11.5px;
}

/* 说明卡：与运行参数 / 规格档位页同一套软底细边 + 左侧色条 */
.plan-notice {
    border-color: #f5ddb0;
    border-radius: 9px;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    color: #92400e;
    box-shadow: inset 3px 0 0 rgba(217, 119, 6, 0.32);
}

.plan-notice.danger {
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
    box-shadow: inset 3px 0 0 rgba(220, 38, 38, 0.32);
}

.plan-notice.info {
    border-color: #c4e5f8;
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    color: #075985;
    box-shadow: inset 3px 0 0 rgba(14, 165, 233, 0.32);
}

/* 加模型弹窗 */
.pm-modal {
    border-radius: var(--radius);
    padding: 16px;
}

.pm-modal .acct-modal-title {
    font-size: 13px;
    font-weight: 600;
}

.pm-modal .acct-modal-sub {
    color: var(--muted);
    font-size: 12px;
}

.pm-modal .add-provider-card {
    border-radius: var(--radius-sm);
    background: var(--panel);
}

.pm-modal .add-provider-card:hover {
    border-color: var(--line-strong);
    background: var(--surface-2);
}

.pm-modal .add-model-table th {
    padding: 8px 10px;
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
}

.pm-modal .add-model-table td {
    padding: 6px 10px;
    color: var(--text-soft);
    font-size: 12.5px;
}

.pm-modal .add-model-table tbody tr:hover {
    background: #f3f7ff;
}

.pm-modal .cap {
    height: 17px;
    padding: 0 5px;
    border: 1px solid #e2e7f1;
    border-radius: 99px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10px;
    font-weight: 600;
}

.pm-modal .cap.on {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
}

@media (max-width: 1280px) {
    .pm-stats {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}

@media (prefers-reduced-motion: reduce) {
    .pm-sk {
        animation: none;
    }
}
</style>
