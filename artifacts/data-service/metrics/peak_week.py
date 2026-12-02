"""peak_week — the best week in a period, in both readings (B9, 7-Oct-2026, PilotStore s7
"Which was our peak week in August?": the composer hard-coded a week or resolved August to
the wrong year, because no metric said what "the peak week" is).

A week has two readings (date_window.week_readings, fix 2), so this returns both, each
wholly inside the period:

    best_7_days        the best run of 7 consecutive days (a rolling window)
    best_mon_sun_week  the best Monday–Sunday calendar week

Each row: reading, start, end, value (the ranked measure over those 7 days), net_sales,
orders, units, weeks_compared (how many candidate windows fitted in the period),
runner_up_start / runner_up_value, and period_avg_week (the period's mean 7-day total —
the baseline a peak is read against). Ranked by net sales unless a filter
{"column": "rank_by", "op": "eq", "value": "orders" | "units"} says otherwise.

One computation: the same store-grain days v4_trading_day.net_sales / bills / units sum
(agg_trading_day, grain_level = 'store'), optionally filtered to stores (store_id eq / in).
"""
from __future__ import annotations

from datetime import date, timedelta

import engine
from date_window import resolve_window
from metrics import coverage as _coverage
from metrics.errors import MetricNotComputable, MetricUnsupported, guard_dims, guard_filters

MEASURES = {"net_sales": "net_sales_inr", "orders": "bills", "bills": "bills", "units": "units"}


def peak_week(dimension=None, filters=None, date_range=None):
    metric = "peak_week"
    guard_dims(dimension, set(), metric)
    guard_filters(filters, {"rank_by", "store_id"}, metric)
    rank_by, stores = "net_sales", None
    for f in filters or []:
        op, val = f.get("op", "eq"), f.get("value")
        if f["column"] == "rank_by":
            if op != "eq" or val not in MEASURES:
                raise MetricUnsupported(f"rank_by takes op 'eq' with one of {', '.join(sorted(MEASURES))}")
            rank_by = "orders" if val == "bills" else val
        elif op == "eq":
            stores = [str(val)]
        elif op == "in" and isinstance(val, list) and val:
            stores = [str(v) for v in val]
        else:
            raise MetricUnsupported("store_id filters take op 'eq' or 'in'")
    src = engine.parquet_source("agg_trading_day")
    if src is None:
        raise MetricNotComputable("this data has no agg_trading_day", "daily sales (agg_trading_day)")
    row = engine.run_sql(f"SELECT CAST(min(CAST(date AS DATE)) AS VARCHAR) lo, CAST(max(CAST(date AS DATE)) AS VARCHAR) hi "
                         f"FROM read_parquet({src}) WHERE grain_level = 'store'").iloc[0]
    lo, hi = row["lo"], row["hi"]
    asked = resolve_window(hi, date_range) if date_range else None
    start, end = (asked[0] or lo, asked[1] or hi) if asked else (lo, hi)
    start, end = max(start, lo), min(end, hi)
    _coverage.report({"start": start, "end": end})
    if (date.fromisoformat(end) - date.fromisoformat(start)).days < 6:
        raise MetricUnsupported(f"the period {start} to {end} is shorter than a week")
    store_sql = f" AND CAST(store_id AS VARCHAR) IN ({', '.join('?' for _ in stores)})" if stores else ""
    days = engine.run_sql(
        f"""
        WITH cal AS (SELECT CAST(range AS DATE) AS d FROM range(CAST(? AS DATE), CAST(? AS DATE) + INTERVAL 1 DAY, INTERVAL 1 DAY)),
        s AS (
            SELECT CAST(date AS DATE) AS d, sum(net_sales_inr) AS net_sales, sum(bills) AS orders, sum(units) AS units
            FROM read_parquet({src})
            WHERE grain_level = 'store' AND CAST(date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE){store_sql}
            GROUP BY 1
        )
        SELECT cal.d, coalesce(s.net_sales, 0) AS net_sales, coalesce(s.orders, 0) AS orders, coalesce(s.units, 0) AS units
        FROM cal LEFT JOIN s USING (d) ORDER BY cal.d
        """,
        [start, end, start, end, *(stores or [])],
    ).to_dict("records")
    ds = [date.fromisoformat(str(r["d"])[:10]) for r in days]

    def total(i: int, key: str) -> float:
        return float(sum(days[j][key] for j in range(i, i + 7)))

    rolling = list(range(0, len(days) - 6))
    calendar = [i for i in rolling if ds[i].weekday() == 0]
    period_avg = {k: (sum(float(r[k]) for r in days) / len(days) * 7) for k in ("net_sales", "orders", "units")}

    def best(cands: "list[int]", reading: str) -> "dict | None":
        if not cands:
            return None
        ranked = sorted(cands, key=lambda i: (-total(i, rank_by), ds[i]))
        i = ranked[0]
        out = {
            "reading": reading, "start": ds[i].isoformat(), "end": (ds[i] + timedelta(days=6)).isoformat(),
            "rank_by": rank_by, "value": round(total(i, rank_by), 2),
            "net_sales": round(total(i, "net_sales"), 2), "orders": int(total(i, "orders")), "units": int(total(i, "units")),
            "weeks_compared": len(cands),
            "runner_up_start": None, "runner_up_value": None,
            "period_avg_week": round(period_avg[rank_by], 2),
            "period_start": start, "period_end": end,
        }
        if len(ranked) > 1:
            j = ranked[1]
            out["runner_up_start"] = ds[j].isoformat()
            out["runner_up_value"] = round(total(j, rank_by), 2)
        return out

    rows = [r for r in (best(rolling, "best_7_days"), best(calendar, "best_mon_sun_week")) if r]
    return rows
