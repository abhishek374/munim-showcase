"""A brand's REVIEWED preset questions: the only ready-made questions Munim may show on its
data-question surfaces (the Ask landing, Ask about a board, the app tour, the WhatsApp
greeting), once a brand has a list.

    presets.reviewed.json   beside this file, keyed by tenant (like tenants.json):
        {"<tenant_id>": [{"question", "surfaces", "eval": {"run", "id", "verdict", "score"},
                          "reviewed_by", "reviewed_at", "original"?}, ...]}

Rule (5-Oct-2026, batch-4 eval: none of PilotStore's 7 generated presets was safe as worded): an
entry goes in only when an Ask eval judged it EXACT (`verdict` starts with "exact"; a reworded
question keeps its original's verdict as "exact-as-original; rewording pending re-test" until it
is re-run). How-to: docs/review/suggested-questions.md, "Reviewed presets".

The exporter writes the valid entries into brand.json as `reviewed_questions` (brand.json is
delivered to Munim on every refresh; the overlay is not). Munim's preset-questions.ts then shows
only these on those surfaces, never the context builder's generated `sample_questions`. A tenant
with no list gets no field, and Munim keeps today's behaviour.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

REVIEWED_FILE = Path(__file__).resolve().parent / "presets.reviewed.json"
# Munim preset-questions.ts REVIEWED_SURFACES
SURFACES = ("landing", "board", "tour", "whatsapp")
_EXACT = re.compile(r"^exact\b", re.I)


def problem(entry: object) -> str | None:
    """Why an entry may not be shown, or None when it may."""
    if not isinstance(entry, dict):
        return "not an object"
    q = entry.get("question")
    if not isinstance(q, str) or not q.strip():
        return "no question"
    surfaces = entry.get("surfaces")
    if not isinstance(surfaces, list) or not surfaces or any(s not in SURFACES for s in surfaces):
        return f"surfaces must be a non-empty list of {', '.join(SURFACES)}"
    ev = entry.get("eval")
    if not isinstance(ev, dict) or not ev.get("run") or not ev.get("id"):
        return "no eval run id and question id"
    if not isinstance(ev.get("verdict"), str) or not _EXACT.match(ev["verdict"].strip()):
        return f"eval verdict {ev.get('verdict')!r} is not EXACT"
    if not entry.get("reviewed_by") or not entry.get("reviewed_at"):
        return "no reviewed_by / reviewed_at"
    return None


def reviewed_questions(tenant_id: str, path: Path | None = None) -> list[dict] | None:
    """The tenant's valid reviewed entries (invalid ones are left out), or None with no list."""
    p = path or REVIEWED_FILE
    if not p.exists():
        return None
    doc = json.loads(p.read_text(encoding="utf-8")) or {}
    entries = doc.get(tenant_id)
    if not entries:
        return None
    keep = [e for e in entries if problem(e) is None]
    return keep or None
