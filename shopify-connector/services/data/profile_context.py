"""Refresh a brand's business context after the owner saves the Business profile, and draft
the profile prefill after a store's first successful sync.

The context builder (services/data/munim_context, branch feature/business-context) caches
its research per brand, so a re-run merges owner_profile.json into business_context.md
without a paid call. This module only ever re-runs a brand whose research is already
cached: a save never starts a paid research run.

First-sync prefill (`prefill`): when the brand folder has no profile_prefill.json yet, the
builder drafts one. By default that is the free rule-based draft (--no-llm, from the store's
data only). The paid research (one Gemini call) runs only when PROFILE_RESEARCH=llm AND a
Gemini key is configured. A paid run that ran and failed is retried twice, one retry per later
successful sync (founder, 4-Oct), so at most MAX_PAID_ATTEMPTS per brand and key: a marker in
.context/ counts them and is removed when one succeeds. A refusal before the model runs (no
key, a refused key, no credit, quota) never counts, and a new key starts the count fresh, so
nothing ever needs deleting by hand.

TODO(business-context): once munim_context is merged, this import always succeeds; drop the
fallback and call the builder's merge directly if it grows a narrower entry point.
"""
from __future__ import annotations

import importlib.util
import json
import logging
import os
import threading
import time
from datetime import datetime, timezone

from tenancy import brand_dir, check_tenant

log = logging.getLogger("data.profile_context")

_lock = threading.Lock()
_running: set[str] = set()
_pending: set[str] = set()
# Tenants whose running job is a paid research run (prefill or the button), so the button's
# status says "busy" only for real research, not for a quick free job (review P3-14).
_researching: set[str] = set()
# One prefill build at a time across all brands: the API-start sweep asks for every store at
# once, and starlette would otherwise run them side by side (review P3-7). Per process only;
# the data service runs one uvicorn process (Dockerfile.app). A second worker or machine would
# need a lock file in .context/ (O_EXCL) before any paid call (review P3-6).
_build_gate = threading.Lock()


def builder_available() -> bool:
    return importlib.util.find_spec("munim_context") is not None


def _run_once(tenant_id: str) -> str:
    if not builder_available():
        return "builder_missing"  # TODO(business-context): no-op until the builder is merged
    from munim_context import builder  # noqa: PLC0415
    from munim_context.__main__ import main as build  # noqa: PLC0415

    out = brand_dir(tenant_id)
    if not (out / builder.CACHE_DIR / "research.json").exists():
        return "no_cached_research"  # never start a paid run from a save

    code = build(["--tenant", tenant_id, "--out", str(out)])
    return "refreshed" if code == 0 else f"builder_exit_{code}"


AUTO_RESEARCH_MARKER = "auto_research_attempt.json"
MAX_PAID_ATTEMPTS = 3  # the first try and two retries
# Builder exits that mean the setup stopped the call before the model ran (2: no key, 4: Gemini
# refused the key, credit or quota). They never count as an attempt: the next sync tries again.
SETUP_EXITS = {2, 4}
# A failed paid run is retried no sooner than this after it started (review P3-1): six triggers
# can fire within minutes of each other, and the three attempts should span hours, not minutes.
PAID_RETRY_SPACING_S = 6 * 3600
# After a setup refusal, automatic paid research waits per key: 1 h, then 6 h for every later
# refusal, until a paid run gets through (review P3-2). In memory: a restart tries once more.
SETUP_BACKOFF_S = (3600, 6 * 3600)
_setup_backoff: dict[str | None, tuple[float, int]] = {}  # key tag -> (retry after, refusals)


def _setup_backing_off(key_tag: str | None) -> bool:
    with _lock:
        b = _setup_backoff.get(key_tag)
    return b is not None and time.monotonic() < b[0]


def _note_setup_refusal(key_tag: str | None) -> None:
    with _lock:
        n = _setup_backoff.get(key_tag, (0.0, 0))[1] + 1
        wait = SETUP_BACKOFF_S[min(n, len(SETUP_BACKOFF_S)) - 1]
        _setup_backoff[key_tag] = (time.monotonic() + wait, n)


def _clear_setup_backoff(key_tag: str | None) -> None:
    with _lock:
        _setup_backoff.pop(key_tag, None)


def _started_recently(marker) -> bool:
    """The last paid attempt started within PAID_RETRY_SPACING_S. An older marker without
    last_started_at, or one we cannot read, is not recent (the attempt count still caps it)."""
    try:
        at = datetime.fromisoformat(json.loads(marker.read_text())["last_started_at"])
        return (datetime.now(timezone.utc) - at).total_seconds() < PAID_RETRY_SPACING_S
    except (OSError, ValueError, KeyError, TypeError):
        return False


def _paid_attempts(marker, key_tag: str | None) -> int:
    """Paid attempts made so far with this key. A marker from another key (or an older marker
    without a key tag) counts as none, so setting a new key starts fresh. A marker we cannot
    read (partial JSON, "attempts": null) counts as used up: it only ever stops PAID research,
    never the free draft, so a bad file can cost a suggestion but never money."""
    if not marker.exists():
        return 0
    try:
        m = json.loads(marker.read_text())
        if not isinstance(m, dict):
            raise ValueError("not an object")
        if m.get("key") != key_tag:
            return 0
        n = m.get("attempts", 1)
        if isinstance(n, bool) or not isinstance(n, int):
            raise ValueError("attempts is not a number")
        return n
    except (OSError, ValueError, TypeError):
        log.warning("paid research marker %s unreadable: counted as used up", marker)
        return MAX_PAID_ATTEMPTS


def _write_atomic(path, text: str) -> None:
    """Temp file then rename: a crash mid-write never leaves a half-written marker."""
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(text)
    os.replace(tmp, path)


def _write_attempts(marker, attempts: int, key_tag: str | None) -> None:
    if attempts <= 0:
        marker.unlink(missing_ok=True)
        return
    _write_atomic(marker, json.dumps({"attempts": attempts, "key": key_tag,
                                      "last_started_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}))


def research_mode() -> str:
    """'llm' only when the operator opted in (PROFILE_RESEARCH=llm); otherwise the free draft."""
    return "llm" if (os.environ.get("PROFILE_RESEARCH") or "").strip().lower() == "llm" else "data"


def _paid_research_allowed() -> bool:
    if research_mode() != "llm":
        return False
    from munim_context import llm as llm_mod  # noqa: PLC0415
    return bool(llm_mod.api_key())


def _key_tag() -> str | None:
    from munim_context import llm as llm_mod  # noqa: PLC0415
    return llm_mod.key_fingerprint()


FIXTURE_SHOP = "munim-demo.myshopify.com"  # connectors/shopify/fixture.py: a synthetic store


def _has_store_data(tenant_id: str) -> bool:
    from munim_context import facts as facts_mod  # noqa: PLC0415
    return bool(facts_mod.gather(tenant_id).get("available"))


def _is_fixture_store(tenant_id: str) -> bool:
    """The demo fixture store: never buy web research about a brand that does not exist."""
    from munim_context import facts as facts_mod  # noqa: PLC0415
    shop = facts_mod.gather(tenant_id).get("shop") or {}
    return shop.get("shop_domain") == FIXTURE_SHOP


def _prefill_once(tenant_id: str) -> str:
    if not builder_available():
        return "builder_missing"
    from munim_context import builder  # noqa: PLC0415
    from munim_context.__main__ import main as build  # noqa: PLC0415

    out = brand_dir(tenant_id)
    has_prefill = (out / builder.PREFILL_FILE).exists()
    cache = out / builder.CACHE_DIR
    researched = (cache / "research.json").exists()
    marker = cache / AUTO_RESEARCH_MARKER
    allowed = _paid_research_allowed()
    key_tag = _key_tag() if allowed else None
    attempts = _paid_attempts(marker, key_tag)
    paid = (not researched and attempts < MAX_PAID_ATTEMPTS and allowed
            and not (attempts and _started_recently(marker))   # retries hours apart (P3-1)
            and not _setup_backing_off(key_tag)                  # a refused key waits (P3-2)
            and not _is_fixture_store(tenant_id))                # never the demo store (P3-7)
    if has_prefill and not paid:
        return "exists"
    if not _has_store_data(tenant_id):
        return "no_store_data"  # an empty draft would read as "researched"; wait for orders

    if paid:
        cache.mkdir(parents=True, exist_ok=True)
        # Counted before the call, so a crash mid-call still uses up an attempt.
        _write_attempts(marker, attempts + 1, key_tag)
        code = _build_researching(tenant_id, build, ["--tenant", tenant_id, "--out", str(out)])
        if code == 0:
            marker.unlink(missing_ok=True)
            _clear_setup_backoff(key_tag)
            return "researched"
        if code in SETUP_EXITS:
            # The model never ran: give the attempt back. A later trigger tries again, after
            # this key's backoff.
            _write_attempts(marker, attempts, key_tag)
            _note_setup_refusal(key_tag)
            log.warning("profile research %s: Gemini refused the call (key, credit or quota); not counted", tenant_id)
            if has_prefill:
                return f"research_setup_{code}"
        elif has_prefill:
            return f"research_failed_{code}"
        else:
            log.warning("profile research %s: builder exit %s; drafting from store data instead", tenant_id, code)

    if has_prefill:
        return "exists"
    code = build(["--tenant", tenant_id, "--out", str(out), "--no-llm"])
    return "drafted" if code == 0 else f"builder_exit_{code}"


def prefill(tenant_id: str) -> None:
    """Background job after a successful sync: draft profile_prefill.json if there is none.
    Skips while a context job runs for this tenant (the next sync tries again). Never raises."""
    check_tenant(tenant_id)
    with _lock:
        if tenant_id in _running:
            log.info("profile prefill %s: busy", tenant_id)
            return
        _running.add(tenant_id)
    try:
        with _build_gate:
            log.info("profile prefill %s (%s): %s", tenant_id, research_mode(), _prefill_once(tenant_id))
    except Exception as e:  # the sync already succeeded; never surface this
        log.warning("profile prefill %s failed: %s", tenant_id, type(e).__name__)
    finally:
        _release(tenant_id)


def _build_researching(tenant_id: str, build, argv: list[str]) -> int:
    """A paid builder run, marked so the button's status reads "busy" meanwhile."""
    with _lock:
        _researching.add(tenant_id)
    try:
        return build(argv)
    finally:
        with _lock:
            _researching.discard(tenant_id)


def _release(tenant_id: str) -> None:
    """Free the tenant's slot. A save that arrived while this job held it queued a context
    refresh that only refresh() itself drains, so run it now (review P3-5)."""
    with _lock:
        _running.discard(tenant_id)
        again = tenant_id in _pending
        _pending.discard(tenant_id)
    if again:
        refresh(tenant_id)


def refresh(tenant_id: str) -> None:
    """Background job: one run at a time per tenant; a save during a run queues one more."""
    check_tenant(tenant_id)
    with _lock:
        if tenant_id in _running:
            _pending.add(tenant_id)
            return
        _running.add(tenant_id)
    try:
        while True:
            try:
                log.info("context refresh %s: %s", tenant_id, _run_once(tenant_id))
            except Exception as e:  # the owner's save already succeeded; never surface this
                log.warning("context refresh %s failed: %s", tenant_id, type(e).__name__)
            with _lock:
                if tenant_id not in _pending:
                    _running.discard(tenant_id)
                    return
                _pending.discard(tenant_id)
    finally:
        with _lock:
            _running.discard(tenant_id)


# ── "Refresh suggestions" (an admin's button on the Business profile, founder 4-Oct) ──────────
# A new paid research run with a fresh web search, replacing the draft. At most once a day per
# brand (REFRESH_COOLDOWN_S), counted in the same attempts as the automatic research (a run
# that ran and failed counts; a refusal over the key, credit or quota never does, and does not
# start the cooldown either). Only with paid research switched on: the free draft has nothing
# new to find.
REFRESH_MARKER = "last_refresh.json"
REFRESH_COOLDOWN_S = 24 * 3600


def _refresh_paths(tenant_id: str):
    from munim_context import builder  # noqa: PLC0415
    cache = brand_dir(tenant_id) / builder.CACHE_DIR
    return cache, cache / REFRESH_MARKER, cache / AUTO_RESEARCH_MARKER


def refresh_research_status(tenant_id: str) -> str:
    """Whether a refresh may start now: queued | unavailable | recent | busy | used_up |
    no_store_data. "busy" only while paid research runs: a free job holding the tenant's slot
    is short, and refresh_research waits for it (review P3-14)."""
    check_tenant(tenant_id)
    if not builder_available() or not _paid_research_allowed():
        return "unavailable"
    with _lock:
        if tenant_id in _researching:
            return "busy"
    _cache, last, attempts_marker = _refresh_paths(tenant_id)
    if _paid_attempts(attempts_marker, _key_tag()) >= MAX_PAID_ATTEMPTS:
        return "used_up"
    if _refreshed_recently(last):
        return "recent"
    if not _has_store_data(tenant_id):
        return "no_store_data"
    return "queued"


REFRESH_SLOT_WAIT_S = 120  # how long the button's job waits for a free job to finish


def _refreshed_recently(last) -> bool:
    try:
        at = datetime.fromisoformat(json.loads(last.read_text())["at"])
        return (datetime.now(timezone.utc) - at).total_seconds() < REFRESH_COOLDOWN_S
    except (OSError, ValueError, KeyError, TypeError):
        return False


def refresh_research(tenant_id: str) -> None:
    """Background job for the button. Waits up to REFRESH_SLOT_WAIT_S for a free job holding
    the tenant's slot (the status said "queued" over it); gives up if paid research holds it.
    _refresh_once re-checks the cooldown and the cap once it has the slot. Never raises."""
    check_tenant(tenant_id)
    deadline = time.monotonic() + REFRESH_SLOT_WAIT_S
    while True:
        with _lock:
            if tenant_id not in _running:
                _running.add(tenant_id)
                break
            if tenant_id in _researching:
                return
        if time.monotonic() > deadline:
            log.info("profile research refresh %s: busy", tenant_id)
            return
        time.sleep(1)
    try:
        log.info("profile research refresh %s: %s", tenant_id, _refresh_once(tenant_id))
    except Exception as e:  # noqa: BLE001
        log.warning("profile research refresh %s failed: %s", tenant_id, type(e).__name__)
    finally:
        _release(tenant_id)


def _refresh_once(tenant_id: str) -> str:
    from munim_context.__main__ import main as build  # noqa: PLC0415

    if not _paid_research_allowed():
        return "unavailable"
    if not _has_store_data(tenant_id):
        return "no_store_data"
    cache, last, marker = _refresh_paths(tenant_id)
    cache.mkdir(parents=True, exist_ok=True)
    key_tag = _key_tag()
    attempts = _paid_attempts(marker, key_tag)
    if attempts >= MAX_PAID_ATTEMPTS:
        return "used_up"
    # Checked again here, holding this tenant's _running slot: two quick presses both get
    # "queued" from the status check, and the second must not buy another run (review P3-3).
    if _refreshed_recently(last):
        return "recent"
    _write_attempts(marker, attempts + 1, key_tag)
    _write_atomic(last, json.dumps({"at": datetime.now(timezone.utc).isoformat(timespec="seconds")}))
    code = _build_researching(tenant_id, build, ["--tenant", tenant_id, "--out", str(brand_dir(tenant_id)), "--refresh"])
    if code == 0:
        marker.unlink(missing_ok=True)
        _clear_setup_backoff(key_tag)
        return "researched"
    if code in SETUP_EXITS:
        _write_attempts(marker, attempts, key_tag)  # nothing ran: give the attempt back
        last.unlink(missing_ok=True)  # and the day: they can try again once the key is fixed
        return f"research_setup_{code}"
    return f"research_failed_{code}"
