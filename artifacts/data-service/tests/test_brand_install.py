"""brand_install.py — a d2c refresh delivered through object storage.

Only the exporter's entries are written (v3/, brand.json, capabilities.json) and the
brand's semantic notes when delivered (semantic_overlay.json, business_context.md); an
unchanged file is kept (linked), a changed one fetched and checked against its
sha256; v3/ is swapped in one rename, and a failure leaves the folder as it was.

    python -m pytest tests/test_brand_install.py -q
"""
import hashlib
import json
import sys
from pathlib import Path

import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import brand_install  # noqa: E402

HOST = "https://bucket.fly.storage.tigris.dev"


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


@pytest.fixture
def brand_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_SOURCE_HOSTS", "fly.storage.tigris.dev")
    b = tmp_path / "t_acme"
    (b / "v3").mkdir(parents=True)
    (b / "v3" / "a.parquet").write_bytes(b"A")
    (b / "v3" / "gone.parquet").write_bytes(b"G")
    (b / "brand.json").write_text('{"brand_id": "t_acme"}')
    (b / "semantic_overlay.json").write_text("{}")
    return b


def remote(store: dict):
    def fetch(url, dest: Path):
        dest.write_bytes(store[url.rsplit("/", 1)[1]])
    return fetch


def files(contents: dict) -> list:
    return [{"path": p, "sha256": sha(c), "url": f"{HOST}/objects/{sha(c)}"} for p, c in contents.items()]


def test_installs_changed_files_keeps_unchanged_and_drops_stale(brand_dir):
    want = {"v3/a.parquet": b"A", "v3/sales_line/sales_line_2026-10.parquet": b"S",
            "v3/manifest.json": b"{}", "brand.json": b'{"brand_id": "t_acme"}', "capabilities.json": b'{"f": 1}'}
    out = brand_install.install(brand_dir, files(want), fetch_fn=remote({sha(c): c for c in want.values()}))
    assert out == {"files": 5, "fetched": 3, "kept": 2}
    got = {p.relative_to(brand_dir).as_posix() for p in brand_dir.rglob("*") if p.is_file()}
    assert got == set(want) | {"semantic_overlay.json"}          # gone.parquet removed; overlay untouched
    assert (brand_dir / "capabilities.json").read_bytes() == b'{"f": 1}'


def test_a_bad_download_leaves_the_folder_as_it_was(brand_dir):
    want = {"v3/a.parquet": b"A2"}
    with pytest.raises(brand_install.InstallError):
        brand_install.install(brand_dir, files(want), fetch_fn=remote({sha(b"A2"): b"tampered"}))
    assert (brand_dir / "v3" / "a.parquet").read_bytes() == b"A"
    assert (brand_dir / "v3" / "gone.parquet").exists()
    assert not any(p.name.startswith(".t_acme.install") for p in brand_dir.parent.iterdir())


@pytest.mark.parametrize("path", ["../x.parquet", "v3/../../x.parquet", "semantic_overlay.draft.json",
                                  "business_context.draft.md", "v3/a/b/c.parquet", "uploads/targets.csv",
                                  "owner_profile.json"])
def test_refuses_anything_but_the_exporters_entries(brand_dir, path):
    with pytest.raises(brand_install.InstallError):
        brand_install.install(brand_dir, [{"path": path, "sha256": sha(b"x"), "url": f"{HOST}/o"}],
                              fetch_fn=remote({}))


def test_refuses_a_host_nobody_named(brand_dir):
    with pytest.raises(brand_install.InstallError):
        brand_install.install(brand_dir, [{"path": "v3/a.parquet", "sha256": sha(b"A"), "url": "https://evil.example/o"}],
                              fetch_fn=remote({}))


# -- semantic notes (7-Oct-2026) ------------------------------------------------------------------
OVERLAY = {"version": 1, "gotchas": ["GoKwik is a checkout app on the online store"], "sample_questions": ["Sales?"],
           "column_values": {"dim_sku.category": ["Toys"]}}


def notes_delivery(overlay: bytes | None = None, context: bytes | None = None) -> dict:
    want = {"v3/a.parquet": b"A"}
    if overlay is not None:
        want["semantic_overlay.json"] = overlay
    if context is not None:
        want["business_context.md"] = context
    return want


def run(brand_dir, want, **kw):
    return brand_install.install(brand_dir, files(want), fetch_fn=remote({sha(c): c for c in want.values()}), **kw)


def backups(brand_dir):
    d = brand_dir / ".munim" / "overlay-backups"
    return sorted(p.name for p in d.iterdir()) if d.exists() else []


def test_installs_the_delivered_notes_backs_up_ours_and_hands_their_text_back(brand_dir):
    ov = json.dumps(OVERLAY).encode()
    out = run(brand_dir, notes_delivery(ov, b"Status: REVIEWED\n# PilotStore\n"))
    assert json.loads((brand_dir / "semantic_overlay.json").read_text()) == OVERLAY
    assert (brand_dir / "business_context.md").read_bytes() == b"Status: REVIEWED\n# PilotStore\n"
    # ours ("{}", a manual copy with no record of a delivery) was kept before being replaced
    assert out["notes"]["semantic_overlay.json"]["status"] == "installed"
    assert out["notes"]["semantic_overlay.json"]["backup"].startswith(".munim/overlay-backups/")
    assert [b for b in backups(brand_dir) if b.endswith(".json")] and \
        (brand_dir / out["notes"]["semantic_overlay.json"]["backup"]).read_text() == "{}"
    assert "backup" not in out["notes"]["business_context.md"]          # there was none to keep
    assert set(out["notesDocs"]) == {"semantic_overlay.json", "business_context.md"}
    record = json.loads((brand_dir / ".munim" / "notes.json").read_text())
    assert record["semantic_overlay.json"] == sha(ov)
    # the same delivery again: unchanged, no new backup
    out2 = run(brand_dir, notes_delivery(ov, b"Status: REVIEWED\n# PilotStore\n"))
    assert out2["notes"]["semantic_overlay.json"]["status"] == "unchanged"
    assert len(backups(brand_dir)) == 1
    # a new delivery over an untouched (last delivered) overlay: replaced without a backup
    ov2 = json.dumps({**OVERLAY, "gotchas": ["new"]}).encode()
    out3 = run(brand_dir, notes_delivery(ov2))
    assert out3["notes"]["semantic_overlay.json"] == {"status": "installed"} and len(backups(brand_dir)) == 1
    # a hand edit here after that delivery: kept as a backup, then replaced
    (brand_dir / "semantic_overlay.json").write_text('{"version": 1, "gotchas": ["hand edit"]}')
    out4 = run(brand_dir, notes_delivery(ov))
    assert "hand edit" in (brand_dir / out4["notes"]["semantic_overlay.json"]["backup"]).read_text()
    assert json.loads((brand_dir / "semantic_overlay.json").read_text()) == OVERLAY


def test_a_delivery_without_notes_leaves_ours_alone(brand_dir):
    (brand_dir / "business_context.md").write_text("ours")
    out = run(brand_dir, notes_delivery())
    assert (brand_dir / "semantic_overlay.json").read_text() == "{}"
    assert (brand_dir / "business_context.md").read_text() == "ours"
    assert "notes" not in out and backups(brand_dir) == []


@pytest.mark.parametrize("overlay", [b"{not json", b"[1, 2]", b'{"gotchas": "one string"}',
                                     b'{"column_values": {"t.c": [1, 2]}}', b"\xff\xfe"])
def test_a_malformed_overlay_is_refused_ours_kept_and_the_data_still_installs(brand_dir, overlay):
    out = brand_install.install(brand_dir, files({"v3/a.parquet": b"A2", "semantic_overlay.json": overlay}),
                                fetch_fn=remote({sha(b"A2"): b"A2", sha(overlay): overlay}))
    assert out["notes"]["semantic_overlay.json"]["status"] == "refused"
    assert (brand_dir / "semantic_overlay.json").read_text() == "{}"
    assert (brand_dir / "v3" / "a.parquet").read_bytes() == b"A2"
    assert "notesDocs" not in out


def test_an_oversized_or_empty_note_is_refused(brand_dir, monkeypatch):
    monkeypatch.setitem(brand_install.NOTE_MAX_BYTES, "semantic_overlay.json", 16)
    (brand_dir / "business_context.md").write_text("ours")
    out = run(brand_dir, notes_delivery(json.dumps(OVERLAY).encode(), b"  \n"))
    assert out["notes"]["semantic_overlay.json"]["reason"].endswith("cap")
    assert out["notes"]["business_context.md"] == {"status": "refused", "reason": "empty"}
    assert (brand_dir / "semantic_overlay.json").read_text() == "{}"
    assert (brand_dir / "business_context.md").read_text() == "ours"


def test_keeps_a_mapping_approved_here_when_the_delivery_lacks_it(brand_dir):
    mapping = {"dim_sku.category_std": {"by": "category", "map": {"Stationary": "Stationery"}}}
    (brand_dir / "semantic_overlay.json").write_text(json.dumps({"version": 1, "dimension_mappings": mapping}))
    out = run(brand_dir, notes_delivery(json.dumps(OVERLAY).encode()))
    got = json.loads((brand_dir / "semantic_overlay.json").read_text())
    assert got["dimension_mappings"] == mapping and got["gotchas"] == OVERLAY["gotchas"]
    assert out["notes"]["semantic_overlay.json"]["kept"] == ["dimension_mappings"]


def test_the_derived_build_sees_the_overlay_beside_v3(brand_dir):
    seen = {}

    def before_swap(new_dir):
        seen["delivered"] = (new_dir / "semantic_overlay.json").read_text()
        return {"code": "x"}

    run(brand_dir, notes_delivery(json.dumps(OVERLAY).encode()), before_swap=before_swap)
    assert json.loads(seen["delivered"]) == OVERLAY
    (brand_dir / "semantic_overlay.json").write_text('{"version": 1}')
    run(brand_dir, {"v3/a.parquet": b"A3"}, before_swap=before_swap)   # none delivered: ours is used
    assert seen["delivered"] == '{"version": 1}'
    assert (brand_dir / "semantic_overlay.json").read_text() == '{"version": 1}'


def test_a_failed_build_swaps_no_note(brand_dir):
    def before_swap(new_dir):
        raise RuntimeError("build failed")

    with pytest.raises(RuntimeError):
        run(brand_dir, notes_delivery(json.dumps(OVERLAY).encode()), before_swap=before_swap)
    assert (brand_dir / "semantic_overlay.json").read_text() == "{}"
