"""
gen_sku_cohorts.py — the launch-cohort bridge that SKU maturity reads.

## Why this exists

The "SKU maturity" card needs a COHORT per SKU: a group of SKUs that launched
together, tracked forward (share sold by D0/D5/D15/D30 after launch). The
obvious candidate for that grouping was `bridge_drop_sku` — it already maps
almost every SKU (117/120) to at least one drop, so it looked like a ready-made
cohort key.

It isn't one. Checked directly: of 120 SKUs, only **1** has a `dim_sku.launch_date`
within 7 days of any drop it's bridged to (`sku-diy-09`, one day before "Summer
Refresh 2025"). `bridge_drop_sku` is a CURATION table — which drops carried
which SKU in their assortment, mostly evergreen SKUs reused across many drops
(101 of 117 bridged SKUs appear in 2+ drops) — not a launch signal. Using it as
the cohort key would put a SKU that launched in Jan 2024 into a cohort dated
whenever it was first curated into a drop, sometimes 600+ days later.

## What this builds instead, per the actual decision

`sku_cohort.csv` — one row per SKU:

  sku_id · launch_date · cohort_id · cohort_date · cohort_label · source · drop_name

Built in two passes:

1. **Drop-launch match** (the bridge table, used where it's actually true):
   a SKU whose OWN launch_date sits within 7 days of a drop's launch_date it's
   bridged to is anchored to that drop — cohort_label carries the drop's name,
   same as the mockup's `c.drop` sub-label. Currently 1 SKU qualifies.

2. **7-day rolling window** (everything else — 119 of 120 SKUs here): sort all
   distinct launch dates chronologically, walk forward, and start a new cohort
   whenever the next launch date is more than 7 days past the CURRENT cohort's
   anchor (its earliest date) — a chained/rolling window, not a fixed calendar
   bucket, so a run of near-daily launches doesn't get arbitrarily split at a
   week boundary. `cohort_date` = the earliest launch_date in the group;
   `cohort_label` = that date range if it spans more than one day.

D0/D5/D15/D30 maturity is still measured from EACH SKU'S OWN launch_date
(never the cohort anchor) — the cohort only groups SKUs for display and for a
shared row in the table; it must not shift any individual SKU's own clock.

## Stated honestly

With launches this sparse (108 distinct dates across 120 SKUs, most singletons)
almost every cohort ends up being 1-3 SKUs — there is no drop-sized 20-40 SKU
launch batch in this catalogue's real history except via curated drops, which
aren't launches. Say so on the card rather than implying tighter batches than
exist.
"""
from __future__ import annotations

from pathlib import Path

import pandas as pd

from _tables import read_table, table_path, write_table

DATA = Path(__file__).resolve().parent.parent / "data" / "v3"
DROP_MATCH_DAYS = 7
ROLLING_WINDOW_DAYS = 7


def main() -> None:
    dim_sku = read_table(DATA, "dim_sku")
    # dim_sku is SCD2 — this script assumes one row per SKU throughout (the
    # drop-launch merge, the "of {len(dim_sku)} SKUs" count, and the
    # `~isin(drop_matched)` / rolling-cohort pass below), so an unfiltered
    # load would double-list any versioned SKU into two cohorts. launch_date
    # never changes between versions, so filtering to the current row loses
    # nothing here.
    dim_sku = dim_sku[dim_sku["is_current"].astype(bool)]
    dim_sku["launch_date"] = pd.to_datetime(dim_sku["launch_date"])

    bridge = read_table(DATA, "bridge_drop_sku")
    dim_drop = read_table(DATA, "dim_drop")
    dim_drop["launch_date"] = pd.to_datetime(dim_drop["launch_date"])

    # ---- pass 1: genuine drop-launch matches ----
    m = bridge.merge(dim_drop[["drop_id", "drop_name", "launch_date"]], on="drop_id")
    m = m.merge(dim_sku[["sku_id", "launch_date"]], on="sku_id", suffixes=("_drop", "_sku"))
    m["gap_days"] = (m["launch_date_drop"] - m["launch_date_sku"]).dt.days
    close = m[m["gap_days"].abs() <= DROP_MATCH_DAYS]
    # a SKU could in principle match more than one drop within the window; keep the closest
    close = close.reindex(close["gap_days"].abs().sort_values().index)
    close = close.drop_duplicates(subset="sku_id", keep="first")
    drop_matched = dict(zip(close["sku_id"], close["drop_name"]))

    print(f"Drop-launch matches (within {DROP_MATCH_DAYS} days): {len(drop_matched)} of {len(dim_sku)} SKUs")
    for sku_id, drop_name in drop_matched.items():
        print(f"  {sku_id} -> {drop_name}")

    # ---- pass 2: 7-day rolling window over everything else ----
    remaining = dim_sku[~dim_sku["sku_id"].isin(drop_matched)].sort_values("launch_date").copy()

    cohort_ids = []
    cohort_anchor = None
    current_id = 0
    for launch_date in remaining["launch_date"]:
        if cohort_anchor is None or (launch_date - cohort_anchor).days > ROLLING_WINDOW_DAYS:
            current_id += 1
            cohort_anchor = launch_date
        cohort_ids.append(current_id)
    remaining["cohort_id"] = [f"c{cid:03d}" for cid in cohort_ids]

    cohort_bounds = remaining.groupby("cohort_id")["launch_date"].agg(["min", "max", "count"])

    rows = []
    for sku_id, drop_name in drop_matched.items():
        launch_date = dim_sku.set_index("sku_id").loc[sku_id, "launch_date"]
        rows.append(dict(
            sku_id=sku_id, launch_date=launch_date, cohort_id=f"drop-{drop_name}",
            cohort_date=launch_date, cohort_label=drop_name, source="drop_launch",
            drop_name=drop_name,
        ))

    for _, r in remaining.iterrows():
        bounds = cohort_bounds.loc[r["cohort_id"]]
        if bounds["min"] == bounds["max"]:
            label = bounds["min"].strftime("%d %b %Y")
        else:
            label = f"{bounds['min'].strftime('%d %b')} – {bounds['max'].strftime('%d %b %Y')}"
        rows.append(dict(
            sku_id=r["sku_id"], launch_date=r["launch_date"], cohort_id=r["cohort_id"],
            cohort_date=bounds["min"], cohort_label=label, source="rolling_7d", drop_name=None,
        ))

    out = pd.DataFrame(rows).sort_values("cohort_date")
    cohort_sizes = out.groupby("cohort_id").size()
    print(f"\n{out['cohort_id'].nunique()} cohorts total, "
          f"size distribution: min={cohort_sizes.min()} median={cohort_sizes.median():.0f} max={cohort_sizes.max()}")

    write_table(DATA, "sku_cohort", out)
    print(f"\nWrote {table_path(DATA, 'sku_cohort')} — {len(out)} rows (1 per SKU).")


if __name__ == "__main__":
    main()
