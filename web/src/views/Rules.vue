<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import { ensureIcons } from '../icons.js';
import { fetchConfig, fetchGroupPlan, forceRefresh } from '../api.js';
import { fmtTokens, fmtClock } from '../format.js';
import { ensureChannelMeta, providerLabel, providerRank } from '../composables/useChannelMeta.js';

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
        <section class="acct-panel">
            <div class="acct-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="渠道 / 模型…"
                        class="acct-search"
                    />
                </div>
                <span class="muted-text acct-toolbar-note">
                    尝试顺序 → 模型评分 → 实测健康分 → 官方来源 → 选号 → 定规格 · 共 {{ plan.tiers.length }} 条规格 · {{ modelRows.length }} 个模型
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读本后台的规则数据" @click="refreshLocal">刷新</button>
                    <button class="btn small" :disabled="loading" title="回 Agent2API 网关重拉模型池和模型评分" @click="syncNow">同步</button>
                </div>
            </div>

            <div class="plan-steps">
                <div class="plan-step" title="选路排序从主到次：
① 尝试顺序（1 起）：看「调度排名」页「尝试顺序」列——按渠道内最小启用模型的上下文 / 输出规格档从小到大编号；小规格先试，大规格留兜底；同档并列；
② 模型评分：看「调度排名」页「模型评分」列（官转不扣，中转站按来源比例扣 5%–15%），高的优先；
③ 实测健康分：看「调度排名」页「实测健康分」列，近半衰期窗口的成功率与首字延迟，高的优先；样本不足按中性分；
④ 官方来源：看「模型清单明细」页「精度判定」列，点名厂牌 = 1，无法确认 = 0；官方渠道上「未收录该模型」的仍算 1；
⑤ 换号档：看「调度排名」页「换号档」列（活跃号直连 0 > 首次激活 1 > 换号 2，组内平局防反复换号）；
⑥ 进行中平局：看「调度排名」页「进行中 / 最久没服务」列，再平按渠道名。
口径可切：「运行参数」页「渠道优先顺序」选 capDesc 就退回老口径（直接按模型评分高的先上）。
先踢掉的：并发满（每渠道 {{ routing.maxInFlightPerChannel ?? '—' }} 个）、正在换号、失败冷却中的渠道。
另有三道能力门槛：⑨ 视觉够（只挡带图请求，人工三态 > 目录声明，运行时失败优先）、⑩ 工具够（只挡带工具请求，人工三态 > 目录声明，运行时账号标记逐号跳过）、⑪ 上下文够（请求估算超过 min(目录声明, 人工上限, 自动上限) 就跳过）；人工值在「能力补录」页改。">
                    <span class="plan-step-num">1</span>
                    <div>
                        <b>先选渠道</b>
                        <span>按「尝试顺序 → 模型评分 → 实测健康分 → 官方来源」排 · 每个键去哪看，悬停有完整指向</span>
                    </div>
                </div>
                <div class="plan-step" title="账号要过 8 项检查才算可用，一项不过就出局：
① 账号存在 ② 启用 ③ 有凭证 ④ 没要重登 ⑤ 没过期 ⑥ 网关侧没冷却 ⑦ 本侧没冷却（429 额度 {{ routing.accountCooldownSec ?? 1800 }} 秒，上游时间更短不采信 / 401·未识别 403 长冷却 {{ routing.accountHardBlockSec ?? 3600 }} 秒 / 403 上游繁忙软冷却 {{ routing.accountCooldownSec ?? 1800 }} 秒 / 400 短冷却 60 秒 / 上游慢 {{ routing.slowAccountCooldownSec ?? 600 }} 秒）⑧ 没限流；
再加第 9 项：这个「渠道×模型×账号」的单号组在网关侧已就绪（同步快照超 10 分钟则放行）。
选号：优先沿用当前活跃号（换号档 0，不换号），没有才从游标位置轮换挑下一个。
换号两段式：拿锁 → 换 → 再锁 {{ routing.switchLockSec ?? 1800 }} 秒（同渠道两次换号至少隔这么久；首次激活同样上锁）；
同渠道失败不换号，换渠道重试（任意失败 → 该渠道另加换号锁 {{ routing.callFailSwitchLockSec ?? 600 }} 秒，锁期内同渠道不换号；429 → 号冷却 {{ routing.accountCooldownSec ?? 1800 }} 秒，上游时间更短不采信；403 上游繁忙 → 号冷却 + 换渠道重试；5xx → 渠道退避 10 秒）。
上游慢（超过 {{ routing.slowFirstByteSec ?? 60 }} 秒没首块 / 完整响应）→ 渠道退避 {{ routing.slowChannelBackoffSec ?? 120 }} 秒 + 号冷却 {{ routing.slowAccountCooldownSec ?? 600 }} 秒，换渠道重试；已开始输出的流不中断。
每项检查去哪看：账号自身状态（①–⑤、⑧）看「账号与余额」；冷却、进行中、换号锁看「实时状态」；单号组就绪看「模型网关通道」；「调度排名」页「可选账号」列看该渠道×模型挂了多少号（未过检查项筛选）。">
                    <span class="plan-step-num">2</span>
                    <div>
                        <b>再选账号</b>
                        <span>8 项检查全过才算可用（启用 / 凭证 / 没重登 / 没过期 / 双侧冷却 / 没限流）+ 单号组就绪 · 悬停看全部检查项与换号规矩</span>
                    </div>
                </div>
                <div class="plan-step" title="档位只做硬门槛，不参与挑模型：
请求越小越先用小规格；上下文超过 {{ fmtTokens(routing.tierUpgradeContext) }} 必须 ≥1M 档，输出超过最高档才兜底挑最大输出的模型。">
                    <span class="plan-step-num">3</span>
                    <div>
                        <b>定规格</b>
                        <span>请求越小越先用小规格 · 超过 {{ fmtTokens(routing.tierUpgradeContext) }} token 才换更大的规格</span>
                    </div>
                </div>
                <div class="plan-step" title="渠道内挑模型：
① 模型评分：看「排行榜补录」页该列，高者优先；
② 官方来源：看「模型清单明细」页「精度判定」列，点名厂牌优先；
③ 同分挑规格最省的：看「能力档位」页「最高可服务规格（按能力）」，再比上下文、输出；
④ 全平按网关池表成员原序。
没配模型评分的归「其他」组按最小够用兜底。-1017 结尾的和普通版是两个条目，各算各的。">
                    <span class="plan-step-num">4</span>
                    <div>
                        <b>挑模型</b>
                        <span>模型评分高的优先 · 同分挑规格最省的 · 没配分的归「其他」组 · 每个键去哪看，悬停有完整指向</span>
                    </div>
                </div>
            </div>

            <div class="plan-notice info">
                两条硬规矩：请求超过 {{ fmtTokens(routing.tierUpgradeContext) }} token 必须换更大的规格；
                这个渠道没有能服务该规格的模型，就直接换渠道，不为规格硬换账号。
            </div>

            <div class="plan-notice info">
                另有三道能力门槛：带图请求看「视觉」，带工具的请求看「工具」（都是人工三态 &gt; 目录声明，运行时失败优先）；
                所有请求看「上下文」（估算超过 min(目录声明, 人工上限, 自动上限) 就跳过该条目）。
                人工值在「能力补录」页改，自动值由真实失败学习。
            </div>

            <div v-if="plan.pools.length === 0 && !loading" class="empty acct-empty">还没有读到模型池，点右上角「同步」试试</div>

            <div v-else class="acct-scroll">
                <section class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">规</div>
                            <div>
                                <div class="channel-name">规格表：请求越小，越先用小规格</div>
                                <div class="channel-id">token = 模型数文字的单位，20 万 token 约等于一本长篇小说</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ plan.tiers.length }} 条规格</span>
                        </div>
                    </div>
                    <table class="plan-table plan-tier-table">
                        <colgroup>
                            <col class="c-tier" />
                            <col class="c-ctx" />
                            <col class="c-out" />
                            <col class="c-enter" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>规格</th>
                                <th>上下文窗口</th>
                                <th>最大输出 Token</th>
                                <th>什么时候用这条规格</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="(tier, index) in plan.tiers" :key="tier.id">
                                <td><span class="plan-tier" :class="tier.id">第{{ index + 1 }}条</span></td>
                                <td class="num" :title="String(tier.context)">{{ fmtTokens(tier.context) }}</td>
                                <td class="num" :title="String(tier.output)">{{ fmtTokens(tier.output) }}</td>
                                <td>{{ tier.enter || '—' }}</td>
                            </tr>
                        </tbody>
                    </table>
                </section>

                <section class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">模</div>
                            <div>
                                <div class="channel-name">每个渠道有哪些模型，最高能用哪条规格</div>
                                <div class="channel-id">按渠道顺序排 · 「最高用哪条规格」= 这个模型最多能服务到哪一条</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ modelRows.length }} 个模型</span>
                        </div>
                    </div>
                    <table class="plan-table plan-rule-table">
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
                                <th>上下文窗口</th>
                                <th>最大输出 Token</th>
                                <th>会什么</th>
                                <th>最高用哪条规格</th>
                                <th>账号数</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in modelRows" :key="row.provider + '|' + row.model">
                                <td>
                                    <div class="plan-ch">
                                        <ProviderLogo :provider="row.provider" :label="providerLabel(row.provider)" :size="20" :radius="5" />
                                        <span class="account-name">{{ providerLabel(row.provider) }}</span>
                                    </div>
                                </td>
                                <td>
                                    <div class="plan-model-line">
                                        <ModelName :provider="row.provider" :model="row.model" />
                                        <span
                                            v-if="row.catalogState !== 'ok'"
                                            class="state-badge"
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
                                    <div class="cap-cell">
                                        <span class="cap" :class="{ on: row.capabilities }">文本</span>
                                        <span class="cap" :class="{ on: row.capabilities?.supportsImages }">视觉</span>
                                        <span class="cap" :class="{ on: row.capabilities?.supportsReasoning }">思考</span>
                                        <span class="cap" :class="{ on: row.capabilities?.supportsToolCall }">工具</span>
                                    </div>
                                </td>
                                <td>
                                    <span v-if="row.maxTier" class="plan-tier" :class="`t${row.maxTier}`">第{{ row.maxTier }}条</span>
                                    <span v-else class="muted-text">—</span>
                                </td>
                                <td class="num">{{ (plan.pools.reduce((sum, pool) => sum + (pool.members ?? []).filter(member => member.provider === row.provider && member.model === row.model).reduce((sum2, member) => sum2 + (member.accounts ?? []).length, 0), 0)) }}</td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="acct-footer">
                <span class="footer-note">跨渠道取用顺序：尝试顺序（小规格先试，1 起）→ 模型评分 → 实测健康分 → 官方来源 → 换号档 → 进行中平局 → 选账号</span>
                <span class="footer-note">只读说明页 · 分数去「排行榜补录」页改，其他数字去「运行参数」页</span>
            </div>
        </section>
    </div>
</template>