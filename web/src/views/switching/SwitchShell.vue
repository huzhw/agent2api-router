<script setup>
import { computed } from 'vue';
import { fmtClock } from '../../format.js';

/**
 * 换号规则与失败页共用外壳：刷新条 + 五环导航 + 上一环 / 下一环 + 页脚。
 * 五个阶段页只负责各自的规则卡片，壳子在这里统一，避免五份复制。
 * 跳环直接改地址栏 hash，由 App.vue 的 hashchange 切页，不引入路由库。
 */
const props = defineProps({
    stage: { type: Number, default: 0 },
    lead: {
        type: String,
        default: '一次请求五环，从上往下走：定需求 → 渠道候选 → 挑模型排序 → 定号换号 → 失败重试'
    },
    updatedAt: { type: Number, default: 0 },
    loading: { type: Boolean, default: false },
    flow: { type: Boolean, default: true }
});
const emit = defineEmits(['refresh']);

/** 五环顺序：与菜单 id 一一对应；阶段页靠它算上一环 / 下一环。 */
const STAGES = [
    { id: 'sw-demand', label: '定需求' },
    { id: 'sw-channel', label: '渠道候选' },
    { id: 'sw-sort', label: '挑模型排序' },
    { id: 'sw-account', label: '定号换号' },
    { id: 'sw-fail', label: '失败重试' }
];

const prevStage = computed(() => (props.stage > 1 ? STAGES[props.stage - 2] : null));
const nextStage = computed(() => (props.stage > 0 && props.stage < STAGES.length ? STAGES[props.stage] : null));

/** 跳环：改地址栏 hash，App.vue 的 hashchange 负责切页。 */
function go(id) {
    window.location.hash = `#${id}`;
}
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">{{ lead }}</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读当前路由配置" @click="emit('refresh')">刷新</button>
                </div>
            </div>

            <nav v-if="stage > 0" class="plan-sw-nav" aria-label="五环导航">
                <button
                    v-for="(item, idx) in STAGES"
                    :key="item.id"
                    type="button"
                    class="plan-sw-nav-item"
                    :class="{ active: idx + 1 === stage }"
                    @click="go(item.id)"
                >
                    <span class="plan-sw-nav-no">{{ idx + 1 }}</span>
                    {{ item.label }}
                </button>
            </nav>

            <slot />

            <div v-if="stage > 0" class="plan-sw-nav plan-sw-nav-bottom">
                <button v-if="prevStage" type="button" class="plan-sw-nav-item" @click="go(prevStage.id)">
                    ← 上一环：{{ prevStage.label }}
                </button>
                <button v-if="nextStage" type="button" class="plan-sw-nav-item" @click="go(nextStage.id)">
                    下一环：{{ nextStage.label }} →
                </button>
            </div>

            <div class="acct-footer">
                <span v-if="flow" class="footer-note">完整顺序：定需求 → 渠道候选 11 关 → 挑模型 → 跨渠道排序 → 定号（渠道内直连 → 激活 → 换号）→ 失败分级重试</span>
                <span class="footer-note">只读说明页 · 数字去「运行参数」页改，改完点刷新即见</span>
            </div>
        </section>
    </div>
</template>
