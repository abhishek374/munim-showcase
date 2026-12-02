"""Canonical Shopify tables -> Munim's v3 base tables, as DuckDB SQL.

Munim's data service reads a folder of Parquet files (`DATA_V3_DIR`) whose names, columns
and types are fixed by Munim's readers (`artifacts/data-service/v3.py`, `semantic/*.sql`,
`product.py`, `metrics/*.py`). This module writes the BASE tables of that folder for one
tenant. The `agg_*` tables and `dim_customer.first_purchase_date` are NOT built here: Munim's
own `scripts/build_derived.py` builds them from these files (export.py runs it), so each
aggregate keeps one definition.

Rules (docs/architecture/munim-export.md):
- Reads only `canonical/tenant=<t>/` through `tenancy.canonical_path`, and filters
  `tenant_id = <t>` again.
- Net sales is d2c's per-line `order_lines.net_sales`, never recomputed. Orders count with
  the registry's ORDER_FILTER (not test, not cancelled), so Munim's daily net sales for `web`
  equals `metric_registry.run("net_sales")` by day.
- Gross ex-tax = net + discount ex-tax, so gross - discount = net holds on every line.
- Money columns (`*_inr`, prices, costs) are DOUBLE where Munim's synthetic files carry
  BIGINT rupees: paise survive into Munim, and every Munim reader casts or sums them.
- Unit cost is NULL (never 0) when the merchant has not entered it.
- One store, `web`. Shopify locations are stocking locations (`store_type = 'stocking'`),
  not physical selling stores.
"""
from __future__ import annotations

import csv
import os
from datetime import date, datetime, timedelta
from pathlib import Path

import duckdb
import duck

from metrics.sales import ORDER_FILTER
from models.munim.display_names import display_names
from models.munim.families import families
from tenancy import canonical_path, check_tenant, sql_path

DATA = Path(__file__).resolve().parent / "data"
# A customer whose first purchase is this recent is 'new' in occasion_breadth_segment.
NEW_CUSTOMER_DAYS = 90
STORE_ID = "web"
# dim_date (with its occasion columns) runs past the last sale for Munim's forecasts, which
# are Munim's (forecast_engine.py / forecast_monthly.py, written by its build_derived.py),
# not the export's: the daily forecast's FORECAST_DAYS (30 since Munim forecast v3, was 28),
# and the monthly forecast to the end of the 12th month after the current one. dim_date runs
# to the end of the CALENDAR_MONTHS-th month after the first unsold day (at least 13 months),
# but never past what data/dim_occasion.csv covers (see occasion_calendar_end), so Munim
# never reads an uncovered day as "no festival"; it averages those days itself.
FORECAST_DAYS = 30
CALENDAR_MONTHS = 13
# Munim forecast v3 compatibility (feat/forecast-v3 6d83cbbd): forecast_monthly.long_calendar
# raises "the long calendar's columns differ from the engine's" when dim_date beyond the daily
# forecast's days holds an occasion code that the sales history plus FORECAST_DAYS never shows
# (it builds one column set per code over each range). Until Munim drops those columns there,
# dim_date stops the day before the first such day, so a brand with a short history still gets
# its forecast (Munim averages the months past dim_date) and a brand with a year of history gets
# the full 13 months. Set False once Munim's long calendar keeps only the engine's columns.
CAP_AT_UNSEEN_OCCASION = True
# A code's next instance can start up to ~30 days less than a year after its last window
# start (lunar dates move 11-19 days a year); the CSV covers a day only while every code's
# next window cannot have begun yet.
_NEXT_INSTANCE_MIN_DAYS = 335

# Columns this module reads from optional canonical tables. A table the tenant does not have
# (a stream not synced or not granted) is an empty view with these columns, never a guess.
_OPTIONAL = {
    "refunds": "refund_id VARCHAR, order_cancelled_at TIMESTAMPTZ, is_test BOOLEAN",
    "refund_lines": ("refund_line_id VARCHAR, refund_id VARCHAR, order_id VARCHAR, line_id VARCHAR, refund_date DATE, "
                     "is_test BOOLEAN, quantity INTEGER, restock_type VARCHAR, net_sales_refunded DECIMAL(18,2), "
                     "tax DECIMAL(18,2)"),
    # order-grain money Munim's Total sales breakdown reads (fact_order, fact_order_discount)
    "shipping_lines": ("order_id VARCHAR, shipping_index BIGINT, is_test BOOLEAN, is_removed BOOLEAN, "
                       "taxes_included BOOLEAN, original_price DECIMAL(18,2), discount DECIMAL(18,2), "
                       "discounted_price DECIMAL(18,2), tax DECIMAL(18,2)"),
    "order_discounts": ("order_id VARCHAR, order_date DATE, discount_index INTEGER, discount_type VARCHAR, "
                        "code VARCHAR, title VARCHAR, allocation_method VARCHAR, target_type VARCHAR, "
                        "target_selection VARCHAR, value_type VARCHAR, value DECIMAL(18,4), "
                        "allocated_amount DECIMAL(18,2), allocated_to_lines DECIMAL(18,2), "
                        "allocated_to_shipping DECIMAL(18,2)"),
    "return_lines": "order_id VARCHAR, line_id VARCHAR, is_test BOOLEAN, reason VARCHAR, return_date DATE",
    "products": ("product_id VARCHAR, published_at TIMESTAMPTZ, product_title VARCHAR, product_type VARCHAR, tags VARCHAR[], "
                 "image_url VARCHAR"),
    "variants": ("variant_id VARCHAR, product_id VARCHAR, product_title VARCHAR, handle VARCHAR, product_type VARCHAR, "
                 "vendor VARCHAR, tags VARCHAR[], product_status VARCHAR, sku VARCHAR, variant_title VARCHAR, "
                 "price DECIMAL(18,2), compare_at_price DECIMAL(18,2), inventory_item_id VARCHAR, unit_cost DECIMAL(18,2), "
                 "created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ, image_url VARCHAR"),
    "locations": ("location_id VARCHAR, name VARCHAR, is_active BOOLEAN, city VARCHAR, province VARCHAR, "
                  "created_at TIMESTAMPTZ"),
    "inventory_level_snapshot": ("snapshot_date DATE, inventory_item_id VARCHAR, tracked BOOLEAN, location_id VARCHAR, "
                                 "on_hand INTEGER"),
    "customers": "customer_id VARCHAR, created_date DATE",
    "sessions_hourly": ("day DATE, hour INTEGER, hour_start_local TIMESTAMP, sessions BIGINT, "
                        "sessions_with_cart_additions BIGINT, sessions_that_reached_checkout BIGINT, "
                        "sessions_that_completed_checkout BIGINT"),
    # the day-grain session streams (ShopifyQL keeps day totals for the whole history, unlike hours)
    "sessions_daily": "day DATE, sessions BIGINT, sessions_with_cart_additions BIGINT, sessions_that_reached_checkout BIGINT, sessions_that_completed_checkout BIGINT, online_store_visitors BIGINT",
    "sessions_channel_daily": "day DATE, referrer_source VARCHAR, device_type VARCHAR, sessions BIGINT, sessions_with_cart_additions BIGINT, sessions_that_reached_checkout BIGINT, sessions_that_completed_checkout BIGINT",
    "sessions_landing_daily": "day DATE, landing_page_path VARCHAR, sessions BIGINT, sessions_with_cart_additions BIGINT, sessions_that_reached_checkout BIGINT, sessions_that_completed_checkout BIGINT",
    # 7-Oct-2026: the steps sessions took, the search funnel, page speed, distinct visitors
    "sessions_flags_daily": ("day DATE, viewed_product BOOLEAN, viewed_collection BOOLEAN, searched BOOLEAN, "
                             "added_to_cart BOOLEAN, started_checkout BOOLEAN, completed_checkout BOOLEAN, sessions BIGINT"),
    "search_funnel_daily": ("day DATE, sessions_with_searches BIGINT, search_sessions_with_clicks BIGINT, "
                            "search_sessions_with_cart_additions BIGINT, search_sessions_that_completed_checkout BIGINT"),
    "web_vitals_daily": ("day DATE, device_type VARCHAR, page_loads BIGINT, lcp_p50_ms DOUBLE, lcp_p75_ms DOUBLE, "
                         "lcp_p90_ms DOUBLE, inp_p50_ms DOUBLE, inp_p75_ms DOUBLE, inp_p90_ms DOUBLE"),
    "visitors_windows": "window_end DATE, window_days INTEGER, online_store_visitors BIGINT",
}


def _q(s: str) -> str:
    return "'" + str(s).replace("'", "''") + "'"


def open_tenant(tenant_id: str) -> tuple[duckdb.DuckDBPyConnection, set[str]]:
    """A DuckDB connection with one view per canonical table of THIS tenant (`c_<table>`),
    filtered on tenant_id. Returns the set of tables that exist on disk."""
    check_tenant(tenant_id)
    con = duck.connect()
    con.execute("SET preserve_insertion_order = true")
    present: set[str] = set()
    for table in ("orders", "order_lines", *_OPTIONAL):
        path = canonical_path(tenant_id, table)
        if path.exists():
            present.add(table)
            src = f"read_parquet('{sql_path(path)}', hive_partitioning = false)"
            # a column added to canonical after this file was written (e.g. image_url before
            # the next products sync) reads as NULL instead of failing the export
            have = {d[0] for d in con.execute(f"SELECT * FROM {src} LIMIT 0").description}
            extra = "".join(f", NULL::{c.split(' ', 1)[1]} AS {c.split(' ', 1)[0]}"
                            for c in _split_cols(_OPTIONAL.get(table, "")) if c.split(' ', 1)[0] not in have)
            con.execute(f"CREATE VIEW c_{table} AS SELECT *{extra} FROM {src} WHERE tenant_id = {_q(tenant_id)}")
        elif table in _OPTIONAL:
            cols = ", ".join(f"NULL::{c.split(' ', 1)[1]} AS {c.split(' ', 1)[0]}"
                             for c in _split_cols(_OPTIONAL[table]))
            con.execute(f"CREATE VIEW c_{table} AS SELECT {cols} WHERE false")
    return con, present


def _split_cols(spec: str) -> list[str]:
    """'a VARCHAR, b DECIMAL(18,2)' -> ['a VARCHAR', 'b DECIMAL(18,2)'] (commas inside () kept)."""
    out, depth, cur = [], 0, ""
    for ch in spec:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        if ch == "," and depth == 0:
            out.append(cur.strip())
            cur = ""
        else:
            cur += ch
    if cur.strip():
        out.append(cur.strip())
    return out


def _write(con, sql: str, path: Path) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp")
    con.execute(f"COPY ({sql}) TO '{sql_path(tmp)}' (FORMAT parquet)")
    os.replace(tmp, path)
    return con.execute(f"SELECT count(*) FROM read_parquet('{sql_path(path)}')").fetchone()[0]


class Splice:
    """An incremental build (export.py): rows dated on or after `since` are rebuilt, older
    rows are copied from the previous export's file in `prev_dir`.

    Only the DAY-GRAIN tables in INCREMENTAL_TABLES are spliced; `sales_line` is
    partitioned by month, so a month before `since` keeps its previous partition file
    (export.py links it in) and only months from `since` on are written. Every other table
    is small next to these (dimensions, cohorts, customers, returns, calendars) and is
    rebuilt whole; export.py keeps the previous file when the new bytes are the same."""

    def __init__(self, since: str, prev_dir: Path):
        self.since = since
        self.prev_dir = prev_dir

    @property
    def since_month(self) -> str:
        return self.since[:7]


# Day-grain tables an incremental export splices: table -> the expression of its row date.
# A row's content depends only on lines of that day (plus the catalogue's unit cost and
# launch date, which export.py fingerprints), so rows before `since` are unchanged.
INCREMENTAL_TABLES = {
    "fact_order_line": "order_date",
    "sales_sku_day": "date",
    "native_sales_hourly": "CAST(period_start AS DATE)",
    "inventory_snapshot": "snapshot_date",
}


def _write_spliced(con, table: str, new_sql: str, path: Path, splice: "Splice | None") -> int:
    """_write for an INCREMENTAL_TABLES table. `new_sql` must already select only rows dated
    on or after splice.since (its `{since}` filter) and be ORDER BY'd like the full build,
    whose first sort key is the row date: the previous rows (file order) then the new rows
    (query order) is the full build's order."""
    if splice is None:
        return _write(con, new_sql, path)
    prev = splice.prev_dir / path.name
    date_expr = INCREMENTAL_TABLES[table]
    con.execute(f"CREATE OR REPLACE TEMP TABLE _splice AS SELECT * FROM read_parquet('{sql_path(prev)}') "
                f"WHERE {date_expr} < {_q(splice.since)}")
    con.execute(f"INSERT INTO _splice {new_sql}")
    try:
        return _write(con, "SELECT * FROM _splice", path)
    finally:
        con.execute("DROP TABLE _splice")


def _since(col: str, splice: "Splice | None") -> str:
    """The `AND <col> >= since` filter of an incremental build ('' for a full one)."""
    return f" AND {col} >= {_q(splice.since)}" if splice else ""


def _csv_rows(name: str) -> list[dict]:
    with open(DATA / f"{name}.csv", encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


def build_base(con, out_dir: Path, *, tenant_id: str, tz: str, start: str, end: str,
               present: set[str], targets: list[tuple[str, str, int]] | None = None,
               splice: Splice | None = None) -> dict[str, int]:
    """Write every base table into out_dir (Munim's v3 layout). Returns {table: rows}.
    `start`/`end` are the first and last complete local days exported. With `splice`, the
    INCREMENTAL_TABLES are spliced onto the previous export and only `sales_line` months
    from splice.since on are written (the counts then cover only what was written for
    sales_line; export.py recounts the assembled folder)."""
    counts: dict[str, int] = {}
    S, E = _q(start), _q(end)

    # -- order lines that count as sales (THE registry filter), with the ex-tax split ------
    con.execute(f"CREATE TEMP TABLE ol AS {order_lines_sql(tz, f'l.order_date BETWEEN {S} AND {E}')}")
    con.execute(f"CREATE TEMP TABLE ol_x AS {OL_X_SQL}")
    # refunds on counted lines (registry's refund filter: not test, order not cancelled), ex tax
    con.execute(f"""
        CREATE TEMP TABLE rl AS
        SELECT rl.refund_line_id, rl.refund_id, rl.order_id, rl.line_id, rl.refund_date, rl.quantity,
               rl.restock_type, rl.net_sales_refunded, rl.tax
        FROM c_refund_lines rl JOIN c_refunds r USING (refund_id)
        WHERE NOT rl.is_test AND r.order_cancelled_at IS NULL AND rl.refund_date <= {E}
          AND EXISTS (SELECT 1 FROM ol WHERE ol.order_id = rl.order_id AND ol.line_id = rl.line_id)
    """)

    counts["fact_order_line"] = _write_spliced(con, "fact_order_line", f"""
        SELECT l.order_id, l.sku_id,
               CAST(l.quantity AS BIGINT)                      AS ordered_quantity,
               CAST(l.gross_ex AS DOUBLE)                      AS gross_sales_inr,
               CAST(l.cogs AS DOUBLE)                          AS cogs_inr,
               CAST(l.discount_ex AS DOUBLE)                   AS discount_inr,
               CAST(l.net_sales AS DOUBLE)                     AS net_sales_inr,
               CAST(COALESCE(r.qty, 0) AS BIGINT)              AS refunded_quantity,
               CAST(COALESCE(r.val, 0) AS DOUBLE)              AS refund_value_inr,
               l.line_id                                       AS line_item_id,
               CAST(l.created_local AS TIMESTAMP_NS)           AS order_created_at,
               l.order_date,
               'online'                                        AS sales_channel,
               NULL::VARCHAR                                   AS checkout_id,
               NULL::VARCHAR                                   AS client_id,
               l.customer_id,
               l.is_gift_card,
               -- additions (Munim 2-Oct joins): the order's discount codes and UTM, per line
               NULLIF(trim(l.discount_codes[1]), '')           AS discount_code,
               NULLIF(array_to_string(l.discount_codes, ','), '') AS discount_codes,
               NULLIF(trim(l.utm_source), '')                  AS utm_source,
               NULLIF(trim(l.utm_medium), '')                  AS utm_medium,
               NULLIF(trim(l.utm_campaign), '')                AS utm_campaign
        FROM ol_x l
        LEFT JOIN (SELECT order_id, line_id, sum(quantity) AS qty, sum(net_sales_refunded) AS val
                   FROM rl GROUP BY 1, 2) r USING (order_id, line_id)
        WHERE true{_since('l.order_date', splice)}
        ORDER BY l.order_date, l.order_id, l.line_index
    """, out_dir / "fact_order_line.parquet", splice)

    counts["sales_sku_day"] = _write_spliced(con, "sales_sku_day", f"""
        SELECT order_date AS date, {_q(STORE_ID)} AS store_id, sku_id,
               CAST(sum(quantity) AS INTEGER)                  AS units,
               CAST(sum(gross_ex) AS DOUBLE)                   AS gross_sales_inr,
               CAST(sum(discount_ex) AS DOUBLE)                AS discount_inr,
               CAST(sum(net_sales) AS DOUBLE)                  AS net_sales_inr,
               CAST(sum(cogs) AS DOUBLE)                       AS cogs_inr
        FROM ol_x WHERE true{_since('order_date', splice)} GROUP BY 1, 2, 3 ORDER BY 1, 3
    """, out_dir / "sales_sku_day.parquet", splice)

    # sales_line: one bill = one order; partitioned by month like Munim's sales_line/
    returned = "SELECT DISTINCT order_id, line_id FROM rl WHERE restock_type IN ('return', 'legacy_restock') " \
               "UNION SELECT DISTINCT order_id, line_id FROM c_return_lines WHERE NOT is_test AND line_id IS NOT NULL"
    months = [r[0] for r in con.execute("SELECT DISTINCT strftime(order_date, '%Y-%m') FROM ol ORDER BY 1").fetchall()]
    if splice:   # earlier months keep their previous partition file (export.py links it in)
        months = [m for m in months if m >= splice.since_month]
    n = 0
    for m in months:
        n += _write(con, f"""
            SELECT l.line_id, l.order_id AS txn_id, l.order_date AS date,
                   CAST(hour(l.created_local) AS BIGINT)       AS hour,
                   {_q(STORE_ID)} AS store_id, l.sku_id, l.customer_id,
                   CAST(l.quantity AS BIGINT)                  AS qty,
                   CAST(CASE WHEN l.quantity > 0 THEN l.gross_ex / l.quantity END AS DOUBLE) AS list_price,
                   CAST(l.gross_ex AS DOUBLE)                  AS gross_sales_inr,
                   CAST(l.discount_ex AS DOUBLE)               AS discount_inr,
                   CAST(l.net_sales AS DOUBLE)                 AS net_sales_inr,
                   CAST(l.cogs AS DOUBLE)                      AS cogs_inr,
                   NULL::DOUBLE                                AS shipping_fee_inr,
                   NULL::VARCHAR                               AS delivery_status,
                   (r.line_id IS NOT NULL)                     AS is_return
            FROM ol_x l LEFT JOIN ({returned}) r USING (order_id, line_id)
            WHERE strftime(l.order_date, '%Y-%m') = {_q(m)}
            ORDER BY l.order_date, l.order_id, l.line_index
        """, out_dir / "sales_line" / f"sales_line_{m}.parquet")
    counts["sales_line"] = n

    counts["native_sales_hourly"] = _write_spliced(
        con, "native_sales_hourly", sales_hourly_sql("ol_x", f"true{_since('CAST(created_local AS DATE)', splice)}"),
        out_dir / "native_sales_hourly.parquet", splice)

    counts.update(_catalogue(con, out_dir, tz=tz, start=start, end=end))
    counts.update(_stores_and_stock(con, out_dir, tz=tz, start=start, end=end, splice=splice))
    counts.update(_returns_and_customers(con, out_dir, tz=tz, end=end))
    counts.update(_orders_and_discounts(con, out_dir))
    counts.update(_calendar(con, out_dir, start=start, end=end))
    counts.update(_config_tables(con, out_dir, targets or []))
    if "sessions_hourly" in present:
        counts["native_session_funnel_hourly"] = _write(
            con, session_hourly_sql(tenant_id, f"day BETWEEN {S} AND {E}"),
            out_dir / "native_session_funnel_hourly.parquet")
    if "sessions_daily" in present:
        counts["native_session_funnel_daily"] = _write(
            con, session_daily_sql(tenant_id, f"day BETWEEN {S} AND {E}"),
            out_dir / "native_session_funnel_daily.parquet")
    counts.update(_web_extras(con, present, out_dir, tenant_id, S, E))
    return counts


def _web_extras(con, present: set[str], out_dir: Path, tenant_id: str, S: str, E: str) -> dict[str, int]:
    """The ShopifyQL web tables beyond the funnel (7-Oct-2026), each written when its canonical
    table exists (a store whose app predates them has none: Munim then says not available):
      native_session_flags_daily  sessions per day x which steps they took (viewed a product,
                                  viewed a collection, searched, added to cart, started /
                                  completed checkout) — human sessions; sums give any
                                  "sessions that did X and Y"
      native_search_funnel_daily  sessions with a search -> a result click -> cart -> purchase
                                  (Shopify's search_conversions; includes bot sessions)
      native_web_vitals_daily     page loads and LCP / INP p50 / p75 / p90 (ms) per day x device
      native_visitors             distinct human visitors over window_days ending window_end:
                                  window_days = 1 per day, plus the trailing windows pulled whole
                                  (a distinct count never adds up across days)"""
    counts: dict[str, int] = {}
    shop = _q(tenant_id)
    where = f"day BETWEEN {S} AND {E}"
    if "sessions_flags_daily" in present:
        counts["native_session_flags_daily"] = _write(con, f"""
            SELECT CAST(day AS TIMESTAMP_NS) AS period_start, viewed_product, viewed_collection, searched,
                   added_to_cart, started_checkout, completed_checkout, CAST(sessions AS BIGINT) AS sessions,
                   {shop} AS shop_id
            FROM c_sessions_flags_daily WHERE {where} ORDER BY ALL""", out_dir / "native_session_flags_daily.parquet")
    if "search_funnel_daily" in present:
        counts["native_search_funnel_daily"] = _write(con, f"""
            SELECT CAST(day AS TIMESTAMP_NS) AS period_start, sessions_with_searches, search_sessions_with_clicks,
                   search_sessions_with_cart_additions, search_sessions_that_completed_checkout, {shop} AS shop_id
            FROM c_search_funnel_daily WHERE {where} ORDER BY 1""", out_dir / "native_search_funnel_daily.parquet")
    if "web_vitals_daily" in present:
        counts["native_web_vitals_daily"] = _write(con, f"""
            SELECT CAST(day AS TIMESTAMP_NS) AS period_start, lower(coalesce(device_type, '(none)')) AS device_type,
                   page_loads, lcp_p50_ms, lcp_p75_ms, lcp_p90_ms, inp_p50_ms, inp_p75_ms, inp_p90_ms, {shop} AS shop_id
            FROM c_web_vitals_daily WHERE {where} ORDER BY 1, 2""", out_dir / "native_web_vitals_daily.parquet")
    if "sessions_daily" in present or "visitors_windows" in present:
        counts["native_visitors"] = _write(con, f"""
            SELECT day AS window_end, 1 AS window_days, CAST(online_store_visitors AS BIGINT) AS visitors, {shop} AS shop_id
            FROM c_sessions_daily WHERE {where} AND online_store_visitors IS NOT NULL
            UNION ALL
            SELECT window_end, window_days, CAST(online_store_visitors AS BIGINT), {shop}
            FROM c_visitors_windows WHERE window_end BETWEEN {S} AND {E} AND online_store_visitors IS NOT NULL
            ORDER BY 1, 2""", out_dir / "native_visitors.parquet")
    return counts


# -- the shared selects: the complete-day export above and the live slice (live.py) ----------
def order_lines_sql(tz: str, where: str) -> str:
    """Order lines that count as sales (THE registry filter, ORDER_FILTER) with the ex-tax
    split; `where` filters `l` (the canonical order line)."""
    return f"""
        WITH v AS (SELECT variant_id, unit_cost FROM c_variants)
        SELECT l.order_id, l.line_id, l.line_index, l.order_date,
               CAST(l.created_at AT TIME ZONE {_q(tz)} AS TIMESTAMP)               AS created_local,
               COALESCE(l.variant_id, 'x-' || COALESCE(NULLIF(l.sku, ''), l.title, 'unknown')) AS sku_id,
               l.variant_id, l.product_id, l.sku, l.title, l.name, l.vendor, l.is_gift_card,
               l.quantity, l.taxes_included, l.original_total, l.discount, l.discounted_total, l.tax,
               l.net_sales,
               -- discount ex tax: the line's own tax share removed, so gross - discount = net
               CASE WHEN l.taxes_included AND l.discounted_total <> 0
                    THEN round(l.discount * l.net_sales / l.discounted_total, 2)
                    ELSE l.discount END                                           AS discount_ex,
               v.unit_cost,
               o.customer_id,
               -- order attributes Munim's derived order_facts / customer_facts read
               -- (first order's code, UTM); repeated on each of the order's lines
               o.discount_codes, o.utm_source, o.utm_medium, o.utm_campaign
        FROM c_order_lines l
        JOIN (SELECT * FROM c_orders WHERE {ORDER_FILTER}) o USING (order_id)
        LEFT JOIN v ON v.variant_id = l.variant_id
        WHERE {where}
    """


OL_X_SQL = """
        SELECT *, (net_sales + discount_ex)::DECIMAL(18,2) AS gross_ex,
               (quantity * unit_cost)::DECIMAL(18,2)       AS cogs
        FROM ol
    """


def sales_hourly_sql(src: str, where: str) -> str:
    """native_sales_hourly's rows (one per shop-local hour with a sale) from `src`, an
    `ol_x`-shaped relation."""
    return f"""
        SELECT CAST(date_trunc('hour', created_local) AS TIMESTAMP_NS) AS period_start,
               CAST(count(DISTINCT order_id) AS BIGINT)        AS orders,
               CAST(sum(quantity) AS BIGINT)                   AS ordered_quantity,
               CAST(sum(gross_ex) AS DOUBLE)                   AS gross_sales_inr,
               CAST(sum(discount_ex) AS DOUBLE)                AS discount_inr,
               CAST(sum(net_sales) AS DOUBLE)                  AS net_sales_inr,
               'online'                                        AS sales_channel
        FROM {src} WHERE {where} GROUP BY 1 ORDER BY 1
    """


def session_hourly_sql(tenant_id: str, where: str) -> str:
    """native_session_funnel_hourly's rows from canonical sessions_hourly; `where` filters it."""
    return f"""
            SELECT CAST(hour_start_local AS TIMESTAMP_NS)      AS period_start,
                   CAST(sessions AS BIGINT)                    AS sessions,
                   NULL::BIGINT                                AS view_sessions,      -- no product-view stage in ShopifyQL
                   CAST(sessions_with_cart_additions AS BIGINT) AS sessions_with_cart_additions,
                   CAST(sessions_that_reached_checkout AS BIGINT) AS sessions_that_reached_checkout,
                   CAST(sessions_that_completed_checkout AS BIGINT) AS sessions_that_completed_checkout,
                   'overall' AS segment_type, 'overall' AS segment_value,
                   {_q(tenant_id)} AS shop_id
            FROM c_sessions_hourly WHERE {where}
            ORDER BY 1
        """


# The segment types native_session_funnel_daily carries besides 'overall', and the canonical
# table + column each comes from. Within one segment type the rows partition the day's sessions
# (Shopify assigns each session one referrer source, one device, one landing page), so a segment
# type sums to about its 'overall' row; summing ACROSS segment types counts a session once per type.
SESSION_SEGMENTS = {
    "referrer_source": ("c_sessions_channel_daily", "referrer_source"),
    "device_type": ("c_sessions_channel_daily", "device_type"),
    "landing_page_path": ("c_sessions_landing_daily", "landing_page_path"),
}


def session_daily_sql(tenant_id: str, where: str) -> str:
    """native_session_funnel_daily: native_session_funnel_hourly's columns at day grain
    (period_start = the local day at 00:00). 'overall' rows from canonical sessions_daily (the
    whole history Shopify keeps), plus one row per day x value for each SESSION_SEGMENTS type
    (from the channel / landing streams, which start later). A segment value Shopify leaves blank
    reads '(none)'."""
    funnel = ("CAST(sum(sessions) AS BIGINT) AS sessions, NULL::BIGINT AS view_sessions, "
              "CAST(sum(sessions_with_cart_additions) AS BIGINT) AS sessions_with_cart_additions, "
              "CAST(sum(sessions_that_reached_checkout) AS BIGINT) AS sessions_that_reached_checkout, "
              "CAST(sum(sessions_that_completed_checkout) AS BIGINT) AS sessions_that_completed_checkout")
    parts = [f"""
            SELECT CAST(day AS TIMESTAMP_NS) AS period_start, {funnel},
                   'overall' AS segment_type, 'overall' AS segment_value, {_q(tenant_id)} AS shop_id
            FROM c_sessions_daily WHERE {where} GROUP BY day"""]
    for seg, (src, col) in SESSION_SEGMENTS.items():
        parts.append(f"""
            SELECT CAST(day AS TIMESTAMP_NS) AS period_start, {funnel},
                   {_q(seg)} AS segment_type, coalesce(NULLIF({col}, ''), '(none)') AS segment_value,
                   {_q(tenant_id)} AS shop_id
            FROM {src} WHERE {where} GROUP BY day, coalesce(NULLIF({col}, ''), '(none)')""")
    return " UNION ALL ".join(parts) + " ORDER BY period_start, segment_type, segment_value"


# -- catalogue -------------------------------------------------------------------------------
def _catalogue(con, out_dir: Path, *, tz: str, start: str, end: str) -> dict[str, int]:
    tzq = _q(tz)
    counts: dict[str, int] = {}
    # Effective tax rate per variant from its own lines (prices include tax in India), else the
    # store's: list price and MRP are stated ex tax, like net sales.
    con.execute(f"""
        CREATE TEMP TABLE sku AS
        WITH rate_v AS (
            SELECT variant_id, sum(tax) / NULLIF(sum(discounted_total - tax), 0) AS r
            FROM ol WHERE taxes_included AND variant_id IS NOT NULL GROUP BY 1),
        rate_all AS (SELECT sum(tax) / NULLIF(sum(discounted_total - tax), 0) AS r FROM ol WHERE taxes_included),
        incl AS (SELECT COALESCE(bool_or(taxes_included), false) AS ti FROM c_orders),
        first_sale AS (SELECT sku_id, min(order_date) AS d FROM ol GROUP BY 1),
        var AS (
            SELECT v.variant_id AS sku_id, v.variant_id, v.product_id, v.product_title, v.handle, v.product_type,
                   v.vendor, v.tags, v.product_status, v.variant_title, v.unit_cost,
                   CAST(v.price AS DOUBLE) AS price, CAST(v.compare_at_price AS DOUBLE) AS compare_at_price,
                   CAST(v.created_at AT TIME ZONE {tzq} AS DATE) AS created_d,
                   CAST(p.published_at AT TIME ZONE {tzq} AS DATE) AS published_d,
                   CAST(v.updated_at AT TIME ZONE {tzq} AS DATE) AS updated_d,
                   v.image_url AS variant_image,
                   -- the product's picture: its featured image, else its first variant's own
                   COALESCE(p.image_url, first_value(v.image_url IGNORE NULLS) OVER (
                       PARTITION BY v.product_id ORDER BY v.position, v.variant_id
                       ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)) AS product_image
            FROM c_variants v LEFT JOIN c_products p USING (product_id)),
        known AS (
            SELECT var.*,
                   COALESCE(rv.r, ra.r, 0) AS tax_rate,
                   -- launch: when it became sellable (published, or the variant added later),
                   -- never after its first sale
                   least(CASE WHEN published_d IS NULL THEN created_d ELSE greatest(published_d, created_d) END,
                         fs.d) AS launch_d
            FROM var LEFT JOIN rate_v rv USING (variant_id) CROSS JOIN rate_all ra
                     LEFT JOIN first_sale fs USING (sku_id)),
        gone AS (   -- sold, but the variant no longer exists at Shopify (its product may still)
            SELECT sku_id, any_value(name) AS name, any_value(vendor) AS vendor, min(order_date) AS launch_d,
                   any_value(title) AS title, any_value(product_id) AS product_id
            FROM ol WHERE sku_id NOT IN (SELECT sku_id FROM var) GROUP BY 1)
        SELECT k.sku_id,
               CASE WHEN k.variant_title IS NULL OR k.variant_title = 'Default Title' THEN k.product_title
                    ELSE k.product_title || ' - ' || k.variant_title END                AS sku_name,
               COALESCE(k.product_type, k.tags[1], 'Uncategorised')                    AS category,
               k.handle                                                                 AS subcategory,
               k.unit_cost,
               CASE WHEN incl.ti THEN k.price / (1 + k.tax_rate) ELSE k.price END       AS list_price,
               CASE WHEN incl.ti THEN COALESCE(k.compare_at_price, k.price) / (1 + k.tax_rate)
                    ELSE COALESCE(k.compare_at_price, k.price) END                      AS mrp,
               k.launch_d, CASE WHEN k.product_status = 'archived' THEN k.updated_d END AS discontinued_d,
               k.vendor, k.product_id, k.product_status, k.tags, k.variant_title,
               k.product_title,
               (k.product_status <> 'draft' OR k.launch_d IS NOT NULL AND k.sku_id IN (SELECT sku_id FROM first_sale)) AS purchasable,
               COALESCE(k.variant_image, k.product_image)                               AS sku_image,
               k.product_image,
               NULLIF(trim(k.product_type), '')                                         AS product_type
        FROM known k CROSS JOIN incl
        UNION ALL
        -- a deleted VARIANT of a product that still exists keeps the product's type, id and
        -- title (Munim's product grain); only a deleted product is 'Deleted product'
        SELECT g.sku_id, g.name,
               CASE WHEN p.product_id IS NULL THEN 'Deleted product'
                    ELSE COALESCE(NULLIF(p.product_type, ''), p.tags[1], 'Uncategorised') END,
               NULL, NULL::DECIMAL(18,2), NULL, NULL, g.launch_d, NULL,
               g.vendor, p.product_id, 'deleted', NULL::VARCHAR[], NULL, COALESCE(p.product_title, g.title), true,
               p.image_url, p.image_url, NULLIF(trim(p.product_type), '')
        FROM gone g LEFT JOIN c_products p ON p.product_id = g.product_id
    """)
    # One spelling per category and vendor: Shopify's free-text product type and vendor
    # carry case, spacing and plural variants of the same label (PilotStore, 2-Oct-2026:
    # Bottle/bottle, Soft Toys/Soft Toy/soft toy, "PilotStore Retail Pvt. Ltd." with and
    # without a trailing space), which Munim showed as separate rows.
    normalise_labels(con, "sku", "category", merge_plurals=True)
    normalise_labels(con, "sku", "vendor", merge_plurals=False)
    # Munim's standard columns (founder decision, 4 Oct 2026): category_std, the category with
    # spellings merged (casefold, trim, plural into an existing singular, the commonest
    # spelling as the name) — the same rule as `category` above, kept as its own column so a
    # brand's override (Munim semantic_overlay.json dimension_mappings) lands on it and never
    # on the merchant's label; and sku_family, a best-effort series (families.py).
    con.execute("ALTER TABLE sku ADD COLUMN category_std VARCHAR")
    con.execute("UPDATE sku SET category_std = category")
    normalise_labels(con, "sku", "category_std", merge_plurals=True)
    add_sku_family(con, "sku")
    add_display_name(con, "sku")
    slug = "NULLIF(regexp_replace(lower(trim({})), '[^a-z0-9]+', '-', 'g'), '')"
    counts["dim_sku"] = _write(con, f"""
        SELECT CAST(row_number() OVER (ORDER BY sku_id) AS BIGINT)             AS sku_sk,
               sku_id, sku_name, category,
               {slug.format('category')}                                       AS category_id,
               subcategory,
               NULL::VARCHAR                                                   AS character_ip,
               CAST(unit_cost AS DOUBLE)                                       AS unit_cost,
               CAST(round(mrp, 2) AS DOUBLE)                                   AS mrp,
               CAST(round(list_price, 2) AS DOUBLE)                            AS list_price,
               CASE WHEN list_price IS NULL THEN NULL
                    WHEN list_price < 300 THEN '<300' WHEN list_price < 700 THEN '300-699'
                    WHEN list_price < 1500 THEN '700-1499' ELSE '1500+' END    AS price_band,
               true                                                            AS is_evergreen,
               NULL::VARCHAR                                                   AS occasion_tag,
               NULL::VARCHAR                                                   AS lifecycle_archetype,
               CAST(launch_d AS VARCHAR)                                       AS launch_date,
               CAST(discontinued_d AS VARCHAR)                                 AS discontinued_date,
               {slug.format('vendor')}                                         AS vendor_id,
               CAST(launch_d AS VARCHAR)                                       AS valid_from,
               '9999-12-31'                                                    AS valid_to,
               true                                                            AS is_current,
               'initial'                                                       AS change_reason,
               -- the SKU's picture: the variant's own image, else its product's. '' (not
               -- NULL) when none: Munim's movers endpoint serialises a NULL image as NaN and
               -- fails, and its UI treats '' as "no image"
               COALESCE(sku_image, '')                                         AS image_path,
               product_id, vendor AS vendor_name, product_status,
               -- the product's CURRENT Shopify title (a sold-but-deleted product: the title on
               -- its order line). Munim's derived build makes product_id/product_title/
               -- product_image the product grain (a SKU is a variant), so product_image is
               -- the same for every SKU of a product: the featured image, else the first
               -- variant's own; NULL when none (Munim's "no image")
               product_title,
               product_image,
               -- Munim's standard columns (4 Oct 2026): Ask groups "by category" on category_std
               -- and "by series / product line" on sku_family
               category_std,
               sku_family,
               -- one short unique label per SKU, set here once (display_names.py): every
               -- Munim list and Ask show it, so a re-listed product reads the same everywhere
               display_name
        FROM sku ORDER BY sku_id
    """, out_dir / "dim_sku.parquet")

    counts["dim_vendor"] = _write(con, f"""
        SELECT DISTINCT {slug.format('vendor')} AS vendor_id, vendor AS vendor_name, NULL::BIGINT AS lead_time_days
        FROM sku WHERE {slug.format('vendor')} IS NOT NULL ORDER BY 1
    """, out_dir / "dim_vendor.parquet")

    counts["sku_channel_availability"] = _write(con, f"""
        SELECT sku_id, {_q(STORE_ID)} AS store_id, CAST(launch_d AS VARCHAR) AS listed_from,
               CAST(discontinued_d AS VARCHAR) AS listed_to, purchasable AS is_purchasable
        FROM sku WHERE launch_d IS NOT NULL ORDER BY sku_id
    """, out_dir / "sku_channel_availability.parquet")

    # Shopify's own attributes. Munim's attribute board names PilotStore's nine codes; these
    # codes are what Shopify has (product type, vendor, tags, the variant's options).
    # The product type as its own facet only where it says something the category does not
    # (4-Oct-2026): category IS the product type whenever there is one, so for a Shopify store
    # the "Product type" facet was an exact copy of "Category" (PilotStore: all 4,078 SKUs).
    # Spelled with the category's rule, it differs only where the category came from elsewhere.
    normalise_labels(con, "sku", "product_type", merge_plurals=True)
    # Tags carry the same twins as product types ("DIY kits" / "DIY kit"): one spelling each.
    con.execute("CREATE OR REPLACE TEMP TABLE _tag AS SELECT sku_id, unnest(tags) AS tag FROM sku WHERE len(tags) > 0")
    normalise_labels(con, "_tag", "tag", merge_plurals=True)
    counts["sku_attribute"] = _write(con, f"""
        SELECT sku_id, 'product_type' AS attribute_code, 'universal' AS scope, product_type AS value_text FROM sku
        WHERE product_type IS NOT NULL AND {_label_key('product_type')} IS DISTINCT FROM {_label_key('category')}
        UNION ALL SELECT sku_id, 'vendor', 'universal', vendor FROM sku WHERE vendor IS NOT NULL
        UNION ALL SELECT DISTINCT sku_id, 'tag', 'universal', tag FROM _tag WHERE tag IS NOT NULL
        UNION ALL SELECT sku_id, 'variant_option', 'universal', variant_title FROM sku
                  WHERE variant_title IS NOT NULL AND variant_title <> 'Default Title'
        ORDER BY 1, 2, 4
    """, out_dir / "sku_attribute.parquet")

    # Launch cohorts, Munim's rolling 7-day rule: a cohort opens at a launch and takes every
    # launch within the next 6 days.
    launches = con.execute("SELECT sku_id, launch_d FROM sku WHERE launch_d IS NOT NULL ORDER BY launch_d, sku_id").fetchall()
    rows, cid, c_start, members = [], 0, None, []

    def flush():
        if not members:
            return
        last = max(d for _, d in members)
        label = (f"{c_start.day} {c_start:%b} – {last.day} {last:%b %Y}" if last != c_start
                 else f"{c_start.day} {c_start:%b %Y}")
        for s, d in members:
            rows.append((s, d.isoformat(), f"c{cid:03d}", c_start.isoformat(), label, "rolling_7d", None))

    for s, d in launches:
        if c_start is None or d > c_start + timedelta(days=6):
            flush()
            cid, c_start, members = cid + 1, d, []
        members.append((s, d))
    flush()
    con.execute("CREATE TEMP TABLE coh (sku_id VARCHAR, launch_date VARCHAR, cohort_id VARCHAR, cohort_date VARCHAR, "
                "cohort_label VARCHAR, source VARCHAR, drop_name VARCHAR)")
    if rows:
        con.executemany("INSERT INTO coh VALUES (?, ?, ?, ?, ?, ?, ?)", rows)
    counts["sku_cohort"] = _write(con, "SELECT * FROM coh ORDER BY cohort_id, sku_id", out_dir / "sku_cohort.parquet")
    return counts


def _label_key(col: str) -> str:
    """SQL: a label's spelling-free key (trimmed, single spaces, lower case, a final -ies / -es / -s
    dropped), so "Kids bags" and "kids bag" compare equal. For comparing labels only."""
    base = rf"regexp_replace(lower(trim({col})), '\s+', ' ', 'g')"
    return f"regexp_replace(regexp_replace({base}, 'ies$', 'y'), '(es|s)$', '')"


def add_sku_family(con, table: str) -> None:
    """Add `sku_family` to `table` (product_title, category_std): families.families() over the
    distinct titles per standard category, weighted by SKU count. Deterministic; a blank title
    has no family (NULL)."""
    rows = con.execute(f"SELECT product_title, category_std, count(*) FROM {table} GROUP BY 1, 2").fetchall()
    fam = families(rows)
    con.execute("CREATE OR REPLACE TEMP TABLE _family_map (product_title VARCHAR, category_std VARCHAR, sku_family VARCHAR)")
    if fam:
        con.executemany("INSERT INTO _family_map VALUES (?, ?, ?)", [(t, c, f) for (t, c), f in sorted(fam.items(), key=lambda kv: (kv[0][1] or "", kv[0][0]))])
    con.execute(f"ALTER TABLE {table} ADD COLUMN sku_family VARCHAR")
    con.execute(f"""
        UPDATE {table} SET sku_family = m.sku_family FROM _family_map m
        WHERE {table}.product_title = m.product_title
          AND {table}.category_std IS NOT DISTINCT FROM m.category_std
    """)
    con.execute("DROP TABLE _family_map")


def add_display_name(con, table: str) -> None:
    """Add `display_name` to `table`: sku_name, with a short id tail only where several SKUs
    share the name (display_names.py). Unique across the table."""
    names = display_names(con.execute(f"SELECT sku_id, sku_name FROM {table}").fetchall())
    con.execute("CREATE OR REPLACE TEMP TABLE _display_map (sku_id VARCHAR, display_name VARCHAR)")
    if names:
        con.executemany("INSERT INTO _display_map VALUES (?, ?)", sorted(names.items()))
    con.execute(f"ALTER TABLE {table} ADD COLUMN display_name VARCHAR")
    con.execute(f"UPDATE {table} SET display_name = m.display_name FROM _display_map m WHERE CAST({table}.sku_id AS VARCHAR) = m.sku_id")
    con.execute("DROP TABLE _display_map")


def normalise_labels(con, table: str, column: str, *, merge_plurals: bool) -> None:
    """Rewrite `table.column` in place so variants of one label read as one.

    - Whitespace: trimmed, inner runs collapsed to one space.
    - Case: labels equal after casefolding (DuckDB `lower`) are one label.
    - Plurals (`merge_plurals`): a label whose LAST word ends in "ies", "es" or "s" is
      the same label as its singular ("-ies" -> "-y", "-es" -> "", "-s" -> "", the first
      that exists) — but ONLY when that singular form is also present as a label of its
      own. So "Soft Toys" joins "Soft Toy", "lunch boxes" joins "Lunch Box" and
      "Accessories" joins "Accessory" when both exist, while a lone "Socks",
      "Accessories" or "Glass" is never touched; "ss" endings and labels of three
      characters or fewer are never stripped. The rule is deliberately narrow: it
      merges only what the merchant has already spelled both ways.
    - Display name: the most common cleaned spelling across the merged group, counted
      in rows of `table` (SKUs); a tie goes to the spelling that sorts first, so
      "Bottle" wins over "bottle" — deterministic, never a guess.
    NULLs stay NULL, and a blank label (empty or whitespace only) becomes NULL — "no
    vendor", not a vendor called "". Table and column names are this module's own
    constants.
    """
    con.execute(f"UPDATE {table} SET {column} = NULL WHERE trim({column}) = ''")
    # -ies -> -y ("accessories" -> "accessory"), -es -> "" ("lunch boxes" -> "lunch box"),
    # -s -> "" ("soft toys" -> "soft toy"): the first form that is already a label wins
    plural = ("CASE WHEN length(key) <= 3 OR key LIKE '%ss' THEN key "
              "WHEN key LIKE '%ies' AND left(key, length(key) - 3) || 'y' IN (SELECT key FROM keys) "
              "THEN left(key, length(key) - 3) || 'y' "
              "WHEN key LIKE '%es' AND left(key, length(key) - 2) IN (SELECT key FROM keys) "
              "THEN left(key, length(key) - 2) "
              "WHEN key LIKE '%s' AND left(key, length(key) - 1) IN (SELECT key FROM keys) "
              "THEN left(key, length(key) - 1) ELSE key END") if merge_plurals else "key"
    con.execute(f"""
        CREATE OR REPLACE TEMP TABLE _label_map AS
        WITH raw AS (
            SELECT {column} AS orig, regexp_replace(trim({column}), '\\s+', ' ', 'g') AS cleaned
            FROM {table} WHERE {column} IS NOT NULL),
        k AS (SELECT orig, cleaned, lower(cleaned) AS key FROM raw),
        keys AS (SELECT DISTINCT key FROM k),
        grp AS (SELECT key, {plural} AS g FROM keys),
        spell AS (SELECT grp.g, k.cleaned, count(*) AS n FROM k JOIN grp USING (key) GROUP BY 1, 2),
        best AS (SELECT g, cleaned AS display FROM (
                     SELECT g, cleaned, row_number() OVER (PARTITION BY g ORDER BY n DESC, cleaned) AS rn
                     FROM spell) WHERE rn = 1)
        SELECT DISTINCT k.orig, best.display
        FROM k JOIN grp USING (key) JOIN best ON best.g = grp.g
    """)
    con.execute(f"""
        UPDATE {table} SET {column} = m.display
        FROM _label_map m WHERE {table}.{column} = m.orig AND {table}.{column} IS DISTINCT FROM m.display
    """)
    con.execute("DROP TABLE _label_map")


# -- stores and stock --------------------------------------------------------------------------
def _stores_and_stock(con, out_dir: Path, *, tz: str, start: str, end: str,
                      splice: Splice | None = None) -> dict[str, int]:
    tzq = _q(tz)
    counts: dict[str, int] = {}
    counts["dim_store"] = _write(con, f"""
        SELECT CAST(1 AS BIGINT) AS store_sk, {_q(STORE_ID)} AS store_id, 'Online store' AS store_name,
               NULL::VARCHAR AS locality, NULL::VARCHAR AS zone, 'online' AS store_format,
               NULL::DOUBLE AS sqft, NULL::DOUBLE AS staff_count, {_q(start)} AS open_date, NULL::VARCHAR AS catchment,
               {_q(start)} AS valid_from, '9999-12-31' AS valid_to, true AS is_current,
               'initial' AS change_reason, 'online' AS store_type, NULL::VARCHAR AS location_id
        UNION ALL
        SELECT CAST(1 + row_number() OVER (ORDER BY location_id) AS BIGINT), 'loc-' || location_id, name,
               city, province, 'stocking-location', NULL, NULL,
               CAST(CAST(created_at AT TIME ZONE {tzq} AS DATE) AS VARCHAR), NULL,
               CAST(CAST(created_at AT TIME ZONE {tzq} AS DATE) AS VARCHAR), '9999-12-31', COALESCE(is_active, false),
               'initial', 'stocking', location_id
        FROM c_locations
    """, out_dir / "dim_store.parquet")

    # Stock per stocking location. Only tracked items count; days since last sale is network-wide
    # (web sales have no location), or since launch when it never sold.
    counts["inventory_snapshot"] = _write_spliced(con, "inventory_snapshot", f"""
        WITH sales AS (SELECT sku_id, order_date FROM ol GROUP BY 1, 2),
        snap AS (
            SELECT s.snapshot_date, 'loc-' || s.location_id AS store_id, v.variant_id AS sku_id,
                   s.on_hand, CAST(v.unit_cost AS DOUBLE) AS unit_cost
            FROM c_inventory_level_snapshot s JOIN c_variants v USING (inventory_item_id)
            -- a snapshot is the stock state when it was read: today's counts, unlike today's
            -- sales, are complete, so snapshots run to the last pull
            WHERE COALESCE(s.tracked, true) AND s.snapshot_date >= {_q(start)}{_since('s.snapshot_date', splice)})
        SELECT n.snapshot_date, n.store_id, n.sku_id,
               CAST(n.on_hand AS BIGINT)                                           AS qty_on_hand,
               n.unit_cost,
               n.on_hand * n.unit_cost                                             AS stock_value_inr,
               CAST(date_diff('day', COALESCE(x.order_date, least(k.launch_d, n.snapshot_date), n.snapshot_date),
                              n.snapshot_date) AS INTEGER)                        AS days_since_last_sale
        FROM snap n
        ASOF LEFT JOIN sales x ON x.sku_id = n.sku_id AND x.order_date <= n.snapshot_date
        LEFT JOIN sku k ON k.sku_id = n.sku_id
        ORDER BY 1, 2, 3
    """, out_dir / "inventory_snapshot.parquet", splice)
    return counts


# -- returns and customers ---------------------------------------------------------------------
_REASON = """CASE
    WHEN r.reason LIKE 'size%' THEN 'size_issue'
    WHEN r.reason IN ('unwanted', 'style', 'color', 'colour', 'changed-mind') THEN 'changed_mind'
    WHEN r.reason IN ('defective', 'not-as-described', 'damaged') THEN 'quality'
    WHEN r.reason = 'wrong-item' THEN 'wrong_item'
    ELSE 'other' END"""


# GoKwik refunds prepaid orders itself and tags the Shopify order `Refund_credited`; Shopify never
# records a refund for them (PilotStore, 4-Oct-2026: 71 paid orders, Rs 55,167 net, 6 Aug - 28 Sep).
# Founder decision (4-Oct-2026): such an order counts as fully returned — every line, its whole
# net value — unless Shopify records any refund for it (then Shopify's refund lines are the
# return, never both). Shopify does not say when a tag was added, so the return is dated on the
# order's last update (`updated_at`, shop-local), which is the tag day unless the order was
# edited again later: `date_basis` says so on every such row.
GOKWIK_REFUND_TAG = "Refund_credited"
SOURCE_SHOPIFY = "Shopify refund"
# Owner-facing label (founder, 5-Oct-2026): "GoKwik", not the internal "GoKwik tag"; Munim reads both.
SOURCE_GOKWIK = "GoKwik"


def _returns_and_customers(con, out_dir: Path, *, tz: str = "UTC", end: str | None = None) -> dict[str, int]:
    counts: dict[str, int] = {}
    tzq = _q(tz)
    upto = f"AND CAST(o.updated_at AT TIME ZONE {tzq} AS DATE) <= {_q(end)}" if end else ""
    # One row per refund line: SUM(qty) / SUM(refund_value_inr) tie out to fact_order_line's
    # refunded_quantity / refund_value_inr. Value is ex tax (net-sales terms). Then one row per
    # line of a GoKwik-refunded order (source 'GoKwik', above), which fact_order_line's
    # refund columns do not carry: those tie out to the 'Shopify refund' rows only.
    counts["fact_returns"] = _write(con, f"""
        WITH reason AS (SELECT order_id, line_id, min(reason) AS reason FROM c_return_lines
                        WHERE NOT is_test AND line_id IS NOT NULL GROUP BY 1, 2)
        SELECT x.refund_line_id AS return_id, x.order_id, x.line_id AS line_item_id, l.sku_id,
               {_q(STORE_ID)} AS store_id, CAST(x.refund_date AS VARCHAR) AS return_date,
               {_REASON} AS reason_code,
               CASE WHEN x.restock_type = 'no_restock' THEN 'writeoff' ELSE 'restock' END AS disposition,
               CAST(x.quantity AS BIGINT) AS qty,
               CAST(x.net_sales_refunded AS DOUBLE) AS refund_value_inr,
               x.refund_id, x.restock_type, r.reason AS reason_detail,
               -- the tax refunded on this line (Shopify books it as a tax reversal on the
               -- refund date: Munim's Total sales breakdown, taxes = order tax - this)
               CAST(COALESCE(x.tax, 0) AS DOUBLE) AS refund_tax_inr,
               {_q(SOURCE_SHOPIFY)} AS source, 'refund processed' AS date_basis
        FROM rl x JOIN ol l USING (order_id, line_id) LEFT JOIN reason r USING (order_id, line_id)
        UNION ALL
        SELECT 'gk-' || l.line_id, l.order_id, l.line_id, l.sku_id, {_q(STORE_ID)},
               CAST(CAST(o.updated_at AT TIME ZONE {tzq} AS DATE) AS VARCHAR),
               'other', NULL::VARCHAR,                   -- GoKwik says nothing of the goods
               CAST(l.quantity AS BIGINT), CAST(l.net_sales AS DOUBLE),
               NULL::VARCHAR, NULL::VARCHAR, NULL::VARCHAR,
               CAST(COALESCE(l.tax, 0) AS DOUBLE),
               {_q(SOURCE_GOKWIK)}, 'order updated_at (tag date not available)'
        FROM ol l JOIN c_orders o USING (order_id)
        WHERE list_contains(o.tags, {_q(GOKWIK_REFUND_TAG)}) {upto}
          AND l.order_id NOT IN (SELECT order_id FROM c_refund_lines WHERE order_id IS NOT NULL)
        ORDER BY 6, 1
    """, out_dir / "fact_returns.parquet")

    # Identified customer x day. Munim's rule: First-time on the first purchase in the data,
    # Regular when the previous one was within 30 days, Returning otherwise.
    counts["fact_customer_visit"] = _write(con, """
        WITH v AS (SELECT customer_id, order_date AS date, sum(net_sales) AS sales
                   FROM ol WHERE customer_id IS NOT NULL GROUP BY 1, 2),
        g AS (SELECT *, date_diff('day', lag(date) OVER (PARTITION BY customer_id ORDER BY date), date) AS gap FROM v)
        SELECT customer_id, date, CAST(sales AS DOUBLE) AS sales,
               CASE WHEN gap IS NULL THEN 'First-time' WHEN gap <= 30 THEN 'Regular' ELSE 'Returning' END AS seg
        FROM g ORDER BY customer_id, date
    """, out_dir / "fact_customer_visit.parquet")

    # build_derived recomputes first_purchase_date from fact_customer_visit.
    # occasion_breadth_segment (7-Oct-2026), from the customer's own orders against the major
    # occasion windows of data/dim_occasion.csv (window_start..window_end, is_major):
    #   new            first purchase in the last NEW_CUSTOMER_DAYS of the export: too early to tell
    #   diwali_only    every occasion-window order fell in Diwali windows
    #   rakhi_only     every occasion-window order fell in Raksha Bandhan windows
    #   multi_occasion orders in the windows of two or more different occasions
    #   occasional     anything else (no occasion-window order, or one other occasion)
    # Munim's agg_customer_week splits the active base by it (the occasion cohorts).
    end_day = _q(end) if end else "(SELECT max(order_date) FROM ol)"
    occ_csv = sql_path(DATA / "dim_occasion.csv")
    counts["dim_customer"] = _write(con, f"""
        WITH ids AS (SELECT customer_id, min(order_date) AS d FROM ol WHERE customer_id IS NOT NULL GROUP BY 1
                     UNION ALL SELECT customer_id, created_date FROM c_customers WHERE customer_id IS NOT NULL),
        one AS (SELECT customer_id, min(d) AS first_purchase_date FROM ids GROUP BY 1),
        occ AS (SELECT occasion_code, CAST(window_start AS DATE) AS ws, CAST(window_end AS DATE) AS we
                FROM read_csv('{occ_csv}', header = true, all_varchar = true) WHERE lower(is_major) = 'true'),
        hit AS (SELECT DISTINCT o.customer_id, occ.occasion_code
                FROM (SELECT DISTINCT customer_id, order_date FROM ol WHERE customer_id IS NOT NULL) o
                JOIN occ ON o.order_date BETWEEN occ.ws AND occ.we),
        breadth AS (SELECT customer_id, count(*) AS n, bool_and(occasion_code = 'diwali') AS only_diwali,
                           bool_and(occasion_code = 'raksha_bandhan') AS only_rakhi
                    FROM hit GROUP BY 1)
        SELECT CAST(row_number() OVER (ORDER BY one.customer_id) AS BIGINT) AS customer_sk, one.customer_id,
               first_purchase_date, 'web' AS home_store_id, 'unknown' AS loyalty_tier,
               'online' AS acquisition_channel, NULL::BIGINT AS pincode,
               CASE WHEN first_purchase_date > CAST({end_day} AS DATE) - INTERVAL {NEW_CUSTOMER_DAYS} DAY THEN 'new'
                    WHEN b.n >= 2 THEN 'multi_occasion'
                    WHEN b.only_diwali THEN 'diwali_only'
                    WHEN b.only_rakhi THEN 'rakhi_only'
                    ELSE 'occasional' END AS occasion_breadth_segment,
               NULL::BOOLEAN AS is_reachable_whatsapp
        FROM one LEFT JOIN breadth b USING (customer_id) ORDER BY one.customer_id
    """, out_dir / "dim_customer.parquet")
    return counts


# -- orders and discounts (4-Oct-2026: Shopify's Total sales breakdown, COD vs prepaid, sales
# channel, free shipping, discount codes) ---------------------------------------------------------
# Shopify's `sourceName` is the channel that created the order: a word for Shopify's own channels,
# the app's API client id for an app. Known ids only, each with its evidence; any other id reads
# "App <id>" rather than a guessed name.
KNOWN_CHANNELS = {
    "web": "Online Store",
    "pos": "Point of Sale",
    "shopify_draft_order": "Draft Orders",
    "iphone": "Shopify mobile",
    "android": "Shopify mobile",
    # GoKwik's checkout app: on PilotStore every order with this source paid through a "Gokwik ..."
    # gateway and carries the GoKwik tag, from the GoKwik go-live (5 Aug 2026) on (4-Oct-2026)
    "401083564033": "GoKwik checkout",
}


def _channel_sql(col: str) -> str:
    whens = " ".join(f"WHEN {col} = {_q(k)} THEN {_q(v)}" for k, v in KNOWN_CHANNELS.items())
    return (f"CASE WHEN NULLIF(trim({col}), '') IS NULL THEN 'Unknown' {whens} "
            f"WHEN regexp_full_match({col}, '[0-9]+') THEN 'App ' || {col} ELSE {col} END")


def _orders_and_discounts(con, out_dir: Path) -> dict[str, int]:
    counts: dict[str, int] = {}
    # One row per counted order (the orders fact_order_line holds). Line money is the sum of the
    # order's lines, so it ties out to fact_order_line exactly; shipping and tax are the order's.
    # Shipping charges = the shipping lines' price after shipping discounts, ex tax (Shopify's
    # "Shipping charges"); tax_inr = all the order's tax, lines and shipping (Shopify's "Taxes"
    # before reversals).
    counts["fact_order"] = _write(con, f"""
        WITH lines AS (
            SELECT order_id, any_value(order_date) AS order_date, min(created_local) AS created_local,
                   any_value(customer_id) AS customer_id,
                   any_value(discount_codes) AS discount_codes,
                   sum(quantity) AS units, sum(gross_ex) AS gross, sum(discount_ex) AS discount,
                   sum(net_sales) AS net, sum(tax) AS line_tax, sum(discount) AS discount_incl,
                   bool_and(is_gift_card) AS gift_card_only
            FROM ol_x GROUP BY 1),
        ship AS (
            SELECT order_id, count(*) AS n,
                   sum(original_price) AS original, sum(discount) AS disc,
                   sum(discounted_price - CASE WHEN taxes_included THEN COALESCE(tax, 0) ELSE 0 END) AS charged_ex,
                   sum(COALESCE(tax, 0)) AS tax
            FROM c_shipping_lines WHERE NOT COALESCE(is_removed, false) AND NOT COALESCE(is_test, false)
            GROUP BY 1)
        SELECT l.order_id, l.order_date,
               CAST(l.created_local AS TIMESTAMP_NS)                       AS order_created_at,
               l.customer_id,
               {_channel_sql('o.source_name')}                             AS sales_channel,
               o.source_name,
               COALESCE(o.payment_method, 'prepaid')                       AS payment_method,
               NULLIF(o.payment_gateways[1], '')                           AS payment_gateway,
               CAST(l.units AS BIGINT)                                     AS units,
               CAST(l.gross AS DOUBLE)                                     AS gross_sales_inr,
               CAST(l.discount AS DOUBLE)                                  AS discount_inr,
               CAST(l.net AS DOUBLE)                                       AS net_sales_inr,
               CAST(COALESCE(s.charged_ex, 0) AS DOUBLE)                   AS shipping_inr,
               CAST(COALESCE(s.disc, 0) AS DOUBLE)                         AS shipping_discount_inr,
               CAST(COALESCE(o.tax, l.line_tax + COALESCE(s.tax, 0)) AS DOUBLE) AS tax_inr,
               CAST(l.net + COALESCE(s.charged_ex, 0) + COALESCE(o.tax, l.line_tax + COALESCE(s.tax, 0))
                    AS DOUBLE)                                             AS total_sales_inr,
               COALESCE(s.n, 0) > 0                                        AS has_shipping,
               COALESCE(s.n, 0) > 0 AND COALESCE(s.charged_ex, 0) = 0      AS is_free_shipping,
               l.gift_card_only,
               NULLIF(trim(l.discount_codes[1]), '')                       AS discount_code
        FROM lines l JOIN c_orders o USING (order_id) LEFT JOIN ship s USING (order_id)
        ORDER BY l.order_date, l.order_id
    """, out_dir / "fact_order.parquet")

    # One row per discount application on a counted order (canonical order_discounts).
    # discount_kind is the owner's split: a shipping-line discount is free_shipping; else manual
    # and automatic as Shopify types them; a code is percentage or fixed_amount by its value.
    # allocated_inr is Shopify's amount (tax included where prices include tax);
    # allocated_ex_tax_inr removes the order's line-tax share from the line part, so a code's
    # value adds up to fact_order_line.discount_inr.
    counts["fact_order_discount"] = _write(con, """
        WITH ratio AS (
            SELECT order_id, CASE WHEN sum(discount) <> 0 THEN sum(discount_ex) / sum(discount) ELSE 1 END AS r
            FROM ol_x GROUP BY 1)
        SELECT d.order_id, f.order_date, CAST(d.discount_index AS BIGINT) AS discount_index,
               d.discount_type,
               CASE WHEN d.target_type = 'shipping_line' THEN 'free_shipping'
                    WHEN d.discount_type IN ('manual', 'automatic', 'script') THEN d.discount_type
                    WHEN d.value_type = 'percentage' THEN 'percentage'
                    ELSE 'fixed_amount' END                                AS discount_kind,
               NULLIF(trim(d.code), '')                                    AS code,
               upper(NULLIF(trim(d.code), ''))                             AS code_key,
               d.title, d.value_type, CAST(d.value AS DOUBLE) AS value, d.target_type,
               CAST(d.allocated_amount AS DOUBLE)                          AS allocated_inr,
               CAST(COALESCE(d.allocated_to_lines, 0) * COALESCE(r.r, 1) + COALESCE(d.allocated_to_shipping, 0)
                    AS DOUBLE)                                             AS allocated_ex_tax_inr,
               CAST(d.allocated_to_lines AS DOUBLE)                        AS allocated_to_lines_inr,
               CAST(d.allocated_to_shipping AS DOUBLE)                     AS allocated_to_shipping_inr,
               f.sales_channel, f.payment_method
        FROM c_order_discounts d
        JOIN read_parquet('{fo}') f USING (order_id)
        LEFT JOIN ratio r USING (order_id)
        ORDER BY f.order_date, d.order_id, d.discount_index
    """.replace("{fo}", sql_path(out_dir / "fact_order.parquet")), out_dir / "fact_order_discount.parquet")
    return counts


# -- calendar ----------------------------------------------------------------------------------
def _iso_date(v) -> date:
    return v if isinstance(v, date) else date.fromisoformat(str(v)[:10])


def occasion_calendar_end(occasions: list[dict] | None = None) -> date:
    """The last day data/dim_occasion.csv covers: the day before the earliest day any
    occasion code's NEXT (unlisted) instance could open its window."""
    last_start: dict[str, date] = {}
    for r in occasions if occasions is not None else _csv_rows("dim_occasion"):
        ws = _iso_date(r["window_start"])
        last_start[r["occasion_code"]] = max(ws, last_start.get(r["occasion_code"], ws))
    return min(last_start.values()) + timedelta(days=_NEXT_INSTANCE_MIN_DAYS - 1)


def calendar_end(last_sale: date, occasions: list[dict] | None = None) -> date:
    """dim_date's last day: the end of the CALENDAR_MONTHS-th month after the first unsold
    day, capped at the occasion calendar's coverage, never short of FORECAST_DAYS."""
    first_unsold = last_sale + timedelta(days=1)
    m = first_unsold.month - 1 + CALENDAR_MONTHS + 1          # the month after the target month
    target = date(first_unsold.year + m // 12, m % 12 + 1, 1) - timedelta(days=1)
    return max(min(target, occasion_calendar_end(occasions)), last_sale + timedelta(days=FORECAST_DAYS))


def unseen_occasion_cap(first_sale: date, last_sale: date, last: date) -> date:
    """The last dim_date day Munim's monthly forecast can read (CAP_AT_UNSEEN_OCCASION): the
    day before the first day after the daily forecast whose occasion code never shows between
    the first sale and the daily forecast's last day."""
    fc_end = last_sale + timedelta(days=FORECAST_DAYS)
    rows = dim_date_rows(first_sale, max(last, fc_end))
    seen = {r[12] for r in rows if r[0] <= fc_end}
    for r in rows:
        if r[0] > fc_end and r[12] is not None and r[12] not in seen:
            return r[0] - timedelta(days=1)
    return last


def dim_date_rows(first: date, last: date, occasions: list[dict] | None = None,
                  holidays: list[dict] | None = None) -> list[tuple]:
    """Munim's dim_date rule (scripts/gen_dimensions.py build_dim_date) over the copied
    occasion calendar (or the `occasions` / `holidays` rows given): weeks end on Sunday,
    payday window = days 1-3 and 25-31, and inside overlapping occasion windows the nearest
    MAJOR occasion wins."""
    occ = []
    for r in occasions if occasions is not None else _csv_rows("dim_occasion"):
        occ.append({"sk": int(r["occasion_sk"]), "code": r["occasion_code"], "name": r["occasion_name"],
                    "d": _iso_date(r["occasion_date"]), "ws": _iso_date(r["window_start"]),
                    "we": _iso_date(r["window_end"]), "major": str(r["is_major"]).lower() == "true"})
    hol = {_iso_date(r["date"]): r["holiday_name"]
           for r in (holidays if holidays is not None else _csv_rows("other_holidays"))}
    for o in occ:
        hol.setdefault(o["d"], o["name"])
    out, d = [], first
    while d <= last:
        best = None
        for o in occ:
            if o["ws"] <= d <= o["we"]:
                rank = (0 if o["major"] else 1, abs((d - o["d"]).days))
                if best is None or rank < best[0]:
                    best = (rank, o)
        o = best[1] if best else None
        delta = (d - o["d"]).days if o else None
        out.append((
            d, d.strftime("%A"), d.weekday() >= 5, d + timedelta(days=6 - d.weekday()), d.strftime("%Y-%m"),
            f"{d.year}Q{(d.month - 1) // 3 + 1}", d.year, d.day, d.day <= 3 or d.day >= 25,
            hol.get(d), d in hol, o["sk"] if o else None, o["code"] if o else None, delta,
            None if o is None else ("peak" if delta == 0 else ("pre" if delta < 0 else "post")),
        ))
        d += timedelta(days=1)
    return out


def _calendar(con, out_dir: Path, *, start: str, end: str) -> dict[str, int]:
    first_sale, last_sale = con.execute("SELECT min(order_date), max(order_date) FROM ol_x").fetchone()
    counts: dict[str, int] = {}
    con.execute("""CREATE TEMP TABLE occ (occasion_sk BIGINT, occasion_code VARCHAR, year BIGINT, occasion_name VARCHAR,
        occasion_date VARCHAR, window_start VARCHAR, window_end VARCHAR, pre_days BIGINT, post_days BIGINT,
        is_major BOOLEAN, source VARCHAR)""")
    con.execute(f"INSERT INTO occ SELECT * FROM read_csv('{sql_path(DATA / 'dim_occasion.csv')}', header = true, "
                "all_varchar = true)")
    counts["dim_occasion"] = _write(con, "SELECT * FROM occ ORDER BY occasion_sk", out_dir / "dim_occasion.parquet")

    first = date.fromisoformat(start)
    last = calendar_end(date.fromisoformat(end))
    if CAP_AT_UNSEEN_OCCASION and first_sale:
        last = unseen_occasion_cap(first_sale, last_sale, last)
    con.execute("""CREATE TEMP TABLE dd (date DATE, weekday VARCHAR, is_weekend BOOLEAN, week_ending DATE, month VARCHAR,
        quarter VARCHAR, year INTEGER, day_of_month INTEGER, is_payday_window BOOLEAN, holiday_name VARCHAR,
        is_holiday BOOLEAN, occasion_sk BIGINT, occasion_code VARCHAR, days_to_occasion BIGINT, occasion_phase VARCHAR)""")
    con.executemany("INSERT INTO dd VALUES (" + ", ".join("?" * 15) + ")", dim_date_rows(first, last))
    counts["dim_date"] = _write(con, "SELECT * FROM dd ORDER BY date", out_dir / "dim_date.parquet")
    return counts


# -- config and empty tables -------------------------------------------------------------------
# Tables Munim reads on boards that stay (partly) visible, which Shopify cannot fill. Written
# EMPTY with Munim's exact columns so a reader finds no rows rather than a missing file; the
# capabilities file marks every metric over them `no`.
EMPTY_TABLES = {
    "footfall": "date DATE, store_id VARCHAR, hour BIGINT, bills BIGINT, visitors BIGINT",
    "dim_drop": ("drop_id VARCHAR, drop_name VARCHAR, occasion_sk DOUBLE, occasion_code VARCHAR, launch_date VARCHAR, "
                 "range_end_date VARCHAR, planned_range_days BIGINT, status VARCHAR, total_skus BIGINT, buy_value_inr DOUBLE"),
    "bridge_drop_sku": "drop_id VARCHAR, sku_id VARCHAR, units_planned BIGINT",
    "drop_daily": ("as_of_date DATE, drop_id VARCHAR, sku_id VARCHAR, store_id VARCHAR, units_received DOUBLE, "
                   "units_sold_cum INTEGER, sellthrough_pct DOUBLE, cash_at_risk_inr DOUBLE"),
    "agg_drop_status": ("drop_id VARCHAR, units_received DOUBLE, units_sold INTEGER, cash_at_risk_inr DOUBLE, "
                        "drop_name VARCHAR, occasion_sk DOUBLE, occasion_code VARCHAR, launch_date VARCHAR, "
                        "range_end_date VARCHAR, planned_range_days BIGINT, status VARCHAR, total_skus BIGINT, "
                        "buy_value_inr DOUBLE, sellthrough_pct DOUBLE, days_live BIGINT, clock_pct DOUBLE, pace DOUBLE"),
    "stock_movement": ("event_id VARCHAR, store_id VARCHAR, sku_id VARCHAR, event_date DATE, event_type VARCHAR, "
                       "qty BIGINT, unit_cost DOUBLE, value_inr DOUBLE, counterparty_store_id VARCHAR, reason VARCHAR"),
    "fact_price_change": ("price_change_id VARCHAR, sku_id VARCHAR, changed_at DATE, price_type VARCHAR, old_value DOUBLE, "
                          "new_value DOUBLE, price_change_pct DOUBLE, markdown_depth_pct DOUBLE, reason VARCHAR"),
}


def _config_tables(con, out_dir: Path, targets: list[tuple[str, str, int]]) -> dict[str, int]:
    counts: dict[str, int] = {}
    # Monthly sales targets: only from the owner's upload (models/munim/targets.py), else empty.
    con.execute("CREATE TEMP TABLE tgt (store_id VARCHAR, month VARCHAR, target_inr BIGINT)")
    if targets:
        con.executemany("INSERT INTO tgt VALUES (?, ?, ?)", targets)
    counts["targets"] = _write(con, "SELECT * FROM tgt ORDER BY month, store_id", out_dir / "targets.parquet")
    for name, spec in EMPTY_TABLES.items():
        cols = ", ".join(f"NULL::{c.split(' ', 1)[1]} AS {c.split(' ', 1)[0]}" for c in _split_cols(spec))
        counts[name] = _write(con, f"SELECT {cols} WHERE false", out_dir / f"{name}.parquet")
    # Munim's defaults, copied as data (models/munim/data/*.csv).
    counts["business_targets"] = _write(con, f"""
        SELECT target_key, metric_table, metric_name, comparator, CAST(value AS DOUBLE) AS value,
               CAST(NULLIF(value_high, '') AS DOUBLE) AS value_high, unit, scope, description
        FROM read_csv('{sql_path(DATA / 'business_targets.csv')}', header = true, all_varchar = true)
    """, out_dir / "business_targets.parquet")
    counts["inventory_targets"] = _write(con, f"""
        SELECT metric, CAST(value AS DOUBLE) AS value
        FROM read_csv('{sql_path(DATA / 'inventory_targets.csv')}', header = true, all_varchar = true)
    """, out_dir / "inventory_targets.parquet")
    return counts


def export_window(tenant_id: str, manifest_doc: dict) -> tuple[str, str]:
    """(first, last) complete local days to export: from the orders table's coverage start to
    its last date, stopping before the local day of the last pull (a day still being sold is
    not exported as if it were finished)."""
    t = (manifest_doc.get("tables") or {}).get("orders") or {}
    if not t.get("maxDate"):
        raise ValueError(f"tenant {tenant_id} has no synced Shopify orders")
    first = max(filter(None, [t.get("coverageStart"), t.get("minDate")]))
    last = t["maxDate"]
    pulled = ((manifest_doc.get("streams") or {}).get("shopify/orders") or {}).get("lastPullAt") or t.get("lastPullAt")
    tz = ((manifest_doc.get("accounts") or {}).get("shopify") or {}).get("timezone") or "UTC"
    if pulled:
        from zoneinfo import ZoneInfo
        pulled_day = datetime.fromisoformat(pulled.replace("Z", "+00:00")).astimezone(ZoneInfo(tz)).date()
        last = min(last, (pulled_day - timedelta(days=1)).isoformat())
    if last < first:
        raise ValueError(f"tenant {tenant_id} has no complete day of orders yet")
    return first, last
