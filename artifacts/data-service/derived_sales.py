"""The Sales aggregates, as ONE definition executed in DuckDB.

`agg_trading_day`, `agg_trading_hour`, `agg_trading_period` and
`agg_store_league_day` used to be built by `scripts/gen_aggregates.py` from an
intermediate `sales_line` frame that was never published — it exists nowhere on
disk or in git. So the four tables could not be rebuilt, and they had silently
gone stale: `scripts/fix_margins.py` rewrote discount and COGS on
`sales_sku_day` and ended with "then re-run gen_aggregates.py", which never
happened. Store-day gross sales and units still reconciled, but network
discount read Rs 8.7 Cr against the SKU fact's Rs 69 Cr, and net sales
Rs 379 Cr against Rs 319 Cr — a 15% split that Ask Munim could fall either side
of depending on which table a question resolved to.

This module removes the second truth. Every one of the four is now derived from
published tables by the SQL in `semantic/`:

    sales_sku_day    money and units per store-day (the post-margin-fix truth)
    footfall         bills per hour for the eleven physical stores
    fact_order_line  distinct online order ids -> `web` bills and web hour shape
    forecast_sku_day the demand model, rolled up per store-day
    dim_store        the current store dimension (league table only)

Two things follow. (1) The aggregates can be REBUILT — `scripts/build_derived.py`
publishes them and `tests/test_derived_sales.py` proves a fresh run reproduces
the committed Parquet byte for byte. (2) The same callables take a date window,
so the live unsettled tail of the architecture doc's SS4c split is a call with
`start=` rather than a second implementation.

DuckDB, not pandas, and not gated on METRIC_ENGINE
--------------------------------------------------
`engine.run_sql` runs on the process-wide in-memory DuckDB connection.
`METRIC_ENGINE` governs which engine the *metric executor* uses for a
`simple`/`ratio` spec; it says nothing about how a table is BUILT. These
statements are always SQL — there is no pandas twin to fall back to, which is
the entire point. A deployment without the `duckdb` wheel cannot publish and
cannot serve these four as derived fallbacks; it serves the published Parquet,
exactly as it does today.

Runtime reads are unchanged
---------------------------
`v3.get_table("agg_trading_day")` still reads `data/v3/agg_trading_day.parquet`.
The builders are registered in `v3._DERIVED` only as the fallback for a runtime
whose file is missing (and, for `agg_trading_hour`, they are how the file was
produced in the first place). Deriving on every request would decode
`sales_sku_day` (546K rows) per call; publishing keeps that cost at publish
time, which is where the architecture doc puts it.
"""

from __future__ import annotations

import functools
import os
from datetime import date as Date, timedelta
from pathlib import Path

import pandas as pd

import semantic_sql

# `engine` is imported inside the functions, not here: v3.py imports THIS
# module at the end of its own body to register the four builders, and engine
# imports v3 — a top-level `import engine` would break the one import order
# that starts at `derived_sales` (v3 would find this module half-built and
# `register` missing). semantic_sql keeps `import v3` local for the same reason.

# How far back the source scan must reach beyond the first emitted day so the
# weekday baseline has its trailing four same-weekday values: 4 * 7 = 28.
BASELINE_LOOKBACK_DAYS = 28

# The weekday baseline since the level change (founder, 6-Oct-2026). For each
# member of agg_trading_day — (grain_level, store_id) — the last day of each
# located level change is a floor; a day's baseline is drawn only from days at
# its own level, between the floors (see semantic/agg_trading_day.sql). The floors live in this
# DuckDB table while the statement runs; `level_floors` builds them from the
# member's own daily net sales with change_points.detect — the one detector the
# anomaly gate's regime (anomaly_gate.locate_regime) and RCA's locate step use,
# so "normal" means the same thing on the board tile and in the answer.
LEVEL_FLOORS_TABLE = "derived_level_floors"

# The widest possible window, for a full publish.
_MIN_DAY = Date(1900, 1, 1)
_MAX_DAY = Date(9999, 12, 31)

# Table -> the columns whose pandas dtype must survive the DuckDB round trip as
# a plain string rather than object, so the published Parquet keeps the schema
# every consumer already reads.
_STRING_COLUMNS = {
    "agg_trading_day": ("store_id", "grain_level"),
    "agg_trading_hour": ("store_id", "grain_level"),
    "agg_trading_period": ("period", "store_id", "grain_level"),
    "agg_store_league_day": ("store_id", "grain_level", "store_name", "zone",
                             "store_format", "catchment"),
}

# The tables each statement reads. Also what `v3._DERIVED` is registered with,
# so a derived frame is rebuilt exactly when one of its sources was reloaded.
SOURCES = {
    "agg_trading_day": ("sales_sku_day", "footfall", "fact_order_line", "forecast_sku_day"),
    "agg_trading_hour": ("sales_sku_day", "footfall", "fact_order_line", "forecast_sku_day"),
    "agg_trading_period": ("sales_sku_day", "footfall", "fact_order_line", "forecast_sku_day"),
    "agg_store_league_day": ("sales_sku_day", "footfall", "fact_order_line", "forecast_sku_day",
                             "dim_store"),
}

TABLES = tuple(SOURCES)


def statement(table: str) -> str:
    """The SQL for one aggregate: the shared store-day CTE chain spliced in and
    every table placeholder resolved to a scan. Values are NOT substituted —
    the three date bounds travel as `?` bindings (see `semantic/README.md`)."""
    return semantic_sql.statement(table)


def _bounds(start, end) -> "tuple[str, str, str]":
    """(scan_lo, scan_hi, out_lo) as ISO strings. `start` is the first day to
    EMIT; the scan reaches BASELINE_LOOKBACK_DAYS further back so the weekday
    baseline of the first emitted day is the same value a full rebuild gives."""
    out_lo = _MIN_DAY if start is None else _as_date(start)
    scan_hi = _MAX_DAY if end is None else _as_date(end)
    scan_lo = _MIN_DAY if start is None else out_lo - timedelta(days=BASELINE_LOOKBACK_DAYS)
    return scan_lo.isoformat(), scan_hi.isoformat(), out_lo.isoformat()


def _as_date(value) -> Date:
    if isinstance(value, Date):
        return value
    return Date.fromisoformat(str(value)[:10])


def _normalise(table: str, df: pd.DataFrame) -> pd.DataFrame:
    """DuckDB's frame -> the dtypes the published Parquet has always carried:
    `date` as datetime.date (date32 on disk, which is what every reader and
    `manifest._parquet_entry`'s row-group statistics expect), and the label
    columns as strings rather than object."""
    if "date" in df.columns:
        df["date"] = pd.to_datetime(df["date"]).dt.date
    for col in _STRING_COLUMNS.get(table, ()):
        if col in df.columns:
            df[col] = df[col].astype("str")
    if "baseline_since" in df.columns:
        # a date where there is one, a null where there is none (never "NaT" as text)
        since = pd.to_datetime(df["baseline_since"])
        df["baseline_since"] = since.dt.date.where(since.notna(), None)
    if "baseline_basis" in df.columns:
        df["baseline_basis"] = df["baseline_basis"].astype("string")
    return df


def _empty_floors() -> pd.DataFrame:
    return pd.DataFrame({
        "grain_level": pd.Series(dtype="string"),
        "store_id": pd.Series(dtype="string"),
        "floor_date": pd.Series(dtype="datetime64[ns]"),
    })


def level_floors(trading_day: pd.DataFrame) -> pd.DataFrame:
    """(grain_level, store_id, floor_date), one row per located level change of
    every member of an agg_trading_day frame: the floor is the change's last day
    (the first day at the settled new level), read from the member's daily net
    sales. Members with none are absent. Pure; `change_points.detect` decides."""
    import change_points  # noqa: PLC0415 — same directory, no import-order hazard

    rows = []
    if trading_day.empty:
        return _empty_floors()
    for (grain, store), member in trading_day.groupby(["grain_level", "store_id"], sort=True):
        m = member.sort_values("date", kind="stable")
        days = [str(d)[:10] for d in m["date"]]
        vals = [float(v) if v is not None and v == v else 0.0 for v in m["net_sales_inr"]]
        for shift in change_points.detect(days, vals).get("shifts") or []:
            rows.append({"grain_level": str(grain), "store_id": str(store), "floor_date": pd.Timestamp(shift["end"])})
    if not rows:
        return _empty_floors()
    out = pd.DataFrame(rows)
    out["grain_level"] = out["grain_level"].astype("string")
    out["store_id"] = out["store_id"].astype("string")
    return out


def _build_trading_day(start, end) -> pd.DataFrame:
    """agg_trading_day in two passes of the ONE statement: the whole history
    with no floors, to locate each member's level changes; then the asked
    window with the floors in place. A universe with no located change gets
    exactly the first pass (the same numbers as before the floors existed)."""
    import engine  # noqa: PLC0415 — see the module header on import order

    sql = statement("agg_trading_day")
    scan_lo, scan_hi, out_lo = _bounds(start, end)
    engine.create_table_from_frame(LEVEL_FLOORS_TABLE, _empty_floors())
    try:
        whole = engine.run_sql(sql, [_MIN_DAY.isoformat(), scan_hi, _MIN_DAY.isoformat()])
        floors = level_floors(whole)
        if floors.empty and start is None and end is None:
            return _normalise("agg_trading_day", whole)
        engine.create_table_from_frame(LEVEL_FLOORS_TABLE, floors)
        df = engine.run_sql(sql, [scan_lo, scan_hi, out_lo])
    finally:
        engine.drop_table(LEVEL_FLOORS_TABLE)
    return _normalise("agg_trading_day", df)


def build(table: str, start=None, end=None) -> pd.DataFrame:
    """One aggregate as a pandas frame.

    `start`/`end` bound the days EMITTED (ISO string or date). Both None
    rebuilds the whole history — what `scripts/build_derived.py` does.
    A `start` is the live-tail hook: the architecture doc's unsettled window is
    `build("agg_trading_day", start=today - settling_days)`, the same
    definition, not a second one. `agg_trading_period` is anchored on the last
    day of sales and always spans whatever its eight windows need, so it
    ignores `start`.
    """
    import engine  # noqa: PLC0415 — see the module header on import order

    if table not in SOURCES:
        raise KeyError(f"derived_sales: unknown table {table!r}")
    if table == "agg_trading_day":
        return _build_trading_day(start, end)
    scan_lo, scan_hi, out_lo = _bounds(start, end)
    df = engine.run_sql(statement(table), [scan_lo, scan_hi, out_lo])
    return _normalise(table, df)


def build_all(start=None, end=None) -> "dict[str, pd.DataFrame]":
    return {t: build(t, start=start, end=end) for t in TABLES}


# ── v3._DERIVED registration ─────────────────────────────────────────────────
def register(derived: dict) -> None:
    """Add the four aggregates to `v3._DERIVED` as file-absent fallbacks.

    `v3.get_table` prefers the published Parquet whenever it exists, so this
    only fires on a runtime that has the code but not the file. Kept here (and
    called from v3.py) so v3.py carries one import line rather than four
    builders.
    """
    for table in TABLES:
        derived.setdefault(table, (functools.partial(build, table), SOURCES[table]))


# ── Publishing ───────────────────────────────────────────────────────────────
def write_parquet(df: pd.DataFrame, path: Path) -> None:
    """Atomic publish: write beside the target, then os.replace — the same
    discipline `manifest.write` uses and the bucket layout will use."""
    tmp = path.with_name(f".{path.name}.tmp")
    try:
        df.to_parquet(tmp, index=False)
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise
