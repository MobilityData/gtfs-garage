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
"""The desktop app's update check: which release is newer, which file is ours,
and that a download is kept only when it matches SHA256SUMS."""

import hashlib

import pytest

from gtfs_garage.desktop import updates
from gtfs_garage.desktop.updates import Update, UpdateError


def release(tag="v0.12.0", names=("GTFS-Garage-0.12.0-macos-arm64.dmg", "SHA256SUMS")):
    return {
        "tag_name": tag,
        "body": "notes",
        "html_url": "https://github.com/MobilityData/gtfs-garage/releases/tag/" + tag,
        "assets": [{"name": name, "browser_download_url": f"https://example.test/{name}"} for name in names],
    }


@pytest.mark.parametrize(
    "text, expected",
    [("v0.11.0", (0, 11, 0)), ("0.11.0", (0, 11, 0)), ("v1.2.3-rc.1", (1, 2, 3)), ("v1.10.0", (1, 10, 0))],
)
def test_versions_compare_as_numbers(text, expected):
    assert updates.parse_version(text) == expected


def test_a_version_that_is_not_numbers_is_refused():
    with pytest.raises(UpdateError):
        updates.parse_version("latest")


@pytest.mark.parametrize(
    "system, machine, suffix",
    [
        ("darwin", "arm64", "macos-arm64.dmg"),
        ("darwin", "x86_64", "macos-x64.dmg"),
        ("win32", "AMD64", "windows-x64.zip"),
        ("linux", "x86_64", "linux-x64.tar.gz"),
        ("linux", "aarch64", "linux-arm64.tar.gz"),
    ],
)
def test_each_computer_picks_its_own_file(system, machine, suffix):
    assert updates.asset_suffix(system, machine) == suffix


def test_a_newer_release_is_offered_with_its_file_and_checksums():
    update = updates.find_update("0.11.0", release(), suffix="macos-arm64.dmg")
    assert update.version == "0.12.0"
    assert update.asset_name == "GTFS-Garage-0.12.0-macos-arm64.dmg"
    assert update.checksums_url.endswith("/SHA256SUMS")


@pytest.mark.parametrize("current", ["0.12.0", "0.13.0"])
def test_the_same_or_an_older_release_is_not_an_update(current):
    assert updates.find_update(current, release(), suffix="macos-arm64.dmg") is None


def test_minor_versions_are_not_compared_as_text():
    assert updates.find_update("0.9.0", release("v0.10.0", ("a-macos-arm64.dmg", "SHA256SUMS")), "macos-arm64.dmg")


def test_a_release_without_a_file_for_this_computer_says_so():
    with pytest.raises(UpdateError, match="no download for this computer"):
        updates.find_update("0.11.0", release(), suffix="windows-x64.zip")


def test_a_release_without_checksums_is_not_offered():
    with pytest.raises(UpdateError, match="cannot be checked"):
        updates.find_update("0.11.0", release(names=("GTFS-Garage-0.12.0-macos-arm64.dmg",)), "macos-arm64.dmg")


def test_the_digest_is_read_from_sha256sum_output():
    sums = "aa11  other.zip\nBB22 *GTFS-Garage-0.12.0-macos-arm64.dmg\n"
    assert updates.expected_digest(sums, "GTFS-Garage-0.12.0-macos-arm64.dmg") == "bb22"
    with pytest.raises(UpdateError, match="does not list"):
        updates.expected_digest(sums, "missing.dmg")


def fake_update():
    return Update("0.12.0", "", "page", "app.dmg", "https://example.test/app.dmg", "https://example.test/SHA256SUMS")


def test_a_download_that_matches_its_checksum_is_kept(tmp_path, monkeypatch):
    data = b"the app"
    files = {
        "https://example.test/SHA256SUMS": f"{hashlib.sha256(data).hexdigest()}  app.dmg\n".encode(),
        "https://example.test/app.dmg": data,
    }
    monkeypatch.setattr(updates, "_get", files.__getitem__)
    saved = updates.download(fake_update(), tmp_path / "Downloads")
    assert saved.read_bytes() == data


def test_a_download_that_does_not_match_is_discarded(tmp_path, monkeypatch):
    files = {
        "https://example.test/SHA256SUMS": f"{'0' * 64}  app.dmg\n".encode(),
        "https://example.test/app.dmg": b"tampered",
    }
    monkeypatch.setattr(updates, "_get", files.__getitem__)
    with pytest.raises(UpdateError, match="did not match"):
        updates.download(fake_update(), tmp_path)
    assert not (tmp_path / "app.dmg").exists()


def test_an_unreachable_github_is_reported_not_raised(monkeypatch):
    def refuse(*_args, **_kwargs):
        raise OSError("offline")

    monkeypatch.setattr(updates.urllib.request, "urlopen", refuse)
    with pytest.raises(UpdateError, match="Could not reach GitHub"):
        updates.check("0.11.0")
