<script setup>
import { computed } from 'vue';
import { accessIndexOf, accessLabelOf } from '../composables/useChannelMeta.js';

/**
 * 接入徽标：这一行是哪个反代网关出来的。
 *
 * 显示名来自 GET /api/router/access 下发的接入表（useChannelMeta 的 accessLabelOf）：
 * 接口没返回时回落内置两家（Agent2API / zcode2api），再没有就显示接入 id 本身 ——
 * 以后加一家接入不用改这个组件。
 *
 * 配色：Agent2API 保持中性灰（它是默认那家）；其它接入按它在接入表里的位次取色
 * （蓝 / 绿 / 紫 / 橙 / 红 / 灰，与 App.vue 的 GROUP_DOT_COLORS 同一套色板），
 * 同一位永远同色，换页面不会变色。
 *
 * props：
 * - accessId：接入 id，默认 agent2api；
 * - label：可选覆盖显示名（页面已经算好文案时传进来，避免与接口名不一致）。
 */
const props = defineProps({
    accessId: { type: String, default: 'agent2api' },
    label: { type: String, default: '' }
});

/** 显示名：调用方给了就用它，否则按接入表查 */
const text = computed(() => {
    const override = String(props.label ?? '').trim();
    if (override) {
        return override;
    }
    return accessLabelOf(props.accessId);
});

/**
 * 配色档：Agent2API 走内置的 muted（中性灰，它是默认那家，不参与轮换）；
 * 其它接入按它在接入表里的位次取 ax-tone-<位次 % 6>（蓝 / 绿 / 紫 / 橙 / 红 / 灰）——
 * 同一位永远同色，换页面、换批次都不会变色。位次查不到（旧后端 / 未登记）回落中性色，不硬编颜色。
 */
const tone = computed(() => {
    if (props.accessId === 'agent2api') {
        return 'muted';
    }
    const index = accessIndexOf(props.accessId);
    if (index < 0) {
        return 'muted';
    }
    return `ax-tone-${index % 6}`;
});
</script>

<template>
    <span class="chip access-chip" :class="tone" :title="`接入：${text}`">{{ text }}</span>
</template>
