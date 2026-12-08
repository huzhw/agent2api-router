<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import Icon from '../components/Icon.vue';
import { fetchState } from '../api.js';
import { fmtClock, fmtDateTime, fmtFullTime } from '../format.js';

/**
 * 变更记录页（只读）：后台同步事件流水——账号状态变化、模型目录同步、首次同步等。
 * 数据来自后端内存 state.recentChanges（保留最近 20 条，重启清零）；
 * 每 30 秒自动刷新；完整事件日志在 server/data/router.log。
 *
 * 版面：时间线竖列 — 左侧等宽时刻、中间节点竖线、右侧事件标签 + 正文。
 * 事件类型标签只按事件文案前缀归类（纯展示，不改数据）。
 */
const REFRESH_MS = 30000;

const changes = ref([]);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
let timer = null;
/**
 * 轮询与手动刷新可能叠起来：慢的旧响应回来得晚会把新读数盖掉。
 * 用序号只接受最新一轮的结果。
 */
let requestSeq = 0;

async function pull() {
    const seq = requestSeq + 1;
    requestSeq = seq;
    loading.value = true;
    error.value = '';
    try {
        const state = await fetchState();
        if (seq !== requestSeq) {
            return;
        }
        changes.value = Array.isArray(state.recentChanges) ? state.recentChanges : [];
        updatedAt.value = Date.now();
    } catch (e) {
        if (seq !== requestSeq) {
            return;
        }
        error.value = e.message || String(e);
    } finally {
        if (seq === requestSeq) {
            loading.value = false;
        }
    }
}

/**
 * 事件类型：取文案里「：」前的短前缀（如「模型目录同步」），没有前缀按关键词归类。
 * 返回 { label, tone }，tone 决定标签配色（ok / warn / info / muted）。
 */
function kindOf(text) {
    const raw = String(text ?? '');
    const index = raw.indexOf('：');
    if (index > 0 && index <= 10) {
        const label = raw.slice(0, index);
        return { label, tone: toneOf(label) };
    }
    if (raw.startsWith('首次同步')) {
        return { label: '首次同步', tone: 'info' };
    }
    if (raw.includes('新增')) {
        return { label: '账号新增', tone: 'ok' };
    }
    if (raw.includes('移除')) {
        return { label: '账号移除', tone: 'warn' };
    }
    if (raw.includes('账号')) {
        return { label: '账号状态', tone: 'info' };
    }
    return { label: '同步', tone: 'muted' };
}

/** 标签配色：加类动作用绿、清理/移除类用琥珀，其余中性蓝。 */
function toneOf(label) {
    if (label.includes('新增') || label.includes('补挂') || label.includes('自动加')) {
        return 'ok';
    }
    if (label.includes('移除') || label.includes('摘除') || label.includes('禁用') || label.includes('失效')) {
        return 'warn';
    }
    return 'info';
}

/** 每条事件预先算好展示用字段，模板里不重复跑字符串处理。 */
const rows = computed(() => changes.value.map(item => {
    const full = fmtDateTime(item.ts);
    const index = full.indexOf(' ');
    return {
        ts: item.ts,
        text: item.text,
        kind: kindOf(item.text),
        date: index < 0 ? '' : full.slice(0, index),
        clock: index < 0 ? full : full.slice(index + 1)
    };
}));

onMounted(() => {
    pull();
    timer = setInterval(pull, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});
</script>

<template>
    <div class="account-page fit-page chg-page">
        <section class="acct-panel">
            <div class="acct-toolbar chg-toolbar">
                <span class="chg-toolbar-note">
                    后台同步事件流水：账号状态变化、模型目录同步、首次同步等 · 内存保留最近 20 条（重启清零）
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="chg-error">{{ error }}</div>

            <section class="chg-section">
                <div class="chg-head">
                    <div class="chg-head-left">
                        <span class="chg-title">最近变化</span>
                        <span class="chg-sub">新的在前 · 完整事件日志在 server/data/router.log</span>
                    </div>
                    <span class="chg-count">{{ changes.length }} 条</span>
                </div>

                <!-- 首轮加载：骨架行 -->
                <div v-if="!updatedAt && loading" class="chg-skeleton" aria-hidden="true">
                    <div v-for="row in 6" :key="row" class="chg-skeleton-row">
                        <span class="sk sk-time"></span>
                        <span class="sk sk-text"></span>
                        <span class="sk sk-tag"></span>
                    </div>
                </div>

                <!-- 首次就读不到：说明是没读到，不把「读失败」画成「没有变化」 -->
                <div v-else-if="!updatedAt && error" class="chg-empty">
                    <span class="chg-empty-icon"><Icon name="swap" /></span>
                    <p>变化记录这次没读到</p>
                    <span>看上方错误提示，点「刷新」重试。</span>
                </div>

                <!-- 空态：图标 + 说明 -->
                <div v-else-if="changes.length === 0" class="chg-empty">
                    <span class="chg-empty-icon"><Icon name="swap" /></span>
                    <p>还没有变化记录</p>
                    <span>等同步跑起来，账号与模型目录的变化会按时间记在这里。</span>
                </div>

                <!-- 时间线：左侧时刻，中间节点竖线，右侧标签 + 正文 -->
                <div v-else class="chg-timeline fit-scroll">
                    <div v-for="(item, index) in rows" :key="index" class="chg-item">
                        <div class="chg-time" :title="fmtFullTime(item.ts)">
                            <span class="chg-time-date">{{ item.date }}</span>
                            <span class="chg-time-clock">{{ item.clock }}</span>
                        </div>
                        <div class="chg-rail">
                            <span class="chg-dot" :class="item.kind.tone"></span>
                        </div>
                        <div class="chg-body">
                            <span class="chg-tag" :class="item.kind.tone">{{ item.kind.label }}</span>
                            <span class="chg-text" :title="item.text">{{ item.text }}</span>
                        </div>
                    </div>
                </div>
            </section>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 30 秒自动刷新</span>
                <span class="footer-note">完整事件日志：server/data/router.log</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 顶部工具条 ──────────────────────────────────────── */

/* 页面根：作为本页样式的作用域钩子，同时兜住窄屏收缩 */
.chg-page {
    min-width: 0;
}

.chg-toolbar {
    padding: 8px 14px;
    background: var(--panel);
}

.chg-toolbar-note {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

/* 页脚说明：单行省略，长文案不把卡片撑出横向滚动 */
.footer-note {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 错误只给红字 + 左侧细条，不铺整行红底 */
.chg-error {
    flex: none;
    margin: 8px 14px 0;
    padding: 2px 0 2px 10px;
    border-left: 2px solid var(--danger);
    color: var(--danger);
    font-size: 12px;
}

/* ── 卡片主体 ────────────────────────────────────────── */
/* 页面已经是白卡片，这里只做分区，不再套第二层边框 */
.chg-section {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    margin: 0;
    background: transparent;
    border: 0;
    border-radius: 0;
    overflow: hidden;
}

.chg-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex: none;
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
}

.chg-head-left {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
}

.chg-title {
    flex: none;
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.chg-sub {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    color: var(--muted);
}

.chg-count {
    flex: none;
    padding: 1px 8px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--text-soft);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
}

/* ── 时间线 ──────────────────────────────────────────── */
.chg-timeline {
    flex: 1;
    min-height: 0;
    padding: 4px 0;
}

.chg-item {
    display: flex;
    align-items: stretch;
    min-height: 36px;
    padding: 0 14px 0 10px;
}

.chg-item:hover {
    background: #FAFBFC;
}

.chg-time {
    flex: 0 0 76px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 1px;
    padding: 6px 0;
    font-variant-numeric: tabular-nums;
}

.chg-time-date {
    font-size: 10px;
    color: var(--faint);
    line-height: 1.2;
}

.chg-time-clock {
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--muted);
    line-height: 1.2;
}

/* 节点列：竖线贯穿整条，圆点按事件类型着色 */
.chg-rail {
    position: relative;
    flex: 0 0 20px;
    display: flex;
    justify-content: center;
}

.chg-rail::before {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    left: 50%;
    width: 1px;
    background: var(--line);
    transform: translateX(-50%);
}

.chg-item:first-child .chg-rail::before {
    top: 50%;
}

.chg-item:last-child .chg-rail::before {
    bottom: 50%;
}

.chg-dot {
    position: relative;
    z-index: 1;
    align-self: center;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--faint);
    box-shadow: 0 0 0 3px var(--panel);
}

.chg-dot.ok {
    background: var(--ok);
}

.chg-dot.warn {
    background: var(--warn);
}

.chg-dot.info {
    background: var(--info);
}

.chg-body {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1;
    padding: 6px 0;
    border-bottom: 1px solid var(--line);
}

.chg-item:last-child .chg-body {
    border-bottom: 0;
}

/* 事件类型：细胶囊小标签 */
.chg-tag {
    flex: none;
    padding: 0 7px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--muted);
    font-size: 10.5px;
    line-height: 18px;
    white-space: nowrap;
}

.chg-tag.ok {
    border-color: #bbf7d0;
    background: var(--ok-soft);
    color: var(--ok);
}

.chg-tag.warn {
    border-color: #fde68a;
    background: var(--warn-soft);
    color: var(--warn);
}

.chg-tag.info {
    border-color: #bae6fd;
    background: var(--info-soft);
    color: var(--info);
}

.chg-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12.5px;
    color: var(--text-soft);
}

/* ── 空态 / 骨架 ─────────────────────────────────────── */
.chg-empty {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 24px;
    text-align: center;
    color: var(--muted);
}

.chg-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 40px;
    height: 40px;
    border: 1px solid var(--line);
    border-radius: 50%;
    background: var(--surface-2);
    color: var(--faint);
}

.chg-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.chg-empty p {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-soft);
}

.chg-empty span {
    font-size: 12px;
    color: var(--muted);
}

.chg-skeleton {
    flex: 1;
    min-height: 0;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.chg-skeleton-row {
    display: flex;
    align-items: center;
    gap: 12px;
    height: 36px;
    padding: 0 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
}

.sk {
    display: block;
    height: 10px;
    border-radius: 999px;
    background: #eef1f5;
    animation: chg-sk-pulse 1.4s ease-in-out infinite;
}

.sk-time {
    width: 64px;
}

.sk-text {
    width: 320px;
    max-width: 60%;
}

.sk-tag {
    width: 56px;
    margin-left: auto;
}

@keyframes chg-sk-pulse {
    0%,
    100% {
        opacity: 1;
    }

    50% {
        opacity: 0.45;
    }
}
</style>
