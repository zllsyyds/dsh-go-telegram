"""Offline unit tests for the Telethon API actions in telegram_api.py.

Only temporary directories, synthetic identities, a fake Telethon module and a
fake client are used. Nothing here touches the network or real account data.
"""
import asyncio
import importlib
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

    class FloodWaitError(Exception):
        def __init__(self, seconds=0):
            super().__init__(f"flood wait {seconds}")
            self.seconds = seconds

    errors.FloodWaitError = FloodWaitError
    module.errors = errors
    parts = {"telethon": module, "telethon.errors": errors}
    if with_tl:
        types = ModuleType("telethon.tl.types")
        types.ChannelParticipantsAdmins = object()
        tl = ModuleType("telethon.tl")
        tl.types = types
        module.tl = tl
        parts.update({"telethon.tl": tl, "telethon.tl.types": types})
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
        self.reaction_calls = []
        self.reaction_type_error = False

    async def connect(self):
        return None

    async def is_user_authorized(self):
        return self.authorized

    async def get_me(self):
        return self.me

    async def get_entity(self, key):
        self.entity_calls.append(key)
        return self.entity

    async def disconnect(self):
        return None

    async def iter_messages(self, entity, **kwargs):
        self.iter_messages_calls.append((entity, kwargs))
        for msg in self.iter_messages_result:
            yield msg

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
        if self.send_file_error:
            raise self.send_file_error
        return self.sent_message or make_message(media=Photo())

    async def send_reaction(self, entity, message_id, *args, **kwargs):
        self.reaction_calls.append({"entity": entity, "message_id": message_id,
                                    "args": args, "kwargs": kwargs})
        if self.reaction_type_error and not kwargs:
            raise TypeError("positional argument not supported")
        return True


class ApiFeatureTests(unittest.TestCase):
    ACCOUNT = "demo"

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.use(patch.dict(os.environ, {"DSH_TG_BASE": directory.name}))
        original = sys.path[:]
        self.addCleanup(lambda: sys.path.__setitem__(slice(None), original))
        sys.path.insert(0, str(SERVER))
        self.use(patch.dict(sys.modules))
        sys.modules.pop("telegram_api", None)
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

    def run_action(self, action, *, with_tl=False):
        module, parts = fake_telethon(with_tl)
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

    # --- react ----------------------------------------------------------

    def test_react_uses_send_reaction(self):
        result = self.run_action({"action": "react", "chat": "@example",
                                  "message_id": 5, "emoji": " 👍 "})
        self.assertEqual(result, {"ok": True, "reacted": 5, "emoji": "👍"})
        self.assertEqual(len(self.client.reaction_calls), 1)
        call = self.client.reaction_calls[0]
        self.assertIs(call["entity"], self.client.entity)
        self.assertEqual(call["message_id"], 5)
        self.assertEqual(call["args"], ("👍",))
        self.assertEqual(call["kwargs"], {})

    def test_react_falls_back_to_reaction_keyword_on_type_error(self):
        self.client.reaction_type_error = True
        result = self.run_action({"action": "react", "chat": "@example",
                                  "message_id": 9, "emoji": "🔥"})
        self.assertEqual(result, {"ok": True, "reacted": 9, "emoji": "🔥"})
        self.assertEqual(len(self.client.reaction_calls), 2)
        first, second = self.client.reaction_calls
        self.assertEqual(first["args"], ("🔥",))
        self.assertEqual(first["kwargs"], {})
        self.assertEqual(second["args"], ())
        self.assertEqual(second["kwargs"], {"reaction": "🔥"})

    def test_react_requires_emoji(self):
        result = self.run_action({"action": "react", "chat": "@example",
                                  "message_id": 5, "emoji": "   "})
        self.assertFalse(result["ok"])
        self.assertIn("emoji", result["error"])
        self.assertEqual(self.client.reaction_calls, [])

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
        voice.write_bytes(b"fake voice data")
        self.client.sent_message = make_message(31, "", media=Photo(), reply_to=9)
        result = self.run_action({"action": "send", "chat": "@example", "file": str(voice),
                                  "text": "voice note", "voice_note": True, "reply_to": 9})
        self.assertTrue(result["ok"])
        self.assertEqual(result["message"]["id"], 31)
        self.assertEqual(result["message"]["media_type"], "Photo")
        self.assertEqual(result["message"]["reply_to"], 9)
        self.assertEqual(len(self.client.send_file_calls), 1)
        entity, path, kwargs = self.client.send_file_calls[0]
        self.assertIs(entity, self.client.entity)
        self.assertEqual(path, str(voice))
        self.assertEqual(kwargs, {"caption": "voice note", "reply_to": 9, "voice_note": True})
        self.assertEqual(self.client.send_message_calls, [])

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

    def test_send_exception_reports_unknown_without_leaking_details(self):
        secret = "very-secret-account-detail"
        self.client.send_message_error = RuntimeError(f"boom {secret}")
        result = self.run_action({"action": "send", "chat": "@example", "text": "hi"})
        self.assertEqual(result, {"ok": False, "outcome": "unknown",
                                  "error": "发送结果未确认，请手动核实，不要重发"})
        self.assertNotIn(secret, str(result))
        self.assertNotIn("RuntimeError", str(result))
        self.assertEqual(len(self.client.send_message_calls), 1)

        self.client.send_message_error = None
        self.client.send_file_error = ValueError(f"file {secret}")
        file_path = self.root / "pic.jpg"
        file_path.write_bytes(b"fake image")
        result = self.run_action({"action": "send", "chat": "@example",
                                  "file": str(file_path), "text": "hi"})
        self.assertEqual(result, {"ok": False, "outcome": "unknown",
                                  "error": "发送结果未确认，请手动核实，不要重发"})
        self.assertNotIn(secret, str(result))
        self.assertEqual(len(self.client.send_file_calls), 1)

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
