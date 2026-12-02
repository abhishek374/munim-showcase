"""The regression gate that replaced the two-engine parity harness.

Until 8-Sep-2026 "is this answer right?" was answered by running the question
on both engines and comparing — scripts/parity.py, webflow_parity.py and
board_parity.py all worked that way, and all three are gone with the pandas
engine. What replaces them is a committed reference: the 48 board-catalog
bodies captured byte for byte and a 60-call metric grid captured value for
value, both from the last dual-engine build (dev @ 5df0e72, where the two
engines had just been proved identical over 222/222 registry calls, 192
builder frames and all 48 bodies).

So the claim these tests make is the same one the harness made, one step
removed: today's single engine answers what the two agreeing engines
answered. Anything that moves a number has to move a fixture in the same
commit, and that diff is the review.

Re-capture with `python scripts/goldens.py --capture`. Do that only when the
change to the number is the point of the commit, never to make a test pass.

Slow (a full catalog pass ~30s, the grid ~40s) — marked `slow`.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))
sys.path.insert(0, str(_SERVICE / "scripts"))

import goldens  # noqa: E402


@pytest.mark.slow
def test_catalog_bodies_match_goldens():
    failures = goldens.check_bodies()
    assert not failures, "catalog bodies moved:\n  " + "\n  ".join(failures[:10])


@pytest.mark.slow
def test_metric_grid_matches_goldens():
    failures = goldens.check_grid()
    assert not failures, "metric answers moved:\n  " + "\n  ".join(failures[:10])


@pytest.mark.slow
def test_registry_grid_matches_goldens():
    """The 768 calls `scripts/board_parity.py` and `scripts/webflow_parity.py`
    used to run under both engines: every metric_registry entry, ungrouped and
    then by each declared param, over three windows. 215 of them are
    legitimate refusals ("cannot group by X", "one value per stage and has no
    total across them") and the error string is part of the golden — a metric
    that starts accepting a dimension it used to reject is a change worth
    seeing.

    27-Sep-2026: 33 ungrouped answers moved, all on Web Flow metrics whose
    frame holds one reading per row and whose ungrouped call SUMMED them
    (search_post_search_view_rate answered 9520.6 "%"). 18 are now the rate
    recomputed from summed counts (the four search_* rates, the two sku_*
    rates); 15 are refusals (the four payment_funnel_stage_* metrics and
    sku_purchase_rate_vs_category_gap). No grouped answer and no catalog body
    moved. 3 more moved with them: product_opportunity_score grouped by
    'signal' alone added 25 SKUs' index ratios together (views_trend 21.8)
    and is a refusal now. tests/test_web_flow_rate_rollup.py holds the rule
    itself."""
    failures = goldens.check_registry()
    assert not failures, "registry answers moved:\n  " + "\n  ".join(failures[:10])


@pytest.mark.slow
def test_catalog_pass_records_no_fallback():
    """The one failure a golden comparison cannot see by itself.

    A builder that raised and quietly ran something else still returns the
    right numbers — the goldens would pass. `engine.fallbacks()` is what says
    the SQL path actually ran. With the pandas engine retired there is no
    pandas body left to fall back TO, so a recorded fallback here means a
    builder is reaching a degraded path that should have been deleted.
    """
    import engine

    engine.reset_fallbacks()
    goldens.collect_bodies()
    assert engine.fallbacks() == [], f"fallbacks recorded: {engine.fallbacks()}"
