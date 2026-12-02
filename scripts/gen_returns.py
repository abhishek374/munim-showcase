"""
Munim data model v3 — fact_returns (reverse logistics).

Databricks' retail reference model has a first-class returns fact; Munim didn't
until now — only refunded_quantity/refund_value_inr columns bolted onto
fact_order_line, no reason, no disposition, no reverse-logistics economics.
This script adds fact_returns without creating a second, disagreeing
computation of "how much was refunded."

RECONCILIATION DECISION (read before changing the refund rate):
fact_order_line.refunded_quantity / refund_value_inr are already the
committed, reconciled record of which lines were refunded and for how much
(gen_web_flow.py::gen_order_lines, flat 2% per-line draw at generation time).
Those columns are NOT recomputed here. fact_returns is built by reading the
ALREADY-REFUNDED lines out of the committed fact_order_line.parquet and
elaborating each one with the attributes that make it a real returns fact —
return_date, reason_code, disposition — while copying qty/refund_value_inr
across unchanged. This is a one-way derivation (fact_order_line → fact_returns),
so the two tables cannot disagree by construction: SUM(fact_returns.qty) and
SUM(fact_returns.refund_value_inr), grouped any way you like, tie out exactly
to fact_order_line's own refunded_quantity/refund_value_inr totals for the
same rows. fact_order_line.parquet itself is untouched by this script (byte
identical before/after) — no downstream table that already reconciles against
it (native_sales_hourly, agg_trading_day, etc.) is put at risk.

ON THE RETURN RATE ITSELF: fact_order_line's existing flag implies a return
rate of ~5.3% of orders / ~2.0% of line value / ~2.0% of GMV — well below the
15-30% often quoted for FASHION e-commerce. That generic figure is driven by
apparel fit/size uncertainty. PilotStore's actual catalogue (dim_sku.csv) is
NOT apparel — it's non-apparel gifting/lifestyle merchandise (Drinkware,
Candles & Fragrance, Stationery & Diaries, Home Decor, Bags & Totes, Greeting
Cards, Plushies & Soft Toys, DIY & Craft Kits): no sizes, no fit. Real-world
return rates for that kind of general-merchandise/gifting catalogue run
low-single-digit to low-teens, not 20-30% — so ~5% of orders is plausible for
THIS business, not an under-count that needs correcting up to the apparel
benchmark. We deliberately do not inflate it here: doing so would mean
inventing a second, independent "was this refunded" computation that could
disagree with the one already baked into fact_order_line — precisely the
failure mode the one-computation rule exists to prevent.

Run: python gen_returns.py --data data/v3
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

SEED = 20260903

# Reason mix grounded in PilotStore's non-apparel gifting catalogue: no
# size/fit issues (the #1 apparel-return driver), so "changed_mind" (a large
# share of this catalogue ships as gifts, and gift recipients/buyers change
# their mind) and "quality" (damage/manufacturing defect) dominate; wrong_item
# is ordinary fulfillment error; size_issue is rare but not zero (drinkware
# capacity / bag dimensions can still disappoint) ; other is a catch-all.
REASON_WEIGHTS: dict[str, float] = {
    "changed_mind": 0.34,
    "quality": 0.28,
    "wrong_item": 0.18,
    "size_issue": 0.08,
    "other": 0.12,
}

# Disposition conditioned on reason_code — an item back for a quality defect
# is mostly written off or sent back to the vendor for credit; an item back
# because the customer changed their mind, got the wrong item, or was
# unhappy with size is almost always still sellable (restock).
DISPOSITION_BY_REASON: dict[str, dict[str, float]] = {
    "quality":      {"restock": 0.05, "writeoff": 0.55, "rtv": 0.40},
    "wrong_item":   {"restock": 0.85, "writeoff": 0.05, "rtv": 0.10},
    "changed_mind": {"restock": 0.90, "writeoff": 0.05, "rtv": 0.05},
    "size_issue":   {"restock": 0.80, "writeoff": 0.10, "rtv": 0.10},
    "other":        {"restock": 0.60, "writeoff": 0.25, "rtv": 0.15},
}


# The on-disk schema, pinned: fact_order_line's ids are category dtype (and pandas 3
# writes str as large_string), neither of which fact_returns has ever carried.
SCHEMA = pa.schema([(c, pa.string()) for c in (
    "return_id", "order_id", "line_item_id", "sku_id", "store_id",
    "return_date", "reason_code", "disposition")] + [("qty", pa.int64()), ("refund_value_inr", pa.int64())])


def log(m): print(m, flush=True)


def gen_returns(fol: pd.DataFrame, rng: np.random.Generator) -> pd.DataFrame:
    """Derive fact_returns from the already-refunded lines in fact_order_line.
    Every qty/refund_value_inr value is copied across unchanged (see module
    docstring) — only the new attributes (return_date, reason_code,
    disposition) are generated here."""
    returned = fol[fol.refunded_quantity > 0].copy().reset_index(drop=True)
    n = len(returned)
    if n == 0:
        return pd.DataFrame(columns=[
            "return_id", "order_id", "line_item_id", "sku_id", "store_id",
            "return_date", "reason_code", "disposition", "qty", "refund_value_inr",
        ])

    max_date = pd.Timestamp(fol.order_date.max())

    # Return latency: right-skewed, most returns land 1-2 weeks after the
    # order, a long tail out to a month. Clipped to [1, 30] days, then the
    # resulting date is clipped again to the dataset's own "today" (max
    # order_date) — a return can't be logged after the synthetic universe
    # ends, and orders placed right at the edge of the window are naturally
    # under-represented (right-censored), same as real returns data would be.
    latency_days = np.clip(rng.gamma(2.0, 4.0, n), 1, 30).round().astype(int)
    return_ts = returned.order_created_at + pd.to_timedelta(latency_days, unit="D")
    return_ts = return_ts.clip(upper=max_date)
    returned["return_date"] = return_ts.dt.date.astype(str)

    reasons = list(REASON_WEIGHTS.keys())
    reason_probs = np.array(list(REASON_WEIGHTS.values()))
    returned["reason_code"] = rng.choice(reasons, size=n, p=reason_probs)

    disposition = np.empty(n, dtype=object)
    for reason, probs in DISPOSITION_BY_REASON.items():
        mask = returned.reason_code.to_numpy() == reason
        k = int(mask.sum())
        if k == 0:
            continue
        disposition[mask] = rng.choice(list(probs.keys()), size=k, p=list(probs.values()))
    returned["disposition"] = disposition

    returned["store_id"] = "web"  # fact_order_line is web-channel only today (see schema.ts note)
    returned["qty"] = returned.refunded_quantity
    # refund_value_inr copied as-is — see module docstring, this is the point of the reconciliation.

    returned["return_id"] = [f"rt{i:08d}" for i in range(n)]

    return returned[[
        "return_id", "order_id", "line_item_id", "sku_id", "store_id",
        "return_date", "reason_code", "disposition", "qty", "refund_value_inr",
    ]]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data/v3")
    a = ap.parse_args()
    data = Path(a.data)
    rng = np.random.default_rng(SEED)

    log("loading fact_order_line (source of the already-refunded lines)…")
    fol = pd.read_parquet(data / "fact_order_line.parquet")

    log("generating fact_returns (derived from fact_order_line's refund columns, not re-randomized)…")
    fr = gen_returns(fol, rng)

    n_orders = fol.order_id.nunique()
    n_orders_returned = fr.order_id.nunique()
    total_net = fol.net_sales_inr.sum()
    total_refund = fr.refund_value_inr.sum()
    log(f"  fact_returns {len(fr):,} rows | {n_orders_returned:,}/{n_orders:,} orders "
        f"({n_orders_returned / n_orders * 100:.2f}%) have >=1 return")
    log(f"  refund value {total_refund:,} / net sales {total_net:,} "
        f"({total_refund / total_net * 100:.2f}%)")
    log(f"  reason_code mix:\n{fr.reason_code.value_counts(normalize=True).round(3).to_string()}")
    log(f"  disposition mix:\n{fr.disposition.value_counts(normalize=True).round(3).to_string()}")

    log("writing parquet…")
    fr = fr.astype({"order_id": str, "sku_id": str})
    pq.write_table(pa.Table.from_pandas(fr, schema=SCHEMA, preserve_index=False), data / "fact_returns.parquet")
    log("done.")


if __name__ == "__main__":
    main()
