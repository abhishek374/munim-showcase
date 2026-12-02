"""
backtest_forecast.py — how accurate is Munim's demand forecast? An offline,
rolling-origin backtest of whichever forecast a v3 folder carries, against
two naive baselines, at network, store/channel and SKU grain.

Two modes, two different forecasts (named by forecast_sku_day.method):

  legacy  data/v3, `lgbm-global-occasion-exog` (scripts/forecast_model.py):
          a global LightGBM over store x SKU x day with occasion regressors,
          refit on 12 rolling origins 28 days apart. Its `backtest` rows ARE an
          honest rolling-origin history: each 28-day fold was predicted by a
          model fitted only on the days before the fold. A row's horizon is its
          position in the fold (1..28). The model is not re-run here (it needs
          lightgbm + mlforecast); the stored folds are scored as they are.

  brand   a d2c-exported brand folder, `seasonal_naive_weekday_median`
          (d2c-exporter services/data/models/munim/tables.py `_forecast`):
          store-day = median of the trailing four same weekdays (at least two),
          band = their min/max units; SKU-day = the store figure x the SKU's
          share of the trailing 28 days. Re-simulated here at exact horizons
          1, 7 and 28 days, using only the days on or before each origin; the
          stored `backtest` rows equal the 1-day-ahead simulation (checked).

Baselines, given the SAME origin as the forecast row they are compared with:
  last_week   the most recent same weekday on or before the origin
  mean_7d     the mean of the 7 days ending at the origin

Metrics (rows = series x day; A = actual, F = forecast):
  WAPE    sum|F-A| / sum A                (volume-weighted; the headline)
  MAPE    mean |F-A|/A over rows with A>0 (zero-actual rows are excluded and counted)
  MdAPE   median |F-A|/A over rows with A>0
  bias    sum(F-A) / sum A                (+ = forecast too high)
  MSPE    mean (F-A)/A over rows with A>0 (the mean signed % error)
  band    share of rows with lower_80 <= A <= upper_80 (units)

Network and store figures are net sales in rupees; SKU figures are units (the
forecast's own target — rupees at SKU grain are units x a price assumption).

Run: python scripts/backtest_forecast.py --data data/v3 --out <dir>
     python scripts/backtest_forecast.py --data <brand>/v3 --out <dir>
Writes <out>/backtest_<mode>.json and prints Markdown tables. Deterministic.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import warnings
from pathlib import Path

import numpy as np
import pandas as pd

warnings.filterwarnings("ignore", category=RuntimeWarning)
warnings.filterwarnings("ignore", category=DeprecationWarning)

TOP_N = 10
MIN_SALE_DAYS = 3        # "enough sales to be meaningful" for the bottom group
WINDOWS = {"last_7d": 7, "last_30d": 30, "last_90d": 90, "last_365d": 365}


# ── loading ──────────────────────────────────────────────────────────────────
def _pq(data: Path, name: str) -> pd.DataFrame:
    return pd.read_parquet(data / f"{name}.parquet")


def _dates(s: pd.Series) -> pd.Series:
    return pd.to_datetime(s.astype(str)).dt.normalize()


def load(data: Path) -> dict:
    atd = _pq(data, "agg_trading_day")
    atd["date"] = _dates(atd["date"])
    ssd = _pq(data, "sales_sku_day")
    ssd["date"] = _dates(ssd["date"])
    fnd = _pq(data, "forecast_network_day")
    fnd["date"] = _dates(fnd["date"])
    fsd = _pq(data, "forecast_store_day")
    fsd["date"] = _dates(fsd["date"])
    fkd = _pq(data, "forecast_sku_day")
    fkd["date"] = _dates(fkd["date"])
    dd = _pq(data, "dim_date")
    dd["date"] = _dates(dd["date"])
    method = str(fkd["method"].iloc[0])
    return {"atd": atd, "ssd": ssd, "fnd": fnd, "fsd": fsd, "fkd": fkd, "dd": dd, "method": method}


def dense(df: pd.DataFrame, cols: list[str], idx: pd.DatetimeIndex, key: str | None, val: str) -> pd.DataFrame:
    """date x key matrix (or a one-column frame when key is None), zero-filled."""
    if key is None:
        s = df.groupby("date")[val].sum()
        return s.reindex(idx, fill_value=0.0).astype(float).to_frame("all")
    m = df.pivot_table(index="date", columns=key, values=val, aggfunc="sum", observed=True)
    return m.reindex(idx).fillna(0.0).astype(float)


# ── metrics ──────────────────────────────────────────────────────────────────
def scores(F: np.ndarray, A: np.ndarray, lo: np.ndarray | None = None, hi: np.ndarray | None = None) -> dict:
    F, A = np.asarray(F, float).ravel(), np.asarray(A, float).ravel()
    keep = ~np.isnan(F)
    F, A = F[keep], A[keep]
    out = {"rows": int(len(A))}
    sa = A.sum()
    out["wape"] = float(np.abs(F - A).sum() / sa * 100) if sa > 0 else None
    out["bias"] = float((F - A).sum() / sa * 100) if sa > 0 else None
    nz = A > 0
    out["zero_rows_excluded"] = int((~nz).sum())
    if nz.any():
        ape = np.abs(F[nz] - A[nz]) / A[nz] * 100
        out["mape"] = float(ape.mean())
        out["mdape"] = float(np.median(ape))
        out["mspe"] = float(((F[nz] - A[nz]) / A[nz] * 100).mean())
    else:
        out["mape"] = out["mdape"] = out["mspe"] = None
    if lo is not None and hi is not None:
        lo, hi = np.asarray(lo, float).ravel()[keep], np.asarray(hi, float).ravel()[keep]
        ok = ~(np.isnan(lo) | np.isnan(hi))
        out["band"] = float(((A[ok] >= lo[ok] - 1e-9) & (A[ok] <= hi[ok] + 1e-9)).mean() * 100) if ok.any() else None
    return out


def dist(v: np.ndarray) -> dict:
    v = np.asarray([x for x in v if x is not None and not math.isnan(x)], float)
    if not len(v):
        return {"n": 0}
    return {"n": int(len(v)), "mean": float(v.mean()), "median": float(np.median(v)),
            "p25": float(np.percentile(v, 25)), "p75": float(np.percentile(v, 75)),
            "p90": float(np.percentile(v, 90))}


def sku_groups(F: pd.DataFrame, A: pd.DataFrame, Anet: pd.DataFrame) -> dict:
    """Per-SKU WAPE over the window, grouped top 10 / bottom 10 / rest by net sales.

    Universe = SKUs that sold in the window (WAPE is undefined on zero sales);
    SKUs forecast but not sold are counted separately (phantom demand)."""
    fs, as_, ns = F.sum(), A.sum(), Anet.sum()
    sale_days = (A > 0).sum()
    abs_err = (F - A).abs().sum()
    sold = as_[as_ > 0].index
    phantom = fs[(fs > 0) & (as_ <= 0)]
    # ties broken by sku_id, exactly as metrics/forecast_accuracy.sku_groups does
    r = pd.DataFrame({"sku_id": [str(x) for x in sold], "net": ns.reindex(sold).round(2).to_numpy(), "key": list(sold)})
    top = list(r.sort_values(["net", "sku_id"], ascending=[False, True], kind="mergesort")["key"][:TOP_N])
    up = r.sort_values(["net", "sku_id"], ascending=[True, True], kind="mergesort")["key"]
    bottom = [s for s in up if s not in top and sale_days[s] >= MIN_SALE_DAYS][:TOP_N]
    rest = [s for s in sold if s not in top and s not in bottom]
    out = {"skus_sold": int(len(sold)), "phantom_skus": int(len(phantom)),
           "phantom_units": float(phantom.sum()), "units_sold": float(as_.sum()),
           "min_sale_days_bottom": MIN_SALE_DAYS}
    for name, ids in (("top10", top), ("bottom10", bottom), ("rest", rest)):
        ids = list(ids)
        if not ids:
            out[name] = {"n": 0}
            continue
        w = (abs_err[ids] / as_[ids] * 100).to_numpy()
        pooled = scores(F[ids].to_numpy(), A[ids].to_numpy())
        out[name] = {"wape_dist": dist(w), "pooled": pooled,
                     "units": float(as_[ids].sum()), "net_share": float(ns[ids].sum() / ns[sold].sum() * 100)}
    out["all"] = scores(F[list(sold)].to_numpy(), A[list(sold)].to_numpy())
    return out


# ── forecasts by horizon ─────────────────────────────────────────────────────
def brand_sim(net_a: pd.Series, units_a: pd.Series, h: int):
    """The exporter's rule at horizon h: median of the last four same weekdays on
    or before origin d-h (at least two), band = min/max units of the same days."""
    k = math.ceil(h / 7)
    lags = [7 * (k + i) for i in range(4)]
    idx = net_a.index
    nets = np.column_stack([net_a.shift(L).to_numpy() for L in lags])
    uns = np.column_stack([units_a.shift(L).to_numpy() for L in lags])
    cnt = (~np.isnan(nets)).sum(axis=1)
    with np.errstate(all="ignore"):
        fn = np.where(cnt >= 2, np.nanmedian(nets, axis=1), np.nan)
        fu = np.where(cnt >= 2, np.nanmedian(uns, axis=1), np.nan)
        lo = np.where(cnt >= 2, np.nanmin(uns, axis=1), np.nan)
        hi = np.where(cnt >= 2, np.nanmax(uns, axis=1), np.nan)
    return (pd.Series(fn, idx), pd.Series(fu, idx), pd.Series(lo, idx), pd.Series(hi, idx))


def baselines(A: pd.DataFrame, origin_lag: pd.Series) -> tuple[pd.DataFrame, pd.DataFrame]:
    """last_week and mean_7d for each row date d, given origin = d - origin_lag[d]."""
    idx = A.index
    arr = A.to_numpy()
    pos = {d: i for i, d in enumerate(idx)}
    lw = np.full(arr.shape, np.nan)
    m7 = np.full(arr.shape, np.nan)
    csum = np.vstack([np.zeros((1, arr.shape[1])), np.cumsum(arr, axis=0)])
    for i, d in enumerate(idx):
        lag = origin_lag.get(d)
        if lag is None or (isinstance(lag, float) and math.isnan(lag)):
            continue
        lag = int(lag)
        o = i - lag
        if o < 6:
            continue
        j = i - 7 * math.ceil(lag / 7)
        if j >= 0:
            lw[i] = arr[j]
        m7[i] = (csum[o + 1] - csum[o - 6]) / 7.0
    return pd.DataFrame(lw, idx, A.columns), pd.DataFrame(m7, idx, A.columns)


def build(d: dict) -> dict:
    """Per horizon label: dict of level -> (F, lo, hi, origin_lag) and the actuals."""
    atd, ssd, fnd, fsd, fkd = d["atd"], d["ssd"], d["fnd"], d["fsd"], d["fkd"]
    last = atd["date"].max()
    first = min(atd["date"].min(), fnd["date"].min()) - pd.Timedelta(days=56)
    idx = pd.date_range(first, last, freq="D")
    net = atd[atd.grain_level == "network"]
    A = {
        "network": dense(net, [], idx, None, "net_sales_inr"),
        "network_units": dense(net, [], idx, None, "units"),
        "store": dense(atd[atd.grain_level == "store"], [], idx, "store_id", "net_sales_inr"),
        "channel": dense(atd[atd.grain_level == "channel"], [], idx, "store_id", "net_sales_inr"),
        "sku": dense(ssd, [], idx, "sku_id", "units"),
        "sku_net": dense(ssd, [], idx, "sku_id", "net_sales_inr"),
    }
    bt = lambda f: f[f.horizon == "backtest"]
    out = {"idx": idx, "last": last, "A": A, "H": {}}
    stores = list(A["store"].columns)
    physical = [s for s in stores if s != "web"]

    if d["method"] == "munim-local-ensemble":
        # forecast_engine.py: the stored backtest rows ARE the 1-day-ahead forecast.
        # Exact horizons 1 / 7 / 28 come from `--engine` (engine_eval), which re-runs it.
        sf = bt(fnd).set_index("date").reindex(idx)
        st_f = dense(bt(fsd), [], idx, "store_id", "forecast_net_sales_inr")
        st_f[sf["forecast_units"].isna()] = np.nan
        sku_f = dense(bt(fkd), [], idx, "sku_id", "forecast_units").reindex(columns=A["sku"].columns, fill_value=0.0)
        sku_f[sf["forecast_units"].isna()] = np.nan
        out["H"]["stored"] = {
            "network": (sf[["forecast_net_sales_inr"]].rename(columns={"forecast_net_sales_inr": "all"}),
                        sf[["lower_80_units"]].rename(columns={"lower_80_units": "all"}),
                        sf[["upper_80_units"]].rename(columns={"upper_80_units": "all"})),
            "store": (st_f, None, None), "sku": (sku_f, None, None),
            "lag": pd.Series(1, idx, dtype=float)}
    elif d["method"].startswith("seasonal_naive"):
        # brand: exact horizons by re-simulation; "stored" = the table as written
        roll = A["sku"].rolling(28, min_periods=1).sum()
        share = roll.div(roll.sum(axis=1).replace(0, np.nan), axis=0)
        for h in (1, 7, 28):
            fn, fu, lo, hi = brand_sim(A["network"]["all"], A["network_units"]["all"], h)
            fsku = share.shift(h).mul(fu, axis=0)
            lag = pd.Series(h, idx, dtype=float)
            out["H"][f"h{h}"] = {
                "network": (fn.to_frame("all"), lo.to_frame("all"), hi.to_frame("all")),
                "store": (None, None, None),
                "sku": (fsku, None, None), "lag": lag}
        sf = bt(fnd).set_index("date").reindex(idx)
        stored_sku = dense(bt(fkd), [], idx, "sku_id", "forecast_units").reindex(columns=A["sku"].columns, fill_value=0.0)
        stored_sku[sf["forecast_units"].isna()] = np.nan
        out["H"]["stored"] = {
            "network": (sf[["forecast_net_sales_inr"]].rename(columns={"forecast_net_sales_inr": "all"}),
                        sf[["lower_80_units"]].rename(columns={"lower_80_units": "all"}),
                        sf[["upper_80_units"]].rename(columns={"upper_80_units": "all"})),
            "store": (None, None, None), "sku": (stored_sku, None, None),
            "lag": pd.Series(1, idx, dtype=float)}
        # check: stored == simulated h1
        s1 = out["H"]["h1"]["network"][0]["all"]
        both = sf["forecast_net_sales_inr"].notna() & s1.notna()
        out["stored_vs_h1_maxdiff"] = float((sf["forecast_net_sales_inr"][both] - s1[both]).abs().max())
        out["stored_vs_h1_days"] = int(both.sum())
    else:
        # legacy: stored CV folds; horizon = position in the 28-day fold
        b = bt(fnd).sort_values("date")
        start = b["date"].min()
        pos = ((b["date"] - start).dt.days % 28 + 1).to_numpy()
        lag = pd.Series(np.nan, idx)
        lag.loc[b["date"].to_numpy()] = pos.astype(float)
        sf = b.set_index("date").reindex(idx)
        fsk = bt(fsd)
        st_f = dense(fsk, [], idx, "store_id", "forecast_net_sales_inr")
        st_lo = dense(fsk, [], idx, "store_id", "lower_80_units")
        st_hi = dense(fsk, [], idx, "store_id", "upper_80_units")
        st_f[lag.isna()] = np.nan
        ch_f = pd.DataFrame({"STORES": st_f[physical].sum(axis=1, min_count=1), "web": st_f["web"]})
        sku_f = dense(bt(fkd), [], idx, "sku_id", "forecast_units").reindex(columns=A["sku"].columns, fill_value=0.0)
        sku_f[lag.isna()] = np.nan
        full = {"network": (sf[["forecast_net_sales_inr"]].rename(columns={"forecast_net_sales_inr": "all"}),
                            sf[["lower_80_units"]].rename(columns={"lower_80_units": "all"}),
                            sf[["upper_80_units"]].rename(columns={"upper_80_units": "all"})),
                "store": (st_f, st_lo, st_hi), "channel": (ch_f, None, None), "sku": (sku_f, None, None)}

        def sub(lo_p: int, hi_p: int) -> dict:
            m = (lag >= lo_p) & (lag <= hi_p)
            res = {}
            for k, (f, l, h) in full.items():
                ff = f.copy()
                ff[~m] = np.nan
                res[k] = (ff, l, h)
            res["lag"] = lag.where(m)
            return res

        out["H"]["stored"] = dict(full, lag=lag)
        for name, (a, z) in {"h1": (1, 1), "h7": (7, 7), "h28": (28, 28), "h1-7": (1, 7),
                             "h8-14": (8, 14), "h15-21": (15, 21), "h22-28": (22, 28)}.items():
            out["H"][name] = sub(a, z)
    return out


def window_mask(idx: pd.DatetimeIndex, last: pd.Timestamp, days: int | None) -> np.ndarray:
    if days is None:
        return np.ones(len(idx), bool)
    return (idx > last - pd.Timedelta(days=days)) & (idx <= last)


def evaluate(B: dict, dd: pd.DataFrame) -> dict:
    idx, last, A = B["idx"], B["last"], B["A"]
    res: dict = {}
    for hname, H in B["H"].items():
        lw, m7 = {}, {}
        for lvl in ("network", "store", "channel", "sku"):
            if lvl in H and H[lvl][0] is not None and lvl in A:
                lw[lvl], m7[lvl] = baselines(A[lvl], H["lag"])
        hres = {}
        for wname, wd in list(WINDOWS.items()) + [("all", None)]:
            wm = window_mask(idx, last, wd)
            row = {}
            for lvl in ("network", "store", "channel"):
                if lvl not in H or H[lvl][0] is None:
                    continue
                F, lo, hi = H[lvl]
                cols = list(F.columns)
                Aw = A[lvl].reindex(columns=cols, fill_value=0.0)[wm]
                Fw = F[wm]
                valid = ~Fw.isna().all(axis=1)
                if not valid.any():
                    continue
                Fw, Aw = Fw[valid], Aw[valid]
                band_lo = band_hi = None
                band_A = None
                if lo is not None and hi is not None:
                    au = A["network_units"] if lvl == "network" else None
                    if au is not None:
                        band_lo, band_hi = lo[wm][valid].to_numpy(), hi[wm][valid].to_numpy()
                        band_A = au[wm][valid].to_numpy()
                eng = scores(Fw.to_numpy(), Aw.to_numpy())
                if band_A is not None:
                    eng["band"] = scores(band_A, band_A, band_lo, band_hi)["band"]
                row[lvl] = {
                    "days": int(valid.sum()),
                    "engine": eng,
                    "last_week": scores(lw[lvl][wm][valid].reindex(columns=cols).to_numpy(), Aw.to_numpy()),
                    "mean_7d": scores(m7[lvl][wm][valid].reindex(columns=cols).to_numpy(), Aw.to_numpy()),
                }
                if lvl in ("store", "channel"):
                    row[lvl]["per_series"] = {c: scores(Fw[c].to_numpy(), Aw[c].to_numpy())["wape"] for c in cols}
            if "sku" in H and H["sku"][0] is not None:
                F = H["sku"][0]
                Fw = F[wm]
                valid = ~Fw.isna().all(axis=1)
                if valid.any():
                    Fw = Fw[valid].fillna(0.0)
                    Aw = A["sku"][wm][valid]
                    Nw = A["sku_net"][wm][valid]
                    row["sku"] = {"days": int(valid.sum()), "engine": sku_groups(Fw, Aw, Nw),
                                  "last_week": sku_groups(lw["sku"][wm][valid].fillna(0.0), Aw, Nw),
                                  "mean_7d": sku_groups(m7["sku"][wm][valid].fillna(0.0), Aw, Nw)}
            hres[wname] = row
        # network error by month and by occasion phase (where it fails)
        F = H["network"][0]["all"]
        a = A["network"]["all"]
        ok = F.notna()
        frame = pd.DataFrame({"F": F[ok], "A": a[ok], "LW": lw["network"]["all"][ok], "M7": m7["network"]["all"][ok]})
        frame["month"] = frame.index.strftime("%Y-%m")
        by_m = {}
        for mth, g in frame.groupby("month"):
            by_m[mth] = {"days": len(g), "actual": float(g.A.sum()), "engine": scores(g.F, g.A),
                         "last_week": scores(g.LW, g.A), "mean_7d": scores(g.M7, g.A)}
        hres["by_month"] = by_m
        ph = dd.set_index("date")["occasion_phase"].reindex(frame.index).fillna("none").astype(str)
        by_p = {}
        for p, g in frame.groupby(ph.to_numpy()):
            by_p[p] = {"days": len(g), "engine": scores(g.F, g.A), "last_week": scores(g.LW, g.A),
                       "mean_7d": scores(g.M7, g.A)}
        hres["by_occasion_phase"] = by_p
        res[hname] = hres
    return res


def network_candidates(B: dict) -> dict:
    """Network only: the engine against every simple benchmark at the same origin,
    including two the brand forecast could become —
      wkday_med4        median of the last four same weekdays on or before the origin
                        (the brand engine's own rule; on brand data it IS the engine)
      wkday_med4_trend  the same, x (the 7 days ending at the origin ÷ the weekly
                        average of the 28 days ending at the origin): a growth-aware
                        seasonal naive
    """
    idx, last = B["idx"], B["last"]
    a = B["A"]["network"]["all"].to_numpy()
    cs = np.concatenate([[0.0], np.cumsum(a)])
    out = {}
    for hname, H in B["H"].items():
        lag = H["lag"]
        F = H["network"][0]["all"].to_numpy()
        n = len(idx)
        lw, m7, med4, med4t = (np.full(n, np.nan) for _ in range(4))
        for i, d in enumerate(idx):
            L = lag.get(d)
            if L is None or (isinstance(L, float) and math.isnan(L)) or np.isnan(F[i]):
                continue
            L = int(L)
            o = i - L
            if o < 27:
                continue
            k = math.ceil(L / 7)
            lw[i] = a[i - 7 * k]
            m7[i] = (cs[o + 1] - cs[o - 6]) / 7
            vals = [a[i - 7 * (k + j)] for j in range(4) if i - 7 * (k + j) >= 0]
            med4[i] = np.median(vals) if len(vals) >= 2 else np.nan
            wk28 = (cs[o + 1] - cs[o - 27]) / 4
            trend = ((cs[o + 1] - cs[o - 6]) / wk28) if wk28 > 0 else 1.0
            med4t[i] = med4[i] * trend
        res = {}
        for wname, wd in list(WINDOWS.items()) + [("all", None)]:
            wm = window_mask(idx, last, wd) & ~np.isnan(F) & ~np.isnan(m7)
            if not wm.any():
                continue
            res[wname] = {"days": int(wm.sum()),
                          **{k: scores(v[wm], a[wm]) for k, v in
                             (("engine", F), ("last_week", lw), ("mean_7d", m7),
                              ("wkday_med4", med4), ("wkday_med4_trend", med4t))}}
        out[hname] = res
    return out


def md_candidates(c: dict) -> str:
    L = ["", "### Network: engine vs every benchmark at the same origin (WAPE / bias Σ)", "",
         "| horizon | window | days | engine | last week | 7-day mean | weekday median ×4 | weekday median ×4 × trend |",
         "|---|---|---:|---:|---:|---:|---:|---:|"]
    for h, rows in c.items():
        for w, r in rows.items():
            cell = lambda k: f"{f(r[k]['wape'])} / {f(r[k]['bias'])}"
            L.append(f"| {h} | {w} | {r['days']} | {cell('engine')} | {cell('last_week')} | {cell('mean_7d')} | "
                     f"{cell('wkday_med4')} | {cell('wkday_med4_trend')} |")
    return "\n".join(L) + "\n"


# ── report ───────────────────────────────────────────────────────────────────
def f(x, nd=1):
    return "–" if x is None else f"{x:.{nd}f}"


def md(mode: str, method: str, res: dict, B: dict) -> str:
    L = [f"## {mode}: `{method}` (latest actual {B['last'].date()})", ""]
    hs = [h for h in res]
    L += ["### Network (net sales, ₹) — engine vs baselines", "",
          "| horizon | window | days | WAPE | MAPE (zero days excl.) | MdAPE | bias Σ | MSPE | band | last-week WAPE | 7d-mean WAPE |",
          "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for h in hs:
        for w in list(WINDOWS) + ["all"]:
            r = res[h].get(w, {}).get("network")
            if not r:
                continue
            e = r["engine"]
            L.append(f"| {h} | {w} | {r['days']} | {f(e['wape'])} | {f(e['mape'])} ({e['zero_rows_excluded']}) | "
                     f"{f(e['mdape'])} | {f(e['bias'], 1)} | {f(e['mspe'])} | {f(e.get('band'))} | "
                     f"{f(r['last_week']['wape'])} | {f(r['mean_7d']['wape'])} |")
    for lvl in ("store", "channel"):
        if not any(res[h].get("all", {}).get(lvl) for h in hs):
            continue
        L += ["", f"### {lvl.title()} (net sales, ₹, pooled over series-days)", "",
              "| horizon | window | WAPE | MAPE (excl.) | bias Σ | last-week WAPE | 7d-mean WAPE | per-series WAPE |",
              "|---|---|---:|---:|---:|---:|---:|---|"]
        for h in hs:
            for w in ("last_7d", "last_30d", "all"):
                r = res[h].get(w, {}).get(lvl)
                if not r:
                    continue
                e = r["engine"]
                per = ", ".join(f"{k} {f(v, 0)}" for k, v in r["per_series"].items())
                L.append(f"| {h} | {w} | {f(e['wape'])} | {f(e['mape'])} ({e['zero_rows_excluded']}) | {f(e['bias'])} | "
                         f"{f(r['last_week']['wape'])} | {f(r['mean_7d']['wape'])} | {per} |")
    L += ["", "### SKU (units) — per-SKU WAPE over the window, by group", "",
          "| horizon | window | method | group | SKUs | mean | median | p25 | p75 | p90 | pooled WAPE | pooled MAPE (excl.) | bias Σ |",
          "|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for h in hs:
        for w in ("last_7d", "last_30d", "last_90d"):
            r = res[h].get(w, {}).get("sku")
            if not r:
                continue
            for meth in ("engine", "last_week", "mean_7d"):
                g = r[meth]
                for grp in ("top10", "bottom10", "rest"):
                    x = g.get(grp, {})
                    if not x.get("wape_dist", {}).get("n"):
                        continue
                    dsx, p = x["wape_dist"], x["pooled"]
                    L.append(f"| {h} | {w} | {meth} | {grp} | {dsx['n']} | {f(dsx['mean'])} | {f(dsx['median'])} | "
                             f"{f(dsx['p25'])} | {f(dsx['p75'])} | {f(dsx['p90'])} | {f(p['wape'])} | "
                             f"{f(p['mape'])} ({p['zero_rows_excluded']}) | {f(p['bias'])} |")
    h0 = "stored"
    L += ["", f"### Network by month ({h0} forecast)", "",
          "| month | days | actual ₹ | WAPE | bias Σ | last-week WAPE | 7d-mean WAPE |", "|---|---:|---:|---:|---:|---:|---:|"]
    for m, r in res[h0]["by_month"].items():
        L.append(f"| {m} | {r['days']} | {r['actual']:,.0f} | {f(r['engine']['wape'])} | {f(r['engine']['bias'])} | "
                 f"{f(r['last_week']['wape'])} | {f(r['mean_7d']['wape'])} |")
    L += ["", f"### Network by occasion phase ({h0} forecast)", "",
          "| phase | days | WAPE | bias Σ | last-week WAPE | 7d-mean WAPE |", "|---|---:|---:|---:|---:|---:|"]
    for p, r in res[h0]["by_occasion_phase"].items():
        L.append(f"| {p} | {r['days']} | {f(r['engine']['wape'])} | {f(r['engine']['bias'])} | "
                 f"{f(r['last_week']['wape'])} | {f(r['mean_7d']['wape'])} |")
    return "\n".join(L) + "\n"


# ── the new engine (forecast_engine.py), rolling origin at exact horizons ──────
ENGINE_HORIZONS = (1, 7, 14, 28, 30)   # 30 since 4-Oct-2026 (the engine forecasts 30 days)
GATE_HORIZONS = (1, 7, 30)               # the onboarding gates (munim-forecast-onboarding skill)
BAND_GATE = (70.0, 90.0)                 # "80%" band coverage counted as near 80%


def _engine_at(P: np.ndarray, org: np.ndarray, T: int, h: int) -> np.ndarray:
    """(T,) forecast for each target day made h days earlier (NaN where none)."""
    F = np.full(T, np.nan)
    t = org + h
    ok = t < T
    F[t[ok]] = P[ok, h - 1]
    return F


def _simple_baselines(a: np.ndarray, h: int) -> dict:
    """last_week, mean_7d, wkday_med4 (the d2c exporter's rule) and
    wkday_med4_trend, each given the same origin (target - h)."""
    n = len(a)
    cs = np.concatenate([[0.0], np.cumsum(a)])
    out = {k: np.full(n, np.nan) for k in ("last_week", "mean_7d", "wkday_med4", "wkday_med4_trend")}
    k = math.ceil(h / 7)
    for i in range(n):
        o = i - h
        if o < 27:
            continue
        out["last_week"][i] = a[i - 7 * k]
        out["mean_7d"][i] = (cs[o + 1] - cs[o - 6]) / 7
        vals = [a[i - 7 * (k + j)] for j in range(4) if i - 7 * (k + j) >= 0]
        med = np.median(vals) if len(vals) >= 2 else np.nan
        out["wkday_med4"][i] = med
        wk28 = (cs[o + 1] - cs[o - 27]) / 4
        out["wkday_med4_trend"][i] = med * (((cs[o + 1] - cs[o - 6]) / wk28) if wk28 > 0 else 1.0)
    return out


def engine_eval(data: Path, baseline_dir: "Path | None", mode: str, end: "str | None" = None,
                cfg=None) -> dict:
    """Score forecast_engine at horizons 1, 7, 28 against every baseline, at
    network and SKU grain, with band coverage. `baseline_dir` holds the forecast
    tables the folder had before the new engine (the current engine)."""
    import time
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "artifacts" / "data-service"))
    import forecast_engine as fe  # noqa: PLC0415

    t0 = time.perf_counter()
    res = fe.run(data, cfg)
    runtime = dict(res.timings, eval_wall_s=None)
    inp, org = res.inputs, res.origins
    idx, T = inp.idx, len(inp.idx)
    last = min(idx[-1], pd.Timestamp(end)) if end else idx[-1]
    A = res.actual[("NETWORK", "net")]
    AU = res.actual[("NETWORK", "units")]
    Pn, Pu, Bu = res.paths[("NETWORK", "net")], res.paths[("NETWORK", "units")], res.bands[("NETWORK", "units")]

    # the current engine, re-simulated (brand) or as stored (legacy, lag-matched)
    old = None
    if baseline_dir is not None and (baseline_dir / "forecast_network_day.parquet").exists():
        old = pd.read_parquet(baseline_dir / "forecast_network_day.parquet")
        old["date"] = _dates(old["date"])
        old = old[old["horizon"] == "backtest"].set_index("date").reindex(idx)
    a_s, u_s = pd.Series(A, idx), pd.Series(AU, idx)

    out: dict = {"mode": mode, "method": fe.METHOD, "version": fe.MODEL_VERSION, "latest": str(last.date()),
                 "factors": inp.factors.as_list(), "network": {}, "sku": {}, "lag_matched": {}}
    for h in ENGINE_HORIZONS:
        F = _engine_at(Pn, org, T, h)
        lo = _engine_at(Bu[:, :, 0], org, T, h)
        hi = _engine_at(Bu[:, :, 1], org, T, h)
        base = _simple_baselines(A, h)
        if mode == "brand":
            base["current"] = brand_sim(a_s, u_s, h)[0].to_numpy()
        rows = {}
        for wname, wd in list(WINDOWS.items()) + [("all", None)]:
            m = window_mask(idx, last, wd) & np.isfinite(F) & np.isfinite(base["mean_7d"])
            if not m.any():
                continue
            r = {"days": int(m.sum()), "engine": scores(F[m], A[m])}
            r["engine"]["band"] = scores(AU[m], AU[m], lo[m], hi[m])["band"]
            for k, v in base.items():
                r[k] = scores(v[m], A[m])
            rows[wname] = r
        # by month and occasion phase, engine vs the best simple baselines
        fr = pd.DataFrame({"F": F, "A": A, "LW": base["last_week"], "M7": base["mean_7d"],
                           "TR": base["wkday_med4_trend"]}, index=idx)
        fr = fr[np.isfinite(fr["F"]) & np.isfinite(fr["M7"])]
        rows["by_month"] = {mth: {"days": len(g), "actual": float(g.A.sum()),
                                  **{k: scores(g[c], g.A)["wape"] for k, c in
                                     (("engine", "F"), ("last_week", "LW"), ("mean_7d", "M7"), ("trend", "TR"))}}
                            for mth, g in fr.groupby(fr.index.strftime("%Y-%m"))}
        dd = pd.read_parquet(data / "dim_date.parquet")
        dd["date"] = _dates(dd["date"])
        ph = dd.drop_duplicates("date").set_index("date")["occasion_phase"].reindex(fr.index)
        ph = ph.astype(object).where(ph.notna(), "none").astype(str)
        rows["by_phase"] = {p: {"days": len(g), **{k: scores(g[c], g.A)["wape"] for k, c in
                                                    (("engine", "F"), ("last_week", "LW"), ("mean_7d", "M7"),
                                                     ("trend", "TR"))},
                                "engine_bias": scores(g.F, g.A)["bias"]}
                            for p, g in fr.groupby(ph.to_numpy())}
        out["network"][f"h{h}"] = rows

    # the next 30 days as ONE total (what a monthly plan reads): the engine's
    # 30-day sum at each origin against the actual sum, vs the last 30 days'
    # total and the 7-day mean x 30, over origins whose 30 days have all passed
    cs = np.concatenate([[0.0], np.cumsum(A)])
    tot: dict = {}
    o_ok = org[(org + 30 < T) & (org >= 29)]
    if len(o_ok):
        i_ok = np.searchsorted(org, o_ok)
        F30 = np.nansum(Pn[i_ok, :30], axis=1)
        A30 = cs[o_ok + 31] - cs[o_ok + 1]
        L30 = cs[o_ok + 1] - cs[o_ok - 29]
        M7 = (cs[o_ok + 1] - cs[o_ok - 6]) / 7 * 30
        o_last = o_ok[-1]
        for wname, wd in (("last_90d", 90), ("last_180d", 180), ("last_365d", 365), ("all", None)):
            m = np.ones(len(o_ok), bool) if wd is None else (o_ok > o_last - wd)
            tot[wname] = {"origins": int(m.sum()), "engine": scores(F30[m], A30[m]),
                          "last_30d_total": scores(L30[m], A30[m]), "mean_7d_x30": scores(M7[m], A30[m])}
    out["total30"] = tot

    # legacy: LightGBM's stored folds, each day compared at ITS lead time (1..28)
    if mode == "legacy" and old is not None and old["forecast_net_sales_inr"].notna().any():
        b = old["forecast_net_sales_inr"].astype(float)
        have = b.notna().to_numpy()
        days = np.flatnonzero(have)
        start = days[0]
        lag = ((days - start) % 28) + 1
        E = np.full(T, np.nan)
        for d, L in zip(days, lag):
            o = d - L
            j = np.searchsorted(org, o)
            if j < len(org) and org[j] == o:
                E[d] = Pn[j, L - 1]
        Lg = np.full(T, np.nan)
        Lg[days] = b.to_numpy()[days]
        for wname, wd in list(WINDOWS.items()) + [("all", None)]:
            m = window_mask(idx, last, wd) & np.isfinite(E) & np.isfinite(Lg)
            if m.any():
                out["lag_matched"][wname] = {"days": int(m.sum()), "engine": scores(E[m], A[m]),
                                             "lightgbm": scores(Lg[m], A[m])}

    # SKU grain (units, SKU summed over stores), the engine at each horizon
    ssd = pd.read_parquet(data / "sales_sku_day.parquet", columns=["date", "sku_id", "units", "net_sales_inr"])
    ssd["date"] = _dates(ssd["date"])
    ssd["sku_id"] = ssd["sku_id"].astype(str)
    Au = dense(ssd, [], idx, "sku_id", "units")
    An = dense(ssd, [], idx, "sku_id", "net_sales_inr")
    cols = {k: j for j, k in enumerate(Au.columns)}
    roll = Au.rolling(28, min_periods=1).sum()
    share28 = roll.div(roll.sum(axis=1).replace(0, np.nan), axis=0)
    for h in ENGINE_HORIZONS:
        Fk = np.zeros((T, len(cols)))
        okrow = np.zeros(T, bool)
        for s in inp.stores:
            sk = res.sku_frames[s]
            Pus = res.paths[(s, "units")]
            jj = np.array([cols[x] for x in sk["ids"]], int)
            t = org + h
            ok = (t < T) & np.isfinite(Pus[:, h - 1])
            contrib = sk["share_units"][ok] * Pus[ok, h - 1][:, None]
            np.add.at(Fk, (t[ok][:, None], jj[None, :]), contrib)
            okrow[t[ok]] = True
        Fdf = pd.DataFrame(Fk, idx, Au.columns)
        lag = pd.Series(float(h), idx)
        lw, m7 = baselines(Au, lag)
        meths = {"engine": Fdf, "last_week": lw, "mean_7d": m7}
        if mode == "brand":
            fu = brand_sim(a_s, u_s, h)[1]
            meths["current"] = share28.shift(h).mul(fu, axis=0)
        rows = {}
        for wname in ("last_7d", "last_30d", "last_90d"):
            wm = window_mask(idx, last, WINDOWS[wname]) & okrow & m7.notna().any(axis=1).to_numpy()
            if not wm.any():
                continue
            rows[wname] = {k: sku_groups(v[wm].fillna(0.0), Au[wm], An[wm]) for k, v in meths.items()}
        out["sku"][f"h{h}"] = rows

    # SKU-day band coverage (1 day ahead), pooled
    cov_in, cov_n = 0, 0
    for s in inp.stores:
        edges, mult = fe.sku_band_ratios(res, s)
        sk = res.sku_frames[s]
        U = inp.sku_units[s]
        Fu = sk["share_units"] * np.nan_to_num(res.paths[(s, "units")][:, :1])
        t = org + 1
        for i in range(len(org)):
            if t[i] >= T or idx[t[i]] <= last - pd.Timedelta(days=30):
                continue
            f = Fu[i]
            live = f > 0
            b = np.clip(np.digitize(f[live], edges) - 1, 0, len(edges) - 2)
            m = mult[i]
            if not np.isfinite(m).any():
                continue
            lo_, hi_ = f[live] * np.nan_to_num(m[b, 0]), f[live] * np.nan_to_num(m[b, 1], nan=3.0)
            a = U[t[i], live]
            cov_in += int(((a >= lo_ - 1e-9) & (a <= hi_ + 1e-9)).sum())
            cov_n += int(live.sum())
    out["sku_band_coverage_30d"] = round(cov_in / cov_n * 100, 1) if cov_n else None
    runtime["eval_wall_s"] = round(time.perf_counter() - t0, 1)
    out["runtime"] = runtime
    return out


def gates(e: dict) -> "list[dict]":
    """The onboarding gates: the engine beats the best naive baseline (same
    weekday last week, 7-day mean) at 1, 7 and 30 days ahead over the last 90
    and 365 days, and its band covers 70-90% of days over the last 365."""
    out = []
    for h in GATE_HORIZONS:
        rows = e["network"].get(f"h{h}", {})
        for w in ("last_90d", "last_365d"):
            r = rows.get(w)
            if not r:
                continue
            best = min((r[k]["wape"], k) for k in ("last_week", "mean_7d") if r[k]["wape"] is not None)
            out.append({"gate": f"beats naive, {h} day{'s' if h > 1 else ''} ahead, {w}",
                        "engine": r["engine"]["wape"], "naive": best[0], "naive_name": best[1],
                        "pass": r["engine"]["wape"] is not None and r["engine"]["wape"] < best[0]})
        r = rows.get("last_365d") or rows.get("all")
        if r and r["engine"].get("band") is not None:
            b = r["engine"]["band"]
            out.append({"gate": f"band coverage, {h} day{'s' if h > 1 else ''} ahead, last 365d",
                        "engine": b, "naive": None, "naive_name": "70-90%",
                        "pass": BAND_GATE[0] <= b <= BAND_GATE[1]})
    return out


def md_engine(e: dict) -> str:
    L = [f"## {e['mode']}: new engine `{e['method']}` {e['version']} (latest actual {e['latest']})", "",
         "### Factors detected", "", "| factor | kind | status | source | note |", "|---|---|---|---|---|"]
    L += [f"| {x['name']} | {x['kind']} | {x['status']} | {x['source']} | {x['note']} |" for x in e["factors"]]
    has_cur = any("current" in r for rows in e["network"].values() for k, r in rows.items() if k in WINDOWS or k == "all")
    L += ["", "### Network (net sales, ₹) — WAPE / bias Σ, engine vs baselines at the same origin", "",
          "| horizon | window | days | engine | 80% band | MAPE | last week | 7-day mean | weekday median ×4 | ×4 × trend |"
          + (" current engine |" if has_cur else ""),
          "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|" + ("---:|" if has_cur else "")]
    for h, rows in e["network"].items():
        for w in list(WINDOWS) + ["all"]:
            r = rows.get(w)
            if not r:
                continue
            c = lambda k: f"{f(r[k]['wape'])} / {f(r[k]['bias'])}"
            L.append(f"| {h} | {w} | {r['days']} | **{c('engine')}** | {f(r['engine'].get('band'), 0)}% | "
                     f"{f(r['engine']['mape'])} | {c('last_week')} | {c('mean_7d')} | {c('wkday_med4')} | "
                     f"{c('wkday_med4_trend')} |" + (f" {c('current')} |" if has_cur else ""))
    if e.get("lag_matched"):
        L += ["", "### Legacy: engine vs LightGBM at the same lead time (each day at its fold position, 1–28 days)", "",
              "| window | days | engine WAPE / bias | LightGBM WAPE / bias |", "|---|---:|---:|---:|"]
        for w, r in e["lag_matched"].items():
            L.append(f"| {w} | {r['days']} | {f(r['engine']['wape'])} / {f(r['engine']['bias'])} | "
                     f"{f(r['lightgbm']['wape'])} / {f(r['lightgbm']['bias'])} |")
    L += ["", "### SKU (units) — per-SKU WAPE over the window: median (pooled), by group", "",
          "| horizon | window | method | top 10 | bottom 10 | rest | all pooled WAPE / bias |", "|---|---|---|---:|---:|---:|---:|"]
    for h, rows in e["sku"].items():
        for w, ms in rows.items():
            for meth, g in ms.items():
                cell = lambda grp: (f"{f(g[grp]['wape_dist']['median'])} ({f(g[grp]['pooled']['wape'])})"
                                    if g.get(grp, {}).get("wape_dist", {}).get("n") else "–")
                L.append(f"| {h} | {w} | {meth} | {cell('top10')} | {cell('bottom10')} | {cell('rest')} | "
                         f"{f(g['all']['wape'])} / {f(g['all']['bias'])} |")
    L += ["", f"SKU-day 80% band coverage, 1 day ahead, last 30 days: {e.get('sku_band_coverage_30d')}%", ""]
    if e.get("total30"):
        L += ["### The next 30 days as one total (net sales), by origin window", "",
              "| window | origins | engine WAPE / bias | last 30 days' total | 7-day mean × 30 |", "|---|---:|---:|---:|---:|"]
        for w, r in e["total30"].items():
            c = lambda k: f"{f(r[k]['wape'])} / {f(r[k]['bias'])}"
            L.append(f"| {w} | {r['origins']} | **{c('engine')}** | {c('last_30d_total')} | {c('mean_7d_x30')} |")
        L.append("")
    L += ["### Onboarding gates", "", "| gate | engine | best naive | pass |", "|---|---:|---:|---|"]
    for g in gates(e):
        nv = f"{f(g['naive'])} ({g['naive_name']})" if g["naive"] is not None else g["naive_name"]
        L.append(f"| {g['gate']} | {f(g['engine'])} | {nv} | {'PASS' if g['pass'] else 'FAIL'} |")
    L.append("")
    h1 = e["network"].get("h1", {})
    L += ["### Network by month (1 day ahead, WAPE)", "", "| month | days | actual ₹ | engine | last week | 7-day mean | ×4 × trend |",
          "|---|---:|---:|---:|---:|---:|---:|"]
    for m, r in h1.get("by_month", {}).items():
        L.append(f"| {m} | {r['days']} | {r['actual']:,.0f} | {f(r['engine'])} | {f(r['last_week'])} | {f(r['mean_7d'])} | {f(r['trend'])} |")
    L += ["", "### Network by occasion phase (1 day ahead, WAPE)", "", "| phase | days | engine | engine bias | last week | 7-day mean | ×4 × trend |",
          "|---|---:|---:|---:|---:|---:|---:|"]
    for p, r in h1.get("by_phase", {}).items():
        L.append(f"| {p} | {r['days']} | {f(r['engine'])} | {f(r['engine_bias'])} | {f(r['last_week'])} | {f(r['mean_7d'])} | {f(r['trend'])} |")
    L += ["", f"Runtime: {e['runtime']}", ""]
    return "\n".join(L) + "\n"


# ── orders, AOV and the two revenue forecasts (4-Oct-2026) ───────────────────
MEASURE_HORIZONS = (1, 7, 14, 30)
MEASURE_WINDOWS = {"last_30d": 30, "last_90d": 90, "last_365d": 365, "all": None}
MEASURES = (("orders", "orders", "orders"), ("aov", "aov", "AOV (₹ per order)"),
            ("net_oxa", "net_oxa", "revenue = orders × AOV (₹)"), ("net_direct", "net_direct", "revenue, direct (₹)"))


def diebold_mariano(e1: np.ndarray, e2: np.ndarray, h: int) -> dict:
    """Diebold-Mariano on absolute-error loss (what WAPE sums), with the
    Harvey-Leybourne-Newbold small-sample correction and a Newey-West variance
    over h-1 lags (an h-step forecast's errors overlap). d = |e1| - |e2|:
    negative = the first forecast is better. Two-sided p from the normal
    (n >= 30 throughout; no scipy in the service image)."""
    d = np.abs(np.asarray(e1, float)) - np.abs(np.asarray(e2, float))
    d = d[np.isfinite(d)]
    n = len(d)
    if n < 10 or n <= 2 * h:
        # too few days for an h-step test: the HLN factor (n + 1 - 2h + h(h-1)/n) / n
        # reaches 0 at n = h = 30, which would read as "no difference" (p = 1)
        return {"n": n, "mean_diff": float(d.mean()) if n else None, "stat": None, "p": None}
    m = float(d.mean())
    dc = d - m
    g = [float(np.dot(dc[k:], dc[:n - k]) / n) for k in range(0, min(h, n - 1))]
    var = (g[0] + 2 * sum(g[1:])) / n
    if var <= 0:
        var = g[0] / n
    stat = m / math.sqrt(var) if var > 0 else 0.0
    stat *= math.sqrt(max((n + 1 - 2 * h + h * (h - 1) / n) / n, 1e-12))
    p = math.erfc(abs(stat) / math.sqrt(2.0))
    return {"n": n, "mean_diff": m, "stat": stat, "p": p}


def measures_eval(data: Path, cfg=None, end: "str | None" = None) -> dict:
    """Network orders, AOV, orders x AOV revenue and direct revenue at 1 / 7 /
    14 / 30 days ahead: WAPE, bias and 80% band coverage of the engine against
    the naive baselines at the same origin, and Diebold-Mariano tests —
    orders x AOV vs direct revenue, and each engine forecast vs its best naive."""
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "artifacts" / "data-service"))
    import forecast_engine as fe  # noqa: PLC0415

    res = fe.run(data, cfg, sku=False)
    if not res.has_orders:
        return {"has_orders": False}
    inp, org = res.inputs, res.origins
    idx, T = inp.idx, len(inp.idx)
    last = min(idx[-1], pd.Timestamp(end)) if end else idx[-1]
    tot_net = res.actual[("NETWORK", "net")]
    tot_ord = res.actual[("NETWORK", "orders")]
    aov_fill = fe.aov_series(tot_net, tot_ord)
    out: dict = {"has_orders": True, "revenue_published": res.revenue, "latest": str(last.date()),
                 "method": fe.METHOD, "version": fe.MODEL_VERSION, "runtime": res.timings,
                 "measures": {}, "dm": []}
    errs: dict = {}
    for key, pkey, label in MEASURES:
        A = res.actual[("NETWORK", pkey)]
        P = res.paths[("NETWORK", pkey)]
        B = res.bands.get(("NETWORK", pkey))
        rows = {}
        for h in MEASURE_HORIZONS:
            F = _engine_at(P, org, T, h)
            lo = _engine_at(B[:, :, 0], org, T, h) if B is not None else None
            hi = _engine_at(B[:, :, 1], org, T, h) if B is not None else None
            if key == "aov":
                base = _simple_baselines(aov_fill, h)
            elif key == "orders":
                base = _simple_baselines(tot_ord, h)
            else:
                base = _simple_baselines(tot_net, h)
            if key == "net_oxa":
                # the naive revenue rule built the same way: naive orders x naive AOV
                bo, ba = _simple_baselines(tot_ord, h), _simple_baselines(aov_fill, h)
                base = {k: bo[k] * ba[k] for k in ("last_week", "mean_7d")}
            hr = {}
            for wname, wd in MEASURE_WINDOWS.items():
                m = window_mask(idx, last, wd) & np.isfinite(F) & np.isfinite(base["mean_7d"]) & np.isfinite(A)
                if not m.any():
                    continue
                r = {"days": int(m.sum()), "engine": scores(F[m], A[m])}
                if lo is not None:
                    r["engine"]["band"] = scores(A[m], A[m], lo[m], hi[m])["band"]
                for k in ("last_week", "mean_7d"):
                    r[k] = scores(base[k][m], A[m])
                best = min(("last_week", "mean_7d"), key=lambda k: r[k]["wape"] if r[k]["wape"] is not None else 1e9)
                r["best_naive"] = best
                r["dm_vs_best_naive"] = diebold_mariano(F[m] - A[m], base[best][m] - A[m], h)
                hr[wname] = r
                errs[(key, h, wname)] = (F - A, m)
            rows[f"h{h}"] = hr
        out["measures"][key] = {"label": label, "rows": rows}
    for h in MEASURE_HORIZONS:
        for wname in MEASURE_WINDOWS:
            a, b = errs.get(("net_oxa", h, wname)), errs.get(("net_direct", h, wname))
            if a is None or b is None:
                continue
            m = a[1] & b[1]
            out["dm"].append({"h": h, "window": wname, **diebold_mariano(a[0][m], b[0][m], h)})
    return out


def md_measures(e: dict, mode: str) -> str:
    if not e.get("has_orders"):
        return f"## {mode}: no order data — no orders / AOV forecast\n"
    L = [f"## {mode}: orders, AOV and revenue two ways — `{e['method']}` {e['version']} (latest actual {e['latest']})",
         "", f"Published revenue: **{e['revenue_published']}**", "",
         "WAPE / bias Σ (%); band = share of days inside the 80% band; DM p = Diebold-Mariano (absolute error, HLN, "
         "Newey-West h-1 lags) of the engine against the better naive in that window.", ""]
    for key, m in e["measures"].items():
        L += [f"### {m['label']}", "",
              "| days ahead | window | days | engine | 80% band | last week | 7-day mean | DM vs best naive (p) |",
              "|---:|---|---:|---:|---:|---:|---:|---:|"]
        for h, hr in m["rows"].items():
            for w, r in hr.items():
                c = lambda k: f"{f(r[k]['wape'])} / {f(r[k]['bias'])}"
                dm_ = r["dm_vs_best_naive"]
                dmc = "–" if dm_["p"] is None else f"{'better' if dm_['mean_diff'] < 0 else 'worse'} (p {dm_['p']:.3f})"
                L.append(f"| {h[1:]} | {w} | {r['days']} | **{c('engine')}** | {f(r['engine'].get('band'), 0)}% | "
                         f"{c('last_week')} | {c('mean_7d')} | {dmc} |")
        L.append("")
    L += ["### Orders × AOV against direct revenue (Diebold-Mariano, absolute error)", "",
          "| days ahead | window | days | mean |e| difference ₹ (− = orders × AOV better) | stat | p |",
          "|---:|---|---:|---:|---:|---:|"]
    for r in e["dm"]:
        if r["p"] is None:
            continue
        L.append(f"| {r['h']} | {r['window']} | {r['n']} | {r['mean_diff']:,.0f} | {r['stat']:.2f} | {r['p']:.3f} |")
    L += ["", f"Runtime: {e['runtime']}", ""]
    return "\n".join(L) + "\n"


def monthly_eval(data: Path, cfg=None) -> dict:
    """The monthly projection's rolling-origin backtest (month-end origins,
    1..12 months ahead) — the same function the published forecast_month
    table comes from — scored against the run rate (last 28 days x days in
    the month) and the seasonal naive (same month last year x the last three
    months' growth on the year before)."""
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "artifacts" / "data-service"))
    import forecast_engine as fe  # noqa: PLC0415
    import forecast_monthly as fm  # noqa: PLC0415

    res = fe.run(data, cfg, sku=False)
    mr = fm.run(res, data)
    bt = mr.backtest
    out = {"notes": mr.notes, "sigma": {k: [round(float(x), 3) for x in v] for k, v in mr.sigma.items()},
           "scores": {}, "rows": json.loads(mr.rows.to_json(orient="records", date_format="iso"))}
    if len(bt):
        recent = sorted(bt["origin_date"].unique())[-12:]
        for s in sorted(bt["series"].unique()):
            out["scores"][s] = {
                "all_origins": json.loads(fm.backtest_scores(bt, s).to_json(orient="records")),
                "last_12_origins": json.loads(fm.backtest_scores(bt[bt["origin_date"].isin(recent)], s)
                                              .to_json(orient="records")),
            }
    return out


def md_monthly(mo: dict, mode: str) -> str:
    L = [f"## {mode}: monthly projection, rolling-origin backtest (month-end origins)", ""]
    for s, n in mo["notes"].items():
        L.append(f"- **{s}**: {n['material_months']} months of material sales"
                 f"{' (short history: floor bands, no month-of-year effects)' if n['short_history'] else ''}; "
                 f"{n['band_errors']} same-regime backtest errors set the band; calendar until {n['calendar_until']}")
    L.append("")
    for s, sc in mo["scores"].items():
        for name, rows in (("all origins", sc["all_origins"]), ("last 12 origins", sc["last_12_origins"])):
            L += [f"### {s}: {name} — WAPE by months ahead (monthly net sales)", "",
                  "| months ahead | origins | projection | bias | run rate | seasonal naive (n) | 80% band |",
                  "|---:|---:|---:|---:|---:|---:|---:|"]
            for r in rows:
                L.append(f"| {r['months_ahead']} | {r['origins']} | **{f(r['engine'])}** | {f(r['engine_bias'])} | "
                         f"{f(r['run_rate'])} | {f(r['seasonal_naive'])} ({r['seasonal_naive_n']}) | {f(r.get('band'), 0)}% |")
            L.append("")
    return "\n".join(L) + "\n"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--engine", action="store_true",
                    help="score forecast_engine.py (rolling origin, h = 1/7/28) instead of the stored tables")
    ap.add_argument("--baseline", default=None,
                    help="folder with the forecast tables of the engine being replaced (the 'current' column)")
    ap.add_argument("--mode", choices=("brand", "legacy"), default=None)
    ap.add_argument("--end", default=None, help="anchor the windows on this day (development runs)")
    ap.add_argument("--cfg", default=None, help="forecast_engine.Config overrides as JSON (ablations)")
    ap.add_argument("--monthly", action="store_true",
                    help="with --engine: also the monthly projection's rolling-origin backtest (forecast_monthly.py)")
    ap.add_argument("--measures", action="store_true",
                    help="orders, AOV, orders x AOV revenue and direct revenue at 1/7/14/30 days ahead, "
                         "with Diebold-Mariano tests (forecast_engine.py, network)")
    a = ap.parse_args()
    data, out = Path(a.data), Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    if a.measures:
        mode = a.mode or ("brand" if (data.parent / "capabilities.json").exists() else "legacy")
        cfg = None
        if a.cfg:
            sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "artifacts" / "data-service"))
            import forecast_engine as fe  # noqa: PLC0415
            cfg = fe.Config(**json.loads(a.cfg))
        e = measures_eval(data, cfg, a.end)
        (out / f"measures_{mode}.json").write_text(json.dumps(e, indent=1, default=float), encoding="utf-8")
        (out / f"measures_{mode}.md").write_text(md_measures(e, mode), encoding="utf-8")
        print(json.dumps({"mode": mode, "runtime": e.get("runtime")}))
        return 0
    if a.engine:
        mode = a.mode or ("brand" if (data.parent / "capabilities.json").exists() else "legacy")
        cfg = None
        if a.cfg:
            sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "artifacts" / "data-service"))
            import forecast_engine as fe  # noqa: PLC0415
            cfg = fe.Config(**json.loads(a.cfg))
        e = engine_eval(data, Path(a.baseline) if a.baseline else None, mode, a.end, cfg)
        (out / f"engine_{mode}.json").write_text(json.dumps(e, indent=1, default=float), encoding="utf-8")
        (out / f"engine_{mode}.md").write_text(md_engine(e), encoding="utf-8")
        if a.monthly:
            mo = monthly_eval(data, cfg)
            (out / f"monthly_{mode}.json").write_text(json.dumps(mo, indent=1, default=float), encoding="utf-8")
            (out / f"monthly_{mode}.md").write_text(md_monthly(mo, mode), encoding="utf-8")
        print(json.dumps({"mode": mode, "runtime": e["runtime"]}))
        return 0
    d = load(data)
    mode = a.mode or ("brand" if (d["method"].startswith("seasonal_naive")
                                   or (data.parent / "capabilities.json").exists()) else "legacy")
    B = build(d)
    res = evaluate(B, d["dd"])
    cand = network_candidates(B)
    meta = {"mode": mode, "method": d["method"], "data": str(data), "latest": str(B["last"].date())}
    if "stored_vs_h1_maxdiff" in B:
        meta["stored_vs_h1_maxdiff"] = B["stored_vs_h1_maxdiff"]
        meta["stored_vs_h1_days"] = B["stored_vs_h1_days"]
    (out / f"backtest_{mode}.json").write_text(json.dumps({"meta": meta, "results": res, "candidates": cand}, indent=1, default=float),
                                              encoding="utf-8")
    text = md(mode, d["method"], res, B) + md_candidates(cand)
    (out / f"backtest_{mode}.md").write_text(text, encoding="utf-8")
    print(json.dumps(meta))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
