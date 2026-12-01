/**
 * 渠道状态（阶段 2）：每个渠道一把状态 —— 活跃号、在飞、换号锁、冷却、轮换游标。
 *
 * 规则（架构师定的）：
 * - 渠道并发上限（默认 2），同渠道同时只用一个账号；
 * - 换号有互斥锁，换号完成后锁再保持 switchLockSec 秒；
 * - 换号优先去别的渠道，本渠道换号只在在飞清零时做（等清零最多 20s 的语义）；
 * - 账号冷却（429/额度）与渠道短退避（5xx）分开记。
 */
export function createChannelState(config) {
    const routing = config.routing ?? {};
    const channels = new Map();
    /** 账号特性限制：`provider\u0000accountId` → { tools: 截止时刻 }。只挡带该特性的请求，不封整号。 */
    const featureBlocks = new Map();
    /** 模型条目排除：`provider\u0000model` → 截止时刻。只挡这个渠道上的这个模型，不动同渠道其它模型。 */
    const modelExclusions = new Map();
    /**
     * 429 升级计数：`provider\u0000accountId` → 窗口内的撞车时刻列表。
     * 一个号在窗口内反复 429（上游 TPM/RPM 限流，比如商汤），说明不是偶发抖动而是结构性不够用：
     * 撞满 threshold 次就升级成「锁一段时间」，不再每 5 分钟试一次。
     */
    const rateLimitStrikes = new Map();

    /** 特性限制表的键（渠道 + 账号）。 */
    function featureBlockKey(provider, accountId) {
        return `${provider}\u0000${accountId}`;
    }

    /** 模型排除表的键（渠道 + 模型）。 */
    function modelExclusionKey(provider, model) {
        return `${provider}\u0000${model}`;
    }

    function stateOf(provider) {
        let state = channels.get(provider);
        if (!state) {
            state = {
                provider,
                activeAccountId: null,
                inFlight: 0,
                switching: false,
                switchLockUntil: 0,
                lastSwitchAt: 0,
                lastServedAt: 0,
                channelCooldownUntil: 0,
                cooldowns: new Map(),
                cursor: 0
            };
            channels.set(provider, state);
        }
        return state;
    }

    function accountCooldownUntil(provider, accountId) {
        return stateOf(provider).cooldowns.get(accountId) ?? 0;
    }

    function cooldownAccount(provider, accountId, seconds, now = Date.now()) {
        const state = stateOf(provider);
        const until = now + seconds * 1000;
        const current = state.cooldowns.get(accountId) ?? 0;
        if (until > current) {
            state.cooldowns.set(accountId, until);
        }
    }

    /**
     * 记一次 429（限流 / 额度不足），顺手判要不要升级成「长时间锁号」。
     *
     * 口径：同一个号在 rateLimitEscalateWindowSec 秒内撞满 rateLimitEscalateCount 次 → 升级，
     * 调用方拿到 escalated=true 就把这个号锁 rateLimitEscalateBlockSec 秒（默认 6 小时）。
     * 升级后计数清零，锁到期再撞满一次窗口仍然会再升级（坏号不会一直白试）。
     *
     * count <= 0 表示关掉这套升级，只返回普通计数（永远 escalated=false）。
     *
     * @returns {{ strikes: number, escalated: boolean }} 窗口内第几次撞、是否升级
     */
    function noteRateLimit(provider, accountId, now = Date.now()) {
        const windowSec = Math.max(0, Number(routing.rateLimitEscalateWindowSec ?? 3600));
        const threshold = Math.max(0, Number(routing.rateLimitEscalateCount ?? 5));
        const key = `${provider}\u0000${accountId}`;
        const since = now - windowSec * 1000;
        const history = (rateLimitStrikes.get(key) ?? []).filter(at => at > since);
        history.push(now);
        // 升级计数表只留「还在窗口内有人撞」的号，防止长期运行把 Map 撑大
        if (rateLimitStrikes.size > 500) {
            for (const [owner, list] of rateLimitStrikes) {
                if (list.length === 0 || list[list.length - 1] <= since) {
                    rateLimitStrikes.delete(owner);
                }
            }
        }
        const escalate = threshold > 0 && history.length >= threshold;
        if (escalate) {
            // 升级成锁号后从头计数：锁到期再撞满一个窗口才会再升级
            rateLimitStrikes.delete(key);
        } else {
            rateLimitStrikes.set(key, history);
        }
        return { strikes: history.length, escalated: escalate };
    }

    /** 某号当前窗口内的 429 次数（管理台读数用，没有记录返回 0）。 */
    function rateLimitStrikesOf(provider, accountId, now = Date.now()) {
        const windowSec = Math.max(0, Number(routing.rateLimitEscalateWindowSec ?? 3600));
        const list = rateLimitStrikes.get(`${provider}\u0000${accountId}`) ?? [];
        const since = now - windowSec * 1000;
        return list.filter(at => at > since).length;
    }

    function backoffChannel(provider, seconds, now = Date.now()) {
        const state = stateOf(provider);
        const until = now + seconds * 1000;
        if (until > state.channelCooldownUntil) {
            state.channelCooldownUntil = until;
        }
    }

    /**
     * 给账号打特性限制标记（feature：'tools'）。
     * 上游说「这个号只支持单轮 / 不支持工具调用」时用：整号照常用，只在带工具的请求里跳过它。
     */
    function blockFeature(provider, accountId, feature, seconds, now = Date.now()) {
        const key = featureBlockKey(provider, accountId);
        let entry = featureBlocks.get(key);
        if (!entry) {
            entry = {};
            featureBlocks.set(key, entry);
        }
        const until = now + Math.max(0, Number(seconds) || 0) * 1000;
        if (until > (entry[feature] ?? 0)) {
            entry[feature] = until;
        }
    }

    /** 该账号在 feature 上是否仍被限制。 */
    function isFeatureBlocked(provider, accountId, feature, now = Date.now()) {
        const entry = featureBlocks.get(featureBlockKey(provider, accountId));
        if (!entry) {
            return false;
        }
        return (entry[feature] ?? 0) > now;
    }

    /**
     * 排除某个「渠道 × 模型」条目。
     * 用于 route_empty 这类模型级问题：整条渠道退避会误伤同渠道的其它模型。
     */
    function excludeModel(provider, model, seconds, now = Date.now()) {
        const key = modelExclusionKey(provider, model);
        const until = now + Math.max(0, Number(seconds) || 0) * 1000;
        if (until > (modelExclusions.get(key) ?? 0)) {
            modelExclusions.set(key, until);
        }
    }

    /** 该「渠道 × 模型」条目是否还在排除期。 */
    function isModelExcluded(provider, model, now = Date.now()) {
        return (modelExclusions.get(modelExclusionKey(provider, model)) ?? 0) > now;
    }

    function isChannelCooling(provider, now = Date.now()) {
        return stateOf(provider).channelCooldownUntil > now;
    }

    function isSwitchLocked(provider, now = Date.now()) {
        return stateOf(provider).switchLockUntil > now;
    }

    function isSwitching(provider) {
        return stateOf(provider).switching;
    }

    /**
     * 账号此刻为什么不能用：返回原因码，null = 可用。
     *
     * 判定顺序与 isAccountUsable 完全一致（顺序敏感：先命中先算），
     * 只是把「能不能用」的布尔答案换成「卡在哪道门」的答案，换号审计要用。
     */
    function accountBlockReason(account, now = Date.now()) {
        if (!account) {
            return 'missing';
        }
        if (account.enabled === false) {
            return 'disabled';
        }
        if (account.hasCredentials === false) {
            return 'noCredentials';
        }
        if (account.needsRelogin === true) {
            return 'needsRelogin';
        }
        if (Number(account.expiresAt) > 0 && Number(account.expiresAt) <= now) {
            return 'expired';
        }
        if (Number(account.coolingUntil) > now) {
            return 'gatewayCooling';
        }
        if (accountCooldownUntil(account.provider, account.id) > now) {
            return 'localCooldown';
        }
        return null;
    }

    /**
     * 账号此刻能不能用：启用 / 有凭证 / 没要重登 / 没过期 / 没冷却（网关侧 + 本侧）。
     * account 为 registry 归一化后的账号对象。
     */
    function isAccountUsable(account, now = Date.now()) {
        return accountBlockReason(account, now) === null;
    }

    /**
     * 本侧冷却还剩多少秒（没在冷却返回 0）。写人话用：冷却 300 秒 → 「还剩 4 分 12 秒」。
     */
    function accountCooldownRemaining(provider, accountId, now = Date.now()) {
        const until = accountCooldownUntil(provider, accountId);
        if (until <= now) {
            return 0;
        }
        return Math.ceil((until - now) / 1000);
    }

    /** 渠道首次激活：不算换号，但也给锁，防止立刻又被切走。 */
    function activate(provider, accountId, now = Date.now()) {
        const state = stateOf(provider);
        state.activeAccountId = accountId;
        state.lastSwitchAt = now;
        state.switchLockUntil = now + (routing.switchLockSec ?? 20) * 1000;
        return true;
    }

    /** 换号：要求在飞已清零且锁空闲；调用方先 beginSwitch 再 completeSwitch。 */
    function beginSwitch(provider, now = Date.now()) {
        const state = stateOf(provider);
        if (state.switching) {
            return false;
        }
        if (state.switchLockUntil > now) {
            return false;
        }
        if (state.inFlight > 0) {
            return false;
        }
        state.switching = true;
        return true;
    }

    function completeSwitch(provider, accountId, now = Date.now()) {
        const state = stateOf(provider);
        state.activeAccountId = accountId;
        state.lastSwitchAt = now;
        state.switching = false;
        state.switchLockUntil = now + (routing.switchLockSec ?? 20) * 1000;
        return true;
    }

    function abortSwitch(provider) {
        stateOf(provider).switching = false;
    }

    /** 在飞 +1（带渠道上限），抢不到返回 false，调用方重新选路。 */
    function tryAcquire(provider, max) {
        const state = stateOf(provider);
        if (state.inFlight >= max) {
            return false;
        }
        state.inFlight += 1;
        return true;
    }

    /** 在飞 -1（下限 0），同时记录最近服务时刻（同分排序用）。 */
    function release(provider) {
        const state = stateOf(provider);
        state.inFlight = Math.max(0, state.inFlight - 1);
        state.lastServedAt = Date.now();
    }

    /** 轮换游标 +1，返回自增前的位置（渠道内账号轮换用）。 */
    function nextCursor(provider) {
        const state = stateOf(provider);
        return state.cursor++;
    }

    function snapshot(now = Date.now()) {
        // 顺手清掉过期条目，两个表不会无限长
        for (const [key, until] of modelExclusions) {
            if (until <= now) {
                modelExclusions.delete(key);
            }
        }
        for (const [key, entry] of featureBlocks) {
            const active = Object.values(entry).some(until => until > now);
            if (!active) {
                featureBlocks.delete(key);
            }
        }
        return [...channels.values()].map(state => ({
            provider: state.provider,
            activeAccountId: state.activeAccountId,
            inFlight: state.inFlight,
            switching: state.switching,
            switchLocked: state.switchLockUntil > now,
            switchLockUntil: state.switchLockUntil,
            lastSwitchAt: state.lastSwitchAt,
            lastServedAt: state.lastServedAt,
            channelCooling: state.channelCooldownUntil > now,
            channelCooldownUntil: state.channelCooldownUntil,
            cooldowns: [...state.cooldowns.entries()]
                .filter(([, until]) => until > now)
                .map(([accountId, until]) => ({ accountId, until }))
        }));
    }

    /** 特性限制与模型排除的当前快照（管理台展示用，只列还在生效的）。 */
    function restrictions(now = Date.now()) {
        const features = [];
        for (const [key, entry] of featureBlocks) {
            const [provider, accountId] = key.split('\u0000');
            for (const [feature, until] of Object.entries(entry)) {
                if (until > now) {
                    features.push({ provider, accountId, feature, until });
                }
            }
        }
        const models = [];
        for (const [key, until] of modelExclusions) {
            if (until > now) {
                const [provider, model] = key.split('\u0000');
                models.push({ provider, model, until });
            }
        }
        return { features, models };
    }

    return {
        stateOf,
        accountCooldownUntil,
        cooldownAccount,
        noteRateLimit,
        rateLimitStrikesOf,
        backoffChannel,
        blockFeature,
        isFeatureBlocked,
        excludeModel,
        isModelExcluded,
        isChannelCooling,
        isSwitchLocked,
        isSwitching,
        accountBlockReason,
        accountCooldownRemaining,
        isAccountUsable,
        activate,
        beginSwitch,
        completeSwitch,
        abortSwitch,
        tryAcquire,
        release,
        nextCursor,
        snapshot,
        restrictions
    };
}