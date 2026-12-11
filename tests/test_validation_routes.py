"""The `/api/validation` routes, with a fake java and no network."""

from __future__ import annotations

import shutil
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from gtfs_garage.server.app import create_app
from gtfs_garage_core.tools.validator.install import Installed, Needed
from gtfs_garage_core.tools.validator.releases import Asset, ReleaseError

from test_validator_tools import FAKE_JAVA

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="the fake java is a shell script")

JAR = Asset("gtfs-validator-9.0.1-cli.jar", "9.0.1", "https://example/jar", 42, "a" * 64)


class FakeInstall:
    """Stands in for `ValidatorInstall`: installing just marks it installed."""

    def __init__(self, java: Path, offline: bool = False) -> None:
        self.java = java
        self.offline = offline
        self.ready = False
        self.removed = False

    def installed(self):
        return Installed("9.0.1", self.java.parent / "v.jar", self.java, "system") if self.ready else None

    def needed(self):
        if self.offline:
            raise ReleaseError("offline")
        return Needed(JAR, None)

    def upgrade_available(self):
        return None

    def install(self, progress=None, cancelled=None):
        if progress:
            progress("downloading", 42, 42, "gtfs-validator 9.0.1")
        self.ready = True
        return self.installed()

    def remove(self):
        self.removed, self.ready = True, False


@pytest.fixture()
def java(tmp_path: Path) -> Path:
    path = tmp_path / "jdk" / "bin" / "java"
    path.parent.mkdir(parents=True)
    path.write_text(FAKE_JAVA)
    path.chmod(0o755)
    return path


def client_for(tmp_path: Path, feed: Path, install: FakeInstall, quality: bool = True) -> TestClient:
    app = create_app(feed_path=str(feed), workdir=str(tmp_path / "work"), quality=quality)
    app.state.validation.install = install
    return TestClient(app)


def finish(client: TestClient, job: dict) -> dict:
    for _ in range(100):
        if job["state"] != "running":
            return job
        time.sleep(0.05)
        job = client.get(f"/api/validation/jobs/{job['id']}").json()
    raise AssertionError("the job never finished")


def test_validation_is_off_without_quality(tmp_path: Path, feed_dir: Path, java: Path):
    with client_for(tmp_path, feed_dir, FakeInstall(java), quality=False) as client:
        assert client.get("/api/config").json()["validation"] is False
        assert client.get("/api/validation/status").status_code == 403


def test_install_then_validate_then_read_the_report(tmp_path: Path, feed_dir: Path, java: Path):
    install = FakeInstall(java)
    with client_for(tmp_path, feed_dir, install) as client:
        assert client.get("/api/config").json()["validation"] is True
        assert client.get("/api/validation/status").json() == {
            "state": "needs-install",
            "what": "gtfs-validator 9.0.1",
            "bytes": 42,
        }
        assert client.post("/api/validation/runs").status_code == 409  # nothing downloaded yet

        job = finish(client, client.post("/api/validation/install").json())
        assert job["state"] == "done"
        status = client.get("/api/validation/status").json()
        assert status["state"] == "ready" and status["validator_version"] == "9.0.1"

        started = client.post("/api/validation/runs", json={"country_code": "CA"})
        assert started.status_code == 202
        job = finish(client, started.json())
        run = job["run"]
        assert job["state"] == "done" and run["status"] == "success"
        assert run["artifacts"] == ["report.json", "report.html", "system_errors.json"]
        assert "-c ca" in (java.parent / "calls.log").read_text()

        assert [r["id"] for r in client.get("/api/validation/runs").json()["runs"]] == [run["id"]]
        report = client.get(f"/api/validation/runs/{run['id']}/report.json")
        assert report.json()["summary"]["validatorVersion"] == "9.0.1"
        assert client.get(f"/api/validation/runs/{run['id']}/manifest.json").status_code == 404

        assert client.delete("/api/validation/install").status_code == 204
        assert install.removed


def test_a_failed_run_is_a_run_with_an_error(tmp_path: Path, feed_dir: Path, java: Path, monkeypatch):
    monkeypatch.setenv("FAKE_FAIL", "1")
    install = FakeInstall(java)
    install.ready = True
    with client_for(tmp_path, feed_dir, install) as client:
        job = finish(client, client.post("/api/validation/runs").json())
        assert job["state"] == "done"
        assert job["run"]["status"] == "error" and "exit code 2" in job["run"]["error"]


def test_one_job_at_a_time_and_a_run_can_be_cancelled(tmp_path: Path, feed_dir: Path, java: Path, monkeypatch):
    monkeypatch.setenv("FAKE_SLEEP", "30")
    install = FakeInstall(java)
    install.ready = True
    with client_for(tmp_path, feed_dir, install) as client:
        job = client.post("/api/validation/runs").json()
        assert client.post("/api/validation/runs").status_code == 409
        client.delete(f"/api/validation/jobs/{job['id']}")
        assert finish(client, job)["state"] == "cancelled"
        assert client.get("/api/validation/runs").json()["runs"] == []


def test_country_codes_are_two_letters(tmp_path: Path, feed_dir: Path, java: Path):
    install = FakeInstall(java)
    install.ready = True
    with client_for(tmp_path, feed_dir, install) as client:
        assert client.post("/api/validation/runs", json={"country_code": "CAN"}).status_code == 400


def test_offline_with_nothing_installed_is_not_available(tmp_path: Path, feed_dir: Path, java: Path):
    with client_for(tmp_path, feed_dir, FakeInstall(java, offline=True)) as client:
        status = client.get("/api/validation/status").json()
        assert status["state"] == "not-available" and "offline" in status["reason"]


def test_an_upload_is_validated_from_the_zip_it_arrived_as(tmp_path: Path, feed_zip: Path, java: Path):
    install = FakeInstall(java)
    install.ready = True
    app = create_app(workdir=str(tmp_path / "work"), quality=True)
    app.state.validation.install = install
    with TestClient(app) as client:
        with feed_zip.open("rb") as handle:
            assert (
                client.post("/api/load", files={"file": ("my-feed.zip", handle, "application/zip")}).status_code == 200
            )
        job = finish(client, client.post("/api/validation/runs").json())
        assert job["run"]["status"] == "success"
        call = (java.parent / "calls.log").read_text()
        assert "/source/my-feed.zip" in call


def test_a_feed_whose_files_are_gone_cannot_be_validated(tmp_path: Path, feed_dir: Path, java: Path):
    copied = tmp_path / "copied"
    shutil.copytree(feed_dir, copied)
    install = FakeInstall(java)
    install.ready = True
    with client_for(tmp_path, copied, install) as client:
        shutil.rmtree(copied)
        answer = client.post("/api/validation/runs")
        assert answer.status_code == 409 and "no longer on disk" in answer.json()["detail"]


def test_a_job_that_raises_anything_still_ends(tmp_path: Path, feed_dir: Path, java: Path):
    install = FakeInstall(java)

    def broken(progress=None, cancelled=None):
        raise RuntimeError("the archive was damaged")

    install.install = broken
    with client_for(tmp_path, feed_dir, install) as client:
        job = finish(client, client.post("/api/validation/install").json())
        assert job["state"] == "failed" and "damaged" in job["error"]
        assert client.post("/api/validation/install").status_code == 202  # not stuck busy


def test_the_slot_a_run_writes_into_is_held_until_it_ends(tmp_path: Path, feed_dir: Path, java: Path, monkeypatch):
    monkeypatch.setenv("FAKE_SLEEP", "30")
    install = FakeInstall(java)
    install.ready = True
    with client_for(tmp_path, feed_dir, install) as client:
        registry = client.app.state.feeds
        slot = registry.current_slot().id
        job = client.post("/api/validation/runs").json()
        assert client.app.state.validation.busy_slots() == {slot}
        assert slot in registry.held_slots()
        client.delete(f"/api/validation/jobs/{job['id']}")
        assert finish(client, job)["state"] == "cancelled"
        assert client.app.state.validation.busy_slots() == set()


def test_shutting_down_stops_a_running_validator(tmp_path: Path, feed_dir: Path, java: Path, monkeypatch):
    monkeypatch.setenv("FAKE_SLEEP", "30")
    install = FakeInstall(java)
    install.ready = True
    client = client_for(tmp_path, feed_dir, install)
    with client:
        job = client.post("/api/validation/runs").json()
        service = client.app.state.validation
    assert service.job(job["id"]).state == "cancelled"
