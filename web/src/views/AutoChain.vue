<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAutoChainRules } from '../api.js';
import { fmtClock } from '../format.js';
import Icon from '../components/Icon.vue';

/**
 * 自动链路页（只读）：Router 会自动写 Agent2API 网关的几个后台任务。
 *
 * 每张卡 = 一个任务：触发时机 / 判定规则 / 处置动作 / 写的网关接口 / 当前生效参数 / 最近一次运行。
 * 数据来自 GET /api/router/auto-rules：规则文案在 shared/autoChainRules.js（前后端同一份），
 * 后端补当前配置值与任务台账（与「定时任务」页同源），本页只渲染、不发任何写请求。
 *
 * 传了 accessId（如 magpie）= 看这家接入的自动链路，版式与 Agent2API 完全一致。
 */
const props = defineProps({
    accessId: { type: String, default: '' }
});
const isAccess = computed(() => Boolean(props.accessId));
const accessLabel = computed(() => {
    if (props.accessId === 'magpie') {
        return 'Magpie';
    }
    return props.accessId || 'Agent2API 网关';
});
const REFRESH_MS = 30000;

const cards = ref([]);
const note = ref('');
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
let timer = null;
let requestSeq = 0;

/** 拉一次规则目录：失败保留上次数据（首帧空白显示错误条） */
async function pull() {
    const seq = ++requestSeq;
    loading.value = true;
    try {
        const payload = await fetchAutoChainRules(props.accessId);
        if (seq !== requestSeq) {
            return;
        }
        cards.value = Array.isArray(payload?.cards) ? payload.cards : [];
        note.value = String(payload?.note ?? '');
        updatedAt.value = Number(payload?.at) || Date.now();
        error.value = '';
    } catch (err) {
        if (seq !== requestSeq) {
            return;
        }
        error.value = err?.message || String(err);
    } finally {
        if (seq === requestSeq) {
            loading.value = false;
        }
    }
}

onMounted(() => {
    pull();
    timer = setInterval(pull, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

/** 最近一次运行：进行中 / 成功 / 失败；没跑过时退到「下次预计」，停用的任务直接说停用 */
function lastText(card) {
    const last = card.last;
    if (!last) {
        return card.enabled === false ? '已停用，不跑' : '还没有运行记录';
    }
    if (last.running) {
        return '正在跑';
    }
    if (!last.at) {
        if (last.nextAt > 0) {
            return `下次预计 ${fmtClock(last.nextAt)}`;
        }
        return '还没有运行记录';
    }
    if (last.ok === true) {
        return `成功 · ${fmtClock(last.at)}`;
    }
    if (last.ok === false) {
        return `失败 · ${fmtClock(last.at)}`;
    }
    return `已跑过 · ${fmtClock(last.at)}`;
}

/** 最近一次的 CSS 状态类 */
function lastClass(card) {
    const last = card.last;
    if (!last) {
        return card.enabled === false ? 'off' : 'idle';
    }
    if (last.running) {
        return 'run';
    }
    if (last.ok === true) {
        return 'ok';
    }
    if (last.ok === false) {
        return 'bad';
    }
    return 'idle';
}
</script>

<template>
    <div class="account-page">
        <section class="acct-panel ac-panel">
            <!-- 卡头：标题 + 只读徽标 + 刷新 -->
            <header class="ac-head">
                <div class="ac-head-main">
                    <div class="ac-title-line">
                        <span class="ac-title">自动行为说明</span>
                        <span class="ac-ro" title="只读说明页：规则与阈值以代码为准，本页不发任何写请求">只读</span>
                        <span class="ac-count">{{ cards.length }} 个自动任务</span>
                    </div>
                    <p class="ac-sub">{{ isAccess ? `Router 对 ${accessLabel} 自动做的事 · 只读同步与单号定向，零写接入` : 'Router 会自己写 Agent2API 网关的几件事 · 每张卡写清触发时机、判定规则、处置动作与当前参数' }}</p>
                </div>
                <div class="ac-head-actions">
                    <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ updatedAt ? fmtClock(updatedAt) : '—' }}</span>
                    <button class="btn small" :disabled="loading" title="重新读取自动链路规则与最近一次运行" @click="pull">刷新</button>
                </div>
            </header>

            <div v-if="note" class="ac-notice">{{ note }}</div>

            <div v-if="error && cards.length === 0" class="ac-empty">
                <span class="ac-empty-title">规则读不到</span>
                <p>{{ error }}</p>
                <span>确认后端已重启到带 /api/router/auto-rules 的版本，再点「刷新」</span>
            </div>

            <div v-else class="ac-grid">
                <section v-for="card in cards" :key="card.key" class="ac-card">
                    <!-- 卡头：图标 + 任务名 + 开关 / 周期徽标 -->
                    <header class="ac-card-head">
                        <div class="ac-card-ident">
                            <span class="ac-badge"><Icon :name="card.icon || 'flow'" /></span>
                            <div class="ac-card-text">
                                <span class="ac-card-title">{{ card.label }}</span>
                                <span class="ac-card-summary" :title="card.summary">{{ card.summary }}</span>
                            </div>
                        </div>
                        <div class="ac-card-badges">
                            <span class="ac-chip" :class="card.enabled ? 'on' : 'off'">
                                {{ card.enabled ? '开' : '关' }} · {{ card.enabledLabel }}
                            </span>
                            <span class="ac-chip plain">{{ card.trigger }}</span>
                        </div>
                    </header>

                    <!-- 判定规则：规则名 → 判定条件 → 处置动作 -->
                    <table class="ac-table">
                        <colgroup>
                            <col class="c-name" />
                            <col class="c-cond" />
                            <col class="c-action" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>判定</th>
                                <th>条件</th>
                                <th>处置</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="rule in card.rules" :key="rule.name">
                                <td><span class="ac-rule-name">{{ rule.name }}</span></td>
                                <td :title="rule.cond">{{ rule.cond }}</td>
                                <td :title="rule.action">{{ rule.action }}</td>
                            </tr>
                        </tbody>
                    </table>

                    <!-- 写哪些网关接口 -->
                    <div class="ac-block">
                        <span class="ac-block-label">写网关</span>
                        <div class="ac-writes">
                            <div v-for="write in card.writes" :key="write.api" class="ac-write">
                                <code class="ac-api">{{ write.api }}</code>
                                <span class="ac-write-note">{{ write.note }}</span>
                            </div>
                        </div>
                    </div>

                    <!-- 当前生效参数 -->
                    <div class="ac-block">
                        <span class="ac-block-label">当前参数</span>
                        <div class="ac-params">
                            <span v-for="param in card.params" :key="param.label" class="ac-param">
                                <i>{{ param.label }}</i>{{ param.value }}
                            </span>
                        </div>
                    </div>

                    <footer class="ac-card-foot">
                        <span class="ac-last" :class="lastClass(card)" :title="card.last?.detail || ''">
                            最近一次：{{ lastText(card) }}
                        </span>
                        <span v-if="card.last?.detail" class="ac-last-detail" :title="card.last.detail">{{ card.last.detail }}</span>
                    </footer>
                </section>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 自动链路页：任务卡片网格（判定 → 处置 → 写接口 → 参数 → 最近一次） ──
   版式只做展示，数据全部由后端下发；颜色令牌统一取 styles.css 的 :root。 */

.ac-panel {
    min-width: 0;
}

.ac-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    padding: 14px 16px 12px;
    border-bottom: 1px solid var(--line, #eef1f6);
}

.ac-head-main {
    min-width: 0;
}

.ac-title-line {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.ac-title {
    font-size: 15px;
    font-weight: 600;
    color: var(--text, #1f2937);
}

.ac-ro {
    font-size: 11px;
    line-height: 18px;
    padding: 0 7px;
    border-radius: 9px;
    color: #4b5563;
    background: #f3f4f6;
    border: 1px solid #e5e7eb;
}

.ac-count {
    font-size: 12px;
    color: #6b7280;
}

.ac-sub {
    margin: 4px 0 0;
    font-size: 12px;
    color: #6b7280;
}

.ac-head-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
}

.ac-notice {
    margin: 12px 16px 0;
    padding: 8px 12px;
    border-radius: 10px;
    font-size: 12px;
    line-height: 20px;
    color: #4b5563;
    background: #f6f8fc;
    border: 1px solid #e6ebf4;
}

.ac-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(520px, 1fr));
    gap: 14px;
    padding: 14px 16px 16px;
}

.ac-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 14px 10px;
    border-radius: 12px;
    background: #fff;
    border: 1px solid #e8ecf3;
    box-shadow: 0 1px 2px rgba(16, 24, 40, 0.04);
}

.ac-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
}

.ac-card-ident {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    min-width: 0;
}

.ac-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    flex-shrink: 0;
    border-radius: 8px;
    color: #4f46e5;
    background: #eef2ff;
}

.ac-badge :deep(svg) {
    width: 16px;
    height: 16px;
}

.ac-card-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.ac-card-title {
    font-size: 13px;
    font-weight: 600;
    color: #1f2937;
}

.ac-card-summary {
    font-size: 12px;
    color: #6b7280;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.ac-card-badges {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 4px;
    flex-shrink: 0;
}

.ac-chip {
    font-size: 11px;
    line-height: 18px;
    padding: 0 8px;
    border-radius: 9px;
    border: 1px solid #e5e7eb;
    color: #4b5563;
    background: #f9fafb;
    white-space: nowrap;
}

.ac-chip.on {
    color: #047857;
    background: #ecfdf5;
    border-color: #d1fae5;
}

.ac-chip.off {
    color: #b45309;
    background: #fffbeb;
    border-color: #fde68a;
}

.ac-chip.plain {
    color: #6b7280;
    background: #fff;
}

/* 判定表：规则名 / 条件 / 处置，列宽按百分比 */
.ac-table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
    font-size: 12px;
}

.ac-table .c-name {
    width: 18%;
}

.ac-table .c-cond {
    width: 42%;
}

.ac-table .c-action {
    width: 40%;
}

.ac-table th {
    text-align: left;
    font-weight: 500;
    color: #9ca3af;
    padding: 4px 6px;
    border-bottom: 1px solid #f1f3f7;
}

/* 全局 td 是 nowrap（styles.css 表格基线），规则说明必须折行，否则会叠进隔壁列。
   选择器多带一层 .ac-panel，优先级高于全局 `.main .main-content table td`。 */
.ac-panel .ac-table td,
.ac-panel .ac-table th {
    white-space: normal;
    overflow-wrap: anywhere;
}

.ac-table td {
    padding: 5px 6px;
    color: #4b5563;
    vertical-align: top;
    border-bottom: 1px dashed #f1f3f7;
}

.ac-rule-name {
    color: #1f2937;
    font-weight: 500;
}

.ac-block {
    display: flex;
    gap: 8px;
    align-items: flex-start;
}

.ac-block-label {
    flex-shrink: 0;
    width: 48px;
    font-size: 11px;
    line-height: 20px;
    color: #9ca3af;
}

.ac-writes {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.ac-write {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
}

.ac-api {
    font-size: 11px;
    line-height: 18px;
    padding: 0 6px;
    border-radius: 6px;
    color: #4338ca;
    background: #eef2ff;
    white-space: nowrap;
}

.ac-write-note {
    font-size: 12px;
    color: #6b7280;
}

.ac-params {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 0;
}

.ac-param {
    font-size: 11px;
    line-height: 18px;
    padding: 0 8px;
    border-radius: 9px;
    color: #374151;
    background: #f3f4f6;
    border: 1px solid #e5e7eb;
}

.ac-param i {
    font-style: normal;
    color: #9ca3af;
    margin-right: 4px;
}

.ac-card-foot {
    display: flex;
    align-items: center;
    gap: 10px;
    padding-top: 8px;
    border-top: 1px solid #f1f3f7;
    min-width: 0;
}

.ac-last {
    font-size: 12px;
    white-space: nowrap;
    color: #6b7280;
}

.ac-last.ok {
    color: #047857;
}

.ac-last.bad {
    color: #b91c1c;
}

.ac-last.run {
    color: #4338ca;
}

.ac-last-detail {
    font-size: 11px;
    color: #9ca3af;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.ac-empty {
    margin: 16px;
    padding: 18px;
    border-radius: 12px;
    border: 1px dashed #e5e7eb;
    text-align: center;
    color: #6b7280;
}

.ac-empty-title {
    display: block;
    font-size: 13px;
    font-weight: 600;
    color: #374151;
    margin-bottom: 6px;
}

.ac-empty p {
    margin: 0 0 6px;
    font-size: 12px;
    color: #b91c1c;
}
</style>
