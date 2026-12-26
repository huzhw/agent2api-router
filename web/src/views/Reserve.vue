<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInputNumber, NSwitch } from 'naive-ui';
import Icon from '../components/Icon.vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import { maskAccount, maskAccountName, maskOn } from '../mask.js';
import { providerTint } from '../providerTint.js';
import { fetchReserveStatus, runReserveRotate, saveReserveConfig, resetReserveThresholds, restoreReserveDefaults } from '../api.js';
import { askConfirm } from '../confirm.js';
import { fmtClock, fmtAmount } from '../format.js';

/**
 * 保留积分页：按渠道配「余额低于多少就跳过」，每天自动轮换成一个新值写回网关。
 *
 * 页面回答四件事：
 *   ① 开关与时刻 —— 总开关、每天几点轮换、今天跑没跑、正在跑没有；
 *   ② 每个渠道的区间 —— min / max（单位跟该渠道余额读数一致）、账号数、当前余额范围；
 *   ③ 今天实际会写成什么 —— 不写网关就能预览（后端按日期播种算好），以及按当前余额预计跳过几个号；
 *   ④ 最近一轮逐号结果 —— 写入 / 已一致 / 未改动 / 失败，失败带原因。
 *
 * 刻意不做的事：不在页面里直接算阈值（算法只有后端一份，页面只做预览与保存），
 * 也不在页面里拼 PATCH 请求（写网关只走任务的逐号串行通道）。
 */
// 空闲时 60 秒刷一次就够了：状态全是内存快照，余额快照本身也是后台任务 15 秒拉一次；
// 轮换进行中才需要跟紧（逐号结果一条条落），切 5 秒。
const REFRESH_IDLE_MS = 60000;
const REFRESH_RUNNING_MS = 5000;

const loading = ref(false);
const saving = ref(false);
const rotating = ref(false);
const error = ref('');
const notice = ref('');
const status = ref(null);
const revision = ref(null);
const nowMs = ref(Date.now());

/** 表单：开关 + 轮换时刻；渠道区间单独放 providerEdits（键 = 渠道 id）。 */
const form = ref({ enabled: false, dailyAt: '04:10' });
const providerEdits = ref({});
/** 上次装载的快照（脏检查用） */
const snapshot = ref('');
/** 折叠状态：按 provider 记，独立于接口快照，轮询不会把用户折叠的卡弹开 */
const collapsed = ref(new Set());
let timer = null;
/** 页面已卸载：异步拉取回来不再排下一次 */
let stopped = false;

/** 表单快照：脏检查只比「实际会被保存的形状」（空行 = 不配，不参与比较）。 */
function normalizedPayload() {
    const providers = {};
    for (const [provider, value] of Object.entries(providerEdits.value)) {
        const min = value?.min;
        const max = value?.max;
        const hasMin = min !== null && min !== undefined && min !== '';
        const hasMax = max !== null && max !== undefined && max !== '';
        if (!hasMin || !hasMax) {
            continue;
        }
        providers[provider] = { min: Number(min), max: Number(max) };
    }
    return {
        enabled: form.value.enabled === true,
        dailyAt: String(form.value.dailyAt ?? '').trim(),
        providers
    };
}

/** 用接口返回的配置重建表单（只在没有未保存修改时调用）。 */
function applyConfig(payload) {
    const conf = payload?.config ?? {};
    form.value = {
        enabled: conf.enabled === true,
        dailyAt: typeof conf.dailyAt === 'string' ? conf.dailyAt : '04:10'
    };
    const next = {};
    for (const row of payload?.providers ?? []) {
        const rule = conf.providers?.[row.provider] ?? null;
        next[row.provider] = {
            min: rule ? Number(rule.min) : null,
            max: rule ? Number(rule.max) : null
        };
    }
    providerEdits.value = next;
    snapshot.value = JSON.stringify(normalizedPayload());
}

/** 有未保存修改吗？ */
const dirty = computed(() => snapshot.value !== '' && JSON.stringify(normalizedPayload()) !== snapshot.value);

/**
 * 放弃本地改动、按服务端最新配置重载（409 后用它恢复）。
 * 409 时表单与版本号都是旧的一对：只刷版本号会留下「表单旧值 + 新版本号」，
 * 下次保存就静默覆盖别人的改动 —— 必须两者一起重载。
 */
async function reloadFromServer() {
    const ok = await askConfirm({
        title: '放弃未保存的区间改动？',
        text: '会按服务端最新配置重载本页表单，本地没保存的区间改动全部丢掉。',
        okText: '放弃并重载',
        tone: 'danger'
    });
    if (!ok) {
        return;
    }
    // 先把本地表单形状对齐服务端，dirty 变 false，pull 才会真正 applyConfig
    snapshot.value = JSON.stringify(normalizedPayload());
    error.value = '';
    notice.value = '';
    await pull();
}

/** 补齐渠道行：接口里新出现的渠道先给空编辑态（不影响脏检查 —— 空行不参与比较）。 */
function ensureRows(payload) {
    for (const row of payload?.providers ?? []) {
        if (!(row.provider in providerEdits.value)) {
            providerEdits.value[row.provider] = { min: null, max: null };
        }
    }
}

/** 重排下一次刷新：先清掉旧定时，再按当前状态选间隔（轮换中 5 秒跟紧，空闲 60 秒）。 */
function scheduleNext() {
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
    if (stopped) {
        return;
    }
    const runningNow = status.value?.running === true || rotating.value === true;
    timer = setTimeout(pull, runningNow ? REFRESH_RUNNING_MS : REFRESH_IDLE_MS);
}

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchReserveStatus();
        status.value = payload;
        nowMs.value = Date.now();
        // 后台轮换跑完了就把按钮状态放回来
        if (rotating.value && payload?.running !== true) {
            rotating.value = false;
        }
        // 版本号与表单必须同进同退：有未保存改动时只补新渠道行，版本号保持旧值 ——
        // 无条件刷新会让乐观锁失效（别人改过配置后本页表单还是旧值、版本号却已最新，保存不报 409 直接覆盖）。
        if (!dirty.value) {
            applyConfig(payload);
            revision.value = payload?.db?.revision ?? null;
        } else {
            ensureRows(payload);
        }
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
        // 每次拉完（含手动刷新 / 保存 / 轮换后的那次）都按最新状态重排下一次
        scheduleNext();
    }
}

/** 今日逐号结果合计：顶部数字概览与渠道卡小计同源，口径不会打架。 */
const todayCounts = computed(() => {
    const items = Array.isArray(status.value?.today?.items) ? status.value.today.items : [];
    return countResults(items);
});

/** 今天这一轮的状态：日期 + 已轮换 / 未轮换 + 上次完成时刻。 */
const todayState = computed(() => {
    const today = status.value?.today;
    if (!today) {
        return { label: '今天', text: '—', cls: 'muted', note: '' };
    }
    // 今天还没跑时，进度文件里留的是上一轮的日期：标成「上一轮」，不写成「今天」
    const hasRun = Boolean(today.date) && today.finishedAt > 0;
    return {
        label: today.doneToday ? `今天 ${today.date}` : (hasRun ? `上一轮 ${today.date}` : '今天'),
        text: today.doneToday ? '已轮换' : '未轮换',
        cls: today.doneToday ? 'ok' : 'muted',
        note: hasRun ? `上次 ${fmtClock(today.finishedAt)}` : '等待今天第一轮'
    };
});

/** 每个渠道的结果小计：写入 / 已一致 / 未改动 / 失败。 */
function countResults(items) {
    const counts = { done: 0, unchanged: 0, skipped: 0, failed: 0 };
    for (const item of items) {
        if (item.status in counts) {
            counts[item.status] += 1;
        }
    }
    return counts;
}

/**
 * 渠道卡：一卡一个渠道，把「区间配置」和「今天逐号结果」并在同一张卡里。
 * 结果按 provider 归组；结果里有、渠道表里没有的（跑完后账号被移除）也补一张卡，不静默丢。
 */
const channelCards = computed(() => {
    const items = status.value?.today?.items ?? [];
    const byProvider = new Map();
    for (const item of items) {
        const provider = String(item.provider ?? '');
        if (!byProvider.has(provider)) {
            byProvider.set(provider, []);
        }
        byProvider.get(provider).push(item);
    }
    const cards = (status.value?.providers ?? []).map(row => {
        const list = byProvider.get(row.provider) ?? [];
        return { ...row, items: list, counts: countResults(list) };
    });
    const known = new Set(cards.map(card => card.provider));
    for (const [provider, list] of byProvider) {
        if (known.has(provider)) {
            continue;
        }
        cards.push({
            provider,
            label: provider,
            rank: null,
            accountCount: 0,
            units: [],
            balanceMin: null,
            balanceMax: null,
            rule: null,
            thresholds: null,
            willSkip: 0,
            items: list,
            counts: countResults(list)
        });
    }
    return cards;
});

/** 点卡头折叠 / 展开一个渠道。 */
function toggleChannel(provider) {
    const next = new Set(collapsed.value);
    if (next.has(provider)) {
        next.delete(provider);
    } else {
        next.add(provider);
    }
    collapsed.value = next;
}

/** 所有渠道都折叠了吗？决定工具栏按钮是「折叠全部」还是「展开全部」。 */
const allCollapsed = computed(() => {
    const rows = channelCards.value;
    return rows.length > 0 && rows.every(row => collapsed.value.has(row.provider));
});

/** 一键折叠 / 展开全部渠道。 */
function toggleAll() {
    if (allCollapsed.value) {
        collapsed.value = new Set();
        return;
    }
    collapsed.value = new Set(channelCards.value.map(row => row.provider));
}

const STATUS_TEXT = {
    done: '已写入',
    unchanged: '已一致',
    // 「未改动」= 这个号没动（余额自动禁用规则）；与卡头「预计跳过」不是一回事
    skipped: '未改动',
    failed: '失败'
};
const STATUS_CLASS = {
    done: 'ok',
    unchanged: 'info',
    skipped: 'warn',
    failed: 'danger'
};

/** 渠道行：单位 / 余额范围拼成人话。 */
function rangeText(row) {
    if (row.balanceMin === null || row.balanceMax === null) {
        return '无读数';
    }
    const unit = (row.units ?? []).join('/');
    if (row.balanceMin === row.balanceMax) {
        return `${row.balanceMin}${unit}`;
    }
    return `${row.balanceMin} ~ ${row.balanceMax}${unit}`;
}

/** 今天实际阈值：几个不同值 + 档数。 */
function thresholdText(row) {
    if (!row.thresholds) {
        return '—';
    }
    const values = row.thresholds;
    if (values.length === 1) {
        return String(values[0]);
    }
    return `${values[0]} ~ ${values[values.length - 1]}（${values.length} 档）`;
}

/** 今日阈值区间（带单位）：区间编辑条右侧的实时预览用。 */
function thresholdRangeText(row) {
    if (!row.thresholds || row.thresholds.length === 0) {
        return '—';
    }
    const unit = (row.units ?? []).length === 1 ? ` ${row.units[0]}` : '';
    if (row.thresholds.length === 1) {
        return `${row.thresholds[0]}${unit}`;
    }
    return `${row.thresholds[0]} ~ ${row.thresholds[row.thresholds.length - 1]}${unit}`;
}

/**
 * 说明列：只写「这次真发生了什么」。
 * - 已一致：不重复写「已经一致，未写」（结果列已经说明），留空让表格安静；
 * - 写入：给「原 20 → 15」，一眼看出改了什么；
 * - 未改动 / 失败：原样保留后端说明。
 */
function noteText(item) {
    if (item.status === 'unchanged') {
        return '';
    }
    if (item.message) {
        return item.message;
    }
    if (item.status === 'done' && item.previous !== undefined && item.previous !== null) {
        return `原 ${item.previous} → ${item.threshold}`;
    }
    if (item.previous !== undefined && item.previous !== null) {
        return `原阈值 ${item.previous}`;
    }
    return '';
}

/** 说明列的悬浮提示：表格里省略或留空时，仍能看到后端原文。 */
function noteTitle(item) {
    if (item.message) {
        return item.message;
    }
    return noteText(item);
}

/** 逐号余额：不限 / 读数 + 单位 / 没读数；与「预计跳过」用同一份余额快照。 */
function balanceText(item) {
    const balance = item.balance;
    if (!balance) {
        return '—';
    }
    if (balance.unlimited === true) {
        return '不限';
    }
    const remaining = Number(balance.remaining);
    if (balance.remaining === null || balance.remaining === undefined || !Number.isFinite(remaining)) {
        return '—';
    }
    return `${fmtAmount(remaining)}${balance.unit ? ` ${balance.unit}` : ''}`;
}

/** 这个号今天会不会被网关跳过：余额低于本轮写入的阈值（纯展示，与后端 willSkip 同口径）。 */
function isBelowThreshold(item) {
    const balance = item.balance;
    if (!balance || balance.unlimited === true) {
        return false;
    }
    if (balance.remaining === null || balance.remaining === undefined) {
        return false;
    }
    const remaining = Number(balance.remaining);
    const threshold = Number(item.threshold);
    if (!Number.isFinite(remaining) || !Number.isFinite(threshold)) {
        return false;
    }
    return remaining < threshold;
}

/** 保存：把表单拼回 gatewayReserve，整块交给后端（版本锁 + 归一化）。 */
async function save() {
    if (saving.value) {
        return;
    }
    error.value = '';
    notice.value = '';
    const payload = normalizedPayload();
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(payload.dailyAt)) {
        error.value = '轮换时刻要写成 HH:MM（例如 04:10）';
        return;
    }
    for (const [provider, value] of Object.entries(providerEdits.value)) {
        const hasMin = value?.min !== null && value?.min !== undefined && value?.min !== '';
        const hasMax = value?.max !== null && value?.max !== undefined && value?.max !== '';
        if (hasMin !== hasMax) {
            error.value = `渠道「${provider}」的 min / max 要都填，或者都留空（= 不配这个渠道）`;
            return;
        }
    }
    if (payload.enabled && Object.keys(payload.providers).length === 0) {
        error.value = '开着总开关但一个渠道都没配，先给渠道填区间';
        return;
    }
    if (revision.value === null || revision.value === undefined) {
        error.value = '配置版本号还没读到，先点「刷新」再保存';
        return;
    }
    // 开关开着时保存会由后端立即按新配置逐号写网关，先问一句
    if (payload.enabled) {
        const ok = await askConfirm({
            title: '保存并立即重写今天的阈值？',
            text: '总开关开着，保存后后端会立刻按新配置对每个账号逐个写一次今天的网关阈值。',
            points: [`渠道数：${Object.keys(payload.providers).length} 个`, '逐号串行，期间请勿关闭页面'],
            okText: '保存并重写'
        });
        if (!ok) {
            return;
        }
    }
    saving.value = true;
    try {
        const saved = await saveReserveConfig(payload, revision.value);
        status.value = { ...(status.value ?? {}), config: saved.routing?.gatewayReserve ?? {} };
        revision.value = saved?.db?.revision ?? revision.value;
        // 表单就是刚保存的内容，先把快照对齐，再让 pull 用后端归一化后的形状覆盖
        snapshot.value = JSON.stringify(normalizedPayload());
        await pull();
        notice.value = saved.rotateStarted
            ? '已保存，正在按新配置重写今天的阈值（轮换期间页面每 5 秒刷新）'
            : '已保存；保存后立即轮换没启动（开关关着或没有渠道）';
        if (saved.rotateStarted) {
            rotating.value = true;
        }
    } catch (e) {
        error.value = e.status === 409 ? '别处已经改过配置：点「放弃改动重载」按服务端最新配置重载后再改' : (e.message || String(e));
    } finally {
        saving.value = false;
    }
}

/**
 * 停用 / 启用（2026-12-06）：只翻 enabled 一个字段保存，其余配置原样。
 * 停用只停定时轮换 —— 网关账号上已写入的阈值不会自动清，要清干净点「还原网关阈值」。
 *
 * 有未保存的区间改动时不允许直接切换：这个按钮保存的是服务端旧配置（不含表单里的编辑），
 * 切完再 pull 就会把没保存的区间改动静默冲掉。要先保存或先放弃改动。
 */
async function toggleEnabled() {
    if (saving.value) {
        return;
    }
    error.value = '';
    notice.value = '';
    if (dirty.value) {
        error.value = '有未保存的区间改动：先点「保存」，或点「放弃改动重载」再来切换开关';
        return;
    }
    const current = status.value?.config ?? {};
    const enabled = current.enabled === true;
    if (!enabled && Object.keys(current.providers ?? {}).length === 0) {
        error.value = '启用前先给渠道填区间（min / max）';
        return;
    }
    const next = { ...current, enabled: !enabled };
    if (revision.value === null || revision.value === undefined) {
        error.value = '配置版本号还没读到，先点「刷新」再操作';
        return;
    }
    // 开启方向会由后端立即按当前配置逐号写一次网关，先问一句（停用只写库，不拦）
    if (!enabled) {
        const ok = await askConfirm({
            title: '启用自动轮换？',
            text: '启用后会立即按当前配置对每个账号逐个写一次今天的阈值，此后每天到点再轮换。',
            points: ['逐号串行，期间请勿关闭页面', '已写入的阈值可以停用后用「还原网关阈值」撤销'],
            okText: '启用'
        });
        if (!ok) {
            return;
        }
    }
    saving.value = true;
    try {
        const saved = await saveReserveConfig(next, revision.value);
        status.value = { ...(status.value ?? {}), config: saved.routing?.gatewayReserve ?? {} };
        revision.value = saved?.db?.revision ?? revision.value;
        snapshot.value = JSON.stringify(next);
        await pull();
        notice.value = enabled
            ? '已停用：定时轮换不再跑，网关上已写入的阈值保持原样；要清干净点「还原网关阈值」'
            : '已启用：到点自动轮换（也可点「立即轮换」马上写）';
    } catch (e) {
        error.value = e.status === 409 ? '别处已经改过配置：点「放弃改动重载」按服务端最新配置重载后再操作' : (e.message || String(e));
    } finally {
        saving.value = false;
    }
}

/**
 * 还原网关阈值：只把保留积分写过、且当前阈值仍等于写入值的账号余额跳过组还原为网关缺省。
 * 区间限制 / 人工改过或无写入记录的号不动；移除后剩余条件组为空时不写（防写空关掉网关缺省）。
 * 只在停用状态下可用。逐号串行、写后回读；单号失败不中断，结果进 notice。
 */
const resetting = ref(false);
async function resetGateway() {
    if (resetting.value) {
        return;
    }
    // 二次确认：这个动作会对符合条件的账号逐个写网关（还原余额跳过组），误点代价大
    const ok = await askConfirm({
        title: '还原网关阈值？',
        text: '只还原「保留积分写入过、且当前阈值没被别人改过」的号：把它的余额跳过组还原回网关缺省。区间限制 / 人工写过、或没有保留积分写入记录的号一律不动。',
        points: ['只写满足条件的号（不是全部账号都写），写前读当前组、写后回读核对', '缺省无余额规则且移除后条件组为空的号会跳过，绝不写空组', '期间请勿关闭页面；只在总开关关着时可用'],
        okText: '还原',
        tone: 'danger'
    });
    if (!ok) {
        return;
    }
    error.value = '';
    notice.value = '';
    resetting.value = true;
    try {
        const result = await resetReserveThresholds();
        notice.value = '还原完成：还原 ' + (result.done ?? 0) + ' 个号 · 本来没有 ' + (result.none ?? 0)
            + ' · 跳过（非保留积分写入 / 已被改动 / 保护空组等，明细见结果表）' + (result.skipped ?? 0)
            + ((result.failed ?? 0) > 0 ? ' · 失败 ' + result.failed + ' 个（详情在逐号结果表，可再点一次只重试失败项）' : ' · 无失败');
        if ((result.failed ?? 0) > 0 || (result.done ?? 0) > 0) {
            await pull();
        }
    } catch (e) {
        error.value = e.status === 409 ? (e.message || '还原条件不满足') : (e.message || String(e));
    } finally {
        resetting.value = false;
    }
}

/**
 * 补回网关缺省余额规则：先预览（不改网关），确认后再写。
 * 预览结果留在页面上；「写回网关」只在预览有「待写」项时可用。
 */
const restoring = ref(false);
const restoreResult = ref(null);
async function restoreDefaults(dryRun) {
    if (restoring.value) {
        return;
    }
    // 真写网关（dryRun=false）要二次确认：逐号写限制器组，误点会改掉一批账号的网关配置
    if (dryRun !== true) {
        const pending = restoreResult.value?.wouldWrite ?? 0;
        const ok = await askConfirm({
            title: `把 ${pending} 个号写回网关？`,
            text: '按预览清单逐个写回「余额 < 1 → 跳过」。',
            points: ['会按顺序对每个号各写一次网关', '期间请勿关闭页面'],
            okText: '写回网关',
            tone: 'danger'
        });
        if (!ok) {
            return;
        }
    }
    error.value = '';
    notice.value = '';
    restoring.value = true;
    try {
        const result = await restoreReserveDefaults({ dryRun });
        restoreResult.value = result;
        if (result.dryRun) {
            notice.value = `预览完成：待写 ${result.wouldWrite ?? 0} 个号 · 已有 ${result.none ?? 0} · 跳过 ${result.skipped ?? 0}；确认无误再点「写回网关」`;
        } else {
            notice.value = `补回完成：写入 ${result.done ?? 0} 个号 · 失败 ${result.failed ?? 0} · 已有 ${result.none ?? 0} · 跳过 ${result.skipped ?? 0}`;
        }
    } catch (e) {
        error.value = e.status === 409 ? (e.message || '补回条件不满足') : (e.message || String(e));
    } finally {
        restoring.value = false;
    }
}

/** 补回清单里值得看的行：待写 / 已写 / 失败（已有与跳过只在汇总里给数）。 */
const restoreItems = computed(() => {
    const items = Array.isArray(restoreResult.value?.items) ? restoreResult.value.items : [];
    return items
        .filter(item => item.status === 'wouldWrite' || item.status === 'done' || item.status === 'failed')
        .slice(0, 200);
});

/** 手动轮换：force 区分「今天没跑过才跑」和「强制重跑今天」。 */
async function rotate(force) {
    if (rotating.value) {
        return;
    }
    // 两个方向都会逐号写网关：手动轮换只在今天没跑过时启动，强制重跑则无条件重写一遍
    let ok = false;
    if (force === true) {
        ok = await askConfirm({
            title: '强制重跑今天？',
            text: '会对每个账号逐个重写今天的余额阈值（取值按日期固定，值没变就不重复写）。',
            okText: '强制重跑',
            tone: 'danger'
        });
    } else {
        ok = await askConfirm({
            title: '立即开始今天的轮换？',
            text: '会按今天的取值对每个账号逐个写一次网关（余额低于阈值的号会被跳过）。',
            points: ['逐号串行，期间请勿关闭页面', '今天已经跑过则不会重复跑，要重跑用「强制重跑今天」'],
            okText: '立即轮换'
        });
    }
    if (!ok) {
        return;
    }
    error.value = '';
    notice.value = '';
    rotating.value = true;
    try {
        await runReserveRotate(force);
        notice.value = force ? '已开始强制重跑今天' : '已开始轮换';
        await pull();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        rotating.value = false;
    }
}

/** 刷新节奏说明：跟着实际间隔走，轮换中提示变密。 */
const refreshNote = computed(() => {
    const runningNow = status.value?.running === true || rotating.value === true;
    return runningNow ? '轮换中 · 每 5 秒刷新' : '每 60 秒刷新';
});

onMounted(() => {
    stopped = false;
    pull();
});

onBeforeUnmount(() => {
    stopped = true;
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
});
</script>

<template>
    <div class="reserve-page">
        <!-- 控制台：开关 + 轮换时刻 + 今日概览 -->
        <section class="rs-card">
            <div class="rs-console-top">
                <div class="rs-switch">
                    <NSwitch v-model:value="form.enabled" :disabled="saving" />
                    <div>
                        <div class="rs-switch-label">每天自动轮换</div>
                        <div class="rs-switch-sub">
                            {{ status?.running ? '正在跑本轮…' : (form.enabled ? '到点自动跑；保存后当天立刻写一遍' : '已关，只剩手动') }}
                        </div>
                    </div>
                </div>
                <div class="rs-time">
                    <span class="rs-time-label">轮换时刻</span>
                    <input v-model="form.dailyAt" class="rs-time-input" placeholder="04:10" />
                    <span class="rs-time-note">北京时间，避开签到与白天高峰</span>
                </div>
                <span class="rs-state" :class="todayState.cls">{{ todayState.label }} · {{ todayState.text }}</span>
            </div>

            <div class="rs-actions">
                <div class="rs-actions-group">
                    <span class="refresh-note">{{ refreshNote }} · {{ fmtClock(nowMs) }}</span>
                    <button class="btn small" @click="toggleAll">{{ allCollapsed ? '展开全部' : '折叠全部' }}</button>
                    <button v-if="dirty" class="btn small" :disabled="loading" title="放弃本页未保存的区间改动，按服务端最新配置重载" @click="reloadFromServer">
                        放弃改动重载
                    </button>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
                <i class="rs-actions-sep"></i>
                <div class="rs-actions-group">
                    <button class="btn small" :disabled="rotating" @click="rotate(false)">
                        {{ rotating ? '轮换中…' : '立即轮换' }}
                    </button>
                    <button class="btn small" :disabled="rotating" @click="rotate(true)">强制重跑今天</button>
                </div>
                <i class="rs-actions-sep"></i>
                <div class="rs-actions-group">
                    <button
                        class="btn small"
                        :class="(status?.config?.enabled) ? 'danger-text' : 'primary'"
                        :disabled="saving"
                        :title="(status?.config?.enabled) ? '停用后定时轮换不再跑，网关上已写入的阈值保持原样' : '启用后按配置每天到点轮换'"
                        @click="toggleEnabled"
                    >{{ saving ? '处理中…' : ((status?.config?.enabled) ? '停用' : '启用') }}</button>
                    <button
                        class="btn small danger-text"
                        :disabled="resetting || (status?.config?.enabled) === true"
                        :title="(status?.config?.enabled) ? '停用后才能还原（开着会被轮换写回）' : '只还原保留积分写入过且当前阈值未被改动的号，账号回到网关缺省（缺省含余额跳过的补回「余额 < 1 → 跳过」）；区间限制/人工写过或无记录的不动，移除后条件组为空的不写'"
                        @click="resetGateway"
                    >{{ resetting ? '还原中…' : '还原网关阈值' }}</button>
                    <button
                        class="btn small"
                        :disabled="restoring || (status?.config?.enabled) === true"
                        :title="(status?.config?.enabled) ? '停用后才能补回（开着会被轮换改写）' : '只预览不改网关：列出缺省被写空、该补回余额跳过规则的号'"
                        @click="restoreDefaults(true)"
                    >{{ restoring ? '处理中…' : '预览补回清单' }}</button>
                    <button
                        class="btn small danger-text"
                        :disabled="restoring || (restoreResult?.wouldWrite ?? 0) === 0"
                        title="把预览清单里的号逐个写回「余额 < 1 → 跳过」（写网关，先看预览）"
                        @click="restoreDefaults(false)"
                    >写回网关{{ (restoreResult?.wouldWrite ?? 0) > 0 ? `（${restoreResult.wouldWrite}）` : '' }}</button>
                </div>
            </div>

            <div class="rs-stats">
                <div class="rs-stat">
                    <span class="rs-stat-label">{{ todayState.label }}</span>
                    <span class="rs-stat-value" :class="todayState.cls">{{ todayState.text }}</span>
                    <span class="rs-stat-note">{{ todayState.note }}</span>
                </div>
                <div class="rs-stat">
                    <span class="rs-stat-label">写入</span>
                    <span class="rs-stat-value" :class="todayCounts.done > 0 ? 'ok' : 'muted'">{{ todayCounts.done }}</span>
                    <span class="rs-stat-note">阈值已改并回读核对</span>
                </div>
                <div class="rs-stat">
                    <span class="rs-stat-label">已一致</span>
                    <span class="rs-stat-value" :class="todayCounts.unchanged > 0 ? 'info' : 'muted'">{{ todayCounts.unchanged }}</span>
                    <span class="rs-stat-note">原本就是今天的新值</span>
                </div>
                <div class="rs-stat">
                    <span class="rs-stat-label">未改动</span>
                    <span class="rs-stat-value" :class="todayCounts.skipped > 0 ? 'warn' : 'muted'">{{ todayCounts.skipped }}</span>
                    <span class="rs-stat-note">余额自动禁用规则，没动它</span>
                </div>
                <div class="rs-stat">
                    <span class="rs-stat-label">失败</span>
                    <span class="rs-stat-value" :class="todayCounts.failed > 0 ? 'danger' : 'muted'">{{ todayCounts.failed }}</span>
                    <span class="rs-stat-note">原因见渠道卡说明列</span>
                </div>
            </div>
        </section>

        <div v-if="error" class="rs-alert danger">{{ error }}</div>
        <div v-else-if="notice" class="rs-alert">{{ notice }}</div>

        <!-- 补回网关缺省余额规则：预览清单 / 写入结果 -->
        <section v-if="restoreResult" class="rs-card rs-restore">
            <div class="rs-restore-head">
                <b>{{ restoreResult.dryRun ? '预览（未写网关）' : '已写入网关' }}</b>
                <span class="rs-restore-sum">
                    {{ restoreResult.dryRun ? `待写 ${restoreResult.wouldWrite ?? 0}` : `写入 ${restoreResult.done ?? 0}` }} ·
                    已有 {{ restoreResult.none ?? 0 }} · 跳过 {{ restoreResult.skipped ?? 0 }} · 失败 {{ restoreResult.failed ?? 0 }}
                </span>
                <button class="btn small" @click="restoreResult = null">收起</button>
            </div>
            <div v-if="restoreItems.length === 0" class="rs-restore-empty">没有需要补回的号。</div>
            <ul v-else class="rs-restore-list">
                <li v-for="item in restoreItems" :key="item.accountId">
                    <span class="rs-mono">{{ item.provider }}</span>
                    <span>{{ maskAccountName(item.name) }}</span>
                    <span class="rs-restore-state">{{ item.status === 'wouldWrite' ? '待写' : (item.status === 'done' ? '已写' : '失败') }}</span>
                    <span class="rs-restore-msg">{{ item.message ?? '' }}</span>
                </li>
            </ul>
        </section>

        <!-- 渠道区间配置 -->
        <section class="rs-card">
            <div class="rs-groups-head">
                <div>
                    <div class="rs-groups-title">渠道区间</div>
                    <div class="rs-groups-sub">
                        单位跟各渠道余额读数一致（百分比渠道填 2~5，积分渠道按量级）；留空 = 这个渠道不配。
                        只改「余额低于阈值跳过」这一条，Token 规则与其它条件组原样保留。
                    </div>
                </div>
            </div>

            <div class="rs-config-scroll">
                <!-- 配置表头：渠道区间与今日进度同一行读 -->
                <div class="rs-config-head">
                    <span>渠道</span>
                    <span class="ta-right">账号</span>
                    <span class="ta-right">余额范围</span>
                    <span class="ta-right">今日阈值</span>
                    <span>阈值区间（min ~ max）</span>
                    <span class="ta-right">预计跳过</span>
                    <span class="ta-right">今日结果</span>
                    <span></span>
                </div>

                <div v-if="!status && loading" class="rs-skeleton" aria-hidden="true">
                    <div v-for="row in 4" :key="row" class="rs-skeleton-row">
                        <span class="sk sk-name"></span>
                        <span class="sk sk-meta"></span>
                        <span class="sk sk-badge"></span>
                    </div>
                </div>

                <div v-else-if="channelCards.length === 0" class="rs-empty">
                    <span class="rs-empty-icon"><Icon name="sliders" /></span>
                    <p>渠道还没加载出来</p>
                    <span>稍等或点「刷新」</span>
                </div>

                <div v-else class="rs-group-list">
                    <section
                        v-for="row in channelCards"
                        :key="row.provider"
                        class="rs-group"
                        :style="providerTint(row.provider)"
                    >
                        <div class="rs-config-row">
                            <div class="rs-channel-cell" @click="toggleChannel(row.provider)">
                                <span class="rs-rank" :class="{ muted: !row.rank }">{{ row.rank ? `#${row.rank}` : '—' }}</span>
                                <span class="rs-logo">
                                    <ProviderLogo :provider="row.provider" :label="row.label" :size="20" :radius="5" />
                                </span>
                                <div class="rs-channel-text">
                                    <div class="rs-band-top">
                                        <span class="rs-name" :title="row.label">{{ row.label }}</span>
                                        <span class="rs-id" :title="row.provider">{{ row.provider }}</span>
                                        <span
                                            v-if="(row.members?.length ?? 1) > 1"
                                            class="rs-family"
                                            :title="'同家上游的插件条目归一族，继承同一档保留积分区间：' + (row.members || []).join('、')"
                                        >族 {{ (row.members || []).length }}</span>
                                    </div>
                                    <div v-if="(row.members?.length ?? 1) > 1" class="rs-channel-sub" :title="(row.members || []).join(' / ')">
                                        成员 {{ (row.members || []).join(' / ') }}
                                    </div>
                                </div>
                            </div>
                            <div class="rs-cell rs-num-cell">{{ row.accountCount }} 个号</div>
                            <div class="rs-cell rs-num-cell" :title="rangeText(row)">{{ rangeText(row) }}</div>
                            <div class="rs-cell rs-num-cell">
                                <b v-if="row.thresholds" class="rs-plan-value">{{ thresholdText(row) }}</b>
                                <template v-else>—</template>
                            </div>
                            <div class="rs-config-cell">
                                <template v-if="providerEdits[row.provider]">
                                    <NInputNumber
                                        v-model:value="providerEdits[row.provider].min"
                                        size="small"
                                        :min="0"
                                        :step="1"
                                        :precision="2"
                                        placeholder="不配"
                                        class="rs-num"
                                    />
                                    <span class="rs-config-tilde">~</span>
                                    <NInputNumber
                                        v-model:value="providerEdits[row.provider].max"
                                        size="small"
                                        :min="0"
                                        :step="1"
                                        :precision="2"
                                        placeholder="不配"
                                        class="rs-num"
                                    />
                                </template>
                                <span v-else class="rs-config-hint">兜底卡只展示结果</span>
                            </div>
                            <div class="rs-cell">
                                <span v-if="row.rule" class="rs-badge" :class="row.willSkip > 0 ? 'warn' : 'ok'" title="按当前余额快照统计：余额低于今天阈值的号，网关调度时会跳过">
                                    <i class="chip-dot"></i>预计跳过 {{ row.willSkip }} 个
                                </span>
                                <span v-else class="rs-badge muted"><i class="chip-dot"></i>未配置</span>
                            </div>
                            <div class="rs-cell rs-result-line">
                                <template v-if="row.items.length > 0">
                                    <b class="done">{{ row.counts.done }}</b> 写入 ·
                                    <b class="unchanged">{{ row.counts.unchanged }}</b> 一致 ·
                                    <b class="skipped">{{ row.counts.skipped }}</b> 未改
                                    <template v-if="row.counts.failed > 0"> · <b class="failed">{{ row.counts.failed }}</b> 失败</template>
                                </template>
                                <span v-else class="rs-result-none">—</span>
                            </div>
                            <button class="rs-fold" type="button" :title="collapsed.has(row.provider) ? '展开逐号' : '收起逐号'" @click="toggleChannel(row.provider)">
                                {{ collapsed.has(row.provider) ? '▸' : '▾' }}
                            </button>
                        </div>

                        <div v-if="!collapsed.has(row.provider)" class="rs-detail">
                            <div v-if="providerEdits[row.provider]" class="rs-config-note">
                                <span class="rs-config-hint">
                                    <template v-if="row.thresholds">
                                        今天会写成 <b>{{ thresholdRangeText(row) }}</b>（{{ row.thresholds.length }} 档）
                                    </template>
                                    <template v-else-if="row.rule">今天还没跑到这个渠道；保存或点「立即轮换」</template>
                                    <template v-else>填上区间并保存后，这个渠道才参与轮换</template>
                                </span>
                            </div>
                            <div class="rs-table-wrap">
                                <table class="rs-table">
                                    <colgroup>
                                        <col class="col-account" />
                                        <col class="col-balance" />
                                        <col class="col-threshold" />
                                        <col class="col-result" />
                                        <col class="col-note" />
                                    </colgroup>
                                    <thead>
                                        <tr>
                                            <th>账号</th>
                                            <th class="ta-right">余额</th>
                                            <th class="ta-right">阈值</th>
                                            <th>结果</th>
                                            <th>说明</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        <tr v-for="item in row.items" :key="item.accountId" :class="{ 'rs-row-low': isBelowThreshold(item) }">
                                            <td class="rs-account-cell">
                                                <div class="rs-acct-name" :title="maskOn ? maskAccount(item.accountId) : item.accountId">{{ maskOn ? maskAccountName(item.name) : item.name }}</div>
                                                <div class="rs-acct-sub">
                                                    <span v-if="item.uid" class="rs-sub-item" title="账号 uid">uid {{ maskOn ? maskAccount(item.uid) : item.uid }}</span>
                                                    <span class="rs-sub-item rs-mono" title="账号 ID 后 8 位">{{ maskOn ? maskAccount(item.shortId) : item.shortId }}</span>
                                                </div>
                                            </td>
                                            <td
                                                class="ta-right rs-mono"
                                                :class="{ 'rs-balance-low': isBelowThreshold(item) }"
                                                :title="isBelowThreshold(item) ? `余额低于今天阈值 ${item.threshold}，网关会跳过这个号` : ''"
                                            >{{ balanceText(item) }}</td>
                                            <td class="ta-right rs-mono">
                                                {{ item.threshold }}<span v-if="row.units.length === 1" class="rs-unit">{{ row.units[0] }}</span>
                                            </td>
                                            <td>
                                                <span class="rs-badge" :class="STATUS_CLASS[item.status] ?? 'muted'">
                                                    <i class="chip-dot"></i>{{ STATUS_TEXT[item.status] ?? item.status }}
                                                </span>
                                            </td>
                                            <td class="rs-note" :title="noteTitle(item)">{{ noteText(item) || '—' }}</td>
                                        </tr>
                                        <tr v-if="row.items.length === 0">
                                            <td colspan="5" class="rs-row-empty">
                                                {{ row.rule ? '今天还没跑到这个渠道；保存或点「立即轮换」' : '这个渠道没配区间；填上区间并保存后才会参与轮换' }}
                                            </td>
                                        </tr>
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    </section>
                </div>
            </div>
        </section>

        <!-- 保存条：固定在页脚右侧 -->
        <div class="rs-savebar">
            <span class="rs-savebar-text">
                <template v-if="dirty">有未保存的区间改动，保存后按新配置轮换</template>
                <template v-else>当前配置已保存；「立即轮换」不等定时</template>
            </span>
            <button class="btn small primary" :disabled="saving || !dirty" @click="save">
                {{ saving ? '保存中…' : '保存' }}
            </button>
        </div>
    </div>
</template>

<style scoped>
/* ── 页面骨架 ─────────────────────────────────────────── */
.reserve-page {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.rs-card {
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 46%, #fafbfe 100%);
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
    overflow: hidden;
}

.rs-alert {
    padding: 8px 12px;
    border: 1px solid #fde68a;
    border-radius: var(--radius-sm);
    background: var(--warn-soft);
    color: #92400e;
    font-size: 12px;
}

.rs-alert.danger {
    border-color: #fecaca;
    background: var(--danger-soft);
    color: var(--danger);
}

.rs-mono {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
}

/* ── 控制台 ───────────────────────────────────────────── */
.rs-console-top {
    display: flex;
    align-items: center;
    gap: 24px;
    flex-wrap: wrap;
    padding: 12px 16px;
}

.rs-switch {
    display: flex;
    align-items: center;
    gap: 10px;
}

.rs-switch-label {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.rs-switch-sub {
    margin-top: 2px;
    font-size: 12px;
    color: var(--muted);
}

.rs-time {
    display: flex;
    align-items: center;
    gap: 8px;
}

.rs-time-label {
    font-size: 12px;
    color: var(--muted);
}

.rs-time-input {
    width: 76px;
    padding: 4px 8px;
    border: 1px solid var(--line-strong);
    border-radius: var(--radius-xs);
    background: var(--panel);
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 13px;
    font-variant-numeric: tabular-nums;
    text-align: center;
}

.rs-time-input:focus {
    outline: none;
    border-color: var(--brand);
    box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.12);
}

.rs-time-note {
    font-size: 11.5px;
    color: var(--muted);
}

.rs-state {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    height: 20px;
    padding: 0 9px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--text-soft);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.rs-state.ok {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
}

.rs-state.info {
    border-color: #c4e5f8;
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    color: #0369a1;
}

.rs-state.warn {
    border-color: #f5ddb0;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    color: #b45309;
}

.rs-state.danger {
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
}

.rs-state.muted {
    color: var(--muted);
}

/* 动作条：按钮按用途分三组，组间细竖线 */
.rs-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding: 8px 16px;
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.rs-actions-group {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

.rs-actions-sep {
    width: 1px;
    height: 16px;
    background: var(--line-strong);
    margin: 0 2px;
}

/* 今日数字：五格等分，数字右对齐 */
.rs-stats {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, #fdfeff 0%, #f8faff 100%);
}

.rs-stat {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    padding: 9px 16px;
}

.rs-stat + .rs-stat {
    border-left: 1px solid var(--line);
}

.rs-stat-label {
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.rs-stat-value {
    font-size: 16px;
    font-weight: 700;
    line-height: 1.25;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.rs-stat-value.ok {
    color: var(--ok);
}

.rs-stat-value.info {
    color: var(--info);
}

.rs-stat-value.warn {
    color: var(--warn);
}

.rs-stat-value.danger {
    color: var(--danger);
}

.rs-stat-value.muted {
    color: var(--faint);
}

.rs-stat-note {
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

/* ── 补回清单 ─────────────────────────────────────────── */
.rs-restore {
    padding: 12px 16px;
}

.rs-restore-head {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
}

.rs-restore-sum {
    color: var(--muted);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
}

.rs-restore-head .btn {
    margin-left: auto;
}

.rs-restore-empty {
    margin-top: 8px;
    color: var(--muted);
    font-size: 12px;
}

.rs-restore-list {
    margin: 10px 0 0;
    padding: 0 0 0 2px;
    list-style: none;
    max-height: 320px;
    overflow: auto;
    font-size: 12px;
}

.rs-restore-list li {
    display: flex;
    gap: 10px;
    align-items: baseline;
    padding: 5px 0;
    border-bottom: 1px solid var(--line);
}

.rs-restore-list li:last-child {
    border-bottom: none;
}

.rs-restore-state {
    flex: none;
    color: var(--text-soft);
    font-weight: 600;
}

.rs-restore-msg {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--muted);
}

/* ── 渠道区间：分区头 ─────────────────────────────────── */
.rs-groups-head {
    padding: 12px 16px 10px;
    border-bottom: 1px solid var(--line);
}

.rs-groups-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.rs-groups-sub {
    margin-top: 3px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--muted);
}

.rs-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 32px 16px;
    color: var(--muted);
    text-align: center;
    background-image:
        radial-gradient(260px 120px at 50% 0%, rgba(79, 70, 229, 0.06) 0%, rgba(79, 70, 229, 0) 72%),
        linear-gradient(180deg, #ffffff 0%, #f8faff 100%);
}

.rs-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 40px;
    height: 40px;
    border: 1px solid #e0e7ff;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.05),
        0 10px 22px -14px rgba(79, 70, 229, 0.5);
}

.rs-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.rs-empty p {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-soft);
}

.rs-empty span {
    font-size: 12px;
}

.rs-skeleton {
    padding: 12px 16px 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.rs-skeleton-row {
    display: flex;
    align-items: center;
    gap: 20px;
    height: 52px;
    padding: 0 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--panel);
}

.sk {
    display: block;
    height: 10px;
    border-radius: 999px;
    background: linear-gradient(100deg, #eef1f6 20%, #f8faff 42%, #eef1f6 64%);
    background-size: 220% 100%;
    animation: rs-sk-shimmer 1.4s linear infinite;
}

.sk-name {
    width: 140px;
}

.sk-meta {
    flex: 1;
}

.sk-badge {
    width: 80px;
}

@keyframes rs-sk-shimmer {
    0% {
        background-position: 130% 0;
    }

    100% {
        background-position: -30% 0;
    }
}

.rs-group-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 16px 14px;
}

/* 一个渠道（族）一张卡：白底 + 细边，渠道色只落在 logo 底与左侧细条上 */
.rs-group {
    --ch-h: 232;
    border: 1px solid #e4e9f3;
    border-left: 3px solid hsl(var(--ch-h), 45%, 78%);
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 52%, #fafbfe 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.035),
        0 12px 26px -24px rgba(30, 41, 89, 0.28);
    overflow: hidden;
    transition: box-shadow 0.18s ease, transform 0.18s ease;
}

@media (hover: hover) {
    .rs-group:hover {
        transform: translateY(-1px);
        box-shadow:
            inset 0 1px 0 rgba(255, 255, 255, 0.9),
            0 2px 4px rgba(16, 24, 40, 0.05),
            0 16px 30px -22px rgba(30, 41, 89, 0.30);
    }
}

/* 卡头渠道格：排名 + logo + 名称纵向两行（名称行再分「名字 / id / 族」） */
.rs-channel-cell {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    cursor: pointer;
}

.rs-channel-text {
    min-width: 0;
    flex: 1;
}

.rs-channel-sub {
    margin-top: 2px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--faint);
    font-family: var(--font-mono);
    font-size: 10.5px;
}

.rs-rank {
    flex: 0 0 auto;
    min-width: 32px;
    padding: 1px 6px;
    border: 1px solid var(--line);
    border-radius: var(--radius-xs);
    background: var(--surface-2);
    color: var(--text-soft);
    font-family: var(--font-mono);
    font-size: 10.5px;
    font-weight: 600;
    text-align: center;
}

.rs-rank.muted {
    color: var(--faint);
    font-weight: 500;
}

.rs-logo {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border: 1px solid hsl(var(--ch-h), 42%, 88%);
    border-radius: var(--radius-xs);
    background: linear-gradient(160deg, hsl(var(--ch-h), 70%, 98%) 0%, hsl(var(--ch-h), 55%, 94%) 100%);
    box-shadow: inset 0 1px 0 #ffffff;
}

.rs-band-top {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.rs-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.rs-id {
    flex: none;
    padding: 0 7px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--muted);
    font-family: var(--font-mono);
    font-size: 10px;
    line-height: 16px;
    white-space: nowrap;
}

.rs-family {
    flex: none;
    padding: 0 7px;
    border: 1px solid #bbf7d0;
    border-radius: 999px;
    background: var(--ok-soft);
    color: var(--ok);
    font-size: 10px;
    line-height: 16px;
    white-space: nowrap;
}

.rs-plan-value {
    color: var(--brand);
    font-weight: 600;
}

.rs-result-line {
    font-size: 10.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.rs-result-line b {
    font-weight: 700;
}

.rs-result-line b.done {
    color: var(--ok);
}

.rs-result-line b.unchanged {
    color: var(--info);
}

.rs-result-line b.skipped {
    color: var(--warn);
}

.rs-result-line b.failed {
    color: var(--danger);
}

.rs-fold {
    color: var(--faint);
    font-size: 11px;
}

/* 状态胶囊 */
.rs-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 20px;
    padding: 0 8px;
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 500;
    letter-spacing: 0.01em;
    line-height: 1;
    white-space: nowrap;
}

.rs-badge.ok {
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    border-color: #c6ead8;
    color: #047857;
}

.rs-badge.warn {
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    border-color: #f5ddb0;
    color: #b45309;
}

.rs-badge.info {
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    border-color: #c4e5f8;
    color: #0369a1;
}

.rs-badge.danger {
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    border-color: #f6c9c9;
    color: #b91c1c;
}

.rs-badge.muted {
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    border-color: #e2e7f1;
    color: var(--muted);
}

/* ── 区间编辑行 ───────────────────────────────────────── */
.rs-config-tilde {
    color: var(--faint);
    font-size: 12px;
}

.rs-num {
    width: 104px;
}

.rs-num:focus-within {
    border-radius: var(--radius-xs);
    box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.16);
}

.rs-config-hint {
    margin-left: auto;
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
}

.rs-config-hint b {
    color: var(--brand);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

/* ── 逐号结果表 ───────────────────────────────────────── */
.rs-table-wrap {
    overflow: auto;
}

.rs-table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
}

/* 逐号表列宽一律百分比：宽屏不把「说明」拉成一条长空白带，窄屏也不出横条 */
.rs-table col.col-account {
    width: 26%;
}

.rs-table col.col-balance {
    width: 14%;
}

.rs-table col.col-threshold {
    width: 10%;
}

.rs-table col.col-result {
    width: 10%;
}

.rs-table col.col-note {
    width: auto;
}

.rs-table th {
    height: 32px;
    padding: 0 12px;
    text-align: left;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
    letter-spacing: 0.04em;
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    border-top: 0;
    border-bottom: 1px solid var(--line);
    white-space: nowrap;
}

.rs-table th.ta-right {
    text-align: right;
}

.rs-table td {
    height: 38px;
    padding: 6px 12px;
    font-size: 12.5px;
    color: var(--text-soft);
    border-bottom: 1px solid var(--line);
    vertical-align: middle;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.rs-table tbody tr:hover td {
    background: #f3f7ff;
}

.rs-table tbody tr:last-child td {
    border-bottom: 0;
}

.rs-table td.ta-right {
    text-align: right;
}

/* 余额低于今天阈值：左边一条琥珀竖线，与卡头「预计跳过」对上 */
.rs-table tbody tr.rs-row-low td:first-child {
    box-shadow: inset 3px 0 0 #f59e0b;
}

.rs-balance-low {
    color: #b45309;
    font-weight: 600;
}

.rs-unit {
    margin-left: 3px;
    font-size: 10px;
    color: var(--muted);
}

.rs-account-cell {
    overflow: hidden;
}

.rs-sub-item {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.rs-acct-name {
    font-weight: 600;
    font-size: 12.5px;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.rs-acct-sub {
    margin-top: 1px;
    display: flex;
    gap: 8px;
    font-size: 10px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
}

.rs-note {
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.rs-row-empty {
    padding: 16px 12px;
    text-align: center;
    color: var(--muted);
    font-size: 12px;
}

/* ── 保存条 ───────────────────────────────────────────── */
.rs-savebar {
    position: sticky;
    bottom: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 12px;
    padding: 9px 16px;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.94) 0%, rgba(249, 251, 255, 0.92) 100%);
    box-shadow: 0 2px 6px rgba(16, 24, 40, 0.06), 0 20px 44px -24px rgba(30, 41, 89, 0.30);
    backdrop-filter: blur(6px);
}

.rs-savebar-text {
    font-size: 11.5px;
    color: var(--muted);
}

/* 配置表八列：渠道 / 账号 / 余额范围 / 今日阈值 / 区间输入 / 预计跳过 / 今日结果 / 展开 */
.rs-config-head,
.rs-config-row {
    display: grid;
    grid-template-columns: minmax(210px, 2.2fr) 64px 84px 84px minmax(190px, 1.5fr) 68px 86px 26px;
    align-items: center;
    gap: 12px;
    width: 100%;
}

.rs-config-head {
    padding: 8px 12px;
    font-size: 11px;
    font-weight: 600;
    color: var(--muted);
    letter-spacing: 0.04em;
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    border-bottom: 1px solid var(--line);
}

.rs-config-row {
    padding: 10px 12px;
    transition: background-color 0.15s ease;
}

@media (hover: hover) {
    .rs-config-row:hover {
        background: #f7f9ff;
    }
}

/* 配置行里不可编辑的读数格：单行省略，数字列右对齐（与表头同一口径） */
.rs-cell {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 11.5px;
    color: var(--text-soft);
}

.rs-num-cell {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

.rs-config-cell {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.rs-config-cell .rs-num {
    width: 74px;
}

.rs-config-tilde {
    color: var(--faint);
}

/* 展开后的逐号区：与配置行之间一条细线，内容左右留白与行内一致 */
.rs-detail {
    border-top: 1px solid var(--line);
    padding: 0 12px 10px;
}

.rs-config-note {
    padding: 8px 0 6px;
}

/* 配置区横向滚动容器：八列有最小宽度，窄屏在卡片内横滚而不是撑破页面 */
.rs-config-scroll {
    overflow-x: auto;
}

/* 没有今日结果时的占位：淡灰，不抢视线 */
.rs-result-none {
    color: var(--faint);
}

@media (max-width: 1280px) {
    .rs-stats {
        grid-template-columns: repeat(3, minmax(0, 1fr));
    }

    .rs-stat:nth-child(4) {
        border-left: none;
    }

    /* 窄屏把账号列收窄一点，给说明列留出可读宽度（都用百分比） */
    .rs-table col.col-account {
        width: 24%;
    }
}

@media (prefers-reduced-motion: reduce) {
    .rs-group,
    .rs-group:hover {
        transition: none;
        transform: none;
    }

    .rs-config-row {
        transition: none;
    }

    .sk {
        animation: none;
    }
}
</style>
