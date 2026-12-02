"""Business profile save -> context refresh: queued in the background, a no-op without the
builder or without cached research, and it never starts a paid run.

First successful sync -> profile prefill: the free --no-llm draft by default, the paid research
only with PROFILE_RESEARCH=llm and a key, at most once per brand, in the tenant's own folder."""
import json
import sys
import types
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import profile_context
import tenancy


@pytest.fixture()
def brands(tmp_path, monkeypatch):
    monkeypatch.setattr(tenancy, "BRANDS_ROOT", tmp_path)
    return tmp_path


@pytest.fixture(autouse=True)
def _fresh_module_state(monkeypatch):
    # Module-level backoff and slots must not leak between tests.
    monkeypatch.setattr(profile_context, "_setup_backoff", {})
    monkeypatch.setattr(profile_context, "_researching", set())


@pytest.fixture()
def no_spacing(monkeypatch):
    """Retries at once: the tests below count attempts, not hours (spacing has its own test)."""
    monkeypatch.setattr(profile_context, "PAID_RETRY_SPACING_S", 0)
    monkeypatch.setattr(profile_context, "SETUP_BACKOFF_S", (0, 0))


def _fake_builder(monkeypatch, calls, *, key=None, available=True, exit_code=0, paid_exit=0, shop=None):
    """A stand-in for munim_context: records argv, writes profile_prefill.json (and the
    research cache for a paid run) into the --out folder like the real builder."""
    pkg = types.ModuleType("munim_context")
    pkg.__path__ = []
    builder = types.ModuleType("munim_context.builder")
    builder.CACHE_DIR = ".context"
    builder.PREFILL_FILE = "profile_prefill.json"
    llm = types.ModuleType("munim_context.llm")
    llm.api_key = lambda: key
    llm.key_fingerprint = lambda: f"fp-{key}" if key else None
    facts = types.ModuleType("munim_context.facts")
    facts.gather = lambda tenant: {"available": available, "shop": {"shop_domain": shop}}
    main = types.ModuleType("munim_context.__main__")

    def run(argv):
        calls.append(argv)
        if exit_code:
            return exit_code
        if paid_exit and "--no-llm" not in argv:
            return paid_exit
        out = Path(argv[argv.index("--out") + 1])
        out.mkdir(parents=True, exist_ok=True)
        (out / "profile_prefill.json").write_text('{"version": 1, "questions": {}}')
        if "--no-llm" not in argv:
            (out / ".context").mkdir(exist_ok=True)
            (out / ".context" / "research.json").write_text("{}")
        return 0

    main.main = run
    pkg.builder, pkg.llm, pkg.facts = builder, llm, facts
    for name, mod in {"munim_context": pkg, "munim_context.builder": builder, "munim_context.llm": llm,
                      "munim_context.facts": facts, "munim_context.__main__": main}.items():
        monkeypatch.setitem(sys.modules, name, mod)
    monkeypatch.setattr(profile_context, "builder_available", lambda: True)


def test_endpoint_queues_and_rejects_bad_tenants(brands, monkeypatch):
    import main

    seen = []
    monkeypatch.setattr(profile_context, "refresh", seen.append)
    client = TestClient(main.app)
    r = client.post("/internal/context/refresh", json={"tenantId": "t_rasa"})
    assert r.status_code == 202 and r.json()["queued"] is True
    assert seen == ["t_rasa"]
    assert client.post("/internal/context/refresh", json={"tenantId": "../t_other"}).status_code == 400


def test_no_builder_is_a_noop(brands, monkeypatch):
    monkeypatch.setattr(profile_context, "builder_available", lambda: False)
    assert profile_context._run_once("t_rasa") == "builder_missing"


def test_never_starts_a_paid_run_without_cached_research(brands, monkeypatch):
    calls = []
    _fake_builder(monkeypatch, calls)
    assert profile_context._run_once("t_rasa") == "no_cached_research"
    assert calls == []


def test_reruns_the_merge_from_cached_research(brands, monkeypatch):
    calls = []
    _fake_builder(monkeypatch, calls)
    (brands / "t_rasa" / ".context").mkdir(parents=True)
    (brands / "t_rasa" / ".context" / "research.json").write_text("{}")
    profile_context.refresh("t_rasa")
    assert calls == [["--tenant", "t_rasa", "--out", str(brands / "t_rasa")]]


# ── first-sync prefill ─────────────────────────────────────────────────────────────────────

@pytest.fixture()
def free_mode(monkeypatch):
    monkeypatch.delenv("PROFILE_RESEARCH", raising=False)


def test_prefill_endpoint_queues_and_rejects_bad_tenants(brands, monkeypatch, free_mode):
    import main

    seen = []
    monkeypatch.setattr(profile_context, "prefill", seen.append)
    client = TestClient(main.app)
    r = client.post("/internal/context/prefill", json={"tenantId": "t_rasa"})
    assert r.status_code == 202 and r.json()["queued"] is True and r.json()["mode"] == "data"
    assert seen == ["t_rasa"]
    assert client.post("/internal/context/prefill", json={"tenantId": "../t_other"}).status_code == 400


def test_prefill_drafts_free_by_default_even_with_a_key(brands, monkeypatch, free_mode):
    calls = []
    _fake_builder(monkeypatch, calls, key="k")
    profile_context.prefill("t_rasa")
    assert calls == [["--tenant", "t_rasa", "--out", str(brands / "t_rasa"), "--no-llm"]]
    assert (brands / "t_rasa" / "profile_prefill.json").exists()
    profile_context.prefill("t_rasa")  # a later sync: the draft exists, nothing runs
    assert len(calls) == 1


def test_prefill_waits_for_store_data(brands, monkeypatch, free_mode):
    calls = []
    _fake_builder(monkeypatch, calls, available=False)
    assert profile_context._prefill_once("t_rasa") == "no_store_data"
    assert calls == [] and not (brands / "t_rasa" / "profile_prefill.json").exists()


def test_prefill_is_tenant_isolated(brands, monkeypatch, free_mode):
    calls = []
    _fake_builder(monkeypatch, calls)
    (brands / "t_other").mkdir()
    (brands / "t_other" / "profile_prefill.json").write_text('{"other": true}')
    profile_context.prefill("t_rasa")
    assert calls == [["--tenant", "t_rasa", "--out", str(brands / "t_rasa"), "--no-llm"]]
    assert (brands / "t_other" / "profile_prefill.json").read_text() == '{"other": true}'
    assert sorted(p.name for p in (brands / "t_other").iterdir()) == ["profile_prefill.json"]
    profile_context.prefill("t_other")  # its own draft exists: nothing runs for it
    assert len(calls) == 1
    with pytest.raises(tenancy.TenantError):
        profile_context.prefill("../t_other")


def test_opt_in_without_a_key_stays_free(brands, monkeypatch):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key=None)
    assert profile_context._prefill_once("t_rasa") == "drafted"
    assert calls[0][-1] == "--no-llm"


def test_opt_in_with_a_key_researches_once(brands, monkeypatch):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="k")
    assert profile_context._prefill_once("t_rasa") == "researched"
    assert calls == [["--tenant", "t_rasa", "--out", str(brands / "t_rasa")]]
    assert not (brands / "t_rasa" / ".context" / profile_context.AUTO_RESEARCH_MARKER).exists()
    assert profile_context._prefill_once("t_rasa") == "exists"
    assert len(calls) == 1


def test_opt_in_upgrades_a_free_draft_once(brands, monkeypatch):
    calls = []
    _fake_builder(monkeypatch, calls, key="k")
    monkeypatch.delenv("PROFILE_RESEARCH", raising=False)
    assert profile_context._prefill_once("t_rasa") == "drafted"
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    assert profile_context._prefill_once("t_rasa") == "researched"
    assert profile_context._prefill_once("t_rasa") == "exists"
    assert [("--no-llm" in c) for c in calls] == [True, False]


def test_failed_paid_research_is_retried_twice(brands, monkeypatch, no_spacing):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="k", exit_code=3)
    marker = brands / "t_rasa" / ".context" / profile_context.AUTO_RESEARCH_MARKER
    assert profile_context._prefill_once("t_rasa") == "builder_exit_3"  # paid failed, then the free draft too
    assert json.loads(marker.read_text())["attempts"] == 1
    for _ in range(4):  # later syncs: two paid retries, then free drafts only
        profile_context._prefill_once("t_rasa")
    paid = [c for c in calls if "--no-llm" not in c]
    assert len(paid) == profile_context.MAX_PAID_ATTEMPTS == 3
    assert json.loads(marker.read_text())["attempts"] == 3


def test_setup_refusals_never_use_up_attempts(brands, monkeypatch, no_spacing):
    # Gemini refused the key, credit or quota (exit 4): nothing ran, so it never counts.
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="k", paid_exit=4)
    assert profile_context._prefill_once("t_rasa") == "drafted"  # the free draft meanwhile
    for _ in range(5):  # every later sync tries the paid run again, and is never blocked
        assert profile_context._prefill_once("t_rasa") == "research_setup_4"
    assert len([c for c in calls if "--no-llm" not in c]) == 6
    assert not (brands / "t_rasa" / ".context" / profile_context.AUTO_RESEARCH_MARKER).exists()


def test_a_new_key_starts_the_count_fresh(brands, monkeypatch, no_spacing):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="old", paid_exit=3)
    for _ in range(4):
        profile_context._prefill_once("t_rasa")
    assert len([c for c in calls if "--no-llm" not in c]) == 3  # used up with the old key
    calls.clear()
    _fake_builder(monkeypatch, calls, key="new")
    assert profile_context._prefill_once("t_rasa") == "researched"


def test_setup_errors_are_recognised():
    from munim_context import llm as real_llm

    class ApiErr(Exception):
        def __init__(self, code, msg):
            super().__init__(msg)
            self.code = code

    assert real_llm.is_setup_error(ApiErr(402, "Your prepayment credits are depleted"))
    assert real_llm.is_setup_error(ApiErr(429, "rate limited"))
    assert real_llm.is_setup_error(ApiErr(400, "API key not valid. Please pass a valid API key."))
    assert real_llm.is_setup_error(RuntimeError("GEMINI_API_KEY is not set"))
    assert not real_llm.is_setup_error(ApiErr(500, "internal error"))
    assert not real_llm.is_setup_error(ValueError("could not parse the model's answer"))
    assert not real_llm.is_setup_error(OSError(122, "Disk quota exceeded"))  # no bare "quota"
    assert real_llm.is_setup_error(real_llm.LLMSetupError("x"))


def test_paid_retry_succeeds_and_clears_the_count(brands, monkeypatch):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="k")
    marker = brands / "t_rasa" / ".context" / profile_context.AUTO_RESEARCH_MARKER
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_text('{"started_at": "2026-10-04T10:00:00+00:00"}')  # an older marker: one attempt
    assert profile_context._prefill_once("t_rasa") == "researched"
    assert not marker.exists()


def test_prefill_skips_while_a_context_job_runs(brands, monkeypatch, free_mode):
    calls = []
    _fake_builder(monkeypatch, calls)
    profile_context._running.add("t_rasa")
    try:
        profile_context.prefill("t_rasa")
    finally:
        profile_context._running.discard("t_rasa")
    assert calls == []


def test_refresh_button_runs_research_once_a_day(brands, monkeypatch):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="k")
    assert profile_context.refresh_research_status("t_rasa") == "queued"
    profile_context.refresh_research("t_rasa")
    assert calls == [["--tenant", "t_rasa", "--out", str(brands / "t_rasa"), "--refresh"]]
    assert profile_context.refresh_research_status("t_rasa") == "recent"  # once a day per brand
    assert profile_context.refresh_research_status("t_other") == "queued"  # per brand, not global


def test_refresh_refused_by_setup_gives_back_the_attempt_and_the_day(brands, monkeypatch):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="k", paid_exit=4)
    profile_context.refresh_research("t_rasa")
    assert profile_context.refresh_research_status("t_rasa") == "queued"  # try again once fixed
    assert not (brands / "t_rasa" / ".context" / profile_context.AUTO_RESEARCH_MARKER).exists()


def test_refresh_respects_the_attempt_cap_and_needs_paid_research(brands, monkeypatch):
    calls = []
    _fake_builder(monkeypatch, calls, key="k", paid_exit=3)
    monkeypatch.delenv("PROFILE_RESEARCH", raising=False)
    assert profile_context.refresh_research_status("t_rasa") == "unavailable"
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    for _ in range(3):
        (brands / "t_rasa" / ".context" / profile_context.REFRESH_MARKER).unlink(missing_ok=True)
        profile_context.refresh_research("t_rasa")
    assert profile_context.refresh_research_status("t_rasa") == "used_up"
    assert len(calls) == 3


def test_refresh_endpoint_says_whether_it_started(brands, monkeypatch):
    import main

    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    _fake_builder(monkeypatch, [], key="k")
    c = TestClient(main.app)
    assert c.post("/internal/context/prefill/refresh", json={"tenantId": "t_rasa"}).json() == {"status": "queued"}
    assert c.post("/internal/context/prefill/refresh", json={"tenantId": "t_rasa"}).json() == {"status": "recent"}
    assert c.post("/internal/context/prefill/refresh", json={"tenantId": "../t_rasa"}).status_code in (400, 422)


# ── Review P2-1 (5-Oct): the cooldown inside the lock, an atomic marker, a corrupt marker ──

def test_refresh_rechecks_the_cooldown_inside_the_lock(brands, monkeypatch):
    # Two quick presses both got "queued"; the second task must not buy another run.
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="k", paid_exit=3)
    assert profile_context.refresh_research_status("t_rasa") == "queued"
    assert profile_context.refresh_research_status("t_rasa") == "queued"
    profile_context.refresh_research("t_rasa")                        # ran and failed: keeps the day
    profile_context.refresh_research("t_rasa")
    assert len(calls) == 1
    assert profile_context._refresh_once("t_rasa") == "recent"


def test_attempts_marker_is_written_atomically(brands, monkeypatch):
    marker = brands / "t_rasa" / ".context" / profile_context.AUTO_RESEARCH_MARKER
    marker.parent.mkdir(parents=True)
    profile_context._write_attempts(marker, 1, "fp-k")
    assert json.loads(marker.read_text())["attempts"] == 1

    def crash(*_a):
        raise OSError("killed mid-write")

    monkeypatch.setattr(profile_context.os, "replace", crash)
    with pytest.raises(OSError):
        profile_context._write_attempts(marker, 2, "fp-k")
    assert json.loads(marker.read_text())["attempts"] == 1            # the old marker is intact
    assert profile_context._paid_attempts(marker, "fp-k") == 1


@pytest.mark.parametrize("text", ['{"attempts": null, "key": "fp-k"}', '{"attempts": "two", "key": "fp-k"}',
                                  '{"attempts": 1, "ke', "[]"])
def test_a_corrupt_marker_stops_paid_research_but_never_the_free_draft(brands, monkeypatch, text):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="k")
    marker = brands / "t_rasa" / ".context" / profile_context.AUTO_RESEARCH_MARKER
    marker.parent.mkdir(parents=True)
    marker.write_text(text)
    assert profile_context._paid_attempts(marker, "fp-k") == profile_context.MAX_PAID_ATTEMPTS
    assert profile_context._prefill_once("t_rasa") == "drafted"       # the free draft still lands
    assert all("--no-llm" in c for c in calls)                        # and nothing paid ran
    assert profile_context.refresh_research_status("t_rasa") == "used_up"
    assert profile_context._refresh_once("t_rasa") == "used_up"


# ── Review P3 (5-Oct): spacing, setup backoff, the fixture store, a queued save, the status ──

def test_paid_retries_wait_hours_not_minutes(brands, monkeypatch):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="k", paid_exit=3)
    assert profile_context._prefill_once("t_rasa") == "drafted"      # paid failed, free draft
    for _ in range(3):                                                 # triggers minutes later
        assert profile_context._prefill_once("t_rasa") == "exists"
    assert len([c for c in calls if "--no-llm" not in c]) == 1
    monkeypatch.setattr(profile_context, "PAID_RETRY_SPACING_S", 0)    # six hours on
    assert profile_context._prefill_once("t_rasa") == "research_failed_3"
    assert len([c for c in calls if "--no-llm" not in c]) == 2


def test_setup_refusals_back_off_per_key(brands, monkeypatch):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="k", paid_exit=4)
    assert profile_context._prefill_once("t_rasa") == "drafted"
    assert profile_context._prefill_once("t_rasa") == "exists"         # the key waits an hour
    assert profile_context._prefill_once("t_other") == "drafted"       # for every brand
    assert len([c for c in calls if "--no-llm" not in c]) == 1
    calls.clear()
    _fake_builder(monkeypatch, calls, key="new")                       # a new key is not held back
    assert profile_context._prefill_once("t_rasa") == "researched"


def test_the_fixture_store_never_gets_paid_research(brands, monkeypatch):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="k", shop=profile_context.FIXTURE_SHOP)
    assert profile_context._prefill_once("t_munim-demo") == "drafted"
    assert all("--no-llm" in c for c in calls)


def test_a_save_during_a_prefill_still_refreshes_the_context(brands, monkeypatch, free_mode):
    calls = []
    _fake_builder(monkeypatch, calls)
    (brands / "t_rasa" / ".context").mkdir(parents=True)
    (brands / "t_rasa" / ".context" / "research.json").write_text("{}")
    real = profile_context._prefill_once

    def prefill_then_save(t):
        profile_context.refresh(t)                                     # a save lands meanwhile
        return real(t)

    monkeypatch.setattr(profile_context, "_prefill_once", prefill_then_save)
    profile_context.prefill("t_rasa")
    merges = [c for c in calls if "--no-llm" not in c and "--refresh" not in c]
    assert merges == [["--tenant", "t_rasa", "--out", str(brands / "t_rasa")]]
    assert "t_rasa" not in profile_context._running and "t_rasa" not in profile_context._pending


def test_refresh_status_without_orders_and_busy_only_for_research(brands, monkeypatch):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    _fake_builder(monkeypatch, [], key="k", available=False)
    assert profile_context.refresh_research_status("t_rasa") == "no_store_data"
    _fake_builder(monkeypatch, [], key="k")
    profile_context._running.add("t_rasa")                             # a quick free job
    try:
        assert profile_context.refresh_research_status("t_rasa") == "queued"
        profile_context._researching.add("t_rasa")                     # paid research
        assert profile_context.refresh_research_status("t_rasa") == "busy"
    finally:
        profile_context._running.discard("t_rasa")


def test_refresh_waits_for_a_free_job_then_runs(brands, monkeypatch):
    monkeypatch.setenv("PROFILE_RESEARCH", "llm")
    calls = []
    _fake_builder(monkeypatch, calls, key="k")
    monkeypatch.setattr(profile_context.time, "sleep", lambda _s: profile_context._running.discard("t_rasa"))
    profile_context._running.add("t_rasa")
    profile_context.refresh_research("t_rasa")
    assert calls == [["--tenant", "t_rasa", "--out", str(brands / "t_rasa"), "--refresh"]]
