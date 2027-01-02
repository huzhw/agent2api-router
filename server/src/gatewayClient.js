/**
 * 网关客户端：读接口 + 受限写。
 *
 * 读：账号清单、渠道目录、余额快照、连接数、账号索引（图标与能力位）、脚本插件图标。
 * 写：putGroup（单号组建 / 改 / 删、池组成员名单的加 / 移出）、
 * setModelState（模型启停）、setMappingReasoning（模型映射的推理等级）。
 * 池组的其他字段由调用方原样带回，不做任何改动。
 * 红线：不写 agent2api.db、不保存任何账号凭证。
 */
import { MAX_SCRIPT_ICON_BYTES, isGatewayScriptIconPath, isSafeScriptIconFile } from './providerIcons.js';

export function createGatewayClient(config) {
    const baseUrl = String(config.gateway.baseUrl ?? '').replace(/\/+$/, '');
    let apiKey = '';

    /**
     * 发 GET 并解析 JSON；非 2xx 抛错（带状态码与响应片段，便于页面展示）。
     * timeoutMs 不传时用全局同步超时；版本检测这类轻接口可以给更短的超时。
     */
    async function getJson(pathname, timeoutMs = config.sync.requestTimeoutMs) {
        const response = await fetch(`${baseUrl}${pathname}`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${apiKey}`
            },
            signal: AbortSignal.timeout(timeoutMs)
        });
        if (!response.ok) {
            const body = await response.text().catch(() => '');
            const detail = body ? `：${body.slice(0, 160)}` : '';
            throw new Error(`HTTP ${response.status} ${pathname}${detail}`);
        }
        return response.json();
    }

    /**
     * 发 POST（JSON）并解析 JSON；非 2xx 抛错（带状态码与响应片段）。
     * 成功时网关统一回 `{success:true, data}`，这里只返回 data（没 data 时回整包）。
     */
    async function postJson(pathname, body, timeoutMs = config.sync.requestTimeoutMs) {
        const response = await fetch(`${baseUrl}${pathname}`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body ?? {}),
            signal: AbortSignal.timeout(timeoutMs)
        });
        const text = await response.text().catch(() => '');
        if (!response.ok) {
            const detail = text ? `：${text.slice(0, 160)}` : '';
            throw new Error(`HTTP ${response.status} ${pathname}${detail}`);
        }
        let payload = {};
        try {
            payload = text ? JSON.parse(text) : {};
        } catch {
            payload = {};
        }
        if (payload && Object.prototype.hasOwnProperty.call(payload, 'data')) {
            return payload.data;
        }
        return payload;
    }

    /**
     * 发 PATCH（JSON）并解析 JSON；非 2xx 抛错（带状态码与响应片段）。
     * 账号属性（限制器等）的更新走网关 PATCH /api/accounts/{id}，语义与 POST 同一套包装。
     */
    async function patchJson(pathname, body, timeoutMs = config.sync.requestTimeoutMs) {
        const response = await fetch(`${baseUrl}${pathname}`, {
            method: 'PATCH',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body ?? {}),
            signal: AbortSignal.timeout(timeoutMs)
        });
        const text = await response.text().catch(() => '');
        if (!response.ok) {
            const detail = text ? `：${text.slice(0, 160)}` : '';
            throw new Error(`HTTP ${response.status} ${pathname}${detail}`);
        }
        let payload = {};
        try {
            payload = text ? JSON.parse(text) : {};
        } catch {
            payload = {};
        }
        if (payload && Object.prototype.hasOwnProperty.call(payload, 'data')) {
            return payload.data;
        }
        return payload;
    }

    return {
        /** 设置每次请求要带的 Key（由调用方从凭据文件读取，不落地）。 */
        setKey(value) {
            apiKey = String(value ?? '');
        },
        /**
         * 探活（GET /health）：开机探测 Agent2API 是否已经启动。
         * 2 秒超时；通了返回 { version }（版本号可能为空），不通返回 null。
         * 探测阶段不该抛错 —— 网关没起来是常态，不是异常。
         */
        async health() {
            try {
                const response = await fetch(`${baseUrl}/health`, {
                    method: 'GET',
                    headers: { 'Accept': 'application/json' },
                    signal: AbortSignal.timeout(2000)
                });
                if (!response.ok) {
                    return null;
                }
                const payload = await response.json().catch(() => ({}));
                let version = '';
                const top = payload?.version;
                if (typeof top === 'string' && top) {
                    version = top;
                } else {
                    const nested = payload?.data?.version;
                    if (typeof nested === 'string' && nested) {
                        version = nested;
                    }
                }
                return { version };
            } catch {
                return null;
            }
        },
        /**
         * 网关软件更新状态（GET /api/update/status）：读网关自己上次检查的结果，
         * 不触发外网检查（那会占用 GitHub 限额）。返回 data 段：
         * currentVersion / latestVersion / hasUpdate / checkedAt / nextCheckAt / lastError / pageUrl。
         */
        async updateStatus(timeoutMs = 5000) {
            const payload = await getJson('/api/update/status', timeoutMs);
            if (payload && payload.data && typeof payload.data === 'object') {
                return payload.data;
            }
            return payload ?? {};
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
        /**
         * 导出全部账号（GET /api/accounts/export，含 accessToken）。
         * 只由「自定义签到」同步小浣熊登录态使用：调用方只取 raccoon-plugin 的
         * accessToken 原样转发给本机 hub，不落盘、不进日志、不进接口返回。
         */
        async exportAccounts(timeoutMs = 30 * 1000) {
            const payload = await getJson('/api/accounts/export', timeoutMs);
            let data = payload;
            if (payload && payload.data && typeof payload.data === 'object') {
                data = payload.data;
            }
            if (data && Array.isArray(data.accounts)) {
                return data.accounts;
            }
            return [];
        },
        /**
         * 写账号的限制器条件组（PATCH /api/accounts/{id} 的 limiterGroups）。
         *
         * 网关的限制器是整组替换语义：调用方必须把当前整组原样带回、只改要改的阈值，
         * 漏一个条件组就等于把它清掉。只由「保留积分」任务与页面手动触发调用。
         *
         * 入参不是数组或空数组时**拒绝发送**：空组会把网关缺省余额规则
         * 永久关掉（记录里物化 `limiterGroups: []` + lowBalance: off，之后余额 0 的号
         * 照常派单），这是不可逆的网关侧损坏。调用方传错是它自己的 bug，宁可不写。
         */
        async updateAccountLimiterGroups(id, limiterGroups) {
            if (!Array.isArray(limiterGroups) || limiterGroups.length === 0) {
                throw new Error('limiterGroups 必须是数组且不能为空（空数组会永久关掉网关缺省余额规则，拒绝写入）');
            }
            return patchJson(`/api/accounts/${encodeURIComponent(String(id ?? ''))}`, {
                limiterGroups
            });
        },
        /**
         * 签到中心聚合快照（GET /api/checkin-center）。
         * daily.providers[].accounts[] 是网关判定「支持签到」的账号与今天是否已签，
         * 与签到中心页面同一口径 —— 补签名单只认这一份，不自己猜谁支持签到。
         */
        async checkinCenter() {
            const payload = await getJson('/api/checkin-center');
            const data = payload?.data ?? {};
            const daily = data.daily && typeof data.daily === 'object' ? data.daily : {};
            return {
                providers: Array.isArray(daily.providers) ? daily.providers : [],
                todayDone: Number(daily.todayDone ?? 0),
                todayEligible: Number(daily.todayEligible ?? 0)
            };
        },
        /**
         * 定时签到条目（GET /api/checkin-schedules）。
         * 顶层 enabled 是总开关，schedules[] 是逐条条目（含 time / timeEnd / providers /
         * retryTime / retryGapMinutes / retryLimit）；providerOptions 是当前能勾的提供商。
         * 补签轮是否开着只看条目上的 retryTime：空串 = 关（网关 times.rs 的判定）。
         * 顶层 time 是默认条目的主轮起点（兼容视图），补签 / 预热轮的截止时刻靠它推导。
         */
        async checkinSchedules() {
            const payload = await getJson('/api/checkin-schedules');
            const data = payload?.data ?? {};
            return {
                enabled: data.enabled === true,
                running: data.running === true,
                /** 默认条目的主轮起点（HH:MM；兼容视图，没读到为空串） */
                time: String(data.time ?? ''),
                defaultRetryTime: String(data.defaultRetryTime ?? ''),
                schedules: Array.isArray(data.schedules) ? data.schedules : [],
                providerOptions: Array.isArray(data.providerOptions) ? data.providerOptions : []
            };
        },
        /**
         * 保存定时签到条目（POST /api/checkin-schedules）。
         * 网关 upsert 不是局部补丁：time / providers 必填，其他字段要给全，
         * 调用方必须先读整条再改，禁止只传 enabled / retryTime。
         */
        async saveCheckinSchedule(payload) {
            return postJson('/api/checkin-schedules', payload);
        },
        /**
         * 单账号签到（POST /api/accounts/checkin {id}）。
         * 一次只签一个号，补签逐号错峰走这条，绝不走批量路径（批量会让同渠道连打）。
         */
        async checkinAccount(id, timeoutMs) {
            return postJson('/api/accounts/checkin', { id }, timeoutMs);
        },
        /**
         * 拉余额快照（GET /api/accounts/usage/snapshot）。
         * 只读网关已经落好的查询记录，**不会触发任何上游查询**；
         * 从没查过余额的账号在这里就没有记录，页面显示「未查询」。
         * 同时带回网关限制器来源清单 `quotaSources`（含 account 总积分与各来源精确 id）。
         */        async usageSnapshot() {
            const payload = await getJson('/api/accounts/usage/snapshot');
            let data = {};
            if (payload && payload.data && typeof payload.data === 'object') {
                data = payload.data;
            }
            // 缺失（老版本 / 局部响应）与「空对象」要分开：null = 这次没给，同步侧保留上一份判定；
            // {} = 明确空表，可以清空。混成 {} 会把网关正在拦的号重新放回选路。
            let limiterStates = null;
            if (data.limiterStates && typeof data.limiterStates === 'object') {
                limiterStates = data.limiterStates;
            }
            let quotaSources = null;
            if (data.quotaSources && typeof data.quotaSources === 'object' && !Array.isArray(data.quotaSources)) {
                quotaSources = data.quotaSources;
            }
            let tokenUsage = {};
            if (data.tokenUsage && typeof data.tokenUsage === 'object') {
                tokenUsage = data.tokenUsage;
            }
            let results = [];
            if (Array.isArray(data.results)) {
                results = data.results;
            }
            let at = 0;
            if (typeof data.at === 'number') {
                at = data.at;
            }
            return { results, at, limiterStates, quotaSources, tokenUsage };
        },
        /**
         * 单号手动查余额（GET /api/accounts/usage?id=<id>）。
         *
         * 走网关自己的查询核心（core::usage_query::query_all）：会写网关的 account_usage_records
         * （last_attempt_at 与本次结果），所以手动查一次会把网关自动轮询的到期计时重置。
         * 网关内部遇到 401 仍会自动续期一次，这一点调用方拦不住（见 balancePatrol 的注释）。
         *
         * 返回 results[0]：{ id, name, usage, error, code? }；没拿到结果返回 null。
         */
        async accountUsage(id, timeoutMs = 60 * 1000) {
            const target = encodeURIComponent(String(id ?? ''));
            const payload = await getJson(`/api/accounts/usage?id=${target}`, timeoutMs);
            const data = payload?.data ?? payload ?? {};
            const results = Array.isArray(data.results) ? data.results : [];
            return results[0] ?? null;
        },
        /**
         * 批量写账号的自动余额查询设置（POST /api/accounts/batch 的 usageQuery 动作）。
         *
         * 网关是整对象语义：只传要改的字段时，网关会保留该账号已存的 retries / timeoutSeconds
         * （见 store_crud 的 usageQuery 分支）。只碰 usageQuery 字段，不碰凭证 / 限制器 / 其它配置。
         */
        async setAccountsUsageQuery(ids, usageQuery) {
            return postJson('/api/accounts/batch', {
                ids: Array.isArray(ids) ? ids : [],
                action: 'usageQuery',
                usageQuery: usageQuery && typeof usageQuery === 'object' ? usageQuery : { enabled: false }
            });
        },
        /** 拉各账号此刻的活跃连接数（GET /api/accounts/connections）。 */
        async connections() {
            const payload = await getJson('/api/accounts/connections');
            const counts = payload?.data?.counts;
            if (!counts || typeof counts !== 'object' || Array.isArray(counts)) {
                return {};
            }
            return counts;
        },
        /**
         * 拉账号索引视图（GET /api/accounts?view=index）：只取提供商图标与账号能力位。
         * 图标有两种写法：base64 data URL，或网关静态路径 `/plugins/script-icons/<sha>.<ext>`。
         * 脚本插件图标保留相对路径，由 Router 同源路由 `GET /plugins/script-icons/:file` 透传网关
         * （避免把 127.0.0.1:18795 暴露给跨机浏览器导致裂图）；其余相对路径仍补绝对地址。
         */
        async accountsIndex() {
            const payload = await getJson('/api/accounts?view=index');
            const data = payload?.data ?? {};
            const rawIcons = data.providerIcons && typeof data.providerIcons === 'object' ? data.providerIcons : {};
            const providerIcons = {};
            for (const [provider, value] of Object.entries(rawIcons)) {
                if (typeof value !== 'string' || !value) {
                    continue;
                }
                if (value.startsWith('data:')) {
                    providerIcons[provider] = value;
                } else if (isGatewayScriptIconPath(value)) {
                    providerIcons[provider] = value;
                } else if (value.startsWith('/')) {
                    providerIcons[provider] = `${baseUrl}${value}`;
                }
            }
            return {
                providerIcons,
                accountFeatures: data.accountFeatures && typeof data.accountFeatures === 'object' ? data.accountFeatures : {}
            };
        },
        /**
         * 只读拉取单个脚本插件静态图标（GET /plugins/script-icons/<file>）。
         * 严格校验文件名白名单，且不带 Authorization 头（绝不借静态图路径越权传密钥）。
         */
        async fetchScriptIcon(filename, timeoutMs = 8000) {
            if (!isSafeScriptIconFile(filename)) {
                return { ok: false, status: 404, error: '非法图标文件名' };
            }
            const response = await fetch(`${baseUrl}/plugins/script-icons/${filename}`, {
                method: 'GET',
                signal: AbortSignal.timeout(timeoutMs)
            });
            if (!response.ok) {
                let status = 502;
                if (response.status === 404) {
                    status = 404;
                }
                return { ok: false, status, error: `网关返回 HTTP ${response.status}` };
            }
            const rawContentType = response.headers.get('content-type');
            let contentType = '';
            if (typeof rawContentType === 'string') {
                contentType = rawContentType.split(';')[0].trim().toLowerCase();
            }
            if (!contentType.startsWith('image/')) {
                return { ok: false, status: 502, error: '上游返回非图片内容' };
            }
            const buffer = Buffer.from(await response.arrayBuffer());
            if (buffer.byteLength === 0 || buffer.byteLength > MAX_SCRIPT_ICON_BYTES) {
                return { ok: false, status: 502, error: '上游图标体积超出上限' };
            }
            return { ok: true, contentType, body: buffer };
        },
        /** 拉自定义渠道记录（取 name 做显示名；插件目录里没有它们）。 */
        async customProviders() {
            const payload = await getJson('/api/custom-providers');
            const list = payload?.data?.providers;
            return Array.isArray(list) ? list : [];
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
                mappings: Array.isArray(data.mappings) ? data.mappings : [],
                /** 全局推理等级表（低 → 高排序；挑每模型最高档时按它的名次比） */
                reasoningLevels: Array.isArray(data.reasoningLevels) ? data.reasoningLevels : [],
                /** 计价展示口径：默认币种与汇率（模型单价原币种见各条 pricing.currency） */
                pricingSettings: data.pricingSettings && typeof data.pricingSettings === 'object'
                    ? data.pricingSettings
                    : null
            };
        },
        /**
         * 模型启停（POST /api/models/state）：启停粒度是「提供商 × 模型 id」。
         * 只服务内置家；自定义家的启停走 saveCustomModels（网关对 `custom-*`
         * 会回「未知的提供商」，见那条方法的说明）。
         */
        async setModelState({ provider, id, enabled }) {
            return postJson('/api/models/state', { provider, id, enabled: enabled === true });
        },
        /**
         * 自定义渠道的模型清单整表保存（POST /api/custom-providers/models）。
         *
         * 自定义渠道没有逐条的启停接口：`POST /api/models/state` 对 `custom-*`
         * 会回「未知的提供商」（网关只认内置家 + 订阅 + 脚本插件）。它们的
         * `models[].enabled` 存在提供商记录里，唯一的写入口就是这条整表替换。
         *
         * 调用方必须把 models / mappings **整表原样**交回：网关是整体替换语义，
         * 漏一个字段就等于把它清掉（防空漏见
         * poolMaintenance.customModelPrunePayload 的校验）。
         */
        async saveCustomModels({ providerId, models, mappings }) {
            return postJson('/api/custom-providers/models', {
                providerId: String(providerId ?? ''),
                models: Array.isArray(models) ? models : [],
                mappings: Array.isArray(mappings) ? mappings : []
            });
        },
        /**
         * 改已有映射的推理等级（POST /api/models/mappings）：按 (alias, target, provider)
         * 三元组命中同一条；只带 reasoning，不动映射开关。
         */
        async setMappingReasoning({ provider, alias, target, reasoning }) {
            return postJson('/api/models/mappings', { provider, alias, target, reasoning });
        },
        /**
         * 拉路由组清单（GET /api/routing/groups）：
         * groups 里既有 8 个池组，也有单号组；newRevision 只用于新建组。
         */
        async routingGroups() {
            const payload = await getJson('/api/routing/groups');
            const data = payload?.data ?? {};
            return {
                groups: Array.isArray(data.groups) ? data.groups : [],
                newRevision: typeof data.newRevision === 'string' ? data.newRevision : '',
                catalog: Array.isArray(data.catalog) ? data.catalog : []
            };
        },
        /**
         * 写路由组（PUT /api/routing/groups）：建组用 newRevision，改组用该组自己的 revision，
         * 删组用 group: null + 该组 revision。
         * 只用于 a2a-acct-* 单号组与池组成员名单（调用方保证）：池组只改 members，别的字段原样带回。
         */
        async putGroup(payload) {
            const response = await fetch(`${baseUrl}/api/routing/groups`, {
                method: 'PUT',
                headers: {
                    'Authorization': `Bearer ${apiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(config.sync.requestTimeoutMs)
            });
            if (!response.ok) {
                const body = await response.text().catch(() => '');
                throw new Error(`HTTP ${response.status} ${body.slice(0, 160)}`);
            }
            return response.json().catch(() => ({}));
        },
        /**
         * 网关对外模型清单（GET /v1/models）：含池组和 acct-* 单号组的对外条目。
         * router 只对外下发池组条目，acct-* 在 registry 过滤。
         */
        async publicModels() {
            const payload = await getJson('/v1/models');
            return Array.isArray(payload?.data) ? payload.data : [];
        }
    };
}