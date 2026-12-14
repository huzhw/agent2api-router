/**
 * 时间格式化工具（本地时区口径）。
 *
 * 供账本、明细归档、签到与榜单同步共用：补零、日期 / 时刻格式化与时间戳换算。
 */

/** 补零：2 位数字 */
export function pad2(value) {
    return String(value).padStart(2, '0');
}

/** 本地日 YYYY-MM-DD */
export function fmtDate(value) {
    const d = value instanceof Date ? value : new Date(value);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/** 本地时刻 YYYY-MM-DD HH:mm:ss */
export function fmtDateTime(value) {
    const d = value instanceof Date ? value : new Date(value);
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${fmtDate(d)} ${hh}:${mi}:${ss}`;
}

/** 时间值（Date / 字符串）→ 毫秒；无效返回 0 */
export function timeOf(value) {
    if (!value) {
        return 0;
    }
    const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isFinite(ms) ? ms : 0;
}
