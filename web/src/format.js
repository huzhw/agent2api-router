/**
 * 数字 / 时间格式化帮手：全站一套口径，页面只管调用，不再各抄一份。
 * 口径要调只改这里一处；三类 token 显示并存是有意的（见各函数注释）。
 */

/**
 * 两位补零：时间各段统一用，避免手拼漏位。
 */
function pad2(value) {
    return String(value).padStart(2, '0');
}

/**
 * 小数尾随 0 去掉：1.0 → 1，2.50 → 2.5；没有小数点时原样返回（10 不能被砍成 1）。
 */
function trimZero(text) {
    if (!text.includes('.')) {
        return text;
    }
    return text.replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * 到期值统一归一到毫秒：网关大多给 13 位毫秒，个别家（Trae）给 10 位秒。
 * 无效或非正数一律归 0，调用方按「没有到期时间」处理。
 * 实现在 shared/timeUnits.js：后端归一化账号时用的是同一份，两侧口径不会漂。
 * 注意必须 import 进来再 export —— 单纯 `export ... from` 只做再导出，
 * 不在本模块作用域里建绑定，下面 fmtClock / fmtTime 调用会 ReferenceError（整页白屏）。
 */
import { toEpochMs as toMillis } from '../../shared/timeUnits.js';

export { toMillis };

/**
 * 时间戳 → { year, date: '12-01', time: '09:18:03' }。
 * 手工拼而不是走 toLocale：中文 locale 在部分环境会把午夜排成 24:00:00；
 * 时间戳非法时返回 null，调用方按「没有时间」处理。
 */
function stampParts(ts) {
    const date = new Date(ts);
    if (!Number.isFinite(date.getTime())) {
        return null;
    }
    return {
        year: date.getFullYear(),
        date: `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
        time: `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    };
}

/**
 * 时间戳 → hh:mm:ss（页面「更新于」展示用），空值显示 —。
 * 与请求流水的时间列同一口径；10 位秒 / 13 位毫秒通吃。
 */
export function fmtClock(ts) {
    const time = toMillis(ts);
    if (!time) {
        return '—';
    }
    const parts = stampParts(time);
    if (!parts) {
        return '—';
    }
    return parts.time;
}

/**
 * 时间戳 → MM-DD（只到天），空值显示 —。
 * 余额明细里「12-01 到期 / 重置」用；与 fmtDateTime 的日期段同一口径（短横线，不用斜杠）。
 */
export function fmtDay(ts) {
    const time = toMillis(ts);
    if (!time) {
        return '—';
    }
    const parts = stampParts(time);
    if (!parts) {
        return '—';
    }
    return parts.date;
}

/**
 * 时间戳 → 12-01 09:18:03（带日期的钟点），空值显示 —。
 * 表格时间列用：流水能翻到好几天前，只给钟点分不清哪天。
 */
export function fmtDateTime(ts) {
    const time = toMillis(ts);
    if (!time) {
        return '—';
    }
    const parts = stampParts(time);
    if (!parts) {
        return '—';
    }
    return `${parts.date} ${parts.time}`;
}

/**
 * 时间戳 → 2026-12-01 09:18:03（完整年月日时分秒），空值显示 —。
 * 悬停提示 / 详情弹窗用；账号与余额页原本自己抄了一份，现统一走这里。
 */
export function fmtFullTime(ts) {
    const time = toMillis(ts);
    if (!time) {
        return '—';
    }
    const parts = stampParts(time);
    if (!parts) {
        return '—';
    }
    return `${parts.year}-${parts.date} ${parts.time}`;
}

/**
 * 毫秒耗时 → 人话：850 毫秒 / 43.1 秒 / 1 分 13 秒 / 1 小时 2 分 / 23 天 21 小时。
 * 按量级自动换单位，读者不用心算毫秒；原始毫秒值由调用方放进悬停提示。
 * 秒位 / 分位为 0 时不写出来（60 秒说「1 分」比「1 分 0 秒」干净）。
 * 满 24 小时折成「天 + 小时」：单位再往上翻只会变成长串小时数（573 小时没人读得懂）。
 * 负数 / 非数字 / 空值一律显示 —。
 */
export function fmtDuration(ms) {
    if (ms === null || ms === undefined || ms === '') {
        return '—';
    }
    const value = Number(ms);
    if (!Number.isFinite(value) || value < 0) {
        return '—';
    }
    if (value < 1000) {
        return `${Math.round(value)} 毫秒`;
    }
    if (value < 60000) {
        return `${trimZero((value / 1000).toFixed(1))} 秒`;
    }
    const totalSeconds = Math.round(value / 1000);
    if (totalSeconds < 3600) {
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        if (seconds === 0) {
            return `${minutes} 分`;
        }
        return `${minutes} 分 ${seconds} 秒`;
    }
    const hours = Math.floor(totalSeconds / 3600);
    if (hours < 24) {
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        if (minutes === 0) {
            return `${hours} 小时`;
        }
        return `${hours} 小时 ${minutes} 分`;
    }
    // 满 24 小时折天：只留「天 + 小时」，分钟在几十天的尺度上没有意义
    const days = Math.floor(hours / 24);
    const restHours = hours % 24;
    if (restHours === 0) {
        return `${days} 天`;
    }
    return `${days} 天 ${restHours} 小时`;
}

/**
 * 耗时悬停提示：原始毫秒值（43113 ms）；没有值时给空串（不弹提示）。
 * 表格上折成人话后，原始毫秒还得能随时查到。
 */
export function fmtDurationTitle(ms) {
    if (ms === null || ms === undefined || ms === '') {
        return '';
    }
    const value = Number(ms);
    if (!Number.isFinite(value)) {
        return '';
    }
    return `${value} ms`;
}

/**
 * 秒数 → 人话（配置页输入框旁的实时换算）：90 → 「= 1 分 30 秒」、3600 → 「= 1 小时」。
 * 与 fmtDuration 的差别：入参是秒不是毫秒；0 给「= 0 秒」而不是 —（0 也是有效配置值）。
 * 非法值给空串（输入框还没填时不显示等式）。
 */
export function fmtSecondsHuman(seconds) {
    if (seconds === null || seconds === undefined || seconds === '') {
        return '';
    }
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) {
        return '';
    }
    if (value === 0) {
        return '= 0 秒';
    }
    const totalSeconds = Math.round(value);
    if (totalSeconds < 60) {
        return `= ${totalSeconds} 秒`;
    }
    if (totalSeconds < 3600) {
        const minutes = Math.floor(totalSeconds / 60);
        const rest = totalSeconds % 60;
        return rest === 0 ? `= ${minutes} 分钟` : `= ${minutes} 分 ${rest} 秒`;
    }
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    return minutes === 0 ? `= ${hours} 小时` : `= ${hours} 小时 ${minutes} 分`;
}

/**
 * 整数 → 千分位：2,429,026。
 * 计数类数字（条数、账号数、token 精确值）用它，不用自己拼逗号。
 */
export function fmtInt(value) {
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return '—';
    }
    return num.toLocaleString('zh-CN');
}

/**
 * 大数 token → 1.23M / 34.5K（两位小数，去掉尾随 0）。
 * 规格档位 / 模型档位 / 路由规则三个配置页用，档位数字要看准。
 */
export function fmtTokens(value) {
    // 空值（没读到）→「—」，0 仍是 0（与 fmtTokenUsage 同口径，别把「没读到」画成 0）
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return '—';
    }
    if (num >= 1000000) {
        return `${(num / 1000000).toFixed(2).replace(/\.?0+$/, '')}M`;
    }
    if (num >= 1000) {
        return `${Math.round(num / 1000)}K`;
    }
    return String(num);
}

/**
 * 大数 token → 1M / 35K（取整粗显示）。
 * 只有模型清单页用：目录是浏览用清单，整数更好扫读，不要求精确。
 */
export function fmtTokensCoarse(value) {
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return '—';
    }
    if (num === 0) {
        return '0';
    }
    if (num >= 1000000) {
        return `${Math.round(num / 1000000)}M`;
    }
    if (num >= 1000) {
        return `${Math.round(num / 1000)}K`;
    }
    return String(num);
}

/**
 * 实际用量 token → 中文单位：8,500 / 63.1万 / 1.1亿（不足 1 万用原数 + 千分位）。
 * 只给「真实花了多少」的读数用（请求流水页的输入 / 输出 / 合计、各接入总览的用量）；
 * 规格档位那种要照着核账的数字仍走 fmtTokens（K/M），别混用两套口径。
 * 空值 / 非法值显示 —，老记录缺字段时不能显示 0。
 */
export function fmtTokenUsage(value) {
    return fmtTokensZh(value);
}

/**
 * 实际用量 token → 293,682 token（带千分位的精确值）。
 * 悬停提示用：表格上折成 K / M 后，精确数还能随时查到。
 */
export function fmtTokenExact(value) {
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return '—';
    }
    return `${fmtInt(num)} token`;
}

/**
 * 账号短 id：与单号组后缀同一口径（-account- 后哈希前 8 位）。
 * 通道核对 / 模型池成员 / 实时状态三个页共用。
 */
export function accountShort(accountId) {
    const text = String(accountId ?? '');
    const match = text.match(/-account-([0-9a-f]+)$/i);
    const hash = match ? match[1] : text;
    return hash.slice(0, 8) || '—';
}

/**
 * 金额 → 两位小数（¥0.00 / $12.30）。
 * 空值与非法值一律「—」：没读到就写「—」，不拿 0 冒充。
 */
export function fmtMoney(value) {
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return '—';
    }
    return number.toFixed(2);
}

/**
 * 中文量级计数（亿 / 万）：12345 → 1.2万，1.2 亿 → 1.2亿，8500 → 8,500。
 * 空值与非法值「—」；0 是有效读数，写 0。
 */
export function fmtTokensZh(value) {
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return '—';
    }
    if (number >= 100000000) {
        return `${trimZero((number / 100000000).toFixed(2))}亿`;
    }
    // 千万级按整万显示（5976万），只保留小数会让读数变噪音
    if (number >= 10000000) {
        return `${Math.round(number / 10000)}万`;
    }
    if (number >= 10000) {
        return `${trimZero((number / 10000).toFixed(1))}万`;
    }
    // 不足 1 万按原数 + 千分位（8,500），不再折成 K
    return Math.round(number).toLocaleString('zh-CN');
}

/**
 * 大数金额 → 亿 / 万（余额展示用），小数最多两位、去尾随 0。
 */
export function fmtAmount(value) {
    // null / undefined / 空串 = 没读到 → 「—」（Number(null)===0 会把它画成 0，违反红线）
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return '—';
    }
    if (number >= 100000000) {
        return `${(number / 100000000).toFixed(1).replace(/\.0$/, '')}亿`;
    }
    if (number >= 10000) {
        return `${(number / 10000).toFixed(1).replace(/\.0$/, '')}万`;
    }
    if (Number.isInteger(number)) {
        return String(number);
    }
    return number.toFixed(2).replace(/\.?0+$/, '');
}
