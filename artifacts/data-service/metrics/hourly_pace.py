"""Hourly pacing and billing gap as metrics (7-Oct-2026) — both modes.

The Hourly board (v3.v3_hourly_today) already holds the expected curve: the
day's plan spread across hours by the shape the last EIGHT same weekdays took
at each store, with "today" = the data's latest day (the live slice's day when
a brand has one), cut at the hours that have happened and been synced. These
two metrics read THAT computation — one rule, never a second curve:

    hourly_pacing  sold so far ÷ expected by now × 100, summed over stores
                   (or per store with dimension store_id) — the board's index
    billing_gap    expected bills − actual bills, per hour (and store): expected
                   = the mean bills at that store and hour over the same last
                   eight same weekdays the board's shape reads; positive = fewer
                   bills than usual. Scalar = the gap summed over the hours so far.

Both are point-in-time readings of the latest day: a dateRange is ignored and
the answer says which day and hour it is (meta.window: the day, asOfHour).
"""
from __future__ import annotations

import pandas as pd

from metrics import coverage as _coverage
from metrics.errors import MetricNotComputable, guard_dims, guard_filters

UNBLOCKER = "hourly sales for the latest day (agg_trading_hour) and its plan (forecast_store_day)"


def _today(now_hour: "int | None" = None) -> dict:
    import v3  # the board's own computation (lazy: v3 imports the registry)

    out = v3.v3_hourly_today(now_hour=now_hour)
    if not out.get("stores"):
        raise MetricNotComputable("there is no hourly plan for the latest day", UNBLOCKER)
    return out


def _report(out: dict) -> None:
    """The day (and hour) the reading is of, as the window the answer states."""
    _coverage.report({"start": out["date"], "end": out["date"], "asOfHour": out.get("nowHour"),
                      "dayComplete": out.get("dayComplete")})


def hourly_pacing(dimension=None, filters=None, date_range=None):
    guard_filters(filters, {"store_id"}, "hourly_pacing")
    dims = guard_dims(dimension, {"store_id"}, "hourly_pacing")
    out = _today()
    stores = out["stores"]
    keep = {f["value"] for f in filters or [] if f.get("column") == "store_id" and f.get("op") == "eq"}
    if keep:
        stores = [s for s in stores if s["storeId"] in keep]

    def pct(rows):
        exp = sum(float(r.get("expectedByNow") or 0) for r in rows)
        return sum(float(r.get("soldSoFar") or 0) for r in rows) / exp * 100 if exp > 0 else None

    _report(out)
    if dims:
        return [{"store_id": s["storeId"], "value": pct([s])} for s in stores]
    return pct(stores)


def billing_gap(dimension=None, filters=None, date_range=None):
    import v3

    guard_filters(filters, {"store_id"}, "billing_gap")
    dims = guard_dims(dimension, {"hour", "store_id"}, "billing_gap")
    out = _today()
    day, now_hour = pd.Timestamp(out["date"]), int(out.get("nowHour") or 24)
    _, hs, _ = v3.hourly_store_rows()   # the board's own rows: a live day's included
    keep = {f["value"] for f in filters or [] if f.get("column") == "store_id" and f.get("op") == "eq"}
    if keep:
        hs = hs[hs.store_id.isin(keep)]
    same_wd = {(day - pd.Timedelta(days=7 * k)).date().isoformat() for k in range(1, 9)}
    hist = hs[hs.date.astype(str).isin(same_wd)]
    n_days = max(hist.date.nunique(), 1)
    expected = hist.groupby(["store_id", "hour"]).bills.sum() / n_days
    today = hs[(hs.date.astype(str) == day.date().isoformat()) & (hs.hour < now_hour)]
    actual = today.groupby(["store_id", "hour"]).bills.sum()
    idx = expected.index.union(actual.index)
    frame = pd.DataFrame({"expected": expected.reindex(idx).fillna(0.0), "actual": actual.reindex(idx).fillna(0.0)})
    frame = frame[frame.index.get_level_values("hour") < now_hour]
    frame["gap"] = frame.expected - frame.actual
    _report(out)
    if not dims:
        return float(frame.gap.sum())
    g = frame.groupby(level=[d for d in ("store_id", "hour") if d in dims]).gap.sum()
    series = []
    for k, v in g.items():
        k = k if isinstance(k, tuple) else (k,)
        series.append({**dict(zip([d for d in ("store_id", "hour") if d in dims], k)), "value": float(v)})
    return series
