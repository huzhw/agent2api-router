<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import Icon from '../components/Icon.vue';
import { ensureIcons } from '../icons.js';
import { fetchConfig, fetchGroupPlan, forceRefresh } from '../api.js';
import { fmtTokens, fmtClock } from '../format.js';
import { ensureChannelMeta, providerLabel, providerRank } from '../composables/useChannelMeta.js';
import { ROUTING_DURATION_DEFAULTS, FIXED_FAILURE_SEC, GROUP_SNAPSHOT_STALE_SEC } from '../../../shared/failureDurations.js';

/**
 * 路由规则页（大白话）：讲清「渠道顺位 → 实测健康分 → 官方来源 → 选号 → 定规格」的顺序。
 * 数据来自对账计划与当前配置（只读）；数字背后的工程细节在「通道核对」页。
 * 渠道显示名 / 顺位与 token 格式化走公共帮手（useChannelMeta / format）。
 */
const REFRESH_MS = 60 * 1000;

const plan = ref({ tiers: [], pools: [] });
const routing = ref({});
const keyword = ref('');
const loading = ref(false);
const updatedAt = ref(0);
let timer = null;

async function pullConfig() {
    try {
        const payload = await fetchConfig();
        routing.value = payload.routing ?? {};
    } catch {
        // 读不到就显示占位符
    }
}

async function pullFromRouter() {
    const payload = await fetchGroupPlan();
    plan.value = {
        tiers: Array.isArray(payload.tiers) ? payload.tiers : [],
        pools: Array.isArray(payload.pools) ? payload.pools : []
    };
    updatedAt.value = Date.now();
}

async function refreshLocal() {
    loading.value = true;
    try {
        await pullFromRouter();
    } catch {
        // 失败保留上次数据
    } finally {
        loading.value = false;
    }
}

async function syncNow() {
    loading.value = true;
    try {
        await forceRefresh();
        await pullFromRouter();
    } catch {
        // 失败保留上次数据
    } finally {
        loading.value = false;
    }
}

/** 去「运行参数」页改数字：只改地址栏 hash，由 App.vue 负责切页。 */
function goParams() {
    window.location.hash = '#route/params';
}

onMounted(() => {
    refreshLocal();
    pullConfig();
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 id
    });
    ensureIcons();
    timer = setInterval(refreshLocal, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

/**
 * 「渠道 × 模型」清单：同一模型可能进多个模型池，按渠道去重合并。
 */
const modelRows = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    const providers = new Map();
    for (const pool of plan.value.pools) {
        for (const member of pool.members ?? []) {
            if (!providers.has(member.provider)) {
                providers.set(member.provider, { models: new Map(), pools: new Set(), accounts: new Set() });
            }
            const provider = providers.get(member.provider);
            provider.pools.add(pool.id);
            for (const accountId of member.accounts ?? []) {
                provider.accounts.add(accountId);
            }
            if (!provider.models.has(member.model)) {
                provider.models.set(member.model, {
                    provider: member.provider,
                    model: member.model,
                    capabilities: member.capabilities ?? null,
                    catalogState: member.catalogState ?? 'ok',
                    maxTier: Number(member.maxTier) || 0
                });
            }
        }
    }
    let rows = [];
    for (const [provider, info] of providers) {
        for (const row of info.models.values()) {
            rows.push({ ...row, label: providerLabel(provider) });
        }
    }
    if (kw) {
        rows = rows.filter(row => (
            `${row.provider} ${row.label} ${row.model}`.toLowerCase().includes(kw)
        ));
    }
    return rows.sort((left, right) => {
        const leftRank = providerRank(left.provider);
        const rightRank = providerRank(right.provider);
        if (leftRank !== rightRank) {
            return leftRank - rightRank;
        }
        if (left.maxTier !== right.maxTier) {
            return right.maxTier - left.maxTier;
        }
        return left.model.localeCompare(right.model);
    });
});
</script>

<template>
    <div class="account-page">
        <section class="acct-panel rules-panel">
            <header class="rules-head">
                <div class="rules-head-main">
                    <div class="rules-title-line">
                        <span class="rules-title">路由规则</span>
                        <span class="rules-ro" title="只读说明页：改分数去「排行榜补录」，改参数去「运行参数」">只读</span>
                        <span class="rules-count">{{ plan.tiers.length }} 条规格 · {{ modelRows.length }} 个模型</span>
                    </div>
                    <p class="rules-sub">一次请求按「先选渠道 → 再选账号 → 定规格 → 挑模型」走 · 只读说明页，工程细节在「通道核对」页</p>
                </div>
                <div class="rules-head-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读本后台的规则数据" @click="refreshLocal">刷新</button>
                    <button class="btn small" :disabled="loading" title="回 Agent2API 网关重拉模型池和模型评分" @click="syncNow">同步</button>
                </div>
            </header>

            <div class="rules-toolbar">
                <div class="rules-field">
                    <span class="rules-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="渠道 / 模型…"
                        class="rules-search"
                    />
                </div>
                <span class="rules-toolbar-note">
                    尝试顺序 → 模型评分 → 实测健康分 → 官方来源 → 选号 → 定规格
                </span>
            </div>

            <!-- 规则总览：规则名 → 判定条件 → 处置结果，条件 / 结果一律细胶囊 -->
            <section class="rules-card">
                <header class="rules-card-head">
                    <div class="rules-card-ident">
                        <span class="rules-badge">则</span>
                        <div class="rules-card-text">
                            <span class="rules-card-title">选路四步</span>
                            <span class="rules-card-desc" title="按顺序执行：上一一步选出候选，交给下一步继续筛；悬停规则名看完整口径与去哪核对">规则名 → 判定条件 → 处置结果 · 悬停规则名看完整口径与去哪核对</span>
                        </div>
                    </div>
                    <span class="rules-pill">4 步</span>
                </header>
                <table class="rules-table rules-rule-table">
                    <colgroup>
                        <col class="c-name" />
                        <col class="c-cond" />
                        <col class="c-result" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>规则名</th>
                            <th>判定条件</th>
                            <th>处置结果</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr :title="`选路排序从主到次：
① 尝试顺序（1 起）：按渠道「本单可服务条目」的最小规格档从小到大编号（「调度排名」页明细按模型分节展示各条目档位顺位）；小规格先试，大规格留兜底；同档并列；
② 模型评分：看「调度排名」页「模型评分」列（官转不扣，中转站按来源比例扣 5%–15%），高的优先；
③ 实测健康分：看「调度排名」页「实测健康分」列，近半衰期窗口的成功率与首字延迟，高的优先；样本不足按中性分；低档渠道「有实测」且比高档差到阈值（运行参数「健康分越档阈值」，默认 30 分）以上时高档越档先试，中性不让位；
④ 官方来源：看「模型清单」页「精度判定」列，点名厂牌 = 1，无法确认 = 0；官方渠道上「未收录该模型」的仍算 1；
⑤ 换号档：看「调度排名」页「换号档」列（活跃号直连 0 > 首次激活 1 > 换号 2，组内平局防反复换号）；
⑥ 进行中平局：看「调度排名」页「进行中 / 最久没服务」列，再平按渠道名。
口径可切：「运行参数」页「渠道优先顺序」选 capDesc 就退回老口径（直接按模型评分高的先上）。
先踢掉的：并发满（默认每渠道 ${routing.maxInFlightPerChannel ?? '—'} 个，单渠道可在「限制器配置」页右上角「并发上限」弹窗里单独设）、正在换号、失败冷却中的渠道。
另有三道能力门槛：⑨ 视觉够（只挡带图请求，人工三态 > 目录声明，运行时失败优先）、⑩ 工具够（只挡带工具请求，人工三态 > 目录声明，运行时账号标记逐号跳过）、⑪ 上下文够（请求估算超过 min(目录声明, 人工上限, 自动上限) 就跳过）；人工值在「能力补录」页改。`">
                            <td>
                                <div class="rules-rule-name">
                                    <span class="rules-step-no">1</span>
                                    <div class="rules-rule-text">
                                        <b>先选渠道</b>
                                        <span>按「尝试顺序 → 模型评分 → 实测健康分 → 官方来源」排</span>
                                    </div>
                                </div>
                            </td>
                            <td>
                                <div class="rules-caps">
                                    <span class="rules-cap">尝试顺序</span>
                                    <span class="rules-cap">模型评分</span>
                                    <span class="rules-cap">实测健康分</span>
                                    <span class="rules-cap">官方来源</span>
                                </div>
                            </td>
                            <td>
                                <span class="rules-cap result">取第一顺位渠道</span>
                            </td>
                        </tr>
                        <tr :title="`账号要过 8 项检查才算可用，一项不过就出局：
① 账号存在 ② 启用 ③ 有凭证 ④ 没要重登 ⑤ 没过期 ⑥ 网关侧没冷却 ⑦ 本侧没冷却（额度耗尽 / 429 真限流：上游给了可信恢复时间 reset_at / retry_after / Retry-After 响应头就采信并保 ${FIXED_FAILURE_SEC.upstreamRecoverMinSec} 秒下限，没给才按 ${ROUTING_DURATION_DEFAULTS.accountCooldownSec} 秒 + 抖动 / 401·未识别 403 长冷却 ${ROUTING_DURATION_DEFAULTS.accountHardBlockSec} 秒 / 403 上游繁忙软冷却 ${ROUTING_DURATION_DEFAULTS.accountCooldownSec} 秒 / 上游慢 ${ROUTING_DURATION_DEFAULTS.slowAccountCooldownSec} 秒）⑧ 没限流；
再加第 9 项：这个「渠道×模型×账号」的单号组在网关侧已就绪（同步快照超 ${GROUP_SNAPSHOT_STALE_SEC / 60} 分钟则放行）。
选号：优先沿用当前活跃号（换号档 0，不换号），没有才从游标位置轮换挑下一个。
换号两段式：拿锁 → 换 → 再锁 ${ROUTING_DURATION_DEFAULTS.switchLockSec} 秒（同渠道两次换号至少隔这么久；首次激活同样上锁；零额度 / 网关限制器拦下导致的换号锁至少 ${FIXED_FAILURE_SEC.blockedSwitchLockSec} 秒 = 1 小时，配置更长时不缩短）；
稳定锁会续期：每次沿用现有活跃号接请求，剩余锁窗不足 ${ROUTING_DURATION_DEFAULTS.switchLockRefreshWithinSec} 秒就补到 ${ROUTING_DURATION_DEFAULTS.switchLockRefreshToSec} 秒（只补不缩；渠道一直有活干就一直不换号）；
同渠道失败不换号，换渠道重试（惩罚类失败 → 该渠道另加换号锁 ${ROUTING_DURATION_DEFAULTS.callFailSwitchLockSec} 秒，锁期内同渠道不换号；额度耗尽类（429 / 402 / 403 / 400）、纯客户端错误 400 / 404 / 413 / 422、403 区域限制、号×模型不可用等豁免不加这把锁，但网关 503 限制器拦下会单独加至少 ${FIXED_FAILURE_SEC.blockedSwitchLockSec} 秒换号锁；额度耗尽只冷却该号、不计 429 升级；429 真限流 → 号冷却 + 换号锁并按规则判升级；403 上游繁忙 → 号冷却 + 换渠道重试；5xx → 渠道退避 ${ROUTING_DURATION_DEFAULTS.channelBackoffSec} 秒）。
上游慢（超过 ${ROUTING_DURATION_DEFAULTS.slowFirstByteSec} 秒没首块 / 完整响应）→ 渠道退避 ${ROUTING_DURATION_DEFAULTS.slowChannelBackoffSec} 秒 + 号冷却 ${ROUTING_DURATION_DEFAULTS.slowAccountCooldownSec} 秒，换渠道重试；已开始输出的流不中断。
400 / 404 / 413 / 422（没命中渠道专属规则、也没命中额度耗尽码或文案的）→ 不冷却账号、不退避渠道、不加失败换号锁，上游状态码原样回客户端；例外：Agent2API 的 404 model_not_found（单号组在网关侧缺失）按「单号组缺失」冷却该号 ${FIXED_FAILURE_SEC.noGroupCooldown} 秒 + 加换号锁并重拉对账，命中额度耗尽的 400 按额度耗尽冷却该号。
每项检查去哪看：账号自身状态（①–⑤、⑧）看「账号与余额」；冷却、进行中、换号锁看「实时状态」；单号组就绪看「模型网关通道」；「调度排名」页「可选账号」列看该渠道有多少号、展开看哪些号挂在本模型成员清单里（未挂到本模型的号调度不会选，未过检查项筛选）。`">
                            <td>
                                <div class="rules-rule-name">
                                    <span class="rules-step-no">2</span>
                                    <div class="rules-rule-text">
                                        <b>再选账号</b>
                                        <span>8 项检查全过才算可用 + 单号组就绪</span>
                                    </div>
                                </div>
                            </td>
                            <td>
                                <div class="rules-caps">
                                    <span class="rules-cap">账号存在</span>
                                    <span class="rules-cap">启用</span>
                                    <span class="rules-cap">有凭证</span>
                                    <span class="rules-cap">没要重登</span>
                                    <span class="rules-cap">没过期</span>
                                    <span class="rules-cap">双侧没冷却</span>
                                    <span class="rules-cap">没限流</span>
                                    <span class="rules-cap">单号组就绪</span>
                                </div>
                            </td>
                            <td>
                                <span class="rules-cap result">优先沿用活跃号</span>
                            </td>
                        </tr>
                        <tr :title="`档位只做硬门槛，不参与挑模型：
请求越小越先用小规格；上下文以同会话上一单返回的 token 数为锚 + 新增粗估按比例折成真 token（扣掉上一单回复 completion_tokens）、且不超过对外模型最大上下文（${fmtTokens(routing.publicModelMaxInputTokens)}），输出需求取客户端声明、上一单返回 completion_tokens、tierOutputCap 与对外模型最大输出中的最小；顺次找第一条「上下文够 && 输出够」的规格（最小够用），输出超过最高档才兜底挑最大输出的模型。`">
                            <td>
                                <div class="rules-rule-name">
                                    <span class="rules-step-no">3</span>
                                    <div class="rules-rule-text">
                                        <b>定规格</b>
                                        <span>请求越小越先用小规格</span>
                                    </div>
                                </div>
                            </td>
                            <td>
                                <div class="rules-caps">
                                    <span class="rules-cap">上下文以上一单实际 token 为锚</span>
                                    <span class="rules-cap">上下文 ≤ {{ fmtTokens(routing.publicModelMaxInputTokens) }} token</span>
                                    <span class="rules-cap">输出在规格上限内</span>
                                </div>
                            </td>
                            <td>
                                <span class="rules-cap result">够用就不升档</span>
                            </td>
                        </tr>
                        <tr :title="`渠道内挑模型：
① 模型评分：看「排行榜补录」页该列，高者优先；
② 官方来源：看「模型清单」页「精度判定」列，点名厂牌优先；
③ 同分挑规格最省的：看「池模型管理」页「最高可服务规格（按能力）」，再比上下文、输出；
④ 全平按网关池表成员原序。
没配模型评分的归「其他」组按最小够用兜底。-1017 结尾的和普通版是两个条目，各算各的。`">
                            <td>
                                <div class="rules-rule-name">
                                    <span class="rules-step-no">4</span>
                                    <div class="rules-rule-text">
                                        <b>挑模型</b>
                                        <span>模型评分高的优先 · 同分挑规格最省的</span>
                                    </div>
                                </div>
                            </td>
                            <td>
                                <div class="rules-caps">
                                    <span class="rules-cap">模型评分</span>
                                    <span class="rules-cap">官方来源</span>
                                    <span class="rules-cap">规格最省</span>
                                </div>
                            </td>
                            <td>
                                <span class="rules-cap result">没配分归「其他」组</span>
                            </td>
                        </tr>
                    </tbody>
                </table>
            </section>

            <div class="rules-notice info">
                两条硬规矩：按本轮上下文 / 输出选最小够用的规格（上下文与输出需求都不超过「对外模型」页的最大上下文 / 最大输出）；
                这个渠道没有能服务该规格的模型，就直接换渠道，不为规格硬换账号。
            </div>

            <div class="rules-notice info">
                另有三道能力门槛：带图请求看「视觉」，带工具的请求看「工具」（都是人工三态 &gt; 目录声明，运行时失败优先）；
                所有请求看「上下文」（估算超过 min(目录声明, 人工上限, 自动上限) 就跳过该条目）。
                人工值在「能力补录」页改，自动值由真实失败学习。
            </div>

            <div v-if="plan.pools.length === 0 && !loading" class="rules-empty">
                <span class="rules-empty-icon"><Icon name="flow" /></span>
                <p>还没有读到模型池</p>
                <span>点右上角「同步」回网关拉一次模型池与规格档</span>
            </div>

            <div v-else class="acct-scroll rules-scroll">
                <section class="rules-card">
                    <header class="rules-card-head">
                        <div class="rules-card-ident">
                            <span class="rules-badge">规</span>
                            <div class="rules-card-text">
                                <span class="rules-card-title">规格表</span>
                                <span class="rules-card-desc" title="token = 模型数文字的单位，20 万 token 约等于一本长篇小说">请求越小，越先用小规格 · 20 万 token 约等于一本长篇小说</span>
                            </div>
                        </div>
                        <span class="rules-pill">{{ plan.tiers.length }} 条规格</span>
                    </header>
                    <table class="rules-table">
                        <colgroup>
                            <col class="c-tier" />
                            <col class="c-ctx" />
                            <col class="c-out" />
                            <col class="c-enter" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>规格</th>
                                <th class="num">上下文窗口</th>
                                <th class="num">最大输出 Token</th>
                                <th>什么时候用这条规格</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="(tier, index) in plan.tiers" :key="tier.id">
                                <td><span class="rules-tier">{{ index + 1 }}</span></td>
                                <td class="num" :title="String(tier.context)">{{ fmtTokens(tier.context) }}</td>
                                <td class="num" :title="String(tier.output)">{{ fmtTokens(tier.output) }}</td>
                                <td :title="tier.enter || '—'"><span class="rules-clip">{{ tier.enter || '—' }}</span></td>
                            </tr>
                        </tbody>
                    </table>
                </section>

                <section class="rules-card">
                    <header class="rules-card-head">
                        <div class="rules-card-ident">
                            <span class="rules-badge">模</span>
                            <div class="rules-card-text">
                                <span class="rules-card-title">每个渠道有哪些模型，最高能用哪条规格</span>
                                <span class="rules-card-desc">按渠道顺序排 · 「最高用哪条规格」= 这个模型最多能服务到哪一条</span>
                            </div>
                        </div>
                        <span class="rules-pill">{{ modelRows.length }} 个模型</span>
                    </header>
                    <table class="rules-table">
                        <colgroup>
                            <col class="c-provider" />
                            <col class="c-model" />
                            <col class="c-ctx" />
                            <col class="c-out" />
                            <col class="c-caps" />
                            <col class="c-tier" />
                            <col class="c-accounts" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>渠道</th>
                                <th>模型</th>
                                <th class="num">上下文窗口</th>
                                <th class="num">最大输出 Token</th>
                                <th>会什么</th>
                                <th>最高用哪条规格</th>
                                <th class="num">账号数</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in modelRows" :key="row.provider + '|' + row.model">
                                <td>
                                    <div class="rules-ch" :title="providerLabel(row.provider)">
                                        <ProviderLogo :provider="row.provider" :label="providerLabel(row.provider)" :size="20" :radius="5" />
                                        <span class="rules-ch-name">{{ providerLabel(row.provider) }}</span>
                                    </div>
                                </td>
                                <td>
                                    <div class="rules-model-line">
                                        <ModelName :provider="row.provider" :model="row.model" />
                                        <span
                                            v-if="row.catalogState !== 'ok'"
                                            class="rules-state"
                                            :title="row.catalogState === 'disabled'
                                                ? '这个模型在渠道上已停用，调度时会被跳过'
                                                : '模型清单里没有这个 id，池里的成员名可能已经过期'"
                                        >{{ row.catalogState === 'disabled' ? '已停用' : '目录无此模型' }}</span>
                                    </div>
                                </td>
                                <td class="num" :title="String(row.capabilities?.maxInputTokens ?? '')">
                                    {{ fmtTokens(row.capabilities?.maxInputTokens) }}
                                </td>
                                <td class="num" :title="String(row.capabilities?.maxOutputTokens ?? '')">
                                    {{ fmtTokens(row.capabilities?.maxOutputTokens) }}
                                </td>
                                <td>
                                    <div class="rules-caps">
                                        <span class="rules-cap" :class="{ on: row.capabilities }">文本</span>
                                        <span class="rules-cap" :class="{ on: row.capabilities?.supportsImages }">视觉</span>
                                        <span class="rules-cap" :class="{ on: row.capabilities?.supportsReasoning }">思考</span>
                                        <span class="rules-cap" :class="{ on: row.capabilities?.supportsToolCall }">工具</span>
                                    </div>
                                </td>
                                <td>
                                    <span v-if="row.maxTier" class="rules-tier" :class="`t${row.maxTier}`">第{{ row.maxTier }}条</span>
                                    <span v-else class="rules-muted">—</span>
                                </td>
                                <td class="num">{{ (plan.pools.reduce((sum, pool) => sum + (pool.members ?? []).filter(member => member.provider === row.provider && member.model === row.model).reduce((sum2, member) => sum2 + (member.accounts ?? []).length, 0), 0)) }}</td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="acct-footer rules-footer">
                <div class="footer-notes">
                    <span class="footer-note">跨渠道取用顺序：尝试顺序（本单可服务条目的最小规格档，小规格先试，1 起）→ 模型评分 → 实测健康分（有实测且差距到阈值可越档）→ 官方来源 → 换号档 → 进行中平局 → 选账号</span>
                    <span class="footer-note">只读说明页 · 分数去「排行榜补录」页改，其他数字去「运行参数」页</span>
                </div>
                <button type="button" class="btn small" title="打开「运行参数」页改数字" @click="goParams">去运行参数页改 →</button>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 路由规则页：白卡 + 规则行（规则名 → 判定条件 → 处置结果） ──────
   令牌统一取 styles.css 的 :root；本页只做版式，不改取数逻辑。 */

.rules-panel {
    min-width: 0;
}

/* 卡头：标题 13px/600 + 说明 12px，右侧刷新动作 */
.rules-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 12px 16px 10px;
    border-bottom: 1px solid var(--line);
    border-top-left-radius: 11px;
    border-top-right-radius: 11px;
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.rules-head-main {
    min-width: 0;
}

.rules-title-line {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.rules-title {
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
}

.rules-count {
    color: var(--muted);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 只读徽标：品牌软底细边，与本组只读页同一口径 */
.rules-ro {
    flex: none;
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
}

.rules-sub {
    margin: 3px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
}

.rules-head-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
    padding-top: 1px;
}

/* 筛选条 */
.rules-toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    padding: 9px 16px;
    border-bottom: 1px solid var(--line);
}

.rules-field {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.rules-field-label {
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    white-space: nowrap;
}

.rules-search {
    width: 220px;
}

.rules-toolbar-note {
    margin-left: auto;
    overflow: hidden;
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

/* 白卡：1px 柔边 + 12px 圆角 + 顶部内高光 + 远处淡影，卡与卡之间 10px */
.rules-card {
    margin: 10px 16px 0;
    overflow: hidden;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 52%, #fafbfe 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
}

.rules-card:last-child {
    margin-bottom: 10px;
}

.rules-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 12px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.rules-card-ident {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
}

.rules-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 24px;
    width: 24px;
    height: 24px;
    border-radius: 7px;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    font-size: 12px;
    font-weight: 700;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 0 0 3px rgba(79, 70, 229, 0.05);
}

.rules-card-text {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.rules-card-title {
    flex: none;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
}

.rules-card-desc {
    overflow: hidden;
    color: var(--muted);
    font-size: 12px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

/* 细胶囊：条件 / 结果 / 能力位共用（软底 + 细边 + 顶部内高光） */
.rules-pill {
    display: inline-flex;
    align-items: center;
    height: 19px;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 99px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8);
}

.rules-cap {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 19px;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 99px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--text-soft);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8);
}

.rules-cap.result {
    border-color: #c7d2fe;
    background: linear-gradient(180deg, #f5f7ff 0%, #eef2ff 100%);
    color: var(--brand);
}

.rules-cap.on {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
}

/* 能力位「会」的再加一枚实心圆点：不单靠颜色区分开 / 关 */
.rules-cap.on::before {
    content: '';
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: currentColor;
}

/* 表：表头 11.5/600 次要色 + 字距，正文 12.5，行高 38–44，悬停淡蓝 */
.rules-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
}

.rules-table th {
    position: static;
    height: 34px;
    padding: 0 10px;
    border-top: 0;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-align: left;
    white-space: nowrap;
}

.rules-table th.num {
    text-align: right;
}

.rules-table td {
    height: 38px;
    padding: 4px 10px;
    overflow: hidden;
    border-bottom: 1px solid #f2f4f7;
    color: var(--text-soft);
    font-size: 12.5px;
    vertical-align: middle;
}

.rules-table tbody tr:hover td {
    background: #f3f7ff;
}

.rules-table tbody tr:last-child td {
    border-bottom: 0;
}

.rules-table td.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

/* 规则行：名字列带序号 + 一句摘要，条件 / 结果胶囊横排 */
.rules-rule-table col.c-name {
    width: 30%;
}

.rules-rule-table col.c-cond {
    width: 52%;
}

.rules-rule-table col.c-result {
    width: 18%;
}

.rules-rule-table td {
    height: 44px;
}

/* 步骤行：首格一条品牌细脊，四步读起来像一段流程 */
.rules-rule-table tbody tr td:first-child {
    box-shadow: inset 3px 0 0 rgba(79, 70, 229, 0.35);
}

.rules-rule-name {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    min-width: 0;
}

.rules-step-no {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 20px;
    width: 20px;
    height: 20px;
    margin-top: 1px;
    border-radius: 999px;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    font-size: 11px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.05);
}

.rules-rule-text {
    min-width: 0;
}

.rules-rule-text b {
    display: block;
    color: var(--text);
    font-size: 12.5px;
    font-weight: 600;
    line-height: 1.35;
}

.rules-rule-text span {
    display: block;
    overflow: hidden;
    margin-top: 1px;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.rules-caps {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
    min-width: 0;
}

/* 规格列 / 规格胶囊：列宽按百分比，两张表各自一套（档位表 / 渠道表） */
.rules-table col.c-tier {
    width: 16%;
}

.rules-table col.c-ctx {
    width: 18%;
}

.rules-table col.c-out {
    width: 20%;
}

.rules-table col.c-enter {
    width: 46%;
}

.rules-table col.c-provider {
    width: 26%;
}

.rules-table col.c-model {
    width: 42%;
}

.rules-table col.c-caps {
    width: 20%;
}

.rules-table col.c-accounts {
    width: 12%;
}

.rules-tier {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 20px;
    height: 19px;
    padding: 0 7px;
    border-radius: 99px;
    background: #f1f3f8;
    color: #475569;
    font-size: 10.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.rules-tier.t1 {
    background: #fef2f2;
    color: #b91c1c;
}

.rules-tier.t2 {
    background: #fff7ed;
    color: #b45309;
}

.rules-tier.t3 {
    background: #fefce8;
    color: #a16207;
}

.rules-tier.t4 {
    background: #eff6ff;
    color: #1d4ed8;
}

.rules-tier.t5 {
    background: #ecfdf5;
    color: #047857;
}

.rules-tier.t6 {
    background: #f5f3ff;
    color: #6d28d9;
}

.rules-clip {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.rules-muted {
    color: var(--muted);
    font-size: 11.5px;
}

.rules-ch {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
}

.rules-ch-name {
    overflow: hidden;
    color: var(--text-soft);
    font-size: 12.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.rules-model-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    overflow: hidden;
}

.rules-state {
    flex: 0 0 auto;
    height: 18px;
    padding: 0 6px;
    border: 1px solid #f6c9c9;
    border-radius: 99px;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
    font-size: 10px;
    line-height: 16px;
    white-space: nowrap;
}

/* 提示条：细框浅底，字号 12 */
.rules-notice {
    margin: 10px 16px 0;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: linear-gradient(180deg, #fbfcff 0%, #f6f9fe 100%);
    color: var(--text-soft);
    font-size: 12px;
    line-height: 1.6;
}

.rules-notice.info {
    border-color: #c4e5f8;
    background: linear-gradient(180deg, #f5fbff 0%, #eaf6ff 100%);
    color: #075985;
    box-shadow: inset 3px 0 0 rgba(3, 105, 161, 0.35);
}

/* 空态：图标光晕 + 极淡流光，不整块灰 */
.rules-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    margin: 10px 16px;
    padding: 44px 16px;
    border: 1px dashed #dfe5f1;
    border-radius: var(--radius);
    background-color: #fbfcff;
    background-image:
        radial-gradient(260px 120px at 50% 0%, rgba(79, 70, 229, 0.06) 0%, rgba(79, 70, 229, 0) 72%),
        linear-gradient(100deg, rgba(255, 255, 255, 0) 22%, rgba(99, 102, 241, 0.05) 46%, rgba(255, 255, 255, 0) 70%),
        linear-gradient(180deg, #ffffff 0%, #f8faff 100%);
    background-repeat: no-repeat;
    background-size: auto, 220% 100%, auto;
    animation: rules-empty-sheen 1.6s ease 0.15s 1 both;
    text-align: center;
}

.rules-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 42px;
    height: 42px;
    margin-bottom: 4px;
    border: 1px solid #e0e7ff;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.05),
        0 10px 22px -14px rgba(79, 70, 229, 0.5);
}

.rules-empty-icon :deep(.nav-icon) {
    width: 20px;
    height: 20px;
    opacity: 1;
}

.rules-empty p {
    margin: 0;
    color: var(--text-soft);
    font-size: 13px;
    font-weight: 600;
}

.rules-empty span {
    color: var(--muted);
    font-size: 12px;
}

@keyframes rules-empty-sheen {
    0% {
        background-position: 0 0, 130% 0, 0 0;
    }

    100% {
        background-position: 0 0, -30% 0, 0 0;
    }
}

/* 系统要求减少动态效果时：空态流光停住 */
@media (prefers-reduced-motion: reduce) {
    .rules-empty {
        animation: none;
    }
}

.rules-scroll {
    padding-bottom: 2px;
}

.rules-footer {
    margin-top: 10px;
    padding: 8px 16px;
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
    font-size: 11.5px;
}

/* 页脚左侧两条说明并排占满剩余宽度，右侧「去运行参数页改」按钮不被压缩 */
.rules-footer .footer-notes {
    display: flex;
    align-items: center;
    gap: 12px;
    flex: 1 1 auto;
    min-width: 0;
}

.rules-footer .footer-notes .footer-note {
    flex: 0 1 auto;
    min-width: 0;
}

.rules-footer .btn.small {
    flex: 0 0 auto;
}
</style>
