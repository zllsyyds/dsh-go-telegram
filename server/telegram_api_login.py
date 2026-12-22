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


def profile_name(me):
    name = " ".join(x for x in [getattr(me, "first_name", ""), getattr(me, "last_name", "")] if x).strip()
    if not name:
        name = getattr(me, "username", None) or f"id{me.id}"
    return name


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
    save_api(api_id, api_hash)
    client = make_client(api_id, api_hash, ACCOUNT)
    try:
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
        try:
            await client.disconnect()
        except Exception:
            pass


async def async_code(code_value):
    from telethon.errors import SessionPasswordNeededError

    client = make_client(api_id, api_hash, ACCOUNT)
    try:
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
        try:
            await client.disconnect()
        except Exception:
            pass


async def async_2fa(password_value):
    client = make_client(api_id, api_hash, ACCOUNT)
    try:
        await client.connect()
        await client.sign_in(password=str(password_value))
        me = await client.get_me()
        return ("logged_in", me, "")
    except Exception as exc:
        return ("error", None, f"{type(exc).__name__}: {exc}")
    finally:
        try:
            await client.disconnect()
        except Exception:
            pass


def html_page():
    return """<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Telegram API 登录</title>
<style>
body{font-family:system-ui,sans-serif;background:#f5f6f8;color:#222;margin:0;padding:20px}
.box{max-width:460px;margin:auto;background:#fff;border-radius:14px;padding:20px;box-shadow:0 2px 12px #0001}
h1{font-size:20px;margin:0 0 6px}.muted{color:#666;font-size:13px;line-height:1.5}
label{display:block;margin-top:14px;font-size:13px;color:#555}input{box-sizing:border-box;width:100%;padding:10px;margin-top:4px;border:1px solid #ccc;border-radius:8px;font-size:15px}
button{width:100%;padding:11px;margin-top:14px;border:0;border-radius:9px;background:#2b6de5;color:#fff;font-size:15px}
.err{color:#b00020;margin-top:10px;white-space:pre-wrap}.ok{color:#087b2f;margin-top:10px;white-space:pre-wrap}
</style></head><body><div class="box">
<h1>Telegram API 登录</h1>
<p class="muted">凭据只保存在本机。API ID / API Hash 在 my.telegram.org 创建；验证码和两步验证密码不要发到聊天。</p>
<div id="phoneForm">
<label>API ID</label><input id="api_id" inputmode="numeric" placeholder="数字">
<label>API Hash</label><input id="api_hash" type="password" autocomplete="off">
<label>手机号（含国家区号）</label><input id="phone" placeholder="+8613800000000">
<button onclick="startLogin()">发送验证码</button>
</div>
<div id="codeForm" style="display:none"><label>Telegram 验证码</label><input id="code" inputmode="numeric"><button onclick="sendCode()">提交验证码</button></div>
<div id="twofaForm" style="display:none"><label>两步验证密码</label><input id="password" type="password"><button onclick="sendPassword()">提交密码</button></div>
<div id="doneWrap" class="ok" style="display:none">已登录 Telegram API，可以关闭此页面。</div>
<div id="err" class="err" style="display:none"></div>
<p id="status" class="muted"></p>
</div><script>
function show(id,on){document.getElementById(id).style.display=on?'block':'none'}
function render(s){
 const err=document.getElementById('err'); err.style.display=s.error?'block':'none'; err.textContent=s.error||'';
 show('phoneForm',s.status==='need_phone'||s.status==='error'); show('codeForm',s.status==='need_code'); show('twofaForm',s.status==='need_2fa'); show('doneWrap',s.status==='logged_in');
 document.getElementById('status').textContent=s.hint||s.status||'';
}
async function poll(){try{const r=await fetch('/api/state');render(await r.json())}catch(e){}}
async function act(action,data){try{const r=await fetch('/api/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action,...data})});render(await r.json())}catch(e){render({error:String(e)})}}
function startLogin(){act('start',{api_id:document.getElementById('api_id').value.trim(),api_hash:document.getElementById('api_hash').value.trim(),phone:document.getElementById('phone').value.trim()})}
function sendCode(){act('code',{code:document.getElementById('code').value.trim()})}
function sendPassword(){act('2fa',{password:document.getElementById('password').value})}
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
                        state = {**state, "status": "error", "error": error}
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
                        state = {**state, "status": "need_code", "mode": "code", "error": error}
            elif action == "2fa":
                status, me, error = asyncio.run(async_2fa(data.get("password", "")))
                if status == "logged_in":
                    finalize(me)
                else:
                    state = {**state, "status": "need_2fa", "mode": "2fa", "error": error}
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
