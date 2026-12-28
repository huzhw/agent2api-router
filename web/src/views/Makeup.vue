<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInputNumber, NSwitch } from 'naive-ui';
import {
    fetchCheckinCenter,
    fetchMakeupStatus,
    runMakeupNow,
    saveMakeupConfig,
    fetchGatewayCheckinSwitch,
    fetchAccessOverview
} from '../api.js';
import { fmtClock, fmtSecondsHuman } from '../format.js';
import { askConfirm } from '../confirm.js';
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
 *   - 进度明细表：逐号明细在「签到日志」页有完整表格，这里只留汇总与渠道清单。
 *
 * 同渠道间隔按分钟输入（存库仍是秒），输入框旁实时换算成人话。
 */
const REFRESH_MS = 10000;
/** 主轮排期封顶时刻（后端 checkinMakeup 的 DAY_LIMIT_MINUTES 同值） */
const BOOT_END_TIME = '23:30';

/**
 * 接入 id：留空 = Agent2API 专属页（Router 自己签到）；
 * 传了 = 某家接入复用同一套版式，只读展示该接入的插件签到结果。
 */
const props = defineProps({
    accessId: { type: String, default: '' }
});
const isAccess = computed(() => Boolean(props.accessId));
const accessLabel = computed(() => (props.accessId === 'magpie' ? 'Magpie' : (props.accessId || '接入')));
/** 接入只读读数：/api/router/access/overview 的返回体 */
const accessData = ref(null);
const accessError = ref('');

/** 接入模式的行：plugin-checkin.json 的 provider 级记录 */
const accessRows = computed(() => (Array.isArray(accessData.value?.checkin) ? accessData.value.checkin : []));
const accessCounts = computed(() => {
    const rows = accessRows.value;
    const done = rows.filter(row => row.outcome === 'done').length;
    const failed = rows.filter(row => row.outcome === 'failed').length;
    return { total: rows.length, done, failed, skipped: rows.length - done - failed };
});

function accessOutcome(row) {
    if (row?.outcome === 'done') {
        return { text: '已签', cls: 'is-on' };
    }
    if (row?.outcome === 'failed') {
        return { text: '失败', cls: 'is-off' };
    }
    if (row?.outcome === 'ineligible') {
        return { text: '不参与', cls: 'is-off' };
    }
    return { text: row?.outcome || '未知', cls: 'is-off' };
}

/** 接入模式刷新：只读接入层快照 + plugin-checkin.json */
async function pullAccess() {
    loading.value = true;
    accessError.value = '';
    try {
        accessData.value = await fetchAccessOverview(props.accessId);
        nowMs.value = Date.now();
    } catch (e) {
        accessError.value = e?.message || String(e);
    } finally {
        loading.value = false;
    }
}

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
        sameChannelGapMinSec: 600,
        sameChannelGapMaxSec: 1200,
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

/** 分钟 → 秒（保存前用；空值回落默认 10/20 分钟）。 */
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

/**
 * 表单当前值的归一形状（只含会被保存的字段）。
 * 同渠道间隔在界面上是「分钟」，比较时也按分钟：秒→分→秒 往返会丢精度
 * （存 1850 秒 → 显示 31 分 → 折回 1860 秒），按秒比会永远判成「有改动」。
 */
function normalizedForm() {
    const conf = form.value;
    if (!conf) {
        return null;
    }
    return {
        enabled: conf.enabled === true,
        gapSecMin: Number(conf.gapSecMin) || 0,
        gapSecMax: Number(conf.gapSecMax) || 0,
        sameChannelGapMin: Number(sameChannelGapMin.value) || 0,
        sameChannelGapMax: Number(sameChannelGapMax.value) || 0,
        maxAttempts: Number(conf.maxAttempts) || 0,
        retryGapMin: Number(conf.retryGapMin) || 0,
        boot: {
            enabled: conf.boot?.enabled === true,
            startTime: String(conf.boot?.startTime ?? '')
        },
        skipProviders: (Array.isArray(conf.skipProviders) ? conf.skipProviders.map(String) : []).sort()
    };
}

/** 服务端配置 → 与 normalizedForm 同形状（同渠道间隔同样折成分钟再比）。 */
function normalizedConfig(config) {
    const conf = config ?? {};
    const base = emptyForm();
    const merged = { ...base, ...conf, boot: { ...base.boot, ...(conf.boot ?? {}) } };
    return {
        enabled: merged.enabled === true,
        gapSecMin: Number(merged.gapSecMin) || 0,
        gapSecMax: Number(merged.gapSecMax) || 0,
        sameChannelGapMin: secToMin(merged.sameChannelGapMinSec) ?? 0,
        sameChannelGapMax: secToMin(merged.sameChannelGapMaxSec) ?? 0,
        maxAttempts: Number(merged.maxAttempts) || 0,
        retryGapMin: Number(merged.retryGapMin) || 0,
        boot: {
            enabled: merged.boot?.enabled === true,
            startTime: String(merged.boot?.startTime ?? '')
        },
        skipProviders: (Array.isArray(merged.skipProviders) ? merged.skipProviders.map(String) : []).sort()
    };
}

/** 有未保存改动吗？没有改动时轮询才跟着服务端重载表单与版本号。 */
const formDirty = computed(() => {
    if (!form.value) {
        return false;
    }
    const saved = status.value?.config;
    if (!saved) {
        return false;
    }
    return JSON.stringify(normalizedForm()) !== JSON.stringify(normalizedConfig(saved));
});

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchMakeupStatus();
        status.value = payload;
        nowMs.value = Date.now();
        // 表单与版本号必须同进同退：有未保存改动时两样都留旧值，保存才会按旧版本号拿到 409。
        // 无条件刷新版本号会让乐观锁失效 —— 别人改过配置后本页表单还是旧值，保存直接覆盖掉。
        if (!form.value || !formDirty.value) {
            applyConfig(payload?.config);
            revision.value = payload?.db?.revision ?? null;
        }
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
 * 放弃本地改动、按服务端最新配置重载表单（409 后用它恢复）。
 * 409 时表单与版本号都是旧的一对，只刷版本号会留下「表单旧值 + 新版本号」，
 * 下次保存会静默覆盖别人的改动 —— 必须两者一起重载。
 */
async function reloadFromServer() {
    const ok = await askConfirm({
        title: '放弃未保存的改动？',
        text: '会按服务端最新配置重载表单，本地没保存的改动全部丢掉。',
        okText: '放弃并重载',
        tone: 'danger'
    });
    if (!ok) {
        return;
    }
    form.value = null;
    error.value = '';
    notice.value = '';
    await pull();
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

/**
 * 保存签到配置。
 *
 * @returns {Promise<boolean>} true = 存上了；false = 没存上（错误已写进 error）
 */
async function save() {
    if (!form.value) {
        return false;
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
        return true;
    } catch (e) {
        if (e.status === 409) {
            error.value = '别处已经改过配置：点右上「刷新」会放弃本页改动、按服务端最新配置重载';
        } else {
            error.value = e.message || String(e);
        }
        return false;
    } finally {
        saving.value = false;
    }
}

async function runNow() {
    // 二次确认：手动轮不看失败分级与次数上限，会对今天没签上的号强制补试一次，先讲清楚再动手
    const ok = await askConfirm({
        title: '立即开始签到？',
        text: '只打今天还没签上的号，已签的不会重复打；手动轮不看失败分级与次数上限。',
        okText: '开始签到'
    });
    if (!ok) {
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
    scopeDraftChanged.value += 1;}

/**
 * 关闭「调整范围」弹窗：改了草稿还没保存时先问一句，确认才丢。
 * 点「取消」与点遮罩都走这里；保存成功路径不经过它。
 */
async function closeScopeDraft() {
    if (scopeDraftChanged.value > 0) {
        const ok = await askConfirm({
            title: '放弃未保存的范围改动？',
            text: `这次改了 ${scopeDraftChanged.value} 项，关闭后全部丢掉。`,
            okText: '放弃改动',
            tone: 'danger'
        });
        if (!ok) {
            return;
        }
    }
    scopeOpen.value = false;
}

/**
 * 切换某个渠道族是否参与签到：关 = 加入排除名单（存族键），
 * 开 = 从名单里删掉所有会命中该族的条目（含同源基名的写法，如 zcode 与 zcode-plugin）。
 *
 * 名单归一口径与后端一致（shared/checkinScope.js 的 resolveSkipFamilies / isProviderSkipped）：
 * 族键相同算命中，同源基名相同也算命中。
 */
function toggleFamily(row, participate) {
    if (!form.value) {
        return;
    }
    const list = Array.isArray(form.value.skipProviders) ? [...form.value.skipProviders] : [];
    const base = providerBaseKey(row.key);
    const kept = list.filter(entry => {
        const id = String(entry ?? '').trim();
        if (!id) {
            return false;
        }
        if (id === row.key || row.members.includes(id)) {
            return false;
        }
        return providerBaseKey(id) !== base;
    });
    if (!participate) {
        kept.push(row.key);
    }
    form.value.skipProviders = kept;
}

/**
 * 弹窗「保存并关闭」：草稿写回表单（沿用 toggleFamily 的名单归一逻辑），
 * 再走一遍现有保存（乐观锁），成功后关闭弹窗并刷新读数。
 *
 * 保存失败（409 / 网络）时弹窗不关：改动已写进表单，关掉会让人以为存上了；
 * 留着弹窗 + 顶部错误条，用户能看到失败原因并决定重试或放弃。
 */
async function saveScopeModal() {
    if (!form.value) {
        return;
    }
    for (const row of familyRows.value) {
        toggleFamily(row, scopeDraft.value[row.key] !== false);
    }
    const ok = await save();
    // 没存上就把弹窗留着：改动已写进表单，关掉会让人以为存上了
    if (!ok) {
        return;
    }
    scopeOpen.value = false;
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
    if (isAccess.value) {
        pullAccess();
        timer = setInterval(() => pullAccess(), REFRESH_MS);
        return;
    }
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
    <div v-if="isAccess" class="makeup-page">
        <!-- 接入只读模式：版式与 Agent2API 每日签到一致，数据来自插件签到结果 -->
        <div class="mk-toolbar">
            <span class="mk-toolbar-note">{{ accessLabel }} 插件签到结果（只读）· 签到由 Magpie 插件自己执行，Router 不排程、不补签</span>
            <div class="mk-toolbar-actions">
                <span class="refresh-note">每 10 秒刷新 · {{ fmtClock(nowMs) }}</span>
                <button class="btn small" :disabled="loading" @click="pullAccess">刷新</button>
            </div>
        </div>

        <div v-if="accessError" class="mk-alert danger">{{ accessError }}</div>

        <section class="mk-card mk-console">
            <div class="mk-switch">
                <span class="mk-state is-off">只读</span>
                <div>
                    <div class="mk-switch-label">{{ accessLabel }} 插件自动签到</div>
                    <div class="mk-switch-sub">签到结果读自 plugin-checkin.json；Router 只读展示，不驱动 Magpie 查询</div>
                </div>
            </div>
            <div class="mk-today">
                <span class="chip status info"><i class="chip-dot"></i>渠道 {{ accessCounts.total }}</span>
                <span class="chip status ok"><i class="chip-dot"></i>签上 {{ accessCounts.done }}</span>
                <span v-if="accessCounts.failed" class="chip status danger"><i class="chip-dot"></i>失败 {{ accessCounts.failed }}</span>
                <span v-if="accessCounts.skipped" class="chip status warn"><i class="chip-dot"></i>不参与 {{ accessCounts.skipped }}</span>
            </div>
        </section>

        <div class="mk-grid">
            <section class="mk-card mk-main">
                <div class="mk-card-head">
                    <div>
                        <div class="mk-card-title">渠道签到结果</div>
                        <div class="mk-card-sub">按 provider 记录；ineligible = 该渠道没有可领福利</div>
                    </div>
                    <span class="mk-state is-off">{{ accessRows.length }} 条</span>
                </div>
                <div class="mk-params">
                    <div v-for="row in accessRows" :key="row.provider" class="mk-row">
                        <div class="mk-row-text">
                            <div class="mk-row-label">{{ row.providerName || row.provider }}</div>
                            <div class="mk-row-desc">{{ row.msg || '—' }}</div>
                        </div>
                        <div class="mk-row-control">
                            <span class="mk-state" :class="accessOutcome(row).cls">{{ accessOutcome(row).text }}</span>
                            <span class="refresh-note">{{ row.at ? fmtClock(Date.parse(row.at)) : '—' }}</span>
                        </div>
                    </div>
                    <div v-if="accessRows.length === 0" class="mk-empty-line">没有读到 plugin-checkin.json</div>
                </div>
                <div class="mk-card-foot">
                    <span>Magpie 插件负责签到；Router 只读展示，不写 Magpie 配置。</span>
                </div>
            </section>
        </div>
    </div>

    <div v-else class="makeup-page">
        <!-- 顶部工具条：刷新与手动签到 -->
        <div class="mk-toolbar">
            <span class="mk-toolbar-note">签到由 Router 自己执行；网关的定时签到已停用</span>
            <div class="mk-toolbar-actions">
                <span class="refresh-note">每 10 秒刷新 · {{ fmtClock(nowMs) }}</span>
                <button v-if="formDirty" class="btn small" :disabled="loading" title="放弃本页未保存的改动，按服务端最新配置重载" @click="reloadFromServer">
                    放弃改动重载
                </button>
                <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                <button class="btn small primary" :disabled="running" @click="runNow">
                    {{ running ? `${runningRound}进行中…` : '立即签到' }}
                </button>
            </div>
        </div>

        <div v-if="error" class="mk-alert danger">{{ error }}</div>
        <div v-else-if="notice" class="mk-alert">{{ notice }}</div>

        <!-- 总开关 + 今日汇总 -->
        <section class="mk-card mk-console">
            <div class="mk-switch">
                <NSwitch v-if="form" v-model:value="form.enabled" :disabled="saving" />
                <div>
                    <div class="mk-switch-label">Router 自动签到</div>
                    <div class="mk-switch-sub">
                        <template v-if="running">正在跑{{ runningRound }} · {{ counts.done }}/{{ counts.total }}</template>
                        <template v-else-if="form && !form.enabled">已关，只剩手动</template>
                        <template v-else>主轮 + 复检，按错峰间隔逐号签</template>
                    </div>
                </div>
            </div>
            <div class="mk-today">
                <span class="chip status info"><i class="chip-dot"></i>经手 {{ counts.total }}</span>
                <span class="chip status ok"><i class="chip-dot"></i>签上 {{ counts.done }}</span>
                <span v-if="counts.pending" class="chip status warn"><i class="chip-dot"></i>待签 {{ counts.pending }}</span>
                <span v-if="counts.failed" class="chip status danger"><i class="chip-dot"></i>失败 {{ counts.failed }}</span>
            </div>
        </section>

        <!-- 参数分区：主轮 / 复检 / 晚场 -->
        <div class="mk-grid">
            <section class="mk-card mk-main mk-round-main">
                <div class="mk-card-head">
                    <div>
                        <div class="mk-card-title">主轮</div>
                        <div class="mk-card-sub">全天错峰，23:30 封顶；同渠道按各自上次时刻排队，排不下的留给复检与次日</div>
                    </div>
                    <span v-if="form" class="mk-state" :class="form.boot.enabled ? 'is-on' : 'is-off'">
                        {{ form.boot.enabled ? '已启用' : '已停用' }}
                    </span>
                </div>
                <div v-if="form" class="mk-params">
                    <div class="mk-row">
                        <div class="mk-row-text">
                            <div class="mk-row-label">启用主轮</div>
                            <div class="mk-row-desc">关掉后只保留复检与晚场；手动「立即签到」不受影响</div>
                        </div>
                        <div class="mk-row-control">
                            <NSwitch v-model:value="form.boot.enabled" :disabled="saving" size="small" />
                        </div>
                    </div>
                    <div class="mk-row">
                        <div class="mk-row-text">
                            <div class="mk-row-label">主轮起点</div>
                            <div class="mk-row-desc">起排期，最晚排到 {{ BOOT_END_TIME }}</div>
                        </div>
                        <div class="mk-row-control">
                            <input v-model="form.boot.startTime" class="mk-time-input" placeholder="08:00" />
                        </div>
                    </div>
                    <div class="mk-row">
                        <div class="mk-row-text">
                            <div class="mk-row-label">同渠道间隔</div>
                            <div class="mk-row-desc">同一渠道两个号至少隔这么久，按渠道各自记上次时刻</div>
                        </div>
                        <div class="mk-row-control">
                            <div class="mk-range">
                                <NInputNumber v-model:value="sameChannelGapMin" :min="1" :max="720" :step="5" size="small" />
                                <span class="mk-range-sep">~</span>
                                <NInputNumber v-model:value="sameChannelGapMax" :min="1" :max="720" :step="5" size="small" />
                                <span class="mk-unit">分</span>
                            </div>
                            <span class="mk-convert">{{ fmtSecondsHuman((sameChannelGapMin ?? 0) * 60) || '—' }} ~ {{ fmtSecondsHuman((sameChannelGapMax ?? 0) * 60) || '—' }}</span>
                        </div>
                    </div>
                    <div class="mk-row">
                        <div class="mk-row-text">
                            <div class="mk-row-label">跨渠道间隔</div>
                            <div class="mk-row-desc">不同上游互相看不见，背靠背只留这几秒</div>
                        </div>
                        <div class="mk-row-control">
                            <div class="mk-range">
                                <NInputNumber v-model:value="form.gapSecMin" :min="0" :max="600" :step="5" size="small" />
                                <span class="mk-range-sep">~</span>
                                <NInputNumber v-model:value="form.gapSecMax" :min="0" :max="600" :step="5" size="small" />
                                <span class="mk-unit">秒</span>
                            </div>
                            <span class="mk-convert">{{ fmtSecondsHuman(form.gapSecMin) || '—' }} ~ {{ fmtSecondsHuman(form.gapSecMax) || '—' }}</span>
                        </div>
                    </div>
                    <div class="mk-row">
                        <div class="mk-row-text">
                            <div class="mk-row-label">重试次数</div>
                            <div class="mk-row-desc">0 = 不重试；按账号当天累计，换轮次不清零</div>
                        </div>
                        <div class="mk-row-control">
                            <NInputNumber v-model:value="form.maxAttempts" :min="0" :max="5" :step="1" size="small" />
                        </div>
                    </div>
                    <div class="mk-row">
                        <div class="mk-row-text">
                            <div class="mk-row-label">重试等待</div>
                            <div class="mk-row-desc">取它与同渠道间隔较晚者</div>
                        </div>
                        <div class="mk-row-control">
                            <div class="mk-range">
                                <NInputNumber v-model:value="form.retryGapMin" :min="1" :max="120" :step="5" size="small" />
                                <span class="mk-unit">分</span>
                            </div>
                        </div>
                    </div>
                </div>
                <div v-if="form" class="mk-card-foot">
                    同一渠道两个号按「各自记上次时刻」排队，排不下的留给复检与次日；资格问题与「今天领不到」的号当天不再自动打（后者次日重新分级），「请稍后手动重试」的 Trae 号由晚场限次翻案，逐号明细去「签到日志」页看
                </div>
                <div v-else-if="loading" class="mk-skeleton" aria-hidden="true">
                    <div v-for="row in 5" :key="row" class="mk-skeleton-row">
                        <span class="sk sk-label"></span>
                        <span class="sk sk-control"></span>
                    </div>
                </div>
                <div v-else class="mk-empty-line">配置还没读到，点右上「刷新」重试</div>
            </section>

            <section class="mk-card mk-round-makeup">
                <div class="mk-card-head">
                    <div>
                        <div class="mk-card-title">复检</div>
                        <div class="mk-card-sub">网关原窗口结束后 30 分钟起，只捡当天还没签上的号</div>
                    </div>
                </div>
                <div class="mk-params">
                    <div class="mk-row">
                        <div class="mk-row-text">
                            <div class="mk-row-label">复检起点</div>
                            <div class="mk-row-desc">{{ makeupStartHint }}</div>
                        </div>
                        <div class="mk-row-control">
                            <span class="mk-readonly">{{ makeupStartTime || '等待网关时间' }}</span>
                        </div>
                    </div>
                    <div class="mk-row">
                        <div class="mk-row-text">
                            <div class="mk-row-label">网关原窗口</div>
                            <div class="mk-row-desc">只作参考，Router 不再按它跑；读不到时复检不自动跑</div>
                        </div>
                        <div class="mk-row-control">
                            <span class="mk-readonly">{{ gatewayWindowText }}</span>
                        </div>
                    </div>
                </div>
            </section>

            <section class="mk-card mk-round-evening">
                <div class="mk-card-head">
                    <div>
                        <div class="mk-card-title">晚场（只补 Trae）</div>
                        <div class="mk-card-sub">白天被「暂时拒绝」的号 19:00–22:00 限次补试，22 点后绝不上游</div>
                    </div>
                </div>
                <div class="mk-params">
                    <div class="mk-row">
                        <div class="mk-row-text">
                            <div class="mk-row-label">晚场时段</div>
                            <div class="mk-row-desc">按渠道族生效（Trae 连 trae-cn 一起排）</div>
                        </div>
                        <div class="mk-row-control">
                            <span class="mk-readonly">{{ evening ? `${evening.startTime}–${evening.endTime}` : '—' }}</span>
                        </div>
                    </div>
                    <div class="mk-row">
                        <div class="mk-row-text">
                            <div class="mk-row-label">补试上限</div>
                            <div class="mk-row-desc">同一账号当晚最多补试几次</div>
                        </div>
                        <div class="mk-row-control">
                            <span class="mk-readonly">{{ evening?.maxAttempts ?? 2 }} 次</span>
                        </div>
                    </div>
                    <div class="mk-row">
                        <div class="mk-row-text">
                            <div class="mk-row-label">今日状态</div>
                            <div class="mk-row-desc">仍被拒的号留次日主轮重新分级</div>
                        </div>
                        <div class="mk-row-control">
                            <span class="mk-state" :class="evening?.finished ? 'is-off' : 'is-on'">
                                {{ evening?.finished ? '今天已收工' : '待命 / 补试中' }}
                            </span>
                        </div>
                    </div>
                </div>
            </section>
        </div>

        <!-- 签到范围：只展示，改范围在弹窗 -->
        <section class="mk-card">
            <div class="mk-card-head">
                <div>
                    <div class="mk-card-title">签到范围</div>
                    <div class="mk-card-sub">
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
            <div v-if="familyRows.length > 0" class="mk-provider-list">
                <span
                    v-for="row in familyRows"
                    :key="row.key"
                    class="mk-provider-chip"
                    :class="row.skipped ? 'is-skipped' : (row.done >= row.total ? 'is-done' : 'is-todo')"
                    :title="chipTitle(row)"
                >
                    {{ row.label }}<b>{{ row.done }}/{{ row.total }}</b>
                </span>
            </div>
            <div v-else class="mk-empty-line">渠道清单为空；网关签到中心没返回可签渠道</div>
        </section>

        <!-- 保存条：固定在页脚右侧 -->
        <div v-if="form" class="mk-savebar">
            <span class="mk-savebar-text">
                <template v-if="formDirty">有未保存的参数改动，保存后立即生效</template>
                <template v-else>当前参数已保存；「立即签到」不等定时</template>
            </span>
            <button class="btn small primary" :disabled="saving || !formDirty" @click="save">
                {{ saving ? '保存中…' : '保存' }}
            </button>
        </div>

        <!-- 防风控机制：把「为什么不会乱签」写清楚 -->
        <section class="mk-card">
            <div class="mk-card-head">
                <div>
                    <div class="mk-card-title">防风控机制</div>
                    <div class="mk-card-sub">错峰、串行、封顶与晚场兜底，避免触发上游风控</div>
                </div>
            </div>
            <div class="mk-guard-grid">
                <div class="mk-guard-item"><b>同渠道</b>两个号至少隔 {{ sameChannelGapMin ?? 10 }}~{{ sameChannelGapMax ?? 20 }} 分钟，按渠道各自记上次时刻</div>
                <div class="mk-guard-item"><b>跨渠道</b>只隔 {{ form?.gapSecMin ?? 0 }}~{{ form?.gapSecMax ?? 10 }} 秒，不同上游互相看不见</div>
                <div class="mk-guard-item"><b>串行</b>一次只签一个号，两轮不会同时跑</div>
                <div class="mk-guard-item"><b>错峰</b>每轮先按渠道分组洗牌，再轮流穿插，避免同渠道连续</div>
                <div class="mk-guard-item"><b>封顶</b>排不下的号留到次日，不在 {{ BOOT_END_TIME }} 之后硬签</div>
                <div class="mk-guard-item"><b>晚场</b>白天被 Trae「暂时拒绝」的号 19:00–22:00 限次补试（最多 {{ evening?.maxAttempts ?? 2 }} 次），22 点后绝不上游</div>
                <div class="mk-guard-item"><b>重启不连打</b>服务重启重排时带上各渠道今天已排的时刻，刚签过的渠道不会被提前再打</div>
                <div class="mk-guard-item"><b>手动轮续跑</b>「立即补签」被重启打断时，独立任务每 30 分钟接着跑剩余号（已签跳过、间隔照旧）</div>
            </div>
        </section>

        <!-- 网关：已不在链路里，压成一条 -->
        <section class="mk-gateway">
            <div class="mk-gateway-row">
                <span class="chip status" :class="gatewayChip.cls" :title="gatewayChip.title">
                    <i class="chip-dot"></i>{{ gatewayChip.text }}
                </span>
                <span class="mk-gateway-text">
                    网关定时签到已被 Router 停掉（主轮关、补签轮置空），每 5 分钟巡检；原窗口 {{ gatewayWindowText }} 只作参考
                </span>
                <button class="mk-link" type="button" @click="gatewayDetailOpen = !gatewayDetailOpen">
                    {{ gatewayDetailOpen ? '收起' : '查看条目' }}
                </button>
            </div>
            <div v-if="gatewayDetailOpen" class="mk-gateway-detail">
                <template v-if="!gateway">读取中…</template>
                <template v-else-if="!gateway.ok">网关不可达：{{ gateway.error || '网关没起或 Key 不对' }}</template>
                <template v-else-if="gateway.entries.length === 0">网关没有签到条目</template>
                <template v-else>
                    <div v-for="entry in gateway.entries" :key="entry.id" class="mk-gateway-entry">
                        <span class="mk-gateway-entry-name">{{ entry.displayLabel || entry.time }}</span>
                        <span class="mk-gateway-entry-meta">
                            {{ entry.providerCount }} 家 · 原窗口 {{ entry.time }}–{{ entry.timeEnd || '—' }}
                        </span>
                        <span class="mk-gateway-entry-state">
                            {{ entry.enabled === false && !entry.retryOpen ? '已停用' : (entry.retryOpen ? `补签 ${entry.retryTime}` : '补签已关') }}
                        </span>
                    </div>
                </template>
            </div>
        </section>

        <!-- 调整签到范围弹窗：逐渠道开关，底部一次保存 -->
        <div v-if="scopeOpen" class="acct-modal-mask" @click.self="closeScopeDraft">
            <div class="acct-modal scope-modal" role="dialog" aria-label="调整签到范围">
                <div class="acct-modal-head">
                    <div>
                        <div class="acct-modal-title">调整签到范围</div>
                        <div class="acct-modal-sub">
                            关掉的渠道 Router 不再去点（按渠道族生效，如 Trae 连 trae-cn 一起排）；
                            改动点「保存并关闭」才生效
                        </div>
                    </div>
                    <button class="btn small" @click="closeScopeDraft">取消</button>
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
    </div>
</template>

<style scoped>
/* ── 页面骨架 ─────────────────────────────────────────── */
.makeup-page {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.mk-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 0 2px;
}

.mk-toolbar-note {
    color: var(--muted);
    font-size: 12px;
}

.mk-toolbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-left: auto;
}

/* 白卡：12px 圆角 + 1px 柔边 + 顶部高光 + 两层阴影；顶部一条轮次色发丝线 */
.mk-card {
    --mk-accent: linear-gradient(90deg, rgba(79, 70, 229, 0.55) 0%, rgba(79, 70, 229, 0) 62%);
    position: relative;
    background-color: var(--panel);
    background-image: var(--vr-surface-grad);
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    box-shadow: var(--vr-card-shadow);
    overflow: hidden;
}

.mk-card::before {
    content: '';
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 2px;
    background: var(--mk-accent);
    pointer-events: none;
}

/* 三种轮次各自一条色线：主轮品牌靛蓝 / 复检信息蓝 / 晚场紫 */
.mk-round-main {
    --mk-accent: linear-gradient(90deg, rgba(79, 70, 229, 0.70) 0%, rgba(79, 70, 229, 0) 68%);
}

.mk-round-makeup {
    --mk-accent: linear-gradient(90deg, rgba(14, 165, 233, 0.68) 0%, rgba(14, 165, 233, 0) 68%);
}

.mk-round-evening {
    --mk-accent: linear-gradient(90deg, rgba(139, 92, 246, 0.68) 0%, rgba(139, 92, 246, 0) 68%);
}

/* 轮次卡标题前的小色点：与顶部色线同色，扫标题时先认出是哪一轮 */
.mk-round-main .mk-card-title::before,
.mk-round-makeup .mk-card-title::before,
.mk-round-evening .mk-card-title::before {
    content: '';
    display: inline-block;
    width: 7px;
    height: 7px;
    margin-right: 7px;
    border-radius: 50%;
    vertical-align: 1px;
}

.mk-round-main .mk-card-title::before {
    background: #4f46e5;
    box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.13);
}

.mk-round-makeup .mk-card-title::before {
    background: #0ea5e9;
    box-shadow: 0 0 0 3px rgba(14, 165, 233, 0.13);
}

.mk-round-evening .mk-card-title::before {
    background: #8b5cf6;
    box-shadow: 0 0 0 3px rgba(139, 92, 246, 0.13);
}

.mk-alert {
    padding: 8px 12px;
    border: 1px solid #fde68a;
    border-radius: var(--radius-sm);
    background: var(--warn-soft);
    color: #92400e;
    font-size: 12px;
}

.mk-alert.danger {
    border-color: #fecaca;
    background: var(--danger-soft);
    color: var(--danger);
}

/* ── 总开关卡：品牌软渐变英雄条 ───────────────────────── */
.mk-console {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 14px 18px;
    background-image:
        radial-gradient(560px 200px at 2% 0%, rgba(79, 70, 229, 0.10) 0%, rgba(79, 70, 229, 0) 72%),
        var(--vr-surface-grad);
}

.mk-switch {
    display: flex;
    align-items: center;
    gap: 12px;
}

.mk-switch-label {
    font-size: 14px;
    font-weight: 650;
    letter-spacing: -0.1px;
    color: var(--text);
}

.mk-switch-sub {
    margin-top: 2px;
    font-size: 12px;
    color: var(--muted);
}

.mk-today {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

/* 今日汇总胶囊：比普通徽章高一号，数字一眼扫得到 */
.mk-today .chip.status {
    height: 24px;
    padding: 0 10px;
    font-size: 11.5px;
    font-weight: 600;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.7);
}

/* ── 分区卡片头 ───────────────────────────────────────── */
.mk-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr);
    gap: 14px;
    align-items: start;
}

.mk-main {
    grid-row: span 2;
}

.mk-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px 10px;
    background: var(--vr-surface-head);
    border-bottom: 1px solid var(--line);
}

.mk-card-title {
    font-size: 13px;
    font-weight: 650;
    color: var(--text);
}

.mk-card-sub {
    margin-top: 3px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--muted);
}

/* 启用 / 停用状态胶囊 */
.mk-state {
    flex: none;
    display: inline-flex;
    align-items: center;
    height: 20px;
    padding: 0 8px;
    border-radius: 999px;
    border: 1px solid transparent;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.mk-state.is-on {
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    border-color: #c6ead8;
    color: #047857;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.7);
}

.mk-state.is-off {
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    border-color: #e2e7f1;
    color: var(--muted);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.7);
}

/* ── 一行一参数 ───────────────────────────────────────── */
.mk-params {
    display: flex;
    flex-direction: column;
}

.mk-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 20px;
    min-height: 44px;
    padding: 8px 16px;
    border-top: 1px solid var(--line);
    transition: background-color 0.15s ease;
}

.mk-row:hover {
    background: #f9fbff;
}

.mk-row:first-child {
    border-top: none;
}

.mk-row-text {
    min-width: 0;
    flex: 1;
}

.mk-row-label {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text);
}

.mk-row-desc {
    margin-top: 2px;
    font-size: 12px;
    line-height: 1.45;
    color: var(--muted);
}

.mk-row-control {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    min-width: 230px;
}

.mk-range {
    display: flex;
    align-items: center;
    gap: 5px;
}

.mk-range :deep(.n-input-number) {
    width: 82px;
}

.mk-range-sep {
    color: var(--faint);
    font-size: 12px;
}

.mk-unit {
    font-size: 11.5px;
    color: var(--muted);
}

.mk-convert {
    min-width: 92px;
    padding: 1px 7px;
    border-radius: 99px;
    background: rgba(79, 70, 229, 0.07);
    border: 1px solid rgba(79, 70, 229, 0.14);
    font-size: 11px;
    color: var(--brand);
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    text-align: right;
    white-space: nowrap;
}

.mk-time-input {
    width: 96px;
    padding: 4px 9px;
    border: 1px solid var(--line-strong);
    border-radius: var(--radius-xs);
    background: var(--panel);
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 13px;
    font-variant-numeric: tabular-nums;
    text-align: center;
}

.mk-time-input:focus {
    outline: none;
    border-color: var(--brand);
    box-shadow: var(--vr-focus);
}

.mk-readonly {
    display: inline-block;
    padding: 4px 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius-xs);
    background-color: var(--surface-2);
    background-image: linear-gradient(180deg, #ffffff 0%, #f7f9fe 100%);
    color: var(--text-soft);
    font-family: var(--font-mono);
    font-size: 12.5px;
    font-variant-numeric: tabular-nums;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.mk-empty-line {
    padding: 14px 16px;
    color: var(--muted);
    font-size: 12px;
}

.mk-card-foot {
    padding: 8px 16px 10px;
    border-top: 1px dashed var(--line);
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.55;
}

.mk-skeleton {
    padding: 6px 16px 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.mk-skeleton-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 24px;
    height: 36px;
}

.sk {
    display: block;
    height: 10px;
    border-radius: 999px;
    background-color: #edf0f7;
    background-image: linear-gradient(100deg, rgba(255, 255, 255, 0) 20%, rgba(99, 102, 241, 0.13) 48%, rgba(255, 255, 255, 0) 76%);
    background-repeat: no-repeat;
    background-size: 220% 100%;
    animation: mk-sk-sheen 1.5s var(--vr-ease) infinite;
}

.sk-label {
    width: 150px;
}

.sk-control {
    width: 120px;
}

@keyframes mk-sk-sheen {
    0% {
        background-position: 130% 0;
    }

    100% {
        background-position: -30% 0;
    }
}

/* ── 签到范围 ─────────────────────────────────────────── */
.mk-provider-list {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    padding: 12px 16px 14px;
}

.mk-provider-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 10px;
    border-radius: 999px;
    font-size: 11.5px;
    border: 1px solid transparent;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    border-color: #e2e7f1;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8);
    font-variant-numeric: tabular-nums;
    cursor: default;
    transition: border-color 0.18s var(--vr-ease), box-shadow 0.18s var(--vr-ease);
}

.mk-provider-chip:hover {
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8), 0 6px 14px -10px rgba(30, 41, 89, 0.35);
}

.mk-provider-chip.is-done {
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    border-color: #c6ead8;
    color: #047857;
}

.mk-provider-chip.is-todo {
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    border-color: #f5ddb0;
    color: #b45309;
}

.mk-provider-chip.is-skipped {
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    border-color: #e2e7f1;
    color: var(--muted);
    text-decoration: line-through;
}

.mk-provider-chip b {
    font-weight: 700;
}

.scope-dirty-btn {
    position: relative;
}

.scope-dirty-dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    margin-left: 5px;
    border-radius: 50%;
    background: var(--danger);
}

/* ── 保存条：贴底右侧的毛玻璃浮层 ─────────────────────── */
.mk-savebar {
    position: sticky;
    bottom: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 12px;
    padding: 9px 16px;
    border: 1px solid rgba(79, 70, 229, 0.16);
    border-radius: var(--radius);
    background-color: rgba(255, 255, 255, 0.92);
    background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.96) 0%, rgba(246, 249, 255, 0.90) 100%);
    box-shadow: var(--shadow-pop);
    -webkit-backdrop-filter: saturate(180%) blur(10px);
    backdrop-filter: saturate(180%) blur(10px);
}

.mk-savebar-text {
    font-size: 11.5px;
    color: var(--muted);
}

/* ── 防风控机制：一格一条小贴士 ───────────────────────── */
.mk-guard-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px 12px;
    padding: 12px 16px 14px;
}

.mk-guard-item {
    padding: 8px 11px;
    border: 1px solid var(--line);
    border-radius: var(--radius-xs);
    background: linear-gradient(180deg, #ffffff 0%, #f8fafe 100%);
    font-size: 12px;
    line-height: 1.55;
    color: var(--muted);
}

.mk-guard-item b {
    margin-right: 4px;
    color: var(--brand);
    font-weight: 600;
}

/* ── 网关说明条：中性软底 + 左侧细条 ───────────────────── */
.mk-gateway {
    border: 1px solid var(--line);
    border-left: 3px solid var(--line-strong);
    border-radius: var(--radius);
    background-color: var(--surface-2);
    background-image: linear-gradient(90deg, rgba(100, 116, 139, 0.05) 0%, rgba(255, 255, 255, 0) 70%);
    padding: 10px 14px;
}

.mk-gateway-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
}

.mk-gateway-text {
    flex: 1;
    min-width: 240px;
    font-size: 11.5px;
    color: var(--muted);
    line-height: 1.5;
}

.mk-link {
    border: none;
    background: none;
    padding: 0;
    font-size: 11.5px;
    color: var(--brand);
    cursor: pointer;
}

.mk-link:hover {
    text-decoration: underline;
}

.mk-gateway-detail {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px dashed var(--line);
    font-size: 12px;
    color: var(--text-soft);
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.mk-gateway-entry {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    font-variant-numeric: tabular-nums;
}

.mk-gateway-entry-name {
    font-weight: 600;
}

.mk-gateway-entry-meta {
    color: var(--muted);
    font-size: 11.5px;
}

.mk-gateway-entry-state {
    color: var(--muted);
    font-size: 11.5px;
}

/* ── 调整范围弹窗 ─────────────────────────────────────── */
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
    border-bottom: 1px solid var(--line);
    cursor: pointer;
}

.scope-row:last-child {
    border-bottom: none;
}

.scope-row.is-skipped .scope-row-name {
    color: var(--faint);
    text-decoration: line-through;
}

.scope-row.is-skipped .scope-row-count {
    color: var(--faint);
}

.scope-row-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.scope-row-members {
    flex: 1;
    font-size: 11px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.scope-row-count {
    font-size: 12px;
    color: var(--muted);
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
    color: var(--muted);
}

@media (max-width: 1280px) {
    .mk-grid {
        grid-template-columns: 1fr;
    }

    .mk-main {
        grid-row: auto;
    }

    .mk-guard-grid {
        grid-template-columns: 1fr;
    }
}

/* 减少动态效果：骨架只留静态底，参数行与芯片不再过渡 */
@media (prefers-reduced-motion: reduce) {
    .sk {
        animation: none;
        background-image: none;
    }

    .mk-row,
    .mk-provider-chip {
        transition: none;
    }
}
</style>
