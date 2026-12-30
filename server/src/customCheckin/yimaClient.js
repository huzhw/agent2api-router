/**
 * 云码（jfbym）打码平台客户端（05-19 自定义签到专用）。
 *
 * 职责：只负责把「页面上实际显示尺寸的背景图截图」换成像素距离。
 * - 识别类型候选顺序：20226（滑块_AL）→ 22222（单图滑块优化）→ 20110（通用单图滑块）；
 *   平台返回 10004「无此验证类型」时自动尝试下一个候选类型，已验证可用的类型在同次运行里优先复用。
 * - 不做 refundApi 自动退费：云码官方限制日报错率并警告乱报错可能冻结打码账号，几厘钱认损不冒封号险。
 * - 本模块不接触小浣熊账号密码与登录 token。
 */

/** 云码接口根地址（https） */
const YIMA_API_BASE = 'https://api.jfbym.com/api/YmServer';

/** 滑块距离识别候选类型（按优先级） */
const CANDIDATE_TYPES = ['20226', '22222', '20110'];

/**
 * 向云码发一次 POST JSON 请求。
 * @param {string} apiPath 接口路径
 * @param {object} body 请求体
 * @returns {Promise<object>}
 */
async function postYimaJson(apiPath, body) {
    const res = await fetch(YIMA_API_BASE + apiPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=utf-8' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(35000)
    });
    const text = await res.text();
    try {
        return JSON.parse(text);
    } catch {
        throw new Error('云码接口返回非 JSON（HTTP ' + res.status + '）');
    }
}

/**
 * 查询云码账户当前剩余积分（只读，不扣费）。
 * 查不到时返回 null，绝不拿 0 冒充（与项目读数红线一致）。
 *
 * @param {string} token 云码 token
 * @returns {Promise<number|null>}
 */
export async function queryYimaScore(token) {
    let cleanToken = '';
    if (token !== undefined && token !== null) {
        cleanToken = String(token).trim();
    }
    if (!cleanToken) {
        return null;
    }
    try {
        const j = await postYimaJson('/getUserInfoApi', { token: cleanToken, type: 'score' });
        if (j && j.data && j.data.score !== undefined && j.data.score !== null) {
            const n = Number(j.data.score);
            if (Number.isFinite(n)) {
                return n;
            }
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * 解析云码识别响应（纯函数，供单元测试直接覆盖各错误码分支）。
 *
 * @param {object} payload 云码接口返回的 JSON
 * @returns {{ ok: boolean, distance: number, reason: string, typeNotSupported: boolean, fatal: boolean }}
 */
export function parseYimaResponse(payload) {
    if (!payload || typeof payload !== 'object') {
        return { ok: false, distance: 0, reason: '云码返回为空或非对象', typeNotSupported: false, fatal: false };
    }
    let msgText = '';
    if (payload.msg !== undefined && payload.msg !== null) {
        msgText = String(payload.msg);
    }
    const outerCode = Number(payload.code);
    if (outerCode === 10004) {
        return { ok: false, distance: 0, reason: '云码无此验证类型（10004）', typeNotSupported: true, fatal: false };
    }
    if (outerCode === 10002) {
        return { ok: false, distance: 0, reason: '云码积分余额不足（10002），请到云码充值', typeNotSupported: false, fatal: true };
    }
    if (outerCode === 10003) {
        return { ok: false, distance: 0, reason: '云码 token 无效或无权限（10003）', typeNotSupported: false, fatal: true };
    }

    const inner = payload.data;
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
        return { ok: false, distance: 0, reason: '云码未返回数据对象（' + msgText + '）', typeNotSupported: false, fatal: false };
    }
    if (Number(inner.code) === 10004) {
        return { ok: false, distance: 0, reason: '云码无此验证类型（10004）', typeNotSupported: true, fatal: false };
    }
    if (Number(inner.code) === 10002) {
        return { ok: false, distance: 0, reason: '云码积分余额不足（10002）', typeNotSupported: false, fatal: true };
    }

    let rawData = inner.data;
    if (inner.data && typeof inner.data === 'object' && inner.data.data !== undefined) {
        rawData = inner.data.data;
    }
    let rawText = '';
    if (rawData !== undefined && rawData !== null) {
        rawText = String(rawData);
    }
    const match = rawText.match(/-?\d+(\.\d+)?/);
    if (!match) {
        return { ok: false, distance: 0, reason: '云码返回的距离不是有效数字（' + rawText + '）', typeNotSupported: false, fatal: false };
    }
    const distance = Number(match[0]);
    if (!Number.isFinite(distance) || distance <= 0) {
        return { ok: false, distance, reason: '云码返回的距离越界（' + distance + '）', typeNotSupported: false, fatal: false };
    }
    return { ok: true, distance, reason: '', typeNotSupported: false, fatal: false };
}

/**
 * 延时指定毫秒（内部工具，显式 Promise）。
 * @param {number} ms 毫秒
 */
function sleepMs(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/**
 * 识别一张滑块背景图截图，返回向右拖动像素距离；对「无此验证类型」自动切换候选类型。
 *
 * @param {object} args { token, imageBuffer, log, usableTypeRef, postJson }
 * @returns {Promise<{ distance: number, type: string }>}
 */
export async function recognizeYimaSlideDistance(args) {
    const { token, imageBuffer, log, usableTypeRef } = args;
    let postJson = postYimaJson;
    if (args.postJson) {
        postJson = args.postJson;
    }
    let imageBase64 = '';
    if (Buffer.isBuffer(imageBuffer)) {
        imageBase64 = imageBuffer.toString('base64');
    } else {
        imageBase64 = String(imageBuffer);
    }
    let tokenText = '';
    if (token !== undefined && token !== null) {
        tokenText = String(token);
    }

    const order = [];
    if (usableTypeRef && usableTypeRef.type) {
        order.push(String(usableTypeRef.type));
    }
    for (const t of CANDIDATE_TYPES) {
        if (!order.includes(t)) {
            order.push(t);
        }
    }

    const errors = [];
    for (const type of order) {
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const payload = await postJson('/customApi', { token: tokenText, type, image: imageBase64 });
                const parsed = parseYimaResponse(payload);
                if (parsed.ok) {
                    if (usableTypeRef) {
                        usableTypeRef.type = type;
                    }
                    if (typeof log === 'function') {
                        log('INFO', '云码识别成功（type=' + type + '）：拖动距离 ' + parsed.distance + ' px');
                    }
                    return { distance: parsed.distance, type };
                }
                errors.push('type=' + type + ' ' + parsed.reason);
                if (parsed.fatal) {
                    throw new Error(parsed.reason);
                }
                if (parsed.typeNotSupported) {
                    if (typeof log === 'function') {
                        log('WARN', '云码类型 ' + type + ' 未开通（10004），自动切换下一个候选类型');
                    }
                    break;
                }
                if (attempt < 2) {
                    await sleepMs(1200);
                }
            } catch (err) {
                let msg = String(err);
                if (err && err.message) {
                    msg = String(err.message);
                }
                if (msg.indexOf('余额不足') !== -1 || msg.indexOf('无权限') !== -1 || msg.indexOf('无效') !== -1) {
                    throw new Error(msg);
                }
                errors.push('type=' + type + ' 异常：' + msg);
                if (attempt < 2) {
                    await sleepMs(1500);
                }
            }
        }
    }
    throw new Error('所有候选滑块识别类型均未成功：' + errors.join('；'));
}
