"""customers_came_back — "how many of last month's customers came back?"
(metrics/input_metrics.py; METRICS.md "Customers who came back").

The 2-Oct brand eval (d2c `Claude outputs/munim-brand-eval/report.md`, f08)
found no registered metric could answer it. The cohort is the distinct
customers of the window; the follow-up is the period right after it (the next
calendar month for calendarMonths, else the next equal run of days), clamped
to the latest day on record.

V3_DIR is fixed at import, so each brand folder runs in a fresh process.

    python -m pytest tests/test_customers_came_back.py -q
"""
import json
import os
import subprocess
import sys
from datetime import date
from pathlib import Path

import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent

# Latest day 2026-09-20. August's customers: c1, c2, c3, c5 (4). Back in
# September: c1 and c5 (2). c3 bought twice in August only (an in-month repeat,
# NOT a return); c4 is new in September; c6 bought in July only.
VISITS = [
    ("c1", date(2026, 8, 3)), ("c1", date(2026, 9, 5)),
    ("c2", date(2026, 8, 10)),
    ("c3", date(2026, 8, 15)), ("c3", date(2026, 8, 20)),
    ("c4", date(2026, 9, 2)),
    ("c5", date(2026, 7, 30)), ("c5", date(2026, 8, 1)), ("c5", date(2026, 9, 20)),
    ("c6", date(2026, 7, 12)),
]


def _build(root: Path, has_customer_ids: bool) -> Path:
    v3 = root / "v3"
    v3.mkdir(parents=True)
    (root / "brand.json").write_text(json.dumps({
        "version": 1, "brand_id": "t_acme", "display_name": "Acme Gifts", "source": "shopify",
        "stores": [{"id": "web", "name": "Online store", "type": "online"}],
    }), encoding="utf-8")
    (root / "capabilities.json").write_text(json.dumps({
        "version": 1, "brand_id": "t_acme", "flags": {"has_customer_ids": has_customer_ids},
        "metrics": {}, "tables": {},
    }), encoding="utf-8")
    pd.DataFrame({"customer_id": [c for c, _ in VISITS], "date": [d for _, d in VISITS],
                  "sales": [1000.0] * len(VISITS)}).to_parquet(v3 / "fact_customer_visit.parquet", index=False)
    pd.DataFrame({"customer_id": sorted({c for c, _ in VISITS})}).to_parquet(v3 / "dim_customer.parquet", index=False)
    return root


_PROBE = r'''
import json
import metric_registry
from metrics import coverage
from metrics.errors import MetricUnsupported

def run(dr=None, dims=None, filters=None):
    coverage.reset()
    try:
        val, err = metric_registry.run("customers_came_back", dimension=dims, filters=filters, date_range=dr)
        return {"value": val, "err": err, "window": coverage.take()}
    except MetricUnsupported as e:
        return {"refused": type(e).__name__, "reason": str(e), "unblockedBy": getattr(e, "unblocked_by", None)}

print("@@" + json.dumps({
    "default": run(),
    "month": run({"calendarMonths": 1}),
    "week": run({"lastNDays": 7, "offsetDays": 7}),
    "to_latest": run({"lastNDays": 7}),
    "by_seg": run({"calendarMonths": 1}, ["seg"]),
    "filtered": run({"calendarMonths": 1}, None, [{"column": "seg", "op": "eq", "value": "Regular"}]),
}, default=str))
'''


def _probe(tmp_path_factory, has_customer_ids: bool) -> dict:
    root = _build(tmp_path_factory.mktemp("brand"), has_customer_ids)
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update({"MUNIM_BRAND_DIR": str(root), "PYTHONIOENCODING": "utf-8"})
    r = subprocess.run([sys.executable, "-c", _PROBE], cwd=str(_SERVICE), env=env,
                       capture_output=True, text=True, timeout=300, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    return json.loads(next(l for l in r.stdout.splitlines() if l.startswith("@@"))[2:])


@pytest.fixture(scope="module")
def probe(tmp_path_factory):
    return _probe(tmp_path_factory, True)


def test_last_months_customers_who_came_back_next_month(probe):
    for key in ("default", "month"):
        [row] = probe[key]["value"]
        assert row["cohort_from"] == "2026-08-01" and row["cohort_to"] == "2026-08-31"
        assert row["follow_up_from"] == "2026-09-01" and row["follow_up_to"] == "2026-09-20"
        assert row["follow_up_partial"] is True  # September is only recorded to the 20th
        assert row["cohort_customers"] == 4      # c1 c2 c3 c5 — distinct, c3's two visits once
        assert row["came_back"] == 2 and row["value"] == 2  # c1, c5; c3's in-month repeat is not a return
        assert row["came_back_pct"] == 50.0
        assert row["history_from"] == "2026-07-12"  # the synced history's first day, for the caveat
        assert probe[key]["window"] == {"start": "2026-08-01", "end": "2026-08-31"}


def test_a_day_window_is_followed_by_an_equal_run_of_days(probe):
    [row] = probe["week"]["value"]
    # 09-07..09-13 has no visit; the follow-up 09-14..09-20 is complete.
    assert (row["cohort_from"], row["cohort_to"]) == ("2026-09-07", "2026-09-13")
    assert (row["follow_up_from"], row["follow_up_to"]) == ("2026-09-14", "2026-09-20")
    assert row["follow_up_partial"] is False
    assert row["cohort_customers"] == 0 and row["came_back_pct"] is None


def test_a_window_ending_on_the_latest_day_is_not_computable(probe):
    r = probe["to_latest"]
    assert r["refused"] == "MetricNotComputable"
    assert "no later visit can exist yet" in r["reason"]
    assert "calendarMonths 1" in r["unblockedBy"]


def test_a_slice_is_refused_never_ignored(probe):
    assert probe["by_seg"]["refused"] == "MetricUnsupported"
    assert probe["filtered"]["refused"] == "MetricUnsupported"


def test_not_computable_without_customer_ids(tmp_path_factory):
    r = _probe(tmp_path_factory, False)["month"]
    assert r["refused"] == "MetricNotComputable"
    assert "Customer ids on orders" in r["unblockedBy"]

