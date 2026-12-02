"""First-order customer metrics — the numbers Ask's composer kept hand-writing as custom
formulas (B9, 7-Oct-2026; Claude outputs/planner-variance/readout.md §2: the composer's
reject loop fell back to a registry metric that measures something else).

    spend_per_customer_60d        net sales per customer in the first 60 days after the
                                  first order, by first-order discount code (J5) — the
                                  no-code customers are a row of their own, the baseline
    repeat_rate_by_first_product  of the customers whose FIRST order held a product, the %
                                  who placed a second order, by product title (J3)
    repeat_order_unit_share       of a product's units, the % sold in customers' REPEAT
                                  (2nd+) orders, by product title — which products sell
                                  mostly to first-time vs repeat buyers (J13)

One computation over Munim's own facts in both modes: customer_facts (one row per
identified customer: first order, its code, orders_count, days_observed), order_facts
(one row per order: order_seq, is_first_order) and sales_line × dim_sku's current
product title. A customer is an IDENTIFIED customer; "first" is first in the order
history this data holds (customer_facts' left-censoring). Windows are calendar days,
anchored on sales_line's latest day, never the wall clock.

Minimum bases are part of the definition, not a judgement left to the answer: a group
under the base is left out of the rows (and counted in `groups_below_min_base`), so a
3-of-6 product can never be crowned (PilotStore J3 batch 4). A caller lowers or raises a
base with a filter `{"column": "min_customers" | "min_units", "op": "gte", "value": N}`.
"""
from __future__ import annotations

import engine
from date_window import resolve_window
from metrics import coverage as _coverage
from metrics.errors import MetricNotComputable, MetricUnsupported, guard_dims, guard_filters

UNBLOCKER = "Customer ids on orders (the brand's order export with customer ids), and Munim's derived build (customer_facts)"
NO_CODE = "(no code)"
NOT_RECORDED = "(code not recorded)"
UNKNOWN_PRODUCT = "(unknown product)"
SPEND_WINDOW_DAYS = 60
SPEND_MIN_CUSTOMERS = 10          # a code needs 10 customers to be ranked (J5 truth's base)
FIRST_PRODUCT_MIN_CUSTOMERS = 30  # a product needs 30 first-order customers (J3 asks for 30)
UNIT_SHARE_MIN_UNITS = 100        # a product needs 100 units in the window (J13 truth's base)

SPEND_DIMS = {"first_order_discount_code", "first_order_has_discount_code", "first_order_utm_source",
              "first_order_utm_medium", "first_order_category", "first_order_store_id"}


# ── shared helpers ────────────────────────────────────────────────────────────
def _rel(table: str) -> str:
    try:
        return engine.relation(table)
    except Exception as e:  # noqa: BLE001 — a missing derived table is a data gap, said as one
        raise MetricNotComputable(f"this data has no {table} ({e})", UNBLOCKER)


def _bounds() -> "tuple[str, str]":
    sl = engine.parquet_source("sales_line")
    if sl is None:
        raise MetricNotComputable("this data has no sales_line", UNBLOCKER)
    row = engine.run_sql(f"SELECT CAST(min(CAST(date AS DATE)) AS VARCHAR) lo, "
                         f"CAST(max(CAST(date AS DATE)) AS VARCHAR) hi FROM read_parquet({sl})").iloc[0]
    return row["lo"], row["hi"]


def _window(date_range) -> "tuple[str, str]":
    """(start, end) inclusive ISO days — the dateRange, else the whole history — reported back."""
    lo, hi = _bounds()
    asked = resolve_window(hi, date_range) if date_range else None
    start, end = (asked[0] or lo, asked[1] or hi) if asked else (lo, hi)
    _coverage.report({"start": start, "end": end})
    return start, end


def _min_base(filters, column: str, default: int) -> int:
    for f in filters or []:
        if f.get("column") == column:
            if f.get("op", "gte") not in ("gte", "eq") or not isinstance(f.get("value"), (int, float)):
                raise MetricUnsupported(f"{column} takes op 'gte' with a number")
            return max(1, int(f["value"]))
    return default


def _eq_in(filters, columns: "set[str]", alias: str, metric: str) -> "tuple[str, list]":
    """eq / in / contains filters on the named columns, as SQL on `alias`."""
    clauses, params = [], []
    for f in filters or []:
        col = f.get("column")
        if col not in columns:
            continue
        op, val = f.get("op", "eq"), f.get("value")
        if op == "eq":
            clauses.append(f"lower(CAST({alias}.{col} AS VARCHAR)) = lower(?)")
            params.append(str(val))
        elif op == "in" and isinstance(val, list) and val:
            clauses.append(f"lower(CAST({alias}.{col} AS VARCHAR)) IN ({', '.join('lower(?)' for _ in val)})")
            params.extend(str(v) for v in val)
        elif op == "contains" and isinstance(val, str) and val.strip():
            clauses.append(f"lower(CAST({alias}.{col} AS VARCHAR)) LIKE '%' || lower(?) || '%'")
            params.append(val.strip())
        elif op == "is_null":
            clauses.append(f"{alias}.{col} IS NULL")
        elif op == "is_not_null":
            clauses.append(f"{alias}.{col} IS NOT NULL")
        else:
            raise MetricUnsupported(f"{metric} filters {col} with eq, in, contains, is_null or is_not_null")
    return "".join(f" AND {c}" for c in clauses), params


def _num(v, nd: int = 2):
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if f != f:  # NaN
        return None
    return round(f, nd)


def _f0(v) -> float:
    """A SQL sum as a float: NULL / NaN (an empty FILTER) is 0."""
    n = _num(v, 6)
    return 0.0 if n is None else n


def _int(v):
    n = _num(v, 0)
    return None if n is None else int(n)


def _product_sku() -> str:
    sku = engine.parquet_source("dim_sku")
    if sku is None:
        raise MetricNotComputable("this data has no dim_sku", UNBLOCKER)
    return (f"(SELECT CAST(sku_id AS VARCHAR) AS sku_id, any_value(CAST(product_title AS VARCHAR)) AS product_title, "
            f"any_value(CAST(coalesce(category_std, category) AS VARCHAR)) AS category "
            f"FROM read_parquet({sku}) WHERE is_current GROUP BY 1)")


# ── J5: 60-day spend per customer by first-order code ─────────────────────────
def spend_per_customer_60d(dimension=None, filters=None, date_range=None):
    """Net sales (ex tax, before returns) per customer over the first order and every order
    within 60 calendar days of it, by a first-order fact (default: the discount code).

    One row per group: customers, value (₹ per customer over ALL of the group's customers),
    customers_full_60d / value_full_60d (only customers watched the whole 60 days — the
    like-for-like figure when a group is young), avg_first_order_net, second_order_60d
    (customers with a 2nd order inside the 60 days) and total_net_60d. Grouped by code, the
    customers whose first order had NO code are a row of their own, `is_baseline: true`,
    kept whatever its size: a "best code" answer compares against it. Groups under the
    minimum base (10 customers; filter min_customers) are left out and counted."""
    metric = "spend_per_customer_60d"
    dims = guard_dims(dimension, SPEND_DIMS, metric) or ["first_order_discount_code"]
    if len(dims) > 1:
        raise MetricUnsupported(f"{metric} groups by one first-order fact at a time")
    dim = dims[0]
    guard_filters(filters, SPEND_DIMS | {"min_customers"}, metric)
    base = _min_base(filters, "min_customers", SPEND_MIN_CUSTOMERS)
    cf, of = _rel("customer_facts"), _rel("order_facts")
    start, end = _window(date_range)
    where_f, params_f = _eq_in(filters, SPEND_DIMS, "c", metric)
    if dim in ("first_order_discount_code", "first_order_has_discount_code"):
        recorded = engine.run_sql(f"SELECT count(first_order_has_discount_code) AS n FROM {cf}").iloc[0]["n"]
        if not recorded:
            raise MetricNotComputable("this data records no discount codes on orders",
                                      "Discount codes on orders (a Shopify export)")
    if dim == "first_order_discount_code":
        grp = (f"CASE WHEN c.first_order_discount_code IS NOT NULL THEN CAST(c.first_order_discount_code AS VARCHAR) "
               f"WHEN c.first_order_has_discount_code = 0 THEN '{NO_CODE}' ELSE '{NOT_RECORDED}' END")
    else:
        grp = f"CAST(c.{dim} AS VARCHAR)"
    df = engine.run_sql(
        f"""
        WITH c AS (
            SELECT * FROM {cf} c
            WHERE CAST(c.first_purchase_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE){where_f}
        ),
        s AS (
            SELECT c.customer_id, sum(o.net_sales_inr) AS net60, count(*) AS orders60
            FROM c JOIN {of} o ON o.customer_id = c.customer_id
             AND CAST(o.order_date AS DATE) <= CAST(c.first_purchase_date AS DATE) + INTERVAL {SPEND_WINDOW_DAYS} DAY
            GROUP BY 1
        )
        SELECT {grp} AS grp,
               count(*) AS customers,
               avg(s.net60) AS value,
               sum(s.net60) AS total_net_60d,
               count(*) FILTER (WHERE c.days_observed >= {SPEND_WINDOW_DAYS}) AS customers_full_60d,
               avg(s.net60) FILTER (WHERE c.days_observed >= {SPEND_WINDOW_DAYS}) AS value_full_60d,
               avg(c.first_order_net_sales_inr) AS avg_first_order_net,
               count(*) FILTER (WHERE s.orders60 >= 2) AS second_order_60d
        FROM c JOIN s USING (customer_id)
        GROUP BY 1
        """,
        [start, end, *params_f],
    )
    rows, small = [], 0
    for r in df.to_dict("records"):
        label = r["grp"]
        is_base = dim == "first_order_discount_code" and label == NO_CODE
        if int(r["customers"]) < base and not is_base:
            small += 1
            continue
        rows.append({
            dim: label if label is not None else NOT_RECORDED,
            "customers": int(r["customers"]),
            "value": _num(r["value"]),
            "customers_full_60d": int(r["customers_full_60d"]),
            "value_full_60d": _num(r["value_full_60d"]),
            "avg_first_order_net": _num(r["avg_first_order_net"]),
            "second_order_60d": int(r["second_order_60d"]),
            "total_net_60d": _num(r["total_net_60d"]),
            "is_baseline": is_base,
        })
    rows.sort(key=lambda x: (-(x["value"] or 0), str(x[dim])))
    for x in rows:
        x["groups_below_min_base"] = small
        x["min_customers"] = base
    return rows


# ── J3: repeat rate by first-order product ────────────────────────────────────
def repeat_rate_by_first_product(dimension=None, filters=None, date_range=None):
    """Of the customers whose FIRST order held the product (a customer counts once for each
    distinct product title in their first order), the % who ever placed a second order —
    by product title. One row per product with at least the base (30 first-order customers;
    filter min_customers): customers, repeat_customers, value (%), plus customers_full_60d /
    repeat_60d / repeat_rate_60d (second order within 60 days, among customers watched 60
    days) and store_repeat_rate (all customers acquired in the window: the baseline).
    dateRange selects customers by their first order's day (acquired in the window)."""
    metric = "repeat_rate_by_first_product"
    guard_dims(dimension, {"product_title"}, metric)
    guard_filters(filters, {"product_title", "category", "min_customers"}, metric)
    base = _min_base(filters, "min_customers", FIRST_PRODUCT_MIN_CUSTOMERS)
    cf, of = _rel("customer_facts"), _rel("order_facts")
    sl = engine.parquet_source("sales_line")
    start, end = _window(date_range)
    where_p, params_p = _eq_in(filters, {"product_title", "category"}, "fp", metric)
    df = engine.run_sql(
        f"""
        WITH c AS (
            SELECT * FROM {cf}
            WHERE CAST(first_purchase_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
        ),
        fp AS (
            SELECT DISTINCT o.customer_id, coalesce(k.product_title, '{UNKNOWN_PRODUCT}') AS product_title,
                   k.category
            FROM read_parquet({sl}) l
            JOIN {of} o ON o.order_id = CAST(l.txn_id AS VARCHAR) AND o.is_first_order = 1
            LEFT JOIN {_product_sku()} k ON k.sku_id = CAST(l.sku_id AS VARCHAR)
        ),
        fpt AS (SELECT DISTINCT customer_id, product_title FROM fp WHERE true{where_p})
        SELECT fpt.product_title,
               count(*) AS customers,
               count(*) FILTER (WHERE c.orders_count >= 2) AS repeat_customers,
               count(c.repeat_within_60d) AS customers_full_60d,
               sum(c.repeat_within_60d) AS repeat_60d
        FROM fpt JOIN c USING (customer_id)
        GROUP BY 1
        """,
        [start, end, *params_p],
    )
    store = engine.run_sql(
        f"SELECT count(*) AS n, count(*) FILTER (WHERE orders_count >= 2) AS r FROM {cf} "
        f"WHERE CAST(first_purchase_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)", [start, end]).iloc[0]
    store_rate = _num(100.0 * store["r"] / store["n"]) if store["n"] else None
    rows, small = [], 0
    for r in df.to_dict("records"):
        n = int(r["customers"])
        if n < base:
            small += 1
            continue
        full = int(_f0(r["customers_full_60d"]))
        rows.append({
            "product_title": r["product_title"],
            "customers": n,
            "repeat_customers": int(r["repeat_customers"]),
            "value": _num(100.0 * r["repeat_customers"] / n),
            "customers_full_60d": full,
            "repeat_60d": int(_f0(r["repeat_60d"])),
            "repeat_rate_60d": _num(100.0 * _f0(r["repeat_60d"]) / full) if full else None,
            "store_repeat_rate": store_rate,
        })
    rows.sort(key=lambda x: (-(x["value"] or 0), -x["customers"], x["product_title"]))
    for x in rows:
        x["products_below_min_base"] = small
        x["min_customers"] = base
    return rows


# ── J13: share of a product's units sold in repeat orders ─────────────────────
def repeat_order_unit_share(dimension=None, filters=None, date_range=None):
    """Of a product's units sold in the window, the % that went into customers' REPEAT
    (2nd or later) orders — by product title (or category). Low = sells mostly to
    first-time buyers, high = to repeat buyers. One row per product with at least the base
    (100 units; filter min_units): units, repeat_order_units, first_order_units, guest_units
    (orders with no customer id: nobody's nth order), value (%), first_order_unit_pct,
    store_value (the store-wide share in the window: the baseline) and leans
    ('repeat' above the store share, 'first-time' at or below it). Ranked most repeat-heavy
    first; the most first-time-heavy products are the end of the list."""
    metric = "repeat_order_unit_share"
    dims = guard_dims(dimension, {"product_title", "category"}, metric) or ["product_title"]
    if len(dims) > 1:
        raise MetricUnsupported(f"{metric} groups by product_title or category, one at a time")
    dim = dims[0]
    guard_filters(filters, {"product_title", "category", "min_units"}, metric)
    base = _min_base(filters, "min_units", UNIT_SHARE_MIN_UNITS)
    of = _rel("order_facts")
    sl = engine.parquet_source("sales_line")
    start, end = _window(date_range)
    where_p, params_p = _eq_in(filters, {"product_title", "category"}, "x", metric)
    lines = f"""
        WITH x AS (
            SELECT coalesce(k.product_title, '{UNKNOWN_PRODUCT}') AS product_title,
                   coalesce(k.category, '(uncategorised)') AS category,
                   l.qty, o.order_seq
            FROM read_parquet({sl}) l
            JOIN {of} o ON o.order_id = CAST(l.txn_id AS VARCHAR)
            LEFT JOIN {_product_sku()} k ON k.sku_id = CAST(l.sku_id AS VARCHAR)
            WHERE CAST(l.date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
        )"""
    df = engine.run_sql(
        f"""{lines}
        SELECT {dim} AS grp, sum(qty) AS units,
               sum(qty) FILTER (WHERE order_seq >= 2) AS repeat_units,
               sum(qty) FILTER (WHERE order_seq = 1) AS first_units,
               sum(qty) FILTER (WHERE order_seq IS NULL) AS guest_units
        FROM x WHERE true{where_p} GROUP BY 1""",
        [start, end, *params_p],
    )
    tot = engine.run_sql(
        f"{lines} SELECT sum(qty) AS u, sum(qty) FILTER (WHERE order_seq >= 2) AS r FROM x", [start, end]).iloc[0]
    store = _num(100.0 * _f0(tot["r"]) / _f0(tot["u"])) if _f0(tot["u"]) else None
    rows, small = [], 0
    for r in df.to_dict("records"):
        units = _f0(r["units"])
        if units < base:
            small += 1
            continue
        rep, first = _f0(r["repeat_units"]), _f0(r["first_units"])
        val = _num(100.0 * rep / units)
        rows.append({
            dim: r["grp"],
            "units": _int(units),
            "repeat_order_units": _int(rep),
            "first_order_units": _int(first),
            "guest_units": _int(_f0(r["guest_units"])),
            "value": val,
            "first_order_unit_pct": _num(100.0 * first / units),
            "store_value": store,
            "leans": "repeat" if store is not None and val is not None and val > store else "first-time",
        })
    rows.sort(key=lambda x: (-(x["value"] or 0), -(x["units"] or 0), str(x[dim])))
    for x in rows:
        x["products_below_min_units"] = small
        x["min_units"] = base
    return rows
