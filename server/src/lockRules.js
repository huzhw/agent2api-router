/**
 * 上锁规则目录：把「什么情况会锁谁、锁多久、哪个参数能改」整理成管理台可展示的规则表。
 *
 * 为什么由后端生成而不是前端写死：
 * - 冷却 / 退避时长全在 config.routing（管理台「运行参数」可改），前端硬编码一份必然与实际配置漂移；
 * - 403 永久失效 / 特性限制 / 能力未声明这几组关键词在 failurePolicy.js，
 *   这里直接 import 同一份常量，规则文案与分类实现就不会各写一套。
 *
 * 两组：
 * - penalty：惩罚型锁（有期限，到期自动解冻，页面「当前生效的锁」展示的就是这些）；
 * - gate   ：资格门（号缺条件就用不了，多数没有期限，要人处理或网关自己恢复）。
 */

import {
    PERMANENT_CODES,
    PERMANENT_WORDS,
    FEATURE_CODES,
    FEATURE_WORDS,
    BUSY_WORDS,
    OVERLOAD_WORDS,
    REGION_CODES,
    REGION_WORDS,
    CAPABILITY_WORDS,
    MODEL_RESTRICTED_CODES,
    MODEL_RESTRICTED_WORDS,
    GATEWAY_LIMITER_BLOCKED_MARKER
} from './failurePolicy.js';
import {
    LOBSTERAI_RISK_CODE,
    LOBSTERAI_CREDIT_CODE,
    LOBSTERAI_REJECT_MESSAGE,
    LOOMY_BAD_STATUSES,
    LOOMY_UPSTREAM_TIMEOUT_WORD,
    TABBIT_BAD_STATUSES,
    TRAE_TRANSPORT_STATUSES,
    TRAE_ACCESS_REJECTED_WORD,
    TRAE_ACCESS_REJECTED_CODE_WORD,
    TRAE_REASONING_LOOP_WORD,
    TRAE_EMPTY_TURN_WORDS,
    CODEARTS_INVALID_INPUT_CODE,
    CODEARTS_CONTENT_REFUSE_MARKER,
    CODEARTS_CONTENT_BLOCKED_CODE,
    CODEARTS_CREDIT_EXHAUSTED_MARKER,
    CODEARTS_BARE_400_MESSAGE,
    RACCOON_CREDIT_CODE,
    RACCOON_CREDIT_WORD,
    MEOO_PROJECT_INVALID_WORD,
    MEOO_NO_PROJECT_AK_WORD,
    QWENWORK_REFUSED_CODE,
    AMD_MODEL_CAPACITY_WORD,
    AMD_MODEL_CAPACITY_CODE,
    OFFICEACE_AUTH_INVALID_MARKER,
    OFFICEACE_AUTH_INVALID_WORDS,
    OFFICEACE_MAAS_NOT_LINKED_CODE,
    OFFICEACE_MAAS_NOT_LINKED_WORD,
    ZCODE2API_MODEL_EXCLUDE_SEC,
    ZCODE2API_AUTH_LOCK_SEC,
    ACCESS_WILDCARD,
    ACCESS_AGENT2API,
    ACCESS_ZCODE2API,
    ACCESS_MAGPIE
} from './providerFailureRules.js';
import { FIXED_FAILURE_SEC, ROUTING_DURATION_DEFAULTS, EXTERNAL_INFLIGHT_POLICY } from '../../shared/failureDurations.js';
import { ENTRY_FUSE_POLICY } from '../../shared/failureDurations.js';
import { MINIMAX_CREDIT_CODE, MINIMAX_CREDIT_WORD, MINIMAX_PLAN_MODEL_WORD, MINIMAX_PLAN_MODEL_WORD2, MODELSCOPE_VISION_TIMEOUT_WORD, MODELSCOPE_NO_PROVIDER_WORD } from './providerFailureRules.js';
import { EXTERNAL_INFLIGHT_TARGETS, PANEL_INFLIGHT_CODE } from '../../shared/externalInflight.js';
import { BLOCK_REASONS, REJECT_REASONS } from '../../shared/switchReasons.js';
import { DEFAULTS } from './config.js';

/**
 * 秒数转人话：86400 → 「1 天（86400 秒）」。
 * 同时给秒值，方便对着配置项核对。
 */
function asDuration(seconds) {
    const value = Math.max(0, Math.round(Number(seconds) || 0));
    let human = `${value} 秒`;
    if (value > 0 && value % 86400 === 0) {
        human = `${value / 86400} 天`;
    } else if (value > 0 && value % 3600 === 0) {
        human = `${value / 3600} 小时`;
    } else if (value >= 60) {
        human = `${Math.round((value / 60) * 10) / 10} 分钟`;
    }
    if (human === `${value} 秒`) {
        return human;
    }
    return `${human}（${value} 秒）`;
}

/** 取数值参数：非法或缺失时用默认值（与 failurePolicy 的兜底口径保持一致）。 */
function num(value, fallback) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
        return fallback;
    }
    return parsed;
}

/** 关键词集合 → 「a / b / c」文案。 */
function words(list) {
    return Array.from(list).join(' / ');
}

/**
 * 这条规则要不要出给当前接入：
 * - 通配规则（access = '*'）对所有接入都出；
 * - 专属规则只对同名接入出（access === accessId）。
 * 接入专属永远优先于通配的语义在「出规则」这一层不冲突 —— 页面按接入看的是同一接入的全部规则。
 *
 * @param {object} rule 规则对象（带 access 字段）
 * @param {string} wantAccess 当前接入 id
 * @returns {boolean} 是否出给该接入
 */
function ruleAppliesTo(rule, wantAccess) {
    const ruleAccess = String(rule.access ?? ACCESS_WILDCARD);
    if (ruleAccess === ACCESS_WILDCARD) {
        return true;
    }
    return ruleAccess === String(wantAccess);
}

/**
 * 惩罚型锁：失败策略写进来的有期限状态。
 * 现行值全部现读 routing，页面刷新即反映最新配置。
 *
 * 按接入出（2026-12-08 起）：每条规则带 access 字段 ——
 * - ACCESS_WILDCARD（'*'）：通用 HTTP 分级，所有接入都出；
 * - ACCESS_AGENT2API：Agent2API 网关自己的机制（网关自身 Key 失效、503 route_empty、
 *   网关限制器拦下、单号组缺失、外部并发闸、各家渠道专属规则），只对它出；
 * - ACCESS_ZCODE2API：zcode2api 自己的两条（模型不可用 / key 被拒），只对它出。
 * 不传 accessId 时按 agent2api 出，与旧行为一致。
 *
 * @param {object} routing 现行路由配置
 * @param {string} accessId 接入 id（缺省 agent2api）
 * @returns {object[]} 过滤后的惩罚型锁规则
 */
function buildPenaltyRules(routing, accessId = ACCESS_AGENT2API) {
    const wantAccess = String(accessId || ACCESS_AGENT2API);
    const accountCooldownSec = num(routing.accountCooldownSec, ROUTING_DURATION_DEFAULTS.accountCooldownSec);
    // 锁号作用域（参数页 lockScope）：account = 只锁该号；channelEgress = 429 限流时锁「渠道 + 出口」
    const lockScope = String(routing.lockScope ?? 'account') === 'channelEgress' ? 'channelEgress' : 'account';
    const jitterPct = num(routing.accountCooldownJitterPct, 20);
    const minSec = num(routing.accountCooldownMinSec, ROUTING_DURATION_DEFAULTS.accountCooldownMinSec);
    const hardBlockSec = num(routing.accountHardBlockSec, ROUTING_DURATION_DEFAULTS.accountHardBlockSec);
    const permanentBlockSec = num(routing.permanentBlockSec, ROUTING_DURATION_DEFAULTS.permanentBlockSec);
    const featureBlockSec = num(routing.featureBlockSec, ROUTING_DURATION_DEFAULTS.featureBlockSec);
    const escalateCount = num(routing.rateLimitEscalateCount, DEFAULTS.routing.rateLimitEscalateCount);
    const escalateAccounts = num(routing.rateLimitEscalateAccounts, DEFAULTS.routing.rateLimitEscalateAccounts);
    const escalateSameAccountCount = num(routing.rateLimitEscalateSameAccountCount, DEFAULTS.routing.rateLimitEscalateSameAccountCount);
    const escalateWindowSec = num(routing.rateLimitEscalateWindowSec, ROUTING_DURATION_DEFAULTS.rateLimitEscalateWindowSec);
    const escalateBlockSec = num(routing.rateLimitEscalateBlockSec, ROUTING_DURATION_DEFAULTS.rateLimitEscalateBlockSec);
    const escalateChannelSec = num(routing.rateLimitEscalateChannelBackoffSec, ROUTING_DURATION_DEFAULTS.rateLimitEscalateChannelBackoffSec);
    const routeEmptyRetrySec = num(routing.routeEmptyRetrySec, ROUTING_DURATION_DEFAULTS.routeEmptyRetrySec);
    const regionBlockSec = num(routing.regionBlockSec, ROUTING_DURATION_DEFAULTS.regionBlockSec);
    const accountModelExcludeSec = num(routing.accountModelExcludeSec, ROUTING_DURATION_DEFAULTS.accountModelExcludeSec);
    const channelBackoffSec = num(routing.channelBackoffSec, ROUTING_DURATION_DEFAULTS.channelBackoffSec);
    const slowChannelBackoffSec = num(routing.slowChannelBackoffSec, ROUTING_DURATION_DEFAULTS.slowChannelBackoffSec);
    const slowAccountCooldownSec = num(routing.slowAccountCooldownSec, ROUTING_DURATION_DEFAULTS.slowAccountCooldownSec);
    const slowFirstByteSec = num(routing.slowFirstByteSec, ROUTING_DURATION_DEFAULTS.slowFirstByteSec);
    const switchLockSec = num(routing.switchLockSec, ROUTING_DURATION_DEFAULTS.switchLockSec);
    const switchLockRefreshWithinSec = num(routing.switchLockRefreshWithinSec, ROUTING_DURATION_DEFAULTS.switchLockRefreshWithinSec);
    const switchLockRefreshToSec = num(routing.switchLockRefreshToSec, ROUTING_DURATION_DEFAULTS.switchLockRefreshToSec);
    const callFailSwitchLockSec = num(routing.callFailSwitchLockSec, ROUTING_DURATION_DEFAULTS.callFailSwitchLockSec);
    // 外部并发闸的归属接入：跟闸目标（shared/externalInflight.js 的 target.access）走，别写死
    // Agent2API —— 过渡期的自定义提供商渠道已从网关删除，现在唯一的闸目标是 workbuddy 接入
    // 的池入口渠道 wbhub；写死会让规则页把这条挂到永远不会命中它的接入下。
    // 目标跨多个接入时按通配出（每家接入的规则页都能看到这条通用说明）。
    const inflightAccesses = [...new Set(EXTERNAL_INFLIGHT_TARGETS.map(target => String(target.access ?? ACCESS_AGENT2API)))];
    const inflightAccess = inflightAccesses.length === 1 ? inflightAccesses[0] : ACCESS_WILDCARD;

    // accountCooldown 行的作用域与动作文案：按 lockScope 显式分支拼装，不写三元
    let accountCooldownScope = '账号';
    let accountCooldownAction = '冷却该号并换号重试，到期自动解冻；额度耗尽类只冷却该号，不加失败换号锁、不退避渠道、不计 429 升级';
    let accountCooldownScopeLabel = '账号';
    if (lockScope === 'channelEgress') {
        accountCooldownScope = '账号；429 真限流时锁「渠道 + 出口」（同出口的号一起歇）';
        accountCooldownAction = '429 真限流：同渠道同出口的号一起冷却，同渠道别的出口照常接单；额度耗尽 / 凭证类仍只锁该号。到期自动解冻';
        accountCooldownScopeLabel = '渠道 + 出口（429 真限流）';
    }

    return [
        {
            key: 'accountCooldown',
            access: ACCESS_WILDCARD,
            label: '账号冷却（限流 / 配额）',
            trigger: '上游 429 真限流；429 / 402 / 403 / 400 额度耗尽（余额 / 积分 / 配额用尽）',
            scope: accountCooldownScope,
            action: accountCooldownAction,
            // 上游带可信恢复时间（reset_at / retry_after / HTTP Retry-After 头，24h 信任上限内）就按它冷却、
            // 只保 upstreamRecoverMinSec 下限（不抖动）；没带时间才按兜底值 + 抖动。
            current: `兜底 ${asDuration(accountCooldownSec)}，加 ±${jitterPct}% 抖动、不低于 ${asDuration(minSec)}；`
                + `上游给了可信恢复时间（reset_at / retry_after / Retry-After 响应头）就按它冷却（保 ${asDuration(FIXED_FAILURE_SEC.upstreamRecoverMinSec)} 下限，不抖动），没给时间才按兜底值；`
                + `锁号作用域 ${accountCooldownScopeLabel}（参数页 lockScope）`,
            params: ['accountCooldownSec', 'accountCooldownJitterPct', 'accountCooldownMinSec', 'lockScope'],
            source: 'failurePolicy.js · rateLimit / quota'
        },
        {
            key: 'upstreamBusy',
            access: ACCESS_WILDCARD,
            label: '账号冷却（上游繁忙 / 高峰限流）',
            trigger: `403 且文案含「${BUSY_WORDS.join(' / ')}」`,
            scope: '账号',
            action: '冷却该号并换号重试；换号锁没到期时本单换渠道重试',
            current: `兜底 ${asDuration(accountCooldownSec)}，加 ±${jitterPct}% 抖动、不低于 ${asDuration(minSec)}`,
            params: ['accountCooldownSec', 'accountCooldownJitterPct', 'accountCooldownMinSec'],
            source: 'failurePolicy.js · upstreamBusy'
        },
        {
            key: 'upstreamOverloaded',
            access: ACCESS_WILDCARD,
            label: '渠道退避（上游过载）',
            trigger: `流式响应首个真实数据帧就是错误帧（HTTP 200 + data:{"error":...}，网关心跳注释行「: keepalive」不算首帧），文案含「${OVERLOAD_WORDS.join(' / ')}」`,
            scope: '整条渠道',
            action: '客户端还没收到任何字节：直接换渠道重试；退避该渠道一小段，不锁号、不计条目熔断',
            current: `渠道退避 ${asDuration(channelBackoffSec)}`,
            params: ['channelBackoffSec'],
            source: 'failurePolicy.js · upstreamOverloaded'
        },
        {
            key: 'authBlock',
            access: ACCESS_WILDCARD,
            label: '账号冷却（凭证 / 被拒）',
            trigger: '401 上游 / 插件侧凭证失效（没有网关自己的鉴权标记时都按上游处理）；403 未命中「永久失效」「特性限制」「上游繁忙」关键词',
            scope: '账号',
            action: '401 冷却该号，本单换渠道重试；credential_scope 为 provider / model（共享凭证）时顺手排除该「渠道 × 模型」条目。'
                + '未识别 403 冷却该号，错误原样回客户端（不重试）；网关自身 Key 失效的 401（code / type 命中 invalid_api_key、'
                + 'model_api_key_required、panel_login_required，或文案就是网关那句 Unauthorized）同样原样回客户端',
            current: `兜底 ${asDuration(hardBlockSec)}，加 ±${jitterPct}% 抖动；401 的账号锁与共享凭证条目排除同值`,
            params: ['accountHardBlockSec'],
            source: 'failurePolicy.js · auth'
        },
        {
            key: 'permanentBlock',
            access: ACCESS_WILDCARD,
            label: '永久失效隔离',
            trigger: `403 且错误码 ∈ {${words(PERMANENT_CODES)}}，`
                + `或文案含「${PERMANENT_WORDS.join(' / ')}」`,
            scope: '账号',
            action: '长隔离该号（等同停用），请求原样回给客户端',
            current: `兜底 ${asDuration(permanentBlockSec)}，加 ±${jitterPct}% 抖动`,
            params: ['permanentBlockSec'],
            source: 'failurePolicy.js · PERMANENT_CODES / PERMANENT_WORDS'
        },
        {
            key: 'featureBlock',
            access: ACCESS_WILDCARD,
            label: '特性限制（只挡带工具的请求）',
            trigger: `403 且错误码 ∈ {${words(FEATURE_CODES)}}，`
                + `或文案含「${FEATURE_WORDS.join(' / ')}」`,
            scope: '账号',
            action: '不封号：带工具的请求跳过它，不带工具照常用；本单换渠道重试',
            current: `限制有效 ${asDuration(featureBlockSec)}`,
            params: ['featureBlockSec'],
            source: 'failurePolicy.js · feature'
        },
        {
            key: 'rateLimitEscalate',
            access: ACCESS_WILDCARD,
            label: '429 升级锁号',
            trigger: `同一个渠道在最近 ${asDuration(escalateWindowSec)}内累计撞满 ${escalateCount} 次 429，`
                + `且涉及至少 ${escalateAccounts} 个不同账号（配 0 = 不看账号数；族内可服务号数少于门槛时按实际号数判，1 个号的族按 1 个号判）；`
                + `同一个账号自己撞满 ${escalateSameAccountCount} 次也升级（配 0 = 关掉这条兜底）`,
            scope: '账号 + 整条渠道',
            action: '升级为锁号，并把整条渠道一起退避（多个号都撞才说明换号也没用；单号偶发限流只冷却该号）',
            current: `锁号 ${asDuration(escalateBlockSec)}；`
                + (escalateChannelSec > 0 ? `渠道退避 ${asDuration(escalateChannelSec)}` : '渠道不退避（0）')
                + '；把升级次数配置为 0 即关闭本规则',
            params: ['rateLimitEscalateCount', 'rateLimitEscalateAccounts', 'rateLimitEscalateSameAccountCount', 'rateLimitEscalateWindowSec', 'rateLimitEscalateBlockSec', 'rateLimitEscalateChannelBackoffSec'],
            source: 'channelState.js · noteRateLimit'
        },
        {
            key: 'regionBlocked',
            access: ACCESS_WILDCARD,
            label: '条目排除（区域限制）',
            trigger: `403 且错误码 ∈ {${words(REGION_CODES)}}，`
                + `或文案含「${REGION_WORDS.join(' / ')}」`,
            scope: '渠道 × 模型',
            action: '不锁号（同渠道换号出口地区一样，锁了也没用），只排除该条目，本单换渠道重试',
            current: `条目排除 ${asDuration(regionBlockSec)}`,
            params: ['regionBlockSec'],
            source: 'failurePolicy.js · regionBlocked'
        },
        {
            key: 'modelRestricted',
            access: ACCESS_WILDCARD,
            label: '号 × 模型不可用',
            trigger: `错误码 ∈ {${words(MODEL_RESTRICTED_CODES)}}（状态码不限，400 / 403 / 502 都收），`
                + `或文案含「${MODEL_RESTRICTED_WORDS.join(' / ')}」（如豆包工作、Trae 的「当前账号未提供所选模型」、百度搭子的 model_access_denied）`,
            scope: '账号 × 模型',
            action: '不锁整号、不退避渠道：只让这个号在这个模型上歇着（同号其他模型、同渠道其他号照常）；'
                + '本单先在同渠道换号，穷尽后选路自然换其他渠道，不原样回客户端',
            current: `组合排除 ${asDuration(accountModelExcludeSec)}`,
            params: ['accountModelExcludeSec'],
            source: 'failurePolicy.js · modelRestricted'
        },
        {
            key: 'modelExclusion',
            access: ACCESS_AGENT2API,
            label: '条目排除（渠道 × 模型）',
            trigger: `503 + route_empty（组内无可用成员）；能力未声明（含「${CAPABILITY_WORDS.join(' / ')}」）时直接回客户端、不重试`,
            scope: '渠道 × 模型',
            action: '只排除这个条目，同渠道其它模型照常服务',
            current: `能力未声明 ${asDuration(FIXED_FAILURE_SEC.routeEmptyCapabilityExclude)}；`
                + `其它原因 ${asDuration(routeEmptyRetrySec)}`,
            params: ['routeEmptyRetrySec'],
            source: 'failurePolicy.js · routeEmptyCapability / routeEmptyOther'
        },
        {
            key: 'channelBackoff',
            access: ACCESS_WILDCARD,
            label: '渠道退避',
            trigger: `5xx、连不上（network）、流式首帧错误帧未命中渠道 / 过载规则（按连接层失败）、慢请求（超过 ${asDuration(slowFirstByteSec)} 仍没收到真实数据帧；网关心跳注释行「: keepalive」不算首块、不解除定时）`,
            scope: '整条渠道',
            action: '退避该渠道，本单换渠道重试；首帧错误帧还没写回客户端，同样换渠道重试',
            current: `5xx / 连不上 ${asDuration(channelBackoffSec)}；慢请求退避 ${asDuration(slowChannelBackoffSec)}`
                + `，同时冷却当前号 ${asDuration(slowAccountCooldownSec)}`,
            params: ['channelBackoffSec', 'slowFirstByteSec', 'slowChannelBackoffSec', 'slowAccountCooldownSec'],
            source: 'failurePolicy.js · serverError / network / timeout'
        },
        {
            key: 'lobsterCredit',
            access: ACCESS_AGENT2API,
            label: 'LobsterAI 40301 额度冷却',
            trigger: `LobsterAI 上游返回 ${LOBSTERAI_CREDIT_CODE}（账号无该模型权益 / 积分耗尽）`,
            scope: '账号',
            action: '只冷却该号，本单换渠道重试；不退避渠道（同渠道其它号余额正常）',
            current: `${asDuration(FIXED_FAILURE_SEC.lobsteraiCreditLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · lobsterai-credit-40301'
        },
        {
            key: 'lobsterRisk',
            access: ACCESS_AGENT2API,
            label: 'LobsterAI 40302 风控冻结',
            trigger: `LobsterAI 上游返回 ${LOBSTERAI_RISK_CODE}（TEMP_RESTRICTED）`,
            scope: '账号 + 整条渠道',
            action: '锁号并退避整条渠道，本单换渠道重试',
            current: `锁号 ${asDuration(FIXED_FAILURE_SEC.lobsteraiAccountFreeze)}、`
                + `渠道退避 ${asDuration(FIXED_FAILURE_SEC.lobsteraiChannelFreeze)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · lobsterai-risk-40302'
        },
        {
            key: 'lobsterReject400',
            access: ACCESS_AGENT2API,
            label: 'LobsterAI 拒收请求（400 无业务码）',
            trigger: `LobsterAI 返回 400，正文含「${LOBSTERAI_REJECT_MESSAGE}」且没有 upstream_code`
                + '（带 40301 / 40302 的先按额度 / 风控处理）',
            scope: '整单（不歇谁）',
            action: '不锁号、不退避渠道、不排除条目：本单换渠道重试，客户端拿到正常回答',
            current: '不冷却、不退避、不排除（本单直接换渠道）',
            params: [],
            source: 'providerFailureRules.js · lobsterai-reject-400'
        },
        {
            key: 'loomyUpstream',
            access: ACCESS_AGENT2API,
            label: 'Loomy 上游 4xx 冻结',
            trigger: `loomy 返回 ${LOOMY_BAD_STATUSES.join(' / ')} 且错误码以 _upstream 结尾`
                + '（插件判定请求参数不兼容，动作是换 provider）',
            scope: '账号 + 整条渠道',
            action: '锁号并退避整条渠道，本单换渠道重试',
            current: `锁号 ${asDuration(FIXED_FAILURE_SEC.loomyAccountLock)}、`
                + `渠道退避 ${asDuration(FIXED_FAILURE_SEC.loomyChannelBackoff)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · loomy-upstream-bad-request'
        },
        {
            key: 'loomyUpstreamTimeout',
            access: ACCESS_AGENT2API,
            label: 'Loomy 上游 502 超时',
            trigger: `loomy 返回文案含「${LOOMY_UPSTREAM_TIMEOUT_WORD}」（流内错误帧也认）`,
            scope: '整条渠道（不锁号）',
            action: '整条渠道退避，不锁号、不排除条目：流内错误帧已开始输出本单只能失败收口，下一单重新选路；首帧错误帧本单换渠道重试',
            current: `渠道退避 ${asDuration(FIXED_FAILURE_SEC.loomyTimeoutBackoff)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · loomy-upstream-timeout'
        },
        {
            key: 'tabbitToolsBudget',
            access: ACCESS_AGENT2API,
            label: 'Tabbit 工具声明超预算',
            trigger: `tabbit 返回 ${TABBIT_BAD_STATUSES.join(' / ')}，错误码 web_tools_invalid_request`
                + '或文案含「输入预算」',
            scope: '渠道 × 模型（条目）',
            action: '本单换渠道；大请求（估算 ≥ 10 万 token）顺带记该条目的上下文上限，后续同样大的请求绕开',
            current: `上下文上限保留 ${asDuration(num(routing.contextCapSec, ROUTING_DURATION_DEFAULTS.contextCapSec))}`,
            params: ['contextCapSec'],
            source: 'providerFailureRules.js · tabbit-tools-budget'
        },
        {
            key: 'codeartsBodyLimit',
            access: ACCESS_AGENT2API,
            label: 'CodeArts 请求体超 10 MiB 上限',
            trigger: `codearts 返回 400 / 413，错误码 ${CODEARTS_INVALID_INPUT_CODE}（插件转发前自查，`
                + '文案「CodeArts 请求约 N MiB」）或 InferHub.001001005.400（上游网关直拒，'
                + '文案「CodeArts 网关只接受 10 MB 以内的请求」）',
            scope: '渠道 × 模型（条目）',
            action: '本单换渠道；大请求（估算 ≥ 10 万 token）顺带记该条目的上下文上限，后续同样大的请求绕开',
            current: `上下文上限保留 ${asDuration(num(routing.contextCapSec, ROUTING_DURATION_DEFAULTS.contextCapSec))}`,
            params: ['contextCapSec'],
            source: 'providerFailureRules.js · codearts-body-limit'
        },
        {
            key: 'codeartsContentRefuse',
            access: ACCESS_AGENT2API,
            label: 'CodeArts 内容审核拒答（81011）',
            trigger: `codearts 返回 400 / 403，错误码 content_filter / ${CODEARTS_CONTENT_BLOCKED_CODE}`
                + `，或正文含「${CODEARTS_CONTENT_REFUSE_MARKER}」/「内容策略终止」`
                + '（上游内容审核拒答，文案「抱歉，我无法提供关于您提问内容的建议」）',
            scope: '渠道 × 模型（条目）',
            action: '不锁号（内容触发与号无关，同渠道换号只会再废一个号）、不退避渠道：只把该条目排除一小段，本单换渠道重试',
            current: `条目排除 ${asDuration(FIXED_FAILURE_SEC.codeartsContentRefuseExclude)}（固定策略值）`,
            params: [],
            source: 'providerFailureRules.js · codearts-content-refused'
        },
        {
            key: 'codeartsCreditExhausted',
            access: ACCESS_AGENT2API,
            label: 'CodeArts 账号积分耗尽（TM.00001050）',
            trigger: `codearts 返回 400 / 403，正文含「${CODEARTS_CREDIT_EXHAUSTED_MARKER}」`
                + '或「credits have been exhausted」（上游提示领取活动积分或升级套餐）',
            scope: '账号',
            action: '只冷却该号，本单换渠道重试；不退避渠道（同渠道其它号余额正常），不罚渠道换号锁',
            current: `${asDuration(FIXED_FAILURE_SEC.codeartsCreditLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · codearts-credit-exhausted'
        },
        {
            key: 'raccoonCreditExhausted',
            access: ACCESS_AGENT2API,
            label: 'raccoon 账号积分不足（1000007）',
            trigger: `raccoon 返回 400，错误体 upstream_code ${RACCOON_CREDIT_CODE}`
                + `或文案含「${RACCOON_CREDIT_WORD}」（账号可用积分不够一次请求）`,
            scope: '账号',
            action: '只冷却该号，本单换号重试；不退避渠道（同渠道其它号余额正常），不罚渠道换号锁',
            current: `${asDuration(FIXED_FAILURE_SEC.raccoonCreditLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · raccoon-credit-400'
        },
        {
            key: 'codeartsBare400',
            access: ACCESS_AGENT2API,
            label: 'CodeArts 上游 400 无业务码（Upstream HTTP 400）',
            trigger: `codearts 返回 400，正文含「${CODEARTS_BARE_400_MESSAGE}」（插件解析不出上游业务码时只回这一句）`,
            scope: '账号',
            action: '只冷却该号，本单换渠道重试；不退避渠道（同渠道其它号余额正常），不罚渠道换号锁',
            current: `${asDuration(FIXED_FAILURE_SEC.codeartsBare400Lock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · codearts-bare-400'
        },
        {
            key: 'meooProjectInvalid',
            access: ACCESS_AGENT2API,
            label: 'Meoo 项目不可用冷却（403 项目不存在 / 未处于可用状态）',
            trigger: `Meoo（秒悟）返回 403，正文含「${MEOO_PROJECT_INVALID_WORD}」（该号绑定的项目被冻结 / 删除或项目 AK 失效）`,
            scope: '账号',
            action: '只冷却该号，本单换号重试（不把 403 透传给客户端）；不退避渠道、不罚渠道换号锁、不触发条目熔断。重新登录或换可用项目后恢复',
            current: `${asDuration(FIXED_FAILURE_SEC.meooProjectInvalidLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · meoo-project-invalid-403'
        },
        {
            key: 'meooNoProjectAk',
            access: ACCESS_AGENT2API,
            label: 'Meoo 账号无项目 AK 冷却（502 缺模型网关凭证）',
            trigger: `Meoo（秒悟）返回 502，正文含「${MEOO_NO_PROJECT_AK_WORD}」（插件发请求前发现该号没有项目 AK）`,
            scope: '账号',
            action: '只冷却该号，本单换号重试；不退避整条渠道、不罚渠道换号锁。开通项目云服务或补项目 AK 后恢复',
            current: `${asDuration(FIXED_FAILURE_SEC.meooNoProjectAkLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · meoo-no-project-ak-502'
        },
        {
            key: 'qwenworkUpstreamRefused',
            access: ACCESS_AGENT2API,
            label: 'qwenwork 上游拒绝访问（403）',
            trigger: `qwenwork 返回 403，错误码 ${QWENWORK_REFUSED_CODE}`
                + '或文案含「上游拒绝了本次访问」（网关把上游策略性拒绝包成通用 403）',
            scope: '账号 + 渠道 × 模型（条目）',
            action: '该号短冷却、该条目短排除，不退避整条渠道、不加失败换号锁；本单换渠道重试',
            current: `号冷却 ${asDuration(FIXED_FAILURE_SEC.qwenworkRefusedAccountLock)}、`
                + `条目排除 ${asDuration(FIXED_FAILURE_SEC.qwenworkRefusedModelExclude)}（固定策略值）`,
            params: [],
            source: 'providerFailureRules.js · qwenwork-upstream-refused'
        },
        {
            key: 'amdModelCapacity',
            access: ACCESS_AGENT2API,
            label: 'AMD Token Factory 模型容量满（429 at capacity）',
            trigger: `amd-token-factory 返回 429 或流内错误帧，文案含「${AMD_MODEL_CAPACITY_WORD}」`
                + `或「${AMD_MODEL_CAPACITY_CODE}」（模型级并发满，同渠道其它模型照常）`,
            scope: '渠道 × 模型（条目）',
            action: '不锁号、不退避渠道、不加失败换号锁；只排除该「渠道 × 模型」条目，同渠道其它模型照常。'
                + '首帧错误帧（还没写回客户端）本单换渠道重试；流内错误帧本单已开始输出、只能失败收口，'
                + '下一单绕开该条目',
            current: `条目排除 ${asDuration(FIXED_FAILURE_SEC.amdModelCapacityExclude)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · amd-token-factory-model-capacity'
        },
        {
            key: 'officeaceAuthInvalid',
            access: ACCESS_AGENT2API,
            label: 'OfficeAce AppKey 偶发失效（APIG.1009）',
            trigger: `officeace 返回 401，正文含「${OFFICEACE_AUTH_INVALID_MARKER}」`
                + `或「${OFFICEACE_AUTH_INVALID_WORDS.join(' / ')}」（华为 MaaS 回 AppKey / AppSecret 无效）`,
            scope: '账号',
            action: '只冷却该号，本单换渠道重试；不退避渠道（同渠道其它号照常）、不罚渠道换号锁。'
                + '实测同号撞完 401 一分钟后又能 200，是上游鉴权偶发拒绝，不按凭证永久失效长锁',
            current: `${asDuration(FIXED_FAILURE_SEC.officeaceAuthLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · officeace-auth-invalid'
        },
        {
            key: 'officeaceMaasNotLinked',
            access: ACCESS_AGENT2API,
            label: 'OfficeAce 未接入华为云 MaaS（MaaSNotLinked）',
            trigger: `officeace 返回 400，错误码 ${OFFICEACE_MAAS_NOT_LINKED_CODE}`
                + `或文案含「${OFFICEACE_MAAS_NOT_LINKED_WORD}」（账号已登录，但凭据里没有 modelAppKey）`,
            scope: '账号',
            action: '只冷却该号，本单换渠道重试；不退避渠道、不罚渠道换号锁。'
                + '需要人到 OfficeAce 客户端完成「接入华为云 MaaS 模型」，接入后下一轮同步自动恢复',
            current: `${asDuration(FIXED_FAILURE_SEC.officeaceMaasLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · officeace-maas-not-linked'
        },
        {
            key: 'traeTransport',
            access: ACCESS_AGENT2API,
            label: 'Trae 传输失败（条目排除）',
            trigger: `trae 返回 ${TRAE_TRANSPORT_STATUSES.join(' / ')}，错误码 trae_transport`
                + '或文案含「上游未接受本次请求」',
            scope: '渠道 × 模型',
            action: '只排除这个模型条目，同渠道其它模型照常服务；本单换渠道重试',
            current: `排除 ${asDuration(FIXED_FAILURE_SEC.traeModelExclude)}（固定策略值）`,
            params: [],
            source: 'providerFailureRules.js · trae-transport-502'
        },
        {
            key: 'traeAccessRejected',
            access: ACCESS_AGENT2API,
            label: 'Trae 4011 协议拒绝（access_rejected）',
            trigger: `trae / trae-cn 的失败文案含「${TRAE_ACCESS_REJECTED_WORD}」或「${TRAE_ACCESS_REJECTED_CODE_WORD}」（不限状态码；`
                + '实测 Trae CN 429 + access_rejected [U002] (code 4011)、Trae 403 + 业务码 4011 [U002]）',
            scope: '账号',
            action: '只锁该号 24 小时，本单换号 / 换渠道重试；不退避渠道（同族 Trae 渠道照常）、不罚渠道换号锁、不计条目熔断',
            current: `${asDuration(FIXED_FAILURE_SEC.traeAccessRejectedLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · trae-access-rejected-4011'
        },
        {
            key: 'traeReasoningLoop',
            access: ACCESS_AGENT2API,
            label: 'Trae 推理内容循环（reasoning content loop）',
            trigger: `trae / trae-cn 的失败文案含「${TRAE_REASONING_LOOP_WORD}」（不限状态码；`
                + '实测 Trae CN 流内错误帧「Trae CN: reasoning content loop detected」、业务码 4000013）',
            scope: '渠道 × 模型（条目）',
            action: '不锁号、不退避渠道（同族 Trae 渠道照常）、不加失败换号锁；只排除该条目，'
                + '首帧错误帧本单换渠道重试，流内错误帧本单只能失败收口、下一单绕开',
            current: `条目排除 ${asDuration(FIXED_FAILURE_SEC.traeReasoningLoopExclude)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · trae-reasoning-loop'
        },
        {
            key: 'traeEmptyTurn',
            access: ACCESS_AGENT2API,
            label: 'Trae 空收尾（turn 结束但零输出）',
            trigger: `trae / trae-cn 的失败文案含「${TRAE_EMPTY_TURN_WORDS.join('」或「')}」（不限状态码；`
                + '实测流内错误帧「Trae\'s agent task ended its turn unfinished, with nothing said」，agent 任务零输出收尾）',
            scope: '渠道 × 模型（条目）',
            action: '不锁号、不退避渠道（同族 Trae 渠道照常）、不加失败换号锁；只排除该条目，'
                + '首帧错误帧本单换渠道重试，流内错误帧本单只能失败收口、下一单绕开',
            current: `条目排除 ${asDuration(FIXED_FAILURE_SEC.traeEmptyTurnExclude)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · trae-empty-turn'
        },
        {
            key: 'zcode2apiModelUnavailable',
            access: ACCESS_ZCODE2API,
            label: 'zcode2api 模型不可用（404）',
            trigger: 'zcode2api 返回 404，错误码或文案含 unsupported_model / model_not_allowed / model not found / model_not_found',
            scope: '渠道 × 模型（条目）',
            action: '只排除该条目，本单换渠道重试；不锁号、不退避渠道（不是客户端参数错，不透传）',
            current: `条目排除 ${asDuration(ZCODE2API_MODEL_EXCLUDE_SEC)}（固定策略值）`,
            params: [],
            source: 'providerFailureRules.js · zcode2api-model-unavailable'
        },
        {
            key: 'zcode2apiKeyDenied',
            access: ACCESS_ZCODE2API,
            label: 'zcode2api 专用 key / 账号凭证被拒（401 / 403）',
            trigger: 'zcode2api 返回 401 / 403（每号一把专用 key，被拒即该号 / 该 key 不可用）',
            scope: '账号',
            action: '只冷却该号，本单换渠道重试；不退避渠道（同渠道其它号照常）、不罚渠道换号锁',
            current: `${asDuration(ZCODE2API_AUTH_LOCK_SEC)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · zcode2api-key-denied'
        },
        {
            key: 'magpieRaccoonCredit',
            access: ACCESS_MAGPIE,
            label: 'Magpie raccoon 账号积分不足（400 + 1000007）',
            trigger: `Magpie 转发 raccoon 的请求返回 400，上游业务码 ${RACCOON_CREDIT_CODE}`
                + `或文案含「${RACCOON_CREDIT_WORD}」`,
            scope: '账号',
            action: '只冷却该号，本单换号 / 换渠道重试；不退避渠道、不罚渠道换号锁',
            current: `${asDuration(FIXED_FAILURE_SEC.raccoonCreditLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · magpie-raccoon-credit-400'
        },
        {
            key: 'magpieUsageCap',
            access: ACCESS_MAGPIE,
            label: 'Magpie 用量上限（429 usage cap reached）',
            trigger: 'Magpie 返回 429，文案含 usage cap reached（账号窗口用量达到 providers.json 配的上限）',
            scope: '账号',
            action: '只冷却该号，本单换号 / 换渠道重试；不计 429 升级、不退避渠道（适配器通常已按 accountCaps 提前判成不可路由）',
            current: `${asDuration(FIXED_FAILURE_SEC.magpieUsageCapLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · magpie-usage-cap-429'
        },
        {
            key: 'workbuddySessionRevoked',
            access: ACCESS_AGENT2API,
            label: 'WorkBuddy 会话被上游吊销（网关 500 / 12153 invalid_grant）',
            trigger: 'workbuddy 渠道（Agent2API 网关官方插件）返回 500 proxy_error，'
                + '文案含 12153 / invalid_grant / refresh token revoked / 自动续期也失败'
                + '（上游把 refresh token 一起废了，本地换不出新凭证）',
            scope: '账号（只锁这一个号）',
            action: '只冷却该号，同渠道其它号凭证完好照常服务；不退避渠道、不罚换号锁、不计条目熔断；'
                + '本单换号重试。号重新扫码登录后即恢复',
            current: `${asDuration(FIXED_FAILURE_SEC.workbuddyRevokedLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · workbuddy-session-revoked'
        },
        {
            key: 'workbuddyModelRateLimit',
            access: ACCESS_AGENT2API,
            label: 'WorkBuddy 模型级限流（上游 6004）',
            trigger: 'workbuddy 渠道返回 500 proxy_error，文案含「超出频率限制」/「切换其他模型」/ 6004'
                + ' 或 hub 的模型冷却提示（upstream rate limit reached for this model / cooling the upstream）',
            scope: '账号 × 模型（只排除这个组合）',
            action: '不锁整号、不走出口连带、不退避渠道、不罚换号锁、不计 429 升级；'
                + '只排除该号在该模型上的服务，同号其它模型和其它号照常，本单换号 / 换渠道重试',
            current: `按上游 reset_at（24 小时信任上限，保 ${FIXED_FAILURE_SEC.upstreamRecoverMinSec} 秒下限）；`
                + '没给恢复时刻按通用 429 兜底冷却（accountCooldownSec + 抖动）',
            params: [],
            source: 'providerFailureRules.js · workbuddy-model-rate-limit'
        },
        {
            key: 'workbuddyCreditExhausted',
            access: ACCESS_AGENT2API,
            label: 'WorkBuddy 账号额度用尽（上游 14018 / 积分不足）',
            trigger: 'workbuddy 渠道返回 500 proxy_error，文案含「积分余额不足」/「额度已用尽」/ 14018'
                + ' / insufficient credit（是号的问题，同渠道其它号余额正常）',
            scope: '账号（只锁这一个号）',
            action: '只冷却该号，本单换号 / 换渠道重试；不退避渠道、不罚换号锁、不计 429 升级',
            current: `${asDuration(FIXED_FAILURE_SEC.workbuddyCreditLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · workbuddy-credit-exhausted'
        },
        {
            key: 'workbuddyAccountUnusable',
            access: ACCESS_AGENT2API,
            label: 'WorkBuddy 定址号此刻不可用（网关 500 / not usable right now）',
            trigger: 'workbuddy 渠道返回 500 proxy_error，文案含 not usable right now 且原因是号级'
                + '（已停用 / 账号封禁 / 凭证已过期 / 熔断 / 余额或额度用尽）',
            scope: '账号（只锁这一个号）',
            action: '只冷却该号，不退避整条渠道（同渠道其它号照常服务）、不罚换号锁、不计条目熔断；'
                + '本单换号重试',
            current: `${asDuration(FIXED_FAILURE_SEC.workbuddyAccountUnusableLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · workbuddy-account-unusable'
        },
        {
            key: 'workbuddyModelUnusable',
            access: ACCESS_AGENT2API,
            label: 'WorkBuddy 定址号该模型不可用（模型冷却 / 仅限 PRO）',
            trigger: 'workbuddy 渠道返回 500 proxy_error，文案含 not usable right now 且原因是模型级'
                + '（模型冷却 / 该模型仅限 PRO 账号 / 该模型今日额度用尽 / 该模型被人工禁用）',
            scope: '账号 × 模型（只排除这个组合）',
            action: '不锁整号（同号其它模型照常）、不退避渠道、不罚换号锁；'
                + '只排除该号在该模型上的服务，本单换号重试',
            current: `条目排除 ${asDuration(FIXED_FAILURE_SEC.workbuddyModelUnusableExclude)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · workbuddy-model-unusable'
        },
        {
            key: 'workbuddyPoolEmpty',
            access: ACCESS_AGENT2API,
            label: 'WorkBuddy 号池暂时抽干（网关 500 / no usable account）',
            trigger: 'workbuddy 渠道返回 500 proxy_error，文案含 no usable account / no healthy account'
                + '（池里每个号都在冷却 / 停用 / 吊销 / 额度用尽，此刻一个都派不出）',
            scope: '整条渠道（不锁任何号）',
            action: '不锁号（号没坏，是此刻都不该用；锁号反而拖慢它自己恢复），只退避整条渠道一小会儿；'
                + '本单换渠道重试',
            current: `${asDuration(FIXED_FAILURE_SEC.workbuddyPoolEmptyBackoff)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · workbuddy-pool-empty'
        },
        {
            key: 'externalInflight',
            // 归属接入跟闸目标走（见 inflightAccess 的说明），不写死 Agent2API
            access: inflightAccess,
            label: '入口并发已满（外部并发闸）',
            trigger: `上游是别的号池入口的渠道（${EXTERNAL_INFLIGHT_TARGETS.map(target => target.label).join(' / ')}）返回 503`
                + `，业务码或文案含「${PANEL_INFLIGHT_CODE}」（入口的并发总闸已满）`,
            scope: '整条渠道',
            action: '不锁号（满载是此刻忙，不是号坏），退避整条渠道，本单换渠道重试；'
                + `窗口内连续被拒满 ${EXTERNAL_INFLIGHT_POLICY.escalateCount} 次，退避升级成整段长退避`,
            current: `起步 ${asDuration(EXTERNAL_INFLIGHT_POLICY.backoffSec)}；`
                + `${Math.round(EXTERNAL_INFLIGHT_POLICY.escalateWindowSec / 60)} 分钟内连续 ${EXTERNAL_INFLIGHT_POLICY.escalateCount} 次`
                + `升到 ${asDuration(EXTERNAL_INFLIGHT_POLICY.escalateBackoffSec)}（固定策略值）`,
            params: [],
            source: 'providerFailureRules.js · inflight-limit-*'
        },
        {
            key: 'gatewayLimiterBlocked',
            access: ACCESS_AGENT2API,
            label: '网关限制器拦下（503）',
            trigger: `网关返回 503 且文案含「${GATEWAY_LIMITER_BLOCKED_MARKER}」`
                + '（组内账号全被限制器跳过：余额不足 / Token 周期用量超限）',
            scope: '渠道（只加换号锁）',
            action: '不锁号、不退避整条渠道、不排除条目、不加失败换号锁（callFailSwitchLockSec）；'
                + '但给该渠道加换号锁至少 1 小时，本单换渠道重试',
            current: `换号锁至少 ${asDuration(FIXED_FAILURE_SEC.blockedSwitchLockSec)}（固定值）`,
            params: [],
            source: 'proxy.js · applyFailureDecision(gatewayLimiterBlocked)'
        },
        {
            key: 'noGroup',
            access: ACCESS_AGENT2API,
            label: '单号组缺失短冷却',
            trigger: '转发时网关报单号组不存在（含 404）',
            scope: '账号',
            action: '该号短冷却，等单号组对账重建后再用',
            current: `${asDuration(FIXED_FAILURE_SEC.noGroupCooldown)}（固定值）`,
            params: [],
            source: 'proxy.js · cooldownAccount(noGroupCooldown)'
        },
        {
            key: 'switchLock',
            access: ACCESS_WILDCARD,
            label: '换号锁',
            trigger: '换号 / 渠道首次激活完成后；每次沿用现有活跃号接请求时续期（零额度 / 网关限制器拦下导致换号时另按 1 小时下限）',
            scope: '渠道',
            action: `同渠道两次换号至少隔这么久；只挡换号，不挡请求。`
                + `续期：剩余锁窗不足 ${asDuration(switchLockRefreshWithinSec)}就补到 ${asDuration(switchLockRefreshToSec)}`
                + `（0 秒 = 不续期；渠道一直有活干就一直不换号）；零额度或限制器拦下导致的换号，锁至少 1 小时（只加不缩）`,
            current: `${asDuration(switchLockSec)}；零额度 / 限制器拦下换号至少 ${asDuration(FIXED_FAILURE_SEC.blockedSwitchLockSec)}`,
            params: ['switchLockSec', 'switchLockRefreshWithinSec', 'switchLockRefreshToSec'],
            source: 'channelState.js · switchLockSec / refreshSwitchLock'
        },
        {
            key: 'callFailSwitchLock',
            access: ACCESS_WILDCARD,
            label: '失败后换号锁',
            trigger: '需要惩罚渠道的调用失败（纯客户端错误、额度耗尽类、区域限制、号×模型不可用、参数/上下文不兼容、图片能力失败、网关限制器拦截、客户端主动断开等不加）',
            scope: '渠道',
            action: '加一把独立的换号锁：锁期内同渠道不换号，本单与后续请求都换其他渠道；账号锁照原规则独立生效',
            current: asDuration(callFailSwitchLockSec),
            params: ['callFailSwitchLockSec'],
            source: 'proxy.js · applyFailureDecision'
        },
        {
            key: 'minimaxPlanModel',
            access: ACCESS_AGENT2API,
            label: 'MiniMax Code 模型需 M 套餐（403）',
            trigger: `minimax-code 返回 403 且文案含「${MINIMAX_PLAN_MODEL_WORD}」`
                + `或「${MINIMAX_PLAN_MODEL_WORD2}」（如 DeepSeek-Flash 只对 M 套餐 Go / Explore / Build / Scale 开放，`
                + '池里免费套餐号用不了）',
            scope: '渠道 × 模型（条目）',
            action: '不锁号、不退避渠道、不加失败换号锁、不透传；只排除该「渠道 × 模型」条目，'
                + '同渠道其它模型照常，本单换渠道重试',
            current: `条目排除 ${asDuration(FIXED_FAILURE_SEC.minimaxPlanModelExclude)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · minimax-code-plan-model-403'
        },
        {
            key: 'minimaxCredit',
            access: ACCESS_AGENT2API,
            label: 'MiniMax Code 额度码 1008',
            trigger: `minimax-code 上游返回业务码 ${MINIMAX_CREDIT_CODE}，或文案含「${MINIMAX_CREDIT_WORD}」`
                + '（usage limit reached: insufficient balance，reset_at 为尝试后 10 分钟起、连撞翻倍）',
            scope: '账号',
            action: '只冷却该号，本单换号 / 换渠道重试；不退避渠道、不加失败换号锁'
                + '（同号其它模型照常；跨号反复撞同一条目由「条目级熔断」接手）',
            current: `${asDuration(FIXED_FAILURE_SEC.minimaxCreditLock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · minimax-code-credit-1008'
        },
        {
            key: 'modelscopeVisionTimeout',
            access: ACCESS_AGENT2API,
            label: 'ModelScope 多模态下载超时',
            trigger: `modelscope 返回 400 且文案含「${MODELSCOPE_VISION_TIMEOUT_WORD}」`
                + '（上游拉取请求里的图片素材超时，偶发抖动：失败后一分钟内同渠道同模型带同样的图就能 200）',
            scope: '渠道 × 模型（条目图片能力）',
            action: '本单换渠道重试；该条目的图片能力短屏蔽（只挡带图请求，纯文本照常），不锁号、不退避渠道',
            current: `图片屏蔽 ${asDuration(FIXED_FAILURE_SEC.modelscopeVisionTimeoutBlock)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · modelscope-vision-timeout-400'
        },
        {
            key: 'modelscopeNoProvider',
            access: ACCESS_AGENT2API,
            label: 'ModelScope 模型无推理 provider',
            trigger: `modelscope 返回 400 且文案含「${MODELSCOPE_NO_PROVIDER_WORD}」`
                + '（模型仓在 ModelScope 上，但没有推理 provider 支持该模型）',
            scope: '渠道 × 模型（条目）',
            action: '不锁号、不退避渠道、不加失败换号锁；只排除该条目，同渠道其它模型照常，本单换渠道重试',
            current: `条目排除 ${asDuration(FIXED_FAILURE_SEC.modelscopeNoProviderExclude)}（固定策略值，不可配、不抖动）`,
            params: [],
            source: 'providerFailureRules.js · modelscope-no-provider-400'
        },
        {
            key: 'entryFuse',
            access: ACCESS_WILDCARD,
            label: '条目级熔断（只摘条目，不罚渠道）',
            trigger: `同一「渠道 × 模型」在 ${asDuration(ENTRY_FUSE_POLICY.windowSec)} 内被上游明确拒绝`
                + `（429 / 额度 / 上游繁忙 / 拒绝访问）满 ${ENTRY_FUSE_POLICY.tripHits} 次、`
                + `且涉及 ≥ ${ENTRY_FUSE_POLICY.tripAccounts} 个不同账号；该渠道没有别的可用条目时不触发`,
            scope: '渠道 × 模型',
            action: '只把该条目排除一段时间：不锁号、不退避渠道、不计 429 升级；到期自动恢复',
            current: `条目排除 ${asDuration(ENTRY_FUSE_POLICY.excludeSec)}（固定策略值）；`
                + `跨时段反复熔断（${asDuration(ENTRY_FUSE_POLICY.disableWindowSec)} 内 ≥ ${ENTRY_FUSE_POLICY.disableTrips} 次）升级为自动停用`,
            params: [],
            source: 'entryFuse.js · proxy.js applyFailureDecision'
        }
    ].filter(rule => ruleAppliesTo(rule, wantAccess));
}

/**
 * 资格门：账号或条目缺条件时选不到它。多数没有期限，要人处理或等网关自身恢复。
 * 文案取自 shared/switchReasons.js 的共用字典，标识码与换号流水一致。
 *
 * 按接入出：带 access 字段（通配 = 所有接入通用；专属 = 只对该接入出），
 * 与惩罚型锁同一套过滤口径。不传 accessId 时按 agent2api 出，与旧行为一致。
 *
 * @param {object} routing 现行路由配置
 * @param {string} accessId 接入 id（缺省 agent2api）
 * @returns {object[]} 过滤后的资格门规则
 */
function buildGateRules(routing, accessId = ACCESS_AGENT2API) {
    const wantAccess = String(accessId || ACCESS_AGENT2API);
    const maxInFlight = num(routing.maxInFlightPerChannel, 2);
    const maxPrice = num(routing.maxPricePerMTokens, 0);

    return [
        {
            key: 'disabled',
            access: ACCESS_WILDCARD,
            label: BLOCK_REASONS.disabled,
            trigger: '网关里该账号 enabled = false',
            scope: '账号',
            action: '不参与选路；在网关里重新启用后自动恢复',
            current: '人工 / 网关侧控制',
            params: [],
            source: 'channelState.js · accountBlockReason'
        },
        {
            key: 'noCredentials',
            // 通配：这是内核门卫（channelState.accountBlockReason），不分接入地判
            // `hasCredentials === false`；契约层（access/contract.js 的 normalizeAccount）
            // 也对所有接入统一归一这个字段。原来标成 Agent2API 专属，别的接入的规则页
            // 看不到这道门（当前只有 Agent2API 会报 false，但门本身不是它专属的）。
            access: ACCESS_WILDCARD,
            label: BLOCK_REASONS.noCredentials,
            trigger: '账号读数 hasCredentials = false（接入自报缺凭证）',
            scope: '账号',
            action: '不参与选路；到对应接入补凭证',
            current: '人工处理',
            params: [],
            source: 'channelState.js · accountBlockReason'
        },
        {
            key: 'needsRelogin',
            // 通配：同上；zcode2api 的 mapAccount 会把 status='relogin' / 'web_only' 置成
            // needsRelogin=true，这道门对它真实生效。
            access: ACCESS_WILDCARD,
            label: BLOCK_REASONS.needsRelogin,
            trigger: '账号读数 needsRelogin = true（令牌失效 / 登录态过期）',
            scope: '账号',
            action: '不参与选路；到对应接入重新登录',
            current: '人工处理',
            params: [],
            source: 'channelState.js · accountBlockReason'
        },
        {
            key: 'expired',
            access: ACCESS_WILDCARD,
            label: BLOCK_REASONS.expired,
            trigger: '账号 expiresAt 早于当前时间',
            scope: '账号',
            action: '不参与选路；续期或换号',
            current: '人工处理',
            params: [],
            source: 'channelState.js · accountBlockReason'
        },
        {
            key: 'gatewayCooling',
            // 通配：coolingUntil 也是契约层对所有接入统一归一的字段，门卫不分接入地拦
            access: ACCESS_WILDCARD,
            label: BLOCK_REASONS.gatewayCooling,
            trigger: '账号读数 coolingUntil 还没到（上游网关 / 接入自己判的冷却）',
            scope: '账号',
            action: '不参与选路，到期自动解冻',
            current: '时长由上游决定（页面「网关受限」行显示解锁时刻）',
            params: [],
            source: 'channelState.js · accountBlockReason'
        },
        {
            key: 'limited',
            access: ACCESS_WILDCARD,
            label: BLOCK_REASONS.notRoutable,
            trigger: '余额读数 ≤ 0（读数为当前快照，超过 10 分钟未刷新成功则放行）；'
                + '或余额低于该号配置的阈值；或账号级限制器命中',
            scope: '账号',
            action: '不参与选路；到网关解除限制或充值',
            current: '阈值按号在网关里配（lowBalance.threshold）；余额归零的硬闸不依赖网关限制器，充值 / 签到补分后下一轮同步自动恢复',
            params: [],
            source: 'registry.js · normalizeAccount / withQuotaSignals · limited / blockedSource'
        },
        {
            key: 'noGroup',
            access: ACCESS_WILDCARD,
            label: BLOCK_REASONS.noGroup,
            trigger: '「渠道 × 模型 × 账号」的单号组还没在网关侧就绪',
            scope: '账号',
            action: '先跳过；单号组对账补齐后自动可用（快照超过 10 分钟 fail-open）',
            current: '对账周期 30 秒 · groupsIntervalSec',
            params: [],
            source: 'registry.js · hasAcctGroup'
        },
        {
            key: 'featureBlocked',
            access: ACCESS_WILDCARD,
            label: BLOCK_REASONS.featureBlocked,
            trigger: `该号被标记「不支持工具调用」（见惩罚型锁 · 特性限制）`,
            scope: '账号',
            action: '只跳过带工具的请求，不带工具照常用',
            current: '有效期内生效',
            params: ['featureBlockSec'],
            source: 'scheduler.js · isFeatureBlocked'
        },
        {
            key: 'accountModelExcluded',
            access: ACCESS_WILDCARD,
            label: BLOCK_REASONS.accountModelExcluded,
            trigger: '该号在这个模型上被判过「没有权限 / 没提供这个模型」（见惩罚型锁 · 号 × 模型不可用）',
            scope: '账号 × 模型',
            action: '只跳过这个号在这个模型上的服务，同号其他模型照常用',
            current: '有效期内生效',
            params: ['accountModelExcludeSec'],
            source: 'scheduler.js · isAccountModelExcluded'
        },
        {
            key: 'limiterModelBlocked',
            access: ACCESS_AGENT2API,
            label: BLOCK_REASONS.limiterModelBlocked,
            trigger: '网关限制器按模型拦下（额度用尽 / Token 周期超限），余额快照的 limiterStates 带模型限定',
            scope: '账号 × 模型',
            action: '只跳过这个号在这个模型上的服务，同号其他模型照常用；额度回升后下一轮快照自动放行',
            current: '跟随余额快照（60 秒一轮），不设 TTL、不写 Redis',
            params: [],
            source: 'registry.js · isAccountModelBlocked'
        },
        {
            key: 'gatewayModelRateLimit',
            access: ACCESS_AGENT2API,
            label: BLOCK_REASONS.gatewayModelRateLimit,
            trigger: '网关账号 rateLimits[上游模型].resetAt 未到（模型级限流，如 WorkBuddy 6004 只限一个号的一个模型）',
            scope: '账号 × 模型',
            action: '只跳过这个号在这个模型上的服务，同号其他模型照常用；到 resetAt 自动恢复',
            current: '跟随网关账号快照（15 秒一轮），不设 TTL、不写 Redis',
            params: [],
            source: 'registry.js · gatewayModelLimitsOf / scheduler.js · gatewayModelLimitUntil'
        },
        {
            key: 'tierTooLow',
            access: ACCESS_WILDCARD,
            label: REJECT_REASONS.tierTooLow,
            trigger: '条目最高规格档低于本轮请求需要的档位',
            scope: '渠道 × 模型',
            action: '该条目本轮不参与；需求降档或换更强条目',
            current: '档位规则见「规格档位」页',
            params: [],
            source: 'scheduler.js · tierTooLow'
        },
        {
            key: 'modelDisabled',
            access: ACCESS_WILDCARD,
            label: REJECT_REASONS.modelDisabled,
            trigger: '管理台模型目录里该模型被停用',
            scope: '渠道 × 模型',
            action: '不参与选路；在「模型目录」重新启用',
            current: '人工处理',
            params: [],
            source: 'registry.js · isModelEnabled'
        },
        {
            key: 'modelExcluded',
            access: ACCESS_WILDCARD,
            label: REJECT_REASONS.modelExcluded,
            // 条目排除不止 route_empty 一个来源：区域限制、Trae 传输失败、qwenwork 拒绝访问、
            // CodeArts 内容拒答、zcode2api 模型不可用都走同一个 isModelExcluded 表。
            // 原文只写 route_empty，规则页会把「为什么这个条目不见了」指错源头。
            trigger: '条目被临时排除（route_empty / 区域限制 / 渠道专属规则，见惩罚型锁 · 条目排除）',
            scope: '渠道 × 模型',
            action: '排除期内不选它，到期自动恢复',
            current: 'route_empty 默认 60 秒（可配 routeEmptyRetrySec）；其它来源按各自规则里的固定值',
            params: ['routeEmptyRetrySec'],
            source: 'channelState.js · isModelExcluded'
        },
        {
            key: 'priceTooHigh',
            access: ACCESS_WILDCARD,
            label: REJECT_REASONS.priceTooHigh,
            trigger: '每百万 token 预估价超过价格硬上限',
            scope: '渠道 × 模型',
            action: '不参与选路（仅在设了上限时生效）',
            current: maxPrice > 0
                ? `上限每百万 ${maxPrice}（货币按价格表）`
                : '当前未设上限（maxPricePerMTokens = 0）',
            params: ['maxPricePerMTokens'],
            source: 'scheduler.js · priceTooHigh'
        },
        {
            key: 'inFlightFull',
            access: ACCESS_WILDCARD,
            label: REJECT_REASONS.inFlightFull,
            trigger: '该渠道处理中请求已达上限',
            scope: '渠道',
            action: '本轮不再往这个渠道加请求（排队或选别的渠道）',
            current: `默认每渠道最多 ${maxInFlight} 个处理中（maxInFlightPerChannel）；单渠道可在「限制器配置」页右上角「并发上限」弹窗里单独覆盖，覆盖值优先`,
            params: ['maxInFlightPerChannel', 'channelLimits'],
            source: 'scheduler.js · inFlightFull'
        },
        {
            key: 'candidateHeld',
            access: ACCESS_WILDCARD,
            label: REJECT_REASONS.candidateHeld,
            trigger: '该渠道在候选名单里，且正常梯队此刻能接这一单',
            scope: '渠道族',
            action: '正常选路跳过、不占并发位；正常渠道接不住时作为第二梯队上场',
            current: '候选名单见「运行参数 → 候选渠道（第二梯队）」；名单顺序 = 梯队内优先级',
            params: ['candidateProviders'],
            source: 'scheduler.js · candidateHeld'
        },
        {
            key: 'backupHeld',
            access: ACCESS_WILDCARD,
            label: REJECT_REASONS.backupHeld,
            trigger: '该渠道在备选名单里，且正常与候选梯队此刻能接这一单',
            scope: '渠道族',
            action: '正常选路跳过、不占并发位；正常与候选渠道都接不住时作为第三梯队上场',
            current: '备选名单见「运行参数 → 备选渠道（第三梯队）」；名单顺序 = 梯队内优先级',
            params: ['backupProviders'],
            source: 'scheduler.js · backupHeld'
        },
        {
            key: 'channelCooling',
            access: ACCESS_WILDCARD,
            label: REJECT_REASONS.channelCooling,
            trigger: '渠道正在退避（见惩罚型锁 · 渠道退避）',
            scope: '整条渠道',
            action: '退避期内不选它，到期自动恢复',
            current: '见惩罚型锁 · 渠道退避',
            params: ['channelBackoffSec', 'slowChannelBackoffSec'],
            source: 'scheduler.js · channelCooling'
        },
        {
            key: 'routerDisabled',
            access: ACCESS_WILDCARD,
            label: REJECT_REASONS.routerDisabled,
            trigger: `条目熔断升级到第 2 级（${asDuration(ENTRY_FUSE_POLICY.disableWindowSec)} 内熔断 ≥ ${ENTRY_FUSE_POLICY.disableTrips} 次`
                + `且首次熔断距今 ≥ ${asDuration(ENTRY_FUSE_POLICY.disableSpanSec)}；或窗口内命中 ≥ ${ENTRY_FUSE_POLICY.disableHits} 次、`
                + `涉及 ≥ ${ENTRY_FUSE_POLICY.disableAccounts} 个账号且首末命中跨度 ≥ ${asDuration(ENTRY_FUSE_POLICY.heavySpanSec)}）`,
            scope: '渠道 × 模型',
            action: '写进 Router 自动停用名单，不再参与选路；只停 Router 自己的选路，不动网关的模型启停',
            current: '人工恢复前一直生效（管理台「渠道专属失败」页可一键恢复）',
            params: [],
            source: 'modelDisableStore.js · scheduler.js routerDisabled'
        }
    ].filter(rule => ruleAppliesTo(rule, wantAccess));
}

/**
 * 规则目录主入口：一次返回两组规则 + 生成时刻。
 *
 * 按接入出（2026-12-08 起）：
 * - 不传 accessId：按缺省 agent2api 出，行为与旧版一致（Agent2API 专属 + 通用，不含 zcode2api 专属）；
 * - 传 accessId：出该接入的专属规则 + 通用规则（通配）。
 *
 * @param {object} routing 现行路由配置（config.routing，管理台保存后即为最新）
 * @param {object} [options] 选项
 * @param {string} [options.accessId] 接入 id（缺省 agent2api）
 */
export function buildLockRules(routing = {}, { accessId } = {}) {
    const wantAccess = String(accessId || ACCESS_AGENT2API);
    return {
        at: Date.now(),
        /**
         * 渠道族口径（2026-12-06 起）：本目录里 scope 写「渠道 / 整条渠道 / 渠道 × 模型」的规则，
         * 实际按「族」生效 —— 同一家上游被网关拆成的多个插件条目（raccoon / raccoon-plugin、
         * trae / trae-cn）共享单活跃号、并发上限、渠道退避、换号锁与条目级惩罚；
         * 账号冷却按账号 id 记，同族同号共享。族表由后端按名称亲和自动判，
         * 设置页「渠道族」可核对（shared/channelFamily.js）。
         */
        familyNote: '渠道级规则按「族」生效：同家上游的插件条目（<base>-plugin / <base>-cn）共享单活跃号、并发上限、渠道退避、换号锁与条目级惩罚',
        groups: [
            {
                key: 'penalty',
                label: '惩罚型锁',
                note: '有期限，到期自动解冻；「锁与冷却」列表里的行就是这些',
                rules: buildPenaltyRules(routing, wantAccess)
            },
            {
                key: 'gate',
                label: '号不能用（资格门）',
                note: '缺条件就用不了，多数要人处理或等网关恢复；标识码与换号流水一致',
                rules: buildGateRules(routing, wantAccess)
            }
        ]
    };
}
