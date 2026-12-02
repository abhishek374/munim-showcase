"""Shopify-comparable sales, order, customer, return and discount metrics — brand mode.

A Shopify brand exported by d2c (4-Oct-2026) carries two order-grain tables on
top of the line facts:

    fact_order           one row per counted order (the orders fact_order_line
                         holds): its lines' gross / discount / net (ex tax, so
                         they tie out to fact_order_line), the order's shipping
                         charges (after shipping discounts, ex tax) and tax, its
                         Shopify sales channel (sourceName, mapped), payment
                         method (cod / prepaid), customer and free-shipping flag
    fact_order_discount  one row per discount application on those orders: type,
                         kind (percentage / fixed_amount / free_shipping / manual /
                         automatic), code, amount (as Shopify, and ex tax)

and fact_returns gains `refund_tax_inr` (the tax refunded with each line).

Definitions follow Shopify's where Shopify has one (the differences are stated
on each metric's description in the semantic layer, semantic-layer/
shopify-metrics.ts):

    Total sales breakdown (Shopify "Total sales breakdown" / Finance summary)
        gross sales - discounts - returns = (Shopify's net sales)
        + shipping charges + taxes = total sales
      Each component is dated as Shopify dates it: sales, discounts, shipping
      and tax on the ORDER date; returns and the tax refunded with them on the
      REFUND date. `net_sales` here is MUNIM's net sales (gross - discounts,
      before returns), the figure every Munim board shows; the founder's rule
      (4-Oct-2026) is no "net sales after returns" metric — returns sit beside
      net sales as their own column. Total sales does subtract returns, because
      that is Shopify's definition of total sales.
    Returning customer rate (Shopify Overview): customers with an order in the
      period who had ordered before ÷ customers with an order in the period.
    Product return rate (Shopify "returned quantity rate"): returned units ÷
      units sold, by product.
    ABC grade (Shopify "ABC analysis"): virtual_dims/product.py.

STILL SETTLING. Days on or after capabilities.json `freshness.settling_from`
(d2c's orders settling window, 15 days by default, `services/data/settling.py`)
may still change: a late refund, a cancellation or an edit re-lands an order.
Every function here reports the window it used with `settlingFrom` and
`settling` (metrics/coverage.py, echoed as meta.window), and every dated row
carries `settling: true|false`. For the order-cohort return rate the meaning is
stronger: an order placed inside the window has had less time to be returned,
so its rate is still MATURING and will rise. No freshness block (legacy, an
older export) means no flag, never a guess.

Nothing here runs in legacy mode: the legacy semantic layer never names these
functions and the legacy universe has no fact_order. Called there, each one is
NOT_COMPUTABLE naming the export it needs.
"""
from __future__ import annotations

import pandas as _pd

import brand as _brand
import engine
from date_window import resolve_window
from metrics import coverage as _coverage
from metrics.errors import MetricNotComputable, MetricUnsupported, guard_dims, guard_filters
from virtual_dims.dates import week_ending_sql
from virtual_dims.product import ABC_GRADES, abc_grades

ORDERS = "fact_order"
DISCOUNTS = "fact_order_discount"
RETURNS = "fact_returns"
LINES = "fact_order_line"
UNBLOCKER = ("A Shopify store exported by d2c with order-grain tables (fact_order, fact_order_discount; "
             "d2c exporter of 4-Oct-2026 or later)")
CUSTOMER_UNBLOCKER = "Customer ids on orders (Shopify protected customer data, level 1)"

# Shopify's Total sales breakdown, in its waterfall order.
COMPONENTS = ("gross_sales", "discounts", "returns", "net_sales", "shipping_charges", "taxes", "total_sales")
DATE_DIMS = ("date", "week", "month")
ORDER_DIMS = ("sales_channel", "payment_method")
ABC_DEFAULT_WINDOW = {"lastNDays": 28}   # Shopify's ABC analysis reads the last 28 days


# ── shared helpers ────────────────────────────────────────────────────────────
def _src(table: str, unblocker: str = UNBLOCKER) -> str:
    src = engine.parquet_source(table)
    if src is None:
        raise MetricNotComputable(f"this data has no {table}", unblocker)
    return src


def _columns(table: str) -> set[str]:
    return set(engine.run_sql(f"DESCRIBE SELECT * FROM read_parquet({_src(table)})")["column_name"])


def _latest(table: str = ORDERS, col: str = "order_date") -> "tuple[str, str]":
    row = engine.run_sql(f"SELECT CAST(min(CAST({col} AS DATE)) AS VARCHAR) lo, "
                         f"CAST(max(CAST({col} AS DATE)) AS VARCHAR) hi FROM read_parquet({_src(table)})").iloc[0]
    if not isinstance(row["hi"], str):
        raise MetricNotComputable(f"{table} has no rows", UNBLOCKER)
    return row["lo"], row["hi"]


def settling_from() -> "str | None":
    """The first day that may still change (capabilities.json freshness.settling_from), or None."""
    fresh = _brand.freshness()
    sf = (fresh.raw or {}).get("settling_from") if fresh else None
    return str(sf)[:10] if sf else None


def _window(date_range, default=None, anchor: "tuple[str, str] | None" = None) -> "tuple[str, str]":
    """(start, end) inclusive ISO days, anchored on the latest order day; the whole history
    when no window is named. Reported back with the settling marker."""
    lo, hi = anchor or _latest()
    dr = date_range or default
    asked = resolve_window(hi, dr) if dr else None
    start, end = (asked[0] or lo, asked[1] or hi) if asked else (lo, hi)
    meta: dict = {"start": start, "end": end}
    sf = settling_from()
    if sf:
        meta.update({"settlingFrom": sf, "settling": end >= sf})
    _coverage.report(meta)
    return start, end


def _norm(dimension) -> "list[str] | None":
    """The table's own day column names the `date` dimension too (fact_order.order_date)."""
    if dimension is None:
        return None
    return ["date" if d == "order_date" else d for d in dimension]


def _dim_expr(dim: str, day: str, alias: str = "f") -> str:
    if dim == "date":
        return f"CAST(CAST({day} AS DATE) AS VARCHAR)"
    if dim == "week":
        return week_ending_sql(day)
    if dim == "month":
        return f"strftime(CAST({day} AS DATE), '%Y-%m')"
    return f"CAST({alias}.{dim} AS VARCHAR)"


def _settling_flag(row: dict, dims: "list[str]", end: str, sf: "str | None") -> "bool | None":
    """Whether a row's days reach into the settling window: by its own date bucket when the
    rows are dated, else by the window's end."""
    if not sf:
        return None
    if "date" in dims:
        return row["date"] >= sf
    if "week" in dims:
        return row["week"] >= sf          # the week ENDS on that Saturday
    if "month" in dims:
        return row["month"] >= sf[:7]
    return end >= sf


def _rows(df, dims: "list[str]") -> "list[dict]":
    """DataFrame -> plain JSON-ready dicts (numpy scalars unwrapped, NaN -> None)."""
    out = []
    for rec in df.to_dict("records"):
        row = {}
        for k, v in rec.items():
            if hasattr(v, "item") and not isinstance(v, (str, bytes)):
                v = v.item()
            if v is _pd.NA or v is _pd.NaT or (isinstance(v, float) and v != v):
                v = None
            row[k] = v
        out.append(row)
    return out


def _brand_flag(name: str) -> "bool | None":
    b = _brand.current()
    if b is None or not b.capabilities_path.exists():
        return None
    import json
    try:
        v = json.loads(b.capabilities_path.read_text(encoding="utf-8")).get("flags", {}).get(name)
    except (OSError, ValueError):
        return None
    return v if isinstance(v, bool) else None


def _order_filters(filters, metric: str) -> "tuple[str, list]":
    """`eq` / `in` filters on the order dimensions, as SQL on alias f."""
    guard_filters(filters, set(ORDER_DIMS), metric)
    clauses, params = [], []
    for f in filters or []:
        col, op, val = f["column"], f.get("op", "eq"), f.get("value")
        if op == "eq":
            clauses.append(f"CAST(f.{col} AS VARCHAR) = ?")
            params.append(str(val))
        elif op == "in" and isinstance(val, list) and val:
            clauses.append(f"CAST(f.{col} AS VARCHAR) IN ({', '.join('?' * len(val))})")
            params.extend(str(v) for v in val)
        else:
            raise MetricUnsupported(f"{metric} filters {col} with eq or in only")
    return "".join(f" AND {c}" for c in clauses), params


# ── the Total sales breakdown ────────────────────────────────────────────────
def _breakdown(dims: "list[str]", filters, date_range, metric: str) -> "tuple[list[dict], str]":
    """One row per dims key with every component, plus orders and settling."""
    start, end = _window(date_range)
    where_f, params_f = _order_filters(filters, metric)
    tax_col = "refund_tax_inr" if "refund_tax_inr" in _columns(RETURNS) else "0"
    keys = dims or ["_all"]
    s_keys = ", ".join(f"{_dim_expr(d, 'f.order_date')} AS k{i}" if d != "_all" else f"1 AS k{i}"
                       for i, d in enumerate(keys))
    r_keys = ", ".join(f"{_dim_expr(d, 'r.return_date')} AS k{i}" if d != "_all" else f"1 AS k{i}"
                       for i, d in enumerate(keys))
    on = " AND ".join(f"s.k{i} IS NOT DISTINCT FROM r.k{i}" for i in range(len(keys)))
    sel = ", ".join(f"coalesce(s.k{i}, r.k{i}) AS \"{d}\"" for i, d in enumerate(keys))
    df = engine.run_sql(f"""
        WITH s AS (
            SELECT {s_keys}, count(*) AS orders,
                   sum(f.gross_sales_inr) AS gross, sum(f.discount_inr) AS disc, sum(f.net_sales_inr) AS net,
                   sum(f.shipping_inr) AS ship, sum(f.tax_inr) AS tax
            FROM read_parquet({_src(ORDERS)}) f
            WHERE CAST(f.order_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE){where_f}
            GROUP BY ALL),
        r AS (
            SELECT {r_keys}, sum(r.refund_value_inr) AS ret, sum({tax_col}) AS ret_tax
            FROM read_parquet({_src(RETURNS)}) r JOIN read_parquet({_src(ORDERS)}) f USING (order_id)
            WHERE CAST(r.return_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE){where_f}
            GROUP BY ALL)
        SELECT {sel},
               CAST(coalesce(s.orders, 0) AS BIGINT) AS orders,
               coalesce(s.gross, 0) AS gross_sales, coalesce(s.disc, 0) AS discounts,
               coalesce(r.ret, 0) AS returns, coalesce(s.net, 0) AS net_sales,
               coalesce(s.ship, 0) AS shipping_charges,
               coalesce(s.tax, 0) - coalesce(r.ret_tax, 0) AS taxes,
               coalesce(s.gross, 0) - coalesce(s.disc, 0) - coalesce(r.ret, 0) + coalesce(s.ship, 0)
                 + coalesce(s.tax, 0) - coalesce(r.ret_tax, 0) AS total_sales
        FROM s FULL JOIN r ON {on}
        ORDER BY {', '.join(str(i + 1) for i in range(len(keys)))}
    """, [start, end, *params_f, start, end, *params_f])
    rows = _rows(df, dims)
    sf = settling_from()
    for row in rows:
        row.pop("_all", None)
        for c in COMPONENTS:
            row[c] = round(float(row[c]), 2)
        flag = _settling_flag(row, dims, end, sf)
        if flag is not None:
            row["settling"] = flag
    return rows, end


def _component(component: str, dimension, filters, date_range):
    metric = component
    dims = guard_dims(_norm(dimension), set(DATE_DIMS) | set(ORDER_DIMS), metric)
    rows, _ = _breakdown(dims, filters, date_range, metric)
    if not dims:
        return rows[0][component] if rows else 0.0
    out = []
    for row in rows:
        r = {d: row[d] for d in dims}
        r["value"] = row[component]
        if "settling" in row:
            r["settling"] = row["settling"]
        out.append(r)
    return out


def gross_sales(dimension=None, filters=None, date_range=None):
    return _component("gross_sales", dimension, filters, date_range)


def discounts(dimension=None, filters=None, date_range=None):
    return _component("discounts", dimension, filters, date_range)


def returns(dimension=None, filters=None, date_range=None):
    return _component("returns", dimension, filters, date_range)


def net_sales(dimension=None, filters=None, date_range=None):
    return _component("net_sales", dimension, filters, date_range)


def shipping_charges(dimension=None, filters=None, date_range=None):
    return _component("shipping_charges", dimension, filters, date_range)


def taxes(dimension=None, filters=None, date_range=None):
    return _component("taxes", dimension, filters, date_range)


def total_sales(dimension=None, filters=None, date_range=None):
    return _component("total_sales", dimension, filters, date_range)


def sales_breakdown(dimension=None, filters=None, date_range=None):
    """Shopify's Total sales breakdown as rows: one per component, in waterfall order
    (`component`, `value`), per dims key when a dimension is asked."""
    metric = "sales_breakdown"
    dims = [d for d in guard_dims(_norm(dimension), {"component", *DATE_DIMS, *ORDER_DIMS}, metric) if d != "component"]
    rows, _ = _breakdown(dims, filters, date_range, metric)
    out = []
    for row in rows:
        for c in COMPONENTS:
            r = {d: row[d] for d in dims}
            r.update({"component": c, "value": row[c]})
            if "settling" in row:
                r["settling"] = row["settling"]
            out.append(r)
    return out


# ── orders by payment method / sales channel ─────────────────────────────────
def order_share(dimension=None, filters=None, date_range=None):
    """Each payment method's (or sales channel's) share of the window's orders, %; rows carry
    orders, net_sales, net_sales_share_pct and aov. Needs payment_method or sales_channel as a
    dimension (alone, or with date / week / month: the share within each period)."""
    metric = "order_share"
    dims = guard_dims(_norm(dimension), set(DATE_DIMS) | set(ORDER_DIMS), metric)
    split = [d for d in dims if d in ORDER_DIMS]
    if len(split) != 1:
        raise MetricUnsupported(f"{metric} needs exactly one of payment_method or sales_channel as a dimension")
    guard_filters(filters, set(), metric)
    start, end = _window(date_range)
    period = [d for d in dims if d in DATE_DIMS]
    sel = ", ".join(f"{_dim_expr(d, 'f.order_date')} AS \"{d}\"" for d in dims)
    part = ", ".join(f'"{d}"' for d in period)
    over = f"PARTITION BY {part}" if period else ""
    df = engine.run_sql(f"""
        WITH g AS (
            SELECT {sel}, count(*) AS orders, sum(f.net_sales_inr) AS net_sales
            FROM read_parquet({_src(ORDERS)}) f
            WHERE CAST(f.order_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
            GROUP BY ALL)
        SELECT *, 100.0 * orders / sum(orders) OVER ({over}) AS value,
               100.0 * net_sales / NULLIF(sum(net_sales) OVER ({over}), 0) AS net_sales_share_pct,
               net_sales / NULLIF(orders, 0) AS aov
        FROM g ORDER BY {', '.join(f'"{d}"' for d in period + split)}
    """, [start, end])
    rows, sf = _rows(df, dims), settling_from()
    for r in rows:
        r["orders"] = int(r["orders"])
        r["net_sales"] = round(float(r["net_sales"] or 0), 2)
        r["aov"] = None if r["aov"] is None else round(float(r["aov"]), 2)
        flag = _settling_flag(r, dims, end, sf)
        if flag is not None:
            r["settling"] = flag
    return rows


def order_return_rate(dimension=None, filters=None, date_range=None):
    """Of the orders PLACED in the window, the share with at least one refunded line so far
    (any refund date up to the latest day), %. An order cohort, so a window that reaches into
    the settling days is still maturing (rows flag `settling`). Rows carry orders,
    returned_orders and returned_value_inr."""
    metric = "order_return_rate"
    dims = guard_dims(_norm(dimension), set(DATE_DIMS) | set(ORDER_DIMS), metric)
    start, end = _window(date_range)
    where_f, params_f = _order_filters(filters, metric)
    sel = ", ".join(f"{_dim_expr(d, 'f.order_date')} AS \"{d}\"" for d in dims)
    df = engine.run_sql(f"""
        WITH r AS (SELECT order_id, sum(refund_value_inr) AS value
                   FROM read_parquet({_src(RETURNS)}) GROUP BY 1)
        SELECT {sel + ',' if sel else ''} count(*) AS orders, count(r.order_id) AS returned_orders,
               coalesce(sum(r.value), 0) AS returned_value_inr,
               100.0 * count(r.order_id) / NULLIF(count(*), 0) AS value
        FROM read_parquet({_src(ORDERS)}) f LEFT JOIN r USING (order_id)
        WHERE CAST(f.order_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE){where_f}
        {('GROUP BY ALL ORDER BY ' + ', '.join(str(i + 1) for i in range(len(dims)))) if dims else ''}
    """, [start, end, *params_f])
    rows, sf = _rows(df, dims), settling_from()
    if not dims:
        return rows[0]["value"] if rows else None
    for r in rows:
        r["orders"], r["returned_orders"] = int(r["orders"]), int(r["returned_orders"])
        r["returned_value_inr"] = round(float(r["returned_value_inr"]), 2)
        flag = _settling_flag(r, dims, end, sf)
        if flag is not None:
            r["settling"] = flag
    return rows


# ── returning customers (Shopify's period definition) ────────────────────────
def _customers(dims: "list[str]", filters, date_range, metric: str) -> "list[dict]":
    if _brand_flag("has_customer_ids") is False:
        raise MetricNotComputable(f"{metric} needs customer ids on orders", CUSTOMER_UNBLOCKER)
    start, end = _window(date_range)
    where_f, params_f = _order_filters(filters, metric)
    keys = dims or ["_all"]
    sel = ", ".join(f"{_dim_expr(d, 'f.order_date')} AS \"{d}\"" if d != "_all" else '1 AS "_all"' for d in keys)
    df = engine.run_sql(f"""
        WITH f AS (
            SELECT *, row_number() OVER (PARTITION BY customer_id ORDER BY order_created_at, order_id) AS seq
            FROM read_parquet({_src(ORDERS)}) WHERE customer_id IS NOT NULL)
        SELECT {sel},
               count(DISTINCT f.customer_id) AS customers,
               count(DISTINCT f.customer_id) FILTER (WHERE f.seq > 1) AS returning_customers,
               count(DISTINCT f.customer_id) FILTER (WHERE f.seq = 1) AS first_time_customers
        FROM f
        WHERE CAST(f.order_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE){where_f}
        GROUP BY ALL ORDER BY {', '.join(str(i + 1) for i in range(len(keys)))}
    """, [start, end, *params_f])
    rows, sf = _rows(df, dims), settling_from()
    if not rows and not dims:
        rows = [{"customers": 0, "returning_customers": 0, "first_time_customers": 0}]
    lo = _latest()[0]
    for r in rows:
        r.pop("_all", None)
        for k in ("customers", "returning_customers", "first_time_customers"):
            r[k] = int(r[k])
        r["returning_customer_rate"] = (round(100.0 * r["returning_customers"] / r["customers"], 2)
                                        if r["customers"] else None)
        r["history_from"] = lo
        flag = _settling_flag(r, dims, end, sf)
        if flag is not None:
            r["settling"] = flag
    return rows


def _customer_metric(field: str, metric: str, dimension, filters, date_range):
    dims = guard_dims(_norm(dimension), set(DATE_DIMS) | set(ORDER_DIMS), metric)
    rows = _customers(dims, filters, date_range, metric)
    if not dims:
        return rows[0][field]
    for r in rows:
        r["value"] = r[field]
    return rows


def returning_customer_rate(dimension=None, filters=None, date_range=None):
    return _customer_metric("returning_customer_rate", "returning_customer_rate", dimension, filters, date_range)


def returning_customers(dimension=None, filters=None, date_range=None):
    return _customer_metric("returning_customers", "returning_customers", dimension, filters, date_range)


def first_time_customers(dimension=None, filters=None, date_range=None):
    return _customer_metric("first_time_customers", "first_time_customers", dimension, filters, date_range)


# ── product return rate (units) ──────────────────────────────────────────────
_PRODUCT_DIMS = ("product_id", "sku_id", "category")


def _product_key(dim: "str | None") -> str:
    if dim == "product_id":
        return "coalesce(k.product_id, x.sku_id)"
    if dim == "category":
        return "coalesce(k.category, 'Uncategorised')"
    return "x.sku_id"


def product_unit_return_rate(dimension=None, filters=None, date_range=None):
    """Returned units ÷ units sold × 100, by product (Shopify's returned quantity rate).
    Units sold are dated by the order, returned units by the refund — each on its own date,
    as Shopify's reports do. Rows carry units_sold, returned_units, returned_value_inr,
    top_reasons and reasons_recorded_pct; ranked by returned units."""
    metric = "product_unit_return_rate"
    dims = guard_dims(_norm(dimension), set(_PRODUCT_DIMS), metric)
    guard_filters(filters, set(), metric)
    if len(dims) > 1:
        raise MetricUnsupported(f"{metric} groups by one of {', '.join(_PRODUCT_DIMS)} at a time")
    start, end = _window(date_range)
    dim = dims[0] if dims else None
    key = _product_key(dim)
    sku = _src("dim_sku")
    has_title = "product_title" in set(engine.run_sql(f"DESCRIBE SELECT * FROM read_parquet({sku})")["column_name"])
    df = engine.run_sql(f"""
        WITH k AS (SELECT sku_id, any_value(CAST(product_id AS VARCHAR)) AS product_id,
                          any_value(category) AS category,
                          any_value({'product_title' if has_title else 'sku_name'}) AS product_title
                   FROM read_parquet({sku}) GROUP BY 1),
        sold AS (SELECT {key} AS g, sum(x.ordered_quantity) AS units, sum(x.net_sales_inr) AS net
                 FROM read_parquet({_src(LINES)}) x LEFT JOIN k USING (sku_id)
                 WHERE CAST(x.order_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE) GROUP BY 1),
        ret AS (SELECT {key} AS g, x.reason_code, (x.reason_detail IS NOT NULL) AS recorded,
                       x.qty, x.refund_value_inr
                FROM read_parquet({_src(RETURNS)}) x LEFT JOIN k USING (sku_id)
                WHERE CAST(x.return_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)),
        rg AS (SELECT g, sum(qty) AS units, sum(refund_value_inr) AS value,
                      100.0 * sum(qty) FILTER (WHERE recorded) / NULLIF(sum(qty), 0) AS recorded_pct
               FROM ret GROUP BY 1),
        reasons AS (SELECT g, string_agg(reason_code || ' (' || units || ')', ', ' ORDER BY units DESC, reason_code)
                              AS top_reasons
                    FROM (SELECT g, reason_code, sum(qty) AS units,
                                 row_number() OVER (PARTITION BY g ORDER BY sum(qty) DESC, reason_code) AS rn
                          FROM ret GROUP BY 1, 2) WHERE rn <= 3 GROUP BY 1)
        SELECT coalesce(s.g, r.g) AS g,
               CAST(coalesce(s.units, 0) AS BIGINT) AS units_sold,
               CAST(coalesce(r.units, 0) AS BIGINT) AS returned_units,
               coalesce(r.value, 0) AS returned_value_inr,
               100.0 * coalesce(r.units, 0) / NULLIF(s.units, 0) AS value,
               rs.top_reasons, r.recorded_pct AS reasons_recorded_pct
        FROM sold s FULL JOIN rg r ON s.g IS NOT DISTINCT FROM r.g LEFT JOIN reasons rs ON rs.g IS NOT DISTINCT FROM coalesce(s.g, r.g)
    """, [start, end, start, end])
    if not dim:
        units, back = float(df["units_sold"].sum()), float(df["returned_units"].sum())
        return 100.0 * back / units if units else None
    titles = {}
    if dim == "product_id":
        t = engine.run_sql(f"SELECT CAST(product_id AS VARCHAR) AS p, any_value({'product_title' if has_title else 'sku_name'}) AS t "
                           f"FROM read_parquet({sku}) GROUP BY 1")
        titles = dict(zip(t["p"], t["t"]))
    rows = []
    for r in _rows(df, []):
        row = {dim: r["g"], "value": r["value"], "units_sold": int(r["units_sold"]),
               "returned_units": int(r["returned_units"]), "returned_value_inr": round(float(r["returned_value_inr"]), 2),
               "top_reasons": r["top_reasons"], "reasons_recorded_pct": r["reasons_recorded_pct"]}
        if dim == "product_id":
            row["product_title"] = titles.get(r["g"])
        rows.append(row)
    rows = [r for r in rows if r["returned_units"] > 0 or r["units_sold"] > 0]
    rows.sort(key=lambda r: (-r["returned_units"], -(r["value"] or 0), str(r[dim])))
    return rows


# ── ABC grade ────────────────────────────────────────────────────────────────
_ABC_DIMS = ("sku_id", "product_id", "abc_grade")


def _abc(dimension, filters, date_range, metric: str) -> "tuple[list[str], list[dict]]":
    dims = guard_dims(_norm(dimension), set(_ABC_DIMS), metric)
    guard_filters(filters, set(), metric)
    if not dims:
        raise MetricUnsupported(f"{metric} needs a dimension: sku_id (Shopify's variant grade), product_id or abc_grade")
    start, end = _window(date_range, ABC_DEFAULT_WINDOW, anchor=_latest("sales_sku_day", "date"))
    grain = "product_id" if "product_id" in dims else "sku_id"
    sku = _src("dim_sku")
    key = "coalesce(CAST(k.product_id AS VARCHAR), s.sku_id)" if grain == "product_id" else "s.sku_id"
    df = engine.run_sql(f"""
        WITH k AS (SELECT sku_id, any_value(product_id) AS product_id FROM read_parquet({sku}) GROUP BY 1)
        SELECT {key} AS key, sum(s.net_sales_inr) AS net
        FROM read_parquet({_src('sales_sku_day')}) s LEFT JOIN k USING (sku_id)
        WHERE CAST(s.date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE) GROUP BY 1
    """, [start, end])
    graded = abc_grades(list(zip(df["key"], df["net"])))
    return dims, [{grain: g["key"], "rank": g["rank"], "net_sales": round(g["net_sales"], 2),
                   "share_pct": g["share_pct"], "cumulative_pct": g["cumulative_pct"],
                   "abc_grade": g["abc_grade"]} for g in graded]


def _abc_by_grade(rows: "list[dict]") -> "list[dict]":
    total = sum(r["net_sales"] for r in rows) or 0.0
    out = []
    for grade in ABC_GRADES:
        mine = [r for r in rows if r["abc_grade"] == grade]
        net = sum(r["net_sales"] for r in mine)
        out.append({"abc_grade": grade, "items": len(mine), "net_sales": round(net, 2),
                    "share_pct": 100.0 * net / total if total else None})
    return out


def abc_net_sales(dimension=None, filters=None, date_range=None):
    """Net sales of each graded variant (or product) with its ABC grade, rank and shares —
    or, by abc_grade, each grade's net sales and item count. Default window: the last 28 days."""
    dims, rows = _abc(dimension, filters, date_range, "abc_net_sales")
    if dims == ["abc_grade"]:
        return [{**r, "value": r["net_sales"]} for r in _abc_by_grade(rows)]
    return [{**r, "value": r["net_sales"]} for r in rows]


def abc_sku_count(dimension=None, filters=None, date_range=None):
    """How many variants (or products, with product_id) fall in each ABC grade."""
    dims, rows = _abc(dimension, filters, date_range, "abc_sku_count")
    if "abc_grade" not in dims:
        raise MetricUnsupported("abc_sku_count groups by abc_grade (add product_id to grade products)")
    return [{**r, "value": r["items"]} for r in _abc_by_grade(rows)]


# ── cost coverage ────────────────────────────────────────────────────────────
def _cost(field: str, metric: str, dimension, filters, date_range):
    """Net sales on lines whose variant has a unit cost recorded (Shopify's "Net sales with
    cost recorded"), without one, and the share with one, %. Gift-card lines are left out
    (Shopify reports gift cards outside net sales; d2c's cost-coverage gate does the same)."""
    dims = guard_dims(_norm(dimension), set(DATE_DIMS), metric)
    guard_filters(filters, set(), metric)
    start, end = _window(date_range, anchor=_latest(LINES, "order_date"))
    gift = "AND NOT coalesce(x.is_gift_card, false)" if "is_gift_card" in _columns(LINES) else ""
    keys = dims or ["_all"]
    sel = ", ".join(f"{_dim_expr(d, 'x.order_date')} AS \"{d}\"" if d != "_all" else '1 AS "_all"' for d in keys)
    df = engine.run_sql(f"""
        SELECT {sel},
               coalesce(sum(x.net_sales_inr) FILTER (WHERE x.cogs_inr IS NOT NULL), 0) AS with_cost,
               coalesce(sum(x.net_sales_inr) FILTER (WHERE x.cogs_inr IS NULL), 0) AS without_cost
        FROM read_parquet({_src(LINES)}) x
        WHERE CAST(x.order_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE) {gift}
        GROUP BY ALL ORDER BY 1
    """, [start, end])
    rows = _rows(df, dims) or [{"_all": 1, "with_cost": 0.0, "without_cost": 0.0}]
    sf = settling_from()
    for r in rows:
        r.pop("_all", None)
        total = r["with_cost"] + r["without_cost"]
        r["with_cost"], r["without_cost"] = round(r["with_cost"], 2), round(r["without_cost"], 2)
        r["cost_coverage"] = round(100.0 * r["with_cost"] / total, 2) if total else None
        r["value"] = r[field]
        flag = _settling_flag(r, dims, end, sf) if dims else None
        if flag is not None:
            r["settling"] = flag
    return rows if dims else rows[0]["value"]


def cost_coverage(dimension=None, filters=None, date_range=None):
    return _cost("cost_coverage", "cost_coverage", dimension, filters, date_range)


def net_sales_with_cost(dimension=None, filters=None, date_range=None):
    return _cost("with_cost", "net_sales_with_cost", dimension, filters, date_range)


def net_sales_without_cost(dimension=None, filters=None, date_range=None):
    return _cost("without_cost", "net_sales_without_cost", dimension, filters, date_range)


# ── discount codes ───────────────────────────────────────────────────────────
def new_discount_codes(dimension=None, filters=None, date_range=None):
    """Discount codes used for the FIRST time (in the synced order history) on each day of the
    window — the fraud watch's "codes added" read from orders. Codes compare case-insensitively
    (Shopify's codes are). Scalar = codes first used inside the window; rows carry the codes.
    A code first used before the history began reads as new on its first day in the history
    (history_from says when that is)."""
    metric = "new_discount_codes"
    dims = guard_dims(_norm(dimension), set(DATE_DIMS), metric)
    guard_filters(filters, set(), metric)
    start, end = _window(date_range, anchor=_latest(ORDERS))
    lo = _latest(ORDERS)[0]
    keys = dims or ["_all"]
    sel = ", ".join(f"{_dim_expr(d, 'first_day')} AS \"{d}\"" if d != "_all" else '1 AS "_all"' for d in keys)
    df = engine.run_sql(f"""
        WITH first AS (SELECT code_key, min(CAST(order_date AS DATE)) AS first_day
                       FROM read_parquet({_src(DISCOUNTS)}) WHERE code_key IS NOT NULL GROUP BY 1)
        SELECT {sel}, count(*) AS value, string_agg(code_key, ', ' ORDER BY code_key) AS codes
        FROM first WHERE first_day BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
        GROUP BY ALL ORDER BY 1
    """, [start, end])
    rows, sf = _rows(df, dims), settling_from()
    if not dims:
        return float(rows[0]["value"]) if rows else 0.0
    for r in rows:
        r["value"] = int(r["value"])
        r["history_from"] = lo
        flag = _settling_flag(r, dims, end, sf)
        if flag is not None:
            r["settling"] = flag
    return rows
