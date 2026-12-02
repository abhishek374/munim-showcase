"""Pixel-defined web metrics from Shopify's own session data — brand mode (7-Oct-2026).

Legacy Munim reads these from its Pixel event stream (fact_web_event). A Shopify brand
exported by d2c has no Pixel, but ShopifyQL keeps four things that answer 14 of them
(checked live on PilotStore's store, d2c connectors/shopify/shopifyql.py):

    native_session_flags_daily  human sessions per day x which steps they took (viewed a
                                product / a collection, searched, added to cart, started /
                                completed checkout): "sessions that did X and Y" is a sum
    native_search_funnel_daily  sessions with a search -> clicked a result (search_conversions;
                                includes bot sessions — that dataset has no bot filter)
    native_web_vitals_daily     page loads and LCP / INP p50 / p75 / p90 (ms) per day x device
    native_visitors             distinct human visitors: one day (window_days = 1), and the
                                trailing 7/14/28/30/90 days pulled whole

The semantic layer, in brand mode only, points the SAME fact_web_event metric names at the
functions below (shopify-sessions.ts), as it does for sessions and conversion
(metrics/shopify_sessions.py, whose window and grain rules these share).

What differs from the Pixel, and is said in each formulaDescription:
- no per-query split of search (Shopify gives the store's search sessions);
- page speed is Shopify's LCP / INP, not the Pixel's load time and tap latency; a window's
  percentile is the page-load-weighted mean of the daily percentiles (they do not combine
  exactly), and there is no p95 (p90 instead);
- a session's purchase is seen only when Shopify's checkout records it: on a GoKwik store
  completed-checkout sessions are a few % of orders, so a purchase-linked rate is refused
  (CHECKOUT_TRACKED_MIN, the same rule as d2c capabilities.py);
- distinct visitors exist for one day and the pulled trailing windows only (a distinct count
  never adds up across days).
"""
from __future__ import annotations

import pandas as pd

import engine
from date_window import resolve_window
from metrics import coverage as _coverage
from metrics import shopify_sessions as _ss
from metrics.errors import MetricNotComputable, MetricUnsupported, guard_dims, guard_filters

FLAGS_TABLE = "native_session_flags_daily"
SEARCH_TABLE = "native_search_funnel_daily"
VITALS_TABLE = "native_web_vitals_daily"
VISITORS_TABLE = "native_visitors"
UNBLOCKER = ("Shopify session detail (ShopifyQL sessions flags, search_conversions, web_performance) — "
             "pulled by d2c's Shopify connector from 7-Oct-2026; re-sync the brand to fill it")
# d2c capabilities.CHECKOUT_TRACKED_MIN: completed-checkout sessions ÷ orders below this means the
# checkout completes off Shopify (GoKwik), so a session's purchase cannot be seen.
CHECKOUT_TRACKED_MIN = 0.5
TIME_DIMS = (_ss.DATE_DIM, *_ss.GRAIN_DIMS)
# Pixel journey event names -> the session flag column that carries them.
EVENT_FLAG = {
    "product_view": "viewed_product",
    "collection_view": "viewed_collection",
    "search_submitted": "searched",
    "add_to_cart": "added_to_cart",
    "checkout_start": "started_checkout",
    "purchase": "completed_checkout",
}
MAX_SEGMENT_EVENTS = 3
PERCENTILES = {"median": "p50", "p50": "p50", "p75": "p75", "p90": "p90"}


def _src(table: str) -> str:
    src = engine.parquet_source(table)
    if src is None:
        raise MetricNotComputable(f"this brand's export has no {table}", UNBLOCKER)
    return src


def _coverage_of(table: str) -> "tuple[str, str]":
    row = engine.run_sql(f"""SELECT CAST(min(CAST(period_start AS DATE)) AS VARCHAR) lo,
                                    CAST(max(CAST(period_start AS DATE)) AS VARCHAR) hi
                             FROM read_parquet({_src(table)})""").iloc[0]
    if not isinstance(row["lo"], str):
        raise MetricNotComputable(f"this brand's {table} has no rows", UNBLOCKER)
    return row["lo"], row["hi"]


def _resolve(table: str, date_range) -> dict:
    """shopify_sessions.resolve over THIS table's days: the window anchored on the latest order
    date, clamped to the days the table covers, reported back (clampedToCoverage)."""
    lo, hi = _coverage_of(table)
    asked = resolve_window(_ss._orders_anchor(), date_range) if date_range else None
    if asked is None:
        meta = {"start": lo, "end": hi, "coverageFrom": lo, "coverageTo": hi}
        _coverage.report(meta)
        return meta
    a_start, a_end = asked[0] or lo, asked[1] or hi
    start, end = max(a_start, lo), min(a_end, hi)
    if start > end:
        raise MetricNotComputable(f"Shopify's {table} covers {lo} to {hi}; {a_start} to {a_end} lies outside", UNBLOCKER)
    meta: dict = {"start": start, "end": end}
    if (start, end) != (a_start, a_end):
        meta.update({"clampedToCoverage": True, "requestedStart": a_start, "requestedEnd": a_end,
                     "coverageFrom": lo, "coverageTo": hi})
    _coverage.report(meta)
    return meta


def _by_time(frame: pd.DataFrame, dims: list[str], value) -> list[dict]:
    """One row per day / week / month of a frame with a `date` column."""
    t = dims[0]
    keys = frame.date if t == _ss.DATE_DIM else [_ss._grain(d, t) for d in frame.date]
    return [{t: k, "value": value(g)} for k, g in frame.assign(_k=list(keys)).groupby("_k", sort=True)]


# ── which steps sessions took ─────────────────────────────────────────────────

def _flag_frame(start: str, end: str, conds: "dict[str, str]") -> pd.DataFrame:
    """Per day: total sessions plus SUM(sessions) under each named SQL condition on the flags."""
    cols = ", ".join(f"CAST(coalesce(sum(sessions) FILTER (WHERE {c}), 0) AS DOUBLE) AS {k}" for k, c in conds.items())
    return engine.run_sql(f"""
        SELECT CAST(CAST(period_start AS DATE) AS VARCHAR) AS date,
               CAST(coalesce(sum(sessions), 0) AS DOUBLE) AS total{', ' + cols if cols else ''}
        FROM read_parquet({_src(FLAGS_TABLE)})
        WHERE CAST(period_start AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
        GROUP BY 1 ORDER BY 1""", [start, end])


def _require_checkout_tracked(start: str, end: str) -> None:
    """Refuse a session-level purchase reading where Shopify's checkout does not record the sale."""
    done = float(_flag_frame(start, end, {"done": "completed_checkout"}).done.sum())
    orders = engine.run_sql(f"""SELECT count(DISTINCT order_id) AS n FROM read_parquet({_ss._src(_ss.ORDERS_TABLE)})
                                WHERE order_date BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)""",
                            [start, end]).iloc[0]["n"]
    share = done / float(orders) if orders else None
    if share is None or share < CHECKOUT_TRACKED_MIN:
        raise MetricNotComputable(
            f"Shopify's checkout records {0 if share is None else share:.0%} of orders here (the checkout "
            "completes off Shopify, e.g. GoKwik), so which session bought cannot be seen",
            "orders matched to sessions (a checkout that reports to Shopify, or the Pixel)")


def _flag_metric(metric: str, num: str, den: "str | None", dimension, filters, date_range):
    """A session count (den None) or num ÷ den × 100, over the window, scalar or by day/week/month."""
    guard_filters(filters, set(), metric)
    dims = guard_dims(dimension, set(TIME_DIMS), metric)
    w = _resolve(FLAGS_TABLE, date_range)
    conds = {"num": num, **({"den": den} if den else {})}
    df = _flag_frame(w["start"], w["end"], conds)

    def value(f: pd.DataFrame):
        if den is None:
            return float(f.num.sum()) if len(f) else None
        d = float(f.den.sum())
        return float(f.num.sum()) / d * 100 if d > 0 else None

    return _by_time(df, dims, value) if dims else value(df)


def viewing_sessions(dimension=None, filters=None, date_range=None):
    return _flag_metric("viewing_sessions", "viewed_product", None, dimension, filters, date_range)


def session_to_view_rate(dimension=None, filters=None, date_range=None):
    return _flag_metric("session_to_view_rate", "viewed_product", "true", dimension, filters, date_range)


def view_to_cart_rate(dimension=None, filters=None, date_range=None):
    return _flag_metric("view_to_cart_rate", "viewed_product AND added_to_cart", "viewed_product",
                        dimension, filters, date_range)


def _search_query_refused(dimension, filters, metric: str) -> None:
    if "search_query" in (dimension or []) or any(f.get("column") == "search_query" for f in filters or []):
        raise MetricNotComputable(f"{metric}: Shopify gives the store's search sessions, not a split by query",
                                  "per-query search events (the Pixel)")


def search_query_sessions(dimension=None, filters=None, date_range=None):
    _search_query_refused(dimension, filters, "search_query_sessions")
    return _flag_metric("search_query_sessions", "searched", None, dimension, filters, date_range)


def search_to_cart_rate(dimension=None, filters=None, date_range=None):
    _search_query_refused(dimension, filters, "search_to_cart_rate")
    return _flag_metric("search_to_cart_rate", "searched AND added_to_cart", "searched", dimension, filters, date_range)


def search_to_purchase_rate(dimension=None, filters=None, date_range=None):
    _search_query_refused(dimension, filters, "search_to_purchase_rate")
    w = _resolve(FLAGS_TABLE, date_range)
    _require_checkout_tracked(w["start"], w["end"])
    return _flag_metric("search_to_purchase_rate", "searched AND completed_checkout", "searched",
                        dimension, filters, date_range)


def _events(filters, metric: str) -> list[str]:
    guard_filters(filters, {"event"}, metric)
    out: list[str] = []
    for f in filters or []:
        for part in str(f.get("value") or "").split(","):
            part = part.strip()
            if not part:
                continue
            if part not in EVENT_FLAG:
                raise MetricUnsupported(f"{metric}: Shopify's session data has no event {part!r} "
                                        f"(known: {', '.join(EVENT_FLAG)})")
            if part not in out:
                out.append(part)
    if not out:
        raise MetricUnsupported(f"{metric} needs filters=[{{column:'event', value:<event_name>}}]")
    if len(out) > MAX_SEGMENT_EVENTS:
        raise MetricUnsupported(f"{metric}: a segment is at most {MAX_SEGMENT_EVENTS} events, got {len(out)}")
    return out


def journey_event_reach(dimension=None, filters=None, date_range=None):
    """Sessions that did ALL the segment's events ÷ all sessions × 100."""
    guard_dims(dimension, set(), "journey_event_reach")
    events = _events(filters, "journey_event_reach")
    w = _resolve(FLAGS_TABLE, date_range)
    if "purchase" in events:
        _require_checkout_tracked(w["start"], w["end"])
    df = _flag_frame(w["start"], w["end"], {"seg": " AND ".join(EVENT_FLAG[e] for e in events)})
    total = float(df.total.sum())
    return float(df.seg.sum()) / total * 100 if total > 0 else None


def journey_event_purchase_rate(dimension=None, filters=None, date_range=None):
    """Purchase rate of sessions WITH the segment vs WITHOUT it (dimension contains_event)."""
    dims = guard_dims(dimension, {"contains_event"}, "journey_event_purchase_rate")
    events = _events(filters, "journey_event_purchase_rate")
    w = _resolve(FLAGS_TABLE, date_range)
    _require_checkout_tracked(w["start"], w["end"])
    seg = " AND ".join(EVENT_FLAG[e] for e in events)
    df = _flag_frame(w["start"], w["end"], {"with_n": seg, "with_buy": f"({seg}) AND completed_checkout",
                                            "buy": "completed_checkout"})
    w_n, w_b, tot, buy = (float(df[c].sum()) for c in ("with_n", "with_buy", "total", "buy"))
    rates = {"with": w_b / w_n * 100 if w_n > 0 else None,
             "without": (buy - w_b) / (tot - w_n) * 100 if tot - w_n > 0 else None}
    return [{"contains_event": k, "value": v} for k, v in rates.items()] if dims else rates["with"]


# ── search result clicks ──────────────────────────────────────────────────────

def search_post_search_view_rate(dimension=None, filters=None, date_range=None):
    """Sessions that clicked a search result ÷ sessions that searched × 100 (Shopify's search
    click rate — the nearest reading to a product view after a search)."""
    _search_query_refused(dimension, filters, "search_post_search_view_rate")
    guard_filters(filters, set(), "search_post_search_view_rate")
    dims = guard_dims(dimension, set(TIME_DIMS), "search_post_search_view_rate")
    w = _resolve(SEARCH_TABLE, date_range)
    df = engine.run_sql(f"""
        SELECT CAST(CAST(period_start AS DATE) AS VARCHAR) AS date,
               CAST(coalesce(sum(search_sessions_with_clicks), 0) AS DOUBLE) AS num,
               CAST(coalesce(sum(sessions_with_searches), 0) AS DOUBLE) AS den
        FROM read_parquet({_src(SEARCH_TABLE)})
        WHERE CAST(period_start AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
        GROUP BY 1 ORDER BY 1""", [w["start"], w["end"]])

    def value(f):
        d = float(f.den.sum())
        return float(f.num.sum()) / d * 100 if d > 0 else None

    return _by_time(df, dims, value) if dims else value(df)


# ── page speed ────────────────────────────────────────────────────────────────

def _pct_key(filters, metric: str) -> str:
    key = next((f.get("value") for f in filters or [] if f.get("column") == "percentile"), "p75")
    if key not in PERCENTILES:
        raise MetricUnsupported(f"{metric}: Shopify gives the median, p75 and p90 only (asked {key!r})")
    return PERCENTILES[key]


def _vitals(start: str, end: str, col: str, filters) -> pd.DataFrame:
    """date, device_type, page_loads, value (the daily percentile in ms) over the window."""
    where, params = ["CAST(period_start AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)", f"{col} IS NOT NULL"], [start, end]
    for f in filters or []:
        if f.get("column") == "device_type":
            vals = f["value"] if isinstance(f.get("value"), list) else [f.get("value")]
            where.append(f"device_type IN ({', '.join('?' for _ in vals)})")
            params += [str(v).lower() for v in vals]
    return engine.run_sql(f"""
        SELECT CAST(CAST(period_start AS DATE) AS VARCHAR) AS date, device_type,
               CAST(page_loads AS DOUBLE) AS page_loads, CAST({col} AS DOUBLE) AS value
        FROM read_parquet({_src(VITALS_TABLE)}) WHERE {' AND '.join(where)} ORDER BY 1, 2""", params)


def _weighted(f: pd.DataFrame) -> "float | None":
    w = float(f.page_loads.sum())
    return float((f.value * f.page_loads).sum()) / w if w > 0 else None


def _vitals_percentile(kind: str, metric: str, dimension, filters, date_range):
    guard_filters(filters, {"device_type", "percentile"}, metric)
    dims = guard_dims(dimension, {"device_type", _ss.DATE_DIM}, metric)
    col = f"{kind}_{_pct_key(filters, metric)}_ms"
    w = _resolve(VITALS_TABLE, date_range)
    df = _vitals(w["start"], w["end"], col, filters)
    if not dims:
        return _weighted(df)
    keys = ["date" if d == _ss.DATE_DIM else d for d in dims]
    out = []
    for k, g in df.groupby(keys, sort=True):
        k = k if isinstance(k, tuple) else (k,)
        out.append({**dict(zip(dims, k)), "value": _weighted(g)})
    return out


def mobile_page_load_percentile(dimension=None, filters=None, date_range=None):
    """Largest Contentful Paint (ms) at the asked percentile (median / p75 / p90, default p75)."""
    return _vitals_percentile("lcp", "mobile_page_load_percentile", dimension, filters, date_range)


def mobile_interaction_latency_percentile(dimension=None, filters=None, date_range=None):
    """Interaction to Next Paint (ms) at the asked percentile (median / p75 / p90, default p75)."""
    return _vitals_percentile("inp", "mobile_interaction_latency_percentile", dimension, filters, date_range)


def _vitals_by_period(col: str, metric: str, dimension, filters, date_range):
    from metrics import web_flow  # noqa: PLC0415 — the Pixel metrics' own period rules

    guard_dims(dimension, {"period"}, metric)
    guard_filters(filters, {"device_type", "period"}, metric)
    lo, hi = _coverage_of(VITALS_TABLE)
    df = _vitals(lo, hi, col, [f for f in filters or [] if f.get("column") == "device_type"])
    daily = pd.DataFrame([{"date": d, "value": _weighted(g)} for d, g in df.groupby("date", sort=True)],
                         columns=["date", "value"])
    _coverage.report({"start": lo, "end": hi})
    return web_flow._period_rows(daily, "value", dimension, filters, metric, date_range)


def mobile_page_load_p75_by_period(dimension=None, filters=None, date_range=None):
    return _vitals_by_period("lcp_p75_ms", "mobile_page_load_p75_by_period", dimension, filters, date_range)


def mobile_interaction_latency_median_by_period(dimension=None, filters=None, date_range=None):
    return _vitals_by_period("inp_p50_ms", "mobile_interaction_latency_median_by_period", dimension, filters, date_range)


# ── distinct visitors ─────────────────────────────────────────────────────────

def unique_clients(dimension=None, filters=None, date_range=None):
    """Distinct human visitors: per day (dimension event_date), or over one window that is a
    single day or one of the trailing windows d2c pulls whole (7/14/28/30/90 days ending the
    last whole day). Any other window is refused: a distinct count does not add up across days."""
    guard_filters(filters, set(), "unique_clients")
    dims = guard_dims(dimension, {_ss.DATE_DIM}, "unique_clients")
    src = _src(VISITORS_TABLE)
    v = engine.run_sql(f"""SELECT CAST(window_end AS VARCHAR) AS window_end, CAST(window_days AS INTEGER) AS days,
                                  CAST(visitors AS DOUBLE) AS visitors FROM read_parquet({src})""")
    if v.empty:
        raise MetricNotComputable("this brand's export has no visitor counts", UNBLOCKER)
    day = v[v.days == 1]
    dr = date_range or {"lastNDays": 30}
    start, end = resolve_window(_ss._orders_anchor(), dr) or (None, None)
    if dims:
        rows = day[(day.window_end >= (start or "")) & (day.window_end <= (end or "9999"))].sort_values("window_end")
        _coverage.report({"start": start, "end": end})
        return [{_ss.DATE_DIM: r.window_end, "value": r.visitors} for r in rows.itertuples()]
    n = (pd.Timestamp(end) - pd.Timestamp(start)).days + 1
    hit = v[(v.window_end == end) & (v.days == n)]
    if hit.empty:
        have = v[v.days > 1]
        latest = have.window_end.max() if not have.empty else None
        sizes = sorted(set(have[have.window_end == latest].days)) if latest else []
        raise MetricNotComputable(
            f"distinct visitors are kept for single days and for the trailing {', '.join(map(str, sizes)) or 'no'}-day "
            f"windows ending {latest or 'no day'}; {start} to {end} is not one of them (visitors do not add up across days)",
            UNBLOCKER)
    _coverage.report({"start": start, "end": end})
    return float(hit.visitors.iloc[0])
