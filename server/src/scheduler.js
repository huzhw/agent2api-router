import { USAGE_TIERS } from './groupReconciler.js';

/**
 * 调度器（阶段 2）：渠道 → 账号 → 档位 → 模型。
 *
 * 规则（架构师定的）：
 * - 渠道并发上限（默认 2，跨池跨模型合计）；同渠道同时只用一个活跃号；
 * - 优先“已有活跃号能接”的渠道，其次首次激活，换号是最后手段（在飞=0 且锁空闲）；
 * - 档位按本轮上下文 / 输出选最小够用：上下文 >200K 必须 ≥1M 档，300K 是硬顶；
 * - 模型在渠道里取“最小够用”条目；`-1017` 与普通版是独立条目，各自按能力判断。
 */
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

        // 每个渠道的可服务模型条目：档位按「归档」过滤（人工指定优先），
        // 归档号小于需求档的条目直接淘汰；账号只留当前可用账号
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
                    return channelState.isAccountUsable(account, now) && registry.isAccountRoutable(account);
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

        // 渠道候选打分：0 活跃号直接 / 1 首次激活 / 2 换号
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
            if (activeUsable) {
                scored.push({ provider, entries, score: 0, activeAccountId: active });
            } else if (!active) {
                scored.push({ provider, entries, score: 1, activeAccountId: null });
            } else if (state.inFlight === 0 && !channelState.isSwitchLocked(provider, now)) {
                scored.push({ provider, entries, score: 2, activeAccountId: null });
            }
        }
        if (scored.length === 0) {
            return null;
        }

        // 同分：在飞最少 → 最久没服务 → 渠道名
        scored.sort((left, right) => {
            const leftState = channelState.stateOf(left.provider);
            const rightState = channelState.stateOf(right.provider);
            if (leftState.inFlight !== rightState.inFlight) {
                return leftState.inFlight - rightState.inFlight;
            }
            if (leftState.lastServedAt !== rightState.lastServedAt) {
                return leftState.lastServedAt - rightState.lastServedAt;
            }
            return left.provider.localeCompare(right.provider);
        });
        const picked = scored[0];

        // 账号：优先活跃号；否则从游标位置轮换挑下一个可用号
        const state = channelState.stateOf(picked.provider);
        const uniqueAccounts = [...new Set(picked.entries.flatMap(entry => entry.accounts))];
        let accountId = picked.activeAccountId;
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

        // 模型：该账号能服务这档的条目里，先取归档最低（最省）的，再取能力最小的
        const modelEntries = picked.entries
            .filter(entry => entry.accounts.includes(accountId))
            .sort((left, right) => {
                if (left.maxTier !== right.maxTier) {
                    return left.maxTier - right.maxTier;
                }
                if (left.capabilities.maxInputTokens !== right.capabilities.maxInputTokens) {
                    return left.capabilities.maxInputTokens - right.capabilities.maxInputTokens;
                }
                if (left.capabilities.maxOutputTokens !== right.capabilities.maxOutputTokens) {
                    return left.capabilities.maxOutputTokens - right.capabilities.maxOutputTokens;
                }
                return left.gatewayOrder - right.gatewayOrder;
            });
        const entry = tier ? modelEntries[0] : modelEntries[modelEntries.length - 1];
        if (!entry) {
            return null;
        }

        return {
            provider: picked.provider,
            accountId,
            model: entry.model,
            score: picked.score,
            tier,
            contextTokens,
            outputTokens
        };
    }

    return { select, estimateContextTokens, outputNeed, tierFor };
}