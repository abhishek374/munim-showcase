"""
v4 pricing / price-history metric functions.

fact_price_change (scripts/gen_price_history.py) is the per-event audit trail
of every recorded mrp/list_price/unit_cost change — the Databricks retail
reference-model gap products/dim_sku alone couldn't close (dim_sku only ever
carries the CURRENT price). markdown_depth and effective_discount_pct are
plain filtered AVG()s over that table's own baked markdown_depth_pct column
(schema.ts, kind:"simple") and price_change_frequency is a plain
COUNT/COUNT_DISTINCT ratio (kind:"ratio") — none of those need a registry
function; the executor's generic mask->group->aggregate machine already
computes them, from the table's own columns, with no per-metric Python.

days_since_last_price_change is the one metric here: it needs a "latest event
per SKU" reduction plus a date diff against the dataset's own "today", which a
plain aggregation can't express — hence a registry function, same as any other
algorithmic v4 metric (metric_registry.REGISTRY / §4a).
"""
from __future__ import annotations

import pandas as pd

import v3

from metrics.errors import MetricUnsupported, guard_dims, guard_filters

_SUPPORTED = {"sku_id", "price_type", "reason"}


def _apply_filters(df: pd.DataFrame, filters) -> pd.DataFrame:
    """guard_filters has already refused any column outside _SUPPORTED, all of
    which are real columns on fact_price_change — this only applies the op."""
    for f in filters or []:
        col, op, val = f.get("column"), f.get("op"), f.get("value")
        if op == "eq":
            df = df[df[col] == val]
        elif op == "in":
            df = df[df[col].isin(val if isinstance(val, list) else [val])]
        elif op == "gte":
            df = df[df[col] >= val]
        elif op == "lte":
            df = df[df[col] <= val]
        elif op == "gt":
            df = df[df[col] > val]
        elif op == "lt":
            df = df[df[col] < val]
        else:
            raise MetricUnsupported(f"days_since_last_price_change: unsupported filter op {op!r}")
    return df


def days_since_last_price_change(dimension=None, filters=None, date_range=None):
    """Days between the dataset's own 'today' (sales_sku_day's latest tracked
    date — the same anchor every trailing-window calc in this service uses,
    never wall-clock time) and each SKU's most recent recorded
    fact_price_change event. Reduces to ONE row per sku_id first (its latest
    matching event, after filters), THEN averages — so filters=[{column:
    'reason', value:'cost_increase'}] answers "days since the last COST
    increase" per SKU, not "days since any change" diluted by rows of other
    reasons.

    SKUs with no recorded price-change event at all (about a quarter of the
    catalogue, by construction — see gen_price_history.py) are EXCLUDED, never
    zero-filled or treated as infinitely stale: no recorded change is an
    honest gap in the audit trail, not a measured age. No date_range — this
    is a right-now "how stale is this SKU's price" read, not a windowed one.
    """
    dims = guard_dims(dimension, _SUPPORTED, "days_since_last_price_change")
    guard_filters(filters, _SUPPORTED, "days_since_last_price_change")

    ph = _apply_filters(v3.get_table("fact_price_change"), filters)
    if not len(ph):
        return [] if dims else None

    # The "today" this staleness is measured against is the data's own last
    # trading day. Reading it off a 545,772-row decode was the only reason this
    # module touched sales_sku_day at all.
    today = pd.Timestamp(v3._sales_latest_date())
    latest_idx = ph.groupby("sku_id")["changed_at"].idxmax()
    latest = ph.loc[latest_idx].copy()
    latest["days_since"] = (today - pd.to_datetime(latest["changed_at"])).dt.days.astype(float)

    if dims:
        g = latest.groupby(dims, as_index=False)["days_since"].mean()
        return [{**{d: r[d] for d in dims}, "value": float(r["days_since"])} for _, r in g.iterrows()]
    return float(latest["days_since"].mean())
