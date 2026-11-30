<script setup>
import { computed, onMounted, ref } from 'vue';
import { NInput, NInputNumber, NSelect } from 'naive-ui';
import { useRoutingConfig } from '../composables/useRoutingConfig.js';
import { fetchGroupPlan } from '../api.js';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';
import { resolveModelGroup, normalizeModelId } from '../../../shared/modelMeta.js';

/**
 * 模型能力配置页：给池成员模型定「能力分」，调度器能力层按生效分挑模型。
 * 数据源 = 模型池成员（真被调度的那批），按归类映射 / 知识库条目归家族（-max 等变体并入各自家族）；
 * 归类映射（modelAliases）= 架构师断言「渠道上的模型归到哪一行」（键 = 渠道|模型，同模型不同渠道各归各），
 * 优先于内置猜法，弹窗照「加模型」三步向导（选渠道 → 选模型 → 归到哪行）编辑；
 * 双轨：权威参考分 = 知识库采集的官方基准分（只读，带基准名与来源；采不到如实显示「无」）；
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

/** 只留合法归类映射：键 = 渠道|归一化模型 id，值 = 归属行键；空键值丢弃。 */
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

/**
 * 模型家族行：池成员先过归类映射（架构师断言优先），没映射的按知识库条目归组
 * （-1017 / -max 各归各条），收齐渠道别名与可用数，接上权威参考分与自定义分。
 */
const rows = computed(() => {
    const aliasMap = cleanAliases(routing.value.modelAliases);
    const map = new Map();
    for (const pool of plan.value.pools ?? []) {
        for (const member of pool.members ?? []) {
            const resolved = resolveModelGroup(member.provider, member.model, aliasMap);
            const meta = resolved.meta;
            const key = meta ? meta.key : resolved.key;
            if (!key) {
                continue;
            }
            const mapped = Boolean(aliasMap[member.provider + '|' + normalizeModelId(member.model)]);
            if (!map.has(key)) {
                map.set(key, {
                    key,
                    mapped,
                    version: meta?.version ?? '',
                    vendor: meta?.vendor ?? '',
                    bench: meta?.bench ?? null,
                    sample: member.model,
                    aliases: [],
                    usableCount: 0
                });
            }
            const row = map.get(key);
            row.mapped = row.mapped || mapped;
            const state = member.catalogState ?? 'ok';
            row.aliases.push(`${member.provider} / ${member.model}${state !== 'ok' ? '（' + (state === 'disabled' ? '已停用' : '目录无此模型') + '）' : ''}`);
            if (state === 'ok') {
                row.usableCount += 1;
            }
        }
    }
    return [...map.values()]
        .map(row => {
            const custom = customOf(row.key);
            const reference = row.bench && Number.isFinite(Number(row.bench.score)) ? Number(row.bench.score) : null;
            const effective = custom ?? reference;
            return { ...row, custom, reference, effective };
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

const filteredRows = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    if (!kw) {
        return rows.value;
    }
    return rows.value.filter(row => `${row.key} ${row.version} ${row.vendor} ${row.aliases.join(' ')}`.toLowerCase().includes(kw));
});

const scoredCount = computed(() => rows.value.filter(row => row.effective !== null && row.effective !== undefined).length);

const stats = computed(() => ([
    { label: '模型家族', value: rows.value.length, hint: '池成员按归类映射 / 知识库条目归组' },
    { label: '有生效分', value: scoredCount.value, hint: '自定义或权威参考' },
    { label: '其他组', value: rows.value.length - scoredCount.value, hint: '没分的模型，调度按最小够用兜底' }
]));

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

/* ── 归类弹窗：照「加模型」三步向导（选渠道 → 选模型 → 归到哪行）─────── */
const aliasOpen = ref(false);
const aliasStep = ref(1);
const aliasProvider = ref('');
const aliasModel = ref('');
const aliasTarget = ref('');
const aliasKeyword = ref('');
const aliasDirty = computed(() => diffOf(routing.value.modelAliases, original.value.modelAliases));

/** 归属行下拉选项：现有能力行键；也允许直接输入新 id（独立成行）。 */
const rowKeyOptions = computed(() => rows.value.map(row => ({ label: row.key, value: row.key })));

/** 步骤 1 渠道卡片：池成员按渠道归组，带池模型数。 */
const aliasProviders = computed(() => {
    const map = new Map();
    for (const pool of plan.value.pools ?? []) {
        for (const member of pool.members ?? []) {
            if (!map.has(member.provider)) {
                map.set(member.provider, { id: member.provider, label: providerLabel(member.provider), models: new Set() });
            }
            map.get(member.provider).models.add(member.model);
        }
    }
    return [...map.values()]
        .map(item => ({ id: item.id, label: item.label, count: item.models.size }))
        .sort((left, right) => left.label.localeCompare(right.label));
});

/** 这个「渠道 × 模型」此刻归属哪一行（草稿映射优先，没配按内置猜法）。 */
function mappedRowKey(provider, model) {
    const resolved = resolveModelGroup(provider, model, cleanAliases(routing.value.modelAliases));
    return resolved.meta ? resolved.meta.key : resolved.key;
}

/** 步骤 2 模型列表：选中渠道的池内模型（去重 + 搜索），带当前归属行。 */
const aliasModels = computed(() => {
    const kw = aliasKeyword.value.trim().toLowerCase();
    const seen = new Set();
    const out = [];
    for (const pool of plan.value.pools ?? []) {
        for (const member of pool.members ?? []) {
            if (member.provider !== aliasProvider.value || !member.model || seen.has(member.model)) {
                continue;
            }
            seen.add(member.model);
            if (kw && !member.model.toLowerCase().includes(kw)) {
                continue;
            }
            out.push({ model: member.model, row: mappedRowKey(member.provider, member.model) });
        }
    }
    return out.sort((left, right) => left.model.localeCompare(right.model));
});

/** 已配归类列表（草稿）：渠道 / 模型 / 归到哪行。 */
const aliasApplied = computed(() => {
    return Object.entries(cleanAliases(routing.value.modelAliases)).map(([key, target]) => {
        const separator = key.indexOf('|');
        return { key, provider: key.slice(0, separator), model: key.slice(separator + 1), target };
    });
});

function openAlias() {
    aliasStep.value = 1;
    aliasProvider.value = '';
    aliasModel.value = '';
    aliasTarget.value = '';
    aliasKeyword.value = '';
    aliasOpen.value = true;
}

function pickAliasProvider(provider) {
    aliasProvider.value = provider;
    aliasKeyword.value = '';
    aliasStep.value = 2;
}

function pickAliasModel(model) {
    aliasModel.value = model;
    aliasTarget.value = mappedRowKey(aliasProvider.value, model);
    aliasStep.value = 3;
}

/** 加入归类：写进配置草稿（渠道|模型 → 行），回第 2 步继续配下一个。 */
function applyAlias() {
    if (!aliasProvider.value || !aliasModel.value || !aliasTarget.value) {
        return;
    }
    if (!routing.value.modelAliases || typeof routing.value.modelAliases !== 'object' || Array.isArray(routing.value.modelAliases)) {
        routing.value.modelAliases = {};
    }
    routing.value.modelAliases[`${aliasProvider.value}|${normalizeModelId(aliasModel.value)}`] = normalizeModelId(aliasTarget.value);
    aliasModel.value = '';
    aliasTarget.value = '';
    aliasStep.value = 2;
}

/** 删一条已配归类（草稿层删键）。 */
function removeAlias(key) {
    if (routing.value.modelAliases && typeof routing.value.modelAliases === 'object' && !Array.isArray(routing.value.modelAliases)) {
        delete routing.value.modelAliases[key];
    }
}

/** 还原：配置回到上次装载值（弹窗每次打开重置向导，无需额外处理）。 */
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
                        placeholder="模型 / 厂牌…"
                        class="acct-search"
                    />
                </div>
                <span class="muted-text acct-toolbar-note">
                    生效分 = 自定义 ?? 权威参考；没分的归「其他」组，调度按最小够用兜底
                </span>
                <div class="acct-toolbar-actions">
                    <span v-if="savedAt" class="refresh-note">已保存 · 新分即时参与选路</span>
                    <button class="btn small" title="把「模型目录」的模型挂到能力行（弹窗编辑）" @click="openAlias">归类</button>
                    <button class="btn small" :disabled="loadingPlan" @click="pullPlan">刷新</button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">{{ error }}</div>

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
                            <th title="知识库采集的官方基准分（只读）。各家口径不同，跨模型比分数仅供参考">权威参考分</th>
                            <th title="0–100，留空 = 用权威参考分；清空 = 回到权威参考分或「其他」组">自定义分</th>
                            <th title="调度器能力层实际用的分：自定义 ?? 权威参考；同分再按官方性 → 渠道顺位 → 粘性排">生效分</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in filteredRows" :key="row.key" :class="{ 'row-disabled': row.usableCount === 0 }">
                            <td>
                                <div class="model-cell">
                                    <span class="plan-model-line">
                                        <span class="account-name model-name" :title="row.sample">{{ row.version || row.key }}</span>
                                        <span v-if="row.mapped" class="state-badge alias-badge" title="这一行由归类映射生成（归类弹窗 / 下方总览表可改）">归类</span>
                                    </span>
                                    <span class="account-sub model-id" :title="row.aliases.join('\n')">{{ row.key }} · 池成员 {{ row.aliases.length }} · 可用 {{ row.usableCount }}</span>
                                </div>
                            </td>
                            <td>{{ row.vendor || '—' }}</td>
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
                    </tbody>
                </table>
            </div>

            <!-- 已配归类总览：哪个渠道的哪个模型归到哪行，主页一眼可见（未保存的也在里面） -->
            <div v-if="aliasApplied.length > 0" class="alias-overview">
                <div class="alias-applied-head">已配归类 {{ aliasApplied.length }} 条 · 未保存的也在里面，底部「保存」才生效</div>
                <table class="plan-table alias-applied-table">
                    <colgroup>
                        <col class="c-provider" />
                        <col class="c-model" />
                        <col class="c-rule" />
                        <col class="c-detail" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>渠道</th>
                            <th>模型</th>
                            <th>归到哪行</th>
                            <th>操作</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="item in aliasApplied" :key="item.key">
                            <td>{{ providerLabel(item.provider) }}<span class="account-sub" :title="item.provider">{{ item.provider }}</span></td>
                            <td class="add-model-name" :title="item.model">{{ item.model }}</td>
                            <td><span class="plan-tier">{{ item.target }}</span></td>
                            <td><button class="btn small" title="从草稿里删掉这条归类" @click="removeAlias(item.key)">删</button></td>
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
                <span class="footer-note">能力层排序：生效分 → 官方性 → 渠道顺位 → 粘性 → 负载</span>
            </div>

            <!-- 归类弹窗：先选渠道，再选模型，最后归到能力行；改动写草稿，页面底部统一保存 -->
            <div v-if="aliasOpen" class="acct-modal-mask" @click.self="aliasOpen = false">
                <div class="acct-modal alias-modal" role="dialog" aria-label="归类">
                    <div class="acct-modal-head">
                        <div>
                            <div class="acct-modal-title">归类：把「模型目录」的模型挂到能力行</div>
                            <div class="acct-modal-sub">同模型不同渠道各归各 · 配了映射就不再按知识库前缀猜</div>
                        </div>
                        <button class="btn small" @click="aliasOpen = false">关闭</button>
                    </div>

                    <div class="add-steps">
                        <div class="add-step" :class="{ active: aliasStep === 1, done: aliasStep > 1 }">
                            <span class="add-step-no">1</span>
                            <span>选渠道</span>
                        </div>
                        <span class="add-step-line"></span>
                        <div class="add-step" :class="{ active: aliasStep === 2, done: aliasStep > 2 }">
                            <span class="add-step-no">2</span>
                            <span>选模型</span>
                        </div>
                        <span class="add-step-line"></span>
                        <div class="add-step" :class="{ active: aliasStep === 3 }">
                            <span class="add-step-no">3</span>
                            <span>归到哪行</span>
                        </div>
                        <span v-if="aliasStep === 2 && aliasProvider" class="add-step-picked">{{ providerLabel(aliasProvider) }}</span>
                        <span v-if="aliasStep === 3" class="add-step-picked">{{ providerLabel(aliasProvider) }} · {{ aliasModel }}</span>
                    </div>

                    <template v-if="aliasStep === 1">
                        <div v-if="aliasProviders.length === 0" class="empty acct-empty">还没读到模型池，先点右上角「刷新」</div>
                        <div v-else class="add-provider-grid">
                            <button
                                v-for="provider in aliasProviders"
                                :key="provider.id"
                                type="button"
                                class="add-provider-card"
                                @click="pickAliasProvider(provider.id)"
                            >
                                <ProviderLogo :provider="provider.id" :label="provider.label" :size="24" :radius="6" />
                                <span class="add-provider-main">
                                    <span class="add-provider-name" :title="provider.label">{{ provider.label }}</span>
                                    <span class="add-provider-id" :title="provider.id">{{ provider.id }}</span>
                                </span>
                                <span class="add-provider-meta">
                                    <span class="add-provider-line"><b>{{ provider.count }}</b> 个池模型</span>
                                </span>
                            </button>
                        </div>
                    </template>

                    <template v-else-if="aliasStep === 2">
                        <div class="add-model-toolbar">
                            <n-input
                                v-model:value="aliasKeyword"
                                size="small"
                                clearable
                                placeholder="搜模型 id…"
                                class="acct-search"
                            />
                            <span class="muted-text">本渠道 {{ aliasModels.length }} 个池模型</span>
                        </div>
                        <div v-if="aliasModels.length === 0" class="empty acct-empty">没有匹配的模型</div>
                        <div v-else class="add-model-scroll">
                            <table class="add-model-table alias-model-table">
                                <thead>
                                    <tr>
                                        <th>模型</th>
                                        <th>当前归属行</th>
                                        <th></th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-for="item in aliasModels" :key="item.model">
                                        <td class="add-model-name" :title="item.model">{{ item.model }}</td>
                                        <td><span class="plan-tier">{{ item.row }}</span></td>
                                        <td><button class="btn small" @click="pickAliasModel(item.model)">归类</button></td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                        <button class="btn small" @click="aliasStep = 1">← 重选渠道</button>
                    </template>

                    <template v-else>
                        <div class="alias-pick-row">
                            <span class="muted-text">把</span>
                            <span class="alias-picked">{{ providerLabel(aliasProvider) }} / {{ aliasModel }}</span>
                            <span class="muted-text">归到</span>
                            <n-select
                                v-model:value="aliasTarget"
                                size="small"
                                filterable
                                tag
                                clearable
                                placeholder="现有能力行键 / 输入独立 id"
                                :options="rowKeyOptions"
                                class="alias-target-select"
                            />
                            <button class="btn small primary" :disabled="!aliasTarget" @click="applyAlias">加入归类</button>
                        </div>
                        <div class="alias-note">
                            值填现有行键 = 并入那一行（共用该行的能力分）· 填模型自己的 id = 独立成行（权威分「无」，自己配分）
                        </div>
                        <div class="alias-applied">
                            <div class="alias-applied-head">已配 {{ aliasApplied.length }} 条（保存前只是草稿）</div>
                            <table class="plan-table alias-applied-table">
                                <thead>
                                    <tr>
                                        <th>渠道</th>
                                        <th>模型</th>
                                        <th>归到</th>
                                        <th></th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-for="item in aliasApplied" :key="item.key">
                                        <td>{{ providerLabel(item.provider) }}</td>
                                        <td class="add-model-name" :title="item.model">{{ item.model }}</td>
                                        <td>{{ item.target }}</td>
                                        <td><button class="btn small" @click="removeAlias(item.key)">删</button></td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                        <button class="btn small" @click="aliasStep = 2">← 重选模型</button>
                    </template>

                    <div class="alias-foot">
                        <span v-if="aliasDirty > 0" class="chip status warn"><i class="chip-dot"></i>未保存 {{ aliasDirty }} 条归类</span>
                        <span class="muted-text">关闭不丢改动 · 到页面底部点「保存」才生效</span>
                    </div>
                </div>
            </div>
        </section>
    </div>
</template>
