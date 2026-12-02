"""The monthly forecast — the current year by month and the next 12 months.

ONE computation for the Sales Deep Dive's "Next 12 months" view
(GET /data/v3/forecast/monthly) and Ask's registry metrics
(forecast_month_net_sales, forecast_month_lower_80, forecast_month_upper_80,
forecast_year_net_sales, forecast_month_backtest_wape). Both read the
published `forecast_month` / `forecast_month_backtest` tables
(forecast_monthly.py, built by scripts/build_derived.py); nothing is
re-forecast here.

A month's figure is EXPECTED net sales: actual sales for the days that have
happened plus the forecast for the rest. `kind` says which: actual (the month
is over), partial (the current month), forecast (all ahead). The 80% band
covers the forecast part only (an actual has no band).

Series: `network` (every channel) and one row set per channel (`stores`,
`web`) when the brand has more than one; channels are scaled to sum to the
network every month.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

import engine
from date_window import normalize_date_range
from metrics.errors import MetricNotComputable, MetricUnsupported, guard_dims

UNBLOCKER = "the monthly forecast (forecast_month, rebuilt by build_derived)"
CHANNELS = ("stores", "web")


def _src(table: str) -> str:
    src = engine.parquet_source(table)
    if src is None:
        raise MetricNotComputable(f"this data has no {table}", UNBLOCKER)
    return src


def _has(table: str, *cols: str) -> bool:
    schema = engine.table_schema(table) or {}
    return all(c in schema for c in cols)


def frame() -> pd.DataFrame:
    # orders (4-Oct-2026): expected orders per month when the engine forecast orders
    orders = ("CAST(actual_orders AS DOUBLE) AS actual_orders, CAST(forecast_orders AS DOUBLE) AS forecast_orders, "
              "CAST(expected_orders AS DOUBLE) AS expected_orders, CAST(lower_80_orders AS DOUBLE) AS lower_orders, "
              "CAST(upper_80_orders AS DOUBLE) AS upper_orders,"
              if _has("forecast_month", "expected_orders", "lower_80_orders", "upper_80_orders") else
              "CAST(NULL AS DOUBLE) AS actual_orders, CAST(NULL AS DOUBLE) AS forecast_orders, "
              "CAST(NULL AS DOUBLE) AS expected_orders, CAST(NULL AS DOUBLE) AS lower_orders, "
              "CAST(NULL AS DOUBLE) AS upper_orders,")
    df = engine.run_sql(f"""
        SELECT month, CAST(month_start AS VARCHAR) AS month_start, CAST(series AS VARCHAR) AS series,
               CAST(level AS VARCHAR) AS level, CAST(kind AS VARCHAR) AS kind,
               CAST(months_ahead AS INTEGER) AS months_ahead, days_in_month, days_actual,
               CAST(actual_net_sales_inr AS DOUBLE) AS actual, CAST(forecast_net_sales_inr AS DOUBLE) AS forecast,
               CAST(expected_net_sales_inr AS DOUBLE) AS expected,
               CAST(lower_80_net_sales_inr AS DOUBLE) AS lower, CAST(upper_80_net_sales_inr AS DOUBLE) AS upper,
               CAST(same_month_last_year_inr AS DOUBLE) AS last_year, calendar_covered, {orders}
               CAST(material_months AS INTEGER) AS material_months,
               CAST(origin_date AS VARCHAR) AS origin_date, CAST(method AS VARCHAR) AS method
        FROM read_parquet({_src('forecast_month')})
        ORDER BY series, month
    """)
    if df.empty:
        raise MetricNotComputable("the monthly forecast has no rows", UNBLOCKER)
    return df


def _r(x) -> "float | None":
    if x is None or (isinstance(x, float) and not np.isfinite(x)):
        return None
    return round(float(x), 2)


def _sum(g: pd.DataFrame) -> dict:
    """Totals over months: actual + forecast, the band as the sum of the
    months' bands (errors taken as fully correlated month to month — the
    conservative reading; a sum of 80% bands is wider than the 80% band of
    the sum)."""
    return {"expected": _r(g["expected"].sum()), "actual": _r(g["actual"].sum()),
            "forecast": _r(g["forecast"].sum()), "lower": _r(g["lower"].sum()), "upper": _r(g["upper"].sum()),
            "months": int(len(g))}


def _next12(g: pd.DataFrame) -> pd.DataFrame:
    return g[(g["months_ahead"] >= 1) & (g["months_ahead"] <= 12)]


def _year(g: pd.DataFrame) -> pd.DataFrame:
    origin_year = g["origin_date"].iloc[0][:4]
    cur = g[g["months_ahead"] == 0]
    year = cur["month"].iloc[0][:4] if len(cur) else origin_year
    return g[g["month"].str.startswith(year)]


def backtest_frame() -> pd.DataFrame:
    src = engine.parquet_source("forecast_month_backtest")
    if src is None:
        return pd.DataFrame()
    return engine.run_sql(f"""
        SELECT CAST(series AS VARCHAR) AS series, CAST(origin_date AS VARCHAR) AS origin_date, month,
               CAST(months_ahead AS INTEGER) AS months_ahead,
               CAST(forecast_net_sales_inr AS DOUBLE) AS f, CAST(actual_net_sales_inr AS DOUBLE) AS a,
               CAST(run_rate_inr AS DOUBLE) AS rr,
               CAST(lower_80_net_sales_inr AS DOUBLE) AS lo, CAST(upper_80_net_sales_inr AS DOUBLE) AS hi
        FROM read_parquet({src})
    """)


def backtest_scores(series: str = "network", last_origins: int = 12) -> "list[dict]":
    """WAPE / bias / band by months ahead over the last `last_origins`
    month-end origins (and the run-rate benchmark)."""
    bt = backtest_frame()
    if bt.empty:
        return []
    bt = bt[bt["series"] == series]
    keep = sorted(bt["origin_date"].unique())[-last_origins:]
    bt = bt[bt["origin_date"].isin(keep)]
    out = []
    for k, g in bt.groupby("months_ahead", sort=True):
        a = g["a"].to_numpy(float)
        sa = a.sum()
        f = g["f"].to_numpy(float)
        out.append({
            "monthsAhead": int(k), "origins": int(len(g)),
            "wape": _r(np.abs(f - a).sum() / sa * 100) if sa > 0 else None,
            "bias": _r((f - a).sum() / sa * 100) if sa > 0 else None,
            "runRateWape": _r(np.abs(g["rr"].to_numpy(float) - a).sum() / sa * 100) if sa > 0 else None,
            "band": _r(((a >= g["lo"].to_numpy(float) - 1e-6) & (a <= g["hi"].to_numpy(float) + 1e-6)).mean() * 100),
        })
    return out


def _sales_start() -> "str | None":
    """The first day the sales data covers (YYYY-MM-DD), or None."""
    src = engine.parquet_source("sales_sku_day")
    if src is None:
        return None
    out = engine.run_sql(f"SELECT CAST(min(date) AS VARCHAR) AS d FROM read_parquet({src})")
    d = out.iloc[0]["d"] if len(out) else None
    return str(d)[:10] if d is not None and not pd.isna(d) else None


def last_year_days(month: str, data_from: "str | None", data_to: str) -> int:
    """How many days of `month` a year earlier the sales data covers. A full
    month is its whole length; the month the data starts in, or the one it
    ends in, is a part month — and its total is not "the same month last
    year" for a whole month (4-Oct-2026: Oct 2027 read ₹75.0k, which was the
    one synced day of Oct 2026)."""
    ly = pd.Period(month, freq="M") - 12
    a, b = ly.start_time.normalize(), ly.end_time.normalize()
    lo = max(a, pd.Timestamp(data_from)) if data_from else a
    hi = min(b, pd.Timestamp(data_to))
    return max(int((hi - lo).days) + 1, 0)


def _rows(g: pd.DataFrame, data_from: "str | None" = None) -> "list[dict]":
    out = []
    for r in g.itertuples(index=False):
        row = {
            "month": r.month, "kind": r.kind, "monthsAhead": int(r.months_ahead),
            "daysInMonth": int(r.days_in_month), "daysActual": int(r.days_actual),
            "actual": _r(r.actual), "forecast": _r(r.forecast), "expected": _r(r.expected),
            "lower": _r(r.lower), "upper": _r(r.upper), "lastYear": _r(r.last_year),
            "calendarCovered": bool(r.calendar_covered),
            # expected orders (actual + forecast) and their 80% range; null without an orders forecast
            "expectedOrders": _r(r.expected_orders), "lowerOrders": _r(r.lower_orders), "upperOrders": _r(r.upper_orders),
        }
        if row["lastYear"] is not None:
            # ADDITIVE: the days the last-year figure covers, so a part month
            # is marked as one instead of read against a whole month.
            ly_days = last_year_days(r.month, data_from, r.origin_date[:10])
            ly_len = (pd.Period(r.month, freq="M") - 12).days_in_month
            row["lastYearDays"] = ly_days
            row["lastYearPartial"] = ly_days < ly_len
        out.append(row)
    return out


def tile() -> dict:
    """GET /data/v3/forecast/monthly — the "Next 12 months" view."""
    df = frame()
    data_from = _sales_start()
    series = []
    for name in ["network"] + [c for c in CHANNELS if c in set(df["series"])]:
        g = df[df["series"] == name]
        if g.empty:
            continue
        series.append({
            "series": name, "rows": _rows(g, data_from), "year": _sum(_year(g)), "next12": _sum(_next12(g)),
            "materialMonths": int(g["material_months"].iloc[0]),
        })
    net = df[df["series"] == "network"]
    uncovered = net[(net["kind"] != "actual") & (~net["calendar_covered"].astype(bool))]
    return {
        "origin": df["origin_date"].iloc[0], "method": df["method"].iloc[0],
        "year": _year(net)["month"].iloc[0][:4] if len(net) else None,
        "shortHistory": bool(int(net["material_months"].iloc[0]) < 12) if len(net) else None,
        "calendarFrom": uncovered["month"].iloc[0] if len(uncovered) else None,
        "series": series, "backtest": backtest_scores("network"),
    }


# ── registry functions ───────────────────────────────────────────────────────
def _series_filter(filters, metric: str, extra: "set[str]") -> "tuple[list[str] | None, dict]":
    series, other = None, {}
    for f in filters or []:
        col, op, val = f.get("column"), f.get("op", "eq"), f.get("value")
        if col not in {"channel"} | extra:
            raise MetricUnsupported(f"{metric} cannot be filtered by {col!r} (supported: channel, {', '.join(sorted(extra))})")
        if op not in ("eq", "in"):
            raise MetricUnsupported(f"{metric} supports eq / in filters only, not {op!r}")
        vals = [str(v) for v in (val if isinstance(val, list) else [val])]
        if col == "channel":
            bad = [v for v in vals if v not in CHANNELS + ("network",)]
            if bad:
                raise MetricUnsupported(f"{metric}: channel must be one of stores, web, not {bad[0]!r}")
            series = vals
        else:
            other[col] = vals
    return series, other


def _months_in_range(df: pd.DataFrame, date_range) -> pd.DataFrame:
    """An explicit {start, end} keeps the months that overlap it; relative
    windows (lastNDays, mtd, calendarMonths) describe the past and do not
    select forecast months — the call's month / year filter does."""
    dr = normalize_date_range(date_range) if date_range else None
    if not dr or not dr.get("start") or not dr.get("end"):
        return df
    ms = pd.to_datetime(df["month_start"])
    me = ms + pd.offsets.MonthEnd(0)
    return df[(me >= pd.Timestamp(dr["start"])) & (ms <= pd.Timestamp(dr["end"]))]


def _month_metric(col: str, metric: str, dimension, filters, date_range):
    """Grouped by month: one row per month of the current year and the next
    12. Grouped by channel, or scalar: the next 12 months' total — unless a
    month / year filter or an explicit {start, end} names the months."""
    dims = guard_dims(dimension, {"month", "channel"}, metric)
    series, other = _series_filter(filters, metric, {"month", "year"})
    df = frame()
    dr = normalize_date_range(date_range) if date_range else None
    explicit = bool(dr and dr.get("start") and dr.get("end"))
    df = _months_in_range(df, date_range)
    if "month" in other:
        df = df[df["month"].isin(other["month"])]
    if "year" in other:
        df = df[df["month"].str[:4].isin(other["year"])]
    if "month" not in dims and not (explicit or other):
        df = _next12(df)
    if "channel" in dims:
        keep = series or [c for c in CHANNELS if c in set(df["series"])]
    else:
        keep = series or ["network"]
    df = df[df["series"].isin(keep)]
    if dims:
        keys = ["month" if d == "month" else "series" for d in dims]
        out = []
        for k, g in df.groupby(keys, sort=True):
            k = k if isinstance(k, tuple) else (k,)
            row = {d: v for d, v in zip(dims, k)}
            row["value"] = _r(g[col].sum())
            out.append(row)
        return out
    return _r(df[col].sum()) if len(df) else None


def forecast_month_net_sales(dimension=None, filters=None, date_range=None):
    return _month_metric("expected", "forecast_month_net_sales", dimension, filters, date_range)


def forecast_month_lower_80(dimension=None, filters=None, date_range=None):
    return _month_metric("lower", "forecast_month_lower_80", dimension, filters, date_range)


def forecast_month_upper_80(dimension=None, filters=None, date_range=None):
    return _month_metric("upper", "forecast_month_upper_80", dimension, filters, date_range)


def forecast_year_net_sales(dimension=None, filters=None, date_range=None):
    """The current calendar year: actual to date + the forecast for the rest."""
    dims = guard_dims(dimension, {"channel"}, "forecast_year_net_sales")
    series, _ = _series_filter(filters, "forecast_year_net_sales", set())
    df = frame()
    if dims:
        keep = series or [c for c in CHANNELS if c in set(df["series"])]
        return [{"channel": s, "value": _sum(_year(df[df["series"] == s]))["expected"]} for s in keep]
    want = series or ["network"]
    return _r(sum(_sum(_year(df[df["series"] == s]))["expected"] or 0.0 for s in want))


def forecast_month_backtest_wape(dimension=None, filters=None, date_range=None):
    """WAPE of the monthly projection in its rolling-origin backtest (last 12
    month-end origins), by months ahead; scalar = 1 month ahead."""
    dims = guard_dims(dimension, {"months_ahead"}, "forecast_month_backtest_wape")
    ks = None
    for f in filters or []:
        if f.get("column") != "months_ahead" or f.get("op", "eq") not in ("eq", "in"):
            raise MetricUnsupported("forecast_month_backtest_wape can only be filtered by months_ahead (eq / in)")
        v = f.get("value")
        ks = [int(x) for x in (v if isinstance(v, list) else [v])]
    rows = backtest_scores("network")
    if not rows:
        raise MetricNotComputable("the monthly forecast has no backtest yet", UNBLOCKER)
    if dims:
        return [{"months_ahead": r["monthsAhead"], "value": r["wape"]} for r in rows
                if ks is None or r["monthsAhead"] in ks]
    k = (ks or [1])[0]
    hit = [r for r in rows if r["monthsAhead"] == k]
    return hit[0]["wape"] if hit else None


def forecast_month_orders(dimension=None, filters=None, date_range=None):
    """Expected orders per month (actual to date + forecast), as
    forecast_month_net_sales is for net sales; scalar = the next 12 months."""
    if not frame()["expected_orders"].notna().any():
        raise MetricNotComputable("the monthly forecast has no orders forecast", ORDERS_UNBLOCKER)
    return _month_metric("expected_orders", "forecast_month_orders", dimension, filters, date_range)


# ── the daily orders forecast (forecast_network_day / forecast_store_day) ───
# 4-Oct-2026: what the engine expects in orders over the coming days, and the
# AOV forecast. Default window: the published forward days (the next 30 after
# the last day of sales). An explicit {start, end} selects those days (past
# days carry the forecast each had the evening before); relative windows
# (lastNDays …) select past days the same way, anchored on the last day of
# sales. Filter days_ahead (lte / eq / in) to keep the first N forward days.
ORDERS_UNBLOCKER = ("an orders forecast (forecast_orders in the forecast tables: build_derived with order data — "
                    "footfall bills or online orders)")


def _orders_rows(level: str, date_range, days_ahead) -> pd.DataFrame:
    from date_window import resolve_window

    table = "forecast_network_day" if level == "network" else "forecast_store_day"
    src = _src(table)
    if not _has(table, "forecast_orders"):
        raise MetricNotComputable("this forecast has no orders forecast", ORDERS_UNBLOCKER)
    aov = "CAST(forecast_aov_inr AS DOUBLE)" if _has(table, "forecast_aov_inr") else "CAST(NULL AS DOUBLE)"
    sid = "'network'" if level == "network" else "CAST(store_id AS VARCHAR)"
    df = engine.run_sql(f"""
        SELECT CAST(CAST(date AS DATE) AS VARCHAR) AS date, {sid} AS store_id, CAST(horizon AS VARCHAR) AS horizon,
               CAST(forecast_orders AS DOUBLE) AS orders, CAST(forecast_net_sales_inr AS DOUBLE) AS net,
               {aov} AS aov
        FROM read_parquet({src}) WHERE forecast_orders IS NOT NULL ORDER BY 1, 2
    """)
    fwd = df[df["horizon"] == "forward"]
    first_fwd = fwd["date"].min() if len(fwd) else None
    if date_range:
        anchor = df[df["horizon"] == "backtest"]["date"].max()
        w = resolve_window(anchor, date_range) if isinstance(anchor, str) else None
        lo, hi = (w or (None, None))
        df = df[(df["date"] >= (lo or "0000")) & (df["date"] <= (hi or "9999"))]
    else:
        df = fwd
    if days_ahead is not None and first_fwd is not None:
        k = (pd.to_datetime(df["date"]) - pd.Timestamp(first_fwd)).dt.days + 1
        df = df[(df["horizon"] == "forward") & k.isin(days_ahead)]
    return df


def _orders_filters(filters, metric: str) -> "tuple[list[str] | None, list[int] | None]":
    stores, days = None, None
    for f in filters or []:
        col, op, val = f.get("column"), f.get("op", "eq"), f.get("value")
        if col == "store_id" and op in ("eq", "in"):
            stores = [str(v) for v in (val if isinstance(val, list) else [val])]
        elif col == "days_ahead" and op in ("eq", "in", "lte"):
            try:
                vals = [int(v) for v in (val if isinstance(val, list) else [val])]
            except (TypeError, ValueError):
                raise MetricUnsupported(f"{metric}: days_ahead must be whole days between 1 and 30")
            days = list(range(1, max(vals) + 1)) if op == "lte" else vals
        else:
            raise MetricUnsupported(f"{metric} can be filtered by store_id (eq / in) or days_ahead (eq / in / lte) only")
    return stores, days


def _orders_metric(metric: str, dimension, filters, date_range, value):
    dims = guard_dims(dimension, {"date", "store_id"}, metric)
    stores, days = _orders_filters(filters, metric)
    level = "store" if ("store_id" in dims or stores is not None) else "network"
    df = _orders_rows(level, date_range, days)
    if stores is not None:
        df = df[df["store_id"].isin(stores)]
    if dims:
        out = []
        for k, g in df.groupby(list(dims), sort=True):
            k = k if isinstance(k, tuple) else (k,)
            out.append({**dict(zip(dims, k)), "value": value(g)})
        return out
    return value(df) if len(df) else None


def forecast_orders(dimension=None, filters=None, date_range=None):
    """Expected orders: the sum of the daily orders forecast over the days
    (default: the next 30 days after the last day of sales)."""
    return _orders_metric("forecast_orders", dimension, filters, date_range,
                          lambda g: _r(g["orders"].sum()))


def forecast_aov(dimension=None, filters=None, date_range=None):
    """Expected AOV: the AOV forecast (network net sales per order, its own
    series), averaged over the days weighted by the orders forecast. Network
    only: the AOV is forecast for the network."""
    if "store_id" in (dimension or []) or any(f.get("column") == "store_id" for f in filters or []):
        raise MetricUnsupported("forecast_aov is forecast for the network only (no store_id)")

    def v(g):
        w = g["orders"].to_numpy(float)
        a = g["aov"].to_numpy(float)
        ok = np.isfinite(a) & np.isfinite(w)
        return _r(float((a[ok] * w[ok]).sum() / w[ok].sum())) if ok.any() and w[ok].sum() > 0 else None
    return _orders_metric("forecast_aov", dimension, filters, date_range, v)
