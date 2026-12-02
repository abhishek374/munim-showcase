"""One-off: convert the thirteen remaining data/v3 CSVs to Parquet, in place.

    python scripts/csv_to_parquet.py            # convert (writes .parquet)
    python scripts/csv_to_parquet.py --dry-run  # load, verify, write nothing
    python scripts/csv_to_parquet.py --check    # post-conversion: all Parquet?
    python scripts/csv_to_parquet.py --dir <path>

Run once, on 8-Sep-2026, on `feat/v3-one-format`; checked in as the record of
HOW the files were made, because the answer has to be "from exactly the frame
the service already had". Kept runnable so a scratch `--out` directory
generated from the old CSV generators can be converted the same way.

## The contract this has to preserve

`engine.relation()`'s docstring says it, and it is the whole risk of the
conversion: **the pandas frame IS the contract**. `pd.read_csv` decides that
dim_store's `store_id` is a string and `is_current` is bool; it decides that
dim_drop's `occasion_sk`, which has nulls, is float64 and dim_store's `sqft` is
float64 while dim_sku's `unit_cost` is int64. `_V3Cache` then normalises
`date`/`snapshot_date`/`sent_date` to sliced ISO strings (`v3.normalise_dates`).
Every board number, every metric answer and every golden body was computed from
THAT frame — through pandas for the small readers, and through a DuckDB table
materialised from it for SQL.

So this script never re-types anything. It builds each table the way the
loader does — `pd.read_csv`, then `v3.normalise_dates`, which is the same
function `_V3Cache.get` calls and is named for exactly this reason — writes
that frame, and then refuses to finish unless three things hold:

1. `pd.read_parquet(<out>)` equals the loaded frame — values, column order and
   dtypes, exactly (`assert_frame_equal(check_dtype=True, check_exact=True)`).
2. `v3.normalise_dates()` is a NO-OP on the frame read back, i.e. what
   `_V3Cache` will hand callers tomorrow is what it handed them yesterday.
3. DuckDB DESCRIBEs the new `read_parquet(...)` relation exactly as it
   DESCRIBEd the materialised frame — same columns, same order, same types.
   This is what lets `engine.relation()` read these tables directly instead of
   copying the pandas frame in: measured, per table, not assumed. If a table
   ever fails here, do not "fix" the dtype — keep the copy path for it and say
   why.

There is deliberately no dtype policy in this script. `docs/features/v3-table-dtypes.md`
says a low-cardinality string column should be `category` before it goes to
disk; none of these thirteen frames HAS a category column today (`pd.read_csv`
does not produce one), so introducing it here would change what DuckDB and
every pandas reader see, which is exactly what this conversion must not do.
The place to make that call is the generator, on the next regeneration.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_SERVICE = _HERE.parent
sys.path.insert(0, str(_SERVICE))

# The thirteen. Every other data/v3 table was already Parquet; the five files
# nothing read (`_forecast_accuracy`, `_planted_outages`, `_series_taxonomy`,
# `dim_channel`, `dim_attribute`) were deleted rather than converted.
TABLES = [
    "bridge_drop_sku",
    "business_targets",
    "dim_campaign",
    "dim_drop",
    "dim_occasion",
    "dim_sku",
    "dim_store",
    "dim_vendor",
    "inventory_targets",
    "sku_attribute",
    "sku_channel_availability",
    "sku_cohort",
    "targets",
]


def _describe(sql_from: str) -> list[tuple[str, str]]:
    import engine

    desc = engine.run_sql(f"DESCRIBE SELECT * FROM {sql_from}")
    return list(zip(desc["column_name"], desc["column_type"]))


def _describe_frame(frame) -> list[tuple[str, str]]:
    """The DuckDB schema of a table materialised from `frame` — the same
    register-then-CREATE-TABLE `engine.registered_view` does, spelled out here
    rather than called, because this script has to work while the loader is
    mid-conversion (the CSV branch of `_V3Cache` is what it is removing)."""
    import engine

    con = engine.connection()
    con.register("_csv2pq_src", frame)
    try:
        con.execute('CREATE OR REPLACE TABLE "_csv2pq" AS SELECT * FROM "_csv2pq_src"')
    finally:
        con.unregister("_csv2pq_src")
    return _describe('"_csv2pq"')


def convert(data_dir: Path, dry_run: bool = False) -> int:
    import pandas as pd

    import v3

    problems: list[str] = []
    converted = 0
    for table in TABLES:
        csv = data_dir / f"{table}.csv"
        parquet = data_dir / f"{table}.parquet"
        if not csv.exists():
            print(f"  {table:26s} no CSV — {'already converted' if parquet.exists() else 'MISSING'}")
            if not parquet.exists():
                problems.append(f"{table}: neither {csv.name} nor {parquet.name} exists")
            continue

        # The frame the service has today, spelled out: pd.read_csv's own
        # dtype decisions, then _V3Cache's date normalisation — which is
        # `v3.normalise_dates`, the same function the loader calls, so this is
        # the loader's frame and not a re-implementation of it.
        frame = v3.normalise_dates(pd.read_csv(csv))

        dtypes = ", ".join(f"{c}:{d}" for c, d in frame.dtypes.items())
        print(f"  {table:26s} {len(frame):>7,d} rows  {dtypes}")
        if dry_run:
            continue

        # What DuckDB sees today: a table materialised from that frame.
        before = _describe_frame(frame)

        frame.to_parquet(parquet, index=False)
        converted += 1

        # (1) values, column order and dtypes survive the round trip
        back = pd.read_parquet(parquet)
        try:
            pd.testing.assert_frame_equal(frame, back, check_dtype=True, check_exact=True)
        except AssertionError as e:
            problems.append(f"{table}: parquet round trip differs — {e}")
            continue
        # (2) the loader's normalisation is a no-op on the file we just wrote
        try:
            pd.testing.assert_frame_equal(back, v3.normalise_dates(back.copy()),
                                          check_dtype=True, check_exact=True)
        except AssertionError as e:
            problems.append(f"{table}: normalise_dates is not a no-op on the parquet — {e}")
            continue
        # (3) DuckDB DESCRIBEs the direct read exactly as the copied frame
        after = _describe(f"read_parquet('{parquet.as_posix()}')")
        if before != after:
            moved = [f"{c}: {t} -> {dict(after).get(c, '<gone>')}"
                     for c, t in before if dict(after).get(c) != t]
            problems.append(f"{table}: DuckDB types moved — {'; '.join(moved) or f'{before} != {after}'}")

    if problems:
        print("\nFAILED:")
        for p in problems:
            print("  " + p)
        return 1
    if dry_run:
        print("\ndry run: nothing written")
        return 0
    print(f"\n{converted} table(s) converted. Delete the CSVs (`git rm data/v3/*.csv`), "
          f"then rebuild the manifest (scripts/build_manifest.py).")
    return 0


def check(data_dir: Path) -> int:
    """Post-conversion guard: every one of the thirteen is a Parquet file the
    loader resolves, and no CSV is left anywhere in the directory."""
    import v3

    problems = []
    for table in TABLES:
        path = v3.table_path(table)
        if path is None or not path.exists():
            problems.append(f"{table}: no file")
        elif path.suffix != ".parquet":
            problems.append(f"{table}: resolves to {path.name}, not Parquet")
        else:
            print(f"  {table:26s} {len(v3.get_table(table)):>7,d} rows  {path.name}")
    strays = sorted(p.name for p in data_dir.glob("*.csv"))
    if strays:
        problems.append("CSV files left under the data dir: " + ", ".join(strays))
    for p in problems:
        print("FAIL: " + p)
    return 1 if problems else 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", type=Path, help="data directory (default: data/v3 or $DATA_V3_DIR)")
    ap.add_argument("--dry-run", action="store_true", help="load and report, write nothing")
    ap.add_argument("--check", action="store_true", help="verify the conversion is complete")
    args = ap.parse_args()

    if args.dir:
        os.environ["DATA_V3_DIR"] = str(args.dir.resolve())
    import v3  # noqa: PLC0415 — after DATA_V3_DIR is set
    data_dir: Path = v3.V3_DIR
    if not data_dir.exists():
        print(f"no such directory: {data_dir}", file=sys.stderr)
        return 2
    print(f"{data_dir}\n")
    return check(data_dir) if args.check else convert(data_dir, dry_run=args.dry_run)


if __name__ == "__main__":
    sys.exit(main())
