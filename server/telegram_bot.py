#!/usr/bin/env python3
"""Telegram Bot API helper for dsh-go-telegram."""
import json
import mimetypes
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from telegram_api import CONFIG_DIR as BASE, safe_account_name  # noqa: E402

BOT_DIR = BASE / "tg-bot-accounts"


def token_file(account="main"):
    return BOT_DIR / f"{safe_account_name(account)}.json"


def api(token, method, params=None):
    url = f"https://api.telegram.org/bot{token}/{method}"
    data = urllib.parse.urlencode(params or {}).encode("utf-8") if params else None
    request = urllib.request.Request(url, data=data)
    with urllib.request.urlopen(request, timeout=20) as response:
        result = json.loads(response.read().decode("utf-8"))
        if not result.get("ok"):
            # Error descriptions may echo request content or the URL (which contains the token).
            return {"ok": False}
        return result


def api_multipart(token, method, fields, file_path, file_field):
    boundary = "----dshgo" + uuid.uuid4().hex
    body = bytearray()
    for key, value in fields.items():
        if value is None:
            continue
        body.extend(f"--{boundary}\r\n".encode("utf-8"))
        body.extend(f'Content-Disposition: form-data; name="{key}"\r\n\r\n'.encode("utf-8"))
        body.extend(str(value).encode("utf-8"))
        body.extend(b"\r\n")
    name = Path(file_path).name.replace('"', "_").replace("\r", "").replace("\n", "")
    mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
    body.extend(f"--{boundary}\r\n".encode("utf-8"))
    body.extend(f'Content-Disposition: form-data; name="{file_field}"; filename="{name}"\r\n'.encode("utf-8"))
    body.extend(f"Content-Type: {mime}\r\n\r\n".encode("utf-8"))
    body.extend(Path(file_path).read_bytes())
    body.extend(b"\r\n")
    body.extend(f"--{boundary}--\r\n".encode("utf-8"))
    request = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/{method}",
        data=bytes(body),
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        result = json.loads(response.read().decode("utf-8"))
        if not result.get("ok"):
            return {"ok": False}
        return result


def load_token(account):
    path = token_file(account)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return str(data.get("token") or "")
    except Exception:
        return ""


def profile_name(me):
    username = me.get("username")
    if username:
        return "@" + str(username)
    return str(me.get("first_name") or f"bot{me.get('id', '')}")


def send_message(token, action):
    chat = action.get("chat")
    text = action.get("text")
    file_path = action.get("file")
    if not chat:
        return {"ok": False, "error": "缺少 chat"}
    if file_path:
        path = Path(str(file_path))
        if not path.is_file():
            return {"ok": False, "error": "文件不存在"}
        if path.stat().st_size > 50 * 1024 * 1024:
            return {"ok": False, "error": "机器人发送文件不能超过 50 MB"}
        ext = path.suffix.lower()
        if ext in (".jpg", ".jpeg", ".png", ".webp"):
            method, field = "sendPhoto", "photo"
        elif ext in (".ogg", ".opus"):
            method, field = "sendVoice", "voice"
        elif ext in (".mp3", ".m4a", ".flac", ".wav"):
            method, field = "sendAudio", "audio"
        elif ext in (".mp4", ".mov", ".mkv", ".webm"):
            method, field = "sendVideo", "video"
        else:
            method, field = "sendDocument", "document"
        fields = {
            "chat_id": chat,
            "disable_notification": "true" if action.get("disable_notification") else "false",
        }
        if text is not None:
            fields["caption"] = text
        if action.get("reply_to") is not None:
            fields["reply_to_message_id"] = str(action["reply_to"])
        if action.get("parse_mode"):
            fields["parse_mode"] = str(action["parse_mode"])
        res = api_multipart(token, method, fields, str(path), field)
        if not res.get("ok"):
            return {"ok": False, "error": "发送失败"}
        return {"ok": True, "message": res.get("result")}
    if text is None:
        return {"ok": False, "error": "缺少 text"}
    params = {
        "chat_id": chat,
        "text": text,
        "disable_notification": "true" if action.get("disable_notification") else "false",
    }
    if action.get("reply_to") is not None:
        params["reply_to_message_id"] = str(action["reply_to"])
    if action.get("parse_mode"):
        params["parse_mode"] = str(action["parse_mode"])
    res = api(token, "sendMessage", params)
    if not res.get("ok"):
        return {"ok": False, "error": res.get("description") or "发送失败"}
    return {"ok": True, "message": res.get("result")}


def run_json(action):
    account = str(action.get("account") or "main")
    if account != safe_account_name(account):
        return {"ok": False, "error": "账号标识无效"}
    token = load_token(account)
    if not token:
        return {"ok": False, "error": f"机器人账号 {account} 还没有登录"}
    act = action.get("action") or "status"
    try:
        if act in ("status", "getMe"):
            res = api(token, "getMe")
            if not res.get("ok"):
                return {"ok": False, "error": res.get("description") or "机器人登录失效"}
            me = res.get("result") or {}
            return {
                "ok": True,
                "logged_in": True,
                "account": account,
                "logged_in_as_bot": True,
                "profile_name": profile_name(me),
                "username": me.get("username"),
                "user_id": me.get("id"),
                "me": me,
            }

        if act == "send":
            try:
                return send_message(token, action)
            except urllib.error.HTTPError as exc:
                if exc.code == 429:
                    try:
                        retry = int((exc.headers or {}).get("Retry-After", 30))
                    except (TypeError, ValueError):
                        retry = 30
                    return {"ok": False, "error": f"Telegram 限流，需等待 {retry} 秒", "retry_after": retry}
                if 500 <= exc.code < 600:
                    return {"ok": False, "outcome": "unknown", "error": "发送结果未确认，请手动核实，不要重发"}
                return {"ok": False, "error": f"机器人请求失败（HTTP {exc.code}）"}
            except (urllib.error.URLError, TimeoutError, OSError):
                return {"ok": False, "outcome": "unknown", "error": "发送结果未确认，请手动核实，不要重发"}

        if act == "react":
            chat = action.get("chat")
            try:
                message_id = int(action.get("message_id"))
            except (TypeError, ValueError):
                return {"ok": False, "error": "message_id 无效"}
            emoji = str(action.get("emoji") or "").strip()
            if not chat or not emoji:
                return {"ok": False, "error": "缺少 chat、message_id 或 emoji"}
            params = {
                "chat_id": chat,
                "message_id": str(message_id),
                "reaction": json.dumps([{"type": "emoji", "emoji": emoji}], ensure_ascii=False),
            }
            res = api(token, "setMessageReaction", params)
            if not res.get("ok"):
                return {"ok": False, "error": "回应失败"}
            return {"ok": True, "reacted": message_id, "emoji": emoji}

        if act == "get_updates":
            params = {
                "limit": min(int(action.get("limit") or 20), 100),
                "timeout": 0,
            }
            if action.get("offset") is not None:
                params["offset"] = int(action["offset"])
            res = api(token, "getUpdates", params)
            if not res.get("ok"):
                return {"ok": False, "error": res.get("description") or "读取更新失败"}
            return {"ok": True, "updates": res.get("result") or []}

        if act == "get_chat":
            chat = action.get("chat")
            if not chat:
                return {"ok": False, "error": "缺少 chat"}
            res = api(token, "getChat", {"chat_id": chat})
            if not res.get("ok"):
                return {"ok": False, "error": res.get("description") or "读取会话失败"}
            return {"ok": True, "chat": res.get("result")}

        if act == "get_chat_member":
            chat = action.get("chat")
            user_id = action.get("user_id")
            if not chat or user_id is None:
                return {"ok": False, "error": "缺少 chat 或 user_id"}
            res = api(token, "getChatMember", {"chat_id": chat, "user_id": str(user_id)})
            if not res.get("ok"):
                return {"ok": False, "error": res.get("description") or "读取成员失败"}
            return {"ok": True, "member": res.get("result")}

        if act == "get_chat_administrators":
            chat = action.get("chat")
            if not chat:
                return {"ok": False, "error": "缺少 chat"}
            res = api(token, "getChatAdministrators", {"chat_id": chat})
            if not res.get("ok"):
                return {"ok": False, "error": "读取管理员失败"}
            return {"ok": True, "administrators": res.get("result") or []}

        if act == "download":
            file_id = action.get("file_id")
            if not file_id:
                return {"ok": False, "error": "缺少 file_id"}
            roots = [Path("/sdcard/Download/DSH-Go").resolve(), (BASE / "tg-downloads").resolve()]
            if action.get("path"):
                target = Path(str(action["path"])).expanduser().resolve()
            else:
                target = (BASE / "tg-downloads" / safe_account_name(account) / "bot").resolve()
            if not any(target == root or root in target.parents for root in roots):
                return {"ok": False, "error": "下载目录必须位于 /sdcard/Download/DSH-Go 或插件下载目录内"}
            if target.exists() and target.is_file():
                return {"ok": False, "error": "下载路径必须是一个目录"}
            res = api(token, "getFile", {"file_id": file_id})
            if not res.get("ok"):
                return {"ok": False, "error": "读取文件信息失败"}
            remote = (res.get("result") or {}).get("file_path")
            if not remote:
                return {"ok": False, "error": "文件路径不可用"}
            target.mkdir(mode=0o700, parents=True, exist_ok=True)
            name = Path(remote).name
            if not name or name in (".", ".."):
                return {"ok": False, "error": "文件名无效"}
            out = target / name
            suffix = out.suffix
            stem = out.stem
            counter = 1
            while out.exists():
                out = target / f"{stem}-{counter}{suffix}"
                counter += 1
            fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                with os.fdopen(fd, "wb") as stream:
                    with urllib.request.urlopen(f"https://api.telegram.org/file/bot{token}/{remote}", timeout=60) as response:
                        while True:
                            chunk = response.read(65536)
                            if not chunk:
                                break
                            stream.write(chunk)
            except Exception:
                try:
                    out.unlink()
                except OSError:
                    pass
                raise
            return {"ok": True, "path": str(out), "size": out.stat().st_size}

        if act == "ban_chat_member":
            chat = action.get("chat")
            user_id = action.get("user_id")
            if not chat or user_id is None:
                return {"ok": False, "error": "缺少 chat 或 user_id"}
            res = api(token, "banChatMember", {"chat_id": chat, "user_id": str(user_id)})
            if not res.get("ok"):
                return {"ok": False, "error": res.get("description") or "封禁失败"}
            return {"ok": True, "result": res.get("result")}

        if act == "unban_chat_member":
            chat = action.get("chat")
            user_id = action.get("user_id")
            if not chat or user_id is None:
                return {"ok": False, "error": "缺少 chat 或 user_id"}
            res = api(token, "unbanChatMember", {"chat_id": chat, "user_id": str(user_id)})
            if not res.get("ok"):
                return {"ok": False, "error": res.get("description") or "解封失败"}
            return {"ok": True, "result": res.get("result")}

        return {"ok": False, "error": f"未知 action：{act}"}
    except urllib.error.HTTPError as exc:
        return {"ok": False, "error": f"机器人请求失败（HTTP {exc.code}）"}
    except Exception as exc:
        return {"ok": False, "error": f"机器人请求失败（{type(exc).__name__}）"}


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "json":
        try:
            data = json.loads(sys.stdin.read() or "{}")
        except Exception as exc:
            print(json.dumps({"ok": False, "error": f"JSON 解析失败：{exc}"}, ensure_ascii=False))
            return 0
        print(json.dumps(run_json(data), ensure_ascii=False))
        return 0
    print("usage: telegram_bot.py json")
    return 2


if __name__ == "__main__":
    sys.exit(main())
