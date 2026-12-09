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
"""Drives the packaged app's real window the way a user would: open a local
feed, click through the main screens, then close. CI runs it on every packaged
app (`--ui-test FEED`); the caller checks that the app then exits without
crashing."""

from __future__ import annotations

import json
import os
import threading
import time
from typing import Callable

STEP_TIMEOUT_S = 60
# The whole run, closing included; past it the app exits however it can.
WATCHDOG_S = 600

HELPERS = """
window.__uiTest = {
  el: (s) => document.querySelector(s),
  shown: (s) => { const e = document.querySelector(s);
                  return !!e && !e.classList.contains('hidden') && e.getClientRects().length > 0; },
  count: (s) => document.querySelectorAll(s).length,
  text: (s) => (document.querySelector(s)?.textContent || '').trim(),
  clickText(selector, start) {
    const e = [...document.querySelectorAll(selector)].find((x) => x.textContent.trim().startsWith(start));
    if (e) e.click();
    return !!e;
  },
  type(selector, value) {
    const e = document.querySelector(selector);
    e.value = value;
    e.dispatchEvent(new Event('input', { bubbles: true }));
  },
};
true
"""


class StepFailed(Exception):
    pass


def report(line: str) -> None:
    """Print a result line, and append it to GTFS_GARAGE_UI_TEST_LOG when set:
    on Windows the packaged app has no console to print to."""
    print(f"ui-test: {line}", flush=True)
    log = os.environ.get("GTFS_GARAGE_UI_TEST_LOG")
    if log:
        with open(log, "a", encoding="utf-8") as out:
            out.write(f"ui-test: {line}\n")


class UiTest:
    def __init__(self, window, feed: str, evaluate: Callable[[str], object] | None = None):
        self.window = window
        self.feed = os.path.abspath(feed)
        self.evaluate = evaluate or window.evaluate_js
        self.failures: list[str] = []

    def js(self, script: str):
        return self.evaluate(script)

    def wait_until(self, condition: str, what: str, timeout: float | None = None) -> None:
        timeout = STEP_TIMEOUT_S if timeout is None else timeout
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                if self.js(f"(() => {{ try {{ return !!({condition}); }} catch (e) {{ return false; }} }})()"):
                    return
            except Exception:  # noqa: BLE001 - the page may be between navigations
                pass
            time.sleep(0.25)
        raise StepFailed(f"{what} (waited {timeout:.0f}s; page at {self.js('location.search') or '/'})")

    def step(self, name: str, action: Callable[[], None]) -> bool:
        try:
            action()
        except StepFailed as exc:
            self.failures.append(f"{name}: {exc}")
            report(f"FAILED - {name}: {exc}")
            return False
        except Exception as exc:  # noqa: BLE001 - report every failure as a step result
            self.failures.append(f"{name}: {exc!r}")
            report(f"FAILED - {name}: {exc!r}")
            return False
        report(f"ok - {name}")
        return True

    # Each step follows from the previous one, so the run stops at the first failure.
    def run(self) -> int:
        steps = [
            ("the window shows the load dialog", self.load_dialog_opens),
            ("a local feed opens from its path", self.local_feed_opens),
            ("the overview describes the feed", self.overview_shows),
            ("Routes lists the feed's routes", self.routes_listed),
            ("a route opens with its map", self.route_opens),
            ("Files shows the rows of stops.txt", self.stops_table_opens),
        ]
        for name, action in steps:
            if not self.step(name, action):
                break
        return 1 if self.failures else 0

    def load_dialog_opens(self) -> None:
        self.wait_until(
            "document.readyState === 'complete' && !!document.querySelector('[data-el=\"layout\"]')",
            "the interface did not load",
        )
        self.js(HELPERS)
        self.wait_until("__uiTest.shown('[data-el=\"load-overlay\"]')", "the load dialog did not appear")

    def local_feed_opens(self) -> None:
        self.js(f"__uiTest.type('[data-el=\"path-input\"]', {json.dumps(self.feed)})")
        self.wait_until("!__uiTest.el('[data-el=\"load-path-btn\"]').disabled", "the Load button stayed disabled")
        self.js("__uiTest.el('[data-el=\"load-path-btn\"]').click()")
        self.wait_until("!__uiTest.shown('[data-el=\"load-overlay\"]')", "the feed did not load")
        name = os.path.basename(self.feed.rstrip("/\\"))
        self.wait_until(
            f"__uiTest.text('[data-el=\"source-label\"]').includes({json.dumps(name)})",
            "the toolbar does not name the opened feed",
        )
        # Helpers live on the page; a navigation while loading would drop them.
        self.js(HELPERS)

    def overview_shows(self) -> None:
        self.wait_until("location.search.includes('view=overview')", "the overview did not open")
        self.wait_until(
            "__uiTest.text('[data-el=\"screen-pane\"] :is(h1, h2)').length > 0", "the overview has no title"
        )

    def routes_listed(self) -> None:
        if not self.js("__uiTest.clickText('[data-el=\"explore-tab\"]', 'Routes')"):
            raise StepFailed("no Routes tab")
        self.wait_until("__uiTest.count('[data-el=\"screen-pane\"] tr.route-row') > 0", "no routes are listed")

    def route_opens(self) -> None:
        self.js("__uiTest.el('[data-el=\"screen-pane\"] tr.route-row').click()")
        self.wait_until("location.search.includes('view=route&')", "the route did not open")
        self.wait_until("__uiTest.text('[data-el=\"screen-pane\"] :is(h1, h2)').length > 0", "the route has no title")
        self.wait_until(
            "__uiTest.el('[data-el=\"map-pane\"]').getBoundingClientRect().width > 0"
            " && !!__uiTest.el('[data-el=\"map\"] canvas')",
            "the map is not shown",
        )

    def stops_table_opens(self) -> None:
        self.js("__uiTest.el('[data-el=\"mode-files\"]').click()")
        self.wait_until("__uiTest.count('[data-el=\"sidebar\"] .table-tab') > 0", "Files lists no files")
        if not self.js("__uiTest.clickText('[data-el=\"sidebar\"] .table-tab', 'stops')"):
            raise StepFailed("no stops file is listed")
        self.wait_until("location.search.includes('table=stops')", "stops.txt did not open")
        self.wait_until("__uiTest.count('[data-el=\"table-scroll\"] tbody tr') > 0", "stops.txt shows no rows")


def start(window, feed: str, close: Callable[[int], None]) -> None:
    """Run the test once the window has loaded, then close the app with its
    result as the exit code."""

    def watchdog() -> None:
        time.sleep(WATCHDOG_S)
        report(f"FAILED - the run did not finish within {WATCHDOG_S}s")
        os._exit(3)

    def run() -> None:
        if not window.events.loaded.wait(STEP_TIMEOUT_S):
            report("FAILED - the window did not load its page")
            close(1)
            return
        code = UiTest(window, feed).run()
        report(f"{'passed' if code == 0 else 'failed'}; closing the app")
        close(code)

    threading.Thread(target=watchdog, daemon=True).start()
    threading.Thread(target=run, daemon=True).start()
