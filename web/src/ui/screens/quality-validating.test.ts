import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ValidationSession, ValidationView } from "../../validation/session";
import { renderQuality, validationPanel } from "./quality";
import type { ScreenContext } from "./types";

/**
 * Just enough of the DOM for the elements the Quality screen builds: the test
 * environment has no document, and these checks are about which elements are
 * built, not how they are laid out.
 */
class FakeElement {
  className = "";
  textContent = "";
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, () => void>();

  constructor(readonly tagName: string) {}

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  append(child: FakeElement | string): void {
    if (typeof child !== "string") this.children.push(child);
  }

  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, listener);
  }

  /** This element and everything under it. */
  all(): FakeElement[] {
    return [this, ...this.children.flatMap((child) => child.all())];
  }
}

beforeEach(() => {
  vi.stubGlobal("document", {
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => text,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function sessionIn(view: ValidationView) {
  return { view: () => view, cancel: vi.fn(), validate: vi.fn(), install: vi.fn() };
}

function contextWith(session: ReturnType<typeof sessionIn>, hasReport: boolean): ScreenContext {
  return {
    quality: {
      // Never read on the busy screen: what is under the wait does not matter.
      report: () => (hasReport ? ({} as never) : null),
      fileName: () => "report.json",
      tables: () => [],
      validation: session as unknown as ValidationSession,
    },
  } as unknown as ScreenContext;
}

const running: ValidationView = {
  kind: "running",
  progress: { phase: "validating", detail: "stop_times.txt" },
};

describe("the Quality screen while validating", () => {
  for (const hasReport of [false, true]) {
    it(`gives the whole screen to a spinner ${hasReport ? "over a report" : "before any report"}`, () => {
      const session = sessionIn(running);
      const screen = renderQuality({} as never, contextWith(session, hasReport)) as unknown as FakeElement;

      expect(screen.className).toContain("quality-busy");
      const elements = screen.all();
      expect(elements.some((element) => element.className === "quality-spinner")).toBe(true);
      const line = elements.find((element) => element.attributes.get("data-el") === "validation-progress");
      expect(line?.textContent).toBe("Validating stop_times.txt…");
      // The inline row under the title must not come back.
      expect(elements.some((element) => element.className === "quality-validate")).toBe(false);

      // The line ticks every second, so it is not a live region; the spinner's fixed label is.
      expect(elements.some((element) => element.attributes.has("aria-live"))).toBe(false);
      expect(elements.find((element) => element.attributes.get("role") === "status")?.className).toBe("quality-spinner");

      const cancel = elements.find((element) => element.attributes.get("data-el") === "validation-cancel");
      expect(cancel?.textContent).toBe("Cancel");
      cancel?.listeners.get("click")?.();
      expect(session.cancel).toHaveBeenCalledOnce();
    });
  }

  it("shows the spinner while the validator downloads", () => {
    const session = sessionIn({ kind: "installing", progress: { phase: "downloading", done: 1024, total: 2048 } });
    const screen = renderQuality({} as never, contextWith(session, false)) as unknown as FakeElement;

    expect(screen.className).toContain("quality-busy");
  });

  it("leaves no inline progress row in the panel under the title", () => {
    expect(validationPanel(sessionIn(running) as unknown as ValidationSession, true)).toBeNull();
    const ready = validationPanel(
      sessionIn({ kind: "ready", validatorVersion: "9.0.1" }) as unknown as ValidationSession,
      true,
    ) as unknown as FakeElement;
    expect(ready.className).toBe("quality-validate");
  });
});
