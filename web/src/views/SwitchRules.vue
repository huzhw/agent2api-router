<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchConfig } from '../api.js';
import { fmtClock, fmtTokens } from '../format.js';

/**
 * 换号规则页（大白话只读）：一次请求的完整旅程，竖向流程轴从上往下走——
 * ① 定需求 → ② 渠道候选（内含 9 道门）→ ③ 挑模型与排序 → ④ 定号与换号（本页主角）→ ⑤ 失败与重试。
 * 每环三件套：环名 + 干什么 + 出口（彩色标签写清「过了去哪、挂了去哪」）。
 * 数字全部实时读路由配置；配置没配的键按代码里的默认值显示（与 scheduler / proxy 同一口径）。
 * 规则本体在 server/src 的 scheduler.js（选路排序）/ channelState.js（换号锁与冷却）/ proxy.js（失败分级与重试）。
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

/** 生效值：配置了就用配置的，没配用代码默认（同一含义的兜底，与后端取值口径一致）。 */
function effNum(value, fallback) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) {
        return num;
    }
    return fallback;
}

/**
 * 页面用到的全部生效值：与 config.js DEFAULTS 一一对应。
 * upgradeCtx 单独处理：0 / 负数在调度器里表示「永远升级」，不能被 effNum 的 >0 过滤掉。
 */
const eff = computed(() => {
    const r = routing.value;
    const tiers = Array.isArray(r.tiers) && r.tiers.length > 0 ? r.tiers : [];
    const upgradeCtx = Number(r.tierUpgradeContext ?? 200000);
    return {
        lock: effNum(r.switchLockSec, 20),
        maxInFlight: effNum(r.maxInFlightPerChannel, 2),
        acctCd: effNum(r.accountCooldownSec, 300),
        hardCd: effNum(r.accountHardBlockSec, 1800),
        backoff: effNum(r.channelBackoffSec, 10),
        attempts: effNum(r.proxyAttempts, 3),
        queueSec: effNum(r.queueTimeoutSec, 45),
        charsPerToken: effNum(r.estimateCharsPerToken, 1.5),
        defaultMaxTokens: effNum(r.defaultMaxTokens, 16000),
        upgradeCtx: Number.isFinite(upgradeCtx) ? upgradeCtx : 200000,
        tierFirst: tiers[0]?.context ?? 300000,
        tierTop: tiers[tiers.length - 1]?.context ?? 1000000
    };
});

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
    const stage1 = `① 上下文：消息字符数 ÷ ${e.charsPerToken}（宁多勿少，向上取整；每条消息另加 8 字开销）；\n② 输出：客户端传的 max_tokens / max_completion_tokens，不传按 ${fmtTokens(e.defaultMaxTokens)} 兜底；\n③ 定档：上下文没超 ${fmtTokens(e.upgradeCtx)} 按第一条规格（${fmtTokens(e.tierFirst)}）起步；超了直接按最高档（${fmtTokens(e.tierTop)}）起步；再从规格表找第一条「上下文够 && 输出够」的；\n④ 输出比最大规格还大：不卡档位，挑模型时反过来挑输出最大的兜底。`;
    const stage2 = `渠道候选 7 关（全过才有票，逐关淘汰）：\n① 档位够：模型归档号 ≥ 这单要的档；\n② 没停用：「模型目录」里没被停用；\n③ 有号可用：该「渠道×模型」下至少 1 个账号过 9 道门；\n④ 并发没满：在飞 < ${e.maxInFlight}（跨池跨模型合计）；\n⑤ 没在换号：换号互斥；\n⑥ 渠道没冷却：5xx / 连不上的退避（${e.backoff} 秒）已到期；\n⑦ 粘性放行：活跃号能接这单 / 渠道还没活跃号 / 在飞清零且锁空闲——三选一。\n活跃号被占着（有请求没跑完）时宁可整渠道不接，也不硬换号。`;
    const stage3 = `渠道内先挑「代表模型」：能力分高 → 官方直转 → 归档最小（最小够用）→ 上下文最小 → 输出最小 → 网关顺位。\n再跨渠道排主次：能力分高 → 官方直转 → 渠道顺位（池表先出现）→ 粘性档（直连 > 激活 > 换号）→ 在飞最少 → 最久没服务 → 渠道名。\n档位装不下时渠道内反过来：谁输出大挑谁。`;
    const stage4 = `选号三档（从轻到重）：\n① 活跃号直连——活跃号能接这单直接用，不算换号（只在活跃号能服务的模型条目里挑）；\n② 首次激活——渠道还没活跃号，第一次给它定号，同样上锁 ${e.lock} 秒；\n③ 换号——最后手段，两段式：拿锁（没在换号 + 锁空闲 + 在飞清零）→ 换 → 再锁 ${e.lock} 秒。\n挑号：从轮换游标位置起挑下一个过门卫的号，挑之前再核一遍防竞态，全不中整单重选。`;
    const stage5 = `失败分级（撞错谁歇多久）：\n429 限流 / 额度不足 → 该号冷却 ${e.acctCd} 秒；\n401 / 403 被拒 → 该号长冷却 ${e.hardCd} 秒（不影响同渠道其他号）；\n400 等 / 单号组缺失 → 该号短冷却 60 秒（固定）；\n5xx / 连不上 → 整渠道退避 ${e.backoff} 秒；\n客户端先断开 → 本次直接结束，不重试不冷却。\n换渠道不换号：失败后本单直接换下一个渠道重选（最多 ${e.attempts} 个），全失败回 502。\n没渠道可接：${overflowLine.value}。`;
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
                { k: '能力分', pill: '能力分高', d: '生效分四步取：① 「模型能力」页这行（精确模型 id）配的自定义分 → ② 没配则用这行灰字的权威参考分 → ③ 还没有找家族前缀配的自定义分（最长前缀赢）→ ④ 全没有归「其他」组垫底' },
                { k: '官方直转', pill: '官方直转', d: '渠道是官方转发 且 这个模型不是「存疑模型」→ 给的是厂牌原版权重；中转无法确认算 0' },
                { k: '归档最小', pill: '归档最小', d: '「模型档位」页算出的「最高可服务规格」，挑最小够用的，省成本' },
                { k: '上下文最小', pill: '上下文最小', d: '模型标称的最大输入 token，小者优先' },
                { k: '输出最小', pill: '输出最小', d: '模型标称的最大输出 token，小者优先' },
                { k: '网关顺位', pill: '网关顺位', d: '池成员表里的顺序，小者优先；全平按池表原序' }
            ],
            special: '输出比最大规格还大：其他键全部让位，直接挑输出最大的条目（档位装不下的兜底）'
        },
        {
            key: 'cross',
            label: '跨渠道挑冠军',
            lead: '各渠道带着自己的代表条目同场比拼，选出冠军渠道',
            rows: [
                { k: '能力分', pill: '能力分高', d: '代表条目的生效分（渠道内第 1 键选出来的那个），高者优先' },
                { k: '官方直转', pill: '官方直转', d: '官方转发渠道且非存疑模型算 1（厂牌原版权重），无法确认算 0' },
                { k: '渠道顺位', pill: '渠道顺位', d: '池表里该渠道第一次出现的下标，先出现的优先' },
                { k: '粘性档', pill: '粘性档', d: '直连 0 < 首次激活 1 < 换号 2 —— 注意排在渠道顺位后面：别的渠道能力分更高照样换渠道，粘性只在同分内防反复换号', warn: true },
                { k: '在飞最少', pill: '在飞最少', d: '渠道此刻没跑完的请求数，少者优先' },
                { k: '最久没服务', pill: '最久没服务', d: '上一单结束的时刻，更早的优先（雨露均沾）' },
                { k: '渠道名', pill: '渠道名', d: '字典序，最后兜底' }
            ],
            special: null
        }
    ];
});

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
                两条硬规矩：<b>换号只发生在两次请求之间</b>——一次请求内部的失败重试只换渠道、不换号；
                没渠道可接时{{ overflowLine }}。
            </div>

            <div class="plan-sw-flow">
                <!-- 环 1：定需求 -->
                <div class="plan-sw-stage">
                    <div class="plan-sw-axis">
                        <span class="plan-sw-num">1</span>
                        <span class="plan-sw-line"></span>
                    </div>
                    <div class="plan-sw-card" :title="stageTitles.stage1">
                        <div class="plan-sw-head">
                            <div>
                                <div class="plan-sw-title">先算这单多大（定需求）</div>
                                <div class="plan-sw-sub">上下文、输出各算多少，落到哪条规格 · 档位只做硬门槛，不参与挑模型</div>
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
                                    <td>输出</td>
                                    <td>客户端传的 max_tokens / max_completion_tokens；不传按 {{ fmtTokens(eff.defaultMaxTokens) }} 兜底（按小档算）</td>
                                </tr>
                                <tr>
                                    <td>定档</td>
                                    <td>上下文没超 {{ fmtTokens(eff.upgradeCtx) }} 按第一条规格（{{ fmtTokens(eff.tierFirst) }}）起步；超了直接按最高档（{{ fmtTokens(eff.tierTop) }}）起步；再找第一条「上下文够 && 输出够」的规格</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>

                <!-- 环 2：渠道候选 -->
                <div class="plan-sw-stage">
                    <div class="plan-sw-axis">
                        <span class="plan-sw-num">2</span>
                        <span class="plan-sw-line"></span>
                    </div>
                    <div class="plan-sw-card" :title="stageTitles.stage2">
                        <div class="plan-sw-head">
                            <div>
                                <div class="plan-sw-title">渠道候选：7 关全过才有票</div>
                                <div class="plan-sw-sub">前 3 关淘汰单个模型条目 · 后 4 关淘汰整条渠道</div>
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
                                    <td>模型归档号（最高可服务规格）≥ 这单要的档；档位装不下时不卡这关</td>
                                    <td>淘汰该模型条目</td>
                                </tr>
                                <tr>
                                    <td>2</td>
                                    <td>没停用</td>
                                    <td>「模型目录」里这个模型不是「已停用」</td>
                                    <td>淘汰该模型条目</td>
                                </tr>
                                <tr>
                                    <td>3</td>
                                    <td>有号可用</td>
                                    <td>该「渠道×模型」下至少 1 个账号过 9 道门（拆开看在下面）</td>
                                    <td>淘汰该模型条目；条目全灭 → 渠道没票</td>
                                </tr>
                                <tr>
                                    <td>4</td>
                                    <td>并发没满</td>
                                    <td>渠道在飞 &lt; {{ eff.maxInFlight }}（跨池跨模型合计）</td>
                                    <td>整渠道出局</td>
                                </tr>
                                <tr>
                                    <td>5</td>
                                    <td>没在换号</td>
                                    <td>渠道此刻没有换号在进行（换号互斥）</td>
                                    <td>整渠道出局</td>
                                </tr>
                                <tr>
                                    <td>6</td>
                                    <td>渠道没冷却</td>
                                    <td>5xx / 连不上上游的退避（{{ eff.backoff }} 秒）已到期</td>
                                    <td>整渠道出局</td>
                                </tr>
                                <tr>
                                    <td>7</td>
                                    <td>粘性放行</td>
                                    <td>三选一：活跃号能接这单 / 渠道还没活跃号 / 在飞清零且换号锁空闲</td>
                                    <td>整渠道出局（活跃号被占着时宁可整渠道不接，也不硬换号）</td>
                                </tr>
                            </tbody>
                        </table>
                        <div class="plan-sw-cap">第 3 关拆开看：账号上岗前过 9 道门（8 道门卫 + 单号组就绪）· 一道不过就出局，出局才轮到下一个号</div>
                        <table class="plan-table plan-switch-table">
                            <colgroup>
                                <col class="c-gate" />
                                <col class="c-check" />
                                <col class="c-why" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>门</th>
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
                                    <td>转发撞了 429 / 401·403 / 400 被记冷却</td>
                                </tr>
                                <tr>
                                    <td>⑧ 状态正常</td>
                                    <td>账号状态是「正常」档</td>
                                    <td>网关报受限 / 停用</td>
                                </tr>
                                <tr>
                                    <td>⑨ 单号组就绪</td>
                                    <td>「渠道×模型×账号」的组在网关侧已建好</td>
                                    <td>组还没对账出来（快照超 10 分钟则放行，转发时 60 秒短冷却兜底）</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>

                <!-- 环 3：挑模型与排序 -->
                <div class="plan-sw-stage">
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
                            <div v-if="stage.special" class="plan-sw-sub">
                                <span class="sw-chip warn">特例</span>
                                {{ stage.special }}
                            </div>
                            <div v-if="stage.key === 'inner'" class="plan-sw-sub">
                                -1017 结尾的和普通版是两个条目，各算各的 ·
                                粘性档在跨渠道里也只排第 4 位，同分内才起作用
                            </div>
                        </div>
                    </div>
                </div>

                <!-- 环 4：定号与换号（本页主角） -->
                <div class="plan-sw-stage">
                    <div class="plan-sw-axis">
                        <span class="plan-sw-num">4</span>
                        <span class="plan-sw-line"></span>
                    </div>
                    <div class="plan-sw-card hero" :title="stageTitles.stage4">
                        <div class="plan-sw-head">
                            <div>
                                <div class="plan-sw-title">定号：粘性优先，换号最后<span class="plan-sw-hero-badge">本页主角</span></div>
                                <div class="plan-sw-sub">用熟的号接着用 · 换号是最后手段，不是轮着玩</div>
                            </div>
                        </div>
                        <div class="plan-sw-exit">
                            <span class="plan-sw-exit-label">出口</span>
                            <span class="sw-chip ok">档 0 直连 / 档 1 激活 → 直接转发</span>
                            <span class="sw-chip warn">档 2 换号 → 拿锁换号再上锁</span>
                            <span class="sw-chip danger">号全不中 → 整单重选</span>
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
                                    <td>渠道有活跃号，且它能接这单（只在活跃号能服务的模型条目里挑）</td>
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
                                    <td>活跃号接不了这单，且渠道在飞清零、换号锁空闲</td>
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
                                    <td>没在换号 + 锁空闲 + 在飞清零，缺一拿不到</td>
                                </tr>
                                <tr>
                                    <td>② 换</td>
                                    <td>从轮换游标位置起挑下一个过门卫的号，挑之前再核一遍防竞态（门卫可能刚变）</td>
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
                <div class="plan-sw-stage">
                    <div class="plan-sw-axis">
                        <span class="plan-sw-num">5</span>
                    </div>
                    <div class="plan-sw-card" :title="stageTitles.stage5">
                        <div class="plan-sw-head">
                            <div>
                                <div class="plan-sw-title">失败分级歇，换渠道不换号</div>
                                <div class="plan-sw-sub">号歇号、渠道歇渠道，互不牵连 · 歇完自动恢复</div>
                            </div>
                        </div>
                        <div class="plan-sw-exit">
                            <span class="plan-sw-exit-label">出口</span>
                            <span class="sw-chip ok">成功 → 写回客户端（流式直通）</span>
                            <span class="sw-chip warn">失败 → 换渠道重试，最多 {{ eff.attempts }} 个</span>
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
                                    <td class="num">{{ eff.acctCd }} 秒</td>
                                    <td>只该号，同渠道其他号照常</td>
                                </tr>
                                <tr class="row-acct">
                                    <td>401 / 403（被拒）</td>
                                    <td>该号</td>
                                    <td class="num">{{ eff.hardCd }} 秒</td>
                                    <td>只该号，同渠道其他号照常</td>
                                </tr>
                                <tr class="row-acct">
                                    <td>400 等其他 4xx</td>
                                    <td>该号</td>
                                    <td class="num">60 秒（固定）</td>
                                    <td>只该号，本单换渠道重试</td>
                                </tr>
                                <tr class="row-acct">
                                    <td>单号组还没对账出来</td>
                                    <td>该号</td>
                                    <td class="num">60 秒（固定）</td>
                                    <td>只该号，本单换渠道重试</td>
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
                                <tr class="row-none">
                                    <td>客户端先断开</td>
                                    <td>—</td>
                                    <td class="num">—</td>
                                    <td>本次直接结束，不重试不冷却</td>
                                </tr>
                            </tbody>
                        </table>
                        <div class="plan-sw-cap">重试与兜底</div>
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
                                    <td>同渠道失败</td>
                                    <td>不换号：该渠道记上冷却 / 退避，下一单自然靠后或出局；这一单直接换下一个渠道重选</td>
                                </tr>
                                <tr>
                                    <td>并发被抢</td>
                                    <td>选好渠道去抢并发名额，没抢到整单重选（不排队不报错）</td>
                                </tr>
                                <tr>
                                    <td>重试上限</td>
                                    <td>一次请求最多试 {{ eff.attempts }} 个渠道，全失败回 502「上游转发失败」</td>
                                </tr>
                                <tr>
                                    <td>没渠道可接</td>
                                    <td>{{ overflowLine }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">完整顺序：定需求 → 渠道候选 7 关 → 挑模型 → 跨渠道排序 → 定号（直连 → 激活 → 换号）→ 失败分级重试</span>
                <span class="footer-note">只读说明页 · 数字去「运行参数」页改，改完点刷新即见</span>
            </div>
        </section>
    </div>
</template>
