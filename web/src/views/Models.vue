<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { providerTint } from '../providerTint.js';
import { fetchModels, forceRefresh } from '../api.js';
import { fmtTokensCoarse, fmtClock } from '../format.js';
import { costTitle, priceText, sourceLabel } from '../pricing.js';
import { lookupModelMeta } from '../modelMeta.js';
import { lookupChannelMeta, MARKED_AT, VERIFIED_AT } from '../channelMeta.js';

/**
 * 模型目录页：按渠道展示逐条「渠道 × 模型」的启停状态、思考档位、能力位与计价。
 * 成本列第一行输入 / 输出单价、第二行计价来源，悬停看缓存与完整明细。
 * 精度 / 时间列：中转实际精度判定（channelMeta.relay 定官方转发或未验证）+ 数据验证 / 路由标记时间；
 * 版本映射与官方口径在 modelMeta.js，只在悬停出现。两层知识库分层不混写。
 * 版面与账号页同一套：一张卡片、工具栏在卡片内、整页滚动。
 * 本页刷新：每 3 小时自动拉一次（切页不重复请求），也可手动点刷新。
 * token 用粗显示（fmtTokensCoarse），目录是浏览清单，整数更好扫读。
 */
const REFRESH_MS = 3 * 60 * 60 * 1000;

const catalog = ref({
    providers: [],
    counts: { total: 0, enabled: 0, disabled: 0 },
    pricing: { currency: 'cny', fxRate: null },
    lastSyncAt: 0
});
const keyword = ref('');
// 默认只看启用的模型；要看停用的再切「仅停用」
const filter = ref('enabled');
const loading = ref(false);
const updatedAt = ref(0);
let timer = null;
let lastLoadAt = 0;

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
 * 同步：先强制回 Agent2API 网关重拉模型目录，再重读页面。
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
 * 网关的档位名带下划线（extra_high），展示时统一换成空格，与网关 UI 一致。
 */
function fmtLevel(level) {
    if (!level || typeof level !== 'string') {
        return '';
    }
    return level.replace(/_/g, ' ');
}

/**
 * 该模型的思考档位：默认绑定等级优先，其次上游固定等级，最后上游声明默认。
 */
function levelOf(model) {
    if (model.boundReasoning) {
        return fmtLevel(model.boundReasoning);
    }
    if (model.fixedLevel) {
        return `固定 ${fmtLevel(model.fixedLevel)}`;
    }
    if (model.upstreamDefaultLevel) {
        return fmtLevel(model.upstreamDefaultLevel);
    }
    return '';
}

function levelsTitle(model) {
    const levels = (model.reasoningLevels || []).map(fmtLevel);
    return levels.length > 0 ? `可用档位：${levels.join(' / ')}` : '上游未声明可用档位';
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
            // 每行带模型级知识库条目（meta）与中转精度判定（precisionLine / verifiedLine）：
            // 判定由渠道转发形态（channelMeta.relay）决定，官方转发渠道的实际精度 = 官方口径，其余明写未验证
            displayModels: models.map(model => {
                const meta = lookupModelMeta(model.id);
                const channel = lookupChannelMeta(provider.id);
                // 时间行整批统一：验证 = 这批调研数据的核实日期，标记 = 知识库写入日期
                const verifiedLine = `验证 ${VERIFIED_AT} · 标记 ${MARKED_AT}`;
                let precisionLine = '';
                if (channel !== null && channel.relay === 'official') {
                    // 官方转发渠道：实际精度就是模型官方口径，点名厂牌（DeepSeek官方 / GLM官方…）
                    // 「未公开」= 查实官方不披露，保留厂牌；「未查到/口径未知」= 连厂商资料都没有（如 glm-x-preview），
                    // 不挂厂牌硬标，如实写未验证；模型未收录同理
                    const precision = meta ? String(meta.precision) : '';
                    if (meta && meta.vendor && !precision.includes('未查到') && !precision.includes('口径未知')) {
                        precisionLine = `${meta.vendor}官方 · ${shortPrecision(precision)}`;
                    } else {
                        precisionLine = '精度未验证';
                    }
                } else {
                    precisionLine = '精度未验证';
                }
                return { ...model, meta, precisionLine, verifiedLine };
            }),
            displayCounts: { total: models.length, enabled, disabled: models.length - enabled }
        });
    }
    return result;
});

const shownTotal = computed(() => (
    filteredProviders.value.reduce((sum, provider) => sum + provider.displayModels.length, 0)
));

/** 目录级计价口径（默认币种 + 汇率），成本列展示与悬停明细共用 */
const catalogPricing = computed(() => catalog.value.pricing);

/**
 * 「精度 / 时间」列悬停明细（中转视角）：
 * 版本映射（该中转 ID 实际对应官方哪个版本）→ 官方口径参考 → 精度判定与依据 → 渠道信息 → 数据口径。
 */
function precisionTitle(provider, model) {
    const meta = model.meta;
    const channel = lookupChannelMeta(provider.id);
    const lines = [];
    if (meta) {
        lines.push(`版本映射：${model.id} → ${meta.version}`);
        lines.push(`官方口径参考：${meta.precision} · ${meta.released} 发布`);
        if (meta.note) {
            lines.push(meta.note);
        }
        if (meta.source) {
            lines.push(`官方来源：${meta.source}`);
        }
    } else {
        lines.push('版本映射：知识库未收录该模型，官方口径未知');
    }
    if (channel !== null && channel.relay === 'official') {
        const owner = meta && meta.vendor ? `${meta.vendor}官方` : '模型官方';
        lines.push(`精度判定：${owner}口径（判定依据：${channel.label}；数据验证 ${VERIFIED_AT}）`);
    } else if (channel !== null) {
        lines.push(`精度判定：未验证（渠道形态：${channel.label}，官方口径仅供参考）`);
    } else {
        lines.push('精度判定：未验证（渠道未收录情报）');
    }
    if (channel) {
        lines.push(`渠道：${channel.desc}`);
        for (const issue of channel.issues ?? []) {
            lines.push(`⚠ ${issue}`);
        }
    }
    lines.push('', `数据验证 ${VERIFIED_AT} · 路由标记 ${MARKED_AT} · 公开资料调研口径，查不到不硬猜`);
    return lines.join('\n');
}

/** 精度短口径：去括号补充说明只留主干（全量口径在悬停里） */
function shortPrecision(text) {
    const raw = String(text ?? '');
    const cut = raw.indexOf('（');
    if (cut > 0) {
        return raw.slice(0, cut);
    }
    return raw;
}

/**
 * 渠道级知识库条目（channelMeta.js）：渠道定性 + 问题清单。
 * 只含渠道信息，挂在渠道标题徽标上，不进模型行。
 */
function channelMetaOf(provider) {
    return lookupChannelMeta(provider.id);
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
    lines.push('', '渠道情报截至 2026-11-30，公开资料调研口径');
    return lines.join('\n');
}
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
                    <button class="btn small" :disabled="loading" title="立即回 Agent2API 网关重拉模型目录，再重读页面" @click="syncNow">同步</button>
                </div>
            </div>

            <div v-if="filteredProviders.length === 0" class="empty acct-empty">没有匹配的模型</div>

            <div v-else class="acct-scroll">
                <section
                    v-for="provider in filteredProviders"
                    :key="provider.id"
                    class="channel-section channel-tinted"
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
                            <col class="c-meta" />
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
                                <th title="中转实际精度判定（模型官方口径或未验证）+ 数据验证时间 / 路由标记时间；悬停看版本映射与判定依据">精度 / 时间</th>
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
                                    <span class="meta-main">{{ model.precisionLine }}</span>
                                    <span class="meta-sub">{{ model.verifiedLine }}</span>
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
                                    <span v-if="levelOf(model)" class="level-badge">{{ levelOf(model) }}</span>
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
            </div>
        </section>
    </div>
</template>