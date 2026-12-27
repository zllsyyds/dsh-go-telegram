# SPDX-FileCopyrightText: 2026 zllsyyds
# SPDX-License-Identifier: GPL-3.0-only
"""Exercise release download timing without accessing a registry."""
import io
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

# Actions executes its Python step from a temporary directory outside this repository.
source = Path(__file__).resolve().parents[1] / "scripts" / "verify_release.py"
spec = importlib.util.spec_from_file_location("verify_release", source)
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseDownload(unittest.TestCase):
    url = "https://example.invalid/archive.tgz"

    @patch.object(release.time, "sleep")
    @patch.object(release.urllib.request, "urlopen")
    def test_cached_404_expires(self, request, sleep):
        def fetch(url, timeout):
            self.assertEqual(url, self.url)
            if sum(call.args[0] for call in sleep.call_args_list) < 300:
                raise HTTPError(url, 404, "pending", {}, None)
            return io.BytesIO(b"published")

        request.side_effect = fetch
        self.assertEqual(release.fetch(self.url), b"published")

    @patch.object(release.time, "sleep")
    @patch.object(release.urllib.request, "urlopen")
    def test_no_auth_retry(self, request, sleep):
        request.side_effect = HTTPError(self.url, 403, "denied", {}, None)
        with self.assertRaises(HTTPError):
            release.fetch(self.url)
        sleep.assert_not_called()

    @patch.object(release.time, "sleep")
    @patch.object(release.urllib.request, "urlopen", side_effect=TimeoutError)
    def test_bounded_retry(self, request, sleep):
        with self.assertRaises(TimeoutError):
            release.fetch(self.url)
        self.assertLessEqual(request.call_count, 8)
        self.assertLessEqual(sum(call.args[0] for call in sleep.call_args_list), 320)
