"""Turns structured filters built by the UI (column + operator + value) into a
parameterized SQL WHERE clause. Values are always bound as parameters; column
names are only ever taken from a table's already-introspected column list
(the caller must check membership before calling this), so identifiers are
never built from arbitrary user input.
"""

from __future__ import annotations

from gtfs_garage_core.lines import LINE_COLUMN

OPERATORS = {"eq", "ne", "contains", "is_empty", "is_not_empty", "in"}

# Operators that make sense on a line number, which is an integer and never empty.
LINE_OPERATORS = {"eq", "ne", "in"}


def _line_values(value) -> list[int] | None:
    """The line numbers a filter value names, or None if any is not a number."""
    parts = [part.strip() for part in str(value or "").split(",") if part.strip()]
    # isdecimal, not isdigit: "²" is a digit that int() refuses.
    if not parts or not all(part.isdecimal() for part in parts):
        return None
    return [int(part) for part in parts]


def build_where(known_columns: set[str], filters: list[dict]) -> tuple[str, list]:
    clauses: list[str] = []
    params: list = []

    for f in filters:
        column = f.get("column")
        op = f.get("op")
        value = f.get("value")

        if column not in known_columns or op not in OPERATORS:
            continue

        col = f'"{column}"'

        # The line is an integer the caller asked for by number, so it is
        # compared as one: '10' must not sort or match like text. A value that
        # is not a number selects nothing rather than erroring.
        if column == LINE_COLUMN:
            numbers = _line_values(value)
            if op not in LINE_OPERATORS or numbers is None:
                clauses.append("FALSE")
                continue
            if op == "ne":
                clauses.append(f"{col} != ?")
                params.append(numbers[0])
            else:
                clauses.append(f"{col} IN ({', '.join(['?'] * len(numbers))})")
                params.extend(numbers)
            continue

        # An empty CSV field loads as NULL, so "= (empty)" has to mean "is empty"
        # or picking the "(empty)" entry out of a value picklist matches nothing.
        if op == "eq" and value in (None, ""):
            op = "is_empty"
        elif op == "ne" and value in (None, ""):
            op = "is_not_empty"

        if op == "eq":
            clauses.append(f"{col} = ?")
            params.append(value)
        elif op == "ne":
            clauses.append(f"{col} != ?")
            params.append(value)
        elif op == "contains":
            clauses.append(f"{col} ILIKE ?")
            params.append(f"%{value}%")
        elif op == "is_empty":
            clauses.append(f"({col} IS NULL OR {col} = '')")
        elif op == "is_not_empty":
            clauses.append(f"({col} IS NOT NULL AND {col} != '')")
        elif op == "in":
            values = [v.strip() for v in str(value).split(",") if v.strip() != ""]
            if not values:
                continue
            placeholders = ", ".join(["?"] * len(values))
            clauses.append(f"{col} IN ({placeholders})")
            params.extend(values)

    if not clauses:
        return "", []
    return "WHERE " + " AND ".join(clauses), params
