import fs from 'node:fs';
import path from 'node:path';

/**
 * 接入层「Agent2API 同款页面」的只读数据翻译（当前给 Magpie 用）。
 *
 * 目标：Magpie 的「账与签到 / 每日签到 / 每日签到日志 / 余额巡检 / 自动链路」
 * 复用 Agent2API 的同款页面组件，页面所需的形状由这里从接入层快照 /
 * plugin-checkin.json / /v1/magpie/usage 翻译出来。
 *
 * 原则：
 * - 只读：不写 Magpie 配置、不触发 Magpie 查询；
 * - 缺数据写 null，页面显示「—」，不拿 0 冒充；
 * - 纯函数尽量导出，便于单测覆盖。
 */

const BEIJING_TZ = 'Asia/Shanghai';

/** 北京时间的日期键 YYYY-MM-DD（与签到页 / 总览的「今天」同一口径） */
export function beijingDayKey(nowMs = Date.now()) {
    try {
        return new Intl.DateTimeFormat('sv-SE', { timeZone: BEIJING_TZ }).format(new Date(Number(nowMs) || Date.now()));
    } catch {
        return new Date(Number(nowMs) || Date.now()).toISOString().slice(0, 10);
    }
}

/** 时间字符串 / 秒 / 毫秒 → 毫秒；认不出返回 0 */
export function toMillis(value) {
    if (typeof value === 'string') {
        const text = value.trim();
        if (!text) {
            return 0;
        }
        const parsed = Date.parse(text);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        return 0;
    }
    return number < 1e12 ? Math.round(number * 1000) : Math.round(number);
}

function numOf(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
}

/**
 * 读 Magpie 配置目录下 plugin-checkin.json（与 providers.json 同目录）。
 *
 * 读不到 / 解析失败返回空数组，不影响账号读数；provider 过滤按当前渠道清单。
 *
 * @param {object} options
 * @param {string} options.providersFile Magpie providers.json 路径
 * @param {Set<string>|string[]|null} [options.providerIds] 只保留这些渠道（空 = 不过滤）
 * @returns {Array<{provider:string, day:string, at:string, outcome:string, msg:string}>}
 */
export function readPluginCheckin({ providersFile, providerIds = null } = {}) {
    const file = String(providersFile ?? '').trim();
    if (!file) {
        return [];
    }
    const wanted = providerIds instanceof Set
        ? providerIds
        : new Set(Array.isArray(providerIds) ? providerIds.map(item => String(item)) : []);
    try {
        const checkinFile = path.join(path.dirname(file), 'plugin-checkin.json');
        const parsed = JSON.parse(fs.readFileSync(checkinFile, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return [];
        }
        const rows = [];
        for (const [key, value] of Object.entries(parsed)) {
            if (!value || typeof value !== 'object') {
                continue;
            }
            const provider = String(key).split('|')[0] || '';
            if (!provider) {
                continue;
            }
            if (wanted.size > 0 && !wanted.has(provider)) {
                continue;
            }
            rows.push({
                provider,
                day: String(value.day ?? ''),
                at: String(value.at ?? ''),
                outcome: String(value.outcome ?? ''),
                msg: String(value.msg ?? '')
            });
        }
        return rows;
    } catch {
        return [];
    }
}

/**
 * 插件签到结果 → 「账与签到」页 checkin 段（与 overviewBrief.summarizeCheckin 同形）。
 *
 * Magpie 的签到是插件 / provider 级，不是账号级：每个 provider 记 1 条记录，
 * 不按账号数放大（不把一次插件签到说成 N 个号都签了）。
 *
 * @param {Array} rows readPluginCheckin 的行
 * @param {string} today 北京时间今天 YYYY-MM-DD
 */
export function summarizePluginCheckin(rows, today) {
    const list = (Array.isArray(rows) ? rows : []).filter(row => !today || !row.day || row.day === today);
    const providers = [];
    let ok = 0;
    let failed = 0;
    for (const row of list) {
        const isDone = row.outcome === 'done';
        const isFailed = row.outcome === 'failed';
        if (isDone) {
            ok += 1;
        }
        if (isFailed) {
            failed += 1;
        }
        providers.push({
            provider: row.provider,
            accounts: 1,
            ok: isDone ? 1 : 0,
            pending: 0,
            failed: isFailed ? 1 : 0,
            amounts: []
        });
    }
    return {
        today: {
            accounts: list.length,
            ok,
            pending: 0,
            failed,
            gatewayAuto: 0,
            manualApi: ok
        },
        providers
    };
}

/**
 * 插件签到结果 → 签到中心形状（Overview 的 checkinCenter 用）。
 * ineligible 记 skipped（不进应签分母），与 Agent2API「不参与」同口径。
 */
export function buildPluginCheckinCenter(rows, today) {
    const list = (Array.isArray(rows) ? rows : []).filter(row => !today || !row.day || row.day === today);
    let done = 0;
    let eligible = 0;
    const providers = [];
    for (const row of list) {
        const skipped = row.outcome === 'ineligible';
        const isDone = row.outcome === 'done';
        if (!skipped) {
            eligible += 1;
        }
        if (isDone) {
            done += 1;
        }
        providers.push({
            provider: row.provider,
            done: isDone ? 1 : 0,
            total: skipped ? 0 : 1,
            skipped
        });
    }
    return {
        ok: true,
        data: {
            todayDone: done,
            todayEligible: eligible,
            providers
        }
    };
}

/** 用量汇总里的 token 合计：把 input / output / cache 都算进去（与 Agent2API total_tokens 口径对齐） */
function tokensOf(group) {
    return numOf(group?.input) + numOf(group?.output) + numOf(group?.cache_read) + numOf(group?.cache_write);
}

function promptTokensOf(group) {
    return numOf(group?.input) + numOf(group?.cache_read) + numOf(group?.cache_write);
}

/**
 * Magpie `/v1/magpie/usage?period=...` → 总览页 usage 段（与 overviewBrief.summarizeUsage 同形）。
 *
 * @param {object|null} usage Magpie 用量汇总；null = 没读到
 * @param {number} rate 美元兑人民币汇率（routing.usdCny）
 */
export function summarizeMagpieUsage(usage, rate) {
    if (!usage || typeof usage !== 'object') {
        return null;
    }
    const usdRate = Number(rate) > 0 ? Number(rate) : null;
    const toCny = (usd) => {
        if (usd === null || usd === undefined || !Number.isFinite(Number(usd)) || !usdRate) {
            return null;
        }
        return Math.round(Number(usd) * usdRate * 1e6) / 1e6;
    };
    const cost = Number.isFinite(Number(usage.cost)) ? Number(usage.cost) : 0;
    const providers = (Array.isArray(usage.providers) ? usage.providers : []).map(group => {
        const provider = String(group?.id || group?.provider || group?.name || '');
        const groupCost = Number.isFinite(Number(group?.cost)) ? Number(group.cost) : 0;
        return {
            provider,
            requests: numOf(group?.calls),
            costUsd: groupCost,
            costCny: toCny(groupCost),
            totalTokens: tokensOf(group),
            promptTokens: promptTokensOf(group),
            cachedTokens: numOf(group?.cache_read),
            completionTokens: numOf(group?.output)
        };
    }).filter(item => item.provider);
    providers.sort((left, right) => right.requests - left.requests || left.provider.localeCompare(right.provider));
    return {
        today: {
            requests: numOf(usage.calls),
            costUsd: cost,
            costCny: toCny(cost),
            totalTokens: tokensOf(usage),
            promptTokens: promptTokensOf(usage),
            cachedTokens: numOf(usage.cache_read),
            completionTokens: numOf(usage.output)
        },
        providers
    };
}

/**
 * 全量 Magpie 用量 → 总览报表（与 overviewBrief.summarizeDailyReport 同形）。
 * 占比按 token 算；只取前 5 名（页面只亮前 3，其余进悬停）。
 */
export function buildMagpieReport(usage, rate) {
    if (!usage || typeof usage !== 'object') {
        return null;
    }
    const totalTokens = tokensOf(usage);
    const totalRequests = numOf(usage.calls);
    if (totalRequests <= 0 && totalTokens <= 0) {
        return null;
    }
    const usdRate = Number(rate) > 0 ? Number(rate) : null;
    const toCny = (usd) => {
        if (!Number.isFinite(Number(usd)) || !usdRate) {
            return null;
        }
        return Math.round(Number(usd) * usdRate * 1e6) / 1e6;
    };
    const shareOf = (tokens) => (totalTokens > 0
        ? Math.round((Number(tokens) / totalTokens) * 1000) / 10
        : 0);
    const finish = (list) => list
        .filter(item => item.tokens > 0 || item.requests > 0)
        .map(item => ({ ...item, costCny: toCny(item.costUsd), share: shareOf(item.tokens) }))
        .sort((left, right) => right.tokens - left.tokens || right.requests - left.requests)
        .slice(0, 5);
    const providers = (Array.isArray(usage.providers) ? usage.providers : []).map(group => ({
        provider: String(group?.id || group?.provider || group?.name || ''),
        requests: numOf(group?.calls),
        tokens: tokensOf(group),
        costUsd: Number.isFinite(Number(group?.cost)) ? Number(group.cost) : 0
    })).filter(item => item.provider);
    const accounts = (Array.isArray(usage.accounts) ? usage.accounts : []).map(group => {
        const provider = String(group?.provider || '');
        const account = String(group?.account || group?.id || group?.name || '');
        return {
            accountId: `${provider}|${account}`,
            accountName: String(group?.name || account),
            provider,
            requests: numOf(group?.calls),
            tokens: tokensOf(group),
            costUsd: Number.isFinite(Number(group?.cost)) ? Number(group.cost) : 0
        };
    });
    const models = (Array.isArray(usage.models) ? usage.models : []).map(group => ({
        model: String(group?.model || group?.id || group?.name || ''),
        requests: numOf(group?.calls),
        tokens: tokensOf(group),
        costUsd: Number.isFinite(Number(group?.cost)) ? Number(group.cost) : 0,
        aliases: []
    })).filter(item => item.model);
    const series = Array.isArray(usage.series) ? usage.series : [];
    const activeDays = new Set(series
        .filter(point => numOf(point?.calls) > 0)
        .map(point => String(point?.time || '').slice(0, 10))
        .filter(Boolean));
    const since = String(usage.since || '').slice(0, 10) || null;
    return {
        since,
        days: activeDays.size || (totalRequests > 0 ? 1 : 0),
        totalTokens,
        totalRequests,
        totalCostUsd: Math.round(numOf(usage.cost) * 1e6) / 1e6,
        totalCostCny: toCny(numOf(usage.cost)),
        providers: finish(providers),
        accounts: finish(accounts),
        models: finish(models)
    };
}

/** 缓存命中率：拿 7 天汇总的 cache_read / prompt 填「近 7 天」一格，其余窗没有就写「—」 */
export function buildMagpieCacheRates(usageWeek) {
    if (!usageWeek || typeof usageWeek !== 'object') {
        return null;
    }
    const inputTokens = promptTokensOf(usageWeek);
    const hitTokens = numOf(usageWeek.cache_read);
    return {
        last10m: null,
        last1h: null,
        last24h: null,
        last7d: inputTokens > 0 ? { inputTokens, hitTokens, rate: hitTokens / inputTokens } : null
    };
}

/** 用量汇总 → LedgerCard 的 data 形状（today + allTime + providers + ledger 起始日） */
export function buildMagpieLedgerData({ usageToday, usageAll, rate } = {}) {
    const todayView = summarizeMagpieUsage(usageToday, rate);
    const allView = summarizeMagpieUsage(usageAll, rate);
    if (!todayView && !allView) {
        return null;
    }
    const report = buildMagpieReport(usageAll, rate);
    const providers = (allView?.providers ?? []).map(item => ({
        provider: item.provider,
        requests: item.requests,
        tokens: item.totalTokens,
        costCny: item.costCny
    }));
    return {
        rate: Number(rate) > 0 ? Number(rate) : null,
        today: todayView?.today ?? null,
        allTime: allView?.today ?? null,
        providers,
        ledger: {
            days: report?.days ?? 0,
            firstDay: report?.since ?? ''
        }
    };
}

/** 今日签到 status（给「每日签到 / 每日签到日志」页的只读分支用） */
export function buildPluginMakeupStatus({ accessId = 'magpie', rows = [], channelLabels = new Map(), now = Date.now() } = {}) {
    const today = beijingDayKey(now);
    const items = (Array.isArray(rows) ? rows : []).map(row => {
        let status = 'skipped';
        if (row.outcome === 'done') {
            status = 'done';
        } else if (row.outcome === 'failed') {
            status = 'failed';
        }
        return {
            id: row.provider,
            name: channelLabels.get(row.provider) || row.provider,
            provider: row.provider,
            at: toMillis(row.at) || Number(now) || 0,
            status,
            round: 'plugin',
            attempts: 1,
            retryPolicy: '',
            message: row.msg || ''
        };
    });
    const done = items.filter(item => item.status === 'done').length;
    const failed = items.filter(item => item.status === 'failed').length;
    const skipped = items.filter(item => item.status === 'skipped').length;
    return {
        accessId,
        readOnly: true,
        source: 'magpie-plugin-checkin',
        running: false,
        mainRoundEnd: null,
        startTime: null,
        mainRoundStart: null,
        boot: { enabled: false, startTime: '—', endTime: '—', finished: true, started: false },
        makeup: { startTime: null, finished: true, started: false },
        evening: { provider: '', startTime: '', endTime: '', maxAttempts: 0, finished: true, started: false },
        nextRunAt: 0,
        lastError: '',
        today: {
            date: today,
            trigger: 'plugin',
            startedAt: 0,
            finishedAt: 0,
            stopped: false,
            counts: { total: items.length, done, failed, waiting: 0, pending: 0 },
            roundCounts: {
                boot: { total: 0, done: 0, failed: 0, waiting: 0 },
                makeup: { total: 0, done: 0, failed: 0, waiting: 0 },
                evening: { total: 0, done: 0, failed: 0, waiting: 0 },
                manual: { total: items.length, done, failed, waiting: 0 }
            },
            items
        },
        rows: (Array.isArray(rows) ? rows : []).map(row => ({
            ...row,
            providerName: channelLabels.get(row.provider) || row.provider,
            status: row.outcome === 'done' ? 'done' : (row.outcome === 'failed' ? 'failed' : 'skipped')
        })),
        summary: {
            total: items.length,
            done,
            failed,
            skipped
        }
    };
}

/**
 * 余额巡检只读读数（给「余额巡检」页的只读分支用）：
 * 逐号额度窗口 + 上限判定；不驱动 Magpie 查询、不写配置。
 */
export function buildAccessBalanceView({ accessId = 'magpie', state, now = Date.now() } = {}) {
    const channels = Array.isArray(state?.channels) ? state.channels : [];
    const accounts = [];
    for (const channel of channels) {
        for (const account of channel.accounts ?? []) {
            accounts.push({
                id: account.id,
                name: account.name,
                channelId: channel.channelId ?? channel.id,
                providerLabel: channel.label ?? channel.id,
                status: account.status ?? '',
                enabled: account.enabled !== false,
                routable: account.routable === true,
                limited: account.limited === true,
                limitedReason: account.limitedReason ?? '',
                balance: account.balance ?? null,
                usage: account.usage ?? null,
                proxy: account.proxy ?? null,
                capsHit: account.meta?.capsHit === true,
                capsDetail: account.meta?.capsDetail ?? ''
            });
        }
    }
    const summary = state?.summary ?? {};
    return {
        accessId,
        readOnly: true,
        at: Number(now) || Date.now(),
        summary: {
            accounts: accounts.length,
            routable: accounts.filter(item => item.routable).length,
            limited: accounts.filter(item => item.limited).length,
            channels: channels.length
        },
        sourceSummary: summary,
        accounts
    };
}

/** 取某接入任务行（按 accessId 过滤） */
function tasksOfAccess(tasks, accessId) {
    return (Array.isArray(tasks) ? tasks : []).filter(row => row && row.accessId === accessId);
}

/**
 * Magpie 的「自动链路」卡（与 Agent2API AutoChain 页同形）。
 * 零写接入：只说明同步 / 单号定向 / 上限 / 代理 / 失败分级 / 零写边界。
 */
export function buildMagpieAutoRules({ routing = {}, tasks = [], now = Date.now() } = {}) {
    const rows = tasksOfAccess(tasks, 'magpie');
    const syncTask = rows.find(row => row.label === '接入同步') ?? null;
    const lastFromTask = (row) => (row ? {
        at: Number(row.lastAt) || 0,
        ok: row.lastOk === true ? true : (row.lastOk === false ? false : null),
        detail: String(row.lastDetail ?? ''),
        running: row.running === true,
        nextAt: Number(row.nextAt) || 0
    } : null);
    const magpieConfig = routing?.access?.magpie ?? {};
    const params = magpieConfig?.params ?? {};
    const providers = Array.isArray(params.providers) ? params.providers : [];
    const models = Array.isArray(params.models) ? params.models : [];
    const cards = [
        {
            key: 'sync',
            label: '接入同步（只读）',
            icon: 'flow',
            summary: '周期拉取 Magpie 账号 / 模型 / 额度快照，供选路使用',
            enabled: magpieConfig.enabled !== false,
            enabledLabel: '只读同步',
            intervalSec: 30,
            trigger: '开机后首轮立即跑，之后每 30 秒一轮',
            rules: [
                { name: '拉账号', cond: 'GET /v1/magpie/accounts?models=1', action: '取 pin / on / models，作为可选账号清单' },
                { name: '拉模型', cond: 'GET /v1/models + plugin-providers.json', action: '合并全量目录，启用跟 providers.json.models 勾选' },
                { name: '拉额度', cond: 'GET /v1/magpie/quotas', action: 'Credits / Daily pool 窗口折算成余额与到期' }
            ],
            writes: [{ api: '无写操作', note: '只读 Magpie 接口与配置文件，不改任何 Magpie 状态' }],
            params: [
                { label: '开关', value: magpieConfig.enabled === false ? '关' : '开' },
                { label: '网关地址', value: String(params.baseUrl || 'http://127.0.0.1:18794') },
                { label: '启用渠道', value: providers.length > 0 ? providers.join('、') : '（全部）' },
                { label: '模型名单', value: models.length > 0 ? `${models.length} 个` : '跟随 Magpie 勾选' }
            ],
            last: lastFromTask(syncTask)
        },
        {
            key: 'target',
            label: '单号定向（出站）',
            icon: 'flow',
            summary: '选中账号后，用 X-Magpie-Account 头锁到该账号',
            enabled: true,
            enabledLabel: '固定开启',
            intervalSec: 0,
            trigger: '每次转发请求时',
            rules: [
                { name: '选号', cond: 'Router 选路选定活跃号', action: '取该号的 Magpie pin' },
                { name: '定向', cond: '出站请求带 X-Magpie-Account: <pin>', action: 'Magpie 只把请求发给这一个账号' },
                { name: '模型', cond: '模型写成 provider/model', action: '不经 Magpie 自己的账号轮换' }
            ],
            writes: [{ api: '无写操作', note: '仅请求头定向，替代 Agent2API 的 acct-* 单号组' }],
            params: [
                { label: '定向头', value: 'X-Magpie-Account' },
                { label: '单号模型', value: 'provider/model' }
            ],
            last: null
        },
        {
            key: 'limiter',
            label: '用量上限（限制器）',
            icon: 'policy',
            summary: '按 providers.json 的账号窗口上限提前判成不可路由',
            enabled: true,
            enabledLabel: '只读判定',
            intervalSec: 0,
            trigger: '每轮同步与每次选路时',
            rules: [
                { name: '账号上限', cond: 'accountCaps / accountWindowCaps / accountWindowAmounts', action: '任一窗口到上限 → routable=false，不参与选路' },
                { name: '额度读数', cond: 'Credits / Daily pool 窗口', action: '同步展示在账号页与限制器页' }
            ],
            writes: [{ api: '无写操作', note: '上限本身归 Magpie 维护，Router 只读' }],
            params: [
                { label: '上限来源', value: 'providers.json' },
                { label: '判定结果', value: '达到上限的号跳过' }
            ],
            last: null
        },
        {
            key: 'proxy',
            label: '代理 / 出口',
            icon: 'channels',
            summary: '账号代理从 providers.json 只读映射，用于展示与出口锁',
            enabled: true,
            enabledLabel: '只读映射',
            intervalSec: 0,
            trigger: '每轮同步时',
            rules: [
                { name: '账号代理', cond: 'accountProxies[账号 user 小写]', action: '映射成 meta.proxy，账号页展示' },
                { name: '回落代理', cond: '没有账号级代理时取 provider 的 proxy', action: '同口径展示' },
                { name: '出口锁', cond: 'lockScope=channelEgress 时', action: '同出口的号一起锁；实际出站由 Magpie 走代理' }
            ],
            writes: [{ api: '无写操作', note: '不写 providers.json 的代理配置' }],
            params: [
                { label: '代理来源', value: 'providers.json' },
                { label: '出站执行', value: 'Magpie' }
            ],
            last: null
        },
        {
            key: 'failure',
            label: '失败分级',
            icon: 'list',
            summary: 'Magpie 专属失败规则：用量上限 429、raccoon 积分不足 400',
            enabled: true,
            enabledLabel: '规则表',
            intervalSec: 0,
            trigger: '每次上游失败响应时',
            rules: [
                { name: '用量上限', cond: '429 且文案含 usage cap reached', action: '只冷却该号 30 分钟，不退避渠道' },
                { name: '积分不足', cond: '400 且业务码 1000007 / 文案含「积分余额不足」', action: '只冷却该号 30 分钟，本单换号重试' },
                { name: '通用分级', cond: '其它 HTTP 错误', action: '按通用失败分级处理' }
            ],
            writes: [{ api: '无写操作', note: '只写 Router 自己的冷却状态' }],
            params: [
                { label: '规则归属', value: 'access=magpie' },
                { label: '冷却时长', value: '30 分钟（固定策略值）' }
            ],
            last: null
        },
        {
            key: 'write',
            label: '写操作边界',
            icon: 'policy',
            summary: 'Router 对 Magpie 零写操作',
            enabled: true,
            enabledLabel: '零写',
            intervalSec: 0,
            trigger: '始终生效',
            rules: [
                { name: '不写配置', cond: 'providers.json / plugin-auth.json / SQLite', action: '一律只读，不修改' },
                { name: '不调写接口', cond: '账号 / 代理 / 上限 / 模型勾选', action: '全部到 Magpie 自己维护' }
            ],
            writes: [{ api: '无', note: '只读路由层：不改 Magpie 的任何状态' }],
            params: [{ label: '写操作', value: '无' }],
            last: null
        }
    ];
    return {
        at: Number(now) || Date.now(),
        accessId: 'magpie',
        note: '只列 Magpie 接入的自动链路（只读同步 + 单号定向，零写 Magpie）；路由级任务在路由中心看。',
        cards
    };
}
