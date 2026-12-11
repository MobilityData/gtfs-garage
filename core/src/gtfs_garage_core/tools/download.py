"""Fetching a file whose SHA-256 is published, and unpacking it safely.

Nothing a tool runs is trusted on the strength of where it came from: the bytes
must hash to the digest the publisher gave, or the file is thrown away. Writes
go to a temporary name and are renamed into place only once verified, so an
interrupted or tampered download never leaves a file that looks finished.
"""

from __future__ import annotations

import hashlib
import shutil
import tarfile
import urllib.error
import urllib.request
import zipfile
from collections.abc import Callable
from pathlib import Path

USER_AGENT = "gtfs-garage"
TIMEOUT_SECONDS = 60
CHUNK = 256 * 1024

# done, total (0 when unknown)
Progress = Callable[[int, int], None]
Cancelled = Callable[[], bool]


class DownloadError(RuntimeError):
    """A download failed, or what arrived is not what was published."""


class DownloadCancelled(DownloadError):
    pass


def fetch_verified(
    url: str,
    sha256: str,
    dest: Path,
    progress: Progress | None = None,
    cancelled: Cancelled | None = None,
) -> Path:
    """Download `url` to `dest`, keeping it only if its SHA-256 is `sha256`."""
    expected = sha256.lower().removeprefix("sha256:")
    if len(expected) != 64:
        raise DownloadError(f"No usable SHA-256 is published for {url}.")
    dest.parent.mkdir(parents=True, exist_ok=True)
    partial = dest.with_name(dest.name + ".part")
    digest = hashlib.sha256()
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response, partial.open("wb") as out:
            total = int(response.headers.get("Content-Length") or 0)
            done = 0
            while chunk := response.read(CHUNK):
                if cancelled and cancelled():
                    raise DownloadCancelled("The download was cancelled.")
                out.write(chunk)
                digest.update(chunk)
                done += len(chunk)
                if progress:
                    progress(done, total)
    except DownloadError:
        partial.unlink(missing_ok=True)
        raise
    except urllib.error.HTTPError as exc:
        partial.unlink(missing_ok=True)
        raise DownloadError(f"{url} returned {exc.code} {exc.reason}.") from exc
    except (urllib.error.URLError, OSError, ValueError) as exc:
        partial.unlink(missing_ok=True)
        raise DownloadError(f"Could not download {url}: {exc}") from exc

    if digest.hexdigest() != expected:
        partial.unlink(missing_ok=True)
        raise DownloadError(f"{dest.name} did not match its published SHA-256, so it was discarded.")
    partial.replace(dest)
    return dest


def _inside(root: Path, name: str) -> Path:
    target = (root / name).resolve()
    if target != root and root not in target.parents:
        raise DownloadError(f"The archive tries to write outside its folder: {name}")
    return target


def extract_archive(archive: Path, dest: Path) -> Path:
    """Unpack a .zip or .tar.gz into `dest`, refusing any entry that would land outside it."""
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    root = dest.resolve()
    name = archive.name.lower()
    if name.endswith(".zip"):
        with zipfile.ZipFile(archive) as zipped:
            for info in zipped.infolist():
                _inside(root, info.filename)
            zipped.extractall(dest)
            # zipfile drops the executable bit; a runtime needs it back.
            for info in zipped.infolist():
                mode = info.external_attr >> 16
                if mode & 0o111:
                    (dest / info.filename).chmod(mode & 0o777)
    elif name.endswith((".tar.gz", ".tgz")):
        with tarfile.open(archive, "r:gz") as tarred:
            for member in tarred.getmembers():
                _inside(root, member.name)
                if member.issym() or member.islnk():
                    _inside(root, str(Path(member.name).parent / member.linkname))
                if not (member.isfile() or member.isdir() or member.issym() or member.islnk()):
                    raise DownloadError(f"The archive holds an entry that is not a file or folder: {member.name}")
            # The standard library's own guard as well, where it has one.
            if hasattr(tarfile, "data_filter"):
                tarred.extractall(dest, filter="data")
            else:  # pragma: no cover - Python before 3.11.4
                tarred.extractall(dest)
    else:
        raise DownloadError(f"Unknown archive type: {archive.name}")
    return dest
