#!/usr/bin/env python3
"""Validate the release history locally. Never install or execute code from archives."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import tarfile
import time
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
NAME = "dsh-go-telegram"


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def verify_archive(path):
    checksum = path.with_name(path.name + ".sha256").read_text().split()
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    require(checksum == [digest, path.name], f"{path.name}: SHA-256 mismatch")
    if path.suffix == ".zip":
        with zipfile.ZipFile(path) as archive:
            pkg = json.loads(archive.read(f"{NAME}/package.json"))
    else:
        with tarfile.open(path, "r:gz") as archive:
            pkg = json.load(archive.extractfile("package/package.json"))
    require(pkg["name"] == NAME and path.stem == f'{NAME}-{pkg["version"]}',
            f"{path.name}: inconsistent package identity")
    return pkg["version"]


def verify_source(path, package):
    expected = {"package.json"}
    for pattern in package["files"]:
        expected.update(str(f.relative_to(ROOT)) for f in ROOT.glob(pattern) if f.is_file())
    with tarfile.open(path, "r:gz") as archive:
        files = [m for m in archive if not m.isdir()]
        require(len(files) == len(expected) and {m.name for m in files} ==
                {"package/" + key for key in expected}, "Unexpected tarball contents")
        for member in files:
            local = ROOT / member.name.removeprefix("package/")
            require(member.isfile() and archive.extractfile(member).read() == local.read_bytes(),
                    f"Repack required: {local.name}")


def fetch(url):
    for attempt in range(5):
        try:
            with urllib.request.urlopen(url, timeout=25) as response:
                return response.read(16 * 1024 * 1024)
        except OSError:
            if attempt == 4:
                raise
            time.sleep(10)


def verify_online(path, version):
    registry = f"https://registry.npmjs.org/{NAME}"
    github = f"https://github.com/zllsyyds/{NAME}/releases/download/v{version}"
    meta = json.loads(fetch(f"{registry}/{version}"))
    expected = path.read_bytes()
    require(meta["name"] == NAME and meta["version"] == version, "Wrong npm version")
    tarball = f"{registry}/-/{path.name}"
    require(meta["dist"]["tarball"] == tarball, "Unexpected npm tarball URL")
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(expected).digest()).decode()
    require(meta["dist"]["integrity"] == integrity, "npm integrity mismatch")
    require(fetch(tarball) == expected, "npm file mismatch")
    require(fetch(f"{github}/{path.name}") == expected, "GitHub file mismatch")
    checksum = path.with_name(path.name + ".sha256")
    require(fetch(f"{github}/{checksum.name}") == checksum.read_bytes(), "Checksum file mismatch")
    print(f"Verified identical GitHub and npm artifacts for {version}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--online", action="store_true", help="also compare public release assets")
    parser.add_argument("--source", action="store_true", help="compare current source to packed files")
    options = parser.parse_args()
    package = json.loads((ROOT/"package.json").read_text())
    version = package["version"]
    lock = json.loads((ROOT/"package-lock.json").read_text())
    for item in (package, lock, lock["packages"][""]):
        require(item["name"] == NAME and item["version"] == version, "Package/lock mismatch")
    latest = re.search(r"^## (\S+) - \d{4}-\d{2}-\d{2}", (ROOT/"CHANGELOG.md").read_text(), re.M)
    require(latest and latest[1] == version, "Missing changelog entry")
    ref = os.getenv("GITHUB_REF", "")
    if ref.startswith("refs/tags/"):
        require(ref == f"refs/tags/v{version}", "Tag mismatch")
    archives = sorted(f for f in DIST.iterdir() if f.suffix in (".zip", ".tgz"))
    require({p.name + ".sha256" for p in archives} == {p.name for p in DIST.glob("*.sha256")},
            "Missing or orphaned checksums")
    versions = {verify_archive(p) for p in archives}
    require(len(versions) == len(archives) and version in versions, "Missing or duplicate version")
    require(max(versions, key=lambda v: tuple(map(int, v.split(".")))) == version,
            "Version is older than an archived release")
    path = DIST / f"{NAME}-{version}.tgz"
    if options.source or ref.startswith("refs/tags/"):
        verify_source(path, package)
    print(f"Verified {len(archives)} archives, current version {version}")
    if options.online:
        verify_online(path, version)


if __name__ == "__main__":
    main()
