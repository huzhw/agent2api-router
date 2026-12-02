<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchConfig } from '../api.js';
import { fmtClock, fmtDuration, fmtTokens } from '../format.js';
import {
    FIXED_FAILURE_SEC,
    ROUTING_DURATION_DEFAULTS,
    CONTEXT_CAP_MIN_TOKENS,
    GROUP_SNAPSHOT_STALE_SEC
} from '../../../shared/failureDurations.js';

/**
 * 换号规则页（大白话只读）：一次请求的完整旅程，竖向流程轴从上往下走——
 * ① 定需求 → ② 渠道候选（10 关 + 10 项检查）→ ③ 挑模型与排序 → ④ 定号与换号（本页主角）→ ⑤ 失败与重试。
 * 每环三件套：环名 + 干什么 + 出口（彩色标签写清「过了去哪、挂了去哪」）。
 * 数字全部实时读路由配置；配置没配的键按代码里的默认值显示（与 scheduler / proxy 同一口径）。
 * 规则本体在 server/src 的 scheduler.js（选路排序）/ channelState.js（换号锁与冷却）/ proxy.js（失败分级与重试）。
 * 渠道专属规则与各种固定时长统一在 shared/failureDurations.js（前后端同一份），
 * 页面兜底与固定值都从这里读；改时长只改那一个文件。
 * 注意：悬停长说明必须走 :title 绑定——普通 title 属性里写 {{ }} 不会插值，数字统一在 stageTitles 里拼好。
 */
const REFRESH_MS = 60 * 1000;

const routing = ref({});
const loading = ref(false);
const updatedAt = ref(0);
let timer = null;

async function refreshLocal() {
    loading.value = true;
    try {
        const payload = await fetchConfig();
        routing.value = payload.routing ?? {};
        updatedAt.value = Date.now();
    } catch {
        // 读不到就保留上次数据（首帧空对象时按默认值显示）
    } finally {
        loading.value = false;
    }
}

/**
 * 数值取值：只有没配（null / undefined / NaN）才用默认；显式 0 照用。
 * 后端 routingStore 允许 0，调度器 / proxy 用 ?? 取值，0 是有效配置（例如把换号锁关掉）；
 * 把 0 当没配会让页面显示 20 秒、实际却是 0 秒，口径对不上。
 */
function numOr(value, fallback) {
    if (value === null || value === undefined) {
        return fallback;
    }
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
}

/**
 * 页面用到的全部生效值：与后端取值口径一一对应。
 * - 0 照用（换号锁 / 冷却 / 排队都可以配 0）；
 * - 字符折算比、默认输出量为 0 时后端会回落到默认值，这里同样回落；
 * - 重试次数后端 Math.max(1, …)，页面也按至少 1 次显示。
 */
const eff = computed(() => {
    const r = routing.value;
    const tiers = Array.isArray(r.tiers) && r.tiers.length > 0 ? r.tiers : [];
    const charsPerToken = numOr(r.estimateCharsPerToken, 1.5);
    const defaultMaxTokens = numOr(r.defaultMaxTokens, 16000);
    return {
        lock: numOr(r.switchLockSec, ROUTING_DURATION_DEFAULTS.switchLockSec),
        maxInFlight: numOr(r.maxInFlightPerChannel, 2),
        acctCd: numOr(r.accountCooldownSec, ROUTING_DURATION_DEFAULTS.accountCooldownSec),
        hardCd: numOr(r.accountHardBlockSec, ROUTING_DURATION_DEFAULTS.accountHardBlockSec),
        backoff: numOr(r.channelBackoffSec, ROUTING_DURATION_DEFAULTS.channelBackoffSec),
        slowSec: numOr(r.slowFirstByteSec, ROUTING_DURATION_DEFAULTS.slowFirstByteSec),
        slowBackoff: numOr(r.slowChannelBackoffSec, ROUTING_DURATION_DEFAULTS.slowChannelBackoffSec),
        slowAcctCd: numOr(r.slowAccountCooldownSec, ROUTING_DURATION_DEFAULTS.slowAccountCooldownSec),
        attempts: Math.max(1, numOr(r.proxyAttempts, 3)),
        queueSec: numOr(r.queueTimeoutSec, ROUTING_DURATION_DEFAULTS.queueTimeoutSec),
        routeEmptyRetry: numOr(r.routeEmptyRetrySec, ROUTING_DURATION_DEFAULTS.routeEmptyRetrySec),
        contextCap: numOr(r.contextCapSec, ROUTING_DURATION_DEFAULTS.contextCapSec),
        permanentCd: numOr(r.permanentBlockSec, ROUTING_DURATION_DEFAULTS.permanentBlockSec),
        featureBlock: numOr(r.featureBlockSec, ROUTING_DURATION_DEFAULTS.featureBlockSec),
        retryWindow: numOr(r.retryBudgetWindowSec, ROUTING_DURATION_DEFAULTS.retryBudgetWindowSec),
        retryRatio: numOr(r.retryBudgetRatio, 0.2),
        charsPerToken: charsPerToken > 0 ? charsPerToken : 1.5,
        defaultMaxTokens: defaultMaxTokens > 0 ? defaultMaxTokens : 16000,
        upgradeCtx: numOr(r.tierUpgradeContext, 200000),
        tierOutputCap: numOr(r.tierOutputCap, 64000),
        tierEstimateSafety: numOr(r.tierEstimateSafety, 1.5),
        tierEstimateWindow: numOr(r.tierEstimateWindow, 50),
        escalateCount: numOr(r.rateLimitEscalateCount, 5),
        escalateWindow: numOr(r.rateLimitEscalateWindowSec, ROUTING_DURATION_DEFAULTS.rateLimitEscalateWindowSec),
        escalateBlock: numOr(r.rateLimitEscalateBlockSec, ROUTING_DURATION_DEFAULTS.rateLimitEscalateBlockSec),
        tierFirst: tiers[0]?.context ?? 300000,
        tierTop: tiers[tiers.length - 1]?.context ?? 1000000
    };
});

/** 五环导航：锚点跳转，页面再长也能一眼看到自己在哪一环。 */
const stages = [
    { id: 'sw-stage-1', label: '定需求' },
    { id: 'sw-stage-2', label: '渠道候选' },
    { id: 'sw-stage-3', label: '挑模型排序' },
    { id: 'sw-stage-4', label: '定号换号' },
    { id: 'sw-stage-5', label: '失败重试' }
];

/** 排队策略是否「忙时排队」：queue 取值算排队，其他取值一律直接拒。 */
function isQueuePolicy(value) {
    return String(value || 'queue') === 'queue';
}

/**
 * 没渠道可接时的兜底一句话：两种策略业务含义不同，逐支写，不拼三元。
 * queue = 排队等位等渠道空出来（每 500ms 重选一次）；其他 = 忙时当场回 429。
 */
const overflowLine = computed(() => {
    if (isQueuePolicy(routing.value.overflowPolicy)) {
        return `排队最多等 ${eff.value.queueSec} 秒，超时回 429「没有可用渠道」（排队期间每 500ms 重选一次）`;
    }
    return '不排队，忙时直接回 429「没有可用渠道」';
});

/** 各环的悬停长说明：配置数字实时拼进文案；必须 :title 绑定，普通属性不插值。 */
const stageTitles = computed(() => {
    const e = eff.value;
    const stage1 = `① 上下文：消息字符数 ÷ ${e.charsPerToken}（宁多勿少，向上取整；每条消息另加 8 字开销）；\n② 输出要多少（三个里取最小的那个）：\n    · 客户端说要多大：请求里的 max_tokens / max_completion_tokens；不传按 ${fmtTokens(e.defaultMaxTokens)} 算\n    · 最近实际吐多大：每个「渠道×模型」留最近 ${e.tierEstimateWindow} 条成功请求的真实输出，取第 95% 大的那条再乘 ${e.tierEstimateSafety}（样本不足就跳过这条）\n    · 封顶：输出要多少最多算到 ${fmtTokens(e.tierOutputCap)}，防止个别超长请求把档位顶上去\n③ 定档：上下文没超 ${fmtTokens(e.upgradeCtx)} 按 ${fmtTokens(e.tierFirst)} 的上下文门槛算，超了按 ${fmtTokens(e.tierTop)} 算；再按输出要多少顺次找第一条「上下文够 && 输出够」的规格；\n④ 输出比最大规格还大：不卡档位，渠道内改挑输出最大的条目兜底。`;
    const stage2 = `渠道候选 10 关（全过才有票，逐关淘汰）：\n① 档位够：模型池号（人工指定优先）≥ 这个请求要的档；\n② 没停用：「模型清单明细」里没被停用（目录没同步时放行）；\n③ 条目没被排除：不在 route_empty 的临时排除期（能力未声明 ${fmtDuration(FIXED_FAILURE_SEC.routeEmptyCapabilityExclude * 1000)} / 其它 ${fmtDuration(e.routeEmptyRetry * 1000)}），每百万 token 价没超上限；\n④ 有号可用：该「渠道×模型」下至少 1 个账号过 10 项检查；\n⑤ 并发没满：进行中 < ${e.maxInFlight}（跨池跨模型合计）；\n⑥ 没在换号：换号互斥；\n⑦ 渠道没冷却：5xx / 连不上 / 返回非 JSON 的退避（${e.backoff} 秒）、慢请求退避（${e.slowBackoff} 秒）都已到期；\n⑧ 换号档放行：活跃号能接这个请求 / 渠道还没活跃号 / 进行中清零且锁空闲——三选一；\n⑨ 视觉够（只挡带图请求）：人工三态（跟随目录 / 有 / 无）优先于目录声明，运行时图片屏蔽始终优先；\n⑩ 上下文够：请求估算 ≤ min(目录声明, 人工上限, 自动上限)，超了跳过该条目。\n活跃号接不了这个请求且进行中没清零时，宁可整渠道不接，也不硬换号。`;
    const stage3 = `渠道内先挑「代表模型」：模型评分高 → 官方来源 → 档位最小（人工指定优先，最小够用）→ 上下文最小 → 输出最小 → 池内顺位。\n再跨渠道排主次：尝试顺序（1 起，按渠道内最小启用模型的上下文/输出规格档从小到大）→ 模型评分 → 实测健康分 → 官方来源 → 换号档（直连 > 激活 > 换号）→ 进行中最少 → 最久没服务 → 渠道名。\n口径可切：「运行参数」页「渠道优先顺序」选 capDesc 就退回老口径（直接按模型评分高的先上）。\n档位装不下时渠道内反过来：谁输出大挑谁；跨渠道仍按上面的键排序。`;
    const stage4 = `选号三档（从轻到重）：\n① 活跃号直连——活跃号能接这个请求直接用，不算换号（只在活跃号能服务的模型条目里挑）；\n② 首次激活——渠道还没活跃号，第一次给它定号，同样上锁 ${fmtDuration(e.lock * 1000)}；\n③ 换号——渠道内最后手段，两段式：拿锁（没在换号 + 锁空闲 + 进行中清零）→ 换 → 再锁 ${fmtDuration(e.lock * 1000)}（同渠道两次换号至少隔这么久）。\n挑号：从轮换游标位置起挑下一个过检查的号，挑之前再核 8 项检查（单号组不重核），全不中整个请求重选。`;
    const stage5 = `失败分级（撞错谁歇多久）：\n429 限流 / 额度不足 → 该号冷却 ${e.acctCd} 秒；同一个渠道在 ${Math.round(e.escalateWindow / 60)} 分钟内累计撞满 ${e.escalateCount} 次（不区分账号）就升级成锁 ${fmtDuration(e.escalateBlock * 1000)}（0 次阈值 = 不升级）；\n401 / 未识别 403 被拒 → 该号长冷却 ${e.hardCd} 秒（不影响同渠道其他号）；\n403 上游繁忙（系统繁忙 / 使用人数较多 / 请稍后重试）→ 该号冷却 ${e.acctCd} 秒，本单换号重试（换号锁没到期时换渠道）；\nLobsterAI 风控码 40302 → 该号锁 ${fmtDuration(FIXED_FAILURE_SEC.lobsteraiAccountFreeze * 1000)} + 整渠道退避 ${fmtDuration(FIXED_FAILURE_SEC.lobsteraiChannelFreeze * 1000)}（固定值，不抖动），本单换渠道重试；\nLoomy 上游 4xx（400 / 413 / 422，错误码以 _upstream 结尾）→ 该号锁 ${fmtDuration(FIXED_FAILURE_SEC.loomyAccountLock * 1000)} + 整渠道退避 ${fmtDuration(FIXED_FAILURE_SEC.loomyChannelBackoff * 1000)}（固定值），本单换渠道重试；\nTrae 传输失败（502，trae_transport / 文案「上游未接受本次请求」）→ 只排除该「渠道 × 模型」条目 ${fmtDuration(FIXED_FAILURE_SEC.traeModelExclude * 1000)}（固定值），同渠道其它模型照常，本单换渠道重试；\nTabbit 工具声明超预算（400 / 413 / 422，web_tools_invalid_request / 文案含「输入预算」）→ 本单换渠道；大请求（估算 ≥ ${CONTEXT_CAP_MIN_TOKENS / 10000} 万 token）记该条目 ${fmtDuration(e.contextCap * 1000)} 上下文上限；\n400 / 404（未命中渠道规则）→ 不重试、不冷却，把上游状态码原样回给客户端；\n单号组缺失 → 该号短冷却 ${fmtDuration(FIXED_FAILURE_SEC.noGroupCooldown * 1000)}（固定），本单换渠道重试；\n5xx / 连不上 / 返回非 JSON → 整渠道退避 ${e.backoff} 秒；\n上游响应慢（超过 ${e.slowSec} 秒没首块）→ 整渠道退避 ${e.slowBackoff} 秒 + 该号冷却 ${e.slowAcctCd} 秒；\n客户端先断开 / 流式中断 → 本次直接结束，不重试不冷却。\n失败后重新选路重试（最多 ${e.attempts} 次转发，可能同渠道换号），全失败回 502。\n没渠道可接：${overflowLine.value}。`;
    return { stage1, stage2, stage3, stage4, stage5 };
});

/**
 * 环 3 两段排序的完整口径：胶囊串（速览）与明细表（详情）共用这一份数据，
 * 胶囊悬停提示就是明细表「查什么」一列，改口径只改这里，不会两处说两样。
 */
const sortStages = computed(() => {
    return [
        {
            key: 'inner',
            label: '渠道内挑模型',
            lead: '每个有票渠道先选出「代表模型条目」，一个渠道只出一个代表',
            rows: [
                { k: '模型评分', pill: '模型评分高', d: '看「排行榜补录」页：\n① 先取这一行的「自定义分」\n② 没配就用 AIHOT 编程分\n③ 都没配归「其他」组垫底\n归类（展开成员里的「归到」）决定它算哪一行的分\n调度时按来源类型比例扣减：官转 0 / 自部署 -5% / 转售 -10% / 未证 -12% / 无法确认 -15%（调度排名页显示的是减完的分）' },
                { k: '官方来源', pill: '官方来源', d: '看「模型清单明细」页「精度判定」列：点名厂牌（如 GLM官方（智谱））= 1；「无法确认 · 无权重证据」或「无法确认 · 该渠道未见此模型托管记录」= 0。官方渠道上「未收录该模型」的，调度仍算 1' },
                { k: '档位最小', pill: '档位最小', d: '看「能力档位」页「最高可服务规格（按能力）」列（人工指定优先），挑最小够用的，省成本' },
                { k: '上下文最小', pill: '上下文最小', d: '看「模型清单明细」页「上下文窗口」列，小的优先' },
                { k: '输出最小', pill: '输出最小', d: '看「模型清单明细」页「最大输出 Token」列，小的优先' },
                { k: '池内顺位', pill: '池内顺位', d: '全平按网关池表成员原序：同一个池里，成员表从上往下排，小的优先（页面不单列显示）' }
            ],
            special: '输出需求比最大规格还大：每个渠道内改挑输出最大的条目（其他键让位）；跨渠道仍按上面的键正常排'
        },
        {
            key: 'cross',
            label: '跨渠道挑冠军',
            lead: '各渠道带着自己的代表条目同场比拼，选出冠军渠道',
            rows: [
                { k: '尝试顺序', pill: '尝试顺序', d: '看「调度排名」页「尝试顺序」列（1 起）：按渠道内最小启用模型的上下文 / 输出规格档从小到大编号\n小规格（小上下文 / 小输出）所在渠道先试，大规格留兜底；同档并列，同档内再比后面的键\n口径可切：「运行参数」页「渠道优先顺序」选 capDesc 就退回老口径（直接按模型评分高的先上）' },
                { k: '模型评分', pill: '模型评分高', d: '看「调度排名」页「模型评分」列（代表模型那一行）：官转不扣，中转站按来源比例扣 5%–15%；同一尝试顺序内评分高的优先' },
                { k: '实测健康分', pill: '实测健康分', d: '看「调度排名」页「实测健康分」列（代表模型那一行）：近半衰期窗口的成功率与首字延迟，高的优先\n样本不足按中性分；可在「运行参数」页关掉这一键' },
                { k: '官方来源', pill: '官方来源', d: '看「模型清单明细」页「精度判定」列（代表模型那一行）：点名厂牌 = 1，否则 0' },
                { k: '换号档', pill: '换号档', d: '看「调度排名」页「换号档」列：活跃号能直连 = 0，首次激活 = 1，要换号 = 2，小的优先。它排在实测健康分与官方来源后面——别的渠道同档更强照样换渠道，换号档只在同分内防反复换号', warn: true },
                { k: '进行中最少', pill: '进行中最少', d: '看「调度排名」页「进行中」列（与实时状态页同源）：该渠道此刻没跑完的请求数，少的优先' },
                { k: '最久没服务', pill: '最久没服务', d: '看「调度排名」页「最久没服务」列：上一单结束得最早的优先（轮流用）' },
                { k: '渠道名', pill: '渠道名', d: '看「调度排名」页「渠道」列：还平就按渠道名排序，纯兜底' }
            ],
            special: null
        }
    ];
});

/** 五环导航：滚动到对应环。不能用 href="#id"——这个站的 hash 是页面路由，改了会切页。 */
function scrollToStage(id) {
    const target = document.getElementById(id);
    if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

onMounted(() => {
    refreshLocal();
    timer = setInterval(refreshLocal, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    一次请求五环，从上往下走：定需求 → 渠道候选 → 挑模型排序 → 定号换号 → 失败重试
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" title="重读当前路由配置" @click="refreshLocal">刷新</button>
                </div>
            </div>

            <div class="plan-notice info">
                三条硬规矩：<b>换号是渠道内的最后手段</b>，同渠道两次换号至少隔 {{ fmtDuration(eff.lock * 1000) }}；失败重试会重新选路——5xx / 连不上 / 返回非 JSON
                整渠道退避，必然换渠道；429 / 401 / 未识别 403 / 400 只歇该号，原渠道仍可能入选并换号；403 上游繁忙会冷却该号并重试；
                没渠道可接时{{ overflowLine }}。
            </div>

            <nav class="plan-sw-nav" aria-label="五环导航">
                <button
                    v-for="(stage, idx) in stages"
                    :key="stage.id"
                    type="button"
                    class="plan-sw-nav-item"
                    @click="scrollToStage(stage.id)"
                >
                    <span class="plan-sw-nav-no">{{ idx + 1 }}</span>
                    {{ stage.label }}
                </button>
            </nav>

            <div class="plan-sw-flow">
                <!-- 环 1：定需求 -->
                <div id="sw-stage-1" class="plan-sw-stage">
                    <div class="plan-sw-axis">
                        <span class="plan-sw-num">1</span>
                        <span class="plan-sw-line"></span>
                    </div>
                    <div class="plan-sw-card" :title="stageTitles.stage1">
                        <div class="plan-sw-head">
                            <div>
                                <div class="plan-sw-title">先算这个请求多大（定需求）</div>
                                <div class="plan-sw-sub">上下文、输出各算多少，落到哪条规格 · 档位先做硬门槛，够用的条目里再优先小档（省成本）</div>
                            </div>
                        </div>
                        <div class="plan-sw-exit">
                            <span class="plan-sw-exit-label">出口</span>
                            <span class="sw-chip ok">算出规格 → 进第 2 环</span>
                            <span class="sw-chip warn">输出装不下 → 照走，第 3 环挑输出最大的兜底</span>
                        </div>
                        <table class="plan-table plan-switch-table">
                            <colgroup>
                                <col class="c-case" />
                                <col class="c-rule" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>算什么</th>
                                    <th>规矩</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr>
                                    <td>上下文</td>
                                    <td>消息字符数 ÷ {{ eff.charsPerToken }}（宁多勿少，向上取整；每条消息另加 8 字开销）</td>
                                </tr>
                                <tr>
                                    <td>输出要多少（三个取最小）</td>
                                    <td>① 客户端说要多大：请求里的 max_tokens / max_completion_tokens，不传按 {{ fmtTokens(eff.defaultMaxTokens) }} 算；<br />
                                        ② 最近实际吐多大：每个「渠道×模型」留最近 {{ eff.tierEstimateWindow }} 条成功请求的真实输出，取第 95% 大的那条再乘 {{ eff.tierEstimateSafety }}（样本不足跳过这条）；<br />
                                        ③ 封顶：最多算到 {{ fmtTokens(eff.tierOutputCap) }}，防止个别超长请求把档位顶上去</td>
                                </tr>
                                <tr>
                                    <td>定档</td>
                                    <td>上下文门槛：没超 {{ fmtTokens(eff.upgradeCtx) }} 按 {{ fmtTokens(eff.tierFirst) }} 算，超了按 {{ fmtTokens(eff.tierTop) }} 算；再按「输出要多少」顺次找第一条「上下文够 && 输出够」的规格</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>

                <!-- 环 2：渠道候选 -->
                <div id="sw-stage-2" class="plan-sw-stage">
                    <div class="plan-sw-axis">
                        <span class="plan-sw-num">2</span>
                        <span class="plan-sw-line"></span>
                    </div>
                    <div class="plan-sw-card" :title="stageTitles.stage2">
                        <div class="plan-sw-head">
                            <div>
                                <div class="plan-sw-title">渠道候选：10 关全过才有票</div>
                                <div class="plan-sw-sub">1–4、9–10 关淘汰模型条目 · 5–8 关淘汰整条渠道</div>
                            </div>
                        </div>
                        <div class="plan-sw-exit">
                            <span class="plan-sw-exit-label">出口</span>
                            <span class="sw-chip ok">有票的渠道 → 进第 3 环</span>
                            <span class="sw-chip danger">任一关不过 → 条目 / 整渠道出局</span>
                            <span class="sw-chip info">全场没票 → 第 5 环的排队 / 429 兜底</span>
                        </div>
                        <table class="plan-table plan-switch-table">
                            <colgroup>
                                <col class="c-gear" />
                                <col class="c-gate" />
                                <col class="c-check" />
                                <col class="c-why" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>关</th>
                                    <th>查什么</th>
                                    <th>怎么查</th>
                                    <th>不过的结局</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr>
                                    <td>1</td>
                                    <td>档位够</td>
                                    <td>模型池号（人工指定优先，没指定按能力自动定档）≥ 这个请求要的档；档位装不下时不卡这关</td>
                                    <td>淘汰该模型条目</td>
                                </tr>
                                <tr>
                                    <td>2</td>
                                    <td>没停用</td>
                                    <td>「模型清单明细」里这个模型不是「已停用」（目录还没同步时放行）</td>
                                    <td>淘汰该模型条目</td>
                                </tr>
                                <tr>
                                    <td>3</td>
                                    <td>条目没被排除</td>
                                    <td>不在「route_empty 后临时排除」期（能力未声明 {{ fmtDuration(FIXED_FAILURE_SEC.routeEmptyCapabilityExclude * 1000) }}，其它原因 {{ fmtDuration(eff.routeEmptyRetry * 1000) }}）；每百万 token 价没超上限</td>
                                    <td>淘汰该模型条目（同渠道其它模型照常）</td>
                                </tr>
                                <tr>
                                    <td>4</td>
                                    <td>有号可用</td>
                                    <td>该「渠道×模型」下至少 1 个账号过 10 项检查（拆开看在下面）</td>
                                    <td>淘汰该模型条目；条目全灭 → 渠道没票</td>
                                </tr>
                                <tr>
                                    <td>5</td>
                                    <td>并发没满</td>
                                    <td>渠道进行中 &lt; {{ eff.maxInFlight }}（跨池跨模型合计）</td>
                                    <td>整渠道出局</td>
                                </tr>
                                <tr>
                                    <td>6</td>
                                    <td>没在换号</td>
                                    <td>渠道此刻没有换号在进行（换号互斥）</td>
                                    <td>整渠道出局</td>
                                </tr>
                                <tr>
                                    <td>7</td>
                                    <td>渠道没冷却</td>
                                    <td>5xx / 连不上上游 / 返回非 JSON 的退避（{{ eff.backoff }} 秒）已到期</td>
                                    <td>整渠道出局</td>
                                </tr>
                                <tr>
                                    <td>8</td>
                                    <td>换号档放行</td>
                                    <td>三选一：活跃号能接这个请求 / 渠道还没活跃号 / 进行中清零且换号锁空闲</td>
                                    <td>整渠道出局（活跃号接不了这个请求且进行中没清零时，宁可整渠道不接，也不硬换号）</td>
                                </tr>
                                <tr>
                                    <td>9</td>
                                    <td>视觉够（只挡带图请求）</td>
                                    <td>人工三态（跟随目录 / 有 / 无）优先于目录声明；运行时图片屏蔽（<code>novis</code>）始终优先；「能力补录」页可改人工值</td>
                                    <td>淘汰该模型条目（纯文本请求不看这关）</td>
                                </tr>
                                <tr>
                                    <td>10</td>
                                    <td>上下文够</td>
                                    <td>请求估算 ≤ min(目录声明, 人工上限 <code>contextLimits</code>, 自动上限 <code>ctxcap</code>)；超了跳过该条目</td>
                                    <td>淘汰该模型条目（小请求照常）</td>
                                </tr>
                            </tbody>
                        </table>
                        <div class="plan-sw-cap">第 4 关拆开看：账号上岗前过 10 项检查（9 项账号检查 + 单号组就绪）· 一项不过该号就被过滤掉，条目里还有别的号就继续</div>
                        <div class="plan-sw-more">
                        <table class="plan-table plan-switch-table">
                            <colgroup>
                                <col class="c-gate" />
                                <col class="c-check" />
                                <col class="c-why" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>检查项</th>
                                    <th>查什么</th>
                                    <th>不过的常见原因</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr>
                                    <td>① 存在</td>
                                    <td>账号还在名单里</td>
                                    <td>号被删了</td>
                                </tr>
                                <tr>
                                    <td>② 启用</td>
                                    <td>没被停用</td>
                                    <td>手动停用</td>
                                </tr>
                                <tr>
                                    <td>③ 凭证</td>
                                    <td>有可用凭据</td>
                                    <td>凭据缺失</td>
                                </tr>
                                <tr>
                                    <td>④ 重登</td>
                                    <td>没要求重新登录</td>
                                    <td>登录态失效要重登</td>
                                </tr>
                                <tr>
                                    <td>⑤ 过期</td>
                                    <td>到期时间没到</td>
                                    <td>号到期</td>
                                </tr>
                                <tr>
                                    <td>⑥ 网关侧冷却</td>
                                    <td>网关同步快照里这个号不在冷却</td>
                                    <td>上游报额度打满，网关先把它歇了</td>
                                </tr>
                                <tr>
                                    <td>⑦ 本侧冷却</td>
                                    <td>路由器自己记的冷却到期了（时长看第 5 环分级表）</td>
                                    <td>转发撞了 429 / 401·403 / 400 被记冷却（403 上游繁忙记软冷却并重试）</td>
                                </tr>
                                <tr>
                                    <td>⑧ 没被限制</td>
                                    <td>没被网关标受限、余额没低于阈值</td>
                                    <td>网关 listLimited / 余额低于阈值（停用、重登、过期在前面的门已拦）</td>
                                </tr>
                                <tr>
                                    <td>⑨ 工具特性</td>
                                    <td>带工具的请求：这个号没被标「不支持工具调用」</td>
                                    <td>上游报过「仅支持单轮 / 不支持工具」，只挡带工具的请求，整号照常用</td>
                                </tr>
                                <tr>
                                    <td>⑩ 单号组就绪</td>
                                    <td>「渠道×模型×账号」的组在网关侧已建好</td>
                                    <td>组还没对账出来（快照超 {{ fmtDuration(GROUP_SNAPSHOT_STALE_SEC * 1000) }} 则放行，转发时 {{ fmtDuration(FIXED_FAILURE_SEC.noGroupCooldown * 1000) }} 短冷却兜底）</td>
                                </tr>
                            </tbody>
                        </table>
                        </div>
                    </div>
                </div>

                <!-- 环 3：挑模型与排序 -->
                <div id="sw-stage-3" class="plan-sw-stage">
                    <div class="plan-sw-axis">
                        <span class="plan-sw-num">3</span>
                        <span class="plan-sw-line"></span>
                    </div>
                    <div class="plan-sw-card" :title="stageTitles.stage3">
                        <div class="plan-sw-head">
                            <div>
                                <div class="plan-sw-title">挑模型与选渠道：两段排序，从主到次</div>
                                <div class="plan-sw-sub">胶囊串是速览，悬停看每个键的完整口径；下面两张明细表写清「查什么、平了再看谁」</div>
                            </div>
                        </div>
                        <div class="plan-sw-exit">
                            <span class="plan-sw-exit-label">出口</span>
                            <span class="sw-chip ok">冠军渠道 + 代表模型 → 进第 4 环定号</span>
                        </div>
                        <div v-for="stage in sortStages" :key="stage.key" class="plan-sw-subcard">
                            <div class="plan-sw-cap tight">{{ stage.label }}：{{ stage.lead }}</div>
                            <div class="sw-chain">
                                <template v-for="(row, idx) in stage.rows" :key="stage.key + row.k">
                                    <span class="sw-pill" :class="{ primary: idx === 0, warn: row.warn }" :title="row.d">{{ row.pill }}</span>
                                    <span v-if="idx < stage.rows.length - 1" class="sw-arrow">→</span>
                                </template>
                            </div>
                            <div class="plan-sw-more">
                            <table class="plan-table plan-switch-table">
                                <colgroup>
                                    <col class="c-key" />
                                    <col class="c-desc" />
                                    <col class="c-next" />
                                </colgroup>
                                <thead>
                                    <tr>
                                        <th>键（从主到次）</th>
                                        <th>查什么</th>
                                        <th>平了再看谁</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-for="(row, idx) in stage.rows" :key="row.k" :class="{ 'row-warn': row.warn }">
                                        <td>{{ idx + 1 }}. {{ row.k }}</td>
                                        <td>{{ row.d }}</td>
                                        <td>{{ stage.rows[idx + 1]?.k ?? '—' }}</td>
                                    </tr>
                                </tbody>
                            </table>
                            </div>
                            <div v-if="stage.special" class="plan-sw-sub">
                                <span class="sw-chip warn">特例</span>
                                {{ stage.special }}
                            </div>
                            <div v-if="stage.key === 'inner'" class="plan-sw-sub">
                                -1017 与普通版默认是两个条目；配了归类映射就按映射合并 / 拆开，不再固定 ·
                                换号档在跨渠道里也只排第 4 位，同分内才起作用
                            </div>
                        </div>
                    </div>
                </div>

                <!-- 环 4：定号与换号（本页主角） -->
                <div id="sw-stage-4" class="plan-sw-stage">
                    <div class="plan-sw-axis">
                        <span class="plan-sw-num">4</span>
                        <span class="plan-sw-line"></span>
                    </div>
                    <div class="plan-sw-card hero" :title="stageTitles.stage4">
                        <div class="plan-sw-head">
                            <div>
                                <div class="plan-sw-title">定号：渠道内直连优先，换号最后<span class="plan-sw-hero-badge">本页主角</span></div>
                                <div class="plan-sw-sub">渠道选定后先用活跃号；接不了才激活 / 换号，换号是渠道内的最后手段</div>
                            </div>
                        </div>
                        <div class="plan-sw-exit">
                            <span class="plan-sw-exit-label">出口</span>
                            <span class="sw-chip ok">档 0 直连 / 档 1 激活 → 直接转发</span>
                            <span class="sw-chip warn">档 2 换号 → 拿锁换号再上锁</span>
                            <span class="sw-chip danger">号全不中 → 整个请求重选</span>
                        </div>
                        <table class="plan-table plan-switch-table">
                            <colgroup>
                                <col class="c-gear" />
                                <col class="c-name" />
                                <col class="c-when" />
                                <col class="c-lock" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>档</th>
                                    <th>这一步叫</th>
                                    <th>什么时候走</th>
                                    <th>上锁吗</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr>
                                    <td><span class="plan-tier">0</span></td>
                                    <td>活跃号直连</td>
                                    <td>渠道有活跃号，且它能接这个请求（只在活跃号能服务的模型条目里挑）</td>
                                    <td>不上锁</td>
                                </tr>
                                <tr>
                                    <td><span class="plan-tier">1</span></td>
                                    <td>首次激活</td>
                                    <td>渠道还没有活跃号，第一次给它定号</td>
                                    <td>上锁 {{ eff.lock }} 秒，防刚定就被切走</td>
                                </tr>
                                <tr>
                                    <td><span class="plan-tier">2</span></td>
                                    <td>换号（最后手段）</td>
                                    <td>活跃号接不了这个请求，且渠道进行中清零、换号锁空闲</td>
                                    <td>换完上锁 {{ eff.lock }} 秒</td>
                                </tr>
                            </tbody>
                        </table>
                        <div class="plan-sw-cap">换号两段式（最后手段才走）：拿锁 → 换 → 再锁，全程互斥，防两个请求同时换</div>
                        <table class="plan-table plan-switch-table">
                            <colgroup>
                                <col class="c-case" />
                                <col class="c-rule" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>步骤</th>
                                    <th>规矩</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr>
                                    <td>① 拿锁</td>
                                    <td>没在换号 + 锁空闲 + 进行中清零，缺一拿不到</td>
                                </tr>
                                <tr>
                                    <td>② 换</td>
                                    <td>从轮换游标位置起挑下一个过检查的号，挑之前再核 8 项检查（单号组不重核；检查项可能刚变）</td>
                                </tr>
                                <tr>
                                    <td>③ 再锁</td>
                                    <td>换完再锁 {{ eff.lock }} 秒，这个渠道短时间内不再换号；首次激活也上同样的锁</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>

                <!-- 环 5：失败与重试 -->
                <div id="sw-stage-5" class="plan-sw-stage">
                    <div class="plan-sw-axis">
                        <span class="plan-sw-num">5</span>
                    </div>
                    <div class="plan-sw-card" :title="stageTitles.stage5">
                        <div class="plan-sw-head">
                            <div>
                                <div class="plan-sw-title">失败分级歇，重试重新选路</div>
                                <div class="plan-sw-sub">号歇号、渠道歇渠道，互不牵连 · 歇完自动恢复</div>
                            </div>
                        </div>
                        <div class="plan-sw-exit">
                            <span class="plan-sw-exit-label">出口</span>
                            <span class="sw-chip ok">成功 → 写回客户端（流式直通）</span>
                            <span class="sw-chip warn">失败 → 重新选路重试，最多 {{ eff.attempts }} 次转发</span>
                            <span class="sw-chip muted">未命中渠道规则的不可重试错误 → 原样回客户端</span>
                            <span class="sw-chip danger">全失败 → 502</span>
                            <span class="sw-chip info">没渠道可接 → {{ overflowLine }}</span>
                        </div>
                        <div class="plan-sw-legend">
                            <span class="plan-sw-exit-label">行色</span>
                            <span class="sw-chip danger">歇该号</span>
                            <span class="sw-chip warn">歇整渠道</span>
                            <span class="sw-chip muted">不重试不冷却</span>
                        </div>
                        <table class="plan-table plan-switch-table">
                            <colgroup>
                                <col class="c-what" />
                                <col class="c-how" />
                                <col class="c-lock" />
                                <col class="c-impact" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>上游返回</th>
                                    <th>歇谁</th>
                                    <th>歇多久</th>
                                    <th>影响面</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr class="row-acct">
                                    <td>429（限流 / 额度不足）</td>
                                    <td>该号</td>
                                    <td class="num">上游给的时间不短于 {{ eff.acctCd }} 秒才采用；更短或没给就 {{ eff.acctCd }} 秒 ±20% 抖动；同一个渠道 {{ Math.round(eff.escalateWindow / 60) }} 分钟内累计撞满 {{ eff.escalateCount }} 次（不区分账号），升级成锁 {{ fmtDuration(eff.escalateBlock * 1000) }}（配 0 = 不升级）</td>
                                    <td>只该号，同渠道其他号照常；抖动避免多个号同一秒一起解禁；反复撞满说明上游结构性不够用，锁久一点别每 {{ fmtDuration(eff.acctCd * 1000) }} 白试一次</td>
                                </tr>
                                <tr class="row-acct">
                                    <td>403 永久失效（没有有效套餐 / 凭证无效 / 封禁）</td>
                                    <td>该号</td>
                                    <td class="num">隔离 {{ fmtDuration(eff.permanentCd * 1000) }}</td>
                                    <td>只该号；需要人工去处理账号本身</td>
                                </tr>
                                <tr class="row-acct">
                                    <td>403 特性限制（仅支持单轮 / 不支持工具）</td>
                                    <td>不歇号，只打标记</td>
                                    <td class="num">标记 {{ fmtDuration(eff.featureBlock * 1000) }}</td>
                                    <td>带工具的请求跳过这个号，不带工具的照常用</td>
                                </tr>
                                <tr class="row-acct">
                                    <td>403 上游繁忙（系统繁忙 / 使用人数较多 / 请稍后重试）</td>
                                    <td>该号</td>
                                    <td class="num">{{ eff.acctCd }} 秒 ±20% 抖动</td>
                                    <td>冷却该号并换号重试；换号锁没到期时本单换渠道重试；不当凭证失效长锁</td>
                                </tr>
                                <tr class="row-acct">
                                    <td>401 / 其他 403（被拒）</td>
                                    <td>该号</td>
                                    <td class="num">{{ eff.hardCd }} 秒</td>
                                    <td>只该号，同渠道其他号照常</td>
                                </tr>
                                <tr class="row-acct">
                                    <td>LobsterAI 风控码 40302（错误体 upstream_code）</td>
                                    <td>该号 + 整渠道</td>
                                    <td class="num">号锁 {{ fmtDuration(FIXED_FAILURE_SEC.lobsteraiAccountFreeze * 1000) }} / 渠道退避 {{ fmtDuration(FIXED_FAILURE_SEC.lobsteraiChannelFreeze * 1000) }}</td>
                                    <td>上游临时限制账号，换号撞同一堵墙；本单换渠道重试，客户端拿到正常回答；冻结期间整条 LobsterAI 不接新单，{{ fmtDuration(FIXED_FAILURE_SEC.lobsteraiChannelFreeze * 1000) }} 后坏号仍在冷却、自动改用同渠道其它号</td>
                                </tr>
                                <tr class="row-acct">
                                    <td>Loomy 上游 4xx（400 / 413 / 422，错误码以 _upstream 结尾）</td>
                                    <td>该号 + 整渠道</td>
                                    <td class="num">号锁 {{ fmtDuration(FIXED_FAILURE_SEC.loomyAccountLock * 1000) }} / 渠道退避 {{ fmtDuration(FIXED_FAILURE_SEC.loomyChannelBackoff * 1000) }}（固定值）</td>
                                    <td>插件判定请求参数不兼容、要求换 provider；本单换渠道重试，客户端拿到正常回答；冻结期间整条 Loomy 不接新单，{{ fmtDuration(FIXED_FAILURE_SEC.loomyChannelBackoff * 1000) }} 后坏号仍在冷却、自动改用同渠道其它号</td>
                                </tr>
                                <tr class="row-chan">
                                    <td>Trae 传输失败（502，trae_transport / 文案「上游未接受本次请求」）</td>
                                    <td>该「渠道 × 模型」条目</td>
                                    <td class="num">排除 {{ fmtDuration(FIXED_FAILURE_SEC.traeModelExclude * 1000) }}（固定值）</td>
                                    <td>插件判定连接或服务异常；只挡这一条，同渠道其它模型照常；本单换渠道重试</td>
                                </tr>
                                <tr class="row-chan">
                                    <td>Tabbit 工具声明超预算（400 / 413 / 422，web_tools_invalid_request / 文案含「输入预算」）</td>
                                    <td>该「渠道 × 模型」条目</td>
                                    <td class="num">大请求（估算 ≥ {{ CONTEXT_CAP_MIN_TOKENS / 10000 }} 万 token）记 {{ fmtDuration(eff.contextCap * 1000) }} 上下文上限</td>
                                    <td>本单换渠道重试；后续同样大的请求绕开该条目，小请求照常</td>
                                </tr>
                                <tr class="row-none">
                                    <td>400 / 404（未命中渠道规则）</td>
                                    <td>—</td>
                                    <td class="num">—</td>
                                    <td>不重试不冷却，把上游状态码原样回给客户端；命中 loomy / tabbit 渠道规则的 4xx 按上表处理</td>
                                </tr>
                                <tr class="row-chan">
                                    <td>route_empty 且能力未声明</td>
                                    <td>该「渠道 × 模型」条目</td>
                                    <td class="num">{{ fmtDuration(FIXED_FAILURE_SEC.routeEmptyCapabilityExclude * 1000) }}</td>
                                    <td>不重试；换渠道也一样，得先去补模型的能力声明</td>
                                </tr>
                                <tr class="row-chan">
                                    <td>route_empty 其它原因</td>
                                    <td>该「渠道 × 模型」条目</td>
                                    <td class="num">{{ fmtDuration(eff.routeEmptyRetry * 1000) }}</td>
                                    <td>只挡这一条，同渠道其它模型照常；本单换渠道重试</td>
                                </tr>
                                <tr class="row-acct">
                                    <td>单号组还没对账出来</td>
                                    <td>该号</td>
                                    <td class="num">{{ fmtDuration(FIXED_FAILURE_SEC.noGroupCooldown * 1000) }}（固定）</td>
                                    <td>只该号，本单重新选路</td>
                                </tr>
                                <tr class="row-chan">
                                    <td>5xx（上游出错）</td>
                                    <td>整渠道</td>
                                    <td class="num">{{ eff.backoff }} 秒</td>
                                    <td>渠道里所有号</td>
                                </tr>
                                <tr class="row-chan">
                                    <td>连不上上游</td>
                                    <td>整渠道</td>
                                    <td class="num">{{ eff.backoff }} 秒</td>
                                    <td>渠道里所有号</td>
                                </tr>
                                <tr class="row-chan">
                                    <td>上游返回非 JSON</td>
                                    <td>整渠道</td>
                                    <td class="num">{{ eff.backoff }} 秒</td>
                                    <td>渠道里所有号</td>
                                </tr>
                                <tr class="row-chan">
                                    <td>响应慢（超过 {{ eff.slowSec }} 秒没首块）</td>
                                    <td>整渠道 + 该号</td>
                                    <td class="num">渠道 {{ eff.slowBackoff }} 秒 / 号 {{ eff.slowAcctCd }} 秒</td>
                                    <td>锁整渠道，同时换掉当前号；本单换渠道重试</td>
                                </tr>
                                <tr class="row-none">
                                    <td>客户端先断开</td>
                                    <td>—</td>
                                    <td class="num">—</td>
                                    <td>本次直接结束，不重试不冷却</td>
                                </tr>
                                <tr class="row-none">
                                    <td>流式传输中断</td>
                                    <td>—</td>
                                    <td class="num">—</td>
                                    <td>已写回客户端，本次结束，不重试不冷却</td>
                                </tr>
                            </tbody>
                        </table>
                        <div class="plan-sw-cap">重试与兜底</div>
                        <div class="plan-sw-more">
                        <table class="plan-table plan-switch-table">
                            <colgroup>
                                <col class="c-case" />
                                <col class="c-rule" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>情况</th>
                                    <th>规矩</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr>
                                    <td>只重试这些</td>
                                    <td>429 / 5xx / 连不上 / 超时 / 慢首字 / 403 上游繁忙 / loomy 4xx / tabbit 工具预算 / trae 传输失败；未命中渠道规则的 400、401、403（凭证或特性限制）、能力未声明不重试，直接把上游状态码回给客户端</td>
                                </tr>
                                <tr>
                                    <td>渠道专属规则</td>
                                    <td>Loomy 4xx：锁号 {{ fmtDuration(FIXED_FAILURE_SEC.loomyAccountLock * 1000) }} + 整渠道退避 {{ fmtDuration(FIXED_FAILURE_SEC.loomyChannelBackoff * 1000) }}；Tabbit 工具预算：换渠道，大请求记 {{ fmtDuration(eff.contextCap * 1000) }} 上下文上限；Trae 传输失败：只排除该「渠道 × 模型」条目 {{ fmtDuration(FIXED_FAILURE_SEC.traeModelExclude * 1000) }}；LobsterAI 40302 见上表</td>
                                </tr>
                                <tr>
                                    <td>同渠道失败</td>
                                    <td>5xx / 连不上 / 非 JSON：整渠道退避，本单必然换渠道；429 / 401 / 403：只歇该号，本单重新选路时原渠道仍可能入选并换号（403 上游繁忙会立刻重试，换号锁没到期则换渠道）</td>
                                </tr>
                                <tr>
                                    <td>上游慢</td>
                                    <td>超过 {{ eff.slowSec }} 秒没首块 / 完整响应：中断本次，锁渠道 {{ eff.slowBackoff }} 秒、锁号 {{ eff.slowAcctCd }} 秒，换渠道重试；已开始输出的流不中断</td>
                                </tr>
                                <tr>
                                    <td>并发被抢</td>
                                    <td>选好渠道去抢并发名额，没抢到等 20 毫秒重新选路，不计入重试次数；连续 50 次抢不到回 429</td>
                                </tr>
                                <tr>
                                    <td>重试预算</td>
                                    <td>{{ eff.retryWindow }} 秒窗口内重试数不超过总请求数的 {{ Math.round(eff.retryRatio * 100) }}%，超了直接回 429 并带 Retry-After，避免上游抖动时把负载放大</td>
                                </tr>
                                <tr>
                                    <td>重试上限</td>
                                    <td>一次请求最多转发 {{ eff.attempts }} 次，全失败回 502「上游转发失败」</td>
                                </tr>
                                <tr>
                                    <td>没渠道可接</td>
                                    <td>{{ overflowLine }}；排队时按先来后到，渠道一空出来立刻唤醒队首，排队人数超过上限直接 429</td>
                                </tr>
                            </tbody>
                        </table>
                        </div>
                    </div>
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">完整顺序：定需求 → 渠道候选 10 关 → 挑模型 → 跨渠道排序 → 定号（渠道内直连 → 激活 → 换号）→ 失败分级重试</span>
                <span class="footer-note">只读说明页 · 数字去「运行参数」页改，改完点刷新即见</span>
            </div>
        </section>
    </div>
</template>
