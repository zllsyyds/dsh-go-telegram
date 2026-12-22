#!/usr/bin/env python3
"""Local Telegram API login page for DSH Go (Telethon).

The page is served over local HTTPS. The user enters api_id/api_hash and
phone/code/2FA locally; credentials are never sent to the chat.
"""
import asyncio
import json
import os
import re
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE = Path("/root/.config/ksu-adb-control")
SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from telegram_api import (  # noqa: E402
    API_FILE,
    CONFIG_DIR,
    SESSION_DIR,
    load_api,
    make_client,
    safe_account_name,
    session_file,
    session_files,
)

ACCOUNT = os.environ.get("TG_API_ACCOUNT", "api-login")
PORT = int(os.environ.get("TG_API_LOGIN_PORT", "3110"))
CERT = BASE / "tg-web-cert.pem"
KEY = BASE / "tg-web-key.pem"
MAP_FILE = BASE / "tg-web-accounts.json"
USE_HTTPS = CERT.exists() and KEY.exists()
SCHEME = "https" if USE_HTTPS else "http"
LOCAL_URL = f"{SCHEME}://127.0.0.1:{PORT}"

lock = threading.Lock()
state = {
    "status": "need_phone",
    "mode": "phone",
    "error": "",
    "hint": "输入 API ID、API Hash 和手机号（含国家区号）",
    "account": ACCOUNT,
    "url": LOCAL_URL,
}
phone = ""
phone_code_hash = ""
api_id = 0
api_hash = ""
BOT_DIR = BASE / "tg-bot-accounts"


def read_map():
    try:
        data = json.loads(MAP_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("accounts"), dict):
            return data
    except Exception:
        pass
    return {"accounts": {}}


def write_map(data):
    tmp = MAP_FILE.with_name(f"{MAP_FILE.name}.{os.getpid()}.{int(time.time() * 1000)}.tmp")
    try:
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.chmod(0o600)
        tmp.replace(MAP_FILE)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except Exception:
            pass


def save_api(api_id_value, api_hash_value):
    API_FILE.write_text(
        json.dumps({"api_id": int(api_id_value), "api_hash": str(api_hash_value)}),
        encoding="utf-8",
    )
    API_FILE.chmod(0o600)

def redact(value, *secrets):
    text = str(value)
    for secret in secrets:
        if secret:
            text = text.replace(str(secret), "***")
    return text


def profile_name(me):
    name = " ".join(x for x in [getattr(me, "first_name", ""), getattr(me, "last_name", "")] if x).strip()
    if not name:
        name = getattr(me, "username", None) or f"id{me.id}"
    return name


def bot_token_file(account):
    BOT_DIR.mkdir(parents=True, exist_ok=True)
    return BOT_DIR / f"{safe_account_name(account)}.json"


def bot_api(token, method, params=None):
    url = f"https://api.telegram.org/bot{token}/{method}"
    data = urllib.parse.urlencode(params or {}).encode("utf-8") if params else None
    request = urllib.request.Request(url, data=data)
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.loads(response.read().decode("utf-8"))


def finalize_bot(me, token):
    global state
    username = me.get("username")
    name = ("@" + str(username)) if username else str(me.get("first_name") or f"bot{me.get('id', '')}")
    final_name = safe_account_name(name)
    if not final_name:
        final_name = ACCOUNT
    data = read_map()
    base = final_name
    index = 2
    while final_name != ACCOUNT and (final_name in data["accounts"] or bot_token_file(final_name).exists()):
        final_name = f"{base}-{index}"
        index += 1
    old_path = bot_token_file(ACCOUNT)
    new_path = bot_token_file(final_name)
    if final_name != ACCOUNT and old_path.exists() and not new_path.exists():
        try:
            old_path.rename(new_path)
        except Exception:
            pass
    old = data["accounts"].get(ACCOUNT, {})
    old.pop("temp", None)
    data["accounts"].pop(ACCOUNT, None)
    data["accounts"][final_name] = {
        **old,
        "backend": "bot",
        "is_bot": True,
        "logged_in": True,
        "port": PORT,
        "url": LOCAL_URL,
        "profile_name": name,
        "username": username,
        "user_id": me.get("id"),
        "token_file": str(new_path),
        "checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    data["lastAccount"] = final_name
    write_map(data)
    state = {
        **state,
        "status": "logged_in",
        "mode": "logged_in",
        "error": "",
        "account": final_name,
        "hint": "机器人登录成功，可以关闭此页面",
    }


def save_bot_token(token, me):
    path = bot_token_file(ACCOUNT)
    path.write_text(json.dumps({
        "token": token,
        "id": me.get("id"),
        "username": me.get("username"),
        "first_name": me.get("first_name"),
    }, ensure_ascii=False), encoding="utf-8")
    path.chmod(0o600)


def finalize(me):
    global state
    name = profile_name(me)
    final_name = safe_account_name(name)
    if not final_name:
        final_name = ACCOUNT
    data = read_map()
    base = final_name
    index = 2
    while final_name != ACCOUNT and (final_name in data["accounts"] or session_file(final_name).exists()):
        final_name = f"{base}-{index}"
        index += 1
    old_base = session_file(ACCOUNT)
    new_base = session_file(final_name)
    if final_name != ACCOUNT:
        for old, new in zip(session_files(ACCOUNT), session_files(final_name)):
            try:
                if old.exists() and not new.exists():
                    old.rename(new)
            except Exception:
                pass
    old = data["accounts"].get(ACCOUNT, {})
    old.pop("temp", None)
    data["accounts"].pop(ACCOUNT, None)
    data["accounts"][final_name] = {
        **old,
        "backend": "api",
        "logged_in": True,
        "port": PORT,
        "url": LOCAL_URL,
        "profile_name": name,
        "username": getattr(me, "username", None),
        "user_id": getattr(me, "id", None),
        "session_file": str(new_base),
        "checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    data["lastAccount"] = final_name
    write_map(data)
    state = {
        **state,
        "status": "logged_in",
        "mode": "logged_in",
        "error": "",
        "account": final_name,
        "hint": "登录成功，可以关闭此页面",
    }


async def async_start(api_id_value, api_hash_value, phone_value):
    global api_id, api_hash, phone, phone_code_hash
    from telethon.errors import SessionPasswordNeededError

    api_id = int(api_id_value)
    api_hash = str(api_hash_value)
    phone = str(phone_value)
    client = None
    try:
        save_api(api_id, api_hash)
        client = make_client(api_id, api_hash, ACCOUNT)
        await client.connect()
        if await client.is_user_authorized():
            me = await client.get_me()
            return ("logged_in", me, "")
        sent = await client.send_code_request(phone)
        phone_code_hash = sent.phone_code_hash
        return ("need_code", None, "验证码已发送")
    except Exception as exc:
        return ("error", None, f"{type(exc).__name__}: {exc}")
    finally:
        if client is not None:
            try:
                await client.disconnect()
            except Exception:
                pass


async def async_code(code_value):
    from telethon.errors import SessionPasswordNeededError

    client = None
    try:
        client = make_client(api_id, api_hash, ACCOUNT)
        await client.connect()
        try:
            await client.sign_in(phone, str(code_value), phone_code_hash=phone_code_hash)
        except SessionPasswordNeededError:
            return ("need_2fa", None, "需要两步验证密码")
        me = await client.get_me()
        return ("logged_in", me, "")
    except Exception as exc:
        return ("error", None, f"{type(exc).__name__}: {exc}")
    finally:
        if client is not None:
            try:
                await client.disconnect()
            except Exception:
                pass


async def async_2fa(password_value):
    client = None
    try:
        client = make_client(api_id, api_hash, ACCOUNT)
        await client.connect()
        await client.sign_in(password=str(password_value))
        me = await client.get_me()
        return ("logged_in", me, "")
    except Exception as exc:
        return ("error", None, f"{type(exc).__name__}: {exc}")
    finally:
        if client is not None:
            try:
                await client.disconnect()
            except Exception:
                pass


def html_page():
    return """<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Telegram API / 机器人登录</title>
<style>
body{font-family:system-ui,sans-serif;background:#f5f6f8;color:#222;margin:0;padding:20px}
.box{max-width:460px;margin:auto;background:#fff;border-radius:14px;padding:20px;box-shadow:0 2px 12px #0001}
h1{font-size:20px;margin:0 0 6px}.muted{color:#666;font-size:13px;line-height:1.5}
label{display:block;margin-top:14px;font-size:13px;color:#555}input{box-sizing:border-box;width:100%;padding:10px;margin-top:4px;border:1px solid #ccc;border-radius:8px;font-size:15px}
button{width:100%;padding:11px;margin-top:14px;border:0;border-radius:9px;background:#2b6de5;color:#fff;font-size:15px}
.err{color:#b00020;margin-top:10px;white-space:pre-wrap}.ok{color:#087b2f;margin-top:10px;white-space:pre-wrap}
</style></head><body><div class="box">
<h1>Telegram API / 机器人登录</h1>
<p class="muted">凭据只保存在本机。API 用户登录需要 API ID / API Hash；机器人登录使用 BotFather Token。验证码和两步验证密码不要发到聊天。</p>
<div id="phoneForm">
<label>API ID</label><input id="api_id" inputmode="numeric" placeholder="数字">
<label>API Hash</label><input id="api_hash" type="password" autocomplete="off">
<label>手机号（含国家区号）</label><input id="phone" placeholder="+8613800000000">
<button onclick="startLogin()">发送验证码</button>
<button onclick="showBot()" style="background:#666">机器人 Token 登录</button>
</div>
<div id="botForm" style="display:none">
<label>机器人 Token</label><input id="bot_token" type="password" autocomplete="off">
<button onclick="sendBot()">机器人登录</button>
<button onclick="showPhone()" style="background:#666">返回 API 登录</button>
</div>
<div id="codeForm" style="display:none"><label>Telegram 验证码</label><input id="code" inputmode="numeric"><button onclick="sendCode()">提交验证码</button></div>
<div id="twofaForm" style="display:none"><label>两步验证密码</label><input id="password" type="password"><button onclick="sendPassword()">提交密码</button></div>
<div id="doneWrap" class="ok" style="display:none">登录成功，可以关闭此页面。</div>
<div id="err" class="err" style="display:none"></div>
<p id="status" class="muted"></p>
</div><script>
let state = null;
let uiMode='api';
function show(id,on){document.getElementById(id).style.display=on?'block':'none'}
function showBot(){uiMode='bot';render(state||{});}
function showPhone(){uiMode='api';render(state||{});}
function render(s){
 state = s;
 const botMode = uiMode==='bot';
 const showError = botMode ? (s.mode==='bot' && s.error) : (s.status==='error' && s.error);
 const err=document.getElementById('err'); err.style.display=showError?'block':'none'; err.textContent=showError||'';
 const botForm=botMode&&s.status!=='logged_in';
 show('phoneForm',!botMode&&['need_phone','error','need_bot'].includes(s.status));
 show('botForm',botForm);
 show('codeForm',!botMode&&s.status==='need_code'); show('twofaForm',!botMode&&s.status==='need_2fa'); show('doneWrap',s.status==='logged_in');
 let hint=s.hint||s.status||'';
 if (botMode && s.status!=='logged_in') hint='输入 BotFather 提供的机器人 Token';
 if (!botMode && s.status==='need_bot') hint='输入 API ID、API Hash 和手机号（含国家区号）';
 document.getElementById('status').textContent=hint;
}
async function poll(){try{const r=await fetch('/api/state');render(await r.json())}catch(e){}}
async function act(action,data){try{const r=await fetch('/api/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action,...data})});render(await r.json())}catch(e){render({error:String(e)})}}
function startLogin(){act('start',{api_id:document.getElementById('api_id').value.trim(),api_hash:document.getElementById('api_hash').value.trim(),phone:document.getElementById('phone').value.trim()})}
function sendCode(){act('code',{code:document.getElementById('code').value.trim()})}
function sendPassword(){act('2fa',{password:document.getElementById('password').value})}
function sendBot(){act('bot',{token:document.getElementById('bot_token').value.trim()})}
setInterval(poll,2000);poll();
</script></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print("[api-login]", fmt % args, flush=True)

    def send_json(self, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/":
            body = html_page().encode("utf-8")
            self.send_response(200)
            self.send_header("content-type", "text/html; charset=utf-8")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/api/state":
            with lock:
                self.send_json(state)
            return
        self.send_error(404)

    def do_POST(self):
        global state
        if self.path == "/api/shutdown":
            self.send_json({"ok": True})
            threading.Timer(0.2, lambda: os._exit(0)).start()
            return
        if self.path != "/api/action":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("content-length", "0"))
            data = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
        except Exception:
            self.send_json({**state, "error": "请求格式错误"})
            return
        action = data.get("action")
        with lock:
            if state["status"] == "logged_in":
                self.send_json(state)
                return
            if action == "start":
                if not str(data.get("api_id", "")).isdigit() or not str(data.get("api_hash", "")).strip() or not str(data.get("phone", "")).strip():
                    state = {**state, "status": "need_phone", "mode": "phone", "error": "API ID、API Hash 和手机号都要填写"}
                else:
                    status, me, error = asyncio.run(async_start(data["api_id"], data["api_hash"], data["phone"]))
                    if status == "logged_in":
                        finalize(me)
                    elif status == "need_code":
                        state = {**state, "status": "need_code", "mode": "code", "error": "", "hint": error}
                    else:
                        state = {**state, "status": "error", "error": redact(error, data.get("api_hash"), data.get("phone"))}
            elif action == "code":
                if not phone or not phone_code_hash:
                    state = {**state, "status": "need_phone", "error": "请先发送验证码"}
                else:
                    status, me, error = asyncio.run(async_code(data.get("code", "")))
                    if status == "logged_in":
                        finalize(me)
                    elif status == "need_2fa":
                        state = {**state, "status": "need_2fa", "mode": "2fa", "error": "", "hint": error}
                    else:
                        state = {**state, "status": "need_code", "mode": "code", "error": redact(error, phone, data.get("code"))}
            elif action == "2fa":
                status, me, error = asyncio.run(async_2fa(data.get("password", "")))
                if status == "logged_in":
                    finalize(me)
                else:
                    state = {**state, "status": "need_2fa", "mode": "2fa", "error": redact(error, data.get("password"))}
            elif action == "bot":
                token = str(data.get("token", "")).strip()
                if not re.match(r"^[0-9]+:[A-Za-z0-9_-]{20,}$", token):
                    state = {**state, "status": "need_bot", "mode": "bot", "error": "机器人 Token 格式不正确", "hint": "输入 BotFather 提供的机器人 Token"}
                else:
                    try:
                        res = bot_api(token, "getMe")
                        if res.get("ok"):
                            me = res.get("result") or {}
                            save_bot_token(token, me)
                            finalize_bot(me, token)
                        else:
                            state = {**state, "status": "need_bot", "mode": "bot", "error": redact(res.get("description") or "机器人 Token 无效", token), "hint": "输入 BotFather 提供的机器人 Token"}
                    except urllib.error.HTTPError as exc:
                        try:
                            body = json.loads(exc.read().decode("utf-8"))
                            message = body.get("description") or f"HTTP {exc.code}"
                        except Exception:
                            message = f"HTTP {exc.code}"
                        state = {**state, "status": "need_bot", "mode": "bot", "error": redact(message, token), "hint": "输入 BotFather 提供的机器人 Token"}
                    except Exception as exc:
                        message = str(exc).replace(token, "***")
                        state = {**state, "status": "need_bot", "mode": "bot", "error": redact(message, token), "hint": "输入 BotFather 提供的机器人 Token"}
            else:
                state = {**state, "error": "未知操作"}
            self.send_json(state)


def main():
    SESSION_DIR.mkdir(parents=True, exist_ok=True)
    if USE_HTTPS:
        server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(str(CERT), str(KEY))
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
    else:
        server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"Telegram API 登录页：{LOCAL_URL}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
