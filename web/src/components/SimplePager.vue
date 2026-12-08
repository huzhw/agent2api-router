<script setup>
import { computed } from 'vue';
import { fmtInt } from '../format.js';

/**
 * 通用分页条：上一页 / 下一页 + 总数与页码。
 * 页码由父组件持有（v-model:page）；数据刷新后父组件自己把页码夹回有效范围。
 * 总数走 format.fmtInt（千分位），与全站数字口径一致。
 */
const props = defineProps({
    page: { type: Number, default: 1 },
    pageSize: { type: Number, default: 20 },
    total: { type: Number, default: 0 },
    unit: { type: String, default: '条' }
});

const emit = defineEmits(['update:page']);

/** 总页数：至少 1 页，空数据也显示第 1 / 1 页。 */
const pages = computed(() => Math.max(1, Math.ceil(props.total / Math.max(1, props.pageSize))));
</script>

<template>
    <div class="simple-pager">
        <span class="simple-pager-info">共 {{ fmtInt(total) }} {{ unit }} · 第 {{ page }} / {{ pages }} 页</span>
        <button class="btn small" :disabled="page <= 1" @click="emit('update:page', page - 1)">上一页</button>
        <button class="btn small" :disabled="page >= pages" @click="emit('update:page', page + 1)">下一页</button>
    </div>
</template>

<style scoped>
.simple-pager {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 2px 0;
}

.simple-pager-info {
    margin-right: auto;
    color: var(--muted);
    font-size: 12px;
}
</style>
