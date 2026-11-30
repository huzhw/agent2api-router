<script setup>
import { computed, onMounted, ref } from 'vue';
import { NInput, NInputNumber, NModal, NSelect } from 'naive-ui';
import { useRoutingConfig } from '../composables/useRoutingConfig.js';
import { fetchGroupPlan } from '../api.js';
import { resolveModelGroup, normalizeModelId } from '../../../shared/modelMeta.js';

/**
 * 模型能力配置页：给池成员模型定「能力分」，调度器能力层按生效分挑模型。
 * 数据源 = 模型池成员（真被调度的那批），按归类映射 / 知识库条目归家族（-max 等变体并入各自家族）；
 * 归类映射（modelAliases）= 架构师断言「渠道上的模型归到哪一行」，优先于内置猜法，编辑区在本页下半；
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

/** 只留合法归类映射：键值都归一化成小写 id，空键 / 空值丢弃（自映射保留 = 独立成行的断言）。 */
function cleanAliases(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {};
    }
    const result = {};
    for (const [key, value] of Object.entries(input)) {
        const from = normalizeModelId(key);
        const to = normalizeModelId(value);
        if (from && to) {
            result[from] = to;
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
            const resolved = resolveModelGroup(member.model, aliasMap);
            const meta = resolved.meta;
            const key = meta ? meta.key : resolved.key;
            if (!key) {
                continue;
            }
            if (!map.has(key)) {
                map.set(key, {
                    key,
                    version: meta?.version ?? '',
                    vendor: meta?.vendor ?? '',
                    bench: meta?.bench ?? null,
                    sample: member.model,
                    aliases: [],
                    usableCount: 0
                });
            }
            const row = map.get(key);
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

/* ── 归类编辑区：本地行数组 ↔ routing.modelAliases，装载 / 保存 / 还原后重建 ── */
const aliasRows = ref([]);

/** 下拉选项：目录里的原样模型 id（去重，按键归一化落库，显示保留原样）。 */
const catalogModelOptions = computed(() => {
    const seen = new Set();
    const options = [];
    for (const pool of plan.value.pools ?? []) {
        for (const member of pool.members ?? []) {
            const model = String(member.model ?? '');
            if (model && !seen.has(model)) {
                seen.add(model);
                options.push({ label: model, value: model });
            }
        }
    }
    return options;
});

/** 归属行下拉选项：现有能力行键；也允许直接输入新 id（独立成行）。 */
const rowKeyOptions = computed(() => rows.value.map(row => ({ label: row.key, value: row.key })));

/** 装载 / 保存 / 还原后重建本地行数组：归一化键回显成目录原样写法。 */
function rebuildAliasRows() {
    const rowsOut = [];
    for (const [from, to] of Object.entries(cleanAliases(routing.value.modelAliases))) {
        const raw = catalogModelOptions.value.find(option => normalizeModelId(option.value) === from);
        rowsOut.push({ from: raw ? raw.value : from, to });
    }
    aliasRows.value = rowsOut;
}

/** 编辑任一处后同步回 routing.modelAliases（空键值跳过，归一化落库）。 */
function onAliasChange() {
    routing.value.modelAliases = cleanAliases(
        Object.fromEntries(aliasRows.value.map(row => [row.from, row.to]))
    );
}

function addAliasRow() {
    aliasRows.value.push({ from: '', to: '' });
}

function removeAliasRow(idx) {
    aliasRows.value.splice(idx, 1);
    onAliasChange();
}

/**
 * 归类弹窗：只当编辑器容器，改动写进配置草稿，关弹窗不丢，
 * 与能力分一起走页面底部统一「保存」（避免弹窗内保存撞乐观锁）。
 */
const aliasOpen = ref(false);
const aliasDirty = computed(() => diffOf(routing.value.modelAliases, original.value.modelAliases));

function openAlias() {
    rebuildAliasRows();
    aliasOpen.value = true;
}

/** 还原：配置回到上次装载值，编辑行也跟着回去。 */
function resetAll() {
    reset();
    rebuildAliasRows();
}

/** 保存：成功后装载值刷新，编辑行数组跟着重建（相同内容，防下次脏误报）。 */
async function saveAll() {
    await save();
    rebuildAliasRows();
}

onMounted(() => {
    refresh().then(rebuildAliasRows);
    pullPlan();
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
                                    <span class="account-name model-name" :title="row.sample">{{ row.version || row.sample }}</span>
                                    <span class="account-sub model-id" :title="row.aliases.join('\n')">池成员 {{ row.aliases.length }} 个 · 可用 {{ row.usableCount }}</span>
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

            <n-modal
                v-model:show="aliasOpen"
                preset="card"
                title="归类：把「模型目录」的模型挂到能力行"
                class="alias-modal"
                :style="{ width: '760px' }"
            >
                <div class="alias-note">
                    键 = 渠道上的原样模型 id（保存自动归一化）· 值填知识库条目键 = 并入那一行 ·
                    填模型自己的 id = 独立成行（不并族、权威分显示「无」）· 配了映射就不再前缀猜
                </div>
                <div v-for="(row, idx) in aliasRows" :key="idx" class="alias-row">
                    <n-select
                        v-model:value="row.from"
                        size="small"
                        filterable
                        tag
                        clearable
                        placeholder="选目录模型 / 直接输模型 id"
                        :options="catalogModelOptions"
                        class="alias-select"
                        @update:value="onAliasChange"
                    />
                    <span class="alias-arrow">→</span>
                    <n-select
                        v-model:value="row.to"
                        size="small"
                        filterable
                        tag
                        clearable
                        placeholder="归属行（条目键或独立 id）"
                        :options="rowKeyOptions"
                        class="alias-select"
                        @update:value="onAliasChange"
                    />
                    <button class="btn small" title="删掉这条归类" @click="removeAliasRow(idx)">删</button>
                </div>
                <button class="btn small" @click="addAliasRow">加一条归类</button>
                <div class="alias-foot">
                    <span v-if="aliasDirty > 0" class="chip status warn"><i class="chip-dot"></i>未保存 {{ aliasDirty }} 条归类</span>
                    <span class="muted-text">关闭不丢改动 · 到页面底部点「保存」才生效</span>
                </div>
            </n-modal>
        </section>
    </div>
</template>
