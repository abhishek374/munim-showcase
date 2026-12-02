"""
Munim data model v3 — Phase 1, Stage C: pre-shaped aggregates.

The pre-shaped aggregates the boards read (v3.1 decision: no dashboard
filters, so totals and subtotals are materialised as ROWS with a
`grain_level` column). Every aggregate is a pure rollup of PUBLISHED tables,
so cross-surface reconciliation is structural.

WARNING carried in the semantic layer: rollup rows live in the same table as
detail rows. SUM() over an aggregate double-counts. Always pin grain_level.

8-Sep-2026: this script no longer reads `sales_line`. It never published that
intermediate, so the four Sales aggregates built from it could not be rebuilt —
and they had silently gone stale behind `fix_margins.py`, which rewrote
discount and COGS on `sales_sku_day` and ended with "then re-run
gen_aggregates.py". agg_trading_day, agg_trading_hour, agg_trading_period and
agg_store_league_day are now DEFINED by
`artifacts/data-service/semantic/*.sql`, and this script CALLS that definition
rather than restating it (docs/features/derived-sales-tables.md). The campaign
rollup reads the published `fact_customer_visit` for identified spend, which is
exactly the per-(customer, day) sum of sales_line it used to compute inline
(scripts/gen_customer_visits.py).

Web sessions/events used to be generated here (gen_web()) but were superseded
2026-08-31 by scripts/gen_web_flow.py's richer event/item/identity/order-line
model — see that script's docstring. Run it separately, after this one.

Run: python gen_aggregates.py --out out
     (writes agg_drop_status, agg_campaign, and the derived agg_trading_* /
     agg_store_league_day / agg_inventory_day through their SQL definitions;
     agg_transfer_candidates was retired 9-Sep-2026 — nothing read it)
     (then artifacts/data-service/scripts/build_manifest.py, as always)
"""
from __future__ import annotations

import argparse
import os
import sys
from datetime import timedelta
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import read_table

SEED = 20260808

_DATA_SERVICE = Path(__file__).resolve().parents[1] / "artifacts" / "data-service"


def log(m): print(m, flush=True)


def _derived_sales(out: Path):
    """The one definition of the Sales aggregates, pointed at `out`.

    `derived_sales` resolves its source tables through `v3.table_path`, which
    reads DATA_V3_DIR at import time — so `--out` becomes the data directory
    for the SQL as well as the destination for the files, and this script can
    never silently build from data/v3 while writing somewhere else.
    """
    os.environ["DATA_V3_DIR"] = str(out.resolve())
    if str(_DATA_SERVICE) not in sys.path:
        sys.path.insert(0, str(_DATA_SERVICE))
    import derived_sales  # noqa: PLC0415 — after DATA_V3_DIR is set

    return derived_sales


# ── Aggregates ────────────────────────────────────────────────────────────────
def build_aggregates(out: Path, ssd, fc, inv, dropd, dim_date, dim_store, sku, comms, camp, cv):
    log("building pre-shaped aggregates (rollup rows, not filters)…")

    # --- the four Sales aggregates: ONE definition, in SQL --------------------
    # agg_trading_day / agg_trading_hour / agg_trading_period /
    # agg_store_league_day are defined by artifacts/data-service/semantic/*.sql
    # and built by derived_sales.py from sales_sku_day + footfall +
    # fact_order_line + forecast_sku_day (+ dim_store). They are NOT restated
    # here — restating them is what let the published files drift 15% away from
    # the SKU fact after fix_margins.py.
    # artifacts/data-service/scripts/build_derived.py runs the same call and is
    # the normal publish path; this keeps the full generator chain working.
    ds = _derived_sales(out)
    # the forecast first (3-Oct-2026): forecast_engine.py via derived_forecast.py,
    # the same call build_derived.py publishes with — the aggregates read it
    import derived_forecast  # noqa: PLC0415 — after DATA_V3_DIR is set (see _derived_sales)
    for table in derived_forecast.TABLES:
        frame = derived_forecast.build(table)
        ds.write_parquet(frame, out / f"{table}.parquet")
        log(f"  {table} {len(frame):,} rows (forecast_engine.py)")
    agg_trading_day = None
    for table in ds.TABLES:
        frame = ds.build(table)
        ds.write_parquet(frame, out / f"{table}.parquet")
        log(f"  {table} {len(frame):,} rows (semantic/{table}.sql)")
        if table == "agg_trading_day":
            agg_trading_day = frame

    # --- agg_drop_status -----------------------------------------------------
    latest = dropd.sort_values("as_of_date").groupby(["drop_id", "sku_id", "store_id"]).tail(1)
    status = latest.groupby("drop_id", as_index=False).agg(
        units_received=("units_received", "sum"), units_sold=("units_sold_cum", "sum"),
        cash_at_risk_inr=("cash_at_risk_inr", "sum"))
    drop = read_table(out, "dim_drop")
    status = status.merge(drop, on="drop_id")
    status["sellthrough_pct"] = (status.units_sold / status.units_received * 100).round(1)
    # The last day of sales, from the published SKU fact rather than sales_line.
    today = pd.Timestamp(str(ssd.date.max()))
    status["days_live"] = (today - pd.to_datetime(status.launch_date)).dt.days.clip(lower=0)
    status["clock_pct"] = (status.days_live / status.planned_range_days * 100).clip(upper=999).round(1)
    status["pace"] = (status.sellthrough_pct / status.clock_pct).round(2)
    status.to_parquet(out / "agg_drop_status.parquet", index=False)
    log(f"  agg_drop_status {len(status):,} rows")

    # --- agg_inventory_day: ONE definition, in SQL (9-Sep-2026) ---------------
    # semantic/agg_inventory_day.sql via derived_inventory.py — the same call
    # build_derived.py publishes with. Restating the rollup here is how the
    # 18-Aug file went stale against the snapshot fix_inventory.py rewrote.
    import derived_inventory  # noqa: PLC0415 — after DATA_V3_DIR is set (see _derived_sales)
    frame = derived_inventory.build()
    ds.write_parquet(frame, out / "agg_inventory_day.parquet")
    log(f"  agg_inventory_day {len(frame):,} rows (semantic/agg_inventory_day.sql)")

    # agg_transfer_candidates is gone (9-Sep-2026): nothing read it. The
    # Inventory board and Ask compute transfers live from the snapshot with
    # the board's own rules (v3._compute_transfers, metrics/inventory.py), and
    # this script's version used different thresholds, so a fresh copy would
    # have disagreed with the board anyway.

    # --- agg_campaign: holdout-differenced incrementality --------------------
    # Identified spend per customer-day: the published visit fact IS that
    # rollup of sales_line (scripts/gen_customer_visits.py), so the arms are
    # differenced against the same numbers v3.py's `campaign_send` derived
    # table and tests/test_campaigns_v3.py already reconcile against.
    idbills = cv[["customer_id", "date", "sales"]].rename(columns={"sales": "net_sales_inr"})
    idbills = idbills.astype({"customer_id": "str"})
    rows = []
    for _, c in camp.iterrows():
        s = comms[comms.campaign_id == c.campaign_id]
        sd = pd.Timestamp(c.sent_date)
        win = idbills[(pd.to_datetime(idbills.date) >= sd) & (pd.to_datetime(idbills.date) <= sd + pd.Timedelta(days=30))]
        conv = win.groupby("customer_id", as_index=False).net_sales_inr.sum()
        j = s.merge(conv, on="customer_id", how="left")
        j["converted"] = j.net_sales_inr.notna()
        j["net_sales_inr"] = j.net_sales_inr.fillna(0)
        g = j.groupby("arm").agg(n=("customer_id", "count"), conv=("converted", "sum"),
                                 rev=("net_sales_inr", "sum"))
        if "treated" not in g.index or "holdout" not in g.index: continue
        t, h = g.loc["treated"], g.loc["holdout"]
        lift = t.conv / t.n - h.conv / h.n
        inc = (t.rev / t.n - h.rev / h.n) * t.n
        rows.append(dict(campaign_id=c.campaign_id, campaign_name=c.campaign_name,
                         sent_date=c.sent_date, offer_type=c.offer_type, channel=c.channel,
                         targeted=int(t.n + h.n), treated=int(t.n), holdout=int(h.n),
                         delivered=int(s.delivered.sum()), opened=int(s.opened.sum()),
                         treated_conv=int(t.conv), holdout_conv=int(h.conv),
                         lift_pp=round(lift * 100, 2),
                         incremental_revenue_inr=int(inc), cost_inr=int(c.cost_inr),
                         iroi=round(inc / c.cost_inr, 2) if c.cost_inr else None))
    ac = pd.DataFrame(rows)
    ac.to_parquet(out / "agg_campaign.parquet", index=False)
    log(f"  agg_campaign {len(ac):,} rows")
    return agg_trading_day


def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--out", default="out")
    a = ap.parse_args(); out = Path(a.out)
    rng = np.random.default_rng(SEED)

    log("loading facts…")
    ssd = pd.read_parquet(out / "sales_sku_day.parquet")
    fc = pd.read_parquet(out / "forecast_sku_day.parquet")
    inv = pd.read_parquet(out / "inventory_snapshot.parquet")
    dropd = pd.read_parquet(out / "drop_daily.parquet")
    comms = pd.read_parquet(out / "comms_send.parquet")
    camp = read_table(out, "dim_campaign")
    # dim_sku is SCD2 — agg_inventory_day (built off the LATEST snapshot only,
    # see build_aggregates) wants each SKU's current category/occasion_tag/
    # is_evergreen, and an unfiltered load would fan the merge out for any
    # versioned SKU, double-counting its stock_value_inr.
    sku = read_table(out, "dim_sku")
    sku = sku[sku["is_current"].astype(bool)]
    dim_store = read_table(out, "dim_store")
    dim_date = pd.read_parquet(out / "dim_date.parquet")
    cv = pd.read_parquet(out / "fact_customer_visit.parquet")

    build_aggregates(out, ssd, fc, inv, dropd, dim_date, dim_store, sku, comms, camp, cv)
    log("\ndone.")


if __name__ == "__main__":
    main()
