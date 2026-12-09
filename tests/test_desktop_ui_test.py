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
"""How the packaged app's UI test reports, without a window: the steps run
against a stand-in for the page."""

from gtfs_garage.desktop import ui_test


def test_the_run_stops_at_the_first_failing_step_and_logs_each_result(monkeypatch, tmp_path):
    log = tmp_path / "ui-test.log"
    monkeypatch.setenv("GTFS_GARAGE_UI_TEST_LOG", str(log))
    monkeypatch.setattr(ui_test, "STEP_TIMEOUT_S", 0.3)
    # A page that never shows the load dialog.
    result = ui_test.UiTest(window=None, feed="feed.zip", evaluate=lambda script: "" if "location" in script else False)
    assert result.run() == 1
    lines = log.read_text().splitlines()
    assert lines == [f"ui-test: FAILED - the window shows the load dialog: {result.failures[0].split(': ', 1)[1]}"]
    assert "the interface did not load" in lines[0]


def test_an_error_in_a_step_is_reported_as_that_step_failing(capsys):
    def broken(script):
        raise RuntimeError("the window is gone")

    test = ui_test.UiTest(window=None, feed="feed.zip", evaluate=broken)
    assert test.step("a local feed opens from its path", lambda: test.js("1")) is False
    assert "FAILED - a local feed opens from its path: RuntimeError('the window is gone')" in capsys.readouterr().out
