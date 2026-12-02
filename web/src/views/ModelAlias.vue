<script setup>
/**
 * 「归类」页：渠道 × 模型的归属关系维护（ModelCapability 的归类模式）。
 * 页面本体（加载 / 草稿 / 保存）与「权威参考分」页共用，这里只负责选定模式。
 */
import ModelCapability from './ModelCapability.vue';
</script>

<template>
    <ModelCapability mode="alias" />
</template>
