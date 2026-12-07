<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ChannelRail from '../components/ChannelRail.vue';
import { ensureIcons } from '../icons.js';
import { providerTint } from '../providerTint.js';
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
 * 本页刷新：每 3 小时自动拉一次（切页不重复请求），也可手动点刷新。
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
 */
async function pullFromRouter() {
    const payload = await fetchModels();
    catalog.value = payload.catalog;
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

            <div v-if="filteredProviders.length === 0" class="empty acct-empty">没有匹配的模型</div>

            <div v-else class="acct-scroll">
                <section
                    v-for="provider in filteredProviders"
                    :key="provider.id"
                    class="channel-section channel-tinted"
                    :data-channel-id="provider.id"
                    :style="providerTint(provider.id)"
                >
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <ProviderLogo :provider="provider.id" :label="provider.label" :size="24" :radius="6" />
                            <div>
                                <div class="channel-name">{{ provider.label }}</div>
                                <div class="channel-id">{{ provider.id }}</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span
                                v-if="channelMetaOf(provider)"
                                class="chip channel-badge"
                                :class="{ warn: channelMetaOf(provider).issues.length > 0 }"
                                :title="channelBadgeTitle(provider)"
                            >
                                <i class="chip-dot"></i>{{ channelMetaOf(provider).label }}
                            </span>
                            <span v-if="provider.custom" class="chip info" title="自定义提供商：模型清单来自网关的自定义渠道记录">
                                <i class="chip-dot"></i>自定义
                            </span>
                            <span class="chip status ok"><i class="chip-dot"></i>启用 {{ provider.displayCounts.enabled }}</span>
                            <span v-if="provider.displayCounts.disabled" class="chip status muted">
                                <i class="chip-dot"></i>停用 {{ provider.displayCounts.disabled }}
                            </span>
                        </div>
                    </div>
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
                                <th>上下文窗口</th>
                                <th>最大输出 Token</th>
                                <th title="输入 / 输出单价，悬停看计价来源与缓存明细">成本</th>
                                <th>思考等级</th>
                                <th>支持能力</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr
                                v-for="model in provider.displayModels"
                                :key="model.id"
                                :class="{ 'row-disabled': !model.enabled }"
                            >
                                <td>
                                    <div class="model-cell">
                                        <span class="account-name model-name" :title="model.name">{{ model.name }}</span>
                                        <span class="account-sub model-id" :title="model.id">{{ model.id }}</span>
                                    </div>
                                </td>
                                <td class="meta-cell" :title="precisionTitle(provider, model)">
                                    <span class="meta-main" :class="{ unknown: model.unknown }">{{ model.verdictLine }}</span>
                                    <span class="meta-sub">{{ model.basisLine }}</span>
                                </td>
                                <td>
                                    <span class="chip" :class="weightChip(model.weight)">
                                        <i class="chip-dot"></i>{{ model.weight }}
                                    </span>
                                </td>
                                <td>{{ model.kind === 'image' ? '图像' : '对话' }}</td>
                                <td>
                                    <span class="chip status" :class="model.enabled ? 'ok' : 'muted'">
                                        <i class="chip-dot"></i>{{ model.enabled ? '启用' : '停用' }}
                                    </span>
                                </td>
                                <td class="num">{{ fmtTokensCoarse(model.maxInputTokens) }}</td>
                                <td class="num">{{ fmtTokensCoarse(model.maxOutputTokens) }}</td>
                                <td class="cost-cell" :title="costTitle(model.pricing, catalogPricing)">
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