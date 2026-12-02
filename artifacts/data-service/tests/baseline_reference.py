"""The weekday baseline rule in pandas, as a reference the SQL is held to
(tests/test_derived_sales.py; semantic/agg_trading_day.sql is the definition).

Per member (grain_level, store_id) and regime — the days from one located level
change (derived_sales.level_floors) to the next: the median of the trailing four
same-weekday values, shifted by one, NaN until two exist. A day after a change
with fewer than two same weekdays at its level falls back to the mean of the
preceding seven days at that level (three or more), else NaN."""
from __future__ import annotations

import numpy as np
import pandas as pd


def reference_baseline(frame: pd.DataFrame, value: str, floors: pd.DataFrame) -> "tuple[pd.Series, pd.Series]":
    """(baseline, basis) aligned to `frame`'s index. basis: 'weekday' / 'level' / None."""
    f = frame.copy()
    f["_d"] = pd.to_datetime(f["date"])
    f["_wd"] = f["_d"].dt.weekday
    floors_of: dict = {}
    for r in floors.itertuples():
        floors_of.setdefault((str(r.grain_level), str(r.store_id)), []).append(pd.Timestamp(r.floor_date))
    base = pd.Series(np.nan, index=f.index, dtype="float64")
    basis = pd.Series([None] * len(f), index=f.index, dtype="object")
    for (grain, store), m in f.groupby(["grain_level", "store_id"], sort=False):
        m = m.sort_values("_d", kind="stable")
        cuts = sorted(floors_of.get((str(grain), str(store)), []))
        # the regime a day sits in: the latest change on or before it (None before the first)
        regime = m["_d"].map(lambda d: max((c for c in cuts if c <= d), default=pd.NaT))
        for reg, part in m.groupby(regime, dropna=False, sort=False):
            src = part[value].astype("float64")
            wk_n = src.groupby(part["_wd"]).transform(lambda s: s.shift(1).rolling(4, min_periods=1).count())
            wk = src.groupby(part["_wd"]).transform(lambda s: s.shift(1).rolling(4, min_periods=2).median())
            lv_n = src.shift(1).rolling(7, min_periods=1).count()
            lv = src.shift(1).rolling(7, min_periods=3).mean()
            use_wk = wk_n >= 2
            use_lv = (~use_wk) & (not pd.isna(reg)) & (lv_n >= 3)
            out = pd.Series(np.nan, index=part.index, dtype="float64")
            out[use_wk] = wk[use_wk]
            out[use_lv] = lv[use_lv]
            base.loc[part.index] = out
            b = pd.Series([None] * len(part), index=part.index, dtype="object")
            b[use_wk] = "weekday"
            b[use_lv] = "level"
            basis.loc[part.index] = b
    return base, basis
