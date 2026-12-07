<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import { fetchFamilies } from '../api.js';
import { fmtClock } from '../format.js';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';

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
            <div class="acct-toolbar">
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">族表随账号同步自动重算 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读族表（只读，不写任何配置）" @click="load">刷新</button>
                </div>
            </div>

            <!-- 统计小卡：一屏看清族表规模 -->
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
                        判定只认名称亲和：<code>&lt;base&gt;-plugin</code> / <code>&lt;base&gt;-cn</code>
                        且 <code>&lt;base&gt;</code> 是真实渠道 → 归入 <code>&lt;base&gt;</code> 的族
                    </span>
                    <button class="fam-rule-toggle" @click="ruleOpen = !ruleOpen">
                        {{ ruleOpen ? '收起规则' : '展开规则' }}
                    </button>
                </div>
                <div v-if="ruleOpen" class="fam-rule-detail">
                    <code>-intl</code> 等其他后缀不参与判族；<code>&lt;base&gt;</code> 不存在的带后缀条目独立成族；叠后缀只剥一层。
                    本页纯展示，新加插件渠道下一轮账号同步自动出现，无需改代码。<br />
                    历史成员：已删除、但账本里仍有记录的渠道 id，只读展示，不参与判族与调度。
                </div>
            </div>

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
                    <NInput v-model:value="keyword" size="small" clearable placeholder="渠道 id / 显示名…" class="acct-search" />
                </div>
                <span class="muted-text fam-filter-note">显示 {{ shown.length }} / {{ scopeCount }} 族</span>
            </div>

            <div v-if="error" class="plan-notice danger">族表读取失败：{{ error }}</div>

            <!-- 族卡片网格：卡头（族名 + 依据 + 账号数）/ 成员逐行 / 历史成员虚线隔离 -->
            <div class="fam-grid">
                <article
                    v-for="item in shown"
                    :key="item.key"
                    class="fam-card"
                    :class="{ merged: item.members.length > 1 }"
                >
                    <header class="fam-card-head">
                        <div class="fam-card-title">
                            <span class="fam-name" :title="memberLabel(item.key)">{{ memberLabel(item.key) }}</span>
                            <span class="fam-key">{{ item.key }}</span>
                        </div>
                        <div class="fam-badges">
                            <span class="fam-basis" :class="{ merged: item.members.length > 1 }">{{ item.basis }}</span>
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
                            <code class="fam-member-id">{{ id }}</code>
                        </li>
                    </ul>

                    <div v-if="item.historyMembers.length" class="fam-history">
                        <div class="fam-history-title">历史成员 · 已删除，不参与判族与调度</div>
                        <div class="fam-history-list">
                            <code v-for="id in item.historyMembers" :key="id" class="fam-history-id">{{ id }}</code>
                        </div>
                    </div>
                </article>

                <div v-if="shown.length === 0" class="empty fam-empty">
                    没有符合条件的族（切到「全部」看所有独立渠道）
                </div>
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
/* 统计小卡：数字大、标签小，四张等宽 */
.fam-stats {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px;
    padding: 12px 12px 0;
}

.fam-stat {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 9px 12px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: #fbfcff;
}

.fam-stat b {
    font-size: 20px;
    font-weight: 700;
    line-height: 1;
    color: var(--text);
    font-variant-numeric: tabular-nums;
}

.fam-stat span {
    font-size: 11.5px;
    color: var(--muted);
}

.fam-stat.merged b {
    color: var(--ok);
}

.fam-stat.history b {
    color: var(--warn);
}

/* 判定规则条：一行摘要 + 展开按钮，详情用虚线分隔 */
.fam-rule {
    margin: 10px 12px 0;
    padding: 8px 12px;
    border: 1px solid #dbe6ff;
    border-radius: 8px;
    background: var(--info-soft);
    color: #1e40af;
    font-size: 11.5px;
    line-height: 1.6;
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
    font-size: 11.5px;
    color: var(--info);
    cursor: pointer;
    white-space: nowrap;
}

.fam-rule-toggle:hover {
    text-decoration: underline;
}

.fam-rule-detail {
    margin-top: 6px;
    padding-top: 6px;
    border-top: 1px dashed #c7d7fe;
    color: #475569;
}

.fam-rule code {
    padding: 0 4px;
    border-radius: 4px;
    background: rgba(37, 99, 235, 0.1);
    font-family: ui-monospace, Consolas, monospace;
    font-size: 10.5px;
}

/* 筛选条：分段按钮 + 搜索 + 右侧行数 */
.fam-filters {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    padding: 12px 12px 0;
}

.fam-filter-note {
    margin-left: auto;
}

/* 族卡片网格：窄屏自动降成单列；卡片按内容高，不强行拉齐留白 */
.fam-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
    align-items: start;
    gap: 12px;
    padding: 12px;
}

.fam-card {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: #fff;
    overflow: hidden;
    transition: border-color 0.15s, box-shadow 0.15s;
}

.fam-card:hover {
    border-color: #c7d2fe;
    box-shadow: 0 6px 18px -12px rgba(79, 70, 229, 0.4);
}

.fam-card-head {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--line);
    background: #fbfcff;
}

.fam-card-title {
    flex: 1;
    min-width: 0;
}

.fam-name {
    display: block;
    font-size: 13.5px;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.fam-key {
    display: block;
    margin-top: 2px;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 10.5px;
    color: var(--muted);
}

.fam-badges {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 6px;
}

.fam-basis {
    padding: 1px 8px;
    border: 1px solid var(--line);
    border-radius: 99px;
    background: #f1f3f8;
    color: #64748b;
    font-size: 11px;
    white-space: nowrap;
}

.fam-basis.merged {
    border-color: #bbf7d0;
    background: var(--ok-soft);
    color: var(--ok);
}

.fam-accounts {
    padding: 1px 8px;
    border-radius: 99px;
    background: var(--brand-soft);
    color: var(--brand);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 成员逐行：主渠道行浅底 + 实心「主」标，其余「成员」灰标 */
.fam-members {
    list-style: none;
    margin: 0;
    padding: 4px 0;
}

.fam-member {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    font-size: 12.5px;
}

.fam-member + .fam-member {
    border-top: 1px dashed #eef0f6;
}

/* 没有历史成员区时，成员列表直接收尾：补一点底部留白，不贴卡片边 */
.fam-members:last-child {
    padding-bottom: 8px;
}

.fam-member.primary {
    background: #fafbff;
}

.fam-tag {
    flex: 0 0 34px;
    border-radius: 4px;
    background: #f1f3f8;
    color: #64748b;
    font-size: 10px;
    line-height: 16px;
    text-align: center;
}

.fam-tag.primary {
    background: var(--brand);
    color: #fff;
}

.fam-member-name {
    flex: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.fam-member-id {
    flex: 0 0 auto;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 10.5px;
    color: var(--muted);
}

/* 历史成员：虚线框 + 灰底，与在役成员明确隔离 */
.fam-history {
    margin: 0 12px 10px;
    padding: 8px 10px;
    border: 1px dashed var(--line-strong);
    border-radius: 8px;
    background: #f8fafc;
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
    padding: 1px 7px;
    border: 1px solid var(--line);
    border-radius: 4px;
    background: #fff;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 10.5px;
    color: #64748b;
}

.fam-empty {
    grid-column: 1 / -1;
}

@media (max-width: 900px) {
    .fam-stats {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}
</style>
