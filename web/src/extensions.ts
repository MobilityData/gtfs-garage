/**
 * Which extension each of a feed's non-GTFS files comes from.
 *
 * The same rules as `core/extensions.py`, on the same document, for a source
 * that has no server to ask: a file is matched on its name and its columns, the
 * candidates are ranked by how few of the file's columns they leave unexplained,
 * and an extension describes the file only when it is the single best match.
 * The two implementations must change together.
 */

import document from "../../core/src/gtfs_garage_core/data/extensions.json";
import { schemaTables, type Described, type Field } from "./schema";
import type { Extension, TableExtension } from "./sources/types";
import { LINE_COLUMN } from "./sources/types";

interface ExtensionTable {
  description?: string;
  documentation?: string;
  supplements?: string;
  signature: string[];
  needsCompanion?: string[];
  fields: Record<string, Field>;
}

interface ExtensionEntry {
  title: string;
  shortName: string;
  owner?: string | null;
  version?: string | null;
  published?: string | null;
  reliability: Extension["reliability"];
  documentation?: string | null;
  description?: string;
  tables: Record<string, ExtensionTable>;
}

export const EXTENSIONS = document.extensions as unknown as Record<string, ExtensionEntry>;

/** One file's candidates, best first, and the one that describes it. */
export interface Detected {
  extensions: TableExtension[];
  applied: string | null;
}

const GTFS_REQUIRED: Record<string, string[]> = Object.fromEntries(
  Object.entries(schemaTables).map(([table, entry]) => [
    table,
    Object.entries(entry.fields)
      .filter(([, field]) => field.required === "always")
      .map(([column]) => column),
  ]),
);

function isGtfsFile(table: string, columns: string[]): boolean {
  const required = GTFS_REQUIRED[table];
  return required !== undefined && required.every((column) => columns.includes(column));
}

interface Candidate extends TableExtension {
  known: number;
}

function rank(candidate: Candidate): [number, number] {
  return [candidate.unknown_columns.length, -candidate.known];
}

function sameRank(a: Candidate, b: Candidate): boolean {
  const [x, y] = [rank(a), rank(b)];
  return x[0] === y[0] && x[1] === y[1];
}

/** Code-point order, as Python's `sorted`: the two must list candidates alike. */
const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * For each non-GTFS file, the extensions it may be from and the one applied.
 * Mirrors `core/extensions.py:detect`.
 */
export function detectExtensions(tables: Record<string, string[]>): Record<string, Detected> {
  const detected: Record<string, Detected> = {};
  for (const table of Object.keys(tables).sort(byCodePoint)) {
    const columns = tables[table].filter((column) => column !== LINE_COLUMN);
    if (isGtfsFile(table, columns)) continue;

    const candidates: Candidate[] = [];
    for (const id of Object.keys(EXTENSIONS).sort(byCodePoint)) {
      const defined = EXTENSIONS[id].tables[table];
      if (!defined || !defined.signature.every((column) => columns.includes(column))) continue;
      const companions = defined.needsCompanion;
      if (companions && !companions.some((companion) => companion in tables)) continue;
      candidates.push({
        id,
        unknown_columns: columns.filter((column) => !(column in defined.fields)),
        known: columns.filter((column) => column in defined.fields).length,
      });
    }
    candidates.sort((a, b) => {
      const [x, y] = [rank(a), rank(b)];
      return x[0] - y[0] || x[1] - y[1] || byCodePoint(a.id, b.id);
    });
    // GTFS's file, with columns missing: a broken GTFS file is still one.
    if (table in schemaTables && !candidates.length) continue;

    const single = candidates.length === 1 || (candidates.length > 1 && !sameRank(candidates[0], candidates[1]));
    detected[table] = {
      extensions: candidates.map(({ id, unknown_columns }) => ({ id, unknown_columns })),
      applied: single ? candidates[0].id : null,
    };
  }
  return detected;
}

/** How each of the feed's files is described. Mirrors `effective_fields`. */
export function describedFiles(tables: Record<string, string[]>, detected: Record<string, Detected>): Described {
  const described: Described = {};
  for (const table of Object.keys(tables)) {
    const applied = detected[table]?.applied;
    if (applied) described[table] = EXTENSIONS[applied].tables[table].fields;
    else if (table in schemaTables) described[table] = schemaTables[table].fields;
  }
  return described;
}

/** Every extension some file may be from, with those files. Mirrors `found_extensions`. */
export function foundExtensions(detected: Record<string, Detected>): Extension[] {
  const files: Record<string, string[]> = {};
  for (const [table, found] of Object.entries(detected)) {
    for (const candidate of found.extensions) (files[candidate.id] ??= []).push(table);
  }
  return Object.keys(files)
    .sort(byCodePoint)
    .map((id) => {
      const extension = EXTENSIONS[id];
      return {
        id,
        title: extension.title,
        short_name: extension.shortName,
        owner: extension.owner ?? null,
        version: extension.version ?? null,
        published: extension.published ?? null,
        reliability: extension.reliability,
        documentation: extension.documentation ?? null,
        description: extension.description || null,
        tables: files[id].sort(byCodePoint),
      };
    });
}
