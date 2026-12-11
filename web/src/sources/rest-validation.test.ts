import { afterEach, describe, expect, it, vi } from "vitest";

import { restValidationPort } from "./rest-validation";
import type { AppConfig } from "./types";

type Answer = { status?: number; body: unknown };

/** A fetch that answers from a queue per "METHOD path". */
function server(routes: Record<string, Answer[]>) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    calls.push(key);
    const queue = routes[key];
    if (!queue?.length) throw new Error(`unexpected ${key}`);
    const answer = queue.length > 1 ? queue.shift()! : queue[0];
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  });
  return calls;
}

const config = (validation: boolean) => async () => ({ basemap: "none", version: "1", validation }) as AppConfig;

const job = (state: string, extra: object = {}) => ({
  id: "j1",
  kind: "run",
  state,
  progress: { phase: "validating", done: 0, total: 0, detail: "stops.txt" },
  error: null,
  run: null,
  ...extra,
});

const run = {
  id: "r1",
  validator_version: "9.0.1",
  backend: "jar",
  status: "success",
  started_at: "2026-12-10T00:00:00+00:00",
  duration_ms: 1200,
  error: null,
  artifacts: ["report.json"],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("restValidationPort", () => {
  it("is not available when the server does not validate", async () => {
    const calls = server({});
    const status = await restValidationPort("", config(false)).status();
    expect(status.state).toBe("not-available");
    expect(calls).toEqual([]);
  });

  it("maps the server's status", async () => {
    server({ "GET /api/validation/status": [{ body: { state: "needs-install", what: "gtfs-validator 9.0.1", bytes: 42 } }] });
    expect(await restValidationPort("", config(true)).status()).toEqual({
      state: "needs-install",
      what: "gtfs-validator 9.0.1",
      bytes: 42,
    });
  });

  it("follows a run to its end and reports progress", async () => {
    vi.useFakeTimers();
    server({
      "POST /api/validation/runs": [{ status: 202, body: job("running") }],
      "GET /api/validation/jobs/j1": [{ body: job("running") }, { body: job("done", { run }) }],
    });
    const progress: string[] = [];
    const pending = restValidationPort("", config(true)).run(
      { countryCode: "CA" },
      { onProgress: (p) => progress.push(`${p.phase}:${p.detail}`) },
    );
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result).toMatchObject({ id: "r1", validatorVersion: "9.0.1", status: "success" });
    expect(progress).toEqual(["validating:stops.txt", "validating:stops.txt"]);
  });

  it("cancels the job on the server when the signal fires", async () => {
    vi.useFakeTimers();
    const calls = server({
      "POST /api/validation/runs": [{ status: 202, body: job("running") }],
      "DELETE /api/validation/jobs/j1": [{ body: job("running") }],
    });
    const controller = new AbortController();
    const pending = restValidationPort("", config(true)).run({}, { signal: controller.signal });
    const settled = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await settled;
    expect(calls).toContain("DELETE /api/validation/jobs/j1");
  });

  it("stops a job on the server when cancelled before it started", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (init?.method === "POST") controller.abort();
      return new Response(JSON.stringify(job("running")), { status: 202 });
    });
    await expect(restValidationPort("", config(true)).run({}, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(calls).toEqual(["POST /api/validation/runs", "DELETE /api/validation/jobs/j1"]);
  });

  it("raises a failed download with the server's reason", async () => {
    vi.useFakeTimers();
    server({
      "POST /api/validation/install": [{ status: 202, body: job("running", { kind: "install" }) }],
      "GET /api/validation/jobs/j1": [{ body: job("failed", { error: "did not match" }) }],
    });
    const pending = restValidationPort("", config(true)).install!({});
    const settled = expect(pending).rejects.toThrow("did not match");
    await vi.runAllTimersAsync();
    await settled;
  });

  it("reads a run's report and points at its HTML", async () => {
    server({ "GET /api/validation/runs/r1/report.json": [{ body: { notices: [] } }] });
    expect(await restValidationPort("", config(true)).report("r1")).toEqual({
      report: { notices: [] },
      htmlUrl: "/api/validation/runs/r1/report.html",
    });
  });
});
