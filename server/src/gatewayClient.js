/**
 * 网关只读客户端（第一层）。
 *
 * 只调用 GET 接口：账号清单、渠道目录。
 * 红线：不写 agent2api.db、不改网关配置、不保存任何账号凭证。
 */
export function createGatewayClient(config) {
    const baseUrl = String(config.gateway.baseUrl ?? '').replace(/\/+$/, '');
    let apiKey = '';

    /**
     * 发 GET 并解析 JSON；非 2xx 抛错（带状态码与响应片段，便于页面展示）。
     */
    async function getJson(pathname) {
        const response = await fetch(`${baseUrl}${pathname}`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${apiKey}`
            },
            signal: AbortSignal.timeout(config.sync.requestTimeoutMs)
        });
        if (!response.ok) {
            const body = await response.text().catch(() => '');
            const detail = body ? `：${body.slice(0, 160)}` : '';
            throw new Error(`HTTP ${response.status} ${pathname}${detail}`);
        }
        return response.json();
    }

    return {
        /** 设置每次请求要带的 Key（由调用方从凭据文件读取，不落地）。 */
        setKey(value) {
            apiKey = String(value ?? '');
        },
        /** 拉全量账号（page_size 上限 200，本机 66 个号一次拉完）；同时带回官方排序与余额快照。 */
        async accounts() {
            const payload = await getJson('/api/accounts?page_size=200');
            const data = payload?.data ?? {};
            return {
                accounts: Array.isArray(data.accounts) ? data.accounts : [],
                sorting: data.sorting && typeof data.sorting === 'object' ? data.sorting : null
            };
        },
        /** 拉渠道目录（取 providerDocs[].providers[] 的 id/label 做显示名）。 */
        async plugins() {
            const payload = await getJson('/api/plugins');
            return payload?.data ?? {};
        },
        /**
         * 拉模型管理清单（GET /api/models/manage）：
         * 逐条「渠道 × 模型」带 enabled 启停状态与能力位，是模型状态的主口径。
         */
        async modelManage() {
            const payload = await getJson('/api/models/manage');
            const data = payload?.data ?? {};
            return {
                models: Array.isArray(data.models) ? data.models : [],
                mappings: Array.isArray(data.mappings) ? data.mappings : []
            };
        }
    };
}