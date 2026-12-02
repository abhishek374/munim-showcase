"""Generate the api-server's `column-values.generated.ts`: the OBSERVED distinct
values of every low-cardinality string column in the data/v3 universe.

    python artifacts/data-service/scripts/gen_column_values_ts.py            # write
    python artifacts/data-service/scripts/gen_column_values_ts.py --check    # exit 1 if stale
    python artifacts/data-service/scripts/gen_column_values_ts.py --dir <path> --max-distinct 100

Why build-time and not a runtime probe: the same three candidates were built
and A/B'd live (9-Sep). Probing each column's distinct values at cold start
cost 74-98s of latency for answers identical to this file's, so only the
build-time form ships — there is no mode switch, and nothing here is consulted
at request time.

Same convention as gen_business_targets_ts.py: a Python script on the side of
the fence that owns readers of data/v3 writes a `.generated.ts` companion that
the TypeScript semantic layer imports. Run it after any generator, alongside
build_manifest.py; `pnpm --filter @workspace/api-server run check` fails when
it is stale.

What it probes: EVERY table v3 knows — each `<table>.parquet` file, each
partitioned `<table>/` directory, and each derived/SQL-view table registered in
v3.py — and, per table, every string column whose distinct-value count is
below `--max-distinct`. It has no knowledge of schema.ts: the TypeScript side
(features/ask/column-values.ts) joins on `<real table>.<column>` and only
attaches values to columns schema.ts types as plain `string`. Probing
everything rather than a curated list is deliberate: a column nobody has
declared yet is still there the day someone does, and the generator never needs
editing when schema.ts grows.

Staleness marker: the file records the DATE it was generated and the data/v3
manifest version it was generated FROM, so a prompt built from it can be dated
honestly and `--check` can compare against the real data.

Values are sorted, null/empty dropped, and a column whose every value parses
as an ISO date is skipped (a VARCHAR date column is a date, not a category —
schema.ts types those `date` and the TS side would ignore them anyway; this
just keeps the file small).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import date
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_SERVICE = _HERE.parent
_REPO = _SERVICE.parents[1]
sys.path.insert(0, str(_SERVICE))

OUT_PATH = (_REPO / "artifacts" / "api-server" / "src" / "features" / "ask"
            / "semantic-layer" / "column-values.generated.ts")

_ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

HEADER = """/**
 * GENERATED FILE — do not hand-edit. Source: every string column in data/v3
 * with fewer than {max_distinct} distinct values (files, partitions and v3.py
 * derived tables alike). Regenerate: pnpm --filter @workspace/api-server run gen:column-values
 * `pnpm check` fails while this file disagrees with the real data.
 *
 * Keyed by "<real table>.<column>". Consumed only by
 * features/ask/column-values.ts, which attaches these to schema.ts ColumnDefs
 * typed "string". Nothing here is a declared contract — it is what the data
 * CONTAINED on the date below, which is exactly why it may be matched more
 * forgivingly than a hand-typed `enumValues` list (see column-values.ts).
 */

/** ISO date the values were read from the data — the staleness marker. */
export const COLUMN_VALUES_AS_OF = {as_of};
/** data/v3/manifest.json version the values were read from. */
export const COLUMN_VALUES_MANIFEST_VERSION = {manifest_version};
/** A column with this many or more distinct values is not listed. */
export const COLUMN_VALUES_MAX_DISTINCT = {max_distinct};

export const COLUMN_VALUES: Record<string, string[]> = """


def _string_columns_parquet(con, files: "list[Path]") -> "list[str]":
    src = ", ".join(f"'{p.as_posix()}'" for p in files)
    rows = con.execute(f"DESCRIBE SELECT * FROM read_parquet([{src}])").fetchall()
    return [name for name, typ, *_ in rows if typ.upper() in ("VARCHAR", "STRING", "TEXT")]


def _distinct_parquet(con, files: "list[Path]", column: str, max_distinct: int) -> "list[str] | None":
    src = ", ".join(f"'{p.as_posix()}'" for p in files)
    n = con.execute(f'SELECT COUNT(DISTINCT "{column}") FROM read_parquet([{src}])').fetchone()[0]
    if n >= max_distinct:
        return None
    rows = con.execute(
        f'SELECT DISTINCT "{column}" FROM read_parquet([{src}]) WHERE "{column}" IS NOT NULL ORDER BY 1'
    ).fetchall()
    return [str(r[0]) for r in rows if str(r[0]).strip() != ""]


def _distinct_frame(frame, column: str, max_distinct: int) -> "list[str] | None":
    s = frame[column].dropna()
    s = s[s.astype(str).str.strip() != ""]
    if s.nunique() >= max_distinct:
        return None
    return sorted(str(v) for v in s.unique())


def collect(data_dir: Path, max_distinct: int) -> "dict[str, list[str]]":
    import duckdb  # the metric engine's own dependency (requirements.txt)
    import v3

    con = duckdb.connect()
    out: dict[str, list[str]] = {}

    def keep(table: str, column: str, values: "list[str] | None") -> None:
        if not values:
            return
        if all(_ISO_DATE.match(v) for v in values):
            return
        out[f"{table}.{column}"] = values

    # 1. Files and partitioned directories — read in SQL, never decoded to pandas.
    seen: set[str] = set()
    for p in sorted(data_dir.glob("*.parquet")):
        table = p.stem
        seen.add(table)
        for column in _string_columns_parquet(con, [p]):
            keep(table, column, _distinct_parquet(con, [p], column, max_distinct))
    for d in sorted(x for x in data_dir.iterdir() if x.is_dir() and x.name[0] not in "_."):
        parts = sorted(d.glob("*.parquet"))
        if not parts:
            continue
        seen.add(d.name)
        for column in _string_columns_parquet(con, parts):
            keep(d.name, column, _distinct_parquet(con, parts, column, max_distinct))

    # 2. Derived tables and SQL views v3.py builds at runtime (sales_category_day,
    #    drop_sellthrough, sku_weekly_sales, agg_customer_week, campaign_send…) —
    #    these have no file, so the executor's own reader is the only source.
    for table in sorted(set(v3._DERIVED) | set(v3.SQL_VIEWS)):
        if table in seen:
            continue  # a published file wins, same rule as v3.get_table
        try:
            frame = v3.get_table(table)
        except Exception as exc:  # a derived table that cannot build here is skipped, loudly
            print(f"  skip {table}: {exc}", file=sys.stderr)
            continue
        for column in frame.columns:
            if frame[column].dtype != object:
                continue
            keep(table, column, _distinct_frame(frame, column, max_distinct))
    return out


def render(data_dir: Path, max_distinct: int, as_of: str) -> str:
    import manifest as _manifest

    values = collect(data_dir, max_distinct)
    current = _manifest.load(data_dir)
    manifest_version = current["version"] if current else ""
    header = HEADER.format(
        max_distinct=max_distinct,
        as_of=json.dumps(as_of),
        manifest_version=json.dumps(manifest_version),
    )
    # ensure_ascii=False: real values carry "&" and, one day, accents — a
    # \\uXXXX escape would be a whole-file diff and an unreadable prompt.
    body = json.dumps(dict(sorted(values.items())), indent=2, ensure_ascii=False)
    return f"{header}{body};\n"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", type=Path, help="data directory (default: data/v3 or $DATA_V3_DIR)")
    ap.add_argument("--max-distinct", type=int, default=100, help="list a column only below this many distinct values")
    ap.add_argument("--as-of", default=date.today().isoformat(), help="override the valuesAsOf date (tests)")
    ap.add_argument("--check", action="store_true", help="exit 1 if the committed file is not what this would write")
    args = ap.parse_args()
    data_dir = args.dir.resolve() if args.dir else Path(os.getenv("DATA_V3_DIR", str(_REPO / "data" / "v3")))
    os.environ["DATA_V3_DIR"] = str(data_dir)

    text = render(data_dir, args.max_distinct, args.as_of)
    if args.check:
        current = OUT_PATH.read_text(encoding="utf-8") if OUT_PATH.exists() else None
        # The as-of date and the manifest version both move without the VALUES
        # moving (a regenerated-but-identical dataset, a re-run on another
        # day). Only a change to the actual value lists is staleness worth
        # failing a build for; compare everything else.
        def strip(s: str) -> str:
            s = re.sub(r'COLUMN_VALUES_AS_OF = "[^"]*"', "", s)
            return re.sub(r'COLUMN_VALUES_MANIFEST_VERSION = "[^"]*"', "", s)

        if current is not None and strip(current) == strip(text):
            n = text.count('": [')
            print(f"OK — column-values.generated.ts matches data/v3 ({n} column value lists).")
            return 0
        if current is None:
            print(f"MISSING: {OUT_PATH} does not exist — run gen:column-values", file=sys.stderr)
        else:
            print(
                f"STALE: {OUT_PATH.relative_to(_REPO).as_posix()} no longer matches data/v3 "
                f"— run: pnpm --filter @workspace/api-server run gen:column-values",
                file=sys.stderr,
            )
        return 1
    OUT_PATH.write_text(text, encoding="utf-8", newline="\n")
    n = text.count('": [')
    print(f"Wrote {n} column value lists to {OUT_PATH.relative_to(_REPO).as_posix()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
