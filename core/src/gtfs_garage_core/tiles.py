"""Map tiles for a feed: the PMTiles the Mobility Database map reads.

`build_map` writes `routes.pmtiles`, `stops.pmtiles` and `routes.json` with the
files, layers and properties mobility-feed-api's `pmtiles_builder` produces, so
either map can draw either's tiles. It reads the feed through a DuckDB
connection on which each table is a view, so a feed opened from its CSVs and
one opened from Parquet give the same tiles.

The features are built in SQL and written as line-delimited GeoJSON, which
tippecanoe reads in parallel. tippecanoe itself is a separate program: the
`tippecanoe` package on PyPI ships it for Linux and macOS, and `find_tippecanoe`
says when it is missing rather than failing halfway.

Left out against the catalog's tiles: `trip_ids` on routes, and `stop_desc` and
`zone_id` on stops. No map reads them, and on a national feed `trip_ids` alone
is most of the routes file.

Stops far from the rest - no other stop within about 500 km, which is what a
mistyped coordinate looks like - stay in the tiles with `far: true`, for a map
to hide or show. Route lines leave out points that far from every other stop,
so one bad point does not draw a line across half the globe. `stop_spread`
gives the extent of the rest and the list of far stops.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Mapping

from gtfs_garage_core import __version__
from gtfs_garage_core.convert import MANIFEST, sql_ident, sql_path

ROUTES_FILE = "routes.pmtiles"
STOPS_FILE = "stops.pmtiles"
ROUTES_JSON = "routes.json"
# Where an exported dataset keeps its tiles, beside the Parquet.
MAP_DIR = "map"
# Describes a build, and is what makes a second build of the same feed a no-op.
MAP_MANIFEST = "map.json"
# The layer names the Mobility Database map reads, which tippecanoe derived from
# the catalog builder's file names (`routes-output.geojson`).
ROUTES_LAYER = "routesoutput"
STOPS_LAYER = "stopsoutput"

# Bump when the tiles change in a way an earlier build should not be reused for.
MAP_VERSION = 3

# Points no map should draw: off the globe, or at 0,0 - a blank read as zero.
VALID_POINT = "{lat} BETWEEN -90 AND 90 AND {lon} BETWEEN -180 AND 180 AND NOT ({lat} = 0 AND {lon} = 0)"

# A stop is far from the rest when no other stop is within about 500 km: none
# in its 5-degree cell or the eight around it. Only in feeds with enough stops
# for that to mean something; the list a reader sees is capped.
FAR_CELL_DEGREES = 5
FAR_MIN_STOPS = 20
FAR_LIST_LIMIT = 100

# Six decimals is about 10 cm, finer than any tile draws.
COORD_PRECISION = 6

# Zoom levels guessed from the data (`-zg`), as the catalog builder does. Where
# a tile would be too large - a national feed's network seen whole - the
# densest features are left out of that zoom and drawn from the next. The
# catalog builder lifts the size limit instead, and a national feed then fails
# outright: tippecanoe exits 110 having written no zoom at all. `-P` reads the
# line-delimited input in parallel.
# Where the desktop app's build puts tippecanoe, inside the bundle PyInstaller unpacks.
TIPPECANOE_BUNDLE_DIR = "tippecanoe/bin"
TIPPECANOE_ARGS = ["--force", "-zg", "--drop-densest-as-needed", "--extend-zooms-if-still-dropping", "-P", "--quiet"]


class MapUnavailable(RuntimeError):
    """The map cannot be built here: tippecanoe is not installed."""


class MapBuildError(RuntimeError):
    """tippecanoe failed on a feed's features."""


class MapCancelled(MapBuildError):
    """The build was stopped through its `cancel` event."""


@dataclass
class StopSpread:
    """Where a feed's stops are: the extent of all but the far ones, and those."""

    # [west, south, east, north], or None with no placeable stops.
    bounds: list[float] | None = None
    far_stop_count: int = 0
    # At most FAR_LIST_LIMIT: {stop_id, stop_name, lat, lon}.
    far_stops: list[dict] = field(default_factory=list)


@dataclass
class MapTiles:
    """What `build_map` wrote, relative to its destination."""

    routes: str | None
    stops: str | None
    routes_json: str
    route_features: int
    stop_features: int
    # Stops and shape points left off the map for impossible coordinates.
    dropped_stops: int = 0
    dropped_shape_points: int = 0
    # Shape points left out of route lines for being far from every stop.
    far_shape_points: int = 0
    spread: StopSpread = field(default_factory=StopSpread)
    seconds: float = 0.0
    reused: bool = False
    timings: dict[str, float] = field(default_factory=dict)

    def as_dict(self) -> dict:
        return asdict(self)


def find_tippecanoe() -> str | None:
    """The tippecanoe program: the one a packaged app carries, on PATH, or beside this Python, where pip puts it."""
    name = "tippecanoe.exe" if sys.platform == "win32" else "tippecanoe"
    bundle = getattr(sys, "_MEIPASS", None)
    if bundle:
        bundled = Path(bundle) / TIPPECANOE_BUNDLE_DIR / name
        if bundled.exists():
            return str(bundled)
    found = shutil.which("tippecanoe")
    if found:
        return found
    beside = Path(sys.executable).parent / name
    return str(beside) if beside.exists() else None


def read_map(destination: Path) -> MapTiles | None:
    """A previous build in `destination`, if it is complete and current."""
    try:
        data = json.loads((destination / MAP_MANIFEST).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if data.get("version") != MAP_VERSION:
        return None
    files = [data.get("routes"), data.get("stops"), data.get("routes_json")]
    if not all((destination / name).exists() for name in files if name):
        return None
    return MapTiles(
        routes=data.get("routes"),
        stops=data.get("stops"),
        routes_json=data.get("routes_json", ROUTES_JSON),
        route_features=int(data.get("route_features", 0)),
        stop_features=int(data.get("stop_features", 0)),
        dropped_stops=int(data.get("dropped_stops", 0)),
        dropped_shape_points=int(data.get("dropped_shape_points", 0)),
        far_shape_points=int(data.get("far_shape_points", 0)),
        spread=_spread_of(data.get("spread")),
        seconds=float(data.get("seconds", 0.0)),
        reused=True,
    )


def _spread_of(data) -> StopSpread:
    if not isinstance(data, dict):
        return StopSpread()
    return StopSpread(
        bounds=data.get("bounds"),
        far_stop_count=int(data.get("far_stop_count", 0)),
        far_stops=list(data.get("far_stops") or []),
    )


def stop_spread(con, tables: Mapping[str, list[str]]) -> StopSpread:
    """The extent of a feed's stops and the ones far from the rest, without building tiles."""
    sql = _MapSql(con, tables)
    try:
        sql.prepare_stops()
        return sql.spread()
    finally:
        sql.drop()


def build_map(
    con,
    tables: Mapping[str, list[str]],
    destination: Path,
    *,
    force: bool = False,
    tippecanoe: str | None = None,
    cancel: threading.Event | None = None,
) -> MapTiles:
    """Write the feed's map tiles into `destination`.

    `con` holds one view per table and `tables` names their columns, as
    `GtfsFeed` keeps them. A build already in `destination` is returned as it
    is unless `force`. A feed with no route geometry gets stops alone, and one
    with no placeable stops gets neither file - the map then has nothing to
    draw from tiles, which `MapTiles` says with a None.

    Raises `MapUnavailable` without tippecanoe, and `MapBuildError` when it
    fails; nothing is left in `destination` that `read_map` would accept.

    Setting `cancel` stops the build at its next step and kills tippecanoe,
    raising `MapCancelled`. A query already running is stopped by interrupting
    `con`, which is the caller's to do. `con` is no longer read once the
    GeoJSON is written: tippecanoe reads the files.
    """
    if not force:
        existing = read_map(destination)
        if existing:
            return existing
    program = tippecanoe or find_tippecanoe()
    if not program:
        raise MapUnavailable("tippecanoe is not installed: pip install tippecanoe, or put it on PATH")

    destination.mkdir(parents=True, exist_ok=True)
    (destination / MAP_MANIFEST).unlink(missing_ok=True)
    started = time.perf_counter()
    timings: dict[str, float] = {}

    def timed(name: str, step):
        if cancel is not None and cancel.is_set():
            raise MapCancelled("The map build was cancelled.")
        at = time.perf_counter()
        result = step()
        timings[name] = round(time.perf_counter() - at, 3)
        return result

    sql = _MapSql(con, tables)
    routes_input = destination / "routes.geojsonl"
    stops_input = destination / "stops.geojsonl"
    try:
        timed("stops", sql.prepare_stops)
        spread = timed("spread", sql.spread)
        timed("stop_routes", sql.prepare_stop_routes)
        route_features = timed("route_features", lambda: sql.write_routes(routes_input))
        stop_features = timed("stop_features", lambda: sql.write_stops(stops_input))
        timed("routes_json", lambda: sql.write_routes_json(destination / ROUTES_JSON))

        runs = []
        if route_features:
            runs.append(_tippecanoe(program, routes_input, destination / ROUTES_FILE, ROUTES_LAYER))
        if stop_features:
            runs.append(_tippecanoe(program, stops_input, destination / STOPS_FILE, STOPS_LAYER))
        timed("tippecanoe", lambda: _wait(runs, cancel))
    finally:
        sql.drop()
        routes_input.unlink(missing_ok=True)
        stops_input.unlink(missing_ok=True)

    tiles = MapTiles(
        routes=ROUTES_FILE if route_features else None,
        stops=STOPS_FILE if stop_features else None,
        routes_json=ROUTES_JSON,
        route_features=route_features,
        stop_features=stop_features,
        dropped_stops=sql.dropped_stops,
        dropped_shape_points=sql.dropped_shape_points,
        far_shape_points=sql.far_shape_points,
        spread=spread,
        seconds=round(time.perf_counter() - started, 3),
        timings=timings,
    )
    for stale, kept in ((ROUTES_FILE, tiles.routes), (STOPS_FILE, tiles.stops)):
        if not kept:
            (destination / stale).unlink(missing_ok=True)
    manifest = {"version": MAP_VERSION, "gtfs_garage": __version__, **tiles.as_dict()}
    manifest.pop("reused")
    (destination / MAP_MANIFEST).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return tiles


def record_map(dataset: Path, tiles: MapTiles, folder: str = MAP_DIR) -> None:
    """Name the tiles in the dataset's manifest, so a reader finds them without probing.

    A field a reader may ignore, so the manifest's version is unchanged.
    """
    path = dataset / MANIFEST
    try:
        manifest = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    manifest["map"] = {
        "routes": f"{folder}/{tiles.routes}" if tiles.routes else None,
        "stops": f"{folder}/{tiles.stops}" if tiles.stops else None,
        "routes_json": f"{folder}/{tiles.routes_json}",
        "version": MAP_VERSION,
    }
    path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


def _tippecanoe(program: str, source: Path, target: Path, layer: str) -> tuple[subprocess.Popen, Path, Path]:
    # Run beside the files with relative names: tippecanoe records its command
    # line in the tiles' metadata, which would otherwise publish local paths.
    env = {**os.environ, "PATH": str(Path(program).parent) + os.pathsep + os.environ.get("PATH", "")}
    command = [Path(program).name, "-o", target.name, "-l", layer, "-n", layer, "-N", "", *TIPPECANOE_ARGS, source.name]
    # Errors to a file rather than a pipe, so waiting can poll for a cancel
    # without a full pipe stalling tippecanoe.
    log = target.with_suffix(".log")
    with log.open("w", encoding="utf-8") as errors:
        process = subprocess.Popen(command, cwd=target.parent, env=env, stdout=subprocess.DEVNULL, stderr=errors)
    return process, target, log


def _wait(runs: list[tuple[subprocess.Popen, Path, Path]], cancel: threading.Event | None = None) -> None:
    """Wait for every run, so none is left writing; then fail on the first that failed."""
    try:
        cancel = cancel or threading.Event()
        while any(process.poll() is None for process, _, _ in runs):
            if cancel.wait(0.2):
                for process, _, _ in runs:
                    process.kill()
                    process.wait()
                raise MapCancelled("The map build was cancelled.")
        failures = []
        for process, target, log in runs:
            if process.returncode != 0:
                stderr = log.read_text(encoding="utf-8", errors="replace").strip()[-500:]
                failures.append(f"{target.name}: exit {process.returncode}: {stderr}")
        if failures:
            raise MapBuildError("tippecanoe failed - " + "; ".join(failures))
    finally:
        for _, _, log in runs:
            log.unlink(missing_ok=True)


STOP_PROPERTIES = ("stop_code", "stop_name", "stop_url", "wheelchair_boarding", "location_type")


class _MapSql:
    """The feature queries, written against whichever columns the feed has."""

    def __init__(self, con, tables: Mapping[str, list[str]]):
        self.con = con
        self.tables = tables
        self.temps: list[str] = []
        self.dropped_stops = 0
        self.dropped_shape_points = 0
        self.far_shape_points = 0
        # Whether the far rule applies to this feed; see FAR_MIN_STOPS.
        self.far_rule = False

    def has(self, table: str, *columns: str) -> bool:
        present = self.tables.get(table)
        return present is not None and all(c in present for c in columns)

    def text(self, table: str, column: str, alias: str) -> str:
        """A column as text, or '' for a feed without it."""
        if self.has(table, column):
            return f"COALESCE({alias}.{sql_ident(column)}, '')"
        return "''"

    def temp(self, name: str, query: str) -> None:
        self.con.execute(f"CREATE OR REPLACE TEMP TABLE {name} AS {query}")
        self.temps.append(name)

    def drop(self) -> None:
        for name in self.temps:
            self.con.execute(f"DROP TABLE IF EXISTS {name}")
        self.temps = []

    def prepare_stops(self) -> None:
        """Every stop with a position. Blank or unreadable coordinates leave a stop off the map."""
        if not self.has("stops", "stop_id", "stop_lat", "stop_lon"):
            # The same columns as a placed stop, so the later queries need no case of their own.
            blank = ", ".join(f"NULL::VARCHAR AS {c}" for c in STOP_PROPERTIES)
            self.temp(
                "_map_stops",
                f"SELECT NULL::VARCHAR AS stop_id, NULL::DOUBLE AS lat, NULL::DOUBLE AS lon, {blank},"
                " false AS far WHERE false",
            )
            self.temp("_map_near_cells", "SELECT NULL::BIGINT AS cy, NULL::BIGINT AS cx WHERE false")
            return
        extra = ", ".join(f"{self.text('stops', c, 's')} AS {c}" for c in STOP_PROPERTIES)
        self.temp(
            "_map_stops_placed",
            f"""
            SELECT * FROM (
                SELECT s.stop_id, TRY_CAST(s.stop_lat AS DOUBLE) AS lat, TRY_CAST(s.stop_lon AS DOUBLE) AS lon, {extra}
                FROM stops s
                WHERE s.stop_id IS NOT NULL
            )
            WHERE lat IS NOT NULL AND lon IS NOT NULL
            """,
        )
        placed = self.con.execute("SELECT count(*) FROM _map_stops_placed").fetchone()[0]
        cell = FAR_CELL_DEGREES
        self.temp(
            "_map_stops_valid",
            f"""
            SELECT *, floor(lat / {cell})::BIGINT AS cy, floor(lon / {cell})::BIGINT AS cx
            FROM _map_stops_placed WHERE {self._valid('_map_stops_placed')}
            """,
        )
        kept = self.con.execute("SELECT count(*) FROM _map_stops_valid").fetchone()[0]
        self.dropped_stops = placed - kept
        self.far_rule = kept >= FAR_MIN_STOPS
        # Each cell's stops, and those in it and the eight around it.
        self.temp(
            "_map_cells",
            """
            WITH cells AS (SELECT cy, cx, count(*) AS n FROM _map_stops_valid GROUP BY 1, 2)
            SELECT c.cy, c.cx, sum(d.n) AS around
            FROM cells c JOIN cells d ON abs(d.cy - c.cy) <= 1 AND abs(d.cx - c.cx) <= 1
            GROUP BY c.cy, c.cx
            """,
        )
        lonely = f"{self.far_rule} AND around = 1"
        self.temp(
            "_map_stops",
            f"""
            SELECT s.* EXCLUDE (cy, cx), COALESCE({self.far_rule} AND c.around = 1, false) AS far
            FROM _map_stops_valid s LEFT JOIN _map_cells c USING (cy, cx)
            """,
        )
        # Where a shape point may be: in or beside a cell of stops not far.
        self.temp(
            "_map_near_cells",
            f"""
            SELECT DISTINCT cy + dy AS cy, cx + dx AS cx
            FROM (SELECT cy, cx FROM _map_cells WHERE NOT ({lonely})),
                 (SELECT unnest([-1, 0, 1]) AS dy), (SELECT unnest([-1, 0, 1]) AS dx)
            """,
        )

    def spread(self) -> StopSpread:
        west, south, east, north = self.con.execute(
            "SELECT min(lon), min(lat), max(lon), max(lat) FROM _map_stops WHERE NOT far"
        ).fetchone()
        count = self.con.execute("SELECT count(*) FROM _map_stops WHERE far").fetchone()[0]
        far = self.con.execute(
            f"SELECT stop_id, stop_name, lat, lon FROM _map_stops WHERE far ORDER BY stop_id LIMIT {FAR_LIST_LIMIT}"
        ).fetchall()
        return StopSpread(
            bounds=None if west is None else [west, south, east, north],
            far_stop_count=count,
            far_stops=[{"stop_id": i, "stop_name": n, "lat": lat, "lon": lon} for i, n, lat, lon in far],
        )

    def _valid(self, alias: str) -> str:
        return VALID_POINT.format(lat=f"{alias}.lat", lon=f"{alias}.lon")

    def _near(self, alias: str) -> str:
        """A valid point not far from every stop."""
        if not self.far_rule:
            return "true"
        lat, lon, cell = f"{alias}.lat", f"{alias}.lon", FAR_CELL_DEGREES
        return (
            f"EXISTS (SELECT 1 FROM _map_near_cells n"
            f" WHERE n.cy = floor({lat} / {cell})::BIGINT AND n.cx = floor({lon} / {cell})::BIGINT)"
        )

    def has_trips(self) -> bool:
        return self.has("stop_times", "trip_id", "stop_id") and self.has("trips", "trip_id", "route_id")

    def prepare_stop_routes(self) -> None:
        """Which routes call at each stop: the one pass over stop_times the stops need."""
        if not self.has_trips():
            self.temp("_map_stop_routes", "SELECT NULL::VARCHAR AS stop_id, NULL::VARCHAR AS route_id WHERE false")
            return
        self.temp(
            "_map_stop_routes",
            """
            SELECT DISTINCT st.stop_id, t.route_id
            FROM stop_times st JOIN trips t ON st.trip_id = t.trip_id
            WHERE st.stop_id IS NOT NULL AND t.route_id IS NOT NULL
            """,
        )

    def _shape_lines(self) -> str | None:
        """(route_id, shape_id, coords) for every shape a route's trips use."""
        if not (
            self.has("trips", "route_id", "shape_id")
            and self.has("shapes", "shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence")
        ):
            return None
        self.temp(
            "_map_route_shapes",
            "SELECT DISTINCT route_id, shape_id FROM trips"
            " WHERE route_id IS NOT NULL AND shape_id IS NOT NULL AND shape_id <> ''",
        )
        self.temp(
            "_map_shape_lines",
            f"""
            SELECT shape_id,
                   list([round(lon, {COORD_PRECISION}), round(lat, {COORD_PRECISION})] ORDER BY seq, rn) AS coords
            FROM (
                SELECT shape_id,
                       TRY_CAST(shape_pt_lat AS DOUBLE) AS lat,
                       TRY_CAST(shape_pt_lon AS DOUBLE) AS lon,
                       TRY_CAST(shape_pt_sequence AS BIGINT) AS seq,
                       row_number() OVER () AS rn
                FROM shapes
                WHERE shape_id IN (SELECT shape_id FROM _map_route_shapes)
            ) p
            WHERE lat IS NOT NULL AND lon IS NOT NULL AND {self._valid("p")} AND {self._near("p")}
            GROUP BY shape_id
            HAVING count(*) >= 2
            """,
        )
        self.dropped_shape_points, self.far_shape_points = self.con.execute(f"""
            SELECT count(*) FILTER (WHERE NOT ({self._valid("p")})),
                   count(*) FILTER (WHERE {self._valid("p")} AND NOT ({self._near("p")}))
            FROM (
                SELECT TRY_CAST(shape_pt_lat AS DOUBLE) AS lat, TRY_CAST(shape_pt_lon AS DOUBLE) AS lon
                FROM shapes WHERE shape_id IN (SELECT shape_id FROM _map_route_shapes)
            ) p
            WHERE lat IS NOT NULL AND lon IS NOT NULL
            """).fetchone()
        return (
            "SELECT rs.route_id, rs.shape_id, l.coords"
            " FROM _map_route_shapes rs JOIN _map_shape_lines l USING (shape_id)"
        )

    def _path_lines(self) -> str | None:
        """(route_id, '', coords) for trips with no shape: their stops in order, once per distinct sequence.

        As the catalog builder does, trips of one route calling at the same
        stops in the same order are one line, drawn for the first of them.
        """
        if not (self.has_trips() and self.has("stop_times", "stop_sequence")):
            return None
        no_shape = "(t.shape_id IS NULL OR t.shape_id = '')" if self.has("trips", "shape_id") else "true"
        self.temp(
            "_map_paths",
            f"""
            SELECT route_id, stops, min(trip_id) AS trip_id
            FROM (
                SELECT t.route_id, st.trip_id,
                       list(st.stop_id ORDER BY TRY_CAST(st.stop_sequence AS BIGINT)) AS stops
                FROM stop_times st JOIN trips t ON st.trip_id = t.trip_id
                WHERE {no_shape} AND t.route_id IS NOT NULL AND st.stop_id IS NOT NULL
                GROUP BY t.route_id, st.trip_id
            )
            GROUP BY route_id, stops
            """,
        )
        return f"""
            SELECT route_id, '' AS shape_id,
                   list([round(s.lon, {COORD_PRECISION}), round(s.lat, {COORD_PRECISION})] ORDER BY p.i) AS coords
            FROM (
                SELECT route_id, trip_id, unnest(stops) AS stop_id, generate_subscripts(stops, 1) AS i
                FROM _map_paths
            ) p
            JOIN _map_stops s USING (stop_id)
            WHERE NOT s.far
            GROUP BY route_id, trip_id
            HAVING count(*) >= 2
        """

    def _agency_name(self) -> str:
        """The route's agency by name, as the catalog builder labels it."""
        if not self.has("agency", "agency_name"):
            return "COALESCE(r.agency_id, '')" if self.has("routes", "agency_id") else "''"
        if self.has("routes", "agency_id") and self.has("agency", "agency_id"):
            return "COALESCE(a.agency_name, r.agency_id, '')"
        # One agency and no ids to name it by: every route is that agency's.
        return "COALESCE((SELECT min(agency_name) FROM agency), '')"

    def write_routes(self, target: Path) -> int:
        if not self.has("routes", "route_id"):
            return 0
        parts = [q for q in (self._shape_lines(), self._path_lines()) if q]
        if not parts:
            return 0
        joined_agency = self.has("routes", "agency_id") and self.has("agency", "agency_id", "agency_name")
        properties = ", ".join(
            [
                f"'agency_name': {self._agency_name()}",
                "'route_id': r.route_id",
                "'shape_id': x.shape_id",
                *(
                    f"'{c}': {self.text('routes', c, 'r')}"
                    for c in ("route_short_name", "route_long_name", "route_type", "route_color", "route_text_color")
                ),
            ]
        )
        self.con.execute(f"""
            COPY (
                SELECT 'Feature' AS type,
                       {{'type': 'LineString', 'coordinates': x.coords}} AS geometry,
                       {{{properties}}} AS properties
                FROM ({' UNION ALL '.join(parts)}) x
                JOIN routes r ON r.route_id = x.route_id
                {"LEFT JOIN agency a ON a.agency_id = r.agency_id" if joined_agency else ""}
                ORDER BY x.route_id, x.shape_id
            ) TO {sql_path(target)} (FORMAT JSON)
        """)
        return self._count(target)

    def write_stops(self, target: Path) -> int:
        colors = "COALESCE(ro.route_color, '')" if self.has("routes", "route_color") else "''"
        routes_join = (
            "LEFT JOIN (SELECT route_id, route_color FROM routes) ro ON ro.route_id = sr.route_id"
            if self.has("routes", "route_id")
            else "LEFT JOIN (SELECT NULL::VARCHAR AS route_id, NULL::VARCHAR AS route_color WHERE false) ro ON false"
        )
        self.con.execute(f"""
            COPY (
                SELECT 'Feature' AS type,
                       {{
                         'type': 'Point',
                         'coordinates': [round(s.lon, {COORD_PRECISION}), round(s.lat, {COORD_PRECISION})]
                       }} AS geometry,
                       {{
                         'stop_id': s.stop_id,
                         'stop_code': s.stop_code,
                         'stop_name': s.stop_name,
                         'stop_url': s.stop_url,
                         'wheelchair_boarding': s.wheelchair_boarding,
                         'location_type': s.location_type,
                         'route_ids': COALESCE(r.route_ids, []::VARCHAR[]),
                         'route_colors': COALESCE(r.route_colors, []::VARCHAR[]),
                         'far': CASE WHEN s.far THEN true END
                       }} AS properties
                FROM _map_stops s
                LEFT JOIN (
                    SELECT sr.stop_id,
                           list(sr.route_id ORDER BY sr.route_id) AS route_ids,
                           list({colors} ORDER BY sr.route_id) FILTER (WHERE ro.route_id IS NOT NULL) AS route_colors
                    FROM _map_stop_routes sr {routes_join}
                    GROUP BY sr.stop_id
                ) r USING (stop_id)
                ORDER BY s.stop_id
            ) TO {sql_path(target)} (FORMAT JSON)
        """)
        return self._count(target)

    def write_routes_json(self, target: Path) -> None:
        """The route list the catalog's feed page reads beside the tiles."""
        routes = []
        if self.has("routes", "route_id"):
            columns = ", ".join(
                self.text("routes", c, "r")
                for c in ("route_short_name", "route_long_name", "route_type", "route_color", "route_text_color")
            )
            for route_id, short, long_, kind, color, text in self.con.execute(
                f"SELECT r.route_id, {columns} FROM routes r WHERE r.route_id IS NOT NULL"
            ).fetchall():
                routes.append(
                    {
                        "routeId": route_id,
                        "routeName": long_ or short or route_id,
                        "color": f"#{color}" if color else "#000000",
                        "textColor": f"#{text}" if text else "#FFFFFF",
                        "routeType": kind or "",
                    }
                )
        target.write_text(json.dumps(routes, ensure_ascii=False, indent=4), encoding="utf-8")

    @staticmethod
    def _count(target: Path) -> int:
        if not target.exists():
            return 0
        with target.open("rb") as handle:
            return sum(1 for line in handle if line.strip())
