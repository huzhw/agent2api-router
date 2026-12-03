<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInputNumber, NSwitch } from 'naive-ui';
import {
    fetchCheckinCenter,
    fetchMakeupStatus,
    runMakeupNow,
    saveMakeupConfig,
    fetchGatewayCheckinSwitch
} from '../api.js';
import { fmtClock, fmtSecondsHuman } from '../format.js';

/**
 * 每日签到页：签到全部由 Router 自己执行，网关的自动签到已被停用。
 *
 * 页面按「谁在签」组织，而不是按时间先后排接力：
 *   - 一条 24 小时时间尺画清三段的时间关系（主轮 / 网关原窗口参考 / 复检），
 *     主轮与复检在尾段是重叠的，不画箭头；
 *   - 两张卡管可改的东西：① 主轮开关与起点、③ 复检只读时刻；
 *   - 一张「共用参数」卡管两轮共用的间隔与重试；
 *   - 网关降级成一条窄说明条（它已不在链路里），点开才看条目明细；
 *   - 今日进度同时给两个口径：Router 经手多少、网关侧今天签了多少。
 *
 * 同渠道间隔按分钟输入（存库仍是秒），输入框旁实时换算成人话。
 */
const REFRESH_MS = 10000;
/** 一天分钟数：时间尺按它换算百分比 */
const DAY_MINUTES = 24 * 60;
/** 主轮排期封顶时刻（后端 checkinMakeup 的 DAY_LIMIT_MINUTES 同值） */
const BOOT_END_TIME = '23:30';

const loading = ref(false);
const saving = ref(false);
const error = ref('');
const notice = ref('');
const status = ref(null);
const form = ref(null);
const revision = ref(null);
/** 网关签到条目读数：{ ok, error, entries[], autoStop }；没读到为 null */
const gateway = ref(null);
/** 网关签到中心读数：{ data: { todayDone, todayEligible, providers } }；没读到为 null */
const center = ref(null);
/** 网关明细是否展开 */
const gatewayDetailOpen = ref(false);
/** 页面自己的时钟：时间尺上的「现在」竖线用，每次拉数据顺带更新 */
const nowMs = ref(Date.now());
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
        nowMs.value = Date.now();
        if (!form.value) {
            applyConfig(payload?.config);
        }
        // 版本号每次都刷新：签到保存与其它配置页同一套乐观锁。
        // 首次装载也必须有值 —— 传 null 会跳过版本比对，整份覆盖别人的修改且无 409
        revision.value = payload?.db?.revision ?? null;
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
    // 网关的两份读数单独拉：它们挂了不该把本服务状态一起拖成错误
    await pullGateway(false);
    await pullCenter();
}

/**
 * 拉网关签到条目（只读）。force=true 跳过后端 30 秒缓存（手动刷新用）。
 * 读失败只记在 gateway.error 上，页面显示「网关不可达」，不影响别的卡片。
 */
async function pullGateway(force) {
    try {
        gateway.value = await fetchGatewayCheckinSwitch(force);
    } catch (e) {
        gateway.value = { ok: false, error: e.message || String(e), entries: [] };
    }
}

/**
 * 拉网关签到中心（只读）：拿「网关侧今天签了多少 / 应签多少」，
 * 与 Router 自己经手的条数并排显示，两个口径各自说清来源。
 */
async function pullCenter() {
    try {
        center.value = await fetchCheckinCenter(false);
    } catch (e) {
        center.value = { ok: false, error: e.message || String(e), data: null };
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

/* ── 时间尺 ────────────────────────────────────────────── */

/** `HH:MM` → 当天分钟数；非法返回 null。 */
function hmToMinutes(text) {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(text ?? '').trim());
    if (!match) {
        return null;
    }
    return Number(match[1]) * 60 + Number(match[2]);
}

/** 北京时间此刻的当天分钟数（与后端同口径，不依赖浏览器时区）。 */
function beijingMinutes(ms) {
    const shifted = new Date(Number(ms) + 8 * 60 * 60 * 1000);
    return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

/** 分钟数 → 百分比位置。 */
function pct(minutes) {
    return Math.min(100, Math.max(0, (minutes / DAY_MINUTES) * 100));
}

/** ① 主轮：起点 → 23:30 */
const bootInfo = computed(() => status.value?.boot ?? null);
const bootBar = computed(() => {
    const start = hmToMinutes(bootInfo.value?.startTime);
    const end = hmToMinutes(BOOT_END_TIME);
    if (start === null || end === null || end <= start) {
        return null;
    }
    return { left: pct(start), width: pct(end) - pct(start) };
});

/** ② 网关原窗口：只作参考，已停用 */
const gatewayBar = computed(() => {
    const start = hmToMinutes(status.value?.mainRoundStart);
    const end = hmToMinutes(status.value?.mainRoundEnd);
    if (start === null || end === null || end <= start) {
        return null;
    }
    return { left: pct(start), width: pct(end) - pct(start) };
});

/**
 * ③ 复检：网关窗口结束后 30 分钟起，一直捡到 23:30。
 * 起点跨天（网关窗口收在 23:00 之后，如 23:10 + 30 → 23:40 仍在今天，23:50 + 30 → 次日 00:20）
 * 时画在右端并标「次日」，不假装今天就开始；起点已过 23:30 也按右端收窄画，不留负宽度。
 */
const makeupBar = computed(() => {
    const start = hmToMinutes(status.value?.startTime);
    const gatewayEnd = hmToMinutes(status.value?.mainRoundEnd);
    if (start === null) {
        return null;
    }
    if (gatewayEnd !== null && start < gatewayEnd) {
        return { left: 98, width: 2, wrapped: true, label: `次日 ${status.value.startTime}` };
    }
    const end = hmToMinutes(BOOT_END_TIME);
    if (end === null || end <= start) {
        return { left: 98, width: 2, wrapped: true, label: status.value.startTime };
    }
    return { left: pct(start), width: pct(end) - pct(start), wrapped: false, label: status.value.startTime };
});

/** 「现在」竖线位置 */
const nowPct = computed(() => pct(beijingMinutes(nowMs.value)));

/** 时间尺刻度 */
const rulerTicks = [0, 6, 12, 18, 24].map(hour => ({ label: `${String(hour).padStart(2, '0')}:00`, left: pct(hour * 60) }));

/* ── 状态徽章 ──────────────────────────────────────────── */

/** ① 主轮：跑没跑、跑完没、开没开 */
const bootChip = computed(() => {
    const info = bootInfo.value;
    if (!info?.enabled) {
        return { cls: 'muted', text: '已关', title: '签到主轮关着，只剩复检轮捡漏' };
    }
    if (info.finished) {
        return { cls: 'ok', text: '今天已跑完', title: '今天的签到主轮已完成，剩下的号交给复检轮' };
    }
    // 正在跑只看 running + 当前轮名：started 只表示今天开始过，中断后不能当成「执行中」；
    // 也别在复检轮跑着的时候把主轮显示成「正在签」
    if (running.value && today.value?.trigger === 'boot') {
        return { cls: 'info', text: '正在签', title: '正在逐号错峰签到，进度见页面底部' };
    }
    if (info.started) {
        return { cls: 'warn', text: '中断待续', title: '今天开始过但没跑完，下一分钟自动续跑剩下的号' };
    }
    return { cls: 'info', text: '待执行', title: `每天 ${info.startTime} 起排期，最晚排到 ${BOOT_END_TIME}` };
});

/** ③ 复检：开始时刻读不到就不自动跑 */
const makeupChip = computed(() => {
    if (!status.value?.startTime) {
        return { cls: 'warn', text: '等网关时间', title: '读不到网关签到窗口，复检轮不自动跑' };
    }
    const info = status.value?.makeup;
    if (info?.finished) {
        return { cls: 'ok', text: '今天已跑完', title: '复检轮今天已完成' };
    }
    if (running.value && today.value?.trigger === 'makeup') {
        return { cls: 'info', text: '正在签', title: '复检轮正在逐号捡漏' };
    }
    if (info?.started) {
        return { cls: 'warn', text: '中断待续', title: '今天开始过但没跑完，下一分钟自动续跑' };
    }
    return { cls: 'info', text: '待执行', title: `每天 ${status.value.startTime} 起捡漏，逐号错峰` };
});

/** 网关仍开着的自动任务数（主轮启用 或 补签轮有值） */
const gatewayOpenCount = computed(() => {
    const entries = gateway.value?.entries ?? [];
    return entries.filter(entry => entry.enabled !== false || entry.retryOpen).length;
});

/** 网关守卫状态：这条是页面上唯一讲「网关已停用」的地方 */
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
    return { cls: 'ok', text: '已停用', title: '网关主轮与补签轮均已停用，签到全部由 Router 执行' };
});

/** 网关主轮窗口文本 */
const gatewayWindowText = computed(() => {
    if (!status.value?.mainRoundStart || !status.value?.mainRoundEnd) {
        return '等待网关时间';
    }
    return `${status.value.mainRoundStart} – ${status.value.mainRoundEnd}`;
});

/* ── 今日进度：两个口径 ────────────────────────────────── */

/** 网关侧：今天签了多少 / 应签多少（网关自己算的口径） */
const gatewayToday = computed(() => {
    const data = center.value?.data;
    if (!data) {
        return null;
    }
    return { done: Number(data.todayDone ?? 0), total: Number(data.todayEligible ?? 0) };
});

/** Router 经手的号里，还有多少没落定（待签 + 失败） */
const routerUnsettled = computed(() => counts.value.pending + counts.value.failed);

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
                签到的执行者只有 Router 自己；网关的定时签到条目已停用，只留窗口作参考
            </span>
            <div class="acct-toolbar-actions">
                <span class="refresh-note">每 10 秒刷新 · {{ fmtClock(nowMs) }}</span>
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

        <!-- 时间尺：一条 24 小时的尺，三段叠在同一把尺上，谁跟谁重叠一眼可见 -->
        <section class="makeup-hero">
            <div class="makeup-hero-head">
                <div>
                    <div class="makeup-hero-kicker">今日时间轴</div>
                    <div class="makeup-hero-title">主轮排期在前，复检在网关窗口之后捡漏</div>
                </div>
                <div class="makeup-hero-switch">
                    <div>
                        <div class="makeup-hero-switch-label">Router 自动签到</div>
                        <div class="makeup-hero-switch-sub">管住主轮与复检；关掉只留手动</div>
                    </div>
                    <NSwitch v-if="form" v-model:value="form.enabled" :disabled="saving" />
                </div>
            </div>

            <div class="makeup-scale is-ruler">
                <div class="makeup-scale-label"></div>
                <div class="makeup-scale-track">
                    <span
                        v-for="tick in rulerTicks"
                        :key="tick.label"
                        class="makeup-scale-tick"
                        :style="{ left: `${tick.left}%` }"
                    >{{ tick.label }}</span>
                </div>
            </div>

            <!-- ① 主轮 -->
            <div class="makeup-scale">
                <div class="makeup-scale-label">
                    <span class="makeup-scale-no">①</span>路由主轮
                </div>
                <div class="makeup-scale-track">
                    <div
                        v-if="bootBar"
                        class="makeup-bar is-boot"
                        :style="{ left: `${bootBar.left}%`, width: `${bootBar.width}%` }"
                        :title="`${bootInfo?.startTime} 起排期，最晚排到 ${BOOT_END_TIME}`"
                    >
                        <span class="makeup-bar-text">{{ bootInfo?.startTime }} → {{ BOOT_END_TIME }}</span>
                    </div>
                    <span v-else class="makeup-bar-empty">起点未设置</span>
                </div>
            </div>

            <!-- ② 网关原窗口（已停用，只作参考） -->
            <div class="makeup-scale">
                <div class="makeup-scale-label">
                    <span class="makeup-scale-no is-muted">②</span>网关原窗口
                </div>
                <div class="makeup-scale-track">
                    <div
                        v-if="gatewayBar"
                        class="makeup-bar is-gateway"
                        :style="{ left: `${gatewayBar.left}%`, width: `${gatewayBar.width}%` }"
                        title="网关自己的定时签到窗口；条目已被 Router 停用，这里只作参考"
                    >
                        <span class="makeup-bar-text">{{ gatewayWindowText }}</span>
                    </div>
                    <span v-else class="makeup-bar-empty">等待网关时间</span>
                </div>
            </div>

            <!-- ③ 复检 -->
            <div class="makeup-scale">
                <div class="makeup-scale-label">
                    <span class="makeup-scale-no">③</span>路由复检
                </div>
                <div class="makeup-scale-track">
                    <div
                        v-if="makeupBar"
                        class="makeup-bar is-makeup"
                        :class="{ 'is-wrapped': makeupBar.wrapped }"
                        :style="{ left: `${makeupBar.left}%`, width: `${makeupBar.width}%` }"
                        :title="makeupBar.wrapped ? `网关窗口收在次日，${status.startTime} 起捡漏` : `${status.startTime} 起捡漏到 ${BOOT_END_TIME}`"
                    >
                        <span class="makeup-bar-text">{{ makeupBar.label }} → {{ BOOT_END_TIME }}</span>
                    </div>
                    <span v-else class="makeup-bar-empty">等待网关时间</span>
                </div>
            </div>

            <!-- 现在 -->
            <div class="makeup-scale">
                <div class="makeup-scale-label">
                    <span class="makeup-scale-no is-now">●</span>现在
                </div>
                <div class="makeup-scale-track">
                    <span class="makeup-now-line" :style="{ left: `${nowPct}%` }"></span>
                </div>
            </div>

            <div class="makeup-legend">
                <span><i class="makeup-legend-swatch is-boot"></i>主轮排期</span>
                <span><i class="makeup-legend-swatch is-gateway"></i>网关原窗口（已停用）</span>
                <span><i class="makeup-legend-swatch is-makeup"></i>复检捡漏</span>
                <span class="makeup-legend-note">主轮与复检在尾段重叠：主轮排不下的号，复检接着捡</span>
            </div>
        </section>

        <div class="makeup-cards">
            <!-- ① 路由签到主轮 -->
            <section class="makeup-card">
                <header class="makeup-card-head">
                    <div>
                        <div class="makeup-card-title"><span class="makeup-card-no">①</span>路由签到主轮</div>
                        <div class="makeup-card-sub">
                            每天从起点排一次期，同渠道两个号按错峰间隔排队，最晚排到 {{ BOOT_END_TIME }}；
                            排不下的号留给复检轮与次日。每个号只在渠道生效时刻之后才签
                        </div>
                    </div>
                    <span class="chip status" :class="bootChip.cls" :title="bootChip.title">
                        <i class="chip-dot"></i>{{ bootChip.text }}
                    </span>
                </header>
                <div v-if="form" class="makeup-fields">
                    <div class="makeup-field makeup-field-check">
                        <NSwitch v-model:value="form.boot.enabled" :disabled="saving" />
                        <span>启用主轮</span>
                    </div>
                    <div class="makeup-field">
                        <label>每天起点</label>
                        <input v-model="form.boot.startTime" class="makeup-input" placeholder="08:00" />
                    </div>
                    <div class="makeup-field makeup-field-readonly">
                        <label>排期上限</label>
                        <span class="makeup-readonly">{{ BOOT_END_TIME }}</span>
                    </div>
                </div>
            </section>

            <!-- ③ 路由复检 -->
            <section class="makeup-card">
                <header class="makeup-card-head">
                    <div>
                        <div class="makeup-card-title"><span class="makeup-card-no">③</span>路由复检</div>
                        <div class="makeup-card-sub">
                            网关原窗口结束 30 分钟后起跑，只捡当天还没签上的号；重试按下方共用参数
                        </div>
                    </div>
                    <span class="chip status" :class="makeupChip.cls" :title="makeupChip.title">
                        <i class="chip-dot"></i>{{ makeupChip.text }}
                    </span>
                </header>
                <div class="makeup-fields">
                    <div class="makeup-field makeup-field-readonly">
                        <label>开始时刻</label>
                        <span class="makeup-readonly">{{ status?.startTime || '等待网关时间' }}</span>
                    </div>
                    <div class="makeup-field makeup-field-readonly">
                        <label>推导方式</label>
                        <span class="makeup-readonly">网关原窗口 {{ status?.mainRoundEnd || '—' }} 结束 + 30 分钟</span>
                    </div>
                </div>
            </section>
        </div>

        <!-- 两轮共用参数 -->
        <section class="makeup-card">
            <header class="makeup-card-head">
                <div>
                    <div class="makeup-card-title"><span class="makeup-badge">共用</span>错峰与重试</div>
                    <div class="makeup-card-sub">主轮与复检都读这一份：同渠道间隔是防风控的关键，半小时起步</div>
                </div>
            </header>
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
                <div class="makeup-field">
                    <label>每个号重试次数</label>
                    <NInputNumber v-model:value="form.maxAttempts" :min="0" :max="5" :step="1" size="small" />
                    <p class="makeup-convert">0 = 失败不重试</p>
                </div>
                <div class="makeup-field">
                    <label>重试等待（分钟）</label>
                    <NInputNumber v-model:value="form.retryGapMin" :min="1" :max="120" :step="5" size="small" />
                    <p class="makeup-convert">实际取它和同渠道间隔里较晚的那个</p>
                </div>
                <p class="makeup-line-hint">
                    同一渠道的两个号按「每渠道各自记上次时刻」排队；不同渠道互相看不见，背靠背即可
                </p>
            </div>
        </section>

        <!-- 网关：已不在链路里，压成一条 -->
        <section class="makeup-gateway">
            <div class="makeup-gateway-row">
                <span class="chip status" :class="gatewayChip.cls" :title="gatewayChip.title">
                    <i class="chip-dot"></i>{{ gatewayChip.text }}
                </span>
                <span class="makeup-gateway-text">
                    网关的定时签到已被 Router 停掉（主轮关、补签轮置空），每 5 分钟巡检一次，被重新打开会自动再停
                </span>
                <button class="makeup-link" type="button" @click="gatewayDetailOpen = !gatewayDetailOpen">
                    {{ gatewayDetailOpen ? '收起条目' : '查看条目' }}
                </button>
            </div>
            <div v-if="gatewayDetailOpen" class="makeup-gateway-detail">
                <template v-if="!gateway">读取中…</template>
                <template v-else-if="!gateway.ok">网关不可达：{{ gateway.error || '网关没起或 Key 不对' }}</template>
                <template v-else-if="gateway.entries.length === 0">网关没有签到条目</template>
                <template v-else>
                    <div v-for="entry in gateway.entries" :key="entry.id" class="makeup-gateway-entry">
                        <span class="makeup-gateway-entry-name">{{ entry.displayLabel || entry.time }}</span>
                        <span class="makeup-gateway-entry-meta">
                            {{ entry.providerCount }} 家 · 原窗口 {{ entry.time }}–{{ entry.timeEnd || '—' }}
                        </span>
                        <span class="makeup-gateway-entry-state">
                            {{ entry.enabled === false && !entry.retryOpen ? '已停用' : (entry.retryOpen ? `补签 ${entry.retryTime}` : '补签已关') }}
                        </span>
                    </div>
                </template>
                <p class="makeup-gateway-hint">
                    网关原窗口只被 Router 当参考读：用来算复检起点和每家最早可签时刻
                </p>
            </div>
        </section>

        <!-- 今日进度：两个口径并列 -->
        <section class="makeup-progress">
            <div class="makeup-progress-head">
                <div>
                    <div class="makeup-card-title">今天的签到</div>
                    <div class="makeup-card-sub">
                        <template v-if="today && today.date">{{ today.date }}<template v-if="today.finishedAt"> · 完成 {{ fmtClock(today.finishedAt) }}</template></template>
                        <template v-else>今天还没跑过</template>
                    </div>
                </div>
                <div class="makeup-progress-chips">
                    <span class="chip status info" title="Router 今天排进过计划的账号数（含手动轮）"><i class="chip-dot"></i>经手 {{ counts.total }}</span>
                    <span class="chip status ok" title="其中已经签上的"><i class="chip-dot"></i>签上 {{ counts.done }}</span>
                    <span class="chip status warn" title="还没轮到或等待重试"><i class="chip-dot"></i>待签 {{ counts.pending }}</span>
                    <span class="chip status danger" title="重试用完仍失败"><i class="chip-dot"></i>失败 {{ counts.failed }}</span>
                </div>
            </div>
            <div v-if="status?.lastError" class="plan-notice danger">上轮出错：{{ status.lastError }}</div>
            <div class="makeup-progress-rows">
                <div class="makeup-progress-row">
                    <span class="makeup-progress-key">Router 口径</span>
                    <span class="makeup-progress-val">
                        经手 {{ counts.total }} · 签上 {{ counts.done }} · 未落定 {{ routerUnsettled }}
                    </span>
                    <span class="makeup-progress-note">主轮 {{ today?.roundCounts?.boot?.done ?? 0 }}/{{ today?.roundCounts?.boot?.total ?? 0 }} · 复检 {{ today?.roundCounts?.makeup?.done ?? 0 }}/{{ today?.roundCounts?.makeup?.total ?? 0 }} · 手动 {{ today?.roundCounts?.manual?.done ?? 0 }}/{{ today?.roundCounts?.manual?.total ?? 0 }}</span>
                </div>
                <div class="makeup-progress-row">
                    <span class="makeup-progress-key">网关口径</span>
                    <template v-if="gatewayToday">
                        <span class="makeup-progress-val">已签 {{ gatewayToday.done }} / 应签 {{ gatewayToday.total }}</span>
                        <span class="makeup-progress-note">网关签到中心自己的统计，含 Router 签到与网关此前签的</span>
                    </template>
                    <template v-else>
                        <span class="makeup-progress-val">签到中心没读到</span>
                        <span class="makeup-progress-note">{{ center?.error || '网关没起或 Key 不对' }}</span>
                    </template>
                </div>
            </div>
            <div class="makeup-progress-foot">逐号明细去「每日签到日志」页看</div>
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

/* ── 时间尺 ───────────────────────────────────────────── */
.makeup-hero {
    padding: 16px 18px 14px;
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
    margin-bottom: 12px;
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

/* 一行 = 左侧标签 + 右侧轨道；所有行共用同一套列宽，刻度才对得上 */
.makeup-scale {
    display: grid;
    grid-template-columns: 96px 1fr;
    align-items: center;
    gap: 10px;
    margin-top: 6px;
}

.makeup-scale-label {
    font-size: 11.5px;
    color: #5b648f;
    white-space: nowrap;
    display: flex;
    align-items: center;
    gap: 5px;
}

.makeup-scale-no {
    font-size: 11px;
    font-weight: 700;
    color: #4f46e5;
}

.makeup-scale-no.is-muted {
    color: #94a3b8;
}

.makeup-scale-no.is-now {
    color: #dc2626;
    font-size: 9px;
}

.makeup-scale-track {
    position: relative;
    height: 22px;
    border-radius: 6px;
    background: #eef1fb;
    border: 1px solid #e4e8f7;
}

/* 刻度行：轨道留空，只放刻度文字，给下面几行做参照 */
.makeup-scale.is-ruler {
    margin-top: 14px;
}

.makeup-scale.is-ruler .makeup-scale-track {
    background: none;
    border: none;
    height: 14px;
}

.makeup-scale-tick {
    position: absolute;
    top: 0;
    transform: translateX(-50%);
    font-size: 10px;
    color: #98a0c4;
    font-variant-numeric: tabular-nums;
}

.makeup-scale-tick:first-child {
    transform: translateX(0);
}

/* 最后一格（24:00）贴右端对齐，否则文字会溢出轨道被裁掉 */
.makeup-scale-tick:last-child {
    transform: translateX(-100%);
}

.makeup-bar {
    position: absolute;
    top: 2px;
    bottom: 2px;
    border-radius: 4px;
    display: flex;
    align-items: center;
    padding: 0 6px;
    overflow: hidden;
    min-width: 3px;
}

.makeup-bar-text {
    font-size: 10.5px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.makeup-bar.is-boot {
    background: linear-gradient(90deg, #6366f1, #818cf8);
    color: #fff;
}

.makeup-bar.is-gateway {
    background: repeating-linear-gradient(45deg, #e2e8f0 0 5px, #eef2f7 5px 10px);
    border: 1px dashed #b6c0d4;
    color: #64748b;
}

.makeup-bar.is-makeup {
    background: repeating-linear-gradient(135deg, #c7d2fe 0 5px, #dbe3ff 5px 10px);
    border: 1px solid #a5b4fc;
    color: #3730a3;
}

.makeup-bar.is-wrapped {
    border-radius: 4px;
}

.makeup-bar-empty {
    position: absolute;
    left: 8px;
    top: 3px;
    font-size: 10.5px;
    color: #9aa3c7;
}

.makeup-now-line {
    position: absolute;
    top: -3px;
    bottom: -3px;
    width: 2px;
    margin-left: -1px;
    border-radius: 1px;
    background: #dc2626;
    box-shadow: 0 0 0 1px rgba(220, 38, 38, 0.15);
}

.makeup-legend {
    display: flex;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
    margin-top: 12px;
    padding-top: 10px;
    border-top: 1px dashed #e0e5f5;
    font-size: 11px;
    color: #6b7396;
}

.makeup-legend > span {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}

.makeup-legend-swatch {
    width: 14px;
    height: 8px;
    border-radius: 2px;
    display: inline-block;
}

.makeup-legend-swatch.is-boot {
    background: linear-gradient(90deg, #6366f1, #818cf8);
}

.makeup-legend-swatch.is-gateway {
    background: repeating-linear-gradient(45deg, #e2e8f0 0 4px, #eef2f7 4px 8px);
    border: 1px dashed #b6c0d4;
}

.makeup-legend-swatch.is-makeup {
    background: repeating-linear-gradient(135deg, #c7d2fe 0 4px, #dbe3ff 4px 8px);
    border: 1px solid #a5b4fc;
}

.makeup-legend-note {
    color: #98a0c4;
}

/* ── 卡片 ─────────────────────────────────────────────── */
.makeup-cards {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
}

@media (max-width: 1100px) {
    .makeup-cards {
        grid-template-columns: 1fr;
    }
}

.makeup-card {
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--panel);
    box-shadow: var(--shadow);
    overflow: hidden;
}

.makeup-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px 8px;
}

.makeup-card-title {
    font-size: 13.5px;
    font-weight: 700;
    color: var(--text-primary, #1f2937);
    display: flex;
    align-items: center;
    gap: 7px;
}

.makeup-card-no {
    font-size: 12px;
    font-weight: 800;
    color: #4f46e5;
}

.makeup-badge {
    font-size: 10.5px;
    font-weight: 700;
    color: #4f46e5;
    background: #eef0ff;
    border-radius: 99px;
    padding: 2px 9px;
}

.makeup-card-sub {
    margin-top: 3px;
    font-size: 11.5px;
    color: var(--text-muted, #6b7280);
    line-height: 1.5;
}

/* 字段行：紧凑定宽，不拉满整行 */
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
    width: 130px;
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
    width: 100px;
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

/* ── 网关说明条 ───────────────────────────────────────── */
.makeup-gateway {
    border: 1px solid var(--line);
    border-left: 3px solid #cbd5e1;
    border-radius: 10px;
    background: #fbfcfe;
    padding: 10px 14px;
}

.makeup-gateway-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
}

.makeup-gateway-text {
    flex: 1;
    min-width: 240px;
    font-size: 11.5px;
    color: var(--text-muted, #6b7280);
    line-height: 1.5;
}

.makeup-link {
    border: none;
    background: none;
    padding: 0;
    font-size: 11.5px;
    color: var(--primary-color, #4f46e5);
    cursor: pointer;
}

.makeup-link:hover {
    text-decoration: underline;
}

.makeup-gateway-detail {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px dashed #e2e8f0;
    font-size: 12px;
    color: var(--text-primary, #1f2937);
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.makeup-gateway-entry {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    font-variant-numeric: tabular-nums;
}

.makeup-gateway-entry-name {
    font-weight: 600;
}

.makeup-gateway-entry-meta {
    color: var(--text-muted, #6b7280);
    font-size: 11.5px;
}

.makeup-gateway-entry-state {
    color: #64748b;
    font-size: 11.5px;
}

.makeup-gateway-hint {
    margin: 0;
    font-size: 11px;
    color: var(--text-muted, #9ca3af);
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

.makeup-progress-rows {
    margin-top: 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.makeup-progress-row {
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex-wrap: wrap;
    font-size: 12px;
}

.makeup-progress-key {
    flex: 0 0 76px;
    font-size: 11px;
    font-weight: 700;
    color: #6d76a8;
}

.makeup-progress-val {
    font-weight: 600;
    color: var(--text-primary, #1f2937);
    font-variant-numeric: tabular-nums;
}

.makeup-progress-note {
    font-size: 11px;
    color: var(--text-muted, #9ca3af);
}

.makeup-progress-foot {
    margin-top: 10px;
    font-size: 11.5px;
    color: var(--text-muted, #6b7280);
}
</style>
