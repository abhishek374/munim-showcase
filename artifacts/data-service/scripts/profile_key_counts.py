"""Row counts and distinct key counts per table, for the knowledge graph's
graph.db (Ask v2 retrieval, step 4; docs/features/knowledge-graph.md).

    python artifacts/data-service/scripts/profile_key_counts.py                 # legacy data/v3
    python artifacts/data-service/scripts/profile_key_counts.py --brand <dir>   # a brand folder

Prints one JSON object on stdout: {"<table>": {"rows": n, "distinctKeys":
{"<key column>": n}}} for every table of semantic/entity_graph.json the data
has. The key columns are the entity graph's (primary and foreign). Reads
through engine.relation(), the SAME resolution the metric executor uses, so a
derived table (order_facts, a SQL view over sales_line) or a partitioned one
counts correctly. Metadata only: counts, never a row.

`gen:knowledge-graph` (artifacts/api-server/scripts/gen-knowledge-graph.ts)
runs this and stores the result in graph.db's table_stats; describeEntity()
exposes it.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

_SERVICE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_SERVICE))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--brand", help="a brand folder (MUNIM_BRAND_DIR); omit for legacy data/v3")
    args = ap.parse_args()
    if args.brand:
        os.environ["MUNIM_BRAND_DIR"] = str(Path(args.brand).resolve())
    else:
        os.environ.pop("MUNIM_BRAND_DIR", None)
    os.environ.setdefault("METRIC_ENGINE", "duckdb")

    import engine  # noqa: PLC0415 — after MUNIM_BRAND_DIR is set
    import v3  # noqa: PLC0415

    graph = json.loads((_SERVICE / "semantic" / "entity_graph.json").read_text(encoding="utf-8"))
    out: dict[str, dict] = {}
    for table, t in sorted(graph["tables"].items()):
        if not v3.has_table(table):
            continue
        rel = engine.relation_or_none(table)
        if rel is None:
            continue
        schema = engine.table_schema(table) or {}
        keys = [k["column"] for k in t.get("keys", []) if k["column"] in schema]
        keys = list(dict.fromkeys(keys))
        cols = ", ".join(["COUNT(*) AS n"] + [f"COUNT(DISTINCT {engine.quote_ident(k)}) AS {engine.quote_ident('d_' + k)}" for k in keys])
        try:
            row = engine.run_sql(f"SELECT {cols} FROM {rel}").iloc[0]
        except Exception as e:  # a table the brand cannot read is skipped, not fatal
            print(f"profile_key_counts: {table}: {e}", file=sys.stderr)
            continue
        out[table] = {"rows": int(row["n"]), "distinctKeys": {k: int(row["d_" + k]) for k in keys}}
    json.dump(out, sys.stdout, indent=None, sort_keys=True)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
