<script setup>
import { computed } from 'vue';

/**
 * 内联 SVG 图标集：统一 24 视口、currentColor 描边。
 * 只放静态标记（无外部输入），v-html 仅用于渲染内置图标。
 */
const props = defineProps({
    name: { type: String, required: true }
});

const ICONS = {
    overview: [
        '<rect x="3" y="3" width="7.6" height="7.6" rx="1.8"/>',
        '<rect x="13.4" y="3" width="7.6" height="7.6" rx="1.8"/>',
        '<rect x="3" y="13.4" width="7.6" height="7.6" rx="1.8"/>',
        '<rect x="13.4" y="13.4" width="7.6" height="7.6" rx="1.8"/>'
    ],
    channels: [
        '<rect x="3.4" y="4" width="17.2" height="6.2" rx="2"/>',
        '<rect x="3.4" y="13.8" width="17.2" height="6.2" rx="2"/>',
        '<circle cx="7.2" cy="7.1" r="0.9" fill="currentColor" stroke="none"/>',
        '<circle cx="7.2" cy="16.9" r="0.9" fill="currentColor" stroke="none"/>'
    ],
    policy: [
        '<line x1="4" y1="7.5" x2="20" y2="7.5"/>',
        '<circle cx="9.2" cy="7.5" r="2.1"/>',
        '<line x1="4" y1="16.5" x2="20" y2="16.5"/>',
        '<circle cx="14.8" cy="16.5" r="2.1"/>'
    ],
    flow: [
        '<line x1="8.6" y1="6.4" x2="20" y2="6.4"/>',
        '<line x1="8.6" y1="12" x2="20" y2="12"/>',
        '<line x1="8.6" y1="17.6" x2="20" y2="17.6"/>',
        '<circle cx="4.8" cy="6.4" r="1.1" fill="currentColor" stroke="none"/>',
        '<circle cx="4.8" cy="12" r="1.1" fill="currentColor" stroke="none"/>',
        '<circle cx="4.8" cy="17.6" r="1.1" fill="currentColor" stroke="none"/>'
    ],
    settings: [
        '<circle cx="12" cy="12" r="3.1"/>',
        '<path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.2 5.2l2.1 2.1M16.7 16.7l2.1 2.1M18.8 5.2l-2.1 2.1M7.3 16.7l-2.1 2.1"/>'
    ],
    models: [
        '<path d="M12 3.2l8.6 4.6L12 12.4 3.4 7.8 12 3.2z"/>',
        '<path d="M3.4 12.2l8.6 4.6 8.6-4.6"/>',
        '<path d="M3.4 16.6l8.6 4.6 8.6-4.6"/>'
    ],
    groups: [
        '<rect x="3.4" y="4.2" width="17.2" height="6" rx="2"/>',
        '<rect x="3.4" y="13.8" width="17.2" height="6" rx="2"/>',
        '<path d="M7.2 7.2h4.2M7.2 16.8h4.2"/>',
        '<circle cx="16.1" cy="7.2" r="0.9" fill="currentColor" stroke="none"/>',
        '<circle cx="16.1" cy="16.8" r="0.9" fill="currentColor" stroke="none"/>'
    ],
    pulse: [
        '<polyline points="3 12.4 7.4 12.4 9.6 6.8 13.2 17.4 15.4 12.4 21 12.4"/>'
    ],
    list: [
        '<line x1="9.4" y1="6.4" x2="20.4" y2="6.4"/>',
        '<line x1="9.4" y1="12" x2="20.4" y2="12"/>',
        '<line x1="9.4" y1="17.6" x2="20.4" y2="17.6"/>',
        '<circle cx="5" cy="6.4" r="0.9" fill="currentColor" stroke="none"/>',
        '<circle cx="5" cy="12" r="0.9" fill="currentColor" stroke="none"/>',
        '<circle cx="5" cy="17.6" r="0.9" fill="currentColor" stroke="none"/>'
    ],
    stack: [
        '<rect x="4" y="3.6" width="16" height="5.2" rx="1.6"/>',
        '<rect x="4" y="10.4" width="16" height="5.2" rx="1.6"/>',
        '<rect x="4" y="17.2" width="16" height="3.2" rx="1.6"/>'
    ],
    server: [
        '<rect x="3.4" y="4.2" width="17.2" height="6" rx="2"/>',
        '<rect x="3.4" y="13.8" width="17.2" height="6" rx="2"/>',
        '<path d="M7.2 7.2h2.4M7.2 16.8h2.4"/>',
        '<circle cx="16.6" cy="7.2" r="0.9" fill="currentColor" stroke="none"/>',
        '<circle cx="16.6" cy="16.8" r="0.9" fill="currentColor" stroke="none"/>'
    ],
    sliders: [
        '<line x1="4" y1="6.4" x2="20" y2="6.4"/>',
        '<line x1="4" y1="12" x2="20" y2="12"/>',
        '<line x1="4" y1="17.6" x2="20" y2="17.6"/>',
        '<circle cx="9" cy="6.4" r="2"/>',
        '<circle cx="15.6" cy="12" r="2"/>',
        '<circle cx="7.6" cy="17.6" r="2"/>'
    ],
    clock: [
        '<circle cx="12" cy="12" r="8.6"/>',
        '<polyline points="12 7.2 12 12 15.2 14.1"/>'
    ],
    swap: [
        '<path d="M4.2 8.2h13.2"/>',
        '<polyline points="14.4 5.2 17.6 8.2 14.4 11.2"/>',
        '<path d="M19.8 15.8H6.6"/>',
        '<polyline points="9.6 12.8 6.4 15.8 9.6 18.8"/>'
    ],
    calendar: [
        '<rect x="3.4" y="5" width="17.2" height="15.6" rx="2.2"/>',
        '<line x1="3.4" y1="9.6" x2="20.6" y2="9.6"/>',
        '<line x1="8" y1="3.2" x2="8" y2="6.6"/>',
        '<line x1="16" y1="3.2" x2="16" y2="6.6"/>',
        '<rect x="7" y="12.4" width="3" height="3" rx="0.8" fill="currentColor" stroke="none"/>'
    ],
    eye: [
        '<path d="M2.4 12s3.4-6.4 9.6-6.4S21.6 12 21.6 12s-3.4 6.4-9.6 6.4S2.4 12 2.4 12z"/>',
        '<circle cx="12" cy="12" r="2.6"/>'
    ],
    'eye-off': [
        '<path d="M4.2 4.6l15.6 14.8"/>',
        '<path d="M9.6 6.1A10.9 10.9 0 0 1 12 5.6c6.2 0 9.6 6.4 9.6 6.4a17.6 17.6 0 0 1-3.1 3.8"/>',
        '<path d="M6.3 7.7A17.4 17.4 0 0 0 2.4 12s3.4 6.4 9.6 6.4a10.6 10.6 0 0 0 4.4-.9"/>',
        '<path d="M10.2 10.4a2.6 2.6 0 0 0 3.5 3.6"/>'
    ],
    /* 二次确认弹窗的语义图标：alert = 删除/覆盖类（警示三角），check = 执行类（对勾圆） */
    alert: [
        '<path d="M12 3.4 21.6 20.2H2.4z"/>',
        '<line x1="12" y1="9.6" x2="12" y2="14.2"/>',
        '<line x1="12" y1="17.2" x2="12" y2="17.3"/>'
    ],
    check: [
        '<circle cx="12" cy="12" r="9"/>',
        '<polyline points="7.8 12.2 10.8 15.2 16.2 9.4"/>'
    ]
};

const markup = computed(() => (ICONS[props.name] ?? ICONS.overview).join(''));
</script>

<template>
    <svg
        class="nav-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.7"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
    >
        <g v-html="markup"></g>
    </svg>
</template>