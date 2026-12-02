"""Shopify sessions at day grain (6-Oct-2026): native_session_funnel_daily.

d2c exports the day totals Shopify keeps for the whole history ('overall' rows)
and per-day rows by referrer source / device / landing page. Day-grain session
metrics read it when present, so traffic and conversion answer for the whole
history and by day / week / month; the session-only funnel (sessions, cart
sessions, session-to-cart rate) splits by segment; an orders-based rate never
does (orders carry no Shopify referrer). The hourly table still serves hour
cuts (stat band) — tests/test_brand_gaps.py keeps covering that, and the
no-day-table fallback.

    python -m pytest tests/test_sessions_daily.py -q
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
from test_brand_gaps import LAST, ORDERS_FROM, _build, _days  # noqa: E402

_SERVICE = Path(__file__).resolve().parent.parent
SEGMENTS_FROM = date(2026, 9, 10)


def _with_days(root: Path) -> Path:
    _build(root)
    v3 = root / "v3"
    rows = []
    for d in _days(ORDERS_FROM, LAST):
        ts = datetime(d.year, d.month, d.day)
        rows.append((ts, 240, 48, 24, "overall", "overall"))
        if d >= SEGMENTS_FROM:
            rows += [(ts, 150, 20, 10, "referrer_source", "Social"), (ts, 90, 28, 14, "referrer_source", "Search")]
    df = pd.DataFrame(rows, columns=["period_start", "sessions", "sessions_with_cart_additions",
                                     "sessions_that_reached_checkout", "segment_type", "segment_value"])
    df["view_sessions"] = pd.array([None] * len(df), dtype="Int64")
    df["sessions_that_completed_checkout"], df["shop_id"] = 0, "t_acme"
    df.to_parquet(v3 / "native_session_funnel_daily.parquet", index=False)
    caps = json.loads((root / "capabilities.json").read_text(encoding="utf-8"))
    caps.update({"sessions_from": ORDERS_FROM.isoformat(), "sessions_to": LAST.isoformat(),
                 "sessions_segments_from": SEGMENTS_FROM.isoformat()})
    (root / "capabilities.json").write_text(json.dumps(caps), encoding="utf-8")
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

aug = {"start": "2026-08-01", "end": "2026-08-31"}
out = {
  "conv_aug": metric("shopify_website_conversion_rate", aug),
  "conv_month": metric("shopify_website_conversion_rate", {"start": "2026-08-01", "end": "2026-09-20"}, ["month"]),
  "sessions_week": metric("shopify_sessions", {"start": "2026-09-06", "end": "2026-09-19"}, ["week"]),
  "by_ref": metric("shopify_sessions", {"lastNDays": 7}, ["referrer_source"]),
  "cart_rate_ref": metric("shopify_session_to_cart_rate", {"lastNDays": 7}, ["referrer_source"]),
  "conv_ref": metric("shopify_website_conversion_rate", {"lastNDays": 7}, ["referrer_source"]),
  "by_ref_30": metric("shopify_sessions", {"lastNDays": 30}, ["referrer_source"]),
}
print("@@" + json.dumps(out, default=str))
'''


@pytest.fixture(scope="module")
def probe(tmp_path_factory):
    root = _with_days(tmp_path_factory.mktemp("brand"))
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update({"MUNIM_BRAND_DIR": str(root), "PYTHONIOENCODING": "utf-8"})
    r = subprocess.run([sys.executable, "-c", _PROBE], cwd=str(_SERVICE), env=env,
                       capture_output=True, text=True, timeout=300, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    return json.loads(next(l for l in r.stdout.splitlines() if l.startswith("@@"))[2:])


def _value(r):
    return r.get("value") if "value" in r else r.get("result")


def test_august_conversion_reads_the_day_table_not_the_35_hourly_days(probe):
    r = probe["conv_aug"]
    assert r["code"] == 200
    assert abs(_value(r) - 3 / 240 * 100) < 1e-6  # 3 orders a day over 240 sessions a day
    assert not (r.get("meta", {}).get("window") or {}).get("clampedToCoverage")


def test_conversion_by_month_and_sessions_by_week(probe):
    months = {row["month"]: row["value"] for row in probe["conv_month"]["series"]}
    assert set(months) == {"2026-08", "2026-09"} and all(abs(v - 1.25) < 1e-6 for v in months.values())
    weeks = {row["week"]: row["value"] for row in probe["sessions_week"]["series"]}
    assert weeks == {"2026-09-12": 7 * 240.0, "2026-09-19": 7 * 240.0}  # weeks ending Saturday


def test_sessions_and_cart_rate_split_by_referrer_source(probe):
    by = {row["referrer_source"]: row["value"] for row in probe["by_ref"]["series"]}
    assert by == {"Social": 7 * 150.0, "Search": 7 * 90.0}
    rate = {row["referrer_source"]: row["value"] for row in probe["cart_rate_ref"]["series"]}
    assert abs(rate["Social"] - 20 / 150 * 100) < 1e-6 and abs(rate["Search"] - 28 / 90 * 100) < 1e-6


def test_an_orders_rate_is_never_split_by_a_session_segment(probe):
    assert probe["conv_ref"]["code"] != 200 or probe["conv_ref"].get("status") in ("UNSUPPORTED", "NOT_COMPUTABLE")


def test_a_segment_window_is_clamped_to_the_segments_own_coverage(probe):
    w = probe["by_ref_30"]["meta"]["window"]
    assert w["clampedToCoverage"] and w["coverageFrom"] == SEGMENTS_FROM.isoformat()
