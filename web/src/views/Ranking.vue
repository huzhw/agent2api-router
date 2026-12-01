<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { fetchRanking } from '../api.js';
import { fmtClock, fmtTokens, fmtDuration } from '../format.js';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';

/**
 * 调度排序页（只读）：池里全部「渠道 × 模型」按调度器口径排成一张连续名次表，
 * 每个排序键的实际值各占一列，调度器为什么把某渠道排前面、某模型排后面，
 * 对着这一行就能看全；下方附「跨渠道挑冠军」实时快照。
 */
const REFRESH_MS = 60 * 1000;

const rows = ref([]);
const champions = ref([]);
const keyword = ref('');
const statusFilter = ref('all');
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
/** 当前渠道优先口径：capAsc = 按渠道内最小模型的上下文/输出规格从小到大先试；capDesc = 不按规格分批、直接按生效分从高到低（老口径） */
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

/** 顶部 4 格统计读数。 */
const stats = computed(() => {
    const total = rows.value.length;
    const enabled = rows.value.filter(row => row.enabled).length;
    const disabled = total - enabled;
    const observedCount = rows.value.filter(row => row.observed && row.observed.neutral !== true).length;

    let modeTitle = '小规格先试';
    let modeSub = '按渠道最小模型上下文/输出规格从小到大，同档再比生效分';
    if (mode.value === 'capDesc') {
        // 老口径：不按规格分批，直接按生效分降序
        modeTitle = '生效分先上';
        modeSub = '老口径 · 不按规格分批，直接按生效分从高到低';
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

/** 生效分展示：没配分（其他组）原样写出来，别显示成 0。 */
function capText(value) {
    if (value === null || value === undefined) {
        return '其他组';
    }
    return String(value);
}

/** 官方直转文案：厂牌原版权重 vs 无法确认。 */
function officialBadgeText(value) {
    if (value === 1) {
        // 厂牌官方直转且不在存疑清单
        return '官方直转';
    }
    // 其余渠道无法确认权重来源
    return '无法确认';
}

/** 官方直转胶囊色系：直转用信息蓝，无法确认置灰。 */
function officialBadgeClass(value) {
    if (value === 1) {
        // 官方直转高亮
        return 'info';
    }
    // 无法确认弱化展示
    return 'muted';
}

/** 官方直转悬停说明。 */
function officialTitle(value) {
    if (value === 1) {
        // 对应调度器官方性 = 1
        return '1 · 官方直转（厂牌原版权重）';
    }
    // 对应调度器官方性 = 0
    return '0 · 无法确认';
}

/** 实测分是否已有有效样本（非中性兜底分）。 */
function hasObservedScore(value) {
    return Boolean(value && value.neutral !== true);
}

/** 实测分展示：样本不够写「—」，别把中性 50 当成真实分数。 */
function observedText(value) {
    if (!hasObservedScore(value)) {
        return '—';
    }
    return Number(value.score).toFixed(1);
}

/** 实测分胶囊色系：80 分以上绿、50 分以上蓝、低于 50 警告黄。 */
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

/** 实测分悬停明细：首字延迟、成功率、样本数。 */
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
        return '2 · 活跃号接不了，且在飞清零、换号锁空闲，命中后换号';
    }
    // 粘性档空
    return '— 此刻暂不可选（在飞未清零、换号锁占用或无可用号）';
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

/** 先试顺序展示：1 起的规格顺位名次；无规格信息写「—」。 */
function channelOrderText(value) {
    if (value === null || value === undefined) {
        return '—';
    }
    return String(value);
}

/** 先试顺序悬停：该顺位由渠道内最小启用模型的上下文 / 输出规格定出。 */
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
    return `先试顺序 ${channelOrderText(row.channelOrder)}：${detail}。并列时再按生效分、实测分、官方直转分先后。`;
}

/** 网关顺位展示：从 1 开始编号（后端 gatewayOrder 为 0 起下标）。 */
function gatewayOrderText(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) {
        return '—';
    }
    return String(num + 1);
}
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="渠道 / 模型 / 池…"
                        class="acct-search"
                    />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">状态</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: statusFilter === 'all' }" @click="statusFilter = 'all'">全部</button>
                        <button class="seg-btn" :class="{ active: statusFilter === 'enabled' }" @click="statusFilter = 'enabled'">仅启用</button>
                        <button class="seg-btn" :class="{ active: statusFilter === 'disabled' }" @click="statusFilter = 'disabled'">仅停用</button>
                    </div>
                </div>
                <span class="muted-text acct-toolbar-note">显示 {{ filteredRows.length }} / {{ rows.length }} 条</span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读本后台的排序快照，不访问网关" @click="refreshLocal">刷新</button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">读取失败：{{ error }}（保留上次数据）</div>

            <div class="stat-grid stat-grid-4">
                <div v-for="item in stats" :key="item.label" class="stat-card">
                    <div class="stat-label">{{ item.label }}</div>
                    <div class="stat-value">{{ item.value }}</div>
                    <div class="stat-hint">{{ item.hint }}</div>
                </div>
            </div>

            <div class="plan-notice info">
                排序口径：<b>先试顺序</b>（1 起，按渠道内最小启用模型的上下文 / 输出规格档从小到大）→ <b>生效分</b>（官方直转维持原分，中转站减 5 分）→ <b>实测分</b> → <b>官方直转</b> → 规格档 / 上下文 / 输出 / 网关顺位。
            </div>

            <div v-if="filteredRows.length === 0" class="empty acct-empty">
                <template v-if="rows.length === 0">
                    还没有读到池成员。等网关同步完成后这里会显示排序明细。
                </template>
                <template v-else>
                    没有匹配当前筛选条件的条目。
                </template>
            </div>

            <div v-else class="acct-scroll">
                <section class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">排</div>
                            <div>
                                <div class="channel-name">调度排序明细</div>
                                <div class="channel-id">按调度器口径从优到劣排定名次 · 悬停列头看各列口径</div>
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
                    <div class="rk-table-wrap">
                        <table class="plan-table ranking-table">
                            <colgroup>
                                <col class="rk-rank" />
                                <col class="rk-channel" />
                                <col class="rk-model" />
                                <col class="rk-score" />
                                <col class="rk-observed" />
                                <col class="rk-price" />
                                <col class="rk-official" />
                                <col class="rk-tier" />
                                <col class="rk-context" />
                                <col class="rk-output" />
                                <col class="rk-gateway" />
                                <col class="rk-channelorder" />
                                <col class="rk-status" />
                                <col class="rk-accounts" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>名次</th>
                                    <th>渠道</th>
                                    <th>模型</th>
                                    <th title="模型基础分（自定义分 → 权威参考分 → 其他组）再按渠道调整：官方直转渠道维持原分，中转站渠道减 5 分">生效分</th>
                                    <th title="近半衰期窗口的实测健康分（0–100，50 = 中性）：成功率占七成、首字延迟占三成；样本不足显示「—」">实测分</th>
                                    <th title="每百万 token 参考价（输入输出各半，展示币种）；未定价显示「—」">参考价</th>
                                    <th title="渠道官方转发且该模型不在该渠道存疑清单 = 1；否则 0">官方直转</th>
                                    <th title="模型档位页的最高可服务规格（人工指定优先）">规格档</th>
                                    <th>上下文</th>
                                    <th>输出</th>
                                    <th title="同一池内，成员表从上往下的行号（1 起）；全平就按这个原序排">网关顺位</th>
                                    <th title="先试顺序（1 起）：按渠道内最小启用模型的上下文 / 输出规格档从小到大编号，小规格先试、大规格留兜底；同顺位再比生效分、实测分、官方直转">先试顺序</th>
                                    <th>目录状态</th>
                                    <th title="该渠道×模型下挂的可用账号数（未过检查项筛选）">可选账号</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr
                                    v-for="row in filteredRows"
                                    :key="`${row.poolId}|${row.provider}|${row.model}`"
                                    :class="{ 'row-disabled': !row.enabled }"
                                >
                                    <td>
                                        <span class="rk-rank-badge" :class="{ top: row.rank <= 3 }">{{ row.rank }}</span>
                                    </td>
                                    <td>
                                        <div class="plan-ch">
                                            <ProviderLogo :provider="row.provider" :label="providerLabel(row.provider)" :size="20" :radius="5" />
                                            <div class="rk-ch-text">
                                                <span class="account-name" :title="providerLabel(row.provider)">{{ providerLabel(row.provider) }}</span>
                                                <span class="account-sub" :title="row.provider">{{ row.provider }}</span>
                                            </div>
                                        </div>
                                    </td>
                                    <td>
                                        <span class="account-name plan-model" :title="row.model">{{ row.model }}</span>
                                    </td>
                                    <td>
                                        <span v-if="row.capScore !== null && row.capScore !== undefined" class="score-badge">{{ capText(row.capScore) }}</span>
                                        <span v-else class="chip status muted">其他组</span>
                                    </td>
                                    <td :title="observedTitle(row.observed)">
                                        <span v-if="hasObservedScore(row.observed)" class="chip status" :class="observedTone(row.observed)">
                                            <i class="chip-dot"></i>{{ observedText(row.observed) }}
                                        </span>
                                        <span v-else class="muted-text">—</span>
                                    </td>
                                    <td class="num" :class="{ 'muted-text': row.pricePerMillion === null }">{{ priceText(row.pricePerMillion) }}</td>
                                    <td :title="officialTitle(row.official)">
                                        <span class="chip status" :class="officialBadgeClass(row.official)">
                                            <i class="chip-dot"></i>{{ officialBadgeText(row.official) }}
                                        </span>
                                    </td>
                                    <td>
                                        <span v-if="row.maxTier > 0" class="plan-tier" :class="tierBadgeClass(row.maxTier)">第{{ row.maxTier }}档</span>
                                        <span v-else class="muted-text">—</span>
                                    </td>
                                    <td class="num">{{ fmtTokens(row.contextTokens) }}</td>
                                    <td class="num">{{ fmtTokens(row.outputTokens) }}</td>
                                    <td class="num">{{ gatewayOrderText(row.gatewayOrder) }}</td>
                                    <td class="num" :title="channelOrderTitle(row)">{{ channelOrderText(row.channelOrder) }}</td>
                                    <td>
                                        <span class="chip status" :class="row.enabled ? 'ok' : 'muted'">
                                            <i class="chip-dot"></i>{{ row.enabled ? '启用' : '停用' }}
                                        </span>
                                    </td>
                                    <td class="num">{{ row.accountCount }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </section>

                <!-- 跨渠道挑冠军（独立卡片） -->
                <section v-if="champions.length > 0" class="channel-section">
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
                    <div class="rk-table-wrap">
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
                                    <th title="代表条目在模型评分页的生效分">生效分</th>
                                    <th title="代表条目的实测健康分（0–100，50 = 中性）；样本不足显示「—」">实测分</th>
                                    <th title="代表条目的每百万 token 参考价（展示币种）；未定价显示「—」">参考价</th>
                                    <th title="模型清单页「精度判定」点名厂牌 = 1，否则 0">官方直转</th>
                                    <th title="先试顺序（1 起）：按渠道内最小启用模型的上下文 / 输出规格档从小到大编号，小规格先试、大规格留兜底；同顺位再比生效分、实测分、官方直转">先试顺序</th>
                                    <th title="活跃号能直连 = 0，首次激活 = 1，要换号 = 2；— 表示此刻接不了这个请求">换号档</th>
                                    <th title="该渠道此刻没跑完的请求数">进行中</th>
                                    <th title="上一单结束距今多久，早的优先">最久没服务</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="item in champions" :key="item.provider">
                                    <td>
                                        <span class="rk-rank-badge" :class="{ top: item.rank <= 3 }">{{ item.rank }}</span>
                                    </td>
                                    <td>
                                        <div class="plan-ch">
                                            <ProviderLogo :provider="item.provider" :label="providerLabel(item.provider)" :size="20" :radius="5" />
                                            <div class="rk-ch-text">
                                                <span class="account-name" :title="providerLabel(item.provider)">{{ providerLabel(item.provider) }}</span>
                                                <span class="account-sub" :title="item.provider">{{ item.provider }}</span>
                                            </div>
                                        </div>
                                    </td>
                                    <td>
                                        <span class="account-name plan-model" :title="item.model">{{ item.model }}</span>
                                    </td>
                                    <td>
                                        <span v-if="item.capScore !== null && item.capScore !== undefined" class="score-badge">{{ capText(item.capScore) }}</span>
                                        <span v-else class="chip status muted">其他组</span>
                                    </td>
                                    <td :title="observedTitle(item.observed)">
                                        <span v-if="hasObservedScore(item.observed)" class="chip status" :class="observedTone(item.observed)">
                                            <i class="chip-dot"></i>{{ observedText(item.observed) }}
                                        </span>
                                        <span v-else class="muted-text">—</span>
                                    </td>
                                    <td class="num" :class="{ 'muted-text': item.pricePerMillion === null }">{{ priceText(item.pricePerMillion) }}</td>
                                    <td :title="officialTitle(item.official)">
                                        <span class="chip status" :class="officialBadgeClass(item.official)">
                                            <i class="chip-dot"></i>{{ officialBadgeText(item.official) }}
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
            </div>

            <div class="acct-footer">
                <span class="footer-note">只读快照 · 能力分去「模型评分」页调整，口径切换去「设置 → 运行参数」</span>
                <span class="footer-note">名次按后端全量排序定死，搜索筛选不重排</span>
            </div>
        </section>
    </div>
</template>
