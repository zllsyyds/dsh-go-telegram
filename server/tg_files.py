#!/usr/bin/env python3
"""Validate and snapshot Telegram upload files without following final symlinks."""

import hashlib
import hmac
import os
import shutil
import stat
import tempfile
from pathlib import Path

CONFIG_DIR = Path(os.environ.get("DSH_TG_BASE") or "/root/.config/ksu-adb-control")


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
