/**
 * The follow tool: one trip of the focused route played along the way it
 * drives, its stops lit as the vehicle passes them.
 *
 * The motion is the one a Quality tour plays (`MapMotion`), built from the
 * trip's calls, their times - interpolated where the feed leaves them blank -
 * and its shape when it has one, so the vehicle follows the street rather than
 * cutting straight from stop to stop.
 */

import type { MapMotion } from "../../mount";
import { lengthMetres, positionAt, slice, snapForward, type LinePosition } from "../../quality/measure";
import type { FeatureCollection, ViewerSource } from "../../sources/types";
import { clock, interpolatedTimes, tripCalls, tripShape, type Call } from "../../trips";

type Point = [number, number];

export interface FollowStop {
  id: string;
  name: string;
  at: Point;
}

export interface FollowPlan {
  path: MapMotion["path"];
  /** For each path entry, the stop (index into `stops`) it reaches, or -1 between stops. */
  stopAt: number[];
  stops: FollowStop[];
  /** The way drawn under the vehicle. */
  line: Point[];
  /** Seconds from the first departure to the last arrival. */
  seconds: number;
  /** Whether the vehicle follows the trip's shape, or goes straight from stop to stop. */
  alongShape: boolean;
  /** Calls left out for being at a stop the map hides as far from the rest. */
  skipped?: number;
}

/** What the map hides as far from the rest, for a trip to leave out too. */
export interface FarFilter {
  stops: Set<string>;
  near: (point: Point) => boolean;
}

/** One minute of the trip takes this long on screen, within the bounds below. */
const MS_PER_TRIP_MINUTE = 3000;
const MIN_PLAY_MS = 30_000;
const MAX_PLAY_MS = 360_000;

/** How long a pass of `seconds` of trip takes on screen. */
export function playDuration(seconds: number): number {
  const ms = (seconds / 60) * MS_PER_TRIP_MINUTE;
  return Math.min(MAX_PLAY_MS, Math.max(MIN_PLAY_MS, ms));
}

/** How fast the vehicle crosses the screen with the camera following, in pixels a second. */
const FOLLOW_PIXELS_PER_SECOND = 80;
/** The camera's zoom range while following: a country at the low end, streets at the high. */
const FOLLOW_MIN_ZOOM = 5;
const FOLLOW_MAX_ZOOM = 15;

/** Trip seconds one second on screen covers at `speed`. */
export function tripSecondsPerSecond(plan: Pick<FollowPlan, "seconds">, speed: number): number {
  return (plan.seconds / (playDuration(plan.seconds) / 1000)) * speed;
}

/** "45 s", "27 min", "23 h 45 min". */
export function formatSpan(seconds: number): string {
  if (Math.round(seconds) < 90) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

/** "1 s = 4 min": how much of the trip a second of playback covers. */
export function paceLabel(plan: Pick<FollowPlan, "seconds">, speed: number): string {
  return `1 s = ${formatSpan(tripSecondsPerSecond(plan, speed))}`;
}

/**
 * The zoom the camera follows at: where the vehicle, at its average pace,
 * crosses the screen at a speed a reader can watch. A city bus is followed in
 * its streets and a coach across a country, rather than both at street level,
 * where a coach would cross the screen many times a second.
 */
export function followZoom(plan: Pick<FollowPlan, "seconds" | "line">, speed: number): number {
  const metres = lengthMetres(plan.line);
  const playSeconds = playDuration(plan.seconds) / 1000 / speed;
  if (!(metres > 0) || !(playSeconds > 0)) return FOLLOW_MAX_ZOOM;
  const latitude = plan.line.reduce((sum, [, lat]) => sum + lat, 0) / plan.line.length;
  // Metres a pixel covers at zoom 0 in MapLibre's 512-pixel tiles, at this latitude.
  const metresPerPixel = (40_075_016.686 * Math.cos((latitude * Math.PI) / 180)) / 512;
  const wanted = (metres / playSeconds) / FOLLOW_PIXELS_PER_SECOND;
  const zoom = Math.log2(metresPerPixel / wanted);
  return Math.min(FOLLOW_MAX_ZOOM, Math.max(FOLLOW_MIN_ZOOM, zoom));
}

const same = (a: Point, b: Point) => a[0] === b[0] && a[1] === b[1];

/**
 * Where each stop falls on the shape: by `shape_dist_traveled` when the feed
 * gives it for every stop and every shape point, else snapped in order.
 * Null when the stops cannot be placed in order.
 */
function stopPositions(line: Point[], distances: number[] | null, calls: Call[], placed: Point[]): LinePosition[] | null {
  if (distances && distances.length === line.length && calls.every((call) => typeof call.distance === "number")) {
    const byDistance = calls.map((call) => positionAt(distances, call.distance as number));
    if (byDistance.every((at): at is LinePosition => at !== null)) return byDistance;
  }
  const snapped = snapForward(line, placed);
  return snapped.length === placed.length ? snapped : null;
}

/**
 * The motion for a trip: arrive at each stop, wait out the dwell, leave, and
 * between stops pass each point of the shape at a time shared out by distance.
 *
 * `calls` and `placed` are the calls with a position, in order. Null when
 * fewer than two calls are placed, or too few have times to play.
 */
export function followPlan(
  calls: Call[],
  placed: Point[],
  names: Map<string, string>,
  shape: { line: Point[]; distances: number[] | null } | null,
): FollowPlan | null {
  if (calls.length < 2 || placed.length !== calls.length) return null;
  const times = interpolatedTimes(calls, placed);
  if (!times) return null;

  const positions = shape && shape.line.length >= 2 ? stopPositions(shape.line, shape.distances, calls, placed) : null;
  const stops: FollowStop[] = calls.map((call, i) => ({ id: call.stop, name: names.get(call.stop) || call.stop, at: placed[i] }));
  const path: MapMotion["path"] = [];
  const stopAt: number[] = [];
  const line: Point[] = [];

  const push = (at: Point, time: number, text: string, stop: number) => {
    // Two entries at one place are a pause; a shape repeating a point is not one.
    const last = path[path.length - 1];
    if (last && stop < 0 && same(last.at, at)) return;
    path.push({ at, time, text });
    stopAt.push(stop);
    if (!line.length || !same(line[line.length - 1], at)) line.push(at);
  };

  for (let i = 0; i < calls.length; i += 1) {
    const { arrival, departure } = times[i];
    const next = i + 1 < calls.length ? stops[i + 1] : null;
    const leaving = next ? `${clock(departure)}  → ${next.name}` : `${clock(arrival)}  ${stops[i].name}`;
    if (departure > arrival) push(placed[i], arrival, `${clock(arrival)}  ${stops[i].name}`, i);
    push(placed[i], departure, leaving, i);
    if (!next) break;

    const between = positions ? slice(shape!.line, positions[i], positions[i + 1]).slice(1, -1) : [];
    if (!between.length) continue;
    const total = lengthMetres([placed[i], ...between, placed[i + 1]]);
    const span = times[i + 1].arrival - departure;
    let covered = 0;
    let previous = placed[i];
    for (const point of between) {
      covered += lengthMetres([previous, point]);
      previous = point;
      push(point, departure + (total > 0 ? (covered / total) * span : 0), leaving, -1);
    }
  }

  const seconds = times[times.length - 1].arrival - times[0].departure;
  // Every call at one time: no pace to keep, and nothing would move.
  if (seconds <= 0) return null;
  return { path, stopAt, stops, line, seconds, alongShape: Boolean(positions) };
}

/**
 * Where the vehicle's text goes: right of the marker, left of it when the
 * right edge is too near, and above it, kept inside the map, when neither side
 * has room - a narrow map with the camera centred on the vehicle. `offset` is
 * the text's left edge relative to the marker's centre, for "above".
 */
export function labelPlacement(
  x: number,
  mapWidth: number,
  textWidth: number,
  y = Infinity,
  textHeight = 0,
): { side: "right" | "left" } | { side: "above" | "below"; offset: number } {
  const gap = 16;
  const margin = 8;
  if (x + gap + textWidth + margin <= mapWidth) return { side: "right" };
  if (x - gap - textWidth - margin >= 0) return { side: "left" };
  // Wider than the map: the CSS caps it there, so centre that cap.
  const width = Math.min(textWidth, mapWidth - 2 * margin);
  const left = Math.min(Math.max(x - width / 2, margin), Math.max(margin, mapWidth - margin - width));
  // Above, unless the vehicle is too near the top for it.
  return { side: y - gap - textHeight - margin < 0 ? "below" : "above", offset: left - x };
}

/** Everything a trip's motion needs, read from the source; a reason when it cannot be played. */
export async function loadFollowPlan(
  source: ViewerSource,
  tripId: string,
  far: FarFilter | null = null,
): Promise<FollowPlan | string> {
  // The shape needs nothing from the calls: read alongside them.
  const shapeRead = tripShape(source, null, tripId).catch(() => null);
  const calls = await tripCalls(source, null, tripId);
  if (calls.length < 2) return `Trip ${tripId} has fewer than two calls in stop_times.txt.`;
  const stops: FeatureCollection | null = await source.geojson("stops", [...new Set(calls.map((call) => call.stop))]).catch(() => null);
  const where = new Map<string, Point>();
  const names = new Map<string, string>();
  for (const feature of stops?.features ?? []) {
    const properties = (feature.properties ?? {}) as { stop_id?: string; stop_name?: string };
    const coordinates = (feature.geometry as { coordinates?: Point } | null)?.coordinates;
    if (!properties.stop_id || !coordinates) continue;
    where.set(properties.stop_id, coordinates);
    if (properties.stop_name) names.set(properties.stop_id, properties.stop_name);
  }
  const placed = calls.filter((call) => where.has(call.stop));
  // As the map draws it: a stop hidden as far from the rest is not visited,
  // and the shape's points out there are not followed.
  const kept = far ? placed.filter((call) => !far.stops.has(call.stop)) : placed;
  if (kept.length < 2) return `Fewer than two of trip ${tripId}'s stops have a position in this feed.`;
  let shape = await shapeRead;
  if (shape && far) {
    const keep = shape.line.map((point) => far.near(point));
    shape = {
      line: shape.line.filter((_, i) => keep[i]),
      distances: shape.distances ? shape.distances.filter((_, i) => keep[i]) : null,
    };
  }
  const plan = followPlan(kept, kept.map((call) => where.get(call.stop)!), names, shape);
  if (!plan) return `Trip ${tripId} cannot be played: too few of its calls have times, or its times never move.`;
  return placed.length > kept.length ? { ...plan, skipped: placed.length - kept.length } : plan;
}
