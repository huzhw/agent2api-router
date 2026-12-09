<script setup>
/**
 * 「排行榜补录」页：模型评分的查看与修改（ModelCapability 的评分模式）。
 * 页面本体（加载 / 草稿 / 保存）与「归类」页共用，这里只负责选定模式。
 */
import ModelCapability from './ModelCapability.vue';
</script>

<template>
    <ModelCapability mode="score" />
</template>

<style scoped>
/* 页面本体在共用组件 ModelCapability.vue：
   这里只用页面作用域的 :deep 细化视觉 —— 白卡 / 紧凑表 / 分数右对齐，不改它的结构与数据。 */
:deep(.channel-section.channel-tinted) {
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 46%, #fafbfe 100%);
    border: 1px solid #e4e9f3;
    border-left: 1px solid #e4e9f3;
    border-radius: var(--radius);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
}

:deep(.channel-tinted .channel-section-head) {
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

:deep(.channel-tinted th) {
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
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

/* 统计卡：白卡细框 + 顶部内高光 + 两层阴影 */
:deep(.stat-card) {
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 46%, #fafbfe 100%);
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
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
    border: 1px solid #e4e9f3;
    border-radius: 8px;
    background: #ffffff;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

:deep(.cap-members-table) {
    font-size: 12.5px;
}

:deep(.cap-members-table th) {
    height: 34px;
    padding: 0 10px;
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--muted);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
}

:deep(.cap-members-table td) {
    height: 39px;
    padding: 0 10px;
    border-bottom: 1px solid #f0f2f7;
}

:deep(.cap-members-table tbody tr:hover td) {
    background: #f3f7ff;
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
    letter-spacing: 0.04em;
    color: var(--muted);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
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

/* 保存条贴底：白底渐变 + 顶部细线，主按钮品牌渐变 */
:deep(.save-bar) {
    padding: 10px 16px;
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.97) 0%, #fafbfe 100%);
}

:deep(.save-bar .btn.primary) {
    background: linear-gradient(135deg, #5f61ea 0%, #4f46e5 52%, #4338ca 100%);
    border-color: rgba(67, 56, 202, 0.90);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.22),
        0 1px 2px rgba(49, 46, 129, 0.18),
        0 10px 20px -14px rgba(79, 70, 229, 0.90);
}

:deep(.save-bar .btn.primary:hover:not(:disabled)) {
    background: linear-gradient(135deg, #5b5ce8 0%, #4f46e5 55%, #4338ca 100%);
    border-color: rgba(67, 56, 202, 0.95);
}
</style>
