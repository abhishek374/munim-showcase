"""Website sessions and conversion from Shopify's own session counts — brand mode.

Legacy Munim reads the website funnel from its Pixel event stream
(fact_web_event: COUNT(DISTINCT munim_session_id) per stage). A Shopify brand
exported by d2c has no Pixel; it has `native_session_funnel_hourly` — ShopifyQL
sessions, cart sessions and checkout sessions per hour, which Shopify keeps
for about 35 days — and its orders (fact_order_line). The semantic layer, in
brand mode only, points the SAME metric names at the functions below
(schema.ts), so there is one metric list and the planner, boards and pulses
never learn a second name:

    fact_web_event.sessions                 SUM(sessions)
    fact_web_event.cart_sessions            SUM(sessions_with_cart_additions)
    fact_web_event.checkout_sessions        SUM(sessions_that_reached_checkout)
    fact_web_event.website_conversion_rate  orders ÷ sessions × 100
    fact_web_event.cart_to_purchase_rate    orders ÷ cart sessions × 100

Orders are COUNT(DISTINCT fact_order_line.order_id), not Shopify's
completed-checkout sessions: a GoKwik store's checkout completes off Shopify's
native checkout, so orders ÷ sessions is the conversion that is true (d2c
`.agents/memory/shopify-gokwik-domain.md`).

Rows are segment_type = 'overall' only — the device / referrer segments each
partition all sessions again, so summing across segment types triples a count.
A window SUMS hourly rows: a session that spans an hour boundary counts in
both hours, the same caveat Shopify's own day totals carry.

COVERAGE. A window is anchored on the latest order date (the anchor every
other "last N days" answer uses) and then CLAMPED to the days the sessions
cover — the table's own first and last day, narrowed further by
capabilities.json's `sessions_from` / `sessions_to` when the exporter wrote
them. The orders numerator is clamped to the same days, so a 60-day
conversion is never 60 days of orders over 24 days of sessions. The window
actually used is reported back (metrics/coverage.py) with
`clampedToCoverage`, so the answer says which days it covers. A window
entirely outside the coverage is NOT_COMPUTABLE.

DAY TABLE (6-Oct-2026). d2c also exports `native_session_funnel_daily`: the
same columns at day grain, with 'overall' rows for the whole history Shopify
keeps (a year and more) and one row per day x value for segment_type
'referrer_source', 'device_type' and 'landing_page_path' (those start later).
Day-grain questions read it when present — so conversion and traffic answer
for the whole history, by day / week / month — and fall back to the hourly
table otherwise; an hour-of-day cut (as_of_hour) always reads the hours.
Within one segment type the rows partition the day's sessions; orders carry no
Shopify referrer, so an orders-based rate is never split by a session segment.

Nothing here runs in legacy mode: the legacy semantic layer never names these
functions, and the Web Flow stat band calls `stat_band()` only with a brand
folder loaded.
"""
from __future__ import annotations

import json
from datetime import date as Date

import pandas as pd

import brand as _brand
import engine
from date_window import resolve_window
from metrics import coverage as _coverage
from metrics.errors import MetricNotComputable, guard_dims, guard_filters
from virtual_dims.dates import week_ending

SESSIONS_TABLE = "native_session_funnel_hourly"
DAILY_TABLE = "native_session_funnel_daily"
# Session segments the day table carries (d2c tables.SESSION_SEGMENTS), each a dimension.
SEGMENT_DIMS = ("referrer_source", "device_type", "landing_page_path")
# Calendar rollups (virtual_dims/dates.py): the week ending Saturday, and the month.
GRAIN_DIMS = ("week", "month")
ORDERS_TABLE = "fact_order_line"
# The date dimension a daily series groups by — fact_web_event's own date column name.
DATE_DIM = "event_date"
UNBLOCKER = (
    "Shopify sessions (ShopifyQL, protected customer data level 2) — Shopify keeps hourly "
    "sessions for about 35 days, so the export holds only recent days"
)
# The trailing same-weekday occurrences a heartbeat baseline takes the median of
# (metrics/web_flow.py _weekday_baseline's default).
BASELINE_OCCURRENCES = 4


def _src(table: str) -> str:
    src = engine.parquet_source(table)
    if src is None:
        raise MetricNotComputable(f"this brand's data has no {table}", UNBLOCKER)
    return src


def _caps_bounds() -> "tuple[str | None, str | None]":
    """capabilities.json's sessions_from / sessions_to, when the exporter wrote them."""
    b = _brand.current()
    if b is None or not b.capabilities_path.exists():
        return None, None
    try:
        caps = json.loads(b.capabilities_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, None
    lo, hi = caps.get("sessions_from"), caps.get("sessions_to")
    return (str(lo)[:10] if lo else None), (str(hi)[:10] if hi else None)


def _day_table() -> "str | None":
    """The day table's source when this brand's export has it, else None."""
    return engine.parquet_source(DAILY_TABLE)


def session_coverage(segment: "str | None" = None) -> "tuple[str, str]":
    """(first day, last day) the sessions cover, inclusive ISO dates — the day table's
    'overall' rows (or one segment type's rows) when exported, else the hourly table."""
    day = _day_table()
    if segment is not None and day is None:
        raise MetricNotComputable(f"this brand's export has no sessions by {segment.replace('_', ' ')}", UNBLOCKER)
    src = day if day is not None else _src(SESSIONS_TABLE)
    seg = segment or "overall"
    row = engine.run_sql(f"""
        SELECT CAST(min(CAST(period_start AS DATE)) AS VARCHAR) AS lo,
               CAST(max(CAST(period_start AS DATE)) AS VARCHAR) AS hi
        FROM read_parquet({src}) WHERE segment_type = ?
    """, [seg]).iloc[0]
    lo, hi = row["lo"], row["hi"]
    if not isinstance(lo, str) or not isinstance(hi, str):
        raise MetricNotComputable("this brand's data has no Shopify sessions", UNBLOCKER)
    c_lo, c_hi = _caps_bounds()
    lo = max(lo, c_lo) if c_lo else lo
    hi = min(hi, c_hi) if c_hi else hi
    if lo > hi:
        raise MetricNotComputable("this brand's Shopify sessions cover no day", UNBLOCKER)
    return lo, hi


def _orders_anchor() -> str:
    d = engine.run_sql(
        f"SELECT CAST(max(order_date) AS VARCHAR) AS d FROM read_parquet({_src(ORDERS_TABLE)})").iloc[0]["d"]
    return d if isinstance(d, str) else session_coverage()[1]


def resolve(date_range, segment: "str | None" = None) -> dict:
    """The window a call computes over, clamped to the session coverage (of the segment
    type, when split by one), as the meta dict the executor echoes (and reports it).
    Raises MetricNotComputable when nothing of the window is covered."""
    lo, hi = session_coverage(segment)
    asked = resolve_window(_orders_anchor(), date_range) if date_range else None
    if asked is None:
        meta = {"start": lo, "end": hi, "coverageFrom": lo, "coverageTo": hi}
        _coverage.report(meta)
        return meta
    a_start, a_end = asked[0] or lo, asked[1] or hi
    start, end = max(a_start, lo), min(a_end, hi)
    if start > end:
        raise MetricNotComputable(
            f"Shopify sessions cover {lo} to {hi} only; {a_start} to {a_end} lies outside them", UNBLOCKER)
    meta: dict = {"start": start, "end": end}
    if (start, end) != (a_start, a_end):
        meta.update({"clampedToCoverage": True, "requestedStart": a_start, "requestedEnd": a_end,
                     "coverageFrom": lo, "coverageTo": hi})
    _coverage.report(meta)
    return meta


def daily(start: "str | None" = None, end: "str | None" = None, as_of_hour: "int | None" = None) -> pd.DataFrame:
    """One row per session day: date, sessions, cart_sessions, checkout_sessions,
    orders, net_sales. `as_of_hour` caps both sides at that clock hour inclusive
    (the heartbeat's today-so-far). Only days the sessions cover appear — an
    order on a day with no session row is outside the coverage, not a 0-session day."""
    s_where, o_where, s_params, o_params = ["segment_type = 'overall'"], [], [], []
    # whole days read the day table when exported; an hour cut needs the hours
    s_src = _day_table() if as_of_hour is None and _day_table() is not None else _src(SESSIONS_TABLE)
    if start:
        s_where.append("CAST(period_start AS DATE) >= CAST(? AS DATE)")
        s_params.append(start)
    if end:
        s_where.append("CAST(period_start AS DATE) <= CAST(? AS DATE)")
        s_params.append(end)
    if as_of_hour is not None:
        s_where.append("extract('hour' FROM period_start) <= ?")
        s_params.append(int(as_of_hour))
        o_where.append("extract('hour' FROM order_created_at) <= ?")
        o_params.append(int(as_of_hour))
    out = engine.run_sql(f"""
        WITH s AS (
            SELECT CAST(CAST(period_start AS DATE) AS VARCHAR) AS date,
                   CAST(coalesce(sum(sessions), 0) AS DOUBLE) AS sessions,
                   CAST(coalesce(sum(sessions_with_cart_additions), 0) AS DOUBLE) AS cart_sessions,
                   CAST(coalesce(sum(sessions_that_reached_checkout), 0) AS DOUBLE) AS checkout_sessions
            FROM read_parquet({s_src}) WHERE {' AND '.join(s_where)} GROUP BY 1
        ), o AS (
            SELECT CAST(order_date AS VARCHAR) AS date,
                   CAST(count(DISTINCT order_id) AS DOUBLE) AS orders,
                   CAST(coalesce(sum(net_sales_inr), 0) AS DOUBLE) AS net_sales
            FROM read_parquet({_src(ORDERS_TABLE)}) {('WHERE ' + ' AND '.join(o_where)) if o_where else ''}
            GROUP BY 1
        )
        SELECT s.date, s.sessions, s.cart_sessions, s.checkout_sessions,
               coalesce(o.orders, 0) AS orders, coalesce(o.net_sales, 0) AS net_sales
        FROM s LEFT JOIN o USING (date) ORDER BY s.date
    """, [*s_params, *o_params])
    return out


def _grain(date: str, dim: str) -> str:
    return week_ending(date) if dim == "week" else (date[:7] if dim == "month" else date)


def segments(segment: str, start: str, end: str) -> pd.DataFrame:
    """One row per day x segment value of one segment type: date, <segment>, sessions,
    cart_sessions, checkout_sessions (the day table's segment rows)."""
    day = _day_table()
    if day is None:
        raise MetricNotComputable(f"this brand's export has no sessions by {segment.replace('_', ' ')}", UNBLOCKER)
    return engine.run_sql(f"""
        SELECT CAST(CAST(period_start AS DATE) AS VARCHAR) AS date, segment_value AS "{segment}",
               CAST(coalesce(sum(sessions), 0) AS DOUBLE) AS sessions,
               CAST(coalesce(sum(sessions_with_cart_additions), 0) AS DOUBLE) AS cart_sessions,
               CAST(coalesce(sum(sessions_that_reached_checkout), 0) AS DOUBLE) AS checkout_sessions
        FROM read_parquet({day})
        WHERE segment_type = ? AND CAST(period_start AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
        GROUP BY 1, 2 ORDER BY 1, 2
    """, [segment, start, end])


def _metric(column: "str | tuple[str, str]", metric: str, dimension, filters, date_range):
    """A count (column) or a ratio (numerator, denominator) × 100 over the
    clamped window: a scalar, or one row per day / week / month and/or per
    session segment (referrer source, device, landing page)."""
    guard_filters(filters, set(), metric)
    uses_orders = isinstance(column, tuple) and "orders" in column
    allowed = {DATE_DIM, *GRAIN_DIMS} | (set() if uses_orders else set(SEGMENT_DIMS))
    dims = guard_dims(dimension, allowed, metric)
    seg = next((d for d in dims if d in SEGMENT_DIMS), None)
    time_dim = next((d for d in dims if d in (DATE_DIM, *GRAIN_DIMS)), None)
    w = resolve(date_range, seg)
    df = segments(seg, w["start"], w["end"]) if seg else daily(w["start"], w["end"])

    def value(frame: pd.DataFrame) -> "float | None":
        if isinstance(column, tuple):
            num, den = float(frame[column[0]].sum()), float(frame[column[1]].sum())
            return num / den * 100 if den > 0 else None
        return float(frame[column].sum()) if len(frame) else None

    if not dims:
        return value(df)
    keys = [k for k in ([time_dim] if time_dim else []) + ([seg] if seg else [])]
    df = df.assign(**({time_dim: [_grain(d, time_dim) for d in df.date]} if time_dim and time_dim != DATE_DIM
                      else {DATE_DIM: df.date} if time_dim else {}))
    return [{**dict(zip(keys, k if isinstance(k, tuple) else (k,))), "value": value(g)}
            for k, g in df.groupby(keys, sort=True)]


def sessions(dimension=None, filters=None, date_range=None):
    return _metric("sessions", "sessions", dimension, filters, date_range)


def cart_sessions(dimension=None, filters=None, date_range=None):
    return _metric("cart_sessions", "cart_sessions", dimension, filters, date_range)


def checkout_sessions(dimension=None, filters=None, date_range=None):
    return _metric("checkout_sessions", "checkout_sessions", dimension, filters, date_range)


def website_conversion_rate(dimension=None, filters=None, date_range=None):
    return _metric(("orders", "sessions"), "website_conversion_rate", dimension, filters, date_range)


def cart_to_purchase_rate(dimension=None, filters=None, date_range=None):
    return _metric(("orders", "cart_sessions"), "cart_to_purchase_rate", dimension, filters, date_range)


def session_to_cart_rate(dimension=None, filters=None, date_range=None):
    """Sessions with an add to cart ÷ sessions × 100 — Shopify's own funnel, so it splits by
    referrer source / device / landing page (the channel quality an orders rate cannot show)."""
    return _metric(("cart_sessions", "sessions"), "session_to_cart_rate", dimension, filters, date_range)


# ── Web Flow heartbeat (brand mode) ───────────────────────────────────────────

_KPI = ("sessions", "net_sales", "orders", "website_conversion_rate", "online_aov")


def _kpis(frame: pd.DataFrame) -> pd.DataFrame:
    out = frame[["date", "sessions", "orders", "net_sales"]].copy()
    out["website_conversion_rate"] = out["orders"] / out["sessions"].where(out["sessions"] > 0) * 100
    out["online_aov"] = out["net_sales"] / out["orders"].where(out["orders"] > 0)
    return out


def _live_today(after: str) -> "tuple[str, int, pd.DataFrame] | None":
    """(live day, whole hours it covers, its one-row daily frame) when the brand's live
    slice (d2c munim-export.md "Live") has sessions for a day after `after`, the settled
    sessions' last day; else None. The row sums the live hours before the slice's own
    sessions edge, from live_session_funnel_hourly and live_sales_hourly (the settled
    tables' columns), so it reads exactly like a `daily()` row cut at that hour."""
    fresh = _brand.freshness()
    sess = _brand.live_table("live_session_funnel_hourly")
    sales = _brand.live_table("live_sales_hourly")
    if fresh is None or fresh.live_day is None or fresh.live_day <= after or sess is None:
        return None
    day = fresh.live_day
    edge = ((fresh.raw.get("live") or {}).get("sources") or {}).get("shopify/sessions", {}).get("through")
    hours = min(fresh.live_hours(day), _hour_of(edge, day) if edge else 0)
    if hours <= 0:
        return None
    o_sql = (f"""SELECT CAST(coalesce(sum(orders), 0) AS DOUBLE) AS orders,
                        CAST(coalesce(sum(net_sales_inr), 0) AS DOUBLE) AS net_sales
                 FROM read_parquet('{sales.as_posix()}')
                 WHERE CAST(period_start AS DATE) = CAST(? AS DATE) AND extract('hour' FROM period_start) < ?"""
             if sales is not None else "SELECT 0.0 AS orders, 0.0 AS net_sales")
    o_params = [day, hours] if sales is not None else []
    row = engine.run_sql(f"""
        WITH s AS (
            SELECT CAST(coalesce(sum(sessions), 0) AS DOUBLE) AS sessions,
                   CAST(coalesce(sum(sessions_with_cart_additions), 0) AS DOUBLE) AS cart_sessions,
                   CAST(coalesce(sum(sessions_that_reached_checkout), 0) AS DOUBLE) AS checkout_sessions
            FROM read_parquet('{sess.as_posix()}')
            WHERE segment_type = 'overall' AND CAST(period_start AS DATE) = CAST(? AS DATE)
              AND extract('hour' FROM period_start) < ?
        ), o AS ({o_sql})
        SELECT ? AS date, s.sessions, s.cart_sessions, s.checkout_sessions, o.orders, o.net_sales FROM s, o
    """, [day, hours, *o_params, day])
    return day, hours, row


def _hour_of(iso: str, day: str) -> int:
    """Whole hours of brand-local `day` before the instant `iso` (24 / 0 off the day)."""
    from datetime import datetime  # noqa: PLC0415
    from zoneinfo import ZoneInfo  # noqa: PLC0415

    b = _brand.current()
    local = datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone(ZoneInfo(b.timezone if b else "UTC"))
    d = Date.fromisoformat(day)
    return 24 if d < local.date() else (local.hour if d == local.date() else 0)


def stat_band(now_hour: int) -> dict:
    """The Web Flow stat band from Shopify sessions: the last covered day's
    cumulative-through-`now_hour` value of each KPI against the median of the
    same hours on up to four earlier same weekdays inside the coverage (None,
    never 0, when there is no such day). Same shape as the Pixel endpoint,
    with `siteHealth: None` (no probe) and the coverage it read.

    Live (the brand's live slice has today's sessions): today is the live day,
    cut at the whole hours the slice covers (never the wall clock's hour in
    progress), against the same hours of the earlier same weekdays; `hour` is
    that edge and the response adds `live` ({day, through})."""
    lo, hi = session_coverage()
    live = _live_today(hi)
    if live is not None:
        latest, edge, live_row = live
        frame = pd.concat([_kpis(daily(lo, hi, as_of_hour=edge - 1)), _kpis(live_row)], ignore_index=True)
        now_hour = edge
    else:
        frame = _kpis(daily(lo, hi, as_of_hour=now_hour))
        latest = hi
    today = frame[frame.date == latest]
    wd = pd.Timestamp(latest).dayofweek
    d = pd.to_datetime(frame.date)
    pool = frame[(d < pd.Timestamp(latest)) & (d.dt.dayofweek == wd)].sort_values("date").tail(BASELINE_OCCURRENCES)
    metrics: dict = {}
    for k in _KPI:
        actual = None if today.empty or pd.isna(today[k].iloc[0]) else float(today[k].iloc[0])
        vals = pool[k].dropna()
        metrics[k] = {"actual": actual, "baseline": float(vals.median()) if len(vals) else None}
    out = {
        "hour": now_hour,
        "date": latest,
        "weekday": pd.Timestamp(latest).strftime("%A"),
        "metrics": metrics,
        "siteHealth": None,
        "source": "shopify_sessions",
        "coverage": {"from": lo, "to": hi, "days": (Date.fromisoformat(hi) - Date.fromisoformat(lo)).days + 1,
                     "baselineDays": sorted(pool.date.tolist())},
    }
    if live is not None:
        fresh = _brand.freshness()
        out["live"] = {"day": latest, "through": fresh.live_through.isoformat() if fresh and fresh.live_through else None}
    return out


# ── Why net sales moved (brand mode) ──────────────────────────────────────────
# The Web Flow RCA tile's L0 identity from Shopify sessions and the orders:
#     online net sales = sessions × website conversion × online AOV
# with conversion = orders ÷ sessions. The Pixel identity's fourth term,
# orders per purchasing session, needs a count of purchasing sessions, which
# Shopify's sessions cannot give for a GoKwik store (the checkout completes off
# Shopify); with conversion read as orders ÷ sessions it is 1 by construction,
# so it is left out rather than shown as a row that can never move.

IDENTITY_BASELINE_DAYS = 28  # metrics/web_flow.py BASELINE_TRAILING_DAYS: the same baseline as the Pixel identity


def _identity_calc(date_range) -> dict:
    """The identity over the last `lastNDays` covered days (default 7, ending on
    the sessions' last day, which the orders are clamped to) against the 28 days
    before them, clamped to the coverage. Sessions are a count, so the baseline
    total is scaled to the actual window's length (× n ÷ baseline days);
    conversion and AOV are ratios over the whole baseline. The baseline net
    sales is then the 28-day total scaled to n days, as on the Pixel identity."""
    from metrics.web_flow import divisia_identity  # noqa: PLC0415 — heavy module, loaded by the routes anyway

    lo, hi = session_coverage()
    n = int((date_range or {}).get("lastNDays") or 7)
    if n < 1:
        raise MetricNotComputable("lastNDays must be at least 1", UNBLOCKER)
    end = pd.Timestamp(hi)
    start = end - pd.Timedelta(days=n - 1)
    b_start = max(start - pd.Timedelta(days=IDENTITY_BASELINE_DAYS), pd.Timestamp(lo))
    if start <= pd.Timestamp(lo) or b_start >= start:
        raise MetricNotComputable(
            f"Shopify sessions cover {lo} to {hi}; the {n}-day window needs earlier covered days for its baseline",
            UNBLOCKER)
    iso = lambda t: t.date().isoformat()  # noqa: E731
    df = daily(iso(b_start), hi)
    act, base = df[df.date >= iso(start)], df[df.date < iso(start)]
    base_days = int(base.date.nunique())
    s_a, o_a, net_a = float(act.sessions.sum()), float(act.orders.sum()), float(act.net_sales.sum())
    s_b_raw, o_b, net_b = float(base.sessions.sum()), float(base.orders.sum()), float(base.net_sales.sum())
    s_b = s_b_raw * n / base_days if base_days else 0.0
    calc = divisia_identity({
        "sessions": (s_a, s_b),
        # a raw fraction, as on the Pixel identity — the tile scales it to % for display
        "website_conversion_rate": (o_a / s_a if s_a else 0.0, o_b / s_b_raw if s_b_raw else 0.0),
        "online_aov": (net_a / o_a if o_a else 0.0, net_b / o_b if o_b else 0.0),
    })
    calc["window"] = {"start": iso(start), "end": hi, "baselineStart": iso(b_start),
                      "baselineEnd": iso(start - pd.Timedelta(days=1)), "baselineDays": base_days}
    meta = {"start": iso(start), "end": hi, "coverageFrom": lo, "coverageTo": hi}
    _coverage.report(meta)
    return calc


def net_sales_identity(dimension=None, filters=None, date_range=None):
    """The identity table: per term (sessions, website_conversion_rate as a raw
    fraction, online_aov) the actual and baseline value and its ₹ contribution
    (log-mean split, rows sum exactly to the gap), plus totalActual /
    totalBaseline / gap (online net sales) and the window used."""
    from metrics.web_flow import identity_payload  # noqa: PLC0415

    guard_filters(filters, set(), "net_sales_identity")
    guard_dims(dimension, {"term"}, "net_sales_identity")
    calc = _identity_calc(date_range)
    return {**identity_payload(calc), "window": calc["window"], "source": "shopify_sessions"}


def net_sales_gap_contribution(dimension=None, filters=None, date_range=None):
    """Each term's ₹ contribution to the online net sales gap — the identity's own
    split (net_sales_identity), one row per term with dimension=['term'], else
    the gap itself (the rows' sum)."""
    guard_filters(filters, set(), "net_sales_gap_contribution")
    dims = guard_dims(dimension, {"term"}, "net_sales_gap_contribution")
    calc = _identity_calc(date_range)
    if not dims:
        return float(calc["gap"])
    return [{"term": r["term"], "value": float(r["contribution_inr"])} for r in calc["rows"]]
