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
"""The desktop app: the same server as `gtfs-garage`, shown in a native window.

pywebview is imported only inside `main`, so the rest of this module - and the
self-test the packaged app runs in CI - works without it.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from importlib import resources
from pathlib import Path

import uvicorn

from gtfs_garage import __version__
from gtfs_garage.desktop import updates
from gtfs_garage.quality.saved_guides import guides_directory
from gtfs_garage.server.app import create_app, frontend_is_built
from gtfs_garage_core.tiles import find_tippecanoe

HOST = "127.0.0.1"
STARTUP_TIMEOUT_S = 30
TITLE = "GTFS Garage"


def free_port() -> int:
    # A fixed port would collide with a second copy of the app or a CLI run on 8811.
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((HOST, 0))
        return sock.getsockname()[1]


def start_server(feed: str | None, workdir: str | None = None) -> tuple[uvicorn.Server, threading.Thread, str]:
    # The window has no command line to pass --quality or --tour-studio, so the
    # app always has both.
    app = create_app(feed, workdir=workdir, quality=True, tour_studio=True)
    port = free_port()
    server = uvicorn.Server(uvicorn.Config(app, host=HOST, port=port, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + STARTUP_TIMEOUT_S
    while not server.started:
        if not thread.is_alive() or time.monotonic() > deadline:
            raise RuntimeError("the local server did not start")
        time.sleep(0.05)
    return server, thread, f"http://{HOST}:{port}"


def stop_server(server: uvicorn.Server, thread: threading.Thread) -> None:
    # Let uvicorn run its shutdown so the workspace is released.
    server.should_exit = True
    thread.join(timeout=10)


def credits_html() -> str:
    return resources.files("gtfs_garage.desktop").joinpath("credits.html").read_text(encoding="utf-8")


def fetch(url: str) -> bytes:
    # An error status is a failed check, not a crash, so every check still reports.
    try:
        return urllib.request.urlopen(url, timeout=60).read()
    except urllib.error.HTTPError:
        return b""


def use_system_certificates() -> bool:
    """Verify HTTPS (update checks, feeds loaded by URL) with the operating
    system's trust store. A packaged Python otherwise looks for certificates
    where the build machine kept them, and every HTTPS request fails."""
    try:
        import truststore
    except ImportError:
        return False
    truststore.inject_into_ssl()
    return True


def self_test(feed: str) -> int:
    """Serve `feed` from this build and check the interface and the data answer,
    without opening a window. CI runs this against every packaged app."""
    failures = []
    # Only the packaged app must have it; a development install may not.
    if not use_system_certificates() and getattr(sys, "frozen", False):
        failures.append("HTTPS cannot use the system's certificates in this build")
    if not frontend_is_built():
        failures.append("the interface is missing from this build")
    # tippecanoe has no Windows build; there the map draws from the feed.
    if getattr(sys, "frozen", False) and sys.platform != "win32" and find_tippecanoe() is None:
        failures.append("tippecanoe is missing from this build, so it cannot build map tiles")
    with tempfile.TemporaryDirectory(prefix="gtfs-garage-self-test-") as workdir:
        server, thread, url = start_server(feed, workdir=workdir)
        try:
            page = fetch(url + "/").decode("utf-8")
            if "<title>GTFS Garage</title>" not in page:
                failures.append("the interface page did not load")
            tables = json.loads(fetch(url + "/api/tables") or b"{}")
            if not tables.get("tables"):
                failures.append("the feed loaded with no tables")
            stops = fetch(url + "/api/geojson/stops")
            if b'"Feature"' not in stops:
                failures.append("the map data had no stops")
            config = json.loads(fetch(url + "/api/config") or b"{}")
            if not config.get("validation"):
                failures.append("the Quality screen cannot validate in this build")
            if not config.get("tour_studio") or b"<title>GTFS Garage</title>" not in fetch(url + "/studio"):
                failures.append("the Tour Studio is missing from this build")
            if "Maintained with" not in credits_html():
                failures.append("the About text is missing from this build")
        finally:
            stop_server(server, thread)
    for failure in failures:
        print(f"self-test: {failure}", file=sys.stderr)
    if not failures:
        print(f"self-test: GTFS Garage {__version__} served {feed}")
    return 1 if failures else 0


def downloads_folder() -> Path:
    folder = Path.home() / "Downloads"
    return folder if folder.is_dir() else Path(tempfile.gettempdir())


def reveal(path: Path) -> None:
    """Hand a downloaded release to the system: macOS mounts the disk image,
    Windows and Linux open the folder it was saved to."""
    if sys.platform == "darwin":
        subprocess.run(["open", str(path)], check=False)
    elif sys.platform.startswith("win"):
        os.startfile(path.parent)  # type: ignore[attr-defined]
    else:
        subprocess.run(["xdg-open", str(path.parent)], check=False)


def saved_tours_folder(server: uvicorn.Server) -> Path:
    return guides_directory(server.config.app.state.workspace)


def open_folder(folder: Path) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    if sys.platform == "darwin":
        subprocess.run(["open", str(folder)], check=False)
    elif sys.platform.startswith("win"):
        os.startfile(folder)  # type: ignore[attr-defined]
    else:
        subprocess.run(["xdg-open", str(folder)], check=False)


INSTALL_STEPS = {
    "darwin": "Drag GTFS Garage to Applications to replace this version, then open it again.",
    "win32": "Quit GTFS Garage, extract the zip over the folder it runs from, then open it again.",
    "linux": "Quit GTFS Garage, extract the archive over the folder it runs from, then open it again.",
}


def allow_folder_inputs_on_macos() -> None:
    """pywebview's macOS panel for <input type="file"> ignores `webkitdirectory`
    and only lets files be chosen, so "Choose a folder" could pick nothing. For
    a folder input, show a folder panel instead; WebKit expands the folder into
    its files as Safari does. Other inputs keep pywebview's panel."""
    import AppKit
    import objc
    from webview.platforms import cocoa

    delegate = cocoa.BrowserView.BrowserDelegate
    files_panel = delegate.webView_runOpenPanelWithParameters_initiatedByFrame_completionHandler_.callable

    class BrowserDelegate(objc.Category(delegate)):
        def webView_runOpenPanelWithParameters_initiatedByFrame_completionHandler_(
            self, webview, param, frame, handler
        ):
            if not param.allowsDirectories():
                files_panel(self, webview, param, frame, handler)
                return
            panel = AppKit.NSOpenPanel.openPanel()
            panel.setCanChooseDirectories_(True)
            panel.setCanChooseFiles_(False)
            panel.setAllowsMultipleSelection_(False)
            handler(panel.URLs() if panel.runModal() == AppKit.NSModalResponseOK else None)


def exit_cleanly_on_quit_on_macos(cleanup) -> object:
    """Quitting a macOS app (Cmd-Q, Quit in the Dock) ends in AppKit calling C
    `exit()` without returning to Python. `exit()` then runs DuckDB's C++
    destructors after the interpreter is gone, which aborts, and macOS reports
    that the app quit unexpectedly. AppKit announces the quit just before, so
    clean up then and leave without running those destructors.

    `cleanup` returns the exit code. Returns the observer, which must be kept
    alive."""
    import AppKit

    def will_terminate(_notification) -> None:
        code = cleanup()
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(code or 0)

    return AppKit.NSNotificationCenter.defaultCenter().addObserverForName_object_queue_usingBlock_(
        AppKit.NSApplicationWillTerminateNotification, None, None, will_terminate
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="gtfs-garage-desktop", description="GTFS Garage in its own window.")
    parser.add_argument("feed", nargs="?", help="GTFS zip file or extracted folder to open.")
    parser.add_argument("--self-test", metavar="FEED", help="serve FEED without a window, check it and exit")
    # Opens the real window, clicks through it and exits with the result; CI runs it.
    parser.add_argument("--ui-test", metavar="FEED", help=argparse.SUPPRESS)
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    # Older macOS passes a -psn_ argument to apps opened from Finder.
    args, _ = parser.parse_known_args(argv)

    if args.self_test:
        return self_test(args.self_test)
    if args.ui_test and os.environ.get("GTFS_GARAGE_UI_TEST_LOG"):
        from gtfs_garage.desktop.ui_test import send_output_to

        send_output_to(os.environ["GTFS_GARAGE_UI_TEST_LOG"])

    def progress(line: str) -> None:
        # How far a UI test got, for a failure that leaves no traceback.
        if args.ui_test:
            print(f"ui-test: {line}", flush=True)

    use_system_certificates()

    import webview
    from webview.menu import Menu, MenuAction, MenuSeparator

    if args.ui_test:
        logging.getLogger("pywebview").setLevel(logging.DEBUG)
    progress("pywebview imported")

    if sys.platform == "darwin":
        allow_folder_inputs_on_macos()
    # A UI test starts from an empty workdir, so the load dialog opens and the
    # user's own feeds are untouched.
    workdir = tempfile.mkdtemp(prefix="gtfs-garage-ui-test-") if args.ui_test else None
    server, thread, url = start_server(None if args.ui_test else args.feed, workdir=workdir)
    progress(f"serving the interface at {url}")
    exit_code = 0

    def shut_down() -> int:
        stop_server(server, thread)
        if workdir:
            shutil.rmtree(workdir, ignore_errors=True)
        return exit_code

    if sys.platform == "darwin":
        quit_observer = exit_cleanly_on_quit_on_macos(shut_down)  # noqa: F841
    window = webview.create_window(f"{TITLE} {__version__}", url, width=1400, height=900, min_size=(900, 600))

    def alert(message: str) -> None:
        window.evaluate_js(f"alert({json.dumps(message)})")

    def check_for_updates() -> None:
        # Off the main thread: the check and the download are network calls.
        def run() -> None:
            try:
                update = updates.check(__version__)
                if update is None:
                    alert(f"GTFS Garage {__version__} is the latest version.")
                    return
                accepted = window.create_confirmation_dialog(
                    "Update available",
                    f"GTFS Garage {update.version} is available (you have {__version__}). Download and install it now?",
                )
                if not accepted:
                    return
                saved = updates.download(update, downloads_folder())
                reveal(saved)
                platform_key = "win32" if sys.platform.startswith("win") else sys.platform
                alert(
                    f"Saved {saved.name} to {saved.parent}. {INSTALL_STEPS.get(platform_key, INSTALL_STEPS['linux'])}"
                )
            except updates.UpdateError as exc:
                alert(str(exc))

        threading.Thread(target=run, daemon=True).start()

    def show_about() -> None:
        page = f"<h3 style='font-family:sans-serif;text-align:center'>{TITLE} {__version__}</h3>" + credits_html()
        webview.create_window(f"About {TITLE}", html=page, width=420, height=260, resizable=False)

    # The Tour Studio saves tours to the workdir, which lives in a cache folder
    # nobody would find otherwise.
    tours = Menu("Tours", [MenuAction("Show Saved Tours", lambda: open_folder(saved_tours_folder(server)))])
    if sys.platform == "darwin":
        # macOS has its own About panel, which shows credits.html from the app's
        # Resources; items under the '__app__' title join that application menu.
        menu = [Menu("__app__", [MenuAction("Check for Updates…", check_for_updates)]), tours]
    else:
        menu = [
            tours,
            Menu(
                "Help",
                [
                    MenuAction("Check for Updates…", check_for_updates),
                    MenuSeparator(),
                    MenuAction(f"About {TITLE}", show_about),
                ],
            ),
        ]

    # Windows loads a window icon only from an .ico and crashes on a PNG; given
    # none, pywebview uses the executable's own icon, which is that .ico.
    icon = None if sys.platform.startswith("win") else str(resources.files("gtfs_garage.desktop") / "gtfs-garage.png")
    if args.ui_test:
        from gtfs_garage.desktop import ui_test

        def close(code: int) -> None:
            nonlocal exit_code
            exit_code = code
            if sys.platform == "darwin":
                # Quit as Cmd-Q does, the path that used to crash.
                import AppKit

                AppKit.NSApp.performSelectorOnMainThread_withObject_waitUntilDone_("terminate:", None, False)
            else:
                window.destroy()

        ui_test.start(window, args.ui_test, close)

    progress("opening the window")
    try:
        webview.start(menu=menu, icon=icon)
    finally:
        shut_down()
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
