import { describe, expect, it } from "vitest";

import { hexColor, hoverRows, itemLabel, routeIdsOf } from "./popups";

describe("hexColor", () => {
  it("accepts GTFS colours with or without #, and nothing else", () => {
    expect(hexColor("F08123")).toBe("#F08123");
    expect(hexColor("#abc")).toBe("#abc");
    expect(hexColor("")).toBeNull();
    expect(hexColor("red")).toBeNull();
    expect(hexColor(undefined)).toBeNull();
  });
});

describe("routeIdsOf", () => {
  it("reads the tiles' JSON text, a real list, or a loose list", () => {
    expect(routeIdsOf('["1","10"]')).toEqual(["1", "10"]);
    expect(routeIdsOf(["A", 2])).toEqual(["A", "2"]);
    expect(routeIdsOf('"A","B"')).toEqual(["A", "B"]);
    expect(routeIdsOf(null)).toEqual([]);
  });
});

describe("hoverRows", () => {
  const route = (id: string, name = `Route ${id}`) => ({ isStop: false, properties: { route_id: id, route_long_name: name } });

  it("lists each label once, up to the limit", () => {
    const rows = hoverRows([route("1"), route("1"), route("2"), route("3")], 2);
    expect(rows.map(itemLabel)).toEqual(["1 - Route 1", "2 - Route 2"]);
  });

  it("labels stops by id and name, and routes by their short name when there is no long one", () => {
    expect(itemLabel({ isStop: true, properties: { stop_id: "S1", stop_name: "Main St" } })).toBe("S1 - Main St");
    expect(itemLabel({ isStop: false, properties: { route_id: "7", route_short_name: "7X" } })).toBe("7 - 7X");
  });
});
