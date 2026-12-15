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
"""The desktop app without its window: the self-test CI runs against every
packaged build, and the text its About shows."""

import json
from pathlib import Path

from gtfs_garage.desktop import app

MINI_FEED = str(Path(__file__).parent / "data" / "mini-gtfs")


def test_the_about_text_credits_mobilitydata_and_links_the_repository():
    html = app.credits_html()
    assert "https://mobilitydata.org/" in html
    assert "https://github.com/MobilityData/gtfs-garage" in html


def test_the_self_test_serves_the_feed_and_reports_a_missing_interface(monkeypatch, capsys):
    monkeypatch.setattr(app, "frontend_is_built", lambda: False)
    assert app.self_test(MINI_FEED) == 1
    errors = capsys.readouterr().err
    assert "the interface is missing from this build" in errors
    # The data half answered: only interface failures are reported.
    assert "no tables" not in errors and "no stops" not in errors
    assert "cannot validate" not in errors


def test_the_desktop_server_can_validate_and_write_tours(tmp_path):
    server, thread, url = app.start_server(MINI_FEED, workdir=str(tmp_path))
    try:
        config = json.loads(app.fetch(url + "/api/config"))
        saved = app.saved_tours_folder(server)
    finally:
        app.stop_server(server, thread)
    assert config["quality"] is True and config["validation"] is True
    assert config["tour_studio"] is True
    assert saved == tmp_path / "guides"


def test_self_test_runs_without_opening_a_window(monkeypatch):
    seen = []
    monkeypatch.setattr(app, "self_test", lambda feed: seen.append(feed) or 0)
    assert app.main(["--self-test", MINI_FEED]) == 0
    assert seen == [MINI_FEED]


def test_a_packaged_build_that_cannot_use_the_system_certificates_fails_its_self_test(monkeypatch, capsys):
    # A packaged Python looks for certificates where the build machine kept
    # them, so without the system's own every HTTPS request fails for users.
    monkeypatch.setattr(app, "use_system_certificates", lambda: False)
    monkeypatch.setattr(app.sys, "frozen", True, raising=False)
    assert app.self_test(MINI_FEED) == 1
    assert "system's certificates" in capsys.readouterr().err
