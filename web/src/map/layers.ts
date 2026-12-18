/**
 * The feed's own layers, and how they are combined with a basemap.
 *
 * Sources and layers are declared up front rather than added in a `load`
 * handler: `load` only fires after the first paint, so in a background tab
 * (where requestAnimationFrame never runs) the layers would never exist and the
 * feed's data would silently never reach the map.
 *
 * Routes and stops are the Mobility Database feed page's own layers (see
 * `network.ts`), drawn from the catalog's PMTiles when the host passes them and
 * from the viewer's GeoJSON otherwise.
 */

import type { BasemapSpec } from "./basemap";
import { DEFAULT_NETWORK_COLORS, networkLayers, type NetworkColors, type NetworkTiles } from "./network";

export const EMPTY_FEATURE_COLLECTION = {
  type: "FeatureCollection" as const,
  features: [],
};

const geojsonSource = () => ({ type: "geojson", data: EMPTY_FEATURE_COLLECTION });

/**
 * What a route whose own colour is too pale to see is drawn in.
 *
 * GTFS defaults `route_color` to white, and a white line inside a white casing
 * is no line at all - which is how route 84 vanished from a filtered map.
 */
export const PALE_ROUTE_COLOR = "#6b7280";

/** What the highlight is drawn in when the thing highlighted has no colour of its own. */
export const HIGHLIGHT_COLOR = "#ff0066";

/**
 * A route's `route_color` as a line colour for its highlight, or null to keep
 * the highlight's own.
 *
 * Null for a colour the feed leaves empty or states unreadably, and for one too
 * pale to see against a light basemap: GTFS defaults `route_color` to white,
 * and a focused route drawn in white is a route that has vanished.
 */
export function routeLineColor(raw: unknown): string | null {
  const hex = typeof raw === "string" ? raw.trim().replace(/^#/, "") : "";
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null;
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.85 ? null : `#${hex}`;
}

/**
 * What the Quality assistant draws: a measured distance, a point the validator
 * matched, a line between two stops. Things the feed does not contain, so they
 * have a source of their own and never mix with the feed's geometry.
 */
export const ANNOTATION_COLOR = "#d9480f";
/** An annotation that broke the rule it illustrates - a distance over its limit. */
export const ANNOTATION_OVER_COLOR = "#c92a2a";
/** A figure drawn for comparison - the legs of a trip that kept within its limit. */
export const ANNOTATION_LEG_COLOR = "#495057";

export const SOURCE_IDS = ["locations", "routes", "shapes", "stops", "highlight", "annotation"] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

/**
 * What the map's own tools draw: a measured line, a followed trip. Kept out of
 * `SOURCE_IDS`, which a redraw of the feed clears; these belong to the reader.
 */
export const TOOL_SOURCE_IDS = ["measure", "follow"] as const;
export type ToolSourceId = (typeof TOOL_SOURCE_IDS)[number];

/** A measured line, in the accent of a tool rather than the feed's colours. */
export const MEASURE_COLOR = "#2563eb";
/** A followed trip's stops once the vehicle has passed them. */
export const FOLLOW_PASSED_COLOR = "#d9480f";

type StyleSpec = Record<string, unknown> & {
  sources: Record<string, unknown>;
  layers: Record<string, unknown>[];
};

/** Options for the feed's layers: the catalog's tiles, and the colours to draw against. */
export interface FeedStyleOptions {
  tiles?: NetworkTiles | null;
  colors?: NetworkColors;
}

/** GeoJSON sources, except routes and stops when the catalog's tiles draw them. */
function feedSources(tiles?: NetworkTiles | null): Record<string, unknown> {
  const sources: Record<string, unknown> = Object.fromEntries(
    [...SOURCE_IDS, ...TOOL_SOURCE_IDS].map((id) => [id, geojsonSource()]),
  );
  if (tiles) {
    sources.routes = { type: "vector", url: `pmtiles://${tiles.routes}` };
    sources.stops = { type: "vector", url: `pmtiles://${tiles.stops}` };
  }
  return sources;
}

function feedLayers(colors: NetworkColors, tiles?: NetworkTiles | null): Record<string, unknown>[] {
  return [
    // Zones first, so they sit under the lines. A zone is an area a rider can
    // be picked up in, not a thing drawn on top of the network.
    {
      id: "locations-fill",
      type: "fill",
      source: "locations",
      paint: { "fill-color": "#7c3aed", "fill-opacity": 0.12 },
    },
    {
      id: "locations-outline",
      type: "line",
      source: "locations",
      paint: { "line-color": "#7c3aed", "line-width": 1, "line-opacity": 0.5 },
    },
    // Shapes no route claims (feeds whose trips.txt has no shape_id) still need
    // drawing, otherwise those feeds render an empty map.
    {
      id: "shapes",
      type: "line",
      source: "shapes",
      paint: { "line-color": "#9ca3af", "line-width": 1.5, "line-opacity": 0.6 },
    },
    ...networkLayers(colors, tiles),
    {
      id: "highlight-fill",
      type: "fill",
      source: "highlight",
      filter: ["==", ["geometry-type"], "Polygon"],
      paint: { "fill-color": HIGHLIGHT_COLOR, "fill-opacity": 0.25 },
    },
    {
      id: "highlight-line",
      type: "line",
      source: "highlight",
      filter: ["!=", ["geometry-type"], "Point"],
      layout: { "line-cap": "round", "line-join": "round" },
      // A focused route's shapes carry its own colour, so the line reads as
      // the same route it is everywhere else; anything else - a row picked in
      // a table - has none and keeps the highlight's own.
      paint: {
        "line-color": ["coalesce", ["get", "highlight_color"], HIGHLIGHT_COLOR],
        "line-width": 5,
        "line-opacity": 0.95,
      },
    },
    {
      id: "highlight-point-outer",
      type: "circle",
      source: "highlight",
      filter: ["==", ["geometry-type"], "Point"],
      paint: { "circle-radius": 9, "circle-color": "#ffffff", "circle-opacity": 1 },
    },
    {
      id: "highlight-point",
      type: "circle",
      source: "highlight",
      filter: ["==", ["geometry-type"], "Point"],
      paint: { "circle-radius": 6, "circle-color": HIGHLIGHT_COLOR, "circle-opacity": 1 },
    },
    // A followed trip: its way, faint, and its stops, lit once passed.
    {
      id: "follow-line",
      type: "line",
      source: "follow",
      filter: ["!=", ["geometry-type"], "Point"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#1c1e21", "line-width": 4, "line-opacity": 0.35 },
    },
    {
      id: "follow-stops",
      type: "circle",
      source: "follow",
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": ["case", ["get", "passed"], 6, 4],
        "circle-color": ["case", ["get", "passed"], FOLLOW_PASSED_COLOR, "#ffffff"],
        "circle-stroke-color": ["case", ["get", "passed"], "#ffffff", "#1c1e21"],
        "circle-stroke-width": 2,
      },
    },
    // On top of everything: an annotation is the thing a step is pointing at.
    // A zone is filled lightly, so it reads as an area, and outlined below.
    {
      id: "annotation-fill",
      type: "fill",
      source: "annotation",
      filter: ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]],
      paint: { "fill-color": ["match", ["get", "tone"], "over", ANNOTATION_OVER_COLOR, ANNOTATION_COLOR], "fill-opacity": 0.18 },
    },
    {
      id: "annotation-line",
      type: "line",
      source: "annotation",
      filter: ["!=", ["geometry-type"], "Point"],
      layout: { "line-cap": "round" },
      paint: {
        "line-color": ["match", ["get", "tone"], "over", ANNOTATION_OVER_COLOR, "leg", ANNOTATION_LEG_COLOR, ANNOTATION_COLOR],
        "line-width": 3,
        "line-dasharray": [2, 1.5],
      },
    },
    {
      id: "annotation-point",
      type: "circle",
      source: "annotation",
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": 6,
        "circle-color": ["match", ["get", "tone"], "over", ANNOTATION_OVER_COLOR, ANNOTATION_COLOR],
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 2,
      },
    },
    // The measure tool's line and points, over everything: the reader drew them.
    {
      id: "measure-line",
      type: "line",
      source: "measure",
      filter: ["!=", ["geometry-type"], "Point"],
      layout: { "line-cap": "round" },
      paint: { "line-color": MEASURE_COLOR, "line-width": 2.5, "line-dasharray": [2, 1.5] },
    },
    {
      id: "measure-point",
      type: "circle",
      source: "measure",
      filter: ["==", ["geometry-type"], "Point"],
      paint: { "circle-radius": 5, "circle-color": "#ffffff", "circle-stroke-color": MEASURE_COLOR, "circle-stroke-width": 2.5 },
    },
  ];
}

function emptyStyle(): StyleSpec {
  return { version: 8, sources: {}, layers: [] };
}

/**
 * Build the complete style: the basemap underneath, the feed's layers on top.
 *
 * A vector basemap is fetched and merged rather than referenced by URL, so the
 * map is constructed from one complete style object and the feed's layers exist
 * from the first frame.
 */
export async function buildStyle(
  basemap: BasemapSpec,
  options: FeedStyleOptions = {},
): Promise<Record<string, unknown>> {
  let style = emptyStyle();

  if (basemap.kind === "vector" && basemap.url) {
    try {
      const response = await fetch(basemap.url);
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      style = (await response.json()) as StyleSpec;
      // The published style carries no attribution, but the data and design
      // licences require it, so attach it to every source it came with.
      if (basemap.attribution) {
        for (const source of Object.values(style.sources) as Record<string, unknown>[]) {
          source.attribution = basemap.attribution;
        }
      }
    } catch (error) {
      console.error(`Basemap ${basemap.url} could not be loaded; continuing without one.`, error);
      style = emptyStyle();
    }
  } else if (basemap.kind === "raster" && basemap.url) {
    style.sources.basemap = {
      type: "raster",
      tiles: [basemap.url],
      tileSize: 256,
      attribution: basemap.attribution,
    };
    style.layers.push({ id: "basemap", type: "raster", source: "basemap", minzoom: 0, maxzoom: 22 });
  }

  Object.assign(style.sources, feedSources(options.tiles));
  style.layers.push(...feedLayers(options.colors ?? DEFAULT_NETWORK_COLORS, options.tiles));
  return style;
}
