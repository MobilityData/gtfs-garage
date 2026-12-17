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

/** A clicked route's details: id, name and agency, in the route's colours. */
export function routePopup(properties: Properties): HTMLElement {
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
