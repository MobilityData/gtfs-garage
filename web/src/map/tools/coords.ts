/**
 * The coordinates tool: where a point on the map is, as GTFS writes it, and
 * the stop nearest to it.
 */

import { distanceMetres, formatDistance } from "../../quality/measure";

type Point = [number, number];

/**
 * Latitude then longitude, six decimals - about 10 cm, the precision
 * stops.txt is usually written to - in the order stop_lat, stop_lon and most
 * map search boxes take them.
 */
export function formatCoordinates([lng, lat]: Point): string {
  return `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
}

export interface NearbyStop {
  name: string;
  at: Point;
}

/** The nearest of `stops` to `point`, and how far, as the pin's popup says it. */
export function nearestStop(point: Point, stops: NearbyStop[]): { name: string; distance: string } | null {
  let best: { stop: NearbyStop; metres: number } | null = null;
  for (const stop of stops) {
    const metres = distanceMetres(point, stop.at);
    if (!best || metres < best.metres) best = { stop, metres };
  }
  return best ? { name: best.stop.name, distance: formatDistance(best.metres) } : null;
}
