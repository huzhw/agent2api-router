<script setup>
import { computed, provide } from 'vue';
import SwitchOverview from './SwitchOverview.vue';
import SwitchDemand from './SwitchDemand.vue';
import SwitchChannel from './SwitchChannel.vue';
import SwitchSort from './SwitchSort.vue';
import SwitchAccount from './SwitchAccount.vue';
import SwitchFail from './SwitchFail.vue';

/**
 * 换号规则合并页：六个说明阶段（总览 / 定需求 / 渠道候选 / 挑模型排序 / 定号换号 / 失败重试）收进一页。
 * 阶段切换沿用地址栏 hash（#route/sw-demand 等），由 App.vue 的 hashchange 切 activeView，
 * 老深链因此能直接落到对应阶段；六个阶段组件原样复用，内部取数与排版都不在这里重写。
 */
const props = defineProps({
    stage: { type: String, default: 'switching' }
});

/**
 * 告诉阶段组件的 SwitchShell：顶部阶段导航由本页统一出，
 * 壳子只留页底上一环 / 下一环，避免同屏出现两条导航。
 */
provide('switchMergedNav', true);

/** 六个阶段：id 与 App.vue 的 VIEWS / 设置族保持一致，点哪个就把 hash 改成哪个。 */
const STAGES = [
    { id: 'switching', label: '总览', no: 0 },
    { id: 'sw-demand', label: '定需求', no: 1 },
    { id: 'sw-channel', label: '渠道候选', no: 2 },
    { id: 'sw-sort', label: '挑模型排序', no: 3 },
    { id: 'sw-account', label: '定号换号', no: 4 },
    { id: 'sw-fail', label: '失败重试', no: 5 }
];

/** 阶段 id → 组件：六个组件原样挂载，不复制任何内部逻辑。 */
const STAGE_COMPONENTS = {
    switching: SwitchOverview,
    'sw-demand': SwitchDemand,
    'sw-channel': SwitchChannel,
    'sw-sort': SwitchSort,
    'sw-account': SwitchAccount,
    'sw-fail': SwitchFail
};

/** 当前阶段：props.stage 不在六个 id 里时回落到总览，深链写错也不白屏。 */
const activeStage = computed(() => {
    if (Object.prototype.hasOwnProperty.call(STAGE_COMPONENTS, props.stage)) {
        return props.stage;
    }
    return 'switching';
});

const activeComponent = computed(() => STAGE_COMPONENTS[activeStage.value]);

/** 切阶段：改地址栏 hash，App.vue 收到 hashchange 后切 activeView（与老深链同一套机制）。 */
function goStage(id) {
    if (id === activeStage.value) {
        return;
    }
    window.location.hash = `#route/${id}`;
}

/** 去「运行参数」页改数字：只改 hash，由 App.vue 负责切页。 */
function goParams() {
    window.location.hash = '#route/params';
}
</script>

<template>
    <div class="account-page sw-rules-page">
        <section class="acct-panel sw-rules-bar">
            <div class="sw-rules-intro">
                <span class="sw-rules-lead">这一页讲的是换号怎么选；要改参数去「运行参数」页</span>
                <button type="button" class="sw-rules-jump" title="打开「运行参数」页改数字" @click="goParams">去运行参数页改 →</button>
            </div>
            <nav class="plan-sw-nav sw-rules-nav" aria-label="换号规则阶段">
                <button
                    v-for="item in STAGES"
                    :key="item.id"
                    type="button"
                    class="plan-sw-nav-item"
                    :class="{ active: item.id === activeStage }"
                    @click="goStage(item.id)"
                >
                    <span class="plan-sw-nav-no">{{ item.no }}</span>
                    {{ item.label }}
                </button>
            </nav>
        </section>

        <!-- 六个阶段组件原样复用：各自带 SwitchShell 外壳、取数与说明内容 -->
        <component :is="activeComponent" />
    </div>
</template>

<style scoped>
/* ── 合并页顶部条：一句导航说明 + 六阶段胶囊导航（白卡细边，与页面其它卡片同口径） ── */

.sw-rules-bar {
    margin-bottom: 10px;
    overflow: hidden;
}

.sw-rules-intro {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    padding: 8px 12px;
    border-bottom: 1px solid var(--line);
    background: #fbfcff;
}

.sw-rules-lead {
    min-width: 0;
    flex: 1;
    color: var(--text-soft);
    font-size: 12px;
    line-height: 1.6;
}

/* 阶段导航：沿用全站 plan-sw-nav 胶囊样式，只调外边距 */
.sw-rules-nav {
    margin: 8px 12px;
}

/* 页头的跳转入口：文字链样式，与页脚那颗主按钮区分开，避免同屏两个同款按钮 */
.sw-rules-jump {
    flex: 0 0 auto;
    padding: 2px 4px;
    border: none;
    background: none;
    color: var(--brand);
    font-family: inherit;
    font-size: 12px;
    font-weight: 600;
    line-height: 1.6;
    cursor: pointer;
}

.sw-rules-jump:hover {
    color: #4338ca;
    text-decoration: underline;
}
</style>
