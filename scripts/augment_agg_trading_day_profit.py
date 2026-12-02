"""
One-off augmentation: add gross_profit_inr + baseline_profit_inr to the
already-built agg_trading_day.parquet, WITHOUT rerunning the full
gen_aggregates.py pipeline (which needs raw sales_line/ssd/fc/... inputs
that are not checked into this worktree).

Formulas mirror gen_aggregates.py exactly (same file also updated to carry
these two lines for the next full rebuild — see build_aggregates()):

  gross_profit_inr    = net_sales_inr - cogs_inr                      (per row)
  baseline_profit_inr = weekday-matched baseline of gross_profit_inr,
                        i.e. groupby(store_id, weekday) -> shift(1).rolling(4,
                        min_periods=2).median() -- the SAME rolling/shift
                        convention agg_trading_day.baseline_inr already uses
                        for net_sales_inr. Never a blended all-days average.

Run once: python scripts/augment_agg_trading_day_profit.py
"""
from __future__ import annotations

from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
PATH = ROOT / "data" / "v3" / "agg_trading_day.parquet"


def main() -> None:
    df = pd.read_parquet(PATH)
    if "gross_profit_inr" in df.columns and "baseline_profit_inr" in df.columns:
        print("agg_trading_day.parquet already has gross_profit_inr/baseline_profit_inr — no-op")
        return

    df = df.sort_values("date")
    df["gross_profit_inr"] = (df.net_sales_inr - df.cogs_inr).round(0).astype("int64")
    df["wd"] = pd.to_datetime(df.date).dt.weekday
    df["baseline_profit_inr"] = df.groupby(["store_id", "wd"]).gross_profit_inr \
        .transform(lambda s: s.shift(1).rolling(4, min_periods=2).median())
    df["baseline_profit_index"] = (df.gross_profit_inr / df.baseline_profit_inr * 100).round(1)
    df = df.drop(columns=["wd"])

    df.to_parquet(PATH, index=False)
    print(f"wrote {PATH} ({len(df):,} rows) with gross_profit_inr, baseline_profit_inr, baseline_profit_index")

    sample = df[(df.grain_level == "store") & (df.date == df.date.max())][
        ["date", "store_id", "net_sales_inr", "cogs_inr", "gross_profit_inr", "baseline_profit_inr", "gross_margin_pct"]
    ].sort_values("store_id")
    print(sample.to_string(index=False))


if __name__ == "__main__":
    main()
