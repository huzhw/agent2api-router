<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NInput } from 'naive-ui';
import { fetchAiLeaderboardPage, fetchCatalog, fetchConfig } from '../api.js';
import { fmtClock } from '../format.js';
import { resolveModelGroup } from '../../../shared/modelMeta.js';
import SimplePager from '../components/SimplePager.vue';
import Icon from '../components/Icon.vue';

/**
 * AIHOT 模型排行榜（第三方实测聚合榜）：
 * 后端每天 12:00（北京时间）抓一次并落库（router_aihot_model + router_aihot_md），
 * 本页分页读库。编程分是调度基础分的一档（人工分 → AIHOT 编程分 → 知识库 bench），
 * 其余维度只做展示。池里已有的模型（模型归类页那些家族）整行高亮，方便一眼对照。
 *
 * 跨接入（2026-12-08）：池成员来自全部接入（fetchCatalog().pools）。
 * 高亮仍是**纯模型名匹配**（口径甲）：榜单是模型级榜单，不按接入拆列；
 * 归类口径的家族名按裸渠道 id 查知识库（知识库跨接入共享），
 * 并套用架构师的归类映射（routing.modelAliases），与「模型归类」页同一口径。
 */
const PAGE_SIZE = 20;

const rows = ref([]);
const total = ref(0);
const page = ref(1);
const loading = ref(false);
const error = ref('');
const keyword = ref('');
const scope = ref('cn');
const meta = ref({ updatedText: '', fetchedAt: 0 });

/** 池内模型家族的归一化名字集合：命中的榜单项高亮。 */
const poolKeys = ref(new Set());

/** 模型名归一化：两边命名格式不同（DeepSeek-V4.1-Flash-1017 ↔ DeepSeek V4.1 Flash 1017）。 */
function nameKey(value) {
    return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 榜单项是否已在模型池（按归类口径的家族名 / 版本名 / 原始 id 任一命中）。 */
function inPool(row) {
    return poolKeys.value.has(nameKey(row.model));
}

/**
 * 读池成员（跨接入），按归类口径收集家族名；失败就当作空池（不高亮）。
 * 家族名 / 版本名按**裸渠道 id** 查知识库（知识库跨接入共享，复合键查不到）；
 * 归类映射（routing.modelAliases）一并传入 resolveModelGroup —— 架构师配了归类后，
 * 这里的「在池」高亮与「模型归类」页保持同一口径。
 */
async function loadPoolKeys() {
    try {
        const [payload, configPayload] = await Promise.all([
            fetchCatalog(),
            fetchConfig().catch(() => null)
        ]);
        const aliases = configPayload?.routing?.modelAliases ?? {};
        const keys = new Set();
        for (const pool of payload?.pools ?? []) {
            for (const member of pool.members ?? []) {
                // 裸渠道 id：目录行自带 channelId；缺了回落复合键剥前缀
                const channelId = memberChannelId(member);
                const resolved = resolveModelGroup(channelId, member.model, aliases);
                for (const candidate of [resolved?.meta?.version, resolved?.key, member.model]) {
                    const key = nameKey(candidate);
                    if (key) {
                        keys.add(key);
                    }
                }
            }
        }
        poolKeys.value = keys;
    } catch {
        // 池读不到：不高亮，不影响榜单展示
    }
}

/** 成员的裸渠道 id：目录行自带 channelId；缺了回落复合键剥前缀（旧后端兼容）。 */
function memberChannelId(member) {
    const channelId = String(member?.channelId ?? '').trim();
    if (channelId) {
        return channelId;
    }
    const text = String(member?.provider ?? '');
    const index = text.indexOf('::');
    if (index > 0) {
        return text.slice(index + 2);
    }
    return text;
}

/** 厂商中文名：有公认中文名的显示中文，其余（OpenAI / Anthropic / Meta / xAI 等）保留原文。 */
const VENDOR_CN = {
    Alibaba: '阿里',
    'Moonshot AI': '月之暗面',
    Tencent: '腾讯',
    DeepSeek: '深度求索',
    'Z.ai': '智谱',
    Xiaomi: '小米',
    StepFun: '阶跃星辰',
    InclusionAI: '蚂蚁',
    Baidu: '百度',
    Google: '谷歌',
    NVIDIA: '英伟达'
};

/** 厂商列第一行：中文名，没有中文名就用原文。 */
function vendorCn(vendor) {
    return VENDOR_CN[vendor] ?? vendor;
}

/** 厂商列第二行小字：只有存在中文名时才显示英文原文。 */
function vendorSub(vendor) {
    return VENDOR_CN[vendor] ? vendor : '';
}

/** 价格列：有数就印「¥x.xx」，没有就「—」（榜单没给就空着，不补 0）。 */
function priceText(value) {
    if (value === null || value === undefined) {
        return '—';
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return '—';
    }
    return `¥${num}`;
}

const pages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)));

/**
 * 请求序号：连续翻页 / 改搜索词 / 切范围时会有多份请求处理中，
 * 只认最后发出的那一份，先发后到的旧响应不覆盖新结果。
 */
let loadSeq = 0;

async function load() {
    const seq = ++loadSeq;
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchAiLeaderboardPage({
            page: page.value,
            pageSize: PAGE_SIZE,
            q: keyword.value.trim(),
            scope: scope.value
        });
        // 已被更新的请求取代：这份响应丢弃，不写状态
        if (seq !== loadSeq) {
            return;
        }
        rows.value = Array.isArray(payload?.rows) ? payload.rows : [];
        total.value = Number(payload?.total || 0);
        meta.value = {
            updatedText: payload?.updatedText || '',
            fetchedAt: Number(payload?.fetchedAt || 0)
        };
        // 页码被筛选条件挤到范围外：夹回有效范围（page 的 watch 会重取一次）
        if (page.value > pages.value && pages.value >= 1) {
            page.value = pages.value;
            return;
        }
        if (payload?.lastError) {
            error.value = payload.lastError;
        }
    } catch (e) {
        // 过期的失败也不覆盖新请求的状态
        if (seq === loadSeq) {
            error.value = e.message || String(e);
        }
    } finally {
        if (seq === loadSeq) {
            loading.value = false;
        }
    }
}

/** 关键词输入防抖：边打字边筛不要每敲一下就打一次库。 */
let searchTimer = null;
watch(keyword, () => {
    if (searchTimer) {
        clearTimeout(searchTimer);
    }
    searchTimer = setTimeout(() => {
        page.value = 1;
        load();
    }, 300);
});

/** 范围切换：回到第一页重新取。 */
watch(scope, () => {
    page.value = 1;
    load();
});

/** 翻页。 */
watch(page, () => {
    load();
});

onMounted(() => {
    load();
    loadPoolKeys();
});

onBeforeUnmount(() => {
    // 离开页面时清掉还在等 300ms 的搜索防抖，避免卸载后触发 load 写状态
    if (searchTimer) {
        clearTimeout(searchTimer);
        searchTimer = null;
    }
});
</script>

<template>
    <div class="account-page lb-page">
        <section class="acct-panel">
            <!-- 卡片头：标题 + 刷新；筛选与搜索同一行 -->
            <header class="lb-head">
                <div class="lb-head-main">
                    <div class="lb-title-line">
                        <span class="lb-title">AIHOT 模型排行榜</span>
                        <span class="lb-ro" title="榜单每天同步，本页只读">只读</span>
                        <span class="lb-total">共 {{ total }} 个模型</span>
                    </div>
                    <p class="lb-sub">第三方实测聚合榜 · 每天 12:00（北京时间）同步 · 编程分是调度基础分的一档</p>
                </div>
                <div class="lb-head-actions">
                    <span class="refresh-note">
                        榜单更新于 {{ meta.updatedText || '—' }}<template v-if="meta.fetchedAt"> · 本机同步于 {{ fmtClock(meta.fetchedAt) }}</template>
                    </span>
                    <button class="btn small" :disabled="loading" @click="load">刷新</button>
                </div>
            </header>

            <div class="lb-filters">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="模型 / 厂商…"
                        class="lb-search"
                    />
                </div>
                <div class="seg">
                    <button class="seg-btn" :class="{ active: scope === 'all' }" @click="scope = 'all'">全部</button>
                    <button class="seg-btn" :class="{ active: scope === 'cn' }" @click="scope = 'cn'">国内</button>
                    <button class="seg-btn" :class="{ active: scope === 'intl' }" @click="scope = 'intl'">国外</button>
                </div>
                <span class="lb-filter-note">显示 {{ rows.length }} / {{ total }} 条</span>
            </div>

            <div class="lb-note">
                口径：<b>综合</b> = 编程 38% / 科研 19% / 专业办公 19% / 知识问答 14% / 真人盲选 10% 加权；
                <b>编程 / 科研 / 办公 / 知识</b> 四列来自对应分类榜（各自只列该领域测得够多的模型，缺测显示「—」）。
                AIHOT 评分不是正确率，也不是 DeepSWE 权威参考分；两套分不混算。
                其中<b>编程分是调度基础分的一档</b>（人工分 → AIHOT 编程分 → 知识库 bench），其余维度只做展示。
            </div>

            <div v-if="error" class="lb-error">
                榜单同步失败：{{ error }}（{{ rows.length > 0 ? '显示的是上次快照' : '还没有可用快照' }}）
            </div>

            <!-- 首轮加载：骨架行 -->
            <div v-if="!rows.length && loading" class="lb-skeleton" aria-hidden="true">
                <div v-for="row in 8" :key="row" class="lb-skeleton-row">
                    <span class="sk sk-rank"></span>
                    <span class="sk sk-model"></span>
                    <span class="sk sk-vendor"></span>
                    <span class="sk sk-score"></span>
                    <span class="sk sk-score"></span>
                    <span class="sk sk-score"></span>
                    <span class="sk sk-score"></span>
                    <span class="sk sk-score"></span>
                    <span class="sk sk-date"></span>
                    <span class="sk sk-price"></span>
                    <span class="sk sk-price"></span>
                    <span class="sk sk-price"></span>
                </div>
            </div>

            <!-- 空态：图标 + 说明 -->
            <div v-else-if="!rows.length" class="lb-empty">
                <span class="lb-empty-icon"><Icon name="models" /></span>
                <p>{{ keyword.trim() ? '没有匹配的模型' : '还没有榜单数据' }}</p>
                <span>{{ keyword.trim() ? '换个关键词，或切到「全部」范围再试' : '服务每天 12:00（北京时间）自动同步，到点后再看' }}</span>
            </div>

            <div v-else class="lb-scroll">
                <table class="lb-table">
                    <colgroup>
                        <col style="width: 5%" />
                        <col style="width: 16%" />
                        <col style="width: 11%" />
                        <col style="width: 7%" />
                        <col style="width: 6%" />
                        <col style="width: 6%" />
                        <col style="width: 6%" />
                        <col style="width: 6%" />
                        <col style="width: 9%" />
                        <col style="width: 9%" />
                        <col style="width: 9%" />
                        <col style="width: 10%" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th class="lb-num">名次</th>
                            <th>模型</th>
                            <th>厂商</th>
                            <th class="lb-num" title="综合评分：编程 38% / 科研 19% / 专业办公 19% / 知识问答 14% / 真人盲选 10% 加权；50 分是参照模型平均水平，相差 3 分以内先后可能变化">综合</th>
                            <th class="lb-num" title="编程分类榜评分；调度基础分取这一列">编程</th>
                            <th class="lb-num" title="科研分类榜评分">科研</th>
                            <th class="lb-num" title="专业办公分类榜评分">办公</th>
                            <th class="lb-num" title="知识问答分类榜评分">知识</th>
                            <th title="模型官方上线日期（来自榜单）">上线日期</th>
                            <th class="lb-num" title="官方 API 价格：缓存命中（元/百万 Token），榜单没给就空着">缓存命中</th>
                            <th class="lb-num" title="官方 API 价格：输入（元/百万 Token）">输入</th>
                            <th class="lb-num" title="官方 API 价格：输出（元/百万 Token）">输出</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in rows" :key="row.model" :class="{ 'is-pool': inPool(row) }">
                            <td class="lb-num">
                                <span class="lb-rank" :class="{ top: row.rank <= 3 }">{{ row.rank }}</span>
                            </td>
                            <td>
                                <div class="lb-model-cell">
                                    <span class="lb-model-name" :title="inPool(row) ? row.model + '（已在模型池）' : row.model">{{ row.model }}</span>
                                    <span v-if="inPool(row)" class="lb-pool-tag" title="已在模型池（模型归类页的家族）">池</span>
                                </div>
                            </td>
                            <td>
                                <div class="model-name-cell">
                                    <span class="lb-vendor" :title="row.vendor">{{ vendorCn(row.vendor) }}</span>
                                    <span v-if="vendorSub(row.vendor)" class="lb-vendor-sub">{{ vendorSub(row.vendor) }}</span>
                                </div>
                            </td>
                            <td class="lb-num"><span class="lb-score lb-score-main">{{ row.score }}</span></td>
                            <td class="lb-num">
                                <span v-if="row.coding !== null && row.coding !== undefined" class="lb-score">{{ row.coding }}</span>
                                <span v-else class="lb-dash">—</span>
                            </td>
                            <td class="lb-num">
                                <span v-if="row.reasoning !== null && row.reasoning !== undefined" class="lb-score">{{ row.reasoning }}</span>
                                <span v-else class="lb-dash">—</span>
                            </td>
                            <td class="lb-num">
                                <span v-if="row.professional !== null && row.professional !== undefined" class="lb-score">{{ row.professional }}</span>
                                <span v-else class="lb-dash">—</span>
                            </td>
                            <td class="lb-num">
                                <span v-if="row.knowledge !== null && row.knowledge !== undefined" class="lb-score">{{ row.knowledge }}</span>
                                <span v-else class="lb-dash">—</span>
                            </td>
                            <td class="lb-date" :title="row.released">{{ row.released || '—' }}</td>
                            <td class="lb-num" :title="row.price">{{ priceText(row.cachePrice) }}</td>
                            <td class="lb-num" :title="row.price">{{ priceText(row.inputPrice) }}</td>
                            <td class="lb-num" :title="row.price">{{ priceText(row.outputPrice) }}</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <div v-if="total > 0" class="lb-pager">
                <SimplePager v-model:page="page" :page-size="PAGE_SIZE" :total="total" unit="个模型" />
            </div>

            <div class="acct-footer">
                <span class="footer-note">数据来源：aihot.news 综合榜 + 编程 / 科研 / 专业办公 / 知识问答分类榜 · 每天 12:00 同步 · 落库 router_aihot_model</span>
                <span class="footer-note">原始 Markdown 存档在 router_aihot_md 表，字段变了不用重抓</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 榜单页：一张白卡 + 紧凑数据表（只在本页生效） ─────────────── */

/* 卡片头：左侧标题 / 说明，右侧刷新 */
.lb-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 13px 16px 11px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.lb-head-main {
    min-width: 0;
}

.lb-title-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    min-width: 0;
}

.lb-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

/* 只读小胶囊：与官转判定页同一口径 */
.lb-ro {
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

.lb-total {
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.lb-sub {
    margin: 3px 0 0;
    font-size: 12px;
    color: var(--muted);
    line-height: 1.5;
}

.lb-head-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
    padding-top: 1px;
}

/* 筛选行：搜索 + 范围 + 行数，紧跟卡片头 */
.lb-filters {
    display: flex;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
    padding: 10px 16px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fbfcff 0%, #f7f9fe 100%);
}

.lb-search {
    width: 230px;
}

.lb-filter-note {
    margin-left: auto;
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 口径说明：浅底细边框 + 左色条，不抢数据 */
.lb-note {
    margin: 10px 16px 0;
    padding: 8px 12px;
    border: 1px solid #dbe4f5;
    border-left: 3px solid var(--brand);
    border-radius: 8px;
    background: linear-gradient(180deg, #f8faff 0%, #f2f6ff 100%);
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.65;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.lb-note b {
    color: var(--text-soft);
    font-weight: 600;
}

.lb-error {
    margin: 8px 16px 0;
    padding: 2px 0 2px 10px;
    border-left: 2px solid var(--danger);
    color: var(--danger);
    font-size: 12px;
}

/* 骨架：首轮加载占位 */
.lb-skeleton {
    padding: 4px 16px 10px;
}

.lb-skeleton-row {
    display: flex;
    align-items: center;
    gap: 14px;
    height: 39px;
    border-bottom: 1px solid #f0f2f7;
}

.lb-skeleton-row:last-child {
    border-bottom: 0;
}

.sk {
    display: block;
    height: 10px;
    border-radius: 4px;
    background: linear-gradient(90deg, #edf0f7 25%, #f6f8fc 42%, #edf0f7 58%);
    background-size: 220% 100%;
    animation: lb-sk-shimmer 1.5s cubic-bezier(0.2, 0.7, 0.3, 1) infinite;
}

@keyframes lb-sk-shimmer {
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

.sk-rank { width: 22px; }
.sk-model { width: 26%; }
.sk-vendor { width: 70px; }
.sk-score { width: 34px; }
.sk-date { width: 72px; }
.sk-price { width: 52px; }

/* 空态：图标 + 两行说明 */
.lb-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    margin: 10px 16px;
    padding: 44px 16px;
    border: 1px dashed #d5dce9;
    border-radius: var(--radius);
    background-color: #fbfcff;
    background-image:
        radial-gradient(260px 120px at 50% 0%, rgba(79, 70, 229, 0.06) 0%, rgba(79, 70, 229, 0) 72%);
    background-repeat: no-repeat;
    text-align: center;
}

.lb-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 42px;
    height: 42px;
    margin-bottom: 4px;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    border: 1px solid #e4e9f3;
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.06),
        0 10px 22px -14px rgba(79, 70, 229, 0.55);
}

.lb-empty-icon :deep(svg) {
    width: 20px;
    height: 20px;
}

.lb-empty p {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--text-soft);
}

.lb-empty span {
    font-size: 12px;
    color: var(--muted);
}

/* 宽表：窄屏横向滚动，不撑破卡片圆角 */
.lb-scroll {
    width: 100%;
    overflow-x: auto;
    margin-top: 10px;
}

.lb-table {
    width: 100%;
    min-width: 960px;
    table-layout: fixed;
    border-collapse: collapse;
}

.lb-table th {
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

.lb-table th.lb-num {
    text-align: right;
}

.lb-table td {
    height: 39px;
    padding: 0 10px;
    border-bottom: 1px solid #f0f2f7;
    font-size: 12.5px;
    vertical-align: middle;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.lb-table tbody tr:hover td {
    background: #f3f7ff;
}

.lb-table tbody tr.is-pool td {
    background: #f8f9ff;
}

.lb-table tbody tr.is-pool:hover td {
    background: #eef2ff;
}

.lb-num {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

/* 名次：普通灰字；前三名给品牌软底小方章，一眼扫出头部 */
.lb-rank {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 20px;
    height: 20px;
    padding: 0 4px;
    border-radius: 6px;
    color: var(--muted);
    font-size: 12px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.lb-rank.top {
    border: 1px solid #c7d2fe;
    background: linear-gradient(180deg, #ffffff 0%, #eef2ff 100%);
    color: var(--brand);
    font-weight: 700;
    box-shadow: 0 1px 2px rgba(79, 70, 229, 0.12);
}

/* 模型名 + 池标记 */
.lb-model-cell {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.lb-model-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text);
    font-size: 12.5px;
    font-weight: 500;
}

.lb-pool-tag {
    flex: 0 0 auto;
    padding: 0 6px;
    border: 1px solid #c7d2fe;
    border-radius: 999px;
    background: linear-gradient(180deg, #ffffff 0%, #eef2ff 100%);
    color: var(--brand);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 16px;
    white-space: nowrap;
}

/* 厂商两行 */
.lb-vendor {
    display: block;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12.5px;
    color: var(--text-soft);
}

.lb-vendor-sub {
    display: block;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    margin-top: 1px;
    color: var(--muted);
    font-size: 10.5px;
    font-family: var(--font-mono);
}

.lb-score {
    font-variant-numeric: tabular-nums;
    color: var(--text-soft);
}

.lb-score-main {
    color: var(--text);
    font-weight: 600;
}

.lb-dash {
    color: var(--faint);
}

.lb-date {
    color: var(--muted);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
}

.lb-pager {
    padding: 8px 16px;
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, #fbfcff 0%, #f7f9fe 100%);
}

.lb-pager :deep(.simple-pager) {
    padding: 0;
}

@media (max-width: 760px) {
    .lb-search {
        width: 180px;
    }

    .lb-filter-note {
        margin-left: 0;
    }
}
</style>
