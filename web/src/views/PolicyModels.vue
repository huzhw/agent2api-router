<script setup>
import { computed, onMounted, ref } from 'vue';
import { NInput, NSelect } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import ChannelRail from '../components/ChannelRail.vue';
import { ensureIcons } from '../icons.js';
import { providerTint } from '../providerTint.js';
import { useRoutingConfig } from '../composables/useRoutingConfig.js';
import { ensureChannelMeta, providerLabel, providerRank, useChannelMeta } from '../composables/useChannelMeta.js';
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
                    accounts: 0
                });
            }
            map.get(key).accounts += (member.accounts ?? []).length;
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
        await pullAll();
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
 * 一键修正：先移出失效 id，再加入建议的启用 id，两步都经后端写网关池组。
 * add 失败时（例如该渠道此刻没有可用账号）这个成员会从池里消失 —— 页面重读后直接看得到，不静默。
 */
async function doFix(row) {
    const target = fixTargetOf(row);
    if (!target) {
        return;
    }
    acting.value = true;
    actionError.value = '';
    try {
        await updatePoolModel({ provider: row.provider, model: row.model, action: 'remove' });
        await updatePoolModel({ provider: row.provider, model: target, action: 'add' });
    } catch (e) {
        actionError.value = e.message || String(e);
    } finally {
        await pullAll();
        acting.value = false;
    }
}

async function doRemove(row) {
    acting.value = true;
    actionError.value = '';
    try {
        await updatePoolModel({ provider: row.provider, model: row.model, action: 'remove' });
        await pullAll();
    } catch (e) {
        actionError.value = e.message || String(e);
    } finally {
        acting.value = false;
    }
}

onMounted(() => {
    pullAll();
    ensureIcons();
});
</script>

<template>
    <div class="account-page page-with-rail">
        <ChannelRail :items="railItems" />
        <section class="acct-panel">
            <div class="acct-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="渠道 / 模型…"
                        class="acct-search"
                    />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">规格来源</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: filter === 'all' }" @click="filter = 'all'">全部</button>
                        <button class="seg-btn" :class="{ active: filter === 'default' }" @click="filter = 'default'">跟随默认</button>
                        <button class="seg-btn" :class="{ active: filter === 'custom' }" @click="filter = 'custom'">自定义</button>
                    </div>
                </div>
                <span class="muted-text acct-toolbar-note">显示 {{ shownRows }} / {{ rows.length }} 个模型</span>
                <div class="acct-toolbar-actions">
                    <span v-if="savedAt" class="refresh-note">已保存 · {{ fmtClock(savedAt) }}</span>
                    <span class="refresh-note">配置版本 {{ db?.revision ?? '—' }}</span>
                    <button class="btn small" :disabled="loadingPlan" @click="pullAll">刷新</button>
                    <button class="btn small" @click="openAdd">加模型</button>
                </div>
            </div>

            <div v-if="source === 'file'" class="plan-notice danger">
                数据库不可用，当前使用本地文件配置；保存会失败，等数据库恢复后点「刷新」再改。
            </div>
            <div v-if="error" class="plan-notice danger">保存失败：{{ error }}</div>
            <div v-if="actionError" class="plan-notice danger">操作失败：{{ actionError }}</div>

            <div class="stat-grid stat-grid-4">
                <div v-for="item in stats" :key="item.label" class="stat-card">
                    <div class="stat-label">{{ item.label }}</div>
                    <div class="stat-value">{{ item.value }}</div>
                    <div class="stat-hint">{{ item.hint }}</div>
                </div>
            </div>

            <div v-if="groups.length === 0" class="empty acct-empty">没有匹配的模型</div>

            <div v-else class="acct-scroll">
                <section
                    v-for="group in groups"
                    :key="group.id"
                    class="channel-section channel-tinted"
                    :data-channel-id="group.id"
                    :style="providerTint(group.id)"
                >
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <ProviderLogo :provider="group.id" :label="group.label" :size="24" :radius="6" />
                            <div>
                                <div class="channel-name">{{ group.label }}</div>
                                <div class="channel-id">{{ group.id }}</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ group.rows.length }} 个模型</span>
                            <span v-if="group.customCount" class="chip status warn">
                                <i class="chip-dot"></i>自定义 {{ group.customCount }}
                            </span>
                            <button class="btn small" @click="toggleProvider(group.id)">
                                {{ collapsed[group.id] ? '展开' : '折叠' }}
                            </button>
                        </div>
                    </div>
                    <table v-if="!collapsed[group.id]" class="plan-table plan-cfg-table mapping-table">
                        <colgroup>
                            <col class="c-model" />
                            <col class="c-verdict" />
                            <col class="c-weight" />
                            <col class="c-default" />
                            <col class="c-custom" />
                            <col class="c-ctx" />
                            <col class="c-out" />
                            <col class="c-caps" />
                            <col class="c-cost" />
                            <col class="c-acc" />
                            <col class="c-op" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>模型</th>
                                <th title="来源类型：官转 = 厂牌官方直转；官渠·自部署 = 官方自建算力；官渠·转售 = 官方转售第三方；官渠·未证 = 上游形态未证实；无法确认 = 黑箱 / 未收录">来源类型</th>
                                <th title="精度档：按厂牌官方发布口径归类，回答「是不是满血」。原版 = 官方发布格式；官方量化 = INT4/INT8/W8A8 等；轻量档 = Flash/Turbo/Lite/highspeed；未公开 = 查不到口径">精度档</th>
                                <th title="按模型上下文 / 输出能力算出的最高档；够到第 N 档，第 1–N 档都自动覆盖，不需要逐档配置">最高可服务规格（按能力）</th>
                                <th title="选一条 = 把这个模型的最高档限到这条，以下各档仍然可服务">自定义规格（不选=跟随默认）</th>
                                <th>上下文窗口</th>
                                <th>最大输出 Token</th>
                                <th title="文本=对话模型；视觉 / 思考 / 工具按模型清单声明">能力</th>
                                <th title="输入 / 输出单价，悬停看计价来源与缓存明细">成本</th>
                                <th>账号</th>
                                <th></th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in group.rows" :key="row.key">
                                <td>
                                    <div class="plan-model-line">
                                        <ModelName :provider="row.provider" :model="row.model" />
                                        <span
                                            v-if="row.catalogState !== 'ok'"
                                            class="state-badge"
                                            :title="row.catalogState === 'disabled'
                                                ? '这个模型在渠道上已停用，调度器会跳过它，挂着的号用不上'
                                                : '模型清单里没有这个 id，多半是渠道改了模型名、池里没跟上'"
                                        >{{ catalogStateText(row.catalogState) }}</span>
                                    </div>
                                </td>
                                <td class="meta-cell" :title="verdictTitle(row.verdict)">
                                    <span class="meta-main" :class="{ unknown: row.verdict.unknown }">{{ routeText(row.verdict.route?.verdict) }}</span>
                                    <span class="meta-sub">{{ row.verdict.unknown ? row.verdict.basisLine : row.verdict.verdictLine }}</span>
                                </td>
                                <td>
                                    <span class="chip" :class="weightChip(row.verdict.weight)">
                                        <i class="chip-dot"></i>{{ row.verdict.weight }}
                                    </span>
                                </td>
                                <td :title="row.autoTier > 0 ? '最高够到这一档，以下各档自动覆盖' : '模型评分不满足任何一条规格'">
                                    <div v-if="row.autoTier > 0" class="spec-default">
                                        <span class="spec-name">{{ coverageText(row.autoTier) }}</span>
                                        <span class="spec-param">{{ tiers[row.autoTier - 1]?.label }} · 上下文 {{ fmtTokens(tiers[row.autoTier - 1]?.context) }} / 输出 {{ fmtTokens(tiers[row.autoTier - 1]?.output) }}</span>
                                    </div>
                                    <span v-else class="muted-text">没有够用的规格</span>
                                </td>
                                <td>
                                    <n-select
                                        :value="tierValue(row)"
                                        size="small"
                                        :options="tierOptionsFor(row)"
                                        class="cfg-select"
                                        @update:value="value => setTier(row, value)"
                                    />
                                </td>
                                <td class="num" :title="String(row.capabilities?.maxInputTokens ?? '')">
                                    {{ fmtTokens(row.capabilities?.maxInputTokens) }}
                                </td>
                                <td class="num" :title="String(row.capabilities?.maxOutputTokens ?? '')">
                                    {{ fmtTokens(row.capabilities?.maxOutputTokens) }}
                                </td>
                                <td>
                                    <div class="cap-cell">
                                        <span class="cap" :class="{ on: row.capabilities }">文本</span>
                                        <span class="cap" :class="{ on: row.capabilities?.supportsImages }">视觉</span>
                                        <span class="cap" :class="{ on: row.capabilities?.supportsReasoning }">思考</span>
                                        <span class="cap" :class="{ on: row.capabilities?.supportsToolCall }">工具</span>
                                    </div>
                                </td>
                                <td class="cost-cell" :title="row.pricing ? costTitle(row.pricing, catalogPricing) : '模型清单里没有这个模型（或目录还没读到）'">
                                    <template v-if="row.pricing && row.pricing.priced">
                                        <span class="cost-text">{{ priceText(row.pricing.input, row.pricing, catalogPricing) }} / {{ priceText(row.pricing.output, row.pricing, catalogPricing) }}</span>
                                        <span class="cost-source">{{ sourceLabel(row.pricing.source) }}</span>
                                    </template>
                                    <span v-else-if="row.pricing" class="muted-text">未定价</span>
                                    <span v-else class="muted-text">—</span>
                                </td>
                                <td class="num">{{ row.accounts }}</td>
                                <td>
                                    <button
                                        v-if="row.fixTarget"
                                        class="btn small"
                                        :disabled="acting"
                                        :title="`移出失效的 ${row.model}，换成同渠道已启用的 ${row.fixTarget}`"
                                        @click="doFix(row)"
                                    >换成 {{ row.fixTarget }}</button>
                                    <button class="btn small danger-text" :disabled="acting" title="从能力档位移出这个模型（顺带清掉它的单账号通道）" @click="doRemove(row)">移出</button>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="save-bar">
                <div class="save-bar-text">
                    <span v-if="dirtyCount > 0" class="chip status warn"><i class="chip-dot"></i>未保存 {{ dirtyCount }} 处修改</span>
                    <span v-else class="muted-text">没有未保存的修改</span>
                </div>
                <div class="save-bar-actions">
                    <button class="btn small" :disabled="saving || dirtyCount === 0" @click="reset">还原</button>
                    <button class="btn small primary" :disabled="saving || dirtyCount === 0" @click="save">
                        {{ saving ? '保存中…' : '保存' }}
                    </button>
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">保存后立即生效；「加模型 / 移出」会同步到网关</span>
                <span class="footer-note">改错了点「刷新」能拿回当前保存的值</span>
            </div>
        </section>

        <!-- 加模型弹窗：先选渠道，再选模型，数据都来自模型清单 -->
        <div v-if="showAdd" class="acct-modal-mask" @click.self="closeAdd">
            <div class="acct-modal add-modal" role="dialog" aria-label="加模型">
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
                            class="acct-search"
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
                                        <span v-if="model.inPool" class="chip status muted"><i class="chip-dot"></i>已在池</span>
                                        <span v-else-if="addModel === model.id" class="chip status info"><i class="chip-dot"></i>已选</span>
                                        <span v-else class="muted-text">可选</span>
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
