# SPDX-FileCopyrightText: 2026 zllsyyds
# SPDX-License-Identifier: GPL-3.0-only
"""Offline tests for Telegram Bot helper features.

All network access is replaced with mocked ``urllib.request.urlopen`` responses.
Credentials are synthetic and no real account files are read.
"""
import hashlib
import http.client
import json
import os
import re
import sys
import tempfile
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from unittest.mock import patch

SERVER = Path(__file__).resolve().parents[1] / "server"
BOT_TOKEN = "123456:FAKE_TEST_TOKEN"

# Import with an isolated configuration root. Tests also patch BASE/BOT_DIR.
_IMPORT_ROOT = tempfile.TemporaryDirectory()
os.environ["DSH_TG_BASE"] = _IMPORT_ROOT.name
sys.path.insert(0, str(SERVER))
import telegram_bot as bot  # noqa: E402
import tg_files  # noqa: E402


def tearDownModule():
    _IMPORT_ROOT.cleanup()


class FakeResponse:
    """Minimal context-manager response for JSON and binary downloads."""

    def __init__(self, payload):
        if isinstance(payload, (dict, list)):
            payload = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._payload = payload
        self._offset = 0

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        return False

    def read(self, size=-1):
        if size is None or size < 0:
            size = len(self._payload) - self._offset
        chunk = self._payload[self._offset:self._offset + size]
        self._offset += len(chunk)
        return chunk


class BotFeatureTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.use(patch.object(bot, "BASE", self.root))
        self.use(patch.object(bot, "BOT_DIR", self.root / "tg-bot-accounts"))
        self.use(patch.object(tg_files, "CONFIG_DIR", self.root))
        self.use(patch.dict(os.environ, {"DSH_TG_UPLOAD_DIRS": str(self.root)}))
        self.use(patch.object(bot, "load_token", return_value=BOT_TOKEN))
        self.urlopen = self.use(patch("urllib.request.urlopen"))

    def use(self, patcher):
        result = patcher.start()
        self.addCleanup(patcher.stop)
        return result

    @staticmethod
    def params(request):
        return urllib.parse.parse_qs(
            request.data.decode("utf-8"), keep_blank_values=True
        )

    def parse_multipart(self, request):
        content_type = (
            request.get_header("Content-type")
            or request.headers.get("Content-type")
            or ""
        )
        self.assertTrue(
            content_type.startswith("multipart/form-data; boundary="),
            content_type,
        )
        boundary = content_type.split("boundary=", 1)[1].strip().strip('"')
        body = request.data
        self.assertIsInstance(body, bytes)
        fields = {}
        files = {}
        for chunk in body.split(b"--" + boundary.encode("utf-8"))[1:]:
            if chunk.startswith(b"--"):
                continue
            if chunk.startswith(b"\r\n"):
                chunk = chunk[2:]
            if chunk.endswith(b"\r\n"):
                chunk = chunk[:-2]
            header_blob, separator, value = chunk.partition(b"\r\n\r\n")
            self.assertTrue(separator, "multipart part has no header separator")
            headers = header_blob.decode("utf-8")
            name_match = re.search(r'name="([^"]*)"', headers)
            self.assertIsNotNone(name_match, headers)
            name = name_match.group(1)
            filename_match = re.search(r'filename="([^"]*)"', headers)
            if filename_match:
                mime_match = re.search(r"^Content-Type: (.+)$", headers, re.M)
                files[name] = {
                    "filename": filename_match.group(1),
                    "content": value,
                    "content_type": (
                        mime_match.group(1).strip() if mime_match else ""
                    ),
                }
            else:
                fields[name] = value.decode("utf-8")
        return fields, files

    def test_send_file_selects_method_and_uses_multipart(self):
        cases = [
            (".jpg", "sendPhoto", "photo"),
            (".jpeg", "sendPhoto", "photo"),
            (".png", "sendPhoto", "photo"),
            (".webp", "sendPhoto", "photo"),
            (".PNG", "sendPhoto", "photo"),
            (".ogg", "sendVoice", "voice"),
            (".opus", "sendVoice", "voice"),
            (".mp3", "sendAudio", "audio"),
            (".m4a", "sendAudio", "audio"),
            (".flac", "sendAudio", "audio"),
            (".wav", "sendAudio", "audio"),
            (".mp4", "sendVideo", "video"),
            (".mov", "sendVideo", "video"),
            (".mkv", "sendVideo", "video"),
            (".webm", "sendVideo", "video"),
            (".pdf", "sendDocument", "document"),
            (".zip", "sendDocument", "document"),
            (".bin", "sendDocument", "document"),
        ]
        files_dir = self.root / "files"
        files_dir.mkdir()
        for extension, method, file_field in cases:
            with self.subTest(extension=extension):
                path = files_dir / f"sample{extension}"
                payload = f"payload-{extension}".encode("utf-8")
                path.write_bytes(payload)
                self.urlopen.reset_mock()
                self.urlopen.side_effect = None
                self.urlopen.return_value = FakeResponse(
                    {"ok": True, "result": {"message_id": 500}}
                )
                result = bot.run_json(
                    {
                        "action": "send",
                        "chat": 123456789,
                        "text": "<b>caption</b>",
                        "file": str(path),
                        "reply_to": 42,
                        "parse_mode": "HTML",
                        "disable_notification": True,
                        "file_sha256": hashlib.sha256(payload).hexdigest(),
                    }
                )
                self.assertEqual(
                    result, {"ok": True, "message": {"message_id": 500}}
                )
                self.urlopen.assert_called_once()
                request = self.urlopen.call_args.args[0]
                self.assertIsInstance(request, urllib.request.Request)
                self.assertEqual(request.get_method(), "POST")
                self.assertEqual(
                    request.full_url,
                    f"https://api.telegram.org/bot{BOT_TOKEN}/{method}",
                )
                self.assertEqual(self.urlopen.call_args.kwargs.get("timeout"), 60)
                fields, files = self.parse_multipart(request)
                self.assertEqual(fields["chat_id"], "123456789")
                self.assertEqual(fields["disable_notification"], "true")
                self.assertEqual(fields["caption"], "<b>caption</b>")
                self.assertEqual(fields["reply_to_message_id"], "42")
                self.assertEqual(fields["parse_mode"], "HTML")
                self.assertEqual(list(files), [file_field])
                uploaded = files[file_field]
                self.assertEqual(uploaded["filename"], path.name)
                self.assertEqual(uploaded["content"], payload)
                self.assertTrue(uploaded["content_type"])
                if extension == ".png":
                    self.assertEqual(uploaded["content_type"], "image/png")
                self.assertEqual(list((self.root / "tg-upload-tmp").iterdir()), [])

    def test_send_missing_file_makes_no_request(self):
        missing = self.root / "missing.png"
        self.assertFalse(missing.exists())
        result = bot.run_json(
            {
                "action": "send",
                "chat": 123,
                "text": "caption",
                "file": str(missing),
            }
        )
        self.assertEqual(result, {"ok": False, "error": "文件不存在"})
        self.urlopen.assert_not_called()

    def test_send_photo_uses_photo_size_limit(self):
        files_dir = self.root / "files"
        files_dir.mkdir()
        photo = files_dir / "large.jpg"
        with photo.open("wb") as stream:
            stream.truncate(10 * 1024 * 1024 + 1)
        result = bot.run_json({"action": "send", "chat": 123, "file": str(photo)})
        self.assertEqual(result, {"ok": False, "error": "机器人发送图片不能超过 10 MB"})
        self.urlopen.assert_not_called()

    def test_send_file_hash_mismatch_and_outside_root_make_no_request(self):
        path = self.root / "checked.png"
        path.write_bytes(b"checked")
        result = bot.run_json({
            "action": "send",
            "chat": 123,
            "file": str(path),
            "file_sha256": "0" * 64,
        })
        self.assertFalse(result["ok"])
        self.assertIn("SHA-256", result["error"])
        self.urlopen.assert_not_called()
        self.assertEqual(list((self.root / "tg-upload-tmp").iterdir()), [])

        outside_dir = tempfile.TemporaryDirectory()
        self.addCleanup(outside_dir.cleanup)
        outside = Path(outside_dir.name) / "outside.png"
        outside.write_bytes(b"outside")
        result = bot.run_json({"action": "send", "chat": 123, "file": str(outside)})
        self.assertEqual(result, {"ok": False, "error": "文件不在允许的上传目录"})
        self.urlopen.assert_not_called()

    def test_react_builds_set_message_reaction_payload(self):
        self.urlopen.return_value = FakeResponse({"ok": True, "result": True})
        result = bot.run_json(
            {
                "action": "react",
                "chat": "-1001234567890",
                "message_id": 77,
                "emoji": "👍",
            }
        )
        self.assertEqual(
            result, {"ok": True, "reacted": 77, "emoji": "👍"}
        )
        self.urlopen.assert_called_once()
        request = self.urlopen.call_args.args[0]
        self.assertEqual(
            request.full_url,
            f"https://api.telegram.org/bot{BOT_TOKEN}/setMessageReaction",
        )
        self.assertEqual(self.urlopen.call_args.kwargs.get("timeout"), 20)
        params = self.params(request)
        self.assertEqual(params["chat_id"], ["-1001234567890"])
        self.assertEqual(params["message_id"], ["77"])
        self.assertEqual(
            json.loads(params["reaction"][0]),
            [{"type": "emoji", "emoji": "👍"}],
        )

    def test_unread_summarizes_pending_updates(self):
        updates = [
            {"update_id": 1, "message": {"chat": {"id": -100, "title": "Alpha", "type": "supergroup"}}},
            {"update_id": 2, "message": {"chat": {"id": -100, "title": "Alpha", "type": "supergroup"}}},
            {"update_id": 3, "channel_post": {"chat": {"id": -200, "title": "Beta", "type": "channel"}}},
            {"update_id": 4, "callback_query": {"message": {"chat": {"id": 300, "first_name": "User", "type": "private"}}}},
        ]
        self.urlopen.return_value = FakeResponse({"ok": True, "result": updates})
        result = bot.run_json({"action": "unread", "limit": 10})
        self.assertTrue(result["ok"])
        self.assertEqual(result["total"], 4)
        self.assertEqual(result["chats"][0],
                         {"id": -100, "title": "Alpha", "type": "supergroup", "unread": 2})
        self.assertEqual([chat["title"] for chat in result["chats"]],
                         ["Alpha", "Beta", "User"])
        request = self.urlopen.call_args.args[0]
        self.assertEqual(
            request.full_url,
            f"https://api.telegram.org/bot{BOT_TOKEN}/getUpdates",
        )
        self.assertEqual(self.params(request), {"limit": ["10"], "timeout": ["0"]})

    def test_health_reports_bot_profile_and_token_time(self):
        path = bot.token_file("helper")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("{}", encoding="utf-8")
        self.urlopen.return_value = FakeResponse({
            "ok": True,
            "result": {
                "id": 123, "is_bot": True, "username": "demo_bot",
                "first_name": "Demo", "can_join_groups": True,
                "can_read_all_group_messages": False,
            },
        })
        result = bot.run_json({"action": "health", "account": "helper"})
        self.assertTrue(result["ok"])
        self.assertEqual(result["username"], "demo_bot")
        self.assertEqual(result["profile_name"], "@demo_bot")
        self.assertTrue(result["is_bot"])
        self.assertTrue(result["token_updated_at"])
        self.assertTrue(result["can_join_groups"])
        self.assertFalse(result["can_read_all_group_messages"])

    def test_health_reports_webhook_status(self):
        path = bot.token_file("helper")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("{}", encoding="utf-8")
        self.urlopen.side_effect = [
            FakeResponse({"ok": True, "result": {
                "id": 123, "is_bot": True, "username": "demo_bot", "first_name": "Demo",
            }}),
            FakeResponse({"ok": True, "result": {
                "url": "https://example.com/hook",
                "pending_update_count": 3,
                "last_error_date": 1700000000,
                "last_error_message": "Connection failed",
            }}),
        ]
        result = bot.run_json({"action": "health", "account": "helper"})
        self.assertTrue(result["ok"])
        self.assertEqual(result["webhook"], {
            "url": "https://example.com/hook",
            "pending_update_count": 3,
            "last_error_date": 1700000000,
            "last_error_message": "Connection failed",
        })

    def test_get_chat_administrators_returns_list(self):
        administrators = [
            {
                "user": {"id": 1, "is_bot": False, "first_name": "Owner"},
                "status": "creator",
            },
            {
                "user": {"id": 2, "is_bot": True, "username": "helper_bot"},
                "status": "administrator",
            },
        ]
        self.urlopen.return_value = FakeResponse(
            {"ok": True, "result": administrators}
        )
        result = bot.run_json(
            {
                "action": "get_chat_administrators",
                "chat": "-1001234567890",
            }
        )
        self.assertEqual(
            result, {"ok": True, "administrators": administrators}
        )
        self.urlopen.assert_called_once()
        request = self.urlopen.call_args.args[0]
        self.assertEqual(
            request.full_url,
            f"https://api.telegram.org/bot{BOT_TOKEN}/getChatAdministrators",
        )
        self.assertEqual(self.urlopen.call_args.kwargs.get("timeout"), 20)
        self.assertEqual(
            self.params(request), {"chat_id": ["-1001234567890"]}
        )

    def test_download_uses_get_file_and_default_directory(self):
        payload = b"downloaded bytes\n" * 100
        self.urlopen.side_effect = [
            FakeResponse(
                {
                    "ok": True,
                    "result": {
                        "file_id": "FILE_ID",
                        "file_path": "documents/report.txt",
                    },
                }
            ),
            FakeResponse(payload),
        ]
        result = bot.run_json({"action": "download", "file_id": "FILE_ID"})
        expected_dir = self.root / "tg-downloads" / "main" / "bot"
        expected_path = expected_dir / "report.txt"
        self.assertEqual(
            result,
            {"ok": True, "path": str(expected_path), "size": len(payload)},
        )
        self.assertEqual(expected_path.read_bytes(), payload)
        self.assertEqual(expected_path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.urlopen.call_count, 2)
        get_file = self.urlopen.call_args_list[0]
        request = get_file.args[0]
        self.assertEqual(
            request.full_url,
            f"https://api.telegram.org/bot{BOT_TOKEN}/getFile",
        )
        self.assertEqual(self.params(request), {"file_id": ["FILE_ID"]})
        self.assertEqual(get_file.kwargs.get("timeout"), 20)
        download = self.urlopen.call_args_list[1]
        self.assertEqual(
            download.args[0],
            f"https://api.telegram.org/file/bot{BOT_TOKEN}/documents/report.txt",
        )
        self.assertEqual(download.kwargs.get("timeout"), 60)

    def test_download_to_explicit_allowed_directory(self):
        payload = b"image bytes"
        allowed = self.root / "tg-downloads"
        self.urlopen.side_effect = [
            FakeResponse(
                {
                    "ok": True,
                    "result": {
                        "file_id": "PHOTO_ID",
                        "file_path": "photos/picture.jpg",
                    },
                }
            ),
            FakeResponse(payload),
        ]
        result = bot.run_json(
            {
                "action": "download",
                "file_id": "PHOTO_ID",
                "path": str(allowed),
            }
        )
        expected_path = allowed / "picture.jpg"
        self.assertEqual(
            result,
            {"ok": True, "path": str(expected_path), "size": len(payload)},
        )
        self.assertEqual(expected_path.read_bytes(), payload)
        self.assertEqual(expected_path.stat().st_mode & 0o777, 0o600)

    def test_download_rejects_path_outside_allowed_roots(self):
        outside = self.root / "outside"
        traversal = self.root / "tg-downloads" / "nested" / ".." / ".." / "outside"
        for label, path in (
            ("sibling", str(outside)),
            ("traversal", str(traversal)),
        ):
            with self.subTest(label=label):
                self.urlopen.reset_mock()
                self.urlopen.side_effect = [
                    FakeResponse(
                        {
                            "ok": True,
                            "result": {
                                "file_id": "FILE_ID",
                                "file_path": "documents/report.txt",
                            },
                        }
                    )
                ]
                result = bot.run_json(
                    {
                        "action": "download",
                        "file_id": "FILE_ID",
                        "path": path,
                    }
                )
                self.assertEqual(
                    result,
                    {
                        "ok": False,
                        "error": (
                            "下载目录必须位于 /sdcard/Download/DSH-Go "
                            "或插件下载目录内"
                        ),
                    },
                )
                # Reject before calling getFile; the out-of-root target is never used.
                self.assertEqual(self.urlopen.call_count, 0)
                self.assertFalse(outside.exists())

    def test_download_missing_file_id_makes_no_request(self):
        result = bot.run_json({"action": "download"})
        self.assertEqual(result, {"ok": False, "error": "缺少 file_id"})
        self.urlopen.assert_not_called()

    def test_errors_do_not_expose_bot_token(self):
        token = BOT_TOKEN
        file_path = self.root / "sample.png"
        file_path.write_bytes(b"payload")
        echoed = {
            "ok": False,
            "description": f"Bad Request: token {token} was rejected",
        }
        cases = [
            (
                "text send",
                {"action": "send", "chat": 1, "text": "hello"},
                "发送失败",
            ),
            (
                "file send",
                {
                    "action": "send",
                    "chat": 1,
                    "text": "hello",
                    "file": str(file_path),
                },
                "发送失败",
            ),
            (
                "react",
                {
                    "action": "react",
                    "chat": 1,
                    "message_id": 2,
                    "emoji": "👍",
                },
                "回应失败",
            ),
            (
                "administrators",
                {"action": "get_chat_administrators", "chat": 1},
                "读取管理员失败",
            ),
            (
                "download",
                {"action": "download", "file_id": "FILE_ID"},
                "读取文件信息失败",
            ),
        ]
        for label, action, expected_error in cases:
            with self.subTest(label=label):
                self.urlopen.reset_mock()
                self.urlopen.side_effect = None
                self.urlopen.return_value = FakeResponse(echoed)
                result = bot.run_json(action)
                self.assertEqual(
                    result, {"ok": False, "error": expected_error}
                )
                self.assertNotIn(token, json.dumps(result, ensure_ascii=False))

        with self.subTest(label="HTTP error URL and reason"):
            self.urlopen.reset_mock()
            self.urlopen.side_effect = urllib.error.HTTPError(
                f"https://api.telegram.org/bot{token}/sendMessage",
                401,
                f"Unauthorized for {token}",
                None,
                None,
            )
            result = bot.run_json(
                {"action": "send", "chat": 1, "text": "hello"}
            )
            self.assertEqual(
                result, {"ok": False, "error": "机器人请求失败（HTTP 401）"}
            )
            self.assertNotIn(token, str(result))

        with self.subTest(label="unexpected exception message"):
            self.urlopen.reset_mock()
            self.urlopen.side_effect = RuntimeError(f"boom {token}")
            result = bot.run_json(
                {
                    "action": "react",
                    "chat": 1,
                    "message_id": 2,
                    "emoji": "👍",
                }
            )
            self.assertEqual(
                result,
                {"ok": False, "error": "机器人请求失败（RuntimeError）"},
            )
            self.assertNotIn(token, str(result))

        with self.subTest(label="download HTTP error"):
            self.urlopen.reset_mock()
            self.urlopen.side_effect = [
                FakeResponse(
                    {
                        "ok": True,
                        "result": {
                            "file_id": "FILE_ID",
                            "file_path": "documents/report.txt",
                        },
                    }
                ),
                urllib.error.HTTPError(
                    f"https://api.telegram.org/file/bot{token}/documents/report.txt",
                    403,
                    f"Forbidden for {token}",
                    None,
                    None,
                ),
            ]
            result = bot.run_json(
                {"action": "download", "file_id": "FILE_ID"}
            )
            self.assertEqual(
                result, {"ok": False, "error": "机器人请求失败（HTTP 403）"}
            )
            self.assertNotIn(token, str(result))

    def test_send_timeout_and_5xx_are_unknown_while_429_is_rate_limited(self):
        cases = [
            (
                "timeout",
                TimeoutError("timed out"),
                {"ok": False, "outcome": "unknown",
                 "error": "发送结果未确认，请手动核实，不要重发"},
            ),
            (
                "5xx",
                urllib.error.HTTPError(
                    "https://api.telegram.org/bot123/sendMessage",
                    502, "Bad Gateway", None, None,
                ),
                {"ok": False, "outcome": "unknown",
                 "error": "发送结果未确认，请手动核实，不要重发"},
            ),
            (
                "429",
                urllib.error.HTTPError(
                    "https://api.telegram.org/bot123/sendMessage",
                    429, "Too Many Requests", {"Retry-After": "17"}, None,
                ),
                {"ok": False, "error": "Telegram 限流，需等待 17 秒", "retry_after": 17},
            ),
        ]
        for label, error, expected in cases:
            with self.subTest(label=label):
                self.urlopen.side_effect = error
                result = bot.run_json({"action": "send", "chat": 1, "text": "hello"})
                self.assertEqual(result, expected)

    def test_send_response_read_and_parse_errors_are_unknown(self):
        cases = [
            ("invalid json", FakeResponse(b"{")),
            ("invalid utf8", FakeResponse(b"\xff")),
            ("incomplete response", http.client.IncompleteRead(b"partial")),
            ("response value error", ValueError("invalid response")),
        ]
        for label, response_or_error in cases:
            with self.subTest(label=label):
                self.urlopen.reset_mock()
                if isinstance(response_or_error, BaseException):
                    self.urlopen.side_effect = response_or_error
                else:
                    self.urlopen.side_effect = None
                    self.urlopen.return_value = response_or_error
                result = bot.run_json({"action": "send", "chat": 1, "text": "hello"})
                self.assertEqual(result, {
                    "ok": False,
                    "outcome": "unknown",
                    "error": "发送结果未确认，请手动核实，不要重发",
                })

    def test_non_send_rate_limits_and_write_5xx_classification(self):
        actions = [
            {"action": "react", "chat": 1, "message_id": 2, "emoji": "👍"},
            {"action": "ban_chat_member", "chat": 1, "user_id": 2},
            {"action": "unban_chat_member", "chat": 1, "user_id": 2},
            {"action": "get_chat", "chat": 1},
        ]
        for action in actions:
            with self.subTest(action=action["action"], status=429):
                self.urlopen.side_effect = urllib.error.HTTPError(
                    "https://api.telegram.org/bot123/method",
                    429, "Too Many Requests", {"Retry-After": "23"}, None,
                )
                result = bot.run_json(action)
                self.assertFalse(result["ok"])
                self.assertIn("限流", result["error"])
                self.assertEqual(result["retry_after"], 23)

        for action in actions:
            with self.subTest(action=action["action"], status=503):
                self.urlopen.side_effect = urllib.error.HTTPError(
                    "https://api.telegram.org/bot123/method",
                    503, "Unavailable", None, None,
                )
                result = bot.run_json(action)
                self.assertFalse(result["ok"])
                if action["action"] == "get_chat":
                    self.assertNotIn("outcome", result)
                else:
                    self.assertEqual(result["outcome"], "unknown")

    def test_leave_calls_leave_chat(self):
        self.urlopen.return_value = FakeResponse({"ok": True, "result": True})
        result = bot.run_json({"action": "leave", "chat": -100123})
        self.assertEqual(result, {"ok": True, "result": True})
        request = self.urlopen.call_args.args[0]
        self.assertTrue(request.full_url.endswith("/leaveChat"))
        self.assertEqual(self.params(request), {"chat_id": ["-100123"]})

    def test_chats_extracts_recent_chats_from_updates(self):
        self.urlopen.return_value = FakeResponse({"ok": True, "result": [
            {"message": {"chat": {"id": -100, "title": "群组", "type": "supergroup", "username": "grp"}}},
            {"message": {"chat": {"id": 42, "first_name": "Ada", "type": "private"}}},
        ]})
        result = bot.run_json({"action": "chats", "limit": 10})
        self.assertEqual(result["ok"], True)
        self.assertEqual(result["chats"][0], {
            "id": -100, "title": "群组", "username": "grp", "type": "supergroup",
        })
        self.assertEqual(result["chats"][1]["title"], "Ada")

    def test_chats_falls_back_to_local_cache_when_webhook_blocks_updates(self):
        self.urlopen.return_value = FakeResponse({"ok": True, "result": [
            {"message": {"chat": {"id": -100, "title": "群组", "type": "supergroup"}}},
        ]})
        first = bot.run_json({"action": "chats"})
        self.assertEqual(first["chats"][0]["id"], -100)
        self.urlopen.side_effect = urllib.error.HTTPError(
            "https://api.telegram.org/bot123/getUpdates",
            409, "Conflict", None, None,
        )
        second = bot.run_json({"action": "chats"})
        self.assertEqual(second["ok"], True)
        self.assertEqual(second["chats"][0]["id"], -100)
        self.assertIn("webhook", second["warning"])
        cache = self.root / "tg-bot-chats.json"
        self.assertTrue(cache.is_file())
        self.assertEqual(cache.stat().st_mode & 0o777, 0o600)

    def test_parallel_bot_cache_updates_preserve_both_accounts(self):
        from concurrent.futures import ThreadPoolExecutor

        with ThreadPoolExecutor(max_workers=2) as pool:
            tasks = [pool.submit(bot.remember_chats, name, {"id": i})
                     for i, name in enumerate(("first", "second"), 1)]
            for task in tasks:
                task.result()
        self.assertEqual(bot.cached_chats("first")[0]["id"], 1)
        self.assertEqual(bot.cached_chats("second")[0]["id"], 2)
        self.assertFalse((self.root / "tg-web-accounts.json.lock").exists())

    def test_remember_chat_adds_a_known_chat_to_cache(self):
        self.urlopen.return_value = FakeResponse({"ok": True, "result": {
            "id": -100123, "title": "手动群组", "type": "supergroup",
        }})
        result = bot.run_json({"action": "remember_chat", "account": "helper", "chat": "@manual"})
        self.assertEqual(result["ok"], True)
        cache = json.loads((self.root / "tg-bot-chats.json").read_text(encoding="utf-8"))
        self.assertEqual(cache["helper"][0]["id"], -100123)
        self.assertEqual(cache["helper"][0]["title"], "手动群组")


if __name__ == "__main__":
    unittest.main()
