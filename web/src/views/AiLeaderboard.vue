<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { NInput } from 'naive-ui';
import { fetchAiLeaderboardPage, fetchGroupPlan } from '../api.js';
import { fmtClock } from '../format.js';
import { resolveModelGroup } from '../../../shared/modelMeta.js';
import SimplePager from '../components/SimplePager.vue';

/**
 * AIHOT 模型排行榜（第三方实测聚合榜）：
 * 后端每天 12:00（北京时间）抓一次并落库（router_aihot_model + router_aihot_md），
 * 本页分页读库。编程分是调度基础分的一档（人工分 → AIHOT 编程分 → 知识库 bench），
 * 其余维度只做展示。池里已有的模型（模型归类页那些家族）整行高亮，方便一眼对照。
 */
const PAGE_SIZE = 20;

const rows = ref([]);
const total = ref(0);
const page = ref(1);
const loading = ref(false);
const error = ref('');
const keyword = ref('');
const scope = ref('cn');
const meta = ref({ updatedText: '', fetchedAt: 0, lastError: '', running: false });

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

/** 读池成员，按归类口径收集家族名；失败就当作空池（不高亮）。 */
async function loadPoolKeys() {
    try {
        const payload = await fetchGroupPlan();
        const keys = new Set();
        for (const pool of payload?.pools ?? []) {
            for (const member of pool.members ?? []) {
                const resolved = resolveModelGroup(member.provider, member.model);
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

async function load() {
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchAiLeaderboardPage({
            page: page.value,
            pageSize: PAGE_SIZE,
            q: keyword.value.trim(),
            scope: scope.value
        });
        rows.value = Array.isArray(payload?.rows) ? payload.rows : [];
        total.value = Number(payload?.total || 0);
        meta.value = {
            updatedText: payload?.updatedText || '',
            fetchedAt: Number(payload?.fetchedAt || 0),
            lastError: payload?.lastError || '',
            running: payload?.running === true
        };
        // 页码被筛选条件挤到范围外：夹回有效范围再取一次
        if (page.value > pages.value && pages.value >= 1) {
            page.value = pages.value;
            await load();
            return;
        }
        if (payload?.lastError) {
            error.value = payload.lastError;
        }
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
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
                        placeholder="模型 / 厂商…"
                        class="acct-search"
                    />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">范围</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: scope === 'all' }" @click="scope = 'all'">全部</button>
                        <button class="seg-btn" :class="{ active: scope === 'cn' }" @click="scope = 'cn'">国内</button>
                        <button class="seg-btn" :class="{ active: scope === 'intl' }" @click="scope = 'intl'">国外</button>
                    </div>
                </div>
                <span class="muted-text acct-toolbar-note">
                    显示 {{ total }} 条 · 榜单更新于 {{ meta.updatedText || '—' }}
                </span>
                <div class="acct-toolbar-actions">
                    <span v-if="meta.fetchedAt" class="refresh-note">本机同步于 {{ fmtClock(meta.fetchedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="load">刷新</button>
                </div>
            </div>

            <div class="plan-notice info">
                口径：<b>综合</b> = 编程 38% / 科研 19% / 专业办公 19% / 知识问答 14% / 真人盲选 10% 加权；
                <b>编程 / 科研 / 办公 / 知识</b> 四列来自对应分类榜（各自只列该领域测得够多的模型，缺测显示「—」）。
                AIHOT 评分不是正确率，也不是 DeepSWE 权威参考分；两套分不混算。
                其中<b>编程分是调度基础分的一档</b>（人工分 → AIHOT 编程分 → 知识库 bench），其余维度只做展示。
            </div>

            <div v-if="error" class="plan-notice danger">
                榜单同步失败：{{ error }}（{{ rows.length > 0 ? '显示的是上次快照' : '还没有可用快照' }}）
            </div>
            <div v-if="!loading && rows.length === 0" class="empty acct-empty">
                还没有榜单数据：服务每天 12:00（北京时间）自动同步，到点后再看
            </div>

            <div v-else class="acct-scroll">
                <table class="plan-table">
                    <colgroup>
                        <col style="width: 72px" />
                        <col />
                        <col style="width: 150px" />
                        <col style="width: 86px" />
                        <col style="width: 86px" />
                        <col style="width: 86px" />
                        <col style="width: 86px" />
                        <col style="width: 86px" />
                        <col style="width: 116px" />
                        <col style="width: 104px" />
                        <col style="width: 104px" />
                        <col style="width: 104px" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>名次</th>
                            <th>模型</th>
                            <th>厂商</th>
                            <th title="综合评分：编程 38% / 科研 19% / 专业办公 19% / 知识问答 14% / 真人盲选 10% 加权；50 分是参照模型平均水平，相差 3 分以内先后可能变化">综合</th>
                            <th title="编程分类榜评分；调度基础分取这一列">编程</th>
                            <th title="科研分类榜评分">科研</th>
                            <th title="专业办公分类榜评分">办公</th>
                            <th title="知识问答分类榜评分">知识</th>
                            <th title="模型官方上线日期（来自榜单）">上线日期</th>
                            <th title="官方 API 价格：缓存命中（元/百万 Token），榜单没给就空着">缓存命中</th>
                            <th title="官方 API 价格：输入（元/百万 Token）">输入</th>
                            <th title="官方 API 价格：输出（元/百万 Token）">输出</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in rows" :key="row.model" :class="{ 'aihot-in-pool': inPool(row) }">
                            <td><span class="rk-rank-badge" :class="{ top: row.rank <= 3 }">{{ row.rank }}</span></td>
                            <td>
                                <span class="account-name" :title="inPool(row) ? row.model + '（已在模型池）' : row.model">{{ row.model }}</span>
                                <span v-if="inPool(row)" class="aihot-pool-badge">池</span>
                            </td>
                            <td>
                                <div class="model-name-cell">
                                    <span class="account-name">{{ vendorCn(row.vendor) }}</span>
                                    <span v-if="vendorSub(row.vendor)" class="account-sub">{{ vendorSub(row.vendor) }}</span>
                                </div>
                            </td>
                            <td><span class="score-badge">{{ row.score }}</span></td>
                            <td><span v-if="row.coding !== null && row.coding !== undefined" class="score-badge">{{ row.coding }}</span><span v-else class="muted-text">—</span></td>
                            <td><span v-if="row.reasoning !== null && row.reasoning !== undefined" class="score-badge">{{ row.reasoning }}</span><span v-else class="muted-text">—</span></td>
                            <td><span v-if="row.professional !== null && row.professional !== undefined" class="score-badge">{{ row.professional }}</span><span v-else class="muted-text">—</span></td>
                            <td><span v-if="row.knowledge !== null && row.knowledge !== undefined" class="score-badge">{{ row.knowledge }}</span><span v-else class="muted-text">—</span></td>
                            <td class="num">{{ row.released }}</td>
                            <td class="num" :title="row.price">{{ priceText(row.cachePrice) }}</td>
                            <td class="num" :title="row.price">{{ priceText(row.inputPrice) }}</td>
                            <td class="num" :title="row.price">{{ priceText(row.outputPrice) }}</td>
                        </tr>
                    </tbody>
                </table>
                <div v-if="rows.length === 0" class="empty acct-empty">没有匹配的模型</div>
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
/* 池内模型高亮：整行浅品牌底 + 模型名加粗，和「模型归类」页的家族一一对应 */
.aihot-in-pool {
    background: var(--brand-soft);
}

.aihot-in-pool .account-name {
    color: var(--brand);
    font-weight: 600;
}

.aihot-pool-badge {
    display: inline-block;
    margin-left: 6px;
    padding: 0 5px;
    border-radius: 4px;
    background: var(--brand);
    color: #fff;
    font-size: 10px;
    line-height: 16px;
}
</style>
