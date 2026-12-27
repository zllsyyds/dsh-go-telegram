#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 zllsyyds
# SPDX-License-Identifier: GPL-3.0-only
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
import html
import json
import os
import re
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

from tg_files import FileNotAllowedError, UploadFileError, cleanup_snapshot, snapshot_file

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
        if len(parts) >= 2 and parts[0] == "c" and parts[1].isdigit():
            return int("-100" + parts[1])
        if len(parts) >= 2 and parts[0] == "s" and parts[1]:
            return "@" + parts[1]
        if parts and parts[0] not in ("c", "s"):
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


def is_basic_group(entity):
    """Telethon uses types.Chat for legacy small groups (no fine-grained rights)."""
    return type(entity).__name__ == "Chat"


def export_roots():
    roots = [Path("/sdcard/Download/DSH-Go"), CONFIG_DIR / "tg-exports"]
    if os.environ.get("DSH_TG_EXPORT_DIR"):
        roots.append(Path(os.environ["DSH_TG_EXPORT_DIR"]))
    roots.extend(Path(item) for item in os.environ.get("DSH_TG_EXPORT_DIRS", "").split(os.pathsep) if item)
    resolved = []
    for root in roots:
        try:
            root = root.expanduser().resolve()
        except (OSError, RuntimeError):
            continue
        if root not in resolved:
            resolved.append(root)
    return resolved


def default_export_dir():
    if os.environ.get("DSH_TG_EXPORT_DIR"):
        return Path(os.environ["DSH_TG_EXPORT_DIR"]).expanduser().resolve()
    return Path("/sdcard/Download/DSH-Go/tg-exports").resolve()


def write_export_file(target_dir, filename, text):
    target_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    stem, suffix = Path(filename).stem, Path(filename).suffix
    name = filename
    counter = 1
    while True:
        out = target_dir / name
        try:
            fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            break
        except FileExistsError:
            name = f"{stem}-{counter}{suffix}"
            counter += 1
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        stream.write(text)
        stream.flush()
        os.fsync(stream.fileno())
    return out


EXPORT_CSS = (
    "body{font-family:system-ui,-apple-system,sans-serif;max-width:780px;margin:0 auto;padding:16px;"
    "background:#fafafa;color:#111}article{background:#fff;border:1px solid #e5e5e5;border-radius:10px;"
    "padding:10px 12px;margin:8px 0}header{font-size:12px;color:#666;margin-bottom:4px}"
    "header strong{color:#111}p{margin:0;white-space:pre-wrap;word-break:break-word}"
)


def render_export_html(chat, messages, exported_at):
    title = html.escape(str(chat.get("title") or chat.get("username") or "Telegram chat"))
    parts = [
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width,initial-scale=1">',
        f"<title>{title}</title><style>{EXPORT_CSS}</style></head><body>",
        f"<h1>{title}</h1><p>导出时间：{html.escape(str(exported_at))} · {len(messages)} 条消息</p>",
    ]
    for m in messages:
        sender = html.escape(str(m.get("sender_name") or m.get("sender_id") or "未知发送者"))
        date = html.escape(str(m.get("date") or ""))
        text = html.escape(str(m.get("text") or ""))
        parts.append(
            f"<article><header><strong>{sender}</strong> <time>{date}</time> "
            f"<span>#{int(m.get('id') or 0)}</span></header><p>{text}</p></article>"
        )
    if not messages:
        parts.append("<p>没有消息。</p>")
    parts.append("</body></html>")
    return "\n".join(parts)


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

        if act == "health":
            profile_name = " ".join(x for x in [getattr(me, "first_name", ""), getattr(me, "last_name", "")] if x).strip()
            if not profile_name:
                profile_name = getattr(me, "username", None) or f"id{me.id}"
            session_updated = None
            try:
                session_updated = datetime.fromtimestamp(
                    session_file(account).stat().st_mtime, timezone.utc
                ).isoformat()
            except OSError:
                session_updated = None
            twofa = None
            try:
                from telethon.tl import functions as tl_functions
                pwd = await client(tl_functions.account.GetPasswordRequest())
                has_password = getattr(pwd, "has_password", None)
                if has_password is not None:
                    twofa = bool(has_password)
            except Exception:
                twofa = None
            rights = None
            if action.get("chat"):
                try:
                    entity = await resolve_entity(client, action["chat"])
                    perm = await client.get_permissions(entity, me)
                    rights = {}
                    for key in ("is_admin", "is_creator", "change_info", "post_messages",
                                "edit_messages", "delete_messages", "ban_users", "invite_users",
                                "pin_messages", "add_admins", "anonymous", "manage_call"):
                        if hasattr(perm, key):
                            rights[key] = getattr(perm, key)
                except Exception:
                    rights = None
            return {
                "ok": True,
                "account": account,
                "logged_in": True,
                "user_id": me.id,
                "username": getattr(me, "username", None),
                "profile_name": profile_name,
                "twofa": twofa,
                "session_updated_at": session_updated,
                "rights": rights,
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

        if act == "unread":
            limit = min(int(action.get("limit") or 20), 100)
            chats = []
            total = 0
            async for dialog in client.iter_dialogs(limit=limit):
                count = int(getattr(dialog, "unread_count", 0) or 0)
                if not count:
                    continue
                entity = dialog.entity
                chats.append({
                    "id": dialog.id,
                    "title": dialog.name,
                    "username": getattr(entity, "username", None),
                    "type": type(entity).__name__,
                    "unread": count,
                    "mentions": int(getattr(dialog, "unread_mentions_count", 0) or 0),
                })
                total += count
            chats.sort(key=lambda item: -item["unread"])
            return {"ok": True, "total": total, "chats": chats[:limit]}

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

        if act == "search_all":
            query = str(action.get("query") or "").strip()
            if not query:
                return {"ok": False, "error": "缺少搜索关键词 query"}
            limit = min(int(action.get("limit") or 20), 100)
            chat_limit = min(int(action.get("chats") or 20), 50)
            items = []
            seen = set()
            async for dialog in client.iter_dialogs(limit=chat_limit):
                if len(items) >= limit:
                    break
                try:
                    async for msg in client.iter_messages(
                        dialog.entity, search=query, limit=min(5, limit - len(items))
                    ):
                        key = (dialog.id, msg.id)
                        if key in seen:
                            continue
                        seen.add(key)
                        item = msg_dict(msg)
                        item["chat_id"] = dialog.id
                        item["chat_title"] = dialog.name
                        items.append(item)
                        if len(items) >= limit:
                            break
                except Exception:
                    continue
            return {"ok": True, "query": query, "messages": items[:limit]}

        if act == "export_chat":
            chat = action.get("chat")
            if not chat:
                return {"ok": False, "error": "缺少目标聊天 chat"}
            fmt = str(action.get("format") or "json").lower()
            if fmt not in ("json", "html"):
                return {"ok": False, "error": "format 只能是 json 或 html"}
            try:
                limit = min(int(action.get("limit") or 200), 1000)
            except (TypeError, ValueError):
                return {"ok": False, "error": "limit 无效"}
            if limit < 1:
                return {"ok": False, "error": "limit 无效"}
            entity = await resolve_entity(client, chat)
            title = getattr(entity, "title", None) or getattr(entity, "first_name", None) or str(chat)
            messages = []
            async for msg in client.iter_messages(entity, limit=limit):
                messages.append(msg_dict(msg))
            messages.reverse()
            roots = export_roots()
            if action.get("path"):
                target = Path(str(action["path"])).expanduser().resolve()
            else:
                target = default_export_dir()
            if not any(target == root or root in target.parents for root in roots):
                return {"ok": False, "error": "导出目录必须位于 /sdcard/Download/DSH-Go 或插件导出目录内"}
            if target.exists() and target.is_file():
                return {"ok": False, "error": "导出路径必须是一个目录"}
            chat_info = {
                "id": entity.id,
                "title": title,
                "username": getattr(entity, "username", None),
                "type": type(entity).__name__,
            }
            exported_at = datetime.now(timezone.utc).isoformat()
            if fmt == "json":
                content = json.dumps(
                    {"chat": chat_info, "exported_at": exported_at, "count": len(messages), "messages": messages},
                    ensure_ascii=False, indent=2,
                )
            else:
                content = render_export_html(chat_info, messages, exported_at)
            slug = re.sub(r"[^\w-]", "_", str(title), flags=re.UNICODE).strip("_")[:40] or "chat"
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            try:
                out = write_export_file(target, f"telegram-{slug}-{stamp}.{fmt}", content)
            except OSError:
                return {"ok": False, "error": "导出文件写入失败"}
            return {
                "ok": True,
                "path": str(out),
                "format": fmt,
                "count": len(messages),
                "chat": chat_info,
                "bytes": out.stat().st_size,
            }

        if act == "send":
            text = action.get("text")
            file_path = action.get("file")
            reply_to = action.get("reply_to")
            if reply_to is not None:
                try:
                    reply_to = int(reply_to)
                except (TypeError, ValueError):
                    return {"ok": False, "error": "reply_to 无效"}
            tmpdir = None
            try:
                entity = await resolve_entity(client, action.get("chat"))
                payload = None
                if file_path:
                    try:
                        snapshot_path, tmpdir, _ = snapshot_file(file_path, action.get("file_sha256"))
                    except FileNotAllowedError:
                        return {"ok": False, "error": "文件不在允许的上传目录"}
                    except UploadFileError as exc:
                        return {"ok": False, "error": str(exc)}
                    kwargs = {"caption": text or "", "reply_to": reply_to}
                    if action.get("voice_note") is True:
                        kwargs["voice_note"] = True
                    payload = ("file", str(snapshot_path), kwargs)
                elif text:
                    payload = ("text", text, {"reply_to": reply_to})
                else:
                    return {"ok": False, "error": "text 或 file 至少填一个"}
                try:
                    if payload[0] == "file":
                        msg = await client.send_file(entity, payload[1], **payload[2])
                    else:
                        msg = await client.send_message(entity, payload[1], **payload[2])
                except errors.FloodWaitError:
                    raise
                except (ConnectionError, TimeoutError, OSError, asyncio.TimeoutError):
                    return {"ok": False, "outcome": "unknown", "error": "发送结果未确认，请手动核实，不要重发"}
                except (errors.RPCError, TypeError, ValueError) as exc:
                    return {"ok": False, "error": f"发送失败（{type(exc).__name__}）"}
                # The request was dispatched. Any failure while formatting the result
                # must not be reported as a known failure, or a retry could duplicate it.
                try:
                    return {"ok": True, "message": msg_dict(msg)}
                except Exception:
                    return {"ok": False, "outcome": "unknown", "error": "发送结果未确认，请手动核实，不要重发"}
            except errors.FloodWaitError:
                raise
            finally:
                cleanup_snapshot(tmpdir)

        if act == "edit":
            text = action.get("text")
            if not isinstance(text, str) or not text.strip():
                return {"ok": False, "error": "text 不能为空"}
            entity = await resolve_entity(client, action.get("chat"))
            msg = await client.edit_message(entity, int(action["message_id"]), text)
            return {"ok": True, "message": msg_dict(msg)}

        if act == "delete":
            entity = await resolve_entity(client, action.get("chat"))
            ids = action.get("message_ids") or [action["message_id"]]
            if not isinstance(ids, list):
                ids = [ids]
            await client.delete_messages(entity, [int(x) for x in ids], revoke=bool(action.get("revoke", True)))
            return {"ok": True, "deleted": ids}

        if act == "pin":
            try:
                message_id = int(action.get("message_id"))
            except (TypeError, ValueError):
                return {"ok": False, "error": "message_id 无效"}
            if message_id < 1:
                return {"ok": False, "error": "message_id 必须大于等于 1"}
            entity = await resolve_entity(client, action.get("chat"))
            await client.pin_message(entity, message_id, notify=bool(action.get("notify", False)))
            return {"ok": True, "pinned": message_id}

        if act == "unpin":
            try:
                message_id = int(action.get("message_id"))
            except (TypeError, ValueError):
                return {"ok": False, "error": "message_id 无效"}
            if message_id < 1:
                return {"ok": False, "error": "message_id 必须大于等于 1"}
            entity = await resolve_entity(client, action.get("chat"))
            await client.unpin_message(entity, message_id)
            return {"ok": True, "unpinned": message_id}

        if act == "forward":
            if not action.get("to"):
                return {"ok": False, "error": "缺少转发目标 to"}
            from_entity = await resolve_entity(client, action.get("chat"))
            to_entity = await resolve_entity(client, action.get("to"))
            ids = action.get("message_ids") or [action["message_id"]]
            if not isinstance(ids, list):
                ids = [ids]
            try:
                ids = [int(x) for x in ids]
            except (TypeError, ValueError):
                return {"ok": False, "error": "message_id 无效"}
            try:
                msgs = await client.forward_messages(to_entity, ids, from_entity)
            except errors.FloodWaitError:
                raise
            except (ConnectionError, TimeoutError, OSError, asyncio.TimeoutError):
                return {"ok": False, "outcome": "unknown", "error": "转发结果未确认，请手动核实，不要重发"}
            except (errors.RPCError, TypeError, ValueError) as exc:
                return {"ok": False, "error": f"转发失败（{type(exc).__name__}）"}
            if msgs is None:
                msgs = []
            elif not isinstance(msgs, (list, tuple)):
                msgs = [msgs]
            messages = []
            skipped = []
            try:
                for index, message_id in enumerate(ids):
                    msg = msgs[index] if index < len(msgs) else None
                    if msg is None:
                        skipped.append(message_id)
                    else:
                        messages.append(msg_dict(msg))
            except Exception:
                return {"ok": False, "outcome": "unknown", "error": "转发结果未确认，请手动核实，不要重发"}
            if not messages:
                return {"ok": False, "error": "没有可转发的有效消息", "messages": [], "skipped": skipped}
            return {"ok": True, "messages": messages, "skipped": skipped}

        if act == "react":
            entity = await resolve_entity(client, action.get("chat"))
            message_id = int(action["message_id"])
            emoji = str(action.get("emoji") or "").strip()
            if not emoji:
                return {"ok": False, "error": "缺少表情回应 emoji"}
            from telethon.tl import functions, types

            await client(functions.messages.SendReactionRequest(
                peer=entity,
                msg_id=message_id,
                reaction=[types.ReactionEmoji(emoticon=emoji)],
            ))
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
            for key in ("is_admin", "is_creator", "change_info", "post_messages", "edit_messages",
                        "delete_messages", "ban_users", "invite_users", "pin_messages",
                        "add_admins", "anonymous", "manage_call"):
                if hasattr(rights, key):
                    data[key] = getattr(rights, key)
            return {"ok": True, "rights": data}

        if act == "promote":
            entity = await resolve_entity(client, action.get("chat"))
            if is_basic_group(entity):
                return {"ok": False, "error": "普通群组只能整体设为管理员，无法按权限提升；请改用超级群"}
            user = await client.get_entity(parse_chat(action.get("user")))
            allowed = ["change_info", "post_messages", "edit_messages", "delete_messages", "ban_users",
                       "invite_users", "pin_messages", "add_admins", "manage_call", "anonymous"]
            rights = {k: bool(action.get(k, False)) for k in allowed}
            await client.edit_admin(entity, user, is_admin=True, **rights)
            return {"ok": True, "promoted": user_dict(user)}

        if act == "demote":
            entity = await resolve_entity(client, action.get("chat"))
            user = await client.get_entity(parse_chat(action.get("user")))
            await client.edit_admin(entity, user, is_admin=False)
            return {"ok": True, "demoted": user_dict(user)}

        if act == "mute":
            seconds = action.get("seconds")
            if seconds is not None:
                try:
                    seconds = int(seconds)
                except (TypeError, ValueError):
                    return {"ok": False, "error": "seconds 无效"}
                if not 30 <= seconds <= 366 * 86400:
                    return {"ok": False, "error": "seconds 必须在 30 到 31622400 之间"}
            permanent = seconds is None
            entity = await resolve_entity(client, action.get("chat"))
            if is_basic_group(entity):
                return {"ok": False, "error": "普通群组不支持临时禁言，请改用超级群"}
            user = await client.get_entity(parse_chat(action.get("user")))
            until = (datetime.now(timezone.utc) + timedelta(seconds=seconds)) if seconds is not None else None
            await client.edit_permissions(
                entity, user, until_date=until, view_messages=True,
                send_messages=False, send_media=False, send_stickers=False,
                send_gifs=False, send_games=False, send_inline=False,
                embed_link_previews=False, send_polls=False,
            )
            return {"ok": True, "muted": user_dict(user), "seconds": seconds, "permanent": permanent}

        if act == "ban":
            entity = await resolve_entity(client, action.get("chat"))
            if is_basic_group(entity):
                return {"ok": False, "error": "普通群组不支持通过权限封禁，请使用 kick 移除成员"}
            user = await client.get_entity(parse_chat(action.get("user")))
            await client.edit_permissions(entity, user, view_messages=False)
            return {"ok": True, "banned": user_dict(user)}

        if act == "unban":
            entity = await resolve_entity(client, action.get("chat"))
            if is_basic_group(entity):
                return {"ok": False, "error": "普通群组不支持通过权限解封，请使用超级群"}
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

        if act == "leave":
            entity = await resolve_entity(client, action.get("chat"))
            if type(entity).__name__ not in ("Chat", "Channel"):
                return {"ok": False, "error": "只能退出群组或频道"}
            await client.delete_dialog(entity)
            return {"ok": True, "left": {
                "id": getattr(entity, "id", None),
                "title": getattr(entity, "title", None) or getattr(entity, "username", None),
            }}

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
