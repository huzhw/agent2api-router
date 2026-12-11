<script setup>
import { computed } from 'vue';
import ProviderLogo from '../ProviderLogo.vue';
import { fmtDuration, fmtInt } from '../../format.js';
import { maskAccountName } from '../../mask.js';
import { providerLabel } from '../../composables/useChannelMeta.js';
import { lockTypeOf } from '../../../../shared/lockTypes.js';
import { describeReason } from '../../../../shared/switchReasons.js';
import { fmtMs, shortProviderOf } from './roFormat.js';

/**
 * 链路下方那条诊断带：渠道热力 / 惩罚与冷却 / 选路决策 / 实测表现。
 *
 * 四块常驻平铺（大屏不折叠）：每块一张小表，列宽百分比、行数按块高截断，
 * 完整清单去对应专页。哪块有异常，块头带一枚红点提示。
 *
 * 惩罚倒计时靠 updatedAt 做响应式依赖：外壳每 5 秒换一次这个值，
 * 剩余时间才跟着重算（照搬改造前 RouterOverview.vue 的 `void updatedAt.value` 写法）。
 */
const props = defineProps({
    /** 运行态：渠道处理中 / 暂停 / 锁 / 退避 */
    status: { type: Object, default: null },
    /** GET /api/router/locks：本侧各类锁 + 网关侧受限 */
    locks: { type: Array, default: () => [] },
    /** 最近 100 条换号流水（取第一条的决策快照） */
    switches: { type: Array, default: () => [] },
    /** GET /api/router/metrics：实测首字 / 成功率 / 失败分级 */
    metrics: { type: Object, default: null },
    /** monitor：取今日换号总数（胶囊文案） */
    monitor: { type: Object, default: null },
    /** 本轮读数时刻：只做响应式依赖，让倒计时每轮重算 */
    updatedAt: { type: Number, default: 0 }
});

/**
 * 每块最多显示几行：总览页只给一瞥，完整清单去对应专页。
 * 行数收得比改造前少一档，链路段才吃得到高度（页面锁一屏）。
 */
const HEAT_ROWS = 3;
const LOCK_ROWS = 2;
const CANDIDATE_ROWS = 2;
const METRIC_ROWS = 3;

// ── 渠道热力 ────────────────────────────────────────────────

/** 此刻有动静的渠道：处理中 / 暂停 / 换号锁 / 渠道退避，任一命中才上榜 */
const heatRows = computed(() => {
    const rows = props.status?.channels ?? [];
    return rows
        .filter(channel => Number(channel.inFlight) > 0
            || (channel.cooldowns ?? []).length > 0
            || channel.switchLocked === true
            || channel.channelCooling === true)
        .sort((left, right) => {
            const leftWeight = (Number(left.inFlight) || 0) + (left.channelCooling ? 5 : 0);
            const rightWeight = (Number(right.inFlight) || 0) + (right.channelCooling ? 5 : 0);
            if (leftWeight !== rightWeight) {
                return rightWeight - leftWeight;
            }
            return String(left.provider).localeCompare(String(right.provider), 'zh');
        });
});

/**
 * 没渠道在干活时上榜的「最近服务过」渠道（按 lastServedAt 倒序）。
 * 空转时不再写一句「此刻没有渠道在干活」占满整卡 —— 那张卡是这一排最显眼的位置，
 * 给空白太浪费；改摆最近服务过的渠道，一眼能看出这套链路平时是谁在接活。
 */
const idleRecentRows = computed(() => {
    const rows = props.status?.channels ?? [];
    return rows
        .filter(channel => Number(channel.lastServedAt) > 0)
        .sort((left, right) => (Number(right.lastServedAt) || 0) - (Number(left.lastServedAt) || 0))
        .slice(0, HEAT_ROWS)
        .map(channel => ({
            provider: channel.provider,
            label: providerLabel(channel.provider ?? '', { withAccess: false }),
            shortLabel: shortProviderOf(channel.provider),
            accountName: channel.activeAccountName ? maskAccountName(channel.activeAccountName) : '',
            inFlight: 0,
            channelCooling: false,
            switchLocked: false,
            /** 最近服务时刻（读一次 updatedAt 让「N 分钟前」跟着轮询走） */
            servedAgo: agoText(channel.lastServedAt)
        }));
});

const totalChannels = computed(() => (props.status?.channels ?? []).length);
const idleChannels = computed(() => Math.max(0, totalChannels.value - heatRows.value.length));
const heatShown = computed(() => heatRows.value.slice(0, HEAT_ROWS));

/** 处理中合计（卡头写「处理中 0 · 空闲 26」） */
const inflightTotal = computed(() => {
    const rows = props.status?.channels ?? [];
    return rows.reduce((sum, channel) => sum + (Number(channel.inFlight) || 0), 0);
});

/** 渠道热力异常：有渠道在退避 */
const heatAlert = computed(() => heatRows.value.some(channel => channel.channelCooling === true));

/**
 * 相对时间：刚刚 / N 分钟前 / N 小时前。
 * 读一次 updatedAt 让它成为响应式依赖，否则倒计时不跟着 5 秒轮询重算。
 */
function agoText(ts) {
    void props.updatedAt;
    const at = Number(ts);
    if (!Number.isFinite(at) || at <= 0) {
        return '';
    }
    const diff = Date.now() - at;
    if (diff < 60000) {
        return '刚刚';
    }
    const minutes = Math.floor(diff / 60000);
    if (minutes < 60) {
        return `${minutes} 分钟前`;
    }
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
        return `${hours} 小时前`;
    }
    return `${Math.floor(hours / 24)} 天前`;
}

// ── 惩罚与冷却 ──────────────────────────────────────────────

const lockGroups = computed(() => {
    const map = new Map();
    for (const lock of props.locks) {
        const def = lockTypeOf(lock.type);
        const bucket = map.get(def.key) ?? { key: def.key, label: def.label, tone: def.tone, hint: def.hint, count: 0 };
        bucket.count += 1;
        map.set(def.key, bucket);
    }
    return [...map.values()].sort((left, right) => right.count - left.count);
});

/**
 * 锁明细：读一次 updatedAt 让它成为依赖，倒计时才会随轮询走。
 * 「渠道 / 账号」与「模型」拆成两段：原来三段挤一行，账号必被截成 `hu997543…`，
 * 脱敏后看不出是谁，等于白脱。
 */
const lockRows = computed(() => {
    void props.updatedAt;
    const now = Date.now();
    return props.locks.slice(0, LOCK_ROWS).map(lock => {
        const def = lockTypeOf(lock.type);
        const until = Number(lock.until);
        let remain = '—';
        if (Number.isFinite(until) && until > 0) {
            remain = until > now ? fmtDuration(until - now) : '已到期';
        }
        const channel = providerLabel(lock.provider ?? '', { withAccess: false });
        const account = lock.accountName ? maskAccountName(lock.accountName) : '';
        return {
            key: `${lock.type}-${lock.provider}-${lock.accountId ?? ''}-${lock.model ?? ''}`,
            type: def.label,
            tone: def.tone,
            /** 渠道 / 账号：一行，账号有就带上 */
            subject: account ? `${channel} / ${account}` : channel,
            model: String(lock.model ?? ''),
            reason: String(lock.reason ?? ''),
            remain
        };
    });
});

const lockTotal = computed(() => props.locks.length);

/** 惩罚异常：只有「真挡住服务」的类型（danger 档）才亮红点；
 *  换号锁 / 条目排除这类常在的软锁不算异常，否则红点永远亮着，等于没告警。 */
const lockAlert = computed(() => lockGroups.value.some(group => group.tone === 'danger'));

// ── 选路决策 ────────────────────────────────────────────────

/** 最近一次换号的决策快照：换号流水是「新 → 旧」，取第一条 */
const lastDecision = computed(() => {
    const event = props.switches[0];
    if (!event || !event.decision) {
        return null;
    }
    return event;
});

/** 决策头行：换到哪个渠道的哪个模型 + 为什么换 */
const decisionHead = computed(() => {
    const event = lastDecision.value;
    if (!event) {
        return null;
    }
    const text = String(event?.reasonText ?? '').trim();
    return {
        channel: providerLabel(event.provider ?? '', { withAccess: false }),
        provider: String(event.provider ?? ''),
        model: String(event.toModel ?? ''),
        reason: text || describeReason(String(event?.reason ?? '')),
        // attempt 是 0 起的尝试序号，页面上按「第几次」说
        attempt: (Number(event.attempt) || 0) + 1
    };
});

/** 候选对比：快照里取前几名，给顺位 / 实测健康分 / 成本 */
const decisionCandidates = computed(() => {
    const list = lastDecision.value?.decision?.candidates ?? [];
    return list.slice(0, CANDIDATE_ROWS).map(item => ({
        provider: item.provider,
        label: shortProviderOf(item.provider),
        model: String(item.model ?? ''),
        tier: item.tier === null || item.tier === undefined ? '—' : item.tier,
        observed: item.observed === null || item.observed === undefined ? '—' : item.observed,
        cost: item.cost === null || item.cost === undefined ? '未定价' : `${item.cost}`,
        picked: item.picked === true
    }));
});

/** 被排除的渠道按原因合并，取条数最多的两条 */
const decisionRejects = computed(() => {
    const rejected = lastDecision.value?.decision?.rejected ?? [];
    const map = new Map();
    for (const item of rejected) {
        const code = String(item?.reason ?? 'unknown');
        const bucket = map.get(code) ?? { code, text: describeReason(code), count: 0 };
        bucket.count += 1;
        map.set(code, bucket);
    }
    return [...map.values()].sort((left, right) => right.count - left.count).slice(0, 2);
});

/** 选路不算异常：每次换号都会有被排除的条目（正常竞争），
 *  只有当「一个候选都没有」时才说明渠道全挂，才亮红点。 */
const decisionAlert = computed(() => {
    if (!decisionHead.value) {
        return false;
    }
    return decisionCandidates.value.length === 0;
});

// ── 实测表现 ────────────────────────────────────────────────

/**
 * 最差的几条「渠道 × 模型」：按成功率升序，成功率相同看首字。
 * 快照里没有健康分本体（后端按半衰期窗口算），这里只摆原始读数。
 */
/**
 * 实测表现：按**样本量降序**取前几条，不再只挑最差。
 *
 * 原来只挑成功率最低的 2 条，结果是 5 个样本的 codearts 长期霸占这块卡，
 * 一眼看过去像「全都挂了」，而真正在扛流量的 trae-cn（1200+ 样本、100%）根本不上榜。
 * 样本量大的才代表这套链路的真实表现，成功率作为附加信息带上。
 */
const metricRows = computed(() => {
    const entries = props.metrics?.entries ?? [];
    const list = entries
        .filter(item => Number(item.samples) > 0)
        .sort((left, right) => (Number(right.samples) || 0) - (Number(left.samples) || 0));
    return list.slice(0, METRIC_ROWS).map(item => {
        const fail429 = Number(item.fail429) || 0;
        const fail403 = Number(item.fail403) || 0;
        const fail5xx = Number(item.fail5xx) || 0;
        // 主要失败来源：三类占比里最大的那个（都不到 1% 就不写，避免噪声）
        let mainFail = '';
        const top = Math.max(fail429, fail403, fail5xx);
        if (top >= 0.01) {
            if (top === fail429) {
                mainFail = `429 ${Math.round(fail429 * 100)}%`;
            } else if (top === fail403) {
                mainFail = `403 ${Math.round(fail403 * 100)}%`;
            } else {
                mainFail = `5xx ${Math.round(fail5xx * 100)}%`;
            }
        }
        const rateValue = item.successRate === null ? null : Number(item.successRate);
        return {
            key: `${item.provider}-${item.model}`,
            label: shortProviderOf(item.provider),
            model: String(item.model ?? ''),
            samples: fmtInt(item.samples),
            rate: rateValue === null ? '—' : `${Math.round(rateValue * 100)}%`,
            rateValue,
            ttft: item.ttftMs === null ? '—' : fmtMs(item.ttftMs),
            mainFail
        };
    });
});

/** 实测头行：全局中位首字 + 条目数 */
const metricHead = computed(() => {
    const info = props.metrics?.info;
    if (!info) {
        return null;
    }
    return {
        medianTtft: info.medianTtftMs === null || info.medianTtftMs === undefined ? '—' : fmtMs(info.medianTtftMs),
        entries: Number(info.entries) || 0,
        error: String(info.lastError ?? '')
    };
});

/** 上榜条目里的最低成功率（决定要不要亮红点） */
const worstRate = computed(() => {
    const rows = metricRows.value.filter(item => item.rateValue !== null);
    if (rows.length === 0) {
        return null;
    }
    return Math.round(Math.min(...rows.map(item => item.rateValue)) * 100);
});

/** 实测异常：最差成功率低于 90% */
const metricAlert = computed(() => worstRate.value !== null && worstRate.value < 90);

// ── 收起态胶囊 ──────────────────────────────────────────────

/** 任一块有异常：整段左侧竖条转红（块头另有单块红点） */
const anyAlert = computed(() => heatAlert.value || lockAlert.value || decisionAlert.value || metricAlert.value);
</script>

<template>
    <section class="ro-diag" :class="{ 'has-alert': anyAlert }">
        <div class="ro-diag-body">
            <!-- 渠道热力：有流量列在跑的，没流量列最近服务过的 -->
            <div class="ro-diag-card">
                <div class="ro-diag-card-head">
                    <i v-if="heatAlert" class="ro-diag-flag"></i>
                    <span>渠道热力</span>
                    <span class="ro-diag-card-note">处理中 {{ fmtInt(inflightTotal) }} · 空闲 {{ fmtInt(idleChannels) }}</span>
                    <a class="ro-diag-link" href="#route/live" title="实时状态">→</a>
                </div>
                <ul class="ro-diag-list">
                    <template v-if="heatShown.length > 0">
                        <li v-for="channel in heatShown" :key="channel.provider">
                            <ProviderLogo :provider="channel.provider" :label="providerLabel(channel.provider, { withAccess: false })" :size="12" :radius="3" />
                            <span class="ro-diag-name" :title="channel.provider">{{ shortProviderOf(channel.provider) }}</span>
                            <span class="ro-diag-mono">{{ channel.activeAccountName ? maskAccountName(channel.activeAccountName) : '—' }}</span>
                            <b v-if="channel.inFlight > 0" class="ro-diag-num">{{ fmtInt(channel.inFlight) }}</b>
                            <span v-if="channel.channelCooling" class="ro-diag-bad">退避</span>
                            <span v-else-if="channel.switchLocked" class="ro-diag-soft">锁着</span>
                        </li>
                    </template>
                    <template v-else-if="idleRecentRows.length > 0">
                        <li v-for="row in idleRecentRows" :key="row.provider" class="is-idle">
                            <ProviderLogo :provider="row.provider" :label="row.label" :size="12" :radius="3" />
                            <span class="ro-diag-name" :title="row.provider">{{ row.shortLabel }}</span>
                            <span class="ro-diag-mono">{{ row.accountName || '—' }}</span>
                            <span class="ro-diag-soft">{{ row.servedAgo }}</span>
                        </li>
                    </template>
                    <li v-else class="ro-diag-empty">还没有渠道服务过请求</li>
                </ul>
            </div>

            <!-- 惩罚与冷却：类型 / 渠道·账号 / 剩余，账号独占一行不截断 -->
            <div class="ro-diag-card">
                <div class="ro-diag-card-head">
                    <i v-if="lockAlert" class="ro-diag-flag"></i>
                    <span>惩罚与冷却</span>
                    <span class="ro-diag-card-note">{{ fmtInt(lockTotal) }} 条</span>
                    <a class="ro-diag-link" href="#route/locks" title="锁与冷却">→</a>
                </div>
                <ul class="ro-diag-list">
                    <li v-for="row in lockRows" :key="row.key" :title="row.reason" class="is-lock">
                        <span class="ro-diag-bar" :class="`tone-${row.tone}`"></span>
                        <div class="ro-diag-lock-body">
                            <div class="ro-diag-lock-top">
                                <span class="ro-diag-name" :class="`tone-${row.tone}`">{{ row.type }}</span>
                                <span class="ro-diag-soft">{{ row.remain }}</span>
                            </div>
                            <span class="ro-diag-lock-sub">
                                {{ row.subject }}<template v-if="row.model"> · {{ row.model }}</template>
                            </span>
                        </div>
                    </li>
                    <li v-if="lockRows.length === 0" class="ro-diag-empty">此刻没有被罚的号或渠道</li>
                </ul>
            </div>

            <!-- 选路决策：候选带表头，数字带单位 -->
            <div class="ro-diag-card">
                <div class="ro-diag-card-head">
                    <i v-if="decisionAlert" class="ro-diag-flag"></i>
                    <span>选路决策</span>
                    <span class="ro-diag-card-note">{{ decisionHead ? `第 ${decisionHead.attempt} 次尝试` : '今天没换号' }}</span>
                    <a class="ro-diag-link" href="#route/switchlog" title="换号监控">→</a>
                </div>
                <template v-if="decisionHead">
                    <div class="ro-diag-lead">
                        <span class="ro-diag-lead-name">{{ decisionHead.channel }}</span>
                        <span class="ro-diag-lead-model" :title="decisionHead.model">{{ decisionHead.model || '—' }}</span>
                        <span class="ro-diag-lead-reason" :title="decisionHead.reason">{{ decisionHead.reason }}</span>
                    </div>
                    <div class="ro-diag-table">
                        <div class="ro-diag-table-head">
                            <span>渠道</span>
                            <span>模型</span>
                            <span class="is-num">健康分</span>
                            <span class="is-num">成本</span>
                        </div>
                        <div
                            v-for="item in decisionCandidates"
                            :key="`${item.provider}-${item.model}`"
                            class="ro-diag-table-row"
                            :class="{ 'is-picked': item.picked }"
                        >
                            <span class="ro-diag-name">{{ item.label }}</span>
                            <span class="ro-diag-mono">{{ item.model }}</span>
                            <b class="ro-diag-num">{{ item.observed }}</b>
                            <span class="ro-diag-soft">{{ item.cost }}</span>
                        </div>
                    </div>
                    <div v-if="decisionRejects.length > 0" class="ro-diag-rejects">
                        没进候选：<span v-for="item in decisionRejects" :key="item.code" :title="item.text">{{ item.text }} {{ item.count }}</span>
                    </div>
                </template>
                <div v-else class="ro-diag-empty">今天还没换过号</div>
            </div>

            <!-- 实测表现：按样本量降序（谁在扛流量看谁），成功率低的转红 -->
            <div class="ro-diag-card">
                <div class="ro-diag-card-head">
                    <i v-if="metricAlert" class="ro-diag-flag"></i>
                    <span>实测表现</span>
                    <span class="ro-diag-card-note">{{ metricHead ? `${metricHead.entries} 条 · 中位首字 ${metricHead.medianTtft}` : '读数没到' }}</span>
                    <a class="ro-diag-link" href="#route/ranking" title="调度排名">→</a>
                </div>
                <ul class="ro-diag-list">
                    <li v-for="row in metricRows" :key="row.key" class="is-metric">
                        <div class="ro-diag-metric-body">
                            <div class="ro-diag-metric-top">
                                <span class="ro-diag-name">{{ row.label }}</span>
                                <b class="ro-diag-num" :class="{ 'is-danger': row.rateValue !== null && row.rateValue < 0.9 }">{{ row.rate }}</b>
                            </div>
                            <div class="ro-diag-metric-sub">
                                <span class="ro-diag-mono" :title="row.model">{{ row.model }}</span>
                                <span class="ro-diag-soft">{{ row.samples }} 样本<template v-if="row.mainFail"> · {{ row.mainFail }}</template></span>
                            </div>
                        </div>
                    </li>
                    <li v-if="metricRows.length === 0" class="ro-diag-empty">
                        {{ metricHead?.error ? `实测没读到：${metricHead.error}` : '还没有实测样本' }}
                    </li>
                </ul>
            </div>
        </div>
    </section>
</template>

<style scoped>
.ro-diag {
    display: flex;
    flex-direction: column;
    min-width: 0;
    height: 100%;
}

/* 四块一行均分：每块一张白卡 */
.ro-diag-body {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 12px;
    padding: 0;
    height: 100%;
}

.ro-diag-card {
    display: flex;
    flex-direction: column;
    gap: 7px;
    min-width: 0;
    padding: 14px 16px 12px;
    border-radius: 16px;
    background: var(--ro-panel);
    box-shadow: var(--ro-card-shadow);
    overflow: hidden;
}

.ro-diag-card-head {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 14px;
    font-weight: 700;
    color: var(--ro-text);
    white-space: nowrap;
}

.ro-diag-flag {
    flex: 0 0 auto;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--ro-danger);
}

.ro-diag-card-note {
    font-size: 10.5px;
    font-weight: 500;
    color: var(--ro-faint);
    white-space: nowrap;
}

/* 卡头右侧的入口：弱化成一个小箭头，不再用文字链抢注意力 */
.ro-diag-link {
    flex: 0 0 auto;
    margin-left: auto;
    width: 16px;
    height: 16px;
    border-radius: 5px;
    color: var(--ro-faint);
    font-size: 11px;
    font-weight: 600;
    line-height: 16px;
    text-align: center;
    text-decoration: none;
    transition: background-color 0.14s var(--vr-ease), color 0.14s var(--vr-ease);
}

.ro-diag-link:hover {
    background: var(--ro-brand-soft);
    color: var(--ro-brand);
}

/* 紧凑列表：一行一条，名称 / 明细 / 读数三段对齐 */
.ro-diag-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.ro-diag-list li {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    padding: 3px 5px;
    border-radius: 6px;
    font-size: 11.5px;
    color: var(--ro-text-soft);
    transition: background-color 0.14s var(--vr-ease);
}

.ro-diag-list li:hover {
    background: #f7f9fd;
}

/* 空闲渠道行：整行压淡，与「正在跑」的行区分开 */
.ro-diag-list li.is-idle {
    opacity: 0.72;
}

/* 惩罚行：左侧一道色条 + 两行正文（类型/剩余 在上，渠道·账号 在下） */
.ro-diag-list li.is-lock {
    align-items: stretch;
    gap: 7px;
    padding: 4px 5px;
}

.ro-diag-bar {
    flex: 0 0 auto;
    width: 3px;
    border-radius: 99px;
    background: var(--ro-faint);
}

.ro-diag-bar.tone-danger {
    background: var(--ro-danger);
}

.ro-diag-bar.tone-warn {
    background: var(--ro-warn);
}

.ro-diag-bar.tone-info {
    background: var(--ro-info);
}

.ro-diag-lock-body {
    display: flex;
    flex-direction: column;
    gap: 0;
    min-width: 0;
    flex: 1 1 auto;
}

.ro-diag-lock-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
}

/* 渠道 · 账号 · 模型：一行放不下就整段省略（卡只有 308px，硬塞三段必截成谜语） */
.ro-diag-lock-sub {
    overflow: hidden;
    min-width: 0;
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--ro-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-diag-list li.is-picked {
    color: var(--ro-brand);
    font-weight: 600;
    background: var(--ro-brand-soft);
}

/* 候选对比表：表头 + 行，四列对齐（原来没有表头，两个裸数字看不出是什么）。
   渠道列给够宽度（卡只有 308px，太窄会把 autoclaw 截成 Au…），模型列可省略号。 */
.ro-diag-table {
    display: flex;
    flex-direction: column;
    min-width: 0;
}

.ro-diag-table-head,
.ro-diag-table-row {
    display: grid;
    grid-template-columns: minmax(0, 1.35fr) minmax(0, 1.15fr) 44px 44px;
    align-items: center;
    gap: 5px;
    min-width: 0;
    padding: 2px 4px;
    font-size: 11px;
}

.ro-diag-table-head {
    color: var(--ro-faint);
    font-size: 9.5px;
    border-bottom: 1px solid #f1f3f8;
    padding-bottom: 3px;
}

.ro-diag-table-head .is-num {
    text-align: right;
}

.ro-diag-table-row {
    border-radius: 6px;
    color: var(--ro-text-soft);
}

.ro-diag-table-row:hover {
    background: #f7f9fd;
}

.ro-diag-table-row.is-picked {
    color: var(--ro-brand);
    font-weight: 600;
    background: var(--ro-brand-soft);
}

/* 表格行里的读数右对齐 */
.ro-diag-table-row .ro-diag-num {
    margin-left: 0;
    text-align: right;
}

.ro-diag-table-row .ro-diag-soft {
    text-align: right;
}

/* 表格行内解除列表版的宽度限制：列宽由 grid 定，再套 max-width: 42% 会二次压窄 */
.ro-diag-table-row .ro-diag-name {
    max-width: none;
}

.ro-diag-table-row .ro-diag-mono {
    flex: none;
}

.ro-diag-name {
    flex: 0 0 auto;
    max-width: 42%;
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-diag-mono {
    overflow: hidden;
    flex: 1 1 auto;
    min-width: 0;
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--ro-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

.ro-diag-num {
    flex: 0 0 auto;
    margin-left: auto;
    font-family: var(--font-mono);
    font-size: 12px;
    font-weight: 650;
    color: var(--ro-text);
    font-variant-numeric: tabular-nums;
}

.ro-diag-num.is-danger {
    color: var(--ro-danger);
}

.ro-diag-soft {
    flex: 0 0 auto;
    font-size: 10.5px;
    color: var(--ro-faint);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

.ro-diag-bad {
    flex: 0 0 auto;
    margin-left: auto;
    padding: 1px 6px;
    border-radius: 99px;
    background: var(--ro-danger-soft);
    color: var(--ro-danger);
    font-size: 10px;
    font-weight: 600;
}

.ro-diag-empty {
    padding: 6px 4px;
    font-size: 11px;
    color: var(--ro-faint);
}

.tone-danger {
    color: var(--ro-danger);
}

.tone-warn {
    color: var(--ro-warn);
}

.tone-info {
    color: var(--ro-info);
}

.tone-muted {
    color: var(--ro-muted);
}

/* 实测行：渠道 + 成功率 在上，模型 + 样本 在下（一行塞四段在 308px 卡里必截断） */
.ro-diag-list li.is-metric {
    align-items: stretch;
    padding: 3px 5px;
}

.ro-diag-metric-body {
    display: flex;
    flex-direction: column;
    gap: 0;
    min-width: 0;
    flex: 1 1 auto;
}

.ro-diag-metric-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
}

.ro-diag-metric-top .ro-diag-num {
    margin-left: 0;
}

.ro-diag-metric-sub {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
}

.ro-diag-metric-sub .ro-diag-mono {
    flex: 1 1 auto;
}

.ro-diag-metric-sub .ro-diag-soft {
    flex: 0 0 auto;
}

/* 决策头行：浅品牌底一行（渠道 + 模型 + 原因），不换行 */
.ro-diag-lead {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    padding: 4px 8px;
    border-radius: 6px;
    background: var(--ro-brand-soft);
    font-size: 11.5px;
}

.ro-diag-lead-name {
    flex: 0 0 auto;
    font-weight: 700;
    color: var(--ro-brand-strong);
}

.ro-diag-lead-model {
    overflow: hidden;
    flex: 0 1 auto;
    min-width: 0;
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--ro-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-diag-lead-reason {
    overflow: hidden;
    flex: 1 1 auto;
    min-width: 0;
    color: var(--ro-warn);
    font-size: 10.5px;
    text-align: right;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ro-diag-rejects {
    font-size: 10.5px;
    color: var(--ro-faint);
}

.ro-diag-rejects span {
    margin-left: 5px;
    color: var(--ro-muted);
}

/* 窄屏：四块改 2×2，更窄单列 */
@media (max-width: 1440px) {
    .ro-diag-body {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}

@media (max-width: 900px) {
    .ro-diag-body {
        grid-template-columns: minmax(0, 1fr);
    }
}
</style>
