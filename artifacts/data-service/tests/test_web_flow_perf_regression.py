"""Payload-identity regression for the 2026-09-05 Web Flow perf round 2
(feat/web-flow-perf2): funnel_stage_table, net_sales_identity,
payment_funnel_stage_sessions/_rate all had their fact_web_event read
switched from v3.get_table()'s full-table decode to the narrow, cached,
pyarrow-projected _web_event_frame/_windowed_web_event_frame helpers. The
frame-building CODE PATH changed; the NUMBERS must not.

fixtures_web_flow_perf_golden.json was captured by running these same calls
against the pre-change web_flow.py (git HEAD before this branch's edits) over
this worktree's real data/v3 files, dimension=['stage'|'term'] only (small,
fixed-cardinality outputs — no search_query/sku_id rows, which are large and
not the point of this test). Re-generate it (see the branch's own commit
message / PR description for the exact repro script) only if one of these
metrics' actual computation intentionally changes.

Run from artifacts/data-service:
    python -m unittest discover -s tests -t . -p "test_*.py"
"""
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from metrics import web_flow as w  # noqa: E402

_FIXTURE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures_web_flow_perf_golden.json")

_CALLS = [
    ("payment_funnel_stage_sessions", dict(dimension=["stage"], date_range={"lastNDays": 7})),
    ("payment_funnel_stage_rate", dict(dimension=["stage"], date_range={"lastNDays": 7})),
    ("funnel_stage_table", dict(date_range={"lastNDays": 7})),
    ("net_sales_identity", dict(dimension=["term"], date_range={"lastNDays": 7})),
]


_DATA_V3_DIR = os.environ.get("DATA_V3_DIR") or os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "..", "..", "data", "v3")


@unittest.skipUnless(os.path.isdir(_DATA_V3_DIR), "no data/v3 directory available in this environment")
class WebFlowPerfPayloadIdentityTests(unittest.TestCase):
    """Every metric here must return EXACTLY what it returned before the
    fact_web_event read was rerouted through _web_event_frame /
    _windowed_web_event_frame — same rows, same order, same float values."""

    @classmethod
    def setUpClass(cls):
        with open(_FIXTURE) as f:
            cls.golden = json.load(f)

    def test_payloads_match_pre_change_golden(self):
        for name, kwargs in _CALLS:
            with self.subTest(metric=name):
                fn = getattr(w, name)
                got = fn(**kwargs)
                # Round-trip through JSON so the comparison is exactly what a
                # real HTTP response would carry (numpy/py floats, tuples vs
                # lists, etc. all normalize the same way json.dumps does).
                got_normalized = json.loads(json.dumps(got, default=str))
                self.assertEqual(
                    got_normalized, self.golden[name],
                    f"{name} payload changed vs the pre-perf-round-2 golden capture",
                )


if __name__ == "__main__":
    unittest.main()
