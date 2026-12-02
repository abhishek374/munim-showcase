"""Munim's demand forecast — ONE engine for legacy and brand data.

Replaces two forecasts that disagreed in kind: the legacy LightGBM model
(`scripts/forecast_model.py`, needs lightgbm + mlforecast, never ran in the data
service) and the d2c exporter's "expected sales" (median of the last four same
weekdays, written by the exporter, not by Munim). Both modes now get their
forecast tables from this module, published by `scripts/build_derived.py`
(`derived_forecast.py`), before the Sales aggregates that read them.

Design (the research and backtest are in the forecast-engine report):

  network / store level  — a local model per series, in logs, as an ensemble:
      1. FACTOR REGRESSION (long memory, refit weekly), in three variants:
         joint (a Prophet-like fit: smooth piecewise-linear trend + weekday +
         occasions pooled and per occasion + holiday + payday + month when two
         years exist), centred (log ratio to a centred 29-day median, same
         factors) and none. Ridge penalties scale with the series' noise; an
         occasion's own effect needs two seasons at material volume. Calendar
         effects are added back for future dates. Business drivers (discount
         share, new-SKU share, ad spend, stock-outs) can clean history
         (Config.use_drivers) but are off: in the backtest they did not help.
      2. WEEKDAY SHAPE from the last 16 weeks (half-life 8 weeks), with a local
         slope so growth is not read as a weekday effect, James-Stein shrunk
         toward none (PilotStore's online sales have almost no weekday shape).
      3. LEVEL: the mean of the last 7 days in money (not a geometric mean), plus
         two momentum members (part of yesterday's departure persists, decaying
         0.3 / 0.6 a day) — the 7-day window and these won the development
         backtest; longer windows lagged PilotStore's step-up.
         DAMPED TREND (3.2.0): Holt's damped trend (ETS(A,Ad,N) in logs) on the
         same level, from 8 days ahead, its slope read only from the days since
         the last level shift — a trend fitted across a step reads the step as
         growth and overshoots (by 30-60% at 30 days, before this rule).
         Not for AOV (a ratio; the member made it worse at 30 days).
      LEVEL SHIFTS (3.2.0): a step in log level (step + common slope fit over
         the last 16 weeks, on the series with the calendar's effects taken out,
         >= 1.5x, still there in the newest week; re-anchored on the end of a
         ramp). After one, member errors count only from origins after it, the
         joint regression gets a free step there (so the step is not read as an
         occasion), and the trend member fits only the post-shift days.
      4. SESSIONS member (when a session history exists): sessions forecast on
         their own x value per session.
      5. Two seasonal-naive members (same weekday last week; 4-week weekday
         median x the 7-day/28-day trend), for diversity.
      Members are combined per horizon with weights (best MAE / MAE)^4 over
      the last 84 days of their own errors, so each tenant leans on what has
      worked for it (the legacy chain: the joint festival variant; PilotStore:
      level + momentum).
  stores -> network       top-down by forecast proportions: the network series is
                          forecast directly and store forecasts are scaled to it.
  SKU level               intermittent demand: per-SKU exponentially smoothed
                          rates, a fast (3-day half-life) and a slow (28-day) one
                          mixed by volume — a best-seller follows its last days,
                          a slow seller keeps a long memory. Like TSB they decay
                          to zero for a SKU that stopped selling (cut at 90 days
                          without a sale). A SKU's share of its store's rate times
                          the store forecast is its forecast; rounding uses the
                          largest remainder, so SKUs sum EXACTLY to the store and
                          stores to the network (reconciled by construction).
  cold start              a SKU is known from its first sale and starts at its
                          category's median first-30-day rate (from launches that
                          finished their first 30 days before it), then learns.
  orders and AOV          (4-Oct-2026) orders per store and network by the same
                          ensemble (reconciled top-down like units), and the
                          network's AOV (net sales / orders) as its own series.
                          The published revenue stays the DIRECT net-sales
                          forecast: orders x AOV did not beat it in the
                          backtest (Config.revenue switches it).
  prediction intervals    split-conformal on the engine's own past log errors at
                          the same horizon (last 90 origins, only errors whose
                          day has passed), made adaptive (ACI): the miscoverage
                          level is nudged after each scored band, so "80%" holds
                          as the noise changes. SKU bands come from pooled errors
                          of SKUs with a similar forecast size.

Everything is numpy + pandas (no lightgbm, statsforecast or torch): the data
service image stays small and CPU-only, and a full rolling-origin backtest of a
brand runs in seconds. Deterministic — no random numbers anywhere.
"""
from __future__ import annotations

import math
import time
from dataclasses import dataclass, field, replace
from pathlib import Path

import numpy as np
import pandas as pd

import forecast_factors

METHOD = "munim-local-ensemble"
MODEL_VERSION = "3.2.0"
# 30 days ahead since 4-Oct-2026 (was 28): a month of forecast, to the day. The
# members, weights and bands are per horizon, so days 1..28 are unchanged.
H = 30
MIN_HISTORY = 28            # selling days a series needs before it is forecast
BAND_LO, BAND_HI = 0.10, 0.90


@dataclass
class Config:
    half_lives: tuple = (7,)          # level members: plain means over these windows (days)
    trend_half_lives: tuple = ()
    damping: float = 0.9
    trend_window_mult: float = 4.0
    momentum: tuple = (0.3, 0.6)
    weekday_window: int = 112
    weekday_half_life: float = 56.0
    stage_a_window: int = 29
    variants: tuple = ("joint", "centred", "none")
    knot_days: int = 14
    ridge_knot: float = 2.0
    noise_scaled_ridge: bool = True
    min_instances: int = 2
    noise_ref: float = 0.1
    volume_power: float = 1.0
    stage_a_refit: int = 7
    stage_a_recency: float = 365.0
    ridge_pooled: float = 0.5
    ridge_code: float = 2.0
    ridge_driver: float = 4.0
    ridge_month: float = 8.0
    use_sessions: bool = True
    use_weekday: bool = True
    combine: str = "inverse_mse"     # or "equal"
    weight_window: int = 84
    naive_members: bool = True
    weight_power: float = 4.0
    weight_metric: str = "mae"       # "mae" (in money, what WAPE scores) or "mse_log"
    use_events: bool = True
    use_drivers: bool = False
    sku_half_lives: tuple = (3, 28)
    sku_dead_days: int = 90
    sku_adaptive: bool = True
    sku_adapt_k: float = 2.0
    cold_start: bool = True
    reconcile: str = "top_down"    # or "bottom_up"
    band_window: int = 90
    aci_gamma: float = 0.01
    sku_band_window: int = 90
    # orders and AOV (4-Oct-2026): orders are forecast per store and for the
    # network by the same ensemble; AOV (net sales / orders) for the network.
    # `revenue` picks the published net-sales forecast: "direct" (the net-sales
    # series forecast on its own) or "orders_x_aov" (network orders x network
    # AOV, stores scaled to it). Both are always computed for the backtest.
    orders: bool = True
    revenue: str = "direct"
    # level shifts and trend (4-Oct-2026, the growing-brand round). A LEVEL SHIFT
    # is a step in log level (a step + common slope fit over the last
    # `shift_window` days, the step >= `shift_min_ratio` x and its F statistic
    # >= `shift_min_f`). After one: member errors are weighted only from origins
    # after it (`shift_weights`, the longest horizon with a week of post-shift
    # errors standing in for longer ones); the joint factor regression gets a
    # step at it, so the step is not read as an occasion (`shift_in_joint`); the
    # damped-trend member fits only the post-shift days.
    shift_detect: bool = True
    shift_window: int = 112
    shift_min_ratio: float = 1.5
    shift_min_f: float = 36.0
    shift_refine: int = 2             # further splits inside the post-shift days (the ramp's end)
    shift_refine_ratio: float = 1.25
    shift_weights: bool = True
    shift_in_joint: bool = True
    # damped-trend member, per event variant: "" (off), "ets" (Holt's damped
    # trend in logs, smoothing from a small fixed grid by one-step error) or
    # "ols" (a straight line in logs over the window, damped across the horizon)
    damped_trend: str = "ets"
    dt_window: int = 56               # days (or the post-shift days, if fewer)
    dt_min_days: int = 28
    dt_damping: float = 0.95
    # from 8 days ahead only: inside a week the level + momentum members already
    # carry the recent slope, and the member only added noise there (backtest)
    dt_from: int = 8
    aov_trend: bool = False           # AOV gets no damped-trend member


# ── small numerical helpers ──────────────────────────────────────────────────
def _wls(X: np.ndarray, y: np.ndarray, w: np.ndarray, lam: np.ndarray) -> np.ndarray:
    Xw = X * w[:, None]
    A = X.T @ Xw + np.diag(lam)
    b = Xw.T @ y
    try:
        return np.linalg.solve(A, b)
    except np.linalg.LinAlgError:
        return np.linalg.lstsq(A, b, rcond=None)[0]


def _decay(n: int, half_life: float) -> np.ndarray:
    """Weights for the last n days, newest last."""
    return 0.5 ** (np.arange(n - 1, -1, -1) / half_life)


def _conformal_q(r: np.ndarray, q: float) -> float:
    """Finite-sample split-conformal quantile of residuals r at level q."""
    n = len(r)
    if n == 0:
        return float("nan")
    if q >= 0.5:
        k = min(n, math.ceil((n + 1) * q))
    else:
        k = max(1, math.floor((n + 1) * q))
    return float(np.partition(r, k - 1)[k - 1])


# ── inputs ───────────────────────────────────────────────────────────────────
@dataclass
class Inputs:
    idx: pd.DatetimeIndex                  # history days (dense)
    fut: pd.DatetimeIndex                  # history + H days
    stores: list
    net: dict                              # store -> np.ndarray (T,) net sales
    units: dict                            # store -> np.ndarray (T,) units
    sku_ids: dict                          # store -> list of sku ids
    sku_units: dict                        # store -> (T, N) units
    sku_net: dict                          # store -> (T, N) net sales
    sku_known: dict                        # store -> (N,) first index the SKU is known
    sku_category: dict                     # store -> (N,) category labels
    cal: np.ndarray                        # (T+H, k) calendar design
    cal_names: list
    cal_groups: list                       # "pooled" | "code" | "month" | "fixed"
    drivers: np.ndarray                    # (T, m) driver deviations (0 = norm)
    driver_names: list
    sessions: "np.ndarray | None"          # (T,) sessions, NaN where missing
    sessions_store: "str | None"           # which store the sessions belong to
    factors: forecast_factors.FactorReport
    purchasable: "dict | None" = None      # sku_id -> bool (forward rows only)
    orders: "dict | None" = None           # store -> np.ndarray (T,) orders (agg_trading_day.bills); None = no order data


def _dates(s: pd.Series) -> pd.Series:
    return pd.to_datetime(s.astype(str)).dt.normalize()


def _calendar(dd: pd.DataFrame, fut: pd.DatetimeIndex, factors,
              major: "set | None" = None) -> "tuple[np.ndarray, list, list]":
    d = dd.copy()
    d["date"] = _dates(d["date"])
    d = d.drop_duplicates("date").set_index("date").reindex(fut)
    cols, names, groups = [], [], []

    def add(v, name, group):
        cols.append(np.nan_to_num(np.asarray(v, float)))
        names.append(name)
        groups.append(group)

    if factors.used("occasions") and "occasion_phase" in d.columns:
        phase = d["occasion_phase"].astype(object).where(d["occasion_phase"].notna(), "none").astype(str)
        dto = pd.to_numeric(d["days_to_occasion"], errors="coerce")
        code = d["occasion_code"].astype(object).where(d["occasion_code"].notna(), "none").astype(str)
        pre = (phase == "pre").to_numpy()
        ramp = np.where(pre, np.exp(np.minimum(dto.fillna(0).to_numpy(), 0) / 5.0), 0.0)
        add(pre, "occ_pre", "pooled")
        add(ramp, "occ_pre_ramp", "pooled")
        add(phase == "peak", "occ_peak", "pooled")
        add(phase == "post", "occ_post", "pooled")
        if major:
            mj = code.isin(major).to_numpy()
            add(mj & pre, "major_pre", "pooled")
            add(mj * ramp, "major_pre_ramp", "pooled")
            add(mj & (phase == "peak").to_numpy(), "major_peak", "pooled")
        for c in sorted(set(code) - {"none"}):
            m = (code == c).to_numpy()
            add(m & pre, f"{c}_pre", f"code:{c}")
            add(m * ramp, f"{c}_ramp", f"code:{c}")
            add(m & (phase == "peak").to_numpy(), f"{c}_peak", f"code:{c}")
            add(m & (phase == "post").to_numpy(), f"{c}_post", f"code:{c}")
    if factors.used("holiday") and "is_holiday" in d.columns:
        add(d["is_holiday"].fillna(False).astype(bool), "holiday", "pooled")
    if factors.used("payday") and "is_payday_window" in d.columns:
        add(d["is_payday_window"].fillna(False).astype(bool), "payday", "pooled")
    if factors.used("month"):
        mo = fut.month
        for m in range(2, 13):
            add(mo == m, f"month_{m}", "month")
    if not cols:
        return np.zeros((len(fut), 0)), [], []
    return np.column_stack(cols), names, groups


def _drivers(data: Path, idx: pd.DatetimeIndex, ssd: pd.DataFrame, known_first: pd.Series,
             factors) -> "tuple[np.ndarray, list]":
    cols, names = [], []
    gross = ssd.groupby("date")["gross_sales_inr"].sum().reindex(idx, fill_value=0.0)
    if factors.used("discounts") and "discount_inr" in ssd.columns:
        disc = ssd.groupby("date")["discount_inr"].sum().reindex(idx, fill_value=0.0)
        share = (disc / gross.where(gross > 0)).fillna(0.0).clip(0, 1)
        cols.append(share - share.rolling(28, min_periods=1).mean().shift(1).fillna(share))
        names.append("discount_share")
    if factors.used("launches"):
        fs = ssd.merge(known_first.rename("k"), left_on="sku_id", right_index=True, how="left")
        new = fs[(fs["date"] - fs["k"]).dt.days.between(0, 13)].groupby("date")["units"].sum()
        tot = ssd.groupby("date")["units"].sum().reindex(idx, fill_value=0.0)
        share = (new.reindex(idx, fill_value=0.0) / tot.where(tot > 0)).fillna(0.0)
        cols.append(share - share.rolling(28, min_periods=1).mean().shift(1).fillna(share))
        names.append("new_sku_share")
    if factors.used("marketing_spend"):
        sp = pd.read_parquet(data / "fact_meta_ad_day.parquet", columns=["date", "spend_inr"])
        sp["date"] = _dates(sp["date"])
        s = sp.groupby("date")["spend_inr"].sum().reindex(idx)
        ls = np.log1p(s.fillna(0.0))
        dev = (ls - ls.rolling(28, min_periods=7).mean().shift(1)).where(s.notna(), 0.0).fillna(0.0)
        cols.append(dev)
        names.append("ad_spend_log_dev")
    if factors.used("stockouts"):
        so = pd.read_parquet(data / "agg_stockout_day.parquet")
        so["date"] = _dates(so["date"])
        g = so.groupby("date")[["stockout_skus", "ranged_skus"]].sum().reindex(idx)
        rate = (g["stockout_skus"] / g["ranged_skus"].where(g["ranged_skus"] > 0)).fillna(0.0)
        cols.append(rate - rate.rolling(28, min_periods=1).mean().shift(1).fillna(rate))
        names.append("stockout_rate")
    if not cols:
        return np.zeros((len(idx), 0)), []
    return np.column_stack([np.asarray(c, float) for c in cols]), names


def daily_orders(data: Path, ssd: pd.DataFrame, idx: pd.DatetimeIndex, stores: list) -> "dict | None":
    """Orders per store and day — the SAME count as agg_trading_day.bills
    (semantic/store_day.sql, the `bills` CTE): footfall's bills for the physical
    stores, distinct online order ids (fact_order_line, sales_channel 'online')
    for `web`, counted only on store-days that have a sales row (store_day joins
    bills onto the money rows). tests/test_forecast_orders.py pins the two
    against each other on the legacy data. None when the folder has no order
    data at all (then no orders or AOV forecast is made)."""
    data = Path(data)
    out = {s: np.zeros(len(idx)) for s in stores}
    found = False
    ff = data / "footfall.parquet"
    if ff.exists():
        f = pd.read_parquet(ff, columns=["date", "store_id", "bills"])
        if len(f):
            f["date"] = _dates(f["date"])
            f["store_id"] = f["store_id"].astype(str)
            f["bills"] = pd.to_numeric(f["bills"], errors="coerce").fillna(0.0)
            g = f.groupby(["store_id", "date"])["bills"].sum()
            for s in stores:
                if s in g.index.get_level_values(0):
                    out[s] = out[s] + g.loc[s].reindex(idx, fill_value=0.0).to_numpy(float)
                    found = True
    fol = data / "fact_order_line.parquet"
    if fol.exists() and "web" in stores:
        o = pd.read_parquet(fol, columns=["order_id", "order_date", "sales_channel"])
        o = o[o["sales_channel"].astype(str) == "online"]
        if len(o):
            o = o.assign(d=_dates(o["order_date"]))
            n = o.groupby("d")["order_id"].nunique()
            out["web"] = out["web"] + n.reindex(idx, fill_value=0).to_numpy(float)
            found = True
    if not found:
        return None
    # store_day.sql LEFT JOINs bills onto the store-days that have a sales row
    present = ssd.groupby(["store_id", "date"]).size()
    for s in stores:
        have = np.zeros(len(idx), bool)
        if s in present.index.get_level_values(0):
            have = present.loc[s].reindex(idx, fill_value=0).to_numpy() > 0
        out[s] = np.where(have, out[s], 0.0)
    if sum(float(v.sum()) for v in out.values()) <= 0:
        return None
    return out


def aov_series(net: np.ndarray, orders: np.ndarray) -> np.ndarray:
    """Daily average order value (net sales / orders). A day with no orders
    carries the previous day's AOV forward (causal); before the first order it
    is 0, so the series starts where orders start."""
    net, orders = np.asarray(net, float), np.asarray(orders, float)
    a = np.where(orders > 0, net / np.where(orders > 0, orders, 1.0), np.nan)
    a = pd.Series(a).ffill().fillna(0.0).to_numpy()
    return np.maximum(a, 0.0)


def load(data: Path) -> Inputs:
    data = Path(data)
    ssd = pd.read_parquet(data / "sales_sku_day.parquet",
                          columns=["date", "store_id", "sku_id", "units", "gross_sales_inr",
                                   "discount_inr", "net_sales_inr"])
    ssd["date"] = _dates(ssd["date"])
    ssd["store_id"] = ssd["store_id"].astype(str)
    ssd["sku_id"] = ssd["sku_id"].astype(str)
    for c in ("units", "gross_sales_inr", "discount_inr", "net_sales_inr"):
        ssd[c] = pd.to_numeric(ssd[c], errors="coerce").fillna(0.0).astype(float)
    idx = pd.date_range(ssd["date"].min(), ssd["date"].max(), freq="D")
    fut = pd.date_range(idx[0], idx[-1] + pd.Timedelta(days=H), freq="D")
    daily_net = ssd.groupby("date")["net_sales_inr"].sum().reindex(idx, fill_value=0.0)
    factors = forecast_factors.detect(data, daily_net)

    dsku = pd.read_parquet(data / "dim_sku.parquet")
    if "is_current" in dsku.columns:
        dsku = dsku[dsku["is_current"].astype(bool)]
    dsku = dsku.drop_duplicates("sku_id").assign(sku_id=lambda x: x["sku_id"].astype(str)).set_index("sku_id")
    # a SKU becomes known on its first sale. dim_sku.launch_date is NOT used to
    # start it earlier: in the export it is clamped to "never after the first
    # sale", i.e. it already carries the future (Gemini code review, 3-Oct-2026)
    first_sale = ssd[ssd["units"] > 0].groupby("sku_id")["date"].min()
    known_first = first_sale

    stores = sorted(ssd["store_id"].unique())
    pos = {d: i for i, d in enumerate(idx)}
    net, units, sku_ids, sku_units, sku_net, sku_known, sku_cat = {}, {}, {}, {}, {}, {}, {}
    cat = dsku["category"].astype(str) if "category" in dsku.columns else pd.Series(dtype=str)
    for s in stores:
        g = ssd[ssd["store_id"] == s]
        net[s] = g.groupby("date")["net_sales_inr"].sum().reindex(idx, fill_value=0.0).to_numpy()
        units[s] = g.groupby("date")["units"].sum().reindex(idx, fill_value=0.0).to_numpy()
        ids = sorted(g.loc[g["units"] > 0, "sku_id"].unique())
        col = {k: j for j, k in enumerate(ids)}
        U = np.zeros((len(idx), len(ids)))
        V = np.zeros((len(idx), len(ids)))
        gg = g[g["sku_id"].isin(col)]
        r = gg["date"].map(pos).to_numpy()
        c = gg["sku_id"].map(col).to_numpy()
        np.add.at(U, (r, c), gg["units"].to_numpy())
        np.add.at(V, (r, c), gg["net_sales_inr"].to_numpy())
        # store-level first sale (a SKU can start in one store later than another)
        fs_store = gg[gg["units"] > 0].groupby("sku_id")["date"].min()
        kf = []
        for k in ids:
            kf.append(max(0, (fs_store[k] - idx[0]).days))
        sku_ids[s], sku_units[s], sku_net[s] = ids, U, V
        sku_known[s] = np.asarray(kf, int)
        sku_cat[s] = np.asarray([cat.get(k, "?") for k in ids], object)

    dd = pd.read_parquet(data / "dim_date.parquet")
    major = None
    if (data / "dim_occasion.parquet").exists():
        oc = pd.read_parquet(data / "dim_occasion.parquet")
        if "is_major" in oc.columns:
            major = set(oc.loc[oc["is_major"].astype(bool), "occasion_code"].astype(str))
    calm, cal_names, cal_groups = _calendar(dd, fut, factors, major)
    drv, drv_names = _drivers(data, idx, ssd, known_first, factors)

    sessions, sess_store = None, None
    if factors.used("sessions"):
        sess = forecast_factors.daily_sessions(data)
        sessions = sess.reindex(idx).to_numpy(float)
        sess_store = "web" if "web" in stores else (stores[0] if len(stores) == 1 else None)
        if sess_store is None:
            sessions = None

    purch = None
    sca = data / "sku_channel_availability.parquet"
    if sca.exists():
        a = pd.read_parquet(sca)
        if "is_purchasable" in a.columns:
            # buyable now: purchasable and not delisted before the last day of sales
            ok = a["is_purchasable"].astype(bool)
            if "listed_to" in a.columns:
                lt = pd.to_datetime(a["listed_to"].astype(str), errors="coerce")
                ok &= lt.isna() | (lt >= idx[-1])
            purch = ok.groupby(a["sku_id"].astype(str)).any().to_dict()
    orders = daily_orders(data, ssd, idx, stores)
    return Inputs(idx, fut, stores, net, units, sku_ids, sku_units, sku_net, sku_known, sku_cat,
                  calm, cal_names, cal_groups, drv, drv_names, sessions, sess_store, factors, purch, orders)


# ── one series ───────────────────────────────────────────────────────────────
class SeriesModel:
    """Rolling-origin forecasts for one daily series (net sales or units).

    Members = event variants x level members (+ the sessions member). Event
    variants differ only in how the factor regression reads calendar effects:
      joint    Prophet-like joint fit (smooth trend + weekday + factors)
      centred  residuals around a centred 29-day median
      none     no calendar / driver effects at all
    Each member's 1..H-day path is remembered, and at every origin the members
    are combined with weights inverse to their own squared log errors over the
    last `weight_window` days at the same horizon — so a tenant whose festivals
    are real (the legacy chain) leans on the event variants, and one whose
    history is too thin to read them (PilotStore's tiny 2025) leans away from them,
    without a per-tenant switch.
    """

    def __init__(self, y: np.ndarray, inp: Inputs, cfg: Config, sessions: "np.ndarray | None" = None):
        self.y = np.asarray(y, float)
        self.T = len(self.y)
        self.cfg = cfg
        self.cal = inp.cal if cfg.use_events else np.zeros((len(inp.fut), 0))
        self.cal_groups = inp.cal_groups if cfg.use_events else []
        self.drv = inp.drivers if cfg.use_drivers else np.zeros((self.T, 0))
        self.sessions = sessions if cfg.use_sessions else None
        self.dow = inp.fut.dayofweek.to_numpy()
        # an occasion instance = its window in one season (shifted 60 days so
        # New Year's window stays in one group)
        self._years = (inp.fut + pd.Timedelta(days=60)).year.to_numpy()
        nz = np.flatnonzero(self.y > 0)
        self.first = int(nz[0]) if len(nz) else self.T
        has_x = (self.cal.shape[1] + self.drv.shape[1]) > 0
        self.variants = [v for v in cfg.variants if v == "none" or has_x] or ["none"]
        self._beta: dict = {}
        self._beta_at: dict = {}
        per = (len(cfg.half_lives) * (1 + len(cfg.momentum)) + len(cfg.trend_half_lives)
               + (1 if cfg.damped_trend else 0))
        self.n_slots = per * len(self.variants) + 1 + (2 if cfg.naive_members else 0)
        self.MEM = np.full((self.T, self.n_slots, H), np.nan)   # member paths by origin
        self.last_weights = None
        self.shift = np.full(self.T, -1, int)    # per origin: first post-shift day (-1 = none)

    # level shifts ──────────────────────────────────────────────────────────────
    def _detect_shift(self, o: int, c: float, adj: "np.ndarray | None" = None) -> int:
        """First day of the latest level shift in the last `shift_window` days
        (absolute index), or -1. A step + common slope model in logs, scanned
        over every split leaving 28 days before and 7 after: the best split must
        move the level by >= shift_min_ratio and explain enough variance
        (F >= shift_min_f) — a smooth growth path is a slope, not a shift.
        Read on the series with the calendar's effects taken out (`adj`, the
        centred variant's), so a festival the calendar explains is not a shift,
        and the newest week must still sit at the new level (a spike that has
        ended is not one either)."""
        cfg = self.cfg
        self._z = np.log(self.y[:o + 1] + c) - (adj[:o + 1] if adj is not None else 0.0)
        lo = max(self.first, o + 1 - cfg.shift_window)
        tau = self._scan_shift(lo, o, c, 28, cfg.shift_min_ratio)
        if tau < 0:
            return -1
        # a step-up that ramps over weeks splits near its start; re-anchor on its
        # END — the latest further shift inside the post-shift days, if any
        for _ in range(cfg.shift_refine):
            t2 = self._scan_shift(tau, o, c, 7, cfg.shift_refine_ratio)
            if t2 < 0:
                break
            tau = t2
        return tau

    def _scan_shift(self, lo: int, o: int, c: float, pre: int, min_ratio: float) -> int:
        cfg = self.cfg
        n = o + 1 - lo
        post = 7
        if n < pre + post + 7:
            return -1
        z = self._z[lo:o + 1]
        t = np.arange(n, dtype=float)
        X = np.column_stack([np.ones(n), t])
        Q, _ = np.linalg.qr(X)
        ez = z - Q @ (Q.T @ z)
        taus = np.arange(pre, n - post + 1)
        S = (t[:, None] >= taus[None, :]).astype(float)          # (n, K) step columns
        ES = S - Q @ (Q.T @ S)
        ss = np.einsum("ij,ij->j", ES, ES)
        num = ES.T @ ez
        red = np.where(ss > 1e-12, num ** 2 / np.maximum(ss, 1e-12), 0.0)
        k = int(np.argmax(red))
        sse = float(ez @ ez) - red[k]
        f = red[k] / max(sse / (n - 3), 1e-12)
        d = num[k] / max(ss[k], 1e-12)                           # the step, log
        if abs(d) < math.log(min_ratio) or f < cfg.shift_min_f:
            return -1
        tk = int(taus[k])
        if (z[-7:].mean() - z[:tk].mean()) * np.sign(d) < 0.5 * abs(d):
            return -1
        return lo + tk

    # stage A — calendar and driver effects, long memory
    def _stage_a(self, o: int, c: float, mode: str):
        k_cal, k_drv = self.cal.shape[1], self.drv.shape[1]
        if mode == "none" or k_cal + k_drv == 0:
            return np.zeros(k_cal), np.zeros(k_drv)
        lo = self.first
        if o - lo < 56:
            return np.zeros(k_cal), np.zeros(k_drv)
        L = np.log(self.y[lo:o + 1] + c)
        m = pd.Series(L).rolling(self.cfg.stage_a_window, center=True, min_periods=8).median().to_numpy()
        n = len(L)
        dow = self.dow[lo:o + 1]
        if mode == "joint":
            # a smooth piecewise-linear trend (a hinge every `knot_days`, ridge on
            # the slope changes) + weekday + calendar + drivers, fitted together. A
            # festival ramp is sharper than the trend may bend, so it lands in the
            # occasion terms instead of a centred baseline (which hides much of a
            # three-week Diwali ramp).
            t = np.arange(n, dtype=float)
            knots = np.arange(self.cfg.knot_days, n - 7, self.cfg.knot_days, dtype=float)
            hinge = np.maximum(0.0, t[:, None] - knots[None, :]) / 28.0
            trend = np.column_stack([np.ones(n), t / 28.0, hinge])
            lam_trend = [1e-6, 1e-6] + [self.cfg.ridge_knot] * len(knots)
            tau = int(self.shift[o]) if self.cfg.shift_in_joint else -1
            if tau > lo:
                # a level shift is a step in the trend, not an occasion: give the
                # fit a free step there so it is not spread over the calendar terms
                trend = np.column_stack([trend, (t >= tau - lo).astype(float)])
                lam_trend.append(1e-6)
            X = np.column_stack([trend, np.eye(7)[dow][:, 1:], self.cal[lo:o + 1], self.drv[lo:o + 1]])
            r = L
            n_lead = trend.shape[1] + 6
            lam_lead = lam_trend + [0.1] * 6
        else:
            r = L - m
            X = np.column_stack([np.eye(7)[dow], self.cal[lo:o + 1], self.drv[lo:o + 1]])
            n_lead = 7
            lam_lead = [0.1] * 7
        lvl = np.exp(m)
        vol = np.clip(np.nan_to_num(lvl) / max(np.nanmean(lvl[-28:]), 1e-9), 0, 1)
        w = vol ** self.cfg.volume_power
        w = w * 0.5 ** ((n - 1 - np.arange(n)) / self.cfg.stage_a_recency)
        w = np.where(np.isfinite(r), w, 0.0)
        r = np.nan_to_num(r)
        w = w / max(w.mean(), 1e-12)
        # an occasion's own effect is estimated only once it has been seen at
        # least `min_instances` times at material volume; with one instance it is
        # confounded with whatever else moved then (PilotStore's July 2026 step-up
        # sat inside Friendship Day's window). Pooled effects still apply.
        years = self._years[lo:o + 1]
        cal = self.cal[lo:o + 1]
        seen: dict = {}
        for j, g in enumerate(self.cal_groups):
            if not g.startswith("code:") or g in seen:
                continue
            on = cal[:, j] != 0
            seen[g] = sum(1 for yv in np.unique(years[on])
                          if float(np.mean(vol[on & (years == yv)])) >= 0.3)
        lam = list(lam_lead)
        for g in self.cal_groups:
            if g.startswith("code:"):
                lam.append(self.cfg.ridge_code if seen.get(g, 0) >= self.cfg.min_instances else 1e9)
            else:
                lam.append({"pooled": self.cfg.ridge_pooled, "month": self.cfg.ridge_month}.get(g, self.cfg.ridge_pooled))
        lam += [self.cfg.ridge_driver] * k_drv
        lam = np.asarray(lam, float)
        beta = _wls(X, r, w, lam)
        if self.cfg.noise_scaled_ridge:
            # Bayesian ridge: the prior on effect size is fixed, so the penalty
            # scales with the noise. A noisy series must show an effect far more
            # clearly before it is believed than a quiet one.
            res = r - X @ beta
            s2 = float(np.sum(w * res ** 2) / max(w.sum(), 1e-12))
            scale = np.ones_like(lam)
            scale[n_lead:] = s2 / self.cfg.noise_ref ** 2
            beta = _wls(X, r, w, lam * scale)
        return beta[n_lead:n_lead + k_cal], beta[n_lead + k_cal:]

    def _effects(self, o: int, c: float, mode: str):
        if mode not in self._beta or o - self._beta_at[mode] >= self.cfg.stage_a_refit:
            self._beta[mode] = self._stage_a(o, c, mode)
            self._beta_at[mode] = o
        bc, bd = self._beta[mode]
        ev = self.cal @ bc if len(bc) else np.zeros(len(self.cal))
        dr = self.drv @ bd if len(bd) else np.zeros(self.T)
        return ev, dr

    def _weekday(self, zz: np.ndarray, dow: np.ndarray, ok: np.ndarray) -> np.ndarray:
        """Weekday effects (7,), sum zero, James-Stein shrunk toward none: kept
        only as far as the shape stands out from day-to-day noise."""
        cfg, n = self.cfg, len(zz)
        if not cfg.use_weekday or n < 21 or ok.sum() < 21:
            return np.zeros(7)
        tau = np.arange(-n + 1, 1, dtype=float)
        X = np.column_stack([np.ones(n), tau / 7.0, np.eye(7)[dow][:, 1:]])
        w = _decay(n, cfg.weekday_half_life) * ok
        b = _wls(X[ok], zz[ok], w[ok], np.r_[1e-6, 1e-3, np.full(6, 0.5)])
        wd = np.r_[0.0, b[2:]]
        wd = wd - wd.mean()
        res = zz[ok] - X[ok] @ b
        ww = w[ok]
        s2 = float(np.sum(ww * res ** 2) / max(ww.sum(), 1e-12))
        n_eff = ww.sum() ** 2 / max(np.sum(ww ** 2), 1e-12) / 7.0
        ss = float(np.sum(wd ** 2))
        shrink = max(0.0, 1.0 - 4.0 * (s2 / max(n_eff, 1.0)) / ss) if ss > 0 else 0.0
        return wd * shrink

    def _damped_trend(self, q: np.ndarray, ok: np.ndarray, o: int, a: float) -> np.ndarray:
        """The damped-trend member (H,) in logs: the level `a` (the 7-day mean in
        money, the level members' own) plus a slope damped across the horizon,
        sum_k phi^k. The slope is fitted on the last `dt_window` days, or only the
        days since a level shift — a step is never read as a trend. Fewer than
        `dt_min_days` such days: no member (NaN), the ensemble goes without it."""
        cfg = self.cfg
        m = min(len(q), cfg.dt_window)
        tau = int(self.shift[o])
        if tau >= 0:
            m = min(m, o + 1 - tau)
        if m < cfg.dt_min_days or ok[-m:].sum() < cfg.dt_min_days:
            return np.full(H, np.nan)
        qq, okm = q[-m:], ok[-m:]
        if cfg.damped_trend == "ols":
            X = np.column_stack([np.ones(m), np.arange(-m + 1, 1, dtype=float)])
            b = float(_wls(X, np.nan_to_num(qq), okm.astype(float), np.array([1e-6, 1e-6]))[1])
        else:
            # Holt's damped trend (ETS(A,Ad,N) on the log series), smoothing
            # chosen from a small fixed grid by one-step squared error — every
            # grid point at once, deterministic
            qq = pd.Series(np.where(okm, qq, np.nan)).ffill().bfill().to_numpy()
            al = np.array([0.1, 0.2, 0.3])[:, None].repeat(3, 1).ravel()
            be = np.array([0.02, 0.05, 0.1])[None, :].repeat(3, 0).ravel()
            phi = cfg.dt_damping
            b0 = (qq[7:14].mean() - qq[:7].mean()) / 7.0
            lv = np.full(len(al), qq[:7].mean() + 3.0 * b0)          # the level on day 7
            tr = np.full(len(al), b0)
            sse = np.zeros(len(al))
            for x in qq[7:]:
                f = lv + phi * tr
                e = x - f
                sse += e * e
                lv = f + al * e
                tr = phi * tr + al * be * e
            b = float(tr[int(np.argmin(sse))])
        out = a + b * np.cumsum(cfg.dt_damping ** np.arange(1, H + 1, dtype=float))
        out[:max(0, cfg.dt_from - 1)] = np.nan
        return out

    def _local(self, z: np.ndarray, o: int, weekday: bool = True, trend: bool = True):
        """Level / damped-trend members over log series z (history to o).
        Returns (members: list of (H,) log levels, wd: (7,) weekday effects)."""
        cfg = self.cfg
        n = min(cfg.weekday_window, o + 1 - self.first)
        zz = z[o + 1 - n:o + 1]
        ok = np.isfinite(zz)
        dow = self.dow[o + 1 - n:o + 1]
        wd = self._weekday(zz, dow, ok) if weekday else np.zeros(7)
        q = zz - wd[dow]
        members = []
        damp = np.cumsum(cfg.damping ** np.arange(1, H + 1, dtype=float))
        for hl in cfg.half_lives:
            m = min(n, int(hl))
            okm = ok[-m:]
            if not okm.any():
                members += [np.full(H, np.nan)] * (1 + len(cfg.momentum))
                continue
            qq = q[-m:][okm]
            mx = float(np.max(qq))
            # the mean in money, not in logs (a log mean is a geometric mean,
            # which runs low on a volatile series and lags growth)
            a = mx + np.log(np.mean(np.exp(qq - mx)))
            members.append(np.full(H, a))
            # momentum: part of yesterday's departure from the level persists
            # (a viral day, a campaign starting) and decays over the horizon
            if ok[-1]:
                for phi in cfg.momentum:
                    members.append(a + (q[-1] - a) * phi ** np.arange(1, H + 1, dtype=float))
            else:
                members += [np.full(H, a) for _ in cfg.momentum]
        for hl in cfg.trend_half_lives:
            m = min(n, int(cfg.trend_window_mult * hl))
            if m < 14 or ok[-m:].sum() < 14:
                members.append(np.full(H, np.nan))
                continue
            w = _decay(m, hl) * ok[-m:]
            X = np.column_stack([np.ones(m), np.arange(-m + 1, 1, dtype=float)])
            b = _wls(X, np.nan_to_num(q[-m:]), w, np.array([1e-6, 1e-6]))
            members.append(b[0] + b[1] * damp)
        if cfg.damped_trend and trend:
            a0 = members[0][0] if cfg.half_lives and np.isfinite(members[0][0]) else np.nan
            members.append(self._damped_trend(q, ok, o, a0) if np.isfinite(a0) else np.full(H, np.nan))
        return members, wd

    def path(self, o: int) -> np.ndarray:
        """Forecast for days o+1 .. o+H made at origin o (uses y[:o+1] only).
        Call in increasing o: the combination reads earlier origins' members."""
        if o + 1 - self.first < MIN_HISTORY:
            return np.full(H, np.nan)
        recent = self.y[max(self.first, o - 27):o + 1]
        c = max(1.0, 0.05 * float(recent.mean()))
        tgt = np.arange(o + 1, o + 1 + H)
        if self.cfg.shift_detect:
            adj = None
            if "centred" in self.variants:
                ev_c, dr_c = self._effects(o, c, "centred")
                adj = ev_c[:o + 1] + dr_c[:o + 1]
            self.shift[o] = self._detect_shift(o, c, adj)
        logs = []
        ev_first = z_first = None
        for mode in self.variants:
            ev, dr = self._effects(o, c, mode)
            z = np.log(self.y[:o + 1] + c) - ev[:o + 1] - dr[:o + 1]
            if ev_first is None:
                ev_first, z_first = ev, z
            members, wd = self._local(z, o)
            add = wd[self.dow[tgt]] + ev[tgt]
            logs += [mm + add for mm in members]
        sess = np.full(H, np.nan)
        if self.sessions is not None and o >= 55:
            S = self.sessions[:o + 1]
            if np.isfinite(S[-56:]).sum() >= 56:
                # sessions forecast on their own (weekday + level), x value per session
                ls = np.log(S + 1.0)
                sm, swd = self._local(ls, o, trend=False)
                sf = np.nanmean(np.vstack(sm), axis=0) + swd[self.dow[tgt]]
                # value per session from the series with calendar effects removed,
                # so they are added back once, below (Gemini review, 3-Oct-2026)
                lv = z_first - ls
                vm, _ = self._local(lv, o, weekday=False, trend=False)
                vf = np.nanmean(np.vstack(vm), axis=0)
                sess = sf + vf + ev_first[tgt]
        logs.append(sess)
        if self.cfg.naive_members:
            # two seasonal-naive members, in the combination for diversity (the M4
            # lesson): the same weekday last week, and the median of the last four
            # same weekdays scaled by the last 7 days against the last 28
            y = self.y
            k = np.ceil(np.arange(1, H + 1) / 7.0).astype(int)
            lw = y[tgt - 7 * k]
            med = np.median(np.vstack([y[tgt - 7 * (k + j)] for j in range(4)]), axis=0)
            wk28 = y[o - 27:o + 1].sum() / 4.0
            tr = (y[o - 6:o + 1].sum() / wk28) if wk28 > 0 else 1.0
            logs.append(np.log(lw + c))
            logs.append(np.log(med * tr + c))
        M = np.vstack(logs)                                   # (slots, H) log(y + c)
        self.MEM[o] = np.exp(M) - c
        W = self._weights(o, c)
        Wm = np.where(np.isfinite(M), W, 0.0)
        F = np.exp(np.sum(np.nan_to_num(M) * Wm, axis=0) / np.maximum(Wm.sum(axis=0), 1e-12)) - c
        self.last_weights = Wm / np.maximum(Wm.sum(axis=0), 1e-12)
        return np.maximum(F, 0.0)

    def _weights(self, o: int, c: float) -> np.ndarray:
        """(slots, H) weights inverse to each member's mean squared log error
        over the last `weight_window` days at the same horizon (equal weights
        until a week of errors exists)."""
        W = np.ones((self.n_slots, H))
        if self.cfg.combine != "inverse_mse":
            return W
        t = np.arange(o - self.cfg.weight_window + 1, o + 1)   # target days with known actuals
        tau = int(self.shift[o]) if self.cfg.shift_weights else -1
        # after a level shift only forecasts made after it are evidence; a
        # horizon without a week of them borrows the longest one that has it
        h_post = o - tau - 6 if tau >= 0 else 0
        for h in range(1, H + 1):
            he = min(h, h_post) if h_post >= 1 else h          # the horizon whose errors are read
            src = t - he
            keep = (src >= 0) & (src >= tau)
            if keep.sum() < 7:
                continue
            f = self.MEM[src[keep], :, he - 1]                 # (n, K)
            a = self.y[t[keep]][:, None]
            if self.cfg.weight_metric == "mae":
                e2 = np.abs(a - np.maximum(f, 0.0))          # the WAPE numerator
            else:
                e2 = (np.log(a + c) - np.log(np.maximum(f, 0.0) + c)) ** 2
            cnt = np.isfinite(e2).sum(axis=0)
            mse = np.nansum(np.where(np.isfinite(e2), e2, 0.0), axis=0) / np.maximum(cnt, 1)
            # (min MSE / MSE) ^ power: members within noise of the best share the
            # weight; a member clearly worse (an event-blind variant on a festival
            # chain) is all but switched off
            best = np.nanmin(np.where(cnt >= 7, mse, np.nan)) if (cnt >= 7).any() else np.nan
            w = np.where(cnt >= 7, (max(best, 1e-6) / np.maximum(mse, 1e-6)) ** self.cfg.weight_power, np.nan)
            fill = float(np.nanmean(w)) if np.isfinite(w).any() else 1.0
            W[:, h - 1] = np.where(np.isfinite(w), w, fill)
        return W


# ── the run ──────────────────────────────────────────────────────────────────
@dataclass
class Result:
    inputs: Inputs
    origins: np.ndarray                    # origin indices (history positions)
    paths: dict                            # (series, measure) -> (n_origins, H) reconciled forecasts
    actual: dict                           # (series, measure) -> (T,) actuals
    bands: dict                            # (series, measure) -> (n_origins, H, 2) lo/hi
    sku_frames: dict = field(default_factory=dict)
    timings: dict = field(default_factory=dict)
    config: Config = field(default_factory=Config)
    revenue: str = "direct"                # how the published net-sales forecast was made

    @property
    def has_orders(self) -> bool:
        return ("NETWORK", "orders") in self.paths


def _ewm_rates(U: np.ndarray, known: np.ndarray, prior: np.ndarray, hl: float) -> np.ndarray:
    """(T, N) exponentially smoothed daily rate per SKU at each day's close,
    zero before the SKU is known, starting from `prior` on that day."""
    T, N = U.shape
    a = 1 - 0.5 ** (1.0 / hl)
    R = np.zeros((T, N))
    s = np.zeros(N)
    for t in range(T):
        start = known == t
        if start.any():
            s[start] = prior[start]
        live = known <= t
        s = np.where(live, s + a * (U[t] - s), 0.0)
        R[t] = s
    return R


def _category_prior(U: np.ndarray, known: np.ndarray, cats: np.ndarray, cold: bool) -> np.ndarray:
    """Per SKU: the median first-30-day daily rate of earlier launches in its
    category that had finished 30 days when it launched (else all categories,
    else 0). Causal: only launches complete before this SKU's start are used."""
    N = U.shape[1]
    T = U.shape[0]
    if not cold:
        return np.zeros(N)
    r30 = np.array([U[k:min(T, k + 30), j].sum() / 30.0 for j, k in enumerate(known)])
    done = known + 30
    prior = np.zeros(N)
    for j in range(N):
        ok = done <= known[j]
        same = ok & (cats == cats[j])
        pool = r30[same] if same.sum() >= 3 else r30[ok]
        prior[j] = float(np.median(pool)) if len(pool) >= 3 else 0.0
    return prior


def run(data: Path, cfg: "Config | None" = None, origins: "str | np.ndarray" = "all",
        sku: bool = True) -> Result:
    cfg = cfg or Config()
    t0 = time.perf_counter()
    inp = load(Path(data))
    T = len(inp.idx)
    t_load = time.perf_counter() - t0

    # series: every store, plus the network when there is more than one store
    series = {s: (inp.net[s], inp.units[s]) for s in inp.stores}
    multi = len(inp.stores) > 1
    if multi:
        series["NETWORK"] = (sum(inp.net[s] for s in inp.stores), sum(inp.units[s] for s in inp.stores))
    tot_net = sum(inp.net[s] for s in inp.stores)
    first = int(np.flatnonzero(tot_net > 0)[0])
    o_start = first + MIN_HISTORY - 1
    if isinstance(origins, str):
        org = np.arange(o_start, T)
    else:
        org = np.asarray(origins, int)
    if not cfg.use_drivers:
        for f in inp.factors.factors:
            if f.kind == "driver" and f.name != "sessions" and f.status == "used":
                f.status = "available"
                f.note += ("; off by default: in the backtest, cleaning history with the drivers did not "
                           "lower WAPE (Config.use_drivers)")
    has_orders = bool(cfg.orders and inp.orders is not None)
    ords = {}
    if has_orders:
        ords = {s: inp.orders[s] for s in inp.stores}
        if multi:
            ords["NETWORK"] = sum(inp.orders[s] for s in inp.stores)
    raw = {}
    for name, (yn, yu) in series.items():
        sess = inp.sessions if (inp.sessions is not None and (name == inp.sessions_store or (not multi))) else None
        todo = [("net", yn), ("units", yu)]
        if has_orders and float(ords[name].sum()) > 0:
            todo.append(("orders", ords[name]))
        for meas, y in todo:
            m = SeriesModel(y, inp, cfg, sessions=sess if meas == "net" else None)
            raw[(name, meas)] = np.vstack([m.path(o) for o in org])
        if has_orders and (name, "orders") not in raw:
            # a store with sales but no order counts (no footfall rows): no orders forecast
            raw[(name, "orders")] = np.full((len(org), H), np.nan)
    tot_orders = sum(inp.orders[s] for s in inp.stores) if has_orders else None
    if has_orders:
        # AOV: the network's net sales per order, forecast by the same ensemble
        # AOV is a ratio that reverts to its level: no damped-trend member (in
        # the backtest the member made AOV worse at 30 days, on both tenants)
        m = SeriesModel(aov_series(tot_net, tot_orders), inp, cfg if cfg.aov_trend else replace(cfg, damped_trend=""))
        raw[("NETWORK", "aov")] = np.vstack([m.path(o) for o in org])
    t_series = time.perf_counter() - t0 - t_load

    # reconcile stores to the network (top-down, forecast proportions)
    paths = {}
    for meas in ("net", "units") + (("orders",) if has_orders else ()):
        if multi:
            st = np.stack([np.nan_to_num(raw[(s, meas)]) for s in inp.stores])     # (S, O, H)
            tot = st.sum(axis=0)
            if cfg.reconcile == "top_down":
                netf = raw[("NETWORK", meas)]
                scale = np.where(tot > 0, np.nan_to_num(netf, nan=0.0) / np.where(tot > 0, tot, 1), 0.0)
                scale = np.where(np.isfinite(netf), scale, 1.0)
                st = st * scale[None]
            for i, s in enumerate(inp.stores):
                p = st[i]
                p[np.isnan(raw[(s, meas)]) & (st[i] == 0)] = 0.0
                paths[(s, meas)] = p
            paths[("NETWORK", meas)] = st.sum(axis=0)
            nan_all = np.all(np.stack([np.isnan(raw[(s, meas)]) for s in inp.stores]), axis=0)
            paths[("NETWORK", meas)][nan_all] = np.nan
        else:
            s = inp.stores[0]
            paths[(s, meas)] = raw[(s, meas)]
            paths[("NETWORK", meas)] = raw[(s, meas)]
    actual = {}
    for s in inp.stores:
        actual[(s, "net")], actual[(s, "units")] = inp.net[s], inp.units[s]
        if has_orders:
            actual[(s, "orders")] = inp.orders[s]
    actual[("NETWORK", "net")], actual[("NETWORK", "units")] = tot_net, sum(inp.units[s] for s in inp.stores)
    if has_orders:
        actual[("NETWORK", "orders")] = tot_orders
        aov_a = np.where(tot_orders > 0, tot_net / np.where(tot_orders > 0, tot_orders, 1.0), np.nan)
        actual[("NETWORK", "aov")] = aov_a
        paths[("NETWORK", "aov")] = raw[("NETWORK", "aov")]
        # the two revenue forecasts, side by side for the backtest
        direct = paths[("NETWORK", "net")].copy()
        oxa = paths[("NETWORK", "orders")] * paths[("NETWORK", "aov")]
        paths[("NETWORK", "net_direct")], paths[("NETWORK", "net_oxa")] = direct, oxa
        actual[("NETWORK", "net_direct")] = actual[("NETWORK", "net_oxa")] = tot_net
        if cfg.revenue == "orders_x_aov":
            ok = np.isfinite(oxa) & np.isfinite(direct)
            pub = np.where(ok, oxa, direct)
            scale = np.where(ok & (direct > 0), pub / np.where(direct > 0, direct, 1.0), 1.0)
            for s in inp.stores:
                if multi:
                    paths[(s, "net")] = paths[(s, "net")] * scale
            paths[("NETWORK", "net")] = pub
            if not multi:
                paths[(inp.stores[0], "net")] = pub
    # without order data the published revenue is the direct forecast whatever cfg says
    revenue = cfg.revenue if has_orders else "direct"

    # 80% bands for every forecast scored against its own actual (AOV has none:
    # it is a ratio, published as the forecast's own value only)
    bands = {k: _bands(paths[k], actual[k], org, cfg) for k in paths if k[1] != "aov"}
    res = Result(inp, org, paths, actual, bands, config=cfg, revenue=revenue)
    if sku:
        res.sku_frames = _sku(inp, res, cfg)
    res.timings = {"load_s": round(t_load, 2), "series_s": round(t_series, 2),
                   "total_s": round(time.perf_counter() - t0, 2), "origins": int(len(org)),
                   "series": len(series)}
    return res


def _bands(P: np.ndarray, A: np.ndarray, org: np.ndarray, cfg: Config) -> np.ndarray:
    """80% bands per origin and horizon, from earlier errors only.

    Split-conformal on the engine's own log errors at the same horizon over the
    last `band_window` origins, made ADAPTIVE (Gibbs & Candes 2021, adaptive
    conformal inference): the miscoverage level is nudged after every scored
    band — up when the actual fell inside, down when it fell outside — so a
    series whose noise shrinks as it grows (PilotStore) or jumps in a festival
    does not keep a band calibrated on a different regime. Target: 80%."""
    O = len(org)
    out = np.full((O, H, 2), np.nan)
    T = len(A)
    cs = np.concatenate([[0.0], np.cumsum(A)])
    # the log offset of each origin, from the 28 days before it (causal)
    cj = np.array([max(1.0, 0.02 * (cs[o + 1] - cs[max(0, o - 27)]) / min(28, o + 1)) for o in org])
    R = np.full((O, H), np.nan)
    for h in range(1, H + 1):
        tgt = org + h
        ok = tgt < T
        f = P[ok, h - 1]
        R[ok, h - 1] = np.log((A[tgt[ok]] + cj[ok]) / (f + cj[ok]))
    target_miss = 1.0 - (BAND_HI - BAND_LO)
    for h in range(1, H + 1):
        alpha = target_miss
        for i in range(O):
            j = i - h                                       # the band whose target is today
            if j >= 0 and np.isfinite(out[j, h - 1, 0]) and org[j] + h < T:
                a = A[org[j] + h]
                miss = float(a < out[j, h - 1, 0] - 1e-9 or a > out[j, h - 1, 1] + 1e-9)
                alpha = min(0.6, max(0.02, alpha + cfg.aci_gamma * (target_miss - miss)))
            if j < 0:
                continue
            r = R[max(0, j - cfg.band_window + 1):j + 1, h - 1]
            r = r[np.isfinite(r)]
            if len(r) < 20:
                # pooled over horizons 1..h, only errors whose target day has
                # passed by this origin (Gemini review: the first version also
                # read errors of days still in the future)
                jj = np.arange(max(0, i - cfg.band_window), i)
                kk = np.arange(1, h + 1)
                done = (org[jj][:, None] + kk[None, :]) <= org[i]
                r = R[jj][:, :h][done]
                r = r[np.isfinite(r)]
            if len(r) < 20:
                continue
            ql, qh = _conformal_q(r, alpha / 2), _conformal_q(r, 1 - alpha / 2)
            f = P[i, h - 1]
            if np.isfinite(f):
                out[i, h - 1, 0] = max(0.0, (f + cj[i]) * math.exp(ql) - cj[i])
                out[i, h - 1, 1] = max(0.0, (f + cj[i]) * math.exp(qh) - cj[i])
    return out


def _sku(inp: Inputs, res: Result, cfg: Config) -> dict:
    """Per store: (O, N) unit shares and net shares at each origin, the SKU ids,
    and the pooled SKU band ratios per origin. Shares sum to 1 over live SKUs."""
    out = {}
    org = res.origins
    for s in inp.stores:
        U, V = inp.sku_units[s], inp.sku_net[s]
        known = inp.sku_known[s]
        prior_u = _category_prior(U, known, inp.sku_category[s], cfg.cold_start)
        # net-sales prior: the same causal rule on rupees (the first version priced
        # the unit prior at each SKU's all-history price — future information)
        prior_v = _category_prior(V, known, inp.sku_category[s], cfg.cold_start)
        if cfg.sku_adaptive:
            # volume-adaptive smoothing: a fast and a slow rate, mixed by how many
            # units the fast window holds. A best-seller (10 a day) follows its
            # last few days; a slow seller (one a fortnight) keeps a long memory,
            # where a few days are noise. w_fast = n / (n + k), n = the slow rate
            # x the fast window's length.
            hf, hs = cfg.sku_half_lives[0], cfg.sku_half_lives[-1]
            fu, su_ = _ewm_rates(U, known, prior_u, hf), _ewm_rates(U, known, prior_u, hs)
            fv, sv_ = _ewm_rates(V, known, prior_v, hf), _ewm_rates(V, known, prior_v, hs)
            n = su_ * (2.0 * hf)
            wf = n / (n + cfg.sku_adapt_k)
            Ru = wf * fu + (1 - wf) * su_
            Rv = wf * fv + (1 - wf) * sv_
        else:
            Ru = sum(_ewm_rates(U, known, prior_u, hl) for hl in cfg.sku_half_lives) / len(cfg.sku_half_lives)
            Rv = sum(_ewm_rates(V, known, prior_v, hl) for hl in cfg.sku_half_lives) / len(cfg.sku_half_lives)
        # dead: no sale in sku_dead_days (and known long enough to have had one)
        T, N = U.shape
        last_sale = np.full(N, -10 ** 6)
        dead = np.zeros((T, N), bool)
        for t in range(T):
            last_sale = np.where(U[t] > 0, t, last_sale)
            ref = np.maximum(last_sale, known)
            dead[t] = (t - ref) > cfg.sku_dead_days
        Ru[dead] = 0.0
        Rv[dead] = 0.0
        Su = Ru[org]
        Sv = Rv[org]
        su = Su.sum(axis=1, keepdims=True)
        sv = Sv.sum(axis=1, keepdims=True)
        Su = np.where(su > 0, Su / np.where(su > 0, su, 1), 0.0)
        Sv = np.where(sv > 0, Sv / np.where(sv > 0, sv, 1), 0.0)
        out[s] = {"ids": inp.sku_ids[s], "share_units": Su, "share_net": Sv}
    return out


def sku_band_ratios(res: Result, store: str) -> "tuple[np.ndarray, np.ndarray]":
    """Pooled conformal SKU bands: for each origin, bin the trailing 1-day-ahead
    SKU forecasts by size and take the 10th / 90th percentile of actual units in
    each bin, expressed as a multiple of the bin's forecast. Returns (edges, per
    origin (O, bins, 2) multipliers)."""
    edges = np.array([0, 0.05, 0.15, 0.3, 0.6, 1.2, 2.5, 5, 10, np.inf])
    sk = res.sku_frames[store]
    U = res.inputs.sku_units[store]
    org = res.origins
    O, N = sk["share_units"].shape
    Fu = sk["share_units"] * np.nan_to_num(res.paths[(store, "units")][:, :1])   # h=1 (O, N)
    T = U.shape[0]
    tgt = org + 1
    ok = tgt < T
    A = np.zeros_like(Fu)
    A[ok] = U[tgt[ok]]
    mult = np.full((O, len(edges) - 1, 2), np.nan)
    b = np.digitize(Fu, edges) - 1
    win = res.config.sku_band_window
    for i in range(O):
        lo = max(0, i - win)
        hi = i - 1                                        # targets on or before origin i
        if hi - lo < 14:
            continue
        f, a, bb = Fu[lo:hi + 1].ravel(), A[lo:hi + 1].ravel(), b[lo:hi + 1].ravel()
        live = f > 0
        f, a, bb = f[live], a[live], bb[live]
        for k in range(len(edges) - 1):
            m = bb == k
            if m.sum() < 30:
                continue
            fm = f[m].mean()
            mult[i, k, 0] = _conformal_q(a[m], BAND_LO) / fm
            mult[i, k, 1] = _conformal_q(a[m], BAND_HI) / fm
    # carry the last known multiplier forward per bin, then fill gaps from neighbours
    for k in range(mult.shape[1]):
        for j in range(2):
            col = pd.Series(mult[:, k, j]).ffill().to_numpy()
            mult[:, k, j] = col
    return edges, mult
