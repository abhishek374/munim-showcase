"""Forecast accuracy — how far the demand forecast was from what actually sold.

ONE computation for the Sales Deep Dive's "Forecast accuracy" tile
(GET /data/v3/forecast/accuracy), Ask's registry metrics (forecast_wape,
forecast_mape, forecast_bias, forecast_band_coverage, naive_forecast_wape,
forecast_sku_wape_p25/median/p75/p90) and scripts/goldens.py.

What is scored: the forecast tables' `horizon = 'backtest'` rows — the
forecast each past day was given using only the days before it — against
sales_sku_day actuals. Both modes write those rows; what they hold differs:

  both    `munim-local-ensemble` (forecast_engine.py, published by
          scripts/build_derived.py since 3-Oct-2026): every past day's forecast
          as made the evening before, from the days before it only; the band
          is a conformal 80% interval from the engine's own earlier errors.
  Before 3-Oct-2026 the two modes held different forecasts:
  legacy  `lgbm-global-occasion-exog` (scripts/forecast_model.py): a global
          LightGBM refit on 12 rolling origins 28 days apart, so a day's
          stored forecast was made 1 to 28 days ahead (its place in the fold).
  brand   `seasonal_naive_weekday_median` (d2c exporter, models/munim/
          tables.py): the median of the four previous same weekdays — the
          forecast a day had the evening before. SKU rows are that store
          figure split by each SKU's share of the trailing 28 days.

Definitions (rows = series x day, A = actual, F = forecast):
  WAPE      sum|F-A| / sum A x 100                     the headline: volume-weighted
  MAPE      mean |F-A|/A x 100 over days with A > 0    zero-sale days are excluded and counted
  bias      sum(F-A) / sum A x 100                     + = forecast too high, - = too low
  band      share of days with lower_80 <= A <= upper_80, in the SAME measure as
            the error: the net-sales band for revenue (units until 4-Oct-2026,
            when the window table and the by-days-ahead table disagreed),
            the orders band for orders
  naive     WAPE of "the same weekday last week" over the same days — the
            benchmark a forecast has to beat to be worth reading

Network and store figures are net sales (₹); SKU figures are units, the
forecast's own target. The orders forecast (4-Oct-2026, forecast_orders_*) is
scored in orders against agg_trading_day.bills, the count it is trained on. SKU groups over the window: top 10 SKUs by net sales,
bottom 10 by net sales among those that sold on at least 3 days, and the rest
(every other SKU that sold). Each SKU's WAPE is over the window; the group's
figure is a percentile across its SKUs. SKUs forecast but not sold have no
WAPE and are counted separately.

Window: anchored on the latest day that has both an actual and a backtest
forecast (never the wall clock), clamped to the backtest's first day, and
`lastNDays: 30` when the call names none. The window used is reported back
(metrics/coverage.py) so an answer says which days it covers.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

import engine
from date_window import resolve_window
from metrics import coverage as _coverage
from metrics.errors import MetricNotComputable, MetricUnsupported, guard_dims

DEFAULT_WINDOW = {"lastNDays": 30}
TOP_N = 10
MIN_SALE_DAYS = 3
SKU_GROUPS = ("top10", "bottom10", "rest")
UNBLOCKER = "a demand forecast with backtest rows (forecast_network_day / forecast_sku_day)"

METHOD_LABELS = {
    "munim-local-ensemble": "Demand forecast (level, weekday and festival model, checked against its own errors)",
    "lgbm-global-occasion-exog": "Demand model (LightGBM with the occasion calendar)",
    "seasonal_naive_weekday_median": "Expected sales (median of the last four same weekdays)",
}
HORIZON_NOTES = {
    "munim-local-ensemble": "Each day's forecast is the one it had the evening before; the band is an 80% range calibrated on the forecast's own past errors.",
    "lgbm-global-occasion-exog": "Each day's forecast was made 1 to 28 days ahead (the model is refit every 28 days).",
    "seasonal_naive_weekday_median": "Each day's forecast is the one it had the evening before.",
}


def _src(table: str) -> str:
    src = engine.parquet_source(table)
    if src is None:
        raise MetricNotComputable(f"this data has no {table}", UNBLOCKER)
    return src


def _round(x) -> "float | None":
    if x is None or (isinstance(x, float) and not np.isfinite(x)):
        return None
    return round(float(x), 2)


# ── the window ───────────────────────────────────────────────────────────────
def bounds() -> dict:
    """First backtest day, the anchor (latest day with an actual AND a backtest
    forecast) and the forecast method."""
    row = engine.run_sql(f"""
        SELECT CAST(min(CAST(date AS DATE)) AS VARCHAR) AS lo, CAST(max(CAST(date AS DATE)) AS VARCHAR) AS hi
        FROM read_parquet({_src('forecast_network_day')}) WHERE horizon = 'backtest'
    """).iloc[0]
    sales_hi = engine.run_sql(
        f"SELECT CAST(max(CAST(date AS DATE)) AS VARCHAR) AS d FROM read_parquet({_src('sales_sku_day')})"
    ).iloc[0]["d"]
    method = engine.run_sql(
        f"SELECT CAST(any_value(method) AS VARCHAR) AS m FROM read_parquet({_src('forecast_sku_day')})"
    ).iloc[0]["m"]
    lo, hi = row["lo"], row["hi"]
    if not isinstance(lo, str) or not isinstance(sales_hi, str):
        raise MetricNotComputable("there are no backtest forecast rows to score", UNBLOCKER)
    return {"from": lo, "anchor": min(hi, sales_hi), "method": method if isinstance(method, str) else None}


def resolve(date_range=None, *, report: bool = True) -> dict:
    b = bounds()
    asked = resolve_window(b["anchor"], date_range or DEFAULT_WINDOW)
    a_start, a_end = (asked or (None, None))
    a_start, a_end = a_start or b["from"], a_end or b["anchor"]
    start, end = max(a_start, b["from"]), min(a_end, b["anchor"])
    if start > end:
        raise MetricNotComputable(
            f"the forecast backtest covers {b['from']} to {b['anchor']}; {a_start} to {a_end} lies outside it",
            UNBLOCKER)
    meta = {"start": start, "end": end, "coverageFrom": b["from"], "coverageTo": b["anchor"],
            "method": b["method"]}
    if (start, end) != (a_start, a_end):
        meta.update({"clampedToCoverage": True, "requestedStart": a_start, "requestedEnd": a_end})
    if report:
        _coverage.report({k: v for k, v in meta.items() if k != "method"})
    return meta


# ── frames ───────────────────────────────────────────────────────────────────
def _has(table: str, *cols: str) -> bool:
    """The table's file carries every one of `cols` (footer only)."""
    schema = engine.table_schema(table) or {}
    return all(c in schema for c in cols)


def daily(start: str, end: str, level: str = "network") -> pd.DataFrame:
    """One row per (series, day) in the window: F/A net sales, units, the 80%
    band in NET SALES and the naive forecast (actual net sales of the same
    weekday a week earlier). level = network (series 'network') or store
    (series = store_id).

    The band is scored in net sales, the same measure as the error and as
    "accuracy by days ahead" (4-Oct-2026; it was units before, so the two
    tables on the tile scored different bands: 87% vs 83% over 30 days on
    PilotStore). A folder without the net-sales band (built before 4-Oct-2026)
    has no band to score: NULL, and the band reads "–"."""
    # (the founder's 4-Oct note: 30 days read 87% in one table and 83% in the other)
    table = "forecast_network_day" if level == "network" else "forecast_store_day"
    fsrc = _src(table)
    ssrc = _src("sales_sku_day")
    sid_f = "'network'" if level == "network" else "CAST(store_id AS VARCHAR)"
    sid_a = "'network'" if level == "network" else "CAST(store_id AS VARCHAR)"
    band = (("CAST(lower_80_net_sales_inr AS DOUBLE)", "CAST(upper_80_net_sales_inr AS DOUBLE)")
            if _has(table, "lower_80_net_sales_inr", "upper_80_net_sales_inr")
            else ("CAST(NULL AS DOUBLE)", "CAST(NULL AS DOUBLE)"))
    return engine.run_sql(f"""
        WITH f AS (
            SELECT CAST(date AS DATE) AS d, {sid_f} AS series,
                   CAST(forecast_net_sales_inr AS DOUBLE) AS f, CAST(forecast_units AS DOUBLE) AS fu,
                   {band[0]} AS lo, {band[1]} AS hi
            FROM read_parquet({fsrc})
            WHERE horizon = 'backtest' AND CAST(date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
        ), a AS (
            SELECT CAST(date AS DATE) AS d, {sid_a} AS series,
                   CAST(sum(net_sales_inr) AS DOUBLE) AS a, CAST(sum(units) AS DOUBLE) AS au
            FROM read_parquet({ssrc})
            WHERE CAST(date AS DATE) BETWEEN CAST(? AS DATE) - 7 AND CAST(? AS DATE)
            GROUP BY 1, 2
        )
        SELECT CAST(f.d AS VARCHAR) AS date, f.series, f.f, f.fu, f.lo, f.hi,
               coalesce(a.a, 0) AS a, coalesce(a.au, 0) AS au,
               coalesce(n.a, 0) AS naive
        FROM f
        LEFT JOIN a ON a.d = f.d AND a.series = f.series
        LEFT JOIN a n ON n.d = f.d - 7 AND n.series = f.series
        ORDER BY 2, 1
    """, [start, end, start, end])


ORDERS_UNBLOCKER = ("an orders forecast (forecast_orders in the forecast tables: build_derived with order data — "
                    "footfall bills or online orders)")


def daily_orders(start: str, end: str, level: str = "network") -> pd.DataFrame:
    """The orders forecast's rows, shaped like `daily`: F/A orders, the 80%
    band in orders and the naive forecast (orders of the same weekday a week
    earlier). Actual orders are agg_trading_day.bills (network grain, or store
    grain per store) — the count the forecast is trained on."""
    table = "forecast_network_day" if level == "network" else "forecast_store_day"
    fsrc = _src(table)
    if not _has(table, "forecast_orders", "lower_80_orders", "upper_80_orders"):
        raise MetricNotComputable("this forecast has no orders forecast", ORDERS_UNBLOCKER)
    asrc = _src("agg_trading_day")
    sid_f = "'network'" if level == "network" else "CAST(store_id AS VARCHAR)"
    sid_a = "'network'" if level == "network" else "CAST(store_id AS VARCHAR)"
    return engine.run_sql(f"""
        WITH f AS (
            SELECT CAST(date AS DATE) AS d, {sid_f} AS series,
                   CAST(forecast_orders AS DOUBLE) AS f,
                   CAST(lower_80_orders AS DOUBLE) AS lo, CAST(upper_80_orders AS DOUBLE) AS hi
            FROM read_parquet({fsrc})
            WHERE horizon = 'backtest' AND forecast_orders IS NOT NULL
              AND CAST(date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
        ), a AS (
            SELECT CAST(date AS DATE) AS d, {sid_a} AS series, CAST(sum(bills) AS DOUBLE) AS a
            FROM read_parquet({asrc})
            WHERE CAST(grain_level AS VARCHAR) = '{'network' if level == 'network' else 'store'}'
              AND CAST(date AS DATE) BETWEEN CAST(? AS DATE) - 7 AND CAST(? AS DATE)
            GROUP BY 1, 2
        )
        SELECT CAST(f.d AS VARCHAR) AS date, f.series, f.f, f.lo, f.hi,
               coalesce(a.a, 0) AS a, coalesce(n.a, 0) AS naive
        FROM f
        LEFT JOIN a ON a.d = f.d AND a.series = f.series
        LEFT JOIN a n ON n.d = f.d - 7 AND n.series = f.series
        ORDER BY 2, 1
    """, [start, end, start, end])


def has_orders() -> bool:
    return (engine.parquet_source("forecast_network_day") is not None
            and _has("forecast_network_day", "forecast_orders"))


def scores(df: pd.DataFrame) -> dict:
    """WAPE, MAPE (+ zero days excluded), median APE, bias, band, naive WAPE
    over rows. The band is scored on `a`, the same measure as the error (net
    sales for revenue, orders for orders)."""
    f, a = df["f"].to_numpy(float), df["a"].to_numpy(float)
    sa = a.sum()
    nz = a > 0
    ape = np.abs(f[nz] - a[nz]) / a[nz] * 100 if nz.any() else np.array([])
    lo, hi, au = df["lo"].to_numpy(float), df["hi"].to_numpy(float), a
    ok = ~(np.isnan(lo) | np.isnan(hi))
    return {
        "days": int(df["date"].nunique()),
        "rows": int(len(df)),
        "actual": _round(sa),
        "forecast": _round(f.sum()),
        "wape": _round(np.abs(f - a).sum() / sa * 100) if sa > 0 else None,
        "mape": _round(ape.mean()) if len(ape) else None,
        "mdape": _round(np.median(ape)) if len(ape) else None,
        "zeroDaysExcluded": int((~nz).sum()),
        "bias": _round((f - a).sum() / sa * 100) if sa > 0 else None,
        "band": _round(((au[ok] >= lo[ok] - 1e-9) & (au[ok] <= hi[ok] + 1e-9)).mean() * 100) if ok.any() else None,
        "naiveWape": _round(np.abs(df["naive"].to_numpy(float) - a).sum() / sa * 100) if sa > 0 else None,
    }


def sku_frame(start: str, end: str) -> pd.DataFrame:
    """One row per SKU with sales or a forecast in the window: summed |F-A| and
    F-A (units, at SKU-day grain after summing stores), units, forecast, net
    sales and the number of days it sold."""
    return engine.run_sql(f"""
        WITH f AS (
            SELECT CAST(date AS DATE) AS d, CAST(sku_id AS VARCHAR) AS sku_id,
                   CAST(sum(forecast_units) AS DOUBLE) AS f
            FROM read_parquet({_src('forecast_sku_day')})
            WHERE horizon = 'backtest' AND CAST(date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
            GROUP BY 1, 2
        ), a AS (
            SELECT CAST(date AS DATE) AS d, CAST(sku_id AS VARCHAR) AS sku_id,
                   CAST(sum(units) AS DOUBLE) AS a, CAST(sum(net_sales_inr) AS DOUBLE) AS net
            FROM read_parquet({_src('sales_sku_day')})
            WHERE CAST(date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
            GROUP BY 1, 2
        ), j AS (
            SELECT coalesce(f.sku_id, a.sku_id) AS sku_id, coalesce(f.f, 0) AS f,
                   coalesce(a.a, 0) AS a, coalesce(a.net, 0) AS net
            FROM f FULL OUTER JOIN a ON f.d = a.d AND f.sku_id = a.sku_id
        )
        SELECT sku_id, sum(abs(f - a)) AS abs_err, sum(f - a) AS err, sum(a) AS units,
               sum(f) AS fcst, sum(net) AS net, count(*) FILTER (WHERE a > 0) AS sale_days
        FROM j GROUP BY 1 ORDER BY 1
    """, [start, end, start, end])


def sku_groups(sk: pd.DataFrame) -> pd.DataFrame:
    """sk with `group` (top10 / bottom10 / rest) and `wape` for every SKU that
    sold; SKUs with no sales (forecast only) are dropped."""
    sold = sk[sk["units"] > 0].copy()
    # ranked on net sales to the paisa, ties by sku_id — float noise never decides a group
    sold["_rank_net"] = sold["net"].round(2)
    sold = sold.sort_values(["_rank_net", "sku_id"], ascending=[False, True], kind="mergesort")
    top = list(sold["sku_id"].head(TOP_N))
    rest_pool = sold[~sold["sku_id"].isin(top) & (sold["sale_days"] >= MIN_SALE_DAYS)]
    bottom = list(rest_pool.sort_values(["_rank_net", "sku_id"], ascending=[True, True], kind="mergesort")["sku_id"].head(TOP_N))
    sold = sold.drop(columns=["_rank_net"])
    sold["group"] = np.where(sold["sku_id"].isin(top), "top10",
                             np.where(sold["sku_id"].isin(bottom), "bottom10", "rest"))
    sold["wape"] = sold["abs_err"] / sold["units"] * 100
    return sold


def _pct(v: np.ndarray, q: float) -> "float | None":
    return _round(np.percentile(v, q)) if len(v) else None


def sku_summary(start: str, end: str) -> dict:
    sk = sku_frame(start, end)
    g = sku_groups(sk)
    phantom = sk[(sk["units"] <= 0) & (sk["fcst"] > 0)]
    total_net = float(g["net"].sum())
    groups = []
    for name in SKU_GROUPS:
        x = g[g["group"] == name]
        w = x["wape"].to_numpy(float)
        groups.append({
            "group": name, "skus": int(len(x)),
            "mean": _round(w.mean()) if len(w) else None,
            "p25": _pct(w, 25), "median": _pct(w, 50), "p75": _pct(w, 75), "p90": _pct(w, 90),
            "pooledWape": _round(x["abs_err"].sum() / x["units"].sum() * 100) if len(x) else None,
            "bias": _round(x["err"].sum() / x["units"].sum() * 100) if len(x) else None,
            "salesShare": _round(x["net"].sum() / total_net * 100) if total_net > 0 and len(x) else None,
        })
    return {"skusSold": int(len(g)), "phantomSkus": int(len(phantom)),
            "phantomUnits": _round(phantom["fcst"].sum()), "minSaleDaysBottom": MIN_SALE_DAYS,
            "groups": groups}


# ── accuracy by days ahead (4-Oct-2026) ──────────────────────────────────────
# How the error grows as the forecast reaches further: the same network WAPE /
# bias / band, for the forecast made 1, 7, 14 and 30 days before each day.
#
#   backtest  forecast_network_horizon — every past origin's 1..30-day forecast,
#             replayed by the engine from the days before it (the same causal
#             run the backtest rows come from). Available from day one.
#   live      forecast_vintage/ — the forecasts actually PUBLISHED, one partition
#             per origin day, never rewritten. Grows a day at a time: a 30-day
#             figure needs a vintage published 30 days before a scored day.
#
# Window: target days in the last 90 (default) ending at the latest day of
# sales. Benchmark at lead h: the same weekday in the last week known at the
# origin (h <= 7: last week; h = 14: two weeks back; h = 30: five weeks back).
DAYS_AHEAD = (1, 7, 14, 30)
DEFAULT_HORIZON_WINDOW = {"lastNDays": 90}
HORIZON_UNBLOCKER = "the forecast replayed at every lead time (forecast_network_horizon, rebuilt by build_derived)"


def _sales_anchor() -> str:
    d = engine.run_sql(
        f"SELECT CAST(max(CAST(date AS DATE)) AS VARCHAR) AS d FROM read_parquet({_src('sales_sku_day')})"
    ).iloc[0]["d"]
    if not isinstance(d, str):
        raise MetricNotComputable("there are no sales to score a forecast against", UNBLOCKER)
    return d


def horizon_window(date_range=None, *, report: bool = True) -> dict:
    """Target-day window for accuracy by days ahead: anchored on the latest day
    of sales, `lastNDays: 90` unless the call names one."""
    anchor = _sales_anchor()
    w = resolve_window(anchor, date_range or DEFAULT_HORIZON_WINDOW)
    start, end = (w or (None, None))
    end = min(end or anchor, anchor)
    meta = {"start": start or end, "end": end}
    if report:
        _coverage.report(meta)
    return meta


def _horizon_rows(source: str, start: str, end: str, days: "list[int]", measure: str = "net") -> pd.DataFrame:
    """(date, days_ahead, f, lo, hi, a, naive) rows for scored network
    forecasts. measure = net (net sales vs sales_sku_day) or orders (orders vs
    agg_trading_day's network bills)."""
    if measure == "orders":
        cols = "forecast_orders", "lower_80_orders", "upper_80_orders"
        a_sql = f"""SELECT CAST(date AS DATE) AS d, CAST(sum(bills) AS DOUBLE) AS a
            FROM read_parquet({_src('agg_trading_day')})
            WHERE CAST(grain_level AS VARCHAR) = 'network'
              AND CAST(date AS DATE) BETWEEN CAST(? AS DATE) - 70 AND CAST(? AS DATE)
            GROUP BY 1"""
        # a vintage published before 4-Oct-2026 has no orders: not a forecast of 0
        has_f = " AND forecast_orders IS NOT NULL"
    else:
        cols = "forecast_net_sales_inr", "lower_80_net_sales_inr", "upper_80_net_sales_inr"
        a_sql = f"""SELECT CAST(date AS DATE) AS d, CAST(sum(net_sales_inr) AS DOUBLE) AS a
            FROM read_parquet({_src('sales_sku_day')})
            WHERE CAST(date AS DATE) BETWEEN CAST(? AS DATE) - 70 AND CAST(? AS DATE)
            GROUP BY 1"""
        has_f = ""
    if source == "backtest":
        fsrc = engine.parquet_source("forecast_network_horizon")
        if fsrc is None:
            raise MetricNotComputable("this data has no forecast_network_horizon", HORIZON_UNBLOCKER)
        if measure == "orders" and not _has("forecast_network_horizon", *cols):
            raise MetricNotComputable("this forecast has no orders forecast", ORDERS_UNBLOCKER)
        f_sql = f"""SELECT CAST(date AS DATE) AS d, CAST(days_ahead AS INTEGER) AS h,
                           CAST({cols[0]} AS DOUBLE) AS f,
                           CAST({cols[1]} AS DOUBLE) AS lo, CAST({cols[2]} AS DOUBLE) AS hi
                    FROM read_parquet({fsrc}){' WHERE forecast_orders IS NOT NULL' if has_f else ''}"""
    else:
        fsrc = engine.parquet_source("forecast_vintage")
        if fsrc is None:
            return pd.DataFrame(columns=["date", "h", "f", "lo", "hi", "a", "naive"])
        if measure == "orders":
            try:
                f_sql = f"""SELECT CAST(date AS DATE) AS d, CAST(days_ahead AS INTEGER) AS h,
                                   CAST({cols[0]} AS DOUBLE) AS f,
                                   CAST({cols[1]} AS DOUBLE) AS lo, CAST({cols[2]} AS DOUBLE) AS hi
                            FROM read_parquet({fsrc}, union_by_name = true)
                            WHERE CAST(level AS VARCHAR) = 'network'{has_f}"""
                engine.run_sql(f"SELECT count(*) FROM ({f_sql})")
            except Exception:
                # every vintage predates the orders forecast: nothing to score yet
                return pd.DataFrame(columns=["date", "h", "f", "lo", "hi", "a", "naive"])
        else:
            f_sql = f"""SELECT CAST(date AS DATE) AS d, CAST(days_ahead AS INTEGER) AS h,
                               CAST(forecast_net_sales_inr AS DOUBLE) AS f,
                               CAST(lower_80_net_sales_inr AS DOUBLE) AS lo, CAST(upper_80_net_sales_inr AS DOUBLE) AS hi
                        FROM read_parquet({fsrc}, union_by_name = true)
                        WHERE CAST(level AS VARCHAR) = 'network'"""
    hs = ", ".join(str(int(h)) for h in days)
    return engine.run_sql(f"""
        WITH f AS ({f_sql}), a AS (
            {a_sql}
        )
        SELECT CAST(f.d AS VARCHAR) AS date, f.h, f.f, f.lo, f.hi,
               coalesce(a.a, 0) AS a, coalesce(n.a, 0) AS naive
        FROM f
        LEFT JOIN a ON a.d = f.d
        LEFT JOIN a n ON n.d = f.d - CAST(7 * ceil(f.h / 7.0) AS INTEGER)
        WHERE f.h IN ({hs}) AND f.d BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
        ORDER BY f.h, f.d
    """, [start, end, start, end])


def _horizon_scores(df: pd.DataFrame) -> dict:
    f, a = df["f"].to_numpy(float), df["a"].to_numpy(float)
    sa = a.sum()
    lo, hi = df["lo"].to_numpy(float), df["hi"].to_numpy(float)
    ok = ~(np.isnan(lo) | np.isnan(hi))
    return {
        "days": int(len(df)),
        "wape": _round(np.abs(f - a).sum() / sa * 100) if sa > 0 and len(df) else None,
        "bias": _round((f - a).sum() / sa * 100) if sa > 0 and len(df) else None,
        "band": _round(((a[ok] >= lo[ok] - 1e-6) & (a[ok] <= hi[ok] + 1e-6)).mean() * 100) if ok.any() else None,
        "naiveWape": _round(np.abs(df["naive"].to_numpy(float) - a).sum() / sa * 100) if sa > 0 and len(df) else None,
    }


def by_days_ahead(source: str = "backtest", date_range=None, days=DAYS_AHEAD, *, report: bool = True,
                  measure: str = "net") -> dict:
    """Network accuracy at each lead time in `days`, over target days in the window."""
    w = horizon_window(date_range, report=report)
    df = _horizon_rows(source, w["start"], w["end"], list(days), measure)
    rows = [{"daysAhead": int(h), **_horizon_scores(df[df["h"] == h])} for h in days]
    return {"start": w["start"], "end": w["end"], "rows": rows}


def live_vintages() -> dict:
    """How many forecasts have been published and kept as vintages."""
    src = engine.parquet_source("forecast_vintage")
    if src is None:
        return {"vintages": 0, "firstOrigin": None, "lastOrigin": None}
    r = engine.run_sql(f"""
        SELECT count(DISTINCT origin_date) AS n, CAST(min(CAST(origin_date AS DATE)) AS VARCHAR) AS lo,
               CAST(max(CAST(origin_date AS DATE)) AS VARCHAR) AS hi
        FROM read_parquet({src}, union_by_name = true) WHERE CAST(level AS VARCHAR) = 'network'
    """).iloc[0]
    return {"vintages": int(r["n"]), "firstOrigin": r["lo"] if isinstance(r["lo"], str) else None,
            "lastOrigin": r["hi"] if isinstance(r["hi"], str) else None}


def horizon_tile() -> "dict | None":
    """The tile's "accuracy by days ahead" block: the replayed backtest and the
    live (published) vintages over the last 90 days. None when the data has no
    forecast_network_horizon yet (a folder built before 4-Oct-2026)."""
    if engine.parquet_source("forecast_network_horizon") is None:
        return None
    bt = by_days_ahead("backtest", report=False)
    lv = by_days_ahead("live", report=False)
    out = {"start": bt["start"], "end": bt["end"], "backtest": bt["rows"], "live": lv["rows"],
           **live_vintages()}
    if _has("forecast_network_horizon", "forecast_orders"):
        # the orders forecast, in orders, at the same lead times (4-Oct-2026)
        out["ordersBacktest"] = by_days_ahead("backtest", report=False, measure="orders")["rows"]
        out["ordersLive"] = by_days_ahead("live", report=False, measure="orders")["rows"]
    return out


# ── the tile ─────────────────────────────────────────────────────────────────
def tile(windows=(7, 30)) -> dict:
    """GET /data/v3/forecast/accuracy — the Sales Deep Dive tile, both windows."""
    out = []
    meta = None
    for n in windows:
        meta = resolve({"lastNDays": int(n)}, report=False)
        net = scores(daily(meta["start"], meta["end"], "network"))
        win = {"days": int(n), "start": meta["start"], "end": meta["end"],
               "network": net, "sku": sku_summary(meta["start"], meta["end"])}
        # the orders forecast scored in orders over the same days (4-Oct-2026)
        win["orders"] = scores(daily_orders(meta["start"], meta["end"], "network")) if has_orders() else None
        out.append(win)
    m = (meta or {}).get("method")
    return {"method": m, "methodLabel": METHOD_LABELS.get(m, m),
            "horizonNote": HORIZON_NOTES.get(m),
            "anchor": (meta or {}).get("coverageTo"), "backtestFrom": (meta or {}).get("coverageFrom"),
            "windows": out, "byDaysAhead": horizon_tile()}


# ── registry functions ───────────────────────────────────────────────────────
def _stores(filters, metric: str) -> "list[str] | None":
    stores: "list[str] | None" = None
    for f in filters or []:
        col, op, val = f.get("column"), f.get("op", "eq"), f.get("value")
        if col != "store_id":
            raise MetricUnsupported(f"{metric} cannot be filtered by {col!r} (supported: store_id)")
        if op == "eq":
            vals = [str(val)]
        elif op == "in" and isinstance(val, list):
            vals = [str(v) for v in val]
        else:
            raise MetricUnsupported(f"{metric} supports store_id eq / in filters only, not {op!r}")
        stores = vals if stores is None else [s for s in stores if s in vals]
    return stores


def _network_metric(key: str, metric: str, dimension, filters, date_range, measure: str = "net"):
    dims = guard_dims(dimension, {"store_id"}, metric)
    stores = _stores(filters, metric)
    w = resolve(date_range)
    rows = daily_orders if measure == "orders" else daily
    if not dims and stores is None:
        return scores(rows(w["start"], w["end"], "network"))[key]
    df = rows(w["start"], w["end"], "store")
    if stores is not None:
        df = df[df["series"].isin(stores)]
    if dims:
        return [{"store_id": s, "value": scores(g)[key]} for s, g in df.groupby("series", sort=True)]
    return scores(df)[key] if len(df) else None


def forecast_wape(dimension=None, filters=None, date_range=None):
    return _network_metric("wape", "forecast_wape", dimension, filters, date_range)


def forecast_mape(dimension=None, filters=None, date_range=None):
    return _network_metric("mape", "forecast_mape", dimension, filters, date_range)


def forecast_bias(dimension=None, filters=None, date_range=None):
    return _network_metric("bias", "forecast_bias", dimension, filters, date_range)


def forecast_band_coverage(dimension=None, filters=None, date_range=None):
    return _network_metric("band", "forecast_band_coverage", dimension, filters, date_range)


def naive_forecast_wape(dimension=None, filters=None, date_range=None):
    return _network_metric("naiveWape", "naive_forecast_wape", dimension, filters, date_range)


def _sku_metric(q: float, metric: str, dimension, filters, date_range):
    dims = guard_dims(dimension, {"sku_group"}, metric)
    groups: "list[str] | None" = None
    for f in filters or []:
        col, op, val = f.get("column"), f.get("op", "eq"), f.get("value")
        if col != "sku_group" or op not in ("eq", "in"):
            raise MetricUnsupported(f"{metric} can only be filtered by sku_group (eq / in)")
        vals = [str(v) for v in (val if isinstance(val, list) else [val])]
        bad = [v for v in vals if v not in SKU_GROUPS]
        if bad:
            raise MetricUnsupported(f"{metric}: sku_group must be one of {', '.join(SKU_GROUPS)}, not {bad[0]!r}")
        groups = vals
    w = resolve(date_range)
    g = sku_groups(sku_frame(w["start"], w["end"]))
    if groups is not None:
        g = g[g["group"].isin(groups)]
    if dims:
        return [{"sku_group": name, "value": _pct(g[g["group"] == name]["wape"].to_numpy(float), q)}
                for name in SKU_GROUPS if groups is None or name in groups]
    return _pct(g["wape"].to_numpy(float), q)


def forecast_sku_wape_p25(dimension=None, filters=None, date_range=None):
    return _sku_metric(25, "forecast_sku_wape_p25", dimension, filters, date_range)


def forecast_sku_wape_median(dimension=None, filters=None, date_range=None):
    return _sku_metric(50, "forecast_sku_wape_median", dimension, filters, date_range)


def forecast_sku_wape_p75(dimension=None, filters=None, date_range=None):
    return _sku_metric(75, "forecast_sku_wape_p75", dimension, filters, date_range)


def forecast_sku_wape_p90(dimension=None, filters=None, date_range=None):
    return _sku_metric(90, "forecast_sku_wape_p90", dimension, filters, date_range)


# ── by days ahead ────────────────────────────────────────────────────────────
def _days_filter(filters, metric: str) -> "list[int] | None":
    days: "list[int] | None" = None
    for f in filters or []:
        col, op, val = f.get("column"), f.get("op", "eq"), f.get("value")
        if col != "days_ahead" or op not in ("eq", "in"):
            raise MetricUnsupported(f"{metric} can only be filtered by days_ahead (eq / in)")
        vals = val if isinstance(val, list) else [val]
        try:
            vals = [int(v) for v in vals]
        except (TypeError, ValueError):
            raise MetricUnsupported(f"{metric}: days_ahead must be whole days between 1 and 30")
        bad = [v for v in vals if not 1 <= v <= 30]
        if bad:
            raise MetricUnsupported(f"{metric}: days_ahead must be between 1 and 30, not {bad[0]}")
        days = vals
    return days


def _horizon_metric(source: str, key: str, metric: str, dimension, filters, date_range, measure: str = "net"):
    """Scalar = the 30-days-ahead figure unless days_ahead is filtered; grouped
    by days_ahead = one row per lead time (1, 7, 14, 30 unless filtered)."""
    dims = guard_dims(dimension, {"days_ahead"}, metric)
    days = _days_filter(filters, metric)
    if dims:
        res = by_days_ahead(source, date_range, days or DAYS_AHEAD, measure=measure)
        return [{"days_ahead": r["daysAhead"], "value": r[key]} for r in res["rows"]]
    res = by_days_ahead(source, date_range, days or [30], measure=measure)
    if len(res["rows"]) == 1:
        return res["rows"][0][key]
    w = horizon_window(date_range, report=False)
    df = _horizon_rows(source, w["start"], w["end"], days, measure)
    return _horizon_scores(df)[key]


def forecast_horizon_wape(dimension=None, filters=None, date_range=None):
    return _horizon_metric("backtest", "wape", "forecast_horizon_wape", dimension, filters, date_range)


def forecast_horizon_bias(dimension=None, filters=None, date_range=None):
    return _horizon_metric("backtest", "bias", "forecast_horizon_bias", dimension, filters, date_range)


def forecast_horizon_band_coverage(dimension=None, filters=None, date_range=None):
    return _horizon_metric("backtest", "band", "forecast_horizon_band_coverage", dimension, filters, date_range)


def naive_horizon_wape(dimension=None, filters=None, date_range=None):
    return _horizon_metric("backtest", "naiveWape", "naive_horizon_wape", dimension, filters, date_range)


def forecast_live_wape(dimension=None, filters=None, date_range=None):
    return _horizon_metric("live", "wape", "forecast_live_wape", dimension, filters, date_range)


def forecast_live_band_coverage(dimension=None, filters=None, date_range=None):
    return _horizon_metric("live", "band", "forecast_live_band_coverage", dimension, filters, date_range)


def forecast_live_scored_days(dimension=None, filters=None, date_range=None):
    return _horizon_metric("live", "days", "forecast_live_scored_days", dimension, filters, date_range)


# ── the orders forecast's accuracy, in orders (4-Oct-2026) ───────────────────
# The same scores as the net-sales metrics above, on forecast_orders against
# agg_trading_day.bills (the count the forecast is trained on). Refused with
# ORDERS_UNBLOCKER on a folder without order data.
def _require_orders(metric: str) -> None:
    if not has_orders():
        raise MetricNotComputable(f"{metric}: this forecast has no orders forecast", ORDERS_UNBLOCKER)


def forecast_orders_wape(dimension=None, filters=None, date_range=None):
    _require_orders("forecast_orders_wape")
    return _network_metric("wape", "forecast_orders_wape", dimension, filters, date_range, "orders")


def forecast_orders_bias(dimension=None, filters=None, date_range=None):
    _require_orders("forecast_orders_bias")
    return _network_metric("bias", "forecast_orders_bias", dimension, filters, date_range, "orders")


def forecast_orders_band_coverage(dimension=None, filters=None, date_range=None):
    _require_orders("forecast_orders_band_coverage")
    return _network_metric("band", "forecast_orders_band_coverage", dimension, filters, date_range, "orders")


def naive_orders_wape(dimension=None, filters=None, date_range=None):
    _require_orders("naive_orders_wape")
    return _network_metric("naiveWape", "naive_orders_wape", dimension, filters, date_range, "orders")


def forecast_orders_horizon_wape(dimension=None, filters=None, date_range=None):
    _require_orders("forecast_orders_horizon_wape")
    return _horizon_metric("backtest", "wape", "forecast_orders_horizon_wape", dimension, filters, date_range,
                           "orders")


def forecast_orders_horizon_bias(dimension=None, filters=None, date_range=None):
    _require_orders("forecast_orders_horizon_bias")
    return _horizon_metric("backtest", "bias", "forecast_orders_horizon_bias", dimension, filters, date_range,
                           "orders")


def forecast_orders_horizon_band_coverage(dimension=None, filters=None, date_range=None):
    _require_orders("forecast_orders_horizon_band_coverage")
    return _horizon_metric("backtest", "band", "forecast_orders_horizon_band_coverage", dimension, filters,
                           date_range, "orders")


def naive_orders_horizon_wape(dimension=None, filters=None, date_range=None):
    _require_orders("naive_orders_horizon_wape")
    return _horizon_metric("backtest", "naiveWape", "naive_orders_horizon_wape", dimension, filters, date_range,
                           "orders")


def forecast_orders_live_wape(dimension=None, filters=None, date_range=None):
    _require_orders("forecast_orders_live_wape")
    return _horizon_metric("live", "wape", "forecast_orders_live_wape", dimension, filters, date_range, "orders")
