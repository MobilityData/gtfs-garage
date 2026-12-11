import { describe, expect, it } from "vitest";

import { borrowMapRoom, forgetMapRoom, returnMapRoom } from "./map-room";

function content(layout: string): { dataset: DOMStringMap } {
  return { dataset: { layout } };
}

describe("room for the map on a screen without one", () => {
  it("is made while a tour draws and given back when it clears", () => {
    const quality = content("none");
    expect(borrowMapRoom(quality)).toBe(true);
    expect(quality.dataset.layout).toBe("beside");
    expect(returnMapRoom(quality)).toBe(true);
    expect(quality.dataset.layout).toBe("none");
  });

  it("is not taken from a screen that already shows the map", () => {
    for (const layout of ["beside", "above"]) {
      const screen = content(layout);
      expect(borrowMapRoom(screen)).toBe(false);
      expect(returnMapRoom(screen)).toBe(false);
      expect(screen.dataset.layout).toBe(layout);
    }
  });

  it("is not given back to a screen shown since", () => {
    const pane = content("none");
    borrowMapRoom(pane);
    // A tour step opened a table, which arranges the map its own way.
    forgetMapRoom(pane);
    pane.dataset.layout = "beside";
    expect(returnMapRoom(pane)).toBe(false);
    expect(pane.dataset.layout).toBe("beside");
  });
});
