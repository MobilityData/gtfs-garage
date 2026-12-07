import { describe, expect, it } from "vitest";

import { alongShape, distanceMetres, lengthMetres, positionAt, snapForward } from "./measure";

type Point = [number, number];

// A street heading east along a parallel: 0.01 degree of longitude at 45 N is
// about 786 m.
const east = (steps: number, from: Point = [-73.6, 45.5]): Point[] =>
  Array.from({ length: steps + 1 }, (_, i) => [from[0] + i * 0.01, from[1]] as Point);

describe("alongShape", () => {
  it("places the stops by shape_dist_traveled when the feed gives it", () => {
    const line = east(4);
    // Kilometres along the shape, whatever unit the feed picked.
    const vertexDistances = [0, 1, 2, 3, 4];
    const calls = [
      { at: [-73.6, 45.501] as Point, distance: 0.5 },
      { at: [-73.57, 45.501] as Point, distance: 3.5 },
    ];
    const route = alongShape(line, vertexDistances, calls, 0, 1)!;
    expect(route.by).toBe("shape_dist_traveled");
    // Three of the four segments.
    expect(route.metres / lengthMetres(line)).toBeCloseTo(0.75, 3);
  });

  it("snaps the stops onto the shape when it carries no distances", () => {
    const line = east(4);
    const calls = [
      { at: [-73.6, 45.501] as Point, distance: null },
      { at: [-73.58, 45.499] as Point, distance: null },
    ];
    const route = alongShape(line, null, calls, 0, 1)!;
    expect(route.by).toBe("nearest");
    expect(route.metres).toBeCloseTo(distanceMetres([-73.6, 45.5], [-73.58, 45.5]), 0);
  });

  it("follows a curving route rather than the straight line between its ends", () => {
    // East, then north, then west: the ends are close, the road is not.
    const line: Point[] = [
      [-73.6, 45.5],
      [-73.55, 45.5],
      [-73.55, 45.53],
      [-73.6, 45.53],
    ];
    const calls = [
      { at: line[0], distance: null },
      { at: line[3], distance: null },
    ];
    const route = alongShape(line, null, calls, 0, 1)!;
    expect(route.metres).toBeCloseTo(lengthMetres(line), 0);
    expect(route.metres).toBeGreaterThan(2 * distanceMetres(line[0], line[3]));
  });

  it("takes the pass of a looping shape the trip has reached, not the nearer earlier one", () => {
    // Out east and back west along the same street, one metre apart.
    const out = east(4);
    const back = [...out].reverse().map(([lon, lat]) => [lon, lat + 0.00001] as Point);
    const line = [...out, ...back.slice(1)];
    // The second stop sits at the start of the street, which the outbound
    // pass reaches first; the trip only gets there on the way back.
    const calls = [
      { at: [-73.6, 45.5] as Point, distance: null },
      { at: [-73.56, 45.5] as Point, distance: null },
      { at: [-73.6, 45.50001] as Point, distance: null },
    ];
    const route = alongShape(line, null, calls, 0, 2)!;
    expect(route.metres).toBeCloseTo(lengthMetres(line), -1);
  });

  it("gives nothing it cannot measure", () => {
    expect(alongShape([[-73.6, 45.5]], null, [], 0, 1)).toBeNull();
    const calls = [
      { at: null, distance: null },
      { at: [-73.58, 45.5] as Point, distance: null },
    ];
    expect(alongShape(east(4), null, calls, 0, 1)).toBeNull();
  });
});

describe("positions on a line", () => {
  it("finds a value between two vertices", () => {
    expect(positionAt([0, 10, 30], 20)).toEqual({ segment: 1, t: 0.5 });
    expect(positionAt([0, 10, 30], 40)).toBeNull();
  });

  it("never snaps a later point behind an earlier one", () => {
    const [a, b] = snapForward(east(4), [
      [-73.57, 45.5],
      [-73.6, 45.5],
    ]);
    expect(b.segment > a.segment || (b.segment === a.segment && b.t >= a.t)).toBe(true);
  });
});
