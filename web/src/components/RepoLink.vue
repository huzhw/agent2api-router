<script setup>
/**
 * 仓库链接：左下角「仓库入口」与「接入登记」页共用同一份样式。
 *
 * 只做展示：label + GitHub 图标 + 新窗口打开；仓库清单仍由 accessRepos.js 维护。
 * 外层可以再挂自己的类（sidenav-foot-link / ax-repo-link），字号与颜色跟随所在容器。
 */
defineProps({
    label: { type: String, required: true },
    url: { type: String, required: true }
});
</script>

<template>
    <a
        class="repo-link"
        :href="url"
        target="_blank"
        rel="noopener noreferrer"
        :title="`${label}（${url}）`"
    >
        <svg class="repo-link-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.012 8.012 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
        </svg>
        <span class="repo-link-text">{{ label }}</span>
    </a>
</template>

<style scoped>
.repo-link {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.repo-link:hover .repo-link-text {
    text-decoration: underline;
}

.repo-link-icon {
    width: 14px;
    height: 14px;
    flex: 0 0 14px;
    fill: currentColor;
    opacity: 0.72;
}

.repo-link-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
</style>
