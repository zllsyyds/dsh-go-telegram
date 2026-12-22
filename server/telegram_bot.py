#!/usr/bin/env python3
"""Telegram Bot API helper for dsh-go-telegram."""
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

BASE = Path("/root/.config/ksu-adb-control")
BOT_DIR = BASE / "tg-bot-accounts"
SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from telegram_api import safe_account_name  # noqa: E402


def token_file(account="main"):
    BOT_DIR.mkdir(parents=True, exist_ok=True)
    return BOT_DIR / f"{safe_account_name(account)}.json"


def api(token, method, params=None):
    url = f"https://api.telegram.org/bot{token}/{method}"
    data = urllib.parse.urlencode(params or {}).encode("utf-8") if params else None
    request = urllib.request.Request(url, data=data)
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.loads(response.read().decode("utf-8"))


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


def run_json(action):
    account = str(action.get("account") or "main")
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
            chat = action.get("chat")
            text = action.get("text")
            if not chat:
                return {"ok": False, "error": "缺少 chat"}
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
        try:
            data = json.loads(exc.read().decode("utf-8"))
            message = data.get("description") or f"HTTP {exc.code}"
        except Exception:
            message = f"HTTP {exc.code}"
        if token:
            message = str(message).replace(token, "***")
        return {"ok": False, "error": message}
    except Exception as exc:
        message = f"{type(exc).__name__}: {exc}"
        if token:
            message = message.replace(token, "***")
        return {"ok": False, "error": message}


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
