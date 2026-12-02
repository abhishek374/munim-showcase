"""Loader for the checked-in SQL in `semantic/` — the executable half of the
semantic layer (architecture doc SS5.3, "Transformation").

One job: turn a `semantic/<name>.sql` file into a statement DuckDB can run, by
resolving its `{table}` placeholders to a scan of that v3 table's file and
splicing the shared `store_day` CTE chain in where a statement asks for it.

Placeholders are TABLE NAMES ONLY. Values never travel through here — they are
`?` bindings on `engine.run_sql`, which is what keeps a metric filter or a date
bound from becoming an injection. A placeholder resolves through
`v3.table_path`, so the file-resolution rules (`_FILES`, then
`<table>.parquet` by convention, and Phase 1's partitioned layout after that)
stay in one place.

`v3` is imported inside the functions: `v3.py` imports `derived_sales` at the
end of its own body to register its builders, and a top-level `import v3` in
this chain would break the import order that starts at `derived_sales`.
"""

from __future__ import annotations

import functools
from pathlib import Path

SEMANTIC_DIR = Path(__file__).resolve().parent / "semantic"

# Spliced into any statement that opens `WITH {store_day},`.
SHARED_CTE = "store_day"


def source(table: str) -> str:
    """`read_parquet('...')` for a v3 table.

    There is no `read_csv_auto` branch since 8-Sep-2026: data/v3 is Parquet
    only (`scripts/csv_to_parquet.py`), and the branch was a second, silently
    different set of dtype decisions for `{dim_store}` — the one CSV table
    these statements resolve.

    Windows paths go in as forward slashes — DuckDB accepts them everywhere and
    a backslash inside a single-quoted SQL string is a portability trap (the
    same rule `engine.parquet_source` keeps).
    """
    import v3  # noqa: PLC0415 — see the module header on import order

    files = v3.table_files(table)
    if not files and table in v3.SQL_VIEWS:
        # A SQL-defined derived table with no published file (order_facts):
        # its own statement, as a subquery.
        return "(" + v3.SQL_VIEWS[table][0]() + ")"
    if not files:
        raise FileNotFoundError(f"semantic_sql: no file for v3 table {table!r}")
    for path in files:
        if path.suffix != ".parquet":
            raise ValueError(f"semantic_sql: {path.name} is not Parquet — data/v3 is Parquet only")
    quoted = ["'" + p.as_posix().replace("'", "''") + "'" for p in files]
    # One file → 'path'; a partitioned table (sales_line/, 9-Sep-2026) → a list.
    return f"read_parquet({quoted[0] if len(quoted) == 1 else '[' + ', '.join(quoted) + ']'})"


@functools.lru_cache(maxsize=None)
def text(name: str) -> str:
    """The raw SQL file, placeholders unresolved."""
    return (SEMANTIC_DIR / f"{name}.sql").read_text(encoding="utf-8")


def statement(name: str, ensure: "dict[str, dict[str, str]] | None" = None,
              optional: "dict[str, dict[str, str]] | None" = None) -> str:
    """`semantic/<name>.sql` with the shared CTE spliced in and every table
    placeholder resolved. Paths are re-resolved on every call so a republished
    file (or a moved DATA_V3_DIR) is picked up without a restart.

    `ensure` ({table: {column: duckdb type}}) names OPTIONAL source columns —
    ones a brand's exporter writes but the legacy universe does not (Shopify
    discount codes and UTM on `fact_order_line`, product titles on `dim_sku`).
    A placeholder for such a table whose files lack a column resolves to the
    scan plus `CAST(NULL AS <type>) AS <column>`, so one statement serves both
    and an absent source reads as unknown (NULL), never as a guessed value.
    Types are fixed strings from the builder, never user input.

    `optional` ({table: {column: duckdb type}}) names OPTIONAL source TABLES —
    ones only a brand's exporter writes (fact_order, the Shopify order grain).
    A placeholder for such a table that has no file resolves to an EMPTY
    relation with those typed columns, so a LEFT JOIN onto it reads NULL
    (unknown) in the legacy universe instead of failing."""
    sql = text(name)
    if "{" + SHARED_CTE + "}" in sql:
        sql = sql.replace("{" + SHARED_CTE + "}", text(SHARED_CTE).strip())
    return _resolve(sql, ensure or {}, optional or {})


def _missing_columns(table: str, wanted: "dict[str, str]") -> "dict[str, str]":
    """The `wanted` columns the table's Parquet files do not carry (read from
    the first file's footer only, no data)."""
    import pyarrow.parquet as pq  # noqa: PLC0415
    import v3  # noqa: PLC0415 — see the module header on import order

    files = v3.table_files(table)
    have = set(pq.read_schema(files[0]).names) if files else set()
    return {c: t for c, t in wanted.items() if c not in have}


def _empty_relation(columns: "dict[str, str]") -> str:
    """A typed, row-less relation: the stand-in for an optional table with no file."""
    cols = ", ".join(f"CAST(NULL AS {t}) AS {c}" for c, t in columns.items())
    return f"(SELECT {cols} WHERE false)"


def _has_source(table: str) -> bool:
    import v3  # noqa: PLC0415 — see the module header on import order

    return bool(v3.table_files(table)) or table in v3.SQL_VIEWS


def _resolve(sql: str, ensure: "dict[str, dict[str, str]] | None" = None,
             optional: "dict[str, dict[str, str]] | None" = None) -> str:
    ensure = ensure or {}
    optional = optional or {}
    resolved: dict[str, str] = {}
    out: list[str] = []
    i = 0
    while True:
        start = sql.find("{", i)
        if start < 0:
            out.append(sql[i:])
            return "".join(out)
        end = sql.find("}", start)
        if end < 0:
            out.append(sql[i:])
            return "".join(out)
        out.append(sql[i:start])
        table = sql[start + 1:end]
        if table not in resolved and table in optional and not _has_source(table):
            resolved[table] = _empty_relation(optional[table])
        if table not in resolved:
            src = source(table)
            missing = _missing_columns(table, ensure[table]) if table in ensure else {}
            if missing:
                extra = ", ".join(f"CAST(NULL AS {t}) AS {c}" for c, t in missing.items())
                src = f"(SELECT *, {extra} FROM {src})"
            resolved[table] = src
        out.append(resolved[table])
        i = end + 1
