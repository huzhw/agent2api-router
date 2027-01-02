/**
 * 渠道专属失败规则：把「某个渠道 / 插件的这个错误码到底什么意思」集中成一张表，
 * 在通用分类之前匹配，命中即返回。
 *
 * 为什么单列一层：
 * - 通用分类只能看状态码 / 错误码的表面语义（400 = 客户端错、403 = 凭证问题），
 *   渠道专属错误码的含义只有插件自己知道（LobsterAI 40302 = 风控、loomy 4xx = 上游参数不兼容）；
 * - 渠道规则必须先于通用判断匹配，否则会被通用 400 / 403 分支吞掉；
 * - 规则里的 decision 与 failurePolicy 的 decision 同构，proxy 的落地逻辑不用改。
 *
 * 匹配口径：
 * - access 是接入隔离键：写具体接入 id 表示只对该接入生效，写 '*' 表示所有接入通用；
 *   先按数组顺序找本接入专属规则，都没命中再按数组顺序找通配规则（通配一律放数组末尾）；
 * - statuses 写了就必须命中其一（不写表示不限状态码）；
 * - 识别条件 codes / codeSuffix / messageIncludes / upstreamCodes 之间是 OR：
 *   有错误码就认码，插件没给码时认文案（trae 部分 502 就没有 code）；
 *   一条识别条件都不写的规则只按状态码认（zcode2api 的 401 / 403）；
 *   messageIncludes 默认区分大小写，规则写 ignoreCase=true 才不分；
 * - 同一渠道多条规则按数组顺序，先命中先返回。
 */

import { FIXED_FAILURE_SEC, EXTERNAL_INFLIGHT_POLICY } from './failureDurations.js';
import { EXTERNAL_INFLIGHT_TARGETS, PANEL_INFLIGHT_CODE } from './externalInflight.js';

/** LobsterAI 风控码：TEMP_RESTRICTED（账号被上游临时限制，实测所有模型全拒） */
export const LOBSTERAI_RISK_CODE = 40302;

/**
 * LobsterAI 额度码：40301（HTTP 400 + upstream_code，账号对该模型无权益 / 积分耗尽）。
 * 实测口径：跑爆积分后撞它，签到补分后同号即恢复（2026-12-01 / 12-03 两次），是额度不是风控；
 * 语义参考社区实现 BargainProxy（hard_credit）。注意 40301 与风控码 40302 只差一位，别写混。
 */
export const LOBSTERAI_CREDIT_CODE = 40301;

/** Loomy 上游 4xx：插件错误策略把 400 / 413 / 422 判为「请求参数不兼容」，要求换 provider */
export const LOOMY_BAD_STATUSES = [400, 413, 422];

/**
 * Loomy 上游 502 超时文案标识：网关/插件在流内错误帧里回
 * `{code:'loomy_upstream', message:'上游返回 502: 响应超时，请重试'}`（实测长流跑到 606 秒）。
 * 流内错误帧没有 HTTP 状态码，只能按这句稳定文案识别；只退避渠道、不锁号。
 */
export const LOOMY_UPSTREAM_TIMEOUT_WORD = '上游返回 502: 响应超时';

/** Tabbit 网页端工具声明预算：超预算时上游回 400，换渠道可接 */
export const TABBIT_BAD_STATUSES = [400, 413, 422];

/** Trae 传输失败：插件把连接 / 服务异常映射成 502 */
export const TRAE_TRANSPORT_STATUSES = [502];

/**
 * Trae 4011 协议级拒绝文案标识：Trae CN 插件回 `access_rejected [U002] (code 4011)`，
 * WASM 插件 403 回「业务码 4011 [U002]」。不认裸 4011：其它 4011 回执（短时限流 / 额度）
 * 仍走各自分级，避免误伤成 24 小时锁号。
 */
export const TRAE_ACCESS_REJECTED_WORD = 'access_rejected';
export const TRAE_ACCESS_REJECTED_CODE_WORD = '4011 [U002]';

/**
 * Trae 推理内容循环：上游检测到模型思考内容（reasoning）反复循环时主动终止本单，
 * 回执「Trae CN: reasoning content loop detected」（业务码 4000013，实测 2027-01-01 流内错误帧：
 * 已输出 2699 块思考内容、约 7.2 万字后报错，retryable=false）。
 * 这是单次生成 / 模型侧的问题，不是号坏也不是整条渠道故障：不锁号、不退避渠道、不加失败换号锁，
 * 只排除该「渠道 × 模型」条目一小段，下一单绕开；首帧错误帧本单就能换渠道重试。
 */
export const TRAE_REASONING_LOOP_WORD = 'reasoning content loop';

/**
 * Trae 空收尾：agent 任务把自己的 turn 结束了却全程零输出（没说话也没调任何工具）。
 * 网关插件把这种情况包成错误帧（文案来自 agentv3.mjs）：
 *   - completed=false 时「Trae's agent task ended its turn unfinished, with nothing said」
 *   - 正常收尾但零产出时「Trae's agent task answered nothing」（同族空产出一起认）
 * 实测（2027-01-02）以流内错误帧（HTTP 200 之后）形态出现、没有 HTTP 状态码，识别只认
 * 稳定英文片段、不看状态码（03-01）。这是单次生成 / 会话态偶发问题，不是号坏也不是渠道故障。
 */
export const TRAE_EMPTY_TURN_WORDS = ['ended its turn unfinished', 'answered nothing'];

/**
 * CodeArts 请求体上限码（两种形态，同一堵墙）：
 * - 旧形态（插件自查）：插件转发前自查请求体超过上游 10 MiB 硬上限时主动拦下，HTTP 400 +
 *   `codearts_invalid_input`（实测文案「CodeArts 请求约 10.1 MiB，超过上游 10 MiB 上限」，2026-12-05）；
 * - 新形态（上游直拒）：插件没拦住、由上游网关直接拒绝，HTTP 413 + `InferHub.001001005.400`
 *   （实测文案「CodeArts 网关只接受 10 MB 以内的请求，这次请求有 10.0 MB（通常是对话里的图片）…」，
 *   2027-01-02，号 13146248578 的 deepseek-v4.1-flash-1017）。
 * 都是渠道容量不是客户端参数错：10 MiB 只属于 CodeArts 一家（accio 64 MiB、deepseek-web 32 MiB 都更宽），
 * 换渠道大概率能接，按「渠道参数 / 上下文不兼容」处理。
 */
export const CODEARTS_INVALID_INPUT_CODE = 'codearts_invalid_input';
export const CODEARTS_GATEWAY_LIMIT_CODE = 'InferHub.001001005.400';

/**
 * CodeArts 内容审核拒答标识：上游（华为 ModelArts InferHub）把入参判为不该回答的内容时，
 * 回 403 并在正文里带「InferHub.ModelArts.81011.403」与一段拒答文案
 * （实测原文「抱歉，我无法提供关于您提问内容的建议。作为 AI 编程助手……」，2026-12-06）。
 * 这是内容触发不是号的问题（同渠道换号撞同一堵墙），误按凭证失效会白锁号一小时；
 * 换个厂商大概率能答，条目排除一小段时间后自动恢复，不误伤后续正常内容。
 */
export const CODEARTS_CONTENT_REFUSE_MARKER = 'InferHub.ModelArts.81011';

/**
 * CodeArts 内容策略终止码：插件把内容拒答统一改写成 `content_filter`（HTTP 400），
 * 网关在响应已开流后只能把它包成 `plugin_response_started` + 正文带 `codearts_content_blocked`
 * （实测文案「上游返回 403（codearts_content_blocked）：CodeArts 内容策略终止了本次回答」）。
 * 两种形态都不带 81011 标识，只认老标识会把内容拒答误判成凭证失效（白锁号一小时 + 本单不重试）。
 */
export const CODEARTS_CONTENT_BLOCKED_CODE = 'codearts_content_blocked';

/**
 * CodeArts 积分耗尽标识：账号活动积分用完时，上游回 400 + 通用壳码 `codearts_upstream`，
 * 正文带上游业务码 TM.00001050 与文案「Your credits have been exhausted...」
 * （实测 2026-12-07 20:27）。这是账号额度问题，与请求内容无关：同渠道其它号余额正常，
 * 按通用 400 透传会让整轮失败；只冷却该号、本单换渠道重试即可。
 */
export const CODEARTS_CREDIT_EXHAUSTED_MARKER = 'TM.00001050';

/**
 * CodeArts 裸 400 文案：插件把「上游 400 且正文解析不出业务码」统一翻成这句话
 * （实测 2026-12-08 / 12-09：`{"error":{"message":"Upstream HTTP 400","type":"invalid_request_error"}}`；
 * 实测 2026-12-22 网关日志：撞它的请求都是流式请求，且这些号余额读数为 0、随后网关回 503「限制器拦下」）。
 *
 * 这是账号侧的问题（余额 / 额度不对劲），不是客户端参数错：按通用 400 透传
 * 会让整单直接失败、客户端只看到一句没头没尾的 Upstream HTTP 400。
 * 同渠道其它 400（请求体超限 / 内容拒答 / 积分耗尽）都带各自的码或文案，不会撞这句。
 */
export const CODEARTS_BARE_400_MESSAGE = 'Upstream HTTP 400';

/**
 * LobsterAI 拒收文案：上游回 400 且**没有 upstream_code** 时，插件只回这句
 * 「LobsterAI 未接受本次请求，请检查模型和请求参数」（2026-12-08 / 12-09 实测 6 条，
 * 全部非流式；带 40301 的同名文案会先命中额度规则）。
 *
 * 与 CodeArts 裸 400 同一类：渠道对非流式请求的拒收，换渠道大概率能接；
 * 按通用 400 透传会让客户端直接失败。注意规则顺序：必须排在 40301 / 40302 之后，
 * 否则额度 / 风控那两条会被这条先吞掉。
 */
export const LOBSTERAI_REJECT_MESSAGE = 'LobsterAI 未接受本次请求';

/**
 * raccoon 积分不足码：账号对当前模型可用积分不够一次请求时，上游回 400
 * `{error:{message:"积分余额不足，请充值后重试", type:"invalid_request_error", upstream_code:1000007}}`
 * （实测 2026-12-10 10:44 raccoon-plugin 的号 13146248578：先成功 64 次，随后 1.9 分钟内连续 7 单
 * 全被回这句，同一个活跃号被反复选中，客户端只看到 400）。
 *
 * 这是账号级额度问题、与请求内容无关：同渠道另外三个号余额正常（2726 / 10500 / 10500 积分）。
 * 余额快照此时还显示该号剩 98 积分（非 0），零额度硬闸拦不住，只能靠这条规则冷却该号、本单换号重试。
 */
export const RACCOON_CREDIT_CODE = 1000007;
export const RACCOON_CREDIT_WORD = '积分余额不足';

/**
 * meoo 积分不足码：账号可用积分不够时，上游回 403
 * `{error:{code:"QUOTA_EXCEEDED",message:"积分余额不足，请充值后继续使用",type:"invalid_request_error"}}`。
 * 额度是号自己的问题，与凭证 / 请求内容无关：按额度类只冷却该号、本单换号重试。
 */
export const MEOO_CREDIT_CODE = 'QUOTA_EXCEEDED';
export const MEOO_CREDIT_WORD = '积分余额不足';

/**
 * meoo 项目不可用文案：上游模型网关回 403，正文只有中文「项目不存在或未处于可用状态」，
 * 网关与插件均未透出独立业务码（笔记本网关 requests / attempt_details 实测），故按短文案识别。
 * 项目 AK 是账号级凭证（同号所有模型共用），失效后同号换模型仍撞：按整号冷却、本单换号重试。
 */
export const MEOO_PROJECT_INVALID_WORD = '项目不存在';

/**
 * meoo 无项目 AK 文案：插件在发请求前本地抛错，网关包成 502 透传
 * （原文「Meoo 账号还没有项目 AK（模型网关凭证）；请用 meoo-cli 或控制台开通项目后在「粘贴」方式里补 projectAk」）。
 * 属单个号未拿到项目 AK，不是上游 5xx 故障，不能退避整条渠道。
 */
export const MEOO_NO_PROJECT_AK_WORD = 'Meoo 账号还没有项目 AK';

/**
 * minimax-code 上游 1008：账号对当前模型的可用额度不足。
 * 回执原文「usage limit reached: insufficient balance (1008)」，type=rate_limit_exceeded，
 * reset_at 是尝试后 10 分钟（连撞翻倍 20 / 40 分钟）。实测 2026-12-07 起 MiniMax-M4 在
 * minimax-code 上 29 次全撞它、同号 MiniMax-M3.1-Flash 照常 200；7 个号全是 Free 套餐、
 * Credits 窗口都还剩额度 —— 不是账号余额耗尽，是「这个模型在这些号上用不了」。
 * 处置按额度类先只歇该号（换号即可继续，代价最小），跨号反复撞同一条目由条目熔断接手。
 */
export const MINIMAX_CREDIT_CODE = 1008;
export const MINIMAX_CREDIT_WORD = 'insufficient balance (1008)';

/**
 * minimax-code M 套餐限制（403）：账号没买 M 套餐时，DeepSeek-Flash 这类套餐专属模型直接回 403，
 * 原文「model <id> is not available to this MiniMax Code account (MiniMax 1008):
 * MiniMax Code serves it with an M Plan (Go, Explore, Build or Scale).
 * The account's other models are not affected.」（2026-12-15 / 12-16 实测 14 次、涉及 5 个号）。
 *
 * 括号里的 1008 是上游复用的业务码，语义不是余额不足（同号 MiniMax-M3.1-Flash 照常 200）。
 * 按通用 403 兜底会判成「凭证被拒」（retryable=false + 原样透传）：客户端只看到
 * 「API Key 验证失败」，号还被锁 1 小时 —— 2026-12-16 那批失败的直接原因。
 */
export const MINIMAX_PLAN_MODEL_WORD = 'is not available to this MiniMax Code account';
export const MINIMAX_PLAN_MODEL_WORD2 = 'serves it with an M Plan';

/**
 * ModelScope 上游多模态素材下载超时：400 + 文案「Temporary multimodal download failure: timeout」。
 * 上游自己在拉取请求里的图片素材时超时（实测 2026-12-13 两次，间隔 7 分钟；失败后 74 秒
 * 同渠道同模型带同样的图就 200 了），是偶发抖动不是渠道不支持图片——按「图片能力失败」
 * 处置：不锁号、不退避渠道、本单换渠道重试，只把该「渠道 × 模型」条目的图片能力短屏蔽
 * （时长 FIXED_FAILURE_SEC.modelscopeVisionTimeoutBlock），纯文本照常。
 * 通用分支会把 400 判成 badRequest 原样透传、整单直接失败，必须先于通用判断命中。
 */
export const MODELSCOPE_VISION_TIMEOUT_WORD = 'multimodal download failure';

/**
 * ModelScope 模型无推理 provider：上游回 400「Model id : <id> , has no provider supported」。
 * 模型仓在 ModelScope 上，但没有推理 provider 接这个模型（不是号坏、也不是客户端参数错）。
 * 通用 400 会把这条判成 badRequest 原样透传、整单直接失败，必须先于通用判断命中：
 * 只排除该「渠道 × 模型」条目一段时间、本单换渠道重试（同渠道其它模型照常）。
 */
export const MODELSCOPE_NO_PROVIDER_WORD = 'has no provider supported';

/**
 * qwenwork 上游拒绝访问码：网关把上游 403 包成 `runtime_upstream_error`
 * （文案「上游拒绝了本次访问，请检查权限、策略或服务地区」）。
 * 实测同一天多个不同账号都撞它、同渠道另一个号照常 200，不是凭证失效而是上游策略性拒绝：
 * 按通用 403 兜底会锁号一小时还不重试，本单直接失败回客户端。
 */
export const QWENWORK_REFUSED_CODE = 'runtime_upstream_error';

/**
 * AMD Token Factory 模型容量满：上游回 429，文案「Model 'DeepSeek-V4.1-Flash' is at capacity;
 * you can also use another model. Please retry in 5 seconds. [model_concurrency_rate_limit_exceeded]」。
 * 网关可能把它放在 HTTP 429 里，也可能在流式响应已经开始（HTTP 200 SSE）后包成流内错误帧。
 * 这是模型级并发满（同渠道其它模型照常、与账号无关），不是该号被限流、也不是整条渠道坏了：
 * 只排除该「渠道 × 模型」条目一小段，下一单绕开它，本单能重试（首帧）就换渠道重试。
 */
export const AMD_MODEL_CAPACITY_WORD = 'is at capacity';
export const AMD_MODEL_CAPACITY_CODE = 'model_concurrency_rate_limit_exceeded';

/**
 * OfficeAce AppKey 失效标识：华为 MaaS 回 401 + `error_code: APIG.1009`，
 * 文案「AppKey or AppSecret is invalid」（实测 2026-12-07 多次，网关把它包成
 * `{error:{message:"OfficeAce（华为 MaaS）返回 HTTP 401：{...}"}}`，没有顶层 code）。
 *
 * 不是凭证永久失效：同号撞完 401 一分钟后又能 200（13:22 → 13:23），是上游鉴权偶发拒绝。
 * 按通用 401 处理会按「凭证失效」锁号 1 小时；按网关自身 Key 失效处理则本单直接透传不重试
 * （旧判据「没有业务码 = 网关自身」踩的就是这一条）。只冷却该号一小段，本单换渠道重试。
 */
export const OFFICEACE_AUTH_INVALID_MARKER = 'APIG.1009';
export const OFFICEACE_AUTH_INVALID_WORDS = ['AppKey or AppSecret is invalid'];

/**
 * OfficeAce 未接入华为云 MaaS 的业务码：账号能登录，但凭据里没有 `modelAppKey`，
 * 上游回 400 `MaaSNotLinked`（文案「还没有接入华为云 MaaS…请在 OfficeAce 客户端完成
 * 『接入华为云 MaaS 模型』后重试；额度与签到不受影响」，实测 2026-12-07 21:27）。
 *
 * 这是账号级配置缺口、请求内容无关：按通用 400 透传会让整单直接失败，而换渠道明明能接。
 * 不锁号太久也不需要人以外的手段，只冷却该号一段时间，修好后的下一轮同步自动恢复。
 */
export const OFFICEACE_MAAS_NOT_LINKED_CODE = 'MaaSNotLinked';
export const OFFICEACE_MAAS_NOT_LINKED_WORD = '还没有接入华为云 MaaS';

/** 规则归属通配：写 '*' 表示这条规则对所有接入通用（必须排在数组末尾，见 matchProviderRuleIn） */
export const ACCESS_WILDCARD = '*';

/** 规则归属缺省接入：本机主力网关 Agent2API（规则表里绝大多数渠道属于它） */
export const ACCESS_AGENT2API = 'agent2api';

/** 规则归属：zcode2api 接入（单渠道反代 ZCode，渠道 id 固定 zcode） */
export const ACCESS_ZCODE2API = 'zcode2api';

/** 规则归属：magpie 接入（本机 Magpie 网关，按 provider 分渠道） */
export const ACCESS_MAGPIE = 'magpie';

/** 规则归属：workbuddy2api 接入（Hub 直连，按真实账号选路） */
export const ACCESS_WORKBUDDY2API = 'workbuddy2api';

/**
 * zcode2api 模型不可用的条目排除时长：真源在 shared/failureDurations.js 的
 * FIXED_FAILURE_SEC.zcode2apiModelExclude（前后端同一份）。
 * 这里保留导出只是给既有调用方（lockRules / 管理台页面）用，规则表本身直接读 shared。
 */
export const ZCODE2API_MODEL_EXCLUDE_SEC = FIXED_FAILURE_SEC.zcode2apiModelExclude;

/**
 * zcode2api 专用 key / 账号凭证被拒的号冷却时长：真源在 shared/failureDurations.js 的
 * FIXED_FAILURE_SEC.zcode2apiAuthLock（前后端同一份）。
 * 这里保留导出只是给既有调用方（lockRules / 管理台页面）用。
 */
export const ZCODE2API_AUTH_LOCK_SEC = FIXED_FAILURE_SEC.zcode2apiAuthLock;

/**
 * 秒数转「N 小时」：规则原因文案跟着固定值走，改 shared 里的时长不用再改这里。
 */
function asHours(seconds) {
    return `${Math.round(Number(seconds) / 3600)} 小时`;
}

/**
 * 秒数转「N 分钟」：短时长的规则原因文案用。
 * 不足 1 分钟的按秒写：原实现一律 Math.round(秒/60)，30 秒被写成「1 分钟」，
 * 页面与换号流水里的原因和实际退避（如外部并发闸起步 30 秒）对不上。
 */
function asMinutes(seconds) {
    const value = Math.round(Number(seconds));
    if (!Number.isFinite(value) || value < 60) {
        return `${Number.isFinite(value) ? value : 0} 秒`;
    }
    return `${Math.round(value / 60)} 分钟`;
}

/**
 * 规则表：新增渠道怪癖往这里加一条，不再改 failurePolicy 的 if / else。
 * decision 字段与 failurePolicy.decision() 同构；learnContextCap=true 表示
 * 大请求失败时顺手记一条该条目的上下文上限（由 failurePolicy 统一计算）。
 *
 * 每条都必须显式写 access（接入 id 或通配 '*'）：
 * - 不写会按缺省 agent2api 处理，别靠缺省值——同名的 zcode 渠道分属两家接入，
 *   漏写就会让 zcode2api 的失败吃 Agent2API 的规则（反之亦然）；
 * - 通配规则一律放数组末尾，匹配器先扫本接入专属规则，再扫通配。
 */
export const PROVIDER_FAILURE_RULES = [
    {
        id: 'lobsterai-credit-40301',
        access: ACCESS_AGENT2API,
        provider: 'lobsterai',
        label: 'LobsterAI 额度码 40301',
        match: { upstreamCodes: [LOBSTERAI_CREDIT_CODE] },
        decision: {
            kind: 'quota',
            retryable: true,
            // 只冷却该号：积分耗尽是号的问题，同渠道其它号余额正常，渠道退避会错杀
            accountCooldownSec: FIXED_FAILURE_SEC.lobsteraiCreditLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: `LobsterAI 额度码 40301（该号冷却 ${asMinutes(FIXED_FAILURE_SEC.lobsteraiCreditLock)}，本单换渠道重试）`
        }
    },
    {
        id: 'raccoon-credit-400',
        access: ACCESS_AGENT2API,
        provider: 'raccoon',
        label: 'raccoon 账号积分不足（400 + 1000007）',
        match: {
            statuses: [400],
            // 上游业务码是首选识别；插件没把业务码透出来时认原文文案，两者 OR。
            // 只认这句精确文案，raccoon 的其它 400（请求参数错）仍按客户端错误透传
            upstreamCodes: [RACCOON_CREDIT_CODE],
            messageIncludes: [RACCOON_CREDIT_WORD]
        },
        decision: {
            kind: 'quota',
            retryable: true,
            // 积分不足是号的问题：同渠道其它号余额正常，只冷却该号，渠道不退避。
            // 不罚渠道换号锁：该号冷却后，本单立刻能换到同渠道有余额的号，客户端拿到正常回答
            accountCooldownSec: FIXED_FAILURE_SEC.raccoonCreditLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: `raccoon 账号积分不足 1000007（该号冷却 ${asMinutes(FIXED_FAILURE_SEC.raccoonCreditLock)}，本单换渠道重试）`
        }
    },
    {
        id: 'magpie-raccoon-credit-400',
        access: ACCESS_MAGPIE,
        provider: 'raccoon',
        label: 'Magpie raccoon 账号积分不足（400 + 1000007）',
        match: {
            statuses: [400],
            // 与 Agent2API 下的 raccoon 规则同口径：上游业务码优先，插件没透出时认原文文案
            upstreamCodes: [RACCOON_CREDIT_CODE],
            messageIncludes: [RACCOON_CREDIT_WORD]
        },
        decision: {
            kind: 'quota',
            retryable: true,
            // 积分不足是号的问题：只冷却该号，渠道不退避、不罚渠道换号锁
            accountCooldownSec: FIXED_FAILURE_SEC.raccoonCreditLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: `Magpie raccoon 账号积分不足 1000007（该号冷却 ${asMinutes(FIXED_FAILURE_SEC.raccoonCreditLock)}，本单换渠道重试）`
        }
    },
    {
        id: 'magpie-usage-cap-429',
        access: ACCESS_MAGPIE,
        provider: 'raccoon',
        label: 'Magpie 用量上限（429 usage cap reached）',
        match: {
            statuses: [429],
            // Magpie 自己的用量上限回执固定是 "usage cap reached: ... past its X% cap"
            messageIncludes: ['usage cap reached']
        },
        decision: {
            kind: 'quota',
            retryable: true,
            // 用满上限是号自己的额度问题，不是上游风控限流：只冷却该号，不计 429 升级、不退避渠道
            accountCooldownSec: FIXED_FAILURE_SEC.magpieUsageCapLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: `Magpie 用量上限 429（该号冷却 ${asMinutes(FIXED_FAILURE_SEC.magpieUsageCapLock)}，本单换号/换渠道重试）`
        }
    },
    {
        id: 'meoo-credit-403',
        access: ACCESS_AGENT2API,
        provider: 'meoo',
        label: 'meoo 账号积分不足（403 + QUOTA_EXCEEDED）',
        match: {
            statuses: [403],
            // 上游把额度耗尽包成 403：业务码是首选识别，插件没透出时认原文文案，两者 OR。
            // 只认这一组固定信号，meoo 的其它 403（凭证 / 权限）仍按通用分支处理
            codes: [MEOO_CREDIT_CODE],
            messageIncludes: [MEOO_CREDIT_WORD]
        },
        decision: {
            kind: 'quota',
            retryable: true,
            // 额度是号自己的问题：只冷却该号，渠道不退避；不罚渠道换号锁，
            // 本单立刻换到同渠道或别的渠道还有余额的号
            accountCooldownSec: FIXED_FAILURE_SEC.meooCreditLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: `meoo 账号积分不足 ${MEOO_CREDIT_CODE}（该号冷却 ${asMinutes(FIXED_FAILURE_SEC.meooCreditLock)}，本单换号重试）`
        }
    },
    {
        id: 'meoo-project-invalid-403',
        access: ACCESS_AGENT2API,
        provider: 'meoo',
        label: 'meoo 项目不可用（403 项目不存在 / 未处于可用状态）',
        match: {
            statuses: [403],
            // 上游 403 只透出这句中文文案、无独立业务码：按文案认，取短子串兼容「未/不处于」写法差异。
            messageIncludes: [MEOO_PROJECT_INVALID_WORD]
        },
        decision: {
            // 独立 kind：不用 'quota'（它在条目熔断计数名单 FUSE_COUNTED_KINDS 里，会把好模型条目熔断 / 自动停用），
            // 也不加 modelExcludeSec：项目 AK 是整号级凭证，同号换模型仍会撞，按整号冷却。
            kind: 'meooProjectInvalid',
            retryable: true,
            accountCooldownSec: FIXED_FAILURE_SEC.meooProjectInvalidLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: `meoo 项目不可用（该号冷却 ${asMinutes(FIXED_FAILURE_SEC.meooProjectInvalidLock)}，本单换号重试；重新登录或换可用项目后恢复）`
        }
    },
    {
        id: 'meoo-no-project-ak-502',
        access: ACCESS_AGENT2API,
        provider: 'meoo',
        label: 'meoo 账号无项目 AK（502 插件缺项目凭证）',
        match: {
            statuses: [502],
            messageIncludes: [MEOO_NO_PROJECT_AK_WORD]
        },
        decision: {
            kind: 'meooNoProjectAk',
            retryable: true,
            accountCooldownSec: FIXED_FAILURE_SEC.meooNoProjectAkLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: `meoo 账号无项目 AK（该号冷却 ${asMinutes(FIXED_FAILURE_SEC.meooNoProjectAkLock)}，本单换号重试；开通项目云服务或补 projectAk 后恢复）`
        }
    },
    {
        id: 'lobsterai-risk-40302',
        access: ACCESS_AGENT2API,
        provider: 'lobsterai',
        label: 'LobsterAI 风控码 40302',
        match: { upstreamCodes: [LOBSTERAI_RISK_CODE] },
        decision: {
            kind: 'channelFreeze',
            retryable: true,
            accountCooldownSec: FIXED_FAILURE_SEC.lobsteraiAccountFreeze,
            channelBackoffSec: FIXED_FAILURE_SEC.lobsteraiChannelFreeze,
            reason: `LobsterAI 风控码 40302（锁号 ${asHours(FIXED_FAILURE_SEC.lobsteraiAccountFreeze)}`
                + ` + 渠道退避 ${asHours(FIXED_FAILURE_SEC.lobsteraiChannelFreeze)}）`
        }
    },
    {
        id: 'lobsterai-reject-400',
        access: ACCESS_AGENT2API,
        provider: 'lobsterai',
        label: 'LobsterAI 拒收请求（400，无上游业务码）',
        match: {
            statuses: [400],
            // 必须排在 40301 / 40302 之后：带 upstream_code 的请求先命中那两条，
            // 走到这里的是「没有业务码、只有这句拒收文案」的裸 400
            messageIncludes: [LOBSTERAI_REJECT_MESSAGE]
        },
        decision: {
            kind: 'channelIncompatible',
            retryable: true,
            // 不锁号、不退避渠道、不记上下文上限：实测只有非流式请求撞它，
            // 同渠道流式请求同等上下文照常 200，记上限会把正常的流式大请求也挡掉
            accountCooldownSec: null,
            channelBackoffSec: null,
            // 不罚渠道换号锁：这是「这一单的请求形态」被拒，不是渠道或账号坏了；
            // 加了换号锁会连带挡住同渠道流式请求的正常换号
            punishChannel: false,
            reason: 'LobsterAI 拒收请求（400 无业务码，换渠道）'
        }
    },
    {
        id: 'loomy-upstream-bad-request',
        access: ACCESS_AGENT2API,
        provider: 'loomy',
        label: 'Loomy 上游 4xx（请求参数不兼容）',
        match: { statuses: LOOMY_BAD_STATUSES, codeSuffix: '_upstream' },
        decision: {
            kind: 'channelFreeze',
            retryable: true,
            accountCooldownSec: FIXED_FAILURE_SEC.loomyAccountLock,
            channelBackoffSec: FIXED_FAILURE_SEC.loomyChannelBackoff,
            reason: `loomy 上游 4xx（锁号 ${asHours(FIXED_FAILURE_SEC.loomyAccountLock)}`
                + ` + 渠道退避 ${asHours(FIXED_FAILURE_SEC.loomyChannelBackoff)}）`
        }
    },
    {
        id: 'loomy-upstream-timeout',
        access: ACCESS_AGENT2API,
        provider: 'loomy',
        label: 'Loomy 上游 502 超时',
        match: { messageIncludes: [LOOMY_UPSTREAM_TIMEOUT_WORD] },
        decision: {
            kind: 'timeout',
            retryable: true,
            accountCooldownSec: null,
            channelBackoffSec: FIXED_FAILURE_SEC.loomyTimeoutBackoff,
            reason: `loomy 上游 502 超时（渠道退避 ${asMinutes(FIXED_FAILURE_SEC.loomyTimeoutBackoff)}，不锁号，本单换渠道重试）`
        }
    },
    {
        id: 'tabbit-tools-budget',
        access: ACCESS_AGENT2API,
        provider: 'tabbit',
        label: 'Tabbit 工具声明超网页输入预算',
        match: {
            statuses: TABBIT_BAD_STATUSES,
            codes: ['web_tools_invalid_request'],
            messageIncludes: ['输入预算']
        },
        decision: {
            kind: 'channelIncompatible',
            retryable: true,
            learnContextCap: true,
            // 不罚渠道换号锁：被拒的是「这一单的工具声明载荷」，不是渠道或账号坏了；
            // proxy 会把该条目记进本单排除，同一单不再重撞
            punishChannel: false,
            reason: 'tabbit 工具声明超网页输入预算（换渠道）'
        }
    },
    {
        id: 'codearts-body-limit',
        access: ACCESS_AGENT2API,
        provider: 'codearts',
        label: 'CodeArts 请求体超上游 10 MiB 上限',
        match: {
            // 两种形态同一堵墙（OR）：插件自查的 400 + codearts_invalid_input，与
            // 上游网关直拒的 413 + InferHub.001001005.400（插件没拦住时的漏网形态，
            // 通用分支会把 413 判成纯客户端错误原样透传、整单失败不换渠道）
            statuses: [400, 413],
            codes: [CODEARTS_INVALID_INPUT_CODE, CODEARTS_GATEWAY_LIMIT_CODE],
            messageIncludes: ['网关只接受 10 MB']
        },
        decision: {
            kind: 'channelIncompatible',
            retryable: true,
            learnContextCap: true,
            // 不罚渠道换号锁：被拒的是「这一单的请求体载荷」，不是渠道或账号坏了；
            // proxy 会把该条目记进本单排除，同一单不再重撞
            punishChannel: false,
            reason: 'codearts 请求体超上游 10 MiB 上限（换渠道）'
        }
    },
    {
        id: 'codearts-content-refused',
        access: ACCESS_AGENT2API,
        provider: 'codearts',
        label: 'CodeArts 内容审核拒答（81011）',
        match: {
            statuses: [400, 403],
            codes: ['content_filter', CODEARTS_CONTENT_BLOCKED_CODE],
            messageIncludes: [CODEARTS_CONTENT_REFUSE_MARKER, CODEARTS_CONTENT_BLOCKED_CODE, '内容策略终止']
        },
        decision: {
            kind: 'contentRefused',
            retryable: true,
            // 内容触发与号无关：不锁号（同渠道换号只会再废一个号）、不退避渠道，
            // 只把该条目排除一小段，本单换渠道重试；60 秒后自动恢复，不误伤后续正常内容
            accountCooldownSec: null,
            channelBackoffSec: null,
            modelExcludeSec: FIXED_FAILURE_SEC.codeartsContentRefuseExclude,
            punishChannel: false,
            reason: `codearts 内容审核拒答 81011（该条目排除 ${asMinutes(FIXED_FAILURE_SEC.codeartsContentRefuseExclude)}，换渠道）`
        }
    },
    {
        id: 'codearts-credit-exhausted',
        access: ACCESS_AGENT2API,
        provider: 'codearts',
        label: 'CodeArts 账号积分耗尽（TM.00001050）',
        match: {
            statuses: [400, 403],
            // 只认上游业务码与原文：壳码 codearts_upstream 是通用壳，认它会把参数错也变成可重试
            messageIncludes: [CODEARTS_CREDIT_EXHAUSTED_MARKER, 'credits have been exhausted']
        },
        decision: {
            kind: 'quota',
            retryable: true,
            // 积分耗尽是号的问题：同渠道其它号余额正常，只冷却该号，渠道不退避
            accountCooldownSec: FIXED_FAILURE_SEC.codeartsCreditLock,
            channelBackoffSec: null,
            // 不罚渠道换号锁：该号冷却后，下一条请求就能在同渠道换到有余额的号
            punishChannel: false,
            reason: `codearts 账号积分耗尽 TM.00001050（该号冷却 ${asMinutes(FIXED_FAILURE_SEC.codeartsCreditLock)}，本单换渠道重试）`
        }
    },
    {
        id: 'codearts-bare-400',
        access: ACCESS_AGENT2API,
        provider: 'codearts',
        label: 'CodeArts 上游 400 无业务码（Upstream HTTP 400）',
        match: {
            statuses: [400],
            // 只认这句精确文案：插件自己识别得出的 400 都带 codearts_invalid_input /
            // 内容策略 / TM.00001050，前面几条规则先命中，不会走到这里
            messageIncludes: [CODEARTS_BARE_400_MESSAGE]
        },
        decision: {
            kind: 'channelIncompatible',
            retryable: true,
            // 只冷却该号 30 分钟：实测（2026-12-22 网关日志）这批失败请求全是流式请求，
            // 「渠道只拒非流式」不成立；真正的共性是这些号余额读数为 0（网关随后回
            // 503「限制器拦下」），插件解析不出上游业务码才回这一句通用文案。
            // 冷却只补「余额快照还没刷到」的空窗，渠道不退避、不加失败换号锁，
            // 本单换渠道重试；余额闸读到 0 后同号自然不再被选中。
            accountCooldownSec: FIXED_FAILURE_SEC.codeartsBare400Lock,
            channelBackoffSec: null,
            // 不记上下文上限：同条目其它请求（大上下文流式）照常 200，记上限会误伤
            punishChannel: false,
            reason: `codearts 上游 400 无业务码（该号冷却 ${asMinutes(FIXED_FAILURE_SEC.codeartsBare400Lock)}，本单换渠道重试）`
        }
    },
    {
        id: 'officeace-auth-invalid',
        access: ACCESS_AGENT2API,
        provider: 'officeace',
        label: 'OfficeAce AppKey 失效（APIG.1009）',
        match: {
            statuses: [401],
            messageIncludes: [OFFICEACE_AUTH_INVALID_MARKER, ...OFFICEACE_AUTH_INVALID_WORDS]
        },
        decision: {
            kind: 'auth',
            retryable: true,
            // 上游鉴权偶发拒绝：只冷却该号一小段，本单换渠道重试。
            // 不退避整条渠道（同渠道其它号照常）、不罚渠道换号锁 —— 这个错误换个号就可能接住
            accountCooldownSec: FIXED_FAILURE_SEC.officeaceAuthLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: `OfficeAce AppKey 偶发失效 APIG.1009（该号冷却 ${asMinutes(FIXED_FAILURE_SEC.officeaceAuthLock)}，本单换渠道重试）`
        }
    },
    {
        id: 'officeace-maas-not-linked',
        access: ACCESS_AGENT2API,
        provider: 'officeace',
        label: 'OfficeAce 未接入华为云 MaaS（MaaSNotLinked）',
        match: {
            statuses: [400],
            codes: [OFFICEACE_MAAS_NOT_LINKED_CODE],
            messageIncludes: [OFFICEACE_MAAS_NOT_LINKED_WORD]
        },
        decision: {
            kind: 'auth',
            retryable: true,
            // 账号凭据缺 modelAppKey，需要人工到 OfficeAce 客户端接入一次：冷却该号一段时间，
            // 本单换渠道重试；不退避渠道（同渠道其它号照常）、不罚渠道换号锁
            accountCooldownSec: FIXED_FAILURE_SEC.officeaceMaasLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: `OfficeAce 未接入华为云 MaaS（该号冷却 ${asHours(FIXED_FAILURE_SEC.officeaceMaasLock)}，本单换渠道重试）`
        }
    },
    {
        id: 'trae-transport-502',
        access: ACCESS_AGENT2API,
        provider: 'trae',
        label: 'Trae 传输失败',
        match: {
            statuses: TRAE_TRANSPORT_STATUSES,
            codes: ['trae_transport'],
            messageIncludes: ['上游未接受本次请求']
        },
        decision: {
            kind: 'serverError',
            retryable: true,
            modelExcludeSec: FIXED_FAILURE_SEC.traeModelExclude,
            reason: `Trae 传输失败（模型条目排除 ${asHours(FIXED_FAILURE_SEC.traeModelExclude)}）`
        }
    },
    {
        id: 'trae-access-rejected-4011',
        access: ACCESS_AGENT2API,
        provider: 'trae',
        label: 'Trae 4011 协议拒绝（access_rejected）',
        match: {
            // 不锁状态码：实测 Trae CN 插件包成 429、WASM 插件回 403，按专用文案认更稳
            ignoreCase: true,
            messageIncludes: [TRAE_ACCESS_REJECTED_WORD, TRAE_ACCESS_REJECTED_CODE_WORD]
        },
        decision: {
            kind: 'traeAccessRejected',
            retryable: true,
            // 协议级拒绝：不是号坏、也不是短时限流；锁该号 24 小时避免反复白撞，本单换号 / 换渠道重试。
            // 不退避渠道（渠道退避按族键存，trae 与 trae-cn 同族，会连累还能用的 Trae 渠道）、
            // 不罚换号锁、不用熔断计数的 kind（避免把同族 Trae 的模型条目一并排除）。
            accountCooldownSec: FIXED_FAILURE_SEC.traeAccessRejectedLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: `Trae 4011 协议拒绝（access_rejected：该号锁 ${asHours(FIXED_FAILURE_SEC.traeAccessRejectedLock)}，不退避渠道，本单换号 / 换渠道重试）`
        }
    },
    {
        id: 'trae-reasoning-loop',
        access: ACCESS_AGENT2API,
        provider: 'trae',
        label: 'Trae 推理内容循环（reasoning content loop）',
        match: {
            // 不锁状态码：实测以流内错误帧（HTTP 200 之后）形态出现、没有 HTTP 状态码，
            // 识别只认上游原文的循环文案（Trae CN: reasoning content loop detected），不看状态码（03-01）。
            ignoreCase: true,
            messageIncludes: [TRAE_REASONING_LOOP_WORD]
        },
        decision: {
            kind: 'reasoningLoop',
            retryable: true,
            // 单次生成 / 模型侧问题：不锁号、不退避渠道（trae 与 trae-cn 同族，退避会连累还能用的
            // Trae 渠道）、不加失败换号锁；只排除该「渠道 × 模型」条目一小段，下一单绕开。
            // 首帧错误帧（还没写回客户端）本单换渠道重试；流内错误帧本单只能失败收口。
            accountCooldownSec: null,
            channelBackoffSec: null,
            modelExcludeSec: FIXED_FAILURE_SEC.traeReasoningLoopExclude,
            punishChannel: false,
            reason: `Trae 推理内容循环（该「渠道 × 模型」条目排除 ${asMinutes(FIXED_FAILURE_SEC.traeReasoningLoopExclude)}，`
                + '不锁号、不退避渠道，本单换渠道重试）'
        }
    },
    {
        id: 'trae-empty-turn',
        access: ACCESS_AGENT2API,
        provider: 'trae',
        label: 'Trae 空收尾（turn 结束但零输出）',
        match: {
            // 不锁状态码：实测以流内错误帧（HTTP 200 之后）形态出现、没有 HTTP 状态码，
            // 识别只认插件错误帧的稳定英文片段（两条空产出文案都认），不看状态码（03-01）。
            ignoreCase: true,
            messageIncludes: TRAE_EMPTY_TURN_WORDS
        },
        decision: {
            kind: 'emptyTurn',
            retryable: true,
            // 单次生成 / 会话态偶发问题：不锁号、不退避渠道（trae 与 trae-cn 同族，退避会连累还能用的
            // Trae 渠道）、不加失败换号锁；只排除该「渠道 × 模型」条目一小段，下一单绕开。
            // 首帧错误帧（还没写回客户端）本单换渠道重试；流内错误帧本单只能失败收口。
            accountCooldownSec: null,
            channelBackoffSec: null,
            modelExcludeSec: FIXED_FAILURE_SEC.traeEmptyTurnExclude,
            punishChannel: false,
            reason: `Trae 空收尾（该「渠道 × 模型」条目排除 ${asMinutes(FIXED_FAILURE_SEC.traeEmptyTurnExclude)}，`
                + '不锁号、不退避渠道，本单换渠道重试）'
        }
    },
    {
        id: 'amd-token-factory-model-capacity',
        access: ACCESS_AGENT2API,
        provider: 'amd-token-factory',
        label: 'AMD Token Factory 模型容量满（429 at capacity）',
        match: {
            // 不锁状态码：同一句文案会在 HTTP 429 与流内错误帧（HTTP 200 之后）两种形态出现，
            // 识别只认上游原文的容量满文案 / 业务码（OR），不看状态码（03-01）。
            messageIncludes: [AMD_MODEL_CAPACITY_WORD, AMD_MODEL_CAPACITY_CODE],
            ignoreCase: true
        },
        decision: {
            kind: 'modelCapacity',
            retryable: true,
            // 模型级并发满：不锁号（同号其它模型照常）、不退避渠道（不是整条渠道坏）、
            // 不加失败换号锁；只排除该「渠道 × 模型」条目一小段，本单换渠道重试。
            accountCooldownSec: null,
            channelBackoffSec: null,
            modelExcludeSec: FIXED_FAILURE_SEC.amdModelCapacityExclude,
            punishChannel: false,
            reason: `AMD Token Factory 模型容量满（该「渠道 × 模型」条目排除 ${asMinutes(FIXED_FAILURE_SEC.amdModelCapacityExclude)}，`
                + '不锁号、不退避渠道，本单换渠道重试）'
        }
    },
    {
        id: 'qwenwork-upstream-refused',
        access: ACCESS_AGENT2API,
        provider: 'qwenwork',
        label: 'qwenwork 上游拒绝访问（403）',
        match: {
            statuses: [403],
            codes: [QWENWORK_REFUSED_CODE],
            messageIncludes: ['上游拒绝了本次访问']
        },
        decision: {
            kind: 'upstreamRefused',
            retryable: true,
            // 上游策略性拒绝：同渠道换号未必能过（多个号都撞过），但换个渠道大概率能接。
            // 不退避整条渠道、不罚渠道换号锁；该号短冷却 + 该条目短排除，本单换渠道重试。
            accountCooldownSec: FIXED_FAILURE_SEC.qwenworkRefusedAccountLock,
            channelBackoffSec: null,
            modelExcludeSec: FIXED_FAILURE_SEC.qwenworkRefusedModelExclude,
            punishChannel: false,
            reason: `qwenwork 上游拒绝访问（该号冷却 ${asMinutes(FIXED_FAILURE_SEC.qwenworkRefusedAccountLock)}`
                + `、该条目排除 ${asMinutes(FIXED_FAILURE_SEC.qwenworkRefusedModelExclude)}，本单换渠道重试）`
        }
    },
    {
        id: 'minimax-code-plan-model-403',
        access: ACCESS_AGENT2API,
        provider: 'minimax-code',
        label: 'MiniMax Code 模型需 M 套餐（403）',
        match: {
            // 只认原文文案，不锁状态码：同一含义换个形态（400 / 502）也不该漏判；
            // 两句任选其一命中即可（OR），只有 MiniMax Code 会这么说。
            messageIncludes: [MINIMAX_PLAN_MODEL_WORD, MINIMAX_PLAN_MODEL_WORD2],
            ignoreCase: true
        },
        decision: {
            kind: 'modelRestricted',
            retryable: true,
            // 不是号坏（同号其它模型照常 200）、也不是凭证失效：不锁号、不退避渠道、
            // 不罚换号锁、不透传；只把「渠道 × 模型」条目排除，本单换渠道重试。
            // 必须排在额度码 1008 规则之前：同一句文案里也带 (MiniMax 1008)，
            // 先把「套餐限制」认掉，别退化成「歇号 30 分钟」。
            accountCooldownSec: null,
            channelBackoffSec: null,
            modelExcludeSec: FIXED_FAILURE_SEC.minimaxPlanModelExclude,
            punishChannel: false,
            reason: `MiniMax Code 该模型需 M 套餐（该条目排除 ${asHours(FIXED_FAILURE_SEC.minimaxPlanModelExclude)}，`
                + '本单换渠道重试）'
        }
    },
    {
        id: 'minimax-code-credit-1008',
        access: ACCESS_AGENT2API,
        provider: 'minimax-code',
        label: 'MiniMax Code 额度码 1008（余额不足）',
        match: {
            // 只认业务码 / 原文文案，不锁状态码：这次上游包成 429，换个形态（400 / 402）也不该漏判
            upstreamCodes: [MINIMAX_CREDIT_CODE],
            messageIncludes: [MINIMAX_CREDIT_WORD],
            ignoreCase: true
        },
        decision: {
            kind: 'quota',
            retryable: true,
            // 额度类先按号处理：同号别的模型照常（实测 M3.1-Flash 正常），不罚渠道换号锁、
            // 不退避整条渠道，本单换号 / 换渠道重试。跨账号反复撞同一条目由条目熔断接手
            // （摘条目 2 小时；累计够久再自动停用，见 entryFuse.js）。
            accountCooldownSec: FIXED_FAILURE_SEC.minimaxCreditLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: `MiniMax Code 额度码 1008（该号冷却 ${asMinutes(FIXED_FAILURE_SEC.minimaxCreditLock)}，本单换号重试）`
        }
    },
    {
        id: 'modelscope-vision-timeout-400',
        access: ACCESS_AGENT2API,
        provider: 'modelscope',
        label: 'ModelScope 上游多模态素材下载超时',
        match: {
            statuses: [400],
            // 上游在拉取请求里的图片素材时超时，文案唯一、不带业务码，认文案就够了
            messageIncludes: [MODELSCOPE_VISION_TIMEOUT_WORD],
            ignoreCase: true
        },
        decision: {
            kind: 'visionUnsupported',
            retryable: true,
            // 偶发抖动不是号坏也不是渠道坏：不锁号、不退避渠道、不罚换号锁；
            // 本单换渠道继续，条目图片能力短屏蔽（纯文本照常），到期自动恢复。
            accountCooldownSec: null,
            channelBackoffSec: null,
            punishChannel: false,
            visionBlockSec: FIXED_FAILURE_SEC.modelscopeVisionTimeoutBlock,
            visionScope: 'model',
            reason: `ModelScope 多模态下载超时（该条目图片能力屏蔽 ${asMinutes(FIXED_FAILURE_SEC.modelscopeVisionTimeoutBlock)}，本单换渠道重试）`
        }
    },
    {
        id: 'modelscope-no-provider-400',
        access: ACCESS_AGENT2API,
        provider: 'modelscope',
        label: 'ModelScope 模型无推理 provider（400）',
        match: {
            statuses: [400],
            // 上游明确说这个模型没有推理 provider 接（模型仓在、API-Inference 不提供），认文案即可
            messageIncludes: [MODELSCOPE_NO_PROVIDER_WORD],
            ignoreCase: true
        },
        decision: {
            kind: 'upstreamRefused',
            retryable: true,
            // 模型级不可用不是号坏也不是客户端参数错：不锁号、不退避渠道、不罚换号锁；
            // 只排除该「渠道 × 模型」条目（同渠道其它模型照常），本单换渠道重试。
            accountCooldownSec: null,
            channelBackoffSec: null,
            modelExcludeSec: FIXED_FAILURE_SEC.modelscopeNoProviderExclude,
            punishChannel: false,
            passthrough: false,
            reason: `ModelScope 无推理 provider 支持该模型（该条目排除 ${asMinutes(FIXED_FAILURE_SEC.modelscopeNoProviderExclude)}，本单换渠道重试）`
        }
    },
    /**
     * zcode2api 接入的两条失败语义（2026-12-08 从适配器 classifyError 搬进规则表）：
     * 规则表是唯一真源，适配器只保留规则表表达不了的东西。
     * provider 写裸渠道 id 'zcode'（规则表按族键匹配），必须显式写 access='zcode2api' ——
     * Agent2API 也有同名 zcode 渠道，漏写就会被那边命中。
     */
    {
        id: 'zcode2api-model-unavailable',
        access: ACCESS_ZCODE2API,
        provider: 'zcode',
        label: 'zcode2api 模型不可用（404）',
        match: {
            statuses: [404],
            // 上游把「不认识 / 不允许这个模型」放在错误码或文案里，四种写法都认；
            // model_not_found 是它的下划线形态（与 model not found 是两个不同子串，两个都要写）。
            // ignoreCase：搬表前适配器是整段正文小写后做子串匹配，这里保持同样的不分大小写口径
            ignoreCase: true,
            messageIncludes: ['unsupported_model', 'model_not_allowed', 'model not found', 'model_not_found']
        },
        decision: {
            kind: 'routeEmptyOther',
            retryable: true,
            // 不是客户端参数错：只把这个「渠道 × 模型」条目排除 60 秒，本单换渠道重试。
            // 不透传：透传会让客户端拿到 404 直接失败，而换个渠道 / 换个模型本来能接
            accountCooldownSec: null,
            channelBackoffSec: null,
            modelExcludeSec: FIXED_FAILURE_SEC.zcode2apiModelExclude,
            punishChannel: false,
            passthrough: false,
            reason: `zcode2api 模型不可用（条目排除 ${FIXED_FAILURE_SEC.zcode2apiModelExclude} 秒，换渠道重试）`
        }
    },
    {
        id: 'zcode2api-key-denied',
        access: ACCESS_ZCODE2API,
        provider: 'zcode',
        label: 'zcode2api 专用 key / 账号凭证被拒（401 / 403）',
        match: { statuses: [401, 403] },
        decision: {
            kind: 'auth',
            retryable: true,
            // 专用 key 或账号凭证被拒：只冷却该号 10 分钟，渠道不退避（同渠道别的号照常）、
            // 不罚渠道换号锁；本单换渠道重试。不透传，客户端拿到的是可重试的失败
            accountCooldownSec: FIXED_FAILURE_SEC.zcode2apiAuthLock,
            channelBackoffSec: null,
            punishChannel: false,
            passthrough: false,
            reason: 'zcode2api 专用 key / 账号凭证被拒（冷却该号，换渠道重试）'
        }
    },
        /**
     * WorkBuddy 走 Agent2API 网关（2026-12-25 切换：官方 workbuddy 插件接管，
     * 渠道 id = `workbuddy`，归属 agent2api 接入）。
     *
     * **网关的错误体形状与旧 hub 完全不同**（实测 2026-12-25）：
     * 网关把上游错误统一包成 HTTP 500 + `{"error":{"code":"internal",
     * "message":"<上游原文>","type":"proxy_error"}}`：
     * - 会话被吊销 → message = `WorkBuddy未返回合法JSON；自动续期也失败：上游返回 401：12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)`
     * - 额度用尽 / 限流 → message = 上游原文（带「超出频率限制」/ `"code":6004` / 积分相关字样）
     * - 号此刻不可用 → message = `is not usable right now: …`
     * 所以**上游的 401 / 429 / 503 不会原样出现在 HTTP 状态码上**，按状态码认必然漏判；
     * 全部改成按 message 里的证据串认，并且 status 写 500（网关的 proxy_error 那一档）。
     */
    {
        id: 'workbuddy-session-revoked',
        access: ACCESS_AGENT2API,
        provider: 'workbuddy',
        label: 'WorkBuddy 会话被上游吊销（网关 500 / 12153 invalid_grant）',
        match: {
            // 网关把上游 401 包成 500 proxy_error；也留 401 兜底（将来网关改回原样透传时仍认）
            statuses: [500, 401],
            ignoreCase: true,
            messageIncludes: [
                '12153',
                'invalid_grant',
                'refresh token revoked',
                'refresh token failed',
                'session has been revoked',
                '自动续期也失败'
            ]
        },
        decision: {
            kind: 'auth',
            retryable: true,
            // 只锁这一个号：同渠道其它号凭证完好，照常服务
            accountCooldownSec: FIXED_FAILURE_SEC.workbuddyRevokedLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: 'WorkBuddy 会话被上游吊销（refresh token 已作废，需重新扫码登录；该号冷却 6 小时，本单换号重试）'
        }
    },
    /**
     * WorkBuddy 模型级限流（上游 6004「您的使用量已超出频率限制，将在 <时间> 重置」）：
     * 只限「这一个号 × 这一个模型」，同号其它模型和其它号照常。
     * 按通用 429 会把整号冷却到 reset_at（实测近 22 小时），叠加 lockScope=channelEgress
     * 还会连带同出口全部号 —— 一个模型限额就把整条渠道锁到第二天。这里只排除该
     * 「账号 × 模型」到上游 reset 时刻（24 小时信任上限内），不锁号、不出口连带、
     * 不退避渠道、不罚换号锁、不计 429 升级。
     */
    {
        id: 'workbuddy-model-rate-limit',
        access: ACCESS_AGENT2API,
        provider: 'workbuddy',
        label: 'WorkBuddy 模型级限流（上游 6004）',
        match: {
            // 网关把上游 429 包成 500 proxy_error；429 一并留着（网关若原样透传仍认）
            statuses: [500, 429],
            // 上游 6004 原文在 message 里（中文「超出频率限制」/「切换其他模型」，
            // 也可能只剩转义 JSON 里的 "code":6004）
            ignoreCase: true,
            messageIncludes: [
                '超出频率限制',
                '切换其他模型',
                '"code":6004',
                '"code": 6004',
                'rate limit reached for this model',
                'cooling the upstream',
                'waiting for the upstream'
            ]
        },
        decision: {
            kind: 'modelRateLimit',
            retryable: true,
            // 只排除该「号 × 模型」：不锁整号、不走 channelEgress 出口连带、不退避渠道、
            // 不罚换号锁、不计 429 升级（proxy 的出口连带与升级只认 kind === 'rateLimit'）
            accountCooldownSec: null,
            channelBackoffSec: null,
            punishChannel: false,
            // 由 failurePolicy 按上游 reset_at 动态算 accountModelExcludeSec（24h 上限、保 60 秒）
            accountModelExcludeFromReset: true,
            reason: 'WorkBuddy 模型级限流（只排除该号在该模型上的服务，同号其它模型照常；本单换号 / 换渠道重试）'
        }
    },
    /**
     * WorkBuddy 账号积分 / 额度用尽：上游明说积分不够、套餐用尽 —— 是**号**的问题
     * （同渠道其它号余额正常），只冷却该号，不退避渠道、不计 429 升级、不罚换号锁。
     * 网关把上游 429 包成 500 proxy_error，识别靠 message 里的额度字样。
     */
    {
        id: 'workbuddy-credit-exhausted',
        access: ACCESS_AGENT2API,
        provider: 'workbuddy',
        label: 'WorkBuddy 账号额度用尽（上游 14018 / 积分不足）',
        match: {
            statuses: [500, 429, 402],
            ignoreCase: true,
            messageIncludes: [
                '积分余额不足',
                '积分已耗尽',
                '额度已用尽',
                '"code":14018',
                '"code": 14018',
                'insufficient credit',
                'credit exhausted',
                'credits exhausted'
            ]
        },
        decision: {
            kind: 'quota',
            retryable: true,
            // 额度是号自己的问题：只歇该号，渠道照常
            accountCooldownSec: FIXED_FAILURE_SEC.workbuddyCreditLock,
            channelBackoffSec: null,
            punishChannel: false,
            reason: 'WorkBuddy 该号额度用尽（只冷却该号，本单换号 / 换渠道重试；不退避渠道）'
        }
    },
    /**
     * WorkBuddy 定址号「这个模型」不可用（网关回 `is not usable right now: 模型 X 冷却 …`）：
     * 号本身是好的，只是这一个模型接不了 —— 只排除「号 × 模型」，同号其它模型照常。
     *
     * **必须排在下面「号不可用」规则之前**：两条都是 500 + not usable right now，
     * 匹配器先命中先返回。如果先命中号级规则，一个 3 分钟的模型冷却会被锁成整号 1 小时，
     * 同号其它模型跟着白闲 —— 正是要避免的误伤。
     */
    {
        id: 'workbuddy-model-unusable',
        access: ACCESS_AGENT2API,
        provider: 'workbuddy',
        label: 'WorkBuddy 定址号该模型不可用（模型冷却 / 仅限 PRO）',
        match: {
            statuses: [500, 503],
            ignoreCase: true,
            messageIncludes: [
                'not usable right now: 模型 ',
                'not usable right now: 该模型已被人工禁用',
                'not usable right now: 该模型仅限 pro 账号',
                'not usable right now: 该模型今日额度用尽'
            ]
        },
        decision: {
            kind: 'accountUnusableModel',
            retryable: true,
            // 只排除该「号 × 模型」：同号其它模型照常，不锁整号
            accountCooldownSec: null,
            accountModelExcludeSec: FIXED_FAILURE_SEC.workbuddyModelUnusableExclude,
            channelBackoffSec: null,
            punishChannel: false,
            reason: 'WorkBuddy 该号这个模型不可用（冷却 / 仅限 PRO / 今日额度用尽；只排除该号 × 该模型，本单换号重试）'
        }
    },
    /**
     * WorkBuddy 定址号此刻接不了单（网关回 `is not usable right now: 已停用 / 账号封禁 / 凭证已过期 …`）：
     * hub 判**整个号**这会儿不能接单。
     *
     * 为什么要单列：落通用 5xx 会退避整条渠道（channelBackoffSec）—— 一个号不可用，
     * 9 个号里 8 个好好的被连坐白闲。这里只歇这一个号 1 小时，本单换号继续。
     * 不罚换号锁、不计条目熔断：坏的是「这个号此刻不行」，不是「这个模型不行」。
     *
     * 识别串一律带 "not usable right now: " 前缀：与上面「该模型不可用」规则互斥，
     * 不靠裸「已停用」这类短词误伤别处的 503 文案。
     */
    {
        id: 'workbuddy-account-unusable',
        access: ACCESS_AGENT2API,
        provider: 'workbuddy',
        label: 'WorkBuddy 定址号不可用（网关 500 / not usable right now）',
        match: {
            statuses: [500, 503],
            ignoreCase: true,
            messageIncludes: [
                'not usable right now: 账号封禁',
                'not usable right now: 已停用',
                'not usable right now: 无凭证',
                'not usable right now: 凭证已过期',
                'not usable right now: 熔断',
                'not usable right now: 降权',
                'not usable right now: 软限流冷却',
                'not usable right now: 余额保护',
                'not usable right now: 余额低于保留线',
                'not usable right now: 今日 token 额度用尽',
                'not usable right now: 今日积分额度用尽'
            ]
        },
        decision: {
            kind: 'accountUnusable',
            retryable: true,
            // 只锁这一个号：同渠道其它号照常
            accountCooldownSec: FIXED_FAILURE_SEC.workbuddyAccountUnusableLock,
            // 不退避渠道：退渠道 = 让同渠道其它号白闲
            channelBackoffSec: null,
            punishChannel: false,
            reason: 'WorkBuddy 该号此刻不可用（停用 / 封禁 / 冷却 / 额度用尽；只冷却该号 1 小时，本单换号重试）'
        }
    },
    /**
     * WorkBuddy 号池暂时抽干（网关回 `no usable account for realm 'cn': …`）：
     * 池里每个号都在冷却 / 停用 / 吊销 / 额度用尽，此刻一个都派不出。
     *
     * 为什么要单列：落通用 5xx 会退避整条渠道（默认 10 秒起、连续被拒还会升级成长退避），
     * 但这里号本身没坏 —— 是「此刻都不该用」。所以退避渠道一小会儿、**不锁任何号**
     * （锁号会把一个健康的号按在冷却里，等它自己恢复得更慢），本单换渠道重试。
     * 识别串与上一条互斥：上一条只认「not usable right now」，本条只认「no usable account」。
     */
    {
        id: 'workbuddy-pool-empty',
        access: ACCESS_AGENT2API,
        provider: 'workbuddy',
        label: 'WorkBuddy 号池暂时抽干（网关 500 / no usable account）',
        match: {
            statuses: [500, 503],
            ignoreCase: true,
            messageIncludes: [
                'no usable account',
                'no healthy account',
                'no ready account'
            ]
        },
        decision: {
            kind: 'poolEmpty',
            retryable: true,
            // 不锁号：号没坏，是「此刻都不该用」；锁号反而拖慢它自己恢复
            accountCooldownSec: null,
            channelBackoffSec: FIXED_FAILURE_SEC.workbuddyPoolEmptyBackoff,
            punishChannel: false,
            reason: 'WorkBuddy 号池暂时抽干（所有号都在冷却 / 停用 / 额度用尽；不锁号，渠道退避几秒后重试）'
        }
    },
    // 入口并发已满：渠道上游是别的号池入口（面板 /wbhub/v1），入口的并发总闸满了。
    // 渠道 id 跟着 shared/externalInflight.js 的闸目标走，两边不会各写一个 id；
    // 归属接入也跟闸目标走（过渡期旧的自定义提供商渠道属 agent2api，新的池入口渠道属 workbuddy）。
    ...EXTERNAL_INFLIGHT_TARGETS.map(target => ({
        id: `inflight-limit-${target.provider}`,
        access: String(target.access ?? ACCESS_AGENT2API),
        provider: target.provider,
        label: `${target.label} 入口并发已满`,
        match: {
            statuses: [503],
            // 入口把业务码放在 error.code；网关转发时若改了位置，文案里还认得出同一个码
            codes: [PANEL_INFLIGHT_CODE],
            messageIncludes: [PANEL_INFLIGHT_CODE]
        },
        decision: {
            kind: 'channelBusy',
            retryable: true,
            // 满载是「此刻忙」不是号坏：不锁号，只退避整条渠道；
            // 起步短退避，窗口内连续被拒由 proxy 升级成长退避
            accountCooldownSec: null,
            channelBackoffSec: EXTERNAL_INFLIGHT_POLICY.backoffSec,
            punishChannel: false,
            reason: `${target.label} 入口并发已满（渠道退避 ${asMinutes(EXTERNAL_INFLIGHT_POLICY.backoffSec)}，本单换渠道重试）`
        }
    }))
];

/**
 * 按接入 + 渠道 + 状态码 + 错误码 / 文案匹配一条规则。
 * 返回命中的规则对象（含 decision），没命中返回 null。
 *
 * 两轮匹配（2026-12-08 起）：
 * 1. 先按数组顺序找本接入专属规则（rule.access === accessId）；
 * 2. 都没命中再按数组顺序找通配规则（rule.access === '*'）。
 * 这样接入专属规则永远优先于通配，通配只做兜底（通配规则必须放数组末尾，方便人读）。
 *
 * @param {object} input
 * @param {string} input.provider     渠道 id（规则表按族键匹配）
 * @param {number} input.status       HTTP 状态码（0 表示没拿到响应）
 * @param {string} input.code         错误体里的 code
 * @param {string} input.message      错误体里的 message
 * @param {number|null} input.upstreamCode 插件透传的上游业务码
 * @param {string} input.accessId     接入 id（缺省 agent2api）；规则按接入隔离
 * @param {object[]} [input.rules]    规则表（缺省用模块内的 PROVIDER_FAILURE_RULES；单测可传合成表）
 */
export function matchProviderRule({ provider = '', status = 0, code = '', message = '', upstreamCode = null, accessId = 'agent2api', rules = PROVIDER_FAILURE_RULES } = {}) {
    const wantAccess = String(accessId || ACCESS_AGENT2API);
    // 第一轮：本接入专属规则
    const own = matchProviderRuleIn({ provider, status, code, message, upstreamCode, access: wantAccess, rules });
    if (own) {
        return own;
    }
    // 第二轮：通配规则（所有接入通用），只在本接入没专属命中时兜底
    return matchProviderRuleIn({ provider, status, code, message, upstreamCode, access: ACCESS_WILDCARD, rules });
}

/**
 * 在规则表里按「接入归属 + 渠道族 + 状态码 + 识别条件」扫一遍，先命中先返回。
 * 抽出来是为了让 matchProviderRule 能做「专属优先、通配兜底」两轮，而不复制匹配逻辑。
 *
 * @param {object} input
 * @param {string} input.provider     渠道 id
 * @param {number} input.status       HTTP 状态码
 * @param {string} input.code         错误码
 * @param {string} input.message      错误文案
 * @param {number|null} input.upstreamCode 上游业务码
 * @param {string} input.access       本轮只认这个接入归属（具体接入 id 或 '*'）
 * @param {object[]} input.rules      规则表
 * @returns {object|null} 命中的规则或 null
 */
function matchProviderRuleIn({ provider = '', status = 0, code = '', message = '', upstreamCode = null, access = ACCESS_AGENT2API, rules = PROVIDER_FAILURE_RULES } = {}) {
    const text = `${code} ${message}`;
    for (const rule of rules) {
        // 规则按接入隔离：本轮只认指定归属的规则，别的接入的规则一律跳过
        if (String(rule.access) !== String(access)) {
            continue;
        }
        // 渠道专属规则按「族」命中：规则表里的 provider 是族键（主渠道 id），
        // 同家上游的插件条目（<base>-plugin / <base>-cn，与 shared/channelFamily.js 同一对后缀）
        // 同样吃这条规则 —— 同一上游的风控码 / 传输失败，换个条目名不该漏判成通用分支。
        const base = String(rule.provider ?? '');
        if (provider !== base && provider !== `${base}-plugin` && provider !== `${base}-cn`) {
            continue;
        }
        const match = rule.match ?? {};
        // 状态码是硬门槛：写了就必须命中
        if (Array.isArray(match.statuses) && !match.statuses.includes(Number(status))) {
            continue;
        }
        // 一条识别条件都没写：只按状态码认（如 zcode2api 的 401 / 403 —— 该接入下
        // 401 / 403 本身就代表专用 key / 账号凭证被拒，不需要再认码或文案）
        const hasIdentification = Array.isArray(match.codes)
            || typeof match.codeSuffix === 'string'
            || Array.isArray(match.messageIncludes)
            || Array.isArray(match.upstreamCodes);
        if (!hasIdentification) {
            return rule;
        }
        // 识别条件是 OR：错误码 / 码后缀 / 文案 / 上游业务码，任一命中即可。
        // ignoreCase：该规则要求文案不分大小写（zcode2api 搬表前就是整段正文小写后匹配）
        const matchText = match.ignoreCase === true ? text.toLowerCase() : text;
        const includedWords = Array.isArray(match.messageIncludes) ? match.messageIncludes : [];
        const identified = (Array.isArray(match.codes) && match.codes.includes(code))
            || (typeof match.codeSuffix === 'string' && code.endsWith(match.codeSuffix))
            || includedWords.some(word => matchText.includes(match.ignoreCase === true ? String(word).toLowerCase() : word))
            || (Array.isArray(match.upstreamCodes) && upstreamCode !== null && match.upstreamCodes.includes(Number(upstreamCode)));
        if (!identified) {
            continue;
        }
        return rule;
    }
    return null;
}
