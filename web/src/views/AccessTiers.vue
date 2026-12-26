<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccess, fetchCatalog, fetchConfig } from '../api.js';
import { fmtClock, fmtTokensCoarse } from '../format.js';
import { accessLabelOf, ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';
import AccessChip from '../components/AccessChip.vue';

/**
 * 通用接入档位（只读，给没有专属档位页的接入用）。
 *
 * 这一页管什么：某一家接入的「渠道 × 模型」各自落在第几档规格 ——
 * 档位按模型能力位自动算（与后端 groupReconciler.maxTierOf 同口径，5% 容差），
 * 这家接入不支持人工指定档位（`modelTiers` 只对 Agent2API 池成员生效）。
 *
 * 数据从哪来：
 * - 档位与成员：GET /api/router/catalog 的 `pools[].members[]`（每个成员带 maxTier /
 *   capabilities / accountCount）；只看 accessId 与本页匹配的那些池；
 * - 档位表（第 N 档叫什么、要多少上下文与输出）：GET /api/router/config 的 `routing.tiers`；
 * - 接入本身（存在 / 停用）：GET /api/router/access 的 list。
 *
 * 口径：
 * - maxTier = 0 表示能力位连第一档都够不上，写「—」不写「第 0 档」；
 * - 档位表读不到（配置降级且库不可用）时只显示档位序号，不显示档位名，不报错；
 * - 页面全部只读，没有任何写接口调用。
 */
const props = defineProps({
    accessId: { type: String, required: true }
});

const REFRESH_MS = 60000;

const catalog = ref(null);
const tiers = ref([]);
const accessRow = ref(null);
/** 接入清单是否拿到：没拿到 = 不能断定「不存在」，页面只写读数失败，不乱扣帽子 */
const accessKnown = ref(false);
const loading = ref(false);
const error = ref('');
const pulledAt = ref(0);
let timer = null;

/** 渠道标签走共享层（同名渠道跨接入不串标签） */
ensureChannelMeta();
const label = computed(() => accessLabelOf(props.accessId));
const exists = computed(() => accessKnown.value && accessRow.value !== null);
const enabled = computed(() => accessRow.value?.enabled === true);

/** 本接入的池组：catalog 里 accessId 匹配的那些（每家最多一个，Agent2API 一家多池） */
const pools = computed(() => {
    const list = catalog.value?.pools;
    if (!Array.isArray(list)) {
        return [];
    }
    return list.filter(item => item && item.accessId === props.accessId);
});

/** 档位序号 → 档位定义（1 起；越界返回 null） */
function tierOf(tierNo) {
    const index = Number(tierNo) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= tiers.value.length) {
        return null;
    }
    return tiers.value[index];
}

/** 档位名：档位表读不到时留空，页面只显示序号 */
function tierLabel(tierNo) {
    const tier = tierOf(tierNo);
    return tier ? String(tier.label ?? '') : '';
}

/** 档位规格文案：上下文 / 输出，档位表读不到写「—」 */
function tierSpecText(tierNo) {
    const tier = tierOf(tierNo);
    if (!tier) {
        return '—';
    }
    return `${fmtTokensCoarse(tier.context)} / ${fmtTokensCoarse(tier.output)}`;
}

/** 模型能力位文案：上下文 / 输出（0 = 没声明，写「—」） */
function capsText(capabilities) {
    const input = Number(capabilities?.maxInputTokens);
    const output = Number(capabilities?.maxOutputTokens);
    const inputText = Number.isFinite(input) && input > 0 ? fmtTokensCoarse(input) : '—';
    const outputText = Number.isFinite(output) && output > 0 ? fmtTokensCoarse(output) : '—';
    return `${inputText} / ${outputText}`;
}

/** 档位徽标：够到第 N 档 = 第 1–N 档都能服务 */
function tierChipText(tierNo) {
    const no = Number(tierNo);
    if (!Number.isFinite(no) || no <= 0) {
        return '够不上任何档';
    }
    return `第 ${no} 档`;
}

/** 档位悬停说明：档位名 + 规格 + 覆盖范围 */
function tierTitle(tierNo) {
    const no = Number(tierNo);
    if (!Number.isFinite(no) || no <= 0) {
        return '能力位连第一档都够不上（不参与选路）';
    }
    const tier = tierOf(no);
    if (!tier) {
        return `最高第 ${no} 档（档位表读不到，只显示序号）`;
    }
    return `最高第 ${no} 档 · ${tier.label ?? ''} · 上下文 ${fmtTokensCoarse(tier.context)} / 输出 ${fmtTokensCoarse(tier.output)}`
        + `\n够到第 ${no} 档 = 第 1–${no} 档都能服务`;
}

/** 目录里模型 id → 展示名（本接入的渠道条目）：模型列第一行写全称，第二行才放原始 id */
const modelNameOf = computed(() => {
    const map = new Map();
    const providers = Array.isArray(catalog.value?.providers) ? catalog.value.providers : [];
    for (const provider of providers) {
        if (!provider || provider.accessId !== props.accessId) {
            continue;
        }
        const models = Array.isArray(provider.models) ? provider.models : [];
        for (const model of models) {
            const id = String(model?.id ?? '');
            const name = String(model?.name ?? '').trim();
            if (id && name && name !== id && !map.has(id.toLowerCase())) {
                map.set(id.toLowerCase(), name);
            }
        }
    }
    return map;
});

/** 每个池的成员行：按档位从低到高排（与调度挑最小档的口径一致） */
const poolRows = computed(() => pools.value.map(pool => {
    const members = Array.isArray(pool.members) ? pool.members : [];
    const rows = members.map(member => {
        const model = String(member.model ?? '');
        return {
            key: `${member.provider}\u0000${member.model}`,
            model,
            modelName: modelNameOf.value.get(model.toLowerCase()) ?? '',
            provider: String(member.provider ?? ''),
            channelId: String(member.channelId ?? ''),
            channelLabel: providerLabel(member.provider, { withAccess: false }) || String(member.channelId ?? ''),
            maxTier: Number(member.maxTier) || 0,
            capabilities: member.capabilities ?? null,
            accountCount: Number(member.accountCount ?? (Array.isArray(member.accounts) ? member.accounts.length : 0)) || 0,
            catalogState: String(member.catalogState ?? '')
        };
    });
    rows.sort((left, right) => {
        if (left.maxTier !== right.maxTier) {
            return left.maxTier - right.maxTier;
        }
        return left.model.localeCompare(right.model);
    });
    return {
        id: String(pool.id ?? ''),
        name: String(pool.name ?? pool.id ?? ''),
        rows
    };
}));

/** 本接入的模型总数（按池成员去重） */
const totalModels = computed(() => {
    const seen = new Set();
    for (const pool of poolRows.value) {
        for (const row of pool.rows) {
            seen.add(row.key);
        }
    }
    return seen.size;
});

/** 有档位落点的成员数（maxTier > 0）：KPI 里给个「够得上一档」的数 */
const servableCount = computed(() => {
    let count = 0;
    for (const pool of poolRows.value) {
        count += pool.rows.filter(row => row.maxTier > 0).length;
    }
    return count;
});

/** 档位分布：第 N 档各多少个模型（只统计够得上的） */
const tierBreakdown = computed(() => {
    const buckets = new Map();
    for (const pool of poolRows.value) {
        for (const row of pool.rows) {
            if (row.maxTier <= 0) {
                continue;
            }
            buckets.set(row.maxTier, (buckets.get(row.maxTier) ?? 0) + 1);
        }
    }
    return [...buckets.entries()]
        .sort((left, right) => left[0] - right[0])
        .map(([tierNo, count]) => ({ tierNo, count }));
});

/** 页首指标卡（纯展示汇总）：模型 / 够得上一档 / 各档分布 */
const metrics = computed(() => {
    const list = [
        { key: 'models', label: '模型', value: totalModels.value, note: '按池成员去重的模型数', tone: '' },
        { key: 'servable', label: '够得上一档', value: servableCount.value, note: '能力位够得上第一档、会参与选路的模型数', tone: 'ok' }
    ];
    for (const bucket of tierBreakdown.value) {
        list.push({
            key: `tier-${bucket.tierNo}`,
            label: tierChipText(bucket.tierNo),
            value: bucket.count,
            note: tierTitle(bucket.tierNo),
            tone: ''
        });
    }
    return list;
});

/** 时间戳归一：非法 / 缺值一律 0 */
function toNumber(value) {
    const num = Number(value);
    if (Number.isFinite(num)) {
        return num;
    }
    return 0;
}

/** 目录读数时刻：优先目录刷新时刻，其次本地拉取时刻 */
const refreshedText = computed(() => {
    const at = toNumber(catalog.value?.refreshedAt) || pulledAt.value;
    if (at) {
        return fmtClock(at);
    }
    return '—';
});

/** 错误转人话 */
function errorText(e) {
    if (e && typeof e.message === 'string' && e.message !== '') {
        return e.message;
    }
    return String(e);
}

/** 拉目录 + 接入登记 + 档位表：失败保留上次数据并摆出错误原文 */
async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const [catalogPayload, configPayload, accessPayload] = await Promise.all([
            fetchCatalog(),
            fetchConfig().catch(() => null),
            fetchAccess().catch(() => null)
        ]);
        catalog.value = catalogPayload;
        const configTiers = configPayload?.routing?.tiers;
        tiers.value = Array.isArray(configTiers) ? configTiers : [];
        const list = accessPayload?.list;
        if (Array.isArray(list)) {
            accessKnown.value = true;
            accessRow.value = list.find(item => item && item.id === props.accessId) ?? null;
        }
        pulledAt.value = Date.now();
    } catch (e) {
        error.value = errorText(e);
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    pull();
    timer = setInterval(pull, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});
</script>

<template>
    <div class="ax-page">
        <div class="ax-intro">
            <p class="ax-intro-line">
                {{ label }} 的模型档位：按「渠道 × 模型」列出每个模型落在第几档规格（只读）；
                档位按模型能力自动算（5% 容差，与调度同一口径），<strong>这家接入不支持人工指定档位</strong>。
            </p>
            <details class="ax-notes">
                <summary>口径说明</summary>
                <ul>
                    <li>够到第 N 档 = 第 1–N 档都能服务；够不上任何档的模型不参与选路。</li>
                    <li>数据来自 Router 的跨接入合并视图（/api/router/catalog）。</li>
                </ul>
            </details>
        </div>

        <div v-if="error" class="ax-alert danger" role="alert">
            <span class="ax-alert-title">读取档位失败</span>
            <span class="ax-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>

        <section class="ax-panel">
            <header class="ax-panel-head">
                <div class="ax-panel-ident">
                    <div class="ax-panel-text">
                        <div class="ax-panel-title">
                            模型档位
                            <AccessChip :access-id="accessId" />
                        </div>
                        <div class="ax-panel-sub">
                            {{ poolRows.length }} 个池 · {{ totalModels }} 个模型 · 档位表 {{ tiers.length }} 条 · 读数于 {{ refreshedText }}
                        </div>
                    </div>
                </div>
                <div class="ax-panel-actions">
                    <span class="refresh-note">只读 · 每 60 秒自动刷新</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </header>

            <div v-if="exists && enabled && poolRows.length > 0" class="ax-metrics">
                <div v-for="metric in metrics" :key="metric.key" class="ax-metric">
                    <span class="ax-metric-label">{{ metric.label }}</span>
                    <strong class="ax-metric-value" :class="metric.tone">{{ metric.value }}</strong>
                    <span class="ax-metric-note" :title="metric.note">{{ metric.note }}</span>
                </div>
            </div>

            <div v-if="loading && !catalog" class="ax-empty">
                <span class="ax-empty-title">正在读取档位…</span>
                <span class="ax-empty-text">第一次拉取 /api/router/catalog，稍等片刻。</span>
            </div>
            <div v-else-if="!exists" class="ax-empty">
                <span class="ax-empty-title">接入「{{ label }}」（标识 {{ accessId }}）没有登记</span>
                <span class="ax-empty-text">
                    配置 routing.access 里没有这一家，或适配器创建失败（启动日志里有原因）。
                    加一家的步骤见「接入登记」页底部的说明。
                </span>
            </div>
            <div v-else-if="!enabled" class="ax-empty">
                <span class="ax-empty-title">接入已停用</span>
                <span class="ax-empty-text">
                    停用只影响 Router 选路，档位快照仍在。要用它先到「接入登记」把开关打开。
                </span>
            </div>
            <div v-else-if="poolRows.length === 0" class="ax-empty">
                <span class="ax-empty-title">这家接入还没有可展示的模型条目</span>
                <span class="ax-empty-text">
                    目录里没有该接入的池成员：可能接入刚启用还没同步完，或它自己的控制台里还没配模型。
                </span>
            </div>
            <div v-else class="ax-scroll">
                <section v-for="pool in poolRows" :key="pool.id" class="ax-group">
                    <header class="ax-group-head">
                        <div class="ax-group-ident">
                            <span class="ax-group-name" :title="`池标识：${pool.id}`">{{ pool.name }}</span>
                        </div>
                        <div class="ax-group-badges">
                            <span class="chip muted">{{ pool.rows.length }} 个模型</span>
                        </div>
                    </header>
                    <table class="ax-table">
                        <colgroup>
                            <col style="width: 30%" />
                            <col style="width: 20%" />
                            <col style="width: 12%" />
                            <col style="width: 19%" />
                            <col style="width: 19%" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>模型</th>
                                <th>渠道</th>
                                <th>最高档</th>
                                <th class="ta-right" title="该模型声明的能力位：上下文 / 最大输出">模型能力</th>
                                <th class="ta-right" title="该档要求的上下文 / 输出（档位表）">档位规格</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in pool.rows" :key="row.key">
                                <td class="ax-cell-model">
                                    <span v-if="row.modelName" class="ax-model-name ellipsis" :title="row.modelName">{{ row.modelName }}</span>
                                    <span class="ax-model-id mono ellipsis" :title="row.model">{{ row.model }}</span>
                                </td>
                                <td>
                                    <span class="ellipsis" :title="`渠道标识：${row.provider}`">{{ row.channelLabel }}</span>
                                </td>
                                <td>
                                    <span
                                        class="chip"
                                        :class="row.maxTier > 0 ? 'ok' : 'muted'"
                                        :title="tierTitle(row.maxTier)"
                                    >{{ tierChipText(row.maxTier) }}</span>
                                    <span v-if="row.maxTier > 0 && tierLabel(row.maxTier)" class="ax-subflag">
                                        {{ tierLabel(row.maxTier) }}
                                    </span>
                                </td>
                                <td class="num ta-right">{{ capsText(row.capabilities) }}</td>
                                <td class="num ta-right">{{ row.maxTier > 0 ? tierSpecText(row.maxTier) : '—' }}</td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="ax-foot">
                <span>档位按模型能力自动算 · 人工指定档位只在 Agent2API 的「池模型管理」页可改</span>
                <span>够不上任何档的模型不参与选路</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 通用档位页：沿用通用接入页的 ax- 基线，只补表面层 ───────────── */

.ax-panel {
    background: var(--vr-surface-grad);
    border-color: var(--vr-card-border);
    box-shadow: var(--vr-card-shadow);
}

.ax-panel-head {
    background: var(--vr-surface-head);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

/* 页首说明：一行摘要 + 可展开的口径说明（默认收起，不占版面） */
.ax-intro-line {
    margin: 0;
}

.ax-notes {
    margin-top: 6px;
}

.ax-notes > summary {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 10px;
    border: 1px solid var(--line);
    border-radius: 99px;
    background: #ffffff;
    color: var(--brand);
    font-size: 11.5px;
    cursor: pointer;
    user-select: none;
}

.ax-notes > summary:hover {
    border-color: #c7d2fe;
    background: var(--brand-soft);
}

.ax-notes > ul {
    margin: 8px 0 0;
    padding: 8px 12px 8px 26px;
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
    background: #fbfcff;
    color: var(--text-soft);
    font-size: 12px;
    line-height: 1.7;
}

/* 指标卡：浅渐变底 + 顶部内高光，数值等宽 */
.ax-metric {
    border-color: #e6ebf5;
    background: linear-gradient(180deg, #fbfcff 0%, #f5f7fd 100%);
    box-shadow: inset 0 1px 0 #ffffff, 0 1px 2px rgba(16, 24, 40, 0.03);
}

.ax-metric-value.ok {
    color: var(--ok);
}

.ax-group-head {
    box-shadow: inset 3px 0 0 rgba(79, 70, 229, 0.28);
}

.ax-table thead th {
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    letter-spacing: 0.04em;
}

.ax-table tbody td {
    transition: background-color 0.15s ease;
}

.ax-table tbody tr:hover td {
    background: #f3f7ff;
}

.ax-empty {
    background: radial-gradient(420px 160px at 50% 0%, rgba(79, 70, 229, 0.05) 0%, rgba(79, 70, 229, 0) 72%);
}

.ax-alert.danger {
    background: linear-gradient(180deg, #fff7f7 0%, #fef2f2 100%);
}

@media (prefers-reduced-motion: reduce) {
    .ax-table tbody td {
        transition: none;
    }
}
</style>
