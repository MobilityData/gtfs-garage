import type MapLibre from "maplibre-gl";

import type { Dom } from "../dom";
import type { FocusResult, MapAnnotation } from "../mount";
import type { FeatureCollection, GeoJsonKind, ViewerSource } from "../sources/types";
import type { AppState } from "../state";
import { resolveBasemap } from "./basemap";
import { bboxOf } from "./geo";
import { buildStyle, EMPTY_FEATURE_COLLECTION, PALE_ROUTE_COLOR, routeLineColor, SOURCE_IDS, type SourceId } from "./layers";
import {
  DEFAULT_NETWORK_COLORS,
  NETWORK_LAYER_IDS,
  stopColor,
  networkFilters,
  routeOpacity,
  ROUTES_SOURCE_LAYER,
  type NetworkColors,
  type NetworkTiles,
} from "./network";
import { HoverPanel, routePopup, stopPopup } from "./popups";
import { borrowMapRoom, returnMapRoom } from "../ui/map-room";
import { positionAt, schedule } from "./motion";
import { createRedrawSchedule } from "./redraw";

const MAP_VISIBLE_KEY = "gtfs-garage.map-visible";



/** Drawn in this order: the coloured routes first, so something useful appears
 * within a second even on a feed whose shapes take half a minute. */
/** How many routes, and shapes, a tile-mode focus is framed on at most. */
const FRAME_ROUTE_LIMIT = 50;
/** Trip rows read to find those routes' shapes: one page, the most the API serves. */
const FRAME_TRIP_ROWS = 500;

const LAYER_ORDER: GeoJsonKind[] = ["routes", "locations", "stops", "shapes"];

const LAYER_NOUNS: Record<GeoJsonKind, string> = {
  routes: "routes",
  stops: "stops",
  shapes: "shapes",
  locations: "zones",
};


/** How strongly the network is drawn while a tour is open: see `mute`. */
const MUTED_OPACITY = 0.3;

export class MapController {
  private readonly map: any;
  private ready: Promise<void>;

  /**
   * A vector basemap has to be fetched before the map is constructed, and
   * MapLibre itself is fetched here rather than imported at the top of the
   * file.
   *
   * That is what keeps it optional. A host that mounts the viewer without the
   * map part never reaches this method, so its bundler never follows the
   * import and none of MapLibre's ~1 MB is downloaded. A static import would
   * make it a cost every consumer pays whether or not they show a map.
   */
  static async create(
    dom: Dom,
    state: AppState,
    source: ViewerSource,
    basemap?: string | null,
    options: MapOptions = {},
  ): Promise<MapController> {
    const tiles = options.pmtiles ?? null;
    const spec = resolveBasemap(basemap);
    // Every basemap preset is light, which the defaults are for. With none, the
    // network sits on the viewer's own background, dark in the dark theme.
    const backdrop = spec.kind === "none" ? themeBackground(dom.el("map")) : null;
    const colors = {
      ...DEFAULT_NETWORK_COLORS,
      ...(backdrop ? { basemap: backdrop, paper: backdrop } : {}),
      ...options.colors,
    };
    const [maplibregl, style] = await Promise.all([
      import("maplibre-gl").then((module) => module.default),
      buildStyle(spec, { tiles, colors }),
    ]);
    // Fetched like MapLibre, and only for a host that has tiles to read.
    if (tiles) await registerPmtiles(maplibregl);
    return new MapController(maplibregl, dom, state, source, style, tiles, colors, spec);
  }

  /** Cancels an in-flight refresh when a new feed arrives mid-draw. */
  private drawing: AbortController | null = null;
  /** The first full draw, while it is still running. See `highlight`. */
  private pendingRefresh: Promise<void> | null = null;

  /** Layers the server thinned to fit, and by how much. */
  private readonly simplifiedLayers = new Map<GeoJsonKind, number>();

  private readonly hoverPanel: HoverPanel;
  /** Routes and stops under the pointer. */
  private hoverIds: string[] = [];
  /** The route or stop whose popup is open. */
  private clicked: { routeId?: string; stopId?: string } = {};
  private popup: MapLibre.Popup | null = null;
  /** Route colours seen so far, for colouring the stops of highlighted routes. */
  private readonly routeColors = new Map<string, string>();
  private selectionQueued = false;
  private muteQueued = false;

  /**
   * The route features as drawn, kept for framing a focus.
   *
   * `querySourceFeatures` only returns what is currently in view, so framing
   * on it cannot move the map to a route that is off screen - which is every
   * route, the moment a feed covers more than one city. This is the same
   * object MapLibre already holds, so keeping it costs nothing.
   */
  private routeFeatures: FeatureCollection = { type: "FeatureCollection", features: [] };
  /** The stops as drawn, for framing a focus that has no lines to frame on. */
  private stopFeatures: FeatureCollection = { type: "FeatureCollection", features: [] };

  /** The mark left by `focusStop`, so the next call can move it. */
  private stopMark: MapLibre.Marker | null = null;

  /** The labels of the current annotation, removed with it. */
  private annotationLabels: MapLibre.Marker[] = [];
  /** The motion playing with the current annotation, stopped with it. */
  private motionFrame: number | null = null;

  /**
   * What is currently in focus, so a redraw can put it back.
   *
   * `isolate` is the difference between "this route and nothing else" and
   * "this route, picked out against the rest of the network". Both keep the
   * route emphasised; only the first hides everything around it.
   */
  private focus: {
    routeIds: string[];
    stopIds: string[];
    extra: FeatureCollection | null;
    isolate: boolean;
  } | null = null;

  private constructor(
    private readonly maplibregl: typeof MapLibre,
    private readonly dom: Dom,
    private readonly state: AppState,
    private readonly source: ViewerSource,
    style: Record<string, unknown>,
    private tiles: NetworkTiles | null,
    private readonly colors: NetworkColors,
    private readonly basemap: ReturnType<typeof resolveBasemap>,
  ) {
    this.map = new maplibregl.Map({
      // The element itself, not an id: the viewer builds its own markup and
      // tags elements with data-el, so there is no id for MapLibre to find.
      container: dom.el("map"),
      center: [0, 20],
      zoom: 1,
      attributionControl: { compact: true },
      // `buildStyle` composes the basemap with this viewer's own layers and is
      // covered by layers.test.ts; it is typed as a plain record, not against
      // MapLibre.
      style: style as MapLibre.StyleSpecification,
    });
    this.map.addControl(new this.maplibregl.NavigationControl(), "top-right");
    this.map.addControl(new this.maplibregl.ScaleControl());

    this.hoverPanel = new HoverPanel(dom.el("map"));
    // As on the feed page: what is under the pointer is listed and picked out,
    // and a click opens the route's or stop's details.
    this.map.on("mousemove", (event: any) => this.hover(event.point));
    this.map.on("mouseout", () => this.hover(null));
    this.map.on("click", (event: any) => this.click(event));

    this.ready = this.styleReady();

    this.dom.el("toggle-map-btn").addEventListener("click", () => this.setVisible(!this.isVisible()));
  }

  /** Resolves once the style object exists, which does not require a paint. */
  private styleReady(): Promise<void> {
    return new Promise((resolve) => {
      const poll = () => {
        if (this.map.getSource("stops")) resolve();
        else window.setTimeout(poll, 50);
      };
      poll();
    });
  }

  /**
   * See `MapHandle.useTiles`. The routes and stops sources change type, which
   * MapLibre cannot do in place, so the style is rebuilt; the caller redraws.
   */
  async useTiles(tiles: NetworkTiles | null): Promise<void> {
    if (tiles?.routes === this.tiles?.routes && tiles?.stops === this.tiles?.stops) return;
    await this.ready;
    if (tiles) await registerPmtiles(this.maplibregl);
    const style = await buildStyle(this.basemap, { tiles, colors: this.colors });
    this.drawing?.abort();
    this.tiles = tiles;
    this.framedTiles = false;
    this.state.mapDataLoaded = false;
    this.map.setStyle(style as MapLibre.StyleSpecification, { diff: false });
    this.ready = this.styleReady();
    await this.ready;
  }

  /**
   * See `MapHandle.resize`. Also where the map learns whether the screen has a
   * place for it: the viewer starts on a layout without one, so nothing is
   * drawn or fetched until a screen that shows the map is opened.
   */
  resize(): void {
    const inUse = this.inUse();
    this.dom.el("toggle-map-btn").hidden = !inUse;
    if (!inUse) return;
    this.map.resize();
    if (this.isVisible() && !this.state.mapDataLoaded) {
      void this.refresh().catch((error) => console.error("Map layers failed to load:", error));
    }
  }

  isVisible(): boolean {
    return !this.dom.el("map-pane").hidden;
  }

  /** Whether the current screen has a place for the map at all. */
  private inUse(): boolean {
    return this.dom.el("content").dataset.layout !== "none";
  }

  /** Restore the saved preference; defaults to shown. */
  restoreVisibility(): void {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(MAP_VISIBLE_KEY);
    } catch {
      /* private browsing - fall through to the default */
    }
    this.setVisible(saved !== "0");
  }

  setVisible(visible: boolean): void {
    this.dom.el("map-pane").hidden = !visible;
    this.dom.el("toggle-map-btn").textContent = visible ? "Hide map" : "Show map";
    try {
      localStorage.setItem(MAP_VISIBLE_KEY, visible ? "1" : "0");
    } catch {
      /* preference simply will not persist */
    }
    if (!visible || !this.inUse()) return;

    this.map.resize();
    // `refresh` publishes itself as `pendingRefresh`, so anything drawn while
    // it runs waits for it rather than being wiped by it.
    if (!this.state.mapDataLoaded) {
      void this.refresh().catch((error) => console.error("Map layers failed to load:", error));
    }
  }

  private async setSourceData(id: SourceId, data: unknown): Promise<void> {
    await this.ready;
    // Routes and stops are tiles when the host passed them: nothing to set.
    if (this.tiles && (id === "routes" || id === "stops")) return;
    this.map.getSource(id).setData(data);
  }

  private fitTo(collection: FeatureCollection, maxZoom: number): void {
    const bbox = bboxOf(collection);
    if (bbox) this.map.fitBounds(bbox, { padding: 40, maxZoom, duration: 600 });
  }

  /**
   * Show these routes and nothing else, or go back to the whole network.
   *
   * The cheap half is a filter on the layer the feed is already drawn into:
   * the `routes` source carries `route_id` on every feature, so narrowing to
   * one costs a style update and no request, which is what makes it usable on
   * a feed whose shapes took half a minute to arrive.
   *
   * That layer holds **one representative shape per route**, though, so for a
   * single route the caller can pass the route's own shapes in `extra` and get
   * all of its variants rather than one of them. A route whose trips name no
   * shape at all has neither, which is why this reports how much it drew: an
   * empty map with a panel claiming to show a route is worse than saying there
   * is nothing to show.
   *
   * `shapes` holds the lines no route claims, and `stops` every stop in the
   * feed. Neither can be filtered to a route - their features carry no
   * route_id - so both are hidden while a focus is on, but only when the focus
   * has something of its own to put there.
   */
  async focusRoutes(
    routeIds: string[] | null,
    extra?: FeatureCollection | null,
    isolate = true,
    stopIds: string[] = [],
  ): Promise<FocusResult> {
    await this.ready;
    // Asked to show something, so show the map - and wait for the first draw if
    // it is still running, since a filter set before the layer exists applies
    // to nothing.
    if (routeIds && !this.isVisible()) this.setVisible(true);
    if (this.pendingRefresh) await this.pendingRefresh;

    this.focus = routeIds === null ? null : { routeIds, stopIds, extra: extra ?? null, isolate };
    // The mark belongs to whatever was in focus when it was left. A screen
    // showing something else should not inherit a pin on someone's stop.
    if (routeIds === null) {
      this.stopMark?.remove();
      this.stopMark = null;
    }
    return this.applyFocus();
  }

  /**
   * Put the current focus on the map, and say how many features it drew.
   *
   * Separate from `focusRoutes` because a redraw has to reapply it: `refresh`
   * clears every source, and a focus set while the feed was still streaming
   * would otherwise be wiped by the draw it was waiting for.
   */
  private async applyFocus(): Promise<FocusResult> {
    // A popup belongs to the screen it was opened on.
    this.popup?.remove();
    this.popup = null;
    this.clicked = {};
    const focus = this.focus;
    const routeIds = focus?.routeIds ?? [];
    const stopIds = focus?.stopIds ?? [];

    // With tiles, the network is not held here, so what a focus draws is what
    // it names; from GeoJSON it is counted against what was drawn.
    const wantedRoutes = new Set(routeIds);
    const focusedRoutes = this.tiles
      ? this.renderedRoutes(routeIds)
      : this.routeFeatures.features.filter((feature) =>
          wantedRoutes.has((feature.properties as { route_id?: string }).route_id ?? ""),
        );
    this.rememberColors(focusedRoutes.map((feature) => feature.properties ?? {}));
    // A route outside the loaded tiles has no feature to take its colour from.
    if (this.tiles && routeIds.length === 1 && !focusedRoutes.length) {
      const route = await this.routeRow(routeIds[0]);
      if (route) focusedRoutes.push({ type: "Feature", geometry: null as never, properties: route });
    }
    const ownLines = focus?.extra?.features.length ?? 0;
    const lines = ownLines + (this.tiles ? routeIds.length : focusedRoutes.length);

    // The highlight carries the focused route's own geometry, in the route's
    // colour when there is one route to take it from. A route too pale to see
    // is drawn grey.
    const color =
      focusedRoutes.length === 1
        ? (routeLineColor((focusedRoutes[0].properties as { route_color?: string }).route_color) ??
          PALE_ROUTE_COLOR)
        : null;
    const extra = focus?.extra ?? EMPTY_FEATURE_COLLECTION;
    await this.setSourceData(
      "highlight",
      color
        ? {
            ...extra,
            features: extra.features.map((feature) => ({
              ...feature,
              // A colour the caller already gave a feature wins: it knows
              // which route each shape belongs to, and this only knows one.
              properties: { highlight_color: color, ...feature.properties },
            })),
          }
        : extra,
    );

    const wantedStops = new Set(stopIds);
    const points = !wantedStops.size
      ? 0
      : this.tiles
        ? wantedStops.size
        : this.stopFeatures.features.filter((feature) =>
            wantedStops.has((feature.properties as { stop_id?: string }).stop_id ?? ""),
          ).length;

    // Isolating hides everything else, but only when the focus has something
    // of its own to put there: an empty map tells a reader less than the
    // network they can at least orient by.
    this.isolating = Boolean(focus?.isolate) && lines + points > 0;
    this.applySelection();
    this.applyMute();
    return { lines, points };
  }

  private rememberColors(properties: Record<string, unknown>[]): void {
    for (const p of properties) {
      if (p.route_id !== undefined && p.route_color) this.routeColors.set(String(p.route_id), String(p.route_color));
    }
  }

  /** Route features of the tiles currently loaded, for their colour. */
  private renderedRoutes(routeIds: string[]): FeatureCollection["features"] {
    if (!routeIds.length || !this.map.getSource("routes")) return [];
    try {
      const found = this.map.querySourceFeatures("routes", {
        sourceLayer: ROUTES_SOURCE_LAYER,
        filter: ["in", ["get", "route_id"], ["literal", routeIds]],
      });
      const seen = new Map<string, FeatureCollection["features"][number]>();
      for (const feature of found) seen.set(String(feature.properties?.route_id), feature);
      return [...seen.values()];
    } catch {
      return [];
    }
  }

  /**
   * Put the focus, the hover and the clicked feature on the network layers.
   *
   * The feed page's model: selected routes stay at full strength over a
   * dimmed network and are picked out with a casing, and so are their stops.
   * Garage adds isolation - the focus and nothing else - and routes whose own
   * shapes the caller draws, whose one representative line would show a
   * stretch a trip never runs.
   */
  private applySelection(): void {
    // Asked before the layers exist: done once they do. Not `isStyleLoaded`,
    // which is false whenever a tile is loading - with tiles, nearly always.
    if (!this.map.getLayer("routes")) {
      if (!this.selectionQueued) {
        this.selectionQueued = true;
        void this.ready.then(() => {
          this.selectionQueued = false;
          this.applySelection();
        });
      }
      return;
    }
    const focus = this.focus;
    const routeIds = focus?.routeIds ?? [];
    const stopIds = focus?.stopIds ?? [];
    const ownLines = (focus?.extra?.features.length ?? 0) > 0;
    const isolating = this.isolating;
    const showingStops = isolating && stopIds.length > 0;

    // As on the feed page: a list - a screen's routes, a filter's result - is
    // a filter, drawn plain with the rest dimmed or hidden; one route picked on
    // its own is outlined, and so are its stops.
    const picked = !ownLines && routeIds.length === 1 ? routeIds : [];
    const filters = networkFilters({
      routeIds: picked,
      hoverIds: this.hoverIds,
      clickedRouteId: this.clicked.routeId,
      clickedStopId: this.clicked.stopId,
      stopIds,
      onlyRoutes: isolating ? (ownLines ? [] : routeIds) : null,
      hideRoutes: ownLines ? routeIds : [],
      onlyStops: isolating ? (showingStops ? stopIds : []) : null,
    });
    for (const id of NETWORK_LAYER_IDS) {
      if (this.map.getLayer(id)) this.map.setFilter(id, filters[id]);
    }
    // A highlighted stop takes the colour of the route it is highlighted for.
    const coloured = Object.fromEntries(
      [...this.hoverIds, ...(routeIds.length === 1 ? routeIds : [])].flatMap((id) => {
        const color = this.routeColors.get(id);
        return color ? [[id, color]] : [];
      }),
    );
    if (this.map.getLayer("stops-highlight")) {
      this.map.setPaintProperty("stops-highlight", "circle-color", stopColor(coloured, this.colors));
    }
    this.base.set("routes|line-opacity", routeOpacity(isolating || ownLines ? [] : routeIds));
    // Unrouted shapes and zones carry no route_id: hidden while isolating.
    this.map.setLayoutProperty("shapes", "visibility", isolating ? "none" : "visible");
  }

  /** What is under the pointer, listed in the panel and picked out on the map. */
  private hover(point: { x: number; y: number } | null): void {
    const features = point ? this.featuresAt(point, ["stops", "routes", "routes-white"]) : [];
    const ids = features.map((feature: any) =>
      String(feature.properties?.route_id ?? feature.properties?.stop_id ?? ""),
    );
    this.map.getCanvas().style.cursor = features.length ? "pointer" : "";
    this.rememberColors(features.map((feature: any) => feature.properties ?? {}));
    this.hoverPanel.show(features.map((feature: any) => ({
      isStop: feature.layer.id === "stops",
      properties: feature.properties ?? {},
    })));
    if (ids.join("\u0000") === this.hoverIds.join("\u0000")) return;
    this.hoverIds = ids;
    this.applySelection();
  }

  private click(event: any): void {
    const [feature] = this.featuresAt(event.point, ["stops-highlight", "stops", "routes-highlight", "routes", "routes-white"]);
    this.popup?.remove();
    this.popup = null;
    if (!feature) {
      this.clicked = {};
      this.applySelection();
      return;
    }
    const isStop = String(feature.layer.id).startsWith("stops");
    const properties = feature.properties ?? {};
    this.clicked = isStop ? { stopId: String(properties.stop_id) } : { routeId: String(properties.route_id) };
    this.popup = new this.maplibregl.Popup({ maxWidth: "320px" })
      .setLngLat(event.lngLat)
      .setDOMContent(isStop ? stopPopup(properties) : routePopup(properties))
      .addTo(this.map);
    this.popup.on("close", () => {
      this.clicked = {};
      this.applySelection();
    });
    this.applySelection();
  }

  private featuresAt(point: { x: number; y: number }, layers: string[]): any[] {
    const present = layers.filter((id) => this.map.getLayer(id));
    if (!present.length) return [];
    return this.map.queryRenderedFeatures([point.x, point.y], { layers: present });
  }

  /**
   * Draw the network faintly, or as usual again.
   *
   * While a tour is open the map is there to show what its steps draw; the
   * network at full strength reads as something selected, and a dense line
   * can look like a block picked out. Not while a step isolates what it
   * focuses on: that is the subject, and the rest is hidden already.
   */
  mute(on: boolean): void {
    if (this.muted === on) return;
    this.muted = on;
    this.applyMute();
  }

  private muted = false;
  private isolating = false;
  /** Each network layer's opacity as last set, before muting. */
  private readonly base = new Map<string, unknown>([
    ["routes|line-opacity", routeOpacity([])],
    ["routes-white|line-opacity", 1],
    ["shapes|line-opacity", 0.6],
    ["stops|circle-opacity", 0.4],
    ["locations-fill|fill-opacity", 0.12],
    ["locations-outline|line-opacity", 0.5],
  ]);

  private applyMute(): void {
    // Asked before the layers exist: done once they do. See `applySelection`.
    if (!this.map.getLayer("routes")) {
      if (!this.muteQueued) {
        this.muteQueued = true;
        void this.ready.then(() => {
          this.muteQueued = false;
          this.applyMute();
        });
      }
      return;
    }
    const factor = this.muted && !this.isolating ? MUTED_OPACITY : 1;
    for (const [key, value] of this.base) {
      const [layer, property] = key.split("|");
      if (!this.map.getLayer(layer)) continue;
      this.map.setPaintProperty(layer, property, factor === 1 ? value : ["*", factor, value]);
    }
  }

  /**
   * Frame the map on what the focus is showing.
   *
   * `stopsOnly` frames on the focused stops instead of the route's line, for a
   * caller that has narrowed to part of a route - one trip of it, say. The
   * line is still drawn, but framing on it would hold the viewport over the
   * whole route and a short working would move the map not at all, which reads
   * as a click that did nothing.
   */
  async frameFocus(routeIds: string[], options: { stopsOnly?: boolean } = {}): Promise<void> {
    await this.ready;
    // A deep link opens a route while the feed's geometry is still streaming;
    // framing before it lands would frame nothing.
    if (this.pendingRefresh) await this.pendingRefresh;

    const wanted = new Set(routeIds);
    const wantedStops = new Set(this.focus?.stopIds ?? []);
    // A route with no shapes still has stops, and framing on them is the
    // difference between showing it and showing the whole world. With tiles
    // the network is not held here, so the stops are asked for by id.
    const stops = this.tiles
      ? await this.stopsById([...wantedStops])
      : this.stopFeatures.features.filter((feature) =>
          wantedStops.has((feature.properties as { stop_id?: string }).stop_id ?? ""),
        );
    const lines = [
      ...(this.focus?.extra?.features ?? []),
      ...(this.tiles
        ? await this.tileRouteLines(routeIds)
        : this.routeFeatures.features.filter((feature) =>
            wanted.has((feature.properties as { route_id?: string }).route_id ?? ""),
          )),
    ];

    // Only when there is something to frame on: a stop with no position in the
    // feed must leave the viewport alone rather than fly to nowhere.
    const features = options.stopsOnly && stops.length ? stops : [...lines, ...stops];
    if (features.length) this.fitTo({ type: "FeatureCollection", features }, 14);
  }

  /**
   * Lines to frame routes on when they are tiles. `querySourceFeatures` only
   * sees the tiles loaded in view, so routes elsewhere are framed on shapes
   * their trips use, asked for by id. Bounded: framing needs the extent, not
   * every shape of a network.
   */
  private async tileRouteLines(routeIds: string[]): Promise<FeatureCollection["features"]> {
    const lines = this.renderedRoutes(routeIds);
    const loaded = new Set(lines.map((feature) => String(feature.properties?.route_id)));
    const missing = routeIds.filter((id) => !loaded.has(id)).slice(0, FRAME_ROUTE_LIMIT);
    if (!missing.length) return lines;
    try {
      const trips = await this.source.query(
        "trips",
        [{ column: "route_id", op: "in", value: missing.join(",") }],
        1,
        FRAME_TRIP_ROWS,
      );
      const at = trips.columns.indexOf("shape_id");
      const shapeIds = [...new Set(trips.rows.map((row) => row[at]).filter((id): id is string => Boolean(id)))];
      if (at >= 0 && shapeIds.length) {
        lines.push(...(await this.source.geojson("shapes", shapeIds.slice(0, FRAME_ROUTE_LIMIT))).features);
      }
    } catch {
      /* framed on what is loaded */
    }
    return lines;
  }

  /** One route's row, for its colour when no tile holding it is loaded. */
  private async routeRow(routeId: string): Promise<Record<string, string> | null> {
    try {
      const page = await this.source.query("routes", [{ column: "route_id", op: "eq", value: routeId }], 1, 1);
      const row = page.rows[0];
      if (!row) return null;
      return Object.fromEntries(page.columns.map((column, index) => [column, row[index] ?? ""]));
    } catch {
      return null;
    }
  }

  /** Stops by id from the source, for a map whose stops are tiles. */
  private async stopsById(ids: string[]): Promise<FeatureCollection["features"]> {
    if (!ids.length) return [];
    try {
      return (await this.source.geojson("stops", ids)).features;
    } catch {
      return [];
    }
  }

  /**
   * Centre on one stop and mark it, so a row in a table has a place on the map.
   *
   * The mark is a DOM marker rather than a layer: the `highlight` source is
   * already carrying the focused route's own geometry, and borrowing it here
   * would erase the route to show one of its stops. Returns whether the stop
   * has a position at all - plenty of feeds have stops with no coordinates,
   * and a reader deserves to be told rather than watch nothing happen.
   */
  async focusStop(stopId: string): Promise<boolean> {
    await this.ready;
    if (!this.isVisible()) this.setVisible(true);
    if (this.pendingRefresh) await this.pendingRefresh;

    const feature = this.tiles
      ? (await this.stopsById([stopId]))[0]
      : this.stopFeatures.features.find(
          (entry) => ((entry.properties as { stop_id?: string }).stop_id ?? "") === stopId,
        );
    const centre = (feature?.geometry as { coordinates?: [number, number] } | undefined)?.coordinates;
    if (!centre) return false;

    this.map.easeTo({ center: centre, zoom: Math.max(this.map.getZoom(), 14), duration: 600 });

    // One mark at a time: clicking down a list of stops should move the mark,
    // not leave a trail of them.
    this.stopMark?.remove();
    const element = document.createElement("div");
    element.className = "stop-mark";
    this.stopMark = new this.maplibregl.Marker({ element }).setLngLat(centre).addTo(this.map);
    return true;
  }

  /** See `MapHandle.annotate`. */
  async annotate(annotation: MapAnnotation | null, options: { frame?: boolean } = {}): Promise<void> {
    this.stopMotion();
    for (const label of this.annotationLabels) label.remove();
    this.annotationLabels = [];
    if (!annotation) {
      await this.setSourceData("annotation", EMPTY_FEATURE_COLLECTION);
      if (returnMapRoom(this.dom.el("content"))) this.resize();
      return;
    }
    if (borrowMapRoom(this.dom.el("content"))) this.resize();
    if (!this.isVisible()) this.setVisible(true);
    if (this.pendingRefresh) await this.pendingRefresh;
    await this.setSourceData("annotation", annotation.features);

    for (const label of annotation.labels) {
      const element = document.createElement("div");
      element.className = `annotation-label${label.tone ? ` annotation-${label.tone}` : ""}`;
      // Text only: a label can carry a stop name, which is the feed's to choose.
      element.textContent = label.text;
      this.annotationLabels.push(new this.maplibregl.Marker({ element }).setLngLat(label.at).addTo(this.map));
    }

    if (options.frame) {
      const points = annotation.labels.map((label) => ({
        type: "Feature" as const,
        properties: {},
        geometry: { type: "Point" as const, coordinates: label.at },
      }));
      this.fitTo({ type: "FeatureCollection", features: [...annotation.features.features, ...points] } as FeatureCollection, 16);
    }
    if (annotation.motion) this.play(annotation.motion);
    for (const motion of annotation.motions ?? []) this.play(motion);
  }

  /** Which set of motions is current; a loop of an older one stops at its next frame. */
  private motionToken = 0;

  private stopMotion(): void {
    this.motionToken += 1;
    if (this.motionFrame !== null) cancelAnimationFrame(this.motionFrame);
    this.motionFrame = null;
  }

  /** Move a marker along `motion` until the annotation changes. See `MapMotion`. */
  private play(motion: MapAnnotation["motion"] & object): void {
    const path = motion.path;
    if (path.length < 2) return;
    if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const plan = schedule(motion);

    // The dot is the marker; its text hangs beside it, on the left once it
    // nears the right edge, where it would otherwise run off the map.
    const element = document.createElement("div");
    element.className = `annotation-vehicle${motion.look === "ghost" ? " annotation-vehicle-ghost" : ""}`;
    const bubble = document.createElement("span");
    bubble.className = "annotation-vehicle-text";
    element.append(bubble);
    const marker = new this.maplibregl.Marker({ element }).setLngLat(path[0].at).addTo(this.map);
    this.annotationLabels.push(marker);

    let started: number | null = null;
    let pass = -1;
    let reached = -1;
    const token = this.motionToken;
    const frame = (now: number) => {
      if (token !== this.motionToken) return;
      started ??= now;
      const elapsed = now - started;
      const thisPass = Math.floor(elapsed / plan.total);
      if (thisPass !== pass) {
        pass = thisPass;
        reached = -1;
        motion.onReach?.(-1);
      }
      const { at, from } = positionAt(path, plan, elapsed);
      marker.setLngLat(at);
      // Reaching an entry is passing it, or arriving at the last one.
      while (reached < from) {
        reached += 1;
        motion.onReach?.(reached);
      }
      const entry = path[from];
      // Text only: it can carry a stop name, which is the feed's to choose.
      if (bubble.textContent !== entry.text) bubble.textContent = entry.text;
      element.classList.toggle("annotation-over", entry.tone === "over");
      element.classList.toggle("annotation-flip", this.map.project(at).x > this.map.getContainer().clientWidth - bubble.offsetWidth - 32);
      this.motionFrame = requestAnimationFrame(frame);
    };
    this.motionFrame = requestAnimationFrame(frame);
  }

  async highlight(collection: FeatureCollection, options: { point?: boolean } = {}): Promise<void> {
    // Asked to see something on the map, so show the map.
    if (!this.isVisible()) this.setVisible(true);
    // Revealing the map may have started the first full draw, which wipes every
    // source. Without waiting, clicking a row before the map has ever loaded
    // revealed it with nothing selected.
    if (this.pendingRefresh) await this.pendingRefresh;
    await this.setSourceData("highlight", collection);
    if (collection.features.length) this.fitTo(collection, options.point ? 16 : 14);
  }

  private showProgress(text: string): void {
    const element = this.dom.el("map-progress");
    element.textContent = text;
    element.hidden = text === "";
  }

  /**
   * Draw one layer as it arrives.
   *
   * The features are handed over repeatedly rather than once at the end, so a
   * large feed paints steadily instead of freezing the tab and then jumping.
   * Returns what was collected, for the caller to frame the view with.
   */
  private async drawLayer(kind: GeoJsonKind, signal: AbortSignal): Promise<void> {
    const collection: FeatureCollection = { type: "FeatureCollection", features: [] };
    let total = 0;
    let framed = false;
    // Growth-based, not per batch: see redraw.ts for why that matters.
    const redrawDue = createRedrawSchedule();
    let simplified = 0;
    // Redraws are chained rather than fired in parallel: each hands MapLibre
    // the whole collection, and overlapping them would only duplicate that.
    let redrawing: Promise<void> = Promise.resolve();

    await this.source.geojsonStream(
      kind,
      (message) => {
        if (message.type === "header") {
          total = message.total;
          // Above a vertex budget the server sends every nth point of each
          // line. No shape is dropped, but the detail is reduced, and quietly
          // showing a coarser map than the feed contains would be misleading.
          if (message.step > 1) simplified = message.step;
          this.showProgress(`Drawing 0 of ${total.toLocaleString()} ${LAYER_NOUNS[kind]}…`);
          return;
        }
        const features = message.features as FeatureCollection["features"];
        collection.features.push(...features);

        // The total is what the server expects to emit; clamp so a feed with
        // an unmappable row never reads as "236,173 of 236,172".
        const drawn = Math.min(collection.features.length, total);
        this.showProgress(
          `Drawing ${drawn.toLocaleString()} of ${total.toLocaleString()} ${LAYER_NOUNS[kind]}…`,
        );
        if (kind === "routes") {
          // Two ids per route is all the highlight needs; see AppState.
          for (const feature of features) {
            this.state.routeShapes.set(feature.properties.route_id, feature.properties.shape_id);
          }
        }
        if (!framed) {
          // Frame on the first batch alone. bboxOf visits every coordinate,
          // and over ten million of them that cannot be repeated per redraw.
          framed = true;
          this.fitTo({ type: "FeatureCollection", features }, 13);
        }
        if (redrawDue(collection.features.length)) {
          redrawing = redrawing.then(() => this.setSourceData(kind, collection));
        }
      },
      signal,
    );

    await redrawing;
    await this.setSourceData(kind, collection);
    if (kind === "routes") this.routeFeatures = collection;
    if (kind === "stops") this.stopFeatures = collection;
    if (simplified) this.simplifiedLayers.set(kind, simplified);
  }

  /**
   * Frame the tiles' extent, which their header states, once on the first
   * draw - unless a focus has framed the map on itself by then.
   */
  private frameTiles(): void {
    if (this.framedTiles) return;
    const frame = (): boolean => {
      const bounds = this.map.getSource("routes")?.bounds;
      if (!bounds) return false;
      this.framedTiles = true;
      if (!this.focus) this.map.fitBounds(bounds, { padding: 40, maxZoom: 12, duration: 0 });
      return true;
    };
    if (frame()) return;
    const onData = (event: { sourceId?: string }) => {
      if (event.sourceId === "routes" && frame()) this.map.off("sourcedata", onData);
    };
    this.map.on("sourcedata", onData);
  }

  private framedTiles = false;

  /** Set while the host is having tiles built: nothing is drawn until they come. */
  private tilesPending: string | null = null;

  /** See `MapHandle.waitForTiles`. */
  waitForTiles(note: string | null): void {
    this.tilesPending = note;
    this.dom.el("map-busy").hidden = note === null;
    if (note === null) return;
    this.dom.el("map-busy-text").textContent = note;
    this.drawing?.abort();
    this.showProgress("");
  }

  /** Names the layers the server had to reduce, once everything is drawn. */
  private simplificationNote(): string {
    const reduced = [...this.simplifiedLayers.keys()].map((kind) => LAYER_NOUNS[kind]);
    if (!reduced.length) return "";
    return `Showing every point of ${reduced.join(" and ")} would not fit in a browser, so their lines are simplified. No shape is missing.`;
  }

  /**
   * Fetch and draw the whole feed. Skipped entirely while the map is hidden.
   *
   * Publishes itself as `pendingRefresh` for the whole of its run, so anything
   * that draws - a highlight, a screen's focus - waits for it instead of being
   * cleared by the pass it was racing. That the *application's* first draw was
   * not published this way is what made a deep-linked route report "nothing to
   * draw": it asked an empty layer and believed the answer.
   */
  async refresh(): Promise<void> {
    if (!this.isVisible() || !this.inUse()) return;
    const running = this.draw();
    this.pendingRefresh = running.finally(() => {
      if (this.pendingRefresh === running) this.pendingRefresh = null;
    });
    return running;
  }

  private async draw(): Promise<void> {
    // A load arriving mid-draw abandons the previous feed's layers rather than
    // racing them onto the map after the new feed has already been drawn.
    this.drawing?.abort();
    const controller = new AbortController();
    this.drawing = controller;
    this.simplifiedLayers.clear();
    this.state.routeShapes.clear();
    this.routeFeatures = { type: "FeatureCollection", features: [] };
    this.stopFeatures = { type: "FeatureCollection", features: [] };

    for (const id of SOURCE_IDS) await this.setSourceData(id, EMPTY_FEATURE_COLLECTION);
    // Streaming a national feed's every stop would take longer than the tiles,
    // and compete with their build. Left unloaded, so the tiles draw it.
    if (this.tilesPending !== null) {
      if (this.drawing === controller) this.drawing = null;
      return;
    }

    try {
      // Routes and stops come from the tiles, and the unrouted shapes are not
      // drawn with them: what is left to build here is the zones.
      const kinds = this.tiles ? LAYER_ORDER.filter((kind) => kind === "locations") : LAYER_ORDER;
      for (const kind of kinds) await this.drawLayer(kind, controller.signal);
      if (this.tiles) this.frameTiles();
      this.state.mapDataLoaded = true;
      // A screen opened by a deep link sets its focus while this is still
      // streaming; drawing clears every source, so the focus is put back
      // rather than silently lost to the draw it was waiting for.
      await this.applyFocus();
    } catch (error) {
      if ((error as Error).name !== "AbortError") throw error;
    } finally {
      if (this.drawing === controller) {
        this.drawing = null;
        this.showProgress(this.simplificationNote());
      }
    }
  }

  async clear(): Promise<void> {
    for (const id of SOURCE_IDS) await this.setSourceData(id, EMPTY_FEATURE_COLLECTION);
  }

  /**
   * Give up the map and everything holding it.
   *
   * An embedded viewer is unmounted and remounted by its host - React does it
   * twice on every mount in development - and a MapLibre instance left behind
   * keeps a WebGL context, which browsers allow only a handful of.
   */
  destroy(): void {
    this.drawing?.abort();
    this.popup?.remove();
    this.hoverPanel.destroy();
    this.stopMark?.remove();
    this.stopMotion();
    for (const label of this.annotationLabels) label.remove();
    this.map.remove();
  }
}

/** What a host can tell the map beyond its basemap. */
export interface MapOptions {
  /** The catalog's tiles for this dataset: routes and stops are drawn from them. */
  pmtiles?: NetworkTiles | null;
  /** The colours the network is drawn against; defaults to the feed page's light theme. */
  colors?: Partial<NetworkColors>;
}

let pmtilesRegistered: Promise<void> | null = null;

/** The `pmtiles://` protocol, registered once for every map on the page. */
function registerPmtiles(maplibregl: typeof MapLibre): Promise<void> {
  pmtilesRegistered ??= import("pmtiles").then(({ Protocol }) => {
    const protocol = new Protocol();
    maplibregl.addProtocol("pmtiles", protocol.tile);
  });
  return pmtilesRegistered;
}

/** The viewer's `--bg` as `#rrggbb`, or null when it is not a plain hex colour. */
function themeBackground(element: HTMLElement): string | null {
  const value = getComputedStyle(element).getPropertyValue("--bg").trim();
  return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value) ? value : null;
}
