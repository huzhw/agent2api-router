import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DEFAULTS } from './config.js';
import { withLimiterWriteLock } from './limiterWriteLock.js';
import { GATEWAY_DEFAULT_BALANCE_THRESHOLD, defaultHasBalanceSkip } from './gatewayReserve.js';
import { isCompositeChannelKey, rawChannelIdOf } from '../../shared/accessKey.js';

/**
 * 余额区间限制（迟滞开关）：把「积分攒到上限才放量、一直用到下限再停下攒分」
 * 做成 Router 侧的可持久状态，并把手数的门槛同步到网关的余额跳过限制器。
 *
 * ── 为什么要有它 ────────────────────────────────────────────────
 * 网关原来的余额跳过是「剩余 ≤ 阈值就跳过」的无状态判定：要么阈值定高、
 * 号刚攒一点就被继续派单很快又掉回去，要么定低、每天只能跑固定一点点。
 * 对「每天领一点、积分可累计」的渠道，更好的用法是迟滞：
 * - 攒分阶段（未放量）：余额没到上限 ceil 之前不选这个号，让它安心攒；
 * - 放量阶段（已放量）：一旦读数 ≥ ceil 就打上标记，之后一直可用，
 *   直到余额回落到下限 floor 才取消标记、重新攒分；
 * - 标记按账号持久化（server/data/balance-range.json），**不跨天清零**：
 *   同一天快用完时打上的标记跨天后继续有效，直到真的掉到 floor 以下。
 *
 * ── 两层解耦：Router 只管本侧选路，不自动改网关限制器 ──────────────────
 * ① Router 选路层（evaluate）：每次账号快照重建时按配置来源读数评估迟滞状态，
 *    未放量的号给 blocked=true（registry 把它记成 limited / balanceRange），
 *    放量后只要高于 floor 就照常参与选路 —— 请求尽量留在同一个号上，缓存命中更高；
 * ② 网关限制器完全独立：不排定时写网关任务、保存配置也不自动写网关，
 *    用户在网关手工设的阈值永远不会被本功能定时刷掉。
 *    只有页面主动点「同步到网关」（calibrate('manual')）才写一次：只改「与所选
 *    sourceId 精确匹配」的余额跳过组的 `threshold`，整组带回、不改 sourceId、
 *    不碰其它字段，写后回读核对；找不到对应来源的组只报告跳过、不擅自猜组或新建。
 *
 * ── 配置（routing.balanceRange）────────────────────────────────
 * - enabled：总开关，默认关；
 * - floor / ceil：新加渠道时的默认上下限；
 * - providers：{ <渠道键>: { floor, ceil, sourceId, window, note } }，只有列在这里的渠道参与。
 *   sourceId = 网关限制器来源 id（如 `account` 总积分、`window:...` 额度来源），下拉选择；
 *   window = 旧配置的窗口名标签（未配 sourceId 的存量规则继续按旧规则读数，保证行为不变）。
 *
 * ── 跨接入（2026-12-23 起）────────────────────────────────────────
 * 迟滞状态机原来只服务 Agent2API 网关（registry 在账号快照重建时调 evaluate）。
 * 现在接入层（workbuddy2api 等）的号也要吃同一套判定，所以：
 * - **渠道键带接入前缀**：Agent2API 仍用裸渠道 id（`raccoon-plugin` / `trae`…，
 *   现有配置一个字不动）；接入层用复合键 `接入id::渠道id`（`workbuddy2api::wb`）。
 *   两边同名渠道（`raccoon`）各配各的，互不串。
 * - **状态键带接入前缀**：接入层的号用 `接入id::账号id`，Agent2API 的号继续用裸
 *   账号 id —— 现有 18 个号的放量标记不迁移、不重置。
 * - **网关写阈值只对 Agent2API**：其它接入没有 limiterGroups 可写（红线：
 *   workbuddy2api 零网关写操作），手动同步 / 还原只遍历网关账号清单，接入层的号天然不在里面。
 *
 * 只读快照读数：配了 `sourceId` 的 Agent2API 规则读网关余额快照顶层 `quotaSources` 里
 * 精确匹配该 id 的来源（`account` 即网关算好的总余额）；旧规则读 `usage.windows` / `usage.quotaSources`。
 * 有读数即按迟滞判定，不按读数距今天数判过期（攒分中的号 Router 不派单、积分只增不减，旧读数照判有效）；
 * 读不到有效读数 / 查询失败时判跳过（blocked=true），不拿 0 冒充读数、不清除原放量标记，刷到读数后按原状态恢复。
 */

/** 网关限制器来源 id 最大长度（与网关 groups.rs 的 512 上限一致） */
const MAX_SOURCE_ID_LENGTH = 512;
/** 逐号写入间隔（毫秒） */
const WRITE_GAP_MS = 60;
/** 配置上限：渠道数 / 阈值上限 */
const MAX_PROVIDERS = 200;
const MAX_THRESHOLD = 10000000;
/** 单条渠道备注长度上限（页面备注列用） */
const MAX_NOTE_LENGTH = 200;
/** 状态文件最多留多少条最近校准结果 */
const MAX_ITEMS = 100;
/** 普通读数变化落盘的最小间隔（毫秒）：状态翻转时立刻落盘，其余节流 */
const SAVE_MIN_INTERVAL_MS = 10000;
/** 自动挑窗口时视为「短周期」的窗口时长上限（24 小时） */
const SHORT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 进度与迟滞标记文件（按账号 id 记，重启恢复） */
const STATE_FILE = path.join(DATA_DIR, 'balance-range.json');

/** 配置默认值（唯一真源在 config.js 的 DEFAULTS.routing.balanceRange）。 */
export const BALANCE_RANGE_DEFAULTS = DEFAULTS.routing.balanceRange;

/** 延时：逐号写入之间的间隔。 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 把任意输入转成有限数值；null / undefined / 空串 / 布尔 / 对象 / 非有限值一律返回 null。
 * 不能直接 Number(value)：Number(null) / Number('') 都是 0，会把「没读数」冒充成余额 0。
 */
function finiteNumberOrNull(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'string') {
        const text = value.trim();
        if (!text) {
            return null;
        }
        const number = Number(text);
        return Number.isFinite(number) ? number : null;
    }
    return null;
}

/** 数值归一：非有限 / 越界 / 空值返回 null。 */
function cleanNumber(value, low, high, integer = false) {
    const number = finiteNumberOrNull(value);
    if (number === null) {
        return null;
    }
    if (number < low || number > high) {
        return null;
    }
    if (integer) {
        return Math.round(number);
    }
    return Math.round(number * 100) / 100;
}

/**
 * 校验 / 归一化区间限制配置。
 *
 * 形状：{ enabled, floor, ceil, providers: { <渠道族键>: { floor, ceil, window } } }
 * - floor / ceil 不合法或先后颠倒时回落默认值；单条渠道的区间无效（ceil <= floor）
 *   直接丢弃，不偷偷改成别的数；
 * - window 为空串 = 自动挑窗口。
 */
export function normalizeBalanceRange(input) {
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const defaults = BALANCE_RANGE_DEFAULTS;
    const enabled = source.enabled === true;
    let floor = cleanNumber(source.floor, 0, MAX_THRESHOLD);
    let ceil = cleanNumber(source.ceil, 0, MAX_THRESHOLD);
    if (floor === null) {
        floor = defaults.floor;
    }
    if (ceil === null) {
        ceil = defaults.ceil;
    }
    if (ceil <= floor) {
        floor = defaults.floor;
        ceil = defaults.ceil;
    }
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
        const ruleFloorRaw = cleanNumber(rawRule.floor, 0, MAX_THRESHOLD);
        const ruleCeilRaw = cleanNumber(rawRule.ceil, 0, MAX_THRESHOLD);
        const ruleFloor = ruleFloorRaw === null ? floor : ruleFloorRaw;
        const ruleCeil = ruleCeilRaw === null ? ceil : ruleCeilRaw;
        if (ruleCeil <= ruleFloor) {
            continue;
        }
        let window = '';
        if (typeof rawRule.window === 'string') {
            window = rawRule.window.trim().slice(0, 64);
        }
        let sourceId = '';
        if (typeof rawRule.sourceId === 'string') {
            sourceId = rawRule.sourceId.trim().slice(0, MAX_SOURCE_ID_LENGTH);
        }
        let note = '';
        if (typeof rawRule.note === 'string') {
            note = rawRule.note.trim().slice(0, MAX_NOTE_LENGTH);
        }
        providers[provider] = { floor: ruleFloor, ceil: ruleCeil, window, sourceId, note };
        count += 1;
    }
    return { enabled, floor, ceil, providers };
}

/**
 * 严格校验保存入参（只用于 PUT 保存；读库 / 旧配置仍走宽松 normalizeBalanceRange）。
 *
 * 与 normalize 的区别：空值、非有限数、超上限、ceil <= floor、
 * 渠道数超上限都明确报错，不静默回落默认值或丢弃条目 —— 否则页面清空 floor 一保存
 * 就变 0。支持同一渠道族下的不同子渠道分开配置（如 `trae` 与 `trae-cn` 各配各的来源）。
 *
 * @param {object} input 请求体里的 balanceRange 配置
 * @param {object} [_options] 保留入参兼容旧调用（不再按族拦截多条配置）
 * @returns {string[]} 错误文案列表（空数组 = 通过）
 */
export function validateBalanceRangeInput(input, _options = {}) {
    const errors = [];
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return ['配置格式不对：balanceRange 必须是对象'];
    }
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
        errors.push('enabled 必须是布尔值');
    }
    /** 严格解析一个数值字段：没给用默认；给了就必须是非空有限数且在 [0, MAX_THRESHOLD]。 */
    const strictNumber = (value, fallback, label) => {
        if (value === undefined) {
            return fallback;
        }
        if (value === null || value === '' || (typeof value === 'string' && value.trim() === '')) {
            errors.push(`${label} 不能为空`);
            return fallback;
        }
        if (typeof value !== 'number' && typeof value !== 'string') {
            errors.push(`${label} 必须是数字`);
            return fallback;
        }
        const number = Number(value);
        if (!Number.isFinite(number)) {
            errors.push(`${label} 必须是有限数字`);
            return fallback;
        }
        if (number < 0 || number > MAX_THRESHOLD) {
            errors.push(`${label} 超出允许范围（0–${MAX_THRESHOLD}）`);
            return fallback;
        }
        return Math.round(number * 100) / 100;
    };
    const floor = strictNumber(input.floor, BALANCE_RANGE_DEFAULTS.floor, '默认下限 floor');
    const ceil = strictNumber(input.ceil, BALANCE_RANGE_DEFAULTS.ceil, '默认上限 ceil');
    if (ceil <= floor) {
        errors.push('默认上限 ceil 必须大于默认下限 floor');
    }
    if (input.providers === undefined) {
        return errors;
    }
    if (!input.providers || typeof input.providers !== 'object' || Array.isArray(input.providers)) {
        errors.push('providers 必须是对象');
        return errors;
    }
    const entries = Object.entries(input.providers);
    if (entries.length > MAX_PROVIDERS) {
        errors.push(`渠道数超过上限（最多 ${MAX_PROVIDERS} 个）`);
    }
    for (const [rawKey, rawRule] of entries) {
        const provider = String(rawKey ?? '').trim();
        const label = provider || '（空渠道名）';
        if (!provider || provider.length > 128) {
            errors.push(`渠道键不合法：${label}`);
            continue;
        }
        if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
            errors.push(`${label}：区间配置必须是对象`);
            continue;
        }
        const ruleFloor = strictNumber(rawRule.floor, floor, `${label} 下限 floor`);
        const ruleCeil = strictNumber(rawRule.ceil, ceil, `${label} 上限 ceil`);
        if (ruleCeil <= ruleFloor) {
            errors.push(`${label}：上限 ceil 必须大于下限 floor`);
        }
        if (rawRule.window !== undefined && typeof rawRule.window !== 'string') {
            errors.push(`${label}：窗口名必须是字符串`);
        } else if (typeof rawRule.window === 'string' && rawRule.window.trim().length > 64) {
            errors.push(`${label}：窗口名最长 64 字`);
        }
        if (rawRule.sourceId !== undefined && typeof rawRule.sourceId !== 'string') {
            errors.push(`${label}：来源（sourceId）必须是字符串`);
        } else if (typeof rawRule.sourceId === 'string') {
            const sid = rawRule.sourceId.trim();
            if (sid.length > MAX_SOURCE_ID_LENGTH) {
                errors.push(`${label}：来源（sourceId）最长 ${MAX_SOURCE_ID_LENGTH} 字`);
            }
            // 本地用量保护是 token / 次数计数，不是余额积分，不能拿来比 floor / ceil
            if (sid === 'local') {
                errors.push(`${label}：「本地用量保护」不是余额来源，不能配区间限制`);
            }
        }
        if (rawRule.note !== undefined && typeof rawRule.note !== 'string') {
            errors.push(`${label}：备注必须是字符串`);
        } else if (typeof rawRule.note === 'string' && rawRule.note.trim().length > MAX_NOTE_LENGTH) {
            errors.push(`${label}：备注最长 ${MAX_NOTE_LENGTH} 字`);
        }
    }
    return errors;
}

/**
 * windows 里挑不到时回退读 quotaSources：trae / AutoClaw 这类渠道的额度读数
 * 只挂在 quotaSources 上（如「积分池」「账号主额度」），没有 windows。
 * 自动模式取第一条有数值的绝对额度（跳过百分比与无限额度），不累加多个来源。
 *
 * @param {object} usage registry 归一后的 usage 视图
 * @param {string} windowName 配置的窗口名（匹配 label 或 id，空串 = 第一条）
 * @returns {{remaining:number, window:string, unit:string}|null}
 */
function pickQuotaSourceReading(usage, windowName = '') {
    const sources = Array.isArray(usage.quotaSources) ? usage.quotaSources : [];
    const want = String(windowName ?? '').trim().toLowerCase();
    for (const source of sources) {
        if (!source || typeof source !== 'object' || source.unlimited === true) {
            continue;
        }
        const remaining = finiteNumberOrNull(source.remaining);
        if (remaining === null) {
            continue;
        }
        const label = String(source.label ?? '').trim().toLowerCase();
        const id = String(source.id ?? '').trim().toLowerCase();
        if (want && label !== want && id !== want) {
            continue;
        }
        const unit = String(source.unit ?? '').trim();
        // 百分比不是绝对额度：自动挑和显式指定窗口都不拿它和绝对 floor/ceil 比
        if (unit === '%') {
            continue;
        }
        let window = String(source.label ?? '').trim();
        if (!window) {
            window = String(source.id ?? '').trim();
        }
        return { remaining, window, unit };
    }
    return null;
}

/**
 * 从余额快照视图里挑出区间限制要看的窗口读数。
 *
 * 优先读 windows（按窗口名或自动挑非 aside / 非百分比 / 非 24 小时内重置的上限窗口）；
 * windows 里没有可用的，再回退读 quotaSources（trae / AutoClaw 只有这一份读数）。
 *
 * @param {object} usage registry 归一后的 usage 视图
 * @param {string} windowName 配置的窗口名（空串 = 自动挑）
 * @param {number} now 当前时刻（毫秒，自动挑窗口判短周期用）
 * @returns {{remaining:number, window:string, unit:string}|null}
 */
export function pickRangeReading(usage, windowName = '', now = Date.now()) {
    if (!usage || usage.error) {
        return null;
    }
    if (usage.unlimited === true) {
        return null;
    }
    const windows = Array.isArray(usage.windows) ? usage.windows : [];
    const want = String(windowName ?? '').trim().toLowerCase();
    if (want) {
        for (const row of windows) {
            if (!row || row.unlimited === true) {
                continue;
            }
            const win = String(row.window ?? '').trim().toLowerCase();
            const label = String(row.label ?? '').trim().toLowerCase();
            if (win !== want && label !== want) {
                continue;
            }
            const remaining = finiteNumberOrNull(row.remaining);
            if (remaining === null) {
                continue;
            }
            // 显式窗口同样拒绝百分比读数，避免把 80% 和绝对阈值直接比较
            const unit = String(row.unit ?? '').trim();
            if (unit === '%') {
                continue;
            }
            let window = String(row.window ?? '').trim();
            if (!window) {
                window = String(row.label ?? '').trim();
            }
            return { remaining, window, unit };
        }
        return pickQuotaSourceReading(usage, want);
    }
    for (const row of windows) {
        if (!row || row.aside === true || row.unlimited === true) {
            continue;
        }
        const unit = String(row.unit ?? '').trim();
        if (unit === '%') {
            continue;
        }
        const remaining = finiteNumberOrNull(row.remaining);
        if (remaining === null) {
            continue;
        }
        const resetsAt = Number(row.resetsAt);
        if (Number.isFinite(resetsAt) && resetsAt > now && resetsAt - now <= SHORT_WINDOW_MS) {
            continue;
        }
        let window = String(row.window ?? '').trim();
        if (!window) {
            window = String(row.label ?? '').trim();
        }
        return { remaining, window, unit };
    }
    return pickQuotaSourceReading(usage, '');
}

/**
 * 迟滞状态机（纯函数）：
 * - 未放量 + 读数 ≥ ceil → 放量（打上标记）；
 * - 已放量 + 读数 ≤ floor → 取消放量（重新攒分）；
 * - 其余保持原状态。
 *
 * @returns {{armed:boolean, changed:boolean, event:string}}
 */
export function nextRangeState(prevArmed, remaining, floor, ceil) {
    const armed = prevArmed === true;
    if (!armed && remaining >= ceil) {
        return { armed: true, changed: true, event: 'arm' };
    }
    if (armed && remaining <= floor) {
        return { armed: false, changed: true, event: 'disarm' };
    }
    return { armed, changed: false, event: '' };
}

/** 判断一个条件是不是「余额下限跳过」：metric=remaining、lt/lte、不限定模型。 */
export function isBalanceRemainingCondition(condition) {
    if (!condition || typeof condition !== 'object') {
        return false;
    }
    if (String(condition.metric ?? '') !== 'remaining') {
        return false;
    }
    const comparison = String(condition.comparison ?? '');
    if (comparison !== 'lt' && comparison !== 'lte') {
        return false;
    }
    const models = Array.isArray(condition.models) ? condition.models : [];
    return models.length === 0;
}

/**
 * 在一组 limiterGroups 里找「余额跳过」条件组。
 *
 * 只认单条件组（多条件组的 AND/OR 语义混着改会把整组误算）；配了窗口名时
 * 必须命中来源标签或 sourceId 后缀，避免改错成 Token / 其它窗口的规则。
 *
 * @param {Array} groups 网关账号原样的 limiterGroups
 * @param {string} windowName 配置的窗口名（空串 = 取第一个余额跳过组）
 * @returns {{groupIndex:number, conditionIndex:number}|null}
 */
export function findBalanceSkipGroup(groups, windowName = '') {
    if (!Array.isArray(groups)) {
        return null;
    }
    const want = String(windowName ?? '').trim().toLowerCase();
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
        const group = groups[groupIndex];
        if (!group || typeof group !== 'object') {
            continue;
        }
        // 停用的条件组网关不会执行：不把它当命中，避免校准「写成功但实际不拦」
        if (group.enabled === false) {
            continue;
        }
        if (String(group.action ?? '') !== 'skip') {
            continue;
        }
        const conditions = Array.isArray(group.conditions) ? group.conditions : [];
        if (conditions.length !== 1) {
            continue;
        }
        const condition = conditions[0];
        if (!isBalanceRemainingCondition(condition)) {
            continue;
        }
        if (!want) {
            return { groupIndex, conditionIndex: 0 };
        }
        const label = String(condition.source?.label ?? '').trim().toLowerCase();
        const sourceId = String(condition.sourceId ?? '').trim().toLowerCase();
        if (label === want) {
            return { groupIndex, conditionIndex: 0 };
        }
        if (sourceId === want || sourceId.endsWith(`:${want}`)) {
            return { groupIndex, conditionIndex: 0 };
        }
    }
    return null;
}

/**
 * 按网关限制器来源 id（`sourceId`）精确挑读数。
 *
 * 数据源是网关 `/api/accounts/usage/snapshot` 顶层的 `quotaSources[账号 id]`（网关 `rows_for` 结果），
 * 与网关限制器计算 `sourceId` 口径一致：
 * - `sourceId = 'account'` → 取 `id === 'account'` 那一行的 `remaining`（账号主余额 / 总积分）；
 * - `sourceId = 'window:...'` → 只认 `source.id` 完全相等的那一行，绝不按 label 取第一片礼包；
 * - `local` / `localOnly` / 百分比（`unit === '%'`）/ 无限额度来源一律不参与；
 * - 找不到对应来源或 `remaining` 非有限数返回 null（缺读数按 `04-06` 判跳过，绝不拿 0 冒充）。
 *
 * @param {Array} sources 网关快照 `quotaSources[accountId]` 数组
 * @param {string} sourceId 网关限制器来源 id
 * @returns {{remaining:number, window:string, unit:string, sourceId:string}|null}
 */
export function pickSourceReadingBySourceId(sources, sourceId) {
    let want = '';
    if (typeof sourceId === 'string') {
        want = sourceId.trim();
    }
    if (!want || want === 'local' || !Array.isArray(sources)) {
        return null;
    }
    for (const source of sources) {
        if (!source || typeof source !== 'object' || source.unlimited === true) {
            continue;
        }
        if (source.localOnly === true) {
            continue;
        }
        let id = '';
        if (typeof source.id === 'string') {
            id = source.id.trim();
        }
        if (id !== want) {
            continue;
        }
        const unit = String(source.unit ?? '').trim();
        if (unit === '%') {
            continue;
        }
        const remaining = finiteNumberOrNull(source.remaining);
        if (remaining === null) {
            continue;
        }
        let label = '';
        if (typeof source.label === 'string') {
            label = source.label.trim();
        }
        if (!label) {
            label = want;
        }
        return { remaining, window: label, unit, sourceId: want };
    }
    return null;
}

/**
 * 收集一个账号在网关当前**实际生效的「余额低于阈值跳过」限制额度**（只读展示用，不受 Router 所选来源限制）。
 *
 * 只取 `enabled !== false` + `action === 'skip'` + 单条件 `metric=remaining` 且 `lt/lte` 的规则，
 * 把阈值、比较符、来源 id 与来源中文名一起带出来，供页面如实标注「网关限制器的限制额度」——
 * 即使 Router 区间选的来源与网关限制器来源不同，也照样把网关真实额度显示出来，不显示成「无规则」。
 *
 * @param {Array|null} groups 网关 limiterGroups（null = 快照未同步到）
 * @param {Array} sources 网关 `quotaSources[accountId]`（用于把 sourceId 翻译成人话 label 和单位）
 * @param {string} [fallbackUnit] 单位兜底（账号主额度单位）
 * @returns {Array<{threshold:number, comparison:string, sourceId:string, label:string, unit:string}>}
 */
export function collectGatewayBalanceLimits(groups, sources, fallbackUnit = '') {
    const out = [];
    if (!Array.isArray(groups)) {
        return out;
    }
    const sourceList = Array.isArray(sources) ? sources : [];
    for (const group of groups) {
        if (!group || typeof group !== 'object' || group.enabled === false) {
            continue;
        }
        if (String(group.action ?? '') !== 'skip') {
            continue;
        }
        const conditions = Array.isArray(group.conditions) ? group.conditions : [];
        if (conditions.length !== 1) {
            continue;
        }
        const condition = conditions[0];
        if (!isBalanceRemainingCondition(condition)) {
            continue;
        }
        const threshold = finiteNumberOrNull(condition.threshold);
        if (threshold === null) {
            continue;
        }
        let sourceId = String(condition.sourceId ?? '').trim();
        let wantId = sourceId;
        if (!wantId) {
            wantId = 'account';
        }
        let label = '';
        let unit = '';
        for (const source of sourceList) {
            if (!source || typeof source !== 'object') {
                continue;
            }
            if (String(source.id ?? '').trim() === wantId) {
                label = String(source.label ?? '').trim();
                unit = String(source.unit ?? '').trim();
                break;
            }
        }
        if (!label) {
            if (wantId === 'account') {
                label = '总积分';
            } else {
                label = wantId;
            }
        }
        if (!unit && wantId === 'account') {
            unit = fallbackUnit;
        }
        out.push({
            threshold,
            comparison: String(condition.comparison ?? 'lte'),
            sourceId: wantId,
            label,
            unit
        });
    }
    return out;
}

/**
 * 按网关来源 id 精确找「余额下限跳过」条件组（只认单条件、启用中、action=skip）。
 *
 * 与网关 `evaluate.rs` 一致：`sourceId` 为 `'account'` 时同时认条件上的 `'account'` 与空串 `''`
 * （网关把空 `sourceId` 当主额度处理）；其余来源必须 `condition.sourceId === sourceId` 完全相等。
 * 找不到返回 null，**绝不兜底抓第一个余额跳过组**（防止改错用户别的来源规则）。
 *
 * @param {Array} groups 网关账号原样的 limiterGroups
 * @param {string} sourceId 网关来源 id
 * @returns {{groupIndex:number, conditionIndex:number}|null}
 */
export function findBalanceSkipGroupBySourceId(groups, sourceId) {
    if (!Array.isArray(groups)) {
        return null;
    }
    let want = '';
    if (typeof sourceId === 'string') {
        want = sourceId.trim();
    }
    if (!want) {
        return null;
    }
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
        const group = groups[groupIndex];
        if (!group || typeof group !== 'object' || group.enabled === false) {
            continue;
        }
        if (String(group.action ?? '') !== 'skip') {
            continue;
        }
        const conditions = Array.isArray(group.conditions) ? group.conditions : [];
        if (conditions.length !== 1) {
            continue;
        }
        const condition = conditions[0];
        if (!isBalanceRemainingCondition(condition)) {
            continue;
        }
        const condSourceId = String(condition.sourceId ?? '').trim();
        if (want === 'account') {
            if (condSourceId === 'account' || condSourceId === '') {
                return { groupIndex, conditionIndex: 0 };
            }
            continue;
        }
        if (condSourceId === want) {
            return { groupIndex, conditionIndex: 0 };
        }
    }
    return null;
}

/**
 * 按当前额度快照的 quotaSources 找出条件下标（如 Credits）此刻对应的来源 id。
 * 只按标签精确匹配；找不到返回空串（不猜、不改 sourceId）。
 */
export function expectedSourceIdOf(usage, condition, windowName = '') {
    const sources = Array.isArray(usage?.quotaSources) ? usage.quotaSources : [];
    if (sources.length === 0) {
        return '';
    }
    const label = String(condition?.source?.label ?? windowName ?? '').trim().toLowerCase();
    if (!label) {
        return '';
    }
    for (const source of sources) {
        if (!source || typeof source !== 'object') {
            continue;
        }
        const sourceLabel = String(source.label ?? '').trim().toLowerCase();
        if (sourceLabel !== label) {
            continue;
        }
        const id = String(source.id ?? '').trim();
        if (id) {
            return id;
        }
    }
    return '';
}

/** 深拷贝条件组：写网关前只动副本，失败不影响原对象。 */
export function cloneGroups(groups) {
    return JSON.parse(JSON.stringify(Array.isArray(groups) ? groups : []));
}

/** 空的状态文件形状。 */
function emptyState() {
    return {
        updatedAt: 0,
        accounts: {},
        gateway: {
            lastAt: 0,
            lastOk: null,
            lastDetail: '',
            mode: '',
            counts: { done: 0, unchanged: 0, skipped: 0, failed: 0 },
            items: []
        }
    };
}

/** 归一化网关执行结果块（拿不到字段按空值补齐）。 */
function normalizeGatewayState(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const countsRaw = source.counts && typeof source.counts === 'object' && !Array.isArray(source.counts)
        ? source.counts
        : {};
    return {
        lastAt: Number(source.lastAt) || 0,
        lastOk: source.lastOk === true ? true : (source.lastOk === false ? false : null),
        lastDetail: typeof source.lastDetail === 'string' ? source.lastDetail : '',
        mode: typeof source.mode === 'string' ? source.mode : '',
        counts: {
            done: Number(countsRaw.done) || 0,
            unchanged: Number(countsRaw.unchanged) || 0,
            skipped: Number(countsRaw.skipped) || 0,
            failed: Number(countsRaw.failed) || 0
        },
        items: Array.isArray(source.items) ? source.items.slice(-MAX_ITEMS) : []
    };
}

/** 归一化状态文件里的单号条目（坏字段丢弃，按默认值补齐）。 */
function normalizeAccountEntry(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const armed = raw.armed === true;
    return {
        armed,
        armedAt: Number(raw.armedAt) || 0,
        disarmedAt: Number(raw.disarmedAt) || 0,
        floor: Number.isFinite(Number(raw.floor)) ? Number(raw.floor) : 0,
        ceil: Number.isFinite(Number(raw.ceil)) ? Number(raw.ceil) : 0,
        window: typeof raw.window === 'string' ? raw.window : '',
        sourceId: typeof raw.sourceId === 'string' ? raw.sourceId : '',
        lastRemaining: raw.lastRemaining === null || raw.lastRemaining === undefined
            ? null
            : (Number.isFinite(Number(raw.lastRemaining)) ? Number(raw.lastRemaining) : null),
        lastAt: Number(raw.lastAt) || 0,
        lastUnit: typeof raw.lastUnit === 'string' ? raw.lastUnit : '',
        gateway: raw.gateway && typeof raw.gateway === 'object' && !Array.isArray(raw.gateway)
            ? { ...raw.gateway }
            : null
    };
}

/**
 * 创建余额区间限制模块。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（现读 routing.balanceRange）
 * @param {object} options.client 网关客户端（accounts / usageSnapshot / updateAccountLimiterGroups）
 * @param {Function} [options.logLine] 日志
 * @param {string} [options.stateFile] 状态文件（测试注入）
 * @param {Function} [options.familyKeyOf] 渠道 id → 族键
 * @param {Function} [options.providerDefaultLimiters] 渠道 id → 插件缺省限制器声明（还原到缺省口径用）
 * @param {Function} [options.quotaSourcesOf] accountId → 网关限制器来源数组（registry 内存快照，只读）
 * @param {Function} [options.limiterGroupsOf] accountId → 网关当前生效 limiterGroups（registry 内存快照，只读）
 */
export function createBalanceRange({
    config,
    client,
    logLine = () => {},
    stateFile = STATE_FILE,
    familyKeyOf = null,
    providerDefaultLimiters = null,
    quotaSourcesOf = null,
    limiterGroupsOf = null
}) {
    let running = false;
    let restoring = false;
    let generation = 0;
    let lastSaveAt = 0;
    let state = loadState();

    /**
     * 渠道 id → 族键（配置与读数归属都按族算）。
     *
     * 复合键（`接入id::渠道id`）走接入族的族表，裸 id 走 Agent2API 的裸族表 ——
     * 两套族表各管各的，同名渠道（Agent2API 的 `raccoon` 与 hub 的 `raccoon`）
     * 不会归到同一个族，也不会互相顶掉对方的配置。
     *
     * @param {string} provider 裸渠道 id 或复合渠道键
     * @returns {string} 族键
     */
    function fam(provider) {
        const id = String(provider ?? '');
        if (typeof familyKeyOf !== 'function') {
            return id;
        }
        return familyKeyOf(id) || id;
    }

    /**
     * 状态文件里的账号键：接入层的号带接入前缀，Agent2API 的号保持裸 id。
     *
     * 为什么不统一加前缀：Agent2API 现有 18 个号的放量标记已经落在裸 id 上，
     * 改键等于把它们全部重置成「攒分中」，等于让这批号当天全部停选。
     * 两边各用各的命名空间就不会撞（接入层账号 id 是 uid，与网关 account id 形态不同，
     * 但仍按接入前缀隔离最稳）。
     *
     * @param {object} account 账号对象（含 id / provider / accessId）
     * @returns {string} 状态键
     */
    function stateKeyOf(account) {
        const id = String(account?.id ?? '');
        const accessId = String(account?.accessId ?? '').trim();
        if (accessId && accessId !== 'agent2api') {
            return `${accessId}::${id}`;
        }
        return id;
    }

    /**
     * 渠道配置键：Agent2API 的渠道用裸 id，接入层的渠道用复合键。
     *
     * 注意：接入层合并视图里的 `account.provider` **已经是复合键**（hub 合并时拼好的），
     * 这里不能再拼接入前缀（会变成 `workbuddy2api::workbuddy2api::wb`）。
     * Agent2API 在合并视图里也是复合键，但它沿用**裸渠道 id**做配置键 ——
     * 现有配置（`raccoon-plugin` / `trae` / `meoo`…）一个字不动，也不与接入层同名渠道串。
     *
     * @param {object} account 账号对象
     * @returns {string} 配置键
     */
    function configKeyOf(account) {
        const provider = String(account?.provider ?? '');
        const accessId = String(account?.accessId ?? '').trim();
        // Agent2API：裸渠道 id（registry 层没有 accessId，合并视图里有 accessId='agent2api'）
        if (accessId === 'agent2api') {
            return rawChannelIdOf(provider);
        }
        // 接入层：复合键原样用
        if (isCompositeChannelKey(provider)) {
            return provider;
        }
        if (accessId) {
            return `${accessId}::${provider}`;
        }
        return provider;
    }

    /** 读状态文件；坏文件按空处理（不因为一个坏文件把功能停掉）。 */
    function loadState() {
        try {
            const text = fs.readFileSync(stateFile, 'utf8');
            const parsed = JSON.parse(text);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return emptyState();
            }
            const accounts = {};
            if (parsed.accounts && typeof parsed.accounts === 'object' && !Array.isArray(parsed.accounts)) {
                for (const [id, raw] of Object.entries(parsed.accounts)) {
                    const entry = normalizeAccountEntry(raw);
                    if (id && entry) {
                        accounts[id] = entry;
                    }
                }
            }
            const gatewayRaw = parsed.gateway && typeof parsed.gateway === 'object' && !Array.isArray(parsed.gateway)
                ? parsed.gateway
                : {};
            return {
                updatedAt: Number(parsed.updatedAt) || 0,
                accounts,
                gateway: normalizeGatewayState(gatewayRaw)
            };
        } catch {
            return emptyState();
        }
    }

    /** 写状态文件：先写临时文件再改名，避免进程中途挂掉留下半截 JSON。 */
    function saveState() {
        try {
            state.updatedAt = Date.now();
            const tmp = `${stateFile}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
            fs.renameSync(tmp, stateFile);
            lastSaveAt = Date.now();
        } catch (error) {
            logLine('range', `区间限制状态写入失败：${error.message}`);
        }
    }

    /** 读配置（每次现读，页面保存后立即生效）。 */
    function settings() {
        return normalizeBalanceRange(config.routing?.balanceRange);
    }

    /**
     * 查找一个账号适用的区间规则：**精确渠道键优先，族键兜底**。
     *
     * 为什么支持精确渠道优先：同一个族下的子渠道在网关限制器里可能用不同来源
     * （例如 `trae` 用 `credits_pool`、`trae-cn` 用 `window:script:Credits`），
     * 允许分别配 `providers.trae` 与 `providers['trae-cn']` 后各吃各的来源与上下限。
     * 只配了族键的老配置（如 `autoclaw` 覆盖 `autoclaw-intl`）走族键兜底，行为不变。
     *
     * @returns {{key:string, rule:object|null}} key 为命中的配置键（用于展示与汇总归属），未命中时 rule=null
     */
    function findRuleForAccount(conf, provider, configKey) {
        let providers = {};
        if (conf && conf.providers && typeof conf.providers === 'object') {
            providers = conf.providers;
        }
        if (configKey && Object.prototype.hasOwnProperty.call(providers, configKey)) {
            return { key: configKey, rule: providers[configKey] };
        }
        if (provider && Object.prototype.hasOwnProperty.call(providers, provider)) {
            return { key: provider, rule: providers[provider] };
        }
        const famKey = fam(configKey || provider);
        if (famKey && Object.prototype.hasOwnProperty.call(providers, famKey)) {
            return { key: famKey, rule: providers[famKey] };
        }
        return { key: '', rule: null };
    }

    /**
     * 这条规则是否走「网关来源精确读数」：配了 sourceId 且属于 Agent2API 网关的号才走。
     * 接入层（workbuddy2api 等）没有网关 quotaSources，继续走自己的 window 读数。
     */
    function useGatewaySourceId(account, rule) {
        if (!rule.sourceId) {
            return false;
        }
        const accessId = String(account?.accessId ?? '').trim();
        if (accessId && accessId !== 'agent2api') {
            return false;
        }
        return true;
    }

    /** 按规则读一次区间读数（纯内存快照，不做 IO）。 */
    function ruleReading(account, usage, rule, now) {
        if (useGatewaySourceId(account, rule)) {
            if (usage && usage.error) {
                return null;
            }
            let sources = [];
            if (typeof quotaSourcesOf === 'function') {
                const rows = quotaSourcesOf(String(account?.id ?? ''));
                if (Array.isArray(rows)) {
                    sources = rows;
                }
            }
            return pickSourceReadingBySourceId(sources, rule.sourceId);
        }
        return pickRangeReading(usage, rule.window, now);
    }

    /** 取来源展示名（页面「来源」列展示用）：优先来源 label，退回 sourceId 或旧 window。 */
    function ruleWindowLabel(account, rule) {
        if (useGatewaySourceId(account, rule)) {
            if (typeof quotaSourcesOf === 'function') {
                const sources = quotaSourcesOf(String(account?.id ?? ''));
                if (Array.isArray(sources)) {
                    for (const source of sources) {
                        if (source && String(source.id ?? '').trim() === rule.sourceId) {
                            const label = String(source.label ?? '').trim();
                            if (label) {
                                return label;
                            }
                        }
                    }
                }
            }
            return rule.sourceId;
        }
        return rule.window;
    }

    /**
     * 手动同步写网关时定位要改的组：只认明确指定的来源（sourceId 或旧 window 标签），
     * 旧「自动」配置（两者皆空）不认组，防止抓错用户别的来源规则。
     */
    function findWritableGroup(groups, rule) {
        if (rule.sourceId) {
            return findBalanceSkipGroupBySourceId(groups, rule.sourceId);
        }
        if (rule.window) {
            return findBalanceSkipGroup(groups, rule.window);
        }
        return null;
    }

    /** 取定位到的条件对象（带边界保护，找不到返回 null）。 */
    function conditionAt(groups, found) {
        if (!Array.isArray(groups) || !found) {
            return null;
        }
        const group = groups[found.groupIndex];
        if (!group || !Array.isArray(group.conditions)) {
            return null;
        }
        const condition = group.conditions[found.conditionIndex];
        if (!condition || typeof condition !== 'object') {
            return null;
        }
        return condition;
    }

    /**
     * 估算一个账号此刻的区间判定（纯读，幂等副作用只落状态文件）。
     * 供 registry 的 withQuotaSignals（Agent2API）与接入层账号快照重建调用；
     * 未配置 / 关了 / 读不到读数时返回 null。
     *
     * @param {object} account 账号对象（含 id / provider / 可选 accessId）
     * @param {object|null} usage 余额快照视图（registry 的 usage 或适配器给的 usage）
     * @param {number} [now]
     * @returns {object|null}
     */
    function evaluate(account, usage, now = Date.now()) {
        const id = String(account?.id ?? '');
        const provider = String(account?.provider ?? '');
        if (!id || !provider) {
            return null;
        }
        const conf = settings();
        if (!conf.enabled) {
            return null;
        }
        // 配置键：接入层用复合键（workbuddy2api::wb），Agent2API 用裸渠道 id
        const configKey = configKeyOf(account);
        // 族键：配置键按族归并后的键（仅用于返回展示标识；规则查找走精确渠道键优先、族键兜底）
        const famKey = fam(configKey);
        const rule = findRuleForAccount(conf, provider, configKey).rule;
        if (!rule) {
            return null;
        }
        // 状态键：接入层带接入前缀，Agent2API 保持裸账号 id
        const stateKey = stateKeyOf(account);
        const reading = ruleReading(account, usage, rule, now);
        const readingAtRaw = finiteNumberOrNull(usage?.at);
        let readingAt = 0;
        if (readingAtRaw !== null && readingAtRaw > 0) {
            readingAt = readingAtRaw;
        }
        // 只有「读不到有效读数」（含查询失败导致快照无读数）才算 unknown 并判跳过；
        // 不按读数距今天数判过期 —— 每晚关机必超 6 小时，且攒分号不派单、积分只增不减，旧读数照判有效
        if (!reading) {
            const existing = state.accounts[stateKey] ?? null;
            let queryError = false;
            if (usage && usage.error) {
                queryError = true;
            }
            let windowName = ruleWindowLabel(account, rule);
            let unit = '';
            let note = '';
            let accessId = 'agent2api';
            let armed = false;
            if (rule.note) {
                note = rule.note;
            }
            if (account && account.accessId) {
                accessId = String(account.accessId);
            }
            if (existing) {
                if (!windowName && existing.window) {
                    windowName = existing.window;
                }
                if (existing.lastUnit) {
                    unit = existing.lastUnit;
                }
                if (existing.armed === true) {
                    armed = true;
                }
            }
            return {
                enabled: true,
                provider: famKey,
                configKey,
                accessId,
                sourceId: rule.sourceId,
                window: windowName,
                remaining: null,
                unit,
                floor: rule.floor,
                ceil: rule.ceil,
                note,
                // 保留原放量标记但暂跳过：不拿 0 冒充读数，刷到有效读数后按原标记继续迟滞
                armed,
                blocked: true,
                unknown: true,
                queryError,
                readingMissing: true,
                readingAt
            };
        }
        let entry = state.accounts[stateKey];
        if (!entry) {
            entry = normalizeAccountEntry({
                armed: false,
                floor: rule.floor,
                ceil: rule.ceil,
                window: rule.window,
                sourceId: rule.sourceId
            });
            state.accounts[stateKey] = entry;
        }
        let changed = false;
        let fieldsChanged = false;
        const readingUnit = String(reading.unit ?? '');
        // 读数来源 / 窗口 / 单位变了（换选来源、插件升级、窗口顺序变化）：旧放量标记不跨来源沿用，重新评估
        let sourceChanged = false;
        if (useGatewaySourceId(account, rule)) {
            sourceChanged = entry.sourceId !== rule.sourceId;
        } else {
            sourceChanged = entry.window !== reading.window;
        }
        let unitChanged = false;
        if (entry.lastUnit && readingUnit && entry.lastUnit !== readingUnit) {
            unitChanged = true;
        }
        if (entry.lastAt > 0 && (sourceChanged || unitChanged)) {
            const previousWindow = entry.window || '（空）';
            const previousUnit = entry.lastUnit || '（空）';
            if (entry.armed) {
                entry.armed = false;
                entry.disarmedAt = now;
                changed = true;
                logLine('range', `区间限制读数来源变化（${previousWindow}/${previousUnit} → ${reading.window}/${readingUnit || '（空）'}），${provider} ${account.name ?? id} 重新评估`);
            }
            entry.window = reading.window;
            entry.sourceId = rule.sourceId;
            entry.lastUnit = readingUnit;
            fieldsChanged = true;
        }
        const transition = nextRangeState(entry.armed === true, reading.remaining, rule.floor, rule.ceil);
        if (transition.changed) {
            entry.armed = transition.armed;
            if (transition.armed) {
                entry.armedAt = now;
            } else {
                entry.disarmedAt = now;
            }
            changed = true;
            fieldsChanged = true;
            logLine('range', `区间限制${transition.armed ? '放量' : '停选'}：${provider} ${account.name ?? id} 余额 ${reading.remaining}（区间 ${rule.floor}–${rule.ceil}）`);
        }
        if (entry.floor !== rule.floor || entry.ceil !== rule.ceil
            || entry.window !== reading.window || entry.sourceId !== rule.sourceId || entry.lastUnit !== readingUnit) {
            entry.floor = rule.floor;
            entry.ceil = rule.ceil;
            entry.window = reading.window;
            entry.sourceId = rule.sourceId;
            entry.lastUnit = readingUnit;
            fieldsChanged = true;
        }
        if (entry.lastRemaining !== reading.remaining) {
            entry.lastRemaining = reading.remaining;
            fieldsChanged = true;
        }
        entry.lastAt = now;
        if (changed) {
            // 状态翻转必须立刻落盘：重启后不能把「已放量」误判回攒分
            saveState();
        } else if (fieldsChanged && now - lastSaveAt >= SAVE_MIN_INTERVAL_MS) {
            saveState();
        }
        return {
            enabled: true,
            provider: famKey,
            configKey,
            accessId: String(account?.accessId ?? '') || 'agent2api',
            sourceId: rule.sourceId,
            window: reading.window,
            remaining: reading.remaining,
            unit: reading.unit,
            floor: rule.floor,
            ceil: rule.ceil,
            note: rule.note || '',
            armed: transition.armed,
            blocked: !transition.armed,
            unknown: false,
            queryError: false,
            readingMissing: false,
            readingAt
        };
    }

    /** 把一个号的手动同步记录并入状态（底稿供还原用；页面展示的网关当前值实时从快照读）。 */
    function setAccountGateway(accountId, rule, gateway) {
        let entry = state.accounts[accountId];
        if (!entry) {
            entry = normalizeAccountEntry({
                armed: false,
                floor: rule.floor,
                ceil: rule.ceil,
                window: rule.window,
                sourceId: rule.sourceId
            });
            state.accounts[accountId] = entry;
        }
        entry.floor = rule.floor;
        entry.ceil = rule.ceil;
        // 配置窗口为空时保留 evaluate 记下的实际读数窗口，别被空串覆盖
        if (rule.window) {
            entry.window = rule.window;
        }
        entry.sourceId = rule.sourceId;
        entry.gateway = gateway;
    }

    /** 这个号的网关阈值是否归本功能管（写过 / 有底稿 / 老版本校准记录；还原后 written=false 算已交回）。 */
    function isGatewayManaged(entry) {
        const gateway = entry?.gateway;
        if (!gateway || typeof gateway !== 'object') {
            return false;
        }
        if (gateway.written === false) {
            return false;
        }
        return gateway.written === true || gateway.ok === true || gateway.base != null;
    }

    /**
     * 记下「我们第一次动这个号之前，网关原来的余额跳过组长什么样」。
     * 还原时按这份底稿把原值写回去；没有底稿的（老版本写的）走网关缺省口径还原。
     */
    function recordGatewayBase(accountId, rule, groups, found, condition) {
        let entry = state.accounts[accountId];
        if (!entry) {
            entry = normalizeAccountEntry({ armed: false, floor: rule.floor, ceil: rule.ceil, window: rule.window });
            state.accounts[accountId] = entry;
        }
        if (entry.gateway && entry.gateway.base) {
            return;
        }
        const group = groups[found.groupIndex];
        entry.gateway = entry.gateway && typeof entry.gateway === 'object' ? entry.gateway : {};
        entry.gateway.base = {
            group: cloneGroups([group])[0],
            groupIndex: found.groupIndex,
            threshold: finiteNumberOrNull(condition.threshold),
            sourceId: String(condition.sourceId ?? ''),
            at: Date.now()
        };
    }

    /**
     * 手动同步阈值到网关（只有页面主动点「同步到网关」才允许执行）。
     *
     * 铁律：
     * - 非 `manual` 触发（定时 / 启动 / 保存配置等）一律拒绝写网关，直接回 `manual_only`；
     * - 只改「与所选来源精确匹配」的余额跳过组的 `threshold = floor`，**绝不改 `sourceId` / `source`**，
     *   也绝不改其它条件或条件组（遵守 `01-05` 白名单）；
     * - 找不到对应来源的组只记 `skipped` 报告原因，不猜第一个组、不擅自新建；
     * - 整组放回锁内串行（`limiterWriteLock`），与「保留积分」/ 还原互不踩踏；
     * - 每写一个号前检查配置版本（generation）与总开关：配置刚改过就停下，不按旧区间继续写。
     */
    async function calibrate(trigger = 'manual') {
        if (trigger !== 'manual') {
            return { ok: false, reason: 'manual_only', items: [] };
        }
        const conf = settings();
        if (!conf.enabled) {
            return { ok: false, reason: 'disabled', items: [] };
        }
        let providerCount = 0;
        if (conf.providers && typeof conf.providers === 'object') {
            providerCount = Object.keys(conf.providers).length;
        }
        if (providerCount === 0) {
            return { ok: false, reason: 'empty', items: [] };
        }
        if (running) {
            return { ok: false, reason: 'running', items: [] };
        }
        running = true;
        const startedAt = Date.now();
        const startGeneration = generation;
        const items = [];
        let aborted = false;
        try {
            return await withLimiterWriteLock(async () => {
                let gatewayAccounts = [];
                try {
                    const payload = await client.accounts();
                    if (payload && Array.isArray(payload.accounts)) {
                        gatewayAccounts = payload.accounts;
                    }
                } catch (error) {
                    const detail = `读网关账号失败：${error.message}`;
                    state.gateway = normalizeGatewayState({
                        lastAt: Date.now(),
                        lastOk: false,
                        lastDetail: detail,
                        mode: 'calibrate',
                        counts: { done: 0, unchanged: 0, skipped: 0, failed: 1 },
                        items: []
                    });
                    saveState();
                    logLine('range', `区间限制手动同步失败：${detail}`);
                    return { ok: false, reason: 'accounts_failed', error: error.message, items: [] };
                }
                for (const account of gatewayAccounts) {
                    const accountId = String(account?.id ?? '');
                    if (!accountId) {
                        continue;
                    }
                    // 配置在跑的过程中改了 / 功能被停用：立刻停手，别按旧区间继续写网关
                    if (generation !== startGeneration) {
                        aborted = true;
                        logLine('range', '区间限制配置在手动同步期间变更，本轮停止写入');
                        break;
                    }
                    if (!settings().enabled) {
                        aborted = true;
                        logLine('range', '区间限制在手动同步期间被停用，本轮停止写入');
                        break;
                    }
                    const provider = String(account?.provider ?? '');
                    const rule = findRuleForAccount(conf, provider, provider).rule;
                    if (!rule) {
                        continue;
                    }
                    const groups = Array.isArray(account.limiterGroups) ? account.limiterGroups : [];
                    const base = {
                        accountId,
                        provider,
                        name: String(account.displayName ?? account.name ?? accountId),
                        sourceId: rule.sourceId,
                        threshold: rule.floor
                    };
                    const found = findWritableGroup(groups, rule);
                    if (!found) {
                        let message = '';
                        if (!rule.sourceId && !rule.window) {
                            message = '旧「自动」配置未指定来源，为避免误改其它规则，请先在编辑里选好来源再同步';
                        } else if (rule.sourceId) {
                            message = `网关没有来源为「${rule.sourceId}」的启用中余额跳过组，未写入（可在网关添加该来源规则）`;
                        } else {
                            message = `没有匹配「${rule.window}」的启用中余额跳过组，未写入`;
                        }
                        items.push({ ...base, status: 'skipped', message });
                        continue;
                    }
                    const condition = conditionAt(groups, found);
                    const previousThreshold = finiteNumberOrNull(condition?.threshold);
                    const previousSourceId = String(condition?.sourceId ?? '');
                    const thresholdChanged = previousThreshold === null
                        || Math.abs(previousThreshold - rule.floor) > 1e-9;
                    if (!thresholdChanged) {
                        items.push({ ...base, status: 'unchanged', previousThreshold, previousSourceId, sourceId: previousSourceId, message: '已经一致，未写' });
                        setAccountGateway(accountId, rule, {
                            ok: true,
                            threshold: previousThreshold,
                            sourceId: previousSourceId,
                            enabled: groups[found.groupIndex].enabled !== false,
                            at: Date.now(),
                            error: '',
                            written: isGatewayManaged(state.accounts[accountId]),
                            base: state.accounts[accountId]?.gateway?.base ?? null
                        });
                        continue;
                    }
                    try {
                        recordGatewayBase(accountId, rule, groups, found, condition);
                        const nextGroups = cloneGroups(groups);
                        const nextCondition = conditionAt(nextGroups, found);
                        // 只改 threshold 这一个字段：来源 id、比较符、模型范围等全部原样带回
                        nextCondition.threshold = rule.floor;
                        const result = await client.updateAccountLimiterGroups(accountId, nextGroups);
                        const writtenGroups = result?.account?.limiterGroups;
                        if (!Array.isArray(writtenGroups)) {
                            throw new Error('写网关后没有回读到 limiterGroups');
                        }
                        const writtenCondition = conditionAt(writtenGroups, found);
                        if (!writtenCondition) {
                            throw new Error('回读找不到目标条件组');
                        }
                        const writtenThreshold = finiteNumberOrNull(writtenCondition.threshold);
                        if (writtenThreshold === null || Math.abs(writtenThreshold - rule.floor) > 1e-9) {
                            throw new Error(`回读阈值不一致（期望 ${rule.floor}，实际 ${writtenCondition.threshold}）`);
                        }
                        const writtenSourceId = String(writtenCondition.sourceId ?? '');
                        items.push({ ...base, status: 'done', previousThreshold, previousSourceId, sourceId: writtenSourceId });
                        setAccountGateway(accountId, rule, {
                            ok: true,
                            threshold: writtenThreshold,
                            sourceId: writtenSourceId,
                            enabled: nextGroups[found.groupIndex].enabled !== false,
                            at: Date.now(),
                            error: '',
                            written: true,
                            base: state.accounts[accountId]?.gateway?.base ?? null
                        });
                    } catch (error) {
                        items.push({ ...base, status: 'failed', previousThreshold, previousSourceId, message: error.message });
                        setAccountGateway(accountId, rule, {
                            ok: false,
                            threshold: previousThreshold,
                            sourceId: previousSourceId,
                            enabled: groups[found.groupIndex].enabled !== false,
                            at: Date.now(),
                            error: error.message,
                            written: isGatewayManaged(state.accounts[accountId]),
                            base: state.accounts[accountId]?.gateway?.base ?? null
                        });
                    }
                    await sleep(WRITE_GAP_MS);
                }
                const done = items.filter(item => item.status === 'done').length;
                const failed = items.filter(item => item.status === 'failed').length;
                const unchanged = items.filter(item => item.status === 'unchanged').length;
                const skipped = items.filter(item => item.status === 'skipped').length;
                let detail = `写入 ${done} / 已一致 ${unchanged} / 跳过 ${skipped} / 失败 ${failed}`;
                if (items.length === 0) {
                    detail = '没有配置渠道下的账号';
                }
                if (aborted) {
                    detail += '（配置变更，本轮提前停止）';
                }
                state.gateway = normalizeGatewayState({
                    lastAt: Date.now(),
                    lastOk: failed === 0,
                    lastDetail: detail,
                    mode: 'calibrate',
                    counts: { done, unchanged, skipped, failed },
                    items: items.slice(-MAX_ITEMS)
                });
                saveState();
                logLine('range', `区间限制手动同步网关阈值（${trigger}）：${detail}，用时 ${Date.now() - startedAt}ms`);
                return { ok: failed === 0, done, unchanged, skipped, failed, aborted, items };
            });
        } finally {
            running = false;
        }
    }

    /**
     * 还原网关阈值：把本功能写进网关的余额跳过组恢复成原值。
     *
     * 口径：
     * - 只处理「当前网关值仍等于我们最后写入的值」的账号：人工后来改过的不覆盖（跳过并报告）；
     * - 有底稿（第一次写之前的样子）就按底稿把原组写回（含原来的 sourceId）；
     * - 没有底稿的（老版本写的）按网关缺省口径还原：缺省含余额跳过 → 阈值改回 1（与缺省等价），
     *   缺省不含 → 移除余额跳过组（但条件组会空时不写，写空会把网关缺省永久关掉）；
     * - 读不到插件缺省声明时整号不动（判不出缺省就不能写）。
     *
     * @param {object} [options]
     * @param {string[]} [options.families] 只还原这些渠道族（空 = 全部）
     */
    async function restoreThresholds({ families = null } = {}) {
        // 还原与校准共用同一把限制器写入锁：不判 running，等当前校准批次结束再进锁执行
        if (restoring) {
            return { ok: false, reason: 'running', items: [] };
        }
        restoring = true;
        const startedAt = Date.now();
        const items = [];
        const only = Array.isArray(families) && families.length > 0 ? new Set(families.map(id => String(id))) : null;
        try {
            return await withLimiterWriteLock(async () => {
                let gatewayAccounts = [];
                try {
                    const payload = await client.accounts();
                    gatewayAccounts = Array.isArray(payload?.accounts) ? payload.accounts : [];
                } catch (error) {
                    const detail = `读网关账号失败：${error.message}`;
                    state.gateway = normalizeGatewayState({
                        lastAt: Date.now(),
                        lastOk: false,
                        lastDetail: detail,
                        mode: 'restore',
                        counts: { done: 0, unchanged: 0, skipped: 0, failed: 1 },
                        items: []
                    });
                    saveState();
                    return { ok: false, reason: 'accounts_failed', error: error.message, items: [] };
                }
                for (const account of gatewayAccounts) {
                    const accountId = String(account?.id ?? '');
                    if (!accountId) {
                        continue;
                    }
                    const provider = String(account?.provider ?? '');
                    const famKey = fam(provider);
                    if (only && !only.has(famKey) && !only.has(provider)) {
                        continue;
                    }
                    const entry = state.accounts[accountId] ?? null;
                    if (!isGatewayManaged(entry)) {
                        continue;
                    }
                    const base = {
                        accountId,
                        provider,
                        name: String(account.displayName ?? account.name ?? accountId),
                        threshold: entry.gateway.threshold ?? null
                    };
                    const groups = Array.isArray(account.limiterGroups) ? account.limiterGroups : [];
                    const entrySourceId = String(entry.gateway.sourceId ?? '').trim();
                    let found = null;
                    if (entrySourceId) {
                        found = findBalanceSkipGroupBySourceId(groups, entrySourceId);
                    }
                    if (!found) {
                        found = findBalanceSkipGroup(groups, entry.gateway.window || entry.window || '');
                    }
                    if (!found) {
                        found = findBalanceSkipGroup(groups, '');
                    }
                    if (!found) {
                        items.push({ ...base, status: 'none', message: '网关上已经没有余额跳过组，无需还原' });
                        continue;
                    }
                    const condition = groups[found.groupIndex].conditions[found.conditionIndex];
                    const currentThreshold = finiteNumberOrNull(condition.threshold);
                    const currentSourceId = String(condition.sourceId ?? '');
                    const lastThreshold = finiteNumberOrNull(entry.gateway.threshold);
                    const lastSourceId = String(entry.gateway.sourceId ?? '');
                    // 网关当前值与我们写的值不一致：多半是人工改过，不覆盖
                    const thresholdSame = currentThreshold !== null && lastThreshold !== null
                        && Math.abs(currentThreshold - lastThreshold) <= 1e-9;
                    const sourceSame = !lastSourceId || currentSourceId === lastSourceId;
                    if (!thresholdSame || !sourceSame) {
                        items.push({
                            ...base,
                            status: 'skipped',
                            message: `网关上的值（${currentThreshold ?? '空'} / ${currentSourceId || '空'}）与本功能最后写入的不一致，判定为人工改动，未还原`
                        });
                        continue;
                    }
                    const baseGroup = entry.gateway.base?.group ?? null;
                    let nextGroups = null;
                    let expectThreshold = null;
                    let expectRemoved = false;
                    let message = '';
                    if (baseGroup) {
                        nextGroups = cloneGroups(groups);
                        nextGroups[found.groupIndex] = cloneGroups([baseGroup])[0];
                        expectThreshold = finiteNumberOrNull(baseGroup.conditions?.[0]?.threshold);
                        message = `已还原成原值（阈值 ${expectThreshold ?? '空'}）`;
                    } else {
                        const declaration = typeof providerDefaultLimiters === 'function'
                            ? providerDefaultLimiters(provider)
                            : null;
                        const defaultSkip = defaultHasBalanceSkip(provider, declaration);
                        if (defaultSkip === null) {
                            items.push({ ...base, status: 'skipped', message: '读不到插件缺省声明，判不出该还原成什么，未改动' });
                            continue;
                        }
                        if (defaultSkip) {
                            nextGroups = cloneGroups(groups);
                            const defaultCondition = nextGroups[found.groupIndex].conditions[found.conditionIndex];
                            defaultCondition.threshold = GATEWAY_DEFAULT_BALANCE_THRESHOLD;
                            defaultCondition.sourceId = '';
                            defaultCondition.source = null;
                            expectThreshold = GATEWAY_DEFAULT_BALANCE_THRESHOLD;
                            message = `已还原成网关缺省等价值（余额 < ${GATEWAY_DEFAULT_BALANCE_THRESHOLD} → 跳过）`;
                        } else {
                            const rest = groups.filter((group, index) => index !== found.groupIndex);
                            if (rest.length === 0) {
                                items.push({ ...base, status: 'skipped', message: '移除余额跳过组后条件组会为空，写空会把网关缺省永久关掉，未改动（请在网关页面手工删除该规则）' });
                                continue;
                            }
                            nextGroups = rest;
                            expectRemoved = true;
                            message = '已移除余额跳过组，回到网关自己的缺省';
                        }
                    }
                    try {
                        const result = await client.updateAccountLimiterGroups(accountId, nextGroups);
                        const writtenGroups = Array.isArray(result?.account?.limiterGroups)
                            ? result.account.limiterGroups
                            : null;
                        if (writtenGroups === null) {
                            throw new Error('写网关后没有回读到 limiterGroups');
                        }
                        if (expectRemoved) {
                            if (findBalanceSkipGroup(writtenGroups, '')) {
                                throw new Error('回读仍有余额跳过组');
                            }
                        } else {
                            const writtenCondition = conditionAt(writtenGroups, found);
                            if (!writtenCondition) {
                                throw new Error('回读找不到余额跳过组');
                            }
                            if (expectThreshold !== null) {
                                const writtenThreshold = finiteNumberOrNull(writtenCondition.threshold);
                                if (writtenThreshold === null || Math.abs(writtenThreshold - expectThreshold) > 1e-9) {
                                    throw new Error(`回读阈值不一致（期望 ${expectThreshold}，实际 ${writtenThreshold ?? '空'}）`);
                                }
                            }
                        }
                        items.push({ ...base, status: 'done', message });
                        const restoredEntry = state.accounts[accountId];
                        if (restoredEntry) {
                            restoredEntry.gateway = {
                                ok: true,
                                threshold: expectThreshold,
                                sourceId: '',
                                enabled: true,
                                at: Date.now(),
                                error: '',
                                written: false,
                                base: null
                            };
                        }
                    } catch (error) {
                        items.push({ ...base, status: 'failed', message: error.message });
                    }
                    await sleep(WRITE_GAP_MS);
                }
                const done = items.filter(item => item.status === 'done').length;
                const failed = items.filter(item => item.status === 'failed').length;
                const skipped = items.filter(item => item.status === 'skipped').length;
                const none = items.filter(item => item.status === 'none').length;
                let detail = `还原 ${done} / 跳过 ${skipped} / 无需还原 ${none} / 失败 ${failed}`;
                if (items.length === 0) {
                    detail = '没有需要还原的账号';
                }
                state.gateway = normalizeGatewayState({
                    lastAt: Date.now(),
                    lastOk: failed === 0,
                    lastDetail: detail,
                    mode: 'restore',
                    counts: { done, unchanged: none, skipped, failed },
                    items: items.slice(-MAX_ITEMS)
                });
                saveState();
                logLine('range', `区间限制还原：${detail}，用时 ${Date.now() - startedAt}ms`);
                return { ok: failed === 0, done, skipped, none, failed, items };
            });
        } finally {
            restoring = false;
        }
    }

    /**
     * 页面状态：配置 + 账号逐行区间状态 + 最近一次校准结果。
     *
     * 口径与调度一致：有读数按迟滞判（攒分 / 放量，不按时间判过期）；
     * 读不到读数 / 查询失败 → 判跳过（blocked=true）并标 unknown，页面显示读数异常跳过、不显示成「攒分中」。
     *
     * 跨接入：账号可以来自 Agent2API 的 registry（裸渠道 id）或接入层合并视图
     * （复合渠道键 + accessId）。配置键按接入命名空间取，同名渠道各配各的。
     *
     * @param {Array} accounts 账号清单（registry 的或接入层合并视图的）
     * @param {Map|object} [channelLabels] 渠道 id / 族键 → 渠道展示名
     */
    function status(accounts = [], channelLabels = null) {
        const conf = settings();
        const now = Date.now();
        const labels = channelLabels instanceof Map
            ? channelLabels
            : new Map(Object.entries(channelLabels && typeof channelLabels === 'object' ? channelLabels : {}));
        const rows = [];
        for (const account of Array.isArray(accounts) ? accounts : []) {
            const provider = String(account?.provider ?? '');
            const configKey = configKeyOf(account);
            const famKey = fam(configKey);
            const matchedRule = findRuleForAccount(conf, provider, configKey);
            const rule = matchedRule.rule;
            if (!rule) {
                continue;
            }
            const id = String(account?.id ?? '');
            const stateKey = stateKeyOf(account);
            const entry = state.accounts[stateKey] ?? null;
            const usage = account?.usage ?? null;
            const reading = ruleReading(account, usage, rule, now);
            const readingAtRaw = finiteNumberOrNull(usage?.at);
            let readingAt = 0;
            if (readingAtRaw !== null && readingAtRaw > 0) {
                readingAt = readingAtRaw;
            }
            const unknown = !reading;
            let queryError = false;
            if (usage && usage.error) {
                queryError = true;
            }
            // 读数缺失 / 查询失败时不展示旧余额数字（与 evaluate 的 remaining=null 同口径）；有读数（含旧读数）直接展示
            let remaining = null;
            let unit = '';
            let windowName = '';
            if (reading) {
                remaining = reading.remaining;
                if (reading.unit) {
                    unit = reading.unit;
                }
                if (reading.window) {
                    windowName = reading.window;
                }
            } else {
                // 没有可用读数：只保留历史单位 / 来源名作参考，余额数字不显示（不拿旧值冒充此刻）
                if (entry && entry.lastUnit) {
                    unit = entry.lastUnit;
                } else if (account && account.balance && account.balance.unit) {
                    unit = account.balance.unit;
                }
                windowName = ruleWindowLabel(account, rule);
                if (!windowName && entry && entry.window) {
                    windowName = entry.window;
                }
            }
            const armed = entry?.armed === true;
            // 最近一次手动同步写入记录（仅作参考，不当成网关当前值；底稿 base 不下发）
            let lastWrite = null;
            if (entry?.gateway && typeof entry.gateway === 'object') {
                lastWrite = { ...entry.gateway };
                delete lastWrite.base;
            }
            // 网关当前限制器：实时读 registry 同步来的 limiterGroups 快照，避免拿历史写入记录冒充当前值
            const rowAccessId = String(account?.accessId ?? '').trim();
            let liveGroups = null;
            if ((!rowAccessId || rowAccessId === 'agent2api') && typeof limiterGroupsOf === 'function') {
                const rows = limiterGroupsOf(id);
                if (Array.isArray(rows)) {
                    liveGroups = rows;
                }
            }
            let rowGateway = null;
            if (liveGroups) {
                let liveFound = null;
                if (rule.sourceId) {
                    liveFound = findBalanceSkipGroupBySourceId(liveGroups, rule.sourceId);
                } else if (rule.window) {
                    liveFound = findBalanceSkipGroup(liveGroups, rule.window);
                } else {
                    let readingWindow = '';
                    if (reading && reading.window) {
                        readingWindow = reading.window;
                    }
                    liveFound = findBalanceSkipGroup(liveGroups, readingWindow);
                    if (!liveFound) {
                        liveFound = findBalanceSkipGroup(liveGroups, '');
                    }
                }
                if (liveFound) {
                    const liveCond = conditionAt(liveGroups, liveFound);
                    let liveThreshold = null;
                    if (liveCond) {
                        liveThreshold = finiteNumberOrNull(liveCond.threshold);
                    }
                    rowGateway = {
                        live: true,
                        found: true,
                        ok: true,
                        threshold: liveThreshold,
                        sourceId: liveCond ? String(liveCond.sourceId ?? '') : '',
                        enabled: liveGroups[liveFound.groupIndex].enabled !== false,
                        error: ''
                    };
                } else {
                    rowGateway = {
                        live: true,
                        found: false,
                        ok: null,
                        threshold: null,
                        sourceId: rule.sourceId,
                        enabled: false,
                        error: ''
                    };
                }
            } else if (lastWrite) {
                rowGateway = { ...lastWrite, live: false };
            }
            // 网关实际生效的限制额度（不论与区间所选来源是否一致，都如实列出；null 表示条件组快照未同步到）
            let gatewayRules = null;
            if (liveGroups) {
                let fallbackUnit = unit;
                if (!fallbackUnit && account?.balance && account.balance.unit) {
                    fallbackUnit = account.balance.unit;
                }
                gatewayRules = collectGatewayBalanceLimits(liveGroups, quotaSourcesOf ? quotaSourcesOf(id) : [], fallbackUnit);
            }
            rows.push({
                accountId: id,
                name: account?.name ?? id,
                provider,
                configKey,
                accessId: String(account?.accessId ?? '') || 'agent2api',
                providerLabel: labels.get(provider) || labels.get(configKey) || labels.get(famKey) || account?.providerLabel || provider,
                family: famKey,
                ruleKey: matchedRule.key,
                sourceId: rule.sourceId,
                window: windowName,
                unit,
                remaining,
                floor: rule.floor,
                ceil: rule.ceil,
                note: rule.note || '',
                armed,
                // 攒分中（有读数未放量）或读数异常（读数缺失 / 查询失败）都跳过；只有放量且读数可用才不拦
                blocked: conf.enabled === true && (unknown || !armed),
                unknown,
                queryError,
                readingMissing: unknown,
                readingAt,
                armedAt: entry?.armedAt ?? 0,
                disarmedAt: entry?.disarmedAt ?? 0,
                lastAt: entry?.lastAt ?? 0,
                gateway: rowGateway,
                gatewayRules,
                lastWrite
            });
        }
        return {
            config: conf,
            updatedAt: state.updatedAt,
            gateway: state.gateway,
            rows
        };
    }

    /** 配置保存后调用：配置版本 +1，让正在跑的手动同步停下，不按旧区间继续写。 */
    function markConfigChanged() {
        generation += 1;
    }

    /**
     * 兼容保留的空方法：本功能不再排任何定时写网关任务。
     * 网关限制器归网关与用户自己管，只有页面手动点「同步到网关」才会写一次。
     */
    function start() {
        // 刻意不创建任何 timer：防止遗留定时逻辑在后台自动覆盖网关阈值
    }

    /** 兼容保留的停止方法（当前没有定时器可停）。 */
    function stop() {
        // 无定时器资源需要释放
    }

    return {
        evaluate,
        calibrate,
        restoreThresholds,
        status,
        settings,
        markConfigChanged,
        start,
        stop,
        stateSnapshot: () => JSON.parse(JSON.stringify(state))
    };
}
