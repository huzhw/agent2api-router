<script setup>
/**
 * 占位页：后续功能的统一空状态（渐变描边 + 图形占位）。
 */
defineProps({
    title: { type: String, default: '' },
    hint: { type: String, default: '' }
});
</script>

<template>
    <div class="placeholder">
        <div class="placeholder-icon">
            <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
                <rect x="8" y="10" width="32" height="28" rx="6" stroke="currentColor" stroke-width="2" />
                <path d="M8 18h32" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
                <circle cx="14" cy="14" r="1.4" fill="currentColor" />
                <path d="M16 26h16M16 31h10" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
            </svg>
        </div>
        <h3>{{ title }}（待接入）</h3>
        <p>{{ hint }}</p>
        <div class="placeholder-tag">后续版本</div>
    </div>
</template>