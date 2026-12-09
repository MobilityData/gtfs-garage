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


def test_the_run_stops_at_the_first_failing_step_and_says_where_the_page_was(monkeypatch, capsys):
    monkeypatch.setattr(ui_test, "STEP_TIMEOUT_S", 0.3)

    # A page that never finishes loading.
    def page(script):
        return '{"url": "/", "loadDialog": "hidden"}' if "JSON.stringify" in script else False

    assert ui_test.UiTest(window=None, feed="feed.zip", evaluate=page).run() == 1
    lines = [line for line in capsys.readouterr().out.splitlines() if line.startswith("ui-test:")]
    assert len(lines) == 1
    assert lines[0].startswith("ui-test: FAILED - the window shows the load dialog: the interface did not load")
    assert '"loadDialog": "hidden"' in lines[0]


def test_an_error_in_a_step_is_reported_as_that_step_failing(capsys):
    def broken(script):
        raise RuntimeError("the window is gone")

    test = ui_test.UiTest(window=None, feed="feed.zip", evaluate=broken)
    assert test.step("a local feed opens from its path", lambda: test.js("1")) is False
    assert "FAILED - a local feed opens from its path: RuntimeError('the window is gone')" in capsys.readouterr().out
