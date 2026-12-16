"""Telling an extension's files apart, and describing them once told.

The same file name means different things in different producers' feeds, which
is the reason a file is matched on its columns and not its name alone.
"""

import json
import shutil
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from gtfs_garage.server.app import create_app
from gtfs_garage_core.extensions import EXTENSIONS, detect, found_extensions
from gtfs_garage_core.feed import GtfsFeed
from gtfs_garage_core.queries import table_summaries

GTFS = {
    "agency": ["agency_id", "agency_name", "agency_url", "agency_timezone"],
    "routes": ["route_id", "agency_id", "route_short_name", "route_type"],
    "trips": ["route_id", "service_id", "trip_id", "block_id"],
    "stops": ["stop_id", "stop_name", "stop_lat", "stop_lon"],
}


def with_files(**files: list[str]) -> dict[str, list[str]]:
    return {**GTFS, **files}


RUN_EVENTS = [
    "service_id",
    "run_id",
    "event_sequence",
    "event_type",
    "start_location",
    "start_time",
    "end_location",
    "end_time",
]


class TestDetect:
    def test_ignores_gtfs_files(self):
        assert detect(GTFS) == {}

    def test_matches_a_file_on_its_name_and_columns(self):
        found = detect(with_files(run_events=RUN_EVENTS + ["trip_id"]))
        assert found["run_events"] == {
            "extensions": [{"id": "tods", "unknown_columns": []}],
            "applied": "tods",
        }

    def test_names_the_columns_the_extension_does_not_define(self):
        found = detect(with_files(run_events=RUN_EVENTS + ["depot"]))
        assert found["run_events"]["extensions"] == [{"id": "tods", "unknown_columns": ["depot"]}]
        assert found["run_events"]["applied"] == "tods"

    def test_a_file_without_the_signature_columns_is_not_claimed(self):
        found = detect(with_files(run_events=["service_id", "run_id", "event_sequence"]))
        assert found["run_events"] == {"extensions": [], "applied": None}

    def test_an_unknown_file_is_reported_with_no_candidates(self):
        assert detect(with_files(trips_extensions=["trip_id", "contract_company_id"]))["trips_extensions"] == {
            "extensions": [],
            "applied": None,
        }

    def test_a_common_file_needs_a_companion_from_its_extension(self):
        # Fleet descriptions in feeds of several countries use vehicles.txt with
        # vehicle_id and license_plate, and are not TODS.
        fleet = ["vehicle_id", "agency_id", "license_plate", "make", "model"]
        assert detect(with_files(vehicles=fleet))["vehicles"]["extensions"] == []

        tods = with_files(
            vehicles=["vehicle_id", "vehicle_label", "license_plate"],
            vehicle_assignments=["date", "service_id", "block_id", "vehicle_id"],
        )
        assert detect(tods)["vehicles"]["applied"] == "tods"

    def test_a_broken_gtfs_file_stays_gtfs(self):
        assert "stops" not in detect({**GTFS, "stops": ["stop_name", "stop_lat", "stop_lon"]})

    def test_the_line_column_is_not_a_column_of_the_file(self):
        found = detect(with_files(run_events=RUN_EVENTS + ["_line"]))
        assert found["run_events"]["extensions"][0]["unknown_columns"] == []

    def test_a_tie_applies_neither(self, monkeypatch):
        twin = json.loads(json.dumps(EXTENSIONS["tods"]))
        monkeypatch.setitem(EXTENSIONS, "zz-twin", twin)
        found = detect(with_files(run_events=RUN_EVENTS))
        assert [c["id"] for c in found["run_events"]["extensions"]] == ["tods", "zz-twin"]
        assert found["run_events"]["applied"] is None

    def test_supplements_are_matched_on_the_gtfs_files_key(self):
        found = detect(with_files(trips_supplement=["trip_id", "TODS_delete"]))
        assert found["trips_supplement"]["applied"] == "tods"


class TestFoundExtensions:
    def test_describes_each_extension_with_its_files(self):
        detected = detect(with_files(run_events=RUN_EVENTS, trips_supplement=["trip_id", "TODS_trip_type"]))
        [extension] = found_extensions(detected)
        assert extension["id"] == "tods"
        assert extension["tables"] == ["run_events", "trips_supplement"]
        assert extension["reliability"] == "governed_standard"
        assert extension["documentation"] == "https://tods-transit.org/spec/"

    def test_every_extension_says_where_it_is_documented(self):
        for extension_id, extension in EXTENSIONS.items():
            assert extension["documentation"].startswith("https://"), extension_id
            assert extension["owner"], extension_id


@pytest.fixture()
def extended_feed_dir(feed_dir: Path, tmp_path: Path) -> Path:
    target = tmp_path / "feed"
    shutil.copytree(feed_dir, target)
    (target / "run_events.txt").write_text(
        "service_id,run_id,event_sequence,event_type,trip_id,start_location,start_time,end_location,end_time,"
        "start_mid_trip\n"
        "S1,100,1,Operator,T1,ST1,08:00:00,ST2,09:00:00,2\n"
    )
    (target / "employee_run_dates.txt").write_text("date,service_id,run_id,employee_id\n20260105,S1,100,E7\n")
    (target / "trips_supplement.txt").write_text("trip_id,TODS_delete,TODS_trip_type\nT2,1,\nT9,,Deadhead\n")
    (target / "vehicles.txt").write_text("vehicle_id,vehicle_label\nV1,Bus 1\n")
    (target / "contracts.txt").write_text("route_id,contract_id\nR1,C1\n")
    return target


@pytest.fixture()
def extended_feed(extended_feed_dir: Path):
    loaded = GtfsFeed(str(extended_feed_dir))
    yield loaded
    loaded.close()


def summary(feed: GtfsFeed, table: str) -> dict:
    return next(entry for entry in table_summaries(feed) if entry["name"] == table)


def column(feed: GtfsFeed, table: str, name: str) -> dict:
    return next(entry for entry in summary(feed, table)["columns"] if entry["name"] == name)


class TestSummaries:
    def test_an_extension_file_links_into_gtfs(self, extended_feed: GtfsFeed):
        trip = column(extended_feed, "run_events", "trip_id")
        assert (trip["fk_table"], trip["fk_column"]) == ("trips", "trip_id")
        start = column(extended_feed, "run_events", "start_location")
        assert (start["fk_table"], start["fk_column"]) == ("stops", "stop_id")

    def test_an_extension_file_is_linked_from_gtfs(self, extended_feed: GtfsFeed):
        related = column(extended_feed, "trips", "trip_id")["related"]
        assert {"table": "run_events", "column": "trip_id"} in related
        assert {"table": "trips_supplement", "column": "trip_id"} in related

    def test_links_between_files_of_one_extension(self, extended_feed: GtfsFeed):
        run = column(extended_feed, "employee_run_dates", "run_id")
        assert (run["fk_table"], run["fk_column"]) == ("run_events", "run_id")

    def test_extension_codes_are_a_picklist(self, extended_feed: GtfsFeed):
        mid_trip = column(extended_feed, "run_events", "start_mid_trip")
        assert mid_trip["type"] == "ENUM"
        assert mid_trip["enum_like"] is True
        assert mid_trip["values"]["2"] == "Not mid-trip"

    def test_a_supplement_points_at_the_gtfs_row_it_modifies(self, extended_feed: GtfsFeed):
        trip = column(extended_feed, "trips_supplement", "trip_id")
        assert (trip["fk_table"], trip["fk_column"]) == ("trips", "trip_id")
        assert column(extended_feed, "trips_supplement", "TODS_delete")["enum_like"] is True

    def test_a_common_file_with_a_companion_is_the_extensions(self, extended_feed: GtfsFeed):
        assert summary(extended_feed, "vehicles")["applied_extension"] == "tods"

    def test_reports_the_extension_on_the_file(self, extended_feed: GtfsFeed):
        events = summary(extended_feed, "run_events")
        assert events["applied_extension"] == "tods"
        assert events["extensions"] == [{"id": "tods", "unknown_columns": []}]

    def test_an_unknown_file_is_plain_text(self, extended_feed: GtfsFeed):
        contracts = summary(extended_feed, "contracts")
        assert contracts["extensions"] == [] and contracts["applied_extension"] is None
        assert all(entry["type"] is None and entry["fk_table"] is None for entry in contracts["columns"])

    def test_gtfs_files_report_no_extension(self, extended_feed: GtfsFeed):
        trips = summary(extended_feed, "trips")
        assert trips["extensions"] == [] and trips["applied_extension"] is None


def test_the_api_lists_the_feeds_extensions(extended_feed_dir: Path):
    with TestClient(create_app(str(extended_feed_dir))) as client:
        body = client.get("/api/tables").json()
    [extension] = body["extensions"]
    assert extension["id"] == "tods"
    assert extension["tables"] == ["employee_run_dates", "run_events", "trips_supplement", "vehicles"]
    tables = {table["name"]: table for table in body["tables"]}
    assert tables["contracts"]["extensions"] == []


def test_the_api_lists_no_extensions_for_a_plain_feed(feed_dir: Path):
    with TestClient(create_app(str(feed_dir))) as client:
        assert client.get("/api/tables").json()["extensions"] == []
