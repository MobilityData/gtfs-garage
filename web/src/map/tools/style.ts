/**
 * The map's style panel, as on the Mobility Database full map view: a stop
 * size picked from presets or a slider, and stops hidden altogether.
 *
 * Only paint and layout properties change, so the same settings apply whether
 * the stops are the viewer's GeoJSON or the catalog's tiles.
 */

export type StopPreset = "small" | "medium" | "large" | "custom";

export interface MapStyleSettings {
  preset: StopPreset;
  /** The slider's radius, kept while another preset is picked. */
  custom: number;
  hideStops: boolean;
  /** Buildings raised from the basemap's own footprints, and the map tilted to see them. */
  buildings3d: boolean;
}

/** The feed page's presets, in pixels of radius. */
export const STOP_PRESETS: Record<Exclude<StopPreset, "custom">, number> = { small: 3, medium: 5, large: 7 };
export const CUSTOM_RADIUS = { min: 2, max: 14 } as const;
export const DEFAULT_MAP_STYLE: MapStyleSettings = { preset: "small", custom: 3, hideStops: false, buildings3d: false };

const STORAGE_KEY = "gtfs-garage.map-style";

const clampRadius = (value: number) => Math.min(CUSTOM_RADIUS.max, Math.max(CUSTOM_RADIUS.min, Math.round(value)));

export function stopRadius(settings: MapStyleSettings): number {
  return settings.preset === "custom" ? clampRadius(settings.custom) : STOP_PRESETS[settings.preset];
}

/** One property to set on one layer. */
export interface StyleChange {
  layer: string;
  kind: "paint" | "layout";
  property: string;
  value: unknown;
}

/** The layers that draw stops; hiding stops hides all of them. */
export const STOP_LAYERS = ["stops", "stops-highlight", "stops-highlight-outer", "stops-index"] as const;

/**
 * What `settings` sets on the stop layers.
 *
 * A picked-out stop is a coloured disc with a white centre, drawn at 7 and 3
 * px over plain stops of 3. Both grow with the stop size, so a picked-out stop
 * never sinks below the plain ones around it.
 */
export function styleChanges(settings: MapStyleSettings): StyleChange[] {
  const radius = stopRadius(settings);
  const visibility = settings.hideStops ? "none" : "visible";
  return [
    { layer: "stops", kind: "paint", property: "circle-radius", value: radius },
    { layer: "stops-highlight", kind: "paint", property: "circle-radius", value: Math.max(7, radius + 4) },
    { layer: "stops-highlight-outer", kind: "paint", property: "circle-radius", value: Math.max(3, radius) },
    ...STOP_LAYERS.map((layer) => ({ layer, kind: "layout" as const, property: "visibility", value: visibility })),
  ];
}

/** Settings read back from storage; anything unreadable falls back to the defaults. */
export function parseStyle(raw: string | null): MapStyleSettings {
  if (!raw) return { ...DEFAULT_MAP_STYLE };
  try {
    const value = JSON.parse(raw) as Partial<MapStyleSettings>;
    const preset: StopPreset =
      value.preset === "custom" || (typeof value.preset === "string" && value.preset in STOP_PRESETS)
        ? value.preset
        : DEFAULT_MAP_STYLE.preset;
    const custom = typeof value.custom === "number" && Number.isFinite(value.custom) ? clampRadius(value.custom) : DEFAULT_MAP_STYLE.custom;
    return { preset, custom, hideStops: value.hideStops === true, buildings3d: value.buildings3d === true };
  } catch {
    return { ...DEFAULT_MAP_STYLE };
  }
}

export function loadStyle(): MapStyleSettings {
  try {
    return parseStyle(localStorage.getItem(STORAGE_KEY));
  } catch {
    return { ...DEFAULT_MAP_STYLE };
  }
}

export function saveStyle(settings: MapStyleSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* the setting simply will not persist */
  }
}

export const BUILDINGS_LAYER = "buildings-3d";
/** Below this, footprints are specks and the tiles may not carry them. */
const BUILDINGS_MIN_ZOOM = 14;

/**
 * Where the basemap keeps its building footprints: the vector source of the
 * first layer drawn from a `building` source layer, as OpenMapTiles names it.
 * Null for a raster basemap, or none, which have no buildings to raise.
 */
export function buildingSource(layers: { source?: unknown; "source-layer"?: unknown }[]): string | null {
  const layer = layers.find((entry) => entry["source-layer"] === "building" && typeof entry.source === "string");
  return layer ? (layer.source as string) : null;
}

/** The extrusion layer for those footprints, at their mapped height where they state one. */
export function buildingsLayer(source: string): Record<string, unknown> {
  return {
    id: BUILDINGS_LAYER,
    type: "fill-extrusion",
    source,
    "source-layer": "building",
    minzoom: BUILDINGS_MIN_ZOOM,
    paint: {
      "fill-extrusion-color": "#d8d9dd",
      "fill-extrusion-height": ["coalesce", ["get", "render_height"], ["get", "height"], 8],
      "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], ["get", "min_height"], 0],
      "fill-extrusion-opacity": 0.8,
    },
  };
}
