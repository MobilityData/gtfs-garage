#
#   MobilityData 2026
#
#  Licensed under the Apache License, Version 2.0 (the "License");
#  you may not use this file except in compliance with the License.
#   You may obtain a copy of the License at
#
#        http://www.apache.org/licenses/LICENSE-2.0
#
#  Unless required by applicable law or agreed to in writing, software
#  distributed under the License is distributed on an "AS IS" BASIS,
#  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
#  See the License for the specific language governing permissions and
#  limitations under the License.
#
"""Finding, downloading and checking a newer desktop release.

Framework-free so it can be tested without a window: the desktop app asks the
user, and only then calls `download`.
"""

from __future__ import annotations

import hashlib
import json
import platform
import sys
import urllib.request
from dataclasses import dataclass
from pathlib import Path

REPOSITORY = "MobilityData/gtfs-garage"
LATEST_RELEASE_URL = f"https://api.github.com/repos/{REPOSITORY}/releases/latest"
CHECKSUMS_NAME = "SHA256SUMS"
TIMEOUT_S = 30


class UpdateError(Exception):
    """The update could not be found, fetched or trusted. The message is for the user."""


@dataclass(frozen=True)
class Update:
    version: str
    notes: str
    page_url: str
    asset_name: str
    asset_url: str
    checksums_url: str


def parse_version(text: str) -> tuple[int, ...]:
    """'v0.11.0' -> (0, 11, 0). Anything after a pre-release marker is ignored,
    which is enough for the plain X.Y.Z versions this project releases."""
    core = text.strip().lstrip("v").split("-")[0].split("+")[0]
    try:
        return tuple(int(part) for part in core.split("."))
    except ValueError as exc:
        raise UpdateError(f"Unrecognised version {text!r}") from exc


def asset_suffix(system: str | None = None, machine: str | None = None) -> str:
    """The end of the release file name built for this computer."""
    system = system or sys.platform
    machine = (machine or platform.machine()).lower()
    arch = "arm64" if machine in ("arm64", "aarch64") else "x64"
    if system == "darwin":
        return f"macos-{arch}.dmg"
    if system.startswith("win"):
        return f"windows-{arch}.zip"
    return f"linux-{arch}.tar.gz"


def find_update(current: str, release: dict, suffix: str | None = None) -> Update | None:
    """The newer release in `release` (GitHub's JSON), or None if `current` is
    already the latest."""
    tag = release.get("tag_name") or ""
    if parse_version(tag) <= parse_version(current):
        return None
    suffix = suffix or asset_suffix()
    assets = {asset["name"]: asset["browser_download_url"] for asset in release.get("assets", [])}
    app = next((name for name in assets if name.endswith(suffix)), None)
    if app is None:
        raise UpdateError(f"Version {tag.lstrip('v')} has no download for this computer ({suffix}).")
    if CHECKSUMS_NAME not in assets:
        raise UpdateError(f"Version {tag.lstrip('v')} has no {CHECKSUMS_NAME}, so its download cannot be checked.")
    return Update(
        version=tag.lstrip("v"),
        notes=release.get("body") or "",
        page_url=release.get("html_url") or f"https://github.com/{REPOSITORY}/releases",
        asset_name=app,
        asset_url=assets[app],
        checksums_url=assets[CHECKSUMS_NAME],
    )


def _get(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "gtfs-garage-desktop"})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_S) as response:
            return response.read()
    except OSError as exc:
        raise UpdateError(f"Could not reach GitHub: {exc}") from exc


def check(current: str) -> Update | None:
    """Ask GitHub for the latest release and compare it with `current`."""
    return find_update(current, json.loads(_get(LATEST_RELEASE_URL)))


def expected_digest(checksums: str, name: str) -> str:
    """The SHA-256 that `sha256sum` wrote for `name`."""
    for line in checksums.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1].lstrip("*") == name:
            return parts[0].lower()
    raise UpdateError(f"{CHECKSUMS_NAME} does not list {name}, so it cannot be checked.")


def download(update: Update, folder: Path) -> Path:
    """Fetch the release file into `folder` and keep it only if its checksum matches."""
    digest = expected_digest(_get(update.checksums_url).decode("utf-8"), update.asset_name)
    data = _get(update.asset_url)
    if hashlib.sha256(data).hexdigest() != digest:
        raise UpdateError(f"{update.asset_name} did not match its checksum and was discarded. Try again later.")
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / update.asset_name
    target.write_bytes(data)
    return target
