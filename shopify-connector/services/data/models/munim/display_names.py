"""One short, unique display name per SKU for Munim's dim_sku (founder, 20-Nov-2026).

`sku_name` is not unique: a Shopify catalogue re-lists the same product as a new product
(PilotStore: 107 names shared by 2-10 SKUs). Munim used to tell such rows apart per list, adding
"· SKU …<tail>" only when two rows in that list shared a name, so one SKU read differently from
tile to tile. This sets the name ONCE, across the whole catalogue: a name held by one SKU stays
as it is; a shared name gets the shortest id tail (at least 4 characters) that tells every SKU
holding it apart, written "<name> #<tail>". Deterministic: same SKUs, same names. The product
picture sits beside the name on the board, so the tail stays short.
"""
from __future__ import annotations

from typing import Iterable


def display_names(rows: Iterable[tuple[str, "str | None"]], min_tail: int = 4) -> dict[str, str]:
    """{sku_id: display_name} for every (sku_id, sku_name). A blank name reads as its id."""
    names: dict[str, str] = {}
    for sid, name in rows:
        sid = str(sid)
        if sid not in names:
            n = (name or "").strip()
            names[sid] = n if n else sid
    by_name: dict[str, list[str]] = {}
    for sid, name in names.items():
        by_name.setdefault(name, []).append(sid)
    out: dict[str, str] = {}
    for name, ids in by_name.items():
        if len(ids) == 1:
            out[ids[0]] = name
            continue
        longest = max(len(i) for i in ids)
        k = min(min_tail, longest)
        while k < longest and len({i[-k:] for i in ids}) < len(ids):
            k += 1
        for i in ids:
            # an id shorter than k is its own whole tail; two equal tails would mean equal ids
            out[i] = f"{name} #{i[-k:]}"
    return out
