#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 zllsyyds
# SPDX-License-Identifier: GPL-3.0-only
"""Shared account locking and private upload snapshots for Telegram helpers."""

import hashlib
import hmac
import os
import shutil
import stat
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

CONFIG_DIR = Path(os.environ.get("DSH_TG_BASE") or "/root/.config/ksu-adb-control")


LOCK_STALE_AFTER = 1.0


class AccountMapBusy(Exception):
    pass


def _pid_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except (OSError, OverflowError):
        return True
    return True


def _lock_pid(lock):
    try:
        return int((lock / "pid").read_text(encoding="ascii").strip())
    except (OSError, ValueError):
        return 0


def _reclaim_stale_lock(lock):
    try:
        stat = lock.stat()
        if time.time() - stat.st_mtime <= LOCK_STALE_AFTER:
            return False
        pid = _lock_pid(lock)
        if pid > 0 and _pid_alive(pid):
            return False
        # Re-check before removal: another process may have replaced the lock.
        again = lock.stat()
        if not os.path.samestat(stat, again) or again.st_mtime_ns != stat.st_mtime_ns or _lock_pid(lock) != pid:
            return False
        (lock / "pid").unlink(missing_ok=True)
        lock.rmdir()
        return True
    except FileNotFoundError:
        return True
    except OSError:
        return False


@contextmanager
def account_map_lock(lock, timeout=2.0):
    """Use the same lock as Node.js account changes, including bot removal."""
    deadline = time.monotonic() + timeout
    while True:
        try:
            lock.mkdir(mode=0o700)
        except FileExistsError:
            if _reclaim_stale_lock(lock):
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AccountMapBusy from None
            time.sleep(min(0.05, remaining))
            continue
        pid_file = lock / "pid"
        try:
            fd = os.open(pid_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w", encoding="ascii") as stream:
                stream.write(str(os.getpid()))
                stream.flush()
                os.fsync(stream.fileno())
        except Exception:
            try:
                pid_file.unlink(missing_ok=True)
            except OSError:
                pass
            try:
                lock.rmdir()
            except OSError:
                pass
            raise
        break
    try:
        yield
    finally:
        try:
            (lock / "pid").unlink(missing_ok=True)
        except OSError:
            pass
        try:
            lock.rmdir()
        except OSError:
            pass


class UploadFileError(Exception):
    """A safe, user-facing upload validation or snapshot error."""


class FileNotAllowedError(UploadFileError):
    def __init__(self):
        super().__init__("文件不在允许的上传目录")


def allowed_roots():
    roots = [
        Path("/sdcard/Download/DSH-Go"),
        CONFIG_DIR / "tg-uploads",
        CONFIG_DIR / "tg-downloads",
    ]
    roots.extend(Path(item) for item in os.environ.get("DSH_TG_UPLOAD_DIRS", "").split(os.pathsep) if item)
    resolved = []
    for root in roots:
        try:
            root = root.expanduser().resolve()
        except (OSError, RuntimeError):
            continue
        if root not in resolved:
            resolved.append(root)
    return resolved


def cleanup_snapshot(tmpdir):
    if tmpdir is not None:
        shutil.rmtree(tmpdir, ignore_errors=True)


def snapshot_file(path, expected_sha256=None):
    """Copy an allowed regular file into a private directory and hash the copy."""
    try:
        source_path = Path(path).expanduser().resolve()
    except (TypeError, ValueError, OSError, RuntimeError) as exc:
        raise UploadFileError("文件路径无效") from exc
    if not any(source_path.is_relative_to(root) for root in allowed_roots()):
        raise FileNotAllowedError()

    tmpdir = None
    source_fd = None
    try:
        flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
        try:
            source_fd = os.open(source_path, flags)
        except FileNotFoundError as exc:
            raise UploadFileError("文件不存在") from exc
        except OSError as exc:
            raise UploadFileError("文件无法读取") from exc
        if not stat.S_ISREG(os.fstat(source_fd).st_mode):
            raise UploadFileError("文件不是可发送的普通文件")
        source = os.fdopen(source_fd, "rb")
        source_fd = None
        with source:
            tmp_root = CONFIG_DIR / "tg-upload-tmp"
            tmp_root.mkdir(mode=0o700, parents=True, exist_ok=True)
            tmp_root.chmod(0o700)
            tmpdir = Path(tempfile.mkdtemp(prefix=".upload-", dir=tmp_root))
            tmpdir.chmod(0o700)
            snapshot_path = tmpdir / source_path.name
            target_fd = os.open(
                snapshot_path,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                0o600,
            )
            digest = hashlib.sha256()
            with os.fdopen(target_fd, "wb") as target:
                while True:
                    chunk = source.read(1024 * 1024)
                    if not chunk:
                        break
                    digest.update(chunk)
                    target.write(chunk)
                target.flush()
                os.fsync(target.fileno())
            snapshot_path.chmod(0o600)

        sha256 = digest.hexdigest()
        expected = str(expected_sha256 or "").strip().lower()
        if expected and not hmac.compare_digest(sha256, expected):
            raise UploadFileError("文件 SHA-256 校验不匹配")
        return snapshot_path, tmpdir, sha256
    except UploadFileError:
        cleanup_snapshot(tmpdir)
        raise
    except (OSError, ValueError, RuntimeError) as exc:
        cleanup_snapshot(tmpdir)
        raise UploadFileError("文件读取或快照失败") from exc
    finally:
        if source_fd is not None:
            try:
                os.close(source_fd)
            except OSError:
                pass
