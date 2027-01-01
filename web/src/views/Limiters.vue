<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput, NSelect, NSwitch } from 'naive-ui';
import ChannelRail from '../components/ChannelRail.vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import Icon from '../components/Icon.vue';
import { fetchLimiters, forceRefresh, fetchAccessLimiters, refreshAccess, fetchConfig, saveConfig, fetchAccessChannels, fetchBalanceRange } from '../api.js';
import { fmtClock } from '../format.js';
import { fmtNumber, isCreditUnit, usageUnitLabel } from '../usageReadings.js';
import { maskAccount, maskAccountName } from '../mask.js';
import { providerTint } from '../providerTint.js';
import { splitChannelKey } from '../../../shared/accessKey.js';
import { familyBrandLabelOf } from '../../../shared/channelMeta.js';

/**
 * 限制器配置页（只读）：每个账号在 Agent2API 网关里的生效条件组 + 此刻判定。
 *
 * 这一页回答「这个号为什么被跳过 / 会不会被跳过」：
 * - 条件组：网关算好的生效组（显式配置优先，没配过的号由旧版 limiters / lowBalance /
 *   渠道缺省**推导**出来 —— 所以每个号都有一组，不代表都手工配过，页面顶部说明写清）；
 * - 判定：余额快照里与条件组按位置对应的读数（命中 / 当前值 / 命中模型）。
 *
 * 数据来自 Router 已同步的两份快照（账号 15 秒 / 余额 60 秒），页面不额外打网关。
 * 两份周期不同，组数或组内条件数对不上时后端整行不给读数（readingsMatched=false）——
 * 这时只显示配置，并标「读数等下一轮」，绝不把旧读数贴到新条件上。
 *
 * 只读页：没有任何编辑 / 保存入口，改限制器仍回 Agent2API 网关的账号设置。
 */
const REFRESH_MS = 5 * 60 * 1000;

/** 接入 id：留空 = Agent2API 专属页；传了 = 新接入复用同一套页面内容 */
const props = defineProps({
    accessId: { type: String, default: '' }
});

function currentAccessLabel() {
    if (props.accessId === 'magpie') {
        return 'Magpie';
    }
    if (props.accessId) {
        return props.accessId;
    }
    return 'Agent2API 网关';
}

function readonlyTitle() {
    if (props.accessId) {
        return `只读页：不写任何配置，改用量上限请到 ${currentAccessLabel()}`;
    }
    return '只读页：不写任何网关配置，改限制器请到 Agent2API 网关的账号设置';
}

function syncButtonTitle() {
    if (props.accessId) {
        return `立即让接入层同步一次 ${currentAccessLabel()} 账号与额度快照，再重读页面`;
    }
    return '立即回网关重拉账号与余额快照，再重读页面';
}

function limitersSubtitle() {
    if (props.accessId) {
        return 'Magpie providers.json 里的账号用量上限（accountCaps / accountWindowCaps / accountWindowAmounts）+ 此刻额度读数（跳过 = 到上限后自动恢复）。';
    }
    return '上方条件组与「网关…」徽标只表示网关限制器（跳过 = 自动恢复，禁用 = 需手动启用）。下方「Router …闸」是 Router 自己判的拦截（区间攒分 / 零额度 / 日预算等），两边分开看、互不冒充。';
}

function readonlyFooter() {
    if (props.accessId) {
        return `只读页 · 不写任何配置 · 改用量上限请到 ${currentAccessLabel()}`;
    }
    return '网关条件组只读（改限制器请到 Agent2API 网关）；「区间限制（只读）」列展示 Router 区间的 floor–ceil（改区间请到「余额区间限制」页）；右上角「并发上限」「单号日上限」是 Router 侧设置';
}

/** 页面本体只读；Agent2API 的按渠道并发上限收纳在右上角弹窗与渠道卡标题行 */
function headBadgeText() {
    return '只读';
}

function headBadgeTitle() {
    if (props.accessId) {
        return readonlyTitle();
    }
    return '账号条件组只读（改限制器请到 Agent2API 网关）；按渠道并发上限在右上角「并发上限」弹窗修改';
}

const snapshot = ref(null);
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
const provider = ref('all');
const keyword = ref('');
/** 只看此刻命中（整号或按模型）的号 */
const onlyHit = ref(false);
let timer = null;

/**
 * 按渠道并发上限（routing.channelLimits，真源 MySQL `router_channel_limit`）：
 * - 键 = 族键（如 agent2api::workbuddy），值 = 该族同时处理几个请求；
 * - 没配的族跟随全局 `maxInFlightPerChannel`（老行为不变）；
 * - 这块是**可写**的，页面其余部分（账号条件组）仍只读；
 * - 只对 Agent2API 显示（Magpie 复用的那页没有这概念）。
 */
const channelLimitFamilies = ref([]);
const channelIdToFamilyKey = ref({});
const channelLimits = ref({});
const configRevision = ref(null);
const globalLimit = ref(2);
const limitSavingKey = ref('');
const limitError = ref('');
const limitModalOpen = ref(false);
const limitModalFilter = ref('all');
const focusedLimitKey = ref('');
const confirmResetAll = ref(false);
const showChannelLimits = computed(() => !props.accessId);

/**
 * 单号日调用次数上限（routing.dailyCallLimit）弹窗状态：
 * 只在「限制器配置」页内加一个弹窗，不新建通用页 id（守 `06-11`）；保存走 `saveConfig` 版本锁。
 */
const dailyModalOpen = ref(false);
const dailySaving = ref(false);
const dailyError = ref('');
const dailyForm = ref({ enabled: false, providers: {} });
const dailyDraftInputs = ref({});
const dailyFamilyOptions = ref([]);

/** 已单独配了上限的渠道族数量（按钮角标用，显式循环计数不用短路兜底） */
const dailyConfiguredCount = computed(() => {
    const providers = dailyForm.value && dailyForm.value.providers;
    if (!providers || typeof providers !== 'object') {
        return 0;
    }
    let count = 0;
    for (const value of Object.values(providers)) {
        const num = Number(value);
        if (Number.isInteger(num) && num >= 1) {
            count += 1;
        }
    }
    return count;
});

/** 转文本（null/undefined → 空串），不用 ?? 兜底 */
function textOfInput(value) {
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

/** 候选列表里取第一个非空文本（显式判空循环，不用 || 链式兜底） */
function firstNonEmpty(values) {
    for (const v of values) {
        const s = textOfInput(v).trim();
        if (s) {
            return s;
        }
    }
    return '';
}

/**
 * 渠道族显示名：多成员族去掉渠道名尾部的地区版本词（AutoClaw 国内版 → AutoClaw），
 * 单成员族保留渠道全名（与「渠道族」页、账号与余额页同一口径）。
 *
 * @param {string} label 族内渠道显示名
 * @param {number} memberCount 族内成员渠道数
 * @returns {string} 族显示名
 */
function familyLabelFor(label, memberCount) {
    if (memberCount > 1) {
        return familyBrandLabelOf(label);
    }
    return label;
}

/** 弹窗行：已配置项排前面，其余按中文名排；列表外（已删渠道）的旧配置也列出来方便清理 */
const dailyRows = computed(() => {
    const names = new Map();
    const logos = new Map();
    for (const opt of dailyFamilyOptions.value) {
        names.set(opt.family, opt.label);
        logos.set(opt.family, opt.logoProvider);
    }
    const keys = new Set(Object.keys(dailyDraftInputs.value));
    for (const opt of dailyFamilyOptions.value) {
        keys.add(opt.family);
    }
    const rows = [];
    for (const key of keys) {
        let label = `${key}（列表外）`;
        if (names.has(key)) {
            label = names.get(key);
        }
        let logo = key;
        if (logos.has(key)) {
            logo = logos.get(key);
        }
        const raw = Number(dailyDraftInputs.value[key]);
        let configured = false;
        if (Number.isInteger(raw) && raw >= 1 && raw <= 100000) {
            configured = true;
        }
        rows.push({ family: key, label, logoProvider: logo, configured });
    }
    rows.sort((left, right) => {
        if (left.configured !== right.configured) {
            if (left.configured) {
                return -1;
            }
            return 1;
        }
        return left.label.localeCompare(right.label, 'zh-CN');
    });
    return rows;
});

/** 剥掉接入前缀，供 ProviderLogo 按裸渠道 id 查图标 */
function logoProviderOf(key) {
    const parsed = splitChannelKey(String(key ?? ''));
    if (parsed.channelId) {
        return parsed.channelId;
    }
    return String(key ?? '');
}

/** 已配置但接入层清单里没有的族键（渠道已删 / 刚建还没同步）也列出来，标「列表外」。 */
const channelLimitRows = computed(() => {
    const names = new Map(channelLimitFamilies.value.map(item => [item.key, item.name]));
    const keys = new Set(channelLimitFamilies.value.map(item => item.key));
    for (const key of Object.keys(channelLimits.value)) {
        keys.add(key);
    }
    const rows = [...keys].map(key => {
        const raw = Number(channelLimits.value[key]);
        const overridden = Number.isFinite(raw) && raw >= 1;
        let choice = 0;
        if (overridden) {
            choice = Math.floor(raw);
        }
        let name = key;
        const mappedName = names.get(key);
        if (mappedName) {
            name = mappedName;
        } else if (channelLimits.value[key] !== undefined) {
            name = `${key}（列表外）`;
        }
        let effective = globalLimit.value;
        if (overridden) {
            effective = choice;
        }
        return {
            key,
            logoProvider: logoProviderOf(key),
            name,
            choice,
            overridden,
            effective
        };
    });
    // 单独设过的排前面，其余按族键排
    rows.sort((left, right) => {
        if (left.overridden !== right.overridden) {
            if (left.overridden) {
                return -1;
            }
            return 1;
        }
        return left.key.localeCompare(right.key);
    });
    return rows;
});

const overriddenLimitCount = computed(() => channelLimitRows.value.filter(row => row.overridden).length);

const visibleLimitRows = computed(() => {
    if (limitModalFilter.value === 'overridden') {
        return channelLimitRows.value.filter(row => row.overridden);
    }
    return channelLimitRows.value;
});

/** 按渠道 id 查并发上限展示（供每张渠道卡标题行右侧徽标使用） */
function channelLimitInfoOf(providerId) {
    const id = String(providerId ?? '');
    let familyKey = '';
    const mapped = channelIdToFamilyKey.value[id];
    if (mapped) {
        familyKey = mapped;
    } else {
        familyKey = `agent2api::${id}`;
    }
    const raw = Number(channelLimits.value[familyKey]);
    const overridden = Number.isFinite(raw) && raw >= 1;
    let effective = globalLimit.value;
    let choice = 0;
    if (overridden) {
        choice = Math.floor(raw);
        effective = choice;
    }
    return { familyKey, overridden, effective, choice };
}

function channelLimitTip(providerId) {
    const info = channelLimitInfoOf(providerId);
    if (info.overridden) {
        return `该渠道单独设了并发上限 ${info.effective} 个（全局默认 ${globalLimit.value} 个）；点击打开弹窗调整`;
    }
    return `跟随全局默认并发上限 ${globalLimit.value} 个；点击打开弹窗单独设置`;
}

/** 读一次配置与渠道清单：取并发上限草稿 / 全局值 / revision（乐观锁）。 */
async function loadChannelLimits() {
    if (props.accessId) {
        return;
    }
    try {
        const [config, accessChannels, rangeInfo] = await Promise.all([
            fetchConfig(),
            fetchAccessChannels().catch(() => null),
            fetchBalanceRange().catch(() => null)
        ]);
        channelLimits.value = { ...(config?.routing?.channelLimits ?? {}) };
        const global = Number(config?.routing?.maxInFlightPerChannel);
        if (Number.isFinite(global) && global >= 1) {
            globalLimit.value = Math.floor(global);
        }
        configRevision.value = config?.db?.revision ?? null;
        // 单号日调用上限草稿与渠道族候选（族键与 balanceRange 同口径：裸族键如 dumate）
        const dlRaw = config?.routing?.dailyCallLimit;
        let dlEnabled = false;
        const dlProviders = {};
        if (dlRaw && typeof dlRaw === 'object') {
            if (dlRaw.enabled === true) {
                dlEnabled = true;
            }
            if (dlRaw.providers && typeof dlRaw.providers === 'object' && !Array.isArray(dlRaw.providers)) {
                for (const [k, v] of Object.entries(dlRaw.providers)) {
                    const key = String(k).trim().toLowerCase();
                    const num = Number(v);
                    if (key && Number.isInteger(num) && num >= 1) {
                        dlProviders[key] = num;
                    }
                }
            }
        }
        dailyForm.value = { enabled: dlEnabled, providers: dlProviders };
        const famOpts = [];
        const famCounts = new Map();
        const rangeProviders = [];
        if (rangeInfo && Array.isArray(rangeInfo.providers)) {
            for (const item of rangeInfo.providers) {
                const fam = firstNonEmpty([item?.family, item?.provider]).toLowerCase();
                if (!fam) {
                    continue;
                }
                let count = famCounts.get(fam);
                if (count === undefined) {
                    famCounts.set(fam, 1);
                } else {
                    famCounts.set(fam, count + 1);
                }
                rangeProviders.push({ item, fam });
            }
        }
        for (const entry of rangeProviders) {
            if (famOpts.some(opt => opt.family === entry.fam)) {
                continue;
            }
            const item = entry.item;
            const rawLabel = firstNonEmpty([item?.label, item?.provider, entry.fam]);
            let memberCount = famCounts.get(entry.fam);
            if (memberCount === undefined) {
                memberCount = 1;
            }
            const label = familyLabelFor(rawLabel, memberCount);
            const logo = firstNonEmpty([item?.provider, entry.fam]);
            famOpts.push({ family: entry.fam, label, logoProvider: logo });
        }
        dailyFamilyOptions.value = famOpts;
        const families = new Map();
        const idMap = {};
        for (const channel of accessChannels?.channels ?? []) {
            const key = String(channel?.familyKey ?? '').trim();
            const channelId = String(channel?.channelId ?? '').trim();
            if (!key || String(channel?.accessId ?? '') !== 'agent2api') {
                continue;
            }
            if (channelId && !idMap[channelId]) {
                idMap[channelId] = key;
            }
            let entry = families.get(key);
            if (entry === undefined) {
                let label = key;
                if (channel?.label) {
                    label = String(channel.label).trim();
                } else if (channelId) {
                    label = channelId;
                }
                if (!label) {
                    label = key;
                }
                entry = { key, label, memberCount: 0 };
                families.set(key, entry);
            }
            entry.memberCount += 1;
        }
        channelLimitFamilies.value = [...families.values()].map(entry => ({
            key: entry.key,
            name: familyLabelFor(entry.label, entry.memberCount)
        }));
        channelIdToFamilyKey.value = idMap;
    } catch {
        // 读不到不阻断本页：并发块退化成只有已配项，账号条件组照常展示
    }
}

/** 打开按渠道并发上限弹窗；传 focusKey 时切回全部视图并高亮定位该渠道行 */
function openLimitModal(focusKey = '') {
    confirmResetAll.value = false;
    limitError.value = '';
    if (focusKey) {
        limitModalFilter.value = 'all';
        focusedLimitKey.value = focusKey;
    } else {
        focusedLimitKey.value = '';
    }
    limitModalOpen.value = true;
    if (focusKey) {
        nextTick(() => {
            const target = document.querySelector(`[data-limit-row="${CSS.escape(focusKey)}"]`);
            if (target && typeof target.scrollIntoView === 'function') {
                target.scrollIntoView({ block: 'nearest' });
            }
        });
    }
}

function closeLimitModal() {
    limitModalOpen.value = false;
    focusedLimitKey.value = '';
    confirmResetAll.value = false;
}

function onModalKeydown(event) {
    if (event.key === 'Escape' && limitModalOpen.value) {
        closeLimitModal();
    }
    if (event.key === 'Escape' && dailyModalOpen.value && !dailySaving.value) {
        closeDailyModal();
    }
}

/** 打开单号日上限弹窗：从当前已保存配置重建输入草稿（空串 = 该渠道族不限） */
function openDailyModal() {
    dailyError.value = '';
    const draft = {};
    for (const opt of dailyFamilyOptions.value) {
        draft[opt.family] = '';
    }
    const providers = dailyForm.value && dailyForm.value.providers;
    if (providers && typeof providers === 'object') {
        for (const [k, v] of Object.entries(providers)) {
            draft[k] = String(v);
        }
    }
    dailyDraftInputs.value = draft;
    dailyModalOpen.value = true;
}

function closeDailyModal() {
    if (dailySaving.value) {
        return;
    }
    dailyModalOpen.value = false;
    dailyError.value = '';
}

function onDailyInput(family, value) {
    dailyDraftInputs.value = { ...dailyDraftInputs.value, [family]: textOfInput(value) };
}

function dailySaveButtonText() {
    if (dailySaving.value) {
        return '保存中…';
    }
    return '保存设置';
}

/** 一键清空全部渠道上限（只改草稿，点「保存」才落库） */
function clearAllDailyDrafts() {
    const next = {};
    for (const key of Object.keys(dailyDraftInputs.value)) {
        next[key] = '';
    }
    dailyDraftInputs.value = next;
}

/** 保存单号日上限（先本地逐条校验整数范围，再带 revision 走 PUT /api/router/config） */
async function saveDailyLimit() {
    const providers = {};
    for (const [key, value] of Object.entries(dailyDraftInputs.value)) {
        const raw = textOfInput(value).trim();
        if (!raw) {
            continue;
        }
        const num = Number(raw);
        if (!Number.isInteger(num) || num < 1 || num > 100000) {
            dailyError.value = `渠道「${key}」每天次数必须是 1～100000 的整数（留空 = 不限）`;
            return;
        }
        providers[key] = num;
    }
    const enabled = dailyForm.value.enabled === true;
    dailySaving.value = true;
    dailyError.value = '';
    try {
        const payload = await saveConfig({ dailyCallLimit: { enabled, providers } }, configRevision.value);
        const saved = payload?.routing?.dailyCallLimit;
        if (saved && typeof saved === 'object' && saved.providers && typeof saved.providers === 'object') {
            dailyForm.value = { enabled: saved.enabled === true, providers: { ...saved.providers } };
        } else {
            dailyForm.value = { enabled, providers };
        }
        if (payload?.db && Number.isFinite(Number(payload.db.revision))) {
            configRevision.value = Number(payload.db.revision);
        }
        const nextDraft = {};
        for (const opt of dailyFamilyOptions.value) {
            nextDraft[opt.family] = '';
        }
        for (const [k, v] of Object.entries(dailyForm.value.providers)) {
            nextDraft[k] = String(v);
        }
        dailyDraftInputs.value = nextDraft;
        dailyModalOpen.value = false;
        load(false);
    } catch (error) {
        if (error && Number(error.status) === 409) {
            dailyError.value = '配置已被别处修改（版本冲突）：请关闭弹窗后点页面「刷新」，再重新打开保存';
        } else {
            let msg = '未知错误';
            if (error && error.message) {
                msg = error.message;
            }
            dailyError.value = `保存失败：${msg}`;
        }
    } finally {
        dailySaving.value = false;
    }
}

/** 保存渠道并发上限表（带乐观锁 409 校验，失败自动回滚） */
async function persistChannelLimits(next, rollback, savingKey) {
    channelLimits.value = next;
    limitSavingKey.value = savingKey;
    limitError.value = '';
    try {
        const payload = await saveConfig({ channelLimits: next }, configRevision.value);
        channelLimits.value = { ...(payload?.routing?.channelLimits ?? {}) };
        configRevision.value = payload?.db?.revision ?? configRevision.value;
        const global = Number(payload?.routing?.maxInFlightPerChannel);
        if (Number.isFinite(global) && global >= 1) {
            globalLimit.value = Math.floor(global);
        }
    } catch (error) {
        channelLimits.value = rollback;
        if (error?.status === 409) {
            limitError.value = '配置已被别处修改，请点「重载配置」后再改';
        } else {
            limitError.value = `保存失败：${error?.message || error}`;
        }
    } finally {
        limitSavingKey.value = '';
    }
}

/**
 * 改一条渠道的并发上限：0 = 移除覆盖（跟随全局），其它 = 单独设值。
 */
async function onLimitChange(key, value) {
    const next = { ...channelLimits.value };
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) {
        delete next[key];
    } else {
        next[key] = Math.floor(num);
    }
    const before = { ...channelLimits.value };
    confirmResetAll.value = false;
    await persistChannelLimits(next, before, key);
}

/** 一键清空所有单独覆盖（全部恢复跟随全局默认；二次点击防误触） */
async function resetAllChannelLimits() {
    if (!confirmResetAll.value) {
        confirmResetAll.value = true;
        return;
    }
    confirmResetAll.value = false;
    const before = { ...channelLimits.value };
    await persistChannelLimits({}, before, '__all__');
}

/** 轮询与手动刷新会叠：只接受最新一轮的结果（与账号页同一套写法） */
let requestSeq = 0;

async function load(force = false) {
    const seq = requestSeq + 1;
    requestSeq = seq;
    loading.value = true;
    try {
        if (force) {
            if (props.accessId) {
                await refreshAccess(props.accessId);
            } else {
                await forceRefresh();
            }
        }
        let data;
        if (props.accessId) {
            data = await fetchAccessLimiters(props.accessId);
        } else {
            data = await fetchLimiters();
        }
        if (seq !== requestSeq) {
            return;
        }
        snapshot.value = data;
        error.value = '';
        updatedAt.value = Number(data?.at) || Date.now();
    } catch (e) {
        if (seq !== requestSeq) {
            return;
        }
        error.value = e?.message || String(e);
    } finally {
        if (seq === requestSeq) {
            loading.value = false;
        }
    }
}

onMounted(() => {
    load();
    // 按渠道并发上限：只有 Agent2API 页有这块（Magpie 复用页没有）；读不到不阻断本页
    loadChannelLimits();
    timer = setInterval(() => load(false), REFRESH_MS);
    window.addEventListener('keydown', onModalKeydown);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
    window.removeEventListener('keydown', onModalKeydown);
});

const summary = computed(() => snapshot.value?.summary ?? {
    channels: 0,
    accounts: 0,
    withGroups: 0,
    hit: 0,
    accountHit: 0,
    routerBlocked: 0,
    pendingReadings: 0
});

/** 渠道下拉：全部 + 每个渠道（带账号数） */
const providerOptions = computed(() => {
    const list = [{ value: 'all', label: `全部（${summary.value.accounts}）` }];
    for (const channel of snapshot.value?.channels ?? []) {
        list.push({ value: channel.provider, label: `${channel.label}（${channel.accountCount}）` });
    }
    return list;
});

/** 账号是否命中当前筛选（渠道 / 关键词 / 只看已触发） */
function matchesFilter(row, kw) {
    if (onlyHit.value && !row.anyHit) {
        return false;
    }
    if (!kw) {
        return true;
    }
    const text = [row.name, row.shortId, row.accountId, row.providerLabel, row.provider]
        .map(value => String(value ?? '').toLowerCase())
        .join(' ');
    return text.includes(kw);
}

/** 筛选后的渠道卡片：空组不渲染空壳 */
const shownChannels = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    const list = [];
    for (const channel of snapshot.value?.channels ?? []) {
        if (provider.value !== 'all' && channel.provider !== provider.value) {
            continue;
        }
        const accounts = channel.accounts.filter(row => matchesFilter(row, kw));
        if (accounts.length === 0) {
            continue;
        }
        list.push({ ...channel, accounts });
    }
    return list;
});

/** 当前可见行数（工具栏与页脚共用） */
const visibleRows = computed(() => shownChannels.value.reduce((sum, channel) => sum + channel.accounts.length, 0));

/** 左栏目录：当前筛选后的渠道 */
const railItems = computed(() => shownChannels.value.map(channel => ({
    id: channel.provider,
    label: channel.label,
    count: channel.accounts.length
})));

/* ─── 条件组文案 ───────────────────────────────────────── */

const METRIC_LABELS = {
    remaining: '剩余额度',
    remaining_percent: '剩余比例',
    used: '已用额度',
    used_percent: '已用比例',
    tokens: '本地 Token 消耗',
    requests: '本地请求次数'
};

const RESET_LABELS = {
    fixed: '固定窗口',
    rolling: '滚动窗口',
    daily: '自然日',
    weekly: '自然周',
    monthly: '自然月',
    total: '累计'
};

const COMPARISON_SIGNS = { lt: '<', lte: '≤', gte: '≥' };

/** 度量词中文名：白名单外原样显示（后端不丢未知词） */
function metricLabel(metric) {
    return METRIC_LABELS[metric] ?? metric;
}

/** 比较符：未知按原样 */
function comparisonSign(comparison) {
    return COMPARISON_SIGNS[comparison] ?? comparison;
}

/**
 * 条件读数的单位：比例类写 %、Token 写 Token、次数写「次」，
 * 其余跟该号余额读数同单位（阈值与余额同单位，读不到就留空）。
 */
function conditionUnit(condition, row) {
    if (condition.metric === 'remaining_percent' || condition.metric === 'used_percent') {
        return '%';
    }
    if (condition.metric === 'tokens') {
        return 'Token';
    }
    if (condition.metric === 'requests') {
        return '次';
    }
    const unit = condition.sourceUnit || row.unit;
    return unit ? usageUnitLabel(unit) : '';
}

/** 统计窗口文案：固定 / 滚动带时长，自然周期只写周期名 */
function windowText(window) {
    if (!window) {
        return '';
    }
    const label = RESET_LABELS[window.reset] ?? window.reset;
    if (window.reset === 'fixed' || window.reset === 'rolling') {
        return window.seconds > 0 ? `${label} ${windowDuration(window.seconds)}` : label;
    }
    return label;
}

/** 窗口时长（秒）→ 人话：分钟 / 小时 / 天，不带等号前缀 */
function windowDuration(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) {
        return '';
    }
    if (value < 3600) {
        return `${Math.round(value / 60)} 分钟`;
    }
    if (value < 86400) {
        const hours = value / 3600;
        return Number.isInteger(hours) ? `${hours} 小时` : `${hours.toFixed(1)} 小时`;
    }
    const days = value / 86400;
    return Number.isInteger(days) ? `${days} 天` : `${days.toFixed(1)} 天`;
}

/** 额度来源显示名：条件里带来源时用它的 label；账号主额度按单位区分「总积分 / 账号主额度」 */
function sourceLabelOf(condition, row) {
    const id = condition.sourceId;
    if (id === 'local') {
        return '本地用量保护';
    }
    if (!id || id === 'account') {
        return isCreditUnit(condition.sourceUnit || row.unit) ? '总积分' : '账号主额度';
    }
    return condition.sourceLabel || id;
}

/** 一条条件的整句文案：来源 · 模型范围 · 度量 比较符 阈值 单位（窗口） */
function conditionText(condition, row) {
    const parts = [sourceLabelOf(condition, row)];
    parts.push(condition.models.length ? condition.models.join('、') : '全部模型');
    const unit = conditionUnit(condition, row);
    const quota = `${metricLabel(condition.metric)} ${comparisonSign(condition.comparison)} ${fmtNumber(condition.threshold)}${unit ? ` ${unit}` : ''}`;
    parts.push(quota);
    const window = windowText(condition.window);
    const head = parts.join(' · ');
    return window ? `${head}（${window}）` : head;
}

/** 动作文案：跳过会自动恢复，禁用要手动启用 */
function actionText(action) {
    if (action === 'disable') {
        return '禁用（需手动启用）';
    }
    return '跳过（自动恢复）';
}

/** 范围文案：整号 / 按模型（按模型时附命中模型清单） */
function targetText(group) {
    if (group.target === 'models') {
        return '按模型';
    }
    return '整个账号';
}

/**
 * 一组的状态徽章：已触发（整号）/ 已触发（按模型）/ 未触发 / 读数等下一轮 / 已停用。
 * 停用组永远不算触发（网关也不判它），所以排在最前。
 */
function groupBadge(group) {
    if (!group.enabled) {
        return { text: '已停用', cls: 'off', title: '这一组被停用：网关判定时直接忽略它，不会拦任何请求' };
    }
    if (!group.state) {
        return { text: '读数等下一轮', cls: 'pending', title: '账号清单与余额快照的组数对不上（刚改过配置或快照还没刷新），这一轮只显示配置' };
    }
    if (group.state.hit !== true) {
        return { text: '未触发', cls: 'ok', title: '条件此刻不成立，网关不会因这一组跳过该号' };
    }
    if (group.state.account === true) {
        return { text: '已触发 · 整号', cls: 'hit', title: '条件成立且不限模型：网关会跳过整个账号' };
    }
    const models = group.state.models.length ? `：${group.state.models.join('、')}` : '';
    return { text: '已触发 · 按模型', cls: 'warn', title: `条件成立但限定模型${models}；同号其它模型照常服务` };
}

/** 一条条件的当前读数：有读数写数值 + 单位，没读数写原因 */
function readingText(reading, condition, row) {
    if (!reading) {
        return '';
    }
    if (!reading.known || reading.value === null) {
        return reading.reason || '暂无读数';
    }
    const unit = conditionUnit(condition, row);
    const modelEntries = Object.entries(reading.modelValues ?? {});
    if (modelEntries.length > 0) {
        return modelEntries
            .map(([model, value]) => `${model}：${fmtNumber(value)}${unit ? ` ${unit}` : ''}`)
            .join(' · ');
    }
    return `${fmtNumber(reading.value)}${unit ? ` ${unit}` : ''}`;
}

/** 网关限制器条件组的命中徽标（只代表网关条件组，不代表 Router 自有闸） */
function accountBadge(row) {
    if (row.anyHit) {
        const accountHit = row.groups.some(group => group.state?.hit === true && group.state?.account === true);
        if (accountHit) {
            return { text: '网关整号跳过', cls: 'danger', title: '网关限制器条件组：有整号级条件组此刻命中，网关转发时会跳过这个号' };
        }
        return { text: '网关按模型受限', cls: 'warn', title: '网关限制器条件组：带模型限定的条件组命中，这些模型被跳过，同号其它模型照常' };
    }
    if (row.groupCount > 0 && !row.readingsMatched) {
        return { text: '读数待同步', cls: 'info', title: '网关条件组与余额快照还没对齐，这一轮看不出网关是否命中' };
    }
    return { text: '网关未触发', cls: 'ok', title: '网关限制器条件组：当前没有任何条件组命中（下方若另有「Router …闸」，那是 Router 本地拦的）' };
}

/** Router 自有闸说明数组（后端 limiterView 已算好，纯前端兜底成数组） */
function routerBlocksOf(row) {
    if (!row || !Array.isArray(row.routerBlocks)) {
        return [];
    }
    return row.routerBlocks;
}

/** 日调用计数展示：只在「本族已启用日上限」时显示「今日调用 X / Y 次」 */
function dailyUsageText(row) {
    const d = row && row.dailyLimit;
    if (!d || d.active !== true) {
        return '';
    }
    let text = `今日调用 ${fmtNumber(d.count)} / ${fmtNumber(d.maxPerDay)} 次`;
    if (d.blocked === true) {
        text = `${text}（已封顶）`;
    }
    return text;
}

function dailyUsageTip(row) {
    const d = row && row.dailyLimit;
    if (!d || d.active !== true) {
        return '';
    }
    return `单号日调用次数上限（Router 自有闸）：到 ${d.maxPerDay} 次今天不再选这个号，北京时间次日 0 点自动恢复（不锁号、不影响其它号）。计数按真实发去上游的请求次数计（含重试）。`;
}

/** 账号余额读数：未查询不拿 0 冒充 */
function balanceText(row) {
    if (row.balanceUnlimited) {
        return '不限量';
    }
    if (row.balanceRemaining === null || row.balanceRemaining === undefined) {
        return '未查询';
    }
    let unit = '';
    if (row.unit) {
        unit = usageUnitLabel(row.unit);
    }
    let text = fmtNumber(row.balanceRemaining);
    if (unit) {
        text = `${text} ${unit}`;
    }
    return text;
}

/** 该账号是否命中了生效中的余额区间规则（row.balanceRange 由后端 evaluate 给出，未配或停用为 null） */
function hasRangeRule(row) {
    const r = row ? row.balanceRange : null;
    if (!r || typeof r !== 'object') {
        return false;
    }
    if (r.enabled === false) {
        return false;
    }
    return true;
}

/** 区间上下限数字文案（floor – ceil），未配区间显示 — */
function rangeBoundsText(row) {
    if (!hasRangeRule(row)) {
        return '—';
    }
    const r = row.balanceRange;
    return `${fmtNumber(r.floor)} – ${fmtNumber(r.ceil)}`;
}

/** 区间来源与当前区间读数（读不到不拿 0 冒充） */
function rangeReadingText(row) {
    if (!hasRangeRule(row)) {
        return '';
    }
    const r = row.balanceRange;
    let source = '';
    if (typeof r.window === 'string') {
        source = r.window.trim();
    }
    let amount = '无有效读数';
    if (r.remaining !== null && r.remaining !== undefined) {
        let unit = '';
        if (r.unit) {
            unit = usageUnitLabel(r.unit);
        }
        amount = fmtNumber(r.remaining);
        if (unit) {
            amount = `${amount} ${unit}`;
        }
    }
    if (source) {
        return `${source} · ${amount}`;
    }
    return amount;
}

/** 区间迟滞状态徽标文案与颜色类（纯展示，与网关条件组状态分开） */
function rangeStatusInfo(row) {
    if (!hasRangeRule(row)) {
        return { text: '', cls: '', tip: '该渠道未配置余额区间限制（或区间总开关未启用）' };
    }
    const r = row.balanceRange;
    let tip = `Router 区间限制（只读）：下限 floor ${fmtNumber(r.floor)}，上限 ceil ${fmtNumber(r.ceil)}，当前读数 ${rangeReadingText(row)}。`;
    tip += '读数攒到上限才放量、回落到下限才停选；这是 Router 自己的选路闸，与网关限制器条件组互不干扰。改区间请到「余额区间限制」页。';
    if (r.unknown === true) {
        if (r.queryError === true) {
            return { text: '查询失败·跳过', cls: 'warn', tip };
        }
        return { text: '读数缺失·跳过', cls: 'warn', tip };
    }
    if (r.blocked === true) {
        return { text: '攒分中', cls: 'warn', tip };
    }
    if (r.armed === true) {
        return { text: '放量中', cls: 'ok', tip };
    }
    return { text: '可用', cls: 'ok', tip };
}
</script>

<template>
    <div class="account-page page-with-rail">
        <ChannelRail :items="railItems" />
        <section class="acct-panel">
            <header class="lim-head">
                <div class="lim-head-main">
                    <div class="lim-title-line">
                        <span class="lim-title">限制器配置</span>
                        <span class="lim-total">共 {{ summary.accounts }} 个账号 · {{ summary.channels }} 个渠道</span>
                        <span class="lim-ro" :title="headBadgeTitle()">{{ headBadgeText() }}</span>
                    </div>
                    <p class="lim-sub">
                        {{ limitersSubtitle() }}
                    </p>
                </div>
                <div class="lim-head-actions">
                    <span class="refresh-note">条件组更新于 {{ fmtClock(snapshot?.accountsAt) }} · 余额读数更新于 {{ fmtClock(snapshot?.usageAt) }}</span>
                    <button
                        v-if="showChannelLimits"
                        type="button"
                        class="btn small lim-limit-trigger"
                        :title="`按渠道设置并发上限（已单独设 ${overriddenLimitCount} 个，全局默认 ${globalLimit} 个）`"
                        @click="openLimitModal()"
                    >
                        <span>并发上限</span>
                        <span v-if="overriddenLimitCount > 0" class="lim-limit-badge">{{ overriddenLimitCount }}</span>
                    </button>
                    <button
                        v-if="showChannelLimits"
                        type="button"
                        class="btn small lim-limit-trigger"
                        title="按渠道设置单号每天最多调用次数（Router 自有闸，不写网关限制器；达到后只跳过该号到次日 0 点）"
                        @click="openDailyModal()"
                    >
                        <span>单号日上限</span>
                        <span v-if="dailyConfiguredCount > 0" class="lim-limit-badge">{{ dailyConfiguredCount }}</span>
                    </button>
                    <button class="btn small" :disabled="loading" title="重读 Router 本地快照，不访问网关" @click="load(false)">刷新</button>
                    <button class="btn small" :disabled="loading" :title="syncButtonTitle()" @click="load(true)">同步</button>
                </div>
            </header>

            <!-- 统计条：一屏看清规模与命中 -->
            <div class="lim-stats">
                <div class="lim-stat">
                    <b>{{ summary.accounts }}</b>
                    <span>账号</span>
                </div>
                <div class="lim-stat">
                    <b>{{ summary.withGroups }}</b>
                    <span>带条件组</span>
                </div>
                <div class="lim-stat hit" title="网关限制器条件组此刻命中的账号数">
                    <b>{{ summary.hit }}</b>
                    <span>网关限制器命中</span>
                </div>
                <div class="lim-stat hit" title="网关整号级条件组命中的账号数">
                    <b>{{ summary.accountHit }}</b>
                    <span>网关整号跳过</span>
                </div>
                <div v-if="!props.accessId" class="lim-stat" title="被 Router 自己的区间限制 / 零额度硬闸 / 日预算闸拦着的账号数（与网关条件组命中分开统计）">
                    <b>{{ summary.routerBlocked }}</b>
                    <span>Router 自有闸拦截</span>
                </div>
                <div class="lim-stat pending">
                    <b>{{ summary.pendingReadings }}</b>
                    <span>读数待同步</span>
                </div>
            </div>

            <!-- 筛选条 -->
            <div class="acct-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">渠道</span>
                    <n-select v-model:value="provider" :options="providerOptions" size="small" class="provider-select" />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="账号名 / 备注 / 编号"
                        class="acct-search"
                    />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">范围</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: !onlyHit }" @click="onlyHit = false">
                            全部 <b class="seg-count">{{ summary.accounts }}</b>
                        </button>
                        <button class="seg-btn" :class="{ active: onlyHit }" @click="onlyHit = true" title="只筛网关限制器条件组此刻命中的账号（不含仅被 Router 区间闸拦住的号）">
                            只看网关命中 <b class="seg-count">{{ summary.hit }}</b>
                        </button>
                    </div>
                </div>
                <span class="muted-text acct-toolbar-note">显示 {{ visibleRows }} 行</span>
            </div>

            <div v-if="error" class="banner error acct-banner">限制器读数失败：{{ error }}</div>

            <!-- 首轮加载：骨架 -->
            <div v-if="!updatedAt && loading" class="lim-skeleton" aria-hidden="true">
                <div v-for="row in 6" :key="row" class="lim-skeleton-row">
                    <span class="lim-sk lim-sk-acct"></span>
                    <span class="lim-sk lim-sk-wide"></span>
                </div>
            </div>

            <div v-else-if="shownChannels.length === 0" class="empty acct-empty">
                <template v-if="summary.accounts === 0">还没有账号快照（网关可能没连上）</template>
                <template v-else>没有匹配的账号</template>
            </div>

            <div v-else class="lim-scroll">
                <section
                    v-for="channel in shownChannels"
                    :key="channel.provider"
                    class="acct-group-card lim-channel"
                    :data-channel-id="channel.provider"
                    :style="providerTint(channel.provider)"
                >
                    <div class="grp-band">
                        <div class="grp-band-inner">
                            <span class="grp-rank">第 {{ channel.rank || '—' }} 顺位</span>
                            <ProviderLogo :provider="channel.provider" :label="channel.label" :size="20" :radius="5" />
                            <span class="grp-name">{{ channel.label }}</span>
                            <span class="grp-stat">
                                {{ channel.accounts.length }} 个账号<template v-if="channel.hitCount"> · 命中 {{ channel.hitCount }}</template>
                            </span>
                            <span class="grp-spacer"></span>
                            <button
                                v-if="showChannelLimits"
                                type="button"
                                class="lim-inline-limit"
                                :class="{ 'is-overridden': channelLimitInfoOf(channel.provider).overridden }"
                                :title="channelLimitTip(channel.provider)"
                                @click="openLimitModal(channelLimitInfoOf(channel.provider).familyKey)"
                            >
                                <span>并发上限</span>
                                <b>{{ channelLimitInfoOf(channel.provider).effective }}</b>
                                <span v-if="channelLimitInfoOf(channel.provider).overridden" class="lim-inline-tag">单独</span>
                                <span v-else class="lim-inline-tag">默认</span>
                            </button>
                        </div>
                    </div>
                    <table class="acct-table lim-table">
                        <colgroup>
                            <col class="lim-col-account" />
                            <col class="lim-col-groups" />
                            <col class="lim-col-range" />
                            <col class="lim-col-state" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>账号</th>
                                <th>条件组（来源 · 模型范围 · 条件）</th>
                                <th class="ta-center" title="Router 余额区间限制的上下限 floor–ceil、来源与当前读数（只读展示，与左侧网关条件组各自独立）">区间限制（只读）</th>
                                <th class="ta-center">状态</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr
                                v-for="row in channel.accounts"
                                :key="row.accountId"
                                class="acct-row"
                                :class="{ 'row-disabled': !row.enabled }"
                            >
                                <td class="lim-cell-account">
                                    <div class="acct-name" :title="maskAccount(row.accountId)">{{ maskAccountName(row.name) }}</div>
                                    <div class="acct-sub">
                                        <span class="sub-item mono" title="账号 ID 后 8 位">{{ maskAccount(row.shortId) }}</span>
                                        <span class="sub-item" title="当前余额读数（与条件阈值同单位）">余额 {{ balanceText(row) }}</span>
                                    </div>
                                </td>
                                <td class="lim-cell-groups">
                                    <div v-if="row.groupCount === 0" class="lim-none">网关没有为这个号下发任何限制器（不拦）</div>
                                    <div
                                        v-for="(group, index) in row.groups"
                                        :key="index"
                                        class="lim-group"
                                        :class="{ off: !group.enabled, hit: group.state?.hit === true }"
                                    >
                                        <div class="lim-group-head">
                                            <span class="lim-group-no">条件组 {{ index + 1 }}</span>
                                            <span class="lim-badge" :class="groupBadge(group).cls" :title="groupBadge(group).title">
                                                {{ groupBadge(group).text }}
                                            </span>
                                            <span class="lim-meta" title="动作：跳过会自动恢复（余额回升 / 窗口重置）；禁用要手动启用">
                                                {{ actionText(group.action) }}
                                            </span>
                                            <span class="lim-meta" :title="group.target === 'models' ? '只拦条件里列的模型，同号其它模型照常' : '命中后拦整个账号'">
                                                {{ targetText(group) }}
                                            </span>
                                        </div>
                                        <div
                                            v-for="(condition, conditionIndex) in group.conditions"
                                            :key="conditionIndex"
                                            class="lim-cond"
                                        >
                                            <span class="lim-cond-join">{{ conditionIndex === 0 ? '当' : (condition.join === 'and' ? '且' : '或') }}</span>
                                            <span class="lim-cond-text" :title="conditionText(condition, row)">{{ conditionText(condition, row) }}</span>
                                            <span
                                                v-if="group.state && group.state.conditions[conditionIndex]"
                                                class="lim-cond-read"
                                                :class="{ hit: group.state.conditions[conditionIndex].hit === true }"
                                                title="当前读数（来自余额快照，与这一条条件同源）"
                                            >{{ readingText(group.state.conditions[conditionIndex], condition, row) }}</span>
                                        </div>
                                        <div v-if="group.state && group.state.hit && group.state.models.length" class="lim-group-models">
                                            命中模型：{{ group.state.models.join('、') }}
                                        </div>
                                    </div>
                                </td>
                                <td class="lim-cell-range">
                                    <div
                                        class="lim-range-num"
                                        :class="{ 'is-empty': !hasRangeRule(row) }"
                                        :title="rangeStatusInfo(row).tip"
                                    >{{ rangeBoundsText(row) }}</div>
                                    <template v-if="hasRangeRule(row)">
                                        <div class="lim-cell-note" :title="rangeStatusInfo(row).tip">{{ rangeReadingText(row) }}</div>
                                        <div
                                            class="lim-cell-note lim-range-state"
                                            :class="rangeStatusInfo(row).cls"
                                            :title="rangeStatusInfo(row).tip"
                                        >{{ rangeStatusInfo(row).text }}</div>
                                    </template>
                                </td>
                                <td class="lim-cell-state">
                                    <span class="chip status" :class="accountBadge(row).cls" :title="accountBadge(row).title">
                                        <i class="chip-dot"></i>{{ accountBadge(row).text }}
                                    </span>
                                    <div v-if="!row.enabled" class="lim-cell-note">账号已停用</div>
                                    <div
                                        v-for="b in routerBlocksOf(row)"
                                        :key="b.kind"
                                        class="lim-cell-note lim-router-block"
                                        :title="b.title"
                                    >{{ b.text }}</div>
                                    <div
                                        v-if="routerBlocksOf(row).length === 0 && row.limited && !row.anyHit"
                                        class="lim-cell-note"
                                    >受限（非本页条件组命中）</div>
                                    <div
                                        v-if="dailyUsageText(row)"
                                        class="lim-cell-note lim-daily-count"
                                        :title="dailyUsageTip(row)"
                                    >{{ dailyUsageText(row) }}</div>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="acct-footer">
                <span class="footer-note">
                    共 {{ summary.accounts }} 个账号 · 网关条件组命中 {{ summary.hit }} 个（整号 {{ summary.accountHit }} 个）<template v-if="!props.accessId"> · Router 自有闸拦截 {{ summary.routerBlocked }} 个</template>
                </span>
                <span class="footer-note">{{ readonlyFooter() }}</span>
            </div>
        </section>

        <!-- 按渠道并发上限弹窗（路由侧设置，改动即时保存；不占用限制器主视图首屏） -->
        <div v-if="limitModalOpen" class="acct-modal-mask" @click.self="closeLimitModal">
            <div class="acct-modal lim-limits-modal" role="dialog" aria-modal="true" aria-label="按渠道并发上限">
                <div class="acct-modal-head lim-limits-head">
                    <div class="lim-limits-head-text">
                        <div class="acct-modal-title">按渠道并发上限</div>
                        <div class="acct-modal-sub">
                            路由侧设置 · 改动即时保存 · 没单独设的渠道跟随全局默认 {{ globalLimit }} 个（按渠道族生效）
                        </div>
                    </div>
                    <div class="lim-limits-head-ops">
                        <div class="seg">
                            <button
                                type="button"
                                class="seg-btn"
                                :class="{ active: limitModalFilter === 'all' }"
                                @click="limitModalFilter = 'all'"
                            >
                                全部 <b class="seg-count">{{ channelLimitRows.length }}</b>
                            </button>
                            <button
                                type="button"
                                class="seg-btn"
                                :class="{ active: limitModalFilter === 'overridden' }"
                                @click="limitModalFilter = 'overridden'"
                            >
                                已单独设 <b class="seg-count">{{ overriddenLimitCount }}</b>
                            </button>
                        </div>
                        <button type="button" class="btn small" @click="closeLimitModal">关闭</button>
                    </div>
                </div>

                <div v-if="limitError" class="lim-limits-err">
                    <span>{{ limitError }}</span>
                    <button type="button" class="btn small" @click="loadChannelLimits">重载配置</button>
                </div>

                <div class="lim-limits-list">
                    <div v-if="visibleLimitRows.length === 0" class="lim-limits-empty">
                        当前筛选下没有渠道
                    </div>
                    <div
                        v-for="row in visibleLimitRows"
                        :key="row.key"
                        :data-limit-row="row.key"
                        class="lim-limits-item"
                        :class="{ 'is-overridden': row.overridden, 'is-focused': focusedLimitKey === row.key }"
                        :title="`${row.name}（${row.key}）`"
                    >
                        <div class="lim-limits-channel">
                            <ProviderLogo :provider="row.logoProvider" :label="row.name" :size="18" :radius="5" />
                            <div class="lim-limits-meta">
                                <span class="lim-limits-name">{{ row.name }}</span>
                                <span v-if="row.overridden" class="lim-limits-state is-overridden">已单独设 {{ row.choice }} 个</span>
                                <span v-else class="lim-limits-state">跟随默认 {{ globalLimit }} 个</span>
                            </div>
                        </div>
                        <select
                            class="lim-limit-select"
                            :value="row.choice"
                            :disabled="limitSavingKey === row.key || limitSavingKey === '__all__'"
                            @change="onLimitChange(row.key, $event.target.value)"
                        >
                            <option :value="0">跟随默认（{{ globalLimit }}）</option>
                            <option v-for="n in Math.max(8, row.choice || 0)" :key="n" :value="n">{{ n }} 个</option>
                        </select>
                    </div>
                </div>

                <div class="lim-limits-foot">
                    <span class="lim-limits-foot-note">
                        改动即时落库生效；已下架渠道的旧覆盖也可在这里改回「跟随默认」清理
                    </span>
                    <div class="lim-limits-foot-ops">
                        <button
                            v-if="overriddenLimitCount > 0"
                            type="button"
                            class="btn small"
                            :class="{ danger: confirmResetAll }"
                            :disabled="limitSavingKey === '__all__'"
                            @click="resetAllChannelLimits"
                        >
                            <template v-if="confirmResetAll">确认全部恢复默认（{{ overriddenLimitCount }} 项）</template>
                            <template v-else>全部恢复默认</template>
                        </button>
                        <button type="button" class="btn small primary" @click="closeLimitModal">完成</button>
                    </div>
                </div>
            </div>
        </div>

        <!-- 单号日调用次数上限弹窗（Router 选号门卫，不写网关 limiterGroups） -->
        <div v-if="dailyModalOpen" class="acct-modal-mask" @click.self="closeDailyModal">
            <div class="acct-modal lim-limits-modal lim-daily-modal" role="dialog" aria-modal="true" aria-label="单号日调用次数上限">
                <div class="acct-modal-head lim-limits-head">
                    <div class="lim-limits-head-text">
                        <div class="acct-modal-title">单号日调用次数上限</div>
                        <div class="acct-modal-sub">
                            Router 选号门卫闸 · 保存即生效 · 达到上限只跳过该号到次日 0 点，不锁号、不连坐渠道、不写网关限制器
                        </div>
                    </div>
                    <button type="button" class="btn small" :disabled="dailySaving" @click="closeDailyModal">关闭</button>
                </div>

                <div class="lim-daily-switch-row">
                    <span class="lim-daily-switch-label">启用单号日调用上限</span>
                    <n-switch
                        :value="dailyForm.enabled"
                        size="small"
                        @update:value="(v) => { dailyForm = { enabled: v === true, providers: dailyForm.providers }; }"
                    />
                    <span class="lim-daily-switch-hint">
                        开关与渠道次数都要保存后才生效；只给填了次数的渠道设限，留空的渠道不限
                    </span>
                </div>

                <div v-if="dailyError" class="lim-limits-err">{{ dailyError }}</div>

                <div class="lim-limits-list">
                    <div v-if="dailyRows.length === 0" class="lim-limits-empty">还没读到渠道清单，请关闭弹窗刷新页面后重试</div>
                    <div
                        v-for="row in dailyRows"
                        :key="row.family"
                        class="lim-limits-item lim-daily-item"
                        :class="{ 'is-overridden': row.configured }"
                    >
                        <div class="lim-limits-channel">
                            <ProviderLogo :provider="row.logoProvider" :label="row.label" :size="18" :radius="5" />
                            <div class="lim-limits-meta">
                                <span class="lim-limits-name">{{ row.label }}</span>
                                <span class="lim-limits-state">族键 {{ row.family }} · 留空不限</span>
                            </div>
                        </div>
                        <div class="lim-daily-input-wrap">
                            <input
                                type="number"
                                class="lim-daily-input"
                                min="1"
                                max="100000"
                                step="1"
                                placeholder="不限"
                                :value="dailyDraftInputs[row.family]"
                                :disabled="dailySaving"
                                @input="onDailyInput(row.family, $event.target.value)"
                            />
                            <span class="lim-daily-unit">次 / 天</span>
                        </div>
                    </div>
                </div>

                <div class="lim-limits-foot">
                    <span class="lim-limits-foot-note">
                        按「真实发给上游的请求次数」计（含本单重试，选路与探测不计）；计数落盘重启不丢，跨北京时间 0 点自动清零
                    </span>
                    <div class="lim-limits-foot-ops">
                        <button type="button" class="btn small" :disabled="dailySaving" @click="clearAllDailyDrafts">清空全部次数</button>
                        <button type="button" class="btn small primary" :disabled="dailySaving" @click="saveDailyLimit">
                            {{ dailySaveButtonText() }}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
/* ── 限制器配置页：卡头 + 统计条 + 渠道卡（只在本页生效） ───────── */

.lim-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 13px 16px 11px;
    border-bottom: 1px solid var(--line);
}

.lim-head-main {
    min-width: 0;
}

.lim-title-line {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.lim-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.lim-total {
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 只读徽标：与渠道族 / 模型池页同一口径（品牌软底 + 细边） */
.lim-ro {
    flex: 0 0 auto;
    padding: 0 8px;
    border: 1px solid #c7d2fe;
    border-radius: 99px;
    background: linear-gradient(180deg, #f5f7ff 0%, #eef2ff 100%);
    color: var(--brand);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 17px;
    letter-spacing: 0.02em;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.lim-sub {
    margin: 5px 0 0;
    font-size: 11.5px;
    color: var(--muted);
    line-height: 1.6;
    max-width: 78ch;
}

.lim-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
}

/* 右上角并发上限弹窗触发按钮 + 渠道卡标题行右侧轻徽标 */
.lim-limit-trigger {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}

.lim-limit-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 16px;
    padding: 0 5px;
    border-radius: 99px;
    background: #e0e7ff;
    color: #1d4ed8;
    font-size: 10.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1;
}

.lim-inline-limit {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 22px;
    padding: 0 8px;
    border: 1px solid var(--line);
    border-radius: 99px;
    background: #fff;
    color: var(--muted);
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
    transition: border-color 0.15s, background 0.15s, color 0.15s;
}

.lim-inline-limit:hover {
    border-color: #93c5fd;
    background: #f5f8ff;
    color: var(--text);
}

.lim-inline-limit b {
    color: var(--text);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.lim-inline-limit.is-overridden {
    border-color: #bfdbfe;
    background: #eff6ff;
    color: #1d4ed8;
}

.lim-inline-limit.is-overridden b {
    color: #1d4ed8;
}

.lim-inline-tag {
    font-size: 10px;
    opacity: 0.8;
}

.lim-limit-select {
    height: 26px;
    padding: 0 6px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: #fff;
    font-size: 11.5px;
    color: var(--text);
    cursor: pointer;
}

.lim-limit-select:disabled {
    opacity: 0.55;
    cursor: progress;
}

/* 按渠道并发上限弹窗 */
.lim-limits-modal {
    width: min(760px, calc(100vw - 32px));
    max-height: min(82vh, 720px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
}

.lim-limits-head {
    align-items: flex-start;
    gap: 12px;
}

.lim-limits-head-text {
    min-width: 0;
}

.lim-limits-head-ops {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
}

.lim-limits-err {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 16px;
    border-bottom: 1px solid #fecaca;
    background: #fef2f2;
    color: #b91c1c;
    font-size: 11.5px;
}

.lim-limits-list {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 12px 16px;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
    gap: 8px;
    align-content: start;
}

.lim-limits-empty {
    grid-column: 1 / -1;
    padding: 28px 12px;
    text-align: center;
    font-size: 12px;
    color: var(--muted);
}

.lim-limits-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: #fff;
    transition: border-color 0.15s, background 0.15s;
}

.lim-limits-item.is-overridden {
    border-color: #93c5fd;
    background: #f5f9ff;
}

.lim-limits-item.is-overridden .lim-limit-select {
    border-color: #93c5fd;
    color: #1d4ed8;
}

.lim-limits-item.is-focused {
    border-color: var(--brand);
    box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.14);
}

.lim-limits-channel {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.lim-limits-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.lim-limits-name {
    font-size: 12px;
    font-weight: 500;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.lim-limits-state {
    font-size: 10.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}

.lim-limits-state.is-overridden {
    color: #1d4ed8;
}

.lim-limits-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 10px 16px;
    border-top: 1px solid var(--line);
    background: #fbfcff;
}

.lim-limits-foot-note {
    font-size: 11px;
    color: var(--muted);
}

.lim-limits-foot-ops {
    display: flex;
    align-items: center;
    gap: 8px;
}

/* 统计条：五格并排，命中 / 待同步两格用色区分 */
.lim-stats {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    padding: 10px 16px;
    border-bottom: 1px solid var(--line);
    background: #fbfcff;
}

.lim-stat {
    display: flex;
    align-items: baseline;
    gap: 6px;
    padding: 3px 10px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: #fff;
}

.lim-stat b {
    font-size: 14px;
    font-weight: 600;
    color: var(--text);
    font-variant-numeric: tabular-nums;
}

.lim-stat span {
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
}

.lim-stat.hit b {
    color: #b45309;
}

.lim-stat.pending b {
    color: #64748b;
}

/* 表格区：与账号页一致，交给页面滚动 */
.lim-scroll {
    min-width: 0;
    padding: 10px 12px 0;
}

.lim-channel {
    margin-bottom: 10px;
}

/* 四列百分比：账号 18% / 条件组 49% / 区间限制（只读） 18% / 状态 15%（窄屏不出横向滚动条） */
.lim-col-account {
    width: 18%;
}

.lim-col-groups {
    width: 49%;
}

.lim-col-range {
    width: 18%;
}

.lim-col-state {
    width: 15%;
}

.lim-cell-range {
    text-align: center;
    vertical-align: top;
}

.lim-range-num {
    font-size: 13px;
    font-weight: 600;
    color: #1f2937;
    font-variant-numeric: tabular-nums;
}

.lim-range-num.is-empty {
    font-weight: 400;
    color: var(--muted);
}

.lim-range-state.warn {
    color: #b45309;
    font-weight: 500;
}

.lim-range-state.ok {
    color: #047857;
    font-weight: 500;
}

.lim-cell-account {
    vertical-align: top;
}

.lim-cell-groups {
    vertical-align: top;
}

.lim-cell-state {
    text-align: center;
    vertical-align: top;
}

.lim-cell-note {
    margin-top: 4px;
    font-size: 10.5px;
    color: var(--muted);
}

/* Router 自有闸说明：用琥珀色与网关限制器的红色命中徽标区分开，鼠标悬停看完整原因 */
.lim-router-block {
    color: #b45309;
    font-weight: 500;
    line-height: 1.35;
}

.lim-daily-count {
    color: var(--muted);
}

.lim-daily-modal {
    max-width: 720px;
}

.lim-daily-switch-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    padding: 10px 16px;
    border-bottom: 1px solid var(--line);
}

.lim-daily-switch-label {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text);
}

.lim-daily-switch-hint {
    font-size: 11px;
    color: var(--muted);
}

.lim-daily-input-wrap {
    display: flex;
    align-items: center;
    gap: 6px;
}

.lim-daily-input {
    width: 96px;
    padding: 5px 8px;
    border: 1px solid var(--line);
    border-radius: 6px;
    font-size: 12px;
    text-align: right;
    background: var(--card, #fff);
    color: var(--text);
}

.lim-daily-input:focus {
    outline: none;
    border-color: var(--primary, #2563eb);
}

.lim-daily-unit {
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
}

.lim-none {
    font-size: 11.5px;
    color: var(--muted);
}

/* 一组：左侧细线 + 组头（编号 / 徽章 / 动作 / 范围）+ 逐条条件 */
.lim-group {
    padding: 6px 10px 7px;
    border: 1px solid var(--line);
    border-left: 3px solid #cbd5e1;
    border-radius: 8px;
    background: #fff;
}

.lim-group + .lim-group {
    margin-top: 6px;
}

.lim-group.hit {
    border-left-color: #f59e0b;
    background: #fffdf7;
}

.lim-group.off {
    opacity: 0.62;
    background: #fafbfc;
}

.lim-group-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.lim-group-no {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
}

.lim-meta {
    font-size: 10.5px;
    color: var(--muted);
    white-space: nowrap;
}

/* 组徽章：命中橙、按模型琥珀、未触发绿、停用灰、待同步灰蓝 */
.lim-badge {
    padding: 0 7px;
    border-radius: 99px;
    border: 1px solid var(--line);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 16px;
    white-space: nowrap;
}

.lim-badge.hit {
    border-color: #fca5a5;
    background: #fef2f2;
    color: #b91c1c;
}

.lim-badge.warn {
    border-color: #fcd34d;
    background: #fffbeb;
    color: #b45309;
}

.lim-badge.ok {
    border-color: #bbf7d0;
    background: #f0fdf4;
    color: #15803d;
}

.lim-badge.off {
    background: #f1f5f9;
    color: #64748b;
}

.lim-badge.pending {
    border-color: #c7d2fe;
    background: #eef2ff;
    color: #4338ca;
}

/* 一条条件：当 / 且 / 或 + 条件句 + 当前读数 */
.lim-cond {
    display: flex;
    align-items: baseline;
    gap: 6px;
    margin-top: 4px;
    min-width: 0;
}

.lim-cond-join {
    flex: 0 0 auto;
    font-size: 10.5px;
    color: var(--muted);
}

.lim-cond-text {
    min-width: 0;
    font-size: 11.5px;
    color: #334155;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.lim-cond-read {
    flex: 0 0 auto;
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}

.lim-cond-read.hit {
    color: #b45309;
    font-weight: 600;
}

.lim-group-models {
    margin-top: 4px;
    font-size: 10.5px;
    color: #b45309;
}

/* 首轮骨架 */
.lim-skeleton {
    padding: 12px;
}

.lim-skeleton-row {
    display: flex;
    gap: 12px;
    padding: 10px 0;
    border-bottom: 1px solid var(--line);
}

/* 骨架条：本页自带一份（账号页的 .sk 是 scoped，跨页取不到） */
.lim-sk {
    display: block;
    height: 14px;
    border-radius: 6px;
    background: linear-gradient(90deg, #eef1f7 25%, #f7f9fc 37%, #eef1f7 63%);
    background-size: 400% 100%;
    animation: lim-sk-shimmer 1.4s ease infinite;
}

.lim-sk-acct {
    flex: 0 0 20%;
}

.lim-sk-wide {
    flex: 1;
}

@keyframes lim-sk-shimmer {
    0% {
        background-position: 100% 50%;
    }
    100% {
        background-position: 0 50%;
    }
}
</style>
