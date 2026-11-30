import { logLine, readGatewayKey } from './config.js';
import { createGatewayClient } from './gatewayClient.js';
import { createBalanceReader } from './balanceReader.js';

/**
 * 账号与渠道注册表（第一层）。
 *
 * 职责：定时从网关拉账号清单与渠道目录，归一化为前端可直接消费的结构；
 * 用指纹对比记录变化。只读，不保存任何凭证。
 */
export function createRegistry(config) {
    const client = createGatewayClient(config);
    const balanceReader = createBalanceReader(config);

    let labelMap = new Map();
    let lastFingerprint = '';
    let knownIds = new Set();
    let lastLoggedError = '';

    const state = {
        gatewayOk: false,
        lastError: '尚未同步',
        lastSyncAt: 0,
        lastChangedAt: 0,
        accounts: [],
        channels: [],
        summary: { channels: 0, accounts: 0, enabled: 0, ok: 0, limited: 0, relogin: 0, expired: 0, disabled: 0 },
        recentChanges: []
    };

    function numeric(value) {
        const result = Number(value);
        return Number.isFinite(result) ? result : 0;
    }

    /**
     * 记录一条变化：保留最近 20 条，供总览页展示。
     */
    function pushChange(text) {
        state.recentChanges.unshift({ ts: Date.now(), text });
        state.recentChanges = state.recentChanges.slice(0, 20);
        state.lastChangedAt = Date.now();
        logLine('sync', text);
    }

    /**
     * 账号当前冷却截止时刻：取各冷却源的最大值（与网关 routing.rs 的判定口径一致）。
     */
    function cooldownUntil(raw) {
        const candidates = [
            raw?.routingCooldowns?.['@account']?.resetAt,
            raw?.providerCooldown?.resetAt,
            raw?.upstreamCooldownUntil
        ];
        if (raw?.rateLimits && typeof raw.rateLimits === 'object') {
            for (const item of Object.values(raw.rateLimits)) {
                candidates.push(item?.resetAt);
            }
        }
        const now = Date.now();
        let max = 0;
        for (const value of candidates) {
            const resetAt = numeric(value);
            if (resetAt > now && resetAt > max) {
                max = resetAt;
            }
        }
        return max;
    }

    /**
     * 余额跳过阈值：从网关账号的限制器配置里取（余额低于阈值时跳过该号）。
     * 无配置返回 0（不参与判定）。
     */
    function balanceThreshold(raw) {
        if (raw?.lowBalance && raw.lowBalance.mode === 'skip') {
            return numeric(raw.lowBalance.threshold);
        }
        if (Array.isArray(raw?.limiters)) {
            const rule = raw.limiters.find(item => item && item.enabled !== false
                && item.type === 'balance' && item.action === 'skip');
            if (rule) {
                return numeric(rule.threshold);
            }
        }
        return 0;
    }

    /**
     * 把网关账号对象归一化成前端字段（字段名以网关源码公开形态为准）。
     * usage 为余额表记录（可能缺），只用于展示与余额跳过判定。
     */
    function normalizeAccount(raw, usage) {
        const id = String(raw?.id ?? '');
        const expiresAt = numeric(raw?.expiresAt);
        const coolingUntil = cooldownUntil(raw);
        const balance = usage
            ? {
                remaining: usage.remaining,
                unlimited: usage.unlimited,
                lastSuccessAt: usage.lastSuccessAt
            }
            : null;
        const threshold = balanceThreshold(raw);
        const balanceShort = Boolean(balance && !balance.unlimited
            && balance.remaining !== null && threshold > 0 && balance.remaining < threshold);
        const cooling = coolingUntil > Date.now();
        const limited = raw?.listLimited === true || cooling || balanceShort;
        let limitedReason = '';
        if (cooling) {
            limitedReason = 'cooldown';
        } else if (balanceShort) {
            limitedReason = 'balance';
        } else if (raw?.listLimited === true) {
            limitedReason = 'gateway';
        }
        return {
            id,
            shortId: id.length > 12 ? id.slice(-12) : id,
            provider: String(raw?.provider ?? ''),
            providerLabel: labelMap.get(raw?.provider) ?? String(raw?.provider ?? ''),
            name: raw?.displayName ?? raw?.name ?? raw?.uid ?? id,
            priority: numeric(raw?.priority),
            enabled: raw?.enabled !== false,
            hasCredentials: raw?.hasCredentials === true,
            needsRelogin: raw?.needsRelogin === true,
            needsReloginReason: raw?.needsReloginReason ?? '',
            expiresAt,
            coolingUntil,
            limited,
            limitedReason,
            balance,
            maxConcurrent: numeric(raw?.maxConcurrent),
            checkedInToday: raw?.checkedInToday === true,
            addedAt: numeric(raw?.addedAt),
            updatedAt: numeric(raw?.updatedAt)
        };
    }

    /**
     * 账号分类：停用 > 要重登 > 已到期 > 受限 > 正常（越靠前越优先展示）。
     */
    function categorize(account, now) {
        if (!account.enabled) {
            return 'disabled';
        }
        if (account.needsRelogin) {
            return 'relogin';
        }
        if (account.expiresAt > 0 && account.expiresAt <= now) {
            return 'expired';
        }
        if (account.limited) {
            return 'limited';
        }
        return 'ok';
    }

    function summarizeAccounts(accounts) {
        const now = Date.now();
        const summary = {
            channels: 0,
            accounts: accounts.length,
            enabled: 0,
            ok: 0,
            limited: 0,
            relogin: 0,
            expired: 0,
            disabled: 0
        };
        const providers = new Set();
        for (const account of accounts) {
            providers.add(account.provider);
            const category = categorize(account, now);
            if (category !== 'disabled') {
                summary.enabled += 1;
            }
            summary[category] += 1;
        }
        summary.channels = providers.size;
        return summary;
    }

    /**
     * 按渠道分组：渠道 = provider，组内账号按优先级排序。
     */
    function buildChannels(accounts) {
        const now = Date.now();
        const map = new Map();
        for (const account of accounts) {
            if (!map.has(account.provider)) {
                map.set(account.provider, {
                    id: account.provider,
                    label: labelMap.get(account.provider) ?? account.provider,
                    accounts: [],
                    counts: { total: 0, ok: 0, limited: 0, relogin: 0, expired: 0, disabled: 0 }
                });
            }
            const channel = map.get(account.provider);
            channel.accounts.push(account);
            const category = categorize(account, now);
            channel.counts.total += 1;
            channel.counts[category] += 1;
        }
        const channels = [...map.values()];
        channels.sort((left, right) => left.id.localeCompare(right.id));
        return channels;
    }

    /**
     * 与上一次同步对比，生成一句人话变化摘要。
     */
    function describeDiff(accounts) {
        const nextIds = new Set(accounts.map(account => account.id));
        const added = accounts.filter(account => !knownIds.has(account.id));
        const removed = [...knownIds].filter(id => !nextIds.has(id));
        const parts = [];
        if (knownIds.size === 0) {
            const providers = new Set(accounts.map(account => account.provider));
            parts.push(`首次同步：${accounts.length} 个账号 / ${providers.size} 个渠道`);
        } else {
            if (added.length > 0) {
                const preview = added.slice(0, 3).map(account => `${account.provider}/${account.name}`).join('、');
                parts.push(`新增 ${added.length} 个账号（${preview}${added.length > 3 ? '…' : ''}）`);
            }
            if (removed.length > 0) {
                parts.push(`移除 ${removed.length} 个账号`);
            }
            if (parts.length === 0) {
                parts.push('账号状态发生变化');
            }
        }
        knownIds = nextIds;
        return parts.join('；');
    }

    async function syncAccounts() {
        try {
            client.setKey(readGatewayKey(config));
            const rawAccounts = await client.accounts();
            const usageMap = balanceReader.snapshot();
            const accounts = rawAccounts
                .map(raw => normalizeAccount(raw, usageMap.get(String(raw?.id ?? ''))))
                .sort((left, right) => {
                    const byProvider = left.provider.localeCompare(right.provider);
                    if (byProvider !== 0) {
                        return byProvider;
                    }
                    return left.priority - right.priority;
                });
            const fingerprint = JSON.stringify(accounts.map(account => [
                account.id,
                account.provider,
                account.enabled,
                account.needsRelogin,
                account.expiresAt,
                account.limited,
                account.coolingUntil,
                account.maxConcurrent,
                account.priority
            ]));
            state.accounts = accounts;
            state.channels = buildChannels(accounts);
            state.summary = summarizeAccounts(accounts);
            state.gatewayOk = true;
            state.lastError = null;
            state.lastSyncAt = Date.now();
            lastLoggedError = '';
            if (fingerprint !== lastFingerprint) {
                pushChange(describeDiff(accounts));
                lastFingerprint = fingerprint;
            }
        } catch (error) {
            state.gatewayOk = false;
            state.lastError = error.message;
            // 同一个错误只记一次日志，避免网关长时间离线时刷屏
            if (error.message !== lastLoggedError) {
                logLine('sync', `账号同步失败：${error.message}`);
                lastLoggedError = error.message;
            }
        }
    }

    async function syncPlugins() {
        try {
            client.setKey(readGatewayKey(config));
            const data = await client.plugins();
            const nextMap = new Map();
            for (const doc of Array.isArray(data.providerDocs) ? data.providerDocs : []) {
                for (const provider of Array.isArray(doc.providers) ? doc.providers : []) {
                    if (provider?.id) {
                        nextMap.set(provider.id, provider.label ?? provider.name ?? provider.id);
                    }
                }
            }
            labelMap = nextMap;
            const accounts = state.accounts.map(account => ({
                ...account,
                providerLabel: nextMap.get(account.provider) ?? account.provider
            }));
            state.accounts = accounts;
            state.channels = buildChannels(accounts);
        } catch (error) {
            logLine('plugins', `渠道目录同步失败：${error.message}`);
        }
    }

    function start() {
        syncPlugins();
        syncAccounts();
        setInterval(syncAccounts, config.sync.accountsIntervalSec * 1000);
        setInterval(syncPlugins, config.sync.pluginsIntervalSec * 1000);
    }

    return { state, start, syncAccounts };
}