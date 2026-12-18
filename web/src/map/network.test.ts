import { featureFilter } from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";

import { BASEMAPS } from "./basemap";
import { buildStyle } from "./layers";
import {
  DEFAULT_NETWORK_COLORS,
  linearLuminance,
  NETWORK_LAYER_IDS,
  networkFilters,
  networkLayers,
  routeOpacity,
  routeServed,
  stopColor,
} from "./network";

const tiles = { routes: "https://files.example.org/f/d/pmtiles/routes.pmtiles", stops: "https://files.example.org/f/d/pmtiles/stops.pmtiles" };
type Layer = { id: string; source?: string; "source-layer"?: string; minzoom?: number };

describe("networkLayers", () => {
  it("declares the feed page's layers in its order", () => {
    expect(networkLayers().map((layer) => layer.id)).toEqual([...NETWORK_LAYER_IDS]);
  });

  it("reads the tiles' source layers when given tiles, and plain GeoJSON otherwise", () => {
    const fromTiles = networkLayers(DEFAULT_NETWORK_COLORS, tiles) as Layer[];
    expect(fromTiles.find((l) => l.id === "routes")?.["source-layer"]).toBe("routesoutput");
    expect(fromTiles.find((l) => l.id === "stops")?.["source-layer"]).toBe("stopsoutput");
    const fromGeojson = networkLayers() as Layer[];
    expect(fromGeojson.every((l) => l["source-layer"] === undefined)).toBe(true);
  });

  it("shows stops from zoom 12, as the feed page does", () => {
    const stops = (networkLayers() as Layer[]).find((l) => l.id === "stops");
    expect(stops?.minzoom).toBe(12);
  });
});

describe("buildStyle with tiles", () => {
  it("makes routes and stops PMTiles sources and keeps the rest GeoJSON", async () => {
    const style = (await buildStyle(BASEMAPS.none, { tiles })) as { sources: Record<string, any> };
    expect(style.sources.routes).toEqual({ type: "vector", url: `pmtiles://${tiles.routes}` });
    expect(style.sources.stops).toEqual({ type: "vector", url: `pmtiles://${tiles.stops}` });
    expect(style.sources.locations.type).toBe("geojson");
    expect(style.sources.highlight.type).toBe("geojson");
  });
});

describe("routeServed", () => {
  it("matches a quoted id inside route_ids, so route 1 is not route 10", () => {
    expect(routeServed("1")).toEqual(["in", '"1"', ["coalesce", ["get", "route_ids"], ""]]);
  });
});

describe("routeOpacity", () => {
  it("dims routes outside a selection to 0.1", () => {
    expect(routeOpacity([])).toEqual(["match", ["get", "route_type"], "1", 0.8, "3", 0.4, 0.5]);
    const selected = routeOpacity(["A"]) as unknown[];
    expect(selected[0]).toBe("case");
    expect(selected.at(-1)).toBe(0.1);
  });
});

describe("networkFilters", () => {
  const base = { routeIds: [], hoverIds: [] };

  it("draws the whole network with nothing selected", () => {
    const filters = networkFilters(base);
    expect(filters.routes).toBeNull();
    expect(filters.stops).toBeNull();
    expect(filters["stops-highlight"]).toBe(false);
    expect(filters["stops-highlight-outer"]).toBe(false);
  });

  it("highlights hovered, selected and clicked routes", () => {
    const filters = networkFilters({ ...base, routeIds: ["A"], hoverIds: ["B"], clickedRouteId: "C" });
    expect(filters["routes-highlight"]).toEqual(["in", ["get", "route_id"], ["literal", ["B", "A", "C"]]]);
  });

  it("draws only the isolated routes and stops", () => {
    const filters = networkFilters({ ...base, onlyRoutes: ["A"], onlyStops: ["S1"] });
    expect(filters.routes).toEqual(["all", ["in", ["get", "route_id"], ["literal", ["A"]]]]);
    expect(filters.stops).toEqual(["in", ["get", "stop_id"], ["literal", ["S1"]]]);
  });

  it("hides routes whose geometry the caller draws", () => {
    const filters = networkFilters({ ...base, hideRoutes: ["A"] });
    expect(filters.routes).toEqual(["all", ["!", ["in", ["get", "route_id"], ["literal", ["A"]]]]]);
  });

  it("highlights the stops of selected routes and stops named by id", () => {
    const filters = networkFilters({ ...base, routeIds: ["A"], stopIds: ["S1"] }) as Record<string, unknown[]>;
    const highlight = JSON.stringify(filters["stops-highlight"]);
    expect(highlight).toContain('"\\"A\\""');
    expect(highlight).toContain('"S1"');
  });
});

describe("colours", () => {
  it("computes luminance from short and long hex", () => {
    expect(linearLuminance("#fff")).toBeCloseTo(1);
    expect(linearLuminance("000000")).toBe(0);
  });

  it("colours a highlighted stop by its route, or the alternative when the route would vanish", () => {
    const expression = stopColor({ A: "ff0000", B: "ffffff", C: "nope" }, DEFAULT_NETWORK_COLORS) as unknown[];
    expect(expression).toContain("#ff0000");
    // White on a white basemap: the alternative instead.
    expect(expression).toContain(DEFAULT_NETWORK_COLORS.casingAlt);
    expect(JSON.stringify(expression)).not.toContain("nope");
    expect(stopColor({}, DEFAULT_NETWORK_COLORS)).toBe("#888");
  });
});

describe("networkFilters with far stops hidden", () => {
  const base = { routeIds: [], hoverIds: [] };
  // Evaluated as MapLibre evaluates them, on point features.
  const drawn = (filter: unknown, properties: Record<string, unknown>): boolean =>
    filter === null ||
    featureFilter(filter as never).filter({ zoom: 14 }, { type: 1, properties, geometry: [] } as never);
  const near = { stop_id: "S1" };
  const flagged = { stop_id: "FAR", far: true };
  const listed = { stop_id: "GEO" };

  it("shows every stop when the far ones are shown", () => {
    const filters = networkFilters({ ...base, hiddenFarStops: null });
    expect(filters.stops).toBeNull();
  });

  it("hides stops the tiles flag and those listed by id, on every stop layer", () => {
    const filters = networkFilters({ ...base, hiddenFarStops: ["GEO"] });
    for (const layer of ["stops", "stops-index"] as const) {
      expect(drawn(filters[layer], near)).toBe(true);
      expect(drawn(filters[layer], flagged)).toBe(false);
      expect(drawn(filters[layer], listed)).toBe(false);
    }
    const highlighted = networkFilters({ ...base, routeIds: ["A"], hiddenFarStops: [] });
    expect(drawn(highlighted["stops-highlight"], { ...flagged, route_ids: '["A"]' })).toBe(false);
    expect(drawn(highlighted["stops-highlight"], { ...near, route_ids: '["A"]' })).toBe(true);
  });

  it("draws a far stop picked on its own or clicked", () => {
    const picked = networkFilters({ ...base, stopIds: ["FAR"], shownStops: ["FAR"], hiddenFarStops: [] });
    expect(drawn(picked.stops, flagged)).toBe(true);
    expect(drawn(picked["stops-highlight"], flagged)).toBe(true);
    const clicked = networkFilters({ ...base, clickedStopId: "FAR", hiddenFarStops: [] });
    expect(drawn(clicked.stops, flagged)).toBe(true);
  });

  it("keeps a far stop hidden among a route's stops", () => {
    const route = networkFilters({ ...base, stopIds: ["S1", "FAR"], onlyStops: ["S1", "FAR"], hiddenFarStops: [] });
    expect(drawn(route.stops, flagged)).toBe(false);
    expect(drawn(route.stops, near)).toBe(true);
    expect(drawn(route["stops-highlight"], flagged)).toBe(false);
  });
});
