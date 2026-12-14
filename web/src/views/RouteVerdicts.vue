<script setup>
import AccessChip from '../components/AccessChip.vue';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import { ensureIcons } from '../icons.js';
import { fetchCatalog, fetchConfig } from '../api.js';
import { fmtClock } from '../format.js';
import { verdictOf } from '../precisionVerdict.js';
import { ROUTE_PENALTY_RATE } from '../../../shared/routeMeta.js';
import Icon from '../components/Icon.vue';
import { ensureChannelMeta, providerLabel, isCandidateProvider } from '../composables/useChannelMeta.js';

/**
 * 权重来源页（只读）：按「渠道 × 模型」逐条列出判定，官转、官渠同表展示，类型列区分：
 *   - 官转（direct）：有公开依据的厂牌官方直发；
 *   - 官渠·自部署（selfhost）：官方自有算力部署开源权重；
 *   - 官渠·转售（resale）：官方渠道转售第三方额度 / 权重；
 *   - 官渠·未证（platform）：渠道官方，上游形态查不到依据。
 * 无法确认（unknown）不显示；停用模型不显示。
 * 判定来源列标明这条来自逐模型配置、前缀配置还是渠道默认，方便核对：
 * 渠道默认不等于逐条核实过，要收紧就在 shared/routeMeta.js 补例外。
 * 数据取本地模型目录（不访问网关），切页按需刷新。
 *
 * 跨接入（2026-12-08）：目录来自 fetchCatalog().providers（全部接入）。
 * 渠道名按复合键查标签表；**判定（verdictOf）与知识库一律用裸 channelId**
 * —— 知识库跨接入共享（zcode2api 反代的就是智谱官方客户端，它的 zcode 渠道吃同一份知识库）。
 * 归类映射（routing.modelAliases）一并传入 verdictOf：模型身份判定与「模型清单 / 归类」页同一口径。
 * 接入徽标传 row.accessId（复合键自己带接入前缀，传裸 id 会恒显示 Agent2API）。
 */
const REFRESH_MS = 3 * 60 * 60 * 1000;

const catalog = ref({ providers: [] });
/** 归类映射（routing.modelAliases）：模型身份判定与「模型清单 / 归类」页同一口径，读不到按内置知识库判定 */
const aliases = ref({});
const keyword = ref('');
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
let timer = null;
let lastLoadAt = 0;

/** 拉本地模型目录与归类映射并逐条算判定（配置读不到不阻断目录展示）。 */
async function load() {
    loading.value = true;
    try {
        const [payload, configPayload] = await Promise.all([
            fetchCatalog(),
            fetchConfig().catch(() => null)
        ]);
        catalog.value = { providers: Array.isArray(payload.providers) ? payload.providers : [] };
        aliases.value = configPayload?.routing?.modelAliases ?? {};
        lastLoadAt = Date.now();
        updatedAt.value = lastLoadAt;
        error.value = '';
    } catch (e) {
        // 失败保留上次数据
        error.value = e?.message || '读取模型目录失败';
    } finally {
        loading.value = false;
    }
}

/** 目录行的裸渠道 id：自带 channelId 优先；缺了从复合键 id 剥前缀（旧后端兼容）。 */
function channelIdOf(provider) {
    const channelId = String(provider?.channelId ?? '').trim();
    if (channelId) {
        return channelId;
    }
    const text = String(provider?.id ?? '');
    const index = text.indexOf('::');
    if (index > 0) {
        return text.slice(index + 2);
    }
    return text;
}

/** 目录行的接入 id：自带 accessId 优先；缺了从复合键前缀推，裸键算 Agent2API。 */
function accessIdOfProvider(provider) {
    const accessId = String(provider?.accessId ?? '').trim();
    if (accessId) {
        return accessId;
    }
    const text = String(provider?.id ?? '');
    const index = text.indexOf('::');
    if (index > 0) {
        return text.slice(0, index);
    }
    return 'agent2api';
}

/**
 * 展开成「渠道 × 模型」行，带判定与来源：官转 + 官渠三种形态进表。
 * 停用的模型跳过（不参与调度，核对看「模型清单」页）。
 */
const allRows = computed(() => {
    const out = [];
    /** 裸渠道 id → 出现过的接入 id 集合（判「同名渠道跨接入共用知识库」用） */
    const accessesByChannel = new Map();
    for (const provider of catalog.value.providers ?? []) {
        // 渠道名 / 判定都按复合键与裸渠道 id 分工：标签查复合键，知识库查裸 id
        const channelId = channelIdOf(provider);
        if (!channelId) {
            continue;
        }
        const accessId = accessIdOfProvider(provider);
        if (!accessesByChannel.has(channelId)) {
            accessesByChannel.set(channelId, new Set());
        }
        accessesByChannel.get(channelId).add(accessId);
        for (const model of provider.models ?? []) {
            // 只核对在用的模型：停用的渠道模型不参与判定表
            if (model.enabled === false) {
                continue;
            }
            const verdict = verdictOf(channelId, model.id, aliases.value);
            const kind = verdict.route?.verdict;
            // 官转 + 官渠三种形态（自部署 / 转售 / 未证）都进本页
            if (!KIND_TEXT[kind]) {
                continue;
            }
            // 渠道默认是官转/官渠、但知识库认不出模型时主行仍是「无法确认」，不进本页
            if (verdict.unknown) {
                continue;
            }
            out.push({
                key: `${provider.id}\u0000${model.id}`,
                providerId: provider.id,
                accessId,
                channelId,
                // 渠道名按复合键查共享标签表；页面自带 AccessChip，文字不再追加接入名（withAccess: false）
                providerLabel: providerLabel(provider.id, { withAccess: false }),
                modelId: model.id,
                modelName: model.name || model.id,
                kind,
                verdictLine: verdict.verdictLine,
                basisLine: verdict.basisLine,
                weight: verdict.weight,
                // 模型评分扣减比例：与后端调度共用 shared/routeMeta.js 的同一份表
                penaltyRate: ROUTE_PENALTY_RATE[kind] ?? ROUTE_PENALTY_RATE.unknown,
                source: verdict.route?.source ?? 'channel'
            });
        }
    }
    // 同名渠道在多家接入都有模型：两行都留着（口径甲），行上标一句「共用配置」
    for (const row of out) {
        const accesses = accessesByChannel.get(row.channelId);
        row.sharedAccesses = accesses && accesses.size > 1
            ? [...accesses].filter(accessId => accessId !== row.accessId)
            : [];
    }
    return out;
});

/** 官转条数 / 官渠条数（官渠含自部署、转售、未证三种形态）。 */
const counts = computed(() => ({
    direct: allRows.value.filter(row => row.kind === 'direct').length,
    channel: allRows.value.filter(row => row.kind !== 'direct').length
}));

/** 关键字过滤（官转、官渠同表展示，类型列区分）。 */
const rows = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    if (!kw) {
        return allRows.value;
    }
    return allRows.value.filter(row => {
        const text = `${row.providerId} ${row.channelId} ${row.providerLabel} ${row.modelId} ${row.modelName}`.toLowerCase();
        return text.includes(kw);
    });
});

/** 评分扣减文案：0 显示「不扣」，其余显示 -15% 这种。 */
function penaltyText(rate) {
    if (!rate) {
        return '不扣';
    }
    return `-${Math.round(rate * 100)}%`;
}

/** 类型文案：官转与官渠三种形态（自部署 / 转售 / 未证）。 */
const KIND_TEXT = {
    direct: '官转',
    selfhost: '官渠·自部署',
    resale: '官渠·转售',
    platform: '官渠·未证'
};

function kindText(kind) {
    return KIND_TEXT[kind] ?? '官渠';
}

/** 类型 / 结论的胶囊色调：官转绿、自部署蓝、转售黄、未证灰。 */
function kindTone(kind) {
    if (kind === 'direct') {
        return 'ok';
    }
    if (kind === 'selfhost') {
        return 'info';
    }
    if (kind === 'resale') {
        return 'warn';
    }
    return 'muted';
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

/** 判定来源文案：渠道默认不等于逐条核实，页面要把这个差别说清楚。 */
function sourceText(source) {
    if (source === 'exact') {
        return '逐条核对';
    }
    if (source === 'prefix') {
        return '前缀配置';
    }
    return '渠道默认';
}

/** 判定来源胶囊色调：逐条核对绿、前缀配置蓝、渠道默认灰。 */
function sourceTone(source) {
    if (source === 'exact') {
        return 'ok';
    }
    if (source === 'prefix') {
        return 'info';
    }
    return 'muted';
}

onMounted(() => {
    if (!lastLoadAt || Date.now() - lastLoadAt >= REFRESH_MS) {
        load();
    }
    ensureIcons();
    // 渠道名走共享标签表（按复合键存），读不到就先显示渠道 id
    ensureChannelMeta().catch(() => {});
    timer = setInterval(load, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <!-- 卡片头：标题 + 刷新 -->
            <header class="rv-head">
                <div class="rv-head-main">
                    <div class="rv-title-line">
                        <span class="rv-title">官转判定</span>
                        <span class="rv-ro" title="本页只读：判定来自知识库，不在页面里改">只读</span>
                        <span class="rv-counts">官转 {{ counts.direct }} 条 · 官渠 {{ counts.channel }} 条</span>
                    </div>
                    <p class="rv-sub">按「渠道 × 模型」逐条列出官转与官渠形态 · 结论来自公开依据与知识库，不是实测</p>
                </div>
                <div class="rv-head-actions">
                    <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="load">刷新</button>
                </div>
            </header>

            <!-- 筛选行：搜索 + 显示条数 -->
            <div class="rv-filters">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="渠道 / 模型…"
                        class="rv-search"
                    />
                </div>
                <span class="rv-filter-note">显示 {{ rows.length }} 条</span>
            </div>

            <div v-if="error" class="rv-error">{{ error }}</div>

            <!-- 首轮加载：骨架行 -->
            <div v-if="!updatedAt && loading" class="rv-skeleton" aria-hidden="true">
                <div v-for="row in 8" :key="row" class="rv-skeleton-row">
                    <span class="sk sk-provider"></span>
                    <span class="sk sk-model"></span>
                    <span class="sk sk-kind"></span>
                    <span class="sk sk-verdict"></span>
                    <span class="sk sk-weight"></span>
                    <span class="sk sk-penalty"></span>
                    <span class="sk sk-basis"></span>
                    <span class="sk sk-source"></span>
                </div>
            </div>

            <!-- 空态：图标 + 说明 -->
            <div v-else-if="rows.length === 0" class="rv-empty">
                <span class="rv-empty-icon"><Icon name="policy" /></span>
                <p>当前没有官转或官渠条目</p>
                <span>停用模型、无法确认的模型不在本页；去「模型清单」核对渠道目录</span>
            </div>

            <div v-else class="rv-scroll">
                <table class="rv-table">
                    <colgroup>
                        <col style="width: 13%" />
                        <col style="width: 21%" />
                        <col style="width: 8%" />
                        <col style="width: 16%" />
                        <col style="width: 8%" />
                        <col style="width: 8%" />
                        <col style="width: 17%" />
                        <col style="width: 9%" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>渠道</th>
                            <th>模型</th>
                            <th title="官转 = 有公开依据的厂牌官方直发；官渠 = 渠道官方但上游形态未证">类型</th>
                            <th>来源判定</th>
                            <th title="按厂牌官方发布口径归类：原版 / 官方量化 / 轻量档 / 未公开">精度档</th>
                            <th title="模型评分 = 基础分（自定义分 → AIHOT 编程分 → 知识库权威分）× (1 − 扣减率)：官转 0；官渠·自部署 -5%；官渠·转售 -10%；官渠·未证 -12%">评分扣减</th>
                            <th>依据</th>
                            <th title="逐条核对 = routeMeta.js 里显式配置；渠道默认 = 只按渠道定性推出来的，没有逐条核实">判定来源</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in rows" :key="row.key">
                            <td>
                                <div class="rv-two-line">
                                    <span class="rv-name" :title="row.providerLabel">{{ row.providerLabel }}</span>
                                    <span v-if="isCandidateProvider(row.providerId)" class="chip status warn" title="候选渠道：正常渠道繁忙时接第二梯队（正常能接时不参与）"><i class="chip-dot"></i>候选</span>
                                    <span class="rv-id" :title="row.providerId">{{ row.providerId }}</span>
                                    <AccessChip :access-id="row.accessId" />
                                    <!-- 口径甲：同名渠道在多家接入都出现，两行都显示，并标一句共用同一份知识库 -->
                                    <span
                                        v-if="row.sharedAccesses.length > 0"
                                        class="rv-id"
                                        :title="`同名渠道 ${row.channelId} 在 ${row.sharedAccesses.join('、')} 接入也有模型：判定按裸渠道 id 查同一份知识库，改一处两边同时生效`"
                                    >与另一接入共用这份配置</span>
                                </div>
                            </td>
                            <td>
                                <div class="rv-two-line">
                                    <span class="rv-name" :title="row.modelName">{{ row.modelName }}</span>
                                    <span class="rv-id" :title="row.modelId">{{ row.modelId }}</span>
                                </div>
                            </td>
                            <td>
                                <span class="rv-pill" :class="kindTone(row.kind)">
                                    <i class="rv-dot"></i>{{ kindText(row.kind) }}
                                </span>
                            </td>
                            <td>
                                <span class="rv-pill rv-verdict" :class="kindTone(row.kind)" :title="row.verdictLine">
                                    <i class="rv-dot"></i><span class="rv-pill-text">{{ row.verdictLine }}</span>
                                </span>
                            </td>
                            <td>
                                <span class="rv-pill" :class="weightChip(row.weight)">
                                    <i class="rv-dot"></i>{{ row.weight }}
                                </span>
                            </td>
                            <td>
                                <span class="rv-pill" :class="row.penaltyRate > 0 ? 'warn' : 'ok'">
                                    <i class="rv-dot"></i>{{ penaltyText(row.penaltyRate) }}
                                </span>
                            </td>
                            <td class="rv-basis" :title="row.basisLine">{{ row.basisLine }}</td>
                            <td>
                                <span class="rv-pill" :class="sourceTone(row.source)">
                                    <i class="rv-dot"></i>{{ sourceText(row.source) }}
                                </span>
                            </td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <div class="acct-footer">
                <span class="footer-note">判定来源：shared/routeMeta.js 渠道 / 模型知识库 · 渠道默认不等于逐条核实，要收紧就在 routeMeta.js 补例外</span>
                <span class="footer-note">只读页 · 数据取本地模型目录，不访问网关</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 官转判定页：白卡 + 判定胶囊 + 证据省略（只在本页生效） ─────── */

.rv-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 13px 16px 11px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.rv-head-main {
    min-width: 0;
}

.rv-title-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    min-width: 0;
}

.rv-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

/* 只读小胶囊：与换号规则页同一口径 */
.rv-ro {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 8px;
    border: 1px solid #c7d2fe;
    border-radius: 999px;
    background: linear-gradient(180deg, #ffffff 0%, #eef2ff 100%);
    color: #4338ca;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.rv-counts {
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.rv-sub {
    margin: 3px 0 0;
    font-size: 12px;
    color: var(--muted);
    line-height: 1.5;
}

.rv-head-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
    padding-top: 1px;
}

.rv-filters {
    display: flex;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
    padding: 10px 16px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fbfcff 0%, #f7f9fe 100%);
}

.rv-search {
    width: 230px;
}

.rv-filter-note {
    margin-left: auto;
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.rv-error {
    margin: 8px 16px 0;
    padding: 2px 0 2px 10px;
    border-left: 2px solid var(--danger);
    color: var(--danger);
    font-size: 12px;
}

/* 骨架 */
.rv-skeleton {
    padding: 4px 16px 10px;
}

.rv-skeleton-row {
    display: flex;
    align-items: center;
    gap: 14px;
    height: 40px;
    border-bottom: 1px solid #f0f2f7;
}

.rv-skeleton-row:last-child {
    border-bottom: 0;
}

.sk {
    display: block;
    height: 10px;
    border-radius: 4px;
    background: linear-gradient(90deg, #edf0f7 25%, #f6f8fc 42%, #edf0f7 58%);
    background-size: 220% 100%;
    animation: rv-sk-shimmer 1.5s cubic-bezier(0.2, 0.7, 0.3, 1) infinite;
}

@keyframes rv-sk-shimmer {
    0% {
        background-position: 130% 0;
    }

    100% {
        background-position: -30% 0;
    }
}

@media (prefers-reduced-motion: reduce) {
    .sk {
        animation: none;
    }
}

.sk-provider { width: 12%; }
.sk-model { width: 20%; }
.sk-kind { width: 52px; }
.sk-verdict { width: 110px; }
.sk-weight { width: 46px; }
.sk-penalty { width: 40px; }
.sk-basis { width: 16%; }
.sk-source { width: 58px; }

/* 空态 */
.rv-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    margin: 12px 16px;
    padding: 44px 16px;
    border: 1px dashed #d5dce9;
    border-radius: var(--radius);
    background-color: #fbfcff;
    background-image:
        radial-gradient(260px 120px at 50% 0%, rgba(79, 70, 229, 0.06) 0%, rgba(79, 70, 229, 0) 72%);
    background-repeat: no-repeat;
    text-align: center;
}

.rv-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 42px;
    height: 42px;
    margin-bottom: 4px;
    border: 1px solid #e4e9f3;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.06),
        0 10px 22px -14px rgba(79, 70, 229, 0.55);
}

.rv-empty-icon :deep(svg) {
    width: 20px;
    height: 20px;
}

.rv-empty p {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--text-soft);
}

.rv-empty span {
    font-size: 12px;
    color: var(--muted);
}

.rv-scroll {
    width: 100%;
    overflow-x: auto;
    margin-top: 10px;
}

.rv-table {
    width: 100%;
    min-width: 1060px;
    table-layout: fixed;
    border-collapse: collapse;
}

.rv-table th {
    position: static;
    height: 34px;
    padding: 0 10px;
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    border-top: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-align: left;
    white-space: nowrap;
}

.rv-table td {
    height: 39px;
    padding: 0 10px;
    border-bottom: 1px solid #f0f2f7;
    font-size: 12.5px;
    vertical-align: middle;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.rv-table tbody tr:hover td {
    background: #f3f7ff;
}

/* 渠道 / 模型两行 */
.rv-two-line {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
}

.rv-name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12.5px;
    color: var(--text);
    font-weight: 500;
}

.rv-id {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--muted);
    font-size: 10.5px;
    font-family: var(--font-mono);
}

/* 细边框胶囊：文字 10.5px / 600 */
.rv-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 19px;
    max-width: 100%;
    padding: 0 7px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: #fff;
    color: var(--text-soft);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.rv-dot {
    width: 4px;
    height: 4px;
    flex: 0 0 4px;
    border-radius: 50%;
    background: currentColor;
}

.rv-pill.ok {
    border-color: #a7f3d0;
    background: linear-gradient(180deg, #fbfefc 0%, #edfaf4 100%);
    color: var(--ok);
}

.rv-pill.warn {
    border-color: #fde68a;
    background: linear-gradient(180deg, #fffdf7 0%, #fff5df 100%);
    color: var(--warn);
}

.rv-pill.info {
    border-color: #bae6fd;
    background: linear-gradient(180deg, #f7fcff 0%, #eaf6ff 100%);
    color: var(--info);
}

.rv-pill.muted {
    border-color: #e2e7f1;
    background: linear-gradient(180deg, #f8fafd 0%, #eef1f8 100%);
    color: var(--muted);
}

.rv-verdict {
    max-width: 100%;
}

.rv-pill-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 证据列：省略号 + 悬停 title 看全文 */
.rv-basis {
    color: var(--muted);
    font-size: 11.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

@media (max-width: 760px) {
    .rv-search {
        width: 180px;
    }

    .rv-filter-note {
        margin-left: 0;
    }
}
</style>
