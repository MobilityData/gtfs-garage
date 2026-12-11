/**
 * The viewer's side of a `ValidationPort`: what the Quality screen shows about
 * validating, and the rules for moving between those states.
 *
 * Kept apart from the screen so it can be tested without a document, the way
 * `dataset.ts` is kept apart from `mount-dataset.ts`. Every rule that matters
 * is here: nothing is downloaded until the user asks, an answer for a dataset
 * already left is dropped, and only one run is followed at a time.
 */

import { formatBytes } from "../ui/feed-metrics";
import type {
  ValidationOptions,
  ValidationPort,
  ValidationProgress,
  ValidationRun,
  ValidationStatus,
} from "./port";

export type ValidationView =
  /** Nothing to offer: no port, a dataset that cannot be validated here, or a port that could not answer. */
  | { kind: "off" }
  /** Asking the port what it can do. */
  | { kind: "checking" }
  /** Validating needs a download the user has not agreed to yet. */
  | { kind: "needs-install"; what: string; bytes: number }
  /** Ready to validate. `last`: the run whose report is shown, if this viewer ran or loaded one. */
  | { kind: "ready"; validatorVersion: string; upgrade?: { version: string; bytes: number }; last?: ValidationRun }
  /** Fetching what the validator needs. */
  | { kind: "installing"; progress: ValidationProgress | null }
  /** A run is under way. `startedAt`: when it began, in ms since the epoch, for the clock beside it. */
  | { kind: "running"; progress: ValidationProgress | null; startedAt?: number }
  /** The last step failed. `retry` says which one a Try again repeats. */
  | { kind: "failed"; message: string; retry: "install" | "run" };

/**
 * `changed` is false when only the progress moved, so a screen can update one
 * line instead of drawing itself again for every reading.
 */
export type ValidationListener = (view: ValidationView, changed: boolean) => void;

export interface ValidationSessionOptions {
  /** Read a finished run's report into the Quality screen. Throws when it cannot be read. */
  onReport(report: unknown, run: ValidationRun): void;
  /**
   * Whether to show the newest successful run when a dataset opens. Off when
   * the host supplies the report itself: the host's report wins.
   */
  loadLatest: boolean;
}

/** Minutes and seconds, as a clock reads: 0:07, 12:30. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * The line shown while a run or a download is under way. A run says only
 * that it is validating and for how long: the validator reports no progress
 * of its own, and naming the file it last mentioned would claim more than is
 * known. A host's `detail` or `message` is shown as given.
 */
export function progressText(
  view: Extract<ValidationView, { kind: "running" | "installing" }>,
  now: number = Date.now(),
): string {
  const progress = view.progress;
  if (!progress) return view.kind === "installing" ? "Starting the download…" : "Starting the validator…";
  if (progress.message) return progress.message;
  switch (progress.phase) {
    case "queued":
      return "Waiting for a free validator…";
    case "downloading": {
      const done = formatBytes(progress.done ?? 0);
      return progress.total ? `Downloading ${done} of ${formatBytes(progress.total)}` : `Downloading ${done}`;
    }
    case "validating": {
      const text = progress.detail ? `Validating ${progress.detail}…` : "Validating…";
      return view.kind === "running" && view.startedAt ? `${text} ${formatElapsed(now - view.startedAt)}` : text;
    }
    case "saving":
      return "Saving the report…";
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException ? error.name === "AbortError" : (error as Error | null)?.name === "AbortError";
}

function messageOf(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message || fallback;
}

export class ValidationSession {
  private current: ValidationView = { kind: "off" };
  /** Bumped when a dataset opens or the session closes, so an answer for an earlier one is dropped. */
  private generation = 0;
  private work: AbortController | null = null;
  private clock: ReturnType<typeof setInterval> | null = null;
  private status: ValidationStatus | null = null;
  private last: ValidationRun | undefined;
  private closed = false;
  private readonly listeners = new Set<ValidationListener>();

  constructor(
    private readonly port: ValidationPort | undefined,
    private readonly options: ValidationSessionOptions,
  ) {}

  view(): ValidationView {
    return this.current;
  }

  /** Whether the session can offer anything at all, so a screen knows to ask. */
  get offered(): boolean {
    return this.port !== undefined;
  }

  /** A dataset opened: forget the last one's state and ask again. Stops a run of the last dataset. */
  async open(): Promise<void> {
    if (!this.port || this.closed) return;
    this.abortWork();
    const generation = ++this.generation;
    this.status = null;
    this.last = undefined;
    this.set({ kind: "checking" });
    let status: ValidationStatus;
    try {
      status = await this.port.status();
    } catch (error) {
      if (generation !== this.generation) return;
      console.error("Could not ask whether this dataset can be validated:", error);
      this.set({ kind: "off" });
      return;
    }
    if (generation !== this.generation) return;
    this.status = status;
    this.set(this.settled());
    if (status.state !== "not-available" && this.options.loadLatest) await this.showLatest(generation);
  }

  /** Validate the dataset shown. Ignored unless the session is ready, or failed at running. */
  async validate(options: ValidationOptions = {}): Promise<void> {
    const port = this.port;
    if (!port || this.closed) return;
    const from = this.current.kind;
    if (from !== "ready" && !(from === "failed" && this.current.retry === "run")) return;
    const generation = this.generation;
    const work = this.startWork();
    this.set({ kind: "running", progress: null, startedAt: Date.now() });
    this.startClock();
    try {
      const run = await port.run(options, {
        signal: work.signal,
        onProgress: (progress) => this.progress(generation, work, progress),
      });
      if (generation !== this.generation || work !== this.work) return;
      if (run.status === "error") {
        this.finishWork(work);
        this.set({ kind: "failed", message: run.error || "The validator could not finish.", retry: "run" });
        return;
      }
      const { report } = await port.report(run.id);
      if (generation !== this.generation || work !== this.work) return;
      // Before the work is finished, so a report that cannot be read is
      // caught below as this run's failure.
      this.options.onReport(report, run);
      this.finishWork(work);
      this.last = run;
      this.set(this.settled());
    } catch (error) {
      if (generation !== this.generation || work !== this.work) return;
      this.finishWork(work);
      if (isAbort(error)) {
        this.set(this.settled());
        return;
      }
      console.error("Validation failed:", error);
      this.set({ kind: "failed", message: messageOf(error, "The validation could not be run."), retry: "run" });
    }
  }

  /**
   * Fetch what the validator needs, or upgrade it, after the user agreed to
   * the download shown. `thenValidate`: run as soon as it is in place.
   */
  async install(thenValidate = false): Promise<void> {
    const port = this.port;
    if (!port?.install || this.closed) return;
    const view = this.current;
    const allowed =
      view.kind === "needs-install" ||
      (view.kind === "ready" && view.upgrade !== undefined) ||
      (view.kind === "failed" && view.retry === "install");
    if (!allowed) return;
    const generation = this.generation;
    const work = this.startWork();
    this.set({ kind: "installing", progress: null });
    try {
      await port.install({ signal: work.signal, onProgress: (progress) => this.progress(generation, work, progress) });
      if (generation !== this.generation || work !== this.work) return;
      const status = await port.status();
      if (generation !== this.generation || work !== this.work) return;
      this.finishWork(work);
      this.status = status;
      this.set(this.settled());
    } catch (error) {
      if (generation !== this.generation || work !== this.work) return;
      this.finishWork(work);
      if (isAbort(error)) {
        this.set(this.settled());
        return;
      }
      console.error("Could not fetch the validator:", error);
      this.set({ kind: "failed", message: messageOf(error, "The validator could not be downloaded."), retry: "install" });
      return;
    }
    if (thenValidate) await this.validate();
  }

  /** Stop the run or download under way. */
  cancel(): void {
    this.work?.abort();
  }

  /** The viewer is going away: stop what is under way and answer nothing more. */
  close(): void {
    this.closed = true;
    this.stopClock();
    this.generation++;
    this.abortWork();
    this.listeners.clear();
  }

  subscribe(listener: ValidationListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The resting state for the last status, once nothing is under way. */
  private settled(): ValidationView {
    const status = this.status;
    if (!status) return { kind: "off" };
    switch (status.state) {
      case "ready":
        return { kind: "ready", validatorVersion: status.validatorVersion, upgrade: status.upgrade, last: this.last };
      case "needs-install":
        return { kind: "needs-install", what: status.what, bytes: status.bytes };
      case "not-available":
        return { kind: "off" };
    }
  }

  /** The newest successful run's report, when the dataset has one and the reader has not started another. */
  private async showLatest(generation: number): Promise<void> {
    if (!this.port?.runs) return;
    try {
      const runs = await this.port.runs();
      const latest = runs.find((run) => run.status === "success");
      if (!latest || generation !== this.generation || this.work) return;
      const { report } = await this.port.report(latest.id);
      if (generation !== this.generation || this.work) return;
      this.options.onReport(report, latest);
      this.last = latest;
      if (this.current.kind === "ready") this.set(this.settled());
    } catch (error) {
      console.error("Could not read the dataset's last validation:", error);
    }
  }

  private progress(generation: number, work: AbortController, progress: ValidationProgress): void {
    if (generation !== this.generation || work !== this.work) return;
    const kind = this.current.kind;
    if (kind !== "running" && kind !== "installing") return;
    this.current = { ...this.current, progress } as ValidationView;
    this.emit(false);
  }

  private startWork(): AbortController {
    this.abortWork();
    this.work = new AbortController();
    return this.work;
  }

  private finishWork(work: AbortController): void {
    if (this.work === work) this.work = null;
  }

  private abortWork(): void {
    const work = this.work;
    this.work = null;
    work?.abort();
  }

  /** Redraw the running line every second, so its clock moves between readings. */
  private startClock(): void {
    this.stopClock();
    this.clock = setInterval(() => {
      if (this.closed || this.current.kind !== "running") this.stopClock();
      else this.emit(false);
    }, 1000);
  }

  private stopClock(): void {
    if (this.clock !== null) clearInterval(this.clock);
    this.clock = null;
  }

  private set(view: ValidationView): void {
    if (view.kind !== "running") this.stopClock();
    this.current = view;
    this.emit(true);
  }

  private emit(changed: boolean): void {
    for (const listener of this.listeners) listener(this.current, changed);
  }
}
