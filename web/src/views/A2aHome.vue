<script setup>
import { onBeforeUnmount, onMounted, ref, computed } from 'vue';
import { fetchAccess, saveAccess } from '../api.js';
import { fmtClock, fmtDateTime } from '../format.js';

/**
 * 接入总览 · Agent2API（多渠道反代）。
 *
 * 只显示这一块接入的读数：网关是否可达、账号 / 渠道 / 模型规模、最近同步时间。
 * 开关写 routing.access.agent2api.enabled：停用只影响 Router 选路，不在飞的请求不动。
 */
const REFRESH_MS = 15000;

const access = ref(null);
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const notice = ref('');
/**
 * 配置版本号（乐观锁）：保存开关时必须带回去，
 * 否则别处并发保存会被整份覆盖（后端不带 revision 就跳过版本比对）。
 */
const revision = ref(null);
let timer = null;
/**
 * 轮询与保存后的回读会叠起来：慢的旧响应回来得晚会把新读数盖掉。
 * 用序号只接受最新一轮的结果。
 */
let requestSeq = 0;

async function pull() {
    const seq = requestSeq + 1;
    requestSeq = seq;
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchAccess();
        if (seq !== requestSeq) {
            return;
        }
        access.value = payload;
        revision.value = typeof payload?.revision === 'number' ? payload.revision : null;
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

async function toggle() {
    const current = access.value?.agent2api?.enabled === true;
    saving.value = true;
    error.value = '';
    notice.value = '';
    try {
        await saveAccess({ agent2api: { enabled: !current } }, revision.value);
        notice.value = `Agent2API 已${current ? '停用' : '启用'}`;
        await pull();
    } catch (e) {
        if (e.status === 409) {
            // 别人先改了配置：重新读一遍再让人点，不覆盖对方（pull 会清空错误，提示要放在它后面）
            await pull();
            error.value = '配置已被别处修改，已重新读取，请确认后再点一次';
        } else {
            error.value = e.message || String(e);
        }
    } finally {
        saving.value = false;
    }
}

const info = computed(() => access.value?.agent2api ?? {});

/** 是否已拿到接入块读数：没拿到时指标格统一显示「—」，不把未加载伪装成不可达 */
const loaded = computed(() => Boolean(access.value?.agent2api));

/** 开关状态：只有明确 true 才算启用 */
const enabled = computed(() => access.value?.agent2api?.enabled === true);

/** 网关状态文案：未加载 / 正常 / 不可达 三分支 */
const gatewayText = computed(() => {
    if (!loaded.value) {
        return '—';
    }
    if (info.value.gatewayOk) {
        return '正常';
    }
    return '不可达';
});

/** 网关状态配色：未加载保持中性，正常绿、不可达红 */
const gatewayClass = computed(() => {
    if (!loaded.value) {
        return '';
    }
    if (info.value.gatewayOk) {
        return 'ok-text';
    }
    return 'bad-text';
});

/** 开关旁边的状态文案：未加载 / 已启用 / 已停用 */
const switchLabel = computed(() => {
    if (!loaded.value) {
        return '未加载';
    }
    if (enabled.value) {
        return '已启用';
    }
    return '已停用';
});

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
    <div class="a2a-page">
        <p class="a2a-intro">
            接入 · Agent2API：多渠道反代网关，账号 / 模型 / 池组 / 签到都归它管；Router 只读它的快照，不替它写库（18795）。
        </p>

        <div v-if="error" class="a2a-alert danger" role="alert">
            <span class="a2a-alert-title">读取接入读数失败</span>
            <span class="a2a-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>
        <div v-if="notice" class="a2a-alert ok">{{ notice }}</div>

        <section class="a2a-card">
            <header class="a2a-card-head">
                <div class="a2a-ident">
                    <span class="a2a-mark">A2</span>
                    <div class="a2a-ident-text">
                        <div class="a2a-name">Agent2API 网关</div>
                        <div class="a2a-sub">http://127.0.0.1:18795 · 由它自己 --autostart 管开机</div>
                    </div>
                </div>
                <div class="a2a-actions">
                    <span class="a2a-refresh">每 15 秒自动刷新</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                    <button
                        class="a2a-switch"
                        :class="{ on: enabled }"
                        type="button"
                        role="switch"
                        :aria-checked="enabled ? 'true' : 'false'"
                        :disabled="saving || !loaded"
                        :title="enabled ? '点击停用：只影响 Router 选路，网关自身照常运行' : '点击启用：Router 恢复从该接入选路'"
                        @click="toggle"
                    >
                        <span class="a2a-switch-track"><span class="a2a-switch-knob"></span></span>
                        <span class="a2a-switch-label">{{ switchLabel }}</span>
                    </button>
                </div>
            </header>

            <div v-if="!loaded" class="a2a-state">
                <span v-if="loading">正在读取接入读数…</span>
                <span v-else>没有读到 Agent2API 接入读数（接口可能未返回该接入块）。点右上角「刷新」重试。</span>
            </div>

            <div v-else class="a2a-metrics">
                <div class="a2a-metric">
                    <span class="a2a-metric-label">网关状态</span>
                    <strong class="a2a-metric-value" :class="gatewayClass">{{ gatewayText }}</strong>
                </div>
                <div class="a2a-metric">
                    <span class="a2a-metric-label">账号</span>
                    <strong class="a2a-metric-value">{{ info.accounts ?? '—' }}</strong>
                </div>
                <div class="a2a-metric">
                    <span class="a2a-metric-label">渠道</span>
                    <strong class="a2a-metric-value">{{ info.channels ?? '—' }}</strong>
                </div>
                <div class="a2a-metric">
                    <span class="a2a-metric-label">模型</span>
                    <strong class="a2a-metric-value">{{ info.models ?? '—' }}</strong>
                </div>
                <div class="a2a-metric">
                    <span class="a2a-metric-label">最近同步</span>
                    <strong class="a2a-metric-value" :title="fmtDateTime(info.lastSyncAt)">{{ info.lastSyncAt ? fmtClock(info.lastSyncAt) : '—' }}</strong>
                </div>
            </div>

            <footer class="a2a-foot">
                <span>停用只影响 Router 选路，网关自身照常运行</span>
                <span>规模读数取 Router 本地已同步快照，不额外打网关</span>
            </footer>
        </section>
    </div>
</template>

<style scoped>
/* 接入总览：单卡 + 指标格，白底细描边，读数等宽大字 */
.a2a-page {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.a2a-intro {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.6;
}

.a2a-card {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
    overflow: hidden;
}

.a2a-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
    padding: 14px 16px;
    border-bottom: 1px solid var(--line);
}

.a2a-ident {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
}

.a2a-mark {
    width: 28px;
    height: 28px;
    flex: 0 0 28px;
    border-radius: var(--radius-sm);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: var(--brand-soft);
    color: var(--brand);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.4px;
}

.a2a-ident-text {
    min-width: 0;
}

.a2a-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
    line-height: 1.35;
}

.a2a-sub {
    margin-top: 2px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.4;
}

.a2a-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
}

.a2a-refresh {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
}

/* 开关：轨道 + 滑块 + 状态字，开启为品牌色，关闭为中性灰 */
.a2a-switch {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    border: 1px solid var(--line-strong);
    background: #fff;
    border-radius: 99px;
    padding: 3px 10px 3px 4px;
    cursor: pointer;
    font-family: inherit;
    font-size: 12px;
    color: var(--muted);
    transition: border-color 0.15s ease, background 0.15s ease;
}

.a2a-switch:hover {
    border-color: #b9c2d6;
    background: var(--surface-2);
}

.a2a-switch:disabled {
    opacity: 0.55;
    cursor: default;
}

.a2a-switch-track {
    width: 30px;
    height: 16px;
    flex: 0 0 30px;
    border-radius: 99px;
    background: #d8dde5;
    display: inline-flex;
    align-items: center;
    padding: 2px;
    transition: background 0.15s ease;
}

.a2a-switch-knob {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 2px rgba(16, 24, 40, 0.25);
    transition: transform 0.15s ease;
}

.a2a-switch.on {
    border-color: #c7d2fe;
    background: var(--brand-soft);
    color: var(--brand);
}

.a2a-switch.on .a2a-switch-track {
    background: var(--brand);
}

.a2a-switch.on .a2a-switch-knob {
    transform: translateX(14px);
}

.a2a-switch-label {
    font-weight: 600;
    white-space: nowrap;
}

.a2a-metrics {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 10px;
    padding: 14px 16px 16px;
}

.a2a-metric {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
}

.a2a-metric-label {
    color: var(--muted);
    font-size: 11px;
    line-height: 1.3;
}

.a2a-metric-value {
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 19px;
    font-weight: 600;
    line-height: 1.25;
    font-variant-numeric: tabular-nums;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.a2a-metric-value.ok-text {
    color: var(--ok);
}

.a2a-metric-value.bad-text {
    color: var(--danger);
}

/* 未加载 / 空态：占满卡片中段，文案说明下一步 */
.a2a-state {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 128px;
    padding: 24px 16px;
    color: var(--muted);
    font-size: 12.5px;
    text-align: center;
    background:
        repeating-linear-gradient(135deg, transparent 0 10px, rgba(148, 163, 184, 0.05) 10px 20px);
}

/* 错误 / 成功提示条 */
.a2a-alert {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 9px 12px;
    border-radius: var(--radius-sm);
    font-size: 12px;
    line-height: 1.5;
}

.a2a-alert.danger {
    border: 1px solid #fecaca;
    background: var(--danger-soft);
    color: #b91c1c;
}

.a2a-alert.ok {
    border: 1px solid #bbf7d0;
    background: var(--ok-soft);
    color: var(--ok);
}

.a2a-alert-title {
    font-weight: 600;
    white-space: nowrap;
}

.a2a-alert-text {
    flex: 1;
    min-width: 0;
    word-break: break-all;
}

.a2a-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 16px;
    border-top: 1px solid var(--line);
    background: var(--surface-2);
    color: var(--muted);
    font-size: 11.5px;
}

@media (max-width: 1100px) {
    .a2a-metrics {
        grid-template-columns: repeat(3, minmax(0, 1fr));
    }
}
</style>
