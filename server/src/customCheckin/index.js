/**
 * 自定义签到模块：独立于「每日签到」的官方手动领取积分自动化。
 *
 * 当前能力：小浣熊（商汤）每日积分。2026-12-09 起官方改为手动领取 + 阿里云滑块，
 * Router 不再自己驱动浏览器（旧版走 ZCode Agent + 浏览器 MCP，因 1000201 下线），
 * 改为调用笔记本本机 workbuddy2api-hub（默认 127.0.0.1:8788）的官方页面自动领取：
 *   ① 每轮先从网关导出 raccoon-plugin 账号的 accessToken 导入 hub（只导 access_token，
 *      不带 refresh_token —— 刷新权仍在网关，避免两边互顶）；
 *   ② 再逐号调 hub POST /raccoon/accounts/daily-claim 并轮询状态（hub 内部用
 *      Playwright + 官方滑块人机轨迹完成领取，见 memory-ai 小浣熊记录）。
 *
 * 边界与红线：
 * - 与 checkinMakeup（每日签到）完全隔离：不占它的队列、不计进度分母、不共用失败分级；
 * - 定时由 Router 进程内定时器执行（随 Router 启停），到点触发 + 错过补跑见 tick()；
 * - 凭证只在本轮内存中传递：不落盘、不进日志、不进接口返回（导入回执只取计数与错误文案）；
 * - 非敏感状态落 dataDir/custom-checkin-state.json（配置、触发记录、逐号结果、版本检查）；
 * - hub 版本与升级：当前版本读 hub GET /updates 的 current_version；最新发布版本由
 *   Router 直接查 GitHub releases API（hub 自身的 /updates/check 在笔记本上报
 *   IncompleteRead，2027-01-02 实测），按四段数字比较，结果缓存 6 小时。
 */
import fs from 'node:fs';
import path from 'node:path';
import { startSocksBridge } from './socksBridge.js';
import { resolveAccountProxyPolicy, parseProxyPoolItems, canBridgeSocks5 } from './proxyPolicy.js';

/** 默认定时配置：主轮 09:37、晚场轮 20:37（北京），与外置计划任务同一时刻 */
export const DEFAULT_CUSTOM_CHECKIN_CONFIG = {
    enabled: true,
    mainTime: '09:37',
    eveningTime: '20:37'
};

/** hub 管理接口基址（笔记本本机回环；可用环境变量 WB_HUB_BASE_URL 覆盖） */
export const DEFAULT_HUB_BASE_URL = 'http://127.0.0.1:8788';

/** 定时器检查节拍（毫秒） */
export const TICK_MS = 30 * 1000;

/** hub 上游仓库（版本检查用） */
export const HUB_REPOSITORY = 'thntime/workbuddy2api-hub';

/** Router 托管在 hub 里的代理槽 id 前缀（每次同步只替换这一前缀，保留面板手工配的槽） */
const MANAGED_SLOT_PREFIX = 'gw-';

/** 代理不可用 / 网关里找不到账号时绑定的阻断槽 id（连本机 1 端口，失败也不回退直连） */
export const BLOCKED_SLOT_ID = 'gw-blocked';

/** 阻断槽的地址：本机未监听的端口，hub 无论 HTTP 探测还是浏览器领取都只会连接失败 */
const DEAD_PROXY_SLOT_URL = 'http://127.0.0.1:1';

/** GitHub releases API（Router 侧直查，不走 hub 的 /updates/check） */
const GITHUB_RELEASES_URL = 'https://api.github.com/repos/' + HUB_REPOSITORY + '/releases?per_page=10';

/** 版本检查成功结果缓存时长（毫秒） */
const VERSION_CHECK_TTL_MS = 6 * 60 * 60 * 1000;

/** hub 单次请求超时（毫秒） */
const HUB_REQUEST_TIMEOUT_MS = 15 * 1000;

/** hub 导入接口超时（毫秒；5 个号逐个刷新登录态，给足时间） */
const HUB_IMPORT_TIMEOUT_MS = 180 * 1000;

/** 单号领取轮询总时长（毫秒；浏览器流程 1–3 分钟，给到 4 分钟） */
const CLAIM_POLL_TIMEOUT_MS = 4 * 60 * 1000;

/** 单号领取轮询间隔（毫秒） */
const CLAIM_POLL_INTERVAL_MS = 3 * 1000;

/** 自动轮启动随机错峰上限（分钟） */
const AUTO_JITTER_MAX_MIN = 5;

/**
 * 延时指定毫秒。
 * @param {number} ms 毫秒
 */
function sleepMs(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/**
 * 可空值转字符串。
 * @param {unknown} v 输入
 * @returns {string}
 */
function str(v) {
    if (v === undefined || v === null) {
        return '';
    }
    return String(v);
}

/**
 * 可空值转数字（NaN / 非数返回 null，页面显示「—」）。
 * @param {unknown} v 输入
 * @returns {number|null}
 */
function numOrNull(v) {
    if (v === null || v === undefined || v === '') {
        return null;
    }
    const n = Number(v);
    if (Number.isNaN(n)) {
        return null;
    }
    return n;
}

/**
 * 北京时间日期与 HH:mm（纯函数，供单测）。
 * @param {number} nowMs Unix 毫秒
 * @returns {{ date: string, hm: string, minutes: number }}
 */
export function beijingParts(nowMs) {
    const iso = new Date(nowMs + 8 * 3600 * 1000).toISOString();
    const date = iso.slice(0, 10);
    const hm = iso.slice(11, 16);
    const minutes = Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
    return { date, hm, minutes };
}

/**
 * 校验 HH:mm 格式（纯函数）。
 * @param {unknown} v 输入
 * @returns {boolean}
 */
export function isValidHm(v) {
    if (typeof v !== 'string') {
        return false;
    }
    return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v);
}

/**
 * HH:mm 转当天分钟数（非法输入返回 -1）。
 * @param {string} hm 时刻
 * @returns {number}
 */
export function hmMinutes(hm) {
    if (!isValidHm(hm)) {
        return -1;
    }
    return Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
}

/**
 * 合并并严格校验定时配置修改（纯函数；非法输入抛带 isValidation 的 Error 供路由回 400）。
 *
 * @param {object} patch 页面提交的部分字段（只认 enabled / mainTime / eveningTime）
 * @param {object} current 当前配置
 * @returns {{ enabled: boolean, mainTime: string, eveningTime: string }}
 */
export function normalizeCustomCheckinConfigPatch(patch, current) {
    const base = {
        enabled: Boolean(current.enabled),
        mainTime: str(current.mainTime),
        eveningTime: str(current.eveningTime)
    };
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        const e = new Error('配置必须是对象');
        e.isValidation = true;
        throw e;
    }
    if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== 'boolean') {
            const e = new Error('开关 enabled 必须是布尔值');
            e.isValidation = true;
            throw e;
        }
        base.enabled = patch.enabled;
    }
    if (patch.mainTime !== undefined) {
        if (!isValidHm(patch.mainTime)) {
            const e = new Error('主轮时间格式不正确（应为 HH:mm，如 09:37）');
            e.isValidation = true;
            throw e;
        }
        base.mainTime = patch.mainTime;
    }
    if (patch.eveningTime !== undefined) {
        if (!isValidHm(patch.eveningTime)) {
            const e = new Error('晚场轮时间格式不正确（应为 HH:mm，如 20:37）');
            e.isValidation = true;
            throw e;
        }
        base.eveningTime = patch.eveningTime;
    }
    if (base.mainTime === base.eveningTime) {
        const e = new Error('主轮时间与晚场轮时间不能相同');
        e.isValidation = true;
        throw e;
    }
    return base;
}

/**
 * 解析版本号为四段数字（纯函数）：v2.9.8 / 2.9.8.0 都认；解析不了返回 null。
 * @param {unknown} text 版本串
 * @returns {{ major: number, minor: number, patch: number, fourth: number }|null}
 */
export function parseVersionTag(text) {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$/.exec(str(text).trim());
    if (!m) {
        return null;
    }
    let fourth = 0;
    if (m[4] !== undefined) {
        fourth = Number(m[4]);
    }
    return {
        major: Number(m[1]),
        minor: Number(m[2]),
        patch: Number(m[3]),
        fourth
    };
}

/**
 * 四段数字比较（纯函数）：a 大于 b 返回正数、相等返回 0、小于返回负数。
 * @param {object} a parseVersionTag 的结果
 * @param {object} b parseVersionTag 的结果
 * @returns {number}
 */
export function compareVersions(a, b) {
    const keys = ['major', 'minor', 'patch', 'fourth'];
    for (const key of keys) {
        let av = a[key];
        let bv = b[key];
        if (typeof av !== 'number' || Number.isNaN(av)) {
            av = 0;
        }
        if (typeof bv !== 'number' || Number.isNaN(bv)) {
            bv = 0;
        }
        if (av !== bv) {
            return av - bv;
        }
    }
    return 0;
}

/**
 * 当前版本是否低于最新版本（纯函数；任一侧解析不了都判「不升级」，绝不误报）。
 * @param {string} currentText 当前版本
 * @param {string} latestText 最新版本
 * @returns {boolean}
 */
export function isNewerVersion(currentText, latestText) {
    const current = parseVersionTag(currentText);
    const latest = parseVersionTag(latestText);
    if (!current || !latest) {
        return false;
    }
    return compareVersions(latest, current) > 0;
}

/**
 * 从 GitHub releases 列表挑最新稳定版（纯函数）：跳过 draft / prerelease / 解析不了的 tag，
 * 取四段数字最大的一条；没有可用的返回 null。
 * @param {Array} releases GitHub releases API 返回的数组
 * @returns {{ tag: string, version: string, publishedAt: string, url: string }|null}
 */
export function pickLatestRelease(releases) {
    if (!Array.isArray(releases)) {
        return null;
    }
    let best = null;
    let bestVersion = null;
    for (const rel of releases) {
        if (!rel || typeof rel !== 'object') {
            continue;
        }
        if (rel.draft === true || rel.prerelease === true) {
            continue;
        }
        const version = parseVersionTag(rel.tag_name);
        if (!version) {
            continue;
        }
        if (bestVersion === null || compareVersions(version, bestVersion) > 0) {
            bestVersion = version;
            let url = '';
            if (typeof rel.html_url === 'string') {
                url = rel.html_url;
            }
            best = {
                tag: String(rel.tag_name),
                version: String(rel.tag_name),
                publishedAt: str(rel.published_at),
                url
            };
        }
    }
    return best;
}

/**
 * hub 领取结果 → 页面状态（纯函数）。
 * claimed / ok=true = 领取成功；already_claimed 与 skip_claimed / skip_already =
 * 今天已领；其余 skip_* = hub 判不用领（如尚未到账 skip_pending）；其余都算失败。
 *
 * @param {string} stage hub 结果 stage
 * @param {boolean} ok hub 结果 ok
 * @param {string} jobStatus hub 任务状态（done / failed）
 * @returns {'claimed'|'already_claimed'|'skipped'|'failed'}
 */
export function claimRowStatus(stage, ok, jobStatus) {
    if (jobStatus === 'failed') {
        return 'failed';
    }
    if (stage === 'claimed') {
        return 'claimed';
    }
    if (stage === 'already_claimed') {
        return 'already_claimed';
    }
    if (typeof stage === 'string' && stage.indexOf('skip_') === 0) {
        if (stage === 'skip_claimed' || stage === 'skip_already') {
            return 'already_claimed';
        }
        return 'skipped';
    }
    if (ok === true) {
        return 'claimed';
    }
    return 'failed';
}

/**
 * 晚场轮是否跳过该号（纯函数）：北京今天已领成（本侧结果或 hub 今日探测状态）才算，
 * 昨天的结果不算、今天失败的要补。
 * @param {object|null} lastResult 本侧最近一次领取结果
 * @param {string} todayKey 北京今天 YYYY-MM-DD
 * @param {object|null} hubAccount hub 账号快照（含 checkin 探测状态）
 * @returns {boolean}
 */
export function shouldSkipInEvening(lastResult, todayKey, hubAccount) {
    if (lastResult && lastResult.dayKey === todayKey) {
        if (lastResult.status === 'claimed' || lastResult.status === 'already_claimed') {
            return true;
        }
    }
    if (hubAccount && hubAccount.checkin && typeof hubAccount.checkin === 'object') {
        const checkedAt = str(hubAccount.checkin.checked_at);
        if (checkedAt.slice(0, 10) === todayKey) {
            const st = str(hubAccount.checkin.status);
            if (st === 'already' || st === 'claimed') {
                return true;
            }
        }
    }
    return false;
}

/**
 * 解 JWT 里的用户 id（payload 按 uid / user_id / userId / id / sub 顺序取第一个非空；
 * 解不出来返回空串）。与 hub 导入凭据时推导 uid 的口径一致，用于把网关账号名映射到 hub uid。
 * @param {unknown} token accessToken
 * @returns {string}
 */
export function jwtUserId(token) {
    const parts = str(token).split('.');
    if (parts.length < 2 || !parts[1]) {
        return '';
    }
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) {
        b64 += '=';
    }
    try {
        const json = Buffer.from(b64, 'base64').toString('utf8');
        const claims = JSON.parse(json);
        if (!claims || typeof claims !== 'object') {
            return '';
        }
        const keys = ['uid', 'user_id', 'userId', 'id', 'sub'];
        for (const key of keys) {
            const val = str(claims[key]).trim();
            if (val) {
                return val;
            }
        }
    } catch {
        return '';
    }
    return '';
}

/**
 * 按网关出口策略生成 Router 托管在 hub 里的代理槽 id（纯函数）。
 * - 直连号不需要槽，返回空串（同步时会清掉 hub 侧旧绑定）；
 * - 代理池号按网关 proxyId 一一对应生成稳定 id，节点缺失/停用时用同一个 id 指向阻断槽地址；
 * - 没写 proxyId 的非直连号统一落到阻断槽，绝不回退直连。
 *
 * @param {object} policy resolveAccountProxyPolicy 的返回
 * @returns {string}
 */
export function hubSlotIdForPolicy(policy) {
    if (!policy || policy.mode === 'direct') {
        return '';
    }
    let rawId = '';
    if (policy.proxyId) {
        rawId = String(policy.proxyId);
    }
    if (!rawId) {
        return BLOCKED_SLOT_ID;
    }
    const safeId = rawId.replace(/[^A-Za-z0-9._-]/g, '_');
    return MANAGED_SLOT_PREFIX + safeId;
}

/**
 * 创建自定义签到模块实例。
 *
 * @param {object} deps 外部依赖注入（单测用内存替身，不碰真实网关 / hub / 外网）
 * @param {string} deps.dataDir 数据目录（生产传 config.js 的 DATA_DIR）
 * @param {(scope: string, msg: string) => void} deps.logLine 日志函数
 * @param {object} deps.gatewayClient 网关客户端（需有 exportAccounts；生产由 index.js 包好 Key）
 * @param {string} [deps.hubBaseUrl] hub 管理接口基址（缺省 DEFAULT_HUB_BASE_URL，
 *        环境变量 WB_HUB_BASE_URL 可覆盖）
 * @param {Function} [deps.fetchImpl] fetch 替身（缺省全局 fetch，版本检查用）
 * @param {Function} [deps.nowFn] 时间替身（缺省 Date.now）
 */
export function createCustomCheckin(deps) {
    const { dataDir, logLine, gatewayClient } = deps;

    let nowFn = () => Date.now();
    if (deps.nowFn) {
        nowFn = deps.nowFn;
    }

    let fetchImpl = globalThis.fetch;
    if (deps.fetchImpl) {
        fetchImpl = deps.fetchImpl;
    }

    let hubBaseUrl = DEFAULT_HUB_BASE_URL;
    if (deps.hubBaseUrl && typeof deps.hubBaseUrl === 'string' && deps.hubBaseUrl.trim()) {
        hubBaseUrl = deps.hubBaseUrl.trim();
    }

    // 轮询间隔 / 总时长 / 自动轮错峰上限：生产用模块常量，单测可传小值避免真等
    let pollIntervalMs = CLAIM_POLL_INTERVAL_MS;
    if (typeof deps.pollIntervalMs === 'number' && deps.pollIntervalMs > 0) {
        pollIntervalMs = deps.pollIntervalMs;
    }
    let pollTimeoutMs = CLAIM_POLL_TIMEOUT_MS;
    if (typeof deps.pollTimeoutMs === 'number' && deps.pollTimeoutMs > 0) {
        pollTimeoutMs = deps.pollTimeoutMs;
    }
    let jitterMaxMin = AUTO_JITTER_MAX_MIN;
    if (typeof deps.jitterMaxMin === 'number' && deps.jitterMaxMin >= 0) {
        jitterMaxMin = deps.jitterMaxMin;
    }

    // 只读读取网关 kv.proxyPool 原值（由 index.js 包好只读网关库 SQL；单测可注入替身）
    let readProxyPoolKv = null;
    if (typeof deps.readProxyPoolKv === 'function') {
        readProxyPoolKv = deps.readProxyPoolKv;
    }
    // 本地 HTTP CONNECT 中转桥工厂（单测注入替身，不真监听端口）
    let startBridge = startSocksBridge;
    if (typeof deps.startBridge === 'function') {
        startBridge = deps.startBridge;
    }
    // Router 托管的本地中转桥：slotId -> { key, serverUrl, close }
    const bridges = new Map();

    const stateFile = path.join(dataDir, 'custom-checkin-state.json');

    /**
     * 模块日志（统一 custom-checkin 前缀；凭证只在本轮内存里传，这里没有要脱敏的密钥）。
     */
    function log(level, msg) {
        logLine('custom-checkin', msg);
    }

    /**
     * 当前北京时间文本（YYYY-MM-DD HH:mm:ss）。
     */
    function nowBjText() {
        const d = beijingParts(nowFn());
        const clock = new Date(nowFn() + 8 * 3600 * 1000).toISOString().slice(11, 19);
        return d.date + ' ' + clock;
    }

    /**
     * 读取并补全状态文件到内存（损坏时按默认重建，不阻断服务）。
     */
    function loadState() {
        const base = {
            config: { ...DEFAULT_CUSTOM_CHECKIN_CONFIG },
            fired: { date: '', slots: [] },
            results: {},
            hubAccounts: [],
            lastRun: null,
            lastRunSummary: '',
            lastSyncAt: '',
            versionCheck: null
        };
        if (fs.existsSync(stateFile)) {
            try {
                const j = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
                if (j && j.config && typeof j.config === 'object') {
                    base.config = normalizeCustomCheckinConfigPatch(j.config, base.config);
                }
                if (j && j.fired && Array.isArray(j.fired.slots)) {
                    base.fired = { date: str(j.fired.date), slots: j.fired.slots };
                }
                if (j && j.results && typeof j.results === 'object') {
                    base.results = j.results;
                }
                if (j && Array.isArray(j.hubAccounts)) {
                    base.hubAccounts = j.hubAccounts;
                }
                if (j && j.lastRun && typeof j.lastRun === 'object') {
                    base.lastRun = j.lastRun;
                }
                if (j && j.lastRunSummary) {
                    base.lastRunSummary = str(j.lastRunSummary);
                }
                if (j && j.lastSyncAt) {
                    base.lastSyncAt = str(j.lastSyncAt);
                }
                if (j && j.versionCheck && typeof j.versionCheck === 'object') {
                    base.versionCheck = j.versionCheck;
                }
            } catch {
                // 状态文件损坏时用默认配置重建
            }
        }
        return base;
    }

    const state = loadState();

    /**
     * 原子写非敏感状态文件（temp + rename，写失败只记日志不影响领取）。
     */
    function saveState() {
        try {
            fs.mkdirSync(dataDir, { recursive: true });
            const tmp = stateFile + '.' + process.pid + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
            fs.renameSync(tmp, stateFile);
        } catch (error) {
            log('WARN', '自定义签到状态落盘失败（不影响执行）：' + error.message);
        }
    }

    /**
     * 当前正在跑的任务描述（null = 空闲；同时充当互斥锁，在任何 await 前同步占位）。
     */
    let running = null;
    let stopped = false;
    let timer = null;

    /**
     * 发一个 hub 管理请求并解析 JSON；非 2xx 抛错（带状态码与响应文案）。
     * hub 开了 WB_PANEL_LOOPBACK_OPEN=1：本机回环 + Host 127.0.0.1 即面板放行，
     * 所以这里不带面板 token（token 不进 Router）。
     */
    async function hubCall(method, pathname, body, timeoutMs) {
        let timeout = HUB_REQUEST_TIMEOUT_MS;
        if (timeoutMs) {
            timeout = timeoutMs;
        }
        const headers = { 'Accept': 'application/json' };
        const options = { method, headers, signal: AbortSignal.timeout(timeout) };
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
            options.body = JSON.stringify(body);
        }
        const response = await fetchImpl(hubBaseUrl + pathname, options);
        const text = await response.text().catch(() => '');
        let payload = null;
        if (text) {
            try {
                payload = JSON.parse(text);
            } catch {
                payload = null;
            }
        }
        if (!response.ok) {
            let detail = '';
            if (payload && payload.error) {
                if (typeof payload.error === 'string') {
                    detail = payload.error;
                } else if (payload.error && payload.error.message) {
                    detail = str(payload.error.message);
                }
            }
            if (!detail && payload && typeof payload.message === 'string') {
                detail = payload.message;
            }
            if (!detail) {
                detail = text.slice(0, 160);
            }
            throw new Error('hub HTTP ' + response.status + ' ' + pathname + '：' + detail);
        }
        return payload;
    }

    /**
     * 从 hub 读小浣熊账号清单（兼容 {accounts} 与 {data:{accounts}} 两种包法）。
     * 只保留展示字段，防止 hub 哪天把 token 塞进账号对象时被 Router 落盘。
     */
    async function listHubAccounts() {
        const data = await hubCall('GET', '/raccoon/accounts', undefined, 60 * 1000);
        let raw = null;
        if (data && Array.isArray(data.accounts)) {
            raw = data.accounts;
        } else if (data && data.data && Array.isArray(data.data.accounts)) {
            raw = data.data.accounts;
        }
        const rows = [];
        if (!Array.isArray(raw)) {
            return rows;
        }
        for (const a of raw) {
            if (!a || typeof a !== 'object' || !a.uid) {
                continue;
            }
            let credits = null;
            if (a.credits && typeof a.credits === 'object') {
                credits = numOrNull(a.credits.remain);
            }
            let checkin = null;
            if (a.checkin && typeof a.checkin === 'object') {
                checkin = {
                    status: str(a.checkin.status),
                    message: str(a.checkin.message),
                    checkedAt: str(a.checkin.checked_at)
                };
            }
            rows.push({
                uid: String(a.uid),
                nickname: str(a.nickname),
                note: str(a.note),
                credits,
                checkin,
                disabled: a.disabled === true,
                needsRelogin: a.needs_relogin === true,
                proxySlot: str(a.proxy_slot)
            });
        }
        return rows;
    }

    /**
     * 只读网关代理池（kv.proxyPool）；读取失败按空池处理（代理号直接判不可用，绝不回退直连）。
     * @returns {{ items: Array<object>, error: string }}
     */
    function loadProxyPoolItems() {
        if (!readProxyPoolKv) {
            return { items: [], error: '尚未接入网关代理池读取，代理号按不可用处理' };
        }
        try {
            const raw = readProxyPoolKv();
            return { items: parseProxyPoolItems(raw), error: '' };
        } catch (err) {
            return { items: [], error: '读取网关代理池失败：' + err.message };
        }
    }

    /**
     * 为某个网关代理节点准备本地 HTTP CONNECT 中转桥（复用已启动的同节点桥）。
     *
     * @param {string} slotId 对应 hub 代理槽 id
     * @param {object} proxyConfig 上游 SOCKS5 配置（含账号密码，只在内存使用）
     * @returns {Promise<string>} 本机桥地址 http://127.0.0.1:<port>
     */
    async function ensureBridge(slotId, proxyConfig) {
        const key = JSON.stringify({
            server: proxyConfig.server,
            username: proxyConfig.username,
            password: proxyConfig.password
        });
        const existing = bridges.get(slotId);
        if (existing) {
            if (existing.key === key) {
                return existing.serverUrl;
            }
            try {
                await existing.close();
            } catch {
                // 旧桥关闭失败不影响重建
            }
            bridges.delete(slotId);
        }
        const bridge = await startBridge(proxyConfig);
        bridges.set(slotId, {
            key,
            serverUrl: bridge.serverUrl,
            close: bridge.close
        });
        return bridge.serverUrl;
    }

    /**
     * 两个代理槽列表在 Router 关心的字段上是否等价（id / name / url / enabled）。
     *
     * @param {Array<object>} left 当前 hub 槽列表
     * @param {Array<object>} right 期望槽列表
     * @returns {boolean}
     */
    function slotsEquivalent(left, right) {
        if (left.length !== right.length) {
            return false;
        }
        const map = new Map();
        for (const slot of left) {
            if (!slot || typeof slot !== 'object') {
                continue;
            }
            map.set(str(slot.id), slot);
        }
        for (const slot of right) {
            const old = map.get(str(slot.id));
            if (!old) {
                return false;
            }
            if (str(old.name) !== str(slot.name)) {
                return false;
            }
            if (str(old.url) !== str(slot.url)) {
                return false;
            }
            let oldEnabled = true;
            let newEnabled = true;
            if (old.enabled === false) {
                oldEnabled = false;
            }
            if (slot.enabled === false) {
                newEnabled = false;
            }
            if (oldEnabled !== newEnabled) {
                return false;
            }
        }
        return true;
    }

    /**
     * 把 Router 托管的代理槽同步进 hub：保留非 gw- 前缀的手工槽，整体替换 gw- 前缀槽。
     * hub 保存后会对账号重新 apply_proxy_slots，账号绑定 id 相同即拿到最新本机桥地址。
     *
     * @param {Array<object>} managedSlots 托管槽列表
     */
    async function syncHubProxySlots(managedSlots) {
        const data = await hubCall('GET', '/proxy/slots', undefined, 15 * 1000);
        let current = [];
        if (data && Array.isArray(data.slots)) {
            current = data.slots;
        }
        const kept = [];
        for (const slot of current) {
            if (!slot || typeof slot !== 'object') {
                continue;
            }
            const id = str(slot.id);
            if (id.indexOf(MANAGED_SLOT_PREFIX) === 0) {
                continue;
            }
            kept.push(slot);
        }
        const next = kept.concat(managedSlots);
        if (slotsEquivalent(current, next)) {
            return;
        }
        await hubCall('POST', '/proxy/slots/save', { slots: next }, 15 * 1000);
    }

    /**
     * 读 hub 账号索引（GET /raccoon/accounts/export）：该接口内部用 trigger_auto=False，
     * 不会触发 hub 自动探测，适合在绑定代理之前安全取 uid / note / 现有绑定 / 现有 token。
     * 返回值里的 accessToken 只在内存里用于比对，**绝不写状态、日志或接口**。
     *
     * @returns {Promise<Array<{ uid: string, note: string, nickname: string, accessToken: string, proxySlot: string }>>}
     */
    async function listHubExportAccounts() {
        const data = await hubCall('GET', '/raccoon/accounts/export', undefined, 30 * 1000);
        let raw = [];
        if (data && Array.isArray(data.accounts)) {
            raw = data.accounts;
        } else if (data && data.data && Array.isArray(data.data.accounts)) {
            raw = data.data.accounts;
        }
        const rows = [];
        for (const a of raw) {
            if (!a || typeof a !== 'object' || !a.uid) {
                continue;
            }
            let token = '';
            if (typeof a.access_token === 'string') {
                token = a.access_token;
            }
            rows.push({
                uid: String(a.uid),
                note: str(a.note),
                nickname: str(a.nickname),
                accessToken: token,
                proxySlot: str(a.proxy_slot)
            });
        }
        return rows;
    }

    /**
     * 从网关导出里筛出 raccoon-plugin 账号（保留内存里的 token 与代理绑定，供同步使用）。
     *
     * @param {Array<object>} exported 网关导出账号列表
     * @returns {Array<object>}
     */
    function parseGatewayRaccoonAccounts(exported) {
        const rows = [];
        for (const a of exported) {
            if (!a || typeof a !== 'object') {
                continue;
            }
            let provider = '';
            if (typeof a.provider === 'string') {
                provider = a.provider;
            }
            if (provider !== 'raccoon-plugin') {
                continue;
            }
            let token = '';
            if (typeof a.accessToken === 'string') {
                token = a.accessToken.trim();
            }
            if (!token) {
                continue;
            }
            let name = '';
            if (typeof a.name === 'string') {
                name = a.name.trim();
            }
            let gatewayId = '';
            if (typeof a.id === 'string') {
                gatewayId = a.id.trim();
            }
            if (!gatewayId) {
                gatewayId = name;
            }
            let proxyBind = null;
            if (a.proxy && typeof a.proxy === 'object') {
                proxyBind = a.proxy;
            }
            rows.push({ gatewayId, name, token, proxyBind });
        }
        return rows;
    }

    /**
     * 同步网关登录态 + 网关出口绑定，并返回带出口信息的 hub 账号快照。
     *
     * 顺序（每一步都为了不在绑定前触发 hub 自动探测直连）：
     * ① 网关导出 raccoon-plugin 账号与代理绑定，只读网关库拿到代理池；
     * ② 每个代理节点起本机中转桥（失败则槽指向阻断地址，绝不直连）；
     * ③ 把托管代理槽写进 hub；
     * ④ 用 hub /raccoon/accounts/export（不触发自动探测）取现有账号，先按网关绑定改写 hub 账号代理；
     * ⑤ 只对新增或 token 变化的号调 hub 导入（带上 proxy_slot，导入后再刷新快照）；
     * ⑥ 读 hub 账号清单，合并展示信息与出口一致性。
     *
     * @returns {Promise<{ accounts: Array<object>, message: string, proxyPoolError: string }>}
     */
    async function prepareHubAccounts() {
        const exported = await gatewayClient.exportAccounts();
        const gwRows = parseGatewayRaccoonAccounts(exported);
        if (gwRows.length === 0) {
            throw new Error('网关导出里没有 raccoon-plugin 账号');
        }
        const poolInfo = loadProxyPoolItems();
        if (poolInfo.error) {
            log('WARN', poolInfo.error);
        }

        const gatewayInfos = [];
        const managedSlots = new Map();
        managedSlots.set(BLOCKED_SLOT_ID, {
            id: BLOCKED_SLOT_ID,
            name: '网关代理不可用（阻断，不回退直连）',
            url: DEAD_PROXY_SLOT_URL,
            enabled: true
        });

        for (const row of gwRows) {
            let gwView = {};
            if (row.proxyBind) {
                gwView = { proxy: row.proxyBind };
            }
            const policy = resolveAccountProxyPolicy(gwView, poolInfo.items);
            const expectedSlot = hubSlotIdForPolicy(policy);
            let available = policy.available === true;
            let reason = policy.reason;
            let slotUrl = DEAD_PROXY_SLOT_URL;
            if (policy.mode === 'pool') {
                if (available) {
                    if (!canBridgeSocks5(policy.proxyConfig.protocol)) {
                        available = false;
                        reason = '该代理节点协议不支持本地中转桥（仅支持 socks5），拒绝回退直连';
                    } else {
                        try {
                            slotUrl = await ensureBridge(expectedSlot, policy.proxyConfig);
                        } catch (err) {
                            available = false;
                            reason = '启动本地代理中转桥失败：' + err.message;
                            slotUrl = DEAD_PROXY_SLOT_URL;
                        }
                    }
                }
                if (!managedSlots.has(expectedSlot)) {
                    managedSlots.set(expectedSlot, {
                        id: expectedSlot,
                        name: policy.label,
                        url: slotUrl,
                        enabled: true
                    });
                } else if (available) {
                    const existingSlot = managedSlots.get(expectedSlot);
                    if (existingSlot.url !== slotUrl) {
                        existingSlot.url = slotUrl;
                        existingSlot.name = policy.label;
                    }
                }
            }
            gatewayInfos.push({
                gatewayId: row.gatewayId,
                name: row.name,
                token: row.token,
                hubUid: '',
                attached: false,
                proxyLabel: policy.label,
                proxyAvailable: available,
                proxyReason: reason,
                expectedSlot
            });
        }

        await syncHubProxySlots(Array.from(managedSlots.values()));

        const hubExport = await listHubExportAccounts();
        for (const hubRow of hubExport) {
            let matched = null;
            for (const info of gatewayInfos) {
                if (info.hubUid) {
                    continue;
                }
                if (info.name && info.name === hubRow.note) {
                    matched = info;
                    break;
                }
            }
            if (!matched) {
                // hub 里多出来的账号（网关已删除/改名）：绑到阻断槽，防止它自动探测直连
                if (hubRow.proxySlot !== BLOCKED_SLOT_ID) {
                    try {
                        await hubCall('POST', '/raccoon/accounts/proxy', {
                            uid: hubRow.uid,
                            slot_id: BLOCKED_SLOT_ID
                        }, 30 * 1000);
                    } catch (err) {
                        log('WARN', '阻断未匹配 hub 账号直连失败（不参与本侧领取）：' + err.message);
                    }
                }
                continue;
            }
            matched.hubUid = hubRow.uid;
            if (hubRow.proxySlot !== matched.expectedSlot) {
                await hubCall('POST', '/raccoon/accounts/proxy', {
                    uid: hubRow.uid,
                    slot_id: matched.expectedSlot
                }, 30 * 1000);
            }
        }

        const importItems = [];
        for (const info of gatewayInfos) {
            let hubRow = null;
            for (const h of hubExport) {
                if (h.uid === info.hubUid) {
                    hubRow = h;
                    break;
                }
            }
            let sameToken = false;
            if (hubRow && hubRow.accessToken === info.token) {
                sameToken = true;
            }
            if (sameToken) {
                continue;
            }
            const item = {
                access_token: info.token,
                nickname: info.name,
                note: info.name
            };
            if (info.expectedSlot) {
                item.proxy_slot = info.expectedSlot;
            }
            importItems.push(item);
        }
        let syncMessage = '网关登录态无变化，未重复导入';
        if (importItems.length > 0) {
            const resp = await hubCall('POST', '/raccoon/accounts/import', { accounts: importItems }, HUB_IMPORT_TIMEOUT_MS);
            let imported = 0;
            let failed = 0;
            if (resp && typeof resp === 'object') {
                const importedNum = numOrNull(resp.imported);
                if (importedNum !== null) {
                    imported = importedNum;
                }
                const failedNum = numOrNull(resp.failed);
                if (failedNum !== null) {
                    failed = failedNum;
                }
            }
            syncMessage = '已同步网关登录态（导入 ' + imported + ' / 失败 ' + failed + '）';
        }

        const hubAccounts = await listHubAccounts();
        for (const row of hubAccounts) {
            let info = null;
            for (const g of gatewayInfos) {
                if (g.hubUid && g.hubUid === row.uid) {
                    info = g;
                    break;
                }
            }
            if (!info) {
                for (const g of gatewayInfos) {
                    if (g.attached) {
                        continue;
                    }
                    if (g.name && g.name === row.note) {
                        info = g;
                        break;
                    }
                }
            }
            if (!info) {
                row.gatewayMatched = false;
                row.gatewayName = '';
                row.proxyLabel = '未匹配网关账号';
                row.proxyAvailable = false;
                row.proxyReason = '网关 raccoon-plugin 中找不到该账号，不参与领取';
                row.expectedSlot = '';
                row.proxyConsistent = false;
                continue;
            }
            info.attached = true;
            info.hubUid = row.uid;
            row.gatewayMatched = true;
            row.gatewayName = info.name;
            row.proxyLabel = info.proxyLabel;
            row.proxyAvailable = info.proxyAvailable;
            row.proxyReason = info.proxyReason;
            row.expectedSlot = info.expectedSlot;
            if (row.proxySlot !== info.expectedSlot) {
                // 兜底再绑一次（正常流程在上面已绑好；这里失败就判不可用，绝不带错出口领取）
                try {
                    await hubCall('POST', '/raccoon/accounts/proxy', {
                        uid: row.uid,
                        slot_id: info.expectedSlot
                    }, 30 * 1000);
                    row.proxySlot = info.expectedSlot;
                } catch (err) {
                    row.proxyAvailable = false;
                    row.proxyReason = 'hub 代理绑定失败，不参与领取：' + err.message;
                }
            }
            row.proxyConsistent = row.proxySlot === info.expectedSlot;
            if (!row.proxyConsistent) {
                row.proxyAvailable = false;
                if (!row.proxyReason) {
                    row.proxyReason = 'hub 代理绑定与网关不一致，不参与领取';
                }
            }
        }
        return { accounts: hubAccounts, message: syncMessage, proxyPoolError: poolInfo.error };
    }

    /**
     * 查 GitHub 最新稳定发布（失败抛错，由调用方记入检查结果）。
     */
    async function fetchLatestGitHubRelease() {
        const response = await fetchImpl(GITHUB_RELEASES_URL, {
            headers: {
                'Accept': 'application/vnd.github+json',
                'User-Agent': 'agent2api-router'
            },
            signal: AbortSignal.timeout(12 * 1000)
        });
        if (!response.ok) {
            throw new Error('GitHub HTTP ' + response.status);
        }
        const releases = await response.json();
        const latest = pickLatestRelease(releases);
        if (!latest) {
            throw new Error('GitHub 发布列表里没有可解析的稳定版本');
        }
        return latest;
    }

    /**
     * 刷新一次版本检查（hub 当前版本 + GitHub 最新发布），结果落状态。
     * 任一侧失败都保留上次成功结果，并把原因写进 error —— 不硬说「已是最新」。
     */
    async function refreshVersionCheck() {
        let prev = {};
        if (state.versionCheck && typeof state.versionCheck === 'object') {
            prev = state.versionCheck;
        }
        const next = {
            repository: HUB_REPOSITORY,
            at: nowBjText(),
            atMs: nowFn(),
            lastSuccessAt: '',
            currentVersion: '',
            latestVersion: '',
            latestTag: '',
            latestPublishedAt: '',
            releaseUrl: '',
            updateAvailable: false,
            ok: false,
            error: ''
        };
        if (prev.lastSuccessAt) {
            next.lastSuccessAt = str(prev.lastSuccessAt);
        }
        if (prev.currentVersion) {
            next.currentVersion = str(prev.currentVersion);
        }
        if (prev.latestVersion) {
            next.latestVersion = str(prev.latestVersion);
        }
        if (prev.latestTag) {
            next.latestTag = str(prev.latestTag);
        }
        if (prev.latestPublishedAt) {
            next.latestPublishedAt = str(prev.latestPublishedAt);
        }
        if (prev.releaseUrl) {
            next.releaseUrl = str(prev.releaseUrl);
        }
        if (prev.updateAvailable === true) {
            next.updateAvailable = true;
        }
        // ① hub 当前版本（读本地 /updates，只读不触发外网检查）
        try {
            const upd = await hubCall('GET', '/updates', undefined, 10 * 1000);
            let current = '';
            if (upd && typeof upd.current_version === 'string') {
                current = upd.current_version.trim();
            }
            if (current) {
                next.currentVersion = current;
            } else {
                next.error = 'hub 未返回当前版本';
            }
        } catch (err) {
            next.error = '读 hub 版本失败：' + err.message;
        }
        // ② GitHub 最新发布（Router 直查，绕开 hub /updates/check 的 IncompleteRead）
        try {
            const rel = await fetchLatestGitHubRelease();
            next.latestVersion = rel.version;
            next.latestTag = rel.tag;
            next.latestPublishedAt = rel.publishedAt;
            next.releaseUrl = rel.url;
        } catch (err) {
            if (next.error) {
                next.error += '；查 GitHub 发布失败：' + err.message;
            } else {
                next.error = '查 GitHub 发布失败：' + err.message;
            }
        }
        if (next.currentVersion && next.latestVersion) {
            next.updateAvailable = isNewerVersion(next.currentVersion, next.latestVersion);
            next.ok = true;
            next.lastSuccessAt = nowBjText();
        }
        state.versionCheck = next;
        saveState();
        return next;
    }

    /**
     * 版本检查缓存过期了吗（过了就由 tick 顺手在后台补一次）。
     */
    function versionCheckStale() {
        const vc = state.versionCheck;
        if (!vc || typeof vc !== 'object') {
            return true;
        }
        const atMs = Number(vc.atMs);
        if (!atMs || nowFn() - atMs > VERSION_CHECK_TTL_MS) {
            return true;
        }
        return false;
    }

    /**
     * 账号显示名：hub 昵称优先，空则退网关名，再空退 uid（显式判空，不用短路兜底）。
     */
    function displayNameOf(account) {
        const uid = String(account.uid);
        let name = str(account.nickname);
        if (!name) {
            name = str(account.note);
        }
        if (!name) {
            name = str(account.gatewayName);
        }
        if (!name) {
            name = uid;
        }
        return name;
    }

    /**
     * 单号领取：启动 hub 任务并轮询到结束，返回本侧结果行。
     */
    async function claimOne(account, trigger) {
        const uid = String(account.uid);
        const todayKey = beijingParts(nowFn()).date;
        const base = {
            dayKey: todayKey,
            uid,
            nickname: displayNameOf(account),
            status: 'failed',
            stage: '',
            credits: null,
            message: '',
            finishedAt: '',
            trigger
        };
        // 出口门禁：不确认代理绝不调 hub 领取（防回退直连 / 跨号串出口）
        if (account.gatewayMatched !== true) {
            return {
                ...base,
                status: 'skipped',
                stage: 'gateway_unmatched',
                message: '网关 raccoon-plugin 中找不到该账号，不参与领取',
                finishedAt: nowBjText()
            };
        }
        if (account.proxyAvailable !== true) {
            let reason = str(account.proxyReason);
            if (!reason) {
                reason = '网关代理绑定不可用';
            }
            return {
                ...base,
                status: 'skipped',
                stage: 'proxy_unavailable',
                message: '出口不可用，拒绝直连：' + reason,
                finishedAt: nowBjText()
            };
        }
        if (account.proxyConsistent !== true) {
            return {
                ...base,
                status: 'failed',
                stage: 'proxy_unbound',
                message: 'hub 代理绑定与网关不一致，拒绝领取',
                finishedAt: nowBjText()
            };
        }
        // 启动（hub 对同号并发任务会回 running，落到下面照常轮询等它）
        try {
            const startRes = await hubCall('POST', '/raccoon/accounts/daily-claim', { uid }, 30 * 1000);
            if (startRes && Array.isArray(startRes.jobs) && startRes.jobs.length > 0) {
                const job = startRes.jobs[0];
                if (job && job.ok === false && job.status !== 'running') {
                    let msg = str(job.message);
                    if (!msg) {
                        msg = 'hub 拒绝启动领取';
                    }
                    return { ...base, message: msg, finishedAt: nowBjText() };
                }
            }
        } catch (err) {
            return { ...base, message: '启动领取失败：' + err.message, finishedAt: nowBjText() };
        }
        // 轮询（单次轮询失败继续等，hub 忙不等于领取失败）
        const deadline = nowFn() + pollTimeoutMs;
        while (nowFn() < deadline) {
            if (stopped) {
                return { ...base, message: '模块已停止，本轮中断', finishedAt: nowBjText() };
            }
            await sleepMs(pollIntervalMs);
            let st = null;
            try {
                st = await hubCall('POST', '/raccoon/accounts/daily-claim', { mode: 'status', uid }, 30 * 1000);
            } catch {
                continue;
            }
            if (!st || st.status === 'running' || st.status === 'idle') {
                continue;
            }
            if (st.status === 'done' || st.status === 'failed') {
                let r = {};
                if (st.result && typeof st.result === 'object') {
                    r = st.result;
                }
                const stage = str(r.stage);
                let message = str(r.message);
                if (!message) {
                    message = str(st.error);
                }
                return {
                    ...base,
                    status: claimRowStatus(stage, r.ok === true, str(st.status)),
                    stage,
                    credits: numOrNull(r.credits),
                    message,
                    finishedAt: nowBjText()
                };
            }
        }
        return { ...base, message: '轮询超时（' + Math.round(pollTimeoutMs / 1000) + ' 秒）hub 仍未回报结果', finishedAt: nowBjText() };
    }

    /**
     * 自动轮启动随机错峰等待（带 running.note 倒计时，供页面轮询展示）。
     */
    async function jitterWait(trigger) {
        if (jitterMaxMin <= 0) {
            return;
        }
        const jitterMin = Math.floor(Math.random() * (jitterMaxMin + 1));
        const jitterSec = Math.floor(Math.random() * 60);
        const ms = (jitterMin * 60 + jitterSec) * 1000;
        if (ms <= 3000 || !running) {
            return;
        }
        const endAt = nowFn() + ms;
        while (nowFn() < endAt) {
            if (stopped || !running) {
                return;
            }
            const remainSec = Math.max(0, Math.ceil((endAt - nowFn()) / 1000));
            const min = Math.floor(remainSec / 60);
            const sec = remainSec % 60;
            running.note = trigger + '随机错峰中（剩余约 ' + min + ' 分 ' + sec + ' 秒）';
            await sleepMs(Math.min(5000, Math.max(500, endAt - nowFn())));
        }
    }

    /**
     * 核心批量执行体（调用方负责已同步占好 running 锁）。
     * 流程：同步网关登录态（失败不阻断）→ 读 hub 账号 → 按模式筛目标 → 逐号领取 → 记账。
     */
    async function executeBatch(runSpec) {
        const { mode, uids, trigger } = runSpec;
        const todayKey = beijingParts(nowFn()).date;
        // ① 同步网关登录态与出口绑定：失败本轮直接中止（不确认代理绝不盲跑）
        let syncNote = '';
        let hubAccounts = [];
        try {
            const prepared = await prepareHubAccounts();
            hubAccounts = prepared.accounts;
            state.lastSyncAt = nowBjText();
            syncNote = prepared.message;
            if (prepared.proxyPoolError) {
                syncNote += '；' + prepared.proxyPoolError;
            }
            log('INFO', '同步网关登录态与出口：' + syncNote);
        } catch (err) {
            state.lastRunSummary = nowBjText() + '：本轮中止 —— 同步网关登录态/出口失败：' + err.message;
            saveState();
            log('ERROR', state.lastRunSummary);
            running = null;
            return;
        }
        state.hubAccounts = hubAccounts;
        // ② 按模式筛目标（只处理能匹配到网关账号的号）
        let targets = hubAccounts.filter((a) => !a.disabled && a.gatewayMatched === true);
        if (mode === 'manual' && Array.isArray(uids) && uids.length > 0) {
            const wanted = new Set(uids.map((u) => String(u)));
            targets = targets.filter((a) => wanted.has(String(a.uid)));
        }
        if (mode === 'evening') {
            targets = targets.filter((a) => !shouldSkipInEvening(state.results[String(a.uid)], todayKey, a));
        }
        if (running) {
            running.totalCount = targets.length;
        }
        if (targets.length === 0) {
            state.lastRunSummary = nowBjText() + '：本轮无需处理的账号（今日均已领取或选择为空）';
            saveState();
            log('INFO', state.lastRunSummary);
            running = null;
            return;
        }
        // ④ 自动轮随机错峰（手动轮不等）
        if (mode === 'main' || mode === 'evening') {
            await jitterWait(trigger + '：');
        }
        // ⑤ 逐号串行领取（号与号之间歇 3 秒起，真耗时在 hub 的浏览器流程里）
        let done = 0;
        const tally = { claimed: 0, already_claimed: 0, skipped: 0, failed: 0 };
        for (const account of targets) {
            if (stopped) {
                break;
            }
            if (running) {
                running.doneCount = done;
                running.currentUid = String(account.uid);
                running.currentNickname = displayNameOf(account);
                running.note = '正在领取 ' + running.currentNickname + '（hub 浏览器流程，约 1–3 分钟）';
            }
            let result = null;
            try {
                result = await claimOne(account, trigger);
            } catch (err) {
                result = {
                    dayKey: todayKey,
                    uid: String(account.uid),
                    nickname: displayNameOf(account),
                    status: 'failed',
                    stage: '',
                    credits: null,
                    message: '领取异常：' + err.message,
                    finishedAt: nowBjText(),
                    trigger
                };
            }
            state.results[String(account.uid)] = result;
            saveState();
            if (result.status === 'claimed') {
                tally.claimed += 1;
            } else if (result.status === 'already_claimed') {
                tally.already_claimed += 1;
            } else if (result.status === 'skipped') {
                tally.skipped += 1;
            } else {
                tally.failed += 1;
            }
            done += 1;
            if (running) {
                running.doneCount = done;
            }
        }
        // ⑥ 记账收尾
        let summary = '完成：成功 ' + tally.claimed + ' · 今日已领 ' + tally.already_claimed
            + ' · 跳过 ' + tally.skipped + ' · 失败 ' + tally.failed;
        if (syncNote) {
            summary += '；' + syncNote;
        }
        state.lastRun = {
            at: nowBjText(),
            trigger,
            mode,
            total: targets.length,
            ...tally
        };
        state.lastRunSummary = nowBjText() + '：' + summary;
        saveState();
        log('INFO', state.lastRunSummary);
        running = null;
    }

    /**
     * 异步启动后台任务（先同步占位 running 防并发重入，再启动 Promise，内部 catch 兜底清锁）。
     */
    function launchBackground(runSpec) {
        running = {
            mode: runSpec.mode,
            trigger: runSpec.trigger,
            triggerLabel: runSpec.trigger,
            startedAt: nowBjText(),
            currentUid: '',
            currentNickname: '',
            doneCount: 0,
            totalCount: 0,
            note: '正在准备'
        };
        setImmediate(() => {
            executeBatch(runSpec).catch((err) => {
                log('ERROR', '自定义签到批次异常结束：' + err.message);
                running = null;
            });
        });
    }

    /**
     * 计算当前状态快照（只读内存，供 GET 秒回；不触发任何网络请求）。
     */
    function buildStatus() {
        const todayKey = beijingParts(nowFn()).date;
        const accounts = [];
        let todayDone = 0;
        for (const a of state.hubAccounts) {
            if (!a || !a.uid) {
                continue;
            }
            const uid = String(a.uid);
            let lastResult = null;
            if (state.results[uid] && typeof state.results[uid] === 'object') {
                lastResult = state.results[uid];
            }
            const nickname = displayNameOf(a);
            let gatewayName = str(a.gatewayName);
            if (!gatewayName) {
                // hub 的 note 字段就是导入时写进网关账号名（sync 每轮覆盖写）
                gatewayName = str(a.note);
            }
            let proxyLabel = str(a.proxyLabel);
            if (!proxyLabel) {
                proxyLabel = '未同步';
            }
            let proxyReason = str(a.proxyReason);
            if (a.proxyAvailable !== true && !proxyReason) {
                proxyReason = '尚未同步网关出口，刷新后再领取';
            }
            const row = {
                uid,
                nickname,
                gatewayName,
                disabled: a.disabled === true,
                needsRelogin: a.needsRelogin === true,
                credits: numOrNull(a.credits),
                gatewayMatched: a.gatewayMatched === true,
                proxyLabel,
                proxyAvailable: a.proxyAvailable === true,
                proxyReason,
                proxySlot: str(a.proxySlot),
                expectedSlot: str(a.expectedSlot),
                proxyConsistent: a.proxyConsistent === true,
                checkinStatus: '',
                checkinMessage: '',
                checkinAt: '',
                todayDone: false,
                lastResult
            };
            if (a.checkin && typeof a.checkin === 'object') {
                row.checkinStatus = str(a.checkin.status);
                row.checkinMessage = str(a.checkin.message);
                row.checkinAt = str(a.checkin.checkedAt);
            }
            // 今天是否已完成：本侧领取成功/已领，或 hub 今日探测已到账
            if (lastResult && lastResult.dayKey === todayKey) {
                if (lastResult.status === 'claimed' || lastResult.status === 'already_claimed') {
                    row.todayDone = true;
                }
            }
            if (row.checkinAt.slice(0, 10) === todayKey) {
                if (row.checkinStatus === 'already' || row.checkinStatus === 'claimed') {
                    row.todayDone = true;
                }
            }
            if (row.todayDone) {
                todayDone += 1;
            }
            accounts.push(row);
        }
        let versionCheck = state.versionCheck;
        if (!versionCheck || typeof versionCheck !== 'object') {
            versionCheck = {
                repository: HUB_REPOSITORY,
                at: '',
                lastSuccessAt: '',
                currentVersion: '',
                latestVersion: '',
                latestTag: '',
                latestPublishedAt: '',
                releaseUrl: '',
                updateAvailable: false,
                ok: false,
                error: '尚未检查'
            };
        }
        let runningView = null;
        if (running) {
            runningView = { ...running };
        }
        return {
            config: { ...state.config },
            running: runningView,
            accounts,
            todayDoneCount: todayDone,
            lastRun: state.lastRun,
            lastRunSummary: state.lastRunSummary,
            lastSyncAt: state.lastSyncAt,
            versionCheck,
            hubBaseUrl,
            serverTime: nowBjText()
        };
    }

    /**
     * 手动「同步并刷新账号」：导出导入 + 读 hub 清单 + 顺手读 hub 当前版本（不开浏览器）。
     */
    async function refreshSnapshot() {
        try {
            const prepared = await prepareHubAccounts();
            state.hubAccounts = prepared.accounts;
            state.lastSyncAt = nowBjText();
            let syncMessage = prepared.message;
            if (prepared.proxyPoolError) {
                syncMessage += '；' + prepared.proxyPoolError;
            }
            try {
                const upd = await hubCall('GET', '/updates', undefined, 10 * 1000);
                if (upd && typeof upd.current_version === 'string' && upd.current_version.trim()) {
                    let vc = state.versionCheck;
                    if (!vc || typeof vc !== 'object') {
                        vc = { repository: HUB_REPOSITORY, updateAvailable: false, ok: false, error: '尚未检查' };
                        state.versionCheck = vc;
                    }
                    vc.currentVersion = upd.current_version.trim();
                    vc.at = nowBjText();
                    vc.atMs = nowFn();
                }
            } catch {
                // hub 版本读不到不挡账号刷新
            }
            saveState();
            log('INFO', '刷新 hub 账号：' + syncMessage);
            return { ok: true, message: syncMessage, status: buildStatus() };
        } catch (err) {
            log('WARN', '刷新 hub 账号失败：' + err.message);
            return { ok: false, message: '读取 hub 账号或同步出口失败：' + err.message };
        }
    }

    /**
     * 保存定时配置（严格校验，非法抛错由路由回 400）。
     */
    function saveConfig(patch) {
        const next = normalizeCustomCheckinConfigPatch(patch, state.config);
        state.config = next;
        saveState();
        log('INFO', '自定义签到定时配置已更新：enabled=' + next.enabled + '，主轮=' + next.mainTime + '，晚场=' + next.eveningTime);
        return buildStatus();
    }

    /**
     * 手动触发领取（立即返回启动结果，进度通过 buildStatus().running 轮询查看）。
     * uids 传 hub 账号 uid 数组（单号领取用）；不传 = 全部号。
     */
    function runNow(input = {}) {
        if (running) {
            return { ok: false, reason: 'running', message: '当前已有任务正在执行（' + running.trigger + '），请等它跑完' };
        }
        let uids = null;
        if (input.uids !== undefined) {
            if (!Array.isArray(input.uids)) {
                return { ok: false, reason: 'bad_request', message: 'uids 必须是数组' };
            }
            uids = input.uids.map((u) => String(u));
        }
        let trigger = '手动全部领取';
        if (uids && uids.length > 0) {
            trigger = '手动领取指定号';
        }
        launchBackground({
            mode: 'manual',
            trigger,
            uids
        });
        return { ok: true, message: '已开始后台执行，页面会自动刷新进度' };
    }

    /**
     * 定时检查：到点且今天该 slot 未触发过时启动对应自动轮。
     * - 主轮（main）：全量号都领一遍（hub 自己会对已领的秒回 skip）；
     * - 晚场轮（evening）：只补今天没领成的号；
     * - 进程重启错过主轮（现在已过主轮时刻）会补跑一次；错过两个 slot 时只补跑主轮
     *   （它全量覆盖），晚场轮今天标记为已触发，避免重复跑两轮浏览器。
     */
    function tick() {
        if (stopped) {
            return;
        }
        const now = beijingParts(nowFn());
        if (state.fired.date !== now.date) {
            state.fired = { date: now.date, slots: [] };
        }
        // 版本检查缓存过期：后台补一次（不挡领取）
        if (versionCheckStale()) {
            refreshVersionCheck().catch((err) => {
                log('WARN', '版本检查失败（保留上次结果）：' + err.message);
            });
        }
        if (!state.config.enabled || running) {
            return;
        }
        const mainMinutes = hmMinutes(state.config.mainTime);
        const eveningMinutes = hmMinutes(state.config.eveningTime);
        const mainDue = mainMinutes >= 0 && now.minutes >= mainMinutes && !state.fired.slots.includes('main');
        const eveningDue = eveningMinutes >= 0 && now.minutes >= eveningMinutes && !state.fired.slots.includes('evening');
        if (!mainDue && !eveningDue) {
            return;
        }
        // 主轮到点（或错过补跑）：启动主轮；若晚场时刻也已过，本轮全量领取已覆盖晚场，晚场不再重复跑
        if (mainDue) {
            state.fired.slots.push('main');
            if (eveningDue) {
                state.fired.slots.push('evening');
            }
            saveState();
            launchBackground({ mode: 'main', trigger: '定时主轮', uids: null });
            return;
        }
        // 只剩晚场轮（主轮今天正常跑过）：只补没领成的号
        state.fired.slots.push('evening');
        saveState();
        launchBackground({ mode: 'evening', trigger: '定时晚场轮', uids: null });
    }

    /**
     * 启动定时调度（递归 setTimeout，与项目其它后台模块一致，unref 不阻止进程退出）。
     * 启动 10 秒后先在后台刷一次账号快照 + 版本检查，页面一打开就有数。
     */
    function start() {
        stopped = false;
        const loop = () => {
            if (stopped) {
                return;
            }
            timer = setTimeout(() => {
                try {
                    tick();
                } catch (err) {
                    log('WARN', '定时检查异常（已吞掉不影响主服务）：' + err.message);
                }
                loop();
            }, TICK_MS);
            timer.unref();
        };
        loop();
        setTimeout(() => {
            refreshSnapshot().catch(() => {});
            refreshVersionCheck().catch(() => {});
        }, 10 * 1000).unref();
        log('INFO', '自定义签到模块已启动（hub ' + hubBaseUrl + '，主轮 ' + state.config.mainTime + ' / 晚场 ' + state.config.eveningTime + '）');
    }

    /**
     * 停止定时器（测试清理用）。
     */
    function stop() {
        stopped = true;
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        for (const entry of bridges.values()) {
            try {
                Promise.resolve(entry.close()).catch(() => {});
            } catch {
                // 关闭本地桥失败不影响退出
            }
        }
        bridges.clear();
    }

    return {
        start,
        stop,
        status: buildStatus,
        refreshSnapshot,
        refreshVersionCheck,
        saveConfig,
        runNow,
        // 导出内部 tick 供单元测试直接驱动时间验证防重
        _tick: tick
    };
}
