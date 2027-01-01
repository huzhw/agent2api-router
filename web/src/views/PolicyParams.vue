<script setup>
import { computed, onMounted, ref } from 'vue';
import { NInput, NInputNumber, NSelect, NSwitch } from 'naive-ui';
import { useRoutingConfig } from '../composables/useRoutingConfig.js';
import { ensureChannelMeta, providerLabel, useChannelMeta } from '../composables/useChannelMeta.js';
import { askConfirm } from '../confirm.js';
import { fmtClock, fmtSecondsHuman } from '../format.js';
import { ROUTING_DURATION_DEFAULTS, FIXED_FAILURE_SEC } from '../../../shared/failureDurations.js';
import { familyBrandLabelOf } from '../../../shared/channelMeta.js';

/**
 * 运行参数页：同时处理、换账号后锁定、暂停、排队、估算与升档。
 * 保存写 MySQL；标「需重启」的项在服务启动时被读取，保存后要重启服务才生效。
 */
const GROUPS = [
    {
        title: '同时处理与换账号',
        hint: '一个渠道同时处理多少请求 · 换账号后锁定多久',
        fields: [
            { key: 'maxInFlightPerChannel', label: '一个渠道最多同时处理几个请求', hint: '全局默认值；单渠道可在「限制器配置」页单独覆盖，没覆盖的跟随这里', min: 1, step: 1 },
            { key: 'switchLockSec', label: '换账号后锁定多少秒', hint: `同渠道两次换号至少隔这么久（默认 ${ROUTING_DURATION_DEFAULTS.switchLockSec} 秒 = ${ROUTING_DURATION_DEFAULTS.switchLockSec / 60} 分钟）；锁期内这个渠道不再换号，但照常接请求。零额度（积分/余额归 0）或网关限制器拦下导致的换号，锁至少 ${FIXED_FAILURE_SEC.blockedSwitchLockSec} 秒（1 小时，配置更长时不缩短）`, min: 0, step: 1 },
            { key: 'switchLockRefreshWithinSec', label: '稳定锁剩多少秒内补锁', hint: `用现有活跃号接请求时看一眼剩余锁窗，不足这么多秒就补一次锁（默认 ${ROUTING_DURATION_DEFAULTS.switchLockRefreshWithinSec} 秒 = ${ROUTING_DURATION_DEFAULTS.switchLockRefreshWithinSec / 60} 分钟）；0 = 不续期，锁只在激活 / 换号 / 失败时写`, min: 0, step: 10 },
            { key: 'switchLockRefreshToSec', label: '补锁补到多少秒', hint: `从本次请求时刻起算，把稳定锁补到这么久（默认 ${ROUTING_DURATION_DEFAULTS.switchLockRefreshToSec} 秒 = ${ROUTING_DURATION_DEFAULTS.switchLockRefreshToSec / 60} 分钟）；只补不缩，剩余锁窗更长时不动`, min: 0, step: 10 },
            { key: 'groupApplyDelayMs', label: '批量创建账号通道的间隔（毫秒）', hint: '批量写单账号通道时每组之间的停顿', min: 0, step: 10 }
        ]
    },
    {
        title: '暂停与重试',
        hint: '账号被限流 / 被拒绝 / 渠道出错后暂停多久',
        fields: [
            { key: 'accountCooldownSec', label: '账号被限流后暂停多少秒', hint: '只在没拿到上游恢复时间时用的兜底休息时间；上游带 reset_at（可信，24 小时内）就按它冷却，只保 60 秒下限 —— 网关对没给时间的 429 自己兜底 60 秒，这个下限就是给它留的', min: 0, step: 10 },
            { key: 'accountHardBlockSec', label: '账号被拒绝后暂停多少秒', hint: '401 与未识别的 403 后的长暂停，只锁该号；401 上游凭证失效本单换渠道重试（共享凭证同时排除条目），未识别 403 原样回客户端；403 上游繁忙按上面的限流冷却走并换渠道重试；失败后另加换号锁（见下一条），锁期内同渠道不换号', min: 0, step: 60 },
            { key: 'channelBackoffSec', label: '渠道出错后暂停多少秒', hint: '上游服务出错（5xx）后整条渠道暂时不用', min: 0, step: 1 },
            { key: 'slowFirstByteSec', label: '上游多久没响应算慢（秒）', hint: '超时没拿到首块 / 完整响应就中断，锁渠道 + 锁号后换渠道重试', min: 0, step: 5 },
            { key: 'slowChannelBackoffSec', label: '慢渠道暂停多少秒', hint: '被判慢的渠道锁多久，后续请求不再选它', min: 0, step: 10 },
            { key: 'slowAccountCooldownSec', label: '慢账号暂停多少秒', hint: '被判慢时当前号冷却多久，换个号再试', min: 0, step: 10 },
            { key: 'callFailSwitchLockSec', label: '失败后锁换号多少秒', hint: `任意调用失败后给该渠道加一把独立的换号锁（默认 ${ROUTING_DURATION_DEFAULTS.callFailSwitchLockSec} 秒 = ${ROUTING_DURATION_DEFAULTS.callFailSwitchLockSec / 60} 分钟）；锁期内同渠道不换号，本单和后续请求都换其他渠道；账号锁照原规则独立生效`, min: 0, step: 10 },
            { key: 'accountCooldownJitterPct', label: '暂停时长加多少百分比抖动', hint: '只对配置兜底值生效，上游给了精确恢复时间就不抖；避免多个号在同一秒一起解禁', min: 0, step: 5 },
            { key: 'rateLimitEscalateCount', label: '多久内撞几次限流就锁号', hint: '同一个渠道在最近一段统计时长内累计撞满这么多次 429、且涉及下面配置的账号数，才说明这条渠道结构性不够用，锁号；渠道退避看下面那条（默认 0 不退避）；0 = 不升级。额度耗尽的 429 不算次数（那是号没积分，只冷号）', min: 0, step: 1 },
            { key: 'rateLimitEscalateAccounts', label: '至少几个号都撞才升级', hint: '撞够次数还得涉及这么多不同账号才升级（默认 2）；只有 1 个号反复撞只是它自己被限流，按上游给的恢复时间冷却该号即可；0 = 不看账号数（退回按渠道累计的老口径）', min: 0, step: 1 },
            { key: 'rateLimitEscalateSameAccountCount', label: '同一个号撞几次也升级', hint: '单号渠道的止损兜底：同一个号在统计时长内自己撞满这么多次也升级（默认 6）；0 = 关掉这条兜底，只按「多个号都撞」判', min: 0, step: 1 },
            { key: 'rateLimitEscalateWindowSec', label: '限流计数统计时长（秒）', hint: `统计最近多少秒内的 429 次数（从当前时刻往前数，不是整点重置）；默认 ${ROUTING_DURATION_DEFAULTS.rateLimitEscalateWindowSec / 3600} 小时`, min: 60, step: 60 },
            { key: 'rateLimitEscalateBlockSec', label: '限流升级后锁多久（秒）', hint: `撞满升级就锁这么久；默认 ${ROUTING_DURATION_DEFAULTS.rateLimitEscalateBlockSec / 60} 分钟（${ROUTING_DURATION_DEFAULTS.rateLimitEscalateBlockSec} 秒）`, min: 60, step: 600 },
            { key: 'rateLimitEscalateChannelBackoffSec', label: '限流升级后锁渠道多久（秒）', hint: `撞满升级时整条渠道一起退避；默认 ${ROUTING_DURATION_DEFAULTS.rateLimitEscalateChannelBackoffSec}（不锁渠道）；0 = 不锁渠道`, min: 0, step: 600 },
            { key: 'accountCooldownMinSec', label: '最短暂停多少秒', hint: '再短的冷却也不低于这个值', min: 0, step: 1 },
            { key: 'permanentBlockSec', label: '账号永久失效后隔离多少秒', hint: '上游说「没有有效套餐 / 凭证无效 / 封禁」时隔离这么久', min: 0, step: 600 },
            { key: 'featureBlockSec', label: '特性限制保留多少秒', hint: '上游说「只支持单轮 / 不支持工具调用」时，只挡带工具的请求，整号照常用；撞上的那单换渠道重试', min: 0, step: 60 },
            { key: 'routeEmptyRetrySec', label: '模型条目临时排除多少秒', hint: '组内没有可用成员时只关这个渠道上的这个模型，不连带整条渠道', min: 0, step: 10 },
            { key: 'regionBlockSec', label: '区域限制的条目排除多少秒', hint: `上游明说「这个模型在这个地区不给用」时，只关这个渠道上的这个模型并换渠道重试；不锁号（同渠道换号出口地区一样）。默认 ${ROUTING_DURATION_DEFAULTS.regionBlockSec / 3600} 小时，可改短`, min: 0, step: 600 },
            { key: 'accountModelExcludeSec', label: '号×模型不可用排除多少秒', hint: `上游说「这个号没提供 / 没权限用这个模型」时，只排除「账号 × 模型」这个组合：同号其它模型、同渠道其它号照常，本单换渠道重试；按错误码判、不限状态码（400 / 403 / 502 都收）；默认 ${ROUTING_DURATION_DEFAULTS.accountModelExcludeSec / 3600} 小时`, min: 0, step: 600 },
            { key: 'contextCapSec', label: '上下文上限保留多少秒', hint: `上游报「参数 / 上下文不兼容」且请求较大时，记下该条目实测装不下的规模（失败估算 × 0.8），这段时间内超过上限的请求绕过它；默认 ${ROUTING_DURATION_DEFAULTS.contextCapSec / 3600} 小时`, min: 0, step: 600 },
            { key: 'visionBlockSec', label: '图片能力屏蔽多少秒', hint: `带图请求撞上「图片上传失败 / 不支持图片输入」后，只屏蔽该渠道（或该条目）的图片能力，纯文本照常；默认 ${ROUTING_DURATION_DEFAULTS.visionBlockSec / 3600} 小时`, min: 0, step: 600 },
            { key: 'retryBudgetRatio', label: '重试占比上限', hint: '最近一段统计时长内，重试数不超过总请求数的比例，挡住重试风暴；本单第一次重试不受这条约束，配 0 = 紧急停重试（连第一次也不放）', min: 0, step: 0.05, precision: 2 },
            { key: 'retryBudgetWindowSec', label: '重试预算统计时长（秒）', hint: '按最近这么多秒统计请求数与重试数（从当前时刻往前数）；统计时长太短时忙时段容易把额度用光', min: 1, step: 10 },
            { key: 'proxyAttempts', label: '一次请求最多换几个渠道', hint: '失败后换渠道重试的上限', min: 1, step: 1 }
        ]
    },
    {
        title: '排队与拒绝',
        hint: '全部忙时排队还是直接拒绝',
        fields: [
            { key: 'queueTimeoutSec', label: '全部忙时排队多少秒', hint: '排队超时就告诉客户端「太忙了」', min: 0, step: 5 },
            { key: 'queueMaxDepthPerChannel', label: '最多同时排多少人', hint: '排队人数超过这个数直接拒绝，不无限堆积', min: 1, step: 5 }
        ],
        extra: 'overflow'
    },
    {
        title: '候选渠道（第二梯队）',
        hint: '正常渠道繁忙时接单的第二梯队（如专门用来吸收排队的订阅号）· 名单顺序 = 梯队内优先级',
        fields: [],
        extra: 'candidate'
    },
    {
        title: '备选渠道（第三梯队）',
        hint: '正常与候选渠道都接不住时接单的第三梯队 · 名单顺序 = 梯队内优先级',
        fields: [],
        extra: 'backup'
    },
    {
        title: '推理参数去重',
        hint: '客户端同时发 reasoning_effort 和 reasoning.effort 时，只对白名单渠道删掉 reasoning.effort',
        fields: [],
        extra: 'reasoningDedupe'
    },
    {
        title: '估算与定档',
        hint: '估算请求大小 · 按实际会话用量校准 · 输出需求怎么定档',
        fields: [
            { key: 'estimateCharsPerToken', label: '几个字符算 1 个 token', hint: '没有同会话实际 prompt_tokens 历史时的回退估算，越小越保守（更早升大规格）', min: 0.1, step: 0.1, precision: 1 },
            { key: 'defaultMaxTokens', label: '客户端没要求时默认输出多少 token', hint: '客户端没指定输出长度时的默认值', min: 1, step: 1000 },
            { key: 'tierOutputCap', label: '输出需求封顶（token）', hint: '档位按「声明值 / 实测 P95×系数 / 这个封顶 / 对外模型最大输出」取最小；0 = 这一项不封顶（仍受对外模型最大输出约束）', min: 0, step: 1000 },
            { key: 'tierEstimateSafety', label: '实测输出安全系数', hint: '实测 P95 × 这个系数当需求，留余量；默认 1.5', min: 0.1, step: 0.1, precision: 1 },
            { key: 'tierEstimateWindow', label: '实测输出取最近多少条', hint: '每个渠道×模型保留最近多少条真实输出算 P95；样本不足跳过实测（改完需重启服务）', min: 1, step: 10 }
        ]
    },
    {
        title: '实测健康分与成本',
        hint: '用实测首字延迟与成功率参与排序 · 成本上限与比价',
        fields: [
            { key: 'observedHalfLifeSec', label: '实测指标半衰期（秒）', hint: '越新的样本权重越大；默认 10 分钟（改完需重启服务）', min: 60, step: 60 },
            { key: 'observedMinSamples', label: '样本数少于多少算没数据', hint: '样本不够给中性分，不奖也不罚（改完需重启服务）', min: 1, step: 1 },
            { key: 'observedWeight', label: '实测健康分放大系数', hint: '0 = 完全不看实测，1 = 原始分', min: 0, step: 0.1, precision: 1 },
            { key: 'healthCrossTierGap', label: '健康分越档阈值（分）', hint: '低档渠道有实测且健康分比高档差到这个数以上时，高档先试；中性 / 样本不足不让位（保护新渠道）；0 = 关', min: 0, step: 5 },
            { key: 'metricsRefreshSec', label: '实测数据刷新间隔（秒）', hint: '从网关请求流水增量读新请求（改完需重启服务）', min: 5, step: 5 },
            { key: 'maxPricePerMTokens', label: '每百万 token 价格上限', hint: '超过的条目直接不用；0 = 不设上限', min: 0, step: 0.1, precision: 2 },
            { key: 'usdCny', label: '美元兑人民币汇率', hint: '消耗账本与报表卡把网关的美元成本折成人民币；历史日行按同步当时汇率冻结，改这里不重算历史', min: 0.1, step: 0.1, precision: 2 }
        ],
        extra: 'cost'
    },
    {
        title: '渠道优先顺序',
        hint: '跨渠道选路先挑谁 · 换口径不用改代码',
        fields: [],
        extra: 'priority'
    },
    {
        title: '选号策略',
        hint: '渠道选定后从候选账号里挑谁 · 到期优先的读数新鲜度',
        fields: [
            { key: 'creditExpiryFreshSec', label: '到期读数多久内算新鲜（秒）', hint: '账号余额读数超过这么久没刷新，就不参与「到期优先」排序，回退游标顺序；0 = 不检查（不推荐：旧快照可能把已经用完的号排到前面）', min: 0, step: 60 }
        ],
        extra: 'pick'
    },
    {
        title: '死成员自动清理',
        hint: '渠道模型清单里消失或已被停用的池成员，连续缺席达到次数就自动移出，并清掉它的单号通道',
        fields: [
            { key: 'poolDeadMemberThreshold', label: '连续缺席多少次自动摘除', hint: '模型清单每 3 小时同步一次，2 次 ≈ 6 小时；已停用的把模型重新启用、查无的在「池模型管理」重新加回，即取消倒计时', min: 1, step: 1 }
        ]
    },
    {
        title: '日志与诊断',
        hint: '内存流水保留条数 · 换号决策快照明细 · 任务失败台账保留期',
        fields: [
            { key: 'switchLogKeep', label: '换号流水内存条数', restart: true, hint: '换号流水在内存环形缓冲里留多少条（按天 JSONL 另有 7 天）；环形缓冲在启动时按这个值建，改完需重启服务才生效', min: 20, step: 10 },
            { key: 'requestLogKeep', label: '请求流水内存条数', restart: true, hint: '请求流水在内存环形缓冲里留多少条（按天 JSONL 另有 7 天）；环形缓冲在启动时按这个值建，改完需重启服务才生效', min: 20, step: 10 },
            { key: 'switchTrace', label: '记录换号决策快照', type: 'bool', hint: '开 = 每次换号记下候选排序与淘汰原因（排查用，占一点内存）；关 = 只记「换自谁 → 换到谁 + 原因」；保存即生效' },
            { key: 'switchTraceMaxCandidates', label: '快照最多记几个候选', hint: '换号决策快照里候选渠道的条数上限，超出的只留计数；保存即生效', min: 1, step: 1 },
            { key: 'switchTraceMaxRejected', label: '快照最多记几条渠道淘汰原因', hint: '换号决策快照里渠道级淘汰原因的条数上限；保存即生效', min: 1, step: 1 },
            { key: 'switchTraceMaxMembers', label: '快照最多记几条模型淘汰原因', hint: '换号决策快照里模型条目级淘汰原因的条数上限；保存即生效', min: 1, step: 1 },
            { key: 'taskFailKeepDays', label: '任务失败台账保留天数', hint: '定时任务失败记录留几天，0 = 永久保留；启动时与每天各清一次，保存即生效', min: 0, step: 1 }
        ]
    }
];

const FIELDS = GROUPS.flatMap(group => group.fields);

/** 按 key 判断一个参数是不是秒 / 毫秒时长：字段名带 Sec / Ms / MinSec 就是。 */
function isDurationField(key) {
    return /Sec$|Ms$|MinSec$/.test(String(key ?? ''));
}

const config = useRoutingConfig({
    pick(routing) {
        const patch = {};
        for (const field of FIELDS) {
            if (field.type === 'bool') {
                // 布尔按「只有显式 false 才是关」取值，与服务端 normalizeRouting 同口径
                patch[field.key] = routing[field.key] !== false;
                continue;
            }
            patch[field.key] = routing[field.key];
        }
        patch.overflowPolicy = routing.overflowPolicy;
        patch.costMode = routing.costMode ?? 'off';
        patch.useObservedMetrics = routing.useObservedMetrics !== false;
        patch.channelPriorityMode = routing.channelPriorityMode ?? 'capAsc';
        patch.accountPickMode = routing.accountPickMode ?? 'cursor';
        patch.lockScope = routing.lockScope ?? 'account';
        patch.poolDeadMemberThreshold = routing.poolDeadMemberThreshold ?? 2;
        patch.candidateProviders = Array.isArray(routing.candidateProviders) ? [...routing.candidateProviders] : [];
        patch.backupProviders = Array.isArray(routing.backupProviders) ? [...routing.backupProviders] : [];
        patch.reasoningDedupeProviders = [];
        if (Array.isArray(routing.reasoningDedupeProviders)) {
            patch.reasoningDedupeProviders = [...routing.reasoningDedupeProviders];
        }
        return patch;
    },
    diff(current, original) {
        let count = 0;
        for (const field of FIELDS) {
            if (field.type === 'bool') {
                if ((current[field.key] !== false) !== (original[field.key] !== false)) {
                    count += 1;
                }
                continue;
            }
            if (Number(current[field.key]) !== Number(original[field.key])) {
                count += 1;
            }
        }
        if ((current.overflowPolicy ?? '') !== (original.overflowPolicy ?? '')) {
            count += 1;
        }
        if ((current.costMode ?? 'off') !== (original.costMode ?? 'off')) {
            count += 1;
        }
        if ((current.useObservedMetrics !== false) !== (original.useObservedMetrics !== false)) {
            count += 1;
        }
        if ((current.channelPriorityMode ?? 'capAsc') !== (original.channelPriorityMode ?? 'capAsc')) {
            count += 1;
        }
        if ((current.accountPickMode ?? 'cursor') !== (original.accountPickMode ?? 'cursor')) {
            count += 1;
        }
        if ((current.lockScope ?? 'account') !== (original.lockScope ?? 'account')) {
            count += 1;
        }
        if (Number(current.poolDeadMemberThreshold ?? 2) !== Number(original.poolDeadMemberThreshold ?? 2)) {
            count += 1;
        }
        if (JSON.stringify(current.candidateProviders ?? []) !== JSON.stringify(original.candidateProviders ?? [])) {
            count += 1;
        }
        if (JSON.stringify(current.backupProviders ?? []) !== JSON.stringify(original.backupProviders ?? [])) {
            count += 1;
        }
        let currentDedupe = [];
        if (Array.isArray(current.reasoningDedupeProviders)) {
            currentDedupe = current.reasoningDedupeProviders;
        }
        let originalDedupe = [];
        if (Array.isArray(original.reasoningDedupeProviders)) {
            originalDedupe = original.reasoningDedupeProviders;
        }
        if (JSON.stringify(currentDedupe) !== JSON.stringify(originalDedupe)) {
            count += 1;
        }
        return count;
    }
});

const { routing, loading, saving, error, savedAt, dirtyCount, source, db, loaded, refresh, reset, save } = config;

/** 刷新按钮：有未保存改动时先问一句（refresh 会用服务端值覆盖草稿） */
async function refreshGuarded() {
    if (dirtyCount.value > 0) {
        const ok = await askConfirm({
            title: '放弃未保存的参数改动？',
            text: `本页有 ${dirtyCount.value} 处未保存的改动，刷新会按服务端最新配置重载并丢掉它们。`,
            okText: '放弃并刷新',
            tone: 'danger'
        });
        if (!ok) {
            return;
        }
    }
    await refresh();
}

/** 还原按钮：一键丢弃本页全部未保存改动 */
async function resetGuarded() {
    const ok = await askConfirm({
        title: '还原未保存的改动？',
        text: `会把本页 ${dirtyCount.value} 处未保存的参数改动恢复成上次保存/读取的值。`,
        okText: '还原',
        tone: 'danger'
    });
    if (!ok) {
        return;
    }
    reset();
}

/** 页面内数值输入 / 下拉统一 30px 高（naive small 默认 28px，只改本页主题变量） */
const controlTheme = { heightSmall: '30px' };

const overflowOptions = [
    { label: '排队（超时才拒绝）', value: 'queue' },
    { label: '直接拒绝（全忙就 429）', value: 'reject' }
];

/** 渠道优先顺序：capAsc = 按渠道内最小模型的上下文/输出规格从小到大先试；capDesc = 不按规格分批、直接按模型评分高的先上（老口径，一键回退）。 */
const channelPriorityOptions = [
    { label: '小规格先试（上下文/输出小的先试）', value: 'capAsc' },
    { label: '模型评分先上（老口径，直接按评分排）', value: 'capDesc' }
];

/** 选号策略：expiry = 积分最快到期且还有剩余的号优先（默认）；cursor = 从轮换游标位置挑下一个可用号。 */
const accountPickOptions = [
    { label: '到期优先（快过期的积分先用）', value: 'expiry' },
    { label: '游标轮换', value: 'cursor' }
];

/** 锁号作用域：account = 只锁被拒的那一个号；channelEgress = 锁「同渠道 + 同出口」下的全部号。 */
const lockScopeOptions = [
    { label: '只锁这个号（默认）', value: 'account' },
    { label: '锁渠道 + 出口（同出口的号一起歇）', value: 'channelEgress' }
];

const costOptions = [
    { label: '不看成本', value: 'off' },
    { label: '同分时选便宜的', value: 'tiebreak' },
    { label: '官方性之后直接比价格', value: 'prefer' }
];

/**
 * 候选 / 备选名单的可选渠道（2026-12-25 改）：
 * 原来是一个逗号分隔的文本框 —— 逗号打不出来（computed 的 get/set 每敲一个就 split 再 join 吃掉），
 * 填进去的还是裸族键，人看不出填的是啥、填错也不知道。
 * 现在改成「带标签的下拉多选 + 上下调顺序」：
 *   - 选项来自渠道族表（/api/router/families），值 = 族键（名单真正认的形态）；
 *   - 显示名取渠道标签（providerLabel），人看的是「Kimi-Plus订阅」这类名字；
 *   - 顺序 = 梯队内优先级，用上下按钮调（拖拽会误拖，按钮键盘也能用）；
 *   - 名单里列表外的族键（刚在网关建的渠道、Router 还没同步到）照旧显示，
 *     带「列表外」标记，手填区仍可补 —— 不能因为下拉里没有就把人填的藏起来。
 */
const { channels: metaChannels, familyMembers: metaFamilyMembers } = useChannelMeta();

/** 渠道族表：族键 → 成员渠道 id 列表（读不到就退回渠道 id 自己成族）。 */
const tierFamilyMembers = computed(() => {
    const members = metaFamilyMembers.value ?? {};
    return (provider) => {
        const text = String(provider ?? '').trim();
        const index = text.indexOf('::');
        const channelId = index > 0 ? text.slice(index + 2) : text;
        const list = members[channelId] ?? [channelId];
        return Array.isArray(list) && list.length > 0 ? list : [channelId];
    };
});

/** 族键的基名别名：-plugin / -cn 族键剥后缀得基名（后端 matchesProviderName 同口径，写基名能覆盖插件条目）。 */
const TIER_BASE_SUFFIXES = ['-plugin', '-cn'];

/** 基名 → 族键（只收带后缀的族键；多个族撞同一基名时取先出现的那个）。 */
const tierBaseAlias = computed(() => {
    const map = {};
    for (const familyKey of Object.keys(metaFamilyMembers.value ?? {})) {
        for (const suffix of TIER_BASE_SUFFIXES) {
            if (!familyKey.endsWith(suffix)) {
                continue;
            }
            const base = familyKey.slice(0, -suffix.length);
            if (base && !map[base]) {
                map[base] = familyKey;
            }
        }
    }
    return map;
});

/** 一个族键（或基名）的展示名：族内第一个有标签的渠道名；多成员族去地区版本词；都没有就退回键本身。 */
function tierFamilyLabel(familyKey) {
    const text = String(familyKey ?? '').trim();
    const key = tierBaseAlias.value[text] ?? text;
    const members = tierFamilyMembers.value(key);
    for (const member of members) {
        const label = providerLabel(member, { withAccess: false });
        if (label && label !== member) {
            if (members.length > 1) {
                return familyBrandLabelOf(label);
            }
            return label;
        }
    }
    return text;
}

/** 下拉选项：族表里的全部族键 + 其基名别名（-plugin / -cn 剥后缀）+ 渠道清单里的裸渠道 id。 */
const tierOptions = computed(() => {
    const options = [];
    const seen = new Set();
    const push = (value, label, outside) => {
        const key = String(value ?? '').trim();
        if (!key || seen.has(key)) {
            return;
        }
        seen.add(key);
        options.push({ value: key, label, outside: outside === true });
    };
    for (const familyKey of Object.keys(metaFamilyMembers.value ?? {})) {
        push(familyKey, tierFamilyLabel(familyKey), false);
    }
    for (const [base, familyKey] of Object.entries(tierBaseAlias.value)) {
        push(base, tierFamilyLabel(familyKey), false);
    }
    for (const channel of metaChannels.value ?? []) {
        const id = String(channel?.id ?? '').trim();
        if (!id) {
            continue;
        }
        const label = String(channel?.label ?? '').trim() || id;
        push(id, label, false);
    }
    return options;
});

/** 某份名单的下拉选项：族表选项 + 名单里列表外的族键（带「列表外」标记，不隐藏）。 */
function tierSelectOptions(list) {
    const known = new Set(tierOptions.value.map(item => item.value));
    const options = [...tierOptions.value];
    for (const key of list ?? []) {
        const text = String(key ?? '').trim();
        if (!text || known.has(text)) {
            continue;
        }
        known.add(text);
        options.push({ value: text, label: `${text}（列表外）`, outside: true });
    }
    return options;
}

/** 候选名单（第二梯队）。顺序 = 梯队内优先级，靠前先上场。 */
const candidateList = computed({
    get() {
        const list = routing.value.candidateProviders;
        return Array.isArray(list) ? list : [];
    },
    set(value) {
        routing.value.candidateProviders = Array.isArray(value) ? [...value] : [];
    }
});

/** 备选名单（第三梯队）。顺序 = 梯队内优先级，靠前先上场。 */
const backupList = computed({
    get() {
        const list = routing.value.backupProviders;
        return Array.isArray(list) ? list : [];
    },
    set(value) {
        routing.value.backupProviders = Array.isArray(value) ? [...value] : [];
    }
});

const candidateSelectOptions = computed(() => tierSelectOptions(candidateList.value));
const backupSelectOptions = computed(() => tierSelectOptions(backupList.value));

/** 推理参数去重白名单（按渠道）：只在两套推理档位同时出现时删 reasoning.effort；留空 = 不处理。 */
const reasoningDedupeList = computed({
    get() {
        const list = routing.value.reasoningDedupeProviders;
        if (Array.isArray(list)) {
            return list;
        }
        return [];
    },
    set(value) {
        if (Array.isArray(value)) {
            routing.value.reasoningDedupeProviders = [...value];
        } else {
            routing.value.reasoningDedupeProviders = [];
        }
    }
});
const reasoningDedupeSelectOptions = computed(() => tierSelectOptions(reasoningDedupeList.value));

/**
 * 下拉项渲染：显示「渠道名（族键）」，让人在选择时就知道存的是哪个键；
 * 列表外的族键（Router 还没同步到）额外标「列表外」。
 * naive-ui 的 render-label 收 { label, value, outside }。
 */
function renderTierOption(option) {
    const item = option ?? {};
    const value = String(item.value ?? '');
    const text = String(item.label ?? value);
    if (item.outside) {
        return text;
    }
    return value === text ? text : `${text}（${value}）`;
}

/** 梯队内优先级调整：上移一位 / 下移一位（靠前的先上场）。 */
function moveTierItem(list, index, delta) {
    const next = [...list];
    const target = index + delta;
    if (index < 0 || index >= next.length || target < 0 || target >= next.length) {
        return next;
    }
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    return next;
}

function moveCandidate(index, delta) {
    candidateList.value = moveTierItem(candidateList.value, index, delta);
}

function moveBackup(index, delta) {
    backupList.value = moveTierItem(backupList.value, index, delta);
}

/** 手动补一个族键（列表外的渠道：刚在网关建好、Router 还没同步到的那批）。 */
function addTierKey(list, text) {
    const key = String(text ?? '').trim().toLowerCase();
    if (!key) {
        return list;
    }
    if (list.includes(key)) {
        return list;
    }
    return [...list, key];
}

const manualCandidateKey = ref('');
const manualBackupKey = ref('');
const manualReasoningDedupeKey = ref('');

function addCandidateKey() {
    candidateList.value = addTierKey(candidateList.value, manualCandidateKey.value);
    manualCandidateKey.value = '';
}

function addBackupKey() {
    backupList.value = addTierKey(backupList.value, manualBackupKey.value);
    manualBackupKey.value = '';
}

function addReasoningDedupeKey() {
    reasoningDedupeList.value = addTierKey(reasoningDedupeList.value, manualReasoningDedupeKey.value);
    manualReasoningDedupeKey.value = '';
}

/** 对外模型规格读数：上下文 / 输出两个上限一起显示，配置未加载时显示占位符。 */
const publicLimitText = computed(() => {
    const input = routing.value.publicModelMaxInputTokens;
    const output = routing.value.publicModelMaxOutputTokens;
    if (input === null || input === undefined || output === null || output === undefined) {
        return '—';
    }
    return `${input} / ${output}`;
});

/** 顶部读数：配置来源、并发上限、号冷却、对外模型上限。账号暂停带实时换算（1200 → ≈ 20 分钟）。 */
const stats = computed(() => ([
    { label: '配置来源', value: source.value === 'mysql' ? '数据库' : '本地文件', hint: db.value?.database ?? '—' },
    { label: '单渠道同时处理', value: routing.value.maxInFlightPerChannel ?? '—', hint: '全局默认值；单渠道在「限制器配置」页单独覆盖' },
    { label: '账号暂停', value: routing.value.accountCooldownSec ?? '—',
        hint: `秒 · ${fmtSecondsHuman(routing.value.accountCooldownSec).replace('= ', '≈ ')}` },
    { label: '对外模型上限', value: publicLimitText.value, hint: '上下文 / 输出 token' }
]));

onMounted(refresh);
// 候选 / 备选名单的下拉选项来自渠道族表与标签表：进页时拉一次（读不到不阻断，
// 下拉退化成只有已填项，其余照常可保存）
ensureChannelMeta().catch(() => {});
</script>

<template>
    <div class="account-page">
        <section class="acct-panel pp-panel">
            <div class="pp-toolbar">
                <span class="pp-toolbar-note" title="改完点「保存」即写入数据库；标「需重启」的项要重启服务才生效">
                    改完点「保存」即写入数据库；标「需重启」的项要重启服务才生效
                </span>
                <div class="pp-toolbar-actions">
                    <span v-if="savedAt" class="pp-note">已保存 · {{ fmtClock(savedAt) }}</span>
                    <span class="pp-note">配置版本 {{ db?.revision ?? '—' }}</span>
                    <button class="btn small" :disabled="loading" @click="refreshGuarded">刷新</button>
                </div>
            </div>

            <div v-if="source === 'file'" class="plan-notice danger">
                数据库不可用，当前使用本地文件配置；保存会失败，等数据库恢复后点「刷新」再改。
            </div>
            <div v-if="error" class="plan-notice danger">保存失败：{{ error }}</div>

            <div class="pp-stats">
                <div v-for="item in stats" :key="item.label" class="pp-stat">
                    <span class="pp-stat-label">{{ item.label }}</span>
                    <span class="pp-stat-value">{{ item.value }}</span>
                    <span class="pp-stat-hint" :title="item.hint">{{ item.hint }}</span>
                </div>
            </div>

            <div v-if="loading && !loaded" class="pp-skeleton" aria-hidden="true">
                <div v-for="card in 4" :key="card" class="pp-skeleton-card">
                    <span class="pp-sk pp-sk-title"></span>
                    <span v-for="row in 4" :key="row" class="pp-sk pp-sk-row"></span>
                </div>
            </div>

            <div v-else class="pp-grid">
                <section v-for="(group, groupIndex) in GROUPS" :key="group.title" class="pp-group">
                    <header class="pp-group-head">
                        <div class="pp-group-title-wrap">
                            <span class="pp-group-no">{{ String(groupIndex + 1).padStart(2, '0') }}</span>
                            <span class="pp-group-title">{{ group.title }}</span>
                            <span class="pp-group-hint" :title="group.hint">{{ group.hint }}</span>
                        </div>
                        <span v-if="group.fields.length > 0" class="pp-pill">{{ group.fields.length }} 项</span>
                    </header>
                    <div class="pp-list">
                        <div v-for="field in group.fields" :key="field.key" class="pp-row">
                            <div class="pp-text">
                                <span class="pp-label">
                                    {{ field.label }}
                                    <span v-if="field.restart" class="pp-restart">需重启</span>
                                </span>
                                <span class="pp-key">{{ field.key }}</span>
                                <span class="pp-hint" :title="field.hint">{{ field.hint }}</span>
                            </div>
                            <div class="pp-input">
                                <n-switch
                                    v-if="field.type === 'bool'"
                                    v-model:value="routing[field.key]"
                                    size="small"
                                />
                                <n-input-number
                                    v-else
                                    v-model:value="routing[field.key]"
                                    size="small"
                                    :min="field.min"
                                    :step="field.step"
                                    :precision="field.precision"
                                    :theme-overrides="controlTheme"
                                    class="pp-num"
                                />
                                <!-- 换算占位常驻：时间字段显示等式，其余留空 —— 所有输入框右缘对齐同一竖线 -->
                                <div class="pp-convert">
                                    {{ isDurationField(field.key) ? fmtSecondsHuman(routing[field.key]) : '' }}
                                </div>
                            </div>
                        </div>
                        <div v-if="group.extra === 'overflow'" class="pp-row">
                            <div class="pp-text">
                                <span class="pp-label">满了怎么办</span>
                                <span class="pp-key">overflowPolicy</span>
                                <span class="pp-hint">排队等空位，还是直接告诉客户端「太忙了」</span>
                            </div>
                            <div class="pp-input">
                                <n-select
                                    v-model:value="routing.overflowPolicy"
                                    size="small"
                                    :options="overflowOptions"
                                    :theme-overrides="controlTheme"
                                    class="pp-select"
                                />
                                <div class="pp-convert"></div>
                            </div>
                        </div>
                        <div v-if="group.extra === 'candidate'" class="pp-row">
                            <div class="pp-text">
                                <span class="pp-label">候选渠道（正常渠道繁忙时接第二梯队）</span>
                                <span class="pp-key">candidateProviders</span>
                                <span class="pp-hint">从下拉里选渠道（显示渠道名，存的是族键）；留空 = 不启用。<b>顺序 = 梯队内优先级</b>，靠前先上场，用箭头调（同一位次再按评分 / 健康分等原口径排）。正常渠道能接时它不参与；正常渠道并发满 / 要排队 / 换号锁拿不到 / 没号可换时，立刻由候选渠道接单，不等队列满、不等排队超时、不等请求失败。候选也接不住才看备选梯队。保存即生效</span>
                            </div>
                            <div class="pp-tier">
                                <n-select
                                    v-model:value="candidateList"
                                    multiple
                                    filterable
                                    size="small"
                                    :options="candidateSelectOptions"
                                    :render-label="renderTierOption"
                                    :theme-overrides="controlTheme"
                                    placeholder="选候选渠道（留空 = 不启用）"
                                />
                                <div class="pp-tier-list" v-if="candidateList.length">
                                    <div class="pp-tier-item" v-for="(key, index) in candidateList" :key="key">
                                        <span class="pp-tier-rank">{{ index + 1 }}</span>
                                        <span class="pp-tier-name">{{ tierFamilyLabel(key) }}</span>
                                        <span class="pp-tier-key">{{ key }}</span>
                                        <button type="button" class="pp-tier-btn" :disabled="index === 0" @click="moveCandidate(index, -1)">↑</button>
                                        <button type="button" class="pp-tier-btn" :disabled="index === candidateList.length - 1" @click="moveCandidate(index, 1)">↓</button>
                                    </div>
                                </div>
                                <div class="pp-tier-manual">
                                    <n-input
                                        v-model:value="manualCandidateKey"
                                        size="small"
                                        placeholder="手动补族键（如刚建的渠道）"
                                        :theme-overrides="controlTheme"
                                        @keyup.enter="addCandidateKey"
                                    />
                                    <button type="button" class="pp-tier-add" @click="addCandidateKey">加入</button>
                                </div>
                            </div>
                        </div>
                        <div v-if="group.extra === 'backup'" class="pp-row">
                            <div class="pp-text">
                                <span class="pp-label">备选渠道（正常与候选都接不住时接第三梯队）</span>
                                <span class="pp-key">backupProviders</span>
                                <span class="pp-hint">从下拉里选渠道（显示渠道名，存的是族键；命中规则与候选名单同一份：选基名也能覆盖插件条目）；留空 = 不启用。<b>顺序 = 梯队内优先级</b>，靠前先上场，用箭头调。正常与候选渠道能接时它不参与；两级都接不住（并发满 / 要排队 / 换号锁拿不到 / 没号可换）时立刻由备选渠道接单，不等队列满、不等排队超时、不等请求失败。备选也接不住才排队或 429。保存即生效</span>
                            </div>
                            <div class="pp-tier">
                                <n-select
                                    v-model:value="backupList"
                                    multiple
                                    filterable
                                    size="small"
                                    :options="backupSelectOptions"
                                    :render-label="renderTierOption"
                                    :theme-overrides="controlTheme"
                                    placeholder="选备选渠道（留空 = 不启用）"
                                />
                                <div class="pp-tier-list" v-if="backupList.length">
                                    <div class="pp-tier-item" v-for="(key, index) in backupList" :key="key">
                                        <span class="pp-tier-rank">{{ index + 1 }}</span>
                                        <span class="pp-tier-name">{{ tierFamilyLabel(key) }}</span>
                                        <span class="pp-tier-key">{{ key }}</span>
                                        <button type="button" class="pp-tier-btn" :disabled="index === 0" @click="moveBackup(index, -1)">↑</button>
                                        <button type="button" class="pp-tier-btn" :disabled="index === backupList.length - 1" @click="moveBackup(index, 1)">↓</button>
                                    </div>
                                </div>
                                <div class="pp-tier-manual">
                                    <n-input
                                        v-model:value="manualBackupKey"
                                        size="small"
                                        placeholder="手动补族键（如刚建的渠道）"
                                        :theme-overrides="controlTheme"
                                        @keyup.enter="addBackupKey"
                                    />
                                    <button type="button" class="pp-tier-add" @click="addBackupKey">加入</button>
                                </div>
                            </div>
                        </div>
                        <div v-if="group.extra === 'reasoningDedupe'" class="pp-row">
                            <div class="pp-text">
                                <span class="pp-label">推理参数去重（白名单渠道）</span>
                                <span class="pp-key">reasoningDedupeProviders</span>
                                <span class="pp-hint">客户端同时发 reasoning_effort（或 reasoningEffort）和 reasoning.effort 时，只对这里的渠道删掉 reasoning.effort、保留顶层档位（reasoning 里的其它字段如 summary 原样保留），避免上游报「两个推理参数不能同时出现」；留空 = 不处理。保存即生效</span>
                            </div>
                            <div class="pp-tier">
                                <n-select
                                    v-model:value="reasoningDedupeList"
                                    multiple
                                    filterable
                                    size="small"
                                    :options="reasoningDedupeSelectOptions"
                                    :render-label="renderTierOption"
                                    :theme-overrides="controlTheme"
                                    placeholder="选要做去重的渠道（留空 = 不处理）"
                                />
                                <div class="pp-tier-manual">
                                    <n-input
                                        v-model:value="manualReasoningDedupeKey"
                                        size="small"
                                        placeholder="手动补渠道 id（如刚建的渠道）"
                                        :theme-overrides="controlTheme"
                                        @keyup.enter="addReasoningDedupeKey"
                                    />
                                    <button type="button" class="pp-tier-add" @click="addReasoningDedupeKey">加入</button>
                                </div>
                            </div>
                        </div>
                        <div v-if="group.extra === 'cost'" class="pp-row">
                            <div class="pp-text">
                                <span class="pp-label">哪一步比价格</span>
                                <span class="pp-key">costMode</span>
                                <span class="pp-hint">不看成本 / 同分时选便宜的 / 官方性之后直接比价格</span>
                            </div>
                            <div class="pp-input">
                                <n-select
                                    v-model:value="routing.costMode"
                                    size="small"
                                    :options="costOptions"
                                    :theme-overrides="controlTheme"
                                    class="pp-select"
                                />
                                <div class="pp-convert"></div>
                            </div>
                        </div>
                        <div v-if="group.extra === 'cost'" class="pp-row">
                            <div class="pp-text">
                                <span class="pp-label">实测健康分参与排序</span>
                                <span class="pp-key">useObservedMetrics</span>
                                <span class="pp-hint">关掉后只按尝试顺序、模型评分和官方来源排（改完需重启服务）</span>
                            </div>
                            <div class="pp-input">
                                <n-switch v-model:value="routing.useObservedMetrics" size="small" />
                                <div class="pp-convert"></div>
                            </div>
                        </div>
                        <div v-if="group.extra === 'priority'" class="pp-row">
                            <div class="pp-text">
                                <span class="pp-label">先挑哪个渠道</span>
                                <span class="pp-key">channelPriorityMode</span>
                                <span class="pp-hint">按渠道内最小模型的上下文 / 输出规格从小到大先试（大规格留兜底）／不按规格分批、直接按模型评分高的先上（老口径，一键回退）</span>
                            </div>
                            <div class="pp-input">
                                <n-select
                                    v-model:value="routing.channelPriorityMode"
                                    size="small"
                                    :options="channelPriorityOptions"
                                    :theme-overrides="controlTheme"
                                    class="pp-select"
                                />
                                <div class="pp-convert"></div>
                            </div>
                        </div>
                        <div v-if="group.extra === 'pick'" class="pp-row">
                            <div class="pp-text">
                                <span class="pp-label">换号时先挑谁</span>
                                <span class="pp-key">accountPickMode</span>
                                <span class="pp-hint">积分最快到期且还有剩余的号优先（默认；只在首次激活、换号时生效，活跃号直连不受影响）／从游标位置轮换下一个可用号</span>
                            </div>
                            <div class="pp-input">
                                <n-select
                                    v-model:value="routing.accountPickMode"
                                    size="small"
                                    :options="accountPickOptions"
                                    :theme-overrides="controlTheme"
                                    class="pp-select"
                                />
                                <div class="pp-convert"></div>
                            </div>
                        </div>
                        <div v-if="group.extra === 'pick'" class="pp-row">
                            <div class="pp-text">
                                <span class="pp-label">限流锁号锁到哪一级</span>
                                <span class="pp-key">lockScope</span>
                                <span class="pp-hint">默认只锁被拒的那一个号；选「渠道 + 出口」时，同一个出口上的号一起歇、同渠道别的出口照常接单（上游按出口 IP 判风控，换个出口再试可能就放行）。只对 429 真限流生效：额度耗尽 / 凭证失效 / 特性限制是账号自身状态，仍只锁该号</span>
                            </div>
                            <div class="pp-input">
                                <n-select
                                    v-model:value="routing.lockScope"
                                    size="small"
                                    :options="lockScopeOptions"
                                    :theme-overrides="controlTheme"
                                    class="pp-select"
                                />
                                <div class="pp-convert"></div>
                            </div>
                        </div>
                    </div>
                </section>
            </div>

            <div class="pp-savebar">
                <div class="pp-savebar-text">
                    <span v-if="dirtyCount > 0" class="pp-pill warn">未保存 {{ dirtyCount }} 处修改</span>
                    <span v-else class="pp-muted">没有未保存的修改</span>
                </div>
                <div class="pp-savebar-actions">
                    <button class="btn small" :disabled="saving || dirtyCount === 0" @click="resetGuarded">还原</button>
                    <button class="btn small primary" :disabled="saving || dirtyCount === 0" @click="save">
                        {{ saving ? '保存中…' : '保存' }}
                    </button>
                </div>
            </div>

            <div class="pp-footer">
                <span>保存即写入数据库 · 标「需重启」的项重启后生效 · 重启后从数据库重新读取</span>
                <span>改错了点「刷新」能拿回当前保存的值</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 运行参数页视觉：参数分组卡片 + 对齐的数值控件 ───────────
   令牌统一取 styles.css 的 :root；本页只做版式，不改参数与保存逻辑。 */

.pp-panel {
    min-width: 0;
}

.pp-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.pp-toolbar-note {
    flex: 1;
    min-width: 0;
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.pp-toolbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.pp-note {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
}

/* 说明卡：本页统一成软底细边 + 左侧色条，不再是一整块纯色底 */
.plan-notice {
    border-color: #f5ddb0;
    border-radius: 9px;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    color: #92400e;
    box-shadow: inset 3px 0 0 rgba(217, 119, 6, 0.32);
}

.plan-notice.danger {
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
    box-shadow: inset 3px 0 0 rgba(220, 38, 38, 0.32);
}

.plan-notice.info {
    border-color: #c4e5f8;
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    color: #075985;
    box-shadow: inset 3px 0 0 rgba(14, 165, 233, 0.32);
}

/* 读数卡：四块汇总 */
.pp-stats {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px;
    padding: 12px 14px 0;
}

.pp-stat {
    display: flex;
    flex-direction: column;
    min-width: 0;
    padding: 12px 16px;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #f9fbff 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 14px 28px -26px rgba(30, 41, 89, 0.30);
    transition: box-shadow 0.15s, transform 0.15s;
}

.pp-stat:hover {
    transform: translateY(-1px);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 3px 8px rgba(16, 24, 40, 0.08),
        0 18px 32px -24px rgba(30, 41, 89, 0.36);
}

.pp-stat-label {
    overflow: hidden;
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pp-stat-value {
    margin-top: 2px;
    color: var(--text);
    font-size: 21px;
    font-weight: 600;
    line-height: 1.25;
    letter-spacing: -0.3px;
    font-variant-numeric: tabular-nums;
}

.pp-stat-hint {
    overflow: hidden;
    margin-top: 2px;
    color: var(--muted);
    font-size: 10.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

/* 参数分组：单列卡片，从上到下排（2026-12-25 起：双列瀑布流说明挤、长 hint 看不全，改单列） */
.pp-grid {
    column-count: 1;
    column-gap: 12px;
    padding: 12px 14px;
}

.pp-group {
    display: block;
    width: 100%;
    margin-bottom: 12px;
    break-inside: avoid;
    page-break-inside: avoid;
    overflow: hidden;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 52%, #fafbfe 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
}

.pp-group-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.pp-group-title-wrap {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
}

/* 分组编号：与「规格档位 / 能力档位」页的编号徽标同一口径 */
.pp-group-no {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 7px;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 700;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 0 0 3px rgba(79, 70, 229, 0.05);
}

.pp-group-title {
    flex: none;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
}

.pp-group-hint {
    overflow: hidden;
    color: var(--muted);
    font-size: 12px;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.pp-pill {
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
}

.pp-pill.warn {
    border-color: #f5ddb0;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    color: #b45309;
}

/* 参数行：单列后说明在上、控件在下，长 hint 整行展开不再省略 */
.pp-list {
    display: flex;
    flex-direction: column;
}

.pp-row {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
    padding: 12px 16px;
    border-top: 1px solid #f2f4f7;
    transition: background 0.15s;
}

.pp-row:hover {
    background: #f3f7ff;
}

.pp-row:first-child {
    border-top: none;
}

.pp-text {
    flex: none;
    min-width: 0;
}

.pp-label {
    display: block;
    color: var(--text-soft);
    font-size: 13px;
    font-weight: 600;
    line-height: 1.4;
}

.pp-key {
    display: inline-block;
    margin-left: 8px;
    color: var(--faint);
    font-family: var(--font-mono);
    font-size: 10.5px;
    line-height: 1.3;
}

/* 「需重启」徽标：启动时被捕获的参数，保存只写库、重启才生效 */
.pp-restart {
    display: inline-block;
    margin-left: 6px;
    padding: 0 6px;
    border: 1px solid #f5ddb0;
    border-radius: 99px;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    color: #b45309;
    font-size: 10px;
    font-weight: 600;
    line-height: 15px;
    vertical-align: 1px;
}

.pp-hint {
    display: block;
    margin-top: 3px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.6;
}

/* 控件行：紧凑控件靠左排，数字与下拉不再贴右 */
.pp-input {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: none;
}

.pp-num {
    flex: 0 0 300px;
    width: 300px;
}

.pp-select {
    flex: 0 0 440px;
    width: 440px;
}

/* 候选渠道输入框：与下拉同宽（渠道族键串比单个数字长） */
.pp-input-wide {
    flex: 0 0 440px;
    width: 440px;
}

/* 候选 / 备选名单：下拉 + 顺序列表 + 手填补录竖排一块（横排会把左侧说明挤成竖排窄条） */
.pp-tier {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
    flex: none;
    width: 100%;
    max-width: 720px;
}

/* 候选 / 备选名单：已选项的顺序列表（顺序 = 梯队内优先级） */
.pp-tier-list {
    width: 100%;
    margin-top: 0;
    border: 1px solid #e8ecf3;
    border-radius: 6px;
    background: #fbfcfe;
    max-height: 240px;
    overflow-y: auto;
}

.pp-tier-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    border-bottom: 1px solid #eef1f6;
    font-size: 11.5px;
    transition: background 0.12s;
}

.pp-tier-item:hover {
    background: #f3f7ff;
}

.pp-tier-item:last-child {
    border-bottom: none;
}

.pp-tier-rank {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 18px;
    width: 18px;
    height: 18px;
    border-radius: 99px;
    background: linear-gradient(180deg, #eef4ff 0%, #e3edff 100%);
    color: #3b6fd4;
    font-family: var(--font-mono);
    font-size: 10px;
    font-weight: 600;
    line-height: 1;
}

.pp-tier-name {
    flex: 1;
    min-width: 0;
    color: var(--text-soft);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pp-tier-key {
    flex: 0 0 auto;
    max-width: 108px;
    color: var(--faint);
    font-family: var(--font-mono);
    font-size: 10px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pp-tier-btn {
    flex: 0 0 20px;
    width: 20px;
    height: 20px;
    padding: 0;
    border: 1px solid #d9dfe8;
    border-radius: 4px;
    background: #fff;
    color: var(--text-soft);
    font-size: 11px;
    line-height: 1;
    cursor: pointer;
}

.pp-tier-btn:hover:not(:disabled) {
    border-color: #9db8e8;
    background: #f3f7ff;
}

.pp-tier-btn:disabled {
    color: #c8cedb;
    cursor: not-allowed;
}

/* 手动补族键：给刚在网关建好、Router 还没同步到的渠道用 */
.pp-tier-manual {
    display: flex;
    align-items: center;
    gap: 4px;
    flex: none;
    width: 100%;
    margin-top: 0;
}

.pp-tier-add {
    flex: 0 0 auto;
    height: 30px;
    padding: 0 8px;
    border: 1px solid #d9dfe8;
    border-radius: 4px;
    background: #fff;
    color: var(--text-soft);
    font-size: 11.5px;
    cursor: pointer;
}

.pp-tier-add:hover {
    border-color: #9db8e8;
    background: #f3f7ff;
}

.pp-num :deep(.n-input__input-el) {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

.pp-convert {
    flex: 0 1 auto;
    min-height: 1px;
    color: var(--muted);
    font-size: 12px;
    text-align: left;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

/* 空态 / 骨架 */
.pp-skeleton {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
    padding: 12px 14px;
}

.pp-skeleton-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--panel);
}

.pp-sk {
    display: block;
    height: 12px;
    border-radius: 6px;
    background: linear-gradient(100deg, #eef1f6 20%, #f8faff 42%, #eef1f6 64%);
    background-size: 220% 100%;
    animation: pp-sk-shimmer 1.4s linear infinite;
}

.pp-sk-title {
    width: 32%;
    height: 14px;
}

.pp-sk-row {
    width: 100%;
}

@keyframes pp-sk-shimmer {
    0% {
        background-position: 130% 0;
    }

    100% {
        background-position: -30% 0;
    }
}

.pp-muted {
    color: var(--muted);
    font-size: 11.5px;
}

/* 保存条 / 页脚 */
.pp-savebar {
    position: sticky;
    bottom: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 14px;
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.94) 0%, rgba(249, 251, 255, 0.92) 100%);
    backdrop-filter: blur(6px);
}

.pp-savebar-text {
    min-width: 0;
}

.pp-savebar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.pp-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 14px;
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
    color: var(--muted);
    font-size: 11.5px;
}

@media (max-width: 1280px) {
    .pp-stats {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .pp-grid {
        column-count: 1;
    }

    .pp-skeleton {
        grid-template-columns: 1fr;
    }
}

@media (prefers-reduced-motion: reduce) {
    .pp-row {
        transition: none;
    }

    .pp-sk {
        animation: none;
    }
}
</style>
