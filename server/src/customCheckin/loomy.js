/**
 * 自定义签到 · Loomy 每日签到模块。
 *
 * 领取链路：
 * - 网关导出 provider=loomy 的登录态（accessToken 即 Loomy workspace 会话 token）；
 * - 每个号严格按网关里绑定的代理出口请求 Loomy 接口（直连号才直连；代理号节点缺失/停用直接跳过，绝不回退直连）；
 * - 由笔记本本机 Python 脚本完成「查积分汇总 → 签到 → 遇极验 V4 安全验证用 PyPasser 求解 → 提交验证 → 重放签到 → 回读确认」；
 * - 凭证与代理账号密码只经 stdin 交给 Python，不落盘、不进日志、不进接口返回。
 *
 * 定时与状态规则与小浣熊一致：进程内 30 秒一拍、主轮 + 晚场轮、单飞锁、号间串行错峰、
 * 今日已领跳过、重启错过主轮当天补跑；状态落 dataDir/custom-checkin-loomy-state.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    beijingParts,
    hmMinutes,
    normalizeCustomCheckinConfigPatch,
    isNewerVersion
} from './index.js';
import { resolveAccountProxyPolicy, parseProxyPoolItems } from './proxyPolicy.js';

/** 默认定时配置：主轮 09:53、晚场轮 20:53（北京），与小浣熊错开 */
export const DEFAULT_LOOMY_CHECKIN_CONFIG = {
    enabled: true,
    mainTime: '09:53',
    eveningTime: '20:53'
};

/** 定时器检查节拍（毫秒） */
const TICK_MS = 30 * 1000;

/** 自动轮启动随机错峰上限（分钟） */
const AUTO_JITTER_MAX_MIN = 5;

/** 单号领取脚本总超时（毫秒；含极验求解最多两次，留足余量） */
const CLAIM_TIMEOUT_MS = 95 * 1000;

/** 单号只读探测超时（毫秒） */
const PROBE_TIMEOUT_MS = 30 * 1000;

/** 求解器自检超时（毫秒） */
const SELFTEST_TIMEOUT_MS = 15 * 1000;

/** PyPI 上 PyPasser 的版本信息来源（检查求解器是否有新版本） */
const PYPI_PYPASSER_URL = 'https://pypi.org/pypi/pypasser/json';

/** 版本检查成功结果缓存时长（毫秒） */
const VERSION_CHECK_TTL_MS = 6 * 60 * 60 * 1000;

/** 笔记本上项目固定的 Python 解释器（pyenv 3.12.10；可用 LOOMY_PYTHON 环境变量覆盖） */
export const DEFAULT_LOOMY_PYTHON = 'C:\\Users\\ops\\.pyenv\\pyenv-win\\versions\\3.12.10\\python.exe';

/** 随 Router 一起发布的 Python 领取脚本 */
const LOOMY_SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'loomy_claim.py');

/**
 * 可空值转字符串（显式判空，不用 || 兜底）。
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
 * 可空值转数字（NaN 返回 null）。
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
 * 延时指定毫秒。
 * @param {number} ms 毫秒
 */
function sleepMs(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/**
 * Loomy 每日签到状态是否算今天已领（纯函数）。
 * @param {unknown} status Python 脚本/探测返回的状态
 * @returns {boolean}
 */
export function isLoomyClaimedStatus(status) {
    const text = str(status).toLowerCase();
    if (text === 'claimed' || text === 'already_claimed' || text === 'already' || text === 'done') {
        return true;
    }
    return false;
}

/**
 * 探测状态是否可领取（纯函数）。
 * @param {unknown} status 状态
 * @returns {boolean}
 */
export function isLoomyClaimableStatus(status) {
    const text = str(status).toLowerCase();
    if (text === 'available' || text === 'claimable') {
        return true;
    }
    return false;
}

/**
 * 晚场轮是否跳过该号（纯函数）：本侧今天已领成，或最近一次探测显示今天已领取，才跳过。
 * @param {object|null} lastResult 本侧最近一次领取结果
 * @param {string} todayKey 北京今天 YYYY-MM-DD
 * @param {object|null} probeAccount 账号快照里的探测字段
 * @returns {boolean}
 */
export function loomyShouldSkipInEvening(lastResult, todayKey, probeAccount) {
    if (lastResult && lastResult.dayKey === todayKey) {
        if (isLoomyClaimedStatus(lastResult.status)) {
            return true;
        }
    }
    if (probeAccount) {
        if (str(probeAccount.probeBusinessDate) === todayKey && isLoomyClaimedStatus(probeAccount.probeStatus)) {
            return true;
        }
    }
    return false;
}

/**
 * 解析 Python 脚本输出：取最后一行非空文本按 JSON 解析；解析不了返回带错误说明的对象。
 * @param {string} stdout 标准输出
 * @param {string} stderr 标准错误
 * @param {number|null} exitCode 退出码
 * @returns {object}
 */
export function parsePythonResult(stdout, stderr, exitCode) {
    const lines = str(stdout).split(/\r?\n/);
    let last = '';
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
            last = trimmed;
        }
    }
    if (!last) {
        let detail = str(stderr).trim().slice(0, 300);
        if (!detail) {
            detail = '退出码 ' + str(exitCode);
        }
        return { ok: false, error: 'Python 脚本没有输出结果：' + detail };
    }
    try {
        const parsed = JSON.parse(last);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
        return { ok: false, error: 'Python 脚本返回的不是对象' };
    } catch (err) {
        return { ok: false, error: 'Python 脚本输出不是合法 JSON：' + err.message };
    }
}

/**
 * 创建 Loomy 自定义签到模块实例。
 *
 * @param {object} deps 依赖注入（单测用替代实现，不碰网关 / Python / 外网）
 * @param {string} deps.dataDir 数据目录
 * @param {(scope: string, msg: string) => void} deps.logLine 日志函数
 * @param {object} deps.gatewayClient 网关客户端（需有 exportAccounts）
 * @param {Function} [deps.readProxyPoolKv] 只读读取网关 kv.proxyPool 原值
 * @param {Function} [deps.runPython] Python 执行替身（入参 payload，返回解析后的对象）
 * @param {Function} [deps.fetchImpl] fetch 替身（PyPI 版本检查）
 * @param {Function} [deps.nowFn] 时间替身
 * @param {string} [deps.pythonPath] Python 解释器绝对路径覆盖
 */
export function createLoomyCheckin(deps) {
    const { dataDir, logLine, gatewayClient } = deps;

    let nowFn = () => Date.now();
    if (deps.nowFn) {
        nowFn = deps.nowFn;
    }
    let fetchImpl = globalThis.fetch;
    if (deps.fetchImpl) {
        fetchImpl = deps.fetchImpl;
    }
    let readProxyPoolKv = null;
    if (typeof deps.readProxyPoolKv === 'function') {
        readProxyPoolKv = deps.readProxyPoolKv;
    }
    let pythonPathOverride = '';
    if (typeof deps.pythonPath === 'string' && deps.pythonPath.trim()) {
        pythonPathOverride = deps.pythonPath.trim();
    }
    let jitterMaxMin = AUTO_JITTER_MAX_MIN;
    if (typeof deps.jitterMaxMin === 'number' && deps.jitterMaxMin >= 0) {
        jitterMaxMin = deps.jitterMaxMin;
    }
    let interAccountDelayMs = 1800;
    if (typeof deps.interAccountDelayMs === 'number' && deps.interAccountDelayMs >= 0) {
        interAccountDelayMs = deps.interAccountDelayMs;
    }

    const stateFile = path.join(dataDir, 'custom-checkin-loomy-state.json');

    /**
     * 模块日志。
     */
    function log(level, msg) {
        logLine('loomy-checkin', msg);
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
     * 解析使用的 Python 解释器路径：显式依赖 > 环境变量 LOOMY_PYTHON > 笔记本 pyenv 默认路径。
     * 只认绝对路径，不回落系统 PATH 里的未知 Python（遵守运行时版本约束）。
     * @returns {string}
     */
    function resolvePythonPath() {
        if (pythonPathOverride) {
            return pythonPathOverride;
        }
        let envPath = '';
        if (process.env.LOOMY_PYTHON) {
            envPath = String(process.env.LOOMY_PYTHON).trim();
        }
        if (envPath) {
            return envPath;
        }
        return DEFAULT_LOOMY_PYTHON;
    }

    /**
     * 默认 Python 执行器：spawn 本机 Python 脚本，敏感数据只经 stdin 传入。
     * @param {object} payload 传给脚本的 JSON 负载
     * @param {number} timeoutMs 超时毫秒
     * @returns {Promise<object>}
     */
    function defaultRunPython(payload, timeoutMs) {
        return new Promise((resolve) => {
            const pythonPath = resolvePythonPath();
            const args = [LOOMY_SCRIPT_PATH];
            if (payload && payload.mode === 'selftest') {
                args.push('--selftest');
            }
            let child = null;
            try {
                child = spawn(pythonPath, args, {
                    windowsHide: true,
                    stdio: ['pipe', 'pipe', 'pipe'],
                    env: {
                        ...process.env,
                        PYTHONIOENCODING: 'utf-8',
                        PYTHONUTF8: '1'
                    }
                });
            } catch (err) {
                resolve({ ok: false, error: '启动 Python 失败：' + err.message });
                return;
            }
            let stdout = '';
            let stderr = '';
            let finished = false;
            let timedOut = false;
            const finish = (result) => {
                if (finished) {
                    return;
                }
                finished = true;
                clearTimeout(timer);
                resolve(result);
            };
            const timer = setTimeout(() => {
                timedOut = true;
                try {
                    child.kill();
                } catch {
                    // 已退出
                }
                finish({ ok: false, error: 'Python 执行超时（' + Math.round(timeoutMs / 1000) + ' 秒）' });
            }, timeoutMs);
            child.stdout.on('data', (chunk) => {
                stdout += chunk.toString('utf8');
            });
            child.stderr.on('data', (chunk) => {
                stderr += chunk.toString('utf8');
            });
            child.on('error', (err) => {
                finish({ ok: false, error: '启动 Python 失败：' + err.message });
            });
            child.on('close', (code) => {
                if (timedOut) {
                    return;
                }
                finish(parsePythonResult(stdout, stderr, code));
            });
            try {
                child.stdin.write(JSON.stringify(payload));
                child.stdin.end();
            } catch {
                // 进程提前退出时写入会失败，结果由 close / error 给出
            }
        });
    }

    let runPython = defaultRunPython;
    if (typeof deps.runPython === 'function') {
        runPython = deps.runPython;
    }

    /**
     * 读取并补全状态文件到内存（损坏时按默认重建）。
     */
    function loadState() {
        const base = {
            config: { ...DEFAULT_LOOMY_CHECKIN_CONFIG },
            fired: { date: '', slots: [] },
            results: {},
            accounts: [],
            lastRun: null,
            lastRunSummary: '',
            lastSyncAt: '',
            solverCheck: null,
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
                if (j && Array.isArray(j.accounts)) {
                    base.accounts = j.accounts;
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
                if (j && j.solverCheck && typeof j.solverCheck === 'object') {
                    base.solverCheck = j.solverCheck;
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
    let running = null;
    let stopped = false;
    let timer = null;

    /**
     * 原子写非敏感状态文件。
     */
    function saveState() {
        try {
            fs.mkdirSync(dataDir, { recursive: true });
            const tmp = stateFile + '.' + process.pid + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
            fs.renameSync(tmp, stateFile);
        } catch (error) {
            log('WARN', 'Loomy 自定义签到状态落盘失败（不影响执行）：' + error.message);
        }
    }

    /**
     * 读取网关代理池（失败按空池，代理号判不可用，绝不回退直连）。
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
     * 从网关导出收集 Loomy 账号（token 与代理凭据只在内存）。
     * @returns {Promise<{ rows: Array<object>, proxyPoolError: string }>}
     */
    async function collectGatewayAccounts() {
        const exported = await gatewayClient.exportAccounts();
        const poolInfo = loadProxyPoolItems();
        if (poolInfo.error) {
            log('WARN', poolInfo.error);
        }
        const rows = [];
        for (const a of exported) {
            if (!a || typeof a !== 'object') {
                continue;
            }
            let provider = '';
            if (typeof a.provider === 'string') {
                provider = a.provider;
            }
            if (provider !== 'loomy') {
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
            let uid = '';
            if (typeof a.uid === 'string') {
                uid = a.uid.trim();
            }
            let gatewayId = '';
            if (typeof a.id === 'string') {
                gatewayId = a.id.trim();
            }
            if (!gatewayId) {
                gatewayId = uid;
            }
            if (!uid) {
                uid = gatewayId;
            }
            let gwView = {};
            if (a.proxy && typeof a.proxy === 'object') {
                gwView = { proxy: a.proxy };
            }
            const policy = resolveAccountProxyPolicy(gwView, poolInfo.items);
            let proxyPayload = null;
            if (policy.mode === 'pool' && policy.available && policy.proxyConfig) {
                proxyPayload = {
                    protocol: policy.proxyConfig.protocol,
                    host: policy.proxyConfig.host,
                    port: policy.proxyConfig.port,
                    username: policy.proxyConfig.username,
                    password: policy.proxyConfig.password
                };
            }
            rows.push({
                uid,
                gatewayId,
                name,
                token,
                proxyLabel: policy.label,
                proxyAvailable: policy.available === true,
                proxyReason: policy.reason,
                proxyPayload
            });
        }
        return { rows, proxyPoolError: poolInfo.error };
    }

    /**
     * 调 Python 探测一个号（只读 points-summary）。
     * @param {object} row 含 token / proxyPayload
     * @returns {Promise<object>}
     */
    async function probeAccount(row) {
        if (row.proxyAvailable !== true) {
            let reason = str(row.proxyReason);
            if (!reason) {
                reason = '网关代理绑定不可用';
            }
            return {
                probeStatus: 'blocked',
                probeMessage: '出口不可用，未探测：' + reason,
                probeBusinessDate: '',
                probeAmount: null,
                probePoints: null,
                probeResetsAt: '',
                probeAt: nowBjText()
            };
        }
        let res = null;
        try {
            res = await runPython({
                mode: 'probe',
                token: row.token,
                proxy: row.proxyPayload
            }, PROBE_TIMEOUT_MS);
        } catch (err) {
            res = { ok: false, error: '探测脚本异常：' + err.message };
        }
        const at = nowBjText();
        if (!res || res.ok !== true) {
            let msg = '';
            if (res && res.message) {
                msg = str(res.message);
            } else if (res && res.error) {
                msg = str(res.error);
            }
            if (!msg) {
                msg = '探测失败';
            }
            return {
                probeStatus: 'error',
                probeMessage: msg,
                probeBusinessDate: '',
                probeAmount: null,
                probePoints: null,
                probeResetsAt: '',
                probeAt: at
            };
        }
        return {
            probeStatus: str(res.status),
            probeMessage: str(res.message),
            probeBusinessDate: str(res.businessDate),
            probeAmount: numOrNull(res.amount),
            probePoints: numOrNull(res.points),
            probeResetsAt: str(res.resetsAt),
            probeAt: at
        };
    }

    /**
     * 把最新网关账号元信息与旧探测结果合并后写回 state.accounts（不存 token / 代理凭据）。
     * @param {Array<object>} rows collectGatewayAccounts 的账号行
     */
    function persistAccountsMeta(rows) {
        const oldByUid = new Map();
        for (const item of state.accounts) {
            if (item && item.uid) {
                oldByUid.set(String(item.uid), item);
            }
        }
        const next = [];
        for (const row of rows) {
            let old = {};
            const found = oldByUid.get(row.uid);
            if (found) {
                old = found;
            }
            next.push({
                uid: row.uid,
                gatewayId: row.gatewayId,
                name: row.name,
                proxyLabel: row.proxyLabel,
                proxyAvailable: row.proxyAvailable === true,
                proxyReason: str(row.proxyReason),
                probeStatus: str(old.probeStatus),
                probeMessage: str(old.probeMessage),
                probeBusinessDate: str(old.probeBusinessDate),
                probeAmount: numOrNull(old.probeAmount),
                probePoints: numOrNull(old.probePoints),
                probeResetsAt: str(old.probeResetsAt),
                probeAt: str(old.probeAt)
            });
        }
        state.accounts = next;
    }

    /**
     * 求解器自检（Python 与 PyPasser 版本 / 依赖可用性），结果落状态。
     */
    async function refreshSolverCheck() {
        let res = null;
        try {
            res = await runPython({ mode: 'selftest' }, SELFTEST_TIMEOUT_MS);
        } catch (err) {
            res = { ok: false, error: '自检异常：' + err.message };
        }
        const info = {
            at: nowBjText(),
            atMs: nowFn(),
            ok: false,
            pythonVersion: '',
            pypasserVersion: '',
            pythonPath: resolvePythonPath(),
            error: ''
        };
        if (res && typeof res === 'object') {
            if (res.ok === true) {
                info.ok = true;
            }
            if (res.pythonVersion) {
                info.pythonVersion = str(res.pythonVersion);
            }
            if (res.pypasserVersion) {
                info.pypasserVersion = str(res.pypasserVersion);
            }
            if (res.error) {
                info.error = str(res.error);
            }
        } else {
            info.error = '求解器自检没有返回结果';
        }
        if (info.ok !== true && !info.error) {
            info.error = '求解器自检未通过';
        }
        state.solverCheck = info;
        return info;
    }

    /**
     * 从 PyPI 查 PyPasser 最新版本（失败抛错）。
     * @returns {Promise<string>}
     */
    async function fetchLatestPypasserVersion() {
        const response = await fetchImpl(PYPI_PYPASSER_URL, {
            headers: { 'Accept': 'application/json', 'User-Agent': 'agent2api-router' },
            signal: AbortSignal.timeout(12 * 1000)
        });
        if (!response.ok) {
            throw new Error('PyPI HTTP ' + response.status);
        }
        const payload = await response.json();
        let latest = '';
        if (payload && payload.info && typeof payload.info.version === 'string') {
            latest = payload.info.version.trim();
        }
        if (!latest) {
            throw new Error('PyPI 没有返回 pypasser 版本号');
        }
        return latest;
    }

    /**
     * 刷新求解器版本检查：当前安装版本（来自 selftest）+ PyPI 最新版本。
     * 任一侧失败保留上次成功结果，不硬说「已是最新」。
     */
    async function refreshVersionCheck() {
        let prev = {};
        if (state.versionCheck && typeof state.versionCheck === 'object') {
            prev = state.versionCheck;
        }
        let solver = state.solverCheck;
        if (!solver || typeof solver !== 'object' || !solver.pypasserVersion) {
            solver = await refreshSolverCheck();
        }
        const next = {
            package: 'PyPasser',
            at: nowBjText(),
            atMs: nowFn(),
            lastSuccessAt: '',
            currentVersion: '',
            latestVersion: '',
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
        if (prev.updateAvailable === true) {
            next.updateAvailable = true;
        }
        let currentFresh = false;
        let latestFresh = false;
        if (solver && solver.pypasserVersion) {
            next.currentVersion = str(solver.pypasserVersion);
            currentFresh = true;
        } else {
            next.error = '尚未读到已安装的 PyPasser 版本';
        }
        try {
            const latest = await fetchLatestPypasserVersion();
            next.latestVersion = latest;
            latestFresh = true;
        } catch (err) {
            if (next.error) {
                next.error += '；查 PyPI 最新版失败：' + err.message;
            } else {
                next.error = '查 PyPI 最新版失败：' + err.message;
            }
        }
        if (currentFresh && latestFresh) {
            next.updateAvailable = isNewerVersion(next.currentVersion, next.latestVersion);
            next.ok = true;
            next.lastSuccessAt = nowBjText();
        }
        state.versionCheck = next;
        saveState();
        return next;
    }

    /**
     * 版本检查缓存是否过期。
     * @returns {boolean}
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
     * 单号领取：执行 Python 脚本（内含极验求解与回读确认），返回本侧结果行。
     * @param {object} row collectGatewayAccounts 的账号行
     * @param {string} trigger 触发来源
     * @returns {Promise<object>}
     */
    async function claimOne(row, trigger) {
        const todayKey = beijingParts(nowFn()).date;
        const base = {
            dayKey: todayKey,
            uid: row.uid,
            gatewayName: row.name,
            displayName: row.name,
            status: 'failed',
            stage: '',
            message: '',
            amount: null,
            points: null,
            businessDate: '',
            finishedAt: '',
            trigger
        };
        if (row.proxyAvailable !== true) {
            let reason = str(row.proxyReason);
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
        let res = null;
        try {
            res = await runPython({
                mode: 'claim',
                token: row.token,
                proxy: row.proxyPayload
            }, CLAIM_TIMEOUT_MS);
        } catch (err) {
            return {
                ...base,
                message: '执行领取脚本失败：' + err.message,
                finishedAt: nowBjText()
            };
        }
        if (!res || typeof res !== 'object') {
            return {
                ...base,
                message: '领取脚本没有返回结果',
                finishedAt: nowBjText()
            };
        }
        let status = 'failed';
        const rawStatus = str(res.status);
        if (rawStatus === 'claimed') {
            status = 'claimed';
        } else if (rawStatus === 'already_claimed') {
            status = 'already_claimed';
        } else if (rawStatus === 'skipped') {
            status = 'skipped';
        }
        if (res.ok !== true && status !== 'already_claimed' && status !== 'skipped') {
            status = 'failed';
        }
        let message = str(res.message);
        if (!message) {
            message = str(res.error);
        }
        return {
            ...base,
            status,
            stage: str(res.stage),
            message,
            amount: numOrNull(res.amount),
            points: numOrNull(res.points),
            businessDate: str(res.businessDate),
            finishedAt: nowBjText()
        };
    }

    /**
     * 自动轮启动随机错峰等待（带 running.note 倒计时）。
     * @param {string} trigger 触发来源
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
     * @param {{ mode: string, uids: Array<string>|null, trigger: string }} runSpec 运行规格
     */
    async function executeBatch(runSpec) {
        const { mode, uids, trigger } = runSpec;
        const todayKey = beijingParts(nowFn()).date;
        let collected = null;
        try {
            collected = await collectGatewayAccounts();
        } catch (err) {
            state.lastRunSummary = nowBjText() + '：本轮中止 —— 读网关 Loomy 账号失败：' + err.message;
            saveState();
            log('ERROR', state.lastRunSummary);
            running = null;
            return;
        }
        if (collected.proxyPoolError) {
            log('WARN', collected.proxyPoolError);
        }
        const rows = collected.rows;
        persistAccountsMeta(rows);
        let targets = rows.slice();
        if (mode === 'manual' && Array.isArray(uids) && uids.length > 0) {
            const wanted = new Set(uids.map((u) => String(u)));
            targets = targets.filter((row) => wanted.has(String(row.uid)));
        }
        if (mode === 'evening') {
            const probeByUid = new Map();
            for (const item of state.accounts) {
                if (item && item.uid) {
                    probeByUid.set(String(item.uid), item);
                }
            }
            targets = targets.filter((row) => {
                let probe = null;
                const found = probeByUid.get(String(row.uid));
                if (found) {
                    probe = found;
                }
                return !loomyShouldSkipInEvening(state.results[row.uid], todayKey, probe);
            });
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
        if (mode === 'main' || mode === 'evening') {
            await jitterWait(trigger + '：');
        }
        let done = 0;
        const tally = { claimed: 0, already_claimed: 0, skipped: 0, failed: 0 };
        for (const row of targets) {
            if (stopped) {
                break;
            }
            if (running) {
                running.doneCount = done;
                running.currentUid = row.uid;
                running.currentNickname = row.name;
                running.note = '正在领取 ' + row.name + '（Loomy 每日签到）';
            }
            let result = null;
            try {
                result = await claimOne(row, trigger);
            } catch (err) {
                result = {
                    dayKey: todayKey,
                    uid: row.uid,
                    gatewayName: row.name,
                    displayName: row.name,
                    status: 'failed',
                    stage: '',
                    message: '领取异常：' + err.message,
                    amount: null,
                    points: null,
                    businessDate: '',
                    finishedAt: nowBjText(),
                    trigger
                };
            }
            state.results[row.uid] = result;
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
            if (done < targets.length && interAccountDelayMs > 0) {
                await sleepMs(interAccountDelayMs);
            }
        }
        const summary = '完成：成功 ' + tally.claimed + ' · 今日已领 ' + tally.already_claimed
            + ' · 跳过 ' + tally.skipped + ' · 失败 ' + tally.failed;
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
     * 异步启动后台任务（同步占位防重入）。
     * @param {object} runSpec 运行规格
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
                log('ERROR', 'Loomy 自定义签到批次异常结束：' + err.message);
                running = null;
            });
        });
    }

    /**
     * 计算当前状态快照（只读内存）。
     */
    function buildStatus() {
        const todayKey = beijingParts(nowFn()).date;
        const accounts = [];
        let todayDone = 0;
        for (const a of state.accounts) {
            if (!a || !a.uid) {
                continue;
            }
            const uid = String(a.uid);
            let lastResult = null;
            if (state.results[uid] && typeof state.results[uid] === 'object') {
                lastResult = state.results[uid];
            }
            let proxyLabel = str(a.proxyLabel);
            if (!proxyLabel) {
                proxyLabel = '未同步';
            }
            let proxyReason = str(a.proxyReason);
            if (a.proxyAvailable !== true && !proxyReason) {
                proxyReason = '尚未同步网关出口';
            }
            const row = {
                uid,
                gatewayId: str(a.gatewayId),
                name: str(a.name),
                proxyLabel,
                proxyAvailable: a.proxyAvailable === true,
                proxyReason,
                probeStatus: str(a.probeStatus),
                probeMessage: str(a.probeMessage),
                probeBusinessDate: str(a.probeBusinessDate),
                probeAmount: numOrNull(a.probeAmount),
                probePoints: numOrNull(a.probePoints),
                probeResetsAt: str(a.probeResetsAt),
                probeAt: str(a.probeAt),
                todayDone: false,
                lastResult
            };
            if (lastResult && lastResult.dayKey === todayKey) {
                if (isLoomyClaimedStatus(lastResult.status)) {
                    row.todayDone = true;
                }
            }
            if (row.probeBusinessDate === todayKey) {
                if (isLoomyClaimedStatus(row.probeStatus)) {
                    row.todayDone = true;
                }
            }
            if (row.todayDone) {
                todayDone += 1;
            }
            accounts.push(row);
        }
        let solverCheck = state.solverCheck;
        if (!solverCheck || typeof solverCheck !== 'object') {
            solverCheck = {
                at: '',
                ok: false,
                pythonVersion: '',
                pypasserVersion: '',
                pythonPath: resolvePythonPath(),
                error: '尚未自检'
            };
        }
        let versionCheck = state.versionCheck;
        if (!versionCheck || typeof versionCheck !== 'object') {
            versionCheck = {
                package: 'PyPasser',
                at: '',
                lastSuccessAt: '',
                currentVersion: '',
                latestVersion: '',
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
            solverCheck,
            versionCheck,
            pythonPath: resolvePythonPath(),
            serverTime: nowBjText()
        };
    }

    /**
     * 手动 / 启动刷新：导出网关账号、自检求解器、逐号只读探测积分与签到状态。
     */
    async function refreshSnapshot() {
        try {
            const solver = await refreshSolverCheck();
            const collected = await collectGatewayAccounts();
            if (collected.proxyPoolError) {
                log('WARN', collected.proxyPoolError);
            }
            const accounts = [];
            for (const row of collected.rows) {
                const probe = await probeAccount(row);
                accounts.push({
                    uid: row.uid,
                    gatewayId: row.gatewayId,
                    name: row.name,
                    proxyLabel: row.proxyLabel,
                    proxyAvailable: row.proxyAvailable === true,
                    proxyReason: str(row.proxyReason),
                    probeStatus: probe.probeStatus,
                    probeMessage: probe.probeMessage,
                    probeBusinessDate: probe.probeBusinessDate,
                    probeAmount: probe.probeAmount,
                    probePoints: probe.probePoints,
                    probeResetsAt: probe.probeResetsAt,
                    probeAt: probe.probeAt
                });
            }
            state.accounts = accounts;
            state.lastSyncAt = nowBjText();
            let message = '已刷新 Loomy 账号 ' + accounts.length + ' 个';
            if (collected.proxyPoolError) {
                message += '；' + collected.proxyPoolError;
            }
            if (solver.ok !== true) {
                message += '；求解器自检未通过：' + solver.error;
            }
            saveState();
            log('INFO', '刷新 Loomy 账号：' + message);
            return { ok: true, message, status: buildStatus() };
        } catch (err) {
            log('WARN', '刷新 Loomy 账号失败：' + err.message);
            return { ok: false, message: '刷新 Loomy 账号失败：' + err.message };
        }
    }

    /**
     * 保存定时配置（严格校验，非法抛错由路由回 400）。
     * @param {object} patch 部分字段
     */
    function saveConfig(patch) {
        const next = normalizeCustomCheckinConfigPatch(patch, state.config);
        state.config = next;
        saveState();
        log('INFO', 'Loomy 自定义签到配置已更新：enabled=' + next.enabled + '，主轮=' + next.mainTime + '，晚场=' + next.eveningTime);
        return buildStatus();
    }

    /**
     * 手动触发领取（立即返回，进度用 status().running 轮询）。
     * @param {object} input { uids?: string[] }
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
        launchBackground({ mode: 'manual', trigger, uids });
        return { ok: true, message: '已开始后台执行，页面会自动刷新进度' };
    }

    /**
     * 定时检查：主轮到点全量领，晚场只补今天没领成的；重启补跑规则与小浣熊一致。
     */
    function tick() {
        if (stopped) {
            return;
        }
        const now = beijingParts(nowFn());
        if (state.fired.date !== now.date) {
            state.fired = { date: now.date, slots: [] };
        }
        if (versionCheckStale()) {
            refreshVersionCheck().catch((err) => {
                log('WARN', 'Loomy 求解器版本检查失败（保留上次结果）：' + err.message);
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
        if (mainDue) {
            state.fired.slots.push('main');
            if (eveningDue) {
                state.fired.slots.push('evening');
            }
            saveState();
            launchBackground({ mode: 'main', trigger: '定时主轮', uids: null });
            return;
        }
        state.fired.slots.push('evening');
        saveState();
        launchBackground({ mode: 'evening', trigger: '定时晚场轮', uids: null });
    }

    /**
     * 启动定时调度（递归 setTimeout，unref）；启动 10 秒后后台刷账号快照与求解器版本。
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
                    log('WARN', 'Loomy 定时检查异常（已吞掉不影响主服务）：' + err.message);
                }
                loop();
            }, TICK_MS);
            timer.unref();
        };
        loop();
        setTimeout(async () => {
            try {
                await refreshSnapshot();
            } catch {
                // 刷新失败已记日志
            }
            if (versionCheckStale()) {
                try {
                    await refreshVersionCheck();
                } catch {
                    // 版本检查失败不影响领取
                }
            }
        }, 10 * 1000).unref();
        log('INFO', 'Loomy 自定义签到模块已启动（主轮 ' + state.config.mainTime + ' / 晚场 ' + state.config.eveningTime + '）');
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
        refreshSolverCheck,
        refreshVersionCheck,
        saveConfig,
        runNow,
        _tick: tick,
        _collectGatewayAccounts: collectGatewayAccounts
    };
}
