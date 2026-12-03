import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

/**
 * 每日补签 + 早间预热轮（网关补签轮关闭后的替代实现）。
 *
 * ── 为什么不用网关的补签轮 ──────────────────────────────────────
 * 网关的「定时补签」是**一次性批处理**：把当天所有未签账号在同一个 tick 里逐个
 * 打完，同渠道多个号落在同一秒。2026-12-01 实测 16:20:07，小浣熊两个号、Trae
 * 两个号同秒落记录，Trae 上游直接回「本日签到已暂停自动重试」—— 这就是风控在拦。
 * 所以网关补签轮已关（签到条目 retryTime 置空），改由本模块补：
 *
 * - 名单：GET /api/checkin-center 里 checkedInToday=false 的账号（网关已按
 *   「支持签到」过滤，与签到中心页面同一口径，不自己猜谁支持签到）；
 * - 顺序：按渠道分组、组内洗牌后轮流穿插，尽量不让两个同渠道的号挨着；
 * - 间隔：跨渠道随机 gapSecMin–gapSecMax 秒；同渠道随机 sameChannelGapMinSec–
 *   sameChannelGapMaxSec 秒（两个同渠道的号之间一定等够这个数）；
 * - 执行：逐个 POST /api/accounts/checkin {id}，一次一个号、串行，绝不走批量；
 * - 失败：每个号最多再来 maxAttempts 次、间隔 retryGapMin 分钟；重排时同样遵守
 *   同渠道间隔。
 *
 * ── 两轮自动触发 ────────────────────────────────────────────────
 * 1. **早间预热轮（boot）**：每天 `boot.startTime`（默认 08:00）起跑，跑到
 *    「网关主轮开始时刻 − boot.leadMinutes」（默认 20 分钟）为止；网关主轮时刻
 *    每次现读签到条目，不写死。窗口内进程才起来也立刻接上；到截止点立即停，
 *    没轮到的号原样留给网关主轮（网关只签未签的，不会重复领）。
 * 2. **晚间补签轮（makeup）**：每天「网关主轮最晚结束 + START_OFFSET_MIN 分钟」，
 *    兜两轮都没签上的号。
 *
 * 名单为 0 且网关账号总数也为 0 时视为「网关还没加载完账号」，整轮不记账、
 * 下一分钟重试 —— 否则 08:00 刚开机会被误判成「今天已签完」。
 *
 * - 进度：server/data/checkin-makeup.json，只留当天；重启后按网关名单续跑，
 *   已经签上的号不会再打（幂等）。
 *
 * 只读网关（checkin-center / checkin-schedules）、只调它的单号签到接口；
 * 不写网关库、不改网关源码。
 */

/** 调度 tick：每分钟看一次到没到点 */
const TICK_MS = 60 * 1000;
/** 进度文件（当天一份，跨天重置） */
const STATE_FILE = path.join(DATA_DIR, 'checkin-makeup.json');
/** 北京时区偏移（毫秒） */
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
/** 单号签到请求超时：插件家签到可能串好几步，比同步接口宽松 */
const CHECKIN_TIMEOUT_MS = 60 * 1000;
/** 进度文件里最多保留多少条账号行（页面展示用；正常一天几十条） */
const MAX_ITEMS = 500;
/**
 * 补签开始时刻 = 网关主轮最晚结束时刻 + 这个偏移（分钟）。
 * 网关主轮给各号留了随机窗口，收尾后 30 分钟开补，别跟主轮抢尾巴。
 */
export const START_OFFSET_MIN = 30;

/** 补零：2 位数字 */
function pad2(value) {
    return String(value).padStart(2, '0');
}

/**
 * 北京时间此刻：`{ date: 'YYYY-MM-DD', time: 'HH:MM', minutes }`。
 * 统一走 UTC+8 手算，不依赖运行机器的本地时区。
 */
export function beijingClock(nowMs = Date.now()) {
    const shifted = new Date(Number(nowMs) + BEIJING_OFFSET_MS);
    const date = `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
    const hour = shifted.getUTCHours();
    const minute = shifted.getUTCMinutes();
    return { date, time: `${pad2(hour)}:${pad2(minute)}`, minutes: hour * 60 + minute };
}

/** `HH:MM` → 当天零点起的分钟数；非法返回 null。 */
export function parseHm(text) {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(text ?? '').trim());
    if (!match) {
        return null;
    }
    return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * 北京时间 `date`（YYYY-MM-DD）的 `time`（HH:MM）对应的毫秒时间戳。
 * 时刻非法返回 null。
 */
export function beijingTimeMs(dateText, timeText) {
    const minutes = parseHm(timeText);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateText ?? ''));
    if (minutes === null || !match) {
        return null;
    }
    const hour = Math.floor(minutes / 60);
    const minute = minutes % 60;
    // Date.UTC 按 UTC 算，减掉 8 小时得到北京时间的同一时刻
    return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), hour, minute) - BEIJING_OFFSET_MS;
}

/** [min, max] 之间的随机整数（含两端）。 */
function randomBetween(min, max, random) {
    const low = Math.min(min, max);
    const high = Math.max(min, max);
    const span = high - low;
    if (span <= 0) {
        return low;
    }
    return low + Math.floor(random() * (span + 1));
}

/** 北京时间今天零点的毫秒时刻（UTC 零点 + 偏移的当日边界）。 */
function beijingDayStartMs(nowMs = Date.now()) {
    const shifted = new Date(Number(nowMs) + BEIJING_OFFSET_MS);
    const dayStartShifted = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
    return dayStartShifted - BEIJING_OFFSET_MS;
}

/** 原地洗牌（Fisher–Yates），返回同一个数组。 */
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
 * 当天不再排号的封顶时刻（北京时间 23:30）：同渠道号多时一轮会拉长，
 * 排过深夜没有意义 —— 超过封顶的号不排，留给次日主轮。
 */
const DAY_LIMIT_MINUTES = 23 * 60 + 30;

/**
 * 排补签计划：先按渠道分组、组内洗牌，再轮流穿插（尽量同渠道不挨着），
 * 最后逐号分配时刻。
 *
 * 时刻按「每渠道各自记上次时刻」算（架构师定的口径）：任何一个号都必须满足
 *   at >= 同渠道上一个号的时刻 + 同渠道间隔（30 分钟起）
 * 与它前面隔的是不是同渠道的号无关 —— 只看相邻号会让 trae1 → raccoon → trae2
 * 这种穿插顺序漏掉间隔。跨渠道间隔只约束相邻两号（不同上游互不可见，背靠背即可）。
 *
 * 算出来超过上限的号不再排：宁可留给网关主轮，不排到上限之后。
 * 上限两种：默认当天 23:30（补签轮）；早间预热轮传截止时刻（网关主轮前 N 分钟）。
 *
 * @param {Array<{id:string,name:string,provider:string}>} accounts 今天还没签的账号
 * @param {object} settings 补签配置（gapSecMin / gapSecMax / sameChannelGap*）
 * @param {number} startMs 第一个号的时刻（毫秒）
 * @param {Function} random 随机源（测试注入；默认 Math.random）
 * @param {number} [dayStartMs] 当天零点（毫秒）；用于套 23:30 封顶。不传按 startMs 所在自然日（UTC）近似。
 * @param {number} [limitMs] 排期上限（毫秒）；传了就优先于 23:30 封顶（早间预热轮用）
 * @returns {Array<{id:string,name:string,provider:string,at:number}>}
 */
export function buildMakeupPlan(accounts, settings, startMs, random = Math.random, dayStartMs = null, limitMs = null) {
    const groups = new Map();
    for (const account of Array.isArray(accounts) ? accounts : []) {
        const provider = String(account?.provider ?? '');
        if (!account?.id || !provider) {
            continue;
        }
        if (!groups.has(provider)) {
            groups.set(provider, []);
        }
        groups.get(provider).push(account);
    }
    const providers = shuffle([...groups.keys()], random);
    for (const provider of providers) {
        shuffle(groups.get(provider), random);
    }

    // 轮流从各渠道取一个：短渠道先取完，长渠道剩下的自然排到后面
    const ordered = [];
    const totalCount = Array.isArray(accounts) ? accounts.length : 0;
    let cursor = 0;
    while (ordered.length < totalCount) {
        let advanced = false;
        for (let index = 0; index < providers.length; index += 1) {
            const provider = providers[(cursor + index) % providers.length];
            const bucket = groups.get(provider);
            if (bucket && bucket.length > 0) {
                ordered.push(bucket.shift());
                advanced = true;
            }
        }
        if (!advanced) {
            break;
        }
        cursor = (cursor + 1) % Math.max(1, providers.length);
    }

    // 当天零点：调用方给就用；不给按 startMs 所在 UTC 日近似（同一时刻北京日的边界差 8 小时，
    // 封顶差这一两个小时无碍 —— 封顶本来就是粗边界）。
    // 注意 Number(null) === 0 是合法数字，缺省必须用 != null 判，不能 isFinite（0 会把封顶钉到 epoch）。
    const anchor = Number.isFinite(Number(startMs)) ? Number(startMs) : Date.now();
    const hasDayStart = dayStartMs !== null && dayStartMs !== undefined && Number.isFinite(Number(dayStartMs));
    const dayStart = hasDayStart ? Number(dayStartMs) : anchor - (anchor % 86400000);
    // 上限：调用方给了就按它（早间预热轮的网关主轮截止点），否则退回 23:30 封顶
    const hasLimit = limitMs !== null && limitMs !== undefined && Number.isFinite(Number(limitMs));
    const limitAt = hasLimit ? Number(limitMs) : dayStart + DAY_LIMIT_MINUTES * 60 * 1000;

    const plan = [];
    let previousAt = anchor;
    const lastAtByProvider = new Map();
    for (const account of ordered) {
        const sameProviderAt = lastAtByProvider.get(account.provider);
        // 同渠道下限：上次 + 随机同渠道间隔；没排过同渠道的号没有下限
        let at = previousAt;
        if (sameProviderAt !== undefined) {
            const sameGapSec = randomBetween(settings.sameChannelGapMinSec, settings.sameChannelGapMaxSec, random);
            at = Math.max(at, sameProviderAt + sameGapSec * 1000);
        }
        // 跨渠道下限：只对相邻两号生效（与上一个号的时刻保持跨渠道间隔以上）
        if (plan.length > 0) {
            const gapSec = randomBetween(settings.gapSecMin, settings.gapSecMax, random);
            at = Math.max(at, previousAt + gapSec * 1000);
        }
        // 上限封顶：排不下的号留给网关主轮 / 次日主轮，不再往上限之后堆
        if (at > limitAt) {
            break;
        }
        plan.push({ id: account.id, name: account.name ?? '', provider: account.provider, at });
        lastAtByProvider.set(account.provider, at);
        previousAt = at;
    }
    return plan;
}

/**
 * 网关主轮最晚结束时刻：所有启用条目 `timeEnd` 里最晚的那个（HH:MM）。
 * 只认启用条目 —— 关掉的条目到点也不跑，不该把补签起点往后推。
 * 没有可用条目返回 null（页面显示「等待网关时间」，不自动跑）。
 *
 * @param {Array<{enabled?:boolean,timeEnd?:string}>} entries 网关签到条目
 * @returns {string|null} HH:MM
 */
export function latestMainRoundEnd(entries) {
    let latest = null;
    let latestMinutes = -1;
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || entry.enabled !== true) {
            continue;
        }
        const minutes = parseHm(entry.timeEnd);
        if (minutes === null || minutes <= latestMinutes) {
            continue;
        }
        latestMinutes = minutes;
        latest = String(entry.timeEnd);
    }
    return latest;
}

/**
 * 补签开始时刻：网关主轮最晚结束时刻 + offsetMin 分钟。
 * 跨过 24 点回绕到次日（如 23:50 + 30 分钟 → 00:20）。
 *
 * @param {string|null} mainRoundEnd HH:MM
 * @param {number} [offsetMin] 偏移分钟，默认 START_OFFSET_MIN
 * @returns {string|null} HH:MM；主轮结束时刻非法返回 null
 */
export function makeupStartTime(mainRoundEnd, offsetMin = START_OFFSET_MIN) {
    const minutes = parseHm(mainRoundEnd);
    if (minutes === null) {
        return null;
    }
    const offset = Number.isFinite(Number(offsetMin)) ? Math.round(Number(offsetMin)) : START_OFFSET_MIN;
    const total = ((minutes + offset) % 1440 + 1440) % 1440;
    return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}

/**
 * 网关主轮开始时刻：所有启用条目 `time` 里最早的那个（HH:MM）。
 * 早间预热轮的截止点按它推：截止 = 主轮开始 − leadMinutes。
 * 没有启用条目返回 null（页面显示「等待网关时间」，预热轮不跑）。
 *
 * @param {Array<{enabled?:boolean,time?:string}>} entries 网关签到条目
 * @returns {string|null} HH:MM
 */
export function earliestMainRoundStart(entries) {
    let earliest = null;
    let earliestMinutes = Infinity;
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || entry.enabled !== true) {
            continue;
        }
        const minutes = parseHm(entry.time);
        if (minutes === null || minutes >= earliestMinutes) {
            continue;
        }
        earliestMinutes = minutes;
        earliest = String(entry.time);
    }
    return earliest;
}

/**
 * 早间预热轮截止时刻：网关主轮开始时刻 − leadMinutes（默认 20 分钟，不写死）。
 * 跨过 0 点回绕（如 00:10 − 20 分钟 → 23:50）。
 *
 * @param {string|null} mainRoundStart HH:MM
 * @param {number} [leadMinutes] 提前量分钟数
 * @returns {string|null} HH:MM；主轮开始时刻非法返回 null
 */
export function bootDeadlineTime(mainRoundStart, leadMinutes = 20) {
    const minutes = parseHm(mainRoundStart);
    if (minutes === null) {
        return null;
    }
    const lead = Number.isFinite(Number(leadMinutes)) ? Math.round(Number(leadMinutes)) : 20;
    const total = ((minutes - lead) % 1440 + 1440) % 1440;
    return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}

/**
 * 创建每日补签任务。
 *
 * @param {object} options
 * @param {object} options.config     运行时配置（读 config.routing.checkinMakeup）
 * @param {object} options.client     gatewayClient（checkinCenter / checkinAccount / checkinSchedules）
 * @param {Function} options.logLine  日志工具 (scope, message)
 */
export function createCheckinMakeup({ config, client, logLine }) {
    /** 当天进度：{ date, trigger, startedAt, finishedAt, stopped, items[], lastError } */
    let state = {
        date: '',
        trigger: '',
        startedAt: 0,
        finishedAt: null,
        stopped: false,
        items: [],
        lastError: ''
    };
    /** 是否有一轮在跑（防重入） */
    let running = false;
    /** 到点检查定时器 */
    let timer = null;
    /** 最近一次读到的网关主轮结束时刻（HH:MM）；网关暂时不通时沿用，不耽误到点 */
    let mainRoundEnd = null;

    /** 当前生效配置（每次现读，页面保存后立即生效，不必重启）。 */
    function settings() {
        return config.routing.checkinMakeup;
    }

    /**
     * 刷新网关主轮结束时刻（每次 tick / status 现读，网关改窗口这里自动跟上）。
     * 读失败保留上次读数；一次都没读到过就是 null —— 此时不自动跑。
     */
    async function refreshMainRoundEnd() {
        try {
            const data = await client.checkinSchedules();
            const latest = latestMainRoundEnd(data?.schedules);
            if (latest !== null) {
                mainRoundEnd = latest;
            }
        } catch (error) {
            // 网关不通是常态（可能没起）：只记一次，沿用上次读数
            if (mainRoundEnd === null) {
                logLine('makeup', `读网关签到窗口失败（补签暂不自动跑）：${error.message}`);
            }
        }
        return mainRoundEnd;
    }

    /** 补签开始时刻（HH:MM）：网关主轮最晚结束 + 30 分钟；没读到网关窗口返回 null。 */
    function startTime() {
        return makeupStartTime(mainRoundEnd, START_OFFSET_MIN);
    }

    /** 落盘：只留当天进度；写失败只记日志，不影响补签。 */
    function persist() {
        try {
            fs.mkdirSync(DATA_DIR, { recursive: true });
            const payload = JSON.stringify(state);
            const temp = `${STATE_FILE}.tmp`;
            fs.writeFileSync(temp, payload);
            fs.renameSync(temp, STATE_FILE);
        } catch (error) {
            logLine('makeup', `补签进度落盘失败（不影响执行）：${error.message}`);
        }
    }

    /** 启动装载：只认当天的进度文件；昨天的直接丢。 */
    function loadState() {
        try {
            if (!fs.existsSync(STATE_FILE)) {
                return;
            }
            const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
            const today = beijingClock().date;
            if (parsed && parsed.date === today) {
                state = {
                    date: parsed.date,
                    trigger: String(parsed.trigger ?? ''),
                    startedAt: Number(parsed.startedAt ?? 0),
                    finishedAt: parsed.finishedAt === null || parsed.finishedAt === undefined ? null : Number(parsed.finishedAt),
                    stopped: parsed.stopped === true,
                    items: Array.isArray(parsed.items) ? parsed.items : [],
                    lastError: String(parsed.lastError ?? '')
                };
            }
        } catch (error) {
            logLine('makeup', `补签进度读取失败（按空进度开始）：${error.message}`);
        }
    }

    /** 统计：待补 / 已补 / 失败 / 进行中。 */
    function summarize() {
        const counts = { total: state.items.length, done: 0, failed: 0, waiting: 0, running: 0 };
        for (const item of state.items) {
            if (!item) {
                continue;
            }
            if (item.status === 'done') {
                counts.done += 1;
            } else if (item.status === 'failed') {
                counts.failed += 1;
            } else if (item.status === 'running') {
                counts.running += 1;
            } else {
                counts.waiting += 1;
            }
        }
        counts.pending = counts.waiting + counts.running;
        return counts;
    }

    /** 下一次自动执行时刻（毫秒）：今天还没跑 → 今天时刻；跑完 / 时刻已过 → 明天。 */
    function nextRunAtMs(nowMs = Date.now()) {
        const clock = beijingClock(nowMs);
        const todayTarget = beijingTimeMs(clock.date, startTime());
        if (todayTarget === null) {
            return 0;
        }
        if (state.date === clock.date && state.finishedAt) {
            return todayTarget + 24 * 60 * 60 * 1000;
        }
        if (nowMs < todayTarget) {
            return todayTarget;
        }
        return nowMs;
    }

    /**
     * 今日状态快照（页面轮询用）。
     * 现读一次网关窗口，把推导出的开始时刻一起下发 —— 页面不自己算，也不写死 16:30。
     */
    async function status() {
        await refreshMainRoundEnd();
        return {
            config: settings(),
            running,
            /** 网关主轮最晚结束时刻（HH:MM）；null = 没读到 */
            mainRoundEnd,
            /** 补签开始时刻（主轮结束 + 30 分钟）；null = 没读到网关窗口，不自动跑 */
            startTime: startTime(),
            nextRunAt: nextRunAtMs(),
            lastError: state.lastError,
            today: {
                date: state.date,
                trigger: state.trigger,
                startedAt: state.startedAt,
                finishedAt: state.finishedAt,
                stopped: state.stopped,
                counts: summarize(),
                items: state.items.map(item => ({
                    id: item.id,
                    name: item.name ?? '',
                    provider: item.provider ?? '',
                    at: Number(item.at ?? 0),
                    status: item.status ?? 'waiting',
                    attempts: Number(item.attempts ?? 0),
                    message: item.message ?? ''
                }))
            }
        };
    }

    /** 从签到中心取今天还没签的账号。 */
    async function fetchUnsignedAccounts() {
        const center = await client.checkinCenter();
        const accounts = [];
        for (const group of center.providers ?? []) {
            const provider = String(group?.id ?? '');
            if (!provider) {
                continue;
            }
            for (const account of group.accounts ?? []) {
                if (!account?.id || account.checkedInToday === true) {
                    continue;
                }
                accounts.push({
                    id: String(account.id),
                    name: String(account.name ?? ''),
                    provider
                });
            }
        }
        return accounts;
    }

    /** 同渠道下一号的最早时刻：与该渠道最近一个未完成号的时刻至少隔开同渠道最小间隔。 */
    function nextAtForSameChannel(provider, baseMs) {
        const settingsNow = settings();
        let latest = 0;
        for (const item of state.items) {
            if (item?.provider === provider && item.status !== 'done') {
                latest = Math.max(latest, Number(item.at ?? 0));
            }
        }
        if (latest === 0) {
            return baseMs;
        }
        return Math.max(baseMs, latest + settingsNow.sameChannelGapMinSec * 1000);
    }

    /** 重试时刻：max(重试间隔, 同渠道间隔)；同渠道间隔是硬约束，重试不得早于它。 */
    function nextRetryAt(provider, baseMs) {
        const settingsNow = settings();
        return nextAtForSameChannel(provider, Math.max(baseMs, Date.now() + settingsNow.retryGapMin * 60 * 1000));
    }

    /** 睡一会儿（分段睡，便于中途停用及时退出）。 */
    async function sleep(ms) {
        await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(ms, 15000))));
    }

    /**
     * 签一个号：只调网关单号接口，从返回里判「真签上了没有」。
     * 返回 { ok, message }；异常一律记成失败（由上层决定要不要重试）。
     */
    async function checkOne(item) {
        try {
            const result = await client.checkinAccount(item.id, CHECKIN_TIMEOUT_MS);
            const rows = Array.isArray(result?.results) ? result.results : [];
            const row = rows.find(candidate => candidate?.id === item.id) ?? rows[0] ?? null;
            if (Number(result?.succeeded ?? 0) > 0 || row?.claim?.success === true) {
                return { ok: true, message: row?.claim?.msg ?? row?.message ?? '' };
            }
            const message = row?.error || row?.claim?.msg || (Array.isArray(result?.failed) ? result.failed[0] : '') || '未领取';
            return { ok: false, message: String(message).slice(0, 160) };
        } catch (error) {
            return { ok: false, message: String(error?.message ?? error).slice(0, 160) };
        }
    }

    /**
     * 跑一轮：拉名单 → 排计划 → 逐号错峰签到（失败重排）。
     * 中途把开关关掉（自动轮）就停，剩下的保持 waiting，下次手动/明天再来。
     */
    async function run(trigger) {
        const current = settings();
        const clock = beijingClock();
        const resuming = state.date === clock.date && state.finishedAt === null && state.items.length > 0;
        if (!resuming) {
            state = {
                date: clock.date,
                trigger,
                startedAt: Date.now(),
                finishedAt: null,
                stopped: false,
                items: [],
                lastError: ''
            };
        } else {
            state.trigger = trigger;
            state.stopped = false;
            state.lastError = '';
        }

        const accounts = await fetchUnsignedAccounts();
        const previous = new Map();
        for (const item of state.items) {
            if (item?.id) {
                previous.set(item.id, item);
            }
        }
        // 已签上的号不再进队列；之前失败/没轮到的保留重试次数
        const remaining = accounts.filter(account => previous.get(account.id)?.status !== 'done');
        // 排期按「每渠道各自记上次时刻」，23:30 封顶；同渠道号多时一轮会拉长，这是刻意的
        const plan = buildMakeupPlan(remaining, current, Date.now() + 5000, Math.random, beijingDayStartMs());
        for (const entry of plan) {
            const old = previous.get(entry.id);
            state.items = state.items.filter(item => item?.id !== entry.id);
            state.items.push({
                id: entry.id,
                name: entry.name,
                provider: entry.provider,
                at: entry.at,
                status: 'waiting',
                attempts: Number(old?.attempts ?? 0),
                message: ''
            });
        }
        if (state.items.length > MAX_ITEMS) {
            state.items = state.items.slice(0, MAX_ITEMS);
        }
        persist();

        if (plan.length === 0) {
            logLine('makeup', `补签轮无需执行（今天都已签到）· ${trigger}`);
            state.finishedAt = Date.now();
            persist();
            return;
        }
        const totalMinutes = Math.max(1, Math.round((plan[plan.length - 1].at - Date.now()) / 60000));
        logLine('makeup', `补签开始（${trigger}）：${plan.length} 个号，预计 ${totalMinutes} 分钟跑完（同渠道间隔 ${current.sameChannelGapMinSec}–${current.sameChannelGapMaxSec} 秒）`);

        const queue = plan.map(entry => state.items.find(item => item.id === entry.id)).filter(Boolean);
        while (queue.length > 0) {
            queue.sort((left, right) => Number(left.at) - Number(right.at));
            const item = queue[0];
            const automatic = trigger === 'schedule';
            while (Date.now() < Number(item.at)) {
                if (automatic && !settings().enabled) {
                    state.stopped = true;
                    break;
                }
                await sleep(Number(item.at) - Date.now());
            }
            if (state.stopped) {
                break;
            }
            queue.shift();
            item.status = 'running';
            item.message = '';
            persist();

            const outcome = await checkOne(item);
            if (outcome.ok) {
                item.status = 'done';
                item.message = outcome.message;
                logLine('makeup', `补签成功：${item.name || item.id}（${item.provider}）${outcome.message ? ` · ${outcome.message}` : ''}`);
            } else {
                const retries = Number(item.attempts ?? 0);
                if (retries < current.maxAttempts) {
                    item.attempts = retries + 1;
                    item.status = 'waiting';
                    item.message = outcome.message;
                    item.at = nextRetryAt(item.provider, Date.now());
                    queue.push(item);
                    logLine('makeup', `补签失败待重试（第 ${item.attempts} 次）：${item.name || item.id}（${item.provider}）· ${outcome.message}`);
                } else {
                    item.status = 'failed';
                    item.message = outcome.message;
                    logLine('makeup', `补签失败（已到重试上限）：${item.name || item.id}（${item.provider}）· ${outcome.message}`);
                }
            }
            persist();
        }
        const counts = summarize();
        state.finishedAt = state.stopped ? null : Date.now();
        persist();
        logLine('makeup', `补签结束（${trigger}）：成功 ${counts.done} / 失败 ${counts.failed} / 共 ${counts.total}${state.stopped ? '（中途停用，剩余待补）' : ''}`);
    }

    /** 启动一轮（同步置 running 防重入，实际执行异步）。 */
    function kick(trigger) {
        if (running) {
            return { started: false, reason: 'running' };
        }
        running = true;
        run(trigger)
            .catch(error => {
                // 拉名单 / 执行出错：finishedAt 保持为空，下一分钟 tick 自动重试
                state.lastError = String(error?.message ?? error);
                logLine('makeup', `补签执行出错：${state.lastError}`);
            })
            .finally(() => {
                running = false;
                persist();
            });
        return { started: true };
    }

    /**
     * 每分钟检查一次：到点、今天没跑过、没有在跑 → 开跑。
     * 开始时刻跟随网关主轮窗口（主轮最晚结束 + 30 分钟），每次现读；
     * 网关窗口一次都没读到过就不自动跑（手动不受影响）。
     */
    async function tick() {
        const current = settings();
        if (!current.enabled || running) {
            return;
        }
        await refreshMainRoundEnd();
        const clock = beijingClock();
        const target = beijingTimeMs(clock.date, startTime());
        if (target === null || Date.now() < target) {
            return;
        }
        // 今天已经完整跑过就不再自动补；中断过的（finishedAt 为空）续跑
        if (state.date === clock.date && state.finishedAt) {
            return;
        }
        kick('schedule');
    }

    /** 手动「立即补签」：不看时刻与开关，点一次跑一轮。 */
    function runNow() {
        return kick('manual');
    }

    function start() {
        loadState();
        timer = setInterval(() => {
            tick().catch(error => logLine('makeup', `补签到点检查出错：${error.message}`));
        }, TICK_MS);
        timer.unref();
        // 启动补看一次：服务在到点之后拉起也能接上当天补签
        tick().catch(error => logLine('makeup', `补签到点检查出错：${error.message}`));
    }

    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        state.stopped = true;
    }

    return { start, stop, status, runNow };
}
