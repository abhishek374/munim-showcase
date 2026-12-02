"""Automatic key discovery: profile the tables and PROPOSE join edges the
entity graph does not have yet (docs/features/entity-graph.md).

    python artifacts/data-service/scripts/discover_join_keys.py                 # legacy data/v3
    python artifacts/data-service/scripts/discover_join_keys.py --brand <dir>   # a brand folder
    python artifacts/data-service/scripts/discover_join_keys.py --out <file>    # default .agents/drafts/entity-graph/proposed-edges.json

A pair of columns is a candidate when the NAMES match (the same name, or two
names the graph already lists as aliases of one entity: txn_id / order_id /
first_order_id) and the VALUES overlap. It becomes a proposal when the right
side is unique on the column (a many-to-one lookup) and at least --min-overlap
of the left side's distinct values are found there — and, for a table the
graph declares, the column is that table's primary key (uniqueness by
declaration, not by accident of one brand's data).

Proposals are written for a person to review — nothing here is trusted. To
accept one, copy it into REVIEWED_EDGES in
artifacts/api-server/src/features/ask/semantic-layer/entity-graph.ts with
source "reviewed", then `pnpm gen:entity-graph`. Every edge the graph already
declares is reported as "confirmed" (or "disagrees" when the data does not
bear it out) so the declarations are checked by the same pass.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

_SERVICE = Path(__file__).resolve().parents[1]
_REPO = _SERVICE.parents[1]
sys.path.insert(0, str(_SERVICE))

_KEYISH = re.compile(r"(_id|_sk)$|^(date|order_date|txn_id)$")


def sources(data_dir: Path) -> "dict[str, str]":
    out = {}
    for p in sorted(data_dir.glob("*.parquet")):
        out[p.stem] = f"read_parquet('{p.as_posix()}')"
    for d in sorted(x for x in data_dir.iterdir() if x.is_dir() and x.name[0] not in "_."):
        if any(d.glob("*.parquet")):
            out[d.name] = f"read_parquet('{d.as_posix()}/*.parquet')"
    return out


def discover(con, srcs: "dict[str, str]", graph, min_overlap: float = 0.5) -> dict:
    alias_of: "dict[str, set[str]]" = {}
    for ent in graph.entities.values():
        names = set(ent.get("aliases") or []) | {ent["key"]}
        for n in names:
            alias_of.setdefault(n, set()).update(names)
    cols: "dict[str, list[str]]" = {}
    for t, s in srcs.items():
        try:
            desc = con.execute(f"DESCRIBE SELECT * FROM {s}").fetchall()
        except Exception:  # noqa: BLE001
            continue
        cols[t] = [n for n, typ, *_ in desc if _KEYISH.search(n) and "DOUBLE" not in typ.upper()]
    # distinct values per (table, column), materialised once
    stats: "dict[tuple[str, str], tuple[str, int, int]]" = {}
    for t, cs in cols.items():
        # a table's primary key is unique only under its uniqueWhere (dim_sku: is_current)
        w = " AND ".join(f'"{x["column"]}" = {json.dumps(x["value"]).replace(chr(34), chr(39))}'
                         for x in graph.unique_where(t)) or "TRUE"
        for c in cs:
            name = f"k_{len(stats)}"
            con.execute(f'CREATE OR REPLACE TEMP TABLE {name} AS SELECT DISTINCT CAST("{c}" AS VARCHAR) v FROM {srcs[t]} WHERE "{c}" IS NOT NULL AND {w}')
            n_rows = con.execute(f'SELECT count("{c}") FROM {srcs[t]} WHERE {w}').fetchone()[0]
            n_dist = con.execute(f"SELECT count(*) FROM {name}").fetchone()[0]
            stats[(t, c)] = (name, n_rows, n_dist)
    declared = {(e.frm, e.on[0][0], e.to, e.on[0][1]): e for e in graph.edges if len(e.on) == 1}
    proposals, confirmed, disagrees = [], [], []
    for (lt, lc), (lname, _, ldist) in sorted(stats.items()):
        if not ldist:
            continue
        for (rt, rc), (rname, rrows, rdist) in sorted(stats.items()):
            if rt == lt or not (lc == rc or rc in alias_of.get(lc, ())):
                continue
            unique = rrows == rdist
            hit = con.execute(f"SELECT count(*) FROM {lname} a JOIN {rname} b USING (v)").fetchone()[0]
            overlap = hit / ldist
            row = {"from": lt, "to": rt, "on": [{"left": lc, "right": rc}], "rightUnique": unique,
                   "overlap": round(overlap, 4), "leftDistinct": ldist, "rightDistinct": rdist}
            e = declared.get((lt, lc, rt, rc))
            if e is not None:
                ok = overlap >= min_overlap and (unique or e.cardinality == "one_to_many")
                (confirmed if ok else disagrees).append({**row, "edge": e.id, "cardinality": e.cardinality})
            elif unique and overlap >= min_overlap and rdist > 1                     and (rt not in graph.tables or graph.primary_key(rt) == [rc]):
                # the right side must be one row per the key BY DECLARATION, not
                # unique by accident of the data (a one-store brand's snapshot)
                proposals.append({**row, "cardinality": "many_to_one", "source": "proposed",
                                  "suggestedName": rc[:-3] if rc.endswith("_id") else rc})
    return {"proposals": proposals, "confirmed": confirmed, "disagrees": disagrees}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--brand", type=Path)
    ap.add_argument("--dir", type=Path)
    ap.add_argument("--min-overlap", type=float, default=0.5)
    ap.add_argument("--out", type=Path, default=_REPO / ".agents" / "drafts" / "entity-graph" / "proposed-edges.json")
    a = ap.parse_args()
    data = (a.brand / "v3") if a.brand else (a.dir or Path(os.getenv("DATA_V3_DIR", str(_REPO / "data" / "v3"))))
    import duckdb

    import entity_graph

    res = discover(duckdb.connect(), sources(data.resolve()), entity_graph.load(), a.min_overlap)
    res = {"data": str(data), "minOverlap": a.min_overlap, **res}
    a.out.parent.mkdir(parents=True, exist_ok=True)
    a.out.write_text(json.dumps(res, indent=1) + "\n", encoding="utf-8")
    print(f"{len(res['proposals'])} proposed, {len(res['confirmed'])} declared edges confirmed, "
          f"{len(res['disagrees'])} declared edges the data disagrees with -> {a.out}")
    for p in res["proposals"][:30]:
        print(f"  propose {p['from']}.{p['on'][0]['left']} -> {p['to']}.{p['on'][0]['right']} "
              f"(overlap {p['overlap']:.0%} of {p['leftDistinct']:,})")
    for d in res["disagrees"][:30]:
        print(f"  DISAGREES {d['edge']}: overlap {d['overlap']:.0%}, right unique {d['rightUnique']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
