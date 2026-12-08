<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import ProviderLogo from './ProviderLogo.vue';
import { railCollapsed } from '../composables/useChannelRail.js';

/**
 * 渠道导航栏（左侧栏）：按渠道分组的长页面用它做目录。
 *
 * 用法：页面把「当前筛选后」的渠道清单传进来，每张渠道卡上加 data-channel-id="<渠道 id>"，
 *       点左栏条目即平滑滚到对应卡片；页面滚动时左栏自动高亮当前所在渠道。
 *
 * 三条约束：
 *  - 纯导航，不改页面筛选语义（筛选由页面自己管，左栏只跟随筛选结果）；
 *  - 跳不到的条目直接不跳（筛选后渠道可能已从页面消失，不做无效滚动）；
 *  - 折叠状态跨页共享。
 *
 * 高亮判定：取「最后一个越过阈值线（视口上方 120px）的卡片」，
 * 首屏都还没越过时高亮第一个 —— 跟人眼读长列表的习惯一致。
 */

/** 阈值线：卡片顶边越过视口上方这么多像素即算「当前」。 */
const THRESHOLD = 120;

/** 当前高亮的渠道 id。 */
const activeId = ref('');

/** 页面传进来的渠道清单：[{ id, label, count }]。 */
const props = defineProps({
    items: { type: Array, default: () => [] },
    /** 左栏顶部的段题。 */
    title: { type: String, default: '渠道' }
});

/** 滚动处理是否已排帧（rAF 节流）。 */
let pending = false;

/**
 * 找页面上对应渠道的卡片：靠 data-channel-id 定位。
 * 用属性选择器要转义 id 里的特殊字符，改成遍历比对更稳。
 */
function findCard(id) {
    const nodes = document.querySelectorAll('[data-channel-id]');
    for (const node of nodes) {
        if (node.getAttribute('data-channel-id') === id) {
            return node;
        }
    }
    return null;
}

/**
 * 算当前高亮：遍历卡片，取最后一个越过阈值线的。
 * 一张都没越过（首屏）就高亮第一张。
 */
function syncActive() {
    const list = props.items;
    if (list.length === 0) {
        activeId.value = '';
        return;
    }
    let current = list[0].id;
    for (const item of list) {
        const card = findCard(item.id);
        if (!card) {
            continue;
        }
        const top = card.getBoundingClientRect().top;
        if (top <= THRESHOLD) {
            current = item.id;
        } else {
            break;
        }
    }
    activeId.value = current;
}

/** 滚动事件入口：每帧最多算一次。 */
function onScroll() {
    if (pending) {
        return;
    }
    pending = true;
    window.requestAnimationFrame(() => {
        pending = false;
        syncActive();
    });
}

/**
 * 点条目：平滑滚到那张卡。找不到就什么都不做（渠道已被筛掉）。
 * 用 scrollIntoView 而不是改 scrollTop：卡片在页面里的位置由布局决定，
 * 自己算偏移容易在折叠/展开后错位。
 */
function jumpTo(item) {
    const card = findCard(item.id);
    if (!card) {
        return;
    }
    activeId.value = item.id;
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** 折叠 / 展开左栏。 */
function toggleCollapsed() {
    railCollapsed.value = !railCollapsed.value;
}

onMounted(() => {
    // 滚动容器不是 window：新外壳的内容区（.main-body）自己滚，body 是 overflow:hidden。
    // scroll 事件不冒泡，window 上的普通监听收不到内容区的滚动 —— 用捕获阶段监听兜住。
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    window.addEventListener('resize', onScroll, { passive: true });
    syncActive();
});

onBeforeUnmount(() => {
    window.removeEventListener('scroll', onScroll, { capture: true });
    window.removeEventListener('resize', onScroll);
});

// 渠道清单变了（筛选后增删）→ 重新算一次高亮；只看条目内容，同长度换一批也能跟着更新
watch(() => props.items.map(item => item.id).join('|'), () => {
    syncActive();
});
</script>

<template>
    <aside v-if="items.length > 0" class="chan-rail" :class="{ collapsed: railCollapsed }">
        <div class="chan-rail-head">
            <span class="chan-rail-title">{{ title }}</span>
            <button
                class="chan-rail-toggle"
                :title="railCollapsed ? '展开渠道栏' : '收起渠道栏'"
                @click="toggleCollapsed"
            >
                {{ railCollapsed ? '›' : '‹' }}
            </button>
        </div>
        <div class="chan-rail-list">
            <button
                v-for="item in items"
                :key="item.id"
                class="chan-rail-item"
                :class="{ active: item.id === activeId }"
                :title="item.label + (item.id === item.label ? '' : '（' + item.id + '）')"
                @click="jumpTo(item)"
            >
                <ProviderLogo :provider="item.id" :label="item.label" :size="16" :radius="4" />
                <span class="chan-rail-label">{{ item.label }}</span>
                <span v-if="item.count !== undefined" class="chan-rail-count">{{ item.count }}</span>
            </button>
        </div>
    </aside>
</template>
