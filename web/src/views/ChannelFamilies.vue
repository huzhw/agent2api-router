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

/** 只看合并过的族（多成员），独立渠道默认收起 */
const onlyMerged = ref(true);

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

/** 勾选「只看合并过的族」时的行数：多成员合并 + 带历史成员的族 */
const filterCount = computed(() => mergedCount.value + historyFamilyCount.value);

const shown = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    return families.value.filter(item => {
        if (onlyMerged.value && item.members.length <= 1 && item.historyMembers.length === 0) {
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
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    同一家上游被网关拆成多个插件条目时归一族：单活跃号、在飞、冷却、换号锁按族共享
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">族表随账号同步自动重算 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读族表（只读，不写任何配置）" @click="load">刷新</button>
                </div>
            </div>

            <div class="plan-notice info">
                判定规则（只认名称亲和）：<code>&lt;base&gt;-plugin</code> / <code>&lt;base&gt;-cn</code> 且
                <code>&lt;base&gt;</code> 本身是真实存在的渠道 → 归入 <code>&lt;base&gt;</code> 的族；
                <code>-intl</code> 等其他后缀不参与判族。本页纯展示，新加插件渠道下一轮账号同步自动出现。
                <br />
                历史成员：已删除、但账本里仍有记录的渠道 id，只读展示，不参与判族与调度。
            </div>

            <div class="acct-filters">
                <NInput v-model:value="keyword" size="small" clearable placeholder="搜渠道 id / 显示名…" class="acct-search" />
                <label class="acct-check">
                    <input v-model="onlyMerged" type="checkbox" />
                    只看合并过的族（含历史，{{ filterCount }} 个）
                </label>
            </div>

            <div v-if="error" class="plan-notice danger">族表读取失败：{{ error }}</div>

            <div class="acct-scroll">
            <table class="plan-table">
                <thead>
                    <tr>
                        <th>族（主渠道）</th>
                        <th>成员渠道</th>
                        <th title="族内全部成员渠道的账号数合计">族内账号数</th>
                        <th>判定依据</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="item in shown" :key="item.key">
                        <td>
                            <div class="channel-name">{{ memberLabel(item.key) }}</div>
                            <div class="channel-id">{{ item.key }}</div>
                        </td>
                        <td>
                            <div v-for="id in item.members" :key="id" class="family-member">
                                <span class="channel-id">{{ id }}</span>
                                <span class="muted-text">{{ memberLabel(id) }}</span>
                            </div>
                            <div v-if="item.historyMembers.length" class="family-history">
                                历史成员（已删除，不参与调度）：{{ item.historyMembers.join('、') }}
                            </div>
                        </td>
                        <td>{{ item.accounts }}</td>
                        <td>
                            <span class="family-basis" :class="{ merged: item.members.length > 1 }">{{ item.basis }}</span>
                        </td>
                    </tr>
                    <tr v-if="shown.length === 0">
                        <td colspan="4" class="muted-text">没有符合条件的族（取消「只看合并过的族」看全部独立渠道）</td>
                    </tr>
                </tbody>
            </table>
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
.family-member {
    display: flex;
    align-items: baseline;
    gap: 6px;
    line-height: 1.6;
}

/* 历史成员提示：已删除的渠道 id，只读展示 */
.family-history {
    margin-top: 4px;
    font-size: 12px;
    line-height: 1.6;
    color: var(--text-muted, #64748b);
}

.family-basis {
    display: inline-block;
    padding: 1px 8px;
    border-radius: 10px;
    font-size: 12px;
    background: var(--chip-bg, rgba(148, 163, 184, 0.16));
    color: var(--text-muted, #64748b);
}

.family-basis.merged {
    background: rgba(34, 197, 94, 0.16);
    color: #16a34a;
}

.acct-filters {
    display: flex;
    align-items: center;
    gap: 12px;
    margin: 8px 0;
}

.acct-check {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 13px;
}
</style>
