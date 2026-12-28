import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { resolveSkipFamilies, isProviderSkipped } from '../../shared/checkinScope.js';
import { normalizeClaimCredit } from '../../shared/creditDaily.js';
import { pad2 } from './timeUtil.js';

/**
 * 每日签到（Router 全包）：主轮 + 复检轮 + 晚场轮（只补 Trae）。
 *
 * ── 为什么 Router 自己签 ────────────────────────────────────────
 * 网关主轮对滚动窗口账号（LobsterAI）用 `at = until.max(start)` 排期，同一家的
 * 号会全部落到同一秒；补签轮更是整批同秒打完（2026-12-01 实测 Trae 回「本日签到
 * 已暂停自动重试」）。所以网关两类自动任务都由 gatewayCheckinSwitch 自动停用，
 * 签到改由本模块逐号错峰执行。
 *
 * - 名单：GET /api/checkin-center 里 checkedInToday=false 的账号（网关已按
 *   「支持签到」过滤，与签到中心页面同一口径，不自己猜谁支持签到）；
 * - 排除名单：checkinMakeup.skipProviders 里的渠道不参与签到（按渠道族匹配，
 *   见 shared/checkinScope.js）—— 有些渠道压根没有每日福利可领（如 ZCode 只有
 *   赠送套餐，上游固定回 no ZCode gift plan to claim），每天去点只是白挨拒绝；
 * - 顺序：按渠道分组、组内洗牌后轮流穿插，尽量不让两个同渠道的号挨着；
 * - 间隔：跨渠道随机 gapSecMin–gapSecMax 秒；同渠道随机 sameChannelGapMinSec–
 *   sameChannelGapMaxSec 秒（两个同渠道的号之间一定等够这个数）；
 * - 执行：逐个 POST /api/accounts/checkin {id}，一次一个号、串行，绝不走批量；
 * - 失败：按回执分级（见 classifyCheckinFailure）—— 资格问题、上游要求人工、
 *   「今天这个号没有可领的」当天都不再自动打；网络抖动等才按 maxAttempts 重试，
 *   间隔 retryGapMin 分钟，重排时同样遵守同渠道间隔；
 * - 最早可签：取 max(平台自带窗口, 账号 dailyCheckin.until)。平台自带窗口只认
 *   `providerTimes` 显式覆盖与 `providerRows.builtin`（Qoder 10:01、Codar 00:10
 *   这类）；条目默认 `time` 是网关主轮自己的起跑时刻，不当渠道下限 —— 否则 08:00
 *   的主轮会整体被压到 10:01 才开排（2026-12-04 实测）。两者都没有的渠道直接按主轮起点排。
 *
 * ── 两轮自动触发 ────────────────────────────────────────────────
 * 1. **签到主轮（boot 配置键）**：每天 `boot.startTime`（默认 08:00）起跑，
 *    全天错峰，23:30 封顶；进程晚起也会接上当天的剩余量。
 * 2. **复检轮（makeup）**：每天「网关条目最晚 timeEnd + START_OFFSET_MIN 分钟」，
 *    只捡主轮没签上的号；主轮全签完时它空跑结束。
 * 3. **晚场轮（evening）**：只管 Trae（渠道写死，2026-12-04 架构师确认）。Trae 的
 *    「暂时拒绝，请稍后手动重试」是风控粘性拒绝——白天连打连拒、晚上某次放行
 *    （网关库 7 天流水实证：同号 4.5h~29.4h 都签成过，跨 0 点资格刷新，不是滚动
 *    24h 窗口）。被判 manualOnly 的号当天不再进主轮 / 复检轮，等于白白弃签；
 *    晚场轮在 19:00–22:00 给这批号限次补试（默认 2 次、小时级错峰），再失败就
 *    真停手等次日。
 *
 * 名单为 0 且网关账号总数也为 0 时视为「网关还没加载完账号」，整轮不记账、
 * 下一分钟重试 —— 否则刚开机会被误判成「今天已签完」。
 *
 * - 进度：server/data/checkin-makeup.json，只留当天；重启后按网关名单续跑，
 *   已经签上的号不会再打（幂等）。
 * - 手动轮续跑：独立任务每 30 分钟查一次（开机 1 分钟后先查），「立即补签」被
 *   服务重启打断时接着跑剩余号，已签的跳过、同渠道间隔照旧。
 *
 * 只读网关签到窗口（checkin-schedules）、只调它的单号签到接口；
 * 不写网关库、不改网关源码。网关条目的停用由 gatewayCheckinSwitch 负责。
 */

/** 调度 tick：每分钟看一次到没到点；index.js「每日签到」任务行的 intervalSec 也从这换算 */
export const TICK_MS = 60 * 1000;

/**
 * 手动轮续跑：独立任务，每 30 分钟查一次。
 * 「立即补签」被服务重启打断后，原来没有任何入口会接着跑剩余号（tick 只拉主轮 /
 * 复检轮 / 晚场轮），剩余项会永远停在「等待」。这里把它作为单独任务接上：
 * 今天手动轮已开始且未收尾就按原口径重排（先与网关已签对账、已签的不再打、
 * 同渠道仍守 10–20 分钟间隔）。
 */
export const MANUAL_RESUME_INTERVAL_SEC = 30 * 60;
/** 开机后首次续跑检查的延迟：等首轮账号同步完，别在网关还没加载完时白跑一轮 */
const MANUAL_RESUME_FIRST_DELAY_MS = 60 * 1000;

/**
 * 失败回执分级：决定这个号今天还要不要再打上游。
 *
 * 上游的拒绝分五种，混在一起按「重试 N 次」处理只会白打上游、还容易招风控
 * （2026-12-03 实测：lobsterai 一天被同一个资格问题打了 17 次，trae 回了 10 次
 * 「请稍后手动重试」还在自动重试；2026-12-27 实测：loomy 一个号被「当前账号暂不满足
 * 领取条件」连打 4 次，当天一次也没领到）：
 *
 * - `permanent`：账号资格 / 未授权 —— 今天再打多少次都是同一个结果，直接停手；
 * - `manualOnly`：上游明确要求「稍后手动重试」/ 限流 —— 自动轮不再打，留给人工判断；
 * - `verify`：回执说「没看到入账」—— 多半已经签上、只是核对不到，按已签处理不重打；
 * - `ineligible`：上游说「今天这个号没有可领的」—— 当天领不到，当天不再自动重试，
 *   次日重新分级（不是永久失败：明天资格可能就变了）；
 * - `retry`：其余（网络抖动、超时、插件暂不可用）才算真能重试。
 *
 * 判据只认明确文案，不猜；没命中一律照旧重试，避免把临时故障误判成永久失败。
 *
 * ── `ineligible` 的文案清单是怎么定的 ─────────────────────────
 * 拿网关库里 137 种签到回执的真实历史逐条核过（按「账号 + 天」分组，看当天后来
 * 有没有签成过），只有「当天后来签成 0 次」的那几类才归 `ineligible`：
 *
 * | 文案 | 渠道 | 命中 | 当天后来签成 |
 * |---|---|---|---|
 * | 当前账号暂不满足领取条件 | loomy | 7 | 0 |
 * | 已停止免费版每日 Credits / 积分领取 | qoder | 33 | 0 |
 * | 今日登录初始化已提交…不重复初始化 | astudio | 18 | 0 |
 * | 没有已开通的套餐…不能签到 | officeace | 1 | 0 |
 * | no ZCode gift plan to claim | zcode-plugin | 6 | 0 |
 *
 * 反过来，下面三类**故意不归** `ineligible` —— 它们当天晚些时候是真能签成的，
 * 误判成「当天领不到」等于白丢积分：
 * - 「今日每日积分未入账…没有今天的每日发放」（raccoon，19 次里 7 组当天后来签成）→ 仍走 `verify`；
 * - 「您当前版本无法参加此活动」（dumate，8 组里 1 组当天后来签成）→ 仍走 `retry`；
 * - 「本日签到已暂停自动重试」（trae，6 组全部当天后来签成）→ 仍走 `manualOnly`（晚场翻案）。
 *
 * @param {string} message 上游回执 / 异常文案
 * @returns {{policy: 'permanent'|'manualOnly'|'verify'|'ineligible'|'retry', label: string}}
 */
export function classifyCheckinFailure(message) {
    const text = String(message ?? '');
    if (/未授权|检查账号资格|无权限|not\s*authorized|unauthorized/i.test(text)) {
        return { policy: 'permanent', label: '账号资格问题，今天不再重试' };
    }
    if (/请稍后手动重试|暂时拒绝|操作频繁|请求过于频繁|too\s*many\s*requests|rate\s*limit/i.test(text)) {
        return { policy: 'manualOnly', label: '上游要求人工重试，自动轮不再打' };
    }
    if (/未见积分入账|尚未确认领取|未能核对|未确认到账/.test(text)) {
        return { policy: 'verify', label: '未见入账，按已签处理不重打' };
    }
    // 「今天没有可领的」：当天不再自动重试，次日重新分级。
    // 只认上面表里那几类「当天后来签成 0 次」的文案 —— 放宽一个关键字就会误伤
    // 当天晚些时候本来能签成的号（raccoon / dumate / trae 都不在清单里）。
    if (/不满足领取条件|不满足.{0,6}条件|已停止免费版每日|不重复初始化|没有已开通的套餐|no\s*zc?ode\s*gift\s*plan/i.test(text)) {
        return { policy: 'ineligible', label: '今天领不到，今天不再重试' };
    }
    return { policy: 'retry', label: '' };
}

/**
 * 这个号本轮还要不要进队。
 *
 * 五条停手理由，任一命中就不再打上游：
 * 1. 今天已经签上了（done）；
 * 2. 上次回执判为永久失败（retryPolicy 为 permanent）；
 * 3. 上次回执判为 manualOnly —— 但晚场轮（trigger === 'evening'）例外：
 *    晚场就是专门给 manualOnly 的号翻案的风控错峰补试（只补 Trae，见模块头），
 *    其他轮一律跳过；
 * 4. 上次回执判为 ineligible（今天领不到）—— 自动轮不再打，但**次日重新分级**：
 *    今天的进度文件每天换天重置，明天这个号会按新回执重新判一遍；
 * 5. 自动轮且当天重试次数已用满（attempts 跨轮累计，不随轮清零）。
 *
 * 手动轮是人工意图：只跳过已签上的号，其余都再试一次 —— 用户点按钮就是想让它们再跑一遍。
 *
 * @param {object|undefined} prior 该账号今天已有的记录（可能来自别的轮次）
 * @param {object} options
 * @param {string} options.trigger boot / makeup / evening / manual
 * @param {number} options.maxAttempts 每个号当天最多重试几次（不含第一次）
 * @returns {boolean}
 */
export function shouldRetryAccount(prior, { trigger, maxAttempts } = {}) {
    if (!prior) {
        return true;
    }
    if (prior.status === 'done') {
        return false;
    }
    if (trigger === 'manual') {
        return true;
    }
    if (prior.retryPolicy === 'permanent') {
        return false;
    }
    if (prior.retryPolicy === 'ineligible') {
        // 「今天领不到」：当天自动轮不再打上游（重试只是白挨同一条拒绝）。
        // 不是 permanent —— 明天的资格可能就变了，进度文件每天换天重置，
        // 明天主轮会按新回执重新分级。
        return false;
    }
    if (prior.retryPolicy === 'manualOnly') {
        // 晚场轮专给这批号翻案；其余轮不打（上游明确要求人工，自动重试只会白烧耐心）
        return trigger === 'evening';
    }
    const used = Number(prior.attempts ?? 0);
    const limit = Number(maxAttempts ?? 0);
    if (Number.isFinite(used) && Number.isFinite(limit) && used >= limit) {
        return false;
    }
    return true;
}

/**
 * 手动轮要不要续跑（纯函数，单测覆盖）。
 *
 * 「立即补签」是人的一次性意图，被服务重启 / 异常打断后没有入口会接着跑，
 * 剩余项会永远停在「等待」。判据：功能开着、没有别的轮在跑、今天的手动轮
 * 开过（startedAt > 0）且没收到 finishedAt。
 *
 * @param {object} state 当天进度（date / rounds）
 * @param {string} today 北京时间今天 YYYY-MM-DD
 * @param {{enabled?:boolean, running?:boolean}} [runtime]
 * @returns {{resume:boolean, reason:'disabled'|'running'|'nothing'|'resume'}}
 */
export function shouldResumeManualRound(state, today, { enabled = true, running = false } = {}) {
    if (!enabled) {
        return { resume: false, reason: 'disabled' };
    }
    if (running) {
        return { resume: false, reason: 'running' };
    }
    // 跨天的旧进度不是今天的续跑对象
    if (!state || String(state.date ?? '') !== String(today ?? '')) {
        return { resume: false, reason: 'nothing' };
    }
    const book = state.rounds?.manual;
    if (!book || !Number(book.startedAt) || book.finishedAt) {
        return { resume: false, reason: 'nothing' };
    }
    return { resume: true, reason: 'resume' };
}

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

/**
 * 晚场轮常量（只补 Trae，渠道写死不配置）：
 * - 19:00 起跑、22:00 截止（北京时间），22 点后绝不上游；
 * - 只捡当天被判 manualOnly 的 Trae 号（风控粘性拒绝，见模块头），每号最多补试
 *   EVENING_MAX_ATTEMPTS 次（晚场自己的计数，不占主轮的 maxAttempts 预算）；
 * - 时刻与次数都是常量：改这里要连着 server/test/checkinMakeup.test.js 一起改。
 */
export const EVENING_PROVIDER = 'trae';
export const EVENING_START = '19:00';
export const EVENING_END = '22:00';
export const EVENING_MAX_ATTEMPTS = 2;

/**
 * 网关窗口读数的缓存时长：status() 由签到页与总览页各自轮询，
 * 两页同时开着时每 10 秒各问一次，不加缓存每分钟要打网关 12 次。
 */
const MAIN_ROUND_CACHE_TTL_MS = 30 * 1000;

/** 当天零点起的分钟数 → HH:MM（跨天按 24 小时回绕）。 */
function formatMinutes(totalMinutes) {
    const wrapped = ((Math.round(Number(totalMinutes)) % 1440) + 1440) % 1440;
    return `${pad2(Math.floor(wrapped / 60))}:${pad2(wrapped % 60)}`;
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
 * 算出来超过上限的号不再排：宁可留给下一轮 / 次日，不排到上限之后。
 * 上限默认当天 23:30；调用方也可传更早的 limitMs。
 *
 * @param {Array<{id:string,name:string,provider:string,notBefore?:number}>} accounts 今天还没签的账号
 * @param {object} settings 补签配置（gapSecMin / gapSecMax / sameChannelGap*）
 * @param {number} startMs 第一个号的时刻（毫秒）
 * @param {Function} random 随机源（测试注入；默认 Math.random）
 * @param {number} [dayStartMs] 当天零点（毫秒）；用于套 23:30 封顶。不传按 startMs 所在自然日（UTC）近似。
 * @param {number} [limitMs] 排期上限（毫秒）；传了就优先于 23:30 封顶
 * @param {Map<string, number>} [seedLastAt] 各渠道今天已经排过的最后时刻（毫秒）。
 *   服务重启后主轮会重排，若不带这个，同渠道上一个号刚签过 1 分钟又会被排上 —— 正是上游风控抓的连打。
 *   传了就以它为同渠道间隔的起点；不传按本轮内部从零算。键按族键归一（见 options.familyKeyOf）。
 * @param {Function} [familyKeyOf] 渠道 id → 族键（shared/channelFamily.js 的 familyKeyOf）。
 *   传了就按族算「同渠道间隔」：同一家上游的插件条目（raccoon / raccoon-plugin）的号
 *   互相守 10–20 分钟间隔，不再背靠背签同一家上游；不传按真渠道 id（独立渠道行为不变）。
 * @returns {Array<{id:string,name:string,provider:string,at:number}>}
 */
export function buildMakeupPlan(accounts, settings, startMs, random = Math.random, dayStartMs = null, limitMs = null, seedLastAt = null, familyKeyOf = null) {
    /** 渠道 id → 间隔口径键：给了族函数按族算，否则按渠道 id 本身 */
    const gapKeyOf = (provider) => {
        const id = String(provider ?? '');
        if (typeof familyKeyOf !== 'function') {
            return id;
        }
        const key = familyKeyOf(id);
        return key || id;
    };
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
    // 上限：调用方给了就按它，否则退回 23:30 封顶
    const hasLimit = limitMs !== null && limitMs !== undefined && Number.isFinite(Number(limitMs));
    const limitAt = hasLimit ? Number(limitMs) : dayStart + DAY_LIMIT_MINUTES * 60 * 1000;

    const plan = [];
    let previousAt = anchor;
    let cappedCount = 0;
    // 同渠道起点：带上调用方给的「今天该渠道已经排过的最后时刻」，
    // 这样服务重启重排时，刚签过的渠道不会被 1 分钟后再打一次（上游风控抓的就是这个）。
    const lastAtByProvider = new Map();
    if (seedLastAt instanceof Map) {
        for (const [provider, at] of seedLastAt) {
            const value = Number(at);
            if (provider && Number.isFinite(value) && value > 0) {
                const key = gapKeyOf(provider);
                // 同族多条记录取更晚的那条（改造前按真渠道存的旧 seed 也归到族上）
                if (value > (lastAtByProvider.get(key) ?? 0)) {
                    lastAtByProvider.set(key, value);
                }
            }
        }
    }
    for (const account of ordered) {
        const gapKey = gapKeyOf(account.provider);
        const sameProviderAt = lastAtByProvider.get(gapKey);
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
        // 账号最早可签时间：Qoder 等渠道的生效时刻 / 滚动窗口 until，排期不得早于它
        const notBefore = Number(account.notBefore);
        if (Number.isFinite(notBefore) && notBefore > at) {
            at = notBefore;
        }
        // 上限封顶：排不下的号留给下一轮 / 次日主轮，不再往上限之后堆。
        // at 沿 previousAt 单调不减（每个号都 max 上一个号的时刻），所以这里 break 与
        // 逐个 continue 等价；用 break 顺带把「被剪掉的条数」一次算出来。
        if (at > limitAt) {
            cappedCount = ordered.length - plan.length;
            break;
        }
        plan.push({ id: account.id, name: account.name ?? '', provider: account.provider, at });
        lastAtByProvider.set(gapKey, at);
        previousAt = at;
    }
    // cappedCount > 0 = 有号被上限剪掉（调用方要区分「全签完」和「被剪光」——
    // 剪光时不该把这一轮标成已完成，否则当天剩下的号就此没人补了）。
    // 不可枚举挂属性：数组仍是纯数组（deepEqual / JSON 序列化都不受影响），
    // 调用方用 plan.cappedCount 读。
    Object.defineProperty(plan, 'cappedCount', { value: cappedCount, enumerable: false });
    return plan;
}

/**
 * 网关主轮最晚结束时刻：所有启用条目 `timeEnd` 里最晚的那个（HH:MM）。
 * 只认启用条目 —— 关掉的条目到点也不跑，不该把补签起点往后推。
 * 没有可用条目返回 null（页面显示「等待网关时间」，不自动跑）。
 *
 * @param {Array<{enabled?:boolean,timeEnd?:string}>} entries 网关签到条目
 * @param {boolean} [includeDisabled] 是否把已停用条目也算上（Router 全接管后仍用它的窗口作参考）
 * @returns {string|null} HH:MM
 */
export function latestMainRoundEnd(entries, includeDisabled = false) {
    let latest = null;
    let latestMinutes = -1;
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || (!includeDisabled && entry.enabled !== true)) {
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
 * 只作页面展示（网关窗口参考）；Router 全接管后网关条目已停用，
 * 调用方通常传 includeDisabled=true 从停用条目里取窗口参考。
 *
 * @param {Array<{enabled?:boolean,time?:string}>} entries 网关签到条目
 * @param {boolean} [includeDisabled] 是否把已停用条目也算上
 * @returns {string|null} HH:MM
 */
export function earliestMainRoundStart(entries, includeDisabled = false) {
    let earliest = null;
    let earliestMinutes = Infinity;
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || (!includeDisabled && entry.enabled !== true)) {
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
 * 各渠道「平台自带窗口」时刻（HH:MM 换算成分钟数）：排期时该渠道的最早下限。
 *
 * 只认两种真实约束：
 * 1. 条目 `providerTimes` 里给该渠道显式配的时刻（网关界面逐家覆盖）；
 * 2. `providerRows[].builtin` —— 平台自带窗口（网关文档口径：Qoder 10:01、ZCode 19:01），
 *    为空表示「跟随条目时刻」，不是上游限制。
 *
 * **不认条目默认 `time`**：那只是网关自己主轮的起跑时刻（Router 全接管后已停用），
 * 拿它当所有渠道的下限会把 08:00 的主轮整体压到 10:01 才开始（2026-12-04 实测）。
 * 只有老网关完全不返回 `providerRows` 时才退回条目 `time` 兜底，避免失去平台窗口保护。
 *
 * @param {Array<object>} entries 网关签到条目
 * @returns {Map<string, number>} 渠道 → 当天最早可签的分钟数（0–1439）；无下限的渠道不在表里
 */
export function buildProviderStartTimes(entries) {
    const result = new Map();
    /** 同一渠道多条条目时取最早的时刻。 */
    const keepEarliest = (provider, minutes) => {
        const previous = result.get(provider);
        if (previous === undefined || minutes < previous) {
            result.set(provider, minutes);
        }
    };
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry) {
            continue;
        }
        const overrides = entry.providerTimes && typeof entry.providerTimes === 'object' && !Array.isArray(entry.providerTimes)
            ? entry.providerTimes
            : {};
        const rows = Array.isArray(entry.providerRows) ? entry.providerRows : null;
        if (rows === null) {
            // 老网关不带 providerRows：按条目 time 兜底，providerTimes 仍优先
            const fallback = parseHm(entry.time);
            for (const raw of Array.isArray(entry.providers) ? entry.providers : []) {
                const provider = String(raw ?? '');
                if (!provider) {
                    continue;
                }
                const override = parseHm(overrides[provider]);
                if (override !== null) {
                    keepEarliest(provider, override);
                } else if (fallback !== null) {
                    keepEarliest(provider, fallback);
                }
            }
            continue;
        }
        for (const row of rows) {
            const provider = String(row?.id ?? '');
            if (!provider) {
                continue;
            }
            // 显式覆盖优先；其次平台自带窗口；都没有 = 无平台约束，不设下限
            const override = parseHm(overrides[provider]);
            if (override !== null) {
                keepEarliest(provider, override);
                continue;
            }
            const builtin = parseHm(row?.builtin);
            if (builtin !== null) {
                keepEarliest(provider, builtin);
            }
        }
    }
    return result;
}

/**
 * 用网关真值给今天的进度对账：网关说「今天已签」的号，本服务不该还挂着待补。
 *
 * 为什么必须有这一步：手动轮被服务重启打断后没人续跑（tick 只拉主轮与复检轮），
 * 它排下但没跑成的号会永远停在 waiting；而这些号往往早被别的轮次签上了，
 * 于是页面「待补」数比网关的「未签」数多出一截（2026-12-03 实测待补 6 / 网关缺 2）。
 * 进度是给人看的，必须跟网关同一个真值。
 *
 * 只改状态不改别的：原失败原因留在 message 里，方便复核「网关说签上了但当时报错」。
 * 纯函数（不改入参以外的东西、不打日志），调用方负责落盘与写日志。
 *
 * @param {Array<object>} items 当天进度记录（原地修改）
 * @param {Set<string>} signedIds 网关认定的今日已签账号 id
 * @returns {Array<{id:string,name:string,provider:string,from:string}>} 被修正的记录（空 = 无需对账）
 */
export function reconcileSignedItems(items, signedIds) {
    const fixed = [];
    if (!(signedIds instanceof Set) || signedIds.size === 0 || !Array.isArray(items)) {
        return fixed;
    }
    for (const item of items) {
        if (!item?.id || item.status === 'done') {
            continue;
        }
        if (!signedIds.has(String(item.id))) {
            continue;
        }
        const from = item.status ?? 'waiting';
        item.status = 'done';
        item.retryPolicy = '';
        const note = '网关已显示今日已签';
        item.message = item.message ? `${item.message}（${note}）` : note;
        fixed.push({ id: String(item.id), name: item.name ?? '', provider: item.provider ?? '', from });
    }
    return fixed;
}

/**
 * 创建每日签到任务。
 *
 * @param {object} options
 * @param {object} options.config     运行时配置（读 config.routing.checkinMakeup）
 * @param {object} options.client     gatewayClient（checkinCenter / checkinAccount / checkinSchedules）
 * @param {Function} options.logLine  日志工具 (scope, message)
 */
export function createCheckinMakeup({ config, client, logLine, familyKeyOf = null }) {
    /**
     * 当天进度：`rounds` 里按轮（boot / makeup）各记一份，互不吞并；
     * `date` / `items[]` 是页面展示用的合并视图（两轮的号合在一张表里）。
     */
    let state = {
        date: '',
        trigger: '',
        startedAt: 0,
        finishedAt: null,
        stopped: false,
        items: [],
        lastError: '',
        /** 逐轮记账：{ boot: {trigger,startedAt,finishedAt,stopped,itemIds[]}, makeup: {...} } */
        rounds: {}
    };
    /** 是否有一轮在跑（防重入） */
    let running = false;
    /** 到点检查定时器 */
    let timer = null;
    /** 最近一次读到的网关主轮结束时刻（HH:MM）；网关暂时不通时沿用，不耽误到点 */
    let mainRoundEnd = null;
    /** 最近一次读到的网关主轮开始时刻（HH:MM）；只作展示与兼容兜底 */
    let mainRoundStart = null;
    /** 每家渠道的平台自带窗口时刻（分钟）：buildProviderStartTimes 算；表里没有 = 该渠道无平台约束 */
    let providerStartTimes = new Map();
    /** 网关窗口上次真读的时刻（毫秒）；0 = 还没读过 */
    let mainRoundReadAt = 0;
    /** 手动轮续跑任务的定时器与最近一次检查读数（任务行展示用） */
    let resumeTimer = null;
    let resumeFirstTimer = null;
    let resumeState = { lastAt: 0, lastOk: null, lastDetail: '', nextAt: 0 };

    /** 当前生效配置（每次现读，页面保存后立即生效，不必重启）。 */
    function settings() {
        return config.routing.checkinMakeup;
    }

    /**
     * 真读一次网关窗口（不走缓存）。
     * Router 全接管后网关条目已停用，但条目的 time / timeEnd 仍作复检轮起点参考，
     * providerRows.builtin / providerTimes 作平台自带窗口参考，所以这里 includeDisabled=true。
     */
    async function readMainRound() {
        try {
            const data = await client.checkinSchedules();
            const entries = Array.isArray(data?.schedules) ? data.schedules : [];
            const start = earliestMainRoundStart(entries, true);
            if (start !== null) {
                mainRoundStart = start;
            } else if (parseHm(data?.time) !== null) {
                mainRoundStart = String(data.time);
            }
            const latest = latestMainRoundEnd(entries, true);
            if (latest !== null) {
                mainRoundEnd = latest;
            }
            // 渠道下限只认平台自带窗口（providerTimes 覆盖 / providerRows.builtin），
            // 条目默认 time 是网关主轮起跑时刻，不能拿来压住 Router 的 08:00 主轮。
            providerStartTimes = buildProviderStartTimes(entries);
        } catch (error) {
            // 网关不通是常态：沿用上次窗口参考；一次都没读到就不自动跑复检轮
            if (mainRoundEnd === null || mainRoundStart === null) {
                logLine('makeup', `读网关签到窗口失败（复检轮暂不自动跑）：${error.message}`);
            }
        }
        return { start: mainRoundStart, end: mainRoundEnd };
    }

    /**
     * 刷新网关窗口参考（带缓存）。
     * status() 被签到页与总览页各自轮询，不加缓存时两页同时开着每分钟会打网关 12 次。
     * tick / 手动轮走 force=true 现读（到点判定不能吃旧窗口）。
     *
     * @param {boolean} [force] 跳过缓存
     */
    async function refreshMainRound(force = false) {
        const fresh = Date.now() - mainRoundReadAt < MAIN_ROUND_CACHE_TTL_MS;
        if (!force && mainRoundReadAt > 0 && fresh) {
            return { start: mainRoundStart, end: mainRoundEnd };
        }
        const result = await readMainRound();
        mainRoundReadAt = Date.now();
        return result;
    }

    /** 复检开始时刻（HH:MM）：网关条目最晚结束 + 30 分钟；没读到窗口返回 null。 */
    function startTime() {
        return makeupStartTime(mainRoundEnd, START_OFFSET_MIN);
    }

    /**
     * 今天这一轮的记账本（rounds 里按轮各记一份，互不吞并）；不是今天的返回 null。
     *
     * 为什么必须按日期取：rounds 是「当天」的进度，跨天之后它属于昨天。而 tick() 正是用
     * roundFinished 判「今天这轮跑完了吗」——以前这里不看日期，读到的还是昨天留下的
     * finishedAt，于是主轮 / 复检轮 / 晚场轮在跨天之后永远被判成「今天已跑完」，
     * 进程不重启就整天一个号都不签（run() 里那段跨天重置要等第一次 kick 才执行，
     * 而 kick 恰恰被这道判断挡住了，形成死锁）。按日期取之后，跨天第一次 tick 就能
     * 正常 kick，交给 run() 重置进度。
     *
     * @param {string} round boot / makeup / evening / manual
     * @returns {object|null}
     */
    function roundBookOf(round) {
        if (state.date !== beijingClock().date) {
            return null;
        }
        const book = state.rounds?.[round];
        if (!book || typeof book !== 'object') {
            return null;
        }
        return book;
    }

    /**
     * 某轮今天跑完了吗。按轮分开记：主轮跑完不影响复检轮，反之亦然。
     *
     * @param {string} round boot / makeup
     */
    function roundFinished(round) {
        const book = roundBookOf(round);
        return Boolean(book && book.finishedAt);
    }

    /** 某轮今天是否已开始过（中断续跑用）。 */
    function roundStarted(round) {
        const book = roundBookOf(round);
        return Boolean(book && book.startedAt);
    }

    /**
     * 跨天把进度整份换成新的一天（清空 items / rounds），返回是否换过天。
     *
     * 为什么要单独抽出来：`state.date` 原先只在 `run()` 里推进，而 tick() 靠
     * roundFinished 判到点（现在它按日期取，跨天会判成「没跑过」），于是跨天之后
     * 页面在当天第一轮开跑之前会一直拿着**昨天的 items** 当今天的进度展示
     * （`today.date` 也还是昨天）。这里在每次 status() / tick() 入口先对一次日期，
     * 跨天就把展示与统计一起归零，页面不会出现「今天已签 47 个」这种假读数。
     * 只清内存与落盘，不碰网关。
     *
     * **有一轮在跑时不清**：run() 的队列里握着 item 对象的引用，这时换掉 state.items
     * 会让那些号从进度里消失（队列照打、页面看不到）。跨天时跑着的那一轮本身会把
     * state.date 写成它开跑那天；等它收尾后的下一次 tick / status 再归零即可。
     */
    function rolloverDay() {
        if (running) {
            return false;
        }
        const today = beijingClock().date;
        if (state.date === today) {
            return false;
        }
        // state.date 为空 = 本次进程还没跑过任何一轮（开关关着 / 刚启动没读到当天文件），
        // 没有旧进度要清，只记日期、不落盘（免得每次启动都写一个空进度文件）
        const hadState = state.date !== '';
        state = { date: today, trigger: '', startedAt: 0, finishedAt: null, stopped: false, items: [], lastError: '', rounds: {} };
        if (hadState) {
            persist();
        }
        return true;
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
                    lastError: String(parsed.lastError ?? ''),
                    rounds: parsed.rounds && typeof parsed.rounds === 'object' && !Array.isArray(parsed.rounds)
                        ? parsed.rounds
                        : {}
                };
            }
        } catch (error) {
            logLine('makeup', `补签进度读取失败（按空进度开始）：${error.message}`);
        }
    }

    /**
     * 统计：待补 / 已补 / 失败 / 进行中。
     *
     * @param {string} [round] 只统计某一轮（boot / makeup / manual）；不传 = 全部合起来
     */
    function summarize(round = '') {
        const rows = round ? state.items.filter(item => item?.round === round) : state.items;
        const counts = { total: rows.length, done: 0, failed: 0, waiting: 0, running: 0 };
        for (const item of rows) {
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

    /**
     * 下一次自动执行时刻（毫秒）：主轮 / 复检轮 / 晚场轮里最近的那个。
     * 主轮从 boot.startTime 起全天跑，23:30 封顶；复检轮仍按网关 timeEnd + 30 分钟；
     * 晚场轮 19:00–22:00 只补 Trae（常量，不配置）。
     */
    function nextRunAtMs(nowMs = Date.now()) {
        const clock = beijingClock(nowMs);
        const dayMs = 24 * 60 * 60 * 1000;
        const candidates = [];
        const current = settings();

        if (current.boot?.enabled) {
            const bootStart = beijingTimeMs(clock.date, current.boot.startTime);
            const dayLimit = beijingTimeMs(clock.date, '23:30');
            if (bootStart !== null) {
                if (roundFinished('boot')) {
                    candidates.push(bootStart + dayMs);
                } else if (nowMs < bootStart) {
                    candidates.push(bootStart);
                } else if (dayLimit !== null && nowMs >= dayLimit) {
                    candidates.push(bootStart + dayMs);
                } else {
                    candidates.push(nowMs);
                }
            }
        }

        const makeupToday = beijingTimeMs(clock.date, startTime());
        if (makeupToday !== null) {
            if (roundFinished('makeup')) {
                candidates.push(makeupToday + dayMs);
            } else if (nowMs < makeupToday) {
                candidates.push(makeupToday);
            } else {
                candidates.push(nowMs);
            }
        }

        // 晚场轮：19:00 起跑；22:00 后今天不再跑（到点整轮收尾，没有跨天排队）
        const eveningStart = beijingTimeMs(clock.date, EVENING_START);
        const eveningEnd = beijingTimeMs(clock.date, EVENING_END);
        if (eveningStart !== null && eveningEnd !== null) {
            if (roundFinished('evening')) {
                candidates.push(eveningStart + dayMs);
            } else if (nowMs < eveningStart) {
                candidates.push(eveningStart);
            } else if (nowMs >= eveningEnd) {
                // 过了 22:00：晚场今天不再开新轮（白天错过就等明天主轮）
                candidates.push(eveningStart + dayMs);
            } else {
                candidates.push(nowMs);
            }
        }
        return candidates.length > 0 ? Math.min(...candidates) : 0;
    }

    /**
     * 今日状态快照（页面轮询用）。
     * 现读一次网关窗口，把推导出的两轮时刻一起下发 —— 页面不自己算，也不写死。
     * 顺带清一次被排除渠道的进度：排除名单改完，页面立即生效（不等下一轮）。
     */
    async function status() {
        // 跨天先归零：否则在当天第一轮开跑之前，页面一直拿昨天的 items 当今天展示
        rolloverDay();
        await refreshMainRound();
        const pruned = pruneSkippedItems();
        if (pruned > 0) {
            persist();
            logLine('makeup', `签到范围排除名单生效：清掉 ${pruned} 条不参与签到的进度记录`);
        }
        const current = settings();
        return {
            config: settings(),
            running,
            /** 网关主轮最晚结束时刻（HH:MM）；null = 没读到 */
            mainRoundEnd,
            /** 补签开始时刻（主轮结束 + 30 分钟）；null = 没读到网关窗口，不自动跑 */
            startTime: startTime(),
            /** 网关主轮最早开始时刻（HH:MM）；null = 没读到 */
            mainRoundStart,
            /** 签到主轮（沿用 boot 配置键）：全天执行，23:30 封顶 */
            boot: {
                enabled: current.boot?.enabled === true,
                startTime: current.boot?.startTime ?? '08:00',
                endTime: '23:30',
                finished: roundFinished('boot'),
                started: roundStarted('boot')
            },
            /** 复检轮：起点跟着网关窗口走，单独给一份状态，页面不用自己从 roundCounts 猜 */
            makeup: {
                startTime: startTime(),
                finished: roundFinished('makeup'),
                started: roundStarted('makeup')
            },
            /** 晚场轮：只补 Trae 的 manualOnly 号，时刻与次数都是常量 */
            evening: {
                provider: EVENING_PROVIDER,
                startTime: EVENING_START,
                endTime: EVENING_END,
                maxAttempts: EVENING_MAX_ATTEMPTS,
                finished: roundFinished('evening'),
                started: roundStarted('evening')
            },
            nextRunAt: nextRunAtMs(),
            lastError: state.lastError,
            today: {
                date: state.date,
                trigger: state.trigger,
                startedAt: state.startedAt,
                finishedAt: state.finishedAt,
                stopped: state.stopped,
                counts: summarize(),
                /** 分轮计数：主轮 / 复检轮 / 晚场轮各一份，页面分开显示 */
                roundCounts: {
                    boot: summarize('boot'),
                    makeup: summarize('makeup'),
                    evening: summarize('evening'),
                    manual: summarize('manual')
                },
                items: state.items.map(item => ({
                    id: item.id,
                    name: item.name ?? '',
                    provider: item.provider ?? '',
                    at: Number(item.at ?? 0),
                    status: item.status ?? 'waiting',
                    // 页面这一列是「这个号今天一共重试了几次」：主轮/复检与晚场各自记账
                    // （预算互不占用），展示时合并成一个数，不新增响应字段。
                    attempts: Number(item.attempts ?? 0) + Number(item.eveningAttempts ?? 0),
                    /** 失败分级：permanent / manualOnly / verify / retry；空 = 没失败过 */
                    retryPolicy: item.retryPolicy ?? '',
                    round: item.round ?? '',
                    message: item.message ?? '',
                    /** 本次签到所得（网关 claim.credit）：null = 插件没给或读不到 */
                    credit: item.credit === null || item.credit === undefined
                        ? null
                        : Number(item.credit),
                    /** 连签天数（网关 claim.streak）：null = 读不到 */
                    streak: item.streak === null || item.streak === undefined
                        ? null
                        : Number(item.streak)
                }))
            }
        };
    }

    /**
     * 今天已签到各号的结构化结果：账号 id → { credit, streak }。
     *
     * 给「每日积分」台账用：拿到网关的结构化 `claim.credit` 时，
     * 「签到所得」是精确值；拿不到就退回收执原文解析（口径见 shared/creditDaily.js）。
     *
     * @returns {Map<string, {credit: number|null, streak: number|null}>} 账号 id → 结果
     */
    function structuredClaims() {
        const claims = new Map();
        for (const item of state.items) {
            const id = String(item?.id ?? '');
            if (!id) {
                continue;
            }
            const credit = item.credit === null || item.credit === undefined
                ? null
                : Number(item.credit);
            const streak = item.streak === null || item.streak === undefined
                ? null
                : Number(item.streak);
            if (credit === null && streak === null) {
                continue;
            }
            claims.set(id, { credit, streak });
        }
        return claims;
    }

    /**
     * 当前排除名单（不参与签到的渠道）：现读配置，页面保存后立即生效。
     * 名单项是渠道 id，按渠道族归一（同 AGENTS 1.6 口径）。
     */
    function skipFamilies() {
        const list = settings().skipProviders ?? [];
        return resolveSkipFamilies(Array.isArray(list) ? list : [], familyKeyOf);
    }

    /**
     * 从签到中心取今天还没签的账号，同时带回网关当前认定的账号总数与已签集合。
     *
     * `signedIds` 是网关说「今天已经签上」的账号 id：既用来决定签谁（下面的 accounts），
     * 也用来给本服务的进度对账（见 reconcileWithGateway）—— 两处必须同一份口径，
     * 否则会出现「网关显示 51/53，页面却还挂着 6 个待补」这种自相矛盾。
     */
    async function fetchUnsignedAccounts() {
        const center = await client.checkinCenter();
        const accounts = [];
        const signedIds = new Set();
        const skippedProviders = new Set();
        const skipKeys = skipFamilies();
        const clock = beijingClock();
        let total = 0;
        for (const group of center.providers ?? []) {
            const provider = String(group?.id ?? '');
            if (!provider) {
                continue;
            }
            const rows = Array.isArray(group.accounts) ? group.accounts : [];
            // total 保留网关口径的全量账号数（含被排除的渠道）：
            // 「网关还没加载完」判的是网关有没有给出账号，与 Router 自己签谁无关
            total += rows.length;
            if (isProviderSkipped(provider, skipKeys, familyKeyOf)) {
                skippedProviders.add(provider);
                continue;
            }
            const providerMinutes = providerStartTimes.get(provider);
            const providerStart = providerMinutes === undefined ? null : beijingTimeMs(clock.date, formatMinutes(providerMinutes));
            for (const account of rows) {
                if (!account?.id) {
                    continue;
                }
                if (account.checkedInToday === true) {
                    signedIds.add(String(account.id));
                    continue;
                }
                // 最早可签 = max(渠道生效时刻, 滚动窗口 until)；没有就退 0
                const until = Number(account?.dailyCheckin?.until);
                let notBefore = providerStart ?? 0;
                if (Number.isFinite(until) && until > notBefore) {
                    notBefore = until;
                }
                accounts.push({
                    id: String(account.id),
                    name: String(account.name ?? ''),
                    provider,
                    notBefore
                });
            }
        }
        return { accounts, total, signedIds, skippedProviders };
    }

    /**
     * 用网关真值给今天的进度对账：网关说「今天已签」的号，本服务不该还挂着待补。
     *
     * 判据与改法都在 reconcileSignedItems（纯函数，单测覆盖），这里只负责落盘与写日志。
     *
     * @param {Set<string>} signedIds 网关认定的今日已签账号 id
     * @returns {number} 本次对账修正的记录条数
     */
    function reconcileWithGateway(signedIds) {
        const fixed = reconcileSignedItems(state.items, signedIds);
        if (fixed.length === 0) {
            return 0;
        }
        for (const row of fixed) {
            logLine('makeup', `进度对账：${row.name || row.id}（${row.provider}）网关已签，记录由 ${row.from} 改为已签`);
        }
        persist();
        return fixed.length;
    }

    /**
     * 清掉被排除渠道的历史进度：这些渠道不再参与签到，留在进度里只会让
     * 「待补」永远挂着（排除后没有人会再去碰它们）。只动本服务的进度记录，
     * 不影响网关侧的签到台账。配置变更与每轮开跑时都会调一次。
     *
     * @returns {number} 清掉的记录条数
     */
    function pruneSkippedItems() {
        const skipKeys = skipFamilies();
        if (skipKeys.size === 0 || !Array.isArray(state.items) || state.items.length === 0) {
            return 0;
        }
        const kept = state.items.filter(item => !item?.provider
            || !isProviderSkipped(item.provider, skipKeys, familyKeyOf));
        const removed = state.items.length - kept.length;
        if (removed === 0) {
            return 0;
        }
        state.items = kept;
        // 各轮的记账清单同步去掉这些 id，轮次统计口径保持一致
        for (const book of Object.values(state.rounds ?? {})) {
            if (Array.isArray(book?.itemIds)) {
                book.itemIds = book.itemIds.filter(id => kept.some(item => item.id === id));
            }
        }
        return removed;
    }

    /**
     * 同渠道下一号的最早时刻：与该渠道最近一个未完成号的时刻至少隔开同渠道最小间隔。
     *
     * 「同渠道」按**渠道族**比（与排期口径一致）：trae 与 trae-cn 是同一家上游，
     * 只按真渠道 id 比的话，trae 的重试不会看到 trae-cn 已排的时刻 —— 两个同族号
     * 的重试会背靠背打同一家上游（风控抓的正是这种连打）。familyKeyOf 没注入时
     * 退回真渠道 id，独立渠道行为不变。
     */
    function nextAtForSameChannel(provider, baseMs) {
        const settingsNow = settings();
        const familyOf = (id) => {
            const text = String(id ?? '');
            if (typeof familyKeyOf !== 'function') {
                return text;
            }
            const key = familyKeyOf(text);
            return key || text;
        };
        const targetFamily = familyOf(provider);
        let latest = 0;
        for (const item of state.items) {
            if (!item?.provider) {
                continue;
            }
            if (item.status === 'done') {
                continue;
            }
            if (familyOf(item.provider) !== targetFamily) {
                continue;
            }
            latest = Math.max(latest, Number(item.at ?? 0));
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
     *
     * 返回 { ok, message, credit, streak }：
     * - `credit` / `streak` 取网关 claim 里的结构化字段（`credit` = 本次领到的积分，
     *   `streak` = 连签天数）。网关插件协议 `CheckinReport` 带这两个字段；
     *   插件没给就是 null（读不到，页面写「—」，不补 0）；
     * - `message` 仍是回执原文（各家文案不统一，失败分级靠它判）。
     * 异常一律记成失败（由上层决定要不要重试）。
     *
     * @param {object} item 签到条目
     * @returns {Promise<{ok:boolean, message:string, credit:number|null, streak:number|null}>}
     */
    async function checkOne(item) {
        try {
            const result = await client.checkinAccount(item.id, CHECKIN_TIMEOUT_MS);
            const rows = Array.isArray(result?.results) ? result.results : [];
            const row = rows.find(candidate => candidate?.id === item.id) ?? rows[0] ?? null;
            const claim = row?.claim ?? null;
            // 成功判据与网关自己的「今天已完成」判定同源（core::billing::checkin 的
            // checkin_completed_today）：真领到（success）、上游说今天已领过（alreadyCompleted）、
            // outcome 是 claimed / done 都算签上。
            // 网关的 succeeded 计数正常情况下已经覆盖这几种，这里再按单行判一次是为了
            // 不把「这个号今天到底签上没有」押在网关那个聚合计数上：单号调用时
            // results 只有一行，逐行判定与聚合计数应当一致，不一致时以行为准。
            // outcome 只认 claimed / done 两个枚举（与网关同源）；inactive / ineligible
            // 这类「此刻没得领」不算成功，交上层按失败分级处理（可能判 retry 稍后再试）。
            const outcome = String(claim?.outcome ?? '');
            const gained = normalizeClaimCredit(claim);
            if (Number(result?.succeeded ?? 0) > 0
                || claim?.success === true
                || claim?.alreadyCompleted === true
                || outcome === 'claimed'
                || outcome === 'done') {
                return {
                    ok: true,
                    message: claim?.msg ?? row?.message ?? '',
                    credit: gained.credit,
                    streak: gained.streak
                };
            }
            const message = row?.error || claim?.msg || (Array.isArray(result?.failed) ? result.failed[0] : '') || '未领取';
            return { ok: false, message: String(message).slice(0, 160), credit: null, streak: null };
        } catch (error) {
            return { ok: false, message: String(error?.message ?? error).slice(0, 160), credit: null, streak: null };
        }
    }

    /**
     * 跑一轮：拉名单 → 排计划 → 逐号错峰签到（失败重排）。
     * 中途把开关关掉（自动轮）就停，剩下的保持 waiting，下次手动/明天再来。
     *
     * @param {string} trigger boot / makeup / manual
     * @param {object} [options]
     * @param {number|null} [options.deadlineMs] 可选排期上限；主轮不传（按 23:30 封顶）
     * @param {boolean} [options.automatic] 是否自动轮（关开关要能中途停）
     */
    async function run(trigger, { deadlineMs = null, automatic = false } = {}) {
        const current = settings();
        const clock = beijingClock();
        const dayChanged = state.date !== clock.date;
        // 换天就整份重置（两轮的记账一起清）；同一天中断过则续跑
        if (dayChanged) {
            state = { date: clock.date, trigger, startedAt: Date.now(), finishedAt: null, stopped: false, items: [], lastError: '', rounds: {} };
        }
        const book = state.rounds[trigger] && typeof state.rounds[trigger] === 'object' ? state.rounds[trigger] : {};
        // 本轮是续跑还是新开：本轮有过 startedAt 且没 finishedAt 就是续跑
        const resuming = Boolean(book.startedAt) && !book.finishedAt;
        state.rounds[trigger] = resuming
            ? { ...book, stopped: false }
            : { trigger, startedAt: Date.now(), finishedAt: null, stopped: false, itemIds: [] };
        state.trigger = trigger;
        state.stopped = false;
        state.lastError = '';
        if (!state.startedAt) {
            state.startedAt = Date.now();
        }
        persist();

        // 手动轮 / 重启续跑也要现读渠道最早可签时刻，不能只依赖 tick 的那一次刷新
        await refreshMainRound(true);
        // accounts 用 let：晚场轮要在取到名单后收窄成「Trae 的 manualOnly 号」
        let { accounts, total, signedIds } = await fetchUnsignedAccounts();
        // 网关一个账号都没返回 = 还没加载完（刚开机常见）：整轮不记账，下一分钟重试。
        // 不这么判的话，08:00 刚起来会被当成「今天都已签到」直接把这一轮标成跑完。
        if (total === 0 && accounts.length === 0) {
            if (trigger === 'manual') {
                // 手动轮不能删账本：续跑任务靠 startedAt + 空 finishedAt 识别「还没跑完」，
                // 删掉的话这次点击就彻底丢了，剩下的号永远没人补
                state.rounds[trigger].finishedAt = null;
                persist();
            } else {
                delete state.rounds[trigger];
                persist();
            }
            logLine('makeup', `网关还没加载出账号，本轮跳过（${trigger}），稍后重试`);
            return;
        }
        // 先用网关真值对账：上一轮（可能被重启打断）排下但网关已签上的号，
        // 这里一次性收成「已签」，页面待补数才与网关一致。
        reconcileWithGateway(signedIds);
        // 排除名单生效：被排除渠道的旧进度从今天的清单里清掉——
        // 它们不再排期，留在进度里只会让「待补」永远挂着（今天已排过的一样清）。
        const prunedSkipped = pruneSkippedItems();
        if (prunedSkipped > 0) {
            persist();
            logLine('makeup', `签到范围排除名单生效：清掉 ${prunedSkipped} 条不参与签到的进度记录`);
        }

        // 本轮自己的号：主轮和复检轮各管各的，不互相吞并
        const roundIds = new Set(Array.isArray(state.rounds[trigger].itemIds) ? state.rounds[trigger].itemIds : []);
        // 今天的逐号记录按 id 取（不分轮）：重试次数与失败分级要跨轮继承。
        // 只按本轮取的话，手动轮失败 3 次后主轮又从 0 开始，同一个号一天能被自动打
        // 最多 3 轮 × N 次 —— 上游风控抓的就是这个。
        const previous = new Map();
        for (const item of state.items) {
            if (item?.id) {
                previous.set(item.id, item);
            }
        }
        // 已签上的号不再进队列；永久失败 / 要求人工重试 / 当天次数用满的也不再自动打。
        // 晚场轮例外：名单先收窄成「Trae 族里被判 manualOnly 的号」（渠道族写死，见模块头），
        // shouldRetryAccount 对 evening / manualOnly 放行，其他渠道与原因照旧拦住。
        // trae-cn 与 trae 同一家上游同一套风控（渠道族），晚场一并纳入；
        // 名单匹配走「族键 = 主渠道 id」：未知渠道原样返回，不影响其它渠道。
        if (trigger === 'evening') {
            accounts = accounts.filter(account =>
                (familyKeyOf
                    ? familyKeyOf(account.provider) === EVENING_PROVIDER
                    : account.provider === EVENING_PROVIDER)
                && previous.get(account.id)?.retryPolicy === 'manualOnly'
            );
        }
        const remaining = accounts.filter(account => shouldRetryAccount(previous.get(account.id), {
            trigger,
            maxAttempts: current.maxAttempts
        }));
        // 各渠道今天已经「发生过」的最后时刻：作为同渠道间隔的起点。
        // 不带这个的话，服务重启后主轮重排会从 now 重新起算，刚签过的渠道 1 分钟后又被排上，
        // 同渠道连打正是上游风控抓的模式（今天 12:00 前后实测出现 1 分钟间隔）。
        // 只取时刻已到的记录：那些是真实发生过的签到 / 尝试；未来时刻的 waiting 会被本轮重排覆盖，
        // 拿它当起点只会把排期无谓地往后推。
        const seedLastAt = new Map();
        const seedCutoff = Date.now();
        for (const item of state.items) {
            if (!item?.provider) {
                continue;
            }
            const at = Number(item.at);
            if (!Number.isFinite(at) || at <= 0 || at > seedCutoff) {
                continue;
            }
            const last = seedLastAt.get(item.provider);
            if (last === undefined || at > last) {
                seedLastAt.set(item.provider, at);
            }
        }
        // 排期按「每族各自记上次时刻」，同族（渠道族）号多时一轮会拉长，这是刻意的；
        // familyKeyOf 由入口注入（index.js），把真渠道 id 归成族键再算同渠道间隔 ——
        // 同家上游的插件条目（raccoon / raccoon-plugin）的号互相守 10–20 分钟，不再背靠背
        const plan = buildMakeupPlan(
            remaining,
            current,
            Date.now() + 5000,
            Math.random,
            beijingDayStartMs(),
            deadlineMs,
            seedLastAt,
            familyKeyOf
        );
        for (const entry of plan) {
            const old = previous.get(entry.id);
            state.items = state.items.filter(item => item?.id !== entry.id);
            state.items.push({
                id: entry.id,
                name: entry.name,
                provider: entry.provider,
                at: entry.at,
                status: 'waiting',
                // 当天累计（跨轮继承）：换了轮次也不清零，避免同一个号一天被反复打
                attempts: Number(old?.attempts ?? 0),
                // 晚场自己的计数（不占主轮的 maxAttempts 预算）：重启续跑时同样要带回来，
                // 否则晚场中途重启一次，同一个号就又多了 2 次补试机会
                eveningAttempts: Number(old?.eveningAttempts ?? 0),
                // 上一轮的失败分级一并带过来：永久失败 / 要求人工的号不该因为换轮就复活
                retryPolicy: old?.retryPolicy ?? '',
                round: trigger,
                message: ''
            });
            roundIds.add(entry.id);
        }
        state.rounds[trigger].itemIds = [...roundIds];
        if (state.items.length > MAX_ITEMS) {
            state.items = state.items.slice(0, MAX_ITEMS);
        }
        persist();

        const label = trigger === 'boot' ? '签到主轮' : (trigger === 'evening' ? '晚场' : '复检');
        if (plan.length === 0) {
            // 「名单空」和「被上限剪光」是两回事：剪光时（cappedCount > 0）这一轮不能标完成 ——
            // 否则当天剩下的号就此没人补。服务 23:30 之后才起来（宕机一下午）就是这种情况。
            if (plan.cappedCount > 0) {
                logLine('makeup', `${label}轮整轮被上限剪掉：${plan.cappedCount} 个号都排不进今天（时刻已过上限），本轮不记账，次日主轮接手 · ${trigger}`);
            } else {
                logLine('makeup', `${label}轮无需执行（今天都已签到）· ${trigger}`);
                state.rounds[trigger].finishedAt = Date.now();
                if (!state.finishedAt) {
                    state.finishedAt = Date.now();
                }
            }
            persist();
            return;
        }
        const totalMinutes = Math.max(1, Math.round((plan[plan.length - 1].at - Date.now()) / 60000));
        logLine('makeup', `${label}开始（${trigger}）：${plan.length} 个号，预计 ${totalMinutes} 分钟跑完（同渠道间隔 ${current.sameChannelGapMinSec}–${current.sameChannelGapMaxSec} 秒）${deadlineMs ? `，截止 ${new Date(deadlineMs).toISOString()}` : ''}`);

        const queue = plan.map(entry => state.items.find(item => item.id === entry.id)).filter(Boolean);
        let deadlineHit = false;
        while (queue.length > 0) {
            queue.sort((left, right) => Number(left.at) - Number(right.at));
            const item = queue[0];
            // 到截止点：整轮立即收尾，剩下的号不动（留给网关主轮）
            if (deadlineMs !== null && Date.now() >= deadlineMs) {
                deadlineHit = true;
                break;
            }
            while (Date.now() < Number(item.at)) {
                if (automatic && !settings().enabled) {
                    state.stopped = true;
                    break;
                }
                // 睡到 min(该号时刻, 截止点)：别睡过头，到截止点要能立刻收尾
                const target = deadlineMs !== null ? Math.min(Number(item.at), deadlineMs) : Number(item.at);
                await sleep(target - Date.now());
                if (deadlineMs !== null && Date.now() >= deadlineMs) {
                    deadlineHit = true;
                    break;
                }
            }
            if (state.stopped || deadlineHit) {
                break;
            }
            queue.shift();
            item.status = 'running';
            item.message = '';
            persist();

            const outcome = await checkOne(item);
            if (outcome.ok) {
                item.status = 'done';
                item.retryPolicy = '';
                item.message = outcome.message;
                // 本次签到所得（网关 claim.credit）与连签天数（claim.streak）：
                // 结构化字段，插件没给就留 null（读不到，页面写「—」，不补 0）。
                // 「已签过 / 重复领取」这种 outcome=done 的号 credit 可能是 0 或 null ——
                // 那是「今天没有新到账」，不是「亏了」。
                item.credit = outcome.credit;
                item.streak = outcome.streak;
                logLine('makeup', `${label}成功：${item.name || item.id}（${item.provider}）${outcome.message ? ` · ${outcome.message}` : ''}`);
            } else {
                // 先分级再看要不要重试：资格问题 / 上游要求人工的号，再打多少次都是同一个
                // 结果，只会白烧上游的耐心（2026-12-03 实测 lobsterai 被同一个问题打了 17 次）
                const verdict = classifyCheckinFailure(outcome.message);
                item.retryPolicy = verdict.policy;
                // 晚场轮用自己的预算（EVENING_MAX_ATTEMPTS）：模块头与常量注释都写明
                // 「晚场自己的计数，不占主轮的 maxAttempts 预算」。原来这里直接拿跨轮累计的
                // item.attempts 去比 EVENING_MAX_ATTEMPTS —— 主轮已经把 2 次重试用掉的
                // manualOnly 号一进晚场就判「已到晚场重试上限」，补试 0 次，晚场等于没开；
                // 而没在主轮重试过的号却能补 2 次，同一天的号待遇不一致。
                // 现在晚场单独记 eveningAttempts（跨天随 state 一起重置），互不占预算。
                // 晚场里再遇 manualOnly（上游仍拒绝）不再标 manualOnly 死锁 —— 晚场翻不了案
                // 就真停手，标回 failed 等次日主轮，retryPolicy 留空让明天重新分级。
                const isEvening = trigger === 'evening';
                const retries = isEvening
                    ? Number(item.eveningAttempts ?? 0)
                    : Number(item.attempts ?? 0);
                const attemptLimit = isEvening ? EVENING_MAX_ATTEMPTS : current.maxAttempts;
                if (verdict.policy === 'permanent'
                    || verdict.policy === 'ineligible'
                    || (!isEvening && verdict.policy === 'manualOnly')
                    || verdict.policy === 'verify') {
                    // verify：多半已经签上了、只是核对不到，按已签收尾，别重打
                    // ineligible：今天领不到（上游说这个号今天没有可领的），当天不再重试；
                    //   次日进度重置后重新分级，不是永久失败
                    item.status = verdict.policy === 'verify' ? 'done' : 'failed';
                    item.message = verdict.label ? `${outcome.message}（${verdict.label}）` : outcome.message;
                    logLine('makeup', `${label}${verdict.policy === 'verify' ? '按已签收尾' : '停止重试'}：${item.name || item.id}（${item.provider}）· ${outcome.message}`);
                } else if (retries < attemptLimit) {
                    const attemptNo = retries + 1;
                    if (isEvening) {
                        item.eveningAttempts = attemptNo;
                    } else {
                        item.attempts = attemptNo;
                    }
                    item.status = 'waiting';
                    item.message = outcome.message;
                    item.at = nextRetryAt(item.provider, Date.now());
                    // 重试时刻超过截止点就不再排队了（晚场的截止就是 22:00）
                    if (deadlineMs !== null && Number(item.at) >= deadlineMs) {
                        item.status = 'waiting';
                        logLine('makeup', `${label}失败（重试点超过截止，留给网关主轮）：${item.name || item.id}（${item.provider}）· ${outcome.message}`);
                    } else {
                        queue.push(item);
                        logLine('makeup', `${label}失败待重试（第 ${attemptNo} 次）：${item.name || item.id}（${item.provider}）· ${outcome.message}`);
                    }
                } else {
                    item.status = 'failed';
                    // 晚场用尽预算：分级清空，明天主轮按新回执重新分级，不被今天的 manualOnly 拦住
                    if (isEvening) {
                        item.retryPolicy = '';
                    }
                    item.message = outcome.message;
                    logLine('makeup', `${label}失败（已到${isEvening ? '晚场' : '当天'}重试上限）：${item.name || item.id}（${item.provider}）· ${outcome.message}`);
                }
            }
            persist();
        }
        const counts = summarize();
        state.rounds[trigger].stopped = state.stopped === true;
        // 到截止点算正常收尾（不是中断）：这一轮今天不再重跑，剩下的交给网关主轮
        state.rounds[trigger].finishedAt = state.stopped ? null : Date.now();
        if (!state.finishedAt || !state.stopped) {
            state.finishedAt = state.stopped ? state.finishedAt : Date.now();
        }
        persist();
        const tail = deadlineHit
            ? `（到截止点收尾，剩余 ${counts.pending} 个留给网关主轮）`
            : (state.stopped ? '（中途停用，剩余待补）' : '');
        logLine('makeup', `${label}结束（${trigger}）：成功 ${counts.done} / 失败 ${counts.failed} / 共 ${counts.total}${tail}`);
    }

    /**
     * 启动一轮（同步置 running 防重入，实际执行异步）。
     * trigger 是轮名（boot / makeup / manual），options 原样透传给 run。
     */
    function kick(trigger, options = {}) {
        if (running) {
            return { started: false, reason: 'running' };
        }
        running = true;
        run(trigger, options)
            .catch(error => {
                // 拉名单 / 执行出错：本轮 finishedAt 保持为空，下一分钟 tick 自动重试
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
     * 每分钟检查一次：签到主轮、复检轮与晚场轮各自判到点。
     * 主轮与复检轮的开始时刻都跟随网关主轮窗口现算；网关窗口一次都没读到过就不自动跑（手动不受影响）。
     * 晚场轮时刻写死（EVENING_START / EVENING_END），只补 Trae。
     */
    async function tick() {
        const current = settings();
        if (!current.enabled || running) {
            return;
        }
        // 跨天先归零：否则昨天跑完的轮次会被 roundFinished 判成「今天已跑完」
        // （roundBookOf 已按日期挡了一层，这里把展示与统计也一起换成新的一天）
        rolloverDay();
        await refreshMainRound(true);
        const clock = beijingClock();
        const now = Date.now();

        // ── 签到主轮：boot.startTime 起全天错峰，23:30 封顶 ──
        if (current.boot?.enabled && !roundFinished('boot')) {
            const windowStart = beijingTimeMs(clock.date, current.boot.startTime);
            const dayLimit = beijingTimeMs(clock.date, '23:30');
            if (windowStart !== null && now >= windowStart && (dayLimit === null || now < dayLimit)) {
                kick('boot', { automatic: true });
                return;
            }
        }

        // ── 晚场轮：19:00–22:00 只补 Trae 的 manualOnly 号 ──
        // 排在复检轮之前：到点就跑，晚场有自己独立的截止（22:00），过了不再开新轮
        const eveningStart = beijingTimeMs(clock.date, EVENING_START);
        const eveningEnd = beijingTimeMs(clock.date, EVENING_END);
        if (eveningStart !== null && eveningEnd !== null && !roundFinished('evening')) {
            if (now >= eveningStart && now < eveningEnd) {
                // 截止 22:00 传给 run：重试时刻越过它就收尾，不在 22 点后打上游
                kick('evening', { automatic: true, deadlineMs: eveningEnd });
                return;
            }
        }

        // ── 复检轮：网关条目 timeEnd + 30 分钟起，只捡主轮没签上的 ──
        const target = beijingTimeMs(clock.date, startTime());
        if (target === null || now < target) {
            return;
        }
        // 今天已经完整跑过就不再自动补；中断过的（finishedAt 为空）续跑
        if (roundFinished('makeup')) {
            return;
        }
        kick('makeup', { automatic: true });
    }

    /** 手动「立即补签」：不看时刻与开关，点一次跑一轮（按晚间补签口径，无截止）。 */
    function runNow() {
        return kick('manual');
    }

    /**
     * 手动轮续跑检查（独立任务，30 分钟一次）：
     * 今天「立即补签」已开始但没收到 finishedAt（被服务重启 / 异常打断）就接着跑。
     *
     * 为什么不能并进 tick()：tick 管的是三个自动轮，手动轮是人的意图；把续跑塞进
     * 每分钟的 tick 会在重启后一分钟内立刻重排，太勤也容易和自动轮抢。
     * 续跑复用 run('manual')：先按网关「今天已签」对账、已签的不再打，排期带
     * seedLastAt（各渠道今天已排时刻），同渠道 10–20 分钟间隔照旧守住。
     *
     * @returns {{resumed:boolean, reason:string}} 供任务行记账
     */
    function resumeManual() {
        const current = settings();
        const verdict = shouldResumeManualRound(state, beijingClock().date, {
            enabled: current.enabled === true,
            running
        });
        // 开关关着（含降级到默认配置）就不自动续跑：手动轮本身是人的一次性意图，
        // 功能整体停用后不该还在后台悄悄打上游
        if (!verdict.resume) {
            return { resumed: false, reason: verdict.reason };
        }
        const result = kick('manual');
        return result.started ? { resumed: true, reason: 'started' } : { resumed: false, reason: result.reason ?? 'running' };
    }

    /**
     * 跑一次续跑检查并更新任务行读数；异常只记日志，不向外抛。
     * 任务行（index.js「签到手动轮续跑」）与定时器都走这里，口径只有一份。
     */
    function resumeTick() {
        resumeState.lastAt = Date.now();
        resumeState.nextAt = resumeState.lastAt + MANUAL_RESUME_INTERVAL_SEC * 1000;
        try {
            const result = resumeManual();
            // 只有真出错才算失败；开关关着 / 有轮在跑 / 今天没手动轮都是「这次不用动」，
            // 记成功，免得任务页每 30 分钟闪一次红
            resumeState.lastOk = true;
            if (result.resumed) {
                resumeState.lastDetail = '已续跑';
                logLine('makeup', '手动签到轮续跑：上一轮未收尾，按未签名单重排剩余号');
            } else if (result.reason === 'running') {
                resumeState.lastDetail = '签到轮正在跑，跳过';
            } else if (result.reason === 'disabled') {
                resumeState.lastDetail = '签到功能未启用，跳过';
            } else {
                resumeState.lastDetail = '';
            }
            return result;
        } catch (error) {
            resumeState.lastOk = false;
            resumeState.lastDetail = String(error?.message ?? error).slice(0, 160);
            logLine('makeup', `手动签到轮续跑检查出错：${resumeState.lastDetail}`);
            return { resumed: false, reason: 'error' };
        }
    }

    function start() {
        loadState();
        timer = setInterval(() => {
            tick().catch(error => logLine('makeup', `补签到点检查出错：${error.message}`));
        }, TICK_MS);
        timer.unref();
        // 启动补看一次：服务在到点之后拉起也能接上当天补签
        tick().catch(error => logLine('makeup', `补签到点检查出错：${error.message}`));

        // 手动轮续跑：独立任务 30 分钟一次；开机 1 分钟后先查一次 ——
        // 重启把执行循环杀掉的场景，等半小时才接上太久；1 分钟足够首轮账号同步完成
        const first = setTimeout(() => {
            resumeTick();
            resumeTimer = setInterval(resumeTick, MANUAL_RESUME_INTERVAL_SEC * 1000);
            resumeTimer.unref();
        }, MANUAL_RESUME_FIRST_DELAY_MS);
        first.unref();
        resumeFirstTimer = first;
        resumeState.nextAt = Date.now() + MANUAL_RESUME_FIRST_DELAY_MS;
    }

    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        if (resumeTimer) {
            clearInterval(resumeTimer);
            resumeTimer = null;
        }
        if (resumeFirstTimer) {
            clearTimeout(resumeFirstTimer);
            resumeFirstTimer = null;
        }
        state.stopped = true;
    }

    /**
     * 手动轮续跑任务行读数（index.js「定时任务」页用）。
     * @returns {{intervalSec:number,lastAt:number,lastOk:boolean|null,lastDetail:string,nextAt:number,running:boolean,pendingManual:boolean}}
     */
    function resumeStatus() {
        const verdict = shouldResumeManualRound(state, beijingClock().date, {
            enabled: settings().enabled === true,
            running
        });
        // 是否还有未收尾的手动轮只看进度本身（与开关 / 正在跑无关），
        // 任务行文案用；否则有轮在跑时会误写「当前没有未收尾的手动轮」
        const book = roundBookOf('manual');
        const unfinishedManual = Boolean(book && book.startedAt && !book.finishedAt);
        return {
            intervalSec: MANUAL_RESUME_INTERVAL_SEC,
            lastAt: resumeState.lastAt,
            lastOk: resumeState.lastOk,
            lastDetail: resumeState.lastDetail,
            nextAt: resumeState.nextAt,
            running: running === true,
            pendingManual: unfinishedManual,
            canResume: verdict.resume
        };
    }

    return { start, stop, status, runNow, resumeTick, resumeStatus, structuredClaims };
}
