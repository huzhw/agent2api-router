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
    /** LobsterAI 风控码 40302：该号锁 2 小时 */
    lobsteraiAccountFreeze: 2 * 3600,
    /** LobsterAI 风控码 40302：整条渠道退避 1 小时 */
    lobsteraiChannelFreeze: 3600,
    /** LobsterAI 额度码 40301：该号冷却 15 分钟（签到 / 每日奖励补回积分前别再选它，渠道不退避） */
    lobsteraiCreditLock: 900,
    /**
     * raccoon 积分不足（400 + upstream_code 1000007）：该号冷却 30 分钟。
     * 积分耗尽是号的问题（同渠道其它号余额正常），渠道不退避；余额快照没刷到 0 之前（如显示还剩 98 积分，
     * 不够一次请求的消耗），零额度硬闸拦不住它，这 30 分钟用来补这个空窗、避免同一单连续撞同一个空号。
     */
    raccoonCreditLock: 1800,
    /**
     * Magpie 用量上限（429 usage cap reached）：该号冷却 30 分钟。
     * 上限由 Magpie 按账号窗口设（如 Credits 93% / Daily pool 90%），到上限 Magpie 直接回 429；
     * 适配器通常已按 providers.json 的 accountCaps 提前判成不可路由，这条兜底用于读数没刷新 /
     * 上限刚被改到的空窗，避免按普通 429 升级成锁号 + 退避整条渠道。
     */
    magpieUsageCapLock: 1800,
    /**
     * meoo 积分不足（403 + code QUOTA_EXCEEDED / 文案「积分余额不足」）：该号冷却 30 分钟。
     * 额度是号自己的问题，渠道不退避；零额度硬闸要等余额快照刷到 ≤0 才拦，
     * 这 30 分钟补「读数还没刷到」的空窗，避免同一单连续重撞同一个空号。
     */
    meooCreditLock: 1800,
    /**
     * meoo 项目不可用（403，文案「项目不存在」/「项目不存在或未处于可用状态」）：该号冷却 30 分钟。
     * 调模型用的是项目 AK，项目被冻结 / 删除或 AK 失效后，凭证里缓存的旧 projectAk 不会自己变有效；
     * 冷却整号让同渠道其它号先接，用户在 Meoo 侧换好项目（重登 / 粘贴新 AK）后最迟 30 分钟自动恢复。
     */
    meooProjectInvalidLock: 1800,
    /**
     * meoo 无项目 AK（502，插件 loader 本地报错「Meoo 账号还没有项目 AK」）：该号冷却 30 分钟。
     * 这是单个号没拿到项目 AK，不是整条渠道故障：不能按通用 5xx 退避渠道或罚渠道换号锁。
     */
    meooNoProjectAkLock: 1800,
    /** Loomy 上游 4xx：该号锁 2 小时 */
    loomyAccountLock: 2 * 3600,
    /** Loomy 上游 4xx：整条渠道退避 1 小时 */
    loomyChannelBackoff: 3600,
    /**
     * Loomy 上游 502 超时（流内错误帧文案「上游返回 502: 响应超时」）：整条渠道退避 10 分钟。
     * 长流请求跑到上游超时（实测 606 秒），超时不是账号坏、也不是请求参数不兼容：
     * 不锁号、只退避渠道，下一单避开 Loomy 一段时间，避免反复接上同一条必超时的渠道。
     */
    loomyTimeoutBackoff: 10 * 60,
    /** Trae 传输失败：该「渠道 × 模型」条目排除 1 小时 */
    traeModelExclude: 3600,
    /**
     * Trae 4011 协议级拒绝（access_rejected / 业务码 4011 [U002]）：该号锁 24 小时。
     * 上游明确说不是短时限流（等待 / 重登 / 换号都不恢复）：锁该号 24 小时避免反复白撞；
     * 不退避渠道 —— 渠道退避按族键存档，trae 与 trae-cn 同族，会把还在正常服务的 Trae 渠道一起停掉。
     */
    traeAccessRejectedLock: 24 * 3600,
    /**
     * Trae 推理内容循环（reasoning content loop detected）：只排除该「渠道 × 模型」条目 60 秒。
     * 模型思考内容陷入循环重复时 Trae CN 上游主动终止本单（业务码 4000013，实测流内错误帧：
     * 已输出 2699 块思考内容、约 7.2 万字后报错）；同渠道同模型下一单很可能再犯，
     * 不锁号、不退避渠道（trae 与 trae-cn 同族，退避会连累还能用的 Trae 渠道）、
     * 不加失败换号锁，只排除该条目一小段，下一单换渠道 / 换模型重试。
     */
    traeReasoningLoopExclude: 60,
    /**
     * Trae 空收尾（ended its turn unfinished / answered nothing）：只排除该「渠道 × 模型」条目 60 秒。
     * Trae agent 任务把 turn 结束了却全程零输出（没说话也没调工具，2027-01-02 实测流内错误帧），
     * 属单次生成 / 模型侧偶发问题，与账号无关：不锁号、不退避渠道（trae 与 trae-cn 同族，
     * 退避会连累还能用的 Trae 渠道）、不加失败换号锁，只排除该条目一小段，下一单绕开。
     */
    traeEmptyTurnExclude: 60,
    /** CodeArts 内容审核拒答（81011.403）：该「渠道 × 模型」条目排除 60 秒 */
    codeartsContentRefuseExclude: 60,
    /**
     * CodeArts 积分耗尽（TM.00001050）：该号冷却 30 分钟。
     * 积分耗尽是号的问题（同渠道其它号余额正常），渠道不退避；余额闸读到 0 后会长期拦住它，
     * 这 30 分钟只用来补「余额快照还没刷到」的空窗，避免同一单连续撞同一个空号。
     */
    codeartsCreditLock: 1800,
    /**
     * CodeArts 裸 400（Upstream HTTP 400）：该号冷却 30 分钟。
     * 实测（2026-12-22 网关日志）这批失败请求全是流式请求（03:46:16.874 `stream=true` → 400），
     * 「只拒非流式」不成立；真正的共性是这些号余额读数为 0（网关随后回 503「限制器拦下」），
     * 而插件解析不出上游业务码，只回这一句通用文案。
     * 处置按号：只冷却该号 30 分钟（补「余额快照还没刷到」的空窗），渠道不退避、
     * 不加失败换号锁，本单换渠道重试；余额闸读到 0 后同号自然不再被选中。
     */
    codeartsBare400Lock: 1800,
    /**
     * OfficeAce AppKey 失效（APIG.1009）：该号冷却 10 分钟。
     * 实测同号撞完 401 一分钟后又能 200（2026-12-07 13:22 → 13:23），是上游鉴权偶发拒绝，
     * 不是凭证永久失效：冷却只用于躲开这一小段，别按 1 小时的凭证硬锁白废一个健康号。
     */
    officeaceAuthLock: 600,
    /**
     * OfficeAce 未接入华为云 MaaS（MaaSNotLinked）该号冷却 6 小时。
     * 这是账号凭据缺 modelAppKey、需要人到 OfficeAce 客户端做一次「接入华为云 MaaS」，
     * Router 自己恢复不了：冷却久一点，别每小时拿同一个号撞同一堵墙；修好后下一轮同步自动恢复。
     */
    officeaceMaasLock: 6 * 3600,
    /** qwenwork 上游拒绝访问（403 runtime_upstream_error）：该号冷却 30 分钟 */
    qwenworkRefusedAccountLock: 1800,
    /** qwenwork 上游拒绝访问：该「渠道 × 模型」条目排除 60 秒 */
    qwenworkRefusedModelExclude: 60,
    /**
     * AMD Token Factory 模型容量满（429 + `is at capacity` / `model_concurrency_rate_limit_exceeded`）：
     * 只排除该「渠道 × 模型」条目 60 秒，不锁号、不退避渠道、不加失败换号锁。
     * 上游原话是「Model '...' is at capacity; you can also use another model. Please retry in 5 seconds」，
     * 是模型级并发满、不是这个号被限流，也不是整条渠道坏了；5 秒后上游自己让重试，条目排除 60 秒
     * 避免同一会话下一单立刻撞回同一条目（实测 2027-01-01 高峰每隔几分钟撞一次、客户端反复报错）。
     */
    amdModelCapacityExclude: 60,
    /** route_empty 且能力未声明：条目排除 30 分钟（目录问题，重试也白搭） */
    routeEmptyCapabilityExclude: 1800,
    /** 单号组在网关侧缺失：该号短冷却 60 秒 */
    noGroupCooldown: 60,
    /**
     * minimax-code 上游 1008（usage limit reached: insufficient balance）：该号冷却 30 分钟。
     * 1008 语义是「账号余额不足」，按额度类处理：只歇该号、不退避渠道、不加失败换号锁，
     * 本单换号 / 换渠道重试。实测 7 个 Free 号挨个试全挂、同号 M3.1-Flash 照常 200，
     * 说明在这条渠道上它等价于「该模型没额度」—— 跨账号反复撞同一条目由条目熔断接手
     * （见 ENTRY_FUSE_POLICY），不靠这条规则自己把整条渠道罚掉。
     */
    minimaxCreditLock: 1800,
    /**
     * minimax-code M 套餐限制（403）：DeepSeek-Flash 这类「M 套餐专属」模型只对 M 套餐
     * （Go / Explore / Build / Scale）开放，池里 7 个 MiniMax Code 号都是免费套餐、任何号都接不了
     * （7 天流水 0 次成功，2026-12-15 起 14 次 403）。
     * 处置：不锁号、不退避渠道、不加失败换号锁、不透传，只把该「渠道 × 模型」条目排除；
     * 本单换渠道重试。按条目而不是按号：这批号整批都是免费套餐，按号排除会先让同一单连撞
     * 好几个号（proxyAttempts 上限内），又慢又容易触发上游风控。
     */
    minimaxPlanModelExclude: 6 * 3600,
    /**
     * ModelScope 上游多模态素材下载超时（400 + 文案「Temporary multimodal download failure」）：
     * 只屏蔽该「渠道 × 模型」条目的图片能力 5 分钟。上游自己拉图超时是偶发（实测失败后
     * 74 秒同渠道同模型带同样的图就 200 了），不是渠道不支持图片；短屏蔽让带图请求
     * 这段时间绕开它，纯文本照常，到期自动恢复。
     */
    modelscopeVisionTimeoutBlock: 300,
    /**
     * ModelScope 模型无推理 provider（400 + 文案「has no provider supported」）：
     * 模型仓在 ModelScope 上，但没有推理 provider 接这个模型——换号也没用、不是号坏，
     * 只把该「渠道 × 模型」条目排除 3 小时，本单换渠道重试（与区域限制同口径），到期自动重试。
     */
    modelscopeNoProviderExclude: 3 * 3600,
    /**
     * zcode2api 模型不可用（上游 404「不认识 / 不允许这个模型」）：
     * 只把这个「渠道 × 模型」条目排除 60 秒，本单换渠道重试。
     * 与 Agent2API 的 route_empty 排除同值，但两边是各自接入的固定口径，不互相引用。
     */
    zcode2apiModelExclude: 60,
    /**
     * zcode2api 专用 key / 账号凭证被拒（401 / 403）：只冷却该号 10 分钟，
     * 渠道不退避（同渠道别的号照常），本单换渠道重试。
     */
    zcode2apiAuthLock: 600,
    /**
     * WorkBuddy 会话被上游吊销（网关回 500，文案含 invalid_grant / refresh token revoked / 12153）：
     * 该号冷却 6 小时。
     * 吊销 = 上游把 refresh token 一起废了，本地换不出新凭证，只有重新扫码登录才救得回。
     * 按通用 401 只锁 1 小时，到期后 Router 又会选中这个废号再撞一次（客户端还在重试，
     * 每次都白打一发上游）。6 小时够挡住一整轮客户端重试，又不会跨天挡住重新登录后的号。
     * 只锁这一个号：同渠道其它号凭证都好，照常服务。
     */
    workbuddyRevokedLock: 6 * 3600,
    /**
     * WorkBuddy 定址号此刻接不了单（网关回 500，文案含「is not usable right now」）：
     * 该号冷却 1 小时，渠道不退避。
     * 落通用 5xx 会退避整条渠道 —— 9 个号里 8 个好好的被连坐白闲。这里只歇这一个号，
     * 本单换号继续。同理不罚换号锁、不计条目熔断（号坏了不是「这个模型不行」）。
     */
    workbuddyAccountUnusableLock: 3600,
    /**
     * WorkBuddy 定址号「这个模型」不可用（网关 500 / 模型冷却 / 仅限 PRO / 该模型今日额度用尽）：
     * 只排除该「号 × 模型」10 分钟，不锁整号。
     * 网关的「not usable right now」一句话里，号级原因和模型级原因混在一起 ——
     * 「模型 X 冷却 剩余 3 min」是模型级、「账号封禁」是号级，处置完全不同。
     * 按模型级排除：同号其它模型照常服务；同模型在冷却期内也不再选它。
     */
    workbuddyModelUnusableExclude: 600,
    /**
     * WorkBuddy 账号额度用尽（上游 14018 / 积分不足）：该号冷却 30 分钟。
     * 额度是号自己的问题（同渠道其它号余额正常），渠道不退避；零额度硬闸要等余额快照刷到 0 才拦，
     * 这 30 分钟补「读数还没刷到」的空窗，避免同一单连续重撞同一个空号。
     */
    workbuddyCreditLock: 1800,
    /**
     * WorkBuddy 号池暂时抽干（网关回 500，文案含「no usable account」）：
     * 渠道退避 10 秒，不锁任何号。
     * 号都在冷却 / 停用 / 吊销里，锁号没有意义（号没坏，是「此刻都不该用」）；
     * 等一小会儿再试即可，不必退避到分钟级。
     */
    workbuddyPoolEmptyBackoff: 10,
    /**
     * 上游恢复时间的信任上限（24 小时）：超过按「上游没给时间」处理，走配置兜底 + 抖动。
     * 防异常 / 恶意上游给个远期 reset_at 把号锁到公元后。
     */
    resetTrustMaxSec: 24 * 3600,
    /**
     * 采信上游恢复时间时的冷却下限（秒）：429 真限流、429 / 402 / 403 / 400 额度耗尽与模型级恢复采信共用。
     * 上游给 20 秒这类过短时间按 60 秒歇，避免刚冷却完立刻重撞上游。
     */
    upstreamRecoverMinSec: 60,
    /**
     * 零额度 / 限制器拦下的换号锁下限（秒，固定 1 小时）：旧活跃号因零额度硬闸（余额 / 积分 ≤ 0）
     * 或网关限制器命中而不可用导致换号、或请求收到网关 503「限制器拦下」时，换号锁至少保持这么久。
     * 与 `routing.switchLockSec` 取更晚的到期时间，只加不缩；锁期仍禁止任何原因绕锁换号（`02-15` / `02-16`）。
     */
    blockedSwitchLockSec: 3600
};

/** 路由配置里各类时长的默认值（秒）；键名与 DEFAULTS.routing 一一对应 */
export const ROUTING_DURATION_DEFAULTS = {
    /** 换号后锁的秒数：同渠道两次换号至少隔这么久 */
    switchLockSec: 900,
    /**
     * 稳定锁续期：每次用现有活跃号接请求时，剩余锁窗不足这么多秒就补一次锁。
     * 0 = 不续期（退回「只在激活 / 换号 / 失败时上锁」的老口径）。
     */
    switchLockRefreshWithinSec: 300,
    /** 稳定锁续期补到多少秒（从本次请求时刻起算） */
    switchLockRefreshToSec: 600,
    /** 调用失败后给渠道加的换号锁秒数：锁期内同渠道不换号，请求只能换渠道（与账号锁相互独立） */
    callFailSwitchLockSec: 600,
    /**
     * 429 / 402 的兜底冷却（秒）：**只在上游没给恢复时间时用**。
     * 上游带可信 reset_at（24 小时信任上限内）就按它冷却、只保 60 秒下限
     * （网关对没给时间的 429 自己兜底 60 秒，这个下限就是给它留的）。
     */
    accountCooldownSec: 1800,
    /** 401 / 未识别 403 的长冷却 */
    accountHardBlockSec: 1800,
    /** 5xx / 连不上 / 非 JSON 的渠道退避 */
    channelBackoffSec: 10,
    /** 慢请求判定：发出到首块数据超过这个秒数算慢 */
    slowFirstByteSec: 90,
    /** 被判慢的渠道退避 */
    slowChannelBackoffSec: 120,
    /** 被判慢时当前号冷却 */
    slowAccountCooldownSec: 600,
    /** 排队等位的总上限 */
    queueTimeoutSec: 45,
    /** 429 升级计数窗口 */
    rateLimitEscalateWindowSec: 3600,
    /** 429 升级后的锁号时长 */
    rateLimitEscalateBlockSec: 1800,
    /** 429 升级时整条渠道一起退避（0 = 不退避渠道） */
    rateLimitEscalateChannelBackoffSec: 0,
    /** 冷却下限：再短的冷却也要歇这么久 */
    accountCooldownMinSec: 5,
    /** 永久失效账号的隔离时长 */
    permanentBlockSec: 86400,
    /** 特性限制（仅支持单轮 / 不支持工具）的有效期：命中时打标记并本单换渠道重试 */
    featureBlockSec: 1800,
    /** route_empty 时把「渠道 × 模型」条目排除多久 */
    routeEmptyRetrySec: 60,
    /** 图片能力屏蔽时长 */
    visionBlockSec: 3600,
    /** 上下文上限有效期 */
    contextCapSec: 21600,
    /** 403 区域限制（上游明说「这个地区不给用」）时把该「渠道 × 模型」条目排除多久 */
    regionBlockSec: 21600,
    /**
     * 「号 × 模型不可用」（上游明说这个号没这个模型的权限 / 没提供这个模型，
     * 如豆包工作 doubaowork_model_restricted、Trae 的 account_model_unavailable）
     * 时把该「账号 × 模型」组合排除多久。
     * 只挡这个号在这个模型上的服务，同号其他模型、同渠道其他号照常。
     * 判据按错误码，不限状态码（400 / 403 / 502 都可能夹着这个码出来）。
     */
    accountModelExcludeSec: 21600,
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

/**
 * 条目级熔断（通用）：同一「渠道 × 模型」被上游反复明确拒绝时，只摘这个条目，不罚整条渠道。
 *
 * 为什么要有这一层：一条必挂的条目（上游对这个模型没额度 / 不给用）每次被选中都会按
 * 通用罚则锁号 + 退避整条渠道，同渠道里能用的其它模型被一起罚下场 —— 渠道等于报废。
 * 熔断只摘条目、渠道照常服务；反复熔断说明不是偶发，再升级成「自动停用」（要人工恢复）。
 *
 * 口径：
 * - 只认上游明确拒绝这一单的失败（429 / 额度 / 上游繁忙 / 拒绝访问），5xx、超时、网络、
 *   客户端参数错、账号凭证类都不算 —— 那些不是「这个模型在这条渠道上不能用」；
 * - 第 1 级（条目熔断）：窗口内命中 ≥ tripHits 次且涉及 ≥ tripAccounts 个不同账号
 *   → 只排除该条目 excludeSec，不锁号、不退避渠道、不计 429 升级；到期自动恢复；
 * - 第 2 级（自动停用）：24 小时内熔断 ≥ disableTrips 次且首次熔断距今 ≥ disableSpanSec
 *   （跨时段才升级，偶发限流不算），或窗口内命中 ≥ disableHits 次、涉及 ≥ disableAccounts
 *   个账号且跨度 ≥ disableSpanSec → 停用该条目，要人工恢复；
 * - 护栏：该渠道没有别的可用条目时两级都不触发，照旧罚整条渠道（不然整条渠道就没了）。
 *
 * 计数纯内存（重启清零，与外部并发闸的升级计数同口径）；被排除 / 被停用的状态本身
 * 分别落在 channelState 的条目排除（Redis 写穿）与 Router 的停用名单（MySQL）。
 */
export const ENTRY_FUSE_POLICY = {
    /** 命中计数的统计窗口 */
    windowSec: 6 * 3600,
    /** 第 1 级：窗口内至少命中这么多次 */
    tripHits: 3,
    /** 第 1 级：至少涉及这么多个不同账号（单号撞同一堵墙不算模型不可用） */
    tripAccounts: 2,
    /** 第 1 级：条目排除多久 */
    excludeSec: 3600,
    /** 第 2 级：这么长时间内熔断满几次 */
    disableTrips: 3,
    /** 第 2 级：熔断次数的统计窗口 */
    disableWindowSec: 24 * 3600,
    /** 第 2 级：窗口内至少命中这么多次（另一条升级路径） */
    disableHits: 10,
    /** 第 2 级：至少涉及这么多个不同账号 */
    disableAccounts: 3,
    /** 第 2 级：首次熔断距今至少这么久（跨时段才算「一直访问不通」，偶发限流不算） */
    disableSpanSec: 6 * 3600,
    /** 第 2 级（另一条升级路径）：窗口内首末命中至少隔这么久 */
    heavySpanSec: 2 * 3600
};
