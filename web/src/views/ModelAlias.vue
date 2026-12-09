<script setup>
/**
 * 「归类」页：渠道 × 模型的归属关系维护（ModelCapability 的归类模式）。
 * 页面本体（加载 / 草稿 / 保存）与「排行榜补录」页共用，这里只负责选定模式。
 */
import ModelCapability from './ModelCapability.vue';
</script>

<template>
    <ModelCapability mode="alias" />
</template>

<style scoped>
/* 页面本体在共用组件 ModelCapability.vue：
   这里只用页面作用域的 :deep 细化视觉 —— 白卡 / 紧凑表 / 细胶囊，不改它的结构与数据。 */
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

:deep(.cap-members) {
    margin: 0 14px 12px;
    border: 1px solid #e4e9f3;
    border-radius: 8px;
    background: #ffffff;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

/* 成员表：表头 11.5/600、正文 12.5、行高 39、悬停淡蓝 */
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
    background: linear-gradient(180deg, #ffffff 0%, #eef2ff 100%);
    color: var(--brand);
}

:deep(.cap-badge-wild) {
    border-color: #bae6fd;
    background: linear-gradient(180deg, #f7fcff 0%, #eaf6ff 100%);
    color: var(--info);
}

:deep(.cap-badge-builtin) {
    border-color: #e2e7f1;
    background: linear-gradient(180deg, #f8fafd 0%, #eef1f8 100%);
    color: var(--muted);
}

/* 就地编辑条：浅底细框，输入同一行对齐 */
:deep(.cap-member-editor) {
    margin: 8px 14px 0;
    padding: 8px 10px;
    border: 1px solid #dbe4f5;
    border-radius: 8px;
    background: linear-gradient(180deg, #f8faff 0%, #f2f6ff 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

:deep(.cap-editor-select) {
    flex: 1 1 260px;
    min-width: 0;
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

/* 归属行胶囊：软底细边，长键省略 */
:deep(.plan-tier) {
    border: 1px solid #dbe2f0;
    background: linear-gradient(180deg, #ffffff 0%, #f3f6fd 100%);
    color: #4338ca;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}
</style>
