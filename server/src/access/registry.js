import { createAgent2apiAdapter } from './agent2api/index.js';
import { createDevecoAdapter } from './deveco/index.js';
import { createMagpieAdapter } from './magpie/index.js';
import { createPhanthyAdapter } from './phanthy/index.js';
import { createZcode2apiAdapter } from './zcode2api/index.js';
import { createWorkbuddyAdapter } from './workbuddy/index.js';
import { createWorkbuddy2apiAdapter } from './workbuddy2api/index.js';

/**
 * 接入类型登记表：类型（kind）→ 适配器工厂。
 *
 * 加一个独立反代只做两件事：
 *   ① 写一个适配器（照 access/contract.js 的契约），在这里登记一行工厂；
 *   ② 在 routing.access.<接入id> 里写 { kind, enabled, ...连接参数 }（kind 缺省 = 接入 id）。
 * 内核（scheduler / proxy / channelState / hub）不用改。
 *
 * 登记与配置对不上时启动只记日志、跳过这一家，不影响其它接入。
 */

/** 类型 → 工厂（deps 原样传给适配器：config / registry / logLine） */
const ACCESS_FACTORIES = Object.freeze({
    agent2api: deps => createAgent2apiAdapter(deps),
    deveco: deps => createDevecoAdapter(deps),
    magpie: deps => createMagpieAdapter(deps),
    phanthy: deps => createPhanthyAdapter(deps),
    zcode2api: deps => createZcode2apiAdapter(deps),
    workbuddy: deps => createWorkbuddyAdapter(deps),
    workbuddy2api: deps => createWorkbuddy2apiAdapter(deps)
});

/**
 * 这个类型有没有登记适配器。
 *
 * 只看登记表自己的键：ACCESS_FACTORIES 是普通对象，`ACCESS_FACTORIES['constructor']`
 * / `['toString']` 会从 Object.prototype 上摸到函数，被误判成「已登记」——
 * 配置里 kind 写错成这些名字时，注册阶段会抛出一个跟真实原因无关的错。
 *
 * @param {string} kind 接入类型
 * @returns {boolean} true = 已登记
 */
export function hasAccessFactory(kind) {
    return typeof factoryOf(kind) === 'function';
}

/**
 * 取类型对应的工厂；只认登记表自有键（不沿原型链）。
 *
 * @param {string} kind 接入类型
 * @returns {Function|undefined} 工厂函数
 */
function factoryOf(kind) {
    const key = String(kind ?? '');
    if (!Object.prototype.hasOwnProperty.call(ACCESS_FACTORIES, key)) {
        return undefined;
    }
    return ACCESS_FACTORIES[key];
}

/**
 * 已登记的类型清单（页面与日志用）。
 *
 * @returns {string[]} 类型 id
 */
export function knownAccessKinds() {
    return Object.keys(ACCESS_FACTORIES);
}

/**
 * 按类型建适配器；类型没登记就抛错（调用方记日志跳过）。
 *
 * @param {string} kind 接入类型
 * @param {object} deps 传给适配器的依赖
 * @returns {object} 适配器实例
 * @throws {Error} 类型未登记时抛出
 */
export function createAccessAdapter(kind, deps) {
    const factory = factoryOf(kind);
    if (typeof factory !== 'function') {
        throw new Error(`接入类型未登记适配器：${String(kind ?? '')}`);
    }
    return factory(deps);
}
