<script setup>
import SwitchShell from './SwitchShell.vue';
import { useSwitchRules } from './useSwitchRules.js';

/**
 * 换号规则 · 第 3 环「挑模型排序」：渠道内挑代表模型，再跨渠道排主次。
 * 胶囊串与明细表共用 sortStages 一份口径，改规则只改 composable。
 */
const { loading, updatedAt, refreshLocal, stageTitles, sortStages } = useSwitchRules();
</script>

<template>
    <SwitchShell
        :stage="3"
        lead="第 3 环 · 挑模型排序：两段排序，从主到次"
        :updated-at="updatedAt"
        :loading="loading"
        @refresh="refreshLocal"
    >
        <div class="plan-sw-flow">
            <div class="plan-sw-card" :title="stageTitles.stage3">
                <div class="plan-sw-head">
                    <div>
                        <div class="plan-sw-title"><span class="plan-sw-step">3</span>挑模型与选渠道：两段排序，从主到次</div>
                        <div class="plan-sw-sub">胶囊串是速览，悬停看每个键的完整口径；下面两张明细表写清「查什么、平了再看谁」</div>
                    </div>
                </div>
                <div v-for="stage in sortStages" :key="stage.key" class="plan-sw-subcard">
                    <div class="plan-sw-cap tight">{{ stage.label }}：{{ stage.lead }}</div>
                    <div class="sw-chain">
                        <template v-for="(row, idx) in stage.rows" :key="stage.key + row.k">
                            <span class="sw-pill" :class="{ primary: idx === 0, warn: row.warn }" :title="row.d">{{ row.pill }}</span>
                            <span v-if="idx < stage.rows.length - 1" class="sw-arrow">→</span>
                        </template>
                    </div>
                    <div class="plan-sw-more">
                        <table class="plan-table plan-switch-table">
                            <colgroup>
                                <col class="c-key" />
                                <col class="c-desc" />
                                <col class="c-next" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>键（从主到次）</th>
                                    <th>查什么</th>
                                    <th>平了再看谁</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="(row, idx) in stage.rows" :key="row.k" :class="{ 'row-warn': row.warn }">
                                    <td>{{ idx + 1 }}. {{ row.k }}</td>
                                    <td>{{ row.d }}</td>
                                    <td>{{ stage.rows[idx + 1]?.k ?? '—' }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                    <div v-if="stage.special" class="plan-sw-sub">
                        <span class="sw-chip warn">特例</span>
                        {{ stage.special }}
                    </div>
                    <div v-if="stage.key === 'inner'" class="plan-sw-sub">
                        -1017 与普通版默认是两个条目；配了归类映射就按映射合并 / 拆开，不再固定 ·
                        换号档在跨渠道里也只排第 4 位，同分内才起作用
                    </div>
                </div>
                <div class="plan-sw-exit">
                    <span class="plan-sw-exit-label">出口</span>
                    <span class="sw-chip ok">冠军渠道 + 代表模型 → 进第 4 环定号</span>
                </div>
            </div>
        </div>
    </SwitchShell>
</template>

<style scoped>
/* ── 第 3 环：两段排序子卡 + 细胶囊排序链（白卡 / 轻量线，只在本页生效）── */

.plan-sw-flow {
    padding: 12px 14px 14px;
}

.plan-sw-card {
    margin: 0;
    padding: 0;
    overflow: hidden;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 46%, #fafbfe 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
}

.plan-sw-head {
    padding: 14px 16px 12px;
    background: linear-gradient(180deg, #fcfdff 0%, #f8faff 100%);
}

.plan-sw-title {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
}

/* 环序号：卡头左侧的小圆章 */
.plan-sw-step {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    flex: 0 0 20px;
    border: 1px solid #c7d2fe;
    border-radius: 999px;
    background: linear-gradient(180deg, #eef2ff 0%, #e3e9ff 100%);
    color: #4338ca;
    font-size: 10.5px;
    font-weight: 700;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.plan-sw-sub {
    margin-top: 4px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.6;
}

/* 两段排序：上下分节，浅底 + 左侧品牌色条，像两张小卡 */
.plan-sw-subcard {
    margin: 0;
    padding: 0;
    border: 0;
    border-top: 1px solid var(--line);
    border-radius: 0;
    background: linear-gradient(180deg, #fbfcff 0%, #f7f9fe 100%);
    box-shadow: inset 2px 0 0 rgba(79, 70, 229, 0.22);
}

.plan-sw-cap.tight {
    display: flex;
    align-items: center;
    gap: 7px;
    margin: 0;
    padding: 12px 16px 0;
    color: var(--text);
    font-size: 12.5px;
    font-weight: 600;
}

/* 子卡标题前的品牌小方点 */
.plan-sw-cap.tight::before {
    content: "";
    width: 6px;
    height: 6px;
    flex: 0 0 6px;
    border-radius: 2px;
    background: linear-gradient(180deg, #7c7cf6 0%, #4f46e5 100%);
    box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.10);
}

/* 排序链：细胶囊 + 轻箭头 */
.sw-chain {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
    margin: 8px 0 10px;
    padding: 0 16px;
}

.sw-pill {
    display: inline-flex;
    align-items: center;
    height: 22px;
    padding: 0 9px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: linear-gradient(180deg, #ffffff 0%, #f4f7fd 100%);
    color: var(--text-soft);
    font-size: 11.5px;
    line-height: 1;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.sw-pill.primary {
    border-color: #c7d2fe;
    background: linear-gradient(180deg, #ffffff 0%, #eef2ff 100%);
    color: var(--brand);
    font-weight: 600;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.95),
        0 1px 2px rgba(79, 70, 229, 0.12);
}

.sw-pill.warn {
    border-color: #fde68a;
    background: linear-gradient(180deg, #fffdf7 0%, #fff7e3 100%);
    color: var(--warn);
}

/* 排序链箭头：小圆点状，比裸箭头更轻 */
.sw-arrow {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #f1f4fa;
    color: #8a97b0;
    font-size: 10px;
}

/* 明细表：铺满子卡，表头 11.5px、正文 12.5px、行高 40px */
.plan-sw-more {
    margin: 0;
}

.plan-table {
    width: 100%;
    table-layout: fixed;
}

.plan-table th {
    position: static;
    height: 34px;
    padding: 0 12px;
    border-top: 0;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    white-space: nowrap;
}

.plan-table.plan-switch-table td {
    height: 40px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--line);
    color: var(--text-soft);
    font-size: 12.5px;
    line-height: 1.6;
    vertical-align: middle;
    overflow-wrap: anywhere;
    white-space: pre-line;
}

.plan-table tbody tr:hover td {
    background: #f3f7ff;
}

.plan-table tbody tr:last-child td {
    border-bottom: 0;
}

.plan-table.plan-switch-table td:first-child {
    color: var(--text);
    font-weight: 500;
}

/* 换号档警示：只加左 2px 琥珀色条，不整行铺色 */
.plan-switch-table tr.row-warn td {
    background: transparent;
}

.plan-switch-table tr.row-warn:hover td {
    background: #f3f7ff;
}

.plan-switch-table tr.row-warn td:first-child {
    box-shadow: inset 2px 0 0 #f59e0b;
}

/* 特例与补充说明 */
.plan-sw-sub {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 6px;
    padding: 8px 16px 12px;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.6;
}

.sw-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 9px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--panel);
    color: var(--text-soft);
    font-size: 11.5px;
    line-height: 1.5;
    white-space: nowrap;
}

.sw-chip::before {
    content: "";
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: currentColor;
    opacity: 0.75;
}

.sw-chip.warn {
    border-color: #fde68a;
    background: #fffdf7;
    color: #b45309;
}

.plan-sw-exit {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: 0;
    padding: 10px 16px 12px;
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, #fbfcff 0%, #f5f8fe 100%);
}

.plan-sw-exit-label {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 999px;
    background: var(--panel);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
}

.sw-chip.ok {
    border-color: #bbf7d0;
    background: linear-gradient(180deg, #fbfefc 0%, #f0fbf5 100%);
    color: #047857;
}

.sw-chip.warn {
    border-color: #fde68a;
    background: linear-gradient(180deg, #fffdf7 0%, #fff7e3 100%);
    color: #b45309;
}
</style>
