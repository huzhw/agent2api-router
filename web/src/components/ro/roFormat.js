/**
 * 运行监控页三个模块共用的小工具：状态文案、成功率、渠道简称、脱敏账号。
 *
 * 为什么单独一份：用量段、链路段、诊断带都要判「这次尝试成没成功」「这行账号怎么显示」，
 * 各写一份迟早会漂（一边判 2xx、一边判 ok 字段）。这里与改造前的 RouterOverview.vue 口径逐字一致。
 */
import { accountShort } from '../../format.js';
import { maskAccount, maskAccountName } from '../../mask.js';
import { shortLabelOf } from '../../../../shared/channelMeta.js';

/**
 * 毫秒 → 紧凑读数（KPI / 表格用）：620ms / 1.8s / 12s。
 * 非有限值或负数回「—」，不拿 0 冒充。
 */
export function fmtMs(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) {
        return '—';
    }
    if (number < 1000) {
        return `${Math.round(number)}ms`;
    }
    if (number < 10000) {
        return `${(number / 1000).toFixed(1)}s`;
    }
    return `${Math.round(number / 1000)}s`;
}

/**
 * 成功率：没有请求回 null（页面写「—」，不拿 0 冒充）。
 *
 * @param {{requests?:number, ok?:number}|null} item 带 requests / ok 的读数
 * @returns {number|null} 0-100 的整数，或 null
 */
export function rateOf(item) {
    if (!item || Number(item.requests) <= 0) {
        return null;
    }
    return Math.round((Number(item.ok) / Number(item.requests)) * 100);
}

/**
 * 一次尝试是否算成功（与后端口径一致）：ok 为 true，或 HTTP 状态码 2xx。
 */
export function isOkRow(row) {
    if (row?.ok === true) {
        return true;
    }
    const code = Number(row?.status);
    if (Number.isFinite(code) && code >= 200 && code < 300) {
        return true;
    }
    return false;
}

/**
 * 尝试状态文案：成功 / HTTP 码 / 中断。
 * status 为 0 但带 error 的是「中断」（上游没回 HTTP 就断了），不写「失败」糊过去。
 */
export function statusTextOf(row) {
    if (isOkRow(row)) {
        return '成功';
    }
    const code = Number(row?.status);
    if (Number.isFinite(code) && code > 0) {
        return `HTTP ${code}`;
    }
    if (row?.error) {
        return '中断';
    }
    return '失败';
}

/** 尝试状态色档：ok / warn（429 401 403）/ danger（其余失败） */
export function statusToneOf(row) {
    if (isOkRow(row)) {
        return 'ok';
    }
    const code = Number(row?.status);
    if (code === 429 || code === 401 || code === 403) {
        return 'warn';
    }
    return 'danger';
}

/** 复合渠道键（接入id::渠道id）→ 裸渠道 id；没有复合前缀的原样返回 */
export function bareProvider(provider) {
    const text = String(provider ?? '');
    const index = text.indexOf('::');
    if (index < 0) {
        return text;
    }
    return text.slice(index + 2);
}

/** 复合渠道键 → 接入 id；旧裸键按 Agent2API 兜底（与后端流水同一口径） */
export function accessOfProvider(provider) {
    const text = String(provider ?? '');
    const index = text.indexOf('::');
    if (index > 0) {
        return text.slice(0, index);
    }
    return 'agent2api';
}

/** 渠道简称：复合键剥出裸渠道 id，再查简称表 */
export function shortProviderOf(provider) {
    return shortLabelOf(bareProvider(provider));
}

/** 会话 id 短显：前 8 位 + 省略号（完整值放悬停） */
export function shortSession(id) {
    const text = String(id ?? '');
    if (text.length > 10) {
        return `${text.slice(0, 8)}…`;
    }
    return text;
}

/**
 * 账号展示：有名字显示名字（只遮手机号），没名字退回遮过的短号。
 * 模板里禁止直接插 account 原值（红线：账号必须脱敏）。
 */
export function accountText(row) {
    if (row?.accountName) {
        return maskAccountName(row.accountName);
    }
    return maskAccount(row?.account ? accountShort(row.account) : '');
}

/**
 * 账号对展示：渠道简称 + 脱敏账号，热点列表一行放得下。
 *
 * @param {string} provider 复合或裸渠道键
 * @param {string} accountId 账号 id
 * @param {string} accountName 账号名（有就优先显示）
 */
export function pairAccount(provider, accountId, accountName) {
    const channel = shortProviderOf(provider);
    let account = '';
    if (accountName) {
        account = maskAccountName(accountName);
    } else if (accountId) {
        account = maskAccount(accountShort(accountId));
    }
    if (!account) {
        return channel;
    }
    return `${channel} / ${account}`;
}
