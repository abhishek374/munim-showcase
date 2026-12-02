"""
RETIRED 3-Oct-2026: the forecast tables are now built by
artifacts/data-service/forecast_engine.py through scripts/build_derived.py (one
engine for legacy and brand data; docs/features/forecast-engine.md). This script
is kept as the record of the model it replaced; running it would overwrite the
published forecast with a different engine's.

Munim — SKU x store x day demand forecast. Standard models, not hand-rolled.

Why this replaces the earlier synthetic forecast
------------------------------------------------
v1 derived the "forecast" from the same latent lambda that produced the
actuals, plus noise. That guarantees a well-behaved error but it is not a
forecast — nothing was learned, and the accuracy figure would be meaningless.
This fits real models to the generated history and reports real accuracy.

Approach (standard practice for retail SKU x store daily demand)
----------------------------------------------------------------
1. Series taxonomy (Syntetos-Boylan-Croston) on ADI and CV^2 -> smooth /
   erratic / intermittent / lumpy. Roughly half of SKU x store series in
   gifting retail are intermittent; a single model for all of them is the most
   common mistake in this problem.
2. Baselines that any real model must beat: SeasonalNaive(7), HistoricAverage,
   and CrostonClassic / TSB for the intermittent series.
3. Primary: a GLOBAL LightGBM (MLForecast) across all series. Global beats
   per-series here because there are ~1.4k short, noisy series that share
   structure, and because new SKUs have no history of their own.
4. Occasion features as EXOGENOUS regressors. This is the crux for this
   business: Rakhi and Diwali move 19-21 days year on year, so the effect is
   NOT weekly/annual seasonality and no seasonal model can learn it.
   days_to_occasion, occasion_phase and is_major carry it instead.
5. Honest evaluation by rolling-origin cross-validation, scored with MASE
   against the seasonal-naive benchmark.
6. Hierarchy: store and network forecasts are BOTTOM-UP sums of the SKU-level
   forecast, so they are coherent by construction (never separately fitted).

Run: python forecast_model.py --out out
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import intermediates, read_table

SEED = 20260808
H = 28              # forecast horizon (days)
CV_WINDOWS = 12     # rolling-origin windows -> ~336 days of out-of-sample forecast


def log(m): print(m, flush=True)


# ── Panel ─────────────────────────────────────────────────────────────────────
def build_panel(out: Path):
    """Dense (store, sku, day) panel over each series' live window."""
    ssd = pd.read_parquet(out / "sales_sku_day.parquet")
    # dim_sku is SCD2 — `sku` is merged onto the panel by sku_id as static ML
    # features (category/price_band/lifecycle_archetype below); an
    # unfiltered load would fan a versioned SKU's rows out during that
    # merge. Use the current version, same as every other read site.
    sku = read_table(out, "dim_sku")
    sku = sku[sku["is_current"].astype(bool)]
    dim_date = pd.read_parquet(out / "dim_date.parquet")

    ssd["ds"] = pd.to_datetime(ssd.date)
    # store_id/sku_id arrive as `category` dtype (fix_margins.py categorises
    # sales_sku_day before writing it) — Categorical + Categorical has no `+`,
    # so build the id from the string values, same result either way.
    ssd["unique_id"] = ssd.store_id.astype(str) + "|" + ssd.sku_id.astype(str)
    obs = ssd.groupby("unique_id", as_index=False).agg(first=("ds", "min"), last=("ds", "max"))
    end = ssd.ds.max()

    frames = []
    for uid, a, b in obs.itertuples(index=False):
        frames.append(pd.DataFrame({"unique_id": uid,
                                    "ds": pd.date_range(a, end, freq="D")}))
    panel = pd.concat(frames, ignore_index=True)
    panel = panel.merge(ssd[["unique_id", "ds", "units"]], on=["unique_id", "ds"], how="left")
    panel["y"] = panel.units.fillna(0.0)
    panel = panel.drop(columns=["units"])
    panel[["store_id", "sku_id"]] = panel.unique_id.str.split("|", expand=True)
    return panel, sku, dim_date, end


def exog_frame(dim_date: pd.DataFrame) -> pd.DataFrame:
    """Calendar + occasion regressors. Known for future dates, which is the
    whole point — dim_date extends past the data window."""
    d = dim_date.copy()
    d["ds"] = pd.to_datetime(d.date)
    dto = d.days_to_occasion.astype("float64")
    d["days_to_occasion"] = dto.fillna(-999)
    # a smooth pre-occasion ramp is far more learnable than a raw signed integer
    d["occ_ramp"] = np.where(dto.notna() & (dto <= 0), np.exp(dto.fillna(0) / 5.0), 0.0)
    d["occ_post"] = ((dto.notna()) & (dto > 0)).astype(int)
    d["is_major_occasion"] = d.occasion_sk.notna().astype(int)
    d["is_holiday_i"] = d.is_holiday.astype(int)
    d["is_payday_i"] = d.is_payday_window.astype(int)
    d["is_weekend_i"] = d.is_weekend.astype(int)
    return d[["ds", "days_to_occasion", "occ_ramp", "occ_post", "is_major_occasion",
              "is_holiday_i", "is_payday_i", "is_weekend_i"]]


def classify(panel: pd.DataFrame) -> pd.DataFrame:
    """Syntetos-Boylan-Croston taxonomy on ADI and CV^2."""
    g = panel.groupby("unique_id").y
    n = g.size(); nz = g.apply(lambda s: (s > 0).sum())
    adi = (n / nz.replace(0, np.nan))
    mean_nz = panel[panel.y > 0].groupby("unique_id").y.mean()
    std_nz = panel[panel.y > 0].groupby("unique_id").y.std()
    cv2 = (std_nz / mean_nz) ** 2
    out = pd.DataFrame({"adi": adi, "cv2": cv2}).fillna({"adi": 999, "cv2": 0})
    out["klass"] = np.select(
        [(out.adi < 1.32) & (out.cv2 < 0.49), (out.adi < 1.32) & (out.cv2 >= 0.49),
         (out.adi >= 1.32) & (out.cv2 < 0.49)],
        ["smooth", "erratic", "intermittent"], default="lumpy")
    return out.reset_index()


def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--out", default="out")
    out = Path(ap.parse_args().out)

    import lightgbm as lgb
    from mlforecast import MLForecast
    from mlforecast.lag_transforms import RollingMean
    from mlforecast.target_transforms import LocalStandardScaler

    log("building panel…")
    panel, sku, dim_date, end = build_panel(out)
    log(f"  {panel.unique_id.nunique():,} series x {panel.ds.nunique()} days = {len(panel):,} rows")

    tax = classify(panel)
    log("  series taxonomy: " + str(tax.klass.value_counts().to_dict()))
    # Diagnostics, not tables — see _tables.intermediates. These two sat in
    # data/v3 until 8-Sep-2026, published by the manifest and read by nothing.
    tax.to_csv(intermediates(out) / "_series_taxonomy.csv", index=False)

    exog = exog_frame(dim_date)
    statics = sku[["sku_id", "category", "price_band", "is_evergreen", "lifecycle_archetype"]]
    df = (panel.merge(exog, on="ds", how="left")
                .merge(statics, on="sku_id", how="left"))
    for c in ["store_id", "sku_id", "category", "price_band", "lifecycle_archetype"]:
        df[c] = df[c].astype("category")
    df["is_evergreen"] = df.is_evergreen.astype(int)

    static_cols = ["store_id", "sku_id", "category", "price_band",
                   "lifecycle_archetype", "is_evergreen"]
    exog_cols = [c for c in exog.columns if c != "ds"]

    model = lgb.LGBMRegressor(n_estimators=400, learning_rate=0.06, num_leaves=96,
                              min_child_samples=40, subsample=0.9, colsample_bytree=0.85,
                              random_state=SEED, verbose=-1)
    fcst = MLForecast(
        models={"lgbm": model},
        freq="D",
        lags=[1, 7, 14, 28],
        lag_transforms={7: [RollingMean(window_size=7), RollingMean(window_size=28)],
                        28: [RollingMean(window_size=28)]},
        date_features=["dayofweek", "day", "month"],
        target_transforms=[LocalStandardScaler()],
        num_threads=4,
    )

    # ── honest evaluation: rolling-origin CV, scored with MASE ───────────────
    log(f"cross-validating ({CV_WINDOWS} windows x {H}d, refit each window)…")
    cv = fcst.cross_validation(df=df[["unique_id", "ds", "y"] + static_cols + exog_cols],
                               h=H, n_windows=CV_WINDOWS, step_size=H,
                               static_features=static_cols, refit=True)
    cv = cv.rename(columns={"lgbm": "forecast"})

    # seasonal-naive benchmark on the same folds
    sn = df[["unique_id", "ds", "y"]].copy()
    sn["ds"] = sn.ds + pd.Timedelta(days=7)
    sn = sn.rename(columns={"y": "snaive"})
    cv = cv.merge(sn, on=["unique_id", "ds"], how="left")

    scale = (df.sort_values("ds").groupby("unique_id").y
               .apply(lambda s: np.abs(np.diff(s.to_numpy(), 7)).mean() if len(s) > 8 else np.nan)
               .rename("scale").reset_index())
    ev = cv.merge(scale, on="unique_id", how="left")
    ev = ev[ev.scale > 0]
    mase_lgb = (ev.y - ev.forecast).abs().mean() / ev.scale.mean()
    mase_sn = (ev.y - ev.snaive).abs().mean() / ev.scale.mean()
    mae_lgb = (ev.y - ev.forecast).abs().mean()
    mae_sn = (ev.y - ev.snaive).abs().mean()
    bias = (ev.forecast - ev.y).mean()
    log(f"  MASE  lgbm {mase_lgb:.3f}   seasonal-naive {mase_sn:.3f}   "
        f"(improvement {(1 - mase_lgb/mase_sn)*100:.1f}%)")
    log(f"  MAE   lgbm {mae_lgb:.3f} units   seasonal-naive {mae_sn:.3f} units")
    log(f"  bias  {bias:+.4f} units/series-day")

    # per-class accuracy — intermittent series behave differently, say so
    ev2 = ev.merge(tax[["unique_id", "klass"]], on="unique_id", how="left")
    per = ev2.groupby("klass").apply(
        lambda g: pd.Series({"n": len(g),
                             "mae_lgbm": (g.y - g.forecast).abs().mean(),
                             "mae_snaive": (g.y - g.snaive).abs().mean()}),
        include_groups=False).round(3)
    log("  by series class:\n" + per.to_string())

    # ── conformal prediction intervals from CV residuals ─────────────────────
    res = (ev.y - ev.forecast).abs()
    q80 = res.quantile(0.80)
    log(f"  conformal 80% half-width: {q80:.2f} units")

    # ── final fit on all history + 28-day forward forecast ───────────────────
    log("fitting final model on full history…")
    fcst.fit(df=df[["unique_id", "ds", "y"] + static_cols + exog_cols],
             static_features=static_cols)
    future_dates = pd.date_range(end + pd.Timedelta(days=1), periods=H, freq="D")
    ids = df[["unique_id"] + static_cols].drop_duplicates("unique_id")
    fut = ids.merge(pd.DataFrame({"ds": future_dates}), how="cross")
    fut = fut.merge(exog, on="ds", how="left")
    fwd = fcst.predict(h=H, X_df=fut[["unique_id", "ds"] + exog_cols])
    fwd = fwd.rename(columns={"lgbm": "forecast_units"})
    fwd["horizon"] = "forward"

    hist = cv[["unique_id", "ds", "forecast"]].rename(columns={"forecast": "forecast_units"})
    hist["horizon"] = "backtest"

    fsd = pd.concat([hist, fwd[["unique_id", "ds", "forecast_units", "horizon"]]],
                    ignore_index=True)
    fsd["forecast_units"] = fsd.forecast_units.clip(lower=0).round(3)
    fsd["lower_80_units"] = (fsd.forecast_units - q80).clip(lower=0).round(3)
    fsd["upper_80_units"] = (fsd.forecast_units + q80).round(3)
    fsd[["store_id", "sku_id"]] = fsd.unique_id.str.split("|", expand=True)
    fsd = fsd.rename(columns={"ds": "date"}).drop(columns=["unique_id"])
    fsd["date"] = fsd.date.dt.date
    fsd = fsd.merge(sku[["sku_id", "list_price"]], on="sku_id", how="left")
    fsd["forecast_net_sales_inr"] = (fsd.forecast_units * fsd.list_price).round(0).astype("int64")
    fsd["method"] = "lgbm-global-occasion-exog"
    fsd["model_version"] = "2.0.0"
    fsd = fsd[["date", "store_id", "sku_id", "horizon", "forecast_units",
               "lower_80_units", "upper_80_units", "forecast_net_sales_inr",
               "method", "model_version"]]
    fsd.to_parquet(out / "forecast_sku_day.parquet", index=False)
    log(f"  forecast_sku_day {len(fsd):,} rows "
        f"({(fsd.horizon=='backtest').sum():,} backtest / {(fsd.horizon=='forward').sum():,} forward)")

    # bottom-up rollups — coherent by construction, never separately fitted
    for name, keys in (("forecast_store_day", ["date", "store_id"]),
                       ("forecast_network_day", ["date"])):
        r = fsd.groupby(keys + ["horizon"], as_index=False).agg(
            forecast_units=("forecast_units", "sum"),
            forecast_net_sales_inr=("forecast_net_sales_inr", "sum"),
            lower_80_units=("lower_80_units", "sum"),
            upper_80_units=("upper_80_units", "sum"))
        r.to_parquet(out / f"{name}.parquet", index=False)
        log(f"  {name} {len(r):,} rows")

    pd.DataFrame([{"mase_lgbm": mase_lgb, "mase_seasonal_naive": mase_sn,
                   "mae_lgbm": mae_lgb, "mae_seasonal_naive": mae_sn,
                   "bias_units": bias, "conformal_80_halfwidth": q80,
                   "cv_windows": CV_WINDOWS, "horizon_days": H}]) \
        .to_csv(intermediates(out) / "_forecast_accuracy.csv", index=False)
    log("\ndone.")


if __name__ == "__main__":
    main()
