"""Reads over a loaded feed: what tables it has and how they link, a page of
rows, and the distinct values of a column.

This is where the SQL lives. The web layer passes plain arguments in and gets
plain dictionaries back, so it never holds a database cursor of its own.
"""

from __future__ import annotations

import time
from typing import Any

from gtfs_garage_core.conditions import evaluate
from gtfs_garage_core.extensions import detect, effective_fields
from gtfs_garage_core.feed import GtfsFeed
from gtfs_garage_core.filters import build_where
from gtfs_garage_core.lines import LINE_COLUMN
from gtfs_garage_core.schema import (
    ENUM_LIKE_COLUMNS,
    FILE_PRESENCE,
    value_shape,
)


class UnknownTableError(LookupError):
    """The feed has no table by that name."""


class UnknownColumnError(LookupError):
    """The table has no column by that name."""


def _require_table(feed: GtfsFeed, table: str) -> list[str]:
    columns = feed.tables.get(table)
    if columns is None:
        raise UnknownTableError(table)
    return columns


def table_summaries(feed: GtfsFeed) -> list[dict[str, Any]]:
    """Every table in the feed with its row count and per-column link metadata.

    A link is only offered when its target exists in *this* feed - GTFS files
    are largely optional, so e.g. routes -> fare_rules is a dead end in a feed
    with no fare_rules.txt.

    A file that is not GTFS's carries the extensions it may be from, and is
    described by the one applied, if any: its links, codes and types are that
    extension's, and links into it from GTFS's files are offered the same way.
    """

    def resolves(target_table: str, target_column: str) -> bool:
        return target_column in feed.tables.get(target_table, [])

    # Keyed on the check itself, so the three agency_id columns - which declare
    # the same one - read agency.txt once between them rather than each.
    answered: dict[tuple, tuple[bool, str] | None] = {}

    def outcome(check: dict[str, Any] | None) -> dict[str, Any] | None:
        """Whether a feed-scope condition holds here, or None if unanswerable."""
        if not check:
            return None
        key = tuple(sorted(check.items()))
        if key not in answered:
            answered[key] = evaluate(feed, check)
        result = answered[key]
        return None if result is None else {"holds": result[0], "evidence": result[1]}

    def forbidden(table: str) -> dict[str, Any] | None:
        """Why GTFS says this feed should not have this file, if it says so.

        The other half of `missing_files`. That one answers "absent and needed";
        this one answers "present and not wanted", which is a fact about a table
        the feed has and so travels with it.
        """
        described = FILE_PRESENCE.get(table, {})
        if described.get("presence") != "conditionally_forbidden":
            return None
        answer = outcome(described.get("conditionCheck"))
        if not answer or not answer["holds"]:
            return None
        return {"condition": described["condition"], "outcome": answer}

    detected = detect(feed.tables)
    described_by = effective_fields(feed.tables, detected)

    # table -> its single id column, and (table, column) -> what it points at,
    # over the files this feed has as they are described here.
    primary_columns = {
        table: next((column for column, field in fields.items() if field.get("primaryKey")), None)
        for table, fields in described_by.items()
    }
    references = {
        (table, column): (field["references"]["table"], field["references"]["field"])
        for table, fields in described_by.items()
        for column, field in fields.items()
        if "references" in field
    }

    def related_to(table: str, column: str) -> list[dict[str, str]]:
        return [
            {"table": source, "column": source_column}
            for (source, source_column), target in references.items()
            if target == (table, column)
            and (source, source_column) != (table, column)
            and resolves(source, source_column)
        ]

    summaries = []
    for table, columns in feed.tables.items():
        fields = described_by.get(table, {})
        found = detected.get(table)
        # An extension's codes mark its own columns; GTFS's columns keep the
        # by-name rule they have always had.
        from_extension = bool(found and found["applied"])
        primary_column = primary_columns.get(table)

        column_infos = []
        for column in columns:
            fk_table, fk_column = references.get((table, column), (None, None))
            if fk_table and not resolves(fk_table, fk_column):
                fk_table, fk_column = None, None

            related = related_to(table, column) if column == primary_column else []

            # The schema is already loaded; this is the same lookup as the
            # foreign key above, returning what the interface needs to render a
            # value rather than only to link it.
            described = fields.get(column, {})
            # Stated once per type in the document and flattened onto the column
            # here, as the enum's values are: the UI reads one record per column
            # rather than carrying a second lookup table.
            shape = value_shape(described.get("type"))

            column_infos.append(
                {
                    "name": column,
                    "fk_table": fk_table,
                    "fk_column": fk_column,
                    "enum_like": described.get("type") == "ENUM" if from_extension else column in ENUM_LIKE_COLUMNS,
                    "related": related,
                    "type": described.get("type"),
                    "values": described.get("values"),
                    "required": described.get("required"),
                    "condition": described.get("condition"),
                    "condition_scope": described.get("conditionScope"),
                    "condition_outcome": outcome(described.get("conditionCheck")),
                    "when_empty": described.get("whenEmpty"),
                    "pattern": shape.get("pattern"),
                    "minimum": shape.get("minimum"),
                    "maximum": shape.get("maximum"),
                    "type_description": shape.get("description"),
                }
            )

        # The COUNT(*) is where a CSV is genuinely read - the views themselves
        # are lazy - so this is the timing worth recording per file.
        started = time.perf_counter()
        row_count = feed.row_count(table)
        feed.stats.record_count(table, row_count, (time.perf_counter() - started) * 1000)

        summaries.append(
            {
                "name": table,
                "row_count": row_count,
                "columns": column_infos,
                "forbidden": forbidden(table),
                "lines": numbered.quality if (numbered := feed.lines.get(table)) else None,
                "extensions": found["extensions"] if found else [],
                "applied_extension": found["applied"] if found else None,
            }
        )
    return summaries


def missing_files(feed: GtfsFeed) -> list[dict[str, Any]]:
    """Files this feed does not have and needs.

    Only what is wanted: required outright, or conditionally required with the
    condition holding here. A feed is normally missing twenty optional files,
    and listing those would bury the ones that matter.

    A conditional file whose check cannot run is left out rather than guessed
    at - the same rule the column headers follow, where an answer appears only
    when one was actually computed.
    """
    wanted = []
    for table, described in FILE_PRESENCE.items():
        if table in feed.tables:
            continue

        # Required, or conditionally required. Never conditionally forbidden:
        # its check holding means the feed should not have the file, and
        # reporting that as "missing and needed" would be exactly backwards.
        presence = described.get("presence")
        outcome = None
        if presence == "conditional":
            result = evaluate(feed, described.get("conditionCheck"))
            if result is None or not result[0]:
                continue
            outcome = {"holds": result[0], "evidence": result[1]}
        elif presence != "required":
            continue

        wanted.append(
            {
                "name": table,
                "presence": presence,
                "condition": described.get("condition"),
                "condition_outcome": outcome,
            }
        )
    return sorted(wanted, key=lambda entry: entry["name"])


def query_table(
    feed: GtfsFeed,
    table: str,
    filters: list[dict[str, Any]] | None = None,
    page: int = 1,
    page_size: int = 100,
    lines: bool = False,
) -> dict[str, Any]:
    """One page of rows, with the total matching count for the pager.

    `lines` adds the line of the file each row was read from - the number a
    validator report calls `csvRowNumber` - and a filter on the reserved
    `_line` column selects rows by it. Either reads through the table's line
    source rather than its view, in file order; neither changes the columns.
    """
    columns = _require_table(feed, table)
    filters = filters or []
    line_source = feed.line_source(table)
    by_line = line_source is not None and (lines or any(f.get("column") == LINE_COLUMN for f in filters))

    relation = line_source if by_line else f'"{table}"'
    known = {*columns, LINE_COLUMN} if by_line else set(columns)
    where_sql, params = build_where(known, filters)

    cursor = feed.cursor()
    total = cursor.execute(f"SELECT COUNT(*) FROM {relation} {where_sql}", params).fetchone()[0]

    column_list = ", ".join(f'"{c}"' for c in columns)
    selected = f'{column_list}, "{LINE_COLUMN}"' if by_line else column_list
    order = f'ORDER BY "{LINE_COLUMN}"' if by_line else ""
    offset = (page - 1) * page_size
    rows = cursor.execute(
        f"SELECT {selected} FROM {relation} {where_sql} {order} LIMIT ? OFFSET ?",
        [*params, page_size, offset],
    ).fetchall()

    width = len(columns)
    return {
        "columns": columns,
        "rows": [list(row[:width]) for row in rows],
        "total": total,
        "page": page,
        "page_size": page_size,
        "lines": [int(row[width]) for row in rows] if by_line and lines else None,
    }


def distinct_values(feed: GtfsFeed, table: str, column: str, limit: int = 200) -> list[dict[str, Any]]:
    """Distinct values of a column with their counts, most common first.

    Empty CSV fields load as NULL, so a value of None here means "empty" - the
    filter layer treats `= (empty)` as a null-or-empty test to match.
    """
    columns = _require_table(feed, table)
    if column not in columns:
        raise UnknownColumnError(column)

    rows = (
        feed.cursor()
        .execute(
            f'SELECT "{column}", COUNT(*) FROM "{table}" GROUP BY "{column}" ORDER BY 2 DESC LIMIT ?',
            [limit],
        )
        .fetchall()
    )
    return [{"value": value, "count": count} for value, count in rows]
