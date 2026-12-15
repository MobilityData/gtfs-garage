/**
 * What the viewer tab hands the Tour Studio when it opens it.
 *
 * A loaded report is kept per tab (`store.ts` keeps it in `sessionStorage`),
 * so the studio, in a tab of its own, cannot see the one the reader loaded.
 * "Edit tour" leaves it here, with the feed it is for, and the studio reads it
 * on start to offer "this feed's report" beside the demos. Kept rather than
 * taken, so reloading the studio still has it; the next "Edit tour" replaces it.
 */

import { parseReport, type ValidationReport } from "./report";

const KEY = "gtfs-garage:studio-hand-over";

export interface HandOver {
  /** The feed the report is for, as the viewer's toolbar names it. */
  feed: string;
  /** The report's file name. */
  name: string;
  /** The report, as JSON text, or null when the tab had none loaded. */
  report: string | null;
}

export function handOver(given: HandOver): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(given));
  } catch {
    // Storage blocked or full: the studio offers the demos alone.
  }
}

export function takeHandOver(): HandOver | null {
  try {
    const text = localStorage.getItem(KEY);
    const given = text ? (JSON.parse(text) as HandOver) : null;
    return given?.report ? given : null;
  } catch {
    return null;
  }
}

const parsed = new WeakMap<HandOver, ValidationReport | null>();

/** The handed-over report, read once. */
export function parseHandedOver(given: HandOver): ValidationReport | null {
  if (!parsed.has(given)) {
    try {
      parsed.set(given, given.report ? parseReport(given.report) : null);
    } catch {
      parsed.set(given, null);
    }
  }
  return parsed.get(given) ?? null;
}

const RETURN_KEY = "gtfs-garage:studio-return";

/**
 * Note the viewer's address before the studio opens, so "Close studio" can go
 * back to it when the studio replaced the viewer rather than opening a tab.
 * Per tab, so another window's viewer never decides where this one returns.
 */
function rememberStudioReturn(): void {
  try {
    sessionStorage.setItem(RETURN_KEY, window.location.pathname + window.location.search + window.location.hash);
  } catch {
    // Storage blocked: closing the studio goes to the viewer's start.
  }
}

/** Where "Close studio" goes: the viewer it was opened from, else the viewer's start. */
export function studioReturn(): string {
  let back: string | null = null;
  try {
    back = sessionStorage.getItem(RETURN_KEY);
  } catch {
    back = null;
  }
  // Only a path on this server, and never the studio itself.
  if (!back || !back.startsWith("/") || back.startsWith("//") || /^\/studio(\/|\?|#|$)/.test(back)) return "/";
  return back;
}

/** Open the studio at `path` the host's way, or in a tab of its own. */
export function openStudioAt(path: string, open?: (path: string) => void): void {
  rememberStudioReturn();
  if (open) open(path);
  else window.open(path, "gtfs-garage-studio");
}
