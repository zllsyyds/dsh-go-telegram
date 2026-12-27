# SPDX-FileCopyrightText: 2026 zllsyyds
# SPDX-License-Identifier: GPL-3.0-only
"""Offline only: synthetic identities, mock transports and isolated storage."""
import asyncio
import importlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

SERVER = Path(__file__).resolve().parents[1] / "server"
START = {"action": "start", "api_id": "12", "api_hash": "example-only", "phone": "+10000000000"}
BOT = {"action": "bot", "token": "0:" + "x" * 24}
BOT_RESULT = {"ok": True, "result": {"id": 7, "is_bot": True, "username": "helper"}}


class SessionPasswordNeededError(Exception):
    pass


class PhoneCodeExpiredError(Exception):
    pass


class OfflineLogin(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        env = {"DSH_TG_BASE": directory.name, "TG_LOGIN_INSTANCE": "test-instance",
               "TG_API_ACCOUNT": "login-api-f1", "TG_API_LOGIN_PORT": "43110"}
        self.use(patch.dict(os.environ, env, clear=True))
        original = sys.path[:]
        self.addCleanup(lambda: sys.path.__setitem__(slice(None), original))
        sys.path.insert(0, str(SERVER))
        self.use(patch.dict(sys.modules))
        for mod in ("telegram_api", "telegram_bot", "telegram_api_login"):
            sys.modules.pop(mod, None)
        self.api = importlib.import_module("telegram_api")
        self.bot = importlib.import_module("telegram_bot")
        self.login = importlib.import_module("telegram_api_login")
        self.assertEqual(self.login.BASE, self.root)
        self.assertEqual(self.bot.BASE, self.root)
        self.use(patch("socket.socket.connect", side_effect=AssertionError("offline test")))
        self.use(patch("urllib.request.urlopen", side_effect=AssertionError("offline test")))
        self.client = AsyncMock()
        self.client.send_code_request.return_value = SimpleNamespace(phone_code_hash="opaque")
        self.client.get_me.return_value = SimpleNamespace(id=5, first_name="Example", last_name="Person")

        def make_client(*, path, **kwargs):
            self.assertTrue(path.is_relative_to(self.root))
            path.write_bytes(b"fake sqlite")
            return self.client

        self.make = self.use(patch.object(self.login, "make_client", side_effect=make_client))
        self.bot_api = self.use(patch.object(self.login, "bot_api", return_value=BOT_RESULT))
        self.flow = self.login.LoginFlow()
        self.addCleanup(self.flow.reset)
        self.temp = self.login.ACCOUNT
        self.mapping = {"enabled": True, "pendingLogin": self.temp,
                        "accounts": {self.temp: {"temp": True, "backend": "api",
                                                 "instance": "test-instance", "logging_in": True,
                                                 "logged_in": True}}}
        self.save_map()

    def use(self, patcher):
        result = patcher.start()
        self.addCleanup(patcher.stop)
        return result

    def save_map(self):
        self.api.write_json(self.login.MAP_FILE, self.mapping)

    def read_map(self):
        return json.loads(self.login.MAP_FILE.read_text(encoding="utf-8"))

    def test_two_factor_retry_and_per_account_credentials(self):
        self.api.write_json(self.api.API_FILE, {"api_id": 1, "api_hash": "legacy"})
        self.mapping["accounts"]["Example_Person"] = {"backend": "web", "logged_in": True}
        self.mapping["activeAccount"] = "Example_Person"
        self.save_map()
        self.client.sign_in.side_effect = [SessionPasswordNeededError(), ValueError("secret-text"), None]
        self.assertEqual(self.flow.act(START)["mode"], "code")
        self.assertEqual(self.flow.act({"action": "code", "code": "test"})["mode"], "2fa")
        self.client.sign_in.assert_awaited_with(phone=START["phone"], code="test", phone_code_hash="opaque")
        error = self.flow.act({"action": "2fa", "password": "secret-text"})
        self.assertTrue(error["error"])
        self.assertNotIn("secret-text", str(error))
        self.assertEqual(error["mode"], "2fa")
        self.assertEqual(self.read_map(), self.mapping)
        done = self.flow.act({"action": "2fa", "password": "test-only"})
        self.assertEqual(done["status"], "logged_in")
        self.assertEqual(done["instance"], "test-instance")
        self.assertEqual(self.client.disconnect.await_count, 4)
        name = "Example_Person-2"
        self.assertEqual(done["account"], name)
        self.assertEqual(self.api.load_api(name), (12, "example-only"))
        self.assertEqual(self.api.load_api("legacy"), (1, "legacy"))
        for path in (self.api.api_file(name), self.api.session_file(name), self.login.MAP_FILE):
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        data = self.read_map()
        self.assertNotIn(self.temp, data["accounts"])
        self.assertIsNone(data["pendingLogin"])
        self.assertEqual(data["activeAccount"], "Example_Person")
        self.assertNotIn("example-only", str(data))
        self.assertNotIn("opaque", str(done))
        self.assertIsNone(self.flow.staging)
        self.assertEqual(self.flow.act(BOT), done)
        self.bot_api.assert_not_called()

    def test_expired_code_and_invalid_order(self):
        self.assertTrue(self.flow.act({"action": "2fa", "password": "test"})["error"])
        self.make.assert_not_called()
        self.flow.act(START)
        stage = self.flow.staged
        self.client.sign_in.side_effect = PhoneCodeExpiredError()
        result = self.flow.act({"action": "code", "code": "test"})
        self.assertEqual(result["mode"], "phone")
        self.assertTrue(result["error"])
        self.assertFalse(stage.exists())
        self.assertEqual(self.read_map(), self.mapping)

    def test_corrupt_map_is_not_replaced(self):
        self.login.MAP_FILE.write_text("{", encoding="utf-8")
        self.assertTrue(self.flow.act(BOT)["error"])
        self.assertEqual(self.login.MAP_FILE.read_text(encoding="utf-8"), "{")
        self.bot_api.assert_not_called()

    def test_pending_enabled_and_instance_guards(self):
        for field, value in [("enabled", False), ("pendingLogin", "login-api-other")]:
            with patch.dict(self.mapping, {field: value}):
                self.save_map()
                self.assertTrue(self.flow.act(BOT)["error"])
                self.assertEqual(self.read_map(), self.mapping)
        self.mapping["accounts"][self.temp]["instance"] = "another"
        self.save_map()
        self.assertTrue(self.flow.act(BOT)["error"])
        self.mapping["accounts"][self.temp]["instance"] = "test-instance"
        self.mapping["accounts"][self.temp]["logging_in"] = False
        self.save_map()
        self.assertTrue(self.flow.act(BOT)["error"])
        self.mapping["accounts"][self.temp]["logging_in"] = True
        self.save_map()
        self.bot_api.assert_not_called()

    def test_cancellation_during_verification(self):
        def interrupt(*args):
            self.mapping["pendingLogin"] = None
            self.save_map()
            return BOT_RESULT
        self.bot_api.side_effect = interrupt
        self.assertTrue(self.flow.act(BOT)["error"])
        self.assertFalse(self.bot.token_file("helper").exists())
        self.assertEqual(self.read_map(), self.mapping)

    def test_bot_without_telethon_and_busy_lock(self):
        self.login.MAP_LOCK.mkdir()
        (self.login.MAP_LOCK / "pid").write_text(str(os.getpid()), encoding="ascii")
        os.utime(self.login.MAP_LOCK, (1, 1))
        with patch.object(self.login, "LOCK_TIMEOUT", 0), patch("importlib.util.find_spec", return_value=None):
            result = self.flow.act(BOT)
        self.assertFalse(result["apiAvailable"])
        self.assertEqual(result["mode"], "save")
        self.assertTrue(result["error"])
        self.assertTrue(self.login.MAP_LOCK.is_dir())
        self.assertEqual(self.read_map(), self.mapping)
        self.assertFalse(self.bot.token_file("helper").exists())
        (self.login.MAP_LOCK / "pid").unlink()
        self.login.MAP_LOCK.rmdir()
        self.assertEqual(self.flow.act({"action": "save"})["status"], "logged_in")
        self.bot_api.assert_called_once()
        self.assertEqual(self.bot.load_token("helper"), BOT["token"])
        self.assertEqual(self.bot.token_file("helper").stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.read_map()["activeAccount"], "helper")
        self.assertNotIn(BOT["token"], str(self.read_map()))

    def test_stale_map_lock_is_reclaimed(self):
        for with_pid in (False, True):
            with self.subTest(with_pid=with_pid):
                self.login.MAP_LOCK.mkdir()
                if with_pid:
                    (self.login.MAP_LOCK / "pid").write_text("999999", encoding="ascii")
                os.utime(self.login.MAP_LOCK, (1, 1))
                with patch.object(self.login.os, "kill", side_effect=ProcessLookupError):
                    with self.login.map_lock():
                        self.assertEqual((self.login.MAP_LOCK / "pid").read_text(encoding="ascii"),
                                         str(os.getpid()))
                self.assertFalse(self.login.MAP_LOCK.exists())

    def test_disconnect_failure_does_not_replace_success(self):
        self.client.disconnect.side_effect = RuntimeError("disconnect failed")
        result = self.flow.act(START)
        self.assertEqual(result["mode"], "code")
        self.assertFalse(result["error"])

    def test_rollback_on_map_write_error_and_retry(self):
        def fail_map(path, data):
            if path == self.login.MAP_FILE:
                raise OSError("simulated")
            self.api.write_json(path, data)
        self.flow.act(START)
        with patch.object(self.login, "write_json", side_effect=fail_map):
            result = self.flow.act({"action": "code", "code": "test"})
        self.assertEqual(result["mode"], "save")
        self.assertFalse(self.api.session_file("Example_Person").exists())
        self.assertFalse(self.api.api_file("Example_Person").exists())
        self.assertFalse(self.login.MAP_LOCK.exists())
        self.assertEqual(self.read_map(), self.mapping)
        self.assertEqual(self.flow.act({"action": "save"})["status"], "logged_in")
        self.client.sign_in.assert_awaited_once()

    def test_api_logout_requires_confirmation(self):
        self.api.session_file("demo").write_bytes(b"fake session")
        self.api.write_json(self.api.api_file("demo"), {"api_id": 12, "api_hash": "example-only"})
        self.client.is_user_authorized.return_value = True
        self.client.log_out.side_effect = [False, RuntimeError("example-only"), True]
        fake = SimpleNamespace(errors=SimpleNamespace(FloodWaitError=type("FloodWaitError", (Exception,), {})))
        with patch.dict(sys.modules, {"telethon": fake}), patch.object(self.api, "make_client", return_value=self.client):
            for expected in (False, False, True):
                result = asyncio.run(self.api.run_json({"action": "logout", "account": "demo"}))
                self.assertEqual(result["ok"], expected)
                self.assertEqual(result.get("logged_out", False), expected)
                self.assertNotIn("example-only", str(result))
                self.assertTrue(self.api.api_file("demo").exists())
        self.assertEqual(self.client.disconnect.await_count, 3)

    def test_local_state_shutdown_and_deadlines(self):
        handler = object.__new__(self.login.Handler)
        handler.path = "/api/shutdown"
        handler.headers = {"Host": "127.0.0.1:43110"}
        handler.server = SimpleNamespace(flow=self.flow)
        handler.reply = Mock()
        handler.do_POST()
        handler.reply.assert_called_with({}, 403)
        self.assertFalse(self.flow.cancelled.is_set())
        handler.headers["x-tg-instance"] = "test-instance"
        handler.headers["Origin"] = "https://invalid.example"
        handler.do_POST()
        self.assertFalse(self.flow.cancelled.is_set())
        del handler.headers["Origin"]
        handler.do_POST()
        self.assertTrue(self.flow.cancelled.is_set())
        self.assertTrue(self.flow.act(START)["error"])
        self.make.assert_not_called()
        self.assertEqual(self.flow.state()["url"], "https://127.0.0.1:43110")
        self.flow.last_action -= 601
        self.assertTrue(self.flow.expired())
        self.flow.completed = self.login.time.monotonic()
        self.assertFalse(self.flow.expired())
        self.flow.completed -= 31
        self.assertTrue(self.flow.expired())

    def test_mobile_login_page(self):
        html = self.login.html_page()
        self.assertNotIn("__CSS__", html)
        for item in ("apiTab", "botTab", "x-tg-instance", "one-time-code", "Telethon", "role=\"alert\""):
            self.assertIn(item, html)

    def test_mobile_login_page_and_state_require_instance_token(self):
        html = self.login.html_page("test-instance")
        self.assertIn('const TOKEN = "test-instance"', html)
        self.assertIn("'x-tg-instance':TOKEN", html)
        handler = object.__new__(self.login.Handler)
        handler.headers = {"Host": "127.0.0.1:43110"}
        handler.server = SimpleNamespace(flow=self.flow)
        handler.reply = Mock()
        handler.path = "/"
        handler.do_GET()
        handler.reply.assert_called_with({}, 403)
        handler.path = "/?token=wrong"
        handler.do_GET()
        handler.reply.assert_called_with({}, 403)
        handler.path = "/?token=test-instance"
        handler.do_GET()
        self.assertIn('const TOKEN = "test-instance"', handler.reply.call_args.args[0])
        handler.path = "/api/state"
        handler.do_GET()
        handler.reply.assert_called_with({}, 403)
        handler.headers["x-tg-instance"] = "test-instance"
        handler.do_GET()
        self.assertEqual(handler.reply.call_args.args[0]["instance"], "test-instance")


if __name__ == "__main__":
    unittest.main()
