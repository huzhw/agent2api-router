<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import { fetchFamilies } from '../api.js';
import { fmtClock } from '../format.js';
import { ensureChannelMeta, providerLabel, familyLabelOf } from '../composables/useChannelMeta.js';
import Icon from '../components/Icon.vue';

/**
 * 渠道族页（只读）：同一家上游被网关拆成的多个 provider 条目归一族共享调度状态。
 *
 * 族表由后端在账号同步后自动判（`<base>-plugin` / `<base>-cn` 且 `<base>` 是真实渠道 →
 * 归入 `<base>`），本页只看不算：族的成员、账号数、判定依据。新加插件渠道下一轮同步
 * 自动出现在这里，不用改代码；页面无任何写入。
 *
 * 「历史成员」= 已删除、但账本里仍有记录的渠道 id（主条目删了只剩插件条目时的旧 id）：
 * 按与账本 / 报表读数同一套别名规则挂到所属族下，只读展示，不参与判族与调度。
 */
const REFRESH_MS = 60 * 1000;

const families = ref([]);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
const keyword = ref('');
let timer = null;

/** 筛选范围：merged = 只看合并过的族（含带历史成员的），all = 全部族 */
const scope = ref('merged');

/** 判定规则详情展开态：默认只露一行摘要，完整规则按需展开 */
const ruleOpen = ref(false);

async function load() {
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchFamilies();
        // 字段归一：members 缺失 / 不是数组时按单成员族兜底，避免下面 computed 抛错白屏
        const list = Array.isArray(payload?.families) ? payload.families : [];
        families.value = list
            .filter(item => item && item.key)
            .map(item => ({
                ...item,
                members: Array.isArray(item.members) && item.members.length > 0 ? item.members : [item.key],
                accounts: Number(item.accounts) || 0,
                basis: String(item.basis ?? '独立渠道'),
                // 历史成员：已删除但账本里仍有记录的渠道 id（后端没给就当没有）
                historyMembers: Array.isArray(item.historyMembers)
                    ? item.historyMembers.map(id => String(id)).filter(Boolean)
                    : []
            }));
        // 「更新于」用后端族表生成时刻（at），读不到才用本地时刻
        updatedAt.value = Number(payload?.at) || Date.now();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

onMounted(async () => {
    load();
    // 族表随账号同步自动重算：每分钟跟一轮，停留页面也能看到新加的插件渠道
    timer = setInterval(load, REFRESH_MS);
    await ensureChannelMeta().catch(() => {
        // 渠道显示名读不到就先显示 provider id
    });
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

/** 多成员合并的族数（历史成员不算合并：那一侧已删除，不再共享调度状态） */
const mergedCount = computed(() => families.value.filter(item => item.members.length > 1).length);

/** 带历史成员的族数（主条目删了只剩插件条目时，这族当前独立、但有旧成员记录） */
const historyFamilyCount = computed(() => families.value.filter(item => item.historyMembers.length > 0).length);

/** 历史成员总数（页面底部的统计口径） */
const historyTotal = computed(() => families.value.reduce((sum, item) => sum + item.historyMembers.length, 0));

/** 「已合并 / 带历史」这一档的行数：按族去重计数，与表格实际行数一致 */
const mergedScopeCount = computed(
    () => families.value.filter(item => item.members.length > 1 || item.historyMembers.length > 0).length
);

/** 当前筛选范围下不看关键词时的行数：分段按钮上的角标 */
const scopeCount = computed(() => (scope.value === 'merged' ? mergedScopeCount.value : families.value.length));

const shown = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    return families.value.filter(item => {
        if (scope.value === 'merged' && item.members.length <= 1 && item.historyMembers.length === 0) {
            return false;
        }
        if (!kw) {
            return true;
        }
        // id 与显示名都搜：插件条目的显示名（如「小浣熊插件」）也能搜到
        return item.members.some(id => String(id).toLowerCase().includes(kw)
            || String(providerLabel(id)).toLowerCase().includes(kw))
            // 历史成员的 id 也能搜到（已删除的渠道还能按旧 id 找到它所属的族）
            || item.historyMembers.some(id => String(id).toLowerCase().includes(kw));
    });
});

/** 成员渠道显示名：网关 label 优先，读不到回落 id */
function memberLabel(id) {
    return providerLabel(id);
}

/** 成员是否是族键本身（主渠道）：族键在成员里才标「主」 */
function isPrimary(item, id) {
    return id === item.key;
}
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <!-- 卡片头：标题 + 刷新 -->
            <header class="fam-head">
                <div class="fam-head-main">
                    <div class="fam-title-line">
                        <span class="fam-title">渠道族</span>
                        <span class="fam-total">共 {{ families.length }} 族</span>
                        <span class="fam-ro" title="只读页：族表随账号同步自动重算，页面不做任何写入">只读</span>
                    </div>
                    <p class="fam-sub">同一家上游的多个 provider 条目归一族共享调度状态 · 只读页，不做任何写入</p>
                </div>
                <div class="fam-head-actions">
                    <span class="refresh-note">族表随账号同步自动重算 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读族表（只读，不写任何配置）" @click="load">刷新</button>
                </div>
            </header>

            <!-- 统计条：一屏看清族表规模 -->
            <div class="fam-stats">
                <div class="fam-stat">
                    <b>{{ families.length }}</b>
                    <span>渠道族</span>
                </div>
                <div class="fam-stat merged">
                    <b>{{ mergedCount }}</b>
                    <span>名称亲和合并</span>
                </div>
                <div class="fam-stat history">
                    <b>{{ historyFamilyCount }}</b>
                    <span>带历史成员</span>
                </div>
                <div class="fam-stat">
                    <b>{{ historyTotal }}</b>
                    <span>历史成员 id</span>
                </div>
            </div>

            <!-- 判定规则：默认一行摘要，完整规则按需展开 -->
            <div class="fam-rule">
                <div class="fam-rule-head">
                    <span class="fam-rule-text">
                        四条判据按序并：显示名桥接（去掉「· Magpie」插件来源后缀后同名）→ 插件包来源（同一个插件包声明的渠道）
                        → 显式同上游登记（人工确认的组合）→ 名称亲和（<code>&lt;base&gt;-plugin</code> / <code>&lt;base&gt;-cn</code> 且 <code>&lt;base&gt;</code> 是真实渠道）
                    </span>
                    <button class="fam-rule-toggle" @click="ruleOpen = !ruleOpen">
                        {{ ruleOpen ? '收起规则' : '展开规则' }}
                    </button>
                </div>
                <div v-if="ruleOpen" class="fam-rule-detail">
                    显示名桥接：插件 id 与主渠道 id 命名可以完全不同构（实见 <code>doubao-work</code> vs <code>doubaowork</code>），
                    但网关给它们的显示名同源（豆包工作 / 豆包工作 · Magpie），去掉后缀后比对即可归族。<br />
                    显式同上游：命名和显示名都对不上、但确认同属一家上游的渠道按表归族（当前 <code>autoclaw-intl</code> → <code>autoclaw</code>：AutoClaw 国内版 / 国际版）。<br />
                    名称亲和：未登记的 <code>-intl</code> 等其他后缀不参与判族；<code>&lt;base&gt;</code> 不存在的带后缀条目独立成族；叠后缀只剥一层。<br />
                    不看账号 / uid：同一批手机号注册了多家平台，重合不是同上游证据。<br />
                    本页纯展示，新加插件渠道下一轮账号同步自动出现，无需改代码。<br />
                    历史成员：已删除、但账本里仍有记录的渠道 id，只读展示，不参与判族与调度。
                </div>
            </div>

            <!-- 筛选条：范围分段 + 搜索 + 右侧行数 -->
            <div class="fam-filters">
                <div class="seg">
                    <button class="seg-btn" :class="{ active: scope === 'merged' }" @click="scope = 'merged'">
                        已合并 / 带历史<span class="seg-count">{{ mergedScopeCount }}</span>
                    </button>
                    <button class="seg-btn" :class="{ active: scope === 'all' }" @click="scope = 'all'">
                        全部<span class="seg-count">{{ families.length }}</span>
                    </button>
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <NInput v-model:value="keyword" size="small" clearable placeholder="渠道 id / 显示名…" class="fam-search" />
                </div>
                <span class="fam-filter-note">显示 {{ shown.length }} / {{ scopeCount }} 族</span>
            </div>

            <div v-if="error" class="fam-error">族表读取失败：{{ error }}</div>

            <!-- 首轮加载：骨架卡 -->
            <div v-if="!updatedAt && loading" class="fam-grid" aria-hidden="true">
                <div v-for="row in 4" :key="row" class="fam-skeleton-card">
                    <span class="sk sk-title"></span>
                    <span class="sk sk-line"></span>
                    <span class="sk sk-line short"></span>
                </div>
            </div>

            <!-- 空态：图标 + 说明 -->
            <div v-else-if="shown.length === 0" class="fam-empty">
                <span class="fam-empty-icon"><Icon name="groups" /></span>
                <p>没有符合条件的族</p>
                <span>切到「全部」看所有独立渠道，或换个关键词</span>
            </div>

            <!-- 族卡片网格：卡头（族名 + 依据 + 账号数）/ 成员逐行 / 历史成员虚线隔离 -->
            <div v-else class="fam-grid">
                <article
                    v-for="item in shown"
                    :key="item.key"
                    class="fam-card"
                    :class="{ merged: item.members.length > 1 }"
                >
                    <header class="fam-card-head">
                        <div class="fam-card-title">
                            <span class="fam-name" :title="familyLabelOf(item.key)">{{ familyLabelOf(item.key) }}</span>
                            <code class="fam-key" :title="item.key">{{ item.key }}</code>
                        </div>
                        <div class="fam-badges">
                            <span class="fam-basis" :class="{ merged: item.members.length > 1 }" :title="item.basis">{{ item.basis }}</span>
                            <span class="fam-accounts" title="族内全部成员渠道的账号数合计">{{ item.accounts }} 号</span>
                        </div>
                    </header>

                    <ul class="fam-members">
                        <li
                            v-for="id in item.members"
                            :key="id"
                            class="fam-member"
                            :class="{ primary: isPrimary(item, id) }"
                        >
                            <span class="fam-tag" :class="{ primary: isPrimary(item, id) }">
                                {{ isPrimary(item, id) ? '主' : '成员' }}
                            </span>
                            <span class="fam-member-name" :title="memberLabel(id)">{{ memberLabel(id) }}</span>
                            <code class="fam-member-id" :title="id">{{ id }}</code>
                        </li>
                    </ul>

                    <div v-if="item.historyMembers.length" class="fam-history">
                        <div class="fam-history-title">历史成员 · 已删除，不参与判族与调度</div>
                        <div class="fam-history-list">
                            <code v-for="id in item.historyMembers" :key="id" class="fam-history-id" :title="id">{{ id }}</code>
                        </div>
                    </div>
                </article>
            </div>

            <div class="acct-footer">
                <span class="footer-note">
                    共 {{ families.length }} 族 · 其中 {{ mergedCount }} 族由多渠道合并 · {{ historyFamilyCount }} 族带历史成员（共 {{ historyTotal }} 个） · 只读页，无任何写入
                </span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 渠道族页：白卡 + 统计条 + 族卡片网格（只在本页生效） ───────── */

.fam-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 13px 16px 11px;
    border-bottom: 1px solid var(--line);
}

.fam-head-main {
    min-width: 0;
}

.fam-title-line {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.fam-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.fam-total {
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 只读徽标：与模型池 / 模型网关通道页同一口径（品牌软底 + 细边） */
.fam-ro {
    flex: 0 0 auto;
    padding: 0 8px;
    border: 1px solid #c7d2fe;
    border-radius: 99px;
    background: linear-gradient(180deg, #f5f7ff 0%, #eef2ff 100%);
    color: var(--brand);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 17px;
    letter-spacing: 0.02em;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.fam-sub {
    margin: 3px 0 0;
    font-size: 12px;
    color: var(--muted);
    line-height: 1.5;
}

.fam-head-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
    padding-top: 1px;
}

/* 统计条：四格等宽，细分隔线，数字大标签小 */
.fam-stats {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    margin: 12px 16px 0;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #f7f9fe 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 12px 26px -24px rgba(30, 41, 89, 0.28);
    overflow: hidden;
}

.fam-stat {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 10px 14px;
}

.fam-stat + .fam-stat {
    border-left: 1px solid var(--line);
}

.fam-stat b {
    font-size: 19px;
    font-weight: 700;
    line-height: 1;
    color: var(--text);
    font-variant-numeric: tabular-nums;
}

.fam-stat span {
    font-size: 11.5px;
    color: var(--muted);
    white-space: nowrap;
}

.fam-stat.merged b {
    color: var(--ok);
}

.fam-stat.history b {
    color: var(--warn);
}

/* 判定规则条：软底细边 + 左侧品牌色条，摘要一行 + 展开按钮 */
.fam-rule {
    margin: 10px 16px 0;
    padding: 8px 12px;
    border: 1px solid #e4e9f3;
    border-radius: 9px;
    background: linear-gradient(180deg, #fbfcff 0%, #f5f8fe 100%);
    color: var(--text-soft);
    font-size: 11.5px;
    line-height: 1.65;
    box-shadow: inset 3px 0 0 rgba(79, 70, 229, 0.28);
}

.fam-rule-head {
    display: flex;
    align-items: center;
    gap: 10px;
}

.fam-rule-text {
    flex: 1;
    min-width: 0;
}

.fam-rule-toggle {
    flex: 0 0 auto;
    border: none;
    background: transparent;
    padding: 0;
    font-family: inherit;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--brand);
    cursor: pointer;
    white-space: nowrap;
}

.fam-rule-toggle:hover {
    text-decoration: underline;
}

.fam-rule-detail {
    margin-top: 6px;
    padding-top: 6px;
    border-top: 1px dashed var(--line-strong);
    color: var(--muted);
}

.fam-rule code {
    padding: 0 4px;
    border: 1px solid #e0e7ff;
    border-radius: 4px;
    background: var(--brand-soft);
    color: var(--brand);
    font-family: var(--font-mono);
    font-size: 10.5px;
}

/* 筛选条 */
.fam-filters {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    padding: 10px 16px;
    margin-top: 2px;
    border-bottom: 1px solid var(--line);
}

.fam-search {
    width: 220px;
}

.fam-filter-note {
    margin-left: auto;
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.fam-error {
    margin: 8px 16px 0;
    padding: 2px 0 2px 10px;
    border-left: 2px solid var(--danger);
    color: var(--danger);
    font-size: 12px;
}

/* 族卡片网格：按内容高，不强行拉齐留白 */
.fam-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
    align-items: start;
    gap: 12px;
    padding: 12px 16px;
}

.fam-card {
    display: flex;
    flex-direction: column;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 52%, #fafbfe 100%);
    overflow: hidden;
    transition: border-color 0.18s ease, box-shadow 0.18s ease, transform 0.18s ease;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
}

/* 合并族：顶部一条极淡品牌色条，一眼分出「这族不止一个条目」 */
.fam-card.merged {
    box-shadow:
        inset 0 3px 0 rgba(79, 70, 229, 0.28),
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
}

@media (hover: hover) {
    .fam-card:hover {
        transform: translateY(-1px);
        box-shadow:
            inset 0 1px 0 rgba(255, 255, 255, 0.9),
            0 2px 4px rgba(16, 24, 40, 0.05),
            0 18px 34px -24px rgba(30, 41, 89, 0.32);
    }

    .fam-card.merged:hover {
        box-shadow:
            inset 0 3px 0 rgba(79, 70, 229, 0.32),
            inset 0 1px 0 rgba(255, 255, 255, 0.9),
            0 2px 4px rgba(16, 24, 40, 0.05),
            0 18px 34px -24px rgba(30, 41, 89, 0.32);
    }
}

.fam-card-head {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 9px 12px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.fam-card-title {
    flex: 1;
    min-width: 0;
}

.fam-name {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.fam-key {
    display: block;
    margin-top: 2px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--muted);
}

.fam-badges {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 6px;
}

/* 依据 / 账号数：细边框胶囊 10.5px/600 */
.fam-basis {
    max-width: 150px;
    overflow: hidden;
    text-overflow: ellipsis;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 999px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 17px;
    white-space: nowrap;
}

.fam-basis.merged {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
}

.fam-accounts {
    padding: 0 7px;
    border: 1px solid #c7d2fe;
    border-radius: 999px;
    background: linear-gradient(180deg, #f5f7ff 0%, #eef2ff 100%);
    color: var(--brand);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 17px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 成员列表：紧凑逐行，主渠道浅底 */
.fam-members {
    list-style: none;
    margin: 0;
    padding: 4px 0;
}

.fam-member {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 32px;
    padding: 0 12px;
    font-size: 12.5px;
}

.fam-member + .fam-member {
    border-top: 1px dashed #f1f3f7;
}

.fam-member.primary {
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.055) 0%, rgba(79, 70, 229, 0.015) 72%, rgba(79, 70, 229, 0) 100%);
}

.fam-members:last-child {
    padding-bottom: 8px;
}

.fam-tag {
    flex: 0 0 auto;
    padding: 0 6px;
    border: 1px solid #e2e7f1;
    border-radius: 999px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 16px;
    white-space: nowrap;
}

.fam-tag.primary {
    border-color: #c7d2fe;
    background: linear-gradient(180deg, #f5f7ff 0%, #eef2ff 100%);
    color: var(--brand);
}

.fam-member-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-soft);
}

.fam-member-id {
    flex: 0 0 auto;
    max-width: 42%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--muted);
}

/* 历史成员：虚线框 + 浅冷灰底，与在役成员明确隔离 */
.fam-history {
    margin: 0 12px 10px;
    padding: 8px 10px;
    border: 1px dashed #dfe5f1;
    border-radius: 9px;
    background: linear-gradient(180deg, #fbfcff 0%, #f6f8fd 100%);
}

.fam-history-title {
    margin-bottom: 6px;
    font-size: 11px;
    color: var(--muted);
}

.fam-history-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}

.fam-history-id {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 6px;
    background: linear-gradient(180deg, #ffffff 0%, #f8fafd 100%);
    font-family: var(--font-mono);
    font-size: 10.5px;
    line-height: 18px;
    color: var(--muted);
    white-space: nowrap;
}

/* 骨架卡 */
.fam-skeleton-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fafbfe 100%);
}

.sk {
    display: block;
    height: 10px;
    border-radius: 999px;
    background: linear-gradient(100deg, #eef1f6 20%, #f8faff 42%, #eef1f6 64%);
    background-size: 220% 100%;
    animation: fam-sk-shimmer 1.4s linear infinite;
}

.sk-title { width: 38%; height: 12px; }
.sk-line { width: 100%; }
.sk-line.short { width: 58%; }

@keyframes fam-sk-shimmer {
    0% {
        background-position: 130% 0;
    }

    100% {
        background-position: -30% 0;
    }
}

/* 空态 */
.fam-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 52px 16px;
    text-align: center;
    background-image:
        radial-gradient(260px 120px at 50% 0%, rgba(79, 70, 229, 0.05) 0%, rgba(79, 70, 229, 0) 72%);
}

.fam-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 42px;
    height: 42px;
    margin-bottom: 4px;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    border: 1px solid #e0e7ff;
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.05),
        0 10px 22px -14px rgba(79, 70, 229, 0.5);
}

.fam-empty-icon :deep(svg) {
    width: 20px;
    height: 20px;
}

.fam-empty p {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--text-soft);
}

.fam-empty span {
    font-size: 12px;
    color: var(--muted);
}

@media (max-width: 900px) {
    .fam-stats {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .fam-stat:nth-child(3) {
        border-left: 0;
        border-top: 1px solid var(--line);
    }

    .fam-stat:nth-child(4) {
        border-top: 1px solid var(--line);
    }
}

@media (max-width: 760px) {
    .fam-search {
        width: 180px;
    }

    .fam-filter-note {
        margin-left: 0;
    }
}

@media (prefers-reduced-motion: reduce) {
    .fam-card,
    .fam-card:hover,
    .fam-card.merged:hover {
        transition: none;
        transform: none;
    }

    .sk {
        animation: none;
    }
}
</style>
