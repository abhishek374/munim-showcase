"""
Munim data model v3 — customer visits with type segmentation.

Derives `fact_customer_visit.parquet` from the sales_line partitions: one row per
(customer, day) with that day's identified sales and the customer's TYPE ON
THAT DAY, classified by the gap since their own previous purchase —

    first-time   first ever identified purchase
    Regular      previous purchase within 30 days
    Returning    more than 30 days since their previous purchase

The segment is a property of the visit, not the customer: the same person can
be first-time on the 2nd and Regular on the 20th, which is why customer mix
does not add to 100% on any window longer than a day (the board card's legend
says exactly this).

This file was missing from the original handoff bundle — the sales board's
customer card read it but nothing committed produced it (it was
`_customer_visits.parquet` until 8-Sep-2026, when it was promoted to a
first-class fact; `customer_visits` still resolves as an alias in v3._FILES).

Run it on the PUBLISHED `sales_line/` partitions (data/v3, since 9-Sep-2026) or
on a scratch directory that has been through the whole chain — gen_facts.py
AND fix_margins.py. gen_facts.py alone writes the pre-fix discount, and a visit
fact derived from that was ~19% high on spend for a day short of a month
(published 8-Sep as a rename, rebuilt 9-Sep). See
docs/features/derived-sales-tables.md, "Regenerating the universe".

Run: python gen_customer_visits.py --out out    (~15s on the 4.8M-line fact)
"""
from __future__ import annotations

import argparse, glob
from pathlib import Path

import pandas as pd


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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="out")
    out = Path(ap.parse_args().out)

    parts = sorted(glob.glob(str(out / "sales_line" / "*.parquet")))
    if not parts:
        raise SystemExit(f"no sales_line partitions under {out}")
    sl = pd.concat(
        [pd.read_parquet(f, columns=["date", "store_id", "customer_id", "net_sales_inr"]) for f in parts],
        ignore_index=True,
    )
    sl = sl[sl.customer_id.notna()]

    cv = (
        sl.groupby(["customer_id", "date"], as_index=False)
        .agg(sales=("net_sales_inr", "sum"))
        .sort_values(["customer_id", "date"])
    )
    d = pd.to_datetime(cv.date)
    prev = d.groupby(cv.customer_id).shift(1)
    gap = (d - prev).dt.days
    cv["seg"] = "First-time"
    cv.loc[gap.notna() & (gap <= 30), "seg"] = "Regular"
    cv.loc[gap.notna() & (gap > 30), "seg"] = "Returning"

    cv = cv[["customer_id", "date", "sales", "seg"]]
    _categorize(cv, ["customer_id", "date", "seg"])
    cv.to_parquet(out / "fact_customer_visit.parquet", index=False)
    n = len(cv)
    print(f"fact_customer_visit {n:,} rows | " + " ".join(
        f"{k}={v:,}" for k, v in cv.seg.value_counts().items()))


if __name__ == "__main__":
    main()
