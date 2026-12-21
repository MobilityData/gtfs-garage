"""Map tiles: the catalog's layers and properties, from CSV and Parquet alike."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from gtfs_garage.cli import main
from gtfs_garage_core.convert import MANIFEST
from gtfs_garage_core.feed import GtfsFeed
from gtfs_garage_core import tiles as tiles_module
from gtfs_garage_core.tiles import (
    MAP_MANIFEST,
    ROUTES_LAYER,
    STOPS_LAYER,
    MapUnavailable,
    build_map,
    find_tippecanoe,
)

DATA = Path(__file__).parent / "data"
TIPPECANOE = find_tippecanoe()

needs_tippecanoe = pytest.mark.skipif(TIPPECANOE is None, reason="tippecanoe is not installed")


def decode(path: Path) -> list[dict]:
    """Every feature of a PMTiles file at its highest zoom, with its layer."""
    program = Path(TIPPECANOE).with_name("tippecanoe-decode")
    out = subprocess.run([str(program), str(path)], capture_output=True, text=True, check=True).stdout
    collection = json.loads(out)
    features = []
    deepest = max(tile["properties"]["zoom"] for tile in collection["features"])
    for tile in collection["features"]:
        if tile["properties"]["zoom"] != deepest:
            continue
        for layer in tile["features"]:
            for feature in layer["features"]:
                features.append({"layer": layer["properties"]["layer"], **feature})
    return features


def properties(path: Path) -> list[dict]:
    return sorted((f["properties"] for f in decode(path)), key=lambda p: json.dumps(p, sort_keys=True))


@needs_tippecanoe
def test_writes_the_catalog_layers_and_properties(tmp_path):
    feed = GtfsFeed(DATA / "mini-gtfs")
    try:
        built = build_map(feed.con, feed.tables, tmp_path)
    finally:
        feed.close()

    assert (built.routes, built.stops) == ("routes.pmtiles", "stops.pmtiles")
    routes = decode(tmp_path / "routes.pmtiles")
    stops = decode(tmp_path / "stops.pmtiles")
    assert {f["layer"] for f in routes} == {ROUTES_LAYER}
    assert {f["layer"] for f in stops} == {STOPS_LAYER}

    route = next(f["properties"] for f in routes if f["properties"]["route_id"] == "R1")
    assert set(route) == {
        "agency_name",
        "route_id",
        "shape_id",
        "route_short_name",
        "route_long_name",
        "route_type",
        "route_color",
        "route_text_color",
    }
    assert route["shape_id"] == "SH1" and route["route_color"] == "FF0000"

    stop = next(f["properties"] for f in stops if f["properties"]["stop_id"] == "ST3")
    assert "stop_desc" not in stop and "zone_id" not in stop
    # tippecanoe stores lists as the text of a JSON list, which the map reads.
    assert json.loads(stop["route_ids"]) == sorted(json.loads(stop["route_ids"]))
    assert len(json.loads(stop["route_colors"])) == len(json.loads(stop["route_ids"]))

    listed = json.loads((tmp_path / "routes.json").read_text())
    assert {r["routeId"] for r in listed} == {"R1", "R2"}
    assert next(r for r in listed if r["routeId"] == "R1")["color"] == "#FF0000"


@needs_tippecanoe
def test_draws_a_trip_with_no_shape_along_its_stops_once_per_sequence(tmp_path):
    source = tmp_path / "feed"
    shutil.copytree(DATA / "mini-gtfs", source)
    # T3 and T4 run route R2 over the same stops with no shape, T5 over others.
    with (source / "trips.txt").open("a") as trips:
        trips.write("R2,S1,T4,0,\nR2,S1,T5,1,\n")
    with (source / "stop_times.txt").open("a") as times:
        times.write(
            "T3,10:05:00,10:05:00,ST3,2,,\n"
            "T4,11:00:00,11:00:00,ST2,1,,\nT4,11:05:00,11:05:00,ST3,2,,\n"
            "T5,12:00:00,12:00:00,ST3,1,,\nT5,12:05:00,12:05:00,ST1,2,,\n"
        )
    feed = GtfsFeed(source)
    try:
        built = build_map(feed.con, feed.tables, tmp_path / "map")
    finally:
        feed.close()

    # One line for R1's shape, and one per distinct sequence of R2's.
    assert built.route_features == 3
    unshaped = [f for f in decode(tmp_path / "map" / "routes.pmtiles") if f["properties"]["route_id"] == "R2"]
    assert unshaped and all(f["properties"]["shape_id"] == "" for f in unshaped)
    assert all(f["geometry"]["type"] == "LineString" for f in unshaped)


@needs_tippecanoe
def test_csv_and_parquet_give_the_same_tiles(tmp_path):
    feed = GtfsFeed(DATA / "explore-gtfs")
    try:
        build_map(feed.con, feed.tables, tmp_path / "from-csv")
        feed.export_parquet(tmp_path / "parquet")
    finally:
        feed.close()
    parquet = GtfsFeed(tmp_path / "parquet")
    try:
        build_map(parquet.con, parquet.tables, tmp_path / "from-parquet")
    finally:
        parquet.close()

    for name in ("routes.pmtiles", "stops.pmtiles"):
        assert properties(tmp_path / "from-csv" / name) == properties(tmp_path / "from-parquet" / name)
    assert (tmp_path / "from-csv" / "routes.json").read_text() == (
        tmp_path / "from-parquet" / "routes.json"
    ).read_text()


@needs_tippecanoe
def test_a_second_build_reuses_the_first(tmp_path):
    feed = GtfsFeed(DATA / "mini-gtfs")
    try:
        first = build_map(feed.con, feed.tables, tmp_path)
        second = build_map(feed.con, feed.tables, tmp_path)
        forced = build_map(feed.con, feed.tables, tmp_path, force=True)
    finally:
        feed.close()
    assert not first.reused and second.reused and not forced.reused
    assert json.loads((tmp_path / MAP_MANIFEST).read_text())["stop_features"] == first.stop_features


@needs_tippecanoe
def test_metadata_names_no_local_path(tmp_path):
    feed = GtfsFeed(DATA / "mini-gtfs")
    try:
        build_map(feed.con, feed.tables, tmp_path)
    finally:
        feed.close()
    program = Path(TIPPECANOE).with_name("tippecanoe-decode")
    header = subprocess.run(
        [str(program), "-c", str(tmp_path / "routes.pmtiles")], capture_output=True, text=True
    ).stdout
    assert str(tmp_path) not in header


@needs_tippecanoe
def test_stops_alone_for_a_feed_with_no_route_geometry(tmp_path):
    source = tmp_path / "feed"
    shutil.copytree(DATA / "mini-gtfs", source)
    (source / "stop_times.txt").unlink()
    (source / "shapes.txt").unlink()
    feed = GtfsFeed(source)
    try:
        built = build_map(feed.con, feed.tables, tmp_path / "map")
    finally:
        feed.close()
    assert built.routes is None and built.stops == "stops.pmtiles"
    assert not (tmp_path / "map" / "routes.pmtiles").exists()


@needs_tippecanoe
def test_a_feed_with_no_stop_positions_gets_no_tiles(tmp_path):
    source = tmp_path / "feed"
    shutil.copytree(DATA / "mini-gtfs", source)
    (source / "shapes.txt").unlink()
    (source / "stops.txt").write_text("stop_id,stop_name\nA,Alpha\nB,Beta\n", encoding="utf-8")
    feed = GtfsFeed(source)
    try:
        built = build_map(feed.con, feed.tables, tmp_path / "map")
    finally:
        feed.close()
    assert built.routes is None and built.stops is None
    assert built.stop_features == 0


def test_says_when_tippecanoe_is_missing(tmp_path, monkeypatch):
    monkeypatch.setattr(tiles_module, "find_tippecanoe", lambda: None)
    feed = GtfsFeed(DATA / "mini-gtfs")
    try:
        with pytest.raises(MapUnavailable):
            build_map(feed.con, feed.tables, tmp_path)
    finally:
        feed.close()
    assert not (tmp_path / MAP_MANIFEST).exists()


@needs_tippecanoe
def test_export_builds_the_map_and_names_it_in_the_manifest(tmp_path):
    assert main([str(DATA / "mini-gtfs"), "--export", str(tmp_path), "--map"]) == 0
    manifest = json.loads((tmp_path / MANIFEST).read_text())
    assert manifest["map"]["routes"] == "map/routes.pmtiles"
    assert (tmp_path / manifest["map"]["stops"]).exists()


def test_export_skips_the_map_when_asked(tmp_path):
    assert main([str(DATA / "mini-gtfs"), "--export", str(tmp_path), "--no-map"]) == 0
    assert "map" not in json.loads((tmp_path / MANIFEST).read_text())
    assert not (tmp_path / "map").exists()


@needs_tippecanoe
def test_server_builds_and_serves_the_tiles_by_range(tmp_path):
    import time

    from fastapi.testclient import TestClient

    from gtfs_garage.server.app import create_app

    app = create_app(str(DATA / "mini-gtfs"), workdir=str(tmp_path / "work"))
    with TestClient(app) as client:
        status = client.get("/api/map").json()
        deadline = time.monotonic() + 30
        while status["state"] == "building" and time.monotonic() < deadline:
            time.sleep(0.1)
            status = client.get("/api/map").json()
        assert status["state"] == "ready", status
        whole = client.get(status["routes"])
        assert whole.status_code == 200
        part = client.get(status["routes"], headers={"Range": "bytes=0-6"})
        assert part.status_code == 206 and part.content == whole.content[:7] == b"PMTiles"
        assert client.get(status["routes"].rsplit("/", 1)[0] + "/feed_info.txt").status_code == 404
        assert client.get("/api/map/..%2F..%2Fetc/routes.json").status_code == 404


@needs_tippecanoe
def test_export_rebuilds_tiles_left_by_another_feed(tmp_path):
    assert main([str(DATA / "mini-gtfs"), "--export", str(tmp_path), "--map"]) == 0
    assert main([str(DATA / "explore-gtfs"), "--export", str(tmp_path), "--map"]) == 0
    routes = {f["properties"]["route_id"] for f in decode(tmp_path / "map" / "routes.pmtiles")}
    assert routes and not routes & {"R1", "R2"}


def test_map_flags_need_export(capsys):
    assert main([str(DATA / "mini-gtfs"), "--no-map"]) == 1
    assert "--export" in capsys.readouterr().err


@needs_tippecanoe
def test_a_failed_load_keeps_the_open_feeds_tiles(tmp_path):
    import time

    from fastapi.testclient import TestClient

    from gtfs_garage.server.app import create_app

    app = create_app(str(DATA / "mini-gtfs"), workdir=str(tmp_path / "work"))
    with TestClient(app) as client:
        registry = app.state.feeds
        broken = tmp_path / "broken.zip"
        broken.write_bytes(b"not a zip")
        with pytest.raises(Exception):
            registry.load(str(broken))
        deadline = time.monotonic() + 30
        status = client.get("/api/map").json()
        while status["state"] == "building" and time.monotonic() < deadline:
            time.sleep(0.1)
            status = client.get("/api/map").json()
        assert status["state"] == "ready", status


def _grid_feed(source: Path, extra_stops: list[tuple[str, float, float]]) -> None:
    """A feed of 30 stops around Montreal on one route, plus `extra_stops` on it too."""
    shutil.copytree(DATA / "mini-gtfs", source)
    stops = [(f"G{i}", 45.40 + i * 0.01, -73.60 + i * 0.01) for i in range(30)] + extra_stops
    (source / "stops.txt").write_text(
        "stop_id,stop_name,stop_lat,stop_lon\n" + "".join(f"{s},{s},{lat},{lon}\n" for s, lat, lon in stops)
    )
    (source / "trips.txt").write_text("route_id,service_id,trip_id\nR2,S1,T1\n")
    (source / "stop_times.txt").write_text(
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
        + "".join(f"T1,08:00:00,08:00:00,{s},{n}\n" for n, (s, _, _) in enumerate(stops))
    )
    (source / "shapes.txt").unlink()


@needs_tippecanoe
def test_leaves_stops_with_impossible_coordinates_off_the_map(tmp_path):
    _grid_feed(
        tmp_path / "feed",
        [
            ("ZERO", 0, 0),  # a blank read as zero
            ("OFFGLOBE", 45.5, 200),  # not a longitude
            ("BADLAT", 95.5, -73.6),  # not a latitude
            ("FAR", 45.5, -173.6),  # far from the rest, but a real position: kept
        ],
    )
    feed = GtfsFeed(tmp_path / "feed")
    try:
        built = build_map(feed.con, feed.tables, tmp_path / "map")
    finally:
        feed.close()

    ids = {f["properties"]["stop_id"] for f in decode(tmp_path / "map" / "stops.pmtiles")}
    assert {"ZERO", "OFFGLOBE", "BADLAT"}.isdisjoint(ids)
    assert "FAR" in ids and "G0" in ids
    assert built.dropped_stops == 3
    # The trip's line is drawn through the stops that are left.
    line = decode(tmp_path / "map" / "routes.pmtiles")[0]["geometry"]["coordinates"]
    assert all(-90 <= lat <= 90 and (lat, lon) != (0, 0) for lon, lat in line)


def _far_feed(source: Path, shape: bool = False) -> None:
    """The grid feed plus a stop mistyped into the Pacific and a real one in New York."""
    _grid_feed(source, [("FAR", 45.5, -173.6), ("NYC", 40.71, -74.0)])
    if shape:
        points = [(45.40 + i * 0.01, -73.60 + i * 0.01) for i in range(30)]
        points.insert(15, (45.55, -173.45))
        (source / "shapes.txt").write_text(
            "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
            + "".join(f"S1,{lat},{lon},{n}\n" for n, (lat, lon) in enumerate(points))
        )
        (source / "trips.txt").write_text("route_id,service_id,trip_id,shape_id\nR2,S1,T1,S1\n")


def _build(source: Path, destination: Path):
    feed = GtfsFeed(source)
    try:
        return build_map(feed.con, feed.tables, destination)
    finally:
        feed.close()


@needs_tippecanoe
def test_flags_stops_far_from_the_rest_and_frames_on_the_others(tmp_path):
    _far_feed(tmp_path / "feed")
    built = _build(tmp_path / "feed", tmp_path / "map")

    stops = {f["properties"]["stop_id"]: f["properties"] for f in decode(tmp_path / "map" / "stops.pmtiles")}
    # Still in the tiles, for a map to show on request; flagged, and only it.
    assert stops["FAR"]["far"] is True
    assert "far" not in stops["NYC"] and "far" not in stops["G0"]
    assert built.spread.far_stop_count == 1
    assert built.spread.far_stops == [{"stop_id": "FAR", "stop_name": "FAR", "lat": 45.5, "lon": -173.6}]
    west, south, east, north = built.spread.bounds
    assert (west, south) == (-74.0, 40.71) and east < -73 and north < 46
    # The trip's line runs through its stops but not the far one.
    line = decode(tmp_path / "map" / "routes.pmtiles")[0]["geometry"]["coordinates"]
    assert all(lon > -80 for lon, _ in line)


@needs_tippecanoe
def test_a_shape_point_far_from_every_stop_is_left_out_of_its_line(tmp_path):
    _far_feed(tmp_path / "feed", shape=True)
    built = _build(tmp_path / "feed", tmp_path / "map")

    line = decode(tmp_path / "map" / "routes.pmtiles")[0]["geometry"]["coordinates"]
    assert all(lon > -80 for lon, _ in line)
    assert built.far_shape_points == 1 and built.dropped_shape_points == 0


@needs_tippecanoe
def test_the_spread_is_kept_with_the_tiles(tmp_path):
    _far_feed(tmp_path / "feed")
    built = _build(tmp_path / "feed", tmp_path / "map")
    again = _build(tmp_path / "feed", tmp_path / "map")
    assert again.reused and again.spread == built.spread


def test_a_small_feed_has_no_far_stops(tmp_path):
    source = tmp_path / "feed"
    shutil.copytree(DATA / "mini-gtfs", source)
    with (source / "stops.txt").open("a") as stops:
        stops.write("AWAY,Away,-33.86,151.21,0,,\n")
    feed = GtfsFeed(source)
    try:
        spread = feed.stop_spread()
    finally:
        feed.close()
    assert spread.far_stop_count == 0 and spread.far_stops == []
    assert spread.bounds[2] == 151.21


def _map_status(client) -> dict:
    import time

    status = client.get("/api/map").json()
    deadline = time.monotonic() + 30
    while status["state"] == "building" and time.monotonic() < deadline:
        time.sleep(0.1)
        status = client.get("/api/map").json()
    return status


@needs_tippecanoe
def test_the_map_status_names_the_far_stops(tmp_path):
    from fastapi.testclient import TestClient

    from gtfs_garage.server.app import create_app

    _far_feed(tmp_path / "feed")
    with TestClient(create_app(str(tmp_path / "feed"), workdir=str(tmp_path / "work"))) as client:
        status = _map_status(client)
    assert status["state"] == "ready", status
    assert status["spread"]["far_stop_count"] == 1
    assert status["spread"]["far_stops"][0]["stop_id"] == "FAR"
    assert status["spread"]["bounds"][0] == -74.0


def test_without_tippecanoe_the_map_status_still_names_the_far_stops(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from gtfs_garage.server import state
    from gtfs_garage.server.app import create_app

    monkeypatch.setattr(state, "find_tippecanoe", lambda: None)
    _far_feed(tmp_path / "feed")
    with TestClient(create_app(str(tmp_path / "feed"), workdir=str(tmp_path / "work"))) as client:
        status = client.get("/api/map").json()
    assert status["state"] == "unavailable"
    assert [stop["stop_id"] for stop in status["spread"]["far_stops"]] == ["FAR"]


def test_a_packaged_app_runs_the_tippecanoe_it_carries(tmp_path, monkeypatch):
    bundled = tmp_path / tiles_module.TIPPECANOE_BUNDLE_DIR / "tippecanoe"
    bundled.parent.mkdir(parents=True)
    bundled.write_text("")
    monkeypatch.setattr(tiles_module.sys, "_MEIPASS", str(tmp_path), raising=False)
    monkeypatch.setattr(tiles_module.sys, "platform", "darwin")
    assert find_tippecanoe() == str(bundled)


def test_on_windows_the_map_says_why_it_has_no_tiles(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from gtfs_garage.server import state
    from gtfs_garage.server.app import create_app

    monkeypatch.setattr(state, "find_tippecanoe", lambda: None)
    monkeypatch.setattr(state.sys, "platform", "win32")
    _far_feed(tmp_path / "feed")
    with TestClient(create_app(str(tmp_path / "feed"), workdir=str(tmp_path / "work"))) as client:
        status = client.get("/api/map").json()
    assert status["state"] == "unavailable"
    assert status["detail"] == state.NO_TILES_ON_WINDOWS
