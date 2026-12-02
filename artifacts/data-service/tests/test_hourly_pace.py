"""hourly_pacing and billing_gap (metrics/hourly_pace.py): the Hourly board's reading as metrics.

Both read the board's own day and rows (v3.hourly_store_rows): the settled data's latest day,
or a live day when the brand has one. Synthetic brand folders from test_brand_live's builders:
settled to 20 Sep at 1 bill and ₹1,000 an hour, a ₹24,000 plan a day.

    python -m pytest tests/test_hourly_pace.py -q
"""
import sys
from datetime import date
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_brand_live import _hourly_brand, _live_sales, _run, _with_live  # noqa: E402

_METRICS = """
import json
from metrics import hourly_pace
print("@@" + json.dumps({"pacing": hourly_pace.hourly_pacing(),
                         "pacing_by_store": hourly_pace.hourly_pacing(dimension=["store_id"]),
                         "gap": hourly_pace.billing_gap(),
                         "gap_by_hour": hourly_pace.billing_gap(dimension=["hour"])}))
"""


def test_a_settled_day_on_its_usual_curve_paces_at_100_with_no_gap(tmp_path):
    root = _hourly_brand(tmp_path)
    r = _run(root, _METRICS)
    assert r["pacing"] == pytest.approx(100.0)
    assert r["pacing_by_store"] == [{"store_id": "web", "value": pytest.approx(100.0)}]
    assert r["gap"] == 0.0 and len(r["gap_by_hour"]) == 24


def test_the_live_day_is_read_cut_at_the_live_edge(tmp_path):
    """Live to 21 Sep 03:00 with a bill at 00:00 and 02:00 (₹500 each): the board's index is
    ₹1,000 ÷ ₹3,000 expected; one bill short at 01:00, and no gap for hours not yet synced."""
    root = _hourly_brand(tmp_path)
    _live_sales(root, date(2026, 9, 21), [0, 2], 500.0)
    _with_live(root, data_through="2026-09-21T00:00:00+05:30", last_day="2026-09-20",
               through="2026-09-21T03:00:00+05:30")
    r = _run(root, _METRICS)
    assert r["pacing"] == pytest.approx(100.0 / 3)
    assert r["gap"] == 1.0
    assert r["gap_by_hour"] == [{"hour": 0, "value": 0.0}, {"hour": 1, "value": 1.0}, {"hour": 2, "value": 0.0}]
