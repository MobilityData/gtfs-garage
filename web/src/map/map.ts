import type MapLibre from "maplibre-gl";

import type { Dom } from "../dom";
import type { FocusResult, MapAnnotation } from "../mount";
import type { FeatureCollection, GeoJsonKind, StopSpread, ViewerSource } from "../sources/types";
import type { AppState } from "../state";
import { resolveBasemap } from "./basemap";
import { bboxOf } from "./geo";
import {
  buildStyle,
  EMPTY_FEATURE_COLLECTION,
  PALE_ROUTE_COLOR,
  routeLineColor,
  SOURCE_IDS,
  TOOL_SOURCE_IDS,
  type SourceId,
  type ToolSourceId,
} from "./layers";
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
import { action } from "../ui/html";
import { HoverPanel, itemId, pickList, pickTitle, routePopup, stopPopup, uniqueItems, type HoverItem } from "./popups";
import { borrowMapRoom, returnMapRoom } from "../ui/map-room";
import { positionAt, schedule, type Schedule } from "./motion";
import { chipLabel, routeName, type NamedId } from "./tools/chip";
import { FocusChip, FollowPanel, MapToolbar, StylePanel } from "./tools/controls";
import {
  followZoom,
  formatSpan,
  labelPlacement,
  loadFollowPlan,
  paceLabel,
  playDuration,
  type FarFilter,
  type FollowPlan,
} from "./tools/follow";
import { routeTrips, TRIP_CHOICES } from "./tools/trip-picker";
import { measurement } from "./tools/ruler";
import { formatCoordinates, nearestStop } from "./tools/coords";
import { BUILDINGS_LAYER, buildingSource, buildingsLayer, loadStyle, saveStyle, styleChanges, type MapStyleSettings } from "./tools/style";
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
    // A dataset whose build failed or never ran has no tiles, and the files
    // host answers 403 for them. Drawn from tiles that cannot be read, the map
    // is an empty world with no word of why; drawn from the data, it is the
    // network, if slower.
    const given = options.pmtiles ?? null;
    const tiles = given && (await readable(given)) ? given : null;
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
    const controller = new MapController(maplibregl, dom, state, source, style, tiles, colors, spec);
    controller.tilesUnreadable = Boolean(given && !tiles);
    return controller;
  }

  /** Cancels an in-flight refresh when a new feed arrives mid-draw. */
  private drawing: AbortController | null = null;
  /** The first full draw, while it is still running. See `highlight`. */
  private pendingRefresh: Promise<void> | null = null;

  /** The host gave tiles that could not be read, so the network is drawn from the data. */
  tilesUnreadable = false;
  /** See `MapHandle.noteNoTiles`. */
  private noTilesNote: string | null = null;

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

  /** Where the feed's stops are, and which are far from the rest. See `useSpread`. */
  private spread: StopSpread | null = null;
  /** Whether the reader asked to see the stops far from the rest. */
  private showFar = false;
  /** The notice naming the far stops, with Show and the list. */
  private readonly farNotice: HTMLElement;

  /** The mark left by `focusStop`, so the next call can move it. */
  private stopMark: MapLibre.Marker | null = null;

  /** The stop `focusStop` marked, for the chip. */
  private markedStop: NamedId | null = null;
  /** The focused routes' names, for the chip. */
  private focusNames: NamedId[] = [];

  private readonly toolbar: MapToolbar;
  private readonly stylePanel: StylePanel;
  private readonly chip: FocusChip;
  private readonly followPanel: FollowPanel;
  private styleSettings: MapStyleSettings = loadStyle();
  private expanded = false;
  /** The measure tool's points, or null while it is off. */
  private measurePoints: [number, number][] | null = null;
  private measureLabels: MapLibre.Marker[] = [];
  /** The coordinates tool's cursor readout, while it is on. */
  private coordsReadout: HTMLElement | null = null;
  /**
   * A zoom change the follow camera eases into frame by frame, with the
   * vehicle kept in the centre; `start` is set by the first frame it applies to.
   */
  private zoomGlide: { from: number | null; to: number; start: number | null } | null = null;
  /** The followed trip's stops already passed, to redraw them after a style swap. */
  private followPassed = new Set<number>();
  private follow: {
    routeId: string;
    tripId: string | null;
    plan: FollowPlan | null;
    camera: boolean;
    /** How many times real time the trip plays at, 1 being `playDuration`'s pace. */
    speed: number;
    /** The running pass, if one is playing or paused. */
    run: FollowRun | null;
  } | null = null;
  /** A mouse button or finger is down on the map. */
  private pointerDown = false;
  private readonly onPointerUp = () => (this.pointerDown = false);
  /** The follow speed last chosen, kept for the next trip and the next opening. */
  private followSpeed = 1;
  /** Bumped by every trip or trip list asked for; an answer to an older ask is dropped. */
  private followLoad = 0;
  private readonly onKey = (event: KeyboardEvent) => this.key(event);
  private readonly onDocumentClick = () => this.closeStyle();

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
    // Tiles still arriving after a move or a new focus: the reader sees grey
    // or the old picture, and should know it is on its way.
    this.map.on("dataloading", () => {
      // Not while a trip plays: the camera moves every frame, and the map
      // would dim and brighten all the way along.
      const playing = this.follow?.run && !this.follow.run.paused() && !this.follow.run.ended();
      if (!playing && !this.map.areTilesLoaded()) this.setWorking("tiles", "Loading the map\u2026");
    });
    this.map.on("idle", () => this.setWorking("tiles", null));
    this.map.on("mousemove", (event: any) => {
      this.hover(event.point);
      if (this.coordsReadout) this.coordsReadout.textContent = formatCoordinates([event.lngLat.lng, event.lngLat.lat]);
    });
    this.map.on("mouseout", () => {
      this.hover(null);
      if (this.coordsReadout) this.coordsReadout.textContent = "Click to pin a point, or Enter for the centre";
    });
    this.map.on("click", (event: any) => this.click(event));

    this.ready = this.styleReady();

    this.dom.el("toggle-map-btn").addEventListener("click", () => this.setVisible(!this.isVisible()));

    // The feed page's round buttons, top right beside the zoom; the style and
    // follow panels open under them, and the chip sits top centre.
    this.toolbar = new MapToolbar({
      refocus: () => void this.refocus(),
      toggleStyle: () => this.toggleStyle(),
      toggleExpanded: () => this.setExpanded(!this.expanded),
      toggleMeasure: () => this.setMeasuring(this.measurePoints === null),
      toggleCoords: () => this.setCoords(this.coordsReadout === null),
      toggleFollow: () => (this.follow ? this.closeFollow() : void this.openFollow()),
    });
    this.stylePanel = new StylePanel(this.styleSettings, (settings) => {
      this.styleSettings = settings;
      saveStyle(settings);
      this.applyStyle();
    });
    this.chip = new FocusChip(() => void this.clearFocus());
    this.followPanel = new FollowPanel({
      pick: (tripId) => void this.followTrip(tripId),
      playPause: () => this.followPlayPause(),
      stop: () => this.followStop(),
      setSpeed: (speed) => {
        this.followSpeed = speed;
        if (this.follow) this.follow.speed = speed;
        this.followPace();
      },
      setCamera: (on) => {
        if (this.follow) this.follow.camera = on;
        if (on) this.followPace();
      },
    });
    this.toolbar.setFollowAvailable(false);
    dom.el("map-pane").append(this.toolbar.element, this.stylePanel.element, this.followPanel.element, this.chip.element);
    document.addEventListener("keydown", this.onKey);
    document.addEventListener("click", this.onDocumentClick);
    // A press on the map may become a drag; the follow camera holds still
    // meanwhile, since moving the camera resets MapLibre's pan handler and
    // the drag would never start.
    this.map.on("mousedown", () => (this.pointerDown = true));
    this.map.on("touchstart", () => (this.pointerDown = true));
    // A zoom by hand wins over the follow camera's own.
    this.map.on("zoomstart", (event: { originalEvent?: Event }) => {
      if (event.originalEvent) this.zoomGlide = null;
    });
    document.addEventListener("mouseup", this.onPointerUp);
    document.addEventListener("touchend", this.onPointerUp);
    document.addEventListener("touchcancel", this.onPointerUp);
    // Panning by hand means the reader wants to look elsewhere: stop chasing the vehicle.
    this.map.on("dragstart", () => {
      if (!this.follow?.camera) return;
      this.follow.camera = false;
      this.followPanel.setCamera(false);
    });
    void this.ready.then(() => this.applyStyle());
    this.farNotice = dom.el("map-far");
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
    // The new style starts from defaults with empty tool sources: put back
    // the reader's style settings and what the tools were showing.
    this.applyStyle();
    if (this.measurePoints) void this.drawMeasure();
    this.drawFollow(this.followPassed);
  }

  /** See `MapHandle.noteNoTiles`. Shown with the other notes once the network is drawn. */
  noteNoTiles(note: string | null): void {
    this.noTilesNote = note;
  }

  /**
   * See `MapHandle.useSpread`. The far stops are hidden until the reader asks
   * for them; the map frames on the rest.
   */
  useSpread(spread: StopSpread | null): void {
    const before = this.spread?.far_stops.map((stop) => stop.stop_id).join("\u0000");
    this.spread = spread;
    if (spread?.far_stops.map((stop) => stop.stop_id).join("\u0000") !== before) this.showFar = false;
    this.renderFarNotice();
    this.applySelection();
  }

  /**
   * `collection`'s lines less their points far outside the stops' extent,
   * while far stops are hidden: the tiles leave those points out, and a
   * route's own shapes, read from the source, would draw them back.
   */
  private nearLines(collection: FeatureCollection): FeatureCollection {
    const near = this.nearPoint();
    if (!near) return collection;
    const keep = (line: number[][]) => line.filter(near);
    const features = collection.features.flatMap((feature) => {
      const geometry = feature.geometry as { type: string; coordinates: unknown } | null;
      if (geometry?.type === "LineString") {
        const line = keep(geometry.coordinates as number[][]);
        return line.length >= 2 ? [{ ...feature, geometry: { ...geometry, coordinates: line } }] : [];
      }
      if (geometry?.type === "MultiLineString") {
        const lines = (geometry.coordinates as number[][][]).map(keep).filter((line) => line.length >= 2);
        return lines.length ? [{ ...feature, geometry: { ...geometry, coordinates: lines } }] : [];
      }
      return [feature];
    }) as FeatureCollection["features"];
    return { ...collection, features };
  }

  /** Whether a point is within reach of the stops, while far stops are hidden; null otherwise. */
  private nearPoint(): ((point: number[]) => boolean) | null {
    const bounds = this.hiddenFarStops() ? this.spread?.bounds : null;
    if (!bounds) return null;
    // A cell of the far rule and the one beyond it: nothing near a stop is cut.
    const pad = 10;
    const [west, south, east, north] = [bounds[0] - pad, bounds[1] - pad, bounds[2] + pad, bounds[3] + pad];
    return ([lon, lat]) => lon >= west && lon <= east && lat >= south && lat <= north;
  }

  /** What a followed trip leaves out while far stops are hidden. */
  private farFilter(): FarFilter | null {
    const near = this.nearPoint();
    const hidden = this.hiddenFarStops();
    return near && hidden ? { stops: new Set(hidden), near } : null;
  }

  /** What is loading, by key, with the words the map's loading pill shows for it. */
  private readonly working = new Map<string, string>();
  /** Counts `focusRoutes` calls, for their keys in `working`. */
  private focusCalls = 0;
  private workingTimer: number | null = null;

  /**
   * Say on the map that something is loading, or that it is done. Shown only
   * past a short delay, so a quick load does not flash it; the most specific
   * reason wins over the map's own tiles.
   */
  setWorking(key: string, text: string | null): void {
    if (text === null) this.working.delete(key);
    else this.working.set(key, text);
    this.renderWorking();
  }

  private renderWorking(): void {
    const element = this.dom.el("map-working");
    if (!this.working.size) {
      if (this.workingTimer !== null) window.clearTimeout(this.workingTimer);
      this.workingTimer = null;
      element.hidden = true;
      this.dom.el("map").classList.remove("map-stale");
      return;
    }
    const text = [...this.working.entries()].reverse().find(([key]) => key !== "tiles")?.[1] ?? this.working.get("tiles")!;
    this.dom.el("map-working-text").textContent = text;
    // Tiles alone - the reader's own zoom or pan: a small pill at the bottom,
    // nothing over the middle of the map and no dimming.
    const quiet = this.working.size === 1 && this.working.has("tiles");
    element.classList.toggle("map-working-quiet", quiet);
    if (!element.hidden) this.dom.el("map").classList.toggle("map-stale", !quiet);
    if (!element.hidden || this.workingTimer !== null) return;
    this.workingTimer = window.setTimeout(() => {
      this.workingTimer = null;
      element.hidden = this.working.size === 0;
      // The old picture stays up until the new one arrives; dimmed, it reads
      // as on its way rather than as the answer.
      this.dom.el("map").classList.toggle("map-stale", !element.hidden && !element.classList.contains("map-working-quiet"));
    }, WORKING_DELAY_MS);
  }

  /** See `MapHandle.setRouteOpener`. */
  private routeOpener: ((routeId: string) => void) | null = null;

  setRouteOpener(open: ((routeId: string) => void) | null): void {
    this.routeOpener = open;
  }

  private openRouteScreen(routeId: string): void {
    this.popup?.remove();
    this.popup = null;
    this.routeOpener?.(routeId);
  }

  /** Stop ids to hide as far from the rest, or null when they are shown. */
  private hiddenFarStops(): string[] | null {
    if (!this.spread?.far_stop_count || this.showFar) return null;
    return this.spread.far_stops.map((stop) => stop.stop_id);
  }

  private setShowFar(on: boolean): void {
    this.showFar = on;
    this.renderFarNotice();
    // The focus too: a route's own lines keep or lose their far points.
    void this.applyFocus();
    // And a followed trip, read with or without its far stops: read again.
    if (this.follow?.plan && this.follow.tripId) void this.followTrip(this.follow.tripId);
  }

  /**
   * One line on the map while far stops exist: how many, Show or Hide, and
   * the list, each entry going to its stop. Text only - names are the feed's.
   */
  private renderFarNotice(): void {
    const notice = this.farNotice;
    const count = this.spread?.far_stop_count ?? 0;
    const listOpen = Boolean(notice.querySelector("details")?.open);
    notice.hidden = count === 0;
    notice.replaceChildren();
    if (!count) return;
    const listed = this.spread!.far_stops;
    const summary = document.createElement("span");
    const noun = count === 1 ? "stop" : "stops";
    summary.textContent = this.showFar
      ? `${count.toLocaleString()} ${noun} far from the rest shown`
      : `${count.toLocaleString()} ${noun} far from the rest hidden`;
    summary.title = "No other stop within about 500 km: usually a mistyped coordinate.";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "map-far-toggle";
    toggle.textContent = this.showFar ? "Hide" : "Show";
    toggle.addEventListener("click", () => this.setShowFar(!this.showFar));
    const details = document.createElement("details");
    details.open = listOpen;
    const label = document.createElement("summary");
    label.textContent = "List";
    const list = document.createElement("ul");
    for (const stop of listed) {
      const item = document.createElement("li");
      const go = document.createElement("button");
      go.type = "button";
      go.className = "map-far-stop";
      const name = document.createElement("span");
      name.textContent = stop.stop_name || stop.stop_id;
      const where = document.createElement("small");
      where.textContent = `${stop.stop_id} · ${stop.lat.toFixed(5)}, ${stop.lon.toFixed(5)}`;
      go.append(name, where);
      go.addEventListener("click", () => {
        if (!this.showFar) this.setShowFar(true);
        void this.focusStop(stop.stop_id);
      });
      item.append(go);
      list.append(item);
    }
    if (count > listed.length) {
      const more = document.createElement("li");
      more.className = "map-far-more";
      more.textContent = `and ${(count - listed.length).toLocaleString()} more`;
      list.append(more);
    }
    details.append(label, list);
    notice.append(summary, toggle, details);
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
    if (!visible && this.expanded) this.setExpanded(false);
    if (!visible && this.follow?.run && !this.follow.run.paused()) {
      this.pauseFollow(this.follow.run);
      this.followPanel.setPlaying(false);
    }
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
    // Framing asked for while hidden; it waits for the draw just started.
    const frame = this.pendingFrame;
    if (frame) {
      this.pendingFrame = null;
      void this.frameFocus(frame.routeIds, frame.options).catch((error) => console.error("Map framing failed:", error));
    }
  }

  /** A `frameFocus` asked for while the map was hidden, done when it is shown. */
  private pendingFrame: { routeIds: string[]; options: { stopsOnly?: boolean } } | null = null;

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
    reveal = false,
  ): Promise<FocusResult> {
    await this.ready;
    // Shown only when the reader asked to see this on the map. Opening a
    // route's screen is not that: a map the reader hid stays hidden, and the
    // focus is set on it all the same, for when it is shown.
    if (reveal && routeIds && !this.isVisible()) this.setVisible(true);
    // Any held framing belonged to the focus being replaced.
    this.pendingFrame = null;
    const drawing = routeIds !== null && routeIds.length > 0;
    // A key per call: an older focus returning early must not clear a newer one's.
    const working = `focus:${++this.focusCalls}`;
    if (drawing) this.setWorking(working, "Drawing on the map\u2026");
    try {
      if (this.pendingRefresh) await this.pendingRefresh;

      this.focus = routeIds === null ? null : { routeIds, stopIds, extra: extra ?? null, isolate };
      // The mark belongs to whatever was in focus when it was left. A screen
      // showing something else should not inherit a pin on someone's stop.
      if (routeIds === null) {
        this.stopMark?.remove();
        this.stopMark = null;
        this.markedStop = null;
      }
      return await this.applyFocus();
    } finally {
      if (drawing) this.setWorking(working, null);
    }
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
    // A newer focus arrived meanwhile - the reader went back to the list while
    // this route was still loading: drawing this one now would put it over that.
    if (this.focus !== focus) return { lines: 0, points: 0 };
    const focusExtra = focus?.extra ? this.nearLines(focus.extra) : null;
    const ownLines = focusExtra?.features.length ?? 0;
    const lines = ownLines + (this.tiles ? routeIds.length : focusedRoutes.length);

    // The highlight carries the focused route's own geometry, in the route's
    // colour when there is one route to take it from. A route too pale to see
    // is drawn grey.
    const color =
      focusedRoutes.length === 1
        ? (routeLineColor((focusedRoutes[0].properties as { route_color?: string }).route_color) ??
          PALE_ROUTE_COLOR)
        : null;
    const extra = focusExtra ?? EMPTY_FEATURE_COLLECTION;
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
    if (this.focus !== focus) return { lines: 0, points: 0 };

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
    // A focus's own shapes are read at full detail, so the note about the
    // thinned network only holds while that network is drawn.
    if (!this.drawing) this.showProgress(this.simplificationNote());
    this.applySelection();
    this.applyMute();

    const names = new Map(focusedRoutes.map((feature) => [String(feature.properties?.route_id), routeName(feature.properties ?? {})]));
    this.focusNames = routeIds.map((id) => ({ id, name: names.get(id) ?? null }));
    this.updateChip();
    this.updateFollowAvailability();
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
      hiddenFarStops: this.hiddenFarStops(),
      // A screen about one stop shows it, far or not.
      shownStops: stopIds.length === 1 ? stopIds : [],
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
    this.map.getCanvas().style.cursor = this.measurePoints || this.coordsReadout ? "crosshair" : features.length ? "pointer" : "";
    this.rememberColors(features.map((feature: any) => feature.properties ?? {}));
    // With a popup open the hover list would cover the map and change the
    // highlight; the popup is what is being looked at.
    if (this.popup) {
      this.hoverPanel.show([]);
      return;
    }
    this.hoverPanel.show(features.map((feature: any) => ({
      isStop: feature.layer.id === "stops",
      properties: feature.properties ?? {},
    })));
    if (ids.join("\u0000") === this.hoverIds.join("\u0000")) return;
    this.hoverIds = ids;
    this.applySelection();
  }

  private click(event: any): void {
    if (this.coordsReadout) {
      this.pinCoordinates([event.lngLat.lng, event.lngLat.lat], event.point);
      return;
    }
    if (this.measurePoints) {
      this.measurePoints.push([event.lngLat.lng, event.lngLat.lat]);
      void this.drawMeasure();
      return;
    }
    const features = this.featuresAt(event.point, ["stops-highlight", "stops", "routes-highlight", "routes", "routes-white"]);
    const items = uniqueItems(
      features.map((feature: any) => ({
        isStop: String(feature.layer.id).startsWith("stops"),
        properties: feature.properties ?? {},
      })),
    );
    this.popup?.remove();
    this.popup = null;
    this.hoverIds = [];
    if (!items.length) {
      this.clicked = {};
      this.applySelection();
      return;
    }
    this.hoverPanel.show([]);
    const popup = new this.maplibregl.Popup({ maxWidth: "340px" }).setLngLat(event.lngLat);
    this.popup = popup;
    // Stacked lines: pick one from a list rather than get whichever is on top.
    if (items.length === 1) this.showPicked(popup, items[0], null);
    else this.showPickList(popup, items, "");
    popup.addTo(this.map);
    popup.on("close", () => {
      if (this.popup === popup) this.popup = null;
      this.clicked = {};
      this.hoverIds = [];
      this.applySelection();
    });
  }

  /** The routes and stops under a click, to pick one from. */
  private showPickList(popup: MapLibre.Popup, items: HoverItem[], query: string): void {
    this.clicked = {};
    this.hoverIds = [];
    const list = pickList(
      items,
      (item) => this.showPicked(popup, item, { items, query: list.query() }),
      (item) => {
        if (this.popup !== popup) return;
        this.hoverIds = item ? [itemId(item)] : [];
        this.applySelection();
      },
      query,
    );
    popup.setDOMContent(list.element);
    this.applySelection();
  }

  /** One route's or stop's details; `back` returns to the list it was picked from. */
  private showPicked(popup: MapLibre.Popup, item: HoverItem, back: { items: HoverItem[]; query: string } | null): void {
    const properties = item.properties;
    this.clicked = item.isStop ? { stopId: String(properties.stop_id) } : { routeId: String(properties.route_id) };
    this.hoverIds = [];
    const content = item.isStop
      ? stopPopup(properties)
      : routePopup(properties, this.routeOpener ? (routeId) => this.openRouteScreen(routeId) : undefined);
    if (back) {
      const link = action(`\u2190 ${pickTitle(back.items)}`, "Back to the list", () =>
          this.showPickList(popup, back.items, back.query),
      );
      link.classList.add("map-pick-back");
      content.prepend(link);
    }
    popup.setDOMContent(content);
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
    // A hidden map has no size to frame in: held until it is shown.
    if (!this.isVisible()) {
      this.pendingFrame = { routeIds, options };
      return;
    }
    this.pendingFrame = null;
    // A deep link opens a route while the feed's geometry is still streaming;
    // framing before it lands would frame nothing.
    if (this.pendingRefresh) await this.pendingRefresh;

    const wanted = new Set(routeIds);
    const wantedStops = new Set(this.focus?.stopIds ?? []);
    // A route with no shapes still has stops, and framing on them is the
    // difference between showing it and showing the whole world. With tiles
    // the network is not held here, so the stops are asked for by id.
    // Far stops hidden from the map are left out of its frame too, unless the
    // focus is that one stop.
    const hidden = wantedStops.size > 1 ? new Set(this.hiddenFarStops() ?? []) : new Set<string>();
    for (const id of hidden) wantedStops.delete(id);
    const stops = this.tiles
      ? await this.stopsById([...wantedStops])
      : this.stopFeatures.features.filter((feature) =>
          wantedStops.has((feature.properties as { stop_id?: string }).stop_id ?? ""),
        );
    const lines = [
      ...(this.focus?.extra ? this.nearLines(this.focus.extra).features : []),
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
        const shapes = await this.source.geojson("shapes", shapeIds.slice(0, FRAME_ROUTE_LIMIT));
        lines.push(...this.nearLines(shapes).features);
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
    const stopName = (feature?.properties as { stop_name?: string } | undefined)?.stop_name;
    this.markedStop = { id: stopId, name: stopName ?? null };
    this.updateChip();
    // Asked for by name: a far stop is shown rather than marked over nothing.
    if (this.hiddenFarStops()?.includes(stopId)) this.setShowFar(true);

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
    this.annotated = Boolean(annotation);
    // A tour step frames its own drawing; a trip playing over it would pull the camera away.
    if (this.annotated) this.closeFollow();
    if (this.annotated && this.expanded) this.setExpanded(false);
    this.updateChip();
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

  /** Whether a tour step's drawing is on the map, for the chip. */
  private annotated = false;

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

  /**
   * The centred card over the map. Dimmed while there is nothing to see yet;
   * left clear while a layer streams, so what is drawn so far stays visible.
   */
  private showBusy(text: string | null, dim = true): void {
    const element = this.dom.el("map-busy");
    element.hidden = text === null;
    element.classList.toggle("clear", !dim);
    // Draw counts update many times a second; only the tile-build note is announced.
    element.querySelector(".map-busy-card")?.setAttribute("aria-live", dim ? "polite" : "off");
    if (text !== null) this.dom.el("map-busy-text").textContent = text;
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
        // A source may still deliver after the abort, and a destroyed viewer
        // has no markup left to report progress in.
        if (signal.aborted) return;
        if (message.type === "header") {
          total = message.total;
          // Above a vertex budget the server sends every nth point of each
          // line. No shape is dropped, but the detail is reduced, and quietly
          // showing a coarser map than the feed contains would be misleading.
          if (message.step > 1) simplified = message.step;
          this.showBusy(`Drawing 0 of ${total.toLocaleString()} ${LAYER_NOUNS[kind]}…`, false);
          return;
        }
        const features = message.features as FeatureCollection["features"];
        collection.features.push(...features);

        // The total is what the server expects to emit; clamp so a feed with
        // an unmappable row never reads as "236,173 of 236,172".
        const drawn = Math.min(collection.features.length, total);
        this.showBusy(
          `Drawing ${drawn.toLocaleString()} of ${total.toLocaleString()} ${LAYER_NOUNS[kind]}…`,
          false,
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
          // The stops' extent, when known, is the whole feed less its far stops.
          framed = true;
          const bounds = this.spread?.bounds;
          if (bounds) this.map.fitBounds(bounds, { padding: 40, maxZoom: 13, duration: 600 });
          else this.fitTo({ type: "FeatureCollection", features }, 13);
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
      // The stops' extent leaves out the far ones, which the header's includes.
      const bounds = this.spread?.bounds ?? this.map.getSource("routes")?.bounds;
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
    this.showBusy(note);
    if (note === null) return;
    this.drawing?.abort();
    this.showProgress("");
  }

  /** Names the layers the server had to reduce, once everything is drawn. */
  private simplificationNote(): string {
    const notes: string[] = [];
    if (this.tilesUnreadable) notes.push("The map tiles for this dataset could not be read, so the network is drawn from the feed.");
    if (this.noTilesNote) notes.push(this.noTilesNote);
    const reduced = [...this.simplifiedLayers.keys()].map((kind) => LAYER_NOUNS[kind]);
    const isolatedWithShapes = this.isolating && (this.focus?.extra?.features.length ?? 0) > 0;
    if (reduced.length && !isolatedWithShapes) {
      notes.push(`Showing every point of ${reduced.join(" and ")} would not fit in a browser, so their lines are simplified. No shape is missing.`);
    }
    return notes.join(" ");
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
        if (this.tilesPending === null) this.showBusy(null);
        this.showProgress(this.simplificationNote());
      }
    }
  }

  // ------------------------------------------------------------ map tools

  private async setToolData(id: ToolSourceId, data: unknown): Promise<void> {
    await this.ready;
    this.map.getSource(id)?.setData(data);
  }

  /** The style panel's stop size and visibility, on whichever source draws the stops. */
  private applyStyle(): void {
    for (const change of styleChanges(this.styleSettings)) {
      if (!this.map.getLayer(change.layer)) continue;
      if (change.kind === "paint") this.map.setPaintProperty(change.layer, change.property, change.value);
      else this.map.setLayoutProperty(change.layer, change.property, change.value);
    }
    this.applyBuildings();
  }

  /** 3D buildings on or off: the extrusion under the feed's layers, and the map tilted to show it. */
  private applyBuildings(): void {
    const layers = (this.map.getStyle()?.layers ?? []) as { id: string; source?: unknown; "source-layer"?: unknown }[];
    const source = buildingSource(layers);
    this.stylePanel.setBuildingsAvailable(source !== null);
    const on = this.styleSettings.buildings3d && source !== null;
    const shown = Boolean(this.map.getLayer(BUILDINGS_LAYER));
    if (on === shown) return;
    if (on) {
      // Under the basemap's labels and this viewer's own layers, so names,
      // routes and stops all stay on top.
      const ours = new Set<string>([...SOURCE_IDS, ...TOOL_SOURCE_IDS]);
      const before = (
        layers.find((layer) => (layer as { type?: string }).type === "symbol") ??
        layers.find((layer) => typeof layer.source === "string" && ours.has(layer.source))
      )?.id;
      this.map.addLayer(buildingsLayer(source!) as unknown as MapLibre.LayerSpecification, before);
      if (this.map.getPitch() < 10) this.map.easeTo({ pitch: 55, duration: 800 });
    } else {
      this.map.removeLayer(BUILDINGS_LAYER);
      this.map.easeTo({ pitch: 0, duration: 800 });
    }
  }

  private toggleStyle(): void {
    const open = this.stylePanel.element.hidden;
    this.stylePanel.element.hidden = !open;
    this.toolbar.setPressed("style", open);
    // Both open in one place: the trip keeps playing under the style panel.
    this.followPanel.element.hidden = open || !this.follow;
  }

  private closeStyle(): void {
    if (this.stylePanel.element.hidden) return;
    this.stylePanel.element.hidden = true;
    this.toolbar.setPressed("style", false);
    this.followPanel.element.hidden = !this.follow;
  }

  /** The map takes the whole content area, the screen or table set aside until it is collapsed. */
  private setExpanded(on: boolean): void {
    this.expanded = on;
    const content = this.dom.el("content");
    if (on) content.dataset.mapExpanded = "";
    else delete content.dataset.mapExpanded;
    this.toolbar.setExpanded(on);
    this.resize();
  }

  private updateChip(): void {
    this.chip.show(
      chipLabel({
        routes: this.focus ? this.focusNames : [],
        stops: (this.focus?.stopIds ?? []).map((id) => ({ id })),
        markedStop: this.markedStop,
        annotated: this.annotated,
      }),
      !this.annotated,
    );
    // A tour points at the screen beside the map, which expanding would hide.
    this.toolbar.setExpandAvailable(!this.annotated);
  }

  /**
   * Back to the whole network: the chip's clear button. The screen keeps its
   * selection; the next focus it sets replaces this, as any focus does.
   */
  private async clearFocus(): Promise<void> {
    // A tour step's drawing is the tour's to change, not the chip's.
    if (this.annotated) return;
    this.closeFollow();
    await this.focusRoutes(null);
    await this.fitFeed();
  }

  /** Frame what is shown: the focus when there is one, else the whole feed. */
  private async refocus(): Promise<void> {
    if (this.follow?.plan) {
      // Framing the trip is looking at all of it: the camera stops chasing the vehicle.
      this.follow.camera = false;
      this.followPanel.setCamera(false);
      this.fitTo(lineCollection(this.follow.plan.line), 16);
    } else if (this.focus && (this.focus.routeIds.length || this.focus.stopIds.length || this.focus.extra)) {
      await this.frameFocus(this.focus.routeIds);
    } else if (this.markedStop && this.stopMark) {
      this.map.easeTo({ center: this.stopMark.getLngLat(), zoom: Math.max(this.map.getZoom(), 14), duration: 600 });
    } else {
      await this.fitFeed();
    }
  }

  private async fitFeed(): Promise<void> {
    // The stops' extent less the far ones, as the first framing used.
    const spread = this.hiddenFarStops() ? this.spread?.bounds : null;
    if (spread) {
      this.map.fitBounds(spread, { padding: 40, maxZoom: 12, duration: 600 });
      return;
    }
    if (this.tiles) {
      const bounds = this.map.getSource("routes")?.bounds;
      if (bounds) this.map.fitBounds(bounds, { padding: 40, maxZoom: 12, duration: 600 });
      return;
    }
    const features = this.routeFeatures.features.length ? this.routeFeatures.features : this.stopFeatures.features;
    this.fitTo({ type: "FeatureCollection", features }, 13);
  }

  /** The coordinates tool on or off: a readout under the pointer, and a pin where the map is clicked. */
  private setCoords(on: boolean): void {
    if (on === (this.coordsReadout !== null)) return;
    if (on) {
      if (this.measurePoints) this.setMeasuring(false);
      this.closeFollow();
      this.popup?.remove();
      this.popup = null;
      this.coordsReadout = document.createElement("div");
      this.coordsReadout.className = "map-coords-readout";
      this.coordsReadout.setAttribute("aria-live", "off");
      this.coordsReadout.textContent = "Click to pin a point, or Enter for the centre";
      this.map.getContainer().append(this.coordsReadout);
    } else {
      this.coordsReadout?.remove();
      this.coordsReadout = null;
      this.popup?.remove();
      this.popup = null;
    }
    this.toolbar.setPressed("coords", on);
    this.map.getCanvas().style.cursor = on ? "crosshair" : "";
  }

  /** A popup at the point: its coordinates, a copy button, and the nearest stop drawn near it. */
  private pinCoordinates(at: [number, number], point: { x: number; y: number }): void {
    this.popup?.remove();
    const text = formatCoordinates(at);
    const box = document.createElement("div");
    box.className = "map-coords-popup";
    const value = document.createElement("code");
    value.textContent = text;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = "Copy";
    copy.addEventListener("click", () => {
      void navigator.clipboard?.writeText(text).then(
        () => (copy.textContent = "Copied"),
        () => (copy.textContent = "Copy failed"),
      );
    });
    const row = document.createElement("div");
    row.className = "map-coords-row";
    row.append(value, copy);
    box.append(row);
    // Stops drawn within reach of the click; the rest of the feed is not asked.
    const reach = 60;
    const present = ["stops", "stops-highlight"].filter((id) => this.map.getLayer(id));
    const nearby = present.length
      ? this.map
          .queryRenderedFeatures(
            [
              [point.x - reach, point.y - reach],
              [point.x + reach, point.y + reach],
            ],
            { layers: present },
          )
          .flatMap((feature: any) =>
            feature.geometry?.type === "Point"
              ? [{ name: String(feature.properties?.stop_name || feature.properties?.stop_id || "Stop"), at: feature.geometry.coordinates as [number, number] }]
              : [],
          )
      : [];
    const nearest = nearestStop(at, nearby);
    if (nearest) {
      const stop = document.createElement("div");
      stop.className = "map-panel-hint";
      stop.textContent = `Nearest stop: ${nearest.name}, ${nearest.distance}`;
      box.append(stop);
    }
    const popup = new this.maplibregl.Popup({ closeButton: true, closeOnClick: false, maxWidth: "280px" })
      .setLngLat(at)
      .setDOMContent(box)
      .addTo(this.map);
    // Closed by its button: no longer the open popup, which hides the hover list.
    popup.on("close", () => {
      if (this.popup === popup) this.popup = null;
    });
    this.popup = popup;
  }

  /** The measure tool on or off; off clears what it drew. */
  private setMeasuring(on: boolean): void {
    if (on) {
      this.closeFollow();
      this.setCoords(false);
    }
    this.measurePoints = on ? [] : null;
    this.toolbar.setPressed("measure", on);
    // A double-click would add two points and zoom in.
    if (on) this.map.doubleClickZoom.disable();
    else this.map.doubleClickZoom.enable();
    this.map.getCanvas().style.cursor = on ? "crosshair" : "";
    if (on) {
      this.popup?.remove();
      this.popup = null;
    }
    void this.drawMeasure();
  }

  private async drawMeasure(): Promise<void> {
    const { features, labels } = measurement(this.measurePoints ?? []);
    await this.setToolData("measure", features);
    // After the wait, so two draws queued behind a style swap leave one set of labels.
    for (const label of this.measureLabels) label.remove();
    this.measureLabels = [];
    for (const label of labels) {
      const element = document.createElement("div");
      element.className = `measure-label${label.total ? " measure-total" : ""}`;
      element.textContent = label.text;
      const marker = new this.maplibregl.Marker({ element, anchor: label.total ? "left" : "center", offset: label.total ? [10, 0] : [0, 0] });
      this.measureLabels.push(marker.setLngLat(label.at).addTo(this.map));
    }
  }

  /** Esc closes the newest thing the map opened; Backspace takes back a measured point. */
  private key(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target as HTMLElement | null;
    // Keys typed into a field are the field's, Escape included.
    if (target?.closest?.('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea, select, [contenteditable]')) return;
    // Keyboard pinning: Enter on the focused map pins its centre.
    if (event.key === "Enter" && this.coordsReadout && target && this.map.getContainer().contains(target) && target.tagName !== "BUTTON") {
      event.preventDefault();
      const centre = this.map.getCenter();
      this.pinCoordinates([centre.lng, centre.lat], this.map.project(centre));
      return;
    }
    if (event.key === "Backspace" && this.measurePoints?.length) {
      event.preventDefault();
      this.measurePoints.pop();
      void this.drawMeasure();
      return;
    }
    if (event.key !== "Escape") return;
    if (this.measurePoints) this.setMeasuring(false);
    else if (this.coordsReadout) this.setCoords(false);
    else if (!this.stylePanel.element.hidden) this.closeStyle();
    else if (this.follow) this.closeFollow();
    else if (this.expanded) this.setExpanded(false);
    else return;
    event.preventDefault();
  }

  /** The one route a trip can be followed on, or null. */
  private followableRoute(): string | null {
    return this.focus?.routeIds.length === 1 ? this.focus.routeIds[0] : null;
  }

  private updateFollowAvailability(): void {
    const route = this.followableRoute();
    this.toolbar.setFollowAvailable(route !== null);
    // A trip of a route the screen has moved away from is not what it shows.
    if (this.follow && this.follow.routeId !== route) this.closeFollow();
  }

  private async openFollow(): Promise<void> {
    const routeId = this.followableRoute();
    if (!routeId) return;
    this.closeStyle();
    if (this.measurePoints) this.setMeasuring(false);
    this.setCoords(false);
    this.follow = { routeId, tripId: null, plan: null, camera: true, speed: this.followSpeed, run: null };
    this.followPanel.element.hidden = false;
    this.followPanel.setCamera(true);
    this.followPanel.setSpeed(this.followSpeed);
    this.followPanel.setPlaying(false);
    this.followPanel.setTrips([], null, [], null);
    this.followPanel.setStatus("Reading the route's trips…");
    this.toolbar.setPressed("follow", true);
    const load = ++this.followLoad;
    const current = () => load === this.followLoad && this.follow?.routeId === routeId;
    const { trips, truncated } = await routeTrips(this.source, routeId, current);
    if (!current()) return;
    // The trip the timetable has open, when it is one of these; else the
    // panel's first of today.
    const wanted = this.state.view.params?.trip;
    this.followPanel.setTrips(
      trips,
      trips.some((trip) => trip.tripId === wanted) ? (wanted ?? null) : null,
      this.state.days,
      this.state.view.date ?? null,
    );
    // Nothing plays until the reader picks a departure.
    this.followPanel.setStatus(
      !trips.length
        ? "This route has no trips in trips.txt."
        : `Pick a departure time to follow that trip.${truncated ? ` Only the first ${TRIP_CHOICES.toLocaleString("en")} of the route's trips are listed.` : ""}`,
    );
  }

  private closeFollow(): void {
    if (!this.follow) return;
    this.follow.run?.stop();
    this.follow = null;
    this.followPanel.element.hidden = true;
    this.toolbar.setPressed("follow", false);
    void this.setToolData("follow", EMPTY_FEATURE_COLLECTION);
  }

  private async followTrip(tripId: string): Promise<void> {
    const follow = this.follow;
    if (!follow) return;
    follow.run?.stop();
    follow.run = null;
    follow.tripId = tripId;
    follow.plan = null;
    this.followPanel.setPlaying(false);
    this.followPanel.setStatus(`Reading trip ${tripId}…`);
    const load = ++this.followLoad;
    const plan = await loadFollowPlan(this.source, tripId, this.farFilter());
    if (load !== this.followLoad || this.follow !== follow) return;
    if (typeof plan === "string") {
      this.followPanel.setStatus(plan);
      void this.setToolData("follow", EMPTY_FEATURE_COLLECTION);
      return;
    }
    follow.plan = plan;
    const skipped = plan.skipped
      ? ` ${plan.skipped} ${plan.skipped === 1 ? "stop" : "stops"} far from the rest left out; Show them on the map to include.`
      : "";
    this.followPanel.setStatus(
      `${plan.stops.length} stops, ${formatSpan(plan.seconds)}, ${plan.alongShape ? "along the trip's shape" : "straight from stop to stop: the trip has no usable shape"}.${skipped}`,
    );
    this.drawFollow(new Set());
    this.followPanel.setPace(paceLabel(plan, follow.speed));
    this.startFollow(follow, plan);
  }

  /**
   * Play from the first stop. With the camera following, the map glides to
   * that stop rather than framing the whole trip and then jumping to its
   * start; without, it frames the trip. Either way the vehicle waits at the
   * first stop a moment before it leaves, so the reader sees where it starts.
   */
  private startFollow(follow: NonNullable<MapController["follow"]>, plan: FollowPlan): void {
    follow.run?.stop();
    this.zoomGlide = null;
    const start = plan.path[0].at;
    if (follow.camera) {
      this.map.flyTo({ center: start, zoom: followZoom(plan, follow.speed), duration: 1200, essential: false });
    } else {
      this.fitTo(lineCollection(plan.line), 16);
    }
    follow.run = this.runFollow(plan, this.cameraSettled(FOLLOW_DWELL_MS), () => {
      if (this.follow === follow) this.followPanel.setPlaying(false);
    });
    this.followPanel.setPlaying(true);
  }

  /**
   * After the speed or the camera changes: the panel says how fast the trip
   * plays, and a following camera zooms to where that pace can be watched.
   */
  private followPace(): void {
    const follow = this.follow;
    const plan = follow?.plan;
    this.followPanel.setPace(plan ? paceLabel(plan, follow!.speed) : null);
    if (!plan || !follow!.camera) return;
    const to = followZoom(plan, follow!.speed);
    const run = follow!.run;
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (run && !run.paused() && !run.ended() && !reduced) {
      // Playing: the frames that move the vehicle also move the zoom, so the
      // camera never stops chasing it. A separate ease would hold the centre
      // still for its length and then jump to the vehicle.
      // `from` is read at the first frame: the camera may still be flying to the start.
      this.zoomGlide = { from: null, to, start: null };
    } else {
      this.zoomGlide = null;
      this.map.easeTo({ zoom: to, duration: ZOOM_GLIDE_MS, essential: false });
    }
  }

  /**
   * Pause a pass. A zoom glide under way finishes on its own: its clock is
   * wall time, and resumed later it would snap to the end.
   */
  private pauseFollow(run: FollowRun): void {
    run.pause();
    const glide = this.zoomGlide;
    if (!glide) return;
    this.zoomGlide = null;
    this.map.easeTo({ zoom: glide.to, duration: ZOOM_GLIDE_MS, essential: false });
  }

  /** The zoom for this frame of a glide, or null with none under way. */
  private glideZoom(now: number): number | null {
    const glide = this.zoomGlide;
    if (!glide) return null;
    glide.start ??= now;
    const from = (glide.from ??= this.map.getZoom());
    const t = Math.min(1, (now - glide.start) / ZOOM_GLIDE_MS);
    if (t >= 1) this.zoomGlide = null;
    // Ease in and out: no lurch at either end.
    const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    return from + (glide.to - from) * eased;
  }

  /** Resolves once the camera stops moving, and `pauseMs` after that. */
  private cameraSettled(pauseMs: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const settle = () => {
        if (done) return;
        done = true;
        window.setTimeout(resolve, pauseMs);
      };
      if (!this.map.isMoving()) settle();
      else this.map.once("moveend", settle);
      // A move cut short by the reader may never report its end.
      window.setTimeout(settle, 3000);
    });
  }

  private drawFollow(passed: Set<number>): void {
    this.followPassed = passed;
    const plan = this.follow?.plan;
    if (!plan) return;
    void this.setToolData("follow", {
      type: "FeatureCollection",
      features: [
        { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: plan.line } },
        ...plan.stops.map((stop, index) => ({
          type: "Feature",
          properties: { stop_id: stop.id, passed: passed.has(index) },
          geometry: { type: "Point", coordinates: stop.at },
        })),
      ],
    });
  }

  private followPlayPause(): void {
    const follow = this.follow;
    if (!follow) return;
    if (!follow.plan) {
      // A departure picked out but not loaded - the timetable's trip.
      const picked = this.followPanel.selectedTrip();
      if (picked) void this.followTrip(picked);
      return;
    }
    if (follow.run && !follow.run.ended()) {
      if (follow.run.paused()) follow.run.resume();
      else this.pauseFollow(follow.run);
      this.followPanel.setPlaying(!follow.run.paused());
      return;
    }
    // Played to the end: start over, from an unlit trip.
    this.drawFollow(new Set());
    this.startFollow(follow, follow.plan);
  }

  private followStop(): void {
    const follow = this.follow;
    if (!follow) return;
    follow.run?.stop();
    follow.run = null;
    this.followPanel.setPlaying(false);
    this.zoomGlide = null;
    this.drawFollow(new Set());
  }

  /**
   * One pass of the trip: the vehicle along its way, the camera after it, each
   * stop lit as it is reached. A reader who asked for reduced motion gets the
   * vehicle stepping from stop to stop instead of gliding.
   */
  private runFollow(plan: FollowPlan, ready: Promise<void>, onEnd: () => void): FollowRun {
    const element = document.createElement("div");
    element.className = "annotation-vehicle follow-vehicle";
    const bubble = document.createElement("span");
    bubble.className = "annotation-vehicle-text";
    element.append(bubble);
    const marker = new this.maplibregl.Marker({ element }).setLngLat(plan.path[0].at).addTo(this.map);
    const passed = new Set<number>();
    let reached = -1;
    let ended = false;
    let bubbleWidth = 0;
    let bubbleHeight = 0;

    let current = plan.path[0].at;
    // Where the text goes depends on where the vehicle is on screen, which a
    // camera move changes as much as the vehicle does: placed on both.
    const placeLabel = () => {
      const projected = this.map.project(current);
      const place = labelPlacement(projected.x, this.map.getContainer().clientWidth, bubbleWidth, projected.y, bubbleHeight);
      element.classList.toggle("annotation-flip", place.side === "left");
      element.classList.toggle("follow-above", place.side === "above");
      element.classList.toggle("follow-below", place.side === "below");
      // `left` counts from inside the marker's border; the offset is from its centre.
      bubble.style.left = "offset" in place ? `${place.offset + element.clientWidth / 2}px` : "";
    };
    this.map.on("move", placeLabel);
    const show = (at: [number, number], from: number) => {
      marker.setLngLat(at);
      while (reached < from) {
        reached += 1;
        const stop = plan.stopAt[reached];
        if (stop >= 0 && !passed.has(stop)) {
          passed.add(stop);
          this.drawFollow(passed);
        }
      }
      const text = plan.path[from].text;
      // Text only: it carries a stop name, which is the feed's to choose.
      const container = this.map.getContainer();
      if (bubble.textContent !== text || bubbleWidth === 0) {
        bubble.textContent = text;
        // Never wider than the map; the text is cut with an ellipsis past that.
        bubble.style.maxWidth = `${container.clientWidth - 16}px`;
        bubbleWidth = bubble.offsetWidth;
        bubbleHeight = bubble.offsetHeight;
      }
      current = at;
      placeLabel();
      // Not while the map is moving: `jumpTo` would cancel the framing of the
      // trip, or the reader's own zoom, and chase the vehicle at the old zoom.
      if (this.follow?.camera && !this.map.isMoving() && !this.pointerDown) {
        const zoom = this.glideZoom(performance.now());
        this.map.jumpTo(zoom === null ? { center: at } : { center: at, zoom });
      }
    };
    const finish = () => {
      ended = true;
      onEnd();
    };

    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let isPaused = false;
    let stopped = false;
    // At the first stop until the camera has arrived and the dwell is over.
    show(plan.path[0].at, 0);
    if (reduced) {
      const steps = plan.stopAt.flatMap((stop, index) => (stop >= 0 ? [index] : []));
      let step = 0;
      let timer: number | null = null;
      const next = () => {
        timer = window.setTimeout(() => {
          if (stopped) return;
          if (!isPaused) {
            step += 1;
            if (step >= steps.length) {
              finish();
              return;
            }
            show(plan.path[steps[step]].at, steps[step]);
          }
          next();
        }, 1500 / (this.follow?.speed ?? 1));
      };
      void ready.then(() => {
        if (stopped) return;
        show(plan.path[steps[0]].at, steps[0]);
        next();
      });
      return {
        stop: () => {
          stopped = true;
          if (timer !== null) window.clearTimeout(timer);
          this.map.off("move", placeLabel);
          marker.remove();
        },
        pause: () => (isPaused = true),
        resume: () => (isPaused = false),
        paused: () => isPaused,
        ended: () => ended,
      };
    }

    const timing: Schedule = schedule({ path: plan.path, duration: playDuration(plan.seconds) }, { minLegMs: 0 });
    // One pass and no rest: it ends where the trip does.
    const end = timing.legs.length ? timing.legs[timing.legs.length - 1].end : 0;
    // Trip time played so far, advanced by each frame at the chosen speed, so
    // a change of speed takes effect at once without a jump.
    let elapsed = 0;
    let last: number | null = null;
    let pausedAt: number | null = null;
    let frame: number | null = null;
    let waiting = true;
    const tick = (now: number) => {
      // Capped: frames stop while the tab is hidden, and the gap is not trip time.
      if (last !== null) elapsed += Math.min(now - last, 100) * (this.follow?.speed ?? 1);
      last = now;
      if (elapsed >= end) {
        show(plan.path[plan.path.length - 1].at, plan.path.length - 1);
        frame = null;
        finish();
        return;
      }
      const { at, from } = positionAt(plan.path, timing, elapsed);
      show(at, from);
      frame = requestAnimationFrame(tick);
    };
    void ready.then(() => {
      waiting = false;
      if (!stopped && pausedAt === null) frame = requestAnimationFrame(tick);
    });
    return {
      stop: () => {
        stopped = true;
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        this.map.off("move", placeLabel);
        marker.remove();
      },
      pause: () => {
        if (ended || pausedAt !== null) return;
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        pausedAt = performance.now();
      },
      resume: () => {
        if (ended || pausedAt === null) return;
        last = null;
        pausedAt = null;
        if (!waiting) frame = requestAnimationFrame(tick);
      },
      paused: () => pausedAt !== null,
      ended: () => ended,
    };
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
    document.removeEventListener("keydown", this.onKey);
    document.removeEventListener("click", this.onDocumentClick);
    document.removeEventListener("mouseup", this.onPointerUp);
    document.removeEventListener("touchend", this.onPointerUp);
    document.removeEventListener("touchcancel", this.onPointerUp);
    this.follow?.run?.stop();
    for (const label of this.measureLabels) label.remove();
    this.coordsReadout?.remove();
    this.drawing?.abort();
    this.popup?.remove();
    this.hoverPanel.destroy();
    this.stopMark?.remove();
    this.stopMotion();
    for (const label of this.annotationLabels) label.remove();
    this.map.remove();
  }
}

/** How long the vehicle waits at its first stop before it leaves. */
const FOLLOW_DWELL_MS = 900;

/** How long something has to be loading before the map says so. */
const WORKING_DELAY_MS = 250;

/** How long the follow camera takes to reach the zoom of a new speed. */
const ZOOM_GLIDE_MS = 1500;

/** A pass of the follow tool, as its panel controls it. */
interface FollowRun {
  stop(): void;
  pause(): void;
  resume(): void;
  paused(): boolean;
  ended(): boolean;
}

function lineCollection(line: [number, number][]): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: line } }],
  } as FeatureCollection;
}

/** What a host can tell the map beyond its basemap. */
export interface MapOptions {
  /** The catalog's tiles for this dataset: routes and stops are drawn from them. */
  pmtiles?: NetworkTiles | null;
  /** The colours the network is drawn against; defaults to the feed page's light theme. */
  colors?: Partial<NetworkColors>;
}

/** Long enough for a slow connection, short enough that a hung host does not hold the map. */
const TILES_PROBE_MS = 15_000;

/** Whether both archives answer with a PMTiles header. */
async function readable(tiles: NetworkTiles): Promise<boolean> {
  const { PMTiles } = await import("pmtiles");
  const headers = Promise.all([new PMTiles(tiles.routes).getHeader(), new PMTiles(tiles.stops).getHeader()]);
  const timeout = new Promise<never>((_, reject) =>
    window.setTimeout(() => reject(new Error("timed out")), TILES_PROBE_MS),
  );
  try {
    await Promise.race([headers, timeout]);
    return true;
  } catch (error) {
    console.warn("Map tiles could not be read; drawing from the feed instead.", error);
    return false;
  }
}

let pmtilesProtocol: Promise<import("pmtiles").Protocol> | null = null;

/**
 * The `pmtiles://` protocol, added again before every map that reads tiles.
 *
 * MapLibre keeps protocols in one table for the whole page, and a host's own
 * map may remove `pmtiles` when it unmounts - the Mobility Database feed page
 * does. Adding it only once would leave a viewer mounted after such a page
 * unable to read its tiles, stuck on an empty world view. One `Protocol` is
 * kept, so its cache of archive headers survives the re-adding.
 */
async function registerPmtiles(maplibregl: typeof MapLibre): Promise<void> {
  pmtilesProtocol ??= import("pmtiles").then(({ Protocol }) => new Protocol());
  const protocol = await pmtilesProtocol;
  maplibregl.addProtocol("pmtiles", protocol.tile);
}

/** The viewer's `--bg` as `#rrggbb`, or null when it is not a plain hex colour. */
function themeBackground(element: HTMLElement): string | null {
  const value = getComputedStyle(element).getPropertyValue("--bg").trim();
  return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value) ? value : null;
}
