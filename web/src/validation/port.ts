/**
 * Running gtfs-validator, as a host offers it.
 *
 * The Quality screen reads a report. With a `ValidationPort` it can also ask
 * for one: validate the dataset shown, follow the run, and read what it found.
 * The viewer never knows what runs the validator. The local application runs
 * the jar on this machine; a host such as mobilitydatabase.org runs it on its
 * own backend. Either way the host implements this interface and nothing else.
 *
 * A port speaks for the dataset the viewer shows. A host that shows one
 * dataset per viewer binds the port to it; a source that switches feeds
 * answers for its current one. The viewer asks `status` again whenever a
 * dataset opens.
 */

/** Where a run, or a download it needs, has got to. */
export interface ValidationProgress {
  /**
   * `queued`: waiting for a free runner. `downloading`: fetching what the
   * validator needs, `done` and `total` in bytes. `validating`: the validator
   * is running. `saving`: its outputs are being stored.
   */
  phase: "queued" | "downloading" | "validating" | "saving";
  /** Progress within the phase, when it is known. */
  done?: number;
  /** What `done` counts towards, in the same unit, or 0 when it is not known. */
  total?: number;
  /** What is being worked on, such as a file name. Shown as is. */
  detail?: string;
  /**
   * The host's own words for this moment, shown as is in place of the
   * viewer's: "Validating on Mobility Database servers, about 2 minutes".
   */
  message?: string;
}

/** Whether the dataset shown can be validated, and what is needed first. */
export type ValidationStatus =
  /** It can be validated now. `upgrade`: a newer validator the user may choose to fetch. */
  | { state: "ready"; validatorVersion: string; upgrade?: { version: string; bytes: number } }
  /** It can be once the user agrees to a download; `install` does it. `what` names it: "gtfs-validator 9.0.1 and a Java runtime". */
  | { state: "needs-install"; what: string; bytes: number }
  /** It cannot be validated here, such as a published dataset whose report is fixed. The Quality screen shows the report it has. */
  | { state: "not-available"; reason?: string };

export interface ValidationOptions {
  /** ISO 3166-1 alpha-2 code, for the validator's phone number checks. */
  countryCode?: string;
}

/** One validation of a dataset. */
export interface ValidationRun {
  id: string;
  /** The gtfs-validator version that ran. Reports of different versions are not compared. */
  validatorVersion: string;
  /** What ran it, for the record: `jar`, `api`, or a host's own name. */
  backend: string;
  status: "success" | "error";
  /** ISO 8601. */
  startedAt: string;
  durationMs: number;
  /** Why it failed, in a sentence a reader can act on. With `status: "error"` only. */
  error?: string;
}

export interface ValidationEvents {
  onProgress?(progress: ValidationProgress): void;
  /** Fires when the user cancels, or the viewer goes away. The port stops the work if it can. */
  signal?: AbortSignal;
}

export interface ValidationPort {
  /** Whether the dataset shown can be validated, and what is needed first. */
  status(): Promise<ValidationStatus>;

  /**
   * Validate the dataset shown. Resolves when the run has finished, failed
   * included: a run the validator could not complete resolves with
   * `status: "error"`. Rejects only when the run could not be started or
   * followed, or with an `AbortError` once `signal` fires.
   */
  run(options: ValidationOptions, events?: ValidationEvents): Promise<ValidationRun>;

  /** Earlier runs of the dataset shown, newest first. Without it, the viewer shows only the latest. */
  runs?(): Promise<ValidationRun[]>;

  /** A run's report: the parsed `report.json`, and where its HTML version is, if anywhere. */
  report(runId: string): Promise<{ report: unknown; htmlUrl?: string }>;

  /**
   * Fetch, or upgrade, what the validator needs. Only for a port that can
   * answer `needs-install` or offer an `upgrade`; the viewer calls it only
   * after the user agreed to the download it described.
   */
  install?(events?: ValidationEvents): Promise<void>;
}
