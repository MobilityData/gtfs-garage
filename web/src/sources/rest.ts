/** `GtfsSource` backed by the local Python server. */

import { readNdjson, type NdjsonMessage } from "./ndjson";
import { restValidationPort } from "./rest-validation";
import type { ValidationPort } from "../validation/port";
import type {
  AppConfig,
  CalendarSummary,
  FeatureCollection,
  Filter,
  GeoJsonKind,
  GtfsSource,
  LoadProgress,
  MapStatus,
  Overview,
  PageResponse,
  RouteDetail,
  RouteSummary,
  TablesResponse,
  Timetable,
  ValueCount,
  Workspace,
  Demo,
  DemoTable,
  SavedGuideRecord,
  QueryOptions,
} from "./types";

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}) as { detail?: string });
    throw new HttpError(
      body.detail ?? `${response.status} ${response.statusText}`,
      response.status,
    );
  }
  return response.json() as Promise<T>;
}

/** What each layer calls its ids. Routes are highlighted through their shape. */
const ID_PARAMS: Record<GeoJsonKind, string> = {
  stops: "stop_ids",
  shapes: "shape_ids",
  routes: "shape_ids",
  locations: "location_ids",
};

export class RestSource implements GtfsSource {
  /**
   * Validating the open feed through the server. Answers `not-available`
   * unless the server's config says it validates (`--quality`).
   */
  readonly validation: ValidationPort;

  constructor(private readonly baseUrl = "") {
    this.validation = restValidationPort(baseUrl, () => this.config());
  }

  config(): Promise<AppConfig> {
    return fetchJson<AppConfig>(`${this.baseUrl}/api/config`);
  }

  tables(): Promise<TablesResponse> {
    return fetchJson<TablesResponse>(`${this.baseUrl}/api/tables`);
  }

  query(
    table: string,
    filters: Filter[],
    page: number,
    pageSize: number,
    options: QueryOptions = {},
  ): Promise<PageResponse> {
    const params = new URLSearchParams({
      page: String(page),
      page_size: String(pageSize),
      filters: JSON.stringify(filters),
    });
    if (options.lines) params.set("lines", "true");
    return fetchJson<PageResponse>(
      `${this.baseUrl}/api/table/${encodeURIComponent(table)}?${params}`,
    );
  }

  async distinct(table: string, column: string, limit = 100): Promise<ValueCount[]> {
    const { values } = await fetchJson<{ values: ValueCount[] }>(
      `${this.baseUrl}/api/table/${encodeURIComponent(table)}/distinct/${encodeURIComponent(column)}?limit=${limit}`,
    );
    return values;
  }

  geojson(kind: GeoJsonKind, ids?: string[]): Promise<FeatureCollection> {
    const params = new URLSearchParams();
    // One parameter per id rather than a delimited list: a GTFS id is any UTF-8
    // string and may contain a comma, which a delimiter splits into two ids
    // that match nothing.
    for (const id of ids ?? []) params.append(ID_PARAMS[kind], id);
    const query = params.toString();
    return fetchJson<FeatureCollection>(
      `${this.baseUrl}/api/geojson/${kind}${query ? `?${query}` : ""}`,
    );
  }

  overview(): Promise<Overview> {
    return fetchJson<Overview>(`${this.baseUrl}/api/overview`);
  }

  calendar(): Promise<CalendarSummary> {
    return fetchJson<CalendarSummary>(`${this.baseUrl}/api/calendar`);
  }

  async routes(serviceDate?: string): Promise<RouteSummary[]> {
    const query = serviceDate ? `?service_date=${encodeURIComponent(serviceDate)}` : "";
    const { routes } = await fetchJson<{ routes: RouteSummary[] }>(`${this.baseUrl}/api/routes${query}`);
    return routes;
  }

  timetable(routeId: string, serviceDate: string, directionId?: string | null): Promise<Timetable> {
    const params = new URLSearchParams({ service_date: serviceDate });
    if (directionId !== undefined && directionId !== null) params.set("direction_id", directionId);
    return fetchJson<Timetable>(
      `${this.baseUrl}/api/routes/${encodeURIComponent(routeId)}/timetable?${params}`,
    );
  }

  route(routeId: string, serviceDate?: string): Promise<RouteDetail> {
    // Encoded per segment: a GTFS id is any UTF-8 string, and the server reads
    // this path parameter as a `:path` so an id containing a slash survives.
    const query = serviceDate ? `?service_date=${encodeURIComponent(serviceDate)}` : "";
    return fetchJson<RouteDetail>(`${this.baseUrl}/api/routes/${encodeURIComponent(routeId)}${query}`);
  }

  workspace(): Promise<Workspace> {
    return fetchJson<Workspace>(`${this.baseUrl}/api/workspace`);
  }

  reloadFeed(id: string): Promise<TablesResponse> {
    return fetchJson<TablesResponse>(
      `${this.baseUrl}/api/workspace/feeds/${encodeURIComponent(id)}/reload`,
      { method: "POST" },
    );
  }

  removeFeed(id: string): Promise<Workspace> {
    return fetchJson<Workspace>(
      `${this.baseUrl}/api/workspace/feeds/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }

  clearWorkspace(): Promise<Workspace> {
    return fetchJson<Workspace>(`${this.baseUrl}/api/workspace`, { method: "DELETE" });
  }

  setStartupFeed(id: string | null): Promise<Workspace> {
    return fetchJson<Workspace>(`${this.baseUrl}/api/workspace/startup`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feed_id: id }),
    });
  }

  async demos(): Promise<Demo[]> {
    return (await fetchJson<{ demos: Demo[] }>(`${this.baseUrl}/api/quality/demos`)).demos;
  }

  async demoReport(id: string): Promise<string> {
    const response = await fetch(`${this.baseUrl}/api/quality/demos/${encodeURIComponent(id)}/report`);
    if (!response.ok) throw new Error(`Could not read the demo's report (${response.status}).`);
    return response.text();
  }

  async demoTables(id: string): Promise<DemoTable[]> {
    return (await fetchJson<{ tables: DemoTable[] }>(`${this.baseUrl}/api/quality/demos/${encodeURIComponent(id)}/tables`)).tables;
  }

  demoSource(id: string): RestSource {
    return new RestSource(`${this.baseUrl}/demos/${encodeURIComponent(id)}`);
  }

  async savedGuides(): Promise<SavedGuideRecord[]> {
    return (await fetchJson<{ guides: SavedGuideRecord[] }>(`${this.baseUrl}/api/quality/guides`)).guides;
  }

  saveGuide(code: string, yaml: string): Promise<SavedGuideRecord> {
    return fetchJson<SavedGuideRecord>(`${this.baseUrl}/api/quality/guides/${encodeURIComponent(code)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ yaml }),
    });
  }

  async removeSavedGuide(code: string): Promise<void> {
    await fetchJson<unknown>(`${this.baseUrl}/api/quality/guides/${encodeURIComponent(code)}`, { method: "DELETE" });
  }

  addDemo(feedId: string, report: File, title?: string): Promise<Demo> {
    const body = new FormData();
    body.append("feed_id", feedId);
    body.append("report", report);
    if (title) body.append("title", title);
    return fetchJson<Demo>(`${this.baseUrl}/api/quality/demos`, { method: "POST", body });
  }

  async removeDemo(id: string): Promise<Demo[]> {
    return (await fetchJson<{ demos: Demo[] }>(`${this.baseUrl}/api/quality/demos/${encodeURIComponent(id)}`, { method: "DELETE" })).demos;
  }

  async mapStatus(): Promise<MapStatus> {
    const status = await fetchJson<MapStatus>(`${this.baseUrl}/api/map`);
    // A PMTiles reader needs the whole URL: the protocol drops the page's base.
    // The paths are already rooted, demo prefix included, so only the origin is taken.
    const server = new URL(this.baseUrl || "/", window.location.href);
    const absolute = (path: string | null) => (path ? new URL(path, server).href : null);
    return { ...status, routes: absolute(status.routes), stops: absolute(status.stops) };
  }

  loadProgress(): Promise<LoadProgress> {
    return fetchJson<LoadProgress>(`${this.baseUrl}/api/load/progress`);
  }

  /**
   * Stream a whole layer, one batch at a time.
   *
   * Used instead of `geojson` for the full-feed layers: a large feed runs to
   * hundreds of MB, which is neither transferable nor parseable in one piece.
   */
  async geojsonStream(
    kind: GeoJsonKind,
    onMessage: (message: NdjsonMessage) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/geojson/${kind}`, { signal });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}) as { detail?: string });
      throw new HttpError(
        body.detail ?? `${response.status} ${response.statusText}`,
        response.status,
      );
    }
    if (!response.body) throw new Error("This browser cannot stream responses.");
    await readNdjson(response.body, onMessage);
  }

  /**
   * Load a feed: an uploaded zip, a chosen folder's files, a local path, or a
   * URL for the server to download.
   */
  load(input: {
    path?: string;
    url?: string;
    file?: File;
    files?: File[];
    name?: string;
  }): Promise<TablesResponse> {
    if (input.files?.length) {
      const form = new FormData();
      for (const file of input.files) form.append("files", file);
      const query = input.name ? `?name=${encodeURIComponent(input.name)}` : "";
      return fetchJson<TablesResponse>(`${this.baseUrl}/api/load${query}`, {
        method: "POST",
        body: form,
      });
    }

    if (input.file) {
      const form = new FormData();
      form.append("file", input.file);
      return fetchJson<TablesResponse>(`${this.baseUrl}/api/load`, {
        method: "POST",
        body: form,
      });
    }

    const params = new URLSearchParams();
    if (input.url) params.set("url", input.url);
    else params.set("path", input.path ?? "");

    return fetchJson<TablesResponse>(`${this.baseUrl}/api/load?${params}`, { method: "POST" });
  }
}
