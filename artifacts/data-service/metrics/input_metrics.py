"""
v4 input metrics — the founder's daily-question layer, one row per physical
store plus a NETWORK row: did I have enough stock of what sells (in-stock
rate), enough variety and freshness on offer (new-SKU share), are the same
customers coming back (repeat-customer share), and the traffic/basket chain
that turns footfall into sales (footfall, conversion, average bill, items per
bill).

ONE computation, reused by both GET /data/v3/inputs/scorecard (the WIP
board's Input scorecard tiles) and the registry functions below (Ask Munim's
/data/metric) — compute_metric_table() is the single source; the endpoint
adds target/own-best/band/₹-gap presentation on top of the SAME numbers the
registry functions slice.

Baseline convention: EXACTLY agg_trading_day's weekday-matched rule
(artifacts/data-service/semantic/agg_trading_day.sql) — per grain member and
weekday, the median of the trailing 4 same-weekday values shifted by one, NaN
until two exist — never a second "weekday baseline" invented here.
Ratios are recomputed from windowed numerator/denominator sums, never
averaged (design law, docs/BOARD-DESIGN-GUIDELINES.md): a window's baseline
ratio is baseline-numerator-sum ÷ baseline-denominator-sum, exactly mirroring
how the actual ratio is windowed-numerator ÷ windowed-denominator.

Known, stated gap: repeat-customer share can only be computed at NETWORK
grain. fact_customer_visit.parquet (customer_id, date, sales) carries no
store_id — scripts/gen_customer_visits.py collapsed sales_line to
(customer_id, date) before store_id would have been available — so there is
no honest way to attribute a customer's visit to one physical store without
inventing a "home store = visited store" assumption the data does not
support. It is also a REVENUE share, not a BILLS share: the visits table has
no bill count, only summed sales per customer-day.
"""
from __future__ import annotations

from datetime import date as Date

import numpy as np
import pandas as pd

import brand as _brand
import sql_reduce
import v3
from date_window import resolve_window
from virtual_dims.customer import (
    CUSTOMER_TYPE_FRESH, CUSTOMER_TYPE_REPEAT, customer_type_from_first_purchase,
)

from metrics.errors import MetricNotComputable, MetricUnsupported, guard_dims

NEW_SKU_MAX_AGE_DAYS = 30  # same "new" floor product.py's _new_sku_share uses
BASELINE_LOOKBACK_WEEKS = 4  # agg_trading_day's ROWS BETWEEN 4 PRECEDING AND 1 PRECEDING

_RAW_COLS = [
    "net_sales_inr", "bills", "units", "cogs_inr",
    "visitors", "ranged_skus", "stockout_skus", "new_sku_sales_inr",
]


# ── shared helpers ───────────────────────────────────────────────────────────

def _weekday_baseline(df: pd.DataFrame, value_col: str) -> pd.Series:
    """Per-row baseline for value_col: median of the trailing 4 same-weekday
    values at the SAME store_id group, shifted so a day is never its own
    baseline. The plain form of agg_trading_day.baseline_inr's rule
    (semantic/agg_trading_day.sql) — without the level floor the sales
    baseline has had since 6-Oct-2026 (these input series carry no located
    level change of their own)."""
    wd = pd.to_datetime(df["date"]).dt.weekday
    return df.groupby([df["store_id"], wd])[value_col].transform(
        lambda s: s.shift(1).rolling(BASELINE_LOOKBACK_WEEKS, min_periods=2).median()
    )


def _window_sum(df: pd.DataFrame, days: int, cols: list[str], end: "str | None" = None) -> tuple[pd.DataFrame, str, str]:
    """Per-store_id sum of each column over the `days` days ending at `end`
    (default: the latest day on record). min_count=1 so "no baseline data
    yet" reads as NaN, never a false zero (a plain .sum() on an all-NaN group
    returns 0, which would look like a real reading of zero rather than "not
    enough history")."""
    latest = df["date"].max() if end is None else min(str(df["date"].max())[:10], end)
    start = (pd.Timestamp(latest) - pd.Timedelta(days=days - 1)).strftime("%Y-%m-%d")
    win = df[(df["date"] >= start) & (df["date"] <= latest)]
    g = win.groupby("store_id")
    out = pd.DataFrame({c: g[c].sum(min_count=1) for c in cols}).reset_index()
    return out, start, str(latest)[:10]


def _safe_div(n, d) -> float | None:
    if n is None or d is None or pd.isna(n) or pd.isna(d) or d == 0:
        return None
    return float(n) / float(d)


def pct_ratio(numerator: pd.Series, denominator: pd.Series) -> pd.Series:
    """numerator ÷ denominator x 100, elementwise, honest NaN wherever the
    denominator is 0 (never a division-by-zero crash, never a silent 0%).
    THE one ratio-recompute every metric below uses — a window's ratio is
    always windowed-numerator ÷ windowed-denominator, never an average of
    daily ratios (design law, docs/BOARD-DESIGN-GUIDELINES.md). In-stock rate
    is `100 - pct_ratio(stockout_skus, ranged_skus)`; conversion is
    `pct_ratio(bills, visitors)`; new-SKU share is
    `pct_ratio(new_sku_sales_inr, net_sales_inr)`; etc."""
    return numerator / denominator.where(denominator != 0) * 100


# ── the daily frame (store-day grain, physical stores + NETWORK) ───────────

def _new_sku_sales_by_store_day(phys, sku: pd.DataFrame) -> pd.DataFrame:
    """New-SKU sales per (day, physical store) — the numerator of new-SKU share.

    "New" is a rule about the SKU's launch date RELATIVE TO THE ROW'S DAY, so
    it cannot be pushed down as a filter on either table alone: dim_sku's 126
    launch dates ride into the statement as a VALUES CTE (a dimension table
    small enough to be a literal, which is why it does not need to be a file
    DuckDB can read). A SKU dim_sku does not name is dropped by the join —
    the same rows `launch_date > ...` left False on a NaT.
    """
    rows = [(str(r.sku_id), r.launch_date) for r in sku.itertuples()
            if pd.notna(r.launch_date)]
    if not rows:
        # No launch dates at all: no SKU is new. An empty frame in the merge's
        # own shape, not None — the caller has no second path to take.
        return pd.DataFrame({"date": pd.Series(dtype="object"),
                             "store_id": pd.Series(dtype="object"),
                             "new_sku_sales_inr": pd.Series(dtype="int64")})
    ids, id_params = sql_reduce.in_list(sorted(phys))
    values = ", ".join("(?, CAST(? AS DATE))" for _ in rows)
    params = [x for sid, day in rows for x in (sid, pd.Timestamp(day).date().isoformat())]
    return sql_reduce.frame("input metrics new-sku sales", "sales_sku_day", lambda ssd: (f"""
        WITH launch(sku_id, launch_date) AS (VALUES {values})
        SELECT substr(CAST(s.date AS VARCHAR), 1, 10) AS date, s.store_id,
               CAST(sum(s.net_sales_inr) AS BIGINT) AS new_sku_sales_inr
        FROM read_parquet({ssd}) s JOIN launch l ON l.sku_id = s.sku_id
        WHERE s.store_id IN {ids} AND l.launch_date > s.date - CAST(? AS INTEGER)
        GROUP BY 1, 2 ORDER BY 1, 2
    """, [*params, *id_params, NEW_SKU_MAX_AGE_DAYS]))


def _customer_type_daily_sales() -> pd.DataFrame:
    """Sales per (day, fresh|repeat) over the WHOLE visits fact, reduced in SQL.

    Same rule as `customer_type_from_first_purchase`: fresh = the visit's day
    IS the customer's `dim_customer.first_purchase_date` (which the publish
    step derives as min(date) over the fact), repeat otherwise; a customer
    missing from the dimension is repeat, the answer the LEFT JOIN gives.
    1,024,736 rows become ~1,080 without the fact ever entering pandas.
    """
    return sql_reduce.frame(
        "input metrics customer type daily", ("customer_visits", "dim_customer"),
        lambda cv, dc: (f"""
        SELECT date, customer_type, CAST(sum(sales) AS BIGINT) AS sales FROM (
            SELECT substr(CAST(v.date AS VARCHAR), 1, 10) AS date, v.sales,
                   CASE WHEN v.date = d.first_purchase_date THEN ? ELSE ? END AS customer_type
            FROM read_parquet({cv}) v
            LEFT JOIN read_parquet({dc}) d USING (customer_id)
        ) GROUP BY 1, 2 ORDER BY 1, 2
    """, [CUSTOMER_TYPE_FRESH, CUSTOMER_TYPE_REPEAT]))

def _base_daily_frame() -> pd.DataFrame:
    phys = sorted(v3._phys_store_ids())

    atd = v3.get_table("agg_trading_day")
    atd = atd[(atd.grain_level == "store") & (atd.store_id.isin(phys))]
    base = atd[["date", "store_id", "net_sales_inr", "bills", "units", "cogs_inr"]].copy()
    base["store_id"] = base["store_id"].astype(str)

    ff = v3.get_table("footfall")
    ff_day = ff.groupby(["date", "store_id"], as_index=False, observed=True).visitors.sum()
    ff_day["store_id"] = ff_day["store_id"].astype(str)
    base = base.merge(ff_day, on=["date", "store_id"], how="left")

    so = v3.get_table("agg_stockout_day")
    so = so[so["store_id"].astype(str).isin(phys)][["date", "store_id", "ranged_skus", "stockout_skus"]].copy()
    so["store_id"] = so["store_id"].astype(str)
    base = base.merge(so, on=["date", "store_id"], how="left")

    sku = v3.get_table("dim_sku")
    sku = sku[sku["is_current"].astype(bool)][["sku_id", "launch_date"]].copy()
    sku["launch_date"] = pd.to_datetime(sku["launch_date"])
    new_sku = _new_sku_sales_by_store_day(phys, sku)
    base = base.merge(new_sku, on=["date", "store_id"], how="left")

    for c in ["visitors", "ranged_skus", "stockout_skus", "new_sku_sales_inr"]:
        base[c] = base[c].fillna(0.0)

    net = base.groupby("date", as_index=False)[_RAW_COLS].sum()
    net["store_id"] = "NETWORK"
    daily = pd.concat([base[["date", "store_id"] + _RAW_COLS], net[["date", "store_id"] + _RAW_COLS]],
                       ignore_index=True)
    for c in _RAW_COLS:
        daily[f"{c}_baseline"] = _weekday_baseline(daily.sort_values("date"), c)
    return daily


# ── brand folders (MUNIM_BRAND_DIR) ──────────────────────────────────────────
# A Shopify brand's export carries the trading tables (agg_trading_day,
# sales_sku_day, dim_sku, the customer visits) but no door counter and, unless
# its stock is reliable, no agg_stockout_day. Legacy PilotStore has both, and its
# frame above is untouched. For a brand the frame is built from what is there:
# the trading-side ratios (avg bill, items per bill, new-SKU share, repeat
# share) compute, and a ratio whose table is absent is NaN in the frame and
# NOT_COMPUTABLE through the registry — never a 0 from a filled-in gap.

# What a person would act on to make each missing input computable.
_UNBLOCKERS = {
    "footfall": "A door-counter (footfall) feed per store — an online brand has no footfall",
    "agg_stockout_day": "Reliable per-location stock counts (agg_stockout_day)",
    "customer_visits": "Customer ids on orders (Shopify protected customer data)",
}


def _has_rows(table: str) -> bool:
    """True when the v3 table exists as a file with at least one row."""
    path = v3.table_path(table)
    if path is None:
        return False
    import pyarrow.parquet as pq
    try:
        return pq.ParquetFile(path).metadata.num_rows > 0
    except Exception:
        return False


def _require_brand_table(table: str, metric: str) -> None:
    """Brand mode only: refuse, with the unblocker, a metric whose table the
    brand's export does not hold. A no-op in legacy mode."""
    if _brand.current() is not None and not _has_rows(table):
        raise MetricNotComputable(
            f"{metric} needs {table}, which this brand's data does not include", _UNBLOCKERS[table])


def _brand_base_daily_frame() -> pd.DataFrame:
    """The brand folder's store-day frame: the SELLING stores (agg_trading_day's
    store grain — a Shopify brand's online store, not its stock locations) plus
    a NETWORK row. visitors / ranged_skus / stockout_skus stay NaN when their
    table is absent (min_count=1 keeps the NETWORK sum NaN too)."""
    atd = v3.get_table("agg_trading_day")
    atd = atd[atd.grain_level == "store"]
    base = atd[["date", "store_id", "net_sales_inr", "bills", "units", "cogs_inr"]].copy()
    base["store_id"] = base["store_id"].astype(str)
    sell = sorted(base["store_id"].unique())

    if _has_rows("footfall"):
        ff = v3.get_table("footfall")
        ff_day = ff.groupby(["date", "store_id"], as_index=False, observed=True).visitors.sum()
        ff_day["store_id"] = ff_day["store_id"].astype(str)
        base = base.merge(ff_day, on=["date", "store_id"], how="left")
        base["visitors"] = base["visitors"].fillna(0.0)
    else:
        base["visitors"] = np.nan

    so_net = None
    if _has_rows("agg_stockout_day"):
        so = v3.get_table("agg_stockout_day")[["date", "store_id", "ranged_skus", "stockout_skus"]].copy()
        so["store_id"] = so["store_id"].astype(str)
        so = so[so["store_id"].isin(set(sell) | set(v3._phys_store_ids()))]
        # Stock sits at locations, sales at the selling store: the network
        # counts are every location's, the store rows only where ids match.
        so_net = so.groupby("date", as_index=False)[["ranged_skus", "stockout_skus"]].sum()
        base = base.merge(so[so["store_id"].isin(sell)], on=["date", "store_id"], how="left")
    else:
        base["ranged_skus"] = np.nan
        base["stockout_skus"] = np.nan

    sku = v3.get_table("dim_sku")
    sku = sku[sku["is_current"].astype(bool)][["sku_id", "launch_date"]].copy()
    sku["launch_date"] = pd.to_datetime(sku["launch_date"])
    base = base.merge(_new_sku_sales_by_store_day(sell, sku), on=["date", "store_id"], how="left")
    base["new_sku_sales_inr"] = base["new_sku_sales_inr"].fillna(0.0)

    net = base.groupby("date", as_index=False)[_RAW_COLS].sum(min_count=1)
    if so_net is not None:
        net = net.drop(columns=["ranged_skus", "stockout_skus"]).merge(so_net, on="date", how="left")
    net["store_id"] = "NETWORK"
    daily = pd.concat([base[["date", "store_id"] + _RAW_COLS], net[["date", "store_id"] + _RAW_COLS]],
                      ignore_index=True)
    for c in _RAW_COLS:
        daily[f"{c}_baseline"] = _weekday_baseline(daily.sort_values("date"), c)
    return daily


def _customer_network_daily() -> pd.DataFrame:
    """NETWORK-only daily frame: repeat vs total customer-identified sales,
    via the customer_type virtual dimension (fresh/repeat), which reads each
    customer's first purchase date from dim_customer — the publish step derives
    that attribute as min(date) over the visit fact, so the split here is the
    same one the executor gives a windowed call and cannot drift with the
    window."""
    daily = _customer_type_daily_sales()
    pivot = daily.pivot(index="date", columns="customer_type", values="sales").fillna(0.0).reset_index()
    for c in ("fresh", "repeat"):
        if c not in pivot.columns:
            pivot[c] = 0.0
    pivot["repeat_sales_inr"] = pivot["repeat"]
    pivot["total_sales_inr"] = pivot["fresh"] + pivot["repeat"]
    pivot["store_id"] = "NETWORK"
    pivot = pivot[["date", "store_id", "repeat_sales_inr", "total_sales_inr"]]
    for c in ["repeat_sales_inr", "total_sales_inr"]:
        pivot[f"{c}_baseline"] = _weekday_baseline(pivot.sort_values("date"), c)
    return pivot


# ── the one computation ──────────────────────────────────────────────────────

def compute_metric_table(days: int = 7, date_range=None) -> tuple[pd.DataFrame, str, str]:
    """Per store_id (11 physical + NETWORK): current-window and
    weekday-matched-baseline-window value for every input metric, plus the
    raw sales/bills/units/margin the ₹-gap math needs. Ratios are recomputed
    from windowed sums, never averaged.

    `date_range` (the executor's grammar, optional): any window the grammar
    expresses — a calendar month, an offset, start/end — resolved against the
    latest day on record. Every column, the baselines included, is per day,
    so a window is just a different run of days. Without it: the trailing
    `days` days, exactly as before."""
    daily = _brand_base_daily_frame() if _brand.current() is not None else _base_daily_frame()
    end_at = None
    if date_range:
        window = resolve_window(str(daily["date"].max())[:10], date_range)
        if window and window[1]:
            w_start = window[0] or str(daily["date"].min())[:10]
            end_at = min(window[1], str(daily["date"].max())[:10])
            days = (Date.fromisoformat(end_at) - Date.fromisoformat(w_start)).days + 1
    win, start, end = _window_sum(daily, days, _RAW_COLS + [f"{c}_baseline" for c in _RAW_COLS], end_at)

    cust_cols = ["repeat_sales_inr", "total_sales_inr", "repeat_sales_inr_baseline", "total_sales_inr_baseline"]
    if _brand.current() is not None and not _has_rows("customer_visits"):
        # A brand whose orders carry no customer ids: repeat share is NaN
        # (NOT_COMPUTABLE through the registry), the other inputs still compute.
        for c in cust_cols:
            win[c] = np.nan
    else:
        cust = _customer_network_daily()
        cust_win, _, _ = _window_sum(cust, days, cust_cols, end_at)
        win = win.merge(cust_win, on="store_id", how="left")

    out = pd.DataFrame({"store_id": win["store_id"]})
    out["net_sales_current"] = win["net_sales_inr"]
    out["bills_current"] = win["bills"]
    out["units_current"] = win["units"]
    out["visitors_current"] = win["visitors"]
    out["margin_pct_current"] = 100 - pct_ratio(win["cogs_inr"], win["net_sales_inr"])

    out["footfall_current"] = win["visitors"]
    out["footfall_baseline"] = win["visitors_baseline"]

    out["conversion_current"] = pct_ratio(win["bills"], win["visitors"])
    out["conversion_baseline"] = pct_ratio(win["bills_baseline"], win["visitors_baseline"])

    out["avg_bill_current"] = win["net_sales_inr"] / win["bills"].where(win["bills"] != 0)
    out["avg_bill_baseline"] = win["net_sales_inr_baseline"] / win["bills_baseline"].where(win["bills_baseline"] != 0)

    out["items_per_bill_current"] = win["units"] / win["bills"].where(win["bills"] != 0)
    out["items_per_bill_baseline"] = win["units_baseline"] / win["bills_baseline"].where(win["bills_baseline"] != 0)

    out["in_stock_rate_current"] = 100 - pct_ratio(win["stockout_skus"], win["ranged_skus"])
    out["in_stock_rate_baseline"] = 100 - pct_ratio(win["stockout_skus_baseline"], win["ranged_skus_baseline"])

    out["new_sku_share_current"] = pct_ratio(win["new_sku_sales_inr"], win["net_sales_inr"])
    out["new_sku_share_baseline"] = pct_ratio(win["new_sku_sales_inr_baseline"], win["net_sales_inr_baseline"])

    out["repeat_share_current"] = pct_ratio(win["repeat_sales_inr"], win["total_sales_inr"])
    out["repeat_share_baseline"] = pct_ratio(win["repeat_sales_inr_baseline"], win["total_sales_inr_baseline"])
    # Only NETWORK carries a real value — see the module docstring's gap note.
    out.loc[out["store_id"] != "NETWORK", ["repeat_share_current", "repeat_share_baseline"]] = np.nan

    return out.replace([np.inf, -np.inf], np.nan), start, end


# ── registry functions (Ask Munim's /data/metric) ────────────────────────────
# Each returns the CURRENT-window value only (dimension=["store_id"] slices
# it), same convention as every other registry metric — the baseline/target/
# band presentation lives in the /inputs/scorecard endpoint, on top of this
# SAME table.

def _n_days(date_range) -> int:
    dr = date_range or {"lastNDays": 7}
    n = dr.get("lastNDays")
    return int(n) if n else 7


def _table(date_range):
    """compute_metric_table over the window asked for. A plain trailing
    lastNDays window is computed and echoed exactly as it always was; any
    other form (calendarMonths, an offset, start/end) is computed over its
    own days and the window it covered is reported back (metrics/coverage.py),
    so the answer is labelled with the dates it is for. Until 2-Oct a calendar
    month fell through to the 7-day default and came back labelled as the
    month (the brand re-run's "81.0% repeat share in August" was 7 days)."""
    from metrics import coverage as _coverage
    dr = date_range or {"lastNDays": 7}
    if not [k for k, v in dr.items() if k != "lastNDays" and v not in (None, 0, False)]:
        return compute_metric_table(_n_days(dr))
    t, start, end = compute_metric_table(_n_days(dr), date_range=dr)
    _coverage.report({"start": start, "end": end})
    return t, start, end


def _emit(table: pd.DataFrame, col: str, dimension, filters, metric: str, network_only: bool = False):
    if filters:
        raise MetricUnsupported(f"{metric} does not support filters yet (only dimension=['store_id'])")
    dims = guard_dims(dimension, {"store_id"}, metric)
    if dims:
        if network_only:
            raise MetricUnsupported(f"{metric} is only computable at network grain — see the module's stated gap")
        rows = table[table["store_id"] != "NETWORK"]
        return [{"store_id": r.store_id, "value": None if pd.isna(getattr(r, col)) else float(getattr(r, col))}
                for r in rows.itertuples()]
    row = table[table["store_id"] == "NETWORK"]
    if row.empty or pd.isna(row[col].iloc[0]):
        return None
    return float(row[col].iloc[0])


def footfall(dimension=None, filters=None, date_range=None):
    _require_brand_table("footfall", "footfall")
    t, _, _ = _table(date_range)
    return _emit(t, "footfall_current", dimension, filters, "footfall")


def conversion_rate(dimension=None, filters=None, date_range=None):
    _require_brand_table("footfall", "conversion_rate")
    t, _, _ = _table(date_range)
    return _emit(t, "conversion_current", dimension, filters, "conversion_rate")


def avg_bill_value_v4(dimension=None, filters=None, date_range=None):
    t, _, _ = _table(date_range)
    return _emit(t, "avg_bill_current", dimension, filters, "avg_bill_value_v4")


def items_per_bill(dimension=None, filters=None, date_range=None):
    t, _, _ = _table(date_range)
    return _emit(t, "items_per_bill_current", dimension, filters, "items_per_bill")


def in_stock_rate(dimension=None, filters=None, date_range=None):
    _require_brand_table("agg_stockout_day", "in_stock_rate")
    t, _, _ = _table(date_range)
    return _emit(t, "in_stock_rate_current", dimension, filters, "in_stock_rate")


def new_sku_share_v4(dimension=None, filters=None, date_range=None):
    t, _, _ = _table(date_range)
    return _emit(t, "new_sku_share_current", dimension, filters, "new_sku_share_v4")


def repeat_customer_share(dimension=None, filters=None, date_range=None):
    _require_brand_table("customer_visits", "repeat_customer_share")
    t, _, _ = _table(date_range)
    return _emit(t, "repeat_share_current", dimension, filters, "repeat_customer_share", network_only=True)


def repeat_customer_count_share(dimension=None, filters=None, date_range=None):
    """Repeat customers as a share of CUSTOMERS (fix 2, 6-Oct-2026, PilotStore
    Ask s4). `repeat_customer_share` is a share of SALES at customer-day grain
    (repeat visits' sales ÷ identified sales — 8.0% on the last 30 days to
    1 Oct 2026), and its visit segments count a customer once per segment
    (185 + 3,047 > 3,165 customers). This is the head count: of the DISTINCT
    identified customers who bought in the window, the share who had bought on
    an earlier day — before the window or earlier inside it (183 of 3,165 =
    5.8%). A visit is one customer-day, so two orders on one day are one visit,
    the same grain as the sales share. "Earlier" means on record: a customer
    whose earlier purchases predate the data history counts as new
    (history_from says where the record starts).

    One row: customers, repeat_customers, value (the %), window_from/to,
    history_from. Default window: the last 30 days. Network grain; no
    dimension or filter."""
    import engine
    from metrics import coverage as _coverage

    metric = "repeat_customer_count_share"
    guard_dims(dimension, set(), metric)
    if filters:
        raise MetricUnsupported(f"{metric} does not support filters")
    if _brand_flag("has_customer_ids") is False:
        raise MetricNotComputable(f"{metric} needs customer ids on orders", _UNBLOCKERS["customer_visits"])
    _require_brand_table("customer_visits", metric)
    src = engine.parquet_source("fact_customer_visit")
    if src is None:
        raise MetricNotComputable(f"{metric} needs fact_customer_visit", _UNBLOCKERS["customer_visits"])
    bounds = engine.run_sql(
        f"SELECT CAST(min(CAST(date AS DATE)) AS VARCHAR) lo, CAST(max(CAST(date AS DATE)) AS VARCHAR) hi FROM read_parquet({src})"
    ).iloc[0]
    lo, latest = bounds["lo"], bounds["hi"]
    if not isinstance(latest, str):
        return None
    dr = date_range or {"lastNDays": 30}
    start, end = resolve_window(latest, dr) or (None, None)
    start, end = start or lo, end or latest
    row = engine.run_sql(
        f"""
        WITH v AS (SELECT customer_id, CAST(date AS DATE) d FROM read_parquet({src}) WHERE customer_id IS NOT NULL),
             first_day AS (SELECT customer_id, min(d) AS fd FROM v GROUP BY 1),
             inwin AS (SELECT DISTINCT customer_id, d FROM v WHERE d BETWEEN CAST(? AS DATE) AND CAST(? AS DATE))
        SELECT count(DISTINCT i.customer_id) AS customers,
               count(DISTINCT i.customer_id) FILTER (WHERE i.d > f.fd) AS repeat_customers
        FROM inwin i JOIN first_day f USING (customer_id)
        """,
        [start, end],
    ).iloc[0]
    customers, repeat = int(row["customers"] or 0), int(row["repeat_customers"] or 0)
    _coverage.report({"start": start, "end": end})
    return [{
        "window_from": start, "window_to": end, "history_from": lo,
        "customers": customers, "repeat_customers": repeat,
        "value": round(100.0 * repeat / customers, 2) if customers else None,
    }]


# ── customers who came back (2-Oct-2026) ─────────────────────────────────────
# "How many of last month's customers came back?" — a cohort question no
# mask→group→aggregate spec can express: it needs the customers of ONE window
# and their visits in the NEXT one. The 2-Oct brand eval found Ask answering it
# as in-month repeat customers instead (and summing overlapping segments).

def _brand_flag(name: str) -> "bool | None":
    """capabilities.json's flags[name] for the loaded brand; None in legacy
    mode or when the file or flag is absent."""
    b = _brand.current()
    if b is None or not b.capabilities_path.exists():
        return None
    import json
    try:
        v = json.loads(b.capabilities_path.read_text(encoding="utf-8")).get("flags", {}).get(name)
    except (OSError, ValueError):
        return None
    return v if isinstance(v, bool) else None


def _follow_up_window(start: str, end: str, date_range) -> "tuple[str, str]":
    """The period right after the cohort window, the same size: the next N
    calendar months for a calendarMonths window, else the next equal run of
    days. Not yet clamped to the data edge."""
    from datetime import timedelta
    from date_window import _add_months, _month_end, normalize_date_range
    end_d = Date.fromisoformat(end)
    dr = normalize_date_range(date_range) or {}
    if dr.get("calendarMonths"):
        first = end_d + timedelta(days=1)
        last = _month_end(_add_months(first, int(dr["calendarMonths"]) - 1))
        return first.isoformat(), last.isoformat()
    days = (end_d - Date.fromisoformat(start)).days + 1
    return (end_d + timedelta(days=1)).isoformat(), (end_d + timedelta(days=days)).isoformat()


def customers_came_back(dimension=None, filters=None, date_range=None):
    """Of the distinct identified customers who bought in the window (the
    cohort), how many bought again in the period right after it — the next
    calendar month(s) for a calendarMonths window, else the next equal run of
    days — clamped to the latest day on record. One row: cohort_customers,
    came_back, came_back_pct, and the two windows' dates (follow_up_partial
    when the data ends inside the follow-up period). Default window: the last
    complete calendar month. Network grain; no dimension or filter."""
    import engine
    from metrics import coverage as _coverage

    metric = "customers_came_back"
    guard_dims(dimension, set(), metric)
    if filters:
        raise MetricUnsupported(f"{metric} does not support filters")
    if _brand_flag("has_customer_ids") is False:
        raise MetricNotComputable(f"{metric} needs customer ids on orders", _UNBLOCKERS["customer_visits"])
    _require_brand_table("customer_visits", metric)
    src = engine.parquet_source("fact_customer_visit")
    if src is None:
        raise MetricNotComputable(f"{metric} needs fact_customer_visit", _UNBLOCKERS["customer_visits"])
    bounds = engine.run_sql(
        f"SELECT CAST(min(CAST(date AS DATE)) AS VARCHAR) lo, CAST(max(CAST(date AS DATE)) AS VARCHAR) hi FROM read_parquet({src})"
    ).iloc[0]
    lo, latest = bounds["lo"], bounds["hi"]
    if not isinstance(latest, str):
        return None
    dr = date_range or {"calendarMonths": 1}
    start, end = resolve_window(latest, dr) or (None, None)
    start, end = start or lo, end or latest
    if end >= latest:
        raise MetricNotComputable(
            f"{metric}: the window ends on the latest day on record ({latest}), so no later visit can exist yet",
            "a window that ends before the latest day — e.g. last month (calendarMonths 1) or the 7 days before last week",
        )
    f_lo, f_hi = _follow_up_window(start, end, dr)
    partial = f_hi > latest
    f_hi = min(f_hi, latest)
    row = engine.run_sql(
        f"""
        WITH v AS (SELECT customer_id, CAST(CAST(date AS DATE) AS VARCHAR) d FROM read_parquet({src}) WHERE customer_id IS NOT NULL),
             cohort AS (SELECT DISTINCT customer_id FROM v WHERE d BETWEEN ? AND ?),
             back AS (SELECT DISTINCT customer_id FROM v WHERE d BETWEEN ? AND ?)
        SELECT (SELECT count(*) FROM cohort) AS cohort_customers,
               (SELECT count(*) FROM cohort JOIN back USING (customer_id)) AS came_back
        """,
        [start, end, f_lo, f_hi],
    ).iloc[0]
    cohort, back = int(row["cohort_customers"]), int(row["came_back"])
    _coverage.report({"start": start, "end": end})
    return [{
        "cohort_from": start, "cohort_to": end,
        "follow_up_from": f_lo, "follow_up_to": f_hi, "follow_up_partial": partial,
        "history_from": lo,
        "cohort_customers": cohort, "came_back": back,
        "came_back_pct": round(100.0 * back / cohort, 1) if cohort else None,
        "value": back,
    }]
