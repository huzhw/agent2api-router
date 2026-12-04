import { ref } from 'vue';
import { fetchState } from '../api.js';

/**
 * 渠道元信息共享层：显示名（labels）、渠道顺位（providerOrder）、原始渠道列表。
 *
 * 原来六个页面（请求流水 / 实时状态 / 模型池成员 / 通道核对 / 路由规则 / 模型档位）
 * 各自进页拉一次 state 手拼同一张表；现在收敛到这里：
 *  - 进页调 ensureChannelMeta() 等数据就绪（并发进页共用同一个 Promise，不重复请求）；
 *  - 模板直接用 providerLabel() / providerRank()，读的就是下面这份共享状态；
 *  - 需要原始 channels 的页面（模型档位按渠道数可用账号）走 useChannelMeta()。
 *
 * label 与顺位很少变，仍保持「每次进页刷新一次」的老节奏：改名后切一次页就能看到。
 */
const labels = ref({});
const providerOrder = ref({});
const channels = ref([]);
let loading = null;

/** 内部装载：拉 state 并抽出渠道名 / 顺位 / 原始列表；失败时保留上一次的值。 */
async function load() {
    const state = await fetchState();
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

/** 渠道显示名：网关 label 优先，读不到回落 provider id，再兜底 —。 */
export function providerLabel(provider) {
    return labels.value[provider] || provider || '—';
}

/** 渠道顺位：与账号页 / 模型清单页同一口径（渠道排序表的 sort_no，服务端排好下发的顺序），不在表里的排最后。 */
export function providerRank(provider) {
    const rank = providerOrder.value[provider];
    return Number.isInteger(rank) ? rank : Number.MAX_SAFE_INTEGER;
}

/** 暴露共享状态给需要的页面（只读使用；别直接改里面的数组）。 */
export function useChannelMeta() {
    return { labels, providerOrder, channels, ensureChannelMeta };
}
