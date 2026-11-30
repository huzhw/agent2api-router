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
        sync: { lastSyncAt: 0, lastChangedAt: 0, intervalSec: 0, usageAt: 0, connectionsAt: 0 },
        summary: {
            channels: 0,
            accounts: 0,
            enabled: 0,
            enabledState: 0,
            disabledState: 0,
            ok: 0,
            limited: 0,
            limitNormal: 0,
            relogin: 0,
            expired: 0,
            disabled: 0
        },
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

/**
 * 现在状态：各渠道正在用的号、在飞件数、换号锁、冷却表 + 路由参数。
 */
export async function fetchStatus() {
    const response = await fetch('/api/router/status', { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
}

/**
 * 最近的请求流水（内存环形，默认 50 条）。
 */
export async function fetchRequests(limit = 50) {
    const response = await fetch(`/api/router/requests?limit=${limit}`, { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
}

/**
 * 路由配置读写：GET 当前值（含配置来源与数据库信息）；
 * PUT 写 MySQL 并立即生效，revision 对不上时后端返回 409。
 */
export async function fetchConfig() {
    const response = await fetch('/api/router/config', { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
}

export async function saveConfig(routing, revision) {
    const body = { routing };
    if (revision !== undefined && revision !== null) {
        body.revision = revision;
    }
    const response = await fetch('/api/router/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(payload.error || `HTTP ${response.status}`);
        error.status = response.status;
        throw error;
    }
    return payload;
}

/**
 * 池组成员管理：加 / 移出模型（写网关池组名单）。
 * 加模型自动补建它的单号组；移出自动清掉遗留组。
 */
export async function updatePoolModel(payload) {
    const response = await fetch('/api/router/pool/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    const json = await response.json().catch(() => ({}));
    if (!response.ok || json.ok === false) {
        throw new Error(json.message || json.error || `HTTP ${response.status}`);
    }
    return json;
}

/**
 * 路由组只读对账计划：8 个池组名单 + 单号组目标 / 待建 / 待改 / 失效引用。
 * 阶段 1 只读，不写网关。
 */
export async function fetchGroupPlan() {
    const response = await fetch('/api/router/groups/plan', { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
}

/**
 * 提供商图标：网关图标（base64 / 绝对路径）+ 自定义渠道的预置图标键。
 * 只在进页时拉一次；失败返回空表，页面回落首字母头像，不影响主数据。
 */
export async function fetchProviderIcons() {
    try {
        const response = await fetch('/api/router/provider-icons', { cache: 'no-store' });
        if (!response.ok) {
            return { icons: {}, presets: {} };
        }
        const payload = await response.json();
        return {
            icons: payload?.icons && typeof payload.icons === 'object' ? payload.icons : {},
            presets: payload?.presets && typeof payload.presets === 'object' ? payload.presets : {}
        };
    } catch {
        return { icons: {}, presets: {} };
    }
}