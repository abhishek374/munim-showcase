"""Reviewed preset questions (models/munim/presets.py): only eval-judged EXACT entries reach
brand.json's `reviewed_questions`; a tenant with no list gets no field (Munim then keeps its
current behaviour); the versioned list itself is valid."""
import json

from models.munim import export, presets


def _entry(**over):
    e = {"question": "How many orders did we get in the last 7 days?", "surfaces": ["landing", "whatsapp"],
         "eval": {"run": "2026-10-05-batch3", "id": "a03", "verdict": "exact", "score": 5},
         "reviewed_by": "test", "reviewed_at": "2026-10-05"}
    e.update(over)
    return e


def test_only_exact_and_well_formed_entries_are_kept(tmp_path):
    f = tmp_path / "presets.reviewed.json"
    f.write_text(json.dumps({"t_x": [
        _entry(),
        _entry(question="Reworded", eval={"run": "r", "id": "s3", "verdict": "exact-as-original; rewording pending re-test"}),
        _entry(question="Partial one", eval={"run": "r", "id": "s2", "verdict": "partial"}),
        _entry(question="Wrong one", eval={"run": "r", "id": "s1", "verdict": "WRONG"}),
        _entry(question="Inexact", eval={"run": "r", "id": "x", "verdict": "inexact"}),
        _entry(question="No run", eval={"verdict": "exact"}),
        _entry(question="Bad surface", surfaces=["tile"]),
        _entry(question="Unreviewed", reviewed_by=""),
    ]}), encoding="utf-8")
    got = presets.reviewed_questions("t_x", f)
    assert [e["question"] for e in got] == ["How many orders did we get in the last 7 days?", "Reworded"]
    assert presets.reviewed_questions("t_other", f) is None
    assert presets.reviewed_questions("t_x", tmp_path / "missing.json") is None


def test_the_versioned_list_is_valid_and_pilotstore_has_only_exact_questions():
    doc = json.loads(presets.REVIEWED_FILE.read_text(encoding="utf-8"))
    for tenant, entries in doc.items():
        for e in entries:
            assert presets.problem(e) is None, (tenant, e.get("question"), presets.problem(e))
    gg = presets.reviewed_questions("t_pilot")
    assert 6 <= len(gg) <= 8
    qs = [e["question"] for e in gg]
    assert "Do customers who came from Instagram come back more than the ones from Google?" in qs
    # no stale month names or codes in a landing card
    for q in qs:
        assert not any(w in q for w in ("September", "August", "October", "DIY100", "DIY block")), q
    # a reworded question says it is not re-tested yet
    for e in gg:
        if e.get("original"):
            assert "pending re-test" in e["eval"]["verdict"], e["question"]


def test_brand_doc_writes_reviewed_questions_only_for_a_tenant_with_a_list(monkeypatch, tmp_path):
    m = {"accounts": {"shopify": {"accountRef": "x.myshopify.com", "currency": "INR", "timezone": "Asia/Kolkata"}}}
    doc = export.brand_doc("t_pilot", m, {"display_name": "PilotStore"})
    assert doc["reviewed_questions"] == presets.reviewed_questions("t_pilot")
    assert all(presets.problem(e) is None for e in doc["reviewed_questions"])
    assert "reviewed_questions" not in export.brand_doc("t_demo", m, {})      # the demo tenant: unchanged


def test_the_exporter_writes_the_field_into_brand_json(monkeypatch, tmp_path):
    """brand.json as the exporter writes it (the `unchanged` path writes it the same way)."""
    f = tmp_path / "presets.reviewed.json"
    f.write_text(json.dumps({"t_demo": [_entry()]}), encoding="utf-8")
    monkeypatch.setattr(presets, "REVIEWED_FILE", f)
    out = tmp_path / "brand.json"
    export._json(out, export.brand_doc("t_demo", {}, {}))
    brand = json.loads(out.read_text(encoding="utf-8"))
    assert [e["question"] for e in brand["reviewed_questions"]] == ["How many orders did we get in the last 7 days?"]
