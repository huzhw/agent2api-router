<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { logoSource, presetMap, ensureIconsAuto } from '../icons.js';
import { providerHue } from '../providerTint.js';

/**
 * 提供商 logo：三档来源。
 * 1. 网关图标（data URL 或已补绝对路径的网关静态图）；
 * 2. 自定义渠道：按 presetKey 映射到本地 /provider-icons/<键>.png，缺 png 再试 .svg（如 sensenova）；
 * 3. 都没有（或加载失败）：首字母色块，同一家永远同色。
 *
 * 尺寸由调用方通过 `size` 与 `radius` 控制，字号随尺寸等比缩放。
 */
const props = defineProps({
    provider: { type: String, required: true },
    label: { type: String, default: '' },
    size: { type: Number, default: 20 },
    radius: { type: Number, default: 5 }
});

const presets = presetMap();

onMounted(() => {
    // 图标自举：挂载时确保共享图标表已加载（内置单例 Promise 与失败冷却，同页多实例并发只发一次请求）
    ensureIconsAuto().catch(() => {
        // 图标拉取失败只落首字母占位，不影响页面主数据
    });
});

/** 预置图标两轮尝试：先 png，缺图再试 svg；都失败才落首字母块 */
const presetExt = ref('png');
const failed = ref(false);

/** 多接入后 provider 可能是 `接入id::渠道id`：图标与配色仍按接入内的渠道 id 查 */
const baseProvider = computed(() => {
    const text = String(props.provider ?? '');
    const index = text.indexOf('::');
    if (index <= 0) {
        return text;
    }
    return text.slice(index + 2);
});

const presetKey = computed(() => String(presets.value[baseProvider.value] ?? ''));

const source = computed(() => {
    if (failed.value) {
        return '';
    }
    return logoSource(baseProvider.value, presetKey.value, presetExt.value);
});

/** 图加载失败：预置图标还有 svg 版本就再试一次，否则落首字母块 */
function onImageError() {
    if (presetKey.value && presetExt.value === 'png') {
        presetExt.value = 'svg';
        return;
    }
    failed.value = true;
}

// 组件可能被复用（列表翻页 / 换渠道）：provider 变了要重置失败状态，否则一直显示首字母
watch(() => props.provider, () => {
    presetExt.value = 'png';
    failed.value = false;
});

const initial = computed(() => (
    String(props.label || props.provider || '?').trim().slice(0, 1).toUpperCase()
));

/**
 * 首字母色块：复用渠道配色的色相，和同渠道卡片底色保持一致，同一家永远同色。
 *
 * 亮度与饱和度走 CSS 变量（带默认值），深色页可以在自己的根类上覆盖
 * `--logo-l` / `--logo-t` 把色块翻成暗底亮字；没覆盖的页面取值与改造前完全一致。
 */
const letterStyle = computed(() => {
    const hue = providerHue(baseProvider.value);
    return {
        background: `hsl(${hue}, 62%, var(--logo-l, 92%))`,
        color: `hsl(${hue}, 48%, var(--logo-t, 34%))`
    };
});

const boxStyle = computed(() => ({
    width: `${props.size}px`,
    height: `${props.size}px`,
    borderRadius: `${props.radius}px`
}));

const letterFontSize = computed(() => `${Math.max(9, Math.round(props.size * 0.52))}px`);
</script>

<template>
    <span class="provider-logo" :style="boxStyle">
        <img v-if="source" :src="source" alt="" loading="lazy" @error="onImageError" />
        <span v-else class="provider-logo-txt" :style="{ ...letterStyle, fontSize: letterFontSize }">{{ initial }}</span>
    </span>
</template>

<style scoped>
.provider-logo {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    flex: 0 0 auto;
    background: #eef1f7;
}

.provider-logo img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: block;
}

.provider-logo-txt {
    width: 100%;
    height: 100%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-weight: 600;
    line-height: 1;
}
</style>