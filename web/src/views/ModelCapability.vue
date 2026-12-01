<script setup>
import { computed, onMounted, ref } from 'vue';
import { NCheckbox, NInput, NInputNumber, NSelect } from 'naive-ui';
import { useRoutingConfig } from '../composables/useRoutingConfig.js';
import { fetchGroupPlan, updatePoolModel } from '../api.js';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';
import { resolveModelGroup, normalizeModelId } from '../../../shared/modelMeta.js';

/**
 * 模型能力配置页：给池成员模型定「能力分」，调度器能力层按生效分挑模型。
 * 主表 = 模型家族行（池成员按归类映射 / 知识库条目归家族，-max 等变体并入各自家族），按生效分排序；
 * 每行可展开，成员（渠道 × 模型）逐条列出就地归类：来源三种——已配（精确渠道条）/ 通配（*|模型条，管所有渠道）/
 * 内置（知识库精确命中并入家族行，只前缀命中不并入）；「改归属」就地下拉，勾「应用到全部渠道」写成通配条
 * （命中顺序：精确条 > 通配条 > 内置猜法）；独立行（行键不是知识库条目键）行名直接显示行键，防与家族行重名；
 * 冗余条 = 删掉也不改变任何成员归属的映射，标灰、右上「清理冗余」弹窗确认后清；
 * 指向不在池里的渠道 × 模型的映射单独列「失效映射」区，不隐形；
 * 死成员（目录无此模型 / 已停用）行内直接「删」——直写网关池组并重读计划；活成员不动（增删走「模型档位」页）。
 * 归类映射（modelAliases）= 架构师断言，优先于内置猜法；
 * 双轨：权威参考分 = 知识库采集的官方基准分（只读，采不到如实显示「无」）；
 * 自定义分 = 架构师手填（0–100，留空 = 用权威参考分）。生效分 = 自定义 ?? 权威 ?? 无；
 * 没生效分的归「其他」组，调度按最小够用兜底。保存写 routing 配置的 modelCapability / modelAliases 字段（落库热生效）。
 */
const plan = ref({ pools: [] });
const loadingPlan = ref(false);
const keyword = ref('');

const {
    routing,
    original,
    saving,
    error,
    savedAt,
    dirtyCount,
    refresh,
    reset,
    save
} = useRoutingConfig({
    pick(current) {
        return {
            modelCapability: cleanScores(current.modelCapability),
            modelAliases: cleanAliases(current.modelAliases)
        };
    },
    diff(current, originalRouting) {
        return diffOf(current.modelCapability, originalRouting.modelCapability)
            + diffOf(current.modelAliases, originalRouting.modelAliases);
    }
});

/** 两个键值映射的差异数：键并集里值变了的条数（能力分 / 归类共用）。 */
function diffOf(left, right) {
    const l = left ?? {};
    const r = right ?? {};
    const keys = new Set([...Object.keys(l), ...Object.keys(r)]);
    let count = 0;
    for (const key of keys) {
        if (l[key] !== r[key]) {
            count += 1;
        }
    }
    return count;
}

/** 只留合法能力分（后端还会再校验一遍，这里先挡一道脏值）。 */
function cleanScores(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {};
    }
    const result = {};
    for (const [key, value] of Object.entries(input)) {
        const score = Number(value);
        if (key.trim() && Number.isFinite(score) && score >= 0 && score <= 100) {
            result[key.trim()] = score;
        }
    }
    return result;
}

/** 只留合法归类映射：键 = 渠道|归一化模型 id（渠道写 * = 通配全部渠道），值 = 归属行键；空键值丢弃。 */
function cleanAliases(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {};
    }
    const result = {};
    for (const [key, value] of Object.entries(input)) {
        const separator = key.indexOf('|');
        if (separator <= 0) {
            continue;
        }
        const provider = key.slice(0, separator).trim().toLowerCase();
        const model = normalizeModelId(key.slice(separator + 1));
        const target = normalizeModelId(value);
        if (provider && model && target) {
            result[`${provider}|${model}`] = target;
        }
    }
    return result;
}

/** 归类映射草稿（已归一化）：页面所有判定都吃这一份。 */
const aliasMap = computed(() => cleanAliases(routing.value.modelAliases));

/** 模型池成员摊平：pools[].members[] 一层结构，行归组 / 失效判定 / 冗余判定 / 删成员共用（带池 id）。 */
const poolMembers = computed(() => {
    const out = [];
    for (const pool of plan.value.pools ?? []) {
        for (const member of pool.members ?? []) {
            out.push({ ...member, poolId: pool.id ?? '' });
        }
    }
    return out;
});

/**
 * 冗余判定：把这条映射从草稿里删掉（其余原样），受影响成员的归属（行键 + 知识库条目）全部不变 = 冗余。
 * 受影响成员：精确条 = 池里这一个渠道 × 模型；通配条 = 池里所有没配精确条的同模型成员。
 * 池里找不到受影响成员（失效条）不判冗余，走「失效映射」区单独展示。
 */
function aliasRedundant(map, key) {
    const separator = key.indexOf('|');
    const provider = key.slice(0, separator);
    const model = key.slice(separator + 1);
    const affected = [];
    if (provider === '*') {
        for (const member of poolMembers.value) {
            if (normalizeModelId(member.model) !== model) {
                continue;
            }
            const p = String(member.provider ?? '').trim().toLowerCase();
            // 精确条优先于通配条：有精确条的成员不受这条通配影响
            if (Object.prototype.hasOwnProperty.call(map, `${p}|${model}`)) {
                continue;
            }
            affected.push(member);
        }
    } else {
        const member = poolMembers.value.find(m => String(m.provider ?? '').trim().toLowerCase() === provider
            && normalizeModelId(m.model) === model);
        if (member) {
            affected.push(member);
        }
    }
    if (affected.length === 0) {
        return false;
    }
    const without = { ...map };
    delete without[key];
    for (const member of affected) {
        const withAlias = resolveModelGroup(member.provider, member.model, map);
        const withoutAlias = resolveModelGroup(member.provider, member.model, without);
        if (withAlias.key !== withoutAlias.key
            || (withAlias.meta?.key ?? null) !== (withoutAlias.meta?.key ?? null)) {
            return false;
        }
    }
    return true;
}

/** 单个池成员的归类详情：来源（已配 / 通配 / 内置）、归属行、是否冗余。 */
function memberInfo(member, map) {
    const provider = String(member.provider ?? '').trim().toLowerCase();
    const model = normalizeModelId(member.model);
    const exactKey = `${provider}|${model}`;
    const wildKey = `*|${model}`;
    let source = 'built-in';
    let aliasKey = null;
    if (Object.prototype.hasOwnProperty.call(map, exactKey)) {
        source = 'exact';
        aliasKey = exactKey;
    } else if (Object.prototype.hasOwnProperty.call(map, wildKey)) {
        source = 'wild';
        aliasKey = wildKey;
    }
    const resolved = resolveModelGroup(member.provider, member.model, map);
    return {
        provider: member.provider,
        model: member.model,
        poolId: member.poolId ?? '',
        state: member.catalogState ?? 'ok',
        source,
        redundant: aliasKey ? aliasRedundant(map, aliasKey) : false,
        rowKey: resolved.key,
        meta: resolved.meta
    };
}

/**
 * 模型家族行：成员先过归类映射（架构师断言优先），没映射的按知识库条目归组；
 * 行键 = 调度器实际用的归属键（resolveModelGroup 的 key，能力分按它查找），
 * 每行带成员明细与来源统计（已配 / 通配 / 冗余）。
 */
const rows = computed(() => {
    const map = aliasMap.value;
    const map2 = new Map();
    for (const member of poolMembers.value) {
        const info = memberInfo(member, map);
        if (!info.rowKey) {
            continue;
        }
        if (!map2.has(info.rowKey)) {
            map2.set(info.rowKey, {
                key: info.rowKey,
                // 独立行：行键不是知识库条目键（例如未配归类的归一 id 行），行名改用行键防和家族行重名
                independent: info.meta ? info.meta.key !== info.rowKey : true,
                version: info.meta?.version ?? '',
                vendor: info.meta?.vendor ?? '',
                bench: info.meta?.bench ?? null,
                sample: member.model,
                members: [],
                usableCount: 0,
                exactCount: 0,
                wildCount: 0,
                redundantCount: 0
            });
        }
        const row = map2.get(info.rowKey);
        row.members.push(info);
        if (info.state === 'ok') {
            row.usableCount += 1;
        }
        if (info.source === 'exact') {
            row.exactCount += 1;
        } else if (info.source === 'wild') {
            row.wildCount += 1;
        }
        if (info.redundant) {
            row.redundantCount += 1;
        }
    }
    return [...map2.values()]
        .map(row => {
            const custom = customOf(row.key);
            const reference = row.bench && Number.isFinite(Number(row.bench.score)) ? Number(row.bench.score) : null;
            const effective = custom ?? reference;
            return { ...row, custom, reference, effective, explicitCount: row.exactCount + row.wildCount };
        })
        .sort((l, r) => {
            const left = l.effective ?? -1;
            const right = r.effective ?? -1;
            if (left !== right) {
                return right - left;
            }
            return l.key.localeCompare(r.key);
        });
});

/** 当前自定义分：没配返回 undefined（输入框显示空）。 */
function customOf(key) {
    const value = routing.value.modelCapability?.[key];
    return Number.isFinite(Number(value)) ? Number(value) : undefined;
}

/** 改自定义分：非法 / 清空 = 删除配置项（回到权威参考分或「其他」组）。 */
function setScore(row, value) {
    if (!routing.value.modelCapability || typeof routing.value.modelCapability !== 'object') {
        routing.value.modelCapability = {};
    }
    const num = Number(value);
    if (Number.isFinite(num) && num >= 0 && num <= 100) {
        routing.value.modelCapability[row.key] = num;
    } else {
        delete routing.value.modelCapability[row.key];
    }
}

/** 权威参考分文案：有分带基准名，没分如实写无。 */
function referenceText(row) {
    if (!row.reference) {
        return '无权威分';
    }
    return `${row.bench.score}${row.bench.unit ?? ''}（${row.bench.metric}）`;
}

/** 权威参考分悬停：基准名 + 来源 + 采集日期 + 口径提醒。 */
function referenceTitle(row) {
    if (!row.bench) {
        return '官方页 / 权威榜单没采到可比分数，建议用自定义分裁定';
    }
    return [
        `基准：${row.bench.metric}`,
        `来源：${row.bench.source ?? '未记录'}`,
        `采集：${row.bench.checkedAt ?? '未记录'}`,
        '',
        '各家基准口径不同，跨模型比分数仅供参考，最终以自定义分为准'
    ].join('\n');
}

/** 行头悬停：成员清单（渠道 / 模型）。 */
function rowMembersTitle(row) {
    return row.members.map(m => `${m.provider} / ${m.model}`).join('\n');
}

/** 成员来源徽标文案。 */
function memberSourceText(info) {
    if (info.source === 'exact') {
        return '已配';
    }
    if (info.source === 'wild') {
        return '通配';
    }
    return '内置';
}

/** 成员来源徽标样式。 */
function memberSourceClass(info) {
    if (info.source === 'exact') {
        return 'cap-badge-exact';
    }
    if (info.source === 'wild') {
        return 'cap-badge-wild';
    }
    return 'cap-badge-builtin';
}

/** 「清」按钮悬停文案：精确条与通配条删掉后的效果不同。 */
function clearTitle(info) {
    if (info.source === 'exact') {
        return '删掉这条映射，该渠道该模型回到内置猜法（未保存可还原）';
    }
    return '删掉通配条，该模型所有未精确配的渠道回到内置猜法（未保存可还原）';
}

/** 成员状态文案：死成员（已停用 / 目录无此模型）行内可「删」。 */
function memberStateText(info) {
    if (info.state === 'disabled') {
        return '已停用';
    }
    return '目录无此模型';
}

/* ── 删死成员：直写网关池组，不走本页草稿保存 ─────────── */

/** 正在删的成员键（provider|模型|池）与失败提示。 */
const removing = ref('');
const memberError = ref('');

/** 成员唯一键：渠道|模型|池（删除按钮忙碌态用）。 */
function memberKey(info) {
    return `${info.provider}|${info.model}|${info.poolId}`;
}

/** 从池里删掉一个死成员（目录无此模型 / 已停用）：直写网关池组，成功后重读计划。 */
async function removeMember(m) {
    removing.value = memberKey(m);
    memberError.value = '';
    try {
        await updatePoolModel({ provider: m.provider, model: m.model, action: 'remove', poolId: m.poolId });
        await pullPlan();
    } catch (e) {
        memberError.value = `删成员失败：${e.message || e}`;
    } finally {
        removing.value = '';
    }
}

const filteredRows = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    if (!kw) {
        return rows.value;
    }
    return rows.value.filter(row => `${row.key} ${row.version} ${row.vendor} ${row.members.map(m => `${m.provider} / ${m.model}`).join(' ')}`.toLowerCase().includes(kw));
});

const scoredCount = computed(() => rows.value.filter(row => row.effective !== null && row.effective !== undefined).length);

/* ── 冗余 / 失效映射治理 ─────────────────────────────── */

/** 冗余条清单（弹窗用）：删掉也不改变任何成员归属的映射。 */
const redundantEntries = computed(() => {
    const map = aliasMap.value;
    const out = [];
    for (const [key, target] of Object.entries(map)) {
        if (aliasRedundant(map, key)) {
            const separator = key.indexOf('|');
            out.push({
                key,
                provider: key.slice(0, separator),
                model: key.slice(separator + 1),
                target,
                isWild: key.slice(0, separator) === '*'
            });
        }
    }
    return out;
});

/** 失效映射清单：指向的渠道 × 模型不在当前模型池里（不参与调度；池里出现会自动生效）。 */
const orphanEntries = computed(() => {
    const map = aliasMap.value;
    const out = [];
    for (const [key, target] of Object.entries(map)) {
        const separator = key.indexOf('|');
        const provider = key.slice(0, separator);
        const model = key.slice(separator + 1);
        if (provider === '*') {
            const used = poolMembers.value.some(m => normalizeModelId(m.model) === model);
            if (!used) {
                out.push({ key, provider, model, target, isWild: true });
            }
        } else {
            const used = poolMembers.value.some(m => String(m.provider ?? '').trim().toLowerCase() === provider
                && normalizeModelId(m.model) === model);
            if (!used) {
                out.push({ key, provider, model, target, isWild: false });
            }
        }
    }
    return out;
});

/** 无主的自定义分：键不对应任何当前家族行（行并掉 / 成员走光后的残留），列出来可删。 */
const orphanScores = computed(() => {
    if (poolMembers.value.length === 0) {
        return [];   // 池还没读到：行不齐，先不判无主
    }
    const rowKeys = new Set(rows.value.map(row => row.key));
    const out = [];
    for (const [key, value] of Object.entries(cleanScores(routing.value.modelCapability))) {
        if (!rowKeys.has(key)) {
            out.push({ key, value });
        }
    }
    return out;
});

/** 删一条无主的自定义分（草稿层删键）。 */
function removeScoreKey(key) {
    if (routing.value.modelCapability && typeof routing.value.modelCapability === 'object' && !Array.isArray(routing.value.modelCapability)) {
        delete routing.value.modelCapability[key];
    }
}

const stats = computed(() => {
    const aliasHint = redundantEntries.value.length === 0 && orphanEntries.value.length === 0
        ? '全部在生效（展开家族行逐条可见）'
        : `冗余 ${redundantEntries.value.length} · 失效 ${orphanEntries.value.length} · 右上「清理冗余」`;
    return [
        { label: '模型家族', value: rows.value.length, hint: '池成员按归类映射 / 内置条目归组' },
        { label: '有生效分', value: scoredCount.value, hint: '自定义或权威参考' },
        { label: '其他组', value: rows.value.length - scoredCount.value, hint: '没分的模型，调度按最小够用兜底' },
        { label: '归类映射', value: Object.keys(aliasMap.value).length, hint: aliasHint }
    ];
});

/** 拉模型池成员（只读，失败保留上次数据）。 */
async function pullPlan() {
    loadingPlan.value = true;
    try {
        const payload = await fetchGroupPlan();
        plan.value = { pools: Array.isArray(payload.pools) ? payload.pools : [] };
    } catch {
        // 保留上次数据
    } finally {
        loadingPlan.value = false;
    }
}

/* ── 家族行展开：成员逐条归类 ─────────────────────────── */

/** 展开状态：行键 → 是否展开（草稿变化不重置，方便连续改）。 */
const openRows = ref({});

function toggleRow(key) {
    openRows.value[key] = !openRows.value[key];
}

/* ── 就地改归属：一次只编辑一个成员 ───────────────────── */

const editing = ref(null);   // { member }：正在改的成员详情（展开区里那条）
const editTarget = ref('');
const editAll = ref(false);

/** 归属行下拉选项：现有能力行键；也允许直接输入新 id（独立成行）。 */
const rowKeyOptions = computed(() => rows.value.map(row => ({ label: row.key, value: row.key })));

/** 正在改的模型已有的单渠道条数（勾「应用到全部渠道」时会一并清掉）。 */
const editExactCount = computed(() => {
    if (!editing.value) {
        return 0;
    }
    const model = normalizeModelId(editing.value.member.model);
    let count = 0;
    for (const key of Object.keys(aliasMap.value)) {
        const separator = key.indexOf('|');
        if (key.slice(0, separator) !== '*' && key.slice(separator + 1) === model) {
            count += 1;
        }
    }
    return count;
});

/** 勾「应用到全部渠道」时的说明：写成通配条，已有的单渠道条会优先于通配、必须一并清掉。 */
const editAllHint = computed(() => {
    if (!editing.value) {
        return '';
    }
    const model = normalizeModelId(editing.value.member.model);
    return `写成通配条 *|${model} 管所有渠道；该模型已有的单渠道条 ${editExactCount.value} 条会一并清掉（否则它们优先，通配等于没写）`;
});

/** 归类草稿：确保 routing.modelAliases 是普通对象后返回它（改动都落这里，保存才生效）。 */
function draftAliases() {
    if (!routing.value.modelAliases || typeof routing.value.modelAliases !== 'object' || Array.isArray(routing.value.modelAliases)) {
        routing.value.modelAliases = {};
    }
    return routing.value.modelAliases;
}

function startEdit(member) {
    editing.value = { member };
    editTarget.value = member.rowKey;
    editAll.value = false;
}

function closeEdit() {
    editing.value = null;
    editTarget.value = '';
    editAll.value = false;
}

/** 保存改归属：写精确渠道条；勾「应用到全部渠道」则清掉该模型单渠道条后写通配条。 */
function commitEdit() {
    const member = editing.value?.member;
    const target = normalizeModelId(editTarget.value);
    if (!member || !target) {
        return;
    }
    const model = normalizeModelId(member.model);
    const provider = String(member.provider ?? '').trim().toLowerCase();
    const draft = draftAliases();
    if (editAll.value) {
        // 通配条管所有渠道：先清掉该模型已有的单渠道条（否则它们优先，通配等于没写）
        for (const key of Object.keys(draft)) {
            if (key.slice(key.indexOf('|') + 1) === model) {
                delete draft[key];
            }
        }
        draft[`*|${model}`] = target;
    } else {
        draft[`${provider}|${model}`] = target;
    }
    closeEdit();
}

/** 清掉成员上的映射（草稿层删键；未保存可「还原」撤销）。 */
function clearMemberAlias(member) {
    const draft = draftAliases();
    if (member.source === 'exact') {
        delete draft[`${String(member.provider ?? '').trim().toLowerCase()}|${normalizeModelId(member.model)}`];
    } else if (member.source === 'wild') {
        delete draft[`*|${normalizeModelId(member.model)}`];
    }
}

/* ── 冗余清理弹窗 / 失效映射删条 ─────────────────────── */

const cleanOpen = ref(false);

/** 删一条映射（草稿层删键；未保存可「还原」撤销）。 */
function removeAliasKey(key) {
    delete draftAliases()[key];
}

/** 全部清理：按弹窗里的清单快照删（删完清单会随计算属性缩短）。 */
function confirmCleanup() {
    const list = redundantEntries.value.slice(0);
    const draft = draftAliases();
    for (const entry of list) {
        delete draft[entry.key];
    }
    cleanOpen.value = false;
}

/** 还原：配置回到上次装载值。 */
function resetAll() {
    reset();
}

/** 保存：成功后配置装载值刷新，归类草稿随 routing 生效。 */
async function saveAll() {
    await save();
}

onMounted(() => {
    refresh();
    pullPlan();
    // 渠道中文名走共享缓存，读不到就先显示 id
    ensureChannelMeta().catch(() => {});
});
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="模型 / 厂牌 / 渠道…"
                        class="acct-search"
                    />
                </div>
                <span class="muted-text acct-toolbar-note">
                    生效分 = 自定义 ?? 权威参考；没分的归「其他」组，调度按最小够用兜底；展开家族行逐成员归类。调度时官方直转渠道维持模型原分，中转站渠道减 5 分；本页显示模型基础分，渠道级减完的分看「模型排序」页
                </span>
                <div class="acct-toolbar-actions">
                    <span v-if="savedAt" class="refresh-note">已保存 · 新分即时参与选路</span>
                    <button
                        class="btn small"
                        :disabled="redundantEntries.length === 0 && orphanScores.length === 0"
                        title="删掉冗余映射 / 无主的自定义分（弹窗里确认）"
                        @click="cleanOpen = true"
                    >
                        清理冗余<template v-if="redundantEntries.length > 0 || orphanScores.length > 0">（{{ redundantEntries.length + orphanScores.length }}）</template>
                    </button>
                    <button class="btn small" :disabled="loadingPlan" @click="pullPlan">刷新</button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">{{ error }}</div>
            <div v-if="memberError" class="plan-notice danger">{{ memberError }}</div>

            <div class="stat-grid stat-grid-4">
                <div v-for="item in stats" :key="item.label" class="stat-card">
                    <div class="stat-label">{{ item.label }}</div>
                    <div class="stat-value">{{ item.value }}</div>
                    <div class="stat-hint">{{ item.hint }}</div>
                </div>
            </div>

            <div v-if="filteredRows.length === 0" class="empty acct-empty">还没有读到模型池，点右上角「刷新」试试</div>

            <div v-else class="acct-scroll">
                <table class="models-table capability-table">
                    <colgroup>
                        <col class="c-model" />
                        <col class="c-vendor" />
                        <col class="c-bench" />
                        <col class="c-custom" />
                        <col class="c-effective" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>模型</th>
                            <th>厂牌</th>
                            <th title="内置收集的官方基准分（只读）。各家口径不同，跨模型比分数仅供参考">权威参考分</th>
                            <th title="0–100，留空 = 用权威参考分；清空 = 回到权威参考分或「其他」组">自定义分</th>
                            <th title="本页显示模型基础分（自定义 ?? 权威参考）。调度时官方直转渠道维持原分，中转站渠道减 5 分；渠道级减完的分看「模型排序」页。跨渠道选路先看渠道顺位（能力档位，小能力模型所在渠道先试），同档再按实测分 → 官方直转 → 换号档排">生效分</th>
                        </tr>
                    </thead>
                    <tbody>
                        <template v-for="row in filteredRows" :key="row.key">
                            <tr :class="{ 'row-disabled': row.usableCount === 0 }">
                                <td>
                                    <div class="model-cell">
                                        <span class="plan-model-line">
                                            <button
                                                type="button"
                                                class="cap-toggle"
                                                :title="openRows[row.key] ? '收起成员' : '展开成员，逐条归类'"
                                                @click="toggleRow(row.key)"
                                            >{{ openRows[row.key] ? '▾' : '▸' }}</button>
                                            <span class="account-name model-name" :title="row.sample">{{ row.independent ? row.key : (row.version ? row.version : row.key) }}</span>
                                            <span v-if="row.explicitCount > 0" class="state-badge alias-badge" title="这一行有架构师配置的归类映射（展开成员可逐条改）">归类</span>
                                        </span>
                                        <span class="account-sub model-id" :title="rowMembersTitle(row)">
                                            {{ row.key }} · 成员 {{ row.members.length }} · 可用 {{ row.usableCount }}<template v-if="row.explicitCount > 0"> · 已配 {{ row.explicitCount }}</template><template v-if="row.redundantCount > 0"> · 冗余 {{ row.redundantCount }}</template>
                                        </span>
                                    </div>
                                </td>
                                <td>{{ row.vendor ? row.vendor : '—' }}</td>
                                <td class="meta-cell" :title="referenceTitle(row)">
                                    <span class="meta-main" :class="{ unknown: !row.reference }">{{ referenceText(row) }}</span>
                                </td>
                                <td>
                                    <n-input-number
                                        :value="row.custom"
                                        size="small"
                                        :min="0"
                                        :max="100"
                                        clearable
                                        placeholder="留空用权威"
                                        class="score-input"
                                        @update:value="value => setScore(row, value)"
                                    />
                                </td>
                                <td>
                                    <span v-if="row.effective !== null && row.effective !== undefined" class="score-badge">{{ row.effective }}</span>
                                    <span v-else class="muted-text">其他组</span>
                                </td>
                            </tr>
                            <tr v-if="openRows[row.key]" class="cap-members-row">
                                <td colspan="5">
                                    <div class="cap-members">
                                        <table class="cap-members-table">
                                            <colgroup>
                                                <col class="cap-col-provider" />
                                                <col class="cap-col-model" />
                                                <col class="cap-col-row" />
                                                <col class="cap-col-source" />
                                                <col class="cap-col-ops" />
                                            </colgroup>
                                            <thead>
                                                <tr>
                                                    <th>渠道</th>
                                                    <th>模型</th>
                                                    <th>归属行</th>
                                                    <th>来源</th>
                                                    <th>操作</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                <tr v-for="(m, mi) in row.members" :key="mi" :class="{ 'cap-member-dim': m.redundant }">
                                                    <td>
                                                        <span class="cap-provider-cell">
                                                            <ProviderLogo :provider="m.provider" :label="providerLabel(m.provider)" :size="16" :radius="4" />
                                                            <span class="add-model-name" :title="m.provider">{{ providerLabel(m.provider) }}</span>
                                                        </span>
                                                        <span class="account-sub">{{ m.provider }}</span>
                                                    </td>
                                                    <td>
                                                        <span class="add-model-name" :title="m.model">{{ m.model }}</span>
                                                        <span v-if="m.state !== 'ok'" class="account-sub">{{ memberStateText(m) }}</span>
                                                    </td>
                                                    <td>
                                                        <span class="plan-tier">{{ m.rowKey }}</span>
                                                        <span v-if="m.redundant" class="cap-redundant-note">与不配一致 · 删了不变</span>
                                                    </td>
                                                    <td>
                                                        <span class="cap-badge" :class="memberSourceClass(m)">{{ memberSourceText(m) }}</span>
                                                    </td>
                                                    <td class="cap-member-ops">
                                                        <button class="btn small" title="改这条的归属行（草稿，底部「保存」生效）" @click="startEdit(m)">改</button>
                                                        <button
                                                            v-if="m.source !== 'built-in'"
                                                            class="btn small"
                                                            :title="clearTitle(m)"
                                                            @click="clearMemberAlias(m)"
                                                        >清</button>
                                                        <button
                                                            v-if="m.state !== 'ok'"
                                                            class="btn small"
                                                            :disabled="removing === memberKey(m)"
                                                            title="从网关池组里删掉这个死成员（目录无此模型 / 已停用）：直写网关，不走本页草稿保存"
                                                            @click="removeMember(m)"
                                                        >{{ removing === memberKey(m) ? '删中…' : '删' }}</button>
                                                    </td>
                                                </tr>
                                            </tbody>
                                        </table>

                                        <!-- 就地改归属编辑条：勾「应用到全部渠道」写成通配条 -->
                                        <div v-if="editing && editing.member.rowKey === row.key" class="cap-member-editor">
                                            <span class="cap-editor-label">改归属</span>
                                            <span class="cap-editor-member" :title="editing.member.provider + ' / ' + editing.member.model">
                                                {{ providerLabel(editing.member.provider) }} / {{ editing.member.model }}
                                            </span>
                                            <span class="muted-text">→</span>
                                            <n-select
                                                v-model:value="editTarget"
                                                size="small"
                                                filterable
                                                tag
                                                clearable
                                                placeholder="现有行键 / 输入独立 id"
                                                :options="rowKeyOptions"
                                                class="cap-editor-select"
                                            />
                                            <label class="cap-editor-all" title="写成通配条 *|模型：一条管所有渠道（精确条优先于通配条）">
                                                <n-checkbox v-model:checked="editAll" size="small" />
                                                <span>应用到全部渠道</span>
                                            </label>
                                            <button class="btn small primary" :disabled="!editTarget" @click="commitEdit">保存改动</button>
                                            <button class="btn small" @click="closeEdit">取消</button>
                                            <span v-if="editAll" class="account-sub cap-editor-hint">{{ editAllHint }}</span>
                                        </div>
                                    </div>
                                </td>
                            </tr>
                        </template>
                    </tbody>
                </table>
            </div>

            <!-- 失效映射：指向的渠道 × 模型不在当前池里，不隐形、可删 -->
            <div v-if="orphanEntries.length > 0" class="cap-orphan">
                <div class="cap-orphan-head">失效映射 {{ orphanEntries.length }} 条 · 指向的渠道 × 模型不在当前模型池里，不参与调度；池里出现会自动生效</div>
                <table class="plan-table">
                    <thead>
                        <tr>
                            <th>渠道</th>
                            <th>模型</th>
                            <th>归到</th>
                            <th>操作</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="entry in orphanEntries" :key="entry.key">
                            <td>
                                <template v-if="entry.isWild">*（全部渠道）</template>
                                <template v-else>{{ providerLabel(entry.provider) }}</template>
                                <span class="account-sub">{{ entry.provider }}</span>
                            </td>
                            <td class="add-model-name" :title="entry.model">{{ entry.model }}</td>
                            <td><span class="plan-tier">{{ entry.target }}</span></td>
                            <td><button class="btn small" title="从草稿里删掉这条失效映射" @click="removeAliasKey(entry.key)">删</button></td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <div class="save-bar">
                <div class="save-bar-text">
                    <span v-if="dirtyCount > 0" class="chip status warn"><i class="chip-dot"></i>未保存 {{ dirtyCount }} 处修改</span>
                    <span v-else class="muted-text">没有未保存的修改</span>
                </div>
                <div class="save-bar-actions">
                    <button class="btn small" :disabled="saving || dirtyCount === 0" @click="resetAll">还原</button>
                    <button class="btn small primary" :disabled="saving || dirtyCount === 0" @click="saveAll">
                        {{ saving ? '保存中…' : '保存' }}
                    </button>
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">保存写配置库 modelCapability + modelAliases 字段 · 调度器热加载即时生效</span>
                <span class="footer-note">跨渠道排序：渠道顺位 → 实测分 → 官方直转 → 换号档 → 进行中 · 渠道顺位按能力档位排（小能力模型所在渠道先试）</span>
            </div>

            <!-- 冗余清理弹窗：删前过目，确认才动草稿 -->
            <div v-if="cleanOpen" class="acct-modal-mask" @click.self="cleanOpen = false">
                <div class="acct-modal cap-clean-modal" role="dialog" aria-label="清理冗余映射">
                    <div class="acct-modal-head">
                        <div>
                            <div class="acct-modal-title">清理冗余</div>
                            <div class="acct-modal-sub">冗余映射 = 删掉也不改变任何成员归属 · 无主分 = 没有成员再用到 · 只动草稿，底部「保存」才生效</div>
                        </div>
                        <button class="btn small" @click="cleanOpen = false">关闭</button>
                    </div>
                    <div v-if="redundantEntries.length === 0 && orphanScores.length === 0" class="empty acct-empty">没有冗余条，也没有无主的分</div>
                    <template v-else>
                        <template v-if="redundantEntries.length > 0">
                            <div class="cap-clean-section">冗余归类映射 {{ redundantEntries.length }} 条</div>
                            <table class="plan-table cap-clean-table">
                                <thead>
                                    <tr>
                                        <th>渠道</th>
                                        <th>模型</th>
                                        <th>归到</th>
                                        <th>操作</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-for="entry in redundantEntries" :key="entry.key">
                                        <td>
                                            <template v-if="entry.isWild">*（全部渠道）</template>
                                            <template v-else>{{ providerLabel(entry.provider) }}</template>
                                            <span class="account-sub">{{ entry.provider }}</span>
                                        </td>
                                        <td class="add-model-name" :title="entry.model">{{ entry.model }}</td>
                                        <td><span class="plan-tier">{{ entry.target }}</span></td>
                                        <td><button class="btn small" title="从草稿里删掉这条冗余映射" @click="removeAliasKey(entry.key)">删</button></td>
                                    </tr>
                                </tbody>
                            </table>
                            <div class="cap-clean-foot">
                                <button class="btn small primary" @click="confirmCleanup">
                                    全部清理（{{ redundantEntries.length }}）
                                </button>
                            </div>
                        </template>
                        <template v-if="orphanScores.length > 0">
                            <div class="cap-clean-section">无主的自定义分 {{ orphanScores.length }} 条 · 没有成员再用到这个键，可删</div>
                            <table class="plan-table cap-clean-table">
                                <thead>
                                    <tr>
                                        <th>行键</th>
                                        <th>分数</th>
                                        <th>操作</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-for="item in orphanScores" :key="item.key">
                                        <td class="add-model-name" :title="item.key">{{ item.key }}</td>
                                        <td>{{ item.value }}</td>
                                        <td><button class="btn small" title="从草稿里删掉这条无主分" @click="removeScoreKey(item.key)">删</button></td>
                                    </tr>
                                </tbody>
                            </table>
                        </template>
                    </template>
                </div>
            </div>
        </section>
    </div>
</template>
