/**
 * 后端状态接口薄封装：只读，不缓存（每次拿最新快照）。
 */
export async function fetchState() {
    const response = await fetch('/api/router/state', { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
}

/**
 * 页面初始空状态：字段与后端返回保持一致，避免模板到处判空。
 */
export function emptyState() {
    return {
        gateway: { ok: false, baseUrl: '', lastError: '尚未同步' },
        sync: { lastSyncAt: 0, lastChangedAt: 0, intervalSec: 0 },
        summary: { channels: 0, accounts: 0, enabled: 0, ok: 0, limited: 0, relogin: 0, expired: 0, disabled: 0 },
        models: { total: 0, enabled: 0, disabled: 0 },
        channels: [],
        recentChanges: []
    };
}

/**
 * 时间戳转 hh:mm:ss（页面「更新于」展示用）。
 */
export function fmtClock(ts) {
    if (!ts) {
        return '—';
    }
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

/**
 * 手动刷新：让后端强制回网关重拉账号 / 模型 / 渠道目录。
 * 页面「刷新」按钮先调这里，再拉各自的数据接口。
 */
export async function forceRefresh() {
    const response = await fetch('/api/router/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
    });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
}

/**
 * 模型目录（按渠道分组的模型清单，含启停状态）。
 */
export async function fetchModels() {
    const response = await fetch('/api/router/models', { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
}