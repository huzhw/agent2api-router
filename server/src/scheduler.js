import { USAGE_TIERS } from './groupReconciler.js';
import { resolveModelGroup } from '../../shared/modelMeta.js';
import { lookupChannelMeta, isSuspectModel } from '../../shared/channelMeta.js';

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

export function createScheduler({ config, channelState, registry }) {
    const routing = config.routing ?? {};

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

        // 每个渠道的可服务模型条目（硬门槛）：档位按「归档」过滤（人工指定优先），
        // 归档号小于需求档的条目直接淘汰；账号过 8 道门卫 + 第 9 道门（单号组就绪）
        const byProvider = new Map();
        for (const pool of pools ?? []) {
            for (const member of pool.members ?? []) {
                const caps = member.capabilities;
                if (!caps) {
                    continue;
                }
                const memberTier = Number(member.maxTier) || 0;
                const serves = tier ? (memberTier >= tierIdx) : true;
                if (!serves) {
                    continue;
                }
                if (registry.isModelEnabled(member.provider, member.model) === false) {
                    continue;
                }
                const usableAccounts = (member.accounts ?? []).filter(accountId => {
                    const account = accountById.get(accountId);
                    return channelState.isAccountUsable(account, now)
                        && registry.isAccountRoutable(account)
                        && registry.hasAcctGroup(member.provider, member.model, accountId);
                });
                if (usableAccounts.length === 0) {
                    continue;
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
            if (state.inFlight >= Number(routing.maxInFlightPerChannel ?? 2)) {
                continue;
            }
            if (channelState.isSwitching(provider)) {
                continue;
            }
            if (channelState.isChannelCooling(provider, now)) {
                continue;
            }
            const active = state.activeAccountId;
            const activeUsable = Boolean(active) && entries.some(entry => entry.accounts.includes(active));
            let sticky;
            let servable;
            if (activeUsable) {
                sticky = 0;
                servable = entries.filter(entry => entry.accounts.includes(active));
            } else if (!active) {
                sticky = 1;
                servable = entries;
            } else if (state.inFlight === 0 && !channelState.isSwitchLocked(provider, now)) {
                sticky = 2;
                servable = entries;
            } else {
                continue;
            }

            // 条目挑选：能力分 → 官方性 → 最小够用（档位为 null 时改挑最大输出兜底）
            const ranked = servable.map(item => ({
                item,
                cap: capabilityScoreOf(provider, item.model, capability, aliases),
                off: officialnessOf(provider, item.model)
            }));
            if (!tier) {
                ranked.sort((l, r) => r.item.capabilities.maxOutputTokens - l.item.capabilities.maxOutputTokens);
            } else {
                ranked.sort((l, r) => {
                    const leftCap = l.cap ?? -1;
                    const rightCap = r.cap ?? -1;
                    if (leftCap !== rightCap) {
                        return rightCap - leftCap;
                    }
                    if (l.off !== r.off) {
                        return r.off - l.off;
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
                continue;
            }
            scored.push({
                provider,
                entry,
                sticky,
                capScore: capabilityScoreOf(provider, entry.model, capability, aliases),
                official: officialnessOf(provider, entry.model),
                order: providerOrder.has(provider) ? providerOrder.get(provider) : Number.MAX_SAFE_INTEGER,
                inFlight: state.inFlight,
                lastServedAt: state.lastServedAt
            });
        }
        if (scored.length === 0) {
            return null;
        }

        // 选路排序：能力分 → 官方性 → 渠道顺位 → 粘性 → 在飞 → 最久没服务 → 渠道名
        scored.sort((l, r) => {
            const leftCap = l.capScore ?? -1;
            const rightCap = r.capScore ?? -1;
            if (leftCap !== rightCap) {
                return rightCap - leftCap;
            }
            if (l.official !== r.official) {
                return r.official - l.official;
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
            return l.provider.localeCompare(r.provider);
        });
        const picked = scored[0];

        // 账号：粘性直用活跃号；否则从游标位置轮换挑下一个可用号（门卫在候选过滤时已过，此处再核一遍防竞态）
        const state = channelState.stateOf(picked.provider);
        const uniqueAccounts = [...new Set(picked.entry.accounts)];
        let accountId = picked.sticky === 0 ? state.activeAccountId : null;
        if (!accountId) {
            const start = uniqueAccounts.length > 0 ? channelState.nextCursor(picked.provider) % uniqueAccounts.length : 0;
            for (let offset = 0; offset < uniqueAccounts.length; offset++) {
                const candidate = uniqueAccounts[(start + offset) % uniqueAccounts.length];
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

        return {
            provider: picked.provider,
            accountId,
            model: picked.entry.model,
            score: picked.sticky,
            tier,
            contextTokens,
            outputTokens
        };
    }

    return { select, estimateContextTokens, outputNeed, tierFor };
}
