/**
 * 失败处置的时长与阈值：前后端唯一真源（server 与 web 都从这里读，别再各写一份）。
 *
 * 三组：
 * - FIXED_FAILURE_SEC：渠道专属规则的固定策略值，不随路由配置变化；
 * - ROUTING_DURATION_DEFAULTS：路由配置里「歇多久」的默认值（管理台可改，这里做首灌种子与页面兜底）；
 * - CONTEXT_CAP_MIN_TOKENS / CONTEXT_CAP_SAFETY：大请求记上下文上限的阈值与安全系数。
 *
 * 口径：这里的值只做默认与固定值；运行期实际时长以 MySQL router_setting 为准
 * （管理台「运行参数」保存后热生效），页面展示时优先用接口下发的实际配置。
 */

/** 渠道专属规则的固定时长（秒） */
export const FIXED_FAILURE_SEC = {
    /** LobsterAI 风控码 40302：该号锁 4 小时 */
    lobsteraiAccountFreeze: 4 * 3600,
    /** LobsterAI 风控码 40302：整条渠道退避 2 小时 */
    lobsteraiChannelFreeze: 2 * 3600,
    /** LobsterAI 额度码 40301：该号冷却 30 分钟（签到 / 每日奖励补回积分前别再选它，渠道不退避） */
    lobsteraiCreditLock: 1800,
    /**
     * raccoon 积分不足（400 + upstream_code 1000007）：该号冷却 30 分钟。
     * 积分耗尽是号的问题（同渠道其它号余额正常），渠道不退避；余额快照没刷到 0 之前（如显示还剩 98 积分，
     * 不够一次请求的消耗），零额度硬闸拦不住它，这 30 分钟用来补这个空窗、避免同一单连续撞同一个空号。
     */
    raccoonCreditLock: 1800,
    /** Loomy 上游 4xx：该号锁 4 小时 */
    loomyAccountLock: 4 * 3600,
    /** Loomy 上游 4xx：整条渠道退避 2 小时 */
    loomyChannelBackoff: 2 * 3600,
    /** Trae 传输失败：该「渠道 × 模型」条目排除 2 小时 */
    traeModelExclude: 2 * 3600,
    /** CodeArts 内容审核拒答（81011.403）：该「渠道 × 模型」条目排除 60 秒 */
    codeartsContentRefuseExclude: 60,
    /**
     * CodeArts 积分耗尽（TM.00001050）：该号冷却 30 分钟。
     * 积分耗尽是号的问题（同渠道其它号余额正常），渠道不退避；余额闸读到 0 后会长期拦住它，
     * 这 30 分钟只用来补「余额快照还没刷到」的空窗，避免同一单连续撞同一个空号。
     */
    codeartsCreditLock: 1800,
    /**
     * OfficeAce AppKey 失效（APIG.1009）：该号冷却 10 分钟。
     * 实测同号撞完 401 一分钟后又能 200（2026-12-07 13:22 → 13:23），是上游鉴权偶发拒绝，
     * 不是凭证永久失效：冷却只用于躲开这一小段，别按 1 小时的凭证硬锁白废一个健康号。
     */
    officeaceAuthLock: 600,
    /**
     * OfficeAce 未接入华为云 MaaS（MaaSNotLinked）该号冷却 12 小时。
     * 这是账号凭据缺 modelAppKey、需要人到 OfficeAce 客户端做一次「接入华为云 MaaS」，
     * Router 自己恢复不了：冷却久一点，别每小时拿同一个号撞同一堵墙；修好后下一轮同步自动恢复。
     */
    officeaceMaasLock: 43200,
    /** qwenwork 上游拒绝访问（403 runtime_upstream_error）：该号冷却 30 分钟 */
    qwenworkRefusedAccountLock: 1800,
    /** qwenwork 上游拒绝访问：该「渠道 × 模型」条目排除 60 秒 */
    qwenworkRefusedModelExclude: 60,
    /** route_empty 且能力未声明：条目排除 30 分钟（目录问题，重试也白搭） */
    routeEmptyCapabilityExclude: 1800,
    /** 单号组在网关侧缺失：该号短冷却 60 秒 */
    noGroupCooldown: 60
};

/** 路由配置里各类时长的默认值（秒）；键名与 DEFAULTS.routing 一一对应 */
export const ROUTING_DURATION_DEFAULTS = {
    /** 换号后锁的秒数：同渠道两次换号至少隔这么久 */
    switchLockSec: 1800,
    /**
     * 稳定锁续期：每次用现有活跃号接请求时，剩余锁窗不足这么多秒就补一次锁。
     * 0 = 不续期（退回「只在激活 / 换号 / 失败时上锁」的老口径）。
     */
    switchLockRefreshWithinSec: 600,
    /** 稳定锁续期补到多少秒（从本次请求时刻起算） */
    switchLockRefreshToSec: 900,
    /** 调用失败后给渠道加的换号锁秒数：锁期内同渠道不换号，请求只能换渠道（与账号锁相互独立） */
    callFailSwitchLockSec: 600,
    /** 429 限流兜底冷却：上游给的时间短于这个值时不采信（网关兜底常见 60 秒） */
    accountCooldownSec: 1800,
    /** 401 / 未识别 403 的长冷却 */
    accountHardBlockSec: 3600,
    /** 5xx / 连不上 / 非 JSON 的渠道退避 */
    channelBackoffSec: 10,
    /** 慢请求判定：发出到首块数据超过这个秒数算慢 */
    slowFirstByteSec: 60,
    /** 被判慢的渠道退避 */
    slowChannelBackoffSec: 120,
    /** 被判慢时当前号冷却 */
    slowAccountCooldownSec: 600,
    /** 排队等位的总上限 */
    queueTimeoutSec: 45,
    /** 429 升级计数窗口 */
    rateLimitEscalateWindowSec: 3600,
    /** 429 升级后的锁号时长 */
    rateLimitEscalateBlockSec: 14400,
    /** 429 升级时整条渠道一起退避（0 = 不退避渠道） */
    rateLimitEscalateChannelBackoffSec: 7200,
    /** 冷却下限：再短的冷却也要歇这么久 */
    accountCooldownMinSec: 5,
    /** 永久失效账号的隔离时长 */
    permanentBlockSec: 86400,
    /** 特性限制（仅支持单轮 / 不支持工具）的有效期：命中时打标记并本单换渠道重试 */
    featureBlockSec: 3600,
    /** route_empty 时把「渠道 × 模型」条目排除多久 */
    routeEmptyRetrySec: 60,
    /** 图片能力屏蔽时长 */
    visionBlockSec: 3600,
    /** 上下文上限有效期 */
    contextCapSec: 21600,
    /** 403 区域限制（上游明说「这个地区不给用」）时把该「渠道 × 模型」条目排除多久 */
    regionBlockSec: 21600,
    /**
     * 403 「号 × 模型权限受限」（上游明说这个号没这个模型的权限，如豆包工作
     * doubaowork_model_restricted）时把该「账号 × 模型」组合排除多久。
     * 只挡这个号在这个模型上的服务，同号其他模型、同渠道其他号照常。
     */
    accountModelExcludeSec: 86400,
    /** 重试预算的统计窗口 */
    retryBudgetWindowSec: 60,
    /** 实测指标半衰期：越新样本权重越大 */
    observedHalfLifeSec: 600,
    /** 实测指标刷新间隔 */
    metricsRefreshSec: 30
};

/**
 * 外部并发闸：渠道的上游是别的号池入口（如面板 /wbhub/v1，总闸 4 路）时，
 * 先看入口的处理中数再决定发不发。
 * - reserve：给入口其它调用方留的路数 —— 本路由发出去之后，对方至少还有这么多路可用；
 * - backoffSec：被入口以「并发已满」拒掉后的起步退避（只跳过不发时不退避）；
 * - escalateCount / escalateWindowSec：窗口内连续被拒满这么多次，说明入口长时间满载；
 * - escalateBackoffSec：升级后的整条渠道退避时长。
 */
export const EXTERNAL_INFLIGHT_POLICY = {
    reserve: 2,
    backoffSec: 30,
    escalateCount: 3,
    escalateWindowSec: 600,
    escalateBackoffSec: 600
};

/** 记上下文上限的最小请求规模：小于这个估算量不记（参数错误别误伤小请求） */
export const CONTEXT_CAP_MIN_TOKENS = 100000;

/** 上下文上限安全系数：失败时的估算值打折，宁可早一点绕开 */
export const CONTEXT_CAP_SAFETY = 0.8;

/**
 * 单号组快照过期阈值：网关同步快照超过这么久没更新就放行（fail-open），
 * 别让一次同步故障把选路卡死；组真缺失时仍由短冷却兜底。
 */
export const GROUP_SNAPSHOT_STALE_SEC = 600;
