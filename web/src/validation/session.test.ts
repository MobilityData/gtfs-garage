/**
 * The Quality screen's validation states, against a stub port.
 *
 * The port is the whole contract a host implements, so these tests are also
 * what a host can rely on: nothing downloads without `install`, a run of a
 * dataset already left never shows, and a failed run says why.
 */

import { describe, expect, it, vi } from "vitest";

import type { ValidationEvents, ValidationPort, ValidationRun, ValidationStatus } from "./port";
import { formatElapsed, progressText, ValidationSession, type ValidationView } from "./session";

const REPORT = { summary: { validatorVersion: "9.0.1" }, notices: [] };

function run(id: string, status: ValidationRun["status"] = "success", error?: string): ValidationRun {
  return { id, validatorVersion: "9.0.1", backend: "stub", status, startedAt: "2026-12-10T10:00:00Z", durationMs: 1200, error };
}

/** A promise the test settles when it chooses. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A port whose run waits for the test, and stops on abort the way a real one should. */
function stubPort(status: ValidationStatus, overrides: Partial<ValidationPort> = {}) {
  const pending: { events?: ValidationEvents; settle: ReturnType<typeof deferred<ValidationRun>> }[] = [];
  const port: ValidationPort = {
    status: vi.fn(async () => status),
    run: vi.fn((_options, events?: ValidationEvents) => {
      const settle = deferred<ValidationRun>();
      events?.signal?.addEventListener("abort", () => settle.reject(new DOMException("Aborted", "AbortError")));
      pending.push({ events, settle });
      return settle.promise;
    }),
    report: vi.fn(async () => ({ report: REPORT })),
    ...overrides,
  };
  return { port, pending };
}

function session(port: ValidationPort | undefined, loadLatest = false) {
  const reports: { report: unknown; run: ValidationRun }[] = [];
  const views: ValidationView["kind"][] = [];
  const validation = new ValidationSession(port, { loadLatest, onReport: (report, run) => reports.push({ report, run }) });
  validation.subscribe((view, changed) => {
    if (changed) views.push(view.kind);
  });
  return { validation, reports, views };
}

describe("ValidationSession", () => {
  it("offers nothing without a port", async () => {
    const { validation, views } = session(undefined);
    await validation.open();
    expect(validation.offered).toBe(false);
    expect(validation.view()).toEqual({ kind: "off" });
    expect(views).toEqual([]);
  });

  it("offers nothing for a dataset that cannot be validated here, and reads no runs", async () => {
    const runs = vi.fn(async () => [run("r1")]);
    const { port } = stubPort({ state: "not-available", reason: "Published dataset" }, { runs });
    const { validation, reports } = session(port, true);
    await validation.open();
    expect(validation.view()).toEqual({ kind: "off" });
    expect(runs).not.toHaveBeenCalled();
    expect(reports).toEqual([]);
  });

  it("says nothing when the port cannot answer", async () => {
    const { port } = stubPort({ state: "ready", validatorVersion: "9.0.1" }, { status: vi.fn(async () => Promise.reject(new Error("down"))) });
    const { validation } = session(port);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await validation.open();
    expect(validation.view()).toEqual({ kind: "off" });
  });

  it("runs, reads the report and remembers the run", async () => {
    const { port, pending } = stubPort({ state: "ready", validatorVersion: "9.0.1" });
    const { validation, reports, views } = session(port);
    await validation.open();
    expect(validation.view()).toMatchObject({ kind: "ready", validatorVersion: "9.0.1" });

    const done = validation.validate({ countryCode: "CA" });
    expect(validation.view()).toMatchObject({ kind: "running", progress: null, startedAt: expect.any(Number) });
    expect(port.run).toHaveBeenCalledWith({ countryCode: "CA" }, expect.anything());
    pending[0].settle.resolve(run("r1"));
    await done;

    expect(port.report).toHaveBeenCalledWith("r1");
    expect(reports).toEqual([{ report: REPORT, run: run("r1") }]);
    expect(validation.view()).toMatchObject({ kind: "ready", last: { id: "r1" } });
    expect(views).toEqual(["checking", "ready", "running", "ready"]);
  });

  it("downloads nothing until asked, then validates", async () => {
    let installed = false;
    const install = vi.fn(async (events?: ValidationEvents) => {
      events?.onProgress?.({ phase: "downloading", done: 10, total: 100 });
      installed = true;
    });
    const status = vi.fn(async (): Promise<ValidationStatus> =>
      installed ? { state: "ready", validatorVersion: "9.0.1" } : { state: "needs-install", what: "gtfs-validator 9.0.1", bytes: 41_000_000 },
    );
    const { port, pending } = stubPort({ state: "ready", validatorVersion: "x" }, { install, status });
    const { validation, views } = session(port);
    await validation.open();
    expect(validation.view()).toEqual({ kind: "needs-install", what: "gtfs-validator 9.0.1", bytes: 41_000_000 });

    await validation.validate();
    expect(port.run).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();

    const done = validation.install(true);
    await flush();
    expect(install).toHaveBeenCalledTimes(1);
    expect(port.run).toHaveBeenCalledTimes(1);
    pending[0].settle.resolve(run("r1"));
    await done;
    expect(validation.view()).toMatchObject({ kind: "ready", last: { id: "r1" } });
    expect(views).toEqual(["checking", "needs-install", "installing", "ready", "running", "ready"]);
  });

  it("offers an upgrade and asks again once it is in place", async () => {
    let version = "9.0.1";
    const status = vi.fn(async (): Promise<ValidationStatus> =>
      version === "9.0.1"
        ? { state: "ready", validatorVersion: "9.0.1", upgrade: { version: "9.1.0", bytes: 41_000_000 } }
        : { state: "ready", validatorVersion: version },
    );
    const install = vi.fn(async () => {
      version = "9.1.0";
    });
    const { port } = stubPort({ state: "ready", validatorVersion: "x" }, { status, install });
    const { validation } = session(port);
    await validation.open();
    expect(validation.view()).toMatchObject({ upgrade: { version: "9.1.0" } });
    await validation.install();
    expect(validation.view()).toEqual({ kind: "ready", validatorVersion: "9.1.0", upgrade: undefined, last: undefined });
    expect(port.run).not.toHaveBeenCalled();
  });

  it("does not install for a port that is ready with nothing to upgrade", async () => {
    const install = vi.fn(async () => {});
    const { port } = stubPort({ state: "ready", validatorVersion: "9.0.1" }, { install });
    const { validation } = session(port);
    await validation.open();
    await validation.install();
    expect(install).not.toHaveBeenCalled();
  });

  it("passes progress on without redrawing the screen", async () => {
    const { port, pending } = stubPort({ state: "ready", validatorVersion: "9.0.1" });
    const { validation } = session(port);
    await validation.open();
    const readings: [ValidationView, boolean][] = [];
    validation.subscribe((view, changed) => readings.push([view, changed]));
    void validation.validate();
    pending[0].events!.onProgress!({ phase: "validating", detail: "stop_times.txt" });
    expect(readings.at(-1)).toMatchObject([{ kind: "running", progress: { phase: "validating", detail: "stop_times.txt" } }, false]);
    const running = validation.view() as Extract<ValidationView, { kind: "running" }>;
    expect(progressText(running, running.startedAt! + 12_000)).toBe("Validating stop_times.txt… 0:12");
  });

  it("says why a run failed, and can run again", async () => {
    const { port, pending } = stubPort({ state: "ready", validatorVersion: "9.0.1" });
    const { validation, reports } = session(port);
    await validation.open();
    const first = validation.validate();
    pending[0].settle.resolve(run("r1", "error", "The feed is not a zip file."));
    await first;
    expect(validation.view()).toEqual({ kind: "failed", message: "The feed is not a zip file.", retry: "run" });
    expect(port.report).not.toHaveBeenCalled();
    expect(reports).toEqual([]);

    const second = validation.validate();
    pending[1].settle.resolve(run("r2"));
    await second;
    expect(validation.view()).toMatchObject({ kind: "ready", last: { id: "r2" } });
  });

  it("says so when a run cannot be started", async () => {
    const { port } = stubPort(
      { state: "ready", validatorVersion: "9.0.1" },
      { run: vi.fn(async () => Promise.reject(new Error("A validation of this dataset is already running."))) },
    );
    const { validation } = session(port);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await validation.open();
    await validation.validate();
    expect(validation.view()).toEqual({ kind: "failed", message: "A validation of this dataset is already running.", retry: "run" });
  });

  it("says so when the report cannot be read", async () => {
    const { port, pending } = stubPort({ state: "ready", validatorVersion: "9.0.1" });
    const validation = new ValidationSession(port, {
      loadLatest: false,
      onReport: () => {
        throw new Error("This is not a gtfs-validator report.");
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await validation.open();
    const done = validation.validate();
    pending[0].settle.resolve(run("r1"));
    await done;
    expect(validation.view()).toMatchObject({ kind: "failed", message: "This is not a gtfs-validator report." });
  });

  it("goes back to ready when cancelled, without a report", async () => {
    const { port, pending } = stubPort({ state: "ready", validatorVersion: "9.0.1" });
    const { validation, reports } = session(port);
    await validation.open();
    const done = validation.validate();
    validation.cancel();
    await done;
    expect(pending[0].events!.signal!.aborted).toBe(true);
    expect(validation.view()).toMatchObject({ kind: "ready" });
    expect(reports).toEqual([]);
  });

  it("stops a run when another dataset opens, and never shows its report", async () => {
    const { port, pending } = stubPort({ state: "ready", validatorVersion: "9.0.1" });
    const { validation, reports } = session(port);
    await validation.open();
    const done = validation.validate();
    await validation.open();
    expect(pending[0].events!.signal!.aborted).toBe(true);
    pending[0].settle.resolve(run("late"));
    await done;
    expect(reports).toEqual([]);
    expect(validation.view()).toEqual({ kind: "ready", validatorVersion: "9.0.1", upgrade: undefined, last: undefined });
  });

  it("shows the newest successful run when a dataset opens, unless the host supplies the report", async () => {
    const runs = vi.fn(async () => [run("r3", "error", "boom"), run("r2"), run("r1")]);
    const { port } = stubPort({ state: "ready", validatorVersion: "9.0.1" }, { runs });

    const shown = session(port, true);
    await shown.validation.open();
    expect(port.report).toHaveBeenCalledWith("r2");
    expect(shown.reports.map((entry) => entry.run.id)).toEqual(["r2"]);
    expect(shown.validation.view()).toMatchObject({ kind: "ready", last: { id: "r2" } });

    runs.mockClear();
    const hosted = session(port, false);
    await hosted.validation.open();
    expect(runs).not.toHaveBeenCalled();
    expect(hosted.reports).toEqual([]);
  });

  it("answers nothing once closed", async () => {
    const { port, pending } = stubPort({ state: "ready", validatorVersion: "9.0.1" });
    const { validation, reports, views } = session(port);
    await validation.open();
    const done = validation.validate();
    const before = views.length;
    validation.close();
    pending[0].settle.resolve(run("r1"));
    await done;
    expect(pending[0].events!.signal!.aborted).toBe(true);
    expect(reports).toEqual([]);
    expect(views.length).toBe(before);
    await validation.open();
    expect(port.status).toHaveBeenCalledTimes(1);
  });
});

describe("the running clock", () => {
  it("redraws the line every second until the run ends", async () => {
    vi.useFakeTimers();
    try {
      const { port } = stubPort({ state: "ready", validatorVersion: "9.0.1" });
      const { validation } = session(port);
      await validation.open();
      const quiet: boolean[] = [];
      validation.subscribe((_view, changed) => quiet.push(changed));
      void validation.validate();
      quiet.length = 0;
      await vi.advanceTimersByTimeAsync(3000);
      expect(quiet).toEqual([false, false, false]);
      validation.close();
      await vi.advanceTimersByTimeAsync(3000);
      expect(quiet.length).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads like a clock", () => {
    expect(formatElapsed(7_400)).toBe("0:07");
    expect(formatElapsed(750_000)).toBe("12:30");
  });
});

describe("progressText", () => {
  it("words each phase", () => {
    expect(progressText({ kind: "running", progress: null })).toBe("Starting the validator…");
    expect(progressText({ kind: "installing", progress: null })).toBe("Starting the download…");
    expect(progressText({ kind: "running", progress: { phase: "queued" } })).toBe("Waiting for a free validator…");
    expect(progressText({ kind: "installing", progress: { phase: "downloading", done: 5 * 1024 * 1024, total: 41 * 1024 * 1024 } })).toBe(
      "Downloading 5.0 MB of 41 MB",
    );
    expect(progressText({ kind: "installing", progress: { phase: "downloading", done: 2048, total: 0 } })).toBe("Downloading 2.0 KB");
    expect(progressText({ kind: "running", progress: { phase: "validating" } })).toBe("Validating…");
    expect(progressText({ kind: "running", progress: { phase: "saving" } })).toBe("Saving the report…");
  });

  it("shows the host's own words as they are", () => {
    const message = "Validating on Mobility Database servers, about 2 minutes";
    expect(progressText({ kind: "running", progress: { phase: "queued", message } })).toBe(message);
  });
});
