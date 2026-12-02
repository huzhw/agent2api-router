<script setup>
import { computed, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import { fetchAiLeaderboard, fetchGroupPlan } from '../api.js';
import { fmtClock } from '../format.js';
import { resolveModelGroup } from '../../../shared/modelMeta.js';

/**
 * AIHOT 模型排行榜（只读参考）：
 * 第三方实测聚合评分（41 项评测 / 13 家机构），后端每天 12:00（北京时间）抓一次；
 * 与知识库的 DeepSWE 权威参考分不是一把尺子，本页只做参考，不参与模型评分与调度。
 * 池里已有的模型（模型归类页那些家族）整行高亮，方便一眼对照。
 */
const data = ref({ updatedText: '', fetchedAt: 0, total: 0, rows: [], lastError: '' });
const loading = ref(false);
const error = ref('');
const keyword = ref('');
const scope = ref('cn');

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

/** 国内厂商（榜单厂牌口径）：用于「国内 / 国外」筛选。 */
const CN_VENDORS = new Set([
    'DeepSeek', 'Z.ai', 'Moonshot AI', 'MiniMax', 'Alibaba',
    'Tencent', 'Xiaomi', 'Baidu', 'StepFun', 'InclusionAI', 'ByteDance'
]);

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

const rows = computed(() => (Array.isArray(data.value.rows) ? data.value.rows : []));

/** 筛选后的行：关键词匹配模型 / 厂商，范围匹配国内 / 国外。 */
const filtered = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    return rows.value.filter((row) => {
        if (scope.value === 'cn' && !CN_VENDORS.has(row.vendor)) {
            return false;
        }
        if (scope.value === 'intl' && CN_VENDORS.has(row.vendor)) {
            return false;
        }
        if (!kw) {
            return true;
        }
        // 关键词同时匹配模型名、厂商原文与中文名
        return `${row.model} ${row.vendor} ${vendorCn(row.vendor)}`.toLowerCase().includes(kw);
    });
});

async function load() {
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchAiLeaderboard();
        data.value = payload ?? data.value;
        // 上次同步失败：页面顶部如实提示，表格继续显示上次快照
        if (payload?.lastError) {
            error.value = payload.lastError;
        }
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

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
                    显示 {{ filtered.length }} / {{ data.total }} 条 · 榜单更新于 {{ data.updatedText || '—' }}
                </span>
                <div class="acct-toolbar-actions">
                    <span v-if="data.fetchedAt" class="refresh-note">本机同步于 {{ fmtClock(data.fetchedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="load">刷新</button>
                </div>
            </div>

            <div class="plan-notice info">
                口径：<b>综合</b> = 编程 38% / 科研 19% / 专业办公 19% / 知识问答 14% / 真人盲选 10% 加权；
                <b>编程 / 科研 / 办公 / 知识</b> 四列来自对应分类榜（各自只列该领域测得够多的模型，缺测显示「—」）。
                AIHOT 评分不是正确率，也不是 DeepSWE 权威参考分；两套分不混算，本页只做参考，不参与调度。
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
                        <col style="width: 280px" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>名次</th>
                            <th>模型</th>
                            <th>厂商</th>
                            <th title="综合评分：编程 38% / 科研 19% / 专业办公 19% / 知识问答 14% / 真人盲选 10% 加权；50 分是参照模型平均水平，相差 3 分以内先后可能变化">综合</th>
                            <th title="编程分类榜评分（终端工程 / 应用开发 / 漏洞修补 / 改真实仓库 / 系统排障等 11 项评测）；该榜没测到显示「—」">编程</th>
                            <th title="科研分类榜评分；该榜没测到显示「—」">科研</th>
                            <th title="专业办公分类榜评分；该榜没测到显示「—」">办公</th>
                            <th title="知识问答分类榜评分；该榜没测到显示「—」">知识</th>
                            <th title="模型官方上线日期（来自榜单）">上线日期</th>
                            <th title="官方 API 价格（每百万 Token，输入 / 输出），来自榜单">官方 API 价格</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in filtered" :key="row.rank" :class="{ 'aihot-in-pool': inPool(row) }">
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
                            <td class="plan-clip" :title="row.price">{{ row.price }}</td>
                        </tr>
                    </tbody>
                </table>
                <div v-if="filtered.length === 0" class="empty acct-empty">没有匹配的模型</div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">数据来源：aihot.news 综合榜 + 编程 / 科研 / 专业办公 / 知识问答分类榜 · 每天 12:00 同步 · 只读参考</span>
                <span class="footer-note">AIHOT 评分与 DeepSWE 权威参考分口径不同，跨榜单分数不可直接比较</span>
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
