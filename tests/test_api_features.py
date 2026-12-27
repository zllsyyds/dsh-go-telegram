# SPDX-FileCopyrightText: 2026 zllsyyds
# SPDX-License-Identifier: GPL-3.0-only
"""Offline unit tests for the Telethon API actions in telegram_api.py.

Only temporary directories, synthetic identities, a fake Telethon module and a
fake client are used. Nothing here touches the network or real account data.
"""
import asyncio
import hashlib
import importlib
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import patch

SERVER = Path(__file__).resolve().parents[1] / "server"


class Photo:
    """Stable stand-in for telethon.tl.types.Photo (drives msg_dict.media_type)."""


def make_message(message_id=1, text="hello", media=None, reply_to=None, sender=None):
    return SimpleNamespace(
        id=message_id,
        chat_id=100,
        sender_id=7,
        sender=sender,
        date=datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc),
        text=text,
        message=text,
        reply_to_msg_id=reply_to,
        media=media,
    )


def fake_telethon(with_tl=False):
    """Build a fake telethon module plus the sys.modules entries it needs."""
    module = ModuleType("telethon")
    errors = ModuleType("telethon.errors")

    class RPCError(Exception):
        pass

    class FloodWaitError(RPCError):
        def __init__(self, seconds=0):
            super().__init__(f"flood wait {seconds}")
            self.seconds = seconds

    errors.RPCError = RPCError
    errors.FloodWaitError = FloodWaitError
    module.errors = errors
    parts = {"telethon": module, "telethon.errors": errors}
    if with_tl:
        types = ModuleType("telethon.tl.types")
        types.ChannelParticipantsAdmins = object()
        functions = ModuleType("telethon.tl.functions")
        messages = ModuleType("telethon.tl.functions.messages")
        account = ModuleType("telethon.tl.functions.account")

        class GetPasswordRequest:
            def __init__(self):
                self.kind = "get_password"

        account.GetPasswordRequest = GetPasswordRequest

        class SendReactionRequest:
            def __init__(self, peer, msg_id, reaction):
                self.peer = peer
                self.msg_id = msg_id
                self.reaction = reaction

        class ReactionEmoji:
            def __init__(self, emoticon):
                self.emoticon = emoticon

        messages.SendReactionRequest = SendReactionRequest
        types.ReactionEmoji = ReactionEmoji
        functions.messages = messages
        functions.account = account
        tl = ModuleType("telethon.tl")
        tl.types = types
        tl.functions = functions
        module.tl = tl
        parts.update({
            "telethon.tl": tl,
            "telethon.tl.types": types,
            "telethon.tl.functions": functions,
            "telethon.tl.functions.messages": messages,
            "telethon.tl.functions.account": account,
        })
    else:
        # Make sure an installed Telethon cannot satisfy the import: the admins
        # action should take its fallback branch when telethon.tl is absent.
        parts.update({"telethon.tl": None, "telethon.tl.types": None})
    return module, parts


class FakeClient:
    def __init__(self):
        self.entity = SimpleNamespace(id=42, title="Example Chat", username="example_chat", first_name=None)
        self.me = SimpleNamespace(id=7, first_name="Ada", last_name="Lovelace", username="ada", bot=False)
        self.authorized = True
        self.entity_calls = []
        self.iter_dialogs_calls = []
        self.dialogs = []
        self.iter_messages_calls = []
        self.iter_messages_result = []
        self.participant_calls = []
        self.participants = []
        self.get_messages_calls = []
        self.get_messages_result = None
        self.download_calls = []
        self.download_media_result = None
        self.download_error = None
        self.send_message_calls = []
        self.send_file_calls = []
        self.send_message_error = None
        self.send_file_error = None
        self.sent_message = None
        self.requests = []
        self.request_error = None
        self.request_result = True
        self.send_file_contents = []
        self.forward_calls = []
        self.forward_result = []
        self.forward_error = None
        self.edit_message_calls = []
        self.pin_calls = []
        self.unpin_calls = []
        self.permissions = SimpleNamespace()
        self.edit_admin_calls = []
        self.edit_permissions_calls = []
        self.delete_dialog_calls = []

    async def connect(self):
        return None

    async def is_user_authorized(self):
        return self.authorized

    async def get_me(self):
        return self.me

    async def get_entity(self, key):
        self.entity_calls.append(key)
        return self.entity

    async def delete_dialog(self, entity):
        self.delete_dialog_calls.append(entity)

    async def disconnect(self):
        return None

    async def __call__(self, request):
        self.requests.append(request)
        if self.request_error:
            raise self.request_error
        return self.request_result

    async def iter_messages(self, entity, **kwargs):
        self.iter_messages_calls.append((entity, kwargs))
        for msg in self.iter_messages_result:
            yield msg

    async def iter_dialogs(self, limit=None):
        self.iter_dialogs_calls.append(limit)
        for dialog in self.dialogs[:limit] if limit else self.dialogs:
            yield dialog

    async def iter_participants(self, entity, **kwargs):
        self.participant_calls.append((entity, kwargs))
        for participant in self.participants:
            yield participant

    async def get_messages(self, entity, ids=None):
        self.get_messages_calls.append((entity, ids))
        return self.get_messages_result

    async def download_media(self, msg, file=None):
        self.download_calls.append((msg, file))
        if self.download_error:
            raise self.download_error
        return self.download_media_result

    async def send_message(self, entity, text, **kwargs):
        self.send_message_calls.append((entity, text, kwargs))
        if self.send_message_error:
            raise self.send_message_error
        return self.sent_message or make_message()

    async def send_file(self, entity, file, **kwargs):
        self.send_file_calls.append((entity, file, kwargs))
        self.send_file_contents.append(Path(file).read_bytes())
        if self.send_file_error:
            raise self.send_file_error
        return self.sent_message or make_message(media=Photo())

    async def forward_messages(self, entity, ids, from_entity):
        self.forward_calls.append((entity, ids, from_entity))
        if self.forward_error:
            raise self.forward_error
        return self.forward_result

    async def edit_message(self, entity, message_id, text):
        self.edit_message_calls.append((entity, message_id, text))
        return self.sent_message or make_message(message_id, text)

    async def pin_message(self, entity, message_id, **kwargs):
        self.pin_calls.append((entity, message_id, kwargs))

    async def unpin_message(self, entity, message_id):
        self.unpin_calls.append((entity, message_id))

    async def get_permissions(self, entity, user):
        return self.permissions

    async def edit_admin(self, entity, user, **kwargs):
        self.edit_admin_calls.append((entity, user, kwargs))

    async def edit_permissions(self, entity, user, **kwargs):
        self.edit_permissions_calls.append((entity, user, kwargs))


class ApiFeatureTests(unittest.TestCase):
    ACCOUNT = "demo"

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.use(patch.dict(os.environ, {
            "DSH_TG_BASE": directory.name,
            "DSH_TG_UPLOAD_DIRS": directory.name,
        }))
        original = sys.path[:]
        self.addCleanup(lambda: sys.path.__setitem__(slice(None), original))
        sys.path.insert(0, str(SERVER))
        self.use(patch.dict(sys.modules))
        sys.modules.pop("telegram_api", None)
        sys.modules.pop("tg_files", None)
        self.api = importlib.import_module("telegram_api")
        self.assertEqual(self.api.CONFIG_DIR.resolve(), self.root)
        self.use(patch("socket.socket.connect", side_effect=AssertionError("offline test")))
        self.client = FakeClient()
        self.use(patch.object(self.api, "make_client", return_value=self.client))
        self.api.session_file(self.ACCOUNT).write_bytes(b"fake session")
        self.api.write_json(self.api.api_file(self.ACCOUNT), {"api_id": 12, "api_hash": "example-only"})
        self.telethon = None

    def use(self, patcher):
        result = patcher.start()
        self.addCleanup(patcher.stop)
        return result

    def run_action(self, action, *, with_tl=False, parts=None):
        if parts is None:
            module, parts = fake_telethon(with_tl)
        else:
            module = parts["telethon"]
        self.telethon = module
        payload = {"account": self.ACCOUNT, **action}
        with patch.dict(sys.modules, parts):
            return asyncio.run(self.api.run_json(payload))

    # --- search ---------------------------------------------------------

    def test_search_passes_query_and_returns_messages(self):
        sender = SimpleNamespace(first_name="Ada", last_name="Lovelace")
        self.client.iter_messages_result = [
            make_message(1, "first", media=Photo(), sender=sender),
            make_message(2, "second"),
        ]
        result = self.run_action({"action": "search", "chat": "@example",
                                  "query": "  hello  ", "limit": 7})
        self.assertTrue(result["ok"])
        self.assertEqual([m["id"] for m in result["messages"]], [1, 2])
        self.assertEqual(result["messages"][0]["text"], "first")
        self.assertEqual(result["messages"][0]["sender_name"], "Ada Lovelace")
        self.assertTrue(result["messages"][0]["media"])
        self.assertEqual(result["messages"][0]["media_type"], "Photo")
        self.assertFalse(result["messages"][1]["media"])
        self.assertIsNone(result["messages"][1]["media_type"])
        self.assertEqual(len(self.client.iter_messages_calls), 1)
        entity, kwargs = self.client.iter_messages_calls[0]
        self.assertIs(entity, self.client.entity)
        self.assertEqual(kwargs, {"search": "hello", "limit": 7})

        self.client.iter_messages_result = []
        result = self.run_action({"action": "search", "chat": "@example",
                                  "query": "again", "limit": 500})
        self.assertTrue(result["ok"])
        self.assertEqual(result["messages"], [])
        self.assertEqual(self.client.iter_messages_calls[-1][1], {"search": "again", "limit": 100})

    def test_search_requires_query(self):
        result = self.run_action({"action": "search", "chat": "@example", "query": "   "})
        self.assertEqual(result, {"ok": False, "error": "缺少搜索关键词 query"})
        self.assertEqual(self.client.iter_messages_calls, [])

    def test_search_all_searches_recent_dialogs(self):
        first = SimpleNamespace(id=100, name="Alpha", entity=SimpleNamespace(id=100, title="Alpha", username="alpha"))
        second = SimpleNamespace(id=200, name="Beta", entity=SimpleNamespace(id=200, title="Beta", username=None))
        self.client.dialogs = [first, second]
        self.client.iter_messages_result = [make_message(1, "hit one"), make_message(2, "hit two")]
        result = self.run_action({"action": "search_all", "query": " hit ", "limit": 3, "chats": 2})
        self.assertTrue(result["ok"])
        self.assertEqual(result["query"], "hit")
        self.assertEqual(len(result["messages"]), 3)
        self.assertEqual(result["messages"][0]["chat_title"], "Alpha")
        self.assertEqual(result["messages"][2]["chat_title"], "Beta")
        self.assertEqual(self.client.iter_dialogs_calls, [2])

        self.assertEqual(
            self.run_action({"action": "search_all", "query": "  "}),
            {"ok": False, "error": "缺少搜索关键词 query"},
        )

    def test_unread_summarizes_dialog_counts(self):
        dialogs = [
            SimpleNamespace(id=100, name="Alpha", unread_count=3, unread_mentions_count=1,
                            entity=SimpleNamespace(id=100, username="alpha")),
            SimpleNamespace(id=200, name="Beta", unread_count=0, unread_mentions_count=0,
                            entity=SimpleNamespace(id=200, username=None)),
            SimpleNamespace(id=300, name="Gamma", unread_count=5, unread_mentions_count=0,
                            entity=SimpleNamespace(id=300, username=None)),
        ]
        self.client.dialogs = dialogs
        result = self.run_action({"action": "unread", "limit": 20})
        self.assertTrue(result["ok"])
        self.assertEqual(result["total"], 8)
        self.assertEqual([chat["title"] for chat in result["chats"]], ["Gamma", "Alpha"])
        self.assertEqual(result["chats"][0]["unread"], 5)
        self.assertEqual(result["chats"][1]["mentions"], 1)

    def test_export_chat_json_and_html(self):
        export_dir = self.root / "exports"
        with patch.dict(os.environ, {"DSH_TG_EXPORT_DIR": str(export_dir)}):
            self.client.iter_messages_result = [
                make_message(2, "second"),
                make_message(1, "<b>first</b>"),
            ]
            result = self.run_action({"action": "export_chat", "chat": "@example",
                                      "format": "json", "limit": 50})
            self.assertTrue(result["ok"])
            self.assertEqual(result["count"], 2)
            path = Path(result["path"])
            self.assertTrue(path.is_file())
            self.assertEqual(path.parent, export_dir.resolve())
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            data = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual([m["id"] for m in data["messages"]], [1, 2])
            self.assertEqual(data["chat"]["title"], "Example Chat")

            result = self.run_action({"action": "export_chat", "chat": "@example",
                                      "format": "html", "limit": 50})
            self.assertTrue(result["ok"])
            content = Path(result["path"]).read_text(encoding="utf-8")
            self.assertIn("&lt;b&gt;first&lt;/b&gt;", content)
            self.assertNotIn("<b>first</b>", content)

        with tempfile.TemporaryDirectory() as outside:
            result = self.run_action({"action": "export_chat", "chat": "@example",
                                      "path": outside})
            self.assertFalse(result["ok"])
            self.assertIn("导出目录", result["error"])
            self.assertEqual(list(Path(outside).iterdir()), [])

        self.assertEqual(
            self.run_action({"action": "export_chat", "chat": "@example", "format": "txt"}),
            {"ok": False, "error": "format 只能是 json 或 html"},
        )

    def test_health_reports_twofa_and_rights(self):
        self.client.request_result = SimpleNamespace(has_password=True)
        self.client.permissions = SimpleNamespace(is_admin=True, change_info=True)
        result = self.run_action({"action": "health", "chat": "@example"}, with_tl=True)
        self.assertTrue(result["ok"])
        self.assertEqual(result["account"], self.ACCOUNT)
        self.assertEqual(result["user_id"], 7)
        self.assertTrue(result["twofa"])
        self.assertTrue(result["session_updated_at"])
        self.assertEqual(result["rights"], {"is_admin": True, "change_info": True})

    def test_parse_chat_private_and_preview_links(self):
        cases = {
            "https://t.me/c/123456/789": -100123456,
            "http://t.me/c/123456/789?single=1": -100123456,
            "https://t.me/s/example_channel": "@example_channel",
            "https://t.me/s/example_channel/42": "@example_channel",
            "https://t.me/example_channel/42": "@example_channel",
            "@example_channel": "@example_channel",
            "-100123456": -100123456,
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                self.assertEqual(self.api.parse_chat(value), expected)

    # --- react ----------------------------------------------------------

    def test_react_uses_raw_send_reaction_request(self):
        result = self.run_action({"action": "react", "chat": "@example",
                                  "message_id": 5, "emoji": " 👍 "}, with_tl=True)
        self.assertEqual(result, {"ok": True, "reacted": 5, "emoji": "👍"})
        self.assertEqual(len(self.client.requests), 1)
        request = self.client.requests[0]
        self.assertIsInstance(request, self.telethon.tl.functions.messages.SendReactionRequest)
        self.assertIs(request.peer, self.client.entity)
        self.assertEqual(request.msg_id, 5)
        self.assertEqual(len(request.reaction), 1)
        self.assertIsInstance(request.reaction[0], self.telethon.tl.types.ReactionEmoji)
        self.assertEqual(request.reaction[0].emoticon, "👍")

    def test_react_requires_emoji(self):
        result = self.run_action({"action": "react", "chat": "@example",
                                  "message_id": 5, "emoji": "   "})
        self.assertFalse(result["ok"])
        self.assertIn("emoji", result["error"])
        self.assertEqual(self.client.requests, [])

    # --- download -------------------------------------------------------

    def test_download_uses_default_directory(self):
        message = make_message(123, media=Photo())
        self.client.get_messages_result = message
        saved = str(self.root / "tg-downloads" / self.ACCOUNT / "297f3e455ff9" / "123" / "file.bin")
        self.client.download_media_result = saved
        result = self.run_action({"action": "download", "chat": "@example", "message_id": 123})
        self.assertEqual(result, {"ok": True, "path": saved, "message_id": 123})
        target = self.root / "tg-downloads" / self.ACCOUNT / "297f3e455ff9" / "123"
        self.assertTrue(target.is_dir())
        self.assertEqual(self.client.get_messages_calls, [(self.client.entity, 123)])
        self.assertEqual(len(self.client.download_calls), 1)
        msg, file_arg = self.client.download_calls[0]
        self.assertIs(msg, message)
        self.assertEqual(file_arg, str(target))

    def test_download_accepts_custom_allowed_directory(self):
        self.client.get_messages_result = make_message(8, media=Photo())
        custom = self.root / "tg-downloads" / "custom" / "nested"
        saved = str(custom / "photo.jpg")
        self.client.download_media_result = saved
        result = self.run_action({"action": "download", "chat": "@example",
                                  "message_id": 8, "path": str(custom)})
        self.assertEqual(result, {"ok": True, "path": saved, "message_id": 8})
        self.assertTrue(custom.is_dir())
        self.assertEqual(self.client.download_calls[0][1], str(custom.resolve()))

    def test_download_rejects_path_outside_allowed_roots(self):
        self.client.get_messages_result = make_message(8, media=Photo())
        outside = self.root / "escape" / "nested"
        traversal = self.root / "tg-downloads" / ".." / "escape" / "nested"
        for path in (str(outside), str(traversal)):
            result = self.run_action({"action": "download", "chat": "@example",
                                      "message_id": 8, "path": path})
            self.assertFalse(result["ok"])
            self.assertIn("下载目录必须位于", result["error"])
        self.assertFalse((self.root / "escape").exists())
        self.assertEqual(self.client.download_calls, [])

    def test_download_rejects_message_without_attachment(self):
        for message in (make_message(4, media=None), None):
            self.client.get_messages_result = message
            result = self.run_action({"action": "download", "chat": "@example", "message_id": 4})
            self.assertFalse(result["ok"])
            self.assertIn("没有可下载的附件", result["error"])
        self.assertEqual(self.client.download_calls, [])
        self.assertFalse((self.root / "tg-downloads").exists())

    def test_download_rejects_existing_file_target(self):
        self.client.get_messages_result = make_message(9, media=Photo())
        target = self.root / "tg-downloads" / "file-target"
        target.parent.mkdir(parents=True)
        target.write_text("not a directory", encoding="utf-8")
        result = self.run_action({"action": "download", "chat": "@example",
                                  "message_id": 9, "path": str(target)})
        self.assertEqual(result, {"ok": False, "error": "下载路径必须是一个目录"})
        self.assertEqual(self.client.download_calls, [])

    def test_download_failure_and_exception(self):
        self.client.get_messages_result = make_message(6, media=Photo())
        self.client.download_media_result = None
        result = self.run_action({"action": "download", "chat": "@example", "message_id": 6})
        self.assertEqual(result, {"ok": False, "error": "附件下载失败"})
        self.assertEqual(len(self.client.download_calls), 1)

        secret = "secret-download-path"
        self.client.download_error = RuntimeError(f"boom {secret}")
        result = self.run_action({"action": "download", "chat": "@example", "message_id": 6})
        self.assertEqual(result, {"ok": False, "error": "Telegram API 请求失败（RuntimeError）"})
        self.assertNotIn(secret, str(result))

    # --- admins ---------------------------------------------------------

    def test_admins_fallback_filters_by_participant_markers(self):
        self.client.participants = [
            SimpleNamespace(id=1, username="admin1", first_name="A", last_name="One", bot=False,
                            participant=SimpleNamespace(admin_rights=object())),
            SimpleNamespace(id=2, username="admin2", first_name="B", last_name="Two", bot=False,
                            participant=SimpleNamespace(is_admin=True)),
            SimpleNamespace(id=3, username="member", first_name="C", last_name="Three", bot=False,
                            participant=SimpleNamespace(admin_rights=None, is_admin=False)),
            SimpleNamespace(id=4, username="plain", first_name="D", last_name="Four", bot=False),
        ]
        result = self.run_action({"action": "admins", "chat": "@example", "limit": 10})
        self.assertTrue(result["ok"])
        self.assertEqual([a["id"] for a in result["admins"]], [1, 2])
        self.assertEqual(result["admins"][0], {
            "id": 1, "username": "admin1", "first_name": "A", "last_name": "One", "bot": False,
        })
        self.assertEqual(len(self.client.participant_calls), 1)
        entity, kwargs = self.client.participant_calls[0]
        self.assertIs(entity, self.client.entity)
        self.assertEqual(kwargs, {"limit": 30})

        result = self.run_action({"action": "admins", "chat": "@example", "limit": 1})
        self.assertEqual([a["id"] for a in result["admins"]], [1])
        self.assertEqual(self.client.participant_calls[-1][1], {"limit": 3})

    def test_admins_uses_channel_admins_filter_when_available(self):
        self.client.participants = [
            SimpleNamespace(id=5, username="lead", first_name="E", last_name="Five", bot=False),
            SimpleNamespace(id=6, username="ops", first_name="F", last_name="Six", bot=True),
        ]
        result = self.run_action({"action": "admins", "chat": "@example", "limit": 12}, with_tl=True)
        self.assertTrue(result["ok"])
        self.assertEqual([a["id"] for a in result["admins"]], [5, 6])
        self.assertEqual(len(self.client.participant_calls), 1)
        _, kwargs = self.client.participant_calls[0]
        self.assertIs(kwargs["filter"], self.telethon.tl.types.ChannelParticipantsAdmins)
        self.assertEqual(kwargs["limit"], 12)

    # --- send -----------------------------------------------------------

    def test_send_file_supports_voice_note_and_reply(self):
        voice = self.root / "voice.ogg"
        payload = b"fake voice data"
        voice.write_bytes(payload)
        self.client.sent_message = make_message(31, "", media=Photo(), reply_to=9)
        result = self.run_action({"action": "send", "chat": "@example", "file": str(voice),
                                  "text": "voice note", "voice_note": True, "reply_to": 9,
                                  "file_sha256": hashlib.sha256(payload).hexdigest()})
        self.assertTrue(result["ok"])
        self.assertEqual(result["message"]["id"], 31)
        self.assertEqual(result["message"]["media_type"], "Photo")
        self.assertEqual(result["message"]["reply_to"], 9)
        self.assertEqual(len(self.client.send_file_calls), 1)
        entity, path, kwargs = self.client.send_file_calls[0]
        self.assertIs(entity, self.client.entity)
        self.assertNotEqual(path, str(voice))
        self.assertEqual(Path(path).name, voice.name)
        self.assertFalse(Path(path).exists())
        self.assertEqual(self.client.send_file_contents, [payload])
        self.assertEqual(kwargs, {"caption": "voice note", "reply_to": 9, "voice_note": True})
        self.assertEqual(self.client.send_message_calls, [])

    def test_snapshot_file_permissions_hash_and_cleanup(self):
        source = self.root / "private.bin"
        source.write_bytes(b"snapshot payload")
        snapshot, tmpdir, sha256 = self.api.snapshot_file(source)
        try:
            self.assertEqual(snapshot.name, source.name)
            self.assertEqual(snapshot.read_bytes(), b"snapshot payload")
            self.assertEqual(sha256, hashlib.sha256(b"snapshot payload").hexdigest())
            self.assertEqual(snapshot.stat().st_mode & 0o777, 0o600)
            self.assertEqual(tmpdir.stat().st_mode & 0o777, 0o700)
        finally:
            self.api.cleanup_snapshot(tmpdir)
        self.assertFalse(tmpdir.exists())

    def test_send_file_rejects_hash_mismatch_and_outside_root(self):
        source = self.root / "checked.bin"
        source.write_bytes(b"expected")
        result = self.run_action({"action": "send", "chat": "@example", "file": str(source),
                                  "file_sha256": "0" * 64})
        self.assertFalse(result["ok"])
        self.assertIn("SHA-256", result["error"])
        self.assertEqual(self.client.send_file_calls, [])
        self.assertEqual(list((self.root / "tg-upload-tmp").iterdir()), [])

        outside_dir = tempfile.TemporaryDirectory()
        self.addCleanup(outside_dir.cleanup)
        outside = Path(outside_dir.name) / "outside.bin"
        outside.write_bytes(b"outside")
        result = self.run_action({"action": "send", "chat": "@example", "file": str(outside)})
        self.assertEqual(result, {"ok": False, "error": "文件不在允许的上传目录"})

        escape = self.root / "escape-link"
        escape.symlink_to(outside)
        result = self.run_action({"action": "send", "chat": "@example", "file": str(escape)})
        self.assertEqual(result, {"ok": False, "error": "文件不在允许的上传目录"})

        directory = self.root / "directory-upload"
        directory.mkdir()
        result = self.run_action({"action": "send", "chat": "@example", "file": str(directory)})
        self.assertFalse(result["ok"])
        self.assertIn("普通文件", result["error"])
        self.assertEqual(self.client.send_file_calls, [])

    def test_send_text_with_reply_to(self):
        self.client.sent_message = make_message(32, "hello", reply_to=7)
        result = self.run_action({"action": "send", "chat": "@example", "text": "hello", "reply_to": 7})
        self.assertTrue(result["ok"])
        self.assertEqual(self.client.send_message_calls,
                         [(self.client.entity, "hello", {"reply_to": 7})])
        self.assertEqual(self.client.send_file_calls, [])

    def test_send_missing_file_is_not_sent(self):
        missing = self.root / "missing.ogg"
        result = self.run_action({"action": "send", "chat": "@example",
                                  "file": str(missing), "text": "caption"})
        self.assertFalse(result["ok"])
        self.assertIn("文件不存在", result["error"])
        self.assertEqual(self.client.send_file_calls, [])
        self.assertEqual(self.client.send_message_calls, [])

    def test_send_requires_text_or_file(self):
        result = self.run_action({"action": "send", "chat": "@example"})
        self.assertEqual(result, {"ok": False, "error": "text 或 file 至少填一个"})
        self.assertEqual(self.client.send_message_calls, [])
        self.assertEqual(self.client.send_file_calls, [])

    def test_send_exception_classification_without_leaking_details(self):
        secret = "very-secret-account-detail"
        self.client.send_message_error = ConnectionError(f"boom {secret}")
        result = self.run_action({"action": "send", "chat": "@example", "text": "hi"})
        self.assertEqual(result, {"ok": False, "outcome": "unknown",
                                  "error": "发送结果未确认，请手动核实，不要重发"})
        self.assertNotIn(secret, str(result))
        self.assertNotIn("RuntimeError", str(result))
        self.assertEqual(len(self.client.send_message_calls), 1)

        self.client.send_message_error = ValueError(f"bad value {secret}")
        result = self.run_action({"action": "send", "chat": "@example", "text": "hi"})
        self.assertFalse(result["ok"])
        self.assertNotIn("outcome", result)
        self.assertIn("ValueError", result["error"])
        self.assertNotIn(secret, str(result))

        _, parts = fake_telethon()
        self.client.send_message_error = parts["telethon"].errors.RPCError(f"rpc {secret}")
        result = self.run_action({"action": "send", "chat": "@example", "text": "hi"}, parts=parts)
        self.assertFalse(result["ok"])
        self.assertNotIn("outcome", result)
        self.assertIn("RPCError", result["error"])
        self.assertNotIn(secret, str(result))

        _, parts = fake_telethon()
        self.client.send_message_error = parts["telethon"].errors.FloodWaitError(12)
        result = self.run_action({"action": "send", "chat": "@example", "text": "hi"}, parts=parts)
        self.assertEqual(result["retry_after"], 12)
        self.assertIn("限流", result["error"])

        self.client.send_message_error = None
        self.client.send_file_error = ValueError(f"file {secret}")
        file_path = self.root / "pic.jpg"
        file_path.write_bytes(b"fake image")
        result = self.run_action({"action": "send", "chat": "@example",
                                  "file": str(file_path), "text": "hi"})
        self.assertFalse(result["ok"])
        self.assertNotIn("outcome", result)
        self.assertIn("ValueError", result["error"])
        self.assertNotIn(secret, str(result))
        self.assertEqual(len(self.client.send_file_calls), 1)

    def test_send_post_dispatch_formatting_error_is_unknown(self):
        self.client.sent_message = object()
        result = self.run_action({"action": "send", "chat": "@example", "text": "hi"})
        self.assertEqual(result, {"ok": False, "outcome": "unknown",
                                  "error": "发送结果未确认，请手动核实，不要重发"})
        self.assertEqual(len(self.client.send_message_calls), 1)

    # --- message writes -------------------------------------------------

    def test_edit_rejects_empty_text(self):
        for action in ({"action": "edit", "chat": "@example", "message_id": 4},
                       {"action": "edit", "chat": "@example", "message_id": 4, "text": ""},
                       {"action": "edit", "chat": "@example", "message_id": 4, "text": "   "}):
            result = self.run_action(action)
            self.assertEqual(result, {"ok": False, "error": "text 不能为空"})
        self.assertEqual(self.client.edit_message_calls, [])

        result = self.run_action({"action": "edit", "chat": "@example",
                                  "message_id": 4, "text": "updated"})
        self.assertTrue(result["ok"])
        self.assertEqual(self.client.edit_message_calls,
                         [(self.client.entity, 4, "updated")])

    def test_pin_and_unpin_reject_non_positive_ids(self):
        for action_name in ("pin", "unpin"):
            for message_id in (0, -3):
                result = self.run_action({"action": action_name, "chat": "@example",
                                          "message_id": message_id})
                self.assertEqual(result, {"ok": False, "error": "message_id 必须大于等于 1"})
        self.assertEqual(self.client.pin_calls, [])
        self.assertEqual(self.client.unpin_calls, [])

        self.assertTrue(self.run_action({"action": "pin", "chat": "@example",
                                         "message_id": 8, "notify": True})["ok"])
        self.assertTrue(self.run_action({"action": "unpin", "chat": "@example",
                                         "message_id": 8})["ok"])
        self.assertEqual(self.client.pin_calls,
                         [(self.client.entity, 8, {"notify": True})])
        self.assertEqual(self.client.unpin_calls, [(self.client.entity, 8)])

    def test_forward_filters_invalid_messages_and_classifies_unknown(self):
        self.client.forward_result = [make_message(1), None, make_message(3)]
        result = self.run_action({"action": "forward", "chat": "@example", "to": "@target",
                                  "message_ids": [1, 2, 3]})
        self.assertTrue(result["ok"])
        self.assertEqual([message["id"] for message in result["messages"]], [1, 3])
        self.assertEqual(result["skipped"], [2])
        self.assertEqual(self.client.forward_calls[-1],
                         (self.client.entity, [1, 2, 3], self.client.entity))

        self.client.forward_result = [None, None]
        result = self.run_action({"action": "forward", "chat": "@example", "to": "@target",
                                  "message_ids": [1, 2]})
        self.assertFalse(result["ok"])
        self.assertEqual(result["messages"], [])
        self.assertEqual(result["skipped"], [1, 2])

        calls = len(self.client.forward_calls)
        result = self.run_action({"action": "forward", "chat": "@example", "message_id": 1})
        self.assertEqual(result, {"ok": False, "error": "缺少转发目标 to"})
        self.assertEqual(len(self.client.forward_calls), calls)

        self.client.forward_error = ConnectionError("connection lost")
        result = self.run_action({"action": "forward", "chat": "@example", "to": "@target",
                                  "message_id": 1})
        self.assertEqual(result, {"ok": False, "outcome": "unknown",
                                  "error": "转发结果未确认，请手动核实，不要重发"})

        self.client.forward_error = None
        self.client.forward_result = [object()]
        result = self.run_action({"action": "forward", "chat": "@example", "to": "@other",
                                  "message_id": 1})
        self.assertEqual(result, {"ok": False, "outcome": "unknown",
                                  "error": "转发结果未确认，请手动核实，不要重发"})

    # --- permissions ----------------------------------------------------

    def test_my_rights_uses_participant_permission_field_names(self):
        names = ("is_admin", "is_creator", "change_info", "post_messages", "edit_messages",
                 "delete_messages", "ban_users", "invite_users", "pin_messages",
                 "add_admins", "anonymous", "manage_call")
        self.client.permissions = SimpleNamespace(
            **{name: True for name in names},
            can_change_info="wrong legacy field",
        )
        result = self.run_action({"action": "my_rights", "chat": "@example"})
        self.assertTrue(result["ok"])
        self.assertEqual(result["rights"], {name: True for name in names})
        self.assertNotIn("can_change_info", result["rights"])

    def test_promote_explicitly_disables_unspecified_rights(self):
        result = self.run_action({"action": "promote", "chat": "@example", "user": "@ada"})
        self.assertTrue(result["ok"])
        _, _, kwargs = self.client.edit_admin_calls[-1]
        self.assertTrue(kwargs.pop("is_admin"))
        self.assertEqual(set(kwargs), {
            "change_info", "post_messages", "edit_messages", "delete_messages", "ban_users",
            "invite_users", "pin_messages", "add_admins", "manage_call", "anonymous",
        })
        self.assertFalse(any(kwargs.values()))

        result = self.run_action({"action": "promote", "chat": "@example", "user": "@ada",
                                  "delete_messages": True, "anonymous": True})
        self.assertTrue(result["ok"])
        _, _, kwargs = self.client.edit_admin_calls[-1]
        self.assertTrue(kwargs["delete_messages"])
        self.assertTrue(kwargs["anonymous"])
        self.assertFalse(kwargs["ban_users"])
        self.assertFalse(kwargs["change_info"])

    def test_basic_groups_reject_fine_grained_admin_actions(self):
        self.client.entity = type("Chat", (), {"id": 10, "title": "small"})()
        before = len(self.client.edit_admin_calls)
        result = self.run_action({"action": "promote", "chat": "@example", "user": "@ada"})
        self.assertFalse(result["ok"])
        self.assertIn("普通群组", result["error"])
        self.assertEqual(len(self.client.edit_admin_calls), before)
        for action in ("mute", "ban", "unban"):
            result = self.run_action({"action": action, "chat": "@example", "user": "@ada"})
            self.assertFalse(result["ok"])
            self.assertIn("普通群组", result["error"])
        self.assertEqual(self.client.edit_permissions_calls, [])

    def test_leave_deletes_a_group_or_channel_dialog_only(self):
        Chat = type("Chat", (), {"id": 10, "title": "small"})
        self.client.entity = Chat()
        result = self.run_action({"action": "leave", "chat": "@example"})
        self.assertEqual(result["ok"], True)
        self.assertEqual(result["left"], {"id": 10, "title": "small"})
        self.assertEqual(len(self.client.delete_dialog_calls), 1)

        self.client.entity = SimpleNamespace(id=7, first_name="Ada")
        result = self.run_action({"action": "leave", "chat": "@ada"})
        self.assertFalse(result["ok"])
        self.assertIn("只能退出群组或频道", result["error"])

    def test_mute_permanent_and_seconds_boundaries(self):
        result = self.run_action({"action": "mute", "chat": "@example", "user": "@ada"})
        self.assertTrue(result["ok"])
        self.assertIsNone(result["seconds"])
        self.assertTrue(result["permanent"])
        self.assertIsNone(self.client.edit_permissions_calls[-1][2]["until_date"])

        calls = len(self.client.edit_permissions_calls)
        for seconds in (0, 29, 366 * 86400 + 1, "invalid"):
            result = self.run_action({"action": "mute", "chat": "@example",
                                      "user": "@ada", "seconds": seconds})
            self.assertFalse(result["ok"])
        self.assertEqual(len(self.client.edit_permissions_calls), calls)

        for seconds in (30, 366 * 86400):
            result = self.run_action({"action": "mute", "chat": "@example",
                                      "user": "@ada", "seconds": seconds})
            self.assertTrue(result["ok"])
            self.assertEqual(result["seconds"], seconds)
            self.assertFalse(result["permanent"])
            self.assertIsNotNone(self.client.edit_permissions_calls[-1][2]["until_date"])

    # --- msg_dict -------------------------------------------------------

    def test_msg_dict_media_type_and_text_fallback(self):
        message = make_message(1, "x" * 5000, media=Photo(), reply_to=None)
        data = self.api.msg_dict(message)
        self.assertTrue(data["media"])
        self.assertEqual(data["media_type"], "Photo")
        self.assertEqual(len(data["text"]), 4000)
        self.assertIsNone(data["reply_to"])
        self.assertEqual(data["date"], "2026-01-02T03:04:05+00:00")

        plain = self.api.msg_dict(make_message(2, "plain", media=None, reply_to=12))
        self.assertFalse(plain["media"])
        self.assertIsNone(plain["media_type"])
        self.assertEqual(plain["reply_to"], 12)

        fallback = make_message(3, "", media=None)
        fallback.message = "from message field"
        self.assertEqual(self.api.msg_dict(fallback)["text"], "from message field")


if __name__ == "__main__":
    unittest.main()
