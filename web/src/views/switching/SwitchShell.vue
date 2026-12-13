<script setup>
import { computed, inject } from 'vue';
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

/**
 * 是否由合并页（SwitchRules）统一管顶部阶段导航：
 * 合并页 provide 了这个标记，壳子就只留页底上一环 / 下一环，顶部六阶段胶囊由合并页出，避免两条导航叠一起。
 */
const mergedNav = inject('switchMergedNav', false);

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

/** 跳环：改地址栏 hash（带业务段），App.vue 的 hashchange 负责切页。 */
function go(id) {
    window.location.hash = `#route/${id}`;
}

/** 去「运行参数」页改数字：只改 hash，由 App.vue 负责切页。 */
function goParams() {
    window.location.hash = '#route/params';
}
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="switch-ro-pill" title="这一组页面只解释规则，不改配置">只读</span>
                <span class="muted-text acct-toolbar-note">{{ lead }}</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读当前路由配置" @click="emit('refresh')">刷新</button>
                </div>
            </div>

            <nav v-if="stage > 0 && !mergedNav" class="plan-sw-nav" aria-label="五环导航">
                <template v-for="(item, idx) in STAGES" :key="item.id">
                    <button
                        type="button"
                        class="plan-sw-nav-item"
                        :class="{ active: idx + 1 === stage }"
                        @click="go(item.id)"
                    >
                        <span class="plan-sw-nav-no">{{ idx + 1 }}</span>
                        {{ item.label }}
                    </button>
                    <span v-if="idx < STAGES.length - 1" class="plan-sw-nav-arrow" aria-hidden="true">→</span>
                </template>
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
                <div class="footer-notes">
                    <span v-if="flow" class="footer-note">完整顺序：定需求 → 渠道候选 11 关 → 挑模型 → 跨渠道排序 → 定号（渠道内直连 → 激活 → 换号）→ 失败分级重试</span>
                    <span class="footer-note">只读说明页 · 数字去「运行参数」页改，改完点刷新即见</span>
                </div>
                <button type="button" class="btn small" title="打开「运行参数」页改数字" @click="goParams">去运行参数页改 →</button>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 换号规则外壳：只读提示 + 五环导航（编号 / 箭头 / 当前环高亮）── */

/* 工具栏里的只读小胶囊：一眼区分「说明页」与「可配置页」 */
.switch-ro-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 20px;
    padding: 0 9px;
    border: 1px solid #c7d2fe;
    border-radius: 999px;
    background: linear-gradient(180deg, #ffffff 0%, #eef2ff 100%);
    color: #4338ca;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    box-shadow: 0 1px 2px rgba(79, 70, 229, 0.10);
}

.switch-ro-pill::before {
    content: "";
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: #4f46e5;
    box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.12);
}

/* 五环导航条：浅色渐变底 + 顶部内高光 */
.plan-sw-nav {
    border-color: #e4e9f3;
    background: linear-gradient(180deg, #fbfcff 0%, #f4f7fd 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.03);
}

.plan-sw-nav-item {
    border: 1px solid transparent;
    transition:
        background 0.15s ease,
        border-color 0.15s ease,
        color 0.15s ease,
        box-shadow 0.15s ease;
}

.plan-sw-nav-item:hover {
    background: rgba(79, 70, 229, 0.06);
    border-color: rgba(79, 70, 229, 0.10);
}

/* 当前环：白底浮起 + 靛蓝描边，与顶栏激活标签同一口径 */
.plan-sw-nav-item.active {
    border-color: #c7d2fe;
    background: linear-gradient(180deg, #ffffff 0%, #eef2ff 100%);
    color: #4338ca;
    font-weight: 600;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.95),
        0 1px 2px rgba(16, 24, 40, 0.05),
        0 8px 16px -12px rgba(30, 41, 89, 0.35);
}

/* 环序号：软底细边圆胶囊；当前环换成品牌渐变 */
.plan-sw-nav-no {
    border: 1px solid #c7d2fe;
    background: linear-gradient(180deg, #eef2ff 0%, #e3e9ff 100%);
    color: #4338ca;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.plan-sw-nav-item.active .plan-sw-nav-no {
    border-color: rgba(67, 56, 202, 0.85);
    background: linear-gradient(135deg, #5f61ea 0%, #4338ca 100%);
    color: #ffffff;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.28),
        0 2px 6px -2px rgba(79, 70, 229, 0.55);
}

/* 环与环之间的链路箭头 */
.plan-sw-nav-arrow {
    color: #b9c3d8;
    font-size: 11px;
    line-height: 1;
    padding: 0 1px;
    user-select: none;
}

/* 页底上一环 / 下一环：做成轻按钮，不再是一行裸文字 */
.plan-sw-nav-bottom {
    justify-content: space-between;
}

.plan-sw-nav-bottom .plan-sw-nav-item {
    border-color: var(--line);
    background: linear-gradient(180deg, #ffffff 0%, #fbfcff 100%);
    box-shadow: 0 1px 2px rgba(16, 24, 40, 0.04);
}

.plan-sw-nav-bottom .plan-sw-nav-item:hover {
    border-color: #c7d2fe;
    background: linear-gradient(180deg, #ffffff 0%, #f2f5ff 100%);
    color: #4338ca;
}

/* 页脚左侧两条说明：并排占满剩余宽度，长文本照全站规则省略 */
.footer-notes {
    display: flex;
    align-items: center;
    gap: 12px;
    flex: 1 1 auto;
    min-width: 0;
}

.footer-notes .footer-note {
    flex: 0 1 auto;
    min-width: 0;
}

/* 页脚右侧「去运行参数页改」按钮：不参与压缩，始终可点 */
.acct-footer .btn.small {
    flex: 0 0 auto;
}

@media (prefers-reduced-motion: reduce) {
    .plan-sw-nav-item,
    .plan-sw-nav-item:hover {
        transition: none;
    }
}
</style>
