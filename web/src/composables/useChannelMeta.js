import { ref } from 'vue';
import { fetchState, fetchFamilies, fetchAccessChannels, fetchChannelOrder, fetchAccess, fetchConfig } from '../api.js';
// 梯队判据与后端同一份（shared/channelTier.js）：候选 = 第二梯队，备选 = 第三梯队
import { buildChannelTierGate, TIER_NORMAL, TIER_CANDIDATE, TIER_BACKUP } from '../../../shared/channelTier.js';
// 族名派生（多成员族去地区版本词）与后端同一份
import { familyBrandLabelOf } from '../../../shared/channelMeta.js';

/**
 * 渠道元信息共享层：显示名（labels）、渠道顺位（providerOrder）、原始渠道列表、渠道族。
 *
 * 原来六个页面（请求流水 / 实时状态 / 模型池成员 / 通道核对 / 路由规则 / 模型档位）
 * 各自进页拉一次 state 手拼同一张表；现在收敛到这里：
 *  - 进页调 ensureChannelMeta() 等数据就绪（并发进页共用同一个 Promise，不重复请求）；
 *  - 模板直接用 providerLabel() / providerRank()，读的就是下面这份共享状态；
 *  - 需要原始 channels 的页面（模型档位按渠道数可用账号）走 useChannelMeta()。
 *
 * 渠道族（2026-12-06 起）：同一家上游被网关拆成多个 provider 条目（raccoon / raccoon-plugin、
 * trae / trae-cn）归一族共享调度状态。后端 status / locks 下发的渠道行键是**族键**，
 * 而 labels / 顺位来自 state.channels（真渠道 id）——共享层在这里统一做族回落，
 * 页面不用各自踩坑（族键本身是主渠道 id，多数情况直接命中；主渠道已删只剩插件条目的族
 * 回落成员 id）。
 *
 * 标签按复合键存（接入id::渠道id）：两家接入可能有同名渠道（agent2api::zcode 与
 * zcode2api::zcode），按裸渠道 id 存会让另一家显示成这一家的标签。
 *
 * label 与顺位很少变，仍保持「每次进页刷新一次」的老节奏：改名后切一次页就能看到。
 *
 * 接入表（2026-12-08 起）：接入显示名不再写死两家，由 GET /api/router/access 的 list 下发；
 * 随 load() 一起拉，**失败不阻断**渠道元信息（沿用上一次成功的那份，没有就回落内置两家）。
 * 接入在表里的顺序同时决定徽标配色（同一位永远同色），见 AccessChip.vue。
 */
const labels = ref({});
const providerOrder = ref({});
/** 渠道排序表：复合键 / 裸 id → sort_no（所有接入的渠道先后都认它） */
const orderByProvider = ref({});
const channels = ref([]);
/** 族键 → 成员渠道 id 列表；渠道 id → 族键 */
const familyMembers = ref({});
const familyKeyOf = ref({});
/** 接口下发的接入表（原样保存 list；顺序即徽标配色位次） */
const accessRows = ref([]);
/** 候选渠道族键集合（routing.candidateProviders，小写）；空集 = 没启用候选梯队 */
const candidateFamilies = ref(new Set());
/** 备选渠道族键集合（routing.backupProviders，小写）；空集 = 没启用备选梯队 */
const backupFamilies = ref(new Set());
let loading = null;

/** 接口还没返回 / 读失败时的内置回落：新接入没拉到清单也能显示中文名 */
const ACCESS_FALLBACK_LABELS = {
    agent2api: 'Agent2API',
    zcode2api: 'Zcode2API',
    workbuddy: '日报管家',
    workbuddy2api: 'WorkBuddy2API Hub',
    deveco: 'DevEco Code',
    phanthy: 'Phanthy Code'
};

/**
 * 接入显示名覆盖：接口下发的 label 可能是接入 id / 带后缀的适配器名时，按这张表统一展示。
 * 只影响显示文案，不改接入 id / 接口路径 / 落库标识。
 */
const ACCESS_DISPLAY_NAMES = {
    zcode2api: 'Zcode2API',
    workbuddy: '日报管家',
    workbuddy2api: 'WorkBuddy2API Hub',
    deveco: 'DevEco Code',
    phanthy: 'Phanthy Code'
};

/**
 * 拆接入复合键：`agent2api::raccoon` → { accessId, channelId }；旧裸键 accessId 为空。
 * status / locks / 流水里的 provider 是多接入后的复合键，展示层统一在这里剥前缀。
 */
function splitProvider(provider) {
    const text = String(provider ?? '');
    const index = text.indexOf('::');
    if (index <= 0) {
        return { accessId: '', channelId: text };
    }
    return { accessId: text.slice(0, index), channelId: text.slice(index + 2) };
}

/** 把裸渠道族键还原成该接入的复合键；旧裸键原样返回。 */
function withAccess(accessId, id) {
    if (accessId) {
        return `${accessId}::${id}`;
    }
    return id;
}

/**
 * 标签表的键：复合键原样用；旧裸键（网关接口与历史流水里的裸渠道 id）按 Agent2API 归一。
 * 裸键只可能是 Agent2API 的渠道 —— 别的接入一律走复合键，不会串到同名渠道的标签上。
 */
function labelKeyOf(provider) {
    const { accessId, channelId } = splitProvider(provider);
    if (accessId) {
        return provider;
    }
    return `agent2api::${channelId}`;
}

/** 内部装载：拉 state、族表与接入层渠道清单，抽出渠道名 / 顺位 / 原始列表 / 族表；失败时保留上一次的值。 */
async function load() {
    // 网关状态是主数据源，但另外四个读不到都不该连坐 —— 各带 catch，一起等；
    // state 失败时沿用上一次的渠道表（channels 不清空），页面至少还有上个业务的名字可显示
    const [state, families, accessChannels, channelOrder, access, config] = await Promise.all([
        fetchState().catch(() => null),
        // 族表读不到（后端旧版本）不阻断：按真渠道独立处理
        fetchFamilies().catch(() => null),
        // 接入层渠道清单读不到（后端旧版本 / 刚起）不阻断：标签退回网关那一份
        fetchAccessChannels().catch(() => null),
        // 渠道排序表读不到不阻断：顺位退回网关渠道顺序
        fetchChannelOrder().catch(() => null),
        // 接入表读不到不阻断：接入名沿用上一次成功的那份，再没有就回落内置两家
        fetchAccess().catch(() => null),
        // 候选名单读不到不阻断：徽章退回空集（不显示「候选」）
        fetchConfig().catch(() => null)
    ]);
    // 候选渠道族键：列表归一（小写去重）后进集合；页面用 isCandidateProvider() 判断加不加徽章。
    // 旧键 fallbackProviders 只做读取兼容，保存后统一写 candidateProviders。
    let candidateList = config?.routing?.candidateProviders;
    if (!Array.isArray(candidateList)) {
        candidateList = config?.routing?.fallbackProviders;
    }
    const candidateRows = Array.isArray(candidateList) ? candidateList : [];
    candidateFamilies.value = new Set(candidateRows.map(item => String(item).trim().toLowerCase()).filter(Boolean));
    // 备选渠道族键（第三梯队）：徽章与后端同一份判据（shared/channelTier.js）
    const backupRows = Array.isArray(config?.routing?.backupProviders) ? config.routing.backupProviders : [];
    backupFamilies.value = new Set(backupRows.map(item => String(item).trim().toLowerCase()).filter(Boolean));
    const nextAccessRows = Array.isArray(access?.list) ? access.list : null;
    if (nextAccessRows) {
        // 只保留有 id 的行：后面按 id 查名、按顺序取配色，脏行会把位次挤乱
        accessRows.value = nextAccessRows.filter(row => row && typeof row.id === 'string' && row.id !== '');
    }
    // 排序表读不到就保留上一次的表（拿空表覆盖会让所有页面退回默认顺序）
    if (channelOrder) {
        const nextOrderTable = {};
        for (const row of channelOrder.providers ?? []) {
            if (!row?.provider) {
                continue;
            }
            nextOrderTable[String(row.provider)] = Number(row.sortNo) || 0;
        }
        orderByProvider.value = nextOrderTable;
    }
    // 网关渠道表没读到（state 失败）：标签 / 顺位表保持上一次，不拿空表把已有显示名冲掉
    if (state) {
        const nextLabels = {};
        const nextOrder = {};
        const list = Array.isArray(state.channels) ? state.channels : [];
        // 先铺接入层清单（两家接入都带复合键），再用网关渠道表覆盖 Agent2API 那一份：
        // 网关表是 Agent2API 标签的权威来源，接入层那份是同一批渠道的镜像
        for (const channel of accessChannels?.channels ?? []) {
            if (!channel?.id) {
                continue;
            }
            nextLabels[channel.id] = channel.label ?? '';
        }
        list.forEach((channel, index) => {
            nextLabels[`agent2api::${channel.id}`] = channel.label ?? '';
            nextOrder[channel.id] = index;
        });
        labels.value = nextLabels;
        providerOrder.value = nextOrder;
        channels.value = list;
    } else if (accessChannels?.channels) {
        // 网关表没读到但接入层清单到了：至少把复合键标签更新一轮，不碰网关顺位
        const nextLabels = { ...labels.value };
        for (const channel of accessChannels.channels) {
            if (!channel?.id) {
                continue;
            }
            nextLabels[channel.id] = channel.label ?? '';
        }
        labels.value = nextLabels;
    }

    // 族表读不到也保留上一次：清空会让同族插件条目（raccoon-plugin）当场丢族、各算各的
    if (families) {
        const nextMembers = {};
        const nextKeyOf = {};
        for (const family of families.families ?? []) {
            const members = Array.isArray(family?.members) && family.members.length > 0 ? family.members : [family?.key];
            if (!family?.key) {
                continue;
            }
            nextMembers[family.key] = members;
            for (const id of members) {
                nextKeyOf[id] = family.key;
            }
        }
        familyMembers.value = nextMembers;
        familyKeyOf.value = nextKeyOf;
    }
}

/**
 * 确保渠道元信息就绪：并发调用共用同一个 Promise，失败不缓存、下次进页重试。
 * 用法：onMounted(async () => { await ensureChannelMeta(); ... });
 */
export function ensureChannelMeta() {
    if (!loading) {
        loading = load().finally(() => {
            loading = null;
        });
    }
    return loading;
}

/**
 * 渠道 id → 族键（认不出的原样返回）；族表没载入时原样返回。
 * 页面拿族键行的数据（status / locks）做匹配时用它归一。
 *
 * 族表（/api/router/families）只有 Agent2API 的裸渠道族；别的接入的渠道一律自己成族 ——
 * 否则 `zcode2api::zcode` 会按裸 id `zcode` 挂到 Agent2API 的 zcode 族上，
 * 两个接入的调度状态会互相串。
 */
export function providerFamily(provider) {
    const { accessId, channelId } = splitProvider(provider);
    if (accessId && accessId !== 'agent2api') {
        return provider;
    }
    const family = familyKeyOf.value[channelId] || channelId;
    return withAccess(accessId, family);
}

/** 族键 → 成员渠道 id 列表（单成员族 = 独立渠道）；读不到返回 [自己]。族回落同样只对 Agent2API 生效。 */
export function familyMembersOf(provider) {
    const { accessId, channelId } = splitProvider(provider);
    if (accessId && accessId !== 'agent2api') {
        return [provider];
    }
    const key = familyKeyOf.value[channelId] || channelId;
    const members = familyMembers.value[key] ?? [channelId];
    return members.map(member => withAccess(accessId, member));
}

/**
 * 梯队判据表缓存：名单或族表变了就重建。
 *
 * 判据表建一次不贵，但页面表格每行都问一次「这渠道什么梯队」——
 * 缓存住，名单 / 族表任一变化才重建，避免每行重算（每行一次 = 表格一屏几十次）。
 */
let tierGateCache = null;
let tierGateCacheKey = '';

/** 当前梯队判据表（按名单 + 族表版本缓存，键变了才重建） */
function tierGate() {
    const families = new Map(Object.entries(familyMembers.value ?? {}));
    const key = JSON.stringify([
        [...candidateFamilies.value],
        [...backupFamilies.value],
        [...families.entries()]
    ]);
    if (tierGateCache && tierGateCacheKey === key) {
        return tierGateCache;
    }
    tierGateCache = buildChannelTierGate({
        candidateProviders: [...candidateFamilies.value],
        backupProviders: [...backupFamilies.value],
        familyMap: families
    });
    tierGateCacheKey = key;
    return tierGateCache;
}

/**
 * 这条渠道属于哪一梯队（'normal' / 'candidate' / 'backup'）。
 *
 * 判据与后端同一份（shared/channelTier.js 的 buildChannelTierGate）：
 * 候选名单 = 第二梯队，备选名单 = 第三梯队；名单写基名（如 zcode）也能覆盖只剩插件条目的情况
 * （池里只有 zcode-plugin、没有 zcode 主条目时，按判族规则它独立成族，否则名单匹配不到）。
 * 同一渠道写进两份名单时按候选算（先接单的梯队）。
 *
 * @param {string} provider 复合键或旧裸渠道 id
 * @returns {string} 梯队名
 */
export function tierOfProvider(provider) {
    const { channelId } = splitProvider(provider);
    if (!channelId) {
        return TIER_NORMAL;
    }
    return tierGate().tierOf(channelId);
}

/**
 * 这条渠道是不是候选渠道（routing.candidateProviders 名单内）。
 * 页面据此加「候选」徽章：这类渠道是第二梯队——正常渠道能接时它不参与，
 * 正常渠道繁忙 / 排队 / 换号锁拿不到时才上场。
 *
 * @param {string} provider 复合键或旧裸渠道 id
 * @returns {boolean} true = 在候选名单里
 */
export function isCandidateProvider(provider) {
    return tierOfProvider(provider) === TIER_CANDIDATE;
}

/**
 * 这条渠道是不是备选渠道（routing.backupProviders 名单内）。
 * 页面据此加「备选」徽章：这类渠道是第三梯队——正常与候选渠道能接时它不参与，
 * 两级都接不住时才上场。
 *
 * @param {string} provider 复合键或旧裸渠道 id
 * @returns {boolean} true = 在备选名单里
 */
export function isBackupProvider(provider) {
    return tierOfProvider(provider) === TIER_BACKUP;
}

/**
 * 渠道显示名：标签表（按复合键）优先，族内成员回落，再回落渠道 id，最后兜底 —。
 * 非 Agent2API 接入默认追加接入名，避免两家同名渠道在页面上混成一行；
 * 页面自己带接入徽标时传 { withAccess: false }，别让文字和徽标重复一遍。
 *
 * @param {string} provider 复合键或旧裸渠道 id
 * @param {{withAccess?: boolean}} [options] withAccess=false 时不追加接入名
 * @returns {string} 显示名
 */
export function providerLabel(provider, options = {}) {
    const { accessId, channelId } = splitProvider(provider);
    let text = labels.value[labelKeyOf(provider)] ?? '';
    if (!text) {
        for (const member of familyMembersOf(provider)) {
            const value = labels.value[labelKeyOf(member)] ?? '';
            if (value) {
                text = value;
                break;
            }
        }
    }
    if (!text) {
        text = channelId;
    }
    if (!text) {
        text = '—';
    }
    if (accessId && accessId !== 'agent2api' && options.withAccess !== false) {
        // 追加接入名：优先接口下发的 label，没登记就用接入 id（绝不写死某一家）
        return `${text}（${accessLabelOf(accessId)}）`;
    }
    return text;
}

/**
 * 渠道族显示名：多成员族去掉主渠道显示名尾部的地区版本词（AutoClaw 国内版 → AutoClaw），
 * 单成员族沿用渠道显示名（只有它自己，不需要品牌化）。
 *
 * @param {string} provider 复合键或旧裸渠道 id（族键 / 成员均可）
 * @returns {string} 族显示名
 */
export function familyLabelOf(provider) {
    const label = providerLabel(provider);
    const members = familyMembersOf(provider);
    if (members.length <= 1) {
        return label;
    }
    return familyBrandLabelOf(label);
}

/**
 * 接入显示名：页面徽标与筛选用。
 * 顺序：品牌覆盖表 → 接口下发的接入表 → 内置两家 → 接入 id 本身（没登记的接入直接显示 id）。
 *
 * @param {string} accessId 接入 id
 * @returns {string} 显示名
 */
export function accessLabelOf(accessId) {
    const id = String(accessId ?? '').trim();
    if (!id) {
        return 'Agent2API';
    }
    if (ACCESS_DISPLAY_NAMES[id]) {
        return ACCESS_DISPLAY_NAMES[id];
    }
    for (const row of accessRows.value) {
        if (row.id !== id) {
            continue;
        }
        const label = typeof row.label === 'string' ? row.label.trim() : '';
        if (label) {
            return label;
        }
        break;
    }
    return ACCESS_FALLBACK_LABELS[id] ?? id;
}

/**
 * 接入在接入表里的位次（0 起）：徽标配色按它取色，同一位永远同色。
 * 表里没有这个接入（旧后端 / 还没拉到）时回落内置顺序 agent2api=0、zcode2api=1；
 * 再没有就返回 -1，由调用方按「未知接入」给中性色。
 *
 * @param {string} accessId 接入 id
 * @returns {number} 位次；-1 表示表里与内置表里都没有
 */
export function accessIndexOf(accessId) {
    const id = String(accessId ?? '').trim();
    if (!id) {
        return 0;
    }
    const index = accessRows.value.findIndex(row => row.id === id);
    if (index >= 0) {
        return index;
    }
    const fallbackOrder = ['agent2api', 'zcode2api'];
    const fallbackIndex = fallbackOrder.indexOf(id);
    if (fallbackIndex >= 0) {
        return fallbackIndex;
    }
    return -1;
}

/**
 * 一条流水 / 状态行属于哪个接入。
 *
 * 新流水行自带 accessId 字段；7 天滚动里的旧行没有这个字段，按复合键前缀推；
 * 裸渠道 id（网关接口与旧流水）一律算 Agent2API —— 别的接入只会用复合键。
 *
 * @param {{accessId?: string, provider?: string}} row 流水 / 状态行
 * @returns {string} 接入 id
 */
export function accessIdOfRow(row) {
    const fromField = String(row?.accessId ?? '').trim();
    if (fromField) {
        return fromField;
    }
    const { accessId } = splitProvider(row?.provider);
    if (accessId) {
        return accessId;
    }
    return 'agent2api';
}

/**
 * 渠道顺位：先认渠道排序表的 sort_no（所有接入共用一张表，zcode2api 的渠道也在里面）；
 * 表里没有再按网关渠道顺序（Agent2API 专属），再没有就排最后。
 */
export function providerRank(provider) {
    const { accessId, channelId } = splitProvider(provider);
    // 排序表一行一族：渠道本身没有行时按族键查（主渠道已删、只剩插件条目的族）。
    // 排序表里 Agent2API 一行一族、存的是裸族键（如 raccoon），复合成员 agent2api::raccoon-plugin
    // 用复合键查不到；非 Agent2API 接入存的是复合键（接入id::族键），所以两档都要查。
    // 顺序：精确复合键 → 裸 channelId → 裸族键 → 复合族键，精确键始终优先于族键。
    const family = familyKeyOf.value[channelId] || channelId;
    const fromTable = orderByProvider.value[provider]
        ?? orderByProvider.value[channelId]
        ?? orderByProvider.value[family]
        ?? orderByProvider.value[withAccess(accessId, family)];
    if (Number.isInteger(fromTable) && fromTable > 0) {
        return fromTable;
    }
    const rank = providerOrder.value[channelId];
    if (Number.isInteger(rank)) {
        return rank;
    }
    let best = Number.MAX_SAFE_INTEGER;
    for (const member of familyMembersOf(provider)) {
        const { channelId: memberId } = splitProvider(member);
        const value = providerOrder.value[memberId];
        if (Number.isInteger(value) && value < best) {
            best = value;
        }
    }
    // 非 Agent2API 接入的渠道不在网关排序表里：统一排到最后
    if (accessId && accessId !== 'agent2api') {
        return Number.MAX_SAFE_INTEGER;
    }
    return best;
}

/** 暴露共享状态给需要的页面（只读使用；别直接改里面的数组）。 */
export function useChannelMeta() {
    return { labels, providerOrder, channels, familyMembers, accessRows, ensureChannelMeta };
}
