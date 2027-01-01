/**
 * 自定义签到：小浣熊单账号每日积分 Agent 领取与零副作用浏览器自检（05-19）。
 *
 * 流程：
 * - 生产浏览器会话（按网关代理出口）负责登录、防串号、读取官方状态与导出临时登录态；
 * - 临时登录态写入 Agent 家目录的 browser-state.json，交给笔记本 ZCode CLI + browser-use 浏览器 MCP
 *   打开小浣熊官网首页，等侧边栏「今日积分待领取」卡片自动出现 → 点卡片里的「领取积分」→ 拖阿里云滑块 → 回读官方状态；
 * - Agent 跑完后由生产浏览器会话再次核对 setting_info 与今日 daily_grant 账单，确认到账才算成功；
 * - 代理号由本地 HTTP CONNECT 中转桥承接，并通过 XHX_AGENT_PROXY_SERVER 注入 Agent 浏览器启动参数，
 *   代理不可用或运行时未带代理补丁一律跳过，绝不回退直连。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
    openBrowserSession,
    ensureSessionLoggedIn,
    fetchDailyClaimState,
    fetchTodayGrantBills,
    resolveCustomBrowsersDir
} from './browserSession.js';
import { startSocksBridge } from './socksBridge.js';

/** Agent 单号正式领取超时（毫秒），可用环境变量覆盖。 */
const DEFAULT_CLAIM_TIMEOUT_MS = 4 * 60 * 1000;
/** Agent 浏览器自检超时（毫秒）。 */
const DEFAULT_SELFTEST_TIMEOUT_MS = 2 * 60 * 1000;
/** 单个输出流最多保留的字符数，防止异常进程撑爆内存。 */
const MAX_OUTPUT_CHARS = 2 * 1024 * 1024;
/** Agent 结果标记行前缀。 */
const AGENT_RESULT_PREFIX = 'XHX_AGENT_RESULT:';
/** Agent 自检标记行前缀。 */
const AGENT_SELFTEST_PREFIX = 'XHX_SELFTEST:';
/** 代理注入补丁在 zcode.cjs 里的识别标记。 */
const RUNTIME_PROXY_PATCH_MARK = 'XHX_AGENT_PROXY_SERVER';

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
 * 把可空数值读成积分整数；读不到返回 null（绝不拿 0 冒充未知）。
 * @param {unknown} v 原始数值
 * @returns {number|null}
 */
function toPointsOrNull(v) {
    if (v === undefined || v === null) {
        return null;
    }
    const n = Number(v);
    if (!Number.isFinite(n)) {
        return null;
    }
    return Math.floor(n);
}

/**
 * 结果对象字段兜底（读不到返回 null）。
 */
function fieldPointsOrNull(v) {
    if (v === undefined) {
        return null;
    }
    return v;
}

/**
 * 单号状态的中文展示文案（供管理台直接显示，写全称不写代码缩写）。
 * @param {string} status 内部状态码
 * @returns {string}
 */
export function claimStatusLabel(status) {
    switch (status) {
        case 'claimed':
            return '领取成功';
        case 'already_claimed':
            return '今日已领';
        case 'not_claimable':
            return '暂不可领';
        case 'skipped_proxy':
            return '代理不可用已跳过';
        case 'failed':
            return '领取失败';
        case 'probed':
            return '已查询状态';
        default:
            return '未知状态';
    }
}

/**
 * 构造统一结果对象（字段白名单，绝不混入 token / 密码）。
 */
function buildResult(fields) {
    return {
        dayKey: fields.dayKey,
        status: fields.status,
        statusLabel: claimStatusLabel(fields.status),
        credit: fieldPointsOrNull(fields.credit),
        remaining: fieldPointsOrNull(fields.remaining),
        proxyLabel: fields.proxyLabel,
        loginMethod: fields.loginMethod,
        claimState: fields.claimState,
        attemptsUsed: fields.attemptsUsed,
        durationMs: fields.durationMs,
        finishedAt: fields.finishedAt,
        message: fields.message
    };
}

/**
 * 组装当前时间与耗时字段。
 */
function finishMeta(dayKey, startMs) {
    const now = Date.now();
    const dayText = new Date(now + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    return {
        dayKey,
        finishedAt: dayText + '（北京时间）',
        durationMs: Math.max(0, now - startMs)
    };
}

/**
 * 按状态与账单旁证确认今日是否已到账。
 */
async function confirmGrantedToday(session, token, todayKey) {
    const state = await fetchDailyClaimState(session, token);
    const bills = await fetchTodayGrantBills(session, token, todayKey);
    if (state.ok && state.status === 'claimed') {
        let credit = null;
        if (bills.ok && bills.hasDailyGrant) {
            credit = bills.dailyGrantPoints;
        }
        return { confirmed: true, credit, stateStatus: state.status };
    }
    if (bills.ok && bills.hasDailyGrant) {
        return { confirmed: true, credit: bills.dailyGrantPoints, stateStatus: state.status };
    }
    return { confirmed: false, credit: null, stateStatus: state.status };
}

/**
 * 在指定目录下查找自定义签到专用的 Chromium 可执行文件。
 * @param {string} browsersDir playwright 浏览器根目录
 * @returns {string} 可执行文件绝对路径；找不到返回空串
 */
export function findBundledChromium(browsersDir) {
    const envExe = process.env.XHX_AGENT_CHROMIUM_EXE;
    if (envExe) {
        return String(envExe);
    }
    let entries = [];
    try {
        entries = fs.readdirSync(browsersDir, { withFileTypes: true });
    } catch {
        return '';
    }
    const candidates = [];
    for (const ent of entries) {
        if (!ent.isDirectory()) {
            continue;
        }
        if (!ent.name.startsWith('chromium-')) {
            continue;
        }
        candidates.push(ent.name);
    }
    candidates.sort().reverse();
    for (const name of candidates) {
        const win64 = path.join(browsersDir, name, 'chrome-win64', 'chrome.exe');
        if (fs.existsSync(win64)) {
            return win64;
        }
        const win32 = path.join(browsersDir, name, 'chrome-win', 'chrome.exe');
        if (fs.existsSync(win32)) {
            return win32;
        }
    }
    return '';
}

/**
 * 解析 Agent 运行环境（ZCode CLI 运行时副本 + 独立家目录 + 专用 Chromium）。
 * @param {string} agentRoot 自定义签到 Agent 根目录
 * @param {string} dataDir Router 数据目录
 * @returns {{ ok: boolean, reason: string, homeDir: string, zcodeJs: string, runtimeJs: string, providerConfigFile: string, settingsFile: string, browserStateFile: string, chromiumExe: string }}
 */
export function resolveAgentRuntime(agentRoot, dataDir) {
    let homeDir = path.join(agentRoot, 'home');
    let zcodeJs = path.join(agentRoot, 'zcode-app-cli', 'bin', 'zcode.js');
    const envZcode = process.env.XHX_AGENT_ZCODE_JS;
    if (envZcode) {
        zcodeJs = String(envZcode);
    }
    const runtimeJs = path.join(path.dirname(path.dirname(zcodeJs)), 'vendor', 'zcode.cjs');
    const providerConfigFile = path.join(homeDir, '.zcode', 'v2', 'provider_config.json');
    const settingsFile = path.join(homeDir, '.zcode', 'cli', 'setting.json');
    const browserStateFile = path.join(homeDir, '.zcode', 'cli', 'browser-state.json');
    const browsersDir = resolveCustomBrowsersDir(path.join(dataDir, 'custom-checkin-profiles', '_agent'));
    const chromiumExe = findBundledChromium(browsersDir);

    let reason = '';
    if (!fs.existsSync(zcodeJs)) {
        reason = '未安装自定义签到 Agent 运行时（缺少 ' + zcodeJs + '）';
    } else if (!fs.existsSync(runtimeJs)) {
        reason = '自定义签到 Agent 运行时缺少 vendor/zcode.cjs';
    } else if (!fs.existsSync(providerConfigFile)) {
        reason = '自定义签到 Agent 缺少模型提供方配置（' + providerConfigFile + '）';
    } else if (!fs.existsSync(settingsFile)) {
        reason = '自定义签到 Agent 缺少 CLI 设置（' + settingsFile + '）';
    } else if (!chromiumExe) {
        reason = '未找到自定义签到专用 Chromium（data/custom-checkin-browsers）';
    }
    if (reason) {
        return { ok: false, reason, homeDir, zcodeJs, runtimeJs, providerConfigFile, settingsFile, browserStateFile, chromiumExe };
    }
    return { ok: true, reason: '', homeDir, zcodeJs, runtimeJs, providerConfigFile, settingsFile, browserStateFile, chromiumExe };
}

/**
 * 检查 Agent 运行时是否已带代理注入补丁（只读检查文件内容）。
 * @param {string} runtimeJs vendor/zcode.cjs 路径
 * @returns {boolean}
 */
export function isRuntimeProxyPatched(runtimeJs) {
    try {
        const text = fs.readFileSync(runtimeJs, 'utf8');
        return text.includes(RUNTIME_PROXY_PATCH_MARK);
    } catch {
        return false;
    }
}

/**
 * 构造 Agent 子进程环境：隔离 ZCode 家目录并把模型/设置文件显式指向 Agent 家目录。
 * @param {object} baseEnv 基础环境变量
 * @param {object} opts { homeDir, providerConfigFile, settingsFile, proxyServer }
 * @returns {object}
 */
export function buildAgentRunEnv(baseEnv, opts) {
    const env = { ...baseEnv };
    for (const key of Object.keys(env)) {
        if (key.startsWith('ZCODE_')) {
            delete env[key];
        }
    }
    env.USERPROFILE = opts.homeDir;
    env.HOME = opts.homeDir;
    const parsed = path.parse(opts.homeDir);
    env.HOMEDRIVE = parsed.root.replace(/\\$/, '');
    env.HOMEPATH = opts.homeDir.slice(parsed.root.length - 1);
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = opts.providerConfigFile;
    env.ZCODE_CLI_SETTINGS_FILE = opts.settingsFile;
    if (opts.proxyServer) {
        env.XHX_AGENT_PROXY_SERVER = opts.proxyServer;
    } else {
        delete env.XHX_AGENT_PROXY_SERVER;
    }
    return env;
}

/**
 * 构造单号领取 Agent 的提示词（含可直接在 browser-use MCP 工具里执行的完整脚本）。
 * @returns {string}
 */
export function buildAgentClaimPrompt() {
    return `你是自定义签到领取执行器。只能使用 browser-use 浏览器工具（mcp__node_repl__js），不要读写本地文件、不要运行命令、不要打开其它网站。

请先加载 browser-use:control-browser 技能，然后把下面这段 JavaScript 作为一次 mcp__node_repl__js 的 code 参数原样执行（只执行一次，不要改写成别的步骤）：

\`\`\`js
const browserPluginRoot = process.env.ZCODE_PLUGIN_ROOT ?? process.env.CLAUDE_PLUGIN_ROOT;
if (!browserPluginRoot) {
  nodeRepl.write(JSON.stringify({ outcome: "failed", code: null, message: "Browser plugin root is unavailable" }));
} else try {
  // 整段包进 try/catch：任何异常都在结尾写出结果 JSON（带插件报错原文），不让模型转述
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const browserClientUrl = pathToFileURL(join(browserPluginRoot, "scripts", "browser-client.mjs")).href;
  const { setupBrowserRuntime } = await import(browserClientUrl);
  await setupBrowserRuntime({ globals: globalThis });
  const browser = await agent.browsers.get("cdp");
  const tab = await browser.tabs.new();
  await tab.goto("https://xiaohuanxiong.com/work/home?lang=zh");
  await tab.playwright.waitForLoadState({ state: "domcontentloaded" });
  await tab.playwright.waitForTimeout(5000);

  const readState = async () => await tab.playwright.evaluate(async () => {
    const raw = document.cookie.split("; ").find((c) => c.startsWith("xhx_token="));
    const headers = { Accept: "application/json" };
    if (raw) headers.Authorization = "Bearer " + raw.slice("xhx_token=".length);
    const r = await fetch("/api/web/office/v3/setting_info", { headers, credentials: "include" });
    const j = await r.json();
    const dpc = j && j.data && j.data.daily_point_claim ? j.data.daily_point_claim : null;
    return { code: j ? j.code : null, status: dpc ? dpc.status : "" };
  });

  const st = await readState();
  if (st.status === "claimed") {
    nodeRepl.write(JSON.stringify({ outcome: "already_claimed", code: 0, message: "官方状态已是今日已领取" }));
  } else if (st.status !== "claimable") {
    nodeRepl.write(JSON.stringify({ outcome: "failed", code: null, message: "官方当前状态为 " + st.status + "（非可领取状态）" }));
  } else {
    // 当天可领时，侧边栏会自动显示「今日积分待领取」卡片（section 的 aria-label 是标题），卡片里才是真正的「领取积分」按钮。
    // 绝不点积分数字 .account-card-points：那会打开「设置」弹窗，全屏遮罩会盖住整页、拦截按钮点击。
    // 卡片是异步渲染的，而插件 locator 单次等待上限只有 3 秒，所以手动轮询最多 10 秒。
    const cardButtonSelector = 'section[aria-label="今日积分待领取"] button:not([hidden]):not([aria-label="关闭"])';
    const findClaimButton = async () => {
      const endAt = Date.now() + 10000;
      while (Date.now() < endAt) {
        const candidate = tab.playwright.locator(cardButtonSelector).first();
        const cnt = await candidate.count();
        if (cnt > 0) {
          const visible = await candidate.isVisible();
          if (visible) {
            return candidate;
          }
        }
        await tab.playwright.waitForTimeout(1000);
      }
      return null;
    };
    let claimBtn = await findClaimButton();
    if (!claimBtn) {
      // 卡片当天被关过会写本地标记（office:daily-claim:*）不再自动弹出：清掉标记刷新一次再看
      await tab.playwright.evaluate(() => {
        const keys = [];
        for (let i = 0; i < localStorage.length; i += 1) {
          const key = localStorage.key(i);
          if (key) {
            if (key.indexOf("office:daily-claim:") === 0) {
              keys.push(key);
            }
          }
        }
        for (const key of keys) {
          localStorage.removeItem(key);
        }
      });
      await tab.goto("https://xiaohuanxiong.com/work/home?lang=zh");
      await tab.playwright.waitForLoadState({ state: "domcontentloaded" });
      await tab.playwright.waitForTimeout(5000);
      claimBtn = await findClaimButton();
    }
    if (!claimBtn) {
      nodeRepl.write(JSON.stringify({ outcome: "failed", code: null, message: "侧边栏未出现今日积分待领取卡片（官方状态可领，但卡片 10 秒内未渲染）" }));
    } else {
      // 拦截 /daily-claim 响应，失败时取官方回执文案（刷新后钩子会丢，所以放在点击前最后装）
      await tab.playwright.evaluate(() => {
        if (window.__xhxAgentCapture) return;
        window.__xhxAgentCapture = [];
        const orig = window.fetch;
        window.fetch = async function(...args) {
          const resp = await orig.apply(this, args);
          try {
            const u = String((args[0] && args[0].url) || args[0] || "");
            if (u.includes("/daily-claim")) {
              resp.clone().json().then((j) => window.__xhxAgentCapture.push({ u, status: resp.status, body: j })).catch(() => {});
            }
          } catch (e) {}
          return resp;
        }
      });
      await claimBtn.click();
      let drags = 0;
      let lastError = "";
      let done = false;
      const deadline = Date.now() + 75000;
      while (Date.now() < deadline && drags <= 2 && !done) {
        await tab.playwright.waitForTimeout(800);
        const rect = await tab.playwright.evaluate(() => {
          const s = document.getElementById("aliyunCaptcha-sliding-slider");
          const w = document.getElementById("aliyunCaptcha-sliding-wrapper");
          if (!s || !w) return null;
          const sr = s.getBoundingClientRect();
          const wr = w.getBoundingClientRect();
          if (sr.width <= 0 || sr.height <= 0 || wr.width <= 0) return null;
          if (getComputedStyle(s).display === "none") return null;
          return { sx: sr.x, sy: sr.y, sw: sr.width, sh: sr.height, wx: wr.x, wy: wr.y, ww: wr.width, wh: wr.height };
        });
        if (rect) {
          drags += 1;
          const total = rect.wx + rect.ww - rect.sw - rect.sx;
          const startX = rect.sx + rect.sw * (0.5 + Math.random() * 0.08);
          const startY = rect.sy + rect.sh * (0.5 + Math.random() * 0.08);
          const steps = 45 + Math.floor(Math.random() * 15);
          const path = [{ x: startX, y: startY }];
          for (let i = 1; i <= steps; i += 1) {
            const u = i / steps;
            const e = 0.5 - 0.5 * Math.cos(Math.PI * u);
            path.push({ x: startX + total * e + (Math.random() * 1.6 - 0.8), y: startY + Math.sin(u * Math.PI * 3) * 1.1 + (Math.random() * 1.4 - 0.7) });
          }
          path.push({ x: startX + total, y: startY });
          await tab.cua.drag({ path });
          await tab.playwright.waitForTimeout(5000);
          const s1 = await readState();
          if (s1.status === "claimed") {
            done = true;
          } else {
            const popupText = await tab.playwright.evaluate(() => String((document.getElementById("aliyunCaptcha-window-popup") || {}).innerText || ""));
            const caps = await tab.playwright.evaluate(() => window.__xhxAgentCapture || []);
            if (popupText) lastError = popupText;
            if (caps.length) lastError = JSON.stringify(caps[caps.length - 1]);
            const refresh = tab.playwright.locator("#aliyunCaptcha-sliding-refresh");
            if ((await refresh.count()) > 0) {
              await refresh.click().catch(() => {});
              await tab.playwright.waitForTimeout(1200);
            }
          }
        } else {
          const s2 = await readState();
          if (s2.status === "claimed") {
            done = true;
          } else {
            const body = await tab.playwright.evaluate(() => String(document.body.innerText || ""));
            const m = body.match(/[^\\n]*(验证失败|验证服务暂不可用|领取失败|积分领取处理中)[^\\n]*/);
            if (m) lastError = m[0];
          }
        }
      }
      const finalState = await readState();
      if (done || finalState.status === "claimed") {
        nodeRepl.write(JSON.stringify({ outcome: "claimed", code: 0, drags, message: "官网页面领取成功" }));
      } else {
        const caps = await tab.playwright.evaluate(() => window.__xhxAgentCapture || []);
        let code = null;
        let msg = lastError;
        if (caps.length) {
          const last = caps[caps.length - 1];
          if (last && last.body) {
            if (last.body.code !== undefined && last.body.code !== null) code = Number(last.body.code);
            if (last.body.details) msg = String(last.body.details);
            else if (last.body.message) msg = String(last.body.message);
          }
        }
        if (!msg) msg = "未在限定时间内拿到领取结果";
        nodeRepl.write(JSON.stringify({ outcome: "failed", code, drags, message: msg }));
      }
    }
  }
} catch (e) {
  // 插件报错原文很长，只留关键段：有「intercepts pointer events」就截出是哪个元素挡住了点击
  let text = "";
  if (e && e.message) {
    text = String(e.message);
  } else {
    text = String(e);
  }
  text = text.replace(/\\s+/g, " ");
  const idx = text.indexOf("intercepts pointer events");
  if (idx > 0) {
    text = text.slice(Math.max(0, idx - 220), idx + 24);
  } else {
    text = text.slice(0, 300);
  }
  nodeRepl.write(JSON.stringify({ outcome: "failed", code: null, message: "脚本异常：" + text }));
}
\`\`\`

执行完后，把你拿到的那个 JSON 原样放进最后一行的标记里，格式必须是（不要用代码块包裹）：
XHX_AGENT_RESULT: {"outcome":"claimed|already_claimed|failed","code":0或数字或null,"message":"简短中文结果或失败原因"}

注意：只执行上面代码一次；不要额外点击其它按钮、不要输入密码、不要访问其它网站。`;
}

/**
 * 构造 Agent 浏览器自检提示词（只打开官网首页读标题，不登录、不领取）。
 * @returns {string}
 */
export function buildAgentSelfTestPrompt() {
    return `你是自定义签到 Agent 浏览器自检执行器。只能使用 browser-use 浏览器工具，不要读写本地文件、不要运行命令。

请加载 browser-use:control-browser 技能，然后打开 https://xiaohuanxiong.com/ ，等待页面加载后读取页面标题。不要点击任何按钮、不要登录、不要提交任何请求。

最后一行只输出下面格式的标记（不要用代码块包裹）：
XHX_SELFTEST: {"ok":true,"title":"页面标题"}
如果失败则输出：XHX_SELFTEST: {"ok":false,"message":"失败原因"}`;
}

/**
 * 解析 Agent 命令行 stdout：优先按 `--output-format json` 取 response，解析失败时回退原文。
 * @param {string} stdout 子进程标准输出
 * @returns {{ response: string, raw: string }}
 */
export function parseAgentCliOutput(stdout) {
    let text = String(stdout);
    text = text.replace(/^\uFEFF/, '');
    const raw = text.trim();
    try {
        const j = JSON.parse(raw);
        if (j && typeof j.response === 'string') {
            return { response: j.response, raw };
        }
    } catch {
        // 不是完整 JSON，继续尝试从文本里截取 JSON 对象
    }
    const first = raw.indexOf('{');
    const last = raw.lastIndexOf('}');
    if (first >= 0 && last > first) {
        try {
            const j = JSON.parse(raw.slice(first, last + 1));
            if (j && typeof j.response === 'string') {
                return { response: j.response, raw };
            }
        } catch {
            // 忽略截取解析失败
        }
    }
    return { response: raw, raw };
}

/**
 * 从 Agent 回复文本中提取指定前缀的 JSON 标记（按行取最后一次出现）。
 * @param {string} text Agent 回复文本
 * @param {string} prefix 标记前缀（如 XHX_AGENT_RESULT:）
 * @returns {{ found: boolean, data: object|null, raw: string }}
 */
export function parseAgentMarker(text, prefix) {
    const lines = String(text).split(/\r?\n/);
    let markerLine = '';
    for (const line of lines) {
        const idx = line.indexOf(prefix);
        if (idx >= 0) {
            markerLine = line.slice(idx + prefix.length).trim();
        }
    }
    if (markerLine) {
        try {
            const data = JSON.parse(markerLine);
            if (data && typeof data === 'object') {
                return { found: true, data, raw: markerLine };
            }
        } catch {
            // 标记行不是合法 JSON，继续尝试全文截取
        }
    }
    const directIdx = String(text).lastIndexOf(prefix);
    if (directIdx >= 0) {
        const tail = String(text).slice(directIdx + prefix.length).trim();
        const brace = tail.indexOf('{');
        const lastBrace = tail.lastIndexOf('}');
        if (brace >= 0 && lastBrace > brace) {
            try {
                const data = JSON.parse(tail.slice(brace, lastBrace + 1));
                if (data && typeof data === 'object') {
                    return { found: true, data, raw: tail.slice(brace, lastBrace + 1) };
                }
            } catch {
                // 解析失败按未找到处理
            }
        }
    }
    return { found: false, data: null, raw: markerLine };
}

/**
 * 结束进程树（Windows 用 taskkill /T /F，其它平台杀进程组）。
 * @param {number} pid 子进程 PID
 */
function killProcessTree(pid) {
    if (!pid) {
        return;
    }
    if (process.platform === 'win32') {
        try {
            spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
        } catch {
            // 忽略结束失败
        }
        return;
    }
    try {
        process.kill(-pid, 'SIGKILL');
    } catch {
        try {
            process.kill(pid, 'SIGKILL');
        } catch {
            // 忽略结束失败
        }
    }
}

/**
 * 调起一次 ZCode CLI Agent（无头浏览器模式），返回退出码、是否超时与标准输出/错误。
 * @param {object} args { rt, prompt, proxyServer, timeoutMs }
 * @returns {Promise<{ code: number|null, timedOut: boolean, stdout: string, stderr: string }>}
 */
async function runAgentCli(args) {
    const { rt, prompt, proxyServer, timeoutMs } = args;
    const env = buildAgentRunEnv(process.env, {
        homeDir: rt.homeDir,
        providerConfigFile: rt.providerConfigFile,
        settingsFile: rt.settingsFile,
        proxyServer
    });
    const cliArgs = [
        rt.zcodeJs,
        '-p',
        prompt,
        '--browser-use',
        'headless',
        '--browser-executable',
        rt.chromiumExe,
        '--output-format',
        'json',
        '--no-color'
    ];
    const envModel = process.env.XHX_AGENT_MODEL;
    if (envModel) {
        cliArgs.push('--model', String(envModel));
    }
    return await new Promise((resolve) => {
        let child = null;
        try {
            child = spawn(process.execPath, cliArgs, {
                cwd: rt.homeDir,
                env,
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe']
            });
        } catch (err) {
            let msg = String(err);
            if (err && err.message) {
                msg = String(err.message);
            }
            resolve({ code: null, timedOut: false, stdout: '', stderr: msg, spawnError: true });
            return;
        }
        let stdout = '';
        let stderr = '';
        let settled = false;
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            killProcessTree(child.pid);
        }, timeoutMs);
        child.stdout.on('data', (chunk) => {
            if (stdout.length < MAX_OUTPUT_CHARS) {
                stdout += chunk.toString('utf8');
            }
        });
        child.stderr.on('data', (chunk) => {
            if (stderr.length < MAX_OUTPUT_CHARS) {
                stderr += chunk.toString('utf8');
            }
        });
        child.on('error', (err) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            let msg = String(err);
            if (err && err.message) {
                msg = String(err.message);
            }
            resolve({ code: null, timedOut, stdout, stderr: stderr + '\n' + msg, spawnError: true });
        });
        child.on('close', (code) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve({ code, timedOut, stdout, stderr });
        });
    });
}

/**
 * 写 Agent 临时登录态到 Agent 家目录的默认 browser-state.json，返回路径。
 * @param {object} rt resolveAgentRuntime 结果
 * @param {object} storageState Playwright storageState 对象
 * @returns {string}
 */
function writeAgentBrowserState(rt, storageState) {
    fs.mkdirSync(path.dirname(rt.browserStateFile), { recursive: true });
    fs.writeFileSync(rt.browserStateFile, JSON.stringify(storageState), 'utf8');
    return rt.browserStateFile;
}

/**
 * 删除临时登录态文件。
 * @param {string} file 文件路径
 */
function removeFileQuietly(file) {
    if (!file) {
        return;
    }
    try {
        fs.rmSync(file, { force: true });
    } catch {
        // 忽略删除失败
    }
}

/**
 * 把 Agent 返回的标记结果归一成标准 outcome/code/message。
 * @param {{ found: boolean, data: object|null }} marker parseAgentMarker 结果
 * @param {string} response Agent 回复原文
 * @returns {{ outcome: string, code: number|null, message: string }}
 */
function normalizeAgentOutcome(marker, response) {
    if (!marker.found || !marker.data) {
        let text = String(response).trim().replace(/\s+/g, ' ');
        if (text.length > 300) {
            text = text.slice(0, 300);
        }
        if (!text) {
            text = 'Agent 未返回可识别的结果';
        }
        return { outcome: 'failed', code: null, message: 'Agent 未返回标准结果标记：' + text };
    }
    let outcome = 'failed';
    if (marker.data.outcome === 'claimed') {
        outcome = 'claimed';
    } else if (marker.data.outcome === 'already_claimed') {
        outcome = 'already_claimed';
    }
    let code = null;
    if (marker.data.code !== undefined && marker.data.code !== null) {
        const n = Number(marker.data.code);
        if (Number.isFinite(n)) {
            code = n;
        }
    }
    let message = '';
    if (marker.data.message !== undefined && marker.data.message !== null) {
        message = String(marker.data.message);
    }
    if (!message) {
        message = 'Agent 未提供说明';
    }
    return { outcome, code, message };
}

/**
 * 执行单个账号的自定义领取（Agent 浏览器方案）。
 *
 * @param {object} args { binding, password, proxyPolicy, deps }
 * @returns {Promise<object>} 标准化结果（不含任何 token/密码）
 */
export async function runSingleAccountClaim(args) {
    const { binding, password, proxyPolicy, deps } = args;
    const { profilesDir, dataDir, agentRoot, log, todayKey } = deps;
    const startMs = Date.now();
    const tail = String(binding.phone).slice(-4);
    const tag = '[' + tail + ']';
    const proxyLabel = proxyPolicy.label;

    if (!proxyPolicy.available) {
        log('WARN', tag + ' 代理不可用跳过：' + proxyPolicy.reason);
        return buildResult({
            ...finishMeta(todayKey, startMs),
            status: 'skipped_proxy',
            proxyLabel,
            loginMethod: '',
            claimState: '',
            attemptsUsed: 0,
            message: proxyPolicy.reason
        });
    }

    const rt = resolveAgentRuntime(agentRoot, dataDir);
    if (!rt.ok) {
        log('ERROR', tag + ' ' + rt.reason);
        return buildResult({
            ...finishMeta(todayKey, startMs),
            status: 'failed',
            proxyLabel,
            loginMethod: '',
            claimState: '',
            attemptsUsed: 0,
            message: rt.reason
        });
    }
    let hasProxy = false;
    if (proxyPolicy.proxyConfig && proxyPolicy.proxyConfig.server) {
        hasProxy = true;
    }
    if (hasProxy) {
        if (!isRuntimeProxyPatched(rt.runtimeJs)) {
            const msg = 'Agent 运行时未包含代理注入补丁，拒绝直连已跳过';
            log('WARN', tag + ' ' + msg);
            return buildResult({
                ...finishMeta(todayKey, startMs),
                status: 'skipped_proxy',
                proxyLabel,
                loginMethod: '',
                claimState: '',
                attemptsUsed: 0,
                message: msg
            });
        }
    }

    const userDataDir = path.join(profilesDir, tail);
    let session = null;
    let attemptsUsed = 0;
    let loginMethod = '';
    let stateWritten = false;

    try {
        session = await openBrowserSession({
            userDataDir,
            proxyConfig: proxyPolicy.proxyConfig,
            headless: true,
            log
        });
        if (typeof deps.onSessionReady === 'function') {
            deps.onSessionReady(session);
        }

        const login = await ensureSessionLoggedIn(session, { phone: binding.phone, password });
        const token = login.token;
        loginMethod = login.loginMethod;
        log('INFO', tag + ' 登录成功（' + loginMethod + '），出口=' + proxyLabel);

        const state0 = await fetchDailyClaimState(session, token);
        let claimStateText = state0.status;
        if (!claimStateText) {
            claimStateText = '无字段';
        }

        if (!state0.ok) {
            return buildResult({
                ...finishMeta(todayKey, startMs),
                status: 'failed',
                proxyLabel,
                loginMethod,
                claimState: claimStateText,
                attemptsUsed: 0,
                message: '读取官方领取状态失败（HTTP ' + state0.httpStatus + '）'
            });
        }

        if (state0.status === 'claimed') {
            const bills = await fetchTodayGrantBills(session, token, todayKey);
            let credit = null;
            if (bills.ok && bills.hasDailyGrant) {
                credit = bills.dailyGrantPoints;
            }
            log('INFO', tag + ' 今日已是 claimed，自动跳过防重复领取');
            return buildResult({
                ...finishMeta(todayKey, startMs),
                status: 'already_claimed',
                credit,
                proxyLabel,
                loginMethod,
                claimState: 'claimed',
                attemptsUsed: 0,
                message: '官方状态已是今日已领取，安全跳过'
            });
        }

        if (state0.status !== 'claimable') {
            const confirm = await confirmGrantedToday(session, token, todayKey);
            if (confirm.confirmed) {
                return buildResult({
                    ...finishMeta(todayKey, startMs),
                    status: 'already_claimed',
                    credit: confirm.credit,
                    proxyLabel,
                    loginMethod,
                    claimState: state0.status,
                    attemptsUsed: 0,
                    message: '状态非 claimable，但今日账单已有发放记录'
                });
            }
            return buildResult({
                ...finishMeta(todayKey, startMs),
                status: 'not_claimable',
                proxyLabel,
                loginMethod,
                claimState: claimStateText,
                attemptsUsed: 0,
                message: '官方当前状态为 ' + claimStateText + '（非可领取状态），未发起领取'
            });
        }

        // 导出临时登录态，交给 Agent 浏览器（额外补 office_identity=personal 与官网个人版页面一致）
        await session.context.addCookies([
            { name: 'office_identity', value: 'personal', domain: '.xiaohuanxiong.com', path: '/' }
        ]);
        const storageState = await session.context.storageState();
        writeAgentBrowserState(rt, storageState);
        stateWritten = true;

        // 关掉生产浏览器会话再跑 Agent，避免同账号两个浏览器同时占资源
        await session.close().catch(() => {});
        session = null;
        if (typeof deps.onSessionReady === 'function') {
            deps.onSessionReady(null);
        }

        let bridge = null;
        let proxyServer = '';
        if (hasProxy) {
            bridge = await startSocksBridge(proxyPolicy.proxyConfig);
            proxyServer = bridge.serverUrl;
        }

        let agentRes;
        const timeoutEnv = Number(process.env.XHX_AGENT_TIMEOUT_MS);
        let timeoutMs = DEFAULT_CLAIM_TIMEOUT_MS;
        if (Number.isFinite(timeoutEnv) && timeoutEnv > 0) {
            timeoutMs = Math.floor(timeoutEnv);
        }
        attemptsUsed = 1;
        log('INFO', tag + ' 启动 ZCode Agent 浏览器领取（第 1 轮）');
        try {
            agentRes = await runAgentCli({
                rt,
                prompt: buildAgentClaimPrompt(),
                proxyServer,
                timeoutMs
            });
        } finally {
            removeFileQuietly(rt.browserStateFile);
            stateWritten = false;
            if (bridge) {
                await bridge.close().catch(() => {});
            }
        }

        if (agentRes.timedOut) {
            log('WARN', tag + ' Agent 浏览器领取超时（' + Math.round(timeoutMs / 1000) + ' 秒），已终止进程树');
        }

        const parsed = parseAgentCliOutput(agentRes.stdout);
        const marker = parseAgentMarker(parsed.response, AGENT_RESULT_PREFIX);
        const outcome = normalizeAgentOutcome(marker, parsed.response);
        log('INFO', tag + ' Agent 返回：outcome=' + outcome.outcome + '，code=' + String(outcome.code) + '，' + outcome.message);

        // 重新打开生产会话，按官方状态与账单做最终核对（不信任 Agent 自报成功）
        session = await openBrowserSession({
            userDataDir,
            proxyConfig: proxyPolicy.proxyConfig,
            headless: true,
            log
        });
        if (typeof deps.onSessionReady === 'function') {
            deps.onSessionReady(session);
        }
        const login2 = await ensureSessionLoggedIn(session, { phone: binding.phone, password });
        const confirm = await confirmGrantedToday(session, login2.token, todayKey);
        if (confirm.confirmed) {
            let status = 'claimed';
            let message = 'Agent 浏览器领取成功';
            if (outcome.outcome === 'already_claimed') {
                status = 'already_claimed';
                message = outcome.message;
            }
            log('INFO', tag + ' 跑后核对已到账，积分=' + String(confirm.credit));
            return buildResult({
                ...finishMeta(todayKey, startMs),
                status,
                credit: confirm.credit,
                proxyLabel,
                loginMethod,
                claimState: confirm.stateStatus,
                attemptsUsed,
                message
            });
        }

        let failMessage = outcome.message;
        if (agentRes.timedOut) {
            failMessage = 'Agent 浏览器领取超时（' + Math.round(timeoutMs / 1000) + ' 秒）：' + outcome.message;
        } else if (outcome.outcome === 'claimed') {
            failMessage = 'Agent 声称领取成功，但官方状态与今日账单未确认到账';
        }
        let failedState = 'claimable';
        if (confirm.stateStatus) {
            failedState = confirm.stateStatus;
        }
        return buildResult({
            ...finishMeta(todayKey, startMs),
            status: 'failed',
            proxyLabel,
            loginMethod,
            claimState: failedState,
            attemptsUsed,
            message: failMessage
        });
    } catch (err) {
        let msg = String(err);
        if (err && err.message) {
            msg = String(err.message).split('\n')[0];
        }
        log('ERROR', tag + ' 执行异常终止：' + msg);
        return buildResult({
            ...finishMeta(todayKey, startMs),
            status: 'failed',
            proxyLabel,
            loginMethod,
            claimState: '',
            attemptsUsed,
            message: msg
        });
    } finally {
        if (stateWritten) {
            removeFileQuietly(rt.browserStateFile);
        }
        if (session) {
            await session.close().catch(() => {});
            if (typeof deps.onSessionReady === 'function') {
                deps.onSessionReady(null);
            }
        }
    }
}

/**
 * 零副作用 Agent 浏览器自检：只让 Agent 打开小浣熊官网首页读取标题，不登录、不点领取、不提交业务请求。
 * @param {object} deps { agentRoot, dataDir, log }
 * @returns {Promise<object>}
 */
export async function runAgentSelfTest(deps) {
    const { agentRoot, dataDir, log } = deps;
    const startMs = Date.now();
    const rt = resolveAgentRuntime(agentRoot, dataDir);
    if (!rt.ok) {
        return {
            ok: false,
            message: rt.reason,
            costScore: null,
            scoreAfter: null,
            durationMs: Date.now() - startMs,
            finishedAt: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + '（北京时间）'
        };
    }
    removeFileQuietly(rt.browserStateFile);
    let timeoutMs = DEFAULT_SELFTEST_TIMEOUT_MS;
    const envTimeout = Number(process.env.XHX_AGENT_SELFTEST_TIMEOUT_MS);
    if (Number.isFinite(envTimeout) && envTimeout > 0) {
        timeoutMs = Math.floor(envTimeout);
    }
    log('INFO', '==== 开始 Agent 浏览器自检（零业务副作用）====');
    const agentRes = await runAgentCli({
        rt,
        prompt: buildAgentSelfTestPrompt(),
        proxyServer: '',
        timeoutMs
    });
    const parsed = parseAgentCliOutput(agentRes.stdout);
    const marker = parseAgentMarker(parsed.response, AGENT_SELFTEST_PREFIX);
    let ok = false;
    let message = '';
    if (agentRes.timedOut) {
        message = 'Agent 浏览器自检超时（' + Math.round(timeoutMs / 1000) + ' 秒）';
    } else if (!marker.found || !marker.data) {
        let text = String(parsed.response).trim().replace(/\s+/g, ' ');
        if (text.length > 300) {
            text = text.slice(0, 300);
        }
        if (!text) {
            text = '无输出';
        }
        if (agentRes.stderr) {
            text += ' ｜ stderr：' + String(agentRes.stderr).trim().slice(0, 200);
        }
        message = 'Agent 浏览器自检未返回标准结果：' + text;
    } else if (marker.data.ok === true && marker.data.title) {
        ok = true;
        message = 'Agent 浏览器自检通过：成功打开小浣熊官网首页（标题：' + String(marker.data.title) + '），未登录、未提交任何业务请求';
    } else {
        let reason = '';
        if (marker.data.message !== undefined && marker.data.message !== null) {
            reason = String(marker.data.message);
        }
        if (!reason) {
            reason = '页面标题为空或未返回成功标记';
        }
        message = 'Agent 浏览器自检未通过：' + reason;
    }
    const now = Date.now();
    const dayText = new Date(now + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    log('INFO', message);
    return {
        ok,
        message,
        costScore: null,
        scoreAfter: null,
        durationMs: now - startMs,
        finishedAt: dayText + '（北京时间）'
    };
}
