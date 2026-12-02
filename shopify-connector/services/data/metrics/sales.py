"""Sales metrics over canonical `orders` and `refunds`. Reads canonical tables only, never raw.

Definitions decided by the founder on 1-Oct-2026 (they match Munim's `net_sales_inr`):
- net_sales: line-item sales after discounts, excluding tax, BEFORE refunds;
- refunds:   the refunded amount, dated when the refund was processed, tracked separately;
- turnover:  what customers paid (incl. tax and shipping), before refunds.
The per-line arithmetic of net sales lives in ONE place: the `net_sales` column the
Shopify normaliser writes on `order_lines` (and sums onto `orders`).
"""
from __future__ import annotations

from datetime import date, timedelta

import duckdb
import duck

import manifest
from date_window import resolve_window, window_meta
from metrics.errors import guard_dims, guard_filters
from tenancy import canonical_path, check_tenant, sql_path

NET_SALES_FORMULA = (
    "Line-item sales after discounts, excluding tax, before refunds (refunds are tracked separately), "
    "by order date in the shop's timezone. Excludes shipping, cancelled and test orders. "
    "RTO is not deducted until a shipping source is connected."
)
NET_SALES_SETTLING_DAYS = 14   # cancellations and order edits still move recent days

TURNOVER_FORMULA = (
    "What customers paid: order totals including tax and shipping, before refunds, "
    "by order date in the shop's timezone. Excludes cancelled and test orders."
)
TURNOVER_SETTLING_DAYS = 14

REFUNDS_FORMULA = (
    "Money refunded to customers (incl. tax and refunded shipping), dated on the day the refund was "
    "processed in the shop's timezone, whatever the order's date. Excludes test orders and refunds "
    "of cancelled orders (a cancelled order is not in sales either)."
)
REFUNDS_SETTLING_DAYS = 2      # a refund keeps its processed date; only the pull overlap is open

# The orders that count as sales, everywhere an order is counted or summed (net sales,
# turnover, orders per session): one definition.
ORDER_FILTER = "NOT is_test AND cancelled_at IS NULL"


class NotComputable(Exception):
    def __init__(self, unblocker: str, missing: dict | None = None):
        super().__init__(unblocker)
        self.unblocker = unblocker
        self.missing = missing


def _daily(tenant_id: str, *, metric: str, table: str, date_col: str, value: str, where: str,
           date_range: dict | None, dimensions, filters, settling_days: int) -> dict:
    """SUM(value) per day over one canonical table, windowed on the orders table's
    latest date (the tenant's data edge) and clamped to its coverage."""
    check_tenant(tenant_id)
    dims = guard_dims(dimensions, {"day"}, metric)
    guard_filters(filters, set(), metric)

    anchor = manifest.table(tenant_id, "orders")
    path = canonical_path(tenant_id, table)
    if not anchor or not anchor.get("maxDate") or not path.exists():
        raise NotComputable("Connect Shopify and run the first sync", {"source": "shopify", "stream": "orders"})

    latest = anchor["maxDate"]
    window = resolve_window(latest, date_range or {"lastNDays": 30})
    meta = window_meta(latest, date_range or {"lastNDays": 30}) or {}
    start, end = window or (None, None)
    coverage = anchor.get("coverageStart") or anchor.get("minDate")
    eff_start = max(filter(None, [start, coverage]))
    eff_end = min(filter(None, [end, latest]))            # never zero-fill days past the data edge
    if start and coverage and start < coverage:
        meta["clampedToCoverage"] = True
        meta["coverageStart"] = coverage
    provisional_from = (date.fromisoformat(latest) - timedelta(days=settling_days - 1)).isoformat()

    con = duck.connect()
    try:
        con.execute(f"""
            CREATE VIEW t AS SELECT {date_col} AS d, {value} AS v FROM read_parquet('{sql_path(path)}')
            WHERE tenant_id = '{tenant_id}' AND {where}
        """)
        params = [eff_start, eff_end]
        if dims == ["day"]:
            rows = con.execute("""
                WITH days AS (SELECT CAST(d AS DATE) AS day FROM generate_series(CAST(? AS DATE), CAST(? AS DATE), INTERVAL 1 DAY) g(d))
                SELECT days.day::VARCHAR, COALESCE(SUM(t.v), 0)::DECIMAL(18,2)
                FROM days LEFT JOIN t ON t.d = days.day
                GROUP BY days.day ORDER BY days.day
            """, params).fetchall()
        else:
            rows = []
        total = con.execute(
            "SELECT COALESCE(SUM(v), 0)::DECIMAL(18,2) FROM t WHERE d BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)",
            params,
        ).fetchone()[0]
    finally:
        con.close()

    t = manifest.table(tenant_id, table) or anchor
    currency = (manifest.read(tenant_id).get("accounts", {}).get("shopify") or {}).get("currency")
    out = {
        "value": float(total),
        "window": {**meta, "start": eff_start, "end": eff_end},
        "latest": latest,
        "settlingDays": settling_days,
        "provisionalFrom": provisional_from,
        "currency": currency,
        "freshness": {"status": t.get("status"), "lastPullAt": t.get("lastPullAt"), "lastError": t.get("lastError")},
    }
    if dims == ["day"]:
        out["rows"] = [{"day": d, "value": float(v), "provisional": d >= provisional_from} for d, v in rows]
    return out


def net_sales(tenant_id: str, *, date_range: dict | None, dimensions: list[str] | None = None, filters=None) -> dict:
    return _daily(tenant_id, metric="net_sales", table="orders", date_col="order_date", value="net_sales",
                  where=ORDER_FILTER, date_range=date_range, dimensions=dimensions,
                  filters=filters, settling_days=NET_SALES_SETTLING_DAYS)


def turnover(tenant_id: str, *, date_range: dict | None, dimensions: list[str] | None = None, filters=None) -> dict:
    return _daily(tenant_id, metric="turnover", table="orders", date_col="order_date", value="total",
                  where=ORDER_FILTER, date_range=date_range, dimensions=dimensions,
                  filters=filters, settling_days=TURNOVER_SETTLING_DAYS)


def refunds(tenant_id: str, *, date_range: dict | None, dimensions: list[str] | None = None, filters=None) -> dict:
    return _daily(tenant_id, metric="refunds", table="refunds", date_col="refund_date", value="amount",
                  where="NOT is_test AND order_cancelled_at IS NULL", date_range=date_range, dimensions=dimensions,
                  filters=filters, settling_days=REFUNDS_SETTLING_DAYS)
