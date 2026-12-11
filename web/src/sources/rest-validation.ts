/**
 * `ValidationPort` over a GTFS Garage server's `/api/validation` routes.
 *
 * Downloads and runs are jobs on the server; this follows one by polling, the
 * way a feed load is followed, and cancels it when the signal fires. Asks the
 * server's config first, so a backend without these routes simply answers
 * `not-available` and the Quality screen offers nothing.
 */

import type { components } from "./api.gen";
import type { AppConfig } from "./types";
import type { ValidationEvents, ValidationPort, ValidationProgress, ValidationRun, ValidationStatus } from "../validation/port";

type Schemas = components["schemas"];
type Job = Schemas["ValidationJob"];
type RunSummary = Schemas["ValidationRunSummary"];

const POLL_MS = 500;

class ValidationHttpError extends Error {}

function abortError(): DOMException {
  return new DOMException("The validation was cancelled.", "AbortError");
}

async function json<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { detail?: string };
    throw new ValidationHttpError(body.detail ?? `${response.status} ${response.statusText}`);
  }
  return response.json() as Promise<T>;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const aborted = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

const PHASES = new Set<ValidationProgress["phase"]>(["queued", "downloading", "validating", "saving"]);

function progressOf(job: Job): ValidationProgress {
  const phase = PHASES.has(job.progress.phase as ValidationProgress["phase"])
    ? (job.progress.phase as ValidationProgress["phase"])
    : "validating";
  return { phase, done: job.progress.done, total: job.progress.total, detail: job.progress.detail || undefined };
}

export function runOf(summary: RunSummary): ValidationRun {
  return {
    id: summary.id,
    validatorVersion: summary.validator_version,
    backend: summary.backend,
    status: summary.status,
    startedAt: summary.started_at,
    durationMs: summary.duration_ms,
    error: summary.error ?? undefined,
  };
}

export function statusOf(answer: Schemas["ValidationStatus"]): ValidationStatus {
  switch (answer.state) {
    case "ready":
      return { state: "ready", validatorVersion: answer.validator_version ?? "", upgrade: answer.upgrade ?? undefined };
    case "needs-install":
      return { state: "needs-install", what: answer.what ?? "gtfs-validator", bytes: answer.bytes ?? 0 };
    default:
      return { state: "not-available", reason: answer.reason ?? undefined };
  }
}

export function restValidationPort(baseUrl: string, config: () => Promise<AppConfig>): ValidationPort {
  const api = `${baseUrl}/api/validation`;

  /**
   * Start a job. Sent without the signal, so a cancel that lands while the
   * request is in flight still learns the job's id and stops it on the server.
   */
  const start = async (url: string, init: RequestInit, events?: ValidationEvents): Promise<Job> => {
    const job = await json<Job>(await fetch(url, init));
    if (events?.signal?.aborted) {
      void fetch(`${api}/jobs/${encodeURIComponent(job.id)}`, { method: "DELETE" }).catch(() => undefined);
      throw abortError();
    }
    return job;
  };

  /** Poll a job until it ends; cancel it on the server if the signal fires. */
  const follow = async (started: Job, events?: ValidationEvents): Promise<Job> => {
    let job = started;
    try {
      while (job.state === "running") {
        events?.onProgress?.(progressOf(job));
        await wait(POLL_MS, events?.signal);
        job = await json<Job>(await fetch(`${api}/jobs/${encodeURIComponent(job.id)}`, { signal: events?.signal }));
      }
    } catch (error) {
      if (events?.signal?.aborted) {
        // Fire and forget: the reader is not waiting for the server to agree.
        void fetch(`${api}/jobs/${encodeURIComponent(job.id)}`, { method: "DELETE" }).catch(() => undefined);
        throw abortError();
      }
      throw error;
    }
    if (job.state === "cancelled") throw abortError();
    if (job.state === "failed") throw new Error(job.error || "The server could not finish.");
    return job;
  };

  return {
    async status() {
      const settings = await config();
      if (!settings.validation) return { state: "not-available", reason: "This server does not validate feeds." };
      return statusOf(await json<Schemas["ValidationStatus"]>(await fetch(`${api}/status`)));
    },

    async run(options, events) {
      if (events?.signal?.aborted) throw abortError();
      const started = await start(
        `${api}/runs`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(options.countryCode ? { country_code: options.countryCode } : {}),
        },
        events,
      );
      const job = await follow(started, events);
      if (!job.run) throw new Error("The server finished the run without describing it.");
      return runOf(job.run);
    },

    async runs() {
      const { runs } = await json<Schemas["ValidationRunList"]>(await fetch(`${api}/runs`));
      return runs.map(runOf);
    },

    async report(runId) {
      const base = `${api}/runs/${encodeURIComponent(runId)}`;
      const report = await json<unknown>(await fetch(`${base}/report.json`));
      return { report, htmlUrl: `${base}/report.html` };
    },

    async install(events) {
      if (events?.signal?.aborted) throw abortError();
      const started = await start(`${api}/install`, { method: "POST" }, events);
      await follow(started, events);
    },
  };
}
