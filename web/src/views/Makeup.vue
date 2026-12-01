<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInputNumber, NSwitch } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import { fetchMakeupStatus, runMakeupNow, saveMakeupConfig } from '../api.js';
import { fmtClock, fmtFullTime, fmtSecondsHuman } from '../format.js';

/**
 * 每日补签页：网关自己的补签轮已关（会同一秒集中打上游触发风控），
 * 改由 Router 每天定时逐号补 —— 同渠道两个号之间强制隔开半小时以上（风控的关键），
 * 跨渠道背靠背打没关系（各上游互相看不见对方的请求）。
 * 页面管三件事：开关与参数、今天补签进度、手动立即补签。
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
let timer = null;

/** 表单默认形状（接口还没回来时也不报错）；秒为存储口径，分钟输入只是界面换算。 */
function emptyForm() {
    return {
        enabled: false,
        time: '16:30',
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

/** 明细行状态的人话与配色。 */
function rowMeta(item) {
    if (item.status === 'done') {
        return { cls: 'ok', text: item.message ? `已签 · ${item.message}` : '已签' };
    }
    if (item.status === 'failed') {
        return { cls: 'danger', text: `失败 · ${item.message || '未领取'}` };
    }
    if (item.status === 'running') {
        return { cls: 'info', text: '正在签' };
    }
    return { cls: 'muted', text: `等待 ${fmtClock(item.at)}` };
}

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
                    网关的批量补签已关（同秒连打会触发风控）；这里每天到点逐号补，同渠道两个号之间强制错峰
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
                        <input v-model="form.time" class="makeup-input" placeholder="16:30" />
                        <p class="makeup-hint">北京时间 HH:MM；网关主轮 16:10 结束，别早于它</p>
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
                <table v-if="today && today.items.length > 0" class="plan-table">
                    <thead>
                        <tr>
                            <th>渠道</th>
                            <th>账号</th>
                            <th>计划时刻</th>
                            <th>状态</th>
                            <th>已试</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="item in today.items" :key="item.id">
                            <td>
                                <span class="makeup-provider">
                                    <ProviderLogo :provider="item.provider" :label="item.provider" :size="18" />
                                    <span>{{ item.provider }}</span>
                                </span>
                            </td>
                            <td>{{ item.name || item.id }}</td>
                            <td>{{ fmtFullTime(item.at) }}</td>
                            <td>
                                <span class="chip status" :class="rowMeta(item).cls"><i class="chip-dot"></i>{{ rowMeta(item).text }}</span>
                            </td>
                            <td>{{ item.attempts }} 次</td>
                        </tr>
                    </tbody>
                </table>
                <div v-else class="muted-text makeup-empty">
                    今天没有待补名单（都签上了，或还没到开始时刻）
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
