<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import { fetchRanking } from '../api.js';
import { fmtClock, fmtTokens, fmtDuration } from '../format.js';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';

/**
 * 模型名次页（只读）：池里全部「渠道 × 模型」按调度器口径排好，
 * 每个键的实际值都摆在表里，渠道顺位直接显示能力档位名次，不用去数池。
 * 只做静态排序键快照：跨渠道的换号档 / 进行中 / 最久没服务是运行时值，不在本页。
 */
const REFRESH_MS = 60 * 1000;

const rows = ref([]);
const champions = ref([]);
const keyword = ref('');
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
/** 当前渠道优先口径：capAsc = 小能力模型所在渠道先试；capDesc = 能力强的先上（老口径） */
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
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    refreshLocal();
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 provider id
    });
    timer = setInterval(refreshLocal, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

/** 搜索只过滤显示，不重排名次（名次来自后端全量排序）。 */
const filteredRows = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    if (!kw) {
        return rows.value;
    }
    return rows.value.filter(row => (
        `${row.provider} ${row.model} ${row.poolId} ${row.poolName}`.toLowerCase().includes(kw)
    ));
});

/** 生效分展示：没配分（其他组）原样写出来，别显示成 0。 */
function capText(value) {
    if (value === null || value === undefined) {
        return '其他组';
    }
    return String(value);
}

/** 官方直转展示：1 = 厂牌原版权重，0 = 无法确认。 */
function officialText(value) {
    if (value === 1) {
        return '1 · 官方直转';
    }
    return '0 · 无法确认';
}

/** 实测分展示：样本不够写「—」，别把中性 50 当成真实分数。 */
function observedText(value) {
    if (!value || value.neutral === true) {
        return '—';
    }
    return Number(value.score).toFixed(1);
}

/** 实测分悬停明细：首字延迟、成功率、样本数。 */
function observedTitle(value) {
    if (!value || value.neutral === true) {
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

/** 换号档展示：0 直连 / 1 首次激活 / 2 换号；null = 此刻接不了这个请求。 */
function stickyText(value) {
    if (value === 0) {
        return '0 · 直连';
    }
    if (value === 1) {
        return '1 · 首次激活';
    }
    if (value === 2) {
        return '2 · 换号';
    }
    return '— 暂不可选';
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

/** 渠道顺位展示：0 起的能力档位名次；没配能力分（其他组）排最后，也写出来。 */
function channelOrderText(value) {
    if (value === null || value === undefined) {
        return '—';
    }
    return String(value);
}

/** 渠道顺位悬停：这个名次怎么来的、这一档的能力上限是多少。 */
function channelOrderTitle(row) {
    const ceiling = row.channelCeiling;
    const strength = ceiling === null || ceiling === undefined
        ? '该渠道的模型都没配能力分（其他组），排在最后一档'
        : `这一档的能力上限 ${ceiling} 分（模型强弱，不含中转站扣分）`;
    return `渠道顺位 ${channelOrderText(row.channelOrder)}：${strength}。同档并列时再按实测分、官方直转分先后。`;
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
                <span class="muted-text acct-toolbar-note">
                    {{ filteredRows.length }} / {{ rows.length }} 条 · 渠道顺位 = 能力档位名次（小能力模型所在渠道先试）·
                    生效分：官方直转渠道维持原分，中转站渠道减 5 分
                    <span class="muted-text">· 当前口径：{{ mode === 'capDesc' ? '能力强的先上（老口径）' : '小能力模型先试（新口径）' }}</span>
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读本后台的排序快照，不访问网关" @click="refreshLocal">刷新</button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">读取失败：{{ error }}（保留上次数据）</div>

            <div v-if="filteredRows.length === 0" class="empty acct-empty">
                还没有读到池成员。等网关同步完成后这里会显示排序明细。
            </div>

            <div v-else class="acct-scroll">
                <table class="plan-table ranking-table">
                    <colgroup>
                        <col class="rk-rank" />
                        <col class="rk-channel" />
                        <col class="rk-model" />
                        <col class="rk-score" />
                        <col class="rk-score" />
                        <col class="rk-score" />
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
                            <th title="同一池内，成员表从上往下的行号（0 起）；全平就按这个原序排">网关顺位</th>
                            <th title="该渠道的能力档位名次（0 起）：按它能提供的最强模型的能力分从小到大排，小能力模型所在渠道在前；同档并列，同档内再按实测分、官方直转分先后">渠道顺位</th>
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
                            <td class="num">{{ row.rank }}</td>
                            <td>
                                <span class="account-name">{{ providerLabel(row.provider) }}</span>
                                <span class="account-sub">{{ row.provider }}</span>
                            </td>
                            <td>
                                <span class="plan-model" :title="row.model">{{ row.model }}</span>
                            </td>
                            <td class="num" :class="{ 'muted-text': row.capScore === null }">{{ capText(row.capScore) }}</td>
                            <td class="num" :class="{ 'muted-text': !row.observed || row.observed.neutral }" :title="observedTitle(row.observed)">{{ observedText(row.observed) }}</td>
                            <td class="num" :class="{ 'muted-text': row.pricePerMillion === null }">{{ priceText(row.pricePerMillion) }}</td>
                            <td :class="{ 'muted-text': row.official !== 1 }">{{ officialText(row.official) }}</td>
                            <td class="num">{{ row.maxTier }}</td>
                            <td class="num">{{ fmtTokens(row.contextTokens) }}</td>
                            <td class="num">{{ fmtTokens(row.outputTokens) }}</td>
                            <td class="num">{{ row.gatewayOrder }}</td>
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

            <div v-if="champions.length > 0" class="acct-scroll">
                <div class="plan-sw-cap">
                    跨渠道挑冠军：每个渠道带自己的代表条目同场比拼 · 排序键 = 渠道顺位 → 实测分 → 官方直转 → 换号档 / 进行中 / 最久没服务（后三项是快照值，随请求实时变）
                </div>
                <table class="plan-table ranking-table">
                    <colgroup>
                        <col class="rk-rank" />
                        <col class="rk-channel" />
                        <col class="rk-model" />
                        <col class="rk-score" />
                        <col class="rk-score" />
                        <col class="rk-score" />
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
                            <th title="该渠道的能力档位名次（0 起）：按它能提供的最强模型的能力分从小到大排，小能力模型所在渠道在前；同档并列，同档内再按实测分、官方直转分先后">渠道顺位</th>
                            <th title="活跃号能直连 = 0，首次激活 = 1，要换号 = 2；— 表示此刻接不了这个请求">换号档</th>
                            <th title="该渠道此刻没跑完的请求数">进行中</th>
                            <th title="上一单结束距今多久，早的优先">最久没服务</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="item in champions" :key="item.provider">
                            <td class="num">{{ item.rank }}</td>
                            <td>
                                <span class="account-name">{{ providerLabel(item.provider) }}</span>
                                <span class="account-sub">{{ item.provider }}</span>
                            </td>
                            <td>
                                <span class="plan-model" :title="item.model">{{ item.model }}</span>
                            </td>
                            <td class="num" :class="{ 'muted-text': item.capScore === null }">{{ capText(item.capScore) }}</td>
                            <td class="num" :class="{ 'muted-text': !item.observed || item.observed.neutral }" :title="observedTitle(item.observed)">{{ observedText(item.observed) }}</td>
                            <td class="num" :class="{ 'muted-text': item.pricePerMillion === null }">{{ priceText(item.pricePerMillion) }}</td>
                            <td :class="{ 'muted-text': item.official !== 1 }">{{ officialText(item.official) }}</td>
                            <td class="num" :title="channelOrderTitle(item)">{{ channelOrderText(item.channelOrder) }}</td>
                            <td>{{ stickyText(item.sticky) }}</td>
                            <td class="num">{{ item.inFlight }}</td>
                            <td class="num">{{ servedText(item.lastServedAt) }}</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </section>
    </div>
</template>
