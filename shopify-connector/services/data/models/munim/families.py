"""SKU families for Munim's dim_sku: a best-effort, deterministic grouping of variants and
near-duplicate products into one series (Munim, founder decision of 4 Oct 2026).

Shopify titles carry the series in their words, not in a field: "DIY Block Set Super Hero",
"DIY Block Set TV", "DIY Block Set TV - London Streets" are one line of kits; "Bottle - Urban
Sip" and "Bottle - Urban Sip (700ml)" are one product listed twice; "DIY Pixel Character" and
"DIY Pixel Characters" are one product spelled twice. Munim's Ask groups by `sku_family` when a
question asks about a series or product line.

The rule (no LLM, same input -> same families):

1. A title's KEY: casefolded; parenthesised text dropped ("(700ml)", "( music room)");
   separators (- – — _ / | , : + &) become spaces; trailing size words dropped ("500 ML",
   "1L", "710 ml", a lone S/M/L/XL); whitespace collapsed; a trailing plural "s" merged into an
   existing singular key ("characters" -> "character" only when "... character" is a key).
   Titles with the same key are one family (variants, near-duplicates).
2. A SERIES, within one standard category: the shortest leading run of at least two words
   that two or more keys share — never the category's own name ("DIY Kit - Marine Life" and
   "DIY Kit - Ship" share only "diy kit", the category, so they stay apart) — widened to the
   longest prefix ALL the keys sharing it have in common ("socks travel" -> "socks travel
   tales"; "diy block" -> "diy block set").
3. A title in no series is its own family (a family of one).
4. The family's NAME: the most common title in it (by SKU count, ties to the one that sorts
   first), cut to the family's words, keeping that title's own spelling ("DIY Block Set").

A brand corrects a family through Munim's semantic_overlay.json `dimension_mappings`
(`dim_sku.sku_family`, by product_title); Munim's derived build applies it.
"""
from __future__ import annotations

import re
from collections import Counter, defaultdict

_PAREN = re.compile(r"\([^)]*\)|\[[^\]]*\]")
_SEP = re.compile(r"[-–—_/|,:+&]+")
_SIZE_TOKEN = re.compile(r"^\d+(?:\.\d+)?(?:ml|l|ltr|litre|liter|g|gm|kg|cm|mm|in|inch|pcs?|pc|pack)?$")
_SIZE_UNIT = {"ml", "l", "ltr", "litre", "liter", "g", "gm", "kg", "cm", "mm", "inch", "pcs", "pc", "pack"}
_LETTER_SIZE = {"xs", "s", "m", "l", "xl", "xxl"}
MIN_SERIES_WORDS = 2


def _words(title: str) -> list[str]:
    """The title's words after rule 1's cleaning, before the plural merge."""
    t = _PAREN.sub(" ", str(title).casefold())
    t = _SEP.sub(" ", t)
    words = [w for w in t.split() if w]
    # trailing size words: "500 ml", "1l", "(710 ml)" already gone, a lone size letter
    while words and (_SIZE_TOKEN.match(words[-1]) or words[-1] in _SIZE_UNIT or
                     (len(words) > 2 and words[-1] in _LETTER_SIZE)):
        words.pop()
    return words


def title_keys(titles: "list[str]") -> "dict[str, str]":
    """{title: key} — rule 1, with the plural merged only into a key that exists."""
    raw = {t: " ".join(_words(t)) for t in titles}
    keys = set(raw.values())
    out = {}
    for t, k in raw.items():
        if len(k) > 3 and k.endswith("s") and not k.endswith("ss") and k[:-1] in keys:
            k = k[:-1]
        out[t] = k
    return out


def _category_words(category: "str | None") -> "set[str]":
    """The category's own name as word runs a series may not be ("diy kit", "diy kits")."""
    if not category:
        return set()
    w = " ".join(_words(category))
    return {w, w + "s", w[:-1] if w.endswith("s") else w}


def _lcp(seqs: "list[list[str]]") -> "list[str]":
    out: list[str] = []
    for col in zip(*seqs):
        if all(x == col[0] for x in col):
            out.append(col[0])
        else:
            break
    return out


def families(rows: "list[tuple[str, str | None, int]]") -> "dict[tuple[str, str | None], str]":
    """{(title, category): family name} for (title, standard category, SKU count) rows.

    Families never cross a category. A blank title has no family (absent from the result)."""
    by_cat: "dict[str | None, list[tuple[str, int]]]" = defaultdict(list)
    for title, cat, n in rows:
        if title is None or not str(title).strip():
            continue
        by_cat[cat].append((str(title), int(n or 0)))
    out: "dict[tuple[str, str | None], str]" = {}
    for cat in sorted(by_cat, key=lambda c: (c is None, c or "")):
        items = by_cat[cat]
        keys = title_keys([t for t, _ in items])
        key_words = {k: k.split() for k in set(keys.values()) if k}
        banned = _category_words(cat)
        # rule 2: each key's shortest shared run of >= 2 words that is not the category's name
        prefix_keys: "dict[tuple[str, ...], set[str]]" = defaultdict(set)
        for k, ws in key_words.items():
            for n in range(MIN_SERIES_WORDS, len(ws) + 1):
                prefix_keys[tuple(ws[:n])].add(k)
        series_of: "dict[str, tuple[str, ...]]" = {}
        for k, ws in sorted(key_words.items()):
            for n in range(MIN_SERIES_WORDS, len(ws) + 1):
                p = tuple(ws[:n])
                if " ".join(p) in banned:
                    continue
                if len(prefix_keys[p]) >= 2:
                    members = sorted(prefix_keys[p])
                    series_of[k] = tuple(_lcp([key_words[m] for m in members]))
                    break
        # family key: the series, else the title's own key (rule 3)
        fam_key = {t: (" ".join(series_of[k]) if k in series_of else k) for t, k in keys.items()}
        # rule 4: the name — the commonest title of the family, cut to the family's words
        members_by_fam: "dict[str, Counter]" = defaultdict(Counter)
        for t, n in items:
            members_by_fam[fam_key[t]][t] += n
        for fk, counter in members_by_fam.items():
            best = sorted(counter.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
            name = _display(best, len(fk.split())) if fk else best.strip()
            for t in counter:
                out[(t, cat)] = name
    return out


def _display(title: str, n_words: int) -> str:
    """The first `n_words` words of the title as written (separators and parentheses skipped,
    the merchant's own capitalisation kept)."""
    t = _PAREN.sub(" ", title)
    t = _SEP.sub(" ", t)
    words = [w for w in t.split() if w]
    return " ".join(words[:n_words]) if n_words else title.strip()
