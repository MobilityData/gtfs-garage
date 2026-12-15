"""Finding a Java runtime that can run gtfs-validator: 17 or later."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

MIN_MAJOR = 17

MACOS_JAVA_STUB = Path("/usr/bin/java")

_VERSION = re.compile(r'version "(?P<version>[^"]+)"')


def java_name() -> str:
    return "java.exe" if sys.platform == "win32" else "java"


def no_window() -> int:
    """`creationflags` that keep a console window from flashing up on Windows."""
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0


def major_version(output: str) -> int | None:
    """The major version from `java -version` output: 1.8.0_402 is 8, 17.0.7 is 17."""
    match = _VERSION.search(output)
    if not match:
        return None
    parts = re.split(r"[.+_\-]", match["version"])
    try:
        first = int(parts[0])
        return int(parts[1]) if first == 1 and len(parts) > 1 else first
    except ValueError:
        return None


def version_of(java: Path) -> int | None:
    try:
        result = subprocess.run(
            [str(java), "-version"], capture_output=True, text=True, timeout=20, creationflags=no_window()
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return major_version(result.stderr + result.stdout)


def macos_java_home() -> Path | None:
    """The `java` of the JDK macOS would pick, asked without starting it, so no
    dialog appears when there is none."""
    try:
        result = subprocess.run(["/usr/libexec/java_home"], capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError):
        return None
    home = result.stdout.strip()
    return Path(home) / "bin" / "java" if result.returncode == 0 and home else None


def find_system(min_major: int = MIN_MAJOR) -> Path | None:
    """A Java on this computer, from JAVA_HOME and then PATH, that is new enough."""
    candidates: list[Path] = []
    home = os.environ.get("JAVA_HOME")
    if home:
        candidates.append(Path(home) / "bin" / java_name())
    found = shutil.which("java")
    if found and sys.platform == "darwin" and Path(found) == MACOS_JAVA_STUB:
        # Running the stub with no JDK installed pops up macOS's "install Java"
        # dialog, and the viewer asks for a Java every time a dataset opens.
        found = str(macos_java_home() or "")
    if found:
        candidates.append(Path(found))
    for java in candidates:
        if java.is_file():
            major = version_of(java)
            if major is not None and major >= min_major:
                return java
    return None


def find_in(root: Path) -> Path | None:
    """The `java` inside an unpacked runtime: `bin/java`, or `Contents/Home/bin/java` on macOS."""
    if not root.is_dir():
        return None
    for java in sorted(root.rglob(java_name())):
        if java.parent.name == "bin" and java.is_file():
            return java
    return None
