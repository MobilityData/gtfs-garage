"""Running the gtfs-validator command-line jar on a feed.

    java -Xmx<heap> -jar gtfs-validator-<v>-cli.jar -i <feed> -o <out> -svu -p -t <n> [-c CC]

The heap is sized from the feed and the computer's memory. A run that runs out
of memory is tried once more with twice the heap, up to the cap, because a
large feed's needs are hard to guess from its zip alone.
"""

from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from gtfs_garage_core.tools.validator.java import no_window

GIB = 1024**3
MIN_HEAP = 2 * GIB
MAX_HEAP = 8 * GIB
# Of the computer's memory, the most a run may ask for.
RAM_SHARE = 0.75
OUTPUTS = ("report.json", "report.html", "system_errors.json")

# phase, detail. The validator reports no progress of its own, so a run says
# only which phase it is in: the viewer shows a clock beside "Validating".
RunProgress = Callable[[str, str], None]


class ValidationFailed(RuntimeError):
    """The validator could not produce a report."""


class ValidationCancelled(RuntimeError):
    pass


@dataclass(frozen=True)
class JarRun:
    duration_ms: int
    heap_bytes: int
    outputs: list[str]


def total_memory() -> int | None:
    """The computer's memory in bytes, where it can be read without a dependency."""
    try:
        if sys.platform == "win32":
            import ctypes

            class Status(ctypes.Structure):
                _fields_ = [
                    ("length", ctypes.c_ulong),
                    ("load", ctypes.c_ulong),
                    ("total", ctypes.c_ulonglong),
                    ("available", ctypes.c_ulonglong),
                    ("total_page", ctypes.c_ulonglong),
                    ("available_page", ctypes.c_ulonglong),
                    ("total_virtual", ctypes.c_ulonglong),
                    ("available_virtual", ctypes.c_ulonglong),
                    ("available_extended", ctypes.c_ulonglong),
                ]

            status = Status()
            status.length = ctypes.sizeof(Status)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status))  # type: ignore[attr-defined]
            return int(status.total)
        return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
    except (AttributeError, ValueError, OSError):
        return None


def input_bytes(feed: Path) -> int:
    if feed.is_file():
        return feed.stat().st_size
    return sum(path.stat().st_size for path in feed.rglob("*") if path.is_file())


def heap_for(feed_bytes: int, memory: int | None) -> tuple[int, int]:
    """The heap to start with, and the most a retry may use."""
    cap = MAX_HEAP if memory is None else max(MIN_HEAP, min(MAX_HEAP, int(memory * RAM_SHARE)))
    # A zip opens to several times its size, and the validator holds every table.
    wanted = MIN_HEAP + 20 * feed_bytes
    return min(cap, max(MIN_HEAP, wanted)), cap


def threads() -> int:
    return max(1, min(8, (os.cpu_count() or 2) - 1))


def command(java: Path, jar: Path, feed: Path, out: Path, heap: int, country: str | None) -> list[str]:
    args = [
        str(java),
        f"-Xmx{max(1, heap // (1024 * 1024))}m",
        "-jar",
        str(jar),
        "-i",
        str(feed),
        "-o",
        str(out),
        "-svu",
        "-p",
        "-t",
        str(threads()),
    ]
    if country:
        args += ["-c", country.lower()]
    return args


def _out_of_memory(text: str) -> bool:
    return "OutOfMemoryError" in text or "Java heap space" in text


def run_validator(
    java: Path,
    jar: Path,
    feed: Path,
    out: Path,
    country: str | None = None,
    progress: RunProgress | None = None,
    cancelled: Callable[[], bool] | None = None,
) -> JarRun:
    """Validate `feed` (a zip or a folder) into `out`. Raises `ValidationFailed` or `ValidationCancelled`."""
    if not feed.exists():
        raise ValidationFailed(f"The feed's files are not on disk any more: {feed}")
    report = progress or (lambda *_: None)
    heap, cap = heap_for(input_bytes(feed), total_memory())
    started = time.perf_counter()
    while True:
        output = _run_once(command(java, jar, feed, out, heap, country), report, cancelled)
        if (out / "report.json").is_file() and output.returncode == 0:
            break
        if _out_of_memory(output.text) and heap < cap:
            heap = min(cap, heap * 2)
            continue
        if _out_of_memory(output.text):
            raise ValidationFailed(
                f"The validator ran out of memory with {heap // GIB} GB. The feed may be too large for this computer."
            )
        last = [line for line in output.text.splitlines() if line.strip()][-3:]
        detail = f": {' '.join(last)}" if last else ""
        raise ValidationFailed(f"The validator stopped with exit code {output.returncode}{detail}")
    report("saving", "")
    return JarRun(
        duration_ms=int((time.perf_counter() - started) * 1000),
        heap_bytes=heap,
        outputs=[name for name in OUTPUTS if (out / name).is_file()],
    )


@dataclass
class _Output:
    returncode: int
    text: str


def _run_once(args: list[str], report: RunProgress, cancelled: Callable[[], bool] | None) -> _Output:
    report("validating", "")
    process = subprocess.Popen(
        args,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors="replace",
        creationflags=no_window(),
    )
    lines: list[str] = []

    def read() -> None:
        assert process.stdout is not None
        for line in process.stdout:
            lines.append(line)
            if len(lines) > 2000:
                del lines[:1000]

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    while process.poll() is None:
        if cancelled and cancelled():
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            reader.join(timeout=2)
            raise ValidationCancelled("The validation was cancelled.")
        time.sleep(0.25)
    reader.join(timeout=5)
    return _Output(process.returncode, "".join(lines))
