<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInputNumber, NSwitch } from 'naive-ui';
import {
    fetchMakeupStatus,
    runMakeupNow,
    saveMakeupConfig,
    fetchGatewayCheckinSwitch
} from '../api.js';
import { fmtClock, fmtSecondsHuman } from '../format.js';

/**
 * 每日签到页：Router 全包签到，按时间顺序分三段 ——
 *   ① 路由签到主轮（08:00 起全天错峰，23:30 封顶）
 *   ② 网关定时签到（已由 Router 自动停用，本页只读展示原窗口）
 *   ③ 路由复检（网关原主轮结束后 30 分钟起，捡漏）
 *
 * 页面结构：顶部时间轴 → 三段纵向流程卡（带序号轴）→ 共用错峰参数 → 今日进度。
 * 网关主轮 / 补签轮由后端每 5 分钟自动巡检停用；页面只读展示停用结果。
 * 同渠道间隔按分钟输入（存库仍是秒），输入框旁实时换算成人话。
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
/** 网关签到条目读数：{ ok, error, entries[], autoStop }；没读到为 null */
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
        retryGapMin: 10,
        /** 签到主轮：起点可配，终点固定 23:30（后端下发 endTime） */
        boot: {
            enabled: true,
            startTime: '08:00'
        }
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

/** 把接口返回的配置灌进表单（装载共用）。boot 块深合并，老库没有它也不丢默认。 */
function applyConfig(config) {
    const base = emptyForm();
    form.value = {
        ...base,
        ...(config ?? {}),
        boot: { ...base.boot, ...(config?.boot ?? {}) }
    };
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
        }
        // 版本号每次都刷新：补签保存与其它配置页同一套乐观锁。
        // 首次装载也必须有值 —— 传 null 会跳过版本比对，整份覆盖别人的修改且无 409
        revision.value = payload?.db?.revision ?? null;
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
            // boot 块深拷贝（表单里是响应式对象，直接展开会把引用一起带上去）
            boot: { ...form.value.boot },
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
        notice.value = '已开始，本轮按间隔逐号签';
        await pull();
    } catch (e) {
        error.value = e.status === 409 ? '签到已经在跑，等本轮结束' : (e.message || String(e));
    }
}

const today = computed(() => status.value?.today ?? null);
const counts = computed(() => today.value?.counts ?? { total: 0, done: 0, failed: 0, waiting: 0, pending: 0 });
const running = computed(() => status.value?.running === true);

/** ① 路由签到主轮：起点可配，全天跑到 23:30 封顶（后端下发 endTime） */
const bootInfo = computed(() => status.value?.boot ?? null);
const bootEndTime = computed(() => bootInfo.value?.endTime ?? '23:30');
const bootWindowText = computed(() => {
    const info = bootInfo.value;
    if (!info) {
        return '—';
    }
    return `${info.startTime} – ${bootEndTime.value}`;
});
const bootChip = computed(() => {
    const info = bootInfo.value;
    if (!info?.enabled) {
        return { cls: 'muted', text: '已关', title: '签到主轮关着，只剩复检轮捡漏' };
    }
    if (info.finished) {
        return { cls: 'ok', text: '今天已跑完', title: '今天的签到主轮已完成' };
    }
    if (info.started) {
        return { cls: 'info', text: '执行中', title: `每天 ${info.startTime} 起全天错峰签到，${bootEndTime.value} 封顶` };
    }
    return { cls: 'info', text: '待执行', title: `每天 ${info.startTime} 起全天错峰签到，${bootEndTime.value} 封顶` };
});

/** ③ 复检轮：网关主轮窗口结束后 30 分钟起，只捡主轮没签上的 */
const makeupChip = computed(() => {
    if (!status.value?.startTime) {
        return { cls: 'warn', text: '等网关时间', title: '读不到网关签到窗口，复检轮不自动跑' };
    }
    const book = today.value?.roundCounts?.makeup;
    if (book && book.total > 0 && book.pending === 0 && book.failed === 0) {
        return { cls: 'ok', text: '今天已完成', title: '复检轮今天已完成' };
    }
    return { cls: 'info', text: '待执行', title: `每天 ${status.value.startTime} 起捡漏，逐号错峰` };
});

/** ② 网关主轮：Router 已自动停用（enabled=false），这里只展示它的窗口供参考 */
const gatewayWindowChip = computed(() => {
    if (!status.value?.mainRoundStart || !status.value?.mainRoundEnd) {
        return { cls: 'warn', text: '等网关时间', title: '读不到网关签到条目，主轮窗口未知' };
    }
    const stopped = (gateway.value?.entries ?? []).every(entry => entry.enabled === false);
    if (stopped) {
        return { cls: 'ok', text: '已停用', title: '网关主轮已由 Router 自动停用，签到全部由 Router 错峰执行' };
    }
    return { cls: 'warn', text: '仍开着', title: '网关主轮还在跑，5 分钟内会自动停用；也可去网关签到中心手动关' };
});

/** 网关仍开着的自动任务数（主轮启用 或 补签轮有值） */
const gatewayOpenCount = computed(() => {
    const entries = gateway.value?.entries ?? [];
    return entries.filter(entry => entry.enabled !== false || entry.retryOpen).length;
});

/** 网关自动停用状态：颜色 + 一句话。 */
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
    const autoStop = gateway.value.autoStop ?? {};
    if (autoStop.lastError) {
        return {
            cls: 'danger',
            text: '自动停用失败',
            title: `自动停用网关签到失败：${autoStop.lastError}；Router 会每 5 分钟重试`
        };
    }
    if (gatewayOpenCount.value > 0) {
        return {
            cls: 'warn',
            text: `还有 ${gatewayOpenCount.value} 条开着`,
            title: '网关主轮 / 补签轮还开着，Router 会在 5 分钟内自动停用'
        };
    }
    return { cls: 'ok', text: '已自动停用', title: '网关主轮与补签轮均已停用，签到全部由 Router 错峰执行' };
});

/** 网关主轮窗口文本 */
const gatewayWindowText = computed(() => {
    if (!status.value?.mainRoundStart || !status.value?.mainRoundEnd) {
        return '等待网关时间';
    }
    return `${status.value.mainRoundStart} – ${status.value.mainRoundEnd}`;
});

/** 顶部时间轴的三段（窗口 + 状态色） */
const flowSteps = computed(() => [
    {
        no: '①',
        name: '路由签到主轮',
        window: bootInfo.value?.enabled ? bootWindowText.value : '已关',
        note: '全天错峰签，23:30 封顶',
        cls: `is-${bootChip.value.cls}`,
        title: bootChip.value.title
    },
    {
        no: '②',
        name: '网关定时签到',
        window: gatewayWindowText.value,
        note: '已由 Router 自动停用',
        cls: `is-${gatewayChip.value.cls}`,
        title: gatewayChip.value.title
    },
    {
        no: '③',
        name: '路由复检',
        window: status.value?.startTime ? `${status.value.startTime} 起` : '等网关时间',
        note: '捡漏，失败自动重试',
        cls: `is-${makeupChip.value.cls}`,
        title: makeupChip.value.title
    }
]);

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
    <div class="account-page makeup-page">
        <div class="acct-toolbar makeup-toolbar">
            <span class="muted-text acct-toolbar-note">
                Router 全包签到：主轮全天错峰 → 复检捡漏；网关主轮与补签轮由 Router 自动停用
            </span>
            <div class="acct-toolbar-actions">
                <span class="refresh-note">每 10 秒刷新 · {{ fmtClock(Date.now()) }}</span>
                <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                <button class="btn small" :disabled="running" @click="runNow">
                    {{ running ? '签到进行中…' : '立即签到' }}
                </button>
                <button class="btn small primary" :disabled="saving" @click="save">
                    {{ saving ? '保存中…' : '保存' }}
                </button>
            </div>
        </div>

        <div v-if="error" class="plan-notice danger">{{ error }}</div>
        <div v-else-if="notice" class="plan-notice">{{ notice }}</div>
        <div v-if="savedAt" class="plan-notice">已保存 {{ fmtClock(savedAt) }}，立即生效</div>

        <!-- 时间轴：一天三段，一眼看清接力关系 -->
        <section class="makeup-hero">
            <div class="makeup-hero-head">
                <div>
                    <div class="makeup-hero-kicker">今日时间轴</div>
                    <div class="makeup-hero-title">Router 全包签到，网关自动任务已停</div>
                </div>
                <div class="makeup-hero-switch">
                    <div>
                        <div class="makeup-hero-switch-label">Router 自动签到</div>
                        <div class="makeup-hero-switch-sub">管住 ① 主轮与 ③ 复检；关掉只留手动</div>
                    </div>
                    <NSwitch v-if="form" v-model:value="form.enabled" :disabled="saving" />
                </div>
            </div>
            <div class="makeup-timeline">
                <template v-for="(step, index) in flowSteps" :key="step.no">
                    <div class="makeup-tl-step" :class="step.cls" :title="step.title">
                        <div class="makeup-tl-top">
                            <span class="makeup-tl-no">{{ step.no }}</span>
                            <span class="makeup-tl-name">{{ step.name }}</span>
                        </div>
                        <div class="makeup-tl-time">{{ step.window }}</div>
                        <div class="makeup-tl-note">{{ step.note }}</div>
                    </div>
                    <span v-if="index < flowSteps.length - 1" class="makeup-tl-arrow">→</span>
                </template>
            </div>
        </section>

        <!-- 三段流程卡：左侧序号轴串起来，每段只放自己的参数 -->
        <div class="makeup-stages">
            <!-- ① 路由签到主轮 -->
            <section class="makeup-stage" data-tone="accent">
                <div class="makeup-axis">
                    <span class="makeup-axis-no">①</span>
                    <span class="makeup-axis-line"></span>
                </div>
                <div class="makeup-stage-body">
                    <header class="makeup-stage-head">
                        <div>
                            <div class="makeup-stage-title">路由签到主轮</div>
                            <div class="makeup-stage-sub">从起点起全天错峰签到，23:30 封顶 —— 网关的自动签到已由 Router 停掉，签到全归这里</div>
                        </div>
                        <span class="chip status" :class="bootChip.cls" :title="bootChip.title">
                            <i class="chip-dot"></i>{{ bootChip.text }}
                        </span>
                    </header>
                    <div v-if="form" class="makeup-fields">
                        <div class="makeup-field makeup-field-check">
                            <NSwitch v-model:value="form.boot.enabled" :disabled="saving" />
                            <span>启用本段</span>
                        </div>
                        <div class="makeup-field">
                            <label>每天起点</label>
                            <input v-model="form.boot.startTime" class="makeup-input" placeholder="08:00" />
                        </div>
                        <div class="makeup-field makeup-field-readonly">
                            <label>执行窗口</label>
                            <span class="makeup-readonly">{{ bootWindowText }}</span>
                        </div>
                        <p class="makeup-line-hint">
                            同渠道两个号按错峰间隔排队，全天排到 23:30；排不下的号留给次日。每个号只在渠道生效时刻之后才签
                        </p>
                    </div>
                </div>
            </section>

            <!-- ② 网关定时签到（只读） -->
            <section class="makeup-stage" data-tone="muted">
                <div class="makeup-axis">
                    <span class="makeup-axis-no">②</span>
                    <span class="makeup-axis-line"></span>
                </div>
                <div class="makeup-stage-body">
                    <header class="makeup-stage-head">
                        <div>
                            <div class="makeup-stage-title">网关定时签到 <span class="makeup-readonly-tag">只读</span></div>
                            <div class="makeup-stage-sub">Router 已自动停掉网关的签到条目（主轮 + 补签轮），这里只展示原窗口作参考</div>
                        </div>
                        <span class="chip status" :class="gatewayWindowChip.cls" :title="gatewayWindowChip.title">
                            <i class="chip-dot"></i>{{ gatewayWindowChip.text }}
                        </span>
                    </header>
                    <div class="makeup-fields">
                        <div class="makeup-field makeup-field-readonly">
                            <label>原主轮窗口</label>
                            <span class="makeup-readonly">{{ gatewayWindowText }}</span>
                        </div>
                        <p class="makeup-line-hint">条目已停用（enabled=false、retryTime 置空）；Router 每 5 分钟巡检，发现被重新打开会自动再停</p>
                    </div>
                </div>
            </section>

            <!-- ③ 路由复检（含网关签到守卫） -->
            <section class="makeup-stage" data-tone="accent">
                <div class="makeup-axis">
                    <span class="makeup-axis-no">③</span>
                    <span class="makeup-axis-line is-tail"></span>
                </div>
                <div class="makeup-stage-body">
                    <header class="makeup-stage-head">
                        <div>
                            <div class="makeup-stage-title">路由复检</div>
                            <div class="makeup-stage-sub">网关主轮窗口结束后 30 分钟起，只捡当天还没签上的号；失败自动重试</div>
                        </div>
                        <span class="chip status" :class="makeupChip.cls" :title="makeupChip.title">
                            <i class="chip-dot"></i>{{ makeupChip.text }}
                        </span>
                    </header>
                    <div v-if="form" class="makeup-fields">
                        <div class="makeup-field makeup-field-readonly">
                            <label>开始时刻</label>
                            <span class="makeup-readonly">{{ status?.startTime || '等待网关时间' }}</span>
                        </div>
                        <div class="makeup-field">
                            <label>失败重试次数</label>
                            <NInputNumber v-model:value="form.maxAttempts" :min="0" :max="5" :step="1" size="small" />
                        </div>
                        <div class="makeup-field">
                            <label>重试等待（分钟）</label>
                            <NInputNumber v-model:value="form.retryGapMin" :min="1" :max="120" :step="5" size="small" />
                        </div>
                        <p class="makeup-line-hint">
                            开始时刻 = 网关原主轮 {{ status?.mainRoundEnd || '—' }} 结束 + 30 分钟；重试等待实际会再对齐同渠道间隔，取两者较晚
                        </p>
                    </div>
                </div>
            </section>

            <!-- ③ 的守卫：网关补签轮必须关（否则网关会在主轮结束后同秒批量补，触发风控） -->
            <section class="makeup-stage" data-tone="guard">
                <div class="makeup-axis">
                    <span class="makeup-axis-no">!</span>
                    <span class="makeup-axis-line is-tail"></span>
                </div>
                <div class="makeup-stage-body">
                    <header class="makeup-stage-head">
                        <div>
                            <div class="makeup-stage-title">网关自动签到守卫 <span class="makeup-readonly-tag">自动停用</span></div>
                            <div class="makeup-stage-sub">Router 自动停用网关的主轮与补签轮，并每 5 分钟巡检；发现被重新打开会再次停用</div>
                        </div>
                        <span class="chip status" :class="gatewayChip.cls" :title="gatewayChip.title">
                            <i class="chip-dot"></i>{{ gatewayChip.text }}
                        </span>
                    </header>
                    <div class="makeup-fields">
                        <div class="makeup-field makeup-field-grow">
                            <label>补签轮</label>
                            <span class="makeup-readonly">
                                <template v-if="!gateway">读取中…</template>
                                <template v-else-if="!gateway.ok">网关不可达：{{ gateway.error || '网关没起或 Key 不对' }}</template>
                                <template v-else-if="gateway.entries.length === 0">网关没有签到条目</template>
                                <template v-else>
                                    <template v-for="(entry, index) in gateway.entries" :key="entry.id">
                                        <template v-if="index > 0"> · </template>
                                        {{ entry.displayLabel || entry.time }}（{{ entry.providerCount }} 家）{{ entry.enabled === false && !entry.retryOpen ? '已停用' : (entry.retryOpen ? `补签 ${entry.retryTime}` : '补签已关') }}
                                    </template>
                                </template>
                            </span>
                        </div>
                        <p v-if="gatewayOpenCount > 0" class="makeup-line-hint danger-text">
                            网关签到条目还没停用（5 分钟内自动再停一次）；也可去网关签到中心手动关
                        </p>
                        <p v-else class="makeup-line-hint">网关签到条目已全部停用 = 网关不自己签，签到全部由 ① 路由主轮 + ③ 复检执行</p>
                    </div>
                </div>
            </section>
        </div>

        <!-- ①③ 共用错峰参数 -->
        <section class="makeup-shared">
            <div class="makeup-shared-head">
                <span class="makeup-shared-badge">共用</span>
                <div>
                    <div class="makeup-stage-title">错峰参数</div>
                    <div class="makeup-stage-sub">① 主轮与 ③ 复检共用；同渠道间隔是防风控的关键，半小时起步</div>
                </div>
            </div>
            <div v-if="form" class="makeup-fields">
                <div class="makeup-field">
                    <label>同渠道间隔（分钟）</label>
                    <div class="makeup-range">
                        <NInputNumber v-model:value="sameChannelGapMin" :min="1" :max="720" :step="5" size="small" />
                        <span class="makeup-range-sep">~</span>
                        <NInputNumber v-model:value="sameChannelGapMax" :min="1" :max="720" :step="5" size="small" />
                    </div>
                    <p class="makeup-convert">{{ fmtSecondsHuman((sameChannelGapMin ?? 0) * 60) || '—' }} ~ {{ fmtSecondsHuman((sameChannelGapMax ?? 0) * 60) || '—' }}</p>
                </div>
                <div class="makeup-field">
                    <label>跨渠道间隔（秒）</label>
                    <div class="makeup-range">
                        <NInputNumber v-model:value="form.gapSecMin" :min="0" :max="600" :step="5" size="small" />
                        <span class="makeup-range-sep">~</span>
                        <NInputNumber v-model:value="form.gapSecMax" :min="0" :max="600" :step="5" size="small" />
                    </div>
                    <p class="makeup-convert">{{ fmtSecondsHuman(form.gapSecMin) || '—' }} ~ {{ fmtSecondsHuman(form.gapSecMax) || '—' }}</p>
                </div>
                <p class="makeup-line-hint">同一渠道的两个号按「每渠道各自记上次时刻」排队；不同渠道互相看不见，背靠背即可</p>
            </div>
        </section>

        <!-- 今日进度 -->
        <section class="makeup-progress">
            <div class="makeup-progress-head">
                <div>
                    <div class="makeup-stage-title">今天的签到</div>
                    <div class="makeup-stage-sub">
                        <template v-if="today && today.date">{{ today.date }}<template v-if="today.finishedAt"> · 完成 {{ fmtClock(today.finishedAt) }}</template></template>
                        <template v-else>今天还没跑过</template>
                    </div>
                </div>
                <div class="makeup-progress-chips">
                    <span class="chip status info"><i class="chip-dot"></i>共 {{ counts.total }}</span>
                    <span class="chip status ok"><i class="chip-dot"></i>已签 {{ counts.done }}</span>
                    <span class="chip status warn"><i class="chip-dot"></i>待补 {{ counts.pending }}</span>
                    <span class="chip status danger"><i class="chip-dot"></i>失败 {{ counts.failed }}</span>
                </div>
            </div>
            <div v-if="status?.lastError" class="plan-notice danger">上轮出错：{{ status.lastError }}</div>
            <div class="makeup-progress-note">
                ① 主轮 {{ today?.roundCounts?.boot?.done ?? 0 }}/{{ today?.roundCounts?.boot?.total ?? 0 }} ·
                ③ 补签 {{ today?.roundCounts?.makeup?.done ?? 0 }}/{{ today?.roundCounts?.makeup?.total ?? 0 }} ·
                逐号明细去「每日补签日志」页看
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 页头 ─────────────────────────────────────────────── */
.makeup-page {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.makeup-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}

/* ── 时间轴 hero ──────────────────────────────────────── */
.makeup-hero {
    padding: 16px 18px 18px;
    border-radius: 14px;
    border: 1px solid #dfe4f5;
    background: linear-gradient(135deg, #f7f8ff 0%, #fdfdff 55%, #f4f7ff 100%);
    box-shadow: 0 1px 2px rgba(16, 24, 40, 0.04);
}

.makeup-hero-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    margin-bottom: 14px;
}

.makeup-hero-kicker {
    font-size: 11px;
    letter-spacing: 0.08em;
    color: #6d76a8;
    font-weight: 600;
}

.makeup-hero-title {
    margin-top: 3px;
    font-size: 15px;
    font-weight: 700;
    color: #232a4d;
}

.makeup-hero-switch {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 8px 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.75);
    border: 1px solid #e2e6f7;
}

.makeup-hero-switch-label {
    font-size: 12.5px;
    font-weight: 600;
    color: #232a4d;
}

.makeup-hero-switch-sub {
    font-size: 11px;
    color: #7c84ad;
    margin-top: 2px;
}

.makeup-timeline {
    display: flex;
    align-items: stretch;
    gap: 10px;
}

.makeup-tl-step {
    flex: 1;
    min-width: 0;
    padding: 10px 14px;
    border-radius: 12px;
    background: #fff;
    border: 1px solid #e5e8f5;
    border-top: 3px solid #c7cff0;
    box-shadow: 0 1px 2px rgba(16, 24, 40, 0.03);
}

.makeup-tl-step.is-ok { border-top-color: var(--ok); }
.makeup-tl-step.is-warn { border-top-color: var(--warn); }
.makeup-tl-step.is-danger { border-top-color: var(--danger); }
.makeup-tl-step.is-info { border-top-color: var(--primary-color, #4f46e5); }
.makeup-tl-step.is-muted { border-top-color: #cbd5e1; }

.makeup-tl-top {
    display: flex;
    align-items: baseline;
    gap: 7px;
}

.makeup-tl-no {
    font-size: 15px;
    font-weight: 800;
    color: #4f46e5;
}

.makeup-tl-name {
    font-size: 13px;
    font-weight: 700;
    color: #232a4d;
}

.makeup-tl-time {
    margin-top: 6px;
    font-size: 15px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    color: #1f2937;
}

.makeup-tl-note {
    margin-top: 3px;
    font-size: 11.5px;
    color: #7c84ad;
}

.makeup-tl-arrow {
    align-self: center;
    color: #9aa3c7;
    font-size: 15px;
    flex: 0 0 auto;
}

/* ── 三段流程卡（左序号轴） ───────────────────────────── */
.makeup-stages {
    display: flex;
    flex-direction: column;
}

.makeup-stage {
    display: flex;
    gap: 12px;
}

.makeup-axis {
    flex: 0 0 30px;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding-top: 16px;
}

.makeup-axis-no {
    width: 28px;
    height: 28px;
    border-radius: 999px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 13px;
    font-weight: 800;
    color: #fff;
    background: #4f46e5;
    flex: 0 0 auto;
}

.makeup-stage[data-tone="muted"] .makeup-axis-no {
    background: #94a3b8;
}

.makeup-axis-line {
    flex: 1;
    width: 2px;
    margin-top: 6px;
    border-radius: 2px;
    background: #dde2f3;
}

.makeup-axis-line.is-tail {
    background: transparent;
}

.makeup-stage-body {
    flex: 1;
    min-width: 0;
    margin-bottom: 12px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--panel);
    box-shadow: var(--shadow);
    overflow: hidden;
}

.makeup-stage[data-tone="accent"] .makeup-stage-body {
    border-left: 3px solid #818cf8;
}

.makeup-stage[data-tone="muted"] .makeup-stage-body {
    border-left: 3px solid #cbd5e1;
    background: #fbfcfe;
}

.makeup-stage[data-tone="guard"] .makeup-axis-no {
    background: #f59e0b;
}

.makeup-stage[data-tone="guard"] .makeup-stage-body {
    border-left: 3px solid #fbbf24;
    background: #fffdf7;
}

.makeup-stage-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px 8px;
}

.makeup-stage-title {
    font-size: 13.5px;
    font-weight: 700;
    color: var(--text-primary, #1f2937);
    display: flex;
    align-items: center;
    gap: 8px;
}

.makeup-stage-sub {
    margin-top: 3px;
    font-size: 11.5px;
    color: var(--text-muted, #6b7280);
    line-height: 1.45;
}

.makeup-readonly-tag {
    font-size: 10px;
    font-weight: 600;
    color: #64748b;
    background: #eef2f7;
    border-radius: 99px;
    padding: 1px 7px;
}

/* 字段行：紧凑定宽，不再拉满整行 */
.makeup-fields {
    display: flex;
    align-items: flex-end;
    flex-wrap: wrap;
    gap: 14px 22px;
    padding: 4px 16px 14px;
}

.makeup-field {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 5px;
}

.makeup-field label {
    font-size: 11.5px;
    font-weight: 500;
    color: var(--text-muted, #6b7280);
}

.makeup-field :deep(.n-input-number) {
    width: 140px;
}

.makeup-field-check {
    flex-direction: row;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-primary, #1f2937);
    padding-bottom: 4px;
}

.makeup-field-readonly {
    min-width: 0;
}

.makeup-field-grow {
    flex: 1;
}

.makeup-readonly {
    display: inline-block;
    padding: 4px 10px;
    border-radius: 6px;
    background: var(--fill-muted, #f3f4f6);
    font-size: 12.5px;
    font-variant-numeric: tabular-nums;
    color: var(--text-primary, #1f2937);
}

.makeup-line-hint {
    flex-basis: 100%;
    margin: 0;
    font-size: 11.5px;
    color: var(--text-muted, #9ca3af);
    line-height: 1.5;
}

.danger-text {
    color: var(--danger);
}

.makeup-input {
    width: 110px;
    padding: 4px 9px;
    border: 1px solid var(--border-color, #d1d5db);
    border-radius: 6px;
    font-size: 12.5px;
    font-variant-numeric: tabular-nums;
}

.makeup-range {
    display: flex;
    align-items: center;
    gap: 6px;
}

.makeup-range :deep(.n-input-number) {
    width: 110px;
}

.makeup-range-sep {
    color: var(--text-muted, #9ca3af);
    font-size: 12px;
}

.makeup-convert {
    margin: 0;
    font-size: 11px;
    color: var(--primary-color, #4f46e5);
    font-variant-numeric: tabular-nums;
}

/* ── 共用参数 ─────────────────────────────────────────── */
.makeup-shared {
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--panel);
    box-shadow: var(--shadow);
    padding-top: 12px;
}

.makeup-shared-head {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 0 16px 4px;
}

.makeup-shared-badge {
    flex: 0 0 auto;
    font-size: 10.5px;
    font-weight: 700;
    color: #4f46e5;
    background: #eef0ff;
    border-radius: 99px;
    padding: 2px 9px;
    margin-top: 1px;
}

/* ── 今日进度 ─────────────────────────────────────────── */
.makeup-progress {
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--panel);
    box-shadow: var(--shadow);
    padding: 12px 16px 14px;
}

.makeup-progress-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}

.makeup-progress-chips {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
}

.makeup-progress-note {
    margin-top: 10px;
    font-size: 11.5px;
    color: var(--text-muted, #6b7280);
}
</style>
