// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { PICK_LIMIT, filterItems, hexColor, hoverRows, itemLabel, pickList, pickTitle, routeIdsOf, routePopup, uniqueItems } from "./popups";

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

describe("routePopup's link to the route", () => {
  it("opens the route's screen, and is left out without an opener", () => {
    const opened: string[] = [];
    const popup = routePopup({ route_id: "R1", route_short_name: "1" }, (id) => opened.push(id));
    const link = popup.querySelector<HTMLAnchorElement>("a.map-popup-link");
    expect(link?.textContent).toBe("Open route");
    link!.click();
    expect(opened).toEqual(["R1"]);
    expect(routePopup({ route_id: "R1" }).querySelector("a")).toBeNull();
  });
});

describe("pick list for stacked lines", () => {
  const route = (id: string, name = `Route ${id}`) => ({ isStop: false, properties: { route_id: id, route_long_name: name } });
  const stop = (id: string) => ({ isStop: true, properties: { stop_id: id, stop_name: `Stop ${id}` } });

  it("keeps one entry per route or stop and names what is there", () => {
    const items = uniqueItems([route("1"), route("1"), route("2"), stop("1")]);
    expect(items.length).toBe(3);
    expect(pickTitle(items)).toBe("2 routes and 1 stop here");
    expect(filterItems(items, "stop 1").map(itemLabel)).toEqual(["1 - Stop 1"]);
  });

  it("filters a long list, draws at most PICK_LIMIT rows, and picks and highlights", () => {
    const items = Array.from({ length: PICK_LIMIT + 20 }, (_, i) => route(String(i), i === 7 ? "Berlin - Paris" : `Line ${i}`));
    const picked: string[] = [];
    const lit: (string | null)[] = [];
    const list = pickList(items, (item) => picked.push(String(item.properties.route_id)), (item) => lit.push(item ? String(item.properties.route_id) : null));
    const rows = () => list.element.querySelectorAll<HTMLButtonElement>(".map-pick-row");
    expect(rows().length).toBe(PICK_LIMIT);
    expect(list.element.querySelector(".map-pick-more")?.textContent).toContain("20 more");
    const input = list.element.querySelector<HTMLInputElement>("input")!;
    input.value = "berlin";
    input.dispatchEvent(new Event("input"));
    expect(rows().length).toBe(1);
    expect(list.query()).toBe("berlin");
    rows()[0].dispatchEvent(new Event("mouseenter"));
    rows()[0].click();
    expect(lit).toEqual(["7"]);
    expect(picked).toEqual(["7"]);
  });

  it("has no filter box for a short list", () => {
    expect(pickList([route("1"), route("2")], () => {}, () => {}).element.querySelector("input")).toBeNull();
  });
});
