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
 * - statuses 写了就必须命中其一（不写表示不限状态码）；
 * - 识别条件 codes / codeSuffix / messageIncludes / upstreamCodes 之间是 OR：
 *   有错误码就认码，插件没给码时认文案（trae 部分 502 就没有 code）；
 * - 同一渠道多条规则按数组顺序，先命中先返回。
 */

import { FIXED_FAILURE_SEC, EXTERNAL_INFLIGHT_POLICY } from '../../shared/failureDurations.js';
import { EXTERNAL_INFLIGHT_TARGETS, PANEL_INFLIGHT_CODE } from '../../shared/externalInflight.js';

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

/** Tabbit 网页端工具声明预算：超预算时上游回 400，换渠道可接 */
export const TABBIT_BAD_STATUSES = [400, 413, 422];

/** Trae 传输失败：插件把连接 / 服务异常映射成 502 */
export const TRAE_TRANSPORT_STATUSES = [502];

/**
 * CodeArts 请求体上限码：插件转发前自查请求体超过上游 10 MiB 硬上限时主动拦下
 * （实测文案「CodeArts 请求约 10.1 MiB，超过上游 10 MiB 上限」，2026-12-05）。
 * 这是渠道容量不是客户端参数错：10 MiB 只属于 CodeArts 一家（accio 64 MiB、deepseek-web 32 MiB 都更宽），
 * 换渠道大概率能接，按「渠道参数 / 上下文不兼容」处理。
 */
export const CODEARTS_INVALID_INPUT_CODE = 'codearts_invalid_input';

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
 * qwenwork 上游拒绝访问码：网关把上游 403 包成 `runtime_upstream_error`
 * （文案「上游拒绝了本次访问，请检查权限、策略或服务地区」）。
 * 实测同一天多个不同账号都撞它、同渠道另一个号照常 200，不是凭证失效而是上游策略性拒绝：
 * 按通用 403 兜底会锁号一小时还不重试，本单直接失败回客户端。
 */
export const QWENWORK_REFUSED_CODE = 'runtime_upstream_error';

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

/**
 * 秒数转「N 小时」：规则原因文案跟着固定值走，改 shared 里的时长不用再改这里。
 */
function asHours(seconds) {
    return `${Math.round(Number(seconds) / 3600)} 小时`;
}

/**
 * 秒数转「N 分钟」：短时长的规则原因文案用。
 */
function asMinutes(seconds) {
    return `${Math.round(Number(seconds) / 60)} 分钟`;
}

/**
 * 规则表：新增渠道怪癖往这里加一条，不再改 failurePolicy 的 if / else。
 * decision 字段与 failurePolicy.decision() 同构；learnContextCap=true 表示
 * 大请求失败时顺手记一条该条目的上下文上限（由 failurePolicy 统一计算）。
 */
export const PROVIDER_FAILURE_RULES = [
    {
        id: 'lobsterai-credit-40301',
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
        id: 'lobsterai-risk-40302',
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
        id: 'loomy-upstream-bad-request',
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
        id: 'tabbit-tools-budget',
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
            reason: 'tabbit 工具声明超网页输入预算（换渠道）'
        }
    },
    {
        id: 'codearts-body-limit',
        provider: 'codearts',
        label: 'CodeArts 请求体超上游 10 MiB 上限',
        match: { codes: [CODEARTS_INVALID_INPUT_CODE] },
        decision: {
            kind: 'channelIncompatible',
            retryable: true,
            learnContextCap: true,
            reason: 'codearts 请求体超上游 10 MiB 上限（换渠道）'
        }
    },
    {
        id: 'codearts-content-refused',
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
        id: 'officeace-auth-invalid',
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
        id: 'qwenwork-upstream-refused',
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
    // 入口并发已满：渠道上游是别的号池入口（面板 /wbhub/v1），入口的并发总闸满了。
    // 渠道 id 跟着 shared/externalInflight.js 的闸目标走，两边不会各写一个 id。
    ...EXTERNAL_INFLIGHT_TARGETS.map(target => ({
        id: `inflight-limit-${target.provider}`,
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
 * 按渠道 + 状态码 + 错误码 / 文案匹配一条规则。
 * 返回命中的规则对象（含 decision），没命中返回 null。
 *
 * @param {object} input
 * @param {string} input.provider     渠道 id
 * @param {number} input.status       HTTP 状态码（0 表示没拿到响应）
 * @param {string} input.code         错误体里的 code
 * @param {string} input.message      错误体里的 message
 * @param {number|null} input.upstreamCode 插件透传的上游业务码
 */
export function matchProviderRule({ provider = '', status = 0, code = '', message = '', upstreamCode = null } = {}) {
    const text = `${code} ${message}`;
    for (const rule of PROVIDER_FAILURE_RULES) {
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
        // 识别条件是 OR：错误码 / 码后缀 / 文案 / 上游业务码，任一命中即可
        const identified = (Array.isArray(match.codes) && match.codes.includes(code))
            || (typeof match.codeSuffix === 'string' && code.endsWith(match.codeSuffix))
            || (Array.isArray(match.messageIncludes) && match.messageIncludes.some(word => text.includes(word)))
            || (Array.isArray(match.upstreamCodes) && upstreamCode !== null && match.upstreamCodes.includes(Number(upstreamCode)));
        if (!identified) {
            continue;
        }
        return rule;
    }
    return null;
}
