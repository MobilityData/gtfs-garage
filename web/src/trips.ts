/**
 * A trip as the map draws it: its calls in order, with times, where its stops
 * are, and the shape it drives. Read through the source's own queries, so a
 * Quality tour and the map's follow tool read a trip the same way.
 */

import { distanceMetres } from "./quality/measure";
import type { TableInfo, ViewerSource } from "./sources/types";

/** One call of a trip, with its times in seconds after midnight of the service day. */
export interface Call {
  stop: string;
  sequence: number;
  arrival: number | null;
  departure: number | null;
  line: number | null;
  /** `shape_dist_traveled`, when the feed gives it. */
  distance?: number | null;
}


/** A GTFS time, which may run past 24:00, in seconds; null when empty or malformed. */
export function gtfsSeconds(value: string | null | undefined): number | null {
  const match = /^\s*(\d{1,3}):([0-5]\d):([0-5]\d)\s*$/.exec(value ?? "");
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null;
}


/** Seconds after midnight as HH:MM:SS, the way the feed writes them. */
export function clock(seconds: number): string {
  const pad = (n: number) => String(Math.floor(n)).padStart(2, "0");
  return `${pad(seconds / 3600)}:${pad((seconds % 3600) / 60)}:${pad(seconds % 60)}`;
}


export async function stopPositions(source: ViewerSource, stopIds: string[]): Promise<Map<string, [number, number]>> {
  const positions = new Map<string, [number, number]>();
  if (!stopIds.length) return positions;
  const collection = await source.geojson("stops", [...new Set(stopIds)]).catch(() => null);
  for (const feature of collection?.features ?? []) {
    const id = (feature.properties as { stop_id?: string } | null)?.stop_id;
    const coordinates = (feature.geometry as { coordinates?: [number, number] } | null)?.coordinates;
    if (id && coordinates) positions.set(id, coordinates);
  }
  return positions;
}


/** A trip's calls in stop_sequence order. */
export async function tripCalls(source: ViewerSource, tables: TableInfo[] | null, trip: string): Promise<Call[]> {
  if (!trip || (tables && !tables.some((table) => table.name === "stop_times"))) return [];
  const page = await source
    .query("stop_times", [{ column: "trip_id", op: "eq", value: trip }], 1, 500, { lines: true })
    .catch(() => null);
  if (!page) return [];
  const at = (column: string) => page.columns.indexOf(column);
  return page.rows
    .map((row, index) => ({
      stop: row[at("stop_id")] ?? "",
      sequence: Number(row[at("stop_sequence")]),
      arrival: gtfsSeconds(row[at("arrival_time")]),
      departure: gtfsSeconds(row[at("departure_time")]),
      line: page.lines?.[index] ?? null,
      distance: number(row[at("shape_dist_traveled")]),
    }))
    .filter((call) => call.stop)
    .sort((a, b) => a.sequence - b.sequence);
}


/**
 * Times for calls the feed leaves blank - the stops between timepoints - by
 * distance between the nearest timed ones, so a motion can pass them.
 */
export function interpolatedTimes(calls: Call[], placed: [number, number][]): { arrival: number; departure: number }[] | null {
  const known = calls.map((call) => call.arrival ?? call.departure);
  if (known.filter((value) => value !== null).length < 2) return null;
  const along = [0];
  for (let i = 1; i < placed.length; i += 1) along.push(along[i - 1] + distanceMetres(placed[i - 1], placed[i]));
  const times: { arrival: number; departure: number }[] = [];
  for (let i = 0; i < calls.length; i += 1) {
    if (known[i] !== null) {
      const arrival = calls[i].arrival ?? calls[i].departure!;
      times.push({ arrival, departure: Math.max(arrival, calls[i].departure ?? arrival) });
      continue;
    }
    let before = i - 1;
    while (before >= 0 && known[before] === null) before -= 1;
    let after = i + 1;
    while (after < calls.length && known[after] === null) after += 1;
    const anchor = before >= 0 ? before : after;
    if (before < 0 || after >= calls.length) {
      times.push({ arrival: known[anchor]!, departure: known[anchor]! });
      continue;
    }
    const leave = calls[before].departure ?? known[before]!;
    const span = along[after] - along[before];
    const value = leave + (span > 0 ? ((along[i] - along[before]) / span) * (known[after]! - leave) : 0);
    times.push({ arrival: value, departure: value });
  }
  return times;
}


/** A cell as a number; null when empty or not one. */
function number(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}


/** Most shape points read to measure along one shape: about the longest routes feeds carry. */
const SHAPE_POINT_LIMIT = 25_000;

/**
 * A trip's shape: its points in order and, when every point has one, each
 * point's `shape_dist_traveled`. Null when the trip has no shape, or its
 * shape has fewer than two points.
 */
export async function tripShape(
  source: ViewerSource,
  tables: TableInfo[] | null,
  trip: string,
): Promise<{ line: [number, number][]; distances: number[] | null } | null> {
  const has = (name: string) => !tables || tables.some((table) => table.name === name);
  if (!has("trips") || !has("shapes")) return null;
  const trips = await source.query("trips", [{ column: "trip_id", op: "eq", value: trip }], 1, 1).catch(() => null);
  const shapeId = trips?.rows[0]?.[trips.columns.indexOf("shape_id")] ?? "";
  if (!shapeId) return null;

  // In pages: a server answers at most 500 rows at a time.
  const size = 500;
  const points: { sequence: number; at: [number, number]; distance: number | null }[] = [];
  for (let page = 1; page <= SHAPE_POINT_LIMIT / size; page += 1) {
    const read = await source.query("shapes", [{ column: "shape_id", op: "eq", value: shapeId }], page, size).catch(() => null);
    if (!read) return null;
    const at = (column: string) => read.columns.indexOf(column);
    for (const row of read.rows) {
      const lat = number(row[at("shape_pt_lat")]);
      const lon = number(row[at("shape_pt_lon")]);
      const sequence = number(row[at("shape_pt_sequence")]);
      if (lat !== null && lon !== null && sequence !== null) points.push({ sequence, at: [lon, lat], distance: number(row[at("shape_dist_traveled")]) });
    }
    if (read.rows.length < size) break;
  }
  if (points.length < 2) return null;
  points.sort((a, b) => a.sequence - b.sequence);
  const distances = points.map((point) => point.distance);
  const usable = distances.every((value, i) => value !== null && (i === 0 || value >= distances[i - 1]!));
  return { line: points.map((point) => point.at), distances: usable ? (distances as number[]) : null };
}
