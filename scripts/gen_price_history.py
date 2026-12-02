"""
Munim data model v3 — price-change history (fact_price_change).

Databricks retail reference-model gap-check (2026-09-03): products/dim_sku only
ever carried the CURRENT mrp/list_price/unit_cost — no record of markdowns or
cost changes over time, so no markdown-effectiveness or margin-erosion-over-
time metric was possible. This script backfills a minimal, per-event audit
trail: one row per (sku, price_type, point in time) price change.

Deliberately NOT the same mechanism as dim_sku's own SCD2 versioning (a
parallel, separate change closes out old dim_sku rows with valid_to/is_current
when a TRACKED ATTRIBUTE changes and inserts a new current row — a coarse
"what did this SKU look like at each version" snapshot). fact_price_change is
finer-grained and price-specific: every individual price point over time,
independent of whether dim_sku happens to version around it. The two are
DESIGNED to be consistent, not merged into one mechanism, and this script has
no dependency on the SCD2 work landing first:

  Consistency rule: dim_sku today carries exactly ONE row per SKU (is_current=
  true for all 120 rows, valid_from=2025-02-01 — no price-version history has
  accumulated on that table yet). That one row is therefore the ground truth
  for "what this SKU's price is/was" at every point covered by this dataset.
  Every price-change CHAIN this script generates is built backwards from and
  reconciles forward to dim_sku's CURRENT mrp/list_price/unit_cost — a
  markdown or promotional cut is always paired with a later revert back to
  the catalogue value, and a cost increase's final step always lands exactly
  on the current unit_cost. So at the dataset's "today", dim_sku's row is
  always what price_history's own latest event per (sku, price_type) implies
  — the two can never disagree — without this script writing to dim_sku at
  all. If/when the SCD2 branch lands and dim_sku starts carrying real
  historical ROWS, that valid_from/valid_to spine and this event log describe
  the SAME price history from two grains; reconciling them precisely is a
  follow-up, not something to guess at here.

Four price_type values share one table (mrp, list_price, unit_cost) rather
than three, matching how dim_sku itself carries all three as sibling columns
on one row — a question about "any price change" is one table scan, not a
union of three.

Events, mixed per SKU (independent per price_type — a SKU can get any
combination):
  • unit_cost   — 0-2 supplier cost increases (reason=cost_increase), each a
    real step up; the last one lands exactly on today's unit_cost. No revert
    — costs don't get cheaper again in this model.
  • mrp         — an end-of-season markdown + revert pair (reason=
    seasonal_markdown), anchored to a real post-Diwali/Christmas/Rakhi
    clearance window, OR a rare launch-time data-entry correction (reason=
    correction). At most one of these per SKU.
  • list_price  — a short promotional cut + revert pair (reason=promotional),
    anchored to a real occasion sale window, independent of the mrp chain.

markdown_depth_pct is baked in ONCE here (derive-once-read-many, the same
discipline reader.py's stock_value_inr and campaigns' incremental_lift_pp
follow): populated only on the DOWN leg of a seasonal_markdown/promotional
pair, null everywhere else, so the semantic layer's markdown_depth and
effective_discount_pct metrics are both a plain filtered AVG() over this one
column — never two independent re-derivations of "how deep was the cut".

Run: python gen_price_history.py --data data/v3
"""
from __future__ import annotations

import argparse
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import read_table

SEED = 20260903

# ── Real-anchored windows within the dataset's own history (2025-02-01 →
# dataset "today") — same occasions gen_dimensions.py's OCCASIONS table uses,
# picked here only for the ones that plausibly drive a gifting retailer's own
# markdown/promo calendar (post-festival clearance; occasion-eve sales). ──────
SEASONAL_MARKDOWN_WINDOWS = [
    date(2025, 8, 20),   # post-Raksha Bandhan clearance
    date(2025, 11, 5),   # post-Diwali clearance
    date(2026, 1, 5),    # post-Christmas/New Year clearance
]
PROMO_WINDOWS = [
    date(2025, 2, 3),    # Valentine's sale
    date(2025, 6, 10),   # Father's Day sale
    date(2025, 8, 10),   # Independence Day sale
    date(2026, 2, 3),    # Valentine's sale (year 2)
]


def log(msg: str) -> None:
    print(msg, flush=True)


def _windows_in_range(candidates: list[date], start: date, end: date) -> list[date]:
    return [d for d in candidates if start <= d <= end]


def _round_price(v: float) -> float:
    """Match dim_sku's own xx9 sticker-pricing convention."""
    return float(int(round(v / 10.0)) * 10 - 1) if v >= 20 else round(v, 2)


def gen_price_history(sku: pd.DataFrame, today: date, rng: np.random.Generator) -> pd.DataFrame:
    rows: list[dict] = []
    seq = 0

    def next_id() -> str:
        nonlocal seq
        seq += 1
        return f"pch-{seq:05d}"

    def emit(sku_id, changed_at, price_type, old_v, new_v, reason, markdown_leg=False):
        old_v, new_v = float(old_v), float(new_v)
        pct = round((new_v - old_v) / old_v * 100, 2) if old_v else None
        rows.append(dict(
            price_change_id=next_id(),
            sku_id=sku_id,
            changed_at=changed_at,
            price_type=price_type,
            old_value=round(old_v, 2),
            new_value=round(new_v, 2),
            price_change_pct=pct,
            markdown_depth_pct=round(-pct, 2) if (markdown_leg and pct is not None and pct < 0) else None,
            reason=reason,
        ))

    for r in sku.itertuples(index=False):
        sku_id = r.sku_id
        launch = r.launch_date if isinstance(r.launch_date, date) else pd.Timestamp(r.launch_date).date()
        window_start = max(launch, date(2025, 2, 1))
        # Leave a realistic gap before "today" so days_since_last_price_change
        # has genuine spread instead of every SKU reading ~0.
        buffer_days = int(rng.integers(5, 75))
        window_end = today - timedelta(days=buffer_days)
        if window_end <= window_start:
            continue  # launched too recently for any recorded history

        current_mrp = float(r.mrp)
        current_list = float(r.list_price)
        current_cost = float(r.unit_cost)
        span_days = (window_end - window_start).days

        # ── unit_cost: 0-2 supplier cost increases, last step lands on today's
        # unit_cost exactly. ─────────────────────────────────────────────────
        n_cost = rng.choice([0, 1, 2], p=[0.55, 0.32, 0.13])
        if n_cost:
            offsets = sorted(rng.integers(0, max(span_days, 1), size=int(n_cost)))
            dates = [window_start + timedelta(days=int(o)) for o in offsets]
            # Walk BACKWARDS from the current cost so the final step always
            # equals current_cost exactly, then re-order chronologically.
            value = current_cost
            steps = []
            for _ in range(int(n_cost)):
                bump = rng.uniform(0.04, 0.12)
                prev = value / (1 + bump)
                steps.append((prev, value))
                value = prev
            steps.reverse()
            for (old_v, new_v), d in zip(steps, dates):
                emit(sku_id, d, "unit_cost", old_v, new_v, "cost_increase")

        # ── mrp: at most one of {seasonal markdown+revert pair, launch
        # correction}. ───────────────────────────────────────────────────────
        mrp_kind = rng.choice(["none", "seasonal_markdown", "correction"], p=[0.55, 0.32, 0.13])
        if mrp_kind == "seasonal_markdown":
            wins = _windows_in_range(SEASONAL_MARKDOWN_WINDOWS, window_start, window_end - timedelta(days=14))
            if wins:
                d0 = wins[int(rng.integers(0, len(wins)))]
                depth = rng.uniform(0.12, 0.32)
                discounted = _round_price(current_mrp * (1 - depth))
                revert_gap = int(rng.integers(14, 70))
                d1 = min(d0 + timedelta(days=revert_gap), window_end)
                if d1 > d0 and discounted < current_mrp:
                    emit(sku_id, d0, "mrp", current_mrp, discounted, "seasonal_markdown", markdown_leg=True)
                    emit(sku_id, d1, "mrp", discounted, current_mrp, "seasonal_markdown")
        elif mrp_kind == "correction":
            max_off = max(min(30, span_days), 1)
            d0 = window_start + timedelta(days=int(rng.integers(0, max_off)))
            err = round(current_mrp * rng.uniform(0.90, 1.10))
            if err != current_mrp:
                emit(sku_id, d0, "mrp", err, current_mrp, "correction")

        # ── list_price: independent short promotional cut + revert pair. ────
        promo_kind = rng.choice(["none", "promotional"], p=[0.78, 0.22])
        if promo_kind == "promotional":
            wins = _windows_in_range(PROMO_WINDOWS, window_start, window_end - timedelta(days=7))
            if wins:
                d0 = wins[int(rng.integers(0, len(wins)))]
                depth = rng.uniform(0.08, 0.20)
                discounted = _round_price(current_list * (1 - depth))
                gap = int(rng.integers(5, 21))
                d1 = min(d0 + timedelta(days=gap), window_end)
                if d1 > d0 and discounted < current_list:
                    emit(sku_id, d0, "list_price", current_list, discounted, "promotional", markdown_leg=True)
                    emit(sku_id, d1, "list_price", discounted, current_list, "promotional")

    out = pd.DataFrame(rows, columns=[
        "price_change_id", "sku_id", "changed_at", "price_type",
        "old_value", "new_value", "price_change_pct", "markdown_depth_pct", "reason",
    ])
    return out.sort_values(["sku_id", "changed_at", "price_change_id"]).reset_index(drop=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data/v3")
    a = ap.parse_args()
    data = Path(a.data)
    rng = np.random.default_rng(SEED)

    log("loading catalogue + dataset 'today'…")
    sku = read_table(data, "dim_sku")
    sku = sku[sku.is_current].copy()
    sku["launch_date"] = pd.to_datetime(sku["launch_date"]).dt.date

    # "Today" = the dataset's own latest tracked date (sales_sku_day is the
    # lightest ground-truth table carrying it) — same anchor every trailing-
    # window calc in this service uses, never wall-clock time.
    ssd = pd.read_parquet(data / "sales_sku_day.parquet")
    today = pd.to_datetime(ssd["date"]).max().date()
    log(f"  dataset today = {today}, {len(sku):,} current SKUs")

    log("generating fact_price_change…")
    ph = gen_price_history(sku, today, rng)
    log(f"  fact_price_change {len(ph):,} rows, "
        f"{ph.sku_id.nunique():,} SKUs with recorded history, "
        f"{ph.changed_at.min()} -> {ph.changed_at.max()}")
    by_reason = ph.reason.value_counts().to_dict()
    log(f"  by reason: {by_reason}")

    out_path = data / "fact_price_change.parquet"
    ph.to_parquet(out_path, index=False)
    log(f"written to {out_path.resolve()}")


if __name__ == "__main__":
    main()
