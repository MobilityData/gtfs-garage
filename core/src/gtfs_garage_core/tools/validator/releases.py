"""What the latest gtfs-validator and Java runtime are, and where to get them.

No version is pinned: Garage takes the validator's latest release and the
latest long-term-support Temurin runtime when the user agrees to download, and
asks again before an upgrade. Both publishers give a SHA-256 for every file,
which `download.fetch_verified` checks.
"""

from __future__ import annotations

import json
import platform
import re
import sys
import time
import urllib.error
import urllib.request
from dataclasses import asdict, dataclass
from pathlib import Path

from gtfs_garage_core.tools.download import USER_AGENT

VALIDATOR_LATEST = "https://api.github.com/repos/MobilityData/gtfs-validator/releases/latest"
ADOPTIUM = "https://api.adoptium.net/v3"
TIMEOUT_SECONDS = 20
# Asked at most this often; an answer older than this is asked again.
CHECK_EVERY_SECONDS = 24 * 60 * 60

_CLI_JAR = re.compile(r"^gtfs-validator-(?P<version>[\w.\-]+)-cli\.jar$")


class ReleaseError(RuntimeError):
    """The publisher could not be asked, or answered with nothing usable."""


@dataclass(frozen=True)
class Asset:
    """One file to download: what it is, where it is, its size and its SHA-256."""

    name: str
    version: str
    url: str
    bytes: int
    sha256: str


def _get_json(url: str) -> object:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as exc:
        raise ReleaseError(f"{url} returned {exc.code} {exc.reason}.") from exc
    except (urllib.error.URLError, OSError, ValueError) as exc:
        raise ReleaseError(f"Could not reach {url}: {exc}") from exc


def validator_from_release(release: dict) -> Asset:
    """The command-line jar of a GitHub release, as the releases API describes it."""
    for asset in release.get("assets") or []:
        match = _CLI_JAR.match(asset.get("name") or "")
        digest = asset.get("digest") or ""
        if match and digest.startswith("sha256:"):
            return Asset(
                name=asset["name"],
                version=match["version"],
                url=asset["browser_download_url"],
                bytes=int(asset.get("size") or 0),
                sha256=digest.removeprefix("sha256:"),
            )
    raise ReleaseError("The latest gtfs-validator release has no command-line jar with a published SHA-256.")


def latest_validator() -> Asset:
    release = _get_json(VALIDATOR_LATEST)
    if not isinstance(release, dict):
        raise ReleaseError("GitHub answered with something other than a release.")
    return validator_from_release(release)


def adoptium_platform(system: str | None = None, machine: str | None = None) -> tuple[str, str] | None:
    """Adoptium's names for this OS and architecture, or None where it has no runtime for it."""
    system = system or sys.platform
    machine = (machine or platform.machine()).lower()
    os_name = {"darwin": "mac", "win32": "windows", "linux": "linux"}.get(system)
    arch = {"arm64": "aarch64", "aarch64": "aarch64", "x86_64": "x64", "amd64": "x64"}.get(machine)
    if os_name is None or arch is None:
        return None
    return os_name, arch


def runtime_from_assets(assets: list) -> Asset:
    """The runtime package from Adoptium's `assets/latest` answer."""
    for entry in assets:
        package = (entry.get("binary") or {}).get("package") or {}
        if package.get("link") and package.get("checksum"):
            # The major version is what a reader needs: "Java 25".
            version = (entry.get("version") or {}).get("major") or entry.get("release_name") or "unknown"
            return Asset(
                name=package.get("name") or Path(package["link"]).name,
                version=str(version),
                url=package["link"],
                bytes=int(package.get("size") or 0),
                sha256=package["checksum"],
            )
    raise ReleaseError("Adoptium listed no Java runtime with a published SHA-256 for this computer.")


def latest_runtime() -> Asset:
    where = adoptium_platform()
    if where is None:
        raise ReleaseError(
            f"No Java runtime is published for {sys.platform} on {platform.machine()}; install Java 17 or later."
        )
    os_name, arch = where
    available = _get_json(f"{ADOPTIUM}/info/available_releases")
    lts = available.get("most_recent_lts") if isinstance(available, dict) else None
    if not isinstance(lts, int):
        raise ReleaseError("Adoptium did not say which Java version is the latest long-term release.")
    assets = _get_json(
        f"{ADOPTIUM}/assets/latest/{lts}/hotspot?architecture={arch}&image_type=jre&os={os_name}&vendor=eclipse"
    )
    if not isinstance(assets, list):
        raise ReleaseError("Adoptium answered with something other than a list of runtimes.")
    return runtime_from_assets(assets)


class ReleaseCache:
    """The last answer about the latest validator, kept for a day in `path`."""

    def __init__(self, path: Path) -> None:
        self.path = path

    def latest_validator(self, refresh: bool = False) -> Asset:
        if not refresh:
            try:
                saved = json.loads(self.path.read_text(encoding="utf-8"))
                if time.time() - saved["checked"] < CHECK_EVERY_SECONDS:
                    return Asset(**saved["validator"])
            except (OSError, ValueError, KeyError, TypeError):
                pass
        asset = latest_validator()
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(json.dumps({"checked": time.time(), "validator": asdict(asset)}), encoding="utf-8")
        except OSError:
            pass
        return asset
