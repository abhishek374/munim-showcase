"""
v4 stock-movement metric functions — the append-only movement ledger
(data/v3/stock_movement.parquet, built by scripts/gen_stock_movement.py) that
sits alongside inventory_snapshot as the "why did stock change" half of the
inventory model (Databricks reference: stock_position + stock_ledger).

No board tile reads this yet (ask-only) — these functions are the ONE
computation for these numbers, so a future board tile must call them too
rather than re-deriving from the ledger a second way.

`qty` on the ledger is SIGNED (+ = stock increase, - = decrease) for every
event_type. All four metrics here report a POSITIVE magnitude for the
direction their name implies (a "rate" or a "value" reads oddly negative),
so they take abs() explicitly rather than trusting the raw sign — done here,
in the one place it can never be forgotten per-caller.
"""
from __future__ import annotations

import pandas as pd

import sql_reduce
import v3

from metrics.errors import guard_dims, guard_filters

_LEDGER_DIMS = {"store_id", "sku_id", "event_type", "counterparty_store_id", "reason"}


def _eq_filter(df: pd.DataFrame, filters) -> pd.DataFrame:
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
    return df


def _emit(df: pd.DataFrame, value_col: str, dimension):
    if dimension:
        g = df.groupby(list(dimension), as_index=False)[value_col].sum()
        return [{**{d: r[d] for d in dimension}, "value": float(r[value_col])} for _, r in g.iterrows()]
    return float(df[value_col].sum()) if len(df) else 0.0


def _window(df: pd.DataFrame, date_col: str, date_range, default_days=28) -> pd.DataFrame:
    """Filter to the trailing lastNDays ending at the ledger's own latest
    event_date — same lastNDays convention as inventory.py/web_flow.py's
    windowed metrics. Defaults to 28 days (a full replenishment-cycle-ish
    window) rather than 1, since movement events are sparse day-to-day."""
    dates = df[date_col].astype(str)
    if not len(dates):
        return df
    latest = dates.max()
    n = int((date_range or {}).get("lastNDays") or default_days)
    start = (pd.Timestamp(latest) - pd.Timedelta(days=n - 1)).date().isoformat()
    return df[(dates >= start) & (dates <= latest)]


def _sold_units_window(date_range) -> pd.DataFrame:
    """Units sold per (store, SKU) over the same trailing window `_window`
    resolves — the denominator of writeoff_rate and receipts_vs_expected.

    The ledger itself is 12,205 rows and stays in pandas; sales_sku_day is
    545,772 and only ever contributes `units`, summed on the store_id/sku_id
    grain those two metrics group and filter by.
    """
    latest = v3._sales_latest_date()
    n = int((date_range or {}).get("lastNDays") or 28)
    start = (pd.Timestamp(latest) - pd.Timedelta(days=n - 1)).date().isoformat()
    return sql_reduce.frame("stock movement units sold", "sales_sku_day", lambda ssd: (f"""
        SELECT store_id, sku_id, CAST(sum(units) AS BIGINT) AS units
        FROM read_parquet({ssd})
        WHERE date >= CAST(? AS DATE) AND date <= CAST(? AS DATE)
        GROUP BY 1, 2 ORDER BY 1, 2
    """, [start, latest]))


def transfer_volume(dimension=None, filters=None, date_range=None):
    """Units moved store-to-store in the window. Counted once per transfer via
    the transfer_in leg only (every transfer_in has a matching transfer_out of
    equal magnitude at the donor — see gen_stock_movement.py's cross-dock
    pass-through — so summing transfer_in never double-counts the movement).
    Group/filter by store_id (recipient), counterparty_store_id (donor) or
    sku_id.
    """
    supported = _LEDGER_DIMS - {"event_type", "reason"}
    dims = guard_dims(dimension, supported, "transfer_volume")
    guard_filters(filters, supported, "transfer_volume")
    mv = v3.get_table("stock_movement")
    mv = _window(mv, "event_date", date_range)
    mv = mv[mv.event_type == "transfer_in"]
    mv = _eq_filter(mv, filters)
    return _emit(mv, "qty", dims)


def writeoff_value_inr(dimension=None, filters=None, date_range=None):
    """SUM(|value_inr|) over writeoff events in the window — rupees of stock
    written off on arrival (damaged/rejected). Group/filter by store_id,
    sku_id or reason."""
    supported = _LEDGER_DIMS - {"event_type", "counterparty_store_id"}
    dims = guard_dims(dimension, supported, "writeoff_value_inr")
    guard_filters(filters, supported, "writeoff_value_inr")
    mv = v3.get_table("stock_movement")
    mv = _window(mv, "event_date", date_range)
    mv = mv[mv.event_type == "writeoff"].copy()
    mv["value_abs_inr"] = mv.value_inr.abs()
    mv = _eq_filter(mv, filters)
    return _emit(mv, "value_abs_inr", dims)


def _rate_vs_units_sold(event_type: str, metric_name: str, dimension, filters, date_range):
    """Shared shape for writeoff_rate and receipts_vs_expected: SUM(|qty| of
    one event_type) / SUM(units sold) x 100, over the same window and the same
    store_id/sku_id slice on both frames. Re-run per group rather than
    dividing summed ratios — same discipline as inventory.py's _ratio_by."""
    dims = guard_dims(dimension, {"store_id", "sku_id"}, metric_name)
    guard_filters(filters, {"store_id", "sku_id"}, metric_name)

    mv = v3.get_table("stock_movement")
    mv = _window(mv, "event_date", date_range)
    mv = mv[mv.event_type == event_type].copy()
    mv["qty_abs"] = mv.qty.abs()
    mv = _eq_filter(mv, filters)

    ssd = _sold_units_window(date_range)
    ssd = _eq_filter(ssd, filters)

    if not dims:
        moved = float(mv.qty_abs.sum())
        sold = float(ssd.units.sum())
        return (moved / sold * 100.0) if sold else None

    mv_g = mv.groupby(dims, as_index=False).qty_abs.sum()
    sold_g = ssd.groupby(dims, as_index=False).units.sum()
    j = mv_g.merge(sold_g, on=dims, how="right").fillna({"qty_abs": 0.0})
    j = j[j.units > 0]
    return [
        {**{d: r[d] for d in dims}, "value": float(r.qty_abs / r.units * 100.0)}
        for _, r in j.iterrows()
    ]


def writeoff_rate(dimension=None, filters=None, date_range=None):
    """Units written off as a % of units sold, same window — "for every 100
    units sold, how many were written off on receiving". Group/filter by
    store_id or sku_id."""
    return _rate_vs_units_sold("writeoff", "writeoff_rate", dimension, filters, date_range)


def receipts_vs_expected(dimension=None, filters=None, date_range=None):
    """Units received (event_type='receipt' — warehouse inflow, excludes
    inter-store transfers) as a % of units sold, same window. 100% = the
    network is replenishing exactly what it is selling; sustained readings
    under 100% mean sell-through is outrunning receiving (stockout risk
    building); sustained readings over 100% mean stock is piling up faster
    than it moves. Group/filter by store_id or sku_id.
    """
    return _rate_vs_units_sold("receipt", "receipts_vs_expected", dimension, filters, date_range)
