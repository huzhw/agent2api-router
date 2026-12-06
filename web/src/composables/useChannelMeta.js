import { ref } from 'vue';
import { fetchState, fetchFamilies } from '../api.js';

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
 * label 与顺位很少变，仍保持「每次进页刷新一次」的老节奏：改名后切一次页就能看到。
 */
const labels = ref({});
const providerOrder = ref({});
const channels = ref([]);
/** 族键 → 成员渠道 id 列表；渠道 id → 族键 */
const familyMembers = ref({});
const familyKeyOf = ref({});
let loading = null;

/** 内部装载：拉 state 与族表，抽出渠道名 / 顺位 / 原始列表 / 族表；失败时保留上一次的值。 */
async function load() {
    const [state, families] = await Promise.all([
        fetchState(),
        // 族表读不到（后端旧版本）不阻断：按真渠道独立处理
        fetchFamilies().catch(() => null)
    ]);
    const nextLabels = {};
    const nextOrder = {};
    const list = Array.isArray(state.channels) ? state.channels : [];
    list.forEach((channel, index) => {
        nextLabels[channel.id] = channel.label;
        nextOrder[channel.id] = index;
    });
    labels.value = nextLabels;
    providerOrder.value = nextOrder;
    channels.value = list;

    const nextMembers = {};
    const nextKeyOf = {};
    for (const family of families?.families ?? []) {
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
 */
export function providerFamily(provider) {
    const id = String(provider ?? '');
    return familyKeyOf.value[id] || id;
}

/** 族键 → 成员渠道 id 列表（单成员族 = 独立渠道）；读不到返回 [自己]。 */
export function familyMembersOf(provider) {
    const id = String(provider ?? '');
    const key = familyKeyOf.value[id] || id;
    return familyMembers.value[key] ?? [id];
}

/**
 * 渠道显示名：网关 label 优先，读不到回落 provider id，再兜底 —。
 * 族键（status / locks 下发的行键）查不到时回落族内第一个有 label 的成员。
 */
export function providerLabel(provider) {
    const id = String(provider ?? '');
    const direct = labels.value[id];
    if (direct) {
        return direct;
    }
    for (const member of familyMembersOf(id)) {
        if (labels.value[member]) {
            return labels.value[member];
        }
    }
    return id || '—';
}

/**
 * 渠道顺位：与账号页 / 模型清单页同一口径（渠道排序表的 sort_no，服务端排好下发的顺序），
 * 不在表里的排最后。族键查不到时回落族内成员顺位取最小（主渠道已删只剩插件条目的族）。
 */
export function providerRank(provider) {
    const id = String(provider ?? '');
    const rank = providerOrder.value[id];
    if (Number.isInteger(rank)) {
        return rank;
    }
    let best = Number.MAX_SAFE_INTEGER;
    for (const member of familyMembersOf(id)) {
        const value = providerOrder.value[member];
        if (Number.isInteger(value) && value < best) {
            best = value;
        }
    }
    return best;
}

/** 暴露共享状态给需要的页面（只读使用；别直接改里面的数组）。 */
export function useChannelMeta() {
    return { labels, providerOrder, channels, familyMembers, ensureChannelMeta };
}
