<script setup>
/**
 * 「排行榜补录」页：模型评分的查看与修改（ModelCapability 的评分模式）。
 * 页面本体（加载 / 草稿 / 保存）与「归类」页共用，这里只负责选定模式。
 */
import ModelCapability from './ModelCapability.vue';
</script>

<template>
    <ModelCapability mode="score" class="score-page" />
</template>

<style scoped>
/* 页面本体在共用组件 ModelCapability.vue：
   这里只用页面作用域的 :deep 细化视觉 —— 白卡 / 紧凑表 / 分数右对齐，不改它的结构与数据。 */
:deep(.channel-section.channel-tinted) {
    background: var(--panel);
    border: 1px solid var(--line);
    border-left: 1px solid var(--line);
    border-radius: 10px;
    box-shadow: var(--shadow);
}

:deep(.channel-tinted .channel-section-head) {
    background: var(--surface-2);
}

:deep(.channel-tinted th) {
    background: var(--surface-2);
    border-top-color: var(--line);
    border-bottom-color: var(--line);
}

:deep(.cap-family-card .channel-section-head) {
    align-items: center;
    padding: 10px 14px 8px;
}

:deep(.channel-name) {
    font-size: 13px;
    font-weight: 600;
}

:deep(.cap-family-sub) {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 统计卡：由渐变底改为白卡细框 */
:deep(.stat-card) {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 10px;
    box-shadow: var(--shadow);
}

:deep(.stat-value) {
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

/* 卡头三个分数：标签小、数字右对齐等宽 */
:deep(.cap-score-label) {
    font-size: 10.5px;
    color: var(--muted);
}

:deep(.cap-score-cell .score-badge) {
    min-width: 44px;
    text-align: right;
    font-variant-numeric: tabular-nums;
}

:deep(.cap-members) {
    margin: 0 14px 12px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--panel);
}

:deep(.cap-members-table) {
    font-size: 12.5px;
}

:deep(.cap-members-table th) {
    height: 34px;
    padding: 0 10px;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
    background: var(--surface-2);
}

:deep(.cap-members-table td) {
    height: 39px;
    padding: 0 10px;
    border-bottom: 1px solid #f0f2f7;
}

:deep(.cap-members-table tbody tr:hover td) {
    background: #fafbfc;
}

/* 批量改分弹窗：表头 / 行高与主表一致，分数列右对齐 */
:deep(.cap-score-table) {
    font-size: 12.5px;
}

:deep(.cap-score-table th) {
    height: 34px;
    padding: 0 10px;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
    background: var(--surface-2);
}

:deep(.cap-score-table td) {
    height: 39px;
    padding: 0 10px;
    border-bottom: 1px solid #f0f2f7;
}

:deep(.cap-score-table th:nth-child(2)) {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

:deep(.cap-score-table th:nth-child(4)) {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

:deep(.cap-score-table th:nth-child(5)) {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

:deep(.cap-score-table td:nth-child(2)) {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

:deep(.cap-score-table td:nth-child(4)) {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

:deep(.cap-score-table td:nth-child(5)) {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

/* 输入框统一宽度，右缘与数字列对齐 */
:deep(.score-input) {
    width: 120px;
}

:deep(.score-wrap .score-input) {
    width: 120px;
}

/* 长 key 省略：家族键 / 行键超宽截断，悬停 title 看全 */
:deep(.cap-score-table td:first-child .add-model-name),
:deep(.cap-score-table td:first-child .account-sub),
:deep(.cap-clean-table td .add-model-name) {
    display: block;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 徽标统一细边框胶囊 10.5px/600 */
:deep(.cap-badge) {
    padding: 0 7px;
    border: 1px solid transparent;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 17px;
}

/* 保存条贴底：白底 + 顶部细线，主按钮品牌色 */
:deep(.save-bar) {
    padding: 10px 16px;
    border-top: 1px solid var(--line);
    background: rgba(255, 255, 255, 0.97);
}

:deep(.save-bar .btn.primary) {
    background: var(--brand);
    border-color: var(--brand);
}

:deep(.save-bar .btn.primary:hover:not(:disabled)) {
    background: var(--brand-hover);
    border-color: var(--brand-hover);
}
</style>
