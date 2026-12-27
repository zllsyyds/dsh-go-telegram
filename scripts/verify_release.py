#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 zllsyyds
# SPDX-License-Identifier: GPL-3.0-only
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
import urllib.error
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
NAME = "dsh-go-telegram"


def require(ok, message):
    if not ok:
        raise SystemExit(message)


# Reviewed copies from the last MIT release and the first GPL release.
LICENSE_SHA256 = {
    "MIT": "cffa6e1b746067486454b20020825e921d4d85227db4633acccc30330f634b5e",
    "GPL-3.0-only": "3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986",
}


def verify_license(pkg, body):
    version = pkg["version"]
    expected = "MIT" if tuple(map(int, version.split("."))) < (1, 7, 0) else "GPL-3.0-only"
    require(pkg.get("license") == expected, f"{version}: expected {expected}")
    require(hashlib.sha256(body).hexdigest() == LICENSE_SHA256[expected],
            f"{version}: invalid {expected} license text")


def verify_archive(path):
    checksum = path.with_name(path.name + ".sha256").read_text().split()
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    require(checksum == [digest, path.name], f"{path.name}: SHA-256 mismatch")
    if path.suffix == ".zip":
        with zipfile.ZipFile(path) as archive:
            for name in ("package.json", "LICENSE"):
                require(archive.namelist().count(f"{NAME}/{name}") == 1, f"{path}: invalid {name}")
            pkg = json.loads(archive.read(f"{NAME}/package.json"))
            verify_license(pkg, archive.read(f"{NAME}/LICENSE"))
    else:
        with tarfile.open(path, "r:gz") as archive:
            for name in ("package/package.json", "package/LICENSE"):
                require(archive.getnames().count(name) == 1 and archive.getmember(name).isfile(),
                        f"{path}: invalid {name}")
            pkg = json.load(archive.extractfile("package/package.json"))
            verify_license(pkg, archive.extractfile("package/LICENSE").read())
            if tuple(map(int, pkg["version"].split("."))) > (1, 7, 2):
                for name in ("package/COPYRIGHT.md", "package/THIRD_PARTY_NOTICES.md"):
                    require(archive.getnames().count(name) == 1 and archive.getmember(name).isfile()
                            and archive.getmember(name).size > 0, f"{path}: invalid {name}")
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
    # A registry edge can cache a 404 for 300 seconds while npm processes a publish.
    # Keep verifying the exact public URL. Never accept a different file or retry a mismatch.
    delays = (10, 20, 40, 60, 60, 60, 60)
    for attempt in range(len(delays) + 1):
        try:
            with urllib.request.urlopen(url, timeout=25) as response:
                return response.read(16 * 1024 * 1024)
        except OSError as exc:
            if isinstance(exc, urllib.error.HTTPError):
                exc.close()
                if exc.code not in (404, 408, 429) and not 500 <= exc.code < 600:
                    raise
            if attempt == len(delays):
                raise
            print(f"Download pending for {url}, retrying in {delays[attempt]}s", flush=True)
            time.sleep(delays[attempt])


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
    # A deleted tarball and its deleted sidecar must not silently shrink the audit.
    baseline = (ROOT / "docs/license-history.sha256").read_text().splitlines()
    checksums = {(p.name, p.read_text().strip()) for p in DIST.glob("*.sha256")}
    require(len(set(baseline)) == 34, "Expected the 34 releases reviewed through 1.7.2")
    for line in baseline:
        _, filename = line.split()
        require((filename + ".sha256", line) in checksums, f"Historical archive changed: {filename}")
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
