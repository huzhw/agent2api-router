<script setup>
import { computed, onMounted, ref } from 'vue';
import { fetchPriceAudit } from '../api.js';
import { fmtInt, fmtMoney } from '../format.js';
import Icon from '../components/Icon.vue';

/**
 * 价格计算诊断（只读）。
 *
 * 为什么有这页：账本金额来自 AIHOT 官方价表（router_aihot_model），而上游模型名是各渠道
 * 自己写的（sn- 前缀、-max 推理档、-450K 上下文档位），两边对不上就记「未计价」。
 * 没有核对入口时，未计价的条数只会在账本里默默变多，没人说得清卡在哪一步。
 *
 * 页面上四块，别混着看：
 *   ① 口径说明 —— 三套价格链路互不相同（调度比价 / 账本计价 / 调度评分）；
 *   ② 仍然算不出价 —— 现在按规则也算不出（真缺口，金额永远少算）；
 *   ③ 历史冻结未计价 —— 现在算得出、但老账里冻着旧规则下的未计价（跑回填脚本能补回）；
 *   ④ 报价不同 —— 渠道目录自己报的价与 AIHOT 榜价不一样（渠道折扣 / 加价，不是错误）。
 *
 * 只读：别名与倍率规则仍是代码里的两张表，本页只展示不改。
 */
const loading = ref(false);
const error = ref('');
const data = ref(null);

/** 顶部统计卡 */
const summary = computed(() => data.value?.summary ?? null);
const rules = computed(() => data.value?.rules ?? { aliases: [], multipliers: [], stripPrefixes: [], stripSuffixes: [] });

const stillUnpriced = computed(() => data.value?.stillUnpriced ?? []);
const staleUnpriced = computed(() => data.value?.staleUnpriced ?? []);
const diffPrice = computed(() => data.value?.diffPrice ?? []);
const fallback = computed(() => data.value?.fallback ?? []);

/**
 * 长表默认只列前 COLLAPSED 条，其余折叠（页面已有主滚动条，
 * 表格区不再单独内滚 —— 两条滚动条滚轮难用）。
 * 每个分区各有一份展开状态。
 */
const COLLAPSED = 12;
const expanded = ref({});

/** 某分区当前该显示几行：默认 COLLAPSED 条，展开后全列。 */
function visibleRows(rows, section) {
    if (expanded.value[section]) {
        return rows;
    }
    return rows.slice(0, COLLAPSED);
}

/** 还有多少行没露出来（没超出就返回 0）。 */
function hiddenCount(rows, section) {
    if (expanded.value[section]) {
        return 0;
    }
    return Math.max(0, rows.length - COLLAPSED);
}

/** 展开 / 收起某分区。 */
function toggle(section) {
    expanded.value = { ...expanded.value, [section]: !expanded.value[section] };
}

/** 命中方式的文案 */
const MATCH_LABEL = {
    exact: '直接命中榜价',
    alias: '别名表兜底',
    derive: '倍率推导',
    none: '榜上查无此名'
};

/**
 * 价格展示：每百万 token，两个值都有才写「¥x / ¥y」；缺的写 —，不拿 0 冒充免费。
 * @param {number} input 输入价
 * @param {number} output 输出价
 */
function pricePair(input, output) {
    if (input === null || input === undefined) {
        if (output === null || output === undefined) {
            return '—';
        }
        return `— / ¥${output}`;
    }
    if (output === null || output === undefined) {
        return `¥${input} / —`;
    }
    return `¥${input} / ¥${output}`;
}

/** 调用次数：千分位 */
function count(value) {
    return fmtInt(Number(value) || 0);
}

/**
 * 目录价 ÷ 榜价的倍率：只做横向对照，两边都得有价才算。
 * 比率 < 1 = 渠道卖得比榜价便宜（常见折扣），> 1 = 更贵；算不出写 —。
 */
function ratioText(row) {
    const catalog = Number(row.catalogInput);
    const aihot = Number(row.aihotInput);
    if (!Number.isFinite(catalog) || !Number.isFinite(aihot) || aihot <= 0) {
        return '—';
    }
    const ratio = Math.round((catalog / aihot) * 100) / 100;
    return `${ratio}×`;
}

async function load() {
    loading.value = true;
    error.value = '';
    try {
        data.value = await fetchPriceAudit();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

onMounted(load);
</script>

<template>
    <div class="account-page pa-page">
        <section class="acct-panel">
            <header class="pa-head">
                <div class="pa-head-main">
                    <div class="pa-title-line">
                        <span class="pa-title">价格计算诊断</span>
                        <span class="pa-ro" title="只读核对页，不改任何配置">只读</span>
                    </div>
                    <p class="pa-sub">账本金额怎么算出来的 · 哪些模型对不上价 · 口径与账本同步同一套计价器</p>
                </div>
                <div class="pa-head-actions">
                    <button class="btn small" :disabled="loading" @click="load">刷新</button>
                </div>
            </header>

            <div v-if="error" class="pa-error">读取失败：{{ error }}</div>

            <!-- ① 三套口径说明 -->
            <div class="pa-note">
                <p>
                    <b>三套价格链路互不相同，别混着比：</b>
                    <span class="pa-chip">调度比价</span>读<b>网关模型目录</b>的 pricing（按「渠道 × 模型」精确取，只影响选路排序与价格上限，不参与计费）；
                    <span class="pa-chip">账本计价</span>读 <b>AIHOT 官方价表</b>（<code>router_aihot_model</code>），入库时算好冻结进
                    <code>cost_cny_aihot</code>，页面金额就是它；
                    <span class="pa-chip">调度评分</span>读 AIHOT 编程分 → 知识库 bench（<b>与价格无关</b>，在「排行榜补录」页看）。
                </p>
                <p>
                    <b>账本怎么找一个模型的价：</b>
                    模型名归一化后按候选键依次试 ——
                    原名 → 去日期后缀（<code>-1017</code>/<code>-1214</code>）→ 剥渠道前缀（<code>sn-</code>/<code>person-</code>/<code>deepseek-ai/</code>）→
                    剥推理档后缀（<code>-max</code>/<code>-trial</code>/<code>-legal</code>）→ 前后缀都剥；
                    都不中再看<b>别名表</b>与<b>倍率表</b>；仍不中就是「未计价」，金额记 0、条数记进
                    <code>unpriced_count</code>（分列，不混进金额）。
                </p>
                <p>
                    <b>峰谷：</b>DeepSeek 系榜单价是谷时价，工作日北京 9–12 / 14–18 按峰价（× 峰谷比，默认 2）；
                    其余模型不分局峰谷。
                </p>
            </div>

            <!-- 统计卡 -->
            <div v-if="summary" class="pa-stats">
                <div class="pa-stat">
                    <span class="pa-stat-label">模型数</span>
                    <b class="pa-stat-value">{{ summary.models }}</b>
                    <span class="pa-stat-hint">账本里出现过的「渠道 × 模型」</span>
                </div>
                <div class="pa-stat">
                    <span class="pa-stat-label">累计调用</span>
                    <b class="pa-stat-value">{{ count(summary.requests) }}</b>
                    <span class="pa-stat-hint">历史账 + 今天活水</span>
                </div>
                <div class="pa-stat">
                    <span class="pa-stat-label">已算金额</span>
                    <b class="pa-stat-value">¥{{ fmtMoney(summary.costCny) }}</b>
                    <span class="pa-stat-hint">按 AIHOT 官方价冻结</span>
                </div>
                <div class="pa-stat" :class="{ warn: summary.stillUnpriced > 0 }">
                    <span class="pa-stat-label">仍然算不出价</span>
                    <b class="pa-stat-value">{{ summary.stillUnpriced }}</b>
                    <span class="pa-stat-hint">模型数 · 真缺口</span>
                </div>
                <div class="pa-stat" :class="{ warn: summary.staleUnpriced > 0 }">
                    <span class="pa-stat-label">历史冻结未计价</span>
                    <b class="pa-stat-value">{{ summary.staleUnpriced }}</b>
                    <span class="pa-stat-hint">模型数 · 跑回填可补</span>
                </div>
                <div class="pa-stat">
                    <span class="pa-stat-label">报价不同</span>
                    <b class="pa-stat-value">{{ summary.diffPriceModels }}</b>
                    <span class="pa-stat-hint">目录价 ≠ 榜价（非错误）</span>
                </div>
                <div class="pa-stat">
                    <span class="pa-stat-label">兜底命中</span>
                    <b class="pa-stat-value">{{ summary.fallbackModels }}</b>
                    <span class="pa-stat-hint">靠别名 / 倍率推出来的</span>
                </div>
            </div>

            <!-- ② 仍然算不出价 -->
            <div class="pa-section">
                <div class="pa-section-head">
                    <span class="pa-section-title">仍然算不出价</span>
                    <span class="pa-section-count">{{ stillUnpriced.length }} 个</span>
                    <span class="pa-section-note">现在按规则也找不到榜价 —— 这些调用金额永远少算，要么给别名，要么等榜单收录</span>
                </div>
                <div v-if="!stillUnpriced.length" class="pa-empty">没有对不上的模型，全部有价</div>
                <div v-else class="pa-table-wrap">
                    <table class="pa-table">
                        <colgroup>
                            <col style="width: 13%" />
                            <col style="width: 22%" />
                            <col style="width: 9%" />
                            <col style="width: 10%" />
                            <col style="width: 30%" />
                            <col style="width: 16%" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>渠道</th>
                                <th>上游模型名</th>
                                <th class="pa-num">调用</th>
                                <th class="pa-num">未计价</th>
                                <th title="归一化后试过的候选键（按顺序）">试过的键</th>
                                <th>卡在哪</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in visibleRows(stillUnpriced, 'still')" :key="`${row.provider}|${row.model}`">
                                <td class="pa-mono">{{ row.provider || '（空）' }}</td>
                                <td class="pa-mono pa-model" :title="row.model">{{ row.model || '（空）' }}</td>
                                <td class="pa-num">{{ count(row.requests) }}</td>
                                <td class="pa-num pa-warn">{{ count(row.unpriced) }}</td>
                                <td class="pa-keys">
                                    <span v-if="!row.candidates?.length" class="pa-dash">—</span>
                                    <span v-for="key in row.candidates" :key="key" class="pa-key">{{ key }}</span>
                                </td>
                                <td><span class="pa-tag none">{{ MATCH_LABEL[row.match] || row.match }}</span></td>
                            </tr>
                        </tbody>
                    </table>
                    <div v-if="hiddenCount(stillUnpriced, 'still')" class="pa-more">
                        <button class="pa-more-btn" @click="toggle('still')">
                            还有 {{ hiddenCount(stillUnpriced, 'still') }} 条没显示 · 展开
                        </button>
                    </div>
                    <div v-else-if="expanded.still" class="pa-more">
                        <button class="pa-more-btn" @click="toggle('still')">收起</button>
                    </div>
                </div>
            </div>

            <!-- ③ 历史冻结未计价 -->
            <div class="pa-section">
                <div class="pa-section-head">
                    <span class="pa-section-title">历史冻结未计价</span>
                    <span class="pa-section-count">{{ staleUnpriced.length }} 个</span>
                    <span class="pa-section-note">现在算得出价，但老账里冻着规则修好之前的未计价条数 —— 跑一次回填脚本才补得回金额</span>
                </div>
                <div v-if="!staleUnpriced.length" class="pa-empty">没有历史遗留</div>
                <div v-else class="pa-table-wrap">
                    <table class="pa-table">
                        <colgroup>
                            <col style="width: 15%" />
                            <col style="width: 26%" />
                            <col style="width: 10%" />
                            <col style="width: 11%" />
                            <col style="width: 22%" />
                            <col style="width: 16%" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>渠道</th>
                                <th>上游模型名</th>
                                <th class="pa-num">调用</th>
                                <th class="pa-num">冻结未计价</th>
                                <th>现在命中</th>
                                <th class="pa-num">榜价（入/出）</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in visibleRows(staleUnpriced, 'stale')" :key="`${row.provider}|${row.model}`">
                                <td class="pa-mono">{{ row.provider || '（空）' }}</td>
                                <td class="pa-mono pa-model" :title="row.model">{{ row.model || '（空）' }}</td>
                                <td class="pa-num">{{ count(row.requests) }}</td>
                                <td class="pa-num">{{ count(row.unpriced) }}</td>
                                <td>
                                    <span class="pa-tag" :class="row.match">{{ MATCH_LABEL[row.match] || row.match }}</span>
                                    <span v-if="row.matchedModel" class="pa-matched" :title="`按 ${row.matchedKey} 对到 ${row.matchedModel}`">→ {{ row.matchedModel }}</span>
                                </td>
                                <td class="pa-num">{{ pricePair(row.aihotInput, row.aihotOutput) }}</td>
                            </tr>
                        </tbody>
                    </table>
                    <div v-if="hiddenCount(staleUnpriced, 'stale')" class="pa-more">
                        <button class="pa-more-btn" @click="toggle('stale')">
                            还有 {{ hiddenCount(staleUnpriced, 'stale') }} 条没显示 · 展开
                        </button>
                    </div>
                    <div v-else-if="expanded.stale" class="pa-more">
                        <button class="pa-more-btn" @click="toggle('stale')">收起</button>
                    </div>
                </div>
            </div>

            <!-- ④ 报价不同 -->
            <div class="pa-section">
                <div class="pa-section-head">
                    <span class="pa-section-title">报价不同</span>
                    <span class="pa-section-count">{{ diffPrice.length }} 个</span>
                    <span class="pa-section-note">渠道目录自己申报的价与 AIHOT 榜价不一致 —— 多半是渠道折扣或加价，<b>不是错误</b>，账本仍按榜价算</span>
                </div>
                <div v-if="!diffPrice.length" class="pa-empty">没有报价差异</div>
                <div v-else class="pa-table-wrap">
                    <table class="pa-table">
                        <colgroup>
                            <col style="width: 16%" />
                            <col style="width: 24%" />
                            <col style="width: 10%" />
                            <col style="width: 13%" />
                            <col style="width: 13%" />
                            <col style="width: 12%" />
                            <col style="width: 12%" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>渠道</th>
                                <th>上游模型名</th>
                                <th class="pa-num">调用</th>
                                <th class="pa-num">目录价（入/出）</th>
                                <th class="pa-num">榜价（入/出）</th>
                                <th class="pa-num">倍率</th>
                                <th>命中方式</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in visibleRows(diffPrice, 'diff')" :key="`${row.provider}|${row.model}`">
                                <td class="pa-mono">{{ row.provider || '（空）' }}</td>
                                <td class="pa-mono pa-model" :title="row.model">{{ row.model || '（空）' }}</td>
                                <td class="pa-num">{{ count(row.requests) }}</td>
                                <td class="pa-num">{{ pricePair(row.catalogInput, row.catalogOutput) }}</td>
                                <td class="pa-num">{{ pricePair(row.aihotInput, row.aihotOutput) }}</td>
                                <td class="pa-num">{{ ratioText(row) }}</td>
                                <td><span class="pa-tag" :class="row.match">{{ MATCH_LABEL[row.match] || row.match }}</span></td>
                            </tr>
                        </tbody>
                    </table>
                    <div v-if="hiddenCount(diffPrice, 'diff')" class="pa-more">
                        <button class="pa-more-btn" @click="toggle('diff')">
                            还有 {{ hiddenCount(diffPrice, 'diff') }} 条没显示 · 展开
                        </button>
                    </div>
                    <div v-else-if="expanded.diff" class="pa-more">
                        <button class="pa-more-btn" @click="toggle('diff')">收起</button>
                    </div>
                </div>
            </div>

            <!-- ⑤ 兜底规则表 -->
            <div class="pa-section">
                <div class="pa-section-head">
                    <span class="pa-section-title">兜底规则（代码内置，只读）</span>
                    <span class="pa-section-note">靠人工登记的对应关系把渠道写法指回榜上的模型名；要改得动代码</span>
                </div>
                <div class="pa-rules">
                    <div class="pa-rule-block">
                        <div class="pa-rule-title">别名表 ALIASES</div>
                        <div v-if="!rules.aliases.length" class="pa-dash">（空）</div>
                        <div v-for="item in rules.aliases" :key="item.from" class="pa-rule-row">
                            <code>{{ item.from }}</code>
                            <span class="pa-arrow">→</span>
                            <code v-for="target in item.targets" :key="target" class="pa-rule-target">{{ target }}</code>
                        </div>
                    </div>
                    <div class="pa-rule-block">
                        <div class="pa-rule-title">倍率表 PRICE_MULTIPLIERS</div>
                        <div v-if="!rules.multipliers.length" class="pa-dash">（空）</div>
                        <div v-for="item in rules.multipliers" :key="item.key" class="pa-rule-row">
                            <code>{{ item.key }}</code>
                            <span class="pa-arrow">=</span>
                            <code>{{ item.base }}</code>
                            <span class="pa-arrow">×</span>
                            <b>{{ item.factor }}</b>
                        </div>
                    </div>
                    <div class="pa-rule-block">
                        <div class="pa-rule-title">归一化时剥掉的前后缀</div>
                        <div class="pa-rule-row">
                            <span class="pa-rule-label">前缀</span>
                            <code v-for="item in rules.stripPrefixes" :key="item">{{ item }}</code>
                        </div>
                        <div class="pa-rule-row">
                            <span class="pa-rule-label">后缀</span>
                            <code v-for="item in rules.stripSuffixes" :key="item">{{ item }}</code>
                        </div>
                    </div>
                </div>
            </div>

            <!-- ⑥ 兜底命中的明细 -->
            <div v-if="fallback.length" class="pa-section">
                <div class="pa-section-head">
                    <span class="pa-section-title">靠兜底规则命中的模型</span>
                    <span class="pa-section-count">{{ fallback.length }} 个</span>
                    <span class="pa-section-note">不是直接命中榜上那一行，价格由上面两张表推出来</span>
                </div>
                <div class="pa-table-wrap">
                    <table class="pa-table">
                        <colgroup>
                            <col style="width: 18%" />
                            <col style="width: 28%" />
                            <col style="width: 10%" />
                            <col style="width: 16%" />
                            <col style="width: 14%" />
                            <col style="width: 14%" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>渠道</th>
                                <th>上游模型名</th>
                                <th class="pa-num">调用</th>
                                <th>命中方式</th>
                                <th>对到</th>
                                <th class="pa-num">榜价（入/出）</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in visibleRows(fallback, 'fb')" :key="`${row.provider}|${row.model}`">
                                <td class="pa-mono">{{ row.provider || '（空）' }}</td>
                                <td class="pa-mono pa-model" :title="row.model">{{ row.model || '（空）' }}</td>
                                <td class="pa-num">{{ count(row.requests) }}</td>
                                <td><span class="pa-tag" :class="row.match">{{ MATCH_LABEL[row.match] || row.match }}</span></td>
                                <td class="pa-matched" :title="`按 ${row.matchedKey} 对到`">{{ row.matchedModel || '—' }}</td>
                                <td class="pa-num">{{ pricePair(row.aihotInput, row.aihotOutput) }}</td>
                            </tr>
                        </tbody>
                    </table>
                    <div v-if="hiddenCount(fallback, 'fb')" class="pa-more">
                        <button class="pa-more-btn" @click="toggle('fb')">
                            还有 {{ hiddenCount(fallback, 'fb') }} 条没显示 · 展开
                        </button>
                    </div>
                    <div v-else-if="expanded.fb" class="pa-more">
                        <button class="pa-more-btn" @click="toggle('fb')">收起</button>
                    </div>
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">数据源：账本 agent2api_usage_daily（历史定格）+ 网关库 requests（今天活水）+ 接入层模型目录（渠道报价）</span>
                <span class="footer-note">只读页 · 不写任何配置</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 价格诊断页：白卡 + 多段表格（只在本页生效） ─────────────── */

.pa-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 13px 16px 11px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.pa-head-main {
    min-width: 0;
}

.pa-title-line {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.pa-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.pa-ro {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 8px;
    border: 1px solid #c7d2fe;
    border-radius: 999px;
    background: linear-gradient(180deg, #ffffff 0%, #eef2ff 100%);
    color: #4338ca;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.pa-sub {
    margin: 3px 0 0;
    font-size: 12px;
    color: var(--muted);
    line-height: 1.5;
}

.pa-head-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
    padding-top: 1px;
}

.pa-error {
    margin: 8px 16px 0;
    padding: 2px 0 2px 10px;
    border-left: 2px solid var(--danger);
    color: var(--danger);
    font-size: 12px;
}

/* 口径说明：浅底细边框 + 左色条 */
.pa-note {
    margin: 10px 16px 0;
    padding: 9px 12px;
    border: 1px solid #dbe4f5;
    border-left: 3px solid var(--brand);
    border-radius: 8px;
    background: linear-gradient(180deg, #f8faff 0%, #f2f6ff 100%);
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.75;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.pa-note p {
    margin: 0;
}

.pa-note p + p {
    margin-top: 4px;
}

.pa-note b {
    color: var(--text-soft);
    font-weight: 600;
}

.pa-note code {
    padding: 1px 4px;
    border-radius: 4px;
    background: #eef2fa;
    color: var(--text-soft);
    font-size: 10.5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

/* 口径小胶囊 */
.pa-chip {
    display: inline-block;
    margin: 0 3px;
    padding: 0 6px;
    border: 1px solid #cfd9ec;
    border-radius: 999px;
    background: #fff;
    color: var(--text-soft);
    font-size: 10px;
    font-weight: 600;
    line-height: 16px;
    white-space: nowrap;
}

/* 统计卡 */
.pa-stats {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 10px;
    padding: 10px 16px 0;
}

.pa-stat {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 9px 12px;
    border: 1px solid #e4e9f3;
    border-radius: 8px;
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 46%, #fafbfe 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9), 0 1px 2px rgba(16, 24, 40, 0.04);
}

/* 有问题的卡：左侧色条，不整块变红 */
.pa-stat.warn {
    border-left: 3px solid #f0a020;
}

.pa-stat-label {
    font-size: 10.5px;
    color: var(--muted);
}

.pa-stat-value {
    font-size: 17px;
    font-weight: 600;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    line-height: 1.25;
}

.pa-stat-hint {
    font-size: 10px;
    color: var(--muted);
}

/* 分区 */
.pa-section {
    margin-top: 12px;
    border-top: 1px solid var(--line);
    padding-top: 10px;
}

.pa-section-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
    padding: 0 16px 8px;
}

.pa-section-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text);
}

.pa-section-count {
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.pa-section-note {
    font-size: 11px;
    color: var(--muted);
    line-height: 1.6;
}

.pa-section-note b {
    color: var(--text-soft);
    font-weight: 600;
}

.pa-empty {
    padding: 4px 16px 10px;
    font-size: 11.5px;
    color: var(--muted);
}

/* 长表折叠条：默认只列前几条，其余用这一行展开（不另开内滚滚动条） */
.pa-more {
    padding: 4px 0 0;
}

.pa-more-btn {
    padding: 3px 10px;
    border: 1px solid #dbe4f5;
    border-radius: 999px;
    background: #f8faff;
    color: var(--text-soft);
    font-size: 10.5px;
    line-height: 16px;
    cursor: pointer;
}

.pa-more-btn:hover {
    border-color: #c3d2ee;
    background: #f2f6ff;
}

/* 表格：紧凑、列宽百分比 */
/* 表格：紧凑、列宽百分比。
   不给表格区单独设内滚（页面已有主滚动条，再套一层就成了两条滚动条，滚轮不好用）：
   表格随内容自然撑开，长表用「只列前 N 条 + 展开其余」控长。 */
.pa-table-wrap {
    padding: 0 16px 10px;
    overflow-x: auto;
}

.pa-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 11.5px;
}

.pa-table th {
    padding: 6px 8px;
    border-bottom: 1px solid var(--line);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    text-align: left;
    white-space: nowrap;
}

.pa-table td {
    padding: 5px 8px;
    border-bottom: 1px solid #f2f4f9;
    color: var(--text-soft);
    vertical-align: middle;
}

.pa-table tbody tr:last-child td {
    border-bottom: 0;
}

.pa-num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.pa-mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 10.5px;
}

.pa-model {
    /* 模型名可能很长：单行省略，悬停看全文 */
    max-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pa-warn {
    color: #c2410c;
    font-weight: 600;
}

.pa-dash {
    color: var(--muted);
}

/* 候选键小胶囊 */
.pa-keys {
    display: flex;
    flex-wrap: wrap;
    gap: 3px;
}

.pa-key {
    padding: 0 5px;
    border: 1px solid #e2e8f3;
    border-radius: 4px;
    background: #f7f9fd;
    color: var(--muted);
    font-size: 9.5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    line-height: 16px;
    word-break: break-all;
}

/* 命中方式胶囊：三种底色分开，none 用告警色 */
.pa-tag {
    display: inline-block;
    padding: 0 6px;
    border-radius: 999px;
    font-size: 9.5px;
    font-weight: 600;
    line-height: 16px;
    white-space: nowrap;
    border: 1px solid transparent;
}

.pa-tag.exact {
    border-color: #c7e0cf;
    background: #f1fbf4;
    color: #2f7a4c;
}

.pa-tag.alias {
    border-color: #cfd9ec;
    background: #f4f7fe;
    color: #3b5b9c;
}

.pa-tag.derive {
    border-color: #e6d6bd;
    background: #fdf8ee;
    color: #8a6320;
}

.pa-tag.none {
    border-color: #f2cbc4;
    background: #fdf3f1;
    color: #b23c2b;
}

.pa-matched {
    margin-left: 5px;
    font-size: 10.5px;
    color: var(--muted);
}

/* 兜底规则块 */
.pa-rules {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: 10px;
    padding: 0 16px 10px;
}

.pa-rule-block {
    padding: 9px 11px;
    border: 1px solid #e4e9f3;
    border-radius: 8px;
    background: #fbfcff;
}

.pa-rule-title {
    margin-bottom: 5px;
    font-size: 10.5px;
    font-weight: 600;
    color: var(--text-soft);
}

.pa-rule-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
    padding: 2px 0;
    font-size: 10.5px;
    color: var(--text-soft);
}

.pa-rule-label {
    min-width: 28px;
    color: var(--muted);
    font-size: 10px;
}

.pa-rule-row code {
    padding: 0 4px;
    border-radius: 4px;
    background: #eef2fa;
    font-size: 10px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.pa-rule-target {
    color: #2f7a4c !important;
    background: #f1fbf4 !important;
}

.pa-arrow {
    color: var(--muted);
    font-size: 10px;
}
</style>
