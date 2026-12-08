<script setup>
/**
 * 「归类」页：渠道 × 模型的归属关系维护（ModelCapability 的归类模式）。
 * 页面本体（加载 / 草稿 / 保存）与「排行榜补录」页共用，这里只负责选定模式。
 */
import ModelCapability from './ModelCapability.vue';
</script>

<template>
    <ModelCapability mode="alias" class="alias-page" />
</template>

<style scoped>
/* 页面本体在共用组件 ModelCapability.vue：
   这里只用页面作用域的 :deep 细化视觉 —— 白卡 / 紧凑表 / 细胶囊，不改它的结构与数据。 */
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

:deep(.cap-members) {
    margin: 0 14px 12px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--panel);
}

/* 成员表：表头 11.5/600、正文 12.5、行高 39、悬停 #FAFBFC */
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

:deep(.cap-members-table .cap-col-provider) {
    width: 280px;
}

:deep(.cap-members-table .cap-col-row) {
    width: 200px;
}

:deep(.cap-members-table .cap-col-ops) {
    width: 230px;
}

/* 徽标一律细边框胶囊 10.5px/600 */
:deep(.cap-badge) {
    padding: 0 7px;
    border: 1px solid transparent;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 17px;
}

:deep(.cap-badge-exact) {
    border-color: #c7d2fe;
    background: var(--brand-soft);
    color: var(--brand);
}

:deep(.cap-badge-wild) {
    border-color: #bae6fd;
    background: var(--info-soft);
    color: var(--info);
}

:deep(.cap-badge-builtin) {
    border-color: var(--line);
    background: var(--surface-2);
    color: var(--muted);
}

/* 就地编辑条：浅底细框，输入同一行对齐 */
:deep(.cap-member-editor) {
    margin: 8px 14px 0;
    padding: 8px 10px;
    border: 1px solid var(--line-strong);
    border-radius: 8px;
    background: var(--surface-2);
}

:deep(.cap-editor-select) {
    flex: 1 1 260px;
    min-width: 0;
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

:deep(.cap-members-table .plan-tier) {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
</style>
