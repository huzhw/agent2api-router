<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ChannelRail from '../components/ChannelRail.vue';
import { ensureIcons } from '../icons.js';
import { fetchModels, forceRefresh, fetchConfig } from '../api.js';
import { fmtTokensCoarse, fmtClock } from '../format.js';
import { costTitle, priceText, sourceLabel } from '../pricing.js';
import { verdictOf } from '../precisionVerdict.js';
import { lookupChannelMeta, VERIFIED_AT } from '../../../shared/channelMeta.js';
import { CHANNEL_TOP_LEVELS, levelOrderOf, topLevelOf } from '../../../shared/reasoningLevels.js';

/**
 * 模型清单页：按渠道展示逐条「渠道 × 模型」的启停状态、思考档位、能力位与计价。
 * 成本列第一行输入 / 输出单价、第二行计价来源，悬停看缓存与完整明细。
 * 精度判定列：主行判「该中转给的是不是这个模型厂牌的官方原版权重」，成立就点名厂牌
 * （GLM官方（智谱）），依据是渠道转发形态（channelMeta.relay）+ 公开资料，非实测；
 * 官方规格与版本映射在 modelMeta.js，只在悬停出现。两层知识库分层不混写。
 * 版面与账号页同一套：一张卡片、工具栏在卡片内、整页滚动。
 * 本页刷新：进页拉一次 router 本地目录，之后每 3 小时自动刷一次；也可手动点刷新 / 同步。
 * token 用粗显示（fmtTokensCoarse），目录是浏览清单，整数更好扫读。
 */
const REFRESH_MS = 3 * 60 * 60 * 1000;

const catalog = ref({
    providers: [],
    counts: { total: 0, enabled: 0, disabled: 0 },
    pricing: { currency: 'cny', fxRate: null },
    reasoningLevels: [],
    lastSyncAt: 0
});
const keyword = ref('');
// 默认只看启用的模型；要看停用的再切「仅停用」
const filter = ref('enabled');
// 模型归类映射（模型评分页配）：精度判定跟着归类走（架构师对模型身份的断言）
const aliases = ref({});
const loading = ref(false);
// 档位规则弹窗：展示渠道指定的最高档（shared/reasoningLevels.js 里那张表）
const rulesOpen = ref(false);
const channelTopRows = computed(() => Object.entries(CHANNEL_TOP_LEVELS));
const updatedAt = ref(0);
let timer = null;
let lastLoadAt = 0;

/**
 * 拉路由配置里的归类映射（只读；读不到就按内置知识库判定）。
 */
async function pullAliases() {
    try {
        const payload = await fetchConfig();
        aliases.value = payload.routing?.modelAliases ?? {};
    } catch {
        // 别名读不到不影响目录主数据
    }
}

/**
 * 拉 router 本地目录并记录时间（不访问网关）。
 * 目录形状缺失时保留上一份 / 初始值，别把模板里的 counts 打成 undefined。
 */
async function pullFromRouter() {
    const payload = await fetchModels();
    const next = payload?.catalog;
    if (next && Array.isArray(next.providers)) {
        catalog.value = {
            ...next,
            counts: next.counts ?? { total: 0, enabled: 0, disabled: 0 },
            pricing: next.pricing ?? { currency: 'cny', fxRate: null },
            reasoningLevels: Array.isArray(next.reasoningLevels) ? next.reasoningLevels : []
        };
    }
    lastLoadAt = Date.now();
    updatedAt.value = lastLoadAt;
}

/**
 * 刷新：只重读 router 本地目录（跳过 3 小时缓存判断，但仍不访问网关）。
 */
async function refreshLocal() {
    loading.value = true;
    try {
        await pullFromRouter();
    } catch {
        // 失败保留上次数据；页面显示「更新于」旧时间
    } finally {
        loading.value = false;
    }
}

/**
 * 同步：先强制回 Agent2API 网关重拉模型清单，再重读页面。
 */
async function syncNow() {
    loading.value = true;
    try {
        await forceRefresh();
        await pullFromRouter();
    } catch {
        // 失败保留上次数据
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    // 切页不重复请求：距上次拉取不足 3 小时就不再拉
    if (!lastLoadAt || Date.now() - lastLoadAt >= REFRESH_MS) {
        refreshLocal();
    }
    // 归类映射进页读一次（模型评分页保存后回本页能看到新判定）
    pullAliases();
    // 渠道 logo 与账号页共用同一份缓存，只拉一次
    ensureIcons();
    timer = setInterval(refreshLocal, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

/**
 * 档位名次表（低 → 高）：网关全局表 + 已知补档（trae 的 light / extra_high），
 * 与后端取档同一份口径（shared/reasoningLevels.js）。网关表还没取到就用内置副本。
 */
const levelRank = computed(() => levelOrderOf(catalog.value.reasoningLevels));

/** 当前已设档位（原始值）：默认绑定优先，其次上游固定等级，最后上游声明默认。 */
function setLevelOf(model) {
    if (model.boundReasoning) {
        return model.boundReasoning;
    }
    if (model.fixedLevel) {
        return model.fixedLevel;
    }
    if (model.upstreamDefaultLevel) {
        return model.upstreamDefaultLevel;
    }
    return '';
}

/**
 * 该行的档位胶囊：按名次表从低到高排，渠道指定的最高档钉在最后，
 * 完全不认识的档位跟在后面（虚线）；当前已设的那档实心高亮；
 * 模型声明了档位但不含已设值时，补一个红胶囊。
 */
function levelOptions(model) {
    const levels = Array.isArray(model.reasoningLevels) ? model.reasoningLevels.filter(Boolean) : [];
    const rank = levelRank.value;
    const top = topLevelOf(model.provider, levels, catalog.value.reasoningLevels);
    const known = levels
        .filter(level => rank.includes(level))
        .sort((left, right) => rank.indexOf(left) - rank.indexOf(right));
    const outside = levels.filter(level => !rank.includes(level));
    const ordered = [...known, ...outside];
    const topIndex = top === null ? -1 : ordered.indexOf(top);
    if (topIndex >= 0) {
        ordered.splice(topIndex, 1);
        ordered.push(top);
    }
    const set = setLevelOf(model);
    const options = ordered.map(level => ({
        name: String(level),
        set: level === set,
        top: level === top,
        outside: level !== top && outside.includes(level)
    }));
    if (set && !levels.includes(set)) {
        // 有声明档位却没包含已设值 → 标红；没声明档位（自定义渠道常见）只显示已设值
        options.push({ name: String(set), set: true, outside: false, invalid: levels.length > 0 });
    }
    return options;
}

function levelsTitle(model) {
    const options = levelOptions(model).filter(item => !item.invalid);
    const set = setLevelOf(model);
    const setText = set
        ? `${String(set)}${model.fixedLevel === set && !model.boundReasoning ? '（上游固定）' : ''}`
        : '';
    if (options.length === 0) {
        return setText ? `网关未声明可选档位；当前已设：${setText}` : '上游未声明可用档位';
    }
    const top = topLevelOf(model.provider, model.reasoningLevels, catalog.value.reasoningLevels);
    const outside = options.filter(item => item.outside).map(item => item.name);
    const head = `可选档位（低 → 高）：${options.map(item => item.name).join(' / ')}`;
    const topText = top
        ? `；最高档：${top}${CHANNEL_TOP_LEVELS[model.provider] === top ? '（渠道指定）' : ''}`
        : '';
    const tail = outside.length > 0 ? `；名次表外档位：${outside.join(' / ')}` : '';
    return `${head}${topText}${tail}${setText ? `；当前已设：${setText}` : ''}`;
}

const filteredProviders = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    const result = [];
    for (const provider of catalog.value.providers) {
        let models = provider.models;
        if (filter.value === 'enabled') {
            models = models.filter(model => model.enabled);
        } else if (filter.value === 'disabled') {
            models = models.filter(model => !model.enabled);
        }
        if (kw) {
            models = models.filter(model => {
                const text = `${model.id} ${model.name} ${provider.label} ${provider.id}`.toLowerCase();
                return text.includes(kw);
            });
        }
        if (models.length === 0) {
            continue;
        }
        const enabled = models.filter(model => model.enabled).length;
        result.push({
            ...provider,
            // 每行带权重判定（verdictOf 返回 verdictLine / basisLine / unknown / meta）：
            // 判定口径集中在 precisionVerdict.js，模型清单与模型池两页共用
            displayModels: models.map(model => {
                const verdict = verdictOf(provider.id, model.id, aliases.value);
                return { ...model, ...verdict };
            }),
            displayCounts: { total: models.length, enabled, disabled: models.length - enabled }
        });
    }
    return result;
});

const shownTotal = computed(() => (
    filteredProviders.value.reduce((sum, provider) => sum + provider.displayModels.length, 0)
));

/**
 * 左侧渠道导航：条目跟着筛选后的渠道走（搜索/状态一变就跟着变），
 * 每条带该渠道当前显示的模型数，点了跳到对应渠道卡。
 */
const railItems = computed(() => (
    filteredProviders.value.map(provider => ({
        id: provider.id,
        label: provider.label,
        count: provider.displayModels.length
    }))
));

/** 目录级计价口径（默认币种 + 汇率），成本列展示与悬停明细共用 */
const catalogPricing = computed(() => catalog.value.pricing);

/**
 * 「精度判定」列悬停明细（中转视角）：
 * 归属版本（该中转 ID 对应官方哪个版本）→ 官方口径参考 → 权重判定与依据 → 渠道信息 → 数据口径。
 */
function precisionTitle(provider, model) {
    const meta = model.meta;
    const channel = lookupChannelMeta(provider.id);
    const lines = [];
    if (meta) {
        lines.push(`归属版本：${model.id} → ${meta.version}（${meta.released} 发布）`);
        lines.push(`官方口径参考：${meta.precision}（厂牌自述，非中转实测）`);
        if (meta.note) {
            lines.push(meta.note);
        }
        if (meta.source) {
            lines.push(`来源：${meta.source}`);
        }
    } else {
        lines.push('归属版本：未收录该模型，版本未知');
    }
    lines.push(`权重判定：${model.verdictLine}`);
    lines.push(`精度档：${model.weight}（按厂牌官方发布口径归类，非中转实测）`);
    lines.push(`判定依据：${model.basisLine}（渠道形态 + 公开资料，非实测权重比对）`);
    if (channel) {
        lines.push(`渠道：${channel.desc}`);
        for (const issue of channel.issues ?? []) {
            lines.push(`⚠ ${issue}`);
        }
    }
    lines.push('', `渠道情报公开资料核实 ${VERIFIED_AT}，查不到不硬猜`);
    return lines.join('\n');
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

/**
 * 渠道级知识库条目（channelMeta.js）：渠道定性 + 问题清单。
 * 只含渠道信息，挂在渠道标题徽标上，不进模型行。
 */
function channelMetaOf(provider) {
    return lookupChannelMeta(provider.id);
}

/** 渠道显示名：目录里有就用目录标签，没有回落渠道 id（档位规则弹窗用）。 */
function channelLabelOf(id) {
    return catalog.value.providers.find(provider => provider.id === id)?.label ?? id;
}

/** 渠道徽标悬停明细：定性描述 + 问题清单 + 数据口径说明 */
function channelBadgeTitle(provider) {
    const meta = channelMetaOf(provider);
    if (!meta) {
        return '';
    }
    const lines = [meta.desc];
    for (const issue of meta.issues ?? []) {
        lines.push(`⚠ ${issue}`);
    }
    lines.push('', `渠道情报截至 ${VERIFIED_AT}，公开资料调研口径`);
    return lines.join('\n');
}

/**
 * 渠道徽标的胶囊配色：有问题清单用警示色，没有用信息色。
 * 只影响视觉，不参与任何判定。
 */
function channelBadgeClass(provider) {
    const meta = channelMetaOf(provider);
    if (!meta) {
        return '';
    }
    if (meta.issues.length > 0) {
        return 'warn';
    }
    return 'info';
}

/**
 * 当前状态筛选的中文名：空态提示里说清「现在是哪个筛选没有结果」。
 */
const filterLabel = computed(() => {
    if (filter.value === 'enabled') {
        return '仅启用';
    }
    if (filter.value === 'disabled') {
        return '仅停用';
    }
    return '全部';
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
                        placeholder="模型 / 渠道…"
                        class="acct-search"
                    />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">状态</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: filter === 'all' }" @click="filter = 'all'">全部</button>
                        <button class="seg-btn" :class="{ active: filter === 'enabled' }" @click="filter = 'enabled'">仅启用</button>
                        <button class="seg-btn" :class="{ active: filter === 'disabled' }" @click="filter = 'disabled'">仅停用</button>
                    </div>
                </div>
                <span class="muted-text acct-toolbar-note">
                    {{ shownTotal }} 个模型 · 全量 {{ catalog.counts.total }}（启用 {{ catalog.counts.enabled }} / 停用 {{ catalog.counts.disabled }}）
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 3 小时自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读 router 本地目录，不访问网关" @click="refreshLocal">刷新</button>
                    <button class="btn small" :disabled="loading" title="立即回 Agent2API 网关重拉模型清单，再重读页面" @click="syncNow">同步</button>
                    <button class="btn small" title="查看渠道指定的最高思考档，其余渠道按网关全局表取最高" @click="rulesOpen = true">档位规则</button>
                </div>
            </div>

            <div v-if="filteredProviders.length === 0" class="models-state">
                <span class="models-state-title">没有匹配的模型</span>
                <span class="models-state-text">当前筛选（{{ filterLabel }}）下没有结果，换个关键词或切回「全部」。</span>
            </div>

            <div v-else class="acct-scroll models-scroll">
                <section
                    v-for="provider in filteredProviders"
                    :key="provider.id"
                    class="models-group"
                    :data-channel-id="provider.id"
                >
                    <header class="models-group-head">
                        <div class="models-group-ident">
                            <ProviderLogo :provider="provider.id" :label="provider.label" :size="22" :radius="5" />
                            <div class="models-group-text">
                                <span class="models-group-name">{{ provider.label }}</span>
                                <span class="models-group-id" :title="provider.id">{{ provider.id }}</span>
                            </div>
                        </div>
                        <div class="models-group-badges">
                            <span
                                v-if="channelMetaOf(provider)"
                                class="pill"
                                :class="channelBadgeClass(provider)"
                                :title="channelBadgeTitle(provider)"
                            >
                                {{ channelMetaOf(provider).label }}
                            </span>
                            <span v-if="provider.custom" class="pill muted" title="自定义提供商：模型清单来自网关的自定义渠道记录">自定义</span>
                            <span class="pill ok">启用 {{ provider.displayCounts.enabled }}</span>
                            <span v-if="provider.displayCounts.disabled" class="pill muted">停用 {{ provider.displayCounts.disabled }}</span>
                        </div>
                    </header>
                    <table class="models-table">
                        <colgroup>
                            <col class="c-model" />
                            <col class="c-verdict" />
                            <col class="c-weight" />
                            <col class="c-kind" />
                            <col class="c-status" />
                            <col class="c-context" />
                            <col class="c-output" />
                            <col class="c-cost" />
                            <col class="c-level" />
                            <col class="c-caps" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>模型</th>
                                <th title="来源判定：请求是不是真的到厂牌官方。官转 = 有公开依据的官方直发；官渠 = 渠道官方但上游形态未证；无法确认 = 转售 / 黑箱 / 未收录">来源</th>
                                <th title="精度档：按厂牌官方发布口径归类，回答「是不是满血」。原版 = 官方发布格式；官方量化 = INT4/INT8/W8A8 等；轻量档 = Flash/Turbo/Lite/highspeed；未公开 = 查不到口径">精度档</th>
                                <th>类型</th>
                                <th>状态</th>
                                <th class="num" title="该模型可接收的最大上下文 token 数">上下文窗口</th>
                                <th class="num" title="该模型单次最多输出的 token 数">最大输出 Token</th>
                                <th class="num" title="输入 / 输出单价，悬停看计价来源与缓存明细">成本</th>
                                <th>思考等级</th>
                                <th>支持能力</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr
                                v-for="model in provider.displayModels"
                                :key="model.id"
                                class="models-row"
                                :class="{ 'row-disabled': !model.enabled }"
                            >
                                <td class="cell-model">
                                    <div class="model-cell">
                                        <span class="model-title" :title="model.name">{{ model.name }}</span>
                                        <span class="model-sub" :title="model.id">{{ model.id }}</span>
                                    </div>
                                </td>
                                <td class="meta-cell" :title="precisionTitle(provider, model)">
                                    <span class="meta-main" :class="{ unknown: model.unknown }">{{ model.verdictLine }}</span>
                                    <span class="meta-sub">{{ model.basisLine }}</span>
                                </td>
                                <td>
                                    <span class="pill" :class="weightChip(model.weight)">
                                        {{ model.weight }}
                                    </span>
                                </td>
                                <td class="cell-kind">{{ model.kind === 'image' ? '图像' : '对话' }}</td>
                                <td>
                                    <span class="pill" :class="model.enabled ? 'ok' : 'muted'">
                                        {{ model.enabled ? '启用' : '停用' }}
                                    </span>
                                </td>
                                <td class="num">{{ fmtTokensCoarse(model.maxInputTokens) }}</td>
                                <td class="num">{{ fmtTokensCoarse(model.maxOutputTokens) }}</td>
                                <td class="num cost-cell" :title="costTitle(model.pricing, catalogPricing)">
                                    <template v-if="model.pricing && model.pricing.priced">
                                        <span class="cost-text">{{ priceText(model.pricing.input, model.pricing, catalogPricing) }} / {{ priceText(model.pricing.output, model.pricing, catalogPricing) }}</span>
                                        <span class="cost-source">{{ sourceLabel(model.pricing.source) }}</span>
                                    </template>
                                    <span v-else class="muted-text">未定价</span>
                                </td>
                                <td :title="levelsTitle(model)">
                                    <div v-if="levelOptions(model).length" class="level-line">
                                        <span
                                            v-for="item in levelOptions(model)"
                                            :key="item.name"
                                            class="level-opt"
                                            :class="{ 'on': item.set, top: item.top, outside: item.outside, invalid: item.invalid }"
                                        >{{ item.name }}</span>
                                    </div>
                                    <span v-else class="muted-text">—</span>
                                </td>
                                <td>
                                    <div class="cap-cell">
                                        <span class="cap" :class="{ on: model.kind !== 'image' }">文本</span>
                                        <span class="cap" :class="{ on: model.supportsImages }">视觉</span>
                                        <span class="cap" :class="{ on: model.supportsReasoning }">思考</span>
                                        <span class="cap" :class="{ on: model.supportsToolCall }">工具</span>
                                    </div>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="acct-footer">
                <span class="footer-note">显示 {{ shownTotal }} 个模型 · 全量 {{ catalog.counts.total }} · {{ filteredProviders.length }} 个渠道</span>
                <span class="footer-note">只读快照 · 启停请到 Agent2API 网关操作</span>
                <span class="footer-note">渠道情报公开资料核实 {{ VERIFIED_AT }}（非实测）</span>
            </div>
        </section>

        <!-- 档位规则：渠道指定最高档优先，其余渠道按网关全局表名次取最高 -->
        <div v-if="rulesOpen" class="acct-modal-mask" @click.self="rulesOpen = false">
            <div class="acct-modal level-rules-modal" role="dialog" aria-label="思考档位规则">
                <div class="acct-modal-head">
                    <div>
                        <div class="acct-modal-title">思考档位规则</div>
                        <div class="acct-modal-sub">
                            「模型映射等级」任务取每模型最高档：渠道指定档优先；模型没声明该档时回落网关全局表名次
                        </div>
                    </div>
                    <button class="btn small" @click="rulesOpen = false">关闭</button>
                </div>
                <div class="level-rules-body">
                    <table class="level-rules-table">
                        <thead>
                            <tr>
                                <th>渠道</th>
                                <th>指定最高档</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="[channel, level] in channelTopRows" :key="channel">
                                <td>
                                    <span class="account-name">{{ channelLabelOf(channel) }}</span>
                                    <span class="account-sub">{{ channel }}</span>
                                </td>
                                <td><span class="level-opt top">{{ level }}</span></td>
                            </tr>
                        </tbody>
                    </table>
                    <div class="level-rules-note">
                        其余渠道一律按网关全局表取最高档：{{ levelRank.join(' / ') || '（还没同步到网关全局表）' }}
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
/* ── 模型清单视觉：渠道分组头 + 模型行，数字右对齐 ──────────
   令牌统一取 styles.css 的 :root；本页只做版式，不改筛选 / 取数逻辑。 */

/* 左栏渠道列表：渠道名 + 计数紧凑列表，选中品牌浅底 + 左侧 2px 指示条 */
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

/* 工具栏 */
.acct-toolbar {
    gap: 10px 14px;
    padding: 10px 12px;
    background: var(--panel);
}

.acct-field-label {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
}

.acct-toolbar-note {
    font-size: 12px;
}

/* 渠道分组卡：白底 1px 描边 10px 圆角，组与组之间 10px 间隔 */
.models-scroll {
    padding: 10px 12px 0;
}

.models-group {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
    margin-bottom: 10px;
    overflow-x: auto;
    overflow-y: hidden;
}

.models-group-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 10px 12px;
    border-bottom: 1px solid var(--line);
}

.models-group-ident {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
}

.models-group-text {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.models-group-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
}

.models-group-id {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--faint);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.models-group-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

/* 细胶囊：1px 描边 + 浅底，字号 10.5–11，比圆点徽章更安静 */
.pill {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border-radius: 99px;
    border: 1px solid var(--line);
    background: var(--surface-2);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.pill.ok {
    border-color: #bbf7d0;
    background: var(--ok-soft);
    color: var(--ok);
}

.pill.warn {
    border-color: #fde68a;
    background: var(--warn-soft);
    color: var(--warn);
}

.pill.danger {
    border-color: #fecaca;
    background: var(--danger-soft);
    color: var(--danger);
}

.pill.info {
    border-color: #bae6fd;
    background: var(--info-soft);
    color: #0369a1;
}

.pill.muted {
    border-color: var(--line);
    background: #f1f3f8;
    color: var(--muted);
}

/* 表头 11.5px / 600 次要色；正文 12.5px；行高约 40px */
.models-group .models-table thead th {
    position: static;
    padding: 8px 8px;
    background: var(--panel);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    border-top: none;
    border-bottom: 1px solid var(--line);
}

.models-group .models-table th.num {
    text-align: right;
}

.models-row td {
    padding: 4px 8px;
    font-size: 12.5px;
    border-bottom: 1px solid #f2f4f7;
    vertical-align: middle;
}

.models-group .models-row:hover td {
    background: #fafbfc;
}

.models-table td.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

.models-row.row-disabled td {
    color: #9aa3b5;
}

/* 模型名两行：大名 12.5px / 600，id 小字等宽，各自省略 */
.cell-model {
    min-width: 0;
}

.model-title {
    display: block;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text);
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.model-sub {
    display: block;
    margin-top: 2px;
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--muted);
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.models-row.row-disabled .model-title {
    color: #8b94a7;
}

/* 来源判定：主行 12px、依据 10.5px，两行都省略 */
.meta-main {
    font-size: 12px;
    line-height: 1.3;
}

.meta-sub {
    margin-top: 1px;
    font-size: 10.5px;
}

/* 类型列左对齐不抢眼 */
.cell-kind {
    color: var(--text-soft);
}

/* 成本：单价等宽、来源小字 */
.cost-text {
    font-family: var(--font-mono);
    font-size: 11.5px;
}

.cost-source {
    font-size: 10.5px;
}

/* 思考等级胶囊：细一号，选中品牌浅底 */
.level-line {
    gap: 3px;
}

.level-opt {
    padding: 1px 6px;
    border-radius: 99px;
    font-size: 10.5px;
}

/* 能力徽标：细胶囊，开为浅绿、关为浅灰 */
.cap-cell {
    gap: 3px;
}

.cap {
    height: 17px;
    padding: 0 5px;
    border-radius: 99px;
    background: #f1f3f8;
    color: var(--faint);
    font-size: 10px;
    font-weight: 600;
}

.cap.on {
    background: var(--ok-soft);
    color: var(--ok);
}

/* 空态：居中说明 + 下一步提示 */
.models-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    margin: 12px;
    padding: 44px 16px;
    border: 1px dashed var(--line-strong);
    border-radius: var(--radius);
    background: var(--panel);
    text-align: center;
}

.models-state-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-soft);
}

.models-state-text {
    font-size: 12px;
    color: var(--muted);
}

/* 弹层与页脚 */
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

.level-rules-table th {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
}

.level-rules-table td {
    font-size: 12.5px;
}

.acct-footer {
    padding: 8px 12px;
    background: var(--surface-2);
    font-size: 11.5px;
}
</style>