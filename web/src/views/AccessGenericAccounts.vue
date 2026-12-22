<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccess, fetchAccessAccounts } from '../api.js';
import { fmtDateTime, fmtDuration } from '../format.js';
import { maskAccount, maskAccountName } from '../mask.js';
import { accessLabelOf, ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';

/**
 * 通用账号与额度（给没有专属页面的接入用）。
 *
 * 这一页管什么：某一家接入的全部账号 —— 状态 / 是否可路由 / 到期 / 冷却 / 余额 / 按模型额度桶。
 *
 * 数据从哪来：
 * - 账号读数：GET /api/router/access/accounts?access=<id>（接入层合并视图里该接入的号）；
 * - 接入本身：GET /api/router/access 的 list 里 id 匹配的那一行，用来判「接入不存在 / 已停用」。
 *
 * 口径（红线）：
 * - 额度读不到写「—」，绝不拿 0 冒充未知（remaining / used / total 为 null 即未查询）；
 * - 账号标识走全局脱敏 maskAccount / maskAccountName，与其它页面一致。
 */
const props = defineProps({
    accessId: { type: String, required: true }
});

const REFRESH_MS = 20000;

/** 账号读数（接口原样） */
const payload = ref(null);
/** 接入登记里本接入那一行（判存在 / 停用用） */
const accessRow = ref(null);
/** 接入清单是否拿到：没拿到 = 不能断定「不存在」，页面只写读数失败，不乱扣帽子 */
const accessKnown = ref(false);
const loading = ref(false);
const error = ref('');
const pulledAt = ref(0);
let timer = null;

const label = computed(() => accessLabelOf(props.accessId));

/** 接入是否登记过：清单拿到、且没有这个 id = 不存在 */
const exists = computed(() => accessKnown.value && accessRow.value !== null);

/** 接入是否启用：只有明确 true 才算启用 */
const enabled = computed(() => accessRow.value?.enabled === true);

/** 账号清单 */
const accounts = computed(() => {
    const list = payload.value?.accounts;
    if (!Array.isArray(list)) {
        return [];
    }
    return list;
});

/** 页首 KPI（纯展示汇总）：可路由 / 余额已读 / 额度桶条目；不改账号状态判定 */
const kpi = computed(() => {
    let routable = 0;
    let balanceKnown = 0;
    let buckets = 0;
    let modelLimits = 0;
    for (const account of accounts.value) {
        if (account?.routable === true) {
            routable += 1;
        }
        if (account?.balance?.unlimited === true
            || (account?.balance?.remaining !== null && account?.balance?.remaining !== undefined)) {
            balanceKnown += 1;
        }
        buckets += quotaRows(account).length;
        modelLimits += modelLimitRows(account).length;
    }
    return { routable, balanceKnown, buckets, modelLimits };
});

/**
 * 池内账号（只读 · 选号在面板）：适配器把面板的逐号 × 模型 24h 额度窗口挂在账号 meta 上。
 * Router 不定号、不逐号冷却，这块只给排查「哪个号没额度 / 被冷却」用。
 */
const poolAccounts = computed(() => {
    for (const account of accounts.value) {
        const list = account?.meta?.poolAccounts;
        if (Array.isArray(list) && list.length > 0) {
            return list;
        }
    }
    return [];
});

/** 逐号积分（面板账号段 + hub remain；与 24h 额度窗口口径不同，单独一行展示） */
const poolCredits = computed(() => {
    for (const account of accounts.value) {
        const list = account?.meta?.poolCredits;
        if (Array.isArray(list) && list.length > 0) {
            return list;
        }
    }
    return [];
});

/** 逐号积分一行文案：账号段 + 数值（未知写「—」） */
const creditsLine = computed(() => {
    const parts = [];
    for (const row of poolCredits.value) {
        const name = displayOr(row?.account, '（未标段）');
        let value = '—';
        if (row?.total !== null && row?.total !== undefined) {
            value = fmtExact(row.total);
        }
        parts.push(`${name} ${value}`);
    }
    return parts.join(' · ');
});

/** 接口层面的读数错误（接入没登记 / 快照还没合并 / 该接入同步报错） */
const readError = computed(() => {
    const text = payload.value?.error;
    if (typeof text === 'string') {
        return text;
    }
    return '';
});

/** 错误转人话 */
function errorText(e) {
    if (e && typeof e.message === 'string' && e.message !== '') {
        return e.message;
    }
    return String(e);
}

/** 时间戳归一：非法 / 缺值一律 0（0 = 没有这个时刻） */
function toNumber(value) {
    const num = Number(value);
    if (Number.isFinite(num)) {
        return num;
    }
    return 0;
}

/** 文本兜底：空串 / 缺值换成占位文案（纯取值兜底，单层） */
function displayOr(value, fallback) {
    const text = String(value ?? '').trim();
    if (text === '') {
        return fallback;
    }
    return text;
}

/**
 * 精确数值：余额 / 额度一律显示到个位 —— 不折万 / 亿、不加单位、不加千分位。
 * 空值 / 非法值写「—」，不拿 0 冒充。
 */
function fmtExact(value) {
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return '—';
    }
    return String(Math.round(number));
}

/**
 * 余额读数：balance 为 null 或 remaining 为 null = 未查询 → 「—」；
 * unlimited = true 写「不限量」；否则只显示数值（精确到个位，不折万 / 亿、不加单位）。
 * 不拼上游单位（credit 这类英文单位只会添乱）；百分比读数保留 %。
 * 有总量（balance.total）时写成「剩余 / 总量」，让「还剩多少」一眼看得出来。
 */
function balanceText(balance) {
    if (!balance || typeof balance !== 'object') {
        return '—';
    }
    if (balance.unlimited === true) {
        return '不限量';
    }
    if (balance.remaining === null || balance.remaining === undefined) {
        return '—';
    }
    const unit = typeof balance.unit === 'string' ? balance.unit.trim() : '';
    const amount = fmtExact(balance.remaining);
    if (unit === '%') {
        return `${amount}%`;
    }
    if (balance.total !== null && balance.total !== undefined && Number(balance.total) > 0) {
        return `${amount} / ${fmtExact(balance.total)}`;
    }
    return amount;
}

/** 余额悬停：来源与读数时刻（有就给，没有不编） */
function balanceTitle(balance) {
    if (!balance || typeof balance !== 'object') {
        return '这家接入没有上报余额读数';
    }
    const lines = [];
    if (typeof balance.source === 'string' && balance.source !== '') {
        lines.push(`来源：${balance.source}`);
    }
    if (balance.at) {
        lines.push(`读数时刻：${fmtDateTime(balance.at)}`);
    }
    if (balance.remaining === null || balance.remaining === undefined) {
        lines.push('上游没有给出数值（未查询），不是 0');
    }
    if (lines.length === 0) {
        return '余额读数';
    }
    return lines.join('\n');
}

/** 这个号此刻在冷却里吗：coolingUntil 晚于当前时刻（接入侧冷却或 Router 本侧冷却，接口已取更晚的） */
function isCooling(account) {
    const until = toNumber(account?.coolingUntil);
    return until > 0 && until > Date.now();
}

/**
 * 状态徽章：status 是契约层的固定词表（active / limited / disabled / expired / relogin / unverified / unknown）。
 * 认不出的状态原样显示，配色走中性 —— 不猜业务含义。
 * Router 本侧冷却（失败锁 / 出口连带）优先于快照的「正常」：锁着的号不能看着还能用。
 */
function statusOf(account) {
    const status = String(account?.status ?? '').toLowerCase();
    if (status === 'disabled') {
        return { text: '已停用', cls: 'muted' };
    }
    if (status === 'relogin') {
        return { text: '要重登', cls: 'warn' };
    }
    if (status === 'expired') {
        return { text: '已过期', cls: 'danger' };
    }
    if (isCooling(account)) {
        return { text: '冷却中', cls: 'warn' };
    }
    if (status === 'active') {
        return { text: '正常', cls: 'ok' };
    }
    if (status === 'limited') {
        return { text: '限流中', cls: 'warn' };
    }
    if (status === 'unverified') {
        return { text: '未验证', cls: 'muted' };
    }
    if (status === '') {
        return { text: '—', cls: 'muted' };
    }
    return { text: status, cls: 'muted' };
}

/** 可路由：布尔直接映射；缺字段写「—」；冷却中单独写「冷却中」 */
function routableText(account) {
    if (typeof account?.routable !== 'boolean') {
        return '—';
    }
    if (account.routable) {
        return '可路由';
    }
    if (isCooling(account)) {
        return '冷却中';
    }
    return '不参与';
}

/** 可路由徽章配色：可路由 ok / 冷却中 warn / 其余 muted */
function routableClass(account) {
    if (account?.routable === true) {
        return 'ok';
    }
    if (isCooling(account)) {
        return 'warn';
    }
    return 'muted';
}

/**
 * 代理文案：适配器把账号出口挂在 meta.proxy（source / label / host / port / error）。
 * 没有这份读数写「—」（不猜直连）；有读数时展示直连或 host:port。
 */
function proxyText(account) {
    const proxy = account?.meta?.proxy;
    if (!proxy || typeof proxy !== 'object') {
        return '—';
    }
    if (proxy.error) {
        return '代理不可用';
    }
    if (proxy.label) {
        return String(proxy.label);
    }
    if (proxy.source === 'direct') {
        return '直连';
    }
    if (proxy.host && proxy.port) {
        return `${proxy.host}:${proxy.port}`;
    }
    return '—';
}

/** 代理悬停：口径 + 原因（有错误时写错误） */
function proxyTitle(account) {
    const proxy = account?.meta?.proxy;
    if (!proxy || typeof proxy !== 'object') {
        return '没有代理读数';
    }
    if (proxy.error) {
        return `代理不可用：${proxy.error}`;
    }
    if (proxy.source === 'direct') {
        return '直连（该号没有配置代理）';
    }
    return `当前：${proxy.label || `${proxy.host}:${proxy.port}`}（来源 ${proxy.source || 'custom'}）`;
}

/** 凭证到期：没有到期时间写「—」；已过期 / 剩余时长分档说人话 */
function expiryText(account) {
    const at = toNumber(account?.expiresAt);
    if (!at) {
        return '—';
    }
    const left = at - Date.now();
    if (left <= 0) {
        return '已过期';
    }
    return fmtDuration(left);
}

function expiryTitle(account) {
    const at = toNumber(account?.expiresAt);
    if (!at) {
        return '没有凭证到期时间';
    }
    return `凭证到期 ${fmtDateTime(at)}`;
}

/**
 * 积分到期：该号最快到期的一笔有余额积分包（上游给的读数，接口已算好）。
 * 没有读数写「—」（读不到就是不知道，不拿 0 冒充）；已过期的写「已过期」。
 */
function creditExpiryText(account) {
    const at = toNumber(account?.creditExpiry?.at);
    if (!at) {
        return '—';
    }
    const left = at - Date.now();
    if (left <= 0) {
        return '已过期';
    }
    return fmtDuration(left);
}

/** 积分到期悬停：到期时刻 + 那一笔还剩多少 + 读数时刻 */
function creditExpiryTitle(account) {
    const info = account?.creditExpiry;
    const at = toNumber(info?.at);
    if (!at) {
        return '没有积分到期读数';
    }
    const lines = [`积分到期 ${fmtDateTime(at)}`];
    if (info?.source) {
        lines.push(`来源：${info.source}`);
    }
    if (info?.remain !== null && info?.remain !== undefined) {
        lines.push(`该笔剩 ${fmtExact(info.remain)}${info?.unit ? ` ${info.unit}` : ''}`);
    }
    const snapshotAt = toNumber(info?.snapshotAt);
    if (snapshotAt) {
        lines.push(`积分快照时刻 ${fmtDateTime(snapshotAt)}`);
    }
    return lines.join('\n');
}

/** 冷却：没有冷却时刻或已过写「—」 */
function coolingText(account) {
    const until = toNumber(account?.coolingUntil);
    if (!until) {
        return '—';
    }
    const left = until - Date.now();
    if (left <= 0) {
        return '—';
    }
    return fmtDuration(left);
}

function coolingTitle(account) {
    const until = toNumber(account?.coolingUntil);
    if (!until) {
        return '没有冷却';
    }
    const lines = [`冷却至 ${fmtDateTime(until)}`];
    const reason = typeof account?.coolingReason === 'string' ? account.coolingReason.trim() : '';
    if (reason !== '') {
        lines.push(`原因：${reason}`);
    }
    return lines.join('\n');
}

/**
 * 模型简称：与日报管家「限 · dp · 12-23 12:04」同口径
 * （deepseek→dp、glm→glm、minimax→mm；其余取第一段前 8 个字符）。
 */
function modelShort(model) {
    const text = String(model ?? '').toLowerCase();
    if (!text) {
        return '';
    }
    if (text.includes('deepseek')) {
        return 'dp';
    }
    if (text.includes('glm')) {
        return 'glm';
    }
    if (text.includes('grok')) {
        return 'grok';
    }
    if (text.includes('kimi')) {
        return 'kimi';
    }
    if (text.includes('qwen')) {
        return 'qwen';
    }
    if (text.includes('minimax')) {
        return 'mm';
    }
    return text.split(/[-_.]/)[0].slice(0, 8);
}

/**
 * 模型级限流行：hub 面板快照挂在 meta.modelCooldowns（按模型冷却，只取还没到期的）与
 * meta.disabledModels（hub 看板人工禁用）。只影响该号该模型，同号其它模型照常。
 * 读不到（没配面板密码 / 还没同步）返回空数组 —— 页面写「—」，不编数字。
 */
function modelLimitRows(account) {
    const meta = account?.meta;
    const now = Date.now();
    const rows = [];
    const seen = new Set();
    const cooldowns = Array.isArray(meta?.modelCooldowns) ? meta.modelCooldowns : [];
    for (const item of cooldowns) {
        const model = typeof item?.model === 'string' ? item.model : '';
        const until = toNumber(item?.expiresAt);
        if (!model || until <= now) {
            continue;
        }
        seen.add(model.toLowerCase());
        rows.push({
            model,
            until,
            cappedAt: toNumber(item?.cappedAt),
            disabled: false
        });
    }
    const disabled = Array.isArray(meta?.disabledModels) ? meta.disabledModels : [];
    for (const item of disabled) {
        const model = typeof item === 'string' ? item : '';
        if (!model || seen.has(model.toLowerCase())) {
            continue;
        }
        seen.add(model.toLowerCase());
        rows.push({ model, until: 0, cappedAt: 0, disabled: true });
    }
    return rows;
}

/** 模型级限流短文案：额度用满（6004）/ 上游限流 + 恢复时刻；人工禁用写「已禁用」 */
function modelLimitText(limit) {
    if (limit?.disabled === true) {
        return '已禁用';
    }
    const kind = limit?.cappedAt > 0 ? '额度用满' : '限流';
    return `${kind}至 ${shortDateTime(limit?.until)}`;
}

/** 模型级限流悬停：模型全名 + 恢复时刻 + 撞线时刻（额度用满时） */
function modelLimitTitle(limit) {
    if (limit?.disabled === true) {
        return `模型：${limit.model}\nhub 看板里人工禁用（同号其它模型照常）`;
    }
    const lines = [`模型：${limit.model}`, `恢复：${fmtDateTime(limit.until)}`];
    if (limit?.cappedAt) {
        lines.push(`撞线时刻：${fmtDateTime(limit.cappedAt)}（上游 6004 额度用满）`);
    }
    return lines.join('\n');
}

/** 短时间文案：MM-DD HH:mm（日报管家「限 · dp · 12-23 12:04」同款） */
function shortDateTime(at) {
    const date = new Date(toNumber(at));
    if (Number.isNaN(date.getTime())) {
        return '—';
    }
    const pad = (value) => String(value).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 按模型额度桶：remaining 为 null 写「—」 */
function quotaRows(account) {
    const list = account?.quotas;
    if (!Array.isArray(list)) {
        return [];
    }
    return list.filter(bucket => bucket && typeof bucket.model === 'string' && bucket.model !== '');
}

/** 额度桶的一行文案：剩余 / 总量（各自可能未知，未知写「—」） */
function quotaLine(bucket) {
    let remaining = '—';
    if (bucket?.remaining !== null && bucket?.remaining !== undefined) {
        remaining = fmtExact(bucket.remaining);
    }
    let total = '—';
    if (bucket?.total !== null && bucket?.total !== undefined) {
        total = fmtExact(bucket.total);
    }
    return `${remaining} / ${total}`;
}

/** 额度桶悬停：已用 + 到期 */
function quotaTitle(bucket) {
    const lines = [`模型：${bucket?.model ?? '—'}`];
    if (bucket?.used !== null && bucket?.used !== undefined) {
        lines.push(`已用：${fmtExact(bucket.used)}`);
    }
    if (bucket?.expiresAt) {
        lines.push(`到期：${fmtDateTime(bucket.expiresAt)}`);
    }
    return lines.join('\n');
}

/** 池内账号的 24h 窗口一行：已用 / 预算（各自可能未知，未知写「—」） */
function windowLine(window) {
    let used = '—';
    if (window?.used !== null && window?.used !== undefined) {
        used = fmtExact(window.used);
    }
    let budget = '—';
    if (window?.budget !== null && window?.budget !== undefined) {
        budget = fmtExact(window.budget);
    }
    return `${used} / ${budget}`;
}

/** 窗口悬停：剩余 / 占比 / 重置时刻 / 是否估算 */
function windowTitle(window) {
    const lines = [`模型：${window?.model ?? '—'}`];
    if (window?.remaining !== null && window?.remaining !== undefined) {
        lines.push(`剩余：${fmtExact(window.remaining)}`);
    }
    if (window?.usedPct !== null && window?.usedPct !== undefined) {
        lines.push(`已用占比：${window.usedPct}%`);
    }
    if (window?.resetAtMs) {
        lines.push(`重置：${fmtDateTime(window.resetAtMs)}`);
    }
    if (window?.cooling === true) {
        lines.push('状态：冷却中');
    }
    if (window?.estimated === true) {
        lines.push('读数：估算值');
    }
    return lines.join('\n');
}

/** 这个号有没有窗口在冷却 */
function poolCooling(entry) {
    const windows = Array.isArray(entry?.windows) ? entry.windows : [];
    return windows.some(window => window?.cooling === true);
}

/** 这个号最近的重置时刻（取各窗口里最早的；没有写「—」） */
function poolResetText(entry) {
    const windows = Array.isArray(entry?.windows) ? entry.windows : [];
    let earliest = 0;
    for (const window of windows) {
        const at = toNumber(window?.resetAtMs);
        if (at > 0 && (earliest === 0 || at < earliest)) {
            earliest = at;
        }
    }
    if (earliest === 0) {
        return '—';
    }
    return fmtDateTime(earliest);
}

/** 渠道显示名：走共享层（复合键 → 标签，非 Agent2API 追加接入名） */
function channelText(account) {
    const provider = typeof account?.provider === 'string' ? account.provider : '';
    if (provider) {
        return providerLabel(provider, { withAccess: false });
    }
    return displayOr(account?.channelId, '—');
}

/** 账号显示名：名字走 maskAccountName，没有名字用 id 的脱敏值兜底 */
function accountName(account) {
    const name = maskAccountName(account?.name);
    if (name) {
        return name;
    }
    return displayOr(maskAccount(account?.id), '—');
}

/** 拉读数：账号读数与接入登记一起拉；失败保留上次数据并摆出错误原文 */
async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const [accessPayload, accountsPayload] = await Promise.all([
            fetchAccess().catch(() => null),
            fetchAccessAccounts(props.accessId)
        ]);
        const list = accessPayload?.list;
        if (Array.isArray(list)) {
            accessKnown.value = true;
            accessRow.value = list.find(item => item && item.id === props.accessId) ?? null;
        }
        payload.value = accountsPayload;
        pulledAt.value = Date.now();
    } catch (e) {
        error.value = errorText(e);
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    // 渠道标签：与其它页面共用同一份共享层（读不到不影响账号表）
    ensureChannelMeta().catch(() => {});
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
    <div class="ax-page">
        <p class="ax-intro">
            {{ label }} 的账号与额度（只读）：状态 · 可路由 · 凭证到期 · 冷却 · 余额 · 积分到期 · 按模型额度 / 限流。
            额度口径是上游账号自己的余额读数，不是网关 key 的配额；读不到写「—」，不拿 0 冒充。
            「凭证到期」是登录令牌的到期时间；「积分到期」是最快到期的那笔有余额积分包；按模型额度那一列里的「到期」是额度本身的到期，三者不是一回事。
            「冷却」含 Router 本侧失败锁（悬停看原因）；「按模型额度 / 限流」一列：上游给了逐模型额度桶就显示剩余 / 总量，WorkBuddy 上游不给逐模型额度，显示 hub 的模型级限流（如 dp · 额度用满至 12-23 12:04，只限该号该模型，同号其它模型照常）。
        </p>

        <div v-if="error" class="ax-alert danger" role="alert">
            <span class="ax-alert-title">读取账号读数失败</span>
            <span class="ax-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>

        <section class="ax-panel">
            <header class="ax-panel-head">
                <div class="ax-panel-ident">
                    <span class="ax-mark">{{ label.slice(0, 2) }}</span>
                    <div class="ax-panel-text">
                        <div class="ax-panel-title">
                            账号与额度
                            <span class="ax-panel-id mono" :title="accessId">{{ accessId }}</span>
                        </div>
                        <div class="ax-panel-sub">
                            共 {{ accounts.length }} 个号 · 接入类型 {{ displayOr(accessRow?.kind, '—') }} · 只读 · 额度读不到写「—」
                        </div>
                    </div>
                </div>
                <div class="ax-panel-actions">
                    <span class="refresh-note">每 20 秒自动刷新 · 更新于 {{ pulledAt ? fmtDateTime(pulledAt) : '—' }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </header>

            <!-- 页首 KPI：只做展示汇总，状态 / 余额口径仍走原字段 -->
            <div v-if="exists && enabled && accounts.length > 0" class="ax-kpis">
                <span class="ax-kpi">账号 <strong>{{ accounts.length }}</strong></span>
                <span class="ax-kpi ok">可路由 <strong>{{ kpi.routable }}</strong></span>
                <span class="ax-kpi info">余额已读 <strong>{{ kpi.balanceKnown }}</strong></span>
                <span class="ax-kpi">额度桶 <strong>{{ kpi.buckets }}</strong></span>
                <span v-if="kpi.modelLimits > 0" class="ax-kpi">模型限流 <strong>{{ kpi.modelLimits }}</strong></span>
            </div>

            <div v-if="loading && !payload" class="ax-empty">
                <span class="ax-empty-title">正在读取账号…</span>
                <span class="ax-empty-text">第一次拉取 /api/router/access/accounts，稍等片刻。</span>
            </div>
            <!-- 接入清单没读到 ≠ 接入没登记：fetchAccess 失败被吞掉了，别乱扣「没有登记」的帽子 -->
            <div v-else-if="!accessKnown" class="ax-empty">
                <span class="ax-empty-title">接入清单没读到</span>
                <span class="ax-empty-text">
                    接口返回里没有接入清单（后端旧版本，或刚才那次刷新失败）。点右上角「刷新」重试；
                    一直读不到先去「定时任务」页看接入同步那一行的报错。
                </span>
            </div>
            <div v-else-if="!exists" class="ax-empty">
                <span class="ax-empty-title">接入「{{ accessId }}」没有登记</span>
                <span class="ax-empty-text">
                    配置 routing.access 里没有这一家，或适配器创建失败（启动日志里有原因）。
                    加一家的步骤见「接入登记」页底部的说明。
                </span>
            </div>
            <div v-else-if="!enabled" class="ax-empty">
                <span class="ax-empty-title">接入已停用</span>
                <span class="ax-empty-text">
                    停用只影响 Router 选路，接入层的账号快照仍在。要看得先到「接入登记」（或本接入的总览页）把开关打开。
                </span>
            </div>
            <div v-else-if="readError" class="ax-empty">
                <span class="ax-empty-title">这一轮账号读数失败</span>
                <span class="ax-empty-text">{{ readError }}（点右上角「刷新」重试；读数恢复后这里自动出表）</span>
            </div>
            <div v-else-if="accounts.length === 0" class="ax-empty">
                <span class="ax-empty-title">这家接入还没有账号</span>
                <span class="ax-empty-text">接入同步成功但没读到号：到它自己的控制台加账号，同步后这里就会出现。</span>
            </div>
            <div v-else class="ax-scroll">
                <table class="ax-table">
                    <colgroup>
                        <col style="width: 15%" />
                        <col style="width: 7%" />
                        <col style="width: 7%" />
                        <col style="width: 7%" />
                        <col style="width: 7%" />
                        <col style="width: 7%" />
                        <col style="width: 8%" />
                        <col style="width: 9%" />
                        <col style="width: 33%" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>账号</th>
                            <th>状态</th>
                            <th>可路由</th>
                            <th title="账号出口代理（适配器从上游配置只读映射）">代理</th>
                            <th>凭证到期</th>
                            <th>冷却</th>
                            <th class="ta-right">余额</th>
                            <th class="ta-right" title="该号最快到期的一笔有余额积分包（读上游积分快照）；没有到期读数写 —">积分到期</th>
                            <th>按模型额度 / 限流</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="account in accounts" :key="account.id">
                            <td class="ax-cell-ident">
                                <div class="ax-ident-main" :title="maskAccount(account.id)">{{ accountName(account) }}</div>
                                <div class="ax-ident-sub">
                                    <span class="mono" :title="maskAccount(account.id)">{{ maskAccount(account.id) }}</span>
                                    <span class="ax-ident-sep">·</span>
                                    <span class="ellipsis" :title="account.provider || account.channelId">{{ channelText(account) }}</span>
                                </div>
                            </td>
                            <td>
                                <span class="chip" :class="statusOf(account).cls">{{ statusOf(account).text }}</span>
                                <span v-if="account.needsRelogin" class="ax-subflag">需重登</span>
                            </td>
                            <td>
                                <span class="chip" :class="routableClass(account)">{{ routableText(account) }}</span>
                            </td>
                            <td :title="proxyTitle(account)">
                                <span class="ellipsis">{{ proxyText(account) }}</span>
                            </td>
                            <td class="mono" :title="expiryTitle(account)">{{ expiryText(account) }}</td>
                            <td class="mono" :title="coolingTitle(account)">{{ coolingText(account) }}</td>
                            <td class="num ta-right" :title="balanceTitle(account.balance)">{{ balanceText(account.balance) }}</td>
                            <td class="num ta-right" :title="creditExpiryTitle(account)">{{ creditExpiryText(account) }}</td>
                            <td class="ax-cell-quota">
                                <span v-if="quotaRows(account).length === 0 && modelLimitRows(account).length === 0" class="muted-text">—</span>
                                <div v-else class="ax-buckets">
                                    <div
                                        v-for="bucket in quotaRows(account)"
                                        :key="bucket.model"
                                        class="ax-bucket"
                                        :title="quotaTitle(bucket)"
                                    >
                                        <span class="ax-bucket-model ellipsis">{{ bucket.model }}</span>
                                        <span class="ax-bucket-num">{{ quotaLine(bucket) }}</span>
                                    </div>
                                    <div
                                        v-for="limit in modelLimitRows(account)"
                                        :key="`lim-${limit.model}`"
                                        class="ax-bucket"
                                        :title="modelLimitTitle(limit)"
                                    >
                                        <span class="ax-bucket-model ellipsis">{{ modelShort(limit.model) }}</span>
                                        <span class="ax-bucket-num">{{ modelLimitText(limit) }}</span>
                                    </div>
                                </div>
                            </td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <div class="ax-foot">
                <span>只读 · 账号增删与授权在 {{ label }} 自己的控制台操作</span>
                <span>额度读不到写「—」，不拿 0 冒充未知</span>
            </div>
        </section>

        <!-- 池内账号（只读）：适配器把面板的逐号读数挂在账号 meta 上时才出；Router 不定号、不逐号冷却 -->
        <section v-if="poolAccounts.length > 0 || poolCredits.length > 0" class="ax-panel">
            <div class="ax-toolbar">
                <span class="ax-toolbar-note">
                    池内账号（只读 · 选号在面板）· 共 {{ poolAccounts.length }} 个号
                </span>
                <div class="ax-toolbar-actions">
                    <span class="refresh-note">24h 额度窗口与逐号积分都读自面板；Router 不参与选号与逐号冷却</span>
                </div>
            </div>

            <div v-if="poolAccounts.length > 0" class="ax-scroll">
                <table class="ax-table">
                    <colgroup>
                        <col style="width: 22%" />
                        <col style="width: 10%" />
                        <col style="width: 46%" />
                        <col style="width: 10%" />
                        <col style="width: 12%" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>账号</th>
                            <th>版本</th>
                            <th>24h 额度窗口（已用 / 预算）</th>
                            <th>冷却</th>
                            <th>重置</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="entry in poolAccounts" :key="entry.uid">
                            <td class="ax-cell-ident">
                                <div class="ax-ident-main" :title="maskAccount(entry.uid)">
                                    {{ displayOr(entry.nickname, maskAccount(entry.uid)) }}
                                </div>
                                <div class="ax-ident-sub">
                                    <span class="mono" :title="maskAccount(entry.uid)">{{ maskAccount(entry.uid) }}</span>
                                </div>
                            </td>
                            <td class="mono">{{ displayOr(entry.realm, '—') }}</td>
                            <td class="ax-cell-quota">
                                <div class="ax-buckets">
                                    <div
                                        v-for="window in entry.windows"
                                        :key="window.model"
                                        class="ax-bucket"
                                        :title="windowTitle(window)"
                                    >
                                        <span class="ax-bucket-model ellipsis">{{ window.model }}</span>
                                        <span class="ax-bucket-num">{{ windowLine(window) }}</span>
                                    </div>
                                </div>
                            </td>
                            <td>
                                <span v-if="poolCooling(entry)" class="chip muted">有冷却</span>
                                <span v-else class="muted-text">—</span>
                            </td>
                            <td class="mono">{{ poolResetText(entry) }}</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <div class="ax-foot">
                <span v-if="poolCredits.length > 0">逐号积分（面板账号段）：{{ creditsLine }}</span>
                <span>窗口口径是 24h 用量预算，不是积分余额；积分看上一行</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 通用账号与额度：本组件内的表面层（不改全局 ax- 基线）────────── */

.ax-panel {
    background: var(--vr-surface-grad);
    border-color: var(--vr-card-border);
    box-shadow: var(--vr-card-shadow);
}

/* 卡头：浅色渐变底 + 顶部内高光 */
.ax-panel-head {
    background: var(--vr-surface-head);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

/* 接入徽标：品牌渐变 + 品牌色落影 */
.ax-mark {
    background: linear-gradient(135deg, #5f61ea 0%, #4f46e5 52%, #4338ca 100%);
    color: #ffffff;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.30),
        0 1px 2px rgba(49, 46, 129, 0.20),
        0 8px 16px -10px rgba(79, 70, 229, 0.85);
}

/* 页首 KPI：软底细边胶囊，数值等宽 */
.ax-kpis {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding: 10px 16px 12px;
    border-bottom: 1px solid var(--line);
}

.ax-kpi {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    height: 24px;
    padding: 0 10px;
    border: 1px solid #e3e8f2;
    border-radius: 99px;
    background: linear-gradient(180deg, #fbfcff 0%, #f4f7fd 100%);
    color: var(--muted);
    font-size: 11px;
    line-height: 1;
}

.ax-kpi strong {
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 12px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.ax-kpi.ok {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
}

.ax-kpi.ok strong {
    color: #047857;
}

.ax-kpi.info {
    border-color: #c4e5f8;
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
}

.ax-kpi.info strong {
    color: #0369a1;
}

/* 表头浅色渐变 + 字距；行 hover 淡蓝 */
.ax-table thead th {
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    letter-spacing: 0.04em;
}

.ax-table tbody td {
    transition: background-color 0.15s ease;
}

.ax-table tbody tr:hover td {
    background: #f3f7ff;
}

/* 状态胶囊软底（与全站 chip 同色系） */
.chip.ok {
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    border-color: #c6ead8;
    color: #047857;
}

.chip.warn {
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    border-color: #f5ddb0;
    color: #b45309;
}

.chip.danger {
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    border-color: #f6c9c9;
    color: #b91c1c;
}

.chip.muted {
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    border-color: #e2e7f1;
    color: var(--muted);
}

/* 空态：顶部极淡品牌光 + 图标光晕（CSS 画的圆点，纯装饰） */
.ax-empty {
    background: radial-gradient(420px 160px at 50% 0%, rgba(79, 70, 229, 0.05) 0%, rgba(79, 70, 229, 0) 72%);
}

.ax-empty::before {
    content: "";
    width: 34px;
    height: 34px;
    flex: 0 0 34px;
    margin-bottom: 6px;
    border-radius: 50%;
    background:
        radial-gradient(circle at 50% 50%, rgba(79, 70, 229, 0.20) 0 2px, rgba(79, 70, 229, 0) 2.5px),
        linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    border: 1px solid #e0e7fb;
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.06),
        0 10px 22px -16px rgba(79, 70, 229, 0.60);
}

.ax-alert.danger {
    background: linear-gradient(180deg, #fff7f7 0%, #fef2f2 100%);
}

@media (prefers-reduced-motion: reduce) {
    .ax-table tbody td {
        transition: none;
    }
}
</style>
