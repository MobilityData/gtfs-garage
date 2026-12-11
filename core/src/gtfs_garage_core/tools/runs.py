"""Where a tool's runs over a feed are kept.

Each run is a folder in the feed's workspace slot, holding what the tool wrote
and a `manifest.json` that describes the run:

    <slot>/tool-runs/<tool>/<run_id>/manifest.json
                                    /report.json, report.html, ...

The manifest follows gtfs-validator-api's (status, validator version, duration,
peak memory) with Garage's own fields beside it (tool, backend, input), so a
run made through an API can be stored and read the same way.
"""

from __future__ import annotations

import json
import re
import shutil
import uuid
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path

RUNS = "tool-runs"
MANIFEST = "manifest.json"
_SAFE = re.compile(r"^[A-Za-z0-9_.\-]+$")


@dataclass
class RunManifest:
    id: str
    tool: str
    backend: str
    status: str  # running | success | error
    started_at: str
    version: str = ""
    duration_ms: int = 0
    peak_memory_mb: int | None = None
    error: str | None = None
    # What was run over: a file or folder name and its SHA-256 where known.
    input: dict = field(default_factory=dict)
    options: dict = field(default_factory=dict)
    artifacts: list[str] = field(default_factory=list)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class RunStore:
    """The runs of one tool over one feed slot."""

    def __init__(self, slot_dir: Path, tool: str) -> None:
        if not _SAFE.match(tool):
            raise ValueError(f"Not a tool name: {tool!r}")
        self.tool = tool
        self.root = slot_dir / RUNS / tool

    def create(
        self, backend: str, version: str = "", options: dict | None = None, input: dict | None = None
    ) -> tuple[RunManifest, Path]:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S")
        run_id = f"{stamp}-{uuid.uuid4().hex[:6]}"
        folder = self.root / run_id
        folder.mkdir(parents=True)
        manifest = RunManifest(
            id=run_id,
            tool=self.tool,
            backend=backend,
            status="running",
            started_at=now_iso(),
            version=version,
            options=options or {},
            input=input or {},
        )
        self.save(manifest)
        return manifest, folder

    def save(self, manifest: RunManifest) -> None:
        folder = self.root / manifest.id
        partial = folder / (MANIFEST + ".part")
        partial.write_text(json.dumps(asdict(manifest), indent=2), encoding="utf-8")
        partial.replace(folder / MANIFEST)

    def folder(self, run_id: str) -> Path | None:
        if not _SAFE.match(run_id):
            return None
        folder = self.root / run_id
        return folder if (folder / MANIFEST).is_file() else None

    def get(self, run_id: str) -> RunManifest | None:
        folder = self.folder(run_id)
        if folder is None:
            return None
        try:
            return RunManifest(**json.loads((folder / MANIFEST).read_text(encoding="utf-8")))
        except (OSError, ValueError, TypeError):
            return None

    def list(self) -> list[RunManifest]:
        """Every readable run, newest first."""
        if not self.root.is_dir():
            return []
        runs = [run for run in (self.get(folder.name) for folder in self.root.iterdir()) if run is not None]
        return sorted(runs, key=lambda run: run.id, reverse=True)

    def artifact(self, run_id: str, name: str) -> Path | None:
        """A file a run wrote, by name; never a path outside the run's folder."""
        folder = self.folder(run_id)
        if folder is None or not _SAFE.match(name) or name == MANIFEST:
            return None
        path = folder / name
        return path if path.is_file() else None

    def remove(self, run_id: str) -> None:
        folder = self.folder(run_id)
        if folder is not None:
            shutil.rmtree(folder, ignore_errors=True)
