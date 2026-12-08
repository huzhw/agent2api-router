<script setup>
import { computed } from 'vue';
import { resolveModelGroup } from '../../../shared/modelMeta.js';

/**
 * 模型名两行显示（全站统一）：第一行大名，第二行小字原始 id。
 * 大名优先级：传入的 label（网关目录上报的显示名）> 知识库版本名 > 原 id。
 */
const props = defineProps({
    // 渠道 id：知识库按「渠道 × 模型」识别版本
    provider: { type: String, default: '' },
    // 模型原始 id：小字那行，认不出大名时也回退成它
    model: { type: String, default: '' },
    // 可选显示名（网关目录的 name / displayName），有就优先用
    label: { type: String, default: '' }
});

/** 大名：label > 知识库版本名 > 原 id。 */
/** 多接入后 provider 可能是 `接入id::渠道id`：知识库仍按接入内的渠道 id 查 */
const baseProvider = computed(() => {
    const text = String(props.provider ?? '');
    const index = text.indexOf('::');
    if (index <= 0) {
        return text;
    }
    return text.slice(index + 2);
});

const title = computed(() => {
    if (props.label) {
        return props.label;
    }
    const resolved = resolveModelGroup(baseProvider.value, props.model);
    if (resolved?.meta?.version) {
        return resolved.meta.version;
    }
    return props.model;
});
</script>

<template>
    <div class="model-name-cell">
        <span class="account-name" :title="title">{{ title }}</span>
        <span class="account-sub" :title="model">{{ model }}</span>
    </div>
</template>
