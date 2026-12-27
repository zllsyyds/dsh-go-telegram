#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 zllsyyds
# SPDX-License-Identifier: GPL-3.0-only
"""Check the working tree and a disposable package without replacing a release."""
import json
import re
from pathlib import Path
import subprocess
import tempfile

from verify_release import ROOT, require, verify_license, verify_source


def check_docs(name, *terms):
    text = (ROOT / name).read_text()
    for term in terms:
        require(term in text, f"{name}: missing {term}")


def check_sources():
    paths = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode().split("\0")
    for path in paths:
        suffix = Path(path).suffix
        if suffix not in {".mjs", ".js", ".css", ".py", ".yml", ".yaml"} and path != "server/requirements.txt":
            continue
        fmt = {".mjs": "// {}", ".js": "// {}", ".css": "/* {} */"}.get(suffix, "# {}")
        lines = (ROOT / path).read_text().splitlines()
        start = int(lines[0].startswith("#!"))
        expected = [fmt.format("SPDX-FileCopyrightText: 2026 zllsyyds"),
                    fmt.format("SPDX-License-Identifier: GPL-3.0-only")]
        require(lines[start:start + 2] == expected, f"{path}: check SPDX header")


def main():
    pkg = json.loads((ROOT / "package.json").read_text())
    lock = json.loads((ROOT / "package-lock.json").read_text())["packages"][""]
    verify_license(pkg, (ROOT / "LICENSE").read_bytes())
    require(pkg["license"] == lock["license"] == "GPL-3.0-only", "Lockfile license mismatch")
    check_sources()
    for name in ("README.md", "README.en.md"):
        check_docs(name, "2026 zllsyyds", "(COPYRIGHT.md)", "(THIRD_PARTY_NOTICES.md)", "(LICENSE)")
    check_docs("COPYRIGHT.md", "2026 zllsyyds", "GPL-3.0-only", "1.6.1", "MIT", "1.7.0", "2026-12-27")
    check_docs("CHANGELOG.md", "1.7.0", "MIT", "GPL-3.0-only")
    check_docs("THIRD_PARTY_NOTICES.md", "Chromium", "Apache-2.0", "BSD-3-Clause", "Telethon",
               "python-qrcode", "MIT", "microsoft/playwright", "core.telegram.org")
    check_docs("server/install-deps.mjs", "playwright:'1.66.1'")
    check_docs("THIRD_PARTY_NOTICES.md", "Playwright 1.66.1")
    # Keep version bounds in one place. Each dependency still needs a reviewed source and license.
    approved = {"telethon": ("Telethon", "MIT"), "qrcode": ("qrcode", "BSD-3-Clause")}
    rows = (ROOT / "THIRD_PARTY_NOTICES.md").read_text().splitlines()
    check_docs("THIRD_PARTY_NOTICES.md", "(server/requirements.txt)", "LonamiWebs", "Lincoln Loop")
    seen = set()
    for line in (ROOT / "server/requirements.txt").read_text().splitlines():
        dep = line.partition("#")[0].strip()
        if not dep:
            continue
        match = re.fullmatch(r"([a-zA-Z0-9._-]+)>=[0-9.]+(?:,<[0-9.]+)?", dep)
        require(match, f"Review requirement format: {dep}")
        name = match[1].lower()
        require(name in approved and name not in seen, f"Review dependency: {dep}")
        seen.add(name)
        project, license_id = approved[name]
        hits = [row for row in rows if row.startswith(f"| {name} |")]
        require(len(hits) == 1 and f"(https://pypi.org/project/{project}/)" in hits[0]
                and f"[{license_id}](https://" in hits[0], f"Check attribution for {name}")
    require(seen == set(approved), "Requirements and third-party notices disagree")
    require({"LICENSE", "COPYRIGHT.md", "THIRD_PARTY_NOTICES.md"} <= set(pkg["files"]),
            "Required licensing files missing from npm files list")
    with tempfile.TemporaryDirectory() as target:
        subprocess.run(["npm", "pack", "--ignore-scripts", "--silent", "--pack-destination", target],
                       check=True, cwd=ROOT)
        [archive] = Path(target).glob("*.tgz")
        verify_source(archive, pkg)
    print("License, provenance, SPDX and npm pack checks passed")


if __name__ == "__main__":
    main()
