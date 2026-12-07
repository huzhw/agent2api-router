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
import { providerBaseKey } from '../../../shared/checkinScope.js';

/**
 * 每日签到页：一屏装完，不出滚动条。
 *
 * 签到的执行者只有 Router 自己，所以页面回答四件事：
 *   ① 现在什么状态 —— 自动签到开没开、今天签了多少、当前哪一轮在跑；
 *   ② 怎么配 —— 主轮起点、复检起点（只读，由网关原窗口推）、错峰与重试；
 *   ③ 签哪些渠道 —— 渠道清单（各渠道已签 / 应签），空着的地方用来交代清楚范围；
 *   ④ 网关那边什么情况 —— 压成底部一条，点开才看条目。
 *
 * 刻意不放的东西：
 *   - 时间轴/甘特条：主轮与复检在界面上会被画成重叠，实际后端 running 单例锁保证两轮串行，
 *     图比真相更误导，去掉；
 *   - 进度明细表：逐号明细在「每日签到日志」页有完整表格，这里只留汇总与渠道清单。
 *
 * 同渠道间隔按分钟输入（存库仍是秒），输入框旁实时换算成人话。
 */
const REFRESH_MS = 10000;
/** 主轮排期封顶时刻（后端 checkinMakeup 的 DAY_LIMIT_MINUTES 同值） */
const BOOT_END_TIME = '23:30';

const loading = ref(false);
const saving = ref(false);
const error = ref('');
const notice = ref('');
const status = ref(null);
const form = ref(null);
const revision = ref(null);
/** 网关签到中心读数：{ ok, data: { todayDone, todayEligible, providers } }；没读到为 null */
const center = ref(null);
/** 网关签到条目读数：{ ok, error, entries[], autoStop }；没读到为 null */
const gateway = ref(null);
/** 网关明细是否展开 */
const gatewayDetailOpen = ref(false);
/** 页面时钟：只用于「每 10 秒刷新」的时间戳 */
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
        },
        /** 不参与签到的渠道（渠道 id，按族匹配）；缺省按后端默认 */
        skipProviders: []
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
        boot: { ...base.boot, ...(config?.boot ?? {}) },
        skipProviders: Array.isArray(config?.skipProviders) ? [...config.skipProviders] : []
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
    // 网关读数单独拉：它们挂了不该把本服务状态一起拖成错误
    await pullGateway(false);
    await pullCenter();
}

/**
 * 拉网关签到中心（只读）：渠道清单的「已签 / 应签」从这里来。
 * 后端 60 秒缓存，页面 10 秒轮询不会把网关打满。
 */
async function pullCenter() {
    try {
        center.value = await fetchCheckinCenter(false);
    } catch (e) {
        center.value = { ok: false, error: e.message || String(e), data: null };
    }
}

/**
 * 拉网关签到条目（只读）。force=true 跳过后端 30 秒缓存（手动刷新用）。
 * 读失败只记在 gateway.error 上，页面显示「网关不可达」，不影响别的部分。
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
    // 二次确认：手动轮不看失败分级与次数上限，会对今天没签上的号强制补试一次，先讲清楚再动手
    if (!window.confirm('立即开始签到？只打今天还没签上的号，已签的不会重复打。')) {
        return;
    }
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

/** 当前在跑哪一轮；没在跑返回空串 */
const runningRound = computed(() => {
    if (!running.value) {
        return '';
    }
    const trigger = today.value?.trigger;
    if (trigger === 'boot') {
        return '主轮';
    }
    if (trigger === 'makeup') {
        return '复检';
    }
    if (trigger === 'evening') {
        return '晚场';
    }
    if (trigger === 'manual') {
        return '手动';
    }
    return '签到';
});

/** 复检起点（以后端下发为准，网关原窗口结束 + 30 分钟） */
const makeupStartTime = computed(() => status.value?.startTime ?? null);
const gatewayWindowText = computed(() => {
    const start = status.value?.mainRoundStart;
    const end = status.value?.mainRoundEnd;
    return start && end ? `${start}–${end}` : '等待网关时间';
});

/** 复检起点的推导说明：网关原窗口结束 + 30 分钟 */
const makeupStartHint = computed(() => {
    const end = status.value?.mainRoundEnd;
    if (!end) {
        return '读不到网关窗口，复检不自动跑';
    }
    return `网关原窗口 ${end} 结束 + 30 分钟`;
});

/** 晚场轮（后端下发：只补 Trae 的「暂时拒绝」号，时刻与次数都是后端常量） */
const evening = computed(() => status.value?.evening ?? null);

/**
 * 签到范围（按渠道族）：网关签到中心判定的「支持签到且今天应签」的渠道，
 * 同族成员合并成一行（AGENTS 1.6：所有页面都用渠道族）。
 *
 * 排除状态以表单为准（本地算），不读后端标记 —— 用户保存后还没刷新读数时，
 * 页面要立即看到「不参与」，而不是等下一轮 60 秒缓存刷新。
 * 判定按「族键 / 成员渠道 / 同源基名」三档（后端同一份 shared/checkinScope.js）：
 * 写 zcode 或 zcode-plugin 都算同一族，写 trae 也会带上 trae-cn。
 * 范围的修改只在「调整范围」弹窗里做（胶囊点击容易误触），这里是纯展示。
 */
const familyRows = computed(() => {
    const rows = center.value?.data?.families ?? [];
    const skipList = Array.isArray(form.value?.skipProviders) ? form.value.skipProviders : [];
    return rows
        .map(item => {
            const key = String(item.key ?? '');
            const members = Array.isArray(item.members) ? item.members.map(id => String(id)) : [];
            const base = providerBaseKey(key);
            const skipped = skipList.some(entry => {
                const id = String(entry ?? '').trim();
                if (!id) {
                    return false;
                }
                if (id === key || members.includes(id)) {
                    return true;
                }
                return providerBaseKey(id) === base;
            });
            return {
                key,
                label: String(item.label ?? '') || key,
                members,
                done: Math.max(0, Number(item.done) || 0),
                total: Math.max(0, Number(item.total) || 0),
                skipped
            };
        })
        .filter(row => row.key);
});

/** 弹窗开关 */
const scopeOpen = ref(false);
/** 弹窗草稿：key → 是否参与（true = 参与）。打开时从当前表单拷贝，取消即丢弃。 */
const scopeDraft = ref({});
/** 弹窗里改过的行数（给「保存并关闭」按钮的提示文案） */
const scopeDraftChanged = ref(0);

/** 参与签到的族数 / 应签号数 / 已签号数（被排除的渠道不计入） */
const providerSummary = computed(() => {
    const rows = familyRows.value.filter(row => !row.skipped);
    const total = rows.reduce((sum, item) => sum + item.total, 0);
    const done = rows.reduce((sum, item) => sum + item.done, 0);
    return { providers: rows.length, total, done, rest: Math.max(0, total - done) };
});

/** 被排除的族数与号数：汇总行补一句「已排除 N 个渠道」 */
const skippedSummary = computed(() => {
    const rows = familyRows.value.filter(row => row.skipped);
    return {
        providers: rows.length,
        accounts: rows.reduce((sum, item) => sum + item.total, 0)
    };
});

/** 排除名单改过但还没保存：范围卡按钮上标红点 */
const scopeDirty = computed(() => {
    const current = Array.isArray(form.value?.skipProviders) ? form.value.skipProviders.map(String).sort() : [];
    const saved = Array.isArray(status.value?.config?.skipProviders) ? status.value.config.skipProviders.map(String).sort() : [];
    return current.join('\u0000') !== saved.join('\u0000');
});

/** 范围胶囊悬停：渠道名 / 族成员 / 今天进度 / 去哪改 */
function chipTitle(row) {
    const members = row.members.length > 1 ? `族成员：${row.members.join(' / ')}` : row.key;
    return `${row.label}（${members}）· 今天 ${row.done} / ${row.total} 个号已签\n`
        + (row.skipped ? '不参与签到；点「调整范围」可恢复' : '参与签到；点「调整范围」可排除');
}

/**
 * 打开「调整范围」弹窗：草稿从当前表单拷一份，取消即丢弃，保存才落表单 + 落库。
 */
function openScopeModal() {
    const draft = {};
    for (const row of familyRows.value) {
        draft[row.key] = !row.skipped;
    }
    scopeDraft.value = draft;
    scopeDraftChanged.value = 0;
    scopeOpen.value = true;
}

/** 弹窗里切某个渠道族的参与开关（只改草稿）。 */
function setScopeDraft(row, participate) {
    if (scopeDraft.value[row.key] === participate) {
        return;
    }
    scopeDraft.value = { ...scopeDraft.value, [row.key]: participate };
    scopeDraftChanged.value += 1;
}

/**
 * 弹窗「保存并关闭」：草稿写回表单（沿用 toggleFamily 的名单归一逻辑），
 * 再走一遍现有保存（乐观锁），成功后关闭弹窗并刷新读数。
 */
async function saveScopeModal() {
    if (!form.value) {
        return;
    }
    for (const row of familyRows.value) {
        toggleFamily(row, scopeDraft.value[row.key] !== false);
    }
    scopeOpen.value = false;
    await save();
    await pullCenter();
}

/** 渠道清单读数没拿到时的说明 */
const centerError = computed(() => {
    if (!center.value) {
        return '';
    }
    if (center.value.ok === false) {
        return center.value.error || '网关没起或 Key 不对';
    }
    return '';
});

/** 网关仍开着的自动任务数（主轮启用 或 补签轮有值） */
const gatewayOpenCount = computed(() => {
    const entries = gateway.value?.entries ?? [];
    return entries.filter(entry => entry.enabled !== false || entry.retryOpen).length;
});

/** 网关守卫状态：页面上唯一讲「网关已停用」的地方 */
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
    <div class="makeup-page">
        <div class="acct-toolbar makeup-toolbar">
            <span class="muted-text acct-toolbar-note">
                签到由 Router 自己执行；网关的定时签到已停用
            </span>
            <div class="acct-toolbar-actions">
                <span class="refresh-note">每 10 秒刷新 · {{ fmtClock(nowMs) }}</span>
                <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                <button class="btn small" :disabled="running" @click="runNow">
                    {{ running ? `${runningRound}进行中…` : '立即签到' }}
                </button>
            </div>
        </div>

        <div v-if="error" class="plan-notice danger">{{ error }}</div>
        <div v-else-if="notice" class="plan-notice">{{ notice }}</div>

        <section class="makeup-card">
            <!-- 第一行：总开关 + 今日汇总 -->
            <div class="makeup-row makeup-row-head">
                <div class="makeup-switch">
                    <NSwitch v-if="form" v-model:value="form.enabled" :disabled="saving" />
                    <div>
                        <div class="makeup-switch-label">Router 自动签到</div>
                        <div class="makeup-switch-sub">
                            <template v-if="running">正在跑{{ runningRound }} · {{ counts.done }}/{{ counts.total }}</template>
                            <template v-else-if="form && !form.enabled">已关，只剩手动</template>
                            <template v-else>主轮 + 复检，按错峰间隔逐号签</template>
                        </div>
                    </div>
                </div>
                <div class="makeup-today">
                    <span class="chip status info"><i class="chip-dot"></i>经手 {{ counts.total }}</span>
                    <span class="chip status ok"><i class="chip-dot"></i>签上 {{ counts.done }}</span>
                    <span v-if="counts.pending" class="chip status warn"><i class="chip-dot"></i>待签 {{ counts.pending }}</span>
                    <span v-if="counts.failed" class="chip status danger"><i class="chip-dot"></i>失败 {{ counts.failed }}</span>
                </div>
            </div>

            <!-- 第二行：三个轮的时刻 -->
            <div class="makeup-row makeup-row-times">
                <div class="makeup-time">
                    <label>主轮起点</label>
                    <div class="makeup-time-line">
                        <input v-if="form" v-model="form.boot.startTime" class="makeup-input" placeholder="08:00" />
                        <span class="makeup-time-note">起排期，最晚排到 {{ BOOT_END_TIME }}</span>
                    </div>
                </div>
                <div class="makeup-time">
                    <label>复检起点</label>
                    <div class="makeup-time-line">
                        <span class="makeup-readonly">{{ makeupStartTime || '等待网关时间' }}</span>
                        <span class="makeup-time-note">{{ makeupStartHint }}</span>
                    </div>
                </div>
                <div class="makeup-time">
                    <label>晚场（只补 Trae）</label>
                    <div class="makeup-time-line">
                        <span class="makeup-readonly">{{ evening ? `${evening.startTime}–${evening.endTime}` : '—' }}</span>
                        <span class="makeup-time-note">
                            {{ evening?.finished ? '今天已收工' : '「暂时拒绝」的号限次补试，最多 ' + (evening?.maxAttempts ?? 2) + ' 次' }}
                        </span>
                    </div>
                </div>
            </div>

            <!-- 第三行：错峰与重试参数 -->
            <div v-if="form" class="makeup-row makeup-row-params">
                <div class="makeup-field">
                    <label>同渠道间隔</label>
                    <div class="makeup-range">
                        <NInputNumber v-model:value="sameChannelGapMin" :min="1" :max="720" :step="5" size="small" />
                        <span class="makeup-range-sep">~</span>
                        <NInputNumber v-model:value="sameChannelGapMax" :min="1" :max="720" :step="5" size="small" />
                        <span class="makeup-unit">分</span>
                    </div>
                    <p class="makeup-convert">{{ fmtSecondsHuman((sameChannelGapMin ?? 0) * 60) || '—' }} ~ {{ fmtSecondsHuman((sameChannelGapMax ?? 0) * 60) || '—' }}</p>
                </div>
                <div class="makeup-field">
                    <label>跨渠道间隔</label>
                    <div class="makeup-range">
                        <NInputNumber v-model:value="form.gapSecMin" :min="0" :max="600" :step="5" size="small" />
                        <span class="makeup-range-sep">~</span>
                        <NInputNumber v-model:value="form.gapSecMax" :min="0" :max="600" :step="5" size="small" />
                        <span class="makeup-unit">秒</span>
                    </div>
                    <p class="makeup-convert">{{ fmtSecondsHuman(form.gapSecMin) || '—' }} ~ {{ fmtSecondsHuman(form.gapSecMax) || '—' }}</p>
                </div>
                <div class="makeup-field">
                    <label>重试次数</label>
                    <NInputNumber v-model:value="form.maxAttempts" :min="0" :max="5" :step="1" size="small" />
                    <p class="makeup-convert">0 = 不重试；按账号当天累计，换轮次不清零</p>
                </div>
                <div class="makeup-field">
                    <label>重试等待</label>
                    <div class="makeup-range">
                        <NInputNumber v-model:value="form.retryGapMin" :min="1" :max="120" :step="5" size="small" />
                        <span class="makeup-unit">分</span>
                    </div>
                    <p class="makeup-convert">取它与同渠道间隔较晚者</p>
                </div>
            </div>

            <!-- 第四行：主轮开关 -->
            <div v-if="form" class="makeup-row makeup-row-boot">
                <label class="makeup-inline">
                    <NSwitch v-model:value="form.boot.enabled" :disabled="saving" size="small" />
                    <span>启用主轮</span>
                </label>
                <span class="makeup-foot-note">
                    同一渠道两个号按「各自记上次时刻」排队，排不下的留给复检与次日；资格问题当天不再自动打，「请稍后手动重试」的 Trae 号由晚场限次翻案，逐号明细去「每日签到日志」页看
                </span>
            </div>

            <!-- 卡片底行：保存（编辑完顺手点，不再放顶部工具栏） -->
            <div v-if="form" class="makeup-row makeup-row-save">
                <span class="makeup-save-note">改完上面的参数点这里保存，立即生效</span>
                <button class="btn small primary" :disabled="saving" @click="save">
                    {{ saving ? '保存中…' : '保存' }}
                </button>
            </div>
        </section>

        <!-- 渠道清单：签哪些渠道、各差几个；是否参与在「调整范围」弹窗里改 -->
        <section class="makeup-providers">
            <div class="makeup-providers-head">
                <div>
                    <div class="makeup-providers-title">签到范围</div>
                    <div class="makeup-providers-sub">
                        <template v-if="familyRows.length > 0">
                            {{ providerSummary.providers }} 个渠道参与 · 应签 {{ providerSummary.total }} 个号 ·
                            已签 {{ providerSummary.done }}
                            <template v-if="providerSummary.rest > 0"> · 还差 {{ providerSummary.rest }}</template>
                            <template v-if="skippedSummary.providers > 0">
                                · 已排除 {{ skippedSummary.providers }} 个渠道（{{ skippedSummary.accounts }} 个号）
                            </template>
                        </template>
                        <template v-else-if="centerError">渠道清单没读到：{{ centerError }}</template>
                        <template v-else>正在读渠道清单…</template>
                    </div>
                </div>
                <button class="btn small" :class="{ 'scope-dirty-btn': scopeDirty }" @click="openScopeModal">
                    调整范围<span v-if="scopeDirty" class="scope-dirty-dot" title="有改动未保存"></span>
                </button>
            </div>
            <div v-if="familyRows.length > 0" class="makeup-provider-list">
                <span
                    v-for="row in familyRows"
                    :key="row.key"
                    class="makeup-provider-chip"
                    :class="row.skipped ? 'is-skipped' : (row.done >= row.total ? 'is-done' : 'is-todo')"
                    :title="chipTitle(row)"
                >
                    {{ row.label }}<b>{{ row.done }}/{{ row.total }}</b>
                </span>
            </div>
        </section>

        <!-- 调整签到范围弹窗：逐渠道开关，底部一次保存 -->
        <div v-if="scopeOpen" class="acct-modal-mask" @click.self="scopeOpen = false">
            <div class="acct-modal scope-modal" role="dialog" aria-label="调整签到范围">
                <div class="acct-modal-head">
                    <div>
                        <div class="acct-modal-title">调整签到范围</div>
                        <div class="acct-modal-sub">
                            关掉的渠道 Router 不再去点（按渠道族生效，如 Trae 连 trae-cn 一起排）；
                            改动点「保存并关闭」才生效
                        </div>
                    </div>
                    <button class="btn small" @click="scopeOpen = false">取消</button>
                </div>
                <div class="scope-list">
                    <label
                        v-for="row in familyRows"
                        :key="row.key"
                        class="scope-row"
                        :class="{ 'is-skipped': scopeDraft[row.key] === false }"
                        :title="`${row.label}（${row.members.length > 1 ? '族成员：' + row.members.join(' / ') : row.key}）· 今天 ${row.done} / ${row.total} 个号已签`"
                    >
                        <NSwitch
                            :value="scopeDraft[row.key] !== false"
                            size="small"
                            @update:value="value => setScopeDraft(row, value)"
                        />
                        <span class="scope-row-name">{{ row.label }}</span>
                        <span class="scope-row-members">{{ row.members.length > 1 ? row.members.join(' / ') : row.key }}</span>
                        <span class="scope-row-count">{{ row.done }}/{{ row.total }}</span>
                    </label>
                </div>
                <div class="scope-foot">
                    <span class="scope-foot-note">
                        参与改回「开」即可恢复（上游哪天发了福利再打开）
                    </span>
                    <button class="btn small primary" :disabled="saving" @click="saveScopeModal">
                        {{ saving ? '保存中…' : (scopeDraftChanged > 0 ? `保存并关闭（改了 ${scopeDraftChanged} 项）` : '保存并关闭') }}
                    </button>
                </div>
            </div>
        </div>

        <!-- 防封机制：把「为什么不会乱签」写清楚 -->
        <section class="makeup-guard">
            <div class="makeup-guard-title">防风控机制</div>
            <div class="makeup-guard-items">
                <span><b>同渠道</b>两个号至少隔 {{ sameChannelGapMin ?? 30 }}~{{ sameChannelGapMax ?? 60 }} 分钟，按渠道各自记上次时刻</span>
                <span><b>跨渠道</b>只隔 {{ form?.gapSecMin ?? 0 }}~{{ form?.gapSecMax ?? 10 }} 秒，不同上游互相看不见</span>
                <span><b>串行</b>一次只签一个号，两轮不会同时跑</span>
                <span><b>错峰</b>每轮先按渠道分组洗牌，再轮流穿插，避免同渠道连续</span>
                <span><b>封顶</b>排不下的号留到次日，不在 {{ BOOT_END_TIME }} 之后硬签</span>
                <span><b>晚场</b>白天被 Trae「暂时拒绝」的号 19:00–22:00 限次补试（最多 {{ evening?.maxAttempts ?? 2 }} 次），22 点后绝不上游</span>
                <span><b>重启不连打</b>服务重启重排时带上各渠道今天已排的时刻，刚签过的渠道不会被提前再打</span>
            </div>
        </section>

        <!-- 网关：已不在链路里，压成一条 -->
        <section class="makeup-gateway">
            <div class="makeup-gateway-row">
                <span class="chip status" :class="gatewayChip.cls" :title="gatewayChip.title">
                    <i class="chip-dot"></i>{{ gatewayChip.text }}
                </span>
                <span class="makeup-gateway-text">
                    网关定时签到已被 Router 停掉（主轮关、补签轮置空），每 5 分钟巡检；原窗口 {{ gatewayWindowText }} 只作参考
                </span>
                <button class="makeup-link" type="button" @click="gatewayDetailOpen = !gatewayDetailOpen">
                    {{ gatewayDetailOpen ? '收起' : '查看条目' }}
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
            </div>
        </section>
    </div>
</template>

<style scoped>
/* 整页按内容自然高度排，不锁视口、不出页面滚动条 */
.makeup-page {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.makeup-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}

/* ── 主卡 ─────────────────────────────────────────────── */
.makeup-card {
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--panel);
    box-shadow: var(--shadow);
}

.makeup-row {
    padding: 12px 16px;
}

/* 行之间用虚线分隔，比卡片再套卡片更省高度 */
.makeup-row + .makeup-row {
    border-top: 1px dashed #e5e9f5;
}

.makeup-row-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
}

.makeup-switch {
    display: flex;
    align-items: center;
    gap: 12px;
}

.makeup-switch-label {
    font-size: 13.5px;
    font-weight: 700;
    color: var(--text-primary, #1f2937);
}

.makeup-switch-sub {
    margin-top: 2px;
    font-size: 11.5px;
    color: var(--text-muted, #6b7280);
}

.makeup-today {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

/* 第二行：两个时刻并排 */
.makeup-row-times {
    display: flex;
    align-items: flex-start;
    gap: 32px;
    flex-wrap: wrap;
}

.makeup-time {
    display: flex;
    flex-direction: column;
    gap: 5px;
}

.makeup-time label {
    font-size: 11.5px;
    font-weight: 500;
    color: var(--text-muted, #6b7280);
}

.makeup-time-line {
    display: flex;
    align-items: center;
    gap: 8px;
}

.makeup-time-note {
    font-size: 11px;
    color: var(--text-muted, #9ca3af);
}

/* 第三行：参数横排 */
.makeup-row-params {
    display: flex;
    align-items: flex-end;
    gap: 14px 24px;
    flex-wrap: wrap;
}

.makeup-field {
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
    width: 96px;
}

.makeup-range {
    display: flex;
    align-items: center;
    gap: 5px;
}

.makeup-range :deep(.n-input-number) {
    width: 82px;
}

.makeup-range-sep {
    color: var(--text-muted, #9ca3af);
    font-size: 12px;
}

.makeup-unit {
    font-size: 11.5px;
    color: var(--text-muted, #6b7280);
}

.makeup-convert {
    margin: 0;
    font-size: 11px;
    color: var(--primary-color, #4f46e5);
    font-variant-numeric: tabular-nums;
}

/* 第四行：主轮开关 + 一句说明 */
.makeup-row-boot {
    display: flex;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
}

.makeup-inline {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-primary, #1f2937);
}

.makeup-foot-note {
    font-size: 11px;
    color: var(--text-muted, #9ca3af);
    line-height: 1.5;
}

/* 卡片底行：保存靠右，与说明一行 */
.makeup-row-save {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 12px;
}

.makeup-save-note {
    font-size: 11px;
    color: var(--text-muted, #9ca3af);
}

.makeup-input {
    width: 92px;
    padding: 4px 9px;
    border: 1px solid var(--border-color, #d1d5db);
    border-radius: 6px;
    font-size: 12.5px;
    font-variant-numeric: tabular-nums;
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

/* ── 渠道清单 ─────────────────────────────────────────── */
.makeup-providers {
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--panel);
    box-shadow: var(--shadow);
    padding: 12px 16px;
}

.makeup-providers-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
}

.makeup-providers-title {
    font-size: 13px;
    font-weight: 700;
    color: var(--text-primary, #1f2937);
}

.makeup-providers-sub {
    margin-top: 3px;
    font-size: 11.5px;
    color: var(--text-muted, #6b7280);
    font-variant-numeric: tabular-nums;
}

.makeup-providers-note {
    font-size: 11px;
    color: var(--text-muted, #9ca3af);
    max-width: 46%;
    line-height: 1.5;
}

.makeup-provider-list {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    margin-top: 10px;
}

.makeup-provider-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 99px;
    font-size: 11.5px;
    font-family: inherit;
    border: 1px solid transparent;
    background: #f8fafc;
    cursor: pointer;
    font-variant-numeric: tabular-nums;
}

/* 已签完：绿；还差：琥珀。两色之外不引入第三种强调色，避免看起来像报错 */
.makeup-provider-chip.is-done {
    background: #ecfdf5;
    border-color: #a7f3d0;
    color: #047857;
}

.makeup-provider-chip.is-todo {
    background: #fffbeb;
    border-color: #fde68a;
    color: #b45309;
}

/* 不参与签到：灰 + 划线，和「已签 / 待签」两种状态明显区分 */
.makeup-provider-chip.is-skipped {
    background: #f3f4f6;
    border-color: #e5e7eb;
    color: #9ca3af;
    text-decoration: line-through;
}

/* 「调整范围」按钮有未保存改动：红点提醒 */
.scope-dirty-btn {
    position: relative;
}

.scope-dirty-dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    margin-left: 5px;
    border-radius: 50%;
    background: #ef4444;
}

/* ── 调整签到范围弹窗 ─────────────────────────────────── */
.scope-modal {
    width: min(560px, 92vw);
}

.scope-list {
    display: flex;
    flex-direction: column;
    margin-top: 4px;
}

.scope-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 9px 4px;
    border-bottom: 1px dashed #eef1f7;
    cursor: pointer;
}

.scope-row:last-child {
    border-bottom: none;
}

/* 排除的行整体淡化 + 名字划线，与参与行一眼区分 */
.scope-row.is-skipped .scope-row-name {
    color: #9ca3af;
    text-decoration: line-through;
}

.scope-row.is-skipped .scope-row-count {
    color: #9ca3af;
}

.scope-row-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-primary, #1f2937);
}

.scope-row-members {
    flex: 1;
    font-size: 11px;
    color: var(--muted, #6b7280);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.scope-row-count {
    font-size: 12px;
    color: var(--text-muted, #6b7280);
    font-variant-numeric: tabular-nums;
}

.scope-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    border-top: 1px solid var(--line);
    padding-top: 10px;
    margin-top: 10px;
}

.scope-foot-note {
    font-size: 11px;
    color: var(--muted, #9ca3af);
}

.makeup-provider-chip b {
    font-weight: 700;
}

/* ── 防风控机制 ───────────────────────────────────────── */
.makeup-guard {
    border: 1px solid #e2e8f5;
    border-radius: 12px;
    background: #fafbff;
    padding: 12px 16px;
}

.makeup-guard-title {
    font-size: 12.5px;
    font-weight: 700;
    color: #4f46e5;
}

.makeup-guard-items {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 8px;
}

.makeup-guard-items > span {
    font-size: 11.5px;
    color: var(--text-muted, #6b7280);
    line-height: 1.55;
}

.makeup-guard-items b {
    color: var(--text-primary, #374151);
    font-weight: 600;
    margin-right: 4px;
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
</style>
