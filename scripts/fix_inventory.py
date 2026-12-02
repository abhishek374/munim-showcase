"""Regenerate inventory_snapshot with realistic replenishment failure.

The first pass replenished whenever cover fell below 12 days, so stock never
hit zero and the misallocation/transfer signal — a headline tile on Inventory &
Cash — could not exist. Real chains miss replenishments; some store-SKU pairs
are also simply over-bought and sit dead. Both are planted here.

Run: python fix_inventory.py --out data/v3
"""
import argparse

import numpy as np, pandas as pd
from pathlib import Path

from _tables import intermediates, read_table

SEED = 20260808


def _categorize(df: pd.DataFrame, cols: list[str]) -> pd.DataFrame:
    """Cast repeated-value string columns to category before writing parquet.

    Measured on fact_web_event (3.3M rows, gen_web_flow.py): plain object
    dtype loads back at 2.56GB in pandas — a ~47x blowup over the 55MB
    on-disk parquet, since columns like event_name (9 distinct values) store
    a full Python string per row instead of a small per-row code into a
    shared dictionary. category cut that to 684MB (3.7x). Excludes columns
    that are ~1:1 with rows (event_id, line_item_id) — a dictionary buys
    nothing there. pyarrow round-trips category dtype through parquet's own
    dictionary encoding, so pd.read_parquet gets it back for free; nothing
    downstream (data-service) needs to change.
    """
    for c in cols:
        if c in df.columns:
            df[c] = df[c].astype("category")
    return df


def main(out: Path) -> None:
    rng = np.random.default_rng(SEED)

    ssd = pd.read_parquet(out / "sales_sku_day.parquet")
    # dim_sku is SCD2 — sku_id is used both as a dict key (arch, below) and as a
    # merge key onto inv (unit_cost, further down); an unfiltered load would
    # fan out the inventory merge for any versioned SKU and double its stock
    # value. Use the current version.
    sku = read_table(out, "dim_sku")
    sku = sku[sku["is_current"].astype(bool)]

    piv = ssd.pivot_table(index="date", columns=["store_id", "sku_id"], values="units",
                          aggfunc="sum", fill_value=0, observed=True)
    piv = piv.reindex(sorted(piv.columns), axis=1)
    sold = piv.to_numpy(); n_days, n_pairs = sold.shape
    cols = piv.columns

    daily_rate = np.maximum(sold.mean(axis=0), 0.05)
    arch = dict(zip(sku.sku_id, sku.lifecycle_archetype))
    is_slow = np.array([arch.get(c[1]) in ("slow_burner", "doa", "late_bloomer") for c in cols])

    # Initial buy is sized from the SKU's NETWORK rate, not the store-SKU rate.
    # That is how buying actually works -- you allocate to a plan, then discover
    # the product does not work in that catchment. Sizing from local velocity
    # meant dead pairs were never bought in the first place, so no frozen capital
    # ever accumulated and the transfer list had nothing to point at.
    sku_of = np.array([c[1] for c in cols])
    net_rate = pd.Series(daily_rate).groupby(sku_of).transform("mean").to_numpy()
    stock = (net_rate * np.where(is_slow, 210, 88)).astype("int64")
    # 9% of store-SKU pairs lose replenishment for a stretch -> real stockouts
    broken = rng.random(n_pairs) < 0.09
    brk_start = rng.integers(60, n_days - 40, n_pairs)
    brk_len = rng.integers(20, 70, n_pairs)

    # planted sales outages must show as zero stock, or the two disagree
    outages = pd.read_csv(intermediates(out) / "_planted_outages.csv")
    pair_ix = {c: i for i, c in enumerate(cols)}
    dates_ix = {d: i for i, d in enumerate(piv.index)}

    onhand = np.zeros_like(sold, dtype="int64")
    for t in range(n_days):
        stock = np.clip(stock - sold[t], 0, None)
        in_break = broken & (t >= brk_start) & (t < brk_start + brk_len)
        can_reorder = (~in_break) & (rng.random(n_pairs) < 0.80)
        low = stock < (daily_rate * 22)
        stock = np.where(low & can_reorder, stock + (daily_rate * 70).astype("int64"), stock)
        onhand[t] = stock

    for _, o in outages.iterrows():
        k = pair_ix.get((o.store_id, o.sku_id))
        a, b = dates_ix.get(pd.to_datetime(o.from_date).date()), dates_ix.get(pd.to_datetime(o.to_date).date())
        if k is not None and a is not None and b is not None:
            onhand[a:b + 1, k] = 0

    inv = pd.DataFrame(onhand, index=piv.index, columns=cols).stack([0, 1], future_stack=True)
    inv = inv.reset_index(); inv.columns = ["snapshot_date", "store_id", "sku_id", "qty_on_hand"]
    inv = inv.merge(sku[["sku_id", "unit_cost"]], on="sku_id", how="left")
    inv["stock_value_inr"] = (inv.qty_on_hand * inv.unit_cost).astype("int64")
    last = ssd[ssd.units > 0].groupby(["store_id", "sku_id"], as_index=False, observed=True).date.max().rename(columns={"date": "ls"})
    inv = inv.merge(last, on=["store_id", "sku_id"], how="left")
    inv["days_since_last_sale"] = (pd.to_datetime(inv.snapshot_date) - pd.to_datetime(inv.ls)).dt.days.clip(lower=0).fillna(999).astype("int32")
    inv = inv.drop(columns=["ls"])

    latest = inv[inv.snapshot_date == inv.snapshot_date.max()]
    print(f"inventory_snapshot {len(inv):,} rows")
    print(f"  latest snapshot: {len(latest):,} store-SKU pairs")
    print(f"  at zero stock:   {(latest.qty_on_hand==0).sum():,}")
    print(f"  dead 60d+ w/stock: {((latest.days_since_last_sale>=60)&(latest.qty_on_hand>0)).sum():,}")
    print(f"  frozen value 60d+: Rs {latest[latest.days_since_last_sale>=60].stock_value_inr.sum()/1e5:,.1f}L")

    _categorize(inv, ["snapshot_date", "store_id", "sku_id"])
    inv.to_parquet(out / "inventory_snapshot.parquet", index=False)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="out")
    args = ap.parse_args()
    main(Path(args.out))
