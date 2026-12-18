/**
 * 锁号作用域：算出「同渠道 + 同出口」下还有哪些号（账号级锁要不要连带兄弟号）。
 *
 * 为什么要按出口锁：上游风控认的是「同一家上游 + 同一个出口 IP + 短时间多个号」。
 * 一个号在某个出口上被限流，说明这个出口此刻对这个上游不好使 —— 同出口的兄弟号
 * 接着打大概率是同一堵墙；而换个出口（另一个 IP）再试，上游可能就放行了。
 *
 * 出口是账号自己的属性（网关里每个号配自己的代理），所以成员关系必须**现算**：
 * 账号改了代理配置，成员立刻跟着变，不需要重建任何缓存。
 *
 * 纯函数：不读配置、不读网关，输入账号清单与判族函数就能算，单测直接喂数据。
 */

import { egressOf, isComparableEgressKey } from '../../shared/egress.js';

/**
 * 算出某个账号所在「渠道 + 出口」组的其它账号。
 *
 * 判据两条：
 *   ① 与它同族（familyKeyOf 归一 —— 同家上游的插件条目算同一渠道）；
 *   ② 出口键相同（host:port / direct / rotate 按各自口径归一）。
 *
 * 出口键不可比（`fail`：代理解析失败，网关转发会回退直连、地址不可信）时不连带 ——
 * 合并会把「实际不同 IP」的号误判成同桶，那就从「锁多了」变成「锁错了」。
 *
 * @param {object} input
 * @param {Array<object>} input.accounts 当前账号清单（registry 归一后的对象）
 * @param {string} input.provider 触发失败的渠道键（复合键或裸渠道 id）
 * @param {string} input.accountId 触发失败的账号 id
 * @param {(provider: string) => string} input.familyKeyOf 判族函数（channelState.familyKeyOf）
 * @param {'account'|'channelEgress'} [input.scope] 作用域：account = 不连带
 * @returns {{egress: string, siblings: string[]}} 出口键（供锁旁注展示）与要一起上锁的兄弟号
 */
export function egressScopeOf({ accounts, provider, accountId, familyKeyOf, scope = 'account' }) {
    const list = Array.isArray(accounts) ? accounts : [];
    const self = list.find(account => account && account.id === accountId) ?? null;
    const egress = egressOf(self).key;
    if (scope !== 'channelEgress') {
        return { egress, siblings: [] };
    }
    // 本账号不在清单里（清单没同步到 / 已被删）：只按出口读数展示，绝不能连带别人 ——
    // egressOf(null) 兜底是 direct，照它连带会把整个 direct 桶全锁了。
    if (!self) {
        return { egress, siblings: [] };
    }
    if (!isComparableEgressKey(egress)) {
        return { egress, siblings: [] };
    }
    const family = typeof familyKeyOf === 'function' ? familyKeyOf(provider) : String(provider ?? '');
    const siblings = [];
    for (const account of list) {
        if (!account || account.id === accountId) {
            continue;
        }
        const accountFamily = typeof familyKeyOf === 'function'
            ? familyKeyOf(account.provider ?? '')
            : String(account.provider ?? '');
        if (accountFamily !== family) {
            continue;
        }
        if (egressOf(account).key !== egress) {
            continue;
        }
        siblings.push(account.id);
    }
    return { egress, siblings };
}
