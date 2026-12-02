"""The store's return window, from its own policy (read by settling.policy_settling_days).

Two inputs, in order of trust:

1. Shopify's structured return rules (`returnWindowDays`, counted from delivery; -1 means
   unlimited). Only served from Admin API 2026-10 (queries.RETURN_RULES_VERSION).
2. The free-text refund policy (`shop.shopPolicies`, type REFUND_POLICY, HTML). A window is
   taken from it ONLY when it is unambiguous: every phrase that states a window to return
   in ("returns within 7 days", "7-day returns", "30 days to return") names the same N. Two
   different windows, a range ("within 7-10 days"), or none at all give None, never a guess.
   Refund processing times ("refunds in 5-7 business days") are not a return window.
"""
from __future__ import annotations

import html
import re

_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9,
          "ten": 10, "fourteen": 14, "fifteen": 15, "twenty": 20, "thirty": 30, "forty five": 45, "forty-five": 45,
          "sixty": 60, "ninety": 90}
_NUM = r"\b(\d{1,3}|" + "|".join(sorted((re.escape(w) for w in _WORDS), key=len, reverse=True)) + r")"
# "7 days", "seven (7) days", "7 calendar days", "7-day".
_N_DAYS = _NUM + r"(?:\s*\(\s*\d{1,3}\s*\))?[\s-]*(?:calendar\s+|working\s+|business\s+)?days?\b"
_RANGE_BEFORE = re.compile(r"\d{1,3}\s*(?:-|–|to)\s*$", re.I)
# The phrasings that state a window to RETURN in (not how long a refund takes to process).
_WINDOW = [re.compile(p, re.I) for p in (
    r"\breturn\w*\b[^.;]{0,80}?\b(?:within|in|up to|before)\s+(?:the\s+first\s+)?" + _N_DAYS,
    _N_DAYS + r"[\s-]*(?:easy\s+|hassle[\s-]free\s+|no[\s-]questions[\s-]asked\s+)?returns?\b",
    _N_DAYS + r"\s+(?:from|of|after)\s+(?:the\s+)?(?:date\s+of\s+)?(?:delivery|receipt|receiving)\b[^.;]{0,40}?\breturn",
    r"\b(?:have|get)\s+" + _N_DAYS + r"\s+to\s+(?:request\s+a\s+)?return",
)]
_TAG = re.compile(r"<[^>]+>")


def _text(body: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(_TAG.sub(" ", body or "")))


def _value(tok: str) -> int:
    tok = tok.lower()
    return int(tok) if tok.isdigit() else _WORDS[tok]


def window_from_text(body: str | None) -> int | None:
    """Days to return, when the policy text states exactly one window; else None."""
    if not body:
        return None
    text = _text(body)
    found: set[int] = set()
    for rx in _WINDOW:
        for m in rx.finditer(text):
            if _RANGE_BEFORE.search(text[:m.start(1)]):
                return None                                # "within 7-10 days": not one number
            found.add(_value(m.group(1)))
    found.discard(0)
    return found.pop() if len(found) == 1 else None


def window_from_rules(windows: list[int | None]) -> int | None:
    """The store's window from its structured return rules: the longest finite window
    (a record can still change for that long). Unlimited (-1) or no rule gives None."""
    vals = [w for w in windows if w is not None]
    if not vals or any(w < 0 for w in vals):
        return None
    best = max(vals)
    return best if best > 0 else None
