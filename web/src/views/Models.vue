<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { fetchModels, fmtClock, forceRefresh } from '../api.js';

/**
 * 模型目录页：按渠道展示逐条「渠道 × 模型」的启停状态、思考档位、能力位与计价。
 * 成本列第一行输入 / 输出单价、第二行计价来源，悬停看缓存与完整明细。
 * 版面与账号页同一套：一张卡片、工具栏在卡片内、整页滚动。
 * 本页刷新：每 3 小时自动拉一次（切页不重复请求），也可手动点刷新。
 */
const REFRESH_MS = 3 * 60 * 60 * 1000;

const catalog = ref({
    providers: [],
    counts: { total: 0, enabled: 0, disabled: 0 },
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

function fmtTokens(value) {
    if (!value) {
        return '—';
    }
    if (value >= 1000000) {
        return `${Math.round(value / 1000000)}M`;
    }
    if (value >= 1000) {
        return `${Math.round(value / 1000)}K`;
    }
    return String(value);
}

/** 计价来源 → 页面文案（与网关「成本」单元格同一套） */
const PRICING_SOURCE_LABELS = {
    official: '官方基准',
    custom: '自定义',
    provider_wildcard: '提供商默认价',
    model_wildcard: '全局覆盖',
    same_as: '同款参考'
};

function sourceLabel(source) {
    const label = PRICING_SOURCE_LABELS[source];
    if (label) {
        return label;
    }
    return '未定价';
}

const CURRENCY_SYMBOLS = { cny: '¥', usd: '$' };

/**
 * 展示币种：网关目录默认币种优先；原币种与它不同时必须拿到汇率才折，
 * 拿不到就退回原币种显示（宁可显示 $，不能拿错汇率算）。
 */
function displayCurrencyOf(model) {
    const pricing = catalog.value.pricing;
    const target = pricing?.currency;
    const from = model.pricing?.currency;
    if (!target || !from || target === from) {
        return from || target || 'cny';
    }
    const rate = pricing?.fxRate;
    const convertible = (from === 'usd' && target === 'cny') || (from === 'cny' && target === 'usd');
    if (convertible && rate > 0) {
        return target;
    }
    return from;
}

/**
 * 价格换算：按网关口径把模型原币种折成展示币种；汇率缺失时返回原值（由展示币种兜底）。
 */
function convertPrice(value, model) {
    const from = model.pricing?.currency;
    const to = displayCurrencyOf(model);
    if (value === null || value === undefined) {
        return null;
    }
    if (!from || !to || from === to) {
        return value;
    }
    const rate = catalog.value.pricing?.fxRate;
    if (from === 'usd' && to === 'cny') {
        return value * rate;
    }
    if (from === 'cny' && to === 'usd') {
        return value / rate;
    }
    return value;
}

/**
 * 价格数字格式化：与网关 `nd()` 一致 —— 同币种 ≥0.01 保留 3 位、更小 4 位；
 * 跨币种折算后按 ≥0.05 两位、≥0.005 三位、更小四位；尾零一律去掉。
 */
function fmtPriceNumber(value, crossCurrency) {
    if (value === null || value === undefined) {
        return '—';
    }
    if (value === 0) {
        return '0';
    }
    if (crossCurrency) {
        if (value >= 0.05) {
            return String(Number(value.toFixed(2)));
        }
        if (value >= 0.005) {
            return String(Number(value.toFixed(3)));
        }
        return String(Number(value.toFixed(4)));
    }
    if (value >= 0.01) {
        return String(Number(value.toFixed(3)));
    }
    return String(Number(value.toFixed(4)));
}

function priceText(value, model) {
    const converted = convertPrice(value, model);
    if (converted === null) {
        return '—';
    }
    const from = model.pricing?.currency;
    const to = displayCurrencyOf(model);
    const crossCurrency = Boolean(from && to && from !== to);
    const symbol = CURRENCY_SYMBOLS[to] ?? '';
    return `${symbol}${fmtPriceNumber(converted, crossCurrency)}`;
}

/**
 * 成本单元格悬停明细：来源、输入、输出、缓存读 / 写与阶梯提示（与网关成本单元格一致）。
 */
function costTitle(model) {
    const pricing = model.pricing;
    if (!pricing || !pricing.priced) {
        return '网关里这个模型没有配置计价';
    }
    const lines = [`来源：${sourceLabel(pricing.source)}`];
    lines.push(`输入：${priceText(pricing.input, model)} / M`);
    lines.push(`输出：${priceText(pricing.output, model)} / M`);
    if (pricing.cacheRead > 0) {
        lines.push(`缓存读：${priceText(pricing.cacheRead, model)} / M`);
    }
    if (pricing.cacheWrite > 0) {
        lines.push(`缓存写：${priceText(pricing.cacheWrite, model)} / M`);
    }
    if (pricing.cacheWrite1h > 0) {
        lines.push(`缓存写 1h：${priceText(pricing.cacheWrite1h, model)} / M`);
    }
    if (pricing.tiers > 0) {
        lines.push(`含 ${pricing.tiers} 档长上下文阶梯定价`);
    }
    if (pricing.priceRate !== null && pricing.priceRate !== 1) {
        lines.push(`提供商倍率：×${pricing.priceRate}`);
    }
    if (pricing.inPeak) {
        lines.push('当前处于高峰时段 (2×)');
    }
    return lines.join('\n');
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
            displayModels: models,
            displayCounts: { total: models.length, enabled, disabled: models.length - enabled }
        });
    }
    return result;
});

const shownTotal = computed(() => (
    filteredProviders.value.reduce((sum, provider) => sum + provider.displayModels.length, 0)
));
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
                    class="channel-section"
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
                                <td>{{ model.kind === 'image' ? '图像' : '对话' }}</td>
                                <td>
                                    <span class="chip status" :class="model.enabled ? 'ok' : 'muted'">
                                        <i class="chip-dot"></i>{{ model.enabled ? '启用' : '停用' }}
                                    </span>
                                </td>
                                <td class="num">{{ fmtTokens(model.maxInputTokens) }}</td>
                                <td class="num">{{ fmtTokens(model.maxOutputTokens) }}</td>
                                <td class="cost-cell" :title="costTitle(model)">
                                    <template v-if="model.pricing && model.pricing.priced">
                                        <span class="cost-text">{{ priceText(model.pricing.input, model) }} / {{ priceText(model.pricing.output, model) }}</span>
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
                                        <span class="cap" :class="{ on: model.supportsImages }">视觉</span>
                                        <span class="cap" :class="{ on: model.supportsReasoning }">思考</span>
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