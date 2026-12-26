/**
 * 限制器配置只读视图（纯函数，导出给测试）。
 *
 * 数据来自 Router 已经同步好的两份快照，不额外打网关、不写任何网关配置：
 * - 账号清单（15 秒一轮）里的 `limiterGroups`：网关算好的「生效条件组」——
 *   显式配置优先，没配过的号由旧版 `limiters` / `lowBalance` / 渠道缺省**推导**出来，
 *   所以每个号都会看到一组（页面说明里要写清这一点，否则会以为都手工配过）；
 * - 余额快照（60 秒一轮）里的 `limiterStates`：与条件组**按位置一一对应**的当前判定
 *   （hit / 读数 / 命中模型）。
 *
 * 两份快照周期不同（15 秒 / 60 秒），组数或每组条件数对不上时一律**不挂读数**：
 * 宁可这一轮只显示配置，也不能把上一版的读数张冠李戴到新改的条件组上。
 */
import { normalizeBalance } from '../../shared/balanceView.js';

/** 已知的度量词：白名单外的值原样保留（页面按未知词兜底显示），不在这里丢 */
const KNOWN_METRICS = new Set(['remaining', 'remaining_percent', 'used', 'used_percent', 'tokens', 'requests']);

function textOf(value) {
    if (typeof value === 'string') {
        return value.trim();
    }
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

/**
 * 数值字段 → number 或 null：空串 / 非数字算「不知道」，不落成 0（阈值 0 与「没填」语义不同）。
 */
function numberOrNull(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/** 统计窗口归一：reset / seconds / 起止时刻 / 时区偏移；没有窗口返回 null。 */
function normalizeWindow(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const seconds = numberOrNull(raw.seconds);
    return {
        reset: textOf(raw.reset) || 'fixed',
        seconds: seconds === null ? 0 : seconds,
        startsAt: numberOrNull(raw.startsAt) ?? 0,
        endsAt: numberOrNull(raw.endsAt) ?? 0,
        utcOffsetMinutes: numberOrNull(raw.utcOffsetMinutes)
    };
}

/**
 * 单条条件归一：只留页面要用的字段。
 *
 * `source` 是网关给的条件身份快照（id / label / unit），额度来源条件靠它出显示名；
 * 只取这三个字段，其余（剩余量之类的活读数）不进快照。
 */
export function normalizeCondition(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const metric = textOf(raw.metric);
    const comparison = textOf(raw.comparison);
    if (!metric || !comparison) {
        return null;
    }
    const source = raw.source && typeof raw.source === 'object' && !Array.isArray(raw.source) ? raw.source : null;
    return {
        join: textOf(raw.join) || 'or',
        sourceId: textOf(raw.sourceId),
        sourceLabel: source ? textOf(source.label) : '',
        sourceUnit: source ? textOf(source.unit) : '',
        models: Array.isArray(raw.models) ? raw.models.map(textOf).filter(Boolean) : [],
        metric: KNOWN_METRICS.has(metric) ? metric : metric,
        comparison,
        threshold: numberOrNull(raw.threshold) ?? 0,
        window: normalizeWindow(raw.window)
    };
}

/**
 * 单条读数归一（快照 limiterStates 里的一格）。
 *
 * `known=false` 是「暂无可判定的额度读数」（上游没额度 / 窗口还没开始），
 * 页面要显示原因而不是 0。
 */
export function normalizeReading(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const modelValues = {};
    if (raw.modelValues && typeof raw.modelValues === 'object' && !Array.isArray(raw.modelValues)) {
        for (const [model, value] of Object.entries(raw.modelValues)) {
            const number = numberOrNull(value);
            if (number !== null) {
                modelValues[textOf(model)] = number;
            }
        }
    }
    return {
        known: raw.known === true,
        value: numberOrNull(raw.value),
        hit: raw.hit === true,
        local: raw.local === true,
        models: Array.isArray(raw.models) ? raw.models.map(textOf).filter(Boolean) : [],
        modelValues,
        windowStart: numberOrNull(raw.windowStart) ?? 0,
        resetsAt: numberOrNull(raw.resetsAt) ?? 0,
        reason: textOf(raw.reason)
    };
}

/** 单组判定归一：整组是否命中 / 是否命中整号 / 命中模型 / 逐条件读数。 */
export function normalizeGroupState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    return {
        hit: raw.hit === true,
        /** 整号命中（命中的分支不带模型限定） */
        account: raw.account === true,
        models: Array.isArray(raw.models) ? raw.models.map(textOf).filter(Boolean) : [],
        conditions: Array.isArray(raw.conditions) ? raw.conditions.map(normalizeReading) : []
    };
}

/**
 * 条件组归一。`readings` 传进来时才挂读数（由 buildLimiterRow 决定能不能挂）。
 *
 * @param {object} raw 网关 limiterGroups 里的一组成员
 * @param {Array|null} readings 与该组逐条对应的读数
 * @returns {object|null} 归一结果；缺条件数组返回 null
 */
export function normalizeGroup(raw, readings = null) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const conditions = Array.isArray(raw.conditions)
        ? raw.conditions.map(normalizeCondition).filter(Boolean)
        : [];
    const action = textOf(raw.action) || 'skip';
    const target = textOf(raw.target) || 'account';
    return {
        enabled: raw.enabled !== false,
        /** skip = 跳过（自动恢复）；disable = 禁用（需手动启用） */
        action,
        /** account = 整个账号；models = 按模型 */
        target,
        conditions,
        state: readings
    };
}

/** 数字转展示文本（非有限数写「—」，绝不拿 0 冒充未知）。 */
function numText(value) {
    const n = Number(value);
    if (value === null || value === undefined || value === '' || !Number.isFinite(n)) {
        return '—';
    }
    return String(n);
}

/**
 * Router 自有闸拦截原因清单（与「网关限制器条件组命中」彻底分开）。
 *
 * 为什么单独列：限制器页的 `limited` 字段是 Router 合并判出来的（区间限制攒分、零额度硬闸、
 * 保留积分线、单号日预算都会让 `limited=true`），而 `anyHit` 只代表网关条件组此刻命中。
 * 以前页面在 `limited && !anyHit` 时写「网关标记受限」，把 Router 的闸赖到网关头上。
 *
 * @param {object} input { balanceRange, dailyLimit, blockedSource }
 * @returns {Array<{kind: string, text: string, title: string}>}
 */
export function routerBlockLinesOf({ balanceRange = null, dailyLimit = null, blockedSource = '' } = {}) {
    const lines = [];
    let rangeBlocked = false;
    if (balanceRange && balanceRange.blocked === true) {
        rangeBlocked = true;
    } else if (!balanceRange && blockedSource === 'range') {
        rangeBlocked = true;
    }
    if (rangeBlocked) {
        if (balanceRange && balanceRange.unknown === true) {
            lines.push({
                kind: 'range',
                text: 'Router 区间闸：读数异常跳过',
                title: '余额读数缺失或查询失败，按区间限制规则跳过。这是 Router 自己的区间闸判的，与网关条件组是否命中无关。'
            });
        } else {
            let remain = '—';
            let floor = '—';
            let ceil = '—';
            if (balanceRange) {
                remain = numText(balanceRange.remaining);
                floor = numText(balanceRange.floor);
                ceil = numText(balanceRange.ceil);
            }
            lines.push({
                kind: 'range',
                text: 'Router 区间闸：攒分中（未达放量上限）',
                title: `区间限制还在攒分阶段（读数 ${remain}，下限 ${floor}，放量上限 ${ceil}）。攒到上限才放量，这是 Router 的迟滞闸，与网关条件组是否命中无关。`
            });
        }
    }
    if (dailyLimit && dailyLimit.blocked === true) {
        lines.push({
            kind: 'dailyLimit',
            text: `Router 日预算闸：今日已调 ${numText(dailyLimit.count)} 次（上限 ${numText(dailyLimit.maxPerDay)}）`,
            title: '达到单号每日调用次数上限，Router 今天不再给这个号派单（不写网关限制器、不写冷却锁、不影响其它号），北京时间次日 0 点自动恢复。'
        });
    }
    if (blockedSource === 'zero') {
        lines.push({
            kind: 'zero',
            text: 'Router 零额度硬闸：余额 ≤ 0',
            title: '余额读数小于等于 0 触发 Router 零额度硬闸。这是 Router 本地判的，网关条件组不一定命中。'
        });
    }
    if (blockedSource === 'threshold') {
        lines.push({
            kind: 'threshold',
            text: 'Router 保留积分线：低于保留阈值',
            title: '账号余额低于保留积分阈值（balanceThreshold），Router 本地跳过，不是网关条件组命中。'
        });
    }
    return lines;
}

/**
 * 一个账号的限制器行：条件组 + 当前判定。
 *
 * 读数只在「组数相等、且每组条件数逐一对上」时挂 —— 两路快照周期不同，
 * 组被改过之后旧读数会错位，这时整份不挂（`readingsMatched=false`），
 * 页面只显示配置并注明「读数等待下一轮」。
 *
 * @param {object} account registry 账号（含 balance / limited 等读数）
 * @param {Array} rawGroups 网关账号清单里的 limiterGroups
 * @param {Array|null} rawStates 余额快照里的 limiterStates[账号 id]
 * @returns {object} 页面行
 */
export function buildLimiterRow(account, rawGroups, rawStates) {
    const list = Array.isArray(rawGroups) ? rawGroups : [];
    const states = Array.isArray(rawStates) ? rawStates : null;
    const matched = states !== null
        && states.length === list.length
        && list.every((group, index) => {
            const groupConditions = Array.isArray(group?.conditions) ? group.conditions : [];
            const stateConditions = Array.isArray(states[index]?.conditions) ? states[index].conditions : [];
            return groupConditions.length === stateConditions.length;
        });
    const groups = [];
    for (let index = 0; index < list.length; index += 1) {
        const readings = matched ? normalizeGroupState(states[index]) : null;
        const group = normalizeGroup(list[index], readings);
        if (group) {
            groups.push(group);
        }
    }
    // 余额折叠走统一归一：出参三个读数（unit / balanceRemaining / balanceUnlimited）
    // 与原来手工逐字段判的类型口径一致（非数字 → null=未查询，unlimited 只认 true）；
    // 输入不是对象时 normalizeBalance 给 null，与原判 `account?.balance && typeof ... === 'object'` 等价
    const balance = normalizeBalance(account?.balance);
    let balanceRange = null;
    if (account && account.balanceRange && typeof account.balanceRange === 'object') {
        balanceRange = { ...account.balanceRange };
    }
    let dailyLimit = null;
    if (account && account.dailyLimit && typeof account.dailyLimit === 'object') {
        dailyLimit = { ...account.dailyLimit };
    }
    const blockedSource = textOf(account && account.blockedSource);
    return {
        accountId: textOf(account?.id),
        provider: textOf(account?.provider),
        providerLabel: textOf(account?.providerLabel),
        name: textOf(account?.name),
        shortId: textOf(account?.shortId),
        enabled: account?.enabled !== false,
        status: textOf(account?.status),
        limited: account?.limited === true,
        limitedReason: textOf(account?.limitedReason),
        blockedSource,
        balanceRange,
        dailyLimit,
        /** Router 自有闸的拦截说明（与上方网关条件组命中拆开显示） */
        routerBlocks: routerBlockLinesOf({ balanceRange, dailyLimit, blockedSource }),
        /** 余额读数单位（条件阈值同单位）：读不到为空串，页面写「—」 */
        unit: balance && typeof balance.unit === 'string' ? balance.unit : '',
        balanceRemaining: balance ? numberOrNull(balance.remaining) : null,
        balanceUnlimited: balance?.unlimited === true,
        /** 条件组数量（0 = 这个号没有任何限制器，网关不拦它） */
        groupCount: groups.length,
        groups,
        /** 读数是否挂上（false = 两路快照对不上，配置照显、读数留空） */
        readingsMatched: matched,
        /** 是否有任一组此刻命中（整号或按模型） */
        anyHit: groups.some(group => group.state?.hit === true)
    };
}

/**
 * 整页快照：按渠道分组（渠道先后取 registry 的 channels 顺位，账号先后沿用账号清单顺序）。
 *
 * @param {object} input
 * @param {Array} input.accounts registry.state.accounts（已按网关顺序排好）
 * @param {Array} input.channels registry.state.channels（带 rank / label）
 * @param {Map} input.groupsById 账号 id → limiterGroups
 * @param {Map} input.statesById 账号 id → limiterStates 里那一份
 * @param {number} input.accountsAt 账号清单同步时刻
 * @param {number} input.usageAt 余额快照时刻
 * @returns {object} { at, channels, accounts, summary }
 */
export function buildLimiterSnapshot({ accounts = [], channels = [], groupsById = new Map(), statesById = new Map(), accountsAt = 0, usageAt = 0 } = {}) {
    const channelById = new Map();
    for (const channel of Array.isArray(channels) ? channels : []) {
        const id = textOf(channel?.id);
        if (id) {
            channelById.set(id, channel);
        }
    }
    const rows = [];
    for (const account of Array.isArray(accounts) ? accounts : []) {
        const id = textOf(account?.id);
        if (!id) {
            continue;
        }
        rows.push(buildLimiterRow(account, groupsById.get(id), statesById.get(id)));
    }
    // 渠道分组：顺序跟账号清单（registry 已按「累计调用降序 + 网关序」排好），
    // 组内顺序也沿用账号清单顺序 —— 与「账号与余额」页同源，页面间不会互相打架
    const order = [];
    const byProvider = new Map();
    for (const row of rows) {
        if (!byProvider.has(row.provider)) {
            byProvider.set(row.provider, []);
            order.push(row.provider);
        }
        byProvider.get(row.provider).push(row);
    }
    const groups = order.map(provider => {
        const channel = channelById.get(provider);
        const list = byProvider.get(provider);
        return {
            provider,
            label: textOf(channel?.label) || list[0]?.providerLabel || provider,
            rank: Number(channel?.rank) || 0,
            accountCount: list.length,
            /** 这组里有几个号此刻被限制器拦着（整号或按模型） */
            hitCount: list.filter(row => row.anyHit).length,
            accounts: list
        };
    });
    // 渠道顺位兜底：账号清单里没出现在 channels 里的渠道排最后（rank 0 排在有顺位的后面）
    groups.sort((left, right) => {
        const leftRank = left.rank > 0 ? left.rank : Number.MAX_SAFE_INTEGER;
        const rightRank = right.rank > 0 ? right.rank : Number.MAX_SAFE_INTEGER;
        if (leftRank !== rightRank) {
            return leftRank - rightRank;
        }
        return 0;
    });
    const summary = {
        channels: groups.length,
        accounts: rows.length,
        /** 有至少一组限制器的号（不含「网关无条件组」的号） */
        withGroups: rows.filter(row => row.groupCount > 0).length,
        /** 此刻命中的号（整号或按模型） */
        hit: rows.filter(row => row.anyHit).length,
        /** 整号被拦（跳过 / 禁用整号） */
        accountHit: rows.filter(row => row.groups.some(group => group.state?.hit === true && group.state?.account === true)).length,
        /** 此刻被 Router 自有闸拦着的号（区间攒分 / 零额度 / 日预算等，与网关限制器命中分开统计） */
        routerBlocked: rows.filter(row => Array.isArray(row.routerBlocks) && row.routerBlocks.length > 0).length,
        /** 读数没挂上的号（两路快照对不上，页面提示等下一轮） */
        pendingReadings: rows.filter(row => !row.readingsMatched && row.groupCount > 0).length
    };
    return {
        at: Date.now(),
        accountsAt,
        usageAt,
        summary,
        channels: groups
    };
}
