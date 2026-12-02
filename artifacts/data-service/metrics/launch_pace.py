"""days_to_n_units — how many days a launch took to sell its first N units (B9, 7-Oct-2026,
PilotStore J11 "Which products launched in the last 90 days reached 100 units fastest?").

The launch is product_facts' own: the FIRST SALE of the product's TITLE in the data we have
(founder decision, 7-Oct-2026 — the listing date is not read), the earliest first sale across
every product id carrying the title. A product that has never sold has no launch.

Units are the title's units on sales_line (every SKU and product id carrying the title,
through dim_sku's current product_title), counted day by day from the launch: the first
day the running total reaches N is `reached_on`, and `value` = reached_on − launch in
calendar days (0 = on the launch day). A launch before the history begins
(launch_is_history_start) has no real launch day and is left out; so is one that has not
reached N yet (counted in `not_reached`).
"""
from __future__ import annotations

import engine
from date_window import resolve_window
from metrics import coverage as _coverage
from metrics.errors import MetricNotComputable, MetricUnsupported, guard_dims, guard_filters
from metrics.first_order import _eq_in, _num, _product_sku

DEFAULT_UNITS = 100
UNBLOCKER = "Munim's derived build (product_facts) over the brand's order lines"


def _target(filters) -> int:
    for f in filters or []:
        if f.get("column") == "n_units":
            if f.get("op", "eq") not in ("eq", "gte") or not isinstance(f.get("value"), (int, float)) or f["value"] < 1:
                raise MetricUnsupported("n_units takes op 'eq' with a positive number of units")
            return int(f["value"])
    return DEFAULT_UNITS


def days_to_n_units(dimension=None, filters=None, date_range=None):
    """Days from launch to the first N units sold (N = the n_units filter, default 100), per
    product title launched in the window (dateRange filters the launch day; none = every
    launch). Rows, fastest first: product_title, launch_date (the title's first sale),
    reached_on, value (days from launch), units_to_date, n_units,
    plus launches_in_window and not_reached (launches in the window that have not reached N)."""
    metric = "days_to_n_units"
    guard_dims(dimension, {"product_title"}, metric)
    guard_filters(filters, {"n_units", "product_title", "category"}, metric)
    n = _target(filters)
    try:
        pf = engine.relation("product_facts")
    except Exception as e:  # noqa: BLE001
        raise MetricNotComputable(f"this data has no product_facts ({e})", UNBLOCKER)
    sl = engine.parquet_source("sales_line")
    if sl is None:
        raise MetricNotComputable("this data has no sales_line", UNBLOCKER)
    hi = engine.run_sql(f"SELECT CAST(max(CAST(date AS DATE)) AS VARCHAR) hi FROM read_parquet({sl})").iloc[0]["hi"]
    lo = engine.run_sql(f"SELECT CAST(min(CAST(product_launch_date AS DATE)) AS VARCHAR) lo FROM {pf}").iloc[0]["lo"]
    asked = resolve_window(hi, date_range) if date_range else None
    start, end = (asked[0] or lo, asked[1] or hi) if asked else (lo, hi)
    _coverage.report({"start": start, "end": end})
    where_p, params_p = _eq_in(filters, {"product_title", "category"}, "t", metric)
    df = engine.run_sql(
        f"""
        WITH t AS (
            SELECT product_title, any_value(category) AS category,
                   min(CAST(product_launch_date AS DATE)) AS launch
            FROM {pf}
            WHERE product_title IS NOT NULL AND NOT coalesce(launch_is_history_start, false)
            GROUP BY 1
        ),
        tw AS (
            SELECT * FROM t
            WHERE launch BETWEEN CAST(? AS DATE) AND CAST(? AS DATE){where_p}
        ),
        d AS (
            SELECT k.product_title, CAST(l.date AS DATE) AS d, sum(l.qty) AS u
            FROM read_parquet({sl}) l JOIN {_product_sku()} k ON k.sku_id = CAST(l.sku_id AS VARCHAR)
            WHERE k.product_title IN (SELECT product_title FROM tw)
            GROUP BY 1, 2
        ),
        c AS (
            SELECT d.*, sum(u) OVER (PARTITION BY product_title ORDER BY d) AS cum FROM d
        ),
        hit AS (SELECT product_title, min(d) AS reached_on FROM c WHERE cum >= ? GROUP BY 1),
        fs AS (SELECT product_title, sum(u) AS units FROM d GROUP BY 1)
        SELECT tw.product_title, tw.launch, h.reached_on, fs.units
        FROM tw LEFT JOIN fs USING (product_title) LEFT JOIN hit h USING (product_title)
        """,
        [start, end, *params_p, n],
    )
    recs = df.to_dict("records")
    reached = [r for r in recs if r["reached_on"] is not None and r["reached_on"] == r["reached_on"]]
    rows = []
    for r in reached:
        launch, hit = r["launch"], r["reached_on"]
        rows.append({
            "product_title": r["product_title"],
            "launch_date": str(launch)[:10],
            "reached_on": str(hit)[:10],
            "value": (hit - launch).days,
            "units_to_date": int(_num(r["units"], 0) or 0),
            "n_units": n,
        })
    rows.sort(key=lambda x: (x["value"], x["launch_date"], x["product_title"]))
    for x in rows:
        x["launches_in_window"] = len(recs)
        x["not_reached"] = len(recs) - len(reached)
    return rows
