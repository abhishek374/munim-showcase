"""
Pure test of the "Profit per store" weekday-matched baseline join —
gross_profit_inr / baseline_profit_inr on agg_trading_day.

No FastAPI app, no DB store, no parquet file on disk: this builds a tiny
synthetic frame in memory and asserts the shape of the rule on cases the real
data does not contain (a store's first two same-weekdays, a stray weekday row
between them, two stores side by side):

    gross_profit_inr    = net_sales_inr - cogs_inr
    baseline_profit_inr = groupby(store_id, weekday) ->
                           shift(1).rolling(4, min_periods=2).median()

i.e. the median of the store's own trailing (up to) 4 same-weekday gross
profits, NEVER a blended all-days average — and NaN (no baseline yet) until
at least 2 prior same-weekday observations exist.

Since 8-Sep-2026 the DEFINITION lives in SQL (semantic/agg_trading_day.sql:
`quantile_cont(..., 0.5) OVER (PARTITION BY grain_level, store_id, weekday
ORDER BY date ROWS BETWEEN 4 PRECEDING AND 1 PRECEDING)`), not in pandas. The
pandas form below is the CONVENTION this file pins; the two are tied on the
real data by tests/test_derived_sales.py, so a change to one that is not
mirrored in the other fails there.

Run: python tests/test_profit_baseline.py   (no pytest in this venv — plain
asserts, self-running via __main__, matching this repo's no-test-infra state
for the data-service).
"""
from __future__ import annotations

import pandas as pd


def apply_profit_baseline(df: pd.DataFrame) -> pd.DataFrame:
    """The weekday-matched baseline convention in pandas form — the same rule
    semantic/agg_trading_day.sql expresses as a window function, kept as one
    call so the test exercises the shape of the join rather than restating it
    per case."""
    df = df.sort_values("date").copy()
    df["gross_profit_inr"] = df.net_sales_inr - df.cogs_inr
    df["wd"] = pd.to_datetime(df.date).dt.weekday
    df["baseline_profit_inr"] = df.groupby(["store_id", "wd"]).gross_profit_inr \
        .transform(lambda s: s.shift(1).rolling(4, min_periods=2).median())
    return df.drop(columns=["wd"])


def make_four_saturdays_plus_one(store_id: str, profits: list[int]) -> pd.DataFrame:
    """5 Saturdays, 7 days apart, for one store. `profits` gives gross_profit_inr
    directly (net_sales_inr set so cogs=0 and profit = net_sales for simplicity)."""
    saturdays = ["2026-07-04", "2026-07-11", "2026-07-18", "2026-07-25", "2026-08-01"]
    assert len(profits) == len(saturdays)
    return pd.DataFrame({
        "date": saturdays,
        "store_id": [store_id] * len(saturdays),
        "net_sales_inr": profits,
        "cogs_inr": [0] * len(saturdays),
    })


def test_gross_profit_is_net_sales_minus_cogs():
    df = pd.DataFrame({
        "date": ["2026-08-01"],
        "store_id": ["s1"],
        "net_sales_inr": [1000],
        "cogs_inr": [480],
    })
    out = apply_profit_baseline(df)
    assert out.iloc[0]["gross_profit_inr"] == 520


def test_baseline_is_none_until_two_prior_same_weekdays_exist():
    # 1st and 2nd Saturday: not enough prior history (min_periods=2 needs
    # two PRIOR observations, so even the 2nd Saturday's baseline is NaN).
    df = make_four_saturdays_plus_one("s1", [100, 110, 120, 130, 140])
    out = apply_profit_baseline(df).sort_values("date")
    rows = out.to_dict("records")
    assert pd.isna(rows[0]["baseline_profit_inr"])  # 1st Saturday: no prior data
    assert pd.isna(rows[1]["baseline_profit_inr"])  # 2nd Saturday: only 1 prior point


def test_baseline_is_median_of_trailing_same_weekdays_never_a_mean():
    # 3rd Saturday's baseline = median of the first two (100, 110) = 105.
    # 4th Saturday's baseline = median of (100, 110, 120) = 110.
    # 5th Saturday's baseline = median of the last four (100, 110, 120, 130) = 115
    #   (rolling window caps at 4 — the 5th Saturday's baseline drops the 1st).
    df = make_four_saturdays_plus_one("s1", [100, 110, 120, 130, 140])
    out = apply_profit_baseline(df).sort_values("date")
    rows = out.to_dict("records")
    assert rows[2]["baseline_profit_inr"] == 105
    assert rows[3]["baseline_profit_inr"] == 110
    assert rows[4]["baseline_profit_inr"] == 115
    # A mean (not median) of the trailing 4 would be 115 too here by
    # coincidence of the linear series — assert the SHAPE (rolling window of
    # at most 4) with an outlier that would move a mean but not the median.
    df2 = make_four_saturdays_plus_one("s1", [100, 110, 120, 10_000, 140])
    out2 = apply_profit_baseline(df2).sort_values("date")
    rows2 = out2.to_dict("records")
    # 5th Saturday's trailing (up to 4) prior Saturdays are (100, 110, 120,
    # 10000) -> median = (110+120)/2 = 115, NOT the mean of that window
    # (2582.5) — the spike moves a mean far more than it moves the median.
    assert rows2[4]["baseline_profit_inr"] == 115


def test_weekdays_never_mix_saturday_stays_saturday():
    # A Wednesday inserted between Saturdays must never enter the Saturday
    # baseline pool ("Saturday vs Saturday, never mix weekdays" — the same
    # convention prior_28() documents in main.py).
    sat = make_four_saturdays_plus_one("s1", [100, 110, 120, 130, 140])
    wed = pd.DataFrame({
        "date": ["2026-07-08"],  # a Wednesday between the 1st and 2nd Saturday
        "store_id": ["s1"],
        "net_sales_inr": [999_999],
        "cogs_inr": [0],
    })
    df = pd.concat([sat, wed], ignore_index=True)
    out = apply_profit_baseline(df).sort_values("date")
    third_saturday = out[out.date == "2026-07-18"].iloc[0]
    assert third_saturday["baseline_profit_inr"] == 105  # unchanged by the Wednesday row


def test_baseline_is_per_store_never_pooled_across_stores():
    a = make_four_saturdays_plus_one("s1", [100, 110, 120, 130, 140])
    b = make_four_saturdays_plus_one("s2", [900, 910, 920, 930, 940])
    df = pd.concat([a, b], ignore_index=True)
    out = apply_profit_baseline(df).sort_values(["store_id", "date"])
    s1_third = out[(out.store_id == "s1") & (out.date == "2026-07-18")].iloc[0]
    s2_third = out[(out.store_id == "s2") & (out.date == "2026-07-18")].iloc[0]
    assert s1_third["baseline_profit_inr"] == 105
    assert s2_third["baseline_profit_inr"] == 905


if __name__ == "__main__":
    tests = [v for k, v in list(globals().items()) if k.startswith("test_") and callable(v)]
    failed = 0
    for t in tests:
        try:
            t()
            print(f"PASS {t.__name__}")
        except AssertionError as e:
            failed += 1
            print(f"FAIL {t.__name__}: {e}")
    print(f"\n{len(tests) - failed}/{len(tests)} passed")
    if failed:
        raise SystemExit(1)
