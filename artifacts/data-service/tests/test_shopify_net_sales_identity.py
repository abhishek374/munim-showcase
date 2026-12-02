"""Why net sales moved, brand mode: the net-sales identity from Shopify sessions.

A brand folder has no Pixel, so the Web Flow RCA tile's L0 identity is read
from Shopify's own session counts and the orders (metrics/shopify_sessions.py):

    online net sales = sessions × website conversion (orders ÷ sessions) × online AOV

actual = the last lastNDays covered days, baseline = the 28 days before them
(clamped to the coverage), sessions scaled to the window's length, and a
log-mean (Divisia) split that sums exactly to the gap. Hand-checkable numbers
on a small synthetic brand; V3_DIR is fixed at import, so it runs in a fresh
process (as tests/test_brand_gaps.py does).

    python -m pytest tests/test_shopify_net_sales_identity.py -q
"""
import json
import math
import os
import subprocess
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent

FIRST, LAST = date(2026, 8, 1), date(2026, 9, 30)
LIFT_FROM = date(2026, 9, 24)   # the last 7 days: more sessions, better conversion, bigger orders
# before LIFT_FROM: 100 sessions, 2 orders of ₹500 a day; from it: 120 sessions, 3 orders of ₹600


def _days(a: date, b: date):
    return [a + timedelta(days=i) for i in range((b - a).days + 1)]


def _day(d: date) -> tuple[int, int, float]:
    return (120, 3, 600.0) if d >= LIFT_FROM else (100, 2, 500.0)


def _build(root: Path) -> Path:
    v3 = root / "v3"
    v3.mkdir(parents=True)
    (root / "brand.json").write_text(json.dumps({
        "version": 1, "brand_id": "t_acme", "display_name": "Acme Gifts", "short_name": "Acme",
        "timezone": "Asia/Kolkata", "source": "shopify",
        "stores": [{"id": "web", "name": "Online store", "type": "online"}],
    }), encoding="utf-8")
    (root / "capabilities.json").write_text(json.dumps({
        "version": 1, "brand_id": "t_acme", "flags": {"has_sessions": True}, "metrics": {}, "tables": {},
        "sessions_from": FIRST.isoformat(), "sessions_to": LAST.isoformat(),
    }), encoding="utf-8")
    days = _days(FIRST, LAST)
    pd.DataFrame({
        "period_start": [datetime(d.year, d.month, d.day) for d in days],
        "sessions": [_day(d)[0] for d in days], "view_sessions": pd.array([None] * len(days), dtype="Int64"),
        "sessions_with_cart_additions": 10, "sessions_that_reached_checkout": 5,
        "sessions_that_completed_checkout": 0, "segment_type": "overall", "segment_value": "overall",
        "shop_id": "t_acme",
    }).to_parquet(v3 / "native_session_funnel_daily.parquet", index=False)
    pd.DataFrame({
        "period_start": [datetime(d.year, d.month, d.day, 12) for d in days], "sessions": 1,
        "view_sessions": pd.array([None] * len(days), dtype="Int64"), "sessions_with_cart_additions": 0,
        "sessions_that_reached_checkout": 0, "sessions_that_completed_checkout": 0,
        "segment_type": "overall", "segment_value": "overall", "shop_id": "t_acme",
    }).to_parquet(v3 / "native_session_funnel_hourly.parquet", index=False)
    lines = [{"order_id": f"o{d:%m%d}{i}", "sku_id": "A", "ordered_quantity": 1, "gross_sales_inr": _day(d)[2],
              "cogs_inr": 0.0, "discount_inr": 0.0, "net_sales_inr": _day(d)[2], "refunded_quantity": 0,
              "refund_value_inr": 0.0, "line_item_id": f"l{d:%m%d}{i}",
              "order_created_at": datetime(d.year, d.month, d.day, 10 + i), "order_date": d,
              "sales_channel": "online", "checkout_id": None, "client_id": None, "customer_id": "c1",
              "is_gift_card": False} for d in days for i in range(_day(d)[1])]
    pd.DataFrame(lines).to_parquet(v3 / "fact_order_line.parquet", index=False)
    return root


_PROBE = r'''
import json
from fastapi.testclient import TestClient
import main

c = TestClient(main.app)
def metric(fn, dr=None, dims=None):
    body = {"spec": {"kind": "registry", "fn": fn}}
    if dr is not None: body["dateRange"] = dr
    if dims: body["dimension"] = dims
    r = c.post("/data/metric", json=body)
    return {"code": r.status_code, **r.json()}

out = {
  "id7": metric("shopify_net_sales_identity", {"lastNDays": 7}, ["term"]),
  "id1": metric("shopify_net_sales_identity", {"lastNDays": 1}, ["term"]),
  "id50": metric("shopify_net_sales_identity", {"lastNDays": 50}, ["term"]),
  "id61": metric("shopify_net_sales_identity", {"lastNDays": 61}, ["term"]),
  "gap7": metric("shopify_net_sales_gap_contribution", {"lastNDays": 7}),
  "split7": metric("shopify_net_sales_gap_contribution", {"lastNDays": 7}, ["term"]),
  "bad_dim": metric("shopify_net_sales_identity", {"lastNDays": 7}, ["device_type"]),
  "rca": c.get("/data/v3/web-flow/rca").json(),
}
print("@@" + json.dumps(out, default=str))
'''


@pytest.fixture(scope="module")
def probe(tmp_path_factory):
    root = _build(tmp_path_factory.mktemp("brand"))
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update({"MUNIM_BRAND_DIR": str(root), "PYTHONIOENCODING": "utf-8"})
    r = subprocess.run([sys.executable, "-c", _PROBE], cwd=str(_SERVICE), env=env,
                       capture_output=True, text=True, timeout=300, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    line = next(l for l in r.stdout.splitlines() if l.startswith("@@"))
    return json.loads(line[2:])


def _rows(identity: dict) -> dict:
    return {r["term"]: r for r in identity["rows"]}


def test_last_7_days_against_the_28_before(probe):
    r = probe["id7"]
    assert r["status"] == "ok", r
    v = r["value"]
    # actual 09-24..09-30: 840 sessions, 21 orders, ₹12,600; baseline 08-27..09-23: 2,800 sessions, 56 orders, ₹28,000
    assert v["window"] == {"start": "2026-09-24", "end": "2026-09-30", "baselineStart": "2026-08-27",
                           "baselineEnd": "2026-09-23", "baselineDays": 28}
    rows = _rows(v)
    assert list(rows) == ["sessions", "website_conversion_rate", "online_aov"]  # no purchasing-session term
    assert rows["sessions"]["actual"] == 840 and rows["sessions"]["baseline"] == pytest.approx(700)  # 2,800 × 7/28
    assert rows["website_conversion_rate"]["actual"] == pytest.approx(0.025)   # raw fraction, 21 ÷ 840
    assert rows["website_conversion_rate"]["baseline"] == pytest.approx(0.02)
    assert rows["online_aov"]["actual"] == pytest.approx(600) and rows["online_aov"]["baseline"] == pytest.approx(500)
    assert v["totalActual"] == pytest.approx(12600)          # the window's own net sales
    assert v["totalBaseline"] == pytest.approx(7000)         # ₹28,000 scaled to 7 days
    assert v["gap"] == pytest.approx(5600)
    log_total = math.log(1.8)
    assert rows["sessions"]["contributionInr"] == pytest.approx(5600 * math.log(1.2) / log_total)
    assert rows["website_conversion_rate"]["contributionInr"] == pytest.approx(5600 * math.log(1.25) / log_total)
    assert rows["online_aov"]["contributionInr"] == pytest.approx(5600 * math.log(1.2) / log_total)
    assert sum(x["contributionInr"] for x in v["rows"]) == pytest.approx(v["gap"])
    assert r["meta"]["window"]["start"] == "2026-09-24" and r["meta"]["window"]["end"] == "2026-09-30"


def test_the_last_day_and_its_split_sum_to_the_gap(probe):
    v = probe["id1"]["value"]
    assert v["window"]["start"] == v["window"]["end"] == "2026-09-30"
    # baseline 09-02..09-29: 22 plain days + 6 lifted days
    s_b, o_b, n_b = 22 * 100 + 6 * 120, 22 * 2 + 6 * 3, 22 * 1000 + 6 * 1800
    assert v["totalActual"] == pytest.approx(1800)
    assert v["totalBaseline"] == pytest.approx(n_b / 28)
    rows = _rows(v)
    assert rows["sessions"]["baseline"] == pytest.approx(s_b / 28)
    assert rows["website_conversion_rate"]["baseline"] == pytest.approx(o_b / s_b)
    assert sum(x["contributionInr"] for x in v["rows"]) == pytest.approx(v["gap"])


def test_a_baseline_before_the_coverage_is_clamped_and_rescaled(probe):
    v = probe["id50"]["value"]
    # window 08-12..09-30; the 28 days before start at 07-15 but sessions start 08-01: 11 days
    assert v["window"]["baselineStart"] == "2026-08-01" and v["window"]["baselineDays"] == 11
    assert _rows(v)["sessions"]["baseline"] == pytest.approx(11 * 100 * 50 / 11)
    assert v["totalBaseline"] == pytest.approx(11 * 1000 * 50 / 11)


def test_a_window_with_no_earlier_covered_day_is_not_computable(probe):
    r = probe["id61"]
    assert r["code"] == 200 and r["status"] == "NOT_COMPUTABLE"
    assert "baseline" in r["reason"]


def test_gap_contribution_is_the_identitys_own_split(probe):
    assert probe["gap7"]["value"] == pytest.approx(5600)
    s7 = probe["split7"]
    split = {r["term"]: r["value"] for r in s7["series"]}   # main.py: a dimensioned result travels as series
    ident = _rows(probe["id7"]["value"])
    assert split == pytest.approx({k: ident[k]["contributionInr"] for k in ident})


def test_an_unsupported_dimension_is_refused(probe):
    assert probe["bad_dim"]["status"] in ("NOT_COMPUTABLE", "UNSUPPORTED")


def test_the_rca_route_serves_the_identity_without_a_funnel(probe):
    rca = probe["rca"]
    assert rca["source"] == "shopify_sessions"
    assert rca["yesterday"]["funnel"] is None and rca["last7"]["funnel"] is None
    assert rca["last7"]["identity"]["gap"] == pytest.approx(5600)
    assert rca["yesterday"]["identity"]["window"]["end"] == "2026-09-30"
