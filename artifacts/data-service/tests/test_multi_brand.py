"""Multi-brand: one data service serves the demo and several brand folders at
once, chosen per request by X-Munim-Brand (brand.py, main.py BrandMiddleware).

Tenant isolation is P0. These cases build three tiny universes whose numbers
are deliberately different (demo 1,000/day, brand A 2,000/day, brand B
5,000/day, on different date ranges) and prove, in ONE process, that:

  - every read — data version, a v3 board endpoint, a metric through the
    executor (DuckDB views and the per-brand frame/schema caches) — answers
    with the named brand's own numbers, however the requests interleave;
  - a brand's cache can never answer another brand: the same table name is a
    different DuckDB object and a different cached frame per brand;
  - an unknown brand is a 400, never a fallback; with MUNIM_INTERNAL_TOKEN set a
    brand header without the token is a 401;
  - reloading brand A drops A's caches only, and an evicted brand's DuckDB
    objects are dropped with it.

Runs in a fresh process (the env names the folders).
"""

import json
import os
import subprocess
import sys
from datetime import date, timedelta
from pathlib import Path

import pandas as pd

_SERVICE = Path(__file__).resolve().parent.parent


def _universe(v3: Path, last: date, per_day: float, store: str) -> None:
    v3.mkdir(parents=True)
    days = [last - timedelta(days=i) for i in range(40)][::-1]
    pd.DataFrame([{"date": d, "store_id": store, "grain_level": "store", "net_sales_inr": per_day, "bills": 10}
                  for d in days]).to_parquet(v3 / "agg_trading_day.parquet", index=False)
    pd.DataFrame([{"store_sk": 1, "store_id": store, "store_name": f"Store {store}", "store_type": "physical",
                   "is_current": True}]).to_parquet(v3 / "dim_store.parquet", index=False)


def _brand(root: Path, brand_id: str, last: date, per_day: float) -> None:
    d = root / brand_id
    _universe(d / "v3", last, per_day, "web")
    (d / "brand.json").write_text(json.dumps({
        "version": 1, "brand_id": brand_id, "display_name": brand_id.upper(), "timezone": "Asia/Kolkata",
        "source": "shopify", "stores": [{"id": "web", "name": "Online store", "type": "online"}],
    }), encoding="utf-8")


_PROBE = r"""
import json, sys
sys.path.insert(0, %(service)r)
from fastapi.testclient import TestClient
import main, brand, engine

c = TestClient(main.app, headers={"x-munim-internal-token": "s3cret"})
H = lambda b: {"x-munim-brand": b}
SUM = {"kind": "simple", "table": "agg_trading_day", "aggregation": "SUM", "column": "net_sales_inr",
       "filters": [{"column": "grain_level", "op": "eq", "value": "store"}]}

def total(b, window):
    r = c.post("/data/metric", json={"spec": SUM, "dateRange": window}, headers=H(b))
    assert r.status_code == 200, (b, r.status_code, r.text[:500])
    return r.json()["value"]

out = {"known": c.get("/data/brands").json()["known"]}
# Interleave the brands, twice: a cache keyed without the brand would answer
# the second brand's call with the first brand's number.
seq = []
for b in ["demo", "t_a", "t_b", "t_a", "demo", "t_b"]:
    v = c.get("/data/version", headers=H(b)).json()
    seq.append({"brand": b, "version": v["dataVersion"], "businessDate": v["businessDate"],
                "last7": total(b, {"lastNDays": 7})})
out["seq"] = seq
r = c.get("/data/version")
out["noHeader"] = [r.json()["businessDate"], r.headers.get("x-munim-brand")]
out["echo"] = c.get("/data/version", headers=H("t_b")).headers.get("x-munim-brand")
out["unknown"] = c.get("/data/version", headers=H("t_nope")).status_code
out["bad"] = c.get("/data/version", headers=H("../etc")).status_code
# One table name, three DuckDB objects.
with brand.use("t_a"):
    a_name = engine._view_name("dim_store")
with brand.use("t_b"):
    b_name = engine._view_name("dim_store")
out["names"] = [engine._view_name("dim_store"), a_name, b_name]
# Ids that a sanitising scheme would collapse stay distinct (hex encoding).
out["hex"] = [engine.brand_object_prefix(x) for x in ("t_a-b", "t_a_b", "t__a", "t_-a")]
out["loaded_before"] = c.get("/data/brands").json()["loaded"]
b_frames = main._v3._cache.instance("t_b")
a_frames = main._v3._cache.instance("t_a")
r = c.post("/data/brand/reload", headers=H("t_a"))
out["reload"] = [r.status_code, r.json().get("brandId")]
# t_a's frame cache was dropped and rebuilt; t_b's is the very same object.
out["b_kept"] = main._v3._cache.instance("t_b") is b_frames
out["a_dropped"] = main._v3._cache.instance("t_a") is not a_frames
out["demo_reload"] = c.post("/data/brand/reload", headers=H("demo")).status_code
print(json.dumps(out, default=str))
"""

_TOKEN_PROBE = r"""
import json, sys
sys.path.insert(0, %(service)r)
from fastapi.testclient import TestClient
import main
c = TestClient(main.app)
print(json.dumps({
  "noToken": c.get("/data/version", headers={"x-munim-brand": "t_a"}).status_code,
  "badToken": c.get("/data/version", headers={"x-munim-brand": "t_a", "x-munim-internal-token": "nope"}).status_code,
  "goodToken": c.get("/data/version", headers={"x-munim-brand": "t_a", "x-munim-internal-token": "s3cret"}).status_code,
  "noHeader": c.get("/data/version").status_code,
  "noHeaderWithToken": c.get("/data/version", headers={"x-munim-internal-token": "s3cret"}).status_code,
  "health": c.get("/health").status_code,
}))
"""


def _run(probe: str, env_extra: dict) -> dict:
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "MUNIM_BRANDS_ROOT", "DATA_V3_DIR",
                                                            "MUNIM_INTERNAL_TOKEN")}
    env.update({"PYTHONIOENCODING": "utf-8", **env_extra})
    out = subprocess.run([sys.executable, "-c", probe % {"service": str(_SERVICE)}], cwd=_SERVICE, env=env,
                         capture_output=True, text=True, timeout=300)
    assert out.returncode == 0, out.stderr[-4000:]
    return json.loads(out.stdout.strip().splitlines()[-1])


def _setup(tmp_path: Path) -> dict:
    _universe(tmp_path / "demo_v3", date(2026, 8, 8), 1000.0, "s1")
    root = tmp_path / "brands"
    _brand(root, "t_a", date(2026, 10, 1), 2000.0)
    _brand(root, "t_b", date(2026, 9, 15), 5000.0)
    # A folder whose brand.json names another brand is not a brand (copied folder).
    _brand(root, "t_copy", date(2026, 9, 1), 9.0)
    bj = root / "t_copy" / "brand.json"
    bj.write_text(bj.read_text(encoding="utf-8").replace('"t_copy"', '"t_a"'), encoding="utf-8")
    return {"DATA_V3_DIR": str(tmp_path / "demo_v3"), "MUNIM_BRANDS_ROOT": str(root)}


def test_one_brand_can_never_read_another_brands_data_or_cache(tmp_path):
    r = _run(_PROBE, {**_setup(tmp_path), "MUNIM_INTERNAL_TOKEN": "s3cret"})
    assert r["known"] == ["demo", "t_a", "t_b"]            # t_copy is refused
    expect = {"demo": ("2026-08-08", 7000.0), "t_a": ("2026-10-01", 14000.0), "t_b": ("2026-09-15", 35000.0)}
    for row in r["seq"]:
        assert (row["businessDate"], row["last7"]) == expect[row["brand"]], row
    versions = {row["brand"]: row["version"] for row in r["seq"]}
    assert len(set(versions.values())) == 3
    for row in r["seq"]:                                      # stable per brand, whatever ran in between
        assert row["version"] == versions[row["brand"]]
    assert r["noHeader"] == ["2026-08-08", "demo"]           # no header = the demo, never a brand
    assert r["echo"] == "t_b"                                 # every response names its brand
    assert len(set(r["hex"])) == 4
    assert r["unknown"] == 400 and r["bad"] == 400
    demo_name, a_name, b_name = r["names"]
    assert demo_name == "v3_dim_store" and len({demo_name, a_name, b_name}) == 3
    assert a_name == "v3__b" + "t_a".encode().hex() + "__dim_store"
    assert set(r["loaded_before"]) >= {"demo", "t_a", "t_b"}
    assert r["reload"] == [200, "t_a"]
    assert r["b_kept"] is True and r["a_dropped"] is True
    assert r["demo_reload"] == 404


def test_brand_header_needs_the_internal_token_when_one_is_set(tmp_path):
    r = _run(_TOKEN_PROBE, {**_setup(tmp_path), "MUNIM_INTERNAL_TOKEN": "s3cret"})
    # The token is required on EVERY request once set — a header-less request too.
    assert r == {"noToken": 401, "badToken": 401, "goodToken": 200, "noHeader": 401, "noHeaderWithToken": 200, "health": 200}


def test_single_brand_form_is_unchanged(tmp_path):
    """MUNIM_BRAND_DIR alone: no header reads the brand, as in P1."""
    env = _setup(tmp_path)
    probe = r"""
import json, sys
sys.path.insert(0, %(service)r)
from fastapi.testclient import TestClient
import main
c = TestClient(main.app)
print(json.dumps({"bd": c.get("/data/version", headers={"x-munim-brand": "t_b"}).json()["businessDate"],
                  "known": c.get("/data/brands", headers={"x-munim-brand": "t_b"}).json()["known"],
                  "noHeader": c.get("/data/version").status_code,
                  "demo": c.get("/data/version", headers={"x-munim-brand": "demo"}).status_code}))
"""
    r = _run(probe, {"DATA_V3_DIR": env["DATA_V3_DIR"], "MUNIM_BRAND_DIR": str(Path(env["MUNIM_BRANDS_ROOT"]) / "t_b")})
    # A single-brand process holds only its brand: no header is that brand; the demo is unknown here.
    assert r == {"bd": "2026-09-15", "known": ["t_b"], "noHeader": 200, "demo": 400}


def test_multi_mode_refuses_to_start_without_the_token(tmp_path):
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "MUNIM_INTERNAL_TOKEN")}
    env.update({**_setup(tmp_path), "PYTHONIOENCODING": "utf-8"})
    out = subprocess.run([sys.executable, "-c", "import main"], cwd=_SERVICE, env=env, capture_output=True, text=True, timeout=300)
    assert out.returncode != 0 and "MUNIM_INTERNAL_TOKEN" in out.stderr
