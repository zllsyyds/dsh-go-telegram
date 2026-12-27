#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 zllsyyds
# SPDX-License-Identifier: GPL-3.0-only
"""Telegram Bot API helper for dsh-go-telegram."""
import http.client
import json
import mimetypes
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from telegram_api import CONFIG_DIR as BASE, safe_account_name, write_json  # noqa: E402
from tg_files import account_map_lock, FileNotAllowedError, UploadFileError, cleanup_snapshot, snapshot_file  # noqa: E402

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


def chat_cache_file():
    return BASE / "tg-bot-chats.json"


def load_chat_cache():
    try:
        data = json.loads(chat_cache_file().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def cached_chats(account, cache=None):
    items = (load_chat_cache() if cache is None else cache).get(account)
    if not isinstance(items, list):
        return []
    result = []
    for item in items:
        if not isinstance(item, dict) or item.get("id") is None:
            continue
        result.append({
            "id": item.get("id"),
            "title": item.get("title") or item.get("username") or str(item.get("id")),
            "username": item.get("username"),
            "type": item.get("type"),
        })
    return result[:50]


def remember_chats(account, chats):
    if isinstance(chats, dict):
        chats = [chats]
    fresh = []
    for chat in chats or []:
        if not isinstance(chat, dict) or chat.get("id") is None:
            continue
        fresh.append({
            "id": chat.get("id"),
            "title": chat.get("title") or chat.get("username") or chat.get("first_name") or str(chat.get("id")),
            "username": chat.get("username"),
            "type": chat.get("type"),
        })
    if not fresh:
        return
    try:
        BASE.mkdir(parents=True, exist_ok=True, mode=0o700)
        # Different bots can run in parallel. Merge into the latest snapshot
        # while holding the same lock that the panel uses to remove accounts.
        with account_map_lock(BASE / "tg-web-accounts.json.lock"):
            data = load_chat_cache()
            merged = {}
            for item in fresh + cached_chats(account, data):
                merged.setdefault(str(item.get("id")), item)
            data[account] = list(merged.values())[:50]
            write_json(chat_cache_file(), data)
    except Exception:
        # A cache failure must not turn a completed send into a retry.
        pass


def chats_from_updates(updates):
    chats = {}
    for update in updates:
        if not isinstance(update, dict):
            continue
        msg = update.get("message") or update.get("edited_message") or update.get("channel_post") or update.get("edited_channel_post")
        if msg is None and isinstance(update.get("callback_query"), dict):
            msg = update["callback_query"].get("message")
        if not isinstance(msg, dict):
            continue
        chat = msg.get("chat") or {}
        chat_id = chat.get("id")
        if chat_id is None:
            continue
        chats.setdefault(chat_id, {
            "id": chat_id,
            "title": chat.get("title") or chat.get("username") or chat.get("first_name") or str(chat_id),
            "username": chat.get("username"),
            "type": chat.get("type"),
        })
    return list(chats.values())


def retry_after(exc):
    try:
        return int((exc.headers or {}).get("Retry-After", 30))
    except (TypeError, ValueError):
        return 30


def send_message(token, action):
    chat = action.get("chat")
    text = action.get("text")
    file_path = action.get("file")
    if not chat:
        return {"ok": False, "error": "缺少 chat"}
    if file_path:
        tmpdir = None
        try:
            try:
                path, tmpdir, _ = snapshot_file(file_path, action.get("file_sha256"))
            except FileNotAllowedError:
                return {"ok": False, "error": "文件不在允许的上传目录"}
            except UploadFileError as exc:
                return {"ok": False, "error": str(exc)}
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
            limit_mb = 10 if method == "sendPhoto" else 50
            if path.stat().st_size > limit_mb * 1024 * 1024:
                kind = "图片" if method == "sendPhoto" else "文件"
                return {"ok": False, "error": f"机器人发送{kind}不能超过 {limit_mb} MB"}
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
        finally:
            cleanup_snapshot(tmpdir)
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

        if act == "health":
            res = api(token, "getMe")
            if not res.get("ok"):
                return {"ok": False, "error": "机器人登录失效"}
            me = res.get("result") or {}
            webhook = None
            try:
                hook = api(token, "getWebhookInfo")
                if hook.get("ok"):
                    info = hook.get("result") or {}
                    webhook = {
                        "url": str(info.get("url") or ""),
                        "pending_update_count": int(info.get("pending_update_count") or 0),
                        "last_error_date": info.get("last_error_date"),
                        "last_error_message": str(info.get("last_error_message") or ""),
                    }
            except Exception:
                webhook = None
            updated = None
            try:
                updated = datetime.fromtimestamp(
                    token_file(account).stat().st_mtime, timezone.utc
                ).isoformat()
            except OSError:
                updated = None
            return {
                "ok": True,
                "account": account,
                "logged_in": True,
                "user_id": me.get("id"),
                "username": me.get("username"),
                "profile_name": profile_name(me),
                "is_bot": bool(me.get("is_bot")),
                "can_join_groups": me.get("can_join_groups"),
                "can_read_all_group_messages": me.get("can_read_all_group_messages"),
                "token_updated_at": updated,
                "webhook": webhook,
            }

        if act == "send":
            try:
                result = send_message(token, action)
                if result.get("ok"):
                    remember_chats(account, (result.get("message") or {}).get("chat"))
                return result
            except urllib.error.HTTPError as exc:
                if exc.code == 429:
                    retry = retry_after(exc)
                    return {"ok": False, "error": f"Telegram 限流，需等待 {retry} 秒", "retry_after": retry}
                if 500 <= exc.code < 600:
                    return {"ok": False, "outcome": "unknown", "error": "发送结果未确认，请手动核实，不要重发"}
                return {"ok": False, "error": f"机器人请求失败（HTTP {exc.code}）"}
            except (urllib.error.URLError, http.client.HTTPException, ValueError, TimeoutError, OSError):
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
            updates = res.get("result") or []
            remember_chats(account, chats_from_updates(updates))
            return {"ok": True, "updates": updates}

        if act == "chats":
            params = {
                "limit": min(int(action.get("limit") or 20), 100),
                "timeout": 0,
            }
            try:
                res = api(token, "getUpdates", params)
            except urllib.error.HTTPError as exc:
                if exc.code != 409:
                    raise
                res = {"ok": False}
            if not res.get("ok"):
                cached = cached_chats(account)
                return {
                    "ok": True,
                    "chats": cached,
                    "source": "cache",
                    "warning": "机器人使用了 webhook，无法读取最新会话；显示本地记录，可先用默认频道手动填写",
                }
            remember_chats(account, chats_from_updates(res.get("result") or []))
            return {"ok": True, "chats": cached_chats(account), "source": "updates"}

        if act == "remember_chat":
            chat = action.get("chat")
            if not chat:
                return {"ok": False, "error": "缺少 chat"}
            res = api(token, "getChat", {"chat_id": chat})
            if not res.get("ok"):
                return {"ok": False, "error": "读取会话失败，请确认会话 ID 或机器人已在该会话中"}
            info = res.get("result") or {}
            remember_chats(account, info)
            return {"ok": True, "chat": info}

        if act == "unread":
            params = {
                "limit": min(int(action.get("limit") or 20), 100),
                "timeout": 0,
            }
            res = api(token, "getUpdates", params)
            if not res.get("ok"):
                return {"ok": False, "error": "读取更新失败，可能机器人未启用更新或使用了 webhook"}
            updates = res.get("result") or []
            chats = {}
            for update in updates:
                if not isinstance(update, dict):
                    continue
                msg = update.get("message") or update.get("edited_message") or update.get("channel_post") or update.get("edited_channel_post")
                if msg is None and isinstance(update.get("callback_query"), dict):
                    msg = update["callback_query"].get("message")
                if not isinstance(msg, dict):
                    continue
                chat = msg.get("chat") or {}
                chat_id = chat.get("id")
                if chat_id is None:
                    continue
                entry = chats.setdefault(chat_id, {
                    "id": chat_id,
                    "title": chat.get("title") or chat.get("username") or chat.get("first_name") or str(chat_id),
                    "type": chat.get("type"),
                    "unread": 0,
                })
                entry["unread"] += 1
            items = sorted(chats.values(), key=lambda item: -item["unread"])
            remember_chats(account, list(chats.values()))
            return {"ok": True, "total": sum(item["unread"] for item in items), "chats": items[:50]}

        if act == "get_chat":
            chat = action.get("chat")
            if not chat:
                return {"ok": False, "error": "缺少 chat"}
            res = api(token, "getChat", {"chat_id": chat})
            if not res.get("ok"):
                return {"ok": False, "error": res.get("description") or "读取会话失败"}
            remember_chats(account, res.get("result"))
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

        if act == "leave":
            chat = action.get("chat")
            if not chat:
                return {"ok": False, "error": "缺少 chat"}
            res = api(token, "leaveChat", {"chat_id": chat})
            if not res.get("ok"):
                return {"ok": False, "error": res.get("description") or "退出失败"}
            return {"ok": True, "result": res.get("result")}

        return {"ok": False, "error": f"未知 action：{act}"}
    except urllib.error.HTTPError as exc:
        if exc.code == 429:
            retry = retry_after(exc)
            return {"ok": False, "error": f"Telegram 限流，需等待 {retry} 秒", "retry_after": retry}
        if 500 <= exc.code < 600 and act in ("react", "ban_chat_member", "unban_chat_member"):
            return {"ok": False, "outcome": "unknown", "error": "操作结果未确认，请手动核实，不要重复操作"}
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
