#!/usr/bin/env python3
"""Multi-account Telegram API helper for the local DSH Telegram plugin.

Interactive mode:
  python telegram_api.py configure
  python telegram_api.py login [phone|qr]
  python telegram_api.py status

JSON mode (used by the DSH tool):
  echo '{"action":"status"}' | python telegram_api.py json
"""

import asyncio
import getpass
import hashlib
import json
import os
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

CONFIG_DIR = Path(os.environ.get("DSH_TG_BASE") or "/root/.config/ksu-adb-control")
API_FILE = CONFIG_DIR / "telegram_api.json"
SESSION_DIR = CONFIG_DIR / "tg-api-accounts"


def secure_file(path: Path):
    try:
        path.chmod(0o600)
    except OSError:
        pass


def write_json(path, data):
    """Replace atomically, with no interval in which credentials are readable by others."""
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(data, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def api_file(account):
    return SESSION_DIR / f"{safe_account_name(account)}.api.json"


def load_api(account="main"):
    # Only legacy accounts without their own settings use the global fallback.
    for path in (api_file(account), API_FILE):
        if not path.exists():
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if data["api_id"] and data["api_hash"]:
                return int(data["api_id"]), str(data["api_hash"])
        except (OSError, ValueError, KeyError, TypeError):
            if path != API_FILE:
                return None
        if path != API_FILE:
            return None
    api_id = os.environ.get("TG_API_ID") or os.environ.get("DSH_TG_API_ID")
    api_hash = os.environ.get("TG_API_HASH") or os.environ.get("DSH_TG_API_HASH")
    if api_id and api_id.isdecimal() and api_hash:
        return int(api_id), str(api_hash)
    return None


def configure():
    print("需要从 https://my.telegram.org 获取 api_id 和 api_hash")
    api_id = input("api_id: ").strip()
    if not api_id.isdigit():
        raise SystemExit("api_id 必须是数字")
    api_hash = getpass.getpass("api_hash（输入不回显）: ").strip()
    if not api_hash:
        raise SystemExit("api_hash 不能为空")
    CONFIG_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    write_json(API_FILE, {"api_id": int(api_id), "api_hash": api_hash})
    print("已保存 api_id / api_hash（仅本机保存）")


def safe_account_name(value):
    import re
    name = re.sub(r"\s+", "_", str(value or "").strip())
    name = re.sub(r"[^\w-]", "", name, flags=re.UNICODE)[:40]
    return name or "main"


def session_file(account="main"):
    SESSION_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    return SESSION_DIR / f"{safe_account_name(account)}.session"


def session_files(account="main"):
    base = session_file(account)
    return [Path(str(base) + suffix) for suffix in ("", "-journal", "-wal", "-shm")]


def make_client(api_id, api_hash, account="main", *, path=None):
    from telethon import TelegramClient

    return TelegramClient(str(path or session_file(account)), api_id, api_hash)


def print_qr(url: str):
    import qrcode

    qr = qrcode.QRCode(border=1)
    qr.add_data(url)
    qr.make(fit=True)
    print("请用手机 Telegram「设置 → 设备 → 扫描二维码」扫描：")
    qr.print_ascii(invert=True)


async def ensure_authorized(client):
    from telethon.errors import SessionPasswordNeededError

    if await client.is_user_authorized():
        return True

    print("登录方式：")
    print("  1. 手机号验证码登录")
    print("  2. 二维码登录")
    choice = input("选择 [1/2]（默认 1）: ").strip() or "1"

    if choice == "2":
        qr = await client.qr_login()
        print_qr(qr.url)
        while True:
            try:
                await qr.wait()
                break
            except asyncio.TimeoutError:
                await qr.recreate()
                print("二维码已过期，已刷新：")
                print_qr(qr.url)
            except SessionPasswordNeededError:
                password = getpass.getpass("两步验证密码（输入不回显）: ")
                await client.sign_in(password=password)
                break
    else:
        phone = input("手机号（含国家区号，如 +8613800000000）: ").strip()
        if not phone:
            raise SystemExit("手机号不能为空")
        sent = await client.send_code_request(phone)
        code = getpass.getpass("Telegram 验证码（输入不回显）: ").strip()
        try:
            await client.sign_in(phone, code, phone_code_hash=sent.phone_code_hash)
        except SessionPasswordNeededError:
            password = getpass.getpass("两步验证密码（输入不回显）: ")
            await client.sign_in(password=password)

    return await client.is_user_authorized()


async def login(mode="phone", account="main"):
    api = load_api(account)
    if api is None:
        print("还没有配置 api_id / api_hash，先运行 configure。")
        configure()
        api = load_api(account)
        if not api:
            raise SystemExit("账号 API 配置无效")
    client = None
    try:
        client = make_client(*api, account)
        await client.connect()
        if not await client.is_user_authorized():
            if mode == "qr":
                qr = await client.qr_login()
                print_qr(qr.url)
                while True:
                    try:
                        await qr.wait()
                        break
                    except asyncio.TimeoutError:
                        await qr.recreate()
                        print("二维码已过期，已刷新：")
                        print_qr(qr.url)
                    except Exception as exc:
                        if type(exc).__name__ == "SessionPasswordNeededError":
                            password = getpass.getpass("两步验证密码（输入不回显）: ")
                            await client.sign_in(password=password)
                            break
                        raise
            else:
                await ensure_authorized(client)
        me = await client.get_me()
        if me and not api_file(account).exists():
            write_json(api_file(account), {"api_id": api[0], "api_hash": api[1]})
        print(f"已登录：{getattr(me, 'first_name', '')} (@{getattr(me, 'username', '-')}) id={me.id}")
    finally:
        if client is not None:
            try:
                await client.disconnect()
            except Exception:
                pass
        for path in session_files(account):
            secure_file(path)


def parse_chat(chat):
    if isinstance(chat, int):
        return chat
    text = str(chat).strip()
    if text.startswith("https://t.me/"):
        rest = text[len("https://t.me/"):].split("?", 1)[0].rstrip("/")
        parts = rest.split("/")
        if parts and parts[0] not in ("c",):
            return "@" + parts[0]
    if text.startswith("http://t.me/"):
        return parse_chat("https://t.me/" + text[len("http://t.me/"):])
    if text.lstrip("-").isdigit():
        return int(text)
    return text


async def resolve_entity(client, chat):
    key = parse_chat(chat)
    try:
        return await client.get_entity(key)
    except Exception:
        wanted = key if isinstance(key, int) else None
        if wanted is not None:
            async for dialog in client.iter_dialogs(limit=500):
                if dialog.id == wanted:
                    return dialog.entity
        raise


def msg_dict(msg):
    sender = msg.sender
    sender_name = ""
    if sender is not None:
        sender_name = " ".join(x for x in [getattr(sender, "first_name", ""), getattr(sender, "last_name", "")] if x)
    text = msg.text or msg.message or ""
    return {
        "id": msg.id,
        "chat_id": msg.chat_id,
        "sender_id": msg.sender_id,
        "sender_name": sender_name,
        "date": msg.date.isoformat() if msg.date else None,
        "text": text[:4000],
        "reply_to": msg.reply_to_msg_id if getattr(msg, "reply_to_msg_id", None) else None,
        "media": bool(msg.media),
        "media_type": type(msg.media).__name__ if msg.media else None,
    }


def user_dict(user):
    if user is None:
        return None
    return {
        "id": user.id,
        "username": getattr(user, "username", None),
        "first_name": getattr(user, "first_name", None),
        "last_name": getattr(user, "last_name", None),
        "bot": bool(getattr(user, "bot", False)),
    }


async def run_json(action):
    try:
        from telethon import errors
    except ImportError:
        return {"ok": False, "error": "缺少 Telethon，请先在插件面板安装运行依赖"}
    account = str(action.get("account") or "main")
    if account != safe_account_name(account):
        return {"ok": False, "error": "账号标识无效"}
    api = load_api(account)
    if api is None:
        return {"ok": False, "error": "账号 API 配置缺失或无效，请在插件面板重新登录"}
    if not session_file(account).is_file():
        return {"ok": False, "error": "账号会话不存在，请在插件面板重新登录"}
    client = None
    try:
        client = make_client(*api, account)
        await client.connect()
        if not await client.is_user_authorized():
            return {"ok": False, "error": f"账号 {account} 还没有登录 Telegram API"}
        act = action.get("action")
        if act == "logout":
            if await client.log_out() is not True:
                return {"ok": False, "error": "Telegram 未确认退出，已保留本地账号"}
            return {"ok": True, "logged_out": True, "account": account}

        me = await client.get_me()

        if act in ("status", "whoami"):
            profile_name = " ".join(x for x in [getattr(me, "first_name", ""), getattr(me, "last_name", "")] if x).strip()
            if not profile_name:
                profile_name = getattr(me, "username", None) or f"id{me.id}"
            return {
                "ok": True,
                "logged_in": True,
                "account": account,
                "profile_name": profile_name,
                "username": getattr(me, "username", None),
                "user_id": me.id,
                "me": user_dict(me),
            }

        if act == "chats":
            limit = min(int(action.get("limit") or 20), 100)
            items = []
            async for dialog in client.iter_dialogs(limit=limit):
                entity = dialog.entity
                items.append({
                    "id": dialog.id,
                    "title": dialog.name,
                    "username": getattr(entity, "username", None),
                    "type": type(entity).__name__,
                    "unread": dialog.unread_count,
                })
            return {"ok": True, "chats": items}

        if act == "read":
            entity = await resolve_entity(client, action.get("chat"))
            limit = min(int(action.get("limit") or 20), 100)
            items = []
            async for msg in client.iter_messages(entity, limit=limit):
                items.append(msg_dict(msg))
            return {"ok": True, "messages": items}

        if act == "search":
            entity = await resolve_entity(client, action.get("chat"))
            query = str(action.get("query") or "").strip()
            if not query:
                return {"ok": False, "error": "缺少搜索关键词 query"}
            limit = min(int(action.get("limit") or 20), 100)
            items = []
            async for msg in client.iter_messages(entity, search=query, limit=limit):
                items.append(msg_dict(msg))
            return {"ok": True, "messages": items}

        if act == "send":
            entity = await resolve_entity(client, action.get("chat"))
            text = action.get("text")
            file_path = action.get("file")
            reply_to = action.get("reply_to")
            if reply_to is not None:
                try:
                    reply_to = int(reply_to)
                except (TypeError, ValueError):
                    return {"ok": False, "error": "reply_to 无效"}
            try:
                if file_path:
                    if not Path(file_path).is_file():
                        return {"ok": False, "error": "文件不存在，请检查路径"}
                    kwargs = {"caption": text or "", "reply_to": reply_to}
                    if action.get("voice_note") is True:
                        kwargs["voice_note"] = True
                    msg = await client.send_file(entity, file_path, **kwargs)
                elif text:
                    msg = await client.send_message(entity, text, reply_to=reply_to)
                else:
                    return {"ok": False, "error": "text 或 file 至少填一个"}
                return {"ok": True, "message": msg_dict(msg)}
            except errors.FloodWaitError:
                raise
            except Exception:
                return {"ok": False, "outcome": "unknown", "error": "发送结果未确认，请手动核实，不要重发"}

        if act == "edit":
            entity = await resolve_entity(client, action.get("chat"))
            msg = await client.edit_message(entity, int(action["message_id"]), action.get("text") or "")
            return {"ok": True, "message": msg_dict(msg)}

        if act == "delete":
            entity = await resolve_entity(client, action.get("chat"))
            ids = action.get("message_ids") or [action["message_id"]]
            if not isinstance(ids, list):
                ids = [ids]
            await client.delete_messages(entity, [int(x) for x in ids], revoke=bool(action.get("revoke", True)))
            return {"ok": True, "deleted": ids}

        if act == "pin":
            entity = await resolve_entity(client, action.get("chat"))
            await client.pin_message(entity, int(action["message_id"]), notify=bool(action.get("notify", False)))
            return {"ok": True, "pinned": int(action["message_id"])}

        if act == "unpin":
            entity = await resolve_entity(client, action.get("chat"))
            await client.unpin_message(entity, int(action["message_id"]))
            return {"ok": True, "unpinned": int(action["message_id"])}

        if act == "forward":
            from_entity = await resolve_entity(client, action.get("chat"))
            to_entity = await resolve_entity(client, action.get("to"))
            ids = action.get("message_ids") or [action["message_id"]]
            if not isinstance(ids, list):
                ids = [ids]
            msgs = await client.forward_messages(to_entity, [int(x) for x in ids], from_entity)
            return {"ok": True, "messages": [msg_dict(m) for m in msgs]}

        if act == "react":
            entity = await resolve_entity(client, action.get("chat"))
            message_id = int(action["message_id"])
            emoji = str(action.get("emoji") or "").strip()
            if not emoji:
                return {"ok": False, "error": "缺少表情回应 emoji"}
            try:
                await client.send_reaction(entity, message_id, emoji)
            except TypeError:
                await client.send_reaction(entity, message_id, reaction=emoji)
            return {"ok": True, "reacted": message_id, "emoji": emoji}

        if act == "download":
            entity = await resolve_entity(client, action.get("chat"))
            message_id = int(action["message_id"])
            msg = await client.get_messages(entity, ids=message_id)
            if not msg or not getattr(msg, "media", None):
                return {"ok": False, "error": "该消息没有可下载的附件"}
            roots = [Path("/sdcard/Download/DSH-Go").resolve(), (CONFIG_DIR / "tg-downloads").resolve()]
            if action.get("path"):
                target = Path(str(action["path"])).expanduser().resolve()
            else:
                chat_key = hashlib.sha256(str(action.get("chat") or "").encode("utf-8")).hexdigest()[:12]
                target = (CONFIG_DIR / "tg-downloads" / safe_account_name(account) / chat_key / str(message_id)).resolve()
            if not any(target == root or root in target.parents for root in roots):
                return {"ok": False, "error": "下载目录必须位于 /sdcard/Download/DSH-Go 或插件下载目录内"}
            if target.exists() and target.is_file():
                return {"ok": False, "error": "下载路径必须是一个目录"}
            target.mkdir(mode=0o700, parents=True, exist_ok=True)
            saved = await client.download_media(msg, file=str(target))
            if not saved:
                return {"ok": False, "error": "附件下载失败"}
            return {"ok": True, "path": str(saved), "message_id": message_id}

        if act == "members":
            entity = await resolve_entity(client, action.get("chat"))
            limit = min(int(action.get("limit") or 50), 200)
            users = []
            async for p in client.iter_participants(entity, limit=limit):
                users.append(user_dict(p))
            return {"ok": True, "members": users}

        if act == "admins":
            entity = await resolve_entity(client, action.get("chat"))
            limit = min(int(action.get("limit") or 50), 200)
            admins = []
            try:
                from telethon.tl.types import ChannelParticipantsAdmins

                async for p in client.iter_participants(entity, filter=ChannelParticipantsAdmins, limit=limit):
                    admins.append(user_dict(p))
            except Exception:
                admins = []
                async for p in client.iter_participants(entity, limit=min(limit * 3, 200)):
                    part = getattr(p, "participant", None)
                    if getattr(part, "admin_rights", None) or getattr(part, "is_admin", False):
                        admins.append(user_dict(p))
                if not admins:
                    async for p in client.iter_participants(entity, limit=min(limit, 50)):
                        try:
                            perm = await client.get_permissions(entity, p)
                        except Exception:
                            continue
                        if getattr(perm, "is_admin", False) or getattr(perm, "is_creator", False):
                            admins.append(user_dict(p))
            return {"ok": True, "admins": admins[:limit]}

        if act == "chat_info":
            entity = await resolve_entity(client, action.get("chat"))
            return {"ok": True, "chat": {
                "id": entity.id,
                "title": getattr(entity, "title", None) or getattr(entity, "first_name", None),
                "username": getattr(entity, "username", None),
                "type": type(entity).__name__,
            }}

        if act == "my_rights":
            entity = await resolve_entity(client, action.get("chat"))
            rights = await client.get_permissions(entity, me)
            data = {}
            for key in ("is_admin", "is_creator", "can_change_info", "can_post_messages", "can_edit_messages",
                        "can_delete_messages", "can_ban_users", "can_invite_users", "can_pin_messages",
                        "can_promote_members", "can_manage_call", "can_manage_topics"):
                if hasattr(rights, key):
                    data[key] = getattr(rights, key)
            return {"ok": True, "rights": data}

        if act == "promote":
            entity = await resolve_entity(client, action.get("chat"))
            user = await client.get_entity(parse_chat(action.get("user")))
            allowed = ["change_info", "post_messages", "edit_messages", "delete_messages", "ban_users",
                       "invite_users", "pin_messages", "add_admins", "manage_call", "anonymous"]
            rights = {k: bool(action[k]) for k in allowed if k in action}
            await client.edit_admin(entity, user, is_admin=True, **rights)
            return {"ok": True, "promoted": user_dict(user)}

        if act == "demote":
            entity = await resolve_entity(client, action.get("chat"))
            user = await client.get_entity(parse_chat(action.get("user")))
            await client.edit_admin(entity, user, is_admin=False)
            return {"ok": True, "demoted": user_dict(user)}

        if act == "mute":
            entity = await resolve_entity(client, action.get("chat"))
            user = await client.get_entity(parse_chat(action.get("user")))
            seconds = action.get("seconds")
            until = (datetime.now(timezone.utc) + timedelta(seconds=int(seconds))) if seconds else None
            await client.edit_permissions(
                entity, user, until_date=until, view_messages=True,
                send_messages=False, send_media=False, send_stickers=False,
                send_gifs=False, send_games=False, send_inline=False,
                embed_link_previews=False, send_polls=False,
            )
            return {"ok": True, "muted": user_dict(user), "seconds": seconds}

        if act == "ban":
            entity = await resolve_entity(client, action.get("chat"))
            user = await client.get_entity(parse_chat(action.get("user")))
            await client.edit_permissions(entity, user, view_messages=False)
            return {"ok": True, "banned": user_dict(user)}

        if act == "unban":
            entity = await resolve_entity(client, action.get("chat"))
            user = await client.get_entity(parse_chat(action.get("user")))
            await client.edit_permissions(entity, user, view_messages=True, send_messages=True,
                                          send_media=True, send_stickers=True, send_gifs=True,
                                          send_games=True, send_inline=True, send_polls=True)
            return {"ok": True, "unbanned": user_dict(user)}

        if act == "kick":
            entity = await resolve_entity(client, action.get("chat"))
            user = await client.get_entity(parse_chat(action.get("user")))
            await client.kick_participant(entity, user)
            return {"ok": True, "kicked": user_dict(user)}

        return {"ok": False, "error": f"未知 action：{act}"}
    except errors.FloodWaitError as exc:
        return {"ok": False, "error": f"Telegram 限流，需等待 {exc.seconds} 秒", "retry_after": exc.seconds}
    except Exception as exc:
        return {"ok": False, "error": f"Telegram API 请求失败（{type(exc).__name__}）"}
    finally:
        if client is not None:
            try:
                await client.disconnect()
            except Exception:
                pass
        for path in session_files(account):
            secure_file(path)


def main():
    os.umask(0o077)
    argv = sys.argv[1:]
    if not argv:
        print("用法: telegram_api.py configure | login [phone|qr] | status")
        return 0
    cmd = argv[0]
    if cmd == "configure":
        configure()
        return 0
    if cmd == "login":
        mode = argv[1] if len(argv) > 1 else "phone"
        account = argv[2] if len(argv) > 2 else "main"
        asyncio.run(login(mode, account))
        return 0
    if cmd == "status":
        api = load_api()
        if api is None:
            print("未配置 api_id / api_hash")
            return 0
        print(json.dumps(asyncio.run(run_json({"action": "status"})), ensure_ascii=False, indent=2))
        return 0
    if cmd == "json":
        try:
            data = json.loads(sys.stdin.read() or "{}")
        except Exception as exc:
            print(json.dumps({"ok": False, "error": f"JSON 解析失败：{exc}"}, ensure_ascii=False))
            return 0
        print(json.dumps(asyncio.run(run_json(data)), ensure_ascii=False))
        return 0
    print(f"未知命令：{cmd}")
    return 2


if __name__ == "__main__":
    sys.exit(main())
