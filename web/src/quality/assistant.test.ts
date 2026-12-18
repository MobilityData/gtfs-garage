// @vitest-environment happy-dom
/**
 * The walkthrough's way in and way out, against the real navigator.
 *
 * A tour is a run of views in the history, so what keeps it from coming back
 * uninvited is the navigator and the assistant together: a mode switch returns
 * to where the reader was without the step, the docked card leaves nothing
 * marked, and ending the tour leaves no card, dim, marks or map annotation on
 * any step. Back and a step's own link still reopen a step.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import catalogJson from "../../../src/gtfs_garage/data/guides.json";
import { createDom } from "../dom";
import type { MapHandle } from "../mount";
import type { TableInfo, ViewerSource } from "../sources/types";
import { createState, type AppState, type View } from "../state";
import { memoryHistory } from "../ui/history";
import { Navigator } from "../ui/navigation";
import { isMarked } from "../ui/table";
import { QualityAssistant, QUALITY_SCREEN } from "./assistant";
import type { Catalog, Guide } from "./catalog";
import type { GuideLibrary } from "./guide-store";
import type { ValidationReport } from "./report";
import type { QualityStore } from "./store";

const catalog = catalogJson as unknown as Catalog;
const CODE = "fast_travel_between_consecutive_stops";

/** Three steps on one trip's calls, each marking one; the walkthrough adds its closing step. */
const guide: Guide = {
  code: CODE,
  locators: {
    trip: { file: "stop_times", key: { trip_id: "{{tripId}}" } },
    one: { file: "stop_times", line: "2" },
    two: { file: "stop_times", line: "3" },
    three: { file: "stop_times", line: "4" },
  },
  steps: [
    { text: "The first call.", point: "rows", actions: [{ kind: "open_rows", at: "trip", mark: "one" }] },
    { text: "The second call.", point: "rows", actions: [{ kind: "open_rows", at: "trip", mark: "two" }] },
    { text: "The third call.", point: "rows", actions: [{ kind: "open_rows", at: "trip", mark: "three" }] },
  ],
};

const report: ValidationReport = {
  summary: {},
  notices: [{ code: CODE, severity: "WARNING", totalNotices: 1, sampleNotices: [{ csvRowNumber: 2, tripId: "T1" }] }],
};

const stopTimes: TableInfo = {
  name: "stop_times",
  row_count: 5,
  lines: "exact",
  forbidden: null,
  columns: [{ name: "trip_id", related: [], enum_like: false }] as TableInfo["columns"],
};

const MARKUP = `
  <button data-el="back-btn"></button>
  <div data-el="content">
    <div data-el="table-pane"><div data-el="table-scroll"></div></div>
    <div data-el="screen-pane" hidden></div>
    <div data-el="map-pane"></div>
    <div data-el="tour-layer" hidden></div>
    <div data-el="assistant-panel" class="assistant-card" hidden></div>
  </div>`;

interface Harness {
  state: AppState;
  navigator: Navigator;
  assistant: QualityAssistant;
  annotate: ReturnType<typeof vi.fn>;
  /** Wait for the view the navigator applied last to be loaded and shown. */
  settled(): Promise<void>;
  panel(): HTMLElement;
  layer(): HTMLElement;
  markedRows(): number;
  /** The "N of M" the card shows, or null without a step on screen. */
  progress(): [number, number] | null;
  click(label: string): void;
  /** The store reading a report, as the server's latest run or a loaded file does. */
  load(next: ValidationReport | null): void;
  /** Open another feed in the store, as `useFeed` does, without a report. */
  useFeed(feed: string): void;
}

function harness(initial: ValidationReport | null = report): Harness {
  document.body.innerHTML = MARKUP;
  const dom = createDom(document);
  const state = createState();
  state.tables = [stopTimes];
  state.screens = [QUALITY_SCREEN, "routes"].map((id) => ({
    id,
    label: id,
    available: () => true,
    fetch: async () => ({}),
    render: () => document.createElement("div"),
  }));

  /** The table as the viewer draws it: every row of stop_times, the step's marked. */
  const drawTable = () => {
    const rows = [1, 2, 3, 4, 5].map((line) => {
      const tr = document.createElement("tr");
      tr.dataset.line = String(line);
      if (state.marks && isMarked(state.marks, ["trip_id"], ["T1"], line)) tr.classList.add("row-marked");
      return tr;
    });
    const table = document.createElement("table");
    table.append(...rows);
    dom.el("table-scroll").replaceChildren(table);
  };

  let current = initial;
  let feed = "feed-1";
  const listeners = new Set<(next: ValidationReport | null) => void>();
  const store = {
    report: () => current,
    feedName: () => feed,
    subscribe: (listener: (next: ValidationReport | null) => void) => (listeners.add(listener), () => listeners.delete(listener)),
  };

  let pending: Promise<void> = Promise.resolve();
  const annotate = vi.fn(async () => undefined);
  let assistant!: QualityAssistant;
  const navigator = new Navigator(dom, memoryHistory(), state, (view: View) => {
    assistant?.prepare(view);
    // A screen owns the pane and leaves the table as it was, like `loadPage`.
    dom.el("screen-pane").hidden = !view.screen;
    dom.el("table-pane").hidden = Boolean(view.screen);
    if (!view.screen) drawTable();
    pending = assistant ? assistant.show(view) : Promise.resolve();
  });

  assistant = new QualityAssistant({
    dom,
    state,
    source: {} as ViewerSource,
    store: store as unknown as QualityStore,
    go: (view) => navigator.go(view),
    map: { annotate } as unknown as MapHandle,
    redrawTable: drawTable,
    library: { ready: async () => catalog, guideFor: () => ({ guide, authored: true }) } as unknown as GuideLibrary,
  });

  const settled = async () => {
    // A step can be shown twice (activate, then the panel); wait until the last one settles.
    for (let i = 0; i < 5; i += 1) {
      await pending;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  const panel = () => dom.el("assistant-panel");
  return {
    state,
    navigator,
    assistant,
    annotate,
    settled,
    panel,
    layer: () => dom.el("tour-layer"),
    markedRows: () => document.querySelectorAll("tr.row-marked").length,
    progress: () => {
      const text = panel().querySelector(".assistant-progress > span")?.textContent ?? "";
      const match = /^(\d+) of (\d+)$/.exec(text);
      return match ? [Number(match[1]), Number(match[2])] : null;
    },
    useFeed: (next) => {
      feed = next;
      current = null;
      for (const listener of listeners) listener(null);
    },
    load: (next) => {
      current = next;
      for (const listener of listeners) listener(next);
    },
    click: (label: string) => {
      const button = [...panel().querySelectorAll("button")].find(
        (element) => element.textContent === label || element.getAttribute("aria-label") === label,
      );
      if (!button) throw new Error(`No button ${label} on the card`);
      button.click();
    },
  };
}

/** Nothing of the tour left on screen. */
function expectNothingLeft(h: Harness): void {
  expect(h.panel().children).toHaveLength(0);
  expect(h.panel().hidden).toBe(true);
  expect(h.layer().hidden).toBe(true);
  expect(h.markedRows()).toBe(0);
  expect(h.state.marks).toBeNull();
  expect(h.annotate).toHaveBeenLastCalledWith(null);
}

/** Open the Quality screen on the notice and start its walkthrough, as "Explain" does. */
async function startTour(h: Harness): Promise<void> {
  h.navigator.reset({ table: "", filters: [], page: 1, screen: QUALITY_SCREEN, argument: CODE }, "feed-1");
  await h.settled();
  await h.assistant.start(CODE, 0);
  await h.settled();
}

describe("the Quality walkthrough", () => {
  let h: Harness;
  beforeEach(async () => {
    h = harness();
    await startTour(h);
  });
  afterEach(() => {
    h.assistant.destroy();
    document.body.innerHTML = "";
  });

  it("shows its first step with the step's rows marked", () => {
    expect(h.progress()?.[0]).toBe(1);
    expect(h.state.view.assist).toMatchObject({ code: CODE, step: 0 });
    expect(h.panel().hidden).toBe(false);
    expect(h.layer().hidden).toBe(false);
    expect(h.markedRows()).toBe(1);
  });

  describe("switching modes", () => {
    it("docks the tour in Explore without leaving its rows marked", async () => {
      h.navigator.switchMode("explore");
      await h.settled();

      expect(h.state.view.screen).toBe(QUALITY_SCREEN);
      expect(h.panel().textContent).toContain("You left step 1.");
      expect(h.panel().classList.contains("assistant-docked")).toBe(true);
      expect(h.progress()).toBeNull();
      expect(h.layer().hidden).toBe(true);
      expect(h.markedRows()).toBe(0);
      expect(h.state.marks).toBeNull();
    });

    /** The bug: Files remembered the step's view, `assist` and all, and reopened the step. */
    it("takes the step's annotation off the map while docked", async () => {
      h.annotate.mockClear();
      h.navigator.switchMode("explore");
      await h.settled();

      expect(h.annotate).toHaveBeenCalledWith(null);
    });

    it("does not resume the step when switching back to Files", async () => {
      h.navigator.switchMode("explore");
      await h.settled();
      h.navigator.switchMode("files");
      await h.settled();

      expect(h.state.view.table).toBe("stop_times");
      expect(h.state.view.assist).toBeUndefined();
      expect(h.panel().textContent).toContain("You left step 1.");
      expect(h.progress()).toBeNull();
      expect(h.layer().hidden).toBe(true);
      expect(h.markedRows()).toBe(0);
    });

    it("does not resume a later step either", async () => {
      h.click("Next");
      await h.settled();
      expect(h.progress()?.[0]).toBe(2);

      h.navigator.switchMode("explore");
      await h.settled();
      h.navigator.switchMode("files");
      await h.settled();

      expect(h.state.view.assist).toBeUndefined();
      expect(h.panel().textContent).toContain("You left step 2.");
      expect(h.markedRows()).toBe(0);
    });

    it("leaves the tour docked across many switches", async () => {
      for (const mode of ["explore", "files", "explore", "files"] as const) {
        h.navigator.switchMode(mode);
        await h.settled();
        expect(h.state.view.assist).toBeUndefined();
        expect(h.progress()).toBeNull();
        expect(h.markedRows()).toBe(0);
      }
    });

    it("leaves no older step's marks under a step shown on a screen", async () => {
      expect(h.markedRows()).toBe(1);
      h.navigator.go({ table: "", filters: [], page: 1, screen: "routes", assist: { code: CODE, sample: 0, step: 1 } });
      await h.settled();

      expect(h.progress()?.[0]).toBe(2);
      expect(h.markedRows()).toBe(0);
    });

    it("reopens the step from the docked card's Return to it", async () => {
      h.navigator.switchMode("explore");
      await h.settled();
      h.click("Return to it");
      await h.settled();

      expect(h.progress()?.[0]).toBe(1);
      expect(h.state.view.assist?.step).toBe(0);
      expect(h.layer().hidden).toBe(false);
      expect(h.markedRows()).toBe(1);
    });
  });

  describe("the history", () => {
    it("steps backwards through the tour with Back", async () => {
      h.click("Next");
      await h.settled();
      h.click("Next");
      await h.settled();
      expect(h.progress()?.[0]).toBe(3);

      h.navigator.back();
      await h.settled();
      expect(h.progress()?.[0]).toBe(2);
      expect(h.markedRows()).toBe(1);
      expect(document.querySelector("tr.row-marked")?.getAttribute("data-line")).toBe("3");

      h.navigator.back();
      await h.settled();
      expect(h.progress()?.[0]).toBe(1);
    });

    it("reopens a step left by a mode switch with Back", async () => {
      h.navigator.switchMode("explore");
      await h.settled();
      expect(h.progress()).toBeNull();

      h.navigator.back();
      await h.settled();
      expect(h.progress()?.[0]).toBe(1);
      expect(h.markedRows()).toBe(1);
    });

    it("opens a step from its link", async () => {
      // A fresh viewer, landing on a step link copied from the second step.
      h.assistant.destroy();
      h = harness();
      h.navigator.reset({ table: "stop_times", filters: [], page: 1, assist: { code: CODE, sample: 0, step: 1 } }, "feed-1");
      await h.settled();

      expect(h.progress()?.[0]).toBe(2);
      expect(h.layer().hidden).toBe(false);
      expect(h.markedRows()).toBe(1);
      expect(document.querySelector("tr.row-marked")?.getAttribute("data-line")).toBe("3");
    });
  });

  describe("a step link opened on a fresh page", () => {
    const link: View = { table: "stop_times", filters: [], page: 1, assist: { code: CODE, sample: 0, step: 1 } };
    const fresh = async (initial: ValidationReport | null) => {
      h.assistant.destroy();
      h = harness(initial);
      h.navigator.reset(link, "feed-1");
      await h.settled();
    };

    /** The bug: the session's copy opened the step, then the server's latest run, the same report, ended it. */
    it("stays on the step when the same report is read again", async () => {
      await fresh(report);
      expect(h.progress()?.[0]).toBe(2);

      h.load(structuredClone(report));
      await h.settled();

      expect(h.progress()?.[0]).toBe(2);
      expect(h.layer().hidden).toBe(false);
      expect(h.markedRows()).toBe(1);
    });

    it("ends the walkthrough when a different report is read", async () => {
      await fresh(report);
      const other = structuredClone(report);
      other.notices[0].sampleNotices = [{ csvRowNumber: 4, tripId: "T1" }];

      h.load(other);
      await h.settled();

      expect(h.panel().hidden).toBe(true);
      expect(h.markedRows()).toBe(0);
      expect(h.state.marks).toBeNull();
    });

    it("waits for the report, then shows the step", async () => {
      await fresh(null);
      expect(h.panel().textContent).toContain("Load the validation report again");
      expect(h.progress()).toBeNull();

      h.load(report);
      await h.settled();

      expect(h.progress()?.[0]).toBe(2);
      expect(h.layer().hidden).toBe(false);
      expect(h.markedRows()).toBe(1);
    });

    it("resolves from a report read while it was opening", async () => {
      const other = structuredClone(report);
      other.notices[0].sampleNotices = [{ csvRowNumber: 4, tripId: "T1" }];
      h.assistant.destroy();
      h = harness(report);
      h.navigator.reset(link, "feed-1");
      // Before the catalog has loaded: the walkthrough is still being resolved.
      h.load(other);
      await h.settled();
      expect(h.progress()?.[0]).toBe(2);

      // Built from `other`, so reading it again keeps the walkthrough.
      h.load(structuredClone(other));
      await h.settled();
      expect(h.progress()?.[0]).toBe(2);
    });

    it("does not open a waiting link against another feed's report", async () => {
      await fresh(null);
      h.useFeed("feed-2");
      h.load(report);
      await h.settled();

      expect(h.progress()).toBeNull();
      expect(h.markedRows()).toBe(0);
    });

    it("does not bring the step back once its waiting card was closed", async () => {
      await fresh(null);
      h.click("Close");

      h.load(report);
      await h.settled();

      expect(h.panel().hidden).toBe(true);
      expect(h.progress()).toBeNull();
      expect(h.markedRows()).toBe(0);
    });
  });

  describe("ending the tour", () => {
    /** Walk to `step` (1-based); the last one is the walkthrough's closing step. */
    async function walkTo(step: number | "last"): Promise<void> {
      const target = step === "last" ? h.progress()![1] : step;
      while (h.progress()![0] < target) {
        h.click("Next");
        await h.settled();
      }
      expect(h.progress()?.[0]).toBe(target);
    }

    it("offers End tour on every step", async () => {
      const total = h.progress()![1];
      for (let at = 1; at <= total; at += 1) {
        await walkTo(at);
        const end = [...h.panel().querySelectorAll("button")].find((button) => button.textContent === "End tour");
        expect(end, `step ${at}`).toBeDefined();
      }
    });

    for (const [name, step] of [
      ["first", 1],
      ["middle", 2],
      ["last", "last"],
    ] as const) {
      for (const way of ["End tour", "Leave the walkthrough (Escape)"]) {
        it(`leaves nothing behind from the ${name} step, with ${way === "End tour" ? "End tour" : "the x"}`, async () => {
          await walkTo(step);
          expect(h.markedRows()).toBe(1);

          h.click(way);
          await h.settled();

          expectNothingLeft(h);
          expect(h.state.view).toMatchObject({ screen: QUALITY_SCREEN, argument: CODE });
          expect(h.state.view.assist).toBeUndefined();
        });
      }
    }

    it("leaves nothing behind with Escape", async () => {
      await walkTo(2);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await h.settled();

      expectNothingLeft(h);
      expect(h.state.view).toMatchObject({ screen: QUALITY_SCREEN, argument: CODE });
    });

    it("stays ended when switching modes afterwards", async () => {
      await walkTo(2);
      h.click("End tour");
      await h.settled();

      for (const mode of ["files", "explore", "files"] as const) {
        h.navigator.switchMode(mode);
        await h.settled();
        expectNothingLeft(h);
        expect(h.state.view.assist).toBeUndefined();
      }
    });

    it("clears marks the table still shows when ended away from a step", async () => {
      // Ending from the docked card keeps the reader where they are.
      h.navigator.switchMode("explore");
      await h.settled();
      h.click("Leave the walkthrough");
      await h.settled();

      expectNothingLeft(h);
      expect(h.state.view.screen).toBe(QUALITY_SCREEN);
    });
  });
});
