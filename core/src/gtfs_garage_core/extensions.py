"""Which extension each of a feed's non-GTFS files comes from.

A file is not GTFS when GTFS has no file of that name, or when it has one, this
file lacks the columns GTFS requires of it, and an extension's file of that name
matches instead - Trillium's rider_categories.txt predates GTFS's own and shares
only its name. A GTFS file missing columns that no extension claims is a broken
GTFS file, and stays GTFS's.

File names are not owned by anyone: directions.txt, timetables.txt and
vehicles.txt each mean different things in different feeds. So a file is matched
on its name and its columns together, against every extension that defines a
file of that name, and the answer can be one extension, several, or none. The
schema facts of an extension - types, links, codes - are used only when one
match is better than the rest; otherwise the file is shown with its candidates
and as plain text, as any unknown file is.

The definitions live in data/extensions.json, generated from
schema/extensions/*.yaml. The viewer's Parquet source runs the same rules on the
same document (web/src/extensions.ts), so the two must change together.
"""

from __future__ import annotations

import json
from importlib import resources
from typing import Any

from gtfs_garage_core.lines import LINE_COLUMN
from gtfs_garage_core.schema import SCHEMA_PACKAGE, TABLES

EXTENSIONS_FILENAME = "extensions.json"


def load_extensions() -> dict[str, Any]:
    source = resources.files(SCHEMA_PACKAGE).joinpath(EXTENSIONS_FILENAME)
    return json.loads(source.read_text(encoding="utf-8"))


_document = load_extensions()

# extension id -> what the extension is and where it is documented, plus its files.
EXTENSIONS: dict[str, dict[str, Any]] = _document["extensions"]

# Columns GTFS requires of each of its files, which a file must have to be GTFS's.
_GTFS_REQUIRED: dict[str, set[str]] = {
    table: {column for column, field in fields.items() if field.get("required") == "always"}
    for table, fields in TABLES.items()
}


def is_gtfs_file(table: str, columns: list[str]) -> bool:
    """Whether GTFS defines this file and it has the columns GTFS requires."""
    if table not in TABLES:
        return False
    return _GTFS_REQUIRED[table] <= set(columns)


def _rank(candidate: dict[str, Any]) -> tuple[int, int]:
    # Fewer columns the extension does not know, then more that it does.
    return (len(candidate["unknown_columns"]), -candidate["known"])


def detect(tables: dict[str, list[str]]) -> dict[str, dict[str, Any]]:
    """For each non-GTFS file, the extensions it may be from and the one applied.

    `tables` is every file the feed has, with its columns. The result has an
    entry only for files that are not GTFS's: `extensions` lists the candidates,
    best first, each with the columns it does not define, and `applied` names
    the one whose facts describe the file, or is None when none matched or two
    matched equally well.
    """
    detected: dict[str, dict[str, Any]] = {}
    for table in sorted(tables):
        columns = [column for column in tables[table] if column != LINE_COLUMN]
        if is_gtfs_file(table, columns):
            continue
        present = set(columns)

        candidates = []
        for extension_id in sorted(EXTENSIONS):
            defined = EXTENSIONS[extension_id]["tables"].get(table)
            if defined is None or not set(defined["signature"]) <= present:
                continue
            companions = defined.get("needsCompanion")
            if companions and not any(companion in tables for companion in companions):
                continue
            fields = defined["fields"]
            candidates.append(
                {
                    "id": extension_id,
                    "unknown_columns": [column for column in columns if column not in fields],
                    "known": sum(1 for column in columns if column in fields),
                }
            )
        candidates.sort(key=lambda candidate: (_rank(candidate), candidate["id"]))
        if table in TABLES and not candidates:
            # GTFS's file, with columns missing: a broken GTFS file is still one.
            continue

        applied = None
        if candidates and (len(candidates) == 1 or _rank(candidates[0]) != _rank(candidates[1])):
            applied = candidates[0]["id"]
        detected[table] = {
            "extensions": [{"id": c["id"], "unknown_columns": c["unknown_columns"]} for c in candidates],
            "applied": applied,
        }
    return detected


def extension_fields(extension_id: str, table: str) -> dict[str, dict[str, Any]]:
    """An extension's fields for one of its files, or an empty record."""
    return EXTENSIONS.get(extension_id, {}).get("tables", {}).get(table, {}).get("fields", {})


def effective_fields(tables: dict[str, list[str]], detected: dict[str, dict[str, Any]]) -> dict[str, dict]:
    """The field facts that describe each of this feed's files.

    GTFS's for GTFS's files, the applied extension's for an extension's, and
    GTFS's for a file named like a GTFS file that no extension claimed - what
    it was given before extensions were known. A file with neither is absent.
    """
    fields: dict[str, dict] = {}
    for table in tables:
        found = detected.get(table)
        if found and found["applied"]:
            fields[table] = extension_fields(found["applied"], table)
        elif table in TABLES:
            fields[table] = TABLES[table]
    return fields


def describe(extension_id: str, tables: list[str]) -> dict[str, Any]:
    """What an extension is, for a reader deciding how far to trust its files."""
    extension = EXTENSIONS[extension_id]
    return {
        "id": extension_id,
        "title": extension["title"],
        "short_name": extension["shortName"],
        "owner": extension.get("owner"),
        "version": extension.get("version"),
        "published": extension.get("published"),
        "reliability": extension["reliability"],
        "documentation": extension.get("documentation"),
        "description": extension.get("description") or None,
        "tables": sorted(tables),
    }


def found_extensions(detected: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    """Every extension some file of this feed may be from, with those files."""
    files: dict[str, list[str]] = {}
    for table, found in detected.items():
        for candidate in found["extensions"]:
            files.setdefault(candidate["id"], []).append(table)
    return [describe(extension_id, files[extension_id]) for extension_id in sorted(files)]
