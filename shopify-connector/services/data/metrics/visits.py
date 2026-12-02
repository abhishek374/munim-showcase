"""Store-visit metrics over canonical `sessions_daily` (ShopifyQL, humans only) and `orders`.
Reads canonical tables only, never raw.

- sessions / cart_sessions: Shopify's human sessions per shop-local day. A window's figure is
  the sum of its days (a session that crosses midnight counts on both days; the overlap is
  small). Never summed from hours: `sessions_hourly` counts a session in every hour it spans.
- orders_per_session and cart_to_order_rate: orders from canonical `orders` (the same filter
  as net sales) over sessions. This replaces Shopify's own conversion rate, which is wrong for
  GoKwik stores (the checkout leaves Shopify, so "completed checkout" sees a sliver of orders).
  It is a proxy, not a session-level conversion: orders are not linked to sessions.
"""
from __future__ import annotations

from datetime import date, timedelta

import duckdb
import duck

import manifest
from date_window import resolve_window, window_meta
from metrics.errors import guard_dims, guard_filters
from metrics.sales import ORDER_FILTER, NotComputable
from tenancy import canonical_path, check_tenant, sql_path

SESSIONS_SETTLING_DAYS = 3      # the sessions stream re-reads the last 3 days and today
RATIO_SETTLING_DAYS = 14        # its numerator is orders, which settle like net sales

SESSIONS_FORMULA = (
    "Human sessions on the online store (Shopify ShopifyQL `sessions`, human_or_bot_session = 'human'), "
    "by day in the shop's timezone; a window sums its days. Bots are excluded."
)
CART_SESSIONS_FORMULA = (
    "Human sessions with at least one add to cart (Shopify `sessions_with_cart_additions`), by day in the "
    "shop's timezone; a window sums its days."
)
ORDERS_PER_SESSION_FORMULA = (
    "Orders (excluding cancelled and test orders, by order date) ÷ human sessions, as a percentage, over the "
    "same days. Replaces Shopify's conversion rate, which under-counts when GoKwik takes the checkout. "
    "A proxy: orders are not linked to sessions."
)
CART_TO_ORDER_FORMULA = (
    "Orders (excluding cancelled and test orders, by order date) ÷ human sessions with an add to cart, "
    "as a percentage, over the same days. Stable under GoKwik: the add to cart happens on the store."
)

_SESSIONS = {"source": "shopify", "stream": "sessions"}
_ORDERS = {"source": "shopify", "stream": "orders"}


def _series(tenant_id: str, *, metric: str, num: tuple[str, str, str, str] | None,
            den: tuple[str, str, str, str] | None, date_range, dimensions, filters, settling_days: int,
            percent: bool) -> dict:
    """A daily series from one table (num only) or a ratio of two (num / den), windowed on
    the earliest data edge of the tables involved and clamped to their coverage.
    num/den = (table, date column, value expression, where)."""
    check_tenant(tenant_id)
    dims = guard_dims(dimensions, {"day"}, metric)
    guard_filters(filters, set(), metric)
    parts = [x for x in (num, den) if x]
    anchors = []
    for table, *_ in parts:
        t = manifest.table(tenant_id, table)
        if not t or not t.get("maxDate") or not canonical_path(tenant_id, table).exists():
            need = _SESSIONS if table.startswith("sessions") else _ORDERS
            raise NotComputable("Connect Shopify and run the first sync", need)
        anchors.append(t)
    latest = min(a["maxDate"] for a in anchors)
    rng = date_range or {"lastNDays": 30}
    start, end = resolve_window(latest, rng) or (None, None)
    meta = window_meta(latest, rng) or {}
    coverage = max(filter(None, [a.get("coverageStart") or a.get("minDate") for a in anchors]), default=None)
    eff_start = max(filter(None, [start, coverage]))
    eff_end = min(filter(None, [end, latest]))
    if start and coverage and start < coverage:
        meta["clampedToCoverage"] = True
        meta["coverageStart"] = coverage
    provisional_from = (date.fromisoformat(latest) - timedelta(days=settling_days - 1)).isoformat()

    con = duck.connect()
    try:
        for name, part in (("n", num), ("dn", den)):
            if part is None:
                continue
            table, date_col, value, where = part
            con.execute(f"""
                CREATE VIEW {name} AS SELECT {date_col} AS d, SUM({value}) AS v
                FROM read_parquet('{sql_path(canonical_path(tenant_id, table))}', hive_partitioning = false)
                WHERE tenant_id = '{tenant_id}' AND {where} GROUP BY 1
            """)
        joined = ("SELECT days.day, COALESCE(n.v, 0) AS nv" + (", COALESCE(dn.v, 0) AS dv" if den else "")
                  + " FROM days LEFT JOIN n ON n.d = days.day" + (" LEFT JOIN dn ON dn.d = days.day" if den else ""))
        rows = con.execute(f"""
            WITH days AS (SELECT CAST(g AS DATE) AS day FROM generate_series(CAST(? AS DATE), CAST(? AS DATE), INTERVAL 1 DAY) t(g))
            {joined} ORDER BY days.day
        """, [eff_start, eff_end]).fetchall()
    finally:
        con.close()

    def value(n: float, d: float | None) -> float | None:
        if den is None:
            return float(n)
        if not d:
            return None
        return round(float(n) / float(d) * (100 if percent else 1), 2)

    tot_n = sum(float(r[1]) for r in rows)
    tot_d = sum(float(r[2]) for r in rows) if den else None
    out = {
        "value": value(tot_n, tot_d),
        "window": {**meta, "start": eff_start, "end": eff_end},
        "latest": latest,
        "settlingDays": settling_days,
        "provisionalFrom": provisional_from,
        "freshness": {k: anchors[0].get(k) for k in ("status", "lastPullAt", "lastError")},
    }
    if den is not None:
        out["inputs"] = {"numerator": tot_n, "denominator": tot_d}
    if dims == ["day"]:
        out["rows"] = [{"day": r[0].isoformat(), "value": value(r[1], r[2] if den else None),
                        "provisional": r[0].isoformat() >= provisional_from} for r in rows]
    return out


_HUMAN_DAYS = ("sessions_daily", "day", "sessions", "sessions IS NOT NULL")
_CART_DAYS = ("sessions_daily", "day", "sessions_with_cart_additions", "sessions IS NOT NULL")
_ORDER_DAYS = ("orders", "order_date", "1", ORDER_FILTER)


def sessions(tenant_id: str, *, date_range=None, dimensions=None, filters=None) -> dict:
    return _series(tenant_id, metric="sessions", num=_HUMAN_DAYS, den=None, date_range=date_range,
                   dimensions=dimensions, filters=filters, settling_days=SESSIONS_SETTLING_DAYS, percent=False)


def cart_sessions(tenant_id: str, *, date_range=None, dimensions=None, filters=None) -> dict:
    return _series(tenant_id, metric="cart_sessions", num=_CART_DAYS, den=None, date_range=date_range,
                   dimensions=dimensions, filters=filters, settling_days=SESSIONS_SETTLING_DAYS, percent=False)


def orders_per_session(tenant_id: str, *, date_range=None, dimensions=None, filters=None) -> dict:
    return _series(tenant_id, metric="orders_per_session", num=_ORDER_DAYS, den=_HUMAN_DAYS, date_range=date_range,
                   dimensions=dimensions, filters=filters, settling_days=RATIO_SETTLING_DAYS, percent=True)


def cart_to_order_rate(tenant_id: str, *, date_range=None, dimensions=None, filters=None) -> dict:
    return _series(tenant_id, metric="cart_to_order_rate", num=_ORDER_DAYS, den=_CART_DAYS, date_range=date_range,
                   dimensions=dimensions, filters=filters, settling_days=RATIO_SETTLING_DAYS, percent=True)
