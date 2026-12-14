import { readGatewayKey } from './config.js';
import { createGatewayClient } from './gatewayClient.js';

/**
 * 网关签到自动守卫。
 *
 * 网关的定时主轮 / 补签轮会自己签：主轮对滚动窗口账号（LobsterAI）同秒连打，
 * 补签轮更是把当天未签账号一批同秒打完，容易触发上游风控。签到改由 Router
 * 全天错峰执行后，这里负责自动停掉网关的两类自动任务：
 *
 * - 主轮：条目 `enabled = false`；
 * - 补签轮：条目 `retryTime = ''`。
 *
 * 安全边界：只读网关签到条目，只改上述两个字段；每次先读整条 → 构造完整 payload
 * → POST 回写 → 再读核对。绝不写 agent2api.db，绝不改 time / timeEnd / providers 等字段。
 */

/** 页面状态缓存：30 秒内不重复读网关 */
const CACHE_TTL_MS = 30 * 1000;
/** 自动守卫周期：5 分钟检查一次，发现被重新打开就自动停掉；index.js「网关签到守卫」任务行的 intervalSec 也从这换算 */
export const ENFORCE_INTERVAL_MS = 5 * 60 * 1000;

/** 补签轮开着吗：retryTime 有值就算开。 */
export function retryRoundOpen(entry) {
    const retryTime = String(entry?.retryTime ?? '').trim();
    return retryTime !== '';
}

/** 条目是否需要停用（主轮还开着，或补签轮还有值）。 */
export function needsDisable(entry) {
    return entry?.enabled === true || retryRoundOpen(entry);
}

/**
 * 构造停用 payload：保留条目所有业务字段，只翻 enabled / retryTime 两个开关。
 * 网关 upsert 不是局部补丁，time / providers 必填，所以必须整条回写。
 *
 * timeEnd 为空时**不带这个键**（而不是带空串）：网关把「给了 timeEnd」当强校验，
 * 空串会被 `normalize_time` 判成非法时刻、整条保存 400 —— 那这条条目就永远停不掉，
 * 网关自己的主轮照跑（正是本模块要防的）。不带键时网关按存量区间推导，语义不变。
 *
 * @param {object} entry GET /api/checkin-schedules 返回的原始条目
 * @returns {object} 可直接 POST 的完整条目
 */
export function disabledSchedulePayload(entry) {
    const time = String(entry?.time ?? '').trim();
    const providers = Array.isArray(entry?.providers) ? [...entry.providers] : [];
    if (!time || providers.length === 0) {
        throw new Error(`签到条目 ${entry?.id ?? '(未知)'} 缺少 time / providers，拒绝回写`);
    }
    const payload = {
        id: String(entry.id ?? ''),
        label: String(entry.label ?? ''),
        enabled: false,
        time,
        providers,
        providerTimes: entry.providerTimes && typeof entry.providerTimes === 'object'
            ? { ...entry.providerTimes }
            : {},
        retryTime: '',
        retryGapMinutes: Number.isFinite(Number(entry.retryGapMinutes)) ? Number(entry.retryGapMinutes) : 10,
        retryLimit: Number.isFinite(Number(entry.retryLimit)) ? Number(entry.retryLimit) : 3
    };
    const timeEnd = String(entry.timeEnd ?? '').trim();
    if (timeEnd) {
        payload.timeEnd = timeEnd;
    }
    return payload;
}

/** 把原始条目折成页面摘要。 */
function entrySummary(entry) {
    return {
        id: String(entry?.id ?? ''),
        label: String(entry?.label ?? ''),
        displayLabel: String(entry?.displayLabel ?? entry?.time ?? ''),
        enabled: entry?.enabled === true,
        time: String(entry?.time ?? ''),
        timeEnd: String(entry?.timeEnd ?? ''),
        retryTime: String(entry?.retryTime ?? ''),
        retryOpen: retryRoundOpen(entry),
        providerCount: Array.isArray(entry?.providers) ? entry.providers.length : 0
    };
}

/**
 * 创建网关签到自动守卫。
 *
 * @param {object} options
 * @param {object} options.config     运行时配置（网关地址、凭据文件、同步超时）
 * @param {Function} [options.logLine] 日志函数
 * @param {object} [options.client]    可注入网关客户端（测试用）
 */
export function createGatewayCheckinSwitch({ config, logLine = () => {}, client = null }) {
    const gateway = client ?? createGatewayClient(config);

    let state = {
        ok: false,
        at: 0,
        error: '',
        masterEnabled: false,
        defaultRetryTime: '',
        entries: [],
        autoStop: {
            enabled: true,
            lastRunAt: 0,
            lastError: '',
            changed: 0,
            verified: false
        }
    };
    let pending = null;
    let enforcePending = null;
    let timer = null;

    /** 每次请求现读 Key（不落地）；注入假客户端时跳过。 */
    function applyKey() {
        if (!config?.gateway?.apiKeyEnv) {
            return;
        }
        gateway.setKey(readGatewayKey(config));
    }

    /** 读原始条目（不走缓存，守卫写后核对要用）。 */
    async function readRaw() {
        applyKey();
        return gateway.checkinSchedules();
    }

    /** 读状态并折成页面摘要。 */
    async function read() {
        const data = await readRaw();
        return {
            masterEnabled: data.enabled === true,
            defaultRetryTime: data.defaultRetryTime,
            entries: (Array.isArray(data.schedules) ? data.schedules : []).map(entrySummary)
        };
    }

    /**
     * 自动停用一轮：读整条 → 只改 enabled / retryTime → 回写 → 再读核对。
     * 幂等：已经停用的条目不写；网关不可达 / 写失败只记状态，不抛给服务。
     */
    async function enforce() {
        if (enforcePending) {
            return enforcePending;
        }
        enforcePending = (async () => {
            let changed = 0;
            /** 单条失败原因：不中断整轮，最后汇总成 lastError */
            const failures = [];
            try {
                const before = await readRaw();
                const entries = Array.isArray(before.schedules) ? before.schedules : [];
                for (const entry of entries) {
                    if (!needsDisable(entry)) {
                        continue;
                    }
                    // 逐条兜住异常：一条条目缺 time / providers 或网关单条写失败时，
                    // 原来会整轮跳出、后面的条目一条都停不掉 —— 而网关主轮只要有一条
                    // 还开着就照跑（同秒连打正是本模块要防的）。现在只记这条的失败，
                    // 其余条目继续停，最后由回读核对统一判定整轮是否成功。
                    try {
                        const payload = disabledSchedulePayload(entry);
                        await gateway.saveCheckinSchedule(payload);
                        changed += 1;
                        logLine('makeup', `已停用网关签到条目 ${entry.id ?? '(未知)'}（主轮关 / 补签关）`);
                    } catch (error) {
                        failures.push(`条目 ${entry?.id ?? '(未知)'}：${String(error?.message ?? error)}`);
                    }
                }
                // 写后回读核对：任何一条没停掉都视为失败，下个周期再试
                const after = await readRaw();
                const verified = (Array.isArray(after.schedules) ? after.schedules : [])
                    .every(entry => entry.enabled === false && !retryRoundOpen(entry));
                if (!verified) {
                    // 把逐条失败原因一并带出来，页面能看出是「哪条写不进去」而不是只有一句笼统的话
                    const detail = failures.length > 0 ? `：${failures.join('；')}` : '';
                    throw new Error(`回读核对失败：网关仍有签到条目未停用${detail}`);
                }
                const fresh = await read();
                state = {
                    ...state,
                    ok: true,
                    at: Date.now(),
                    error: '',
                    ...fresh,
                    autoStop: {
                        enabled: true,
                        lastRunAt: Date.now(),
                        lastError: '',
                        changed,
                        verified: true
                    }
                };
            } catch (error) {
                const message = String(error?.message ?? error);
                state = {
                    ...state,
                    autoStop: {
                        enabled: true,
                        lastRunAt: Date.now(),
                        lastError: message,
                        changed,
                        verified: false
                    }
                };
                logLine('makeup', `自动停用网关签到失败：${message}`);
            }
            return state.autoStop;
        })().finally(() => {
            enforcePending = null;
        });
        return enforcePending;
    }

    /** 读状态（30 秒缓存 + 并发合并）；网关不通时保留上次读数并带 error。 */
    async function status(force = false) {
        if (!force && state.at > 0 && Date.now() - state.at < CACHE_TTL_MS) {
            return { ...state };
        }
        if (!pending) {
            pending = read().finally(() => {
                pending = null;
            });
        }
        try {
            const fresh = await pending;
            state = { ...state, ok: true, at: Date.now(), error: '', ...fresh };
        } catch (error) {
            state = { ...state, ok: false, error: String(error?.message ?? error) };
            logLine('makeup', `读取网关签到条目失败：${state.error}`);
        }
        return { ...state };
    }

    /** 启动：立即停一次，之后每 5 分钟巡检。 */
    function start() {
        if (timer) {
            return;
        }
        void enforce();
        timer = setInterval(() => {
            void enforce();
        }, ENFORCE_INTERVAL_MS);
        timer.unref();
    }

    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    return { status, enforce, start, stop };
}
