/**
 * 阿里云验证码 2.0 滑块处理（05-19）：眼睛与手（截图识图 + 模拟真人轨迹拖动）。
 *
 * - 弹窗容器固定为官方 id `#aliyunCaptcha-window-popup`（小浣熊前端源码同款 id）；
 * - 背景图取弹窗内可见且面积最大的 img（或带背景图的大 div），用元素截图传云码：
 *   截图尺寸与屏幕显示尺寸一致，天然规避高清原图（2 倍宽）导致的距离翻倍误差；
 * - 鼠标按住把手向右移动 Δx，拼图块同步移动 Δx，因此移动距离直接取云码返回距离；
 * - 「拖动到最右边」滑块（#aliyunCaptcha-sliding-body / #aliyunCaptcha-sliding-slider）没有背景图，
 *   直接把把手从轨道左端拖到右端，不调用云码；
 * - 结果优先读页面内 `window.__xhxClaimResult`（由页面里 captchaVerifyCallback 写入）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { recognizeYimaSlideDistance } from './yimaClient.js';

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
 * @param {number} min 最小
 * @param {number} max 最大
 */
function randInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * 判断滑块弹窗当前是否可见。
 * @param {object} page Playwright Page
 */
export async function isCaptchaPopupVisible(page) {
    return page.evaluate(() => {
        const el = document.getElementById('aliyunCaptcha-window-popup');
        if (!el) {
            return false;
        }
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') {
            return false;
        }
        return el.getClientRects().length > 0;
    });
}

/**
 * 定位弹窗内的背景图与把手句柄。
 * @param {object} page Playwright Page
 */
export async function locateSliderParts(page) {
    const popup = page.locator('#aliyunCaptcha-window-popup').first();
    const result = {
        bgHandle: null,
        btnHandle: null,
        bgBox: null,
        btnBox: null,
        slideToEnd: false,
        trackBox: null,
        detail: '',
        htmlSnippet: '',
        popupText: ''
    };
    if ((await popup.count()) === 0) {
        result.detail = '滑块弹窗元素不存在';
        return result;
    }

    const html = await popup.innerHTML().catch(() => '');
    result.htmlSnippet = String(html).slice(0, 9000);
    const text = await popup.innerText().catch(() => '');
    result.popupText = String(text).replace(/\s+/g, ' ').slice(0, 120);

    let bgArea = 0;
    const imgs = await popup.locator('img').elementHandles();
    for (const img of imgs) {
        const box = await img.boundingBox();
        if (box && box.width >= 180 && box.height >= 70) {
            const area = box.width * box.height;
            if (area > bgArea) {
                bgArea = area;
                result.bgHandle = img;
            }
        }
    }

    if (!result.bgHandle) {
        const divs = await popup.locator('div').elementHandles();
        for (const d of divs) {
            const box = await d.boundingBox();
            if (box && box.width >= 180 && box.height >= 70) {
                const bgImg = await d.evaluate((el) => window.getComputedStyle(el).backgroundImage).catch(() => '');
                if (bgImg && bgImg !== 'none') {
                    const area = box.width * box.height;
                    if (area > bgArea) {
                        bgArea = area;
                        result.bgHandle = d;
                    }
                }
            }
        }
    }

    const selectors = [
        '#aliyunCaptcha-sliding-btn',
        '#aliyunCaptcha-btn',
        '#aliyunCaptcha-sliding-btn-bg',
        '.aliyunCaptcha-sliding-btn',
        '[class*="sliding-btn"]',
        '[id*="sliding-btn"]'
    ];
    for (const sel of selectors) {
        if (result.btnHandle) {
            break;
        }
        const list = await popup.locator(sel).elementHandles();
        for (const el of list) {
            const b = await el.boundingBox();
            if (b && b.width >= 20 && b.width <= 90 && b.height >= 20 && b.height <= 90) {
                result.btnHandle = el;
                break;
            }
        }
    }

    if (!result.btnHandle) {
        const loose = await popup.locator('[class*="sliding"], [id*="sliding"]').elementHandles();
        for (const el of loose) {
            const b = await el.boundingBox();
            if (b && b.width >= 24 && b.width <= 70 && b.height >= 24 && b.height <= 70) {
                result.btnHandle = el;
                break;
            }
        }
    }

    // 阿里云「拖动到最右边」滑块（SLIDING）：没有背景图，只需把把手 #aliyunCaptcha-sliding-slider
    // 沿轨道 #aliyunCaptcha-sliding-body 从最左拖到最右，不需要云码识图
    const trackList = await popup.locator('#aliyunCaptcha-sliding-body').elementHandles();
    const sliderList = await popup.locator('#aliyunCaptcha-sliding-slider').elementHandles();
    if (trackList.length > 0 && sliderList.length > 0) {
        const trackBox = await trackList[0].boundingBox();
        const sliderBox = await sliderList[0].boundingBox();
        if (trackBox && sliderBox) {
            result.slideToEnd = true;
            result.trackBox = trackBox;
            result.bgHandle = null;
            result.bgBox = null;
            result.btnHandle = sliderList[0];
            result.btnBox = sliderBox;
        }
    }

    if (result.slideToEnd === true) {
        let trackText = '未找到';
        if (result.trackBox) {
            trackText = Math.round(result.trackBox.width) + 'x' + Math.round(result.trackBox.height);
        }
        let handleText = '未找到';
        if (result.btnBox) {
            handleText = Math.round(result.btnBox.width) + 'x' + Math.round(result.btnBox.height);
        }
        result.detail = '拖动到最右滑块（轨道 ' + trackText + '、把手 ' + handleText + '）、弹窗提示「' + result.popupText + '」';
        return result;
    }

    if (result.bgHandle) {
        result.bgBox = await result.bgHandle.boundingBox();
    }
    if (result.btnHandle) {
        result.btnBox = await result.btnHandle.boundingBox();
    }

    let bgText = '未找到';
    if (result.bgBox) {
        bgText = Math.round(result.bgBox.width) + 'x' + Math.round(result.bgBox.height);
    }
    let btnText = '未找到';
    if (result.btnBox) {
        btnText = Math.round(result.btnBox.width) + 'x' + Math.round(result.btnBox.height);
    }
    result.detail = '背景图 ' + bgText + '、把手 ' + btnText + '、弹窗提示「' + result.popupText + '」';
    return result;
}

/**
 * 保存排障现场到 dataDir 下的调试目录（只截验证码弹窗，不截账号昵称手机号；目录只保留最近 20 个文件）。
 * @param {object} page Playwright Page
 * @param {string} debugDir 调试目录绝对路径
 * @param {string} tag 标签
 * @param {string} htmlSnippet HTML 片段
 */
async function saveDebugSnapshot(page, debugDir, tag, htmlSnippet, fullPage) {
    try {
        fs.mkdirSync(debugDir, { recursive: true });
        const stamp = Date.now() + '-' + Math.floor(Math.random() * 1000);
        const popup = page.locator('#aliyunCaptcha-window-popup').first();
        if (!fullPage && (await popup.count()) > 0) {
            await popup.screenshot({ path: path.join(debugDir, tag + '-' + stamp + '.png'), timeout: 5000 }).catch(() => {});
        } else {
            await page.screenshot({ path: path.join(debugDir, tag + '-full-' + stamp + '.png'), fullPage: false, timeout: 8000 }).catch(() => {});
        }
        if (htmlSnippet) {
            fs.writeFileSync(path.join(debugDir, tag + '-' + stamp + '.txt'), String(htmlSnippet), 'utf8');
        }
        const all = fs.readdirSync(debugDir).map((name) => ({
            name,
            mtime: fs.statSync(path.join(debugDir, name)).mtimeMs
        })).sort((a, b) => b.mtime - a.mtime);
        for (const item of all.slice(20)) {
            try {
                fs.unlinkSync(path.join(debugDir, item.name));
            } catch {
                // 忽略清理异常
            }
        }
    } catch {
        // 快照失败不影响主流程
    }
}

/**
 * 模拟真人鼠标轨迹按住把手向右拖动 distance 像素（加速后减速、末端微过冲回落、Y 轴微抖）。
 * @param {object} page Playwright Page
 * @param {number} startX 按下 X
 * @param {number} startY 按下 Y
 * @param {number} distance 位移像素
 */
export async function dragWithHumanTrack(page, startX, startY, distance) {
    await page.mouse.move(startX - randInt(35, 80), startY - randInt(8, 22), { steps: 8 });
    await sleepMs(randInt(90, 180));
    await page.mouse.move(startX + randInt(-2, 2), startY + randInt(-2, 2), { steps: 5 });
    await sleepMs(randInt(120, 240));

    await page.mouse.down();
    await sleepMs(randInt(90, 170));

    const totalSteps = randInt(28, 38);
    const overshoot = randInt(1, 3);
    for (let i = 1; i <= totalSteps; i++) {
        const t = i / totalSteps;
        const ease = 1 - Math.pow(1 - t, 3);
        let offset = distance * ease;
        if (i === totalSteps - 2) {
            offset = distance + overshoot * 0.6;
        } else if (i === totalSteps - 1) {
            offset = distance + overshoot;
        } else if (i === totalSteps) {
            offset = distance;
        }
        const dy = Math.sin(i * 0.8) * 0.9 + (Math.random() - 0.5) * 1.1;
        await page.mouse.move(startX + offset, startY + dy);
        await sleepMs(randInt(11, 26));
    }

    await sleepMs(randInt(160, 340));
    await page.mouse.up();
}

/**
 * 收集弹窗未出现时的现场诊断文本（URL、实例方法、含 captcha/aliyun 的元素与 iframe 列表）。
 * 用于快速判断弹窗是未触发、改名还是挂在 iframe 中。
 */
async function collectPopupMissingDiagnostics(page) {
    const summary = await page.evaluate(() => {
        const out = { url: location.href, instKeys: [], els: [], iframes: [] };
        if (window.__xhxCapInst) {
            const keys = new Set(Object.keys(window.__xhxCapInst));
            let proto = Object.getPrototypeOf(window.__xhxCapInst);
            while (proto && proto !== Object.prototype) {
                for (const k of Object.getOwnPropertyNames(proto)) {
                    keys.add(k);
                }
                proto = Object.getPrototypeOf(proto);
            }
            out.instKeys = Array.from(keys).slice(0, 60);
        }
        const all = document.querySelectorAll('*');
        for (const el of all) {
            const id = el.id || '';
            const cls = typeof el.className === 'string' ? el.className : '';
            if (/captcha|aliyun|nc_/i.test(id) || /captcha|aliyun/i.test(cls)) {
                const r = el.getBoundingClientRect();
                const st = window.getComputedStyle(el);
                if (r.width > 0 || id) {
                    out.els.push(el.tagName + '#' + id + '.' + cls.slice(0, 60) + ' [' + Math.round(r.width) + 'x' + Math.round(r.height) + ' disp=' + st.display + ']');
                }
            }
        }
        out.els = out.els.slice(0, 50);
        for (const f of document.querySelectorAll('iframe')) {
            const r = f.getBoundingClientRect();
            out.iframes.push((f.id || '-') + ' src=' + (f.src || '').slice(0, 120) + ' [' + Math.round(r.width) + 'x' + Math.round(r.height) + ']');
        }
        return out;
    }).catch((e) => ({ error: String(e) }));

    let lines = ['url=' + strField(summary.url)];
    if (Array.isArray(summary.instKeys)) {
        lines.push('instKeys=' + summary.instKeys.join(','));
    }
    if (Array.isArray(summary.els)) {
        lines.push('elements(' + summary.els.length + '):');
        for (const item of summary.els) {
            lines.push('  ' + item);
        }
    }
    if (Array.isArray(summary.iframes)) {
        lines.push('iframes(' + summary.iframes.length + '):');
        for (const item of summary.iframes) {
            lines.push('  ' + item);
        }
    }
    if (summary.error) {
        lines.push('evaluateError=' + summary.error);
    }
    return lines.join('\n');
}

/**
 * 安全字符串转换。
 */
function strField(v) {
    if (v === undefined || v === null) {
        return '';
    }
    return String(v);
}

/**
 * 读取页面内的领取/自检结果变量。
 */
async function readClaimResultInPage(page) {
    return page.evaluate(() => {
        if (window.__xhxClaimResult) {
            return window.__xhxClaimResult;
        }
        return null;
    });
}

/**
 * 在当前已触发的滑块弹窗上循环「截图 → 打码 → 拖动」直到拿到页面结果或超时/超预算。
 * 供正式领取与零副作用滑块自检共用。
 *
 * @param {object} args { page, yimaToken, log, usableTypeRef, budget, debugDir }
 * @returns {Promise<{ body: object|null, status: number, reason: string }>}
 */
export async function solveSliderLoop(args) {
    const { page, yimaToken, log, usableTypeRef, budget, debugDir } = args;
    const deadline = Date.now() + 110000;
    let popupFirstSeenAt = 0;
    const loopStartAt = Date.now();

    let hasDragged = false;
    while (Date.now() < deadline) {
        const early = await readClaimResultInPage(page);
        if (early) {
            return { body: early.body, status: early.httpStatus, reason: '', dragged: hasDragged };
        }

        const visible = await isCaptchaPopupVisible(page);
        if (!visible) {
            if (popupFirstSeenAt > 0) {
                // 曾经弹出来过又消失：走后续回执等待逻辑（常见于拖动成功自动关窗）
                await sleepMs(500);
                continue;
            }
            if (Date.now() - loopStartAt >= 20000) {
                const diagText = await collectPopupMissingDiagnostics(page);
                log('WARN', '20 秒未检测到滑块弹窗可见，已保存现场快照，现场摘要：' + diagText.slice(0, 600));
                await saveDebugSnapshot(page, debugDir, 'popup-not-visible', diagText, true);
                return { body: null, status: 0, reason: '触发后 20 秒内未出现可见滑块弹窗（详见 debug 快照），现场：' + diagText.slice(0, 700) };
            }
            await sleepMs(500);
            continue;
        }
        if (popupFirstSeenAt === 0) {
            popupFirstSeenAt = Date.now();
        }

        let parts = null;
        const partsDeadline = Date.now() + 12000;
        while (Date.now() < partsDeadline) {
            parts = await locateSliderParts(page);
            if (parts.slideToEnd === true && parts.btnHandle) {
                break;
            }
            if (parts.bgHandle && parts.btnHandle) {
                break;
            }
            await sleepMs(800);
        }

        if (!parts || !parts.btnHandle || (parts.slideToEnd !== true && !parts.bgHandle)) {
            let detail = '未知';
            if (parts) {
                detail = parts.detail;
            }
            log('WARN', '滑块背景图或把手未定位到：' + detail);
            let htmlForDebug = '';
            if (parts) {
                htmlForDebug = parts.htmlSnippet;
            }
            await saveDebugSnapshot(page, debugDir, 'no-slider-parts', htmlForDebug);
            return { body: null, status: 0, reason: '滑块弹窗内未定位到背景图或把手：' + detail };
        }

        if (budget.left <= 0) {
            return { body: null, status: 0, reason: '单号本次打码拖动次数已达硬上限，停止以防刷接口' };
        }

        let distance = 0;
        if (parts.slideToEnd === true) {
            // 「拖动到最右边」滑块没有背景图：直接算把手从轨道左端到右端的位移，不消耗云码积分
            distance = parts.trackBox.x + parts.trackBox.width - parts.btnBox.width - parts.btnBox.x;
            if (distance < 1) {
                distance = parts.trackBox.width - parts.btnBox.width;
            }
            budget.left -= 1;
        } else {
            let bgShot;
            try {
                bgShot = await parts.bgHandle.screenshot({ timeout: 8000 });
            } catch {
                log('WARN', '背景图截图失败（弹窗可能正在刷新），稍后重试');
                await sleepMs(1000);
                continue;
            }

            budget.left -= 1;
            let rec;
            try {
                rec = await recognizeYimaSlideDistance({ token: yimaToken, imageBuffer: bgShot, log, usableTypeRef });
            } catch (err) {
                let msg = String(err);
                if (err && err.message) {
                    msg = String(err.message);
                }
                return { body: null, status: 0, reason: '云码识别失败：' + msg };
            }
            distance = rec.distance;
        }

        let btnBox = await parts.btnHandle.boundingBox();
        if (!btnBox) {
            btnBox = parts.btnBox;
        }
        const startX = btnBox.x + btnBox.width / 2;
        const startY = btnBox.y + btnBox.height / 2;
        log('INFO', '已定位滑块（' + parts.detail + '），模拟轨迹拖动 ' + distance + ' px');
        await dragWithHumanTrack(page, startX, startY, distance);
        hasDragged = true;

        const afterDragDeadline = Date.now() + 12000;
        while (Date.now() < afterDragDeadline) {
            const r = await readClaimResultInPage(page);
            if (r) {
                return { body: r.body, status: r.httpStatus, reason: '', dragged: hasDragged };
            }
            const stillVisible = await isCaptchaPopupVisible(page);
            if (!stillVisible) {
                const closeDeadline = Date.now() + 6000;
                while (Date.now() < closeDeadline) {
                    const r2 = await readClaimResultInPage(page);
                    if (r2) {
                        return { body: r2.body, status: r2.httpStatus, reason: '', dragged: hasDragged };
                    }
                    await sleepMs(400);
                }
                const againVisible = await isCaptchaPopupVisible(page);
                if (!againVisible) {
                    return { body: null, status: 0, reason: '滑块后弹窗已关闭但未收到页面回执，交由上层按官方状态/账单复核' };
                }
            }
            await sleepMs(400);
        }

        const stateAfter = await locateSliderParts(page);
        let afterDetail = '';
        let afterHtml = '';
        if (stateAfter) {
            afterDetail = stateAfter.detail;
            afterHtml = stateAfter.htmlSnippet;
        }
        log('WARN', '本次拖动未触发回执（滑块可能未对上已复位），重新识别：' + afterDetail);
        await saveDebugSnapshot(page, debugDir, 'slide-retry', afterHtml);
        await sleepMs(1200);
    }

    return { body: null, status: 0, reason: '滑块处理总超时（110 秒）未拿到回执' };
}
