import { DEFAULTS } from './config.js';
import { createDb } from './db.js';
import { normalizeGatewayReserve } from './gatewayReserve.js';
import { normalizeBalanceRange } from './balanceRange.js';
import { normalizeDailyCallLimit } from './dailyCallLimit.js';
import { normalizeAccess } from './access.js';
import { normalizeModelId } from '../../shared/modelMeta.js';
import { normalizeTierList } from '../../shared/channelTier.js';

/**
 * 路由配置的 MySQL 存储（唯一真源）。
 *
 * 表结构：
 * - router_setting：标量参数，一键一行（加参数不用改表）
 * - router_tier：请求规格表，sort_no 决定顺序
 * - router_model_tier：每个模型的人工指定
 * - router_meta：revision 乐观锁 + 最后保存时间
 *
 * 首次启动（router_meta 没有记录）用 config.json/默认值灌种子；
 * 之后读写都走数据库，config.json 只保留监听、网关、数据库连接等启动引导项。
 *
 * 另管一张任务失败台账（router_task_fail）：写入 / 查询的 SQL 口径收在下面三个
 * 纯函数里（buildTaskFailInsert / buildRecentTaskFailsQuery / taskFailRowOf），
 * 测试直接验口径，不用连库。
 */

/**
 * 任务失败台账的 SQL 口径（纯函数，导出给测试）。
 *
 * 写入：task 截 64、message 截 1000（与列宽一致，超长会让整条 INSERT 失败）；
 * access_id 缺省存 NULL —— 只有历史行才该是 NULL，新写入一律带接入。
 *
 * @param {string} task 任务名
 * @param {string} message 失败原因
 * @param {string|null} [accessId] 接入 id
 * @returns {{sql: string, params: Array<string|null>}} 可直接喂 pool.query 的语句与参数
 */
export function buildTaskFailInsert(task, message, accessId = null) {
    let accessValue = null;
    if (accessId !== null && accessId !== undefined) {
        accessValue = String(accessId).slice(0, 32);
    }
    return {
        sql: 'INSERT INTO router_task_fail (task, access_id, message, at) VALUES (?, ?, ?, NOW())',
        params: [String(task ?? '').slice(0, 64), accessValue, String(message ?? '').slice(0, 1000)]
    };
}

/**
 * 最近失败记录的查询口径（纯函数，导出给测试）。
 *
 * 过滤规则（见 recentTaskFails 的注释）：不给接入 = 全部；
 * 给 agent2api = 精确 + 历史 NULL（加列前只有 Agent2API 写这张表）；给其它接入 = 只要精确匹配。
 *
 * @param {number} limit 最多几条
 * @param {{accessId?: string}} options 接入过滤
 * @returns {{sql: string, params: Array<string|number>}} 可直接喂 pool.query 的语句与参数
 */
export function buildRecentTaskFailsQuery(limit = 20, { accessId } = {}) {
    const count = Number(limit) || 20;
    const where = [];
    const params = [];
    if (accessId) {
        if (String(accessId) === 'agent2api') {
            // 历史 NULL 行归 Agent2API（只读兜底，不回写库）
            where.push('(access_id = ? OR access_id IS NULL)');
            params.push('agent2api');
        } else {
            where.push('access_id = ?');
            params.push(String(accessId));
        }
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    return {
        sql: `SELECT task, message, access_id AS accessId,
                DATE_FORMAT(at, '%Y-%m-%d %H:%i:%s') AS at
         FROM router_task_fail ${whereSql} ORDER BY id DESC LIMIT ?`,
        params: [...params, count]
    };
}

/**
 * 库行 → 接口行（纯函数，导出给测试）：库里 NULL 的 access_id 对外按 Agent2API 报。
 * 只读兜底：这里绝不回写库（历史行保持 NULL，方便日后区分）。
 *
 * @param {object} row 查询返回的一行
 * @returns {{task: string, message: string, at: string, accessId: string}} 接口行
 */
export function taskFailRowOf(row) {
    let accessId = 'agent2api';
    if (row?.accessId) {
        accessId = String(row.accessId);
    }
    return {
        task: row?.task,
        message: row?.message,
        at: row?.at,
        accessId
    };
}

/**
 * 整块 JSON 参数键：与标量分开存 router_setting 的独立一行（免改表结构）。
 * 读库时按块解析，写库时按块序列化；新增整块配置往这里加。
 */
const JSON_KEYS = ['modelCapability', 'modelAliases', 'checkinMakeup', 'balancePatrol', 'balanceRange', 'dailyCallLimit', 'visionDisabledProviders', 'visionEnabledProviders',
    'toolDisabledProviders', 'toolEnabledProviders', 'contextLimits', 'gatewayReserve', 'access', 'candidateProviders', 'backupProviders', 'reasoningDedupeProviders'];

/**
 * 按族并发上限的下限 / 上限（与全局 maxInFlightPerChannel 同一档）。
 * 0 不是「不限制」而是「一个都不接」，所以下限 1；上限 200 防手滑。
 */
const CHANNEL_LIMIT_MIN = 1;
const CHANNEL_LIMIT_MAX = 200;

/**
 * 按族并发上限的归一化（纯函数，导出给测试）。
 *
 * 形状：`{ 族键: 上限 }`。
 * - 键：小写去空白去重（与名单归一同一口径）；空键丢弃。
 * - 值：必须是整数且在 [1, 200] 内；非法值**整条丢弃**（不留半拉子配置）。
 * - 非对象 / 数组 / null 一律当空表（没配 = 跟随全局）。
 *
 * 为什么键按**族**而不是裸渠道 id：处理中计数按族记（channelState 的 familyKey），
 * 同族两个渠道各配一份的话实际并发 = 各份之和，配置会骗人。
 *
 * @param {unknown} input 族键 → 上限 的对象
 * @returns {Object<string, number>} 归一化后的覆盖表
 */
export function normalizeChannelLimits(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {};
    }
    const result = {};
    for (const [rawKey, rawValue] of Object.entries(input)) {
        const key = String(rawKey ?? '').trim().toLowerCase();
        if (!key || key.length > 64) {
            continue;
        }
        const value = Number(rawValue);
        if (!Number.isFinite(value) || !Number.isInteger(value)) {
            continue;
        }
        if (value < CHANNEL_LIMIT_MIN || value > CHANNEL_LIMIT_MAX) {
            continue;
        }
        result[key] = value;
    }
    return result;
}

/**
 * 标量参数键：routing 里除「单独存表的规格档位 / 模型档位」与上面那些整块 JSON 键之外的全部键。
 * 必须从 JSON_KEYS 派生排除 —— 两边都写会导致同一行被插两次（Duplicate entry）。
 */
const SCALAR_KEYS = Object.keys(DEFAULTS.routing)
    .filter(key => key !== 'tiers' && key !== 'modelTiers' && key !== 'channelLimits' && !JSON_KEYS.includes(key));

/** 补签配置默认值（与 config.js 的 DEFAULTS.routing.checkinMakeup 同源）。 */
const MAKEUP_DEFAULTS = DEFAULTS.routing.checkinMakeup;
/** 余额巡检默认值（与 config.js 的 DEFAULTS.routing.balancePatrol 同源）。 */
const PATROL_DEFAULTS = DEFAULTS.routing.balancePatrol;

/**
 * 对外模型 id 的历史默认值集合（都不是用户亲手填的）：
 * - 含模型版本的初版默认：模型升级换代就过时；
 * - 通用名 Agent2API-pool：2026-12-13 前的过渡默认，后被「按池成员自动拼」取代。
 * 读库时遇到这几个串按「没自定义过」处理，落到 DEFAULTS 里的空串（= 自动拼）；
 * 用户真自定义过的名字不动。
 */
const LEGACY_PUBLIC_MODEL_IDS = new Set([
    'Agent2API-dp4.1flash+glm5.3flash+m3.1flash-pool',
    'Agent2API-pool'
]);

/**
 * 对外模型 id 迁移（纯函数，导出给测试）：历史默认串 → 空串（自动拼），其它值原样返回。
 * 单独抽出来是为了能不起数据库直接验这条规则。
 */
export function migratePublicModelId(value) {
    if (LEGACY_PUBLIC_MODEL_IDS.has(value)) {
        return DEFAULTS.routing.publicModelId;
    }
    return value;
}

/**
 * 数字型参数的硬下限：并发与队列深度不能是 0。
 * 0 不是「不限制」，而是「一个都不接」：冲突发生在 tryAcquire 的 `inFlight >= max`，
 * maxInFlightPerChannel=0 时所有请求都抢不到位置；queueMaxDepthPerChannel=0 时排队直接满。
 * 页面把输入框清空会送 null（已按「没填」回落默认值），这里再兜一次人为填 0 的情况。
 */
const SCALAR_MIN = {
    maxInFlightPerChannel: 1,
    queueMaxDepthPerChannel: 1,
    /** 对外广告规格不能是 0：客户端会照这个值算输入 / 输出上限，0 等于告诉它「什么都发不了」 */
    publicModelMaxInputTokens: 1,
    publicModelMaxOutputTokens: 1
};

/**
 * 高风险数字参数的上限：防手滑把「秒」填成「毫秒」、把比例填成百分数。
 * 超上限夹到上限，不回落默认值——回落会让人以为改动没生效；没列出的键不设上限。
 */
const SCALAR_MAX = {
    maxInFlightPerChannel: 200,
    queueMaxDepthPerChannel: 1000,
    queueTimeoutSec: 3600,
    proxyAttempts: 20,
    switchLockSec: 86400,
    accountCooldownSec: 86400,
    accountHardBlockSec: 604800,
    channelBackoffSec: 86400,
    slowFirstByteSec: 600,
    /** 重试预算占比是 0~1 的小数：填 5 等于关掉预算，必须夹住 */
    retryBudgetRatio: 1,
    retryBudgetWindowSec: 86400,
    taskFailKeepDays: 3650,
    switchLogKeep: 5000,
    requestLogKeep: 5000,
    poolDeadMemberThreshold: 100,
    /** 对外广告规格上限：防手滑把「万」填成「亿」把客户端吓跑（真实模型远到不了 10M / 1M） */
    publicModelMaxInputTokens: 10000000,
    publicModelMaxOutputTokens: 1000000
};

/** 允许的溢出策略：其他值一律回落到 queue。 */
const OVERFLOW_POLICIES = new Set(['queue', 'reject']);

/** 允许的成本模式：其他值一律回落到 off（不参与成本比较）。 */
const COST_MODES = new Set(['off', 'tiebreak', 'prefer']);

/** 允许的渠道优先顺序：其他值一律回落到 capAsc（小能力模型所在渠道先试）。 */
const CHANNEL_PRIORITY_MODES = new Set(['capAsc', 'capDesc']);

/** 允许的选号策略：cursor = 游标轮换（现状），expiry = 到期优先；其他值回落到 cursor。 */
const ACCOUNT_PICK_MODES = new Set(['cursor', 'expiry']);

/**
 * 允许的锁号作用域：
 * - account：只锁被拒的那一个号（默认）；
 * - channelEgress：锁「同渠道 + 同出口」下的全部号。
 * 其他值一律回落到 account（保守：宁可少锁，不要误伤同渠道别的出口）。
 */
const LOCK_SCOPES = new Set(['account', 'channelEgress']);

/** 规格数量上限：防止页面误加出几百条。 */
const MAX_TIERS = 20;

/** 深拷贝：避免调用方改到默认值或库里的返回对象。 */
function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

/**
 * 配置值读取：mysql2 对 JSON 列已经解析成 JS 值（字符串标量就是普通字符串），
 * 只有拿到「JSON 文本」（对象 / 数组 / 带引号的字符串）时才需要再解一层。
 *
 * 不能见字符串就 JSON.parse：自定义的对外模型 id / 名字（如 `my-gateway`）不是合法 JSON，
 * 旧实现解析失败返回 null 被当坏值跳过，配置一重启就回落默认。
 */
export function parseSettingValue(value) {
    if (typeof value !== 'string') {
        return value;
    }
    const text = value.trim();
    if (!text) {
        return value;
    }
    const first = text[0];
    if (first !== '{' && first !== '[' && first !== '"') {
        return value;
    }
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

/** 校验失败：统一抛 VALIDATION，调用方映射成 400。 */
function validationError(message) {
    const error = new Error(message);
    error.code = 'VALIDATION';
    return error;
}

/**
 * 把外部传入的 routing 归一化：只认白名单键、数字转数字、规格做基本校验。
 * 缺的键用默认值补齐，保证写库后读出来的形状稳定。
 */
export function normalizeRouting(input) {
    const source = input && typeof input === 'object' ? input : {};
    const routing = {};

    for (const key of SCALAR_KEYS) {
        const fallback = DEFAULTS.routing[key];
        const value = source[key];
        if (typeof fallback === 'number') {
            // 空值按「没填」处理：回落默认值，绝不能因为 Number(null) === 0 把空框存成 0
            if (value === null || value === undefined || value === '') {
                routing[key] = fallback;
                continue;
            }
            const num = Number(value);
            if (!Number.isFinite(num) || num < 0) {
                routing[key] = fallback;
                continue;
            }
            const floor = SCALAR_MIN[key] ?? 0;
            if (num < floor) {
                routing[key] = floor;
                continue;
            }
            const ceiling = SCALAR_MAX[key];
            if (ceiling !== undefined && num > ceiling) {
                routing[key] = ceiling;
                continue;
            }
            routing[key] = num;
        } else if (typeof fallback === 'boolean') {
            // 布尔型只收布尔：false 也是有效值（「实测健康分参与排序」必须能关掉）
            routing[key] = typeof value === 'boolean' ? value : fallback;
        } else {
            routing[key] = typeof value === 'string' && value ? value : fallback;
        }
    }

    // 溢出策略只允许 queue / reject，别的一律当 queue
    if (OVERFLOW_POLICIES.has(source.overflowPolicy)) {
        routing.overflowPolicy = source.overflowPolicy;
    } else {
        routing.overflowPolicy = 'queue';
    }

    // 成本模式只允许 off / tiebreak / prefer，别的一律当 off
    if (COST_MODES.has(source.costMode)) {
        routing.costMode = source.costMode;
    } else {
        routing.costMode = 'off';
    }

    // 渠道优先顺序只允许 capAsc / capDesc，别的一律当 capAsc
    if (CHANNEL_PRIORITY_MODES.has(source.channelPriorityMode)) {
        routing.channelPriorityMode = source.channelPriorityMode;
    } else {
        routing.channelPriorityMode = 'capAsc';
    }

    // 选号策略只允许 cursor / expiry，别的一律当 cursor（保持现状）
    if (ACCOUNT_PICK_MODES.has(source.accountPickMode)) {
        routing.accountPickMode = source.accountPickMode;
    } else {
        routing.accountPickMode = 'cursor';
    }

    // 锁号作用域只允许 account / channelEgress，别的一律当 account（保守：宁可少锁）
    if (LOCK_SCOPES.has(source.lockScope)) {
        routing.lockScope = source.lockScope;
    } else {
        routing.lockScope = 'account';
    }

    // 到期读数新鲜度：0 = 不检查；正数夹在 60 秒 ~ 24 小时，防止页面误填成毫秒或超长
    const freshSec = Number(routing.creditExpiryFreshSec);
    if (Number.isFinite(freshSec) && freshSec > 0) {
        routing.creditExpiryFreshSec = Math.min(Math.max(freshSec, 60), 86400);
    }

    // 规格按上下文升序重排后，人工指定档位号要跟着换：order 记「排序后位置 → 输入位置」
    const tierOrder = [];
    routing.tiers = normalizeTiers(source.tiers, tierOrder);
    routing.modelTiers = normalizeModelTiers(source.modelTiers, routing.tiers.length, tierOrder);
    routing.modelCapability = normalizeModelCapability(source.modelCapability);
    routing.modelAliases = normalizeModelAliases(source.modelAliases);
    routing.checkinMakeup = normalizeCheckinMakeup(source.checkinMakeup);
    routing.balancePatrol = normalizeBalancePatrol(source.balancePatrol);
    routing.visionDisabledProviders = normalizeProviderList(source.visionDisabledProviders);
    routing.visionEnabledProviders = normalizeProviderList(source.visionEnabledProviders);
    routing.toolDisabledProviders = normalizeProviderList(source.toolDisabledProviders);
    routing.toolEnabledProviders = normalizeProviderList(source.toolEnabledProviders);
    routing.contextLimits = normalizeContextLimits(source.contextLimits);
    routing.gatewayReserve = normalizeGatewayReserve(source.gatewayReserve);
    routing.balanceRange = normalizeBalanceRange(source.balanceRange);
    routing.dailyCallLimit = normalizeDailyCallLimit(source.dailyCallLimit);
    routing.access = normalizeAccess(source.access);
    // 按族并发上限覆盖（真源：router_channel_limit 表）：没配 = 空表 = 跟随全局值
    routing.channelLimits = normalizeChannelLimits(source.channelLimits);
    // 候选渠道名单（第二梯队）：渠道族键（小写去空白去重，**保序**）。正常渠道能接时它们不参与；
    // 正常渠道繁忙 / 排队 / 换号锁拿不到时立刻接单。旧键 fallbackProviders 只做读取兼容，
    // 保存后统一写成 candidateProviders。
    let candidateSource = source.candidateProviders;
    if (!Array.isArray(candidateSource)) {
        candidateSource = source.fallbackProviders;
    }
    routing.candidateProviders = normalizeTierList(candidateSource);
    // 备选渠道名单（第三梯队）：候选也接不住时才上场。名单顺序 = 梯队内优先级，靠前先上。
    routing.backupProviders = normalizeTierList(source.backupProviders);
    // 推理参数去重白名单：小写去空白去重，空数组 = 不处理任何渠道
    routing.reasoningDedupeProviders = normalizeTierList(source.reasoningDedupeProviders);

    // 稳定锁续期：补锁目标不能小于触发阈值，否则每次请求都触发补锁、锁永远不缩
    if (routing.switchLockRefreshWithinSec > routing.switchLockRefreshToSec) {
        routing.switchLockRefreshToSec = routing.switchLockRefreshWithinSec;
    }
    return routing;
}

/**
 * 补签配置校验：跨渠道间隔 0–600 秒、同渠道间隔 60–43200 秒（1 分钟–12 小时，
 * 页面按分钟输入）；重试次数 0–5、重试间隔 1–120 分钟。非法值一律回落默认，保证调度器拿到的形状稳定。
 *
 * 开始时刻不在这里：它由网关签到窗口现算（主轮最晚结束 + 30 分钟），不落配置。
 * 早间预热轮（boot）只存开关、起点与提前量；截止时刻同样现算不落配置。
 */
export function normalizeCheckinMakeup(input) {
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const enabled = typeof source.enabled === 'boolean' ? source.enabled : MAKEUP_DEFAULTS.enabled;

    /** 一对秒数区间：非法回落默认，两端夹进各自的允许范围，写反了就对调。 */
    function range(minKey, maxKey, low, high) {
        const rawMin = Number(source[minKey]);
        const rawMax = Number(source[maxKey]);
        let min = Number.isFinite(rawMin) ? Math.round(rawMin) : MAKEUP_DEFAULTS[minKey];
        let max = Number.isFinite(rawMax) ? Math.round(rawMax) : MAKEUP_DEFAULTS[maxKey];
        min = Math.min(high, Math.max(low, min));
        max = Math.min(high, Math.max(low, max));
        if (min > max) {
            const swapped = min;
            min = max;
            max = swapped;
        }
        return { min, max };
    }

    const gap = range('gapSecMin', 'gapSecMax', 0, 600);
    const sameChannel = range('sameChannelGapMinSec', 'sameChannelGapMaxSec', 60, 43200);
    const rawAttempts = Number(source.maxAttempts);
    const maxAttempts = Number.isFinite(rawAttempts)
        ? Math.min(5, Math.max(0, Math.round(rawAttempts)))
        : MAKEUP_DEFAULTS.maxAttempts;
    const rawRetryGap = Number(source.retryGapMin);
    const retryGapMin = Number.isFinite(rawRetryGap)
        ? Math.min(120, Math.max(1, Math.round(rawRetryGap)))
        : MAKEUP_DEFAULTS.retryGapMin;

    // 签到主轮（沿用 boot 键）：开关 + 起点（HH:MM）。复检时刻现算，不在这里存。
    const bootSource = source.boot && typeof source.boot === 'object' && !Array.isArray(source.boot)
        ? source.boot
        : {};
    const bootStartText = String(bootSource.startTime ?? '').trim();

    // 不参与签到的渠道名单：缺这一项的旧库用默认值补上；
    // 显式给了数组就按给的来（空数组 = 全部渠道都参与签到，不回填默认）。
    const skipProviders = Array.isArray(source.skipProviders)
        ? normalizeProviderList(source.skipProviders)
        : [...MAKEUP_DEFAULTS.skipProviders];

    return {
        enabled,
        gapSecMin: gap.min,
        gapSecMax: gap.max,
        sameChannelGapMinSec: sameChannel.min,
        sameChannelGapMaxSec: sameChannel.max,
        maxAttempts,
        retryGapMin,
        skipProviders,
        boot: {
            enabled: typeof bootSource.enabled === 'boolean' ? bootSource.enabled : MAKEUP_DEFAULTS.boot.enabled,
            startTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(bootStartText) ? bootStartText : MAKEUP_DEFAULTS.boot.startTime
        }
    };
}

/**
 * 余额巡检配置校验：
 * - 三组区间（默认轮转 / 活跃号 / 全局 gap）都收 [min,max]（单值也认，收成 [v,v]），
 *   夹到允许范围、写反了对调；
 * - timeoutSec 夹 10–300 秒；
 * - providerRanges 按渠道族键收（active = 该渠道活跃号间隔，idle = 默认轮转间隔，
 *   skip = true 表示这个分组不查余额），至少给一项；非法条目直接丢弃（最多 200 条）。
 * 非法值一律回落默认，保证调度器拿到的形状稳定。
 */
export function normalizeBalancePatrol(input) {
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const D = PATROL_DEFAULTS;
    const enabled = typeof source.enabled === 'boolean' ? source.enabled : D.enabled;

    /**
     * 一对秒数区间：单值收成 [v,v]；非数字 / 缺省回落默认；夹到 [low, high]，写反了对调。
     */
    function range(value, fallback, low, high) {
        let a;
        let b;
        if (Array.isArray(value) && value.length >= 2) {
            a = Number(value[0]);
            b = Number(value[1]);
        } else if (Number.isFinite(Number(value))) {
            a = Number(value);
            b = Number(value);
        } else {
            a = fallback[0];
            b = fallback[1];
        }
        if (!Number.isFinite(a) || !Number.isFinite(b)) {
            a = fallback[0];
            b = fallback[1];
        }
        a = Math.min(high, Math.max(low, Math.round(a)));
        b = Math.min(high, Math.max(low, Math.round(b)));
        if (a > b) {
            const swapped = a;
            a = b;
            b = swapped;
        }
        return [a, b];
    }

    const rawTimeout = Number(source.timeoutSec);
    const timeoutSec = Number.isFinite(rawTimeout)
        ? Math.min(300, Math.max(10, Math.round(rawTimeout)))
        : D.timeoutSec;

    const providerRanges = {};
    if (source.providerRanges && typeof source.providerRanges === 'object' && !Array.isArray(source.providerRanges)) {
        for (const [rawKey, rawVal] of Object.entries(source.providerRanges)) {
            const key = String(rawKey ?? '').trim().toLowerCase();
            if (!key || key.length > 64) {
                continue;
            }
            if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) {
                continue;
            }
            const item = {};
            if (rawVal.active !== undefined) {
                item.active = range(rawVal.active, D.activeRangeSec, 10, 3600);
            }
            if (rawVal.idle !== undefined) {
                item.idle = range(rawVal.idle, D.idleRangeSec, 30, 86400);
            }
            // 不查余额：这个分组不排期、不查询（分组键只跳该分组，渠道族键跳整族）
            if (rawVal.skip === true) {
                item.skip = true;
            }
            if (item.active || item.idle || item.skip) {
                providerRanges[key] = item;
            }
            if (Object.keys(providerRanges).length >= 200) {
                break;
            }
        }
    }

    /**
     * 分组口径只认两个值：'egress'（默认，渠道族 + 出口代理）与 'family'（只按渠道族）。
     * 其它（拼错 / 空 / 旧库没有这个键）一律回落到 `DEFAULTS.routing.balancePatrol.groupBy`。
     */
    let groupBy;
    if (source.groupBy === 'egress' || source.groupBy === 'family') {
        groupBy = source.groupBy;
    } else if (D.groupBy === 'family') {
        groupBy = 'family';
    } else {
        groupBy = 'egress';
    }

    return {
        enabled,
        groupBy,
        idleRangeSec: range(source.idleRangeSec, D.idleRangeSec, 30, 86400),
        activeRangeSec: range(source.activeRangeSec, D.activeRangeSec, 10, 3600),
        gapRangeSec: range(source.gapRangeSec, D.gapRangeSec, 0, 600),
        timeoutSec,
        providerRanges
    };
}

/**
 * 模型评分校验：键 = 归一化模型 id / 知识库条目键 / 家族前缀（非空 ≤64 字符），值 0–100。
 * 非法条目直接丢弃；最多 500 条，防止误灌把配置表撑爆。
 */
function normalizeModelCapability(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {};
    }
    const result = {};
    for (const [key, value] of Object.entries(input)) {
        const name = String(key ?? '').trim();
        const score = Number(value);
        if (!name || name.length > 64 || !Number.isFinite(score) || score < 0 || score > 100) {
            continue;
        }
        result[name] = Math.round(score * 10) / 10;
        if (Object.keys(result).length >= 500) {
            break;
        }
    }
    return result;
}

/**
 * 模型归类映射校验：键 = 「provider|归一化模型 id」（同 modelTiers 形状，用途是归类不是档位），
 * provider 写 * = 通配所有渠道（解析见 shared/modelMeta.js resolveModelGroup，精确条优先于通配条），
 * 值 = 归属行键（≤120 字符，服务端再归一化一遍不信任前端）。
 * 缺「|」/ 空键值 / 超长的直接丢弃；最多 500 条。
 */
function normalizeModelAliases(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {};
    }
    const result = {};
    for (const [key, value] of Object.entries(input)) {
        if (String(key ?? '').length > 140 || String(value ?? '').length > 120) {
            continue;
        }
        const separator = key.indexOf('|');
        if (separator <= 0 || separator === key.length - 1) {
            continue;
        }
        const provider = key.slice(0, separator).trim().toLowerCase();
        const model = normalizeModelId(key.slice(separator + 1));
        const target = normalizeModelId(value);
        if (!provider || !model || !target) {
            continue;
        }
        result[`${provider}|${model}`] = target;
        if (Object.keys(result).length >= 500) {
            break;
        }
    }
    return result;
}

/**
 * 人工渠道名单校验（视觉有 / 无）：provider id 数组，去空 / 去重 / 超长丢弃，最多 200 条。
 * 只校验形状：渠道是否存在于目录由页面提示，配置本身不因目录暂时没同步到就丢弃。
 */
function normalizeProviderList(input) {
    if (!Array.isArray(input)) {
        return [];
    }
    const result = [];
    for (const raw of input) {
        const provider = typeof raw === 'string' ? raw.trim() : '';
        if (!provider || provider.length > 128) {
            continue;
        }
        if (!result.includes(provider)) {
            result.push(provider);
        }
        if (result.length >= 200) {
            break;
        }
    }
    return result;
}

/**
 * 人工上下文上限校验：键 = 「provider|model」，值 = 正整数 token（≤1 亿），最多 500 条。
 * 空值 / 非法键 / 非法数值一律丢弃（丢弃 = 跟随目录声明）。
 */
function normalizeContextLimits(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {};
    }
    const result = {};
    for (const [key, value] of Object.entries(input)) {
        const text = String(key ?? '');
        const separator = text.indexOf('|');
        if (separator <= 0 || separator === text.length - 1 || text.length > 200) {
            continue;
        }
        const provider = text.slice(0, separator).trim();
        const model = text.slice(separator + 1).trim();
        const tokens = Number(value);
        if (!provider || !model || !Number.isFinite(tokens) || tokens <= 0 || tokens > 100000000) {
            continue;
        }
        result[`${provider}|${model}`] = Math.round(tokens);
        if (Object.keys(result).length >= 500) {
            break;
        }
    }
    return result;
}

/**
 * 规格表校验：至少一条、每条上下文/输出大于 0、输出不超过上下文、id 唯一、数量有上限。
 * 返回按上下文窗口升序排好的数组（数组下标 +1 就是规格序号）；顺序就是尝试顺序，
 * 乱序会让小请求先撞大档，所以填乱了也在这里收回升序。
 *
 * @param {Array} input 外部传入的规格数组
 * @param {number[]} [orderOut] 可选：排序后依次写入「输出位置 → 输入位置」的下标映射，
 *                              供 modelTiers 把旧档位号换算成排序后的新档位号
 */
function normalizeTiers(input, orderOut) {
    const list = Array.isArray(input) ? input : DEFAULTS.routing.tiers;
    if (list.length === 0) {
        throw validationError('至少要保留一条规格');
    }
    if (list.length > MAX_TIERS) {
        throw validationError(`规格最多 ${MAX_TIERS} 条`);
    }

    // 第一遍：数值校验 + 文字清洗（id 暂不补，排序后按下标统一补，保证 id 与序号对齐）
    const checked = list.map((tier, index) => {
        const context = Number(tier?.context);
        const output = Number(tier?.output);
        if (!Number.isFinite(context) || context <= 0) {
            throw validationError(`第 ${index + 1} 条规格的「上下文窗口」必须大于 0`);
        }
        if (!Number.isFinite(output) || output <= 0) {
            throw validationError(`第 ${index + 1} 条规格的「最大输出 Token」必须大于 0`);
        }
        if (output > context) {
            throw validationError(`第 ${index + 1} 条规格的「最大输出 Token」不能超过「上下文窗口」`);
        }
        const label = String(tier?.label ?? '').trim();
        const enter = String(tier?.enter ?? '').trim();
        // 编码防护：外部请求若用错编码，中文会被解成替换字符；宁可拒收也别写进库
        if (label.includes('\uFFFD') || enter.includes('\uFFFD')) {
            throw validationError(`第 ${index + 1} 条规格的文字编码不对，请重新输入`);
        }
        return {
            rawId: typeof tier?.id === 'string' ? tier.id.trim() : '',
            label,
            context: Math.round(context),
            output: Math.round(output),
            enter: enter.slice(0, 500),
            sourceIndex: index
        };
    });

    // 按上下文窗口升序（稳定排序：窗口相同的保持输入先后）
    checked.sort((left, right) => left.context - right.context);

    // 第二遍：按排好的顺序补 id 与默认标签
    const usedIds = new Set();
    return checked.map((tier, index) => {
        let id = tier.rawId;
        if (!id || usedIds.has(id)) {
            id = `t${index + 1}`;
        }
        // 自动补的 id 也可能撞（前段已有 t3、本条又空 id）：递增后缀直到不重，防主键冲突
        let suffix = index + 1;
        while (usedIds.has(id)) {
            suffix += 1;
            id = `t${suffix}`;
        }
        usedIds.add(id);
        if (Array.isArray(orderOut)) {
            orderOut.push(tier.sourceIndex);
        }
        return {
            id,
            label: tier.label.slice(0, 64) || `第${index + 1}条规格`,
            context: tier.context,
            output: tier.output,
            enter: tier.enter
        };
    });
}

/**
 * 人工指定校验：键必须是「provider|model」，规格号在 1..规格总数之间。
 * 0 或越界的条目直接丢弃（等价于回到自动选择）。
 *
 * @param {object} input 键 = provider|model，值 = 规格号（1 起）
 * @param {number} tierCount 规格总数
 * @param {number[]} [tierOrder] 规格重排映射：新位置 → 输入位置（0 起）；
 *                              给了就按它把旧规格号换算成排序后的新规格号
 */
function normalizeModelTiers(input, tierCount, tierOrder) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {};
    }
    const result = {};
    for (const [key, value] of Object.entries(input)) {
        const separator = key.indexOf('|');
        if (separator <= 0 || separator === key.length - 1) {
            continue;
        }
        const tierNo = Number(value);
        if (!Number.isInteger(tierNo) || tierNo < 1 || tierNo > tierCount) {
            continue;
        }
        let mapped = tierNo;
        if (Array.isArray(tierOrder) && tierOrder.length === tierCount) {
            // 旧规格号对应的输入位置，在排序后的数组里找它的新位置
            const sourceIndex = tierNo - 1;
            for (let index = 0; index < tierOrder.length; index += 1) {
                if (tierOrder[index] === sourceIndex) {
                    mapped = index + 1;
                    break;
                }
            }
        }
        result[key] = mapped;
    }
    return result;
}

/**
 * 创建配置存储：init 失败不抛给调用方，交给入口决定是否降级到文件配置。
 */
export function createRoutingStore(config) {
    const db = createDb(config);
    let source = 'file';
    let revision = 0;
    let updatedAt = '';

    /**
     * 全量写三张配置表（settings / tiers / model_tiers），seed 与 save 共用。
     * 只管 INSERT，DELETE 与事务边界由调用方负责（seed 灌空表，save 先 DELETE 再灌）。
     */
    async function writeRoutingTables(conn, routing) {
        for (const key of SCALAR_KEYS) {
            await conn.query(
                'INSERT INTO router_setting (k, v_json, updated_at) VALUES (?, ?, NOW())',
                [key, JSON.stringify(routing[key])]
            );
        }
        for (let index = 0; index < routing.tiers.length; index += 1) {
            const tier = routing.tiers[index];
            await conn.query(
                `INSERT INTO router_tier
                    (id, sort_no, label, context_tokens, output_tokens, enter_text)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [tier.id, index + 1, tier.label, tier.context, tier.output, tier.enter]
            );
        }
        for (const [key, tierNo] of Object.entries(routing.modelTiers)) {
            const separator = key.indexOf('|');
            await conn.query(
                `INSERT INTO router_model_tier (provider, model, tier_no, updated_at)
                 VALUES (?, ?, ?, NOW())`,
                [key.slice(0, separator), key.slice(separator + 1), tierNo]
            );
        }
        // 整块 JSON 参数（模型评分 / 归类映射 / 补签配置）各存 router_setting 一行（免改表结构）
        for (const key of JSON_KEYS) {
            await conn.query(
                'INSERT INTO router_setting (k, v_json, updated_at) VALUES (?, ?, NOW())',
                [key, JSON.stringify(routing[key])]
            );
        }
        // 按族并发上限：存独立表 router_channel_limit（一行一族）
        for (const [channelKey, maxInFlight] of Object.entries(routing.channelLimits ?? {})) {
            await conn.query(
                `INSERT INTO router_channel_limit (channel_key, max_in_flight, updated_at)
                 VALUES (?, ?, NOW())`,
                [channelKey, maxInFlight]
            );
        }
    }

    /** 首次启动灌种子：meta 没有记录时，把当前文件配置原样写进四张表。 */
    async function seed(routing) {
        const conn = await db.pool.getConnection();
        try {
            await conn.beginTransaction();
            await conn.query(
                'INSERT INTO router_meta (id, revision, updated_at) VALUES (1, 1, NOW())'
            );
            await writeRoutingTables(conn, routing);
            await conn.commit();
        } catch (error) {
            await conn.rollback();
            throw error;
        } finally {
            conn.release();
        }
    }

    /** 从库里读全量配置，组装成与 config.routing 相同的形状。 */
    async function load() {
        const [settingRows] = await db.pool.query(
            'SELECT k, v_json FROM router_setting'
        );
        const [tierRows] = await db.pool.query(
            `SELECT id, label, context_tokens, output_tokens, enter_text
             FROM router_tier ORDER BY sort_no ASC`
        );
        const [modelRows] = await db.pool.query(
            'SELECT provider, model, tier_no FROM router_model_tier'
        );
        const [channelLimitRows] = await db.pool.query(
            'SELECT channel_key, max_in_flight FROM router_channel_limit'
        );
        const [metaRows] = await db.pool.query(
            `SELECT revision, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at
             FROM router_meta WHERE id = 1`
        );

        const routing = clone(DEFAULTS.routing);
        for (const row of settingRows) {
            // 整块 JSON 参数（模型评分 / 归类映射 / 补签配置），不在标量白名单里
            if (JSON_KEYS.includes(row.k)) {
                const parsed = parseSettingValue(row.v_json);
                if (parsed !== null) {
                    routing[row.k] = parsed;
                }
                continue;
            }
            if (!SCALAR_KEYS.includes(row.k)) {
                continue;
            }
            const value = parseSettingValue(row.v_json);
            if (value !== null) {
                routing[row.k] = value;
            }
        }
        // 补签配置再归一化一次：库里可能是旧形状 / 手工改过的值
        routing.checkinMakeup = normalizeCheckinMakeup(routing.checkinMakeup);
        // 对外模型 id 旧默认值迁移：老库存的是带模型版本的旧默认串时按「没自定义」处理，
        // 落到新默认通用名（模型升级不用再改）；用户自定义过的名字原样保留。
        routing.publicModelId = migratePublicModelId(routing.publicModelId);
        // 人工无视觉 / 有视觉名单、工具名单、上下文上限同理：老库没有这几行 / 手工改过形状，都收回到稳定形状
        routing.visionDisabledProviders = normalizeProviderList(routing.visionDisabledProviders);
        routing.visionEnabledProviders = normalizeProviderList(routing.visionEnabledProviders);
        routing.toolDisabledProviders = normalizeProviderList(routing.toolDisabledProviders);
        routing.toolEnabledProviders = normalizeProviderList(routing.toolEnabledProviders);
        routing.contextLimits = normalizeContextLimits(routing.contextLimits);
        // 保留积分配置同理：老库没有这行 / 手工改过形状，都收回到稳定形状
        routing.gatewayReserve = normalizeGatewayReserve(routing.gatewayReserve);
        routing.balanceRange = normalizeBalanceRange(routing.balanceRange);
        routing.dailyCallLimit = normalizeDailyCallLimit(routing.dailyCallLimit);
        // 候选渠道旧键迁移：老库只有 fallbackProviders（旧兜底语义），新键缺失时沿用旧名单。
        // 语义已改成「正常渠道繁忙时接的第二梯队」，名单本身不用改；保存后旧键不再写入。
        if (!Array.isArray(routing.candidateProviders) || routing.candidateProviders.length === 0) {
            const legacyRow = settingRows.find(row => row.k === 'fallbackProviders');
            if (legacyRow) {
                const legacyValue = parseSettingValue(legacyRow.v_json);
                if (Array.isArray(legacyValue) && legacyValue.length > 0) {
                    routing.candidateProviders = legacyValue;
                }
            }
        }
        // 候选 / 备选名单保序归一：顺序 = 梯队内优先级，老库可能手工改过形状
        routing.candidateProviders = normalizeTierList(routing.candidateProviders);
        routing.backupProviders = normalizeTierList(routing.backupProviders);

        // 按族并发上限：从独立表拼回 routing.channelLimits（一行一族）
        const channelLimits = {};
        for (const row of channelLimitRows) {
            channelLimits[String(row.channel_key)] = Number(row.max_in_flight);
        }
        routing.channelLimits = normalizeChannelLimits(channelLimits);

        if (tierRows.length > 0) {
            routing.tiers = tierRows.map(row => ({
                id: row.id,
                label: row.label,
                context: Number(row.context_tokens),
                output: Number(row.output_tokens),
                enter: row.enter_text
            }));
        }

        const modelTiers = {};
        for (const row of modelRows) {
            modelTiers[`${row.provider}|${row.model}`] = Number(row.tier_no);
        }
        routing.modelTiers = modelTiers;

        // 出库前整份过一遍归一化：库里是手工改过的（比如把 maxInFlightPerChannel 写成 0
        // —— 0 不是「不限制」，是「一个都接不了」），归一化会把非法值收回默认，
        // 与 save() 写库前的校验同一口径，运行时拿到的形状永远稳定。
        const normalized = normalizeRouting(routing);
        // tiers / modelTiers 从各自的表拼出来，已在上面的表结构校验范围内，归一化后原样保留
        normalized.tiers = normalizeTiers(normalized.tiers);
        normalized.modelTiers = normalizeModelTiers(normalized.modelTiers, normalized.tiers.length);

        return {
            routing: normalized,
            revision: metaRows.length > 0 ? Math.max(0, Math.round(Number(metaRows[0].revision) || 0)) : 0,
            updatedAt: metaRows.length > 0 ? metaRows[0].updated_at : ''
        };
    }

    /**
     * 启动装载：建表 → 首次灌种子 → 读库。
     * 数据库不可用时抛错，入口降级到 config.json/默认值。
     */
    async function init() {
        await db.ensureSchema();
        const [metaRows] = await db.pool.query('SELECT id FROM router_meta WHERE id = 1');
        if (metaRows.length === 0) {
            await seed(normalizeRouting(config.routing));
        }
        const loaded = await load();
        source = 'mysql';
        revision = loaded.revision;
        updatedAt = loaded.updatedAt;
        return loaded.routing;
    }

    /**
     * 数据库恢复后重新读库（页面刷新时调用）：
     * 成功则切回 mysql 真源，失败保持文件模式。
     */
    async function tryReload() {
        try {
            const loaded = await load();
            source = 'mysql';
            revision = loaded.revision;
            updatedAt = loaded.updatedAt;
            return loaded.routing;
        } catch {
            return null;
        }
    }

    /**
     * 保存全量 routing（调用方先与内存里的当前配置合并好再传进来）。
     * expectedRevision 传数字时做乐观锁；对不上抛 REVISION_CONFLICT。
     */
    async function save(inputRouting, expectedRevision) {
        const routing = normalizeRouting(inputRouting);
        const conn = await db.pool.getConnection();
        try {
            await conn.beginTransaction();
            const [metaRows] = await conn.query(
                'SELECT revision FROM router_meta WHERE id = 1 FOR UPDATE'
            );
            const current = metaRows.length > 0 ? Number(metaRows[0].revision) : 0;

            if (expectedRevision !== undefined && expectedRevision !== null
                && Number(expectedRevision) !== current) {
                const conflict = new Error('配置已被别处修改，请刷新后再保存');
                conflict.code = 'REVISION_CONFLICT';
                throw conflict;
            }

            const next = current + 1;
            if (metaRows.length === 0) {
                await conn.query(
                    'INSERT INTO router_meta (id, revision, updated_at) VALUES (1, ?, NOW())',
                    [next]
                );
            } else {
                await conn.query(
                    'UPDATE router_meta SET revision = ?, updated_at = NOW() WHERE id = 1',
                    [next]
                );
            }

            await conn.query('DELETE FROM router_setting');
            await conn.query('DELETE FROM router_tier');
            await conn.query('DELETE FROM router_model_tier');
            await conn.query('DELETE FROM router_channel_limit');
            await writeRoutingTables(conn, routing);

            await conn.commit();
            source = 'mysql';
            revision = next;
            updatedAt = new Date().toLocaleString('sv-SE').replace('T', ' ');
            return { routing, revision, updatedAt };
        } catch (error) {
            // rollback 自己也可能失败（连接已断）：吞掉它，别覆盖真正的原始错误，
            // 否则页面看到「回滚失败」而不知道「为什么写不进去」。
            try {
                await conn.rollback();
            } catch {
                // 连接已坏，回滚失败可忽略：事务随连接释放一起丢弃
            }
            if (error.code === 'REVISION_CONFLICT' || error.code === 'VALIDATION') {
                throw error;
            }
            const wrapped = new Error(`数据库写入失败：${error.message}`);
            wrapped.code = 'DB_UNAVAILABLE';
            throw wrapped;
        } finally {
            conn.release();
        }
    }

    /** 探活：设置页/配置接口显示数据库当前是否可达。 */
    async function ping() {
        try {
            await db.pool.query('SELECT 1');
            return true;
        } catch {
            return false;
        }
    }

    /**
     * 定时任务失败落库：一行一个故障事件（同任务同错误连续失败由调用方去重）。
     * 数据库不可用时静默放弃——router.log 里已有记录，别把任务循环带挂。
     *
     * @param {string} task 任务名（截 64 字符）
     * @param {string} message 失败原因（截 1000 字符）
     * @param {string|null} accessId 接入 id；null 存 NULL（只有历史行才该是 NULL）
     */
    async function logTaskFail(task, message, accessId = null) {
        try {
            // SQL 与截断口径收在 buildTaskFailInsert 里，测试直接验它，不用连库
            const { sql, params } = buildTaskFailInsert(task, message, accessId);
            await db.pool.query(sql, params);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * 最近的任务失败记录（设置页「定时任务」区块展示用），新的在前。
     *
     * 过滤口径：
     * - 不给 accessId → 全部接入（含历史 NULL 行）；
     * - 给 agent2api → 精确匹配 + 历史 NULL 行（加列之前只有 Agent2API 写这张表，
     *   NULL 行按 Agent2API 兜底；**只读兜底，不回写库**）；
     * - 给其它接入 → 只要精确匹配，NULL 行不归它。
     *
     * @param {number} limit 最多返回几条
     * @param {{accessId?: string}} options 接入过滤
     * @returns {Promise<Array<{task: string, message: string, at: string, accessId: string}>>}
     */
    async function recentTaskFails(limit = 20, { accessId } = {}) {
        try {
            // WHERE 口径收在 buildRecentTaskFailsQuery 里（纯函数，测试直接验）
            const { sql, params } = buildRecentTaskFailsQuery(limit, { accessId });
            const [rows] = await db.pool.query(sql, params);
            return rows.map(taskFailRowOf);
        } catch {
            return [];
        }
    }

    /**
     * 清理过期的任务失败记录：保留期由 routing.taskFailKeepDays 控制，<=0 视为不清理。
     * 只按时间删，不按条数删——留底是为了查故障，别让一张台账无限长。
     * 数据库不可用时静默放弃（和写失败记录同一口径，不影响任务循环）。
     */
    async function pruneTaskFails(keepDays) {
        const days = Number(keepDays);
        if (!Number.isFinite(days) || days <= 0) {
            return 0;
        }
        try {
            const [rows] = await db.pool.query(
                'SELECT COUNT(*) AS total FROM router_task_fail WHERE at < NOW() - INTERVAL ? DAY',
                [Math.floor(days)]
            );
            const total = Number(rows?.[0]?.total ?? 0);
            if (total === 0) {
                return 0;
            }
            await db.pool.query(
                'DELETE FROM router_task_fail WHERE at < NOW() - INTERVAL ? DAY',
                [Math.floor(days)]
            );
            return total;
        } catch {
            return 0;
        }
    }

    /** 接口展示用的数据库信息（不含密码）。 */
    function info(connected) {
        return {
            host: config.db?.host ?? '127.0.0.1',
            database: config.db?.database ?? 'daily_panel',
            connected: Boolean(connected),
            revision,
            updatedAt
        };
    }

    // pool 一并暴露：更新日志模块借用同一个连接池，避免再建第二个
    return { init, tryReload, save, ping, info, logTaskFail, recentTaskFails, pruneTaskFails, pool: db.pool };
}
