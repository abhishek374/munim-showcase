"""Business context builder (munim_context): aggregates-only prompt, sections and source tags,
REVIEWED files kept, owner answers merged, profile_prefill shape, one paid run per brand.
The LLM and the web are stubbed; no test spends money or touches the network."""
import json
import re
from datetime import datetime, timezone

import duckdb
import pytest

import sync
import tenancy
from connectors.base import Creds
from connectors.shopify.fixture import FIXTURE_SHOP, FIXTURE_TOKEN
from munim_context import builder, facts as facts_mod, llm as llm_mod, privacy
from munim_context.web import Page, Storefront, fetch_storefront
from tenancy import canonical_path, sql_path

NOW = datetime(2026, 9, 21, 6, 0, tzinfo=timezone.utc)
TODAY = "2026-10-02"
EMAIL = re.compile(r"[\w.+-]+@[\w-]+\.[\w.]+")


@pytest.fixture(scope="module")
def demo(tmp_path_factory):
    """The fixture store synced once; facts gathered from its canonical tables."""
    d = tmp_path_factory.mktemp("data")
    old, tenancy.DATA_DIR = tenancy.DATA_DIR, d
    try:
        creds = Creds(account_ref=FIXTURE_SHOP, secret=FIXTURE_TOKEN)
        for s in ("orders", "products", "customers"):
            sync.run_pull("t_demo", "shopify", s, creds, None, now=NOW)
        f = facts_mod.gather("t_demo")
        ids = {r[0] for r in duckdb.sql(
            f"SELECT DISTINCT customer_id FROM read_parquet('{sql_path(canonical_path('t_demo', 'orders'))}', hive_partitioning=false) "
            "WHERE customer_id IS NOT NULL").fetchall()}
    finally:
        tenancy.DATA_DIR = old
    return {"facts": f, "customer_ids": ids}


STOREFRONT = Storefront(
    base_url="https://demo-brand.in",
    meta={"name": "Demo Brand", "description": "Handloom sarees and festive wear from Jaipur"},
    pages=[Page("https://demo-brand.in/", privacy.scrub(
        "Handloom sarees. Write to hello@demo-brand.in or call +91 98765 43210. Token shpat_abc123"))],
)

CANNED = """<business_context>
## Who they are
- A Jaipur label selling handloom sarees and festive wear online. [web: https://demo-brand.in/]
## What they sell
- Sarees lead net sales at about 26.2%, then lehengas at about 20.8%. [data]
- Mostly ethnic wear for women
## Channels
- Also sells on Myntra and Amazon India. [web]
- Featured in a national newspaper gift guide. [web]
## Customers
- About 70.8% of orders are prepaid, the rest COD. [data]
## Pricing
- A unit typically sells for about 1,101; the store claims 4,321 happy customers. [data]
## Seasonality and occasions
- Peaks around Raksha Bandhan and Independence Day in mid-August. [data]
- Diwali and the wedding season are likely the biggest months. [inferred]
## What the owner likely cares about
- How much COD comes back as RTO. [inferred]
## Data caveats
- No product costs, so no margin. [data]
</business_context>
<semantic_overlay>
{"gotchas": ["'Festive' in a product title marks the festival range"],
 "sample_questions": ["Q1?", "Q2?", "Q3?", "Q4?", "Q5?", "Q6?", "Q7?", "Q8?", "Q9?"]}
</semantic_overlay>
<profile_prefill>
{"team_size": {"suggested": "about 12 people", "nudge": "Count everyone, including you.", "source": "[inferred]"},
 "product_strategy": {"suggested": "Pushing festive lehengas ahead of Diwali.", "nudge": "Which ranges lead this season?", "source": "[web: https://demo-brand.in/]"},
 "bogus_id": {"suggested": "x", "nudge": "y", "source": "[data]"}}
</profile_prefill>"""


class StubLLM:
    def __init__(self, text=CANNED):
        self.text, self.calls = text, []

    def __call__(self, system, user, *, web):
        self.calls.append((system, user, web))
        u = llm_mod.Usage(model="gemini-3.1-pro-preview", input_tokens=20000, tool_prompt_tokens=5000,
                          output_tokens=5000, thinking_tokens=5000, search_queries=5, calls=1)
        cites = [llm_mod.Citation("Also sells on Myntra and Amazon India.", ["https://www.myntra.com/demo-brand"])]
        return llm_mod.LLMResult(text=self.text, usage=u, stop_reason="STOP", sources=["https://www.myntra.com/demo-brand"],
                                 citations=cites, queries=["demo brand jaipur"])


def _build(out, demo, llm, **kw):
    return builder.build(tenant_id="t_demo", out=out, facts=demo["facts"], storefront=STOREFRONT,
                         brand={"name": "Demo Brand"}, llm=llm, today=TODAY, printer=lambda *_: None, **kw)


def test_prompt_is_aggregates_only(data_dir, demo):
    llm = StubLLM()
    _build(data_dir / "brand", demo, llm)
    system, user, web = llm.calls[0]
    prompt = system + user
    assert web is True
    assert not EMAIL.search(prompt)                                   # no emails
    assert "98765" not in prompt and "[phone]" in prompt              # storefront phone scrubbed
    assert FIXTURE_TOKEN not in prompt and "shpat_" not in prompt     # no credentials
    assert not privacy.findings(prompt)
    ids = [i for i in demo["customer_ids"] if len(i) >= 6]
    assert ids and not any(i in prompt for i in ids)                  # no customer ids
    assert "customer_id" not in json.dumps(demo["facts"]).replace("orders_with_customer_id_pct", "")
    assert "Saree" in prompt and "net_sales_share_pct" in prompt     # but the aggregates are there


def test_personal_data_in_the_prompt_blocks_the_call(data_dir, demo):
    llm = StubLLM()
    poisoned = json.loads(json.dumps(demo["facts"]))
    poisoned["top_products"][0]["title"] = "Gift for priya.sharma@gmail.com"
    with pytest.raises(privacy.PrivacyError):
        builder.build(tenant_id="t_demo", out=data_dir / "b", facts=poisoned, storefront=STOREFRONT,
                      brand={"name": "Demo"}, llm=llm, today=TODAY, printer=lambda *_: None)
    assert llm.calls == []                                            # nothing was sent


def test_money_totals_stay_out_of_the_prompt(data_dir, demo):
    big = json.loads(json.dumps(demo["facts"]))
    big["window"]["net_sales"] = 9876543210                           # a big brand's 90 days, phone-shaped
    for m in big["monthly"]:
        m["net_sales"] = 7123456789
    llm = StubLLM()
    builder.build(tenant_id="t_demo", out=data_dir / "b", facts=big, storefront=STOREFRONT,
                  brand={"name": "Demo"}, llm=llm, today=TODAY, printer=lambda *_: None)
    user = llm.calls[0][1]
    assert "9876543210" not in user and "7123456789" not in user and "net_sales_per_day_index" in user


def test_context_has_sections_and_source_tags(data_dir, demo):
    out = data_dir / "brand"
    res = _build(out, demo, StubLLM())
    md = (out / "business_context.md").read_text(encoding="utf-8")
    assert md.splitlines()[0] == f"Status: DRAFT, needs review (generated {TODAY})"
    heads = re.findall(r"^## (.+)$", md, re.M)
    assert heads == builder.SECTIONS                                  # all eight, in order
    body = md.split("## Who they are", 1)[1]
    bullets = [line for line in body.splitlines() if line.startswith("- ")]
    assert bullets and all(builder.TAG.search(line) for line in bullets)
    assert "- Mostly ethnic wear for women [inferred]" in md          # untagged line tagged, not dropped
    assert "4,321" in md and "Review notes:" in md and "4,321." in md  # unverified [data] number flagged
    assert "1,101" not in md.split("Review notes:")[1].split("\n")[0]  # a real fact is not flagged
    assert "- Also sells on Myntra and Amazon India. [web: https://www.myntra.com/demo-brand]" in md  # grounding citation
    assert "- Featured in a national newspaper gift guide. [inferred]" in md  # uncited web claim downgraded
    assert "1 web claim(s) had no Google citation" in md
    assert "Store data: Shopify orders 2026-05-25 to 2026-09-20" in md
    assert res.cost_usd == pytest.approx(0.24)                        # 25k in, 10k out+thinking, 5 searches, 3.1 pro


def test_overlay_and_prefill_follow_the_contract(data_dir, demo):
    out = data_dir / "brand"
    _build(out, demo, StubLLM())
    ov = json.loads((out / "semantic_overlay.json").read_text(encoding="utf-8"))
    assert set(ov) == {"version", "gotchas", "sample_questions", "metric_overrides", "column_values"}
    assert 8 <= len(ov["sample_questions"]) <= 10
    assert any("product_type" in g for g in ov["gotchas"]) and any("'web' is the only store" in g for g in ov["gotchas"])
    assert "'Festive' in a product title marks the festival range" in ov["gotchas"]
    assert "Saree" in ov["column_values"]["dim_sku.category"]

    pf = json.loads((out / "profile_prefill.json").read_text(encoding="utf-8"))
    assert set(pf) == {"version", "generated_at", "questions"} and pf["version"] == 1
    assert set(pf["questions"]) == set(builder.QUESTIONS)            # exactly the ten ids, no bogus one
    for q in pf["questions"].values():
        assert set(q) == {"suggested", "nudge", "source"}
        assert q["suggested"] is None or isinstance(q["suggested"], str)
        assert q["nudge"] and builder.SOURCE_TAG.match(q["source"])
    qs = pf["questions"]
    assert qs["team_size"]["suggested"] is None                       # an [inferred] guess never replaces "unknown"
    assert qs["team_size"]["nudge"] == "Count everyone, including you."
    assert qs["sku_diversity_strategy"]["source"] == "[data]" and "product types" in qs["sku_diversity_strategy"]["suggested"]
    assert "SAVE10" in qs["experiments"]["suggested"]                 # discount codes in use
    assert qs["product_strategy"]["suggested"].startswith("Pushing festive")  # a sourced web answer wins


def test_reviewed_context_is_never_overwritten(data_dir, demo):
    out = data_dir / "brand"
    out.mkdir()
    reviewed = "Status: REVIEWED by the founder, 3-Oct\n\n# Business context: Demo Brand\n- Hand-checked.\n"
    (out / "business_context.md").write_text(reviewed, encoding="utf-8")
    res = _build(out, demo, StubLLM())
    assert (out / "business_context.md").read_text(encoding="utf-8") == reviewed
    assert res.written["business_context"].endswith("business_context.draft.md")
    assert (out / "business_context.draft.md").read_text(encoding="utf-8").startswith("Status: DRAFT")


def test_our_own_draft_is_not_mistaken_for_reviewed():
    head = builder.header("X", TODAY, None, None, [])
    assert not builder.is_reviewed(head)                              # the instruction names REVIEWED
    assert builder.is_reviewed("Status: REVIEWED\n# X")
    assert builder.is_reviewed("REVIEWED (Abhishek, 3 Oct)\n# X")


def test_edited_overlay_is_kept(data_dir, demo):
    out = data_dir / "brand"
    _build(out, demo, StubLLM())
    edited = {"version": 1, "gotchas": ["a human wrote this"], "sample_questions": [], "metric_overrides": {}, "column_values": {}}
    (out / "semantic_overlay.json").write_text(json.dumps(edited), encoding="utf-8")
    res = _build(out, demo, StubLLM())
    assert json.loads((out / "semantic_overlay.json").read_text(encoding="utf-8")) == edited
    assert res.written["semantic_overlay"].endswith("semantic_overlay.draft.json")


def test_owner_answers_are_merged_and_outrank_research(data_dir, demo):
    out = data_dir / "brand"
    llm = StubLLM()
    _build(out, demo, llm)
    (out / "owner_profile.json").write_text(json.dumps({
        "version": 1, "updated_at": "2026-10-03T10:00:00Z", "updated_by": "u_1",
        "answers": {"team_size": "9 people, 2 in the warehouse",
                    "product_strategy": "Winding down lehengas; sarees are the hero.",
                    "experiments": "", "anything_else": "We plan everything around Diwali."},
        "files": {"targets_file": "uploads/targets-fy27.xlsx", "marketing_budget_file": None},
    }), encoding="utf-8")
    res = _build(out, demo, llm)
    md = (out / "business_context.md").read_text(encoding="utf-8")
    heads = re.findall(r"^## (.+)$", md, re.M)
    assert heads[0] == "From the owner" and heads[1:] == builder.SECTIONS
    owner = md.split("## From the owner", 1)[1].split("## Who they are", 1)[0]
    assert "- Team (incl. marketing): 9 people, 2 in the warehouse [owner]" in owner  # combined question
    assert "Winding down lehengas" in owner and "Differs from the research draft" in owner
    assert "Pushing festive lehengas" in owner                        # the conflict is noted, research quoted
    assert "uploads/targets-fy27.xlsx" in owner and "Marketing budget file" not in owner
    assert "Experiments" not in owner                                  # empty answers are skipped
    # the re-run re-merged the owner's answers from cached research: no second paid call
    assert len(llm.calls) == 1 and res.cached and res.cost_usd == 0.0
    rows = [json.loads(x) for x in tenancy.llm_ledger_path("t_demo").read_text(encoding="utf-8").splitlines()]
    assert len(rows) == 1 and rows[0]["name"] == "business-context" and rows[0]["status"] == "ok"
    assert rows[0]["cost_usd"] == pytest.approx(0.24) and rows[0]["search_queries"] == 5 and rows[0]["tenant_id"] == "t_demo"


def test_a_combined_answer_is_labelled_and_compared_as_combined():
    # Review P3-9: the page's "Who runs the business?" saves under team_size and clears the
    # marketing ids, so a confirmed joined suggestion is not "different from the draft".
    prefill = {"team_size": {"suggested": "About 40 people", "source": "[web: x]"},
               "marketing_team_size": {"suggested": "3 in-house", "source": "[inferred]"}}
    owner = {"answers": {"team_size": "About 40 people\n\n3 in-house"}, "files": {}}
    lines = builder.owner_section(owner, prefill)
    assert lines[0] == "- Team (incl. marketing): About 40 people 3 in-house [owner]"
    assert not any("Differs" in x for x in lines)
    # An older save that still has its own marketing answer keeps the old label.
    owner = {"answers": {"team_size": "40", "marketing_team_size": "3"}, "files": {}}
    lines = builder.owner_section(owner, prefill)
    assert lines[0] == "- Team size: 40 [owner]" and "- Marketing team size: 3 [owner]" in lines


def test_refresh_buys_a_new_run(data_dir, demo):
    out = data_dir / "brand"
    llm = StubLLM()
    _build(out, demo, llm)
    _build(out, demo, llm, refresh=True)
    assert len(llm.calls) == 2


def test_rule_based_draft_without_llm(data_dir, demo):
    out = data_dir / "brand"
    res = _build(out, demo, None)
    md = (out / "business_context.md").read_text(encoding="utf-8")
    assert re.findall(r"^## (.+)$", md, re.M) == builder.SECTIONS and not res.used_llm
    assert "Saree (about 26.2%)" in md and "no web research yet" in md
    assert not tenancy.llm_ledger_path("t_demo").exists()


def test_brand_with_no_data_yet(data_dir):
    out = data_dir / "brand"
    f = facts_mod.gather("t_empty")
    assert f["available"] is False
    builder.build(tenant_id="t_empty", out=out, facts=f, storefront=STOREFRONT, brand={"name": "Empty"},
                  llm=None, today=TODAY, printer=lambda *_: None)
    pf = json.loads((out / "profile_prefill.json").read_text(encoding="utf-8"))
    assert all(q["suggested"] is None for q in pf["questions"].values())
    md = (out / "business_context.md").read_text(encoding="utf-8")
    assert "No orders have synced yet" in md and "Store data: none used." in md


def test_storefront_fetch_scrubs_and_follows_the_primary_domain():
    pages = {
        "https://x.myshopify.com/": (200, "https://www.brand.in/", "<html><title>Brand</title><script>var a=1</script><p>Call 9876543210, mail a@b.in</p></html>"),
        "https://www.brand.in/meta.json": (200, "https://www.brand.in/meta.json", json.dumps({"name": "Brand", "description": "Sarees", "city": "Jaipur"})),
        "https://www.brand.in/pages/about": (200, "https://www.brand.in/pages/about", "<h1>About</h1><p>Founded in Jaipur</p>"),
    }
    sf = fetch_storefront("x.myshopify.com", fetch=lambda u: pages.get(u, (404, u, "")))
    assert sf.base_url == "https://www.brand.in" and sf.meta["city"] == "Jaipur"
    assert [p.url for p in sf.pages] == ["https://www.brand.in/", "https://www.brand.in/pages/about"]
    text = " ".join(p.text for p in sf.pages)
    assert "9876543210" not in text and "a@b.in" not in text and "var a" not in text


def test_gemini_usage_and_key_fallback(tmp_path, monkeypatch):
    class Meta:
        prompt_token_count, cached_content_token_count, tool_use_prompt_token_count = 12000, 2000, 3000
        candidates_token_count, thoughts_token_count = 4000, 6000
    u = llm_mod.usage_from(Meta(), "gemini-3.1-pro-preview", 4)
    assert (u.input_tokens, u.cached_tokens, u.tool_prompt_tokens) == (10000, 2000, 3000)
    # (13k x $2 + 2k x $0.20 + 10k x $12) / 1M + 4 searches x $0.014
    assert u.cost_usd() == pytest.approx(0.026 + 0.0004 + 0.12 + 0.056)
    env = tmp_path / ".env"
    env.write_text("OTHER=1\nGEMINI_API_KEY=k-local  # comment\n", encoding="utf-8")
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setenv("MUNIM_ENV_FILE", str(env))
    monkeypatch.delenv("APP_ENV", raising=False)
    monkeypatch.delenv("NODE_ENV", raising=False)
    assert llm_mod.api_key() == "k-local"                              # local runs borrow Munim's key
    monkeypatch.setenv("NODE_ENV", "production")
    assert llm_mod.api_key() is None                                   # never in production


def test_prefill_web_source_gets_the_cited_url():
    cites = [llm_mod.Citation("PilotStore has a team of 25 people.", ["https://example.com/about"])]
    pf = builder.cite_prefill({"team_size": {"suggested": "A team of 25 people", "nudge": "n", "source": "[web]"},
                               "budget_outlook": {"suggested": "Growing", "nudge": "n", "source": "[web]"}}, cites)
    assert pf["team_size"]["source"] == "[web: https://example.com/about]"
    assert pf["budget_outlook"]["source"] == "[inferred]"
    merged = builder.merge_prefill(builder.base_prefill({"available": False}, {"flags": {}}), pf)
    assert merged["team_size"]["suggested"] == "A team of 25 people"   # cited: kept
    assert merged["budget_outlook"]["suggested"] is None               # uncited guess: dropped


def test_a_labelled_estimate_is_kept_for_team_and_budget():
    pf = {"team_size": {"suggested": "Estimate: 10 to 25 people (LinkedIn lists 11-50 employees)", "nudge": "n", "source": "[inferred]"},
          "marketing_team_size": {"suggested": "about 3 people", "nudge": "n", "source": "[inferred]"},
          "budget_outlook": {"suggested": "estimate: ₹2-4 lakh a month on ads, from the order volume", "nudge": "n", "source": "[inferred]"}}
    merged = builder.merge_prefill(builder.base_prefill({"available": False}, {"flags": {}}), pf)
    assert merged["team_size"]["suggested"].startswith("Estimate: 10 to 25 people")
    assert merged["team_size"]["source"] == "[inferred]"
    assert merged["budget_outlook"]["suggested"].startswith("estimate:")
    assert merged["marketing_team_size"]["suggested"] is None          # not labelled an estimate: dropped


def test_overlay_carries_the_value_dictionary_when_the_export_is_there(data_dir, demo):
    out = data_dir / "brand"
    (out / "v3").mkdir(parents=True)
    duckdb.sql(f"COPY (SELECT * FROM (VALUES ('s1', 'Saree'), ('s2', 'saree'), ('s3', 'Lehenga')) t(sku_id, category)) "
               f"TO '{(out / 'v3' / 'dim_sku.parquet').as_posix()}' (FORMAT parquet)")
    _build(out, demo, StubLLM())
    ov = json.loads((out / "semantic_overlay.json").read_text(encoding="utf-8"))
    assert ov["column_values"] == {"dim_sku.category": ["Lehenga", "Saree", "saree"]}
    assert ov["column_value_counts"]["dim_sku.category"] == {"Lehenga": 1, "Saree": 1, "saree": 1}
    assert ov["value_aliases"] == {"dim_sku.category": {"Saree": ["Saree", "saree"]}}
    assert ov["gotchas"] and ov["sample_questions"]                      # the rest of the overlay as before


# ── Review P2-1/P2-2 (5-Oct): only the LLM call itself can be a "setup" refusal; timestamps ──

class _ApiErr(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


def test_a_refused_llm_call_raises_the_typed_setup_error(data_dir, demo):
    def refused(system, user, *, web):
        raise _ApiErr(429, "RESOURCE_EXHAUSTED: quota exceeded")

    with pytest.raises(llm_mod.LLMSetupError):
        _build(data_dir / "refused", demo, refused)
    assert not (data_dir / "refused" / ".context" / "research.json").exists()


def test_an_error_after_the_billed_call_is_never_a_setup_refusal(data_dir, demo, monkeypatch):
    # The call ran and was billed; then a later step fails with "quota" in its text.
    def disk_full(*_a, **_k):
        raise OSError(122, "Disk quota exceeded")

    monkeypatch.setattr(builder, "apply_citations", disk_full)
    with pytest.raises(OSError) as e:
        _build(data_dir / "after", demo, StubLLM())
    assert not isinstance(e.value, llm_mod.LLMSetupError)
    assert (data_dir / "after" / ".context" / "research.json").exists()


def test_cli_exits_4_only_for_a_refused_call(tmp_path, monkeypatch):
    from munim_context import __main__ as cli

    monkeypatch.setattr(llm_mod, "api_key", lambda: "k")
    args = ["--tenant", "t_demo", "--out", str(tmp_path / "b"), "--no-data", "--no-web"]

    def raises(err):
        def build(**_kw):
            raise err
        return build

    monkeypatch.setattr(builder, "build", raises(llm_mod.LLMSetupError("API key not valid")))
    assert cli.main(args) == 4
    monkeypatch.setattr(builder, "build", raises(OSError(122, "Disk quota exceeded")))
    assert cli.main(args) == 3                                        # billed already: counts
    monkeypatch.setattr(builder, "build", raises(_ApiErr(403, "PERMISSION_DENIED")))
    assert cli.main(args) == 3                                        # not from the call path


def test_generated_at_is_a_full_timestamp_and_kept_on_a_re_merge(data_dir, demo):
    out = data_dir / "stamp"
    _build(out, demo, StubLLM())
    research = json.loads((out / ".context" / "research.json").read_text(encoding="utf-8"))
    pf = json.loads((out / "profile_prefill.json").read_text(encoding="utf-8"))
    at = datetime.fromisoformat(pf["generated_at"])
    assert at.tzinfo is not None and "T" in pf["generated_at"]       # not a bare date
    assert pf["generated_at"] == research["generated_at"]
    _build(out, demo, None)                                           # a free re-merge (owner save)
    assert json.loads((out / "profile_prefill.json").read_text(encoding="utf-8"))["generated_at"] == pf["generated_at"]


def _channel_facts(base, channels, gateways):
    f = json.loads(json.dumps(base))
    f["sales_channel"] = [{"value": v, "orders_share_pct": p} for v, p in channels]
    f["sales_channel_gateway"] = [{"value": v, "top_gateway": g, "orders_share_pct": p} for v, g, p in gateways]
    return f


def test_channel_notes_come_from_facts_never_a_pos_guess(demo):
    f = _channel_facts(demo["facts"], [("401083564033", 72.9), ("web", 27.1), ("555", 3.0), ("777", 1.0), ("shiprocket_checkout", 0.5)],
                       [("555", "Gokwik UPI", 99.0), ("777", "PhonePe PG", 95.0)])
    assert {"value", "top_gateway", "orders_share_pct"} <= set(demo["facts"]["sales_channel_gateway"][0])  # gathered
    notes = builder.channel_notes(f)
    assert notes[0] == "'401083564033' is GoKwik, a checkout app on the online store (about 72.9% of orders)"   # known id: a fact
    assert notes[1] == "'web' is Shopify's own online-store checkout (about 27.1% of orders)"
    assert notes[2].startswith("'555' is likely GoKwik, a checkout app") and notes[2].endswith("[inferred]")  # from its gateway
    assert "not identified" in notes[3] and "do not read it as a store or POS" in notes[3]  # a payment gateway is not a checkout app
    assert "Shiprocket Checkout, a checkout app" in notes[4]
    g = builder.channel_gotcha(f)
    assert g.startswith(builder.CHANNEL_GOTCHA) and g.endswith("no channel here is a physical store or POS")
    assert "physical store or POS" not in builder.channel_gotcha(_channel_facts(f, [("pos", 10.0)], []))  # Shopify POS is named as such


def test_llm_channel_guesses_are_replaced_by_channel_facts(data_dir, demo):
    """PilotStore, 6 Oct 2026: the LLM wrote that GoKwik's app id 'likely represents physical store
    point-of-sale', in the overlay gotchas and the Channels section. Facts replace both."""
    guess = "The major sales channel '401083564033' processes the vast majority of orders and likely represents physical store point-of-sale."
    guess2 = "The brand has offline stores in Bengaluru which explains the large volume of non-web Shopify orders."
    text = CANNED.replace('"gotchas": [', f'"gotchas": ["{guess}", "{guess2}", ').replace(
        "## Channels\n", "## Channels\n- A major unnamed channel handles about 73% of orders, which may represent their offline point-of-sale system [data].\n")
    f = _channel_facts(demo["facts"], [("401083564033", 72.9), ("web", 27.1)], [("401083564033", "Gokwik UPI", 99.0)])
    out = data_dir / "brand"
    builder.build(tenant_id="t_demo", out=out, facts=f, storefront=STOREFRONT, brand={"name": "Demo Brand"},
                  llm=StubLLM(text), today=TODAY, printer=lambda *_: None)
    ov = json.loads((out / "semantic_overlay.json").read_text(encoding="utf-8"))
    assert guess not in ov["gotchas"] and guess2 not in ov["gotchas"] and not any("point-of-sale" in g for g in ov["gotchas"])
    assert any(g.startswith(builder.CHANNEL_GOTCHA) and "GoKwik, a checkout app on the online store" in g for g in ov["gotchas"])
    assert "'Festive' in a product title marks the festival range" in ov["gotchas"]   # other LLM gotchas kept
    md = (out / "business_context.md").read_text(encoding="utf-8")
    channels = md.split("## Channels", 1)[1].split("## Customers", 1)[0]
    assert "point-of-sale" not in md
    assert "- '401083564033' is GoKwik, a checkout app on the online store (about 72.9% of orders). [data]" in channels
    assert "Myntra" in channels                                       # cited web lines stay
    assert not builder.is_channel_guess("Managing stock across the web and rapid offline store expansion, orders surging [inferred]", f)
    assert "almost no orders" in builder.channel_notes(_channel_facts(f, [("shopify_draft_order", 0.03)], []))[0]


def test_sessions_caveat_comes_from_capabilities_not_the_llm(data_dir, demo):
    """PilotStore, 7 Oct 2026: cached research said "There is no session data available" after
    sessions had synced. The Data caveats sessions line now follows capabilities.json."""
    out = data_dir / "brand"
    out.mkdir()
    (out / "capabilities.json").write_text(json.dumps({"flags": {"has_sessions": True}, "metrics": {},
        "sessions_from": "2026-08-28", "sessions_to": "2026-10-04", "sessions_days": 38}), encoding="utf-8")
    stale = CANNED.replace("- No product costs, so no margin. [data]",
                           "- No product costs, so no margin. [data]\n- There is no session data available, so conversion cannot be answered [data].")
    _build(out, demo, StubLLM(stale))
    md = (out / "business_context.md").read_text(encoding="utf-8")
    caveats = md.split("## Data caveats", 1)[1]
    assert "no session data" not in md and "No product costs" in caveats
    assert "- Shopify sessions cover 2026-08-28 to 2026-10-04, 38 days: conversion (orders ÷ sessions)" in caveats
    assert "2026-08-28" not in md.split("## Who they are")[0]       # its dates are not flagged as unverified
    ov = json.loads((out / "semantic_overlay.json").read_text(encoding="utf-8"))
    assert any(g.startswith("Shopify sessions cover 2026-08-28") for g in ov["gotchas"])
    assert builder.sessions_caveat({"flags": {}}).startswith("no sessions data")
