/**
 * The feed page's hover panel and popups, as plain DOM.
 *
 * Everything shown comes from the feed, so it is set as text, never as markup.
 * Ported from mobilitydatabase-web (`MapElement.tsx`, `Map/MapDataPopup.tsx`).
 */

/** How many routes and stops the hover panel lists. */
export const HOVER_LIMIT = 10;

type Properties = Record<string, unknown>;

export interface HoverItem {
  isStop: boolean;
  properties: Properties;
}

const text = (value: unknown): string => (value === null || value === undefined ? "" : String(value));

/** A `#rrggbb` from a GTFS colour, or null when it states none. */
export function hexColor(value: unknown): string | null {
  const hex = text(value).trim().replace(/^#/, "");
  return /^[0-9a-fA-F]{6}$/.test(hex) || /^[0-9a-fA-F]{3}$/.test(hex) ? `#${hex}` : null;
}

/** The ids in a stop's `route_ids`, which the tiles store as the text of a JSON list. */
export function routeIdsOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  const raw = text(value);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    /* not JSON: fall through */
  }
  return raw
    .replace(/[[\]"\\]/g, ",")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

/** The label a hover row shows: "id - name". */
export function itemLabel(item: HoverItem): string {
  const p = item.properties;
  return item.isStop
    ? `${text(p.stop_id)} - ${text(p.stop_name)}`
    : `${text(p.route_id)} - ${text(p.route_long_name) || text(p.route_short_name)}`;
}

/** Unique by label, at most `limit`, as the feed page lists them. */
export function hoverRows(items: HoverItem[], limit = HOVER_LIMIT): HoverItem[] {
  const seen = new Set<string>();
  const rows: HoverItem[] = [];
  for (const item of items) {
    const label = itemLabel(item);
    if (seen.has(label)) continue;
    seen.add(label);
    rows.push(item);
    if (rows.length >= limit) break;
  }
  return rows;
}

function element(tag: string, className: string, content?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

/** How many rows the pick list draws; past that, the filter narrows it. */
export const PICK_LIMIT = 100;
/** From this many, the pick list has a filter box. */
export const PICK_FILTER_FROM = 8;

/** A route's or stop's id, as the map's highlight takes it. */
export function itemId(item: HoverItem): string {
  return text(item.isStop ? item.properties.stop_id : item.properties.route_id);
}

/** One entry per route or stop: a line is under the pointer in several layers. */
export function uniqueItems(items: HoverItem[]): HoverItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = `${item.isStop ? "s" : "r"}\u0000${itemId(item)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** "12 routes and 2 stops here". */
export function pickTitle(items: HoverItem[]): string {
  const stops = items.filter((item) => item.isStop).length;
  const routes = items.length - stops;
  const part = (n: number, one: string, many: string) => (n ? `${n} ${n === 1 ? one : many}` : "");
  return `${[part(routes, "route", "routes"), part(stops, "stop", "stops")].filter(Boolean).join(" and ")} here`;
}

/** The items whose id or name contains `query`, case ignored. */
export function filterItems(items: HoverItem[], query: string): HoverItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter((item) => itemLabel(item).toLowerCase().includes(q));
}

/**
 * What a click on several stacked lines or stops found, to pick one from:
 * a filter box when the list is long, at most `PICK_LIMIT` rows drawn, each
 * row lighting its feature up on the map while the pointer is on it.
 */
export function pickList(
  items: HoverItem[],
  choose: (item: HoverItem) => void,
  highlight: (item: HoverItem | null) => void,
  query = "",
): { element: HTMLElement; query: () => string } {
  const root = element("div", "map-popup map-pick");
  root.append(element("div", "map-pick-title", pickTitle(items)));
  const list = element("div", "map-pick-list");
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", pickTitle(items));
  const more = element("div", "map-pick-more");
  let input: HTMLInputElement | null = null;
  const render = () => {
    const shown = filterItems(items, input?.value ?? "");
    list.replaceChildren(
      ...shown.slice(0, PICK_LIMIT).map((item) => {
        const row = element("button", "map-pick-row") as HTMLButtonElement;
        row.type = "button";
        row.setAttribute("role", "option");
        const p = item.properties;
        const badge = element("span", item.isStop ? "map-pick-id map-pick-stop" : "map-pick-id", text(item.isStop ? p.stop_id : p.route_id));
        if (!item.isStop) {
          const background = hexColor(p.route_color);
          const color = hexColor(p.route_text_color);
          if (background) badge.style.background = background;
          if (color) badge.style.color = color;
        }
        const name = item.isStop ? text(p.stop_name) : text(p.route_long_name) || text(p.route_short_name);
        row.append(badge, element("span", "map-pick-name", name));
        row.title = itemLabel(item);
        row.addEventListener("click", () => choose(item));
        row.addEventListener("mouseenter", () => highlight(item));
        row.addEventListener("focus", () => highlight(item));
        row.addEventListener("mouseleave", () => highlight(null));
        return row;
      }),
    );
    more.textContent =
      shown.length > PICK_LIMIT
        ? `${shown.length - PICK_LIMIT} more; type to narrow the list.`
        : shown.length === 0
          ? "Nothing here matches."
          : "";
    more.hidden = !more.textContent;
  };
  if (items.length >= PICK_FILTER_FROM) {
    input = element("input", "map-pick-filter") as HTMLInputElement;
    input.type = "search";
    input.placeholder = "Filter by id or name";
    input.setAttribute("aria-label", "Filter by id or name");
    input.value = query;
    input.addEventListener("input", render);
    root.append(input);
  }
  root.append(list, more);
  list.addEventListener("mouseleave", () => highlight(null));
  render();
  return { element: root, query: () => input?.value ?? "" };
}

/** The list of what is under the pointer, top left of the map. */
export class HoverPanel {
  private readonly root: HTMLElement;

  constructor(container: HTMLElement) {
    this.root = element("div", "map-hover");
    this.root.hidden = true;
    container.append(this.root);
  }

  show(items: HoverItem[]): void {
    const rows = hoverRows(items);
    this.root.replaceChildren(
      ...rows.map((item) => {
        const card = element("div", "map-hover-card");
        card.append(element("div", "map-hover-kind", item.isStop ? "Stop" : "Route"));
        const label = element("div", item.isStop ? "map-hover-stop" : "map-hover-route", itemLabel(item));
        if (!item.isStop) {
          const background = hexColor(item.properties.route_color);
          const color = hexColor(item.properties.route_text_color);
          if (background) label.style.background = background;
          if (color) label.style.color = color;
        }
        card.append(label);
        return card;
      }),
    );
    this.root.hidden = rows.length === 0;
  }

  destroy(): void {
    this.root.remove();
  }
}

/**
 * A clicked route's details: id, name and agency, in the route's colours, and
 * a link to the route's screen when `openRoute` is given.
 */
export function routePopup(properties: Properties, openRoute?: (routeId: string) => void): HTMLElement {
  const root = element("div", "map-popup");
  const header = element("div", "map-popup-header", text(properties.route_id));
  const background = hexColor(properties.route_color);
  const color = hexColor(properties.route_text_color);
  if (background) header.style.background = background;
  if (color) header.style.color = color;
  root.append(header);
  const name = text(properties.route_long_name) || text(properties.route_short_name);
  if (name) root.append(element("div", "map-popup-title", name));
  if (text(properties.agency_name)) root.append(element("div", "map-popup-line", text(properties.agency_name)));
  const routeId = text(properties.route_id);
  if (openRoute && routeId) {
    // In-app navigation, not a URL: a real href would reload and lose the feed.
    const link = element("a", "map-popup-link", "Open route") as HTMLAnchorElement;
    link.href = "#";
    link.title = "Trips, stops, directions and timetable of this route";
    link.addEventListener("click", (event) => {
      event.preventDefault();
      openRoute(routeId);
    });
    root.append(link);
  }
  return root;
}

/** A clicked stop's details: id, name, the routes it serves, code and URL. */
export function stopPopup(properties: Properties): HTMLElement {
  const root = element("div", "map-popup");
  root.append(element("div", "map-popup-header map-popup-stop", text(properties.stop_id)));
  root.append(element("div", "map-popup-title", text(properties.stop_name)));
  if (text(properties.wheelchair_boarding) === "1") {
    root.append(element("div", "map-popup-line", "Wheelchair accessible"));
  }
  const routes = routeIdsOf(properties.route_ids);
  if (routes.length) root.append(element("div", "map-popup-line", `Routes: ${routes.join(", ")}`));
  if (text(properties.stop_code).trim()) root.append(element("div", "map-popup-line", `Stop code: ${text(properties.stop_code)}`));
  const url = text(properties.stop_url).trim();
  if (/^https?:\/\//i.test(url)) {
    const link = element("a", "map-popup-link", url) as HTMLAnchorElement;
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    root.append(link);
  }
  return root;
}
