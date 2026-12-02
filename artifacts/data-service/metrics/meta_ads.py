"""
Meta Ads (sample) metrics that are not one aggregation — "where is ad money burning".

Both read agg_meta_ad_day (v3.SQL_VIEWS): Meta's daily spend per ad beside the REAL orders
it brought (bridge_order_meta_ad -> fact_order_line). Return on ad spend here is always
attributed net sales ÷ spend on joined orders, never Meta's own purchase value.

  meta_spend_below_breakeven   ₹ spent in the window on adsets that are below breakeven:
                               window ROAS under the breakeven target AND at least
                               MIN_DAYS_BELOW spending days whose own ROAS was under it.
  meta_adset_days_below_breakeven
                               per adset, the spending days in the window whose ROAS was
                               under breakeven (every adset, so a healthy one reads 0);
                               ungrouped, the adset-days summed.

Breakeven is the merchant's number: business_targets.meta_roas_breakeven (default 2.0 ≈
1 ÷ the store's ~51% gross margin). With no dateRange both use the last WINDOW_DAYS days
of the table, which is what the board and the brief quote ("spent, 30 days").
"""
from __future__ import annotations

import pandas as pd

import engine
import v3
from date_window import resolve_window
from metrics.errors import MetricUnsupported, guard_dims, guard_filters

TABLE = "agg_meta_ad_day"
BREAKEVEN_KEY = "meta_roas_breakeven"
WINDOW_DAYS = 30
MIN_DAYS_BELOW = 6
DIMS = {"adset_name", "campaign_name", "campaign_type"}
FILTERS = {"adset_name", "campaign_name", "campaign_type", "promoted_category"}


def breakeven_roas() -> float:
    t = v3.get_table("business_targets")
    row = t[t.target_key == BREAKEVEN_KEY]
    if row.empty:
        raise MetricUnsupported(f"no breakeven target: add {BREAKEVEN_KEY} to business_targets")
    return float(row.iloc[0].value)


def _adset_days(filters, date_range) -> pd.DataFrame:
    """Spend and attributed net sales per adset per spending day in the window."""
    rel = engine.relation(TABLE)
    latest = str(engine.run_sql(f"SELECT max(date) AS d FROM {rel}").iloc[0]["d"])[:10]
    window = resolve_window(latest, date_range or {"lastNDays": WINDOW_DAYS})
    start, end = window if window else (None, None)
    where, params = ["spend_inr > 0"], []
    if start:
        where.append("date >= CAST(? AS DATE)"); params.append(start)
    if end:
        where.append("date <= CAST(? AS DATE)"); params.append(end)
    for f in filters or []:
        col, op, val = f.get("column"), f.get("op"), f.get("value")
        vals = val if isinstance(val, list) else [val]
        if (op or ("in" if isinstance(val, list) else "eq")) not in ("eq", "in"):
            raise MetricUnsupported(f"unsupported filter op {op!r} on column {col!r} (supported: eq, in)")
        where.append(f"{col} IN ({', '.join('?' for _ in vals)})"); params.extend(vals)
    return engine.run_sql(
        f"""SELECT adset_name, campaign_name, campaign_type, date,
                   sum(spend_inr) AS spend, sum(attributed_net_sales_inr) AS ns
            FROM {rel} WHERE {' AND '.join(where)}
            GROUP BY 1, 2, 3, 4""", params)


def _per_adset(filters, date_range) -> pd.DataFrame:
    be = breakeven_roas()
    d = _adset_days(filters, date_range)
    d["below"] = (d.ns / d.spend) < be
    g = d.groupby(["adset_name", "campaign_name", "campaign_type"], as_index=False).agg(
        spend=("spend", "sum"), ns=("ns", "sum"), days_below=("below", "sum"))
    g["burning"] = (g.ns / g.spend < be) & (g.days_below >= MIN_DAYS_BELOW)
    return g


def _emit(g: pd.DataFrame, col: str, dims: list[str]):
    if dims:
        out = g.groupby(dims, as_index=False)[col].sum()
        return [{**{k: r[k] for k in dims}, "value": float(r[col])} for _, r in out.iterrows()]
    return float(g[col].sum())


def meta_spend_below_breakeven(dimension=None, filters=None, date_range=None):
    dims = guard_dims(dimension, DIMS, "meta_spend_below_breakeven")
    guard_filters(filters, FILTERS, "meta_spend_below_breakeven")
    g = _per_adset(filters, date_range)
    g = g.assign(spend=g.spend.where(g.burning, 0.0))
    if dims:
        g = g[g.burning]  # a grouped answer lists only the adsets that are burning
    return _emit(g, "spend", dims)


def meta_adset_days_below_breakeven(dimension=None, filters=None, date_range=None):
    # Ungrouped it is adset-days: the days below breakeven summed over every adset.
    dims = guard_dims(dimension, {"adset_name"}, "meta_adset_days_below_breakeven")
    guard_filters(filters, FILTERS, "meta_adset_days_below_breakeven")
    return _emit(_per_adset(filters, date_range), "days_below", dims)
