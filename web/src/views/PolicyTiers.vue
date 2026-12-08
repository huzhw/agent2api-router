<script setup>
import { computed, onMounted, ref } from 'vue';
import { NInput, NInputNumber } from 'naive-ui';
import Icon from '../components/Icon.vue';
import { useRoutingConfig } from '../composables/useRoutingConfig.js';
import { fmtTokens, fmtInt, fmtClock } from '../format.js';

/**
 * 规格档位页：每次请求按「从小到大」挑第一条够用的规格。
 * 支持增删、上下移动、改名称、上下文窗口/最大输出与适用场景；保存写数据库。
 * token 格式化走公共帮手（format.js）。
 */
const { routing, loading, saving, error, savedAt, dirtyCount, source, db, loaded, refresh, reset, save } = useRoutingConfig({
    pick(current) {
        return { tiers: current.tiers ?? [] };
    },
    diff(current, original) {
        const left = current.tiers ?? [];
        const right = original.tiers ?? [];
        let count = Math.abs(left.length - right.length);
        const length = Math.min(left.length, right.length);
        for (let index = 0; index < length; index += 1) {
            if (JSON.stringify(left[index]) !== JSON.stringify(right[index])) {
                count += 1;
            }
        }
        return count;
    }
});

const stats = computed(() => {
    const tiers = routing.value.tiers ?? [];
    const maxContext = Math.max(0, ...tiers.map(tier => Number(tier.context) || 0));
    const maxOutput = Math.max(0, ...tiers.map(tier => Number(tier.output) || 0));
    return [
        { label: '规格数量', value: tiers.length, hint: '至少留一条' },
        { label: '上下文窗口', value: fmtTokens(maxContext), hint: `${fmtInt(maxContext)} token` },
        { label: '最大输出 Token', value: fmtTokens(maxOutput), hint: `${fmtInt(maxOutput)} token` },
        { label: '配置来源', value: source.value === 'mysql' ? '数据库' : '本地文件', hint: db.value?.database ?? '—' }
    ];
});

/** 页面内输入 / 下拉统一 30px 高（naive small 默认 28px，只改本页主题变量） */
const controlTheme = { heightSmall: '30px' };

/** 前端校验提示（与 useRoutingConfig 的 error 分开，避免把「至少要留一条」画成「保存失败」） */
const notice = ref('');

/**
 * 已有多少模型在「能力档位」页人工指定了规格序号（后端存的是 1 起的数组下标）：
 * 上移 / 下移 / 删除会改变这些序号的指向，页面上要提醒先去核对。
 */
const pinnedCount = computed(() => Object.keys(routing.value.modelTiers ?? {}).length);

/** 加一条规格：默认给 1M / 60K，页面里可以直接改。 */
function addTier() {
    if (!Array.isArray(routing.value.tiers)) {
        return;
    }
    const tiers = routing.value.tiers;
    tiers.push({
        id: `t${Date.now()}`,
        label: `第${tiers.length + 1}条规格`,
        context: 1000000,
        output: 60000,
        enter: ''
    });
}

function removeTier(index) {
    if (routing.value.tiers.length <= 1) {
        notice.value = '至少要保留一条规格';
        return;
    }
    notice.value = '';
    routing.value.tiers.splice(index, 1);
}

function moveTier(index, offset) {
    const tiers = routing.value.tiers;
    const target = index + offset;
    if (target < 0 || target >= tiers.length) {
        return;
    }
    const [tier] = tiers.splice(index, 1);
    tiers.splice(target, 0, tier);
}

/** 保存前先做前端校验，别把 0 或空规格发到后端。 */
async function doSave() {
    notice.value = '';
    const tiers = routing.value.tiers ?? [];
    if (tiers.length === 0) {
        notice.value = '至少要保留一条规格';
        return;
    }
    for (let index = 0; index < tiers.length; index += 1) {
        if (!(Number(tiers[index].context) > 0)) {
            notice.value = `第 ${index + 1} 条规格的「上下文窗口」必须大于 0`;
            return;
        }
        if (!(Number(tiers[index].output) > 0)) {
            notice.value = `第 ${index + 1} 条规格的「最大输出 Token」必须大于 0`;
            return;
        }
    }
    await save();
}

/** 刷新：重读数据库里的当前值，并清掉上一次的输入提示。 */
async function reload() {
    notice.value = '';
    await refresh();
}

onMounted(reload);
</script>

<template>
    <div class="account-page">
        <section class="acct-panel pt-panel">
            <div class="pt-toolbar">
                <span class="pt-toolbar-note" title="从上往下就是优先顺序；每次请求选第一条够用的规格">
                    从上往下就是优先顺序；每次请求选第一条够用的规格
                </span>
                <div class="pt-toolbar-actions">
                    <span v-if="savedAt" class="pt-note">已保存 · {{ fmtClock(savedAt) }}</span>
                    <span class="pt-note">配置版本 {{ db?.revision ?? '—' }}</span>
                    <button class="btn small" :disabled="loading" @click="reload">刷新</button>
                    <button class="btn small primary" @click="addTier">加一条规格</button>
                </div>
            </div>

            <div v-if="source === 'file'" class="plan-notice danger">
                数据库不可用，当前使用本地文件配置；保存会失败，等数据库恢复后点「刷新」再改。
            </div>
            <div v-if="error" class="plan-notice danger">保存失败：{{ error }}</div>
            <div v-if="notice" class="plan-notice danger">{{ notice }}</div>
            <div v-if="pinnedCount > 0" class="plan-notice info">
                已有 {{ pinnedCount }} 个模型在「能力档位」页人工指定了规格序号；上移 / 下移 / 删除规格会改变这些序号的指向
                （删到越界时该指定退回自动），改完请回「能力档位」核对。
            </div>

            <div class="pt-stats">
                <div v-for="item in stats" :key="item.label" class="pt-stat">
                    <span class="pt-stat-label">{{ item.label }}</span>
                    <span class="pt-stat-value">{{ item.value }}</span>
                    <span class="pt-stat-hint" :title="item.hint">{{ item.hint }}</span>
                </div>
            </div>

            <div v-if="loading && !loaded" class="pt-skeleton" aria-hidden="true">
                <div v-for="row in 5" :key="row" class="pt-skeleton-row">
                    <span class="pt-sk pt-sk-no"></span>
                    <span class="pt-sk pt-sk-label"></span>
                    <span class="pt-sk pt-sk-mid"></span>
                    <span class="pt-sk pt-sk-mid"></span>
                    <span class="pt-sk pt-sk-tail"></span>
                </div>
            </div>

            <div v-else-if="(routing.tiers || []).length === 0" class="pt-empty">
                <span class="pt-empty-icon"><Icon name="stack" /></span>
                <span class="pt-empty-title">还没有规格</span>
                <span class="pt-empty-text">至少保留一条规格，点「加一条规格」开始配置。</span>
            </div>

            <div v-else class="pt-card">
                <header class="pt-card-head">
                    <div class="pt-card-ident">
                        <span class="pt-badge">规</span>
                        <div class="pt-card-text">
                            <span class="pt-card-title">规格表</span>
                            <span class="pt-card-desc" title="每条规格写清上下文窗口、最大输出 Token 和适用场景">每条规格写清上下文窗口、最大输出 Token 和适用场景</span>
                        </div>
                    </div>
                    <span class="pt-pill">{{ (routing.tiers || []).length }} 条</span>
                </header>
                <table class="pt-table">
                    <colgroup>
                        <col class="pt-c-no" />
                        <col class="pt-c-label" />
                        <col class="pt-c-ctx" />
                        <col class="pt-c-out" />
                        <col />
                        <col class="pt-c-op" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>序号</th>
                            <th>名称</th>
                            <th class="pt-th-num">上下文窗口（token）</th>
                            <th class="pt-th-num">最大输出 Token</th>
                            <th>适用场景</th>
                            <th>操作</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="(tier, index) in routing.tiers" :key="tier.id || index">
                            <td>
                                <span class="pt-tier-no">{{ index + 1 }}</span>
                            </td>
                            <td>
                                <n-input
                                    v-model:value="tier.label"
                                    size="small"
                                    placeholder="名称"
                                    :theme-overrides="controlTheme"
                                    class="pt-input"
                                />
                            </td>
                            <td>
                                <div class="pt-num">
                                    <n-input-number
                                        v-model:value="tier.context"
                                        size="small"
                                        :min="1"
                                        :step="10000"
                                        :theme-overrides="controlTheme"
                                        class="pt-num-input"
                                    />
                                    <span class="pt-scale" :title="fmtInt(tier.context)">= {{ fmtTokens(tier.context) }}</span>
                                </div>
                            </td>
                            <td>
                                <div class="pt-num">
                                    <n-input-number
                                        v-model:value="tier.output"
                                        size="small"
                                        :min="1"
                                        :step="1000"
                                        :theme-overrides="controlTheme"
                                        class="pt-num-input"
                                    />
                                    <span class="pt-scale" :title="fmtInt(tier.output)">= {{ fmtTokens(tier.output) }}</span>
                                </div>
                            </td>
                            <td>
                                <n-input
                                    v-model:value="tier.enter"
                                    size="small"
                                    placeholder="写清楚什么情况下用这条规格"
                                    :theme-overrides="controlTheme"
                                    class="pt-input"
                                />
                            </td>
                            <td>
                                <div class="pt-ops">
                                    <button class="btn small" :disabled="index === 0" title="上移一条" @click="moveTier(index, -1)">上移</button>
                                    <button class="btn small" :disabled="index === routing.tiers.length - 1" title="下移一条" @click="moveTier(index, 1)">下移</button>
                                    <button class="btn small danger-text" title="删除这条规格" @click="removeTier(index)">删除</button>
                                </div>
                            </td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <div class="pt-savebar">
                <div class="pt-savebar-text">
                    <span v-if="dirtyCount > 0" class="pt-pill warn">未保存 {{ dirtyCount }} 处修改</span>
                    <span v-else class="pt-muted">没有未保存的修改</span>
                </div>
                <div class="pt-savebar-actions">
                    <button class="btn small" :disabled="saving || dirtyCount === 0" @click="reset">还原</button>
                    <button class="btn small primary" :disabled="saving || dirtyCount === 0" @click="doSave">
                        {{ saving ? '保存中…' : '保存' }}
                    </button>
                </div>
            </div>

            <div class="pt-footer">
                <span>保存后立即生效 · 从上往下就是优先顺序</span>
                <span>改错了点「刷新」能拿回当前保存的值</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 规格档位页视觉：白卡 + 紧凑规格表 ─────────────────────
   令牌统一取 styles.css 的 :root；本页只做版式，不改规格与保存逻辑。 */

.pt-panel {
    min-width: 0;
}

/* 工具栏：一行排开，输入框 / 下拉 30px */
.pt-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
    background: var(--panel);
}

.pt-toolbar-note {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pt-toolbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.pt-note {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
}

/* 读数卡：每页顶部四块汇总 */
.pt-stats {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px;
    padding: 12px 14px 0;
}

.pt-stat {
    display: flex;
    flex-direction: column;
    min-width: 0;
    padding: 10px 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--panel);
    box-shadow: var(--shadow);
}

.pt-stat-label {
    overflow: hidden;
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pt-stat-value {
    margin-top: 2px;
    color: var(--text);
    font-size: 21px;
    font-weight: 600;
    line-height: 1.25;
    letter-spacing: -0.3px;
    font-variant-numeric: tabular-nums;
}

.pt-stat-hint {
    overflow: hidden;
    margin-top: 2px;
    color: var(--muted);
    font-size: 10.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

/* 规格表卡片：白底 + 1px 描边 + 10px 圆角 */
.pt-card {
    margin: 12px 14px 0;
    overflow: hidden;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--panel);
    box-shadow: var(--shadow);
}

.pt-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--line);
}

.pt-card-ident {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
}

.pt-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 24px;
    width: 24px;
    height: 24px;
    border-radius: 7px;
    background: var(--brand-soft);
    color: var(--brand);
    font-size: 12px;
    font-weight: 700;
}

.pt-card-text {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.pt-card-title {
    flex: none;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
}

.pt-card-desc {
    overflow: hidden;
    color: var(--muted);
    font-size: 12px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

/* 细边框胶囊 */
.pt-pill {
    display: inline-flex;
    align-items: center;
    height: 19px;
    padding: 0 7px;
    border: 1px solid var(--line);
    border-radius: 99px;
    background: var(--surface-2);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.pt-pill.warn {
    border-color: #fde68a;
    background: var(--warn-soft);
    color: var(--warn);
}

/* 表格：宽度永远等于卡片宽度，列按百分比 + 固定末列，不横向滚动 */
.pt-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
}

.pt-table col.pt-c-no {
    width: 52px;
}

.pt-table col.pt-c-label {
    width: 16%;
}

.pt-table col.pt-c-ctx {
    width: 21%;
}

.pt-table col.pt-c-out {
    width: 19%;
}

.pt-table col.pt-c-op {
    width: 196px;
}

.pt-table th {
    position: static;
    height: 34px;
    padding: 0 10px;
    border-top: 0;
    border-bottom: 1px solid var(--line);
    background: var(--surface-2);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    text-align: left;
    white-space: nowrap;
}

.pt-table th.pt-th-num {
    text-align: right;
}

.pt-table td {
    height: 40px;
    padding: 4px 10px;
    overflow: hidden;
    border-bottom: 1px solid #f2f4f7;
    color: var(--text-soft);
    font-size: 12.5px;
    vertical-align: middle;
}

.pt-table tbody tr:hover td {
    background: #FAFBFC;
}

.pt-table tbody tr:last-child td {
    border-bottom: 0;
}

.pt-tier-no {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 7px;
    background: var(--brand-soft);
    color: var(--brand);
    font-size: 12px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
}

.pt-input {
    width: 100%;
}

.pt-num {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.pt-num-input {
    flex: 1 1 auto;
    min-width: 0;
    width: 100%;
}

.pt-num-input :deep(.n-input__input-el) {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

.pt-scale {
    flex: 0 0 auto;
    color: var(--muted);
    font-size: 10.5px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

.pt-ops {
    display: flex;
    align-items: center;
    gap: 4px;
}

.pt-ops .btn.small {
    height: 26px;
    padding: 0 8px;
    font-size: 11px;
}

.pt-muted {
    color: var(--muted);
    font-size: 11.5px;
}

/* 空态 / 骨架 */
.pt-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    margin: 12px 14px 0;
    padding: 44px 16px;
    border: 1px dashed var(--line-strong);
    border-radius: var(--radius);
    background: var(--panel);
    text-align: center;
}

.pt-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 40px;
    height: 40px;
    margin-bottom: 4px;
    border: 1px solid var(--line);
    border-radius: 50%;
    background: var(--surface-2);
    color: var(--faint);
}

.pt-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.pt-empty-title {
    color: var(--text-soft);
    font-size: 13px;
    font-weight: 600;
}

.pt-empty-text {
    color: var(--muted);
    font-size: 12px;
}

.pt-skeleton {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 14px 0;
}

.pt-skeleton-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--panel);
}

.pt-sk {
    height: 12px;
    border-radius: 6px;
    background: #eef1f6;
    animation: pt-sk-pulse 1.4s ease-in-out infinite;
}

.pt-sk-no {
    width: 24px;
}

.pt-sk-label {
    width: 18%;
}

.pt-sk-mid {
    width: 20%;
}

.pt-sk-tail {
    width: 24%;
    margin-left: auto;
}

@keyframes pt-sk-pulse {
    0%,
    100% {
        opacity: 0.55;
    }

    50% {
        opacity: 1;
    }
}

/* 保存条 / 页脚 */
.pt-savebar {
    position: sticky;
    bottom: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-top: 12px;
    padding: 10px 14px;
    border-top: 1px solid var(--line);
    background: var(--panel);
}

.pt-savebar-text {
    min-width: 0;
}

.pt-savebar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.pt-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 14px;
    border-top: 1px solid var(--line);
    background: var(--surface-2);
    color: var(--muted);
    font-size: 11.5px;
}

@media (max-width: 1280px) {
    .pt-stats {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}
</style>
