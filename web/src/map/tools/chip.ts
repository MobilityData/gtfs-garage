/**
 * What the map is narrowed to, in a few words, for the chip over the map.
 *
 * Garage has no filters of its own on the map: the screen's selection is the
 * filter. The chip says what that selection left on the map and offers the way
 * back to the whole network.
 */

export interface NamedId {
  id: string;
  name?: string | null;
}

export interface MapFocusSummary {
  routes: NamedId[];
  /** Stops a focus names, beside or without routes. */
  stops: NamedId[];
  /** The one stop centred and marked, from a row picked in a table. */
  markedStop: NamedId | null;
  /** A tour step's drawing is on the map. */
  annotated: boolean;
}

const named = (item: NamedId) => (item.name && item.name.trim() ? item.name.trim() : item.id);

const count = (n: number, noun: string) => `${n.toLocaleString("en")} ${noun}${n === 1 ? "" : "s"}`;

/** The chip's text, or null when the map shows the whole network. */
export function chipLabel(summary: MapFocusSummary): string | null {
  if (summary.annotated) return "Tour step";
  if (summary.routes.length === 1) return `Route ${named(summary.routes[0])}`;
  if (summary.routes.length > 1) return count(summary.routes.length, "route");
  if (summary.markedStop) return `Stop ${named(summary.markedStop)}`;
  if (summary.stops.length === 1) return `Stop ${named(summary.stops[0])}`;
  if (summary.stops.length > 1) return count(summary.stops.length, "stop");
  return null;
}

/** A route's name as a rider reads it: short name, else long name, else its id. */
export function routeName(properties: Record<string, unknown>): string | null {
  for (const key of ["route_short_name", "route_long_name"]) {
    const value = properties[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}
