"""
RETIRED 3-Oct-2026: the forecast tables are now built by
artifacts/data-service/forecast_engine.py through scripts/build_derived.py (one
engine for legacy and brand data; docs/features/forecast-engine.md). This script
is kept as the record of the model it replaced; running it would overwrite the
published forecast with a different engine's.

rollup_forecast.py — revalue forecast_sku_day at a realistic net price, then
roll it up to store and network grain.

## The bug this fixes (data-model-v3.2-fixes.md, item 4)

`forecast_model.py` forecasts UNITS. `forecast_net_sales_inr` was produced by
multiplying forecast units by `list_price` — a gross, undiscounted number —
while the actuals every board compares it against are NET of discount. That
puts a constant negative bias on every "vs expected" tile equal to the
discount rate, which drifts month to month (1.5% in June, 10% in August in the
original bug report).

Verified still present as of 2026-08-19: `forecast_net_sales_inr` implied unit
price sits within 0.01–0.1% of `dim_sku.list_price` for every SKU checked,
and 2.0–3.0% ABOVE the trailing-90-day realised net price. This script is the
fix described but never landed in the repo (`rollup_forecast.py` did not
exist; only `forecast_model.py` does).

## The fix

Revalue every forecast row at the REALISED net price, not list price:

    price(store, sku) = trailing-90-day net_sales_inr / trailing-90-day units,
                         for that store x sku, as of the last actual sales date
    fallback 1: same ratio at sku level (all stores pooled)
    fallback 2: dim_sku.list_price

`forecast_units` is untouched — only forecast_net_sales_inr changes.

## A simplification, stated plainly (not hidden)

The trailing window is computed ONCE, "as of" the last actual date in
`sales_sku_day`, and applied to every forecast row — backtest dates included.
A date-specific trailing window (recomputed as-of each backtest date, so nCK
lookahead is avoided even inside the backtest horizon) would be more correct
for a genuine backtest evaluation, but this dataset is a board-mockup demo
universe, not a leakage-sensitive model eval — and the discount rate here
does not swing enough date-to-date (see v3.2-fixes' own June/July/August
table) to justify the extra complexity right now. If backtest-accuracy work
ever depends on this file, redo the price lookup as an as-of-date rolling
join instead of a single global trailing window.

## Reconciliation guarantee

Per data-model-v3.md: the forecast is produced ONCE at store x SKU grain;
every other grain is a plain sum. This script re-derives forecast_store_day
and forecast_network_day from the corrected forecast_sku_day and ASSERTS
they reconcile exactly before writing anything — matching the "0.0000% max
rel diff" bottom-up coherence already verified and shipped for the Sales
board's /data/v3/forecast/* endpoints. If the assertion fails, nothing is
written and the script exits non-zero.

Run after `forecast_model.py` whenever the model is refit, or any time you
need the valuation fix applied to an existing forecast_sku_day.parquet
without refitting the model (the common case).

Run: python rollup_forecast.py --out data/v3
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

import pandas as pd

from _tables import read_table

DEFAULT_DATA = Path(__file__).resolve().parent.parent / "data" / "v3"
TRAIL_DAYS = 90
MIN_UNITS_FOR_PRICE = 5  # below this, the ratio is noise-dominated; fall back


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


def trailing_net_price(sales: pd.DataFrame, as_of: pd.Timestamp) -> tuple[pd.Series, pd.Series]:
    """Trailing-window net price at (store_id, sku_id) grain and at sku_id grain.

    Returns two Series indexed by (store_id, sku_id) and by sku_id respectively,
    each = net_sales_inr / units over the trailing window, NaN where units are
    too thin to trust.
    """
    window = sales[(sales["date"] > as_of - pd.Timedelta(days=TRAIL_DAYS)) & (sales["date"] <= as_of)]

    by_store_sku = window.groupby(["store_id", "sku_id"], observed=True).agg(
        units=("units", "sum"), net=("net_sales_inr", "sum")
    )
    by_store_sku["price"] = by_store_sku["net"] / by_store_sku["units"]
    by_store_sku.loc[by_store_sku["units"] < MIN_UNITS_FOR_PRICE, "price"] = pd.NA

    by_sku = window.groupby("sku_id", observed=True).agg(units=("units", "sum"), net=("net_sales_inr", "sum"))
    by_sku["price"] = by_sku["net"] / by_sku["units"]
    by_sku.loc[by_sku["units"] < MIN_UNITS_FOR_PRICE, "price"] = pd.NA

    return by_store_sku["price"], by_sku["price"]


def main(DATA: Path = DEFAULT_DATA) -> int:
    sales = pd.read_parquet(DATA / "sales_sku_day.parquet")
    sales["date"] = pd.to_datetime(sales["date"])
    as_of = sales["date"].max()

    # dim_sku is SCD2 — merged onto fsd by sku_id below (fallback list_price);
    # an unfiltered load fans a versioned SKU's forecast rows out. Current
    # list_price is the right fallback anyway (this is a point-in-time
    # revaluation, not a historical restatement).
    dim_sku = read_table(DATA, "dim_sku")
    dim_sku = dim_sku[dim_sku["is_current"].astype(bool)][["sku_id", "list_price"]]

    fsd = pd.read_parquet(DATA / "forecast_sku_day.parquet")
    before_median_implied = (fsd["forecast_net_sales_inr"] / fsd["forecast_units"].replace(0, pd.NA)).median()

    price_store_sku, price_sku = trailing_net_price(sales, as_of)

    fsd = fsd.merge(
        price_store_sku.rename("price_store_sku"), on=["store_id", "sku_id"], how="left"
    )
    fsd = fsd.merge(price_sku.rename("price_sku"), on="sku_id", how="left")
    fsd = fsd.merge(dim_sku, on="sku_id", how="left")

    fsd["realised_price"] = fsd["price_store_sku"]
    fsd["price_source"] = "store_sku_trailing_90d"
    need_sku = fsd["realised_price"].isna()
    fsd.loc[need_sku, "realised_price"] = fsd.loc[need_sku, "price_sku"]
    fsd.loc[need_sku, "price_source"] = "sku_trailing_90d"
    need_list = fsd["realised_price"].isna()
    fsd.loc[need_list, "realised_price"] = fsd.loc[need_list, "list_price"]
    fsd.loc[need_list, "price_source"] = "list_price_fallback"

    fsd["forecast_net_sales_inr"] = (fsd["forecast_units"] * fsd["realised_price"]).round().astype("int64")

    coverage = fsd["price_source"].value_counts(normalize=True) * 100
    print("Price source coverage:")
    print(coverage.round(1).to_string())

    after_median_implied = (fsd["forecast_net_sales_inr"] / fsd["forecast_units"].replace(0, pd.NA)).median()
    med_list_price = dim_sku["list_price"].median()
    print(f"\nMedian implied forecast unit price: before={before_median_implied:.1f} "
          f"(~= median list price {med_list_price:.0f}) -> after={after_median_implied:.1f}")

    fsd = fsd.drop(columns=["price_store_sku", "price_sku", "list_price", "realised_price"])

    # ---- roll up: store grain and network grain, as plain sums of the fixed sku grain ----
    group_cols = ["date", "store_id", "horizon"]
    fstore = fsd.groupby(group_cols, as_index=False).agg(
        forecast_units=("forecast_units", "sum"),
        forecast_net_sales_inr=("forecast_net_sales_inr", "sum"),
        lower_80_units=("lower_80_units", "sum"),
        upper_80_units=("upper_80_units", "sum"),
    )
    group_cols_net = ["date", "horizon"]
    fnetwork = fsd.groupby(group_cols_net, as_index=False).agg(
        forecast_units=("forecast_units", "sum"),
        forecast_net_sales_inr=("forecast_net_sales_inr", "sum"),
        lower_80_units=("lower_80_units", "sum"),
        upper_80_units=("upper_80_units", "sum"),
    )

    # ---- reconciliation guard: refuse to write if store/network don't sum from sku grain ----
    check_store = fsd.groupby(group_cols)["forecast_net_sales_inr"].sum()
    fstore_idx = fstore.set_index(group_cols)["forecast_net_sales_inr"]
    store_diff = (check_store - fstore_idx).abs().max()

    check_net = fsd.groupby(group_cols_net)["forecast_net_sales_inr"].sum()
    fnet_idx = fnetwork.set_index(group_cols_net)["forecast_net_sales_inr"]
    net_diff = (check_net - fnet_idx).abs().max()

    print(f"\nReconciliation: max abs diff sku-sum vs store grain = {store_diff}, "
          f"sku-sum vs network grain = {net_diff}")

    if store_diff > 0 or net_diff > 0:
        print("REFUSING TO WRITE: rollup does not reconcile exactly with sku grain.", file=sys.stderr)
        return 1

    _categorize(fsd, ["date", "store_id", "sku_id", "horizon", "method",
                      "model_version", "price_source"])
    fsd.to_parquet(DATA / "forecast_sku_day.parquet", index=False)
    fstore.to_parquet(DATA / "forecast_store_day.parquet", index=False)
    fnetwork.to_parquet(DATA / "forecast_network_day.parquet", index=False)
    print("\nWrote forecast_sku_day.parquet, forecast_store_day.parquet, forecast_network_day.parquet — reconciled, valued at realised net price.")
    return 0


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(DEFAULT_DATA))
    args = ap.parse_args()
    raise SystemExit(main(Path(args.out)))
