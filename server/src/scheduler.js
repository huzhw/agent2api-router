import { USAGE_TIERS } from './groupReconciler.js';
import { estimateRequestCost } from './costModel.js';
import { requestNeedsImages } from './requestFeatures.js';
import { resolveModelGroup } from '../../shared/modelMeta.js';
import { rawChannelIdOf } from '../../shared/accessKey.js';
import { creditExpiryOrderOf } from '../../shared/creditExpiry.js';
import { channelFamiliesOf } from '../../shared/channelFamily.js';
import { buildChannelTierGate, TIER_NORMAL, TIER_CANDIDATE, TIER_BACKUP } from '../../shared/channelTier.js';
import { modelDisableStore } from './modelDisableStore.js';
import {
    capabilityScoreOf,
    officialnessOf,
    observedRankOf,
    computeChannelOrders,
    compareChannelCandidates
} from './channelOrder.js';

/**
 * 调度器（阶段 2）：尝试顺序 → 模型评分 → 实测健康分 → 官方性 → 粘性 → 负载平局 → 账号。
 *
 * 规则（架构师定的）：
 * - 渠道并发上限（默认 2，跨池跨模型合计）；同渠道同时只用一个活跃号；
 * - 选路排序键（从主到次，capAsc 口径 = 默认）：
 *   ① 尝试顺序（1 起）：该渠道内最小启用模型的规格档（上下文 / 输出）从小到大编名次——
 *      小规格（小上下文 / 小输出）的渠道先试，大规格留兜底；同规格档并列；
 *   ② 模型评分（按来源类型比例扣减：官转 0 / 自部署 -5% / 转售 -10% / 未证 -12% / 无法确认 -15%），高的优先；
 *   ③ 实测健康分：近半衰期窗口的成功率与首字延迟，高的优先；样本不足按中性分；
 *   ④ 官方性：中转给的是模型厂牌原版权重（官方来源）优先于「无法确认」；
 *   ⑤ 成本（costMode=prefer 时）：官方性之后直接比价格，便宜的优先；
 *   ⑥ 粘性：活跃号直连 > 首次激活 > 换号——降为组内平局，避免同偏好内反复换号；
 *   ⑦ 负载：处理中最少 → 最久没服务 → 渠道名；
 *   ⑧ 成本（costMode=tiebreak 时）/ 渠道名：兜底。
 *   capDesc 口径（channelPriorityMode=capDesc）退回老口径：不按规格分批，直接按模型评分高的先选，其余键顺序不变。
 * - 档位按本轮上下文 / 输出选最小够用：上下文以同会话上一单成功响应返回的 usage 为锚
 *   （total_tokens 为锚，新增粗估差值先按样本比例折成真 token 再扣上一单 completion_tokens；首单 / 无样本才纯字符粗估），
 *   并受对外模型最大上下文封顶；
 *   输出需求 = min(客户端声明, 上一单返回的 completion_tokens, tierOutputCap, 对外模型最大输出)，
 *   不拿声明值定档（声明是上限，照广告值抄回来恒 300K 会把小规格成员全挡掉）；
 *   按档表顺次找第一条「上下文够 && 输出够」的规格，不按固定升级线一步跳最大档；档位只做硬门槛，不参与挑模型；
 * - 模型在渠道里按「模型评分 → 官方性 → 规格最小（省成本）」挑；`-1017` 与普通版是独立条目，各自按能力判断；
 * - 带图请求只走视觉可用条目（人工三态 > 目录声明；运行时失败始终优先）；
 *   纯文本请求不看视觉，无视觉渠道照常接活；
 * - 上下文上限：人工标注与运行时学习取更小的那个，请求估算超过上限时跳过该条目，小请求照常用；
 * - 账号过 8 道门卫（存在 / 启用 / 凭证 / 重登 / 过期 / 网关冷却 / 本侧冷却 / 限流）+ 第 9 道门（单号组就绪）才算可用；
 * - 另有两条收窄用的软门卫：带工具的请求跳过「不支持工具」的号（账号 × 工具），
 *   所有请求跳过「这个号没这个模型权限」的组合（账号 × 模型，不牵连同号其他模型）。
 *
 * 排序键的实现（打分、尝试顺序、跨渠道比较器）都在 channelOrder.js，与「调度排序」页共用同一份。
 */

/**
 * 会话样本「真 token / 字符粗估」比例的合理区间：正常文本会话粗估高于真 token（比例多落在 0.3～0.6），
 * 中文密度高时真 token 可能多于字符粗估（比例 > 1，所以上限不能卡 1）；图片 / 音频等非文本 token
 * 计进了 prompt_tokens 却不进字符粗估，会把比例抬得很高，超出区间说明样本失真，回退本轮字符粗估。
 */
const SAMPLE_RATIO_MIN = 0.1;
const SAMPLE_RATIO_MAX = 3;

/**
 * 「渠道 + 账号」排除键：本单重试时用来记住哪些号已经试过且不该再试。
 * 只做单次请求内的排除，不进 Redis、不影响其他请求与其他请求的号。
 */
export function channelAccountKey(provider, accountId) {
    return `${String(provider ?? '')}|${String(accountId ?? '')}`;
}

/**
 * 账号在某个模型上被网关侧模型级限流的恢复时刻（毫秒；0 = 没限）。
 *
 * 网关账号的 rateLimits 按模型记（如 WorkBuddy 6004 只限 deepseek-v4.1-flash），
 * 契约账号把它归一成 gatewayModelLimits（小写模型 id → 恢复时刻）；这里只跳过
 * 「号 × 模型」，同号其它模型照常参与选路。
 *
 * @param {object} account 契约归一后的账号
 * @param {string} model 模型 id
 * @param {number} [now] 当前毫秒时间
 * @returns {number} 恢复时刻（毫秒）；0 = 没被限
 */
export function gatewayModelLimitUntil(account, model, now = Date.now()) {
    const limits = account?.gatewayModelLimits;
    if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
        return 0;
    }
    const key = String(model ?? '').trim().toLowerCase();
    if (!key) {
        return 0;
    }
    const until = Number(limits[key]);
    if (!Number.isFinite(until) || until <= now) {
        return 0;
    }
    return until;
}

/**
 * 受限账号的门卫原因码细分（纯函数）：把「零额度硬闸」与「网关限制器账号级命中」
 * 从统一的 `notRoutable` 里分出来，供换号流水审计与「零额度 / 限制器拦下换号锁至少 1 小时」
 * 规则识别（`02-16`）。
 *
 * 判据只认明确信号，区间攒分 / 保留积分线等仍归 `notRoutable`：
 * - `blockedSource`（接入契约放在 `meta.blockedSource`，直连注册表放在顶层）为 `zero` / `limiter`；
 * - 接入适配器不产 `blockedSource` 时，账号已被判 `routable=false` 且余额读数 ≤ 0（非无限额度）按零额度认。
 *
 * @param {object} account 归一账号
 * @returns {string} 原因码
 */
export function accountLimitedBlockReason(account) {
    if (!account) {
        return 'notRoutable';
    }
    let blockedSource = '';
    if (typeof account.blockedSource === 'string' && account.blockedSource !== '') {
        blockedSource = account.blockedSource;
    } else if (account.meta && typeof account.meta.blockedSource === 'string') {
        blockedSource = account.meta.blockedSource;
    }
    if (blockedSource === 'zero') {
        return 'zeroBalance';
    }
    if (blockedSource === 'limiter') {
        return 'limiterBlocked';
    }
    const balance = account.balance;
    if (account.routable === false && balance && balance.unlimited !== true
        && balance.remaining !== null && balance.remaining !== undefined && balance.remaining !== ''
        && Number.isFinite(Number(balance.remaining)) && Number(balance.remaining) <= 0) {
        return 'zeroBalance';
    }
    return 'notRoutable';
}

/**
 * 候选账号的挑选顺序（纯函数，导出给单测）：
 * - cursor：从轮换游标位置起按原顺序（现状）；
 * - expiry：积分最快到期且读数新鲜的排前面（升序），没有到期读数的按游标顺序垫后。
 * 到期只决定先后，能不能用仍由调用方逐号过门卫（冷却 / 限流 / 模型权限等）。
 *
 * @param {string[]} accountIds 渠道条目下挂的账号 id（原顺序）
 * @param {Map<string, object>} accountById 账号 id → 归一化账号
 * @param {{mode?: string, freshSec?: number, cursorStart?: number, now?: number}} options
 * @returns {string[]} 按挑选先后排好的账号 id
 */
export function orderAccountsForPick(accountIds, accountById, {
    mode = 'cursor',
    freshSec = 0,
    cursorStart = 0,
    now = Date.now()
} = {}) {
    const count = accountIds.length;
    if (count <= 1) {
        return [...accountIds];
    }
    const items = accountIds.map((id, index) => {
        const distance = ((index - cursorStart) % count + count) % count;
        let expiry = null;
        if (mode === 'expiry') {
            expiry = creditExpiryOrderOf(accountById.get(id), now, freshSec);
        }
        return { id, distance, expiry };
    });
    if (mode !== 'expiry') {
        // 游标轮换：从游标位置起绕一圈，顺序与原来的 for 循环完全一致
        return items.sort((left, right) => left.distance - right.distance).map(item => item.id);
    }
    items.sort((left, right) => {
        const leftAt = left.expiry === null ? Infinity : left.expiry;
        const rightAt = right.expiry === null ? Infinity : right.expiry;
        if (leftAt !== rightAt) {
            return leftAt - rightAt;
        }
        return left.distance - right.distance;
    });
    return items.map(item => item.id);
}

export function createScheduler({ config, channelState, registry, metrics = null, externalInflight = null }) {
    const routing = config.routing ?? {};

    /**
     * 实测健康分（0–100，50 = 中性）：数据不足时给中性分，既不奖励也不惩罚。
     * observedWeight 是放大系数：0 = 完全不看实测（等价关掉），1 = 原始分。
     */
    function observedScoreOf(provider, model) {
        return observedRankOf(metrics, routing, provider, model);
    }

    /**
     * 该「渠道 × 模型」是否已有非中性的实测健康分（样本达标）。
     * 跨档质量兜底只认有实测的渠道：中性 / 样本不足的渠道不让位也不越档（保护新渠道）。
     */
    function observedMeasuredOf(provider, model) {
        if (!metrics || routing.useObservedMetrics === false) {
            return false;
        }
        const info = metrics.scoreOf(provider, model);
        return Boolean(info && info.neutral !== true && Number.isFinite(Number(info.score)));
    }

    /**
     * 本单预估成本（展示币种）；未定价返回 null。
     * 只用于选路时的价格上限与成本对比，不参与计费。
     */
    function costOfEntry(provider, model, inputTokens, outputTokens) {
        const pricing = registry.entryPricing?.(provider, model) ?? null;
        if (!pricing) {
            return null;
        }
        const catalogPricing = registry.catalogPricing?.() ?? null;
        const result = estimateRequestCost({ pricing, catalogPricing, inputTokens, outputTokens });
        if (!result) {
            return null;
        }
        return {
            cost: result.cost,
            perMillion: result.perMillion
        };
    }

    /**
     * 取「对象序列化后的字符数」，用来估上下文大小。
     *
     * 请求体是外部输入：tool_calls.arguments / tools[].function 能被塞成几十万层嵌套对象，
     * JSON.stringify 碰到这种结构会爆栈抛 RangeError（2026-12-08 审查实测复现），
     * 整个 /v1/chat/completions 处理直接 500。序列化失败时按 0 记（宁可低估也别崩），
     * 真实大小交给上游报错与上下文上限学习兜底。
     */
    function jsonLengthOf(value) {
        try {
            return String(JSON.stringify(value ?? '')).length;
        } catch {
            return 0;
        }
    }

    /**
     * 估算本轮上下文 token：消息文本按 estimateCharsPerToken 折算（默认 1.5，宁多勿少）。
     * tools 定义与 assistant.tool_calls 参数也是真发给上游的内容（工具重、消息短的会话
     * 靠消息文本会明显低估），按「每个数组元素 ≈ 一条消息」粗算进来。
     */
    function estimateContextTokens(body) {
        const messages = Array.isArray(body?.messages) ? body.messages : [];
        let chars = 0;
        for (const message of messages) {
            const content = message?.content;
            if (typeof content === 'string') {
                chars += content.length;
            } else if (Array.isArray(content)) {
                for (const part of content) {
                    if (typeof part?.text === 'string') {
                        chars += part.text.length;
                    }
                }
            }
            const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
            for (const call of toolCalls) {
                // 累加长度而不是拼字符串：+= 字符串会把 chars 变成字符串，除法出 NaN
                chars += jsonLengthOf(call?.function?.arguments ?? call?.function ?? call ?? '');
            }
            chars += 8;
        }
        if (Array.isArray(body?.tools)) {
            for (const tool of body.tools) {
                chars += jsonLengthOf(tool?.function ?? tool ?? '');
            }
            chars += 8;
        }
        const perToken = Number(routing.estimateCharsPerToken) > 0 ? Number(routing.estimateCharsPerToken) : 1.5;
        return Math.ceil(chars / perToken);
    }

    /**
     * 本轮上下文需求：以同会话上一单成功响应返回的 usage 为锚，只对上次之后新增内容做粗估。
     *
     * 口径（02-03）：
     * - 无样本 / 样本不合法（首单、无会话 id、上次响应没带 usage）：直接用本轮字符粗估；
     * - 本轮粗估反而比上次小：历史被压缩或改写，不叠加旧值，回到本轮粗估；
     * - 样本比例失真：比例 = prompt_tokens / 上次粗估不在合理区间（如图片 token 占比过高把比例抬高），
     *   增量折算不可信，回退本轮粗估；
     * - 正常追加：锚 = 上一单返回的 total_tokens（缺失时 prompt + completion）；
     *   增量 = max(0, round((本轮粗估 - 上次粗估) × (prompt_tokens / 上次粗估)) - 上一单 completion_tokens)
     *   —— 粗估差先按比例折成真 token，再扣上一单回复（回复已在 total_tokens 里、又会出现在本轮请求体里），
     *      避免拿虚胖的字符粗估差直接当真 token 叠加导致虚高。
     * 返回值不带封顶，调用方统一按对外最大上下文收敛。
     *
     * @param {number} estimate 本轮字符粗估
     * @param {{promptTokens: number, completionTokens: number|null, totalTokens: number, estimate: number}|null} contextSample 会话样本
     * @returns {{tokens: number, source: string}} 上下文需求与来源（usage / estimate）
     */
    function contextTokensFor(estimate, contextSample) {
        const raw = Number(estimate);
        if (!Number.isFinite(raw) || raw <= 0) {
            return { tokens: 0, source: 'estimate' };
        }
        if (!contextSample || typeof contextSample !== 'object') {
            return { tokens: raw, source: 'estimate' };
        }
        const promptTokens = Number(contextSample.promptTokens);
        const sampleEstimate = Number(contextSample.estimate);
        if (!Number.isFinite(promptTokens) || promptTokens <= 0) {
            return { tokens: raw, source: 'estimate' };
        }
        if (!Number.isFinite(sampleEstimate) || sampleEstimate <= 0) {
            return { tokens: raw, source: 'estimate' };
        }
        if (raw < sampleEstimate) {
            return { tokens: raw, source: 'estimate' };
        }
        const ratio = promptTokens / sampleEstimate;
        if (!Number.isFinite(ratio) || ratio < SAMPLE_RATIO_MIN || ratio > SAMPLE_RATIO_MAX) {
            return { tokens: raw, source: 'estimate' };
        }
        let completionKnown = 0;
        if (contextSample.completionTokens !== null
            && contextSample.completionTokens !== undefined
            && contextSample.completionTokens !== '') {
            const completionValue = Number(contextSample.completionTokens);
            if (Number.isFinite(completionValue) && completionValue >= 0) {
                completionKnown = completionValue;
            }
        }
        let totalTokens = Number(contextSample.totalTokens);
        if (!Number.isFinite(totalTokens) || totalTokens <= 0 || totalTokens < promptTokens) {
            totalTokens = promptTokens + completionKnown;
        }
        const scaledDelta = Math.round((raw - sampleEstimate) * ratio);
        let delta = scaledDelta - completionKnown;
        if (delta < 0) {
            delta = 0;
        }
        let tokens = totalTokens + delta;
        if (tokens < 1) {
            tokens = 1;
        }
        return { tokens, source: 'usage' };
    }

    /**
     * 正整数上限取值：0 / 负数 / 非数字都当作没配（返回 null）。
     *
     * @param {*} value 配置值
     * @returns {number|null}
     */
    function positiveLimit(value) {
        const num = Number(value);
        if (!Number.isFinite(num) || num <= 0) {
            return null;
        }
        return num;
    }

    /**
     * 输出需求（决定档位）。客户端声明的是上限不是需求：照 /v1/models 广告值抄回来的 300K 会把
     * 小输出规格的成员全挡在门外。取以下上限的最小：
     *   ① 客户端声明（max_tokens / max_completion_tokens；不传用 defaultMaxTokens）；
     *   ② 同会话上一单成功响应返回的 completion_tokens（上一轮实际吐了多少；首单无返回数跳过）；
     *   ③ tierOutputCap（0 = 这一项不封顶）；
     *   ④ publicModelMaxOutputTokens —— 对外模型最大输出，客户端看到的上限也是选路需求上限。
     * 返回值带来源（declared / usage / cap），换号流水要写清这次档位是按哪个算的。
     *
     * @param {object} body 请求体
     * @param {{completionTokens: number|null}|null} [contextSample] 会话样本
     */
    function outputNeed(body, contextSample = null) {
        const requested = Number(body?.max_tokens ?? body?.max_completion_tokens ?? 0);
        const declared = requested > 0 ? requested : (Number(routing.defaultMaxTokens) || 16000);
        const configuredCap = Number(routing.tierOutputCap ?? 0);
        const publicOutputMax = Number(routing.publicModelMaxOutputTokens ?? 0);
        let cap = 0;
        if (Number.isFinite(configuredCap) && configuredCap > 0) {
            cap = configuredCap;
        }
        if (Number.isFinite(publicOutputMax) && publicOutputMax > 0) {
            if (cap <= 0 || publicOutputMax < cap) {
                cap = publicOutputMax;
            }
        }
        let sampleNeed = null;
        if (contextSample && typeof contextSample === 'object') {
            const raw = contextSample.completionTokens;
            if (raw !== null && raw !== undefined && raw !== '') {
                const value = Number(raw);
                if (Number.isFinite(value) && value >= 0) {
                    sampleNeed = Math.ceil(value);
                }
            }
        }
        let need = declared;
        let source = 'declared';
        if (sampleNeed !== null && sampleNeed < need) {
            need = sampleNeed;
            source = 'usage';
        }
        if (cap > 0 && cap < need) {
            need = cap;
            source = 'cap';
        }
        let effectiveCap = null;
        if (cap > 0) {
            effectiveCap = cap;
        }
        return { need, declared, estimate: sampleNeed, cap: effectiveCap, source };
    }

    /**
     * 档位：按本轮上下文与输出需求，在档位表里选「第一条都够用」的规格（最小够用）。
     * 需求同时受对外模型规格约束：上下文不超过 publicModelMaxInputTokens，
     * 输出不超过 publicModelMaxOutputTokens；不再按固定升级线一步跳表内最大档。
     * 输出超过档表最高输出（或没有档位表）返回 null，由调用方候选挑最大输出的条目兜底。
     */
    function tierFor(contextTokens, outputTokens) {
        const tiers = Array.isArray(routing.tiers) && routing.tiers.length > 0 ? routing.tiers : USAGE_TIERS;
        const contexts = tiers
            .map(tier => Number(tier?.context))
            .filter(value => Number.isFinite(value) && value > 0);
        if (contexts.length === 0) {
            return null;
        }
        let contextNeed = Number(contextTokens);
        if (!Number.isFinite(contextNeed) || contextNeed < 0) {
            contextNeed = 0;
        }
        const inputLimit = positiveLimit(routing.publicModelMaxInputTokens);
        if (inputLimit !== null && contextNeed > inputLimit) {
            contextNeed = inputLimit;
        }
        const maxTierContext = Math.max(...contexts);
        if (contextNeed > maxTierContext) {
            contextNeed = maxTierContext;
        }
        let outputNeedTokens = Number(outputTokens);
        if (!Number.isFinite(outputNeedTokens) || outputNeedTokens < 0) {
            outputNeedTokens = 0;
        }
        const outputLimit = positiveLimit(routing.publicModelMaxOutputTokens);
        if (outputLimit !== null && outputNeedTokens > outputLimit) {
            outputNeedTokens = outputLimit;
        }
        for (const tier of tiers) {
            if (Number(tier?.context) >= contextNeed && Number(tier?.output) >= outputNeedTokens) {
                return tier;
            }
        }
        return null;
    }

    /**
     * 选路。返回 null 表示当前没有渠道能接（排队 / 429 由调用方决定）。
     * picked.score：0 = 活跃号直接接；1 = 首次激活；2 = 换号（最后手段，需调用方走锁）。
     * picked.switchInfo：换号现场（换自谁 / 为什么换 / 轮换游标位置）。
     * picked.trace：决策快照（候选渠道排序键 + 淘汰原因），换号审计用。
     */
    /**
     * @param {Set<string>} [options.exclude] 本单已试过且不必再试的「渠道|账号」键（`channelAccountKey()` 生成）。
     *        用于「网关限制器拦下」这类不锁号、不退避渠道的失败：渠道本身没坏，但那个号这单别再打。
     * @param {Set<string>} [options.excludeEntries] 本单已撞过且不必再撞的「渠道|模型」键（`${provider}|${model}`）。
     *        用于「渠道参数 / 上下文不兼容」这类失败：条目没坏，只是接不了这一单的载荷，换渠道继续。
     * @param {string} [options.channelTier] 本轮只跑哪一梯队：'normal'（默认，正常渠道）/ 'candidate'（第二梯队）/
     *        'backup'（第三梯队）。
     *        候选与备选梯队（routing.candidateProviders / routing.backupProviders，按族匹配）是后备：
     *        正常渠道能接时它们不参与；正常渠道繁忙 / 排队 / 换号锁拿不到时，proxy 立刻往下顺延一档重选，
     *        不是等请求失败再兜底。
     *        两档都走同一套排序与门卫，不是特殊通道；梯队内按名单顺序定优先级（靠前先上）。
     * @param {boolean} [options.probe] 是否只探测「此刻能接单的渠道有几个」（默认 false = 真实选路）。
     *        探测模式与真实选路走**同一套门卫**，但三处必须区别对待，否则会污染运行态：
     *        ① 游标只读不推进（真实选路用 nextCursor 真转，探测每几秒跑一次会把轮换节奏打乱）；
     *        ② 不真正激活 / 换号（只走在内存里挑号，不写活跃号、不写锁、不写 Redis）；
     *        ③ 一条都没选中时也返回结果（带 candidates / rejected），而不是 null —— 调用方要的是
     *           「为什么是 0」，不是「0」。
     *        探测结果只用于读数展示，绝不能当选路结果转发。
     * @param {object|null} [options.sessionPin] 会话锁定的渠道 `{ provider, model }`（`02-17`）：
     *        给了就只在这条渠道的这条模型里选，其它渠道不参与（不按梯队门拦，会话绑到候选 / 备选渠道也照用）；
     *        它被淘汰时原因写进 `pinOut.reason`，由 proxy 区分「忙（排队等位）」与「不可用（解绑重选）」。
     * @param {object|null} [options.pinOut] 接收 `sessionPin` 未命中原因的对象 `{ reason, detail }`（由本函数写）。
     * @param {function|null} [options.sessionHeldOf] 新会话选路的渠道会话锁位占用数 `(provider) => number`：
     *        与渠道并发上限比较，`held >= maxInFlight` 的渠道本轮不出票，避免多个会话挤到同一条渠道。
     * @param {object|null} [options.contextSample] 同会话上一单成功响应返回的样本
     *        `{ promptTokens, completionTokens, totalTokens, estimate }`：
     *        上下文以 totalTokens 为锚补新增粗估、输出用 completionTokens；拿不到就按本轮粗估 / 声明值。
     */
    function select({
        pools,
        accounts,
        body,
        exclude = null,
        excludeEntries = null,
        channelTier = TIER_NORMAL,
        probe = false,
        sessionPin = null,
        pinOut = null,
        sessionHeldOf = null,
        contextSample = null
    }) {
        const now = Date.now();
        const contextEstimate = estimateContextTokens(body);
        const contextPlan = contextTokensFor(contextEstimate, contextSample);
        let contextTokens = contextPlan.tokens;
        const contextSource = contextPlan.source;
        const inputLimit = positiveLimit(routing.publicModelMaxInputTokens);
        if (inputLimit !== null && contextTokens > inputLimit) {
            contextTokens = inputLimit;
        }
        const outputPlan = outputNeed(body, contextSample);
        const outputTokens = outputPlan.need;
        const tiers = Array.isArray(routing.tiers) && routing.tiers.length > 0 ? routing.tiers : USAGE_TIERS;
        const tier = tierFor(contextTokens, outputTokens);
        const tierIdx = tier ? tiers.indexOf(tier) + 1 : 0;
        const accountById = new Map((accounts ?? []).map(account => [account.id, account]));
        const capability = routing.modelCapability && typeof routing.modelCapability === 'object' && !Array.isArray(routing.modelCapability)
            ? routing.modelCapability
            : {};
        // 归类映射每次选路现读（与模型评分同口径，改配置热生效）
        const aliases = routing.modelAliases && typeof routing.modelAliases === 'object' && !Array.isArray(routing.modelAliases)
            ? routing.modelAliases
            : {};

        // 实测健康分与成本感知：都做成可关、可调，默认不影响原有排序语义
        const useObserved = routing.useObservedMetrics !== false;
        const costMode = String(routing.costMode ?? 'off');
        const maxPricePerMillion = Number(routing.maxPricePerMTokens ?? 0);
        // 渠道优先顺序：capAsc = 小能力模型所在渠道先试（新口径）；capDesc = 能力强的先上（老口径，一键回退）
        const priorityMode = String(routing.channelPriorityMode ?? 'capAsc') === 'capDesc' ? 'capDesc' : 'capAsc';
        // 选号策略：cursor = 游标轮换（现状）；expiry = 到期优先（只在首次激活 / 换号时生效）
        const accountPickMode = String(routing.accountPickMode ?? 'cursor') === 'expiry' ? 'expiry' : 'cursor';
        const creditExpiryFreshSec = Number(routing.creditExpiryFreshSec ?? 3600);

        // 决策快照采集（换号审计用）：只收关键字段；超上限只加计数，不无限长。
        // 探测模式放宽上限：它要的是「淘汰原因完整分布」，截断会把「为什么只剩 N 条」算错。
        const traceEnabled = routing.switchTrace !== false;
        const maxCandidates = probe ? Number.MAX_SAFE_INTEGER : Number(routing.switchTraceMaxCandidates ?? 20);
        const maxRejected = probe ? Number.MAX_SAFE_INTEGER : Number(routing.switchTraceMaxRejected ?? 30);
        const maxMembers = probe ? Number.MAX_SAFE_INTEGER : Number(routing.switchTraceMaxMembers ?? 30);
        const maxBlocksPerMember = 8;
        const candidates = [];
        const rejected = [];
        const droppedMembers = [];
        let rejectedTotal = 0;
        let droppedTotal = 0;

        /** 记一条渠道级淘汰原因（超上限只加计数）。 */
        function rejectProvider(provider, reason, detail) {
            rejectedTotal += 1;
            if (rejected.length < maxRejected) {
                rejected.push({ provider, reason, detail });
            }
        }

        /** 记一条成员级淘汰原因（超上限只加计数）。 */
        function rejectMember(provider, model, reason, detail, blocks) {
            droppedTotal += 1;
            if (droppedMembers.length < maxMembers) {
                droppedMembers.push({
                    provider,
                    model,
                    reason,
                    detail,
                    blocks: blocks ? blocks.slice(0, maxBlocksPerMember) : null
                });
            }
        }

        // 本轮请求要不要工具调用：带 tools/functions 就算。
        // 账号被上游判过「不支持工具调用」时只挡这类请求，不带工具的请求照样能用它。
        let needsTools = false;
        if (Array.isArray(body?.tools) && body.tools.length > 0) {
            needsTools = true;
        } else if (Array.isArray(body?.functions) && body.functions.length > 0) {
            needsTools = true;
        }

        // 本轮请求带不带图片：视觉硬门槛只作用于带图请求，纯文本请求照常用无视觉渠道。
        const needsImages = requestNeedsImages(body);
        // 人工视觉名单（provider id）：有视觉名单覆盖目录的 false，无视觉名单整条渠道不接带图请求
        const visionEnabledProviders = new Set(
            (Array.isArray(routing.visionEnabledProviders) ? routing.visionEnabledProviders : []).map(String)
        );
        const visionDisabledProviders = new Set(
            (Array.isArray(routing.visionDisabledProviders) ? routing.visionDisabledProviders : []).map(String)
        );
        // 人工工具名单（provider id）：不支持工具名单整条渠道不接带工具请求；
        // 支持工具名单覆盖目录的 supportsToolCall=false（运行时账号标记仍然逐个跳过）
        const toolEnabledProviders = new Set(
            (Array.isArray(routing.toolEnabledProviders) ? routing.toolEnabledProviders : []).map(String)
        );
        const toolDisabledProviders = new Set(
            (Array.isArray(routing.toolDisabledProviders) ? routing.toolDisabledProviders : []).map(String)
        );
        // 人工上下文上限（键 provider|model，值 token）：与运行时上限取更小的那个
        const contextLimits = routing.contextLimits && typeof routing.contextLimits === 'object' && !Array.isArray(routing.contextLimits)
            ? routing.contextLimits
            : {};

        // 每个渠道的可服务模型条目（硬门槛）：档位按「归档」过滤（人工指定优先），
        // 归档号小于需求档的条目直接淘汰；账号过 8 道门卫 + 第 9 道门（单号组就绪）
        const byProvider = new Map();
        // 旧号为何不可用：门卫挡住（精确）+ 条目被淘汰（粗）两张表，取用时门卫优先
        const activeGateBlocks = new Map();
        const activeEntryDrops = new Map();
        // 会话锁（02-17）：已绑定渠道时只让锁定渠道的那条模型参与本轮选路
        let pinnedProvider = '';
        let pinnedModel = '';
        if (sessionPin && typeof sessionPin === 'object') {
            if (typeof sessionPin.provider === 'string') {
                pinnedProvider = sessionPin.provider;
            }
            if (typeof sessionPin.model === 'string') {
                pinnedModel = sessionPin.model;
            }
        }
        for (const pool of pools ?? []) {
            for (const member of pool.members ?? []) {
                if (pinnedProvider) {
                    if (member.provider !== pinnedProvider) {
                        continue;
                    }
                    if (pinnedModel && member.model !== pinnedModel) {
                        continue;
                    }
                }
                const caps = member.capabilities;
                // 状态键与知识库键分开：channelState / 换号锁 / 冷却 / 计费 / registry 委托用复合键
                // （接入id::渠道id），模型评分 / 实测健康分 / 官方性 / 归类 / 人工名单 / 上下文上限
                // 这些按知识库或配置查的用裸渠道 id（适配器内部也只认裸 id）。
                const channelId = rawChannelIdOf(member.provider);
                const activeAccount = channelState.stateOf(member.provider).activeAccountId;
                // 本单已在该条目上撞过「渠道参数 / 上下文不兼容」（tabbit 工具预算、豆包小请求、
                // codearts 10MiB…）：渠道没坏、号没坏，但这单别再撞同一条目——只记本单，不影响其他请求。
                if (excludeEntries && excludeEntries.has(`${member.provider}|${member.model}`)) {
                    rejectMember(member.provider, member.model, 'excludedThisRequest', '本单已在该条目上撞过渠道参数不兼容', null);
                    if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                        activeEntryDrops.set(member.provider, 'excludedThisRequest');
                    }
                    continue;
                }
                if (!caps) {
                    rejectMember(member.provider, member.model, 'noCapability', '成员没有能力信息', null);
                    if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                        activeEntryDrops.set(member.provider, 'noCapability');
                    }
                    continue;
                }
                // 视觉硬门槛（只对带图请求）：人工名单三态（有 / 无 / 跟随目录）+ 运行时失败屏蔽，
                // 任一命中就跳过这个条目；纯文本请求不走到这里。
                if (needsImages) {
                    const manualVision = visionEnabledProviders.has(channelId)
                        ? 'on'
                        : (visionDisabledProviders.has(channelId) ? 'off' : null);
                    if (manualVision === 'off') {
                        rejectMember(member.provider, member.model, 'visionDisabled', '渠道在人工无视觉名单里', null);
                        if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                            activeEntryDrops.set(member.provider, 'visionDisabled');
                        }
                        continue;
                    }
                    // 人工标「有视觉」时覆盖目录的 false；运行时失败仍然优先（下面单独判）
                    if (manualVision !== 'on' && caps.supportsImages !== true) {
                        rejectMember(member.provider, member.model, 'noImageSupport', '目录标记该模型不支持图片', null);
                        if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                            activeEntryDrops.set(member.provider, 'noImageSupport');
                        }
                        continue;
                    }
                    if (channelState.isVisionBlocked(member.provider, member.model, now)) {
                        rejectMember(member.provider, member.model, 'visionBlocked', '图片能力被运行时屏蔽（上传失败 / 不支持图片输入）', null);
                        if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                            activeEntryDrops.set(member.provider, 'visionBlocked');
                        }
                        continue;
                    }
                }
                // 工具硬门槛（只对带工具请求）：人工三态（支持 / 不支持 / 跟随目录）优先于目录声明；
                // 账号级的「不支持工具」标记仍由下面账号门卫逐个跳过（同渠道其它号照常可用）。
                if (needsTools) {
                    const manualTool = toolEnabledProviders.has(channelId)
                        ? 'on'
                        : (toolDisabledProviders.has(channelId) ? 'off' : null);
                    if (manualTool === 'off') {
                        rejectMember(member.provider, member.model, 'toolDisabled', '渠道在人工不支持工具名单里', null);
                        if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                            activeEntryDrops.set(member.provider, 'toolDisabled');
                        }
                        continue;
                    }
                    // 人工标「支持工具」时覆盖目录的 false；运行时账号标记仍然优先（下面单独判）
                    if (manualTool !== 'on' && caps.supportsToolCall !== true) {
                        rejectMember(member.provider, member.model, 'noToolSupport', '目录标记该模型不支持工具调用', null);
                        if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                            activeEntryDrops.set(member.provider, 'noToolSupport');
                        }
                        continue;
                    }
                }
                // 上下文上限：人工标注与运行时学习取更小的那个；只跳过超过上限的请求，小请求照常用
                {
                    const manualLimit = Math.round(Number(contextLimits[`${channelId}|${member.model}`]) || 0);
                    const runtimeCap = channelState.contextCapOf(member.provider, member.model, now);
                    let contextLimit = manualLimit > 0 ? manualLimit : 0;
                    if (runtimeCap && runtimeCap.tokens > 0) {
                        contextLimit = contextLimit > 0 ? Math.min(contextLimit, runtimeCap.tokens) : runtimeCap.tokens;
                    }
                    if (contextLimit > 0 && Number(contextTokens) > contextLimit) {
                        const source = runtimeCap && contextLimit === runtimeCap.tokens ? '自动' : '人工';
                        rejectMember(
                            member.provider,
                            member.model,
                            'contextCap',
                            `本轮约 ${contextTokens} token，超过${source}上限 ${contextLimit}`,
                            null
                        );
                        if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                            activeEntryDrops.set(member.provider, 'contextCap');
                        }
                        continue;
                    }
                }
                const memberTier = Number(member.maxTier) || 0;
                if (tier) {
                    if (memberTier < tierIdx) {
                        rejectMember(member.provider, member.model, 'tierTooLow', `条目最高 ${memberTier} 档 < 本轮 ${tierIdx} 档`, null);
                        if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                            activeEntryDrops.set(member.provider, 'tierTooLow');
                        }
                        continue;
                    }
                } else {
                    // 档位表没有够用档（如输出需求超过表内最高输出）：不能跳过门禁放行全部条目，
                    // 必须按成员真实能力过滤，上下文 / 输出装不下的条目直接淘汰
                    const maxInput = Number(caps?.maxInputTokens);
                    if (!Number.isFinite(maxInput) || maxInput <= 0 || contextTokens > maxInput) {
                        let inputDetail = '模型目录未声明上下文上限';
                        if (Number.isFinite(maxInput) && maxInput > 0) {
                            inputDetail = `本轮约 ${contextTokens} token，超过模型目录上下文上限 ${maxInput}`;
                        }
                        rejectMember(member.provider, member.model, 'contextCap', inputDetail, null);
                        if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                            activeEntryDrops.set(member.provider, 'contextCap');
                        }
                        continue;
                    }
                    const maxOutput = Number(caps?.maxOutputTokens);
                    if (!Number.isFinite(maxOutput) || maxOutput <= 0 || outputTokens > maxOutput) {
                        let outputDetail = '模型目录未声明输出上限';
                        if (Number.isFinite(maxOutput) && maxOutput > 0) {
                            outputDetail = `条目最大输出 ${maxOutput} < 本轮输出需求 ${outputTokens}`;
                        }
                        rejectMember(member.provider, member.model, 'tierTooLow', outputDetail, null);
                        if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                            activeEntryDrops.set(member.provider, 'tierTooLow');
                        }
                        continue;
                    }
                }
                if (registry.isModelEnabled(member.provider, member.model) === false) {
                    rejectMember(member.provider, member.model, 'modelDisabled', '模型已停用', null);
                    if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                        activeEntryDrops.set(member.provider, 'modelDisabled');
                    }
                    continue;
                }
                // 条目级排除：route_empty 这类模型级问题只关这个「渠道 × 模型」，不连带整条渠道
                if (channelState.isModelExcluded(member.provider, member.model, now)) {
                    rejectMember(member.provider, member.model, 'modelExcluded', '条目被临时排除（组内无可用成员 / 能力不匹配）', null);
                    if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                        activeEntryDrops.set(member.provider, 'modelExcluded');
                    }
                    continue;
                }
                // 价格硬上限：每百万 token 预估价超过上限的条目直接不用（0 = 不设上限）
                if (maxPricePerMillion > 0) {
                    const price = costOfEntry(member.provider, member.model, contextTokens, outputTokens);
                    if (price && price.perMillion > maxPricePerMillion) {
                        rejectMember(member.provider, member.model, 'priceTooHigh', `每百万约 ${price.perMillion.toFixed(2)}，超过上限 ${maxPricePerMillion}`, null);
                        if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                            activeEntryDrops.set(member.provider, 'priceTooHigh');
                        }
                        continue;
                    }
                }
                // Router 自动停用名单（2026-12-11 新增）：条目熔断升级到第 2 级后写进名单，
                // 调度器不再选它，直到人工恢复。放在门卫链末尾：不重排原有 8 道门的顺序。
                if (modelDisableStore.isDisabled(member.provider, member.model)) {
                    rejectMember(member.provider, member.model, 'routerDisabled', 'Router 已自动停用该条目（上游反复拒绝，需人工恢复）', null);
                    if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                        activeEntryDrops.set(member.provider, 'routerDisabled');
                    }
                    continue;
                }
                // 过门卫：逐号判定并记下卡在哪道门（原来只留结果，过程丢了）
                const usableAccounts = [];
                const blockedAccounts = [];
                for (const accountId of member.accounts ?? []) {
                    const account = accountById.get(accountId);
                    // 本单已在这条渠道的这个号上被网关限制器拦过：渠道没坏、号没坏，就是这单别再打它
                    if (exclude && exclude.has(channelAccountKey(member.provider, accountId))) {
                        blockedAccounts.push({ accountId, reason: 'excludedThisRequest' });
                        continue;
                    }
                    const reason = channelState.accountBlockReason(account, now);
                    if (reason) {
                        blockedAccounts.push({ accountId, reason });
                        continue;
                    }
                    // 带工具的请求跳过被判过「不支持工具调用」的号（403 特性限制打上的标记）
                    if (needsTools && channelState.isFeatureBlocked(member.provider, accountId, 'tools', now)) {
                        blockedAccounts.push({ accountId, reason: 'featureBlocked' });
                        continue;
                    }
                    // 这个号在这个模型上被判过「没权限」（如豆包工作 doubaowork_model_restricted）：
                    // 只跳过该「号 × 模型」组合，同号其他模型照常（不是整号冷却）
                    if (channelState.isAccountModelExcluded(member.provider, accountId, member.model, now)) {
                        blockedAccounts.push({ accountId, reason: 'accountModelExcluded' });
                        continue;
                    }
                    // 网关限制器按模型拦下了这个组合（如 ZCode 的 GLM-5.3-Flash 额度用尽、
                    // GLM-5.4 照常）：只跳过这个组合，同号其他模型照常，不锁整号。
                    if (registry.isAccountModelBlocked?.(accountId, member.model, member.provider)) {
                        blockedAccounts.push({ accountId, reason: 'limiterModelBlocked' });
                        continue;
                    }
                    // 网关侧模型级限流（如 WorkBuddy 6004 只限 deepseek-v4.1-flash 这个模型）：
                    // 只跳过该「号 × 模型」，同号其它模型照常；不再折成整号冷却。
                    if (gatewayModelLimitUntil(account, member.model, now) > 0) {
                        blockedAccounts.push({ accountId, reason: 'gatewayModelRateLimit' });
                        continue;
                    }
                    if (!registry.isAccountRoutable(account)) {
                        // 区间限制停选在 blocks 里单独标记 balanceRangeBlocked 供审计展示（不放宽换号锁，`02-15`）
                        let balanceRangeBlocked = false;
                        if (account) {
                            if (account.balanceRange && account.balanceRange.blocked === true) {
                                balanceRangeBlocked = true;
                            } else if (account.lastError === 'balanceRange' || account.limitedReason === 'balanceRange') {
                                balanceRangeBlocked = true;
                            }
                        }
                        // 单号日调用次数上限：单独标记 dailyLimitBlocked 供审计展示（不放宽换号锁，`02-15`）
                        let dailyLimitBlocked = false;
                        if (account) {
                            if (account.dailyLimit && account.dailyLimit.blocked === true) {
                                dailyLimitBlocked = true;
                            } else if (account.limitedReason === 'dailyCallLimit') {
                                dailyLimitBlocked = true;
                            }
                        }
                        // 原因码：日上限单独记 dailyCallLimit；零额度 / 网关限制器单独记原因码（供 1 小时换号锁识别），
                        // 区间攒分、保留积分线等其余受限统一记 notRoutable
                        let accountReason = accountLimitedBlockReason(account);
                        if (dailyLimitBlocked) {
                            accountReason = 'dailyCallLimit';
                        }
                        blockedAccounts.push({ accountId, reason: accountReason, balanceRangeBlocked, dailyLimitBlocked });
                        continue;
                    }
                    if (registry.hasAcctGroup(member.provider, member.model, accountId)) {
                        usableAccounts.push(accountId);
                    } else {
                        blockedAccounts.push({ accountId, reason: 'noGroup' });
                    }
                }
                if (usableAccounts.length === 0) {
                    rejectMember(member.provider, member.model, 'noUsableAccount', '该条目下没有过门卫的账号', blockedAccounts);
                    // 全部号被门卫挡住的条目也要记门卫原因：换号审计要写「为什么换」，
                    // 只在命中可用条目时记会把冷却 / 停用这类真因丢成 notInEntry
                    if (activeAccount && !activeGateBlocks.has(member.provider)) {
                        const hit = blockedAccounts.find(block => block.accountId === activeAccount);
                        if (hit) {
                            activeGateBlocks.set(member.provider, hit.reason);
                        }
                    }
                    continue;
                }
                // 旧号卡在门卫上 → 记原因（换号审计要写「为什么换」）
                if (activeAccount && !activeGateBlocks.has(member.provider)) {
                    const hit = blockedAccounts.find(block => block.accountId === activeAccount);
                    if (hit) {
                        activeGateBlocks.set(member.provider, hit.reason);
                    }
                }
                const list = byProvider.get(member.provider) ?? [];
                list.push({
                    model: member.model,
                    accounts: usableAccounts,
                    capabilities: caps,
                    maxTier: memberTier,
                    gatewayOrder: member.gatewayOrder ?? 0
                });
                byProvider.set(member.provider, list);
            }
        }

        // 尝试顺序（1 起）：按渠道「本单可服务条目」的最小上下文 / 输出规格档从小到大编号。
        // 与「调度排序」页共用同一算法：调度器传 canServe（档位够的条目才参与取最小），
        // 页面冠军表不传（按渠道家底取最小档）——渠道靠某个小模型拿到好家底、
        // 对本单模型却只有高档条目时，本单不再占着小档位的坑（2026-12-09 架构师确认）。
        const channelOrders = computeChannelOrders(
            pools,
            (provider, model) => registry.isModelEnabled(provider, model) !== false,
            tier ? (provider, member) => (Number(member.maxTier) || 0) >= tierIdx : null
        );
        // 池下标：老口径（capDesc）里渠道顺位就是它，只在模型评分等全平后才比
        const providerOrder = new Map();
        (pools ?? []).forEach((pool, index) => {
            for (const member of pool.members ?? []) {
                if (!providerOrder.has(member.provider)) {
                    providerOrder.set(member.provider, index);
                }
            }
        });

        // 渠道梯队：正常 → 候选 → 备选。
        // 名单：配置里配的渠道族键（小写）；候选名单 = 第二梯队，备选名单 = 第三梯队。
        // 按族匹配：写 'zcode' 时 zcode-plugin 等同族成员一起进梯队（与调度惩罚同口径）。
        // 判族用现场族表：与 channelState 的族归一同一份纯函数（名称亲和 + 插件包 + 显示名桥接）。
        // 旧配置键 fallbackProviders 只做读取兼容，保存后统一写成 candidateProviders。
        let candidateList = routing.candidateProviders;
        if (!Array.isArray(candidateList)) {
            candidateList = routing.fallbackProviders;
        }
        if (!Array.isArray(candidateList)) {
            candidateList = [];
        }
        let backupList = routing.backupProviders;
        if (!Array.isArray(backupList)) {
            backupList = [];
        }
        let familyMap = null;
        if (candidateList.length > 0 || backupList.length > 0) {
            const allIds = [];
            for (const pool of pools ?? []) {
                for (const member of pool.members ?? []) {
                    allIds.push(rawChannelIdOf(member.provider));
                }
            }
            familyMap = channelFamiliesOf(allIds);
        }
        // 梯队判据（shared/channelTier.js）：梯队名 + 梯队内位次（名单顺序 = 优先级）。
        const tierGate = buildChannelTierGate({
            candidateProviders: candidateList,
            backupProviders: backupList,
            familyMap
        });
        /**
         * 本轮要跑的梯队（'normal' / 'candidate' / 'backup'）。
         * 三档互斥：正常选路只跑正常梯队，候选 / 备选各跑各的。
         *
         * 名单为空的那一档视为「没启用」：这一轮退回跑正常梯队（候选 / 备选都空时，
         * 「只跑候选」就是没有候选，不该把普通渠道全跳过）。
         */
        let runTier = channelTier === TIER_CANDIDATE ? TIER_CANDIDATE
            : (channelTier === TIER_BACKUP ? TIER_BACKUP : TIER_NORMAL);
        if (runTier === TIER_CANDIDATE && !tierGate.hasCandidate) {
            runTier = TIER_NORMAL;
        }
        if (runTier === TIER_BACKUP && !tierGate.hasBackup) {
            runTier = TIER_NORMAL;
        }
        const scored = [];
        for (const [provider, entries] of byProvider) {
            // 梯队门（放在所有门卫最前）：
            // - 正常选路跳过候选与备选梯队，它们只在正常渠道接不住时上场；
            // - 只跑某一梯队时，其它梯队一条不碰（正常渠道刚才已经试过了）。
            // - 会话锁定渠道（02-17）不按梯队门拦：会话绑到候选 / 备选渠道后继续用那条，不被正常梯队抢回。
            const tierInfo = tierGate.resolve(rawChannelIdOf(provider));
            if (!pinnedProvider && tierInfo.tier !== runTier) {
                if (tierInfo.tier === TIER_CANDIDATE) {
                    rejectProvider(provider, 'candidateHeld', '候选渠道：正常渠道能接时不参与选路');
                } else if (tierInfo.tier === TIER_BACKUP) {
                    rejectProvider(provider, 'backupHeld', '备选渠道：正常与候选渠道能接时不参与选路');
                }
                continue;
            }
            // 裸渠道 id：入口闸、知识库（模型评分 / 官方性）、实测健康分都按它查；状态仍按复合 provider 记。
            // 知识库是公共的：zcode2api 反代的就是智谱官方客户端，渠道来源照知识库判。
            const channelId = rawChannelIdOf(provider);
            const state = channelState.stateOf(provider);
            // 并发上限：按渠道单独配的覆盖优先，没配跟随全局值（取法与 proxy 抢位置同一份）
            const maxInFlight = channelState.maxInFlightOf(provider);
            // 会话锁位（02-17）：新会话按渠道并发上限分配锁位，已绑定会话数达到上限的渠道不再出票
            if (!pinnedProvider && sessionHeldOf) {
                const held = Number(sessionHeldOf(provider));
                if (Number.isFinite(held) && held >= maxInFlight) {
                    rejectProvider(provider, 'sessionSlotsFull', `已绑定 ${held} 个会话 / 并发上限 ${maxInFlight}`);
                    continue;
                }
            }
            if (state.inFlight >= maxInFlight) {
                rejectProvider(provider, 'inFlightFull', `处理中 ${state.inFlight} / 上限 ${maxInFlight}`);
                continue;
            }
            // 外部并发闸：渠道上游是别的号池入口时，先看入口的处理中数（读的是后台刷新的快照，
            // 读不到或过期就放行）。只跳过这次、不写冷却：满载是「此刻忙」，不是渠道坏了。
            if (externalInflight) {
                const external = externalInflight.check(channelId, now);
                if (external) {
                    rejectProvider(provider, 'externalInflightFull', external.reason);
                    continue;
                }
            }
            if (channelState.isSwitching(provider)) {
                rejectProvider(provider, 'switching', '换号进行中');
                continue;
            }
            if (channelState.isChannelCooling(provider, now)) {
                rejectProvider(provider, 'channelCooling', '渠道退避中');
                continue;
            }
            const active = state.activeAccountId;
            const activeExcluded = Boolean(active) && Boolean(exclude) && exclude.has(channelAccountKey(provider, active));
            const activeUsable = Boolean(active) && !activeExcluded
                && entries.some(entry => entry.accounts.includes(active));
            let sticky;
            let servable;
            let switchReason = null;
            if (activeUsable) {
                sticky = 0;
                servable = entries.filter(entry => entry.accounts.includes(active));
            } else if (!active) {
                sticky = 1;
                servable = entries;
            } else if (state.inFlight === 0 && !channelState.isSwitchLocked(provider, now)) {
                // 换号：旧号还在，但这次用不了了（卡门卫 / 不在本轮服务范围）
                // 换号锁优先级最高（`02-15`）：任何原因都必须等锁释放、处理中清零，无例外
                sticky = 2;
                servable = entries;
                if (activeGateBlocks.has(provider)) {
                    switchReason = activeGateBlocks.get(provider);
                } else if (activeEntryDrops.has(provider)) {
                    switchReason = activeEntryDrops.get(provider);
                } else {
                    switchReason = 'notInEntry';
                }
            } else {
                // 旧号不可用，但既不能换号（处理中没清零）也不能换（换号锁没释放）
                if (state.inFlight > 0) {
                    rejectProvider(provider, 'activeBusy', `旧号不可用，但渠道处理中 ${state.inFlight} 没清零`);
                } else {
                    rejectProvider(provider, 'switchLocked', '旧号不可用，但换号锁未释放');
                }
                continue;
            }

            // 条目挑选：模型评分 → 实测健康分 → 官方性 → 成本（按模式）→ 最小够用（档位为 null 时改挑最大输出兜底）
            const ranked = servable.map(item => {
                const price = costOfEntry(provider, item.model, contextTokens, outputTokens);
                return {
                    item,
                    cap: capabilityScoreOf(channelId, item.model, capability, aliases),
                    obs: observedScoreOf(channelId, item.model),
                    obsMeasured: observedMeasuredOf(channelId, item.model),
                    off: officialnessOf(channelId, item.model),
                    cost: price === null ? null : price.cost
                };
            });
            if (!tier) {
                ranked.sort((l, r) => r.item.capabilities.maxOutputTokens - l.item.capabilities.maxOutputTokens);
            } else {
                ranked.sort((l, r) => {
                    const leftCap = l.cap ?? -1;
                    const rightCap = r.cap ?? -1;
                    if (leftCap !== rightCap) {
                        return rightCap - leftCap;
                    }
                    if (useObserved && l.obs !== r.obs) {
                        return r.obs - l.obs;
                    }
                    if (l.off !== r.off) {
                        return r.off - l.off;
                    }
                    if (costMode !== 'off') {
                        const leftCost = l.cost ?? Number.POSITIVE_INFINITY;
                        const rightCost = r.cost ?? Number.POSITIVE_INFINITY;
                        if (leftCost !== rightCost) {
                            return leftCost - rightCost;
                        }
                    }
                    if (l.item.maxTier !== r.item.maxTier) {
                        return l.item.maxTier - r.item.maxTier;
                    }
                    if (l.item.capabilities.maxInputTokens !== r.item.capabilities.maxInputTokens) {
                        return l.item.capabilities.maxInputTokens - r.item.capabilities.maxInputTokens;
                    }
                    if (l.item.capabilities.maxOutputTokens !== r.item.capabilities.maxOutputTokens) {
                        return l.item.capabilities.maxOutputTokens - r.item.capabilities.maxOutputTokens;
                    }
                    return l.item.gatewayOrder - r.item.gatewayOrder;
                });
            }
            const entry = ranked[0]?.item ?? null;
            if (!entry) {
                rejectProvider(provider, 'noEntry', '没有可服务条目');
                continue;
            }
            scored.push({
                provider,
                entry,
                sticky,
                switchReason,
                capScore: ranked[0].cap,
                // 归类行键（快照审计用）：代表条目按归类映射 / 内置猜法归属的家族键，决策弹窗展示，一眼核对映射生效
                groupKey: resolveModelGroup(channelId, entry.model, aliases).key,
                observed: ranked[0].obs,
                observedRank: ranked[0].obs,
                // 跨档质量兜底用：代表条目是否已有非中性实测（中性不让位也不越档）
                observedMeasured: ranked[0].obsMeasured,
                official: ranked[0].off,
                cost: ranked[0].cost,
                tier: channelOrders.get(provider)?.tier ?? Number.MAX_SAFE_INTEGER,
                poolOrder: providerOrder.has(provider) ? providerOrder.get(provider) : Number.MAX_SAFE_INTEGER,
                // 梯队内位次（名单顺序 = 优先级，1 起）：候选 / 备选梯队内靠前的先上；
                // 正常梯队全是 0（同梯队内按原比较器排，不受名单影响）。
                tierRank: tierInfo.rank,
                inFlight: state.inFlight,
                lastServedAt: state.lastServedAt
            });
        }
        /**
         * 探测结果（只给 probe 用）：报「此刻能接单的渠道有哪几条」，不选号、不改运行态。
         *
         * `servable` 是本轮按门卫与排序全部通过的渠道（scored 已是排好序的候选）。
         *
         * 原因分两层汇总，两层都要给：
         * - `rejected`：**渠道级**淘汰（退避 / 处理中满 / 外部闸 / 换号锁 / 候选梯队没上场）；
         * - `dropped`：**成员级**淘汰（条目停用 / 熔断排除 / 没号过门卫 / 档位不够）。
         * 只给渠道级是不够的 —— 渠道只有一个条目、全号冷却时，渠道级淘汰表是空的，
         * 页面就会显示「0 条可用」却一个原因都说不出。反过来只给成员级也会丢掉「整条退避」这类真因。
         *
         * 返回形状刻意与真实 select 不同（没有 accountId / score），误拿它当选路结果转发会因缺字段直接失败。
         */
        function buildProbeResult(servable) {
            /** 按原因码汇总（reason → 条数），条数多的排前面 */
            const tally = (rows) => {
                const counts = new Map();
                for (const item of rows) {
                    counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
                }
                return [...counts.entries()]
                    .map(([reason, count]) => ({ reason, count }))
                    .sort((left, right) => right.count - left.count);
            };
            return {
                probe: true,
                /** 能接单的渠道（按调度顺序，第一条就是真实选路会中的那条） */
                providers: servable.map(item => ({
                    provider: item.provider,
                    model: item.entry.model,
                    accounts: item.entry.accounts.length
                })),
                /** 能接单的渠道数 = 上面数组长度（调用方别自己再数一遍，口径只留一处） */
                available: servable.length,
                /** 渠道级淘汰原因汇总 */
                rejected: tally(rejected),
                /** 成员级淘汰原因汇总（渠道还在、条目不行：没号过门卫 / 条目排除 / 档位不够） */
                dropped: tally(droppedMembers),
                /**
                 * 逐条淘汰明细（原始数组，probe 模式不截断）：
                 * 汇总 tally 只给「某原因 × N」，渠道名在汇总那一步丢了 ——
                 * 「可用渠道」表格要看「哪条渠道、什么原因」，这里把渠道 / 条目带出来。
                 * 只到渠道 / 条目级（不带宽 blocks 账号级明细）。
                 */
                rejectedRows: rejected.map(item => ({
                    provider: item.provider,
                    reason: item.reason,
                    detail: item.detail ?? ''
                })),
                droppedRows: droppedMembers.map(item => ({
                    provider: item.provider,
                    model: item.model,
                    reason: item.reason,
                    detail: item.detail ?? ''
                })),
                rejectedTotal,
                droppedTotal,
                // 探测也带档位：页面上能看出「这轮按几档算的」，与真实选路口径一致
                tier
            };
        }
        if (scored.length === 0) {
            // 探测模式要回「为什么 0 条」，真实选路保持返回 null
            if (probe) {
                return buildProbeResult([]);
            }
            // 会话锁定渠道没选上：把原因回给调用方（忙 → 排队等位；不可用 → 解绑重选）
            if (pinnedProvider && pinOut && typeof pinOut === 'object') {
                let reason = '';
                let detail = '';
                for (const item of rejected) {
                    if (item.provider === pinnedProvider) {
                        reason = item.reason;
                        detail = item.detail;
                        break;
                    }
                }
                if (!reason) {
                    for (const item of droppedMembers) {
                        if (item.provider !== pinnedProvider) {
                            continue;
                        }
                        if (pinnedModel && item.model !== pinnedModel) {
                            continue;
                        }
                        reason = item.reason;
                        detail = item.detail;
                        break;
                    }
                }
                if (!reason) {
                    reason = 'pinnedUnavailable';
                    detail = '锁定渠道本轮没有可服务条目';
                }
                pinOut.reason = reason;
                pinOut.detail = detail;
            }
            return null;
        }

        // 选路排序（比较器在 channelOrder.js，与「模型排序」页共用）：
        // 梯队内位次（候选 / 备选梯队：名单顺序 = 优先级，靠前先上）→ 渠道顺位（本单可服务条目的最小档，
        // 低档有实测且差距到阈值让高档越档）→ 实测健康分 → 官方性 →〔成本（prefer）〕→ 粘性 → 处理中 → 最久没服务 →〔成本（tiebreak）〕→ 渠道名
        // capDesc 口径退回老顺序：模型评分 → 实测健康分 → 官方性 →〔成本〕→ 池下标 → 粘性 → …
        const compareCtx = {
            mode: priorityMode,
            costMode,
            useObserved,
            healthCrossTierGap: Number(routing.healthCrossTierGap ?? 30),
            // 梯队内位次当第一键：候选 / 备选梯队里名单靠前的先上；正常梯队全是 0，等价于不生效
            tierRankFirst: true
        };
        scored.sort((left, right) => compareChannelCandidates(left, right, compareCtx));
        const picked = scored[0];
        // 选中渠道所在族「此刻可服务号数」：同族（含插件条目）所有可服务条目的账号并集。
        // 给 429 升级判账号门槛用：族里只剩 1 个能接单的号时，按配置的「≥2 个号」永远升不了级
        // （channelState.noteRateLimit 按它把门槛收敛到实际号数）。
        let pickedFamily = '';
        if (picked) {
            pickedFamily = channelState.familyKeyOf(picked.provider);
        }
        const familyAccounts = new Set();
        if (picked) {
            // 必须遍历 byProvider（同族全部可服务条目），不能只遍历 scored（每家只有代表条目 ranked[0]）：
            // 同族不同模型条目各挂不同号时，只看代表条目会漏算其它条目的号，把多号族误判成单号族。
            for (const [provider, entries] of byProvider) {
                if (channelState.familyKeyOf(provider) !== pickedFamily) {
                    continue;
                }
                for (const entry of entries) {
                    let entryAccounts = [];
                    if (Array.isArray(entry.accounts)) {
                        entryAccounts = entry.accounts;
                    }
                    for (const accountId of entryAccounts) {
                        familyAccounts.add(accountId);
                    }
                }
            }
        }

        // 决策快照：按最终名次记候选渠道，每个排序键都留，事后能核对算法为什么这么排
        if (traceEnabled) {
            for (const item of scored) {
                if (candidates.length >= maxCandidates) {
                    break;
                }
                candidates.push({
                    provider: item.provider,
                    model: item.entry.model,
                    accounts: item.entry.accounts.length,
                    // 模型能力（候选表展示用）：上下文窗口 / 最大输出，快照时一并记下，事后不用再查注册表
                    contextWindow: Number(item.entry.capabilities?.maxInputTokens) || null,
                    maxOutputTokens: Number(item.entry.capabilities?.maxOutputTokens) || null,
                    capScore: item.capScore,
                    groupKey: item.groupKey ?? null,
                    observed: Math.round(item.observed * 10) / 10,
                    official: item.official,
                    cost: item.cost === null ? null : Math.round(item.cost * 10000) / 10000,
                    tier: item.tier,
                    order: item.poolOrder,
                    // 梯队内位次（名单顺序 = 优先级）：候选 / 备选梯队里靠前的先上，页面可核对
                    tierRank: item.tierRank ?? 0,
                    sticky: item.sticky,
                    inFlight: item.inFlight,
                    lastServedAt: item.lastServedAt,
                    picked: item === picked
                });
            }
        }

        // 探测模式到这里就够了：scored 已经过完整门卫链（渠道 / 条目 / 账号 / 单号组），
        // 它就是「此刻能接单的渠道」。再往下会写活跃号、转游标、算换号现场 —— 探测一律不做。
        if (probe) {
            return buildProbeResult(scored);
        }

        // 账号：粘性直用活跃号；否则从游标位置轮换挑下一个可用号（门卫在候选过滤时已过，此处再核一遍防竞态）
        const state = channelState.stateOf(picked.provider);
        const uniqueAccounts = [...new Set(picked.entry.accounts)];
        let accountId = picked.sticky === 0 ? state.activeAccountId : null;
        let cursorStart = null;
        if (!accountId) {
            cursorStart = uniqueAccounts.length > 0 ? channelState.nextCursor(picked.provider) % uniqueAccounts.length : 0;
            const ordered = orderAccountsForPick(uniqueAccounts, accountById, {
                mode: accountPickMode,
                freshSec: creditExpiryFreshSec,
                cursorStart,
                now
            });
            for (const candidate of ordered) {
                const account = accountById.get(candidate);
                if (channelState.isAccountUsable(account, now) && registry.isAccountRoutable(account)
                    && !registry.isAccountModelBlocked?.(candidate, picked.entry.model, picked.provider)
                    && !(exclude && exclude.has(channelAccountKey(picked.provider, candidate)))) {
                    accountId = candidate;
                    break;
                }
            }
            if (!accountId) {
                return null;
            }
        }

        // 换号现场：换自谁 → 换到谁、为什么换、轮换游标落在第几个
        let switchInfo = null;
        if (picked.sticky === 2) {
            switchInfo = {
                fromAccount: state.activeAccountId,
                toAccount: accountId,
                reason: picked.switchReason ?? 'notInEntry',
                cooldownRemainingSec: channelState.accountCooldownRemaining(picked.provider, state.activeAccountId, now),
                cursorStart,
                accountsInEntry: uniqueAccounts.length,
                // 选号策略进流水：换号审计能看出这次是按游标还是按到期挑的号
                accountPickMode
            };
        }

        return {
            provider: picked.provider,
            accountId,
            model: picked.entry.model,
            // 选中模型的真实输出上限：出站要把客户端声明的 max_*tokens 收敛到这个数，否则 300K 打到 6.4 万模型上会被上游拒或截断
            modelMaxOutputTokens: Number(picked.entry.capabilities?.maxOutputTokens) || 0,
            // 选中渠道族此刻可服务号数（429 升级账号门槛收敛用，见 channelState.noteRateLimit）
            familyAccountCount: familyAccounts.size,
            score: picked.sticky,
            tier,
            contextTokens,
            // 上下文需求来源：usage（以上一单返回 token 为锚 + 新增粗估）/ estimate（本轮字符粗估）
            contextSource,
            // 本轮原始字符估算（未锚定）：成功响应用来记会话样本，供下一轮算新增差值
            contextEstimate,
            outputTokens,
            // 档位是怎么算出来的（声明 / 实测 / 封顶哪个说了算），换号流水要能回放
            outputPlan,
            switchInfo,
            trace: traceEnabled
                ? {
                    candidates,
                    rejected,
                    droppedMembers,
                    rejectedTotal,
                    droppedTotal,
                    candidateTotal: scored.length
                }
                : null
        };
    }

    return { select, estimateContextTokens, outputNeed, tierFor };
}
