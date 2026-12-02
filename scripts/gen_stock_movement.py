"""
Munim data model v3 — stock_movement (append-only event ledger).

Databricks' retail reference model splits inventory into a real-time snapshot
(stock_position) plus an append-only MOVEMENT ledger (stock_ledger). Munim had
only the snapshot half (inventory_snapshot.parquet: qty_on_hand per SKU x
store x day) — every "why did stock change" question could only be answered
by inferring a delta between two snapshot rows, never by pointing at a
discrete event. This script adds the missing ledger half.

RECONCILIATION APPROACH — read this before touching the algorithm.
inventory_snapshot.parquet already exists and many boards/metrics depend on
its exact values (frozen_capital, dead_stock_value, GMROI, …). Regenerating it
from a from-scratch event simulation (Option B: ledger first, snapshot
derived) would risk perturbing numbers that a dozen other things already
reconcile against, for a "minimal ledger" add whose brief is explicitly
semantic-layer-only, no board changes. So this script takes Option A instead:
it DERIVES movement events FROM the snapshot's own day-over-day deltas, net
of the sales fact (sales_sku_day), so that by construction:

    SUM(stock_movement.qty for a store x sku, over any date window)
      == qty_on_hand(window end) - qty_on_hand(window start before the window)
         + SUM(sales_sku_day.units for that store x sku, same window)

i.e. every unit of "unexplained" day-over-day change (the part sales alone
doesn't account for) is attributed to a discrete movement event. This is
verified by an explicit self-check at the bottom of this script (RECONCILED
assertion) — it is not just claimed, it is proved against the actual parquet
files every time this script runs.

The generator that built inventory_snapshot (gen_facts.py) has exactly ONE
inbound mechanic per store x sku: a replenishment trigger (stock < 12 days
cover -> receive ~40 days cover), and no cross-store or shrinkage mechanic at
all — every store's column is computed fully independently. That means the
"required inflow" R for a store x sku x day (the day's residual after backing
out sales) is a real quantity with a real cause, but there is no way to prove
FROM the snapshot alone whether a particular inflow was "a receipt from the
warehouse" vs "a transfer from another store" vs "gross receipt partly
written off same day" — the snapshot doesn't carry that detail, by
construction (it never has for any real single-table snapshot; that is
exactly the gap a movement ledger exists to fill going forward). So this
script assigns event TYPES using a documented, seeded decomposition that:
  (a) is realistic (transfers are store-to-store, never involving web, which
      is fulfilled from a DC rather than another store's shelf);
  (b) is reconciliation-safe by construction — see the two decomposition
      tricks below — never by accident;
  (c) is clearly synthetic dressing on top of a real, derived quantity (R),
      not a second independent random ledger that could contradict the
      snapshot.

Two decomposition tricks make (a)+(b) both true:

  WRITEOFF shave — on a day with required inflow R > 0, emit gross receipt =
  R + w and writeoff = -w (w a small fraction of R — "some of what came in
  was damaged/rejected on arrival"). Net effect on that store x sku x day is
  still exactly R.

  TRANSFER pass-through — split a recipient's inflow into receipt=(R-T) and
  transfer_in=T, and inject a SELF-CANCELLING receipt=+T / transfer_out=-T
  pair at an unrelated donor store x sku x day (net effect on the donor is
  ZERO, so it never disturbs the donor's own required residual, whatever
  that is). This models a warehouse cross-dock: goods routed through another
  store's paperwork on the way to where they were needed, rather than the
  recipient's own DC allocation — a real pattern in multi-store retail.

KNOWN LIMITATION — writeoffs cannot be tied to genuinely DEAD stock. A
positive R only ever occurs when gen_facts.py's replenishment trigger fires
(stock < 12 days cover), which by construction only happens to SKUs that are
actively selling — checked empirically, of ~10k positive-R rows only 3 had
days_since_last_sale >= 20. True dead/aged stock never gets replenished, so
it never has a non-zero residual to carve a writeoff out of, and this script
will not invent one out of nothing (that would break reconciliation with the
snapshot, which shows truly dead stock as perfectly flat). Writeoffs here are
therefore modelled as receiving-side damage/rejects (plausible on their own
terms), NOT shrinkage of aged inventory. Giving PilotStore a "dead stock gets
written off" ledger phenomenon would need gen_facts.py's inventory block
itself to grow a shrinkage mechanic (e.g. a small periodic chance of writing
down aged stock, feeding back into the replenishment array) — a real pipeline
change, out of scope for this pass; flagged for follow-up.

`qty` is SIGNED (positive = stock increase, negative = decrease) for every
event_type, including `adjustment` — a cycle-count correction can go either
way, and a single signed column avoids a separate direction flag. `value_inr`
= qty * unit_cost, signed the same way; downstream metrics that want a
positive "value written off" figure take ABS() in the registry function
rather than in this table (see metrics/stock_movement.py).

The very first snapshot date per store x sku (2025-02-15, where
inventory_snapshot's own history starts) has no prior row to diff against —
that day's full pre-sale stock position is booked as a one-time opening
receipt (reason="opening balance"), the standard way a ledger bootstraps
against a snapshot that predates it.

Run: python gen_stock_movement.py --v3-dir data/v3 --out data/v3
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import read_table

SEED = 20260903  # independent stream from gen_facts.py's SEED — this script
                  # only reads gen_facts.py's OUTPUT, never its RNG state.

WRITEOFF_PROB = 0.05        # share of positive-R (replenishment) rows shaved by a writeoff
WRITEOFF_FRACTION = (0.05, 0.15)   # w as a fraction of R
WRITEOFF_REASONS = ["damaged in transit", "quality control reject", "warehouse handling damage"]
# NOTE on why writeoffs are NOT gated on aged/dead stock, unlike the docstring's
# first draft intuition: gen_facts.py's replenishment trigger (stock < 12 days
# cover) and "aged" (days_since_last_sale high) are near mutually exclusive in
# this dataset — a SKU only gets replenished BECAUSE it is selling, so a
# positive-R day almost never coincides with days_since_last_sale >= 30
# (checked empirically: of ~10k positive-R rows, 3 had days_since_last_sale
# >= 20). The underlying snapshot generator has no shrinkage/damage mechanic
# at all for genuinely dead stock — see the KNOWN LIMITATION note below.
# Writeoffs are instead carved out of receiving events regardless of SKU
# velocity ("damaged in transit" / "QC reject" on an inbound shipment), which
# is realistic on its own terms and — critically — still reconciliation-safe
# by construction (see the writeoff shave trick in the module docstring).

TRANSFER_PROB = 0.06        # share of (remaining) positive-R rows split as a transfer
TRANSFER_FRACTION = (0.20, 0.50)   # T as a fraction of R
ADJUSTMENT_REASON = "cycle-count correction (clip/rounding residual from the snapshot model)"

WEB_STORE_ID = "web"        # never a transfer donor or recipient — fulfilled from a
                             # DC, not by pulling stock off another store's shelf.


def log(m):
    print(m, flush=True)


def load_inputs(v3_dir: Path):
    inv = pd.read_parquet(v3_dir / "inventory_snapshot.parquet")
    ssd = pd.read_parquet(v3_dir / "sales_sku_day.parquet")[["date", "store_id", "sku_id", "units"]]
    store = read_table(v3_dir, "dim_store")
    phys_stores = sorted(store.loc[store.store_type == "physical", "store_id"].unique().tolist())
    return inv, ssd, phys_stores


def build_residuals(inv: pd.DataFrame, ssd: pd.DataFrame) -> pd.DataFrame:
    """One row per (store_id, sku_id, snapshot_date) carrying the required net
    inflow R for that day, plus the context (unit_cost, days_since_last_sale)
    event generation needs. R = delta(qty_on_hand) + units_sold — see module
    docstring for the identity this satisfies."""
    inv = inv.sort_values(["store_id", "sku_id", "snapshot_date"]).reset_index(drop=True)
    inv["sold"] = 0
    sold_idx = ssd.set_index(["store_id", "sku_id", "date"]).units
    inv = inv.set_index(["store_id", "sku_id", "snapshot_date"])
    inv["sold"] = sold_idx.reindex(inv.index).fillna(0).astype("int64")
    inv = inv.reset_index()

    g = inv.groupby(["store_id", "sku_id"], sort=False)
    inv["prev_qty"] = g["qty_on_hand"].shift(1)
    inv["is_first"] = inv["prev_qty"].isna()
    # Normal day: R = qty[t] - qty[t-1] + sold[t] (see docstring identity).
    inv["R"] = (inv["qty_on_hand"] - inv["prev_qty"].fillna(0) + inv["sold"]).astype("int64")
    # First day per (store, sku): no prior snapshot to diff against — book
    # the full pre-sale opening position as R (an opening-balance receipt).
    inv.loc[inv["is_first"], "R"] = (inv["qty_on_hand"] + inv["sold"]).astype("int64")
    return inv


def _pick_donor(rng: np.random.Generator, recipient: str, phys_stores: list[str]) -> str | None:
    others = [s for s in phys_stores if s != recipient]
    if not others:
        return None
    return others[rng.integers(0, len(others))]


def build_events(inv: pd.DataFrame, phys_stores: list[str]) -> pd.DataFrame:
    rng = np.random.default_rng(SEED)
    events: list[dict] = []

    def emit(store_id, sku_id, event_date, event_type, qty, unit_cost, counterparty=None, reason=None):
        qty = int(qty)
        if qty == 0:
            return
        events.append({
            "store_id": store_id,
            "sku_id": sku_id,
            "event_date": event_date,
            "event_type": event_type,
            "qty": qty,
            "unit_cost": int(unit_cost),
            "value_inr": int(qty * unit_cost),
            "counterparty_store_id": counterparty,
            "reason": reason,
        })

    cols = inv[["store_id", "sku_id", "snapshot_date", "R", "unit_cost",
                "days_since_last_sale", "is_first"]].itertuples(index=False)
    for r in cols:
        store_id, sku_id, d, R, unit_cost = r.store_id, r.sku_id, r.snapshot_date, r.R, r.unit_cost
        if r.is_first:
            emit(store_id, sku_id, d, "receipt", R, unit_cost, reason="opening balance")
            continue
        if R == 0:
            continue
        if R < 0:
            emit(store_id, sku_id, d, "adjustment", R, unit_cost, reason=ADJUSTMENT_REASON)
            continue

        # R > 0 — decide composition.
        roll = rng.random()
        if roll < WRITEOFF_PROB:
            frac = rng.uniform(*WRITEOFF_FRACTION)
            w = max(1, round(R * frac))
            emit(store_id, sku_id, d, "receipt", R + w, unit_cost)
            emit(store_id, sku_id, d, "writeoff", -w, unit_cost,
                 reason=WRITEOFF_REASONS[rng.integers(0, len(WRITEOFF_REASONS))])
        elif store_id != WEB_STORE_ID and store_id in phys_stores and roll < (WRITEOFF_PROB + TRANSFER_PROB):
            donor = _pick_donor(rng, store_id, phys_stores)
            if donor is None or R < 2:
                emit(store_id, sku_id, d, "receipt", R, unit_cost)
                continue
            frac = rng.uniform(*TRANSFER_FRACTION)
            T = max(1, min(R - 1, round(R * frac)))
            emit(store_id, sku_id, d, "receipt", R - T, unit_cost)
            emit(store_id, sku_id, d, "transfer_in", T, unit_cost, counterparty=donor,
                 reason="cross-dock: routed via donor store's inbound rather than a direct DC allocation")
            # Self-cancelling pass-through leg at the donor — net zero, so the
            # donor's own required residual for that (sku, day) is untouched.
            emit(donor, sku_id, d, "receipt", T, unit_cost)
            emit(donor, sku_id, d, "transfer_out", -T, unit_cost, counterparty=store_id,
                 reason="cross-dock: forwarded to a store with unmet demand rather than shelved here")
        else:
            emit(store_id, sku_id, d, "receipt", R, unit_cost)

    out = pd.DataFrame(events)
    out = out.sort_values(["event_date", "store_id", "sku_id"]).reset_index(drop=True)
    out.insert(0, "event_id", "mv" + out.index.astype(str))
    return out[["event_id", "store_id", "sku_id", "event_date", "event_type", "qty",
                "unit_cost", "value_inr", "counterparty_store_id", "reason"]]


def reconcile_or_die(events: pd.DataFrame, inv: pd.DataFrame):
    """Prove the identity in the module docstring holds for every (store, sku)
    — not just claim it. Fails loudly (AssertionError) rather than shipping a
    ledger that silently disagrees with the snapshot it's supposed to explain."""
    ledger_net = events.groupby(["store_id", "sku_id"], as_index=False).qty.sum() \
        .rename(columns={"qty": "ledger_net"})

    # Reconstruct required total inflow directly: sum(R) per (store, sku) is
    # exactly what ledger_net must equal, by the per-row identity R already
    # satisfies (this checks the GROUPBY/emit path did not drop or double any
    # row, i.e. the ledger is a faithful materialisation of R, not just that
    # R itself telescopes correctly).
    want = inv.groupby(["store_id", "sku_id"], as_index=False).R.sum().rename(columns={"R": "want_net"})
    chk = want.merge(ledger_net, on=["store_id", "sku_id"], how="outer").fillna(0)
    bad = chk[chk.want_net != chk.ledger_net]
    if len(bad):
        raise AssertionError(
            f"stock_movement does not reconcile for {len(bad)} (store, sku) pairs, e.g.\n"
            f"{bad.head(5).to_string(index=False)}"
        )
    log(f"  RECONCILED: ledger net qty == snapshot-implied residual for all "
        f"{len(chk):,} (store, sku) pairs")

    # Second, independent check: telescoping the ledger + sales against the
    # snapshot's own start/end on-hand values must reproduce qty_on_hand
    # exactly, for a handful of spot-checked pairs (belt and braces on the
    # groupby-level check above).
    sample = chk.sample(n=min(25, len(chk)), random_state=1)
    ssd_units = pd.read_parquet(V3_DIR_FOR_CHECK / "sales_sku_day.parquet")[
        ["date", "store_id", "sku_id", "units"]]
    for _, row in sample.iterrows():
        s, k = row.store_id, row.sku_id
        snap = inv[(inv.store_id == s) & (inv.sku_id == k)].sort_values("snapshot_date")
        if snap.empty:
            continue
        first_date, last_date = snap.snapshot_date.iloc[0], snap.snapshot_date.iloc[-1]
        end_qty = int(snap.qty_on_hand.iloc[-1])
        ev = events[(events.store_id == s) & (events.sku_id == k) &
                    (events.event_date > first_date) & (events.event_date <= last_date)]
        sales_after_open = ssd_units[(ssd_units.store_id == s) & (ssd_units.sku_id == k) &
                                      (ssd_units.date > first_date) & (ssd_units.date <= last_date)].units.sum()
        opening_leg = events[(events.store_id == s) & (events.sku_id == k) &
                              (events.event_date == first_date) & (events.reason == "opening balance")]
        open_qty = int(opening_leg.qty.sum()) if len(opening_leg) else 0
        sold_day0 = ssd_units[(ssd_units.store_id == s) & (ssd_units.sku_id == k) &
                               (ssd_units.date == first_date)].units.sum()
        reconstructed = open_qty - sold_day0 + ev.qty.sum() - sales_after_open
        if reconstructed != end_qty:
            raise AssertionError(
                f"telescoped reconstruction mismatch for {s}/{k}: "
                f"reconstructed={reconstructed} vs snapshot end_qty={end_qty}"
            )
    log(f"  spot-telescope check passed for {len(sample)} sampled (store, sku) pairs")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--v3-dir", default="data/v3")
    ap.add_argument("--out", default="data/v3")
    args = ap.parse_args()

    v3_dir = Path(args.v3_dir)
    out_dir = Path(args.out)
    global V3_DIR_FOR_CHECK
    V3_DIR_FOR_CHECK = v3_dir

    log("loading inventory_snapshot + sales_sku_day + dim_store…")
    inv, ssd, phys_stores = load_inputs(v3_dir)
    log(f"  inventory_snapshot {len(inv):,} rows, sales_sku_day {len(ssd):,} rows, "
        f"{len(phys_stores)} physical stores")

    log("computing required daily net inflow (R) per store x sku…")
    inv_r = build_residuals(inv, ssd)
    n_nonzero = int((inv_r.R != 0).sum())
    log(f"  {n_nonzero:,} / {len(inv_r):,} store x sku x day rows have a non-zero residual")

    log("generating movement events (receipt / transfer / writeoff / adjustment)…")
    events = build_events(inv_r, phys_stores)
    log(f"  {len(events):,} events")
    log(events.event_type.value_counts().to_string())

    log("reconciling ledger against the snapshot (must hold exactly)…")
    reconcile_or_die(events, inv_r)

    out_path = out_dir / "stock_movement.parquet"
    events.to_parquet(out_path, index=False)
    log(f"wrote {out_path} ({len(events):,} rows)")


if __name__ == "__main__":
    main()
