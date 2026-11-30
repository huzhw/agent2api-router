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

    function backoffChannel(provider, seconds, now = Date.now()) {
        const state = stateOf(provider);
        const until = now + seconds * 1000;
        if (until > state.channelCooldownUntil) {
            state.channelCooldownUntil = until;
        }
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
     * 账号此刻能不能用：启用 / 有凭证 / 没要重登 / 没过期 / 没冷却（网关侧 + 本侧）。
     * account 为 registry 归一化后的账号对象。
     */
    function isAccountUsable(account, now = Date.now()) {
        if (!account) {
            return false;
        }
        if (account.enabled === false) {
            return false;
        }
        if (account.hasCredentials === false) {
            return false;
        }
        if (account.needsRelogin === true) {
            return false;
        }
        if (Number(account.expiresAt) > 0 && Number(account.expiresAt) <= now) {
            return false;
        }
        if (Number(account.coolingUntil) > now) {
            return false;
        }
        if (accountCooldownUntil(account.provider, account.id) > now) {
            return false;
        }
        return true;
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

    return {
        stateOf,
        accountCooldownUntil,
        cooldownAccount,
        backoffChannel,
        isChannelCooling,
        isSwitchLocked,
        isSwitching,
        isAccountUsable,
        activate,
        beginSwitch,
        completeSwitch,
        abortSwitch,
        tryAcquire,
        release,
        nextCursor,
        snapshot
    };
}