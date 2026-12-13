import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from '../../config.js';

/**
 * zcode2api 管理端 HTTP 客户端（只读查询 + 单号组写操作）。
 *
 * 所有对 zcode2api 控制台的 HTTP 都收口在本文件：适配器 / 分组模块只调方法，不拼 URL。
 *
 * 端点：
 * - POST /api/auth/login   body {password} → {token}
 * - GET  /api/accounts     → 账号数组（或 {accounts:[...]}）
 * - GET  /api/groups       → 分组数组（或 {groups:[...]}）
 * - GET  /api/keys         → 密钥数组（或 {keys:[...]}）
 * - POST /api/groups       body {name, role, family_filter, policy, urgent_window_min, enabled}
 * - PATCH /api/accounts/{id} body {group_id, expected_group_id}
 * - POST /api/keys         body {name, group_order, model_whitelist, enabled, ...} → 返回体带 secret
 * - POST /api/keys/{id}/secret → {secret}（老 key 取回明文，可能 key_not_recoverable）
 *
 * 安全红线：管理密码与 key 明文只在内存里用，绝不写日志、不拼进错误信息。
 */

/**
 * 兜底默认值：取自 config.js 的 DEFAULTS.routing.access.zcode2api（全仓唯一一份字面量）。
 * 上层没传 settings（降级启动 / 单测直造客户端）时用它，保证与页面默认值一致。
 */
const ZCODE2API_DEFAULTS = DEFAULTS.routing.access.zcode2api;
const DEFAULT_ADMIN_URL = ZCODE2API_DEFAULTS.adminUrl;
const DEFAULT_PASSWORD_FILE = ZCODE2API_DEFAULTS.adminPasswordFile;
const REQUEST_TIMEOUT_MS = 5000;

/**
 * 取非空字符串；非字符串转成字符串。
 *
 * @param {unknown} value 待转换值
 * @returns {string} 字符串
 */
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
 * 造一个脱敏的 HTTP 错误：只带方法 / 路径 / 状态码与白名单错误码。
 * 请求体与响应体正文一律不带，避免密码 / secret 漏进日志。
 *
 * @param {string} message 错误信息
 * @param {number} [status] HTTP 状态码
 * @param {string} [code] 上游白名单错误码
 * @returns {Error} 错误
 */
function httpError(message, status, code = '') {
    const error = new Error(message);
    if (Number.isFinite(status)) {
        error.status = Number(status);
    }
    if (code) {
        error.code = code;
    }
    return error;
}

/**
 * 展开 ~ 为用户主目录（与 config.js 的 expandHome 同口径，独立实现避免跨模块依赖）。
 *
 * @param {string} input 路径
 * @returns {string} 展开后的路径
 */
function expandHome(input) {
    if (typeof input !== 'string' || input.length === 0) {
        return input;
    }
    if (input === '~' || input.startsWith('~/') || input.startsWith('~\\')) {
        let home = process.env.USERPROFILE;
        if (!home) {
            home = process.env.HOME;
        }
        if (!home) {
            home = '';
        }
        return path.join(home, input.slice(2));
    }
    return input;
}

/**
 * 从响应体里提取可安全展示的错误码：只认短横线 / 下划线组成的 token。
 * 对象、长文本、可能含密钥的 message 一律丢弃。
 *
 * @param {object} data 响应 JSON
 * @returns {string} 错误码；提取不到为空串
 */
function errorCodeOf(data) {
    let raw = '';
    if (typeof data?.error === 'string') {
        raw = data.error;
    } else if (typeof data?.error?.code === 'string') {
        raw = data.error.code;
    } else if (typeof data?.code === 'string') {
        raw = data.code;
    }
    const text = raw.trim();
    if (/^[a-z0-9_.-]{1,64}$/i.test(text)) {
        return text;
    }
    return '';
}

/**
 * 创建 zcode2api 管理端客户端。
 *
 * @param {object} [options]
 * @param {object} [options.settings] zcode2api 接入配置（adminUrl / adminPasswordFile）
 * @param {Function} [options.fetchImpl] fetch 实现（测试注入）
 * @param {Function} [options.logLine] 日志函数（本模块默认不打日志，保留注入位）
 * @param {Function} [options.readFileImpl] 读文件实现（测试注入）
 * @returns {object} 管理端客户端
 */
export function createZcode2apiAdmin({
    settings = {},
    fetchImpl = globalThis.fetch,
    logLine = () => {},
    readFileImpl = fs.readFileSync
} = {}) {
    let adminUrl = textOf(settings.adminUrl);
    if (!adminUrl) {
        adminUrl = DEFAULT_ADMIN_URL;
    }
    adminUrl = adminUrl.replace(/\/+$/, '');

    let passwordFile = textOf(settings.adminPasswordFile);
    if (!passwordFile) {
        passwordFile = DEFAULT_PASSWORD_FILE;
    }
    passwordFile = expandHome(passwordFile);

    /** 管理会话 token：只在内存，不落盘、不进日志 */
    let token = '';

    /**
     * 读管理密码：每次登录现读，文件内容不缓存、不写日志。
     *
     * @returns {string} 管理密码
     */
    function readPassword() {
        let text = '';
        try {
            text = String(readFileImpl(passwordFile, 'utf8'));
        } catch (error) {
            // 错误文案里不带路径：这条 Error 可能被上层带进 HTTP 响应 / 页面，
            // 密码文件路径暴露的是本机目录布局（与 publicAccessOf 只回「配没配」同口径）。
            // 路径只写进日志，排查够用。
            logLine('zcode2api', `管理密码文件读取失败：${passwordFile}（${error?.message || error}）`);
            throw httpError('zcode2api 管理密码文件读取失败（路径见日志）');
        }
        const password = text.replace(/^\uFEFF/, '').trim();
        if (!password) {
            throw httpError('zcode2api 管理密码文件为空');
        }
        return password;
    }

    /**
     * 发一次 HTTP 请求。
     *
     * @param {string} method HTTP 方法
     * @param {string} path 以 /api 开头的路径
     * @param {object} [options]
     * @param {object} [options.body] JSON 请求体
     * @param {string} [options.token] 管理会话 token
     * @returns {Promise<object>} 解析后的响应体（空体按 {}）
     */
    async function request(method, path, { body, token: requestToken } = {}) {
        const url = `${adminUrl}${path}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        const headers = {};
        if (body !== undefined) {
            headers['content-type'] = 'application/json';
        }
        if (requestToken) {
            headers.authorization = `Bearer ${requestToken}`;
        }
        let response = null;
        let data = null;
        try {
            const init = { method, headers, signal: controller.signal };
            if (body !== undefined) {
                init.body = JSON.stringify(body);
            }
            response = await fetchImpl(url, init);
            // 正文读取也要在 5 秒超时内：原来 finally 里立刻 clearTimeout，
            // 上游回了响应头却卡住正文时 response.json() 会无限等，把串行的单号组
            // 同步整轮拖死。把解析放进 try 里，超时由同一个 AbortController 打断。
            try {
                data = await response.json();
            } catch (error) {
                if (controller.signal.aborted) {
                    throw error;
                }
                data = null;
            }
        } catch (error) {
            // 脱敏：不透传底层 message（可能带 URL / 内部细节）
            // 先看 signal 再看 error.name：正文读到一半被 5 秒定时器打断时，
            // 底层抛的不一定是 AbortError（undici 可能抛 TypeError），按 name 判会误报「连接失败」。
            if (controller.signal.aborted || error?.name === 'AbortError') {
                throw httpError(`zcode2api 管理接口 ${method} ${path} 超时（5 秒）`);
            }
            throw httpError(`zcode2api 管理接口 ${method} ${path} 连接失败`);
        } finally {
            clearTimeout(timer);
        }
        if (!response.ok) {
            const code = errorCodeOf(data);
            let message = `zcode2api 管理接口 ${method} ${path} 返回 HTTP ${response.status}`;
            if (code) {
                message = `${message}（${code}）`;
            }
            throw httpError(message, response.status, code);
        }
        if (data === null || data === undefined) {
            return {};
        }
        return data;
    }

    /**
     * 登录：密码换管理会话 token。
     *
     * @returns {Promise<string>} token
     */
    async function login() {
        const password = readPassword();
        const data = await request('POST', '/api/auth/login', { body: { password } });
        const value = textOf(data?.token);
        if (!value) {
            throw httpError('zcode2api 管理登录未返回 token');
        }
        token = value;
        return token;
    }

    /**
     * 带 token 执行；401 时重登一次再试。
     *
     * @param {Function} fn 接收 token 的请求函数
     * @returns {Promise<object>} 响应体
     */
    async function withToken(fn) {
        if (!token) {
            await login();
        }
        try {
            return await fn(token);
        } catch (error) {
            if (error?.status !== 401) {
                throw error;
            }
            token = '';
            await login();
            return fn(token);
        }
    }

    /**
     * 列表响应归一：既接受裸数组，也接受 { accounts } / { groups } / { keys } 包装。
     *
     * @param {object} data 响应体
     * @param {string} key 包装键
     * @returns {object[]} 列表
     */
    function listOf(data, key) {
        if (Array.isArray(data)) {
            return data;
        }
        if (Array.isArray(data?.[key])) {
            return data[key];
        }
        return [];
    }

    /** 列账号（管理端原始形状，snake_case 字段） */
    async function listAccounts() {
        const data = await withToken(current => request('GET', '/api/accounts', { token: current }));
        return listOf(data, 'accounts');
    }

    /** 列分组 */
    async function listGroups() {
        const data = await withToken(current => request('GET', '/api/groups', { token: current }));
        return listOf(data, 'groups');
    }

    /** 列密钥（幂等复用已有单号 key 必须知道 key id） */
    async function listKeys() {
        const data = await withToken(current => request('GET', '/api/keys', { token: current }));
        return listOf(data, 'keys');
    }

    /**
     * 建分组。
     *
     * @param {object} input { name, familyFilter }
     * @returns {Promise<object>} 分组（至少含 id）
     */
    async function createGroup({ name, familyFilter = null } = {}) {
        let familyValue = null;
        if (familyFilter) {
            familyValue = familyFilter;
        }
        const body = {
            name,
            role: 'primary',
            family_filter: familyValue,
            policy: 'balanced',
            urgent_window_min: 180,
            enabled: true
        };
        const data = await withToken(current => request('POST', '/api/groups', { token: current, body }));
        if (data?.group && typeof data.group === 'object') {
            return data.group;
        }
        return data;
    }

    /**
     * 把账号移到指定分组（带 expected_group_id 乐观锁）。
     *
     * @param {string} accountId 账号 id
     * @param {string} groupId 目标分组 id
     * @param {string|null} expectedGroupId 当前分组 id（服务端乐观锁）
     * @returns {Promise<object>} 响应体
     */
    async function updateAccountGroup(accountId, groupId, expectedGroupId = null) {
        const path = `/api/accounts/${encodeURIComponent(accountId)}`;
        const body = {
            group_id: groupId,
            expected_group_id: expectedGroupId
        };
        return withToken(current => request('PATCH', path, { token: current, body }));
    }

    /**
     * 建密钥：返回 id 与首次明文 secret。
     *
     * @param {object} input { name, groupOrder, modelWhitelist, enabled }
     * @returns {Promise<{id: string, secret: string}>} key id 与明文
     */
    async function createKey({ name, groupOrder = [], modelWhitelist = [], enabled = true } = {}) {
        const body = {
            name,
            quota_limit: null,
            group_order: groupOrder,
            default_level: null,
            default_instruction_mode: null,
            model_whitelist: modelWhitelist,
            ip_whitelist: [],
            sticky_minutes: 0,
            enabled
        };
        const data = await withToken(current => request('POST', '/api/keys', { token: current, body }));
        const key = data?.key && typeof data.key === 'object' ? data.key : data;
        return {
            id: textOf(key?.id),
            secret: textOf(data?.secret)
        };
    }

    /**
     * 取密钥明文（老 key 在 Router 重启后回填内存缓存用）。
     *
     * @param {string} keyId 密钥 id
     * @returns {Promise<{secret: string}>} 明文
     */
    async function getKeySecret(keyId) {
        const path = `/api/keys/${encodeURIComponent(keyId)}/secret`;
        const data = await withToken(current => request('POST', path, { token: current }));
        return { secret: textOf(data?.secret) };
    }

    return {
        adminUrl,
        passwordFile,
        login,
        listAccounts,
        listGroups,
        listKeys,
        createGroup,
        updateAccountGroup,
        createKey,
        getKeySecret
    };
}
