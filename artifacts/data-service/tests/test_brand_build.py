"""brand_build.py — a base-only d2c delivery gets our derived tables built before the swap.

The PilotStore tests run on a COPY of a real d2c brand folder ($MUNIM_TEST_GG_BRAND, else
C:/munim-brands-gg-metrics/t_pilot) and skip without one: a base-only delivery installed
into an empty brand folder equals a full local build_derived.py over the same base tables, and
so does an incremental install on top of an earlier delivery.

    python -m pytest tests/test_brand_build.py -q
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import duckdb
import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import brand_build  # noqa: E402
import brand_install  # noqa: E402

HOST = "https://bucket.fly.storage.tigris.dev"
GG = Path(os.environ.get("MUNIM_TEST_GG_BRAND") or "C:/munim-brands-gg-metrics/t_pilot")
needs_gg = pytest.mark.skipif(not (GG / "v3" / "sales_sku_day.parquet").exists(),
                              reason=f"no PilotStore brand folder at {GG} (set MUNIM_TEST_GG_BRAND)")
# Munim's customer_facts / product_facts sum floats in a nondeterministic order: two FULL runs
# differ in the last bit, so they are compared row by row to 6 dp.
FLOAT_ORDER = {"customer_facts.parquet", "product_facts.parquet"}


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _sha_file(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


@pytest.fixture(autouse=True)
def hosts(monkeypatch):
    monkeypatch.setenv("UPLOAD_SOURCE_HOSTS", "fly.storage.tigris.dev")


# -- capabilities -----------------------------------------------------------------------------
def _pending_caps() -> dict:
    """The shape d2c's capabilities.build(derived_by="munim") writes (d2c tests pin it)."""
    return {
        "flags": {"has_forecast": True, "has_sessions": True},
        "metrics": {
            "v4_trading_day.net_sales": {"status": "yes"},
            "v4_trading_day.forecast_net_sales": {"status": "yes"},
            "forecast_outlook.forecast_month_backtest_wape": {"status": "yes"},
            "customer_facts.repeat_90d": {"status": "no", "unblocker": "Needs customer ids on orders"},
            "fact_order_line.net_sales": {"status": "yes"},
        },
        "derived": {
            "by": "munim", "status": "pending", "forecast_flag_table": "forecast_store_day",
            "tables": ["agg_trading_day", "forecast_store_day", "forecast_month_backtest", "customer_facts"],
            "metrics": {
                "v4_trading_day.net_sales": {"sources": ["agg_trading_day"], "pre": [], "post": [],
                                             "forecast_gap": None, "ok": {"status": "yes"}, "empty_base": []},
                "v4_trading_day.forecast_net_sales": {"sources": ["agg_trading_day"], "pre": [], "post": [],
                                                      "forecast_gap": "Needs 14 days of orders",
                                                      "ok": {"status": "yes"}, "empty_base": []},
                "forecast_outlook.forecast_month_backtest_wape": {
                    "sources": ["forecast_month_backtest"], "pre": [], "post": [],
                    "forecast_gap": "Needs 14 days of orders", "ok": {"status": "yes"}, "empty_base": []},
                "customer_facts.repeat_90d": {"sources": ["customer_facts", "fact_customer_visit"],
                                              "pre": ["Needs customer ids on orders"], "post": [],
                                              "forecast_gap": None, "ok": {"status": "yes"},
                                              "empty_base": ["fact_customer_visit"]},
            },
        },
    }


def test_reconcile_keeps_what_was_built_and_downgrades_what_is_empty():
    caps = _pending_caps()
    full = {"agg_trading_day": 10, "forecast_store_day": 5, "forecast_month_backtest": 3, "customer_facts": 0}
    out, moved = brand_build.reconcile_capabilities(caps, full)
    assert out["flags"]["has_forecast"] is True and out["derived"]["status"] == "built"
    assert out["metrics"]["v4_trading_day.net_sales"] == {"status": "yes"}
    assert out["metrics"]["forecast_outlook.forecast_month_backtest_wape"] == {"status": "yes"}
    # a metric already "no" names the empty derived table first, as d2c's own build would
    assert out["metrics"]["customer_facts.repeat_90d"] == {
        "status": "no", "unblocker": "The export has no customer_facts, fact_customer_visit; Needs customer ids on orders",
        "reason": "data_missing", "reasons": ["data_missing"]}   # the reason code the gate acts on (6-Oct-2026)
    assert moved == ["customer_facts.repeat_90d"]
    assert out["metrics"]["fact_order_line.net_sales"] == {"status": "yes"}       # not derived: untouched
    assert out["derived"]["tables"]["customer_facts"] == 0

    young = {"agg_trading_day": 10, "forecast_store_day": 0, "forecast_month_backtest": 0}
    out, _ = brand_build.reconcile_capabilities(caps, young)
    assert out["flags"]["has_forecast"] is False
    assert out["metrics"]["v4_trading_day.forecast_net_sales"] == {"status": "no", "unblocker": "Needs 14 days of orders",
                                                                       "reason": "history_short", "reasons": ["history_short"]}
    assert out["metrics"]["forecast_outlook.forecast_month_backtest_wape"] == {
        "status": "no", "unblocker": "The export has no forecast_month_backtest; Needs 14 days of orders",
        "reason": "data_missing", "reasons": ["data_missing", "history_short"]}
    # a document that is not pending (a local d2c build, or one already reconciled) stays as it is
    assert brand_build.reconcile_capabilities(out, {}) == (out, [])
    assert brand_build.reconcile_capabilities({"metrics": {}}, {}) == ({"metrics": {}}, [])


# -- plan -------------------------------------------------------------------------------------
def test_plan_full_without_a_record_or_after_a_code_change_else_the_changed_tables(tmp_path):
    b = tmp_path / "t_acme"
    (b / "v3").mkdir(parents=True)
    base = {"v3/sales_sku_day.parquet": "1", "v3/dim_sku.parquet": "2", "v3/sales_line/sales_line_2026-10.parquet": "3"}
    p = brand_build.plan(b, base, ["sales_sku_day"], code="c1")
    assert p["full"] and p["why"] == "no record of a previous install"
    brand_build.record_install(b, "e1", {"code": "c1", "base": base})
    assert brand_build.plan(b, base, None, code="c1")["why"].startswith("the live folder has no")
    for t in brand_build.derived_tables():
        if t not in brand_build.dual_tables():
            (b / "v3" / f"{t}.parquet").write_bytes(b"x")
    assert brand_build.plan(b, base, None, code="c2") == {
        "full": True, "why": "Munim's derived code changed", "changed": None, "rebuild": [], "d2cChanged": None}
    now = {**base, "v3/sales_line/sales_line_2026-10.parquet": "9", "v3/live_sales_hourly.parquet": "4"}
    p = brand_build.plan(b, now, ["sales_line"], code="c1")
    assert not p["full"] and p["changed"] == ["live_sales_hourly", "sales_line"]
    assert p["rebuild"] == ["dim_sku"] and p["d2cChanged"] == ["sales_line"]
    assert set(brand_build.dual_tables()) == {"dim_sku", "dim_customer"}


def test_a_failed_build_leaves_the_folder_as_it_was(tmp_path):
    b = tmp_path / "t_acme"
    (b / "v3").mkdir(parents=True)
    (b / "v3" / "a.parquet").write_bytes(b"A")
    want = {"v3/a.parquet": b"A2", "capabilities.json": b"{}"}

    def boom(new_dir):
        raise RuntimeError("build_derived.py exited 1")

    with pytest.raises(RuntimeError):
        brand_install.install(b, [{"path": p, "sha256": sha(c), "url": f"{HOST}/o/{sha(c)}"} for p, c in want.items()],
                              fetch_fn=lambda url, dest: dest.write_bytes({sha(c): c for c in want.values()}[url.rsplit("/", 1)[1]]),
                              before_swap=boom)
    assert (b / "v3" / "a.parquet").read_bytes() == b"A" and not (b / "capabilities.json").exists()
    assert [p.name for p in tmp_path.iterdir()] == ["t_acme"]                       # no temp folder left


def test_one_build_per_brand_and_its_status(tmp_path):
    import threading

    gate = threading.Event()
    b = tmp_path / "t_acme"
    b.mkdir()
    s = brand_build.start(b, "t_acme", "e1", lambda st: gate.wait(5))
    assert s["status"] == "running"
    with pytest.raises(brand_build.Busy):
        brand_build.start(b, "t_acme", "e2", lambda st: None)
    gate.set()
    for _ in range(100):
        if brand_build.get(s["runId"])["status"] != "running":
            break
        time.sleep(0.05)
    got = brand_build.get(s["runId"])
    assert got["status"] == "ok" and got["finishedAt"] and got["seconds"] is not None
    # kept in the brand's builds.jsonl, readable after a restart
    brand_build._jobs.pop(s["runId"])
    assert brand_build.get(s["runId"], b)["status"] == "ok"
    failed = brand_build.start(b, "t_acme", "e3", lambda st: (_ for _ in ()).throw(ValueError("nope")))
    for _ in range(100):
        if brand_build.get(failed["runId"])["status"] != "running":
            break
        time.sleep(0.05)
    assert brand_build.get(failed["runId"])["error"] == "ValueError: nope"


# -- PilotStore: a base-only delivery equals a full local build ------------------------------------
def _base_files(v3: Path) -> dict[str, Path]:
    """The delivery d2c makes without Munim: every v3 file except our derived outputs and the manifest."""
    derived = set(brand_build.derived_tables()) - set(brand_build.dual_tables()) | {brand_build.VINTAGE}
    out = {}
    for p in sorted(v3.rglob("*")):
        rel = p.relative_to(v3).as_posix()
        if not p.is_file() or p.suffix != ".parquet" or rel.split("/")[0].removesuffix(".parquet") in derived:
            continue
        if any(part.startswith(".") for part in p.relative_to(v3).parts):
            continue
        out[f"v3/{rel}"] = p
    return out


def _delivery(src: dict[str, Path], brand_dir_src: Path) -> tuple[list[dict], dict[str, Path]]:
    files = dict(src)
    files["brand.json"] = brand_dir_src / "brand.json"
    files["capabilities.json"] = brand_dir_src / "capabilities.json"
    objects = {}
    listing = []
    for rel, p in files.items():
        h = _sha_file(p)
        objects[h] = p
        listing.append({"path": rel, "sha256": h, "url": f"{HOST}/objects/{h}"})
    return listing, objects


def _fetch(objects):
    def fetch(url, dest: Path):
        shutil.copyfile(objects[url.rsplit("/", 1)[1]], dest)
    return fetch


def _install(brand_dir: Path, src_v3: Path, src_dir: Path, *, d2c_changed=None) -> dict:
    listing, objects = _delivery(_base_files(src_v3), src_dir)
    status: dict = {}
    t0 = time.perf_counter()
    out = brand_install.install(brand_dir, listing, fetch_fn=_fetch(objects),
                                before_swap=lambda new: brand_build.prepare(brand_dir, new, d2c_changed=d2c_changed,
                                                                            status=status))
    brand_build.record_install(brand_dir, "e", out.pop("built"))
    status["seconds"] = round(time.perf_counter() - t0, 2)
    return status


def _reference(src_v3: Path, src_dir: Path, dest: Path) -> Path:
    """A full local build_derived.py over the same base tables."""
    v3 = dest / "v3"
    for rel, p in _base_files(src_v3).items():
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(p, target)
    shutil.copyfile(src_dir / "brand.json", dest / "brand.json")
    env = {**os.environ, "DATA_V3_DIR": str(v3), "PYTHONIOENCODING": "utf-8"}
    subprocess.run([sys.executable, "scripts/build_derived.py", "--dir", str(v3)], cwd=_SERVICE, env=env,
                   check=True, capture_output=True, text=True, encoding="utf-8", errors="replace")
    return v3


def _parquet(v3: Path) -> dict[str, Path]:
    return {p.relative_to(v3).as_posix(): p for p in v3.rglob("*.parquet")
            if not any(x.startswith(".") for x in p.relative_to(v3).parts)}


def assert_same(a: Path, b: Path) -> dict[str, str]:
    """Every table file in `a` equals `b`'s (vintages: `b`'s are a subset of `a`'s)."""
    fa, fb = _parquet(a), _parquet(b)
    extra_vintages = {r for r in fa if r.startswith(f"{brand_build.VINTAGE}/")} - set(fb)
    fa = {r: p for r, p in fa.items() if r not in extra_vintages}
    assert set(fa) == set(fb), sorted(set(fa) ^ set(fb))
    con = duckdb.connect()
    how = {}
    for rel in sorted(fa):
        if _sha_file(fa[rel]) == _sha_file(fb[rel]):
            how[rel] = "bytes"
            continue
        pa, pb = (str(x).replace("\\", "/") for x in (fa[rel], fb[rel]))
        cols = con.execute(f"DESCRIBE SELECT * FROM '{pa}'").fetchall()
        sel = ", ".join(f'round("{c[0]}", 6)' if c[1] in ("DOUBLE", "FLOAT") else f'"{c[0]}"' for c in cols)
        diff = con.execute(f"SELECT (SELECT count(*) FROM (SELECT {sel} FROM '{pa}' EXCEPT ALL SELECT {sel} FROM '{pb}')) + "
                           f"(SELECT count(*) FROM (SELECT {sel} FROM '{pb}' EXCEPT ALL SELECT {sel} FROM '{pa}'))").fetchone()[0]
        assert diff == 0, f"{rel}: {diff} rows differ"
        how[rel] = "rows"
    assert {r for r, v in how.items() if v == "rows"} <= FLOAT_ORDER, how
    return how


@pytest.fixture(scope="module")
def gg(tmp_path_factory):
    """A copy of the PilotStore folder (never the original) and a full local build of its base."""
    root = tmp_path_factory.mktemp("gg")
    src = root / "src" / "t_pilot"
    shutil.copytree(GG, src, ignore=shutil.ignore_patterns(".export"))
    ref = _reference(src / "v3", src, root / "ref" / "t_pilot")
    return {"root": root, "src": src, "ref": ref}


@needs_gg
def test_pilot_base_only_delivery_into_an_empty_brand_equals_a_full_local_build(gg):
    brand = gg["root"] / "first" / "t_pilot"
    brand.mkdir(parents=True)
    shutil.copyfile(gg["src"] / "brand.json", brand / "brand.json")
    status = _install(brand, gg["src"] / "v3", gg["src"])
    assert status["plan"]["full"] and status["plan"]["why"] == "no record of a previous install"
    assert status["derived"]["ran"] and status["derived"]["full"]
    assert_same(brand / "v3", gg["ref"])
    assert (brand / "v3" / "manifest.json").exists()
    print(f"\nPilotStore full build on install: {status['seconds']} s (derived step {status['derived']['seconds']} s)")

    # the same delivery again: no builder runs, every derived file stays byte for byte
    before = {r: _sha_file(p) for r, p in _parquet(brand / "v3").items()}
    again = _install(brand, gg["src"] / "v3", gg["src"])
    assert again["plan"]["changed"] == [] and not again["derived"]["ran"] and again["derived"]["builders"] == []
    assert {r: _sha_file(p) for r, p in _parquet(brand / "v3").items()} == before
    print(f"PilotStore re-install, nothing changed: {again['seconds']} s")


@needs_gg
def test_pilot_incremental_install_equals_a_full_local_build(gg, tmp_path):
    """An earlier delivery (the last day of sales missing), then the current one: only the
    builders that read sales_sku_day run, and the result equals a full build of the current base."""
    early = tmp_path / "early" / "t_pilot"
    shutil.copytree(gg["src"], early)
    f = early / "v3" / "sales_sku_day.parquet"
    p = str(f).replace("\\", "/")
    duckdb.connect().execute(f"COPY (SELECT * FROM '{p}' WHERE date < (SELECT max(date) FROM '{p}')) "
                             f"TO '{p}.tmp' (FORMAT parquet)")
    Path(f"{p}.tmp").replace(f)

    brand = tmp_path / "brand" / "t_pilot"
    brand.mkdir(parents=True)
    shutil.copyfile(gg["src"] / "brand.json", brand / "brand.json")
    _install(brand, early / "v3", early)
    inc = _install(brand, gg["src"] / "v3", gg["src"], d2c_changed=["sales_sku_day"])
    assert not inc["plan"]["full"] and inc["plan"]["changed"] == ["sales_sku_day"]
    assert inc["plan"]["d2cChanged"] == ["sales_sku_day"] and sorted(inc["plan"]["rebuild"]) == ["dim_customer", "dim_sku"]
    assert inc["derived"]["ran"] and "forecast_sku_day" in inc["derived"]["builders"]
    # a builder whose inputs came out the same is skipped (stock does not read sales)
    kept = inc["derived"]["report"].split("incremental:", 1)[1]
    assert "agg_inventory_day" in kept and "forecast_sku_day" not in kept
    assert_same(brand / "v3", gg["ref"])
    print(f"\nPilotStore incremental install (one new day): {inc['seconds']} s")


@needs_gg
def test_pilot_live_slice_only_runs_no_builder(gg, tmp_path):
    brand = tmp_path / "brand" / "t_pilot"
    brand.mkdir(parents=True)
    shutil.copyfile(gg["src"] / "brand.json", brand / "brand.json")
    _install(brand, gg["src"] / "v3", gg["src"])
    src = tmp_path / "src" / "t_pilot"
    shutil.copytree(gg["src"], src)
    p = str(src / "v3" / "native_sales_hourly.parquet").replace("\\", "/")
    duckdb.connect().execute(f"COPY (SELECT * FROM '{p}' LIMIT 3) TO '{str(src / 'v3' / 'live_sales_hourly.parquet').replace(chr(92), '/')}' (FORMAT parquet)")
    before = {r: _sha_file(x) for r, x in _parquet(brand / "v3").items()}
    live = _install(brand, src / "v3", src, d2c_changed=["live_sales_hourly"])
    assert live["plan"]["changed"] == ["live_sales_hourly"] and live["derived"]["builders"] == []
    after = {r: _sha_file(x) for r, x in _parquet(brand / "v3").items()}
    assert {r: s for r, s in after.items() if r != "live_sales_hourly.parquet"} == before
    manifest = json.loads((brand / "v3" / "manifest.json").read_text(encoding="utf-8"))
    assert "live_sales_hourly" in manifest["tables"]
    print(f"\nPilotStore live-slice install: {live['seconds']} s")


# -- the endpoints ----------------------------------------------------------------------------
def test_install_endpoint_builds_in_the_background_and_reports_it(tmp_path, monkeypatch):
    """POST /data/brand/install with `"derived": "munim"` answers 202 with a run id at once;
    GET /data/brand/build/{run_id} reports it and, once ok, the installed documents."""
    from fastapi.testclient import TestClient

    import brand as _brand
    import main

    b = tmp_path / "t_acme"
    (b / "v3").mkdir(parents=True)
    (b / "brand.json").write_text('{"brand_id": "t_acme", "display_name": "Acme"}')
    monkeypatch.setenv("MUNIM_BRAND_DIR", str(b))
    _brand.reset_cache()
    want = {"v3/a.parquet": b"A", "capabilities.json": b'{"metrics": {}}',
            "brand.json": b'{"brand_id": "t_acme", "display_name": "Acme"}'}
    store = {sha(c): c for c in want.values()}
    monkeypatch.setattr(brand_install, "fetch", lambda url, dest: dest.write_bytes(store[url.rsplit("/", 1)[1]]))
    seen = {}

    def fake_prepare(brand_dir, new_dir, *, d2c_changed, status):
        seen.update(changed=d2c_changed, files=sorted(p.name for p in (new_dir / "v3").iterdir()))
        status.update(stage="build", plan={"full": True})
        return {"base": {"v3/a.parquet": sha(b"A")}, "code": "c"}

    monkeypatch.setattr(brand_build, "prepare", fake_prepare)
    c = TestClient(main.app)
    body = {"brandId": "t_acme", "exportId": "e1", "derived": "munim", "changed": ["a"],
            "files": [{"path": p, "sha256": sha(x), "url": f"{HOST}/objects/{sha(x)}"} for p, x in want.items()]}
    try:
        r = c.post("/data/brand/install", json=body)
        assert r.status_code == 202 and r.json()["status"] == "running"
        run_id = r.json()["runId"]
        for _ in range(200):
            s = c.get(f"/data/brand/build/{run_id}", params={"docs": "true"}).json()
            if s["status"] != "running":
                break
            time.sleep(0.05)
        assert s["status"] == "ok", s.get("error")
        assert s["install"] == {"files": 3, "fetched": 2, "kept": 1} and s["reload"]["dataVersion"]
        assert s["capabilitiesDoc"] == {"metrics": {}} and s["brandDoc"]["brand_id"] == "t_acme"
        assert seen == {"changed": ["a"], "files": ["a.parquet"]}
        assert (b / "v3" / "a.parquet").read_bytes() == b"A"
        assert json.loads((b / ".munim" / "installed.json").read_text())["export_id"] == "e1"
        assert c.get("/data/brand/build/nope").status_code == 404
        assert c.post("/data/brand/install", json={**body, "brandId": "t_other"}).status_code == 400
    finally:
        _brand.reset_cache()


def test_install_endpoint_installs_notes_and_hands_them_to_the_api_server_only(tmp_path, monkeypatch):
    """A delivered semantic_overlay.json is installed with the build; its text is in the
    status only with docs=true (the api-server's own copy), never in builds.jsonl."""
    from fastapi.testclient import TestClient

    import brand as _brand
    import main

    b = tmp_path / "t_acme"
    (b / "v3").mkdir(parents=True)
    (b / "brand.json").write_text('{"brand_id": "t_acme", "display_name": "Acme"}')
    monkeypatch.setenv("MUNIM_BRAND_DIR", str(b))
    _brand.reset_cache()
    overlay = b'{"version": 1, "gotchas": ["GoKwik is a checkout app"]}'
    want = {"v3/a.parquet": b"A", "semantic_overlay.json": overlay}
    store = {sha(c): c for c in want.values()}
    monkeypatch.setattr(brand_install, "fetch", lambda url, dest: dest.write_bytes(store[url.rsplit("/", 1)[1]]))
    monkeypatch.setattr(brand_build, "prepare", lambda brand_dir, new_dir, *, d2c_changed, status:
                        {"base": {"v3/a.parquet": sha(b"A")}, "code": "c"})
    c = TestClient(main.app)
    body = {"brandId": "t_acme", "exportId": "e1", "derived": "munim", "changed": ["a"],
            "files": [{"path": p, "sha256": sha(x), "url": f"{HOST}/objects/{sha(x)}"} for p, x in want.items()]}
    try:
        run_id = c.post("/data/brand/install", json=body).json()["runId"]
        for _ in range(200):
            s = c.get(f"/data/brand/build/{run_id}").json()
            if s["status"] != "running":
                break
            time.sleep(0.05)
        assert s["status"] == "ok", s.get("error")
        assert "notesDocs" not in s and "notesDocs" not in s["install"]
        assert s["install"]["notes"]["semantic_overlay.json"]["status"] == "installed"
        docs = c.get(f"/data/brand/build/{run_id}", params={"docs": "true"}).json()
        assert docs["notesDocs"] == {"semantic_overlay.json": overlay.decode()}
        assert (b / "semantic_overlay.json").read_bytes() == overlay
        assert "notesDocs" not in (b / ".munim" / "builds.jsonl").read_text()
    finally:
        _brand.reset_cache()


def test_build_derived_imports_when_the_service_sits_at_the_filesystem_root():
    """Prod runs the data service at /app: the repo default for DATA_V3_DIR (two levels up)
    does not exist there, and computing it eagerly raised IndexError: 1 at import, failing every
    brand build at the fetch stage (PilotStore, 4-5 Oct 2026)."""
    from pathlib import PurePosixPath

    import derived_forecast

    assert derived_forecast.repo_v3_default(PurePosixPath("/app")).as_posix() == "/app/data/v3"
    assert derived_forecast.repo_v3_default(PurePosixPath("/repo/artifacts/data-service")).as_posix() == "/repo/data/v3"
    # and the real module imports (the builders table is what brand_build reads first)
    assert brand_build.derived_tables()

