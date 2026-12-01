import { USAGE_TIERS } from './groupReconciler.js';
import { resolveModelGroup } from '../../shared/modelMeta.js';
import { lookupChannelMeta, isSuspectModel } from '../../shared/channelMeta.js';
import { estimateRequestCost } from './costModel.js';

/**
 * 调度器（阶段 2）：能力分 → 官方性 → 渠道顺位 → 粘性 → 负载平局 → 账号。
 *
 * 规则（架构师定的）：
 * - 渠道并发上限（默认 2，跨池跨模型合计）；同渠道同时只用一个活跃号；
 * - 选路排序键（从主到次）：
 *   ① 能力分：配置 modelCapability 的自定义分优先，缺配回落知识库权威分（bench），都没有归「其他」组垫底；
 *   ② 官方性：中转给的是模型厂牌原版权重（官方直转）优先于「无法确认」；
 *   ③ 渠道顺位：池表里渠道第一次出现的先后；
 *   ④ 粘性：活跃号直连 > 首次激活 > 换号——降为组内平局，避免同偏好内反复换号；
 *   ⑤ 负载：在飞最少 → 最久没服务 → 渠道名。
 * - 档位按本轮上下文 / 输出选最小够用：上下文 >200K 必须 ≥1M 档，300K 是硬顶；档位只做硬门槛，不参与挑模型；
 * - 模型在渠道里按「能力分 → 官方性 → 规格最小（省成本）」挑；`-1017` 与普通版是独立条目，各自按能力判断；
 * - 账号过 8 道门卫（存在 / 启用 / 凭证 / 重登 / 过期 / 网关冷却 / 本侧冷却 / 限流）+ 第 9 道门（单号组就绪）才算可用。
 */

/**
 * 中转站渠道的能力分扣减：官方直转渠道维持模型原分，其余（中转站 / 渠道未收录 / 存疑）减 5 分。
 * 这样同一个模型在官方直转渠道上天然排在前面；扣减后的分才是调度排序用的「生效分」。
 */
const RELAY_PENALTY = 5;

/**
 * 模型基础能力分：人工配置（键 = 归一化模型 id / 知识库条目键 / 家族前缀，长键优先）
 * 优先；没配再看知识库权威分（bench），都没有返回 null（归「其他」组）。
 * 归类走 resolveModelGroup（渠道×模型粒度）：架构师配的 modelAliases 优先，没配时与内置猜法完全一致。
 */
function baseCapabilityScoreOf(provider, model, conf, aliases) {
    const resolved = resolveModelGroup(provider, model, aliases);
    if (!resolved.key) {
        return null;
    }
    const exact = Number(conf[resolved.key]);
    if (Number.isFinite(exact)) {
        return exact;
    }
    const meta = resolved.meta;
    if (meta) {
        const byKey = Number(conf[meta.key]);
        if (Number.isFinite(byKey)) {
            return byKey;
        }
        if (meta.bench && Number.isFinite(Number(meta.bench.score))) {
            return Number(meta.bench.score);
        }
    }
    let best = null;
    for (const [key, value] of Object.entries(conf)) {
        const score = Number(value);
        if (!Number.isFinite(score) || !resolved.key.startsWith(key)) {
            continue;
        }
        if (best === null || key.length > best.key.length) {
            best = { key, score };
        }
    }
    return best ? best.score : null;
}

/**
 * 调度用的生效能力分：模型基础分再按渠道形态调整——
 * 官方直转渠道维持原分，中转站渠道减 RELAY_PENALTY。
 */
export function capabilityScoreOf(provider, model, conf, aliases) {
    const base = baseCapabilityScoreOf(provider, model, conf, aliases);
    if (base === null) {
        return null;
    }
    if (officialnessOf(provider, model) === 1) {
        return base;
    }
    return base - RELAY_PENALTY;
}

/** 官方性：官方转发渠道且非存疑模型 = 1（给到的是厂牌原版权重），其余 0（无法确认）。 */
export function officialnessOf(provider, model) {
    const channel = lookupChannelMeta(provider);
    if (!channel || channel.relay !== 'official') {
        return 0;
    }
    return isSuspectModel(channel, model) ? 0 : 1;
}

export function createScheduler({ config, channelState, registry, metrics = null }) {
    const routing = config.routing ?? {};

    /**
     * 实测分（0–100，50 = 中性）：数据不足时给中性分，既不奖励也不惩罚。
     * observedWeight 是放大系数：0 = 完全不看实测（等价关掉），1 = 原始分。
     */
    function observedScoreOf(provider, model) {
        if (!metrics || routing.useObservedMetrics === false) {
            return 50;
        }
        const weight = Number(routing.observedWeight);
        const factor = Number.isFinite(weight) ? weight : 1;
        const score = metrics.scoreOf(provider, model).score;
        return 50 + factor * (score - 50);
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
     * 估算本轮上下文 token：消息文本按 estimateCharsPerToken 折算（默认 1.5，宁多勿少）。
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
            chars += 8;
        }
        const perToken = Number(routing.estimateCharsPerToken) > 0 ? Number(routing.estimateCharsPerToken) : 1.5;
        return Math.ceil(chars / perToken);
    }

    /** 输出需求：max_tokens / max_completion_tokens；客户端不传用默认值（按小档算）。 */
    function outputNeed(body) {
        const requested = Number(body?.max_tokens ?? body?.max_completion_tokens ?? 0);
        return requested > 0 ? requested : Number(routing.defaultMaxTokens) || 16000;
    }

    /**
     * 档位：上下文 >200K 一律按 1M 档起步（200K 升级线），否则 300K 档起步；
     * 输出超过最高档（300K）返回 null，由模型选择兜底挑最大输出的条目。
     */
    function tierFor(contextTokens, outputTokens) {
        const tiers = Array.isArray(routing.tiers) && routing.tiers.length > 0 ? routing.tiers : USAGE_TIERS;
        const contextNeed = contextTokens > Number(routing.tierUpgradeContext ?? 200000)
            ? (tiers.length > 1 ? tiers[tiers.length - 1].context : 1000000)
            : (tiers[0]?.context ?? 300000);
        for (const tier of tiers) {
            if (tier.context >= contextNeed && tier.output >= outputTokens) {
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
    function select({ pools, accounts, body }) {
        const now = Date.now();
        const contextTokens = estimateContextTokens(body);
        const outputTokens = outputNeed(body);
        const tiers = Array.isArray(routing.tiers) && routing.tiers.length > 0 ? routing.tiers : USAGE_TIERS;
        const tier = tierFor(contextTokens, outputTokens);
        const tierIdx = tier ? tiers.indexOf(tier) + 1 : 0;
        const accountById = new Map((accounts ?? []).map(account => [account.id, account]));
        const capability = routing.modelCapability && typeof routing.modelCapability === 'object' && !Array.isArray(routing.modelCapability)
            ? routing.modelCapability
            : {};
        // 归类映射每次选路现读（与能力分同口径，改配置热生效）
        const aliases = routing.modelAliases && typeof routing.modelAliases === 'object' && !Array.isArray(routing.modelAliases)
            ? routing.modelAliases
            : {};

        // 实测健康分与成本感知：都做成可关、可调，默认不影响原有排序语义
        const useObserved = routing.useObservedMetrics !== false;
        const costMode = String(routing.costMode ?? 'off');
        const maxPricePerMillion = Number(routing.maxPricePerMTokens ?? 0);

        // 决策快照采集（换号审计用）：只收关键字段；超上限只加计数，不无限长
        const traceEnabled = routing.switchTrace !== false;
        const maxCandidates = Number(routing.switchTraceMaxCandidates ?? 20);
        const maxRejected = Number(routing.switchTraceMaxRejected ?? 30);
        const maxMembers = Number(routing.switchTraceMaxMembers ?? 30);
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

        // 每个渠道的可服务模型条目（硬门槛）：档位按「归档」过滤（人工指定优先），
        // 归档号小于需求档的条目直接淘汰；账号过 8 道门卫 + 第 9 道门（单号组就绪）
        const byProvider = new Map();
        // 旧号为何不可用：门卫挡住（精确）+ 条目被淘汰（粗）两张表，取用时门卫优先
        const activeGateBlocks = new Map();
        const activeEntryDrops = new Map();
        for (const pool of pools ?? []) {
            for (const member of pool.members ?? []) {
                const caps = member.capabilities;
                const activeAccount = channelState.stateOf(member.provider).activeAccountId;
                if (!caps) {
                    rejectMember(member.provider, member.model, 'noCapability', '成员没有能力信息', null);
                    if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                        activeEntryDrops.set(member.provider, 'noCapability');
                    }
                    continue;
                }
                const memberTier = Number(member.maxTier) || 0;
                const serves = tier ? (memberTier >= tierIdx) : true;
                if (!serves) {
                    rejectMember(member.provider, member.model, 'tierTooLow', `条目最高 ${memberTier} 档 < 本轮 ${tierIdx} 档`, null);
                    if (activeAccount && (member.accounts ?? []).includes(activeAccount)) {
                        activeEntryDrops.set(member.provider, 'tierTooLow');
                    }
                    continue;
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
                // 过门卫：逐号判定并记下卡在哪道门（原来只留结果，过程丢了）
                const usableAccounts = [];
                const blockedAccounts = [];
                for (const accountId of member.accounts ?? []) {
                    const account = accountById.get(accountId);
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
                    if (!registry.isAccountRoutable(account)) {
                        blockedAccounts.push({ accountId, reason: 'notRoutable' });
                        continue;
                    }
                    if (!registry.hasAcctGroup(member.provider, member.model, accountId)) {
                        blockedAccounts.push({ accountId, reason: 'noGroup' });
                        continue;
                    }
                    usableAccounts.push(accountId);
                }
                if (usableAccounts.length === 0) {
                    rejectMember(member.provider, member.model, 'noUsableAccount', '该条目下没有过门卫的账号', blockedAccounts);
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

        // 渠道顺位：池表里该渠道第一次出现的下标（小 = 优先，0 从 0 数）
        const providerOrder = new Map();
        (pools ?? []).forEach((pool, index) => {
            for (const member of pool.members ?? []) {
                if (!providerOrder.has(member.provider)) {
                    providerOrder.set(member.provider, index);
                }
            }
        });

        // 渠道候选：先做粘性判定（沿用原三档语义），候选条目限定当前粘性能服务的范围
        const scored = [];
        for (const [provider, entries] of byProvider) {
            const state = channelState.stateOf(provider);
            const maxInFlight = Number(routing.maxInFlightPerChannel ?? 2);
            if (state.inFlight >= maxInFlight) {
                rejectProvider(provider, 'inFlightFull', `在飞 ${state.inFlight} / 上限 ${maxInFlight}`);
                continue;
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
            const activeUsable = Boolean(active) && entries.some(entry => entry.accounts.includes(active));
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
                // 旧号不可用，但既不能换号（在飞没清零）也不能换（换号锁没释放）
                if (state.inFlight > 0) {
                    rejectProvider(provider, 'activeBusy', `旧号不可用，但渠道在飞 ${state.inFlight} 没清零`);
                } else {
                    rejectProvider(provider, 'switchLocked', '旧号不可用，但换号锁未释放');
                }
                continue;
            }

            // 条目挑选：能力分 → 实测分 → 官方性 → 成本（按模式）→ 最小够用（档位为 null 时改挑最大输出兜底）
            const ranked = servable.map(item => {
                const price = costOfEntry(provider, item.model, contextTokens, outputTokens);
                return {
                    item,
                    cap: capabilityScoreOf(provider, item.model, capability, aliases),
                    obs: observedScoreOf(provider, item.model),
                    off: officialnessOf(provider, item.model),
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
                observed: ranked[0].obs,
                official: ranked[0].off,
                cost: ranked[0].cost,
                order: providerOrder.has(provider) ? providerOrder.get(provider) : Number.MAX_SAFE_INTEGER,
                inFlight: state.inFlight,
                lastServedAt: state.lastServedAt
            });
        }
        if (scored.length === 0) {
            return null;
        }

        // 选路排序：能力分 → 实测分 → 官方性 →〔成本（prefer）〕→ 渠道顺位 → 粘性 → 在飞 → 最久没服务 →〔成本（tiebreak）〕→ 渠道名
        scored.sort((l, r) => {
            const leftCap = l.capScore ?? -1;
            const rightCap = r.capScore ?? -1;
            if (leftCap !== rightCap) {
                return rightCap - leftCap;
            }
            if (useObserved && l.observed !== r.observed) {
                return r.observed - l.observed;
            }
            if (l.official !== r.official) {
                return r.official - l.official;
            }
            if (costMode === 'prefer') {
                const leftCost = l.cost ?? Number.POSITIVE_INFINITY;
                const rightCost = r.cost ?? Number.POSITIVE_INFINITY;
                if (leftCost !== rightCost) {
                    return leftCost - rightCost;
                }
            }
            if (l.order !== r.order) {
                return l.order - r.order;
            }
            if (l.sticky !== r.sticky) {
                return l.sticky - r.sticky;
            }
            if (l.inFlight !== r.inFlight) {
                return l.inFlight - r.inFlight;
            }
            if (l.lastServedAt !== r.lastServedAt) {
                return l.lastServedAt - r.lastServedAt;
            }
            if (costMode === 'tiebreak') {
                const leftCost = l.cost ?? Number.POSITIVE_INFINITY;
                const rightCost = r.cost ?? Number.POSITIVE_INFINITY;
                if (leftCost !== rightCost) {
                    return leftCost - rightCost;
                }
            }
            return l.provider.localeCompare(r.provider);
        });
        const picked = scored[0];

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
                    capScore: item.capScore,
                    observed: Math.round(item.observed * 10) / 10,
                    official: item.official,
                    cost: item.cost === null ? null : Math.round(item.cost * 10000) / 10000,
                    order: item.order,
                    sticky: item.sticky,
                    inFlight: item.inFlight,
                    lastServedAt: item.lastServedAt,
                    picked: item === picked
                });
            }
        }

        // 账号：粘性直用活跃号；否则从游标位置轮换挑下一个可用号（门卫在候选过滤时已过，此处再核一遍防竞态）
        const state = channelState.stateOf(picked.provider);
        const uniqueAccounts = [...new Set(picked.entry.accounts)];
        let accountId = picked.sticky === 0 ? state.activeAccountId : null;
        let cursorStart = null;
        if (!accountId) {
            cursorStart = uniqueAccounts.length > 0 ? channelState.nextCursor(picked.provider) % uniqueAccounts.length : 0;
            for (let offset = 0; offset < uniqueAccounts.length; offset++) {
                const candidate = uniqueAccounts[(cursorStart + offset) % uniqueAccounts.length];
                const account = accountById.get(candidate);
                if (channelState.isAccountUsable(account, now) && registry.isAccountRoutable(account)) {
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
                accountsInEntry: uniqueAccounts.length
            };
        }

        return {
            provider: picked.provider,
            accountId,
            model: picked.entry.model,
            score: picked.sticky,
            tier,
            contextTokens,
            outputTokens,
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
