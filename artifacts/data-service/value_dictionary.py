"""Value dictionaries — the stored values of every low-cardinality string
column, with row counts, spelling clusters and curated synonyms (Ask v2,
workstream B; docs/features/entity-graph.md).

Why: a filter is only as good as its value. "Instagram" is stored as `ig`,
"Meta" as `meta` and `facebook`, a discount code as `August100` and
`AUGUST100`, a category as `Journals` and `Journas`. Fuzzy search scores an
abbreviation below any sensible bar, and a filter on one spelling silently
drops the others. So the values are generated from the data (as Genie and
Cortex do), never hand-typed:

  values   "<table>.<column>" -> [(value, rows), ...] most frequent first, for
           every string column with at most MAX_DISTINCT distinct values (ids,
           dates, images and URLs excluded);
  groups   "<table>.<column>" -> {canonical: [every stored spelling]}:
             spelling clusters — same normalised key (case, trim, `_`/`-`/space,
               punctuation, plural, word order), or (category-like values only,
               letters only) one word apart by edit distance 1 (5+ letters) / 2 (8+);
               the canonical is the most frequent spelling;
             curated synonyms — traffic sources (ig = instagram, fb = facebook
               = meta, google variants), paid-social media variants, Google
               Shopping's product_sync — only the members the column stores.

The d2c exporter carries an identical copy for brand folders
(services/data/munim_context/value_dictionary.py); a test pins the two to the
same clusters on the same input.
"""
from __future__ import annotations

import re
import unicodedata
from typing import Iterable

MAX_DISTINCT = 1000

# Columns whose values are names of individual things (a product title, a
# campaign name): clustered by case / punctuation only — "DIY Pixel Character"
# and "DIY Pixel Characters" are two products, and "Magician" / "Musician"
# tumblers are one edit apart.
_NAME_COLUMN = re.compile(r"(^|_)(title|name|query|text|description|detail|label)$", re.I)
_SKIP_COLUMN = re.compile(r"(_id|_sk|_ids|_at|_date|_url|_path|_image|image|_ts)$|^(date|id|url)$", re.I)
_ISO_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}")
SOURCE_COLUMN = re.compile(r"(^|_)(utm_source|source|channel|referr(er|al)?|utm_campaign_source)$", re.I)
MEDIUM_COLUMN = re.compile(r"(^|_)(utm_medium|medium)$", re.I)

# One group per thing people mean; the first member is the word people say.
SOURCE_SYNONYMS: "tuple[tuple[str, ...], ...]" = (
    ("instagram", "ig", "insta", "instagram.com", "l.instagram.com", "instagram_ads"),
    ("facebook", "fb", "meta", "facebook.com", "m.facebook.com", "l.facebook.com", "lm.facebook.com", "facebook_ads"),
    ("google", "google.com", "googleads", "google_ads", "adwords", "gads", "google ads"),
    ("youtube", "yt", "youtube.com"),
    ("whatsapp", "wa", "wa.me", "whatsapp business"),
    ("email", "e-mail", "mail", "newsletter"),
    ("chatgpt", "chatgpt.com", "openai"),
)
MEDIUM_SYNONYMS: "tuple[tuple[str, ...], ...]" = (
    ("paid social", "paid_social", "paidsocial", "paid-social", "paid social ads", "social paid"),
    ("google shopping", "product_sync", "shopping", "google_shopping"),
    ("cpc", "ppc", "paid search", "paid_search"),
)


def norm(s: str) -> str:
    """Lower case, accents folded, every non-alphanumeric run one space."""
    s = unicodedata.normalize("NFKD", str(s))
    s = "".join(ch for ch in s if not unicodedata.combining(ch)).lower()
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


def singular(tok: str) -> str:
    if len(tok) > 4 and tok.endswith(("ches", "shes", "sses", "xes", "zes")):
        return tok[:-2]
    if len(tok) > 3 and tok.endswith("ies"):
        return tok[:-3] + "y"
    if len(tok) > 3 and tok.endswith("s") and not tok.endswith(("ss", "us", "is")):
        return tok[:-1]
    return tok


def _keys(value: str, loose: bool) -> "tuple[str, ...]":
    toks = norm(value).split()
    if not re.search("[a-z]", " ".join(toks)):
        # no letters: a number, a band or a code ("6+" vs "6", "<300" vs
        # "300") — punctuation is meaning there, so only case/space folds
        return (re.sub(r"\s+", " ", str(value).strip().lower()),) if loose else (str(value).strip().lower(),)
    if not loose:
        return (" ".join(toks),)
    sing = [singular(t) for t in toks]
    return ("".join(sing), " ".join(sorted(sing)))


def levenshtein(a: str, b: str) -> int:
    if a == b:
        return 0
    if len(a) < len(b):
        a, b = b, a
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def _token_typo(a: str, b: str) -> bool:
    """Two words one typo apart: letters only, same first letter, edit
    distance 1 (5+ letters) or 2 (8+ letters)."""
    if not (a.isalpha() and b.isalpha()) or a[0] != b[0]:
        return False
    n = min(len(a), len(b))
    d = 2 if n >= 8 else 1 if n >= 5 else 0
    return d > 0 and abs(len(a) - len(b)) <= d and levenshtein(a, b) <= d


def _typo_close(a: "tuple[str, ...]", b: "tuple[str, ...]") -> bool:
    """Same words but one, and that one a typo ("cosemtic pouch" / "cosmetic
    pouch", "Journas" / "Journals"). A one-letter token never counts, so
    "plush toy (l)" / "plush toy (s)" and codes like GG100 / GG200 stay apart."""
    if len(a) != len(b):
        return False
    diff = [(x, y) for x, y in zip(a, b) if x != y]
    return len(diff) == 1 and _token_typo(*diff[0])


def clusters(counts: "dict[str, int]", loose: bool = True) -> "dict[str, list[str]]":
    """{canonical: members} for every group of 2+ stored spellings of one value.
    Canonical = the most frequent member (ties: alphabetical); members are
    ordered by count, then alphabetically. Deterministic."""
    values = sorted(counts, key=lambda v: (-counts[v], v))
    parent = {v: v for v in values}

    def find(v: str) -> str:
        while parent[v] != v:
            parent[v] = parent[parent[v]]
            v = parent[v]
        return v

    def union(a: str, b: str) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            # the more frequent root wins, so the canonical is stable
            if (-counts[ra], ra) <= (-counts[rb], rb):
                parent[rb] = ra
            else:
                parent[ra] = rb

    by_key: "dict[str, str]" = {}
    words: "dict[str, tuple[str, ...]]" = {}
    for v in values:
        ks = _keys(v, loose)
        if not ks[0]:
            continue
        words[v] = tuple(singular(t) for t in norm(v).split())
        for k in ks:
            if k in by_key:
                union(by_key[k], v)
            else:
                by_key[k] = v
    if loose:
        # one representative per word tuple, compared pairwise (bounded: <= MAX_DISTINCT)
        reps = sorted({k: v for v, k in reversed(list(words.items()))}.items())
        for i, (ka, va) in enumerate(reps):
            for kb, vb in reps[i + 1:]:
                if _typo_close(ka, kb):
                    union(va, vb)
    groups: "dict[str, list[str]]" = {}
    for v in values:
        groups.setdefault(find(v), []).append(v)
    out = {}
    for members in groups.values():
        if len(members) > 1:
            members.sort(key=lambda v: (-counts[v], v))
            out[members[0]] = members
    return dict(sorted(out.items()))


def synonym_groups(column: str, counts: "dict[str, int]") -> "dict[str, list[str]]":
    """{word people say: [stored members]} from the curated groups, for a
    source / medium column; only groups at least one stored value belongs to."""
    groups: "tuple[tuple[str, ...], ...]" = ()
    if SOURCE_COLUMN.search(column):
        groups += SOURCE_SYNONYMS + MEDIUM_SYNONYMS  # "paid social" is stored as a source too
    elif MEDIUM_COLUMN.search(column):
        groups += MEDIUM_SYNONYMS
    out: "dict[str, list[str]]" = {}
    by_norm: "dict[str, list[str]]" = {}
    for v in counts:
        by_norm.setdefault(norm(v), []).append(v)
    for g in groups:
        stored = sorted({v for m in g for v in by_norm.get(norm(m), [])}, key=lambda v: (-counts[v], v))
        if stored and not (len(stored) == 1 and norm(stored[0]) == norm(g[0])):
            out[g[0]] = stored
    return out


def column_groups(column: str, counts: "dict[str, int]") -> "dict[str, list[str]]":
    """Spelling clusters plus synonyms for one column. A synonym entry whose
    members belong to a spelling cluster brings the whole cluster in."""
    sp = clusters(counts, loose=not _NAME_COLUMN.search(column))
    member_of = {m: c for c, ms in sp.items() for m in ms}
    out = dict(sp)
    for said, stored in synonym_groups(column, counts).items():
        full: "list[str]" = []
        for v in stored:
            for m in sp.get(member_of.get(v, ""), [v]):
                if m not in full:
                    full.append(m)
        if any(set(full) == set(ms) for ms in out.values()):
            continue  # the spelling cluster already says it
        key = said if said not in out else f"{said} (synonyms)"
        out[key] = full
    return dict(sorted(out.items()))


def wanted_column(column: str, dtype: str) -> bool:
    return dtype.upper() in ("VARCHAR", "STRING", "TEXT") and not _SKIP_COLUMN.search(column)


def collect(con, sources: "dict[str, str]", max_distinct: int = MAX_DISTINCT,
            columns: "dict[str, Iterable[str]] | None" = None) -> "dict":
    """{"values": {key: [[value, rows], ...]}, "groups": {key: {canonical: [members]}}}
    over `sources` (table -> a DuckDB relation SQL). Values most frequent first."""
    values: dict = {}
    groups: dict = {}
    for table in sorted(sources):
        rel = sources[table]
        try:
            desc = con.execute(f"DESCRIBE SELECT * FROM {rel}").fetchall()
        except Exception:  # noqa: BLE001 — a table that cannot be read here is skipped
            continue
        allowed = set(columns[table]) if columns and table in columns else None
        for name, typ, *_ in desc:
            if allowed is not None and name not in allowed:
                continue
            if not wanted_column(name, typ):
                continue
            q = f'"{name}"'
            n, rows = con.execute(f"SELECT count(DISTINCT {q}), count(*) FROM {rel}").fetchone()
            if not n or n > max_distinct or (rows and n == rows and rows > 50):
                continue  # empty, too many, or unique per row (an identifier)
            got = con.execute(
                f"SELECT CAST({q} AS VARCHAR) v, count(*) n FROM {rel} WHERE {q} IS NOT NULL "
                f"AND trim(CAST({q} AS VARCHAR)) <> '' GROUP BY 1 ORDER BY 2 DESC, 1").fetchall()
            got = [(str(v), int(c)) for v, c in got]
            if not got or all(_ISO_DAY.match(v) for v, _ in got):
                continue
            key = f"{table}.{name}"
            values[key] = [[v, c] for v, c in got]
            g = column_groups(name, dict(got))
            if g:
                groups[key] = g
    return {"values": values, "groups": groups}


def overlay_update(overlay: dict, dictionary: dict) -> dict:
    """The overlay with column_values / column_value_counts / value_aliases
    regenerated from `dictionary`; value_aliases_curated (the brand's own
    words) is merged in last and wins. Every other key is untouched."""
    out = dict(overlay)
    vals = dictionary["values"]
    out["column_values"] = {k: [v for v, _ in vs] for k, vs in sorted(vals.items())}
    out["column_value_counts"] = {k: {v: c for v, c in vs} for k, vs in sorted(vals.items())}
    aliases = {k: dict(g) for k, g in dictionary["groups"].items()}
    for k, g in (overlay.get("value_aliases_curated") or {}).items():
        aliases.setdefault(k, {}).update(g)
    out["value_aliases"] = dict(sorted(aliases.items()))
    return out
