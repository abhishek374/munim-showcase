"""
Munim data model v3 — Phase 1, Stage B: facts.

Event-first. One latent demand model lambda(date, store, sku) drives BOTH the
actuals and the forecast:

    forecast = lambda * (1 + model_error)      <- sees the calendar, not the shocks
    actual   = Poisson(lambda * shocks)        <- includes everything that went wrong

so (actual - forecast) IS the shock, and every planted signal is detectable as
a deviation. See DATA-MODEL-v3-addendum.md section B.

Web is store_id='web' (v3.1 decision) — a row in dim_store, not a parallel model.

Outputs: sales_sku_day, sales_line, forecast_sku_day, inventory_snapshot,
         drop_daily, targets, footfall, comms_send, sku_channel_availability

Run: python gen_facts.py --dims out --out out
"""
from __future__ import annotations

import argparse
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import intermediates, read_table, write_table

SEED = 20260808
SALES_START = date(2025, 2, 15)
SALES_END = date(2026, 8, 8)
HOURS = list(range(10, 21))
HOUR_W = np.array([0.60, 0.90, 1.20, 1.00, 0.70, 0.80, 1.10, 1.60, 1.80, 1.50, 1.00])
HOUR_W = HOUR_W / HOUR_W.sum()

# Calibrated so the network runs ~3,700 store bills/day, matching the real trading
# scale of an 11-store chain. Without it the model produces a plausible SHAPE at
# an implausible SIZE, and every rupee figure on every board reads wrong.
DEMAND_SCALE = 14.0

# Store demand scale (relative). web is deliberately large — one of the biggest
# "stores", which is exactly why store-league tables exclude it by construction.
STORE_SCALE = {
    "s1": 1.00, "s2": 1.42, "s3": 1.24, "s4": 0.78, "s5": 1.05, "s6": 0.72,
    "s7": 0.82, "s8": 0.96, "s9": 0.66, "s10": 0.58, "s11": 0.74, "web": 1.35,
}
# Persistent personality — the signal a store-league board exists to find.
STORE_BIAS = {
    "s1": 0.88, "s2": 1.09, "s3": 1.04, "s4": 0.89, "s5": 0.98, "s6": 0.93,
    "s7": 1.02, "s8": 1.01, "s9": 0.96, "s10": 0.94, "s11": 0.97, "web": 1.00,
}
# Yelahanka degrades steadily across the window (a trend a snapshot can't see).
DEGRADING_STORE, DEGRADE_TOTAL = "s10", 0.82
# Jayanagar loses evening trade from Nov 2025 — a staffing gap, visible only hourly.
GAP_STORE, GAP_FROM, GAP_HOURS, GAP_FACTOR = "s1", date(2025, 11, 15), {17, 18, 19}, 0.74

ARCH = {  # base units/store/day, and how the curve behaves over SKU age
    "hero":           (0.95, "flat"),
    "steady":         (0.42, "flat"),
    "slow_burner":    (0.16, "rise"),
    "decaying_hero":  (0.90, "decay"),
    "late_bloomer":   (0.12, "late"),
    "seasonal_spike": (0.30, "flat"),
    "doa":            (0.012, "flat"),
}
WEEKDAY_F = np.array([0.92, 0.88, 0.90, 0.95, 1.12, 1.38, 1.30])  # Mon..Sun


def log(m): print(m, flush=True)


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


def load_dims(d: Path):
    sku = read_table(d, "dim_sku")
    # dim_sku is SCD2 — this synthetic engine has no notion of time-varying
    # cost/price/category (one attribute set per SKU for its whole history),
    # and build_lambda below indexes SKU arrays POSITIONALLY by row order
    # (n_k = len(sku)), not by a merge. An unfiltered load would silently
    # double a versioned SKU's synthetic demand stream instead of
    # representing history, and shift every array position after it. Keep
    # exactly the original ("initial") row per SKU — the dimension's own
    # version history is a read-side/reporting concern, not a rewrite of
    # what already sold.
    sku = sku[sku["change_reason"] == "initial"].reset_index(drop=True)
    return (pd.read_parquet(d / "dim_date.parquet"),
            read_table(d, "dim_store"),
            sku,
            read_table(d, "dim_drop"),
            read_table(d, "bridge_drop_sku"),
            pd.read_parquet(d / "dim_customer.parquet"))


def build_lambda(dim_date, sku, rng):
    """Latent demand grid: (date, store, sku) -> expected units/day."""
    dd = dim_date[(dim_date.date >= SALES_START) & (dim_date.date <= SALES_END)].copy()
    dd = dd.reset_index(drop=True)
    n_d, dates = len(dd), dd.date.values
    stores = list(STORE_SCALE.keys())
    n_s, n_k = len(stores), len(sku)

    # date factors ------------------------------------------------------------
    wd = pd.to_datetime(dd.date).dt.weekday.to_numpy()
    f_date = WEEKDAY_F[wd].copy()
    f_date *= np.where(dd.is_payday_window.to_numpy(), 1.06, 1.0)
    f_date *= np.where(dd.is_holiday.to_numpy(), 1.10, 1.0)
    # gentle YoY growth
    day_ix = np.arange(n_d)
    f_date *= 1.0 + 0.00035 * day_ix

    # occasion lift, by distance to the occasion (convex ramp, hard post drop)
    dto = dd.days_to_occasion.to_numpy(dtype="float64")
    occ_code = dd.occasion_code.fillna("").to_numpy()
    is_major = ~pd.isna(dd.occasion_sk.to_numpy())
    occ_lift = np.ones(n_d)
    pre = (~np.isnan(dto)) & (dto <= 0)
    occ_lift[pre] = 1.0 + 3.4 * np.exp(dto[pre] / 5.0)      # peaks ~4.4x on the day
    post = (~np.isnan(dto)) & (dto > 0)
    occ_lift[post] = 0.55                                     # collapse after
    f_date *= occ_lift

    # store factors -----------------------------------------------------------
    f_store = np.array([STORE_SCALE[s] * STORE_BIAS[s] for s in stores])
    degrade = np.ones((n_d, n_s))
    di = stores.index(DEGRADING_STORE)
    degrade[:, di] = np.linspace(1.0, DEGRADE_TOTAL, n_d)

    # sku factors -------------------------------------------------------------
    base = np.array([ARCH[a][0] for a in sku.lifecycle_archetype])
    shape = [ARCH[a][1] for a in sku.lifecycle_archetype]
    launch = pd.to_datetime(sku.launch_date).dt.date.to_numpy()
    age = (np.array(dates)[:, None] - launch[None, :])
    age_days = np.vectorize(lambda x: x.days)(age).astype(float)
    life = np.ones((n_d, n_k))
    for j, sh in enumerate(shape):
        a = age_days[:, j]
        if sh == "decay":
            life[:, j] = np.clip(1.35 * np.exp(-a / 260.0), 0.12, 1.4)
        elif sh == "rise":
            life[:, j] = np.clip(0.45 + a / 420.0, 0.3, 1.5)
        elif sh == "late":
            life[:, j] = np.where(a < 150, 0.25, np.clip(0.25 + (a - 150) / 200.0, 0.25, 1.6))
    life[age_days < 0] = 0.0                                   # not launched yet
    disc = pd.to_datetime(sku.discontinued_date).dt.date.to_numpy()
    for j, dv in enumerate(disc):
        if pd.notna(dv):
            life[np.array(dates) > dv, j] = 0.0

    # price elasticity: cheap product moves in more units
    price_f = (450.0 / sku.mrp.to_numpy()) ** 0.45

    # occasion-tagged SKUs get the lift amplified; others damped during a peak
    tag = sku.occasion_tag.fillna("").to_numpy()
    tag_match = (tag[None, :] == occ_code[:, None]) & (occ_lift[:, None] > 1.2)
    sku_occ = np.where(tag_match, 2.1, 1.0)
    # store x sku affinity — this is what store_fit_index detects.
    # ~7% of (store, sku) pairs are near-dead: the product simply does not work
    # in that catchment. Without these the data has no genuinely dead stock and
    # no misallocation, so the transfer list — a headline tile — comes back empty.
    affinity = 0.55 + rng.random((n_s, n_k)) * 0.95
    dead_cell = rng.random((n_s, n_k)) < 0.07
    affinity[dead_cell] = 0.003

    lam = (DEMAND_SCALE
           * f_date[:, None, None]
           * (f_store[None, :, None] * degrade[:, :, None])
           * (base * price_f)[None, None, :]
           * life[:, None, :]
           * sku_occ[:, None, :]
           * affinity[None, :, :])
    return dd, stores, lam.astype("float32")


def apply_shocks(dd, stores, sku, lam, rng):
    """Shocks the forecast does NOT see. actual = Poisson(lam * shocks)."""
    n_d, n_s, n_k = lam.shape
    sh = np.ones_like(lam)
    dates = dd.date.to_numpy()

    # 1. Jayanagar evening staffing gap (hourly signal; damped at day grain)
    gi = stores.index(GAP_STORE)
    sh[np.array(dates) >= GAP_FROM, gi, :] *= 0.93

    # 2. Stockouts: pick hero SKUs, knock them to zero at a store for a spell
    heroes = np.where(sku.lifecycle_archetype.isin(["hero", "decaying_hero"]).to_numpy())[0]
    outages = []
    for _ in range(26):
        j = int(rng.choice(heroes)); i = int(rng.integers(0, n_s))
        st = int(rng.integers(30, n_d - 12)); dur = int(rng.integers(3, 11))
        sh[st:st + dur, i, j] = 0.0
        outages.append((dates[st], dates[min(st + dur - 1, n_d - 1)], stores[i], sku.sku_id.iloc[j]))

    # 3. Campaign spikes — short, network-wide lifts
    for off in (95, 180, 250, 330, 400, 470, 505):
        if off + 4 < n_d:
            sh[off:off + 4, :, :] *= 1.18

    # 4. Idiosyncratic store-day noise
    sh *= rng.normal(1.0, 0.055, size=(n_d, n_s, 1)).astype("float32")
    return np.clip(sh, 0, None), outages


# drop_daily replenishment. The buy (bridge_drop_sku.units_planned) is a network
# quantity split evenly per store; demand for drop SKUs runs ~20x that buy over a
# drop's window, and until 16-Sep-2026 nothing was ever received after launch, so
# units_sold_cum ran past units_received and every drop read 442-2,667% sold.
# Every sold unit must have been received: the ledger re-orders one case (the
# launch allocation again) whenever opening stock covers fewer than
# REORDER_COVER_DAYS of trailing sales, until range end; any sale the stock on hand
# cannot cover is an expedited receipt of exactly the shortfall (the only receipts
# in the sell-down weeks). Deterministic — no rng draw, so the seeded stream and
# every table written after this one are untouched.
DROP_STORE_SPLIT = 11
DROP_SELLDOWN_DAYS = 21
REORDER_COVER_DAYS = 5
REORDER_TRAIL_DAYS = 7


def materialise_drop_daily(ssd, drop, bridge, sku, stores):
    """One row per drop x SKU x store x day while the position is open: from the
    later of drop launch and SKU launch to range end + sell-down (or the last day
    of sales), for SKUs still live when the drop opens. Dense, so a drop's latest day holds EVERY position, not just the
    ones that happened to sell that day."""
    last_day = ssd.date.max()
    cost = sku.set_index("sku_id").unit_cost
    sku_launch = pd.to_datetime(sku.set_index("sku_id").launch_date).dt.date
    sku_disc = pd.to_datetime(sku.set_index("sku_id").discontinued_date)
    units =ssd[["date", "sku_id", "store_id", "units"]].copy()
    units["sku_id"] = units.sku_id.astype(str); units["store_id"] = units.store_id.astype(str)
    frames = []
    for d in drop.sort_values("drop_id").itertuples(index=False):
        launch = pd.Timestamp(d.launch_date).date()
        range_end = pd.Timestamp(d.range_end_date).date()
        end = min(range_end + timedelta(days=DROP_SELLDOWN_DAYS), last_day)
        lines = bridge[bridge.drop_id == d.drop_id].sort_values("sku_id")
        # bridge_drop_sku ranges some SKUs that launch after the drop is over or
        # were discontinued before it opened; stocking those would plant dead
        # stock that never had a chance to sell.
        disc = lines.sku_id.map(sku_disc)
        lines = lines[(lines.sku_id.map(sku_launch) <= end) &
                      (disc.isna() | (disc >= pd.Timestamp(launch)))]
        if end < launch or lines.empty:
            continue
        days = pd.date_range(launch, end).date
        n, k = len(days), len(lines) * len(stores)
        cols = pd.MultiIndex.from_product([lines.sku_id.tolist(), stores], names=["sku_id", "store_id"])
        s = units[(units.date >= launch) & (units.date <= end) & units.sku_id.isin(lines.sku_id)]
        sold = (s.pivot_table(index="date", columns=["sku_id", "store_id"], values="units", aggfunc="sum")
                  .reindex(index=days, columns=cols).fillna(0).to_numpy("int64"))
        case = np.maximum(np.round(lines.units_planned.to_numpy() / DROP_STORE_SPLIT), 1)
        case = np.repeat(case, len(stores)).astype("int64")          # same order as cols
        opens = np.array([(max(launch, sku_launch[x]) - launch).days for x in cols.get_level_values(0)])
        reorder_until = (range_end - launch).days

        rec, cum = np.zeros(k, "int64"), np.zeros(k, "int64")
        received, sold_cum = np.zeros((n, k), "int64"), np.zeros((n, k), "int64")
        for t in range(n):
            rec += np.where(opens == t, case, 0)                       # launch allocation
            if t <= reorder_until:
                rate = sold[max(0, t - REORDER_TRAIL_DAYS):t].mean(axis=0) if t else np.zeros(k)
                reorder = (opens < t) & (rec - cum < REORDER_COVER_DAYS * rate)
                rec += np.where(reorder, case, 0)
            rec += np.maximum(sold[t] - (rec - cum), 0)                # expedited shortfall
            cum += sold[t]
            received[t], sold_cum[t] = rec, cum

        live = (np.arange(n)[:, None] >= opens[None, :]).ravel()
        frames.append(pd.DataFrame({
            "as_of_date": np.repeat(days, k),
            "drop_id": d.drop_id,
            "sku_id": np.tile(cols.get_level_values(0).to_numpy(), n),
            "store_id": np.tile(cols.get_level_values(1).to_numpy(), n),
            "units_received": received.ravel().astype("float64"),
            "units_sold_cum": sold_cum.ravel().astype("int32"),
        })[live])

    dd = pd.concat(frames, ignore_index=True)
    dd = dd.sort_values(["as_of_date", "drop_id", "sku_id", "store_id"], kind="stable").reset_index(drop=True)
    dd["sellthrough_pct"] = (dd.units_sold_cum / dd.units_received * 100).round(2)
    dd["cash_at_risk_inr"] = ((dd.units_received - dd.units_sold_cum) * dd.sku_id.map(cost)).astype("int64")
    # A drop cannot sell more than it received. Violating this is what put every
    # drop's sell-through above 100% — fail the build rather than ship it again.
    over = dd[dd.units_sold_cum > dd.units_received]
    if len(over):
        raise AssertionError(f"{len(over)} drop_daily rows sold more than received, e.g. "
                             f"{over.head(3).to_dict('records')}")
    return dd


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dims", default="out"); ap.add_argument("--out", default="out")
    a = ap.parse_args()
    dims, out = Path(a.dims), Path(a.out); out.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(SEED)

    dim_date, dim_store, sku, drop, bridge, cust = load_dims(dims)
    log("building latent demand grid…")
    dd, stores, lam = build_lambda(dim_date, sku, rng)
    n_d, n_s, n_k = lam.shape
    log(f"  grid {n_d} days x {n_s} stores x {n_k} skus = {lam.size:,} cells")

    shocks, outages = apply_shocks(dd, stores, sku, lam, rng)
    actual_units = rng.poisson(np.clip(lam * shocks, 0, None)).astype("int32")
    # forecast knows the calendar, not the events
    fc = lam * (1.0 + rng.normal(0, 0.07, size=lam.shape).astype("float32"))
    fc = np.clip(fc, 0, None)

    dates = dd.date.to_numpy()
    price = sku.list_price.to_numpy(dtype="float64")
    cost = sku.unit_cost.to_numpy(dtype="float64")

    # ── sales_sku_day ────────────────────────────────────────────────────────
    log("materialising sales_sku_day…")
    di, si, ki = np.nonzero(actual_units)
    u = actual_units[di, si, ki]
    # web sells at list; stores discount a little more often
    is_web = np.array([stores[x] == "web" for x in si])
    disc_rate = np.where(rng.random(len(u)) < np.where(is_web, 0.22, 0.14),
                         rng.uniform(0.05, 0.25, len(u)), 0.0)
    gross = u * price[ki]
    discount = np.round(gross * disc_rate, 0)
    net = gross - discount
    ssd = pd.DataFrame({
        "date": dates[di], "store_id": [stores[x] for x in si], "sku_id": sku.sku_id.to_numpy()[ki],
        "units": u, "gross_sales_inr": gross.astype("int64"),
        "discount_inr": discount.astype("int64"), "net_sales_inr": net.astype("int64"),
        "cogs_inr": (u * cost[ki]).astype("int64"),
    })
    ssd.to_parquet(out / "sales_sku_day.parquet", index=False)
    log(f"  sales_sku_day {len(ssd):,} rows")

    # ── forecast_sku_day (sparse: where the SKU is live at that store) ───────
    log("materialising forecast_sku_day…")
    live = fc > 0.004
    fdi, fsi, fki = np.nonzero(live)
    fu = fc[fdi, fsi, fki]
    fnet = fu * price[fki]
    # 80% Poisson interval around lambda
    lo = np.clip(fu - 1.2816 * np.sqrt(fu), 0, None)
    hi = fu + 1.2816 * np.sqrt(fu)
    fsd = pd.DataFrame({
        "date": dates[fdi], "store_id": [stores[x] for x in fsi],
        "sku_id": sku.sku_id.to_numpy()[fki],
        "forecast_units": fu.round(3), "forecast_net_sales_inr": fnet.round(0).astype("int64"),
        "lower_80_units": lo.round(3), "upper_80_units": hi.round(3),
        "method": "latent-demand-v1", "model_version": "1.0.0",
    })
    fsd.to_parquet(out / "forecast_sku_day.parquet", index=False)
    log(f"  forecast_sku_day {len(fsd):,} rows")

    # ── sales_line: explode day-SKU units into baskets ───────────────────────
    log("materialising sales_line (this is the slow one)…")
    cust_ids = cust.customer_id.to_numpy()
    lines = []
    txn_base = 0
    ssd_g = ssd.groupby(["date", "store_id"], sort=False)
    for (dt, st), grp in ssd_g:
        tot = int(grp.units.sum())
        if tot == 0:
            continue
        avg_basket = 2.6 if st == "web" else 2.15
        nb = max(1, int(round(tot / avg_basket)))
        # spread each sku's units across baskets
        ks = grp.sku_id.to_numpy(); us = grp.units.to_numpy()
        assign = rng.integers(0, nb, size=int(us.sum()))
        rep_sku = np.repeat(ks, us)
        df = pd.DataFrame({"b": assign, "sku_id": rep_sku})
        agg = df.groupby(["b", "sku_id"], sort=False).size().reset_index(name="qty")
        agg["txn_id"] = "t" + (txn_base + agg.b).astype(str)
        hrs = rng.choice(HOURS, size=nb, p=HOUR_W)
        agg["hour"] = hrs[agg.b.to_numpy()]
        ident = rng.random(nb) < (0.62 if st == "web" else 0.52)
        cid = np.where(ident, rng.choice(cust_ids, size=nb), None)
        agg["customer_id"] = cid[agg.b.to_numpy()]
        agg["date"] = dt; agg["store_id"] = st
        lines.append(agg.drop(columns=["b"]))
        txn_base += nb
    sl = pd.concat(lines, ignore_index=True)
    sl = sl.merge(sku[["sku_id", "list_price", "unit_cost"]], on="sku_id", how="left")
    sl["gross_sales_inr"] = (sl.qty * sl.list_price).astype("int64")
    dmask = rng.random(len(sl)) < 0.15
    sl["discount_inr"] = np.where(dmask, (sl.gross_sales_inr * rng.uniform(0.05, 0.25, len(sl))).round(0), 0).astype("int64")
    sl["net_sales_inr"] = sl.gross_sales_inr - sl.discount_inr
    sl["cogs_inr"] = (sl.qty * sl.unit_cost).astype("int64")
    sl["line_id"] = "l" + pd.RangeIndex(len(sl)).astype(str)
    # web-only nullable columns (v3.1: no extension table)
    web = sl.store_id == "web"
    sl["shipping_fee_inr"] = np.where(web, rng.choice([0, 49, 79], len(sl)), np.nan)
    sl["delivery_status"] = np.where(web, rng.choice(["delivered", "delivered", "delivered", "in_transit", "rto"], len(sl)), None)
    sl["is_return"] = np.where(web, rng.random(len(sl)) < 0.07, False)
    sl = sl[["line_id", "txn_id", "date", "hour", "store_id", "sku_id", "customer_id", "qty",
             "list_price", "gross_sales_inr", "discount_inr", "net_sales_inr", "cogs_inr",
             "shipping_fee_inr", "delivery_status", "is_return"]]
    sl_dir = out / "sales_line"; sl_dir.mkdir(exist_ok=True)
    sl["month"] = pd.to_datetime(sl.date).dt.to_period("M").astype(str)
    for mth, part in sl.groupby("month", sort=True):
        part.drop(columns=["month"]).to_parquet(sl_dir / f"sales_line_{mth}.parquet", index=False)
    log(f"  sales_line {len(sl):,} rows, {sl.txn_id.nunique():,} transactions, "
        f"{sl.month.nunique()} monthly parts")
    sl = sl.drop(columns=["month"])

    # ── targets (store x month, ~ 4% above prior-year actual pace) ───────────
    log("materialising targets…")
    m = ssd.copy(); m["month"] = pd.to_datetime(m.date).dt.to_period("M").astype(str)
    mm = m.groupby(["store_id", "month"], as_index=False).net_sales_inr.sum()
    mm["target_inr"] = (mm.net_sales_inr * rng.uniform(0.92, 1.12, len(mm))).round(-3).astype("int64")
    write_table(out, "targets", mm[["store_id", "month", "target_inr"]])
    log(f"  targets {len(mm):,} rows")

    # ── footfall (stores only; conversion ~ bills / visitors) ────────────────
    log("materialising footfall…")
    bills = sl[sl.store_id != "web"].groupby(["date", "store_id", "hour"], as_index=False).txn_id.nunique()
    bills = bills.rename(columns={"txn_id": "bills"})
    conv = rng.uniform(0.17, 0.31, len(bills))
    bills["visitors"] = np.maximum(bills.bills, (bills.bills / conv).round(0)).astype("int64")
    # one counter fails for a week at Whitefield
    bad = (bills.store_id == "s5") & (pd.to_datetime(bills.date).between("2026-03-02", "2026-03-08"))
    bills.loc[bad, "visitors"] = 0
    bills.to_parquet(out / "footfall.parquet", index=False)
    log(f"  footfall {len(bills):,} rows")

    # ── inventory_snapshot (daily, append-only, from a receipt/sale ledger) ──
    log("materialising inventory_snapshot…")
    piv = ssd.pivot_table(index="date", columns=["store_id", "sku_id"], values="units",
                          aggfunc="sum", fill_value=0)
    piv = piv.reindex(sorted(piv.columns), axis=1)
    sold = piv.to_numpy()
    n_days = sold.shape[0]
    cols = piv.columns
    onhand = np.zeros_like(sold, dtype="int64")
    # start each store-sku with cover for ~45 days, replenish when below 12 days
    daily_rate = np.maximum(sold.mean(axis=0), 0.05)
    stock = (daily_rate * 45).astype("int64")
    for t in range(n_days):
        stock = stock - sold[t]
        low = stock < (daily_rate * 12)
        stock = np.where(low, stock + (daily_rate * 40).astype("int64"), stock)
        stock = np.clip(stock, 0, None)
        onhand[t] = stock
    inv = pd.DataFrame(onhand, index=piv.index, columns=cols).stack([0, 1], future_stack=True)
    inv = inv.reset_index(); inv.columns = ["snapshot_date", "store_id", "sku_id", "qty_on_hand"]
    inv = inv.merge(sku[["sku_id", "unit_cost"]], on="sku_id", how="left")
    inv["stock_value_inr"] = (inv.qty_on_hand * inv.unit_cost).astype("int64")
    # days since last sale
    last = ssd[ssd.units > 0].groupby(["store_id", "sku_id"], as_index=False).date.max() \
             .rename(columns={"date": "last_sale"})
    inv = inv.merge(last, on=["store_id", "sku_id"], how="left")
    inv["days_since_last_sale"] = (pd.to_datetime(inv.snapshot_date) - pd.to_datetime(inv.last_sale)).dt.days.clip(lower=0).fillna(999).astype("int32")
    inv = inv.drop(columns=["last_sale"])
    inv.to_parquet(out / "inventory_snapshot.parquet", index=False)
    log(f"  inventory_snapshot {len(inv):,} rows")

    # ── drop_daily ───────────────────────────────────────────────────────────
    log("materialising drop_daily…")
    dd_out = materialise_drop_daily(ssd, drop, bridge, sku, stores)
    dd_out.to_parquet(out / "drop_daily.parquet", index=False)
    log(f"  drop_daily {len(dd_out):,} rows, max sell-through {dd_out.sellthrough_pct.max():.2f}%")

    # ── sku_channel_availability ─────────────────────────────────────────────
    # DERIVED from the sales fact, never drawn independently. build_lambda() emits
    # demand for every (date, store, sku) cell and gates only on launch/discontinued
    # dates — it never consults availability. Deciding this table with its own ~70%
    # coin flip therefore contradicted the fact: 308 of 1,270 selling (sku, store)
    # pairs came out "not listed" at the store they sold in, and the Product board's
    # physical "% catalogue sold" — active SKUs from the fact over ranged SKUs from
    # here — read 131%. A share of the catalogue cannot exceed 100%, so the rule is
    # that anything which sells must be listed where it sold.
    #
    # Granularity is all-or-nothing across physical stores, matching the original
    # intent (a SKU is either carried in stores or web-only). Per-store derivation
    # would mark the ~7% near-dead (store, sku) affinity cells "not listed" even
    # though inventory_snapshot stocks them — turning dead stock, which the transfer
    # and dead-stock tiles exist to find, into an absence of range.
    log("materialising sku_channel_availability…")
    rng.random(len(sku))   # hold the seeded stream where the old per-SKU draw left
                           # it, so every table written after this one is unchanged
    carried = set(ssd[(ssd.units > 0) & (ssd.store_id != "web")].sku_id)
    rows = []
    for _, r in sku.iterrows():
        # web carries the full catalogue; physical carries whatever actually sells
        shops = ["web"] + ([x for x in stores if x != "web"] if r.sku_id in carried else [])
        for s in shops:
            rows.append(dict(sku_id=r.sku_id, store_id=s, listed_from=r.launch_date,
                             listed_to=r.discontinued_date, is_purchasable=True))
    sca = pd.DataFrame(rows)
    # The fact must be a subset of the dimension. Violating this is what put
    # "% catalogue sold" above 100% — fail the build rather than ship it again.
    listed = set(map(tuple, sca[["sku_id", "store_id"]].to_numpy()))
    selling = set(map(tuple, ssd[ssd.units > 0][["sku_id", "store_id"]].drop_duplicates().to_numpy()))
    orphans = selling - listed
    if orphans:
        raise AssertionError(
            f"{len(orphans)} (sku, store) pairs sell but are not listed, e.g. "
            f"{sorted(orphans)[:5]} — sku_channel_availability contradicts sales_sku_day")
    write_table(out, "sku_channel_availability", sca)
    log(f"  sku_channel_availability {len(rows):,} rows, {len(selling):,} selling pairs all listed")

    # ── comms_send (12 campaigns, recipient grain, one with zero lift) ───────
    log("materialising comms_send…")
    camps = []
    base_day = SALES_START + timedelta(days=40)
    for i in range(12):
        sd = base_day + timedelta(days=int(40 * i))
        if sd > SALES_END: break
        camps.append(dict(campaign_id=f"cmp{i+1:02d}",
                          campaign_name=f"Campaign {i+1}",
                          sent_date=sd,
                          channel="whatsapp" if i % 3 else "sms+whatsapp",
                          offer_type=["flat_discount", "bundle", "early_access", "free_gift"][i % 4],
                          cost_inr=int(rng.integers(40, 260) * 1000)))
    camp_df = pd.DataFrame(camps)
    sends = []
    for _, c in camp_df.iterrows():
        n = min(int(rng.integers(9000, 46000)), len(cust_ids))
        who = rng.choice(cust_ids, size=n, replace=False)
        arm = np.where(rng.random(n) < 0.10, "holdout", "treated")
        delivered = rng.random(n) < 0.94
        opened = delivered & (rng.random(n) < 0.55)
        sends.append(pd.DataFrame({
            "campaign_id": c.campaign_id, "customer_id": who, "arm": arm,
            "channel": c.channel, "sent_date": c.sent_date,
            "delivered": delivered, "opened": opened,
            "clicked": opened & (rng.random(n) < 0.22),
        }))
    cs = pd.concat(sends, ignore_index=True)
    _categorize(cs, ["campaign_id", "customer_id", "arm", "channel", "sent_date"])
    cs.to_parquet(out / "comms_send.parquet", index=False)
    write_table(out, "dim_campaign", camp_df)
    log(f"  comms_send {len(cs):,} rows across {len(camp_df)} campaigns")

    # An intermediate, not a table: fix_inventory.py reads it to make the
    # planted sales outages show as zero stock. It sat in data/v3 until
    # 8-Sep-2026, where the manifest published it as a table nothing served.
    pd.DataFrame(outages, columns=["from_date", "to_date", "store_id", "sku_id"]) \
        .to_csv(intermediates(out) / "_planted_outages.csv", index=False)
    log("\ndone.")


if __name__ == "__main__":
    main()
