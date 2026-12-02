"""agg_inventory_day — DERIVED from inventory_snapshot + dim_sku.

Capital in stock by store × age bucket × perishability at the latest snapshot:
the `v4_inventory_current` semantic table and its `aged_stock_value` metric.
Defined once, in `semantic/agg_inventory_day.sql`; published by
`scripts/build_derived.py` (and by `scripts/gen_aggregates.py`, which calls
this module instead of restating the rollup).

Until 9-Sep-2026 the published file was a frozen generator output from 18-Aug
that no longer summed to the snapshot it summarised (₹22.85 Cr against
₹23.70 Cr) — see docs/features/derived-sales-tables.md.
"""
from __future__ import annotations

import functools

import pandas as pd

import semantic_sql

TABLE = "agg_inventory_day"
SOURCES = ("inventory_snapshot", "dim_sku")

_STRING_COLUMNS = ("store_id", "age_bucket", "grain_level")


def build() -> pd.DataFrame:
    """The rollup as a pandas frame, in the published column order and dtypes."""
    import engine  # noqa: PLC0415 — same import-order rule as derived_sales

    df = engine.run_sql(semantic_sql.statement(TABLE))
    for col in _STRING_COLUMNS:
        df[col] = df[col].astype("str")
    df["is_perishable"] = df["is_perishable"].astype(bool)
    return df


def register(derived: dict) -> None:
    """File-absent fallback in v3._DERIVED, like the Sales aggregates."""
    derived.setdefault(TABLE, (functools.partial(build), SOURCES))
