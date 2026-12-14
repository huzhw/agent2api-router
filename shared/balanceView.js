/**
 * 余额读数对象归一（前后端共用一份）。
 *
 * 各构造点手工拼的余额读数形状不一：有的只有 `{ remaining, unlimited, unit }`，
 * 有的带 source / at，remaining 可能是 null / 空串 / 非数字。这里只做**形状归一**：
 * 输出固定 7 个字段，不改变取值来源与优先级，也不参与任何判额度逻辑。
 *
 * 口径：
 * - remaining / total / used：只认有限数（数字，或能转成有限数的非空字符串），
 *   其余一律 null —— null 就是「未查询」，绝不把未知写成 0；
 * - unlimited：只认 `=== true`，其余一律 false；
 * - unit / source：非字符串给空串（不 trim，保留原值）；
 * - at：有限数原样保留，缺省 / 非法给 0（0 = 没有读数时刻，调用方一律用 `> 0` 判断）；
 * - 输入不是普通对象（null / 数组 / 标量）→ 返回 null：调用方用 null 表示「没有读数」，
 *   不能凭空造一份全空读数（页面写「—」，零额度硬闸不拦）。
 */

/**
 * 数值字段 → 有限数或 null。
 *
 * 只认数字与数字字符串：空串 / 空白串 / 布尔 / NaN / Infinity 一律 null。
 * 不把 null、undefined、空串当 0 —— 未知与 0 是两种语义。
 *
 * @param {*} value 原始值
 * @returns {number|null} 有限数或 null
 */
function finiteOrNull(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'string' && value.trim() !== '') {
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }
    return null;
}

/**
 * 余额读数归一：任意对象 → 固定 7 个字段；不是对象 → null（= 没有读数）。
 *
 * @param {*} raw 各构造点拼出来的余额读数（允许缺字段 / 字段类型不对）
 * @returns {{remaining: number|null, total: number|null, used: number|null, unlimited: boolean, unit: string, source: string, at: number}|null}
 */
export function normalizeBalance(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const at = finiteOrNull(raw.at);
    return {
        remaining: finiteOrNull(raw.remaining),
        total: finiteOrNull(raw.total),
        used: finiteOrNull(raw.used),
        unlimited: raw.unlimited === true,
        unit: typeof raw.unit === 'string' ? raw.unit : '',
        source: typeof raw.source === 'string' ? raw.source : '',
        at: at === null ? 0 : at
    };
}
