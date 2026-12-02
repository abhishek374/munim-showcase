"""The weekday baseline since the level change (derived_sales.level_floors and the
pandas reference the SQL is held to): a member whose sales stepped up has a floor
at the first day of the new level; a flat member has none and its baseline is the
plain rule; the days after a step fall back to the seven-day level until two same
weekdays exist, and never read a value from the old level."""
from datetime import date, timedelta

import numpy as np
import pandas as pd

import derived_sales
from tests.baseline_reference import reference_baseline


def _member(levels, grain="store", store="s1", seed=3, noise=0.05, start="2026-05-01"):
    rng = np.random.default_rng(seed)
    d0 = date.fromisoformat(start)
    rows = []
    for i, lv in enumerate(levels):
        v = float(round(lv * np.exp(rng.normal(0.0, noise))))
        rows.append({"date": d0 + timedelta(days=i), "grain_level": grain, "store_id": store, "net_sales_inr": v, "gross_profit_inr": v * 0.4})
    return pd.DataFrame(rows)


def test_a_step_up_gives_a_floor_at_the_new_level_and_a_flat_member_none():
    stepped = _member([10000.0] * 60 + [60000.0] * 40, store="s1")
    flat = _member([30000.0] * 100, store="s2")
    floors = derived_sales.level_floors(pd.concat([stepped, flat], ignore_index=True))
    assert list(floors.store_id) == ["s1"]
    floor = pd.Timestamp(floors.floor_date.iloc[0]).date()
    assert abs((floor - (date(2026, 5, 1) + timedelta(days=60))).days) <= 2


def test_the_baseline_never_reaches_back_across_the_step_and_history_keeps_its_own():
    stepped = _member([10000.0] * 60 + [60000.0] * 40, store="s1")
    floors = derived_sales.level_floors(stepped)
    base, basis = reference_baseline(stepped, "net_sales_inr", floors)
    floor = pd.Timestamp(floors.floor_date.iloc[0])
    after = stepped["date"].map(pd.Timestamp) >= floor
    # every baseline after the step is at the new level, none is a blend with the old one
    assert (base[after].dropna() > 40000).all()
    # and the days before it keep the baseline of their own level — the old rule, untouched
    wd = pd.to_datetime(stepped["date"]).dt.weekday
    old = stepped.groupby(wd)["net_sales_inr"].transform(lambda s: s.shift(1).rolling(4, min_periods=2).median())
    before = ~after
    pd.testing.assert_series_equal(base[before], old[before], check_names=False)
    # the first days after the step have no two same weekdays yet: the seven-day level, then none
    first = basis[after].tolist()[:14]
    assert "weekday" not in first[:7]
    assert first[0] is None or first[0] == "level"
    assert "weekday" in basis[after].tolist()[14:]


def test_without_a_floor_the_rule_is_exactly_the_old_one():
    flat = _member([30000.0] * 100, store="s2")
    base, basis = reference_baseline(flat, "net_sales_inr", derived_sales.level_floors(flat))
    wd = pd.to_datetime(flat["date"]).dt.weekday
    old = flat.groupby(wd)["net_sales_inr"].transform(lambda s: s.shift(1).rolling(4, min_periods=2).median())
    pd.testing.assert_series_equal(base, old, check_names=False)
    assert set(b for b in basis if b is not None) == {"weekday"}
    assert basis.isna().sum() == base.isna().sum()


def test_two_steps_give_two_floors_and_the_middle_level_is_its_own_regime():
    m = _member([10000.0] * 50 + [40000.0] * 50 + [90000.0] * 40, store="s1")
    floors = derived_sales.level_floors(m)
    assert len(floors) == 2
    base, _ = reference_baseline(m, "net_sales_inr", floors)
    d = m["date"].map(pd.Timestamp)
    f1, f2 = sorted(pd.Timestamp(x) for x in floors.floor_date)
    middle = base[(d >= f1 + pd.Timedelta(days=14)) & (d < f2)].dropna()
    assert ((middle > 30000) & (middle < 50000)).all()


def test_an_empty_frame_gives_the_typed_empty_floors_table():
    floors = derived_sales.level_floors(pd.DataFrame(columns=["date", "grain_level", "store_id", "net_sales_inr"]))
    assert list(floors.columns) == ["grain_level", "store_id", "floor_date"] and floors.empty
    assert str(floors.floor_date.dtype).startswith("datetime64")
