"""scripts/build_derived.py --changed: which builders an incremental run reaches.

d2c's brand refresh re-exports only what changed and then runs
`build_derived.py --changed <tables> --rebuild dim_sku --rebuild dim_customer
--previous <old v3>`. A builder runs when a table it reads changed — directly,
or through a derived table rebuilt with different bytes — and keeps its file
otherwise. d2c's tests/test_munim_refresh.py proves the end result equals a
full run on a real brand; this pins the planning rule.

    python -m pytest tests/test_build_derived_incremental.py -q
"""
import importlib.util
import sys
from pathlib import Path

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

_spec = importlib.util.spec_from_file_location("build_derived", _SERVICE / "scripts" / "build_derived.py")
bd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bd)


def test_nothing_changed_runs_nothing():
    assert bd.plan(set()) == []


def test_a_stock_change_rebuilds_only_the_stock_aggregate_and_what_reads_it():
    out = bd.plan({"inventory_snapshot"})
    assert "agg_inventory_day" in out
    assert not {"agg_trading_day", "agg_trading_hour"} & set(out)


def test_a_visit_change_reaches_the_derived_customer_table():
    assert "dim_customer" in bd.plan({"fact_customer_visit"})


def test_rebuild_runs_a_builder_whatever_changed_and_order_is_builders_order():
    out = bd.plan(set(), {"dim_customer"})
    assert out[0] == "dim_customer"
    assert out == [t for t in bd.BUILDERS if t in out]


def test_sales_change_reaches_the_sales_aggregates_in_order():
    out = bd.plan({"sales_sku_day", "fact_order_line"})
    for t in ("agg_trading_day", "agg_trading_hour", "agg_trading_period"):
        assert t in out
    assert out == [t for t in bd.BUILDERS if t in out]


def test_forecast_sources_cover_the_engine_inputs():
    # The engine also reads channel availability and its driver tables; a change
    # to any of them must rerun the forecast (formerly build_derived.READS_TOO).
    drivers = {"sku_channel_availability", "native_session_funnel_hourly", "fact_customer_visit",
               "fact_meta_ad_day", "fact_price_change", "agg_stockout_day"}
    for t in ("forecast_sku_day", "forecast_store_day", "forecast_network_day"):
        assert drivers <= set(bd.sources_of(t))
    assert "forecast_sku_day" in bd.plan({"fact_meta_ad_day"})
