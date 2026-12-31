/**
 * 自定义签到：小浣熊单账号每日积分领取与零副作用滑块自检流程（05-19）。
 *
 * 官方接口口径（已从网关 raccoon 插件与官网前端核实）：
 * - 状态：GET /api/web/office/v3/setting_info → data.daily_point_claim（enabled / status: claimable|claimed）；
 * - 领取：POST /api/web/points/v2/daily-claim/prepare（body {}）拿 claim_token
 *   → 阿里云验证码 2.0（SceneId=1pkmy0x3, prefix=hk1r5l, region=cn, popup 滑块）拿 captcha_param
 *   → POST /api/web/points/v2/daily-claim（body { claim_token, captcha_param }）；
 * - 返回码处理：1000201 验证码无效（首轮无痕结果被拒时由 SDK 重新初始化升级为滑块，同轮累计 2 次才判失败）；
 *   1000204 已领取（算完成）；1000205 处理中（等 20 秒查状态/账单核对）；1000206 失败 / 1000207 过期
 *   （旧 claim_token 作废，必须重新 prepare）。单号最多 3 轮，滑块识别拖动总次数硬封顶 6 次。
 */
import path from 'node:path';
import {
    openBrowserSession,
    ensureSessionLoggedIn,
    fetchDailyClaimState,
    fetchTodayGrantBills,
    apiInPage,
    maskPhoneText
} from './browserSession.js';
import { solveSliderLoop } from './sliderCaptcha.js';
import { queryYimaScore } from './yimaClient.js';

/** 单号正式领取最大 attempt 轮数 */
const MAX_ATTEMPTS = 3;
/** 单号一次运行滑块识别拖动硬上限 */
const MAX_SLIDE_DRags_PER_RUN = 6;
/** 单轮遇到 1000201（验证码无效）时最多容忍次数：第 1 次升级为滑块，第 2 次落回执结束本轮 */
const MAX_CAPTCHA_INVALID_HITS = 2;
/** 阿里云验证码官方场景参数 */
const CAPTCHA_SCENE_ID = '1pkmy0x3';
const CAPTCHA_PREFIX = 'hk1r5l';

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
 * 区间随机整数。
 */
function randInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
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
 * 单号状态的中文展示文案（供管理台直接显示，写全称不写代码缩写）。
 * @param {string} status 内部状态码
 * @returns {string}
 */
function fieldPointsOrNull(v) {
    if (v === undefined) {
        return null;
    }
    return v;
}

function buildSuccessMessage(credit) {
    if (credit === null) {
        return '官方确认已领取';
    }
    return '领取成功 +' + credit + ' 积分';
}

function buildRetryMessage(code, msg) {
    let suffix = '';
    if (msg) {
        suffix = '，' + msg;
    }
    return '领取未成功（code=' + code + suffix + '），旧 claim_token 作废';
}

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
 * 解析 daily-claim 接口响应并给出下一步动作（纯函数，供单元测试直接覆盖各分支）。
 *
 * @param {number} httpStatus HTTP 状态码
 * @param {object|null} body 接口 JSON 响应体
 * @returns {{ action: string, credit: number|null, remaining: number|null, message: string }}
 */
export function classifyClaimAction(httpStatus, body) {
    if (!body || typeof body !== 'object') {
        return { action: 'retry', credit: null, remaining: null, message: '未收到有效 JSON 回执（HTTP ' + httpStatus + '）' };
    }
    const code = Number(body.code);
    let msg = '';
    if (body.message !== undefined && body.message !== null) {
        msg = String(body.message);
    }

    if (code === 0 && body.data && body.data.status === 'claimed') {
        const credit = toPointsOrNull(body.data.granted_points);
        const remaining = toPointsOrNull(body.data.available_points);
        return {
            action: 'success',
            credit,
            remaining,
            message: buildSuccessMessage(credit)
        };
    }
    if (code === 1000204) {
        return { action: 'already', credit: null, remaining: null, message: '官方返回今日已领取（1000204）' };
    }
    if (code === 1000205) {
        return { action: 'processing', credit: null, remaining: null, message: '官方返回处理中（1000205），等待后核对账单' };
    }
    // 1000206（失败）与 1000207（claim_token 过期）及未知错误码统一走重试（下轮必须重新 prepare）
    return {
        action: 'retry',
        credit: null,
        remaining: null,
        message: buildRetryMessage(code, msg)
    };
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
 * 页面内初始化官方参数一致的阿里云滑块并触发弹窗；回调里提交 daily-claim 并把终态响应写到
 * window.__xhxClaimResult（1000201 且未达上限时不落回执，交给 SDK 重新初始化升级为滑块）。
 */
async function startClaimCaptcha(page, token, claimToken, attemptNo) {
    return page.evaluate(async (arg) => {
        if (window.__xhxCapInst && typeof window.__xhxCapInst.destroyCaptcha === 'function') {
            try {
                window.__xhxCapInst.destroyCaptcha();
            } catch (e) {
                // 销毁旧实例失败忽略
            }
        }
        window.__xhxCapInst = null;
        window.__xhxClaimResult = null;
        window.__xhxReinitPending = false;
        window.__xhxAuthToken = arg.token;
        let captchaInvalidHits = 0;

        if (typeof window.initAliyunCaptcha !== 'function') {
            window.AliyunCaptchaConfig = { region: 'cn', prefix: 'hk1r5l' };
            await new Promise((resolve) => {
                const s = document.createElement('script');
                s.src = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
                s.onload = () => resolve(true);
                s.onerror = () => resolve(false);
                document.head.appendChild(s);
                setTimeout(() => resolve(false), 15000);
            });
        }
        if (typeof window.initAliyunCaptcha !== 'function') {
            return { ok: false, message: '阿里云验证码脚本加载失败' };
        }

        const stamp = Date.now() + '-' + arg.attemptNo;
        const elId = 'xhx-cap-el-' + stamp;
        const btnId = 'xhx-cap-btn-' + stamp;
        const wrap = document.createElement('div');
        wrap.id = elId;
        wrap.style.cssText = 'position:fixed;left:16px;top:16px;width:320px;height:1px;z-index:2147483000;';
        const btn = document.createElement('button');
        btn.id = btnId;
        btn.type = 'button';
        btn.textContent = 'claim';
        btn.style.cssText = 'position:fixed;left:16px;bottom:16px;width:60px;height:30px;z-index:2147483001;opacity:0.01;';
        document.body.appendChild(wrap);
        document.body.appendChild(btn);

        try {
            window.initAliyunCaptcha({
                SceneId: '1pkmy0x3',
                prefix: 'hk1r5l',
                mode: 'popup',
                element: '#' + elId,
                button: '#' + btnId,
                language: 'cn',
                slideStyle: { width: 320, height: 40 },
                getInstance: (inst) => {
                    window.__xhxCapInst = inst;
                },
                captchaVerifyCallback: async (captchaVerifyParam) => {
                    try {
                        const r = await fetch('/api/web/points/v2/daily-claim', {
                            method: 'POST',
                            credentials: 'include',
                            headers: {
                                'Content-Type': 'application/json',
                                Accept: 'application/json',
                                Authorization: 'Bearer ' + window.__xhxAuthToken
                            },
                            body: JSON.stringify({
                                claim_token: arg.claimToken,
                                captcha_param: captchaVerifyParam
                            })
                        });
                        const j = await r.json();
                        let code = NaN;
                        if (j && j.code !== undefined && j.code !== null) {
                            code = Number(j.code);
                        }
                        const claimedOk = Boolean(j && code === 0 && j.data && j.data.status === 'claimed');
                        window.__xhxReinitPending = false;
                        if (code === 1000201) {
                            captchaInvalidHits += 1;
                            if (captchaInvalidHits < arg.maxCaptchaInvalidHits) {
                                // 1000201（captcha_invalid）：无痕验证结果被小浣熊复核拒绝时常见。
                                // 不落最终回执，返回 captchaResult:false 让 SDK 重新初始化（TRACELESS 升级为 SLIDING 滑块），
                                // 滑块由外层云码识图 + 轨迹拖动，拿到新参数后用同一个 claim_token 再次提交
                                window.__xhxReinitPending = true;
                                return { captchaResult: false, bizResult: false };
                            }
                        }
                        window.__xhxClaimResult = { httpStatus: r.status, body: j };
                        if (claimedOk) {
                            return { captchaResult: true, bizResult: true };
                        }
                        if (code === 1000206) {
                            // 1000206 是业务失败（验证码本身已通过），按官方口径回 captchaResult=true
                            return { captchaResult: true, bizResult: false };
                        }
                        return { captchaResult: false, bizResult: false };
                    } catch (e) {
                        window.__xhxClaimResult = {
                            httpStatus: 0,
                            body: { code: -1, message: '提交领取请求异常' }
                        };
                        return { captchaResult: true, bizResult: false };
                    }
                },
                onBizResultCallback: () => {}
            });
        } catch (e) {
            return { ok: false, message: '初始化滑块组件失败' };
        }

        await new Promise((r) => setTimeout(r, 3000));
        btn.click();
        await new Promise((r) => setTimeout(r, 3000));
        const popup = document.getElementById('aliyunCaptcha-window-popup');
        let visible = false;
        if (popup) {
            const st = window.getComputedStyle(popup);
            visible = st.display !== 'none' && st.visibility !== 'hidden' && popup.getClientRects().length > 0;
        }
        // 已拿到最终回执、正在等 SDK 重新初始化（无痕升级滑块）或滑块弹窗已显示时不重复调 show
        if (!window.__xhxClaimResult && !window.__xhxReinitPending && !visible && window.__xhxCapInst && typeof window.__xhxCapInst.show === 'function') {
            try {
                window.__xhxCapInst.show();
            } catch (e) {
                // 交给外层轮询处理
            }
        }
        return { ok: true, message: '' };
    }, { token, claimToken, attemptNo, maxCaptchaInvalidHits: MAX_CAPTCHA_INVALID_HITS });
}

/**
 * 执行单个账号的自定义领取（含防重、代理铁律、尾号核对与返回码分级）。
 *
 * @param {object} args { binding, password, proxyPolicy, deps }
 * @returns {Promise<object>} 标准化结果（不含任何 token/密码）
 */
export async function runSingleAccountClaim(args) {
    const { binding, password, proxyPolicy, deps } = args;
    const { profilesDir, debugDir, yimaToken, headless, log, usableTypeRef, todayKey } = deps;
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

    const userDataDir = path.join(profilesDir, tail);
    let session = null;
    let attemptsUsed = 0;
    const budget = { left: MAX_SLIDE_DRags_PER_RUN };

    try {
        session = await openBrowserSession({
            userDataDir,
            proxyConfig: proxyPolicy.proxyConfig,
            headless,
            log
        });
        if (typeof deps.onSessionReady === 'function') {
            deps.onSessionReady(session);
        }

        const login = await ensureSessionLoggedIn(session, { phone: binding.phone, password });
        let token = login.token;
        const loginMethod = login.loginMethod;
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

        if (!yimaToken) {
            return buildResult({
                ...finishMeta(todayKey, startMs),
                status: 'failed',
                proxyLabel,
                loginMethod,
                claimState: claimStateText,
                attemptsUsed: 0,
                message: '今日可领取，但尚未配置云码打码 token，无法过滑块'
            });
        }

        // ---- 正式领取循环：最多 3 轮，每轮重新 prepare 新 claim_token ----
        let lastMessage = '';
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            attemptsUsed = attempt;
            log('INFO', tag + ' 开始第 ' + attempt + '/' + MAX_ATTEMPTS + ' 轮领取');

            const prep = await apiInPage(session, '/api/web/points/v2/daily-claim/prepare', 'POST', {}, token);
            let prepCode = -1;
            if (prep.json) {
                prepCode = Number(prep.json.code);
            }
            if (prepCode === 1000204) {
                const confirm = await confirmGrantedToday(session, token, todayKey);
                return buildResult({
                    ...finishMeta(todayKey, startMs),
                    status: 'already_claimed',
                    credit: confirm.credit,
                    proxyLabel,
                    loginMethod,
                    claimState: 'claimed',
                    attemptsUsed: attemptsUsed,
                    message: 'prepare 返回今日已领取（1000204）'
                });
            }

            let claimToken = '';
            if (prep.json && prep.json.data && prep.json.data.claim_token) {
                claimToken = String(prep.json.data.claim_token);
            }
            if (prep.status !== 200 || prepCode !== 0 || !claimToken) {
                if (prep.status === 401) {
                    // token 过期：重新走一次登录刷新 cookie 供下一轮使用
                    try {
                        const relogin = await ensureSessionLoggedIn(session, { phone: binding.phone, password });
                        // 更新循环内 token 供下一轮重新 prepare 使用
                        token = relogin.token;
                    } catch (e) {
                        log('WARN', tag + ' token 过期后重新登录失败');
                    }
                }
                let pm = '';
                if (prep.json && prep.json.message) {
                    pm = String(prep.json.message);
                }
                lastMessage = 'prepare 未成功（HTTP ' + prep.status + '，code=' + prepCode + '）：' + pm;
                log('WARN', tag + ' ' + lastMessage);
                await sleepMs(randInt(6000, 12000));
                continue;
            }

            log('INFO', tag + ' prepare 成功拿到本轮 claim_token');
            const capStart = await startClaimCaptcha(session.page, token, claimToken, attempt);
            if (!capStart.ok) {
                lastMessage = capStart.message;
                log('WARN', tag + ' ' + lastMessage);
                await sleepMs(5000);
                continue;
            }

            const solved = await solveSliderLoop({
                page: session.page,
                yimaToken,
                log,
                usableTypeRef,
                budget,
                debugDir
            });

            if (solved.body) {
                const judged = classifyClaimAction(solved.status, solved.body);
                if (judged.action === 'success') {
                    log('INFO', tag + ' 领取成功：本次到账 ' + judged.credit + '，剩余积分 ' + judged.remaining);
                    return buildResult({
                        ...finishMeta(todayKey, startMs),
                        status: 'claimed',
                        credit: judged.credit,
                        remaining: judged.remaining,
                        proxyLabel,
                        loginMethod,
                        claimState: 'claimed',
                        attemptsUsed: attemptsUsed,
                        message: judged.message
                    });
                }
                if (judged.action === 'already') {
                    const confirm = await confirmGrantedToday(session, token, todayKey);
                    return buildResult({
                        ...finishMeta(todayKey, startMs),
                        status: 'already_claimed',
                        credit: confirm.credit,
                        proxyLabel,
                        loginMethod,
                        claimState: 'claimed',
                        attemptsUsed: attemptsUsed,
                        message: judged.message
                    });
                }
                if (judged.action === 'processing') {
                    log('INFO', tag + ' 官方处理中，等待 20 秒后核对状态与账单');
                    await sleepMs(20000);
                    const confirm = await confirmGrantedToday(session, token, todayKey);
                    if (confirm.confirmed) {
                        return buildResult({
                            ...finishMeta(todayKey, startMs),
                            status: 'claimed',
                            credit: confirm.credit,
                            proxyLabel,
                            loginMethod,
                            claimState: confirm.stateStatus,
                            attemptsUsed: attemptsUsed,
                            message: '处理中后核对已到账'
                        });
                    }
                    lastMessage = '官方处理中，20 秒后仍未确认到账';
                    continue;
                }
                lastMessage = judged.message;
                log('WARN', tag + ' 第 ' + attempt + ' 轮未成功：' + lastMessage);
            } else {
                lastMessage = solved.reason;
                log('WARN', tag + ' 第 ' + attempt + ' 轮滑块未拿到回执：' + lastMessage);
                const confirm = await confirmGrantedToday(session, token, todayKey);
                if (confirm.confirmed) {
                    return buildResult({
                        ...finishMeta(todayKey, startMs),
                        status: 'claimed',
                        credit: confirm.credit,
                        proxyLabel,
                        loginMethod,
                        claimState: confirm.stateStatus,
                        attemptsUsed: attemptsUsed,
                        message: '未捕获回执，但官方状态与今日账单核实已到账'
                    });
                }
            }

            if (attempt < MAX_ATTEMPTS) {
                await sleepMs(randInt(8000, 18000));
            }
        }

        return buildResult({
            ...finishMeta(todayKey, startMs),
            status: 'failed',
            proxyLabel,
            loginMethod,
            claimState: 'claimable',
            attemptsUsed: attemptsUsed,
            message: lastMessage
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
            loginMethod: '',
            claimState: '',
            attemptsUsed: attemptsUsed,
            message: msg
        });
    } finally {
        if (session) {
            await session.close().catch(() => {});
        }
    }
}

/**
 * 零副作用滑块自检：用官方同参数弹真实滑块 → 云码识别 → 轨迹拖动 → 拿到 captcha_param 即停。
 * 回调里绝不调用任何小浣熊接口（不领积分、不发短信、不登录），只记录 captcha_param 长度。
 */
export async function runCaptchaSelfTest(deps) {
    const { profilesDir, debugDir, yimaToken, headless, log, proxyPolicy } = deps;
    const startMs = Date.now();
    if (!yimaToken) {
        return { ok: false, message: '请先配置云码打码 token 再自检', costScore: null, scoreAfter: null };
    }
    if (!proxyPolicy.available) {
        return { ok: false, message: '自检出口代理不可用：' + proxyPolicy.reason, costScore: null, scoreAfter: null };
    }

    const scoreBefore = await queryYimaScore(yimaToken);
    log('INFO', '==== 开始滑块链路自检（零业务副作用）====，云码打码前积分=' + scoreBefore);

    // 自检不登录小浣熊，直接用独立自检 profile 目录
    const userDataDir = path.join(profilesDir, '_selftest');
    let session = null;
    let ok = false;
    let message = '';

    try {
        session = await openBrowserSession({
            userDataDir,
            proxyConfig: proxyPolicy.proxyConfig,
            headless,
            log
        });

        // 自检期收集浏览器控制台错误与脚本异常，便于直接判断阿里云组件为什么没弹出
        const browserLogs = [];
        session.page.on('console', (msg) => {
            const t = msg.type();
            if (t === 'error' || t === 'warning') {
                if (browserLogs.length < 25) {
                    browserLogs.push('console.' + t + ': ' + msg.text().slice(0, 180));
                }
            }
        });
        session.page.on('pageerror', (err) => {
            if (browserLogs.length < 25) {
                browserLogs.push('pageerror: ' + String(err && err.message ? err.message : err).slice(0, 180));
            }
        });
        session.page.on('requestfailed', (req) => {
            if (browserLogs.length < 25) {
                let errTextVal = '';
                if (req.failure()) {
                    errTextVal = String(req.failure().errorText);
                }
                browserLogs.push('reqfail: ' + req.url().slice(0, 90) + ' ' + errTextVal);
            }
        });

        const trig = await session.page.evaluate(async () => {
            window.__xhxClaimResult = null;
            window.__xhxReinitPending = false;
            window.__xhxSelfTestTries = 0;
            if (typeof window.initAliyunCaptcha !== 'function') {
                window.AliyunCaptchaConfig = { region: 'cn', prefix: 'hk1r5l' };
                await new Promise((resolve) => {
                    const s = document.createElement('script');
                    s.src = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
                    s.onload = () => resolve(true);
                    s.onerror = () => resolve(false);
                    document.head.appendChild(s);
                    setTimeout(() => resolve(false), 15000);
                });
            }
            if (typeof window.initAliyunCaptcha !== 'function') {
                return { ok: false, message: '阿里云验证码脚本未加载' };
            }

            const elId = 'selftest-el-' + Date.now();
            const btnId = 'selftest-btn-' + Date.now();
            const wrap = document.createElement('div');
            wrap.id = elId;
            wrap.style.cssText = 'position:fixed;left:16px;top:16px;width:320px;height:1px;z-index:2147483000;';
            const btn = document.createElement('button');
            btn.id = btnId;
            btn.type = 'button';
            btn.textContent = 'go';
            document.body.appendChild(wrap);
            document.body.appendChild(btn);

            window.initAliyunCaptcha({
                SceneId: '1pkmy0x3',
                prefix: 'hk1r5l',
                mode: 'popup',
                element: '#' + elId,
                button: '#' + btnId,
                language: 'cn',
                slideStyle: { width: 320, height: 40 },
                getInstance: (inst) => {
                    window.__xhxCapInst = inst;
                },
                captchaVerifyCallback: async (captchaVerifyParam) => {
                    // 自检模式：绝不请求任何业务接口！拿到参数即视为滑块通过
                    window.__xhxSelfTestTries += 1;
                    if (window.__xhxSelfTestTries === 1) {
                        // 首轮多为无痕验证（TRACELESS），不代表云码识图 + 拖动链路可过：
                        // 主动返回失败让 SDK 重新初始化升级为滑块，第二轮回调才记录参数并结束
                        window.__xhxReinitPending = true;
                        return { captchaResult: false, bizResult: false };
                    }
                    window.__xhxReinitPending = false;
                    let len = 0;
                    if (captchaVerifyParam) {
                        len = String(captchaVerifyParam).length;
                    }
                    window.__xhxClaimResult = {
                        httpStatus: 200,
                        body: { code: 0, testOnly: true, captchaParamLength: len }
                    };
                    return { captchaResult: true, bizResult: true };
                },
                onBizResultCallback: () => {}
            });

            await new Promise((r) => setTimeout(r, 3000));
            btn.click();
            await new Promise((r) => setTimeout(r, 3000));
            const p = document.getElementById('aliyunCaptcha-window-popup');
            if (!p && !window.__xhxReinitPending && window.__xhxCapInst && typeof window.__xhxCapInst.show === 'function') {
                try {
                    window.__xhxCapInst.show();
                } catch (e) {
                    // 记录到外层诊断
                }
            }
            await new Promise((r) => setTimeout(r, 1500));
            return { ok: true, message: '' };
        });

        if (!trig.ok) {
            message = trig.message;
        } else {
            log('INFO', '自检滑块已触发（' + trig.message + '），开始识别与拖动');
            const solved = await solveSliderLoop({
                page: session.page,
                yimaToken,
                log,
                usableTypeRef: { type: '' },
                budget: { left: 6 },
                debugDir
            });
            if (solved.body && solved.body.testOnly === true && Number(solved.body.captchaParamLength) > 0 && solved.dragged === true) {
                ok = true;
                message = '滑块自检通过！无痕验证被升级为滑块后，轨迹拖动成功拿到阿里云验证参数（长度 ' + solved.body.captchaParamLength + '），未提交任何业务请求';
            } else if (solved.body && solved.body.testOnly === true && Number(solved.body.captchaParamLength) > 0) {
                ok = false;
                message = '滑块自检未通过：未发生滑块拖动就拿到验证参数（长度 ' + solved.body.captchaParamLength + '），轨迹拖动链路未被验证';
            } else {
                message = '滑块自检未通过：' + solved.reason;
            }
            if (browserLogs.length > 0) {
                message += ' ｜ 浏览器日志：' + browserLogs.slice(0, 10).join(' ； ');
            }
        }
    } catch (err) {
        let selfErrMsg = String(err);
        if (err && err.message) {
            selfErrMsg = String(err.message).split('\n')[0];
        }
        message = '自检异常：' + selfErrMsg;
    } finally {
        if (session) {
            await session.close().catch(() => {});
        }
    }

    const scoreAfter = await queryYimaScore(yimaToken);
    let costScore = null;
    if (scoreBefore !== null && scoreAfter !== null) {
        costScore = Math.round((scoreBefore - scoreAfter) * 100) / 100;
    }
    log('INFO', message + '（本次云码消耗积分=' + costScore + '，剩余=' + scoreAfter + '）');

    const now = Date.now();
    const dayText = new Date(now + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    return {
        ok,
        message,
        costScore,
        scoreBefore,
        scoreAfter,
        durationMs: now - startMs,
        finishedAt: dayText + '（北京时间）'
    };
}
