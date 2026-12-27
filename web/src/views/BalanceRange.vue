<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput, NInputNumber, NModal, NSelect, NSwitch } from 'naive-ui';
import { fetchBalanceRange, saveBalanceRangeConfig, calibrateBalanceRange, restoreBalanceRange } from '../api.js';
import { fmtClock, fmtFullTime } from '../format.js';
import { fmtNumber, usageUnitLabel } from '../usageReadings.js';
import { maskAccountName, maskOn } from '../mask.js';

/**
 * 余额区间限制页：按渠道配「积分攒到上限才放量、一直用到下限再停下攒分」。
 *
 * 页面回答四件事：
 *   ① 总开关与默认上下限；
 *   ② 每个渠道的区间（来源 sourceId / floor 下限 / ceil 上限）——来源直接选网关限制器参数；
 *   ③ 逐号迟滞状态（攒分中 / 放量中）+ 网关当前真实限制器阈值（实时只读）；
 *   ④ 最近一次手动「同步到网关」或自动还原的结果（只有用户点按钮才会同步写网关）。
 *
 * 标记按账号持久化、不跨天清零：读数达到 ceil 后打上放量标记，之后一直可用，
 * 直到余额回落到 floor 才取消。保存配置只改 Router 自己的选路判定，绝不自动写网关限制器；
 * 定时写网关任务已彻底取消，你在网关手工设的阈值不会被覆盖。
 *
 * 接入维度（accessId prop）：缺省 agent2api（网关那条线，有网关限制器来源下拉与手动同步）；
 * 别的接入（如 WorkBuddy2API Hub）只有 Router 侧的迟滞判定，没有网关限制器可写，
 * 「同步到网关 / 还原网关阈值」两个按钮不显示，编辑里沿用窗口名输入。
 */
const props = defineProps({
    accessId: { type: String, default: 'agent2api' }
});

const PULL_MS = 15000;

/** 当前接入 id（缺省 agent2api） */
const accessId = computed(() => {
    const text = String(props.accessId ?? '').trim();
    if (text) {
        return text;
    }
    return 'agent2api';
});

/** 只有 Agent2API 网关有 limiterGroups 可写：别家接入不显示校准 / 还原按钮 */
const hasGatewayThreshold = computed(() => accessId.value === 'agent2api');

const loading = ref(false);
const saving = ref(false);
const calibrating = ref(false);
const restoring = ref(false);
const error = ref('');
const notice = ref('');
const status = ref(null);
const revision = ref(null);
const updatedAt = ref(0);
/** 与后端 validateBalanceRangeInput 同口径的阈值上限 */
const MAX_THRESHOLD = 10000000;
/** 表单：总开关 + 默认上下限 */
const form = ref({ enabled: false, floor: 50, ceil: 1000 });
/** 渠道规则：{ <族键>: { floor, ceil, window, note } } */
const rules = ref({});
/** 上次装载的表单快照（脏检查） */
const snapshot = ref('');
/** 新增渠道下拉选中的键 */
const addKey = ref('');
/** 编辑渠道区间的弹窗状态 */
const editOpen = ref(false);
const editKey = ref('');
const editForm = ref({ floor: 50, ceil: 1000, window: '', sourceId: '', note: '' });
const editError = ref('');
let timer = null;
let stopped = false;

/** 非字符串一律归成空串（显式判空，不用短路兜底）。 */
function textOrEmpty(value) {
    if (typeof value === 'string') {
        return value;
    }
    return '';
}

/** 有限数字原样返回，非有限数字回落给定默认值（显式 if/else）。 */
function numberOrDefault(value, fallback) {
    const num = Number(value);
    if (Number.isFinite(num)) {
        return num;
    }
    return fallback;
}

/** 严格数值：null / undefined / 空串 / 非有限数一律返回 null（Number(null) 会变 0，不能直接用） */
function strictNumber(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    if (Number.isFinite(number)) {
        return number;
    }
    return null;
}

/** 表单快照：只比会被保存的形状（去掉首尾空白，带上 sourceId）。 */
function normalizedPayload() {
    const providers = {};
    for (const [key, value] of Object.entries(rules.value)) {
        const floor = strictNumber(value?.floor);
        const ceil = strictNumber(value?.ceil);
        if (floor === null || ceil === null) {
            continue;
        }
        const window = textOrEmpty(value?.window).trim();
        const sourceId = textOrEmpty(value?.sourceId).trim();
        const note = textOrEmpty(value?.note).trim();
        providers[key] = { floor, ceil, window, sourceId, note };
    }
    return {
        enabled: form.value.enabled === true,
        floor: strictNumber(form.value.floor),
        ceil: strictNumber(form.value.ceil),
        providers
    };
}

/** 有未保存修改吗？ */
const dirty = computed(() => snapshot.value !== '' && JSON.stringify(normalizedPayload()) !== snapshot.value);

/** 用接口返回的配置重建表单（没有未保存修改时才调用）。 */
function applyConfig(payload) {
    const conf = payload?.config ?? {};
    form.value = {
        enabled: conf.enabled === true,
        floor: numberOrDefault(conf.floor, 50),
        ceil: numberOrDefault(conf.ceil, 1000)
    };
    const next = {};
    let confProviders = {};
    if (conf.providers && typeof conf.providers === 'object') {
        confProviders = conf.providers;
    }
    for (const [key, rule] of Object.entries(confProviders)) {
        next[key] = {
            floor: numberOrDefault(rule?.floor, 0),
            ceil: numberOrDefault(rule?.ceil, 0),
            window: textOrEmpty(rule?.window),
            sourceId: textOrEmpty(rule?.sourceId),
            note: textOrEmpty(rule?.note)
        };
    }
    rules.value = next;
    snapshot.value = JSON.stringify(normalizedPayload());
}

/** 配置错误清单（保存前拦下，不把无效区间发给后端）。 */
const formErrors = computed(() => {
    const list = [];
    const floor = strictNumber(form.value.floor);
    const ceil = strictNumber(form.value.ceil);
    if (floor === null) {
        list.push('默认下限 floor 不能为空');
    } else if (floor < 0 || floor > MAX_THRESHOLD) {
        list.push(`默认下限 floor 必须在 0–${MAX_THRESHOLD} 之间`);
    }
    if (ceil === null) {
        list.push('默认上限 ceil 不能为空');
    } else if (ceil < 0 || ceil > MAX_THRESHOLD) {
        list.push(`默认上限 ceil 必须在 0–${MAX_THRESHOLD} 之间`);
    }
    if (floor !== null && ceil !== null && ceil <= floor) {
        list.push('默认上限 ceil 必须大于默认下限 floor');
    }
    for (const [key, value] of Object.entries(rules.value)) {
        const low = strictNumber(value?.floor);
        const high = strictNumber(value?.ceil);
        if (low === null) {
            list.push(`${key}：下限不能为空`);
        } else if (low < 0 || low > MAX_THRESHOLD) {
            list.push(`${key}：下限必须在 0–${MAX_THRESHOLD} 之间`);
        }
        if (high === null) {
            list.push(`${key}：上限不能为空`);
        } else if (high < 0 || high > MAX_THRESHOLD) {
            list.push(`${key}：上限必须在 0–${MAX_THRESHOLD} 之间`);
        }
        if (low !== null && high !== null && high <= low) {
            list.push(`${key}：上限必须大于下限`);
        }
    }
    return list;
});

async function pull(force = false) {
    if (!force && dirty.value) {
        return;
    }
    loading.value = true;
    try {
        const payload = await fetchBalanceRange(accessId.value);
        status.value = payload;
        revision.value = payload?.db?.revision ?? null;
        updatedAt.value = Date.now();
        if (!dirty.value || force) {
            applyConfig(payload);
        }
        error.value = '';
    } catch (e) {
        error.value = e?.message || String(e);
    } finally {
        loading.value = false;
    }
}

async function save() {
    if (saving.value) {
        return;
    }
    if (formErrors.value.length > 0) {
        error.value = formErrors.value.join('；');
        return;
    }
    saving.value = true;
    error.value = '';
    notice.value = '';
    try {
        const payload = await saveBalanceRangeConfig(normalizedPayload(), revision.value, accessId.value);
        if (payload?.routing) {
            status.value = { ...(status.value ?? {}), config: payload.routing.balanceRange };
        }
        await pull(true);
        const parts = [];
        if (payload?.restoreStarted) {
            parts.push('配置已保存（只更新 Router 选路，不自动写网关阈值）；已触发网关阈值还原（仅限本功能写过且未人工改过的号）');
        } else {
            parts.push('配置已保存（只更新 Router 选路，不改网关限制器）');
        }
        notice.value = parts.join('；');
    } catch (e) {
        error.value = e?.message || String(e);
    } finally {
        saving.value = false;
    }
}

/**
 * 手动把 floor 同步到网关限制器：只有点这个按钮这一次才写网关，
 * 只改「与所选来源精确匹配」的余额跳过组的 threshold，不改来源 id。
 */
async function calibrate() {
    if (calibrating.value) {
        return;
    }
    calibrating.value = true;
    error.value = '';
    notice.value = '';
    try {
        const result = await calibrateBalanceRange(accessId.value);
        notice.value = `手动同步到网关完成：写入 ${result.done ?? 0} / 已一致 ${result.unchanged ?? 0} / 跳过 ${result.skipped ?? 0} / 失败 ${result.failed ?? 0}（只改 threshold，不改来源）`;
        await pull(true);
    } catch (e) {
        error.value = e?.message || String(e);
    } finally {
        calibrating.value = false;
    }
}

/**
 * 还原网关阈值：把本功能写进网关的余额跳过阈值恢复成原值。
 * 只还原「网关上的当前值仍等于本功能最后写入的值」的账号，人工改过的会逐号报告为跳过。
 */
async function restore() {
    if (restoring.value) {
        return;
    }
    restoring.value = true;
    error.value = '';
    notice.value = '';
    try {
        const result = await restoreBalanceRange(undefined, accessId.value);
        notice.value = `还原完成：已还原 ${result.done ?? 0} / 跳过 ${result.skipped ?? 0} / 无需还原 ${result.none ?? 0} / 失败 ${result.failed ?? 0}`;
        await pull(true);
    } catch (e) {
        error.value = e?.message || String(e);
    } finally {
        restoring.value = false;
    }
}

/** 可添加的渠道：按具体渠道 id（provider）列出（允许同族子渠道如 Trae / Trae CN 分开配）。 */
const addCandidates = computed(() => {
    const list = Array.isArray(status.value?.providers) ? status.value.providers : [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
        const key = String(item?.provider || item?.family || '');
        if (!key || seen.has(key) || key in rules.value) {
            continue;
        }
        seen.add(key);
        out.push({ key, label: item?.label || key, provider: item?.provider || key });
    }
    return out;
});

/** 渠道展示名：规则键 → 渠道全称（精确渠道 id 优先匹配渠道表，再按账号行 / 族键回退）。 */
function labelOf(key) {
    const providers = Array.isArray(status.value?.providers) ? status.value.providers : [];
    const exactProvider = providers.find(item => item.provider === key);
    if (exactProvider?.label) {
        return exactProvider.label;
    }
    const rows = Array.isArray(status.value?.rows) ? status.value.rows : [];
    const exactRow = rows.find(item => item.ruleKey === key || item.configKey === key || item.provider === key);
    if (exactRow?.providerLabel) {
        return exactRow.providerLabel;
    }
    const found = providers.find(item => item.family === key);
    if (found?.label) {
        return found.label;
    }
    return key;
}

function addRule() {
    const key = String(addKey.value || '');
    if (!key) {
        return;
    }
    if (key in rules.value) {
        addKey.value = '';
        return;
    }
    let defaultFloor = strictNumber(form.value.floor);
    if (defaultFloor === null) {
        defaultFloor = 50;
    }
    let defaultCeil = strictNumber(form.value.ceil);
    if (defaultCeil === null) {
        defaultCeil = 1000;
    }
    // Agent2API 新渠道默认选网关来源「总积分」（account），比按单片礼包判断更直观
    let defaultSourceId = '';
    if (hasGatewayThreshold.value) {
        defaultSourceId = 'account';
    }
    rules.value = {
        ...rules.value,
        [key]: {
            floor: defaultFloor,
            ceil: defaultCeil,
            window: '',
            sourceId: defaultSourceId,
            note: ''
        }
    };
    addKey.value = '';
}

function removeRule(key) {
    const next = { ...rules.value };
    delete next[key];
    rules.value = next;
}

/** 打开编辑弹窗：把该渠道当前配置拷进表单副本，确定后再写回 rules。 */
function openEditor(row) {
    editKey.value = row.key;
    editForm.value = {
        floor: Number(row.rule.floor),
        ceil: Number(row.rule.ceil),
        window: textOrEmpty(row.rule.window),
        sourceId: textOrEmpty(row.rule.sourceId),
        note: textOrEmpty(row.rule.note)
    };
    editError.value = '';
    editOpen.value = true;
}

function closeEditor() {
    editOpen.value = false;
    editError.value = '';
}

function saveEditor() {
    const key = editKey.value;
    if (!key || !(key in rules.value)) {
        closeEditor();
        return;
    }
    const floor = strictNumber(editForm.value.floor);
    const ceil = strictNumber(editForm.value.ceil);
    if (floor === null) {
        editError.value = '下限 floor 不能为空';
        return;
    }
    if (floor < 0 || floor > MAX_THRESHOLD) {
        editError.value = `下限 floor 必须在 0–${MAX_THRESHOLD} 之间`;
        return;
    }
    if (ceil === null) {
        editError.value = '上限 ceil 不能为空';
        return;
    }
    if (ceil < 0 || ceil > MAX_THRESHOLD) {
        editError.value = `上限 ceil 必须在 0–${MAX_THRESHOLD} 之间`;
        return;
    }
    if (ceil <= floor) {
        editError.value = '上限 ceil 必须大于下限 floor';
        return;
    }
    let sourceId = textOrEmpty(editForm.value.sourceId).trim();
    if (hasGatewayThreshold.value && sourceId === 'local') {
        editError.value = '「本地用量保护」是 token/次数计数，不是余额来源，不能配区间限制';
        return;
    }
    let window = textOrEmpty(editForm.value.window).trim();
    // Agent2API 选了网关来源后清掉旧 window 标签，避免两套口径并存误解（读数本就以 sourceId 优先）
    if (hasGatewayThreshold.value && sourceId) {
        window = '';
    }
    const note = textOrEmpty(editForm.value.note).trim();
    rules.value = {
        ...rules.value,
        [key]: { floor, ceil, window, sourceId, note }
    };
    closeEditor();
}

const editLabel = computed(() => (editKey.value ? labelOf(editKey.value) : ''));

/**
 * 编辑弹窗「来源」下拉候选：直接来自后端下发的网关限制器来源列表（与网关限制器下拉同一套 sourceId）。
 * - 已选的 sourceId 若暂不在候选里（快照未刷新），原样补一项保证正常回显；
 * - 旧配置没选 sourceId 时给一项「沿用旧窗口配置」，不强迫用户立刻改口径。
 */
const editSourceOptions = computed(() => {
    const out = [];
    const map = status.value?.sourceOptions;
    let list = [];
    if (map && typeof map === 'object' && Array.isArray(map[editKey.value])) {
        list = map[editKey.value];
    }
    const seen = new Set();
    for (const item of list) {
        if (!item || !item.value) {
            continue;
        }
        seen.add(item.value);
        out.push({ label: item.label || item.value, value: item.value });
    }
    const currentSourceId = textOrEmpty(editForm.value.sourceId).trim();
    if (currentSourceId) {
        if (!seen.has(currentSourceId)) {
            out.unshift({ label: `${currentSourceId}（当前已选）`, value: currentSourceId });
        }
        return out;
    }
    const oldWindow = textOrEmpty(editForm.value.window).trim();
    let legacyLabel = '沿用旧「自动挑窗口」配置（选上方来源可切换为网关来源）';
    if (oldWindow) {
        legacyLabel = `沿用旧窗口配置：${oldWindow}（选上方来源可切换为网关来源）`;
    }
    out.unshift({ label: legacyLabel, value: '' });
    return out;
});

/** 下拉占位提示：候选还没拉到时提示先刷新。 */
const editSourcePlaceholder = computed(() => {
    if (editSourceOptions.value.length === 0) {
        return '网关来源还在同步，请先点右上「刷新」再选';
    }
    if (editSourceOptions.value.length === 1 && editSourceOptions.value[0].value === '') {
        return '网关来源还在同步，请先点右上「刷新」';
    }
    return '选择网关限制器来源（推荐「总积分」）';
});

/**
 * 渠道规则表「来源」列显示文案：一律显示真实来源名。
 * - 配了 sourceId：显示该来源的中文名（如 总积分 / Credits）；
 * - 未配 sourceId（如 Trae 一族含 Trae + Trae CN 两个渠道）：按下面账号区间状态里各号实际读到的来源
 *   去重列出（如「积分池 / Credits」），不再笼统写「自动（旧配置）」；还没有账号行时才回退原 window 标签。
 */
/** 按来源 id 查中文展示名：先查本规则键列表，再兜底查全部来源列表，保证同源 id 显示同一种中文名。 */
function sourceLabelOfId(sourceId, key) {
    const map = status.value?.sourceOptions;
    if (map && typeof map === 'object') {
        if (Array.isArray(map[key])) {
            for (const item of map[key]) {
                if (item && item.value === sourceId && item.label) {
                    return item.label;
                }
            }
        }
        for (const list of Object.values(map)) {
            if (!Array.isArray(list)) {
                continue;
            }
            for (const item of list) {
                if (item && item.value === sourceId && item.label) {
                    return item.label;
                }
            }
        }
    }
    if (sourceId === 'account') {
        return '总积分';
    }
    return sourceId;
}

function ruleSourceText(key, rule) {
    const sourceId = textOrEmpty(rule?.sourceId).trim();
    if (sourceId) {
        return sourceLabelOfId(sourceId, key);
    }
    const labels = [];
    for (const row of rows.value) {
        const mine = rowBelongsToRule(row, key);
        const name = textOrEmpty(row.window).trim();
        if (mine && name && !labels.includes(name)) {
            labels.push(name);
        }
    }
    if (labels.length > 0) {
        return labels.join(' / ');
    }
    const window = textOrEmpty(rule?.window).trim();
    if (window) {
        return window;
    }
    return '自动';
}

/** 账号行是否归属某条渠道规则（优先按后端算好的命中配置键 ruleKey 归属，精确到子渠道）。 */
function rowBelongsToRule(row, key) {
    if (row.ruleKey) {
        return row.ruleKey === key;
    }
    return row.family === key || row.configKey === key;
}

/** 渠道规则表「来源」列悬停说明（给出精确 sourceId 或各号来源说明）。 */
function ruleSourceTitle(key, rule) {
    const sourceId = textOrEmpty(rule?.sourceId).trim();
    if (sourceId) {
        return `网关来源 id：${sourceId}`;
    }
    const window = textOrEmpty(rule?.window).trim();
    const parts = [];
    for (const row of rows.value) {
        const mine = rowBelongsToRule(row, key);
        if (mine && row.window && !parts.includes(`${row.providerLabel}：${row.window}`)) {
            parts.push(`${row.providerLabel}：${row.window}`);
        }
    }
    const head = window ? `按窗口「${window}」匹配` : '按各号额度窗口自动匹配';
    if (parts.length > 0) {
        return `${head}\n` + parts.join('\n');
    }
    return `${head}（当前未匹配到账号）`;
}

/** 格式化一条网关限制额度为「≤ 350 积分」/「< 150 积分」（显式分支，无三元）。 */
function formatLimitAmount(gr) {
    let sign = '≤';
    if (gr.comparison === 'lt') {
        sign = '<';
    }
    const unit = usageUnitLabel(textOrEmpty(gr.unit));
    let text = `${sign} ${fmtNumber(gr.threshold)}`;
    if (unit) {
        text += ` ${unit}`;
    }
    return text;
}

/** 渠道表「网关限制额度」列：汇总该渠道族下各账号网关上实际生效的限制额度（去重合并，标明来源与异常账号）。 */
function channelGatewayLimits(key) {
    const related = rows.value.filter(row => rowBelongsToRule(row, key));
    if (related.length === 0) {
        return { text: '—', tip: '还没有同步到该渠道的账号清单', muted: true };
    }
    const unique = new Map();
    let missingCount = 0;
    let unsynced = false;
    for (const row of related) {
        if (!Array.isArray(row.gatewayRules)) {
            unsynced = true;
            continue;
        }
        if (row.gatewayRules.length === 0) {
            missingCount += 1;
            continue;
        }
        for (const gr of row.gatewayRules) {
            const id = `${gr.comparison}|${gr.threshold}|${gr.unit}|${gr.sourceId}`;
            if (!unique.has(id)) {
                unique.set(id, {
                    text: formatLimitAmount(gr),
                    label: gr.label,
                    sourceId: gr.sourceId
                });
            }
        }
    }
    const items = [...unique.values()];
    if (items.length === 0) {
        if (unsynced) {
            return { text: '—', tip: '网关条件组快照还没同步到', muted: true };
        }
        return { text: '未设', tip: '该渠道各账号在网关没有启用中的「余额低于阈值跳过」限制规则', muted: true };
    }
    let text = items.slice(0, 3).map(item => item.text).join(' / ');
    if (items.length > 3) {
        text += ` 等 ${items.length} 项`;
    }
    const lines = items.map(item => `${item.label}（${item.sourceId}）：${item.text}`);
    if (missingCount > 0) {
        lines.push(`另有 ${missingCount} 个账号在网关未设余额跳过规则`);
    }
    return { text, tip: lines.join('\n'), muted: false };
}

/** 账号表「网关限制额度」列：直接显示该账号网关限制器设的真实额度（不受区间所选来源影响）。 */
function accountGatewayLimit(row) {
    if (!Array.isArray(row.gatewayRules)) {
        return { main: '—', sub: '', tip: '网关条件组还没同步到', muted: true };
    }
    if (row.gatewayRules.length === 0) {
        return {
            main: '未设',
            sub: '',
            tip: '该账号在网关没有启用中的「余额低于阈值跳过」规则；左侧 Router 区间闸仍独立判定',
            muted: true
        };
    }
    const mains = [];
    const labels = [];
    const tips = [];
    for (const gr of row.gatewayRules) {
        mains.push(formatLimitAmount(gr));
        if (gr.label && !labels.includes(gr.label)) {
            labels.push(gr.label);
        }
        let line = `${gr.label}（${gr.sourceId}）${formatLimitAmount(gr)}`;
        if (row.sourceId && gr.sourceId !== row.sourceId) {
            line += '　注：网关规则来源与上方区间所选来源不同';
        }
        tips.push(line);
    }
    let sub = labels.join(' / ');
    if (row.gatewayRules.length > 1) {
        sub = '多条规则';
    }
    return { main: mains.join(' / '), sub, tip: tips.join('\n'), muted: false };
}

/** 非网关接入（沿用 window 输入）的规则表「窗口名」列文案。 */
function legacyWindowText(rule) {
    const window = textOrEmpty(rule?.window).trim();
    if (window) {
        return window;
    }
    return '自动';
}

/** 非网关接入规则表「窗口名」列悬停提示。 */
function legacyWindowTitle(rule) {
    const window = textOrEmpty(rule?.window).trim();
    if (window) {
        return window;
    }
    return '自动挑窗口（无 windows 时回退 quotaSources 第一项）';
}

/** 账号行「来源」列悬停说明。 */
function accountSourceTitle(row) {
    if (row.sourceId) {
        return `网关来源 id：${row.sourceId}`;
    }
    return '';
}

/** 最近执行卡片标题与副标题（mode 区分还原与手动同步）。 */
const gatewaySectionTitle = computed(() => {
    if (gatewayInfo.value.mode === 'restore') {
        return '最近一次网关阈值还原';
    }
    return '最近一次手动同步到网关';
});
const gatewaySectionSub = computed(() => {
    if (gatewayInfo.value.mode === 'restore') {
        return '把本功能手动写进去的余额跳过组恢复成原值；人工改过当前值的账号会跳过并逐号说明';
    }
    return '只有你手动点右上「同步 floor 到网关」才会发生：只改匹配所选来源的余额跳过组 threshold，绝不改来源 id，也不定时执行';
});
const gatewayLastTimeText = computed(() => {
    if (gatewayInfo.value.lastAt) {
        return fmtFullTime(gatewayInfo.value.lastAt);
    }
    return '还没执行过';
});
const editSectionSubText = computed(() => {
    if (hasGatewayThreshold.value) {
        return '只有列在这里的渠道参与；点「编辑」选来源 / 改上下限 / 备注，确认后点右上「保存」生效（只改 Router 选路，不改网关）';
    }
    return '只有列在这里的渠道参与；点「编辑」改窗口名 / 上下限 / 备注，同族子渠道也可分开添加，确认后点右上「保存」生效';
});
const channelSourceHeaderText = computed(() => {
    if (hasGatewayThreshold.value) {
        return '来源';
    }
    return '窗口名';
});
const ruleTableColspan = computed(() => {
    if (hasGatewayThreshold.value) {
        return 8;
    }
    return 7;
});
const accountSourceHeaderText = computed(() => {
    if (hasGatewayThreshold.value) {
        return '来源';
    }
    return '窗口';
});
const calibrateBtnText = computed(() => {
    if (calibrating.value) {
        return '同步中…';
    }
    return '同步 floor 到网关';
});
const restoreBtnText = computed(() => {
    if (restoring.value) {
        return '还原中…';
    }
    return '还原网关阈值';
});


/**
 * 规则键属于哪家接入：
 * - `接入id::渠道id` 复合键 → 那家接入（接入层）；
 * - 裸渠道 id → agent2api（网关那条线的老口径）。
 */
function ruleAccessOf(key) {
    const text = String(key ?? '');
    const index = text.indexOf('::');
    if (index <= 0) {
        return 'agent2api';
    }
    return text.slice(0, index);
}

/**
 * 本接入要展示的规则行：配置块是多接入共用的，页面只看自己这一摊
 * （保存时 rules.value 里别家的规则原样带回，不能丢）。
 */
const ruleRows = computed(() => Object.keys(rules.value)
    .filter(key => ruleAccessOf(key) === accessId.value)
    .map(key => ({
        key,
        label: labelOf(key),
        rule: rules.value[key]
    })));

const rows = computed(() => (Array.isArray(status.value?.rows) ? status.value.rows : []));
const armedCount = computed(() => rows.value.filter(row => row.armed).length);
const blockedCount = computed(() => rows.value.filter(row => row.blocked && !row.unknown).length);
const unknownCount = computed(() => rows.value.filter(row => row.unknown).length);
const gatewayInfo = computed(() => {
    const info = status.value?.gateway ?? {};
    return {
        lastAt: info.lastAt ?? 0,
        lastOk: info.lastOk ?? null,
        lastDetail: info.lastDetail ?? '',
        mode: info.mode ?? '',
        counts: {
            done: info.counts?.done ?? 0,
            unchanged: info.counts?.unchanged ?? 0,
            skipped: info.counts?.skipped ?? 0,
            failed: info.counts?.failed ?? 0
        },
        items: Array.isArray(info.items) ? info.items : []
    };
});
const gatewaySkipped = computed(() => Number(gatewayInfo.value.counts.skipped) > 0);

/** 余额读数文案 */
function balanceText(row) {
    const remaining = strictNumber(row.remaining);
    if (remaining === null) {
        return '—';
    }
    const unit = usageUnitLabel(row.unit || '');
    return `${fmtNumber(remaining)}${unit ? ` ${unit}` : ''}`;
}

/** 区间文案 */
function rangeText(row) {
    return `${fmtNumber(row.floor)} – ${fmtNumber(row.ceil)}`;
}

/** 校准 / 还原条目状态文案 */
function itemStatusText(item) {
    if (item.status === 'done') {
        return gatewayInfo.value.mode === 'restore' ? '已还原' : '已写入';
    }
    if (item.status === 'unchanged') {
        return '已一致';
    }
    if (item.status === 'none') {
        return '无需还原';
    }
    if (item.status === 'skipped') {
        return '跳过';
    }
    if (item.status === 'failed') {
        return '失败';
    }
    return item.status || '—';
}

/** 校准 / 还原条目一句话 */
function itemDetailText(item) {
    const parts = [];
    if (item.status === 'done') {
        if (gatewayInfo.value.mode === 'restore') {
            if (item.message) {
                parts.push(item.message);
            }
        } else {
            parts.push(`阈值 ${fmtNumber(item.previousThreshold)} → ${fmtNumber(item.threshold)}（来源不变）`);
        }
    } else if (item.status === 'failed' || item.status === 'skipped' || item.status === 'none') {
        if (item.message) {
            parts.push(item.message);
        }
    } else if (item.status === 'unchanged') {
        parts.push(`阈值已是 ${fmtNumber(item.threshold)}`);
    }
    return parts.join(' · ') || '—';
}

onMounted(async () => {
    await pull(true);
    timer = setInterval(() => {
        if (!stopped) {
            void pull(false);
        }
    }, PULL_MS);
});

onBeforeUnmount(() => {
    stopped = true;
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
});
</script>

<template>
    <div class="br-page">
        <section class="br-bar">
            <div class="br-bar-left">
                <span class="br-bar-title">余额区间限制</span>
                <span v-if="form.enabled" class="br-chip is-ok"><i class="chip-dot"></i>已启用</span>
                <span v-else class="br-chip is-off"><i class="chip-dot"></i>已停用</span>
                <span class="br-bar-divider"></span>
                <span class="br-stat">放量中 <b>{{ armedCount }}</b></span>
                <span class="br-stat">攒分中 <b>{{ blockedCount }}</b></span>
                <span v-if="unknownCount > 0" class="br-stat">读数异常跳过 <b>{{ unknownCount }}</b></span>
                <span class="br-stat">渠道 <b>{{ ruleRows.length }}</b></span>
            </div>
            <div class="br-bar-right">
                <span v-if="dirty" class="br-chip is-dirty">有未保存修改</span>
                <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                <button class="btn small" :disabled="loading" @click="pull(true)">刷新</button>
                <button class="btn small" :disabled="saving" @click="save">保存</button>
                <button v-if="hasGatewayThreshold" class="btn small" :disabled="calibrating" title="只有你点击这一次，把各渠道 floor 写进网关「相同来源」的余额跳过组（只改 threshold、不改来源）；系统绝不定时改网关" @click="calibrate">
                    {{ calibrateBtnText }}
                </button>
                <button v-if="hasGatewayThreshold" class="btn small" :disabled="restoring" title="把本功能写进网关的余额跳过阈值还原成原值；人工改过的号会跳过" @click="restore">
                    {{ restoreBtnText }}
                </button>
            </div>
        </section>

        <div class="br-summary">
            读数达到上限 ceil 才放量（打上标记），之后一直可以用，直到读数回落到下限 floor 才重新攒分；标记按账号持久化、不跨天清零。
            <template v-if="hasGatewayThreshold">
                「来源」直接选网关限制器的来源参数（<b>总积分 account</b> 即账号总余额，选了就按总余额判断；也可选具体额度来源，精确到该来源而不是同名片子取第一行）。
                <b>Router 只按来源做本侧选路判定，绝不定时或保存时改网关限制器</b>——你在网关设的阈值（如 350）归你管、不会被覆盖。
                想让网关阈值也跟 floor 一致时，手动点右上「同步 floor 到网关」按钮（只改 threshold、不改来源，只点这一次才写）。
            </template>
            <template v-else>这家接入没有网关限制器可写，只有 Router 侧选路这一层判定；旧配置按额度窗口名读数。</template>
            有读数即按区间迟滞判定（不按读数时间判过期，攒分中的号不派单、积分只增不减）；读数缺失或查询失败时直接跳过该号（不拿 0 冒充），刷到有效读数后按原放量标记自动恢复。
            <b>换号锁优先级最高</b>：攒分停选只是账号门卫，若换号锁未到期则严格等锁、不换号（本渠道暂不接单、请求走其它可用渠道），锁到期后才换到已放量的号。
            <template v-if="hasGatewayThreshold">停用功能或移除渠道只会把本功能手动写过、且当前值没被人工改过的网关阈值交回原值。</template>
        </div>

        <div v-if="error" class="br-alert danger">{{ error }}</div>
        <div v-if="notice" class="br-alert ok">{{ notice }}</div>

        <section class="br-card">
            <div class="br-section-head">
                <span class="br-section-title">总开关与默认上下限</span>
                <span class="br-section-sub">新加渠道时用这两个值当默认；每个渠道可单独改</span>
            </div>
            <div class="br-form-row">
                <label class="br-field">
                    <span class="br-field-label">启用区间限制</span>
                    <NSwitch v-model:value="form.enabled" />
                </label>
                <label class="br-field">
                    <span class="br-field-label">默认下限 floor（停选线）</span>
                    <NInputNumber v-model:value="form.floor" :min="0" :step="10" size="small" style="width: 150px" />
                </label>
                <label class="br-field">
                    <span class="br-field-label">默认上限 ceil（放量线）</span>
                    <NInputNumber v-model:value="form.ceil" :min="1" :step="100" size="small" style="width: 150px" />
                </label>
            </div>

            <div class="br-section-head" style="margin-top: 12px">
                <span class="br-section-title">渠道区间</span>
                <span class="br-section-sub">{{ editSectionSubText }}</span>
                <span class="br-section-count">{{ ruleRows.length }} 个渠道</span>
            </div>
            <div class="br-table-wrap">
                <table class="br-table">
                    <colgroup>
                        <col style="width: 11%" />
                        <col style="width: 10%" />
                        <col style="width: 7%" />
                        <col style="width: 7%" />
                        <col style="width: 13%" />
                        <col style="width: 32%" />
                        <col style="width: 11%" />
                        <col style="width: 9%" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>渠道</th>
                            <th>{{ channelSourceHeaderText }}</th>
                            <th class="num">下限 floor</th>
                            <th class="num">上限 ceil</th>
                            <th v-if="hasGatewayThreshold" class="num" title="网关限制器里当前生效的「余额低于多少跳过」额度（只读展示，与 Router 的 floor/ceil 各自独立）">网关限制额度</th>
                            <th>备注</th>
                            <th>键</th>
                            <th>操作</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in ruleRows" :key="row.key">
                            <td><b>{{ row.label }}</b></td>
                            <td v-if="hasGatewayThreshold" :title="ruleSourceTitle(row.key, row.rule)">{{ ruleSourceText(row.key, row.rule) }}</td>
                            <td v-else :title="legacyWindowTitle(row.rule)">{{ legacyWindowText(row.rule) }}</td>
                            <td class="num">{{ fmtNumber(row.rule.floor) }}</td>
                            <td class="num">{{ fmtNumber(row.rule.ceil) }}</td>
                            <td v-if="hasGatewayThreshold" class="num br-mono" :title="channelGatewayLimits(row.key).tip">
                                <span :class="{ 'br-sub': channelGatewayLimits(row.key).muted }">{{ channelGatewayLimits(row.key).text }}</span>
                            </td>
                            <td class="br-note-cell">
                                <span v-if="row.rule.note" class="br-note-text" :title="row.rule.note">{{ row.rule.note }}</span>
                                <span v-else class="cell-empty">—</span>
                            </td>
                            <td class="br-mono">{{ row.key }}</td>
                            <td class="br-actions">
                                <button class="btn small" @click="openEditor(row)">编辑</button>
                                <button class="btn small" @click="removeRule(row.key)">移除</button>
                            </td>
                        </tr>
                        <tr v-if="ruleRows.length === 0">
                            <td :colspan="ruleTableColspan" class="br-empty">还没有配置任何渠道；从下面选一个渠道加进来</td>
                        </tr>
                    </tbody>
                </table>
            </div>
            <div class="br-add-row">
                <select v-model="addKey" class="br-input br-select">
                    <option value="">选择要加的渠道…</option>
                    <option v-for="item in addCandidates" :key="item.key" :value="item.key">{{ item.label }}（{{ item.key }}）</option>
                </select>
                <button class="btn small" :disabled="!addKey" @click="addRule">添加渠道</button>
            </div>
        </section>

        <section class="br-card">
            <div class="br-section-head">
                <span class="br-section-title">账号区间状态</span>
                <span class="br-section-sub">读数 ≥ 上限才放量，回落到下限才停；未放量的号 Router 选路时会直接跳过</span>
                <span class="br-section-count">{{ rows.length }} 个账号</span>
            </div>
            <div class="br-table-wrap">
                <table class="br-table">
                    <colgroup>
                        <col v-if="hasGatewayThreshold" style="width: 20%" />
                        <col v-else style="width: 34%" />
                        <col style="width: 12%" />
                        <col style="width: 12%" />
                        <col style="width: 12%" />
                        <col style="width: 12%" />
                        <col style="width: 12%" />
                        <col v-if="hasGatewayThreshold" style="width: 20%" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>账号</th>
                            <th>渠道</th>
                            <th>{{ accountSourceHeaderText }}</th>
                            <th class="num">区间读数</th>
                            <th class="num">区间 floor – ceil</th>
                            <th>Router 状态</th>
                            <th v-if="hasGatewayThreshold" title="网关限制器里实际设的额度与来源（只读，不受 Router 影响）">网关限制额度</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in rows" :key="row.accountId">
                            <td :title="row.accountId">{{ maskOn ? maskAccountName(row.name) : row.name }}</td>
                            <td>{{ row.providerLabel || row.provider }}</td>
                            <td :title="accountSourceTitle(row)">{{ row.window || '—' }}</td>
                            <td class="num">{{ balanceText(row) }}</td>
                            <td class="num">{{ rangeText(row) }}</td>
                            <td>
                                <span v-if="row.unknown" class="br-chip is-warn" :title="row.queryError ? '查询余额报错、无有效读数：Router 已跳过此号，刷到有效读数后按原放量标记恢复' : '读不到这个号的有效额度读数：Router 已跳过此号（不按 0 处理），刷到有效读数后按原放量标记恢复'">
                                    {{ row.queryError ? '查询失败·跳过' : '读数缺失·跳过' }}
                                </span>
                                <span v-else-if="row.blocked" class="br-chip is-warn">攒分中</span>
                                <span v-else-if="row.armed" class="br-chip is-ok">放量中</span>
                                <span v-else>—</span>
                            </td>
                            <td v-if="hasGatewayThreshold" class="br-mono" :title="accountGatewayLimit(row).tip">
                                <span :class="{ 'br-sub': accountGatewayLimit(row).muted }">{{ accountGatewayLimit(row).main }}</span>
                                <span v-if="accountGatewayLimit(row).sub" class="br-sub"> · {{ accountGatewayLimit(row).sub }}</span>
                            </td>
                        </tr>
                        <tr v-if="rows.length === 0">
                            <td :colspan="hasGatewayThreshold ? 7 : 6" class="br-empty">没有配置渠道下的账号（或还没同步到账号清单）</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </section>

        <section v-if="hasGatewayThreshold" class="br-card">
            <div class="br-section-head">
                <span class="br-section-title">{{ gatewaySectionTitle }}</span>
                <span class="br-section-sub">{{ gatewaySectionSub }}</span>
                <span v-if="gatewayInfo.lastOk === false" class="br-chip is-danger">有失败</span>
                <span v-else-if="gatewaySkipped" class="br-chip is-warn">有跳过</span>
                <span v-else-if="gatewayInfo.lastOk === true" class="br-chip is-ok">成功</span>
            </div>
            <div class="br-calib-line">
                <span>时间：{{ gatewayLastTimeText }}</span>
                <span>结果：{{ gatewayInfo.lastDetail || '—' }}</span>
            </div>
            <div class="br-table-wrap">
                <table class="br-table">
                    <colgroup>
                        <col style="width: 22%" />
                        <col style="width: 14%" />
                        <col style="width: 12%" />
                        <col style="width: 52%" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>账号</th>
                            <th>渠道</th>
                            <th>结果</th>
                            <th>说明</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="item in gatewayInfo.items" :key="`${item.accountId}-${item.status}`">
                            <td :title="item.accountId">{{ maskOn ? maskAccountName(item.name) : item.name }}</td>
                            <td>{{ item.provider }}</td>
                            <td>
                                <span :class="item.status === 'failed' ? 'br-err' : ''">{{ itemStatusText(item) }}</span>
                            </td>
                            <td>{{ itemDetailText(item) }}</td>
                        </tr>
                        <tr v-if="gatewayInfo.items.length === 0">
                            <td colspan="4" class="br-empty">还没有校准记录</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </section>

        <NModal
            v-model:show="editOpen"
            preset="card"
            :title="editLabel ? `编辑渠道区间 · ${editLabel}` : '编辑渠道区间'"
            style="width: 580px"
            :bordered="false"
            :mask-closable="false"
        >
            <div class="br-edit-form">
                <label v-if="hasGatewayThreshold" class="br-field">
                    <span class="br-field-label">来源（与网关限制器同一套参数）</span>
                    <NSelect
                        v-model:value="editForm.sourceId"
                        :options="editSourceOptions"
                        :placeholder="editSourcePlaceholder"
                        size="small"
                        filterable
                    />
                    <span class="br-section-sub">
                        选「总积分」按账号总余额判断；选具体来源则精确按该来源 id 读数。只决定 Router 怎么选号，不会改你在网关建的条件来源。
                    </span>
                </label>
                <label v-else class="br-field">
                    <span class="br-field-label">窗口名（留空 = 自动挑窗口）</span>
                    <NInput v-model:value="editForm.window" size="small" placeholder="如 Credits；留空自动挑（无 windows 回退 quotaSources 第一项）" />
                </label>
                <div class="br-edit-row">
                    <label class="br-field">
                        <span class="br-field-label">下限 floor（停选线）</span>
                        <NInputNumber v-model:value="editForm.floor" :min="0" :step="10" size="small" style="width: 160px" />
                    </label>
                    <label class="br-field">
                        <span class="br-field-label">上限 ceil（放量线）</span>
                        <NInputNumber v-model:value="editForm.ceil" :min="1" :step="100" size="small" style="width: 160px" />
                    </label>
                </div>
                <label class="br-field">
                    <span class="br-field-label">备注（积分消耗 + 积分有效期）</span>
                    <NInput
                        v-model:value="editForm.note"
                        type="textarea"
                        size="small"
                        :autosize="{ minRows: 3, maxRows: 6 }"
                        :maxlength="200"
                        show-count
                        placeholder="例：单次均 10 / 最高 39 分；签到 +100/天，30 天过期；1000→100 约打 23–87 单，攒满约 10 天"
                    />
                </label>
                <div v-if="editError" class="br-alert danger">{{ editError }}</div>
                <div class="br-edit-actions">
                    <button class="btn small" @click="closeEditor">取消</button>
                    <button class="btn small" @click="saveEditor">确定</button>
                </div>
            </div>
        </NModal>
    </div>
</template>

<style scoped>
.br-page {
    --br-border: #e5e7eb;
    --br-muted: #6b7280;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-height: 0;
}

.br-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 8px 12px;
    background: #fff;
    border: 1px solid var(--br-border);
    border-radius: 10px;
}

.br-bar-left,
.br-bar-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.br-bar-title {
    font-size: 13px;
    font-weight: 600;
    color: #111827;
}

.br-bar-divider {
    width: 1px;
    height: 14px;
    background: #dbe2f0;
}

.br-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1px 8px;
    border-radius: 999px;
    font-size: 11px;
    border: 1px solid transparent;
    white-space: nowrap;
}

.br-chip .chip-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
}

.br-chip.is-ok {
    color: #15803d;
    background: #ecfdf3;
    border-color: #bbf7d0;
}

.br-chip.is-off {
    color: #6b7280;
    background: #f3f4f6;
    border-color: #e5e7eb;
}

.br-chip.is-warn {
    color: #b45309;
    background: #fffbeb;
    border-color: #fde68a;
}

.br-chip.is-danger {
    color: #b91c1c;
    background: #fef2f2;
    border-color: #fecaca;
}

.br-chip.is-dirty {
    color: #92400e;
    background: #fffbeb;
    border-color: #fde68a;
    font-weight: 600;
}

.br-stat {
    font-size: 12px;
    color: var(--br-muted);
    white-space: nowrap;
}

.br-stat b {
    color: #111827;
}

.br-summary {
    font-size: 12px;
    color: #475569;
    background: #f8fafc;
    border: 1px solid var(--br-border);
    border-radius: 8px;
    padding: 6px 10px;
    line-height: 1.6;
}

.br-alert {
    font-size: 12px;
    border-radius: 8px;
    padding: 6px 10px;
}

.br-alert.danger {
    color: #b91c1c;
    background: #fef2f2;
    border: 1px solid #fecaca;
}

.br-alert.ok {
    color: #15803d;
    background: #f0fdf4;
    border: 1px solid #bbf7d0;
}

.br-card {
    background: #fff;
    border: 1px solid var(--br-border);
    border-radius: 10px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.br-section-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.br-section-title {
    font-size: 13px;
    font-weight: 600;
    color: #111827;
    white-space: nowrap;
}

.br-section-sub {
    font-size: 12px;
    color: var(--br-muted);
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.br-section-count {
    font-size: 12px;
    color: var(--br-muted);
    white-space: nowrap;
}

.br-form-row {
    display: flex;
    align-items: flex-end;
    gap: 18px;
    flex-wrap: wrap;
}

.br-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.br-field-label {
    font-size: 12px;
    color: var(--br-muted);
}

.br-table-wrap {
    overflow-x: auto;
}

.br-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
    font-size: 12px;
}

.br-table th,
.br-table td {
    padding: 5px 8px;
    border-bottom: 1px solid #eef2f7;
    text-align: left;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.br-table th {
    color: var(--br-muted);
    font-weight: 600;
    background: #f8fafc;
}

.br-table th.num,
.br-table td.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

.br-empty {
    color: var(--br-muted);
    text-align: center !important;
    padding: 14px 8px !important;
}

.br-note-cell {
    white-space: normal !important;
    overflow: visible !important;
    text-overflow: clip !important;
    vertical-align: top;
}

.br-note-text {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    white-space: normal;
    line-height: 1.55;
}

.br-actions {
    white-space: nowrap;
}

.br-actions .btn + .btn {
    margin-left: 4px;
}

.br-edit-form {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.br-edit-row {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
}

.br-edit-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
}

.br-input {
    width: 100%;
    box-sizing: border-box;
    font-size: 12px;
    padding: 4px 6px;
    border: 1px solid #d1d5db;
    border-radius: 6px;
}

.br-select {
    width: 280px;
}

.br-add-row {
    display: flex;
    align-items: center;
    gap: 8px;
}

.br-mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
}

.br-sub {
    color: var(--br-muted);
}

.br-err {
    color: #b91c1c;
}

.br-calib-line {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
    font-size: 12px;
    color: #475569;
}
</style>
