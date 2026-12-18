/**
 * The network as the Mobility Database feed page draws it: routes and stops,
 * with the same widths, opacities, zooms, draw order and contrast rules.
 *
 * Ported from mobilitydatabase-web (`GtfsVisualizationMap.layers.tsx` and
 * `GtfsVisualizationMap.functions.tsx`) so a feed looks the same in Garage and
 * on its catalog page. Plain MapLibre style objects with no MapLibre import, so
 * a host can build its own map from them.
 *
 * The layers are drawn from either the catalog's PMTiles, whose features sit in
 * the `routesoutput` and `stopsoutput` source layers, or the viewer's own
 * GeoJSON. Everything that changes while the map is open - what is hovered,
 * clicked or selected - is in `networkFilters`, applied with `setFilter`, so the
 * layers are declared once.
 */

/** The PMTiles a catalog dataset carries, as the feed page reads them. */
export interface NetworkTiles {
  routes: string;
  stops: string;
}

/** Source layers inside the catalog PMTiles. */
export const ROUTES_SOURCE_LAYER = "routesoutput";
export const STOPS_SOURCE_LAYER = "stopsoutput";

/**
 * The colours the layers are computed against.
 *
 * `basemap` is the basemap's overall colour, which a route casing must stand
 * out from; `casingAlt` is used instead when the route itself is closer to it.
 */
export interface NetworkColors {
  basemap: string;
  casingAlt: string;
  stop: string;
  paper: string;
}

/** The feed page's light theme: white basemap, MUI grey 500. */
export const DEFAULT_NETWORK_COLORS: NetworkColors = {
  basemap: "#ffffff",
  casingAlt: "#9e9e9e",
  stop: "#000000",
  paper: "#ffffff",
};

export const NETWORK_LAYER_IDS = [
  "routes-white",
  "routes",
  "routes-white-highlight",
  "stops",
  "routes-highlight",
  "stops-highlight",
  "stops-highlight-outer",
  "stops-index",
] as const;
export type NetworkLayerId = (typeof NETWORK_LAYER_IDS)[number];

type Expression = unknown[];

const ROUTE_SORT_KEY = ["match", ["get", "route_type"], "1", 3, "3", 2, 0];

/** Rec. 709 luminance without gamma, 0-1: what a MapLibre expression can compute too. */
export function linearLuminance(hex: string): number {
  const value = hex.replace(/^#/, "");
  const full = value.length === 3 ? [...value].map((c) => c + c).join("") : value;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/**
 * A route's casing: whichever of the basemap colour and `alt` contrasts more
 * with the route, computed per feature at render time.
 */
export function routeOutlineColor(basemap: string, alt: string): Expression {
  const bgLum = linearLuminance(basemap);
  const altLum = linearLuminance(alt);
  const rgba = ["to-rgba", ["to-color", ["concat", "#", ["get", "route_color"]], "#000000"]];
  const lum = [
    "/",
    [
      "+",
      ["*", 0.2126, ["at", 0, ["var", "rgba"]]],
      ["+", ["*", 0.7152, ["at", 1, ["var", "rgba"]]], ["*", 0.0722, ["at", 2, ["var", "rgba"]]]],
    ],
    255,
  ];
  const ratio = (other: number) => [
    "/",
    ["+", ["max", ["var", "lum"], other], 0.05],
    ["+", ["min", ["var", "lum"], other], 0.05],
  ];
  return [
    "let",
    "rgba",
    rgba,
    [
      "let",
      "lum",
      lum,
      [
        "let",
        "crBg",
        ratio(bgLum),
        ["let", "crAlt", ratio(altLum), ["case", [">=", ["var", "crBg"], ["var", "crAlt"]], basemap, alt]],
      ],
    ],
  ];
}

/**
 * A highlighted stop's colour: that of a highlighted route it serves, or
 * `alt` where that colour would vanish against the basemap.
 */
export function stopColor(routeColors: Record<string, string>, colors: NetworkColors, fallback = "#888"): unknown {
  const bgLum = linearLuminance(colors.basemap);
  const altLum = linearLuminance(colors.casingAlt);
  const cases: unknown[] = [];
  for (const [routeId, raw] of Object.entries(routeColors)) {
    const hex = String(raw ?? "").trim().replace(/^#/, "");
    if (!/^[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(hex)) continue;
    const full = `#${hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex}`;
    const lum = linearLuminance(full);
    const chosen = contrast(lum, bgLum) >= contrast(lum, altLum) ? full : colors.casingAlt;
    cases.push(routeServed(routeId), chosen);
  }
  return cases.length ? ["case", ...cases, fallback] : fallback;
}

/**
 * Whether a stop serves `routeId`. The tiles store `route_ids` as the text of
 * a JSON list, so a quoted id is looked for within it - quoted so that route
 * "1" does not match "10". GeoJSON stops carry no `route_ids` and never match.
 */
export function routeServed(routeId: string): Expression {
  return ["in", JSON.stringify(String(routeId)), ["coalesce", ["get", "route_ids"], ""]];
}

interface SourceRef {
  source: string;
  "source-layer"?: string;
}

/** Where the routes and stops layers read from: tiles, or the viewer's GeoJSON. */
export function networkSources(tiles?: NetworkTiles | null): { routes: SourceRef; stops: SourceRef } {
  return tiles
    ? {
        routes: { source: "routes", "source-layer": ROUTES_SOURCE_LAYER },
        stops: { source: "stops", "source-layer": STOPS_SOURCE_LAYER },
      }
    : { routes: { source: "routes" }, stops: { source: "stops" } };
}

/** The network's layers, bottom to top, with nothing hovered or selected. */
export function networkLayers(
  colors: NetworkColors = DEFAULT_NETWORK_COLORS,
  tiles?: NetworkTiles | null,
): Record<string, unknown>[] {
  const { routes, stops } = networkSources(tiles);
  const casing = routeOutlineColor(colors.basemap, colors.casingAlt);
  const lineLayout = { "line-cap": "round", "line-join": "round", "line-sort-key": ROUTE_SORT_KEY };
  const nothing = ["==", ["get", "route_id"], "\u0000"];
  const noStop = ["==", ["get", "stop_id"], "\u0000"];
  return [
    {
      id: "routes-white",
      ...routes,
      type: "line",
      layout: lineLayout,
      paint: {
        "line-color": casing,
        "line-opacity": 1,
        "line-width": ["match", ["get", "route_type"], "3", 5, "1", 10, 7],
      },
    },
    {
      id: "routes",
      ...routes,
      type: "line",
      layout: lineLayout,
      paint: {
        "line-color": ["concat", "#", ["get", "route_color"]],
        "line-width": ["match", ["get", "route_type"], "3", 1, "1", 4, 3],
        "line-opacity": routeOpacity([]),
      },
    },
    {
      id: "routes-white-highlight",
      ...routes,
      type: "line",
      layout: lineLayout,
      filter: nothing,
      paint: {
        "line-color": casing,
        "line-opacity": 1,
        "line-width": ["match", ["get", "route_type"], "3", 10, "1", 14, 10],
      },
    },
    {
      id: "stops",
      ...stops,
      type: "circle",
      minzoom: 12,
      maxzoom: 22,
      paint: { "circle-radius": 3, "circle-color": colors.stop, "circle-opacity": 0.4 },
    },
    {
      id: "routes-highlight",
      ...routes,
      type: "line",
      filter: nothing,
      paint: {
        "line-color": ["concat", "#", ["get", "route_color"]],
        "line-opacity": 1,
        "line-width": ["match", ["get", "route_type"], "3", 5, "1", 6, 3],
      },
    },
    {
      id: "stops-highlight",
      ...stops,
      type: "circle",
      minzoom: 11,
      maxzoom: 22,
      filter: noStop,
      paint: { "circle-radius": 7, "circle-color": stopColor({}, colors), "circle-opacity": 1 },
    },
    {
      id: "stops-highlight-outer",
      ...stops,
      type: "circle",
      minzoom: 11,
      maxzoom: 22,
      filter: noStop,
      paint: { "circle-radius": 3, "circle-color": colors.paper, "circle-opacity": 1 },
    },
    {
      id: "stops-index",
      ...stops,
      type: "circle",
      paint: { "circle-opacity": 0, "circle-radius": 1 },
    },
  ];
}

/** Routes outside a selection are drawn at 0.1; with no selection, all at their type's opacity. */
export function routeOpacity(selectedRoutes: string[]): unknown {
  const byType = ["match", ["get", "route_type"], "1", 0.8, "3", 0.4, 0.5];
  if (!selectedRoutes.length) return byType;
  return ["case", ["in", ["get", "route_id"], ["literal", selectedRoutes]], byType, 0.1];
}

/** What is picked out on the map at a moment. */
export interface NetworkSelection {
  /** Routes chosen, kept highlighted; the rest are dimmed. */
  routeIds: string[];
  /** Routes and stops under the pointer. */
  hoverIds: string[];
  /** The route or stop a popup is open on. */
  clickedRouteId?: string | null;
  clickedStopId?: string | null;
  /** Stops picked out by id, for a source whose stops carry no `route_ids`. */
  stopIds?: string[];
  /** Only these routes are drawn at all; null draws the whole network. */
  onlyRoutes?: string[] | null;
  /** Routes not drawn, for a caller drawing their geometry itself. */
  hideRoutes?: string[];
  /** Only these stops are drawn; null draws all of them. */
  onlyStops?: string[] | null;
  /**
   * Hide the stops far from the rest: those the tiles flag `far`, and these
   * ids, for GeoJSON stops that carry no flag. Null shows them.
   */
  hiddenFarStops?: string[] | null;
  /** Stops drawn even when far ones are hidden: one the reader picked on its own. */
  shownStops?: string[];
}

const anyOf = (items: unknown[]): unknown => (items.length ? ["any", ...items] : false);

/** Which stops `hiddenFarStops` leaves drawn, or null for all of them. */
function farStopFilter(selection: NetworkSelection): unknown {
  const hidden = selection.hiddenFarStops;
  if (!hidden) return null;
  const keep: unknown[] = [["!=", ["get", "far"], true]];
  if (hidden.length) keep.push(["!", ["in", ["get", "stop_id"], ["literal", hidden]]]);
  const near = keep.length === 1 ? keep[0] : ["all", ...keep];
  const always = [...(selection.shownStops ?? []), ...(selection.clickedStopId ? [selection.clickedStopId] : [])];
  return always.length ? ["any", near, ["in", ["get", "stop_id"], ["literal", always]]] : near;
}

/** The filter each layer takes for `selection`; null means no filter. */
export function networkFilters(selection: NetworkSelection): Record<NetworkLayerId, unknown> {
  const highlightedRoutes: string[] = [
    ...selection.hoverIds,
    ...selection.routeIds,
    ...(selection.clickedRouteId ? [selection.clickedRouteId] : []),
  ];
  const routeHighlight = ["in", ["get", "route_id"], ["literal", highlightedRoutes]];
  const routeConditions = [
    ...(selection.onlyRoutes ? [["in", ["get", "route_id"], ["literal", selection.onlyRoutes]]] : []),
    ...(selection.hideRoutes?.length ? [["!", ["in", ["get", "route_id"], ["literal", selection.hideRoutes]]]] : []),
  ];
  const only = routeConditions.length ? ["all", ...routeConditions] : null;

  const servedRoutes = [...selection.routeIds, ...selection.hoverIds].map(routeServed);
  const named = [...selection.hoverIds, ...(selection.stopIds ?? [])];
  const pickedStops = named.length ? [["in", ["get", "stop_id"], ["literal", named]]] : [];
  const clickedStop = selection.clickedStopId ? [["==", ["get", "stop_id"], selection.clickedStopId]] : [];
  const stopHighlight = anyOf([...pickedStops, ...clickedStop, ...servedRoutes]);
  const outer = anyOf([...pickedStops, ...servedRoutes]);
  const onlyStops = selection.onlyStops ? ["in", ["get", "stop_id"], ["literal", selection.onlyStops]] : null;

  const shown = farStopFilter(selection);
  const withFar = (filter: unknown): unknown => (shown === null ? filter : filter === null ? shown : ["all", filter, shown]);

  return {
    "routes-white": only,
    routes: only,
    "routes-white-highlight": routeHighlight,
    stops: withFar(onlyStops),
    "routes-highlight": routeHighlight,
    "stops-highlight": withFar(stopHighlight),
    "stops-highlight-outer": withFar(outer),
    "stops-index": withFar(null),
  };
}
