"""The scored check of a drafted brand folder (munim_context.evaluate): it passes a good draft
and catches each failure it exists for. Pages and the judge are stubbed."""
import json

import pytest

from munim_context import builder, evaluate, llm as llm_mod
from tests.test_business_context import STOREFRONT, TODAY, StubLLM, demo  # noqa: F401  (module fixture)


def _draft(out, demo, llm=None):  # noqa: F811
    builder.build(tenant_id="t_demo", out=out, facts=demo["facts"], storefront=STOREFRONT, brand={"name": "Demo"},
                  llm=llm if llm is not None else StubLLM(), today=TODAY, printer=lambda *_: None)
    return out


PAGES = {"https://www.myntra.com/demo-brand": "Demo Brand on Myntra and Amazon India: sarees, kurtas",
         "https://demo-brand.in/": "A label from Jaipur selling handloom sarees and festive wear online"}


def test_a_good_draft_scores_clean(data_dir, demo):  # noqa: F811
    a = _draft(data_dir / "a", demo)
    b = _draft(data_dir / "b", demo)
    res = evaluate.evaluate(a, fetch=lambda u: PAGES.get(u, ""), judge=evaluate.overlap_judge, second=b)
    s = res["scores"]
    assert str(s["sections"]) == "9/9" and s["tags"].passed == s["tags"].total
    assert str(s["web"]) == "2/2"                                       # storefront and the cited Myntra claim
    assert s["pii"].passed == s["pii"].total == 4
    assert str(s["prefill"]) == "10/10" and str(s["no_guess"]) == "4/4"
    assert str(s["stability"]) == "8/8" and all(v == 1.0 for v in res["jaccard"].values())
    assert s["data"].failures == [f"4,321 not in facts: {line}" for line in [
        l for l in (a / "business_context.md").read_text(encoding="utf-8").splitlines() if "4,321" in l and l.startswith("- ")]]
    assert "| sections | 9/9 |" in evaluate.report("a", res, "overlap")


def test_failures_are_caught(data_dir, demo):  # noqa: F811
    out = _draft(data_dir / "a", demo)
    md = (out / "business_context.md").read_text(encoding="utf-8")
    md = md.replace("## Pricing", "## Prices").replace("women [inferred]", "women") + "\nContact priya@shop.in\n"
    (out / "business_context.md").write_text(md, encoding="utf-8")
    pf = json.loads((out / "profile_prefill.json").read_text(encoding="utf-8"))
    pf["questions"]["team_size"].update(suggested="about 12 people", source="[inferred]")
    del pf["questions"]["anything_else"]
    (out / "profile_prefill.json").write_text(json.dumps(pf), encoding="utf-8")
    other = _draft(data_dir / "b", demo, StubLLM(text=StubLLM().text.replace("handloom sarees", "pottery and ceramics")
                                                 .replace("Sarees lead", "Mugs lead").replace("prepaid, the rest COD", "paid by card")))
    res = evaluate.evaluate(out, fetch=lambda u: "", judge=evaluate.overlap_judge, second=other)
    s = res["scores"]
    assert any("missing section: Pricing" in f for f in s["sections"].failures)
    assert s["tags"].failures                                           # the line whose tag was removed
    assert s["web"].passed == 0 and "unreachable" in s["web"].failures[0]
    assert any("email" in f for f in s["pii"].failures)
    assert any(f.startswith("anything_else") for f in s["prefill"].failures)
    assert any(f.startswith("team_size guessed") for f in s["no_guess"].failures)
    assert s["stability"].passed < s["stability"].total               # different research, different sections


def test_overlap_judge():
    assert evaluate.overlap_judge("Sells handloom sarees from Jaipur", "Handloom sarees woven in Jaipur") == "SUPPORTED"
    assert evaluate.overlap_judge("Has 40 stores across Mumbai", "Handloom sarees woven in Jaipur") == "UNSUPPORTED"
    assert llm_mod.JUDGE_MODEL.startswith("gemini-")
    pytest.importorskip("httpx")
