/**
 * 数字 / 时间格式化帮手：全站一套口径，页面只管调用，不再各抄一份。
 * 口径要调只改这里一处；两类 token 显示并存是有意的（见各函数注释）。
 */

/**
 * 时间戳 → hh:mm:ss（页面「更新于」展示用），空值显示 —。
 * 与请求流水的时间列同一口径。
 */
export function fmtClock(ts) {
    if (!ts) {
        return '—';
    }
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

/**
 * 大数 token → 1.23M / 34.5K（两位小数，去掉尾随 0）。
 * 规格档位 / 模型档位 / 路由规则三个配置页用，档位数字要看准。
 */
export function fmtTokens(value) {
    const num = Number(value);
    if (!num) {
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
 * 只有模型目录页用：目录是浏览用清单，整数更好扫读，不要求精确。
 */
export function fmtTokensCoarse(value) {
    if (!value) {
        return '—';
    }
    if (value >= 1000000) {
        return `${Math.round(value / 1000000)}M`;
    }
    if (value >= 1000) {
        return `${Math.round(value / 1000)}K`;
    }
    return String(value);
}

/**
 * 账号短 id：与单号组后缀同一口径（-account- 后哈希前 8 位）。
 * 渠道对账 / 模型池成员 / 实时状态三个页共用。
 */
export function accountShort(accountId) {
    const text = String(accountId ?? '');
    const match = text.match(/-account-([0-9a-f]+)$/i);
    const hash = match ? match[1] : text;
    return hash.slice(0, 8) || '—';
}

/**
 * 到期值统一归一到毫秒：网关大多给 13 位毫秒，个别家（Trae）给 10 位秒。
 * 无效或非正数一律归 0，调用方按「没有到期时间」处理。
 */
export function toMillis(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        return 0;
    }
    return number < 1e12 ? number * 1000 : number;
}

/**
 * 大数金额 → 亿 / 万（余额展示用），小数最多两位、去尾随 0。
 */
export function fmtAmount(value) {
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
