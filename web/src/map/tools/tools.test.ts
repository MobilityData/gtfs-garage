import { describe, expect, it } from "vitest";

import { distanceMetres } from "../../quality/measure";
import type { Call } from "../../trips";
import { chipLabel, routeName } from "./chip";
import { formatCoordinates, nearestStop } from "./coords";
import { buildingSource, buildingsLayer } from "./style";
import { followPlan, followZoom, labelPlacement, paceLabel, playDuration } from "./follow";
import { FOLLOW_SPEEDS, speedLabel } from "./controls";
import { dayOptions, defaultDay, directions, periods, routeTrips } from "./trip-picker";
import type { ViewerSource } from "../../sources/types";
import { measurement } from "./ruler";
import { DEFAULT_MAP_STYLE, parseStyle, stopRadius, styleChanges, type MapStyleSettings } from "./style";

const change = (settings: MapStyleSettings, layer: string, property: string) =>
  styleChanges(settings).find((c) => c.layer === layer && c.property === property)?.value;

describe("map style", () => {
  it("sizes stops by preset, as the feed page does", () => {
    expect(stopRadius({ ...DEFAULT_MAP_STYLE, preset: "small" })).toBe(3);
    expect(stopRadius({ ...DEFAULT_MAP_STYLE, preset: "medium" })).toBe(5);
    expect(stopRadius({ ...DEFAULT_MAP_STYLE, preset: "large" })).toBe(7);
    expect(stopRadius({ ...DEFAULT_MAP_STYLE, preset: "custom", custom: 11 })).toBe(11);
  });

  it("keeps a custom radius within 2-14 px", () => {
    expect(stopRadius({ ...DEFAULT_MAP_STYLE, preset: "custom", custom: 40 })).toBe(14);
    expect(stopRadius({ ...DEFAULT_MAP_STYLE, preset: "custom", custom: 0 })).toBe(2);
  });

  it("keeps a picked-out stop larger than the plain ones", () => {
    const small = { ...DEFAULT_MAP_STYLE };
    expect(change(small, "stops", "circle-radius")).toBe(3);
    expect(change(small, "stops-highlight", "circle-radius")).toBe(7);
    expect(change(small, "stops-highlight-outer", "circle-radius")).toBe(3);
    const big = { ...DEFAULT_MAP_STYLE, preset: "custom" as const, custom: 12 };
    expect(change(big, "stops-highlight", "circle-radius")).toBe(16);
    expect(change(big, "stops-highlight-outer", "circle-radius")).toBe(12);
  });

  it("hides every stop layer, picked-out stops included", () => {
    const hidden = styleChanges({ ...DEFAULT_MAP_STYLE, hideStops: true }).filter((c) => c.property === "visibility");
    expect(hidden.map((c) => c.layer)).toEqual(["stops", "stops-highlight", "stops-highlight-outer", "stops-index"]);
    expect(hidden.every((c) => c.value === "none" && c.kind === "layout")).toBe(true);
    expect(change(DEFAULT_MAP_STYLE, "stops", "visibility")).toBe("visible");
  });

  it("reads stored settings back, and falls back on anything unreadable", () => {
    expect(parseStyle(JSON.stringify({ preset: "large", custom: 9, hideStops: true, buildings3d: true }))).toEqual({ preset: "large", custom: 9, hideStops: true, buildings3d: true });
    expect(parseStyle("{nope")).toEqual(DEFAULT_MAP_STYLE);
    expect(parseStyle(JSON.stringify({ preset: "huge", custom: "x" }))).toEqual(DEFAULT_MAP_STYLE);
    expect(parseStyle(null)).toEqual(DEFAULT_MAP_STYLE);
  });
});

describe("focus chip", () => {
  const none = { routes: [], stops: [], markedStop: null, annotated: false };

  it("says nothing for the whole network", () => {
    expect(chipLabel(none)).toBeNull();
  });

  it("names one route by its rider-facing name", () => {
    expect(chipLabel({ ...none, routes: [{ id: "84", name: "84 Express" }] })).toBe("Route 84 Express");
    expect(chipLabel({ ...none, routes: [{ id: "R1" }] })).toBe("Route R1");
    expect(routeName({ route_short_name: " ", route_long_name: "Main Line" })).toBe("Main Line");
    expect(routeName({ route_id: "x" })).toBeNull();
  });

  it("counts several routes or stops", () => {
    expect(chipLabel({ ...none, routes: [{ id: "a" }, { id: "b" }] })).toBe("2 routes");
    expect(chipLabel({ ...none, stops: [{ id: "a" }, { id: "b" }, { id: "c" }] })).toBe("3 stops");
  });

  it("puts a tour step before anything else, and a marked stop after routes", () => {
    expect(chipLabel({ ...none, routes: [{ id: "a" }], annotated: true })).toBe("Tour step");
    expect(chipLabel({ ...none, routes: [{ id: "a" }], markedStop: { id: "S", name: "Central" } })).toBe("Route a");
    expect(chipLabel({ ...none, markedStop: { id: "S", name: "Central" } })).toBe("Stop Central");
  });
});

describe("measure", () => {
  it("draws nothing to measure from one point", () => {
    const one = measurement([[-73.6, 45.5]]);
    expect(one.labels).toEqual([]);
    expect(one.features.features).toHaveLength(1);
  });

  it("labels a single segment once, as its total", () => {
    const two = measurement([[-73.6, 45.5], [-73.6, 45.501]]);
    expect(two.labels).toEqual([{ at: [-73.6, 45.501], text: "Total 111 m", total: true }]);
    expect(two.features.features[0].geometry?.type).toBe("LineString");
  });

  it("labels each segment at its middle and sums them", () => {
    const points: [number, number][] = [[0, 0], [0, 0.01], [0.01, 0.01]];
    const result = measurement(points);
    expect(result.labels).toHaveLength(3);
    expect(result.labels[0].at).toEqual([0, 0.005]);
    expect(result.metres).toBeCloseTo(distanceMetres(points[0], points[1]) + distanceMetres(points[1], points[2]), 6);
    expect(result.labels[2].text).toBe("Total 2.22 km");
  });
});

describe("follow a trip", () => {
  const call = (stop: string, sequence: number, time: string | null, departure = time, distance: number | null = null): Call => {
    const seconds = (value: string | null) => {
      if (!value) return null;
      const [h, m, s] = value.split(":").map(Number);
      return h * 3600 + m * 60 + s;
    };
    return { stop, sequence, arrival: seconds(time), departure: seconds(departure), line: null, distance };
  };
  const placed: [number, number][] = [[0, 0], [0, 0.01], [0, 0.02]];
  const names = new Map([["A", "Alpha"], ["B", "Bravo"], ["C", "Charlie"]]);

  it("goes straight from stop to stop when there is no shape", () => {
    const plan = followPlan([call("A", 1, "06:00:00"), call("B", 2, "06:05:00"), call("C", 3, "06:10:00")], placed, names, null)!;
    expect(plan.alongShape).toBe(false);
    expect(plan.path.map((entry) => entry.at)).toEqual(placed);
    expect(plan.stopAt).toEqual([0, 1, 2]);
    expect(plan.seconds).toBe(600);
    expect(plan.path[0].text).toContain("Bravo");
  });

  it("waits out a dwell at the stop", () => {
    const plan = followPlan([call("A", 1, "06:00:00"), call("B", 2, "06:05:00", "06:06:00"), call("C", 3, "06:10:00")], placed, names, null)!;
    expect(plan.stopAt).toEqual([0, 1, 1, 2]);
    expect(plan.path[1].at).toEqual(plan.path[2].at);
    expect(plan.path[2].time - plan.path[1].time).toBe(60);
  });

  it("follows the shape between stops, at times shared out by distance", () => {
    const line: [number, number][] = [[0, 0], [0.005, 0.005], [0, 0.01], [0, 0.02]];
    const plan = followPlan(
      [call("A", 1, "06:00:00"), call("B", 2, "06:05:00"), call("C", 3, "06:10:00")],
      placed,
      names,
      { line, distances: null },
    )!;
    expect(plan.alongShape).toBe(true);
    const detour = plan.path.findIndex((entry) => entry.at[0] === 0.005);
    expect(detour).toBe(1);
    expect(plan.stopAt[detour]).toBe(-1);
    // Halfway along the leg, so halfway through its five minutes.
    expect(plan.path[detour].time).toBeCloseTo(6 * 3600 + 150, 0);
    expect(plan.line).toContainEqual([0.005, 0.005]);
  });

  it("places stops by shape_dist_traveled when every point has it", () => {
    const line: [number, number][] = [[0, 0], [0.005, 0.005], [0, 0.01], [0, 0.02]];
    const plan = followPlan(
      [call("A", 1, "06:00:00", "06:00:00", 0), call("B", 2, "06:05:00", "06:05:00", 2), call("C", 3, "06:10:00", "06:10:00", 3)],
      placed,
      names,
      { line, distances: [0, 1, 2, 3] },
    )!;
    expect(plan.path.filter((entry) => plan.stopAt[plan.path.indexOf(entry)] < 0).map((entry) => entry.at)).toEqual([[0.005, 0.005]]);
  });

  it("interpolates blank times and refuses a trip with fewer than two", () => {
    const plan = followPlan([call("A", 1, "06:00:00"), call("B", 2, null), call("C", 3, "06:10:00")], placed, names, null)!;
    expect(plan.path[1].time).toBeCloseTo(6 * 3600 + 300, 0);
    expect(followPlan([call("A", 1, "06:00:00"), call("B", 2, null)], placed.slice(0, 2), names, null)).toBeNull();
  });

  it("refuses a trip whose times never move", () => {
    const stuck = [call("A", 1, "06:00:00"), call("B", 2, "06:00:00"), call("C", 3, "06:00:00")];
    expect(followPlan(stuck, placed, names, null)).toBeNull();
  });

  it("plays a minute of trip in a second, within bounds", () => {
    expect(playDuration(30 * 60)).toBe(90_000);
    expect(playDuration(60)).toBe(30_000);
    expect(playDuration(10 * 3600)).toBe(360_000);
  });
});

describe("trip picker", () => {
  const weekdays = [true, true, true, true, true, false, false];
  const trip = (tripId: string, direction: string, headsign: string, start: number | null, service = "WK", runs: boolean[] | null = weekdays) => ({
    tripId,
    direction,
    headsign,
    start,
    service,
    runs,
  });

  it("names directions by where the trips go, in departure order", () => {
    const groups = directions([
      trip("t3", "1", "Market Square", 8 * 3600),
      trip("t1", "0", "Hilltop", 7 * 3600),
      trip("t2", "0", "Hilltop", 6 * 3600),
    ]);
    expect(groups.map((g) => g.label)).toEqual(["To Hilltop", "To Market Square"]);
    expect(groups[0].trips.map((t) => t.tripId)).toEqual(["t2", "t1"]);
  });

  it("falls back to the direction id where the feed says nothing else", () => {
    expect(directions([trip("x", "1", "", null)])[0].label).toBe("Direction 1");
    expect(directions([trip("x", "", "", 1)])[0].label).toBe("All trips");
    expect(directions([trip("a", "0", "Centre", 1), trip("b", "1", "Centre", 2)]).map((g) => g.label)).toEqual([
      "To Centre (0)",
      "To Centre (1)",
    ]);
  });

  it("offers weekdays when the feed's dates are unknown, today first", () => {
    const trips = [trip("a", "0", "X", 1), trip("b", "0", "X", 2, "D", null)];
    const options = dayOptions(trips, [], null);
    expect(options.map((o) => o.label)).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Other"]);
    expect(defaultDay(options, null, new Date(2026, 11, 17))?.label).toBe("Thu");
    expect(defaultDay(options, null, new Date(2026, 11, 19))?.label).toBe("Mon"); // a Saturday: no trips
  });

  it("offers a week of real dates, so services split by date are told apart", () => {
    const trips = [trip("a", "0", "X", 3600, "T1"), trip("b", "0", "X", 3600, "T2")];
    const calendar = [
      { service_date: "2026-10-15", services: ["T1"] },
      { service_date: "2026-10-16", services: ["OTHER"] },
      { service_date: "2026-10-22", services: ["T2"] },
    ];
    const options = dayOptions(trips, calendar, "2026-10-14");
    expect(options.map((o) => o.label)).toEqual(["Thu 15", "Thu 22"]);
    const [direction] = directions(trips);
    expect(periods(direction, options[1])[0].trips.map((t) => t.trip.tripId)).toEqual(["b"]);
    expect(defaultDay(options, "2026-10-22")?.key).toBe("2026-10-22");
  });

  it("moves the week to the timetable's trip when it runs outside it", () => {
    const trips = [trip("a", "0", "X", 1, "S")];
    const calendar = ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08"].map(
      (date) => ({ service_date: date, services: date === "2026-10-08" ? ["S"] : ["S2"] }),
    );
    const both = [...trips, trip("b", "0", "X", 2, "S2")];
    expect(dayOptions(both, calendar, "2026-10-01", new Date(), trips[0]).map((o) => o.key)).toContain("2026-10-08");
  });

  it("opens weekday chips on the viewer's date", () => {
    const options = dayOptions([trip("a", "0", "X", 1, "WK", [true, true, true, true, true, true, true])], [], null);
    expect(defaultDay(options, "2026-10-10", new Date(2026, 11, 17))?.label).toBe("Sat");
  });

  it("reads a route's trips in one call where the source offers it, and stop_times not at all", async () => {
    const asked: string[] = [];
    const source = {
      routeTripStarts: async (routeId: string, limit: number) => {
        asked.push(`starts ${routeId} ${limit}`);
        return {
          trips: [
            { trip_id: "T1", direction_id: "0", trip_headsign: "Hilltop", service_id: "WK", start: 6 * 3600 },
            { trip_id: "T2", direction_id: null, trip_headsign: null, service_id: null, start: null },
          ],
          truncated: true,
        };
      },
      query: async (table: string) => {
        asked.push(table);
        return { columns: ["service_id", ...["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]], rows: [["WK", "1", "1", "1", "1", "1", "0", "0"]] };
      },
    } as unknown as ViewerSource;
    const read = await routeTrips(source, "R1");
    expect(asked).toEqual(["starts R1 5000", "calendar"]);
    expect(read.truncated).toBe(true);
    expect(read.trips).toEqual([
      trip("T1", "0", "Hilltop", 6 * 3600),
      trip("T2", "", "", null, "", null),
    ]);
  });

  it("cuts a day into parts, noting short workings and same-time services", () => {
    const [direction] = directions([
      trip("a", "0", "Hilltop", 5 * 3600 + 30 * 60),
      trip("b", "0", "Hilltop", 7 * 3600, "S1"),
      trip("c", "0", "Hilltop", 7 * 3600, "S2"),
      trip("d", "0", "Midway", 12 * 3600),
      trip("e", "0", "Hilltop", 25 * 3600),
      trip("f", "0", "Hilltop", 9 * 3600, "SAT", [false, false, false, false, false, true, false]),
    ]);
    const monday = dayOptions(direction.trips, [], null)[0];
    const parts = periods(direction, monday);
    expect(parts.map((p) => [p.label, p.trips.map((t) => `${t.time}${t.note ? ` ${t.note}` : ""}`)])).toEqual([
      ["Early morning", ["05:30"]],
      ["Morning", ["07:00 S1", "07:00 S2"]],
      ["Midday", ["12:00 to Midway"]],
      ["After midnight", ["25:00"]],
    ]);
  });
});

describe("vehicle label placement", () => {
  it("goes right, then left, then above and inside the map", () => {
    expect(labelPlacement(100, 800, 200)).toEqual({ side: "right" });
    expect(labelPlacement(700, 800, 200)).toEqual({ side: "left" });
    // A 300 px map with the vehicle centred: neither side fits a 200 px label.
    expect(labelPlacement(150, 300, 200)).toEqual({ side: "above", offset: -100 });
    expect(labelPlacement(20, 300, 280)).toEqual({ side: "above", offset: -12 });
    // Near the top, it goes below; wider than the map, it is centred on the cap.
    expect(labelPlacement(150, 300, 200, 10, 20)).toEqual({ side: "below", offset: -100 });
    expect(labelPlacement(150, 300, 500, 200, 20)).toEqual({ side: "above", offset: -142 });
  });
});

describe("coordinates", () => {
  it("reads as stop_lat, stop_lon to six decimals", () => {
    expect(formatCoordinates([-75.6971934, 45.4215296])).toBe("45.421530, -75.697193");
  });

  it("names the nearest stop and how far", () => {
    const stops = [
      { name: "Far", at: [0.01, 0] as [number, number] },
      { name: "Near", at: [0.001, 0] as [number, number] },
    ];
    expect(nearestStop([0, 0], stops)).toEqual({ name: "Near", distance: "111 m" });
    expect(nearestStop([0, 0], [])).toBeNull();
  });
});

describe("3D buildings", () => {
  it("raises the basemap's own footprints, and only where it has them", () => {
    expect(buildingSource([{ source: "openmaptiles", "source-layer": "water" }, { source: "openmaptiles", "source-layer": "building" }])).toBe("openmaptiles");
    expect(buildingSource([{ source: "raster" }])).toBeNull();
    expect(buildingsLayer("openmaptiles")).toMatchObject({ type: "fill-extrusion", source: "openmaptiles", "source-layer": "building" });
  });
});

describe("follow pace", () => {
  // A 10 km city bus over 30 min, and a 1,400 km coach over 24 h, both at 50°N.
  const bus = { seconds: 30 * 60, line: [[4, 50], [4.14, 50]] as [number, number][] };
  const coach = { seconds: 24 * 3600, line: [[4, 50], [23.6, 50]] as [number, number][] };

  it("follows a long, fast trip from further out than a city bus", () => {
    expect(followZoom(bus, 1)).toBeGreaterThan(followZoom(coach, 1) + 3);
    expect(followZoom(coach, 4)).toBeLessThan(followZoom(coach, 1));
    expect(followZoom(coach, 32)).toBeGreaterThanOrEqual(5);
    expect(followZoom({ seconds: 600, line: [[4, 50], [4, 50]] }, 1)).toBe(15);
  });

  it("says how much of the trip a second covers", () => {
    expect(paceLabel(bus, 1)).toBe("1 s = 20 s");
    expect(paceLabel(coach, 1)).toBe("1 s = 4 min");
    expect(paceLabel(coach, 32)).toBe("1 s = 2 h 8 min");
  });

  it("labels speeds as 1/2×, 3×", () => {
    expect(FOLLOW_SPEEDS.map(speedLabel)).toEqual([
      "1/8×", "1/4×", "1/2×", "1×", "2×", "3×", "4×", "6×", "8×", "12×", "16×", "32×",
    ]);
  });
});
