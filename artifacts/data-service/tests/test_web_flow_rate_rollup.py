"""A rate is never summed across rows.

Found 27-Sep-2026 by running every "%"-unit metric with no dimension:
`_emit` sums its value column, and eleven Web Flow metrics handed it a frame
holding one READING per row — a rate per query, per SKU, per funnel stage.
search_post_search_view_rate answered 9520.6 "%", sku_cart_to_purchase_rate
4329.5 "%". Grouped at the frame's own grain the sum is over one row and the
answer was right, which is why no board tile ever showed it: the boards group.
Ask does not have to.

Two rules, one per helper:

  _emit_ratio    the rate of the rows in scope is SUM(numerator) /
                 SUM(denominator), recomputed — the four search_* rates and
                 the two sku_* rates. The house rule for a window's ratio
                 (docs/BOARD-DESIGN-GUIDELINES.md), applied across rows.
  _emit_per_row  where no such rate exists — seven funnel stages over seven
                 different denominators, a gap against each row's own
                 benchmark — an ungrouped call is answered only when the
                 filters leave one row, and refused otherwise.

The numbers themselves are pinned in tests/fixtures/golden-registry-grid.json;
what is pinned HERE is the rule, so it holds on the next data universe too.

Run from artifacts/data-service:
    python -m pytest tests/test_web_flow_rate_rollup.py -q
"""
import os
import sys
from pathlib import Path

import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import metric_registry  # noqa: E402
from metrics import web_flow as w  # noqa: E402
from metrics.errors import MetricUnsupported  # noqa: E402

_DATA_V3_DIR = os.environ.get("DATA_V3_DIR") or str(_SERVICE.parent.parent / "data" / "v3")
needs_data = pytest.mark.skipif(not os.path.isdir(_DATA_V3_DIR), reason="no data/v3 directory in this environment")


# ── the helpers, on a frame small enough to check by hand ────────────────────
FRAME = pd.DataFrame({
    "query": ["a", "b", "c", "d"],
    "family": ["x", "x", "y", "y"],
    "num": [1, 30, 0, 0],
    "den": [2, 100, 50, 0],
    "rate": [50.0, 30.0, 0.0, float("nan")],
})


def test_ratio_ungrouped_is_summed_numerator_over_summed_denominator():
    got = w._emit_ratio(FRAME, "num", "den", None)
    assert got == pytest.approx(31 / 152 * 100)
    # neither the sum (80.0) nor the mean (26.7) of the rows' own rates
    assert got != pytest.approx(80.0) and got != pytest.approx(80.0 / 3)


def test_ratio_grouped_at_the_grain_is_each_rows_own_rate():
    got = {r["query"]: r["value"] for r in w._emit_ratio(FRAME, "num", "den", ["query"])}
    assert got == {"a": 50.0, "b": 30.0, "c": 0.0, "d": 0.0}


def test_ratio_grouped_coarser_than_the_grain_recomputes_per_group():
    got = {r["family"]: r["value"] for r in w._emit_ratio(FRAME, "num", "den", ["family"])}
    assert got["x"] == pytest.approx(31 / 102 * 100)  # not 50 + 30
    assert got["y"] == 0.0


def test_ratio_zero_denominator_grouped_is_zero_or_dropped_never_nan():
    assert [r["query"] for r in w._emit_ratio(FRAME, "num", "den", ["query"], drop_undefined=True)] == ["a", "b", "c"]
    assert w._emit_ratio(FRAME.iloc[0:0], "num", "den", ["query"]) == []


def test_ratio_ungrouped_with_no_denominator_refuses_rather_than_answer_zero():
    """A 0 numerator over a real denominator IS a rate (0%). Nothing in the
    denominator is not."""
    assert w._emit_ratio(FRAME[FRAME["query"] == "c"], "num", "den", None) == 0.0
    none_shown = FRAME[FRAME["query"] == "d"]
    for frame in (none_shown, FRAME.iloc[0:0]):
        for drop in (False, True):
            with pytest.raises(MetricUnsupported, match="has no value for this slice"):
                w._emit_ratio(frame, "num", "den", None, drop_undefined=drop, metric="m")


def test_per_row_answers_one_row_and_refuses_several_or_none():
    one = FRAME[FRAME["query"] == "b"]
    assert w._emit_per_row(one, "rate", None, "query", "m") == 30.0
    with pytest.raises(MetricUnsupported, match="one value per query"):
        w._emit_per_row(FRAME, "rate", None, "query", "m")
    with pytest.raises(MetricUnsupported, match="has no value for this slice"):
        w._emit_per_row(FRAME.iloc[0:0], "rate", None, "query", "m")


def test_per_row_grouped_must_include_the_grain():
    rows = w._emit_per_row(FRAME.dropna(), "rate", ["query"], "query", "m")
    assert {r["query"]: r["value"] for r in rows} == {"a": 50.0, "b": 30.0, "c": 0.0}
    with pytest.raises(MetricUnsupported, match="group by 'query'"):
        w._emit_per_row(FRAME, "rate", ["family"], "query", "m")


# ── the metrics, over data/v3 ────────────────────────────────────────────────
def _run(fn, dimension=None, filters=None, date_range=None):
    value, err = metric_registry.run(fn, dimension=dimension, filters=filters, date_range=date_range)
    assert err is None
    return value


WINDOWS = [None, {"lastNDays": 7}, {"lastNDays": 30}]

# (metric, its grain, numerator column, denominator column, the frame it reads)
RATIO_METRICS = [
    ("search_post_search_view_rate", "search_query", "post_search_view_sessions", "search_sessions", "search"),
    ("search_to_cart_rate", "search_query", "post_search_cart_sessions", "search_sessions", "search"),
    ("search_to_purchase_rate", "search_query", "post_search_purchase_sessions", "search_sessions", "search"),
    ("search_suggestion_ctr", "search_query", "suggestion_click_sessions", "suggestion_shown_sessions", "search"),
    ("sku_view_to_cart_rate", "sku_id", "adds", "views", "sku"),
    ("sku_cart_to_purchase_rate", "sku_id", "purchases", "adds", "sku"),
]
PER_ROW_METRICS = [
    ("payment_funnel_stage_sessions", "stage"),
    ("payment_funnel_stage_rate", "stage"),
    ("payment_funnel_stage_baseline_rate", "stage"),
    ("payment_funnel_stage_gap", "stage"),
    ("sku_purchase_rate_vs_category_gap", "sku_id"),
]


def _frame(kind, date_range):
    return (w._search_funnel_frame if kind == "search" else w._sku_funnel_frame)(None, date_range)


@needs_data
@pytest.mark.parametrize("metric, grain, num, den, kind", RATIO_METRICS)
@pytest.mark.parametrize("date_range", WINDOWS)
def test_ungrouped_rate_is_recomputed_from_the_counts(metric, grain, num, den, kind, date_range):
    df = _frame(kind, date_range)
    got = _run(metric, date_range=date_range)
    assert got == pytest.approx(df[num].sum() / df[den].sum() * 100)
    rows = [r["value"] for r in _run(metric, dimension=[grain], date_range=date_range)]
    # a rate of the whole sits inside the range of its parts; a sum does not
    assert min(rows) <= got <= max(rows)


@needs_data
@pytest.mark.parametrize("metric, grain, num, den, kind", RATIO_METRICS)
def test_one_row_filter_with_no_dimension_is_that_rows_grouped_value(metric, grain, num, den, kind):
    """What web-flow/summary depends on: it reads ONE SKU's / one query's
    rate with a filter and no dimension."""
    dr = {"lastNDays": 30}
    rows = _run(metric, dimension=[grain], date_range=dr)
    for row in (rows[0], rows[len(rows) // 2], rows[-1]):
        only = [{"column": grain, "op": "eq", "value": row[grain]}]
        assert _run(metric, filters=only, date_range=dr) == row["value"]


@needs_data
def test_ungrouped_rate_shares_its_denominator_with_the_count_metric():
    """One computation: the rate's denominator IS the sibling count's
    ungrouped answer, so a volume and a rate quoted together cannot disagree."""
    for dr in WINDOWS:
        sessions = _run("search_query_sessions", date_range=dr)
        carts = _search_numerator("post_search_cart_sessions", dr)
        assert _run("search_to_cart_rate", date_range=dr) == pytest.approx(carts / sessions * 100)
        views = _run("sku_view_sessions", date_range=dr)
        purchases = _run("sku_purchase_sessions", date_range=dr)
        v2c = _run("sku_view_to_cart_rate", date_range=dr)
        c2p = _run("sku_cart_to_purchase_rate", date_range=dr)
        assert v2c / 100 * c2p / 100 == pytest.approx(purchases / views)


def _search_numerator(col, date_range):
    return float(w._search_funnel_frame(None, date_range)[col].sum())


@needs_data
def test_category_filter_scopes_the_sku_rate_to_that_category():
    dr = {"lastNDays": 30}
    df = w._sku_funnel_frame(None, dr)
    category = df.groupby("category").views.sum().idxmax()
    sub = df[df.category == category]
    got = _run("sku_view_to_cart_rate", filters=[{"column": "category", "op": "eq", "value": category}], date_range=dr)
    assert got == pytest.approx(sub.adds.sum() / sub.views.sum() * 100)


@needs_data
@pytest.mark.parametrize("metric, grain", PER_ROW_METRICS)
@pytest.mark.parametrize("date_range", WINDOWS)
def test_ungrouped_per_row_metric_refuses(metric, grain, date_range):
    with pytest.raises(MetricUnsupported, match=f"one value per {grain}"):
        metric_registry.run(metric, date_range=date_range)


@needs_data
@pytest.mark.parametrize("metric, grain", PER_ROW_METRICS)
def test_per_row_metric_answers_a_single_row_filter(metric, grain):
    dr = {"lastNDays": 30}
    rows = _run(metric, dimension=[grain], date_range=dr)
    assert rows
    for row in (rows[0], rows[-1]):
        only = [{"column": grain, "op": "eq", "value": row[grain]}]
        assert _run(metric, filters=only, date_range=dr) == row["value"]


@needs_data
def test_per_row_metric_refuses_a_filter_that_leaves_several_rows():
    two = [{"column": "stage", "op": "in", "value": ["checkout_started", "purchase_completed"]}]
    with pytest.raises(MetricUnsupported, match="one value per stage"):
        metric_registry.run("payment_funnel_stage_rate", filters=two)
    # a segment filter narrows the sessions, not the stages: still seven rows
    with pytest.raises(MetricUnsupported, match="one value per stage"):
        metric_registry.run("payment_funnel_stage_rate", filters=[{"column": "device_type", "value": "mobile"}])


@needs_data
def test_a_sku_with_no_adds_has_no_rate_and_no_gap_not_zero():
    """'Gap 0' means exactly at the category median, and '0%' means nobody
    who added it bought it. A SKU nobody added to cart is neither."""
    dr = {"lastNDays": 1}  # one day: three such SKUs in today's data/v3, none over 7 days
    df = w._sku_funnel_frame(None, dr)
    quiet = df[(df.adds == 0) & (df.views > 0)]
    if quiet.empty:
        pytest.skip("every SKU has an add-to-cart session in this window")
    only = [{"column": "sku_id", "op": "eq", "value": quiet.sku_id.iloc[0]}]
    for metric in ("sku_cart_to_purchase_rate", "sku_purchase_rate_vs_category_gap"):
        with pytest.raises(MetricUnsupported, match="has no value for this slice"):
            metric_registry.run(metric, filters=only, date_range=dr)
    # it WAS viewed, so view-to-cart is a real 0%
    assert _run("sku_view_to_cart_rate", filters=only, date_range=dr) == 0.0


@needs_data
def test_signal_index_is_never_summed_across_skus():
    dr = {"lastNDays": 30}
    rows = _run("product_opportunity_score", dimension=["sku_id", "signal"], date_range=dr)
    skus = sorted({r["sku_id"] for r in rows})
    assert len(skus) > 1
    for dims in (["signal"], ["signal", "opportunity"], ["signal", "category"]):
        with pytest.raises(MetricUnsupported, match="one value per sku_id"):
            metric_registry.run("product_opportunity_score", dimension=dims, date_range=dr)
    # one SKU in scope: its own indexes, the same figures the grouped call gives
    only = [{"column": "sku_id", "op": "eq", "value": skus[0]}]
    got = {r["signal"]: r["value"] for r in _run("product_opportunity_score", dimension=["signal"], filters=only, date_range=dr)}
    assert got == {r["signal"]: r["value"] for r in rows if r["sku_id"] == skus[0]}
    # the rupee figure IS additive and still rolls up
    assert _run("product_opportunity_score", dimension=["opportunity"], date_range=dr)


@needs_data
def test_period_rows_are_never_summed_across_periods():
    two = [{"column": "period", "value": ["yesterday", "last_7d_avg"]}]
    with pytest.raises(MetricUnsupported, match="2 periods and no 'period' in the grouping"):
        metric_registry.run("payment_failure_rate_by_period", dimension=["payment_gateway"], filters=two)
    both = _run("payment_failure_rate_by_period", dimension=["period", "payment_gateway"], filters=two)
    one = _run("payment_failure_rate_by_period", dimension=["payment_gateway"],
               filters=[{"column": "period", "value": "last_7d_avg"}])
    assert {r["payment_gateway"]: r["value"] for r in one} == {
        r["payment_gateway"]: r["value"] for r in both if r["period"] == "last_7d_avg"}


@needs_data
def test_executor_reports_the_refusal_as_not_computable():
    """The path Ask takes: /data/metric's _run_spec turns the refusal into the
    NOT_COMPUTABLE envelope, reason included, instead of a number."""
    import main

    out = main._run_spec({"kind": "registry", "fn": "payment_funnel_stage_rate"}, [], [], {"lastNDays": 7})
    assert isinstance(out, dict) and "__not_computable__" in out
    assert "dimension=['stage']" in out["__not_computable__"]["reason"]
    assert main._run_spec({"kind": "registry", "fn": "search_to_cart_rate"}, [], [], {"lastNDays": 7}) < 100
