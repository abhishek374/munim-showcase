"""Basket metrics — what sits in the same order as an ANCHOR category.

    attach_rate              share of orders that contain the anchor category
    category_co_occurrence   for orders containing the anchor, how many also
                             contain each OTHER category
    aov_with_category        average order value (and units) of orders with
                             the anchor vs orders without it
    aov_basket_mix           orders holding the anchor: the anchor ALONE vs the
                             anchor with a named partner (category or product)

One computation over `sales_line` (an order = a bill, txn_id) × `dim_sku`'s
current category, the same category every other Munim table reports. Both
modes: the legacy POS universe's bills (stores and web) and a Shopify brand's
orders. `order_lines.attach_rate` used to be not_computable because its table
(sales_category_day) has no bill id; this is the "registered metric on
sales_line" its unblocker named.

The anchor is a `category` filter (`{"column": "category", "op": "eq",
"value": "DIY kit"}`), matched case- and space-insensitively. attach_rate
alone has a legacy default anchor, "Greeting Cards" — the metric's legacy
display name is "Greeting Card Attach Rate". Window: the dateRange, else the
whole history; anchored on sales_line's latest day, never the wall clock.
"""
from __future__ import annotations

import brand as _brand
import engine
from date_window import resolve_window

from metrics import coverage as _coverage
from metrics.errors import MetricUnsupported, guard_dims, guard_filters

LEGACY_ATTACH_ANCHOR = "Greeting Cards"
UNCATEGORISED = "(uncategorised)"  # = v3.UNCATEGORISED, the label sales_category_day uses


def _anchor_and_stores(filters, metric: str, default: "str | None"):
    guard_filters(filters, {"category", "store_id"}, metric)
    anchor, stores = None, None
    for f in filters or []:
        op, val = f.get("op", "eq"), f.get("value")
        if f["column"] == "category":
            if op != "eq" or not isinstance(val, str) or not val.strip():
                raise MetricUnsupported(f"{metric}: the category filter must be op 'eq' with one category name")
            anchor = val
        elif f["column"] == "store_id":
            if op == "eq":
                stores = [str(val)]
            elif op == "in" and isinstance(val, list):
                stores = [str(v) for v in val]
            else:
                raise MetricUnsupported(f"{metric}: store_id filters take op 'eq' or 'in'")
    if anchor is None:
        anchor = default
    if anchor is None:
        raise MetricUnsupported(
            f"{metric} needs the anchor category as a filter: "
            f"{{\"column\": \"category\", \"op\": \"eq\", \"value\": \"<category>\"}}")
    return anchor, stores


def _sources():
    sl, sku = engine.parquet_source("sales_line"), engine.parquet_source("dim_sku")
    if sl is None or sku is None:
        raise MetricUnsupported("basket metrics need sales_line and dim_sku")
    return sl, sku


def _window(sl: str, date_range):
    row = engine.run_sql(
        f"SELECT CAST(min(CAST(date AS DATE)) AS VARCHAR) lo, CAST(max(CAST(date AS DATE)) AS VARCHAR) hi "
        f"FROM read_parquet({sl})").iloc[0]
    lo, hi = row["lo"], row["hi"]
    start, end = resolve_window(hi, date_range) or (None, None)
    return start or lo, end or hi


def _lines_cte(sl: str, sku: str, stores) -> str:
    """`l` (one row per order line with its category) and `o` (one row per
    order: store, net, units, whether it holds the anchor). Bindings, in
    order: UNCATEGORISED, start, end, *stores, anchor."""
    store_sql = f" AND CAST(l.store_id AS VARCHAR) IN ({', '.join('?' for _ in stores)})" if stores else ""
    sql = f"""
        WITH sku AS (
            SELECT CAST(sku_id AS VARCHAR) AS sku_id, any_value(category) AS category
            FROM read_parquet({sku}) WHERE is_current GROUP BY 1
        ),
        l AS (
            SELECT CAST(l.txn_id AS VARCHAR) AS order_id, CAST(l.store_id AS VARCHAR) AS store_id,
                   coalesce(k.category, ?) AS category, l.qty, l.net_sales_inr
            FROM read_parquet({sl}) l LEFT JOIN sku k ON k.sku_id = CAST(l.sku_id AS VARCHAR)
            WHERE CAST(l.date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE){store_sql}
        ),
        a AS (SELECT lower(trim(CAST(? AS VARCHAR))) AS anchor),
        o AS (
            SELECT order_id, any_value(store_id) AS store_id,
                   sum(net_sales_inr) AS net, sum(qty) AS units,
                   bool_or(lower(trim(category)) = (SELECT anchor FROM a)) AS has_anchor
            FROM l GROUP BY order_id
        )"""
    return sql


def _bind(start, end, stores, anchor) -> list:
    return [UNCATEGORISED, start, end, *(stores or []), anchor]


def _check_anchor_known(sku: str, anchor: str, metric: str) -> str:
    """The anchor's own spelling in dim_sku, or a refusal naming the real ones —
    a misspelt category must not read as "0% of orders"."""
    cats = engine.run_sql(
        f"SELECT DISTINCT CAST(category AS VARCHAR) AS c FROM read_parquet({sku}) WHERE is_current AND category IS NOT NULL"
    )["c"].tolist()
    hit = [c for c in cats if c.strip().lower() == anchor.strip().lower()]
    if not hit:
        shown = ", ".join(sorted(cats)[:40])
        raise MetricUnsupported(f"{metric}: unknown category {anchor!r} (categories: {shown})")
    return hit[0]


def attach_rate(dimension=None, filters=None, date_range=None):
    """Orders containing the anchor category ÷ all orders × 100, in the window.
    One row per store_id when grouped; else one row (a list of one). Each row: orders,
    orders_with_category, value (the %)."""
    metric = "attach_rate"
    dims = guard_dims(dimension, {"store_id"}, metric)
    default = LEGACY_ATTACH_ANCHOR if _brand.current() is None else None
    anchor, stores = _anchor_and_stores(filters, metric, default)
    sl, sku = _sources()
    anchor = _check_anchor_known(sku, anchor, metric)
    start, end = _window(sl, date_range)
    cte = _lines_cte(sl, sku, stores)
    group = "store_id" if dims else "NULL"
    df = engine.run_sql(
        f"""{cte}
        SELECT {group} AS grp, count(*) AS orders, count(*) FILTER (WHERE has_anchor) AS orders_with
        FROM o GROUP BY 1 ORDER BY 1""",
        _bind(start, end, stores, anchor),
    )
    _coverage.report({"start": start, "end": end})
    rows = []
    for r in df.itertuples():
        orders, with_ = int(r.orders), int(r.orders_with)
        row = {"category": anchor, "orders": orders, "orders_with_category": with_,
               "value": round(100.0 * with_ / orders, 2) if orders else None}
        if dims:
            row = {"store_id": r.grp, **row}
        rows.append(row)
    return rows


def category_co_occurrence(dimension=None, filters=None, date_range=None):
    """For the orders that contain the anchor category: per OTHER category,
    how many of those orders also contain it (orders_with_both) and as a share
    of the anchor's orders (share_of_anchor_orders_pct). Ranked by
    orders_with_both. `value` = orders_with_both."""
    metric = "category_co_occurrence"
    guard_dims(dimension, {"category"}, metric)
    anchor, stores = _anchor_and_stores(filters, metric, None)
    sl, sku = _sources()
    anchor = _check_anchor_known(sku, anchor, metric)
    start, end = _window(sl, date_range)
    cte = _lines_cte(sl, sku, stores)
    df = engine.run_sql(
        f"""{cte},
        ao AS (SELECT order_id FROM o WHERE has_anchor)
        SELECT l.category, count(DISTINCT l.order_id) AS orders_with_both
        FROM l JOIN ao USING (order_id)
        WHERE lower(trim(l.category)) <> (SELECT anchor FROM a)
        GROUP BY 1 ORDER BY 2 DESC, 1""",
        _bind(start, end, stores, anchor),
    )
    _coverage.report({"start": start, "end": end})
    total = engine.run_sql(
        f"{cte} SELECT count(*) FILTER (WHERE has_anchor) AS n, count(*) FILTER (WHERE has_anchor AND order_id IN "
        f"(SELECT order_id FROM l WHERE lower(trim(category)) <> (SELECT anchor FROM a))) AS mixed FROM o",
        _bind(start, end, stores, anchor),
    ).iloc[0]
    anchor_orders, mixed = int(total["n"]), int(total["mixed"])
    return [{
        "anchor_category": anchor, "category": r.category,
        "orders_with_both": int(r.orders_with_both), "anchor_orders": anchor_orders,
        "anchor_orders_with_another_category": mixed,
        "share_of_anchor_orders_pct": round(100.0 * int(r.orders_with_both) / anchor_orders, 2) if anchor_orders else None,
        "value": int(r.orders_with_both),
    } for r in df.itertuples()]


def aov_with_category(dimension=None, filters=None, date_range=None):
    """Two rows — orders WITH the anchor category and orders WITHOUT it: orders,
    avg_order_net_sales (₹ net per order), avg_units. The first row also
    carries difference_inr / difference_pct (with − without, ÷ without) and
    the same gap unsigned (gap_inr / gap_pct) with with_category_orders_are.
    `value` = avg_order_net_sales."""
    metric = "aov_with_category"
    guard_dims(dimension, set(), metric)
    anchor, stores = _anchor_and_stores(filters, metric, None)
    sl, sku = _sources()
    anchor = _check_anchor_known(sku, anchor, metric)
    start, end = _window(sl, date_range)
    cte = _lines_cte(sl, sku, stores)
    df = engine.run_sql(
        f"""{cte}
        SELECT has_anchor, count(*) AS orders, avg(net) AS aov, avg(units) AS units
        FROM o GROUP BY 1""",
        _bind(start, end, stores, anchor),
    )
    _coverage.report({"start": start, "end": end})
    by = {bool(r.has_anchor): r for r in df.itertuples()}
    rows = []
    for flag, label in ((True, f"with {anchor}"), (False, f"without {anchor}")):
        r = by.get(flag)
        rows.append({
            "group": label, "category": anchor, "has_category": flag,
            "orders": int(r.orders) if r is not None else 0,
            "avg_order_net_sales": round(float(r.aov), 2) if r is not None else None,
            "avg_units": round(float(r.units), 2) if r is not None else None,
            "value": round(float(r.aov), 2) if r is not None else None,
            "difference_inr": None, "difference_pct": None,
            "gap_inr": None, "gap_pct": None, "with_category_orders_are": None,
        })
    w, wo = rows[0]["avg_order_net_sales"], rows[1]["avg_order_net_sales"]
    if w is not None and wo:
        d = round(w - wo, 2)
        rows[0]["difference_inr"] = d
        rows[0]["difference_pct"] = round(100.0 * (w - wo) / wo, 2)
        # the same gap unsigned, with its direction in words: an answer says
        # "₹129 smaller", and that figure must trace (2-Oct g09: the validator
        # dropped "₹129.34" because only -129.34 was gathered)
        rows[0]["gap_inr"] = abs(d)
        rows[0]["gap_pct"] = abs(rows[0]["difference_pct"])
        rows[0]["with_category_orders_are"] = "larger" if d > 0 else "smaller" if d < 0 else "the same"
    return rows


# ── basket mix: X only vs X + Y (B9, 7-Oct-2026, PilotStore J9) ─────────────────
# "Socks-only orders vs socks + DIY kit": the anchor alone in the order against the anchor
# with a named partner. aov_with_category compares WITH vs WITHOUT the anchor, which answers
# a different question (J9 A and B both quoted socks vs non-socks, +₹171, for a +₹355 truth).
_MIX_COLUMNS = {"category", "product_title", "with_category", "with_product_title", "store_id"}


def _side(filters, cat_col: str, title_col: str, metric: str, role: str) -> "tuple[str, str] | None":
    """(kind, value) for the anchor or the partner: a category or a product title (eq)."""
    hit = None
    for f in filters or []:
        if f["column"] in (cat_col, title_col):
            if f.get("op", "eq") != "eq" or not isinstance(f.get("value"), str) or not f["value"].strip():
                raise MetricUnsupported(f"{metric}: the {role} filter {f['column']} must be op 'eq' with one name")
            if hit is not None:
                raise MetricUnsupported(f"{metric}: name ONE {role} (a category or a product title)")
            hit = ("category" if f["column"] == cat_col else "product_title", f["value"])
    return hit


def _check_title_known(sku: str, title: str, metric: str) -> str:
    hit = engine.run_sql(
        f"SELECT DISTINCT CAST(product_title AS VARCHAR) AS t FROM read_parquet({sku}) "
        f"WHERE is_current AND lower(trim(CAST(product_title AS VARCHAR))) = lower(trim(CAST(? AS VARCHAR)))", [title])["t"].tolist()
    if not hit:
        raise MetricUnsupported(f"{metric}: unknown product title {title!r} (search the product_title values first)")
    return hit[0]


def aov_basket_mix(dimension=None, filters=None, date_range=None):
    """Orders that hold the ANCHOR (category or product_title filter, required) split by
    what else they hold: 'X only' (every line is the anchor), 'X + Y' (the anchor and the
    PARTNER — with_category or with_product_title filter — possibly with more), 'X + other,
    no Y', and 'X + anything else' (every mixed order). With no partner, the rows are 'X only'
    and 'X + anything else'. Each row: group, orders, avg_order_net_sales (₹ net per order,
    ex tax), avg_units, value (= avg_order_net_sales), and against 'X only': difference_inr /
    difference_pct (signed) and gap_inr / gap_pct with mix_orders_are ('larger' / 'smaller')."""
    metric = "aov_basket_mix"
    guard_dims(dimension, set(), metric)
    guard_filters(filters, _MIX_COLUMNS, metric)
    anchor = _side(filters, "category", "product_title", metric, "anchor")
    if anchor is None:
        raise MetricUnsupported(
            f"needs the anchor as a filter: {{\"column\": \"category\", \"op\": \"eq\", \"value\": \"<category>\"}} "
            f"or product_title; the partner is with_category / with_product_title")
    partner = _side(filters, "with_category", "with_product_title", metric, "partner")
    stores = None
    for f in filters or []:
        if f["column"] == "store_id":
            op, val = f.get("op", "eq"), f.get("value")
            stores = [str(val)] if op == "eq" else [str(v) for v in val] if op == "in" and isinstance(val, list) else None
            if stores is None:
                raise MetricUnsupported(f"{metric}: store_id filters take op 'eq' or 'in'")
    sl, sku = _sources()

    def known(side):
        kind, val = side
        return (kind, _check_anchor_known(sku, val, metric) if kind == "category" else _check_title_known(sku, val, metric))

    anchor = known(anchor)
    partner = known(partner) if partner else None
    start, end = _window(sl, date_range)
    store_sql = f" AND CAST(l.store_id AS VARCHAR) IN ({', '.join('?' for _ in stores)})" if stores else ""
    a_col, p_col = anchor[0], (partner[0] if partner else anchor[0])
    df = engine.run_sql(
        f"""
        WITH sku AS (
            SELECT CAST(sku_id AS VARCHAR) AS sku_id, any_value(category) AS category,
                   any_value(CAST(product_title AS VARCHAR)) AS product_title
            FROM read_parquet({sku}) WHERE is_current GROUP BY 1
        ),
        l AS (
            SELECT CAST(l.txn_id AS VARCHAR) AS order_id, l.qty, l.net_sales_inr,
                   lower(trim(coalesce(k.category, ?))) AS category,
                   lower(trim(coalesce(k.product_title, ''))) AS product_title
            FROM read_parquet({sl}) l LEFT JOIN sku k ON k.sku_id = CAST(l.sku_id AS VARCHAR)
            WHERE CAST(l.date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE){store_sql}
        ),
        o AS (
            SELECT order_id, sum(net_sales_inr) AS net, sum(qty) AS units,
                   bool_or({a_col} = lower(trim(CAST(? AS VARCHAR)))) AS has_x,
                   bool_or({a_col} <> lower(trim(CAST(? AS VARCHAR)))) AS has_other,
                   bool_or({p_col} = lower(trim(CAST(? AS VARCHAR)))) AS has_y
            FROM l GROUP BY 1
        )
        SELECT CASE WHEN NOT has_other THEN 'only' WHEN has_y THEN 'with_y' ELSE 'other' END AS grp,
               count(*) AS orders, sum(net) AS net, sum(units) AS units
        FROM o WHERE has_x GROUP BY 1
        """,
        [UNCATEGORISED, start, end, *(stores or []), anchor[1], anchor[1], partner[1] if partner else ""],
    )
    _coverage.report({"start": start, "end": end})
    g = {r["grp"]: r for r in df.to_dict("records")}

    def agg(keys):
        orders = sum(int(g[k]["orders"]) for k in keys if k in g)
        net = sum(float(g[k]["net"]) for k in keys if k in g)
        units = sum(float(g[k]["units"]) for k in keys if k in g)
        return orders, (net / orders if orders else None), (units / orders if orders else None)

    x = anchor[1]
    groups = [(f"{x} only", ("only",))]
    if partner:
        groups += [(f"{x} + {partner[1]}", ("with_y",)), (f"{x} + other, no {partner[1]}", ("other",))]
    groups += [(f"{x} + anything else", ("with_y", "other"))]
    rows = []
    for label, keys in groups:
        orders, aov, units = agg(keys)
        rows.append({
            "group": label, "anchor": x, "partner": partner[1] if partner else None,
            "orders": orders,
            "avg_order_net_sales": round(aov, 2) if aov is not None else None,
            "avg_units": round(units, 2) if units is not None else None,
            "value": round(aov, 2) if aov is not None else None,
            "difference_inr": None, "difference_pct": None, "gap_inr": None, "gap_pct": None, "mix_orders_are": None,
        })
    base = rows[0]["avg_order_net_sales"]
    for r in rows[1:]:
        if r["avg_order_net_sales"] is None or not base:
            continue
        d = round(r["avg_order_net_sales"] - base, 2)
        r["difference_inr"], r["difference_pct"] = d, round(100.0 * d / base, 2)
        r["gap_inr"], r["gap_pct"] = abs(d), abs(r["difference_pct"])
        r["mix_orders_are"] = "larger" if d > 0 else "smaller" if d < 0 else "the same"
    return rows
