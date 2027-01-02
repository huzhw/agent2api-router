#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Loomy 每日签到执行脚本（由 Router 的 Loomy 自定义签到模块调用）。

职责：
- probe：只读查询积分汇总，返回今日签到状态与积分余额（不改任何状态）；
- claim：查汇总 → 签到 → 遇到极验 V4 安全验证时用 PyPasser 求解 → 提交验证 → 重放签到 → 回读确认；
- selftest：检查 Python / PyPasser 及求解依赖是否可用，返回版本号。

安全边界：
- 登录凭证与代理账号密码只从 stdin 的 JSON 读取，不写文件、不打日志、不出现在输出里；
- 所有请求（含极验求解）都走账号自己的代理（直连号不配置代理），trust_env=False 避免系统代理串出口；
- 任何错误输出前都会把 token / 代理密码替换成 ***。
"""
import datetime
import json
import platform
import sys
import urllib.parse

sys.stdout.reconfigure(encoding="utf-8")


def _text(value):
    """None -> 空串；其余按字符串返回（显式判空，不用 or 兜底）。"""
    if value is None:
        return ""
    return str(value)

BASE_URL = "https://loomy.xunfei.cn"
SUMMARY_PATH = "/api/workspace/auth/points-summary"
CHECKIN_PATH = "/api/workspace/points/daily-check-in"
VERIFY_PATH = "/api/workspace/points/reward-verification/verify"
CLIENT_VERSION = "2.0.2"
CLIENT_HEADER = "loomy-desktop/" + CLIENT_VERSION
DESKTOP_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Loomy/" + CLIENT_VERSION
    + " Chrome/144.0.7559.236 Electron/40.8.2 Safari/537.36"
)
ORIGIN = "https://loomy.xunfei.cn"
AUTH_ERROR_CODES = (
    "100002",
    "010002",
    "020002",
    "UNAUTHENTICATED",
    "CORE_CREDENTIAL_LOGIN_REQUIRED",
)
REQUEST_TIMEOUT = 25.0
MAX_VERIFICATION_ATTEMPTS = 2


def _resolved_secrets(payload):
    """收集需要脱敏的敏感字符串。"""
    secrets = []
    token = _text(payload.get("token"))
    if token:
        secrets.append(token)
    proxy = payload.get("proxy")
    if isinstance(proxy, dict):
        password = _text(proxy.get("password"))
        if password:
            secrets.append(password)
    proxy_url = _build_proxy_url(proxy)
    if proxy_url:
        secrets.append(proxy_url)
    return secrets


def _sanitize(text, secrets):
    """把报错文本里的敏感值替换掉并截断。"""
    out = _text(text)
    for secret in secrets:
        if secret:
            out = out.replace(secret, "***")
    if len(out) > 400:
        out = out[:400]
    return out


def _build_proxy_url(proxy):
    """把 Router 传入的代理对象拼成 httpx 可用的代理 URL。"""
    if not isinstance(proxy, dict):
        return ""
    host = _text(proxy.get("host")).strip()
    if not host:
        return ""
    port = proxy.get("port")
    if port is None:
        return ""
    protocol = _text(proxy.get("protocol")).strip().lower()
    if not protocol:
        protocol = "socks5"
    scheme = protocol
    if scheme == "socks5h":
        scheme = "socks5"
    username = _text(proxy.get("username"))
    password = _text(proxy.get("password"))
    auth = ""
    if username or password:
        user_enc = urllib.parse.quote(username, safe="")
        pass_enc = urllib.parse.quote(password, safe="")
        auth = user_enc + ":" + pass_enc + "@"
    host_part = host
    if ":" in host and not host.startswith("["):
        host_part = "[" + host + "]"
    return scheme + "://" + auth + host_part + ":" + str(port)


def _headers(token, extra=None):
    """统一请求头：对齐 Loomy 桌面客户端 2.0.2 的 Chromium 请求头与会话凭证。"""
    headers = {
        "Accept": "application/json",
        "Accept-Language": "zh-CN",
        "Authorization": "Bearer " + token,
        "X-Loomy-Client": CLIENT_HEADER,
        "User-Agent": DESKTOP_USER_AGENT,
        "Sec-Fetch-Site": "none",
        "Sec-Fetch-Mode": "no-cors",
        "Sec-Fetch-Dest": "empty",
    }
    if isinstance(extra, dict):
        for key, value in extra.items():
            headers[key] = value
    return headers


def _json_or_none(response):
    """尽量把响应体解析成 JSON；非 JSON 返回 None。"""
    try:
        return response.json()
    except Exception:
        return None


def _find_value(payload, key):
    """在响应顶层及 data/error 嵌套里查找字段（兼容不同错误包装）。"""
    if not isinstance(payload, dict):
        return None
    if key in payload and payload[key] is not None:
        return payload[key]
    for sub in ("data", "error", "detail"):
        value = payload.get(sub)
        if isinstance(value, dict):
            found = _find_value(value, key)
            if found is not None:
                return found
    return None


def _error_message(payload):
    """从响应里取一句可读错误文案。"""
    message = _find_value(payload, "message")
    if message:
        return str(message)
    error = _find_value(payload, "error")
    if isinstance(error, str) and error:
        return error
    detail = _find_value(payload, "detail")
    if isinstance(detail, str) and detail:
        return detail
    code = _find_value(payload, "code")
    if code is not None:
        return "错误码 " + str(code)
    return ""


def _code_text(value):
    """业务码统一转字符串并去空白；None 转空串。"""
    if value is None:
        return ""
    return str(value).strip()


def _is_ok_code(code):
    """判断业务码是否表示成功（兼容 000000 / 0 / 200 / OK / SUCCESS）。"""
    text = _code_text(code).upper()
    if not text:
        return True
    return text in ("0", "200", "000000", "OK", "SUCCESS")


def _reward_challenge(payload):
    """从验证要求响应里提取极验参数（顶层或 data 下）。"""
    source = payload
    if isinstance(payload, dict) and isinstance(payload.get("data"), dict):
        source = payload.get("data")
    if not isinstance(source, dict):
        return None
    verification_id = _text(source.get("verificationId"))
    captcha_id = _text(source.get("captchaId"))
    if not verification_id or not captcha_id:
        return None
    expires_at = source.get("expiresAt")
    return {
        "verificationId": verification_id,
        "captchaId": captcha_id,
        "expiresAt": expires_at,
    }


def _response_error(status_code, payload):
    """
    从 HTTP 状态与业务信封里判断错误（兼容 {success:false, code, message} 与旧式 {code} 包装）。

    返回 None（成功）或 dict: {code, message, kind, challenge}；
    kind 取值：auth / verification_required / verification_invalid / consent / evidence_required /
    rejected / date_changed / error。
    """
    code = ""
    message = ""
    if isinstance(payload, dict):
        code = _code_text(payload.get("code"))
        success = payload.get("success")
        has_error = False
        if success is False:
            has_error = True
        if code and not _is_ok_code(code):
            has_error = True
        if has_error:
            raw_error = payload.get("error")
            if isinstance(raw_error, str) and raw_error:
                message = raw_error
            else:
                raw_message = payload.get("message")
                if isinstance(raw_message, str) and raw_message:
                    message = raw_message
                else:
                    raw_desc = payload.get("desc")
                    if isinstance(raw_desc, str) and raw_desc:
                        message = raw_desc
                    else:
                        message = _error_message(payload)
    if not code and status_code >= 400:
        code = "HTTP_" + str(status_code)
    if not code:
        if message:
            code = "ERROR"
        else:
            return None
    if _is_ok_code(code) and status_code < 400:
        return None

    upper_code = code.upper()
    upper_message = _text(message).upper()
    kind = "error"
    if upper_code in AUTH_ERROR_CODES:
        kind = "auth"
    elif "FREE_REWARD_VERIFICATION_REQUIRED" in upper_code:
        kind = "verification_required"
    elif "FREE_REWARD_VERIFICATION_INVALID" in upper_code:
        kind = "verification_invalid"
    elif "DEVICE_EVIDENCE_CONSENT_REQUIRED" in upper_code:
        kind = "consent"
    elif "DATE_CHANGED" in upper_code:
        kind = "date_changed"
    elif "FREE_REWARD_REJECTED" in upper_code:
        kind = "rejected"
    elif (
        "DEVICE_EVIDENCE" in upper_code
        or "RISK" in upper_code
        or (status_code == 403 and not upper_code.startswith("FREE_REWARD"))
    ):
        kind = "evidence_required"
    elif status_code == 401:
        kind = "auth"
    elif status_code == 409 and _reward_challenge(payload) is not None:
        kind = "verification_required"
    elif "DATE_CHANGED" in upper_message:
        kind = "date_changed"
    elif "BUSINESSDATE" in upper_message and "CHANGE" in upper_message:
        kind = "date_changed"

    if not message:
        message = _error_message(payload)
    if not message:
        message = "错误码 " + code
    challenge = None
    if kind == "verification_required":
        challenge = _reward_challenge(payload)
    return {
        "code": code,
        "message": str(message),
        "kind": kind,
        "challenge": challenge,
    }


def _unwrap_data(payload):
    """取出工作区响应里的 data（success:true 信封则取 data，否则原样返回）。"""
    if isinstance(payload, dict) and payload.get("success") is True and "data" in payload:
        return payload.get("data")
    return payload


def _normalize_status(raw):
    """把接口状态统一成页面使用的 available / claimed / 其它原样小写。"""
    text = _text(raw).strip().lower()
    if text in ("available", "claimable"):
        return "available"
    if text in ("claimed", "received", "done", "already_claimed", "already"):
        return "claimed"
    return text


def _extract_summary(payload):
    """解析 points-summary 响应：签到状态、奖励额、业务日期、积分总数。"""
    root = payload
    if isinstance(payload, dict) and isinstance(payload.get("data"), dict):
        root = payload.get("data")
    daily_checkin = {}
    if isinstance(root, dict) and isinstance(root.get("dailyCheckIn"), dict):
        daily_checkin = root.get("dailyCheckIn")
    status = _normalize_status(daily_checkin.get("status"))
    amount = daily_checkin.get("amount")
    if amount is not None:
        try:
            amount = int(amount)
        except Exception:
            amount = None
    business_date = _text(daily_checkin.get("businessDate"))
    resets_at = _text(daily_checkin.get("resetsAt"))
    points = None
    if isinstance(root, dict):
        for key in ("available", "points", "total", "balance"):
            value = root.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                points = value
                break
        if points is None:
            daily = root.get("daily")
            permanent = root.get("permanent")
            if (
                isinstance(daily, (int, float))
                and not isinstance(daily, bool)
                and isinstance(permanent, (int, float))
                and not isinstance(permanent, bool)
            ):
                points = daily + permanent
    return {
        "status": status,
        "amount": amount,
        "businessDate": business_date,
        "resetsAt": resets_at,
        "points": points,
    }


def _beijing_today():
    """当前北京时间日期 YYYY-MM-DD。"""
    tz = datetime.timezone(datetime.timedelta(hours=8))
    return datetime.datetime.now(tz).date().isoformat()


def _make_client(token, proxy_url):
    """创建 httpx 客户端：所有请求走账号代理（如有），禁读系统代理环境变量。"""
    import httpx

    kwargs = {
        "timeout": REQUEST_TIMEOUT,
        "trust_env": False,
        "headers": _headers(token),
    }
    if proxy_url:
        kwargs["proxy"] = proxy_url
    return httpx.Client(**kwargs)


def _fetch_summary(client, secrets):
    """读取积分汇总；返回 (info, error_tuple)。error_tuple = (stage, message)。"""
    try:
        response = client.get(BASE_URL + SUMMARY_PATH)
    except Exception as exc:
        return None, ("network_error", "查询积分汇总失败：" + _sanitize(exc, secrets))
    payload = _json_or_none(response)
    error = _response_error(response.status_code, payload)
    if error is not None:
        if error["kind"] == "auth":
            return None, ("auth_required", "Loomy 登录态失效，请在网关重新登录")
        return None, ("summary_failed", _sanitize("查询积分汇总失败：" + error["message"], secrets))
    info = _extract_summary(_unwrap_data(payload))
    if not info.get("status"):
        message = _error_message(payload)
        if not message:
            message = "响应里没有 dailyCheckIn"
        return None, ("summary_invalid", _sanitize(message, secrets))
    return info, None


def _post_checkin(client, today, verification_id, secrets):
    """提交每日签到（带可选验证头）；返回 (http_status, payload, error_tuple)。"""
    headers = {
        "Content-Type": "application/json",
        "Origin": ORIGIN,
    }
    if verification_id:
        headers["X-Loomy-Reward-Verification"] = verification_id
    try:
        response = client.post(
            BASE_URL + CHECKIN_PATH,
            content=json.dumps({"businessDate": today}),
            headers=headers,
        )
    except Exception as exc:
        return None, None, ("network_error", "提交签到失败：" + _sanitize(exc, secrets))
    payload = _json_or_none(response)
    return response.status_code, payload, None


def _solve_geetest(captcha_id, proxy_url):
    """用 PyPasser 纯 HTTP 求极验 V4，返回提交验证所需的四个字段。"""
    from pypasser.captcha import geetest

    solver_proxy = None
    if proxy_url:
        solver_proxy = proxy_url
    solved = geetest.v4.solve(
        captcha_id,
        risk_type="auto",
        proxy=solver_proxy,
        timeout=20,
        lang="zho",
        attempts=3,
    )
    token_text = getattr(solved, "response_token", "")
    data = json.loads(token_text)
    return {
        "lot_number": data.get("lot_number"),
        "captcha_output": data.get("captcha_output"),
        "pass_token": data.get("pass_token"),
        "gen_time": data.get("gen_time"),
    }


def _verify_reward(client, verification_id, solved, secrets):
    """提交极验验证结果；成功返回 None，失败返回 (stage, message)。"""
    body = {
        "verificationId": verification_id,
        "lot_number": solved.get("lot_number"),
        "captcha_output": solved.get("captcha_output"),
        "pass_token": solved.get("pass_token"),
        "gen_time": solved.get("gen_time"),
    }
    try:
        response = client.post(
            BASE_URL + VERIFY_PATH,
            content=json.dumps(body),
            headers={"Content-Type": "application/json", "Origin": ORIGIN},
        )
    except Exception as exc:
        return ("verify_failed", "提交安全验证失败：" + _sanitize(exc, secrets))
    payload = _json_or_none(response)
    error = _response_error(response.status_code, payload)
    if error is not None:
        if error["kind"] == "auth":
            return ("auth_required", "Loomy 登录态失效，请在网关重新登录")
        return ("verify_failed", _sanitize("安全验证未通过：" + error["message"], secrets))
    return None


def _claim_flow(client, proxy_url, secrets):
    """完整领取流程；返回脚本输出对象。"""
    today = _beijing_today()
    summary, error = _fetch_summary(client, secrets)
    if error is not None:
        return {"ok": False, "status": "failed", "stage": error[0], "message": error[1], "today": today}
    if summary.get("status") == "claimed" and summary.get("businessDate") == today:
        return {
            "ok": True,
            "status": "already_claimed",
            "stage": "already_claimed",
            "amount": summary.get("amount"),
            "points": summary.get("points"),
            "businessDate": today,
            "message": "今日每日积分已领取",
        }

    date_retry_used = False
    verification_attempts = 0
    verification_id = ""
    while True:
        status_code, payload, post_error = _post_checkin(client, today, verification_id, secrets)
        if post_error is not None:
            return {"ok": False, "status": "failed", "stage": post_error[0], "message": post_error[1], "today": today}

        response_error = _response_error(status_code, payload)
        if response_error is not None:
            kind = response_error["kind"]
            if kind == "verification_required":
                if verification_attempts >= MAX_VERIFICATION_ATTEMPTS:
                    return {
                        "ok": False,
                        "status": "failed",
                        "stage": "captcha_rejected",
                        "message": "安全验证多次重放后仍要求验证",
                        "today": today,
                    }
                verification_attempts += 1
                challenge = response_error.get("challenge")
                if challenge is None:
                    return {
                        "ok": False,
                        "status": "failed",
                        "stage": "captcha_payload_missing",
                        "message": "需要安全验证，但响应缺少 verificationId / captchaId",
                        "today": today,
                    }
                new_verification_id = challenge["verificationId"]
                captcha_id = challenge["captchaId"]
                try:
                    solved = _solve_geetest(captcha_id, proxy_url)
                except Exception as exc:
                    return {
                        "ok": False,
                        "status": "failed",
                        "stage": "captcha_failed",
                        "message": "极验求解失败：" + _sanitize(exc, secrets),
                        "today": today,
                    }
                verify_error = _verify_reward(client, new_verification_id, solved, secrets)
                if verify_error is not None:
                    return {
                        "ok": False,
                        "status": "failed",
                        "stage": verify_error[0],
                        "message": verify_error[1],
                        "today": today,
                    }
                verification_id = new_verification_id
                continue

            if kind == "date_changed" and not date_retry_used:
                date_retry_used = True
                today = _beijing_today()
                summary, error = _fetch_summary(client, secrets)
                if error is not None:
                    return {"ok": False, "status": "failed", "stage": error[0], "message": error[1], "today": today}
                if summary.get("status") == "claimed" and summary.get("businessDate") == today:
                    return {
                        "ok": True,
                        "status": "already_claimed",
                        "stage": "already_claimed",
                        "amount": summary.get("amount"),
                        "points": summary.get("points"),
                        "businessDate": today,
                        "message": "今日每日积分已领取",
                    }
                verification_id = ""
                continue

            if kind == "auth":
                return {
                    "ok": False,
                    "status": "failed",
                    "stage": "auth_required",
                    "message": "Loomy 登录态失效，请在网关重新登录",
                    "today": today,
                }
            if kind == "verification_invalid":
                return {
                    "ok": False,
                    "status": "failed",
                    "stage": "captcha_rejected",
                    "message": _sanitize("安全验证未通过或已过期：" + response_error["message"], secrets),
                    "today": today,
                }
            if kind == "rejected":
                return {
                    "ok": False,
                    "status": "failed",
                    "stage": "claim_rejected",
                    "message": _sanitize("当前账号暂不满足领取条件：" + response_error["message"], secrets),
                    "today": today,
                }
            if kind == "consent" or kind == "evidence_required":
                return {
                    "ok": False,
                    "status": "failed",
                    "stage": "device_evidence_required",
                    "message": _sanitize("Loomy 要求设备证据验证：" + response_error["message"], secrets),
                    "today": today,
                }
            return {
                "ok": False,
                "status": "failed",
                "stage": "claim_failed",
                "message": _sanitize("提交签到失败：" + response_error["message"], secrets),
                "today": today,
            }

        # 回读确认：最终以「status=claimed 且 businessDate=今天」为成功标准
        confirm, confirm_error = _fetch_summary(client, secrets)
        if confirm_error is not None:
            return {"ok": False, "status": "failed", "stage": confirm_error[0], "message": confirm_error[1], "today": today}
        if confirm.get("status") == "claimed" and confirm.get("businessDate") == today:
            return {
                "ok": True,
                "status": "claimed",
                "stage": "claimed",
                "amount": confirm.get("amount"),
                "points": confirm.get("points"),
                "businessDate": today,
                "message": "",
            }
        return {
            "ok": False,
            "status": "failed",
            "stage": "unconfirmed",
            "message": "已提交签到但回读未确认今日已领取",
            "today": today,
        }


def _selftest():
    """检查求解依赖并返回版本信息。"""
    try:
        import cryptography  # noqa: F401
        import httpx  # noqa: F401
        import numpy  # noqa: F401
        import PIL  # noqa: F401
        import socksio  # noqa: F401
        from pypasser.captcha import geetest  # noqa: F401
        from importlib.metadata import version

        pypasser_version = ""
        try:
            pypasser_version = version("PyPasser")
        except Exception:
            pypasser_version = "unknown"
        return {
            "ok": True,
            "pythonVersion": platform.python_version(),
            "pypasserVersion": pypasser_version,
            "error": "",
        }
    except Exception as exc:
        return {
            "ok": False,
            "pythonVersion": platform.python_version(),
            "pypasserVersion": "",
            "error": "Python 求解依赖不可用：" + str(exc)[:300],
        }


def _run(payload):
    """根据 mode 分派 probe / claim。"""
    mode = _text(payload.get("mode"))
    token = _text(payload.get("token"))
    if not token:
        return {"ok": False, "status": "failed", "stage": "bad_request", "message": "缺少 Loomy 登录凭证"}
    secrets = _resolved_secrets(payload)
    proxy_url = _build_proxy_url(payload.get("proxy"))
    try:
        client = _make_client(token, proxy_url)
    except Exception as exc:
        return {"ok": False, "status": "failed", "stage": "client_error", "message": _sanitize(exc, secrets)}
    try:
        if mode == "probe":
            today = _beijing_today()
            summary, error = _fetch_summary(client, secrets)
            if error is not None:
                return {"ok": False, "status": "failed", "stage": error[0], "message": error[1], "today": today}
            return {
                "ok": True,
                "status": summary.get("status"),
                "amount": summary.get("amount"),
                "businessDate": summary.get("businessDate"),
                "resetsAt": summary.get("resetsAt"),
                "points": summary.get("points"),
                "message": "",
                "today": today,
            }
        if mode == "claim":
            return _claim_flow(client, proxy_url, secrets)
        return {"ok": False, "status": "failed", "stage": "bad_request", "message": "未知 mode：" + mode}
    finally:
        try:
            client.close()
        except Exception:
            pass


def main(argv):
    """脚本入口：--selftest 直接自检，其余从 stdin 读 JSON。"""
    args = []
    if argv:
        args = argv
    if "--selftest" in args:
        result = _selftest()
        print(json.dumps(result, ensure_ascii=False), flush=True)
        return 0
    raw = sys.stdin.buffer.read().decode("utf-8", "replace").strip()
    payload = {}
    if raw:
        try:
            payload = json.loads(raw)
        except Exception:
            result = {"ok": False, "status": "failed", "stage": "bad_request", "message": "stdin 不是合法 JSON"}
            print(json.dumps(result, ensure_ascii=False), flush=True)
            return 0
    if not isinstance(payload, dict):
        result = {"ok": False, "status": "failed", "stage": "bad_request", "message": "stdin JSON 必须是对象"}
        print(json.dumps(result, ensure_ascii=False), flush=True)
        return 0
    result = _run(payload)
    print(json.dumps(result, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
