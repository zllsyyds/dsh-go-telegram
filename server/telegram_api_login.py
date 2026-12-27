#!/usr/bin/env python3
"""One short-lived loopback HTTPS service per Telegram API / Bot login attempt."""
import asyncio
import hmac
import importlib.util
import json
import os
import re
import secrets
import shutil
import ssl
import tempfile
import threading
import time
import urllib.error
from urllib.parse import parse_qs, urlsplit
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from telegram_api import (CONFIG_DIR as BASE, SESSION_DIR, api_file, make_client,
                          safe_account_name, session_files, write_json)
from telegram_bot import BOT_DIR, api as bot_api, token_file

SCRIPT_DIR = Path(__file__).resolve().parent
ACCOUNT = os.environ.get("TG_API_ACCOUNT", "api-login")
INSTANCE = os.environ.get("TG_LOGIN_INSTANCE") or secrets.token_hex(16)
PORT = int(os.environ.get("TG_API_LOGIN_PORT", "3110"))
LOCAL_URL = f"https://127.0.0.1:{PORT}"
CERT = BASE / "tg-web-cert.pem"
KEY = BASE / "tg-web-key.pem"
MAP_FILE = BASE / "tg-web-accounts.json"
MAP_LOCK = BASE / "tg-web-accounts.json.lock"
LOCK_TIMEOUT = 2.0
LOCK_STALE_AFTER = 1.0


class LoginError(Exception):
    """Only fixed, safe UI messages may be passed to this exception."""


def _pid_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except (PermissionError, OSError):
        return True
    return True


def _lock_pid():
    try:
        return int((MAP_LOCK / "pid").read_text(encoding="ascii").strip())
    except (OSError, ValueError):
        return 0


def stale_lock():
    try:
        if time.time() - MAP_LOCK.stat().st_mtime <= LOCK_STALE_AFTER:
            return False
    except OSError:
        return False
    pid = _lock_pid()
    return pid <= 0 or not _pid_alive(pid)


def reclaim_stale_lock():
    try:
        stat = MAP_LOCK.stat()
        if time.time() - stat.st_mtime <= LOCK_STALE_AFTER:
            return False
        pid = _lock_pid()
        if pid > 0 and _pid_alive(pid):
            return False
        # Re-check before removal: another process may have replaced the lock.
        again = MAP_LOCK.stat()
        if again.st_mtime_ns != stat.st_mtime_ns or _lock_pid() != pid:
            return False
        (MAP_LOCK / "pid").unlink(missing_ok=True)
        MAP_LOCK.rmdir()
        return True
    except FileNotFoundError:
        return True
    except OSError:
        return False


@contextmanager
def map_lock():
    deadline = time.monotonic() + LOCK_TIMEOUT
    while True:
        try:
            MAP_LOCK.mkdir(mode=0o700)
        except FileExistsError:
            if stale_lock() and reclaim_stale_lock():
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise LoginError("账号列表正在更新，请稍后重试")
            time.sleep(min(0.05, remaining))
            continue
        pid_file = MAP_LOCK / "pid"
        try:
            fd = os.open(pid_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w", encoding="ascii") as stream:
                stream.write(str(os.getpid()))
                stream.flush()
                os.fsync(stream.fileno())
        except Exception:
            try:
                pid_file.unlink(missing_ok=True)
            except OSError:
                pass
            try:
                MAP_LOCK.rmdir()
            except OSError:
                pass
            raise
        break
    try:
        yield
    finally:
        try:
            (MAP_LOCK / "pid").unlink(missing_ok=True)
        except OSError:
            pass
        try:
            MAP_LOCK.rmdir()
        except OSError:
            pass


def pending_map():
    data = json.loads(MAP_FILE.read_text(encoding="utf-8"))
    if (not isinstance(data, dict) or not isinstance(data.get("accounts"), dict)
            or any(not isinstance(item, dict) or item.get("backend", "web") not in ("web", "api", "bot")
                   for item in data["accounts"].values())):
        raise LoginError("账号列表格式错误，未更改本地数据")
    entry = data["accounts"].get(ACCOUNT)
    if (not isinstance(entry, dict) or data.get("pendingLogin") != ACCOUNT
            or data.get("enabled") is False or entry.get("backend", "api") != "api"
            or entry.get("instance", INSTANCE if ACCOUNT == "api-login" else None) != INSTANCE
            or not entry.get("logging_in")
            or not re.fullmatch(r"api-login|login-api-[0-9a-fA-F]+", ACCOUNT)):
        raise LoginError("登录已取消或过期，请从插件面板重新打开")
    return data


def temporary(name):
    return name in ("api-login", "login") or name.startswith("login-")


def unique_name(accounts, display):
    root = safe_account_name(display)
    # Match normalizeAccount() in lib/accounts.mjs (Object.prototype names).
    if temporary(root) or root in ("__proto__", "constructor", "valueOf", "toString", "toLocaleString",
                                  "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "__defineGetter__",
                                  "__defineSetter__", "__lookupGetter__", "__lookupSetter__"):
        root = "telegram"
    index = 1
    while True:
        suffix = f"-{index}" if index > 1 else ""
        name = root[:40 - len(suffix)] + suffix
        paths = [*session_files(name), api_file(name), token_file(name), BASE / "tg-web-accounts" / name]
        if name not in accounts and not any(os.path.lexists(path) for path in paths):
            return name
        index += 1


def persist(info, credentials, staged, cancelled):
    """Publish disconnected SQLite files and credentials before the account map.

    Roll back only this attempt's new files. Keep staging available for retry
    until the map has been committed. The mapping never contains secrets.
    """
    with map_lock():
        data = pending_map()
        accounts = data["accounts"]
        name = unique_name(accounts, info["profile_name"])
        created = []
        original = MAP_FILE.read_bytes() if MAP_FILE.exists() else None
        try:
            if info["backend"] == "bot":
                BOT_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
                target = token_file(name)
            else:
                target = api_file(name)
                if not staged or not staged.is_file() or not staged.stat().st_size:
                    raise LoginError("未找到有效的临时会话，请重新登录")
                for dst in session_files(name):
                    src = staged.with_name(staged.name + dst.name.split(".session", 1)[1])
                    if src.is_file():
                        fd = os.open(dst, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                        created.append(dst)
                        with os.fdopen(fd, "wb") as out, src.open("rb") as stream:
                            shutil.copyfileobj(stream, out)
                            out.flush()
                            os.fsync(out.fileno())
            write_json(target, credentials)
            created.append(target)
            del accounts[ACCOUNT]
            active = data.get("activeAccount")
            if (not isinstance(active, str) or temporary(active) or not isinstance(accounts.get(active), dict)
                    or accounts[active].get("temp") or accounts[active].get("logged_in") is False):
                active = name
            accounts[name] = {**info, "logged_in": True,
                              "checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
            data.update(activeAccount=active, lastAccount=name, pendingLogin=None)
            if cancelled.is_set():
                raise LoginError("登录已取消")
            write_json(MAP_FILE, data)
            if cancelled.is_set():
                try:
                    if original is None:
                        MAP_FILE.unlink(missing_ok=True)
                    else:
                        write_json(MAP_FILE, json.loads(original))
                except OSError:
                    pass
                raise LoginError("登录已取消")
        except Exception:
            for path in reversed(created):
                path.unlink(missing_ok=True)
            raise
        return name


HINTS = {
    "phone": "填写应用凭据和带区号的手机号。",
    "bot": "在 BotFather 获取机器人 Token，无需填写手机号。",
    "code": "请查看 Telegram 收到的登录验证码。",
    "2fa": "此账号已开启两步验证，请输入密码。",
    "save": "验证已通过，请重试保存，无需再次获取验证码。",
    "logged_in": "登录成功，可关闭此页并返回 Telegram 多账号面板。",
}
ERRORS = {
    "PhoneNumberInvalidError": "手机号无效，请检查国家区号和号码",
    "PhoneNumberBannedError": "该手机号已被 Telegram 限制",
    "ApiIdInvalidError": "API ID 或 API Hash 无效",
    "PhoneCodeInvalidError": "验证码不正确，请重新输入",
    "PasswordHashInvalidError": "两步验证密码不正确，请重试",
    "TimeoutError": "连接超时，请检查网络后重试",
    "ConnectionError": "连接失败，请检查网络后重试",
    "ModuleNotFoundError": "缺少 Telethon 或其依赖，请在插件面板安装运行依赖",
    "ImportError": "Telethon 加载失败，请在插件面板检查运行依赖",
}


class LoginFlow:
    def __init__(self):
        self.cancelled = threading.Event()
        self.busy = threading.Lock()
        self.last_action = time.monotonic()
        self.completed = None
        self.staging = None
        self.reset()

    def reset(self):
        if self.staging:
            self.staging.cleanup()
        self.staging = self.staged = self.info = self.credentials = None
        self.phone = self.phone_code_hash = None
        self.mode = "phone"
        self.error = ""
        self.account = ACCOUNT

    def state(self):
        mode = self.mode
        return {"status": "logged_in" if mode == "logged_in" else f"need_{mode}",
                "mode": mode, "hint": HINTS[mode], "error": self.error,
                "account": self.account, "instance": INSTANCE, "url": LOCAL_URL,
                "apiAvailable": importlib.util.find_spec("telethon") is not None}

    def expired(self):
        now = time.monotonic()
        if self.completed is not None:
            return now - self.completed >= 30
        return now - self.last_action >= 600

    async def api_step(self, action, data):
        # Each HTTP action has its own loop and client. Only the private
        # temporary session is shared. Disconnect before copying SQLite files.
        client = make_client(**self.credentials, path=self.staged)
        client.flood_sleep_threshold = 0
        try:
            await client.connect()
            if action == "start":
                sent = await client.send_code_request(self.phone)
                self.phone_code_hash = sent.phone_code_hash
                self.mode = "code"
                return None
            if action == "code":
                try:
                    await client.sign_in(phone=self.phone, code=data["code"].strip(),
                                         phone_code_hash=self.phone_code_hash)
                except Exception as exc:
                    if type(exc).__name__ != "SessionPasswordNeededError":
                        raise
                    self.mode = "2fa"
                    return None
            else:
                await client.sign_in(password=data["password"])
            me = await client.get_me()
            if not me or not getattr(me, "id", None):
                raise LoginError("未能确认账号，请重试")
            username = getattr(me, "username", None)
            display = " ".join(filter(None, [getattr(me, "first_name", None),
                                             getattr(me, "last_name", None)])).strip()
            return {"backend": "api", "user_id": me.id, "username": username,
                    "profile_name": display or username or f"id{me.id}"}
        finally:
            try:
                await client.disconnect()
            except Exception:
                pass

    async def timed_step(self, action, data):
        return await asyncio.wait_for(self.api_step(action, data), timeout=60)

    def step(self, action, data):
        if action == "reset":
            self.reset()
            return
        allowed = {"phone": ("start", "bot"), "bot": ("start", "bot"),
                   "code": ("code",), "2fa": ("2fa",), "save": ("save",)}
        if action not in allowed.get(self.mode, ()):
            raise LoginError("登录步骤已变化，请按当前页面提示操作")
        if action == "bot":
            self.reset()
            self.mode = "bot"
            token = data.get("token", "").strip()
            if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]{20,}", token):
                raise LoginError("机器人 Token 格式不正确")
            result = bot_api(token, "getMe")
            me = result.get("result") or {}
            if not result.get("ok") or not me.get("id") or not me.get("is_bot"):
                raise LoginError("无法验证机器人，请检查 Token")
            username = me.get("username")
            self.info = {"backend": "bot", "is_bot": True, "user_id": me["id"], "username": username,
                         "profile_name": f"@{username}" if username else me.get("first_name") or f"bot{me['id']}"}
            self.credentials = {"token": token, "id": me["id"], "username": username, "first_name": me.get("first_name")}
        elif action != "save":
            if action == "start":
                self.reset()
                app_id = data.get("api_id", "").strip()
                secret = data.get("api_hash", "").strip()
                self.phone = re.sub(r"[\s()-]", "", data.get("phone", ""))
                if not re.fullmatch(r"[1-9][0-9]{0,9}", app_id) or not secret:
                    raise LoginError("请填写有效的 API ID 和 API Hash")
                if not re.fullmatch(r"\+[1-9][0-9]{4,14}", self.phone):
                    raise LoginError("手机号需要以 + 和国家区号开头")
                self.credentials = {"api_id": int(app_id), "api_hash": secret}
                SESSION_DIR.mkdir(mode=0o700, exist_ok=True, parents=True)
                self.staging = tempfile.TemporaryDirectory(dir=SESSION_DIR, prefix=".login-")
                self.staged = Path(self.staging.name) / "new.session"
            elif action == "code" and not data.get("code", "").strip():
                raise LoginError("请输入验证码")
            elif action == "2fa" and not data.get("password"):
                raise LoginError("请输入两步验证密码")
            self.info = asyncio.run(self.timed_step(action, data))
            if not self.info:
                return
        self.mode = "save"
        name = persist(self.info, self.credentials, self.staged, self.cancelled)
        self.reset()
        self.account = name
        self.mode = "logged_in"
        self.completed = time.monotonic()

    def act(self, data):
        if not self.busy.acquire(blocking=False):
            return {**self.state(), "error": "正在处理上一次请求，请稍候"}
        try:
            if self.completed is not None:
                return self.state()
            if self.expired() or self.cancelled.is_set():
                return {**self.state(), "error": "登录已取消或过期"}
            self.error = ""
            pending_map()
            self.last_action = time.monotonic()
            self.step(data.get("action"), data)
        except LoginError as exc:
            self.error = str(exc)
        except urllib.error.HTTPError as exc:
            self.error = "机器人 Token 无效" if exc.code in (401, 404) else f"机器人请求失败（HTTP {exc.code}）"
        except Exception as exc:
            kind = type(exc).__name__
            if kind in ("PhoneCodeExpiredError", "PhoneCodeHashEmptyError"):
                self.reset()
                self.error = "验证码已过期，请重新获取"
            elif kind == "FloodWaitError":
                self.error = f"Telegram 限流，请等待 {int(exc.seconds)} 秒"
            elif self.mode == "save" or isinstance(exc, (FileNotFoundError, PermissionError, json.JSONDecodeError)):
                self.error = "账号文件读写失败，请检查本机存储后重试"
            else:
                self.error = ERRORS.get(kind, "登录请求失败，请检查网络和输入后重试")
        finally:
            self.busy.release()
        return self.state()


def html_page(instance=""):
    css = (SCRIPT_DIR / "login.css").read_text(encoding="utf-8")
    token = json.dumps(str(instance or "")).replace("<", "\\u003c")
    return """<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Telegram 多账号登录</title><style>__CSS__
[hidden]{display:none!important} #status{min-height:1.5em} #notice{margin-top:1rem}
</style></head><body><main class="box">
<h1>添加 Telegram 账号</h1>
<div class="tabs" id="tabs" role="group" aria-label="登录方式">
<button id="apiTab" aria-selected="true" type="button">API 用户</button>
<button id="botTab" aria-selected="false" type="button">机器人</button>
</div>
<p id="status" class="muted" role="status">正在连接本机服务…</p>
<p id="missing" class="err" hidden>请先在插件面板安装 Telethon 运行依赖，或切换到机器人登录。</p>
<form id="phone" hidden autocomplete="off">
<label for="api_id">API ID</label><input id="api_id" inputmode="numeric" required placeholder="数字 ID">
<label for="api_hash">API Hash</label><input id="api_hash" type="password" required autocomplete="off">
<label for="number">手机号（含国家区号）</label><input id="number" type="tel" inputmode="tel" placeholder="+86 …" required>
<button id="start">发送验证码</button></form>
<form id="bot" hidden autocomplete="off">
<label for="token">机器人 Token</label><input id="token" type="password" required autocomplete="off">
<button>登录机器人</button></form>
<form id="code" hidden autocomplete="off"><label for="otp">Telegram 验证码</label>
<input id="otp" type="text" inputmode="numeric" autocomplete="one-time-code" required><button>验证并继续</button></form>
<form id="2fa" hidden autocomplete="off"><label for="password">两步验证密码</label>
<input id="password" type="password" required autocomplete="off"><button>登录</button></form>
<form id="save" hidden><button>重试保存</button></form>
<button type="button" id="reset" class="secondary" hidden>重新开始</button>
<div id="error" class="err" role="alert"></div>
<p id="notice" class="muted">凭据仅保存在本机。请勿将验证码、密码或 Token 发到聊天中。</p>
</main><script>
const el = id => document.getElementById(id);
const TOKEN = __TOKEN__;
const forms = ['phone','bot','code','2fa','save'];
let state, busy = false;
function render(s) {
  state = s;
  const first = ['phone','bot'].includes(s.mode), done = s.mode === 'logged_in';
  for (const id of forms) {
    el(id).hidden = id !== s.mode;
    if (el(id).hidden) el(id).reset();
  }
  el('tabs').hidden = !first;
  el('apiTab').setAttribute('aria-selected',String(s.mode === 'phone'));
  el('botTab').setAttribute('aria-selected',String(s.mode === 'bot'));
  el('reset').hidden = done || first;
  el('missing').hidden = s.mode !== 'phone' || s.apiAvailable;
  el('start').disabled = !s.apiAvailable;
  el('status').className = done ? 'ok' : 'muted';
  el('status').textContent = s.hint;
  el('error').textContent = s.error || '';
  el('notice').hidden = done;
}
function switchTo(mode) {
  if (busy || !state) return;
  render({...state,mode,error:'',hint:mode === 'bot' ? '输入 BotFather 提供的机器人 Token。' : '填写应用凭据和带区号的手机号。'});
}
el('apiTab').onclick = () => switchTo('phone');
el('botTab').onclick = () => switchTo('bot');
async function request(data) {
  if (busy) return;
  busy = true;
  document.querySelectorAll('button').forEach(b => b.disabled = true);
  el('error').textContent = '';
  el('status').textContent = '正在处理，请稍候…';
  try {
    const response = data ? await fetch('/api/action',{method:'POST',headers:{'Content-Type':'application/json',
      'x-tg-instance':TOKEN},body:JSON.stringify(data)}) : await fetch('/api/state',{headers:{'x-tg-instance':TOKEN}});
    if (!response.ok) throw Error();
    state = await response.json();
  } catch {
    const error = '本机登录服务连接中断，请刷新检查状态或从插件面板重新打开。';
    if (state) state = {...state,error}; else el('status').textContent = error;
  } finally {
    busy = false;
    document.querySelectorAll('button').forEach(b => b.disabled = false);
    if (state) render(state);
  }
}
const payload = {
  phone:() => ({action:'start',api_id:el('api_id').value,api_hash:el('api_hash').value,phone:el('number').value}),
  bot:() => ({action:'bot',token:el('token').value}), code:() => ({action:'code',code:el('otp').value}),
  '2fa':() => ({action:'2fa',password:el('password').value}), save:() => ({action:'save'})
};
for (const id of forms) el(id).onsubmit = event => {event.preventDefault();request(payload[id]());};
el('reset').onclick = () => request({action:'reset'});
request();
// Keep the short-lived service alive while this page is open, without touching forms.
setInterval(() => { if (!busy) fetch('/api/state',{headers:{'x-tg-instance':TOKEN}}).catch(()=>{}); }, 30000);
</script></body></html>""".replace("__CSS__", css).replace("__TOKEN__", token)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # Do not log request URLs, headers or credentials.

    def reply(self, data, status=200):
        html = isinstance(data, str)
        body = (data if html else json.dumps(data, ensure_ascii=False)).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ("text/html" if html else "application/json") + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'")
        self.end_headers()
        self.wfile.write(body)

    def local(self):
        return (self.headers.get("Host") == f"127.0.0.1:{PORT}"
                and self.headers.get("Origin", LOCAL_URL) == LOCAL_URL)

    def do_GET(self):
        if not self.local():
            return self.reply({}, 403)
        url = urlsplit(self.path)
        if url.path == "/":
            token = (parse_qs(url.query).get("token") or [""])[0]
            if not hmac.compare_digest(token.encode(), INSTANCE.encode()):
                return self.reply({}, 403)
            self.server.flow.last_action = time.monotonic()
            return self.reply(html_page(INSTANCE))
        if url.path == "/api/state":
            key = self.headers.get("x-tg-instance", "").encode()
            if not hmac.compare_digest(key, INSTANCE.encode()):
                return self.reply({}, 403)
            self.server.flow.last_action = time.monotonic()
            return self.reply(self.server.flow.state())
        self.reply({}, 404)

    def do_POST(self):
        key = self.headers.get("x-tg-instance", "").encode()
        if not self.local() or not hmac.compare_digest(key, INSTANCE.encode()):
            return self.reply({}, 403)
        if self.path == "/api/shutdown":
            self.server.flow.cancelled.set()
            return self.reply({"ok": True})
        if self.path != "/api/action":
            return self.reply({}, 404)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if self.headers.get_content_type() != "application/json" or not 0 < length <= 8192:
                raise ValueError
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict) or not all(isinstance(v, str) for v in data.values()):
                raise ValueError
        except (ValueError, RecursionError):
            return self.reply({"error": "请求格式错误"}, 400)
        self.reply(self.server.flow.act(data))


class LoginServer(ThreadingHTTPServer):
    # Do the TLS handshake in a request thread so a stalled local connection
    # cannot block service expiry or shutdown. Wait for bounded actions to finish.
    daemon_threads = False
    timeout = 0.5

    def get_request(self):
        conn, address = super().get_request()
        conn.settimeout(10)
        return self.context.wrap_socket(conn, server_side=True, do_handshake_on_connect=False), address

    def handle_error(self, request, client_address):
        pass  # Closed tabs / cancelled TLS handshakes should not create logs.


def main():
    os.umask(0o077)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(CERT, KEY)  # Fail closed: no HTTP fallback.
    flow = LoginFlow()
    try:
        with LoginServer(("127.0.0.1", PORT), Handler) as server:
            server.context = context
            server.flow = flow
            while not flow.cancelled.is_set() and not flow.expired():
                server.handle_request()
    finally:
        flow.reset()


if __name__ == "__main__":
    main()
