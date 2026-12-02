"""Value dictionaries for a Munim brand folder: the stored values of every
low-cardinality string column, with row counts, spelling clusters and curated
synonyms, written into semantic_overlay.json (`column_values`,
`column_value_counts`, `value_aliases`).

Why (Munim Ask v2, docs/features/entity-graph.md in Munim): "Instagram" is
stored as `ig`, "Meta" as `meta` and `facebook`, a discount code as
`August100` and `AUGUST100`, a category as `Journals` and `Journas`. A filter on
one spelling silently drops the others, and fuzzy search scores an
abbreviation below any sensible bar. So the values are generated from the
exported data, never hand-typed.

The algorithm is a copy of Munim's artifacts/data-service/value_dictionary.py
(Munim is never imported from here); both test suites carry the same cases.

    python -m munim_context.value_dictionary --brand <brands root>/<tenant>   # refresh one brand folder

Reads only `<brand>/v3/*.parquet` (and the sales_line partitions) with DuckDB.
Writes only the three dictionary keys of semantic_overlay.json; every other
key, and `value_aliases_curated` (the brand's own words), is kept. No LLM.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from pathlib import Path
from typing import Iterable

MAX_DISTINCT = 1000

_NAME_COLUMN = re.compile(r"(^|_)(title|name|query|text|description|detail|label)$", re.I)
_SKIP_COLUMN = re.compile(r"(_id|_sk|_ids|_at|_date|_url|_path|_image|image|_ts)$|^(date|id|url)$", re.I)
_ISO_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}")
SOURCE_COLUMN = re.compile(r"(^|_)(utm_source|source|channel|referr(er|al)?|utm_campaign_source)$", re.I)
MEDIUM_COLUMN = re.compile(r"(^|_)(utm_medium|medium)$", re.I)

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

OVERLAY_FILE = "semantic_overlay.json"
LAST_FILE = Path(".context") / "overlay.last.json"   # builder.py's "we wrote it" marker


def norm(s: str) -> str:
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
        # no letters: a number, a band or a code — punctuation is meaning there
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
    if not (a.isalpha() and b.isalpha()) or a[0] != b[0]:
        return False
    n = min(len(a), len(b))
    d = 2 if n >= 8 else 1 if n >= 5 else 0
    return d > 0 and abs(len(a) - len(b)) <= d and levenshtein(a, b) <= d


def _typo_close(a: "tuple[str, ...]", b: "tuple[str, ...]") -> bool:
    if len(a) != len(b):
        return False
    diff = [(x, y) for x, y in zip(a, b) if x != y]
    return len(diff) == 1 and _token_typo(*diff[0])


def clusters(counts: "dict[str, int]", loose: bool = True) -> "dict[str, list[str]]":
    """{canonical: members} for every group of 2+ stored spellings of one value;
    canonical = the most frequent member. Deterministic."""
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
    groups: "tuple[tuple[str, ...], ...]" = ()
    if SOURCE_COLUMN.search(column):
        groups += SOURCE_SYNONYMS + MEDIUM_SYNONYMS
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
            continue
        key = said if said not in out else f"{said} (synonyms)"
        out[key] = full
    return dict(sorted(out.items()))


def wanted_column(column: str, dtype: str) -> bool:
    return dtype.upper() in ("VARCHAR", "STRING", "TEXT") and not _SKIP_COLUMN.search(column)


def collect(con, sources: "dict[str, str]", max_distinct: int = MAX_DISTINCT,
            columns: "dict[str, Iterable[str]] | None" = None) -> dict:
    values: dict = {}
    groups: dict = {}
    for table in sorted(sources):
        rel = sources[table]
        try:
            desc = con.execute(f"DESCRIBE SELECT * FROM {rel}").fetchall()
        except Exception:  # noqa: BLE001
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
                continue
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
    """The overlay with the three dictionary keys regenerated;
    value_aliases_curated merged in last (wins); every other key untouched."""
    out = dict(overlay)
    vals = dictionary["values"]
    out["column_values"] = {k: [v for v, _ in vs] for k, vs in sorted(vals.items())}
    out["column_value_counts"] = {k: {v: c for v, c in vs} for k, vs in sorted(vals.items())}
    aliases = {k: dict(g) for k, g in dictionary["groups"].items()}
    for k, g in (overlay.get("value_aliases_curated") or {}).items():
        aliases.setdefault(k, {}).update(g)
    out["value_aliases"] = dict(sorted(aliases.items()))
    return out


# ── a brand folder ─────────────────────────────────────────────────────────────────────

def brand_sources(v3: Path) -> "dict[str, str]":
    """Every exported table, plus order_facts' order-level attributes (Munim
    builds order_facts as a SQL view from fact_order_line; its values are
    the per-order first non-empty code / source / medium, as Munim's view)."""
    out: "dict[str, str]" = {}
    for p in sorted(v3.glob("*.parquet")):
        out[p.stem] = f"read_parquet('{p.as_posix()}')"
    for d in sorted(x for x in v3.iterdir() if x.is_dir() and x.name[0] not in "_."):
        if any(d.glob("*.parquet")):
            out[d.name] = f"read_parquet('{d.as_posix()}/*.parquet')"
    fol = out.get("fact_order_line")
    if fol and "order_facts" not in out:
        out["order_facts"] = (
            f"(SELECT order_id, min(NULLIF(trim(CAST(discount_code AS VARCHAR)), '')) AS discount_code, "
            f"min(NULLIF(trim(CAST(utm_source AS VARCHAR)), '')) AS utm_source, "
            f"min(NULLIF(trim(CAST(utm_medium AS VARCHAR)), '')) AS utm_medium FROM {fol} GROUP BY order_id)")
    return out


def build(v3: Path) -> dict:
    import duck

    return collect(duck.connect(), brand_sources(v3))


def refresh(brand: Path) -> "dict | None":
    """Rewrite the dictionary keys of `<brand>/semantic_overlay.json` from
    `<brand>/v3`. Only the three dictionary keys move; when the overlay is
    still the one builder.py last wrote, its marker moves with it, so the
    builder keeps treating the file as its own. Returns the new overlay, or
    None when the brand has no overlay or no v3 yet (the builder writes one)."""
    path, last_path = brand / OVERLAY_FILE, brand / LAST_FILE
    if not path.exists() or not (brand / "v3").is_dir():
        return None
    current = json.loads(path.read_text(encoding="utf-8"))
    last = json.loads(last_path.read_text(encoding="utf-8")) if last_path.exists() else None
    new = overlay_update(current, build(brand / "v3"))
    path.write_text(json.dumps(new, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    if last is not None and last == current:
        last_path.write_text(json.dumps(new, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return new


def main(argv: "list[str] | None" = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--brand", type=Path, required=True, help="the brand folder (<brands root>/<tenant>)")
    a = ap.parse_args(argv)
    new = refresh(a.brand)
    if new is None:
        print(f"{a.brand}: no semantic_overlay.json or no v3/ — nothing to refresh (the context builder writes one)")
        return 1
    print(f"{a.brand / OVERLAY_FILE}: {len(new['column_values'])} columns, "
          f"{sum(len(g) for g in new['value_aliases'].values())} alias groups")
    return 0


if __name__ == "__main__":
    sys.exit(main())
