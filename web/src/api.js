/**
 * 后端状态接口薄封装：只读，不缓存（每次拿最新快照）。
 * 公共帮手 requestJson 统一「判状态码 + 取后端错话」，各接口函数只写路径与方法。
 * 展示口径的格式化函数在 format.js，这里不再放 fmtClock。
 */

/**
 * 对外鉴权 token（localStorage 键 routerAuthToken）：
 * config.auth.enabled=true 时后端要求 /v1/* 与 /api/router/* 写接口带 Bearer；
 * 设置页填过（存浏览器本地，不进 git）这里自动带上，没填就不带（鉴权关着时无影响）。
 */
const AUTH_STORAGE_KEY = 'routerAuthToken';

export function readAuthToken() {
    try {
        return window.localStorage.getItem(AUTH_STORAGE_KEY) ?? '';
    } catch {
        // localStorage 不可用（隐私模式等）：按没填处理
        return '';
    }
}

export function saveAuthToken(token) {
    try {
        const value = String(token ?? '').trim();
        if (value) {
            window.localStorage.setItem(AUTH_STORAGE_KEY, value);
        } else {
            window.localStorage.removeItem(AUTH_STORAGE_KEY);
        }
    } catch {
        // 存不进去就算了：鉴权关着时无影响
    }
}

/**
 * 统一请求帮手：非 2xx 抛错；错话优先取 Fastify 的 message（网关原话），
 * 再取后端手工回的 error（配置接口），都没有报 HTTP 状态码。
 * 成功返回解析好的 JSON；JSON 解析失败按空对象处理。
 * 已保存鉴权 token 时统一带 Authorization 头（读接口带了也无害）。
 */
/**
 * 默认请求超时（毫秒）。
 * 裸 fetch 没有超时：后端半死（连接不断但不回包）时请求会一直挂着，
 * 各页 loading 卡 true、按钮全禁用，直到浏览器自己放弃（可能几分钟）。
 * 30 秒覆盖最慢的网关读数接口（后端对网关的超时是 15 秒，叠加一次回读仍够）。
 */
const DEFAULT_TIMEOUT_MS = 30000;

/**
 * 请求超时信号：优先 AbortSignal.timeout（Chrome 103+ / Firefox 100+ / Safari 16+）；
 * 老浏览器没有这个静态方法时退回 AbortController + setTimeout，不让整页请求直接抛 TypeError。
 * 两条路径都返回同一个形状的 signal（带 aborted / reason），调用方无需分支。
 *
 * @param {number} ms 超时毫秒（已夹过下限）
 * @returns {AbortSignal} 超时即中止的信号
 */
function timeoutSignalOf(ms) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        return AbortSignal.timeout(ms);
    }
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException(`Timeout after ${ms}ms`, 'TimeoutError')), ms);
    return controller.signal;
}

/**
 * 从后端错误响应体里取人话文案：优先 message，再取 error（后端手工回的 error 字段）。
 * error 可能是对象（CSRF / 鉴权钩子回 {error:{message,type,code}}）：取 error.message；
 * 还取不到再 String 兜底，绝不把对象直接塞进 Error 文案。
 *
 * @param {object} payload 已解析的响应 JSON（解析失败时是空对象）
 * @param {number} status HTTP 状态码（两条文案都没有时的兜底）
 * @returns {string} 给页面展示的错误文案
 */
function errorMessageOf(payload, status) {
    if (payload.message) {
        return String(payload.message);
    }
    if (payload.error) {
        if (typeof payload.error === 'string') {
            return payload.error;
        }
        if (payload.error.message) {
            return String(payload.error.message);
        }
        return String(payload.error);
    }
    return `HTTP ${status}`;
}

async function requestJson(url, options = {}) {
    const token = readAuthToken();
    const headers = { ...options.headers };
    if (token) {
        headers.authorization = `Bearer ${token}`;
    }
    // 调用方可传 timeoutMs 覆盖默认值；自己带了 signal 时以调用方为准
    const { timeoutMs = DEFAULT_TIMEOUT_MS, signal: callerSignal, ...rest } = options;
    const effectiveTimeoutMs = Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    const signal = callerSignal ?? timeoutSignalOf(effectiveTimeoutMs);
    let response;
    try {
        response = await fetch(url, { cache: 'no-store', ...rest, headers, signal });
    } catch (e) {
        // 超时统一翻成人话：TimeoutError / AbortError 不暴露给页面
        if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
            const error = new Error(`请求超时（${Math.round(effectiveTimeoutMs / 1000)} 秒没响应）`);
            error.status = 0;
            error.timeout = true;
            throw error;
        }
        throw e;
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(errorMessageOf(payload, response.status));
        error.status = response.status;
        throw error;
    }
    return payload;
}

/**
 * 后端状态快照：网关可达性、账号汇总、渠道列表、最近变化。
 */
export async function fetchState() {
    return requestJson('/api/router/state');
}

/**
 * 总览页今日读数：今日签到领取（网关库只读）+ 今日消耗（按渠道）+ 面板消耗小账。
 * 后端对整份读数有 30 秒缓存，页面按自己的刷新节奏调即可；手动刷新传 true 强制取新。
 *
 * @param {boolean} force 是否跳过后端缓存（手动刷新时用）
 */
export async function fetchOverviewBrief(force = false) {
    // 跳缓存走 POST（2026-12-07）：GET 的 force=1 可被跨站 <img> 触发，
    // 会真打网关库 / 网关 API；写请求受 CSRF 同源校验
    if (force) {
        return requestJson('/api/router/overview-brief/refresh', { method: 'POST' });
    }
    return requestJson('/api/router/overview-brief');
}

/**
 * 月度消耗统计（按渠道 × 月份）：统计页的月度表与展开模型明细用。
 * 后端只读账本（更早月份读月行 / 上月读日行 / 本月读日行 + 今天活水），不写任何东西。
 *
 * @param {string} month 目标月份 YYYY-MM；空串 = 当月
 */
export async function fetchLedgerByChannel(month) {
    let path = '/api/router/ledger/by-channel';
    let raw = '';
    if (typeof month === 'string') {
        raw = month.trim();
    }
    if (raw) {
        path += `?month=${encodeURIComponent(raw)}`;
    }
    return requestJson(path);
}

/**
 * 总览渠道卡签到进度：网关签到中心每渠道的「已签 / 应签」，后端 60 秒缓存。
 *
 * @param {boolean} force 是否跳过后端缓存（手动刷新时用）
 */
export async function fetchCheckinCenter(force = false) {
    // 跳缓存走 POST（2026-12-07）：GET 的 force=1 可被跨站 <img> 触发，
    // 会真打网关库 / 网关 API；写请求受 CSRF 同源校验
    if (force) {
        return requestJson('/api/router/checkin-center/refresh', { method: 'POST' });
    }
    return requestJson('/api/router/checkin-center');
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
        capabilityWarnings: [],
        recentChanges: []
    };
}

/**
 * 手动刷新：让后端强制回网关重拉账号 / 模型 / 渠道目录。
 * 页面「刷新」按钮先调这里，再拉各自的数据接口。
 */
export async function forceRefresh() {
    return requestJson('/api/router/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
    });
}

/**
 * 手动触发一个定时任务（「定时任务」页每行的「立即跑」）。
 * 后端在跑同一个任务时回 409，这里原样抛给页面提示。
 *
 * @param {string} key 任务行的 key（`接入id::任务名`，路由级为 `router::任务名`）；
 *                     拆成多家多份后任务名会重名，所以不再按任务名触发
 */
export async function runTaskNow(key) {
    return requestJson('/api/router/tasks/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key })
    });
}

/**
 * 跨接入模型目录（只读）：所有接入的渠道 × 模型 + 池成员，供「公共知识库」页面用。
 * 每行带 accessId 与复合键 provider，另给裸 channelId —— 查知识库与存配置只能用裸 id。
 */
export async function fetchCatalog() {
    return requestJson('/api/router/catalog');
}

/**
 * 某个接入的账号读数（只读接入层合并视图）：给没有专属页面的接入用。
 * 额度 remaining=null 是「未查询」，页面写「—」不拿 0 冒充。
 *
 * @param {string} accessId 接入 id
 */
export async function fetchAccessAccounts(accessId) {
    return requestJson(`/api/router/access/accounts?access=${encodeURIComponent(String(accessId ?? ''))}`);
}

/**
 * 某家接入的「账号与余额」页状态（形状对齐 /api/router/state，给 Accounts.vue 复用）。
 *
 * @param {string} accessId 接入 id
 */
export async function fetchAccessState(accessId) {
    return requestJson(`/api/router/access/state?access=${encodeURIComponent(String(accessId ?? ''))}`);
}

/**
 * 某家接入的「模型清单明细」页目录（形状对齐 /api/router/models，给 Models.vue 复用）。
 *
 * @param {string} accessId 接入 id
 */
export async function fetchAccessModels(accessId) {
    return requestJson(`/api/router/access/models?access=${encodeURIComponent(String(accessId ?? ''))}`);
}

/**
 * 某家接入的「限制器配置」页快照（形状对齐 /api/router/limiters，给 Limiters.vue 复用）。
 *
 * @param {string} accessId 接入 id
 */
export async function fetchAccessLimiters(accessId) {
    return requestJson(`/api/router/access/limiters?access=${encodeURIComponent(String(accessId ?? ''))}`);
}

/**
 * 某家接入的「账与签到」页读数（账号健康 / 额度 + 插件签到结果，只读）。
 *
 * @param {string} accessId 接入 id
 */
export async function fetchAccessOverview(accessId) {
    return requestJson(`/api/router/access/overview?access=${encodeURIComponent(String(accessId ?? ''))}`);
}

/**
 * 某家接入的同款「账与签到 / 每日签到 / 每日签到日志」页读数（只读）：
 * 形状对齐 /api/router/overview-brief + /api/router/makeup/status。
 *
 * @param {string} accessId 接入 id
 */
export async function fetchAccessBrief(accessId) {
    return requestJson(`/api/router/access/brief?access=${encodeURIComponent(String(accessId ?? ''))}`);
}

/**
 * 让某家接入立刻同步一轮（页面「同步」按钮用）。
 *
 * @param {string} accessId 接入 id
 */
export async function refreshAccess(accessId) {
    return requestJson('/api/router/access/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ access: String(accessId ?? '') })
    });
}

/**
 * 模型清单（按渠道分组的模型清单，含启停状态）。
 */
export async function fetchModels() {
    return requestJson('/api/router/models');
}

/**
 * 限制器配置（只读）：每个号的生效条件组 + 当前判定（数据来自 Router 已同步的两份快照）。
 * 组数与读数对不上时该行只给配置，`readingsMatched=false`，页面据此注明等下一轮。
 */
export async function fetchLimiters() {
    return requestJson('/api/router/limiters');
}

/**
 * 外部并发闸读数（只读）：受闸渠道、入口当前处理中 / 上限、读数新不新鲜。
 */
export async function fetchExternalInflight() {
    return requestJson('/api/router/external-inflight');
}

/**
 * 实时状态：各渠道正在用的号、进行中请求数、换号锁、暂停表 + 路由参数。
 */
export async function fetchStatus() {
    return requestJson('/api/router/status');
}

/**
 * 可用渠道读数（只读）：此刻有几条渠道能立刻接单（口径 = 纯文本小请求）。
 *
 * 后端对调度器跑一次探测（probe 模式），与真实选路共用同一套门卫，
 * 但不推进游标、不选活跃号、不写锁，纯读。
 *
 * 读数按梯队拆开：`available` / `total` 是正常梯队（第一梯队）；`candidates` / `backups`
 * 各带自己的 `available` / `total`（该梯队可用数 / 该梯队有账号的族数），三档不相加。
 */
export async function fetchAvailability() {
    return requestJson('/api/router/availability');
}

/**
 * 最近的请求流水（内存环形，默认 50 条）。
 */
export async function fetchRequests(limit = 50) {
    return requestJson(`/api/router/requests?limit=${limit}`);
}

/**
 * 最近的换号流水（内存环形，默认 50 条）。
 * 每条带决策快照：候选渠道排序键 + 淘汰原因 + 换号原因。
 */
export async function fetchSwitches(limit = 50) {
    return requestJson(`/api/router/switches?limit=${limit}`);
}

/**
 * 某条链路（会话或单个请求）今天全部换号明细。
 * 换号流水只有 requestId，后端按当天请求流水映射到会话，返回精简后的换号事件。
 *
 * @param {{sessionId?: string, requestId?: string}} options 会话 id 或请求 id（二选一）
 */
export async function fetchSessionSwitches({ sessionId = '', requestId = '' } = {}) {
    const params = new URLSearchParams();
    if (sessionId) {
        params.set('sessionId', sessionId);
    }
    if (requestId) {
        params.set('requestId', requestId);
    }
    return requestJson(`/api/router/switches?${params.toString()}`);
}

/**
 * 路由配置读写：GET 当前值（含配置来源与数据库信息）；
 * PUT 写 MySQL 并立即生效，revision 对不上时后端返回 409。
 */
export async function fetchConfig() {
    return requestJson('/api/router/config');
}

export async function saveConfig(routing, revision) {
    const body = { routing };
    if (revision !== undefined && revision !== null) {
        body.revision = revision;
    }
    return requestJson('/api/router/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

/**
 * 对外模型清单：直接读 GET /v1/models —— 和客户端拿到的是同一份，不做二次加工。
 * 「对外模型」页拿它做实时预览；鉴权开着时 requestJson 会自动带已存的 token。
 * 返回 { object: 'list', data: [统一代理模型] }；没有可用成员时 data 为空数组。
 */
export async function fetchPublicModels() {
    return requestJson('/v1/models');
}

/**
 * 对外模型自动拼装预览：池成员现算的 id / 名字、家族明细、配置值叠加后的最终下发结果。
 */
export async function fetchPublicModel() {
    return requestJson('/api/router/public-model');
}

/**
 * 配置变更历史：每次保存路由配置前留的整份快照列表（不含快照本体，省流量）。
 * 返回 { items: [{ id, revision, summary, source, changedAt }], keepVersions, keepDays }。
 *
 * @param {number} [limit=50] 取最近多少版（后端夹在 1–200）
 */
export async function configHistory(limit = 50) {
    return requestJson(`/api/router/config/history?limit=${limit}`);
}

/**
 * 某一版的完整快照：返回 { id, revision, source, changedAt, routing }。
 * 「看详情」弹窗用它读整份 routing，回滚前也靠它核对。
 *
 * @param {number} id 历史记录 id
 */
export async function configSnapshot(id) {
    return requestJson(`/api/router/config/history/${id}`);
}

/**
 * 回滚到某一版：把该版快照整份恢复成当前配置。
 * 回滚本身也会记一版历史（source=rollback），随时可以再滚回来。
 *
 * @param {number} id 历史记录 id
 */
export async function configRollback(id) {
    return requestJson('/api/router/config/rollback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id })
    });
}

/**
 * 池组成员管理：加 / 移出模型（写网关池组名单）。
 * 加模型自动补建它的单号组；移出自动清掉遗留组。
 * HTTP 200 但 ok=false 也是业务失败（如「已经在池里」），同样抛错。
 */
export async function updatePoolModel(payload) {
    const json = await requestJson('/api/router/pool/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    if (json.ok === false) {
        throw new Error(json.message || json.error || '网关拒绝了这个操作');
    }
    return json;
}

/**
 * 路由组只读对账计划：8 个池组名单 + 单号组目标 / 待建 / 待改 / 失效引用。
 * 本接口只读；写网关走 cleanupExtraGroups。
 */
export async function fetchGroupPlan() {
    return requestJson('/api/router/groups/plan');
}

/**
 * 清理多余单号组：只删网关里已不在对账目标中的 a2a-acct-* 组。
 * 后端会先强制重拉池组重算计划再动手；返回 {removed, failed, total}。
 */
export async function cleanupExtraGroups() {
    return requestJson('/api/router/groups/cleanup-extras', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
    });
}

/**
 * 调度排序明细：池里全部「渠道 × 模型」的排序键快照（后端按调度器口径排好序）。
 * 只含静态排序键；跨渠道的换号档 / 进行中 / 最久没服务是运行时值，不在其中。
 */
export async function fetchRanking() {
    return requestJson('/api/router/ranking');
}

/**
 * AIHOT 模型榜单快照（每天 12:00 北京时间后端自动同步）。
 * 含榜单更新时间、抓取时间、排名行与上次同步错误。
 */
export async function fetchAiLeaderboard() {
    return requestJson('/api/router/aihot-leaderboard');
}

/**
 * AIHOT 模型榜单分页（读数据库 router_aihot_model）。
 * page 从 1 起；q 匹配模型名/厂商；scope 取 all/cn/intl。
 */
export async function fetchAiLeaderboardPage({ page = 1, pageSize = 20, q = '', scope = 'all' } = {}) {
    const query = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
        q: String(q ?? ''),
        scope: String(scope ?? 'all')
    });
    return requestJson(`/api/router/aihot-models?${query.toString()}`);
}

/**
 * 价格计算诊断（只读）：账本金额怎么算出来的 + 哪些模型对不上账。
 * 返回 { summary, rules, stillUnpriced, staleUnpriced, diffPrice, fallback }，
 * 口径与账本同步同一套计价器（AIHOT 官方价表）。
 */
export async function fetchPriceAudit() {
    return requestJson('/api/router/price-audit');
}

/**
 * 定时任务最近失败记录（数据库 router_task_fail 留底，新的在前）。
 * 读取失败返回空表：失败历史只是补充展示，别挡住设置页主数据。
 *
 * @param {number} [limit] 条数上限
 * @param {string} [accessId] 只看某个接入的失败记录；留空取全部（历史行按 Agent2API 兜底）
 */
export async function fetchTaskFails(limit = 20, accessId = '') {
    try {
        const query = new URLSearchParams({ limit: String(limit) });
        const access = String(accessId ?? '').trim();
        if (access) {
            query.set('access', access);
        }
        const payload = await requestJson(`/api/router/task-fails?${query.toString()}`);
        return Array.isArray(payload.fails) ? payload.fails : [];
    } catch {
        return [];
    }
}

/**
 * 锁与冷却总表：本侧九类锁 + 网关侧受限，拉平成一张列表。
 */
export async function fetchLocks() {
    return requestJson('/api/router/locks');
}

/**
 * 上锁规则目录：惩罚型锁 + 资格门两组规则（现行时长由后端读配置生成）。
 * 打不开（旧后端没有该接口）时抛错，页面回落静态提示，不白屏。
 *
 * @param {string} [accessId] 只出该接入的规则（专属 + 通用）；留空按缺省 Agent2API 出
 */
export async function fetchLockRules(accessId = '') {
    const access = String(accessId ?? '').trim();
    if (!access) {
        return requestJson('/api/router/locks/rules');
    }
    return requestJson(`/api/router/locks/rules?access=${encodeURIComponent(access)}`);
}

/**
 * Agent2API 自动链路规则目录（只读）：Router 会自动写网关的几个后台任务，
 * 规则口径与当前生效参数由后端下发（规则文案在 shared/autoChainRules.js，前后端同一份）。
 */
export async function fetchAutoChainRules(accessId = '') {
    const suffix = accessId ? `?access=${encodeURIComponent(String(accessId))}` : '';
    return requestJson(`/api/router/auto-rules${suffix}`);
}

/**
 * 无视觉名单（只读）：池内全部「渠道 × 模型」的视觉能力来源与生效结论。
 */
export async function fetchVision() {
    return requestJson('/api/router/vision');
}

/**
 * 渠道族（只读）：同一家上游被网关拆成的多个 provider 条目归一族共享调度状态。
 * 族表由后端在账号同步后按名称亲和自动判（`<base>-plugin` / `<base>-cn`），
 * 页面只看不算，不写任何配置。
 */
export async function fetchFamilies() {
    return requestJson('/api/router/families');
}

/**
 * 提供商图标：网关图标（base64 / 绝对路径）+ 自定义渠道的预置图标键。
 * 只在进页时拉一次；失败返回空表，页面回落首字母头像，不影响主数据。
 */
export async function fetchProviderIcons() {
    try {
        const payload = await requestJson('/api/router/provider-icons');
        return {
            icons: payload?.icons && typeof payload.icons === 'object' ? payload.icons : {},
            presets: payload?.presets && typeof payload.presets === 'object' ? payload.presets : {}
        };
    } catch {
        return { icons: {}, presets: {} };
    }
}

/**
 * 每日积分台账：近 N 天按天汇总 + 按天 × 渠道矩阵 + 逐号明细。
 * 只读 Router 自己的台账表（router_credit_daily），不写任何东西。
 *
 * @param {number} days 近多少天（默认 30）
 */
export async function fetchCreditDaily(days = 30) {
    return requestJson(`/api/router/credit/daily?days=${encodeURIComponent(String(days))}`);
}

/**
 * 某个号的逐日积分曲线：近 N 天每天的新增 / 签到所得 / 余额。
 *
 * @param {string} accountId 账号 id
 * @param {number} days 近多少天（默认 30）
 */
export async function fetchCreditSeries(accountId, days = 30) {
    const id = String(accountId ?? '').trim();
    if (!id) {
        return { at: Date.now(), accountId: '', rows: [] };
    }
    return requestJson(
        `/api/router/credit/series?accountId=${encodeURIComponent(id)}&days=${encodeURIComponent(String(days))}`
    );
}

/**
 * 手动重算每日积分台账（POST）：现采一轮网关采样并落库。
 * 走 POST 是因为 GET 可被跨站 <img> 触发，会真打网关库。
 */
export async function refreshCreditDaily() {
    return requestJson('/api/router/credit/daily/refresh', { method: 'POST' });
}

/**
 * 每日签到状态：生效配置 + 今天一轮的进度（待补 / 已补 / 失败 / 明细）。
 */
export async function fetchMakeupStatus() {
    return requestJson('/api/router/makeup/status');
}

/**
 * 手动立即签到：后端在跑时回 409，这里原样抛给页面提示。
 */
export async function runMakeupNow() {
    return requestJson('/api/router/makeup/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
    });
}

/**
 * 保存签到配置（整块 checkinMakeup）：与运行参数同一套保存路径，
 * revision 对不上时后端返回 409。
 */
export async function saveMakeupConfig(checkinMakeup, revision) {
    const body = { routing: { checkinMakeup } };
    if (revision !== undefined && revision !== null) {
        body.revision = revision;
    }
    return requestJson('/api/router/makeup/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

/**
 * 余额巡检状态：配置 + 每渠道队列进度 + 每号最近查询结果 + 网关自动查询现状。
 */
export async function fetchBalancePatrol() {
    return requestJson('/api/router/balance-patrol');
}

/**
 * 自定义签到（小浣熊每日积分，独立于每日签到）：状态、刷新、配置、手动领取、版本检查。
 */
export async function fetchCustomCheckinStatus() {
    return requestJson('/api/router/custom-checkin/status');
}

export async function refreshCustomCheckinAccounts() {
    return requestJson('/api/router/custom-checkin/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
    });
}

export async function saveCustomCheckinConfig(patch) {
    return requestJson('/api/router/custom-checkin/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
    });
}

export async function runCustomCheckinNow(uids) {
    const body = {};
    if (Array.isArray(uids)) {
        body.uids = uids;
    }
    return requestJson('/api/router/custom-checkin/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

export async function checkCustomCheckinHubUpdate() {
    return requestJson('/api/router/custom-checkin/hub/check-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
    });
}

/**
 * 自定义签到 · Loomy 每日签到（独立于小浣熊）：状态、刷新、配置、手动领取、求解器版本检查。
 */
export async function fetchLoomyCheckinStatus() {
    return requestJson('/api/router/custom-checkin/loomy/status');
}

export async function refreshLoomyCheckinAccounts() {
    return requestJson('/api/router/custom-checkin/loomy/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
    });
}

export async function saveLoomyCheckinConfig(patch) {
    return requestJson('/api/router/custom-checkin/loomy/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
    });
}

export async function runLoomyCheckinNow(uids) {
    const body = {};
    if (Array.isArray(uids)) {
        body.uids = uids;
    }
    return requestJson('/api/router/custom-checkin/loomy/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

export async function checkLoomySolverUpdate() {
    return requestJson('/api/router/custom-checkin/loomy/solver/check-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
    });
}

/**
 * 手动立即巡检：逐渠道各查一个号（后台串行跑）。巡检没开 / 正在跑时后端回 409。
 */
export async function runBalancePatrolNow() {
    return requestJson('/api/router/balance-patrol/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
    });
}

/**
 * 保存余额巡检配置（整块 balancePatrol）。
 * 启用时后端会校验网关自动查询是否全部关掉（含禁用号），没关会回 409 并带 autoOn 名单。
 */
export async function saveBalancePatrolConfig(balancePatrol, revision) {
    const body = { routing: { balancePatrol } };
    if (revision !== undefined && revision !== null) {
        body.revision = revision;
    }
    return requestJson('/api/router/balance-patrol', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

/**
 * 网关自动查询现状（只读）：全部账号（含已禁用号）的 usageQuery 开关与间隔。
 */
export async function fetchBalancePatrolGateway() {
    return requestJson('/api/router/balance-patrol/gateway');
}

/**
 * 一键关闭网关自动查询：批量写 usageQuery.enabled=false（含已禁用号），写后回读核对。
 */
export async function disableGatewayAutoQuery() {
    return requestJson('/api/router/balance-patrol/gateway/off', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
    });
}

/**
 * 补签开关读数（只读）：签到条目的 retryTime，有值 = 网关补签轮开着。
 * 后端 30 秒缓存，手动刷新传 true 跳缓存。
 *
 * @param {boolean} force 是否跳过后端缓存
 */
export async function fetchGatewayCheckinSwitch(force = false) {
    // 跳缓存走 POST（2026-12-07）：GET 的 force=1 可被跨站 <img> 触发，
    // 会真打网关库 / 网关 API；写请求受 CSRF 同源校验
    if (force) {
        return requestJson('/api/router/makeup/gateway/refresh', { method: 'POST' });
    }
    return requestJson('/api/router/makeup/gateway');
}

/**
 * 保留积分状态：配置 + 今天各渠道的取值计划 + 账号数 / 余额范围 / 预计跳过数 + 逐号结果。
 */
export async function fetchReserveStatus() {
    return requestJson('/api/router/reserve/status');
}

/**
 * 手动轮换：force=false 只在今天还没跑时开跑；force=true 重跑今天（取值按日期固定，幂等）。
 * 后端开跑后立刻返回，实际写入在后台逐号跑，页面轮询状态看结果。
 */
export async function runReserveRotate(force = false) {
    return requestJson('/api/router/reserve/rotate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: force === true })
    });
}

/**
 * 保存保留积分配置（整块 gatewayReserve）：与运行参数同一套保存路径，
 * revision 对不上时后端返回 409。
 */
export async function saveReserveConfig(gatewayReserve, revision) {
    const body = { routing: { gatewayReserve } };
    if (revision !== undefined && revision !== null) {
        body.revision = revision;
    }
    return requestJson('/api/router/reserve/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

/**
 * 还原网关阈值：逐号把保留积分写进网关账号的余额跳过组移除，账号回到网关自己的缺省
 * （缺省含余额跳过的渠道补一条与缺省等价的显式规则）。
 * 只在停用状态下允许（开着的话下一轮轮换会立刻写回）。后端逐号串行、写后回读核对，
 * 单号失败不影响其余（返回 items 里逐号给原因）。
 */
export async function resetReserveThresholds() {
    return requestJson('/api/router/reserve/reset', { method: 'POST' });
}

/**
 * 补回网关缺省余额规则：给缺省被写空的账号补回「余额 < 1 → 跳过」。
 * dryRun 默认 true（只出清单不写网关）；providers 可选，只处理这些渠道。
 */
export async function restoreReserveDefaults({ dryRun = true, providers = null } = {}) {
    const body = { dryRun: dryRun === true };
    if (Array.isArray(providers) && providers.length > 0) {
        body.providers = providers;
    }
    return requestJson('/api/router/reserve/restore-defaults', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

/**
 * 更新日志：版本清单 + 当前版本号 + 格式问题清单（后端只读解析仓库根 CHANGELOG.md）。
 */
export async function fetchIterLog() {
    return requestJson('/api/router/iterlog');
}

/** 轻量版本号：顶栏轮询「有新版本」用。 */
export async function fetchIterVersion() {
    return requestJson('/api/router/iterlog/version');
}

/**
 * 上游更新检测：behind=true 表示上游有新代码还没拉取，
 * 需要 git pull → 重新构建前端 → 重启 Router。
 */
export async function fetchUpdateCheck() {
    return requestJson('/api/router/update-check');
}

/**
 * 网关版本：当前版本 / 最新版本 / 是否有更新 / 网关上次检查时间 / 下载页。
 * 数据来自网关自己的 GET /api/update/status，后端只读缓存。
 */
export async function fetchGatewayUpdate() {
    return requestJson('/api/router/gateway-update');
}

/**
 * 接入层（三块业务里的「接入」）：两块接入的开关、连接参数（密钥只回掩码）、健康与规模读数。
 * agent2api = 多渠道反代网关；zcode2api = 单渠道反代（额度口径与网关那套分开）。
 */
export async function fetchAccess() {
    return requestJson('/api/router/access');
}

/**
 * 改接入开关：只提交 { access: { agent2api: { enabled } } } 这样的补丁，
 * 后端与内存合并后写 routing.access（routingStore 唯一真源），成功后立即生效。
 */
export async function saveAccess(patch, revision) {
    return requestJson('/api/router/access', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ access: patch, revision })
    });
}

/**
 * 改某家接入的模型启用名单：只提交模型 id 数组（名单里的启用、名单外标停用、留空 = 全启用），
 * 后端只改 `routing.access.<id>.params.models`，不碰地址 / 密钥类参数。
 *
 * @param {string} accessId 接入 id
 * @param {string[]} models 启用名单
 * @param {number|null} revision 配置版本（乐观锁）
 */
export async function saveAccessModels(accessId, models, revision) {
    return requestJson('/api/router/access/models', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ access: accessId, models, revision })
    });
}

/**
 * zcode2api 账号池与按模型额度（只读它自己的库）。
 * 注意口径：这里的 remaining 是「上游账号还剩多少」，不是网关 key 的配额。
 */
export async function fetchZcode2apiPool() {
    return requestJson('/api/router/access/zcode2api');
}

/**
 * 各接入的渠道清单：[{ id（复合键）, accessId, channelId, label, accessLabel, familyKey }]。
 * 渠道标签按复合键存 —— 两家接入可能有同名渠道（agent2api::zcode 与 zcode2api::zcode），
 * 按裸渠道 id 存标签会串台。
 */
export async function fetchAccessChannels() {
    return requestJson('/api/router/access/channels');
}

/**
 * 渠道排序表：[{ provider（复合键或裸 id）, requests, tokens, sortNo }]。
 * 所有接入的渠道先后都认这份 sort_no（Agent2API 与 zcode2api 各出自己的账，合成一张表）。
 */
export async function fetchChannelOrder() {
    return requestJson('/api/router/channel-order');
}

/**
 * 路由中心总览（跨接入）：各接入的规模 / 健康 / 运行态 + 每接入今日调用（各读各的账）+ 跨接入渠道概览。
 */
export async function fetchRouterOverview() {
    return requestJson('/api/router/overview-router');
}

/**
 * 运行监控读数：今日请求 / 成功率 / token、近 60 分钟分钟桶、今日按小时桶、换号汇总。
 * 只读 Router 自己的流水文件，30 秒缓存。
 */
export async function fetchMonitor() {
    return requestJson('/api/router/monitor');
}

/**
 * 实测指标明细（只读）：每条「渠道 × 模型」的首字、成功率与失败分级（近半衰期窗口）。
 * 数据来自 Router 自己的实测，运行监控页「实测健康分」卡用。
 */
export async function fetchMetrics() {
    return requestJson('/api/router/metrics');
}

/**
 * zcode2api 接入总览读数：它自己那本账的小账 + 按模型额度 + 同步状态（没有计价，不出成本）。
 */
export async function fetchZcode2apiBrief() {
    return requestJson('/api/router/access/zcode2api/brief');
}

/**
 * Router 自动停用名单（只读）：条目级熔断升级到第 2 级后写进来的「渠道 × 模型」+ 正在观察的熔断计数。
 * 只停 Router 自己的选路，不动网关的模型启停。
 */
export async function fetchModelDisable() {
    return requestJson('/api/router/model-disable');
}

/**
 * 人工恢复一个被自动停用的条目（管理台按钮）。
 *
 * @param {string} provider 复合渠道键（接入id::渠道id）
 * @param {string} model 上游模型 id
 */
export async function restoreModelDisable(provider, model) {
    return requestJson('/api/router/model-disable/restore', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, model })
    });
}

/**
 * 同步与维护配置：GET 全部可改项（后端按 groups 顺序 + 每项类型 / 范围 / 默认值 / 当前值）。
 * 这些参数原本只能改 config.json 重启，现在存库、保存即生效（标「需重启」的除外）。
 */
export async function appConfig() {
    return requestJson('/api/router/app-config');
}

/**
 * 保存单项配置：body={key,value}。
 * 返回 { ok, key, value, applyMode }；applyMode 为 hot / next-run / restart。
 *
 * @param {string} key 配置键（点路径，如 sync.accountsIntervalSec）
 * @param {*} value 按类型给值：数字 / 布尔 / 字符串 / 数组
 */
export async function appConfigSave(key, value) {
    return requestJson('/api/router/app-config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value })
    });
}

/**
 * 把单项配置恢复默认：body={key}，后端删掉库里的覆盖值。
 * 返回 { ok, key, value }，value 是恢复后的生效值。
 *
 * @param {string} key 配置键（点路径）
 */
export async function appConfigReset(key) {
    return requestJson('/api/router/app-config/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key })
    });
}

/**
 * 余额区间限制状态：配置 + 逐号迟滞状态（攒分中 / 放量中）+ 网关实时限制器来源参数（sourceOptions）。
 *
 * 接入维度：缺省 agent2api（网关那条线）；别的接入传接入 id，
 * 渠道清单与账号行都按接入过滤（同名渠道各看各的）。
 *
 * @param {string} [accessId] 接入 id
 */
export async function fetchBalanceRange(accessId) {
    const access = String(accessId ?? '').trim();
    const query = access ? `?access=${encodeURIComponent(access)}` : '';
    return requestJson(`/api/router/balance-range${query}`);
}

/**
 * 保存余额区间限制配置（整块 balanceRange）：走 routingStore 全量重写 + 版本锁。
 * 只更新 Router 侧选路判定，不自动改网关 limiterGroups（需要写网关时手动调 calibrate）。
 *
 * @param {object} balanceRange 区间限制配置
 * @param {string|number|null} [revision] 配置版本（乐观锁）
 * @param {string} [accessId] 接入 id（缺省 agent2api）
 */
export async function saveBalanceRangeConfig(balanceRange, revision, accessId) {
    const body = { routing: { balanceRange } };
    if (revision !== undefined && revision !== null) {
        body.revision = revision;
    }
    const access = String(accessId ?? '').trim();
    if (access) {
        body.access = access;
    }
    return requestJson('/api/router/balance-range', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

/**
 * 手动同步 floor 到网关限制器（用户点按钮这一次才写：只改匹配来源的余额跳过组 threshold，不改来源 id）。
 * 系统绝不定时调用；只有 Agent2API 有网关限制器可写，别的接入后端回 409。
 *
 * @param {string} [accessId] 接入 id（缺省 agent2api）
 */
export async function calibrateBalanceRange(accessId) {
    const body = {};
    const access = String(accessId ?? '').trim();
    if (access) {
        body.access = access;
    }
    return requestJson('/api/router/balance-range/calibrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

/**
 * 还原网关阈值：把本功能写进网关账号的余额跳过组恢复成原值。
 * families 省略 = 全部；只还原当前值仍等于本功能最后写入值的账号。
 *
 * @param {string[]} [families] 只还原这些渠道族
 * @param {string} [accessId] 接入 id（缺省 agent2api）
 */
export async function restoreBalanceRange(families, accessId) {
    const body = {};
    if (Array.isArray(families)) {
        body.families = families;
    }
    const access = String(accessId ?? '').trim();
    if (access) {
        body.access = access;
    }
    return requestJson('/api/router/balance-range/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}
