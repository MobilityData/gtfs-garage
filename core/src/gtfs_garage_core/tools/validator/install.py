"""The validator Garage downloaded, and the Java runtime it runs on.

Kept under one folder, `<cache>/validator/`:

    state.json             which jar and runtime are in use
    jars/<name>.jar        the gtfs-validator command-line jar
    runtime/<version>/     a Temurin runtime, only when the computer has no Java 17+
    releases.json          the last answer about the latest release, kept a day

Nothing is downloaded until `install` is called, and the server calls it only
after the user agreed to the size `needed` described. An upgrade keeps the old
jar until the new one has been verified and recorded.
"""

from __future__ import annotations

import json
import shutil
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from gtfs_garage_core.tools.download import Cancelled, extract_archive, fetch_verified
from gtfs_garage_core.tools.validator import java as java_finder
from gtfs_garage_core.tools.validator.releases import Asset, ReleaseCache, ReleaseError, latest_runtime

STATE = "state.json"

# phase, done, total, detail
InstallProgress = Callable[[str, int, int, str], None]


@dataclass(frozen=True)
class Installed:
    version: str
    jar: Path
    java: Path
    # "downloaded" or "system": whether Garage fetched the runtime or found one.
    java_source: str


@dataclass(frozen=True)
class Needed:
    """What validating needs that is not here yet."""

    validator: Asset
    runtime: Asset | None

    @property
    def bytes(self) -> int:
        return self.validator.bytes + (self.runtime.bytes if self.runtime else 0)

    @property
    def what(self) -> str:
        if self.runtime:
            return f"gtfs-validator {self.validator.version} and a Java {self.runtime.version} runtime"
        return f"gtfs-validator {self.validator.version}"


class ValidatorInstall:
    def __init__(
        self,
        root: Path,
        find_system_java: Callable[[], Path | None] = java_finder.find_system,
        releases: ReleaseCache | None = None,
        runtime_release: Callable[[], Asset] = latest_runtime,
    ) -> None:
        self.root = root
        self._find_system_java = find_system_java
        self.releases = releases or ReleaseCache(root / "releases.json")
        self._runtime_release = runtime_release

    # ------------------------------------------------------------------ state

    def _state(self) -> dict:
        try:
            state = json.loads((self.root / STATE).read_text(encoding="utf-8"))
            return state if isinstance(state, dict) else {}
        except (OSError, ValueError):
            return {}

    def _write_state(self, state: dict) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        partial = self.root / (STATE + ".part")
        partial.write_text(json.dumps(state, indent=2), encoding="utf-8")
        partial.replace(self.root / STATE)

    def _downloaded_java(self, state: dict) -> Path | None:
        runtime = state.get("runtime")
        return java_finder.find_in(self.root / runtime) if runtime else None

    def java(self) -> tuple[Path, str] | None:
        """The runtime to use: the one Garage downloaded, else a system Java 17+."""
        downloaded = self._downloaded_java(self._state())
        if downloaded:
            return downloaded, "downloaded"
        system = self._find_system_java()
        return (system, "system") if system else None

    def installed(self) -> Installed | None:
        """The validator ready to run, or None when something must be downloaded first."""
        state = self._state()
        jar = self.root / state["jar"] if state.get("jar") else None
        java = self.java()
        if jar is None or not jar.is_file() or java is None:
            return None
        return Installed(version=state.get("version", "unknown"), jar=jar, java=java[0], java_source=java[1])

    # -------------------------------------------------------------- planning

    def needed(self) -> Needed:
        """What `install` would download now. Asks the publishers; raises `ReleaseError` offline."""
        validator = self.releases.latest_validator()
        runtime = None if self.java() else self._runtime_release()
        return Needed(validator=validator, runtime=runtime)

    def upgrade_available(self) -> Asset | None:
        """A newer validator than the installed one, or None. Quiet when offline."""
        installed = self.installed()
        if installed is None:
            return None
        try:
            latest = self.releases.latest_validator()
        except ReleaseError:
            return None
        return latest if latest.version != installed.version else None

    # ------------------------------------------------------------- installing

    def install(self, progress: InstallProgress | None = None, cancelled: Cancelled | None = None) -> Installed:
        """Download, verify and record the latest validator, and a runtime if there is no Java."""
        needed = self.needed()
        total = needed.bytes
        report = progress or (lambda *_: None)
        downloads = self.root / "downloads"
        state = self._state()
        old_jar = state.get("jar")
        try:
            done_before = 0
            if needed.runtime:
                runtime = needed.runtime
                archive = fetch_verified(
                    runtime.url,
                    runtime.sha256,
                    downloads / runtime.name,
                    lambda done, _: report("downloading", done_before + done, total, f"Java {runtime.version}"),
                    cancelled,
                )
                done_before += runtime.bytes
                folder = f"runtime/{runtime.version}"
                extract_archive(archive, self.root / folder)
                archive.unlink(missing_ok=True)
                if java_finder.find_in(self.root / folder) is None:
                    raise ReleaseError("The downloaded Java runtime has no java program in it.")
                state["runtime"] = folder

            validator = needed.validator
            fetch_verified(
                validator.url,
                validator.sha256,
                self.root / "jars" / validator.name,
                lambda done, _: report("downloading", done_before + done, total, f"gtfs-validator {validator.version}"),
                cancelled,
            )
            state["jar"] = f"jars/{validator.name}"
            state["version"] = validator.version
            self._write_state(state)
        finally:
            shutil.rmtree(downloads, ignore_errors=True)

        # Only now that the new one is recorded does the old jar go.
        if old_jar and old_jar != state["jar"]:
            (self.root / old_jar).unlink(missing_ok=True)
        installed = self.installed()
        if installed is None:  # pragma: no cover - a runtime found a moment ago vanished
            raise ReleaseError("The validator was downloaded but no Java runtime is available to run it.")
        return installed

    def remove(self) -> None:
        """Delete everything Garage downloaded for the validator."""
        shutil.rmtree(self.root, ignore_errors=True)
