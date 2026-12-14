# -*- coding: utf-8 -*-
"""
万能视频下载站 · Vercel Serverless 版
架构：解析用 yt-dlp Python API（秒回）；下载用 yt-dlp -o - 流式直传给浏览器
      （无磁盘、无队列、无任务面板，浏览器自带进度条）。
限制：单文件建议 ≤2GB；国内站点（B站/小红书等）因境外节点+风控不可用，主攻境外站点。
"""
import urllib.request
import urllib.parse
import urllib.error
import os
import re
import json
import subprocess
import sys

from flask import Flask, jsonify, redirect, request, Response, send_from_directory, session
import yt_dlp

app = Flask(__name__, static_folder=None)

# 拉片台 AI 请求转发。两种用法共用这一个入口：
#   ① 自带 Key（BYO）：浏览器直连被跨域/地域策略拦截时走这里，只放行白名单里的服务商，
#      密钥由访客浏览器每次带来，服务器不保存、不写日志；
#   ② 平台积分：访客没有 Key（或选了用积分），由服务器决定服务商与模型、注入平台 Key，
#      提交时预扣积分，失败原额返还（见 _studio_platform_relay）
STUDIO_AI_HOSTS = {
    "dashscope.aliyuncs.com", "open.bigmodel.cn", "api.openai.com",
    "generativelanguage.googleapis.com", "openrouter.ai", "api.moonshot.cn",
    "api.deepseek.com", "api.siliconflow.cn", "api.groq.com",
}
STUDIO_AI_MAX_BODY = 32 * 1024 * 1024
STUDIO_AI_HEADERS = {"content-type", "authorization", "x-goog-api-key", "accept"}
import base64
import copy


def _err(message, code, status, **extra):
    resp = jsonify({"error": dict({"message": message, "code": code}, **extra)})
    resp.status_code = status
    return resp


def _count_media(obj):
    """按请求结构数图片 / 音频部件：对话请求里每个图片部件、音频部件各计 1 次"""
    images = audios = 0
    stack = [obj]
    while stack:
        x = stack.pop()
        if isinstance(x, list):
            stack.extend(x)
        elif isinstance(x, dict):
            inline = x.get("inline_data")
            if isinstance(inline, dict):
                if str(inline.get("mime_type") or "").lower().startswith("audio"):
                    audios += 1
                else:
                    images += 1
                continue
            kind = str(x.get("type") or "")
            if "image_url" in x or kind == "image":
                images += 1
            elif "input_audio" in x or kind == "audio":
                audios += 1
            stack.extend(v for v in x.values() if isinstance(v, (dict, list)))
    return images, audios


def _usable(payload, kind):
    """上游 2xx 但没给出任何文字（被安全策略拦截、空结果）时不算一次有效分析，不扣积分"""
    try:
        d = json.loads(payload.decode("utf-8"))
    except Exception:
        return False
    if not isinstance(d, dict):
        return False
    try:
        if kind == "gemini":
            parts = ((d.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []
            return any(str(p.get("text") or "").strip() for p in parts if isinstance(p, dict))
        if kind == "asr":
            return bool(str(d.get("text") or "").strip()) or bool(d.get("segments"))
        c = ((d.get("choices") or [{}])[0].get("message") or {}).get("content")
        if isinstance(c, str):
            return bool(c.strip())
        if isinstance(c, list):
            return any(str(p.get("text") or "").strip() for p in c if isinstance(p, dict))
        return False
    except Exception:
        return False


def _norm_provider(p):
    """规范化一个 provider 配置；返回含密钥的内部 dict，不完整返回 None"""
    if not isinstance(p, dict):
        return None
    key = str(p.get("ai_key") or "").strip()
    kind = str(p.get("kind") or "gemini").strip().lower()
    if kind not in ("gemini", "openai"):
        kind = "openai"
    base = str(p.get("base_url") or "").strip().rstrip("/")
    model = str(p.get("model") or "").strip()
    if not (key and base.startswith("https://") and model):
        return None
    try:
        timeout = min(240, max(10, int(float(p.get("timeout") or 150))))
    except (TypeError, ValueError):
        timeout = 150
    return {"id": str(p.get("id") or ""), "name": str(p.get("name") or kind), "key": key,
            "kind": kind, "base": base, "model": model, "timeout": timeout}


def _studio_platforms():
    """返回当前可用的所有 provider（active 排第一，其余按配置顺序），兼容旧的扁平配置"""
    c = _studio_cfg()
    raw = c.get("providers")
    if not isinstance(raw, list) or not raw:
        one = _norm_provider({"id": "default", "name": "平台 AI", **c})
        return [one] if one else []
    out = []
    for p in raw:
        n = _norm_provider(p)
        if n:
            out.append(n)
    active = str(c.get("active_id") or "")
    if active:
        out.sort(key=lambda x: x["id"] != active)
    return out


def _studio_platform():
    """当前生效的单个 provider（caps / transcribe / 兼容旧代码用）"""
    ps = _studio_platforms()
    return ps[0] if ps else None


def _platform_request(plat, body):
    """向平台 AI 发一次对话请求，返回 (status, 响应字节)。网络错误抛异常"""
    if plat["kind"] == "gemini":
        url = plat["base"] + "/models/" + urllib.parse.quote(plat["model"], safe="") + ":generateContent"
        headers = {"x-goog-api-key": plat["key"], "Content-Type": "application/json"}
    else:
        url = plat["base"] + "/chat/completions"
        headers = {"Authorization": "Bearer " + plat["key"], "Content-Type": "application/json"}
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=plat["timeout"]) as r:
        return r.status, r.read(16 * 1024 * 1024)


def _studio_refund(uid, rid, cost, why):
    """把预扣的积分原额返还，并在流水里记一笔。返回返还后的余额；写失败返回 None"""
    def undo(p):
        reserved = p.get("reserved") or {}
        if rid not in reserved:
            return int(p.get("credits") or 0)
        del reserved[rid]
        bal = int(p.get("credits") or 0) + cost
        p["credits"] = bal
        _credit_log(p, cost, "refund", why, bal)
        return bal

    try:
        return _mutate_user(uid, undo)
    except Exception:
        print(f"STUDIO REFUND FAILED user={uid} rid={rid} cost={cost} why={why}", flush=True)
        return None


def _studio_platform_relay(headers, body):
    plats = _studio_platforms()
    if not plats:
        return _err("平台 AI 还没开放：可以在「偏好设置 › AI」里改用自己的 API Key", "NO_PLATFORM_KEY", 501)
    plat = plats[0]
    uid = session.get("uid")
    prof = _find_user(uid) if uid else None
    if uid and not prof:
        session.pop("uid", None)
        uid = prof = None
    if not prof:
        return _err("平台 AI 需要登录后使用", "LOGIN_REQUIRED", 401)
    if not body:
        return _err("请求内容为空", "BAD_BODY", 400)

    ctype = ""
    for k, v in headers.items():
        if k.lower() == "content-type":
            ctype = str(v).lower()
    up_headers, url, asr_model = {}, "", ""
    parsed_obj = None
    if ctype.startswith("multipart/form-data"):
        # 语音识别（whisper 兼容接口）：文件原样转发，模型名以平台配置为准
        c = _studio_cfg()
        asr_base = str(c.get("asr_base_url") or "").strip().rstrip("/")
        if not asr_base.startswith("https://"):
            return _err("平台的语音识别还没开放：可以在「偏好设置 › 智能字幕」里填自己的 API Key",
                        "NO_PLATFORM_ASR", 501)
        asr_model = str(c.get("asr_model") or "").strip()
        kind, cost, note = "asr", 1, "语音识别"
    else:
        try:
            obj = json.loads(body.decode("utf-8"))
        except Exception:
            return _err("请求内容不是合法的 JSON", "BAD_BODY", 400)
        # 请求体的格式必须与平台当前的服务商类型一致（前端按 /api/studio/me 下发的类型拼请求）
        if not isinstance(obj, dict):
            return _err("请求内容不是合法的 JSON", "BAD_BODY", 400)
        # 至少能匹配某一个 provider 的请求格式（Gemini contents / OpenAI messages）
        if not any(isinstance(obj.get("contents" if p["kind"] == "gemini" else "messages"), list) for p in plats):
            return _err("平台 AI 配置已更新，请重试", "PLATFORM_CHANGED", 409)
        parsed_obj = obj
        images, audios = _count_media(obj)
        cost = images + audios or 1            # 每张图 / 每段音频 1 积分；纯文字问答 1 积分
        note = (f"{images} 张图" if images else "") + (" · " if images and audios else "") + (f"{audios} 段音频" if audios else "")
        note = note or "文字问答"
        kind = "chat"

    # ---- 预扣（提交时扣，失败原额返还）----
    rid = _secrets.token_hex(8)

    def reserve(p):
        bal = int(p.get("credits") or 0)
        if bal < cost:
            raise CreditShort(cost, bal)
        p["credits"] = bal - cost
        p.setdefault("reserved", {})[rid] = {"cost": cost, "t": _time.time()}
        _credit_log(p, -cost, "ai", note, bal - cost)
        return bal - cost

    try:
        balance = _mutate_user(uid, reserve)
    except CreditShort as e:
        return _err(f"积分不足：本次需要 {e.need}，余额 {e.balance}", "NO_CREDITS", 402,
                    need=e.need, balance=e.balance)
    except Exception as e:
        print(f"STUDIO RESERVE FAILED user={uid}: {e}", flush=True)
        return _err("积分服务暂时不可用，请稍后重试（本次未扣积分）", "CREDIT_UNAVAILABLE", 503)
    if balance is None:
        session.pop("uid", None)
        return _err("平台 AI 需要登录后使用", "LOGIN_REQUIRED", 401)

    # ---- 调上游：active 失败就自动换下一个；预扣只做一次，全失败才返还一次 ----
    why = "AI 服务没有响应"

    def provider_body(p):
        """按每个 provider 的接口类型重建请求体（不同 kind 格式不同）"""
        if kind == "asr":
            b = body
            if asr_model:
                b = re.sub(rb'(name="model"\r\n\r\n)[^\r\n]*',
                           lambda m: m.group(1) + asr_model.encode(), b, count=1)
            h = {"Authorization": "Bearer " + (str(c.get("asr_key") or "").strip() or p["key"]),
                 "Content-Type": ctype}
            return b, h
        if kind == "chat":
            obj = copy.deepcopy(parsed_obj)
            if p["kind"] == "gemini":
                if not isinstance(obj.get("contents"), list):
                    return None, None
                return json.dumps(obj, ensure_ascii=False).encode(), None
            if not isinstance(obj.get("messages"), list):
                return None, None
            obj["model"] = p["model"]              # 模型以平台配置为准
            return json.dumps(obj, ensure_ascii=False).encode(), None
        return None, None

    for p in plats:
        b, h = provider_body(p)
        if b is None:                              # 请求格式不匹配（例如平台切换了类型）：跳过，不扣费
            continue
        try:
            if kind == "asr":
                req = urllib.request.Request(asr_base.rstrip("/") + "/audio/transcriptions", data=b, headers=h, method="POST")
                with urllib.request.urlopen(req, timeout=p["timeout"]) as r:
                    status, payload = r.status, r.read(16 * 1024 * 1024)
            else:
                status, payload = _platform_request(p, b)
        except urllib.error.HTTPError as e:
            detail = _upstream_detail(e.read(65536))
            why = f"{p['name']} 返回 {e.code}" + (f"：{detail[:120]}" if detail else "")
            continue
        except Exception as e:
            why = f"{p['name']} 没有响应（{type(e).__name__}）"
            continue
        if 200 <= status < 300 and _usable(payload, "gemini" if (kind == "chat" and p["kind"] == "gemini") else ("asr" if kind == "asr" else "openai")):
            resp = Response(payload, status=status, mimetype="application/json")
            resp.headers["X-Studio-Credits"] = str(balance)
            return resp
        why = f"{p['name']} 没有返回内容" if 200 <= status < 300 else f"{p['name']} 返回 {status}"
    resp = _err(why + "（已尝试全部平台，积分已返还）", "UPSTREAM", 502)
    bal = _studio_refund(uid, rid, cost, why)
    resp.headers["X-Studio-Credits"] = str(balance if bal is None else bal)
    return resp


@app.post("/api/studio/ai")
def api_studio_ai():
    # Vercel 运行时上 get_json 偶发拿不到 body：直接读原始字节解析
    raw = request.get_data(cache=True)
    try:
        data = json.loads(raw.decode("utf-8")) if raw else {}
    except Exception:
        data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        data = {}
    url = str(data.get("url") or "")
    headers = {}
    for k, v in (data.get("headers") or {}).items():
        if str(k).lower() in STUDIO_AI_HEADERS and isinstance(v, str):
            headers[str(k)] = v
    body = None
    if data.get("body_b64"):
        try:
            body = base64.b64decode(data["body_b64"], validate=True)
        except Exception:
            return _err("请求内容无法解码", "BAD_BODY", 400)
        if len(body) > STUDIO_AI_MAX_BODY:
            return _err("请求内容过大", "TOO_LARGE", 413)
    method = str(data.get("method") or "POST").upper()
    if method not in ("GET", "POST"):
        return _err("不支持的请求方法", "BAD_METHOD", 400)
    if method == "GET":
        body = None

    byo = any(k.lower() in ("authorization", "x-goog-api-key") for k in headers)
    if data.get("platform") is True and not byo:
        return _studio_platform_relay(headers, body)
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" or parts.hostname not in STUDIO_AI_HOSTS:
        return jsonify({"error": {"message": "这个地址不在允许转发的名单里"}}), 403
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return Response(r.read(16 * 1024 * 1024), status=r.status, mimetype="application/json")
    except urllib.error.HTTPError as e:
        return Response(e.read(65536), status=e.code, mimetype="application/json")
    except Exception as e:
        return jsonify({"error": {"message": "转发请求失败：" + str(e)}}), 502

PRICE = float(os.environ.get("PRICE", "9.9"))          # 预留（Vercel 版第一期无付费）
PRICE = round(PRICE, 2)

_COOKIES_FILE = None
_COOKIES_SIG = None
_DOUYIN_CF = None


def cookies_file():
    """YouTube cookie：优先 COOKIES 环境变量；其次后台「系统信息」里粘贴的 yt_cookies 配置。
    写 /tmp 临时文件供 yt-dlp 使用；内容变化时自动重写（配置保存后立即生效）。"""
    global _COOKIES_FILE, _COOKIES_SIG
    raw = os.environ.get("COOKIES", "").strip()
    if not raw:
        try:
            raw = str(data_config().get("yt_cookies") or "").strip()
        except Exception:
            raw = ""
    if not raw:
        return ""
    sig = _hashlib.sha256(raw.encode("utf-8", "ignore")).hexdigest()[:16]
    if _COOKIES_FILE and sig == _COOKIES_SIG and os.path.exists(_COOKIES_FILE):
        return _COOKIES_FILE
    import tempfile
    path = os.path.join(tempfile.gettempdir(), "yt.cookies")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(raw.replace(chr(92) + "n", chr(10)))
    _COOKIES_FILE, _COOKIES_SIG = path, sig
    return path
NLCH2 = chr(10)


def _yt_proxy():
    """YouTube 专用出口代理：PROXY_URL 环境变量优先，其次后台 yt_proxy 配置。
    住宅 IP 过谷歌「确认不是机器人」风控；只用于 YouTube 相关请求，不影响其他站点直连。"""
    p = os.environ.get("PROXY_URL", "").strip()
    if not p:
        try:
            p = str(data_config().get("yt_proxy") or "").strip()
        except Exception:
            p = ""
    return p


def _is_yt(url):
    return bool(re.search(r"youtube\.com|youtu\.be|googlevideo\.com", url or "", re.I))


_FF = None


def ffmpeg_path():
    """imageio-ffmpeg 自带静态 ffmpeg（requirements 安装，无需系统安装）"""
    global _FF
    if _FF is None:
        try:
            import imageio_ffmpeg
            _FF = imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:
            _FF = ""
    return _FF


# ---------------- YouTube PO Token 运行时（deno + bgutil） ----------------

_DENO_URL = "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-unknown-linux-gnu.zip"

def _ensure_yt_runtime():
    """确保 /tmp 有 deno 与 bgutil 运行时（PO Token + n-challenge 必需）。
    冷启动自动下载，实例存活期间复用。"""
    deno = "/tmp/deno/deno"
    bg = "/tmp/bgutil/build/generate_once.js"
    try:
        if not os.path.exists(deno):
            os.makedirs("/tmp/deno", exist_ok=True)
            import zipfile as _zf
            # 优先用部署包内置的 Linux deno（冷启动零网络依赖）
            bundled = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor", "deno-linux.zip")
            zpath = bundled if os.path.exists(bundled) else None
            if not zpath:
                zpath = "/tmp/deno.zip"
                urllib.request.urlretrieve(_DENO_URL, zpath)
            with _zf.ZipFile(zpath) as z:
                z.extractall("/tmp/deno")
            os.chmod(deno, 0o755)
    except Exception:
        pass
    try:
        if not os.path.exists(bg):
            os.makedirs("/tmp/bgutil", exist_ok=True)
            import tarfile as _tf
            vendor = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor", "bgutil.tar.gz")
            with _tf.open(vendor) as t:
                t.extractall("/tmp/bgutil")
    except Exception:
        pass
    return os.path.exists(deno), os.path.exists(bg)


def _yt_runtime_opts():
    """YouTube 解析的 Python-API 参数：PO Token 脚本 + JS 运行时 + 远程求解组件"""
    has_deno, _ = _ensure_yt_runtime()
    ea = {"youtube": {"player_client": ["tv", "web_safari", "web"]}}
    ea["youtubepot-bgutilscript"] = {"script_path": ["/tmp/bgutil/build/generate_once.js"]}
    o = {"extractor_args": ea, "remote_components": ["ejs:github"]}
    if has_deno:
        o["js_runtimes"] = {"deno": {"path": "/tmp/deno/deno"}}
    return o


def _yt_runtime_cli():
    """YouTube 下载（CLI 形式）的同款参数"""
    has_deno, has_bg = _ensure_yt_runtime()
    a = []
    if has_bg:
        a += ["--extractor-args", "youtubepot-bgutilscript:script_path=/tmp/bgutil/build/generate_once.js"]
    if has_deno:
        a += ["--js-runtimes", "deno:/tmp/deno/deno"]
    a += ["--remote-components", "ejs:github"]
    return a


# ---------------- 用户体系（GitHub 仓库当数据库） ----------------

DATA_REPO = os.environ.get("DATA_REPO", "yahu01/video-downloader-data")
GH_TOKEN = os.environ.get("GITHUB_TOKEN", "")
import hashlib as _hashlib
import base64 as _b64
import time as _time
import secrets as _secrets
from werkzeug.security import generate_password_hash, check_password_hash

app.secret_key = _hashlib.sha256(("vd-v1:" + GH_TOKEN).encode()).digest()

_DATA_CACHE = {"sha": None, "data": None, "ts": 0.0}
_DATA_LOCK = __import__("threading").Lock()


def _gh(path, method="GET", body=None):
    req = urllib.request.Request(
        "https://api.github.com" + path,
        data=json.dumps(body).encode() if body is not None else None, method=method,
        headers={"Authorization": "Bearer " + GH_TOKEN,
                 "Accept": "application/vnd.github+json",
                 "User-Agent": "video-downloader"})
    return json.loads(urllib.request.urlopen(req, timeout=30).read())


def data_read(force=False):
    """读 data.json（GitHub Contents API，10 秒实例缓存）"""
    with _DATA_LOCK:
        if not force and _DATA_CACHE["data"] is not None and _time.time() - _DATA_CACHE["ts"] < 10:
            return _DATA_CACHE["data"]
        r = _gh(f"/repos/{DATA_REPO}/contents/data.json")
        data = json.loads(_b64.b64decode(r["content"]).decode("utf-8"))
        _DATA_CACHE.update(sha=r["sha"], data=data, ts=_time.time())
        return data


def data_write(data):
    """写 data.json（带 sha 冲突重试）"""
    with _DATA_LOCK:
        for attempt in range(4):
            if _DATA_CACHE["sha"] is None:
                data_read(force=True)
            body = {"message": "update user data",
                    "content": _b64.b64encode(json.dumps(data, ensure_ascii=False).encode()).decode(),
                    "sha": _DATA_CACHE["sha"]}
            try:
                r = _gh(f"/repos/{DATA_REPO}/contents/data.json", method="PUT", body=body)
                _DATA_CACHE.update(sha=r["content"]["sha"], data=data, ts=_time.time())
                return
            except Exception:
                if attempt == 3:
                    raise
                data_read(force=True)


def data_config():
    return (data_read().get("config") or {})


def _find_user(name):
    return (data_read().get("users") or {}).get(name)


BILI_RE = re.compile(r"bilibili\.com|b23\.tv", re.I)
XHS_RE = re.compile(r"xiaohongshu\.com|xhslink\.com", re.I)
BLOCK_RE = re.compile(r"xiaohongshu\.com|xhslink\.com|kuaishou\.com", re.I)
DOUYIN_RE = re.compile(r"douyin\.com|iesdouyin\.com", re.I)   # 抖音/TikTok/B站 放行（云版支持抖音与TikTok；B站境外风控屏蔽）


def _scrub(text):
    t = str(text or "")
    return t[:400]


@app.after_request
def sec_headers(resp):
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["X-Frame-Options"] = "DENY"
    resp.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    return resp


def _num(x):
    try:
        return float(x) if x not in ("NA", "None", "", None) else None
    except (TypeError, ValueError):
        return None


def _friendly(text, lang="zh"):
    """统一返回 str（按语言选好），调用处不再做索引"""
    t = _scrub(text)
    if "Sign in to confirm" in t:
        return _e("YouTube 需登录验证，请换一个视频试试",
                  "YouTube requires sign-in verification, try another video", lang)
    if "Private video" in t or "unavailable" in t.lower():
        return _e("视频不存在或为私有", "Video unavailable or private", lang)
    if "IP address is blocked" in t or "blocked from accessing" in t:
        return _e("该站点屏蔽了数据中心 IP（云部署无法解析），请换用其他站点或本地版",
                  "This site blocks datacenter IPs (cloud edition can't parse it)", lang)
    if "not available" in t.lower() and "tiktok" in t.lower():
        return _e("TikTok 限制服务器访问该视频", "TikTok restricts server access to this video", lang)
    # 抖音：第三方解析源（tikwm / hybrid）都没拿到 → yt-dlp 报 Fresh cookies；视频已删除/私密时也是这个表现
    if "Fresh cookies" in t or "cookies are needed" in t.lower():
        return _e("解析失败：该视频可能已删除或设为私密，或解析源暂时限流，请稍后重试",
                  "Parse failed: the video may be deleted or private, or the parser is rate-limited — try again later", lang)
    base = _e("解析失败：网络异常或链接不受支持",
              "Parse failed: network error or unsupported URL", lang)
    return (base + NLCH2 + t[-200:]) if t else base

# ---------------- Auth / Users (cloud edition) ----------------

def _lang():
    return "en" if (request.headers.get("X-UI-Lang") or "").lower().startswith("en") else "zh"


def _cfg_get(key, default):
    return data_config().get(key, default)


def _users():
    return data_read().get("users") or {}


def _save_user(name, profile):
    d = data_read()
    d.setdefault("users", {})[name] = profile
    data_write(d)


# ---------------- 拉片台积分：数据层 ----------------
# data.json 是整份读改写。积分这种「读余额 → 扣减 → 写回」的操作如果各改各的再整份写回，
# 并发时会互相覆盖（扣了没记上、或余额被改回去）。所以凡是改积分，一律走下面的
# _mutate_data：每次读最新内容、带 sha 写入，冲突（别的实例刚写过）就基于最新内容重来

import copy as _copy

_MUTATE_LOCK = __import__("threading").Lock()
STUDIO_RESERVE_TTL = 600      # 预扣记录的保留时长：超时视为已确认（实例被回收、来不及回写时的兜底）
STUDIO_CREDIT_KINDS = {       # 积分流水的类型 → (中文, 英文)
    "signup": ("注册赠送", "Registration bonus"),
    "topup": ("积分充值", "Credit top-up"),
    "ai": ("AI 分析", "AI analysis"),
    "refund": ("分析返还", "Analysis refund"),
    "admin": ("人工调整", "Manual adjustment"),
}


class CreditShort(Exception):
    """积分不足"""

    def __init__(self, need, balance):
        super().__init__("insufficient credits")
        self.need, self.balance = need, balance


def _gc_reservations(prof):
    """清掉过期的预扣记录。请求成功后不再回写，记录只是占位，过期即视为已确认"""
    r = prof.get("reserved")
    if isinstance(r, dict) and r:
        now = _time.time()
        for k in [k for k, v in r.items() if not isinstance(v, dict) or now - float(v.get("t") or 0) > STUDIO_RESERVE_TTL]:
            r.pop(k, None)
    if not r:
        prof.pop("reserved", None)


def _credit_log(prof, delta, kind, note="", balance=None):
    log = prof.setdefault("credit_log", [])
    log.append({"t": int(_time.time()), "delta": int(delta), "kind": kind,
                "note": str(note or "")[:60],
                "balance": int(balance if balance is not None else prof.get("credits") or 0)})
    del log[:-200]


def _mutate_data(fn):
    """读最新 data.json → fn(data) 就地修改 → 写回；写冲突时基于最新内容重新应用 fn。
    fn 抛异常 = 放弃本次修改（不写）。"""
    last = None
    for attempt in range(5):
        with _MUTATE_LOCK:
            fresh = _copy.deepcopy(data_read(force=True))
            with _DATA_LOCK:
                sha = _DATA_CACHE["sha"]
            out = fn(fresh)
            body = {"message": "update user data",
                    "content": _b64.b64encode(json.dumps(fresh, ensure_ascii=False).encode()).decode(),
                    "sha": sha}
            try:
                r = _gh(f"/repos/{DATA_REPO}/contents/data.json", method="PUT", body=body)
            except Exception as e:
                last = e
                continue
            with _DATA_LOCK:
                _DATA_CACHE.update(sha=r["content"]["sha"], data=fresh, ts=_time.time())
            return out
    raise last


class _NoUser(Exception):
    pass


def _mutate_user(name, fn, create=False):
    """改一个用户的资料：fn(profile) 就地修改并返回结果。用户不存在时返回 None 且不写（create=True 则新建）"""
    box = {}

    def apply(d):
        users = d.setdefault("users", {})
        prof = users.get(name)
        if not isinstance(prof, dict):
            if not create:
                raise _NoUser()
            prof = {}
        _gc_reservations(prof)
        box["out"] = fn(prof)
        users[name] = prof

    try:
        _mutate_data(apply)
    except _NoUser:
        return None
    return box.get("out")


def _studio_cfg():
    c = data_config().get("studio")
    return c if isinstance(c, dict) else {}


def _welcome_gift(provider):
    """注册赠送的积分：第三方登录（邮箱已验证）送 welcome_credits，账密注册送 welcome_local"""
    c = _studio_cfg()
    try:
        raw = c.get("welcome_credits", 40) if provider != "local" else (c.get("welcome_local") or 0)
        return max(0, int(raw))
    except (TypeError, ValueError):
        return 0


def _new_profile(provider, email="", pass_hash=""):
    """新用户资料（含注册赠送的积分与流水）"""
    prof = {"pass_hash": pass_hash or generate_password_hash(_secrets.token_hex(16)),
            "paid": False, "credits": 0, "created": int(_time.time()), "provider": provider}
    if email:
        prof["email"] = email
    gift = _welcome_gift(provider)
    if gift:
        prof["credits"] = gift
        _credit_log(prof, gift, "signup", STUDIO_CREDIT_KINDS["signup"][0], gift)
    return prof


def _ensure_user(name, provider, email=""):
    """第三方首次登录即注册；已存在则不动"""
    _mutate_user(name, lambda p: p.update(_new_profile(provider, email)) if not p else None, create=True)


@app.post("/api/auth/register")
def auth_register():
    d = request.get_json(silent=True) or {}
    name = (d.get("username") or "").strip()
    pwd = d.get("password") or ""
    if not (3 <= len(name) <= 20):
        return jsonify(error=_e("Username must be 3-20 characters", "Username must be 3-20 characters", _lang())), 400
    if len(pwd) < 6:
        return jsonify(error=_e("Password must be at least 6 characters", "Password must be at least 6 characters", _lang())), 400
    if name in _users():
        return jsonify(error=_e("Username already taken", "Username already taken", _lang())), 409

    class _Taken(Exception):
        pass

    def create(p):
        if p:
            raise _Taken()
        p.update(_new_profile("local", "", generate_password_hash(pwd)))

    try:
        _mutate_user(name, create, create=True)
    except _Taken:
        return jsonify(error=_e("Username already taken", "Username already taken", _lang())), 409
    session["uid"] = name
    return jsonify(ok=True, user={"name": name, "paid": False})


@app.post("/api/auth/login")
def auth_login():
    d = request.get_json(silent=True) or {}
    name = (d.get("username") or "").strip()
    pwd = d.get("password") or ""
    prof = _find_user(name)
    if not prof or not check_password_hash(prof.get("pass_hash", ""), pwd):
        return jsonify(error=_e("Wrong username or password", "Wrong username or password", _lang())), 401
    session["uid"] = name
    return jsonify(ok=True, user={"name": name, "paid": bool(prof.get("paid"))})


@app.post("/api/auth/logout")
def auth_logout():
    session.pop("uid", None)
    return jsonify(ok=True)


def _studio_caps():
    """拉片台的能力开关（决定前端显示哪些入口）。不含任何密钥"""
    p = _studio_platform()
    c = _studio_cfg()
    cfg = data_config()
    oauth = [k for k in ("google", "github") if (cfg.get(k) or {}).get("client_id")]
    image = str(c.get("topup_image") or "").strip()
    if not image.lower().startswith(("http://", "https://")):
        image = ""
    return {
        "platform": {"enabled": bool(p), "kind": p["kind"] if p else None,
                     "model": p["model"] if p else None,
                     "asr": bool(p and str(c.get("asr_base_url") or "").strip())},
        "oauth": oauth,
        "welcome": _welcome_gift("oauth" if oauth else "local"),
        "welcome_local": _welcome_gift("local"),
        "topup": {"note": str(c.get("topup_note") or "").strip()[:300],
                  "price": str(c.get("topup_price") or "").strip()[:120],
                  "image": image},
    }


@app.get("/api/studio/me")
def studio_me():
    """拉片台登录态 + 积分余额 + 能力开关。Google / GitHub / 账号密码登录都在这里汇合"""
    uid = session.get("uid")
    if uid:
        data_read(force=True)            # 余额要准：不走 10 秒缓存
    prof = _find_user(uid) if uid else None
    if uid and not prof:
        session.pop("uid", None)
    if not prof:
        return jsonify(user=None, caps=_studio_caps())
    return jsonify(
        user={"name": uid,
              "provider": prof.get("provider", "local"),
              "credits": int(prof.get("credits") or 0),
              "credit_log": [{k: r.get(k) for k in ("t", "delta", "kind", "note", "balance") if k in r}
                             for r in (prof.get("credit_log") or [])[-100:]],
              "email": prof.get("email") or ""},
        caps=_studio_caps())


@app.post("/api/studio/credits/grant")
def studio_credits_grant():
    """管理员充值：body {user, amount, note}，amount 为负表示扣回。需要管理员会话或 ADMIN_TOKEN"""
    d = request.get_json(silent=True) or {}
    token = (request.headers.get("x-admin-token") or "").strip()
    admin_ok = bool(token) and token == os.environ.get("ADMIN_TOKEN", "")
    if not admin_ok:
        admin_ok = session.get("admin") is True
    target = str(d.get("user") or "").strip()
    try:
        amount = int(d.get("amount") or 0)
    except (TypeError, ValueError):
        amount = 0
    note = str(d.get("note") or "").strip()[:60]
    if not admin_ok:
        return jsonify(error="forbidden"), 403
    if not target or not amount or abs(amount) > 1000000:
        return jsonify(error="bad request"), 400

    def apply(p):
        bal = int(p.get("credits") or 0) + amount
        p["credits"] = bal
        _credit_log(p, amount, "topup" if amount > 0 else "admin", note, bal)
        return bal

    try:
        bal = _mutate_user(target, apply)
    except Exception as e:
        print(f"STUDIO GRANT FAILED {target}: {e}", flush=True)
        return jsonify(error="save failed, try again"), 503
    if bal is None:
        return jsonify(error="no such user"), 404
    return jsonify(ok=True, credits=bal)


@app.get("/api/me")
def api_me():
    uid = session.get("uid")
    prof = _find_user(uid) if uid else None
    if uid and not prof:
        session.pop("uid", None)
        uid = None
    providers = []
    if (data_config().get("github") or {}).get("client_id"):
        providers.append("github")
    g_cid = (data_config().get("google") or {}).get("client_id") or ""
    if g_cid:
        providers.append("google")
    ad = data_config().get("ad") or {}
    if not ad.get("enabled"):
        ad = {}
    return jsonify(
        user=({"name": uid, "paid": bool(prof.get("paid"))} if prof else None),
        paid_required=bool(_cfg_get("paid_required", False)),
        price=_cfg_get("price", 9.9),
        oauth=providers,
        oauth_ids={"google": g_cid} if g_cid else {},
        ad=ad)


def _rq_get_img(url):
    import requests as _rq
    r = _rq.get(url, timeout=30,
                headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/125.0",
                         "Referer": "https://www.douyin.com/"})
    r.raise_for_status()
    return r.content


def _tikwm_resolve(url):
    """tikwm.com 第三方解析：TikTok + Douyin（抖音）无水印直链。
    优先走 Cloudflare Worker 中转（机房 IP 被 tikwm 风控）；失败再直连重试 + 镜像域名。"""
    import time as _t2

    # 1) Cloudflare Worker 中转（CF 出口不受 tikwm 机房 IP 风控）
    try:
        req = urllib.request.Request(
            "https://vd-resolver.jiangpack2026.workers.dev/resolve?k=vd-resolver-2026&u="
            + urllib.parse.quote(url, safe=""),
            headers={"User-Agent": "video-downloader", "Accept": "application/json"})
        r0 = json.loads(urllib.request.urlopen(req, timeout=35).read())
        if r0.get("code") == 0 and r0.get("data"):
            r = r0
            d = r["data"]
            direct = {}
            if d.get("hdplay"):
                direct["hd"] = d["hdplay"]
            if d.get("play"):
                direct.setdefault("hd", d["play"])
                direct["sd"] = d["play"]
            if d.get("wmplay"):
                direct["wm"] = d["wmplay"]
            if d.get("music"):
                direct["mp3"] = d["music"]
            images = [img.get("url") for img in (d.get("images") or []) if img.get("url")]
            if not direct and images:
                return {"title": d.get("title") or "", "direct": {}, "images": images,
                        "thumbnail": images[0], "duration": d.get("duration")}
            if not direct:
                return None
            return {"title": d.get("title") or "", "direct": direct, "images": images,
                    "thumbnail": d.get("origin_cover") or d.get("cover") or "",
                    "duration": d.get("duration")}
    except Exception:
        pass

    # 2) 直连 tikwm（重试 3 次 + 镜像域名）
    hosts = ["https://www.tikwm.com", "https://tikwm.com", "https://tikwm.org"]
    r = None
    for attempt in range(3):
        host = hosts[attempt % len(hosts)]
        try:
            req = urllib.request.Request(
                host + "/api/?url=" + urllib.parse.quote(url, safe="") + "&hd=1",
                headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/125.0",
                         "Referer": host + "/",
                         "Accept": "application/json"})
            r = json.loads(urllib.request.urlopen(req, timeout=20).read())
            if r.get("code") == 0 and r.get("data"):
                break
            # code!=0（限流/风控）→ 换下一个域名重试
            r = None
        except Exception:
            r = None
        _t2.sleep(0.8)
    if not r or not r.get("data"):
        return None
    try:
        d = r["data"]
        direct = {}
        if d.get("hdplay"):
            direct["hd"] = d["hdplay"]
        if d.get("play"):
            direct.setdefault("hd", d["play"])
            direct["sd"] = d["play"]
        if d.get("wmplay"):
            direct["wm"] = d["wmplay"]
        if d.get("music"):
            direct["mp3"] = d["music"]
        images = [img.get("url") for img in (d.get("images") or []) if img.get("url")]
        if not direct and images:
            return {"title": d.get("title") or "", "direct": {}, "images": images,
                    "thumbnail": images[0], "duration": d.get("duration")}
        if not direct:
            return None
        return {"title": d.get("title") or "", "direct": direct,
                "images": images,
                "thumbnail": d.get("origin_cover") or d.get("cover") or "",
                "duration": d.get("duration")}
    except Exception:
        return None


def _fmt_rate_size(bps, size):
    """码率/体积人类可读：2000000bps + 13107200B → "2M · 12.5MB"""
    def rb(x):
        if x >= 1e9:
            return f"{x/1e9:.1f}".rstrip("0").rstrip(".") + "Gbps"
        if x >= 1e6:
            return f"{x/1e6:.1f}".rstrip("0").rstrip(".") + "M"
        return f"{x/1e3:.0f}K"
    out = rb(bps)
    if size:
        mb = size / 1048576
        out += " · " + (f"{mb/1024:.2f}G" if mb >= 1024 else f"{mb:.1f}MB")
    return out


def _cd_header(safe, ext):
    """RFC 5987 双文件名头：HTTP 头只允许 latin-1，非 ASCII（日文/中文标题）必须走
    filename* 扩展，否则 WSGI 抛 UnicodeEncodeError → 函数 500。"""
    from urllib.parse import quote as _uq
    ascii_name = safe.encode("ascii", "ignore").decode().strip().strip(".") or "video"
    ascii_name = re.sub(r'[\\/:*?"<>|#]+', "_", ascii_name)[:60]
    utf8_name = re.sub(r'[\\/:*?"<>|#]+', "_", str(safe))[:60] or "video"
    return ('attachment; filename="' + ascii_name + "." + ext + '"; '
            "filename*=UTF-8''" + _uq(utf8_name) + "." + ext)


def _upstream_headers(u):
    """按直链域名构造防盗链请求头：抖音/TikTok CDN 必须 Referer，且要求 Range 请求。"""
    host = (urllib.parse.urlparse(u).hostname or "").lower()
    h = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0"}
    if "douyin" in host or "iesdouyin" in host or "douyinvod" in host or "zjcdn" in host:
        h["Referer"] = "https://www.douyin.com/"
    elif "tikwm" in host:
        h["Referer"] = "https://www.tikwm.com/"
    elif "mirrorakam" in host or "bilivideo" in host or "bilibili" in host or "hdslb" in host:
        h["Referer"] = "https://www.bilibili.com/"   # B站视频CDN（含akam镜像）
    elif "tiktok" in host or "akamaized" in host or "byteoversea" in host or "muscdn" in host or "musical" in host:
        h["Referer"] = "https://www.tiktok.com/"
    h["Range"] = "bytes=0-"
    return h


@app.get("/api/stream")
def api_stream():
    """第三方直链的代理流：服务端拉流转发给浏览器（带下载文件名）"""
    u = (request.args.get("u") or "").strip()
    name = (request.args.get("name") or "video").strip()[:80]
    ext = (request.args.get("ext") or "mp4").strip()[:6]
    if not u.startswith(("http://", "https://")):
        return jsonify(error="invalid url"), 400
    host = urllib.parse.urlparse(u).hostname or ""
    if host in ("localhost", "127.0.0.1", "0.0.0.0", "169.254.169.254") or \
       host.endswith(".internal") or re.match(r"^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\.", host):
        return jsonify(error="blocked"), 400
    safe = re.sub(r'[\\/:*?"<>|]', "_", name)
    import requests as _rq
    try:
        up = _rq.get(u, stream=True, timeout=(15, 300), headers=_upstream_headers(u))
        up.raise_for_status()
    except Exception as ex:
        return jsonify(error=f"fetch failed: {str(ex)[:120]}"), 502
    ctype = up.headers.get("Content-Type") or ("audio/mpeg" if ext == "mp3" else "video/mp4")
    if "html" in ctype.lower():
        ctype = "video/mp4" if ext != "mp3" else "audio/mpeg"
    def gen():
        try:
            for chunk in up.iter_content(65536):
                if chunk:
                    yield chunk
        finally:
            up.close()
    return Response(stream_with_context_wrap(gen()), mimetype=ctype,
                    headers={"Content-Disposition": _cd_header(safe, ext),
                             "Cache-Control": "no-store"})


@app.get("/api/zip")
def api_zip():
    """图集打包：多图服务端拉取 → 内存 ZIP → 浏览器下载"""
    import io
    import zipfile as _zipmod
    import requests as _rq
    urls = [u for u in request.args.getlist("u") if u.startswith(("http://", "https://"))]
    name = re.sub(r'[\/:*?"<>|]', "_", (request.args.get("name") or "gallery").strip())[:70]
    if not urls:
        return jsonify(error="no urls"), 400
    if len(urls) > 60:
        return jsonify(error="too many images"), 400
    buf = io.BytesIO()
    ok_cnt = 0
    with _zipmod.ZipFile(buf, "w", _zipmod.ZIP_DEFLATED) as zf:
        for i, u in enumerate(urls):
            try:
                r = _rq.get(u, timeout=(15, 60),
                            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/125.0",
                                     "Referer": "https://www.douyin.com/"})
                r.raise_for_status()
                ext = ".jpg"
                ct = (r.headers.get("Content-Type") or "").lower()
                if "png" in ct: ext = ".png"
                elif "webp" in ct: ext = ".webp"
                zf.writestr(f"{i+1:02d}{ext}", r.content)
                ok_cnt += 1
            except Exception:
                continue
    if ok_cnt == 0:
        return jsonify(error="all images failed"), 502
    buf.seek(0)
    return Response(buf, mimetype="application/zip",
                    headers={"Content-Disposition": _cd_header(name, "zip"),
                             "Cache-Control": "no-store"})


def _safe_next(value):
    """OAuth 完成后的站内跳转目标：只接受以单个 / 开头的相对路径（防开放重定向）"""
    v = str(value or "").strip()
    plain = not any(ord(ch) < 33 or ch == "\\" for ch in v)
    if v.startswith("/") and not v.startswith("//") and plain:
        return v
    return "/"


@app.get("/oauth/google/login")
def google_oauth_login():
    cfg = data_config().get("google") or {}
    cid = cfg.get("client_id") or ""
    if not cid:
        return jsonify(error="Google login is not configured yet"), 501
    state = _secrets.token_hex(16) + "|" + _safe_next(request.args.get("next"))
    session["g_state"] = state
    host = request.host_url.rstrip("/")
    q = urllib.parse.urlencode({
        "client_id": cid, "redirect_uri": host + "/oauth/google/callback",
        "response_type": "code", "scope": "openid email profile", "state": state,
    })
    return redirect("https://accounts.google.com/o/oauth2/v2/auth?" + q)


@app.route("/oauth/google/callback")
def google_oauth_callback():
    code = request.args.get("code")
    state = request.args.get("state", "")
    cfg = data_config().get("google") or {}
    nxt = _safe_next(state.split("|", 1)[1] if "|" in (state or "") else "/")
    back = lambda ok: redirect(nxt + ("&" if "?" in nxt else "?") + "oauth=" + ("ok" if ok else "err"))  # noqa: E731
    if not code or not state or state.split("|", 1)[0] != str(session.get("g_state", "")).split("|", 1)[0] or not cfg.get("client_id"):
        return back(False)
    session.pop("g_state", None)
    try:
        body = urllib.parse.urlencode({
            "client_id": cfg["client_id"], "client_secret": cfg.get("client_secret", ""),
            "code": code, "grant_type": "authorization_code",
            "redirect_uri": request.host_url.rstrip("/") + "/oauth/google/callback",
        }).encode()
        req = urllib.request.Request("https://oauth2.googleapis.com/token",
                                     data=body, method="POST")
        tok = json.loads(urllib.request.urlopen(req, timeout=30).read())
        id_token = tok.get("id_token") or ""
        if not id_token:
            return back(False)
        payload = id_token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        info = json.loads(_b64.urlsafe_b64decode(payload))
        email = info.get("email") or ""
        if not email or info.get("email_verified") is False:
            return back(False)
        _ensure_user(email, "google", email)      # 首次登录即注册（带注册赠送积分）
        session["uid"] = email
        return back(True)
    except Exception:
        return back(False)


@app.post("/api/auth/google/onetap")
def google_onetap():
    """Google 一键登录（GIS 按钮/One Tap 回传 ID Token）：tokeninfo 校验 → 首次登录即注册"""
    d = request.get_json(silent=True) or {}
    cred = (d.get("credential") or "").strip()
    cid = (data_config().get("google") or {}).get("client_id") or ""
    if not cid:
        return jsonify(error=_e("Google 登录未配置", "Google sign-in is not configured", _lang())), 501
    if not cred:
        return jsonify(error="missing credential"), 400
    try:
        info = json.loads(urllib.request.urlopen(
            "https://oauth2.googleapis.com/tokeninfo?id_token=" + urllib.parse.quote(cred),
            timeout=30).read())
    except Exception:
        return jsonify(error=_e("Google 登录校验失败，请重试", "Google sign-in verification failed, please retry", _lang())), 401
    try:
        if int(info.get("exp") or 0) < int(_time.time()):
            raise ValueError
    except ValueError:
        return jsonify(error=_e("登录已过期，请重试", "Session expired, please retry", _lang())), 401
    if info.get("aud") != cid or \
       str(info.get("iss") or "") not in ("accounts.google.com", "https://accounts.google.com"):
        return jsonify(error=_e("Google 登录校验失败，请重试", "Google sign-in verification failed, please retry", _lang())), 401
    email = info.get("email") or ""
    if not email or info.get("email_verified") is False:
        return jsonify(error=_e("该 Google 账号邮箱未验证，无法登录", "This Google account email is not verified", _lang())), 401
    _ensure_user(email, "google", email)      # 首次登录即注册（带注册赠送积分）
    session["uid"] = email
    prof = _find_user(email) or {}
    return jsonify(ok=True, user={"name": email, "paid": bool(prof.get("paid"))})


@app.get("/oauth/github/login")
def gh_oauth_login():
    try:
        return _gh_login_impl()
    except Exception:
        import traceback
        tb = traceback.format_exc()[-800:]
        print("GH LOGIN ERROR:", tb, flush=True)
        return jsonify(error="GH LOGIN TRACEBACK: " + tb.replace(chr(10), " | ")), 500


def _gh_login_impl():
    cfg = data_config().get("github") or {}
    cid = cfg.get("client_id") or ""
    if not cid:
        return jsonify(error="GitHub login is not configured yet"), 501
    state = _secrets.token_hex(16) + "|" + _safe_next(request.args.get("next"))
    session["gh_state"] = state
    host = request.host_url.rstrip("/")
    q = urllib.parse.urlencode({"client_id": cid, "redirect_uri": host + "/oauth/github/callback",
                        "scope": "read:user user:email", "state": state})
    return redirect("https://github.com/login/oauth/authorize?" + q)


@app.route("/oauth/github/callback")
def gh_oauth_callback():
    code = request.args.get("code")
    state = request.args.get("state", "")
    cfg = data_config().get("github") or {}
    nxt = _safe_next(state.split("|", 1)[1] if "|" in (state or "") else "/")
    back = lambda ok: redirect(nxt + ("&" if "?" in nxt else "?") + "oauth=" + ("ok" if ok else "err"))  # noqa: E731
    if not code or not state or state.split("|", 1)[0] != str(session.get("gh_state", "")).split("|", 1)[0] or not cfg.get("client_id"):
        return back(False)
    session.pop("gh_state", None)
    try:
        body = urllib.parse.urlencode({"client_id": cfg["client_id"],
                               "client_secret": cfg.get("client_secret", ""),
                               "code": code}).encode()
        req = urllib.request.Request("https://github.com/login/oauth/access_token",
                                     data=body, method="POST",
                                     headers={"Accept": "application/json",
                                              "User-Agent": "video-downloader"})
        tok = json.loads(urllib.request.urlopen(req, timeout=30).read()).get("access_token") or ""
        if not tok:
            return back(False)
        h = {"Authorization": "Bearer " + tok, "Accept": "application/json",
             "User-Agent": "video-downloader"}
        uinfo = json.loads(urllib.request.urlopen(
            urllib.request.Request("https://api.github.com/user", headers=h), timeout=30).read())
        email = uinfo.get("email") or ""
        if not email:
            emails = json.loads(urllib.request.urlopen(
                urllib.request.Request("https://api.github.com/user/emails", headers=h),
                timeout=30).read())
            email = next((x["email"] for x in emails if x.get("primary")), "")
        email = email or (uinfo.get("login") or "")
        if not email:
            return back(False)
        _ensure_user(email, "github", email)      # 首次登录即注册（带注册赠送积分）
        session["uid"] = email
        return back(True)
    except Exception:
        return back(False)


# ---------------- GitHub one-click setup (App Manifest) ----------------

@app.get("/oauth/github/setup")
def gh_setup():
    host = request.host_url.rstrip("/")
    manifest = {
        "name": "Video Downloader Login",
        "url": host + "/",
        "hook_attributes": {"url": host + "/oauth/github/hook", "active": False},
        "redirect_url": host + "/oauth/github/setup/callback",
        "callback_urls": sorted({host + "/oauth/github/callback"}),
        "setup_url": host + "/",
        "public": True,
        "request_oauth_user_on_install": True,
        "default_permissions": {},
    }
    mjson = json.dumps(manifest, separators=(",", ":"))
    html = (
        '<!doctype html><meta charset="utf-8"><title>Redirecting to GitHub...</title>'
        '<body style="font-family:sans-serif;background:#0d1117;color:#e6edf3;'
        'display:grid;place-items:center;height:100vh"><div style="text-align:center">'
        '<p style="font-size:16px">Redirecting to GitHub...</p>'
        '<p style="color:#8b949e;font-size:13px">Click the green "Create GitHub App" button, '
        'you will be returned here automatically.</p></div>'
        '<form id="f" method="post" action="https://github.com/settings/apps/new">'
        '<input type="hidden" name="manifest" value="'
        + _b64.b64encode(mjson.encode()).decode() + '"></form>'
        '<script>document.getElementById("f").submit()</script></body>')
    return Response(html, mimetype="text/html")


@app.route("/oauth/github/setup/callback")
def gh_setup_callback():
    code = request.args.get("code")
    if not code:
        return redirect("/?oauth=err")
    req = urllib.request.Request(
        "https://api.github.com/app-manifests/" + code + "/conversions",
        data=b"{}", method="POST",
        headers={"Accept": "application/json", "User-Agent": "video-downloader"})
    try:
        appinfo = json.loads(urllib.request.urlopen(req, timeout=30).read())
    except Exception:
        return redirect("/?oauth=err")
    cid = appinfo.get("client_id") or ""
    csec = appinfo.get("client_secret") or ""
    if not (cid and csec):
        return redirect("/?oauth=err")
    d = data_read()
    c = d.setdefault("config", {})
    gh = c.get("github") if isinstance(c.get("github"), dict) else {}
    gh = gh or {}
    gh.update({"client_id": cid, "client_secret": csec})
    c["github"] = gh
    data_write(d)
    return redirect("/?oauth=ghsetup")


@app.post("/api/parse")
def api_parse():
    data = request.get_json(silent=True) or {}
    url = (data.get("url") or "").strip()
    lang = "en" if (request.headers.get("X-UI-Lang") or "").lower().startswith("en") else "zh"
    if not url:
        return jsonify(error=_e("请输入网址", "Please enter a URL", lang)), 400
    if BLOCK_RE.search(url):
        return jsonify(error=_e(
            "小红书/快手暂不支持云端解析（平台强制登录+签名风控），已支持：抖音/TikTok/YouTube/Twitter 等",
            "Xiaohongshu/Kuaishou are not supported in cloud edition", 400)), 400

    # 抖音/TikTok 图集（images only）→ 服务端打包 ZIP 直接下载
    if (DOUYIN_RE.search(url) or re.search(r"tiktok\.com", url, re.I)) and request.args.get("zip") == "1":
        tk = _tikwm_resolve(url) or {}
        imgs = tk.get("images") or []
        if imgs:
            import io
            import zipfile as _zipmod
            buf = io.BytesIO()
            with _zipmod.ZipFile(buf, "w", _zipmod.ZIP_DEFLATED) as zf:
                for i, iu in enumerate(imgs):
                    try:
                        rr = _rq_get_img(iu)
                        zf.writestr(f"{i+1:02d}.jpg", rr)
                    except Exception:
                        continue
            buf.seek(0)
            safe = re.sub(r'[\\/:*?"<>|]', "_", url)[:60]
            return Response(buf, mimetype="application/zip",
                            headers={"Content-Disposition": _cd_header(safe + "-images", "zip")})

    # 哔哩哔哩：WAF 封 Vercel 机房 IP（网页 412），改走未封锁的
    # pagelist + playurl(platform=html5) API 链，免登录拿 360P/720P 直链
    if BILI_RE.search(url):
        try:
            return _bili_parse_impl(url, lang)
        except _BiliError as e:
            return jsonify(error=_e(str(e), str(e), lang)), 400
        except Exception:
            return jsonify(error=_e("哔哩哔哩解析暂时不可用，请稍后重试",
                                    "Bilibili parsing temporarily unavailable, retry later", lang)), 502

    # 抖音 / TikTok：优先 tikwm 第三方解析（无水印直链，绕开双平台风控）
    if DOUYIN_RE.search(url) or re.search(r"tiktok\.com", url, re.I):
        tk = _tikwm_resolve(url)
        if tk and tk.get("images") and not tk.get("direct"):
            return jsonify(type="gallery", thirdparty=True, id="",
                           title=tk.get("title") or "(图集)",
                           uploader="", duration=None,
                           extractor="抖音/TikTok 图集", webpage_url=url,
                           thumbnail=tk["images"][0], images=tk["images"],
                           formats=[], has_ffmpeg=False)
        if tk:
            direct = tk["direct"]
            fmts = []
            if direct.get("hd"):
                fmts.append({"format_id": "hd", "ext": "mp4", "label": "无水印高清"})
            if direct.get("sd") and direct.get("sd") != direct.get("hd"):
                fmts.append({"format_id": "sd", "ext": "mp4", "label": "无水印标清"})
            if direct.get("wm"):
                fmts.append({"format_id": "wm", "ext": "mp4", "label": "带水印"})
            if direct.get("mp3"):
                fmts.append({"format_id": "mp3", "ext": "mp3", "label": "音频 MP3"})
            return jsonify(type="video", thirdparty=True, id="",
                           title=tk["title"] or "(video)",
                           uploader="", duration=tk.get("duration"),
                           extractor="TikTok/抖音", webpage_url=url,
                           thumbnail=tk.get("thumbnail") or "",
                           formats=fmts, direct=direct, has_ffmpeg=False)
        # tikwm 失败（抖音场景常见）→ 回退公共 hybrid API 实例
        try:
            import requests as _rq2
            sess2 = _rq2.Session()
            sess2.headers.update({"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/125.0 Safari/537.36"})
            res2 = sess2.get("https://lvhomeproxy2.dpdns.org/api/hybrid/video_data",
                             params={"url": url, "minimal": False}, timeout=40)
            d2 = res2.json()
            if d2.get("code") == 2000 and d2.get("data"):
                dd = d2["data"]
                v2 = dd.get("video") or {}
                brs = v2.get("bit_rate") or []
                brs.sort(key=lambda x: x.get("bit_rate") or 0, reverse=True)
                fmts2 = []
                for b in brs[:6]:
                    g = b.get("play_addr") or {}
                    u2 = (g.get("url_list") or [""])[0]
                    if u2:
                        kbps = b.get("bit_rate") or 0
                        fmts2.append({"format_id": "bit" + str(b.get("bit_rate")),
                                      "ext": "mp4", "url": u2,
                                      "label": _fmt_rate_size(kbps, b.get("data_size")),
                                      "filesize": b.get("data_size")})
                mu = ""
                try:
                    mu = ((dd.get("music") or {}).get("play_url") or {}).get("url_list", [""])[0]
                except Exception:
                    pass
                if mu:
                    fmts2.append({"format_id": "mp3", "ext": "mp3", "url": mu,
                                  "label": "音频 MP3", "filesize": None})
                cover = ""
                try:
                    cover = str(((dd.get("video") or {}).get("cover") or {}).get("url_list", [""])[0])
                except Exception:
                    pass
                if fmts2:
                    return jsonify(type="video", thirdparty=True, id=dd.get("aweme_id") or "",
                                   title=dd.get("desc") or "(video)",
                                   uploader=str((dd.get("author") or {}).get("nickname") or ""),
                                   duration=int(v2.get("duration") or 0) // 1000,
                                   extractor="抖音", webpage_url=url,
                                   thumbnail=cover, formats=fmts2,
                                   direct={"play": ((v2.get("play_addr") or {}).get("url_list") or [""])[0]},
                                   has_ffmpeg=False)
                # 无视频档位 → 尝试图集（data.images）
                imgs = [i.get("url") for i in (dd.get("images") or []) if i.get("url")]
                if imgs:
                    return jsonify(type="gallery", thirdparty=True, id=dd.get("aweme_id") or "",
                                   title=dd.get("desc") or "(图集)",
                                   uploader=str((dd.get("author") or {}).get("nickname") or ""),
                                   duration=None,
                                   extractor="抖音图集", webpage_url=url,
                                   thumbnail=imgs[0], images=imgs,
                                   formats=[], has_ffmpeg=False)
        except Exception:
            pass

    # proxy 仅作用于 YouTube（走后台配置的住宅代理过谷歌风控）；其余站点强制直连（绕开系统代理）
    opts = {"quiet": True, "no_warnings": True, "noplaylist": True, "skip_download": True,
            "proxy": _yt_proxy() if _is_yt(url) else ""}
    if DOUYIN_RE.search(url):
        cf = douyin_cookie_file()
        if cf:
            opts["cookiefile"] = cf
    if re.search(r"youtube\.com|youtu\.be", url, re.I):
        cf = cookies_file()   # YouTube 登录态（COOKIES 环境变量），过人机验证墙
        if cf:
            opts["cookiefile"] = cf
            opts.update(_yt_runtime_opts())
    try:
        with yt_dlp.YoutubeDL(opts) as y:
            info = y.extract_info(url, download=False)
    except Exception as ex:
        return jsonify(error=_friendly(str(ex), lang)), 502

    if info.get("_type") == "playlist":
        entries = [{"id": e.get("id") or "", "title": e.get("title") or "",
                    "url": e.get("url") or e.get("webpage_url") or e.get("id") or ""}
                   for e in (info.get("entries") or [])[:100] if e]
        return jsonify(type="playlist", title=info.get("title") or "Playlist",
                       count=len(entries), entries=entries)

    # 抖音/TikTok：第三方全失败且 yt-dlp 只拿到纯音频（平台对机房 IP 的风控特征）
    # → 明确报错，避免渲染出没有视频可下载的坏卡片
    if (DOUYIN_RE.search(url) or re.search(r"tiktok\.com", url, re.I)) and \
       not any((f.get("vcodec") or "none") not in ("none", "", None) for f in (info.get("formats") or [])):
        return jsonify(error=_e(
            "解析源暂时不可用（平台风控/限流），请稍后重试或换个链接",
            "Parsing source temporarily unavailable (rate-limited), please retry later", lang)), 502

    fmts = []
    for f in info.get("formats") or []:
        vc = f.get("vcodec") or "unknown"
        ac = f.get("acodec") or "unknown"
        if vc == "none" and ac == "none":
            continue
        size = f.get("filesize") or f.get("filesize_approx")
        fmts.append({
            "format_id": str(f.get("format_id")),
            "ext": f.get("ext") or "?",
            "resolution": f.get("resolution") or (None if vc != "none" else "audio"),
            "height": f.get("height"), "fps": f.get("fps"),
            "vcodec": vc if vc != "none" else None,
            "acodec": ac if ac != "none" else None,
            "filesize": int(size) if size else None, "tbr": f.get("tbr"),
            "note": f.get("format_note") or "",
        })
    return jsonify(type="video", id=info.get("id", ""),
                   title=info.get("title") or "(untitled)",
                   uploader=info.get("uploader") or info.get("channel") or "",
                   duration=info.get("duration"),
                   extractor=info.get("extractor_key") or "",
                   webpage_url=info.get("webpage_url") or url,
                   thumbnail=info.get("thumbnail") or "",
                   formats=fmts, has_ffmpeg=bool(ffmpeg_path()),
                   cloud=True)


class _BiliError(Exception):
    pass


_BILI_HDRS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0 Safari/537.36",
              "Referer": "https://www.bilibili.com/", "Accept": "application/json"}


# ---------------- 文案提取：平台字幕优先；没有字幕 → 抽音频 → 平台 AI 语音转文字 ----------------

_YT_SUB_LANGS = ["zh-Hans", "zh-CN", "zh-TW", "zh-Hant", "zh", "en", "ja", "ko", "ru", "es", "vi", "th"]


def _cjk_join(lines):
    """中文文案直接拼接（无空格），西文用空格"""
    joined = "".join(lines) if re.search(r"[\u4e00-\u9fff]", "".join(lines)) else " ".join(lines)
    return re.sub(r"[ \t]+", " ", joined).strip()


def _yt_sub_text(subs, langs):
    """从 yt-dlp 字幕表里挑语言并抓取解析成纯文本（json3 优先，vtt/srv 兜底）"""
    for code in langs:
        for f in subs.get(code) or []:
            ext, fu = f.get("ext"), f.get("url") or ""
            if ext not in ("json3", "srv3", "vtt", "srv1", "srv2") or not fu:
                continue
            try:
                raw = urllib.request.urlopen(fu, timeout=30).read().decode("utf-8", "ignore")
            except Exception:
                continue
            if ext == "json3":
                try:
                    lines = []
                    for e in json.loads(raw).get("events") or []:
                        t = "".join(str(s.get("utf8") or "") for s in (e.get("segs") or []))
                        t = t.replace("\n", " ").strip()
                        if t and (not lines or t != lines[-1]):   # 自动字幕滚动窗口去重
                            lines.append(t)
                    return _cjk_join(lines)
                except Exception:
                    return ""
            raw = re.sub(r"<[^>]+>", "", raw)
            lines = []
            for line in raw.splitlines():
                line = line.strip()
                if not line or "-->" in line or \
                   line.startswith(("WEBVTT", "Kind:", "Language:", "NOTE", "Align:", "Line:", "Position:")) or \
                   re.match(r"^\d+$", line):
                    continue
                if not lines or line != lines[-1]:
                    lines.append(line)
            return _cjk_join(lines)
    return ""


def _yt_caption_text(url):
    """YouTube：抓手动字幕 → 自动字幕（原语言优先，其次翻译表）→ (标题, 文本, 方式, 时长)"""
    opts = {"quiet": True, "no_warnings": True, "noplaylist": True, "skip_download": True,
            "writeautomaticsub": True, "subtitleslangs": _YT_SUB_LANGS,
            "proxy": _yt_proxy()}
    cf = cookies_file()
    if cf:
        opts["cookiefile"] = cf
        opts.update(_yt_runtime_opts())
    with yt_dlp.YoutubeDL(opts) as y:
        info = y.extract_info(url, download=False)
    text = _yt_sub_text(info.get("subtitles") or {}, _YT_SUB_LANGS)
    via = "字幕"
    if not text:
        auto = info.get("automatic_captions") or {}
        srcl = [info.get("language") or "en"] if info.get("language") else []
        text = _yt_sub_text(auto, srcl + _YT_SUB_LANGS)
        via = "AI 字幕"
    return (info.get("title") or "", text, via, info.get("duration"))


def _bili_sub_text(bvid, cid, rq):
    """B站 AI 字幕（x/player/v2，匿名可读）：有就返回文本，没有返回空"""
    try:
        j = rq.get(f"https://api.bilibili.com/x/player/v2?bvid={bvid}&cid={cid}",
                   headers=_BILI_HDRS, timeout=20).json()
        subs = (((j.get("data") or {}).get("subtitle") or {}).get("subtitles")) or []
        for s in subs:
            su = s.get("subtitle_url") or ""
            if not su:
                continue
            if su.startswith("//"):
                su = "https:" + su
            body = rq.get(su, headers=_BILI_HDRS, timeout=20).json()
            lines = [str(x.get("content") or "").strip() for x in (body.get("body") or [])]
            lines = [l for l in lines if l]
            if lines:
                return _cjk_join(lines)
    except Exception:
        pass
    return ""


def _video_audio_b64(vurl):
    """下载视频（≤80MB）→ ffmpeg 抽 16kHz 单声道 mp3（≤5 分钟）→ base64"""
    ff = ffmpeg_path()
    if not ff:
        raise RuntimeError("服务器缺少 ffmpeg")
    import subprocess as _sp
    import tempfile as _tf
    import base64 as _b64x
    d = _tf.mkdtemp(prefix="vd_tr_")
    raw = os.path.join(d, "in.mp4")
    out = os.path.join(d, "out.mp3")
    req = urllib.request.Request(vurl, headers=_upstream_headers(vurl))
    total, cap = 0, 80 * 1024 * 1024
    with urllib.request.urlopen(req, timeout=120) as r, open(raw, "wb") as f:
        while True:
            chunk = r.read(262144)
            if not chunk:
                break
            total += len(chunk)
            if total > cap:
                raise RuntimeError("视频太大，无法提取语音")
            f.write(chunk)
    p = _sp.run([ff, "-y", "-hide_banner", "-loglevel", "error", "-i", raw,
                 "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k", "-t", "300", out],
                capture_output=True, timeout=90)
    if p.returncode != 0 or not os.path.exists(out) or os.path.getsize(out) < 1024:
        raise RuntimeError("音频提取失败")
    with open(out, "rb") as f:
        data = f.read()
    try:
        os.remove(raw)
    except Exception:
        pass
    if len(data) > 9 * 1024 * 1024:
        raise RuntimeError("音频太长，无法识别")
    return _b64x.b64encode(data).decode()


def _audio_transcript(plat, audio_b64):
    """平台 Gemini：音频 → 文字（只输出文案本身；无人声返回 NO_SPEECH）"""
    prompt = ("请把这段音频中的语音完整转成文字（视频口播文案）。要求：\n"
              "1. 只输出文案文字本身，按口语原样整理，不要添加标题、解释、备注或表情；\n"
              "2. 按语义分段；\n"
              "3. 如果音频里没有人说话，只输出：NO_SPEECH")
    body = json.dumps({
        "contents": [{"parts": [{"text": prompt},
                                {"inline_data": {"mime_type": "audio/mp3", "data": audio_b64}}]}],
        "generationConfig": {"temperature": 0.2, "maxOutputTokens": 8192},
    }, ensure_ascii=False).encode()
    status, payload = 0, b""
    for attempt in range(3):          # Gemini 偶发 503 高负载，自动重试
        try:
            status, payload = _platform_request(plat, body)
            if 200 <= status < 300 or status not in (429, 500, 503):
                break
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                j = json.loads(e.read(65536).decode("utf-8", "ignore"))
                detail = str((j.get("error") or {}).get("message") or "")[:220]
            except Exception:
                pass
            if e.code in (429, 500, 503) and attempt < 2:
                _time.sleep(3 + attempt * 4)
                continue
            raise RuntimeError(f"AI 返回 {e.code}" + ((": " + detail) if detail else "")) from e
        if attempt < 2:
            _time.sleep(3 + attempt * 4)
    if status < 200 or status >= 300:
        detail = ""
        try:
            j = json.loads(payload.decode("utf-8", "ignore"))
            detail = str((j.get("error") or {}).get("message") or "")[:160]
        except Exception:
            pass
        raise RuntimeError("AI 返回 " + str(status) + ((": " + detail) if detail else ""))
    d = json.loads(payload.decode("utf-8", "ignore"))
    parts = ((d.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []
    return "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()


@app.post("/api/transcribe")
def api_transcribe():
    """视频文案提取：YouTube/B站先抓平台字幕；抖音/TikTok（及无字幕视频）走 AI 语音识别"""
    d = request.get_json(silent=True) or {}
    url = (d.get("url") or "").strip()
    lang = _lang()
    if not url:
        return jsonify(error=_e("请输入视频链接", "Please enter a video link", lang)), 400
    if BLOCK_RE.search(url):
        return jsonify(error=_e("小红书/快手暂不支持文案提取", "Xiaohongshu/Kuaishou are not supported", lang)), 400

    # 1) YouTube：直接抓（自动）字幕，不下载视频
    if re.search(r"youtube\.com|youtu\.be", url, re.I):
        try:
            title, text, via, duration = _yt_caption_text(url)
        except Exception as ex:
            return jsonify(error=_friendly(str(ex), lang)), 502
        if not text:
            return jsonify(error=_e("该视频没有可用字幕，暂不支持提取",
                                    "No captions available for this video", lang)), 502
        return jsonify(type="transcript", title=title, text=text, via=via, duration=duration)

    title, duration, vurl, text, via = "", None, "", "", ""
    import requests as _rqb

    # 2) B站：AI 字幕接口优先；没有 → 抽音频
    if BILI_RE.search(url):
        try:
            m = re.search(r"BV[0-9A-Za-z]{10}", url)
            if not m and "b23.tv" in url:
                try:
                    rr = _rqb.get(url, headers=_BILI_HDRS, timeout=15, allow_redirects=False)
                    m = re.search(r"BV[0-9A-Za-z]{10}", rr.headers.get("Location") or "")
                except Exception:
                    pass
            if not m:
                return jsonify(error=_e("无法识别B站视频号，请使用完整的 bilibili.com 视频链接",
                                        "Cannot extract BV id — use the full bilibili.com link", lang)), 400
            bvid = m.group(0)
            pl = _rqb.get(f"https://api.bilibili.com/x/player/pagelist?bvid={bvid}",
                          headers=_BILI_HDRS, timeout=20).json()
            if pl.get("code") != 0 or not pl.get("data"):
                return jsonify(error=_e("视频不存在或已删除", "Video not found or deleted", lang)), 404
            cid = pl["data"][0].get("cid")
            title = (pl["data"][0].get("part") or bvid)[:80]
            duration = pl["data"][0].get("duration")
            text = _bili_sub_text(bvid, cid, _rqb)
            if text:
                return jsonify(type="transcript", title=title, text=text, via="字幕", duration=duration)
            hj = _rqb.get(f"https://api.bilibili.com/x/player/playurl?bvid={bvid}&cid={cid}"
                          "&qn=16&type=&otype=json&platform=html5&high_quality=1",
                          headers=_BILI_HDRS, timeout=20).json()
            if hj.get("code") == 0 and hj.get("data", {}).get("durl"):
                vurl = hj["data"]["durl"][0].get("url") or ""
                vurl = re.sub(r"&start=0(&end=\d+)?", "", vurl)   # 部分分片参数：整段下载
            if not vurl:
                return jsonify(error=_e("没有可用的音频源（可能为会员/地区限制视频）",
                                        "No accessible audio stream (possibly premium/region-locked)", lang)), 404
        except _BiliError as e:
            return jsonify(error=_e(str(e), str(e), lang)), 400
        except Exception:
            return jsonify(error=_e("哔哩哔哩文案提取暂时不可用，请稍后重试",
                                    "Bilibili transcript temporarily unavailable, retry later", lang)), 502
    # 3) 抖音 / TikTok：tikwm 无水印直链（限流时回退公共 hybrid 解析源）→ 抽音频
    elif DOUYIN_RE.search(url) or re.search(r"tiktok\.com", url, re.I):
        tk = _tikwm_resolve(url)
        dd = (tk or {}).get("direct") or {}
        vurl = dd.get("sd") or dd.get("hd") or dd.get("play") or dd.get("wm") or ""
        title = (tk or {}).get("title") or ""
        duration = (tk or {}).get("duration")
        if not vurl:
            try:   # tikwm 被限流/风控 → 公共 hybrid API 兜底
                sess2 = _rqb.Session()
                sess2.headers.update({"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/125.0 Safari/537.36"})
                d2 = sess2.get("https://lvhomeproxy2.dpdns.org/api/hybrid/video_data",
                               params={"url": url, "minimal": True}, timeout=40).json()
                dd2 = d2.get("data") or {}
                v2 = dd2.get("video") or {}
                brs = sorted(v2.get("bit_rate") or [], key=lambda x: x.get("bit_rate") or 0)
                for b in brs:   # 最小码率的够语音识别用
                    u2 = ((b.get("play_addr") or {}).get("url_list") or [""])[0]
                    if u2:
                        vurl = u2
                        break
                title = title or (dd2.get("desc") or "")
                duration = duration or (int(v2.get("duration") or 0) // 1000 or None)
            except Exception:
                pass
        if not vurl:
            return jsonify(error=_e("解析失败：视频可能已删除或解析源限流，请稍后重试",
                                    "Parse failed: video may be deleted or source rate-limited", lang)), 502
        if not title:
            title = "(video)"
    else:
        return jsonify(error=_e("该站点暂不支持文案提取。支持：抖音 / TikTok / B站 / YouTube",
                                "Transcript supports: douyin / TikTok / Bilibili / YouTube", lang)), 400

    # 4) 共用：抽音频 → 平台 AI 语音转文字
    plat = _studio_platform()
    if not plat:
        return jsonify(error=_e("语音识别还没开放（站长未配置 AI 服务）",
                                "Speech recognition is not configured yet", lang)), 501
    if plat["kind"] != "gemini":
        return jsonify(error=_e("平台 AI 当前类型暂不支持语音识别，请站长配置 Gemini",
                                "Current AI provider doesn't support audio — configure Gemini", lang)), 501
    try:
        audio_b64 = _video_audio_b64(vurl)
        text = _audio_transcript(plat, audio_b64)
    except RuntimeError as ex:
        return jsonify(error=_e("提取失败：" + str(ex), "Transcript failed: " + str(ex), lang)), 502
    except Exception as ex:
        return jsonify(error=_e("提取失败：网络异常（" + type(ex).__name__ + "）",
                                "Transcript failed: network error (" + type(ex).__name__ + ")", lang)), 502
    if not text or "NO_SPEECH" in text:
        return jsonify(error=_e("视频里没有人声说话，无法提取文案",
                                "No speech found in this video", lang)), 404
    return jsonify(type="transcript", title=title, text=text, via="AI 语音识别", duration=duration)


def _bili_parse_impl(url, lang):
    import requests as _rq
    # bvid 提取；b23.tv 短链先无跳转拿 Location（b23.tv 本身未封锁 302）
    m = re.search(r"BV[0-9A-Za-z]{10}", url)
    if not m and "b23.tv" in url:
        try:
            rr = _rq.get(url, headers=_BILI_HDRS, timeout=15, allow_redirects=False)
            m = re.search(r"BV[0-9A-Za-z]{10}", rr.headers.get("Location") or "")
        except Exception:
            pass
    if not m:
        raise _BiliError("无法识别B站视频号，请使用完整的 bilibili.com 视频链接"
                         if lang != "en" else
                         "Cannot extract BV id — please paste the full bilibili.com video link")
    bvid = m.group(0)

    # pagelist：cid + 标题 + 时长（未封锁端点）
    pl = _rq.get(f"https://api.bilibili.com/x/player/pagelist?bvid={bvid}",
                 headers=_BILI_HDRS, timeout=20).json()
    if pl.get("code") != 0 or not pl.get("data"):
        raise _BiliError("视频不存在或已删除" if lang != "en" else "Video not found or deleted")
    pages = pl["data"]
    cid = pages[0].get("cid")
    title = (pages[0].get("part") or bvid)[:80]
    duration = pages[0].get("duration")

    # playurl：免登录 html5 通道，qn=116 拿 720P，qn=16 拿 360P
    def _pu(qn):
        u = (f"https://api.bilibili.com/x/player/playurl?bvid={bvid}&cid={cid}"
             f"&qn={qn}&type=&otype=json&platform=html5&high_quality=1")
        return _rq.get(u, headers=_BILI_HDRS, timeout=20).json()

    direct, fmts = {}, []
    hj = _pu(116)
    if hj.get("code") == 0 and hj.get("data", {}).get("durl"):
        q0 = hj["data"]["durl"][0]
        desc = (hj["data"].get("accept_description") or ["高清 720P"])[0]
        direct["hd"] = q0.get("url")
        fmts.append({"format_id": "hd", "ext": "mp4", "label": desc or "高清 720P"})
    sj = _pu(16)
    if sj.get("code") == 0 and sj.get("data", {}).get("durl"):
        u16 = sj["data"]["durl"][0].get("url")
        if u16 and u16 != direct.get("hd"):
            direct["sd"] = u16
            fmts.append({"format_id": "sd", "ext": "mp4", "label": "流畅 360P"})

    if not direct:
        raise _BiliError("未拿到可用直链（可能为会员/地区限制视频）"
                         if lang != "en" else
                         "No accessible stream (possibly premium/region-locked)")

    return jsonify(type="video", thirdparty=True, id=bvid,
                   title=title, uploader="", duration=duration,
                   extractor="哔哩哔哩", webpage_url=url,
                   thumbnail="", formats=fmts, direct=direct, has_ffmpeg=False)


def _e(zh, en, lang):
    return en if lang == "en" else zh


# ---------------- 流式下载（serverless 核心：边下边传） ----------------

def _rq_proxy(url=None):
    """requests 转发时的代理：仅 YouTube 流走后台配置的代理，其余站点直连"""
    p = _yt_proxy() if (url is None or _is_yt(url)) else ""
    return {"http": p, "https": p} if p else None


def _hdrs_for(meta, url):
    """按直链 URL 找到对应 format 的 http_headers（防盗链必需）"""
    for f in meta.get("formats") or []:
        if f.get("url") == url:
            return f.get("http_headers") or {}
    return {}


def _headers_str(h):
    """ffmpeg -headers 参数格式：Key: Value + CRLF 连接"""
    crlf = chr(13) + chr(10)
    return "".join(k + ": " + v + crlf for k, v in (h or {}).items())



# ---------------- Admin (cloud edition) ----------------

import time as _adm_time

_ADMIN_FAILS = {}


def _admin_password():
    pw = os.environ.get("ADMIN_PASSWORD", "")
    if pw:
        return pw
    return str(data_config().get("admin_pass") or "")


def _admin_user():
    return str(os.environ.get("ADMIN_USER", "")
               or data_config().get("admin_user") or "admin")


def _verify_admin_pw(pw):
    """环境变量优先；其次后台保存的哈希；兼容旧明文 admin_pass。"""
    env = os.environ.get("ADMIN_PASSWORD", "")
    if env:
        return pw == env
    c = data_config()
    h = c.get("admin_pass_hash")
    if h:
        try:
            return check_password_hash(str(h), pw)
        except Exception:
            return False
    stored = c.get("admin_pass")
    return bool(stored) and pw == str(stored)


# ---- 图形验证码（无状态：SVG 服务端渲染，答案仅以 HMAC 形式随 token 下发） ----
import hmac as _hmac
import random as _rnd

_CAP_TTL = 300  # 5 分钟


def _cap_hmac(text):
    return _hmac.new(app.secret_key, text.encode(), _hashlib.sha256).hexdigest()[:20]


def _captcha_svg(text):
    w, h = 150, 42
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">',
             f'<rect width="{w}" height="{h}" fill="#eef1f5" rx="6"/>']
    cols = ["#b85c5c", "#5c8ab8", "#6aa84f", "#8a6ab8", "#c78a3d"]
    for _ in range(5):
        x1, y1, x2, y2 = _rnd.randint(0, w), _rnd.randint(0, h), _rnd.randint(0, w), _rnd.randint(0, h)
        parts.append(f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" '
                     f'stroke="{_rnd.choice(cols)}" stroke-width="1.5" opacity="0.55"/>')
    for _ in range(8):
        parts.append(f'<circle cx="{_rnd.randint(0, w)}" cy="{_rnd.randint(0, h)}" '
                     f'r="{_rnd.randint(1, 2)}" fill="{_rnd.choice(cols)}" opacity="0.5"/>')
    x = 14
    for ch in text:
        if ch == " ":
            x += 5
            continue
        rot = _rnd.randint(-16, 16)
        y = 28 + _rnd.randint(-3, 3)
        fs = 21 + _rnd.randint(0, 4)
        parts.append(f'<text x="{x}" y="{y}" font-family="Georgia, serif" font-size="{fs}" '
                     f'fill="#1a1a2e" transform="rotate({rot} {x} {y})">{ch}</text>')
        x += fs - 5
    parts.append("</svg>")
    return "".join(parts)


def _captcha_check(cid, user_ans):
    try:
        blob, sig = str(cid).split(".", 1)
        if not _hmac.compare_digest(sig, _cap_hmac(blob)):
            return False
        pad = "=" * (-len(blob) % 4)
        p = json.loads(_b64.urlsafe_b64decode(blob + pad).decode())
        exp = int(p.get("exp") or 0)
        if _time.time() > exp:
            return False
        uh = _cap_hmac(f"{str(user_ans).strip()}|{exp}")
        return _hmac.compare_digest(uh, str(p.get("h")))
    except Exception:
        return False


def _admin_ip():
    return request.headers.get("X-Forwarded-For", request.remote_addr or "?").split(",")[0].strip()


def _admin_limited():
    rec = _ADMIN_FAILS.get(_admin_ip())
    return bool(rec and rec[0] >= 8 and _adm_time.time() - rec[1] < 900)


def _admin_fail():
    key = _admin_ip()
    c, t0 = _ADMIN_FAILS.get(key, [0, _adm_time.time()])
    if _adm_time.time() - t0 > 900:
        c, t0 = 0, _adm_time.time()
    _ADMIN_FAILS[key] = [c + 1, t0]


def _admin_reset():
    _ADMIN_FAILS.pop(_admin_ip(), None)


def _admin_ok():
    return session.get("admin") is True


def _admin_gate():
    if not _admin_ok():
        return jsonify(error="admin auth required"), 401
    return None


@app.get("/api/admin/captcha")
def admin_captcha():
    a, b = _rnd.randint(10, 89), _rnd.randint(2, 9)
    if _rnd.random() < 0.5:
        q, ans = f"{a} + {b}", a + b
    else:
        if b > a:
            a, b = b, a
        q, ans = f"{a} - {b}", a - b
    exp = int(_time.time()) + _CAP_TTL
    p = {"h": _cap_hmac(f"{ans}|{exp}"), "exp": exp}
    blob = _b64.urlsafe_b64encode(json.dumps(p).encode()).decode().rstrip("=")
    return jsonify(id=blob + "." + _cap_hmac(blob), svg=_captcha_svg(q + " = ?"))


@app.post("/api/admin/login")
def admin_login():
    if _admin_limited():
        return jsonify(error="too many attempts"), 429
    d = request.get_json(silent=True) or {}
    if not _captcha_check(str(d.get("captcha_id") or ""), str(d.get("captcha") or "")):
        return jsonify(error="captcha invalid"), 400
    uname = str(d.get("username") or "").strip()
    pw = str(d.get("password") or "")
    if uname != _admin_user() or not pw or not _verify_admin_pw(pw):
        _admin_fail()
        return jsonify(error="wrong username or password"), 401
    _admin_reset()
    session["admin"] = True
    return jsonify(ok=True)


@app.post("/api/admin/logout")
def admin_logout():
    session.pop("admin", None)
    return jsonify(ok=True)


@app.get("/api/admin/session")
def admin_session():
    return jsonify(admin=_admin_ok())


@app.get("/api/admin/data")
def admin_data():
    gate = _admin_gate()
    if gate:
        return gate
    users = data_read().get("users") or {}
    out = []
    for name, p in users.items():
        p = p or {}
        out.append({"name": name, "provider": p.get("provider") or "local",
                    "paid": bool(p.get("paid")), "created": p.get("created"),
                    "email": p.get("email") or "",
                    "credits": int(p.get("credits") or 0)})
    out.sort(key=lambda x: x.get("created") or 0, reverse=True)
    return jsonify(users=out,
                   config={"paid_required": bool(data_config().get("paid_required", False)),
                           "price": float(data_config().get("price", PRICE))})


def _yt_cookie_status():
    """解析 YouTube cookie（环境变量或后台配置）里的 Netscape cookie，报告会话有效期"""
    raw = os.environ.get("COOKIES", "").strip()
    if not raw:
        raw = str(data_config().get("yt_cookies") or "").strip()
    if not raw:
        return {"configured": False, "days_left": None, "expires": None}
    exp = 0
    for line in raw.splitlines():
        p = line.split("\t")
        if len(p) >= 5 and p[4].strip().isdigit():
            exp = max(exp, int(p[4]))
    if not exp:
        return {"configured": True, "days_left": None, "expires": None}
    days = int((exp - _time.time()) // 86400)
    return {"configured": True, "days_left": days,
            "expires": _time.strftime("%Y-%m-%d", _time.localtime(exp))}


@app.get("/api/admin/stats")
def admin_stats():
    gate = _admin_gate()
    if gate:
        return gate
    users = data_read().get("users") or {}
    day0 = _time.time() - _time.time() % 86400
    total = len(users)
    paid = sum(1 for u in users.values() if (u or {}).get("paid"))
    gh = sum(1 for u in users.values() if (u or {}).get("provider") == "github")
    google = sum(1 for u in users.values() if (u or {}).get("provider") == "google")
    local = sum(1 for u in users.values() if (u or {}).get("provider") == "local")
    today = sum(1 for u in users.values() if ((u or {}).get("created") or 0) >= day0)
    granted = used = 0                      # 积分：累计发放（赠送 + 充值）/ 累计被 AI 分析消耗
    for u in users.values():
        for r in (u or {}).get("credit_log") or []:
            if not isinstance(r, dict):
                continue
            delta = int(r.get("delta") or 0)
            if delta > 0 and r.get("kind") in ("signup", "topup"):
                granted += delta
            elif delta < 0 and r.get("kind") == "ai":
                used -= delta
    return jsonify(total=total, paid=paid, github=gh, google=google, local=local, today=today,
                   credits_granted=granted, credits_used=used,
                   cookie=_yt_cookie_status(), yt_proxy=bool(_yt_proxy()))


@app.post("/api/admin/user/paid")
def admin_user_paid():
    gate = _admin_gate()
    if gate:
        return gate
    d = request.get_json(silent=True) or {}
    name = d.get("name") or ""
    dd = data_read()
    users = dd.get("users") or {}
    if name not in users:
        return jsonify(error="user not found"), 404
    users[name]["paid"] = bool(d.get("paid"))
    data_write(dd)
    return jsonify(ok=True)


@app.post("/api/admin/user/delete")
def admin_user_delete():
    gate = _admin_gate()
    if gate:
        return gate
    d = request.get_json(silent=True) or {}
    name = d.get("name") or ""
    dd = data_read()
    if name not in (dd.get("users") or {}):
        return jsonify(error="user not found"), 404
    del dd["users"][name]
    data_write(dd)
    return jsonify(ok=True)


STUDIO_TEXT = {"kind": 20, "base_url": 200, "model": 80, "asr_base_url": 200, "asr_model": 80,
               "topup_note": 300, "topup_price": 120, "topup_image": 300}
STUDIO_NUM = {"welcome_credits": 1000000, "welcome_local": 1000000, "timeout": 240}
STUDIO_SECRET = ("ai_key", "asr_key")


def _studio_admin_view():
    """后台用的平台配置视图：密钥只给「是否已设置」和末 4 位"""
    c = _studio_cfg()
    out = {k: str(c.get(k) or "") for k in STUDIO_TEXT}
    out["kind"] = out["kind"] or "gemini"
    out.update({k: int(c.get(k) or 0) for k in STUDIO_NUM})
    out["welcome_credits"] = int(c.get("welcome_credits", 40) or 0)
    out["timeout"] = int(c.get("timeout") or 150)
    for k in STUDIO_SECRET:
        v = str(c.get(k) or "")
        out[k + "_set"] = bool(v)
        out[k + "_hint"] = ("…" + v[-4:]) if len(v) > 8 else ""
    raw = c.get("providers")
    views = []
    if isinstance(raw, list):
        for p in raw:
            if not isinstance(p, dict):
                continue
            k = str(p.get("ai_key") or "")
            views.append({"id": str(p.get("id") or ""), "name": str(p.get("name") or ""),
                          "kind": str(p.get("kind") or "gemini"),
                          "base_url": str(p.get("base_url") or ""), "model": str(p.get("model") or ""),
                          "timeout": int(p.get("timeout") or 150),
                          "key_set": bool(k), "key_hint": ("…" + k[-4:]) if len(k) > 8 else ""})
    out["providers"] = views
    out["active_id"] = str(c.get("active_id") or "")
    return out


def _secret_hint(d):
    v = str(d.get("client_secret") or "")
    return bool(v), (("…" + v[-4:]) if len(v) > 8 else "")


@app.get("/api/admin/config")
def admin_config_get():
    gate = _admin_gate()
    if gate:
        return gate
    c = data_read().get("config") or {}
    g_set, g_hint = _secret_hint(c.get("google") or {})
    h_set, h_hint = _secret_hint(c.get("github") or {})
    return jsonify(paid_required=bool(c.get("paid_required")),
                   price=c.get("price", 9.9),
                   admin_user=_admin_user(),
                   ad=c.get("ad") or {},
                   studio=_studio_admin_view(),
                   google={"client_id": str((c.get("google") or {}).get("client_id") or ""),
                           "secret_set": g_set, "secret_hint": g_hint},
                   github={"client_id": str((c.get("github") or {}).get("client_id") or ""),
                           "secret_set": h_set, "secret_hint": h_hint})


def _upstream_detail(raw):
    try:
        j = json.loads((raw or b"{}").decode("utf-8"))
        e = j.get("error")
        return str(e.get("message", "") if isinstance(e, dict) else (e or j.get("message") or ""))[:200]
    except Exception:
        return ""


@app.post("/api/admin/studio/test")
def admin_studio_test():
    """试一下平台 AI 的 Key / 接口地址 / 模型能不能用（不扣任何人的积分）"""
    gate = _admin_gate()
    if gate:
        return gate
    body = request.get_json(silent=True) or {}
    pid = str(body.get("id") or "")
    draft = body.get("draft") if isinstance(body.get("draft"), dict) else None
    plat = None
    if draft:
        merged = dict(draft)
        if pid:
            old = next((p for p in (_studio_cfg().get("providers") or []) if isinstance(p, dict) and str(p.get("id") or "") == pid), {})
            if not str(merged.get("ai_key") or "").strip() and old.get("ai_key"):
                merged["ai_key"] = old["ai_key"]      # 草稿没填密钥 → 用已保存的
        plat = _norm_provider(merged)
    else:
        plat = next((p for p in _studio_platforms() if p["id"] == pid), None) if pid else _studio_platform()
    if not plat:
        return jsonify(ok=False, error="平台 AI 还没配置完整：需要 API Key、接口地址和模型名"), 400
    if plat["kind"] == "gemini":
        body = {"contents": [{"role": "user", "parts": [{"text": "请只回复四个字：连接成功"}]}]}
    else:
        body = {"model": plat["model"], "temperature": 0, "stream": False,
                "messages": [{"role": "user", "content": "请只回复四个字：连接成功"}]}
    try:
        status, payload = _platform_request(plat, json.dumps(body, ensure_ascii=False).encode())
    except urllib.error.HTTPError as e:
        detail = _upstream_detail(e.read(65536))
        return jsonify(ok=False, error=f"服务商返回 {e.code}" + (f"：{detail}" if detail else "") + "（检查 Key 是否有效、模型名是否正确）")
    except Exception as e:
        return jsonify(ok=False, error="连不上服务商（" + type(e).__name__ + "）：检查接口地址和网络")
    text = ""
    try:
        d = json.loads(payload.decode("utf-8"))
        if plat["kind"] == "gemini":
            text = "".join(str(p.get("text") or "") for p in (((d.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []) if isinstance(p, dict))
        else:
            text = str(((d.get("choices") or [{}])[0].get("message") or {}).get("content") or "")
    except Exception:
        pass
    if not text.strip():
        return jsonify(ok=False, error=f"服务商没有返回文字（HTTP {status}）：" + _upstream_detail(payload)[:200])
    return jsonify(ok=True, text=text.strip()[:60], model=plat["model"], kind=plat["kind"])


@app.post("/api/admin/config")
def admin_config_set():
    gate = _admin_gate()
    if gate:
        return gate
    d = request.get_json(silent=True) or {}
    _CK_RESET = False

    def apply(dd):
        nonlocal _CK_RESET
        c = dd.setdefault("config", {})
        if "paid_required" in d:
            c["paid_required"] = bool(d.get("paid_required"))
        if "price" in d:
            try:
                c["price"] = round(float(d["price"]), 2)
            except (TypeError, ValueError):
                pass
        if d.get("admin_user"):
            c["admin_user"] = str(d["admin_user"]).strip()
        if d.get("admin_pass"):
            c["admin_pass_hash"] = generate_password_hash(str(d["admin_pass"]))
        if "ad" in d:
            a = d.get("ad") or {}
            c["ad"] = {
                "enabled": bool(a.get("enabled")),
                "title": str(a.get("title") or "")[:60],
                "text": str(a.get("text") or "")[:200],
                "url": str(a.get("url") or "")[:300],
                "image": str(a.get("image") or "")[:300],
                "button": str(a.get("button") or "")[:20],
            }
        if "yt_proxy" in d:
            # YouTube 出口代理（住宅 IP），如 http://user:pass@host:port；空串 = 清除
            val = str(d.get("yt_proxy") or "").strip()
            if val and val.startswith(("http://", "https://", "socks5://")):
                c["yt_proxy"] = val[:300]
            elif val == "":
                c.pop("yt_proxy", None)
        if "yt_cookies" in d:
            # YouTube 登录 cookie（Chrome 扩展导出的 cookies.txt 原文）；空串 = 清除
            val = str(d.get("yt_cookies") or "").strip()
            if val:
                c["yt_cookies"] = val[:400000]
            else:
                c.pop("yt_cookies", None)
            _CK_RESET = True
        if isinstance(d.get("studio"), dict):
            s = d["studio"]
            sc = c.setdefault("studio", {})
            for k, lim in STUDIO_TEXT.items():
                if k in s:
                    sc[k] = str(s.get(k) or "").strip()[:lim]
            if sc.get("kind") not in ("gemini", "openai"):
                sc["kind"] = "gemini"
            for k, lim in STUDIO_NUM.items():
                if k in s:
                    try:
                        sc[k] = min(lim, max(0, int(float(s.get(k)))))
                    except (TypeError, ValueError):
                        pass
            for k in STUDIO_SECRET:
                if str(s.get(k) or "").strip():
                    sc[k] = str(s[k]).strip()[:400]       # 填了才改；留空 = 保持原样
                elif s.get("clear_" + k):
                    sc.pop(k, None)
            # 多 provider 列表：每个的 id/name/kind/base/model/timeout 都取提交值；
            # 密钥留空 = 保留旧值（按 id 找），填了才替换；clear_key 显式删除
            raw = s.get("providers")
            if isinstance(raw, list):
                old = {str(p.get("id") or ""): p for p in (sc.get("providers") or []) if isinstance(p, dict)}
                newlist, seen = [], set()
                for item in raw:
                    if not isinstance(item, dict):
                        continue
                    pid = str(item.get("id") or "").strip()[:60]
                    if not pid or pid in seen:
                        continue
                    seen.add(pid)
                    prev = old.get(pid, {})
                    pn = {"id": pid,
                          "name": str(item.get("name") or prev.get("name") or pid)[:60],
                          "kind": "gemini" if item.get("kind") == "gemini" else "openai",
                          "base_url": str(item.get("base_url") or prev.get("base_url") or "")[:200].rstrip("/"),
                          "model": str(item.get("model") or prev.get("model") or "")[:80]}
                    try:
                        pn["timeout"] = min(240, max(10, int(float(item.get("timeout") or prev.get("timeout") or 150))))
                    except (TypeError, ValueError):
                        pn["timeout"] = 150
                    key = str(item.get("ai_key") or "").strip()
                    if key:
                        pn["ai_key"] = key[:400]
                    elif prev.get("ai_key") and not item.get("clear_key"):
                        pn["ai_key"] = prev["ai_key"]
                    elif not item.get("clear_key") and pn["base_url"] == str(sc.get("base_url") or "").rstrip("/") and pn["model"] == str(sc.get("model") or ""):
                        # 新建的 provider 若就是当前的扁平配置（地址+模型一致），继承旧 Key
                        # 这样从单平台升级到多平台时，即使前端没回传 Key，也不会把 Key 弄丢
                        if sc.get("ai_key"):
                            pn["ai_key"] = sc["ai_key"]
                    newlist.append(pn)
                sc["providers"] = newlist
                active = str(s.get("active_id") or "")
                if active not in seen:
                    active = newlist[0]["id"] if newlist else ""
                sc["active_id"] = active
                # 镜像 active 到扁平字段，caps / _studio_platform 兼容路径不用改
                cur = next((p for p in newlist if p["id"] == active), None)
                if cur:
                    sc.update({"kind": cur["kind"], "base_url": cur["base_url"],
                               "model": cur["model"], "ai_key": cur.get("ai_key", ""),
                               "timeout": cur["timeout"]})
        for prov in ("google", "github"):
            if isinstance(d.get(prov), dict):
                pc = d[prov]
                cur = c.get(prov) if isinstance(c.get(prov), dict) else {}
                if str(pc.get("client_id") or "").strip():
                    cur["client_id"] = str(pc["client_id"]).strip()[:200]
                if str(pc.get("client_secret") or "").strip():
                    cur["client_secret"] = str(pc["client_secret"]).strip()[:200]
                c[prov] = cur

    try:
        _mutate_data(apply)
    except Exception as e:
        print(f"ADMIN CONFIG SAVE FAILED: {e}", flush=True)
        return jsonify(error="保存失败：数据存储暂时不可用，请稍后重试"), 503
    if _CK_RESET:
        _COOKIES_FILE = None   # 保存成功才重置缓存，下次解析重写临时文件
        _COOKIES_SIG = None
    return jsonify(ok=True)


@app.get("/")
def home_page():
    """单站点入口：dl. 旧域名 302 到主域；按访客 IP 国家注入默认语言"""
    # studio.<域名> 子域名：访问根路径直接进拉片台
    if (request.host or "").split(":")[0].lower().startswith("studio."):
        return redirect("/studio/", 307)
    country = (request.headers.get("x-vercel-ip-country") or "").upper()
    lang = "zh" if country == "CN" else "en"
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "index.html")
    try:
        with open(path, encoding="utf-8") as fh:
            html = fh.read()
        html = html.replace("__INIT_LANG__", lang)
    except Exception:
        return send_from_directory(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public"), "index.html")
    resp = Response(html, mimetype="text/html")
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.get("/api/admin/diag")
def admin_diag():
    """诊断 YouTube 出口：直连 IP vs 代理出口 IP + 代理连通性（仅管理员）"""
    gate = _admin_gate()
    if gate:
        return gate
    out = {"direct": None, "proxy_exit": None, "proxy_error": None, "yt_via_proxy": None}
    try:
        out["direct"] = urllib.request.urlopen("https://api.ipify.org", timeout=20).read().decode()[:64]
    except Exception as e:
        out["direct"] = "err: " + type(e).__name__
    p = _yt_proxy()
    out["proxy"] = (p.split("@")[-1] if "@" in p else p) if p else None
    if p:
        ph = {"http": p, "https": p}
        try:
            import requests as _rqd
            out["proxy_exit"] = _rqd.get("https://api.ipify.org", proxies=ph, timeout=25).text[:64]
        except Exception as e:
            out["proxy_error"] = (type(e).__name__ + ": " + str(e)[:160])
        try:
            import requests as _rqd
            r = _rqd.get("https://www.youtube.com/", proxies=ph, timeout=25,
                         headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/125.0"})
            out["yt_via_proxy"] = r.status_code
        except Exception as e:
            out["yt_via_proxy"] = type(e).__name__ + ": " + str(e)[:120]
        # 用与 /api/parse 完全相同的参数跑一次 yt-dlp，返回原始报错（只给管理员看）
        try:
            opts = {"quiet": True, "no_warnings": True, "noplaylist": True, "skip_download": True,
                    "proxy": p}
            cf = cookies_file()
            if cf:
                opts["cookiefile"] = cf
                opts.update(_yt_runtime_opts())
            with yt_dlp.YoutubeDL(opts) as y:
                info = y.extract_info("https://youtu.be/6mQZ6_fLMK8", download=False)
            out["yt_parse_debug"] = "OK title=%r fmts=%d" % ((info.get("title") or "")[:50], len(info.get("formats") or []))
        except Exception as e:
            out["yt_parse_debug"] = str(e)[:500]
    return jsonify(**out)


@app.get("/admin")
def admin_page():
    return send_from_directory(os.path.join(os.path.dirname(__file__), "..", "public"), "admin.html")


def douyin_cookie_file():
    """生成 douyin 游客 cookie 文件（访问主页拿 __ac_nonce 等 set-cookie）。
    返回文件路径；失败返回 None。结果缓存到实例级 _DOUYIN_CF。"""
    global _DOUYIN_CF
    if _DOUYIN_CF is not None:
        return _DOUYIN_CF or None
    try:
        import requests as _rq
        sess = _rq.Session()
        sess.headers.update({"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0 Safari/537.36"})
        sess.get("https://www.douyin.com/", timeout=10)
        jars = sess.cookies
        if not jars:
            _DOUYIN_CF = ""
            return None
        cf = os.path.join(tempfile.gettempdir(), "douyin.cookies")
        nl = chr(10)
        with open(cf, "w", encoding="utf-8") as fh:
            fh.write("# Netscape HTTP Cookie File" + nl)
            exp = str(int(_time.time()) + 86400)
            for c in jars:
                fh.write("\t".join([c.domain, "TRUE", c.path,
                          "FALSE" if not c.secure else "TRUE", exp, c.name, c.value or ""]) + nl)
        _DOUYIN_CF = cf
        return cf
    except Exception:
        _DOUYIN_CF = ""
        return None


def await_douyin_cookies(base, url):
    cf = douyin_cookie_file()
    return base + ["--cookies", cf] if cf else base


def _pick_stream(meta, fmt):
    """从 dump-json 的 formats 里选流。
    返回 (url, headers, ext, kind)：kind=plain 单流直转 / merge 需 ffmpeg 合并"""
    fmts = [f for f in (meta.get("formats") or []) if f.get("url")]
    if not fmts:
        return None
    def key(f):
        return ((f.get("height") or 0), (f.get("tbr") or 0))
    def _route(f, ext_default="mp4"):
        """HLS(m3u8) 流必须走 ffmpeg 管道转封装；https 直链走 plain"""
        if (f.get("protocol") or "").startswith("m3u8"):
            return {"v": f["url"], "_hls": True}, f.get("http_headers") or {}, ext_default, "merge"
        return f["url"], f.get("http_headers") or {}, f.get("ext") or ext_default, "plain"
    if fmt == "ba":
        auds = [f for f in fmts if f.get("vcodec") in (None, "none")]
        if not auds:
            return None
        f = max(auds, key=lambda x: x.get("tbr") or 0)
        if (f.get("protocol") or "").startswith("m3u8"):
            return {"v": f["url"]}, f.get("http_headers") or {}, "m4a", "merge"
        return f["url"], f.get("http_headers") or {}, f.get("ext") or "m4a", "plain"
    if fmt == "b" or "+" in fmt:
        vids = [f for f in fmts if f.get("vcodec") not in (None, "none")]
        auds = [f for f in fmts if f.get("vcodec") in (None, "none")]
        prog = [f for f in vids if f.get("acodec") not in (None, "none")]
        if prog:                                   # 有带音频的合成格式（如 YouTube 18/22）
            f = max(prog, key=key)
            return _route(f)
        if vids and auds:                          # 分离流 → ffmpeg 管道合并
            v = max(vids, key=key)
            a = max(auds, key=lambda x: x.get("tbr") or 0)
            _hls = any((x.get("protocol") or "").startswith("m3u8") for x in (v, a))
            return {"v": v["url"], "a": a["url"], "_hls": _hls},          v.get("http_headers") or {}, "mp4", "merge"
        if vids:                                   # 只有视频流
            f = max(vids, key=key)
            return _route(f)
        if auds:                                   # 纯音频站（如 SoundCloud）
            f = max(auds, key=lambda x: x.get("tbr") or 0)
            return _route(f, "m4a")
        return None
    f = next((f for f in fmts if str(f.get("format_id")) == fmt), None)
    if not f:
        return None
    return _route(f)


@app.get("/api/download")
def api_download():
    try:
        return _download_impl()
    except Exception:
        import traceback
        tb = traceback.format_exc()[-1500:]
        print("DOWNLOAD ERROR:", tb, flush=True)
        return jsonify(error="SERVER TRACEBACK: " + tb.replace(chr(10), " | ")), 500


def _download_impl():
    """GET 流式下载：dump-json 拿直链 → 服务端 requests/ffmpeg 拉流转发给浏览器。
    单流（progressive/音频）requests 转发；分离流（YouTube 高清）ffmpeg 管道实时合并。"""
    import requests as _rq
    url = (request.args.get("url") or "").strip()
    fmt = (request.args.get("format") or "b").strip()
    name = (request.args.get("name") or "video").strip()[:80]
    lang = "en" if (request.headers.get("X-UI-Lang") or "").lower().startswith("en") else "zh"
    if not url:
        return jsonify(error=_e("缺少网址", "Missing URL", lang)), 400
    if BLOCK_RE.search(url):
        return jsonify(error=_e("该国内站点在云部署版暂不支持", "Domestic sites unsupported", 400)), 400

    ff = ffmpeg_path()
    proxy = _yt_proxy() if _is_yt(url) else ""
    base = [sys.executable, "-m", "yt_dlp", "--ignore-config", "--no-warnings",
            "--no-playlist", "--proxy", proxy]
    # Vercel 依赖不在默认 site-packages：把当前进程的 yt_dlp 路径传给子进程
    import yt_dlp as _ydl_mod
    _env = os.environ.copy()
    _sp = os.path.dirname(os.path.dirname(_ydl_mod.__file__))
    _env["PYTHONPATH"] = (_env.get("PYTHONPATH", "") + os.pathsep + _sp).lstrip(os.pathsep)
    cf = cookies_file()
    if cf:
        base += ["--cookies", cf]

    # 第一步：dump-json 验证 + 元数据（直链在这里面）
    if DOUYIN_RE.search(url):
        base = await_douyin_cookies(base, url)
    if re.search(r"youtube\.com|youtu\.be", url, re.I):
        cf = cookies_file()
        if cf:
            base += ["--cookies", cf]
        base += _yt_runtime_cli()
    probe = base + ["--dump-json", "--no-playlist", url]
    try:
        pr = subprocess.run(probe, capture_output=True, text=True, timeout=120, env=_env)
    except subprocess.TimeoutExpired:
        return jsonify(error=_e("解析超时，请重试", "Parse timed out, retry", lang)), 504
    if pr.returncode != 0 or not pr.stdout.strip():
        # 受限视频（仅故事板等）：忽略无格式错误重试拿元数据
        pr2 = subprocess.run(probe + ["--ignore-no-formats-error"],
                             capture_output=True, text=True, timeout=120, env=_env)
        if pr2.returncode == 0 and pr2.stdout.strip():
            pr = pr2
        else:
            detail = _scrub(pr.stderr[-200:]) if pr.stderr else "no output"
            return jsonify(error=_e("无法解析该链接：" + detail,
                                    "Cannot parse this link: " + detail, lang)), 502
    try:
        meta = json.loads(pr.stdout.strip().splitlines()[-1])
    except ValueError:
        meta = {}
    title = meta.get("title") or name
    safe = re.sub(r'[\/:*?"<>|]', "_", title)[:80]

    pick = _pick_stream(meta, fmt)
    if not pick:
        return jsonify(error=_e("所选格式不可用", "Selected format unavailable", lang)), 400
    src, headers, ext, kind = pick
    headers.setdefault("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/125.0 Safari/537.36")

    if kind == "plain":
        def gen():
            with _rq.get(src, headers=headers, stream=True, timeout=(10, 300), proxies=_rq_proxy(src)) as up:
                up.raise_for_status()
                for chunk in up.iter_content(65536):
                    if chunk:
                        yield chunk
        ctype = "audio/mp4" if ext in ("m4a", "mp3") else "video/mp4"
        return Response(stream_with_context_wrap(gen()), mimetype=ctype,
                        headers={"Content-Disposition": _cd_header(safe, ext),
                                 "Cache-Control": "no-store"})

    # merge：ffmpeg 管道实时合并（分离流，如 YouTube 高清）
    if not ff:
        return jsonify(error=_e("服务器缺少 ffmpeg，无法合并该画质",
                                "ffmpeg missing on server for this quality", lang)), 502
    vurl = src["v"] if isinstance(src, dict) else src
    aurl = src.get("a") if isinstance(src, dict) else None
    vh = dict(headers); vh.update(_hdrs_for(meta, vurl))
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-i", vurl]
    if aurl:
        ah = dict(headers); ah.update(_hdrs_for(meta, aurl))
        cmd = [ff, "-hide_banner", "-loglevel", "error",
               "-headers", _headers_str(ah), "-i", aurl,
               "-headers", _headers_str(vh), "-i", vurl]
    else:
        cmd = [ff, "-hide_banner", "-loglevel", "error",
               "-headers", _headers_str(vh), "-i", vurl]
    if aurl:
        cmd += ["-map", "1:a", "-map", "0:v"] if False else []
    cmd += ["-c", "copy"]
    if isinstance(src, dict) and src.get("_hls"):
        cmd += ["-bsf:a", "aac_adtstoasc"]   # HLS 的 ADTS AAC → MP4 ASC
    cmd += ["-movflags", "frag_keyframe+empty_moov+faststart",
            "-f", "mp4", "pipe:1"]
    try:
        penv = dict(os.environ)
        _px = _yt_proxy() if _is_yt(vurl) else ""
        if _px:
            penv["http_proxy"] = penv["https_proxy"] = _px
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=penv)
    except Exception as ex:
        return jsonify(error=_e(f"合并进程启动失败：{ex}", f"merge spawn failed: {ex}", lang)), 502

    def gen():
        try:
            while True:
                chunk = proc.stdout.read(65536)
                if not chunk:
                    break
                yield chunk
        finally:
            try:
                proc.kill()
            except Exception:
                pass

    return Response(stream_with_context_wrap(gen()), mimetype="video/mp4",
                    headers={"Content-Disposition": _cd_header(safe, "mp4"),
                             "Cache-Control": "no-store"})

def stream_with_context_wrap(gen):
    from flask import stream_with_context
    return stream_with_context(gen)


# ---------------- 前端静态 ----------------

@app.errorhandler(404)
def _diag404(e):
    if request.path.startswith("/api/"):
        return jsonify(diag={"path": request.path, "script_root": request.script_root,
                             "method": request.method, "url_root": request.url_root}), 404
    return e


@app.get("/favicon.ico")
def favicon():
    return Response(b"", mimetype="image/x-icon")


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=8768, threaded=True)
