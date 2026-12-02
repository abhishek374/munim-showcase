"""Per-table comparison between two `data/v3`-shaped directories.

Used by `regenerate_universe.py` to check a scratch regeneration against the
committed `data/v3` before anything is published. Three checks per table,
cheapest first:

    1. sha256 of the file (or, for a partitioned table, of each part) —
       catches a bit-identical rebuild immediately, no DuckDB needed.
    2. row count and schema (column names + declared types), via
       `DESCRIBE`/`COUNT(*)` over `read_parquet`.
    3. content: `SELECT * FROM a EXCEPT ALL SELECT * FROM b` (and the mirror)
       — a multiset diff, so a reordered rebuild still reads as identical.
       When the schemas differ (e.g. DATE vs VARCHAR on the same calendar
       dates) every column is cast to VARCHAR first, so "same content,
       different declared type" is reported as exactly that rather than as a
       content difference.

Row order is deliberately ignored (EXCEPT ALL is multiset, not sequence)
because none of these tables are read positionally.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from pathlib import Path

import duckdb


def table_files(root: Path, name: str) -> list[Path]:
    """Every Parquet file backing `name` under `root` — one for a plain
    `<name>.parquet`, several (sorted) for a partitioned `<name>/*.parquet`."""
    single = root / f"{name}.parquet"
    if single.exists():
        return [single]
    partdir = root / name
    if partdir.is_dir():
        return sorted(partdir.glob("*.parquet"))
    return []


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _glob_literal(files: list[Path]) -> str:
    """A DuckDB `read_parquet([...])` list literal for an explicit file list —
    never a glob pattern, so a stray extra file under a partition dir can't
    silently join the scan."""
    items = ", ".join("'" + str(f).replace("'", "''").replace("\\", "/") + "'" for f in files)
    return f"read_parquet([{items}])"


@dataclass
class TableComparison:
    name: str
    present_scratch: bool
    present_committed: bool
    rows_scratch: "int | None" = None
    rows_committed: "int | None" = None
    schema_scratch: "list[tuple[str, str]] | None" = None
    schema_committed: "list[tuple[str, str]] | None" = None
    sha_match: "bool | None" = None
    schema_match: "bool | None" = None
    row_count_match: "bool | None" = None
    content_match: "bool | None" = None
    content_match_as_text: "bool | None" = None  # after CAST(... AS VARCHAR)
    only_in_scratch: int = 0
    only_in_committed: int = 0
    sample_diff: "list | None" = None
    error: "str | None" = None

    @property
    def status(self) -> str:
        if not self.present_scratch or not self.present_committed:
            return "missing"
        if self.error:
            return "error"
        if self.sha_match:
            return "identical (bytes)"
        if self.row_count_match and self.schema_match and self.content_match:
            return "identical (content, different bytes)"
        if self.row_count_match and self.content_match_as_text:
            return "same content, different schema"
        return "DIFFERS"


def compare_table(scratch: Path, committed: Path, name: str) -> TableComparison:
    a_files = table_files(scratch, name)
    b_files = table_files(committed, name)
    tc = TableComparison(name=name, present_scratch=bool(a_files), present_committed=bool(b_files))
    if not a_files or not b_files:
        return tc

    # 1. sha256 — for a partitioned table, compare the sorted list of
    # (filename, hash) pairs, so a repartitioning would show up too.
    a_hashes = [(f.name, _sha256(f)) for f in a_files]
    b_hashes = [(f.name, _sha256(f)) for f in b_files]
    tc.sha_match = a_hashes == b_hashes
    if tc.sha_match:
        con = duckdb.connect()
        tc.rows_scratch = tc.rows_committed = con.sql(f"SELECT count(*) FROM {_glob_literal(a_files)}").fetchone()[0]
        schema = con.sql(f"DESCRIBE SELECT * FROM {_glob_literal(a_files)}").fetchall()
        tc.schema_scratch = tc.schema_committed = [(r[0], r[1]) for r in schema]
        tc.schema_match = tc.row_count_match = tc.content_match = True
        return tc

    con = duckdb.connect()
    try:
        a_rel, b_rel = _glob_literal(a_files), _glob_literal(b_files)
        tc.rows_scratch = con.sql(f"SELECT count(*) FROM {a_rel}").fetchone()[0]
        tc.rows_committed = con.sql(f"SELECT count(*) FROM {b_rel}").fetchone()[0]
        tc.row_count_match = tc.rows_scratch == tc.rows_committed

        a_schema = con.sql(f"DESCRIBE SELECT * FROM {a_rel}").fetchall()
        b_schema = con.sql(f"DESCRIBE SELECT * FROM {b_rel}").fetchall()
        tc.schema_scratch = [(r[0], r[1]) for r in a_schema]
        tc.schema_committed = [(r[0], r[1]) for r in b_schema]
        tc.schema_match = tc.schema_scratch == tc.schema_committed

        a_cols = [r[0] for r in a_schema]
        b_cols = [r[0] for r in b_schema]
        if set(a_cols) != set(b_cols):
            tc.error = f"column sets differ: {sorted(set(a_cols) ^ set(b_cols))}"
            return tc

        if tc.schema_match:
            cols = ", ".join(f'"{c}"' for c in a_cols)
            only_a = con.sql(f"SELECT {cols} FROM {a_rel} EXCEPT ALL SELECT {cols} FROM {b_rel}")
            only_b = con.sql(f"SELECT {cols} FROM {b_rel} EXCEPT ALL SELECT {cols} FROM {a_rel}")
            tc.only_in_scratch = only_a.aggregate("count(*)").fetchone()[0]
            tc.only_in_committed = only_b.aggregate("count(*)").fetchone()[0]
            tc.content_match = tc.only_in_scratch == 0 and tc.only_in_committed == 0
            if not tc.content_match:
                tc.sample_diff = only_a.limit(3).fetchall() or only_b.limit(3).fetchall()

        # Text-cast content compare — proves "same values, different declared
        # type" separately from a genuine content difference. Always run
        # when the typed compare above didn't already prove identity, so a
        # schema mismatch (e.g. DATE vs VARCHAR) still gets a content verdict.
        if not tc.content_match:
            cols_a = ", ".join(f'CAST("{c}" AS VARCHAR) AS "{c}"' for c in a_cols)
            cols_b = ", ".join(f'CAST("{c}" AS VARCHAR) AS "{c}"' for c in b_cols)
            only_a_t = con.sql(f"SELECT {cols_a} FROM {a_rel} EXCEPT ALL SELECT {cols_b} FROM {b_rel}")
            only_b_t = con.sql(f"SELECT {cols_b} FROM {b_rel} EXCEPT ALL SELECT {cols_a} FROM {a_rel}")
            n_a = only_a_t.aggregate("count(*)").fetchone()[0]
            n_b = only_b_t.aggregate("count(*)").fetchone()[0]
            tc.content_match_as_text = n_a == 0 and n_b == 0
            if not tc.content_match_as_text and not tc.sample_diff:
                tc.sample_diff = only_a_t.limit(3).fetchall() or only_b_t.limit(3).fetchall()
    except Exception as e:  # noqa: BLE001 — surfaced in the report, not swallowed
        tc.error = str(e)
    return tc


def compare_all(scratch: Path, committed: Path, names: "list[str] | None" = None) -> "list[TableComparison]":
    """Compare every table named in `names`, or every table present on
    either side when `names` is omitted (plain `*.parquet` files plus
    partitioned directories one level down)."""
    if names is None:
        names = set()
        for root in (scratch, committed):
            if not root.exists():
                continue
            for p in root.iterdir():
                if p.suffix == ".parquet":
                    names.add(p.stem)
                elif p.is_dir() and not p.name.startswith("_") and list(p.glob("*.parquet")):
                    names.add(p.name)
        names = sorted(names)
    return [compare_table(scratch, committed, n) for n in names]


def format_report(results: "list[TableComparison]") -> str:
    lines = []
    width = max((len(r.name) for r in results), default=10)
    for r in results:
        if not r.present_scratch or not r.present_committed:
            side = "scratch only" if r.present_scratch else "committed only"
            lines.append(f"  {r.name.ljust(width)}  MISSING ({side})")
            continue
        detail = f"rows scratch={r.rows_scratch:,} committed={r.rows_committed:,}"
        if r.error:
            detail += f"  ERROR: {r.error}"
        elif not r.row_count_match:
            detail += "  ROW COUNT MISMATCH"
        elif not r.schema_match:
            a = dict(r.schema_scratch); b = dict(r.schema_committed)
            diffs = [f"{c}: {a.get(c)} vs {b.get(c)}" for c in a if a.get(c) != b.get(c)]
            detail += "  schema differs: " + "; ".join(diffs)
        if r.sample_diff:
            detail += f"  e.g. {r.sample_diff[0]}"
        lines.append(f"  {r.name.ljust(width)}  {r.status:<34}  {detail}")
    return "\n".join(lines)
