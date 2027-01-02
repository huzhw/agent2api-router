/**
 * 上游失败策略：把网关返回的错误翻译成「能不能重试 / 冷却谁、冷却多久 / 是不是模型级问题」。
 *
 * 为什么要单独一层：
 * - 网关自己有一套错误策略（熔断、退避、冷却作用域），但 Router 是跨渠道调度的，
 *   收到的是「这一次转发失败」的结果，需要立刻决定「换渠道还是直接回给客户端」；
 * - 网关的退避没有随机抖动，冷却到期会齐放，正好踩「同渠道多号并行」的坑，
 *   抖动补在这一层；
 * - 403 在网关里没有专门的错误类型（落在 Unknown），长冷却/特性限制只能 Router 自己判。
 *
 * 分类口径（与网关的 9 类错误语义对齐，但不重复它的实现）：
 * - rateLimit：429，按上游给的恢复时间冷却，取不到用配置值 + 抖动；
 * - quota：额度耗尽（没积分 / 套餐额度用尽）。上游可能回 402，也可能包成 429 +「exceeded the
 *   quota / 额度不足」这类文案（码 / 文案识别见 isQuotaExhausted）——只冷却该号、本单换号 /
 *   换渠道，不计 429 升级、不退避渠道：额度是号的问题，不是风控；
 * - upstreamOverloaded：流式首帧就是上游错误帧、文案是「服务过载 / 繁忙」（如 DevEco 内置模型
 *   服务 overloaded）——服务级瞬时问题，退避该渠道、本单换渠道重试，不锁号；此时还没写回
 *   客户端，所以能真正重试（已开始输出的流内错误帧仍只能事后罚渠道）；
 * - auth：401 上游 / 插件侧凭证失效，长冷却 + 本单换渠道重试（共享凭证顺带排除条目）；
 *   网关自身 Key 失效（code / type 命中 invalid_api_key、model_api_key_required 等网关标记）仍原样透传，不换号；
 * - permanent：403 且是「没有有效套餐 / 凭证无效 / 封禁」这类，长期隔离；
 * - regionBlocked：403 且上游明说「这个模型在这个地区不给用」——不是号坏了，只排除该
 *   「渠道 × 模型」条目，本单换渠道重试；
 * - modelRestricted：上游明说「这个号没这个模型的权限 / 没提供这个模型」（如豆包工作
 *   doubaowork_model_restricted、trae-cn 的 account_model_unavailable、百度搭子
 *   model_access_denied）——号没坏、只是没这个模型的权限，只排除该「账号 × 模型」组合
 *   （同号其他模型照常），本单换渠道重试。按错误码判、不按状态码判：同一个码会夹在
 *   400 / 403 / 502 里出来；
 * - feature：403 且是「仅支持单轮、不支持工具调用」这类，只挡带工具的请求，不封整号，
 *   本单换渠道重试；
 * - routeEmptyCapability：503 route_empty 且原因是能力未声明（目录数据问题，不重试）；
 * - routeEmptyOther：其它 route_empty，排除该「渠道|模型」一小段时间再试别的渠道；
 * - gatewayLimiterBlocked：503 且网关说「所有启用中的账号都被限制器拦下」（余额不足 / Token 限额）——
 *   不是渠道故障，不锁号、不退避渠道、不排除条目、不加失败换号锁，但加至少 1 小时换号锁（`02-16`），本单换渠道重试；
 * - channelFreeze：渠道专属规则里的风控型失败（如 LobsterAI 40302），锁号 + 渠道退避，
 *   本单换渠道重试（冻结已生效，不会再撞同一堵墙）；
 * - visionUnsupported：带图请求撞上「图片上传失败 / 不支持图片输入」——不是号坏了，
 *   只把该渠道的图片能力屏蔽一段时间（不锁号、不退避渠道），本单换渠道继续；
 * - channelIncompatible：渠道专属的请求参数 / 上下文不兼容（如豆包工作 710020202）——
 *   请求本身未必有错，换渠道重试；大请求顺手记一条该条目的上下文上限；
 * - badRequest / notFound：客户端问题，不重试、不冷却、原样回给客户端；
 * - serverError / network / timeout：可重试，退避该渠道。
 *
 * 渠道专属规则（LobsterAI 40301 额度 / 40302 风控、loomy 上游 4xx、tabbit 工具预算、trae 传输失败）
 * 统一放在 providerFailureRules.js，先于通用分类匹配。
 */

import { matchProviderRule } from './providerFailureRules.js';
import {
    FIXED_FAILURE_SEC,
    ROUTING_DURATION_DEFAULTS,
    CONTEXT_CAP_MIN_TOKENS,
    CONTEXT_CAP_SAFETY
} from '../../shared/failureDurations.js';

// 以下关键词集合与风控码对外导出：管理台「上锁规则」弹窗直接引用同一份，
// 避免规则文档与分类实现各写一份、改一处忘另一处。

/** 403 里属于「永久失效」的错误码 */
export const PERMANENT_CODES = new Set(['codingplan', 'account_banned', 'credential_invalid']);

/** 403 里属于「永久失效」的文案关键词 */
export const PERMANENT_WORDS = ['没有有效', '套餐', '封禁', '凭证无效', '账号已停用'];

/** 403 里属于「特性限制」的错误码 */
export const FEATURE_CODES = new Set(['client_not_supported']);

/** 403 里属于「特性限制」的文案关键词 */
export const FEATURE_WORDS = ['仅支持单轮', '不支持多轮', '不支持工具'];

/**
 * 403 里属于「区域限制」的错误码（OpenAI 官方码）。
 */
export const REGION_CODES = new Set(['unsupported_country_region_territory']);

/**
 * 403 里属于「区域限制」的文案关键词。
 *
 * 上游明说「这个模型在你这个地区不给用」——不是号废了，换号也没用（同渠道出口地区一样），
 * 但换个渠道（出口地区不同）通常能接。按凭证失效处理会白锁整号一小时、这一单还直接失败。
 * 只收明确带地区语义的说法，不收泛化的「model is not available」（那句可能只是账号没开通）。
 */
export const REGION_WORDS = [
    'not available in your region',
    'not available in your country',
    'country, region, or territory',
    'unsupported_country_region_territory'
];

/**
 * 网关自身鉴权失败的错误码：Router → 网关这把 Key 缺失 / 失效 / 该模型没选 Key。
 *
 * 这类 401 换哪个上游账号都会得到同一个错误，不能按账号凭证失效处理（一单就能白锁多个号）。
 * 网关中间件回 `type: invalid_api_key`、没有业务码；模型级 Key 校验用下面两个 code。
 */
export const GATEWAY_AUTH_CODES = new Set(['invalid_api_key', 'model_api_key_required']);

/**
 * 网关自身鉴权失败的 `type` 取值（与上面 code 同一含义，网关按 type 下发）。
 *
 * 不能再用「没有业务码 = 网关自身」推断：插件把上游 401 原样包成
 * `{error:{message:"XX 返回 HTTP 401：{...}"}}` 时同样没有 code —— 2026-12-07
 * OfficeAce（APIG.1009 AppKey 无效）就是这么被误判成网关 Key 坏、本单不重试直接透传的。
 * 只认网关自己写明的标记，其余 401 一律按上游账号凭证处理（冷却该号、本单换渠道重试）。
 */
export const GATEWAY_AUTH_TYPES = new Set(['invalid_api_key', 'panel_login_required']);

/** 网关自身 401 的固定文案（errors.rs unauthorized_response，留作 type 缺失时的兜底） */
const GATEWAY_AUTH_MESSAGE = 'Unauthorized: invalid or missing API key';

/**
 * 403 里属于「上游繁忙 / 高峰限流」的文案关键词。
 *
 * 这类 403 不是凭证问题（如 AutoClaw「当前使用人数较多，系统繁忙，请稍后重试」），
 * 换号或换渠道就可能成功，按凭证失效处理会把整号白锁一小时、这一单还直接失败。
 * 不用错误码兜底：810001 是插件通用码，无法保证只对应繁忙。
 * 英文过载文案也收（「service is currently overloaded / please retry later」），
 * 同一句在流式首帧里出现时走下面的 classifyStreamFrameFailure。
 */
export const BUSY_WORDS = [
    '系统繁忙',
    '使用人数较多',
    '请稍后重试',
    '请求过于频繁',
    'currently overloaded',
    'service is overloaded'
];

/**
 * 上游过载 / 服务过载的文案关键词（小写比较）。
 *
 * 不只在 403 里出现：DevEco 内置模型服务会以 HTTP 200 + SSE 错误帧回
 * 「Built-in model service is currently overloaded. Please retry later or set up a custom model.」，
 * 首帧就到、客户端一个字节都还没收到。这类是「此刻忙」，换渠道重试就够，
 * 不能当凭证失效把号锁掉，也不能把错误帧原样透传给客户端（客户端会判成 auth_failed 不重试）。
 */
export const OVERLOAD_WORDS = ['currently overloaded', 'service is overloaded', '服务过载', '系统过载'];

/**
 * 这条错误文案是不是「上游过载 / 服务繁忙」。
 * 入参用解析后的 message，便于测试与复用。
 */
export function isUpstreamOverloaded({ message = '' } = {}) {
    const text = String(message ?? '').toLowerCase();
    return OVERLOAD_WORDS.some(word => text.includes(word.toLowerCase()));
}

/**
 * 流式错误帧的失败判定：首帧错误帧（还没写回客户端）与流内错误帧（已开始输出）共用。
 *
 * 判定顺序：
 * 1. 先按帧内错误文案匹配渠道专属规则表（如 AMD Token Factory 模型容量满 → 只排除该「渠道 × 模型」
 *    条目，不锁号、不退避渠道）；流内错误帧没有 HTTP 状态码，规则按文案 / 业务码识别；
 * 2. 未命中渠道规则，且文案是过载 / 服务繁忙 → 可重试 + 渠道短退避（服务级瞬时问题：
 *    不锁号、不计条目熔断），由外层换渠道重试；
 * 3. 都不是返回 null，调用方按连接层失败收口（首帧与流内同口径：退避渠道，首帧本单换渠道重试）。
 *
 * @param {object} input
 * @param {string} input.message 错误帧里的文案
 * @param {object} input.routing 当前路由配置
 * @param {string} [input.provider] 渠道裸 id（规则表按族键匹配；不传则跳过渠道规则）
 * @param {string} [input.accessId] 接入 id（缺省 agent2api，规则按接入隔离）
 * @returns {object|null} 失败决策；null = 不归渠道规则 / 过载规则管
 */
export function classifyStreamFrameFailure({ message = '', routing = {}, provider = '', accessId = 'agent2api' } = {}) {
    if (provider !== '') {
        const providerRule = matchProviderRule({ provider, status: 0, code: '', message, accessId });
        if (providerRule) {
            return decision({ ...providerRule.decision });
        }
    }
    if (!isUpstreamOverloaded({ message })) {
        return null;
    }
    const channelBackoffSec = Number(routing.channelBackoffSec ?? ROUTING_DURATION_DEFAULTS.channelBackoffSec);
    return decision({
        kind: 'upstreamOverloaded',
        retryable: true,
        channelBackoffSec,
        reason: `上游过载（渠道退避 ${channelBackoffSec} 秒，本单换渠道重试）`
    });
}

/**
 * 429 里属于「额度耗尽」的错误码：上游把「没积分 / 套餐额度用尽」也包成 429
 * （Trae 的 trae_plan_limit、OpenAI 的 insufficient_quota、dumate 的 points_exceeded…）。
 *
 * 只认完整的额度码，不认裸 `quota`：有渠道用 code:'quota' 表示限流窗口，
 * 认裸码会把限流误判成额度耗尽（failurePolicy.test.js 的合成用例就是这种形状）。
 */
export const QUOTA_CODES = new Set([
    'insufficient_quota',
    'quota_exceeded',
    'quota_exhausted',
    'insufficient_balance',
    'insufficient_credits',
    'plan_limit',
    'points_exceeded'
]);

/**
 * 429 里属于「额度耗尽」的文案关键词（小写比较）。
 *
 * 上游清算额度时常用 429 + rate_limit_exceeded 的壳，文案才是真信号：
 * Trae CN 的「Your requests have exceeded the quota.」、MiniMax 的「insufficient balance (1008)」、
 * 各家中文化「额度不足 / 积分不足 / 积分耗尽」。
 * 真限流那句「exceeded the rate limit」不在这张表里，仍按 429 升级处理。
 */
export const QUOTA_WORDS = [
    'exceeded the quota',
    'quota exceeded',
    'quota exhausted',
    'insufficient quota',
    'insufficient balance',
    'insufficient credit',
    'credit exhausted',
    '额度不足',
    '积分不足',
    '积分余额不足',
    '积分耗尽',
    '余额不足'
];

/**
 * 这条 429 是不是「额度耗尽」（没积分 / 套餐额度用尽），而不是风控限流。
 *
 * 额度是号自己的问题：只冷却该号、本单换号或换渠道，不能按 429 升级去锁号 + 退避整条渠道
 * （同一家上游的多个条目共享 429 计数，一次额度 429 就能把整族歇两小时 —— 2026-12-14 实测
 * trae-cn 回「exceeded the quota」触发升级，Trae 族被退避到 18:27）。
 *
 * @param {{code?: string, message?: string}} input 错误体里解析出的码与文案
 * @returns {boolean} true = 额度耗尽
 */
export function isQuotaExhausted({ code = '', message = '' } = {}) {
    const codeText = String(code || '').toLowerCase();
    for (const item of QUOTA_CODES) {
        // 上游码常带前缀（trae_plan_limit / dumate_quota_exhausted），按包含判
        if (codeText.includes(item)) {
            return true;
        }
    }
    const messageText = String(message || '').toLowerCase();
    return QUOTA_WORDS.some(word => messageText.includes(word));
}

/** route_empty 里属于「能力未声明」的文案关键词 */
export const CAPABILITY_WORDS = ['不支持工具调用', '能力未声明', '不支持图片输入', '不支持视频输入'];

/**
 * 网关「所有启用中的账号都被限制器拦下」的文案标识（503）。
 * 网关把组内账号全被限制器跳过（余额不足 / Token 周期用量超限）包成 503，
 * 不是渠道故障：同渠道别的号、别的渠道照常可用。
 */
export const GATEWAY_LIMITER_BLOCKED_MARKER = '所有启用中的账号都被限制器拦下';

/**
 * 图片能力失败的判定集合。
 * - 错误码：插件自己报的「传图失败」（豆包工作 0.1.2 实测 502）；
 * - 文案：上游明确说处理不了图片。只收明确拒绝的说法，不收「图片格式不对 / 太大」这类请求侧问题，
 *   否则会把好渠道误标成无视觉。
 * 只在请求确实带图时才生效（见 classifyFailure 的 needsImages）。
 */
export const VISION_CODES = new Set(['doubaowork_image_upload_unconfirmed']);
export const VISION_WORDS = [
    '图片上传未确认',
    '不支持图片输入',
    '不支持图片',
    '不支持此消息内容块',
    'image input is not supported',
    'does not support image',
    'image input not supported'
];

/** 插件级（整条渠道）图片失败的错误码：上传链路坏了，同渠道换个模型也一样，按整条渠道屏蔽。 */
const VISION_PROVIDER_CODES = new Set(['doubaowork_image_upload_unconfirmed']);

/**
 * 「渠道专属的请求参数 / 上下文不兼容」错误码（如豆包工作上游 710020202）：
 * 请求本身未必有错，换一个渠道可能就能接。按「换渠道重试」处理，不原样回给客户端。
 */
export const INCOMPATIBLE_CODES = new Set(['doubaowork_invalid_input']);

/**
 * 兼容文案：上游明确说当前模型不接受这组参数（错误码之外的兜底） */
export const INCOMPATIBLE_WORDS = ['不适用于当前模型', '参数不兼容'];

/**
 * 网关 / 上游明说「这个账号没这个模型」的错误码集合。
 *
 * 语义：这个号没这个模型的权限（没订阅 / 没开通这个规格档 / 被官方限制），不是号坏了。
 * 命中后同号同模型再也回不来，但同号其他模型、同渠道其他号照常。
 *
 * 以下码来自网关自己的判定（`upstream/error_policy.rs` 的 `account_model` 分支，
 * 网关命中它们时同样强制 `scope = Model`），Router 抄同一口径：
 * - doubaowork_model_restricted：豆包工作 403 + 「官方限制了当前模型的使用」；
 * - account_model_unavailable：账号没提供这个模型。**状态码不固定**——
 *   trae-cn 实测回 502 + 「当前账号未提供所选模型」，2026-12-13 之前 Router 按通用 5xx
 *   处理，于是每单都先白撞一次再换渠道，一天 41 次，把重试预算烧光；
 * - account_model_permissions_unknown / model_not_available_for_account：同义（权限未知 / 该账号无此模型）。
 *
 * 另有上游码 model_access_denied（百度搭子 403「model_access_denied. 无权访问」）：
 * 网关把它包成 code=dumate_upstream、原码只留在 message 里；同样按号 × 模型不可用处理，
 * 不锁整号、本单换号 / 换渠道重试（2026-12-16 实测：同号中午还用同一模型 200 成功，下午被拒）。
 *
 * 判据按「错误码」而不是「状态码」：这些码可能夹在 400 / 403 / 502 里出来，
 * 状态码分支各管各的只会漏。
 */
export const MODEL_RESTRICTED_CODES = new Set([
    'doubaowork_model_restricted',
    'account_model_unavailable',
    'account_model_permissions_unknown',
    'model_not_available_for_account',
    'model_access_denied'
]);

/**
 * 「号 × 模型不可用」的文案关键词（错误码之外的兜底）。
 *
 * 只收明确说「限制 / 权限 / 订阅 / 这个号没提供这个模型」的，不收泛化的「模型不可用」
 * （那句可能只是临时故障）。「当前账号未提供所选模型」是网关对 trae-cn 这类渠道的固定话术，
 * 指向账号维度（不是模型本身坏了），可以放心当判据。
 *「model_access_denied」是百度搭子的上游码：网关包成 dumate_upstream 后码只出现在 message 里，
 * 靠文案词匹配才认得出，不能只放进上面的码表。
 */
export const MODEL_RESTRICTED_WORDS = ['限制了当前模型的使用', '订阅与模型权限', '当前账号未提供所选模型', 'model_access_denied'];

/**
 * 这条错误是不是「号 × 模型不可用」。
 * 入参用解析后的 code / message，便于测试与复用。
 */
export function isModelRestricted({ code = '', message = '' } = {}) {
    if (MODEL_RESTRICTED_CODES.has(code)) {
        return true;
    }
    const text = `${code} ${message}`;
    return MODEL_RESTRICTED_WORDS.some(word => text.includes(word));
}

/** 记上下文上限的最小请求规模与安全系数见 shared/failureDurations.js（前后端同一份）。 */

/**
 * 这条错误是不是「渠道参数 / 上下文不兼容」。
 */
export function isChannelIncompatible({ code = '', message = '' } = {}) {
    if (INCOMPATIBLE_CODES.has(code)) {
        return true;
    }
    const text = `${code} ${message}`;
    return INCOMPATIBLE_WORDS.some(word => text.includes(word));
}

/**
 * 这条错误是不是「图片能力不可用」。
 * 入参用解析后的 code / message，便于测试与复用。
 */
export function isVisionFailure({ code = '', message = '' } = {}) {
    if (VISION_CODES.has(code)) {
        return true;
    }
    const text = `${code} ${message}`;
    return VISION_WORDS.some(word => text.includes(word));
}

// LobsterAI 风控码等渠道专属规则（含时长常量）见 providerFailureRules.js：
// 规则表是唯一真源，管理台与测试都按它读，别在本文件再写一份。

/**
 * 解析上游错误体（网关可能返回 JSON，也可能是纯文本）。
 *
 * 只解析 JSON：纯文本 / HTML 正文一律返回 null，由调用方按状态码兜底。
 * 不把任意文本当 message 参与关键词匹配 —— 反向代理的 HTML 错误页、上游的长段说明
 * 里可能碰巧出现「不支持工具」「封禁」这类词，照它分类会误锁号。
 *
 * `{"error":"一句话"}`（OpenAI 兼容上游常见写法）单独兜住：error 是字符串时把它当 message。
 * 原来 inner 落回顶层对象、message 取到空串，按文案认的规则（永久失效 / 繁忙 / 特性限制等）
 * 在这类错误体上整批失效。
 */
export function parseErrorBody(text) {
    if (typeof text !== 'string') {
        return null;
    }
    const trimmed = text.trim();
    if (!trimmed.startsWith('{')) {
        return null;
    }
    try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object') {
            return null;
        }
        // error 是字符串的写法：把这句话当 message（见上方说明）
        const stringError = typeof parsed.error === 'string' ? parsed.error : '';
        const inner = parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed;
        // upstream_code 是插件透传的上游业务码（如 LobsterAI 40302），
        // 字段名可能是 upstream_code / upstreamCode；数字或数字字符串都认。
        const rawUpstreamCode = inner.upstream_code ?? inner.upstreamCode;
        let upstreamCode = null;
        if (typeof rawUpstreamCode === 'number' && Number.isFinite(rawUpstreamCode)) {
            upstreamCode = rawUpstreamCode;
        } else if (typeof rawUpstreamCode === 'string' && rawUpstreamCode.trim() !== '') {
            const parsedCode = Number(rawUpstreamCode);
            if (Number.isFinite(parsedCode)) {
                upstreamCode = parsedCode;
            }
        }
        const innerMessage = typeof inner.message === 'string' ? inner.message : '';
        return {
            code: typeof inner.code === 'string' ? inner.code : '',
            // type 与 code 分开取：网关自身 401 走 type（invalid_api_key），
            // 上游渠道错误走 code（插件业务码）；两层都要，判鉴权归属时先看这两处。
            type: typeof inner.type === 'string' ? inner.type : '',
            message: innerMessage !== '' ? innerMessage : stringError,
            // 凭证作用域：gateway 输出的字段名是 credential_scope（插件协议里可能是 camelCase）。
            // provider / model 表示坏的是共享凭证，同渠道换号也会撞同一堵墙。
            credentialScope: readCredentialScope(inner),
            upstreamCode
        };
    } catch {
        return null;
    }
}

/**
 * 读取错误体里的凭证作用域（credential_scope / credentialScope）。
 * 不存在或不是字符串时返回空串，调用方按「没有作用域信息」处理。
 */
function readCredentialScope(inner) {
    if (typeof inner.credential_scope === 'string') {
        return inner.credential_scope;
    }
    if (typeof inner.credentialScope === 'string') {
        return inner.credentialScope;
    }
    return '';
}

/**
 * 这条 401 是不是「Router → 网关」自己的鉴权失败。
 *
 * 判断顺序（白名单，命中才算网关自身）：
 * - 带 credential_scope 的说明是上游 / 插件侧凭证问题，即使码不熟也不按网关处理；
 * - 错误码命中 GATEWAY_AUTH_CODES（网关 Key 失效 / 该模型没选 Key）→ 网关自身；
 * - 错误 type 命中 GATEWAY_AUTH_TYPES（网关按 type 下发同一含义）→ 网关自身；
 * - 文案就是网关那句固定话术（type 被中间层吃掉时的兜底）→ 网关自身；
 * - 其余一律按「上游账号凭证失效」处理，可以换渠道试。
 *
 * 反例（2026-12-07 OfficeAce）：插件把上游 401 包成
 * `{error:{message:"OfficeAce（华为 MaaS）返回 HTTP 401：{...APIG.1009...}"}}`，
 * 既没有 code 也没有 type。旧判据「没有业务码 = 网关自身」把它误判成网关 Key 坏，
 * 于是不重试、直接把 401 透传给客户端——一单本该换渠道接住的机会就丢了。
 */
export function isGatewayAuthFailure({ code = '', type = '', message = '', credentialScope = '' } = {}) {
    if (credentialScope) {
        return false;
    }
    if (code && GATEWAY_AUTH_CODES.has(code)) {
        return true;
    }
    if (type && GATEWAY_AUTH_TYPES.has(type)) {
        return true;
    }
    return typeof message === 'string' && message.includes(GATEWAY_AUTH_MESSAGE);
}

/**
 * 上游给的恢复时间：优先 reset_at / resetAt / resets_at，其次 retry_after_secs / retry_after / resets_in_seconds，
 * 最后看 HTTP Retry-After 响应头（秒数或 HTTP 日期）。
 * 已经是过去时间或解析不出来就返回 null（交给配置值兜底）。
 *
 * 网关在错误体里透传了上游的恢复时间、在响应头里透传 Retry-After（见其 retry_after / error_policy_evidence 实现），
 * Router 只读不重算，避免两边口径分叉。
 *
 * @param {string} text 上游错误体原文
 * @param {number} [now] 当前毫秒时间戳
 * @param {string} [retryAfterHeader] 上游 HTTP Retry-After 响应头（可空）
 */
export function upstreamRecoverAtMs(text, now = Date.now(), retryAfterHeader = '') {
    const parsed = parseErrorBody(text);
    // 恢复时间的信任上限（24 小时）：恶意 / 异常上游给个远期 reset_at 就能把号锁到公元后
    // （2026-12-06 全项目审查实锤：超大秒数与远期时间戳都被照单全收）。超过上限按
    // 「上游没给时间」处理，走配置兜底 + 抖动。
    const RECOVER_TRUST_MAX_MS = FIXED_FAILURE_SEC.resetTrustMaxSec * 1000;
    if (parsed) {
        // 绝对时间：毫秒时间戳 / 秒级时间戳 / RFC3339 字符串
        const absoluteKeys = ['reset_at', 'resetAt', 'resets_at', 'resetsAt'];
        for (const key of absoluteKeys) {
            const raw = readKey(text, key);
            if (raw === null) {
                continue;
            }
            const at = toTimestampMs(raw);
            if (at !== null && at > now && at - now <= RECOVER_TRUST_MAX_MS) {
                return at;
            }
        }
        // 相对秒数（网关把上游 retry_after 放进 error.retry_after 或 retry_after_secs）
        const relativeKeys = ['retry_after_secs', 'retryAfterSecs', 'resets_in_seconds', 'retryAfter', 'retry_after'];
        for (const key of relativeKeys) {
            const raw = readKey(text, key);
            if (raw === null) {
                continue;
            }
            const seconds = Number(raw);
            if (Number.isFinite(seconds) && seconds > 0 && seconds * 1000 <= RECOVER_TRUST_MAX_MS) {
                return now + Math.round(seconds * 1000);
            }
        }
    }
    // HTTP Retry-After 响应头：数字秒或 HTTP 日期；网关只在有 retry_after_secs 时写它，
    // 这里作为错误体键都没解析到时的兜底，同样受 24 小时信任上限与「必须晚于当前时间」约束。
    let headerText = '';
    if (retryAfterHeader !== null && retryAfterHeader !== undefined) {
        headerText = String(retryAfterHeader).trim();
    }
    if (headerText !== '') {
        if (/^\d+(?:\.\d+)?$/.test(headerText)) {
            const seconds = Number(headerText);
            if (Number.isFinite(seconds) && seconds > 0 && seconds * 1000 <= RECOVER_TRUST_MAX_MS) {
                return now + Math.round(seconds * 1000);
            }
        } else {
            const at = Date.parse(headerText);
            if (Number.isFinite(at) && at > now && at - now <= RECOVER_TRUST_MAX_MS) {
                return at;
            }
        }
    }
    return null;
}

/**
 * 从原始 JSON 文本里按 key 取值（顶层、error、detail 三层都找）。
 * 返回原始值（字符串或数字），取不到返回 null。
 */
function readKey(text, key) {
    // 网关把上游错误原文塞进 `error.message` 时，JSON 里的引号被转义成 \"，
    // 于是 `"resetAt":1798…` 在文本里长成 `\"resetAt\":1798…` —— 先把转义引号还原
    // 再匹配，两种形态都认得到（否则 6004 的恢复时刻会丢，退化成通用 429 兜底时长，
    // 整号被冷却到 reset_at 附近十几小时）。
    const normalized = String(text).replace(/\\"/g, '"');
    const pattern = new RegExp(`"${key}"\\s*:\\s*("([^"]*)"|(-?\\d+(?:\\.\\d+)?))`);
    const match = normalized.match(pattern);
    if (!match) {
        return null;
    }
    if (match[2] !== undefined) {
        return match[2];
    }
    return match[3];
}

/**
 * 时间值归一成毫秒时间戳：
 * 10 位以下按秒、13 位按毫秒，字符串按 ISO 日期解析。
 */
function toTimestampMs(raw) {
    if (typeof raw === 'number') {
        return raw < 100000000000 ? Math.round(raw * 1000) : Math.round(raw);
    }
    const text = String(raw ?? '').trim();
    if (!text) {
        return null;
    }
    if (/^\d+$/.test(text)) {
        const value = Number(text);
        if (value < 100000000000) {
            return Math.round(value * 1000);
        }
        return Math.round(value);
    }
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) {
        return parsed;
    }
    return null;
}

/**
 * 给配置兜底的冷却时长加随机抖动（只对兜底值加，上游给了精确恢复时间就不抖）。
 *
 * 目的：多个账号/渠道同时进冷却时，不要让它们在同一个瞬间一起解禁 ——
 * 同渠道多号并行正是要躲的聚类信号。
 */
export function withJitter(seconds, pct) {
    const base = Number(seconds);
    if (!Number.isFinite(base) || base <= 0) {
        return 0;
    }
    let ratio = Number(pct);
    if (!Number.isFinite(ratio) || ratio <= 0) {
        return Math.round(base);
    }
    if (ratio > 100) {
        ratio = 100;
    }
    const span = base * (ratio / 100);
    const low = base - span;
    const high = base + span;
    const result = Math.round(low + Math.random() * (high - low));
    // 抖动再大也不能把冷却抖成 0：最短 1 秒
    if (result < 1) {
        return 1;
    }
    return result;
}

/**
 * 失败分类的主入口。
 *
 * @param {object} input
 * @param {number} input.status    上游 HTTP 状态码；0 表示还没拿到响应
 * @param {string} input.bodyText  上游返回的正文（用于识别错误码与恢复时间）
 * @param {object} input.routing   当前路由配置（取冷却/退避参数）
 * @param {string} input.kind      非 HTTP 失败时的来源：'network' | 'timeout' | 'clientGone'
 * @param {string} input.provider  当前尝试的渠道 id（按渠道生效的规则要用，如 LobsterAI 40302）
 * @param {boolean} input.needsImages 本轮请求是否带图：图片能力失败只在这类请求上判定
 * @param {number} input.contextTokens 本轮上下文估算（token）：参数不兼容时用来自学上下文上限
 * @param {string} [input.retryAfterHeader] 上游 HTTP Retry-After 响应头（秒数或 HTTP 日期，可空）
 * @returns {object} 决策对象，字段见文件头
 */
export function classifyFailure({ status = 0, bodyText = '', routing = {}, kind = '', provider = '', needsImages = false, contextTokens = 0, accessId = 'agent2api', retryAfterHeader = '' }) {
    const now = Date.now();
    /**
     * 这次失败来自哪个接入：Agent2API 专属的判定（网关自身 Key 失效、route_empty、
     * 网关限制器拦下、渠道专属规则表）只对 agent2api 生效；别的接入走自己的 classifyError。
     */
    const isAgent2api = String(accessId || 'agent2api') === 'agent2api';
    const body = parseErrorBody(bodyText);
    const code = body?.code ?? '';
    const type = body?.type ?? '';
    const message = body?.message ?? '';
    const credentialScope = body?.credentialScope ?? '';
    const upstreamCode = body?.upstreamCode ?? null;
    const jitterPct = Number(routing.accountCooldownJitterPct ?? 20);
    const minSec = Number(routing.accountCooldownMinSec ?? ROUTING_DURATION_DEFAULTS.accountCooldownMinSec);

    /** 兜底冷却时长：先保下限，再加抖动（上游精确值不走这里）。 */
    function fallbackCooldown(seconds) {
        let value = Number(seconds);
        if (!Number.isFinite(value) || value <= 0) {
            value = minSec;
        }
        if (value < minSec) {
            value = minSec;
        }
        const jittered = withJitter(value, jitterPct);
        // 抖动可能把值抖到下限以下，再兜一次
        if (jittered < minSec) {
            return minSec;
        }
        return jittered;
    }

    /** 上游给了精确恢复时间（错误体或 Retry-After 响应头）就用它，否则用配置兜底 + 抖动。 */
    function cooldownSeconds(seconds) {
        const recoverAt = upstreamRecoverAtMs(bodyText, now, retryAfterHeader);
        if (recoverAt !== null) {
            return Math.max(minSec, Math.ceil((recoverAt - now) / 1000));
        }
        return fallbackCooldown(seconds);
    }

    // 连接层失败：没拿到响应
    if (kind === 'network') {
        return decision({
            kind: 'network',
            retryable: true,
            channelBackoffSec: Number(routing.channelBackoffSec ?? ROUTING_DURATION_DEFAULTS.channelBackoffSec)
        });
    }
    if (kind === 'timeout') {
        return decision({
            kind: 'timeout',
            retryable: true,
            channelBackoffSec: Number(routing.slowChannelBackoffSec ?? ROUTING_DURATION_DEFAULTS.slowChannelBackoffSec),
            accountCooldownSec: fallbackCooldown(Number(routing.slowAccountCooldownSec ?? ROUTING_DURATION_DEFAULTS.slowAccountCooldownSec))
        });
    }
    if (kind === 'clientGone') {
        return decision({ kind: 'clientGone', retryable: false });
    }

    // 渠道专属规则：先于通用分类匹配（LobsterAI 40301 额度 / 40302 风控 / 裸 400 拒收、loomy 上游 4xx、tabbit 工具预算、trae 传输失败、codearts 请求体上限 / 内容审核拒答 / 积分耗尽 / 裸 400 无业务码）。
    // 命中即返回，后续通用分支不再参与；规则表见 providerFailureRules.js。
    const providerRule = matchProviderRule({ provider, status, code, message, upstreamCode, accessId });
    if (providerRule) {
        const input = { ...providerRule.decision };
        // 大请求撞上「工具 / 输入预算」这类容量问题：顺手记一条该条目的上下文上限，
        // 后续同样大的请求直接绕开该条目（小请求照常用）。口径与通用不兼容分支一致。
        if (input.learnContextCap) {
            delete input.learnContextCap;
            const largeRequest = Number(contextTokens) >= CONTEXT_CAP_MIN_TOKENS;
            if (largeRequest) {
                input.contextCapTokens = Math.floor(Number(contextTokens) * CONTEXT_CAP_SAFETY);
                input.contextCapSec = Number(routing.contextCapSec ?? ROUTING_DURATION_DEFAULTS.contextCapSec);
            }
        }
        // 「只排除该号 × 该模型，时长跟着上游恢复时刻走」（WorkBuddy 6004 模型级限流）：
        // 采信 reset_at（24 小时信任上限由 upstreamRecoverAtMs 卡住），保 60 秒下限；
        // 上游没给恢复时刻就按通用 429 兜底冷却（accountCooldownSec + 抖动），同样只落
        // 在「号 × 模型」上，不牵连整号 / 同出口兄弟号 / 整条渠道。
        if (input.accountModelExcludeFromReset === true) {
            delete input.accountModelExcludeFromReset;
            const fallbackSec = Number(routing.accountCooldownSec ?? ROUTING_DURATION_DEFAULTS.accountCooldownSec);
            input.accountModelExcludeSec = Math.max(FIXED_FAILURE_SEC.upstreamRecoverMinSec, cooldownSeconds(fallbackSec));
        }
        return decision(input);
    }

    // 图片能力失败（只对带图请求生效）：渠道 / 插件处理不了图片，不是号坏了。
    // 不冷却账号、不退避渠道，只屏蔽该渠道的图片能力一段时间，本单换渠道继续。
    // 插件级错误码按整条渠道屏蔽（同渠道换模型也一样）；上游明确说模型不支持图片的按条目屏蔽。
    if (needsImages && isVisionFailure({ code, message })) {
        return decision({
            kind: 'visionUnsupported',
            retryable: true,
            punishChannel: false,
            visionBlockSec: Number(routing.visionBlockSec ?? ROUTING_DURATION_DEFAULTS.visionBlockSec),
            visionScope: VISION_PROVIDER_CODES.has(code) ? 'provider' : 'model'
        });
    }

    // 渠道专属的参数 / 上下文不兼容（如豆包工作 710020202、tabbit 工具声明超预算、codearts 10MiB）：
    // 请求本身未必有错，换渠道可能就能接。本单继续换渠道，不冷却账号、不退避渠道，
    // 也不加失败换号锁（punishChannel: false——坏的是「这一单的载荷」不是渠道，加锁会让整条渠道
    // 10 分钟不可换号，纯属误伤）；proxy 顺手把该「渠道 × 模型」条目记进本单排除，同一单不再重撞同一条目。
    // 大请求顺手记一条上下文上限（失败估算 × 0.8）：后续同样大的请求直接绕开这个条目，
    // 小请求照常用它。
    if (isChannelIncompatible({ code, message })) {
        const largeRequest = Number(contextTokens) >= CONTEXT_CAP_MIN_TOKENS;
        return decision({
            kind: 'channelIncompatible',
            retryable: true,
            punishChannel: false,
            contextCapTokens: largeRequest ? Math.floor(Number(contextTokens) * CONTEXT_CAP_SAFETY) : null,
            contextCapSec: largeRequest ? Number(routing.contextCapSec ?? ROUTING_DURATION_DEFAULTS.contextCapSec) : null
        });
    }

    if (status === 429) {
        const configured = Number(routing.accountCooldownSec ?? ROUTING_DURATION_DEFAULTS.accountCooldownSec);
        // 429 里的额度耗尽（没积分 / 套餐额度用尽）：不是风控限流，不能按升级规则锁号 + 退避渠道。
        // 只冷却这个号：上游给了恢复时间（reset_at / retry_after / Retry-After 头）就采信并保 60 秒下限，
        // 没给才按配置值兜底 + 抖动；不加失败换号锁，本单换号 / 换渠道重试。
        // kind 用 quota 而不是 rateLimit：proxy 的 429 升级只认 rateLimit（proxy.js 的 noteRateLimit），
        // 所以这里不用改 proxy，额度 429 也不会被计进「窗口内第 N 次限流」。
        if (isQuotaExhausted({ code, message })) {
            const quotaSec = Math.max(cooldownSeconds(configured), FIXED_FAILURE_SEC.upstreamRecoverMinSec);
            let quotaText = `${quotaSec} 秒`;
            if (quotaSec >= 60) {
                quotaText = `${Math.round(quotaSec / 60)} 分钟`;
            }
            return decision({
                kind: 'quota',
                retryable: true,
                accountCooldownSec: quotaSec,
                channelBackoffSec: null,
                punishChannel: false,
                reason: `429 额度耗尽（非风控：该号冷却 ${quotaText}，不加失败换号锁，本单换号 / 换渠道重试）`
            });
        }
        // 上游给了可信恢复时间就直接采信（保 60 秒下限），没给走兜底值 + 抖动。
        //
        // 旧口径是「上游时间不短于配置值才采用」，本意是防网关兜底的 60 秒（errorPolicy.timeSource=fallback），
        // 实际把上游原生给的精确时间也一起丢了：2026-12-15 七天流水统计，带 reset_at 的 429 里 90%
        // 上游说等 60~600 秒（dumate / trae / loomy 中位 60 秒、codearts 20 秒），全被白罚成 30 分钟，
        // 重试平白晚 25 分钟接上。
        //
        // 新口径：reset_at 是上游原生的恢复时刻（可信任上限 24 小时已在 upstreamRecoverAtMs 卡住），
        // 采信它只保 60 秒下限 —— 网关兜底恰好也是 60 秒，上游真时间几乎不会短于它；
        // 采信值短于 60 秒的（极少数）按 60 秒歇。撞了也就是再记一次 429，1 小时窗口内满 2 次
        // 仍会走升级锁号兜底，损失可控。
        const upstreamSec = cooldownSeconds(configured);
        const seconds = Math.max(upstreamSec, FIXED_FAILURE_SEC.upstreamRecoverMinSec);
        return decision({
            kind: 'rateLimit',
            retryable: true,
            accountCooldownSec: seconds
        });
    }

    // 402（余额 / 积分耗尽）：只冷却该号，不加失败换号锁、不退避渠道（额度是号的问题，同渠道别的号还有钱）。
    // 上游给了恢复时间就直接采用（reset_at / retry_after / Retry-After 头，保 60 秒下限，不抖动），
    // 没给走兜底值（抖动 + 下限）。不冷却的话对账间隙内 Router 会反复选中空号白费重试。
    if (status === 402) {
        let configured = ROUTING_DURATION_DEFAULTS.accountCooldownSec;
        if (routing.accountCooldownSec !== undefined && routing.accountCooldownSec !== null) {
            configured = Number(routing.accountCooldownSec);
        }
        return decision({
            kind: 'quota',
            retryable: true,
            accountCooldownSec: Math.max(cooldownSeconds(configured), FIXED_FAILURE_SEC.upstreamRecoverMinSec),
            channelBackoffSec: null,
            punishChannel: false,
            reason: '402 额度耗尽（只冷却该号、不加失败换号锁，本单换号 / 换渠道重试）'
        });
    }

    if (status === 401) {
        // 网关自己的 Key 坏了：换哪个上游号都是同一个 401，不重试、原样回客户端。
        // 账号锁保持原口径（这个号没接住这次请求），但不去烧其他号。
        // 只对 Agent2API 成立：别的接入的 401 是它自己的 key / 账号凭证，交给它的 classifyError。
        if (isAgent2api && isGatewayAuthFailure({ code, type, message, credentialScope })) {
            return decision({
                kind: 'auth',
                retryable: false,
                accountCooldownSec: fallbackCooldown(Number(routing.accountHardBlockSec ?? ROUTING_DURATION_DEFAULTS.accountHardBlockSec)),
                passthrough: true
            });
        }
        // 上游 / 插件侧 401：该号凭证失效，本单换渠道重试（失败换号锁由 applyFailureDecision 加）。
        // 共享凭证（credential_scope=provider/model）坏了时，同渠道换号也会撞同一堵墙：
        // 顺手排除该「渠道 × 模型」条目，后续请求不再白烧同渠道其他号。
        const authBlockSec = fallbackCooldown(Number(routing.accountHardBlockSec ?? ROUTING_DURATION_DEFAULTS.accountHardBlockSec));
        const sharedCredential = credentialScope === 'provider' || credentialScope === 'model';
        return decision({
            kind: 'auth',
            retryable: true,
            accountCooldownSec: authBlockSec,
            modelExcludeSec: sharedCredential ? authBlockSec : null
        });
    }

    // 号 × 模型不可用（这个号没这个模型的权限 / 没开通这个规格档 / 被官方限制）：
    // 不是号坏了，只让这个号在这个模型上歇着，同号其他模型、同渠道其他号照常；
    // 本单换渠道重试。
    //
    // **按错误码判、不按状态码判**：同一个码会夹在不同状态码里出来 ——
    // 豆包工作回 403、trae-cn 回 502（「当前账号未提供所选模型」）、网关本机前置判定回 400。
    // 原来这条只在 `status === 403` 分支里，trae-cn 的 502 就落进了通用 5xx：
    // 每单都先白撞一次失效模型、罚渠道退避，再换渠道重试，一天 41 次把重试预算烧光
    // （2026-12-13 实测，客户端表现为「撞到失效模型就卡住不重试」）。
    // 位置放在 401 / 402 / 429 之后：那三类的凭证 / 限流语义优先，不受这里影响。
    if (isModelRestricted({ code, message })) {
        const excludeSec = Number(routing.accountModelExcludeSec ?? ROUTING_DURATION_DEFAULTS.accountModelExcludeSec);
        return decision({
            kind: 'modelRestricted',
            retryable: true,
            accountModelExcludeSec: excludeSec,
            reason: `号×模型不可用（该号不用此模型 ${Math.round(excludeSec / 3600)} 小时，本单换渠道重试）`
        });
    }

    // 403 / 400 额度兜底：部分上游不用 429 / 402，而把「积分 / 额度耗尽」塞进 403 或 400。
    // 放在 providerRule / 号×模型不可用之后、通用 403 凭证失效与 400 纯客户端错误之前：
    // 更具体的规则优先认领；没被认领但命中额度码 / 额度文案的按额度耗尽处置（只冷却该号、
    // 不加失败换号锁、不退避渠道、不计 429 升级），冷却时长与 429 额度同口径。
    if ((status === 403 || status === 400) && isQuotaExhausted({ code, message })) {
        let configured = ROUTING_DURATION_DEFAULTS.accountCooldownSec;
        if (routing.accountCooldownSec !== undefined && routing.accountCooldownSec !== null) {
            configured = Number(routing.accountCooldownSec);
        }
        const quotaSec = Math.max(cooldownSeconds(configured), FIXED_FAILURE_SEC.upstreamRecoverMinSec);
        let quotaText = `${quotaSec} 秒`;
        if (quotaSec >= 60) {
            quotaText = `${Math.round(quotaSec / 60)} 分钟`;
        }
        return decision({
            kind: 'quota',
            retryable: true,
            accountCooldownSec: quotaSec,
            channelBackoffSec: null,
            punishChannel: false,
            reason: `${status} 额度耗尽（非凭证失效 / 非参数错误：该号冷却 ${quotaText}，不加失败换号锁，本单换号 / 换渠道重试）`
        });
    }

    if (status === 403) {
        const text = `${code} ${message}`;
        // 号 × 模型不可用已在状态码分支之前判过（它可能夹在 400 / 403 / 502 里出来），这里不再重复。
        // 区域限制：上游明说这个模型在这个地区不给用。不是号坏了（同渠道换号出口地区一样），
        // 换渠道通常能接，所以不锁号、本单换渠道重试，并把这个「渠道 × 模型」条目排除一段时间，
        // 后续请求不再反复撞同一堵墙。
        if (REGION_CODES.has(code) || REGION_WORDS.some(word => text.toLowerCase().includes(word))) {
            const regionSec = Number(routing.regionBlockSec ?? ROUTING_DURATION_DEFAULTS.regionBlockSec);
            return decision({
                kind: 'regionBlocked',
                retryable: true,
                punishChannel: false,
                modelExcludeSec: regionSec,
                reason: `403 区域限制（该条目排除 ${Math.round(regionSec / 3600)} 小时，本单换渠道重试）`
            });
        }
        if (PERMANENT_CODES.has(code) || PERMANENT_WORDS.some(word => text.includes(word))) {
            return decision({
                kind: 'permanent',
                retryable: false,
                accountCooldownSec: fallbackCooldown(Number(routing.permanentBlockSec ?? ROUTING_DURATION_DEFAULTS.permanentBlockSec)),
                passthrough: true
            });
        }
        // 特性限制：该号接不了这一单（带工具的请求），别的渠道可能接得住。
        // 打工具标记让后续带工具的请求跳过它，本单换渠道重试 —— 标记已生效，
        // 重试不会再选中同号；失败换号锁由 applyFailureDecision 加。
        if (FEATURE_CODES.has(code) || FEATURE_WORDS.some(word => text.includes(word))) {
            return decision({
                kind: 'feature',
                retryable: true,
                featureBlock: 'tools',
                featureBlockSec: Number(routing.featureBlockSec ?? ROUTING_DURATION_DEFAULTS.featureBlockSec)
            });
        }
        // 上游临时繁忙 / 高峰限流：不是凭证问题，换号或换渠道可能立刻成功。
        // 按账号软冷却处理并允许本单重试，不把整号按凭证失效长锁。
        // 英文文案按小写比较（上游大小写不固定，如「Currently Overloaded」）。
        const busyText = text.toLowerCase();
        if (BUSY_WORDS.some(word => busyText.includes(word.toLowerCase()))) {
            const configured = Number(routing.accountCooldownSec ?? ROUTING_DURATION_DEFAULTS.accountCooldownSec);
            const upstreamSec = cooldownSeconds(configured);
            return decision({
                kind: 'upstreamBusy',
                retryable: true,
                accountCooldownSec: upstreamSec >= configured ? upstreamSec : fallbackCooldown(configured)
            });
        }
        return decision({
            kind: 'auth',
            retryable: false,
            accountCooldownSec: fallbackCooldown(Number(routing.accountHardBlockSec ?? ROUTING_DURATION_DEFAULTS.accountHardBlockSec)),
            passthrough: true
        });
    }

    // 网关把「组内没有可用成员」包装成 503 + route_empty（Agent2API 网关的说法）
    if (isAgent2api && status === 503 && code === 'route_empty') {
        const capability = CAPABILITY_WORDS.some(word => message.includes(word));
        if (capability) {
            return decision({
                kind: 'routeEmptyCapability',
                retryable: false,
                modelExcludeSec: Number(routing.routeEmptyRetrySec ?? ROUTING_DURATION_DEFAULTS.routeEmptyRetrySec),
                capabilityUnknown: true,
                passthrough: true
            });
        }
        return decision({
            kind: 'routeEmptyOther',
            retryable: true,
            modelExcludeSec: Number(routing.routeEmptyRetrySec ?? ROUTING_DURATION_DEFAULTS.routeEmptyRetrySec)
        });
    }

    // 网关限制器把组内账号全拦下（余额不足 / Token 周期用量超限）：503 且文案点名限制器。
    // 这不是渠道故障：不锁号、不退避整条渠道、不排除条目、不加失败换号锁（punishChannel = false），
    // 但由 proxy.applyFailureDecision 加至少 1 小时换号锁（`02-16`），本单换渠道重试。余额耗尽的号
    // 本侧已有余额闸先挡，这里兜住 Token 限额与读数过期放行的漏网情况。整包文本一起认，错误体形状变了也拦得住。
    // 只对 Agent2API 成立（网关限制器是它的机制）。
    if (isAgent2api && status === 503 && (message.includes(GATEWAY_LIMITER_BLOCKED_MARKER)
        || String(bodyText ?? '').includes(GATEWAY_LIMITER_BLOCKED_MARKER))) {
        return decision({
            kind: 'gatewayLimiterBlocked',
            retryable: true,
            punishChannel: false,
            reason: '网关限制器拦下组内账号（余额不足 / Token 限额）：不锁号、不退避渠道、不加失败换号锁，换号锁至少 1 小时，本单换渠道重试'
        });
    }

    if (status === 400 || status === 404 || status === 413 || status === 422) {
        return decision({
            kind: status === 404 ? 'notFound' : 'badRequest',
            retryable: false,
            passthrough: true
        });
    }

    if (status >= 500) {
        return decision({
            kind: 'serverError',
            retryable: true,
            channelBackoffSec: Number(routing.channelBackoffSec ?? ROUTING_DURATION_DEFAULTS.channelBackoffSec),
            passthrough: true
        });
    }

    return decision({
        kind: 'unknown',
        retryable: true,
        channelBackoffSec: Number(routing.channelBackoffSec ?? ROUTING_DURATION_DEFAULTS.channelBackoffSec)
    });
}

/**
 * 决策对象归一化：缺省值写全，调用方不用到处判 undefined。
 */
function decision(input) {
    return {
        kind: input.kind ?? 'unknown',
        retryable: input.retryable === true,
        accountCooldownSec: input.accountCooldownSec ?? null,
        channelBackoffSec: input.channelBackoffSec ?? null,
        featureBlock: input.featureBlock ?? null,
        featureBlockSec: input.featureBlockSec ?? 0,
        modelExcludeSec: input.modelExcludeSec ?? null,
        accountModelExcludeSec: input.accountModelExcludeSec ?? null,
        visionBlockSec: input.visionBlockSec ?? null,
        visionScope: input.visionScope ?? null,
        contextCapTokens: input.contextCapTokens ?? null,
        contextCapSec: input.contextCapSec ?? null,
        capabilityUnknown: input.capabilityUnknown === true,
        passthrough: input.passthrough === true,
        /**
         * 是否罚渠道（加失败换号锁）：显式声明，不再由「有惩罚字段」推断（2026-12-06）。
         * 规则表里「不锁号 / 不退避渠道，只排除条目」的分支（内容审核拒答 / 图片上传失败 /
         * 区域限制 / 40301 额度）原推断会把它们也锁渠道 10 分钟——活跃号往往正是刚被
         * 排除的那个号，等于整条渠道不可用。没声明的分支按旧口径推断（failLock 字段缺省 = 推断）。
         */
        punishChannel: typeof input.punishChannel === 'boolean' ? input.punishChannel : null,
        // 渠道规则自带的人话原因（写进锁 / 排除记录，管理台直接展示）；空串表示按 kind 生成
        reason: typeof input.reason === 'string' ? input.reason : ''
    };
}

/**
 * 重试预算：滑动窗口里「重试数 ≤ max(3, 总请求数 × 比例)」才允许再试。
 *
 * 依据 Envoy RetryBudget（默认 20%，最少 3 个并发重试）与 Google SRE 的客户端级重试预算：
 * 上游整体抖动时，每个请求都重试 3 次会让负载放大 3 倍，反而把上游压死。
 *
 * @param {object} options
 * @param {number} options.ratio    重试占比上限（0–1）
 * @param {number} options.windowMs 统计窗口
 * @param {number} options.minRetries 最少允许的重试数（窗口内）
 */
export function createRetryBudget({ ratio = 0.2, windowMs = ROUTING_DURATION_DEFAULTS.retryBudgetWindowSec * 1000, minRetries = 3, readParams = null } = {}) {
    /** 窗口内的事件：{ at, retry } */
    let events = [];

    /**
     * 现读参数（2026-12-06 起）：给了 readParams 就每次现读（配置保存热生效），
     * 没给用构造时的静态值（单测与旧调用方行为不变）。原来只在启动时读一次，
     * 管理台把 ratio 改成 0 想紧急停重试时运行中的预算器不认账。
     */
    function params() {
        if (typeof readParams === 'function') {
            const live = readParams() ?? {};
            return {
                ratio: Number.isFinite(Number(live.ratio)) ? Number(live.ratio) : ratio,
                windowMs: Number.isFinite(Number(live.windowMs)) && Number(live.windowMs) > 0 ? Number(live.windowMs) : windowMs
            };
        }
        return { ratio, windowMs };
    }

    /**
     * 比例兜到 0–1：超 1 按 1（不放大预算）；负数 / 非数字按 0（停止重试）。
     * 负数宁可当「紧急停重试」处理也不回落到缺省值 —— 配置事故时少重试比多打上游安全。
     */
    function safeRatio(value) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0) {
            return 0;
        }
        if (parsed > 1) {
            return 1;
        }
        return parsed;
    }

    /** 丢掉窗口外的事件。 */
    function prune(now) {
        const start = now - params().windowMs;
        let index = 0;
        while (index < events.length && events[index].at < start) {
            index += 1;
        }
        if (index > 0) {
            events = events.slice(index);
        }
    }

    /** 记一次请求（retry=true 表示这次是重试）。 */
    function record(retry, now = Date.now()) {
        prune(now);
        events.push({ at: now, retry: retry === true });
    }

    /**
     * 现在还能不能再重试：窗口内重试数 < max(最少重试数, 总请求数 × 比例)。
     *
     * 比例为 0 表示「完全停重试」（管理台的紧急开关）：直接拦，不保底最少 3 次 ——
     * 原来无脑 max(minRetries, …)，把 ratio=0 顶回 3，管理员想立刻止血时运行中的
     * 预算器不认账（readParams 只改了配置，allowed 这边还留着保底）。
     */
    function allowed(now = Date.now()) {
        prune(now);
        let total = 0;
        let retries = 0;
        for (const event of events) {
            total += 1;
            if (event.retry) {
                retries += 1;
            }
        }
        const ratio = safeRatio(params().ratio);
        if (ratio === 0) {
            return false;
        }
        const budget = Math.max(minRetries, Math.floor(total * ratio));
        return retries < budget;
    }

    return { record, allowed };
}
