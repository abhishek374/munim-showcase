"""
Munim Data Service — FastAPI

One universe: data/v3 (parquet/CSV star schema, loaded by v3.py's _V3Cache).
This module owns the generic metric executor (POST /data/metric), the pulse /
prompt endpoints built on it, the data-version middleware, and mounts the
board routers (v3.py, product.py, web_flow_routes.py, input_metrics_routes.py).
The legacy flat-CSV universe (data/*.csv, reader.DataCache, /data/network/*
and friends) was retired on 8-Sep-2026 — see v3.py's module docstring.

PORT:  DATA_SERVICE_PORT env var (default 8091)
Cache: CACHE_TTL_HOURS env var (default 24; set to 1 for hourly)
Data:  DATA_V3_DIR env var (default <workspace>/data/v3)
"""

import contextlib
import hashlib
import logging
import math
import os
import threading
import time
from datetime import date as Date, timedelta
from pathlib import Path

import pandas as pd
from fastapi import Body, FastAPI, Header, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response

import config as _config
import brand as _brand
import data_incidents as _data_incidents
import layers as _layers
import manifest as _manifest
import v3 as _v3
from v3 import (
    router as v3_router,
    inv_router as v3_inventory_router,
    has_table as v3_has_table,
    get_table as v3_get_table,
)
from product import prod_router as v3_product_router
from web_flow_routes import web_flow_router
from input_metrics_routes import inputs_router
import metric_registry
import engine
import metric_sql
import anomaly_gate
import change_points
import l0
import dimension_profile
import event_effect
import derived_query
import table_profile
import uploads
import value_search
from metrics.errors import MetricUnsupported
from metrics import coverage as _coverage
from date_window import (DateRangeError, anchor_day, normalize_date_range, resolve_window, set_data_edge_provider,
                         snapshot_date_range, snapshot_series_requested, week_readings, window_meta)
from virtual_dims.customer import customer_type_from_first_purchase

log = logging.getLogger("data-service")

# ── App setup ─────────────────────────────────────────────────────────────────

app = FastAPI(title="Munim Data Service", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Per-request timing (additive, 2026-09-08 — for the Ask latency battery, see
# eval/ask-munim/README.md). No-ops onto the response shape: adds one response
# header and one INFO log line per request so a run's data-side time can be
# summed from the service log (`grep "timing path=" data-service.log`)
# without threading a stopwatch through every handler. Scoped to its own
# logger only — the service otherwise relies on uvicorn's own logging setup
# (uvicorn.run(..., reload=True) below), so a global logging.basicConfig()
# here would clobber uvicorn's handlers/formatters. If nothing else has
# attached a handler by the time this module loads (e.g. running main.py
# directly rather than through uvicorn), attach a minimal one so the timing
# line isn't silently dropped.
_timing_logger = logging.getLogger("munim.timing")
_timing_logger.setLevel(logging.INFO)
if not logging.getLogger().hasHandlers():
    _timing_logger.addHandler(logging.StreamHandler())
    _timing_logger.propagate = False


@app.middleware("http")
async def add_process_time_header(request: Request, call_next):
    t0 = time.perf_counter()
    response = await call_next(request)
    elapsed_ms = (time.perf_counter() - t0) * 1000
    response.headers["X-Process-Time-Ms"] = f"{elapsed_ms:.1f}"
    _timing_logger.info("timing path=%s ms=%.1f", request.url.path, elapsed_ms)
    return response

# Board routers — every one reads the v3 universe through v3.py's _V3Cache.
app.include_router(v3_router)
app.include_router(v3_inventory_router)
app.include_router(v3_product_router)
app.include_router(web_flow_router)
app.include_router(inputs_router)


def _warm_journeys_cache() -> None:
    """Build the Journeys tile's compact per-session table (metrics/web_flow.
    py's _journey_session_compact) once, in the background, right after the
    process starts — added 2026-09-05 when the endpoint's first-ever build
    (fact_web_event read + sort/shift + per-session table, ~10s measured on a
    developer laptop) was found to not finish within the deployed dev
    data-service's 45s upstream timeout on a small Fly VM, failing the
    web-flow board's materialization refresh. Every request after this one
    build (any days/events/compare/breakdown combination) is a sub-second
    filter over the cached table — see that function's own docstring. A
    failure here (e.g. data/v3/fact_web_event.parquet missing in some dev
    environment) is swallowed: the first real request just builds it the slow
    way, exactly as before this warm-up existed — this thread only ever makes
    things faster, never required for correctness."""
    try:
        from metrics import web_flow as _web

        _web.warm_journey_frames()
    except Exception:
        pass


def _warm_web_flow_cache() -> None:
    """Build the Web Flow board's other heavy shared frames (Search/Payments/
    Mobile/Product/RCA — the SAME journeys-perf pattern applied to the rest
    of metrics/web_flow.py, 2026-09-05 round 2) once, in the background, at
    startup — same rationale as _warm_journeys_cache: these frames' first
    build after a data-version change is the one that was blowing past the
    deployed dev data-service's ~45-60s upstream timeout on a small Fly VM
    (funnel_revenue_exposure/funnel_stage_table's shared _enriched_funnel_
    events, Search's _search_funnel_frame, Payments' _payment_attempt_frame/
    _payment_funnel_frame, Mobile's _error_session_frame, Product's
    _sku_funnel_frame). Every request after this one build is a cache hit —
    see each frame's own docstring. WHICH frames those are is
    web_flow.warm_board_frames' decision, not this file's: it uses the SAME
    args /summary, /rca, /search, /payment-funnel and /mobile-experience
    actually call with, and skips the builders that answer from SQL under
    METRIC_ENGINE=duckdb — warming one of those would build the very 3.3M-row
    frame the engine exists to avoid and hold it for the process lifetime. A
    failure here (e.g. a v3 file missing in some dev environment) is
    swallowed: the first real request just builds it the slow way, exactly as
    before this warm-up existed — this thread only ever makes things faster,
    never required for correctness."""
    try:
        from metrics import web_flow as _web

        _web.warm_board_frames()
    except Exception:
        pass


def _warm_all_caches() -> None:
    """One warm-up thread, web-flow frames first, then journeys — SEQUENTIAL
    since 7-Sep-2026. The two used to run as parallel threads; building both
    heavy frame sets at once put the boot-time RSS peak ~1.4GB above the
    settled warm figure (2.6GB peak vs 1.2GB settled, scripts/mem_probe.py),
    and it is the PEAK that OOM-kills a Fly machine, not the settled number.
    Sequential costs nothing that matters: total warm time is the same, and
    the journeys build now starts ~20s later instead of at t=0."""
    _warm_web_flow_cache()
    _warm_journeys_cache()


@app.on_event("startup")
def _startup_warm_caches() -> None:
    # One line, once, if a deployment still pins METRIC_ENGINE. The variable
    # is accepted and ignored for this release rather than rejected — see
    # engine.warn_if_engine_pinned.
    engine.warn_if_engine_pinned()
    threading.Thread(target=_warm_all_caches, daemon=True, name="web-flow-warmup").start()


# ── Helpers ───────────────────────────────────────────────────────────────────

def date_label(d: Date) -> str:
    """Format as '8 Aug 2026' — no zero-padded day.

    Built by hand rather than with strftime("%-d"): the no-pad flag is a glibc
    extension that raises ValueError on Windows (which wants "%#d"). Neither is
    portable, so the day is interpolated directly.
    """
    return f"{d.day} {d.strftime('%b %Y')}"

# ── Pulse / prompt endpoints on the v3 universe ───────────────────────────────
# The JSON shapes the WhatsApp + digest report path (api-server
# pulse/data-service-adapter.ts) and Ask's prompt snapshot (pipeline-steps.ts,
# stores.ts, dimension-resolver.ts) read. On 8-Sep-2026 the legacy CSV
# universe (data/*.csv, reader.DataCache) was retired and the /data/network/*,
# /data/stores*, /data/drops*, /data/inventory/aging and /data/categories/sales
# handlers were replaced by these — same shapes, v3 numbers. Nothing below is
# computed a second way:
#   sales / bills / baseline — the v4_trading_day specs: agg_trading_day at
#       grain_level = store; baseline_inr is the weekday-matched median the
#       Sales board tiles and Ask's v4_trading_day.baseline read.
#   inventory figures — metric_registry (capital_in_stock, frozen_capital,
#       dead_stock_value, stockouts_on_sellers, days_of_cover): the Inventory &
#       Cash board's own functions, so a pulse can never disagree with a tile.
#   drops — agg_drop_status + drop_daily, the Product board's tables.
#   categories — sales_sku_day through the executor's own one-hop join to
#       dim_sku, exactly what a "sales by category" Ask call runs.
# Everything is an orchestration of _run_spec / registry calls; no bespoke
# pandas aggregation of a fact table lives here.

_V3_STORE_GRAIN = [{"column": "grain_level", "op": "eq", "value": "store"}]
_V3_SALES_SPEC = {"kind": "simple", "table": "agg_trading_day", "aggregation": "SUM", "column": "net_sales_inr", "filters": _V3_STORE_GRAIN}
_V3_BILLS_SPEC = {"kind": "simple", "table": "agg_trading_day", "aggregation": "SUM", "column": "bills", "filters": _V3_STORE_GRAIN}
_V3_BASELINE_SPEC = {"kind": "simple", "table": "agg_trading_day", "aggregation": "SUM", "column": "baseline_inr", "filters": _V3_STORE_GRAIN}
_V3_AVG_BILL_SPEC = {"kind": "ratio", "numerator": _V3_SALES_SPEC, "denominator": _V3_BILLS_SPEC}
# Bills and ATV have no precomputed baseline column; their weekday-matched
# baseline is the executor's own convention (median over the same weekday in
# the trailing 28 days — the rule v4_trading_day's prose describes and
# baseline_inr was generated with).
_V3_BILLS_BASELINE_SPEC = {"kind": "simple", "table": "agg_trading_day", "aggregation": "MEDIAN", "column": "bills", "filters": _V3_STORE_GRAIN, "sameWeekdayWindowDays": 28}
_V3_ATV_BASELINE_SPEC = {"kind": "simple", "table": "agg_trading_day", "aggregation": "MEDIAN", "column": "atv", "filters": _V3_STORE_GRAIN, "sameWeekdayWindowDays": 28}
_V3_CATEGORY_SALES_SPEC = {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "net_sales_inr"}
_V3_CATEGORY_JOIN = {"table": "dim_sku", "on": "sku_id", "select": ["category"]}
# baseline_inr is the median of the 4 prior same weekdays since the member's
# last located level change (semantic/agg_trading_day.sql, derived_sales
# .level_floors) — what "baselineDays" reports when a baseline exists.
_V3_BASELINE_WINDOW_DAYS = 4


def _pct(actual, baseline):
    """(actual − baseline) / baseline × 100 to 1 dp; None when there is no
    usable baseline — never a plausible 0% a consumer could read as flat."""
    if baseline is None or not isinstance(baseline, (int, float)) or not math.isfinite(baseline) or baseline == 0:
        return None
    if actual is None:
        return None
    return round((actual - baseline) / baseline * 100, 1)


def _finite(v):
    return v if isinstance(v, (int, float)) and math.isfinite(v) else None


def _v3_latest_day() -> str:
    return str(v3_get_table("agg_trading_day")["date"].max())


def _v3_store_dim() -> pd.DataFrame:
    st = v3_get_table("dim_store")
    return st[st["is_current"].astype(bool)]


def _month_meta(d: Date) -> dict:
    next_month = d.replace(day=28) + timedelta(days=4)
    return {
        "reportMonth": d.strftime("%Y-%m"),
        "reportDateLabel": date_label(d),
        "baselineWeekday": d.strftime("%A"),
        "dayOfMonth": d.day,
        "daysInMonth": (next_month - timedelta(days=next_month.day)).day,
    }


def _by_store(spec: dict, date_range) -> dict:
    return {r["store_id"]: r["value"] for r in (_run_spec(spec, ["store_id"], [], date_range) or [])}


def _hour_label(h: int) -> str:
    """'10–11 am', '11 am–12 pm', '12–1 pm', '5–6 pm' — the label convention
    the hourly pacing card has always shown."""
    def part(x):
        return (12 if x % 12 == 0 else x % 12), ("am" if x < 12 else "pm")
    (s, s_sfx), (e, e_sfx) = part(h), part(h + 1)
    if s_sfx == e_sfx:
        return f"{s}–{e} {s_sfx}"
    return f"{s} {s_sfx}–{e} {e_sfx}"


@app.get("/data/v3/pulse/network-summary")
def v3_pulse_network_summary():
    """Network read of the latest trading day — R1 Morning Brief and the date
    header every other report card borrows. Store-grain agg_trading_day rows
    (physical stores + web), so the total is the Sales board's network line."""
    yesterday = _v3_latest_day()
    d = Date.fromisoformat(yesterday)
    day = {"start": yesterday, "end": yesterday}

    total_sales = int(_run_spec(_V3_SALES_SPEC, [], [], day) or 0)
    total_bills = int(_run_spec(_V3_BILLS_SPEC, [], [], day) or 0)
    baseline = _finite(_run_spec(_V3_BASELINE_SPEC, [], [], day))
    per_store = _run_spec(_V3_SALES_SPEC, ["store_id"], [], day) or []
    names = dict(zip(_v3_store_dim()["store_id"], _v3_store_dim()["store_name"]))
    if not per_store:
        raise HTTPException(status_code=422, detail=f"No store-grain rows for {yesterday}")
    top = max(per_store, key=lambda r: r["value"] or 0)["store_id"]
    bottom = min(per_store, key=lambda r: r["value"] or 0)["store_id"]
    net_avg = total_sales / len(per_store)

    sparkline_rows = _run_spec(_V3_SALES_SPEC, ["date"], [], {"lastNDays": 30}) or []
    sparkline = [{"date": r["date"], "sales": int(r["value"] or 0)} for r in sorted(sparkline_rows, key=lambda r: r["date"])]

    frozen, _ = metric_registry.run("frozen_capital")
    stockouts, _ = metric_registry.run("stockouts_on_sellers")
    mtd_actual = int(_run_spec(_V3_SALES_SPEC, [], [], {"mtd": True}) or 0)

    return {
        "date": yesterday,
        "totalSalesYesterday": total_sales,
        "totalBillsYesterday": total_bills,
        "avgBillNetwork": round(total_sales / total_bills) if total_bills else 0,
        "salesVs4wkAvgPct": _pct(total_sales, baseline),
        # Prior same-weekday dates behind baseline_inr; 0 = no baseline yet,
        # and consumers must refuse the comparison rather than trust a 0%.
        "baselineDays": _V3_BASELINE_WINDOW_DAYS if baseline else 0,
        "topStore": names.get(top, top),
        "bottomStore": names.get(bottom, bottom),
        "storesAboveAvg": sum(1 for r in per_store if (r["value"] or 0) >= net_avg),
        "storesBelowAvg": sum(1 for r in per_store if (r["value"] or 0) < net_avg),
        # Partial-day guard: store-grain rows present for the latest date vs
        # current stores in dim_store (physical + web).
        "storesReporting": len(per_store),
        "storesExpected": int(len(_v3_store_dim())),
        "networkSalesLast30d": sparkline,
        # Inventory & Cash board figures, by its own registry functions.
        "totalSkusAtRisk": int(stockouts or 0),
        "cashFrozenTotal": int(round(frozen or 0)),
        "mtdActual": mtd_actual,
        **_month_meta(d),
    }


@app.get("/data/v3/pulse/stores")
def v3_pulse_stores():
    """Per-store read of the latest trading day vs each store's weekday-matched
    baseline — R8 Store Scorecard, the manager message, and the digest's
    store rows. One executor call per figure, dimensioned by store_id."""
    yesterday = _v3_latest_day()
    d = Date.fromisoformat(yesterday)
    day = {"start": yesterday, "end": yesterday}
    to_end = {"end": yesterday}

    sales = _by_store(_V3_SALES_SPEC, day)
    bills = _by_store(_V3_BILLS_SPEC, day)
    base_sales = _by_store(_V3_BASELINE_SPEC, day)
    base_bills = _by_store(_V3_BILLS_BASELINE_SPEC, to_end)
    base_atv = _by_store(_V3_ATV_BASELINE_SPEC, to_end)
    mtd = _by_store(_V3_SALES_SPEC, {"mtd": True})
    dim = _v3_store_dim().set_index("store_id")
    meta = _month_meta(d)

    rows = []
    for sid, s in sales.items():
        s = int(s or 0)
        b = int(bills.get(sid) or 0)
        bs = _finite(base_sales.get(sid))
        store = dim.loc[sid] if sid in dim.index else None
        locality = store["locality"] if store is not None and pd.notna(store["locality"]) else ""
        rows.append({
            "storeId": sid,
            "storeName": str(store["store_name"]) if store is not None else sid,
            "location": str(locality),
            "date": yesterday,
            "baselineWeekday": meta["baselineWeekday"],
            "salesYesterday": s,
            "billsYesterday": b,
            "avgBill": round(s / b) if b else 0,
            "salesVs4wkAvgPct": _pct(s, bs),
            "billsVs4wkAvgPct": _pct(b, _finite(base_bills.get(sid))),
            "avgBillVs4wkAvgPct": _pct(s / b, _finite(base_atv.get(sid))) if b else None,
            "baselineDays": _V3_BASELINE_WINDOW_DAYS if bs else 0,
            # No editorial alert feed exists on the v3 universe; these were
            # hand-written demo strings in the legacy config, never data.
            "slippageHours": None,
            "topAlert": None,
            "alertType": "neutral",
            "syncStatus": "synced",
            "reportDateLabel": meta["reportDateLabel"],
            "mtdActual": int(mtd.get(sid) or 0),
            "reportMonth": meta["reportMonth"],
            "dayOfMonth": meta["dayOfMonth"],
            "daysInMonth": meta["daysInMonth"],
        })
    return sorted(rows, key=lambda r: -r["salesYesterday"])


@app.get("/data/v3/pulse/store-profit")
def v3_pulse_store_profit():
    """Per-store gross profit vs its weekday-matched profit baseline — the
    "Profit per store" pulse card (R9) and board tile. gross_profit_inr and
    baseline_profit_inr are precomputed once in agg_trading_day, the columns
    v4_trading_day.gross_profit / .baseline_profit read. Physical stores only —
    the web channel is not a "store" for this scorecard."""
    df = v3_get_table("agg_trading_day")
    phys = _v3._phys_store_ids()
    stores_df = df[(df.grain_level == "store") & (df.store_id.isin(phys))]
    if stores_df.empty:
        return []
    latest = stores_df.date.max()
    d = Date.fromisoformat(latest)
    yday = stores_df[stores_df.date == latest]
    start7 = (d - timedelta(days=6)).isoformat()
    trend_window = stores_df[(stores_df.date >= start7) & (stores_df.date <= latest)].sort_values("date")
    names = _v3._store_names()

    pulses = []
    for _, row in yday.iterrows():
        sid = row["store_id"]
        profit = int(row["gross_profit_inr"])
        baseline = _finite(row["baseline_profit_inr"]) if pd.notna(row["baseline_profit_inr"]) else None
        pulses.append({
            "storeId": sid,
            "storeName": names.get(sid, sid),
            "date": latest,
            "baselineWeekday": d.strftime("%A"),
            "grossProfitYesterday": profit,
            "netSalesYesterday": int(row["net_sales_inr"]),
            "grossProfitVsBaselinePct": _pct(profit, baseline),
            "baselineDays": _V3_BASELINE_WINDOW_DAYS if baseline else 0,
            "marginPct": float(row["gross_margin_pct"]) if pd.notna(row["gross_margin_pct"]) else None,
            "profitTrend7d": [int(v) for v in trend_window[trend_window.store_id == sid]["gross_profit_inr"].tolist()],
            "reportDateLabel": date_label(d),
        })
    return sorted(pulses, key=lambda x: -x["grossProfitYesterday"])


@app.get("/data/v3/pulse/store-hourly/{store_id}")
def v3_pulse_store_hourly(store_id: str):
    """One store's bills per trading hour on the latest day against the
    weekday-matched expectation (median of the same hour on the 4 prior same
    weekdays — the baseline convention, applied at hour grain). Backs the R2
    hourly pacing card."""
    ath = v3_get_table("agg_trading_hour")
    hs = ath[(ath.grain_level == "store") & (ath.store_id == store_id)]
    if hs.empty:
        raise HTTPException(status_code=404, detail="Store not found")
    day = str(hs.date.max())
    d = Date.fromisoformat(day)
    today = hs[hs.date == day].groupby("hour")["bills"].sum()
    prior = [(d - timedelta(days=7 * k)).isoformat() for k in range(1, _V3_BASELINE_WINDOW_DAYS + 1)]
    expected = hs[hs.date.isin(prior)].groupby(["date", "hour"])["bills"].sum().groupby("hour").median()
    return [
        {
            "hour": int(h),
            "label": _hour_label(int(h)),
            "bills": int(today.get(h, 0)),
            "expectedBills": int(round(float(expected.get(h, 0.0)))),
        }
        for h in sorted(int(x) for x in hs.hour.unique())
    ]


@app.get("/data/v3/pulse/network-hourly")
def v3_pulse_network_hourly():
    """Cumulative network revenue by hour on the latest day, with the two
    comparison curves the hourly card draws: trailing 7-day average and the
    same weekday last week. Network-grain agg_trading_hour rows. The latest
    day is a complete trading day (isComplete) — there is no partial "today"
    in a snapshot."""
    ath = v3_get_table("agg_trading_hour")
    net = ath[ath.grain_level == "network"]
    day = str(net.date.max())
    d = Date.fromisoformat(day)
    hours = sorted(int(h) for h in net.hour.unique())

    def cumulative(frame: pd.DataFrame, divisor: int = 1) -> dict:
        by_hour = frame.groupby("hour")["net_sales_inr"].sum().to_dict()
        out, running = {}, 0.0
        for h in hours:
            running += float(by_hour.get(h, 0.0))
            out[h] = running / divisor if divisor else running
        return out

    today_cum = cumulative(net[net.date == day])
    week_start = (d - timedelta(days=7)).isoformat()
    prior_week = net[(net.date >= week_start) & (net.date < day)]
    avg_cum = cumulative(prior_week, divisor=prior_week.date.nunique() or 1)
    same_wd = (d - timedelta(days=7)).isoformat()
    last_wd_cum = cumulative(net[net.date == same_wd])

    rows = []
    for h in hours:
        today_v = round(today_cum.get(h, 0.0))
        avg_v = round(avg_cum.get(h, 0.0))
        rows.append({
            "hour": h,
            "label": f"{h if h <= 12 else h - 12} {'am' if h < 12 else 'pm'}",
            "today": today_v,
            "sevenDayAvg": avg_v,
            "lastWeekday": round(last_wd_cum.get(h, 0.0)),
            "vsAvgPct": _pct(today_v, avg_v),
        })
    close_today = rows[-1]["today"] if rows else 0
    close_avg = rows[-1]["sevenDayAvg"] if rows else 0
    return {
        "date": day,
        "weekday": d.strftime("%A"),
        "comparisonDate": same_wd,
        "isComplete": True,
        "rows": rows,
        "projectedTotal": close_today,
        "sevenDayAvgTotal": close_avg,
        "vsAvgPct": _pct(close_today, close_avg),
    }


@app.get("/data/v3/pulse/weekly")
def v3_pulse_weekly():
    """Network sales/bills for the latest 7 days vs the 7 before — R4 Weekly
    Review. offsetPeriods:1 is the executor's own "the window before this
    one"; fails explicitly on an empty week, never fabricates a comparison."""
    latest = _v3_latest_day()
    week_sales = _run_spec(_V3_SALES_SPEC, [], [], {"lastNDays": 7, "offsetPeriods": 0})
    if week_sales is None:
        raise HTTPException(status_code=422, detail="No store-grain rows in the latest 7-day window")
    week_sales = int(week_sales)
    week_bills = int(_run_spec(_V3_BILLS_SPEC, [], [], {"lastNDays": 7, "offsetPeriods": 0}) or 0)
    if week_bills <= 0:
        raise HTTPException(status_code=422, detail="Latest week has zero bills — cannot compute AOV")
    prior_sales = _run_spec(_V3_SALES_SPEC, [], [], {"lastNDays": 7, "offsetPeriods": 1})
    prior_bills = _run_spec(_V3_BILLS_SPEC, [], [], {"lastNDays": 7, "offsetPeriods": 1})
    return {
        "weekEnding": latest,
        "weekSales": week_sales,
        "weekBills": week_bills,
        "avgBillWeek": round(week_sales / week_bills),
        "salesVsPriorWeekPct": _pct(week_sales, prior_sales),
        "billsVsPriorWeekPct": _pct(week_bills, prior_bills),
    }


@app.get("/data/v3/pulse/category-sales")
def v3_pulse_category_sales():
    """Per-category net sales for the latest 7 days vs the 7 before — the R4
    category mix. sales_sku_day joined to dim_sku by the executor's own
    one-hop join (the same call an Ask "sales by category" question runs)."""
    latest = _v3._sales_latest_date()
    week_rows = _run_spec(_V3_CATEGORY_SALES_SPEC, ["category"], [], {"lastNDays": 7, "offsetPeriods": 0}, join=_V3_CATEGORY_JOIN)
    if not week_rows:
        raise HTTPException(status_code=422, detail="No sales_sku_day rows in the latest 7-day window")
    prior_rows = _run_spec(_V3_CATEGORY_SALES_SPEC, ["category"], [], {"lastNDays": 7, "offsetPeriods": 1}, join=_V3_CATEGORY_JOIN) or []
    prior_by_cat = {r["category"]: r["value"] for r in prior_rows}
    week_sorted = sorted(week_rows, key=lambda r: -(r["value"] or 0))
    total_week = int(sum(r["value"] or 0 for r in week_sorted))
    rows = []
    for r in week_sorted:
        sales = int(r["value"] or 0)
        p = prior_by_cat.get(r["category"])
        rows.append({
            "category": r["category"],
            "weekSales": sales,
            "priorWeekSales": int(p) if p is not None else None,
            "vsPriorWeekPct": _pct(sales, p),
            "sharePct": round(sales / total_week * 100, 1) if total_week > 0 else None,
        })
    return {"weekEnding": latest, "totalWeekSales": total_week, "categories": rows}


@app.get("/data/v3/pulse/inventory")
def v3_pulse_inventory():
    """Working-capital read for R5 Stock & Cash / R6 and the digest — every
    figure is the Inventory & Cash board's own registry function, so the pulse
    states exactly what the board's tiles state:
      totalStockValue   capital_in_stock      totalFrozenValue  frozen_capital
      deadStock90dValue dead_stock_value (the board's dead-stock rule: past
                        the SKU's ageing floor and not moving — the key keeps
                        its historical name for the report path's shape)
      totalSkusAtRisk   stockouts_on_sellers  coverDaysNetwork  days_of_cover
    frozenNNd counts are SKU × store lines past N days since last sale."""
    m, latest = _v3._inventory_base()
    total_stock, _ = metric_registry.run("capital_in_stock")
    frozen_total, _ = metric_registry.run("frozen_capital")
    dead_value, _ = metric_registry.run("dead_stock_value")
    stockouts, _ = metric_registry.run("stockouts_on_sellers")
    cover, _ = metric_registry.run("days_of_cover")
    frozen_by_store, _ = metric_registry.run("frozen_capital", dimension=["store_id"])
    frozen_by_cat, _ = metric_registry.run("frozen_capital", dimension=["category"])
    names = _v3._store_names()

    def over(days: int, key: str) -> dict:
        return m[m.days_since_last_sale >= days].groupby(key).size().to_dict()

    o30s, o60s, o90s = over(30, "store_id"), over(60, "store_id"), over(90, "store_id")
    by_store = sorted(
        [
            {
                "storeId": r["store_id"],
                "storeName": names.get(r["store_id"], r["store_id"]),
                "skusOver30d": int(o30s.get(r["store_id"], 0)),
                "skusOver60d": int(o60s.get(r["store_id"], 0)),
                "skusOver90d": int(o90s.get(r["store_id"], 0)),
                "frozenValue": int(round(r["value"] or 0)),
            }
            for r in (frozen_by_store or [])
        ],
        key=lambda x: -x["frozenValue"],
    )
    o30c, o60c, o90c = over(30, "category"), over(60, "category"), over(90, "category")
    by_cat = sorted(
        [
            {
                "category": r["category"],
                "skusOver30d": int(o30c.get(r["category"], 0)),
                "skusOver60d": int(o60c.get(r["category"], 0)),
                "skusOver90d": int(o90c.get(r["category"], 0)),
                "frozenValue": int(round(r["value"] or 0)),
            }
            for r in (frozen_by_cat or [])
        ],
        key=lambda x: -x["frozenValue"],
    )
    return {
        "date": latest,
        "summary": {
            "frozen30d": int((m.days_since_last_sale >= 30).sum()),
            "frozen60d": int((m.days_since_last_sale >= 60).sum()),
            "frozen90d": int((m.days_since_last_sale >= 90).sum()),
            "totalFrozenValue": int(round(frozen_total or 0)),
            "totalSkusAtRisk": int(stockouts or 0),
            "totalStockValue": int(round(total_stock or 0)),
            "deadStock90dValue": int(round(dead_value or 0)),
            "coverDaysNetwork": round(float(cover), 1) if cover is not None else None,
        },
        "byStore": by_store,
        "byCategory": by_cat,
    }


# ── Stores / drops (Ask prompt snapshot + dimension resolver) ─────────────────

@app.get("/data/v3/stores")
def v3_stores():
    """Physical stores from dim_store (current rows). baselineSales is the
    FLAT planning baseline from config.py — the same figure the executor's
    store_attr 'baseline_daily_sales' serves; not the weekday-matched one."""
    st = _v3_store_dim()
    st = st[st["store_type"] == "physical"].sort_values("store_sk")
    baseline = _config.baseline_sales()
    return [
        {
            "id": str(r["store_id"]),
            "name": str(r["store_name"]),
            "location": str(r["locality"]) if pd.notna(r["locality"]) else "",
            "zone": str(r["zone"]) if pd.notna(r["zone"]) else None,
            "sqft": int(r["sqft"]) if pd.notna(r["sqft"]) else None,
            "staff": int(r["staff_count"]) if pd.notna(r["staff_count"]) else None,
            "baselineSales": baseline.get(str(r["store_id"])),
            "storeFormat": str(r["store_format"]) if pd.notna(r["store_format"]) else None,
        }
        for _, r in st.iterrows()
    ]


@app.get("/data/v3/stores/compare")
def v3_store_compare(category: str = Query(default="Candles & Fragrance")):
    """Store comparison for one category — the STORE COMPARISON block of Ask's
    prompt snapshot. salesPerSqft = 28-day category net sales (sales_sku_day,
    executor join to dim_sku) ÷ dim_store sqft; avgBill = the v4 avg_bill_value
    ratio per store over 28 days (store level — no bill-grain category
    scoping exists); sellthroughPct = drop_daily's latest position per drop,
    category SKUs only, units_sold ÷ units_received per store (null where the
    category has no drop SKUs); attachRate has no source and stays null."""
    category_filter = [{"column": "category", "op": "eq", "value": category}]
    sales_by_store = {
        r["store_id"]: r["value"]
        for r in (_run_spec(_V3_CATEGORY_SALES_SPEC, ["store_id"], category_filter, {"lastNDays": 28}, join=_V3_CATEGORY_JOIN) or [])
    }
    avg_bill_by_store = _by_store(_V3_AVG_BILL_SPEC, {"lastNDays": 28})

    # `drop_sellthrough` IS "drop_daily's latest position per drop, with the
    # current dim_sku attached" — the same two steps this route used to do for
    # itself over all 175,116 rows, done once in SQL and memoised at 3,540
    # (v3._build_drop_sellthrough). Reading the derived table instead of
    # rebuilding it is also the only way the two can't disagree.
    pos = v3_get_table("drop_sellthrough")
    pos = pos[pos["category"] == category]
    st_agg = pos.groupby("store_id").agg(sold=("units_sold", "sum"), received=("units_received", "sum"))
    sellthrough_by_store = {
        sid: (float(r["sold"]) / float(r["received"]) if r["received"] else None) for sid, r in st_agg.iterrows()
    }

    rows = []
    for store in v3_stores():
        sid = store["id"]
        sales = sales_by_store.get(sid)
        sqft = store["sqft"]
        raw_sps = (sales / sqft) if (sales is not None and sqft) else None
        raw_avg_bill = avg_bill_by_store.get(sid)
        raw_st = sellthrough_by_store.get(sid)
        rows.append({
            "storeId": sid,
            "storeName": store["name"],
            "salesPerSqft": round(raw_sps * 10) / 10 if raw_sps is not None else None,
            "sellthroughPct": round(raw_st * 100, 1) if raw_st is not None else None,
            "avgBill": round(raw_avg_bill) if raw_avg_bill is not None else None,
            "attachRate": None,
        })

    ranked = sorted([r for r in rows if r["salesPerSqft"] is not None], key=lambda x: -x["salesPerSqft"])
    if len(ranked) >= 2:
        top, bottom = ranked[0], ranked[-1]
        ratio = round(top["salesPerSqft"] / bottom["salesPerSqft"], 1) if bottom["salesPerSqft"] else None
        insight = (
            f"{top['storeName']} leads {category} at ₹{top['salesPerSqft']}/sqft"
            + (f" — {ratio}× {bottom['storeName']}'s ₹{bottom['salesPerSqft']}/sqft." if ratio else ".")
        )
    else:
        insight = f"Not enough {category} sales in the last 28 days to compare stores."
    return {"category": category, "insight": insight, "stores": rows}


def _drop_status_rows() -> pd.DataFrame:
    return v3_get_table("agg_drop_status").sort_values("launch_date", ascending=False)


@app.get("/data/v3/drops")
def v3_drops():
    """Drop master + live position from agg_drop_status (the Product board's
    table) — the R6 drop picker, Ask's PRODUCT DROPS block and the drop_id
    dimension resolver."""
    return [
        {
            "id": str(r["drop_id"]),
            "name": str(r["drop_name"]),
            "launchDate": str(r["launch_date"]),
            "rangeEndDate": str(r["range_end_date"]),
            "totalSkus": int(r["total_skus"]),
            "daysLive": int(r["days_live"]),
            "status": str(r["status"]),
            "sellthroughPct": _finite(float(r["sellthrough_pct"])) if pd.notna(r["sellthrough_pct"]) else None,
            "occasionCode": str(r["occasion_code"]) if pd.notna(r["occasion_code"]) else None,
        }
        for _, r in _drop_status_rows().iterrows()
    ]


@app.get("/data/v3/drops/{drop_id}/sellthrough")
def v3_drop_sellthrough(drop_id: str):
    """One drop's sell-through at its latest as_of_date in drop_daily, per SKU
    (network) and per store — R6 Drop Performance. flying = store × SKU lines
    ≥ 50% sold, dying = < 30%, the thresholds the card has always used."""
    status = _drop_status_rows()
    head = status[status["drop_id"].astype(str) == drop_id]
    if head.empty:
        raise HTTPException(status_code=404, detail="Drop not found")
    head = head.iloc[0]
    # Same substitution as v3_stores_compare above: the derived table already
    # holds each drop's latest position with sku_name/category attached.
    dd = v3_get_table("drop_sellthrough")
    rows = dd[dd["drop_id"].astype(str) == drop_id]
    sku = rows[["sku_id", "sku_name", "category"]].drop_duplicates("sku_id")
    names = _v3._store_names()

    by_sku = rows.groupby("sku_id").agg(
        received=("units_received", "sum"), sold=("units_sold", "sum"), cash=("cash_at_risk_inr", "sum"),
    ).reset_index().merge(sku, on="sku_id", how="left")
    sku_breakdown = []
    for _, r in by_sku.iterrows():
        received, sold = float(r["received"]), float(r["sold"])
        pct = round(sold / received * 100, 1) if received else None
        sku_breakdown.append({
            "skuId": str(r["sku_id"]),
            "skuName": str(r["sku_name"]) if pd.notna(r["sku_name"]) else str(r["sku_id"]),
            "category": str(r["category"]) if pd.notna(r["category"]) else None,
            "unitsReceived": int(received),
            "unitsSold": int(sold),
            "cashAtRisk": int(round(float(r["cash"]))),
            "networkSellthroughPct": pct,
            "unitsLeft": int(max(received - sold, 0)),
        })
    sku_breakdown.sort(key=lambda r: (r["networkSellthroughPct"] is None, r["networkSellthroughPct"] or 0))

    by_store_agg = rows.groupby("store_id").agg(
        received=("units_received", "sum"), sold=("units_sold", "sum"),
        flying=("sellthrough_pct", lambda s: int((s >= 50).sum())),
        dying=("sellthrough_pct", lambda s: int((s < 30).sum())),
    )
    by_store = []
    for sid, r in by_store_agg.iterrows():
        received, sold = float(r["received"]), float(r["sold"])
        by_store.append({
            "storeId": str(sid),
            "storeName": names.get(str(sid), str(sid)),
            "sellthroughPct": round(sold / received * 100, 1) if received else None,
            "flyingSkus": int(r["flying"]),
            "dyingSkus": int(r["dying"]),
        })
    by_store.sort(key=lambda r: (r["sellthroughPct"] is None, -(r["sellthroughPct"] or 0)))

    return {
        "dropId": drop_id,
        "dropName": str(head["drop_name"]),
        "daysLive": int(head["days_live"]),
        "asOfDate": str(rows["as_of_date"].max()) if len(rows) else None,
        "skuBreakdown": sku_breakdown,
        "byStore": by_store,
    }

# ── Generic metric executor ───────────────────────────────────────────────────
#
# POST /data/metric — the ONE computation path every surface (Ask, boards,
# pulses) converges on. Executes a declarative MetricSpec (mirrors schema.ts):
#
#   { "spec": { "kind": "simple", "table", "aggregation", "column",
#               "filters"?, "preAggregate"?, "sameWeekdayWindowDays"? }
#           | { "kind": "ratio", "numerator": <spec>, "denominator": <spec> }
#           | { "kind": "store_attr", "attr": "sqft"|"staff_count"|"baseline_daily_sales" },
#     "dimension": ["store_name"],                      # optional groupBy
#     "filters":   [{"column","op","value"}],           # optional call-time
#                  # op: eq|gte|lte|lt|gt|in|contains|is_null|is_not_null
#                  # contains = case-insensitive substring; is_null/is_not_null
#                  # take no value. aggregation also accepts P<n> (P50/P90/P95).
#     "includeZeros": true,                             # optional, with exactly ONE dimension:
#     "populationFilters": [{"column","op","value"}]    # return EVERY value of that dimension
#                                                       # from its declared roster (_DIMENSION_
#                                                       # POPULATIONS), left-joined against the
#                                                       # grouped result, misses filled 0/NULL and
#                                                       # flagged _noRows. meta.population states
#                                                       # the roster and how many had no row.
#     "dateRange": {"lastNDays": 28} | {"mtd": true} | {"start","end"}
#                  | {"lastNDays": N, "offsetPeriods": k}   # k whole N-day periods back
#                  | {"lastNDays": N, "offsetDays": d}      # the same window, d days back
#                  | {"start","end", "offsetDays": d}       # ({lastNDays:1, offsetDays:7} =
#                                                           #  same day last week — see date_window.py)
#                  | {"calendarMonths": N}                  # the N COMPLETE calendar months
#                  | {"calendarMonths": N, "offsetMonths": k} }  # ending at the last complete
#                                                           #  month before the latest day on
#                                                           #  record ("last month" = July when
#                                                           #  the data stops on 8 August)
#     "raw": true    # (16-Sep-2026) set ONLY by the api-server's rawSpec
#                    # dispatch (metric-tool.ts executeOne) when the call that
#                    # produced `spec` carried a rawSpec, never for a named
#                    # dictionary metric. Gates two guards a hand-reviewed
#                    # dictionary metric does not need: a grouped result with
#                    # no preAggregate.topK is capped to RAWSPEC_MAX_ROWS rows
#                    # (ordered by the aggregate desc, ties on the group keys —
#                    # see metric_sql.run_simple's cap_rows), and the whole
#                    # call gets one RAWSPEC_TIMEOUT_S wall-clock budget
#                    # (engine.time_budget) that a runaway ad-hoc query cannot
#                    # exceed without being interrupted — see _run_simple.
#
# `spec.kind == "simple"` also accepts `"divideBy": {"column", "aggregation"}`
# — the rawSpec safe-division shape: `agg(column) / NULLIF(divideBy.
# aggregation(divideBy.column), 0)`, one DuckDB expression over the SAME
# groupBy/filters/dateRange as the numerator, so a zero denominator reads
# NULL (never Infinity, never a 500) and the division happens in the engine,
# not in the caller. Not combinable with preAggregate/includeZeros/
# sameWeekdayWindowDays/topKByChange (metric_sql.run_simple 400s the
# combination) — a dictionary `kind:"ratio"` spec already covers those via
# two independent `_run_spec` calls and a Python-side zero guard.
#
# The response's meta.window carries the concrete {start, end} the dateRange
# resolved to (anchored on the table's latest date), so callers label the
# window from it instead of re-deriving dates. It also carries
# "truncatedToLatest": true and "latest" when the requested window runs PAST
# the data edge — the answer has to say "up to <latest>" rather than present a
# part-month as a whole one. With "raw": true and a capped grouped result, it
# also carries "truncated": true and "totalRows": <the true group count>.
#
# Safety: the loaded DataFrame's own schema IS the allowlist — a table must
# resolve in the v3 universe (v3.has_table: a file in data/v3 or a derived
# table) and every referenced column/dimension must exist on it, or the
# request 400s. Values only ever reach pandas through boolean masks; no
# string interpolation, no eval, no per-metric bespoke code.
#
# Session uploads (T11, 27-Sep-2026 — uploads.py). An attached CSV/XLSX the
# api-server registered through POST /data/v3/uploads is a DuckDB table named
# `upload_<12 hex>`, owned by one user and gone after its TTL; it is NOT in the
# universe (v3.has_table says no) and the manifest never changes. A call may
# use one in three forms, all gated on the request's top-level `"owner"`:
#   * a filter whose IN-list is a column of the file —
#       {"column": "sku_id", "op": "in", "valueFrom": {"upload": "upload_x", "column": "SKU"}}
#     (call-time `filters`, `populationFilters`, or a rawSpec's `spec.filters`;
#     compiled to `sku_id IN (SELECT DISTINCT "SKU" FROM upload_x WHERE ...)`
#     by metric_sql._value_from_clause, op "in" only, ≤ 5,000 distinct values);
#   * the file itself as `spec.table` under `raw: true` (SUM its target column
#     by a text column) — same RAWSPEC_MAX_ROWS cap and RAWSPEC_TIMEOUT_S
#     budget, and a dateRange 400s unless the sheet has a column named `date`;
#   * the file as the right side of `join` / `joins` (one hop, on a key column
#     both sides carry — mismatched key types are compared as text).
# Every `upload_` reference is checked up front (_validate_upload_refs): an
# unknown, expired or another owner's table is a 400 "unknown upload table
# upload_x — attach the file again", never a 404 or 500, so the api-server's
# executor classifies it as a plan error. A process restart forgets every
# upload; the api-server re-registers on the next turn (same owner + hash →
# the same table name, `reused: true`).

METRIC_DATE_COLUMNS: dict[str, str | None] = {
    # v3 derived tables keeping a legacy NAME (sku_weekly_sales,
    # drop_sellthrough) and their date column (or None = date-less).
    "sku_weekly_sales": "week_ending", "drop_sellthrough": None,
    # Drop header: dated by launch day.
    "agg_drop_status": "launch_date",
    # v4 (v3 parquet) tables whose day column is not literally "date" —
    # mirrors schema.ts's dateColumn so "yesterday" / a shifted window works
    # on the web-flow facts too (3-Sep: a top-ten-SKU card on fact_order_line
    # 400'd with "no date column" on every windowed call). fact_web_event_item
    # has no date column of its own (child of fact_web_event) and isn't
    # listed — None is only for a table that's KNOWN date-less, an unlisted
    # table still falls through to the "date"/"snapshot_date" guess, which
    # would be wrong here (silently matching nothing) rather than an honest 400.
    "fact_order_line": "order_date", "fact_web_event": "event_date",
    "fact_site_probe_minute": "observed_at", "bridge_client_customer": "first_linked_at",
    "fact_returns": "return_date",
    # fact_price_change's date column doesn't match the "date"/"snapshot_date"
    # fallback _metric_date_col otherwise tries — unlisted would silently 400
    # any dateRange call rather than resolving it.
    "fact_price_change": "changed_at",
    # Campaigns (v3): every campaign table is dated by the send day.
    "dim_campaign": "sent_date", "agg_campaign": "sent_date",
    "comms_send": "sent_date", "campaign_send": "sent_date",
    # Meta Ads (sample): the order->ad bridge is dated by the purchase day.
    "bridge_order_meta_ad": "attributed_date", "dim_meta_ad": "launch_date",
    # Weekly customer cohorts (v3 derived): Saturday week_ending.
    "agg_customer_week": "week_ending",
    # Customer / order / product facts (derived_facts.py, 2-Oct-2026): a customer
    # is dated by its first purchase, a product by its launch (first sale).
    "order_facts": "order_date", "customer_facts": "first_purchase_date",
    "product_facts": "product_launch_date",
    # A Shopify brand's order-grain facts (d2c export, 4-Oct-2026; metrics/shopify_sales.py):
    # an order and its discount applications are dated by the order day.
    "fact_order": "order_date", "fact_order_discount": "order_date",
}

# The aggregation vocabulary lives in metric_sql._AGG_SQL (plus the P<n>
# percentiles metric_sql.percentile_fraction parses). The pandas name table
# that used to sit here died with the pandas executor body (8-Sep) and was
# unreferenced ever since — left behind it read like the allowlist, so adding
# an aggregation would have been edited into code nothing calls.

_STORE_ATTRS = {"sqft", "staff_count", "baseline_daily_sales"}

# rawSpec query timeout (16-Sep-2026). Scoped to the rawSpec dispatch alone
# (`_run_simple(is_raw=True)`), not every simple spec: a dictionary metric's
# shape was reviewed by a person when it was added to schema.ts/metric_
# registry.py and is already bounded by what that review approved — a
# planner-composed rawSpec groupBy/filter/join combination is the one shape
# nobody has looked at before it runs, on a data service that is a SINGLE
# PROCESS (engine.py) — one slow ad-hoc query would otherwise stall every
# other request, dictionary metrics included, until it finished. See
# engine.time_budget for the interrupt mechanism.
RAWSPEC_TIMEOUT_S = float(os.getenv("RAWSPEC_TIMEOUT_S", "20"))


def _metric_400(msg: str):
    raise HTTPException(status_code=400, detail=msg)


def _metric_num(v):
    """numpy scalar → plain float, NaN → None, a DATE → its ISO string.

    One line of delegation on purpose: `engine.scalar_value` is the single
    definition both engines' scalar path uses (metric_sql._num is the other
    caller), so a `MAX(launch_date)` cannot format one way here and another
    way there. See that function for why the date arm exists at all.
    """
    return engine.scalar_value(v)


# ── Table access for the metric executor: one universe ───────────────────────
# Every table a spec can name resolves through v3.py — a file in data/v3
# (declared in _FILES or discovered by name) or a derived table (_DERIVED).
# The dual-run legacy fallback (reader.DataCache over data/*.csv) was removed
# on 8-Sep-2026 with the CSV universe; a name that isn't v3 is a 400.
def _metric_table_known(table: str) -> bool:
    # ... or a live session upload the request's owner may read (uploads.py;
    # the owner is bound to this thread by compute_metric's scoped_owner).
    return bool(table) and (v3_has_table(table) or uploads.is_live(table))


def _upload_refs(payload: dict) -> list:
    """Every `upload_` name a /data/metric body references — spec tables
    (through a ratio's sides), join right tables, and valueFrom uploads in
    call filters, populationFilters and spec filters."""
    out: list = []

    def _filters(fs):
        for f in fs or []:
            vf = (f or {}).get("valueFrom") if isinstance(f, dict) else None
            if isinstance(vf, dict) and uploads.is_upload_name(vf.get("upload")):
                out.append(vf["upload"])

    def _spec(sp):
        if not isinstance(sp, dict):
            return
        if uploads.is_upload_name(sp.get("table")):
            out.append(sp["table"])
        _filters(sp.get("filters"))
        _spec(sp.get("numerator"))
        _spec(sp.get("denominator"))

    _spec(payload.get("spec"))
    _filters(payload.get("filters"))
    _filters(payload.get("populationFilters"))
    joins = payload.get("joins") if payload.get("joins") is not None else payload.get("join")
    for j in (joins if isinstance(joins, list) else [joins]):
        if isinstance(j, dict) and uploads.is_upload_name(j.get("table")):
            out.append(j["table"])
    return list(dict.fromkeys(out))


def _validate_upload_refs(payload: dict, owner: "str | None") -> None:
    """400 for any `upload_` reference that is not a live upload of `owner` —
    one message, checked before compilation so nothing deeper can turn a
    stale attachment into a 404 or a 500."""
    for table in _upload_refs(payload):
        try:
            uploads.resolve_upload(table, owner)
        except uploads.UploadError as e:
            _metric_400(str(e))


def _metric_table_df(table: str) -> pd.DataFrame:
    if v3_has_table(table):
        return v3_get_table(table)
    _metric_400(f"unknown table {table!r}")


def _metric_table_columns(table: str) -> list:
    """The table's column names — from the Parquet footer, so a
    column-existence check never decodes 3.3M rows into RAM just to read
    `df.columns` (that was two of the nine full-table copies the 7-Sep memory
    round found)."""
    schema = engine.table_schema(table)
    if schema is None:
        _metric_400(f"unknown table {table!r}")
    return list(schema)


def _metric_date_col_from_cols(table: str, columns) -> "str | None":
    """The date column for dateRange/baseline math, given only column NAMES.
    Tables whose day column is not literally 'date' declare it in
    METRIC_DATE_COLUMNS (may be None for a date-less table); everything else
    carries a normalised 'date' or 'snapshot_date'."""
    if table in METRIC_DATE_COLUMNS:
        return METRIC_DATE_COLUMNS[table]
    for c in ("date", "snapshot_date"):
        if c in columns:
            return c
    return None


def _metric_latest_day(table: str, date_range=None) -> "str | None":
    """`df[date_col].astype(str).str.slice(0, 10).max()` over the table, after
    an optional dateRange window — the anchor `_run_baseline_window` and
    `_window_meta` need. Answered from the Parquet file under DuckDB (a
    `max()` over one column) instead of a whole-table load."""
    cols = _metric_table_columns(table)
    dcol = _metric_date_col_from_cols(table, cols)
    if dcol is None or dcol not in cols:
        return None
    src = engine.relation(table)
    day = f"substr(CAST({engine.quote_ident(dcol)} AS VARCHAR), 1, 10)"
    latest = engine.run_sql(f"SELECT max({day}) AS m FROM {src}")["m"].iloc[0]
    latest = None if latest is None or not isinstance(latest, str) else latest
    # the tenant's latest data day when this table merely had nothing to
    # record on its last days (date_window.anchor_day; batch-1 a13)
    latest = anchor_day(latest)
    if latest is None or not date_range:
        return latest
    window = resolve_window(latest, date_range)
    if not window:
        return latest
    where, params = [], []
    if window[0]:
        where.append(f"{day} >= ?")
        params.append(window[0])
    if window[1]:
        where.append(f"{day} <= ?")
        params.append(window[1])
    sql = f"SELECT max({day}) AS m FROM {src}"
    if where:
        sql += " WHERE " + " AND ".join(where)
    v = engine.run_sql(sql, params)["m"].iloc[0]
    return None if v is None or not isinstance(v, str) else v


def _spec_primary_table(spec: dict) -> "str | None":
    """The table whose date axis a spec's window is anchored on — the simple
    spec's own table, a ratio's numerator, none for a registry function."""
    if not isinstance(spec, dict):
        return None
    kind = spec.get("kind")
    if kind == "simple":
        return spec.get("table")
    if kind == "ratio":
        return _spec_primary_table(spec.get("numerator") or {})
    return None


def _window_meta(spec: dict, date_range) -> "dict | None":
    """The concrete {start, end} a call's dateRange resolved to, echoed back
    so the caller can label the window ("same day last week, 2026-08-25", or
    "July 2026" for a calendarMonths window) without doing any date math of its
    own. Anchored on the primary table's UNWINDOWED latest date — the same
    anchor _metric_date_range uses, and the anchor calendarMonths needs (the
    last complete month is defined against the data edge, never the wall
    clock). Also flags truncatedToLatest when the asked-for window runs past
    that edge — see date_window.window_meta."""
    if not date_range:
        return None
    table = _spec_primary_table(spec)
    if not table or not _metric_table_known(table):
        return None
    try:
        latest = _metric_latest_day(table)
    except Exception:
        return None
    if latest is None:
        return None
    try:
        return window_meta(latest, date_range)
    except DateRangeError:
        return None


# ── On-demand one-hop enrichment join ───────────────────────────────────────
# The generic executor is deliberately single-table per call (see metric-
# tool.ts's header comment) — this is the narrow, explicit exception: when a
# question needs a column that genuinely doesn't exist in ANY form on the
# primary table (e.g. "category" on a sku_id/store_id-grain inventory table),
# the caller (metric-tool.ts's join resolver) names exactly which table and
# key to join on and which column(s) it needs, and this executes ONE
# pandas left-merge — never an arbitrary/open-ended join. The right side is
# deduplicated on the join key first, so a transactional-grain table used as
# a dimension lookup can't fan out and silently multiply the left side's
# rows (which would corrupt every SUM downstream). A join that barely
# matches (mostly-null enrichment — usually a wrong/guessed key) is rejected
# loudly rather than silently returned, same spirit as an unknown column.


# Per brand (multi-brand): each brand's dim_date has its own occasions.
_EXCLUDED_OCCASION_DATES_CACHE = _brand.scoped(lambda: {"value": None})


def _excluded_occasion_dates() -> set:
    """Dates whose occasion_phase is 'peak' or 'post' per dim_date — these are
    festival spike/crash days that contaminate a same-weekday baseline median
    (e.g. Friendship Day Sat/Sun inflating the next month's weekend baseline).
    'pre' phase is deliberately NOT excluded: pre-windows run 10-18 days and
    are mostly normal trading, so excluding them would empty the pool.
    dim_date is a static file — compute this set once and cache it module-
    level. Any failure to load/parse it must never break baseline math, so
    callers get an empty set rather than a raised exception."""
    cached = _EXCLUDED_OCCASION_DATES_CACHE["value"]
    if cached is not None:
        return cached
    try:
        dd = _metric_table_df("dim_date")
        mask = dd["occasion_phase"].isin(["peak", "post"])
        excluded = {str(d) for d in dd.loc[mask, "date"]}
    except Exception:
        excluded = set()
    _EXCLUDED_OCCASION_DATES_CACHE["value"] = excluded
    return excluded


# ── Dimension decorations ─────────────────────────────────────────────────────
# Presentation attributes riding on grouped rows: a result grouped by a
# dimension listed here gains underscore-prefixed fields resolved from the
# dimension's OWN table — e.g. every sku_name row carries the SKU's catalogue
# image as "_image". Underscore keys are not data: the api-server merges them
# into answer tables after its review gates, and the client renders them
# (thumbnails) but never charts, sums or groups by them. Extending coverage is
# one entry per (result column → attribute) pair; nothing below is metric-,
# board- or SKU-specific.
_DIM_DECORATIONS: "dict[str, tuple[str, str, dict[str, str]]]" = {
    # result column: (dimension table, join key on it, {output key: source column})
    # sku_id rows carry both the human name and the thumbnail — a caller
    # grouped by sku_id alone (e.g. product_opportunity_score's default
    # dimension=['sku_id','opportunity']) still gets a real label to show,
    # not just the raw id (added 3-Sep for the Product Opportunities table's
    # image/name requirement).
    "sku_id": ("dim_sku", "sku_id", {"_image": "image_path", "_name": "sku_name"}),
    "sku_name": ("dim_sku", "sku_name", {"_image": "image_path"}),
    # The PRODUCT grain (2-Oct-2026): a row grouped by product_id carries the
    # product's title and image, so an answer names "DIY Block Set Super Hero",
    # never "10484599095612" (a Shopify product id) — the same `_name` the
    # sku_id rows have carried since 3-Sep.
    "product_id": ("dim_sku", "product_id", {"_image": "product_image", "_name": "product_title"}),
    "product_title": ("dim_sku", "product_title", {"_image": "product_image"}),
}


# ── Virtual dimensions ────────────────────────────────────────────────────────
# Dimensions that exist as ROW SUBSETS of a mixed-grain table rather than as
# columns. agg_trading_day interleaves grain_level='store' rows with pre-summed
# 'channel' rows whose channel name sits in store_id — so "channel" is real
# data with no column to group by. A registry entry declares the mapping once:
# keep the rows `where` selects, read the dimension's value from `source`.
# Requesting the dimension REDEFINES the row grain deliberately, so any spec/
# call filter pinning the selector column (the metric specs all carry
# grain_level='store' for scalar safety) is dropped for that call — otherwise
# the two filters intersect to zero rows. Extending coverage is one entry;
# nothing below is channel- or table-specific. (Companion declaration for the
# planner prompt: api-server semantic-layer/virtual-dimensions.ts.)
#
# A second kind, "derive", is a categorical computed at runtime by a pure
# function in virtual_dims/<domain>.py — e.g. customer_type (fresh/repeat) on
# customer_visits, which reads each customer's first purchase date from
# dim_customer (the publish step derives that attribute as min(date) over the
# visit fact — semantic/dim_customer.sql — so the dimension and the fact cannot
# disagree, and the rule no longer scans 1M rows per call). Derived BEFORE the
# date window is applied (see _run_simple ordering), so a rule that needs full
# history sees it; no selector filter is involved, so nothing is dropped. The
# function receives (df, date_col).
def _derive_customer_type(df, date_col):
    return customer_type_from_first_purchase(df, date_col, _metric_table_df("dim_customer"))


_VIRTUAL_DIMS: "dict[tuple[str, str], dict]" = {
    # (table, dimension name): {"where": (selector column, value), "source": value column}
    #                        | {"derive": fn(df, date_col) -> df with the new column}
    ("agg_trading_day", "channel"): {"where": ("grain_level", "channel"), "source": "store_id"},
    ("customer_visits", "customer_type"): {"derive": _derive_customer_type},
}


# ── Full entity populations (the includeZeros anti-join) ─────────────────────
# A grouped metric result can only contain dimension values that HAVE rows.
# "Which SKUs sold nothing in the last 30 days" is a question ABOUT the values
# that are missing, so it cannot be answered from a grouped result at all —
# and nothing in the payload used to say the result was a subset (9-Sep: 113
# rows of a 120-SKU catalogue read as "the whole catalogue", and the answer
# substituted an unrelated 3-row metric for the 7 SKUs it could not see).
#
# This registry declares, per dimension, WHERE the complete list of that
# entity lives. `includeZeros: true` on a call left-joins the grouped result
# onto that list, so every real entity comes back, missing ones filled (0 for
# SUM/COUNT-style aggregations, NULL for AVG/MEDIAN/MAX/P<n> — see
# metric_sql._ZERO_FILL_AGGS) and flagged `_noRows`.
#
# Deliberately SHORT. An entry is a claim that this table IS the authoritative
# roster of the entity; a dimension without one is a clean 400 naming the
# supported list, never a guess at a plausible source table. Not listed, on
# purpose:
#  - customer_id: dim_customer is authoritative (45K rows), but an anti-join
#    over it returns tens of thousands of rows that no answer can carry — the
#    honest form of "which customers never bought" is a COUNT, not a list.
#  - date: dim_date is a real calendar, but a date gap is a different question
#    (a continuous spine, not an entity roster) and wants its own treatment.
#  - virtual dimensions (month, channel, customer_type): materialised from the
#    fact's own rows, so they have no external roster to complete against.
# Companion declaration for the planner prompt: api-server
# semantic-layer/entity-populations.ts — keep the two in step.
_IS_CURRENT = {"column": "is_current", "op": "eq", "value": True}

_DIMENSION_POPULATIONS: "dict[str, dict]" = {
    # dimension name: {table, column, filters applied to the roster itself}
    # dim_sku is an SCD — without is_current the roster double-counts the six
    # versioned SKUs (126 rows for 120 real SKUs), see the products table's
    # useWhen in schema.ts.
    "sku_id": {"table": "dim_sku", "column": "sku_id", "filters": [_IS_CURRENT]},
    "sku_name": {"table": "dim_sku", "column": "sku_name", "filters": [_IS_CURRENT]},
    "category": {"table": "dim_sku", "column": "category", "filters": [_IS_CURRENT]},
    # dim_store carries the 'web' channel row alongside s1-s11, which is what
    # every fact's store_id column actually contains.
    "store_id": {"table": "dim_store", "column": "store_id", "filters": [_IS_CURRENT]},
    "store_name": {"table": "dim_store", "column": "store_name", "filters": [_IS_CURRENT]},
    # Not an SCD — one row per vendor.
    "vendor_id": {"table": "dim_vendor", "column": "vendor_id", "filters": []},
}


def _population_for(dimension: list) -> "dict | None":
    """The declared roster for a single-dimension call, or None."""
    dims = list(dimension or [])
    return _DIMENSION_POPULATIONS.get(dims[0]) if len(dims) == 1 else None


def _population_meta(population: dict, dimension: list, population_filters: list,
                     result) -> "dict | None":
    """What the answer must be told about completeness: which roster was used,
    how big it is, and how many of its entities had no row at all.

    This is the half of the fix that is not SQL. The executor returning all
    120 SKUs is worth nothing if the prompt block still reads like an
    ordinary breakdown — the answer has to be able to say "7 of 120", and it
    can only do that if the payload states the denominator."""
    if not population or not isinstance(result, list):
        return None
    zero = sum(1 for r in result if r.get("_noRows"))
    return {
        "dimension": (dimension or [None])[0],
        "table": population["table"],
        "column": population["column"],
        "filters": list(population.get("filters") or []) + list(population_filters or []),
        "total": len(result),
        "withData": len(result) - zero,
        "withNoRows": zero,
    }


def _decorate_dim_rows(rows: list, dims: list) -> list:
    """Attach declared decorations to grouped rows. Never raises — a metric
    result must not fail because a lookup table was missing an attribute."""
    for d in dims or []:
        entry = _DIM_DECORATIONS.get(d)
        if entry is None:
            continue
        table, key, attrs = entry
        try:
            src = _metric_table_df(table)
            # SCD tables: decorate from the current version of each entity.
            if "is_current" in src.columns:
                src = src[src["is_current"].astype(bool)]
            src = src.drop_duplicates(key)
            lookups = {
                out: dict(zip(src[key], src[col]))
                for out, col in attrs.items()
                if col in src.columns and key in src.columns
            }
        except Exception:
            continue
        for row in rows:
            for out, mapping in lookups.items():
                v = mapping.get(row.get(d))
                # Every row gains the key even when the lookup misses — the
                # answer validator's format contract rejects ragged key sets.
                # A miss must not clobber a hit from an earlier dimension
                # (grouped by sku_id AND sku_name, either may resolve it).
                if isinstance(v, str) and v:
                    row[out] = v
                elif out not in row:
                    row[out] = ""
    return rows


def _spec_key(spec: dict) -> str:
    """A stable name for a spec in engine logs / the parity report. The metric's
    own name never reaches the executor (the api-server POSTs the spec, not the
    label), so identify it by what it computes."""
    return f"{spec.get('table')}.{spec.get('aggregation')}({spec.get('column')})"


_TOP_K_KEYS = {"compareOffsetDays", "compareWindow", "direction", "k"}
_TOP_K_MAX = 100


def _normalize_top_k_by_change(raw):
    """Validate the `topKByChange` payload — the rank-by-period-over-period-
    change primitive (see metric_sql._run_top_k_by_change and metric-tool.ts's
    TopKByChange). Mirrors the api-server's own normaliser, so a call that got
    past it can only fail here on something the api-server cannot see."""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        _metric_400("topKByChange must be an object")
    unknown = sorted(set(raw) - _TOP_K_KEYS)
    if unknown:
        _metric_400(f"topKByChange has unknown key(s) {unknown}; allowed: {sorted(_TOP_K_KEYS)}")

    def _int(key, minimum):
        v = raw.get(key)
        if v is None:
            _metric_400(f"topKByChange.{key} is required")
        if isinstance(v, bool):
            _metric_400(f"topKByChange.{key} must be an integer")
        if isinstance(v, str) and v.strip().isdigit():
            v = int(v)
        if isinstance(v, float) and v.is_integer():
            v = int(v)
        if not isinstance(v, int):
            _metric_400(f"topKByChange.{key} must be an integer")
        if v < minimum:
            _metric_400(f"topKByChange.{key} must be >= {minimum}")
        return v

    k = _int("k", 1)
    if k > _TOP_K_MAX:
        _metric_400(f"topKByChange.k must be <= {_TOP_K_MAX}")
    direction = raw.get("direction") or "increase"
    if direction not in metric_sql._CHANGE_DIRECTIONS:
        _metric_400(f"topKByChange.direction must be one of {list(metric_sql._CHANGE_DIRECTIONS)}")
    out = {"compareOffsetDays": _int("compareOffsetDays", 1), "direction": direction, "k": k}
    # compareWindow {start, end} (4-Oct-2026, PilotStore J17): an explicit
    # comparison window that overrides the shift — September vs August is
    # 1-30 Sep vs 1-31 Aug, which no single day offset gives (a 31-day shift
    # of September ends on 30 Aug and drops the 31st).
    cw = raw.get("compareWindow")
    if cw is not None:
        if not isinstance(cw, dict) or sorted(cw) != ["end", "start"]:
            _metric_400("topKByChange.compareWindow must be {start, end} (ISO dates)")
        try:
            start, end = Date.fromisoformat(str(cw["start"])), Date.fromisoformat(str(cw["end"]))
        except ValueError:
            _metric_400("topKByChange.compareWindow dates must be ISO YYYY-MM-DD")
        if start > end:
            _metric_400("topKByChange.compareWindow.start must not be after its end")
        out["compareWindow"] = {"start": start.isoformat(), "end": end.isoformat()}
    return out


def _snapshot_call(spec: dict, dimension: list, call_filters: list, date_range):
    """(dateRange, spec) a SIMPLE spec actually runs with — the caller's own,
    except on a snapshot table (layers.SNAPSHOTS) when the call does not put
    the date on itself (date_window.snapshot_series_requested):
      * no dateRange  → the latest snapshot (date_window.snapshot_date_range);
      * a dateRange   → the latest snapshot INSIDE that window (latestOnly),
                        never the sum of the snapshots in it — and with
                        topKByChange, each of its two windows reads its own
                        latest snapshot (stock now vs stock N days ago).
    Left alone: the weekday-matched baseline specs, a series over dates by
    definition."""
    if not isinstance(spec, dict) or spec.get("kind") != "simple":
        return date_range, spec
    table = spec.get("table")
    if _layers.snapshot_column(table) is None or not _metric_table_known(table):
        return date_range, spec
    if spec.get("sameWeekdayWindowDays") or spec.get("baselineWindow"):
        return date_range, spec
    touched = list(dimension or []) + list((spec.get("preAggregate") or {}).get("groupBy") or [])
    touched += [(f or {}).get("column") for f in list(spec.get("filters") or []) + list(call_filters or [])]
    date_col = _metric_date_col_from_cols(table, _metric_table_columns(table))
    if not date_col or snapshot_series_requested(date_col, touched):
        return date_range, spec
    if not date_range:
        return snapshot_date_range(date_range, date_col=date_col, series_columns=touched), spec
    if spec.get("latestOnly"):
        return date_range, spec
    return date_range, {**spec, "latestOnly": True}


def _run_simple(spec: dict, dimension: list, call_filters: list, date_range, strict_filters: bool,
                join=None, stats: dict = None, top_k_by_change: dict = None,
                include_zeros: bool = False, population_filters: list = None,
                is_raw: bool = False):
    """A `kind:"simple"` spec, as ONE statement over the table's relation.

    This function used to be 155 lines of pandas with the compiler bolted on
    in front of it: `metric_sql.run_simple` first, and anything it declined
    dropped through to the whole-table decode below. Nothing declines any
    more (the 8-Sep fallback closure), the pandas body is deleted, and what is
    left is the dispatch.

    `MetricError` is the 400 the pandas body used to raise, word for word —
    an unknown column, a dimension the table lacks, a preAggregate grouping
    the column it aggregates. `NotCompilable` no longer has anywhere to drop
    to, so it surfaces as a 500 that names the spec rather than a quietly
    different number.

    `stats` is an out-parameter the compiler fills with what a dimensioned
    answer left out (rows whose dimension key is NULL — metric_sql's
    `_null_key_stats` — or, with `is_raw`, a truncated breakdown's totalRows).
    Only compute_metric passes one, because only its response can disclose it.

    `is_raw` (16-Sep-2026) marks a rawSpec-originated call — the api-server
    sets `raw: true` on the request body only when the ORIGINAL call carried
    `rawSpec` (metric-tool.ts's executeOne), never for a named dictionary
    metric. Two guards key off it: the grouped-row cap (`cap_rows`, passed to
    the compiler) and this call's own wall-clock budget (`RAWSPEC_TIMEOUT_S`,
    via `engine.time_budget`) — every `run_sql` this compilation makes,
    not only its final SELECT, shares that one budget. A dictionary metric
    gets neither: its shape was reviewed when it was added, so it is already
    bounded, and a board or pulse tile re-running one every refresh should
    never start timing out because RAWSPEC_TIMEOUT_S is tuned for someone
    else's ad-hoc query.
    """
    table = spec.get("table")
    if not _metric_table_known(table):
        _metric_400(f"unknown table {table!r}")
    date_range, spec = _snapshot_call(spec, dimension, call_filters, date_range)
    budget = engine.time_budget(RAWSPEC_TIMEOUT_S) if is_raw else contextlib.nullcontext()
    try:
        with budget:
            return metric_sql.run_simple(
                spec, dimension, call_filters, date_range, strict_filters,
                table=table,
                date_col_for=_metric_date_col_from_cols,
                virtual_dims=_VIRTUAL_DIMS,
                excluded_occasion_dates=_excluded_occasion_dates,
                join=join,
                table_known=_metric_table_known,
                stats=stats,
                top_k_by_change=top_k_by_change,
                include_zeros=include_zeros,
                population=_population_for(dimension) if include_zeros else None,
                population_filters=population_filters,
                cap_rows=is_raw,
            )
    except engine.QueryTimeout:
        _metric_400(
            f"query took longer than {RAWSPEC_TIMEOUT_S:g}s — narrow the window, filter, or use topK"
        )
    except metric_sql.MetricError as e:
        _metric_400(str(e))
    except metric_sql.NotCompilable as e:
        engine.note_fallback(_spec_key(spec), str(e))
        raise HTTPException(
            status_code=500,
            detail=f"metric {_spec_key(spec)} cannot be compiled to SQL: {e}",
        ) from e


def _run_derived(spec: dict, payload: dict) -> dict:
    """`kind:"derived"` — a custom formula or free-form join (derived_query.py):
    several steps compiled to ONE read-only DuckDB statement over this
    service's own tables. Its windows, joins and filters live inside its
    steps, so the call-level ones are refused rather than half-applied.
    Always under the rawSpec wall-clock budget; a grammar or data mistake is
    a 400 the api-server reads as a plan error."""
    for key in ("dimension", "filters", "join", "joins", "topKByChange", "includeZeros", "dateRange"):
        if payload.get(key):
            _metric_400(f"a derived query carries its {key} inside its steps — not on the call")
    try:
        with engine.time_budget(RAWSPEC_TIMEOUT_S):
            return derived_query.execute(spec.get("query"), derived_query.v3_catalog(), engine.run_sql)
    except engine.QueryTimeout:
        _metric_400(f"derived query took longer than {RAWSPEC_TIMEOUT_S:g}s — window the first step or filter earlier")
    except derived_query.DerivedQueryError as e:
        _metric_400(f"derived query: {e}")
    except HTTPException:
        raise
    except Exception as e:  # a DuckDB binder/conversion error is the query's mistake, not the service's
        msg = str(e).split("\n")[0][:300]
        _metric_400(f"derived query could not run: {msg}")


def _run_store_attr(spec: dict, dimension: list, call_filters: list = None, strict_filters: bool = True):
    """A store attribute (sqft / staff / planning baseline), optionally scoped.

    call_filters MUST be honoured here. As the denominator of a ratio it used
    to be ignored, so `sales_per_sqft` filtered to one store divided THAT
    store's sales by the WHOLE NETWORK's floor space — Jayanagar read
    Rs 1,057/sqft against a true Rs 10,364. The ratio branch already accepts
    store_id/store_name/zone filters for a store_attr side (see _run_spec);
    they simply never arrived. An unknown filter column raises rather than
    being dropped, matching _run_simple's fail-closed contract.
    """
    attr = spec.get("attr")
    if attr not in _STORE_ATTRS:
        _metric_400(f"unknown store attr {attr!r}")

    def attr_of(s: dict):
        if attr == "sqft":
            return s["sqft"]
        if attr == "staff_count":
            return s.get("staff")
        return baseline.get(s["id"])

    baseline = _config.baseline_sales()
    _ATTR_FILTER_COLS = {"store_id": "id", "store_name": "name", "zone": "zone"}
    stores = list(_config.stores())
    for f in call_filters or []:
        col, op, val = f.get("column"), f.get("op"), f.get("value")
        key = _ATTR_FILTER_COLS.get(col)
        if key is None:
            # Inside a ratio (strict_filters=False) the OTHER side owns this
            # column — e.g. a date filter on the sales numerator has nothing to
            # say about square footage. Skipping is correct there, and the ratio
            # branch has already checked the column exists on at least one side.
            # Standalone (strict) an unknown column is a mistake, not a no-op.
            if not strict_filters:
                continue
            _metric_400(
                f"store attr {attr!r} cannot be filtered by {col!r} "
                f"(supported: {', '.join(sorted(_ATTR_FILTER_COLS))})"
            )
        if op == "eq":
            stores = [s for s in stores if s.get(key) == val]
        elif op == "in":
            wanted = val if isinstance(val, list) else [val]
            stores = [s for s in stores if s.get(key) in wanted]
        else:
            _metric_400(f"store attr filters support eq/in, got {op!r}")

    dims = dimension or []
    if dims:
        for d in dims:
            if d not in ("store_id", "store_name"):
                _metric_400(f"store attrs only support store_id/store_name dimensions, got {d!r}")
        key = "id" if "store_id" in dims else "name"
        dim_name = "store_id" if key == "id" else "store_name"
        return [{dim_name: s[key], "value": _metric_num(attr_of(s))} for s in stores]
    return _metric_num(sum(attr_of(s) or 0 for s in stores))


def _run_baseline_window(spec: dict, call_filters: list, date_range, strict_filters: bool, dimension: list = None):
    """RCA anomaly gate: sum of each date's own weekday-matched baseline
    expectation (median of trailing-28d same-weekday totals), across the
    latest N days ending at the (dateRange-filtered) latest date — one
    HTTP round-trip instead of N.

    With `dimension`, returns a series of per-group expectations instead of
    one scalar — each group's own weekday-matched baseline (RCA's
    per-segment "vs its own expected", not just "vs the prior window").
    _run_simple already appends dims to preAggregate.groupBy and takes the
    MEDIAN per group, so per-day per-group values are correct by the same
    mechanism the scalar path uses; this just accumulates per key.

    Internally loops _run_simple once per day, each anchored via
    dateRange:{end: that day} with sameWeekdayWindowDays:28 set on a copy
    of the spec — same mechanism sameWeekdayWindowDays already uses for a
    single day, just summed across N days in-process (pandas, no LLM,
    milliseconds each).

    Weekday-matched baseline convention (core rule 10): "the baseline"
    always means the MEDIAN of that weekday's totals over the trailing
    28 days — never a sum or average of them. Most tables are multi-row-
    per-date (e.g. agg_trading_day is store×day, 12 store rows per date), so the
    per-date total must be collapsed FIRST via preAggregate before the
    weekday-median makes sense — the baseline convention already declares this
    (preAggregate SUM + outer MEDIAN), but a plain metric like daily_sales
    (SUM, no preAggregate) does not. If the caller's spec lacks
    preAggregate, inject one using the spec's own aggregation as the
    per-date collapse (e.g. SUM for a sum-type metric — "network total for
    that date"), then force the OUTER aggregation to MEDIAN regardless of
    the metric's native one. A no-op for tables already one-row-per-date.
    """
    n = int(spec["baselineWindow"])
    table = spec.get("table")
    if not _metric_table_known(table):
        _metric_400(f"unknown table {table!r}")
    dcol = _metric_date_col_from_cols(table, _metric_table_columns(table))
    if dcol is None:
        _metric_400(f"baselineWindow needs a date column on {table!r}")
    latest = _metric_latest_day(table, date_range)
    if latest is None:
        return None
    anchor = Date.fromisoformat(latest)

    day_spec = {k: v for k, v in spec.items() if k != "baselineWindow"}
    if "preAggregate" not in day_spec:
        # Collapse on the table's OWN date column — "date" for the legacy
        # CSV tables, order_date / event_date / ... for the v3 facts (a
        # hard-coded "date" 400'd every fact_order_line baseline, 7-Sep).
        day_spec["preAggregate"] = {"groupBy": [dcol], "aggregation": day_spec["aggregation"]}
    day_spec["aggregation"] = "MEDIAN"
    day_spec["sameWeekdayWindowDays"] = 28
    dims = list(dimension or [])
    if dims:
        by_key: dict = {}
        any_data = False
        for i in range(n):
            d = (anchor - timedelta(days=i)).isoformat()
            rows = _run_simple(day_spec, dims, call_filters, {"end": d}, strict_filters=strict_filters)
            for row in rows or []:
                v = row.get("value")
                if v is None:
                    continue
                any_data = True
                key = tuple(row[dm] for dm in dims)
                by_key[key] = by_key.get(key, 0.0) + v
        if not any_data:
            return None
        return [{**dict(zip(dims, key)), "value": _metric_num(total)} for key, total in sorted(by_key.items())]
    total = 0.0
    any_data = False
    for i in range(n):
        d = (anchor - timedelta(days=i)).isoformat()
        val = _run_simple(day_spec, [], call_filters, {"end": d}, strict_filters=strict_filters)
        if val is not None:
            any_data = True
            total += val
    return total if any_data else None


def _joined_columns(join) -> set:
    """Column names the call's enrichment join(s) bring onto the base table.
    `join` is one descriptor or a list of them (see compute_metric)."""
    out = set()
    for j in (join if isinstance(join, list) else [join]):
        if isinstance(j, dict):
            out.update(j.get("select") or [])
    return out


def _run_spec(spec: dict, dimension: list, call_filters: list, date_range, strict_filters=True,
              join=None, stats: dict = None, top_k_by_change: dict = None,
              include_zeros: bool = False, population_filters: list = None,
              is_raw: bool = False, ratio_parts: bool = False):
    kind = spec.get("kind")
    if kind == "simple":
        if spec.get("baselineWindow"):
            # A weekday-matched expectation for an entity with no history is
            # not "0", it is undefined — completing that roster would invent a
            # baseline. Say so instead of filling it.
            if include_zeros:
                _metric_400("includeZeros cannot be combined with baselineWindow — a "
                            "weekday-matched expectation for an entity with no rows is "
                            "undefined, not zero")
            if top_k_by_change:
                _metric_400(
                    "topKByChange cannot be combined with a baselineWindow metric — a weekday-matched "
                    "expectation and a period-over-period delta are two different comparisons"
                )
            # N days x one statement each; a null-key probe per day would be N
            # extra queries to report the same hole N times. Left alone. Not
            # given the rawSpec row cap/timeout either — is_raw is not
            # threaded into this loop; see the module-level note in
            # compute_metric for why that is an accepted, narrow gap.
            return _run_baseline_window(spec, call_filters, date_range, strict_filters, dimension)
        return _run_simple(spec, dimension, call_filters, date_range, strict_filters, join, stats,
                           top_k_by_change, include_zeros, population_filters, is_raw)
    if include_zeros and kind in ("ratio", "registry", "store_attr"):
        # A ratio's roster completion is ambiguous (a filled numerator over a
        # filled denominator is 0/0), a registry function owns its own shape,
        # and store_attr already returns every store. Narrow and honest beats
        # broad and silently wrong — this feature exists because of the latter.
        _metric_400(
            f"includeZeros is only supported for a simple metric, not a {kind} one — call the "
            "underlying count/sum metric with includeZeros to find the entities with none"
        )
    if top_k_by_change:
        # Deliberately narrow. Ranking by change means one number per group per
        # window, and only a simple spec has one column to compute it from: a
        # ratio is two, a registry function owns its own computation, and a
        # store attribute has no date axis at all. Say which metric kinds do
        # work rather than silently ignoring the field and returning an
        # unranked breakdown the answer model would then sort by hand.
        _metric_400(
            f"topKByChange is only supported for single-column (simple) metrics, not {kind!r} — "
            "rank on the underlying count/sum metric instead"
        )
    if kind == "store_attr":
        return _run_store_attr(spec, dimension, call_filters, strict_filters)
    if kind == "ratio":
        num_spec, den_spec = spec.get("numerator"), spec.get("denominator")
        if not num_spec or not den_spec:
            _metric_400("ratio spec needs numerator and denominator")
        # Each call-time filter must apply to at least one side; sides then
        # skip filters whose column they don't carry (strict=False).
        # A column the call's enrichment join(s) bring in counts as carried —
        # it is not on either side's file, but it IS on the rows both sides
        # scan (the join is applied to each side identically, below).
        joined_cols = _joined_columns(join)
        for f in call_filters or []:
            col = f.get("column")
            found = col in joined_cols
            for side in (num_spec, den_spec):
                if side.get("kind") == "simple" and _metric_table_known(side.get("table")):
                    if col in _metric_table_columns(side["table"]):
                        found = True
                elif side.get("kind") == "store_attr" and col in ("store_id", "store_name", "zone"):
                    found = True
            if not found:
                _metric_400(f"filter column {col!r} not found on either side of the ratio")
        # The numerator carries the disclosure: both sides drop the same
        # NULL-keyed groups, and reporting one hole once is the honest line —
        # two counts of the same missing rows would read as two problems.
        num = _run_spec(num_spec, dimension, call_filters, date_range, strict_filters=False, join=join, stats=stats)
        den = _run_spec(den_spec, dimension, call_filters, date_range, strict_filters=False, join=join)
        # Optional constant multiplier on the ratio ("per 1000 sent", "%"):
        # declared on the spec (schema.ts ratio.scale), never baked into a
        # source column. Default 1 leaves every existing ratio untouched.
        scale = spec.get("scale")
        scale = 1.0 if scale in (None, 0) else float(scale)
        if isinstance(num, list) and isinstance(den, list):
            dims = dimension or []
            den_by_key = {tuple(r[d] for d in dims): r["value"] for r in den}
            # A group the numerator has no row for is a real ZERO when the
            # numerator counts or sums (0 of 48 repeat customers is 0%, not a
            # missing category): add it from the denominator's groups (3-Oct-2026,
            # Ask v2 — J18's three 0% categories vanished: 49 groups of 116).
            # An AVG / MEDIAN / MAX numerator has no zero, so it stays absent;
            # so does a group the numerator's own filter excludes by definition
            # (a funnel step filtered to page_type = product, grouped by page_type).
            # Only for a SUBSET rate — the numerator is the denominator's rows
            # with a condition added (same table, every denominator filter also
            # on the numerator): repeat customers ÷ customers, restocked ÷
            # returned. A funnel step over a different event (views ÷ sessions)
            # has no zero to report for a group the step never reaches.
            num_filters = [f for f in (num_spec.get("filters") or []) if isinstance(f, dict)]
            den_filters = [f for f in (den_spec.get("filters") or []) if isinstance(f, dict)]
            num_filter_cols = {f.get("column") for f in num_filters}
            subset_rate = (
                num_spec.get("table") == den_spec.get("table")
                and all(any(repr(sorted(df.items())) == repr(sorted(nf.items())) for nf in num_filters) for df in den_filters)
            )
            if subset_rate and str(num_spec.get("aggregation", "")).upper() in ("SUM", "COUNT", "COUNT_DISTINCT") and not (num_filter_cols & set(dims)):
                have = {tuple(r[d] for d in dims) for r in num}
                num = list(num) + [
                    {**{d: k for d, k in zip(dims, key)}, "value": 0}
                    for key in den_by_key if key not in have and den_by_key[key] not in (None, 0)
                ]
            out = []
            for r in num:
                key = tuple(r[d] for d in dims)
                d_val = den_by_key.get(key)
                v = None if d_val in (None, 0) or r["value"] is None else r["value"] / d_val * scale
                row = {**{d: r[d] for d in dims}, "value": _metric_num(v) if v is not None else None}
                if ratio_parts:
                    # The rate's own base beside it (Ask only, `ratioParts`):
                    # "15 of 227" is quoted from here, never from a count call
                    # over a different population (2-Oct PilotStore g07/g10).
                    row["numerator"] = _metric_num(r["value"]) if r["value"] is not None else None
                    row["denominator"] = _metric_num(d_val) if d_val is not None else None
                out.append(row)
            return out
        if isinstance(num, list):
            if den in (None, 0):
                return [{**{d: r[d] for d in (dimension or [])}, "value": None} for r in num]
            return [
                {**{d: r[d] for d in (dimension or [])},
                 "value": _metric_num(r["value"] / den * scale) if r["value"] is not None else None}
                for r in num
            ]
        if isinstance(den, list):
            _metric_400("ratio with a grouped denominator but scalar numerator is not supported")
        if ratio_parts and stats is not None and not isinstance(num, dict) and not isinstance(den, dict):
            stats["ratioParts"] = {"numerator": _metric_num(num) if num is not None else None,
                                   "denominator": _metric_num(den) if den is not None else None}
        if num is None or den in (None, 0):
            return None
        return _metric_num(num / den * scale)
    if kind == "registry":
        # v4 metric-function registry: reuse the board's own computation so Ask
        # and the board return the same number (metric_registry.py / §4a).
        fn = spec.get("fn")
        try:
            val, err = metric_registry.run(
                fn, dimension=dimension, filters=call_filters, date_range=date_range
            )
        except MetricUnsupported as e:
            # The metric was asked for a slice it cannot compute. Report that,
            # rather than the unfiltered number the caller would mistake for
            # a filtered one. NOT_COMPUTABLE already has an honest path through
            # the executor and the answer prompt (core guideline 9).
            # A MetricNotComputable (brand data without the table the metric
            # needs) names its own unblocker; only a brand folder raises one.
            return {"__not_computable__": {
                "kind": "not_computable",
                "reason": f"{fn}: {e}",
                "unblockedBy": getattr(e, "unblocked_by", None)
                or "a column on this metric's own data, or a join that supplies it",
            }}
        if err:
            _metric_400(err)
        return val
    if kind == "not_computable":
        return {"__not_computable__": spec}
    _metric_400(f"unknown spec kind {kind!r}")


# ── Table profiling (agent-profile-table, 16-Sep-2026) ───────────────────────
# Read-only, summaries only — see table_profile.py's module docstring. The
# runtime twin of scripts/profile_table.py (the munim-profile-table skill),
# for a table that has no TableDef in the Ask semantic layer yet: the agent's
# describe_table only sees declared tables, so a brand-new v3 table is
# otherwise invisible to it. Same allowlist as /data/metric: v3.has_table.


@app.get("/data/v3/profile/{table}")
def v3_profile_table(table: str, top: int = Query(default=8, ge=1, le=table_profile.TOP_MAX),
                     owner: "str | None" = Query(default=None),
                     x_upload_sources: "str | None" = Header(default=None)):
    # A session upload profiles through the SAME logic (summaries only), but
    # only for its owner: `owner` is required for an upload_ name (403
    # without it), 403 for someone else's, 404 unknown/expired.
    if uploads.is_upload_name(table):
        if not owner:
            raise HTTPException(status_code=403, detail="owner is required to profile an upload table")
        uploads.ensure_sources(x_upload_sources, owner)
        try:
            uploads.lookup(table, owner)
        except uploads.UploadError as e:
            raise HTTPException(status_code=e.status, detail=str(e))
    with uploads.scoped_owner(owner):
        try:
            return table_profile.profile(table, top=top)
        except table_profile.ProfileError as e:
            raise HTTPException(status_code=404, detail=str(e))


# ── Session uploads (T11, 27-Sep-2026) ───────────────────────────────────────
# An attached CSV/XLSX as a table in the query engine — see uploads.py and
# the "Session uploads" paragraph in the metric executor's header. The
# api-server posts the parsed sheet (columns + rows) every turn; same owner +
# same hash within the TTL is the same table (`reused: true`). Nothing here
# writes to data/v3 or the manifest; a process restart forgets every upload.
#
# Every route that reads an upload also takes the `x-upload-sources` header
# (uploads.ensure_sources): a table this machine does not hold — it was
# registered on the other machine, or this one restarted — is loaded from the
# api-server's stored copy before the request is answered.


@app.post("/data/v3/uploads", status_code=201)
def v3_upload_create(payload: dict = Body(...)):
    """201 {table, owner, name, hash, rowCount, columns: [{name, type}],
    expiresAt, reused}. 400 malformed / empty; 413 over MAX_ROWS (50,000),
    MAX_COLUMNS (64) or MAX_CELLS (1,000,000)."""
    try:
        return uploads.register(
            payload.get("owner"), payload.get("name"), payload.get("hash"),
            payload.get("columns"), payload.get("rows"), payload.get("ttlMinutes"))
    except uploads.UploadError as e:
        raise HTTPException(status_code=e.status, detail=str(e))


@app.get("/data/v3/uploads/{table}")
def v3_upload_get(table: str, owner: "str | None" = Query(default=None),
                  x_upload_sources: "str | None" = Header(default=None)):
    """The same shape as the 201 (no rows). 404 unknown/expired, 403 wrong owner."""
    uploads.sweep()
    uploads.ensure_sources(x_upload_sources, owner)
    try:
        return uploads.describe(table, owner)
    except uploads.UploadError as e:
        raise HTTPException(status_code=e.status, detail=str(e))


@app.delete("/data/v3/uploads/{table}", status_code=204)
def v3_upload_delete(table: str, owner: "str | None" = Query(default=None)):
    uploads.sweep()
    try:
        uploads.delete(table, owner)
    except uploads.UploadError as e:
        raise HTTPException(status_code=e.status, detail=str(e))
    return Response(status_code=204)


@app.get("/data/v3/values/search")
def v3_values_search(
    table: str,
    column: str,
    query: str,
    k: int = Query(default=value_search.K_DEFAULT, ge=1, le=value_search.K_MAX),
    owner: "str | None" = Query(default=None),
    x_upload_sources: "str | None" = Header(default=None),
):
    """Fuzzy value search (agent-value-discovery, 16-Sep-2026) — see
    value_search.py's module docstring for the scoring rules and why. The
    Ask agent's `distinct_values` tool and the workflow's value-discovery
    hook (ASK_VALUE_DISCOVERY) are both callers; this endpoint makes no
    decision about what to DO with the ranking (substitute / ask / give up)
    — that is the caller's job, in code, against its own confidence bar.

    `owner` (T11): who is asking — an `upload_` table (uploads.py) resolves
    only for its owner; unknown, expired or another owner's is the metric
    path's 400 "unknown upload table … — attach the file again". A universe
    table ignores it.
    """
    if uploads.is_upload_name(table):
        uploads.sweep()
        uploads.ensure_sources(x_upload_sources, owner)
        try:
            uploads.resolve_upload(table, owner)
        except uploads.UploadError as e:
            raise HTTPException(status_code=e.status, detail=str(e))
    try:
        with uploads.scoped_owner(owner):
            return value_search.search(table, column, query, k=k)
    except value_search.ValueSearchError as e:
        # Unknown table mirrors /data/v3/profile/<table>'s 404 (a name the
        # caller should have gotten from the TABLE INDEX / manifest);
        # anything else (unknown column, empty query, a stale upload) is a
        # malformed request.
        status = 404 if str(e).startswith("unknown v3 table") else 400
        raise HTTPException(status_code=status, detail=str(e))


@app.get("/data/v3/values/describe")
def v3_values_describe(
    table: str,
    idColumn: str,
    ids: str = Query(..., description="comma-separated ids"),
    owner: "str | None" = Query(default=None),
):
    """Distinguishing attributes for a handful of candidate ids
    (agent-value-discovery-wording, 17-Sep-2026) — the workflow value-discovery
    hook's ambiguous-candidate clarifying question needs more than a bare
    name+id when several current rows share the exact same name (dim_sku's
    own documented duplicate-name gotcha). See value_search.py's
    DESCRIBE_COLUMNS module doc: a curated per-table column allowlist, never
    an arbitrary column — a table with no entry there 404s the same way an
    unknown v3 table does. `owner` is accepted for symmetry with
    /values/search (T11); no upload has describe columns, so an `upload_`
    table 404s here regardless of owner.
    """
    id_list = [i.strip() for i in ids.split(",") if i.strip()]
    if not id_list:
        raise HTTPException(status_code=400, detail="ids is required")
    try:
        with uploads.scoped_owner(owner):
            candidates = value_search.describe(table, idColumn, id_list)
        return {"table": table, "idColumn": idColumn, "candidates": candidates}
    except value_search.DescribeError as e:
        status = 404 if str(e).startswith(("unknown v3 table", "no describe columns")) else 400
        raise HTTPException(status_code=status, detail=str(e))


@app.get("/data/v3/tables")
def v3_table_names():
    """Every table name published in data/v3/manifest.json, sorted — what the
    Ask agent's TABLE INDEX diffs against SEMANTIC_LAYER's declared tables to
    surface the ones with no TableDef yet (agent-engine.ts's tableIndex()).
    Manifest only, not the full v3.has_table universe: a legacy-named derived
    table (drop_sellthrough, sku_weekly_sales — v3._DERIVED) has no file and
    is reachable only by a name the semantic layer already knows, so it needs
    no discovery line."""
    manifest = _manifest.load(_v3.v3_dir())
    return sorted((manifest or {}).get("tables", {}).keys())


@app.post("/data/metric")
def compute_metric(payload: dict = Body(...), x_upload_sources: "str | None" = Header(default=None)):
    """The route. `owner` (optional, top level) is who is asking — it decides
    which session uploads (uploads.py) the call may see; every `upload_`
    reference is validated against it before anything runs."""
    owner = payload.get("owner")
    if owner is not None and (not isinstance(owner, str) or not owner.strip()):
        _metric_400("owner must be a non-empty string")
    uploads.sweep()
    if x_upload_sources and _upload_refs(payload):
        uploads.ensure_sources(x_upload_sources, owner)
    _validate_upload_refs(payload, owner)
    with uploads.scoped_owner(owner):
        return _compute_metric(payload)


def _compute_metric(payload: dict):
    spec = payload.get("spec")
    if not isinstance(spec, dict):
        _metric_400("missing spec object")
    if spec.get("kind") == "not_computable":
        return {
            "status": "NOT_COMPUTABLE",
            "reason": spec.get("reason", "metric is not computable from current data"),
            "unblockedBy": spec.get("unblockedBy"),
        }
    if spec.get("kind") == "derived":
        return _run_derived(spec, payload)
    dimension = payload.get("dimension") or []
    if not isinstance(dimension, list):
        _metric_400("dimension must be a list of column names")
    call_filters = payload.get("filters") or []
    try:
        # Validated once, up front: a malformed dateRange is a 400 (a plan
        # mistake the executor's retry can fix), never a silently unwindowed
        # number. Registry functions receive the clean form too.
        date_range = normalize_date_range(payload.get("dateRange"))
    except DateRangeError as e:
        _metric_400(str(e))
    # One enrichment join is `join` (an object) — the shape the api-server has
    # always sent and the one every internal caller here uses. Two independent
    # attributes off two different dimensions on one call ("Disney SKUs in
    # North zone stores") arrive as `joins`, a list. Additive on purpose: the
    # single-join request body is byte-for-byte what it was.
    join = payload.get("join")
    joins = payload.get("joins")
    if join is not None and not isinstance(join, dict):
        _metric_400("join must be an object")
    if joins is not None:
        if join is not None:
            _metric_400("send either join or joins, not both")
        if not isinstance(joins, list) or not all(isinstance(j, dict) for j in joins):
            _metric_400("joins must be a list of objects")
        join = joins

    # Filled by the compiler when a dimensioned answer had to drop rows whose
    # dimension key is NULL — reported in meta so the answer can disclose the
    # hole instead of presenting a partial total as the whole (see
    # metric_sql._null_key_stats).
    stats: dict = {}
    # includeZeros: complete the grouped result against the dimension's
    # declared full roster (see _DIMENSION_POPULATIONS). Validated here, so an
    # unsupported dimension is a 400 that names what IS supported rather than
    # a quietly incomplete list.
    include_zeros = payload.get("includeZeros") is True
    population_filters = payload.get("populationFilters") or []
    if not isinstance(population_filters, list):
        _metric_400("populationFilters must be a list of {column, op, value}")
    population = None
    if include_zeros:
        if len(dimension) != 1:
            _metric_400("includeZeros needs exactly one dimension — the entity whose full "
                        "list should be completed")
        population = _DIMENSION_POPULATIONS.get(dimension[0])
        if population is None:
            _metric_400(
                f"includeZeros is not available for dimension {dimension[0]!r} — supported: "
                + ", ".join(sorted(_DIMENSION_POPULATIONS))
            )
    elif population_filters:
        _metric_400("populationFilters only apply with includeZeros: true")
    top_k_by_change = _normalize_top_k_by_change(payload.get("topKByChange"))
    if top_k_by_change:
        if not dimension:
            _metric_400("topKByChange needs a dimension to rank")
        if not date_range:
            _metric_400("topKByChange needs a dateRange — the comparison window is it, shifted back")
    # Set by the api-server ONLY when the call that produced `spec` carried a
    # rawSpec (metric-tool.ts's executeOne) — never for a named dictionary
    # metric. Gates the row cap and the query timeout; see _run_simple.
    is_raw = payload.get("raw") is True
    # Ask asks for a ratio's numerator and denominator beside its value
    # (2-Oct-2026): grouped rows carry them as columns, a scalar in
    # meta.ratioParts. Off for every other caller, so board and pulse payloads
    # and the goldens read exactly as before.
    ratio_parts = payload.get("ratioParts") is True
    _coverage.reset()
    result = _run_spec(spec, dimension, call_filters, date_range, join=join, stats=stats,
                       top_k_by_change=top_k_by_change, include_zeros=include_zeros,
                       population_filters=population_filters, is_raw=is_raw, ratio_parts=ratio_parts)
    # A metric that could not honour the requested slice reports NOT_COMPUTABLE
    # rather than returning an unfiltered number the caller would read as
    # filtered. Same envelope the declared not_computable specs use above.
    if isinstance(result, dict) and "__not_computable__" in result:
        nc = result["__not_computable__"]
        return {
            "status": "NOT_COMPUTABLE",
            "reason": nc.get("reason", "metric is not computable for this slice"),
            "unblockedBy": nc.get("unblockedBy"),
        }
    # A snapshot-table call read ONE snapshot (_snapshot_call): the latest one
    # when there was no dateRange — echoed as the window — or the latest one
    # inside the asked-for window. Say so, so the answer states "as of <day>" /
    # "latest snapshot in the last 7 days" instead of implying a total.
    snapshot_range, snapshot_spec = _snapshot_call(spec, dimension, call_filters, date_range)
    one_snapshot = snapshot_range is not date_range or bool(snapshot_spec.get("latestOnly"))
    # A registry function that had to clamp its window to the data it covers
    # (metrics/coverage.py) reports the window it really used; nothing reports
    # one in legacy mode, so this is _window_meta's echo exactly as before.
    reported_window = _coverage.take()
    window = reported_window if reported_window is not None else _window_meta(spec, snapshot_range)
    body = {
        "status": "ok",
        "meta": {
            "dimension": dimension,
            "dateRange": date_range,
            "window": window,
            **({"latestSnapshot": True} if one_snapshot else {}),
            # Absent unless something was actually dropped — a "0 excluded"
            # line on every answer is noise, and noise gets ignored.
            **({"nullDropped": stats["nullDropped"]} if stats.get("nullDropped") else {}),
            # Absent unless the rawSpec row cap actually cut something — see
            # metric_sql.run_simple's cap_rows. totalRows is the TRUE group
            # count (from the query's own count(*) OVER()), not just "more
            # than the cap", so the caller can say "N of M".
            **({"truncated": True, "totalRows": stats["totalRows"]} if stats.get("truncated") else {}),
            **({"ratioParts": stats["ratioParts"]} if stats.get("ratioParts") else {}),
        },
    }
    if include_zeros:
        # The completeness disclosure — see _population_meta. Present whenever
        # the caller asked for a completed roster, so the answer stage can
        # state "N of M" instead of reading a subset as the whole.
        body["meta"]["population"] = _population_meta(population, dimension, population_filters, result)
    if top_k_by_change:
        # The OTHER half of a rank-by-change answer: the concrete dates
        # "prior" means, echoed back so the caller labels the comparison
        # column with real dates instead of an opaque offset.
        body["meta"]["topKByChange"] = top_k_by_change
        if top_k_by_change.get("compareWindow"):
            body["meta"]["compareWindow"] = dict(top_k_by_change["compareWindow"])
        elif window and window.get("start") and window.get("end"):
            back = timedelta(days=top_k_by_change["compareOffsetDays"])
            body["meta"]["compareWindow"] = {
                "start": (Date.fromisoformat(window["start"]) - back).isoformat(),
                "end": (Date.fromisoformat(window["end"]) - back).isoformat(),
            }
    if payload.get("weekReadings") is True and not isinstance(result, list) and not dimension \
            and not one_snapshot and window and window.get("end"):
        readings = _week_readings(spec, call_filters, date_range, window["end"], join, is_raw)
        if readings:
            body["meta"]["weekReadings"] = readings
    if isinstance(result, list):
        # Decorate here, ONCE, regardless of spec kind (simple/ratio/registry)
        # — a registry-kind metric (e.g. product_opportunity_score grouped by
        # sku_id) gets the same _image/_name treatment a simple-kind spec
        # does, with no per-metric join code. See _DIM_DECORATIONS.
        body["series"] = _decorate_dim_rows(result, dimension)
    else:
        body["value"] = result
    return body

def _week_readings(spec: dict, call_filters, date_range, latest: str, join, is_raw: bool) -> list:
    """The calendar-week readings beside a rolling 7-day scalar (fix 2,
    6-Oct-2026): the same metric, filters and join over each Monday–Sunday
    window date_window.week_readings names, so "last week" / "this week" can
    be answered both ways from executed numbers. Opt-in (`weekReadings: true`,
    Ask only), so board and golden payloads are unchanged. A reading that fails
    is left out — it never breaks the main figure."""
    out = []
    for w in week_readings(latest, date_range):
        try:
            _coverage.reset()
            v = _run_spec(spec, [], call_filters, {"start": w["start"], "end": w["end"]}, join=join, stats={},
                          top_k_by_change=None, include_zeros=False, population_filters=[], is_raw=is_raw,
                          ratio_parts=False)
            _coverage.take()
        except Exception:
            continue
        if isinstance(v, dict) or isinstance(v, list):
            continue
        out.append({**w, "value": _metric_num(v) if v is not None else None})
    return out


def _excluded_dates_for(exclusions) -> set:
    """Resolve a declared calendar exclusion — a generic date lookup
    {table, dateColumn, column, values} on any dimension table — into a set
    of ISO dates. Retail declares dim_date.occasion_phase ∈ {peak, post};
    a finance tenant would declare an is_month_end flag. Nothing here names
    a column: the declaration does. Any failure yields an empty set so a bad
    declaration weakens the baseline race rather than breaking the gate."""
    return set(_calendar_lookup(exclusions).keys())


def _calendar_lookup(exclusions) -> dict:
    """The declared calendar as {ISO date: {"phase": <column value>, "label":
    <labelColumn value or None>}} for every date whose `column` is one of
    `values`. The keys are the excluded dates; the labels let the gate name
    the occasion for the current and comparison windows (context the answer
    may cite, never a cause). Empty on any failure."""
    if not isinstance(exclusions, dict):
        return {}
    try:
        table = exclusions.get("table")
        if not _metric_table_known(table):
            return {}
        df = _metric_table_df(table)
        col, dcol = exclusions.get("column"), exclusions.get("dateColumn") or "date"
        label_col = exclusions.get("labelColumn")
        values = exclusions.get("values")
        if col not in df.columns or dcol not in df.columns or not isinstance(values, list):
            return {}
        mask = df[col].isin(values)
        out = {}
        for _, row in df.loc[mask].iterrows():
            label = row[label_col] if label_col and label_col in df.columns else None
            if label is not None and not isinstance(label, str):
                label = None if label != label else str(label)  # NaN → None
            out[str(row[dcol])[:10]] = {"phase": str(row[col]), "label": label}
        return out
    except Exception:
        return {}


@app.post("/data/anomaly-gate")
def anomaly_gate_endpoint(payload: dict = Body(...)):
    """Anomaly gate v2 (.agents/specs/anomaly-gate-v2.md): the daily series
    for a simple/ratio spec over ~400 days of history, optionally grouped by
    one dimension, turned into an evidence table — baseline chosen by
    backtest, a test by metric kind, BH across the slices. The metric
    semantics stay in _run_simple; anomaly_gate.py only reads series."""
    spec = payload.get("spec")
    if not isinstance(spec, dict):
        _metric_400("missing spec object")
    dimension = payload.get("dimension") or []
    if not isinstance(dimension, list) or len(dimension) > 2:
        _metric_400("dimension must be a list of at most two column names")
    try:
        date_range = normalize_date_range(payload.get("dateRange"))
    except DateRangeError as e:
        _metric_400(str(e))
    profile = payload.get("profile") or {}
    calendar = _calendar_lookup(profile.get("exclusions")) if isinstance(profile, dict) else {}
    excluded = set(calendar.keys())

    def _date_col(table):
        if not _metric_table_known(table):
            return None
        return _metric_date_col_from_cols(table, _metric_table_columns(table))

    # The same one-hop enrichment join compute_metric accepts, so a slice
    # dimension the table lacks (category via products) rides on the join
    # the api-server's resolver named — verified by the executor's match-rate
    # and FD guards exactly as any grouped call is.
    join = payload.get("join")
    joins = payload.get("joins")
    if joins is not None:
        join = joins

    def _run(spec_, dims, call_filters, dr):
        return _run_simple(spec_, dims, call_filters, dr, strict_filters=True, join=join)

    return anomaly_gate.run_gate(
        {**payload, "dateRange": date_range},
        run_simple=_run,
        latest_day=_metric_latest_day,
        date_col_for=_date_col,
        resolve_window=resolve_window,
        excluded_dates=excluded,
        calendar=calendar,
    )


@app.get("/data/l0")
def l0_read(as_of: "str | None" = Query(None, alias="asOf", pattern=r"^\d{4}-\d{2}-\d{2}$"), days: int = Query(21, ge=1, le=200)):
    """Each visible board's L0 figures by day and the gate's reading of each (l0.py)."""
    calendar = _calendar_lookup({"table": "dim_date", "dateColumn": "date", "column": "occasion_phase", "values": ["peak", "post"], "labelColumn": "occasion_code"})
    return l0.read(as_of, days, set(calendar))


@app.post("/data/dimension-profile")
def dimension_profile_endpoint(payload: dict = Body(...)):
    """How informative one dimension is for one metric on this brand's recent
    weeks (.agents/specs/rca-augmented-analytics.md §14): the gate's request
    shape plus `dimension`, `since`, `scoreTo`. Returns the profile and a verdict."""
    spec = payload.get("spec")
    if not isinstance(spec, dict):
        _metric_400("missing spec object")
    try:
        date_range = normalize_date_range(payload.get("dateRange"))
    except DateRangeError as e:
        _metric_400(str(e))

    def _date_col(table):
        if not _metric_table_known(table):
            return None
        return _metric_date_col_from_cols(table, _metric_table_columns(table))

    join = payload.get("joins") if payload.get("joins") is not None else payload.get("join")

    def _run(spec_, dims, call_filters, dr):
        return _run_simple(spec_, dims, call_filters, dr, strict_filters=True, join=join)

    return dimension_profile.run(
        {**payload, "dateRange": date_range},
        run_simple=_run,
        latest_day=_metric_latest_day,
        date_col_for=_date_col,
        resolve_window=resolve_window,
    )


@app.post("/data/change-points")
def change_points_endpoint(payload: dict = Body(...)):
    """Level shifts on one metric's daily series
    (.agents/specs/rca-augmented-analytics.md §3): same request shape as the
    anomaly gate (spec, filters, dateRange, join, profile) plus lookbackDays.
    Returns {status, shifts, regimes, window}."""
    spec = payload.get("spec")
    if not isinstance(spec, dict):
        _metric_400("missing spec object")
    try:
        date_range = normalize_date_range(payload.get("dateRange"))
    except DateRangeError as e:
        _metric_400(str(e))
    profile = payload.get("profile") or {}
    calendar = _calendar_lookup(profile.get("exclusions")) if isinstance(profile, dict) else {}

    def _date_col(table):
        if not _metric_table_known(table):
            return None
        return _metric_date_col_from_cols(table, _metric_table_columns(table))

    join = payload.get("joins") if payload.get("joins") is not None else payload.get("join")

    def _run(spec_, dims, call_filters, dr):
        return _run_simple(spec_, dims, call_filters, dr, strict_filters=True, join=join)

    return change_points.run(
        {**payload, "dateRange": date_range},
        run_simple=_run,
        latest_day=_metric_latest_day,
        date_col_for=_date_col,
        resolve_window=resolve_window,
        excluded_dates=set(calendar.keys()),
    )


def _occasion_master() -> list:
    """The brand's occasion calendar as [{name, code, peak, preDays, postDays,
    major}] from dim_occasion; empty when the brand has none (or on any failure)."""
    try:
        if not _metric_table_known("dim_occasion"):
            return []
        df = _metric_table_df("dim_occasion")
        if "occasion_date" not in df.columns:
            return []
        out = []
        for _, row in df.iterrows():
            peak = str(row["occasion_date"])[:10]
            if len(peak) != 10:
                continue

            def _n(col):
                v = row[col] if col in df.columns else None
                return int(v) if v is not None and v == v else 0

            name = row["occasion_name"] if "occasion_name" in df.columns else None
            code = row["occasion_code"] if "occasion_code" in df.columns else None
            out.append({
                "name": str(name) if isinstance(name, str) else (str(code) if isinstance(code, str) else "occasion"),
                "code": str(code) if isinstance(code, str) else None,
                "peak": peak,
                "preDays": _n("pre_days"),
                "postDays": _n("post_days"),
                "major": bool(row["is_major"]) if "is_major" in df.columns and row["is_major"] == row["is_major"] else False,
            })
        return sorted(out, key=lambda o: o["peak"])
    except Exception:
        return []


@app.post("/data/events")
def events_endpoint(payload: dict = Body(default={})):
    """The dated events on record that touch a window
    (.agents/specs/rca-augmented-analytics.md §4.1): today the occasion
    calendar. Body {from, to}; an occasion touches the window when its run-up
    to post days overlap it. Returns {events: [{kind: "occasion", name, code,
    peak, preDays, postDays, start, end, major}]}."""
    lo, hi = str(payload.get("from") or "")[:10], str(payload.get("to") or "")[:10]
    events = []
    for o in _occasion_master():
        start = event_effect._plus(o["peak"], -o["preDays"])
        end = event_effect._plus(o["peak"], o["postDays"])
        if (not hi or start <= hi) and (not lo or end >= lo):
            events.append({"kind": "occasion", **o, "start": start, "end": end})
    return {"events": events}


@app.post("/data/event-effect")
def event_effect_endpoint(payload: dict = Body(...)):
    """What a dated event did to one metric, against the days around it
    (.agents/specs/rca-augmented-analytics.md §4.2): the gate's request shape
    (spec, filters, join, profile) plus `event` and, for an onset, `postLen`.
    Returns the verdict (lift / drop / no-measurable-effect / cannot-tell),
    the effect and its band, the reference used and what else was near it."""
    spec = payload.get("spec")
    if not isinstance(spec, dict):
        _metric_400("missing spec object")
    profile = payload.get("profile") or {}
    calendar = _calendar_lookup(profile.get("exclusions")) if isinstance(profile, dict) else {}

    def _date_col(table):
        if not _metric_table_known(table):
            return None
        return _metric_date_col_from_cols(table, _metric_table_columns(table))

    join = payload.get("joins") if payload.get("joins") is not None else payload.get("join")

    def _run(spec_, dims, call_filters, dr):
        return _run_simple(spec_, dims, call_filters, dr, strict_filters=True, join=join)

    out = event_effect.run(
        payload,
        run_simple=_run,
        latest_day=_metric_latest_day,
        date_col_for=_date_col,
        calendar=calendar,
        occasions=_occasion_master(),
    )
    if not payload.get("rows"):
        out.pop("rows", None)                            # the per-day table only on request
    return out


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/data/engine")
def engine_status():
    """Which query engine this process is running, and every metric spec that
    fell back to pandas with the reason. Read by scripts/parity.py; safe to
    read anywhere — it computes nothing."""
    return engine.status()


# ── Data version ──────────────────────────────────────────────────────────────
# Deterministically hash the CONTENTS of source CSV/Parquet files under
# DATA_DIR and DATA_V3_DIR, combined with each file's relative name, without
# loading any frames. A publish that rewrites files with identical bytes (or
# only touches mtimes) must not change the version — mtime-based hashing
# invalidated every snapshot on every publish regardless of whether content
# actually changed, triggering a full warming storm.
#
# Per-file content hashes are memoised keyed by (size, mtime_ns) so repeated
# calls — including the two forced recomputations the 409 consistency
# middleware performs per materialized request — don't re-read unchanged
# files. `force=true` always re-stats every file but still reuses the memo
# when a file's size and mtime are unchanged since the last read.
# Cached briefly (10 seconds) so repeated calls are cheap.

# A brand folder (brand.py) replaces DATA_V3_DIR with <brand>/v3 — v3.v3_dir(),
# the CURRENT request's brand. Every cache below is per brand (multi-brand):
# each brand's data has its own version.
def __getattr__(name):
    # `main._DATA_V3_DIR` (scripts, tests): the CURRENT brand's v3 folder.
    if name == "_DATA_V3_DIR":
        return _v3.v3_dir()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


_version_cache: dict = _brand.scoped(lambda: {"version": None, "computed_at": None, "business_date": None, "ts": 0.0})
_version_lock = threading.Lock()
_VERSION_CACHE_TTL = 10.0  # seconds

# path -> (size, mtime_ns, sha256 content hash). Only ever accessed while
# holding _version_lock (from _compute_data_version), so no separate lock.
_file_content_hash_cache: dict[str, tuple[int, int, str]] = _brand.scoped(dict)

# The manifest as last read by _compute_data_version (under _version_lock),
# and the files it disagreed with — surfaced on /data/version.
_manifest_state: dict = _brand.scoped(lambda: {"manifest": None, "stale": {}})


def _content_hash_for_file(p: Path) -> str | None:
    """Return the memoised SHA-256 content hash for a file.

    Re-reads and re-hashes the file only when its size or nanosecond mtime
    has changed since the last call; otherwise returns the cached hash
    without touching file bytes.
    """
    try:
        st = p.stat()
    except OSError:
        return None
    key = str(p)
    cached = _file_content_hash_cache.get(key)
    if cached is not None and cached[0] == st.st_size and cached[1] == st.st_mtime_ns:
        return cached[2]
    try:
        digest = hashlib.sha256(p.read_bytes()).hexdigest()
    except OSError:
        return None
    _file_content_hash_cache[key] = (st.st_size, st.st_mtime_ns, digest)
    return digest


# ── Compute version ──────────────────────────────────────────────────────────
# A snapshot is a function of (data, code). Hashing only the data files means a
# publish that changes a CALCULATION (v3.py, product.py, metrics/, semantic/…)
# with identical data would keep serving the old cached numbers until the data
# next changed. So the compute version — a content hash of this service's own
# Python sources — is folded into dataVersion: a code change is a version
# change, exactly like a data change. Computed once per process (code cannot
# change while the process runs) and overridable via COMPUTE_VERSION for
# environments that want an explicit build id instead.
_SERVICE_DIR = Path(__file__).parent
_COMPUTE_VERSION_EXCLUDE_DIRS = {".venv", "venv", "__pycache__", ".pytest_cache", "tests"}
_compute_version_cache: dict = {"value": None}


def _compute_version() -> str:
    explicit = os.getenv("COMPUTE_VERSION")
    if explicit:
        return explicit.strip()
    cached = _compute_version_cache["value"]
    if cached is not None:
        return cached
    h = hashlib.sha256()
    for p in sorted(_SERVICE_DIR.rglob("*.py")):
        rel = p.relative_to(_SERVICE_DIR)
        if any(part in _COMPUTE_VERSION_EXCLUDE_DIRS for part in rel.parts):
            continue
        try:
            h.update(rel.as_posix().encode())
            h.update(hashlib.sha256(p.read_bytes()).digest())
        except OSError:
            continue
    value = h.hexdigest()[:16]
    _compute_version_cache["value"] = value
    return value


def _compute_data_version() -> tuple[str, str | None]:
    """Hash file CONTENTS (memoised by size+mtime) of source data files.
    Returns (dataVersion, businessDate | None).

    When data/v3/manifest.json is present and current (manifest.check), the
    per-file sha256 comes from the manifest instead of re-hashing bytes; the
    inputs are identical (v3/<file> + sha256), so dataVersion is the same
    either way and a manifest publish never forces a re-warm by itself. A
    file the manifest disagrees with (size differs, unlisted) is hashed
    directly and reported under /data/version manifest.stale."""
    h = hashlib.sha256()
    data_dir = _v3.v3_dir()
    manifest = _manifest.load(data_dir)
    stale = _manifest.check(manifest, data_dir) if manifest else {}
    trusted = {}
    if manifest:
        # Per FILE, so a partitioned table (sales_line/, 9-Sep-2026) is
        # trusted part by part — the same granularity manifest.check reports.
        for e in manifest["tables"].values():
            for part in (e.get("partitions") or [e]):
                if part["file"] not in stale:
                    trusted[part["file"]] = part["sha256"]

    def _stat_dir(d: Path, namespace: str) -> None:
        # manifest.data_files is the ONE rule for what a data file is (direct
        # .parquet files plus one level of partition directories); a single
        # file's relative name is its file name, so the version of an
        # unpartitioned universe is what it was before partitions existed.
        for p in _manifest.data_files(d):
            rel = _manifest.rel_name(p, d)
            content_hash = trusted.get(rel) or _content_hash_for_file(p)
            if content_hash is None:
                continue
            # Include source namespace, relative filename, and content hash.
            h.update(f"{namespace}/{rel}".encode())
            h.update(content_hash.encode())

    _stat_dir(data_dir, "v3")

    # Fold in the compute version so a calculation change invalidates
    # snapshots exactly like a data change does.
    h.update(b"compute/")
    h.update(_compute_version().encode())

    data_version = h.hexdigest()[:32]

    _manifest_state["manifest"] = manifest
    _manifest_state["stale"] = stale

    # Business date: the manifest's agg_trading_day maxDate when it is
    # trusted; otherwise read only Parquet footer statistics (not table
    # data). If the writer omitted statistics or pyarrow is unavailable,
    # keep the version usable and report an unknown business date.
    business_date: str | None = None
    trading = (manifest or {}).get("tables", {}).get("agg_trading_day")
    if trading and trading.get("file") in trusted and trading.get("maxDate"):
        return data_version, trading["maxDate"]
    try:
        import pyarrow.parquet as pq

        parquet = pq.ParquetFile(data_dir / "agg_trading_day.parquet")
        date_index = parquet.schema_arrow.get_field_index("date")
        maxima = []
        if date_index >= 0:
            for row_group in range(parquet.metadata.num_row_groups):
                statistics = parquet.metadata.row_group(row_group).column(date_index).statistics
                if statistics and statistics.has_min_max:
                    maxima.append(statistics.max)
        if maxima:
            latest = max(maxima)
            business_date = latest.isoformat() if hasattr(latest, "isoformat") else str(latest)
    except Exception:
        business_date = None

    return data_version, business_date


def _business_date_or_none() -> "str | None":
    """The tenant's latest data day (agg_trading_day's last day) — the anchor
    every relative window ends on (date_window.set_data_edge_provider)."""
    try:
        return _current_data_version()["business_date"]
    except Exception:
        return None


set_data_edge_provider(_business_date_or_none)


def _current_data_version(force: bool = False) -> dict:
    now = time.monotonic()
    with _version_lock:
        if (
            force
            or _version_cache["version"] is None
            or (now - _version_cache["ts"]) > _VERSION_CACHE_TTL
        ):
            dv, bd = _compute_data_version()
            _version_cache["version"] = dv
            _version_cache["business_date"] = bd
            _version_cache["computed_at"] = __import__("datetime").datetime.utcnow().isoformat() + "Z"
            _version_cache["ts"] = now
        return dict(_version_cache)


@app.middleware("http")
async def require_pinned_data_version(request: Request, call_next):
    """Reject a materializer read unless one source version spans the full request."""
    expected = request.headers.get("x-data-version")
    if not expected or request.url.path == "/data/version":
        return await call_next(request)

    before = _current_data_version(force=True)
    if before["version"] != expected:
        return JSONResponse(
            status_code=409,
            content={"detail": "Source data version changed before computation"},
        )
    response = await call_next(request)
    after = _current_data_version(force=True)
    if after["version"] != expected:
        return JSONResponse(
            status_code=409,
            content={"detail": "Source data version changed during computation"},
        )
    response.headers["X-Data-Version"] = expected
    return response


def _freshness_body() -> "dict | None":
    fresh = _brand.freshness()
    if fresh is None:
        return None
    return {**fresh.as_of(), "notSyncedFrom": fresh.unsynced_from(),
            "sources": fresh.raw.get("sources") or {}}


@app.get("/data/incidents")
def data_incidents_route():
    """The request's brand's data incidents (data_incidents.py; d2c writes
    data_incidents.json beside capabilities.json). Empty for the demo, a brand
    without the file, or a file naming another brand — never another brand's rows."""
    return {"brandId": _brand.current_id(), "incidents": _data_incidents.incidents()}


@app.post("/data/brand/reload")
def brand_reload():
    """After a d2c refresh replaced a brand folder's files (contract §1): forget
    THAT brand's cached brand.json, freshness and every per-brand cache, and
    recompute its data version now rather than after its 10-second cache. The
    brand is the request's (X-Munim-Brand, BrandMiddleware) — no other brand's
    state is touched. 404 for the demo (legacy). The data service has no public
    address (AGENTS.md), so the private network is its guard; the api-server's
    POST /api/brand/refresh is the authenticated caller."""
    bid = _brand.current_id()
    if bid == _brand.DEMO_BRAND_ID or _brand.current() is None:
        raise HTTPException(status_code=404, detail="no brand folder (legacy mode)")
    _brand.reset_cache(bid)
    _brand.current()
    current = _current_data_version(force=True)
    return {"brandId": bid, "dataVersion": current["version"], "businessDate": current["business_date"],
            "freshness": _freshness_body()}


@app.post("/data/brand/install")
def brand_install(body: dict = Body(...)):
    """Install a d2c brand refresh published to object storage (brand_install.py): the
    api-server's POST /api/brand/refresh sends {brandId, exportId, files: [{path, sha256,
    url}]} with signed links; only the exporter's entries are written, unchanged files are
    kept, v3/ is swapped in one rename. Then the same reset as /data/brand/reload. 404 for
    the demo; 400 for a body brandId that is not the request's brand or a refused file."""
    import brand_install  # noqa: PLC0415

    bid = _brand.current_id()
    b = _brand.current() if bid != _brand.DEMO_BRAND_ID else None
    if b is None:
        raise HTTPException(status_code=404, detail="no brand folder (legacy mode)")
    if body.get("brandId") != b.brand_id:
        raise HTTPException(status_code=400, detail="brandId is not this request's brand")
    if body.get("derived") == "munim":
        return _brand_install_and_build(b, body)
    try:
        out = brand_install.install(b.dir, body.get("files") or [])
    except brand_install.InstallError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    return {**out, "exportId": body.get("exportId"), **brand_reload()}


@app.get("/data/brands")
def brands_list():
    """Which brands this process can serve and which hold cached state now — the
    allow-list BrandMiddleware checks X-Munim-Brand against. Ids only, no data."""
    return {"mode": _brand.mode(), "default": _brand.default_brand_id(),
            "known": _brand.known_brand_ids(), "loaded": _brand.loaded_brand_ids(),
            "current": _brand.current_id()}
def _brand_install_and_build(b, body: dict):
    """A base-only delivery (d2c `"derived": "munim"`): install it with our derived tables
    built in the new folder before the swap (brand_build.py), in the background. 202 with the
    run id at once; GET /data/brand/build/{run_id} reports it. 409 while one runs for the brand."""
    import brand_build  # noqa: PLC0415
    import brand_install  # noqa: PLC0415

    try:
        files = brand_install.validate(body.get("files") or [])
    except brand_install.InstallError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    d2c_changed = body.get("changed") if isinstance(body.get("changed"), list) else None

    def work(status: dict) -> None:
        out = brand_install.install(
            b.dir, files, fetch_fn=brand_install.fetch,
            before_swap=lambda new_dir: brand_build.prepare(b.dir, new_dir, d2c_changed=d2c_changed, status=status))
        status["stage"] = "reload"
        built = out.pop("built", None)
        if built is not None:
            brand_build.record_install(b.dir, body.get("exportId"), built)
        docs = out.pop("notesDocs", None)
        if docs:
            status["notesDocs"] = docs     # for the api-server's own copy (docs=true); never logged
        status["install"] = out
        status["reload"] = brand_reload()

    try:
        status = brand_build.start(b.dir, b.brand_id, body.get("exportId"), work, d2c_changed=d2c_changed)
    except brand_build.Busy as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    return JSONResponse(status_code=202, content=status)


@app.get("/data/brand/build/{run_id}")
def brand_build_status(run_id: str, docs: bool = False):
    """A brand build's status (brand_build.py): running / ok / failed, its stage, plan, derived
    step and capabilities reconcile. `docs=true` adds the installed capabilities.json and
    brand.json once the build is ok (the api-server keeps its own copy of both)."""
    import brand_build  # noqa: PLC0415

    b = _brand.current()
    s = brand_build.get(run_id, b.dir if b is not None else None)
    if s is None or (b is not None and s.get("brandId") != b.brand_id):
        raise HTTPException(status_code=404, detail="no such build")
    notes_docs = s.pop("notesDocs", None)
    if docs and s.get("status") == "ok" and b is not None:
        import json as _json  # noqa: PLC0415

        if notes_docs:
            s["notesDocs"] = notes_docs

        for key, name in (("capabilitiesDoc", "capabilities.json"), ("brandDoc", "brand.json")):
            p = b.dir / name
            s[key] = _json.loads(p.read_text(encoding="utf-8")) if p.exists() else None
    s.pop("trace", None)
    return s


@app.get("/data/version")
def data_version(force: bool = False):
    """Cheaply hash source file stats and return the current data version.

    dataVersion: SHA-256 of (relative filename + content hash) for every
    CSV/Parquet file under DATA_DIR and DATA_V3_DIR. Changes only when a
    source file's bytes actually change, not merely its mtime.
    businessDate: latest trading date from Parquet footer statistics when present.
    computedAt: ISO-8601 UTC timestamp.
    """
    current = _current_data_version(force=force)
    with _version_lock:
        manifest = _manifest_state["manifest"]
        stale = dict(_manifest_state["stale"])
    body = {
        "dataVersion": current["version"],
        "businessDate": current["business_date"],
        "computedAt": current["computed_at"],
        # Additive: which build of the calculation code this version embeds.
        "computeVersion": _compute_version(),
        # Additive (Phase 1 step 1): the data plane's own version vector.
        # `manifest.version` is the data-only version (no compute folded in);
        # `tables` gives each table its own version so a consumer can key a
        # cache on the one table it read, plus rows/maxDate/settlingDays for
        # the refresh planner and per-table as-of reporting.
        "manifest": None,
        "tables": {},
        # Additive (d2c brand contract §1 "freshness"): how far a brand's data
        # reaches — `dataThrough` (sales complete up to it), the last synced day,
        # the pull it came from. Null in legacy mode and for a brand folder whose
        # capabilities.json has no freshness block.
        "freshness": _freshness_body(),
    }
    if manifest:
        body["manifest"] = {
            "version": manifest.get("version"),
            "generatedAt": manifest.get("generatedAt"),
            "settlingDaysDefault": manifest.get("settlingDaysDefault"),
            "stale": stale,
        }
        body["tables"] = {
            name: {
                "version": (entry.get("sha256") or "")[:16],
                "rows": entry.get("rows"),
                "dateColumn": entry.get("dateColumn"),
                "maxDate": entry.get("maxDate"),
                "settlingDays": entry.get("settlingDays"),
                "source": entry.get("source"),
                # The data layer, lineage and refresh cadence (layers.py) —
                # stage 1 of the layer-aware resolver, declared and visible.
                "layer": entry.get("layer"),
                "derivedFrom": entry.get("derivedFrom") or [],
                "refresh": entry.get("refresh"),
            }
            for name, entry in manifest["tables"].items()
            if not any(f in stale for f in _manifest.entry_files(entry))
        }
    return body


# ── The request's brand (multi-brand, brand.py) ───────────────────────────────
# Pure ASGI rather than @app.middleware("http"): the ContextVar must be set in
# the task that runs the handler (and the version middleware above), and a
# pure middleware calls the app in its own task. Added LAST, so it is the
# OUTERMOST layer — every other middleware already sees the brand.
class BrandMiddleware:
    """Binds the request's brand, and refuses anything else.

    - MUNIM_INTERNAL_TOKEN set: EVERY request must carry the matching
      X-Munim-Internal-Token (401 otherwise), header or no header — only
      /health is open. In multi mode the token is mandatory (startup check
      below), so no caller but the API server reaches a brand's data.
    - X-Munim-Brand names the brand; it must be one this process holds (400).
    - No X-Munim-Brand: the demo — never one brand of several. (A
      single-brand process holds only its brand, so that brand.)
    - Every response echoes the brand it was computed for in X-Munim-Brand,
      so the API server can refuse a response from a data service that
      ignored its header (an older build during a rollout)."""

    OPEN_PATHS = {"/health"}

    def __init__(self, app_):
        self.app = app_

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers") or []}
        if scope.get("path") in self.OPEN_PATHS:
            return await self.app(scope, receive, send)
        token = os.getenv("MUNIM_INTERNAL_TOKEN")
        if token:
            import hmac  # noqa: PLC0415
            got = headers.get(_brand.INTERNAL_TOKEN_HEADER) or ""
            if not hmac.compare_digest(got.encode(), token.encode()):
                resp = JSONResponse(status_code=401, content={"detail": "missing or invalid internal token"})
                return await resp(scope, receive, send)
        # No header: the process's default — the demo, or (single-brand form, the
        # only brand it holds) that brand. Never one brand of several.
        requested = (headers.get(_brand.BRAND_HEADER) or "").strip() or _brand.default_brand_id()
        if not _brand.is_valid_brand_id(requested) or not _brand.is_known(requested):
            resp = JSONResponse(status_code=400, content={"detail": f"unknown brand {requested!r}"})
            return await resp(scope, receive, send)

        async def send_with_echo(message):
            if message.get("type") == "http.response.start":
                hdrs = [h for h in (message.get("headers") or []) if h[0].lower() != _brand.BRAND_HEADER.encode()]
                hdrs.append((_brand.BRAND_HEADER.encode(), requested.encode("latin-1")))
                message = {**message, "headers": hdrs}
            await send(message)

        ctx_token = _brand.bind(requested)
        try:
            return await self.app(scope, receive, send_with_echo)
        finally:
            _brand.unbind(ctx_token)


# Multi-brand without an internal token would let anything on the private
# network name any brand: refuse to start.
if _brand.mode() == "multi" and not os.getenv("MUNIM_INTERNAL_TOKEN"):
    raise RuntimeError("MUNIM_BRANDS_ROOT is set but MUNIM_INTERNAL_TOKEN is not — refusing to serve several brands without it")


app.add_middleware(BrandMiddleware)


# ── Entry point ───────────────────────────────────────────────────────────────

if __name__ == "__main__":
    import uvicorn
    port = int(os.getenv("DATA_SERVICE_PORT", "8091"))
    uvicorn.run("main:app", host="0.0.0.0", port=port, reload=True)
