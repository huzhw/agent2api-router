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
