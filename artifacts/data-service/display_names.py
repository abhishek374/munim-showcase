"""Product labels that a reader can tell apart.

`dim_sku.sku_name` is not unique: a Shopify catalogue re-lists the same
product as a new product (PilotStore, 4-Oct-2026: 107 names are shared by
2-10 current SKUs, and Top sellers drew two "DIY Block Set Super Hero -
Spider Man" rows with different numbers). A list that shows two rows with the
same name gives each a short tail from its id, so the reader can tell them
apart and find them again; a name that appears once in the list is untouched.

Only a list's DISPLAY labels change — never the stored name, and never Ask's
value search, which treats duplicates as a feature (value_search.py).
"""
from __future__ import annotations

from typing import Iterable

import pandas as pd


def distinct_labels(pairs: Iterable[tuple[str, "str | None"]], min_tail: int = 4) -> dict[str, str]:
    """{sku_id: label} for one list. A name shared by several ids in the list
    becomes "<name> · SKU …<tail>" — for numeric ids the shortest suffix (at
    least `min_tail` digits) that tells the shared ids apart, otherwise the
    whole id."""
    names: dict[str, str] = {}
    for sid, name in pairs:
        sid = str(sid)
        if sid not in names:
            names[sid] = str(name) if name is not None and str(name) != "" else sid
    by_name: dict[str, list[str]] = {}
    for sid, name in names.items():
        by_name.setdefault(name, []).append(sid)
    out: dict[str, str] = {}
    for name, ids in by_name.items():
        if len(ids) == 1:
            out[ids[0]] = name
            continue
        if not all(i.isdigit() for i in ids):
            # A readable id ("sku-candles-11") is its own best tail.
            for i in ids:
                out[i] = f"{name} · SKU {i}"
            continue
        # A long numeric id (a Shopify variant id): its last few digits.
        longest = max(len(i) for i in ids)
        k = min(min_tail, longest)
        while k < longest and len({i[-k:] for i in ids}) < len(ids):
            k += 1
        for i in ids:
            tail = i[-k:]
            out[i] = f"{name} · SKU {'…' if len(tail) < len(i) else ''}{tail}"
    return out


def catalogue_labels(sku: "pd.DataFrame", min_tail: int = 4) -> dict:
    """{sku_id: label} for the whole catalogue — the ONE label a SKU carries on every
    list (founder, 20-Nov-2026). The d2c exporter stores it as `dim_sku.display_name`
    (a shared name gets "#<tail>", set once across the catalogue). Where a file lacks the
    column (legacy, an older export) or a row is blank, the same rule is applied here
    across the catalogue, so a SKU never reads differently from one tile to the next."""
    ids = [str(s) for s in sku["sku_id"]]
    raw = sku["sku_name"].tolist() if "sku_name" in sku.columns else [None] * len(ids)
    fallback = {}
    by_name: dict = {}
    for sid, name in zip(ids, raw):
        n = str(name).strip() if name is not None and not (isinstance(name, float) and name != name) else ""
        n = n or sid
        if sid not in fallback:
            fallback[sid] = n
            by_name.setdefault(n, []).append(sid)
    out: dict = {}
    for name, group in by_name.items():
        if len(group) == 1:
            out[group[0]] = name
            continue
        longest = max(len(i) for i in group)
        k = min(min_tail, longest)
        while k < longest and len({i[-k:] for i in group}) < len(group):
            k += 1
        for i in group:
            out[i] = f"{name} #{i[-k:]}"
    if "display_name" in sku.columns:
        for sid, dn in zip(ids, sku["display_name"].tolist()):
            if isinstance(dn, str) and dn.strip():
                out[sid] = dn.strip()
    # keyed by both the string id and the original value, so dict(zip(sku_id, ...)) callers match
    for orig in sku["sku_id"].tolist():
        out.setdefault(orig, out[str(orig)])
    return out


def short_label(label: str, max_len: int = 28) -> str:
    """The name a person would say, for card titles (founder, 24-Nov-2026:
    "Batman #4380", not "DIY Block Set Super Hero - Batman #4380").

    The part after the last " - " when there is one, keeping the "#<tail>"
    the catalogue label carries; otherwise the label itself when it is short,
    else its first three words plus the tail. Display only — the full label
    stays everywhere a list needs it."""
    label = (label or "").strip()
    if not label:
        return label
    tail = ""
    base = label
    if " #" in label:
        head, _, t = label.rpartition(" #")
        if t and " " not in t:
            base, tail = head, f" #{t}"
    if " - " in base:
        last = base.rsplit(" - ", 1)[1].strip()
        if last:
            return f"{last}{tail}"
    if len(base) <= max_len:
        return f"{base}{tail}"
    return " ".join(base.split()[:3]) + tail
