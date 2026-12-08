<script setup>
import { computed, onMounted, ref } from 'vue';
import { fetchState } from '../api.js';
import { CLIENT_UA_REFERENCE } from '../clientUaReference.js';
import { fmtClock } from '../format.js';
import Icon from '../components/Icon.vue';

/**
 * 渠道客户端页（只读）：各中转站官方客户端的 UA 与配套身份头对照表。
 * 数据是静态参考（clientUaReference.js），本页无任何编辑 / 写入；
 * 「在用」列来自网关渠道同步（fetchState），读不到就不高亮，不影响表格。
 */
const activeChannels = ref({});
const updatedAt = ref(0);
/** 首轮拉渠道清单期间显示骨架；失败也结束骨架，退回静态参考表 */
const loading = ref(true);

async function refreshActive() {
    loading.value = true;
    try {
        const state = await fetchState();
        const map = {};
        for (const channel of state.channels ?? []) {
            map[channel.id] = channel;
        }
        activeChannels.value = map;
        updatedAt.value = Date.now();
    } catch {
        // 渠道清单读不到就保留上次高亮；首帧为空时表格照常展示
    } finally {
        loading.value = false;
    }
}

onMounted(refreshActive);

const activeCount = computed(() =>
    CLIENT_UA_REFERENCE.filter(row => activeChannels.value[row.channel]).length);

function isActive(channel) {
    return !!activeChannels.value[channel];
}

/** 在用渠道优先用网关同步回来的显示名，其余用参考表自带名字。 */
function channelLabel(row) {
    const live = activeChannels.value[row.channel];
    return live?.label ?? row.label;
}
</script>

<template>
    <div class="account-page cc-page">
        <section class="acct-panel">
            <!-- 卡片头：标题 + 刷新 -->
            <header class="cc-head">
                <div class="cc-head-main">
                    <div class="cc-title-line">
                        <span class="cc-title">渠道客户端身份参考</span>
                        <span class="cc-total">在用 {{ activeCount }} / {{ CLIENT_UA_REFERENCE.length }} 家</span>
                    </div>
                    <p class="cc-sub">各中转站官方客户端发什么 UA，一页看全 · 转发端只透传调用方的头，本页只做参考、不做配置</p>
                </div>
                <div class="cc-head-actions">
                    <span class="refresh-note">在用状态取自网关同步 · 更新于 {{ updatedAt ? fmtClock(updatedAt) : '—' }}</span>
                    <button class="btn small" :disabled="loading" title="重拉渠道清单更新「在用」高亮" @click="refreshActive">刷新</button>
                </div>
            </header>

            <div class="cc-notice">
                数据来源：网关已部署的提供商插件实测（2026-11-30）+ 插件源码 / 预置卡核对，上游改版会过时；
                真正对上游报什么身份由<b>网关的账号级设置</b>决定。标「待补」的条目等插件源码核对后回填。
            </div>

            <!-- 首轮加载：骨架卡 -->
            <div v-if="!updatedAt && loading" class="cc-grid" aria-hidden="true">
                <div v-for="row in 6" :key="row" class="cc-skeleton-card">
                    <span class="sk sk-title"></span>
                    <span class="sk sk-line"></span>
                    <span class="sk sk-line short"></span>
                    <span class="sk sk-line"></span>
                </div>
            </div>

            <!-- 空态（静态参考表为空时） -->
            <div v-else-if="CLIENT_UA_REFERENCE.length === 0" class="cc-empty">
                <span class="cc-empty-icon"><Icon name="channels" /></span>
                <p>还没有客户端身份参考</p>
                <span>等插件源码核对后回填</span>
            </div>

            <div v-else class="cc-grid">
                <article
                    v-for="row in CLIENT_UA_REFERENCE"
                    :key="row.channel"
                    class="cc-card"
                    :class="{ 'is-active': isActive(row.channel) }"
                >
                    <header class="cc-card-head">
                        <div class="cc-card-title">
                            <span class="cc-name" :title="channelLabel(row)">{{ channelLabel(row) }}</span>
                            <code class="cc-id" :title="row.channel">{{ row.channel }}</code>
                        </div>
                        <span v-if="isActive(row.channel)" class="cc-active" title="网关里这个渠道还有账号在用">在用</span>
                    </header>

                    <dl class="cc-fields">
                        <div class="cc-field">
                            <dt>User-Agent</dt>
                            <dd><code class="cc-ua">{{ row.ua }}</code></dd>
                        </div>
                        <div class="cc-field">
                            <dt>配套身份头</dt>
                            <dd class="cc-text">{{ row.extra || '—' }}</dd>
                        </div>
                        <div class="cc-field">
                            <dt>备注</dt>
                            <dd class="cc-text cc-note-text">{{ row.note || '—' }}</dd>
                        </div>
                    </dl>
                </article>
            </div>

            <div class="acct-footer">
                <span class="footer-note">在用 {{ activeCount }} / {{ CLIENT_UA_REFERENCE.length }} 家 · 纯参考页，无任何写入</span>
                <span class="footer-note">数据来自插件实测与源码核对，上游改版会过时</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 渠道客户端页：一张白卡 + 渠道卡片网格（只在本页生效） ─────── */

.cc-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 13px 16px 11px;
    border-bottom: 1px solid var(--line);
}

.cc-head-main {
    min-width: 0;
}

.cc-title-line {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.cc-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.cc-total {
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.cc-sub {
    margin: 3px 0 0;
    font-size: 12px;
    color: var(--muted);
    line-height: 1.5;
}

.cc-head-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
    padding-top: 1px;
}

/* 数据来源说明：浅底细边框 */
.cc-notice {
    margin: 10px 16px 0;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--surface-2);
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.65;
}

.cc-notice b {
    color: var(--text-soft);
    font-weight: 600;
}

/* 卡片网格：宽屏多列，窄屏单列 */
.cc-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
    align-items: start;
    gap: 12px;
    padding: 12px 16px;
}

.cc-card {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--panel);
    overflow: hidden;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.cc-card:hover {
    border-color: var(--line-strong);
    box-shadow: var(--shadow-pop);
}

.cc-card.is-active {
    box-shadow: inset 2px 0 0 var(--brand);
}

.cc-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    padding: 9px 12px;
    border-bottom: 1px solid var(--line);
    background: var(--surface-2);
}

.cc-card-title {
    min-width: 0;
}

.cc-name {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.cc-id {
    display: block;
    margin-top: 2px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--muted);
}

.cc-active {
    flex: 0 0 auto;
    padding: 0 7px;
    border: 1px solid #a7f3d0;
    border-radius: 999px;
    background: var(--ok-soft);
    color: var(--ok);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 17px;
    white-space: nowrap;
}

/* 字段表：标签左、值右，紧凑两列 */
.cc-fields {
    margin: 0;
    padding: 4px 12px 8px;
}

.cc-field {
    display: grid;
    grid-template-columns: 82px minmax(0, 1fr);
    gap: 8px;
    padding: 6px 0;
}

.cc-field + .cc-field {
    border-top: 1px dashed #f1f3f7;
}

.cc-field dt {
    color: var(--muted);
    font-size: 11px;
    line-height: 1.55;
    white-space: nowrap;
}

.cc-field dd {
    margin: 0;
    min-width: 0;
    color: var(--text-soft);
    font-size: 12px;
    line-height: 1.55;
    word-break: break-word;
    overflow-wrap: anywhere;
}

.cc-ua {
    display: block;
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--text-soft);
    word-break: break-word;
    overflow-wrap: anywhere;
}

.cc-note-text {
    color: var(--muted);
}

/* 骨架卡 */
.cc-skeleton-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--panel);
}

.sk {
    display: block;
    height: 10px;
    border-radius: 4px;
    background: #eef0f4;
}

.sk-title { width: 40%; height: 12px; }
.sk-line { width: 100%; }
.sk-line.short { width: 62%; }

/* 空态 */
.cc-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 52px 16px;
    text-align: center;
}

.cc-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 42px;
    height: 42px;
    margin-bottom: 4px;
    border-radius: 50%;
    background: var(--surface-2);
    border: 1px solid var(--line);
    color: var(--faint);
}

.cc-empty-icon :deep(svg) {
    width: 20px;
    height: 20px;
}

.cc-empty p {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--text-soft);
}

.cc-empty span {
    font-size: 12px;
    color: var(--muted);
}

@media (max-width: 760px) {
    .cc-grid {
        grid-template-columns: minmax(0, 1fr);
    }
}
</style>
