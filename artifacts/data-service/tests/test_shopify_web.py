"""Pixel-defined web metrics from Shopify's own session data (7-Oct-2026): metrics/shopify_web.py.

d2c exports four ShopifyQL tables beside the session funnel: which steps sessions took
(native_session_flags_daily), the search click funnel (native_search_funnel_daily), page speed
by device (native_web_vitals_daily) and distinct visitors for a day or a trailing window pulled
whole (native_visitors). Synthetic brand folders over test_brand_gaps' builder (3 orders a day,
1 Aug - 20 Sep 2026): one whose checkout records 2 of the 3 daily orders (Shopify checkout),
one that records none (GoKwik), which must refuse every session-level purchase reading.

    python -m pytest tests/test_shopify_web.py -q
"""
import json
import os
import subprocess
import sys
from datetime import date, datetime
from pathlib import Path

import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_brand_gaps import LAST, _build, _days  # noqa: E402

_SERVICE = Path(__file__).resolve().parent.parent
FROM = date(2026, 9, 1)
T, F = True, False
FLAG_COLS = ["viewed_product", "viewed_collection", "searched", "added_to_cart", "started_checkout", "completed_checkout"]


def _web(root: Path, done: int) -> Path:
    """Per day 240 sessions: `done` completed checkouts, 70 product viewers (the buyers among them), 10 searchers."""
    _build(root)
    v3 = root / "v3"
    combos = [((T, F, F, T, T, T), done), ((T, F, F, T, F, F), 18), ((T, F, T, T, F, F), 2),
              ((T, F, T, F, F, F), 8), ((T, T, F, F, F, F), 40), ((F, F, F, F, F, F), 172 - done)]
    flags, search, vitals, visitors = [], [], [], []
    for d in _days(FROM, LAST):
        ts = datetime(d.year, d.month, d.day)
        flags += [(ts, *f, n) for f, n in combos if n]
        search.append((ts, 12, 6, 2, 0))
        vitals += [(ts, "mobile", 900, 800.0, 1400.0, 2300.0, 80.0, 160.0, 300.0),
                   (ts, "desktop", 100, 600.0, 1000.0, 1800.0, 30.0, 70.0, 180.0)]
        visitors.append((d, 1, 200))
    visitors += [(LAST, 7, 1100), (LAST, 30, 4000)]
    pd.DataFrame(flags, columns=["period_start", *FLAG_COLS, "sessions"]).assign(shop_id="t_acme").to_parquet(
        v3 / "native_session_flags_daily.parquet", index=False)
    pd.DataFrame(search, columns=["period_start", "sessions_with_searches", "search_sessions_with_clicks",
                                  "search_sessions_with_cart_additions", "search_sessions_that_completed_checkout"]
                 ).assign(shop_id="t_acme").to_parquet(v3 / "native_search_funnel_daily.parquet", index=False)
    pd.DataFrame(vitals, columns=["period_start", "device_type", "page_loads", "lcp_p50_ms", "lcp_p75_ms", "lcp_p90_ms",
                                  "inp_p50_ms", "inp_p75_ms", "inp_p90_ms"]
                 ).assign(shop_id="t_acme").to_parquet(v3 / "native_web_vitals_daily.parquet", index=False)
    pd.DataFrame(visitors, columns=["window_end", "window_days", "visitors"]).assign(shop_id="t_acme").to_parquet(
        v3 / "native_visitors.parquet", index=False)
    return root


_PROBE = r'''
import json
from fastapi.testclient import TestClient
import main

c = TestClient(main.app)
def metric(fn, dr=None, dims=None, filters=None):
    body = {"spec": {"kind": "registry", "fn": "shopify_" + fn}}
    if dr is not None: body["dateRange"] = dr
    if dims: body["dimension"] = dims
    if filters: body["filters"] = filters
    r = c.post("/data/metric", json=body)
    return {"code": r.status_code, **r.json()}

wk = {"lastNDays": 7}
ev = lambda *e: [{"column": "event", "value": ",".join(e)}]
out = {
  "viewing": metric("viewing_sessions", wk),
  "view_rate": metric("session_to_view_rate", wk),
  "view_cart": metric("view_to_cart_rate", wk),
  "view_cart_week": metric("view_to_cart_rate", {"start": "2026-09-06", "end": "2026-09-19"}, ["week"]),
  "search_sessions": metric("search_query_sessions", wk),
  "search_by_query": metric("search_query_sessions", wk, ["search_query"]),
  "search_cart": metric("search_to_cart_rate", wk),
  "search_buy": metric("search_to_purchase_rate", wk),
  "search_click": metric("search_post_search_view_rate", wk),
  "reach": metric("journey_event_reach", wk, None, ev("product_view", "add_to_cart")),
  "reach_buy": metric("journey_event_reach", wk, None, ev("purchase")),
  "reach_unknown": metric("journey_event_reach", wk, None, ev("payment_attempt")),
  "event_buy": metric("journey_event_purchase_rate", wk, ["contains_event"], ev("product_view")),
  "lcp": metric("mobile_page_load_percentile", wk),
  "lcp_mobile": metric("mobile_page_load_percentile", wk, ["device_type"]),
  "lcp_p95": metric("mobile_page_load_percentile", wk, None, [{"column": "percentile", "value": "p95"}]),
  "inp_median": metric("mobile_interaction_latency_percentile", wk, None, [{"column": "percentile", "value": "median"}]),
  "lcp_period": metric("mobile_page_load_p75_by_period", None, ["period"], [{"column": "period", "value": "last_7d_avg"}]),
  "visitors_7": metric("unique_clients", wk),
  "visitors_10": metric("unique_clients", {"lastNDays": 10}),
  "visitors_days": metric("unique_clients", {"lastNDays": 3}, ["event_date"]),
}
print("@@" + json.dumps(out, default=str))
'''


def _run(root: Path) -> dict:
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update({"MUNIM_BRAND_DIR": str(root), "PYTHONIOENCODING": "utf-8"})
    r = subprocess.run([sys.executable, "-c", _PROBE], cwd=str(_SERVICE), env=env,
                       capture_output=True, text=True, timeout=300, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    return json.loads(next(l for l in r.stdout.splitlines() if l.startswith("@@"))[2:])


@pytest.fixture(scope="module")
def shop(tmp_path_factory):
    return _run(_web(tmp_path_factory.mktemp("shopify_checkout"), done=2))


@pytest.fixture(scope="module")
def gokwik(tmp_path_factory):
    return _run(_web(tmp_path_factory.mktemp("gokwik"), done=0))


def _v(r):
    assert r.get("status") == "ok", r
    return r["value"]


def test_session_steps(shop):
    assert _v(shop["viewing"]) == 7 * 70
    assert _v(shop["view_rate"]) == pytest.approx(70 / 240 * 100)
    assert _v(shop["view_cart"]) == pytest.approx(22 / 70 * 100)
    weeks = {r["week"]: r["value"] for r in shop["view_cart_week"]["series"]}
    assert weeks == {"2026-09-12": pytest.approx(22 / 70 * 100), "2026-09-19": pytest.approx(22 / 70 * 100)}


def test_search_is_the_store_total_never_per_query(shop):
    assert _v(shop["search_sessions"]) == 7 * 10
    assert _v(shop["search_cart"]) == pytest.approx(20.0)
    assert _v(shop["search_click"]) == pytest.approx(50.0)
    assert shop["search_by_query"]["status"] == "NOT_COMPUTABLE"


def test_journeys_over_shopify_events(shop):
    assert _v(shop["reach"]) == pytest.approx(22 / 240 * 100)
    assert _v(shop["reach_buy"]) == pytest.approx(2 / 240 * 100)
    rates = {r["contains_event"]: r["value"] for r in shop["event_buy"]["series"]}
    assert rates == {"with": pytest.approx(2 / 70 * 100), "without": 0.0}
    assert shop["reach_unknown"]["code"] == 400 or shop["reach_unknown"].get("status") != "ok"


def test_a_checkout_off_shopify_refuses_every_session_purchase_reading(gokwik, shop):
    assert _v(shop["search_buy"]) == 0.0
    for k in ("search_buy", "reach_buy", "event_buy"):
        assert gokwik[k]["status"] == "NOT_COMPUTABLE", k
        assert "off Shopify" in gokwik[k]["reason"], k
    assert _v(gokwik["reach"]) == pytest.approx(20 / 240 * 100)   # no purchase in the segment: answered


def test_page_speed_is_page_load_weighted(shop):
    assert _v(shop["lcp"]) == pytest.approx(1360.0)
    assert {r["device_type"]: r["value"] for r in shop["lcp_mobile"]["series"]} == {"desktop": 1000.0, "mobile": 1400.0}
    assert _v(shop["inp_median"]) == pytest.approx(75.0)
    assert shop["lcp_p95"].get("status") != "ok"
    assert shop["lcp_period"]["series"] == [{"period": "last_7d_avg", "value": pytest.approx(1360.0)}]


def test_visitors_only_for_a_day_or_a_window_pulled_whole(shop):
    assert _v(shop["visitors_7"]) == 1100.0
    assert shop["visitors_10"]["status"] == "NOT_COMPUTABLE" and "do not add up" in shop["visitors_10"]["reason"]
    assert [r["value"] for r in shop["visitors_days"]["series"]] == [200.0, 200.0, 200.0]
