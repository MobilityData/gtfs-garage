import type { Dom } from "../dom";
import { schemaTables } from "../schema";
import type { AppState } from "../state";
import type { Extension, MissingFile, TableInfo } from "../sources/types";
import { listedScreens } from "./screens";

/**
 * Why a file the feed lacks is wanted.
 *
 * A required file needs no explanation. A conditionally required one does: the
 * condition, and what makes it apply to this feed, because "calendar.txt is
 * missing" is not actionable while "required unless calendar_dates.txt defines
 * every service date - calendar_dates is absent" is.
 */
export function describeMissing(file: MissingFile): string {
  if (file.presence !== "conditional") return "Required. This feed does not have it.";
  const condition = file.condition ?? "Conditionally required.";
  const because = file.condition_outcome ? ` Required here: ${file.condition_outcome.evidence}.` : "";
  return `${condition}${because}`;
}

/**
 * Why GTFS says this feed should not have this file.
 *
 * The other direction from `describeMissing`. Empty for the ordinary case, so
 * a caller can use the result as the test of whether to say anything.
 */
export function describeForbidden(table: TableInfo): string {
  const forbidden = table.forbidden;
  if (!forbidden) return "";
  return `${forbidden.condition} Forbidden here: ${forbidden.outcome.evidence}.`;
}

/** What kind of reference an extension's documentation is, in words. */
export const RELIABILITY_LABELS: Record<Extension["reliability"], string> = {
  governed_standard: "A standard with a governance process",
  government_spec: "A government specification",
  tool_documentation: "A tool's own documentation",
  vendor_reference: "A vendor's reference page",
};

/** One heading's worth of the feed's files. */
export type FileGroup =
  | { kind: "gtfs"; tables: TableInfo[] }
  | { kind: "extension"; extension: Extension; tables: TableInfo[] }
  | { kind: "other"; tables: TableInfo[] };

/**
 * The feed's files by who defines them: GTFS, each extension, and the rest.
 *
 * A file goes under its best match. A file that also matches another extension
 * stays in one place, and says so on its row, so a reader sees both the
 * likeliest answer and that it is not the only one. A source that does not
 * detect extensions reports none, and its files are GTFS's or "other" by name.
 */
export function groupFiles(tables: TableInfo[], extensions: Extension[]): FileGroup[] {
  const gtfs: TableInfo[] = [];
  const other: TableInfo[] = [];
  const byExtension = new Map<string, TableInfo[]>(extensions.map((extension) => [extension.id, []]));

  for (const table of tables) {
    const best = table.extensions?.[0]?.id;
    const group = best === undefined ? undefined : byExtension.get(best);
    if (group) group.push(table);
    else if (table.name in schemaTables && !table.extensions?.length) gtfs.push(table);
    else other.push(table);
  }

  const groups: FileGroup[] = [{ kind: "gtfs", tables: gtfs }];
  for (const extension of extensions) {
    const files = byExtension.get(extension.id) ?? [];
    if (files.length) groups.push({ kind: "extension", extension, tables: files });
  }
  if (other.length) groups.push({ kind: "other", tables: other });
  return groups;
}

/**
 * What a file's row says about the extension it is filed under.
 *
 * Empty for a file that matches one extension with every column accounted
 * for, which is the ordinary case.
 */
export function describeExtensionMatch(table: TableInfo, extensions: Extension[]): string {
  const candidates = table.extensions ?? [];
  if (!candidates.length) return "";
  const name = (id: string) => extensions.find((extension) => extension.id === id)?.short_name ?? id;
  const parts: string[] = [];
  const [best, ...others] = candidates;
  if (table.applied_extension === null && others.length) {
    parts.push(`Matches ${candidates.map((c) => name(c.id)).join(" and ")} equally well, so its columns are not described.`);
  } else if (others.length) {
    parts.push(`Also matches ${others.map((c) => name(c.id)).join(", ")}.`);
  }
  if (best.unknown_columns.length) {
    parts.push(`Columns ${name(best.id)} does not define: ${best.unknown_columns.join(", ")}.`);
  }
  return parts.join(" ");
}

/** The tooltip on an extension's heading: what it is and how far to trust it. */
export function describeExtension(extension: Extension): string {
  const edition = [extension.owner, extension.version].filter(Boolean).join(", ");
  return [
    edition ? `${extension.title} (${edition}).` : `${extension.title}.`,
    extension.description ?? "",
    `${RELIABILITY_LABELS[extension.reliability]}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

function heading(text: string, title: string, documentation?: string | null): HTMLElement {
  const row = document.createElement("div");
  row.className = "table-group";
  row.dataset.el = "table-group";
  row.title = title;
  const name = document.createElement("span");
  name.textContent = text;
  row.appendChild(name);
  if (documentation) {
    const link = document.createElement("a");
    link.href = documentation;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "spec";
    link.title = `Where ${text} is documented`;
    row.appendChild(link);
  }
  return row;
}

/**
 * The feed's files with row counts, any it is missing, and - above them - the
 * screens this source can answer.
 *
 * A screen with no label is left out: it is a detail view opened from another
 * screen, and a sidebar entry for "a route" with no route in mind would mean
 * nothing.
 */
export function renderSidebar(
  dom: Dom,
  state: AppState,
  onSelect: (table: string) => void,
  onScreen?: (screen: string) => void,
): void {
  const sidebar = dom.el("sidebar");
  sidebar.innerHTML = "";

  // One mode's entries, never both: Explore and Files answer different
  // questions, and a list holding both made a row ambiguous.
  const listed = onScreen ? listedScreens(state.screens) : [];
  if (state.mode === "explore" && listed.length) {
    for (const screen of listed) {
      const row = document.createElement("div");
      row.className = "table-tab explore-tab" + (state.view.screen === screen.id ? " active" : "");
      if (screen.title) row.title = screen.title;
      row.dataset.el = "explore-tab";
      row.textContent = screen.label as string;
      row.addEventListener("click", () => onScreen?.(screen.id));
      sidebar.appendChild(row);
    }
    return;
  }

  const fileRow = (table: TableInfo) => {
    const row = document.createElement("div");
    const current = !state.view.screen && table.name === state.view.table;
    row.className = "table-tab" + (current ? " active" : "");

    const name = document.createElement("span");
    name.textContent = table.name;
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = table.row_count.toLocaleString();

    const match = describeExtensionMatch(table, state.extensions);
    if (match) {
      row.title = match;
      // More than one extension could have written this file.
      if ((table.extensions?.length ?? 0) > 1) name.classList.add("ambiguous");
    }

    // Still clickable: the rows are there and worth reading. The marker says
    // GTFS did not want the file, not that it cannot be opened.
    const why = describeForbidden(table);
    if (why) {
      row.classList.add("forbidden");
      row.title = why;
      count.textContent = "forbidden";
    }

    row.append(name, count);
    row.addEventListener("click", () => onSelect(table.name));
    sidebar.appendChild(row);
  };

  const groups = groupFiles(state.tables, state.extensions);
  // A feed of GTFS files alone gets no headings, as before extensions existed.
  const headed = groups.length > 1;
  for (const group of groups) {
    if (group.kind === "gtfs") {
      if (headed) sidebar.appendChild(heading("GTFS", "Files GTFS defines."));
      group.tables.forEach(fileRow);
      // After the files the feed has, because they are the ones a reader came
      // to browse. Not clickable: there is nothing behind them to open.
      appendMissing(sidebar, state.missing);
    } else if (group.kind === "extension") {
      const { extension } = group;
      sidebar.appendChild(heading(extension.short_name, describeExtension(extension), extension.documentation));
      group.tables.forEach(fileRow);
    } else {
      sidebar.appendChild(heading("Other files", "Not in GTFS, and not matching a known extension."));
      group.tables.forEach(fileRow);
    }
  }
}

function appendMissing(sidebar: HTMLElement, missing: MissingFile[]): void {
  for (const file of missing) {
    const row = document.createElement("div");
    row.className = "table-tab missing";
    row.title = describeMissing(file);
    row.dataset.el = "missing-file";

    const name = document.createElement("span");
    name.textContent = file.name;
    const mark = document.createElement("span");
    mark.className = "count";
    mark.textContent = "missing";

    row.append(name, mark);
    sidebar.appendChild(row);
  }
}
