"""Facts about a brand from its OWN canonical tables: aggregates only, never a row.

Everything here is a count, a share, a band or a product/category name. No customer
id, name, email, phone or address leaves this module, and no credential is read. The
90-day window is anchored on the tenant's latest order date (the data edge), never the
wall clock, so the same data always gives the same facts.
"""
from __future__ import annotations

from datetime import date, timedelta
from pathlib import Path
from typing import Any

import duckdb
import duck

import manifest
from metrics.sales import ORDER_FILTER
from tenancy import canonical_path, check_tenant, sql_path

WINDOW_DAYS = 90
PRICE_BANDS = [(0, 500), (500, 1000), (1000, 2000), (2000, 5000), (5000, None)]


def _t(tenant_id: str, table: str) -> str | None:
    p: Path = canonical_path(tenant_id, table)
    return f"read_parquet('{sql_path(p)}', hive_partitioning = false)" if p.exists() else None


def _band_label(lo: int, hi: int | None) -> str:
    return f"{lo:,}+" if hi is None else f"{lo:,}-{hi - 1:,}"


def _r(x, nd: int = 1):
    return None if x is None else round(float(x), nd)


def gather(tenant_id: str) -> dict[str, Any]:
    """The brand's data facts. `available` is False when the tenant has no orders yet."""
    check_tenant(tenant_id)
    m = manifest.read(tenant_id)
    shop = (m.get("accounts") or {}).get("shopify") or {}
    facts: dict[str, Any] = {
        "shop": {
            "name": shop.get("name"),
            "shop_domain": shop.get("accountRef"),
            "currency": shop.get("currency"),
            "timezone": shop.get("timezone"),
        },
        "sources_connected": sorted((m.get("accounts") or {}).keys()),
        "streams": sorted(k for k, v in (m.get("streams") or {}).items() if (v or {}).get("status") != "skipped"),
        "available": False,
    }
    orders, lines = _t(tenant_id, "orders"), _t(tenant_id, "order_lines")
    if not orders or not lines:
        return facts

    con = duck.connect()
    try:
        q = lambda sql: con.execute(sql).fetchall()  # noqa: E731
        lo, hi, n_all = q(f"SELECT min(order_date), max(order_date), count(*) FROM {orders} WHERE {ORDER_FILTER}")[0]
        if hi is None:
            return facts
        end = hi
        start = end - timedelta(days=WINDOW_DAYS - 1)
        start = max(start, lo)
        win = f"{ORDER_FILTER} AND order_date BETWEEN DATE '{start}' AND DATE '{end}'"
        days = (end - start).days + 1
        facts["available"] = True
        facts["coverage"] = {"first_order_date": str(lo), "last_order_date": str(hi),
                             "history_days": (hi - lo).days + 1, "orders_all_time": n_all}
        n, net, units = q(f"SELECT count(*), sum(net_sales), sum(units) FROM {orders} WHERE {win}")[0]
        net = float(net or 0)
        facts["window"] = {
            "start": str(start), "end": str(end), "days": days,
            "orders": n, "net_sales": round(net), "orders_per_day": _r(n / days),
            "aov": round(net / n) if n else None, "units_per_order": _r((units or 0) / n, 2) if n else None,
            "definition": "net sales = line sales after discounts, excl. tax and shipping, before refunds; "
                          "cancelled and test orders excluded",
        }

        # payment mode (COD vs prepaid), sales channel, UTM source: shares of window orders
        def shares(col: str, limit: int = 6) -> list[dict]:
            rows = q(f"SELECT coalesce(CAST({col} AS VARCHAR), '(none)') k, count(*) c FROM {orders} WHERE {win} GROUP BY 1 ORDER BY 2 DESC LIMIT {limit}")
            return [{"value": k, "orders_share_pct": _r(100 * c / n)} for k, c in rows] if n else []

        facts["payment_mode"] = shares("payment_method")
        facts["sales_channel"] = shares("source_name")
        facts["utm_source"] = shares("utm_source")
        gw = q(f"""SELECT g, count(*) FROM (SELECT unnest(coalesce(payment_gateways, ['(none)'])) g FROM {orders} WHERE {win})
                   GROUP BY 1 ORDER BY 2 DESC LIMIT 5""")
        facts["payment_gateways"] = [{"value": g, "orders_share_pct": _r(100 * c / n)} for g, c in gw] if n else []
        # per sales channel, the gateway most of its orders paid through: the evidence that names
        # an app channel (a bare Shopify app id) as a checkout app (builder.channel_notes)
        cg = q(f"""WITH o AS (SELECT coalesce(CAST(source_name AS VARCHAR), '(none)') ch, payment_gateways pg FROM {orders} WHERE {win}),
                   t AS (SELECT ch, count(*) n FROM o GROUP BY 1),
                   g AS (SELECT ch, g, count(*) c FROM (SELECT ch, unnest(coalesce(pg, ['(none)'])) g FROM o) GROUP BY 1, 2)
                   SELECT g.ch, g.g, g.c, t.n FROM g JOIN t USING (ch)
                   QUALIFY row_number() OVER (PARTITION BY g.ch ORDER BY g.c DESC, g.g) = 1 ORDER BY t.n DESC LIMIT 6""")
        facts["sales_channel_gateway"] = [{"value": ch, "top_gateway": g, "orders_share_pct": _r(100 * c / t)} for ch, g, c, t in cg]

        # repeat: window orders from a customer who had ordered before (within coverage)
        has_cust, rep = q(f"""
            WITH o AS (SELECT customer_id, order_date, created_at FROM {orders} WHERE {ORDER_FILTER}),
            w AS (SELECT * FROM o WHERE order_date BETWEEN DATE '{start}' AND DATE '{end}')
            SELECT count(*) FILTER (WHERE customer_id IS NOT NULL),
                   count(*) FILTER (WHERE customer_id IS NOT NULL AND EXISTS (
                        SELECT 1 FROM o p WHERE p.customer_id = w.customer_id AND p.created_at < w.created_at))
            FROM w""")[0]
        facts["customers"] = {
            "orders_with_customer_id_pct": _r(100 * has_cust / n) if n else None,
            "repeat_order_share_pct": _r(100 * rep / has_cust) if has_cust else None,
            "repeat_definition": "share of window orders (with a customer id) whose customer had an earlier order "
                                 "inside the data coverage; history before coverage is unseen, so this understates repeat",
        }

        # categories (Shopify product_type) and top products by net sales
        products = _t(tenant_id, "products")
        lw = f"{ORDER_FILTER} AND order_date BETWEEN DATE '{start}' AND DATE '{end}' AND NOT is_gift_card"
        if products:
            ptype = f"(SELECT product_id, any_value(nullif(trim(product_type), '')) product_type, any_value(product_title) product_title FROM {products} GROUP BY 1)"
            rows = q(f"""SELECT coalesce(p.product_type, '(no product type)') t, sum(l.net_sales) s, sum(l.quantity) u
                         FROM {lines} l LEFT JOIN {ptype} p USING (product_id) WHERE {lw}
                         GROUP BY 1 ORDER BY 2 DESC""")
        else:
            rows = []
        tot = sum(float(s or 0) for _, s, _ in rows) or 1.0
        facts["categories"] = [{"product_type": t, "net_sales_share_pct": _r(100 * float(s or 0) / tot), "units": int(u or 0)}
                               for t, s, u in rows[:10]]
        if len(rows) > 10:
            facts["categories_other_count"] = len(rows) - 10
        top = q(f"""SELECT coalesce(any_value(title), any_value(name)) t, sum(net_sales) s, sum(quantity) u
                    FROM {lines} WHERE {lw} GROUP BY product_id ORDER BY 2 DESC LIMIT 10""")
        facts["top_products"] = [{"title": t, "net_sales_share_pct": _r(100 * float(s or 0) / tot), "units": int(u or 0)} for t, s, u in top]

        # price bands: what a unit actually sold for (after discount), by units
        band_sql = " ".join(
            f"WHEN unit_price >= {lo_}{'' if hi_ is None else f' AND unit_price < {hi_}'} THEN '{_band_label(lo_, hi_)}'"
            for lo_, hi_ in PRICE_BANDS)
        bands = q(f"""WITH u AS (SELECT quantity, net_sales / quantity AS unit_price FROM {lines} WHERE {lw} AND quantity > 0)
                      SELECT CASE {band_sql} END b, sum(quantity) FROM u GROUP BY 1""")
        tu = sum(int(c or 0) for _, c in bands) or 1
        order = {_band_label(a, b): i for i, (a, b) in enumerate(PRICE_BANDS)}
        facts["price_bands_units"] = sorted(
            [{"band": b, "units_share_pct": _r(100 * int(c or 0) / tu)} for b, c in bands if b], key=lambda r: order[r["band"]])
        med = q(f"SELECT median(net_sales / quantity), quantile_cont(net_sales / quantity, 0.25), quantile_cont(net_sales / quantity, 0.75) FROM {lines} WHERE {lw} AND quantity > 0")[0]
        facts["unit_price"] = {"median": _r(med[0], 0), "p25": _r(med[1], 0), "p75": _r(med[2], 0)}

        # catalogue: active products, SKUs, launches in the last 30 days of data
        variants = _t(tenant_id, "variants")
        if products:
            na, nt = q(f"SELECT count(*) FILTER (WHERE status = 'active'), count(DISTINCT product_type) FILTER (WHERE status = 'active') FROM {products}")[0]
            launches = q(f"SELECT product_title FROM {products} WHERE created_at::DATE > DATE '{end - timedelta(days=30)}' ORDER BY created_at DESC LIMIT 10")
            facts["catalogue"] = {"active_products": na, "active_product_types": nt,
                                  "launched_last_30_days": [r[0] for r in launches]}
            if variants:
                ns, cost = q(f"SELECT count(*), count(*) FILTER (WHERE unit_cost IS NOT NULL AND unit_cost > 0) FROM {variants} WHERE product_status = 'active'")[0]
                facts["catalogue"]["active_skus"] = ns
                facts["catalogue"]["skus_with_cost_pct"] = _r(100 * cost / ns) if ns else None
                lp = q(f"SELECT min(price), median(price), max(price) FROM {variants} WHERE product_status = 'active' AND price > 0")[0]
                facts["catalogue"]["list_price"] = {"min": _r(lp[0], 0), "median": _r(lp[1], 0), "max": _r(lp[2], 0)}

        # discounts: share of window orders with a code, and the codes most used (codes, never customers)
        disc = _t(tenant_id, "order_discounts")
        if disc:
            with_code = q(f"SELECT count(*) FROM {orders} WHERE {win} AND len(coalesce(discount_codes, [])) > 0")[0][0]
            codes = q(f"""SELECT code, count(DISTINCT order_id) FROM {disc}
                          WHERE code IS NOT NULL AND order_date BETWEEN DATE '{end - timedelta(days=29)}' AND DATE '{end}'
                          GROUP BY 1 ORDER BY 2 DESC LIMIT 5""")
            facts["discounts"] = {"orders_with_code_pct": _r(100 * with_code / n) if n else None,
                                  "top_codes_last_30_days": [{"code": c, "orders": k} for c, k in codes]}

        # seasonality visible in the data: by month, by weekday, and the peak days
        months = q(f"SELECT strftime(order_date, '%Y-%m') m, count(*), sum(net_sales) FROM {orders} WHERE {ORDER_FILTER} GROUP BY 1 ORDER BY 1")
        facts["monthly"] = [{"month": mth, "orders": c, "net_sales": round(float(s or 0)),
                             "days_covered": None} for mth, c, s in months]
        for r in facts["monthly"]:
            y, mo = map(int, r["month"].split("-"))
            first = date(y, mo, 1)
            nxt = date(y + (mo == 12), mo % 12 + 1, 1)
            r["days_covered"] = (min(nxt - timedelta(days=1), hi) - max(first, lo)).days + 1
        wd = q(f"SELECT dayname(order_date) d, isodow(order_date) i, sum(net_sales) FROM {orders} WHERE {win} GROUP BY 1, 2 ORDER BY 2")
        facts["weekday_net_sales_share_pct"] = {d: _r(100 * float(s or 0) / (net or 1)) for d, _, s in wd}
        med_day = q(f"SELECT median(s) FROM (SELECT sum(net_sales) s FROM {orders} WHERE {ORDER_FILTER} GROUP BY order_date)")[0][0]
        peaks = q(f"SELECT order_date, sum(net_sales) s FROM {orders} WHERE {ORDER_FILTER} GROUP BY 1 ORDER BY 2 DESC LIMIT 5")
        facts["peak_days"] = [{"date": str(d), "vs_median_day": _r(float(s) / float(med_day), 1) if med_day else None} for d, s in peaks]

        # what the data cannot say
        inv = _t(tenant_id, "inventory_level_snapshot")
        facts["has_inventory_snapshot"] = bool(inv)
        facts["has_sessions"] = bool(_t(tenant_id, "sessions_daily"))
    finally:
        con.close()
    return facts
