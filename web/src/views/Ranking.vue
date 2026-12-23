<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import { ensureIcons } from '../icons.js';
import { fetchRanking } from '../api.js';
import { fmtClock, fmtTokens, fmtDuration, fmtFullTime } from '../format.js';
import { ROUTE_PENALTY_RATE } from '../../../shared/routeMeta.js';
import { accessIdOfRow, ensureChannelMeta, providerLabel, isCandidateProvider } from '../composables/useChannelMeta.js';
import { maskAccountName } from '../mask.js';
import { fmtNumber } from '../usageReadings.js';
import AccessChip from '../components/AccessChip.vue';

/**
 * 调度排序页（只读）：池里全部「渠道 × 模型」按调度器口径排成一张连续名次表，
 * 每个排序键的实际值各占一列，调度器为什么把某渠道排前面、某模型排后面，
 * 对着这一行就能看全；顶部可切到「跨渠道冠军」实时快照（每渠道第 1 名同场比拼）。
 *
 * 每行可展开「账号子表」：这个条目下挂的账号，按当前选号策略（游标 / 到期优先）排好序，
 * 标出当前活跃号、不可选原因、凭证到期与积分到期 —— 调度器挑号的口径与页面同一份。
 */
const REFRESH_MS = 60 * 1000;

const rows = ref([]);
/** 当前视图：detail = 调度排序明细；champion = 跨渠道冠军 */
const tab = ref('detail');
const champions = ref([]);
const keyword = ref('');
const statusFilter = ref('enabled');
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
/** 跨档健康分越档阈值（后端 routing.healthCrossTierGap；0 = 关闭越档） */
const healthGap = ref(30);
/** 选号策略（后端口径）：cursor = 游标轮换；expiry = 到期优先 */
const pickMode = ref('cursor');
/** 展开的条目键集合（形如 provider|model） */
const expanded = ref(new Set());
/** 当前渠道优先口径：capAsc = 按渠道内最小模型的上下文/输出规格从小到大先试；capDesc = 不按规格分批、直接按模型评分从高到低（老口径） */
const mode = ref('capAsc');
let timer = null;

/** 拉排序快照：接口已按调度器口径排好序并带全量名次。 */
async function refreshLocal() {
    loading.value = true;
    try {
        const payload = await fetchRanking();
        rows.value = Array.isArray(payload.rows) ? payload.rows : [];
        champions.value = Array.isArray(payload.champions) ? payload.champions : [];
        mode.value = payload.mode ?? 'capAsc';
        healthGap.value = Number(payload.healthCrossTierGap ?? 30);
        pickMode.value = payload.accountPickMode ?? 'cursor';
        updatedAt.value = payload.at ?? Date.now();
        error.value = '';
    } catch (e) {
        // 失败保留上次数据；页面显示旧快照时间
        error.value = e.message ?? String(e);
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    refreshLocal();
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 provider id
    });
    ensureIcons();
    timer = setInterval(refreshLocal, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

/** 搜索与状态筛选只过滤展示，不重排名次（名次来自后端全量排序）。 */
const filteredRows = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    return rows.value.filter(row => {
        if (statusFilter.value === 'enabled' && !row.enabled) {
            // 仅看启用条目
            return false;
        }
        if (statusFilter.value === 'disabled' && row.enabled) {
            // 仅看停用条目
            return false;
        }
        if (!kw) {
            return true;
        }
        const label = providerLabel(row.provider);
        const text = `${label} ${row.provider} ${row.model} ${row.poolId} ${row.poolName}`.toLowerCase();
        return text.includes(kw);
    });
});

/** 当前列表里启用的条数（卡头计数徽标用）。 */
const filteredEnabledCount = computed(() => filteredRows.value.filter(row => row.enabled).length);

/** 当前列表里停用的条数（卡头计数徽标用）。 */
const filteredDisabledCount = computed(() => filteredRows.value.length - filteredEnabledCount.value);

/** 条目键：展开状态用（池 + 渠道 + 模型，避免跨池同名条目串开合状态）。 */
function rowKey(row) {
    return `${row.poolId}|${row.provider}|${row.model}`;
}

/** 展开 / 收起某个条目的账号子表。 */
function toggleRow(key) {
    const next = new Set(expanded.value);
    if (next.has(key)) {
        next.delete(key);
    } else {
        next.add(key);
    }
    expanded.value = next;
}

/** 账号子表行：到期时刻写相对时长（完整时刻进 title）。 */
function expiryTextOf(at) {
    if (!at) {
        return '—';
    }
    const left = Number(at) - Date.now();
    if (left <= 0) {
        return '已过期';
    }
    if (left < 3600000) {
        return `${Math.max(1, Math.round(left / 60000))} 分钟后`;
    }
    if (left < 48 * 3600000) {
        return `${(left / 3600000).toFixed(1)} 小时后`;
    }
    return `${Math.floor(left / 86400000)} 天后`;
}

/** 限流原因文案：与账号页同一套字段（balance / cooldown / gateway）。 */
function limitTextOf(reason) {
    if (reason === 'balance') {
        return '余额受限';
    }
    if (reason === 'balanceRange') {
        return '区间限制·攒分中';
    }
    if (reason === 'cooldown') {
        return '冷却中';
    }
    if (reason === 'gateway') {
        return '网关限流';
    }
    return '—';
}

/** 账号余额读数文案：不限 / 数值 + 单位。 */
function balanceTextOf(balance) {
    if (!balance) {
        return '—';
    }
    if (balance.unlimited) {
        return '不限';
    }
    if (balance.remaining === null || balance.remaining === undefined) {
        return '—';
    }
    const unit = balance.unit ? ` ${balance.unit}` : '';
    return `${fmtNumber(balance.remaining)}${unit}`;
}

/** 选号策略文案：账号子表的挑选顺序按它排（与调度器同一份）。 */
const pickModeText = computed(() => (pickMode.value === 'expiry' ? '到期优先' : '游标轮换'));

/** 顶部 4 格统计读数。 */
const stats = computed(() => {
    const total = rows.value.length;
    const enabled = rows.value.filter(row => row.enabled).length;
    const disabled = total - enabled;
    const observedCount = rows.value.filter(row => row.observed && row.observed.neutral !== true).length;

    let modeTitle = '小规格先试';
    let modeSub = '按各模型条目的规格档从小到大，同档再比模型评分；明细按模型分节';
    if (mode.value === 'capDesc') {
        // 老口径：不按规格分批，直接按模型评分降序
        modeTitle = '模型评分先上';
        modeSub = '老口径 · 不按规格分批，直接按模型评分从高到低';
    }

    return [
        {
            label: '参与排名条目',
            value: total,
            hint: `启用 ${enabled} · 停用 ${disabled}`
        },
        {
            label: '在池渠道',
            value: champions.value.length,
            hint: '每个渠道第 1 名另见下方冠军表'
        },
        {
            label: '已有实测健康分',
            value: observedCount,
            hint: '样本达标条目，其余按中性 50 算'
        },
        {
            label: '当前排序口径',
            value: modeTitle,
            hint: modeSub
        }
    ];
});

/** 模型评分展示：没配分（其他组）原样写出来，别显示成 0。 */
function capText(value) {
    if (value === null || value === undefined) {
        return '其他组';
    }
    return String(value);
}

/** 模型评分悬停：写全「基础分 − 来源扣分 = 扣后分」；列内只放小字，不撑宽。 */
function scoreTitle(row) {
    const penalty = Number(row.capPenalty) || 0;
    if (penalty <= 0) {
        // 官转不扣分：小字不显示，悬停里说清原因
        return `模型评分 ${capText(row.capScore)}：来源${routeText(row.route)}，不扣分`;
    }
    // 基础分优先用后端给的 capBase（扣前分），避免浮点尾数
    const base = row.capBase ?? Math.round((Number(row.capScore) + penalty) * 10) / 10;
    // 扣减率从实际扣分反算，悬停里把「扣多少、按什么比例」一起写清
    const rate = base > 0 ? Math.round((penalty / base) * 100) : 0;
    return `模型评分 ${capText(row.capScore)}：基础分 ${base} − 扣 ${penalty}（${routeText(row.route)} ${rate}%）`;
}

/** 来源类型文案：与「权重来源」页同一口径（routeMeta.js）。 */
const ROUTE_TEXT = {
    direct: '官转',
    selfhost: '官渠·自部署',
    resale: '官渠·转售',
    platform: '官渠·未证',
    unknown: '无法确认'
};

function routeText(route) {
    return ROUTE_TEXT[route] ?? '无法确认';
}

/** 来源类型胶囊色系：官转高亮，其余弱化。 */
function routeClass(route) {
    return route === 'direct' ? 'info' : 'muted';
}

/**
 * 来源类型悬停说明：扣减比例取自 shared/routeMeta.js 的 ROUTE_PENALTY_RATE，
 * 与后端 channelOrder.js 的模型评分同一份表（基础分 × (1 − 扣减率)）。
 */
function routeTitle(route) {
    const text = routeText(route);
    const rate = ROUTE_PENALTY_RATE[route] ?? ROUTE_PENALTY_RATE.unknown;
    if (rate === 0) {
        return `${text}：厂牌官方直转，模型评分不扣分`;
    }
    return `${text}：模型评分按基础分扣 ${Math.round(rate * 100)}%`;
}

/** 实测健康分是否已有有效样本（非中性兜底分）。 */
function hasObservedScore(value) {
    return Boolean(value && value.neutral !== true);
}

/** 实测健康分展示：样本不够写「—」，别把中性 50 当成真实分数。 */
function observedText(value) {
    if (!hasObservedScore(value)) {
        return '—';
    }
    const score = Number(value.score);
    if (!Number.isFinite(score)) {
        return '—';
    }
    return score.toFixed(1);
}

/** 实测健康分胶囊色系：80 分以上绿、50 分以上蓝、低于 50 警告黄。 */
function observedTone(value) {
    const score = Number(value?.score);
    if (score >= 80) {
        // 高健康分
        return 'ok';
    }
    if (score >= 50) {
        // 正常健康分
        return 'info';
    }
    // 偏低需关注
    return 'warn';
}

/** 实测健康分悬停明细：首字延迟、成功率、样本数。 */
function observedTitle(value) {
    if (!hasObservedScore(value)) {
        return `样本不足（${value?.samples ?? 0} 条），按中性分算`;
    }
    const ttft = fmtDuration(value.ttftMs);
    const rate = value.successRate === null ? '—' : `${Math.round(value.successRate * 100)}%`;
    return `首字 ${ttft} · 成功率 ${rate} · 样本 ${value.samples} 条`;
}

/** 参考价展示：每百万 token（输入输出各半），未定价写「—」。 */
function priceText(value) {
    if (value === null || value === undefined) {
        return '—';
    }
    if (value >= 0.01) {
        return value.toFixed(2);
    }
    return value.toFixed(4);
}

/** 规格档样式类：1–6 档映射到分级彩色胶囊。 */
function tierBadgeClass(maxTier) {
    const num = Number(maxTier);
    if (!Number.isInteger(num) || num < 1) {
        return '';
    }
    const clamped = Math.min(num, 6);
    return `t${clamped}`;
}

/** 换号档胶囊文案：0 直连 / 1 首次激活 / 2 需换号 / null 暂不可选。 */
function stickyBadgeText(value) {
    if (value === 0) {
        // 活跃号直接可用
        return '直连';
    }
    if (value === 1) {
        // 渠道尚未激活活跃号
        return '首次激活';
    }
    if (value === 2) {
        // 需要切换活跃号
        return '需换号';
    }
    // 此刻不可承接
    return '暂不可选';
}

/** 换号档胶囊色系：直连绿、首次激活蓝、需换号黄、暂不可选灰。 */
function stickyBadgeClass(value) {
    if (value === 0) {
        // 直连优先
        return 'ok';
    }
    if (value === 1) {
        // 首次激活次优
        return 'info';
    }
    if (value === 2) {
        // 换号带切换代价
        return 'warn';
    }
    // 当前暂不可选
    return 'muted';
}

/** 换号档悬停明细。 */
function stickyTitle(value) {
    if (value === 0) {
        // 粘性档 0
        return '0 · 活跃号能直接服务，无需换号';
    }
    if (value === 1) {
        // 粘性档 1
        return '1 · 渠道尚无活跃号，命中后首次激活';
    }
    if (value === 2) {
        // 粘性档 2
        return '2 · 在用号接不了，且当前没有处理中的请求、换号锁空闲，命中后换号';
    }
    // 粘性档空
    return '— 此刻暂不可选（还有请求在处理、换号锁占用或无可用号）';
}

/** 最久没服务：上一单结束距今多久；从未服务写「从未」。 */
function servedText(value) {
    if (!value) {
        return '从未';
    }
    const seconds = Math.max(0, Math.round((Date.now() - value) / 1000));
    if (seconds < 60) {
        return `${seconds} 秒前`;
    }
    if (seconds < 3600) {
        return `${Math.round(seconds / 60)} 分钟前`;
    }
    return `${Math.round(seconds / 3600)} 小时前`;
}

/** 尝试顺序展示：1 起的顺位名次；无规格信息写「—」。 */
function channelOrderText(value) {
    if (value === null || value === undefined) {
        return '—';
    }
    return String(value);
}

/** 跨档越档阈值一句话：横幅直接拼（0 = 已关闭）。 */
const healthGapSentence = computed(() => {
    const gap = Number(healthGap.value);
    if (!Number.isFinite(gap) || gap <= 0) {
        return '跨档兜底已关闭（阈值 0），严格按规格档先后。';
    }
    return `跨档兜底：低档渠道「有实测」且健康分比高档差到 ${gap} 分以上时，高档先试（中性 / 样本不足不让位；阈值在「运行参数」页调）。`;
});

/** 口径条正文：只留一行主线，含跨档阈值与「哪些键本页没有」，不占三行高度。 */
const noticeShort = computed(() => {
    const gap = Number(healthGap.value);
    let gapText = '跨档兜底已关闭';
    if (Number.isFinite(gap) && gap > 0) {
        // 阈值开启：写明差多少分才让位
        gapText = `跨档兜底 ${gap} 分`;
    }
    return `渠道级尝试顺序 → 模型评分 → 实测健康分 → 来源类型；规格档 / 上下文 / 输出仅本页并列兜底，换号档 / 处理中 / 最久没服务是实时键、本页不含；${gapText}。`;
});

/** 口径条悬停全文：调度器真实键序、本页多出来的兜底键与「本页是静态对照」一次写全。 */
const noticeFull = computed(() => {
    return '明细按模型分节：节内 渠道级尝试顺序（渠道家底口径：按渠道内最小启用模型的规格档从小到大编号，同一渠道所有模型共用一个号）→ 模型评分（按来源比例扣减：'
        + '官转 0；官渠·自部署 -5%；官渠·转售 -10%；官渠·未证 -12%；无法确认 -15%）'
        + '→ 实测健康分 → 来源类型 →〔成本，默认关〕→ 换号档 → 处理中 → 最久没服务。'
        + `后面三个是实时值，本页是静态快照、不含（冠军表才带）。${healthGapSentence.value}`
        + '「规格档 / 上下文 / 输出」只是本页行序的并列兜底：调度器推给比较器的候选没有这三个字段，真实选路里不生效。'
        + '调度器真实选路按「本单可服务条目」取最小档编渠道顺位，大请求会排除小档条目、顺位可能变；本页明细是该口径的静态对照。';
});

/** 明细行尝试顺序悬停：渠道级顺位（调度器第一排序键）为主，本行条目在同模型内的批次作对照。 */
function attemptOrderTitle(row) {
    const tier = row.maxTier > 0 ? `第 ${row.maxTier} 档` : '档位未定';
    let home = '该渠道没有带规格的启用模型，排在最后';
    if (row.channelMinTier !== null && row.channelMinTier !== undefined) {
        // 有家底读数：写明渠道内最小启用模型是第几档
        home = `渠道内最小启用模型为第 ${row.channelMinTier} 档`;
    }
    return `尝试顺序 ${channelOrderText(row.channelOrder)}（渠道级 · 家底口径）：${home}，按它从小到大编号，同一渠道所有模型共用这一个号。`
        + '调度器真实选路按「本单可服务条目」取最小档，大请求会排除小档条目、顺位可能变。'
        + `本行条目 ${tier}，在同模型内排第 ${channelOrderText(row.attemptOrder)} 批（仅作对照，调度器不读）。`;
}

/** 冠军表尝试顺序悬停：渠道家底口径（渠道内最小启用模型的上下文 / 输出规格定出）。 */
function channelOrderTitle(row) {
    const minTier = row.channelMinTier;
    const minContext = row.channelMinContext;
    const minOutput = row.channelMinOutput;
    let detail = '该渠道没有带规格的启用模型，排在最后';
    if (minTier !== null && minTier !== undefined) {
        // 展示该渠道最小启用模型的规格档与上下文 / 输出上限
        detail = `渠道内最小启用模型为第 ${minTier} 档（上下文 ${fmtTokens(minContext)} / 输出 ${fmtTokens(minOutput)}）`;
    } else if (minContext !== null && minContext !== undefined) {
        // 兼容仅有上下文 / 输出字段的场景
        detail = `该渠道最小规格成员：上下文 ${fmtTokens(minContext)}、输出 ${fmtTokens(minOutput)}`;
    }
    return `尝试顺序 ${channelOrderText(row.channelOrder)}（渠道家底口径）：${detail}。并列时再按模型评分、实测健康分、来源类型分先后。`;
}

/** 规格列悬停：档位 / 上下文 / 最大输出三要素写全；列内只放缩写，避免撑宽。 */
function specTitle(row) {
    const tier = row.maxTier > 0 ? `第 ${row.maxTier} 档` : '档位未定';
    return `${tier} · 上下文 ${fmtTokens(row.contextTokens)} · 最大输出 ${fmtTokens(row.outputTokens)}`;
}

</script>

<template>
    <div class="account-page fit-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">视图</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: tab === 'detail' }" @click="tab = 'detail'">排序明细</button>
                        <button class="seg-btn" :class="{ active: tab === 'champion' }" @click="tab = 'champion'">跨渠道冠军</button>
                    </div>
                </div>
                <div v-if="tab === 'detail'" class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="渠道 / 模型 / 池…"
                        class="acct-search"
                    />
                </div>
                <div v-if="tab === 'detail'" class="acct-field">
                    <span class="acct-field-label">状态</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: statusFilter === 'all' }" @click="statusFilter = 'all'">全部</button>
                        <button class="seg-btn" :class="{ active: statusFilter === 'enabled' }" @click="statusFilter = 'enabled'">仅启用</button>
                        <button class="seg-btn" :class="{ active: statusFilter === 'disabled' }" @click="statusFilter = 'disabled'">仅停用</button>
                    </div>
                </div>
                <span v-if="tab === 'detail'" class="muted-text acct-toolbar-note">显示 {{ filteredRows.length }} / {{ rows.length }} 条</span>
                <span v-else class="muted-text acct-toolbar-note">{{ champions.length }} 个渠道</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读本后台的排序快照，不访问网关" @click="refreshLocal">刷新</button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">读取失败：{{ error }}（保留上次数据）</div>

            <template v-if="tab === 'detail'">
                <!-- 读数条：四格统计卡压成一行，纵向空间让给下面的明细表 -->
                <div class="rk-stats">
                    <span v-for="item in stats" :key="item.label" class="rk-stat" :title="item.hint">
                        <span class="rk-stat-label">{{ item.label }}</span>
                        <b class="rk-stat-value">{{ item.value }}</b>
                    </span>
                </div>

                <!-- 口径条：正文只留一行，完整口径（扣减比例 / 跨档规则）进悬停 -->
                <div class="plan-notice info rk-notice" :title="noticeFull">
                    <b>排序口径</b>（明细按模型分节）：{{ noticeShort }}
                    <span class="rk-notice-hint">（悬停看完整口径）</span>
                </div>
            </template>

            <div v-if="tab === 'detail' && filteredRows.length === 0" class="empty acct-empty fit-empty">
                <template v-if="rows.length === 0">
                    还没有读到池成员。等网关同步完成后这里会显示排序明细。
                </template>
                <template v-else>
                    没有匹配当前筛选条件的条目。
                </template>
            </div>

            <div v-else class="acct-scroll">
                <section v-if="tab === 'detail'" class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">排</div>
                            <div>
                                <div class="channel-name">调度排序明细</div>
                                <div class="channel-id">按模型分节 · 节内按渠道级尝试顺序排 · 悬停列头看各列口径</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ filteredRows.length }} 条</span>
                            <span class="chip status ok"><i class="chip-dot"></i>启用 {{ filteredEnabledCount }}</span>
                            <span v-if="filteredDisabledCount > 0" class="chip status muted">
                                <i class="chip-dot"></i>停用 {{ filteredDisabledCount }}
                            </span>
                        </div>
                    </div>
                    <div class="rk-table-wrap fit-scroll">
                        <table class="plan-table ranking-table">
                            <colgroup>
                                <col class="rk-rank" />
                                <col class="rk-channel" />
                                <col class="rk-model" />
                                <col class="rk-score" />
                                <col class="rk-observed" />
                                <col class="rk-price" />
                                <col class="rk-official" />
                                <col class="rk-spec" />
                                <col class="rk-channelorder" />
                                <col class="rk-status" />
                                <col class="rk-accounts" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>名次</th>
                                    <th>渠道</th>
                                    <th>模型</th>
                                    <th title="模型基础分（自定义分 → AIHOT 编程分 → 其他组）再按来源类型比例扣减：官转 0；官渠·自部署 -5%；官渠·转售 -10%；官渠·未证 -12%；无法确认 -15%">模型评分</th>
                                    <th title="近半衰期窗口的实测健康分（0–100，50 = 中性）：成功率占七成、首字延迟占三成；样本不足显示「—」">实测健康分</th>
                                    <th title="每百万 token 参考价（输入输出各半，展示币种）；未定价显示「—」">参考价</th>
                                    <th title="来源类型：官转 = 厂牌官方直转；官渠·自部署 = 官方自建算力；官渠·转售 = 官方转售第三方；官渠·未证 = 上游形态未证实；无法确认 = 黑箱 / 未收录">来源类型</th>
                                    <th title="规格档（能力档位页最高可服务规格，人工指定优先）／ 上下文 ／ 最大输出">规格</th>
                                    <th title="尝试顺序（1 起，渠道级 · 家底口径）：按渠道内最小启用模型的规格档从小到大编号，同一渠道所有模型共用一个号；小规格先试、大规格留兜底，同顺位再比模型评分、实测健康分、来源类型；低档有实测且差距到阈值时高档越档先试。调度器真实选路按「本单可服务条目」取最小档，大请求会排除小档条目、顺位可能变">尝试顺序<span class="rk-th-sub">渠道级</span></th>
                                    <th title="该「渠道 × 模型」在模型目录里是启用还是停用">启用状态</th>
                                    <th title="该渠道的账号数；展开后列出渠道全部账号，并标出哪些挂在本模型成员清单里（未挂到本模型的号调度不会选）">可选账号</th>
                                </tr>
                            </thead>
                            <tbody>
                                <template v-for="(row, index) in filteredRows" :key="rowKey(row)">
                                    <tr
                                        :class="{ 'row-disabled': !row.enabled, 'rk-group-start': index > 0 && filteredRows[index - 1].model !== row.model }"
                                    >
                                        <td>
                                            <span class="rk-rank-badge" :class="{ top: row.rank <= 3, 'top-1': row.rank === 1 }">{{ row.rank }}</span>
                                        </td>
                                        <td>
                                            <div class="plan-ch">
                                                <ProviderLogo :provider="row.provider" :label="providerLabel(row.provider, { withAccess: false })" :size="20" :radius="5" />
                                                <div class="rk-ch-text">
                                                    <!-- 名称与接入芯片同排：原来竖排三行把行高撑到 56px -->
                                                    <div class="rk-ch-line">
                                                        <span class="account-name" :title="providerLabel(row.provider, { withAccess: false })">{{ providerLabel(row.provider, { withAccess: false }) }}</span>
                                                        <AccessChip :access-id="accessIdOfRow(row)" />
                                                    </div>
                                                    <span class="account-sub" :title="row.provider">{{ row.provider }}</span>
                                                </div>
                                            </div>
                                        </td>
                                        <td>
                                            <ModelName :provider="row.provider" :model="row.model" />
                                        </td>
                                        <td>
                                            <span v-if="row.capScore !== null && row.capScore !== undefined" class="score-cell" :title="scoreTitle(row)">
                                                <span class="score-badge">{{ capText(row.capScore) }}</span>
                                                <span v-if="row.capPenalty > 0" class="score-penalty">-{{ row.capPenalty }}</span>
                                            </span>
                                            <span v-else class="chip status muted">其他组</span>
                                        </td>
                                        <td :title="observedTitle(row.observed)">
                                            <span v-if="hasObservedScore(row.observed)" class="chip status" :class="observedTone(row.observed)">
                                                <i class="chip-dot"></i>{{ observedText(row.observed) }}
                                            </span>
                                            <span v-else class="muted-text">—</span>
                                        </td>
                                        <td class="num" :class="{ 'muted-text': row.pricePerMillion === null }">{{ priceText(row.pricePerMillion) }}</td>
                                        <td :title="routeTitle(row.route)">
                                            <span class="chip status" :class="routeClass(row.route)">
                                                <i class="chip-dot"></i>{{ routeText(row.route) }}
                                            </span>
                                        </td>
                                        <td>
                                            <div class="rk-spec" :title="specTitle(row)">
                                                <span v-if="row.maxTier > 0" class="plan-tier" :class="tierBadgeClass(row.maxTier)">第{{ row.maxTier }}档</span>
                                                <span v-else class="muted-text">—</span>
                                                <span class="rk-spec-sub">{{ fmtTokens(row.contextTokens) }} / {{ fmtTokens(row.outputTokens) }}</span>
                                            </div>
                                        </td>
                                        <td class="num" :title="attemptOrderTitle(row)">{{ channelOrderText(row.channelOrder) }}</td>
                                        <td>
                                            <!-- 候选渠道：正常渠道繁忙时接第二梯队（正常能接时不参与），与启用/停用并列展示 -->
                                            <span v-if="isCandidateProvider(row.provider)" class="chip status warn" title="候选渠道：正常渠道繁忙时接第二梯队（正常能接时不参与）">
                                                <i class="chip-dot"></i>候选
                                            </span>
                                            <span class="chip status" :class="row.enabled ? 'ok' : 'muted'">
                                                <i class="chip-dot"></i>{{ row.enabled ? '启用' : '停用' }}
                                            </span>
                                        </td>
                                        <td class="num">
                                            <button
                                                v-if="row.accountRows && row.accountRows.length"
                                                class="rk-acc-toggle"
                                                :class="{ open: expanded.has(rowKey(row)) }"
                                                :title="`展开账号挑选顺序（${pickModeText}）：渠道共 ${row.accountCount} 个号，本模型已挂 ${row.accountAttachedCount} 个`"
                                                @click="toggleRow(rowKey(row))"
                                            >
                                                {{ row.accountCount }}<span class="rk-acc-caret">{{ expanded.has(rowKey(row)) ? '▾' : '▸' }}</span>
                                            </button>
                                            <span v-else class="muted-text">{{ row.accountCount }}</span>
                                        </td>
                                    </tr>
                                    <tr v-if="expanded.has(rowKey(row)) && row.accountRows && row.accountRows.length" class="rk-acc-detail-row">
                                        <td :colspan="11">
                                            <div class="rk-acc-detail">
                                                <div class="rk-acc-detail-head">
                                                    <span class="rk-acc-detail-title">账号挑选顺序 · {{ pickModeText }}</span>
                                                    <span class="rk-acc-detail-hint">渠道共 {{ row.accountCount }} 个号，本模型已挂 {{ row.accountAttachedCount }} 个；标「未挂到本模型」的号调度不会选 · 只读快照 · 与调度器同一套门卫</span>
                                                </div>
                                                <table class="plan-table rk-acc-table">
                                                    <colgroup>
                                                        <col class="rk-acc-order" />
                                                        <col class="rk-acc-name" />
                                                        <col class="rk-acc-egress" />
                                                        <col class="rk-acc-state" />
                                                        <col class="rk-acc-limit" />
                                                        <col class="rk-acc-expiry" />
                                                        <col class="rk-acc-expiry" />
                                                        <col class="rk-acc-balance" />
                                                        <col class="rk-acc-active" />
                                                    </colgroup>
                                                    <thead>
                                                        <tr>
                                                            <th>顺序</th>
                                                            <th>账号</th>
                                                            <th>出口</th>
                                                            <th>可选</th>
                                                            <th>限流</th>
                                                            <th>积分到期</th>
                                                            <th>凭证到期</th>
                                                            <th>余额</th>
                                                            <th>活跃</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody>
                                                        <tr
                                                            v-for="acc in row.accountRows"
                                                            :key="acc.id"
                                                            :class="{ 'rk-acc-active': acc.active, 'rk-acc-blocked': !acc.selectable }"
                                                        >
                                                            <td class="num">{{ acc.pickOrder ?? '—' }}</td>
                                                            <td>
                                                                <span class="rk-acc-name-text" :title="acc.id">{{ maskAccountName(acc.name) }}</span>
                                                            </td>
                                                            <td>
                                                                <span class="rk-acc-egress-text" :title="acc.egress ? `出口：${acc.egressLabel || acc.egress}（${acc.egress}）` : '没有出口读数'">{{ acc.egress ? (acc.egressLabel || acc.egress) : '—' }}</span>
                                                            </td>
                                                            <td>
                                                                <span class="chip status" :class="acc.selectable ? 'ok' : 'warn'">
                                                                    <i class="chip-dot"></i>{{ acc.selectable ? '可选' : (acc.blockReason || '不可选') }}
                                                                </span>
                                                            </td>
                                                            <td class="num">{{ limitTextOf(acc.limitedReason) }}</td>
                                                            <td class="num" :title="acc.creditExpiryAt ? `${fmtFullTime(acc.creditExpiryAt)}${acc.creditExpirySource ? `（${acc.creditExpirySource}）` : ''}` : '没有可读的积分到期时间'">
                                                                {{ expiryTextOf(acc.creditExpiryAt) }}
                                                            </td>
                                                            <td class="num" :title="acc.credentialExpiresAt ? fmtFullTime(acc.credentialExpiresAt) : '没有凭证到期时间'">
                                                                {{ expiryTextOf(acc.credentialExpiresAt) }}
                                                            </td>
                                                            <td class="num">{{ balanceTextOf(acc.balance) }}</td>
                                                            <td class="num">
                                                                <span v-if="acc.active" class="chip status ok"><i class="chip-dot"></i>活跃</span>
                                                                <span v-else class="muted-text">—</span>
                                                            </td>
                                                        </tr>
                                                    </tbody>
                                                </table>
                                                <div v-if="row.accountCount > row.accountRows.length" class="rk-acc-more">
                                                    还有 {{ row.accountCount - row.accountRows.length }} 个号未展示（每行最多 60 个）
                                                </div>
                                            </div>
                                        </td>
                                    </tr>
                                </template>
                            </tbody>
                        </table>
                    </div>
                </section>

                <!-- 跨渠道挑冠军（独立卡片） -->
                <section v-if="tab === 'champion' && champions.length > 0" class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">冠</div>
                            <div>
                                <div class="channel-name">跨渠道挑冠军</div>
                                <div class="channel-id">每个渠道带本渠道第 1 名启用条目同场比拼 · 后三列（换号档 / 进行中 / 最久没服务）是实时快照</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ champions.length }} 个渠道</span>
                        </div>
                    </div>
                    <div class="rk-table-wrap fit-scroll">
                        <table class="plan-table ranking-table ranking-champ-table">
                            <colgroup>
                                <col class="rk-rank" />
                                <col class="rk-channel" />
                                <col class="rk-model" />
                                <col class="rk-score" />
                                <col class="rk-observed" />
                                <col class="rk-price" />
                                <col class="rk-official" />
                                <col class="rk-channelorder" />
                                <col class="rk-sticky" />
                                <col class="rk-inflight" />
                                <col class="rk-lastserved" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>名次</th>
                                    <th>渠道</th>
                                    <th>代表模型</th>
                                    <th title="代表条目在模型评分页的模型评分">模型评分</th>
                                    <th title="代表条目的实测健康分（0–100，50 = 中性）；样本不足显示「—」">实测健康分</th>
                                    <th title="代表条目的每百万 token 参考价（展示币种）；未定价显示「—」">参考价</th>
                                    <th title="来源类型：官转 / 官渠·自部署 / 官渠·转售 / 官渠·未证 / 无法确认">来源类型</th>
                                    <th title="尝试顺序（1 起，渠道家底口径）：按渠道内最小启用模型的上下文 / 输出规格档从小到大编号，小规格先试、大规格留兜底；同顺位再比模型评分、实测健康分、来源类型">尝试顺序</th>
                                    <th title="活跃号能直连 = 0，首次激活 = 1，要换号 = 2；— 表示此刻接不了这个请求">换号档</th>
                                    <th title="该渠道此刻没跑完的请求数">进行中</th>
                                    <th title="上一单结束距今多久，早的优先">最久没服务</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="item in champions" :key="item.provider">
                                    <td>
                                        <span class="rk-rank-badge" :class="{ top: item.rank <= 3, 'top-1': item.rank === 1 }">{{ item.rank }}</span>
                                    </td>
                                    <td>
                                        <div class="plan-ch">
                                            <ProviderLogo :provider="item.provider" :label="providerLabel(item.provider)" :size="20" :radius="5" />
                                            <div class="rk-ch-text">
                                                <span class="account-name" :title="providerLabel(item.provider)">{{ providerLabel(item.provider) }}</span>
                                                <span class="account-sub" :title="item.provider">{{ item.provider }}</span>
                                            </div>
                                            <span
                                                v-if="(item.members?.length ?? 1) > 1"
                                                class="rk-family"
                                                :title="'换号档 / 进行中 / 最久没服务是族级读数（同族共享一把状态）：' + (item.members || []).join('、')"
                                            >＋族</span>
                                        </div>
                                    </td>
                                    <td>
                                        <ModelName :provider="item.provider" :model="item.model" />
                                    </td>
                                    <td>
                                        <span v-if="item.capScore !== null && item.capScore !== undefined" class="score-cell" :title="scoreTitle(item)">
                                            <span class="score-badge">{{ capText(item.capScore) }}</span>
                                            <span v-if="item.capPenalty > 0" class="score-penalty">-{{ item.capPenalty }}</span>
                                        </span>
                                        <span v-else class="chip status muted">其他组</span>
                                    </td>
                                    <td :title="observedTitle(item.observed)">
                                        <span v-if="hasObservedScore(item.observed)" class="chip status" :class="observedTone(item.observed)">
                                            <i class="chip-dot"></i>{{ observedText(item.observed) }}
                                        </span>
                                        <span v-else class="muted-text">—</span>
                                    </td>
                                    <td class="num" :class="{ 'muted-text': item.pricePerMillion === null }">{{ priceText(item.pricePerMillion) }}</td>
                                    <td :title="routeTitle(item.route)">
                                        <span class="chip status" :class="routeClass(item.route)">
                                            <i class="chip-dot"></i>{{ routeText(item.route) }}
                                        </span>
                                    </td>
                                    <td class="num" :title="channelOrderTitle(item)">{{ channelOrderText(item.channelOrder) }}</td>
                                    <td :title="stickyTitle(item.sticky)">
                                        <span class="chip status" :class="stickyBadgeClass(item.sticky)">
                                            <i class="chip-dot"></i>{{ stickyBadgeText(item.sticky) }}
                                        </span>
                                    </td>
                                    <td>
                                        <span class="chip status" :class="item.inFlight > 0 ? 'ok' : 'muted'">
                                            <i class="chip-dot"></i>{{ item.inFlight }} 个
                                        </span>
                                    </td>
                                    <td class="num">{{ servedText(item.lastServedAt) }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </section>

                <div v-if="tab === 'champion' && champions.length === 0" class="empty acct-empty">
                    还没有冠军数据，等网关同步完成后这里会显示每个渠道的第 1 名。
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">只读快照 · 分数去「排行榜补录」页调整，口径切换去「设置 → 运行参数」</span>
                <span class="footer-note">名次按后端全量排序定死，搜索筛选不重排</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 调度排名：名次徽章 / 评分胶囊 / 卡头（只在本页生效）── */

/* 名次徽章：表格里最容易扫的一列，用两档层级标出「前三」与「第一」 */
.ranking-table .rk-rank-badge {
    min-width: 26px;
    height: 23px;
    border-radius: 7px;
    background: linear-gradient(180deg, #f8fafd 0%, #eef1f8 100%);
    box-shadow: inset 0 0 0 1px rgba(226, 232, 240, 0.95);
    font-size: 11.5px;
}

.ranking-table .rk-rank-badge.top {
    background: var(--vr-brand-grad-soft);
    color: #4338ca;
    box-shadow:
        inset 0 0 0 1px rgba(79, 70, 229, 0.16),
        0 2px 6px -4px rgba(79, 70, 229, 0.45);
}

.ranking-table .rk-rank-badge.top-1 {
    background: var(--vr-brand-grad);
    color: #ffffff;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.25),
        0 4px 10px -6px rgba(79, 70, 229, 0.85);
}

/* 模型评分胶囊：品牌软渐变 + 细边，分数比说明文字先读 */
.ranking-table .score-badge {
    background: linear-gradient(180deg, #f2f4ff 0%, #e9eeff 100%);
    border: 1px solid #dde4fb;
    color: #4338ca;
    font-weight: 600;
}

/* 卡头「排 / 冠」小徽标：品牌渐变块，比纯色更像仪表盘的锚点 */
.channel-section .plan-pool-badge {
    background: var(--vr-brand-grad);
    color: #ffffff;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.22),
        0 6px 12px -8px rgba(79, 70, 229, 0.85);
}

/* 卡头：浅色渐变底，与表头的顶边线接成一张卡 */
.channel-section-head {
    background: var(--vr-surface-head);
}

/* 停用行：灰但不糊，正文仍保持 4.5:1 可读（全局 #9aa3b5 偏浅，这里收回到中性灰） */
.ranking-table tbody tr.row-disabled td {
    color: var(--muted);
}

/* 模型分节：换模型的第一行压一条上边线，节与节一眼分开 */
.ranking-table tbody tr.rk-group-start td {
    border-top: 2px solid #d9e0ef;
}

.ranking-table tbody tr.row-disabled .account-name {
    color: #475569;
}

/* 渠道列第二行（裸 id）：等宽字距略收紧，长 id 不抢横排 */
.ranking-table .account-sub {
    font-size: 10px;
    letter-spacing: 0.01em;
}

/* 搜索框聚焦：品牌描边 + 一圈柔光环（Naive 内部描边单独一套） */
.acct-toolbar :deep(.acct-search.n-input--focus .n-input__state-border) {
    border-color: var(--brand);
    box-shadow: var(--vr-focus);
}

/* ── 版面：读数条与口径条各压成一行，纵向空间让给明细表 ── */
.rk-stats {
    flex: none;
    display: flex;
    align-items: baseline;
    gap: 22px;
    padding: 8px 12px 0;
    overflow: hidden;
    white-space: nowrap;
}

.rk-stat {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
    font-size: 11.5px;
    color: var(--muted);
}

.rk-stat-label {
    flex: none;
}

.rk-stat-value {
    color: var(--text);
    font-size: 15px;
    font-weight: 700;
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
}

/* 口径条：一行截断，完整口径在悬停里 */
.rk-notice {
    margin: 8px 12px 0;
    padding: 5px 10px;
    line-height: 1.5;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.rk-notice-hint {
    margin-left: 6px;
    opacity: 0.72;
}

/* 列头小注：把「渠道级」这类口径限定词直接摆在列名后面，别让人误读成模型内编号 */
.rk-th-sub {
    margin-left: 4px;
    font-size: 10px;
    font-weight: 500;
    color: var(--muted);
}

/* 渠道列：名称与接入芯片同排，裸 id 留在第二行 */
.rk-ch-line {    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    overflow: hidden;
}

.rk-ch-line .account-name {
    flex: 0 1 auto;
}

.rk-ch-line :deep(.access-chip) {
    flex: none;
}

/* ── 可选账号：展开的账号子表 ─────────────────────────────── */

/* 触发按钮：数量 + 展开箭头，放在「可选账号」格内 */
.rk-acc-toggle {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 6px;
    border: 1px solid var(--line-strong);
    border-radius: 6px;
    background: #fff;
    color: var(--brand);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
}

.rk-acc-toggle:hover,
.rk-acc-toggle.open {
    background: #eef2ff;
}

.rk-acc-caret {
    font-size: 9px;
    color: var(--muted);
}

/* 子表整行：铺满表宽，去掉主表的单元格内边距 */
.rk-acc-detail-row > td {
    padding: 0 !important;
    background: #f8fafc;
}

.rk-acc-detail {
    padding: 8px 12px 10px 44px;
}

.rk-acc-detail-head {
    display: flex;
    align-items: baseline;
    gap: 10px;
    padding: 2px 0 6px;
}

.rk-acc-detail-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
}

.rk-acc-detail-hint {
    font-size: 10.5px;
    color: var(--muted);
}

.rk-acc-table {
    width: 100%;
    table-layout: fixed;
    background: #fff;
}

.rk-acc-table col.rk-acc-order {
    width: 5%;
}

.rk-acc-table col.rk-acc-name {
    width: 18%;
}

/* 出口列：这个号走哪个出口（direct / host:port），锁号作用域=渠道+出口时按它分桶 */
.rk-acc-table col.rk-acc-egress {
    width: 13%;
}

.rk-acc-table col.rk-acc-state {
    width: 14%;
}

.rk-acc-table col.rk-acc-limit {
    width: 9%;
}

.rk-acc-table col.rk-acc-expiry {
    width: 11%;
}

.rk-acc-table col.rk-acc-balance {
    width: 12%;
}

.rk-acc-table col.rk-acc-active {
    width: 7%;
}

.rk-acc-egress-text {
    display: block;
    overflow: hidden;
    color: var(--muted);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.rk-acc-table th {
    padding: 4px 8px;
    font-size: 10px;
}

.rk-acc-table td {
    padding: 4px 8px;
    font-size: 11.5px;
}

/* 当前活跃号：淡绿底；不可选的号整行降灰 */
.rk-acc-table tr.rk-acc-active {
    background: #f0fdf4;
}

.rk-acc-table tr.rk-acc-blocked {
    color: #94a3b8;
}

.rk-acc-name-text {
    display: inline-block;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.rk-acc-more {
    padding-top: 6px;
    font-size: 10.5px;
    color: var(--muted);
}
</style>
