"""
Munim Data Service — Web Flow board endpoints (heartbeat, Act Now, RCA).

THE TWO-UNIVERSE RULE (v3.py's own docstring) applies here: fact_web_event /
fact_order_line / fact_site_probe_minute live under data/v3/ on disk but are a
SEPARATE, independently-built and reconciled universe from the old Sales
Board's star schema. Every number below comes from metric_registry.run() —
the SAME registered functions Ask Munim's /data/metric executor calls — never
from v3.py's old _FILES/_v3_path/_v3_get helpers, which only know the old
universe. This module only imports `heavy` from v3.py (the admission-control
decorator, dataset-agnostic) — no table access of its own beyond
site_health_now's, which itself goes through metrics/web_flow.py's
v3.get_table(), not this file.

Endpoints (mounted under /data/v3/web-flow, see main.py):
  GET /stat-band — Tile 1: the 5-KPI heartbeat strip (today-so-far cumulative
                   vs same-hour weekday baseline) + a live site-health check.
  GET /summary   — Tile 2: "Act Now" — the 3 ranked-by-impact evidence items
                   (payment gateway exposure, mobile error conversion loss,
                   product/search opportunity). Order is fixed (design
                   decision, not re-derived here); every number is live.
  GET /rca       — Tile 3: the net-sales identity table + funnel-stage table,
                   for both Yesterday (lastNDays=1) and Last 7 days
                   (lastNDays=7).
  GET /mobile-experience — Mobile Experience tile: period-row table, 5
                   periods × 4 metrics (error-session rate, page-load p75,
                   interaction-latency median, conversion loss).
  GET /site-health — Site Health tile: 3 metric rows (site uptime, checkout
                   uptime, response-time p75 by probe) × 4 window columns
                   (to date, last 7 days, month to date, prior month) + target.
  GET /search    — Search tile: ranked, problems-only per-query table —
                   Yesterday/7D/30D search-session volume, suggestion CTR,
                   search→cart, search→purchase, diagnosis, ₹ opportunity.
  GET /payment-funnel — Payments funnel tile: 7-stage funnel table, each
                   stage vs its own trailing 28-day baseline, plus the
                   worst-performing payment gateway as context.
  GET /product-opportunities — Product opportunities tile: ranked SKU list
                   with a real, multi-signal-corroborated mismatch, each
                   carrying its per-signal evidence and a period filter.
"""
import pandas as pd
from fastapi import APIRouter, HTTPException, Query

import brand as _brand
import metric_registry
from metrics import shopify_sessions as _shop
from metrics import web_flow as _web
from metrics.errors import MetricUnsupported
from v3 import get_table, heavy

web_flow_router = APIRouter(prefix="/data/v3/web-flow", tags=["v3-web-flow"])

# The board's "as of" clock: the fixed 16 in legacy mode (matches board-specs.ts's
# sales-hourly NOW_HOUR — PilotStore's synthetic latest day is played back as
# today, cut at 16:00), the brand's wall-clock hour with a brand folder.
NOW_HOUR = _brand.LEGACY_NOW_HOUR

_KPI_METRICS = ["sessions", "net_sales", "orders", "website_conversion_rate", "online_aov"]


def _run(fn: str, filters=None, date_range=None, dimension=None):
    val, err = metric_registry.run(fn, dimension=dimension, filters=filters, date_range=date_range)
    if err:
        raise HTTPException(status_code=400, detail=f"{fn}: {err}")
    return val


def _run_or_none(fn: str, filters=None, date_range=None):
    """One flagged SKU's or query's own figure, or None when the metric has
    none for it — a SKU with no add-to-cart sessions has no cart-to-purchase
    rate and no gap. The metric refuses that call rather than answer 0, and
    one blank figure must not fail the whole Act Now tile."""
    try:
        return _run(fn, filters=filters, date_range=date_range)
    except MetricUnsupported:
        return None


@web_flow_router.get("/stat-band")
@heavy
def web_flow_stat_band():
    """Card 1 — the 5-KPI heartbeat, today-so-far vs same-hour weekday
    baseline, plus a right-now site-health check. net_sales was added as a
    valid metric value on 2026-09-03; a data-service process started before
    that change will 400 on it alone — reported per-metric as `error` rather
    than failing the whole tile, so the other 4 KPIs still render."""
    now_hour = _brand.now_hour()
    if _brand.current() is not None:
        # A brand folder: the same five KPIs from Shopify's own hourly
        # sessions and the orders, inside the days the sessions cover — the
        # definitions the brand's semantic layer gives these metric names
        # (metrics/shopify_sessions.py). No probe, so siteHealth is None.
        try:
            return _shop.stat_band(now_hour)
        except MetricUnsupported as e:
            raise HTTPException(status_code=404, detail=str(e))
    metrics: dict = {}
    for metric in _KPI_METRICS:
        try:
            actual = _run(
                "web_kpi_today_cumulative",
                filters=[{"column": "metric", "value": metric}, {"column": "hour", "value": now_hour}],
            )
            baseline = _run(
                "web_kpi_baseline",
                filters=[{"column": "metric", "value": metric}, {"column": "hour", "value": now_hour}],
            )
            metrics[metric] = {"actual": actual, "baseline": baseline}
        except (HTTPException, MetricUnsupported) as e:
            detail = e.detail if isinstance(e, HTTPException) else str(e)
            metrics[metric] = {"actual": None, "baseline": None, "error": str(detail)}

    try:
        site = metric_registry.run("site_health_now")[0]
    except Exception:
        site = None

    # Latest tracked date + its weekday name — the "As of 4:00 pm, Saturday"
    # framing needs a real weekday, computed server-side (not guessed from a
    # date string in the browser's own timezone). Read from the Parquet
    # footer's row-group statistics (the same helper every Web Flow metric
    # uses for 'latest'), never v3.get_table()'s full 25-column decode of
    # fact_web_event — that one line used to pin ~770MB in _V3Cache for the
    # process lifetime (7-Sep memory round).
    latest = _web._fact_web_event_latest_date()
    weekday = pd.Timestamp(latest).strftime("%A")

    return {"hour": now_hour, "date": latest, "weekday": weekday, "metrics": metrics, "siteHealth": site}


def _top_opportunity_sku(date_range) -> str | None:
    """The single highest-₹ flagged SKU right now, for the Act Now product
    item — was a hardcoded literal ("sku-candles-03") until 2026-09-03;
    Abhishek's own read of the tile: 'does it get context of the entire
    board first and then summarize it? That's the right way to go.' Mirrors
    product_opportunity_score's own ranking (see /product-opportunities'
    `ranked.sort(...)`)."""
    rows = _run("product_opportunity_score", dimension=["sku_id", "opportunity", "category"], date_range=date_range) or []
    if not rows:
        return None
    return max(rows, key=lambda r: r.get("value") or 0.0)["sku_id"]


def _top_problem_search_query(date_range) -> str | None:
    """The single highest-₹ problem query right now, for the Act Now search
    item — was a hardcoded literal ("gogh") until 2026-09-03, same fix as
    _top_opportunity_sku above. Mirrors /search's own diagnosis+exposure
    ranking exactly (same 4 problem diagnoses, same 'drop zero-exposure
    rows' rule) rather than re-deriving a different selection."""
    diag_rows = _run("search_query_diagnosis", dimension=["search_query", "diagnosis"], date_range=date_range) or []
    problems = [r["search_query"] for r in diag_rows if r.get("diagnosis") in _SEARCH_PROBLEM_DIAGNOSES]
    if not problems:
        return None
    exposure_rows = _run("search_revenue_exposure", dimension=["search_query"], date_range=date_range) or []
    exposure = {r["search_query"]: r.get("value") or 0.0 for r in exposure_rows}
    ranked = sorted(problems, key=lambda q: exposure.get(q, 0.0), reverse=True)
    return ranked[0] if exposure.get(ranked[0], 0.0) > 0 else None


@web_flow_router.get("/summary")
@heavy
def web_flow_summary():
    """Card 2 — Act Now. Every number the 3 evidence items cite is live, AND
    (as of 2026-09-03) so is WHICH sku_id/search_query the product/search
    item is about — _top_opportunity_sku/_top_problem_search_query re-derive
    today's actual worst SKU and worst query from the same ranking
    /product-opportunities and /search use, rather than a fixed literal
    that drifts stale the moment the underlying data moves (was hardcoded
    to sku-candles-03 / "gogh" — caught 3-Sep when Abhishek asked whether
    this tile 'gets context of the entire board first and then
    summarizes it'). The payment item's worst-gateway pick was already
    live (client-side sort in paymentCopy()). What's still NOT re-derived:
    the surrounding analysis (which pattern each item is, what to do about
    it) is this board's authored read of that evidence, same as any tile's
    action/legend copy elsewhere on the product — and the TOP-LEVEL ranking
    order across the 3 items is a design decision (payment > mobile >
    product/search here) not a rupee sort, since mobile has no single ₹
    figure to sort by."""
    payment_total_exposure = _run(
        "funnel_revenue_exposure",
        filters=[{"column": "stage", "value": "checkout_to_purchase"}],
        date_range={"lastNDays": 7},
    )
    payment_step_exposure = _run("payment_revenue_exposure", date_range={"lastNDays": 7})
    gateway_rows = _run(
        "payment_failure_rate_by_period",
        dimension=["period", "payment_gateway"],
        filters=[{"column": "period", "value": "last_7d_avg"}],
    )
    gateways = {r["payment_gateway"]: r["value"] for r in (gateway_rows or [])}

    mobile_conv_loss = {}
    for period, key in (("yesterday", "yesterday"), ("last_7d_avg", "last7dAvg"), ("last_30d_avg", "last30dAvg")):
        mobile_conv_loss[key] = _run(
            "mobile_conversion_loss_by_period", filters=[{"column": "period", "value": period}]
        )
    mobile_error_rate = {}
    for period, key in (("yesterday", "yesterday"), ("last_30d_avg", "last30dAvg")):
        mobile_error_rate[key] = _run(
            "mobile_error_session_rate_by_period", filters=[{"column": "period", "value": period}]
        )
    page_load_p75_7d = _run("mobile_page_load_p75_by_period", filters=[{"column": "period", "value": "last_7d_avg"}])
    interaction_latency_median_7d = _run(
        "mobile_interaction_latency_median_by_period", filters=[{"column": "period", "value": "last_7d_avg"}]
    )

    # Every figure below is ONE SKU's (or one query's), read with a filter and
    # no dimension. With nothing flagged there is no filter to pass, and an
    # unfiltered call answers for the whole catalogue — so nothing flagged
    # means nothing cited (null), never the network's number under a SKU's
    # label. sku_purchase_rate_vs_category_gap refuses that call outright.
    sku_range = {"lastNDays": 30}
    sku_id = _top_opportunity_sku(sku_range)
    views_30d = v2c_pct = category_v2c_pct = c2p_pct = c2p_gap_pp = opportunity_val = None
    if sku_id:
        sku_filter = [{"column": "sku_id", "op": "eq", "value": sku_id}]
        views_30d = _run("sku_view_sessions", filters=sku_filter, date_range=sku_range)
        v2c_pct = _run_or_none("sku_view_to_cart_rate", filters=sku_filter, date_range=sku_range)
        v2c_level_index = _run(
            "product_opportunity_score",
            dimension=["sku_id", "signal"],
            filters=[*sku_filter, {"column": "signal", "value": "view_to_cart_level"}],
            date_range=sku_range,
        )
        v2c_index_val = None
        if isinstance(v2c_level_index, list) and v2c_level_index:
            v2c_index_val = v2c_level_index[0].get("value")
        category_v2c_pct = (v2c_pct / v2c_index_val) if (v2c_pct and v2c_index_val) else None
        c2p_pct = _run_or_none("sku_cart_to_purchase_rate", filters=sku_filter, date_range=sku_range)
        c2p_gap_pp = _run_or_none("sku_purchase_rate_vs_category_gap", filters=sku_filter, date_range=sku_range)
        opportunity_inr = _run("product_opportunity_score", dimension=["sku_id"], filters=sku_filter, date_range=sku_range)
        if isinstance(opportunity_inr, list) and opportunity_inr:
            opportunity_val = opportunity_inr[0].get("value")
        elif isinstance(opportunity_inr, (int, float)):
            opportunity_val = opportunity_inr

    search_query = _top_problem_search_query(sku_range)
    search_exposure = search_to_cart = search_suggestion_ctr = None
    if search_query:
        search_filter = [{"column": "search_query", "op": "eq", "value": search_query}]
        search_exposure = _run("search_revenue_exposure", filters=search_filter, date_range=sku_range)
        search_to_cart = _run_or_none("search_to_cart_rate", filters=search_filter, date_range=sku_range)
        search_suggestion_ctr = _run_or_none("search_suggestion_ctr", filters=search_filter, date_range=sku_range)

    return {
        "items": [
            {
                "kind": "payment",
                "totalExposureInr": payment_total_exposure,
                "paymentExposureInr": payment_step_exposure,
                "gateways": gateways,
            },
            {
                "kind": "mobile",
                "conversionLossPp": mobile_conv_loss,
                "errorSessionRatePct": mobile_error_rate,
                "pageLoadP75Ms7d": page_load_p75_7d,
                "interactionLatencyMedianMs7d": interaction_latency_median_7d,
            },
            {
                "kind": "product",
                "sku": sku_id,
                "views30d": views_30d,
                "viewToCartPct": v2c_pct,
                "categoryViewToCartPct": category_v2c_pct,
                "cartToPurchasePct": c2p_pct,
                "cartToPurchaseGapPp": c2p_gap_pp,
                "opportunityInr": opportunity_val,
                "searchQuery": search_query,
                "searchRevenueExposureInr": search_exposure,
                "searchToCartPct": search_to_cart,
                "searchSuggestionCtrPct": search_suggestion_ctr,
            },
        ]
    }


@web_flow_router.get("/rca")
@heavy
def web_flow_rca():
    """Card 3 — net-sales identity + funnel-stage table, Yesterday and Last 7
    days. Both sub-windows call net_sales_identity and funnel_stage_table with
    the SAME date_range each (identity's L0 and the funnel's L1 must read one
    consistent period — see both functions' own docstrings).

    A brand folder: the identity from Shopify sessions and the orders
    (metrics/shopify_sessions.py) — three terms, no purchasing-session count —
    and no funnel-stage table (`funnel: None`): that table is the Pixel's."""
    if _brand.current() is not None:
        try:
            return {
                "yesterday": {"identity": _shop.net_sales_identity(["term"], None, {"lastNDays": 1}), "funnel": None},
                "last7": {"identity": _shop.net_sales_identity(["term"], None, {"lastNDays": 7}), "funnel": None},
                "source": "shopify_sessions",
            }
        except MetricUnsupported as e:
            raise HTTPException(status_code=404, detail=str(e))

    def window(days: int):
        dr = {"lastNDays": days}
        return {
            "identity": _run("net_sales_identity", dimension=["term"], date_range=dr),
            "funnel": _run("funnel_stage_table", date_range=dr),
        }

    return {"yesterday": window(1), "last7": window(7)}


# ── web-flow:mobile-experience ───────────────────────────────────────────────
_MOBILE_PERIODS = ["yesterday", "last_7d_avg", "last_30d_avg", "last_month_avg", "current_month_avg"]
_MOBILE_PERIOD_LABELS = {
    "yesterday": "Yesterday",
    "last_7d_avg": "7-day avg",
    "last_30d_avg": "30-day avg",
    "last_month_avg": "Last month avg",
    "current_month_avg": "Current month avg",
}


@web_flow_router.get("/mobile-experience")
@heavy
def web_flow_mobile_experience():
    """Mobile Experience tile: period-row table, 5 periods × 4 metrics. Each
    column is its own metric_registry function (dimension=['period']);
    merged here into one row per period so the frontend never re-derives
    period membership."""

    def by_period(fn: str) -> dict:
        rows = _run(fn, dimension=["period"]) or []
        return {r["period"]: r["value"] for r in rows}

    err_m = by_period("mobile_error_session_rate_by_period")
    load_m = by_period("mobile_page_load_p75_by_period")
    lat_m = by_period("mobile_interaction_latency_median_by_period")
    loss_m = by_period("mobile_conversion_loss_by_period")

    rows = [
        {
            "period": p,
            "label": _MOBILE_PERIOD_LABELS[p],
            "errorSessionRatePct": err_m.get(p),
            "pageLoadP75Ms": load_m.get(p),
            "interactionLatencyMedianMs": lat_m.get(p),
            "conversionLossPp": loss_m.get(p),
        }
        for p in _MOBILE_PERIODS
    ]
    return {"rows": rows}


# ── web-flow:site-health ─────────────────────────────────────────────────────
@web_flow_router.get("/site-health")
@heavy
def web_flow_site_health():
    """Site Health tile: 3 metric rows × 4 window columns + target. Windows:
    to date (the whole 90-day probe log, no date_range), last 7 days, month
    to date, prior calendar month (explicit start/end — the one window shape
    date_range can't express as lastNDays/mtd)."""
    # The only thing this route wants from a 518,400-row fact is the newest
    # probe day, to name the prior calendar month — read from the file's own
    # max, never a decode. metrics/web_flow._probe_latest_day is the same
    # anchor site_probe_percentile/_uptime window against, so the four columns
    # cannot disagree about where "month to date" ends.
    latest_day = _web._probe_latest_day()
    if latest_day is None:
        raise HTTPException(status_code=503, detail="fact_site_probe_minute has no rows")
    prev_month_end = latest_day.replace(day=1) - pd.Timedelta(days=1)
    prev_month_start = prev_month_end.replace(day=1)

    windows = [
        ("toDate", "To date", None),
        ("last7", "Last 7 days", {"lastNDays": 7}),
        ("mtd", "Month to date", {"mtd": True}),
        (
            "priorMonth",
            "Prior month",
            {"start": prev_month_start.date().isoformat(), "end": prev_month_end.date().isoformat()},
        ),
    ]

    def p75_representative(date_range):
        """One number per window, not a min–max range: on this probe log the
        4 probe types spread by 1-2ms (see board-specs.ts's site-health
        legend — real values checked 3-Sep were 341-343ms across all four
        windows), which is display jitter, not a readable signal per
        BOARD-DESIGN-GUIDELINES.md §4. Take the MAX across probe types —
        worst-case, consistent with p75 already being a tail statistic
        itself, so the card never quietly hides whichever page is slowest
        behind a lower min or an average."""
        rows = _run("site_probe_percentile", dimension=["probe_type"], date_range=date_range) or []
        vals = [r["value"] for r in rows if r.get("value") is not None]
        if not vals:
            return None
        return round(float(max(vals)))

    site_uptime, checkout_uptime, response_p75 = {}, {}, {}
    for key, _label, dr in windows:
        site_uptime[key] = _run("site_probe_uptime", filters=[{"column": "scope", "value": "site"}], date_range=dr)
        checkout_uptime[key] = _run(
            "site_probe_uptime", filters=[{"column": "scope", "value": "checkout"}], date_range=dr
        )
        response_p75[key] = p75_representative(dr)

    # Same business_targets.csv row Ask Munim's site_uptime_pct baselineRule
    # reads (schema.ts's T.site_uptime_min_pct) — read directly rather than
    # re-typing the threshold here, so the board and Ask can't quote
    # different numbers for "the uptime floor".
    targets = get_table("business_targets")
    target_row = targets[targets.target_key == "site_uptime_min_pct"]
    target_uptime_pct = float(target_row.value.iloc[0]) if len(target_row) else None

    return {
        "windows": [{"key": k, "label": lbl} for k, lbl, _ in windows],
        "siteUptimePct": site_uptime,
        "checkoutUptimePct": checkout_uptime,
        "responseP75Ms": response_p75,
        "targetUptimePct": target_uptime_pct,
    }


# ── web-flow:search ──────────────────────────────────────────────────────────
_SEARCH_PROBLEM_DIAGNOSES = {
    "assortment_relevance_gap",
    "suggestions_relevance_problem",
    "product_pricing_proposition_problem",
    "checkout_payment_problem",
}


@web_flow_router.get("/search")
@heavy
def web_flow_search():
    """Search tile: ranked, problems-only per-query table. Every column is
    its own metric_registry call over the SAME 30-day window (except the
    volume columns, which read Yesterday/7D/30D on purpose) so the
    rate/diagnosis/₹ columns can never describe a different period than the
    diagnosis that named the row. Rows with zero ₹ opportunity are dropped —
    a query can be structurally worse than the population median (earning a
    diagnosis) without also being in regression against its OWN trailing
    baseline (search_revenue_exposure's definition), and a ranked-by-₹ list
    has nothing actionable to say about a row with no recoverable exposure."""
    dr = {"lastNDays": 30}
    diag_rows = _run("search_query_diagnosis", dimension=["search_query", "diagnosis"], date_range=dr) or []
    problems = [r for r in diag_rows if r.get("diagnosis") in _SEARCH_PROBLEM_DIAGNOSES]
    queries = [r["search_query"] for r in problems]
    diagnosis_by_query = {r["search_query"]: r["diagnosis"] for r in problems}

    def metric_by_query(fn: str, date_range) -> dict:
        rows = _run(fn, dimension=["search_query"], date_range=date_range) or []
        return {r["search_query"]: r["value"] for r in rows}

    vol_yesterday = metric_by_query("search_query_sessions", {"lastNDays": 1})
    vol_7d = metric_by_query("search_query_sessions", {"lastNDays": 7})
    vol_30d = metric_by_query("search_query_sessions", dr)
    suggestion_ctr = metric_by_query("search_suggestion_ctr", dr)
    search_to_cart = metric_by_query("search_to_cart_rate", dr)
    search_to_purchase = metric_by_query("search_to_purchase_rate", dr)
    exposure = metric_by_query("search_revenue_exposure", dr)

    rows = [
        {
            "searchQuery": q,
            "yesterdaySessions": vol_yesterday.get(q),
            "sessions7d": vol_7d.get(q),
            "sessions30d": vol_30d.get(q),
            "suggestionCtrPct": suggestion_ctr.get(q),
            "searchToCartRatePct": search_to_cart.get(q),
            "searchToPurchaseRatePct": search_to_purchase.get(q),
            "diagnosis": diagnosis_by_query.get(q),
            "opportunityInr": exposure.get(q, 0.0),
        }
        for q in queries
    ]
    rows = [r for r in rows if (r["opportunityInr"] or 0.0) > 0]
    rows.sort(key=lambda r: r["opportunityInr"] or 0.0, reverse=True)
    return {"rows": rows}


# ── web-flow:payment-funnel ──────────────────────────────────────────────────
# Order matches metrics/web_flow.py's _PAYMENT_FUNNEL_STAGES exactly — see
# that module for the full stage semantics (failure_reason bucketing,
# per-stage eligible base, the sign-flip on the two failure rows).
_PAYMENT_FUNNEL_ORDER = [
    "checkout_started", "payment_attempted",
    "first_attempt_succeeded", "first_attempt_failed_technical", "first_attempt_failed_card_auth",
    "recovered_via_retry", "purchase_completed",
]
_PAYMENT_FUNNEL_STAGE_LABELS = {
    "checkout_started": "Checkout started",
    "payment_attempted": "Payment attempted",
    "first_attempt_succeeded": "First attempt succeeded",
    "first_attempt_failed_technical": "First attempt failed · technical",
    "first_attempt_failed_card_auth": "First attempt failed · card/auth",
    "recovered_via_retry": "Recovered via retry",
    "purchase_completed": "Purchase completed",
}


@web_flow_router.get("/payment-funnel")
@heavy
def web_flow_payment_funnel():
    """Payments funnel tile: 7-stage table, each row vs its own trailing
    28-day baseline (see metrics/web_flow.py's payment_funnel_stage_* group
    for the full stage definitions and the sign-flip on the two failure-
    bucket rows). worstStage names the stage with the most negative gap —
    None when every stage is at or above its own baseline this week, which
    is a legitimate reading, not a missing one; the frontend must not force
    a highlight when this is None.

    payment_gateway/payment_method are NOT filterable on the funnel itself
    (see _payment_funnel_frame's own docstring: those fields only exist on
    payment-event rows, not on checkout_start, so an early gateway filter
    would silently zero out the checkout_started row). gatewayFailureRates
    below is the separate payment_failure_rate_by_segment metric, included
    as supporting context for the tile's legend, not as a column on the
    funnel.

    Also carries the Yesterday (lastNDays=1) sessions/rate per stage
    alongside the existing 7-day actual — added 4-Sep so the table reads
    like Search's own Yesterday/7D/baseline columns instead of a single
    unlabelled "Sessions"/"Rate" pair whose window wasn't visible on the
    tile. baselineRatePct/gapPp stay tied to the 7-day window (unchanged —
    worstStage still means 'worst vs the 28 days before that same 7-day
    window', not vs yesterday's own baseline)."""
    sessions = {r["stage"]: r["value"] for r in (_run("payment_funnel_stage_sessions", dimension=["stage"]) or [])}
    rate = {r["stage"]: r["value"] for r in (_run("payment_funnel_stage_rate", dimension=["stage"]) or [])}
    baseline = {r["stage"]: r["value"] for r in (_run("payment_funnel_stage_baseline_rate", dimension=["stage"]) or [])}
    gap = {r["stage"]: r["value"] for r in (_run("payment_funnel_stage_gap", dimension=["stage"]) or [])}
    yday_dr = {"lastNDays": 1}
    yday_sessions = {r["stage"]: r["value"] for r in (_run("payment_funnel_stage_sessions", dimension=["stage"], date_range=yday_dr) or [])}
    yday_rate = {r["stage"]: r["value"] for r in (_run("payment_funnel_stage_rate", dimension=["stage"], date_range=yday_dr) or [])}

    rows = [
        {
            "stage": s,
            "label": _PAYMENT_FUNNEL_STAGE_LABELS[s],
            "yesterdaySessions": yday_sessions.get(s),
            "yesterdayRatePct": yday_rate.get(s),
            "sessions": sessions.get(s),
            "ratePct": rate.get(s),
            "baselineRatePct": baseline.get(s),
            "gapPp": gap.get(s),
        }
        for s in _PAYMENT_FUNNEL_ORDER
    ]
    negative = [r for r in rows if r["gapPp"] is not None and r["gapPp"] < 0]
    worst_stage = min(negative, key=lambda r: r["gapPp"])["stage"] if negative else None

    gateway_rows = _run("payment_failure_rate_by_segment", dimension=["payment_gateway"]) or []
    gateways = sorted(
        gateway_rows,
        key=lambda r: (r["value"] if r["value"] is not None else -1),
        reverse=True,
    )

    return {
        "rows": rows,
        "worstStage": worst_stage,
        "gatewayFailureRates": [{"gateway": r["payment_gateway"], "failureRatePct": r["value"]} for r in gateways],
    }


# ── web-flow:product-opportunities ───────────────────────────────────────────
# Was capped to a top-12 slice by rupee (see git history) so a single
# unpaginated view still surfaced all four opportunity labels this catalogue
# produces. 4-Sep: the tile paginates now (10/page), so the whole flagged
# population ships and totalFlagged/len(rows) are the same number — a cap
# here would just hide later pages behind a stale "totalFlagged" count.


def _decorate_sku_rows(rows: list) -> list:
    """Attach _image/_name to sku_id-grouped rows, the same job main.py's
    /data/metric endpoint does via _DIM_DECORATIONS for HTTP callers. This
    module calls metric_registry.run() directly, in-process, bypassing that
    HTTP-layer decoration step entirely — so the same lookup is done here,
    once, rather than skipping images on this tile. Mirrors _DIM_DECORATIONS'
    own SCD handling (dim_sku's is_current flag). Never raises: a lookup miss
    just leaves the row without the keys, same fail-open behaviour as the
    original."""
    try:
        src = get_table("dim_sku")
    except Exception:
        return rows
    if "is_current" in src.columns:
        src = src[src["is_current"].astype(bool)]
    src = src.drop_duplicates("sku_id").set_index("sku_id")
    has_image = "image_path" in src.columns
    has_name = "sku_name" in src.columns
    for row in rows:
        sid = row.get("sku_id")
        if sid in src.index:
            row["_image"] = src.at[sid, "image_path"] if has_image else None
            row["_name"] = src.at[sid, "sku_name"] if has_name else None
        else:
            row["_image"] = None
            row["_name"] = None
    return rows


@web_flow_router.get("/product-opportunities")
@heavy
def web_flow_product_opportunities(days: int = Query(30, ge=1, le=90)):
    """Product opportunities tile: ranked list of SKUs with a real,
    multi-signal-corroborated mismatch (see product_opportunity_score's own
    docstring for the full pattern/threshold logic), each row carrying its
    per-signal evidence (views_trend / view_to_cart_level / cart_to_
    purchase_level / cart_to_purchase_trend / signals_bad_count — indices
    vs their own benchmark, 1.0 = at benchmark) so the tile can show WHY a
    SKU is flagged, not just its label.

    `days` is the period filter — 1 (Yesterday) / 7 (7D) / 30 (30D), the
    same convention the product snapshot's own toggle uses — passed through
    as date_range.lastNDays, which RECOMPUTES the ranking and every number
    shown, not just which rows are displayed (see _opportunity_windows).

    KNOWN LIVE GAP (flagged 3-Sep, unresolved as of this endpoint's build):
    filters=[{"column":"sku_id",...}] on product_opportunity_score is not
    honoured — it returns the whole flagged population instead of one SKU.
    So the per-SKU signal breakdown below is fetched UNFILTERED in a single
    call (dimension=['sku_id','signal'] already returns rows for the
    flagged population only, not the whole catalogue) and merged here by
    sku_id in Python — never via a sku_id filter. Do not add a sku-level
    drill-down endpoint on top of that filter until it's fixed."""
    dr = {"lastNDays": days}
    ranked = _run(
        "product_opportunity_score",
        dimension=["sku_id", "opportunity", "category"],
        date_range=dr,
    ) or []
    ranked = _decorate_sku_rows(ranked)
    ranked.sort(key=lambda r: r.get("value") or 0.0, reverse=True)

    signal_rows = _run("product_opportunity_score", dimension=["sku_id", "signal"], date_range=dr) or []
    signals_by_sku: dict = {}
    for r in signal_rows:
        signals_by_sku.setdefault(r["sku_id"], {})[r["signal"]] = r["value"]

    label_counts: dict = {}
    for r in ranked:
        label_counts[r["opportunity"]] = label_counts.get(r["opportunity"], 0) + 1

    rows = [
        {
            "skuId": r["sku_id"],
            "name": r.get("_name") or r["sku_id"],
            "image": r.get("_image"),
            "category": r.get("category"),
            "opportunity": r.get("opportunity"),
            "opportunityInr": r.get("value"),
            "signals": signals_by_sku.get(r["sku_id"], {}),
        }
        for r in ranked
    ]

    return {"days": days, "rows": rows, "totalFlagged": len(ranked), "labelCounts": label_counts}


# ── web-flow:journeys ────────────────────────────────────────────────────────


def _sku_rows_camel(rows: list) -> list:
    return [
        {
            "skuId": r["sku_id"],
            "name": r.get("_name") or r["sku_id"],
            "image": r.get("_image"),
            "cartSessions": r["cartSessions"],
            "sharePct": r["sharePct"],
        }
        for r in _decorate_sku_rows(rows)
    ]


@web_flow_router.get("/journeys")
@heavy
def web_flow_journeys(
    days: int = Query(7),
    events: str | None = Query(None),
    event: str | None = Query(None),
    compare: int = Query(0, ge=0, le=1),
    breakdown: str | None = Query(None),
    top: int = Query(6, ge=1, le=20),
):
    """Journeys tile. `events=a,b` (≤3, AND; `event` is an alias) defines the
    SEGMENT — sessions containing all of them — and the funnel freezes to it:
    `segment` (the cohort's Sankey nodes + links, top paths, hot cart-add
    SKUs, outcome), `all` (the unsegmented window, always), `rest`
    (compare=1: everyone else, same window, for A vs B with sample sizes),
    `eventStats` (reach, open → event, event → purchase, conversion with vs
    without + lift, net sales per session, the step funnel, neighbours), and
    `breakdown` (device_type | utm_source) cuts the scope's funnel by that
    property. Every number comes from metrics/web_flow.py's journeys frames,
    the same ones the journey_* registry functions read for Ask. `days` ∈
    {7, 14, 28}; event names are those in availableEvents (raw
    fact_web_event.event_name values plus the column-derived ones)."""
    chosen = [p for p in (events or event or "").split(",") if p.strip()]
    try:
        payload = _web.journeys_payload(days, chosen, top, compare=bool(compare), breakdown=breakdown or None)
    except MetricUnsupported as e:
        raise HTTPException(status_code=400, detail=str(e))
    for key in ("all", "segment", "rest"):
        block = payload.get(key)
        if block:
            block["hotSkus"] = _sku_rows_camel(block["hotSkus"])
    return payload
