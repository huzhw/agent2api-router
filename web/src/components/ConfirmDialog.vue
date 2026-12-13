<script setup>
import { computed, onBeforeUnmount, onMounted } from 'vue';
import Icon from './Icon.vue';
import { confirmState, acceptConfirm, cancelConfirm } from '../confirm.js';

/**
 * 全站唯一的二次确认弹窗（App.vue 挂一次；页面通过 confirm.js 的 askConfirm 调起）。
 *
 * 形态与项目里其它自绘弹层一致：遮罩 + 白底卡片 + 12px 圆角；
 * 层级压在 .sw-modal-mask（z-index 1000）之上，保证「弹窗里再确认」时不会被盖住。
 * 位置：遮罩是 flex 居中，卡片落在可视区正中。
 */
const envTitle = computed(() => confirmState.title);

/** 图标随语气：删除/覆盖用警示三角，普通执行用对勾圆 */
const iconName = computed(() => (confirmState.tone === 'danger' ? 'alert' : 'check'));

/** Esc 等价于点「取消」 */
function onKeydown(event) {
    if (!confirmState.open) {
        return;
    }
    if (event.key === 'Escape') {
        event.preventDefault();
        cancelConfirm();
    }
}

onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
    <div v-if="confirmState.open" class="cfm-mask" role="presentation" @click.self="cancelConfirm">
        <div class="cfm" role="alertdialog" aria-modal="true" :aria-label="envTitle">
            <!-- 标题行：语义图标 + 一句话标题；图标底色跟 tone 走，一眼分清「执行」还是「删除」 -->
            <div class="cfm-head">
                <span class="cfm-ico" :class="`is-${confirmState.tone}`"><Icon :name="iconName" /></span>
                <div class="cfm-title">{{ confirmState.title }}</div>
            </div>

            <!-- 正文：主文案 + 要点清单 + 灰字补充 -->
            <div class="cfm-body">
                <div v-if="confirmState.text" class="cfm-text">{{ confirmState.text }}</div>
                <ul v-if="confirmState.points.length" class="cfm-points">
                    <li v-for="(p, i) in confirmState.points" :key="i">{{ p }}</li>
                </ul>
                <div v-if="confirmState.hint" class="cfm-hint">{{ confirmState.hint }}</div>
            </div>

            <!-- 底部：右对齐两键 -->
            <div class="cfm-foot">
                <button type="button" class="btn small" @click="cancelConfirm">{{ confirmState.cancelText }}</button>
                <button
                    type="button"
                    class="btn small"
                    :class="confirmState.tone === 'danger' ? 'cfm-ok-danger' : 'primary'"
                    @click="acceptConfirm"
                >{{ confirmState.okText }}</button>
            </div>
        </div>
    </div>
</template>

<style scoped>
/* 遮罩：比 .sw-modal-mask（1000）高一档，弹窗里再弹确认也能压住 */
.cfm-mask {
    position: fixed;
    inset: 0;
    z-index: 1200;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: rgba(15, 23, 42, 0.35);
}

.cfm {
    width: min(460px, 92vw);
    max-height: 82vh;
    overflow: auto;
    border-radius: 12px;
    background: var(--panel);
    box-shadow: 0 24px 64px -24px rgba(15, 23, 42, 0.45);
    padding: 16px 18px 14px;
}

/* ── 标题行 ── */
.cfm-head {
    display: flex;
    align-items: flex-start;
    gap: 10px;
}

.cfm-ico {
    flex: none;
    width: 28px;
    height: 28px;
    margin-top: -2px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
}

.cfm-ico :deep(.nav-icon) {
    width: 15px;
    height: 15px;
}

.cfm-ico.is-primary {
    background: var(--brand-soft);
    color: var(--brand);
}

.cfm-ico.is-danger {
    background: var(--danger-soft);
    color: var(--danger);
}

.cfm-title {
    font-size: 14px;
    font-weight: 650;
    line-height: 1.5;
    color: var(--text);
    padding-top: 2px;
    word-break: break-word;
}

/* ── 正文 ── */
.cfm-body {
    padding-top: 10px;
}

.cfm-text {
    font-size: 12.5px;
    line-height: 1.75;
    color: var(--text-soft);
    word-break: break-word;
}

.cfm-points {
    margin: 8px 0 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.cfm-points li {
    position: relative;
    padding-left: 13px;
    font-size: 12px;
    line-height: 1.7;
    color: var(--text-soft);
    word-break: break-word;
}

.cfm-points li::before {
    content: '';
    position: absolute;
    left: 3px;
    top: 8px;
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: var(--faint);
}

.cfm-hint {
    margin-top: 9px;
    font-size: 11px;
    line-height: 1.7;
    color: var(--muted);
    word-break: break-word;
}

/* ── 底部按钮条 ── */
.cfm-foot {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 14px;
    padding-top: 12px;
    border-top: 1px solid var(--line);
}

/* 危险确认键：红实底白字（项目没有暗色模式，不必分档） */
.btn.cfm-ok-danger {
    background: var(--danger);
    border-color: var(--danger);
    color: #fff;
}

.btn.cfm-ok-danger:hover:not(:disabled) {
    background: #b91c1c;
    border-color: #b91c1c;
}
</style>
