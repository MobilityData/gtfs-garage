"""Fetching, keeping and running gtfs-validator, without the network.

Downloads are served from a local HTTP server, the publishers' answers are
recorded shapes, and "java" is a script that writes what the validator writes,
so these run anywhere and fast. tests/test_validation_routes.py drives the same
pieces through the server.
"""

from __future__ import annotations

import hashlib
import http.server
import io
import json
import os
import stat
import sys
import tarfile
import threading
import zipfile
from pathlib import Path

import pytest

from gtfs_garage_core.tools.download import DownloadCancelled, DownloadError, extract_archive, fetch_verified
from gtfs_garage_core.tools.runs import RunStore
from gtfs_garage_core.tools.validator import java as java_finder
from gtfs_garage_core.tools.validator.install import ValidatorInstall
from gtfs_garage_core.tools.validator.jar import (
    GIB,
    MAX_HEAP,
    MIN_HEAP,
    ValidationCancelled,
    ValidationFailed,
    heap_for,
    run_validator,
)
from gtfs_garage_core.tools.validator.releases import (
    Asset,
    ReleaseError,
    adoptium_platform,
    runtime_from_assets,
    validator_from_release,
)

posix_only = pytest.mark.skipif(sys.platform == "win32", reason="the fake java is a shell script")


# ------------------------------------------------------------------ helpers


@pytest.fixture()
def served(tmp_path: Path):
    """A local HTTP server over a folder: (folder, base URL)."""
    folder = tmp_path / "www"
    folder.mkdir()

    class Quiet(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(folder), **kwargs)

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Quiet)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield folder, f"http://127.0.0.1:{server.server_port}"
    server.shutdown()


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


FAKE_JAVA = """#!/bin/sh
# Stands in for `java -jar gtfs-validator.jar ...`: writes the validator's outputs.
if [ "$1" = "-version" ]; then echo 'openjdk version "21.0.2" 2024-01-16' >&2; exit 0; fi
out=""; heap=""
for arg in "$@"; do
  case "$prev" in -o) out="$arg";; esac
  case "$arg" in -Xmx*) heap="$arg";; esac
  prev="$arg"
done
echo "$@" >> "$(dirname "$0")/calls.log"
if [ -n "$FAKE_OOM_UNDER" ] && [ "$heap" != "$FAKE_OOM_UNDER" ]; then
  echo "Exception in thread main java.lang.OutOfMemoryError: Java heap space"; exit 1
fi
if [ -n "$FAKE_FAIL" ]; then echo "Could not read the feed"; exit 2; fi
if [ -n "$FAKE_SLEEP" ]; then sleep "$FAKE_SLEEP"; fi
echo "Loading stops.txt"
mkdir -p "$out"
echo '{"summary":{"validatorVersion":"9.0.1"},"notices":[]}' > "$out/report.json"
echo '<html></html>' > "$out/report.html"
echo '{"notices":[]}' > "$out/system_errors.json"
"""


@pytest.fixture()
def fake_java(tmp_path: Path) -> Path:
    java = tmp_path / "jdk" / "bin" / "java"
    java.parent.mkdir(parents=True)
    java.write_text(FAKE_JAVA)
    java.chmod(java.stat().st_mode | stat.S_IEXEC)
    return java


# ----------------------------------------------------------------- download


def test_a_verified_download_lands_whole(served, tmp_path: Path):
    folder, base = served
    data = b"jar bytes" * 1000
    (folder / "v.jar").write_bytes(data)
    seen = []
    dest = fetch_verified(
        f"{base}/v.jar", f"sha256:{sha(data)}", tmp_path / "out" / "v.jar", lambda d, t: seen.append((d, t))
    )
    assert dest.read_bytes() == data
    assert seen[-1] == (len(data), len(data))
    assert not (tmp_path / "out" / "v.jar.part").exists()


def test_a_download_that_does_not_match_its_digest_is_discarded(served, tmp_path: Path):
    folder, base = served
    (folder / "v.jar").write_bytes(b"tampered")
    with pytest.raises(DownloadError, match="did not match"):
        fetch_verified(f"{base}/v.jar", sha(b"original"), tmp_path / "v.jar")
    assert not list(tmp_path.glob("v.jar*"))


def test_a_download_needs_a_published_digest(tmp_path: Path):
    with pytest.raises(DownloadError, match="No usable SHA-256"):
        fetch_verified("http://127.0.0.1:9/v.jar", "", tmp_path / "v.jar")


def test_a_cancelled_download_leaves_nothing(served, tmp_path: Path):
    folder, base = served
    data = os.urandom(2 * 1024 * 1024)
    (folder / "big.bin").write_bytes(data)
    with pytest.raises(DownloadCancelled):
        fetch_verified(f"{base}/big.bin", sha(data), tmp_path / "big.bin", cancelled=lambda: True)
    assert not list(tmp_path.glob("big.bin*"))


def test_archives_cannot_write_outside_their_folder(tmp_path: Path):
    evil_zip = tmp_path / "evil.zip"
    with zipfile.ZipFile(evil_zip, "w") as zipped:
        zipped.writestr("../escaped.txt", "x")
    with pytest.raises(DownloadError, match="outside"):
        extract_archive(evil_zip, tmp_path / "zip-out")
    assert not (tmp_path / "escaped.txt").exists()

    evil_tar = tmp_path / "evil.tar.gz"
    with tarfile.open(evil_tar, "w:gz") as tarred:
        link = tarfile.TarInfo("jre/bin/java")
        link.type = tarfile.SYMTYPE
        link.linkname = "/etc/passwd"
        tarred.addfile(link)
    with pytest.raises(DownloadError, match="outside"):
        extract_archive(evil_tar, tmp_path / "tar-out")


def test_a_runtime_archive_keeps_java_runnable(tmp_path: Path):
    archive = tmp_path / "jre.tar.gz"
    with tarfile.open(archive, "w:gz") as tarred:
        data = b"#!/bin/sh\n"
        info = tarfile.TarInfo("jdk-25-jre/Contents/Home/bin/java")
        info.size, info.mode = len(data), 0o755
        tarred.addfile(info, io.BytesIO(data))
    extract_archive(archive, tmp_path / "runtime")
    java = java_finder.find_in(tmp_path / "runtime")
    assert java is not None and java.name == "java"
    if sys.platform != "win32":
        assert os.access(java, os.X_OK)


# ----------------------------------------------------------------- releases


GITHUB_RELEASE = {
    "tag_name": "v9.0.1",
    "assets": [
        {
            "name": "gtfs-validator-9.0.1-gui.jar",
            "size": 1,
            "digest": "sha256:" + "a" * 64,
            "browser_download_url": "x",
        },
        {
            "name": "gtfs-validator-9.0.1-cli.jar",
            "size": 42438225,
            "digest": "sha256:" + "b" * 64,
            "browser_download_url": (
                "https://github.com/MobilityData/gtfs-validator/releases/download/v9.0.1/gtfs-validator-9.0.1-cli.jar"
            ),
        },
    ],
}


def test_the_validator_is_the_cli_jar_of_the_release():
    asset = validator_from_release(GITHUB_RELEASE)
    assert (asset.name, asset.version, asset.bytes, asset.sha256) == (
        "gtfs-validator-9.0.1-cli.jar",
        "9.0.1",
        42438225,
        "b" * 64,
    )


def test_a_release_without_a_digest_is_refused():
    release = {"assets": [{**GITHUB_RELEASE["assets"][1], "digest": None}]}
    with pytest.raises(ReleaseError):
        validator_from_release(release)


def test_the_runtime_comes_from_adoptiums_answer():
    assets = [
        {
            "release_name": "jdk-25.0.5+2",
            "version": {"major": 25, "semver": "25.0.5+2"},
            "binary": {
                "package": {
                    "name": "jre.tar.gz",
                    "link": "https://example/jre.tar.gz",
                    "size": 56303568,
                    "checksum": "c" * 64,
                }
            },
        }
    ]
    asset = runtime_from_assets(assets)
    assert (asset.version, asset.bytes, asset.sha256) == ("25", 56303568, "c" * 64)


@pytest.mark.parametrize(
    "system, machine, expected",
    [
        ("darwin", "arm64", ("mac", "aarch64")),
        ("win32", "AMD64", ("windows", "x64")),
        ("linux", "x86_64", ("linux", "x64")),
        ("linux", "riscv64", None),
    ],
)
def test_adoptium_names_for_this_computer(system, machine, expected):
    assert adoptium_platform(system, machine) == expected


# --------------------------------------------------------------------- java


@pytest.mark.parametrize(
    "output, major",
    [
        ('openjdk version "17.0.7" 2023-04-18 LTS', 17),
        ('java version "1.8.0_402"', 8),
        ('openjdk version "21" 2023-09-19', 21),
        ("no version here", None),
    ],
)
def test_java_versions_are_read_from_java_version(output, major):
    assert java_finder.major_version(output) == major


@posix_only
def test_a_system_java_is_used_only_when_new_enough(fake_java: Path, monkeypatch):
    monkeypatch.setenv("JAVA_HOME", str(fake_java.parent.parent))
    monkeypatch.setenv("PATH", "/nonexistent")
    assert java_finder.find_system() == fake_java
    assert java_finder.find_system(min_major=25) is None


def test_the_macos_java_stub_is_never_run(fake_java: Path, monkeypatch):
    # Without a JDK, running /usr/bin/java shows macOS's "install Java" dialog.
    monkeypatch.delenv("JAVA_HOME", raising=False)
    monkeypatch.setattr(java_finder.sys, "platform", "darwin")
    monkeypatch.setattr(java_finder.shutil, "which", lambda name: str(java_finder.MACOS_JAVA_STUB))
    ran = []
    monkeypatch.setattr(java_finder, "version_of", lambda java: ran.append(java) or 21)
    monkeypatch.setattr(java_finder, "macos_java_home", lambda: None)
    assert java_finder.find_system() is None
    assert ran == []
    monkeypatch.setattr(java_finder, "macos_java_home", lambda: fake_java)
    assert java_finder.find_system() == fake_java
    assert ran == [fake_java]


# ------------------------------------------------------------------ install


class FixedReleases:
    def __init__(self, asset: Asset) -> None:
        self.asset = asset

    def latest_validator(self, refresh: bool = False) -> Asset:
        return self.asset


def jar_asset(base: str, version: str, data: bytes) -> Asset:
    name = f"gtfs-validator-{version}-cli.jar"
    return Asset(name=name, version=version, url=f"{base}/{name}", bytes=len(data), sha256=sha(data))


def test_nothing_is_downloaded_until_install(served, tmp_path: Path):
    folder, base = served
    asked = []
    install = ValidatorInstall(
        tmp_path / "validator",
        find_system_java=lambda: tmp_path / "java",
        releases=FixedReleases(jar_asset(base, "9.0.1", b"jar")),
        runtime_release=lambda: asked.append("runtime") or None,
    )
    assert install.installed() is None
    needed = install.needed()
    assert (needed.what, needed.bytes, needed.runtime) == ("gtfs-validator 9.0.1", 3, None)
    assert asked == []  # a system Java means no runtime is even looked up
    assert not (tmp_path / "validator" / "jars").exists()


def test_install_fetches_a_runtime_only_without_java_and_upgrades_in_place(served, tmp_path: Path):
    folder, base = served
    runtime = tmp_path / "jre.tar.gz"
    with tarfile.open(runtime, "w:gz") as tarred:
        data = b"#!/bin/sh\n"
        info = tarfile.TarInfo("jdk-25-jre/bin/java")
        info.size, info.mode = len(data), 0o755
        tarred.addfile(info, io.BytesIO(data))
    (folder / "jre.tar.gz").write_bytes(runtime.read_bytes())
    runtime_asset = Asset("jre.tar.gz", "25", f"{base}/jre.tar.gz", runtime.stat().st_size, sha(runtime.read_bytes()))
    (folder / "gtfs-validator-9.0.1-cli.jar").write_bytes(b"old jar")
    releases = FixedReleases(jar_asset(base, "9.0.1", b"old jar"))
    install = ValidatorInstall(
        tmp_path / "validator", find_system_java=lambda: None, releases=releases, runtime_release=lambda: runtime_asset
    )

    assert install.needed().what == "gtfs-validator 9.0.1 and a Java 25 runtime"
    readings = []
    installed = install.install(lambda phase, done, total, detail: readings.append((phase, done, total, detail)))
    assert installed.version == "9.0.1" and installed.java_source == "downloaded"
    total = runtime_asset.bytes + len(b"old jar")
    assert readings[-1][1:3] == (total, total)
    assert install.upgrade_available() is None

    (folder / "gtfs-validator-9.1.0-cli.jar").write_bytes(b"new jar!")
    releases.asset = jar_asset(base, "9.1.0", b"new jar!")
    assert install.upgrade_available().version == "9.1.0"
    assert install.needed().runtime is None  # the downloaded runtime stays
    install.install()
    assert install.installed().version == "9.1.0"
    assert sorted(p.name for p in (tmp_path / "validator" / "jars").iterdir()) == ["gtfs-validator-9.1.0-cli.jar"]


def test_a_failed_upgrade_keeps_the_old_validator(served, tmp_path: Path):
    folder, base = served
    (folder / "gtfs-validator-9.0.1-cli.jar").write_bytes(b"old jar")
    releases = FixedReleases(jar_asset(base, "9.0.1", b"old jar"))
    install = ValidatorInstall(tmp_path / "validator", find_system_java=lambda: tmp_path / "java", releases=releases)
    install.install()
    (folder / "gtfs-validator-9.1.0-cli.jar").write_bytes(b"tampered")
    releases.asset = jar_asset(base, "9.1.0", b"new jar!")
    with pytest.raises(DownloadError):
        install.install()
    assert install.installed().version == "9.0.1"


# --------------------------------------------------------------------- runs


def test_runs_are_kept_newest_first_and_files_stay_inside_their_run(tmp_path: Path):
    store = RunStore(tmp_path / "slot", "validator")
    first, folder = store.create("jar", "9.0.1", {"country_code": "ca"}, {"name": "feed.zip"})
    (folder / "report.json").write_text("{}")
    first.status = "success"
    store.save(first)
    second, _ = store.create("jar", "9.0.1")
    assert [run.id for run in store.list()] == sorted([first.id, second.id], reverse=True)
    assert store.artifact(first.id, "report.json") == folder / "report.json"
    assert store.artifact(first.id, "../../x") is None
    assert store.artifact(first.id, "manifest.json") is None
    assert store.get("../escape") is None
    saved = json.loads((folder / "manifest.json").read_text())
    assert saved["tool"] == "validator" and saved["options"] == {"country_code": "ca"}


# ---------------------------------------------------------------------- jar


def test_the_heap_grows_with_the_feed_and_stays_under_the_cap():
    start, cap = heap_for(1024, 16 * GIB)
    assert MIN_HEAP <= start < MIN_HEAP + 1024 * 1024 and cap == MAX_HEAP
    assert heap_for(400 * 1024 * 1024, 64 * GIB)[0] == MAX_HEAP
    assert heap_for(1024, 4 * GIB)[1] == 3 * GIB


@posix_only
def test_a_run_writes_the_report_and_says_only_its_phase(fake_java: Path, tmp_path: Path, feed_dir: Path):
    seen = []
    result = run_validator(
        fake_java, tmp_path / "v.jar", feed_dir, tmp_path / "out", "CA", lambda p, d: seen.append((p, d))
    )
    assert result.outputs == ["report.json", "report.html", "system_errors.json"]
    assert seen == [("validating", ""), ("saving", "")]
    call = (fake_java.parent / "calls.log").read_text()
    assert "-c ca" in call and "-svu" in call and f"-i {feed_dir}" in call


@posix_only
def test_a_run_out_of_memory_is_tried_once_more_with_more(fake_java: Path, tmp_path: Path, feed_dir: Path, monkeypatch):
    monkeypatch.setattr("gtfs_garage_core.tools.validator.jar.total_memory", lambda: 16 * GIB)
    monkeypatch.setenv("FAKE_OOM_UNDER", f"-Xmx{4 * 1024}m")
    run_validator(fake_java, tmp_path / "v.jar", feed_dir, tmp_path / "out")
    calls = (fake_java.parent / "calls.log").read_text().splitlines()
    assert [c.split()[0] for c in calls] == [f"-Xmx{2 * 1024}m", f"-Xmx{4 * 1024}m"]


@posix_only
def test_a_failed_run_says_why(fake_java: Path, tmp_path: Path, feed_dir: Path, monkeypatch):
    monkeypatch.setenv("FAKE_FAIL", "1")
    with pytest.raises(ValidationFailed, match="exit code 2: Could not read the feed"):
        run_validator(fake_java, tmp_path / "v.jar", feed_dir, tmp_path / "out")


@posix_only
def test_a_run_can_be_cancelled(fake_java: Path, tmp_path: Path, feed_dir: Path, monkeypatch):
    monkeypatch.setenv("FAKE_SLEEP", "30")
    with pytest.raises(ValidationCancelled):
        run_validator(fake_java, tmp_path / "v.jar", feed_dir, tmp_path / "out", cancelled=lambda: True)
