import { describe, expect, it } from "vitest";

import { describedFiles, detectExtensions, foundExtensions } from "./extensions";
import { columnInfo } from "./schema";

/**
 * The same cases as tests/test_extensions.py: the Parquet source has no server
 * to ask, and must reach the same answer as one.
 */
const GTFS: Record<string, string[]> = {
  agency: ["agency_id", "agency_name", "agency_url", "agency_timezone"],
  routes: ["route_id", "agency_id", "route_short_name", "route_type"],
  trips: ["route_id", "service_id", "trip_id", "block_id"],
  stops: ["stop_id", "stop_name", "stop_lat", "stop_lon"],
};

const withFiles = (files: Record<string, string[]>) => ({ ...GTFS, ...files });

const RUN_EVENTS = [
  "service_id",
  "run_id",
  "event_sequence",
  "event_type",
  "start_location",
  "start_time",
  "end_location",
  "end_time",
];

describe("detectExtensions", () => {
  it("ignores GTFS files", () => {
    expect(detectExtensions(GTFS)).toEqual({});
  });

  it("matches a file on its name and columns", () => {
    expect(detectExtensions(withFiles({ run_events: [...RUN_EVENTS, "trip_id"] })).run_events).toEqual({
      extensions: [{ id: "tods", unknown_columns: [] }],
      applied: "tods",
    });
  });

  it("names the columns the extension does not define", () => {
    const found = detectExtensions(withFiles({ run_events: [...RUN_EVENTS, "depot"] }));
    expect(found.run_events.extensions).toEqual([{ id: "tods", unknown_columns: ["depot"] }]);
  });

  it("does not claim a file without the signature columns", () => {
    const found = detectExtensions(withFiles({ run_events: ["service_id", "run_id", "event_sequence"] }));
    expect(found.run_events).toEqual({ extensions: [], applied: null });
  });

  it("needs a companion file for a file too common to say anything alone", () => {
    const fleet = ["vehicle_id", "agency_id", "license_plate", "make"];
    expect(detectExtensions(withFiles({ vehicles: fleet })).vehicles.extensions).toEqual([]);
    const tods = withFiles({
      vehicles: ["vehicle_id", "vehicle_label"],
      vehicle_assignments: ["date", "block_id", "vehicle_id"],
    });
    expect(detectExtensions(tods).vehicles.applied).toBe("tods");
  });

  it("matches a supplement on the GTFS file's key", () => {
    expect(detectExtensions(withFiles({ trips_supplement: ["trip_id", "TODS_delete"] })).trips_supplement.applied).toBe(
      "tods",
    );
  });

  it("keeps a broken GTFS file as GTFS's", () => {
    expect(detectExtensions({ ...GTFS, stops: ["stop_name"] })).toEqual({});
  });

  it("does not count the line column", () => {
    const found = detectExtensions(withFiles({ run_events: [...RUN_EVENTS, "_line"] }));
    expect(found.run_events.extensions[0].unknown_columns).toEqual([]);
  });
});

describe("describing an extension's files", () => {
  const tables = withFiles({
    run_events: [...RUN_EVENTS, "trip_id", "start_mid_trip"],
    trips_supplement: ["trip_id", "TODS_delete"],
  });
  const detected = detectExtensions(tables);
  const described = describedFiles(tables, detected);

  it("links an extension's file into GTFS", () => {
    const trip = columnInfo("run_events", "trip_id", tables, { described, fromExtension: true });
    expect([trip.fk_table, trip.fk_column]).toEqual(["trips", "trip_id"]);
  });

  it("links GTFS back to an extension's file", () => {
    const tripId = columnInfo("trips", "trip_id", tables, { described });
    expect(tripId.related).toContainEqual({ table: "run_events", column: "trip_id" });
    expect(tripId.related).toContainEqual({ table: "trips_supplement", column: "trip_id" });
  });

  it("offers an extension's codes as a picklist", () => {
    const midTrip = columnInfo("run_events", "start_mid_trip", tables, { described, fromExtension: true });
    expect(midTrip.enum_like).toBe(true);
    expect(midTrip.values?.["2"]).toBe("Not mid-trip");
  });

  it("lists each extension with its files and documentation", () => {
    const [extension, ...others] = foundExtensions(detected);
    expect(others).toEqual([]);
    expect([extension.id, extension.tables]).toEqual(["tods", ["run_events", "trips_supplement"]]);
    expect(extension.documentation).toBe("https://tods-transit.org/spec/");
  });
});
