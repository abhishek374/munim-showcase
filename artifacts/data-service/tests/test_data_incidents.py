"""data_incidents.py + GET /data/incidents: a brand reads only its own data_incidents.json.

Two brand folders in one process (multi-brand, X-Munim-Brand): each answers with its own
incidents; a file naming another brand is ignored whole; the demo and a brand without the
file have none; a dismissed row never leaves the data service. Runs in a fresh process (the
env names the folders), like test_multi_brand.py.
"""

import json
import sys
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_multi_brand import _run, _setup  # noqa: E402


def _incident(**kw):
    row = {"id": "sessions_hourly:partial:sessions:2026-09-30", "source": "shopify", "table": "sessions_hourly",
           "metric": "sessions", "kind": "partial", "date_from": "2026-09-30", "date_to": "2026-10-01",
           "grain": "hour", "status": "suspected", "origin": "detector", "cause": None, "resolved_at": None,
           "munim_tables": ["fact_web_event", "native_session_funnel_hourly"],
           "magnitude": {"observed": 6, "expected": 24, "pct": -75.0, "missing_units": 18, "unit": "hours",
                         "day": "2026-09-30"}}
    return {**row, **kw}


def _write(folder: Path, brand_id: str, rows: list[dict]) -> None:
    (folder / "data_incidents.json").write_text(json.dumps(
        {"version": 1, "brand_id": brand_id, "generated_at": "2026-10-05T06:00:00Z", "incidents": rows}),
        encoding="utf-8")


_PROBE = r"""
import json, sys
sys.path.insert(0, %(service)r)
from fastapi.testclient import TestClient
import main
c = TestClient(main.app, headers={"x-munim-internal-token": "s3cret"})
out = {}
for b in ["t_a", "t_b", "demo", "t_a"]:
    r = c.get("/data/incidents", headers={"x-munim-brand": b})
    out.setdefault(b, []).append([r.status_code, r.json()])
print(json.dumps(out))
"""


def test_each_brand_reads_only_its_own_incidents(tmp_path):
    env = _setup(tmp_path)
    root = Path(env["MUNIM_BRANDS_ROOT"])
    _write(root / "t_a", "t_a", [_incident(), _incident(id="x", kind="spike", status="dismissed"),
                                 {"kind": "nonsense"}])
    # t_b's folder holds a file that names t_a (a copied file): never served as t_b's
    _write(root / "t_b", "t_a", [_incident(id="leak")])
    r = _run(_PROBE, {**env, "MUNIM_INTERNAL_TOKEN": "s3cret"})
    [[status, a1], [_, a2]] = r["t_a"]
    assert status == 200 and a1 == a2
    assert a1["brandId"] == "t_a"
    assert [i["id"] for i in a1["incidents"]] == ["sessions_hourly:partial:sessions:2026-09-30"]
    assert a1["incidents"][0]["magnitude"]["observed"] == 6
    assert r["t_b"] == [[200, {"brandId": "t_b", "incidents": []}]]
    assert r["demo"] == [[200, {"brandId": "demo", "incidents": []}]]


# -- delivered through notes.json, installed by brand_install --------------------------------------
import brand_install  # noqa: E402
from test_brand_install import brand_dir, run  # noqa: E402,F401


def _doc(brand_id: str, rows: list[dict]) -> bytes:
    return json.dumps({"version": 1, "brand_id": brand_id, "incidents": rows}).encode()


def test_install_takes_the_delivered_incidents_and_falls_back_to_the_folder_file(brand_dir):  # noqa: F811
    # a folder delivery's file is there; a delivery without the file leaves it (the fallback)
    (brand_dir / "data_incidents.json").write_bytes(_doc("t_acme", [_incident(id="folder")]))
    run(brand_dir, {"v3/a.parquet": b"A"})
    assert json.loads((brand_dir / "data_incidents.json").read_text())["incidents"][0]["id"] == "folder"
    # delivered: replaces it, no backup
    out = run(brand_dir, {"v3/a.parquet": b"A", "data_incidents.json": _doc("t_acme", [_incident()])})
    assert out["notes"]["data_incidents.json"] == {"status": "installed"}
    assert json.loads((brand_dir / "data_incidents.json").read_text())["incidents"][0]["id"].startswith("sessions_hourly")
    assert not (brand_dir / ".munim" / "overlay-backups").exists()
    assert "data_incidents.json" not in out.get("notesDocs", {})
    # another brand's file, or a broken one: refused, ours kept, the data still installs
    for bad in (_doc("t_other", []), b"[]"):
        out = run(brand_dir, {"v3/a.parquet": b"A", "data_incidents.json": bad})
        assert out["notes"]["data_incidents.json"]["status"] == "refused"
        assert json.loads((brand_dir / "data_incidents.json").read_text())["brand_id"] == "t_acme"
