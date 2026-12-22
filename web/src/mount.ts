/**
 * Putting a viewer into a page.
 *
 * The standalone application and an embedded one differ only in what they pass
 * here: the application owns its page, so it takes the load dialog, the options
 * menu and the browser's own history; a host embedding the viewer takes none of
 * those and keeps its address bar to itself.
 */

import "./style.css";

import { createDom } from "./dom";
import { buildViewer, type ViewerParts } from "./markup";
import { applyTheme, clearTheme, type ViewerTheme } from "./theme";
import type { NetworkColors, NetworkTiles } from "./map/network";
import { RestSource } from "./sources/rest";
import type { Dom } from "./dom";
import type { FeatureCollection, MapStatus, StopSpread, TablesResponse, ViewerSource } from "./sources/types";
import { modeOf, type AppState, createState, type Mode, type View } from "./state";
import { FeedLoader } from "./ui/feed-loader";
import { OptionsMenu, showsWorkspace } from "./ui/options-menu";
import { FilterBar } from "./ui/filters";
import { type HistoryPort, memoryHistory } from "./ui/history";
import { initialView, Navigator } from "./ui/navigation";
import { describeDate, destinations, longDate, patternNames, stepDate } from "./ui/date-bar";
import { FilesMap, type MapSelection } from "./ui/files-map";
import { ScreenPane } from "./ui/screen-pane";
import { availableScreens, defaultScreens, type QualityContext, type Screen } from "./ui/screens";
import { renderSidebar } from "./ui/sidebar";
import { TableView } from "./ui/table";
import { QualityAssistant } from "./quality/assistant";
import type { CustomAction } from "./quality/actions";
import { QualityStore } from "./quality/store";
import type { ValidationPort } from "./validation/port";
import { progressText, ValidationSession } from "./validation/session";
import { TourSession } from "./quality/session";
import { GuideLibrary, guideStoreFor, LocalGuideStore, moveBrowserTours } from "./quality/guide-store";
import { handOver, openStudioAt, parseHandedOver, studioReturn, takeHandOver } from "./quality/hand-over";
import { studioSource } from "./quality/studio-source";
import type { TourEditor } from "./quality/editor/editor";

export type { ViewerParts } from "./markup";
export type { ThemeMode, ThemeTokens, ViewerTheme } from "./theme";
export type { NetworkColors, NetworkTiles } from "./map/network";

/** How often the viewer asks whether the server has built the open feed's tiles. */
const MAP_STATUS_POLL_MS = 1000;

/**
 * What a focus actually put on the map.
 *
 * Two numbers rather than one, because the difference is what a caller can
 * honestly say: a route with no shapes but with stops is not "nothing to
 * draw", and a single total could not tell the two apart.
 */
export interface FocusResult {
  lines: number;
  points: number;
}
export type { GtfsSource, ViewerSource } from "./sources/types";
/**
 * The payload types, re-exported so a host implementing `ViewerSource` can name
 * what its methods return. They are generated from `docs/GtfsGarageAPI.yaml`,
 * so an implementation written against them is checked against the contract at
 * compile time - which is the whole point of generating them, and is worth
 * nothing if they stop at the package boundary.
 */
export type {
  AppConfig,
  CalendarDay,
  CalendarSummary,
  ColumnInfo,
  ConditionOutcome,
  DatasetManifest,
  FeatureCollection,
  FileCondition,
  FileMetrics,
  Filter,
  FilterOperator,
  GeoFeature,
  GeoJsonKind,
  ImpliedValue,
  LoadMetrics,
  LoadProgress,
  MissingFile,
  Overview,
  PageResponse,
  RouteDetail,
  RouteSummary,
  ServicePattern,
  RelatedLink,
  Row,
  TableInfo,
  TablesResponse,
  WeekdayProfile,
  ValueCount,
} from "./sources/types";
/** `geojsonStream` hands these to its callback, so an implementer names them too. */
export type { NdjsonMessage } from "./sources/ndjson";
export { RestSource } from "./sources/rest";
export { browserHistory, memoryHistory, type HistoryPort } from "./ui/history";
/**
 * The screens, so a host can add one, replace one or drop them all. See
 * `ui/screens/index.ts` for what a screen is and how to write one.
 */
export {
  availableScreens,
  calendarScreen,
  defaultScreens,
  listedScreens,
  overviewScreen,
  renderCalendar,
  renderOverview,
  renderRoute,
  renderRouteList,
  routeListScreen,
  routeScreen,
  qualityScreen,
  renderQuality,
  type QualityContext,
  type Screen,
  type ScreenContext,
} from "./ui/screens";
/** For a host adding actions of its own to the Quality guides. */
export type { ActionContext, CustomAction } from "./quality/actions";
export { parseReport, type ValidationReport } from "./quality/report";
/** For a host that runs gtfs-validator itself; see `QualityOptions.validation`. */
export type {
  ValidationEvents,
  ValidationOptions,
  ValidationPort,
  ValidationProgress,
  ValidationRun,
  ValidationStatus,
} from "./validation/port";
/** The helpers a host's own screen can build on, rather than reimplement. */
export { action, append, node, section, stat } from "./ui/html";

export interface ViewerOptions {
  /** Where feed data comes from. Defaults to a REST source against `baseUrl`. */
  source?: ViewerSource;
  /**
   * Mount the Tour Studio rather than the viewer: tours are written and tried
   * here, on the server's feed or a demo's, always locked to the tour. The
   * application mounts it at `/studio`, opened in a tab of its own. Needs
   * `editTours`.
   */
  studio?: boolean;
  /**
   * The Quality section: a gtfs-validator report read against the feed, and
   * the tours that explain its findings. Off unless given; `true` turns it on
   * with every default. See `QualityOptions`.
   */
  quality?: boolean | QualityOptions;
  /**
   * Writing tours: the Tour Studio, "Edit tour" on each finding, and the Tours
   * screen. For the local application only, which saves tours to its workdir;
   * a host embedding the viewer leaves it off.
   */
  editTours?: boolean;
  /**
   * Open the Tour Studio at `path`, a `/studio` address with its query. By
   * default, a tab of its own; a host with no tabs, such as the desktop app,
   * opens it in place.
   */
  openStudio?: (path: string) => void;
  /** Base URL for the default REST source. Defaults to the current origin. */
  baseUrl?: string;
  /**
   * Preset name, raster tile template or vector style URL. Falls back to the
   * server's own setting when the source can report one.
   */
  basemap?: string;
  /**
   * The catalog's PMTiles for this dataset, as the Mobility Database feed page
   * reads them. Routes and stops are drawn from them instead of being built in
   * the browser.
   */
  pmtiles?: NetworkTiles;
  /**
   * The colours the network is drawn against: the basemap's overall colour, the
   * casing used when a route is closer to it, stops, and the paper behind a
   * highlighted stop. Defaults to the feed page's light theme.
   */
  mapColors?: Partial<NetworkColors>;
  /**
   * The map implementation, from this package's `./map` entry. Omitted means no
   * map pane: there is nothing to draw one with.
   */
  map?: MapPart;
  /** Which of the remaining pieces to build - see `ViewerParts`. */
  parts?: Omit<ViewerParts, "map">;
  /**
   * The derived views, in sidebar order. Defaults to `defaultScreens`.
   *
   * A host can add its own, replace one of ours, reorder them, or pass `[]` for
   * the file browser alone. Each is narrowed per feed by its own `available`,
   * so a screen whose source cannot answer it never appears.
   */
  screens?: Screen[];
  /**
   * Defaults to a back stack the viewer keeps to itself. The application passes
   * `browserHistory()` so that a view is a shareable link; an embedded viewer
   * leaves its host's address bar alone.
   */
  history?: HistoryPort;
  /**
   * The preset and token overrides to draw with. Defaults to the light preset
   * and the stylesheet's tokens. Change it later with `Viewer.setTheme`.
   */
  theme?: ViewerTheme;
}

/** What the Quality section offers. Every field is optional. */
export interface QualityOptions {
  /**
   * Whether findings can be explained with a tour. Defaults to true; false
   * keeps the list of findings and their samples without the tours.
   */
  tours?: boolean;
  /**
   * The report for the dataset shown: its parsed JSON, its text, or a function
   * that fetches it. A function resolving to null means the dataset has none.
   */
  report?: unknown | (() => Promise<unknown | null>);
  /**
   * @deprecated Ignored. Reports are no longer opened from files: a host sets
   * one with `report`, and a reader gets one with Validate.
   */
  upload?: boolean;
  /**
   * Handlers for `custom` actions in tours, by name. The one place a tour can
   * run code, and only code the host supplied.
   */
  actions?: Record<string, CustomAction>;
  /**
   * Running gtfs-validator on the dataset shown, through the host's own
   * backend. Defaults to the source's `validation`, if it has one. Without
   * either, the screen reads reports only. See `ValidationPort`.
   */
  validation?: ValidationPort;
}

/** The screens a viewer offers: Quality only with the section on, Tours only where tours are written. */
export function enabledScreens(screens: Screen[], quality: boolean, editTours: boolean): Screen[] {
  return screens.filter((screen) => (screen.id !== "quality" || quality) && (screen.id !== "tours" || editTours));
}

/** `ViewerOptions.quality` with its defaults filled in, or null when the section is off. */
export function qualitySettings(
  quality: ViewerOptions["quality"],
): (Required<Pick<QualityOptions, "tours">> & Pick<QualityOptions, "report" | "actions" | "validation">) | null {
  if (!quality) return null;
  const given = quality === true ? {} : quality;
  return {
    tours: given.tours ?? true,
    report: given.report,
    actions: given.actions,
    validation: given.validation,
  };
}

/**
 * The map, supplied by whoever wants one.
 *
 * MapLibre is a megabyte, and a host that does not show a map should not carry
 * it or even have to install it. A lazy `import()` is not enough - bundlers
 * resolve the specifier at build time regardless of whether the branch runs,
 * so esbuild fails outright on a consumer that has no MapLibre. Keeping the
 * map behind its own entry point means it is absent from the module graph
 * rather than merely unreached:
 *
 *     import { mount } from "gtfs-garage-web";
 *     import { mapPart } from "gtfs-garage-web/map";
 *
 *     mount(root, { map: mapPart });   // omit it and there is no map pane
 */
export interface MapPart {
  create(
    dom: Dom,
    state: AppState,
    source: ViewerSource,
    basemap?: string | null,
    options?: MapPartOptions,
  ): Promise<MapHandle>;
}

/** What the viewer passes the map beyond its basemap. See `ViewerOptions`. */
export interface MapPartOptions {
  pmtiles?: NetworkTiles | null;
  colors?: Partial<NetworkColors>;
}

/** What `MapHandle.annotate` draws. */
export interface MapAnnotation {
  /** Lines and points. A `tone` property of "over" draws one in the warning colour. */
  features: FeatureCollection;
  labels: MapLabel[];
  /** A marker that travels through timed positions, over and over, until the annotation goes. */
  motion?: MapMotion;
  /**
   * Several markers on one clock: they start together, each moves at its own
   * pace, and they start over together. A race between the trip as scheduled
   * and a vehicle at a speed it could really keep.
   */
  motions?: MapMotion[];
}

/**
 * Something moving on the map at the pace its times give.
 *
 * `path` is where the marker is, in order, and when: `time` in seconds on any
 * clock. Two entries at one place make a pause there. The pace is kept but the
 * clock is compressed, so one pass takes about `duration` milliseconds and a
 * leg twice as long in time takes twice as long on screen. An entry's `text`
 * rides with the marker from that entry to the next.
 */
export interface MapMotion {
  path: { at: [number, number]; time: number; text: string; tone?: "over" }[];
  duration?: number;
  /** How long one pass lasts, rest included, when several motions must start over together. */
  cycle?: number;
  /** "ghost" draws the marker lighter: what the motion is measured against, not the subject. */
  look?: "ghost";
  /** Called with an entry's index as the marker reaches it, and with -1 when a pass starts over. */
  onReach?(index: number): void;
}

export interface MapLabel {
  at: [number, number];
  text: string;
  /**
   * "over" for a figure that broke its limit, "leg" for one that did not,
   * "sequence" for a numbered call, "marked" for one of note.
   */
  tone?: "over" | "leg" | "sequence" | "marked";
}

export interface MapHandle {
  restoreVisibility(): void;
  /** Draw the network faintly while a tour is open, so only what its steps draw stands out. */
  mute?(on: boolean): void;
  refresh(): Promise<void>;
  /**
   * Draw routes and stops from these tiles from now on, or from the source's
   * GeoJSON with null. For a host whose tiles depend on the feed, such as the
   * local application, which builds them after a feed opens. Call `refresh`
   * after.
   */
  useTiles?(tiles: NetworkTiles | null): Promise<void>;
  /**
   * While `note` is set, draw nothing and show it: the tiles are on their way.
   * Null draws again from whatever the map has, tiles or the source.
   */
  waitForTiles?(note: string | null): void;
  /**
   * Where the feed's stops are, from the host's map status: the map frames on
   * them less the ones far from the rest, which it hides behind a notice.
   */
  useSpread?(spread: StopSpread | null): void;
  /** Why the host built no tiles, said on the map beside the network it draws from the feed; null for none. */
  noteNoTiles?(note: string | null): void;
  /** Say on the map that something is loading (`text`), or done (`null`). */
  setWorking?(key: string, text: string | null): void;
  /** What a route popup's "Open route" link does; null leaves the link out. */
  setRouteOpener?(open: ((routeId: string) => void) | null): void;
  highlight(collection: FeatureCollection, options?: { point?: boolean }): Promise<void>;
  /**
   * Draw only these routes, or null for the whole network.
   *
   * `extra` adds geometry of the caller's own - a single route's shapes, which
   * the layer only holds one of. `stopIds` narrows the stops layer to that
   * route's stops and emphasises them, rather than hiding every stop in the
   * feed. `isolate` false keeps the rest of the network drawn behind the focus;
   * the focus stays picked out either way.
   *
   * Returns what was actually drawn, lines and points separately, so a caller
   * can tell "no shapes but here are its stops" from "nothing to draw at all".
   */
  focusRoutes(
    routeIds: string[] | null,
    extra?: FeatureCollection | null,
    isolate?: boolean,
    stopIds?: string[],
    /** Show the map if the reader hid it: for a reader's own "show on map", not for opening a screen. */
    reveal?: boolean,
  ): Promise<FocusResult>;
  /**
   * Frame the map on what the focus is showing. `stopsOnly` frames on the
   * focused stops rather than the route's line, for a focus that is part of a
   * route rather than all of it.
   */
  frameFocus(routeIds: string[], options?: { stopsOnly?: boolean }): Promise<void>;
  /** Centre on one stop and mark it. False when the feed gives it no position. */
  focusStop(stopId: string): Promise<boolean>;
  /**
   * Draw things the feed does not contain - a measured line, a matched point,
   * numbered calls - over everything else, or pass null to remove them.
   *
   * `labels` are short texts pinned to a position, drawn as DOM markers so they
   * need no font from the basemap. `frame` moves the view to include it all.
   * A `motion` plays until the next call; a reader who asked the system for
   * reduced motion gets the still annotation without it.
   */
  annotate(annotation: MapAnnotation | null, options?: { frame?: boolean }): Promise<void>;
  /**
   * Look at the pane again after its box changed.
   *
   * Nothing fires on a pure CSS reflow, so a map moved from beside a screen to
   * above one keeps the old canvas size until it is told.
   */
  resize(): void;
  destroy(): void;
}

export interface Viewer {
  /**
   * Give up the map, the history subscription and the markup.
   *
   * Not optional for a host: React remounts every effect in development, so a
   * viewer that cannot be taken down appears twice and holds two WebGL
   * contexts, of which a browser allows only a handful.
   */
  destroy(): void;
  /**
   * Replace the theme, for a host whose own theme changes while the viewer is
   * open, such as a light/dark toggle. The previous theme's tokens are removed.
   */
  setTheme(theme: ViewerTheme | undefined): void;
}

const EMBEDDED = { load: false, options: false } as const;

/**
 * Whether this source can build the geometry a map action needs.
 *
 * `geojson` is required by `GtfsSource`, so its presence proves nothing - a
 * source that cannot draw a map implements it by rejecting. The flag is on the
 * source itself, so such a source says so once rather than being discovered at
 * the first click.
 */
function canDrawShapes(source: ViewerSource): boolean {
  return source.drawsGeometry !== false;
}

/**
 * The map, or nothing when it cannot be drawn. MapLibre needs WebGL, which
 * some computers lack (virtual machines, old or blocklisted graphics); the rest
 * of the viewer works without it, so it starts anyway and the pane says why it
 * is empty.
 */
async function createMap(
  part: MapPart | undefined,
  dom: Dom,
  state: AppState,
  source: ViewerSource,
  basemap?: string | null,
  options?: MapPartOptions,
): Promise<MapHandle | undefined> {
  if (!part) return undefined;
  try {
    return await part.create(dom, state, source, basemap, options);
  } catch (error) {
    console.error("The map could not be created:", error);
    const pane = dom.el("map");
    pane.classList.add("map-unavailable");
    pane.textContent = "The map cannot be shown: this computer's graphics do not support WebGL.";
    return undefined;
  }
}

export async function mount(root: Element, options: ViewerOptions = {}): Promise<Viewer> {
  const parts: ViewerParts = { ...EMBEDDED, ...options.parts, map: Boolean(options.map) };
  const studio = options.studio === true;
  const editTours = options.editTours === true;
  if (studio && !editTours) throw new Error("The Tour Studio needs `editTours`: it is for the local application only");
  // The studio is all tours, whatever else was asked.
  const quality = qualitySettings(studio ? { ...(typeof options.quality === "object" ? options.quality : {}), tours: true } : options.quality);
  // Read now: loading the first feed rewrites the address to its first view.
  const studioLink = studio ? new URLSearchParams(window.location.search) : null;
  const home: ViewerSource = options.source ?? new RestSource(options.baseUrl);
  // The studio reads one feed at a time, the server's or a demo's, through one source.
  const studioFeed = studio ? studioSource(home) : null;
  const source: ViewerSource = studioFeed ?? home;

  buildViewer(root, parts);
  // Identifies this viewer's theme on the root; see `clearTheme`.
  const themeOwner = {};
  let destroyed = false;
  applyTheme(root, options.theme, themeOwner);
  const dom = createDom(root);
  const state = createState();

  // Read before anything is built: it carries both the basemap the map needs
  // and whether this server has a workdir for the options menu to show.
  const config = await source.config?.().catch(() => null);

  /**
   * The workdir part of the menu exists only where there is a workdir: a local
   * server has one; a host's own backend implementing the same endpoints, and a
   * browser reading Parquet, do not. The load report is shown either way, since
   * every source describes its own load.
   */
  const workspacePort = showsWorkspace(source, config) ? source : null;

  const optionsMenu = parts.options
    ? new OptionsMenu(dom, workspacePort, async () => {
        onFeedLoaded(await source.tables());
      })
    : undefined;

  // A vector style has to be fetched before the map is constructed, and which
  // one is a server setting unless the host names it.
  const basemap = options.basemap ?? config?.basemap;
  const map = await createMap(options.map, dom, state, source, basemap, {
    pmtiles: options.pmtiles ?? null,
    colors: options.mapColors,
  });
  map?.restoreVisibility();

  // Files mode keeps the map on what the view selects; see FilesMap. Only
  // with a source that can build the geometry it draws.
  const filesMap =
    map && canDrawShapes(source)
      ? new FilesMap(map, source, dom.el("files-network"), dom.el<HTMLInputElement>("files-network-input"))
      : null;

  let screenLoads = 0;
  const loadPage = async (view: View): Promise<void> => {
    // A screen owns the pane while it is showing, so there is no page to fetch
    // and the file browser is left exactly as the reader left it.
    if (view.screen) {
      filesMap?.leave();
      // Said on the map too: with the map expanded the screen's own line is hidden.
      // A key per load: an older one ending must not clear a newer one's.
      const working = `screen:${(screenLoads += 1)}`;
      map?.setWorking?.(working, "Loading\u2026");
      try {
        return await screenPane.show(view);
      } finally {
        map?.setWorking?.(working, null);
      }
    }
    screenPane.hide();
    // A walkthrough step draws its own map; following the filters would draw
    // over it, and in no particular order.
    // A walkthrough link means nothing to a viewer without tours.
    const assisting = Boolean(view.assist && assistant);
    if (assisting) filesMap?.leave();
    else filesMap?.follow(view.table, view.filters);
    try {
      // Line numbers for the toggle, and always during a walkthrough, whose
      // steps are written in them.
      const lines = state.showLines || assisting;
      tableView.render(await source.query(view.table, view.filters, view.page, state.pageSize, { lines }));
    } catch (error) {
      tableView.showMessage(`Could not load ${view.table}: ${(error as Error).message}`);
    }
  };

  // The navigator drives redraws and the filter bar drives the navigator, so one
  // of the two is referenced before it is built. The callback only runs once a
  // view is applied, by which point both exist.
  let filterBar: FilterBar | undefined;

  // Built before the navigator, which needs it in its first callback; the
  // assistant itself is built once the map and the table exist.
  const qualityStore = new QualityStore();
  // Running the validator: the host's port, else the source's. Not in the
  // studio, which reads demo reports and the server's, never runs one.
  const validation = new ValidationSession(quality && !studio ? (quality.validation ?? home.validation) : undefined, {
    // A host that supplies the report decides which one is shown.
    loadLatest: quality?.report === undefined,
    onReport: (report) => {
      qualityStore.load(report, "report.json");
    },
  });
  let assistant: QualityAssistant | undefined;
  // Tours saved from the editor, over the ones the catalog ships: in the
  // workdir when there is a server, else in this browser.
  const guideLibrary = new GuideLibrary(guideStoreFor(home), Boolean(quality));
  let tourEditor: TourEditor | undefined;

  // While a tour is written or played, the viewer is locked to it: one way
  // out, in a bar in place of the header, and nothing else navigates. The
  // studio is locked all the time.
  const tourSession = new TourSession({
    root: root as HTMLElement,
    bar: dom.el("tour-bar"),
    studio,
    demo: () => (studioFeed?.reading ? demoTitles.get(studioFeed.reading) ?? studioFeed.reading : null),
    leave: (session) => {
      if (session.kind === "edit") {
        tourEditor?.close();
        return;
      }
      assistant?.exit(false);
      // Ended already if the walkthrough was still showing; not if it never resolved.
      if (tourSession.session) endSession();
    },
    changed: () => {
      drawSidebar();
      map?.mute?.(tourSession.locked);
    },
    closeStudio: () => {
      // A tab the viewer opened can close itself; otherwise go back to where
      // the studio was opened from, or to the viewer when it was typed in.
      window.close();
      window.location.href = studioReturn();
    },
  });
  /** May the reader navigate now? Not while a tour session holds the viewer, save between notices in Tours. */
  const free = (screen?: string): boolean => tourSession.allows(screen);

  /** End the session and go back to where it was started. */
  const endSession = (): void => {
    const ended = tourSession.end();
    if (ended) navigator.go(ended.returnTo);
  };

  // ------------------------------------------------------------ the studio

  /** Demo titles by id, for the bar. */
  const demoTitles = new Map<string, string>();
  /** The report the viewer tab handed over with "Edit tour", for its feed; see `handOver`. */
  let handedOver = studio ? takeHandOver() : null;
  /** Which `readFeed` call is current, so a slow one for a feed already left is dropped. */
  let feedRequest = 0;

  /**
   * Read `feed` in the studio - a demo, or the server's own (null) - with
   * the report its samples come from, unless it is being read already.
   */
  const readFeed = async (feed: string | null): Promise<void> => {
    if (!studioFeed) return;
    if (studioFeed.reading === feed && state.tables.length) return;
    const request = ++feedRequest;
    studioFeed.use(feed);
    const [data, report] = await Promise.all([
      source.tables(),
      feed ? source.demoReport!(feed) : Promise.resolve(handedOver?.report ?? null),
    ]);
    if (request !== feedRequest || destroyed) return;
    onFeedLoaded(data);
    if (report) qualityStore.load(report, feed ? `${feed}.report.json` : handedOver?.name ?? "report.json");
    tourSession.draw();
  };

  /** The editor, built the first time a tour is opened in the studio. */
  const editTour = async (code: string, sample: number, prefer: "report" | "demo" = "demo"): Promise<void> => {
    if (!tourEditor) {
      const [{ TourEditor }, { Trials }] = await Promise.all([import("./quality/editor/editor"), import("./quality/editor/trials")]);
      const ownTables = () => (studioFeed?.reading ? home.tables().then((data) => data.tables) : state.tables);
      tourEditor ??= new TourEditor({
        root: dom.el("tour-editor"),
        library: guideLibrary,
        trials: new Trials({
          source: home,
          // "This feed" in the studio is the feed the viewer tab is on, whose report it handed over.
          report: () => (handedOver ? parseHandedOver(handedOver) : null),
          tables: ownTables,
          feedName: () => handedOver?.feed ?? "your feed",
        }),
        run: async (code, trial, sample, guide, step) => {
          await readFeed(trial.kind === "demo" && trial.demoId ? trial.demoId : null);
          assistant?.setDraft(code, guide);
          await assistant?.start(code, sample, step);
        },
        release: (code) => assistant?.setDraft(code, null),
        closed: () => endSession(),
        // The panes beside the editor changed width; the map does not notice on its own.
        layoutChanged: () => requestAnimationFrame(() => map?.resize()),
      });
    }
    tourSession.begin("edit", code, tourSession.session?.returnTo ?? { table: "", filters: [], page: 1, screen: "tours" });
    await tourEditor.open(code, sample, prefer);
    // The editor stayed on another notice when its changes were not to be dropped.
    if (!tourEditor.isOpen()) endSession();
  };

  /**
   * The studio opens on the server's feed, with the report the viewer tab
   * handed over, or on the first demo when the server has no feed; then on the
   * notice the link names, or the list of every notice.
   */
  const startStudio = async (): Promise<void> => {
    const demos = (await home.demos?.().catch(() => [])) ?? [];
    for (const demo of demos) demoTitles.set(demo.id, demo.title);
    // A report handed over for another feed than the server's would mark the wrong rows.
    if (handedOver && (!state.tables.length || handedOver.feed !== dom.el("source-label").textContent)) handedOver = null;
    if (!state.tables.length) {
      const first = demos.find((demo) => demo.available);
      if (first) await readFeed(first.id).catch(() => undefined);
    } else if (handedOver?.report) {
      qualityStore.load(handedOver.report, handedOver.name || "report.json");
    }
    tourSession.draw();
    const params = studioLink ?? new URLSearchParams();
    const code = params.get("notice");
    const playOn = params.get("play");
    if (code && playOn) await playTour(code, playOn);
    else if (code) await editTour(code, Number(params.get("sample")) || 0, params.get("from") === "report" ? "report" : "demo");
    else navigator.showScreen("tours");
  };

  /** Back to Tours, where a tour played from the list was started. */
  const toursView = { table: "", filters: [], page: 1, screen: "tours" } as const;

  /** Play a tour on a demo feed, in the studio, with no editor open. */
  const playTour = async (code: string, demoId: string): Promise<void> => {
    await readFeed(demoId);
    tourSession.begin("play", code, tourSession.session?.returnTo ?? { ...toursView, filters: [] });
    await assistant?.start(code, 0);
  };

  const showStudio = (path: string): void => openStudioAt(path, options.openStudio);

  /** In the viewer, "Edit tour" opens the studio in a tab of its own, with this tab's report for the notice. */
  const openStudio = (code: string, sample: number, prefer: "report" | "demo"): void => {
    const report = qualityStore.report();
    handOver({ feed: dom.el("source-label").textContent ?? "", name: qualityStore.fileName(), report: report ? JSON.stringify(report) : null });
    const params = new URLSearchParams({ notice: code, sample: String(sample), from: prefer });
    showStudio(`/studio?${params}`);
  };

  map?.setRouteOpener?.((routeId) => {
    if (state.screens.some((screen) => screen.id === "route") && free("route")) navigator.showScreen("route", routeId);
  });
  let focusTicket = 0;
  const navigator = new Navigator(dom, options.history ?? memoryHistory(), state, (view) => {
    state.mode = modeOf(view);
    drawModes();
    drawDateChip();
    drawSidebar();
    filterBar?.render();
    // What the table should point at has to be known before it draws; the map
    // and the panel follow once the view has loaded.
    assistant?.prepare(view);
    // Only for the view still current: a slow screen loaded after the reader
    // (or a tour) has moved on must not tell the assistant the step was left.
    void loadPage(view).then(() => {
      if (state.view === view) void assistant?.show(view);
    });
  });

  /** The Explore/Files switch: present only when there is something to switch to. */
  const drawModes = (): void => {
    const listed = state.screens.filter((screen) => screen.label).length;
    dom.el("mode-switch").hidden = listed === 0;
    dom.el("mode-explore").classList.toggle("active", state.mode === "explore");
    dom.el("mode-files").classList.toggle("active", state.mode === "files");
  };

  /**
   * The chosen day, and only when there is one.
   *
   * Nothing is filtered by date until someone asks for it, so an untouched
   * feed shows no control at all - and the route list shows every route the
   * feed has. The chip appears with the filter and leaves with it, which is
   * what makes the filtering visible rather than something to deduce.
   */
  const drawDateChip = (): void => {
    const chip = dom.el("date-chip");
    const date = state.view.date;
    chip.hidden = !date || state.mode !== "explore";
    dom.el("date-menu").hidden = true;
    if (chip.hidden || !date) return;

    const day = state.days.find((entry) => entry.service_date === date);
    dom.el("date-chip-day").textContent = longDate(date);
    dom.el("date-chip-note").textContent = describeDate(day, state.patterns.get(date));
  };

  /** Somewhere to go, each entry naming the date it lands on. */
  const drawJumpMenu = (): void => {
    const menu = dom.el("date-menu");
    menu.replaceChildren();

    const today = new Date().toISOString().slice(0, 10);
    for (const entry of destinations(state.days, state.jumpPatterns, today, state.view.date)) {
      const item = document.createElement("button");
      item.className = "date-menu-item";
      item.title = entry.note ? `${entry.date} — ${entry.note}` : entry.date;
      item.append(
        Object.assign(document.createElement("span"), { textContent: entry.label }),
        Object.assign(document.createElement("span"), {
          className: "date-menu-date",
          textContent: entry.date,
        }),
      );
      item.addEventListener("click", () => {
        menu.hidden = true;
        navigator.setDate(entry.date);
      });
      menu.append(item);
    }
    menu.hidden = menu.childElementCount === 0;
  };

  // Locked to a tour, the sidebar is the feed's files, read-only, with the
  // one a step opened lit: it says where the tour is, and nothing in it moves.
  const drawSidebar = (): void =>
    renderSidebar(
      dom,
      tourSession.locked ? { ...state, mode: "files" } : state,
      (table) => free() && navigator.selectTable(table),
      (screen) => free(screen) && navigator.showScreen(screen),
    );

  // Wired once, for every viewer: the chip itself stays hidden until a day is
  // chosen, and the mode switch until there is something to switch between.
  {
    dom.el("date-prev").addEventListener("click", () =>
      navigator.setDate(stepDate(state.days, state.view.date ?? "", -1)),
    );
    dom.el("date-next").addEventListener("click", () =>
      navigator.setDate(stepDate(state.days, state.view.date ?? "", 1)),
    );
    dom.el("date-clear").addEventListener("click", () => navigator.setDate(undefined));
    dom.el("date-jump").addEventListener("click", () => {
      const menu = dom.el("date-menu");
      if (menu.hidden) drawJumpMenu();
      else menu.hidden = true;
    });

    for (const [name, mode] of [
      ["mode-explore", "explore"],
      ["mode-files", "files"],
    ] as [string, Mode][]) {
      dom.el(name).addEventListener("click", () => navigator.switchMode(mode));
    }
  }

  filterBar = new FilterBar(dom, state, source, (filters) =>
    // Everything the view already was, with the new filters: built fresh, this
    // dropped the chosen day, so adding a filter in Files silently cleared the
    // date the Explore half was reading. Page 1, because row 240 of the old
    // result is not row 240 of the new one.
    free() && navigator.go({ ...navigator.current(), filters, page: 1 }),
  );

  /**
   * Supplied only when there is a map.
   *
   * Their absence removes the row buttons and the column that holds them; see
   * `rowActions`.
   */
  const highlights = map
    ? (() => {
        const show = async (kind: "stops" | "shapes" | "locations", id: string, point = false) => {
          if (!free()) return;
          await map.highlight(await source.geojson(kind, [id]), { point });
        };
        // Picked out the way a filter would pick them, rather than laid over
        // the whole network: the row's thing alone, the rest one checkbox away.
        // Not during a tour: the map is showing the step, and a click on a
        // table cell would draw over it.
        const pick = (selection: Partial<MapSelection>) =>
          free() ? filesMap?.pick({ routeIds: [], shapeIds: [], stopIds: [], ...selection }) : undefined;
        return {
          onHighlightStop: (stopId: string) =>
            filesMap ? pick({ stopIds: [stopId] }) : void show("stops", stopId, true),
          onHighlightShape: (shapeId: string) =>
            filesMap ? pick({ shapeIds: [shapeId] }) : void show("shapes", shapeId),
          onHighlightRoute: (routeId: string) => {
            if (filesMap) return pick({ routeIds: [routeId] });
            const shapeId = state.routeShapes.get(routeId);
            if (shapeId) void show("shapes", shapeId);
          },
          onHighlightLocation: (locationId: string) => void show("locations", locationId),
        };
      })()
    : {};

  const qualityContext: QualityContext = {
    report: () => qualityStore.report(),
    fileName: () => qualityStore.fileName(),
    explain: quality?.tours
      ? (code, sample) => {
          tourSession.begin("play", code, navigator.current());
          void assistant?.start(code, sample);
        }
      : undefined,
    pending: () => reportPending,
    validation: validation.offered ? validation : undefined,
    tables: () => state.tables,
    origin: (code) => guideLibrary.origin(code),
    edit: editTours
      ? (code, sample, prefer) => (studio ? void editTour(code, sample, prefer ?? "demo") : openStudio(code, sample, prefer ?? "report"))
      : undefined,
    play: editTours
      ? (code, demoId) =>
          studio
            ? void playTour(code, demoId)
            : showStudio(`/studio?${new URLSearchParams({ notice: code, play: demoId })}`)
      : undefined,
  };

  const screenPane = new ScreenPane(
    dom,
    state,
    source,
    {
    openTable: (table, filters) => free() && navigator.selectTable(table, filters ?? []),
    openScreen: (id, argument) => free(id) && navigator.showScreen(id, argument),
    source,
    get date() {
      return state.view.date ?? null;
    },
    setDate: (date) => free() && navigator.setDate(date),
    get params() {
      return state.view.params ?? {};
    },
    setParams: (params) => free() && navigator.setParams(params),
    // Only when there is a map *and* a source that can build GeoJSON for it: a
    // screen must offer no map action rather than one that does nothing. A
    // browser source reading Parquet answers tables and not geometry.
    focusRoutes:
      map && canDrawShapes(source)
        ? async (routeIds, options) => {
            // Only the latest call draws and frames: a route still loading
            // when the reader went back must not land on the list after it.
            const ticket = (focusTicket += 1);
            // The `routes` layer carries one representative shape per route,
            // which is right for a day's worth of them and wrong for a single
            // route - whose directions and variants are several shapes. A
            // caller that knows them passes them, and gets the whole route.
            let extra: FeatureCollection | null = null;
            if (routeIds?.length && options?.shapeIds?.length) {
              extra = await source.geojson("shapes", options.shapeIds).catch(() => null);
            }
            if (ticket !== focusTicket) return { lines: 0, points: 0 };
            const drawn = await map.focusRoutes(
              routeIds,
              extra,
              options?.isolate ?? true,
              options?.stopIds ?? [],
            );
            if (routeIds?.length && ticket === focusTicket) {
              await map.frameFocus(routeIds, { stopsOnly: options?.frame === "stops" });
            }
            return drawn;
          }
        : undefined,
    focusStop:
      map && canDrawShapes(source) ? (stopId: string) => map.focusStop(stopId) : undefined,
    quality: qualityContext,
    },
    // Nothing fires on a pure CSS reflow, so a map whose box just changed keeps
    // the old one until it is told to look again.
    () => map?.resize(),
  );

  const tableView = new TableView(dom, state, {
    onNavigate: (table, filters) => free() && navigator.selectTable(table, filters),
    onPage: (page) => free() && navigator.go({ ...navigator.current(), page }),
    ...highlights,
  });

  if (quality?.tours) assistant = new QualityAssistant({
    dom,
    state,
    source,
    store: qualityStore,
    go: (view) => navigator.go(view),
    // Only with a map that can draw the feed's geometry, for the same reason
    // the screens get no map actions without one.
    map: map && canDrawShapes(source) ? map : undefined,
    pick: filesMap ? (selection) => filesMap.pick(selection) : undefined,
    redrawTable: () => tableView.redraw(),
    customActions: quality?.actions,
    library: guideLibrary,
    // A tour ends where its session says: back in the editor's preview while
    // writing one, back where it was started from when playing one.
    onExit: () => {
      const session = tourSession.session;
      if (!session) return false;
      if (session.kind === "play") endSession();
      else navigator.go(session.returnTo);
      return true;
    },
  });

  // A report loaded or cleared changes what the Quality screen shows.
  const unsubscribeReport = qualityStore.subscribe(() => {
    if (!destroyed && state.view.screen === "quality") void screenPane.show(state.view);
  });
  // So does validating: a new state redraws the screen, while a progress
  // reading only rewrites its line, so a long list of findings is not drawn
  // again on every poll.
  const unsubscribeValidation = validation.subscribe((view, changed) => {
    if (destroyed || state.view.screen !== "quality") return;
    if (changed) {
      void screenPane.show(state.view).then(() => {
        // The Validate button that started the run is gone with the screen it
        // was on, so its focus moves to the Cancel that replaces it.
        if (view.kind !== "running" && view.kind !== "installing") return;
        const active = document.activeElement;
        if (active && active !== document.body && !dom.el("screen-pane").contains(active)) return;
        root.querySelector<HTMLElement>('[data-el="validation-cancel"]')?.focus();
      });
      return;
    }
    const line = root.querySelector<HTMLElement>('[data-el="validation-progress"]');
    if (line && (view.kind === "running" || view.kind === "installing")) line.textContent = progressText(view);
  });
  // So does a tour saved, or the saved tours read for the first time; and
  // Tours lists them all.
  guideLibrary.subscribe(() => {
    if (!destroyed && (state.view.screen === "quality" || state.view.screen === "tours")) void screenPane.show(state.view);
  });

  // Tours is reached from the options menu: a tool for writing tours, not a view of the feed.
  // Writing tours, so only where tours are written.
  if (parts.options) dom.el("tours-section").hidden = !editTours;
  if (parts.options && editTours) {
    dom.el("tours-btn").addEventListener("click", () => {
      dom.el("options-panel").classList.add("hidden");
      navigator.showScreen("tours");
    });
    dom.el("studio-btn").addEventListener("click", () => {
      dom.el("options-panel").classList.add("hidden");
      // Opened from the menu, the studio has no notice and so no report to try.
      handOver({ feed: "", name: "", report: null });
      showStudio("/studio");
    });
  }
  // Tours saved in this browser before the workdir kept them move there, once:
  // a write, so only where tours are written.
  if (editTours) {
    void moveBrowserTours(new LocalGuideStore(), guideLibrary.store)
      .catch(() => [])
      .then(async (moved) => {
        await guideLibrary.ready();
        if (moved.length) await guideLibrary.reload();
      });
  } else if (quality) {
    void guideLibrary.ready();
  }

  const lineNumbers = dom.el<HTMLInputElement>("line-numbers-input");
  lineNumbers.addEventListener("change", () => {
    state.showLines = lineNumbers.checked;
    // Unlike raw values, the numbers are not on the page already: they are
    // asked for, so the page is fetched again rather than redrawn.
    if (!state.view.screen) void loadPage(state.view);
  });

  // A display preference, so it redraws the page in place rather than going
  // through the navigator: toggling it is not a new view to go Back from.
  const rawValues = dom.el<HTMLInputElement>("raw-values-input");
  rawValues.addEventListener("change", () => {
    state.rawValues = rawValues.checked;
    tableView.redraw();
  });

  /**
   * `restoreFromUrl` is only true on page load, so a reloaded or shared link
   * returns to its view. Opening a different feed starts clean: the previous
   * feed's filters do not describe this one's data.
   */
  /** Whether the host's report is still being fetched; the Quality screen says so meanwhile. */
  let reportPending = false;
  /** Which feed's fetch is current, so a slow one for a feed already left is dropped. */
  let reportRequest = 0;

  /** The report the host gave, read for every feed loaded. */
  const loadGivenReport = async (): Promise<void> => {
    const given = quality?.report;
    if (given === undefined || given === null) return;
    const request = ++reportRequest;
    // The store keeps reports by feed name for the session; the host's report
    // for this dataset wins over one kept for another dataset of the same name.
    qualityStore.clear();
    let report: unknown = given;
    if (typeof given === "function") {
      reportPending = true;
      try {
        report = await (given as () => Promise<unknown | null>)();
      } catch (error) {
        console.error("The report for this dataset could not be fetched:", error);
        report = null;
      }
      if (destroyed || request !== reportRequest) return;
      reportPending = false;
    }
    try {
      if (report !== null && report !== undefined) qualityStore.load(report, "report.json");
    } catch (error) {
      console.error("The report given to the viewer could not be read:", error);
    }
    // A report that never came changes the screen too: from waiting to none.
    if (state.view.screen === "quality") void screenPane.show(state.view);
  };

  /**
   * Draw the feed, from the server's tiles once they exist. A host's own tiles
   * are fixed for the viewer's life; the local application builds a feed's
   * after it opens, so until they are ready the map draws from the source and
   * then switches. A later load abandons the wait.
   */
  let mapRun = 0;
  const drawMap = async (): Promise<void> => {
    const run = ++mapRun;
    if (!map) return;
    if (options.pmtiles || !map.useTiles || !source.mapStatus) return map.refresh();
    const current = () => run === mapRun && !destroyed;
    const tilesOf = (status: MapStatus | null): NetworkTiles | null =>
      status?.state === "ready" && status.routes && status.stops ? { routes: status.routes, stops: status.stops } : null;

    const started = performance.now();
    const waiting = (): string =>
      `Building the map for this feed… ${Math.round((performance.now() - started) / 1000)} s. Large feeds take a minute or two.`;
    let status = await source.mapStatus().catch(() => null);
    if (!current()) return;
    const noTiles = (s: MapStatus | null): string | null => (s?.state === "unavailable" && s.detail) || null;
    map.waitForTiles?.(status?.state === "building" ? waiting() : null);
    map.useSpread?.(status?.spread ?? null);
    map.noteNoTiles?.(noTiles(status));
    await map.useTiles(tilesOf(status));
    if (!current()) return;
    await map.refresh();
    if (status?.state !== "building") return;
    while (status?.state === "building") {
      await new Promise((resolve) => window.setTimeout(resolve, MAP_STATUS_POLL_MS));
      if (!current()) return;
      map.waitForTiles?.(waiting());
      status = await source.mapStatus().catch(() => null);
    }
    if (!current()) return;
    // Ready, or not coming: either way the map draws again, from tiles or the source.
    map.waitForTiles?.(null);
    map.useSpread?.(status?.spread ?? null);
    map.noteNoTiles?.(noTiles(status));
    await map.useTiles(tilesOf(status));
    if (!current()) return;
    await map.refresh();
  };

  const onFeedLoaded = (data: TablesResponse, clientMs?: number, restoreFromUrl = false): void => {
    feedLoader?.close();
    dom.el("source-label").textContent = data.source;
    // Before the first view: a link to a walkthrough step needs the report
    // this session read for this feed.
    qualityStore.useFeed(data.source);
    void loadGivenReport();
    void validation.open();
    if (data.metrics) optionsMenu?.showMetrics(data.metrics, clientMs);
    state.tables = data.tables;
    // Narrowed per feed rather than per mount: the source is what decides, and
    // a host can hand the viewer a different one when it reloads.
    state.screens = availableScreens(enabledScreens(options.screens ?? defaultScreens, Boolean(quality), editTours), source);
    state.missing = data.missing ?? [];
    state.mapDataLoaded = false;
    state.routeShapes.clear();

    drawSidebar();
    void drawMap().catch((error) => console.error("Map layers failed to load:", error));

    const initial = initialView(
      data.tables,
      restoreFromUrl ? navigator.fromLocation() : null,
      state.screens,
    );
    if (initial) navigator.reset(initial, data.source);

    // The calendar, once per feed: it is what the date control steps along and
    // what names the kind of day. A feed without one simply has no control.
    // Read for the chip's wording and the jump list - **not** to choose a day.
    // A page that arrives already filtered by something nobody picked is the
    // confusion this whole control was rearranged to remove.
    void source
      .calendar?.()
      .then((calendar) => {
        state.days = calendar.days;
        state.patterns = patternNames(calendar.days, calendar.patterns);
        state.jumpPatterns = calendar.patterns;
        drawDateChip();
      })
      .catch(() => {
        // No calendar is not an error - plenty of feeds have none, and there
        // is then no day to offer.
        state.days = [];
        drawDateChip();
      });
  };

  const feedLoader = parts.load
    ? new FeedLoader(
        dom,
        source as RestSource,
        (data, clientMs) => onFeedLoaded(data, clientMs),
        () => state.tables.length > 0,
        workspacePort,
      )
    : undefined;

  try {
    // No client timing on this path: a feed named on the command line was
    // opened before the page existed, so there is no round trip to report.
    onFeedLoaded(await source.tables(), undefined, parts.load);
  } catch (error) {
    // Nothing loaded yet (409) or the server is unreachable. The application
    // lets the user pick a feed; an embedded viewer has no such dialog, so it
    // says what happened instead of sitting blank.
    if (feedLoader) feedLoader.open();
    else tableView.showMessage(`Could not load the feed: ${(error as Error).message}`);
  }
  if (studio) await startStudio();

  return {
    destroy() {
      navigator.destroy();
      unsubscribeReport();
      unsubscribeValidation();
      validation.close();
      guideLibrary.close();
      assistant?.destroy();
      map?.destroy();
      root.replaceChildren();
      root.classList.remove("gtfs-viewer");
      destroyed = true;
      clearTheme(root, themeOwner);
    },
    setTheme(theme) {
      if (!destroyed) applyTheme(root, theme, themeOwner);
    },
  };
}
