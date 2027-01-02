import { DEFAULTS, readGatewayKey, logLine } from './config.js';
import { externalModelId } from './groupReconciler.js';
import { describeReason, LONG_SWITCH_LOCK_REASONS } from '../../shared/switchReasons.js';
import { classifyFailure, classifyStreamFrameFailure, createRetryBudget, parseErrorBody } from './failurePolicy.js';
import { requestNeedsImages } from './requestFeatures.js';
import { FIXED_FAILURE_SEC, ROUTING_DURATION_DEFAULTS, EXTERNAL_INFLIGHT_POLICY } from '../../shared/failureDurations.js';
import { targetOf } from '../../shared/externalInflight.js';
import { accessIdOf, rawChannelIdOf } from '../../shared/accessKey.js';
import { matchesProviderName } from '../../shared/channelFamily.js';
import { TIER_NORMAL, TIER_CANDIDATE, TIER_BACKUP } from '../../shared/channelTier.js';
import { egressScopeOf } from './egressScope.js';
import { channelAccountKey } from './scheduler.js';
import { entryFuse } from './entryFuse.js';
import { createSessionBinding } from './sessionBinding.js';
import { createSessionContext } from './sessionContext.js';
import { modelDisableStore } from './modelDisableStore.js';
import { ENTRY_FUSE_POLICY } from '../../shared/failureDurations.js';
import { buildPublicModelIdentity, FALLBACK_PUBLIC_MODEL_ID } from './publicModelIdentity.js';
import { createHash } from 'node:crypto';
import { Agent as UndiciAgent } from 'undici';

/**
 * 转发用的 HTTP Agent：bodyTimeout 关掉（0 = 不限制块间隔），headersTimeout 放宽到 2 分钟。
 *
 * 内置 fetch 默认 bodyTimeout ≈ 300 秒：深度思考模型「首块之后中途长静默」会被底层掐断 ——
 * 那时 200 响应头已经 hijack 写给客户端了，客户端收到半截流，只能记「流中断」失败。
 * 首块等待已有自己的 slowFirstByteSec 定时器（可配、可观测、能换渠道重试），底层这个
 * 没有语义的兜底关掉才对。headersTimeout 是「收到响应头之前」的等待，与 slow 检测并行，
 * 放宽到 2 分钟只兜极端情况（正常都被 slowFirstByteSec 先中断）。
 *
 * undici 版本必须与 Node 内置版本一致（Node 24 = 7.29.x）：内置 fetch 只认同协议的
 * Dispatcher，装 8.x 会报 invalid onRequestStart method。
 */
const FORWARD_DISPATCHER = new UndiciAgent({
    bodyTimeout: 0,
    headersTimeout: 120000,
    connectTimeout: 10000
});

/**
 * 对外统一代理模型 id / 名字的取值（页面「对外模型」可改，存 routing.publicModelId / Name）：
 * 留空 = 按池成员自动拼（publicModelIdentity.js，池里模型升级名字跟着变，不用改配置）；
 * 填了 = 用填的。两道都空时最后兜底 FALLBACK_PUBLIC_MODEL_ID（通用名，不含模型版本）。
 * 选路不看这些名字（调度器按上下文/输出档位选渠道与号）。
 */

/** 对外统一模型上报规格的出厂默认值（页面可改，存 routing.publicModelMaxInputTokens / ...OutputTokens）。选路按这两个上限封顶本轮上下文 / 输出需求，把它们当对外承诺的规格约束。 */
const PUBLIC_MAX_INPUT_TOKENS_DEFAULT = 500000;
const PUBLIC_MAX_OUTPUT_TOKENS_DEFAULT = 100000;

/** Agent2API 出站会话头的入站来源头名（Fastify 已把入站头名转小写），按数组顺序取第一个非空值。 */
const AGENT2API_SESSION_INPUT_HEADERS = ['x-session-id', 'session-id', 'session_id'];
/** 入站会话头最大长度（字符数）：超出整条丢弃不截断，避免不同会话前 256 字符相同而撞摘要。 */
const AGENT2API_SESSION_INPUT_MAX_LEN = 256;

/**
 * SSE 首块之后的流空闲上限（毫秒）：上游超过这么久没有「真实进度帧」就 abort，
 * 给客户端补一条 SSE 错误事件。
 *
 * 只被真实内容帧（正文 / 推理 / 工具调用）或流内错误帧重置；空 delta、role 首帧、
 * finish_reason、usage 末帧、[DONE] 与注释保活行都不续命 —— 否则上游半开连接只要
 * 定时吐一帧空块就能把并发位无限拖住，直到网关自己 600 秒超时才断流。
 * 120 秒兼顾长思考停顿（推理帧本身会续命）与故障收口速度。
 *
 * 不读 routing.streamIdleTimeoutSec：routing 的键白名单由 config.js 的 DEFAULTS.routing 派生，
 * 那里没有这个键，读出来永远是 undefined，留着会让人以为页面能改。
 * 要变成可配参数，得先在 DEFAULTS.routing 里加键（跨分片），这里再改回读配置。
 */
const STREAM_IDLE_TIMEOUT_MS = 120 * 1000;

/**
 * 客户端声明的 model / 回显到错误文案与流水的最大长度。
 * model 来自请求体，可以塞几十 MB 的超长串；原样进错误响应、请求流水内存环形（200 条）
 * 与 JSONL 会把进程内存顶起来，这里统一截断（真实模型 id 远短于 200 字符）。
 */
const CLIENT_MODEL_MAX_LEN = 200;

/**
 * 上游错误正文进流水的最大长度（字符）。
 *
 * 为什么是 800：流水里的 error 是失败规则审计的原始证据，渠道专属规则的识别关键词
 * （错误码 / 文案）可能落在正文较靠后的位置 —— 截得太短（旧值 160）时 JSON 被切在中间、
 * 关键词丢在截断点之外，规则匹配只能靠运气（2026-12-15 实测 modelscope 的
 * 「has no provider supported」正好卡在 160 字符边界，6 次失败只有 1 次被判对）。
 * 800 字符足够容纳完整的 OpenAI 错误体；内存环形 200 条 × 800 字符 ≈ 160KB，无压力。
 *
 * 注意与「回给客户端的 502 文案」分开：客户端文案另有自己的截断（160），
 * 两处不再逐字相同是预期行为。
 */
const FLOW_ERROR_MAX_LEN = 800;

/**
 * 网关对「acct-* 单号组 id 找不到」回 404 model_not_found（不回落全局路由）。
 * 这不是客户端错，是 router 侧单号组缺失：按「冷却该号 + 换渠道重试」处理。
 */
export function isMissingGroupResponse(status, bodyText, externalModel) {
    if (status !== 404 || !String(externalModel ?? '').startsWith('acct-')) {
        return false;
    }
    return parseErrorBody(bodyText)?.code === 'model_not_found';
}

/**
 * 错误文案脱敏：上游错误体里可能夹带账号名 / 手机号，请求流水会原样落盘到
 * server/data/requests-*.jsonl，换号流水与回给客户端的错误文案也会带同一段。
 * 把 11 位手机号就地遮掉（175****2125），其余原文保留（排查要用错误码与文案）。
 * 在 `outcome.error` 的产出处统一做一次，请求流水 / 换号流水 / 给客户端的文案共用。
 * 导出给测试用。
 */
export function maskPhoneInText(value) {
    const text = String(value ?? '');
    if (!text) {
        return text;
    }
    // 幂等：遮过的形态是「3 位数字 + **** + 4 位数字」，正则要求连续 11 位数字，不会二次命中。
    // 不用 `includes('****')` 提前返回 —— 错误文案里本来就可能带 **** 分隔线，那会放过真手机号。
    const maskedPhone = text.replace(/(?<!\d)1\d{10}(?!\d)/g, phone => phone.slice(0, 3) + '****' + phone.slice(7));
    // 上游错误体可能回显 Authorization 头或 key 字段：Bearer / api_key / x-api-key 的值一并遮掉。
    // 门槛放到 8 位，短 key（zk2-xxx）也要盖住；只认明显的键值形态，避免误伤普通单词。
    const maskedBearer = maskedPhone.replace(/(Bearer\s+)[^\s"',}]{8,}/gi, '$1••••');
    return maskedBearer.replace(/((?:api[_-]?key|x-api-key)["']?\s*[:=]\s*["']?)[^"'\s,}]{8,}/gi, '$1••••');
}

/**
 * 选路空转上限：连续这么多次「选到了但占不到位 / 换不了号」就回 429。
 * 每次空转都 await 让出事件循环，这里再兜一层，保证不可能出现打死进程的死循环。
 */
const MAX_SELECT_SPINS = 50;

/**
 * 从一块 SSE 文本里探测「首帧错误帧」：返回 { message, hasContent }，没有完整错误帧返回 null。
 *
 * 只解析能完整 JSON.parse 的 data 行（跨块拆开的半行 JSON 跳过，留给 hijack 之后的流内解析）：
 * - message：解析出的 error 文案（对象取 message / code，字符串原样）；
 * - hasContent：同块里有没有带正文的 choices（delta.content / tool_calls）——有正文就不算
 *   「首帧失败」，调用方照常透传，不能重试（否则会丢掉已经生成的内容）。
 * 导出给测试用。
 */
export function readStreamFrameError(text) {
    let message = '';
    let hasContent = false;
    for (const line of String(text ?? '').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) {
            continue;
        }
        const dataPart = trimmed.slice(5).trim();
        if (!dataPart || dataPart === '[DONE]') {
            continue;
        }
        let parsed = null;
        try {
            parsed = JSON.parse(dataPart);
        } catch {
            // 半行 JSON（跨块拆开）：这里判不了，交给 hijack 之后的流内解析
            continue;
        }
        if (!parsed || typeof parsed !== 'object') {
            continue;
        }
        const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
        for (const choice of choices) {
            const delta = choice?.delta ?? choice?.message ?? null;
            if (!delta || typeof delta !== 'object') {
                continue;
            }
            if (typeof delta.content === 'string' && delta.content !== '') {
                hasContent = true;
            }
            if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
                hasContent = true;
            }
        }
        const errorValue = parsed.error;
        if (message === '' && errorValue
            && (typeof errorValue === 'object' || (typeof errorValue === 'string' && errorValue.trim() !== ''))) {
            message = typeof errorValue === 'string'
                ? errorValue
                : String(errorValue.message ?? errorValue.code ?? '上游流内错误');
        }
    }
    if (message === '') {
        return null;
    }
    return { message, hasContent };
}

/**
 * 这一块 SSE 文本是不是「纯注释行块」：至少有一个非空行，且所有非空行都以 `:` 开头（SSE 注释），
 * 没有 `data:` / `event:` / `id:` 等真实字段行。
 *
 * 网关对下游流式连接有心跳保活（streamKeepalive，默认开、每 15 秒一帧 `: keepalive\n\n`）：
 * 上游长时间静默时网关先发注释行保活链路。注释行不是上游数据，不能当「首块」——
 * 否则真实数据要等几十秒的请求会被心跳提前 hijack 开流、清掉慢检测定时器，
 * 之后上游断连折成的错误帧已经换不了渠道（2027-01-02 OpenCode Go 10054 实测：
 * 首字 15.0 秒 = 心跳帧、24~33 秒才死，客户端只看到「模型请求失败，原因未知」）。
 * 混有 `data:` 等真实字段行的块（哪怕同时带注释）不算，照常按真实块处理。
 * 导出给测试用。
 */
export function isCommentOnlySseChunk(text) {
    let hasLine = false;
    for (const line of String(text ?? '').split('\n')) {
        const trimmed = line.trim();
        if (trimmed === '') {
            continue;
        }
        hasLine = true;
        if (!trimmed.startsWith(':')) {
            return false;
        }
    }
    return hasLine;
}

/**
 * 解析后的 SSE 帧是否代表「真实进度」：流空闲计时器只被这种帧重置。
 *
 * 真实进度 = 流内错误帧，或带非空正文 / 推理内容 / 工具调用的 choice（也兼容顶层文本 delta）。
 * 空 delta、只带 role 的首帧、finish_reason 末帧、usage-only 帧都不算 —— 它们只是保活壳，
 * 不能让半开连接无限续命。导出给测试用。
 *
 * @param {object} frame JSON.parse 后的 SSE data 帧
 * @returns {boolean} 是否重置流空闲计时
 */
export function streamFrameHasProgress(frame) {
    if (!frame || typeof frame !== 'object') {
        return false;
    }
    const errorValue = frame.error;
    if (errorValue
        && (typeof errorValue === 'object' || (typeof errorValue === 'string' && errorValue.trim() !== ''))) {
        return true;
    }
    if (typeof frame.delta === 'string' && frame.delta !== '') {
        return true;
    }
    if (frame.delta && typeof frame.delta === 'object') {
        if (typeof frame.delta.text === 'string' && frame.delta.text !== '') {
            return true;
        }
        if (typeof frame.delta.thinking === 'string' && frame.delta.thinking !== '') {
            return true;
        }
    }
    const choices = Array.isArray(frame.choices) ? frame.choices : [];
    for (const choice of choices) {
        if (!choice || typeof choice !== 'object') {
            continue;
        }
        if (typeof choice.text === 'string' && choice.text !== '') {
            return true;
        }
        const delta = choice.delta ?? choice.message ?? null;
        if (!delta || typeof delta !== 'object') {
            continue;
        }
        if (typeof delta.content === 'string' && delta.content !== '') {
            return true;
        }
        if (Array.isArray(delta.content) && delta.content.length > 0) {
            return true;
        }
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
            return true;
        }
        if (typeof delta.reasoning === 'string' && delta.reasoning !== '') {
            return true;
        }
        if (typeof delta.thinking === 'string' && delta.thinking !== '') {
            return true;
        }
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
            return true;
        }
        if (delta.function_call && typeof delta.function_call === 'object' && Object.keys(delta.function_call).length > 0) {
            return true;
        }
        if (delta.audio && typeof delta.audio === 'object' && Object.keys(delta.audio).length > 0) {
            return true;
        }
    }
    return false;
}

/**
 * 对外模型能力位：按池成员目录自算，与调度器同口径。
 * - 工具调用取并集：调度器逐条目判 needsTools，任一启用成员支持 = 整组可用；
 * - 图片取并集：调度器选路时会筛掉没视觉的条目（目录 / 人工名单 / 运行时屏蔽），
 *   所以只要还有一条能接图，对外就该声明支持，不能因为池里混了一个无视觉渠道就整体关掉；
 * - 成员目录一个都查不到（目录没同步完 / 名单对不上）时回落网关池组条目，不瞎报。
 *
 * isVisionUsable 可选：判断某个成员此刻能不能接图（人工无视觉名单 / 运行时图片屏蔽），
 * 缺省全部算可用（便于单测）。导出给测试用；handler 里的逻辑就是调它。
 *
 * isToolUsable 可选：判断某个成员此刻能不能接带工具的请求（人工支持 / 不支持名单 +
 * 目录声明），缺省按目录 supportsToolCall 取并集。
 *
 * @param {Array} memberEntries 池成员在模型目录里的条目（可能为空）
 * @param {object} gatewayEntry 网关下发的池组条目（回落用）
 * @param {Function|null} isVisionUsable 成员是否还能接图
 * @param {Function|null} isToolUsable 成员是否还能接带工具的请求
 */
export function publicModelCapabilities(memberEntries, gatewayEntry, isVisionUsable = null, isToolUsable = null) {
    const list = Array.isArray(memberEntries) ? memberEntries.filter(Boolean) : [];
    const catalogReady = list.length > 0;
    const usable = typeof isVisionUsable === 'function' ? isVisionUsable : () => true;
    const usableTool = typeof isToolUsable === 'function' ? isToolUsable : null;
    const some = (key) => list.some(entry => entry?.[key] === true);
    const images = catalogReady
        ? list.some(entry => entry?.supportsImages === true && usable(entry))
        : gatewayEntry?.supports_images === true;
    const toolCall = catalogReady
        ? list.some(entry => (usableTool ? usableTool(entry) : entry?.supportsToolCall === true))
        : gatewayEntry?.supports_tool_call === true;
    return { images, toolCall };
}

/**
 * 对外 OpenAI 兼容接口（阶段 2）：
 * - GET  /v1/models：固定下发一个统一代理模型（客户端不感知池与成员）；
 * - POST /v1/chat/completions：调度选路 → 转发到 acct-* 单号组 → SSE 不缓冲直通。
 *
 * 失败处理：429/额度 → 账号软冷却；401/403 → 账号长冷却；5xx/网络 → 渠道短退避；
 * 同渠道失败不换号，失败后换渠道重试（次数上限 proxyAttempts），全失败回 502。
 */
/**
 * 这条失败决策要不要罚渠道（加换号锁）。
 *
 * 纯客户端错误（400 / 404 / 413 / 422：不重试、不冷却、原样透传）不该罚渠道 ——
 * 否则用户发错一次请求，整条渠道 10 分钟不能换号。判据 = 决策没挂任何惩罚动作
 * 且不可重试。导出给测试用，逻辑只此一份。
 *
 * @param {object} decision classifyFailure 的返回
 * @returns {boolean} true = 该罚（加换号锁 / 冷却 / 退避）
 */
export function shouldPunishChannel(decision) {
    // 显式声明优先（punishChannel 是 boolean 就听它的）：规则表里「不锁号 / 不退避渠道，
    // 只排除条目」的分支（内容审核拒答 / 图片上传失败 / 区域限制 / 40301 额度）声明 false——
    // 原推断「有惩罚字段就算罚渠道」会把它们也锁渠道 10 分钟，而活跃号往往正是刚被
    // 排除的那个号，等于整条渠道不可用（2026-12-06 审查 P2-3 实锤）。
    if (typeof decision.punishChannel === 'boolean') {
        return decision.punishChannel;
    }
    // 判空用 != null：既认 null 也认缺字段（测试或旧调用方可能只给部分字段）
    const noPenalty = decision.accountCooldownSec == null
        && decision.channelBackoffSec == null
        && decision.featureBlock == null
        && decision.modelExcludeSec == null
        && decision.accountModelExcludeSec == null
        && decision.visionBlockSec == null;
    return !(decision.retryable !== true && noPenalty);
}

/**
 * 推理参数去重（按渠道白名单调用）：
 * 客户端同时发了顶层档位（reasoning_effort / reasoningEffort）与 reasoning.effort 时，
 * 删掉 reasoning.effort、保留顶层档位；reasoning 里的其它键（如 summary）原样保留，
 * 变空才删掉整个 reasoning 对象。只出现一套时原样返回（不复制、不改字节）。
 *
 * @param {unknown} body 客户端请求体
 * @returns {object} 处理后的请求体（无重复时返回原对象）
 */
export function normalizeDuplicateReasoning(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return body;
    }
    let hasTopLevel = false;
    if (Object.prototype.hasOwnProperty.call(body, 'reasoning_effort') && body.reasoning_effort != null) {
        hasTopLevel = true;
    } else if (Object.prototype.hasOwnProperty.call(body, 'reasoningEffort') && body.reasoningEffort != null) {
        hasTopLevel = true;
    }
    if (!hasTopLevel) {
        return body;
    }
    const reasoning = body.reasoning;
    if (!reasoning || typeof reasoning !== 'object' || Array.isArray(reasoning)) {
        return body;
    }
    if (!Object.prototype.hasOwnProperty.call(reasoning, 'effort') || reasoning.effort == null) {
        return body;
    }
    const nextReasoning = { ...reasoning };
    delete nextReasoning.effort;
    const next = { ...body };
    if (Object.keys(nextReasoning).length > 0) {
        next.reasoning = nextReasoning;
    } else {
        delete next.reasoning;
    }
    return next;
}

export function registerProxy({ app, config, registry, scheduler, channelState, store, switchLog, waitQueue, externalInflight = null, accessHub = null, dailyCallCounter = null, sessionBinding = null, sessionContext = null }) {
    const routing = config.routing ?? {};
    // 会话 → 渠道绑定锁（02-17）：没注入就自己建一份（进程内共享，重启后第一单重绑）
    let bindingStore = sessionBinding;
    if (!bindingStore) {
        bindingStore = createSessionBinding();
    }
    // 会话 → 实际上下文样本：成功响应的 usage.prompt_tokens 用来校准下一轮字符估算
    let contextStore = sessionContext;
    if (!contextStore) {
        contextStore = createSessionContext();
    }
    /** 会话锁定渠道「此刻忙」的未命中原因：排队等位（不释放绑定）；其余原因按不可用释放改绑 */
    const SESSION_BIND_BUSY_REASONS = new Set(['inFlightFull', 'externalInflightFull', 'switching', 'activeBusy']);

    /** 渠道族键：与 channelState 同口径（测试桩没有该方法时退回 provider 本身） */
    function sessionFamilyOf(provider) {
        if (channelState && typeof channelState.familyKeyOf === 'function') {
            const key = channelState.familyKeyOf(provider);
            if (typeof key === 'string' && key !== '') {
                return key;
            }
        }
        if (provider === null || provider === undefined) {
            return '';
        }
        return String(provider);
    }

    /** 该渠道的会话锁位上限：按渠道并发上限算（与选路 tryAcquire 同口径） */
    function sessionSlotLimitOf(provider) {
        if (channelState && typeof channelState.maxInFlightOf === 'function') {
            const limit = Number(channelState.maxInFlightOf(provider));
            if (Number.isFinite(limit) && limit >= 1) {
                return Math.floor(limit);
            }
        }
        return 1;
    }

    /**
     * 记下成功响应的实际用量样本：上游返回的 prompt_tokens / completion_tokens / total_tokens
     * + 本轮原始字符粗估。下一轮同一会话选路时以返回 token 数为锚、只补新增内容粗估。
     * 没有会话 id / 没有 usage 时静默跳过（不覆盖旧样本）。
     *
     * @param {string} sessionIdValue 会话 id
     * @param {object} pickedValue 本轮选中的渠道（带 contextEstimate）
     * @param {object|null} usage 上游响应 usage
     */
    function noteSessionContext(sessionIdValue, pickedValue, usage) {
        if (!sessionIdValue || !usage) {
            return;
        }
        const estimate = Number(pickedValue?.contextEstimate);
        if (!Number.isFinite(estimate) || estimate <= 0) {
            return;
        }
        contextStore.note(sessionIdValue, {
            promptTokens: usage.prompt_tokens,
            completionTokens: usage.completion_tokens,
            totalTokens: usage.total_tokens,
            estimate
        });
    }

    /**
     * 整数参数取值：库不可用降级到 config.json 时可能是手填的非数字。
     * 只把「非数字」回落缺省，0 原样保留 —— 0 在这几个参数上有明确语义
     * （maxInFlightPerChannel=0 = 一个都不接、queueMaxDepthPerChannel=0 = 队列立即满），
     * 不能悄悄改成别的值把「关掉」变成「打开」。
     */
    function intOr(value, fallback) {
        const num = Number(value);
        if (!Number.isFinite(num) || num < 0) {
            return fallback;
        }
        return Math.floor(num);
    }

    /**
     * 秒数参数取值：0 是合法值（如慢检测关掉、渠道不退避），只挡非数字。
     * 直接 Math.max(0, NaN) 得 NaN，喂给 setTimeout 会当 0 立即触发——
     * 慢检测被配成非数字时每个请求都会被「秒判超时」，比回落缺省坏得多。
     */
    function seconds(value, fallback) {
        const num = Number(value);
        if (!Number.isFinite(num) || num < 0) {
            return fallback;
        }
        return num;
    }

    /**
     * 池组来源：接入层启用时用 hub 合并视图（成员 provider 是 `接入id::渠道id` 复合键），
     * 否则沿用 Agent2API 注册表（单测与未接接入层的部署）。
     */
    function poolsOf() {
        if (accessHub && typeof accessHub.getPools === 'function') {
            const pools = accessHub.getPools();
            return Array.isArray(pools) ? pools : [];
        }
        const pools = registry.getPools?.();
        return Array.isArray(pools) ? pools : [];
    }

    /**
     * 账号清单来源：与池组同口径（hub 合并视图 / 注册表）。
     */
    function accountsOf() {
        if (accessHub && typeof accessHub.snapshot === 'function') {
            const accounts = accessHub.snapshot()?.accounts;
            return Array.isArray(accounts) ? accounts : [];
        }
        const accounts = registry.state?.accounts;
        return Array.isArray(accounts) ? accounts : [];
    }

    /**
     * 锁的作用域：'account' = 只锁这一个号（现状）；'channelEgress' = 锁「同渠道 + 同出口」下的全部号。
     * 只认这两个值，拼错 / 缺省一律按 'account'（保守：宁可少锁，不要误伤同渠道别的出口）。
     */
    function lockScope() {
        return String(routing.lockScope ?? 'account') === 'channelEgress' ? 'channelEgress' : 'account';
    }

    /**
     * 同渠道 + 同出口的其它账号 id（现算，不缓存）。
     *
     * 口径见 egressScope.js：账号的 provider 与它同族（familyKey 归一），且出口键相同。
     * 出口是账号自己的属性，所以成员会随账号改代理配置而变 —— 每次失败落地现算一次。
     *
     * @param {string} provider 复合渠道键（接入id::渠道id）
     * @param {string} accountId 本账号 id（不含在结果里）
     * @returns {{egress: string, siblings: string[]}}
     */
    function egressScopeFor(provider, accountId) {
        return egressScopeOf({
            accounts: accountsOf(),
            provider,
            accountId,
            familyKeyOf: (channel) => channelState.familyKeyOf(channel),
            scope: lockScope()
        });
    }

    /**
     * 该渠道除了这个条目之外，还有没有能接活的条目（条目熔断的护栏用）。
     *
     * 口径与调度器的硬门槛大致对齐：池里同渠道的其它模型、目录里启用、没被条目排除、
     * 没被自动停用，且至少有一个号能过门卫。不做档位 / 视觉 / 工具收窄 —— 熔断只是
     * 「这个条目不行了，让位给别的」，别的条目能不能接这一单由调度器那一刻再判。
     */
    function hasOtherServableEntry(provider, model) {
        const now = Date.now();
        const accountById = new Map(accountsOf().map(account => [account.id, account]));
        const enabled = (candidate) => {
            if (accessHub && typeof accessHub.isModelEnabled === 'function') {
                return accessHub.isModelEnabled(provider, candidate) !== false;
            }
            return registry.isModelEnabled?.(provider, candidate) !== false;
        };
        const routable = (account) => {
            if (accessHub && typeof accessHub.isAccountRoutable === 'function') {
                return accessHub.isAccountRoutable(account) !== false;
            }
            return registry.isAccountRoutable?.(account) !== false;
        };
        for (const pool of poolsOf()) {
            for (const member of pool.members ?? []) {
                if (member.provider !== provider || member.model === model) {
                    continue;
                }
                if (!enabled(member.model)) {
                    continue;
                }
                if (channelState.isModelExcluded(provider, member.model, now)) {
                    continue;
                }
                if (modelDisableStore.isDisabled(provider, member.model)) {
                    continue;
                }
                const usable = (member.accounts ?? []).some(accountId => {
                    const account = accountById.get(accountId);
                    if (!account) {
                        return false;
                    }
                    if (channelState.accountBlockReason(account, now)) {
                        return false;
                    }
                    return routable(account);
                });
                if (usable) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * 重试预算：滑动窗口里重试数不超过总请求数的比例，超了不再重试。
     * 上游整体抖动时，每个请求都换渠道重试会把负载放大数倍，反而把上游压死。
     * 参数现读（readParams）：管理台热改 ratio / windowMs 立即生效，不用重启。
     *
     * 数值兜底：库不可用降级到 config.json 时可能读到非数字。ratio=NaN 会让
     * `Math.max(3, NaN)` 得 NaN，`retries < NaN` 恒 false → 所有重试都被 429 拦死；
     * windowMs=NaN 会让窗口永不过期（events 无限增长）。两处都必须给合法缺省。
     */
    function retryBudgetParams() {
        const ratio = Number(routing.retryBudgetRatio ?? 0.2);
        return {
            ratio: Number.isFinite(ratio) && ratio >= 0 ? ratio : 0.2,
            windowMs: seconds(routing.retryBudgetWindowSec, ROUTING_DURATION_DEFAULTS.retryBudgetWindowSec) * 1000
        };
    }
    const retryBudget = createRetryBudget({
        ...retryBudgetParams(),
        readParams: retryBudgetParams
    });

    /** 能力未声明这类目录问题排除久一点：模型目录 3 小时一轮，期间重试也白搭 */
    const CAPABILITY_EXCLUDE_SEC = FIXED_FAILURE_SEC.routeEmptyCapabilityExclude;

    /**
     * 失败决策的人话原因：随锁一起写进状态，管理台「锁与冷却」页直接展示，不再按剩余时长猜。
     */
    function failureReason(decision) {
        // 渠道规则自带原因（如「loomy 上游 4xx（锁号 4 小时 + 渠道退避 2 小时）」）优先，
        // 不再按 generic kind 猜一个不准的文案
        if (typeof decision.reason === 'string' && decision.reason !== '') {
            return decision.reason;
        }
        switch (decision.kind) {
            case 'rateLimit':
                return '429 限流';
            case 'modelRateLimit':
                return '429 模型级限流（只排除该号 × 该模型）';
            case 'quota':
                return '额度耗尽';
            case 'auth':
                return '401/403 凭证被拒';
            case 'permanent':
                return '403 永久失效（套餐/凭证/封禁）';
            case 'regionBlocked':
                return '403 区域限制（换渠道重试）';
            case 'modelRestricted':
                return '号×模型不可用（换渠道重试）';
            case 'feature':
                return '403 特性限制（不支持工具，换渠道重试）';
            case 'upstreamBusy':
                return '403 上游繁忙（换号重试）';
            case 'upstreamOverloaded':
                return '上游过载（换渠道重试）';
            case 'modelCapacity':
                return '模型容量满（排除条目后换渠道重试）';
            case 'channelFreeze':
                return '40302 风控（锁号+冻渠道）';
            case 'timeout':
                return '上游响应超时';
            case 'network':
                return '连接失败';
            case 'serverError':
                return '5xx 上游故障';
            case 'routeEmptyCapability':
                return 'route_empty 能力未声明';
            case 'routeEmptyOther':
                return 'route_empty 条目排除';
            case 'visionUnsupported':
                return '图片能力不可用（上传失败 / 不支持图片输入）';
            case 'channelIncompatible':
                return '渠道参数 / 上下文不兼容（换渠道重试）';
            case 'contentRefused':
                return '内容审核拒答（不锁号，条目排除后换渠道重试）';
            case 'channelBusy':
                return '入口并发已满（渠道退避，换渠道重试）';
            default:
                return '上游失败冷却';
        }
    }

    /**
     * 流式错误帧处置的日志文案：按失败决策实际落地的惩罚写人话（退避渠道 / 排除条目 / 冷却号）。
     * 首帧错误帧（换渠道重试）与流内错误帧（本单只能失败收口）共用。
     */
    function streamPunishText(decision) {
        if (decision.channelBackoffSec !== null) {
            return `已退避该渠道 ${decision.channelBackoffSec} 秒`;
        }
        if (decision.modelExcludeSec !== null) {
            return `已排除该「渠道 × 模型」条目 ${decision.modelExcludeSec} 秒`;
        }
        if (decision.accountCooldownSec !== null) {
            return `已冷却该号 ${Math.round(Number(decision.accountCooldownSec))} 秒`;
        }
        return '已记录失败';
    }

    /**
     * 把失败决策落到状态上：冷却账号 / 退避渠道 / 打特性标记 / 排除模型条目。
     */
    function applyFailureDecision(picked, decision) {
        // 条目级熔断（2026-12-11 新增，通用）：同一「渠道 × 模型」被上游反复明确拒绝时，
        // 只摘这个条目，不锁号、不退避渠道、不计 429 升级 —— 否则一条必挂的模型会把同渠道里
        // 能用的模型一起罚下场（实测 minimax-code 的 MiniMax-M4 每次撞都把整条渠道打死）。
        // 跨时段累计够久再升级成自动停用（要人工恢复）。口径与阈值见 entryFuse.js 与
        // shared/failureDurations.js 的 ENTRY_FUSE_POLICY。
        const fuse = entryFuse.note({
            provider: picked.provider,
            model: picked.model,
            accountId: picked.accountId,
            decision,
            hasOtherEntry: () => hasOtherServableEntry(picked.provider, picked.model)
        });
        if (fuse.level >= 1) {
            const excludeReason = `条目熔断：${fuse.hits} 次被上游明确拒绝、涉及 ${fuse.accounts} 个号（只排除该条目，不罚渠道）`;
            channelState.excludeModel(picked.provider, picked.model, ENTRY_FUSE_POLICY.excludeSec, excludeReason);
            logLine('proxy', `${excludeReason}：${picked.provider} ${picked.model}`);
            if (fuse.level >= 2) {
                const disableReason = `${fuse.hits} 次被上游明确拒绝、涉及 ${fuse.accounts} 个号、熔断 ${fuse.trips} 次（跨时段累计）`;
                modelDisableStore.disable({
                    provider: picked.provider,
                    model: picked.model,
                    reason: disableReason,
                    hits: fuse.hits,
                    accounts: fuse.accounts,
                    trips: fuse.trips
                }).catch(error => {
                    logLine('proxy', `条目自动停用落库失败：${picked.provider} ${picked.model}：${error?.message || String(error)}`);
                });
                logLine('proxy', `条目自动停用：${picked.provider} ${picked.model}（${disableReason}）`);
            }
            return;
        }
        const reason = failureReason(decision);
        // 失败后独立加一把换号锁（与账号锁无关）：锁期内同渠道不换号，请求只能换渠道。
        // 纯客户端错误不罚渠道（判据见 shouldPunishChannel）。
        // 「号 × 模型不可用」例外：它不是整条渠道的问题，同渠道换个号可能就能接
        // （不同号订阅不同模型 / 开通不同规格档），先让本单在同渠道内换号，穷尽后再靠选路自然跨渠道；
        // 排除状态只落在（账号 × 模型）上，不会反复撞同一个号。
        if (shouldPunishChannel(decision) && decision.kind !== 'modelRestricted') {
            channelState.lockSwitch(
                picked.provider,
                seconds(routing.callFailSwitchLockSec, ROUTING_DURATION_DEFAULTS.callFailSwitchLockSec),
                '调用失败锁换号'
            );
        }
        // 网关限制器把组内账号拦下（503）：不锁号、不退避渠道、不加失败换号锁，但换号锁至少 1 小时（`02-16`）。
        // 只挡换号不挡现有活跃号接单；lockSwitch 只取更晚到期时间，不会缩短已有更长的锁。
        if (decision.kind === 'gatewayLimiterBlocked') {
            channelState.lockSwitch(
                picked.provider,
                FIXED_FAILURE_SEC.blockedSwitchLockSec,
                '网关限制器拦下：换号锁至少 1 小时'
            );
        }
        // 出口级锁只对「上游按 IP 判」的限流生效（429 真限流）。
        // 额度耗尽（402）、凭证失效（401）、特性限制都是账号自身状态，跟出口无关 ——
        // 按出口锁会误伤同出口上额度正常 / 凭证完好的兄弟号。
        const egressScoped = decision.kind === 'rateLimit' && lockScope() === 'channelEgress';
        const egressScope = egressScoped
            ? egressScopeFor(picked.provider, picked.accountId)
            : { egress: '', siblings: [] };
        if (decision.accountCooldownSec !== null) {
            channelState.cooldownAccount(
                picked.provider,
                picked.accountId,
                decision.accountCooldownSec,
                reason,
                Date.now(),
                egressScope
            );
        }
        // 429 升级：多个号一起撞限流才说明这条渠道结构性不够用，别每个号挨个试一遍；
        // 单个号撞不停只是它自己被限流，按上游给的恢复时间冷却即可（见 channelState.noteRateLimit）。
        // 账号门槛按族内可服务号数收敛（picked.familyAccountCount）：族里只剩 1 个号能接单时，
        // 按配置的「≥2 个号」永远升不了级，等于把升级规则关死。
        if (decision.kind === 'rateLimit') {
            const familyAccountCount = Number(picked.familyAccountCount) || 0;
            const strike = channelState.noteRateLimit(picked.provider, picked.accountId, Date.now(), {
                accountPoolSize: familyAccountCount
            });
            if (strike.escalated) {
                const blockSec = seconds(routing.rateLimitEscalateBlockSec, ROUTING_DURATION_DEFAULTS.rateLimitEscalateBlockSec);
                const channelSec = seconds(routing.rateLimitEscalateChannelBackoffSec, ROUTING_DURATION_DEFAULTS.rateLimitEscalateChannelBackoffSec);
                // 锁的是「当前这个号」，但计数是渠道级的（可能是别的号先撞的）——
                // 原因文案写明「代渠道受罚」，运维看得出这是渠道级判断落到号上
                const poolNote = strike.accountPoolSize > 0 && strike.accountThreshold < Number(routing.rateLimitEscalateAccounts ?? DEFAULTS.routing.rateLimitEscalateAccounts)
                    ? `（族内可服务 ${strike.accountPoolSize} 个号，账号门槛按 ${strike.accountThreshold} 个号判）`
                    : '';
                const reason = `429 升级锁号：该渠道最近窗口内第 ${strike.strikes} 次限流、涉及 ${strike.accounts} 个号${poolNote}（代渠道受罚）`;
                channelState.cooldownAccount(picked.provider, picked.accountId, blockSec, reason, Date.now(), egressScope);
                // 整条渠道一起歇：换同渠道其它号只是换个号撞同一堵墙；0 = 不退避渠道
                if (channelSec > 0) {
                    channelState.backoffChannel(picked.provider, channelSec, reason);
                }
                logLine('proxy', `429 升级锁号：${picked.provider} 最近窗口内第 ${strike.strikes} 次限流（涉及 ${strike.accounts} 个号${poolNote}），锁当前号（代渠道受罚）${Math.round(blockSec / 60)} 分钟`
                    + (channelSec > 0 ? `，渠道退避 ${Math.round(channelSec / 60)} 分钟` : '，渠道不退避'));
            }
        }
        if (decision.channelBackoffSec !== null) {
            channelState.backoffChannel(picked.provider, decision.channelBackoffSec, reason);
        }
        // 入口并发已满的升级：窗口内连续被拒满规定次数，说明入口长时间满载，
        // 起步的短退避不够用，改成整段长退避（backoffChannel 只取更晚的到期时间，这里直接覆盖起步档）。
        // 只有被入口真的拒掉才计次；预检拦下的请求没发出去，不算。
        if (decision.kind === 'channelBusy' && externalInflight) {
            // 入口闸按裸渠道 id 配目标，被拒计数与文案都按裸 id 查（状态仍写复合键）
            const externalChannelId = rawChannelIdOf(picked.provider);
            const strike = externalInflight.noteRejection(externalChannelId);
            if (strike.escalated) {
                const escalateSec = EXTERNAL_INFLIGHT_POLICY.escalateBackoffSec;
                const label = targetOf(externalChannelId)?.label ?? picked.provider;
                const escalateReason = `${label} 入口持续满载：${Math.round(EXTERNAL_INFLIGHT_POLICY.escalateWindowSec / 60)} 分钟内第 ${strike.strikes} 次被拒`
                    + `（渠道退避升到 ${Math.round(escalateSec / 60)} 分钟，本单换渠道重试）`;
                channelState.backoffChannel(picked.provider, escalateSec, escalateReason);
                logLine('proxy', `入口并发满升级退避：${picked.provider} ${escalateReason}`);
            }
        }
        if (decision.featureBlock) {
            channelState.blockFeature(picked.provider, picked.accountId, decision.featureBlock, decision.featureBlockSec, reason);
        }
        if (decision.modelExcludeSec !== null) {
            // 变量别叫 seconds：同名的配置取值帮手在同一个闭包里，局部遮蔽容易看走眼
            const excludeSec = decision.capabilityUnknown ? CAPABILITY_EXCLUDE_SEC : decision.modelExcludeSec;
            channelState.excludeModel(picked.provider, picked.model, excludeSec, reason);
        }
        // 号 × 模型排除：只挡这个号在这个模型上的服务，同号其他模型、同渠道其他号照常
        if (decision.accountModelExcludeSec !== null) {
            channelState.excludeAccountModel(
                picked.provider,
                picked.accountId,
                picked.model,
                decision.accountModelExcludeSec,
                reason
            );
        }
        // 图片能力屏蔽：只挡带图请求，不动账号 / 渠道（纯文本照常服务）。
        // 插件级失败按整条渠道记（'*'），上游明确说模型不支持图片的只记该条目。
        if (decision.kind === 'visionUnsupported') {
            const scope = decision.visionScope === 'provider' ? '*' : picked.model;
            channelState.blockVision(picked.provider, scope, decision.visionBlockSec ?? 0, reason);
            logLine('proxy', `图片能力屏蔽 ${Math.round(Number(decision.visionBlockSec ?? 0) / 60)} 分钟：`
                + `${picked.provider} ${scope === '*' ? '整条渠道' : picked.model}（${reason}）`);
        }
        // 上下文上限：只对超过上限的请求跳过该条目，小请求照常用
        if (decision.kind === 'channelIncompatible' && decision.contextCapTokens) {
            channelState.capContext(
                picked.provider,
                picked.model,
                decision.contextCapTokens,
                decision.contextCapSec ?? 0,
                reason
            );
            logLine('proxy', `上下文上限 ${decision.contextCapTokens} token：${picked.provider} ${picked.model}`
                + `（${Math.round(Number(decision.contextCapSec ?? 0) / 3600 * 10) / 10} 小时内超过上限的请求绕开该条目）`);
        }
    }

    /**
     * 把上游错误回给客户端：只带状态码与裁剪后的 code / message。
     * 不透传整个正文 —— 上游错误里可能带账号名之类不该外泄的信息。
     */
    function sendUpstreamError(reply, status, bodyText) {
        const parsed = parseErrorBody(bodyText);
        const message = maskPhoneInText(parsed?.message || bodyText || '上游错误');
        // code 也来自上游：同样截断，避免异常长的字段把响应体撑大
        const code = String(parsed?.code || `upstream_${status}`).slice(0, 80);
        let httpStatus = 502;
        if (status >= 400 && status <= 599) {
            httpStatus = status;
        }
        reply.code(httpStatus).send({
            error: {
                message: message.slice(0, 200),
                type: 'upstream_error',
                code
            }
        });
    }

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * 请求 ID：一次对外请求一个串，请求流水与换号流水都带它，两边能对上。
     */
    function newRequestId() {
        const stamp = Date.now().toString(36);
        const rand = Math.random().toString(36).slice(2, 8);
        return `req-${stamp}-${rand}`;
    }

    function noChannelError(poolModel) {
        return {
            error: {
                message: `没有可用渠道承接 ${poolModel}（并发 / 冷却 / 换号约束）`,
                type: 'router_no_channel',
                code: 'no_channel'
            }
        };
    }

    function upstreamError(poolModel, error) {
        return {
            error: {
                message: `上游转发失败：${maskPhoneInText(error ?? '未知')}`,
                type: 'upstream_error',
                code: 'upstream_error'
            }
        };
    }

    /** 排队失败：队列满 / 排队超时。 */
    function queueError(poolModel, error) {
        if (error?.code === 'QUEUE_FULL') {
            return {
                error: {
                    message: `排队已满，暂时接不了 ${poolModel}`,
                    type: 'router_queue_full',
                    code: 'queue_full'
                }
            };
        }
        // 服务关闭时回 503：说「排队超时」是误导（根本没排上队列）
        if (error?.code === 'QUEUE_CLOSED') {
            return {
                error: {
                    message: '服务正在停止，暂时接不了请求',
                    type: 'router_stopping',
                    code: 'service_stopping'
                }
            };
        }
        return {
            error: {
                message: `排队等待超时，暂时接不了 ${poolModel}`,
                type: 'router_queue_timeout',
                code: 'queue_timeout'
            }
        };
    }

    /** 重试预算用尽：窗口内重试占比超限。 */
    function retryBudgetError(poolModel) {
        return {
            error: {
                message: `重试预算用尽，暂时接不了 ${poolModel}，稍后再试`,
                type: 'router_retry_budget',
                code: 'retry_budget_exhausted'
            }
        };
    }

    /**
     * 对外模型清单:只下发一个统一代理模型(2026-11-30 起)。
     * 规格取所有池条目的最大值 —— 与调度器「先按档位筛成员」同一口径。
     * source_model 只给面板按网关原组补成员清单用,不参与选路。
     * 能力位按成员目录自算（见 publicModelCapabilities），不照抄网关池组条目。
     */
    function memberCatalogEntryOf(provider, model) {
        // 目录来源与池组同口径：接入层用 hub 合并目录（provider 是复合键），否则读注册表目录
        const providers = accessHub && typeof accessHub.snapshot === 'function'
            ? accessHub.snapshot()?.modelCatalog?.providers
            : registry.state?.modelCatalog?.providers;
        if (!Array.isArray(providers) || providers.length === 0) {
            return null;
        }
        const providerId = String(provider ?? '').toLowerCase();
        const modelKey = String(model ?? '').toLowerCase();
        for (const item of providers) {
            if (String(item?.id ?? '').toLowerCase() !== providerId) {
                continue;
            }
            for (const entry of item.models ?? []) {
                if (String(entry?.id ?? '').toLowerCase() === modelKey) {
                    return entry;
                }
            }
            return null;
        }
        return null;
    }

    /**
     * 人工视觉三态：'on' 强制有 / 'off' 强制无 / null 跟随目录。
     * 名单每次现读配置：保存后热生效，不在工厂函数里读死。
     */
    function visionManualOf(provider) {
        // 人工名单按裸渠道 id 配；接入层的目录条目带复合键，这里剥掉接入前缀再查
        const id = rawChannelIdOf(provider);
        const enabled = Array.isArray(routing.visionEnabledProviders) ? routing.visionEnabledProviders : [];
        if (enabled.includes(id)) {
            return 'on';
        }
        const disabled = Array.isArray(routing.visionDisabledProviders) ? routing.visionDisabledProviders : [];
        if (disabled.includes(id)) {
            return 'off';
        }
        return null;
    }

    /**
     * 人工工具三态：'on' 强制支持 / 'off' 强制不支持 / null 跟随目录。
     * 与调度器同一口径（人工 > 目录；运行时账号标记由调度器逐号跳过）。
     */
    function toolManualOf(provider) {
        // 人工名单按裸渠道 id 配（与 scheduler 同口径）
        const id = rawChannelIdOf(provider);
        const enabled = Array.isArray(routing.toolEnabledProviders) ? routing.toolEnabledProviders : [];
        if (enabled.includes(id)) {
            return 'on';
        }
        const disabled = Array.isArray(routing.toolDisabledProviders) ? routing.toolDisabledProviders : [];
        if (disabled.includes(id)) {
            return 'off';
        }
        return null;
    }

    /** 某个目录条目此刻能不能接带工具的请求：人工三态优先，否则看目录 supportsToolCall。 */
    function toolUsableOf(entry) {
        const manual = toolManualOf(entry?.provider);
        if (manual === 'off') {
            return false;
        }
        if (manual === 'on') {
            return true;
        }
        return entry?.supportsToolCall === true;
    }

    app.get('/v1/models', async () => {
        // 接入层一个候选都没有（全部停用 / 还没同步）时不要下发模型：
        // 否则客户端拿到模型后每次请求都会被选路 429，比空清单更误导
        if (accessHub && accessHub.getPools().length === 0) {
            return { object: 'list', data: [] };
        }
        const list = (Array.isArray(registry.state?.publicModels) ? registry.state.publicModels : [])
            .filter(entry => entry && entry.id);

        // 成员能力自算：把池组成员逐个按「渠道 × 模型」查目录。
        // 一个成员都查不到 = 目录没同步完 / 名单对不上 → 回落旧口径。
        // 池列表与成员目录同源（接入层用 hub 的复合键池组，否则用注册表池组）。
        const memberEntries = [];
        /** 池成员原始清单：自动拼对外模型 id / 名字用（publicModelIdentity） */
        const poolMembers = [];
        /** 池里是否有「不靠 Agent2API 网关目录」的成员（其它接入的复合键） */
        let hasOtherAccessMember = false;
        for (const pool of poolsOf()) {
            for (const member of pool.members ?? []) {
                poolMembers.push(member);
                const memberAccess = accessIdOf(member.provider);
                if (memberAccess && memberAccess !== 'agent2api') {
                    hasOtherAccessMember = true;
                }
                const entry = memberCatalogEntryOf(member.provider, member.model);
                if (entry) {
                    memberEntries.push(entry);
                }
            }
        }
        // 何时回落成员目录：publicModels 只是 Agent2API 注册表从网关同步来的池条目，
        // 网关没起 / 还没同步完时它是空的 —— 但只有「池里有别的接入的成员」时才能确认
        // 这不是「一个候选都没有」：其它接入（zcode2api 等）照样能接活。
        // 池里全是 Agent2API 成员、publicModels 又空，说明网关本身还没同步完，
        // 照旧回空清单（客户端拿到模型后只会全 429）。
        const fallbackToMembers = list.length === 0 && hasOtherAccessMember && memberEntries.length > 0;
        if (list.length === 0 && !fallbackToMembers) {
            return { object: 'list', data: [] };
        }
        // 能力位字段名两套：网关下发的池条目是 snake_case，成员目录是契约的 camelCase（能力位已摊到顶层）。
        const everyOf = (gatewayKey, memberKey) => {
            if (!fallbackToMembers) {
                return list.every(entry => entry?.[gatewayKey] === true);
            }
            return memberEntries.every(entry => entry?.[memberKey] === true);
        };
        // 名称沿用池条目（去掉开头的 1M）；兜底路径没有池条目，留空让下面回落统一 id
        const baseName = list.length > 0 ? String(list[0].name || '').replace(/^1M/, '').trim() : '';

        // 对外模型 id / 显示名 / 广告规格：页面「对外模型」可改（存 routing，保存即生效）。
        // 每次请求现读 routing —— registerProxy 拿的是同一个 config.routing 对象引用，
        // 保存走 Object.assign 原地更新，不用重启。id / 名字留空 = 按池成员自动拼：
        // 池里有哪些模型名字就长什么样，模型升级换代不用改配置。
        // 优先级：页面填的 > 自动拼 > 兜底通用名（A2A-pool）。
        const autoIdentity = buildPublicModelIdentity(poolMembers, {
            aliases: routing.modelAliases,
            includeFlagship: routing.publicModelIncludeFlagship === true
        });
        const publicId = String(routing.publicModelId ?? '').trim() || autoIdentity.id || FALLBACK_PUBLIC_MODEL_ID;
        const publicName = String(routing.publicModelName ?? '').trim();
        const maxInput = intOr(routing.publicModelMaxInputTokens, PUBLIC_MAX_INPUT_TOKENS_DEFAULT) || PUBLIC_MAX_INPUT_TOKENS_DEFAULT;
        const maxOutput = intOr(routing.publicModelMaxOutputTokens, PUBLIC_MAX_OUTPUT_TOKENS_DEFAULT) || PUBLIC_MAX_OUTPUT_TOKENS_DEFAULT;

        // 人工标「有视觉」的渠道：先把目录的 false 提升为 true，再算并集；
        // 人工标「无视觉」/ 运行时屏蔽的成员不参与并集。
        const visionEntries = memberEntries.map(entry => (
            visionManualOf(entry?.provider) === 'on' ? { ...entry, supportsImages: true } : entry
        ));
        const { images, toolCall } = publicModelCapabilities(visionEntries, list[0] ?? null, entry => (
            visionManualOf(entry.provider) !== 'off'
            && !channelState.isVisionBlocked(String(entry.provider ?? ''), String(entry.id ?? ''))
        ), entry => toolUsableOf(entry));
        return {
            object: 'list',
            data: [{
                object: 'model',
                id: publicId,
                // 显示名优先级：页面填的 > 自动拼的版本名 > 池条目名 > id
                name: publicName || autoIdentity.name || baseName || publicId,
                created: 0,
                kind: 'chat',
                owned_by: 'routing-group',
                routing_group: true,
                is_default: true,
                source_model: String(list[0]?.id || ''),
                max_input_tokens: maxInput,
                max_output_tokens: maxOutput,
                supports_images: images,
                supports_reasoning: everyOf('supports_reasoning', 'supportsReasoning'),
                supports_tool_call: toolCall,
                supports_video: everyOf('supports_video', 'supportsVideo'),
                input_modalities: ['text', ...(images ? ['image'] : [])]
            }]
        };
    });

    app.post('/v1/chat/completions', async (request, reply) => {
        const body = request.body ?? {};
        // 请求体必须是 JSON 对象：Fastify 会把数组 / 字符串 / 数字也解析成 body，
        // 原样透传给上游只会换回一句看不懂的上游 400，还白占一次并发位与一次账号调用。
        // 这里直接按客户端错误回 400（OpenAI 兼容形状），不罚渠道、不重试。
        if (typeof body !== 'object' || Array.isArray(body)) {
            return reply.code(400).send({
                error: {
                    message: '请求体必须是 JSON 对象（chat/completions 的 body）',
                    type: 'invalid_request_error',
                    code: 'invalid_body'
                }
            });
        }
        // model 来自客户端：错误文案、换号流水、请求流水内存环形都带它，超长串会把内存与日志顶起来
        const poolModel = String(body?.model ?? '').slice(0, CLIENT_MODEL_MAX_LEN);
        // 本轮是否带图：选出站渠道时已经筛过视觉，失败分类还要用它区分「图片能力失败」和普通 5xx
        const needsImages = requestNeedsImages(body);
        const deadline = Date.now() + seconds(routing.queueTimeoutSec, ROUTING_DURATION_DEFAULTS.queueTimeoutSec) * 1000;
        const maxAttempts = Math.max(1, intOr(routing.proxyAttempts, 3));
        // 候选名单（第二梯队）：正常渠道繁忙时接；旧键 fallbackProviders 只做读取兼容，
        // 保存后统一写 candidateProviders（迁移见 routingStore 的 normalizeRouting）。
        let candidateList = routing.candidateProviders;
        if (!Array.isArray(candidateList)) {
            candidateList = routing.fallbackProviders;
        }
        const candidateEnabled = Array.isArray(candidateList) && candidateList.length > 0;
        // 备选名单（第三梯队）：候选也接不住时接
        const backupList = Array.isArray(routing.backupProviders) ? routing.backupProviders : [];
        const backupEnabled = backupList.length > 0;
        const requestId = newRequestId();
        // 会话标识：整个请求只解析一次，会话锁（02-17）与请求流水共用同一份
        const sessionId = sessionIdOf(request, body);
        // 同会话上一单成功响应的实际上下文样本（没有就 null，调度器按字符估算）
        const contextSample = contextStore.lookup(sessionId);
        // 新会话选路的渠道会话锁位门卫：渠道已绑定的会话数 >= 并发上限时本轮不出票
        let sessionHeldGate = null;
        if (sessionId) {
            sessionHeldGate = (provider) => bindingStore.heldOf(sessionFamilyOf(provider));
        }
        let attempt = 0;
        let lastError = null;
        // 上一轮尝试的现场：用来判「这次换号是不是上一轮失败带出来的」
        let prev = null;
        // 空转计数：只数「换号锁没拿到」这一种（换号要求处理中清零，等清零只能短自旋），
        // 占不到位一律回队列排队，不再原地自旋把刚被唤醒的排队者饿死
        let spins = 0;
        // 是否被队列唤醒过：唤醒的那一次要放行到选路，不能再被队首门挡回去（否则互等）
        let wokeOnce = false;
        // 本单已被网关限制器拦下的「渠道|账号」：这类 503 不锁号、不退避渠道，
        // 不记住的话下一次重试会选中同一条渠道同一个号，对着一个空号连打（实测一单 4~5 次）。
        const limiterBlockedKeys = new Set();
        // 本单已撞过「渠道参数 / 上下文不兼容」的「渠道|模型」条目：400 类错误不锁号也不退避渠道，
        // 不排除条目的话同一条重试预算内会原样重撞（tabbit 工具预算 / 豆包小请求 / codearts 10MiB 同款）。
        const excludedEntries = new Set();

        /**
         * 给选中的渠道换号 / 占并发位 / 续稳定锁。
         * 只做一次，不排队：调用方根据 ok 决定试候选梯队还是排队。
         * 换号成功后必须配对 completeSwitch 或 abortSwitch，漏一次该渠道会被永久判「换号进行中」。
         *
         * @param {object} picked 调度器选中的渠道
         * @returns {{ok: boolean, reason: string}} ok=true 表示并发位已占到
         */
        function acquirePick(picked) {
            let switchingBegun = false;
            if (picked.score === 2) {
                // 换号锁优先级最高（`02-15`）：beginSwitch 无绕锁参数，锁未释放一律抢不到
                if (!channelState.beginSwitch(picked.provider, Date.now())) {
                    return { ok: false, reason: 'switchLock' };
                }
                switchingBegun = true;
            }
            try {
                if (switchingBegun) {
                    channelState.completeSwitch(picked.provider, picked.accountId);
                    switchingBegun = false;
                    // 零额度 / 限制器拦下导致的换号：换到新号后换号锁至少 1 小时（`02-16`）。
                    // 走 lockSwitch 只补不缩：配置 switchLockSec 比 1 小时长时不缩短，也不绕 beginSwitch 的锁。
                    let switchReason = '';
                    if (picked.switchInfo && typeof picked.switchInfo.reason === 'string') {
                        switchReason = picked.switchInfo.reason;
                    }
                    if (LONG_SWITCH_LOCK_REASONS.includes(switchReason)) {
                        channelState.lockSwitch(
                            picked.provider,
                            FIXED_FAILURE_SEC.blockedSwitchLockSec,
                            `旧号${describeReason(switchReason)}，换号锁至少 1 小时`
                        );
                    }
                }
                // 并发上限：按渠道单独配的覆盖优先，没配跟随全局值（取法与选路淘汰同一份）
                if (!channelState.tryAcquire(picked.provider, channelState.maxInFlightOf(picked.provider))) {
                    return { ok: false, reason: 'inFlight' };
                }
            } finally {
                // 没走到 completeSwitch 的路径必须把 switching 标记清掉
                if (switchingBegun) {
                    channelState.abortSwitch(picked.provider);
                }
            }
            if (picked.score === 1) {
                channelState.activate(picked.provider, picked.accountId);
            } else if (picked.score === 0) {
                // 沿用现有活跃号：顺手续稳定锁，渠道一直有活干就一直不换号
                channelState.refreshSwitchLock(picked.provider);
            }
            // 会话锁（02-17）：每次请求都续期 / 新会话绑定到刚选中的渠道；同渠道内换账号不改绑
            if (sessionId) {
                bindingStore.bind(sessionId, picked.provider, picked.model, {
                    familyKey: sessionFamilyOf(picked.provider),
                    maxSessions: sessionSlotLimitOf(picked.provider)
                });
            }
            return { ok: true, reason: '' };
        }

        /** 这个会话当前是否已绑定渠道：绑定期间排队 / 自旋不许改走候选、备选梯队 */
        function sessionIsBound() {
            if (!sessionId) {
                return false;
            }
            return bindingStore.lookup(sessionId) !== null;
        }

        /**
         * 候选梯队选一次：正常渠道此刻接不住（并发满 / 换号锁被占 / 没号）时的第二梯队。
         * 只做「选路 + 换号 + 占位」，接不住返回 null；不排队、不加尝试次数。
         * 候选与正常渠道走同一套门卫与换号流程，不是特殊通道。
         *
         * @returns {object|null} 已占到并发位的 pick（带 candidateTier=true），接不住返回 null
         */
        function pickCandidateTier() {
            if (!candidateEnabled) {
                return null;
            }
            const picked = scheduler.select({
                pools: poolsOf(),
                accounts: accountsOf(),
                body,
                exclude: limiterBlockedKeys,
                excludeEntries: excludedEntries,
                channelTier: TIER_CANDIDATE,
                sessionHeldOf: sessionHeldGate,
                contextSample
            });
            if (!picked) {
                return null;
            }
            const acquired = acquirePick(picked);
            if (!acquired.ok) {
                return null;
            }
            picked.candidateTier = true;
            return picked;
        }

        /**
         * 备选梯队选一次：正常与候选梯队都接不住时的第三梯队。
         * 口径与候选梯队完全一致（同一套门卫 / 换号 / 占位），只是更靠后。
         *
         * @returns {object|null} 已占到并发位的 pick（带 backupTier=true），接不住返回 null
         */
        function pickBackupTier() {
            if (!backupEnabled) {
                return null;
            }
            const picked = scheduler.select({
                pools: poolsOf(),
                accounts: accountsOf(),
                body,
                exclude: limiterBlockedKeys,
                excludeEntries: excludedEntries,
                channelTier: TIER_BACKUP,
                sessionHeldOf: sessionHeldGate,
                contextSample
            });
            if (!picked) {
                return null;
            }
            const acquired = acquirePick(picked);
            if (!acquired.ok) {
                return null;
            }
            picked.backupTier = true;
            return picked;
        }

        /**
         * 选一个能立刻接的渠道：正常梯队 → 候选梯队 → 备选梯队。
         * 返回 null 表示三个梯队此刻都接不了，由调用方排队或 429。
         *
         * @returns {{picked: object|null, reason: string}} reason 供换号锁自旋判断
         */
        function selectAndAcquire() {
            // 1) 会话已绑定渠道（02-17）：只走锁定渠道 + 模型；渠道忙就排队等位，不切别的渠道；
            //    锁定渠道真不可用（退避 / 冷却 / 换号锁 / 没可用号 / 条目不可服务）才解绑并重新选路。
            if (sessionId) {
                const bound = bindingStore.lookup(sessionId);
                if (bound) {
                    const pinOut = {};
                    const pinned = scheduler.select({
                        pools: poolsOf(),
                        accounts: accountsOf(),
                        body,
                        exclude: limiterBlockedKeys,
                        excludeEntries: excludedEntries,
                        channelTier: TIER_NORMAL,
                        sessionPin: { provider: bound.provider, model: bound.model },
                        pinOut,
                        contextSample
                    });
                    if (pinned) {
                        const acquired = acquirePick(pinned);
                        if (acquired.ok) {
                            return { picked: pinned, reason: '' };
                        }
                        if (acquired.reason === 'inFlight') {
                            return { picked: null, reason: 'sessionBusy' };
                        }
                        return { picked: null, reason: acquired.reason };
                    }
                    let missReason = '';
                    if (typeof pinOut.reason === 'string') {
                        missReason = pinOut.reason;
                    }
                    if (SESSION_BIND_BUSY_REASONS.has(missReason)) {
                        return { picked: null, reason: 'sessionBusy' };
                    }
                    bindingStore.release(sessionId);
                }
            }
            const normal = scheduler.select({
                pools: poolsOf(),
                accounts: accountsOf(),
                body,
                exclude: limiterBlockedKeys,
                excludeEntries: excludedEntries,
                channelTier: TIER_NORMAL,
                sessionHeldOf: sessionHeldGate,
                contextSample
            });
            if (normal) {
                const acquired = acquirePick(normal);
                if (acquired.ok) {
                    return { picked: normal, reason: '' };
                }
                // 正常渠道要换号但锁被占 / 抢并发位失败：先往下顺延梯队，再决定排队
                const candidate = pickCandidateTier();
                if (candidate) {
                    return { picked: candidate, reason: '' };
                }
                const backup = pickBackupTier();
                if (backup) {
                    return { picked: backup, reason: '' };
                }
                return { picked: null, reason: acquired.reason };
            }
            // 正常梯队没有可服务候选（并发满 / 冷却 / 换号中 / 没号 / 会话锁位满）：直接交给候选梯队
            const candidate = pickCandidateTier();
            if (candidate) {
                return { picked: candidate, reason: '' };
            }
            // 候选梯队也接不住：交给备选梯队
            const backup = pickBackupTier();
            if (backup) {
                return { picked: backup, reason: '' };
            }
            return { picked: null, reason: 'noPick' };
        }

        // 本次请求进统计窗口（重试预算的分母）
        retryBudget.record(false);
        while (true) {
            let picked = null;
            // 1) 队列里还有人等：先试候选梯队（第二梯队），再试备选梯队（第三梯队），都接不住才排队。
            //    候选与备选渠道就是给「正常渠道繁忙」准备的：不等队列满 20 个、也不等排队 45 秒超时。
            //    会话已绑定渠道（02-17）时不走这一分支：会话只等自己锁定的渠道，不让别的渠道抢走。
            if (!wokeOnce && String(routing.overflowPolicy ?? 'queue') === 'queue' && waitQueue.depth() > 0 && !sessionIsBound()) {
                picked = pickCandidateTier();
                if (!picked) {
                    picked = pickBackupTier();
                }
                if (!picked) {
                    if (Date.now() >= deadline) {
                        return reply.code(429).header('retry-after', String(Math.max(1, Math.ceil((deadline - Date.now()) / 1000)))).send(noChannelError(poolModel));
                    }
                    try {
                        await waitQueue.wait({
                            timeoutMs: Math.max(1, deadline - Date.now()),
                            maxDepth: intOr(routing.queueMaxDepthPerChannel, 20)
                        });
                        wokeOnce = true;
                    } catch (error) {
                        const code = error?.code === 'QUEUE_CLOSED' ? 503 : 429;
                        return reply.code(code).header('retry-after', String(Math.max(1, Math.ceil((deadline - Date.now()) / 1000)))).send(queueError(poolModel, error));
                    }
                    continue;
                }
            }
            // 2) 正常渠道优先；正常接不住（并发满 / 换号锁被占 / 没号）再交给候选梯队。
            if (!picked) {
                const result = selectAndAcquire();
                picked = result.picked;
                if (!picked) {
                    // 换号锁被别的请求占着：短自旋等它释放，别直接排到队尾
                    if (result.reason === 'switchLock' && spins < MAX_SELECT_SPINS) {
                        spins += 1;
                        await sleep(20);
                        continue;
                    }
                    if (String(routing.overflowPolicy ?? 'queue') !== 'queue' || Date.now() >= deadline) {
                        return reply.code(429).header('retry-after', String(Math.max(1, Math.ceil((deadline - Date.now()) / 1000)))).send(noChannelError(poolModel));
                    }
                    // 三个梯队都接不住：排队等位置（先进先出）
                    try {
                        await waitQueue.wait({
                            timeoutMs: Math.max(1, deadline - Date.now()),
                            maxDepth: intOr(routing.queueMaxDepthPerChannel, 20)
                        });
                        wokeOnce = true;
                    } catch (error) {
                        const code = error?.code === 'QUEUE_CLOSED' ? 503 : 429;
                        return reply.code(code).header('retry-after', String(Math.max(1, Math.ceil((deadline - Date.now()) / 1000)))).send(queueError(poolModel, error));
                    }
                    continue;
                }
            }
            // 3) 并发位已占到，转发这一单。
            //    换号 / 激活 / 续稳定锁已经在 acquirePick 里做完，这里只负责转发与收尾。
            try {
                // 位子已占到：排队身份用完，重试时按新请求重新排队（不插队）
                wokeOnce = false;
                // 梯队标记：请求流水 attempt 行带 candidate=true / backup=true，能看出这单由哪一梯队承接
                const candidateAttempt = picked.candidateTier === true;
                const backupAttempt = picked.backupTier === true;
                // 换号事件：拿到号就判这次是不是换了号（锁没拿到的不算，换号没发生）
                const event = buildSwitchEvent({ picked, prev, attempt, requestId, poolModel });
                if (event) {
                    switchLog.record(event);
                }
                const attemptStarted = Date.now();
                let outcome;
                try {
                    outcome = await forwardOnce({ body, picked, request, reply, attempt, requestId, switchEvent: event, needsImages, candidate: candidateAttempt, backup: backupAttempt, sessionId });
                } catch (error) {
                    // 转发里的未预期异常（适配器解析、凭据读取、序列化等）不能裸抛给 Fastify：
                    // 默认错误处理会把原始 message 回给客户端，里面可能带本机路径（如凭据文件 ENOENT）。
                    // 本地日志留全量（含堆栈），客户端只看固定文案；这次尝试也要落一条流水，审计不能凭空少一行。
                    logLine('proxy', `第 ${attempt + 1} 次转发异常：${error?.stack || error?.message || error}`);
                    store.record(attemptRecord({
                        started: attemptStarted,
                        body,
                        picked,
                        attempt,
                        status: 0,
                        error: '转发异常（详见服务日志）',
                        requestId,
                        switchEvent: event,
                        ...(sessionId ? { sessionId } : {}),
                        ...(candidateAttempt ? { candidate: true } : {}),
                        ...(backupAttempt ? { backup: true } : {})
                    }));
                    if (reply.sent) {
                        // 响应已经开始写（含 SSE hijack）：不能再写也不能换渠道重试；
                        // 兜底把 raw 收尾，避免 hijack 后抛错让客户端一直等一条永不结束的流。
                        try {
                            reply.raw.end();
                        } catch {
                            // 已经结束 / socket 已销毁
                        }
                        return;
                    }
                    outcome = { handled: false, error: '转发异常（详见服务日志）', status: 0 };
                }
                // 这一轮真的发出去了：空转计数归零，重试配额重新算
                spins = 0;
                if (outcome.handled) {
                    return;
                }
                lastError = outcome.error;
                // 网关限制器把组内唯一那个号拦下了：渠道没坏、号也只是没额度，但这一单别再打它。
                // 只记本单，不锁号、不退避渠道（其它请求仍可用余额回升后的号）。
                if (outcome.decision?.kind === 'gatewayLimiterBlocked') {
                    limiterBlockedKeys.add(channelAccountKey(picked.provider, picked.accountId));
                }
                // 渠道参数 / 上下文不兼容：条目没坏，只是接不了这一单的载荷——本单别再撞同一条目，换渠道继续。
                if (outcome.decision?.kind === 'channelIncompatible') {
                    excludedEntries.add(`${picked.provider}|${picked.model}`);
                }
                prev = {
                    provider: picked.provider,
                    account: picked.accountId,
                    model: picked.model,
                    error: outcome.error,
                    status: outcome.status ?? 0
                };
                // 不可重试（客户端参数错 / 凭证失效 / 网关自身 Key 失效）：原样回给客户端，不换渠道瞎试
                // 特性限制已改为可重试：打工具标记后换渠道继续（见 failurePolicy.js 的 feature 分支）
                if (outcome.decision && outcome.decision.retryable === false) {
                    if (outcome.decision.passthrough) {
                        sendUpstreamError(reply, outcome.status ?? 0, outcome.bodyText ?? outcome.error);
                        return;
                    }
                    break;
                }
                // 本单失败、准备换渠道重试：释放会话绑定，下一轮重新选路并改绑到新渠道（02-17）
                if (sessionId) {
                    bindingStore.release(sessionId);
                }
            } finally {
                channelState.release(picked.provider);
                // 空出一个位置：叫醒队首，别让对方干等到超时
                waitQueue.notifyOne();
            }
            attempt += 1;
            if (attempt >= maxAttempts) {
                // 重试穷尽：候选梯队每一次选路都已经先试过（正常接不住就交给候选），
                // 这里不再额外放「兜底请求」——候选不是请求失败的兜底，是正常渠道繁忙时的第二梯队。
                break;
            }
            // 重试预算：窗口内重试占比超限就停手，避免把上游压死。
            //
            // **本单的第一次重试不受预算约束**（2026-12-13）：预算按「窗口内所有请求」统计，
            // 忙时段别的请求把额度用掉后，一个新请求撞一次失败就连第一次换渠道都不给，
            // 直接 429「重试预算用尽」——客户端表现成「撞到失效渠道/模型就卡住」。
            // 跨渠道兜底是这个 Router 的核心价值，不能被窗口统计一刀切掉；
            // 第 2 次重试起照旧受预算压，proxyAttempts 本身也封顶，放大最多 2 倍。
            // ratio 配 0 是管理台的紧急停重试开关，那次不保底（仍走 allowed 的 0 判定）。
            const firstRetry = attempt === 1;
            // 占比上限配 0 是「紧急停重试」开关：那时连第一次重试也不放（否则关不掉）
            const budgetParams = retryBudgetParams();
            const emergencyStop = Number(budgetParams.ratio) === 0;
            if ((!firstRetry || emergencyStop) && !retryBudget.allowed()) {
                // 预算拦下要有痕迹：原来只回客户端一句 429，请求流水与日志都没有，
                // 页面上查不到「为什么这单没重试」，只能翻客户端日志（2026-12-13 排查实证）。
                logLine('proxy', `重试预算用尽：${poolModel} 本单第 ${attempt} 次重试被拦下`
                    + `（窗口 ${Math.round(budgetParams.windowMs / 1000)} 秒，占比上限 ${budgetParams.ratio}）`);
                return reply.code(429).header('retry-after', String(Math.max(1, Math.ceil((deadline - Date.now()) / 1000)))).send(retryBudgetError(poolModel));
            }
            retryBudget.record(true);
        }
        return reply.code(502).send(upstreamError(poolModel, lastError));
    });

    /**
     * 造一条换号事件：这次选路是不是换了号、为什么换、当时排过谁。
     *
     * 三种触发源：
     * - failure：上一轮失败把号/渠道顶掉了，这次换的（带上一轮的状态码与错误）；
     * - switch：调度器主动换（旧号这次用不了了，带门卫原因）；
     * - activate：渠道首次激活（不算换号，但要看渠道是怎么起量的）。
     * 不换号（活跃号直连）返回 null。
     */
    function buildSwitchEvent({ picked, prev, attempt, requestId, poolModel }) {
        const changed = prev !== null && (prev.provider !== picked.provider || prev.account !== picked.accountId);
        if (!changed && picked.score !== 2 && picked.score !== 1) {
            return null;
        }
        const info = picked.switchInfo ?? {};
        let cause = 'switch';
        let reason = info.reason ?? 'unknown';
        let fromAccount = info.fromAccount ?? null;
        let fromProvider = picked.provider;
        let fromModel = null;
        let failStatus = null;
        let failError = null;
        if (changed) {
            // 上一轮失败带出来的换号：失败现场才是根因
            cause = 'failure';
            fromProvider = prev.provider;
            fromAccount = prev.account;
            fromModel = prev.model;
            failStatus = prev.status ?? null;
            failError = prev.error ?? null;
            if (prev.provider !== picked.provider) {
                reason = 'channelSwitch';
            } else if (reason === 'unknown') {
                reason = 'failureSwitch';
            }
        } else if (picked.score === 1) {
            cause = 'activate';
            reason = 'firstActivate';
            fromProvider = null;
            fromAccount = null;
        }
        return {
            requestId,
            poolModel,
            attempt,
            cause,
            provider: picked.provider,
            /** 接入 id：换到的那个渠道属于哪个接入；页面按接入筛选用 */
            accessId: accessIdOf(picked.provider),
            fromProvider,
            fromAccount,
            toAccount: picked.accountId,
            fromModel,
            toModel: picked.model,
            reason,
            reasonText: describeReason(reason),
            failStatus,
            failError,
            sticky: picked.score,
            tier: picked.tier?.id ?? null,
            tierLabel: picked.tier?.label ?? null,
            contextTokens: picked.contextTokens,
            // 上下文需求怎么算的：usage 以上一单返回 token 为锚；estimate 本轮字符粗估（首单 / 历史压缩）
            contextSource: picked.contextSource ?? 'estimate',
            outputTokens: picked.outputTokens,
            // 输出需求是怎么定的：declared 客户端声明 / usage 上一单返回 completion_tokens / cap 封顶；三个候选值一并记，事后能复算
            outputSource: picked.outputPlan?.source ?? 'declared',
            outputDeclared: picked.outputPlan?.declared ?? null,
            outputEstimate: picked.outputPlan?.estimate ?? null,
            outputCap: picked.outputPlan?.cap ?? null,
            cooldownRemainingSec: info.cooldownRemainingSec ?? 0,
            cursorStart: info.cursorStart ?? null,
            decision: picked.trace ?? null
        };
    }

    /**
     * 会话标识：把同一轮对话的多次请求串起来（监控页「第 N 回合」用）。
     *
     * OpenAI 兼容协议没有统一的会话字段，按常见位置探测，优先级：
     * 请求头 x-session-id / x-conversation-id / x-thread-id / session-id，
     * 再找 body 的 metadata.session_id / conversation_id 与顶层同名字段。
     * 只记录、不参与选路、不透传上游；值截断 64 字符，避免长串进流水。
     *
     * @param {object} request Fastify 请求
     * @param {object} body 客户端请求体
     * @returns {string} 会话 id；客户端没带就是空串（不猜、不生成）
     */
    function sessionIdOf(request, body) {
        const headers = request?.headers ?? {};
        const headerKeys = ['x-session-id', 'x-conversation-id', 'x-thread-id', 'session-id'];
        for (const key of headerKeys) {
            const value = headers[key];
            if (typeof value !== 'string') {
                continue;
            }
            const text = value.trim();
            if (text) {
                return text.slice(0, 64);
            }
        }
        const bodyKeys = ['session_id', 'conversation_id', 'chat_id', 'thread_id'];
        const metadata = body?.metadata;
        if (metadata && typeof metadata === 'object') {
            for (const key of bodyKeys) {
                const value = metadata[key];
                if (typeof value === 'string' && value.trim()) {
                    return value.trim().slice(0, 64);
                }
            }
        }
        for (const key of bodyKeys) {
            const value = body?.[key];
            if (typeof value === 'string' && value.trim()) {
                return value.trim().slice(0, 64);
            }
        }
        return '';
    }

    /**
     * 透传给网关的请求头：只带调用方的 User-Agent（来源列才能显示真实客户端）。
     * 其余身份头（x-title / x-client-type / x-agent2api-client 等）一律不透传——
     * 会与网关按账号配的客户端身份混在一起串到上游，触发风控。
     * 只透传不补默认：调用方没发 UA 就不加；头值带控制字符（\r\n\0）会令
     * fetch 抛错，直接丢弃。
     * Agent2API 的会话摘要头由 agent2ApiSessionHeaders 单独拼装，不走这里。
     */
    function forwardHeaders(request) {
        const headers = {};
        const userAgent = request.headers['user-agent'];
        if (typeof userAgent === 'string' && userAgent.trim() && !/[\r\n\0]/.test(userAgent)) {
            headers['user-agent'] = userAgent.trim();
        }
        return headers;
    }

    /**
     * Agent2API 出站的会话头：把客户端会话头按目标账号做加盐摘要，以 session-id 与
     * thread-id 两个头同值下发（与 Agent2API 的 Codex / ChatGPT 上游写头口径一致，
     * 网关的显式会话识别与插件 session 参数也会读取 session-id 头）。
     *
     * 为什么不原样透传客户端会话头：
     * 同一段对话中途换号时，原值会同时出现在两个上游账号的请求里，形成跨账号关联标识；
     * 按 accountId 加盐后，同账号同对话恒定、换账号必不同，客户端原始会话值不出站。
     * 客户端 body 自带的 prompt_cache_key 不改动，网关侧仍优先采用 body 原值。
     *
     * 只透传不补默认：客户端没带会话头、头值超 256 字符、或含可见 ASCII 以外的字符
     * （控制字符、空格、中文等）一律整条不带——不截断，避免长前缀相同的两个会话撞车。
     *
     * @param {object} request Fastify 请求
     * @param {string} accountId 本次选中的目标账号 id
     * @returns {object} 含 session-id / thread-id 的头对象；不满足条件时为空对象
     */
    function agent2ApiSessionHeaders(request, accountId) {
        if (typeof accountId !== 'string') {
            return {};
        }
        const cleanAccountId = accountId.trim();
        if (!cleanAccountId) {
            return {};
        }
        let requestHeaders = null;
        if (request) {
            if (request.headers && typeof request.headers === 'object') {
                requestHeaders = request.headers;
            }
        }
        let source = '';
        if (requestHeaders) {
            for (const key of AGENT2API_SESSION_INPUT_HEADERS) {
                const value = requestHeaders[key];
                if (typeof value === 'string') {
                    const text = value.trim();
                    if (text) {
                        source = text;
                        break;
                    }
                }
            }
        }
        if (!source) {
            return {};
        }
        if (source.length > AGENT2API_SESSION_INPUT_MAX_LEN) {
            return {};
        }
        // 只放行可见 ASCII 非空白字符（0x21–0x7E）：挡住换行 / NUL / 制表符与中文字符，
        // 既防头注入，也防 fetch 组头时因非 ByteString 字符抛错
        if (!/^[\x21-\x7e]+$/.test(source)) {
            return {};
        }
        const digest = createHash('sha256').update(`${cleanAccountId}\n${source}`).digest('hex').slice(0, 32);
        return {
            'session-id': digest,
            'thread-id': digest
        };
    }

    /**
     * 出站收敛输出上限：客户端声明的 max_tokens / max_completion_tokens 超过选中模型的真实输出能力时，
     * 压到模型能力值。档位按实测定需求后请求会落到小规格模型上，300K 的声明原样发过去上游会 400 或截断。
     * 只改客户端声明了的那个字段（两个都没声明就不动），模型能力读不到（0）也不动。
     */
    function clampOutputTokens(body, modelMaxOutputTokens) {
        const limit = Number(modelMaxOutputTokens) || 0;
        if (limit <= 0) {
            return {};
        }
        const patch = {};
        const keys = ['max_tokens', 'max_completion_tokens'];
        for (const key of keys) {
            const declared = Number(body?.[key]);
            if (Number.isFinite(declared) && declared > limit) {
                patch[key] = limit;
            }
        }
        return patch;
    }

    /**
     * 成功响应的用量回执：交给接入适配器（如 Phanthy 按 usage × 积分单价扣手动余额）。
     * 适配器没实现 noteUsage / 没有 usage 就跳过；记账失败只记日志，绝不影响响应。
     *
     * @param {object} picked 选中的渠道/模型/账号
     * @param {object|null} usage 上游 usage（prompt_tokens / completion_tokens / …）
     */
    function noteAccessUsage(picked, usage) {
        if (!usage || !accessHub || typeof accessHub.adapterOf !== 'function') {
            return;
        }
        const accessId = accessIdOf(picked.provider);
        if (!accessId) {
            return;
        }
        const adapter = accessHub.adapterOf(accessId);
        if (!adapter || typeof adapter.noteUsage !== 'function') {
            return;
        }
        try {
            adapter.noteUsage({ model: picked.model, usage });
        } catch (error) {
            logLine('proxy', `用量回执失败（${accessId}）：${error?.message || error}`);
        }
    }

    /**
     * 转发一次。handled=true 表示响应已经写回（成功 / 客户端断开 / 重试耗尽由外层兜底）；
     * handled=false 表示这次尝试失败，外层换渠道重试。
     */
    async function forwardOnce({ body, picked, request, reply, attempt, requestId = null, switchEvent = null, needsImages = false, candidate = false, backup = false, sessionId = '' }) {
        const started = Date.now();
        /**
         * 记一次尝试：请求 ID 与换号现场一并带上（请求流水能和换号流水对上）。
         */
        const record = (extra) => store.record(attemptRecord({
            started,
            body,
            picked,
            attempt,
            requestId,
            switchEvent,
            // 梯队标记：这单是候选梯队（第二梯队）或备选梯队（第三梯队）承接的
            ...(candidate ? { candidate: true } : {}),
            ...(backup ? { backup: true } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...extra
        }));
        // 出站目标：接入层启用时由 hub 按复合键分派（Agent2API = 单号组，zcode2api = 每号一 key）；
        // 解析不到与「单号组缺失」同款处置：短冷却该号、记流水、换渠道重试。
        // 没有 hub（单测 / 未接接入层）时走原来的 Agent2API 单号组直连路径。
        let target = null;
        let external = '';
        if (accessHub) {
            target = accessHub.resolveTarget({
                provider: picked.provider,
                model: picked.model,
                accountId: picked.accountId
            });
            if (target?.ok !== true) {
                let reason = '出站目标未就绪';
                if (typeof target?.reason === 'string' && target.reason !== '') {
                    reason = target.reason;
                }
                channelState.cooldownAccount(picked.provider, picked.accountId, FIXED_FAILURE_SEC.noGroupCooldown, reason);
                record({ status: 0, error: reason });
                return { handled: false, error: reason, status: 0 };
            }
            external = target.outboundModel;
        } else {
            external = externalModelId(picked.provider, picked.model, picked.accountId);
            if (!external || !registry.hasAcctGroup(picked.provider, picked.model, picked.accountId)) {
                // 组还没对账出来 / 网关侧快照里没有这个组：短冷却该号，换渠道试。
                // 不核就发会被网关按 404 model_not_found 拒（组 id 找不到不回落全局路由）。
                channelState.cooldownAccount(picked.provider, picked.accountId, FIXED_FAILURE_SEC.noGroupCooldown, '单号组缺失');
                record({ status: 0, error: '单号组缺失' });
                return { handled: false, error: '单号组缺失（还没对账）' };
            }
        }
        // 单号日调用次数计数：只在真实出站前记一次（选路 / 只读探测不进来）；
        // 计数器内部只做内存累加，抛错也绝不影响本次转发
        if (typeof dailyCallCounter === 'function') {
            try {
                dailyCallCounter(picked.provider, picked.accountId);
            } catch (error) {
                let reason = '';
                if (error && error.message) {
                    reason = String(error.message);
                } else {
                    reason = String(error);
                }
                logLine('proxy', `日调用计数失败（不影响转发）：${reason}`);
            }
        }
        let dedupeProviders = [];
        if (Array.isArray(routing.reasoningDedupeProviders)) {
            dedupeProviders = routing.reasoningDedupeProviders;
        }
        let outboundBody = body;
        if (matchesProviderName(rawChannelIdOf(picked.provider), dedupeProviders)) {
            outboundBody = normalizeDuplicateReasoning(body);
        }
        const payload = { ...outboundBody, model: external, ...clampOutputTokens(body, picked.modelMaxOutputTokens) };
        const slowFirstByteMs = seconds(routing.slowFirstByteSec, ROUTING_DURATION_DEFAULTS.slowFirstByteSec) * 1000;
        const controller = new AbortController();
        let slowHit = false;
        let slowTimer = null;
        /**
         * 慢检测定时器：从发出请求开始计时，首块数据（流式）或完整响应（非流式）到达前超时就中断。
         * 中断后由外层判断 slowHit，锁渠道 + 锁号并换渠道重试。
         */
        function armSlowTimer() {
            if (slowFirstByteMs <= 0) {
                return;
            }
            slowTimer = setTimeout(() => {
                slowHit = true;
                controller.abort();
            }, slowFirstByteMs);
        }
        function clearSlowTimer() {
            if (slowTimer) {
                clearTimeout(slowTimer);
                slowTimer = null;
            }
        }
        let clientGone = false;
        const onClose = () => {
            // reply.raw 的 close = 连接关闭或响应写完；用 writableEnded 区分「客户端提前断开」
            clientGone = !reply.raw.writableEnded;
            controller.abort();
        };
        reply.raw.on('close', onClose);

        /**
         * 读响应体阶段的失败（非 JSON / 流读失败 / 流为空）：统一按连接层处理。
         * 超时中断与普通连接失败分开：前者还要冷却当前号，后者只退避渠道。
         * status 一律记 0：走到这里说明响应头已是 2xx、是读体阶段才失败的，
         * 照抄 2xx 会让请求流水把这类失败当成功（页面按状态码判成功）。
         */
        function bodyFailure(reason) {
            let kind = 'network';
            if (slowHit) {
                kind = 'timeout';
            }
            const decision = classifyFailure({ kind, status: 0, routing, accessId: accessIdOf(picked.provider) || 'agent2api' });
            applyFailureDecision(picked, decision);
            // 脱敏在产出处做一次：请求流水与回给客户端的文案共用同一个字符串
            const safeReason = maskPhoneInText(reason);
            record({ status: 0, error: safeReason, failKind: decision.kind });
            return { handled: false, error: safeReason, status: 0, decision, bodyText: '' };
        }

        let response;
        // 出站地址与鉴权随目标走：接入层目标带自己的 baseUrl / apiKey（密钥只进请求头，不落流水）；
        // 老路径仍读本机网关配置。target.headers 是适配器要求的附加头（如上游专属标识）。
        let url = `${config.gateway.baseUrl}/v1/chat/completions`;
        let authorization = '';
        let targetHeaders = {};
        if (target) {
            url = `${target.baseUrl}/v1/chat/completions`;
            authorization = `Bearer ${target.apiKey}`;
            if (target.headers && typeof target.headers === 'object') {
                targetHeaders = target.headers;
            }
        } else {
            // 老路径才读本机网关 Key：接入层目标自带鉴权，读不到配置时也不该被拖垮
            authorization = `Bearer ${readGatewayKey(config)}`;
        }
        // 会话头只发给 Agent2API（target 为空 = 无 hub 的 Agent2API 直连老路径）；其它接入一律不带
        let isAgent2ApiTarget = false;
        if (!target) {
            // 无 hub 老路径的出站地址与模型就是 Agent2API 单号组
            isAgent2ApiTarget = true;
        } else if (target.accessId === 'agent2api') {
            // 接入层分派目标是 Agent2API
            isAgent2ApiTarget = true;
        }
        let sessionHeaders = {};
        if (isAgent2ApiTarget) {
            // 只对 Agent2API 生成按目标账号加盐的会话头；客户端没带或值非法时为空对象
            sessionHeaders = agent2ApiSessionHeaders(request, picked.accountId);
        }
        armSlowTimer();
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...targetHeaders,
                    'Authorization': authorization,
                    ...forwardHeaders(request),
                    ...sessionHeaders
                },
                body: JSON.stringify(payload),
                signal: controller.signal,
                // 首块后的中途静默不该被底层 300 秒默认超时掐断（详见 FORWARD_DISPATCHER 注释）
                dispatcher: FORWARD_DISPATCHER
            });
        } catch (error) {
            clearSlowTimer();
            reply.raw.off('close', onClose);
            if (clientGone) {
                record({ status: 0, error: '客户端断开' });
                return { handled: true };
            }
            // 连接层失败：超时走慢渠道退避 + 慢账号冷却，其它走渠道短退避
            let kind = 'network';
            if (slowHit) {
                kind = 'timeout';
            }
            const decision = classifyFailure({ kind, routing, accessId: accessIdOf(picked.provider) || 'agent2api' });
            applyFailureDecision(picked, decision);
            let reason = `上游连不上：${error.message}`;
            if (slowHit) {
                reason = `上游响应超时（超过 ${slowFirstByteMs / 1000} 秒）`;
            }
            // 与请求流水共用一份脱敏后的文案（换号流水的 failError 也从这里带出去）
            const safeReason = maskPhoneInText(reason);
            record({ status: 0, error: safeReason, failKind: decision.kind });
            return { handled: false, error: safeReason, status: 0, decision, bodyText: '' };
        }

        if (!response.ok) {
            const status = response.status;
            // 错误体也要在首字超时约束内读完：bodyTimeout 已关（见 FORWARD_DISPATCHER），
            // 网关回了错误头却不发完正文（半开连接）时，原来「先清定时器再读 text()」
            // 会永远等下去，并发位被占死。定时器与 close 监听留到读完再摘。
            const text = await response.text().catch(() => '');
            clearSlowTimer();
            reply.raw.off('close', onClose);
            if (clientGone) {
                // 读错误体期间客户端断开：别再换渠道重试（上游这一单已经出过结果，够了）。
                // status 记 0 与其它「客户端断开」路径同口径（页面按状态码判成功，不能记成上游 5xx）
                record({ status: 0, error: '客户端断开' });
                return { handled: true };
            }
            if (slowHit && text === '') {
                // 错误体被首字超时中断（abort 后 text() 以空串收场）：上游这轮已经算「不健康」，
                // 按 timeout 退避渠道 + 冷却号，别只按状态码给个短退避。
                // 只在正文没读到时要这个分支：正文完整拿到说明只是读得慢，错误码本身仍有诊断价值。
                return bodyFailure(`上游响应超时（超过 ${slowFirstByteMs / 1000} 秒）`);
            }
            // 网关对「组 id 找不到」回 404 model_not_found，不回落全局路由：
            // 这不是客户端错，是单号组缺失（对账间隙被删 / 快照过期没拦住）——
            // 冷却该号换渠道重试，并立刻重拉路由组让第 9 道门跟上。
            // 只对 Agent2API 生效：zcode2api 的 404 是它自己的上游语义，按通用分类处理，
            // 也不去重拉 Agent2API 的单号组对账。
            const agent2apiRoute = !target || target.accessId === 'agent2api';
            if (agent2apiRoute && isMissingGroupResponse(status, text, external)) {
                channelState.cooldownAccount(picked.provider, picked.accountId, FIXED_FAILURE_SEC.noGroupCooldown, '单号组在网关侧缺失（404）');
                // 失败后独立加换号锁：同渠道不换号，本单和后续请求都换其他渠道
                channelState.lockSwitch(
                    picked.provider,
                    seconds(routing.callFailSwitchLockSec, ROUTING_DURATION_DEFAULTS.callFailSwitchLockSec),
                    '调用失败锁换号'
                );
                record({ status, error: '单号组在网关侧缺失（404）', failKind: 'noGroup' });
                // 只有 Agent2API 有单号组对账；registry 换接 hub 后不保证带这个方法。
                // 失败要留一条日志：原来静默吞掉，对账一直失败时无从察觉（每次缺组都在这里重拉）
                if (typeof registry.syncRoutingGroups === 'function') {
                    registry.syncRoutingGroups().catch(error => {
                        logLine('proxy', `缺组后重拉单号组失败：${error?.message || String(error)}`);
                    });
                }
                return {
                    handled: false,
                    error: '单号组在网关侧缺失（404 model_not_found）',
                    status,
                    decision: { kind: 'noGroup', retryable: true, accountCooldownSec: null, channelBackoffSec: null, featureBlock: null, featureBlockSec: 0, modelExcludeSec: null, accountModelExcludeSec: null, capabilityUnknown: false, passthrough: false },
                    bodyText: ''
                };
            }
            // 统一交给失败策略：决定冷却谁、冷却多久、能不能换渠道重试。
            // provider 传裸渠道 id：渠道专属失败规则按裸渠道（含 -plugin / -cn 族后缀）命中；
            // 惩罚状态仍用复合 picked.provider 落到 channelState。
            // retryAfterHeader 传上游 HTTP Retry-After 响应头：错误体没带恢复时间字段时也能采信上游给的真实秒数。
            const retryAfterHeader = response.headers.get('retry-after');
            let headerValue = '';
            if (retryAfterHeader !== null) {
                headerValue = retryAfterHeader;
            }
            const decision = classifyFailure({ status, bodyText: text, routing, provider: rawChannelIdOf(picked.provider), needsImages, contextTokens: picked.contextTokens ?? 0, accessId: accessIdOf(picked.provider) || 'agent2api', retryAfterHeader: headerValue });
            // 接入专属失败语义覆盖通用分级（如 zcode2api 的 key 被拒 / 模型不可用）
            if (accessHub && typeof accessHub.classifyError === 'function') {
                const override = accessHub.classifyError({
                    status,
                    bodyText: text,
                    provider: picked.provider,
                    accessId: target?.accessId ?? '',
                    accountId: picked.accountId,
                    model: picked.model
                });
                if (override && typeof override === 'object') {
                    Object.assign(decision, override);
                }
            }
            applyFailureDecision(picked, decision);
            // 脱敏后按消费点分别截断：请求流水 / 换号流水的 failError 用长截断（FLOW_ERROR_MAX_LEN，
            // 保住靠后的识别关键词），回给客户端的 502 文案保持短截断（客户端不需要长错误堆栈）；
            // bodyText 保留原文（透传分支下发前会再脱敏一次）
            const safeText = maskPhoneInText(text);
            record({ status, error: safeText.slice(0, FLOW_ERROR_MAX_LEN), failKind: decision.kind });
            return {
                handled: false,
                error: `上游 ${status}：${safeText.slice(0, 160)}`,
                status,
                decision,
                bodyText: text
            };
        }

        const contentType = response.headers.get('content-type') ?? '';
        const isStream = payload.stream === true || contentType.includes('text/event-stream');

        if (!isStream) {
            let json = null;
            try {
                json = await response.json();
            } catch (error) {
                clearSlowTimer();
                reply.raw.off('close', onClose);
                if (clientGone) {
                    record({ status: 0, error: '客户端断开' });
                    return { handled: true };
                }
                // 慢超时中断时 fetch 的 json() 会以解析失败收场：按 timeout 分类，
                // 文案也点明超时，别误导成「上游回了坏数据」
                return bodyFailure(slowHit ? `上游响应超时（超过 ${slowFirstByteMs / 1000} 秒）` : '上游返回非 JSON');
            }
            clearSlowTimer();
            reply.raw.off('close', onClose);
            if (!json) {
                return bodyFailure('上游返回非 JSON');
            }
            const usage = json.usage ?? null;
            noteSessionContext(sessionId, picked, usage);
            record({
                status: response.status,
                promptTokens: usage?.prompt_tokens ?? null,
                completionTokens: usage?.completion_tokens ?? null,
                totalTokens: usage?.total_tokens ?? null,
                stream: false
            });
            // 2xx 已走到这里（非 2xx 在前面失败分支返回）：成功用量回执给接入适配器
            noteAccessUsage(picked, usage);
            reply.code(response.status).header('content-type', contentType || 'application/json').send(json);
            return { handled: true };
        }

        // SSE：先等第一块数据再 hijack / 写响应头——首字超时还来得及换渠道；
        // 收到首块后开始直通，之后的慢不再中断（客户端已经收到数据）。
        if (!response.body) {
            // 2xx 但没有响应体（204 / 304 这类）：按读体失败收尾，别让 getReader 抛 TypeError
            clearSlowTimer();
            reply.raw.off('close', onClose);
            return bodyFailure('上游响应没有正文');
        }
        const reader = response.body.getReader();
        // 首块循环：SSE 注释行块（网关心跳保活 `: keepalive`）不算首块，继续等真实数据帧。
        // 慢检测定时器保持计时：真实数据超过 slowFirstByteSec 仍按慢渠道换渠道重试；
        // 客户端断开 / 流读失败照常收口。done = 上游一个数据帧都没给（流为空）。
        let firstChunk = null;
        const decoder = new TextDecoder();
        try {
            while (true) {
                const chunk = await reader.read();
                if (chunk.done) {
                    firstChunk = chunk;
                    break;
                }
                if (isCommentOnlySseChunk(decoder.decode(chunk.value, { stream: true }))) {
                    continue;
                }
                firstChunk = chunk;
                break;
            }
        } catch (error) {
            clearSlowTimer();
            reply.raw.off('close', onClose);
            if (clientGone) {
                record({ status: 0, error: '客户端断开' });
                return { handled: true };
            }
            return bodyFailure(`上游流读取失败：${error.message}`);
        }
        clearSlowTimer();
        if (!firstChunk || firstChunk.done) {
            reply.raw.off('close', onClose);
            return bodyFailure('上游流为空');
        }
        // 首帧错误帧预检（hijack 之前）：上游把瞬时故障包成 HTTP 200 +
        // `data:{"error":{...}}` 错误帧（DevEco 内置模型服务 overloaded 实测、
        // OpenCode Go 上游断连 10054 实测），此时客户端一个字节都没收到 ——
        // 在这里判出来就能 abort 这次尝试、换渠道真正重试，而不是
        // hijack 之后才罚渠道、客户端收一句「auth_failed 不重试」。
        // 判定顺序：先匹配渠道专属规则 / 过载文案；都没命中回落连接层失败
        // （退避渠道 + 换渠道重试），与流内错误帧（03-13）未命中的口径一致 ——
        // 首帧是「一个字节都没发给客户端」的最优重试点，透传等于放弃跨渠道兜底。
        // 带正文（choices 里有内容）的块照常透传；半行 JSON 留给 hijack 之后的流内解析。
        // 预检单独用新解码器：流循环里的 decoder 会再解一次首块（tail 累积），共用会把跨块多字节解坏
        const firstText = new TextDecoder().decode(firstChunk.value, { stream: true });
        const frameProbe = readStreamFrameError(firstText);
        if (frameProbe && !frameProbe.hasContent) {
            let frameDecision = classifyStreamFrameFailure({
                message: frameProbe.message,
                routing,
                provider: rawChannelIdOf(picked.provider),
                accessId: accessIdOf(picked.provider) || 'agent2api'
            });
            if (!frameDecision) {
                // 未命中渠道规则也不是过载文案：按连接层失败处置（渠道短退避，不锁号），
                // 本单换渠道重试 —— 与「没拿到响应的 network」同一档
                frameDecision = classifyFailure({ kind: 'network', status: 0, routing, accessId: accessIdOf(picked.provider) || 'agent2api' });
            }
            controller.abort();
            reply.raw.off('close', onClose);
            if (clientGone) {
                record({ status: 0, error: '客户端断开' });
                return { handled: true };
            }
            applyFailureDecision(picked, frameDecision);
            const safeFrameMsg = maskPhoneInText(frameProbe.message);
            // 流水用长截断（与 HTTP 错误体同口径，保识别关键词）；日志与客户端文案保持短截断
            record({ status: 0, error: `上游流首帧错误：${safeFrameMsg.slice(0, FLOW_ERROR_MAX_LEN)}`, failKind: frameDecision.kind });
            logLine('proxy', `流首帧错误（换渠道重试）：${picked.provider} ${picked.model}（${safeFrameMsg.slice(0, 120)}）`
                + `——${streamPunishText(frameDecision)}`);
            return { handled: false, error: `流首帧错误：${safeFrameMsg.slice(0, 160)}`, status: 0, decision: frameDecision, bodyText: '' };
        }
        const raw = reply.raw;
        /**
         * 客户端已走 / socket 已销毁：后续不再写、不再等 drain。
         * 必须在 hijack 前判一次：请求在排队 / 选路时客户端就可能已经断开，close 事件早发过了，
         * 下面挂的 close 监听永远不会再触发，只靠事件会挂死在背压等待里。
         */
        const streamClosed = () => clientGone || raw.destroyed || raw.writableEnded || Boolean(raw.socket?.destroyed);
        if (streamClosed()) {
            // 客户端在排队 / 选路期间就断了（那时 close 监听还没挂上，事件已经错过）：
            // 首块已经拿到、上游还在继续生成，不 abort 的话整条流会白跑完（白烧账号额度）。
            controller.abort();
            reply.raw.off('close', onClose);
            record({ status: 0, error: '客户端断开' });
            return { handled: true };
        }
        reply.hijack();
        raw.writeHead(response.status, {
            'content-type': contentType || 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive'
        });
        const startedAt = started;
        let firstAt = null;
        let usage = null;
        let tail = '';
        let streamError = null;
        /** 这条流是否出现过上游错误帧（区别于空闲超时 / 读失败，只有它要罚渠道） */
        let frameError = false;
        let chunk = firstChunk;
        // 流空闲计时器（审查 P1-2）：bodyTimeout 关掉后首块没有任何上限，上游半开连接
        // （LB 静默丢连接 / 上游 OOM）会让 read() 永远 pending，并发位被无限占用。
        // 只在收到真实进度帧时重置；空闲超过 STREAM_IDLE_TIMEOUT_MS 就 abort 上游，
        // 客户端已收到流（hijack 已发生），补一条 SSE 错误事件让客户端知道流断了。
        const streamIdleMs = STREAM_IDLE_TIMEOUT_MS;
        const onIdleTimeout = () => {
            streamError = new Error(`流空闲超过 ${Math.round(streamIdleMs / 1000)} 秒（上游半开连接）`);
            controller.abort();
        };
        let idleTimer = setTimeout(onIdleTimeout, streamIdleMs);
        const bumpIdle = () => {
            if (idleTimer) {
                clearTimeout(idleTimer);
                idleTimer = setTimeout(onIdleTimeout, streamIdleMs);
            }
        };
        /**
         * 扫一行上游 SSE：识别流内错误帧、usage 与真实进度帧。
         * 流读取循环和收尾的残留 tail 共用这一份，避免末尾没换行的错误帧被漏掉。
         * 返回 true 表示这一行是真实进度帧（内容 / 推理 / 工具调用 / 错误帧），用于重置空闲计时。
         */
        const scanSseLine = (line) => {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) {
                return false;
            }
            const dataPart = trimmed.slice(5).trim();
            if (!dataPart || dataPart === '[DONE]') {
                return false;
            }
            let parsed = null;
            try {
                parsed = JSON.parse(dataPart);
            } catch {
                // 半行 JSON 忽略，等下一块
                return false;
            }
            if (!parsed || typeof parsed !== 'object') {
                return false;
            }
            // 流内错误帧（网关把上游断流包成 `data: {"error":{...}}` + `[DONE]` 正常收尾）：
            // 这时 HTTP 状态已是 200，旧实现只透传不解析，流水把这次记成 ok:true 成功 ——
            // 既不罚渠道也不再换号，客户端却只收到半截回答（2026-12-13 Trae 断流实证：
            // 客户端报 Model request failed，Router 流水显示 200/成功/无 usage）。
            // 记下第一帧的错误文案，流结束后按失败收口（此时已 hijack、内容已发，
            // 换不了渠道，但至少罚对渠道 + 别把失败统计成成功）。
            if (!streamError) {
                const frameErrorValue = parsed.error;
                // 只认非空对象 / 非空串：正常 chunk 可能带 error:null / error:"" 占位
                if (frameErrorValue
                    && (typeof frameErrorValue === 'object' || (typeof frameErrorValue === 'string' && frameErrorValue.trim() !== ''))) {
                    const frameText = typeof frameErrorValue === 'string'
                        ? frameErrorValue
                        : String(frameErrorValue.message ?? frameErrorValue.code ?? '上游流中断');
                    streamError = new Error(frameText);
                    frameError = true;
                }
            }
            if (parsed.usage) {
                usage = parsed.usage;
            }
            return streamFrameHasProgress(parsed);
        };
        try {
            while (true) {
                if (!chunk) {
                    chunk = await reader.read();
                }
                const { done, value } = chunk;
                chunk = null;
                if (done) {
                    break;
                }
                if (!firstAt) {
                    firstAt = Date.now();
                }
                // 客户端已走 / socket 已销毁：不再写（写已销毁的 socket 可能既不 drain 也不 close）
                if (streamClosed()) {
                    clientGone = true;
                    break;
                }
                // 先解析再写：错误帧解析不能受客户端随后断开 / 写背压影响 —— 客户端收到上游错误帧
                // 后通常会立刻断开，若先等写完再解析，提前 break 会把这次上游失败误记成「客户端断开」。
                tail += decoder.decode(value, { stream: true });
                const lines = tail.split('\n');
                tail = lines.pop() ?? '';
                let progressed = false;
                for (const line of lines) {
                    if (scanSseLine(line)) {
                        progressed = true;
                    }
                }
                // 只有真实进度帧才给空闲计时续命：空块 / 保活 / role 首帧 / usage 末帧不重置，
                // 避免上游半开连接靠定时保活把本单拖到网关 600 秒超时。
                if (progressed) {
                    bumpIdle();
                }
                // 背压：write 返回 false = 客户端收不过来，等 drain 再继续读上游，
                // 否则上游数据会全量积压在 Node 写缓冲里（挂反代 / 弱网客户端是内存膨胀点）。
                // drain / close / error 三者竞速：客户端断开时 socket 销毁，drain 永远不会来，
                // 只等 drain 会挂死（审查 P1-1）；close 若在挂监听前已经发过（排队期间就断了），
                // 靠写前的 streamClosed 判定兜住，不能只等事件。
                // done 统一摘三个监听：drain 先到时不摘 close，会在反复背压里累积监听。
                if (!raw.write(Buffer.from(value))) {
                    await new Promise((resolve) => {
                        const done = () => {
                            raw.off('drain', done);
                            raw.off('close', done);
                            raw.off('error', done);
                            resolve();
                        };
                        raw.once('drain', done);
                        raw.once('close', done);
                        raw.once('error', done);
                    });
                    if (streamClosed()) {
                        clientGone = true;
                        break;
                    }
                }
            }
            raw.end();
        } catch (error) {
            // 空闲计时器先把原因写进 streamError 再 abort；这里保留它——
            // AbortError 的文案（This operation was aborted）没有排查信息
            streamError = streamError || error;
            // 已 hijack 的流中断：给客户端补一条 SSE 错误事件再收尾，
            // 不让客户端收到无提示的半截流（客户端按 SSE 解析能立刻看到错误）；
            // 上游已经发过流内错误帧时不再补第二条，避免覆盖原始错误。
            if (!clientGone && !frameError) {
                try {
                    raw.write(`data: ${JSON.stringify({ error: { message: '上游流中断（Router）', type: 'upstream_error', code: 'stream_interrupted' } })}\n\n`);
                } catch {
                    // 写不进就罢了
                }
            }
            try {
                raw.end();
            } catch {
                // 客户端已断开
            }
        } finally {
            if (idleTimer) {
                clearTimeout(idleTimer);
                idleTimer = null;
            }
            reply.raw.off('close', onClose);
        }
        // 上游最后一帧可能没有换行：把残留 tail 与解码器尾部一并扫一遍（正常收尾 / 读中断都扫）。
        tail += decoder.decode();
        if (tail !== '') {
            for (const line of tail.split('\n')) {
                scanSseLine(line);
            }
            tail = '';
        }
        // 流式中断（上游断流 / 客户端提前断开）不算成功：状态记 0，请求流水按失败统计；
        // 正常走完的流才记上游 2xx。ok 显式标一次，页面以后可直接按它判。
        const interrupted = Boolean(streamError) || clientGone;
        // 上游在流里回了错误帧（不是客户端断开 / 流空闲超时）：此时响应已 hijack、
        // 内容已发给客户端，换不了渠道，但渠道这轮确实不健康 —— 按连接层失败罚一次
        // （退避渠道 + 换号锁），后续请求换其他渠道，别让它接着接。
        // 不罚的话这条渠道会一直以「每次都半截」的形态吃流量（2026-12-13 Trae 实证）。
        // 只对「流内错误帧」罚：流空闲超时 / 读失败维持原口径，不在这次改动范围里放大惩罚面。
        // 注意不能带 !clientGone：客户端收到上游错误帧后通常会立刻断开，错误帧已经解析出来时
        // 仍要按上游失败处置（否则不罚渠道、不释放会话绑定，流水还会误记「客户端断开」）。
        let streamFailKind = null;
        if (frameError && streamError) {
            // 流内错误帧先按帧内文案匹配渠道专属规则（如 AMD Token Factory 模型容量满 → 只排除条目）；
            // 未命中再按连接层失败处置（退避渠道，与旧口径一致）。
            let decision = classifyStreamFrameFailure({
                message: streamError.message,
                routing,
                provider: rawChannelIdOf(picked.provider),
                accessId: accessIdOf(picked.provider) || 'agent2api'
            });
            if (!decision) {
                decision = classifyFailure({ kind: 'network', status: 0, routing, accessId: accessIdOf(picked.provider) || 'agent2api' });
            }
            applyFailureDecision(picked, decision);
            streamFailKind = decision.kind;
            // 流已 hijack、本单换不了渠道重试：释放会话绑定（02-17），下一单重新选路改绑，
            // 不再粘在刚出错的渠道上继续撞同一条目。
            if (sessionId) {
                bindingStore.release(sessionId);
            }
            const closeNote = clientGone ? '（客户端收到错误帧后断开）' : '';
            logLine('proxy', `流内错误帧：${picked.provider} ${picked.model}（${streamError.message}）`
                + `——${streamPunishText(decision)}${closeNote}，本单客户端已收到错误`);
        }
        record({
            started: startedAt,
            status: interrupted ? 0 : response.status,
            firstResponseMs: firstAt ? firstAt - startedAt : null,
            promptTokens: usage?.prompt_tokens ?? null,
            completionTokens: usage?.completion_tokens ?? null,
            totalTokens: usage?.total_tokens ?? null,
            stream: true,
            ok: !interrupted,
            failKind: streamFailKind,
            error: clientGone && !frameError ? '客户端断开' : (streamError ? `流中断：${streamError.message}` : null)
        });
        if (!interrupted) {
            noteSessionContext(sessionId, picked, usage);
            noteAccessUsage(picked, usage);
        }
        return { handled: true };
    }

    /**
     * 账号展示名：写流水时现查一次合并视图。
     * 页面账号列显示名字（脱敏只遮手机号）比显示「前 2 位 + •••」的短号有信息量。
     *
     * @param {string} accountId 账号 id
     * @returns {string} 账号名；查不到回空串，页面退回短号
     */
    function accountNameOf(accountId) {
        if (!accountId) {
            return '';
        }
        const hit = accountsOf().find(item => item?.id === accountId);
        return hit?.name ?? '';
    }

    /**
     * 一次尝试的流水记录。带 requestId 与换号现场（轻量四字段），
     * 完整决策快照在换号流水那边，两边靠 requestId 对齐。
     */
    function attemptRecord({ started, body, picked, attempt, status, error = null, requestId = null, switchEvent = null, ...rest }) {
        return {
            // 与 handler 同口径截断：客户端传来的超长 model 串不能原样进内存环形 / 落盘
            poolModel: String(body?.model ?? '').slice(0, CLIENT_MODEL_MAX_LEN),
            requestId,
            /** 接入 id：从复合渠道键剥出来，页面按接入筛选 / 标徽标用；旧裸键为空串 */
            accessId: accessIdOf(picked.provider),
            provider: picked.provider,
            account: picked.accountId,
            /** 账号名：页面账号列优先显示它；旧流水没有这个字段，页面退回短号 */
            accountName: accountNameOf(picked.accountId),
            upstreamModel: picked.model,
            tier: picked.tier?.id ?? null,
            score: picked.score,
            status,
            durationMs: Date.now() - started,
            error,
            attempt,
            switchCause: switchEvent?.cause ?? null,
            switchFrom: switchEvent?.fromAccount ?? null,
            switchTo: switchEvent?.toAccount ?? null,
            switchReason: switchEvent?.reason ?? null,
            ...rest
        };
    }
}