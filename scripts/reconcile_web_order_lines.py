"""
Re-reconcile fact_order_line's money to sales_sku_day's web rows, in place.

Why (28-Sep-2026): gen_web_flow.py::gen_order_lines ties fact_order_line to
sales_sku_day (store_id='web') per date — units, gross, discount, cogs. Later
fix_margins.py rewrote discount and cogs on sales_sku_day, and gen_web_flow.py
was never re-run (it was not in regenerate_universe.py's chain). Units and gross
still matched on every day, but discount and cogs did not on all 540 days, so the
Web Flow board read web net sales ₹14.9L for 2026-08-08 while the Sales board
read ₹11.6L for the same orders.

This script re-derives ONLY the money columns that depend on sales_sku_day's
discount/cogs. It does not re-run gen_web_flow.py (that would redraw every
order, basket and web event from the rng). Order ids, lines, quantities, gross,
timestamps, refund flags and every identity column are left exactly as they
are; fact_web_event and its item/bridge tables are not read or written.

Per date, like gen_order_lines:
  discount_inr     _money_reconcile(current discount_inr, web discount total),
                   capped at the line's gross. Any rupees the cap removes are
                   re-spread over the uncapped lines with the same function
                   until the date ties out exactly.
  cogs_inr         qty × dim_sku.unit_cost (the current, re-costed catalogue —
                   what gen_order_lines computes before reconciling), then
                   _money_reconcile to the web cogs total.
  net_sales_inr    gross − discount
  refund_value_inr the refunded lines' per-unit net, same formula as
                   gen_order_lines (refunded_quantity unchanged).

Then native_sales_hourly is re-derived from the new fact_order_line with
gen_web_flow.gen_native_sales_hourly. fact_returns (gen_returns.py) and
fact_meta_ad_day (gen_meta_ads.py) read fact_order_line's refund value and net
sales and must be re-run after this — regenerate_universe.py does that.

Deterministic: no rng.

Run: python scripts/reconcile_web_order_lines.py --data <dir> [--out <dir>]
     (--out defaults to --data; never point it at data/v3 directly — use
     regenerate_universe.py, which runs this into a scratch copy)
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from _tables import read_table
from gen_web_flow import _money_reconcile, gen_native_sales_hourly


def log(m): print(m, flush=True)


def _capped_reconcile(raw: np.ndarray, target: int, cap: np.ndarray) -> np.ndarray:
    """_money_reconcile to `target`, with every line inside [0, cap] (cap = its gross).

    gen_order_lines capped with np.minimum AFTER reconciling, which only holds
    the total while the scale factor is small. Discount now runs ~17% of web
    gross (it was ~2% when gen_web_flow.py last ran), so lines can overshoot
    their gross; and on the early days, where the web discount is ~0.4% of
    gross, the rounding residual _money_reconcile puts on its largest line can
    exceed that line and go negative. A line that hits either bound is pinned
    there and the rupees are re-spread over the rest until the total is exact."""
    raw = raw.astype("float64")
    cap = cap.astype("int64")
    if target > int(cap.sum()):
        raise ValueError(f"discount target {target} exceeds the date's gross {int(cap.sum())}")
    out = np.zeros(len(raw), dtype="int64")
    free = np.ones(len(raw), dtype=bool)
    remaining = target
    while remaining != 0:
        if not free.any():
            raise ValueError("no uncapped line left to carry the discount residual")
        weights = raw[free] if raw[free].sum() > 0 else cap[free].astype("float64")
        add = _money_reconcile(weights, remaining)
        trial = out[free] + add
        pinned = (trial > cap[free]) | (trial < 0)
        trial = np.clip(trial, 0, cap[free])
        remaining -= int(trial.sum() - out[free].sum())
        out[free] = trial
        idx = np.flatnonzero(free)
        free[idx[pinned]] = False
    return out


def _write_like(df: pd.DataFrame, path: Path, like: Path) -> None:
    """Write with the schema the table already has on disk (when it has one), so a
    money-only change does not also flip string -> large_string (pandas 3's default)."""
    if like.exists():
        schema = pq.read_schema(like)
        pq.write_table(pa.Table.from_pandas(df, schema=schema, preserve_index=False), path)
    else:
        df.to_parquet(path, index=False)


def reconcile(fol: pd.DataFrame, ssd: pd.DataFrame, sku: pd.DataFrame) -> pd.DataFrame:
    fol = fol.copy()
    web = ssd[ssd.store_id == "web"].copy()
    web["_d"] = pd.to_datetime(web.date.astype(str)).dt.strftime("%Y-%m-%d")
    targets = web.groupby("_d").agg(gross=("gross_sales_inr", "sum"), units=("units", "sum"),
                                    disc=("discount_inr", "sum"), cogs=("cogs_inr", "sum"))
    cost = sku.set_index(sku.sku_id.astype(str))["unit_cost"]

    day = pd.to_datetime(fol.order_date.astype(str)).dt.strftime("%Y-%m-%d").to_numpy()
    base_cogs = (fol.ordered_quantity * fol.sku_id.astype(str).map(cost).fillna(0)).round()

    disc = fol.discount_inr.to_numpy().copy()
    cogs = fol.cogs_inr.to_numpy().copy()
    gross = fol.gross_sales_inr.to_numpy()
    qty = fol.ordered_quantity.to_numpy()
    base_cogs = base_cogs.to_numpy()
    missing = sorted(set(day) - set(targets.index))
    if missing:
        raise SystemExit(f"{len(missing)} fact_order_line date(s) have no web sales_sku_day rows: {missing[:5]}")

    order = np.argsort(day, kind="stable")
    bounds = np.flatnonzero(np.r_[True, day[order][1:] != day[order][:-1], True])
    for a, b in zip(bounds[:-1], bounds[1:]):
        idx = order[a:b]
        t = targets.loc[day[idx[0]]]
        # the rows this script leaves alone must already agree, or the fix is not the fix
        if int(gross[idx].sum()) != int(t.gross) or int(qty[idx].sum()) != int(t.units):
            raise SystemExit(f"{day[idx[0]]}: units/gross no longer tie to sales_sku_day — "
                             "fact_order_line needs a full gen_web_flow.py run, not a money reconcile")
        disc[idx] = _capped_reconcile(disc[idx], int(t.disc), gross[idx])
        cogs[idx] = _money_reconcile(base_cogs[idx], int(t.cogs))

    fol["discount_inr"] = disc.astype("int64")
    fol["cogs_inr"] = cogs.astype("int64")
    fol["net_sales_inr"] = (fol.gross_sales_inr - fol.discount_inr).astype("int64")
    refunded = fol.refunded_quantity.to_numpy() > 0
    fol["refund_value_inr"] = np.where(
        refunded, (fol.net_sales_inr / fol.ordered_quantity.clip(lower=1)).round().astype("int64"), 0)
    return fol


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data/v3")
    ap.add_argument("--out", default=None, help="where to write (default: --data)")
    a = ap.parse_args()
    data = Path(a.data)
    out = Path(a.out) if a.out else data

    fol = pd.read_parquet(data / "fact_order_line.parquet")
    ssd = pd.read_parquet(data / "sales_sku_day.parquet",
                          columns=["date", "store_id", "units", "gross_sales_inr", "discount_inr", "cogs_inr"])
    sku = read_table(data, "dim_sku")
    sku = sku[sku.is_current.astype(bool)]

    before = fol[["discount_inr", "cogs_inr", "net_sales_inr", "refund_value_inr"]].sum()
    new = reconcile(fol, ssd, sku)
    after = new[["discount_inr", "cogs_inr", "net_sales_inr", "refund_value_inr"]].sum()
    for c in before.index:
        log(f"  {c:17s} Rs {int(before[c]):>15,} -> Rs {int(after[c]):>15,}")

    nsh = gen_native_sales_hourly(new)
    _write_like(new, out / "fact_order_line.parquet", data / "fact_order_line.parquet")
    _write_like(nsh, out / "native_sales_hourly.parquet", data / "native_sales_hourly.parquet")
    log(f"wrote fact_order_line ({len(new):,}) and native_sales_hourly ({len(nsh):,}) to {out}")


if __name__ == "__main__":
    main()
