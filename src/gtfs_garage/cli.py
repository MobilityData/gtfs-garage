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
"""Command line entry point: `gtfs-garage <feed>` serves the browser UI."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
import threading
import webbrowser

import uvicorn

from gtfs_garage import __version__
from gtfs_garage_core.feed import GtfsFeed, GtfsLoadError
from gtfs_garage_core.tiles import MAP_DIR, MapBuildError, MapUnavailable, find_tippecanoe, record_map
from gtfs_garage_core.workspace import DEFAULT_KEEP as DEFAULT_WORKDIR_KEEP
from gtfs_garage_core.workspace import Workspace
from gtfs_garage.server.app import (
    BASEMAP_ENV_VAR,
    BUILD_COMMAND,
    QUALITY_ENV_VAR,
    TOUR_STUDIO_ENV_VAR,
    REOPEN_LATEST,
    create_app,
    frontend_is_built,
)

DEFAULT_PORT = 8811
DEFAULT_HOST = "127.0.0.1"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="gtfs-garage",
        description="Browse a GTFS feed locally: cross-referenced tables, filters and a map.",
    )
    parser.add_argument(
        "feed",
        nargs="?",
        help="GTFS zip file or an extracted GTFS folder. Omit to choose one in the browser.",
    )
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"default: {DEFAULT_HOST}")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"default: {DEFAULT_PORT}")
    parser.add_argument("--no-browser", action="store_true", help="do not open a browser tab on start")
    parser.add_argument(
        "--basemap",
        default=None,
        metavar="NAME|URL",
        help=(
            "map backdrop: openfreemap (default), esri, osm, carto, none, "
            "or a tile template or style URL. Also read from $" + BASEMAP_ENV_VAR
        ),
    )
    parser.add_argument(
        "--no-parquet",
        action="store_true",
        help=(
            "read the CSVs in place instead of rewriting the feed as Parquet at load. "
            "Opening is a little quicker; every query afterwards is much slower and the "
            "extracted feed stays on disk in full"
        ),
    )
    parser.add_argument(
        "--workdir",
        metavar="DIR",
        default=None,
        help=(
            "put everything this run writes - the extracted feed, the Parquet it is "
            "converted to, anything uploaded or downloaded - under DIR. A feed in DIR "
            "reopens without being fetched or converted again. Without this a shared "
            "directory under the platform cache is used, which is kept just the same"
        ),
    )
    parser.add_argument(
        "--workdir-keep",
        type=int,
        default=DEFAULT_WORKDIR_KEEP,
        metavar="N",
        help=(
            f"how many feeds the workdir holds before the oldest is dropped "
            f"(default: {DEFAULT_WORKDIR_KEEP}). 1 drops the previous feed as soon as "
            f"a new one loads; 0 keeps every feed"
        ),
    )
    parser.add_argument(
        "--reopen",
        nargs="?",
        const=REOPEN_LATEST,
        metavar="ID",
        default=None,
        help=(
            "serve a feed the workdir already holds instead of opening one from source. "
            "Bare, it takes the most recently loaded; ID picks one, as the Options menu "
            "lists them. There is nothing to download, unzip or convert, so it is "
            "near-instant"
        ),
    )
    parser.add_argument(
        "--no-reopen",
        action="store_true",
        help=(
            "start with no feed even if the workdir names one to open. A workdir "
            "names one when a feed is marked 'open at startup' in the Options menu; "
            "this ignores that for one run"
        ),
    )
    parser.add_argument(
        "--quality",
        action="store_true",
        help=(
            "show the Quality screen and let it validate the open feed with "
            "gtfs-validator. Off by default; for local runs only. "
            "Also read from $" + QUALITY_ENV_VAR
        ),
    )
    parser.add_argument(
        "--tour-studio",
        action="store_true",
        help=(
            "show the Tour Studio, for writing Quality tours, and allow saving and "
            "removing tours and demos through the API. Implies --quality. Off by "
            "default. Also read from $" + TOUR_STUDIO_ENV_VAR
        ),
    )
    parser.add_argument(
        "--export",
        metavar="DIR",
        help=(
            "convert the feed to Parquet in DIR and exit instead of serving. "
            "One file per table, every column text, which is what a browser "
            "reads over range requests"
        ),
    )
    map_group = parser.add_mutually_exclusive_group()
    map_group.add_argument(
        "--map",
        dest="map",
        action="store_true",
        default=None,
        help=(
            "with --export, also build the map tiles (routes.pmtiles, stops.pmtiles) "
            "into DIR/map, and fail if tippecanoe is missing. By default they are "
            "built when tippecanoe is installed"
        ),
    )
    map_group.add_argument("--no-map", dest="map", action="store_false", help="with --export, skip the map tiles")
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    return parser


def _export(feed_path: str | None, destination: str, workdir: str | None = None, map_tiles: bool | None = None) -> int:
    """Write the feed out as Parquet, the artifact a browser can query."""
    if not feed_path:
        print("error: --export needs a feed to convert", file=sys.stderr)
        return 1

    # A zip still has to be unpacked somewhere, so an export honours --workdir
    # for the same reason a server does: the user should know where that went.
    # Without one it takes a directory of its own rather than the kept default:
    # the answer is the Parquet in `destination`, and an export should neither
    # leave a copy behind nor evict a feed a server is keeping.
    workspace = Workspace.resolve(workdir) if workdir else Workspace.ephemeral()
    try:
        feed = GtfsFeed(feed_path, optimise=False, slot=workspace.slot(feed_path))
    except GtfsLoadError as exc:
        workspace.close()
        print(f"error: {exc}", file=sys.stderr)
        return 1

    wanted = map_tiles is not False and (map_tiles or find_tippecanoe() is not None)
    tiles = None
    try:
        written = feed.export_parquet(Path(destination))
        if wanted:
            try:
                # Forced: DIR may hold an earlier export of another feed.
                tiles = feed.build_map(Path(destination) / MAP_DIR, force=True)
            except (MapUnavailable, MapBuildError) as exc:
                print(f"error: {exc}", file=sys.stderr)
                return 1
            record_map(Path(destination), tiles, MAP_DIR)
    finally:
        feed.close()
        workspace.close()

    total = sum(f.stat().st_size for f in written)
    tables = [f for f in written if f.suffix == ".parquet"]
    print(f"wrote {len(tables)} tables and a manifest to {destination} ({total / 1_000_000:.1f} MB)")
    if tiles:
        print(
            f"built the map in {tiles.seconds:.1f} s: {tiles.route_features} route lines, {tiles.stop_features} stops"
        )
        if tiles.dropped_stops or tiles.dropped_shape_points:
            print(
                f"left off the map: {tiles.dropped_stops} stops and {tiles.dropped_shape_points} shape points"
                " with impossible coordinates"
            )
    elif map_tiles is None:
        print("no map tiles: install tippecanoe (pip install tippecanoe) to build them, or pass --no-map")
    return 0


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    if args.export:
        return _export(args.feed, args.export, args.workdir, args.map)

    if args.map is not None:
        print("error: --map and --no-map go with --export", file=sys.stderr)
        return 1

    if args.feed and args.reopen:
        print("error: give a feed or --reopen, not both", file=sys.stderr)
        return 1

    if args.reopen and args.no_reopen:
        print("error: --reopen names a feed to open and --no-reopen opens none", file=sys.stderr)
        return 1

    try:
        app = create_app(
            args.feed,
            args.basemap,
            optimise=not args.no_parquet,
            workdir=args.workdir,
            workdir_keep=args.workdir_keep,
            reopen=args.reopen,
            open_startup=not args.no_reopen,
            quality=True if args.quality else None,
            tour_studio=True if args.tour_studio else None,
        )
    except GtfsLoadError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if not frontend_is_built():
        print(
            f"warning: the frontend has not been built, so only the API will respond.\n"
            f"         build it with: {BUILD_COMMAND}",
            file=sys.stderr,
        )

    url = f"http://{args.host}:{args.port}"
    workspace = app.state.workspace
    print(f"GTFS Garage running at {url}")
    # Said out loud, every run. Not knowing where a four gigabyte feed landed is
    # the problem --workdir exists to solve, and a flag nobody is told about
    # does not solve it.
    # Kept now, so the line says what the ceiling is rather than whether there
    # is one: a directory that survives every run is a directory worth knowing
    # the size rule of.
    limit = f"newest {workspace.keep} kept" if workspace.keep else "every feed kept"
    print(f"Workdir: {workspace.path} ({limit})")
    if not args.no_browser:
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()

    uvicorn.run(app, host=args.host, port=args.port)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
