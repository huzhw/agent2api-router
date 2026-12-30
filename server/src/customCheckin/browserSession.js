/**
 * 自定义签到的小浣熊浏览器会话（05-19）：Playwright 官方 Chromium + playwright-core（可选依赖动态加载）。
 *
 * 关键边界：
 * - playwright-core 放在 server/package.json 的 optionalDependencies，且此处一律动态 import：
 *   即使笔记本尚未安装该依赖，Router 主进程照常启动、对话转发完全不受影响，仅本功能报「依赖未安装」；
 * - 浏览器只用 Playwright 官方 Chromium（channel: 'chromium'），目录固定在 server/data/custom-checkin-browsers：
 *   系统 Edge 在 LocalSystem 服务会话（Session 0）下会触发降权重启保护、原进程以退出码 1002 退出，禁止回退系统 Edge；
 * - 起始页通过 context.route 拦截同源虚拟路径 https://www.xiaohuanxiong.com/__cc_blank 返回纯空白 HTML：
 *   与官网同源（fetch /api/... 自动带 cookie 与出口代理），不加载官网前端脚本、永不路由跳销毁 evaluate 上下文；
 * - 每次登录后强制核对 user_info 的手机号尾号 == 本绑定手机号尾号，不一致立即拒绝后续操作（防串号）；
 * - access / refresh token 仅保存在内存局部变量与浏览器自身 cookie 中，绝不写日志或返回给管理台接口。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { startSocksBridge } from './socksBridge.js';

/** 小浣熊官网源 */
const RACCOON_ORIGIN = 'https://www.xiaohuanxiong.com';

/** 官方登录页密码加密公钥（AES-128-CFB，IV 前置后 base64） */
const PASSWORD_PUBLIC_KEY = 'senseraccoon2023';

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
 * 从异常对象提取可读文案（显式分支）。
 * @param {unknown} err 异常
 * @returns {string}
 */
function errText(err) {
    if (err && err.message) {
        return String(err.message);
    }
    return String(err);
}

/**
 * 可空值转字符串。
 * @param {unknown} v 任意值
 * @returns {string}
 */
function str(v) {
    if (v === undefined || v === null) {
        return '';
    }
    return String(v);
}

/**
 * 动态加载可选依赖 playwright-core（未安装时抛明确错误，绝不影响 Router 启动）。
 */
async function loadPlaywright() {
    try {
        return await import('playwright-core');
    } catch {
        throw new Error('缺少可选依赖 playwright-core：请在 server 目录执行 npm install --omit=dev 安装后再试');
    }
}

/**
 * 解析自定义签到专用 Chromium 安装根目录（纯函数，按优先级显式分支）。
 * 顺序：显式参数 browsersDir → 环境变量 PLAYWRIGHT_BROWSERS_PATH → data/custom-checkin-browsers。
 *
 * @param {string} userDataDir 本账号浏览器配置目录（形如 <dataDir>/custom-checkin-profiles/<tail>）
 * @param {string} [browsersDir] 可选显式浏览器根目录
 * @returns {string} 浏览器根目录绝对路径
 */
export function resolveCustomBrowsersDir(userDataDir, browsersDir) {
    if (browsersDir && String(browsersDir).trim()) {
        return path.resolve(String(browsersDir));
    }
    const envDir = str(process.env.PLAYWRIGHT_BROWSERS_PATH).trim();
    if (envDir && envDir !== '0') {
        return path.resolve(envDir);
    }
    const dataDir = path.resolve(userDataDir, '..', '..');
    return path.join(dataDir, 'custom-checkin-browsers');
}

/**
 * 小浣熊密码登录参数加密（纯函数，与官方 AES-128-CFB 一致）。
 * @param {string} value 手机号数字串或密码
 * @returns {string} base64 密文
 */
export function encryptRaccoonCredential(value) {
    const key = Buffer.from(PASSWORD_PUBLIC_KEY, 'utf8');
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-128-cfb', key, iv);
    const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, encrypted]).toString('base64');
}

/**
 * 去掉 token 的 "Bearer " 前缀。
 * @param {unknown} raw 原始 token
 * @returns {string}
 */
function stripBearer(raw) {
    let s = str(raw).trim();
    if (s.toLowerCase().startsWith('bearer ')) {
        s = s.slice(7).trim();
    }
    return s;
}

/**
 * 手机号脱敏（前 3 后 4）。
 * @param {string} phone 手机号
 * @returns {string}
 */
export function maskPhoneText(phone) {
    const text = str(phone);
    if (text.length >= 11) {
        return text.slice(0, 3) + '****' + text.slice(-4);
    }
    return '***';
}

/**
 * 判断账单 created_at 是否属于北京时间 todayKey（YYYY-MM-DD）。
 * 纯函数，供单元测试直接调用。
 *
 * @param {unknown} createdAt 账单创建时间字段
 * @param {string} todayKey 北京日期 YYYY-MM-DD
 * @returns {boolean}
 */
export function isBillCreatedOnDay(createdAt, todayKey) {
    const text = str(createdAt).trim();
    if (!text) {
        return false;
    }
    if (text.indexOf('Z') !== -1 || /[+-]\d{2}:?\d{2}$/.test(text)) {
        const ms = Date.parse(text);
        if (Number.isFinite(ms)) {
            const bjDay = new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
            return bjDay === todayKey;
        }
    }
    return text.slice(0, 10) === todayKey;
}

/**
 * 解析今日发放账单（纯函数）。
 * 只认 biz_type 为空 / daily_grant / reward_grant 的收入发放行；daily_grant 汇总用于「今日已到账」旁证。
 *
 * @param {object|null} payload 账单接口返回 JSON
 * @param {string} todayKey 北京日期 YYYY-MM-DD
 * @returns {{ ok: boolean, hasDailyGrant: boolean, dailyGrantPoints: number|null, todayGrantPoints: number, todayGrantCount: number }}
 */
export function parseTodayGrantBills(payload, todayKey) {
    const failResult = { ok: false, hasDailyGrant: false, dailyGrantPoints: null, todayGrantPoints: 0, todayGrantCount: 0 };
    if (!payload || payload.code !== 0 || !payload.data || !Array.isArray(payload.data.items)) {
        return failResult;
    }
    let dailyGrantPoints = null;
    let todayGrantPoints = 0;
    let todayGrantCount = 0;
    for (const item of payload.data.items) {
        if (!isBillCreatedOnDay(item.created_at, todayKey)) {
            continue;
        }
        const bizType = str(item.biz_type);
        const isGrant = bizType === '' || bizType === 'daily_grant' || bizType === 'reward_grant';
        if (!isGrant) {
            continue;
        }
        const points = Number(item.points);
        let safePoints = 0;
        if (Number.isFinite(points)) {
            safePoints = Math.floor(points);
        }
        todayGrantPoints += safePoints;
        todayGrantCount += 1;
        if (bizType === 'daily_grant') {
            if (dailyGrantPoints === null) {
                dailyGrantPoints = 0;
            }
            dailyGrantPoints += safePoints;
        }
    }
    return {
        ok: true,
        hasDailyGrant: dailyGrantPoints !== null,
        dailyGrantPoints,
        todayGrantPoints,
        todayGrantCount
    };
}

/**
 * 启动单账号浏览器会话（独立 userDataDir、独立代理或本地中转桥）。
 * @param {object} opts { userDataDir, proxyConfig, headless, log, browsersDir? }
 */
export async function openBrowserSession(opts) {
    const { userDataDir, proxyConfig, headless, log } = opts;
    fs.mkdirSync(userDataDir, { recursive: true });
    const browsersDir = resolveCustomBrowsersDir(userDataDir, opts.browsersDir);
    // 必须在动态 import playwright-core 之前写入环境变量，registry 才会从该目录查找浏览器
    process.env.PLAYWRIGHT_BROWSERS_PATH = browsersDir;
    fs.mkdirSync(browsersDir, { recursive: true });

    const pw = await loadPlaywright();
    const expectedExe = pw.chromium.executablePath();
    if (!fs.existsSync(expectedExe)) {
        throw new Error('未找到自定义签到专用 Chromium（路径 ' + expectedExe + '）：请在 server 目录执行 PLAYWRIGHT_BROWSERS_PATH=' + browsersDir + ' node node_modules/playwright-core/cli.js install chromium');
    }

    const launchOptions = {
        channel: 'chromium',
        headless: Boolean(headless),
        viewport: { width: 1366, height: 900 },
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
        ignoreDefaultArgs: ['--enable-automation'],
        args: [
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-blink-features=AutomationControlled',
            '--disable-features=TranslateUI'
        ]
    };

    let bridge = null;
    if (proxyConfig && proxyConfig.server) {
        const serverText = String(proxyConfig.server);
        if (serverText.startsWith('socks5')) {
            bridge = await startSocksBridge(proxyConfig);
            launchOptions.proxy = { server: bridge.serverUrl };
            if (typeof log === 'function') {
                log('INFO', '已为该号启动本机回环中转桥（浏览器连本机免密端口，桥负责上游 socks5 账密认证，出口不变）');
            }
        } else {
            launchOptions.proxy = proxyConfig;
        }
    }

    let context = null;
    try {
        context = await pw.chromium.launchPersistentContext(userDataDir, launchOptions);
        await context.route(RACCOON_ORIGIN + '/__cc_blank', async (route) => {
            await route.fulfill({
                status: 200,
                contentType: 'text/html; charset=utf-8',
                body: '<!doctype html><html><head><meta charset="utf-8"><title>Raccoon Claim</title></head><body><div id="cc-root"></div></body></html>'
            });
        });
        let page = context.pages()[0];
        if (!page) {
            page = await context.newPage();
        }
        try {
            await page.goto(RACCOON_ORIGIN + '/__cc_blank', { waitUntil: 'domcontentloaded', timeout: 45000 });
        } catch (err) {
            throw new Error('通过该号绑定出口打开小浣熊同源页失败（代理或网络不可达，按规则不回退直连）：' + errText(err).split('\n')[0]);
        }

        return {
            context,
            page,
            bridge,
            closed: false,
            async close() {
                if (!this.closed) {
                    this.closed = true;
                    await this.context.close().catch(() => {});
                    if (this.bridge) {
                        await this.bridge.close().catch(() => {});
                    }
                }
            }
        };
    } catch (err) {
        if (context) {
            await context.close().catch(() => {});
        }
        if (bridge) {
            await bridge.close().catch(() => {});
        }
        throw err;
    }
}

/**
 * 在浏览器页面上下文里调用小浣熊接口（走该号浏览器代理与同源 cookie，带一次抗导航重试）。
 * @returns {Promise<{ status: number, json: object|null }>}
 */
export async function apiInPage(session, apiPath, method, bodyObj, token) {
    let bodyText = null;
    if (bodyObj !== null) {
        bodyText = JSON.stringify(bodyObj);
    }
    const tokenText = str(token);

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            return await session.page.evaluate(async (arg) => {
                const headers = { Accept: 'application/json' };
                if (arg.bodyText !== null) {
                    headers['Content-Type'] = 'application/json';
                }
                if (arg.token) {
                    headers['Authorization'] = 'Bearer ' + arg.token;
                }
                if (arg.apiPath.indexOf('/office/') !== -1) {
                    headers['X-Raccoon-Language'] = 'zh';
                }
                const init = { method: arg.method, headers, credentials: 'include' };
                if (arg.bodyText !== null) {
                    init.body = arg.bodyText;
                }
                try {
                    const r = await fetch(arg.apiPath, init);
                    const text = await r.text();
                    let parsed = null;
                    try {
                        parsed = JSON.parse(text);
                    } catch {
                        parsed = null;
                    }
                    return { status: r.status, json: parsed };
                } catch (e) {
                    let m = String(e);
                    if (e && e.message) {
                        m = String(e.message);
                    }
                    return { status: 0, json: { code: -1, message: m } };
                }
            }, { apiPath, method, bodyText, token: tokenText });
        } catch (err) {
            const msg = errText(err);
            if (msg.indexOf('Execution context was destroyed') !== -1 && attempt < 2) {
                await sleepMs(1500);
                continue;
            }
            return { status: 0, json: { code: -1, message: msg } };
        }
    }
    return { status: 0, json: { code: -1, message: '页面请求重试后仍失败' } };
}

/**
 * 核对 user_info 返回的手机号尾号是否为期望账号。
 * @param {object} resp apiInPage 返回
 * @param {string} expectedPhone 期望手机号
 * @returns {boolean}
 */
function matchesExpectedPhone(resp, expectedPhone) {
    if (!resp || resp.status !== 200 || !resp.json || !resp.json.data) {
        return false;
    }
    const phoneText = str(resp.json.data.phone);
    const digits = phoneText.replace(/\D/g, '');
    const expectedTail = str(expectedPhone).slice(-4);
    if (digits.length >= 4 && digits.slice(-4) === expectedTail) {
        return true;
    }
    return false;
}

/**
 * 用官方密码接口登录并写入官方 cookie。
 */
async function loginByPassword(session, phone, password) {
    const doLogin = async (nationCode) => {
        const encPhone = encryptRaccoonCredential(phone);
        const encPwd = encryptRaccoonCredential(password);
        return apiInPage(session, '/api/iam/v1/auth/login/password/phone', 'POST', {
            nation_code: nationCode,
            phone: encPhone,
            password: encPwd
        }, '');
    };

    let res = await doLogin('+86');
    let msg = '';
    if (res.json && res.json.message) {
        msg = String(res.json.message);
    }
    // 仅「国家码不受支持」这一种错误允许换不带 + 的 86 重试一次；密码错误绝不重试，防锁号
    if (msg.indexOf('nation_code') !== -1 && (msg.toLowerCase().indexOf('unsupported') !== -1 || msg.indexOf('不支持') !== -1)) {
        res = await doLogin('86');
        let secondMsgRaw = null;
        if (res.json) {
            secondMsgRaw = res.json.message;
        }
        msg = str(secondMsgRaw);
    }

    let data = null;
    if (res.json && res.json.data) {
        data = res.json.data;
    }
    let rawAccess = '';
    let rawRefresh = '';
    if (data) {
        rawAccess = data.access_token;
        rawRefresh = data.refresh_token;
    }
    const access = stripBearer(rawAccess);
    const refresh = stripBearer(rawRefresh);

    if (res.status !== 200 || !access) {
        throw new Error('手机号密码登录失败（HTTP ' + res.status + '）：' + msg);
    }

    const expires = Math.floor(Date.now() / 1000) + 30 * 86400;
    const cookies = [
        { name: 'xhx_token', value: access, domain: '.xiaohuanxiong.com', path: '/', expires, sameSite: 'Lax' },
        { name: 'raccoon_token', value: access, domain: '.xiaohuanxiong.com', path: '/', expires, sameSite: 'Lax' },
        { name: 'i18nextLng', value: 'zh', domain: '.xiaohuanxiong.com', path: '/', expires, sameSite: 'Lax' }
    ];
    if (refresh) {
        cookies.push({ name: 'raccoon_refresh_token', value: refresh, domain: '.xiaohuanxiong.com', path: '/', expires, sameSite: 'Lax' });
    }
    await session.context.addCookies(cookies);
    return access;
}

/**
 * 确保会话已登录且手机号尾号核对一致。
 * 优先复用持久化 profile 里的 cookie（减少密码登录频次）；失效才走密码登录。
 * @returns {Promise<{ token: string, loginMethod: string }>}
 */
export async function ensureSessionLoggedIn(session, account) {
    const { phone, password } = account;
    const cookies = await session.context.cookies(RACCOON_ORIGIN);
    let existingToken = '';
    for (const c of cookies) {
        if (c.name === 'xhx_token' && c.value) {
            existingToken = stripBearer(c.value);
        }
    }
    if (existingToken) {
        const info = await apiInPage(session, '/api/web/auth/v1/user_info', 'GET', null, existingToken);
        if (matchesExpectedPhone(info, phone)) {
            return { token: existingToken, loginMethod: '复用浏览器已保存登录态' };
        }
    }

    await session.context.clearCookies();
    const token = await loginByPassword(session, phone, password);
    const info = await apiInPage(session, '/api/web/auth/v1/user_info', 'GET', null, token);
    if (!matchesExpectedPhone(info, phone)) {
        throw new Error('登录后 user_info 手机号尾号与绑定手机号（' + maskPhoneText(phone) + '）不一致，已中止以防串号');
    }
    return { token, loginMethod: '手机号密码登录' };
}

/**
 * 读取 setting_info 中的 daily_point_claim 状态。
 */
export async function fetchDailyClaimState(session, token) {
    const r = await apiInPage(session, '/api/web/office/v3/setting_info', 'GET', null, token);
    if (r.status !== 200 || !r.json || r.json.code !== 0 || !r.json.data) {
        return { ok: false, enabled: false, status: '', httpStatus: r.status };
    }
    const dpc = r.json.data.daily_point_claim;
    if (!dpc || typeof dpc !== 'object') {
        return { ok: true, enabled: false, status: '', httpStatus: r.status };
    }
    return {
        ok: true,
        enabled: dpc.enabled === true,
        status: str(dpc.status),
        httpStatus: r.status
    };
}

/**
 * 查询今天的收入发放账单（v2 bills，与插件同一参数）。
 */
export async function fetchTodayGrantBills(session, token, todayKey) {
    const r = await apiInPage(session, '/api/web/points/v2/bills?type=income&paging.limit=100', 'GET', null, token);
    return parseTodayGrantBills(r.json, todayKey);
}
