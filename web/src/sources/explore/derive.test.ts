import { describe, expect, it } from "vitest";

import { servicePatterns } from "./derive";

const day = (date: string, weekday: number, services: string[]) => ({
  service_date: date,
  weekday,
  services,
  trips: 4,
  routes: 1,
});

describe("servicePatterns for a route", () => {
  // Four Sundays, and one Friday the same service was added to.
  const days = [
    day("2026-01-04", 0, ["SUN"]),
    day("2026-01-11", 0, ["SUN"]),
    day("2026-01-18", 0, ["SUN"]),
    day("2026-01-25", 0, ["SUN"]),
    day("2026-01-30", 5, ["SUN"]),
  ];

  it("keeps a rare weekday apart when asked", () => {
    expect(servicePatterns(days, { oddDaysApart: true }).map((p) => p.days)).toEqual([4, 1]);
  });

  it("groups by services alone by default, as the feed calendar does", () => {
    expect(servicePatterns(days).map((p) => p.days)).toEqual([5]);
  });
});
