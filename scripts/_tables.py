"""One reader, one writer and one scratch location for the `data/v3` tables the
generator scripts in this directory share.

Since 8-Sep-2026 `data/v3` is Parquet ONLY — see `docs/features/v3-table-dtypes.md`
and `docs/features/data-manifest.md`. The thirteen dimensions that were still
CSV (`dim_sku`, `dim_store`, `targets`, `business_targets`, …) were converted in
place by `artifacts/data-service/scripts/csv_to_parquet.py`, and nothing in the
data service parses a CSV any more: `v3._V3Cache` calls `pd.read_parquet`
unconditionally, `engine.relation()` hands DuckDB a `read_parquet(...)` for every
one of them, and `manifest.data_files` only sees `.parquet`.

The generators still have to read and write those tables, so they go through
here instead of naming a suffix:

    from _tables import read_table, write_table

    sku = read_table(out, "dim_sku")            # <out>/dim_sku.parquet
    write_table(out, "dim_sku", sku)            # ALWAYS Parquet

`read_table` falls back to `<name>.csv` when only that exists, so an `--out`
scratch directory (or a checkout) produced before the conversion still loads.
`write_table` deliberately has no such fallback: a generator run must never put
a CSV back into the served directory, which is exactly how the five unread
files deleted on 8-Sep got there.

Two notes on dtypes, because this changes them:

* A CSV round trip is lossy — every value became text and `pd.read_csv` guessed
  a dtype back. Parquet keeps what the generator built, so a nullable `Int64`
  stays `Int64` instead of arriving back as `float64`. That is the better
  behaviour, but it means a FULL regeneration can legitimately publish a
  different dtype than the committed file has. Check the diff after one, and
  follow `docs/features/v3-table-dtypes.md` for whether a repeated string
  column should be `category` before it goes to disk.
* Nothing here casts anything. Each generator's own logic is unchanged; this
  module only decides the file name and the format.

`intermediates(out)` is the third thing: where a generator hands a file to a
later script without publishing it. `_planted_outages.csv` (gen_facts.py ->
fix_inventory.py) and forecast_model.py's `_series_taxonomy.csv` /
`_forecast_accuracy.csv` diagnostics were written straight into `data/v3` until
8-Sep-2026, where the manifest published them as tables and nothing ever read
them as tables. They are not data-plane tables, so they no longer live in the
data plane.
"""
from __future__ import annotations

from pathlib import Path

import pandas as pd

# Files handed from one generator to another, never served. Ignored by
# `manifest.data_files` (which only scans files directly under the data dir)
# and by git (see .gitignore).
INTERMEDIATE_DIR = "_intermediate"


def table_path(out: "Path | str", name: str) -> Path:
    """`<out>/<name>.parquet` — where `write_table` puts it, always."""
    return Path(out) / f"{name}.parquet"


def read_table(out: "Path | str", name: str) -> pd.DataFrame:
    """`<out>/<name>.parquet`, or `<out>/<name>.csv` when only that exists.

    The CSV fallback is for a scratch `--out` directory or a working tree from
    before the 8-Sep conversion. It is a fallback, not a format: nothing writes
    one back.
    """
    out = Path(out)
    parquet = out / f"{name}.parquet"
    if parquet.exists():
        return pd.read_parquet(parquet)
    csv = out / f"{name}.csv"
    if csv.exists():
        return pd.read_csv(csv)
    raise FileNotFoundError(f"no {name}.parquet (or legacy {name}.csv) in {out}")


def write_table(out: "Path | str", name: str, df: pd.DataFrame) -> Path:
    """Publish `df` as `<out>/<name>.parquet`. Never writes CSV.

    Run `artifacts/data-service/scripts/build_manifest.py` (or `build_derived.py`)
    afterwards — the suite fails on a manifest that does not describe the files.
    """
    path = table_path(out, name)
    df.to_parquet(path, index=False)
    return path


def intermediates(out: "Path | str") -> Path:
    """`<out>/_intermediate/`, created — the scratch directory a generator hands
    a file to a later script through. Not served, not committed, not in the
    manifest."""
    path = Path(out) / INTERMEDIATE_DIR
    path.mkdir(parents=True, exist_ok=True)
    return path
