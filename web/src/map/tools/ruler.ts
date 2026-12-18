/**
 * The measure tool: points clicked on the map, joined in order, with each
 * segment's length and the total. Great-circle distances, in metres and km.
 */

import { distanceMetres, formatDistance } from "../../quality/measure";
import type { FeatureCollection } from "../../sources/types";

type Point = [number, number];

export interface RulerLabel {
  at: Point;
  text: string;
  total?: boolean;
}

export interface Measurement {
  features: FeatureCollection;
  labels: RulerLabel[];
  metres: number;
}

/** The line, its vertices, and a label per segment plus the total at the last point. */
export function measurement(points: Point[]): Measurement {
  const features: FeatureCollection["features"] = points.map((at) => ({
    type: "Feature",
    properties: {},
    geometry: { type: "Point", coordinates: at },
  })) as FeatureCollection["features"];
  if (points.length >= 2) {
    features.unshift({
      type: "Feature",
      properties: {},
      geometry: { type: "LineString", coordinates: points },
    } as FeatureCollection["features"][number]);
  }

  const labels: RulerLabel[] = [];
  let metres = 0;
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1], points[i]];
    const length = distanceMetres(a, b);
    metres += length;
    // One segment is its own total: labelled once, at the end.
    if (points.length > 2) labels.push({ at: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], text: formatDistance(length) });
  }
  if (points.length >= 2) labels.push({ at: points[points.length - 1], text: `Total ${formatDistance(metres)}`, total: true });
  return { features: { type: "FeatureCollection", features }, labels, metres };
}
