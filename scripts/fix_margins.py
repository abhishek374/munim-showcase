"""
Fix flat gross margin.

Symptom: blended gross margin sat at 51.9% every single day (sd 0.18pp), which
is not a real retail behaviour — margin should move with SKU mix and markdown.

Two root causes, both real modelling errors:

 1. unit_cost was drawn as a flat 38-55% of MRP for EVERY SKU regardless of
    category, so all eight categories landed within 51.5-57.0% margin. With no
    spread between categories, a mix shift cannot move the blend. Real gifting
    retail is nothing like this: greeting cards run ~70% and drinkware ~40%.

 2. Discount was a constant ~2.3% of gross with no markdown behaviour, so the
    other lever that moves margin was also flat.

Fix: category-level target margins with per-SKU spread, plus markdown that
actually fires — heavy on drop stock past its range-end date, and on
occasion-tagged stock after the occasion has passed (a Rakhi range is worth
little on 29 August).

Costs are recomputed in place rather than re-running the demand model: cogs is
just qty x unit_cost, so nothing about demand, forecast or reconciliation
changes. A separate rng seed is used so the dimension generator's draw order —
and therefore every other dimension — is untouched.

Step 3 makes `sales_line` sum to `sales_sku_day` cell by cell by ALLOCATING
each SKU-day's discount across its lines (9-Sep-2026; before that it drew a
second rate per line and only matched in expectation).

Run: python fix_margins.py --out out
     (then gen_customer_visits.py, gen_aggregates.py, build_manifest.py — the
     order in docs/features/derived-sales-tables.md, "Regenerating the universe")
"""
from __future__ import annotations

import argparse, glob
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import read_table, write_table

COST_SEED = 20260808 + 77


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

# Target gross margin % by category, with per-SKU spread. These are the shape
# of a real gifting P&L: paper goods high, hard goods low.
MARGIN_BAND = {
    "Greeting Cards":       (68, 6),
    "Candles & Fragrance":  (62, 6),
    "Home Decor":           (56, 7),
    "Plushies & Soft Toys": (53, 6),
    "Stationery & Diaries": (50, 6),
    "DIY & Craft Kits":     (47, 6),
    "Bags & Totes":         (44, 6),
    "Drinkware":            (39, 5),
}


def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--out", default="out")
    out = Path(ap.parse_args().out)
    rng = np.random.default_rng(COST_SEED)

    # ── 1. re-cost the catalogue ─────────────────────────────────────────────
    # dim_sku is SCD2 — re-cost only the CURRENT version of each SKU.
    # `rng.normal` draws once per row in frame order, so an unfiltered load
    # would consume an extra draw per versioned SKU and shift every draw
    # after it, changing the cost (and therefore margin) of every SKU later
    # in the file on every regeneration. The closed-out historical row for a
    # versioned SKU keeps whatever cost it already carries — this script
    # only ever revalues the present, same as its cogs/discount rewrite below.
    sku_all = read_table(out, "dim_sku")
    is_cur = sku_all["is_current"].astype(bool)
    sku = sku_all[is_cur].copy()
    mu = sku.category.map(lambda c: MARGIN_BAND[c][0]).to_numpy(dtype=float)
    sd = sku.category.map(lambda c: MARGIN_BAND[c][1]).to_numpy(dtype=float)
    margin = np.clip(rng.normal(mu, sd), 22, 82)
    sku["unit_cost"] = np.round(sku.list_price * (1 - margin / 100)).astype(int).clip(lower=5)
    sku_all.loc[is_cur, "unit_cost"] = sku["unit_cost"]
    write_table(out, "dim_sku", sku_all)
    m = (1 - sku.unit_cost / sku.list_price) * 100
    print(f"  re-costed {len(sku)} SKUs · margin {m.min():.0f}-{m.max():.0f}% (sd {m.std():.1f})")
    print(sku.assign(margin=m).groupby("category").margin.mean().round(1).to_string())
    cost = dict(zip(sku.sku_id, sku.unit_cost))

    # markdown targets: drop SKUs past range end, and occasion stock post-occasion
    drop = read_table(out, "dim_drop")
    bridge = read_table(out, "bridge_drop_sku").merge(
        drop[["drop_id", "range_end_date"]], on="drop_id")
    clear_from = bridge.groupby("sku_id").range_end_date.min().to_dict()
    occ_tag = dict(zip(sku.sku_id, sku.occasion_tag))
    dim_date = pd.read_parquet(out / "dim_date.parquet")
    post_occ = dict(zip(dim_date.date,
                        np.where(dim_date.days_to_occasion.fillna(-999) > 0,
                                 dim_date.occasion_code.fillna(""), "")))

    def markdown_rate(dates, skus, rand):
        """Discount fraction per line. Heavier once stock is past its clock."""
        r = np.where(rand < 0.12, 0.05 + rand * 1.2, 0.0)          # routine promo
        clear = np.array([1 if (s in clear_from and str(d) > str(clear_from[s])) else 0
                          for d, s in zip(dates, skus)])
        stale = np.array([1 if (occ_tag.get(s) and occ_tag.get(s) == post_occ.get(d, "")) else 0
                          for d, s in zip(dates, skus)])
        heavy = (clear | stale).astype(bool)
        r = np.where(heavy & (rand < 0.62), 0.25 + rand * 0.45, r)
        return np.clip(r, 0, 0.6)

    # ── 2. recompute cogs + discount on sales_sku_day ────────────────────────
    ssd = pd.read_parquet(out / "sales_sku_day.parquet")
    ssd["cogs_inr"] = (ssd.units * ssd.sku_id.map(cost)).astype("int64")
    rand = rng.random(len(ssd))
    rate = markdown_rate(ssd.date.to_numpy(), ssd.sku_id.to_numpy(), rand)
    ssd["discount_inr"] = (ssd.gross_sales_inr * rate).round(0).astype("int64")
    ssd["net_sales_inr"] = (ssd.gross_sales_inr - ssd.discount_inr).astype("int64")
    _categorize(ssd, ["date", "store_id", "sku_id"])
    ssd.to_parquet(out / "sales_sku_day.parquet", index=False)
    print(f"  sales_sku_day recosted ({len(ssd):,} rows)")

    # ── 3. sales_line: allocate each SKU-day's discount across its lines ─────
    # The line fact must sum to the published SKU-day fact cell by cell — the
    # Sales aggregates are derived from sales_sku_day (derived_sales.py), so a
    # bill-level answer and a board figure have to come from the same money.
    # Until 9-Sep-2026 this step drew a SECOND markdown rate per line from the
    # rng, which matched sales_sku_day only in expectation: network discount
    # was 0.25% off and individual store-days up to 13%. Now the cell's
    # discount_inr is split across its lines pro rata to line gross, with
    # largest-remainder rounding so every (date, store, sku) sums exactly.
    # units, gross and cogs already agree by construction (the baskets are a
    # partition of the cell's units at list price and unit_cost).
    cell = ssd[["date", "store_id", "sku_id", "discount_inr"]].rename(columns={"discount_inr": "_cell_disc"})
    tot = 0
    for f in sorted(glob.glob(str(out / "sales_line" / "*.parquet"))):
        sl = pd.read_parquet(f)
        sl["cogs_inr"] = (sl.qty * sl.sku_id.map(cost)).astype("int64")
        sl = sl.merge(cell, on=["date", "store_id", "sku_id"], how="left", validate="many_to_one")
        if sl["_cell_disc"].isna().any():
            raise SystemExit(f"{f}: lines whose (date, store, sku) has no sales_sku_day row")
        key = [sl.date, sl.store_id, sl.sku_id]
        cell_gross = sl.gross_sales_inr.groupby(key).transform("sum")
        exact = sl["_cell_disc"] * sl.gross_sales_inr / cell_gross
        base = np.floor(exact)
        short = (sl["_cell_disc"] - base.groupby(key).transform("sum")).astype("int64")
        # rank lines within the cell by leftover fraction, largest first; the
        # first `short` of them take one extra rupee each
        order = (exact - base).groupby(key).rank(method="first", ascending=False)
        sl["discount_inr"] = (base + (order <= short)).astype("int64")
        sl["net_sales_inr"] = (sl.gross_sales_inr - sl.discount_inr).astype("int64")
        sl = sl.drop(columns=["_cell_disc"])
        sl.to_parquet(f, index=False)
        tot += len(sl)
    print(f"  sales_line discount allocated from sales_sku_day ({tot:,} rows across {len(glob.glob(str(out/'sales_line'/'*.parquet')))} parts)")

    # ── 4. does margin actually move now? ────────────────────────────────────
    d = ssd.groupby("date", as_index=False).agg(
        net=("net_sales_inr", "sum"), cogs=("cogs_inr", "sum"), gross=("gross_sales_inr", "sum"))
    d["gm"] = (1 - d.cogs / d.net) * 100
    d["disc"] = d.gross.rsub(d.net).abs() / d.gross * 100
    print(f"\n  daily gross margin: {d.gm.min():.1f}-{d.gm.max():.1f}%  sd {d.gm.std():.2f}pp  (was sd 0.18)")
    print(f"  daily discount:     {d.disc.min():.1f}-{d.disc.max():.1f}%  sd {d.disc.std():.2f}pp  (was sd 0.09)")


if __name__ == "__main__":
    main()
