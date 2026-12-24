<script setup>
import { computed } from 'vue';
import { isBackupProvider, isCandidateProvider } from '../composables/useChannelMeta.js';

/**
 * 渠道梯队徽标：这条渠道在调度里的第几梯队。
 *
 * 三档：
 * - 正常梯队：平时就参与选路，不挂徽标；
 * - 候选（第二梯队）：正常渠道能接时它不参与，正常渠道繁忙 / 排队 / 换号锁拿不到时才上场；
 * - 备选（第三梯队）：正常与候选渠道能接时它不参与，两级都接不住时才上场。
 *
 * 判据与后端同一份（shared/channelTier.js）：名单写基名（如 zcode）也能覆盖只剩插件条目的渠道；
 * 同一渠道写进两份名单时按候选算。
 *
 * props：
 * - provider：复合键或旧裸渠道 id；
 * - title：可选覆盖悬停说明（页面要写这单的具体语境时传进来）。
 */
const props = defineProps({
    provider: { type: String, default: '' },
    title: { type: String, default: '' }
});

/** 梯队：candidate / backup / normal（normal 不挂徽标） */
const tier = computed(() => {
    if (isCandidateProvider(props.provider)) {
        return 'candidate';
    }
    if (isBackupProvider(props.provider)) {
        return 'backup';
    }
    return 'normal';
});

/** 徽标文案与配色档 */
const meta = computed(() => {
    if (tier.value === 'candidate') {
        return {
            text: '候选',
            cls: 'warn',
            hint: '候选渠道（第二梯队）：正常渠道能接时不参与，正常渠道繁忙 / 排队 / 换号锁拿不到时才上场'
        };
    }
    if (tier.value === 'backup') {
        return {
            text: '备选',
            cls: 'info',
            hint: '备选渠道（第三梯队）：正常与候选渠道能接时不参与，两级都接不住时才上场'
        };
    }
    return { text: '', cls: '', hint: '' };
});

/** 悬停说明：页面给了就用页面的，否则用默认口径 */
const hint = computed(() => {
    const override = String(props.title ?? '').trim();
    if (override) {
        return override;
    }
    return meta.value.hint;
});
</script>

<template>
    <span v-if="tier !== 'normal'" class="chip status tier-chip" :class="meta.cls" :title="hint">
        <i class="chip-dot"></i>{{ meta.text }}
    </span>
</template>
