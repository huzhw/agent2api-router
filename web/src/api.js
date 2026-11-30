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