/**
 * 时间戳单位归一（前后端共用一份）。
 *
 * 网关给的时间戳单位不统一：大多 13 位毫秒，个别渠道给 10 位秒（Trae 实见）。
 * 所有「到期 / 截止时刻」的比较都按毫秒跟 Date.now() 比，所以入口必须收口一次，
 * 否则秒级时间戳会被判成 1970 年（前端显示「已过期」、后端把号挡在门外）。
 *
 * 口径：< 1e12 按秒、>= 1e12 按毫秒；非正数 / 非数字一律 0（= 没有这个时刻）。
 * 0 是合法哨兵值，调用方一律用 `> 0` 判断「有没有」。
 */

/**
 * 时间戳 → 毫秒；非法或非正数返回 0。
 *
 * @param {*} value 网关给的原始值（数字或数字字符串）
 * @returns {number} 毫秒时间戳；0 = 没有 / 非法
 */
export function toEpochMs(value) {
    const result = Number(value);
    if (!Number.isFinite(result) || result <= 0) {
        return 0;
    }
    return result < 1e12 ? Math.round(result * 1000) : Math.round(result);
}

/**
 * 该时刻是否已经过去（now 之前）。
 * 0 / 非法值一律算「没有到期时间」，不算过期。
 *
 * @param {*} value 原始时间戳
 * @param {number} [now] 当前时刻（测试注入）
 * @returns {boolean}
 */
export function isPast(value, now = Date.now()) {
    const at = toEpochMs(value);
    return at > 0 && at <= now;
}
