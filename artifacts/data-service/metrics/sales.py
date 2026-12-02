"""
v4 sales metric functions — network/store daily sales math that needs Python
(day-of-month proration, joining agg_trading_day to a second table by
store+month) rather than a plain simple/ratio spec.
"""
from __future__ import annotations

import calendar

import v3

from metrics.errors import MetricUnsupported, guard_dims, guard_filters


def _latest_month(atd) -> str:
    return str(atd.date.max())[:7]


def _store_filter(filters):
    for f in filters or []:
        if f.get("column") == "store_id" and f.get("op") == "eq":
            return f.get("value")
    return None


def _month_filter(filters):
    for f in filters or []:
        if f.get("column") == "month" and f.get("op") == "eq":
            return f.get("value")
    return None


def target_v4(dimension=None, filters=None, date_range=None):
    """SUM(target_inr), defaulting to the latest trading month when the
    caller's filters don't name one — same fix as S3's transfer_freeable:
    don't trust the caller to always pass the scoping filter. A plain
    "simple" spec on `targets` let a caller omit `month` entirely and
    silently sum target_inr across all 18 months of history (₹19.5Cr
    instead of one month's ~₹1.4Cr for a mid-size store) — found live when
    that all-months total sat next to a correctly month-scoped vs_target
    percentage in the same answer and the two didn't reconcile. Explicit
    month filter (eq) still works and overrides the default.
    """
    atd = v3.get_table("agg_trading_day")
    atd = atd[atd.grain_level == "store"]
    month = _month_filter(filters) or _latest_month(atd)

    tg = v3.get_table("targets")
    tg = tg[tg.month == month]

    store_id = _store_filter(filters)
    if store_id:
        tg = tg[tg.store_id == store_id]

    dims = guard_dims(dimension, {"store_id", "month"}, "target")
    if "month" in dims:
        # Grouping BY month means the caller wants the series, so the
        # single-month default above must not narrow it first. Re-read the
        # unscoped table (keeping any explicit month/store filters).
        tg = v3.get_table("targets")
        if _month_filter(filters):
            tg = tg[tg.month == _month_filter(filters)]
        if store_id:
            tg = tg[tg.store_id == store_id]
    if dims:
        g = tg.groupby(dims, as_index=False).target_inr.sum()
        return [{**{d: getattr(r, d) for d in dims}, "value": float(r.target_inr)}
                for r in g.itertuples()]

    return float(tg.target_inr.sum()) if len(tg) else None


def vs_target(dimension=None, filters=None, date_range=None):
    """Month-to-date net sales (store grain) ÷ that store's full-month target
    × 100. v1: NOT day-of-month prorated — compares MTD-so-far actual against
    the whole month's target, so it under-reads early in the month by design
    (see targets.vs_target's formulaDescription in schema.ts; a prorated
    version reuses mtd_pace_v4's proration math). Month always defaults to
    the latest trading month — a target ask is inherently "this month".
    filters may carry store_id (eq); dimension=["store_id"] returns the
    per-store breakdown instead of the network total.
    """
    atd = v3.get_table("agg_trading_day")
    atd = atd[atd.grain_level == "store"]
    # A target ask is inherently "this month", so the latest trading month is
    # the DEFAULT — but an explicit month filter must still win. Ignoring it
    # returned the current month's percentage under whatever month was asked
    # for, which reads as an answer about that month.
    month = _month_filter(filters) or _latest_month(atd)
    mtd = atd[atd.date.str.startswith(month)]

    tg = v3.get_table("targets")
    tg = tg[tg.month == month]

    store_id = _store_filter(filters)
    if store_id:
        mtd = mtd[mtd.store_id == store_id]
        tg = tg[tg.store_id == store_id]

    dims = guard_dims(dimension, {"store_id", "month"}, "vs_target")
    if "month" in dims:
        # Per-month actual vs that month's target, across all months on record
        # — not the latest month the scalar path defaults to.
        atd_all = v3.get_table("agg_trading_day")
        atd_all = atd_all[atd_all.grain_level == "store"]
        if store_id:
            atd_all = atd_all[atd_all.store_id == store_id]
        atd_all = atd_all.assign(month=atd_all.date.str.slice(0, 7))
        tg_all = v3.get_table("targets")
        if store_id:
            tg_all = tg_all[tg_all.store_id == store_id]
        by = ["month"] + (["store_id"] if "store_id" in dims else [])
        actual = atd_all.groupby(by, as_index=False).net_sales_inr.sum()
        target = tg_all.groupby(by, as_index=False).target_inr.sum()
        merged = actual.merge(target, on=by, how="inner")
        merged = merged[merged.target_inr > 0]
        return [{**{d: getattr(r, d) for d in by},
                 "value": float(r.net_sales_inr / r.target_inr * 100.0)}
                for r in merged.itertuples()]
    if dims:
        actual = mtd.groupby("store_id", as_index=False).net_sales_inr.sum()
        target = tg.groupby("store_id", as_index=False).target_inr.sum()
        merged = actual.merge(target, on="store_id", how="inner")
        merged = merged[merged.target_inr > 0]
        return [
            {"store_id": r.store_id, "value": float(r.net_sales_inr / r.target_inr * 100.0)}
            for r in merged.itertuples()
        ]

    actual = float(mtd.net_sales_inr.sum())
    target = float(tg.target_inr.sum())
    return (actual / target * 100.0) if target else None


def mtd_pace_v4(dimension=None, filters=None, date_range=None):
    """MTD net sales ÷ the day-of-month-prorated monthly target × 100 — the
    same formula analytics/routes/network.ts's mtdPace already computes
    (mtdTarget = round(monthlyTarget * dayOfMonth / daysInMonth); pct =
    round(mtdActual / mtdTarget * 100)), ported here so mtd_pace is
    computable against v4 (agg_trading_day + targets) instead of
    not_computable. filters may carry store_id (eq); dimension=["store_id"]
    returns the per-store breakdown.
    """
    atd = v3.get_table("agg_trading_day")
    atd = atd[atd.grain_level == "store"]
    latest = str(atd.date.max())
    month = latest[:7]
    day_of_month = int(latest[8:10])
    days_in_month = calendar.monthrange(int(latest[:4]), int(latest[5:7]))[1]

    mtd = atd[atd.date.str.startswith(month)]
    tg = v3.get_table("targets")
    tg = tg[tg.month == month]

    store_id = _store_filter(filters)
    if store_id:
        mtd = mtd[mtd.store_id == store_id]
        tg = tg[tg.store_id == store_id]

    # mtd_pace is defined AT store grain and AS OF one day: grain_level is a
    # constant inside it and there is a single as-of date, so grouping by
    # either is meaningless rather than merely unimplemented. Say so.
    dims = guard_dims(dimension, {"store_id"}, "mtd_pace")
    if dims:
        actual = mtd.groupby("store_id", as_index=False).net_sales_inr.sum()
        target = tg.groupby("store_id", as_index=False).target_inr.sum()
        merged = actual.merge(target, on="store_id", how="inner")
        out = []
        for r in merged.itertuples():
            mtd_target = round(r.target_inr * day_of_month / days_in_month)
            if mtd_target <= 0:
                continue
            out.append({"store_id": r.store_id, "value": round(r.net_sales_inr / mtd_target * 100)})
        return out

    mtd_actual = float(mtd.net_sales_inr.sum())
    monthly_target = float(tg.target_inr.sum())
    mtd_target = round(monthly_target * day_of_month / days_in_month)
    return round(mtd_actual / mtd_target * 100) if mtd_target > 0 else None
