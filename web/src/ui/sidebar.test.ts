import { describe, expect, it } from "vitest";

import { tableInfo } from "../sources/fixtures";
import type { Extension, MissingFile } from "../sources/types";
import {
  describeExtension,
  describeExtensionMatch,
  describeForbidden,
  describeMissing,
  groupFiles,
} from "./sidebar";

const missing = (overrides: Partial<MissingFile> = {}): MissingFile => ({
  name: "stop_times",
  presence: "required",
  condition: null,
  condition_outcome: null,
  ...overrides,
});

/**
 * A missing file used to be indistinguishable from one GTFS never asked for:
 * the tab was absent either way. Naming it is only half of it - the reader also
 * has to know why it is wanted, or there is nothing to act on.
 */
describe("describeMissing", () => {
  it("says plainly that a required file is absent", () => {
    expect(describeMissing(missing())).toBe("Required. This feed does not have it.");
  });

  it("gives the condition for a conditionally required file", () => {
    const file = missing({
      name: "calendar_dates",
      presence: "conditional",
      condition: "Required if calendar.txt is omitted.",
      condition_outcome: { holds: true, evidence: "calendar is absent" },
    });
    expect(describeMissing(file)).toBe(
      "Required if calendar.txt is omitted. Required here: calendar is absent.",
    );
  });

  it("states the condition alone when nothing settled it", () => {
    // Nothing in the viewer can tell whether pathways describe elevators, so
    // levels.txt carries its sentence and no verdict.
    const file = missing({
      name: "levels",
      presence: "conditional",
      condition: "Required when describing pathways with elevators.",
    });
    expect(describeMissing(file)).toBe("Required when describing pathways with elevators.");
  });

  it("does not go blank when a conditional file has no stated condition", () => {
    expect(describeMissing(missing({ presence: "conditional" }))).toBe("Conditionally required.");
  });
});

/**
 * The other direction: present, and not wanted. Kept apart from a missing file
 * because a forbidden file whose condition holds means the opposite of a
 * required one whose condition holds.
 */
describe("describeForbidden", () => {
  it("names the condition and what makes it apply here", () => {
    const table = tableInfo({
      name: "networks",
      forbidden: {
        condition: "Forbidden if network_id exists in routes.txt.",
        outcome: { holds: true, evidence: "routes.network_id is present" },
      },
    });
    expect(describeForbidden(table)).toBe(
      "Forbidden if network_id exists in routes.txt. Forbidden here: routes.network_id is present.",
    );
  });

  it("says nothing about an ordinary table", () => {
    // Empty rather than a sentence, so the caller can use it as the test of
    // whether there is anything to say at all.
    expect(describeForbidden(tableInfo({ name: "routes" }))).toBe("");
  });
});


const extension = (overrides: Partial<Extension> = {}): Extension => ({
  id: "tods",
  title: "Transit Operational Data Standard",
  short_name: "TODS",
  owner: "MobilityData",
  version: "2.1.0",
  published: "2025-04-16",
  reliability: "governed_standard",
  documentation: "https://tods-transit.org/spec/",
  description: null,
  tables: ["run_events"],
  ...overrides,
});

/**
 * A file's name does not say who defined it, so the sidebar does: GTFS's files,
 * then each extension's under its own heading, then the files nobody known
 * defines.
 */
describe("groupFiles", () => {
  const gtfs = tableInfo({ name: "stops" });
  const events = tableInfo({
    name: "run_events",
    extensions: [{ id: "tods", unknown_columns: [] }],
    applied_extension: "tods",
  });
  const unknown = tableInfo({ name: "contracts", extensions: [], applied_extension: null });

  it("files each table under its best match", () => {
    const groups = groupFiles([gtfs, events, unknown], [extension()]);
    expect(groups.map((group) => [group.kind, group.tables.map((t) => t.name)])).toEqual([
      ["gtfs", ["stops"]],
      ["extension", ["run_events"]],
      ["other", ["contracts"]],
    ]);
  });

  it("keeps a plain GTFS feed in one group, which the sidebar draws without headings", () => {
    expect(groupFiles([gtfs], [])).toEqual([{ kind: "gtfs", tables: [gtfs] }]);
  });

  it("files a non-GTFS file as other when the source detects no extensions", () => {
    const fromOlderSource = tableInfo({ name: "run_events" });
    expect(groupFiles([gtfs, fromOlderSource], []).at(-1)).toEqual({ kind: "other", tables: [fromOlderSource] });
  });

  it("files a GTFS-named file under the extension that claimed it", () => {
    const riders = tableInfo({
      name: "rider_categories",
      extensions: [{ id: "tods", unknown_columns: [] }],
      applied_extension: "tods",
    });
    expect(groupFiles([riders], [extension()])[1]).toEqual({ kind: "extension", extension: extension(), tables: [riders] });
  });
});

describe("describeExtensionMatch", () => {
  const html = extension({ id: "gtfs-to-html", short_name: "GTFS-to-HTML" });

  it("says nothing for a single full match", () => {
    const events = tableInfo({ extensions: [{ id: "tods", unknown_columns: [] }], applied_extension: "tods" });
    expect(describeExtensionMatch(events, [extension()])).toBe("");
  });

  it("names the columns the extension does not define", () => {
    const withDepot = tableInfo({
      extensions: [{ id: "tods", unknown_columns: ["depot"] }],
      applied_extension: "tods",
    });
    expect(describeExtensionMatch(withDepot, [extension()])).toBe(
      "Columns TODS does not define: depot.",
    );
  });

  it("says when two extensions match equally well", () => {
    const tied = tableInfo({
      extensions: [
        { id: "tods", unknown_columns: [] },
        { id: "gtfs-to-html", unknown_columns: [] },
      ],
      applied_extension: null,
    });
    expect(describeExtensionMatch(tied, [extension(), html])).toBe(
      "Matches TODS and GTFS-to-HTML equally well, so its columns are not described.",
    );
  });

  it("names the other extensions a file also matches", () => {
    const likely = tableInfo({
      extensions: [
        { id: "tods", unknown_columns: [] },
        { id: "gtfs-to-html", unknown_columns: ["x"] },
      ],
      applied_extension: "tods",
    });
    expect(describeExtensionMatch(likely, [extension(), html])).toBe("Also matches GTFS-to-HTML.");
  });
});

describe("describeExtension", () => {
  it("says who publishes it, which version, and what kind of reference it is", () => {
    expect(describeExtension(extension())).toBe(
      "Transit Operational Data Standard (MobilityData, 2.1.0). A standard with a governance process.",
    );
  });
});
