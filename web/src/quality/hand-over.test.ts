import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openStudioAt, studioReturn } from "./hand-over";

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  };
}

describe("opening and closing the studio", () => {
  const open = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("sessionStorage", memoryStorage());
    vi.stubGlobal("window", { location: { pathname: "/", search: "?table=stops", hash: "#q" }, open });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    open.mockReset();
  });

  it("opens a tab of its own unless the host says otherwise", () => {
    openStudioAt("/studio");
    expect(open).toHaveBeenCalledWith("/studio", "gtfs-garage-studio");
  });

  it("lets the host open it, and returns to the view it was opened from", () => {
    const host = vi.fn();
    openStudioAt("/studio?notice=x", host);
    expect(host).toHaveBeenCalledWith("/studio?notice=x");
    expect(open).not.toHaveBeenCalled();
    expect(studioReturn()).toBe("/?table=stops#q");
  });

  it("returns to the viewer's start when the studio was typed in", () => {
    expect(studioReturn()).toBe("/");
  });

  it("never returns to the studio itself or off this server", () => {
    for (const back of ["/studio", "/studio?notice=x", "//elsewhere.example", "https://elsewhere.example/"]) {
      sessionStorage.setItem("gtfs-garage:studio-return", back);
      expect(studioReturn()).toBe("/");
    }
  });
});
