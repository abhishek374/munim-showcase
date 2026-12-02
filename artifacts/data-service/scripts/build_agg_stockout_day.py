"""Build data/v3/agg_stockout_day.parquet — the daily ranged/stocked-out counts.

Closes the gap the inventory scorecard reports about itself:

    "Stock-out rate is read off the latest snapshot for every period shown, not
     each period's own close — a true trailing stock-out rate needs a daily
     ranged/selling flag we do not persist yet."

Because that flag did not exist, stockout_rate returned the same latest-snapshot
proxy for every period AND for every store, and could not be filtered at all.

Nothing here is invented. Both inputs already cover the same 540 days, so the
series is DERIVED from real history using the same rule the live tile uses
(v3.stockout_rows): a SKU-store pair is "ranged and selling" when its trailing
15-day velocity clears STOCKOUT_MIN_VELOCITY, and "stocked out" when it is
ranged and on-hand is zero.

    inventory_snapshot  snapshot_date x store x sku -> qty_on_hand
    sales_sku_day       date x store x sku          -> units

Output grain: date x store_id, carrying the two COUNTS the rate is built from,
never the rate itself — a ratio of sums must be stored as its parts so that
grouping and filtering stay correct at any level.

Run:  python scripts/build_agg_stockout_day.py
      python scripts/build_agg_stockout_day.py --dir data/v3
"""
from __future__ import annotations

import argparse
from pathlib import Path

import pandas as pd

STOCKOUT_MIN_VELOCITY = 0.05  # units/day — must match v3.STOCKOUT_MIN_VELOCITY
VELOCITY_WINDOW_DAYS = 15     # must match stockout_rows' use of vel15

ROOT = Path(__file__).resolve().parents[3]
DEFAULT_V3 = ROOT / "data" / "v3"


def main(V3: Path = DEFAULT_V3) -> None:
    inv = pd.read_parquet(V3 / "inventory_snapshot.parquet",
                          columns=["snapshot_date", "store_id", "sku_id", "qty_on_hand"])
    ssd = pd.read_parquet(V3 / "sales_sku_day.parquet",
                          columns=["date", "store_id", "sku_id", "units"])
    # sales_sku_day stores dates as datetime.date, inventory_snapshot as ISO
    # strings. They print identically and compare FALSE, so an unnormalised
    # merge silently returns zero rows. Pin both to ISO strings.
    ssd["date"] = ssd.date.astype(str)
    inv["snapshot_date"] = inv.snapshot_date.astype(str)

    # Trailing 15-day units per store x sku, evaluated on every date in the
    # span. Pivot to a dense date index so rolling() counts calendar days, not
    # just days that happen to have a sale — a SKU with no sales for a fortnight
    # must read as zero velocity, not as a gap to be skipped.
    daily = (ssd.groupby(["date", "store_id", "sku_id"], as_index=False, observed=True).units.sum()
                .pivot_table(index="date", columns=["store_id", "sku_id"],
                             values="units", fill_value=0.0, observed=True))
    full_index = pd.date_range(daily.index.min(), daily.index.max(), freq="D").strftime("%Y-%m-%d")
    daily = daily.reindex(full_index, fill_value=0.0)
    u15 = daily.rolling(VELOCITY_WINDOW_DAYS, min_periods=1).sum()

    vel = u15.stack(["store_id", "sku_id"], future_stack=True).rename("u15").reset_index()
    vel.columns = ["date", "store_id", "sku_id", "u15"]
    vel["vel15"] = vel.u15 / VELOCITY_WINDOW_DAYS
    vel = vel[vel.vel15 > STOCKOUT_MIN_VELOCITY][["date", "store_id", "sku_id"]]

    m = inv.merge(vel, left_on=["snapshot_date", "store_id", "sku_id"],
                  right_on=["date", "store_id", "sku_id"], how="inner")
    m["is_stockout"] = m.qty_on_hand == 0

    out = (m.groupby(["snapshot_date", "store_id"], as_index=False, observed=True)
             .agg(ranged_skus=("sku_id", "size"), stockout_skus=("is_stockout", "sum"))
             .rename(columns={"snapshot_date": "date"}))
    out["stockout_skus"] = out.stockout_skus.astype(int)
    out = out.sort_values(["date", "store_id"]).reset_index(drop=True)

    dest = V3 / "agg_stockout_day.parquet"
    out.to_parquet(dest, index=False)

    rate = out.stockout_skus.sum() / out.ranged_skus.sum() * 100
    print(f"wrote {dest}  rows={len(out)}  dates={out.date.nunique()}  stores={out.store_id.nunique()}")
    print(f"  span {out.date.min()} -> {out.date.max()}   overall stock-out rate {rate:.2f}%")
    latest = out[out.date == out.date.max()]
    print(f"  latest day: ranged={int(latest.ranged_skus.sum())} out={int(latest.stockout_skus.sum())}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", default=str(DEFAULT_V3), help="data/v3 directory (or a scratch copy)")
    args = ap.parse_args()
    main(Path(args.dir))
