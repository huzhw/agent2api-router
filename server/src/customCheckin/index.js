/**
 * 自定义签到模块（05-19）：独立于「每日签到（自动签到）」的手动领取能力。
 *
 * 首项能力：小浣熊（商汤）每日积分浏览器领取（官方自 2026-12-09 起改为手动点领 + 阿里云滑块验证）。
 *
 * 边界与红线：
 * - 与 checkinMakeup（每日签到/自动签到）完全隔离：不改它的队列、进度分母、重试次数与失败分级；
 * - 定时由 Router 进程内定时器执行（随 Router 服务启停），不使用 Windows 计划任务；
 * - 出口代理严格跟随网关该账号当前绑定，代理不可用宁可跳过也不回退直连；
 * - 密钥（云码 token、各账号密码）只落 dataDir 下的 custom-checkin-secrets.json（部署时锁定 NTFS ACL，
 *   更新时直接覆盖写以保留文件 ACL，不用 temp+rename 换 inode），接口只回「配没配」与手机号掩码；
 * - 非敏感状态落 dataDir/custom-checkin-state.json（开关、时间点、最近一次结果、防重 slot、自检结果）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { runSingleAccountClaim, runCaptchaSelfTest } from './claimRunner.js';
import { resolveAccountProxyPolicy, parseProxyPoolItems } from './proxyPolicy.js';
import { maskPhoneText } from './browserSession.js';

/** 默认定时配置（主轮 09:30、补跑轮 18:40，均支持页面修改） */
export const DEFAULT_CUSTOM_CHECKIN_CONFIG = {
    enabled: true,
    mainTime: '09:30',
    eveningTime: '18:40'
};

/** 定时器检查节拍（毫秒） */
const TICK_MS = 30 * 1000;

/** 手动多号串行间隔（分钟，随机） */
const MANUAL_INTERVAL_MIN = 3;
const MANUAL_INTERVAL_MAX = 5;

/** 自动轮多号串行间隔（分钟，随机，遵守同渠道 10–20 分钟间隔） */
const AUTO_INTERVAL_MIN = 10;
const AUTO_INTERVAL_MAX = 20;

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
 */
function resolveManualLabel(cleanTails) {
    if (cleanTails !== null) {
        return '手动领取指定号';
    }
    return '手动全部领取';
}

function str(v) {
    if (v === undefined || v === null) {
        return '';
    }
    return String(v);
}

/**
 * 区间随机整数。
 */
function randInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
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
 * 合并并严格校验自定义签到配置修改（纯函数；非法输入抛带 isValidation 标记的 Error 供路由回 400）。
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
            const e = new Error('主轮时间格式不正确（应为 HH:mm，如 09:30）');
            e.isValidation = true;
            throw e;
        }
        base.mainTime = patch.mainTime;
    }
    if (patch.eveningTime !== undefined) {
        if (!isValidHm(patch.eveningTime)) {
            const e = new Error('补跑时间格式不正确（应为 HH:mm，如 18:40）');
            e.isValidation = true;
            throw e;
        }
        base.eveningTime = patch.eveningTime;
    }
    if (base.mainTime === base.eveningTime) {
        const e = new Error('主轮时间与补跑时间不能相同');
        e.isValidation = true;
        throw e;
    }
    return base;
}

/**
 * 判断补跑轮是否应跳过该号（纯函数）：只有「今天已经领取成功或确认已领」才跳过，昨天的不算。
 * @param {object|null|undefined} lastResult 该绑定最近一次结果
 * @param {string} todayKey 北京今天 YYYY-MM-DD
 * @returns {boolean}
 */
export function shouldSkipInEvening(lastResult, todayKey) {
    if (!lastResult || lastResult.dayKey !== todayKey) {
        return false;
    }
    if (lastResult.status === 'claimed' || lastResult.status === 'already_claimed') {
        return true;
    }
    return false;
}

/**
 * 创建自定义签到模块实例。
 *
 * @param {object} deps 外部依赖注入（便于单元测试用内存替身，不碰真实网关/文件）
 * @param {string} deps.dataDir 数据目录（生产传 config.js 的 DATA_DIR）
 * @param {(level: string, msg: string) => void} deps.logLine 日志函数
 * @param {object} deps.gatewayClient 已创建的网关客户端（需有 setKey / accounts）
 * @param {(fn: Function) => any} deps.withGatewayDb 只读网关库执行器（gatewayDb.withDb）
 * @param {() => string} deps.readKey 读取网关管理 Key 的函数
 */
export function createCustomCheckin(deps) {
    const { dataDir, logLine, gatewayClient, withGatewayDb, readKey } = deps;
    let nowFn = () => Date.now();
    if (deps.nowFn) {
        nowFn = deps.nowFn;
    }
    const secretsFile = path.join(dataDir, 'custom-checkin-secrets.json');
    const stateFile = path.join(dataDir, 'custom-checkin-state.json');
    const profilesDir = path.join(dataDir, 'custom-checkin-profiles');
    const debugDir = path.join(dataDir, 'custom-checkin-debug');

    /**
     * 本地模块日志（统一加 custom-checkin 前缀，密钥脱敏由 redactText 处理）。
     */
    function log(level, msg) {
        logLine('custom-checkin', redactLocal(msg));
    }

    /**
     * 敏感串脱敏：把当前 secrets 里的密码与云码 token 从文本中抹掉。
     */
    function redactLocal(text) {
        let out = str(text);
        const s = loadSecrets();
        if (s.yimaToken && out.includes(s.yimaToken)) {
            out = out.split(s.yimaToken).join('***');
        }
        for (const v of Object.values(s.passwords)) {
            if (v && out.includes(v)) {
                out = out.split(v).join('***');
            }
        }
        return out.replace(/:\/\/[^:@/\s]+:[^@/\s]+@/g, '://***:***@');
    }

    /**
     * 读取密钥文件（仅内存使用，绝不原样返回给接口）。
     */
    function loadSecrets() {
        if (!fs.existsSync(secretsFile)) {
            return { yimaToken: '', passwords: {}, bindings: [] };
        }
        try {
            const j = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));
            const next = { yimaToken: '', passwords: {}, bindings: [] };
            if (j && j.yimaToken) {
                next.yimaToken = String(j.yimaToken).trim();
            }
            if (j && j.passwords && typeof j.passwords === 'object') {
                next.passwords = j.passwords;
            }
            if (j && Array.isArray(j.bindings)) {
                next.bindings = j.bindings;
            }
            return next;
        } catch {
            return { yimaToken: '', passwords: {}, bindings: [] };
        }
    }

    /**
     * 直接覆盖写密钥文件（保留部署时设置好的 NTFS ACL，不 rename 换新 inode）。
     */
    function saveSecrets(next) {
        fs.writeFileSync(secretsFile, JSON.stringify(next, null, 2), 'utf8');
    }

    /**
     * 读取并补全非敏感状态文件到内存缓存。
     */
    function loadState() {
        const base = {
            config: { ...DEFAULT_CUSTOM_CHECKIN_CONFIG },
            results: {},
            accountCache: {},
            fired: { date: '', slots: [] },
            selfTest: null,
            lastRefreshAt: '',
            lastRunSummary: ''
        };
        if (fs.existsSync(stateFile)) {
            try {
                const j = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
                if (j && j.config && typeof j.config === 'object') {
                    base.config = normalizeCustomCheckinConfigPatch(j.config, base.config);
                }
                if (j && j.results && typeof j.results === 'object') {
                    base.results = j.results;
                }
                if (j && j.accountCache && typeof j.accountCache === 'object') {
                    base.accountCache = j.accountCache;
                }
                if (j && j.fired && Array.isArray(j.fired.slots)) {
                    base.fired = { date: str(j.fired.date), slots: j.fired.slots };
                }
                if (j && j.selfTest) {
                    base.selfTest = j.selfTest;
                }
                if (j && j.lastRefreshAt) {
                    base.lastRefreshAt = str(j.lastRefreshAt);
                }
                if (j && j.lastRunSummary) {
                    base.lastRunSummary = str(j.lastRunSummary);
                }
            } catch {
                // 状态文件损坏时用默认配置重建
            }
        }
        return base;
    }

    const state = loadState();
    let timer = null;
    let stopped = false;

    /**
     * 当前正在跑的任务描述（null = 空闲；同时充当互斥锁，在任何 await 前同步占位）。
     */
    let running = null;

    /**
     * 原子写非敏感状态文件。
     */
    function saveState() {
        const tmp = stateFile + '.' + process.pid + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
        fs.renameSync(tmp, stateFile);
    }

    /**
     * 当前北京时间字符串（YYYY-MM-DD HH:mm:ss）。
     */
    function nowBjText() {
        const d = beijingParts(nowFn());
        const clock = new Date(nowFn() + 8 * 3600 * 1000).toISOString().slice(11, 19);
        return d.date + ' ' + clock;
    }

    /**
     * 从网关拉取最新账号概要（含 proxy 绑定与 needsRelogin）。
     */
    async function fetchGatewayAccounts() {
        gatewayClient.setKey(readKey());
        const res = await gatewayClient.accounts();
        if (res && Array.isArray(res.accounts)) {
            return res.accounts;
        }
        return [];
    }

    /**
     * 只读读网关代理池节点列表（kv.proxyPool.items），读完即关句柄（withDb 内完成）。
     */
    function readProxyPoolItems() {
        try {
            return withGatewayDb((db) => {
                const row = db.prepare('SELECT value FROM kv WHERE key = ?').get('proxyPool');
                let val = '';
                if (row) {
                    val = row.value;
                }
                return parseProxyPoolItems(val);
            });
        } catch {
            return [];
        }
    }

    /**
     * 从绑定中挑指定手机号尾号的子集（不传 tails 返回全部）。
     */
    function pickBindings(secrets, tails) {
        const all = secrets.bindings;
        if (!Array.isArray(tails) || tails.length === 0) {
            return all;
        }
        const wanted = tails.map((t) => String(t));
        return all.filter((b) => wanted.includes(String(b.phone).slice(-4)));
    }

    /**
     * 计算当前状态快照（只读内存与密钥文件脱敏摘要，供 GET 秒回）。
     */
    function buildStatus() {
        const secrets = loadSecrets();
        const todayKey = beijingParts(nowFn()).date;

        let passwordConfiguredCount = 0;
        for (const b of secrets.bindings) {
            if (secrets.passwords[b.phone]) {
                passwordConfiguredCount += 1;
            }
        }

        const accounts = [];
        for (const b of secrets.bindings) {
            const id = String(b.gatewayAccountId);
            const cached = state.accountCache[id];
            let nickname = '小浣熊账号';
            if (b.nickname) {
                nickname = String(b.nickname);
            }
            let proxyLabel = '未刷新（点「刷新账号信息」读取网关代理绑定）';
            let proxyAvailable = null;
            let proxyReason = '';
            let gwNeedsRelogin = null;
            if (cached) {
                if (cached.nickname) {
                    nickname = cached.nickname;
                }
                proxyLabel = str(cached.proxyLabel);
                proxyAvailable = cached.proxyAvailable === true;
                proxyReason = str(cached.proxyReason);
                gwNeedsRelogin = cached.gwNeedsRelogin === true;
            }
            let lastResult = null;
            if (state.results[id]) {
                lastResult = state.results[id];
            }
            accounts.push({
                gatewayAccountId: id,
                tail: String(b.phone).slice(-4),
                phoneMasked: maskPhoneText(b.phone),
                nickname,
                hasPassword: Boolean(secrets.passwords[b.phone]),
                proxyLabel,
                proxyAvailable,
                proxyReason,
                gatewayNeedsRelogin: gwNeedsRelogin,
                todayDone: Boolean(lastResult && lastResult.dayKey === todayKey && (lastResult.status === 'claimed' || lastResult.status === 'already_claimed')),
                lastResult
            });
        }

        const rawSnapshot = {
            config: state.config,
            running,
            secrets: {
                hasYimaToken: Boolean(secrets.yimaToken),
                bindingCount: secrets.bindings.length,
                passwordConfiguredCount
            },
            accounts,
            selfTest: state.selfTest,
            lastRefreshAt: state.lastRefreshAt,
            lastRunSummary: state.lastRunSummary,
            serverTime: nowBjText()
        };
        // 接口出口统一脱敏兜底：任何字段即使混入密码/token 也在此抹掉
        const cleaned = redactLocal(JSON.stringify(rawSnapshot));
        return JSON.parse(cleaned);
    }

    /**
     * 手动「刷新账号信息」（只读网关接口与只读代理池，不开浏览器、不触发领取）。
     */
    async function refreshSnapshot() {
        try {
            const gwAccounts = await fetchGatewayAccounts();
            const poolItems = readProxyPoolItems();
            const secrets = loadSecrets();
            const cache = {};
            for (const b of secrets.bindings) {
                const id = String(b.gatewayAccountId);
                let found = null;
                for (const g of gwAccounts) {
                    if (String(g.id) === id) {
                        found = g;
                        break;
                    }
                }
                if (!found) {
                    cache[id] = {
                        nickname,
                        proxyLabel: '网关账号未找到',
                        proxyAvailable: false,
                        proxyReason: '网关 raccoon-plugin 中找不到绑定的账号 id',
                        gwNeedsRelogin: null
                    };
                    continue;
                }
                const pol = resolveAccountProxyPolicy(found, poolItems);
                let nickname = '';
                if (found.displayName) {
                    nickname = String(found.displayName);
                } else if (found.name) {
                    nickname = String(found.name);
                }
                cache[id] = {
                    nickname,
                    proxyLabel: pol.label,
                    proxyAvailable: pol.available,
                    proxyReason: pol.reason,
                    gwNeedsRelogin: Boolean(found.needsRelogin)
                };
            }
            state.accountCache = cache;
            state.lastRefreshAt = nowBjText();
            saveState();
            return { ok: true, status: buildStatus() };
        } catch (err) {
            let msg = String(err);
            if (err && err.message) {
                msg = String(err.message);
            }
            log('WARN', '刷新网关账号信息失败：' + msg);
            return { ok: false, message: '读取网关账号失败：' + msg };
        }
    }

    /**
     * 分片等待并实时更新 running.note 倒计时，供页面轮询展示。
     */
    async function waitWithCountdown(ms, prefixText) {
        const endAt = Date.now() + ms;
        while (Date.now() < endAt) {
            if (stopped) {
                return;
            }
            const remainSec = Math.max(0, Math.ceil((endAt - Date.now()) / 1000));
            const min = Math.floor(remainSec / 60);
            const sec = remainSec % 60;
            if (running) {
                running.note = prefixText + '（剩余约 ' + min + ' 分 ' + sec + ' 秒）';
            }
            await sleepMs(Math.min(5000, Math.max(200, endAt - Date.now())));
        }
    }

    /**
     * 核心批量执行体（调用方负责已设置好 running 占位）。
     */
    async function executeBatch(runSpec) {
        const { mode, tails } = runSpec;
        const secrets = loadSecrets();
        const todayKey = beijingParts(nowFn()).date;
        const poolItems = readProxyPoolItems();

        let gwAccounts = [];
        try {
            gwAccounts = await fetchGatewayAccounts();
        } catch (err) {
            let msg = String(err);
            if (err && err.message) {
                msg = String(err.message);
            }
            log('ERROR', '读取网关账号失败，本轮中止（不确认代理绝不盲跑）：' + msg);
            running = null;
            return;
        }

        let targets = pickBindings(secrets, tails);
        if (mode === 'evening') {
            targets = targets.filter((b) => !shouldSkipInEvening(state.results[String(b.gatewayAccountId)], todayKey));
        }

        if (running) {
            running.totalCount = targets.length;
        }

        if (targets.length === 0) {
            state.lastRunSummary = nowBjText() + '：本轮无需处理的账号（今日均已领取或空选择）';
            saveState();
            log('INFO', state.lastRunSummary);
            running = null;
            return;
        }

        // 自动轮先做 0–10 分钟启动随机抖动（错峰）
        if (mode === 'main' || mode === 'evening') {
            const jitterMs = randInt(0, 10) * 60 * 1000 + randInt(0, 59) * 1000;
            if (jitterMs > 5000) {
                await waitWithCountdown(jitterMs, '自动轮启动随机错峰中');
            }
        }

        const isMulti = targets.length > 1;
        let doneCount = 0;

        for (const binding of targets) {
            if (stopped) {
                break;
            }
            if (running) {
                running.doneCount = doneCount;
                running.currentTail = String(binding.phone).slice(-4);
                running.note = '正在处理尾号 ' + String(binding.phone).slice(-4) + '（打开独立浏览器与出口）';
            }

            // 号间间隔：非第一个号才等
            if (doneCount > 0 && isMulti) {
                let gapMin = randInt(AUTO_INTERVAL_MIN, AUTO_INTERVAL_MAX);
                if (mode === 'manual') {
                    gapMin = randInt(MANUAL_INTERVAL_MIN, MANUAL_INTERVAL_MAX);
                }
                await waitWithCountdown(gapMin * 60 * 1000, '同渠道风控间隔等待中');
            }

            const id = String(binding.gatewayAccountId);
            let gwAccount = null;
            for (const g of gwAccounts) {
                if (String(g.id) === id) {
                    gwAccount = g;
                    break;
                }
            }

            let result;
            if (!gwAccount) {
                result = {
                    dayKey: todayKey,
                    status: 'failed',
                    statusLabel: '领取失败',
                    credit: null,
                    remaining: null,
                    proxyLabel: '',
                    loginMethod: '',
                    claimState: '',
                    attemptsUsed: 0,
                    finishedAt: nowBjText(),
                    durationMs: 0,
                    message: '网关 raccoon-plugin 中未找到绑定账号，拒绝执行以防错号'
                };
            } else {
                const pol = resolveAccountProxyPolicy(gwAccount, poolItems);
                let password = '';
                    if (secrets.passwords[binding.phone]) {
                        password = String(secrets.passwords[binding.phone]);
                    }
                if (!password) {
                    result = {
                        dayKey: todayKey,
                        status: 'failed',
                        statusLabel: '领取失败',
                        credit: null,
                        remaining: null,
                        proxyLabel: pol.label,
                        loginMethod: '',
                        claimState: '',
                        attemptsUsed: 0,
                        finishedAt: nowBjText(),
                        durationMs: 0,
                        message: '未配置该手机号的登录密码'
                    };
                } else {
                    const usableTypeRef = { type: '' };
                    let currentSession = null;
                    let timerHandle = null;
                    const timeoutPromise = new Promise((resolve) => {
                        timerHandle = setTimeout(() => {
                            if (currentSession) {
                                currentSession.close().catch(() => {});
                            }
                            resolve({
                                dayKey: todayKey,
                                status: 'failed',
                                statusLabel: '领取失败',
                                credit: null,
                                remaining: null,
                                proxyLabel: pol.label,
                                loginMethod: '',
                                claimState: '',
                                attemptsUsed: 0,
                                finishedAt: nowBjText(),
                                durationMs: 10 * 60 * 1000,
                                message: '单号执行超过 10 分钟硬超时，已强制关闭浏览器'
                            });
                        }, 10 * 60 * 1000);
                    });

                    try {
                        result = await Promise.race([
                            runSingleAccountClaim({
                                binding,
                                password,
                                proxyPolicy: pol,
                                deps: {
                                    profilesDir,
                                    debugDir,
                                    yimaToken: secrets.yimaToken,
                                    headless: true,
                                    log,
                                    usableTypeRef,
                                    todayKey,
                                    onSessionReady: (s) => {
                                        currentSession = s;
                                    }
                                }
                            }),
                            timeoutPromise
                        ]);
                    } finally {
                        clearTimeout(timerHandle);
                    }
                }

                // 跑后复核网关 needsRelogin（确认密码登录没有顶掉网关对话登录态）
                try {
                    const afterAccounts = await fetchGatewayAccounts();
                    for (const g of afterAccounts) {
                        if (String(g.id) === id) {
                            const afterNeed = Boolean(g.needsRelogin);
                            result.gatewayNeedsReloginAfter = afterNeed;
                            if (state.accountCache[id]) {
                                state.accountCache[id].gwNeedsRelogin = afterNeed;
                            }
                            if (afterNeed) {
                                result.message += '；注意：跑后网关 needsRelogin=true';
                            }
                        }
                    }
                } catch {
                    // 复核失败不改领取结果
                }
            }

            state.results[id] = result;
            saveState();
            doneCount += 1;
            if (running) {
                running.doneCount = doneCount;
            }
        }

        state.lastRunSummary = nowBjText() + '：完成本轮处理（共 ' + doneCount + ' 个号）';
        saveState();
        running = null;
        log('INFO', state.lastRunSummary);
    }

    /**
     * 异步启动后台任务（先同步占位 running 防并发重入，再启动 Promise，内部 catch 兜底清锁）。
     */
    function launchBackground(runSpec) {
        running = {
            mode: runSpec.mode,
            triggerLabel: runSpec.triggerLabel,
            startedAt: nowBjText(),
            currentTail: '',
            doneCount: 0,
            totalCount: 0,
            note: '正在准备'
        };
        setImmediate(() => {
            executeBatch(runSpec).catch((err) => {
                let msg = String(err);
                if (err && err.message) {
                    msg = String(err.message);
                }
                log('ERROR', '自定义签到批次异常结束：' + msg);
                running = null;
            });
        });
    }

    /**
     * 手动触发领取（立即返回启动结果，执行进度通过 buildStatus().running 轮询查看）。
     */
    function runNow(input = {}) {
        if (running) {
            return { ok: false, reason: 'running', message: '当前已有任务正在执行（' + running.triggerLabel + '），请等它跑完' };
        }
        if (input.tails !== undefined && !Array.isArray(input.tails)) {
            return { ok: false, reason: 'bad_request', message: 'tails 必须是手机号尾号数组' };
        }
        const secrets = loadSecrets();
        if (secrets.bindings.length === 0) {
            return { ok: false, reason: 'bad_request', message: '尚未配置领取账号绑定' };
        }
        const targets = pickBindings(secrets, input.tails);
        if (targets.length === 0) {
            return { ok: false, reason: 'bad_request', message: '指定的尾号不在已绑定账号中' };
        }
        let cleanTails = null;
        if (input.tails) {
            cleanTails = input.tails.map((t) => String(t));
        }
        launchBackground({
            mode: 'manual',
            triggerLabel: resolveManualLabel(cleanTails),
            tails: cleanTails
        });
        return { ok: true, reason: 'started', message: '已开始后台执行，页面会自动刷新进度' };
    }

    /**
     * 手动触发零副作用滑块自检（同样占用运行锁，防止与领取同时跑两个浏览器抢资源）。
     */
    function runSelfTestNow() {
        if (running) {
            return { ok: false, reason: 'running', message: '当前已有任务正在执行（' + running.triggerLabel + '），请等它跑完' };
        }
        const secrets = loadSecrets();
        if (!secrets.yimaToken) {
            return { ok: false, reason: 'bad_request', message: '尚未配置云码打码 token' };
        }
        if (secrets.bindings.length === 0) {
            return { ok: false, reason: 'bad_request', message: '尚未配置账号绑定（自检借用首个绑定账号的出口代理）' };
        }

        running = {
            mode: 'selftest',
            triggerLabel: '滑块链路自检',
            startedAt: nowBjText(),
            currentTail: '',
            doneCount: 0,
            totalCount: 1,
            note: '正在启动浏览器触发滑块（自检绝不提交业务请求）'
        };

        setImmediate(async () => {
            try {
                const gwAccounts = await fetchGatewayAccounts();
                const poolItems = readProxyPoolItems();
                const firstBinding = secrets.bindings[0];
                let gwAccount = null;
                for (const g of gwAccounts) {
                    if (String(g.id) === String(firstBinding.gatewayAccountId)) {
                        gwAccount = g;
                        break;
                    }
                }
                let pol = { available: false, reason: '未找到首个绑定账号的网关代理配置', label: '', proxyConfig: null };
                if (gwAccount) {
                    pol = resolveAccountProxyPolicy(gwAccount, poolItems);
                }
                const res = await runCaptchaSelfTest({
                    profilesDir,
                    debugDir,
                    yimaToken: secrets.yimaToken,
                    headless: true,
                    log,
                    proxyPolicy: pol
                });
                state.selfTest = res;
                saveState();
            } catch (err) {
                let msg = String(err);
                if (err && err.message) {
                    msg = String(err.message);
                }
                state.selfTest = { ok: false, message: '自检异常：' + msg, costScore: null, finishedAt: nowBjText() };
                saveState();
            } finally {
                running = null;
            }
        });

        return { ok: true, reason: 'started', message: '滑块自检已开始，完成后页面自动显示结果' };
    }

    /**
     * 保存配置（严格校验，非法抛错由路由回 400）。
     */
    function saveConfig(patch) {
        const next = normalizeCustomCheckinConfigPatch(patch, state.config);
        state.config = next;
        saveState();
        log('INFO', '自定义签到定时配置已更新：enabled=' + next.enabled + '，主轮=' + next.mainTime + '，补跑=' + next.eveningTime);
        return buildStatus();
    }

    /**
     * 保存密钥（只写不回显）：传了非空 yimaToken / passwordUpdates 才覆盖对应项；返回脱敏状态。
     */
    function saveSecretsInput(input) {
        const secrets = loadSecrets();
        if (input && input.yimaToken !== undefined) {
            const t = String(input.yimaToken).trim();
            if (t) {
                if (t.length < 10) {
                    return { ok: false, message: '云码 token 长度异常（过短）' };
                }
                secrets.yimaToken = t;
            }
        }
        if (input && input.passwords && typeof input.passwords === 'object' && !Array.isArray(input.passwords)) {
            for (const [key, pwd] of Object.entries(input.passwords)) {
                const p = String(pwd).trim();
                if (!p) {
                    continue;
                }
                // 前端传完整手机号或尾号都归一到 bindings 里的完整手机号做键，保证读取端一致命中
                let matchedPhone = '';
                for (const b of secrets.bindings) {
                    const fullPhone = String(b.phone);
                    if (fullPhone === String(key) || fullPhone.slice(-4) === String(key)) {
                        matchedPhone = fullPhone;
                        break;
                    }
                }
                if (!matchedPhone) {
                    return { ok: false, message: '密码对应的手机号尾号（' + String(key) + '）不在已绑定账号中，未保存' };
                }
                secrets.passwords[matchedPhone] = p;
            }
        }
        saveSecrets(secrets);
        log('INFO', '自定义签到密钥已更新（仅回显配置状态，不回明文）');
        return { ok: true, status: buildStatus() };
    }

    /**
     * 定时检查：到点且今天该 slot 未触发过时启动对应自动轮（主轮 / 补跑轮）。
     */
    function tick() {
        if (stopped) {
            return;
        }
        const now = beijingParts(nowFn());
        if (state.fired.date !== now.date) {
            state.fired = { date: now.date, slots: [] };
        }
        if (!state.config.enabled || running) {
            return;
        }
        if (now.hm === state.config.mainTime && !state.fired.slots.includes('main')) {
            state.fired.slots.push('main');
            saveState();
            launchBackground({ mode: 'main', triggerLabel: '定时主轮', tails: null });
            return;
        }
        if (now.hm === state.config.eveningTime && !state.fired.slots.includes('evening')) {
            state.fired.slots.push('evening');
            saveState();
            launchBackground({ mode: 'evening', triggerLabel: '定时补跑轮', tails: null });
        }
    }

    /**
     * 启动定时调度（递归 setTimeout，与项目其它后台模块一致，unref 不阻止进程退出）。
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
                    let tickMsg = String(err);
                    if (err && err.message) {
                        tickMsg = String(err.message);
                    }
                    log('WARN', '定时检查异常（已吞掉不影响主服务）：' + tickMsg);
                }
                loop();
            }, TICK_MS);
            timer.unref();
        };
        loop();
        log('INFO', '自定义签到模块已启动（独立定时器，默认主轮 ' + state.config.mainTime + ' / 补跑 ' + state.config.eveningTime + '）');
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
    }

    return {
        start,
        stop,
        status: buildStatus,
        refreshSnapshot,
        saveConfig,
        saveSecretsInput,
        runNow,
        runSelfTestNow,
        // 导出内部 tick 供单元测试直接驱动时间验证防重
        _tick: tick
    };
}
