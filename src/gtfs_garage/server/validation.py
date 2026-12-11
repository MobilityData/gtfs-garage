"""Validating the open feed with gtfs-validator, as background jobs.

A download or a run takes seconds to minutes, so each is a job in a worker
thread that the viewer polls, the way it polls a feed load. One job runs at a
time: two validators side by side would each get half the memory, and a
download racing a run could swap the jar under it.

Nothing is downloaded until the viewer asks for `install`, which it does only
after the reader agreed to the size `status` gave.
"""

from __future__ import annotations

import hashlib
import threading
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from gtfs_garage.server.state import FeedRegistry, NoFeedLoadedError
from gtfs_garage_core.feed import GtfsLoadError
from gtfs_garage_core.tools.download import DownloadCancelled, DownloadError
from gtfs_garage_core.tools.runs import RunManifest, RunStore
from gtfs_garage_core.tools.validator.install import ValidatorInstall
from gtfs_garage_core.tools.validator.jar import ValidationCancelled, ValidationFailed, run_validator
from gtfs_garage_core.tools.validator.releases import ReleaseError

TOOL = "validator"
BACKEND = "jar"
# Finished jobs kept for the viewer to read; older ones are forgotten.
KEEP_JOBS = 20


class ValidationBusy(RuntimeError):
    """Another download or run is under way."""


class ValidationUnavailable(RuntimeError):
    """The open feed cannot be validated now; the message says why."""


@dataclass
class Job:
    id: str
    kind: str  # install | run
    state: str = "running"  # running | done | failed | cancelled
    phase: str = "queued"
    done: int = 0
    total: int = 0
    detail: str = ""
    error: str | None = None
    run_id: str | None = None
    # The slot a run writes into, and its runs: the feed shown may change meanwhile.
    slot_id: str | None = None
    store: RunStore | None = None
    thread: threading.Thread | None = None
    cancel: threading.Event = field(default_factory=threading.Event)

    def payload(self, run: RunManifest | None = None) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "state": self.state,
            "progress": {"phase": self.phase, "done": self.done, "total": self.total, "detail": self.detail},
            "error": self.error,
            "run": run_payload(run) if run else None,
        }


def run_payload(run: RunManifest) -> dict[str, Any]:
    return {
        "id": run.id,
        "validator_version": run.version,
        "backend": run.backend,
        "status": "success" if run.status == "success" else "error",
        "started_at": run.started_at,
        "duration_ms": run.duration_ms,
        "error": run.error,
        "artifacts": run.artifacts,
    }


def _sha256(path: Path) -> str | None:
    if not path.is_file():
        return None
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


class ValidationService:
    def __init__(self, registry: FeedRegistry, install: ValidatorInstall) -> None:
        self.registry = registry
        self.install = install
        self._lock = threading.Lock()
        self._jobs: dict[str, Job] = {}
        self._active: Job | None = None
        # The slot a run is writing into is not deleted under it.
        registry.busy_slots = self.busy_slots

    # ------------------------------------------------------------------ status

    def status(self) -> dict[str, Any]:
        """What `ValidationPort.status` answers for the open feed."""
        if not self.registry.is_loaded:
            return {"state": "not-available", "reason": "No feed is open."}
        installed = self.install.installed()
        if installed is not None:
            answer: dict[str, Any] = {"state": "ready", "validator_version": installed.version}
            upgrade = self.install.upgrade_available()
            if upgrade is not None:
                answer["upgrade"] = {"version": upgrade.version, "bytes": upgrade.bytes}
            return answer
        try:
            needed = self.install.needed()
        except ReleaseError as exc:
            return {"state": "not-available", "reason": f"The validator could not be found online: {exc}"}
        return {"state": "needs-install", "what": needed.what, "bytes": needed.bytes}

    # ------------------------------------------------------------------- jobs

    def _start(self, kind: str) -> Job:
        with self._lock:
            if self._active is not None and self._active.state == "running":
                raise ValidationBusy("A validation or a download is already under way.")
            job = Job(id=uuid.uuid4().hex[:12], kind=kind)
            self._jobs[job.id] = job
            for old in list(self._jobs)[:-KEEP_JOBS]:
                del self._jobs[old]
            self._active = job
            return job

    def _launch(self, job: Job, name: str, work) -> None:
        """Run `work` in a thread that always leaves the job finished, whatever it raises."""

        def guarded() -> None:
            try:
                work()
            except Exception as exc:  # a job must never stay running
                job.error = str(exc) or type(exc).__name__
                job.state = "failed"
            finally:
                if job.state == "running":
                    job.state = "failed"
                    job.error = job.error or "The job stopped unexpectedly."

        job.thread = threading.Thread(target=guarded, name=name, daemon=True)
        job.thread.start()

    def busy_slots(self) -> set[str]:
        active = self._active
        if active is not None and active.state == "running" and active.slot_id:
            return {active.slot_id}
        return set()

    def shutdown(self, timeout: float = 10) -> None:
        """Cancel the running job and wait for it, so no validator outlives the server."""
        active = self._active
        if active is None or active.state != "running":
            return
        active.cancel.set()
        if active.thread is not None:
            active.thread.join(timeout)

    @property
    def busy(self) -> bool:
        active = self._active
        return active is not None and active.state == "running"

    def job(self, job_id: str) -> Job | None:
        return self._jobs.get(job_id)

    def job_payload(self, job: Job) -> dict[str, Any]:
        run = job.store.get(job.run_id) if job.store and job.run_id and job.state == "done" else None
        return job.payload(run)

    def cancel(self, job_id: str) -> Job | None:
        job = self._jobs.get(job_id)
        if job is not None:
            job.cancel.set()
        return job

    def start_install(self) -> Job:
        job = self._start("install")

        def progress(phase: str, done: int, total: int, detail: str) -> None:
            job.phase, job.done, job.total, job.detail = phase, done, total, detail

        def work() -> None:
            try:
                self.install.install(progress, job.cancel.is_set)
                job.state = "done"
            except DownloadCancelled:
                job.state = "cancelled"
            except (DownloadError, ReleaseError, OSError) as exc:
                job.state, job.error = "failed", str(exc)

        self._launch(job, "validator-install", work)
        return job

    def _slot(self):
        slot = self.registry.current_slot()
        if slot is None:
            raise ValidationUnavailable("No feed is open.")
        return slot

    def _store(self) -> RunStore:
        return RunStore(self._slot().root, TOOL)

    def start_run(self, country_code: str | None = None) -> Job:
        installed = self.install.installed()
        if installed is None:
            raise ValidationUnavailable("The validator is not downloaded yet.")
        try:
            feed = self.registry.validation_input()
            slot = self._slot()
            store = RunStore(slot.root, TOOL)
        except NoFeedLoadedError:
            raise ValidationUnavailable("No feed is open.")
        except GtfsLoadError as exc:
            raise ValidationUnavailable(str(exc))
        job = self._start("run")
        job.slot_id, job.store = slot.id, store
        options = {"country_code": country_code} if country_code else {}
        try:
            manifest, folder = store.create(
                BACKEND,
                installed.version,
                options,
                {"name": feed.name, "sha256": _sha256(feed), "kind": "zip" if feed.is_file() else "folder"},
            )
        except OSError as exc:
            job.state, job.error = "failed", str(exc)
            raise ValidationUnavailable(f"Could not prepare the run: {exc}")
        job.run_id = manifest.id

        def progress(phase: str, detail: str) -> None:
            job.phase, job.detail = phase, detail

        def work() -> None:
            try:
                result = run_validator(
                    installed.java, installed.jar, feed, folder, country_code, progress, job.cancel.is_set
                )
                manifest.status, manifest.duration_ms, manifest.artifacts = (
                    "success",
                    result.duration_ms,
                    result.outputs,
                )
                store.save(manifest)
                job.state = "done"
            except ValidationCancelled:
                store.remove(manifest.id)
                job.state = "cancelled"
            except (ValidationFailed, OSError) as exc:
                manifest.status, manifest.error = "error", str(exc)
                try:
                    store.save(manifest)
                except OSError:
                    # The run's folder is gone: there is no run to describe.
                    job.state, job.error = "failed", str(exc)
                    return
                # The run finished without a report: the port resolves it as a failed run.
                job.state = "done"

        self._launch(job, "validator-run", work)
        return job

    # ------------------------------------------------------------------- runs

    def runs(self) -> list[dict[str, Any]]:
        try:
            store = self._store()
        except ValidationUnavailable:
            return []
        return [run_payload(run) for run in store.list() if run.status != "running"]

    def artifact(self, run_id: str, name: str) -> Path | None:
        try:
            return self._store().artifact(run_id, name)
        except ValidationUnavailable:
            return None
