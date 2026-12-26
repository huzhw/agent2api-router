import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DEFAULTS } from './config.js';
import { beijingClock, parseHm } from './checkinMakeup.js';
import { normalizeBalance } from '../../shared/balanceView.js';
import { withLimiterWriteLock } from './limiterWriteLock.js';

/**
 * 保留积分（网关层）：每天把「余额低于阈值跳过」的限制器阈值换一个值，写回网关账号。
 *
 * ── 为什么做在网关侧 ──────────────────────────────────────────────
 * 余额限制器是网关自己的调度能力：阈值写进去以后，不管请求从 Router 来还是直连网关，
 * 余额不足的号都会被跳过。Router 这边只做「配置 + 每日执行 + 展示」，不参与选路判定，
 * 也不改账号的其它配置（Token 规则、动作、启用状态原样带回）。
 *
 * ── 每天换值的口径 ────────────────────────────────────────────────
 * 每个号每天从渠道配置的 [min, max] 里取一个整数阈值：
 * - 取值按「日期 + 渠道 + 账号」播种，同一天重启不会重算，避免来回跳；
 * - 同渠道内做打散，尽量不让几个号落到同一个数；
 * - 与上一次（跨天）相同的值往后挪一格，保证「每天都不同」；
 * - 写之前先回读账号现有阈值，已经一致就不写（不制造无意义的变更日志）。
 *
 * ── 写入口径 ──────────────────────────────────────────────────────
 * 只改 limiterGroups 里「账号级、余额、小于阈值、跳过」且只有一条条件的那个组的阈值；
 * 其余条件组（Token 周期用量、按模型 / 额度来源的规则）原样保留。账号没有这类规则时补一条
 * skip；账号用的是「余额不足自动禁用」时不动它（自动禁用不自动恢复，不能擅自改阈值）。
 * 写完立刻回读核对，逐号串行、间隔 60ms。
 *
 * 进度落 server/data/gateway-reserve.json（只留当天与上一次的取值），跨天自然覆盖。
 * 只顺着网关公开 HTTP 接口写账号限制器，不写网关库、不碰其它字段。
 *
 * ── 还原与补回 ──────────────────────────────────────────────────
 * 还原网关阈值：移除本功能写进去的余额跳过组，账号回到网关自己的缺省。缺省含余额跳过的渠道
 * 移除后补一条与缺省等价的显式规则（余额 < 1 → 跳过）—— 网关只在记录没有任何显式限制器键时
 * 才推导缺省，写空组会把缺省永久关掉，之后 0 余额的号也照常被派单。
 * 补回网关缺省余额规则：给缺省被写空的账号补回那条规则，支持先预览（dryRun）再写。
 */

/**
 * 保留积分配置默认值：开关默认关，时刻默认 04:10（避开 10 点签到与白天高峰）。
 *
 * 唯一真源在 config.js 的 DEFAULTS.routing.gatewayReserve（页面「保留积分」读的也是它）；
 * 这里只做别名，别再抄一份字面量 —— 两处分叉会让「页面显示默认 04:10、执行却用另一个时刻」。
 */
export const RESERVE_DEFAULTS = DEFAULTS.routing.gatewayReserve;

/** 每个渠道最多配多少行、阈值上限（防手滑填个天文数字把号全跳掉） */
const MAX_PROVIDERS = 200;
const MAX_THRESHOLD = 1000000;
/** 逐号写入的间隔（毫秒）：与单号组写入口径一致，别把网关打满 */
const WRITE_GAP_MS = 60;
/** 调度 tick：每分钟看一次到没到点；index.js「保留积分轮换」任务行的 intervalSec 也从这换算 */
export const TICK_MS = 60 * 1000;
/** 进度文件里最多留多少条逐号结果 */
const MAX_ITEMS = 500;
/** 进度文件（当天一份；跨天由新的一轮覆盖，取值留一份给「每天不同」校正） */
const STATE_FILE = path.join(DATA_DIR, 'gateway-reserve.json');

/** 延时：逐号写入之间的间隔。 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** 阈值归一：非负、有限、最多两位小数。 */
function cleanThreshold(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return null;
    }
    if (number < 0 || number > MAX_THRESHOLD) {
        return null;
    }
    return Math.round(number * 100) / 100;
}

/**
 * 校验 / 归一化保留积分配置。
 *
 * 形状：{ enabled, dailyAt: 'HH:MM', providers: { <provider>: { min, max } } }
 * - min / max 颠倒自动对调；max <= 0 视为「这个渠道不配」，直接丢弃；
 * - 非法渠道名 / 阈值超上限 / 条目过多一律丢弃，保证调度拿到的形状稳定。
 */
export function normalizeGatewayReserve(input) {
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const enabled = source.enabled === true;
    const dailyAt = parseHm(source.dailyAt) === null ? RESERVE_DEFAULTS.dailyAt : String(source.dailyAt).trim();
    const providers = {};
    const rawProviders = source.providers && typeof source.providers === 'object' && !Array.isArray(source.providers)
        ? source.providers
        : {};
    let count = 0;
    for (const [rawKey, rawRule] of Object.entries(rawProviders)) {
        if (count >= MAX_PROVIDERS) {
            break;
        }
        const provider = String(rawKey ?? '').trim();
        if (!provider || provider.length > 128) {
            continue;
        }
        if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
            continue;
        }
        const min = cleanThreshold(rawRule.min);
        const max = cleanThreshold(rawRule.max);
        if (min === null || max === null) {
            continue;
        }
        const low = Math.min(min, max);
        const high = Math.max(min, max);
        if (high <= 0) {
            continue;
        }
        providers[provider] = { min: low, max: high };
        count += 1;
    }
    return { enabled, dailyAt, providers };
}

/**
 * 字符串 → 32 位种子（FNV-1a）：同一串文本每次都得到同一个数，用来做「每天固定」的取值。
 */
export function hashSeed(text) {
    let hash = 2166136261;
    const source = String(text ?? '');
    for (let index = 0; index < source.length; index += 1) {
        hash ^= source.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

/** 32 位种子的伪随机数发生器（mulberry32）：序列稳定、实现短。 */
function mulberry32(seed) {
    let state = seed >>> 0;
    return function random() {
        state = (state + 0x6D2B79F5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

/** 原地洗牌（Fisher–Yates）。 */
function shuffle(list, random) {
    for (let index = list.length - 1; index > 0; index -= 1) {
        const pick = Math.floor(random() * (index + 1));
        const swap = list[index];
        list[index] = list[pick];
        list[pick] = swap;
    }
    return list;
}

/**
 * 每天取值最多枚举多少个整数：区间上限是 MAX_THRESHOLD（100 万），
 * 真按 0–1000000 展开就是一百万个元素的数组，`status()` 每次轮询（页面几秒一次）
 * 都要重算一遍 —— 白吃 CPU 与内存。超过这个数改成「按种子逐号取样」：
 * 同一天同一批号结果依然固定，区间那么大本来也用不着洗牌去重。
 */
const MAX_ENUMERATED_VALUES = 4096;

/**
 * 算出某渠道今天每个号的阈值（按账号 id 排序，同一天同一批号结果固定）。
 *
 * 区间里至少有 1 个整数时按整数取；区间窄到没有整数（如 0.2~0.8）时取中点。
 * 先把整数区间洗牌再按顺序分配，同渠道内尽量不重复；区间大到枚举不值当
 * （见 MAX_ENUMERATED_VALUES）时逐号取样，不再展开整个区间。
 *
 * @param {string} dateText 北京时间日期 YYYY-MM-DD
 * @param {string} provider 渠道 id
 * @param {Array<{id:string}>} accounts 该渠道的账号
 * @param {{min:number,max:number}} rule 配置区间
 * @returns {Map<string, number>} accountId → 阈值
 */
export function dailyThresholds(dateText, provider, accounts, rule) {
    const ordered = [...(Array.isArray(accounts) ? accounts : [])]
        .filter(account => account && account.id)
        .sort((left, right) => String(left.id).localeCompare(String(right.id)));
    const result = new Map();
    if (ordered.length === 0) {
        return result;
    }
    const low = Math.ceil(Number(rule?.min));
    const high = Math.floor(Number(rule?.max));
    if (!Number.isFinite(low) || !Number.isFinite(high) || high < low) {
        const only = Math.round(((Number(rule?.min) + Number(rule?.max)) / 2) * 100) / 100;
        for (const account of ordered) {
            result.set(String(account.id), only);
        }
        return result;
    }
    const random = mulberry32(hashSeed(`${dateText}|${provider}`));
    const span = high - low + 1;
    if (span > MAX_ENUMERATED_VALUES) {
        // 区间大到不必枚举：逐号按种子取一个整数（纯函数，同一天重跑结果一致）
        for (const account of ordered) {
            result.set(String(account.id), low + Math.floor(random() * span));
        }
        return result;
    }
    const values = [];
    for (let value = low; value <= high; value += 1) {
        values.push(value);
    }
    let index = 0;
    while (index < ordered.length) {
        shuffle(values, random);
        for (const value of values) {
            if (index >= ordered.length) {
                break;
            }
            result.set(String(ordered[index].id), value);
            index += 1;
        }
    }
    return result;
}

/**
 * 与上一次（跨天）的取值校正：同一个号跟上次相同就往后挪一格，保证「每天都不同」。
 * 只在上一次记录来自**另一天**时调用；同一天重跑用原值，保证幂等。
 *
 * @param {Map<string, number>} values 今天算出来的值
 * @param {Object<string, number>} previous 上一次轮换的取值（accountId → 阈值）
 * @param {{min:number,max:number}} rule 配置区间
 * @returns {Map<string, number>}
 */
export function avoidRepeat(values, previous, rule) {
    const low = Math.ceil(Number(rule?.min));
    const high = Math.floor(Number(rule?.max));
    const next = new Map(values);
    if (!previous || typeof previous !== 'object' || high <= low) {
        return next;
    }
    for (const [accountId, value] of next) {
        const prior = Number(previous[accountId]);
        if (!Number.isFinite(prior)) {
            continue;
        }
        if (Math.abs(prior - value) > 1e-9) {
            continue;
        }
        next.set(accountId, value >= high ? low : value + 1);
    }
    return next;
}

/** 同渠道内打散：撞值就往后挪，直到不重复（区间不够时允许重复，有次数上限）。 */
export function spreadValues(values, rule) {
    const low = Math.ceil(Number(rule?.min));
    const high = Math.floor(Number(rule?.max));
    const next = new Map(values);
    if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) {
        return next;
    }
    const used = new Map();
    for (const [accountId, value] of next) {
        let candidate = value;
        let guard = 0;
        while (used.has(candidate) && guard <= high - low) {
            candidate = candidate >= high ? low : candidate + 1;
            guard += 1;
        }
        used.set(candidate, accountId);
        next.set(accountId, candidate);
    }
    return next;
}

/**
 * 这个条件组是不是「账号级 / 余额 / 小于阈值 / 跳过 / 单条件」的那个组。
 * 只有这种组才改阈值；多条件组、按模型或额度来源的组、Token 规则一律不碰。
 */
export function isBalanceSkipGroup(group) {
    if (!group || typeof group !== 'object') {
        return false;
    }
    if (group.target !== 'account' || group.action !== 'skip') {
        return false;
    }
    const conditions = Array.isArray(group.conditions) ? group.conditions : [];
    if (conditions.length !== 1) {
        return false;
    }
    const condition = conditions[0];
    if (!condition || condition.metric !== 'remaining' || condition.comparison !== 'lt') {
        return false;
    }
    if (String(condition.sourceId ?? '') !== '') {
        return false;
    }
    if (Array.isArray(condition.models) && condition.models.length > 0) {
        return false;
    }
    return true;
}

/** 账号上有没有「余额不足自动禁用」规则（这种号不动，宁可漏保护也不擅自改禁用阈值）。 */
export function hasBalanceDisableRule(groups) {
    return (Array.isArray(groups) ? groups : []).some(group => {
        if (!group || group.target !== 'account' || group.action !== 'disable') {
            return false;
        }
        return (Array.isArray(group.conditions) ? group.conditions : []).some(condition => condition && condition.metric === 'remaining');
    });
}

/** 账号当前的余额跳过阈值（没有这类规则返回 null）。 */
export function currentBalanceThreshold(groups) {
    const group = (Array.isArray(groups) ? groups : []).find(isBalanceSkipGroup);
    return group ? Number(group.conditions[0].threshold) : null;
}

/**
 * 生成写入用的 limiterGroups：只替换余额跳过组的阈值，其余组原样带回；
 * 一条都没有时追加一条 skip 组。返回新数组，不改入参。
 */
export function buildLimiterGroups(groups, threshold) {
    const list = Array.isArray(groups) ? groups : [];
    let matched = false;
    const next = list.map(group => {
        if (!isBalanceSkipGroup(group)) {
            return group;
        }
        matched = true;
        return {
            ...group,
            conditions: [{ ...group.conditions[0], threshold }]
        };
    });
    if (matched) {
        return next;
    }
    return [...next, {
        action: 'skip',
        enabled: true,
        target: 'account',
        conditions: [{
            comparison: 'lt',
            join: 'or',
            metric: 'remaining',
            models: [],
            source: null,
            sourceId: '',
            threshold,
            window: null
        }]
    }];
}

/** 进度文件默认形状（applied：保留积分最近一次写入或确认一致的账号阈值，供还原判所有权）。 */
function emptyState() {
    return { date: '', finishedAt: 0, trigger: '', items: [], values: {}, applied: {} };
}

/**
 * 网关内置的余额跳过缺省阈值：与网关 DEFAULT_LOW_BALANCE_THRESHOLD 同值。
 * 补回缺省时按它写一条显式规则（余额 < 1 → 跳过），效果与「从没配过」等价。
 */
export const GATEWAY_DEFAULT_BALANCE_THRESHOLD = 1;

/** 网关对 CodeArts 硬编码「余额不足跳过」缺省（不看插件申报）。 */
const CODEARTS_PROVIDER = 'codearts';

/** Cline 免费池的缺省是「不处理余额」（免费池余额贴 0 是常态，跳过会把整个池剔掉）。 */
const CLINE_FREE_PROVIDER = 'cline-free';

/**
 * 这个渠道的网关缺省里有没有「余额不足跳过」规则。
 *
 * 口径跟网关一致（usage_records::default_low_balance_mode / limiter::default_rules）：
 * - CodeArts 硬编码跳过；
 * - 插件申报了缺省限制器（数组）→ 申报里有一条「余额 + 跳过且阈值 > 0」才算；
 * - 插件没申报（null）→ 内置缺省跳过，Cline 免费池除外。
 *
 * declaration.known 不为 true（插件能力声明还没同步成功）时返回 null：
 * 判不出缺省就不能动网关（写空组会把缺省永久关掉）。
 *
 * @param {string} provider 渠道 id
 * @param {{known: boolean, declared: null|Array}|null} declaration registry 提供的插件缺省声明
 * @returns {boolean|null} true = 缺省含余额跳过；false = 不含；null = 判不出
 */
export function defaultHasBalanceSkip(provider, declaration) {
    if (!declaration || declaration.known !== true) {
        return null;
    }
    const id = String(provider ?? '');
    if (id === CODEARTS_PROVIDER) {
        return true;
    }
    const declared = declaration.declared;
    if (Array.isArray(declared)) {
        return declared.some(rule => {
            if (!rule || typeof rule !== 'object') {
                return false;
            }
            const kind = String(rule.kind ?? rule.type ?? '');
            const action = String(rule.action ?? '');
            const threshold = Number(rule.threshold);
            return kind === 'balance' && action === 'skip' && Number.isFinite(threshold) && threshold > 0;
        });
    }
    if (id === CLINE_FREE_PROVIDER) {
        return false;
    }
    return true;
}

/**
 * 创建保留积分模块。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（读 routing.gatewayReserve）
 * @param {object} options.client 网关客户端（accounts / updateAccountLimiterGroups）
 * @param {Function} options.accounts 返回当前账号清单（registry 的内存快照，页面预览用）
 * @param {Function} [options.providerOrder] 返回渠道 id 顺序（registry 的 channels 顺位，与账号页同一份）
 * @param {Function} [options.logLine] 日志
 * @param {string} [options.stateFile] 进度文件路径（测试注入）
 * @param {Function} [options.providerDefaultLimiters] 渠道 id → { known, declared }（插件申报的缺省限制器）
 */
export function createGatewayReserve({ config, client, accounts, providerOrder, logLine, stateFile = STATE_FILE, familyKeyOf = null, familyMembers = null, providerDefaultLimiters = null }) {
    let running = false;
    let state = loadState();

    /**
     * 渠道 id → 族键（保留积分的配置与轮换都按族算）：配置里写主渠道（如 raccoon），
     * 同族插件条目（raccoon-plugin）自动继承同一档区间 —— 新加插件渠道不用补配置；
     * 未注入族函数或独立渠道原样返回。播种串仍带真渠道（同族内每天取值同档不同数，
     * 与主渠道错开一格的语义不变）。
     */
    /** 族键 → 成员渠道 id 列表（单成员族 = 独立渠道）；没注入族成员函数时按独立渠道 */
    function familyMembersOf(provider) {
        const key = fam(provider);
        if (typeof familyMembers === 'function') {
            const list = familyMembers(key);
            if (Array.isArray(list) && list.length > 0) {
                return [...list];
            }
        }
        return [key];
    }

    function fam(provider) {
        const id = String(provider ?? '');
        if (typeof familyKeyOf !== 'function') {
            return id;
        }
        return familyKeyOf(id) || id;
    }

    /** 这个渠道的网关缺省里有没有余额跳过（判不出返回 null）：读插件申报的缺省限制器。 */
    function defaultSkipOf(provider) {
        const declaration = typeof providerDefaultLimiters === 'function' ? providerDefaultLimiters(provider) : null;
        return defaultHasBalanceSkip(provider, declaration);
    }

    /** 读进度文件；形状不对按空处理（不因为一个坏文件把功能停掉）。 */
    function loadState() {
        try {
            const text = fs.readFileSync(stateFile, 'utf8');
            const parsed = JSON.parse(text);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return emptyState();
            }
            // applied 字段缺失（升级前的旧进度文件）记 null，还原时回退读 values 兼容存量；
            // 字段存在（哪怕是空对象）就严格按 applied 判所有权，不把「跳过未写」的号当成保留积分写的。
            let applied = null;
            if (parsed.applied !== null && parsed.applied !== undefined) {
                if (typeof parsed.applied === 'object' && !Array.isArray(parsed.applied)) {
                    applied = parsed.applied;
                }
            }
            let values = {};
            if (parsed.values !== null && parsed.values !== undefined) {
                if (typeof parsed.values === 'object' && !Array.isArray(parsed.values)) {
                    values = parsed.values;
                }
            }
            return {
                date: typeof parsed.date === 'string' ? parsed.date : '',
                finishedAt: Number(parsed.finishedAt) || 0,
                trigger: typeof parsed.trigger === 'string' ? parsed.trigger : '',
                items: Array.isArray(parsed.items) ? parsed.items.slice(-MAX_ITEMS) : [],
                values,
                applied
            };
        } catch {
            return emptyState();
        }
    }

    /** 写进度文件：先写临时文件再改名，避免进程中途挂掉留下半截 JSON。 */
    function saveState() {
        try {
            const tmp = `${stateFile}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
            fs.renameSync(tmp, stateFile);
        } catch (error) {
            logLine('reserve', `保留积分进度写入失败：${error.message}`);
        }
    }

    /** 读配置（每次现读，页面保存后立即生效）。 */
    function settings() {
        return normalizeGatewayReserve(config.routing?.gatewayReserve);
    }

    /**
     * 今天各渠道的取值计划（不写网关）：页面预览与轮换共用同一套算法。
     * 规则键与账号分组都按族键：配置写主渠道，同族插件条目的号自动进同一档计划；
     * 播种串带真渠道（同族内每天取值同档但与主渠道错开一格）。跨天上一次的取值
     * 做校正，同一天重跑用原值。
     */
    function planForToday(clock = beijingClock()) {
        const conf = settings();
        const list = typeof accounts === 'function' ? (accounts() ?? []) : [];
        const byProvider = new Map();
        for (const account of list) {
            const provider = String(account?.provider ?? '');
            if (!account?.id || !provider) {
                continue;
            }
            const famKey = fam(provider);
            if (!byProvider.has(famKey)) {
                byProvider.set(famKey, []);
            }
            byProvider.get(famKey).push(account);
        }
        const crossDay = state.date !== '' && state.date !== clock.date;
        const previous = crossDay ? state.values : {};
        const plan = new Map();
        // 配置键归族去重：同族配了多条（历史成员键 raccoon-plugin + 主渠道 raccoon）时以主渠道为准，
        // 后写的不覆盖先写的（Object.entries 按插入序，主渠道通常在前）；播种串用主渠道键，
        // 保证同一天同族取值稳定可复算
        const seenFamily = new Set();
        for (const [provider, rule] of Object.entries(conf.providers)) {
            const famKey = fam(provider);
            if (seenFamily.has(famKey)) {
                continue;
            }
            seenFamily.add(famKey);
            const providerAccounts = byProvider.get(famKey) ?? [];
            if (providerAccounts.length === 0) {
                continue;
            }
            const daily = dailyThresholds(clock.date, famKey, providerAccounts, rule);
            const stable = avoidRepeat(daily, previous, rule);
            plan.set(famKey, spreadValues(stable, rule));
        }
        return plan;
    }

    /**
     * 配置里的区间按**渠道族**归并：族键 → 区间。
     *
     * 为什么不能直接 conf.providers[族键]：配置里可能留着历史成员键（如 raccoon-plugin），
     * 而同族的号归在主渠道键（raccoon）下 —— 直接按族键查会取不到，页面显示「未配置」
     * 而轮换实际在跑。归并口径与 planForToday 一致：同族多条时第一条赢（按插入序）。
     *
     * @param {object} conf 归一化后的保留积分配置
     * @returns {Map<string, {min:number,max:number}>} 族键 → 区间
     */
    function rulesByFamily(conf) {
        const byFamily = new Map();
        for (const [provider, rule] of Object.entries(conf?.providers ?? {})) {
            const famKey = fam(provider);
            if (!byFamily.has(famKey)) {
                byFamily.set(famKey, rule);
            }
        }
        return byFamily;
    }

    /**
     * 跑一轮轮换：读网关账号 → 按渠道算今天的值 → 逐号写限制器 → 回读核对 → 落进度。
     * 调用方先用 startRotate 做同步的前置判断，这里只管干活。
     */
    async function rotateUnlocked(conf, clock, trigger) {
        const startedAt = Date.now();
        const plan = planForToday(clock);
        const items = [];
        let { accounts: gatewayAccounts } = await client.accounts();
        gatewayAccounts = Array.isArray(gatewayAccounts) ? gatewayAccounts : [];
        for (const [provider, values] of plan) {
            for (const account of gatewayAccounts) {
                // plan 的键是族键（配置继承），网关账号是真渠道 id：按族键匹配成员
                if (fam(String(account?.provider ?? '')) !== provider) {
                    continue;
                }
                const accountId = String(account.id ?? '');
                const threshold = values.get(accountId);
                if (threshold === undefined) {
                    continue;
                }
                const base = {
                    accountId,
                    provider,
                    name: String(account.displayName ?? account.name ?? accountId),
                    threshold
                };
                const groups = Array.isArray(account.limiterGroups) ? account.limiterGroups : [];
                if (hasBalanceDisableRule(groups) && currentBalanceThreshold(groups) === null) {
                    items.push({ ...base, status: 'skipped', message: '该号用的是「余额不足自动禁用」，未改动' });
                    continue;
                }
                const current = currentBalanceThreshold(groups);
                if (current !== null && Math.abs(current - threshold) < 1e-9) {
                    items.push({ ...base, status: 'unchanged', previous: current, message: '已经一致，未写' });
                    continue;
                }
                try {
                    const result = await client.updateAccountLimiterGroups(accountId, buildLimiterGroups(groups, threshold));
                    const written = currentBalanceThreshold(result?.account?.limiterGroups ?? []);
                    if (written === null || Math.abs(written - threshold) > 1e-9) {
                        throw new Error(`回读不一致（期望 ${threshold}，实际 ${written === null ? '没有余额规则' : written}）`);
                    }
                    items.push({ ...base, status: 'done', previous: current });
                } catch (error) {
                    items.push({ ...base, status: 'failed', previous: current, message: error.message });
                }
                await sleep(WRITE_GAP_MS);
            }
        }
        const values = {};
        for (const accountItems of plan.values()) {
            for (const [accountId, threshold] of accountItems) {
                values[accountId] = threshold;
            }
        }
        // applied 只记「保留积分确实写到网关上、或网关当前值已与我们的计划一致」的账号阈值；
        // 跳过（如自动禁用 / 阈值被人工改掉）与写失败的号不记进来，还原时只认这份清单（values 仍留给跨天防重复取值）。
        const applied = {};
        for (const item of items) {
            if (item.status === 'done' || item.status === 'unchanged') {
                applied[item.accountId] = item.threshold;
            }
        }
        state = {
            date: clock.date,
            finishedAt: Date.now(),
            trigger,
            items: items.slice(-MAX_ITEMS),
            values,
            applied
        };
        saveState();
        const done = items.filter(item => item.status === 'done').length;
        const failed = items.filter(item => item.status === 'failed').length;
        const unchanged = items.filter(item => item.status === 'unchanged').length;
        const skipped = items.filter(item => item.status === 'skipped').length;
        logLine('reserve', `保留积分轮换（${trigger}）：写入 ${done} / 已一致 ${unchanged} / 跳过 ${skipped} / 失败 ${failed}，用时 ${Date.now() - startedAt}ms`);
        return { items, done, failed, unchanged, skipped };
    }

    /**
     * 还原网关阈值：只把「保留积分写过且当前值仍等于写入值」的账号的
     * 「账号级 / 余额 / 小于 / 跳过」那一组还原到网关自己的缺省。
     *
     * 所有权判据：进度文件 `applied` 里记了该号写入的阈值（`done` / `unchanged` 才记），
     * 且网关当前阈值与记录一致；升级前旧进度文件没有 `applied` 字段时回退读 `values`。
     * 以下账号一律不动（记 skipped）：
     * - 没有写入记录、或当前阈值已被余额区间限制 / 人工改成别的值；
     * - 用「余额不足自动禁用」的、本来就没有余额规则的（记 none）；
     * - 读不到插件缺省声明的；
     * - 缺省无余额规则且移除余额跳过组后剩余条件组为空的（写空组会永久关掉网关缺省，见 `01-06`）。
     *
     * 缺省含余额跳过的渠道（见 defaultHasBalanceSkip）移除后补一条与缺省等价的显式规则
     * （余额 < 1 → 跳过）。只在功能停用（enabled=false）时允许；逐号串行、写后回读核对，
     * 写失败的号保留所有权记录，方便再点一次只重试失败项。
     */
    async function resetThresholdsUnlocked() {
        const conf = settings();
        if (conf.enabled) {
            return { ok: false, error: '保留积分还开着：先停用再还原，否则下一轮轮换会写回' };
        }
        if (running) {
            return { ok: false, error: '正在轮换中，等它跑完再还原' };
        }
        running = true;
        const startedAt = Date.now();
        try {
            const items = [];
            let { accounts: gatewayAccounts } = await client.accounts();
            if (!Array.isArray(gatewayAccounts)) {
                gatewayAccounts = [];
            }
            // applied 为 null 说明是升级前的旧进度文件（没有该字段），回退用 values；非 null 严格按 applied。
            let ownedMap = state.values;
            if (state.applied !== null && state.applied !== undefined) {
                if (typeof state.applied === 'object' && !Array.isArray(state.applied)) {
                    ownedMap = state.applied;
                }
            }
            if (ownedMap === null || ownedMap === undefined || typeof ownedMap !== 'object' || Array.isArray(ownedMap)) {
                ownedMap = {};
            }
            for (const account of gatewayAccounts) {
                const accountId = String(account?.id ?? '');
                if (!accountId) {
                    continue;
                }
                const groups = Array.isArray(account.limiterGroups) ? account.limiterGroups : [];
                const base = {
                    accountId,
                    provider: String(account.provider ?? ''),
                    name: String(account.displayName ?? account.name ?? accountId)
                };
                // 自动禁用判定要在「本来没有」之前：disable 组的 currentBalanceThreshold
                // 也是 null（不锁阈值），先判 none 会把「余额不足自动禁用」的号误记成无需还原
                if (hasBalanceDisableRule(groups) && !groups.some(isBalanceSkipGroup)) {
                    items.push({ ...base, status: 'skipped', message: '该号用的是「余额不足自动禁用」，不是保留积分写的，未改动' });
                    continue;
                }
                const current = currentBalanceThreshold(groups);
                if (current === null) {
                    items.push({ ...base, status: 'none', message: '本来就没有余额跳过规则，无需还原' });
                    continue;
                }
                const rawOwned = ownedMap[accountId];
                if (typeof rawOwned !== 'number' || !Number.isFinite(rawOwned)) {
                    items.push({ ...base, status: 'skipped', previous: current, message: '没有保留积分写入该号的记录（可能是区间限制或人工写的），未改动' });
                    continue;
                }
                if (Math.abs(current - rawOwned) > 1e-9) {
                    items.push({ ...base, status: 'skipped', previous: current, message: `当前阈值 ${current} 已不是保留积分写入的 ${rawOwned}（已被区间限制或人工改动），未改动` });
                    continue;
                }
                const defaultSkip = defaultSkipOf(base.provider);
                if (defaultSkip === null) {
                    items.push({ ...base, status: 'skipped', previous: current, message: '读不到插件缺省声明（插件目录还没同步成功），未改动' });
                    continue;
                }
                try {
                    const rest = groups.filter(group => !isBalanceSkipGroup(group));
                    let next = rest;
                    let expect = null;
                    if (defaultSkip) {
                        next = buildLimiterGroups(rest, GATEWAY_DEFAULT_BALANCE_THRESHOLD);
                        expect = GATEWAY_DEFAULT_BALANCE_THRESHOLD;
                    } else if (rest.length === 0) {
                        // 缺省没有余额规则、且移除后没有任何剩余条件组：绝不写空数组（会物化 lowBalance:off 关掉缺省）。
                        items.push({ ...base, status: 'skipped', previous: current, message: '移除后没有任何剩余条件组，写空组会关掉网关缺省，未改动' });
                        await sleep(WRITE_GAP_MS);
                        continue;
                    }
                    const result = await client.updateAccountLimiterGroups(accountId, next);
                    const written = currentBalanceThreshold(result?.account?.limiterGroups ?? []);
                    let mismatch = false;
                    if (expect === null) {
                        mismatch = written !== null;
                    } else {
                        mismatch = written === null || Math.abs(written - expect) > 1e-9;
                    }
                    if (mismatch) {
                        let expectText = '已移除';
                        if (expect !== null) {
                            expectText = String(expect);
                        }
                        let actualText = '没有余额规则';
                        if (written !== null) {
                            actualText = String(written);
                        }
                        throw new Error(`回读不一致（期望 ${expectText}，实际 ${actualText}）`);
                    }
                    items.push({ ...base, status: 'done', previous: current, restored: expect });
                } catch (error) {
                    items.push({ ...base, status: 'failed', previous: current, message: error.message });
                }
                await sleep(WRITE_GAP_MS);
            }
            const done = items.filter(item => item.status === 'done').length;
            const failed = items.filter(item => item.status === 'failed').length;
            const none = items.filter(item => item.status === 'none').length;
            const skipped = items.filter(item => item.status === 'skipped').length;
            const restored = items.filter(item => item.status === 'done' && item.restored !== null).length;
            // 写失败的号还持有原阈值，保留它们的所有权供重试；其余账号不再算保留积分所有。
            const remainingApplied = {};
            for (const item of items) {
                if (item.status === 'failed') {
                    remainingApplied[item.accountId] = item.previous;
                }
            }
            state = {
                date: beijingClock().date,
                finishedAt: Date.now(),
                trigger: 'reset',
                items: items.slice(-MAX_ITEMS),
                values: {},
                applied: remainingApplied
            };
            saveState();
            logLine('reserve', `保留积分还原：移除 ${done}（其中 ${restored} 个补回缺省余额规则）/ 本来没有 ${none} / 跳过 ${skipped} / 失败 ${failed}，用时 ${Date.now() - startedAt}ms`);
            return { ok: true, items, done, failed, none, skipped, restored };
        } catch (error) {
            const message = String(error?.message || error);
            logLine('reserve', `保留积分还原失败：${message}`);
            return { ok: false, error: message };
        } finally {
            running = false;
        }
    }

    /**
     * 补回网关缺省余额规则：给「缺省本来含余额跳过、现在却没有余额跳过组」的账号
     * 补一条与缺省等价的显式规则（余额 < 1 → 跳过）。
     *
     * 用在网关缺省被写空（无条件组）之后：网关只在记录没有任何显式限制器键时才推导缺省，
     * 写空一次缺省就永久失效，0 余额的号会照常被派单。
     *
     * - 只处理缺省含余额跳过的渠道；插件申报为「无余额规则」的渠道不动（那样就是它的缺省）；
     * - 读不到插件缺省声明时整号不动（判不出缺省就不能写）；
     * - 已经有余额跳过组、或用的是「余额不足自动禁用」的号不动；
     * - dryRun（默认 true）只出清单不写网关；providers 可选，只处理这些渠道（真渠道 id 或族键）；
     * - 只在保留积分停用时允许（开着的话轮换会按配置改写阈值，两边打架）；
     * - 逐号串行、写后回读核对，单号失败不影响其余。
     */
    async function restoreDefaultsUnlocked({ dryRun = true, providers = null } = {}) {
        const conf = settings();
        if (conf.enabled) {
            return { ok: false, error: '保留积分还开着：先停用再补回，否则下一轮轮换会改写阈值' };
        }
        if (running) {
            return { ok: false, error: '正在轮换 / 还原中，等它跑完再补回' };
        }
        running = true;
        const startedAt = Date.now();
        try {
            const items = [];
            let { accounts: gatewayAccounts } = await client.accounts();
            gatewayAccounts = Array.isArray(gatewayAccounts) ? gatewayAccounts : [];
            const only = Array.isArray(providers) && providers.length > 0
                ? new Set(providers.map(id => String(id)))
                : null;
            for (const account of gatewayAccounts) {
                const accountId = String(account?.id ?? '');
                if (!accountId) {
                    continue;
                }
                const provider = String(account.provider ?? '');
                const base = {
                    accountId,
                    provider,
                    name: String(account.displayName ?? account.name ?? accountId)
                };
                if (only && !only.has(provider) && !only.has(fam(provider))) {
                    continue;
                }
                const defaultSkip = defaultSkipOf(provider);
                if (defaultSkip === null) {
                    items.push({ ...base, status: 'skipped', message: '读不到插件缺省声明（插件目录还没同步成功），未改动' });
                    continue;
                }
                if (!defaultSkip) {
                    items.push({ ...base, status: 'skipped', message: '该渠道的网关缺省本来就没有余额跳过规则，无需补' });
                    continue;
                }
                const groups = Array.isArray(account.limiterGroups) ? account.limiterGroups : [];
                const current = currentBalanceThreshold(groups);
                if (current !== null) {
                    items.push({ ...base, status: 'none', previous: current, message: '已经有余额跳过规则，未改动' });
                    continue;
                }
                if (hasBalanceDisableRule(groups)) {
                    items.push({ ...base, status: 'skipped', message: '该号用的是「余额不足自动禁用」，未改动' });
                    continue;
                }
                if (dryRun) {
                    items.push({
                        ...base,
                        status: 'wouldWrite',
                        previous: null,
                        threshold: GATEWAY_DEFAULT_BALANCE_THRESHOLD,
                        previousGroups: groups,
                        message: `预览：会补一条「余额 < ${GATEWAY_DEFAULT_BALANCE_THRESHOLD} → 跳过」`
                    });
                    continue;
                }
                try {
                    const result = await client.updateAccountLimiterGroups(
                        accountId,
                        buildLimiterGroups(groups, GATEWAY_DEFAULT_BALANCE_THRESHOLD)
                    );
                    const written = currentBalanceThreshold(result?.account?.limiterGroups ?? []);
                    if (written === null || Math.abs(written - GATEWAY_DEFAULT_BALANCE_THRESHOLD) > 1e-9) {
                        throw new Error(`回读不一致（期望 ${GATEWAY_DEFAULT_BALANCE_THRESHOLD}，实际 ${written === null ? '没有余额规则' : written}）`);
                    }
                    items.push({
                        ...base,
                        status: 'done',
                        previous: null,
                        threshold: GATEWAY_DEFAULT_BALANCE_THRESHOLD,
                        previousGroups: groups
                    });
                } catch (error) {
                    items.push({
                        ...base,
                        status: 'failed',
                        previous: null,
                        threshold: GATEWAY_DEFAULT_BALANCE_THRESHOLD,
                        previousGroups: groups,
                        message: error.message
                    });
                }
                await sleep(WRITE_GAP_MS);
            }
            const done = items.filter(item => item.status === 'done').length;
            const failed = items.filter(item => item.status === 'failed').length;
            const none = items.filter(item => item.status === 'none').length;
            const skipped = items.filter(item => item.status === 'skipped').length;
            const wouldWrite = items.filter(item => item.status === 'wouldWrite').length;
            logLine('reserve', `补回网关缺省余额规则（${dryRun ? '预览' : '写入'}）：`
                + `${dryRun ? `待写 ${wouldWrite}` : `写入 ${done} / 失败 ${failed}`} / 已有 ${none} / 跳过 ${skipped}，用时 ${Date.now() - startedAt}ms`);
            return { ok: true, dryRun, items, done, failed, none, skipped, wouldWrite };
        } catch (error) {
            const message = String(error?.message || error);
            logLine('reserve', `补回网关缺省余额规则失败：${message}`);
            return { ok: false, error: message };
        } finally {
            running = false;
        }
    }

    /** 写入限制器统一走进程内锁：与余额区间限制的校准 / 还原串行，避免两边整组互踩。 */
    function rotate(conf, clock, trigger) {
        return withLimiterWriteLock(() => rotateUnlocked(conf, clock, trigger));
    }

    function resetThresholds() {
        return withLimiterWriteLock(() => resetThresholdsUnlocked());
    }

    function restoreDefaults(options = {}) {
        return withLimiterWriteLock(() => restoreDefaultsUnlocked(options));
    }

    /**
     * 启动一轮（同步返回是否真的开始，供页面立即拿到结果；实际写入在后台跑）。
     * - enabled 关 / 没配渠道 → 不开跑；
     * - 今天已经跑过且没有 force → 不开跑（今天的值按日期固定，重跑也没意义）；
     * - 正在跑 → 不开跑。
     */
    function startRotate({ trigger = 'manual', force = false } = {}) {
        const conf = settings();
        if (!conf.enabled) {
            return { started: false, reason: 'disabled' };
        }
        if (Object.keys(conf.providers).length === 0) {
            return { started: false, reason: 'noProviders' };
        }
        if (running) {
            return { started: false, reason: 'running' };
        }
        const clock = beijingClock();
        if (!force && state.date === clock.date && state.finishedAt > 0) {
            return { started: false, reason: 'todayDone' };
        }
        running = true;
        rotate(conf, clock, trigger)
            .catch(error => logLine('reserve', `保留积分轮换失败：${error.message}`))
            .finally(() => {
                running = false;
            });
        return { started: true };
    }

    /** 每分钟看一次：开关开着、到点、今天还没跑 → 开跑。 */
    function tick() {
        const conf = settings();
        if (!conf.enabled || Object.keys(conf.providers).length === 0) {
            return;
        }
        if (running || (state.date === beijingClock().date && state.finishedAt > 0)) {
            return;
        }
        const clock = beijingClock();
        const due = parseHm(conf.dailyAt);
        if (due === null || clock.minutes < due) {
            return;
        }
        startRotate({ trigger: 'schedule' });
    }

    /** 定时器句柄：只起一个，重复 start 不叠加。 */
    let timer = null;

    /** 启动定时巡检：每分钟一次；开机时立刻看一次（今天没跑过就补跑）。 */
    function start() {
        if (timer) {
            return;
        }
        timer = setInterval(() => {
            try {
                tick();
            } catch (error) {
                logLine('reserve', `保留积分巡检异常：${error.message}`);
            }
        }, TICK_MS);
        tick();
    }

    /**
     * 页面快照：配置 + 今天的取值计划 + 各渠道账号数 / 余额范围和预计跳过数 + 最近一轮逐号结果。
     *
     * 预计跳过数按「今天计划阈值」与 registry 里的余额读数估算：读数缺失或 unlimited 的号不计。
     */
    function status() {
        const conf = settings();
        const clock = beijingClock();
        const plan = planForToday(clock);
        const list = typeof accounts === 'function' ? (accounts() ?? []) : [];
        const byProvider = new Map();
        // 账号附加信息：余额（预计跳过口径）+ uid / 短号（账号列第二行，和账号页同内容）
        const metaById = new Map();
        for (const account of list) {
            const provider = String(account?.provider ?? '');
            if (!account?.id || !provider) {
                continue;
            }
            // 页面按族分组展示：配置与计划都是族键，分组键跟着归一（成员渠道号进同族块）
            const famKey = fam(provider);
            if (!byProvider.has(famKey)) {
                byProvider.set(famKey, []);
            }
            byProvider.get(famKey).push(account);
            metaById.set(String(account.id), {
                // 形状归一（只补字段 / 收紧类型）：下游读 unit / unlimited / remaining，
                // 输入缺字段时补成 null / false / ''，取值与区间算法不动
                balance: normalizeBalance(account.balance),
                uid: typeof account.uid === 'string' ? account.uid : '',
                shortId: typeof account.shortId === 'string'
                    ? account.shortId
                    : String(account.id).slice(-8)
            });
        }
        // 渠道顺序跟「账号与余额」页同一份（registry.state.channels 顺位）；
        // 没进顺位表的（只配了区间、没账号的渠道）按 id 排到最后。
        // 配置键与分组键都已归族，并集与排序都按族键走（成员渠道共享族顺位）。
        const order = typeof providerOrder === 'function' ? (providerOrder() ?? []) : [];
        const orderIndex = new Map();
        for (let index = 0; index < order.length; index += 1) {
            const id = String(order[index] ?? '');
            if (!id || orderIndex.has(id)) {
                continue;
            }
            orderIndex.set(id, index);
        }
        // 账号在组内的次序：list 是 registry 的网关顺序，与账号页行序一致
        const accountIndex = new Map();
        for (const providerAccounts of byProvider.values()) {
            for (let index = 0; index < providerAccounts.length; index += 1) {
                accountIndex.set(String(providerAccounts[index].id), index);
            }
        }
        const indexOf = provider => (orderIndex.has(provider) ? orderIndex.get(provider) : Number.MAX_SAFE_INTEGER);
        const providers = [];
        // 配置区间按族归并（历史成员键 raccoon-plugin 与主渠道 raccoon 归到同一个族键），
        // 下面按族键取；只直接查 conf.providers[族键] 会在「配置写的是成员键」时取不到
        const familyRules = rulesByFamily(conf);
        const names = new Set([...familyRules.keys(), ...byProvider.keys()]);
        const orderedNames = [...names].sort((left, right) => {
            const leftIndex = indexOf(fam(left));
            const rightIndex = indexOf(fam(right));
            if (leftIndex !== rightIndex) {
                return leftIndex - rightIndex;
            }
            return left.localeCompare(right);
        });
        for (const provider of orderedNames) {
            const providerAccounts = byProvider.get(provider) ?? [];
            // 规则键与计划键都已归族：按族键取（familyRules 已把历史成员键归并到族键，
            // planForToday 也是按族键写），否则配置写成员键时卡片显示「未配置」而轮换在跑
            const famKey = fam(provider);
            const rule = familyRules.get(famKey) ?? null;
            const values = plan.get(famKey) ?? null;
            const units = new Set();
            const balances = [];
            let willSkip = 0;
            for (const account of providerAccounts) {
                const balance = account.balance;
                if (balance && typeof balance.unit === 'string' && balance.unit) {
                    units.add(balance.unit);
                }
                if (balance && balance.unlimited !== true && Number.isFinite(Number(balance.remaining))) {
                    const remaining = Number(balance.remaining);
                    balances.push(remaining);
                    if (values) {
                        const threshold = values.get(String(account.id));
                        if (threshold !== undefined && remaining < threshold) {
                            willSkip += 1;
                        }
                    }
                }
            }
            providers.push({
                provider,
                /** 族成员渠道 id（配置写主渠道，成员自动继承同一档区间）；页面卡头展示 */
                members: familyMembersOf(provider),
                label: providerAccounts[0]?.providerLabel ?? provider,
                rank: orderIndex.has(fam(provider)) ? orderIndex.get(fam(provider)) + 1 : null,
                accountCount: providerAccounts.length,
                units: [...units],
                balanceMin: balances.length > 0 ? Math.min(...balances) : null,
                balanceMax: balances.length > 0 ? Math.max(...balances) : null,
                rule,
                thresholds: values ? [...new Set([...values.values()])].sort((left, right) => left - right) : null,
                willSkip
            });
        }
        return {
            config: conf,
            running,
            today: {
                date: state.date,
                finishedAt: state.finishedAt,
                trigger: state.trigger,
                doneToday: state.date === clock.date && state.finishedAt > 0,
                // 逐号结果补余额与 uid / 短号，并按「渠道顺位 → 账号网关顺序」重排，与账号页一致
                items: state.items
                    .map(item => {
                        const meta = metaById.get(String(item.accountId));
                        const balance = meta?.balance ?? null;
                        return {
                            ...item,
                            uid: meta?.uid ?? '',
                            shortId: meta?.shortId ?? '',
                            balance: balance
                                ? {
                                    remaining: balance.remaining === null || balance.remaining === undefined
                                        ? null
                                        : Number(balance.remaining),
                                    unlimited: balance.unlimited === true,
                                    unit: typeof balance.unit === 'string' ? balance.unit : ''
                                }
                                : null
                        };
                    })
                    .sort((left, right) => {
                        const leftProvider = indexOf(String(left.provider ?? ''));
                        const rightProvider = indexOf(String(right.provider ?? ''));
                        if (leftProvider !== rightProvider) {
                            return leftProvider - rightProvider;
                        }
                        const leftAccount = String(left.accountId ?? '');
                        const rightAccount = String(right.accountId ?? '');
                        const leftIndex = accountIndex.has(leftAccount)
                            ? accountIndex.get(leftAccount)
                            : Number.MAX_SAFE_INTEGER;
                        const rightIndex = accountIndex.has(rightAccount)
                            ? accountIndex.get(rightAccount)
                            : Number.MAX_SAFE_INTEGER;
                        return leftIndex - rightIndex;
                    })
            },
            providers
        };
    }

    return { start, tick, startRotate, resetThresholds, restoreDefaults, status };
}