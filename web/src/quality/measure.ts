/**
 * Distances along a trip, for the map: through its stops, and along the
 * route it really drives.
 *
 * gtfs-validator's far-stop distance is neither the straight line between the
 * two stops nor the road: it adds up the straight lines from each stop to the
 * next. A map that labels only the straight line contradicts the report, and
 * one that labels only the validator's sum hides how far the vehicle really
 * goes. These give each its own line.
 */

type Point = [number, number];

/** Where a point falls on a line: on segment `segment`, `t` of the way along it. */
export interface LinePosition {
  segment: number;
  t: number;
}

const EARTH_RADIUS_M = 6_371_008.8;

/** Great-circle distance in metres between two [lon, lat] points. */
export function distanceMetres(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Metres as a reader reads them: whole metres under a kilometre, then km. */
export function formatDistance(metres: number): string {
  return metres < 1000 ? `${Math.round(metres)} m` : `${(metres / 1000).toFixed(metres < 10_000 ? 2 : 1)} km`;
}

/** The length of a line through `points`, in metres. */
export function lengthMetres(points: Point[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) total += distanceMetres(points[i - 1], points[i]);
  return total;
}

function before(a: LinePosition, b: LinePosition): boolean {
  return a.segment < b.segment || (a.segment === b.segment && a.t < b.t);
}

/**
 * Each point placed on the line at its nearest spot no earlier than the
 * previous point's.
 *
 * In order, because a route that comes back along the same street - a loop,
 * an out-and-back - passes near a stop twice, and only the pass the trip has
 * reached by then is the right one.
 */
export function snapForward(line: Point[], points: Point[]): LinePosition[] {
  const placed: LinePosition[] = [];
  let from: LinePosition = { segment: 0, t: 0 };
  for (const point of points) {
    // Flat within one stop's neighbourhood: a degree of longitude shrinks
    // with latitude, a degree of latitude does not.
    const scale = Math.cos((point[1] * Math.PI) / 180);
    let best: LinePosition = from;
    let bestDistance = Infinity;
    for (let segment = from.segment; segment + 1 < line.length; segment += 1) {
      const [ax, ay] = [line[segment][0] * scale, line[segment][1]];
      const [bx, by] = [line[segment + 1][0] * scale, line[segment + 1][1]];
      const [px, py] = [point[0] * scale, point[1]];
      const [dx, dy] = [bx - ax, by - ay];
      const span = dx * dx + dy * dy;
      let t = span > 0 ? ((px - ax) * dx + (py - ay) * dy) / span : 0;
      t = Math.max(segment === from.segment ? from.t : 0, Math.min(1, t));
      const [qx, qy] = [ax + t * dx, ay + t * dy];
      const distance = (px - qx) ** 2 + (py - qy) ** 2;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = { segment, t };
      }
    }
    placed.push(best);
    from = best;
  }
  return placed;
}

/** The position on the line at `value`, given each vertex's own value; null outside their range. */
export function positionAt(values: number[], value: number): LinePosition | null {
  for (let segment = 0; segment + 1 < values.length; segment += 1) {
    const [a, b] = [values[segment], values[segment + 1]];
    if (value >= a && value <= b) return { segment, t: b > a ? (value - a) / (b - a) : 0 };
  }
  return null;
}

function pointAt(line: Point[], at: LinePosition): Point {
  const a = line[at.segment];
  const b = line[Math.min(at.segment + 1, line.length - 1)];
  return [a[0] + (b[0] - a[0]) * at.t, a[1] + (b[1] - a[1]) * at.t];
}

/** The part of the line between two positions, ends included. */
export function slice(line: Point[], from: LinePosition, to: LinePosition): Point[] {
  if (before(to, from)) return [];
  const points: Point[] = [pointAt(line, from)];
  for (let vertex = from.segment + 1; vertex <= to.segment; vertex += 1) points.push(line[vertex]);
  points.push(pointAt(line, to));
  return points;
}

/** One call of the trip as the measure needs it: where its stop is, and its `shape_dist_traveled`. */
export interface PlacedCall {
  at: Point | null;
  distance: number | null;
}

/**
 * The route between calls `from` and `to` of a trip, and how long it is.
 *
 * `shape_dist_traveled` places the stops when both calls and every vertex of
 * the shape carry it: the feed then says itself where each stop falls, in
 * whatever unit it chose. Otherwise each call from the first up to `to` is
 * snapped onto the shape in turn. Null when the stops cannot be placed.
 */
export function alongShape(
  line: Point[],
  vertexDistances: number[] | null,
  calls: PlacedCall[],
  from: number,
  to: number,
): { coordinates: Point[]; metres: number; by: "shape_dist_traveled" | "nearest" } | null {
  if (line.length < 2 || from < 0 || to <= from || to >= calls.length) return null;

  const [start, end] = [calls[from].distance, calls[to].distance];
  if (vertexDistances && vertexDistances.length === line.length && start !== null && end !== null) {
    const a = positionAt(vertexDistances, start);
    const b = positionAt(vertexDistances, end);
    if (a && b && before(a, b)) {
      const coordinates = slice(line, a, b);
      return { coordinates, metres: lengthMetres(coordinates), by: "shape_dist_traveled" };
    }
  }

  const known = calls
    .slice(0, to + 1)
    .map((call, index) => ({ index, at: call.at }))
    .filter((call): call is { index: number; at: Point } => call.at !== null);
  const positions = snapForward(
    line,
    known.map((call) => call.at),
  );
  const a = positions[known.findIndex((call) => call.index === from)];
  const b = positions[known.findIndex((call) => call.index === to)];
  if (!a || !b || !before(a, b)) return null;
  const coordinates = slice(line, a, b);
  return { coordinates, metres: lengthMetres(coordinates), by: "nearest" };
}
