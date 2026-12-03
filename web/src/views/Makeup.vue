<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInputNumber, NSwitch } from 'naive-ui';
import {
    fetchMakeupStatus,
    runMakeupNow,
    saveMakeupConfig,
    fetchGatewayCheckinSwitch
} from '../api.js';
import { fmtClock, fmtFullTime, fmtSecondsHuman } from '../format.js';

/**
 * 每日补签页：网关自己的补签轮必须关着（会同一秒集中打上游触发风控），
 * 补签改由 Router 每天定时逐号做 —— 同渠道两个号之间强制隔开半小时以上（风控的关键），
 * 跨渠道背靠背打没关系（各上游互相看不见对方的请求）。
 * 页面管四件事：网关补签开关（只读展示）、本服务开关与参数、今天补签进度、手动立即补签。
 * 同渠道间隔按分钟输入（存库仍是秒），所有间隔输入框旁实时换算成人话。
 */
const REFRESH_MS = 10000;

const loading = ref(false);
const saving = ref(false);
const error = ref('');
const notice = ref('');
const savedAt = ref(0);
const status = ref(null);
const form = ref(null);
const revision = ref(null);
/** 网关补签开关读数：{ ok, error, entries[] }；没读到为 null */
const gateway = ref(null);
let timer = null;

/** 表单默认形状（接口还没回来时也不报错）；秒为存储口径，分钟输入只是界面换算。 */
function emptyForm() {
    return {
        enabled: false,
        gapSecMin: 0,
        gapSecMax: 10,
        sameChannelGapMinSec: 1800,
        sameChannelGapMaxSec: 3600,
        maxAttempts: 2,
        retryGapMin: 10
    };
}

/** 同渠道间隔的分钟视图：输入框绑定它，保存前换回秒。 */
const sameChannelGapMin = ref(null);
const sameChannelGapMax = ref(null);

/** 秒 → 分钟（表单装载用）。 */
function secToMin(seconds) {
    const value = Number(seconds);
    return Number.isFinite(value) && value > 0 ? Math.round(value / 60) : null;
}

/** 分钟 → 秒（保存前用；空值回落默认 30/60 分钟）。 */
function minToSec(minutes, fallbackSeconds) {
    const value = Number(minutes);
    return Number.isFinite(value) && value > 0 ? Math.round(value * 60) : fallbackSeconds;
}

/** 把接口返回的配置灌进表单（装载共用）。 */
function applyConfig(config) {
    form.value = { ...emptyForm(), ...(config ?? {}) };
    sameChannelGapMin.value = secToMin(form.value.sameChannelGapMinSec);
    sameChannelGapMax.value = secToMin(form.value.sameChannelGapMaxSec);
}

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchMakeupStatus();
        status.value = payload;
        if (!form.value) {
            applyConfig(payload?.config);
            revision.value = null;
        }
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
    // 网关补签开关单独拉：它挂了不该把本服务状态一起拖成错误
    await pullGateway(false);
}

/**
 * 拉网关补签开关读数（只读）。force=true 跳过后端 30 秒缓存（手动刷新用）。
 * 读失败只记在 gateway.error 上，页面显示「网关不可达」，不影响别的卡片。
 */
async function pullGateway(force) {
    try {
        gateway.value = await fetchGatewayCheckinSwitch(force);
    } catch (e) {
        gateway.value = { ok: false, error: e.message || String(e), entries: [] };
    }
}

async function save() {
    if (!form.value) {
        return;
    }
    saving.value = true;
    error.value = '';
    notice.value = '';
    try {
        // 分钟视图换回秒：空值回落当前值（再由后端校验兜底）
        const payload = await saveMakeupConfig({
            ...form.value,
            sameChannelGapMinSec: minToSec(sameChannelGapMin.value, form.value.sameChannelGapMinSec),
            sameChannelGapMaxSec: minToSec(sameChannelGapMax.value, form.value.sameChannelGapMaxSec)
        }, revision.value);
        revision.value = payload?.db?.revision ?? null;
        status.value = await fetchMakeupStatus();
        applyConfig(status.value?.config);
        savedAt.value = Date.now();
        notice.value = '已保存，立即生效';
    } catch (e) {
        if (e.status === 409) {
            error.value = '别处已经改过配置，刷新页面拿最新值再改';
        } else {
            error.value = e.message || String(e);
        }
    } finally {
        saving.value = false;
    }
}

async function runNow() {
    error.value = '';
    notice.value = '';
    try {
        await runMakeupNow();
        notice.value = '已开始，本轮按间隔逐号补';
        await pull();
    } catch (e) {
        error.value = e.status === 409 ? '补签已经在跑，等本轮结束' : (e.message || String(e));
    }
}

const today = computed(() => status.value?.today ?? null);
const counts = computed(() => today.value?.counts ?? { total: 0, done: 0, failed: 0, waiting: 0, pending: 0 });
const running = computed(() => status.value?.running === true);

/** 网关补签轮开着的条目数（> 0 = 网关会自己补，必须关掉） */
const gatewayOpenCount = computed(() => {
    const entries = gateway.value?.entries ?? [];
    return entries.filter(entry => entry.retryOpen).length;
});

/** 网关补签开关的状态标记：颜色 + 一句话。 */
const gatewayChip = computed(() => {
    if (!gateway.value) {
        return { cls: 'info', text: '读取中…', title: '正在读网关签到条目' };
    }
    if (!gateway.value.ok) {
        return {
            cls: 'warn',
            text: '网关不可达',
            title: `读不到网关签到条目：${gateway.value.error || '网关没起或 Key 不对'}`
        };
    }
    if (gatewayOpenCount.value > 0) {
        return {
            cls: 'danger',
            text: `开着 ${gatewayOpenCount.value} 条`,
            title: '网关会自己补签，同秒连打会触发风控 —— 去网关签到中心把补签时刻清空'
        };
    }
    return { cls: 'ok', text: '已关', title: '网关补签轮已关，补签由本服务逐号错峰做' };
});

onMounted(() => {
    pull();
    timer = setInterval(() => pull(), REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    补签由本服务每天到点逐号做（同渠道强制错峰）；网关自己的补签轮必须关着，下面这张卡盯着它
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 10 秒自动刷新 · 更新于 {{ fmtClock(Date.now()) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                    <button class="btn small primary" :disabled="running" @click="runNow">
                        {{ running ? '补签进行中…' : '立即补签' }}
                    </button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">{{ error }}</div>
            <div v-else-if="notice" class="plan-notice">{{ notice }}</div>

            <!-- 网关补签开关（签到条目的 retryTime） -->
            <section class="channel-section">
                <div class="channel-section-head">
                    <div class="channel-head-left">
                        <div class="plan-pool-badge">关</div>
                        <div>
                            <div class="channel-name">网关补签开关</div>
                            <div class="channel-id">网关签到条目的 retryTime；有值 = 网关会自己补签，同秒连打触发风控</div>
                        </div>
                    </div>
                    <div class="channel-counts">
                        <span class="chip status" :class="gatewayChip.cls" :title="gatewayChip.title">
                            <i class="chip-dot"></i>{{ gatewayChip.text }}
                        </span>
                    </div>
                </div>
                <div v-if="gateway?.ok" class="muted-text makeup-empty">
                    <template v-if="gateway.entries.length === 0">网关没有签到条目</template>
                    <template v-else>
                        共 {{ gateway.entries.length }} 条：
                        <span v-for="(entry, index) in gateway.entries" :key="entry.id">
                            <template v-if="index > 0"> · </template>
                            {{ entry.displayLabel || entry.time }}（主轮 {{ entry.time }}–{{ entry.timeEnd }}，{{ entry.providerCount }} 家）补签
                            {{ entry.retryOpen ? entry.retryTime : '已关' }}
                        </span>
                    </template>
                    <template v-if="gatewayOpenCount > 0">
                        —— 开着就要去网关签到中心把「补签时刻」清空，Router 不代改
                    </template>
                </div>
                <div v-else-if="gateway?.error" class="muted-text makeup-empty">读不到网关：{{ gateway.error }}</div>
            </section>

            <!-- 参数卡片 -->
            <section class="channel-section">
                <div class="channel-section-head">
                    <div class="channel-head-left">
                        <div class="plan-pool-badge">补</div>
                        <div>
                            <div class="channel-name">补签设置</div>
                            <div class="channel-id">时刻按北京时间；保存立即生效，不必重启</div>
                        </div>
                    </div>
                    <div class="channel-counts">
                        <span v-if="savedAt" class="chip status ok"><i class="chip-dot"></i>已保存 {{ fmtClock(savedAt) }}</span>
                        <button class="btn small primary" :disabled="saving" @click="save">保存</button>
                    </div>
                </div>
                <div v-if="form" class="makeup-form">
                    <div class="makeup-field makeup-field-wide">
                        <label>
                            <NSwitch v-model:value="form.enabled" />
                            <span>每天自动补签</span>
                        </label>
                        <p class="makeup-hint">关掉后只保留手动「立即补签」</p>
                    </div>
                    <div class="makeup-field">
                        <label>开始时刻</label>
                        <div class="makeup-time">{{ status?.startTime || '等待网关时间' }}</div>
                        <p class="makeup-hint">
                            自动算：网关主轮 {{ status?.mainRoundEnd || '—' }} 结束 + 30 分钟；网关改签到窗口，这里跟着变
                        </p>
                    </div>
                    <div class="makeup-field">
                        <label>跨渠道间隔（秒）</label>
                        <div class="makeup-range">
                            <NInputNumber v-model:value="form.gapSecMin" :min="0" :max="600" :step="5" size="small" />
                            <NInputNumber v-model:value="form.gapSecMax" :min="0" :max="600" :step="5" size="small" />
                        </div>
                        <p class="makeup-hint">不同渠道背靠背打就行（各上游互相看不见），不用刻意等</p>
                        <p class="makeup-convert">
                            {{ fmtSecondsHuman(form.gapSecMin) || '—' }} ~ {{ fmtSecondsHuman(form.gapSecMax) || '—' }}
                        </p>
                    </div>
                    <div class="makeup-field">
                        <label>同渠道间隔（分钟）</label>
                        <div class="makeup-range">
                            <NInputNumber v-model:value="sameChannelGapMin" :min="1" :max="720" :step="5" size="small" />
                            <NInputNumber v-model:value="sameChannelGapMax" :min="1" :max="720" :step="5" size="small" />
                        </div>
                        <p class="makeup-hint">同一渠道的两个号之间至少隔这么久 —— 防风控的关键，半小时起步</p>
                        <p class="makeup-convert">
                            {{ fmtSecondsHuman((sameChannelGapMin ?? 0) * 60) || '—' }} ~ {{ fmtSecondsHuman((sameChannelGapMax ?? 0) * 60) || '—' }}
                        </p>
                    </div>
                    <div class="makeup-field">
                        <label>失败重试次数</label>
                        <NInputNumber v-model:value="form.maxAttempts" :min="0" :max="5" :step="1" size="small" />
                        <p class="makeup-hint">每个号最多再试几次；0 = 不重试</p>
                    </div>
                    <div class="makeup-field">
                        <label>重试等待（分钟）</label>
                        <NInputNumber v-model:value="form.retryGapMin" :min="1" :max="120" :step="5" size="small" />
                        <p class="makeup-hint">失败后至少等多久；实际会再对齐同渠道间隔（半小时起），取两者较晚</p>
                    </div>
                </div>
            </section>

            <!-- 今日进度 -->
            <section class="channel-section">
                <div class="channel-section-head">
                    <div class="channel-head-left">
                        <div class="plan-pool-badge">今</div>
                        <div>
                            <div class="channel-name">今天的补签</div>
                            <div class="channel-id">
                                <template v-if="today && today.date">
                                    {{ today.date }}
                                    <template v-if="today.trigger"> · 触发：{{ today.trigger === 'schedule' ? '定时' : '手动' }}</template>
                                    <template v-if="today.startedAt"> · 开始 {{ fmtFullTime(today.startedAt) }}</template>
                                    <template v-if="today.finishedAt"> · 完成 {{ fmtFullTime(today.finishedAt) }}</template>
                                    <template v-if="today.stopped"> · 中途停用</template>
                                </template>
                                <template v-else>今天还没跑过</template>
                            </div>
                        </div>
                    </div>
                    <div class="channel-counts">
                        <span class="chip status info"><i class="chip-dot"></i>共 {{ counts.total }}</span>
                        <span class="chip status ok"><i class="chip-dot"></i>已签 {{ counts.done }}</span>
                        <span class="chip status warn"><i class="chip-dot"></i>待补 {{ counts.pending }}</span>
                        <span class="chip status danger"><i class="chip-dot"></i>失败 {{ counts.failed }}</span>
                    </div>
                </div>
                <div v-if="status?.lastError" class="plan-notice danger">上轮出错：{{ status.lastError }}</div>
                <div class="muted-text makeup-empty">
                    逐号明细（每号计划时刻 / 状态 / 已试）去「每日补签日志」页看
                </div>
            </section>
        </section>
    </div>
</template>

<style scoped>
/* 补签设置表单：两列网格，窄字段排一行，开关占整行 */
.makeup-form {
    display: grid;
    grid-template-columns: repeat(2, minmax(240px, 1fr));
    gap: 14px 24px;
    padding: 14px 16px 18px;
}

.makeup-field-wide {
    grid-column: 1 / -1;
}

.makeup-field label {
    display: block;
    font-size: 13px;
    font-weight: 600;
    color: var(--text-primary, #1f2937);
    margin-bottom: 6px;
}

.makeup-field-wide label {
    display: flex;
    align-items: center;
    gap: 10px;
}

.makeup-hint {
    margin: 4px 0 0;
    font-size: 12px;
    color: var(--text-muted, #6b7280);
}

/* 间隔换算行（= 30 分钟 ~ = 1 小时）：跟在提示下面，改数字立刻跟着变 */
.makeup-convert {
    margin: 2px 0 0;
    font-size: 12px;
    color: var(--primary-color, #4f46e5);
    font-variant-numeric: tabular-nums;
}

.makeup-input {
    width: 120px;
    padding: 5px 10px;
    border: 1px solid var(--border-color, #d1d5db);
    border-radius: 6px;
    font-size: 13px;
}

/* 自动推导的开始时刻：只读展示，样式跟输入框区分开（不是可编辑控件） */
.makeup-time {
    display: inline-block;
    padding: 5px 10px;
    border-radius: 6px;
    background: var(--fill-muted, #f3f4f6);
    font-size: 13px;
    font-variant-numeric: tabular-nums;
    color: var(--text-primary, #1f2937);
}

.makeup-range {
    display: flex;
    gap: 8px;
    align-items: center;
}

.makeup-provider {
    display: inline-flex;
    align-items: center;
    gap: 6px;
}

.makeup-empty {
    padding: 14px 16px;
}
</style>
