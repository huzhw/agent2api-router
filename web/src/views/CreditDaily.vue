<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput, NSelect } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import Icon from '../components/Icon.vue';
import { fetchCreditDaily, refreshCreditDaily } from '../api.js';
import { fmtClock } from '../format.js';
import { maskAccount, maskAccountName } from '../mask.js';

/**
 * 每日积分页：每个号每天多了多少积分、其中多少是签到得的。
 *
 * ── 页面回答两件事 ───────────────────────────────────────────────
 * ① 「今天一共多了多少积分」→ 上半区：按天汇总（每天一格，按单位分列）；
 * ② 「是哪个号多的、签到得了多少」→ 下半区：逐号明细表。
 * 中间是「按天 × 渠道」矩阵：横轴是渠道、纵轴是日期，一格一个数。
 *
 * ── 口径（判据在 shared/creditDaily.js，后端与前端同一份）────────────
 * - 「当日新增」= 余额涨的那部分，含签到 / 赠送 / 充值，**不等于**签到所得；
 * - 档位 `curve` = 余额上涨累计（主口径）；`settled` = 曲线为 0 时用网关结算值；
 *   `fixed` = 跟 Trae 一致（Trae CN · Magpie 无余额采样，当天签到成功时取 Trae 当天的值）；
 * - 算不出（缺采样）写「—」，绝不拿 0 冒充「今天没涨」；
 * - 单位不跨渠道相加：积分 / credits / 魔粒各算各的，页面上分开列。
 *
 * ── 已知的数据源限制（页头写明，别让人对不上账）────────────────────
 * 多钱包渠道（如 modelscope 的每日 / 每月 / 长期积分）里，网关的余额采样只覆盖
 * 一个钱包，那天另一个钱包刷的额度曲线看不见 —— 这类渠道的「当日新增」会偏小。
 *
 * 数据源是 Router 自己的台账表（router_credit_daily），只读；后台每 10 分钟补一次
 * 今天、每天 04:20 结算昨天，页面每 60 秒拉一次。
 */
const REFRESH_MS = 60 * 1000;
/** 每页逐号明细行数 */
const PAGE_SIZE = 20;

const loading = ref(false);
const refreshing = ref(false);
const error = ref('');
const notice = ref('');
const payload = ref(null);
const updatedAt = ref(0);
/** 关键词：搜账号名 / 渠道 */
const keyword = ref('');
/** 渠道筛选（空 = 全部） */
const providerFilter = ref('');
/** 明细页码 */
const page = ref(1);
let timer = null;
let requestSeq = 0;

/** 台账读数（接口原样） */
const days = computed(() => {
    const list = payload.value?.days;
    return Array.isArray(list) ? list : [];
});

/** 按天 × 渠道矩阵 */
const cells = computed(() => {
    const list = payload.value?.cells;
    return Array.isArray(list) ? list : [];
});

/** 逐号明细 */
const rows = computed(() => {
    const list = payload.value?.rows;
    return Array.isArray(list) ? list : [];
});

/** 明细里出现过的渠道清单（按出现次数倒序） */
const providerOptions = computed(() => {
    const seen = new Map();
    for (const row of rows.value) {
        const id = String(row?.provider ?? '');
        if (!id) {
            continue;
        }
        seen.set(id, (seen.get(id) ?? 0) + 1);
    }
    const list = [...seen.entries()]
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .map(([value]) => ({ value, label: value }));
    return [{ value: '', label: `全部渠道（${seen.size}）` }, ...list];
});

/** 明细过滤：渠道 + 关键词（账号名 / 渠道 / 账号 id） */
const filteredRows = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    const provider = providerFilter.value;
    return rows.value.filter(row => {
        if (provider) {
            if (String(row?.provider ?? '') !== provider) {
                return false;
            }
        }
        if (!kw) {
            return true;
        }
        const haystack = `${row?.provider ?? ''} ${row?.account_name ?? ''} ${row?.account_id ?? ''}`;
        return haystack.toLowerCase().includes(kw);
    });
});

/** 当前页的逐号明细 */
const pagedRows = computed(() => {
    const maxPage = Math.max(1, Math.ceil(filteredRows.value.length / PAGE_SIZE));
    if (page.value > maxPage) {
        page.value = maxPage;
    }
    const start = (page.value - 1) * PAGE_SIZE;
    return filteredRows.value.slice(start, start + PAGE_SIZE);
});

/** 台账状态（后端最近一次采集结果） */
const status = computed(() => payload.value?.status ?? null);

/**
 * 精确数值：积分 / 额度一律显示到个位 —— 不折万 / 亿、不加单位、不加千分位。
 * 读不到（null）写「—」。
 */
function fmtExact(value) {
    if (value === null || value === undefined) {
        return '—';
    }
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return '—';
    }
    return String(Math.round(number * 100) / 100);
}

/**
 * 档位文案：曲线口径是主口径；结算口径是补位（余额被刷回固定值时用）；
 * `fixed` 是 trae-cn 的值转借（跟 Trae 当天一致，不冒充实测曲线）。
 */
function kindText(kind) {
    if (kind === 'curve') {
        return '余额曲线';
    }
    if (kind === 'settled') {
        return '网关结算';
    }
    if (kind === 'fixed') {
        return '跟 Trae 一致';
    }
    return '—';
}

/**
 * 「当日新增」格子的文案与悬浮说明。
 *
 * @param {object} row 台账行
 * @returns {{text: string, title: string}} 文案 + 悬浮说明
 */
function addedCell(row) {
    const added = row?.added;
    if (added === null || added === undefined) {
        return {
            text: '—',
            title: '这天算不出新增（网关余额采样缺数据）；不是「今天没涨」'
        };
    }
    const unit = String(row?.unit ?? '积分');
    const kind = kindText(row?.added_kind);
    const parts = [`当日新增 ${fmtExact(added)} ${unit}（${kind}）`];
    if (row?.checkin_credit !== null && row?.checkin_credit !== undefined) {
        parts.push(`其中签到所得 ${fmtExact(row.checkin_credit)} ${unit}`);
    }
    if (row?.streak !== null && row?.streak !== undefined) {
        parts.push(`连签 ${row.streak} 天`);
    }
    if (row?.balance_end !== null && row?.balance_end !== undefined) {
        parts.push(`当日末次余额 ${fmtExact(row.balance_end)} ${unit}`);
    }
    if (row?.used !== null && row?.used !== undefined) {
        parts.push(`当日已用 ${fmtExact(row.used)} ${unit}`);
    }
    if (row?.checkin_source === 'receipt') {
        parts.push('签到所得来自回执原文解析（网关结构化字段缺失）');
    }
    if (row?.added_kind === 'fixed') {
        parts.push('Trae CN · Magpie 不写余额采样，当日新增跟 Trae 当天一致（值转借）');
    }
    return { text: `${fmtExact(added)} ${unit}`, title: parts.join('\n') };
}

/**
 * 按天汇总格的文案：一天可能有好几个单位，分开列、不相加。
 *
 * @param {object} day 按天汇总行
 * @returns {{text: string, title: string}} 文案 + 悬浮说明
 */
function dayCell(day) {
    const units = Array.isArray(day?.units) ? day.units : [];
    if (units.length === 0) {
        return { text: '—', title: '这天没有可统计的新增' };
    }
    const text = units
        .map(item => `${fmtExact(item.amount)} ${item.unit}`)
        .join(' / ');
    return {
        text,
        title: `${day.stat_date}：${units.length} 个单位合计（单位不同不相加）\n`
            + `涉及 ${day.accounts} 个号 · ${day.providers} 个渠道`
    };
}

/**
 * 签到所得格：读不到写「—」。
 *
 * @param {object} row 台账行
 * @returns {{text: string, title: string}} 文案 + 悬浮说明
 */
function checkinCell(row) {
    const credit = row?.checkin_credit;
    if (credit === null || credit === undefined) {
        return {
            text: '—',
            title: '这天没读到签到所得（网关结构化字段缺失，且回执原文没写数量）'
        };
    }
    const unit = String(row?.unit ?? '积分');
    const parts = [`签到所得 ${fmtExact(credit)} ${unit}`];
    if (row?.streak !== null && row?.streak !== undefined) {
        parts.push(`连签 ${row.streak} 天`);
    }
    if (row?.checkin_source === 'receipt') {
        parts.push('来源：回执原文解析');
    }
    return { text: `${fmtExact(credit)} ${unit}`, title: parts.join('\n') };
}

/**
 * 渠道显示名：优先用 registry 的渠道标签，退回渠道 id。
 *
 * @param {string} provider 渠道 id
 * @returns {string} 显示名
 */
function providerLabel(provider) {
    const id = String(provider ?? '');
    if (!id) {
        return '未知渠道';
    }
    return id;
}

/**
 * 拉一次台账读数。
 */
async function pull() {
    const seq = requestSeq + 1;
    requestSeq = seq;
    loading.value = true;
    try {
        const data = await fetchCreditDaily(30);
        if (seq !== requestSeq) {
            return;
        }
        payload.value = data;
        updatedAt.value = Date.now();
        error.value = '';
    } catch (e) {
        if (seq !== requestSeq) {
            return;
        }
        error.value = `接口请求失败：${e?.message || String(e)}`;
    } finally {
        if (seq === requestSeq) {
            loading.value = false;
        }
    }
}

/**
 * 手动重算：让后端现采一轮网关采样并落库。
 */
async function recalc() {
    refreshing.value = true;
    notice.value = '';
    try {
        const result = await refreshCreditDaily();
        if (result?.ok) {
            notice.value = `已重算，落库 ${result.rows} 行`;
        } else {
            notice.value = `重算失败：${result?.error || '未知原因'}`;
        }
        await pull();
    } catch (e) {
        notice.value = `重算失败：${e?.message || String(e)}`;
    } finally {
        refreshing.value = false;
    }
}

onMounted(() => {
    pull();
    timer = setInterval(() => pull(), REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});
</script>

<template>
    <div class="cd-page">
        <section class="cd-panel">
            <div class="cd-head">
                <div class="cd-head-left">
                    <span class="cd-head-icon"><Icon name="stack" /></span>
                    <span class="cd-title">每日积分</span>
                    <span class="cd-sub">
                        每个号每天多了多少积分、其中多少是签到得的 ·
                        单位不同不相加 · 算不出写「—」
                    </span>
                </div>
                <div class="cd-head-actions">
                    <span class="cd-refresh">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                    <button class="btn small" :disabled="refreshing" title="现采一轮网关余额采样并落库" @click="recalc">
                        {{ refreshing ? '重算中…' : '重算' }}
                    </button>
                </div>
            </div>

            <!-- 口径说明：这一条不能省 —— 「当日新增」不等于「签到所得」 -->
            <div class="cd-notes">
                <span class="cd-note-title">口径</span>
                <ul>
                    <li>「当日新增」= 余额涨的那部分，含签到 / 赠送 / 充值，<b>不等于</b>签到所得；两者分开列。</li>
                    <li>档位「余额曲线」= 按余额采样累计上涨（主口径）；「网关结算」= 曲线为 0 时用网关的当日已用补；「跟 Trae 一致」= Trae CN · Magpie 无余额采样，当天签到成功时取 Trae 当天的值。</li>
                    <li>多钱包渠道（如 ModelScope 的每日 / 每月 / 长期积分）里网关采样只覆盖一个钱包，这类渠道的当日新增会偏小。</li>
                    <li>数据源是 Router 自己的台账表（只读网关采样后落的）；后台每 10 分钟补今天、每天 04:20 结算昨天。</li>
                </ul>
            </div>

            <div v-if="notice" class="cd-notice">{{ notice }}</div>
            <div v-if="error" class="cd-error">{{ error }}</div>
            <div v-if="status && status.ok === false && status.error" class="cd-error">
                后台采集出错：{{ status.error }}
            </div>

            <!-- 上半区：按天汇总 -->
            <div class="cd-section">
                <div class="cd-section-head">
                    <span class="cd-section-title">按天汇总</span>
                    <span class="cd-section-sub">近 30 天 · 每格按单位分列</span>
                </div>
                <div v-if="days.length === 0" class="cd-empty">
                    还没有台账数据（后台每 10 分钟补一次今天，首次可能要等一会儿）
                </div>
                <div v-else class="cd-day-grid">
                    <div v-for="day in days" :key="day.stat_date" class="cd-day-cell">
                        <div class="cd-day-date">{{ day.stat_date }}</div>
                        <div class="cd-day-value" :title="dayCell(day).title">{{ dayCell(day).text }}</div>
                        <div class="cd-day-sub">{{ day.accounts }} 个号 · {{ day.providers }} 个渠道</div>
                    </div>
                </div>
            </div>

            <!-- 中半区：按天 × 渠道 -->
            <div class="cd-section">
                <div class="cd-section-head">
                    <span class="cd-section-title">按天 × 渠道</span>
                    <span class="cd-section-sub">同一格里单位不同就分列显示</span>
                </div>
                <div v-if="cells.length === 0" class="cd-empty">还没有台账数据</div>
                <div v-else class="cd-cell-grid">
                    <div v-for="cell in cells" :key="`${cell.stat_date}|${cell.provider}`" class="cd-matrix-cell">
                        <div class="cd-matrix-date">{{ cell.stat_date }}</div>
                        <div class="cd-matrix-provider">
                            <ProviderLogo :provider="cell.provider" :label="providerLabel(cell.provider)" :size="16" :radius="4" />
                            <span class="cd-ellipsis">{{ providerLabel(cell.provider) }}</span>
                        </div>
                        <div class="cd-matrix-value">
                            <span
                                v-for="item in cell.units"
                                :key="item.unit"
                                class="cd-matrix-unit"
                            >{{ fmtExact(item.amount) }} {{ item.unit }}</span>
                        </div>
                        <div class="cd-matrix-sub">{{ cell.accounts }} 个号</div>
                    </div>
                </div>
            </div>

            <!-- 下半区：逐号明细 -->
            <div class="cd-section">
                <div class="cd-section-head">
                    <span class="cd-section-title">逐号明细</span>
                    <span class="cd-section-sub">{{ filteredRows.length }} 行</span>
                </div>
                <div class="cd-toolbar">
                    <n-select
                        v-model:value="providerFilter"
                        :options="providerOptions"
                        size="small"
                        class="cd-provider-select"
                    />
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="搜账号名 / 渠道"
                        class="cd-search"
                    />
                </div>

                <div v-if="pagedRows.length === 0" class="cd-empty">
                    {{ rows.length === 0 ? '还没有台账数据' : '没有匹配的记录' }}
                </div>

                <div v-else class="cd-table-wrap">
                    <table class="cd-table">
                        <colgroup>
                            <col class="c-date" />
                            <col class="c-provider" />
                            <col class="c-account" />
                            <col class="c-added" />
                            <col class="c-checkin" />
                            <col class="c-streak" />
                            <col class="c-balance" />
                            <col class="c-kind" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>日期</th>
                                <th>渠道</th>
                                <th>账号</th>
                                <th class="ta-right">当日新增</th>
                                <th class="ta-right">签到所得</th>
                                <th class="ta-center">连签</th>
                                <th class="ta-right">当日末次余额</th>
                                <th class="ta-center">口径</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in pagedRows" :key="`${row.stat_date}|${row.account_id}`">
                                <td class="c-date">{{ row.stat_date }}</td>
                                <td>
                                    <span class="cd-provider">
                                        <ProviderLogo
                                            :provider="row.provider"
                                            :label="providerLabel(row.provider)"
                                            :size="16"
                                            :radius="4"
                                        />
                                        <span class="cd-ellipsis">{{ providerLabel(row.provider) }}</span>
                                    </span>
                                </td>
                                <td>
                                    <span class="cd-ellipsis" :title="row.account_name || row.account_id">
                                        {{ row.account_name ? maskAccountName(row.account_name) : maskAccount(row.account_id) }}
                                    </span>
                                </td>
                                <td class="ta-right" :title="addedCell(row).title">{{ addedCell(row).text }}</td>
                                <td class="ta-right" :title="checkinCell(row).title">{{ checkinCell(row).text }}</td>
                                <td class="ta-center">
                                    <span v-if="row.streak !== null && row.streak !== undefined">{{ row.streak }} 天</span>
                                    <span v-else class="cd-muted">—</span>
                                </td>
                                <td class="ta-right">
                                    <span v-if="row.balance_end !== null && row.balance_end !== undefined">
                                        {{ fmtExact(row.balance_end) }} {{ row.unit }}
                                    </span>
                                    <span v-else class="cd-muted">—</span>
                                </td>
                                <td class="ta-center cd-muted">{{ kindText(row.added_kind) }}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>

                <div v-if="filteredRows.length > PAGE_SIZE" class="cd-pager">
                    <button class="btn small" :disabled="page <= 1" @click="page -= 1">上一页</button>
                    <span class="cd-pager-text">
                        第 {{ page }} / {{ Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE)) }} 页
                    </span>
                    <button
                        class="btn small"
                        :disabled="page >= Math.ceil(filteredRows.length / PAGE_SIZE)"
                        @click="page += 1"
                    >下一页</button>
                </div>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* 每日积分页：白底卡片 + 紧凑数据表（与账号页同一套视觉基调） */

.cd-page {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px 14px;
}

.cd-panel {
    background: var(--surface, #fff);
    border: 1px solid var(--line, #e5e9f0);
    border-radius: 10px;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 14px;
}

/* 页首：图标 + 标题 + 口径摘要 + 操作区 */
.cd-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}

.cd-head-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.cd-head-icon {
    color: var(--brand, #3b6ef5);
    display: inline-flex;
}

.cd-title {
    font-size: 14px;
    font-weight: 600;
    color: var(--text, #1f2937);
    white-space: nowrap;
}

.cd-sub {
    font-size: 11.5px;
    color: var(--faint, #8a93a5);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.cd-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
}

.cd-refresh {
    font-size: 11px;
    color: var(--faint, #8a93a5);
    font-variant-numeric: tabular-nums;
}

/* 口径说明 */
.cd-notes {
    background: var(--surface-2, #f7f9fc);
    border: 1px solid var(--line, #e5e9f0);
    border-radius: 8px;
    padding: 9px 12px;
    font-size: 11.5px;
    color: var(--text-soft, #5b6472);
}

.cd-note-title {
    font-weight: 600;
    color: var(--text, #1f2937);
    margin-right: 6px;
}

.cd-notes ul {
    margin: 4px 0 0;
    padding-left: 18px;
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.cd-notice,
.cd-error {
    font-size: 12px;
    padding: 7px 10px;
    border-radius: 6px;
}

.cd-notice {
    background: var(--brand-soft, #eaf0ff);
    color: var(--brand, #3b6ef5);
}

.cd-error {
    background: #fdeeee;
    color: #c0392b;
}

/* 分区 */
.cd-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.cd-section-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
}

.cd-section-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text, #1f2937);
}

.cd-section-sub {
    font-size: 11px;
    color: var(--faint, #8a93a5);
}

.cd-empty {
    font-size: 12px;
    color: var(--faint, #8a93a5);
    padding: 18px 0;
    text-align: center;
}

/* 按天汇总：网格 */
.cd-day-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(148px, 1fr));
    gap: 8px;
}

.cd-day-cell {
    border: 1px solid var(--line, #e5e9f0);
    border-radius: 7px;
    padding: 7px 9px;
    background: var(--surface-2, #f7f9fc);
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.cd-day-date {
    font-size: 10.5px;
    color: var(--faint, #8a93a5);
    font-variant-numeric: tabular-nums;
}

.cd-day-value {
    font-size: 13px;
    font-weight: 600;
    color: var(--text, #1f2937);
    font-variant-numeric: tabular-nums;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.cd-day-sub {
    font-size: 10.5px;
    color: var(--faint, #8a93a5);
}

/* 按天 × 渠道：网格 */
.cd-cell-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
    gap: 8px;
}

.cd-matrix-cell {
    border: 1px solid var(--line, #e5e9f0);
    border-radius: 7px;
    padding: 7px 9px;
    display: flex;
    flex-direction: column;
    gap: 3px;
}

.cd-matrix-date {
    font-size: 10.5px;
    color: var(--faint, #8a93a5);
    font-variant-numeric: tabular-nums;
}

.cd-matrix-provider {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    color: var(--text, #1f2937);
    min-width: 0;
}

.cd-matrix-value {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
}

.cd-matrix-unit {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--brand, #3b6ef5);
    font-variant-numeric: tabular-nums;
}

.cd-matrix-sub {
    font-size: 10.5px;
    color: var(--faint, #8a93a5);
}

/* 工具条 */
.cd-toolbar {
    display: flex;
    gap: 8px;
    align-items: center;
}

.cd-provider-select {
    width: 190px;
}

.cd-search {
    width: 220px;
}

/* 明细表 */
.cd-table-wrap {
    overflow-x: auto;
}

.cd-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
}

.cd-table th,
.cd-table td {
    padding: 6px 9px;
    border-bottom: 1px solid var(--line, #eef1f6);
    text-align: left;
    white-space: nowrap;
}

.cd-table th {
    font-size: 10.5px;
    font-weight: 500;
    color: var(--faint, #8a93a5);
    background: #f8fafc;
    position: sticky;
    top: 0;
    z-index: 1;
}

.cd-table td.ta-right,
.cd-table th.ta-right {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

.cd-table td.ta-center,
.cd-table th.ta-center {
    text-align: center;
}

.cd-table col.c-date { width: 9%; }
.cd-table col.c-provider { width: 13%; }
.cd-table col.c-account { width: 20%; }
.cd-table col.c-added { width: 14%; }
.cd-table col.c-checkin { width: 13%; }
.cd-table col.c-streak { width: 7%; }
.cd-table col.c-balance { width: 14%; }
.cd-table col.c-kind { width: 10%; }

.cd-provider {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
}

.cd-ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    display: inline-block;
    max-width: 100%;
    vertical-align: bottom;
}

.cd-muted {
    color: var(--faint, #8a93a5);
}

/* 分页 */
.cd-pager {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding-top: 4px;
}

.cd-pager-text {
    font-size: 11.5px;
    color: var(--text-soft, #5b6472);
    font-variant-numeric: tabular-nums;
}
</style>
